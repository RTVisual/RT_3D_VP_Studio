"""RT 3D VP Studio v0.7.1 — headless Shots out rendering.

When no ComfyUI browser tab can render (API / remote queue / agent runs), the backend starts a headless
Chrome on the studio page itself (`index.html?rt_headless=<job>`), which loads the scene, renders with the
exact same Three.js code and posts the result back to /rt_3d_vp/submit_shots_render. No extra Python deps.

Environment:
    RT_VP_RENDER_BACKEND   auto (default) | browser | headless
    RT_VP_CHROME           path to a Chrome / Chromium binary (auto-detected otherwise)
    RT_VP_CHROME_GL        gpu (default: ANGLE/EGL, system default GPU) | discrete (ANGLE/EGL forced onto the NVIDIA
                           GPU) | swiftshader (software, always works). Path-traced requests (quality.pathtrace, U5b)
                           use `discrete` automatically when an NVIDIA EGL driver is installed: on hybrid machines the
                           default EGL device is the integrated GPU (measured: Intel RPL-S iGPU vs RTX 4090).
    RT_VP_HEADLESS_TIMEOUT hard cap in seconds for one render (default 21600)
    RT_VP_HEADLESS_STALL   seconds without a heartbeat before a render counts as stuck (default 90)
    RT_VP_THREE            three.js build for the page: r187 (default) | r186 (fallback, docs/THREEJS_UPGRADE.md)

M2: the page posts a heartbeat every few seconds (/rt_3d_vp/headless_heartbeat). A GPU attempt is abandoned for
SwiftShader only when the page never starts or stops beating — not because a long, high-quality render takes more
than two minutes (that used to restart the whole render in software, ~100x slower).
"""
import glob
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid

from . import platform_util as _pu

_JOBS = {}
_JOBS_LOCK = threading.Lock()
# the studio's "停止渲染": stops the running headless render and every one started until reset_cancel().
# shortcut: process-wide, one render at a time (the studio's render lock); per-job if renders ever run in parallel.
_CANCEL = threading.Event()


def cancel():
    _CANCEL.set()


def reset_cancel():
    _CANCEL.clear()


def cancelled():
    return _CANCEL.is_set()


def register_job(request, scene_dict):
    job_id = uuid.uuid4().hex[:16]
    with _JOBS_LOCK:
        # keep the store small
        now = time.time()
        for k in [k for k, v in _JOBS.items() if now - v["t"] > 3600]:
            _JOBS.pop(k, None)
        _JOBS[job_id] = {"t": now, "request": request, "scene_dict": scene_dict}
    return job_id


def get_job(job_id):
    with _JOBS_LOCK:
        return _JOBS.get(job_id)


def heartbeat(job_id, state=None, info=None):
    """Called by the /rt_3d_vp/headless_heartbeat route while the headless page is alive."""
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return False
        job["beat"] = time.time()
        if state:
            job["state"] = str(state)
        if isinstance(info, dict):
            job["info"] = info
        return True


def latest_progress():
    """`info` of the headless job that beat last (its current frame), for the studio's render status.
    shortcut: one headless render at a time (the studio's render lock); per-job progress if that ever changes."""
    with _JOBS_LOCK:
        beats = [j for j in _JOBS.values() if j.get("beat") and j.get("state") == "rendering"]
        return dict(max(beats, key=lambda j: j["beat"]).get("info") or {}) if beats else {}


def _job_beat(job_id):
    with _JOBS_LOCK:
        job = _JOBS.get(job_id) or {}
        return job.get("beat"), job.get("state")


def drop_job(job_id):
    with _JOBS_LOCK:
        _JOBS.pop(job_id, None)


def find_chrome():
    env = os.environ.get("RT_VP_CHROME")
    if env and os.path.isfile(env):
        return env
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge"):
        p = shutil.which(name)
        if p:
            return p
    for c in _pu.chrome_candidates():  # 0.8.2: per-OS install locations (rt_vp/platform_util.py)
        if os.path.isfile(c):
            return c
    return None


NVIDIA_EGL_VENDOR = _pu.NVIDIA_EGL_VENDOR


def _gl_flags(mode):
    return _pu.gl_flags(mode)


def _gl_env(mode):
    """Process environment for a GL mode: on Linux `discrete` pins libglvnd's EGL to the NVIDIA driver."""
    return _pu.gl_env(mode)


def _wants_discrete(request, profile=None):
    if not isinstance(request, dict):
        return False
    qs = [request.get("quality"), (profile or {}).get("quality") if request.get("quality") is not False else None] + [g.get("quality") for g in request.get("groups") or [] if isinstance(g, dict)]
    return any(isinstance(q, dict) and q.get("pathtrace") for q in qs) and _pu.discrete_gpu_available()


def server_base_url():
    try:
        from server import PromptServer
        inst = PromptServer.instance
        addr = getattr(inst, "address", None) or "127.0.0.1"
        port = getattr(inst, "port", None) or 8188
        if addr in ("0.0.0.0", "::", ""):
            addr = "127.0.0.1"
        if ":" in addr and not addr.startswith("["):
            addr = f"[{addr}]"
        return f"http://{addr}:{port}"
    except Exception:
        return os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188").rstrip("/")


def apply_render_profile(request, scene_dict):
    """scene_dict.render_profile ({} when the scene has none): its page-level settings go into the page URL. Its quality
    is merged by the page itself (0.8.7: web/js/render_quality.js mergeQuality, shared with in-page renders)."""
    profile = (scene_dict or {}).get("render_profile") if isinstance(scene_dict, dict) else None
    return profile if isinstance(profile, dict) else {}


