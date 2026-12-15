"""RT 3D VP Studio kernel — sample projects (0.8.2).

samples/<key>.rtvp.json are ordinary project documents (built by tools/make_samples.py from agent ops) with an extra
"sample" block: title, description, walkthrough steps, and the ops they were built from. A sample is never opened in
place: copy() writes a new project into the projects folder (unique name), which then behaves like any other project
(studio, ComfyUI project link, archive).

  list_samples()                         -> [{key, title, description, walkthrough, cameras, frames, objects}]
  copy(key, projects_dir, name=None)     -> path of the new project
  routes(host)                           GET /rt_3d_vp/samples, POST /rt_3d_vp/samples/copy {key, name?}
"""
import json
import os
import re

PLUGIN_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SAMPLES_DIR = os.path.join(PLUGIN_DIR, "samples")
SUFFIX = ".rtvp.json"
_KEY = re.compile(r"^[A-Za-z0-9_\-]{1,64}$")


def _path(key):
    if not isinstance(key, str) or not _KEY.match(key):
        raise KeyError(f"unknown sample {key!r}")
    p = os.path.join(SAMPLES_DIR, key + SUFFIX)
    if not os.path.isfile(p):
        raise KeyError(f"unknown sample {key!r}")
    return p


def read(key):
    with open(_path(key), encoding="utf-8") as f:
        return json.load(f)


def _summary(key, doc):
    sc = doc.get("scene") or {}
    meta = sc.get("meta") or {}
    shots = [s for s in sc.get("camera_shots") or [] if isinstance(s, dict)]
    smp = doc.get("sample") or {}
    return {"key": key, "title": smp.get("title") or key, "description": smp.get("description") or "",
            "walkthrough": smp.get("walkthrough") or [],
            "cameras": [s.get("cameraName") or s.get("camera") or s.get("name") for s in shots],
            "frames": meta.get("total_frames") or meta.get("end_frame"), "objects": len(sc.get("objects") or [])}


def list_samples():
    out = []
    if os.path.isdir(SAMPLES_DIR):
        for fn in sorted(os.listdir(SAMPLES_DIR)):
            if fn.endswith(SUFFIX):
                key = fn[: -len(SUFFIX)]
                try:
                    out.append(_summary(key, read(key)))
                except Exception:
                    continue
    order = {"quickstart": 0}
    out.sort(key=lambda s: (order.get(s["key"], 1), s["key"]))
    return out


def scene_of(key):
    return read(key)["scene"]


def copy(key, projects_dir, name=None, plugin_version=None):
    """New project from a sample; never overwrites (name, name_2, ...). -> path."""
    from . import project_link as pl
    doc = read(key)
    base = re.sub(r"[^\w\-]+", "_", (name or key).strip(), flags=re.UNICODE).strip("_") or key
    os.makedirs(projects_dir, exist_ok=True)
    cand, i = base, 1
    while os.path.exists(os.path.join(projects_dir, cand + SUFFIX)):
        i += 1
        cand = f"{base}_{i}"
    path = os.path.join(projects_dir, cand + SUFFIX)
    scene = json.loads(json.dumps(doc["scene"]))
    (scene.setdefault("meta", {})).pop("rtvp_project", None)
    pl.create(path, scene, name=cand, plugin_version=plugin_version, source={"sample": key})
    return path


def routes(host):
    from aiohttp import web

    async def _list(request):
        return web.json_response({"status": "ok", "samples": list_samples()})

    async def _copy(request):
        try:
            data = await request.json()
        except Exception:
            data = {}
        try:
            path = copy(data.get("key"), host.projects_dir(), name=data.get("name"), plugin_version=host.plugin_version)
        except KeyError as e:
            return web.json_response({"status": "error", "message": str(e).strip("'\"")}, status=404)
        return web.json_response({"status": "ok", "path": path,
                                  "name": os.path.basename(path)[: -len(SUFFIX)]})

    return [("GET", "/rt_3d_vp/samples", _list), ("POST", "/rt_3d_vp/samples/copy", _copy)]
