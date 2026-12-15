"""Generation runner: shot task -> gates -> cache -> provider -> files + generation.json (docs/GENERATION.md).

Gates (checked before anything is sent anywhere):
  capability  the model must support the task's mode; inputs a service only takes as public URLs must be URLs
  inputs      local input files must exist (and, for server calls, live under the host's data folders)
  upload      a hosted model (uploads_inputs) with local input images needs allow_upload=True — ask the user first
  budget      a task with an estimated cost > 0 needs max_cost_usd >= the estimate (or RTVP_MAX_COST_USD)
  limits    account-level daily / monthly limits (rt_vp/gen/budget.py); paid requests are reserved in the ledger
            before they are sent and finalized with the charged (or estimated) amount
Cache: the output folder is named after the task's content hash (task + input bytes + model revision); a finished
result is returned as-is unless force=True — before any gate, so a cached paid result needs no consent and is free. Every result folder holds task.json and generation.json (provenance:
model, provider, tier, license, input hashes, timings, provider ids).
"""
import json
import os
import shutil
import time

from . import budget
from . import models as M
from .task import TaskError, file_sha256, is_url, iter_local_inputs, normalize_task, task_key

GEN_SCHEMA = "rtvp-generation/1"


class GateError(RuntimeError):
    """A request that needs the user's decision (or a fix) before it may run. `code` is machine-readable."""

    def __init__(self, code, message, **details):
        super().__init__(message)
        self.code, self.details = code, details

    def to_dict(self):
        return {"status": "needs_confirmation" if self.code in ("upload_consent_required", "budget_required") else "error",
                "code": self.code, "message": str(self), **self.details}


def provider_for(model):
    from .providers import comfyui, fal, mock, openai_compat
    table = {"mock": mock.PROVIDER, "comfyui": comfyui.PROVIDER, "fal": fal.PROVIDER, **openai_compat.PROVIDERS}
    return table[model.provider]


def list_models(check=False, options=None):
    out = []
    for m in M.all_models():
        d = m.to_dict()
        if check:
            try:
                ok, why = provider_for(m).available(m, options)
            except Exception as e:  # never let one backend break the listing
                ok, why = False, f"check failed: {e}"
            d.update({"available": ok, "availability": why})
        out.append(d)
    return out


def _under(path, roots):
    from ..platform_util import path_in
    p = os.path.realpath(path)
    return any(path_in(p, os.path.realpath(r)) for r in roots if r)


def validate(task, input_roots=None):
    """Normalize + capability / input checks. Returns (task, model, key, input hashes, local inputs)."""
    try:
        t = normalize_task(task)
        model = M.get(t["model"])
    except (TaskError, KeyError) as e:
        raise GateError("invalid_task", str(e).strip("'\""))
    if t["mode"] not in model.modes:
        raise GateError("unsupported_mode", f"{model.id} cannot do {t['mode']} (it does: {', '.join(model.modes)})")
    local = list(iter_local_inputs(t))
    for slot, path in local:
        base = slot.split("[")[0].split(".")[0]
        if base in model.url_inputs_only:
            raise GateError("url_input_required", f"{model.id} only accepts inputs.{slot} as a public https URL "
                                                  f"(no upload endpoint); got local file {path}", slot=slot)
        if not os.path.exists(path):
            raise GateError("invalid_task", f"inputs.{slot}: file not found: {path}")
        if input_roots is not None and not _under(path, input_roots):
            raise GateError("input_outside_data", f"inputs.{slot}: {path} is outside the data folders "
                                                  f"({', '.join(input_roots)})")
    key, hashes = task_key(t, model.rev)
    return t, model, key, hashes, local


def gates(t, model, local, allow_upload=False, max_cost_usd=None, out_root=None):
    """Upload consent, per-task budget and (with out_root) the account limits. Returns the cost estimate."""
    if model.uploads and local and not allow_upload:
        raise GateError("upload_consent_required",
                        f"{model.id} is a hosted service: {len(local)} local image(s) would be sent to {model.provider}. "
                        f"Ask the user, then retry with allow_upload=true (CLI: --allow-upload).",
                        files=[p for _, p in local], provider=model.provider)
    cost = model.estimate_cost(t)
    if max_cost_usd is None and os.environ.get("RTVP_MAX_COST_USD"):
        max_cost_usd = float(os.environ["RTVP_MAX_COST_USD"])
    if cost > 0 and (max_cost_usd is None or cost > float(max_cost_usd) + 1e-9):
        raise GateError("budget_required",
                        f"{model.id}: estimated cost ${cost:.3f} (list price). Ask the user, then retry with "
                        f"max_cost_usd >= {cost:.3f} (CLI: --max-cost {cost:.3f}).", estimated_cost_usd=cost,
                        max_cost_usd=max_cost_usd)
    if cost > 0 and out_root:
        try:
            budget.check(out_root, cost)
        except budget.BudgetExceeded as e:
            raise GateError("budget_exceeded", str(e), **e.details)
    return cost


