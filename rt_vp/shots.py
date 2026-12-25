"""RT 3D VP Studio kernel — the 🎬Shots out render protocol, shared by both hosts.

The stage page (browser tab or headless Chrome) answers a render request with per-pass image sequences; this module
holds the request/answer plumbing (pending results, waiting), pass and Scene Layer mask helpers, beauty-pass quality
resolution, frame decoding and the camera_data / shot-spec bookkeeping. Moved verbatim from nodes.py (0.8.1);
nodes.py re-exports the names, and the request builders below are used by both the ComfyUI node and the standalone
renderer, so the two cannot drift apart.
"""
import base64
import io
import threading
import time
import uuid

import numpy as np
from PIL import Image


_PENDING_WEBGL_RENDER_EVENTS = {}


_PENDING_WEBGL_RENDER_RESULTS = {}


_PENDING_WEBGL_LOCK = threading.Lock()




_DATAURL_NP_CACHE_MAX = 512


def receive_webgl_shots_render_payload(data):
    if not isinstance(data, dict):
        return
    req_id = data.get("request_id")
    if not req_id:
        return
    with _PENDING_WEBGL_LOCK:
        # bounded store: an answer nobody waits for any more stays here
        while len(_PENDING_WEBGL_RENDER_RESULTS) > 64:
            _PENDING_WEBGL_RENDER_RESULTS.pop(next(iter(_PENDING_WEBGL_RENDER_RESULTS)))
        _PENDING_WEBGL_RENDER_RESULTS.setdefault(req_id, []).append(data)
        ev = _PENDING_WEBGL_RENDER_EVENTS.get(req_id)
        if ev is not None:
            ev.set()


# ============================================================================
# v0.7.1 Shots out: render backends, binary decode, probe -> camera_data
# ============================================================================
_LAST_SHOT_SPECS = {}


def get_last_shot_specs():
    return dict(_LAST_SHOT_SPECS)


def _rt_wait_for_render_result(req_id, timeout, should_abort=None):
    """Wait for /rt_3d_vp/submit_shots_render to deliver `req_id`.
    Returns the answer (status "ok", or "fallback" from a page that does not render it), or None after `timeout` or when
    `should_abort()` returns True (the page was closed; M2: headless renders abort on a missing heartbeat)."""
    ev = threading.Event()
    deadline = time.time() + float(timeout)
    with _PENDING_WEBGL_LOCK:
        _PENDING_WEBGL_RENDER_EVENTS[req_id] = ev
    try:
        while True:
            with _PENDING_WEBGL_LOCK:
                answers = list(_PENDING_WEBGL_RENDER_RESULTS.get(req_id) or [])
                ev.clear()
            if answers:
                return answers[-1]
            remaining = deadline - time.time()
            if remaining <= 0 or (should_abort is not None and should_abort()):
                return None
            ev.wait(timeout=min(remaining, 2.0 if should_abort is not None else 5.0))
    finally:
        with _PENDING_WEBGL_LOCK:
            _PENDING_WEBGL_RENDER_EVENTS.pop(req_id, None)
            _PENDING_WEBGL_RENDER_RESULTS.pop(req_id, None)


def _rt_norm_pass(p):
    """Normalise a pass name; "object mask" / "object-mask" -> "object_mask"."""
    s = str(p or "").strip().lower().replace(" ", "_").replace("-", "_")
    if s in ("objectmask", "object_mask", "obj_mask"):
        return "object_mask"
    if s == "skeleton":
        return "pose"
    return s or "shader"


def _rt_pass_slot_span(pass_name):
    """Output slots used by one pass row: object_mask = [image row, layer MASK row]."""
    return 2 if pass_name == "object_mask" else 1


# Must match SEMANTIC_ID_PALETTE in web/js/scene_manager.js (resolveSemanticLayerMaskColor): the stage's `mask`
# pass paints every object of Scene Layer i (whole hierarchy) with palette[i % 8]; objects in no layer are white.
_RT_LAYER_MASK_PALETTE = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 0),
                          (255, 0, 255), (0, 255, 255), (255, 136, 0), (0, 255, 136)]


