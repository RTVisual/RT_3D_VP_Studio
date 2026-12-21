"""RT 3D VP Studio — standalone project files (M1b).

A project is one JSON file `<name>.rtvp.json`:

    {"schema": "rtvp-project/1", "name": "...", "created_at": "...", "modified_at": "...",
     "plugin_version": "...", "source": {...}, "scene": {<rt-scene/1 document>}}

Assets stay where the scene references them (input/3d_assets, serve_3d URLs), exactly as in a ComfyUI workflow.
"""
import json
import os
import re
import tempfile
import threading
import time

SCHEMA = "rtvp-project/1"
SUFFIX = ".rtvp.json"


def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def safe_name(name):
    s = re.sub(r"[^\w.\- ]+", "_", str(name or ""), flags=re.UNICODE).strip(" ._")
    return s[:80] or "untitled"


def is_project_doc(data):
    return isinstance(data, dict) and data.get("schema") == SCHEMA and isinstance(data.get("scene"), dict)


class ProjectStore:
    """The one project the standalone server is editing. Thread-safe; writes are atomic (temp file + rename)."""

    def __init__(self, projects_dir, plugin_version=None):
        self.projects_dir = os.path.abspath(projects_dir)
        self.plugin_version = plugin_version
        self._lock = threading.Lock()
        self.path = None
        self.name = "untitled"
        self.scene = {}
        self.created_at = _now()
        self.modified_at = None
        self.source = {}
        self.saved_revision = 0
        self.revision = 0
        # S1 (0.8.2, rt_vp/project_link.py): the file's save counter and the editor lock shared with ComfyUI
        self.file_revision = 0
        self.holder = None      # e.g. "studio:<pid>"; None = no locking (CLI use)
        self.read_only = False  # another editor (a ComfyUI tab) holds the lock
        self.lock = {"alive": False}
        self.bake_report = None  # S2 (0.8.2): what the last open baked (upstream ComfyUI items -> plain data)

    def _bake_loaded(self):
        """S2: a scene from ComfyUI may still carry graph content (stage_in objects, upstream shots, external models);
        nothing is connected here, so bake it into plain data instead of losing it at render time. Caller holds _lock."""
        from . import bake as bk
        self.bake_report = None
        if bk.needs_bake(self.scene):
            self.scene, rep = bk.bake(self.scene, node="studio:open")
            rep["summary"] = bk.describe(rep)
            self.bake_report = rep
            return True
        return False

    # ------------------------------------------------------------------ queries
    def snapshot(self):
        with self._lock:
            return {"path": self.path, "name": self.name, "scene": self.scene, "created_at": self.created_at,
                    "modified_at": self.modified_at, "source": self.source,
                    "dirty": self.revision != self.saved_revision, "projects_dir": self.projects_dir,
                    "file_revision": self.file_revision, "read_only": self.read_only, "baked": self.bake_report,
                    "lock": {k: self.lock.get(k) for k in ("holder", "host", "label", "alive", "age")}}

    def list_projects(self):
        os.makedirs(self.projects_dir, exist_ok=True)
        out = []
        for fn in os.listdir(self.projects_dir):
            if fn.endswith(SUFFIX):
                p = os.path.join(self.projects_dir, fn)
                out.append({"name": fn[: -len(SUFFIX)], "path": p, "mtime": os.path.getmtime(p)})
        return sorted(out, key=lambda x: -x["mtime"])

    def path_for_name(self, name):
        return os.path.join(self.projects_dir, safe_name(name) + SUFFIX)

    def is_allowed_path(self, path, roots):
        """HTTP callers may only touch project files under the given roots (CLI callers are not restricted)."""
        ap = os.path.abspath(path)
        if not ap.endswith(SUFFIX) and not ap.endswith(".json"):
            return False
        from .platform_util import path_in
        return any(path_in(ap, os.path.abspath(r)) for r in roots if r)

    # ------------------------------------------------------------------ mutations
    def new(self, name="untitled", scene=None, source=None):
        self.release_lock()
        with self._lock:
            self.path = None
            self.file_revision = 0
            self.read_only = False
            self.name = safe_name(name)
            self.scene = scene if isinstance(scene, dict) else {}
            self._bake_loaded()
            self.created_at = _now()
            self.modified_at = None
            self.source = source or {}
            self.revision += 1
            if not self.scene:
                self.saved_revision = self.revision  # a blank project has nothing to save until its first edit

    def open(self, path, node_id=None):
        """Open a project file, or import a ComfyUI workflow / scene JSON as a new (unsaved) project."""
        from .render_request import load_scene
        path = os.path.abspath(path)
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if is_project_doc(data):
            from .stage import rt_unpack_scene_obj
            from . import project_link as pl
            if self.path and os.path.abspath(self.path) != path:
                self.release_lock()
            with self._lock:
                self.path = path
                self.name = safe_name(data.get("name") or os.path.basename(path)[: -len(SUFFIX)])
                self.file_revision = pl.revision_of(data)
                self.scene = rt_unpack_scene_obj(data["scene"])
                if self._in_projects(path):
                    pl.stamp(self.scene, path, self.file_revision)
                self.created_at = data.get("created_at") or _now()
                self.modified_at = data.get("modified_at")
                self.source = data.get("source") or {}
                self.revision += 1
                self.saved_revision = self.revision
                if self._bake_loaded():
                    self.revision += 1  # baked in memory: unsaved until the next save (needs the lock)
            return
        scene, src = load_scene(path, node_id)
        base = os.path.basename(path)
        base = base[: -len(".json")] if base.endswith(".json") else base
        if src.get("kind") == "workflow" and src.get("node_id") is not None:
            base = f"{base}_stage{src['node_id']}"
        self.new(base, scene, {"imported_from": path, **src})

    def update_scene(self, scene):
        if self.read_only:
            from .project_link import LinkError
            raise LinkError("read_only", "another editor (ComfyUI) is editing this project; take over to edit here",
                            lock=self.lock)
        if isinstance(scene, str):
            scene = json.loads(scene) if scene.strip() else {}
        if not isinstance(scene, dict):
            raise ValueError("scene must be a JSON object")
        from .stage import rt_unpack_scene_obj
        with self._lock:
            self.scene = rt_unpack_scene_obj(scene)
            if self.path and self._in_projects(self.path):
                # the editor's copy may predate the save (no link, or no dir): the link is the project's, not the editor's
                from . import project_link as pl
                pl.stamp(self.scene, self.path, self.file_revision)
            self.revision += 1

    def _in_projects(self, path):
        # Windows: the same folder can come as D:\x or d:/x
        return os.path.normcase(os.path.dirname(os.path.abspath(path))) == os.path.normcase(os.path.abspath(self.projects_dir))

    def save(self, path=None):
        from . import project_link as pl
        with self._lock:
            target = os.path.abspath(path) if path else (self.path or self.path_for_name(self.name))
            if not target.endswith(SUFFIX):
                target = target[: -len(".json")] if target.endswith(".json") else target
                target += SUFFIX
            os.makedirs(os.path.dirname(target), exist_ok=True)
            same_file = self.path and os.path.abspath(self.path) == target
            prev_rev = 0
            if os.path.isfile(target):
                try:
                    prev_rev = pl.revision_of(pl.read_doc(target))
                except Exception:
                    prev_rev = 0
            if self.holder and os.path.isfile(target):
                # S1: only the lock holder writes, and never over a newer revision someone else saved
                if self.read_only:
                    raise pl.LinkError("read_only", "another editor (ComfyUI) is editing this project", lock=self.lock)
                lk = pl.lock_state(target)
                if lk.get("alive") and lk.get("holder") != self.holder:
                    raise pl.LinkError("not_holder", f"{os.path.basename(target)} is being edited elsewhere", lock=lk)
                if same_file and prev_rev != self.file_revision:
                    raise pl.LinkError("conflict", f"the project changed on disk (revision {prev_rev}, studio has "
                                                   f"{self.file_revision}); reload it first", revision=prev_rev)
            new_rev = prev_rev + 1 if same_file else (1 if not os.path.isfile(target) else prev_rev + 1)
            in_projects = self._in_projects(target)
            if in_projects:
                pl.stamp(self.scene, target, new_rev)
            self.modified_at = _now()
            doc = {"schema": SCHEMA, "name": os.path.basename(target)[: -len(SUFFIX)],
                   "created_at": self.created_at, "modified_at": self.modified_at,
                   "plugin_version": self.plugin_version, "source": self.source, "revision": new_rev,
                   "scene": self.scene}
            fd, tmp = tempfile.mkstemp(prefix=".rtvp_", suffix=".tmp", dir=os.path.dirname(target))
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(doc, f, ensure_ascii=False, indent=1)
                os.replace(tmp, target)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
            old_path = self.path
            self.path = target
            self.name = doc["name"]
            self.saved_revision = self.revision
            self.file_revision = new_rev
        if self.holder and old_path and os.path.abspath(old_path) != target:
            pl.release(os.path.abspath(old_path), self.holder)
        if self.holder:
            self.renew_lock()
        return target

    # ------------------------------------------------------------------ S1 editor lock (rt_vp/project_link.py)
    def _lockable(self):
        return bool(self.holder and self.path and os.path.isfile(self.path))

    def renew_lock(self, label="独立工作室"):
        """Take / keep the lock. Someone else holding it makes this store read-only. -> lock state"""
        from . import project_link as pl
        if not self._lockable():
            self.read_only, self.lock = False, {"alive": False}
            return self.lock
        res = pl.acquire(self.path, self.holder, "studio", label)
        self.lock = res["lock"]
        self.read_only = res["status"] != "ok"
        return self.lock

    def takeover(self, label="独立工作室"):
        """Take the lock from another editor and reload the file (it has that editor's last save)."""
        from . import project_link as pl
        if not self._lockable():
            return {"alive": False}
        res = pl.acquire(self.path, self.holder, "studio", label, takeover=True)
        self.lock, self.read_only = res["lock"], False
        self.reload_from_disk()
        return self.lock

    def release_lock(self):
        from . import project_link as pl
        if self._lockable():
            pl.release(self.path, self.holder)
        self.lock = {"alive": False}

    def file_is_newer(self):
        from . import project_link as pl
        if not (self.path and os.path.isfile(self.path)):
            return False
        try:
            return pl.revision_of(pl.read_doc(self.path)) > self.file_revision
        except Exception:
            return False

    def reload_from_disk(self):
        """Re-read the project file (keeps the lock state)."""
        if self.path and os.path.isfile(self.path):
            ro, lk = self.read_only, self.lock
            self.open(self.path)
            self.read_only, self.lock = ro, lk
