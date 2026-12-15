"""RT 3D VP Studio — M0 regression harness (no ComfyUI process needed).

Serves the plugin's own `web/` folder plus the few endpoints the headless Shots out page calls
(`headless_job`, `submit_shots_render`, `serve_3d`), then drives the *same* page the plugin uses
(`index.html?rt_headless=<job>`) in headless Chrome with the same flags as `rt_vp/headless.py`.

Nothing here touches a running ComfyUI or the live 3D Stage. Run with the ComfyUI venv python
(needs aiohttp, numpy, Pillow).
"""
import asyncio
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types
import uuid

from aiohttp import web

PLUGIN_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
WEB_DIR = os.path.join(PLUGIN_DIR, "web")
COMFY_ROOT = os.path.abspath(os.path.join(PLUGIN_DIR, "..", ".."))


# ---------------------------------------------------------------------------- plugin modules (read-only reuse)
def _install_folder_paths_shim():
    """nodes.py resolves assets through ComfyUI's folder_paths; give it a tiny stand-in (no comfy import)."""
    if "folder_paths" in sys.modules:
        return
    fp = types.ModuleType("folder_paths")
    dirs = {k: os.path.join(COMFY_ROOT, k) for k in ("input", "output", "temp")}
    fp.get_input_directory = lambda: dirs["input"]
    fp.get_output_directory = lambda: dirs["output"]
    fp.get_temp_directory = lambda: dirs["temp"]

    def get_annotated_filepath(name):
        import re
        m = re.search(r"\s*\[(input|output|temp)\]\s*$", name or "")
        base = dirs[m.group(1)] if m else dirs["input"]
        name = name[: m.start()] if m else name
        return os.path.join(base, name)

    fp.get_annotated_filepath = get_annotated_filepath
    sys.modules["folder_paths"] = fp


_NODES = None


