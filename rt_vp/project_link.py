"""RT 3D VP Studio kernel — one project file, two hosts, one editor at a time (S1, 0.8.2).

A scene that belongs to a project carries `meta.rtvp_project = {"file": "<name>.rtvp.json", "revision": N}`. The file
in the projects folder (<data>/user/rtvp_projects) is the truth; the ComfyUI 🏛️3D Stage node keeps a copy of the scene
in its widget as a cache (downstream nodes read it), the studio keeps it in memory.

  revision  the project document's `revision` counts saves made through this module (and the studio's ProjectStore);
            every saved scene carries it in meta.rtvp_project.revision
  lock      <file>.lock next to the project: {holder, host, label, since, beat}. A holder renews it (beat) at least
            every LOCK_TTL / 3 seconds; a lock not renewed for LOCK_TTL seconds is free. Only the holder may save.
            `takeover` moves the lock to a new holder (the old one sees `lost` on its next renew or save).
  follow    the side without the lock follows the file: when the file's revision is newer than its copy, it reloads.
  run       ComfyUI execution (stage.StageBuilder.build_stage) renders the file's scene when the file is newer than the
            scene the node sent, so a stale browser tab never renders an old version.

Nothing here depends on ComfyUI or aiohttp; the HTTP routes are in server_core.py.
"""
import json
import os
import tempfile
import threading
import time

SUFFIX = ".rtvp.json"
LOCK_TTL = 20.0
_IO = threading.Lock()


class LinkError(Exception):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.code, self.details = code, details

    def to_dict(self):
        return {"status": "error", "code": self.code, "message": str(self), **self.details}


def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


# ---------------------------------------------------------------------------------------------- paths
def resolve(projects_dir, file):
    """Project file name (or path) -> absolute path inside projects_dir. Anything else is refused."""
    if not file or not isinstance(file, str):
        raise LinkError("invalid_file", "no project file given")
    name = os.path.basename(file.strip())
    if not name.endswith(SUFFIX):
        name += SUFFIX
    if name in (SUFFIX, "." + SUFFIX) or name.startswith("."):
        raise LinkError("invalid_file", f"bad project file name {file!r}")
    base = os.path.abspath(projects_dir)
    path = os.path.abspath(os.path.join(base, name))
    if os.path.dirname(path) != base:
        raise LinkError("invalid_file", f"project files live in {base}")
    return path


def list_projects(projects_dir):
    os.makedirs(projects_dir, exist_ok=True)
    out = []
    for fn in os.listdir(projects_dir):
        if fn.endswith(SUFFIX) and not fn.startswith("."):
            p = os.path.join(projects_dir, fn)
            out.append({"file": fn, "name": fn[: -len(SUFFIX)], "mtime": os.path.getmtime(p)})
    return sorted(out, key=lambda x: -x["mtime"])


# ---------------------------------------------------------------------------------------------- documents
def read_doc(path):
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    if not (isinstance(doc, dict) and isinstance(doc.get("scene"), dict)):
        raise LinkError("not_a_project", f"{os.path.basename(path)} is not an RT VP project")
    return doc


def revision_of(doc):
    try:
        return int(doc.get("revision") or 0)
    except (TypeError, ValueError):
        return 0


def stamp(scene, file, revision):
    """Put the link marker into a scene dict (in place) and return it."""
    meta = scene.setdefault("meta", {}) if isinstance(scene, dict) else {}
    if isinstance(meta, dict):
        # 0.9.0: dir = the file's folder (project folders, rt_vp/project_dir.py); links without it are older ones
        meta["rtvp_project"] = {"file": os.path.basename(file), "revision": int(revision),
                                "dir": os.path.dirname(os.path.abspath(file))}
    return scene


def link_of(scene):
    """-> {"file", "revision", "dir"} or None (dir None for links made before project folders)"""
    meta = scene.get("meta") if isinstance(scene, dict) else None
    lk = meta.get("rtvp_project") if isinstance(meta, dict) else None
    if isinstance(lk, dict) and lk.get("file"):
        d = lk.get("dir") if isinstance(lk.get("dir"), str) else None
        try:
            return {"file": str(lk["file"]), "revision": int(lk.get("revision") or 0), "dir": d}
        except (TypeError, ValueError):
            return {"file": str(lk["file"]), "revision": 0, "dir": d}
    return None


