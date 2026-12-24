"""RT 3D VP Studio — host-agnostic HTTP API (M1).

The same route table is mounted by two hosts:
    * ComfyUI   — `__init__.py` with `ComfyHost` (pushes events over ComfyUI's websocket)
    * standalone — `rt_vp/standalone.py` with its own host (no ComfyUI process)

A host supplies only four things: how to push an event to connected editors, where input/output files live,
how to resolve an asset name to a path, and the `web/` folder. Everything else (handlers, live-bridge state)
lives here once. Handlers were moved verbatim from `__init__.py` (v0.7.6); only the ComfyUI
calls were replaced by host calls.
"""
import base64
import json
import os
import re
import threading
import time
import uuid

# request_id -> {blob index: bytes} of a shot render uploaded in parts (render_transport.js)
_UPLOAD_PARTS = {}

NO_CACHE_HEADERS = {"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"}
VENDOR_CACHE_HEADERS = {"Cache-Control": "public, max-age=31536000, immutable"}
_VENDOR_CHECKS = {}  # build -> future of its check, once per run


def ensure_optional_vendor(plugin_dir, name):
    """0.9.2: an opt-in front-end build (three r188, asked for by a project's render_profile.three) is verified and
    fetched when a page first asks for it. The startup checks skip these builds, so on a machine that never ran
    download_vendor.py (or ran it before the build's pin moved) files were missing: a scene module importing one of
    them failed with "Failed to fetch dynamically imported module". -> True when the build is complete."""
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("rtvp_download_vendor", os.path.join(plugin_dir, "download_vendor.py"))
        dv = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(dv)
        if not dv.THREE_MODULE_SETS.get(name, {}).get("optional"):
            return True
        ok, _, _ = dv.ensure_set(name, log=lambda m: None if m.startswith("[✓]") and "restored" not in m
                                 else print(f"[RT 3D VP Studio] front-end libraries {m}", flush=True))
        if not ok:
            print(f"[RT 3D VP Studio] {name} is incomplete: projects that use it will not load their scene modules. "
                  f"Run `python download_vendor.py` in {plugin_dir} (needs registry.npmjs.org, or a mirror in RTVP_NPM_REGISTRY)", flush=True)
        return ok
    except Exception as e:
        print(f"[RT 3D VP Studio] front-end library check failed ({name}): {e}", flush=True)
        return False


BUNDLED_SCENES = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scenes")  # 0.8.8 built-in scene modules
STATIC_PREFIXES = ("/extensions/RT_3D_VP_Studio", "/extensions/rt_3d_vp_studio")


# ============================================================================ hosts
def project_asset_dirs():
    """0.9.0: under ComfyUI, files of the studio's current project folder: its input/ (reference material) and the
    shared <plugin>/3d_assets (models, library downloads, LUTs) its input/3d_assets links to. Also the input/ of the
    data folder the running studio uses (project_dir.remember_data_root), when it is not ComfyUI's own."""
    from .project_dir import last, studio_data_root, SHARED_ASSETS
    p, d = last(), studio_data_root()
    dirs = ([os.path.join(p, "input")] if p else []) + ([os.path.join(d, "input")] if d else []) + [SHARED_ASSETS]
    return list(dict.fromkeys(dirs))


class Host:
    """What a server process must provide to the shared API."""
    name = "abstract"
    use_review_previews = False  # file agent previews under the RT Monitor workflow folders (ComfyUI)

    def __init__(self, web_path):
        self.web_path = os.path.abspath(web_path)

    def can_push(self):
        return False

    def push(self, event, payload):
        raise RuntimeError(f"{self.name} host cannot push events")

    def input_dir(self):
        raise NotImplementedError

    def output_dir(self):
        raise NotImplementedError

    def resolve_asset(self, name):
        from .stage import SceneAssetImporter
        return SceneAssetImporter.resolve_filepath(name)

    def asset_roots(self):
        """0.8.7: the folders /rt_3d_vp/serve_3d and serve_audio may send files from (input, output, temp, models, the
        plugin's own assets). The resolver also accepts absolute and ../ paths: without this any readable file left."""
        roots = [self.input_dir(), self.output_dir(), os.path.dirname(self.web_path)] + project_asset_dirs()
        try:
            import folder_paths
            return roots + [folder_paths.get_temp_directory(), folder_paths.models_dir]
        except Exception:
            return roots + [os.path.join(os.getcwd(), "temp"), os.path.join(os.getcwd(), "models")]

    def projects_dir(self):
        """Project files (.rtvp.json) shared by both hosts: the studio's current project folder (0.9.0), else
        <user dir>/rtvp_projects."""
        from .project_link import current_projects_dir
        return current_projects_dir() or os.path.join(os.getcwd(), "user", "rtvp_projects")

    @property
    def plugin_version(self):
        try:
            from .. import __version__
            return __version__
        except Exception:
            return None

    def no_editor_message(self):
        return "No RT 3D VP Studio editor is connected."

    def no_channel_message(self):
        return f"{self.name}: no editor channel available"

    def timeout_message(self):
        return "Timed out waiting for the editor to respond. " + self.no_editor_message()


def path_under(path, roots):
    """`path` lies inside one of `roots` (lexically: a symlink the user put into input/ still counts as inside)."""
    from .platform_util import path_in
    ap = os.path.abspath(path)
    return any(path_in(ap, os.path.abspath(r)) for r in roots if r)


