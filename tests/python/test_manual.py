import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))
from freecad_bridge.manual import ManualSaveObserver


class ManualSaveTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.file = self.root / "model.FCStd"
        self.file.write_bytes(b"saved-original")
        self.doc = SimpleNamespace(Name="Model", FileName=str(self.file))
        self.messages = []
        self.observer = ManualSaveObserver(self.root, self.doc, self.messages.append)

    def snapshots(self):
        return sorted((self.root / "saves").glob("*/snapshot.json"))

    def state(self):
        return json.loads((self.root / "editor-state.json").read_text())

    def test_only_completed_saves_of_owned_document_create_immutable_snapshots(self):
        self.assertEqual(self.snapshots(), [])
        # Unsaved edits and another document's save are not version events.
        self.doc.unsaved = "six-mm"
        other = SimpleNamespace(Name="Other", FileName=str(self.file))
        self.observer.slotFinishSaveDocument(other, str(self.file))
        self.assertEqual(self.snapshots(), [])
        self.file.write_bytes(b"saved-six-mm")
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        [manifest] = self.snapshots()
        metadata = json.loads(manifest.read_text())
        self.assertEqual(metadata["saveId"], manifest.parent.name)
        self.assertEqual(metadata["schemaVersion"], 1)
        self.assertEqual(metadata["modelSha256"], hashlib.sha256(b"saved-six-mm").hexdigest())
        self.file.write_bytes(b"later-eight-mm")
        self.assertEqual((manifest.parent / "model.FCStd").read_bytes(), b"saved-six-mm")
        self.assertEqual(self.state()["state"], "open")

    def test_duplicate_saved_bytes_do_not_create_repeated_events_but_reverting_does(self):
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        self.assertEqual(self.snapshots(), [])
        for content in (b"saved-six-mm", b"saved-six-mm", b"saved-original"):
            self.file.write_bytes(content)
            self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        self.assertEqual(len(self.snapshots()), 2)

    def test_save_as_copies_exact_event_file_without_modifying_it(self):
        with tempfile.TemporaryDirectory() as outside:
            saved_as = Path(outside) / "renamed.FCStd"
            saved_as.write_bytes(b"save-as-six-mm")
            self.doc.FileName = str(saved_as)
            self.observer.slotFinishSaveDocument(self.doc, str(saved_as))
            [manifest] = self.snapshots()
            self.assertEqual((manifest.parent / "model.FCStd").read_bytes(), b"save-as-six-mm")
            self.assertEqual(saved_as.read_bytes(), b"save-as-six-mm")
            self.assertEqual(self.file.read_bytes(), b"saved-original")

    def test_failed_snapshot_does_not_escape_callback_or_leave_a_publishable_event(self):
        self.file.write_bytes(b"saved-six-mm")
        with patch("freecad_bridge.manual.os.replace", side_effect=OSError("disk failure")):
            self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        self.assertEqual(self.snapshots(), [])
        self.assertEqual(list((self.root / "saves").iterdir()), [])
        self.assertEqual(self.file.read_bytes(), b"saved-six-mm")
        self.assertEqual(len(self.messages), 1)
        # A later successful save recovers the exact failed snapshot.
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        self.assertEqual(len(self.snapshots()), 1)
        self.assertEqual(self.state()["state"], "open")

    def test_read_failure_is_reported_and_closing_another_document_is_ignored(self):
        self.observer.slotFinishSaveDocument(self.doc, str(self.root / "missing.FCStd"))
        self.assertEqual(self.state()["state"], "error")
        self.assertIn("could not be synchronized", self.state()["error"])
        self.observer.slotDeletedDocument(SimpleNamespace(Name="Other"))
        self.assertTrue(self.observer.active)
        self.observer.slotDeletedDocument(self.doc)
        self.assertEqual(self.state()["state"], "closed")
        self.file.write_bytes(b"closed-edit")
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        self.assertEqual(self.snapshots(), [])


if __name__ == "__main__":
    unittest.main()
