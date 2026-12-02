"""Exercise the real editor replacement callback with isolated native boundaries.

An opened native document is clean even when the loaded bytes were previously
unsaved. These fakes keep memory, saved bytes and the GUI modified flag separate
so a rollback cannot pass merely by restoring one of those three states.
"""

import hashlib
import json
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))
from freecad_bridge import app as bridge_app


class Signal:
    def __init__(self):
        self.callbacks = []

    def connect(self, callback):
        self.callbacks.append(callback)


class Timer:
    def __init__(self):
        self.timeout = Signal()

    def setInterval(self, interval):
        pass

    def start(self):
        pass


class FakeServer:
    def __init__(self, token, dispatch):
        self.dispatch = dispatch
        self.port = 12345

    def start(self, port_file):
        pass

    def poll(self):
        pass


class Document:
    def __init__(self, path, memory, observers):
        self.Name = "WorkingModel"
        self.FileName = str(path)
        self.memory = memory
        self.observers = observers

    def saveCopy(self, path):
        Path(path).write_bytes(self.memory)
        for observer in self.observers:
            observer.slotFinishSaveDocument(self, path)


class GuiDocument:
    def __init__(self):
        self.modified = False
        self.view = SimpleNamespace(
            getCameraOrientation=lambda: SimpleNamespace(Q=(0, 0, 0, 1)),
            setCameraOrientation=lambda orientation: None,
        )

    def activeView(self):
        return self.view

    def setModified(self, modified):
        self.modified = modified


class WorkingDocumentRollbackTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.file = self.root / "model.FCStd"
        self.file.write_bytes(b"original-saved-geometry")
        self.observers = []
        self.docs = {}
        self.gui_docs = {}
        self.messages = []
        self.opened = []

        def native_open(_app, path, hidden=False):
            memory = Path(path).read_bytes()
            self.opened.append(memory)
            if memory == b"agent-open-failure":
                raise RuntimeError("Injected native open failure")
            document = Document(path, memory, self.observers)
            self.docs[document.Name] = document
            # Native open starts with a clean GUI document; rollback must opt
            # back into a save prompt for a restored unsaved preimage.
            self.gui_docs[document.Name] = GuiDocument()
            return document

        initial = native_open(None, self.file)

        def native_close(name):
            document = self.docs.pop(name)
            self.gui_docs.pop(name)
            for observer in self.observers:
                observer.slotDeletedDocument(document)

        native_app = SimpleNamespace(
            closeDocument=native_close,
            addDocumentObserver=self.observers.append,
            Console=SimpleNamespace(PrintError=self.messages.append, PrintMessage=self.messages.append),
        )
        native_gui = SimpleNamespace(getDocument=lambda name: self.gui_docs[name])
        qt_app = SimpleNamespace(aboutToQuit=Signal())
        qt_core = SimpleNamespace(QTimer=Timer, QCoreApplication=SimpleNamespace(instance=lambda: qt_app))
        qt_gui = SimpleNamespace(QGuiApplication=SimpleNamespace(platformName=lambda: "offscreen"))

        class Controller:
            def __init__(self, root):
                self.document = initial

            def _require(self):
                return self.document

            def _recompute_document(self):
                pass

            def _assert_valid(self):
                if self.document.memory == b"agent-invalid-geometry":
                    raise RuntimeError("Injected native validation failure")

            def _show(self):
                pass

        patches = [
            patch.dict(sys.modules, {"FreeCAD": native_app, "FreeCADGui": native_gui,
                                     "PySide": SimpleNamespace(QtCore=qt_core, QtGui=qt_gui)}),
            patch.dict("os.environ", {"DSH_FREECAD_MODE": "manual", "DSH_FREECAD_JOB_DIR": str(self.root),
                                      "DSH_FREECAD_PORT_FILE": str(self.root / "port.json"), "DSH_FREECAD_TOKEN": "fixture"}),
            patch.object(bridge_app, "_running", None),
            patch.object(bridge_app, "ModelController", Controller),
            patch.object(bridge_app, "BridgeServer", FakeServer),
            patch.object(bridge_app, "open_document", native_open),
            patch.object(bridge_app, "validate_native_archive", lambda source: None),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        self.running = bridge_app.start()
        self.running["server"].dispatch("start_manual_watch", {"baseVersionId": "initial-version"})
        self.observer = self.running["manual_observer"]
        self.controller = self.running["controller"]

    def replacement_command(self, content):
        command_id = str(uuid.uuid4())
        source = self.root / "commands" / command_id / "model.FCStd"
        source.parent.mkdir()
        source.write_bytes(content)
        (self.root / "commands" / (command_id + ".json")).write_text(json.dumps({
            "schemaVersion": 1, "commandId": command_id, "action": "replace",
            "sourcePath": str(source), "modelSha256": hashlib.sha256(content).hexdigest(),
            "versionId": "agent-version", "expectedRevision": self.observer.revision,
            "expectedModelSha256": self.observer.last_hash, "allowDiscardDirty": True,
            "expiresAt": time.time() * 1000 + 10000,
        }))
        return command_id

    def assert_failed_replacement_preserves_unsaved_work(self, candidate):
        document = self.controller.document
        document.memory = b"unsaved-user-geometry"
        self.gui_docs[document.Name].setModified(True)
        self.observer.slotChangedObject(SimpleNamespace(Document=document), "Width")
        revision = self.observer.revision
        command_id = self.replacement_command(candidate)
        self.observer.poll()

        receipt = json.loads((self.root / "results" / (command_id + ".json")).read_text())
        self.assertEqual(receipt["status"], "error")
        self.assertIn("Injected native", receipt["error"])
        restored = self.controller.document
        self.assertIsNot(restored, document)
        self.assertIs(self.observer.document, restored)
        self.assertEqual(restored.memory, b"unsaved-user-geometry")
        self.assertEqual(self.file.read_bytes(), b"original-saved-geometry")
        self.assertTrue(self.gui_docs[restored.Name].modified, "native close must still request saving the restored unsaved edits")
        self.assertTrue(self.observer.active)
        self.assertTrue(self.observer.dirty)
        self.assertEqual(self.observer.revision, revision)
        self.assertEqual(self.observer.base_version_id, "initial-version")
        self.assertEqual(list((self.root / "saves").iterdir()), [], "internal saveCopy/reload must not publish a manual save")
        self.assertEqual((self.root / "recovery" / command_id / "before.FCStd").read_bytes(), restored.memory)

        # The same restored document remains observed. A subsequent explicit
        # save publishes its recovered in-memory edit rather than the failed Agent candidate.
        self.file.write_bytes(restored.memory)
        self.gui_docs[restored.Name].setModified(False)
        self.observer.slotFinishSaveDocument(restored, str(self.file))
        snapshots = list((self.root / "saves").glob("*/model.FCStd"))
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(snapshots[0].read_bytes(), b"unsaved-user-geometry")
        self.assertFalse(self.observer.dirty)

    def test_validation_failure_restores_unsaved_geometry_and_native_save_prompt(self):
        self.assert_failed_replacement_preserves_unsaved_work(b"agent-invalid-geometry")

    def test_open_failure_restores_unsaved_geometry_and_native_save_prompt(self):
        self.assert_failed_replacement_preserves_unsaved_work(b"agent-open-failure")

    def test_clean_preimage_stays_clean_when_replacement_fails(self):
        command_id = self.replacement_command(b"agent-invalid-geometry")
        self.observer.poll()
        self.assertEqual(json.loads((self.root / "results" / (command_id + ".json")).read_text())["status"], "error")
        self.assertEqual(self.controller.document.memory, b"original-saved-geometry")
        self.assertEqual(self.file.read_bytes(), b"original-saved-geometry")
        self.assertFalse(self.gui_docs[self.controller.document.Name].modified)
        self.assertFalse(self.observer.dirty)


if __name__ == "__main__":
    unittest.main()
