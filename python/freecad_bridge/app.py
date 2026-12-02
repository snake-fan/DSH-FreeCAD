"""FreeCAD GUI entry point. All ModelController calls stay on the Qt thread."""

import os
import platform
from pathlib import Path

from . import PROTOCOL_VERSION
from .model import ModelController
from .protocol import RpcError
from .server import BridgeServer

_running = None


def start():
    global _running
    if _running is not None:
        return _running
    import FreeCAD as App
    from PySide import QtCore

    root = Path(os.environ["DSH_FREECAD_JOB_DIR"]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    port_file = Path(os.environ["DSH_FREECAD_PORT_FILE"]).resolve()
    port_file.relative_to(root)
    controller = ModelController(root)

    def dispatch(method, params):
        if method == "hello":
            return {"protocolVersion": PROTOCOL_VERSION, "freecadVersion": ".".join(App.Version()[:3]),
                    "pythonVersion": platform.python_version(), "capabilities": ["create_bracket", "open_document", "close_document", "set_hole_diameter", "inspect", "save", "preview", "probe"]}
        if method == "create_bracket":
            return controller.create(params)
        if method == "open_document":
            return controller.open(params)
        if method == "close_document":
            if controller.document is not None:
                App.closeDocument(controller.document.Name)
                controller.document = None
            return {"closed": True}
        if method == "set_hole_diameter":
            return controller.set_hole_diameter(params)
        if method == "inspect":
            return controller.inspect()
        if method == "save":
            return controller.save(params)
        if method == "preview":
            return controller.preview(params)
        if method == "probe":
            return _probe(App)
        if method == "shutdown":
            def finish():
                server.stop()
                # Close only bridge-owned documents. Saving is an explicit prior operation.
                if controller.document is not None:
                    App.closeDocument(controller.document.Name)
                QtCore.QCoreApplication.quit()
            QtCore.QTimer.singleShot(200, finish)
            return {"stopping": True}
        raise RpcError(-32601, "Unknown bridge method: " + method)

    server = BridgeServer(os.environ["DSH_FREECAD_TOKEN"], dispatch)
    timer = QtCore.QTimer()
    timer.setInterval(20)
    timer.timeout.connect(server.poll)
    timer.start()
    server.start(port_file)
    _running = {"server": server, "timer": timer, "controller": controller}
    App.Console.PrintMessage("DSH FreeCAD bridge ready on loopback port %d\n" % server.port)
    return _running


def _probe(App):
    """Probe actual object creation/import, without claiming complete workbench support."""
    result = {}
    for name in ("Part", "Sketcher", "TechDraw", "TechDrawGui"):
        try:
            __import__(name)
            result[name] = {"available": True}
        except Exception as error:
            result[name] = {"available": False, "reason": str(error)}
    try:
        import FreeCADGui as Gui
        result["Assembly"] = {"available": any("Assembly" in str(key) for key in Gui.listWorkbenches())}
    except Exception as error:
        result["Assembly"] = {"available": False, "reason": str(error)}
    document = App.newDocument("DSHCapabilityProbe")
    try:
        link = document.addObject("App::Link", "LinkProbe")
        result["App::Link"] = {"available": link is not None}
        if result.get("TechDraw", {}).get("available"):
            page = document.addObject("TechDraw::DrawPage", "PageProbe")
            result["TechDraw::DrawPage"] = {"available": page is not None}
    finally:
        App.closeDocument(document.Name)
    return result