def write_doc(path, doc):
    """Atomic write (temp file + rename) of a project document."""
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".rtvp_", suffix=".tmp", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def info(path):
    doc = read_doc(path)
    return {"file": os.path.basename(path), "dir": os.path.dirname(path), "name": doc.get("name") or os.path.basename(path)[: -len(SUFFIX)],
            "revision": revision_of(doc), "modified_at": doc.get("modified_at"), "lock": lock_state(path)}


def read_scene(path):
    """-> (scene stamped with the link marker, revision)"""
    from .stage import rt_unpack_scene_obj
    doc = read_doc(path)
    rev = revision_of(doc)
    return stamp(rt_unpack_scene_obj(doc["scene"]), path, rev), rev


def create(path, scene, name=None, plugin_version=None, source=None):
    """New project from a scene (fails if the file exists). -> revision 1"""
    if os.path.exists(path):
        raise LinkError("exists", f"{os.path.basename(path)} already exists")
    doc = {"schema": "rtvp-project/1", "name": name or os.path.basename(path)[: -len(SUFFIX)], "created_at": _now(),
           "modified_at": _now(), "plugin_version": plugin_version, "source": source or {}, "revision": 1,
           "scene": stamp(dict(scene or {}), path, 1)}
    with _IO:
        write_doc(path, doc)
    return 1


def save_scene(path, scene, holder, base_revision=None, plugin_version=None):
    """Save a scene into the project. The caller must hold the lock; with base_revision, the file must still be at that
    revision (no lost update). -> new revision"""
    if not isinstance(scene, dict):
        raise LinkError("invalid_scene", "scene must be a JSON object")
    with _IO:
        lk = lock_state(path)
        if not lk.get("alive") or lk.get("holder") != holder:
            raise LinkError("not_holder", "this editor does not hold the project lock", lock=lk)
        doc = read_doc(path)
        cur = revision_of(doc)
        if base_revision is not None and int(base_revision) != cur:
            raise LinkError("conflict", f"the project changed (revision {cur}, this copy is {base_revision})",
                            revision=cur)
        rev = cur + 1
        doc.update(revision=rev, modified_at=_now(), scene=stamp(dict(scene), path, rev))
        if plugin_version:
            doc["plugin_version"] = plugin_version
        write_doc(path, doc)
    return rev


# ---------------------------------------------------------------------------------------------- lock
def _lock_path(path):
    return path + ".lock"


def lock_state(path):
    """-> {holder, host, label, since, beat, age, alive} or {alive: False}"""
    try:
        with open(_lock_path(path), encoding="utf-8") as f:
            lk = json.load(f)
    except Exception:
        return {"alive": False}
    age = time.time() - float(lk.get("beat") or 0)
    lk["age"] = round(age, 1)
    lk["alive"] = age < LOCK_TTL
    return lk


def acquire(path, holder, host, label="", takeover=False):
    """Take or renew the lock. -> {"status": "ok", lock} | {"status": "held", lock} (someone else holds it)."""
    if not os.path.isfile(path):
        raise LinkError("not_found", f"{os.path.basename(path)} does not exist")
    with _IO:
        lk = lock_state(path)
        if lk.get("alive") and lk.get("holder") != holder and not takeover:
            return {"status": "held", "lock": lk}
        now = time.time()
        since = lk.get("since") if lk.get("alive") and lk.get("holder") == holder else now
        new = {"holder": holder, "host": host, "label": label, "since": since, "beat": now}
        if takeover and lk.get("alive") and lk.get("holder") != holder:
            new["took_over_from"] = {k: lk.get(k) for k in ("holder", "host", "label")}
        write_doc(_lock_path(path), new)
        new.update(age=0.0, alive=True)
        return {"status": "ok", "lock": new}


def release(path, holder):
    with _IO:
        lk = lock_state(path)
        if lk.get("holder") == holder:
            try:
                os.remove(_lock_path(path))
            except FileNotFoundError:
                pass
            return True
    return False


