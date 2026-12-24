"""RT 3D VP Studio — build_model backend "comfyui" (0.9.3): any ComfyUI workflow that ends in a 3D file, here or on another machine.

Kept simple on purpose. New models, node packs and services need no change here: whatever the ComfyUI at the other end can run
is a workflow in API format ("Export (API)" in ComfyUI). RTVP queues it, waits, fetches the first 3D file it saved and hands
that to file_build.py like any other model file.

code: a workflow {"3": {"class_type": ..., "inputs": ...}, ...}, or
      {"workflow": <that, or the name of <library>/workflows/<name>.json>, "set": {"6.text": "a stone lion", "10.image": "/path/lion.png"}}
      "set" fills inputs by node id (or node title); a picture on this computer is uploaded to that ComfyUI
op:   comfy_url (else RTVP_COMFY_ENGINE_URL, else http://127.0.0.1:8188), allow_upload, allow_paid, and up / front / height ... of file_build
      paid nodes need the user's Comfy account: the environment variable COMFY_API_KEY of the studio
Asks first (needs the user's yes): pictures going to another machine, nodes that cost money.
"""
import json
import os
import tempfile
import urllib.parse

from . import asset_library as lib
from . import file_build
from .gen.providers import comfyui as engine
from .program_tools import slug

MESHES = (".glb", ".gltf", *file_build.THROUGH_BLENDER)
PICTURES = (".png", ".jpg", ".jpeg", ".webp", ".bmp")
TIMEOUT_S = 3600


def folder(input_dir):
    return os.path.join(lib.library_root(input_dir), "workflows")


def client(op):
    return engine.ComfyClient(op.get("comfy_url") or os.environ.get("RTVP_COMFY_ENGINE_URL") or engine.DEFAULT_URL)


def graph(input_dir, code):
    """-> (API graph, what to set)"""
    d = json.loads(code) if isinstance(code, str) and code.lstrip().startswith("{") else {"workflow": code}
    if "workflow" not in d:
        d = {"workflow": d}
    g = d["workflow"]
    if isinstance(g, str):
        file = os.path.join(folder(input_dir), slug(g) + ".json")
        if not os.path.isfile(file):
            there = sorted(f[:-5] for f in os.listdir(folder(input_dir))) if os.path.isdir(folder(input_dir)) else []
            raise ValueError(f'comfyui: no workflow "{g}"; there is {", ".join(there) or "none yet"} (rt_library action "save", kind "workflow")')
        with open(file, encoding="utf-8") as f:
            g = json.load(f)
    if not isinstance(g, dict) or not g or not all(isinstance(n, dict) and "class_type" in n for n in g.values()):
        raise ValueError('comfyui: a workflow in API format is needed ("Export (API)" in ComfyUI): {"<id>": {"class_type": ..., "inputs": {...}}}')
    return json.loads(json.dumps(g)), d.get("set") or {}


def make(input_dir, name, code, op, spec=None):
    g, wanted = graph(input_dir, code)
    cli = client(op)
    away = urllib.parse.urlsplit(cli.url).hostname not in ("127.0.0.1", "localhost", "::1")
    uploads = []
    for k, v in wanted.items():
        node, _, field = k.rpartition(".")
        ids = [i for i, n in g.items() if node in (i, (n.get("_meta") or {}).get("title"))]
        if len(ids) != 1 or not field:
            raise ValueError(f'comfyui: set "{k}": "<node id or title>.<input>"; the nodes are ' + ", ".join(f"{i} {n['class_type']}" for i, n in g.items())[:800])
        if isinstance(v, str) and v.lower().endswith(PICTURES) and os.path.isabs(v):
            if not os.path.isfile(v):
                raise ValueError(f"comfyui: there is no picture {v}")
            uploads.append((ids[0], field, v))
        g[ids[0]].setdefault("inputs", {})[field] = v
    if away and uploads and op.get("allow_upload") is not True:
        raise ValueError(f"needs_confirmation: {', '.join(v for _, _, v in uploads)} would be uploaded to {cli.url}. Ask the user; after a yes send the op with allow_upload: true")
    kinds = {n["class_type"] for n in g.values()}
    missing = sorted(k for k in kinds if not cli.object_info(k))
    if missing:
        raise ValueError(f"comfyui: the ComfyUI at {cli.url} has no node {', '.join(missing)}: a node pack is missing there (installing one is the user's decision)")
    paid = sorted(k for k in kinds if cli.object_info(k).get("api_node"))
    if paid and op.get("allow_paid") is not True:
        raise ValueError(f"needs_confirmation: {', '.join(paid)} call paid services with the user's Comfy account. Ask the user; after a yes send the op with allow_paid: true")
    for i, field, v in uploads:
        g[i]["inputs"][field] = cli.upload(v, os.path.basename(v))
    key = os.environ.get("COMFY_API_KEY") if paid else None  # the user's own, never in an op
    entry = cli.wait(cli.queue(g, {"api_key_comfy_org": key} if key else None), TIMEOUT_S, lambda *a: None)
    files = [it for _, it in engine._output_items(entry)]
    got = sorted((it for it in files if it["filename"].lower().endswith(MESHES)), key=lambda it: MESHES.index(os.path.splitext(it["filename"])[1].lower()))
    if not got:
        raise RuntimeError("comfyui: the workflow finished without a model file (" + ", ".join(MESHES) + "); it saved " + (", ".join(it["filename"] for it in files) or "nothing"))
    with tempfile.TemporaryDirectory(prefix="rtvp_comfy_") as tmp:
        one = cli.fetch(got[0], os.path.join(tmp, slug(name) + os.path.splitext(got[0]["filename"])[1].lower()))
        return file_build.take(input_dir, name, one, op, spec)


def templates(op=None):
    """[{name, title, description, tags, paid}] the workflows the ComfyUI at the other end offers, [] without one"""
    try:
        d = client(op or {})._req("GET", "/templates/index.json", timeout=2)
        return [dict(name=t["name"], title=t.get("title") or t["name"], description=t.get("description") or "", tags=[*(t.get("tags") or []), *(t.get("models") or [])],
                     paid=t.get("openSource") is False or "API" in (t.get("tags") or [])) for c in d for t in c.get("templates", [])]
    except Exception:  # noqa: BLE001  not running, or an older one
        return []


def build(input_dir, name, code, human=None, spec=None, op=None):
    from .blender_build import patiently
    keep = {k: v for k, v in (op or {}).items() if k in ("up", "front", "height", "scale", "ground", "comfy_url", "allow_upload", "allow_paid")}
    return patiently(make, input_dir, name, code, keep, spec)
