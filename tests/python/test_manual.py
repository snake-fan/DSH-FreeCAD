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
        self.doc.FileName = str(self.root / "missing.FCStd")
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

    def command(self, **overrides):
        command_id = str(uuid.uuid4())
        source = self.root / "commands" / command_id / "model.FCStd"
        source.parent.mkdir()
        source.write_bytes(b"agent-eight-mm")
        command = {"schemaVersion": 1, "commandId": command_id, "action": "replace",
                   "sourcePath": str(source), "modelSha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                   "versionId": "agent-version", "expectedRevision": self.observer.revision,
                   "expectedModelSha256": self.observer.last_hash, "allowDiscardDirty": False,
                   "expiresAt": time.time() * 1000 + 10000, **overrides}
        (self.root / "commands" / (command_id + ".json")).write_text(json.dumps(command))
        return command_id

    def receipt(self, command_id):
        return json.loads((self.root / "results" / (command_id + ".json")).read_text())

    def replacement(self, source, recovery):
        recovery.mkdir(parents=True)
        (recovery / "before.FCStd").write_bytes(self.file.read_bytes())
        self.file.write_bytes(source.read_bytes())
        # Internal reload callbacks must not close the observer or publish a save.
        self.observer.slotDeletedDocument(self.doc)
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        return self.doc

    def test_clean_replace_updates_same_file_and_is_idempotent_without_save_event(self):
        self.observer.replace_document = self.replacement
        command_id = self.command()
        self.observer.poll()
        self.assertEqual(self.receipt(command_id)["status"], "applied")
        self.assertEqual(self.file.read_bytes(), b"agent-eight-mm")
        self.assertEqual(self.state()["baseVersionId"], "agent-version")
        self.assertEqual(self.state()["lastCommandId"], command_id)
        self.assertEqual(self.state()["revision"], 1)
        self.assertTrue(self.observer.active)
        self.assertEqual(self.snapshots(), [])
        # Missing receipt after durable state must recover without replacing again.
        (self.root / "results" / (command_id + ".json")).unlink()
        self.observer.poll()
        self.assertEqual(self.receipt(command_id)["status"], "applied")
        self.assertEqual(self.state()["revision"], 1)

    def test_unsaved_changes_and_stale_explicit_choices_cannot_be_overwritten(self):
        self.observer.replace_document = self.replacement
        stale_choice = self.command(allowDiscardDirty=True)
        self.observer.slotChangedObject(SimpleNamespace(Document=self.doc), "Width")
        automatic = self.command()
        self.observer.poll()
        self.assertTrue(self.state()["dirty"])
        self.assertEqual(self.receipt(stale_choice)["status"], "conflict")
        self.assertEqual(self.receipt(automatic)["status"], "conflict")
        self.assertEqual(self.file.read_bytes(), b"saved-original")
        accepted = self.command(allowDiscardDirty=True)
        self.observer.poll()
        self.assertEqual(self.receipt(accepted)["status"], "applied")
        self.assertFalse(self.state()["dirty"])

    def test_saved_snapshot_carries_loaded_baseline_and_monotonic_revision(self):
        self.observer.base_version_id = "loaded-version"
        self.observer.slotChangedDocument(self.doc, "Label")
        self.file.write_bytes(b"saved-six-mm")
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        metadata = json.loads(self.snapshots()[0].read_text())
        self.assertEqual(metadata["baseVersionId"], "loaded-version")
        self.assertEqual(metadata["revision"], 2)
        self.assertFalse(self.state()["dirty"])
        self.observer.slotChangedObject(SimpleNamespace(Document=self.doc), "Width")
        self.observer.poll()
        self.assertTrue(self.state()["dirty"])
        self.assertGreater(self.state()["revision"], metadata["revision"])

    def test_expiry_external_file_change_and_unowned_source_are_rejected(self):
        self.observer.replace_document = self.replacement
        expired = self.command(expiresAt=1)
        unowned = self.command(sourcePath=str(self.file))
        self.observer.poll()
        self.assertEqual(self.receipt(expired)["status"], "conflict")
        self.assertEqual(self.receipt(unowned)["status"], "error")
        changed = self.command()
        self.file.write_bytes(b"external-edit")
        self.observer.poll()
        self.assertEqual(self.receipt(changed)["status"], "conflict")
        self.assertEqual(self.file.read_bytes(), b"external-edit")

    def test_applied_receipt_survives_state_failure_and_later_manual_save(self):
        self.observer.replace_document = self.replacement
        command_id = self.command()
        with patch.object(self.observer, "_state", side_effect=OSError("state write failed")):
            self.observer.poll()
        receipt = self.receipt(command_id)
        self.assertEqual(receipt["status"], "applied")
        self.assertEqual(receipt["modelSha256"], hashlib.sha256(b"agent-eight-mm").hexdigest())
        # Lost receipt; a later native save must not change the command identity.
        (self.root / "results" / (command_id + ".json")).unlink()
        self.file.write_bytes(b"saved-ten-mm")
        self.observer.slotFinishSaveDocument(self.doc, str(self.file))
        self.observer.poll()
        recovered = self.receipt(command_id)
        self.assertEqual(recovered["status"], "applied")
        self.assertEqual(recovered["modelSha256"], receipt["modelSha256"])
        self.assertEqual(recovered["revision"], receipt["revision"])
        self.assertNotEqual(self.state()["modelSha256"], recovered["modelSha256"])

    def test_save_copy_does_not_change_the_working_model(self):
        exported = self.root / "export.FCStd"
        exported.write_bytes(b"export-only")
        self.observer.slotFinishSaveDocument(self.doc, str(exported))
        self.assertEqual(self.snapshots(), [])
        self.assertEqual(self.observer.last_hash, hashlib.sha256(b"saved-original").hexdigest())


if __name__ == "__main__":
    unittest.main()
