"""Loopback JSON-RPC server. Workers queue work; Qt performs every CAD call."""

import json
import os
import queue
import socket
import threading
from pathlib import Path

from . import PROTOCOL_VERSION
from .protocol import MAX_REQUEST_BYTES, RpcError, error_response, parse_request


class PendingRequest:
    def __init__(self, request):
        self.request = request
        self.finished = threading.Event()
        self.response = None


class BridgeServer:
    def __init__(self, token, dispatch, request_timeout=300):
        if not token or len(token) < 16:
            raise ValueError("A bridge token of at least 16 characters is required")
        self.token = token
        self.dispatch = dispatch
        self.request_timeout = request_timeout
        self.pending = queue.Queue(maxsize=64)
        self.stopped = threading.Event()
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(8)
        self.listener.settimeout(0.5)
        self.port = self.listener.getsockname()[1]

    def start(self, port_file):
        port_file = Path(port_file)
        port_file.parent.mkdir(parents=True, exist_ok=True)
        temporary = port_file.with_name(port_file.name + ".tmp")
        temporary.write_text(json.dumps({
            "port": self.port,
            "pid": os.getpid(),
            "protocolVersion": PROTOCOL_VERSION,
        }), encoding="utf-8")
        os.replace(str(temporary), str(port_file))
        threading.Thread(target=self._accept, name="dsh-freecad-listener", daemon=True).start()

    def _accept(self):
        while not self.stopped.is_set():
            try:
                client, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            client.settimeout(self.request_timeout + 5)
            threading.Thread(target=self._client, args=(client,), daemon=True).start()

    def _client(self, client):
        try:
            with client, client.makefile("rb") as stream:
                while not self.stopped.is_set():
                    line = stream.readline(MAX_REQUEST_BYTES + 1)
                    if not line:
                        return
                    request_id = None
                    try:
                        request = parse_request(line, self.token)
                        request_id = request["id"]
                        item = PendingRequest(request)
                        try:
                            self.pending.put_nowait(item)
                        except queue.Full:
                            raise RpcError(-32002, "The bridge request queue is full")
                        if not item.finished.wait(self.request_timeout):
                            # Work may be running on the GUI thread: do not imply it was cancelled.
                            raise RpcError(-32003, "Request status is unknown after timeout; do not replay mutations")
                        response = item.response
                    except RpcError as error:
                        response = error_response(request_id, error)
                    client.sendall((json.dumps(response, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8"))
                    if len(line) > MAX_REQUEST_BYTES:
                        return
        except (OSError, ValueError):
            return

    def poll(self):
        """Called by a Qt timer on the FreeCAD GUI thread, never by socket threads."""
        for _ in range(4):
            try:
                item = self.pending.get_nowait()
            except queue.Empty:
                return
            request = item.request
            try:
                result = self.dispatch(request["method"], request["params"])
                item.response = {"jsonrpc": "2.0", "id": request["id"], "result": result}
            except RpcError as error:
                item.response = error_response(request["id"], error)
            except Exception as error:
                item.response = error_response(request["id"], RpcError(
                    -32000, str(error), {"exception": type(error).__name__}
                ))
            finally:
                item.finished.set()
                self.pending.task_done()

    def stop(self):
        self.stopped.set()
        self.listener.close()
        while True:
            try:
                item = self.pending.get_nowait()
            except queue.Empty:
                break
            item.response = error_response(item.request["id"], RpcError(-32004, "Bridge is stopping"))
            item.finished.set()
            self.pending.task_done()
