"""RT 3D VP Studio v0.7.1 — headless Shots out rendering.

When no ComfyUI browser tab can render (API / remote queue / agent runs), the backend starts a headless
Chrome on the studio page itself (`index.html?rt_headless=<job>`), which loads the scene, renders with the
exact same Three.js code and posts the result back to /rt_3d_vp/submit_shots_render. No extra Python deps.

Environment:
    RT_VP_RENDER_BACKEND   auto (default) | browser | headless
    RT_VP_CHROME           path to a Chrome / Chromium binary (auto-detected otherwise)
    RT_VP_CHROME_GL        discrete (default where available: the NVIDIA EGL driver on Linux, Chrome's high-performance
                           switch on Windows / macOS) | gpu (system default GPU: the integrated one on hybrid machines,
                           leaves the VRAM of the other to ComfyUI; on Linux WebGL projects only) | swiftshader (software)
    RT_VP_HEADLESS_TIMEOUT hard cap in seconds for one render (default 21600)
    RT_VP_HEADLESS_STALL   seconds without a heartbeat before a render counts as stuck (default 90)
    RT_VP_THREE            three.js build for the page: r187 (default) | r188 (opt-in) | r186 (fallback, docs/THREEJS_UPGRADE.md)

M2: the page posts a heartbeat every few seconds (/rt_3d_vp/headless_heartbeat). A GPU attempt is abandoned for
SwiftShader only when the page never starts or stops beating — not because a long, high-quality render takes more
than two minutes (that used to restart the whole render in software, ~100x slower).
0.9.1: a mode is probed first (probe_gl, under a second, once per process): a machine without a usable GPU goes straight
to SwiftShader instead of waiting two minutes for a page that cannot start.
"""
import glob
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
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


# mode + WebGPU switches -> the GPU WebGL gets there; "" = none (or a software one); None = no answer. Until exit.
_GL_PROBED = {}
_GL_PROBE_LOCK = threading.Lock()
_GL_PROBE_PAGE = "data:text/html," + urllib.parse.quote(
    "<body><script>const g=document.createElement('canvas').getContext('webgl2'),"
    "e=g&&g.getExtension('WEBGL_debug_renderer_info');document.body.textContent="
    "'[['+(g?g.getParameter(e?e.UNMASKED_RENDERER_WEBGL:g.RENDERER):'')+']]'</script>")


def chrome_gl_args(mode, webgpu=False):
    return _gl_flags(mode) + (_pu.webgpu_flags(mode) if webgpu else [])


def probe_gl(chrome, mode, webgpu=False):
    """Name of the GPU a page gets with this mode's Chrome switches, "" without hardware WebGL, None when Chrome gave
    no answer (slow start, output not readable): the caller then just tries the mode."""
    with _GL_PROBE_LOCK:
        key = (chrome, mode, webgpu)
        if key not in _GL_PROBED:
            gl = None
            profile = tempfile.mkdtemp(prefix="rt_vp_probe_")
            try:
                out = os.path.join(profile, "page.html")  # a file: Chrome's children would keep a pipe open
                with open(out, "wb") as f:
                    code = subprocess.run([chrome, "--headless=new", "--no-first-run", "--no-default-browser-check",
                                           "--disable-extensions", f"--user-data-dir={profile}",
                                           *chrome_gl_args(mode, webgpu), "--dump-dom", _GL_PROBE_PAGE],
                                          stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.DEVNULL, timeout=20,
                                          env=_gl_env(mode)).returncode
                with open(out, encoding="utf-8", errors="replace") as f:
                    m = re.search(r"\[\[(.*?)\]\]", f.read(), re.S)
                if m:
                    gl = "" if re.search(r"swiftshader|llvmpipe|softpipe|basic render|software", m[1], re.I) else m[1]
                elif code:  # Chrome crashed with these switches
                    gl = ""
            except (OSError, subprocess.SubprocessError):
                pass
            finally:
                shutil.rmtree(profile, ignore_errors=True)
            _GL_PROBED[key] = gl
        return _GL_PROBED[key]


def gl_modes(chrome, first, webgpu=False, log=print):
    """GL modes to render with, best first: `first`, the default GPU, software. Modes without a usable GPU are left out."""
    modes = list(dict.fromkeys([first, "gpu"])) if first != "swiftshader" else []
    while modes and probe_gl(chrome, modes[0], webgpu) == "":
        log(f"[RT 3D VP Studio] GL mode '{modes.pop(0)}': no usable GPU")
    return modes + ["swiftshader"]


def default_mode():
    """The GL mode to start with: the high-performance GPU when there is a way to ask for it (hybrid machines give Chrome
    the integrated one, 4-20x slower)."""
    return os.environ.get("RT_VP_CHROME_GL") or ("discrete" if _pu.discrete_gpu_available() else "gpu")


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
    modes = gl_modes(chrome, default_mode(), webgpu, log)
    try:
        for attempt, mode in enumerate(modes):
            if _CANCEL.is_set():
                return {"status": "error", "error": "cancelled"}
            last_try = attempt == len(modes) - 1
            profile = tempfile.mkdtemp(prefix="rt_vp_chrome_")
            cmd = [chrome, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
                   "--mute-audio", "--hide-scrollbars", "--window-size=1600,900", f"--user-data-dir={profile}",
                   "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                   "--disable-backgrounding-occluded-windows", "--remote-debugging-port=0"] + chrome_gl_args(mode, webgpu) + [url]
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
                elif state == "init_failed":  # the page could not start (no WebGL, a vendor file missing ...)
                    why["reason"] = f"page did not start: {((get_job(job_id) or {}).get('info') or {}).get('message')}"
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
                if isinstance(res, dict) and res.get("error") and not res.get("gl_lost") and not re.search(r"webgl|context|gpu|swiftshader", str(res["error"]), re.I):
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
