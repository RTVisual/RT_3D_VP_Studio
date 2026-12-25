"""RT 3D VP Studio — standalone server and renderer (M1a). No ComfyUI process required.

    rtvp.py shots  <scene|workflow.json> [--node ID]
    rtvp.py render <scene|workflow.json> [--node ID] [--shot CAM] [--passes shader,depth] [--width 1280] [--out DIR]
    rtvp.py serve  [project.rtvp.json | workflow.json] [--port 8199] [--open]

`render` serves the plugin's own web/ page and the shared /rt_3d_vp API (rt_vp/server_core.py), renders the shot
in headless Chrome with the exact Three.js code ComfyUI uses, then writes per-pass PNG sequences, MP4 previews,
the render probe, camera exports and the measured shot spec.

`serve` (M1b) is the standalone studio: the editor page wrapped by web/studio.html, a websocket that carries the
same live-bridge events ComfyUI sends (so rt_ctl.py and the MCP tools work unchanged), project files
(<data>/user/rtvp_projects/*.rtvp.json, autosaved) and /rt_3d_vp/standalone/render for rendering from the studio or
an agent.
"""
import argparse
import asyncio
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import uuid

from . import server_core as core

PLUGIN_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
# front-end libraries the git checkout leaves out (download_vendor.py): checked / fetched in the background at startup,
# shown on the studio page through /standalone/info when they could not be fetched
VENDOR = {"state": "idle", "failed": [], "restored": []}


def _ensure_vendor():
    import importlib.util
    VENDOR["state"] = "checking"
    try:
        spec = importlib.util.spec_from_file_location("rtvp_download_vendor", os.path.join(PLUGIN_DIR, "download_vendor.py"))
        dv = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(dv)
        # quiet when everything is there; downloads and failures are printed, so the first start shows its progress
        res = dv.ensure_all(log=lambda m: print(f"[rtvp] front-end libraries {m}", flush=True) if not m.startswith("[✓]") else None)
        VENDOR.update(res, hint=dv.MIRROR_HINT)
        if res["failed"]:
            print(f"[rtvp] front-end libraries missing ({', '.join(res['failed'])}): post / AO / LUT preview, particles and "
                  f"splats will not work. Run `python download_vendor.py` in {PLUGIN_DIR}"
                  + (f"; if npm cannot be reached, set {dv.MIRROR_HINT} first" if res["net"] else ""), flush=True)
        elif res["restored"]:
            print(f"[rtvp] front-end libraries ready (downloaded: {', '.join(res['restored'])})", flush=True)
    except Exception as e:
        VENDOR.update(failed=["?"], error=str(e))
        print(f"[rtvp] front-end library check failed: {e}", flush=True)
    VENDOR["state"] = "done"
WEB_DIR = os.path.join(PLUGIN_DIR, "web")


# ============================================================================ host + server
def _is_comfy_root(d):
    return bool(d) and os.path.isfile(os.path.join(d, "folder_paths.py")) and os.path.isdir(os.path.join(d, "input"))


def detect_data_root():
    """Where input/ output/ user/ live (0.8.2 order):
      RT_VP_DATA_DIR  ->  the ComfyUI root when the plugin sits in ComfyUI/custom_nodes (or an editable `pip install -e`
      of it)  ->  RTVP_COMFY_ROOT, else the ComfyUI `rtvp setup` recorded (plugin folder elsewhere, or a pip-installed
      `rtvp` sharing a ComfyUI's folders)  ->  ~/rtvp_data"""
    env = os.environ.get("RT_VP_DATA_DIR")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    comfy_root = os.path.abspath(os.path.join(PLUGIN_DIR, "..", ".."))
    if _is_comfy_root(comfy_root):
        return comfy_root
    from .comfy_setup import comfy_root as configured  # 0.9.0: RTVP_COMFY_ROOT, else rtvp_config.json (rtvp setup)
    cr = configured()
    if _is_comfy_root(cr):
        return cr
    from .platform_util import user_data_default
    return user_data_default()


def configured_comfy():
    from .comfy_setup import comfy_root
    return comfy_root()


class StandaloneHost(core.Host):
    name = "standalone"
    use_review_previews = True  # 0.8.2: previews go to the open project's RT Monitor (rt_vp/review.py)

    def __init__(self, web_path=WEB_DIR, data_root=None, extra_asset_dirs=()):
        super().__init__(web_path)
        self.data_root = os.path.abspath(data_root) if data_root else detect_data_root()
        self.project_dir = None  # 0.9.0: an rtvp project folder (rt_vp/project_dir.py) is the data folder
        self._base_data_root = self.data_root
        # the ComfyUI to start / stop (rt_vp/comfy_launcher.py): data_root follows the open project folder, this does not
        self.comfy_dir = self.data_root if _is_comfy_root(self.data_root) else configured_comfy()
        self.extra_asset_dirs = [os.path.abspath(d) for d in extra_asset_dirs if d]
        self._sockets = set()
        self._bg = set()  # 0.8.2: sockets of the hidden background editor (headless studio)
        self._loop = None

    def visible_sockets(self):
        return [w for w in self._sockets if w not in self._bg]

    def push_to(self, sockets, event, payload):
        msg = json.dumps({"type": event, "data": payload}, ensure_ascii=False)
        for ws in list(sockets):
            self._loop.call_soon_threadsafe(lambda w=ws: asyncio.ensure_future(_safe_send(w, msg)))

    # ---- editor push channel (M1b): /rt_3d_vp/standalone/ws, same event names ComfyUI sends over its websocket
    def attach_loop(self, loop):
        self._loop = loop

    def can_push(self):
        return bool(self._sockets) and self._loop is not None

    def push(self, event, payload):
        # 0.8.2: one editor answers: a visible studio page when one is open, else the background editor
        self.push_to(self.visible_sockets() or list(self._bg), event, payload)

    def no_editor_message(self):
        return "No RT 3D VP Studio editor is open. Run `rtvp.py serve` and open the studio page in a browser."

    def input_dir(self):
        return os.path.join(self.data_root, "input")

    def output_dir(self):
        return os.path.join(self.data_root, "output")

    def temp_dir(self):
        return os.path.join(self.data_root, "temp")

    def projects_dir(self):
        return self.project_dir or os.path.join(self.data_root, "user", "rtvp_projects")
    def previews_dir(self):
        return os.path.join(self.project_dir, "previews") if self.project_dir else None
    def set_project_dir(self, root):
        """root = an rtvp project folder, or None: back to the data folder the studio started with."""
        self.project_dir = os.path.abspath(root) if root else None
        self.data_root = self.project_dir or self._base_data_root

    def asset_roots(self):
        return [self.input_dir(), self.output_dir(), self.temp_dir(), os.path.join(self.data_root, "models"),
                os.path.dirname(self.web_path)] + self.extra_asset_dirs

    def resolve_asset(self, name):
        """Same search order as SceneAssetImporter.resolve_filepath under ComfyUI (input/output/temp, then sub
        folders), plus the scene's own folder; falls back to the plugin's resolver."""
        import re
        if not isinstance(name, str) or not name.strip():
            return None
        p = re.sub(r"\s*\[(input|output|temp)\]\s*$", "", name.strip(), flags=re.IGNORECASE).strip()
        if os.path.isabs(p) and os.path.isfile(p):
            return os.path.abspath(p)
        base = os.path.basename(p)
        for d in self.extra_asset_dirs + [self.input_dir(), self.output_dir(), self.temp_dir()]:
            for cand in (os.path.join(d, p), os.path.join(d, base)) + tuple(
                    os.path.join(d, sub, base) for sub in ("3d", "3d_assets", "audio", "clipspace")):
                if os.path.isfile(cand):
                    return os.path.abspath(cand)
        return super().resolve_asset(name)


async def _safe_send(ws, msg):
    try:
        await ws.send_str(msg)
    except Exception:
        pass


