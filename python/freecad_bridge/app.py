"""FreeCAD GUI entry point. All ModelController calls stay on the Qt thread."""

import os
import platform
import shutil
from pathlib import Path

from . import PROTOCOL_VERSION
from .model import ModelController
from .manual import ManualSaveObserver, _sync_file, _sync_directory
from .protocol import RpcError
from .server import BridgeServer
from .document import validate_native_archive
from .assembly import open_document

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

    def replace_working_document(source, recovery):
        """Replace the single editor document without starting or focusing a window.

        The observer calls this on the GUI thread after its revision check. A
        private saveCopy preserves even discarded unsaved edits for recovery.
        After an explicit Save As, the document's newly saved path becomes the
        working file. The observer checks that path and its saved hash first.
        """
        validate_native_archive(source)
        document = controller._require()
        recovery.mkdir(parents=True, exist_ok=False)
        backup = recovery / "before.FCStd"
        document.saveCopy(str(backup))
        if not backup.is_file() or not backup.stat().st_size:
            raise RuntimeError("Could not preserve the current editing document")
        _sync_file(backup)
        target = Path(document.FileName).resolve()
        old_saved = recovery / "saved.FCStd"
        if target.is_file():
            shutil.copyfile(target, old_saved)
            _sync_file(old_saved)
        _sync_directory(recovery)
        _sync_directory(recovery.parent)
        # Atomic byte replacement keeps the path stable across every revision.
        incoming = target.with_name("." + target.name + "." + recovery.name + ".incoming")
        with incoming.open("wb") as stream:
            stream.write(source.read_bytes())
            stream.flush()
            os.fsync(stream.fileno())
        camera = None
        try:
            camera = Gui.getDocument(document.Name).activeView().getCameraOrientation()
        except Exception:
            pass
        App.closeDocument(document.Name)
        controller.document = None
        try:
            os.replace(incoming, target)
            _sync_directory(target.parent)
            # The target comes only from the observed native document, never a
            # caller-supplied path. This also supports explicit Save As files.
            controller.document = open_document(App, target, hidden=execution_mode != "manual")
            controller._recompute_document()
            controller._assert_valid()
            controller._show()
            if camera is not None:
                try:
                    Gui.getDocument(controller.document.Name).activeView().setCameraOrientation(camera.Q)
                except Exception:
                    pass
            return controller.document
        except Exception:
            if controller.document is not None:
                App.closeDocument(controller.document.Name)
                controller.document = None
            # Restore the full in-memory preimage, including unsaved geometry.
            # Keep dirty state and the recovery copy if reopening itself fails.
            shutil.copyfile(backup, target)
            try:
                # A user's unfinished edit can be temporarily invalid geometry.
                # Recovery must restore it without imposing publication checks.
                controller.document = open_document(App, target, hidden=execution_mode != "manual")
                manual_observer.document = controller.document
                # Opening the recovery copy normally clears FreeCAD's modified
                # flag. Restore it so closing the window still asks to save the
                # user's unfinished edits after a failed replacement.
                Gui.getDocument(controller.document.Name).setModified(manual_observer.dirty)
            finally:
                if old_saved.is_file():
                    shutil.copyfile(old_saved, target)
            raise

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
                manual_observer = ManualSaveObserver(root, document, lambda message: App.Console.PrintError(message + "\n"),
                                                     params.get("baseVersionId"), replace_working_document)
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
    editor_timer = QtCore.QTimer()
    editor_timer.setInterval(150)
    editor_timer.timeout.connect(lambda: manual_observer.poll() if manual_observer is not None else None)
    editor_timer.start()
    server.start(port_file)
    _running = {"server": server, "timer": timer, "editor_timer": editor_timer, "controller": controller}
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