class ComfyHost(Host):
    """ComfyUI PromptServer host — behaviour identical to v0.7.6."""
    name = "comfyui"
    use_review_previews = True

    def _inst(self):
        import server
        return server.PromptServer.instance

    def can_push(self):
        return self._inst() is not None

    def push(self, event, payload):
        self._inst().send_sync(event, payload)

    def input_dir(self):
        try:
            import folder_paths
            return folder_paths.get_input_directory()
        except Exception:
            return os.path.join(os.getcwd(), "input")

    def output_dir(self):
        try:  # honours --output-directory (same folder as before with the default layout)
            import folder_paths
            return folder_paths.get_output_directory()
        except Exception:
            return os.path.join(os.getcwd(), "output")

    def no_editor_message(self):
        return ("No active RT 3D VP Studio viewport reported yet. Make sure ComfyUI is open in your browser "
                "with a 🏛️3D Stage or 🛠️stage_edit node.")

    def no_channel_message(self):
        return "ComfyUI PromptServer not initialized"

    def timeout_message(self):
        return ("Timed out waiting for ComfyUI browser tab response. Make sure ComfyUI is open in your browser "
                "with RT 3D VP Studio loaded.")


# ============================================================================ shared live-bridge state
_LIVE_BRIDGE_LOCK = threading.Lock()
_LIVE_BRIDGE_STATE = {
    "active_node_id": None,
    "updated_at": 0.0,
    "nodes": {},
    "shots_out_nodes": {},
}
_LIVE_BRIDGE_PENDING_EVENTS = {}
_LIVE_BRIDGE_PENDING_RESULTS = {}


def _cam_summary(c, with_tracks=False):
    cid = c.get("id")
    out = {
        "id": cid,
        "name": c.get("name") or cid,
        "pos": c.get("pos", [0, 1.25, 3.8]),
        "rot": c.get("rot", [-5.2, 0, 0]),
        "fov": c.get("userFov") or c.get("fov") or 50,
        "focalLengthMm": c.get("focalLengthMm") or 35,
        "far": c.get("userFar") or c.get("far") or 100,
        "color": c.get("color", "#ffd166"),
        "pathCurveId": c.get("pathCurveId"),
        "aimMode": c.get("aimMode", "free"),
        "targetObjectId": c.get("targetObjectId"),
        "targetObjectName": c.get("targetObjectName"),
    }
    if with_tracks:
        kf = c.get("keyframes")
        out["keyframeTracks"] = list(kf.keys()) if isinstance(kf, dict) else []
    return out


def summarize_scene_dict_for_agent(scene_dict, node_id=None, node_type=None, role=None):
    if not isinstance(scene_dict, dict):
        scene_dict = {}
    meta = scene_dict.get("meta") or {}
    objs_raw = scene_dict.get("objects") if isinstance(scene_dict.get("objects"), list) else []
    cams_raw = scene_dict.get("cameras") if isinstance(scene_dict.get("cameras"), list) else []
    shots_raw = scene_dict.get("camera_shots") if isinstance(scene_dict.get("camera_shots"), list) else []
    curves_raw = scene_dict.get("path_curves") if isinstance(scene_dict.get("path_curves"), list) else []
    layers_raw = scene_dict.get("scene_layers") if isinstance(scene_dict.get("scene_layers"), list) else []

    objects_summary = []
    cameras_summary = []
    seen_cam_ids = set()

    for o in objs_raw:
        if not isinstance(o, dict):
            continue
        otype = o.get("type", "mesh")
        oid = o.get("id")
        if otype in ("camera", "camera_ref"):
            if oid and oid not in seen_cam_ids:
                seen_cam_ids.add(oid)
                cameras_summary.append(_cam_summary(o, with_tracks=True))
            continue
        kfs = o.get("keyframes") if isinstance(o.get("keyframes"), dict) else {}
        kf_counts = {k: len(v) for k, v in kfs.items() if isinstance(v, list) and len(v) > 0}
        item = {
            "id": oid,
            "name": o.get("name") or oid,
            "type": otype,
            "pos": o.get("pos", [0, 0, 0]),
            "rot": o.get("rot", [0, 0, 0]),
            "scale": o.get("scale", [1, 1, 1]),
            "color": o.get("color"),
            "overrideHierarchyColor": bool(o.get("overrideHierarchyColor", False)),
            "pathCurveId": o.get("pathCurveId"),
            "keyframeCounts": kf_counts,
        }
        if otype == "light":
            item["lightType"] = o.get("lightType", "point")
            item["intensity"] = o.get("intensity", 2.0)
            item["enabled"] = o.get("enabled", True)
        if o.get("blockoutType"):
            item["blockoutType"] = o.get("blockoutType")
        if o.get("modelFile") or o.get("fileName"):
            item["modelFile"] = o.get("modelFile") or o.get("fileName")
        objects_summary.append(item)

    for c in cams_raw:
        if not isinstance(c, dict):
            continue
        cid = c.get("id")
        if cid and cid not in seen_cam_ids:
            seen_cam_ids.add(cid)
            cameras_summary.append(_cam_summary(c))

    curves_summary = []
    for pc in curves_raw:
        if not isinstance(pc, dict):
            continue
        cps = pc.get("controlPoints") if isinstance(pc.get("controlPoints"), list) else []
        curves_summary.append({
            "curveId": pc.get("curveId"),
            "name": pc.get("name") or pc.get("curveId"),
            "color": pc.get("color", "#f97316"),
            "closed": bool(pc.get("closed", False)),
            "targetCameraId": pc.get("targetCameraId"),
            "targetObjectId": pc.get("targetObjectId"),
            "controlPoints": [
                (cp.get("pos") or cp.get("localPos")) if isinstance(cp, dict) else cp
                for cp in cps
            ],
        })

    shots_summary = []
    for s in shots_raw:
        if not isinstance(s, dict):
            continue
        shots_summary.append({
            "id": s.get("id"),
            "rowId": s.get("rowId") or s.get("id"),
            "name": s.get("name"),
            "enabled": s.get("enabled", True),
            "cameraId": s.get("cameraId"),
            "cameraName": s.get("cameraName"),
            "start": s.get("start", 0),
            "end": s.get("end", meta.get("total_frames", 120)),
            "isFromStageIn": bool(s.get("isFromStageIn", False)),
            "isImportedCameraShot": bool(s.get("isImportedCameraShot", False)),
            "importMode": s.get("importMode"),
            "scaleConfig": s.get("scaleConfig"),
            "compiledCameraPrompt": s.get("compiledCameraPrompt"),
        })

    return {
        "node_id": str(node_id) if node_id is not None else None,
        "node_type": node_type,
        "role": role or scene_dict.get("workspace_role_mode") or "stage",
        "meta": {
            "start_frame": meta.get("start_frame", meta.get("start", 0)),
            "total_frames": meta.get("total_frames", meta.get("end", 120)),
            "fps": meta.get("fps", 24),
            "width": meta.get("width", 1280),
            "height": meta.get("height", 720),
            "current_frame": scene_dict.get("current_frame", 0),
            "active_camera_id": scene_dict.get("active_camera_id"),
            "studio_lighting_enabled": bool(scene_dict.get("studio_lighting_enabled", False)),
            "studio_lighting_intensity": scene_dict.get("studio_lighting_intensity", 0.5),
            "viewport_layout": scene_dict.get("viewport_layout", "single"),
            "pane_views": scene_dict.get("pane_views", ["orbit", "director", "left", "right"]),
            "pane_pass_modes": scene_dict.get("pane_pass_modes", ["shaded", "shaded", "shaded", "shaded"]),
        },
        "objects": objects_summary,
        "cameras": cameras_summary,
        "path_curves": curves_summary,
        "camera_shots": shots_summary,
        "scene_layers": [
            {
                "id": l.get("id"),
                "name": l.get("name"),
                "enabled": l.get("enabled", True),
                "solo": bool(l.get("solo", False)),
                "objectIds": l.get("objectIds", []),
            }
            for l in layers_raw if isinstance(l, dict)
        ],
        # what set_audio, set_environment and set_render_profile write: an agent has to see it to change part of it
        "audio_tracks": scene_dict.get("audio_tracks") or [],
        "environment": scene_dict.get("environment"),
        "render_profile": scene_dict.get("render_profile"),
    }