class StandaloneServer:
    def __init__(self, host, bind="127.0.0.1", port=0, project=None):
        self.host = host
        self.bind = bind
        self.port = port or _free_port()
        self.project = project  # rt_vp.project.ProjectStore (serve mode)
        self._render_lock = threading.Lock()
        self._render_jobs = {}  # render job id -> {status, result | message} (agent renders that outlive one request)
        self._loop = None
        self._runner = None
        self._thread = None
        # 0.8.2 headless studio: a hidden editor page answers the agent while no studio page is open
        self.headless = False
        self._bg_proc = None
        self._bg_profile = None
        self._bg_lock = threading.Lock()
        self.handoff_until = 0.0
        self._last_visible = 0.0
        self._bg_failures = 0

    @property
    def base_url(self):
        return f"http://{self.bind}:{self.port}"

    def make_app(self):
        from aiohttp import web, WSMsgType
        import urllib.parse
        local = self.bind in ("127.0.0.1", "localhost", "::1")

        @web.middleware
        async def _same_origin(request, handler):
            # 0.8.7: a web page open in the user's browser must not drive the studio (the core routes read any body as
            # JSON, so a text/plain or form post from another site would reach them): requests from another origin are
            # refused, as ComfyUI's origin_only_middleware does, and on a local bind so is a Host that is not this
            # machine (DNS rebinding: an outside name pointed at 127.0.0.1 to read the answers)
            origin = request.headers.get("Origin")
            if origin and urllib.parse.urlsplit(origin).netloc.lower() != request.host.lower():
                raise web.HTTPForbidden(text="cross-origin request refused")
            if local and (request.url.host or "").strip("[]").lower() not in ("127.0.0.1", "localhost", "::1"):
                raise web.HTTPForbidden(text="unexpected Host header")
            return await handler(request)

        app = web.Application(client_max_size=1024 ** 3, middlewares=[_same_origin])
        static = core.build_static_handler(self.host)
        for prefix in core.STATIC_PREFIXES:
            app.router.add_get(prefix + "/{filename:.*}", static)
        # 0.8.2: RT Monitor — the studio's "workflow" is the open project (rt_vp/review.py)
        from . import review as _review

        def _active_project():
            pr = self.project
            if pr is None:
                return None
            snap = pr.snapshot()
            from . import shot_archive as _sa
            key = _sa.project_key(snap.get("scene") or {}, snap.get("name") or "scene")
            return {"id": _review.project_wf_id(key), "name": snap.get("name") or key, "project": key}
        _review.configure(self.host, _active_project)
        for method, path, handler in core.build_route_table(self.host):
            app.router.add_route(method, path, handler)
        host, server = self.host, self

        def _json_only(request):
            # state-changing endpoints accept JSON only, so a cross-site form post cannot reach them
            return request.content_type == "application/json"

        async def _body(request):
            if not _json_only(request):
                raise web.HTTPUnsupportedMediaType(text="application/json required")
            data = await request.json()
            if not isinstance(data, dict):
                raise web.HTTPBadRequest(text="JSON object required")
            return data

        async def _root(request):
            qs = request.query_string
            raise web.HTTPFound("/extensions/RT_3D_VP_Studio/studio.html" + (f"?{qs}" if qs else ""))

        async def _info(request):
            return web.json_response({"status": "ok", "host": host.name, "data_root": host.data_root,
                                      "project_dir": host.project_dir,
                                      "plugin_dir": PLUGIN_DIR, "version": _plugin_version(),
                                      "editors_connected": len(host._sockets),
                                      "visible_editors": len(host.visible_sockets()),
                                      "background_editor": bool(host._bg), "headless": server.headless,
                                      "projects_dir": host.projects_dir(), "vendor": VENDOR})

        async def _ws(request):
            ws = web.WebSocketResponse(heartbeat=25)
            await ws.prepare(request)
            is_bg = request.query.get("role") == "bg"
            host._sockets.add(ws)
            if is_bg:
                host._bg.add(ws)
            elif host._bg or server._bg_proc is not None:
                # a studio page opened while the background editor works: hand over (flush, save, stop it)
                threading.Thread(target=server.handoff, daemon=True, name="rtvp-handoff").start()
            try:
                # several studio tabs would all answer agent commands and autosave over each other -> tell them
                n_vis = len(host.visible_sockets())
                if not is_bg:
                    host.push_to(host.visible_sockets(), "RT_STANDALONE_EDITORS", {"count": n_vis})
                await ws.send_str(json.dumps({"type": "RT_STANDALONE_HELLO",
                                              "data": {"version": _plugin_version(), "editors": n_vis, "background": is_bg}}))
                async for msg in ws:
                    if msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                        break
            finally:
                host._sockets.discard(ws)
                host._bg.discard(ws)
                if not is_bg:
                    server._last_visible = time.time()
            return ws

        # ---------------------------------------------------------------- project
        def _project_or_404():
            if server.project is None:
                raise web.HTTPNotFound(text="no project store (start with `rtvp.py serve`)")
            return server.project

        def _allowed_roots():
            return [host.projects_dir(), host.data_root]

        async def _project_get(request):
            return web.json_response({"status": "ok", **_project_or_404().snapshot(),
                                      "handoff_pending": time.time() < server.handoff_until})

        async def _open_ui(request):
            """0.8.2: open the studio page in the user's default browser (agent: "打开工作室界面")."""
            import webbrowser
            url = server.base_url.replace("0.0.0.0", "127.0.0.1") + "/studio"
            try:
                ok = webbrowser.open(url)
            except Exception:
                ok = False
            return web.json_response({"status": "ok" if ok else "error", "url": url,
                                      "message": "opened" if ok else f"no browser could be started; open {url}"})

        def _link_error(e):
            return web.json_response(e.to_dict(), status=409 if e.code in ("read_only", "not_holder", "conflict") else 400)

        async def _project_takeover(request):
            """S1: take the edit lock from ComfyUI and reload the file (it holds ComfyUI's last save)."""
            pr = _project_or_404()
            await _body(request)
            if not pr.path:
                raise web.HTTPBadRequest(text="the project is not saved yet")
            await asyncio.get_running_loop().run_in_executor(None, pr.takeover)
            snap = pr.snapshot()
            host.push("RT_STANDALONE_PROJECT_LOADED", {"name": snap["name"], "path": snap["path"], "reason": "takeover"})
            return web.json_response({"status": "ok", **snap})

        flushes = {}  # 0.8.8: flush id -> asyncio.Event, set when the editor has sent its scene

        async def _flush_editor(timeout=5.0):
            """0.8.8: get the editor's current scene before a save: it reports edits only ~1 s after them, so a save
            right after an agent's edit would write the older copy (and the editor's next sync could reload it)."""
            if not host.can_push():
                return False
            import uuid
            fid = uuid.uuid4().hex
            ev = flushes[fid] = asyncio.Event()
            host.push("RT_STANDALONE_FLUSH", {"id": fid})
            try:
                await asyncio.wait_for(ev.wait(), timeout)
                return True
            except asyncio.TimeoutError:
                return False
            finally:
                flushes.pop(fid, None)

        async def _project_save(request):
            pr = _project_or_404()
            data = await _body(request)
            from .project_link import LinkError
            flushed = None
            try:
                if "scene" in data and data["scene"] is not None:
                    pr.update_scene(data["scene"])
                else:
                    flushed = await _flush_editor()
            except LinkError as e:
                return _link_error(e)
            target = None
            if data.get("name"):
                target = pr.path_for_name(data["name"])
            elif data.get("path"):
                if not pr.is_allowed_path(data["path"], _allowed_roots()):
                    raise web.HTTPForbidden(text="path outside the data folder")
                target = data["path"]
            loop = asyncio.get_running_loop()
            try:
                path = await loop.run_in_executor(None, pr.save, target)
            except LinkError as e:
                return _link_error(e)
            snap = pr.snapshot()
            return web.json_response({"status": "ok", "path": path, "name": snap["name"], "modified_at": snap["modified_at"],
                                      "file_revision": snap["file_revision"], "flushed": flushed})

        async def _project_scene(request):
            """Editor reports its scene (autosave keeps the file in sync; no write when autosave is off)."""
            pr = _project_or_404()
            data = await _body(request)
            from .project_link import LinkError
            ev = flushes.get(data.get("flush"))
            try:
                if data.get("scene") is not None or not ev:
                    pr.update_scene(data.get("scene"))
                path = None
                if data.get("autosave") and pr.path:
                    loop = asyncio.get_running_loop()
                    path = await loop.run_in_executor(None, pr.save, None)
            except LinkError as e:
                return _link_error(e)
            finally:
                if ev:
                    ev.set()
            return web.json_response({"status": "ok", "saved_to": path, "dirty": pr.snapshot()["dirty"]})

        async def _project_open(request):
            pr = _project_or_404()
            data = await _body(request)
            if data.get("dir"):  # 0.9.0: a ComfyUI node's link names the file's folder: edit it there
                from . import project_dir as pd
                d = pd.link_dir(data["dir"], host.projects_dir())
                if d != host.projects_dir():
                    root = d if pd.is_project(d) else None
                    host.set_project_dir(root)
                    pd.remember(root)
                    pr.projects_dir = host.projects_dir()
            path = data.get("path") or (pr.path_for_name(data["name"]) if data.get("name") else None)
            if not path or not pr.is_allowed_path(path, _allowed_roots()) or not os.path.isfile(path):
                raise web.HTTPForbidden(text="project not found in the data folder")
            loop = asyncio.get_running_loop()
            await loop.run_in_executor(None, pr.open, path, data.get("node"))
            if host._sockets:
                await loop.run_in_executor(None, pr.renew_lock)
            snap = pr.snapshot()
            host.push("RT_STANDALONE_PROJECT_LOADED", {"name": snap["name"], "path": snap["path"]})
            return web.json_response({"status": "ok", **snap})

        async def _project_new(request):
            pr = _project_or_404()
            data = await _body(request)
            pr.new(data.get("name") or "untitled")
            snap = pr.snapshot()
            host.push("RT_STANDALONE_PROJECT_LOADED", {"name": snap["name"], "path": None})
            return web.json_response({"status": "ok", **snap})

        async def _fs_list(request):
            """0.9.0: folders for the "project" dialog (same-origin, local bind: see _same_origin)."""
            from . import project_dir as pd
            try:
                return web.json_response({"status": "ok", **pd.list_dirs(request.query.get("path") or (
                    os.path.dirname(host.project_dir) if host.project_dir else None))})
            except ValueError as e:
                return web.json_response({"status": "error", "message": str(e)}, status=400)

        async def _fs_pick(request):
            """0.9.0: the OS folder picker for the "project" dialog (blocks until the user picks or cancels)."""
            from .platform_util import pick_folder
            data = await _body(request)
            path, err = await asyncio.get_running_loop().run_in_executor(
                None, pick_folder, data.get("path"), "RT 3D VP Studio — 项目文件夹")
            if err:
                return web.json_response({"status": "error", "message": err}, status=400)
            return web.json_response({"status": "ok", "path": path})

        async def _project_pick_open(request):
            """0.9.0 "打开" → 浏览…: a .rtvp.json anywhere on disk, picked in the OS dialog (the path comes from the dialog,
            never from the page). Saving writes back to that file. A file inside an rtvp project folder also makes
            that folder the data folder, as the "project" button would."""
            from . import project_dir as pd
            from .platform_util import pick_scene_file
            pr = _project_or_404()
            await _body(request)
            loop = asyncio.get_running_loop()
            start = host.projects_dir()  # always the project folder, like the 打开 list
            path, err = await loop.run_in_executor(None, pick_scene_file, start, "RT 3D VP Studio — 打开场景文件")
            if err:
                return web.json_response({"status": "error", "message": err}, status=400)
            if not path:
                return web.json_response({"status": "ok", "path": None})
            if not path.lower().endswith(".json") or not os.path.isfile(path):
                return web.json_response({"status": "error", "message": f"not an rtvp scene file: {path}"}, status=400)
            folder = os.path.dirname(path)

            def do_open():
                if pd.is_project(folder) and folder != host.project_dir:
                    pd.ensure(folder)
                    host.set_project_dir(folder)
                    pd.remember(folder)
                    pr.projects_dir = folder
                pr.open(path)
            try:
                await loop.run_in_executor(None, do_open)
            except ValueError as e:  # bad JSON / not a scene
                return web.json_response({"status": "error", "message": str(e)}, status=400)
            if host._sockets:
                await loop.run_in_executor(None, pr.renew_lock)
            snap = pr.snapshot()
            host.push("RT_STANDALONE_PROJECT_LOADED", {"name": snap["name"], "path": snap["path"]})
            return web.json_response({"status": "ok", **snap, "project_dir": host.project_dir})

        async def _project_dir(request):
            """0.9.0 "project" dialog: action new -> <path>/<name> project folder; select -> the rtvp project folder at
            path, or a new <path>/<name> when it is not one. The folder becomes the data folder (input / output /
            previews) and the most recent scene file in it opens (a new one is saved when there is none)."""
            from . import project_dir as pd
            pr = _project_or_404()
            data = await _body(request)
            if data.get("action") not in ("new", "select", "here") or not data.get("path"):
                raise web.HTTPBadRequest(text="action new|select|here and path required")
            name = data.get("name") or "untitled"

            def switch():
                if data["action"] == "here":  # the folder itself becomes the project (OS picker, confirmed in the page)
                    root = os.path.abspath(data["path"])
                    if not os.path.isdir(root):
                        raise ValueError(f"folder not found: {root}")
                else:
                    root = pd.create(data["path"], name) if data["action"] == "new" else pd.select(data["path"], name)
                linked = pd.ensure(root)
                host.set_project_dir(root)
                pd.remember(root)
                pr.projects_dir = root
                files = pr.list_projects()
                if files:
                    pr.open(files[0]["path"])
                else:
                    pr.new(os.path.basename(root))
                    pr.save()
                return root, linked
            loop = asyncio.get_running_loop()
            try:
                root, linked = await loop.run_in_executor(None, switch)
            except ValueError as e:
                return web.json_response({"status": "error", "message": str(e)}, status=400)
            if host._sockets:
                await loop.run_in_executor(None, pr.renew_lock)
            snap = pr.snapshot()
            host.push("RT_STANDALONE_PROJECT_LOADED", {"name": snap["name"], "path": snap["path"]})
            return web.json_response({"status": "ok", **snap, "project_dir": root, "assets_linked": linked})

        async def _archive_takes(request):
            """S3: takes of a camera of the open project (newest last), for the studio's generation panel."""
            from . import shot_archive as sa
            snap = server.project.snapshot() if server.project else {"scene": {}, "name": "scene"}
            sdir = sa.shot_dir(host.output_dir(), sa.project_key(snap["scene"] or {}, snap.get("name") or "scene"),
                               request.query.get("camera") or "")
            takes = sa.list_takes(sdir)
            for t in takes:
                if t.get("dir"):
                    t["abs_dir"] = os.path.join(sdir, t["dir"])
            return web.json_response({"status": "ok", "shot_dir": sdir, "takes": takes,
                                      "compare_url": sa.compare_url(host.output_dir(), sdir) if takes else None})

        async def _archive_stitch(request):
            """0.8.2: newest generated video (or render preview) of every camera of the open project's edit -> film.mp4"""
            from . import batch, shot_archive as sa
            data = await _body(request)
            snap = server.project.snapshot() if server.project else {"scene": {}, "name": "scene"}
            project = data.get("project") or sa.project_key(snap["scene"] or {}, snap.get("name") or "scene")
            try:
                res = await asyncio.get_running_loop().run_in_executor(
                    None, lambda: batch.stitch_latest(host.output_dir(), project, data.get("source") or "gen"))
            except (ValueError, RuntimeError) as e:
                return web.json_response({"status": "error", "message": str(e)}, status=400)
            res.pop("entry", None)
            return web.json_response({"status": "ok", **res})

        async def _project_list(request):
            return web.json_response({"status": "ok", "projects": _project_or_404().list_projects()})

        # ---------------------------------------------------------------- render (agent / UI)
        def _render_view(job):
            if job["status"] == "ok":
                return {"status": "ok", "job_id": job["id"], **job["result"]}
            v = {"status": job["status"], "job_id": job["id"], "elapsed_s": round(time.time() - job["started"], 1)}
            if job["status"] == "running":
                from . import headless
                if (f := headless.latest_progress().get("frame")) is not None:
                    v["frame"] = f  # timeline frame the headless page is drawing now
            v["message"] = job["message"] if job["status"] in ("error", "cancelled") else (
                "still rendering — poll GET /rt_3d_vp/standalone/render_job?id=" + job["id"])
            return v

        async def _render(request):
            """Render a shot of the current project (or of `scene` in the body) to files.

            Without `wait` the request blocks until the render is done (studio UI, rt_ctl). With `wait` (seconds) it
            returns {status: running, job_id} after that long while the render goes on; poll /standalone/render_job.
            Agents need this: MCP clients give up on a request after ~60 s, long before a path-traced shot is done."""
            data = await _body(request)
            scene = data.get("scene")
            if not isinstance(scene, dict):
                scene = (server.project.snapshot()["scene"] if server.project else None) or {}
            if not scene.get("objects"):
                raise web.HTTPBadRequest(text="no scene to render (open a project or pass `scene`)")
            if not server._render_lock.acquire(blocking=False):
                running = [j["id"] for j in server._render_jobs.values() if j["status"] == "running"]
                return web.json_response({"status": "busy", "message": "a render is already running",
                                          **({"job_id": running[0]} if running else {})}, status=409)
            job = {"id": uuid.uuid4().hex[:12], "status": "running", "started": time.time(), "result": None, "message": ""}
            name = server.project.snapshot()["name"] if server.project else "scene"

            def work():
                from . import headless
                headless.reset_cancel()
                try:
                    many = data.get("shot") in ("__all__", "all", "__each__")
                    if many and data.get("frames") not in (None, "", []):
                        raise ValueError("单帧只能用于单个镜头：先选一个镜头")
                    if many:  # 0.8.2: the whole edit + every camera (rt_vp/batch.py); each=False / __each__: only one of the two
                        from . import batch
                        res = batch.render_all(server, scene, name=name, passes=data.get("passes"), width=data.get("width"),
                                               quality=data.get("quality"), each=data.get("each", True) is not False,
                                               whole=data["shot"] != "__each__")
                        ms = res["shots"]
                        job["result"] = {**(res["edit"] or {
                            **ms[0], "render_seconds": round(sum(m["render_seconds"] for m in ms), 2),
                            "missing_assets": sorted({a for m in ms for a in m.get("missing_assets") or []}),
                            "camera_warnings": [w for m in ms for w in m.get("camera_warnings") or []]}), "batch": {
                            "cuts": res["cuts"], "shots": [{"camera": m.get("shot"), "out_dir": m.get("out_dir"),
                                                            "compare_url": (m.get("archive") or {}).get("compare_url")}
                                                           for m in res["shots"]]}}
                    else:
                        job["result"] = server.render_to_files(
                            scene, shot=data.get("shot"), passes=data.get("passes"), width=data.get("width"),
                            height=data.get("height"), editor_view=bool(data.get("editor_view")), video=data.get("video", True),
                            quality=data.get("quality"), name=name, frames=data.get("frames"))
                    job["status"] = "ok"
                except Exception as e:
                    if headless.cancelled():
                        job.update(status="cancelled", message="已停止")
                    else:
                        job.update(status="error", message=str(e))
                finally:
                    server._render_lock.release()

            for k in [k for k, j in server._render_jobs.items() if j["status"] != "running"][:-20]:
                server._render_jobs.pop(k, None)  # keep the last 20 finished jobs
            server._render_jobs[job["id"]] = job
            th = threading.Thread(target=work, name=f"rtvp-render-{job['id']}", daemon=True)
            th.start()
            wait = data.get("wait")
            await asyncio.get_running_loop().run_in_executor(None, th.join, None if wait is None else max(0.0, float(wait)))
            return web.json_response(_render_view(job), status=500 if job["status"] == "error" else 200)

        async def _render_cancel(request):
            """Stop the running render (studio \"停止渲染\"): its headless page is closed, the job ends as cancelled."""
            await _body(request)  # JSON only (same CSRF guard as the other studio POST routes)
            from . import headless
            running = [j["id"] for j in server._render_jobs.values() if j["status"] == "running"]
            if running:
                headless.cancel()
            return web.json_response({"status": "ok", "cancelled": running})

        async def _render_job(request):
            """Status of a render started with `wait`: running | ok (the render manifest) | error."""
            job = server._render_jobs.get(request.query.get("id", ""))
            if not job:
                return web.json_response({"status": "error", "message": "unknown render job id"}, status=404)
            return web.json_response(_render_view(job))

        # ---------------------------------------------------------------- ComfyUI engine (0.8.2, rt_vp/comfy_launcher.py)
        async def _comfy_status(request):
            from . import comfy_launcher as cl
            st = await asyncio.get_running_loop().run_in_executor(None, cl.status, host.comfy_dir)
            return web.json_response({"status": "ok", **st})

        async def _comfy_launch(request):
            from . import comfy_launcher as cl
            await _body(request)  # JSON only (same CSRF guard as the other studio POST routes)
            res = await asyncio.get_running_loop().run_in_executor(None, cl.launch, host.comfy_dir)
            return web.json_response(res, status=200 if res.get("status") == "ok" else 400)

        async def _comfy_stop(request):
            from . import comfy_launcher as cl
            await _body(request)
            res = await asyncio.get_running_loop().run_in_executor(None, cl.stop, host.comfy_dir)
            return web.json_response(res, status=200 if res.get("status") == "ok" else 409)

        async def _comfy_export(request):
            """M5: current project shot -> ComfyUI workflow (file + optionally into ComfyUI's workflow library)."""
            from . import comfy_export as cx
            data = await _body(request)
            scene = (server.project.snapshot()["scene"] if server.project else None) or {}
            if not scene.get("objects"):
                raise web.HTTPBadRequest(text="no scene (open a project first)")
            gen_kw = {k: data[k] for k in ("prompt", "style", "strength", "seconds", "width", "height", "seed", "variant",
                                           "quality") if data.get(k) not in (None, "")}
            if (data.get("gen") or "none") == "none" and data.get("minimal"):
                gen_kw["minimal"] = True  # 0.8.5 "打开 ComfyUI": just 🏛️3D Stage -> 🎬Shots out
            if data.get("audio") is not None:
                gen_kw["audio"] = bool(data["audio"])
            name = server.project.snapshot()["name"] if server.project else "scene"
            loop = asyncio.get_running_loop()
            try:
                res = await loop.run_in_executor(None, lambda: cx.export_to_files(
                    scene, os.path.join(host.output_dir(), "rtvp_comfy"), name=name, shot=data.get("shot"),
                    gen=data.get("gen") or "none", passes=data.get("passes") or ["shader"], send=bool(data.get("send", True)),
                    comfy_url=data.get("comfy_url"), **gen_kw))
                import urllib.parse
                if isinstance(res, dict) and (res.get("sent") or {}).get("path"):
                    # 0.8.5: ComfyUI opens a new blank workflow tab with it (rt_3d_vp_studio.js rtOpenWorkflowFromUrl)
                    res["open_url"] = (res.get("comfy_url") or cx.engine_url()).rstrip("/") + "/?rtvp_workflow=" + \
                        urllib.parse.quote(res["sent"]["path"], safe="")
                return web.json_response(res)
            except cx.ExportError as e:
                return web.json_response({"status": "error", "message": str(e)}, status=400)

        async def _shots(request):
            from .render_request import list_shots, prepare_stage_output
            scene = (server.project.snapshot()["scene"] if server.project else None) or {}
            try:
                stage = prepare_stage_output(scene) if scene.get("objects") else {}
            except Exception:
                stage = scene
            return web.json_response({"status": "ok", "shots": list_shots(stage) if stage else []})

        app.router.add_get("/", _root)
        app.router.add_get("/studio", _root)
        app.router.add_get("/rt_3d_vp/standalone/info", _info)
        app.router.add_get("/rt_3d_vp/standalone/ws", _ws)
        app.router.add_get("/rt_3d_vp/standalone/project", _project_get)
        app.router.add_post("/rt_3d_vp/standalone/open_ui", _open_ui)
        app.router.add_post("/rt_3d_vp/standalone/project/save", _project_save)
        app.router.add_post("/rt_3d_vp/standalone/project/scene", _project_scene)
        app.router.add_post("/rt_3d_vp/standalone/project/open", _project_open)
        app.router.add_post("/rt_3d_vp/standalone/project/new", _project_new)
        app.router.add_post("/rt_3d_vp/standalone/project/takeover", _project_takeover)
        app.router.add_get("/rt_3d_vp/standalone/archive/takes", _archive_takes)
        app.router.add_post("/rt_3d_vp/standalone/archive/stitch", _archive_stitch)
        app.router.add_get("/rt_3d_vp/standalone/projects", _project_list)
        app.router.add_get("/rt_3d_vp/standalone/fs/list", _fs_list)
        app.router.add_post("/rt_3d_vp/standalone/fs/pick", _fs_pick)
        app.router.add_post("/rt_3d_vp/standalone/project/pick_open", _project_pick_open)
        app.router.add_post("/rt_3d_vp/standalone/project_dir", _project_dir)
        app.router.add_get("/rt_3d_vp/standalone/shots", _shots)
        app.router.add_post("/rt_3d_vp/standalone/render", _render)
        app.router.add_get("/rt_3d_vp/standalone/render_job", _render_job)
        app.router.add_post("/rt_3d_vp/standalone/render_cancel", _render_cancel)
        app.router.add_post("/rt_3d_vp/standalone/comfy_export", _comfy_export)
        app.router.add_get("/rt_3d_vp/standalone/comfy/status", _comfy_status)
        app.router.add_post("/rt_3d_vp/standalone/comfy/launch", _comfy_launch)
        app.router.add_post("/rt_3d_vp/standalone/comfy/stop", _comfy_stop)
        return app

    def render_to_files(self, scene, shot=None, passes=None, width=None, height=None, editor_view=False,
                        video=True, out=None, name="scene", timeout=None, log=print, quality=None, archive=True,
                        frames=None):
        """Shots out view of `scene` -> files (same as `rtvp.py render`). Returns the manifest.
        `quality`: preset name (draft|high|cinema), a quality dict, or None (plain Shots out render).
        `frames` (0.8.7): '0,50,100' / a list / first,mid,last -> only these frames, named by frame number, no MP4."""
        from .render_request import build_render_request, prepare_stage_output, resolve_quality, resolve_frames, list_shots
        stage = scene if editor_view else prepare_stage_output(scene)
        if isinstance(passes, str):
            passes = [p for p in passes.split(",") if p.strip()]
        q = resolve_quality(quality) if (quality is None or isinstance(quality, (str, dict))) else None
        if frames not in (None, "", []) and not shot:
            shot = next((s["camera"] for s in list_shots(stage) if s["camera"]), None)
        fl = resolve_frames(frames, stage, shot) if shot else None
        req = build_render_request(stage, shot, passes or None, width, height, quality=q, frames=fl)
        cam = req["groups"][0]["camera"]
        if fl:
            video = False  # a few stills, not a sequence
        # S3 (0.8.2): by default every render is a take in the shot's folder (rt_vp/shot_archive.py)
        from . import shot_archive as sa
        from .render_request import QUALITY_PRESETS
        qtag = quality if isinstance(quality, str) and not quality.strip().startswith("{") else \
            next((k for k, v in QUALITY_PRESETS.items() if v == q), "custom" if q else "draft")
        sdir = None
        if not out:
            sdir = sa.shot_dir(self.host.output_dir(), sa.project_key(scene, name), cam)
            out = sa.new_take_dir(sdir, "standalone", qtag + ("_frames" if fl else ""))
        t0 = time.time()
        try:
            res = render_shot(self, stage, req, timeout=timeout, log=log)
        except Exception:
            if sdir:  # the take folder made above stays empty: a failed or stopped render is no take
                shutil.rmtree(out, ignore_errors=True)
            raise
        t1 = time.time()
        man = write_outputs(res, req, stage, out, video=video, log=log)
        man.update({"out_dir": os.path.abspath(out), "render_seconds": round(t1 - t0, 2),
                    "write_seconds": round(time.time() - t1, 2)})
        sdir = sdir or (sa.shot_dir_of(out) if archive else None)
        if sdir and archive:
            link = sa.project_link(scene)
            sa.add_take(sdir, "standalone", out, info={"summary": qtag, "renderer": man.get("renderer"),
                                                       "size": [man.get("width"), man.get("height")],
                                                       **({"quality": q} if q else {})},
                        shots=sa.shots_of_camera(stage, cam), link=link)
            man["archive"] = {"shot_dir": sdir, "compare": os.path.join(sdir, "compare.html"),
                              "compare_url": "/rt_3d_vp/output/" + os.path.relpath(os.path.join(sdir, "compare.html"),
                                                                                  self.host.output_dir()).replace(os.sep, "/")}
        if fl:
            man["frames"] = fl
        _dump(os.path.join(out, "render.json"), man)
        try:  # 0.8.9: every finished render goes to the RT Monitor (the shader video, or each still)
            from . import review as _review
            pn = "shader" if "shader" in man["passes"] else next(iter(man["passes"]), None)
            vid = man["videos"].get(pn) if pn else None
            pdir = os.path.join(out, pn) if pn else out
            files = [os.path.join(out, vid)] if vid else sorted(
                os.path.join(pdir, f) for f in os.listdir(pdir) if f.lower().endswith(".png"))
            _review.push_result(files, f"{cam} · 独立版 · {qtag}" + (" · 单帧" if fl else ""), camera=cam, host="standalone")
        except Exception as e:
            log(f"[rtvp] RT 监视器：结果没有推送（{e}）")
        return man

    def start(self):
        ready = threading.Event()
        err = []

        def run():
            from aiohttp import web
            try:
                self._loop = asyncio.new_event_loop()
                asyncio.set_event_loop(self._loop)
                self.host.attach_loop(self._loop)
                self._runner = web.AppRunner(self.make_app(), access_log=None)
                self._loop.run_until_complete(self._runner.setup())
                self._loop.run_until_complete(web.TCPSite(self._runner, self.bind, self.port).start())
            except Exception as e:  # port in use etc.
                err.append(e)
                ready.set()
                return
            ready.set()
            self._loop.run_forever()

        self._thread = threading.Thread(target=run, daemon=True, name="rtvp-server")
        self._thread.start()
        ready.wait(20)
        if err:
            raise err[0]
        if self.project is not None and getattr(self.project, "holder", None):
            threading.Thread(target=self._lock_loop, daemon=True, name="rtvp-project-lock").start()
        return self

    # ---------------------------------------------------------------- 0.8.2 headless studio (background editor)
    def enable_headless(self):
        """Keep a hidden editor page running whenever no studio page is open, so agents can edit with no UI."""
        self.headless = True
        self._last_visible = 0.0
        threading.Thread(target=self._bg_watchdog, daemon=True, name="rtvp-bg-editor").start()
        return self

    def _start_bg(self):
        from . import headless as hl
        chrome = hl.find_chrome()
        if not chrome:
            print("[rtvp] headless studio: no Chrome / Chromium found (set RT_VP_CHROME)")
            return False
        import tempfile
        mode = hl.gl_modes(chrome, hl.default_mode(), webgpu=True)[0]
        with self._bg_lock:
            if self._bg_proc is not None and self._bg_proc.poll() is None:
                return True
            self._bg_profile = tempfile.mkdtemp(prefix="rtvp_bg_editor_")
            cmd = [chrome, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
                   "--mute-audio", "--hide-scrollbars", "--window-size=1600,900", f"--user-data-dir={self._bg_profile}",
                   "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                   "--disable-backgrounding-occluded-windows"] + hl.chrome_gl_args(mode, True) + [self.base_url + "/studio?bg=1"]
            self._bg_proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env(mode))
        print("[rtvp] headless studio: background editor started" + (" (software rendering)" if mode == "swiftshader" else ""), flush=True)
        return True

    def _stop_bg(self):
        with self._bg_lock:
            proc, prof = self._bg_proc, self._bg_profile
            self._bg_proc = self._bg_profile = None
        if proc is not None:
            try:
                proc.terminate()
                proc.wait(5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if prof:
            shutil.rmtree(prof, ignore_errors=True)

    def handoff(self):
        """A visible studio page opened: the background editor syncs its last edits, the project is saved, then the
        background editor stops. Until then the visible page waits before loading the project (handoff_pending)."""
        self.handoff_until = time.time() + 8.0
        try:
            if self.host._bg:
                self.host.push_to(list(self.host._bg), "RT_STANDALONE_FLUSH", {})
                time.sleep(1.5)
            pr = self.project
            if pr is not None and pr.path and not pr.read_only and pr.snapshot().get("dirty"):
                try:
                    pr.save()
                except Exception as e:
                    print(f"[rtvp] headless studio: save before hand-over failed: {e}")
            self._stop_bg()
            print("[rtvp] headless studio: a studio page is open; background editor stopped", flush=True)
        finally:
            self.handoff_until = 0.0

    def _bg_watchdog(self, every=2.0):
        while self.headless:
            try:
                vis = self.host.visible_sockets()
                alive = self._bg_proc is not None and self._bg_proc.poll() is None
                if not vis and not alive and time.time() - self._last_visible >= 5.0 and time.time() >= self.handoff_until:
                    if self._bg_proc is not None:  # it died on its own
                        self._bg_failures += 1
                        self._stop_bg()
                    if self._bg_failures < 5 or int(time.time()) % 60 < every:
                        self._start_bg()
                elif vis and alive and time.time() >= self.handoff_until:
                    threading.Thread(target=self.handoff, daemon=True).start()
                    time.sleep(every)
                if alive and self.host._bg:
                    self._bg_failures = 0
            except Exception as e:
                print(f"[rtvp] headless studio: {e}")
            time.sleep(every)

    def _lock_loop(self, every=5.0):
        """S1: hold the project lock while a studio page is open; while another editor holds it, follow its saves and
        take the lock back automatically once it is free. Pushes RT_STANDALONE_LOCK / RT_STANDALONE_PROJECT_LOADED."""
        pr, host = self.project, self.host
        last = None
        while True:
            time.sleep(every)
            try:
                if not pr.path:
                    continue
                if not host._sockets:  # nobody is editing here: do not block ComfyUI
                    if pr.lock.get("holder") == pr.holder:
                        pr.release_lock()
                    continue
                reloaded = False
                if pr.read_only and pr.file_is_newer():
                    pr.reload_from_disk()
                    reloaded = True
                was_ro = pr.read_only
                pr.renew_lock()  # free lock -> ours again (after the reload above)
                if pr.read_only is False and was_ro and pr.file_is_newer():
                    pr.reload_from_disk()
                    reloaded = True
                state = (pr.read_only, pr.lock.get("holder"))
                if reloaded:
                    snap = pr.snapshot()
                    host.push("RT_STANDALONE_PROJECT_LOADED", {"name": snap["name"], "path": snap["path"], "reason": "follow"})
                if state != last:
                    host.push("RT_STANDALONE_LOCK", {"read_only": pr.read_only,
                                                     "lock": {k: pr.lock.get(k) for k in ("holder", "host", "label")},
                                                     "file_revision": pr.file_revision})
                    last = state
            except Exception as e:
                print(f"[rtvp] project lock: {e}")

    def stop(self):
        self.headless = False
        self._stop_bg()
        if self._loop and self._runner:
            try:
                asyncio.run_coroutine_threadsafe(self._runner.cleanup(), self._loop).result(10)
            except Exception:
                pass
            self._loop.call_soon_threadsafe(self._loop.stop)


def _free_port():
    import socket
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _plugin_version():
    try:
        from .. import __version__
        return __version__
    except Exception:
        return None


# ============================================================================ render
def render_shot(server, scene, request, timeout=None, log=print):
    """Render one Shots out request through the same headless path ComfyUI falls back to. Returns result dict."""
    from . import headless
    from .shots import _rt_wait_for_render_result
    req = dict(request)
    req["request_id"] = req.get("request_id") or f"rtvp_{uuid.uuid4().hex[:12]}"
    res = headless.render_headless(req, json.loads(json.dumps(scene)), _rt_wait_for_render_result,
                                   timeout=timeout, log=log, base_url=server.base_url)
    if not (isinstance(res, dict) and res.get("status") == "ok"):
        raise RuntimeError(f"render failed: {(res or {}).get('error') if isinstance(res, dict) else 'no result (timeout)'}")
    return res


def write_outputs(res, request, scene, out_dir, video=True, crf=14, log=print):
    """Decode a render result into files. Returns a manifest dict (also written as render.json)."""
    from concurrent.futures import ThreadPoolExecutor
    import numpy as np
    from PIL import Image
    from .render_request import seq_pass_names
    from . import camera_exporters as cx
    from . import shot_spec as ss

    os.makedirs(out_dir, exist_ok=True)
    fps = int(request.get("fps") or 24)
    names = seq_pass_names(request)
    picked = (request["groups"][0].get("frames") or None) if request.get("groups") else None
    fname = (lambda i: f"{picked[i]:05d}.png") if picked else (lambda i: f"{i:05d}.png")  # single frames keep their number
    manifest = {"fps": fps, "width": request["width"], "height": request["height"],
                "shot": request["groups"][0].get("camera"), "renderer": res.get("renderer"),
                "missing_assets": res.get("missing_assets") or [], "asset_wait_ms": res.get("asset_wait_ms"),
                "quality": (res.get("encodings") or {}).get("quality") or request.get("quality"),
                "three": res.get("three"),
                "camera_warnings": (res.get("encodings") or {}).get("camera_warnings") or [],
                "passes": {}, "frame_image": None, "videos": {}}
    mp4_jobs = []
    for si, seq in enumerate(res.get("outputs") or []):
        kind, pname = names[si] if si < len(names) else ("pass", f"seq{si}")
        items = [it for it in (seq if isinstance(seq, list) else []) if isinstance(it, (bytes, bytearray))]
        if not items:
            continue
        if kind == "frame":
            path = os.path.join(out_dir, f"frame_{pname}.png")
            with open(path, "wb") as f:
                f.write(items[0])
            manifest["frame_image"] = os.path.basename(path)
            continue
        if picked and len(items) != len(picked):  # a name per picked frame: never shift numbers onto other pictures
            raise RuntimeError(f"单帧：要了 {len(picked)} 帧（{picked}），{pname} 通道只回来 {len(items)} 张")
        pdir = os.path.join(out_dir, pname)
        os.makedirs(pdir, exist_ok=True)
        if pname == "depth":
            prev = os.path.join(out_dir, "_depth_preview")
            os.makedirs(prev, exist_ok=True)

            def save_depth(i, raw):
                a = np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=np.uint32)
                v = (a[..., 0] * 256 + a[..., 1]) * (a[..., 2] >= 128)  # 16-bit inverse depth, 0 = background
                Image.fromarray(v.astype(np.uint16)).save(os.path.join(pdir, fname(i)))
                Image.fromarray((v >> 8).astype(np.uint8)).save(os.path.join(prev, fname(i)))
            with ThreadPoolExecutor(min(8, os.cpu_count() or 1)) as pool:
                list(pool.map(save_depth, range(len(items)), items))
        else:
            for i, raw in enumerate(items):
                with open(os.path.join(pdir, fname(i)), "wb") as f:
                    f.write(raw)
        manifest["passes"][pname] = {"dir": pname, "frames": len(items),
                                     "encoding": "uint16 inverse depth (white = near), see SCENE_SCHEMA.md §5"
                                     if pname == "depth" else "8-bit RGB"}
        if video:
            src = os.path.join(out_dir, "_depth_preview") if pname == "depth" else pdir
            mp4_jobs.append((pname, src))
    with ThreadPoolExecutor(3) as pool:  # each ffmpeg is multi-threaded itself
        mp4s = pool.map(lambda j: _encode_mp4(j[1], os.path.join(out_dir, f"{j[0]}.mp4"), fps, crf, log), mp4_jobs)
        manifest["videos"] = {pname: os.path.basename(mp4) for (pname, _), mp4 in zip(mp4_jobs, mp4s) if mp4}
    shutil.rmtree(os.path.join(out_dir, "_depth_preview"), ignore_errors=True)

    probe = res.get("probe")
    _dump(os.path.join(out_dir, "probe.json"), probe)
    _dump(os.path.join(out_dir, "encodings.json"), res.get("encodings"))
    if isinstance(probe, dict) and probe.get("frames"):
        frames = probe["frames"]
        c2w_gl = [cx.c2w_from_threejs_elements(fr["c2w_gl"]) for fr in frames]
        fovs = [float(fr.get("fov", 50.0)) for fr in frames]
        ex = cx.build_exports(c2w_gl, fovs, request["width"], request["height"], fps, relative=False)
        _dump(os.path.join(out_dir, "cameras.json"), {
            "convention": "c2w_cv: OpenCV camera-to-world (x right, y down, z forward); c2w_gl: Three.js/OpenGL",
            "width": request["width"], "height": request["height"], "fps": fps,
            "K": np.asarray(ex["K"]).tolist(),
            "frames": [{"frame": fr["frame"], "camera_id": fr.get("camera_id"), "fov_v_deg": fv,
                        "focal_mm_ff": cx.focal_mm_full_frame(fv),
                        "c2w_gl": np.asarray(g).tolist(), "c2w_cv": np.asarray(c).tolist()}
                       for fr, fv, g, c in zip(frames, fovs, c2w_gl, ex["c2w_cv"])],
        })
        try:
            spec = ss.build_shot_spec(probe, shot_name=manifest["shot"] or "")
            _dump(os.path.join(out_dir, "shot_spec.json"), spec)
            manifest["prompt_en"] = spec.get("prompt_en")
            manifest["prompt_zh"] = spec.get("prompt_zh")
        except Exception as e:
            log(f"[rtvp] shot spec skipped: {e}")
    _dump(os.path.join(out_dir, "render.json"), manifest)
    return manifest


