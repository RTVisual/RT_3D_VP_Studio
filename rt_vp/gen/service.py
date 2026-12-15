"""HTTP API for generation, shared by both hosts (ComfyUI extension and `rtvp.py serve`):

  GET  /rt_3d_vp/gen/models[?check=1]   registry (+ availability: keys set, ComfyUI nodes / model files present)
  POST /rt_3d_vp/gen/submit             {task | from_render, allow_upload, max_cost_usd, force, wait}
        -> needs_confirmation (upload consent / budget, nothing sent) | error | running {job_id} | ok {result}
  GET  /rt_3d_vp/gen/job?id=...         {status, log, result | error}
  GET  /rt_3d_vp/gen/budget             spend today / this month, limits, recent paid requests (read-only)

`from_render`: {render_dir, model, mode?, prompt?, style?, frame?, seconds?, strength?, width?, height?, seed?, options?}
builds the task from an RT VP render folder (rt_render_shot / rtvp.py render). Local input files must live under the
host's input / output / temp folders. Gates are evaluated before a job starts, so a refusal never sends anything.
"""
import os
import threading
import time
import uuid

from . import runner

_JOBS = {}
_LOCK = threading.Lock()
_MAX_JOBS = 50


def _roots(host):
    roots = []
    for fn in ("input_dir", "output_dir", "temp_dir"):
        try:
            roots.append(getattr(host, fn)())
        except Exception:
            pass
    return [r for r in roots if r]


def build_task(data):
    fr = data.get("from_render")
    if fr:
        if not isinstance(fr, dict) or not fr.get("render_dir") or not fr.get("model"):
            raise runner.GateError("invalid_task", "from_render needs render_dir and model")
        extra = {k: fr[k] for k in ("strength", "width", "height", "seed", "options", "fps", "negative") if k in fr}
        return runner.task_from_render(fr["render_dir"], fr["model"], mode=fr.get("mode"), prompt=fr.get("prompt"),
                                       style=fr.get("style"), frame=fr.get("frame", 0), seconds=fr.get("seconds"), **extra)
    if not isinstance(data.get("task"), dict):
        raise runner.GateError("invalid_task", "pass `task` (rtvp-shot-task/1) or `from_render`")
    return data["task"]


def submit(host, data):
    """Plan synchronously (gates), then run in a thread. Returns a JSON-able dict."""
    try:
        task = build_task(data)
        roots = _roots(host)
        if (data.get("from_render") or {}).get("render_dir") and not runner._under(data["from_render"]["render_dir"], roots):
            raise runner.GateError("input_outside_data", f"render_dir must be under {', '.join(roots)}")
        kw = dict(allow_upload=bool(data.get("allow_upload")), max_cost_usd=data.get("max_cost_usd"), input_roots=roots)
        cached, (t, model, key, _, cost) = runner.prepare(task, host.output_dir(), force=bool(data.get("force")), **kw)
    except runner.GateError as e:
        return e.to_dict()
    job_id = uuid.uuid4().hex[:12]
    job = {"id": job_id, "status": "ok" if cached else "running", "model": model.id, "mode": t["mode"],
           "estimated_cost_usd": cost, "log": [], "started": time.time(), "result": cached, "error": None}
    if cached:  # nothing to send, nothing to pay
        job["seconds"] = 0.0
        with _LOCK:
            _JOBS[job_id] = job
        return job_view(job)

    def progress(msg):
        job["log"] = (job["log"] + [f"{time.strftime('%H:%M:%S')} {msg}"])[-40:]

    def work():
        try:
            job["result"] = runner.run(task, host.output_dir(), force=bool(data.get("force")), progress=progress, **kw)
            job["status"] = "ok"
        except runner.GateError as e:
            job.update(status="error", error=e.to_dict())
        except Exception as e:
            job.update(status="error", error={"code": "generation_failed", "message": f"{type(e).__name__}: {e}"})
        job["seconds"] = round(time.time() - job["started"], 1)

    with _LOCK:
        if len(_JOBS) >= _MAX_JOBS:
            for k in sorted(_JOBS, key=lambda k: _JOBS[k]["started"])[: len(_JOBS) - _MAX_JOBS + 1]:
                if _JOBS[k]["status"] != "running":
                    _JOBS.pop(k)
        _JOBS[job_id] = job
    th = threading.Thread(target=work, name=f"rtvp-gen-{job_id}", daemon=True)
    th.start()
    wait = float(data.get("wait") or 0)
    if wait > 0:
        th.join(min(wait, 3600))
    return job_view(job)


def job_view(job):
    v = {k: job[k] for k in ("id", "status", "model", "mode", "estimated_cost_usd", "log", "error")}
    v["elapsed_s"] = round(job.get("seconds") or (time.time() - job["started"]), 1)
    r = job.get("result")
    if r:
        v["result"] = {k: r.get(k) for k in ("out_dir", "outputs", "cached", "license_warnings", "seconds", "provider_meta")}
        v["result"]["files"] = [os.path.join(r["out_dir"], o["file"]) for o in r.get("outputs") or []]
    return v


def get_job(job_id):
    with _LOCK:
        job = _JOBS.get(job_id)
    return job_view(job) if job else None


def routes(host):
    from aiohttp import web
    import asyncio

    async def _models(request):
        check = request.query.get("check") in ("1", "true", "yes")
        loop = asyncio.get_running_loop()
        models = await loop.run_in_executor(None, lambda: runner.list_models(check=check))
        from .. import keys as _keys  # which variables came from the keys file (names only, never values)
        kf = {k: _keys.LAST.get(k) for k in ("path", "loaded", "kept", "ignored", "error")}
        return web.json_response({"status": "ok", "models": models, "keys_file": kf})

    async def _submit(request):
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType(text="application/json required")
        data = await request.json()
        loop = asyncio.get_running_loop()
        res = await loop.run_in_executor(None, submit, host, data if isinstance(data, dict) else {})
        return web.json_response(res)

    async def _job(request):
        j = get_job(request.query.get("id", ""))
        if not j:
            return web.json_response({"status": "error", "message": "unknown job id"}, status=404)
        return web.json_response(j)

    async def _budget(request):  # read-only: limits are changed by the user (rtvp.py budget), never over HTTP
        from . import budget
        return web.json_response({"status": "ok", **budget.status(host.output_dir(), recent=int(request.query.get("recent", 10)))})

    return [("GET", "/rt_3d_vp/gen/models", _models), ("POST", "/rt_3d_vp/gen/submit", _submit),
            ("GET", "/rt_3d_vp/gen/job", _job), ("GET", "/rt_3d_vp/gen/budget", _budget)]
