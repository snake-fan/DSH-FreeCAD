"""Transport validation that can be tested without importing FreeCAD."""

import hmac
import json
import math
from pathlib import Path

MAX_REQUEST_BYTES = 1024 * 1024


class RpcError(Exception):
    def __init__(self, code, message, data=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


def error_response(request_id, error):
    payload = {"code": error.code, "message": error.message}
    if error.data is not None:
        payload["data"] = error.data
    return {"jsonrpc": "2.0", "id": request_id, "error": payload}


def parse_request(line, token):
    if len(line) > MAX_REQUEST_BYTES:
        raise RpcError(-32600, "Request exceeds the maximum size")
    try:
        request = json.loads(line)
    except (UnicodeDecodeError, ValueError):
        raise RpcError(-32700, "Invalid JSON")
    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0":
        raise RpcError(-32600, "Expected a JSON-RPC 2.0 request")
    request_id = request.get("id")
    if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
        raise RpcError(-32600, "A string or integer request id is required")
    if not isinstance(request.get("method"), str):
        raise RpcError(-32600, "A method name is required")
    params = request.get("params", {})
    if not isinstance(params, dict):
        raise RpcError(-32602, "Named parameters are required")
    supplied = params.get("token")
    if not isinstance(supplied, str) or not hmac.compare_digest(supplied, token):
        raise RpcError(-32001, "Bridge authentication failed")
    request["params"] = {key: value for key, value in params.items() if key != "token"}
    return request


def positive_number(value, name, maximum=10000.0):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise RpcError(-32602, name + " must be a number")
    value = float(value)
    if not math.isfinite(value) or not 0 < value <= maximum:
        raise RpcError(-32602, name + " must be finite, positive, and <= " + str(maximum))
    return value


def job_path(root, value, must_exist=False, extensions=None):
    if not isinstance(value, str) or not value:
        raise RpcError(-32602, "A file path is required")
    root = Path(root).resolve()
    path = Path(value)
    if not path.is_absolute():
        path = root / path
    path = path.resolve()
    try:
        path.relative_to(root)
    except ValueError:
        raise RpcError(-32602, "File paths must stay inside the task directory")
    if path == root:
        raise RpcError(-32602, "Expected a file, not the task directory")
    allowed = {".fcstd"} if extensions is None else {"." + item.lower().lstrip(".") for item in extensions}
    if path.suffix.lower() not in allowed:
        raise RpcError(-32602, "Unsupported task file extension: " + path.suffix)
    if must_exist and not path.is_file():
        raise RpcError(-32602, "The task document does not exist")
    return path