def _rt_scene_layers(scene_dict):
    for key in ("all_scene_layers", "scene_layers"):
        v = (scene_dict or {}).get(key)
        if isinstance(v, list) and v:
            return [l for l in v if isinstance(l, dict)]
    return []


def _rt_resolve_layer(scene_dict, layer_ref):
    """Scene Layer id or name -> (index in the stage's layer list, display name). Index None = all objects;
    -1 = not found."""
    ref = str(layer_ref or "").strip()
    if not ref or ref.lower() in ("all", "all objects", "all layers", "(all objects)"):
        return None, "all objects"
    layers = _rt_scene_layers(scene_dict)
    for i, l in enumerate(layers):
        if str(l.get("id") or "") == ref:
            return i, str(l.get("name") or ref)
    for i, l in enumerate(layers):
        if str(l.get("name") or "") == ref:
            return i, ref
    return -1, ref


def _rt_layer_mask(mask_pass_seq, layer_index, tolerance, rgb=None):
    """Stage `mask` pass [F,H,W,3] -> MASK [F,H,W] for one Scene Layer (None = every object).
    `rgb` (the colour the stage reported for that layer) wins over the palette-by-index fallback."""
    import torch
    img = mask_pass_seq if isinstance(mask_pass_seq, torch.Tensor) else torch.as_tensor(np.asarray(mask_pass_seq))
    px = (img[..., :3].float() * 255.0).round()
    tol = float(tolerance)
    if rgb is not None:
        c = torch.tensor(rgb, dtype=px.dtype, device=px.device)
        return ((px - c).abs().amax(dim=-1) <= tol).float()
    if layer_index is None:
        return (px.amax(dim=-1) > tol).float()
    if layer_index < 0:
        return torch.zeros(px.shape[:3], dtype=torch.float32, device=px.device)
    c = torch.tensor(_RT_LAYER_MASK_PALETTE[layer_index % len(_RT_LAYER_MASK_PALETTE)], dtype=px.dtype, device=px.device)
    return ((px - c).abs().amax(dim=-1) <= tol).float()


def _rt_resolve_quality(q):
    """Shots out `quality` (node-wide or per camera group): preset name | quality object | None -> object or None."""
    if q in (None, "", False):
        return None
    try:
        from .render_request import resolve_quality
        return resolve_quality(q) if isinstance(q, (str, dict)) else None
    except Exception as e:
        print(f"[RT 3D VP Studio] Shots out: ignoring invalid quality {q!r}: {e}")
        return None


def _rt_request_pathtraces(render_req):
    qs = [render_req.get("quality")] + [g.get("quality") for g in render_req.get("groups") or [] if isinstance(g, dict)]
    return any(isinstance(q, dict) and q.get("pathtrace") for q in qs)


_RT_DECODE_CACHE = {}
_RT_DECODE_LOCK = threading.Lock()


def _rt_decode_render_item(item, pass_name, depth_enc, width, height, high_quality):
    """bytes (binary transport) or dataURL -> float32 HxWx3 in [0,1]. Packed 16-bit depth is unpacked exactly."""
    if isinstance(item, (bytes, bytearray)):
        raw = bytes(item)
    elif isinstance(item, str) and "," in item:
        raw = base64.b64decode(item.split(",", 1)[1])
    else:
        return None
    packed_depth = (pass_name == "depth" and depth_enc == "rg16_disparity")
    key = (width, height, high_quality, packed_depth, len(raw), hash(raw))
    hit = _RT_DECODE_CACHE.get(key)
    if hit is not None:
        return hit
    pil_im = Image.open(io.BytesIO(raw))
    if packed_depth:
        a = np.asarray(pil_im.convert("RGB"), dtype=np.float32)
        v = (a[..., 0] * 256.0 + a[..., 1]) / 65535.0
        v[a[..., 2] < 128] = 0.0
        if v.shape != (height, width):
            v = np.asarray(Image.fromarray(v.astype(np.float32), mode="F").resize((width, height), Image.Resampling.BILINEAR), dtype=np.float32)
        arr = np.repeat(v[..., None], 3, axis=2).astype(np.float32)
    else:
        pil_im = pil_im.convert("RGB")
        if pil_im.size != (width, height):
            resample = Image.Resampling.LANCZOS if high_quality else Image.Resampling.BILINEAR
            if pass_name in ("color", "mask", "pose", "skeleton"):
                resample = Image.Resampling.NEAREST
            pil_im = pil_im.resize((width, height), resample)
        arr = np.asarray(pil_im, dtype=np.float32) / 255.0
    with _RT_DECODE_LOCK:
        if len(_RT_DECODE_CACHE) >= _DATAURL_NP_CACHE_MAX:
            _RT_DECODE_CACHE.pop(next(iter(_RT_DECODE_CACHE)))
        _RT_DECODE_CACHE[key] = arr
    return arr