def _encode_mp4(src_dir, out_path, fps, crf, log):
    from .platform_util import find_ffmpeg
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        log("[rtvp] ffmpeg not found — skipping MP4 previews")
        return None
    cmd = [ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", os.path.join(src_dir, "%05d.png"),
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", str(crf), "-movflags", "+faststart", out_path]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        log(f"[rtvp] ffmpeg failed for {os.path.basename(out_path)}: {r.stderr.strip()[:300]}")
        return None
    return out_path


def _dump(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)


# ============================================================================ CLI
def _cmd_shots(a):
    from .render_request import load_scene, list_shots, prepare_stage_output
    scene, src = load_scene(a.scene, a.node)
    scene = prepare_stage_output(scene)
    meta = scene.get("meta") or {}
    print(json.dumps({"source": src, "meta": {k: meta.get(k) for k in ("total_frames", "fps", "width", "height")},
                      "shots": list_shots(scene)}, ensure_ascii=False, indent=1))


def _cmd_render(a):
    from .render_request import load_scene
    raw_scene, src = load_scene(a.scene, a.node)
    host = StandaloneHost(data_root=a.data_dir, extra_asset_dirs=[os.path.dirname(os.path.abspath(a.scene))])
    srv = StandaloneServer(host).start()
    try:
        name = src.get("name") or os.path.splitext(os.path.basename(a.scene))[0].replace(".rtvp", "")
        print(f"[rtvp] rendering {name} shot={a.shot or '(first)'} ...", flush=True)
        # Shots out view by default: same scene ComfyUI hands to 🎬Shots out (layers applied)
        from .render_request import resolve_quality
        quality = resolve_quality(a.quality, ssaa=a.ssaa, motion_blur=a.motion_blur, shutter=a.shutter, dof=a.dof,
                                  fstop=a.fstop, focus=a.focus, dof_samples=a.dof_samples, sky=a.sky,
                                  rolloff=(False if a.no_rolloff else None), color=a.color, exposure=a.exposure,
                                  pathtrace=a.pathtrace, bounces=a.bounces, denoise=(False if a.no_denoise else None),
                                  lut=getattr(a, "lut", None), ao=(True if getattr(a, "ao", False) else None),
                                  soft_shadows=getattr(a, "soft_shadows", None), smaa=(True if getattr(a, "smaa", False) else None))
        if quality:
            print(f"[rtvp] quality: {json.dumps(quality, ensure_ascii=False)}", flush=True)
        if a.all and a.frames:
            raise SystemExit("[rtvp] --frames 只能用于单个镜头（--shot），不能和 --all 一起用")
        if a.all:  # 0.8.2: the whole edit (All Cameras, with a cut list) + every camera on its own
            from . import batch
            res = batch.render_all(srv, raw_scene, name=name, passes=a.passes, width=a.width, quality=quality or None)
            print(f"[rtvp] 全片：{len(res['cuts'])} 个镜头 -> {res['edit']['out_dir']}（edit.json / edit.edl）")
            for m in res["shots"]:
                print(f"[rtvp] 镜头 {m.get('shot')} -> {m.get('out_dir')}")
            print(f"[rtvp] 对比页：{os.path.join(res['edit']['archive']['shot_dir'], 'compare.html')}")
            return
        man = srv.render_to_files(raw_scene, shot=a.shot, passes=a.passes, width=a.width, height=a.height,
                                  editor_view=a.editor_view, video=not a.no_video, out=a.out, name=name,
                                  timeout=a.timeout, quality=quality or None, frames=a.frames)
        man["source"] = src
        _dump(os.path.join(man["out_dir"], "render.json"), man)
        for cw in man.get("camera_warnings") or []:
            print(f"[rtvp] 警告：{cw.get('message')}")
        if man.get("missing_assets"):
            print(f"[rtvp] 警告：{len(man['missing_assets'])} 个素材加载失败，已在没有它们的情况下渲染：{', '.join(man['missing_assets'])}")
        n = max((p["frames"] for p in man["passes"].values()), default=0)
        print(f"[rtvp] done: shot '{man['shot']}' {man['width']}x{man['height']}, {n} frames x {len(man['passes'])} passes "
              f"in {man['render_seconds']}s (+{man['write_seconds']}s write) -> {man['out_dir']}")
        if man.get("prompt_zh"):
            print(f"[rtvp] 镜头描述: {man['prompt_zh']}")
    finally:
        srv.stop()


def _cmd_serve(a):
    from .project import ProjectStore
    from . import project_dir as pd
    host = StandaloneHost(data_root=a.data_dir)
    last = None if (a.data_dir or os.environ.get("RT_VP_DATA_DIR")) else pd.last()
    if last:  # 0.9.0: reopen the project folder used last ("project" button)
        pd.ensure(last)
        host.set_project_dir(last)
    project = ProjectStore(host.projects_dir(), plugin_version=_plugin_version())
    project.holder = f"studio:{os.getpid()}"  # S1: the studio edits a project only while it holds its lock
    if a.source:
        project.open(a.source, a.node)
        if a.source and not project.path and a.save_import:
            project.save()
    elif last and project.list_projects():
        project.open(project.list_projects()[0]["path"])
    threading.Thread(target=_ensure_vendor, daemon=True).start()
    srv = StandaloneServer(host, bind=a.bind, port=a.port, project=project).start()
    if not (a.data_dir or os.environ.get("RT_VP_DATA_DIR")):  # same rule as the project folder (pd.last above)
        pd.remember_data_root(host._base_data_root)  # ComfyUI reads assets / project files from it too
    if getattr(a, "headless", False):
        srv.enable_headless()
    snap = project.snapshot()
    url = srv.base_url + "/studio"
    print(f"[rtvp] RT 3D VP Studio standalone on {srv.base_url}  (data: {host.data_root})")
    print(f"[rtvp] project: {snap['name']}" + (f"  ({snap['path']})" if snap["path"] else "  (unsaved — Ctrl+S in the studio saves it)"))
    print(f"[rtvp] studio: {url}   agents: rt_ctl.py / MCP use {srv.base_url} (auto-fallback when ComfyUI is not on :8188)")
    if a.open:
        try:
            import webbrowser
            webbrowser.open(url)
        except Exception:
            pass
    print("[rtvp] Ctrl+C to stop.", flush=True)
    # closing the terminal window (SIGHUP) or a kill (SIGTERM) stops like Ctrl+C: the project lock is released
    import signal

    def _stop(*_):
        raise KeyboardInterrupt
    for sig in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, sig):
            try:
                signal.signal(getattr(signal, sig), _stop)
            except Exception:
                pass
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            project.release_lock()
        except Exception:
            pass
        srv.stop()


