"""Persist snapshots of explicit saves without touching the editing document.

FreeCAD 1.1.4 invokes slotFinishSaveDocument(document, filename) on the GUI
thread. Copy the saved bytes there; Host validation happens on a separate copy
in another process, so unsaved changes can never leak into a published version.
"""

import hashlib
import json
import os
import shutil
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _sync_directory(path):
    # Windows does not expose directory fsync through Python's os.open.
    if os.name == "nt":
        return
    fd = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _sync_file(path):
    with Path(path).open("rb") as stream:
        os.fsync(stream.fileno())


def _write_json(path, value):
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    _sync_directory(path.parent)


class ManualSaveObserver:
    def __init__(self, root, document, report_error=None, base_version_id=None, replace_document=None):
        self.root = Path(root).resolve()
        self.document = document
        self.report_error = report_error or (lambda message: None)
        self.active = True
        self.last_hash = None
        self.base_version_id = base_version_id
        self.replace_document = replace_document
        self.revision = 0
        self.dirty = False
        self.suspended = False
        self.last_command_id = None
        self.last_command_result = None
        self.last_filename = None
        self.state_pending = False
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / "saves").mkdir(exist_ok=True)
        (self.root / "commands").mkdir(exist_ok=True)
        (self.root / "results").mkdir(exist_ok=True)
        # Starting observation does not create a save event.
        filename = getattr(document, "FileName", "")
        if filename and Path(filename).is_file():
            self.last_hash = hashlib.sha256(Path(filename).read_bytes()).hexdigest()
            self.last_filename = Path(filename).resolve()
        self._state("open")

    def _state(self, state, error=None):
        payload = {"state": state, "updatedAt": _now(), "pid": os.getpid(),
                   "protocolVersion": 2, "revision": self.revision, "dirty": self.dirty,
                   "modelSha256": self.last_hash, "baseVersionId": self.base_version_id,
                   "lastCommandId": self.last_command_id, "lastCommandResult": self.last_command_result}
        if error is not None:
            payload["error"] = str(error)
        _write_json(self.root / "editor-state.json", payload)
        self.state_pending = False

    def _changed(self, document):
        if not self.active or self.suspended or document != self.document:
            return
        self.revision += 1
        self.dirty = True
        self.state_pending = True

    def slotChangedObject(self, obj, prop):
        self._changed(getattr(obj, "Document", None))

    def slotCreatedObject(self, obj):
        self._changed(getattr(obj, "Document", None))

    def slotDeletedObject(self, obj):
        self._changed(getattr(obj, "Document", None))

    def slotChangedDocument(self, document, prop):
        self._changed(document)

    def slotUndoDocument(self, document):
        self._changed(document)

    def slotRedoDocument(self, document):
        self._changed(document)

    def poll(self):
        """Process owned-file commands on the same Qt thread as document edits.

        Revisions are checked here, not when Host reads state: a keystroke or save
        between those operations must reject replacement, including explicit choices.
        """
        if not self.active or self.suspended:
            return
        try:
            if self.state_pending:
                self._state("open")
            for path in sorted((self.root / "commands").glob("*.json")):
                command_id = path.stem
                try:
                    if str(uuid.UUID(command_id)) != command_id:
                        continue
                except ValueError:
                    continue
                receipt = self.root / "results" / path.name
                if receipt.exists():
                    continue
                self._apply_command(path, receipt, command_id)
        except Exception as error:
            self._failure(error)

    def _apply_command(self, path, receipt, command_id):
        result = {"commandId": command_id, "status": "error"}
        try:
            command = json.loads(path.read_text(encoding="utf-8"))
            if command.get("schemaVersion") != 1 or command.get("commandId") != command_id or command.get("action") != "replace":
                raise ValueError("Invalid editor synchronization command")
            version = command.get("versionId")
            if not isinstance(version, str) or not version:
                raise ValueError("Missing target version")
            result["versionId"] = version
            expires = command.get("expiresAt")
            if isinstance(expires, str):
                expires = datetime.fromisoformat(expires.replace("Z", "+00:00")).timestamp() * 1000
            if self.last_command_id == command_id and self.base_version_id == version:
                # State is durable before the receipt; recover a failed receipt write.
                _write_json(receipt, self.last_command_result)
                return
            elif not isinstance(expires, (int, float)) or expires <= time.time() * 1000:
                result.update(status="conflict", error="Editor synchronization command expired; refresh and choose again")
            elif (command.get("expectedRevision") != self.revision
                  or command.get("expectedModelSha256") != self.last_hash
                  or (self.dirty and command.get("allowDiscardDirty") is not True)):
                result.update(status="conflict", error="FreeCAD changed since the displayed state; save or refresh before choosing")
            else:
                current = Path(self.document.FileName).resolve()
                if current != self.last_filename or hashlib.sha256(current.read_bytes()).hexdigest() != self.last_hash:
                    result.update(status="conflict", error="The working file changed outside FreeCAD; refresh before choosing")
                else:
                    source = Path(command.get("sourcePath", "")).resolve()
                    expected_source = self.root / "commands" / command_id / "model.FCStd"
                    if source != expected_source or expected_source.is_symlink() or expected_source.parent.is_symlink():
                        raise ValueError("Replacement source must belong to this editor command")
                    if hashlib.sha256(source.read_bytes()).hexdigest() != command.get("modelSha256"):
                        raise ValueError("Replacement model checksum does not match")
                    if self.replace_document is None:
                        raise ValueError("This editor cannot synchronize a replacement")
                    self.suspended = True
                    try:
                        self.document = self.replace_document(source, self.root / "recovery" / command_id)
                    finally:
                        self.suspended = False
                    self.last_hash = command["modelSha256"]
                    self.base_version_id = version
                    self.last_command_id = command_id
                    self.revision += 1
                    self.dirty = False
                    result["status"] = "applied"
                    result.update(revision=self.revision, modelSha256=self.last_hash, baseVersionId=version)
                    # Preserve this exact acknowledgement even if the user edits
                    # again before Host recovers a missing receipt file.
                    self.last_command_result = dict(result)
                    self._state("open")
        except Exception as error:
            result["error"] = str(error)
        result.update(revision=self.revision, modelSha256=self.last_hash, baseVersionId=self.base_version_id)
        _write_json(receipt, result)

    def _failure(self, error):
        # A broken plugin destination must never make the user's save fail.
        message = "Saved model could not be synchronized: " + str(error)
        try:
            self._state("error", message)
        except Exception:
            pass
        try:
            self.report_error(message)
        except Exception:
            pass

    def slotFinishSaveDocument(self, document, filename):
        if not self.active or self.suspended or document != self.document:
            return
        stage = None
        try:
            source = Path(filename)
            # Save Copy is an export, not a change of the active working file.
            # Only a completed Save/Save As can adopt the editor's new path.
            if source.resolve() != Path(document.FileName).resolve():
                return
            before = source.stat()
            model_bytes = source.read_bytes()
            after = source.stat()
            if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
                raise OSError("Saved file changed while taking its snapshot")
            if not model_bytes:
                raise OSError("Saved file is empty")
            digest = hashlib.sha256(model_bytes).hexdigest()
            self.last_filename = source.resolve()
            self.revision += 1
            self.dirty = False
            if digest == self.last_hash:
                self._state("open")
                return
            save_id = str(uuid.uuid4())
            save_root = self.root / "saves"
            stage = save_root / ("." + save_id + ".tmp")
            stage.mkdir()
            with (stage / "model.FCStd").open("wb") as stream:
                stream.write(model_bytes)
                stream.flush()
                os.fsync(stream.fileno())
            _write_json(stage / "snapshot.json", {
                "schemaVersion": 1, "saveId": save_id, "createdAt": _now(),
                "modelSha256": digest,
                "baseVersionId": self.base_version_id, "revision": self.revision,
            })
            _sync_directory(stage)
            os.replace(stage, save_root / save_id)
            stage = None
            _sync_directory(save_root)
            self.last_hash = digest
            self._state("open")
        except Exception as error:
            self._failure(error)
        finally:
            if stage is not None:
                shutil.rmtree(stage, ignore_errors=True)

    def slotDeletedDocument(self, document):
        if not self.suspended and document == self.document:
            self.close()

    def close(self):
        if not self.active:
            return
        self.active = False
        try:
            self._state("closed")
        except Exception as error:
            self._failure(error)