def plan(task, allow_upload=False, max_cost_usd=None, input_roots=None, out_root=None):
    """Validate + gate a task without running it. Returns (normalized task, model, key, input hashes, cost)."""
    t, model, key, hashes, local = validate(task, input_roots)
    cost = gates(t, model, local, allow_upload, max_cost_usd, out_root)
    return t, model, key, hashes, cost


def result_dir(out_root, t, key):
    return os.path.join(out_root, "rtvp_gen", f"{_slug(t)}_{key[:12]}")


def cached_result(out_root, t, key):
    out_dir = result_dir(out_root, t, key)
    rec_path = os.path.join(out_dir, "generation.json")
    if not os.path.isfile(rec_path):
        return None
    rec = json.load(open(rec_path, encoding="utf-8"))
    if rec.get("status") == "ok" and all(os.path.exists(os.path.join(out_dir, o["file"])) for o in rec.get("outputs") or []):
        rec["cached"] = True
        rec["out_dir"] = out_dir
        return rec
    return None


def prepare(task, out_root, allow_upload=False, max_cost_usd=None, force=False, input_roots=None):
    """Everything before generation: validation, then the cache (a cached result needs no consent and costs
    nothing), then the gates. Returns (cached record or None, (t, model, key, hashes, cost))."""
    t, model, key, hashes, local = validate(task, input_roots)
    if not force:
        rec = cached_result(out_root, t, key)
        if rec:
            return rec, (t, model, key, hashes, 0.0)
    cost = gates(t, model, local, allow_upload, max_cost_usd, out_root)
    return None, (t, model, key, hashes, cost)


def run(task, out_root, allow_upload=False, max_cost_usd=None, force=False, progress=print, input_roots=None):
    """Prepare, then generate (or return the cached result). Returns the generation record (generation.json)."""
    rec, (t, model, key, hashes, cost) = prepare(task, out_root, allow_upload, max_cost_usd, force, input_roots)
    if rec:
        progress(f"[gen] cached: {rec['out_dir']}")
        return rec
    out_dir = result_dir(out_root, t, key)
    ok, why = provider_for(model).available(model, t.get("options"))
    if not ok:
        raise GateError("model_unavailable", f"{model.id} is not available: {why}")
    ledger_id = None
    if cost > 0:
        try:
            ledger_id = budget.reserve(out_root, model.id, key, cost)  # re-checks the limits under the ledger lock
        except budget.BudgetExceeded as e:
            raise GateError("budget_exceeded", str(e), **e.details)
    tmp = out_dir + ".partial"
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    with open(os.path.join(tmp, "task.json"), "w", encoding="utf-8") as f:
        json.dump(t, f, ensure_ascii=False, indent=1)
    progress(f"[gen] {model.id} {t['mode']} {t['width']}x{t['height']}"
             + (f" {t['seconds']}s@{t['fps']}" if t["kind"] == "video" else "")
             + (f" (est. ${cost:.3f})" if cost else "") + f" -> {out_dir}")
    t0 = time.time()
    rec = {"schema": GEN_SCHEMA, "status": "error", "key": key, "task": t, "model": model.to_dict(),
           "inputs": {slot: {"path": p, "sha256": hashes.get(slot)} for slot, p in iter_local_inputs(t)},
           "url_inputs": {k: v for k, v in (t.get("inputs") or {}).items() if is_url(v)},
           "estimated_cost_usd": cost, "uploaded_inputs": bool(model.uploads and hashes), "ledger_id": ledger_id,
           "created_at": time.strftime("%Y-%m-%d %H:%M:%S"), "rtvp_version": _version()}
    warn = []
    if model.commercial is not True:
        warn.append(f"license: {model.license} — check before commercial use")
    if model.regions:
        warn.append(f"regional restriction: {model.regions}")
    rec["license_warnings"] = warn
    try:
        res = provider_for(model).generate(t, model, tmp, progress=progress)
        rec.update({"status": "ok", "outputs": res.get("outputs") or [], "provider_meta": res.get("meta") or {}})
        for o in rec["outputs"]:
            fp = os.path.join(tmp, o["file"])
            if os.path.isfile(fp):
                o["sha256"] = file_sha256(fp)
        if ledger_id:
            meta = rec["provider_meta"]
            charged = meta.get("cost_usd", cost)
            rec["charged_usd"] = charged
            budget.finalize(out_root, ledger_id, "ok", charged, _provider_ids(meta),
                            note=None if "cost_usd" in meta else "list-price estimate")
    except Exception as e:
        rec.update({"error": f"{type(e).__name__}: {e}"})
        if ledger_id:
            # an error before the provider accepted the request costs nothing; after that it may be billed
            charged = cost if getattr(e, "maybe_billed", True) else 0.0
            rec["charged_usd"] = charged
            budget.finalize(out_root, ledger_id, "error", charged, getattr(e, "provider_ids", None),
                            note=f"{type(e).__name__}: {str(e)[:200]}")
        raise
    finally:
        rec["seconds"] = round(time.time() - t0, 2)
        with open(os.path.join(tmp, "generation.json"), "w", encoding="utf-8") as f:
            json.dump(rec, f, ensure_ascii=False, indent=1)
        if rec["status"] == "ok":
            shutil.rmtree(out_dir, ignore_errors=True)
            os.replace(tmp, out_dir)
    rec["out_dir"] = out_dir
    rec["cached"] = False
    progress(f"[gen] done in {rec['seconds']}s: " + ", ".join(o["file"] for o in rec["outputs"]))
    _archive_take(rec, t)
    return rec