# ---------------------------------------------------------------------------------------------- S2 bake
def bake_into_project(path, holder, host="comfyui", label="", node_id=None, base_revision=None):
    """S2 (0.8.2): bake what the ComfyUI graph adds to this project's 3D Stage into the project file (rt_vp/bake.py).
    Source: the node's last executed stage_out when it belongs to this project, else the project's own scene.
    Takes the lock for `holder` when it is free (never from another editor). -> {revision, report, written}"""
    from . import bake as bk
    res = acquire(path, holder, host, label)
    if res["status"] != "ok":
        raise LinkError("not_holder", "another editor holds the project lock", lock=res["lock"])
    scene, rev = read_scene(path)
    if base_revision is not None and int(base_revision) != rev:
        raise LinkError("conflict", f"the project changed (revision {rev}, this copy is {base_revision})", revision=rev)
    src = None
    lastrun = bk.last(node_id) if node_id is not None else None
    if lastrun:
        lk = link_of(lastrun["stage_out"]) or {}
        if lk.get("file") and os.path.basename(str(lk["file"])) == os.path.basename(path):
            src = lastrun["stage_out"]
    node = f"comfyui#{node_id}" if node_id is not None else None
    baked, rep = bk.bake(scene, src, node=node)
    rep["executed_at"] = lastrun["at"] if src is not None else None
    written = any(rep[k] for k in ("objects", "cameras", "models", "shots", "packets")) or rep["time"]
    if written:
        rev = save_scene(path, baked, holder, base_revision=rev)
    return {"revision": rev, "report": rep, "written": bool(written), "summary": bk.describe(rep)}


# ---------------------------------------------------------------------------------------------- ComfyUI execution
def newest_scene(scene, projects_dir):
    """Scene from a ComfyUI node -> the project's scene when the file is newer (else the scene unchanged)."""
    lk = link_of(scene)
    if not lk or not projects_dir:
        return scene, None
    try:
        from .project_dir import link_dir
        path = resolve(link_dir(lk.get("dir"), projects_dir), lk["file"])
        if not os.path.isfile(path):
            return scene, f"linked project {lk['file']} not found; rendering the node's copy"
        file_scene, rev = read_scene(path)
        if rev > lk["revision"]:
            return file_scene, f"rendering {lk['file']} revision {rev} (the node had revision {lk['revision']})"
    except Exception as e:
        return scene, f"linked project {lk.get('file')}: {e}; rendering the node's copy"
    return scene, None


def current_projects_dir():
    """ComfyUI: the standalone studio's current project folder (rt_vp/project_dir.py), else user/rtvp_projects."""
    from .project_dir import last
    return last() or default_projects_dir()


def default_projects_dir():
    """The projects folder of the host this process runs in (ComfyUI: <user dir>/rtvp_projects)."""
    try:
        import folder_paths
        return os.path.join(folder_paths.get_user_directory(), "rtvp_projects")
    except Exception:
        return None