def plugin_nodes():
    """Load the plugin's nodes.py as a standalone module (its top-level imports are numpy/PIL only)."""
    global _NODES
    if _NODES is None:
        _install_folder_paths_shim()
        spec = importlib.util.spec_from_file_location("rt_vp_nodes_m0", os.path.join(PLUGIN_DIR, "nodes.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _NODES = mod
    return _NODES


def _plugin_headless():
    spec = importlib.util.spec_from_file_location("rt_vp_headless_m0", os.path.join(PLUGIN_DIR, "rt_vp", "headless.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ---------------------------------------------------------------------------- server
class HarnessServer:
    def __init__(self, host="127.0.0.1", port=0, log=print):
        self.host = host
        self.port = port or _free_port()
        self.log = log
        self.jobs = {}
        self.results = {}
        self.events = {}
        self.lock = threading.Lock()
        self.misses = []  # endpoints/assets the page asked for that the harness could not serve
        self._loop = None
        self._runner = None
        self._thread = None

    @property
    def base_url(self):
        return f"http://{self.host}:{self.port}"

    # -- handlers
    async def _static(self, request):
        fn = request.match_info.get("filename") or "index.html"
        path = os.path.normpath(os.path.join(WEB_DIR, fn))
        if os.path.commonpath([WEB_DIR, path]) == WEB_DIR and os.path.isfile(path):
            return web.FileResponse(path, headers={"Cache-Control": "no-store"})
        self.misses.append(f"static:{fn}")
        return web.Response(status=404, text=f"not found: {fn}")

    async def _headless_job(self, request):
        job = self.jobs.get(str(request.query.get("id") or ""))
        if not job:
            return web.json_response({"status": "error", "message": "job not found"}, status=404)
        return web.json_response({"status": "ok", "request": job["request"], "scene_dict": job["scene_dict"]})

    async def _submit(self, request):
        ctype = request.headers.get("Content-Type", "")
        if ctype.startswith("multipart/"):
            reader = await request.multipart()
            meta, blobs = None, {}
            while True:
                part = await reader.next()
                if part is None:
                    break
                data = await part.read(decode=False)
                if part.name == "meta":
                    meta = json.loads(data.decode("utf-8"))
                elif part.name and part.name.startswith("b"):
                    blobs[int(part.name[1:])] = (bytes(data), part.filename or "")
            if not isinstance(meta, dict):
                return web.json_response({"status": "error", "message": "missing meta"}, status=400)
            meta["outputs"] = [
                [blobs.get(it["$blob"], (None, ""))[0] if isinstance(it, dict) and "$blob" in it else it for it in seq]
                if isinstance(seq, list) else seq
                for seq in (meta.get("outputs") or [])
            ]
        else:
            meta = await request.json()
        rid = meta.get("request_id") if isinstance(meta, dict) else None
        if rid:
            with self.lock:
                self.results.setdefault(rid, []).append(meta)
                ev = self.events.get(rid)
            if ev:
                ev.set()
        return web.json_response({"status": "ok"})

    async def _serve_3d(self, request):
        name = (request.query.get("file") or request.query.get("filename") or "").strip()
        resolved = plugin_nodes().SceneAssetImporter.resolve_filepath(name) if name else None
        if resolved and os.path.isfile(resolved):
            return web.FileResponse(resolved, headers={"Cache-Control": "no-store"})
        self.misses.append(f"asset:{name}")
        return web.Response(status=404, text=f"asset not found: {name}")

    async def _heartbeat(self, request):
        return web.json_response({"status": "ok"})  # the harness waits on its own; beats are accepted and ignored

    async def _vendor(self, request):
        root = os.path.join(PLUGIN_DIR, "vendor_modules")
        fp = os.path.normpath(os.path.join(root, request.match_info.get("path", "")))
        if os.path.commonpath([root, fp]) == root and os.path.isfile(fp):
            return web.FileResponse(fp, headers={"Content-Type": "text/javascript; charset=utf-8"})
        self.misses.append(f"vendor:{request.match_info.get('path')}")
        return web.Response(status=404)

    async def _unhandled(self, request):
        self.misses.append(f"endpoint:{request.method} {request.path}")
        return web.json_response({"status": "error", "message": "not available in M0 harness"}, status=404)

    # -- lifecycle
    def start(self):
        ready = threading.Event()

        def run():
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)
            app = web.Application(client_max_size=1024 ** 3)
            for prefix in ("/extensions/RT_3D_VP_Studio", "/extensions/rt_3d_vp_studio"):
                app.router.add_get(prefix + "/{filename:.*}", self._static)
            app.router.add_get("/rt_3d_vp/headless_job", self._headless_job)
            app.router.add_post("/rt_3d_vp/submit_shots_render", self._submit)
            app.router.add_get("/rt_3d_vp/serve_3d", self._serve_3d)
            app.router.add_get("/rt_3d_vp/vendor/{path:.*}", self._vendor)
            app.router.add_post("/rt_3d_vp/headless_heartbeat", self._heartbeat)
            app.router.add_route("*", "/rt_3d_vp/{tail:.*}", self._unhandled)
            self._runner = web.AppRunner(app, access_log=None)
            self._loop.run_until_complete(self._runner.setup())
            self._loop.run_until_complete(web.TCPSite(self._runner, self.host, self.port).start())
            ready.set()
            self._loop.run_forever()

        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        if not ready.wait(15):
            raise RuntimeError("harness server did not start")
        return self

    def stop(self):
        if self._loop:
            fut = asyncio.run_coroutine_threadsafe(self._runner.cleanup(), self._loop)
            try:
                fut.result(10)
            except Exception:
                pass
            self._loop.call_soon_threadsafe(self._loop.stop)

    # -- jobs
    def register(self, request, scene_dict):
        jid = uuid.uuid4().hex[:16]
        self.jobs[jid] = {"request": request, "scene_dict": scene_dict}
        return jid

    def wait(self, request_id, timeout):
        ev = threading.Event()
        with self.lock:
            self.events[request_id] = ev
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            with self.lock:
                answers = list(self.results.get(request_id) or [])
                ev.clear()
            ok = next((a for a in answers if a.get("status") == "ok"), None)
            if ok:
                return ok
            if answers:
                last = answers[-1]
                return last  # the headless page answers exactly once
            ev.wait(min(5.0, max(0.1, deadline - time.time())))
        return last


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# ---------------------------------------------------------------------------- render
def render(server, request, scene_dict, gl_mode="gpu", timeout=900, log=print, three=None):
    """Render one Shots out request in headless Chrome. Returns (result_dict|None, info)."""
    hl = _plugin_headless()
    chrome = hl.find_chrome()
    if not chrome:
        raise RuntimeError("Chrome/Chromium not found (set RT_VP_CHROME)")
    jid = server.register(request, scene_dict)
    url = f"{server.base_url}/extensions/RT_3D_VP_Studio/index.html?rt_headless={jid}"
    if three:
        url += f"&three={three}"
    profile = tempfile.mkdtemp(prefix="rt_vp_m0_chrome_")
    # identical flag set to rt_vp/headless.py (only the URL / profile differ)
    cmd = [chrome, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
           "--mute-audio", "--hide-scrollbars", "--window-size=1600,900", f"--user-data-dir={profile}",
           "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
           "--disable-backgrounding-occluded-windows", "--remote-debugging-port=0"] + hl._gl_flags(gl_mode) + [url]
    t0 = time.time()
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        res = server.wait(request["request_id"], timeout)
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(profile, ignore_errors=True)
        server.jobs.pop(jid, None)
    info = {
        "gl_mode": gl_mode,
        "seconds": round(time.time() - t0, 2),
        "chrome": chrome,
        "chrome_version": _chrome_version(chrome),
        "misses": sorted(set(server.misses)),
        "three": (res or {}).get("three") if isinstance(res, dict) else None,
    }
    server.misses.clear()
    return res, info


def _chrome_version(chrome):
    try:
        return subprocess.run([chrome, "--version"], capture_output=True, text=True, timeout=20).stdout.strip()
    except Exception:
        return None
