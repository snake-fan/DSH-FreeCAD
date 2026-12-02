"""Persist snapshots of explicit saves without touching the editing document.

FreeCAD 1.1.4 invokes slotFinishSaveDocument(document, filename) on the GUI
thread. Copy the saved bytes there; Host validation happens on a separate copy
in another process, so unsaved changes can never leak into a published version.
"""

import hashlib
import json
import os
import shutil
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


def _write_json(path, value):
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    _sync_directory(path.parent)


class ManualSaveObserver:
    def __init__(self, root, document, report_error=None):
        self.root = Path(root).resolve()
        self.document = document
        self.report_error = report_error or (lambda message: None)
        self.active = True
        self.last_hash = None
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / "saves").mkdir(exist_ok=True)
        # Starting observation does not create a save event.
        filename = getattr(document, "FileName", "")
        if filename and Path(filename).is_file():
            self.last_hash = hashlib.sha256(Path(filename).read_bytes()).hexdigest()
        self._state("open")

    def _state(self, state, error=None):
        payload = {"state": state, "updatedAt": _now(), "pid": os.getpid()}
        if error is not None:
            payload["error"] = str(error)
        _write_json(self.root / "editor-state.json", payload)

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
        if not self.active or document != self.document:
            return
        stage = None
        try:
            source = Path(filename)
            # filename comes from FreeCAD's completed save event for this exact
            # document, including Save As. It is read only, never a write target.
            before = source.stat()
            model_bytes = source.read_bytes()
            after = source.stat()
            if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
                raise OSError("Saved file changed while taking its snapshot")
            if not model_bytes:
                raise OSError("Saved file is empty")
            digest = hashlib.sha256(model_bytes).hexdigest()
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
        if document == self.document:
            self.close()

    def close(self):
        if not self.active:
            return
        self.active = False
        try:
            self._state("closed")
        except Exception as error:
            self._failure(error)