# ---------------------------------------------------------------------------------------------- HTTP (both hosts)
def routes(host):
    """/rt_3d_vp/project/link/* — used by the ComfyUI 🏛️3D Stage node (and any page) to follow / edit a project.
    POST routes take application/json only (no cross-site form posts); files are limited to the projects folder."""
    from aiohttp import web
    import asyncio

    def pdir(d=None, new=False):
        """A file's folder: the link's dir (checked) or, for links without one, the legacy folder. new (list /
        create) -> the host's current folder unless a dir is given."""
        from .project_dir import link_dir
        cur = host.projects_dir()
        return cur if (new and not d) else link_dir(d, cur)

    def err(e, status=400):
        if isinstance(e, LinkError):
            code = {"not_found": 404, "conflict": 409, "not_holder": 409, "exists": 409}.get(e.code, 400)
            return web.json_response(e.to_dict(), status=code)
        return web.json_response({"status": "error", "message": f"{type(e).__name__}: {e}"}, status=status)

    async def body(request):
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType(text="application/json required")
        data = await request.json()
        if not isinstance(data, dict):
            raise web.HTTPBadRequest(text="JSON object required")
        return data

    def run(fn, *a):
        return asyncio.get_running_loop().run_in_executor(None, fn, *a)

    async def _list(request):
        try:
            return web.json_response({"status": "ok", "projects_dir": pdir(request.query.get("dir"), True),
                                      "projects": await run(list_projects, pdir(request.query.get("dir"), True))})
        except Exception as e:
            return err(e)

    async def _info(request):
        try:
            path = resolve(pdir(request.query.get("dir")), request.query.get("file"))
            if not os.path.isfile(path):
                raise LinkError("not_found", f"{os.path.basename(path)} does not exist")
            return web.json_response({"status": "ok", **(await run(info, path))})
        except Exception as e:
            return err(e)

    async def _scene(request):
        try:
            path = resolve(pdir(request.query.get("dir")), request.query.get("file"))
            if not os.path.isfile(path):
                raise LinkError("not_found", f"{os.path.basename(path)} does not exist")
            scene, rev = await run(read_scene, path)
            return web.json_response({"status": "ok", "file": os.path.basename(path), "dir": os.path.dirname(path), "revision": rev, "scene": scene,
                                      "lock": lock_state(path)})
        except Exception as e:
            return err(e)

    async def _lock(request):
        try:
            d = await body(request)
            path = resolve(pdir(d.get("dir")), d.get("file"))
            holder = str(d.get("holder") or "")
            if not holder:
                raise LinkError("invalid_holder", "holder required")
            act = d.get("action") or "acquire"
            if act == "release":
                return web.json_response({"status": "ok", "released": await run(release, path, holder)})
            res = await run(lambda: acquire(path, holder, str(d.get("host") or host.name), str(d.get("label") or ""),
                                            takeover=(act == "takeover")))
            res["revision"] = revision_of(read_doc(path))
            return web.json_response(res)
        except Exception as e:
            return err(e)

    async def _save(request):
        try:
            d = await body(request)
            path = resolve(pdir(d.get("dir")), d.get("file"))
            rev = await run(lambda: save_scene(path, d.get("scene"), str(d.get("holder") or ""), d.get("base_revision"),
                                               getattr(host, "plugin_version", None)))
            return web.json_response({"status": "ok", "file": os.path.basename(path), "dir": os.path.dirname(path), "revision": rev})
        except Exception as e:
            return err(e)

    async def _create(request):
        try:
            d = await body(request)
            path = resolve(pdir(d.get("dir"), True), d.get("file") or d.get("name"))
            rev = await run(lambda: create(path, d.get("scene") or {}, plugin_version=getattr(host, "plugin_version", None),
                                           source=d.get("source") or {"created_by": host.name}))
            return web.json_response({"status": "ok", "file": os.path.basename(path), "dir": os.path.dirname(path), "revision": rev})
        except Exception as e:
            return err(e)

    async def _bake(request):
        """S2: {file, holder, node_id?, base_revision?, host?, label?} -> bake into the project file."""
        try:
            d = await body(request)
            path = resolve(pdir(d.get("dir")), d.get("file"))
            holder = str(d.get("holder") or "")
            if not holder:
                raise LinkError("invalid_holder", "holder required")
            if not os.path.isfile(path):
                raise LinkError("not_found", f"{os.path.basename(path)} does not exist")
            res = await run(lambda: bake_into_project(path, holder, str(d.get("host") or host.name), str(d.get("label") or ""),
                                                      d.get("node_id"), d.get("base_revision")))
            return web.json_response({"status": "ok", "file": os.path.basename(path), "dir": os.path.dirname(path), **res})
        except Exception as e:
            return err(e)

    return [("POST", "/rt_3d_vp/project/link/bake", _bake),
            ("GET", "/rt_3d_vp/project/link/list", _list),
            ("GET", "/rt_3d_vp/project/link/info", _info),
            ("GET", "/rt_3d_vp/project/link/scene", _scene),
            ("POST", "/rt_3d_vp/project/link/lock", _lock),
            ("POST", "/rt_3d_vp/project/link/save", _save),
            ("POST", "/rt_3d_vp/project/link/create", _create)]