def _rt_augment_camera_data(camera_data, probe, traj, width, height, fps, depth_range=None, depth_encoding=None,
                            camera_source="python_fallback", renderer=None, shot_label="", target_id=None):
    """Add exact matrices, OpenCV conventions, depth metadata, OpenPose, shot spec and tracks to camera_data."""
    from . import camera_exporters as cx
    from . import shot_spec as ss
    if probe and probe.get("frames"):
        c2w_gl = [cx.c2w_from_threejs_elements(fr["c2w_gl"]) for fr in probe["frames"]]
    else:
        c2w_gl = []
        for t in traj:
            M = np.eye(4)
            M[:3, :3] = cx.matrix_from_euler_yxz_deg(*t["rotation"])
            M[:3, 3] = t["position"]
            c2w_gl.append(M)
    c2w_cv = [cx.gl_to_cv(M) for M in c2w_gl]
    camera_data["schema"] = "rt-camera-data/2"
    camera_data["camera_source"] = camera_source
    camera_data["renderer"] = renderer
    camera_data["convention"] = {
        "world": "threejs_right_handed_y_up_meters",
        "extrinsics_c2w": "opengl (x right, y up, -z forward)",
        "extrinsics_c2w_opencv": "opencv (x right, y down, +z forward)",
        "intrinsics": "pixels, square pixels, principal point at image centre",
        "rotation_euler": "degrees, Three.js YXZ",
    }
    camera_data["extrinsics_c2w"] = [M.tolist() for M in c2w_gl]
    camera_data["extrinsics_w2c"] = [np.linalg.inv(M).tolist() for M in c2w_gl]
    camera_data["extrinsics"] = camera_data["extrinsics_w2c"]
    camera_data["extrinsics_c2w_opencv"] = [M.tolist() for M in c2w_cv]
    camera_data["extrinsics_w2c_opencv"] = [np.linalg.inv(M).tolist() for M in c2w_cv]
    camera_data["intrinsics_per_frame"] = [cx.intrinsics(float(t["fov"]), width, height).tolist() for t in traj]
    if depth_range:
        camera_data["depth"] = {
            "encoding": "inverse_depth_normalized" if depth_encoding and "disparity" in depth_encoding else "legacy_linear",
            "near_m": float(depth_range.get("near", 0.0)),
            "far_m": float(depth_range.get("far", 0.0)),
            "measured": bool(depth_range.get("measured", False)),
            "white_is_near": True,
            "to_metric": "z = 1 / (d * (1/near - 1/far) + 1/far) with the frame's near / far (per_frame); d = 0 means background",
            # 0.8.7: the range follows the shot (smoothed per frame, like auto exposure); near_m / far_m span all frames
            "per_frame": [{"near_m": float(n), "far_m": float(f)} for n, f in (depth_range.get("frames") or [])],
            "cuts": list(depth_range.get("cuts") or []),
        }
    if probe and probe.get("frames"):
        frames = probe["frames"]
        camera_data["color_map"] = probe.get("color_map") or {}
        camera_data["objects_per_frame"] = [{"frame": fr["frame"], "objects": fr.get("objects") or []} for fr in frames]
        camera_data["openpose"] = [
            {"people": [{"pose_keypoints_2d": p["pose_keypoints_2d"]} for p in (fr.get("people") or [])],
             "canvas_width": width, "canvas_height": height}
            for fr in frames
        ]
        try:
            camera_data["shot_spec"] = ss.build_shot_spec(probe, shot_name=shot_label or "", camera_target_id=target_id)
        except Exception as e:
            camera_data["shot_spec"] = {"error": str(e)}
        try:
            camera_data["tracks_2d"] = ss.ati_tracks(probe)
        except Exception:
            camera_data["tracks_2d"] = []
    return camera_data


