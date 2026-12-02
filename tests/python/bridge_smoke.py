"""Exercise an already-running isolated FreeCAD bridge using its real geometry.

DSH_FREECAD_TOKEN=... python3 tests/python/bridge_smoke.py --port-file ... --job-dir ...
The script does not launch applications or read the user's existing CAD documents.
"""

import argparse
import json
import math
import os
import socket
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port-file", required=True)
    parser.add_argument("--job-dir", required=True)
    args = parser.parse_args()
    metadata = json.loads(Path(args.port_file).read_text())
    root = Path(args.job_dir).resolve()
    token = os.environ["DSH_FREECAD_TOKEN"]
    request_id = 0
    with socket.create_connection(("127.0.0.1", metadata["port"]), timeout=120) as connection:
        stream = connection.makefile("rb")

        def call(method, **params):
            nonlocal request_id
            request_id += 1
            params["token"] = token
            connection.sendall((json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}) + "\n").encode())
            response = json.loads(stream.readline())
            assert response.get("id") == request_id, response
            if "error" in response:
                raise RuntimeError(json.dumps(response["error"]))
            return response["result"]

        hello = call("hello")
        probe = call("probe")
        initial = call("create_bracket", outputPath=str(root / "bracket-5.FCStd"))
        assert all(check["passed"] for check in initial["checks"]), initial
        assert initial["geometry"]["holeDiameter"] == 5, initial
        first_preview = call("preview", modelId="smoke-model", versionId="version-5")
        mesh = first_preview["meshes"][0]
        triangle_count = len(mesh["indices"]) // 3
        assert triangle_count > 0
        assert sum(face["count"] for face in mesh["faces"]) == triangle_count
        cylinder = initial["geometry"]["cylinderFaces"][0]["elementKey"]
        assert any(face["elementKey"] == cylinder and face["count"] > 0 for face in mesh["faces"])
        updated = call("set_hole_diameter", diameter=8)
        assert all(check["passed"] for check in updated["checks"]), updated
        assert updated["geometry"]["holeDiameter"] == 8
        expected_removed = math.pi * ((8 / 2) ** 2 - (5 / 2) ** 2) * initial["parameters"]["thickness"]
        assert math.isclose(initial["geometry"]["volume"] - updated["geometry"]["volume"], expected_removed, abs_tol=1e-6)
        call("save", path=str(root / "bracket-8.FCStd"))
        call("close_document")
        reopened = call("open_document", path=str(root / "bracket-8.FCStd"))
        assert reopened["geometry"]["holeDiameter"] == 8
        assert all(check["passed"] for check in reopened["checks"])
        call("close_document")
        historical = call("open_document", path=str(root / "bracket-5.FCStd"))
        assert historical["geometry"]["holeDiameter"] == 5
        assert all(check["passed"] for check in historical["checks"])
        print(json.dumps({"passed": True, "hello": hello, "probe": probe, "triangleCount": triangle_count, "checks": ["parameterized creation", "CAD face mapping", "5 mm to 8 mm", "volume difference", "8 mm save/reopen", "5 mm snapshot unchanged"]}, indent=2))


if __name__ == "__main__":
    main()
