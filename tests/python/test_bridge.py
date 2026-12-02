import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

from freecad_bridge.model import validate_parameters
from freecad_bridge.protocol import MAX_REQUEST_BYTES, RpcError, job_path, parse_request
from freecad_bridge.server import BridgeServer

TOKEN = "test-token-long-enough-for-bridge"


class ProtocolTests(unittest.TestCase):
    def request(self, **updates):
        value = {"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"token": TOKEN}}
        value.update(updates)
        return json.dumps(value).encode()

    def test_authentication_and_named_parameters(self):
        parsed = parse_request(self.request(params={"token": TOKEN, "diameter": 8}), TOKEN)
        self.assertEqual(parsed["params"], {"diameter": 8})
        with self.assertRaises(RpcError) as error:
            parse_request(self.request(params={"token": "different"}), TOKEN)
        self.assertEqual(error.exception.code, -32001)

    def test_malformed_and_notification_requests_are_rejected(self):
        for request in (b"{", b"[]", self.request(id=None), self.request(id=True), self.request(params=[])):
            with self.subTest(request=request), self.assertRaises(RpcError):
                parse_request(request, TOKEN)
        with self.assertRaises(RpcError):
            parse_request(b" " * (MAX_REQUEST_BYTES + 1), TOKEN)

    def test_paths_cannot_escape_even_through_symlinks(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as outside:
            root = Path(directory).resolve()
            self.assertEqual(job_path(root, "result.FCStd"), root / "result.FCStd")
            (root / "external").symlink_to(outside, target_is_directory=True)
            for value in ("../outside.FCStd", str(Path(outside) / "outside.FCStd"), "external/escape.FCStd", "output.py"):
                with self.subTest(path=value), self.assertRaises(RpcError):
                    job_path(root, value)

    def test_dimensions_reject_non_finite_or_impossible_geometry(self):
        self.assertEqual(validate_parameters({})["holeDiameter"], 5)
        for values in ({"width": float("nan")}, {"depth": True}, {"holeDiameter": -2}, {"thickness": 20}, {"holeDiameter": 40}):
            with self.subTest(values=values), self.assertRaises(RpcError):
                validate_parameters(values)


class ServerTests(unittest.TestCase):
    def test_socket_calls_execute_only_when_main_thread_polls(self):
        calls = []
        main_thread = threading.get_ident()

        def dispatch(method, params):
            calls.append((threading.get_ident(), method, params))
            return {"ok": True}

        server = BridgeServer(TOKEN, dispatch, request_timeout=3)
        with tempfile.TemporaryDirectory() as directory:
            port_file = Path(directory) / "connection.json"
            server.start(port_file)
            metadata = json.loads(port_file.read_text())
            self.assertEqual(metadata["pid"], os.getpid())
            response = []

            def client_call():
                with socket.create_connection(("127.0.0.1", metadata["port"]), timeout=3) as connection:
                    connection.sendall((json.dumps({"jsonrpc": "2.0", "id": "request-1", "method": "inspect", "params": {"token": TOKEN}}) + "\n").encode())
                    response.append(json.loads(connection.makefile("rb").readline()))

            client = threading.Thread(target=client_call)
            client.start()
            deadline = time.monotonic() + 2
            while server.pending.empty() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertFalse(server.pending.empty())
            self.assertEqual(calls, [])
            server.poll()
            client.join(timeout=3)
            server.stop()
            self.assertFalse(client.is_alive())
            self.assertEqual(calls, [(main_thread, "inspect", {})])
            self.assertEqual(response[0], {"jsonrpc": "2.0", "id": "request-1", "result": {"ok": True}})


if __name__ == "__main__":
    unittest.main()