def render_headless(request, scene_dict, wait_for_result, timeout=None, log=print, base_url=None):
    """Launch headless Chrome on the studio page and wait for the submitted result.
    `wait_for_result(request_id, timeout[, should_abort=fn])` must return the result dict or None.
    `base_url`: server that serves the studio page + /rt_3d_vp API (default: the running ComfyUI)."""
    import inspect
    chrome = find_chrome()
    if not chrome:
        log("[RT 3D VP Studio] headless render unavailable: no Chrome/Chromium found (set RT_VP_CHROME).")
        return None
    hard_cap = float(timeout or os.environ.get("RT_VP_HEADLESS_TIMEOUT", 21600))
    stall = float(os.environ.get("RT_VP_HEADLESS_STALL", 90))
    try:
        can_abort = "should_abort" in inspect.signature(wait_for_result).parameters
    except (TypeError, ValueError):
        can_abort = False
    profile = apply_render_profile(request, scene_dict)
    job_id = register_job(request, scene_dict)
    url = f"{(base_url or server_base_url()).rstrip('/')}/extensions/RT_3D_VP_Studio/index.html?rt_headless={job_id}"
    # three.js build: request["three"], the project's render_profile.three (0.8.3) or RT_VP_THREE (r187 default since
    # U4; r186 = fallback). Passed through whenever given; without it the page uses its default build.
    three = str(request.get("three") or profile.get("three") or os.environ.get("RT_VP_THREE") or "").strip()
    if three:
        url += f"&three={three}"
    # 0.8.3: lighting model of the page (three_compat profile): the project's render_profile.lighting
    lighting = str(request.get("lighting") or profile.get("lighting") or "").lower()
    if lighting in ("physical", "standard"):
        url += f"&lighting={lighting}"
    # 0.8.7: WebGPU renderer (render_profile.renderer): the page maps "three" to three.webgpu.js; Chrome needs WebGPU on
    webgpu = str(request.get("renderer") or profile.get("renderer") or "").lower() == "webgpu"
    if webgpu:
        url += "&renderer=webgpu"
    modes = [os.environ.get("RT_VP_CHROME_GL") or ("discrete" if _wants_discrete(request, profile) else "gpu")]
    if modes[0] == "discrete":
        modes.append("gpu")  # driver problem with the NVIDIA EGL path: fall back to the default GPU
    if modes[0] != "swiftshader":
        modes.append("swiftshader")
    try:
        for attempt, mode in enumerate(modes):
            if _CANCEL.is_set():
                return {"status": "error", "error": "cancelled"}
            last_try = attempt == len(modes) - 1
            profile = tempfile.mkdtemp(prefix="rt_vp_chrome_")
            cmd = [chrome, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
                   "--mute-audio", "--hide-scrollbars", "--window-size=1600,900", f"--user-data-dir={profile}",
                   "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                   "--disable-backgrounding-occluded-windows", "--remote-debugging-port=0"] + _gl_flags(mode) + (
                   _pu.webgpu_flags(mode) if webgpu else []) + [url]
            t0 = time.time()
            with _JOBS_LOCK:
                if job_id in _JOBS:
                    _JOBS[job_id].pop("beat", None)
                    _JOBS[job_id].pop("state", None)
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=_gl_env(mode))
            why = {"reason": None}
            # the page must start beating within this window, then keep beating
            start_window = hard_cap if last_try else min(hard_cap, 120.0)

            def should_abort():
                now = time.time()
                if _CANCEL.is_set():
                    why["reason"] = "cancelled"
                    return True
                if proc.poll() is not None:
                    why["reason"] = f"chrome exited ({proc.returncode})"
                    return True
                if now - t0 > hard_cap:
                    why["reason"] = f"hard cap {hard_cap:.0f}s"
                    return True
                beat, state = _job_beat(job_id)
                if beat is None:
                    if now - t0 > start_window:
                        why["reason"] = f"page did not start within {start_window:.0f}s"
                        return True
                elif now - beat > stall:
                    why["reason"] = f"no heartbeat for {now - beat:.0f}s (last state: {state})"
                    return True
                return False

            try:
                if can_abort:
                    res = wait_for_result(request["request_id"], hard_cap, should_abort=should_abort)
                else:  # legacy waiter without abort support: old fixed windows
                    res = wait_for_result(request["request_id"], hard_cap if last_try else min(hard_cap, 120.0))
                if isinstance(res, dict) and res.get("status") == "ok":
                    res["renderer"] = f"headless:{mode}"
                    log(f"[RT 3D VP Studio] headless render ({mode}) finished in {time.time() - t0:.1f}s")
                    return res
                reason = (res or {}).get("error") if isinstance(res, dict) else (why["reason"] or "timeout")
                log(f"[RT 3D VP Studio] headless render ({mode}) returned no result: {reason}")
                if _CANCEL.is_set():
                    return {"status": "error", "error": "cancelled"}
                if isinstance(res, dict) and res.get("error") and not re.search(r"webgl|context|gpu|swiftshader", str(res["error"]), re.I):
                    # the page ran and reported a JavaScript error (e.g. an unsupported option): another GL mode
                    # would fail the same way, so report it instead of retrying in software
                    return res
            finally:
                try:
                    proc.terminate()
                    proc.wait(timeout=5)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                shutil.rmtree(profile, ignore_errors=True)
        return None
    finally:
        drop_job(job_id)
