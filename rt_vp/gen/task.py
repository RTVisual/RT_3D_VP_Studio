"""Shot task (rtvp-shot-task/1): the one intermediate format every generation backend consumes (docs/GENERATION.md).

A task says WHAT to generate (kind/mode, prompt, size, duration, seed) and WITH WHICH inputs (image paths or public
URLs: an init image, first/last frames, references, control passes). It never contains provider credentials.
Tasks are plain JSON dicts; `normalize_task` validates and fills defaults, `task_key` hashes the task together with
the bytes of its local inputs, so an identical request can be served from the cache instead of re-generating.
"""
import hashlib
import json
import os

SCHEMA = "rtvp-shot-task/1"
KINDS = {"image": ("t2i", "i2i"), "video": ("t2v", "i2v", "flf2v")}
INPUT_SLOTS = ("image", "first_frame", "last_frame")
LIST_SLOTS = ("references",)
CONTROL_SLOTS = ("depth", "normal", "pose", "mask", "color")


class TaskError(ValueError):
    pass


def is_url(v):
    return isinstance(v, str) and v.startswith(("http://", "https://"))


def _num(v, name, lo, hi, cast=float):
    try:
        x = cast(v)
    except (TypeError, ValueError):
        raise TaskError(f"{name}: expected a number, got {v!r}")
    if not (lo <= x <= hi):
        raise TaskError(f"{name}: {x} outside {lo}..{hi}")
    return x


def normalize_task(task):
    """Validate a task dict and return a normalized copy (defaults filled, mode inferred)."""
    if not isinstance(task, dict):
        raise TaskError("task must be an object")
    t = json.loads(json.dumps(task))  # deep copy, JSON-only values
    t["schema"] = SCHEMA
    inputs = t.get("inputs") or {}
    if not isinstance(inputs, dict):
        raise TaskError("inputs must be an object")
    inputs = {k: v for k, v in inputs.items() if v not in (None, "", [], {})}
    kind = t.get("kind") or ("video" if any(k in inputs for k in ("first_frame", "last_frame")) or t.get("seconds") else "image")
    if kind not in KINDS:
        raise TaskError(f"kind must be one of {sorted(KINDS)}")
    mode = t.get("mode")
    if not mode:
        if kind == "image":
            mode = "i2i" if inputs.get("image") else "t2i"
        else:
            mode = "flf2v" if inputs.get("last_frame") else ("i2v" if inputs.get("first_frame") or inputs.get("image") else "t2v")
    if mode not in KINDS[kind]:
        raise TaskError(f"mode {mode!r} does not fit kind {kind!r} (allowed: {', '.join(KINDS[kind])})")
    if kind == "video" and inputs.get("image") and not inputs.get("first_frame"):
        inputs["first_frame"] = inputs.pop("image")
    need = {"i2i": ("image",), "i2v": ("first_frame",), "flf2v": ("first_frame", "last_frame")}.get(mode, ())
    for slot in need:
        if not inputs.get(slot):
            raise TaskError(f"mode {mode} needs inputs.{slot}")
    for slot in list(inputs):
        if slot not in INPUT_SLOTS + LIST_SLOTS + ("control",):
            raise TaskError(f"unknown input slot {slot!r}")
    if "references" in inputs and not isinstance(inputs["references"], list):
        inputs["references"] = [inputs["references"]]
    ctrl = inputs.get("control") or {}
    for k in ctrl:
        if k not in CONTROL_SLOTS:
            raise TaskError(f"unknown control pass {k!r} (known: {', '.join(CONTROL_SLOTS)})")
    t["kind"], t["mode"], t["inputs"] = kind, mode, inputs
    t["prompt"] = str(t.get("prompt") or "").strip()
    if mode in ("t2i", "t2v") and not t["prompt"]:
        raise TaskError(f"mode {mode} needs a prompt")
    t["negative"] = str(t.get("negative") or "")
    t["width"] = int(_num(t.get("width") or 1024, "width", 16, 8192))
    t["height"] = int(_num(t.get("height") or (576 if kind == "video" else 1024), "height", 16, 8192))
    if kind == "video":
        t["seconds"] = round(_num(t.get("seconds") or 2.0, "seconds", 0.2, 60), 3)
        t["fps"] = int(_num(t.get("fps") or 24, "fps", 1, 120))
    else:
        t.pop("seconds", None)
        t.pop("fps", None)
    t["seed"] = int(_num(t.get("seed") if t.get("seed") is not None else 1, "seed", 0, 2 ** 53, int))
    if mode == "i2i":
        t["strength"] = round(_num(t.get("strength") if t.get("strength") is not None else 0.4, "strength", 0.01, 1.0), 4)
    t["model"] = str(t.get("model") or "")
    if not t["model"]:
        raise TaskError("model is required (see `rtvp.py models`)")
    t["options"] = t.get("options") if isinstance(t.get("options"), dict) else {}
    return t


def iter_local_inputs(task):
    """(slot, path) for every input that is a local file (not a URL)."""
    inp = task.get("inputs") or {}
    for slot in INPUT_SLOTS:
        v = inp.get(slot)
        if v and not is_url(v):
            yield slot, v
    for i, v in enumerate(inp.get("references") or []):
        if v and not is_url(v):
            yield f"references[{i}]", v
    for k, v in (inp.get("control") or {}).items():
        if v and not is_url(v):
            yield f"control.{k}", v


def file_sha256(path):
    h = hashlib.sha256()
    if os.path.isdir(path):
        for name in sorted(os.listdir(path)):
            fp = os.path.join(path, name)
            if os.path.isfile(fp):
                h.update(name.encode("utf-8"))
                with open(fp, "rb") as f:
                    h.update(hashlib.sha256(f.read()).digest())
        return h.hexdigest()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def task_key(task, model_rev=""):
    """Content hash: the normalized task (paths replaced by the sha256 of their bytes) + model revision."""
    t = json.loads(json.dumps(task))
    t.pop("shot", None)  # provenance only; does not change what is generated
    t.get("options", {}).pop("comfy_url", None)
    hashes = {}
    for slot, path in iter_local_inputs(task):
        if not os.path.exists(path):
            raise TaskError(f"inputs.{slot}: file not found: {path}")
        hashes[slot] = file_sha256(path)
    t["_input_sha256"] = hashes
    t["_model_rev"] = model_rev
    scrub = lambda v: (v if is_url(v) else "<local>") if isinstance(v, str) else (
        [scrub(x) for x in v] if isinstance(v, list) else ({k: scrub(x) for k, x in v.items()} if isinstance(v, dict) else v))
    t["inputs"] = scrub(t.get("inputs") or {})  # where a file lives does not matter, its bytes do
    blob = json.dumps(t, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest(), hashes