def _parse_scene_dict(s_dict, bad=None):
    if isinstance(s_dict, str) and s_dict.strip().startswith("{"):
        try:
            return json.loads(s_dict)
        except Exception:
            return bad
    return s_dict


def _node_entry(node_id, src, s_dict):
    return {
        "node_id": node_id,
        "node_type": src.get("node_type", "RT3DStage"),
        "title": src.get("title", ""),
        "role": src.get("role", "stage"),
        "scene_dict": s_dict if isinstance(s_dict, dict) else {},
        "color_pass_map": src.get("color_pass_map") or {},
        "updated_at": time.time(),
    }


# ============================================================================ routes
def build_static_handler(host):
    from aiohttp import web
    web_path = host.web_path

    async def _serve_endpoint(request):
        fn = request.match_info.get("filename", "index.html") or "index.html"
        filepath = os.path.normpath(os.path.join(web_path, fn))
        if os.path.commonpath([web_path, filepath]) == web_path and os.path.isfile(filepath):
            norm_fn = fn.replace("\\", "/").lstrip("/")
            headers = VENDOR_CACHE_HEADERS if norm_fn.startswith("vendor/") else NO_CACHE_HEADERS
            return web.FileResponse(filepath, headers=headers)
        return web.Response(status=404, text=f"File not found: {fn}")

    return _serve_endpoint


def _gen_routes(host):
    """M3 generation API (rt_vp/gen/service.py): /rt_3d_vp/gen/models, /gen/submit, /gen/job."""
    from .gen import service
    return service.routes(host)


def _archive_routes(host):
    """S3 (0.8.2): per-shot output folders and compare pages (rt_vp/shot_archive.py)."""
    from . import shot_archive
    return shot_archive.routes(host)


def _monitor_routes(host):
    """0.8.2: RT Monitor (rt_vp/review.py) on both hosts: /rt_3d_vp/monitor, /rt_3d_vp/review/*."""
    from . import review
    return review.routes_table(host.web_path)


def _sample_routes(host):
    """0.8.2: sample projects (rt_vp/samples.py): GET /rt_3d_vp/samples, POST /rt_3d_vp/samples/copy."""
    from . import samples
    return samples.routes(host)


def _doctor_routes(host):
    """0.8.2: environment check (rt_vp/doctor.py): GET /rt_3d_vp/doctor."""
    from . import doctor
    return doctor.routes(host)


def _library_routes(host):
    """0.8.6: shared asset library + world generator files (rt_vp/asset_library.py): /rt_3d_vp/library/*."""
    from . import asset_library
    return asset_library.routes(host)


def _link_routes(host):
    """S1 (0.8.2): /rt_3d_vp/project/link/* — one project file, both hosts (rt_vp/project_link.py)."""
    from . import project_link
    return project_link.routes(host)