def _make_shortcut():
    """Linux desktop launcher (menu + desktop icon) that runs `rtvp studio` in a terminal. -> list of written paths"""
    from .platform_util import IS_LINUX
    if not IS_LINUX:
        sys.exit("[rtvp] --make-shortcut is Linux only for now; on Windows / macOS make a shortcut to: "
                 f'"{sys.executable}" "{os.path.join(PLUGIN_DIR, "rtvp.py")}" studio')
    exec_line = " ".join('"' + x.replace('"', '\\"') + '"' for x in (sys.executable, os.path.join(PLUGIN_DIR, "rtvp.py"))) + " studio"
    entry = "\n".join([
        "[Desktop Entry]", "Type=Application", "Version=1.0", "Name=RT 3D VP Studio",
        "Comment=独立工作室：搭镜头、代码出片（再点一次只会打开浏览器页面）",
        f"Exec={exec_line}", "Terminal=true", "Icon=applications-multimedia", "Categories=Graphics;3DGraphics;",
        "StartupNotify=false", ""])
    home = os.path.expanduser("~")
    targets = [os.path.join(home, ".local", "share", "applications", "rtvp-studio.desktop")]
    try:
        desk = subprocess.run(["xdg-user-dir", "DESKTOP"], capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        desk = ""
    desk = desk if desk and desk != home and os.path.isdir(desk) else next(
        (d for d in (os.path.join(home, "Desktop"), os.path.join(home, "桌面")) if os.path.isdir(d)), "")
    if desk:
        targets.append(os.path.join(desk, "rtvp-studio.desktop"))
    for t in targets:
        os.makedirs(os.path.dirname(t), exist_ok=True)
        with open(t, "w", encoding="utf-8") as f:
            f.write(entry)
        os.chmod(t, 0o755)
        subprocess.run(["gio", "set", t, "metadata::trusted", "true"], capture_output=True)  # GNOME: allow launching
    return targets


def _cmd_studio(a):
    """One click: the studio already running -> open its page; else serve the most recent project and open it."""
    if a.make_shortcut:
        for t in _make_shortcut():
            print(f"[rtvp] 已生成启动图标：{t}")
        print("[rtvp] 双击“RT 3D VP Studio”即可启动；桌面图标第一次可能要右键选“允许启动”。")
        return
    import urllib.request
    import webbrowser
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    base = f"http://127.0.0.1:{a.port}"
    try:
        with urllib.request.urlopen(base + "/rt_3d_vp/standalone/info", timeout=2) as r:
            info = json.loads(r.read() or b"{}")
    except Exception:
        info = None
    if info is not None:
        if a.headless:
            print(f"[rtvp] 工作室已经在运行（{base}）。")
            return
        print(f"[rtvp] 工作室已经在运行（{base}），打开页面。")
        if not a.no_browser:
            webbrowser.open(base + "/studio")
        return
    source = a.project
    from . import project_dir as pd
    last = None if (source or a.data_dir or os.environ.get("RT_VP_DATA_DIR")) else pd.last()
    if last:  # 0.9.0: _cmd_serve reopens the last project folder
        print(f"[rtvp] 打开上次的项目文件夹：{last}")
    elif not source:
        from .project import ProjectStore
        host = StandaloneHost(data_root=a.data_dir)
        recent = ProjectStore(host.projects_dir()).list_projects()
        source = recent[0]["path"] if recent else None
        print(f"[rtvp] 打开最近的项目：{recent[0]['name']}" if recent else "[rtvp] 还没有项目，打开空白项目（“打开”列表底部有示例）")
    a.source, a.node, a.save_import, a.bind, a.open = source, None, False, "127.0.0.1", not (a.no_browser or a.headless)
    _cmd_serve(a)


def _cmd_monitor(a):
    """0.8.2: open the RT Monitor as its own small app window (Chrome --app), next to the chat."""
    import urllib.request
    import webbrowser
    base = (a.url or f"http://127.0.0.1:{a.port}").rstrip("/")
    try:
        urllib.request.urlopen(base + "/rt_3d_vp/review/active_workflow", timeout=3).read()
    except Exception:
        sys.exit(f"[rtvp] 没有找到在运行的工作室或 ComfyUI（{base}）。先运行 rtvp studio --headless（或 rtvp studio）。")
    url = base + "/rt_3d_vp/monitor"
    from .headless import find_chrome
    ch = find_chrome()
    if ch and not a.tab:
        from .platform_util import popen_detached
        popen_detached([ch, f"--app={url}", f"--window-size={a.width},{a.height}"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(f"[rtvp] 监视器窗口：{url}")
    else:
        webbrowser.open(url)
        print(f"[rtvp] 监视器：{url}")


def _cmd_models(a):
    from .gen import list_models
    ms = list_models(check=not a.no_check)
    if a.json:
        print(json.dumps(ms, ensure_ascii=False, indent=1))
        return
    for m in ms:
        av = "" if a.no_check else ("  [可用] " if m["available"] else "  [不可用] ") + m["availability"]
        print(f"{m['id']:30s} {m['tier']:11s} {','.join(m['modes']):18s}{av}")
        print(f"{'':30s} 许可：{m['license']}" + (f"；地区限制：{m['regional_restrictions']}" if m.get("regional_restrictions") else ""))


def _cmd_generate(a):
    """render (optional) -> shot task -> gates -> provider -> <data>/output/rtvp_gen/<shot>_<model>_<hash>/"""
    from .gen import GateError, run, task_from_render
    host = StandaloneHost(data_root=a.data_dir)
    render_dir = a.from_render
    if a.scene:
        from .render_request import load_scene
        raw_scene, src = load_scene(a.scene, a.node)
        host = StandaloneHost(data_root=a.data_dir, extra_asset_dirs=[os.path.dirname(os.path.abspath(a.scene))])
        srv = StandaloneServer(host).start()
        try:
            name = src.get("name") or os.path.splitext(os.path.basename(a.scene))[0].replace(".rtvp", "")
            print(f"[rtvp] rendering {name} shot={a.shot or '(first)'} for generation ...", flush=True)
            man = srv.render_to_files(raw_scene, shot=a.shot, passes=a.passes, width=a.width, height=a.height,
                                      video=False, name=name, quality=a.quality)
            render_dir = man["out_dir"]
        finally:
            srv.stop()
    extra = {k: v for k, v in (("strength", a.strength), ("seed", a.seed), ("fps", a.fps), ("negative", a.negative)) if v is not None}
    opts = {}
    if a.comfy_url:
        opts["comfy_url"] = a.comfy_url
    if a.variant:
        opts["variant"] = a.variant
    if a.steps:
        opts["steps"] = a.steps
    if opts:
        extra["options"] = opts
    if render_dir:
        task = task_from_render(render_dir, a.model, mode=a.mode, prompt=a.prompt, style=a.style, frame=a.frame,
                                seconds=a.seconds, **extra)
        if a.width and a.scene is None:
            task["width"] = a.width
        if a.height and a.scene is None:
            task["height"] = a.height
    else:
        inputs = {k: v for k, v in (("image", a.image), ("first_frame", a.first_frame), ("last_frame", a.last_frame)) if v}
        task = {"model": a.model, "mode": a.mode, "prompt": a.prompt or "", "inputs": inputs, "width": a.width,
                "height": a.height, "seconds": a.seconds, **extra}
        if a.style:
            task["prompt"] = (task["prompt"] + ". " + a.style) if task["prompt"] else a.style
    try:
        rec = run(task, a.out or host.output_dir(), allow_upload=a.allow_upload, max_cost_usd=a.max_cost, force=a.force)
    except GateError as e:
        d = e.to_dict()
        print(f"[rtvp] 未执行（{d['code']}）：{d['message']}")
        if d.get("files"):
            print("[rtvp] 将要上传的文件：\n  " + "\n  ".join(d["files"]))
        sys.exit(2)
    for w in rec.get("license_warnings") or []:
        print(f"[rtvp] 注意：{w}")
    print(f"[rtvp] {'缓存命中' if rec.get('cached') else '完成'}：{rec['out_dir']}")
    for o in rec.get("outputs") or []:
        print(f"         {o['file']}  ({o['kind']}" + (f", {o.get('frames')} 帧" if o.get("frames") else "") + ")")


def _cmd_comfy_export(a):
    """M5: project / scene / workflow -> ComfyUI workflow (optionally with the local generation pipeline)."""
    from . import comfy_export as cx
    from .render_request import load_scene
    scene, src = load_scene(a.scene, a.node)
    host = StandaloneHost(data_root=a.data_dir)
    name = a.name or src.get("name") or os.path.splitext(os.path.basename(a.scene))[0].replace(".rtvp", "")
    gen_kw = {k: getattr(a, k) for k in ("prompt", "style", "strength", "seconds", "width", "height", "seed", "variant")
              if getattr(a, k) is not None}
    if a.no_audio:
        gen_kw["audio"] = False
    if a.quality:  # beauty-pass settings for the exported Shots out camera: preset name or JSON object
        gen_kw["quality"] = json.loads(a.quality) if a.quality.strip().startswith("{") else a.quality.strip()
    try:
        res = cx.export_to_files(scene, a.out or os.path.join(host.output_dir(), "rtvp_comfy"), name=name, shot=a.shot,
                                 gen=a.gen, passes=[p for p in a.passes.split(",") if p], send=a.send,
                                 comfy_url=a.comfy_url, **gen_kw)
    except cx.ExportError as e:
        print(f"[rtvp] 导出失败：{e}")
        sys.exit(2)
    print(f"[rtvp] 已导出 ComfyUI 工作流：{res['file']}（{res['nodes']} 个节点，镜头 {res['shot']}，{res['frames']} 帧，"
          f"生成：{res['gen']}；节点定义来自 {res['node_definitions']}）")
    if res.get("sent"):
        print(f"[rtvp] 已放进 ComfyUI 的工作流列表：{res['sent']['path']}（在 ComfyUI 左侧“工作流”里打开）")
    elif res.get("send_error"):
        print(f"[rtvp] 未能放进 ComfyUI：{res['send_error']}")


def _cmd_stitch(a):
    """0.8.2: the newest generated video (or render preview) of every camera of a project's edit -> film.mp4."""
    from . import batch
    host = StandaloneHost(data_root=a.data_dir)
    try:
        r = batch.stitch_latest(host.output_dir(), a.project, a.source)
    except (ValueError, RuntimeError) as e:
        print(f"[rtvp] 不能拼接：{e}")
        sys.exit(2)
    print(f"[rtvp] 成片：{r['file']}（{len(r['clips'])} 个镜头，{r.get('duration') or 0:.1f} 秒）")
    if r["missing"]:
        print(f"[rtvp] 这些镜头还没有{'生成视频' if a.source == 'gen' else '出片'}，已跳过：{', '.join(r['missing'])}")


def _cmd_comfy(a):
    """0.8.2: start the user's ComfyUI (engine for local models) or show its state (rt_vp/comfy_launcher.py)."""
    from . import comfy_launcher as cl
    host = StandaloneHost(data_root=a.data_dir)
    if a.action == "start":
        r = cl.launch(host.comfy_dir)
        if r.get("status") != "ok":
            print(f"[rtvp] 不能启动 ComfyUI：{r.get('message')}")
            sys.exit(2)
        if r.get("state") == "running" and not r.get("launched_here"):
            print(f"[rtvp] ComfyUI 已在运行：{r['url']}")
            return
        print(f"[rtvp] 正在启动 ComfyUI：{r.get('command')}\n[rtvp] 日志：{r.get('log')}")
        t0 = time.time()
        while time.time() - t0 < a.wait:
            if cl.reachable(timeout=2):
                print(f"[rtvp] ComfyUI 已就绪：{cl.engine_url()}（{time.time() - t0:.0f} 秒）。它在后台继续运行，停止请在它的界面或用 kill。")
                return
            if r.get("pid") and not os.path.exists(f"/proc/{r['pid']}"):
                print("[rtvp] ComfyUI 进程已退出，见日志：" + str(r.get("log")))
                sys.exit(1)
            time.sleep(2)
        print(f"[rtvp] {a.wait:.0f} 秒内还没就绪，它仍在后台启动，日志：{r.get('log')}")
    else:
        st = cl.status(host.comfy_dir)
        print(json.dumps({k: st.get(k) for k in ("state", "url", "can_launch", "launch_with")}, ensure_ascii=False))


def _import_threejs_cli(a):
    """0.8.3: Three.js scene JSON -> a new project, built by the running studio's editor (it is the only place that
    builds a stage). The open project is saved first, then a new one is created, imported into and saved."""
    import urllib.request
    base = (getattr(a, "studio_url", None) or os.environ.get("RT_VP_STANDALONE_URL") or "http://127.0.0.1:8199").rstrip("/")

    def call(path, body=None, timeout=30.0):
        req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode("utf-8"),
                                     headers={"Content-Type": "application/json"}, method="GET" if body is None else "POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                return json.loads(e.read() or b"{}")
            except Exception:
                return {"status": "error", "message": f"HTTP {e.code}"}

    import urllib.error
    try:
        call("/rt_3d_vp/standalone/project", timeout=3.0)
    except Exception:
        print(f"[rtvp] Three.js 场景要由工作室里的编辑器导入，但 {base} 没有运行的工作室。\n"
              "       先运行 `rtvp studio --headless`（无界面）或 `rtvp studio`，再执行这条命令。", file=sys.stderr)
        sys.exit(1)
    name = a.name or os.path.basename(os.path.normpath(a.source)).split(".")[0]
    call("/rt_3d_vp/standalone/project/save", {})
    call("/rt_3d_vp/standalone/project/new", {"name": name})
    time.sleep(2.0)  # the editor switches to the empty project
    res = call("/rt_3d_vp/import/threejs", {"path": os.path.abspath(a.source), "name": name, "mode": "replace",
                                             "legacy_lights": bool(getattr(a, "legacy_lights", False)),
                                             "lighting": getattr(a, "lighting", None), "timeout": 300},
               timeout=330.0)
    if res.get("status") != "ok":
        print(f"[rtvp] 导入失败：{res.get('message')}", file=sys.stderr)
        for f in (res.get("applied") or {}).get("failed") or []:
            print(f"       {f}", file=sys.stderr)
        sys.exit(1)
    # let the editor sync the new scene (and, for a physical-lights / pinned-build project, restart with it) first
    time.sleep(8.0 if (res.get("summary") or {}).get("lighting") == "physical" else 3.0)
    saved = call("/rt_3d_vp/standalone/project/save", {"name": name})
    sm = res.get("summary") or {}
    print(f"[rtvp] 已导入 Three.js 场景为项目：{saved.get('path')}（{sm.get('models', 0)} 个物体、{sm.get('lights', 0)} 盏灯、"
          f"{sm.get('cameras', 0)} 台相机；模型文件在 input/{res.get('folder')}）")
    for w in res.get("warnings") or []:
        print(f"[rtvp] 提示：{w}")


def _cmd_import(a):
    """M5: ComfyUI workflow (3D Stage node) / scene JSON -> .rtvp.json project. 0.8.3: Three.js scene JSON too."""
    from .threejs_import import is_threejs_json
    try:
        with open(a.source, encoding="utf-8") as f:
            peek = json.load(f)
    except Exception:
        peek = None
    if is_threejs_json(peek):
        return _import_threejs_cli(a)
    from .project import ProjectStore
    host = StandaloneHost(data_root=a.data_dir)
    store = ProjectStore(host.projects_dir(), plugin_version=_plugin_version())
    store.open(a.source, a.node)
    if a.name:
        store.name = a.name
    path = store.save()
    snap = store.snapshot()
    print(f"[rtvp] 已导入为项目：{path}（{len((snap['scene'] or {}).get('objects') or [])} 个物体）")


def _cmd_budget(a):
    """Spend ledger and account limits for paid generation (only the user sets limits; agents can only read them)."""
    from .gen import budget
    host = StandaloneHost(data_root=a.data_dir)
    root = a.out or host.output_dir()
    if a.daily is not None or a.monthly is not None:
        budget.set_limits(root, daily=a.daily, monthly=a.monthly)
    st = budget.status(root, recent=a.recent)
    if a.json:
        print(json.dumps(st, ensure_ascii=False, indent=1))
        return
    lim, sp, rem = st["limits"], st["spent"], st["remaining"]
    fmt = lambda v: f"${v:.2f}" if v else "不限"
    print(f"[rtvp] 今日（{sp['day']}）已用 ${sp['today_usd']:.3f}，上限 {fmt(lim['daily_usd'])}"
          + (f"，剩余 ${rem['today_usd']:.3f}" if rem["today_usd"] is not None else ""))
    print(f"[rtvp] 本月（{sp['month']}）已用 ${sp['month_usd']:.3f}，上限 {fmt(lim['monthly_usd'])}"
          + (f"，剩余 ${rem['month_usd']:.3f}" if rem["month_usd"] is not None else ""))
    for k in ("daily_usd", "monthly_usd"):
        if lim.get(k + "_source") == "env":
            print(f"[rtvp] 注意：{k} 来自环境变量（RTVP_BUDGET_{'DAILY' if k == 'daily_usd' else 'MONTHLY'}_USD），优先于 budget.json")
    if st["recent"]:
        print("[rtvp] 最近的付费请求（金额为标价预估，除非服务方返回了实际费用）：")
        for e in st["recent"]:
            amt = e["charged_usd"] if e["charged_usd"] is not None else e["estimate_usd"]
            state = "进行中" if e["in_flight"] else e["status"]
            print(f"         {e['time']}  {e['model']:28s} ${amt:.3f}  {state}  {json.dumps(e.get('provider_ids') or {}, ensure_ascii=False)}")
    print(f"[rtvp] 台账：{st['ledger']}")


def _safe(s):
    import re
    return re.sub(r"[^\w.-]+", "_", str(s or "shot"), flags=re.UNICODE).strip("_") or "shot"


def _cmd_doctor(a):
    from . import doctor
    rep = doctor.run(data_root=a.data_dir or detect_data_root(), render=a.render, models=not a.no_models)
    print(json.dumps(rep, ensure_ascii=False, indent=1) if a.json else doctor.format_text(rep))
    sys.exit(1 if rep["status"] == "fail" else 0)


def _cmd_samples(a):
    from . import samples
    if not a.key:
        ls = samples.list_samples()
        if a.json:
            print(json.dumps(ls, ensure_ascii=False, indent=1))
            return
        for s in ls:
            print(f"{s['key']:<14} {s['title']}  （{len(s['cameras'])} 个镜头，{s['frames']} 帧）\n{'':<15}{s['description']}")
        print("\n复制一个成为新项目：rtvp samples <名字>，然后 rtvp serve <项目文件>")
        return
    host = StandaloneHost(data_root=a.data_dir)
    try:
        path = samples.copy(a.key, host.projects_dir(), name=a.name, plugin_version=_plugin_version())
    except KeyError as e:
        sys.exit(f"[rtvp] {str(e).strip(chr(39))}; rtvp samples lists them")
    if a.json:
        print(json.dumps({"status": "ok", "path": path}, ensure_ascii=False))
        return
    smp = samples.read(a.key).get("sample") or {}
    print(f"[rtvp] 新项目：{path}")
    for i, step in enumerate(smp.get("walkthrough") or [], 1):
        print(f"  {i}. {step}")
    print(f"打开：rtvp serve \"{path}\" --open")


def main(argv=None):
    ap = argparse.ArgumentParser(prog="rtvp", description="RT 3D VP Studio standalone (no ComfyUI process)")
    ap.add_argument("--three", help="three.js build for headless renders: r187 (default) | r188 (opt-in) | r186 "
                                    "(fallback, docs/THREEJS_UPGRADE.md); for the studio page add ?three=r186 to its URL")
    ap.add_argument("--data-dir", help="folder with input/ output/ (default: the ComfyUI root if the plugin lives in "
                                       "ComfyUI/custom_nodes, else RTVP_COMFY_ROOT / the ComfyUI of `rtvp setup`, else ~/rtvp_data; env RT_VP_DATA_DIR)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("shots", help="list the Shot Edit shots of a scene / workflow")
    s.add_argument("scene")
    s.add_argument("--node")
    r = sub.add_parser("render", help="render one shot to PNG sequences + MP4 + cameras + shot spec")
    r.add_argument("scene", help=".rtvp.json project, scene JSON ($rtpack or plain) or a ComfyUI workflow JSON")
    r.add_argument("--node", help="3D Stage node id when the workflow has several")
    r.add_argument("--shot", help="camera name of the Shot Edit shot (default: first)")
    r.add_argument("--passes", help="comma list of shader,color,depth,normal,mask,pose (default: all)")
    r.add_argument("--width", type=int, help="output width (default: scene meta width)")
    r.add_argument("--height", type=int)
    r.add_argument("--out", help="output folder (default: a take in the shot folder <data>/output/rtvp/<project>/<camera>/"
                                 "standalone/<time>_<quality>/, see compare.html there)")
    r.add_argument("--no-video", action="store_true")
    r.add_argument("--frames", help="0.8.7: only these frames, e.g. 0,50,100 or first,mid,last (stills, no MP4)")
    r.add_argument("--all", action="store_true", help="batch: the whole edit (All Cameras, with edit.json / edit.edl cut "
                                                      "list) and then every camera on its own, each into its shot folder")
    r.add_argument("--editor-view", action="store_true",
                   help="render the raw editor scene (keeps hidden layers) instead of the "
                        "Shots out view ComfyUI renders")
    r.add_argument("--timeout", type=float, default=None,
                   help="hard cap in seconds (default: RT_VP_HEADLESS_TIMEOUT or 6 h; a stuck page is detected by heartbeat)")
    g = r.add_argument_group("beauty-pass quality (shader pass only; data passes stay exact)")
    g.add_argument("--quality", default="draft", help="draft (= ComfyUI Shots out) | high (3x SSAA) | cinema (2x SSAA + motion blur) | "
                                                    "film (cinema + linear workflow + AgX) | pathtrace (256 spp path tracing + AgX)")
    g.add_argument("--ssaa", type=int, help="supersampling factor 1-4")
    g.add_argument("--motion-blur", type=int, nargs="?", const=8, help="motion blur with N sub-frame samples (default 8)")
    g.add_argument("--shutter", type=float, help="shutter as a fraction of a frame (0.5 = 180 degrees)")
    g.add_argument("--dof", action="store_true", help="depth of field (focus: camera target or its focus distance)")
    g.add_argument("--fstop", type=float, help="aperture f-number for --dof (default 2.8)")
    g.add_argument("--focus", help="focus distance in metres, or auto")
    g.add_argument("--dof-samples", type=int, help="lens samples (default 16)")
    g.add_argument("--sky", type=float, nargs="?", const=0.6, help="procedural sky image-based light, intensity (default 0.6)")
    g.add_argument("--no-rolloff", action="store_true", help="hard-clip highlights instead of the soft roll-off")
    g.add_argument("--color", choices=["neutral", "agx", "aces"],
                   help="U5a cinema colour: linear workflow + tone map (neutral = Khronos PBR Neutral, closest to the editor, "
                        "agx = filmic, aces = ACES filmic) + sRGB output")
    g.add_argument("--exposure", help="exposure for --color: EV number, or auto (default: metered once per shot)")
    g.add_argument("--ao", action="store_true", help="0.8.5: N8AO ambient occlusion on the shader pass")
    g.add_argument("--soft-shadows", dest="soft_shadows", type=float, nargs="?", const=0.3,
                   help="0.8.5: accumulated soft shadows, softness 0-1 (default 0.3; 16 samples)")
    g.add_argument("--smaa", action="store_true", help="0.8.5: SMAA anti-aliasing on the final image")
    g.add_argument("--lut", help="0.8.5 film / look LUT: portra400 portra160 velvia50 velvia100 kodachrome25 kodachrome64 "
                                 "vision3_250d vision3_500t kodak2383 kodak2393 fuji3513 fuji3510 cinestill800t teal_orange "
                                 "dark_moody warm_vintage bleach_bypass pastel_film black_white (Log ones replace the tone map); "
                                 "0.8.7: file:<path under input/3d_assets> for your own .cube / .3dl (sRGB in and out)")
    g.add_argument("--pathtrace", type=int, nargs="?", const=256,
                   help="U5b: path-trace the beauty pass with N samples per frame (default 256); implies --color")
    g.add_argument("--bounces", type=int, help="path tracing bounces (default 6)")
    g.add_argument("--no-denoise", action="store_true", help="path tracing without the edge-aware denoise pass")
    m = sub.add_parser("models", help="generation models: tier, modes, license, availability")
    m.add_argument("--no-check", action="store_true", help="skip availability checks (API keys, ComfyUI nodes/files)")
    m.add_argument("--json", action="store_true")
    gp = sub.add_parser("generate", help="generate an image / video from a shot (mock | local ComfyUI | hosted)",
                        description="Inputs: a scene/workflow/project (rendered first), --from-render <render folder>, "
                                    "or plain --image/--first-frame/--last-frame files. See docs/GENERATION.md.")
    gp.add_argument("scene", nargs="?", help=".rtvp.json project, scene or workflow JSON to render first")
    gp.add_argument("--model", required=True, help="e.g. mock:passthrough, comfyui:krea2-turbo, comfyui:minimax-h3-flf2v, "
                                                    "agnes:agnes-image-2.1-flash, fal:ltx-2.3 (rtvp.py models)")
    gp.add_argument("--mode", choices=["t2i", "i2i", "t2v", "i2v", "flf2v"])
    gp.add_argument("--prompt", help="content prompt (default: the measured shot description)")
    gp.add_argument("--style", help="appended to the prompt")
    gp.add_argument("--negative")
    gp.add_argument("--from-render", help="existing render folder (rtvp.py render / rt_render_shot)")
    gp.add_argument("--node")
    gp.add_argument("--shot")
    gp.add_argument("--passes", default="shader,depth", help="passes to render (default shader,depth)")
    gp.add_argument("--quality", default="draft")
    gp.add_argument("--frame", type=int, default=0, help="render frame used for i2i (default 0)")
    gp.add_argument("--image")
    gp.add_argument("--first-frame")
    gp.add_argument("--last-frame")
    gp.add_argument("--width", type=int)
    gp.add_argument("--height", type=int)
    gp.add_argument("--seconds", type=float)
    gp.add_argument("--fps", type=int)
    gp.add_argument("--seed", type=int)
    gp.add_argument("--strength", type=float, help="i2i denoise 0-1 (default 0.4)")
    gp.add_argument("--steps", type=int)
    gp.add_argument("--variant", choices=["auto", "core", "quantfunc"], help="MiniMax H3 engine variant")
    gp.add_argument("--comfy-url", help="ComfyUI engine (default RTVP_COMFY_ENGINE_URL or http://127.0.0.1:8188)")
    gp.add_argument("--allow-upload", action="store_true", help="consent: send local images to a hosted model")
    gp.add_argument("--max-cost", type=float, help="budget in USD for paid models (list-price estimate must fit)")
    gp.add_argument("--force", action="store_true", help="ignore the cache")
    gp.add_argument("--out", help="output root (default <data>/output; results go to rtvp_gen/ under it)")
    sti = sub.add_parser("stitch", help="newest generated video (or render preview) of every camera of a project's edit "
                                        "-> one film.mp4 in output/rtvp/<project>/_edit/")
    sti.add_argument("project", help="project name (the folder under output/rtvp/)")
    sti.add_argument("--source", default="gen", choices=["gen", "standalone", "comfy"],
                     help="gen: newest generated video per shot (default); standalone / comfy: newest render preview")
    ce = sub.add_parser("comfy", help="start your ComfyUI (engine for local models) or show its state")
    ce.add_argument("action", choices=["start", "status"])
    ce.add_argument("--wait", type=float, default=180.0, help="seconds to wait for ComfyUI to answer (start)")
    cx = sub.add_parser("comfy-export", help="project / scene / workflow -> ComfyUI workflow (render + optional local generation)")
    cx.add_argument("scene", help=".rtvp.json project, scene or workflow JSON")
    cx.add_argument("--node")
    cx.add_argument("--shot")
    cx.add_argument("--gen", default="none", choices=["none", "i2i", "flf2v", "h3"],
                    help="none: 3D Stage + Shots out + Save; i2i: + Krea2 img2img of the first frame; flf2v: Krea2 on first+last "
                         "frame + MiniMax H3 video; h3: render frames straight into MiniMax H3")
    cx.add_argument("--passes", default="shader", help="passes for --gen none (comma list)")
    cx.add_argument("--prompt")
    cx.add_argument("--style")
    cx.add_argument("--strength", type=float)
    cx.add_argument("--seconds", type=float)
    cx.add_argument("--width", type=int)
    cx.add_argument("--height", type=int)
    cx.add_argument("--seed", type=int)
    cx.add_argument("--variant", choices=["auto", "core", "quantfunc"])
    cx.add_argument("--no-audio", action="store_true")
    cx.add_argument("--quality", help="Shots out beauty-pass settings of the camera: draft|high|cinema|film|pathtrace or a JSON "
                                      "quality object (same as `render --quality`)")
    cx.add_argument("--name", help="workflow name (default: project / file name)")
    cx.add_argument("--out", help="folder for the .json (default <data>/output/rtvp_comfy)")
    cx.add_argument("--send", action="store_true", help="also save it into ComfyUI's workflow library (userdata API)")
    cx.add_argument("--comfy-url", help="ComfyUI for node definitions / --send (default RTVP_COMFY_ENGINE_URL or :8188)")
    im = sub.add_parser("import", help="ComfyUI workflow (3D Stage), scene JSON or Three.js scene JSON -> saved .rtvp.json project")
    im.add_argument("source")
    im.add_argument("--legacy-lights", action="store_true", help="Three.js scene made with three.js < r155 (legacy light units)")
    im.add_argument("--studio-url", help="running studio for Three.js imports (default RT_VP_STANDALONE_URL or :8199)")
    im.add_argument("--lighting", choices=["physical", "legacy"], help="Three.js imports: physical (default, as three.js lit it) or legacy")
    im.add_argument("--node", help="3D Stage node id when the workflow has several")
    im.add_argument("--name", help="project name (default: file name)")
    b = sub.add_parser("budget", help="paid generation: spend today / this month, limits, recent requests")
    b.add_argument("--daily", type=float, help="set the daily limit in USD (0 = no limit)")
    b.add_argument("--monthly", type=float, help="set the monthly limit in USD (0 = no limit)")
    b.add_argument("--recent", type=int, default=10)
    b.add_argument("--out", help="output root the ledger lives under (default <data>/output)")
    b.add_argument("--json", action="store_true")
    dr = sub.add_parser("doctor", help="check this machine: Python deps, three.js files, Chrome / GPU, ffmpeg, keys, ComfyUI, MCP")
    dr.add_argument("--render", action="store_true", help="also render 2 frames headless (GPU or software, WebGL renderer)")
    dr.add_argument("--no-models", action="store_true", help="skip the generation model availability check")
    dr.add_argument("--json", action="store_true")
    sm = sub.add_parser("samples", help="list the sample projects, or copy one into the projects folder")
    sm.add_argument("key", nargs="?", help="sample to copy (rtvp samples lists them)")
    sm.add_argument("--name", help="project name for the copy (default: the sample key; never overwrites)")
    sm.add_argument("--json", action="store_true")
    mo = sub.add_parser("monitor", help="open the RT Monitor (results + your feedback to the agent) in its own small window")
    mo.add_argument("--port", type=int, default=8199)
    mo.add_argument("--url", help="studio or ComfyUI address (default http://127.0.0.1:<port>); e.g. http://127.0.0.1:8188")
    mo.add_argument("--tab", action="store_true", help="open as a normal browser tab instead of an app window")
    mo.add_argument("--width", type=int, default=1100)
    mo.add_argument("--height", type=int, default=820)
    so = sub.add_parser("studio", help="one click: open the running studio, or start it with the most recent project and open the page")
    so.add_argument("project", nargs="?", help="project to open instead of the most recent one")
    so.add_argument("--port", type=int, default=8199)
    so.add_argument("--no-browser", action="store_true")
    so.add_argument("--headless", action="store_true", help="start without opening a page (hidden editor for the agent)")
    so.add_argument("--make-shortcut", action="store_true", help="Linux: add a desktop / app-menu launcher for `rtvp studio`")
    v = sub.add_parser("serve", help="standalone studio: editor page, live agent channel, project files")
    v.add_argument("source", nargs="?", help="project (.rtvp.json) to open, or a workflow / scene JSON to import")
    v.add_argument("--node", help="3D Stage node id when importing a workflow with several")
    v.add_argument("--save-import", action="store_true", help="save an imported workflow/scene as a project right away")
    v.add_argument("--bind", default="127.0.0.1")
    v.add_argument("--port", type=int, default=8199)
    v.add_argument("--open", action="store_true", help="open the studio in the default browser")
    v.add_argument("--headless", action="store_true", help="no UI needed: a hidden editor answers the agent while no studio "
                                                           "page is open (open one any time; it takes over)")
    a = ap.parse_args(argv)
    if sys.platform.startswith("win"):  # 0.8.2: Chinese output on a non-UTF-8 Windows console must not crash
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.reconfigure(errors="replace")
            except Exception:
                pass
    # 0.8.2: API keys from ~/.config/rtvp/keys.env (rt_vp/keys.py) — no need to `source` it in this terminal first
    from . import keys as _keys
    _krep = _keys.load_keys_file()
    if a.cmd in ("serve", "models", "generate") and (_krep["loaded"] or _krep["kept"] or "refused" in str(_krep["error"])):
        print(f"[rtvp] {_keys.describe(_krep)}", file=sys.stderr)
    if getattr(a, "three", None):
        os.environ["RT_VP_THREE"] = a.three  # headless renders (rt_vp/headless.py) pick it up
    {"shots": _cmd_shots, "render": _cmd_render, "serve": _cmd_serve, "models": _cmd_models,
     "generate": _cmd_generate, "budget": _cmd_budget, "comfy-export": _cmd_comfy_export, "import": _cmd_import,
     "comfy": _cmd_comfy, "stitch": _cmd_stitch, "doctor": _cmd_doctor, "samples": _cmd_samples, "studio": _cmd_studio,
     "monitor": _cmd_monitor}[a.cmd](a)
