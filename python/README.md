# FreeCAD Python bridge

This module runs inside FreeCAD's GUI Python runtime. It does not require an
external Python installation or third-party Python packages.

Launch `startup.FCMacro` using an isolated FreeCAD profile with:

- `DSH_FREECAD_PYTHON_PATH`: absolute path to this `python` directory.
- `DSH_FREECAD_JOB_DIR`: the task's private working directory.
- `DSH_FREECAD_PORT_FILE`: a connection metadata JSON file inside that directory.
- `DSH_FREECAD_TOKEN`: a random connection secret of at least 16 characters.

The listener binds only to `127.0.0.1`, chooses an available port, and writes
`{port,pid,protocolVersion:1}` to the connection file. Each newline-delimited
JSON-RPC 2.0 request has an ID and named parameters containing `token`. Socket
threads enqueue requests; a Qt timer performs all CAD operations on the GUI
thread. Long-running geometry operations may require terminating the dedicated
task process to cancel them.

Implemented methods:

| Method | Parameters | Result |
| --- | --- | --- |
| `hello` | none | Protocol, FreeCAD and Python versions, supported methods. |
| `probe` | none | Actual module/workbench availability and minimal object creation. |
| `create_bracket` | `outputPath`, optional width/depth/height/thickness/holeDiameter in mm | Parametric L-bracket and independent geometry checks. |
| `open_document` | `path` | Reopen a task-local bracket FCStd and check it. |
| `set_hole_diameter` | `diameter` in mm | Update the existing parameter, recompute, check geometry. |
| `inspect` | none | `ModelInspection` shared with the TypeScript contract. |
| `preview` | `modelId`, `versionId`, optional `tolerance` | Mesh, true CAD edges, version-bound face/edge mapping. |
| `save` | `path` | Save the current validated bracket in the task directory. |
| `close_document` | none | Close only the bridge-owned document. Save first if required. |
| `shutdown` | none | Close the bridge-owned document and exit the dedicated process. |

The initial vertical slice deliberately exposes typed bracket operations. It does
not execute arbitrary Python, import arbitrary model formats, implement general
assemblies or engineering drawings, or synchronize manual saves yet. The
capability probe does not claim those workflows have passed integration tests.

The FCStd contains standard Sketcher/PartDesign objects and a dimensions object;
it remains editable in FreeCAD without loading the bridge. Preview triangles map
to `FaceN` only within that exact model version. They are not stable cross-version
topological names.

Run transport/path/parameter tests without FreeCAD:

```sh
python3 -m unittest discover -s tests/python -p 'test_*.py'
```

With an already running bridge and its token in the environment, run real geometry
and save/reopen checks using `tests/python/bridge_smoke.py`. No existing user
documents are touched.