def build_route_table(host):
    """Return [(method, path, handler), ...] for every /rt_3d_vp/* API endpoint."""
    from aiohttp import web
    from .shots import receive_webgl_shots_render_payload
    web_path = host.web_path

    async def _api_serve_asset(request):
        filename = (request.query.get("file") or request.query.get("filename") or "").strip()
        if not filename:
            return web.Response(status=400, text="No filename provided")
        resolved = host.resolve_asset(filename)
        if resolved and os.path.isfile(resolved) and path_under(resolved, host.asset_roots()):
            return web.FileResponse(resolved, headers=NO_CACHE_HEADERS)
        return web.Response(status=404, text=f"Asset not found: {filename}")

    async def _api_upload_3d(request):
        try:
            import urllib.parse
            reader = await request.multipart()
            field = await reader.next()
            if not field or field.name != "file":
                return web.json_response({"status": "error", "message": "No file field"}, status=400)
            filename = os.path.basename(field.filename or "model.fbx")
            base_dir = os.path.join(host.input_dir(), "3d_assets")
            os.makedirs(base_dir, exist_ok=True)
            target_path = os.path.join(base_dir, filename)
            # v0.7.3: never open the target with "wb" while the upload is still streaming. When the user picks a file
            # that already lives in input/3d_assets (e.g. a Camera Solver point cloud), the browser reads that very
            # file while uploading it; truncating it first made the upload fail and left a cut-off file on disk.
            # Stream into a temp file, then keep the existing file if identical, otherwise replace it atomically.
            tmp_path = f"{target_path}.uploading_{uuid.uuid4().hex[:8]}"
            try:
                with open(tmp_path, "wb") as f:
                    while True:
                        chunk = await field.read_chunk()
                        if not chunk:
                            break
                        f.write(chunk)
                same = False
                if os.path.isfile(target_path) and os.path.getsize(target_path) == os.path.getsize(tmp_path):
                    import filecmp
                    same = filecmp.cmp(target_path, tmp_path, shallow=False)
                if same:
                    os.remove(tmp_path)
                else:
                    os.replace(tmp_path, target_path)
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except Exception:
                        pass
            rel_path = os.path.join("3d_assets", filename)
            return web.json_response({
                "status": "ok",
                "filename": filename,
                "rel_path": rel_path,
                "filepath": target_path,
                "url": f"/rt_3d_vp/serve_3d?file={urllib.parse.quote(rel_path)}"
            })
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_submit_shots_render(request):
        """v0.7.1: accepts JSON (dataURL outputs) or multipart (meta.json + binary image parts b0..bN)."""
        try:
            ctype = request.headers.get("Content-Type", "")
            if ctype.startswith("multipart/"):
                reader = await request.multipart()
                meta = None
                blobs = {}
                while True:
                    part = await reader.next()
                    if part is None:
                        break
                    data = await part.read(decode=False)
                    if part.name == "meta":
                        meta = json.loads(data.decode("utf-8"))
                    elif part.name and part.name.startswith("b"):
                        blobs[int(part.name[1:])] = bytes(data)
                if not isinstance(meta, dict):
                    return web.json_response({"status": "error", "message": "missing meta"}, status=400)
                # long shots arrive in several posts (one browser request body is capped at ~2 GB):
                # {"part": true} posts only carry images, the final post resolves every $blob index
                rid = str(meta.get("request_id") or "")
                if meta.get("part"):
                    # renders run one at a time: parts of another request are from a render whose tab went away
                    for k in [k for k in _UPLOAD_PARTS if k != rid]:
                        _UPLOAD_PARTS.pop(k, None)
                    _UPLOAD_PARTS.setdefault(rid, {}).update(blobs)
                    return web.json_response({"status": "ok"})
                blobs = {**_UPLOAD_PARTS.pop(rid, {}), **blobs}
                outs = meta.get("outputs") or []
                meta["outputs"] = [
                    [blobs.get(it["$blob"]) if isinstance(it, dict) and "$blob" in it else it for it in seq]
                    if isinstance(seq, list) else seq
                    for seq in outs
                ]
                receive_webgl_shots_render_payload(meta)
            else:
                payload = await request.json()
                _UPLOAD_PARTS.pop(str(payload.get("request_id") or ""), None)  # a failed render's parts
                receive_webgl_shots_render_payload(payload)
            return web.json_response({"status": "ok"})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_headless_job(request):
        from . import headless as _headless
        job = _headless.get_job(str(request.query.get("id") or ""))
        if not job:
            return web.json_response({"status": "error", "message": "job not found"}, status=404)
        return web.json_response({"status": "ok", "request": job["request"], "scene_dict": job["scene_dict"]})

    vendor_root = os.path.join(os.path.dirname(web_path), "vendor_modules")

    async def _api_vendor_module(request):
        """three.js upgrade (U0): ES-module vendor builds kept outside web/ (ComfyUI auto-imports web/**/*.js)."""
        rel = request.match_info.get("path", "")
        if rel.startswith("@"):  # 0.9.1 "@<pin>/<build>/...": cache-busting segment for a re-pinned build (vendor_loader.js)
            rel = rel.partition("/")[2]
        build = rel.partition("/")[0]
        if build not in _VENDOR_CHECKS and re.fullmatch(r"[\w.\-]+", build) and os.path.isfile(os.path.join(vendor_root, build, "MANIFEST.json")):
            import asyncio
            _VENDOR_CHECKS[build] = asyncio.get_running_loop().run_in_executor(
                None, ensure_optional_vendor, os.path.dirname(vendor_root), build)
        complete = await _VENDOR_CHECKS[build] if build in _VENDOR_CHECKS else True  # requests wait for the build's one check
        fp = os.path.normpath(os.path.join(vendor_root, rel))
        # 0.8.7: .wasm too (three/addons DRACO / Basis decoders used by standard three.js scenes)
        if os.path.commonpath([vendor_root, fp]) != vendor_root or not os.path.isfile(fp) or not fp.endswith((".js", ".wasm")):
            return web.Response(status=404, text=f"vendor module not found: {rel}")
        ctype = "application/wasm" if fp.endswith(".wasm") else "text/javascript; charset=utf-8"
        # an incomplete build may hold files of an older pin: the browser must not keep those (immutable = a year)
        cache = VENDOR_CACHE_HEADERS if complete else NO_CACHE_HEADERS
        return web.FileResponse(fp, headers={**cache, "Content-Type": ctype})

    async def _api_scene_file(request):
        """0.8.7 scene modules (web/js/scene_modules.js): files under <input>/3d_assets/scenes/ by path, so a module's
        relative imports and new URL('./x.png', import.meta.url) resolve. Never outside that folder.
        0.8.8: a path not found there comes from the plugin's own scenes/ (bundled modules: ocean, lensflare, clouds);
        a copy under input wins, so a bundled module can be copied there and edited."""
        import mimetypes
        from .project_dir import SHARED_ASSETS
        rel = re.sub(r"^@\d+/", "", request.match_info.get("path", ""))  # 0.8.8 load token (scene_modules.js)
        fp = None
        # the shared <plugin>/3d_assets/scenes too: ComfyUI's input/ has no 3d_assets link to it (a project folder has);
        # and the studio's project folder / data folder input/ (project_asset_dirs), which may not be ComfyUI's
        extra = [os.path.join(d, "3d_assets", "scenes") for d in project_asset_dirs() if d != SHARED_ASSETS]
        for root in (os.path.join(host.input_dir(), "3d_assets", "scenes"), *extra, os.path.join(SHARED_ASSETS, "scenes"),
                     BUNDLED_SCENES):
            root = os.path.realpath(root)
            cand = os.path.realpath(os.path.join(root, rel))
            if os.path.commonpath([root, cand]) == root and os.path.isfile(cand):
                fp = cand
                break
        if not fp:
            return web.Response(status=404, text="scene file not found")
        ctype = "text/javascript; charset=utf-8" if fp.endswith((".js", ".mjs")) else (mimetypes.guess_type(fp)[0] or "application/octet-stream")
        return web.FileResponse(fp, headers={**NO_CACHE_HEADERS, "Content-Type": ctype})

    async def _api_headless_heartbeat(request):
        from . import headless as _headless
        try:
            data = await request.json()
        except Exception:
            data = {}
        ok = _headless.heartbeat(str((data or {}).get("job") or ""), (data or {}).get("state"), (data or {}).get("info"))
        return web.json_response({"status": "ok" if ok else "unknown_job"})

    async def _api_last_shot_spec(request):
        from .shots import get_last_shot_specs
        return web.json_response({"status": "ok", "shots": get_last_shot_specs()})

    async def _api_separate_audio(request):
        try:
            data = await request.json() if request.method == "POST" else dict(request.query)
            from ..nodes import AudioCurveNode  # node-UI helper (📈Audio Curve); imported on use
            res = AudioCurveNode.separate_from_file_or_params(
                filename=data.get("file") or data.get("filename") or "",
                separate=data.get("separate", "vigor"),
                length=float(data.get("length", 5.0) or 5.0),
                start=float(data.get("start", 0.0) or 0.0),
                out_min=float(data.get("min", 0.0) if data.get("min") is not None else 0.0),
                out_max=float(data.get("max", 1.0) if data.get("max") is not None else 1.0),
                smooth=float(data.get("smooth", 0.0) if data.get("smooth") is not None else 0.0),
                node_id=str(data.get("node_id") or "preview"),
            )
            return web.json_response(res)
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_solve_video(request):
        try:
            data = await request.json() if request.method == "POST" else dict(request.query)
            from ..nodes import VideoCameraSolverNode  # node-UI helper (📹Camera Solver); imported on use
            res = VideoCameraSolverNode.solve_from_file_or_params(
                filename=data.get("file") or data.get("filename") or "",
                fps=int(data.get("fps", 24) or 24),
                base_fov=float(data.get("base_fov", 50.0) or 50.0),
                translation_scale=float(data.get("translation_scale", 4.0) or 4.0),
                rotation_scale=float(data.get("rotation_scale", 35.0) or 35.0),
                smoothing_window=int(data.get("smoothing_window", 5) or 5),
                strength=float(data.get("strength", 1.0) if data.get("strength") is not None else 1.0),
                speed=float(data.get("speed", 1.0) if data.get("speed") is not None else 1.0),
                frame_load_cap=int(data.get("frame_load_cap", 0) or 0),
                skip_first_frames=int(data.get("skip_first_frames", 0) or 0),
                select_every_nth=int(data.get("select_every_nth", 1) or 1),
                node_id=str(data.get("node_id") or "preview"),
            )
            return web.json_response(res)
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    # ------------------------------------------------------------------ v0.6.7 live bridge
    def _save_preview_dataurls_to_disk(previews_dict, prefix="preview"):
        saved_files = {}
        if not isinstance(previews_dict, dict):
            return saved_files
        out_dir = os.path.join(host.output_dir(), "rt_vp_live_preview")
        os.makedirs(out_dir, exist_ok=True)
        ts = int(time.time() * 1000)
        for key, d_url in previews_dict.items():
            if not isinstance(d_url, str) or "," not in d_url:
                continue
            try:
                raw_bytes = base64.b64decode(d_url.split(",", 1)[1])
                safe_key = re.sub(r"[^a-zA-Z0-9_.-]+", "_", str(key))
                fpath = os.path.join(out_dir, f"{prefix}_{safe_key}_{ts}.png")
                with open(fpath, "wb") as pf:
                    pf.write(raw_bytes)
                saved_files[key] = os.path.abspath(fpath)
            except Exception:
                pass
        return saved_files

    async def _api_live_report_state(request):
        try:
            data = await request.json()
            if not isinstance(data, dict):
                return web.json_response({"status": "error", "message": "Invalid JSON"}, status=400)
            req_id = data.get("request_id")
            node_id = str(data.get("node_id") or "")
            with _LIVE_BRIDGE_LOCK:
                if data.get("active_node_id"):
                    _LIVE_BRIDGE_STATE["active_node_id"] = str(data["active_node_id"])
                elif node_id and data.get("is_focused"):
                    _LIVE_BRIDGE_STATE["active_node_id"] = node_id
                elif node_id and not _LIVE_BRIDGE_STATE["active_node_id"]:
                    _LIVE_BRIDGE_STATE["active_node_id"] = node_id
                _LIVE_BRIDGE_STATE["updated_at"] = time.time()
                if isinstance(data.get("nodes"), list):
                    for nd in data["nodes"]:
                        if not isinstance(nd, dict) or not nd.get("node_id"):
                            continue
                        nid = str(nd["node_id"])
                        _LIVE_BRIDGE_STATE["nodes"][nid] = _node_entry(nid, nd, _parse_scene_dict(nd.get("scene_dict"), {}))
                elif node_id:
                    _LIVE_BRIDGE_STATE["nodes"][node_id] = _node_entry(node_id, data, _parse_scene_dict(data.get("scene_dict"), {}))
                if isinstance(data.get("shots_out_nodes"), list):
                    for so in data["shots_out_nodes"]:
                        if isinstance(so, dict) and so.get("node_id"):
                            _LIVE_BRIDGE_STATE["shots_out_nodes"][str(so["node_id"])] = so
                ev = _LIVE_BRIDGE_PENDING_EVENTS.get(req_id) if req_id else None
                if ev is not None:  # nobody waits (timed out): the answer would stay in memory for good
                    _LIVE_BRIDGE_PENDING_RESULTS[req_id] = data
                    ev.set()
            return web.json_response({"status": "ok"})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_live_state(request):
        try:
            import asyncio
            params = dict(request.query)
            if request.method == "POST":
                try:
                    body = await request.json()
                    if isinstance(body, dict):
                        params.update(body)
                except Exception:
                    pass
            target_node_id = str(params.get("node_id") or "").strip() or None
            include_raw = str(params.get("include_raw") or "").lower() in ("1", "true", "yes")

            req_id = f"live_state_{uuid.uuid4().hex[:10]}"
            ev = threading.Event()
            with _LIVE_BRIDGE_LOCK:
                _LIVE_BRIDGE_PENDING_EVENTS[req_id] = ev
            try:
                if host.can_push():
                    host.push("RT_LIVE_BRIDGE_REQUEST_STATE", {"request_id": req_id, "node_id": target_node_id})
                    loop = asyncio.get_running_loop()
                    await loop.run_in_executor(None, ev.wait, 2.5)
            except Exception:
                pass
            finally:
                with _LIVE_BRIDGE_LOCK:
                    _LIVE_BRIDGE_PENDING_EVENTS.pop(req_id, None)
                    _LIVE_BRIDGE_PENDING_RESULTS.pop(req_id, None)

            with _LIVE_BRIDGE_LOCK:
                active_id = target_node_id or _LIVE_BRIDGE_STATE.get("active_node_id")
                nodes_map = dict(_LIVE_BRIDGE_STATE.get("nodes") or {})
                if active_id not in nodes_map and len(nodes_map) > 0:
                    # Prefer RT3DStage or RTStageEdit
                    active_id = next(iter(nodes_map.keys()))
                chosen = nodes_map.get(active_id) if active_id else None
                all_nodes_meta = [
                    {
                        "node_id": nid,
                        "node_type": ninfo.get("node_type"),
                        "title": ninfo.get("title"),
                        "role": ninfo.get("role"),
                        "is_active": (nid == active_id),
                    }
                    for nid, ninfo in nodes_map.items()
                ]
                shots_out_list = list((_LIVE_BRIDGE_STATE.get("shots_out_nodes") or {}).values())

            if not chosen:
                return web.json_response({
                    "status": "ok",
                    "connected": False,
                    "message": host.no_editor_message(),
                    "nodes": [],
                    "shots_out_nodes": shots_out_list,
                })

            summary = summarize_scene_dict_for_agent(
                chosen.get("scene_dict") or {},
                node_id=chosen.get("node_id"),
                node_type=chosen.get("node_type"),
                role=chosen.get("role"),
            )
            summary["color_pass_map"] = chosen.get("color_pass_map") or {}
            resp = {
                "status": "ok",
                "connected": True,
                "active_node_id": active_id,
                "nodes": all_nodes_meta,
                "shots_out_nodes": shots_out_list,
                "stage": summary,
            }
            if include_raw:
                resp["raw_scene_dict"] = chosen.get("scene_dict") or {}
            # 0.8.2: compact view for agents (rt_vp/agent_view.py); default stays the full payload
            detail = str(params.get("detail") or "full").lower()
            if detail == "summary":
                from . import agent_view
                ids = params.get("ids")
                if isinstance(ids, str):
                    ids = [i for i in ids.split(",") if i]
                try:
                    limit = int(params.get("limit", 300))
                except (TypeError, ValueError):
                    limit = 300
                resp = agent_view.compact_live_state(
                    resp, "summary", query=params.get("query") or None, ids=ids, limit=limit,
                    color_map=str(params.get("color_map") or "").lower() in ("1", "true", "yes"))
            return web.json_response(resp)
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_asset_files(request):
        """0.8.2: model / image files in input/3d_assets (what add_object modelFile and environment image can use);
        0.8.7: also .cube / .3dl LUTs (kind "lut", quality lut "file:<path under 3d_assets>"); ?kind=lut|model|image
        filters before the 500-file cap (a big asset library would otherwise push the LUTs out of the list)."""
        want = (request.query.get("kind") or "").strip().lower() or None
        base = os.path.join(host.input_dir(), "3d_assets")
        exts = (".glb", ".gltf", ".fbx", ".obj", ".ply", ".splat", ".spz", ".ksplat", ".jpg", ".jpeg", ".png", ".hdr", ".exr",
                ".cube", ".3dl")
        files = []
        if os.path.isdir(base):
            for root, _dirs, names in os.walk(base):
                for n in names:
                    if n.lower().endswith(exts):
                        p = os.path.join(root, n)
                        files.append({"file": os.path.relpath(p, host.input_dir()).replace(os.sep, "/"),
                                      "kind": "image" if n.lower().endswith((".jpg", ".jpeg", ".png", ".hdr", ".exr"))
                                              else "lut" if n.lower().endswith((".cube", ".3dl")) else "model",
                                      "size_mb": round(os.path.getsize(p) / 1048576, 2)})
        if want:
            files = [f for f in files if f["kind"] == want]
        files.sort(key=lambda f: f["file"].lower())
        return web.json_response({"status": "ok", "folder": base, "files": files[:500], "truncated": len(files) > 500})

    async def _api_scene_lint(request):
        """0.8.2: scene check-up (rt_vp/scene_lint.py) of the live stage, or of {"scene": {...}} posted."""
        try:
            import asyncio
            from . import scene_lint
            scene = None
            if request.method == "POST":
                body = await request.json()
                scene = body.get("scene") if isinstance(body, dict) else None
                if isinstance(scene, str):
                    scene = json.loads(scene)
            node_id = str(request.query.get("node_id") or "").strip() or None
            if scene is None:
                req_id = f"live_state_{uuid.uuid4().hex[:10]}"
                ev = threading.Event()
                with _LIVE_BRIDGE_LOCK:
                    _LIVE_BRIDGE_PENDING_EVENTS[req_id] = ev
                try:
                    if host.can_push():
                        host.push("RT_LIVE_BRIDGE_REQUEST_STATE", {"request_id": req_id, "node_id": node_id})
                        await asyncio.get_running_loop().run_in_executor(None, ev.wait, 2.5)
                finally:
                    with _LIVE_BRIDGE_LOCK:
                        _LIVE_BRIDGE_PENDING_EVENTS.pop(req_id, None)
                        _LIVE_BRIDGE_PENDING_RESULTS.pop(req_id, None)
                with _LIVE_BRIDGE_LOCK:
                    nodes_map = dict(_LIVE_BRIDGE_STATE.get("nodes") or {})
                    active = node_id or _LIVE_BRIDGE_STATE.get("active_node_id")
                    if active not in nodes_map and nodes_map:
                        active = next(iter(nodes_map))
                    chosen = nodes_map.get(active) if active else None
                if not chosen:
                    return web.json_response({"status": "ok", "connected": False, "message": host.no_editor_message()})
                scene, node_id = chosen.get("scene_dict") or {}, chosen.get("node_id")
            res = await asyncio.get_running_loop().run_in_executor(None, lambda: scene_lint.lint(scene, host.resolve_asset, host=host.name))
            return web.json_response({"status": "ok", "node_id": node_id, **res})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_live_command_result(request):
        try:
            data = await request.json()
            if not isinstance(data, dict):
                return web.json_response({"status": "error", "message": "Invalid JSON"}, status=400)
            req_id = data.get("request_id")
            if req_id:
                with _LIVE_BRIDGE_LOCK:
                    ev = _LIVE_BRIDGE_PENDING_EVENTS.get(req_id)
                    if ev is not None:  # nobody waits (timed out): the answer would stay in memory for good
                        _LIVE_BRIDGE_PENDING_RESULTS[req_id] = data
                        ev.set()
            return web.json_response({"status": "ok"})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    async def _api_live_command(request):
        try:
            import asyncio
            payload = await request.json()
            if not isinstance(payload, dict):
                return web.json_response({"status": "error", "message": "Command payload must be a JSON object"}, status=400)

            req_id = f"live_cmd_{uuid.uuid4().hex[:10]}"
            payload["request_id"] = req_id
            timeout_sec = float(payload.get("timeout", 30.0) or 30.0)
            ev = threading.Event()
            with _LIVE_BRIDGE_LOCK:
                _LIVE_BRIDGE_PENDING_EVENTS[req_id] = ev

            if not host.can_push():
                with _LIVE_BRIDGE_LOCK:
                    _LIVE_BRIDGE_PENDING_EVENTS.pop(req_id, None)
                return web.json_response({"status": "error", "message": host.no_channel_message()}, status=500)

            host.push("RT_LIVE_BRIDGE_COMMAND", payload)
            loop = asyncio.get_running_loop()
            completed = await loop.run_in_executor(None, ev.wait, timeout_sec)

            with _LIVE_BRIDGE_LOCK:
                _LIVE_BRIDGE_PENDING_EVENTS.pop(req_id, None)
                res = _LIVE_BRIDGE_PENDING_RESULTS.pop(req_id, None)

            if not completed or not isinstance(res, dict):
                return web.json_response({
                    "status": "timeout",
                    "message": host.timeout_message(),
                }, status=504)

            # Update cached live state if scene_dict was returned
            node_id = str(res.get("node_id") or payload.get("node_id") or "")
            s_dict = _parse_scene_dict(res.get("scene_dict"), None)
            if node_id and isinstance(s_dict, dict):
                with _LIVE_BRIDGE_LOCK:
                    _LIVE_BRIDGE_STATE["active_node_id"] = node_id
                    _LIVE_BRIDGE_STATE["updated_at"] = time.time()
                    _LIVE_BRIDGE_STATE["nodes"][node_id] = _node_entry(node_id, res, s_dict)

            # If previews (data URLs) were returned, save them as PNG files on disk so Claude can view them directly
            saved_previews = {}
            if isinstance(res.get("previews"), dict) and len(res["previews"]) > 0:
                # v0.7.5: previews go to the reporting workflow's own RT Monitor folder (output/rt_review/<workflow>/previews)
                # (ComfyUI only — the standalone host files them under its own output/rt_vp_live_preview)
                try:
                    if not host.use_review_previews:
                        raise RuntimeError("host keeps previews in its own output folder")
                    from . import review as _rt_review_mod
                    saved_previews = _rt_review_mod.save_previews(
                        res["previews"], f"node{node_id or 'stage'}_f{res.get('frame', 0)}", res.get("workflow"))
                except Exception as _pv_err:
                    if host.use_review_previews:
                        print(f"[RT 3D VP Studio] per-workflow preview save failed ({_pv_err}); using rt_vp_live_preview")
                    saved_previews = _save_preview_dataurls_to_disk(
                        res["previews"],
                        prefix=f"node{node_id or 'stage'}_f{res.get('frame', 0)}"
                    )

            out = {
                "status": res.get("status", "ok"),
                "node_id": node_id,
                "applied_ops": res.get("applied_ops", []),
                "warnings": res.get("warnings", []),
                "message": res.get("message", ""),
                "color_pass_map": res.get("color_pass_map") or {},
            }
            if saved_previews:
                out["preview_files"] = saved_previews
            if res.get("comfy_queue_result") is not None:
                out["comfy_queue_result"] = res.get("comfy_queue_result")
            if isinstance(s_dict, dict):
                out["stage"] = summarize_scene_dict_for_agent(
                    s_dict,
                    node_id=node_id,
                    node_type=res.get("node_type"),
                    role=res.get("role"),
                )
            if str(payload.get("detail") or "full").lower() == "summary":  # 0.8.2: compact echo for agents
                from . import agent_view
                out = agent_view.compact_command_result(out, "summary")
            return web.json_response(out)
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    class _JsonRequest:
        """Lets a route run the live-command flow for ops it built itself (same push / wait / result handling)."""
        def __init__(self, payload):
            self._payload = payload

        async def json(self):
            return self._payload

    async def _api_import_threejs(request):
        """0.8.3: Three.js scene JSON (three.js editor export, Object3D.toJSON, editor app.json) -> the open stage.

        Body: {path | content, filename?, name?, mode: add|replace, lighting?: physical|legacy, legacy_lights?, apply: true,
        dry_run?, include_ops?}.
        rt_vp/threejs_import.py writes one model file per top-level object under input/3d_assets/threejs/<name>/ and
        returns ops (cameras, lights, environment, models); with apply they run through the live-command flow."""
        import asyncio
        from . import threejs_import as tji
        try:
            data = await request.json()
            if not isinstance(data, dict):
                raise ValueError("JSON object body required")
            path, content = data.get("path"), data.get("content")
            if content is None and not path:
                raise ValueError("pass `path` (a .json file) or `content` (the JSON itself)")
            source_dir = None
            if content is None:
                path = os.path.expanduser(str(path))
                if not os.path.isabs(path):
                    path = os.path.join(host.input_dir(), path)
                if not os.path.isfile(path):
                    raise ValueError(f"file not found: {path}")
                source_dir = os.path.dirname(os.path.abspath(path))
            base = os.path.basename(os.path.normpath(str(data.get("filename") or path or "scene"))).split(".")[0]
            dry = bool(data.get("dry_run"))
            res = await asyncio.get_running_loop().run_in_executor(None, lambda: tji.convert(
                path if content is None else content, host.input_dir(), name=data.get("name") or base,
                mode=str(data.get("mode") or "add"), legacy_lights=bool(data.get("legacy_lights")),
                source_dir=source_dir, write=not dry, lighting=data.get("lighting") or None))
            if res.get("status") != "ok":
                return web.json_response(res, status=400)
            if data.get("apply", True) and not dry:
                live_payload = {"ops": res["ops"], "timeout": float(data.get("timeout", 90)), "detail": "summary"}
                if data.get("node_id"):
                    live_payload["node_id"] = str(data["node_id"])
                live = await _api_live_command(_JsonRequest(live_payload))
                lres = json.loads(live.text or "{}")
                failed = [o for o in (lres.get("applied_ops") or []) if isinstance(o, dict) and (o.get("error") or o.get("skipped"))]
                res["applied"] = {"status": lres.get("status"), "ops": len(lres.get("applied_ops") or []),
                                  "failed": failed[:10], "message": lres.get("message") or ""}
                for k in ("_host", "node_id"):
                    if lres.get(k):
                        res[k] = lres[k]
                if lres.get("status") != "ok":
                    res["status"] = "error"
                    res["message"] = lres.get("message") or "the editor did not apply the import"
            if not (dry or data.get("include_ops")):
                res["op_count"] = len(res.pop("ops"))
            return web.json_response(res)
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=400)

    return [
        ("POST", "/rt_3d_vp/submit_shots_render", _api_submit_shots_render),
        ("GET", "/rt_3d_vp/headless_job", _api_headless_job),
        ("GET", "/rt_3d_vp/vendor/{path:.*}", _api_vendor_module),
        ("GET", "/rt_3d_vp/scenes/{path:.*}", _api_scene_file),
        ("POST", "/rt_3d_vp/headless_heartbeat", _api_headless_heartbeat),
        ("GET", "/rt_3d_vp/last_shot_spec", _api_last_shot_spec),
        ("POST", "/rt_3d_vp/live_report_state", _api_live_report_state),
        ("GET", "/rt_3d_vp/live_state", _api_live_state),
        ("POST", "/rt_3d_vp/live_state", _api_live_state),
        ("POST", "/rt_3d_vp/live_command", _api_live_command),
        ("POST", "/rt_3d_vp/import/threejs", _api_import_threejs),
        ("GET", "/rt_3d_vp/scene/lint", _api_scene_lint),
        ("GET", "/rt_3d_vp/assets/files", _api_asset_files),
        ("POST", "/rt_3d_vp/scene/lint", _api_scene_lint),
        ("POST", "/rt_3d_vp/live_command_result", _api_live_command_result),
        ("POST", "/rt_3d_vp/separate_audio", _api_separate_audio),
        ("GET", "/rt_3d_vp/separate_audio", _api_separate_audio),
        ("POST", "/rt_3d_vp/solve_video", _api_solve_video),
        ("GET", "/rt_3d_vp/solve_video", _api_solve_video),
        ("GET", "/rt_3d_vp/serve_3d", _api_serve_asset),
        ("GET", "/rt_3d_vp/serve_audio", _api_serve_asset),
        ("POST", "/rt_3d_vp/upload_3d", _api_upload_3d),
    ] + _gen_routes(host) + _link_routes(host) + _archive_routes(host) + _sample_routes(host) + _doctor_routes(host) \
      + _monitor_routes(host) + _library_routes(host)