def _archive_take(rec, t):
    """S3 (0.8.2): a generation made from a render take of an archived shot is listed in that shot's compare page."""
    try:
        from .. import shot_archive as sa
        rd = (t.get("shot") or {}).get("render_dir")
        sdir = sa.shot_dir_of(rd) if rd else None
        if not sdir:
            return
        files = {}
        for o in rec.get("outputs") or []:
            k = o.get("kind") or "file"
            if k in ("image", "video") and k not in files:
                files[k] = os.path.join(rec["out_dir"], o["file"])
        files["record"] = os.path.join(rec["out_dir"], "generation.json")
        model = (rec.get("model") or {}).get("id") or t.get("model")
        sa.add_take(sdir, "gen", info={"summary": f"{model} · {t.get('mode')}", "model": model, "mode": t.get("mode"),
                                       "source": os.path.relpath(rd, sdir).replace(os.sep, "/"),
                                       **({"charged_usd": rec["charged_usd"]} if rec.get("charged_usd") else {})},
                    files=files)
    except Exception as e:  # archiving never fails a generation
        print(f"[RT 3D VP Studio] shot archive: {e}")


def _provider_ids(meta):
    return {k: meta[k] for k in ("request_id", "prompt_id", "video_id", "endpoint", "remote_model") if meta.get(k)}


def task_from_render(render_dir, model, mode=None, prompt=None, style=None, frame=0, seconds=None, **extra):
    """Shot task from an RT VP render folder (rtvp.py render / rt_render_shot): size, fps, duration, frames and the
    shot prompt come from the render; `prompt` replaces the measured shot prompt, `style` is appended to it."""
    man = json.load(open(os.path.join(render_dir, "render.json"), encoding="utf-8"))
    frames = sorted(f for f in os.listdir(os.path.join(render_dir, "shader")) if f.endswith(".png")) \
        if os.path.isdir(os.path.join(render_dir, "shader")) else []
    if not frames:
        raise GateError("invalid_task", f"{render_dir}: no shader frames (render with the shader pass)")
    fp = lambda name: os.path.join(render_dir, "shader", name)
    mdl = M.get(model)
    video_modes = ("t2v", "i2v", "flf2v")
    if mode:
        kind = "video" if mode in video_modes else "image"
    else:  # models that can do both default to the image path
        kind = "image" if any(m in ("t2i", "i2i") for m in mdl.modes) else "video"
        mode = ("i2i" if "i2i" in mdl.modes else "t2i") if kind == "image" else ("flf2v" if "flf2v" in mdl.modes else mdl.modes[0])
    # content prompt: the user's words; the measured shot description (camera movement, framing, lens) is the
    # fallback, and for video it is appended as camera language
    shot_text = (man.get("prompt_en") or "").strip().rstrip(".")
    text = (prompt or "").strip().rstrip(".")
    if not text:
        text = shot_text
    elif mode in ("t2v", "i2v", "flf2v") and shot_text:
        text = f"{text}. Camera: {shot_text}"
    if style:
        text = f"{text}. {style.strip()}" if text else style.strip()
    inputs = {}
    if mode == "i2i":
        inputs["image"] = fp(frames[min(max(0, int(frame)), len(frames) - 1)])
    elif mode in ("i2v", "flf2v"):
        inputs["first_frame"] = fp(frames[0])
        if mode == "flf2v":
            inputs["last_frame"] = fp(frames[-1])
    task = {"model": model, "kind": kind, "mode": mode, "prompt": text, "width": man["width"], "height": man["height"],
            "inputs": inputs, "shot": {"name": man.get("shot"), "render_dir": os.path.abspath(render_dir),
                                       "prompt_en": man.get("prompt_en"), "prompt_zh": man.get("prompt_zh"),
                                       "frames": len(frames)}}
    if kind == "video":
        task["fps"] = int(man.get("fps") or 24)
        task["seconds"] = float(seconds) if seconds else round(len(frames) / task["fps"], 3)
    task.update({k: v for k, v in extra.items() if v is not None})
    return task


def _slug(t):
    import re
    s = (t.get("shot") or {}).get("name") or t["mode"]
    return (re.sub(r"[^\w.-]+", "_", f"{s}_{t['model'].split(':')[-1]}", flags=re.UNICODE).strip("_") or "gen")[:60]


def _version():
    try:
        from ..standalone import _plugin_version
        return _plugin_version()
    except Exception:
        return None