def _rt_remember_shot_spec(unique_id, camera_data):
    key = str(unique_id) if unique_id is not None else "shots_out"
    _LAST_SHOT_SPECS[key] = {
        "node_id": key,
        "time": time.time(),
        "camera_source": camera_data.get("camera_source"),
        "renderer": camera_data.get("renderer"),
        "shot_spec": camera_data.get("shot_spec"),
        "depth": camera_data.get("depth"),
    }


# ============================================================================ request builders (both hosts)
ALL_CAMERAS = "All Cameras (连续合并多机位)"
EACH_CAMERA = "Each Camera"  # one output per camera instead of one continuous sequence (each_camera_runs)


def is_each_camera(name):
    return str(name or "").strip().lower() == EACH_CAMERA.lower()


def camera_pool(scene):
    """Every camera of a stage output once, in scene order (the All Cameras edit order)."""
    pool = {}
    for c in (scene.get("cameras") or []) + [o for o in scene.get("objects") or []
                                             if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref")]:
        if isinstance(c, dict) and (c.get("id") or c.get("name")):
            pool.setdefault(c.get("id") or c.get("name"), c)
    return list(pool.values())


def enabled_shots_of(cam, shots):
    """The enabled Shot Edit shots of a camera."""
    cid, cname, cqual = cam.get("id"), cam.get("name"), cam.get("qualifiedName")
    return [s for s in shots if isinstance(s, dict) and s.get("enabled") is not False and (
        (cid and s.get("cameraId") == cid) or (cqual and s.get("qualifiedCameraName") == cqual)
        or (cname and s.get("cameraName") == cname and (not s.get("cameraId") or s.get("cameraId") == cid)))]


def camera_names(scene):
    """The cameras All Cameras plays, in its order, by the name the Camera list shows: those with an enabled Shot Edit
    shot, or every camera when none has one."""
    shots = scene.get("all_camera_shots") or scene.get("camera_shots") or []
    pool = camera_pool(scene)
    cams = [c for c in pool if enabled_shots_of(c, shots)] or pool
    return list(dict.fromkeys(c.get("qualifiedName") or c.get("name") or c["id"] for c in cams))


def each_camera_runs(groups, scene):
    """Camera groups -> the group lists to render one after another: [groups], or with an Each Camera group one list per
    camera, that group set to the camera. The other groups render in the first run only: `skip` tells an open ComfyUI
    page, which works out the linked outputs again from its own node, to leave them out."""
    if not any(is_each_camera(g["camera"]) for g in groups):
        return [groups]
    return [[{**g, "camera": cam, "shot": cam} if is_each_camera(g["camera"]) else g if i == 0
             else {**g, "skip": True, "output": False, "frame_linked": False, "pass_linked": [False] * len(g["passes"])}
             for g in groups] for i, cam in enumerate(camera_names(scene) or [ALL_CAMERAS])]


def merge_camera_runs(groups, results):
    """Output tuples of each_camera_runs -> one list per output slot: an entry per camera for the slots of an Each Camera
    group (and for shot_prompt / camera_data when that group is the `output` one), one entry for all others."""
    per_camera = [any(g.get("output") and is_each_camera(g["camera"]) for g in groups)] * 2
    for g in groups:
        per_camera += [is_each_camera(g["camera"])] * (1 + sum(_rt_pass_slot_span(p) for p in g["passes"]))
    return tuple(list(slot) if i < len(per_camera) and per_camera[i] else [slot[0]] for i, slot in enumerate(zip(*results)))


def parse_shots_config(cfg, legacy_inputs=None):
    """🎬Shots out `shots_config_json` (dict) -> normalized camera groups.

    groups[i] = {camera, shot, output, frame, passes, pass_params, frame_linked, pass_linked, mask_linked[, quality]};
    at most one group has output=True. `legacy_inputs` are the node's old widget values (Camera / Shots / pass toggles)
    for configs from before camera groups existed."""
    cfg = cfg if isinstance(cfg, dict) else {}
    legacy_inputs = legacy_inputs or {}
    single_frame_idx = int(cfg.get("frame", 0) or 0)
    # Parse Camera Groups (`groups`: [{"camera": "Camera1", "shot": "Camera1", "frame": 0, "passes": ["shader", ...]}, ...])
    raw_groups = cfg.get("groups")
    groups = []
    has_explicit_output_key = False
    if isinstance(raw_groups, list) and len(raw_groups) > 0:
        for g_idx, g in enumerate(raw_groups):
            if not isinstance(g, dict):
                continue
            if "output" in g:
                has_explicit_output_key = True
            c_name = g.get("camera") or g.get("shot") or ALL_CAMERAS
            g_frame = int(g.get("frame", single_frame_idx if g_idx == 0 else 0) or 0)
            raw_passes = g.get("passes")
            p_list = [_rt_norm_pass(p) for p in raw_passes if p] if isinstance(raw_passes, list) else ["shader"]
            if not p_list:
                p_list = ["shader"]
            raw_pp = g.get("pass_params")
            p_params = []
            for pi_ in range(len(p_list)):
                pp = raw_pp[pi_] if isinstance(raw_pp, list) and pi_ < len(raw_pp) and isinstance(raw_pp[pi_], dict) else {}
                p_params.append({
                    "layer": str(pp.get("layer") or ""),
                    "tolerance": max(0, min(255, int(pp.get("tolerance", 6) if pp.get("tolerance") is not None else 6))),
                })
            f_linked = bool(g.get("frame_linked", True))
            raw_p_linked = g.get("pass_linked")
            if isinstance(raw_p_linked, list) and len(raw_p_linked) == len(p_list):
                p_linked = [bool(x) for x in raw_p_linked]
            else:
                p_linked = [True] * len(p_list)
            groups.append({
                "camera": c_name,
                "shot": c_name,
                "output": bool(g.get("output", g_idx == 0)),
                "frame": max(0, g_frame),
                "passes": p_list,
                "pass_params": p_params,
                "frame_linked": f_linked,
                "pass_linked": p_linked,
                "mask_linked": [True] * len(p_list),
                # beauty-pass settings of this camera (web/js/render_settings.js); absent -> the node-wide `quality`
                **({"quality": _rt_resolve_quality(g.get("quality"))} if "quality" in g else {}),
            })

    if not groups:
        # Backward compatibility with legacy config format
        legacy_cam = (cfg.get("selected_camera") or cfg.get("selected_shot") or legacy_inputs.get("Camera")
                      or legacy_inputs.get("Shots") or ALL_CAMERAS)
        legacy_passes = [
            p for p in ("shader", "color", "depth", "normal", "pose", "skeleton")
            if cfg.get(p) or legacy_inputs.get(p)
        ]
        if not legacy_passes:
            legacy_passes = ["shader"]
        groups = [{"camera": legacy_cam, "shot": legacy_cam, "output": True, "frame": max(0, single_frame_idx), "passes": legacy_passes}]
    else:
        # Enforce mutual exclusion: at most one camera group can have output=True
        found_active_output = False
        for g_item in groups:
            if g_item.get("output"):
                if not found_active_output:
                    found_active_output = True
                else:
                    g_item["output"] = False
        if not found_active_output and not has_explicit_output_key:
            groups[0]["output"] = True
    return groups


def stage_frame_info(scene_dict):
    """(total_frames, fps, width, height) of a stage output, as Shots out reads them."""
    meta = scene_dict.get("meta") or scene_dict.get("time_data") or {}
    total_frames = max(1, int(meta.get("total_frames") or meta.get("end") or 120))
    fps = max(1, int(meta.get("fps") or 24))
    width = max(64, int(meta.get("width") or 640))
    height = max(64, int(meta.get("height") or 360))
    return total_frames, fps, width, height


def apply_linked_slots(groups, linked_slots):
    """Mark which rows are rendered from the set of connected output slots (None = unknown, leave as configured).
    Slots: 0 shot_prompt, 1 camera_data, then per group its `frame` row and one image (+ MASK) per pass."""
    if linked_slots is None:
        return groups
    slot_cursor = 2
    for g in groups:
        g["frame_linked"] = slot_cursor in linked_slots
        slot_cursor += 1
        g["pass_linked"] = []
        g["mask_linked"] = []
        for _p in g.get("passes") or ["shader"]:
            img_l = slot_cursor in linked_slots
            slot_cursor += 1
            msk_l = False
            if _rt_pass_slot_span(_p) == 2:
                msk_l = slot_cursor in linked_slots
                slot_cursor += 1
            g["pass_linked"].append(img_l or msk_l)
            g["mask_linked"].append(msk_l)
    return groups


def build_render_request(scene_dict, groups, *, width, height, total_frames, fps, high_quality=False,
                         render_width=None, render_height=None, quality=None, request_id=None):
    """Camera groups + stage output -> the render request the stage page answers (identical for both hosts).

    Returns (render_req, info) with info = {seq_pass_names, out_group_idx, needs_layer_masks}: one pass name per
    output sequence (per group its `frame` row = first pass, then each pass)."""
    all_shots = scene_dict.get("all_camera_shots") or scene_dict.get("camera_shots") or []
    all_shots = [s for s in all_shots if isinstance(s, dict)] if isinstance(all_shots, list) else []
    all_objs = scene_dict.get("objects") if isinstance(scene_dict.get("objects"), list) else []
    if render_width is None:
        render_width = min(width, 640)
    if render_height is None:
        render_height = max(64, int(round(render_width * (height / float(max(1, width))))))
    out_group_idx = next((i for i, g in enumerate(groups) if g.get("output")), None)
    # v0.7.4: `object_mask` rows are rendered by the stage as its lossless semantic `mask` pass (one flat
    # colour per Scene Layer, whole hierarchy) and turned into a MASK for the chosen layer afterwards.
    render_groups = []
    for g in groups:
        rg = dict(g)
        rg["passes"] = ["mask" if p == "object_mask" else p for p in (g.get("passes") or ["shader"])]
        rg["pass_slot_spans"] = [_rt_pass_slot_span(p) for p in (g.get("passes") or ["shader"])]
        render_groups.append(rg)
    needs_layer_masks = any("object_mask" in (g.get("passes") or []) for g in groups)
    probe_req = {"group_index": out_group_idx} if out_group_idx is not None else None
    seq_pass_names = []
    for g in render_groups:
        g_passes = g.get("passes") or ["shader"]
        seq_pass_names.append(g_passes[0])
        seq_pass_names.extend(g_passes)
    render_req = {
        "request_id": request_id or f"shots_req_{uuid.uuid4().hex[:12]}",
        "groups": render_groups,
        "high_quality": bool(high_quality),
        "width": width,
        "height": height,
        "render_width": width if high_quality else render_width,
        "render_height": height if high_quality else render_height,
        "total_frames": total_frames,
        "fps": fps,
        "transport": "blob",
        "depth_encoding": "disparity16",
        "probe": probe_req,
        "scene_dict": {
            "objects": [
                {
                    "id": o.get("id"),
                    "name": o.get("name"),
                    "type": o.get("type"),
                    "hiddenBySceneLayer": bool(o.get("hiddenBySceneLayer", False)),
                    "stripEmbeddedLights": bool(o.get("stripEmbeddedLights", False)),
                }
                for o in all_objs if isinstance(o, dict)
            ],
            "camera_shots": all_shots,
            **{k: scene_dict[k] for k in ("studio_lighting_enabled", "studio_lighting_intensity") if k in scene_dict},
            "_filteredByStageEdit": bool(scene_dict.get("_filteredByStageEdit", False)),
        },
    }
    # M2: optional beauty-pass quality (supersampling, motion blur, depth of field, highlight roll-off, sky light).
    # Request-wide `quality` plus per-camera groups[].quality (which wins); preset names or quality objects.
    q = _rt_resolve_quality(quality)
    if q:
        render_req["quality"] = q
    return render_req, {"seq_pass_names": seq_pass_names, "out_group_idx": out_group_idx,
                        "needs_layer_masks": needs_layer_masks}
