"""FreeCAD GUI entry point. All ModelController calls stay on the Qt thread."""

import os
import platform
from pathlib import Path

from . import PROTOCOL_VERSION
from .model import ModelController
from .manual import ManualSaveObserver
from .protocol import RpcError
from .server import BridgeServer

_running = None


def start():
    global _running
    if _running is not None:
        return _running
    import FreeCAD as App
    import FreeCADGui as Gui
    from PySide import QtCore, QtGui

    execution_mode = "manual" if os.environ.get("DSH_FREECAD_MODE") == "manual" else "task"
    qt_platform = QtGui.QGuiApplication.platformName()
    if execution_mode == "task":
        if qt_platform not in ("offscreen", "minimal"):
            QtCore.QTimer.singleShot(0, QtCore.QCoreApplication.quit)
            raise RuntimeError("Background FreeCAD tasks require the offscreen or minimal Qt platform")
        QtCore.QCoreApplication.instance().setQuitOnLastWindowClosed(False)
        Gui.getMainWindow().hide()

    root = Path(os.environ["DSH_FREECAD_JOB_DIR"]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    port_file = Path(os.environ["DSH_FREECAD_PORT_FILE"]).resolve()
    port_file.relative_to(root)
    controller = ModelController(root)
    manual_observer = None

    def dispatch(method, params):
        nonlocal manual_observer
        if method == "create_part":
            return controller.create_part(params)
        if method == "create_drawing":
            return controller.create_drawing(params)
        if method == "open_drawing":
            return controller.open_drawing(params)
        if method == "inspect_drawing":
            return controller.inspect_drawing(params)
        if method == "export_drawing":
            return controller.export_drawing(params)
        if method == "hello":
            return {"protocolVersion": PROTOCOL_VERSION, "freecadVersion": ".".join(App.Version()[:3]),
                    "executionMode": execution_mode, "qtPlatform": qt_platform,
                    "mainWindowVisible": bool(Gui.getMainWindow().isVisible()),
                    "pythonVersion": platform.python_version(), "capabilities": ["create_bracket", "create_part", "open_document", "close_document", "set_hole_diameter", "inspect", "save", "preview", "probe", "start_manual_watch", "recompute_document", "import_model", "edit_model", "export_model", "capabilities", "create_assembly", "edit_assembly", "create_drawing", "open_drawing", "inspect_drawing", "export_drawing"]}
        if method == "create_assembly":
            return controller.create_assembly(params)
        if method == "edit_assembly":
            return controller.edit_assembly(params)
        if method == "capabilities":
            return controller.capabilities(params)
        if method == "import_model":
            return controller.import_model(params)
        if method == "edit_model":
            return controller.edit_model(params)
        if method == "export_model":
            return controller.export_model(params)
        if method == "start_manual_watch":
            document = controller._require()
            if manual_observer is None:
                manual_observer = ManualSaveObserver(root, document, lambda message: App.Console.PrintError(message + "\n"))
                App.addDocumentObserver(manual_observer)
                QtCore.QCoreApplication.instance().aboutToQuit.connect(manual_observer.close)
                _running["manual_observer"] = manual_observer
            elif not manual_observer.active:
                raise RpcError(-32020, "The manual document has already been closed")
            return {"watching": True, "documentName": document.Name}
        if method == "create_bracket":
            return controller.create(params)
        if method == "open_document":
            return controller.open(params)
        if method == "close_document":
            if manual_observer is not None and manual_observer.active:
                raise RpcError(-32020, "Close the manual document in FreeCAD to preserve unsaved editing choices")
            if controller.document is not None:
                App.closeDocument(controller.document.Name)
                controller.document = None
            return {"closed": True}
        if method == "set_hole_diameter":
            return controller.set_hole_diameter(params)
        if method == "recompute_document":
            document = controller._require()
            for obj in document.Objects:
                obj.touch()
            document.recompute()
            return controller.inspect()
        if method == "inspect":
            return controller.inspect()
        if method == "save":
            return controller.save(params)
        if method == "preview":
            return controller.preview(params)
        if method == "probe":
            return _probe(App)
        if method == "shutdown":
            if manual_observer is not None and manual_observer.active:
                raise RpcError(-32020, "Manual editing is active; detach the bridge instead of shutting down FreeCAD")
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
    document = App.newDocument("DSHCapabilityProbe", hidden=True)
    try:
        link = document.addObject("App::Link", "LinkProbe")
        result["App::Link"] = {"available": link is not None}
        if result.get("TechDraw", {}).get("available"):
            page = document.addObject("TechDraw::DrawPage", "PageProbe")
            result["TechDraw::DrawPage"] = {"available": page is not None}
    finally:
        App.closeDocument(document.Name)
    return result
