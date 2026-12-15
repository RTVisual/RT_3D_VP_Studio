"""RT 3D VP Studio — load scenes and build Shots out render requests outside ComfyUI (M1).

`build_render_request` produces the same `render_req` dict RTShotsOutNode builds in nodes.py, with every output
linked, so the stage renders exactly what the 🎬Shots out node would.
"""
import json
import os
import re

ALL_PASSES = ["shader", "color", "depth", "normal", "mask", "pose"]

# M2: beauty-pass quality presets (web/js/render_quality.js). None = the plain Shots out render, unchanged.
QUALITY_PRESETS = {
    "draft": None,
    "high": {"ssaa": 3, "highlight_rolloff": True},
    "cinema": {"ssaa": 2, "motion_blur": {"samples": 8, "shutter": 0.5}, "highlight_rolloff": True},
    # U5a: cinema + linear workflow and the AgX film tone map
    "film": {"ssaa": 2, "motion_blur": {"samples": 8, "shutter": 0.5}, "color": {"mode": "agx", "exposure": "auto"}},
    # U5b: path-traced final frames (three-gpu-pathtracer) + AgX
    "pathtrace": {"pathtrace": {"samples": 256, "bounces": 6, "denoise": True}, "color": {"mode": "agx", "exposure": "auto"}},
}
COLOR_MODES = ("neutral", "agx", "aces")  # neutral = Khronos PBR Neutral
# 0.8.5 film / look LUTs (web/js/film_luts.js; "log" ones take scene-linear light and replace the tone map)
LUT_KEYS = ("portra400", "portra160", "velvia50", "velvia100", "kodachrome25", "kodachrome64",
            "vision3_250d", "vision3_500t", "kodak2383", "kodak2393", "fuji3513", "fuji3510", "cinestill800t",
            "teal_orange", "dark_moody", "warm_vintage", "bleach_bypass", "pastel_film", "black_white")


def normalize_lut(v):
    """'Kodak 2383' / 'kodak2383' / 'teal&orange' -> key; 'file:luts/x.cube' (0.8.7 user LUT under input/3d_assets,
    .cube / .3dl) kept; None / 'none' -> None; unknown or an unsafe path -> ValueError."""
    if v in (None, False) or str(v).strip().lower() in ("", "none", "off"):
        return None
    raw = str(v).strip()
    if raw.lower().startswith("file:"):
        rel = raw[5:].strip().replace("\\", "/")
        if rel.startswith("3d_assets/"):
            rel = rel[len("3d_assets/"):]
        if (not rel or rel.startswith("/") or "\0" in rel or ".." in rel.split("/")
                or not rel.lower().endswith((".cube", ".3dl"))):
            raise ValueError(f"bad LUT file {v!r} (use file:<path under input/3d_assets>, a .cube or .3dl file)")
        return "file:" + rel
    s = "".join(ch for ch in str(v).lower() if ch.isalnum()).replace("fujifilm", "fuji")
    for k in LUT_KEYS:
        kk = k.replace("_", "")
        if s == kk or (len(kk) >= 6 and s.endswith(kk)) or (len(s) >= 6 and kk.endswith(s)):
            return k
    raise ValueError(f"unknown LUT {v!r} (use {', '.join(LUT_KEYS)}, or file:<path under input/3d_assets> for a .cube / .3dl)")


def resolve_quality(preset=None, ssaa=None, motion_blur=None, shutter=None, dof=None, fstop=None, focus=None,
                    dof_samples=None, sky=None, rolloff=None, color=None, exposure=None, pathtrace=None, bounces=None,
                    denoise=None, lut=None, ao=None, soft_shadows=None, smaa=None):
    """Preset + per-option overrides -> the request's `quality` dict (or None for the unchanged default render)."""
    if isinstance(preset, str) and preset.strip().startswith("{"):  # CLI: a JSON quality object
        preset = json.loads(preset)
    if isinstance(preset, dict):
        q = dict(preset)
    else:
        name = (preset or "draft").strip().lower()
        if name not in QUALITY_PRESETS:
            raise ValueError(f"unknown quality preset {preset!r} (use {', '.join(QUALITY_PRESETS)})")
        base = QUALITY_PRESETS[name]
        q = json.loads(json.dumps(base)) if base else {}
    if ssaa:
        q["ssaa"] = int(ssaa)
    if motion_blur is not None or shutter is not None:
        if motion_blur is False:
            q.pop("motion_blur", None)
        else:
            mb = dict(q.get("motion_blur") or {})
            if isinstance(motion_blur, int) and not isinstance(motion_blur, bool):
                mb["samples"] = motion_blur
            if shutter is not None:
                mb["shutter"] = float(shutter)
            q["motion_blur"] = mb
    if dof or fstop is not None or focus is not None or dof_samples is not None:
        d = dict(q.get("dof") or {})
        if fstop is not None:
            d["fstop"] = float(fstop)
        if focus is not None:
            d["focus"] = focus if focus == "auto" else float(focus)
        if dof_samples is not None:
            d["samples"] = int(dof_samples)
        q["dof"] = d
    if sky is not None and sky is not False:
        q["sky"] = {"intensity": float(sky)} if not isinstance(sky, bool) else {}
    if rolloff is not None:
        q["highlight_rolloff"] = bool(rolloff)
    if color is not None or exposure is not None:  # U5a cinema colour
        if color in (False, "off", "none"):
            q.pop("color", None)
        else:
            c = dict(q.get("color") or {})
            if color is not None:
                if str(color).lower() not in COLOR_MODES:
                    raise ValueError(f"unknown colour mode {color!r} (use {', '.join(COLOR_MODES)})")
                c["mode"] = str(color).lower()
            c.setdefault("mode", "neutral")
            if exposure is not None:
                c["exposure"] = "auto" if str(exposure).lower() == "auto" else float(exposure)
            q["color"] = c
    if pathtrace is not None or bounces is not None or denoise is not None:  # U5b path tracing
        if pathtrace is False:
            q.pop("pathtrace", None)
        else:
            pt = dict(q.get("pathtrace") or {})
            if isinstance(pathtrace, int) and not isinstance(pathtrace, bool):
                pt["samples"] = int(pathtrace)
            if bounces is not None:
                pt["bounces"] = int(bounces)
            if denoise is not None:
                pt["denoise"] = bool(denoise)
            q["pathtrace"] = pt
    for k, v in (("ao", ao), ("soft_shadows", soft_shadows), ("smaa", smaa)):  # 0.8.5 render_fx.js
        if v is False:
            q.pop(k, None)
        elif v is not None:
            q[k] = v if isinstance(v, (dict, bool)) else ({"softness": float(v)} if k == "soft_shadows" else True)
    if lut is not None:
        key = normalize_lut(lut)
        if key:
            q["lut"] = key
        else:
            q.pop("lut", None)
    elif isinstance(q.get("lut"), str):
        q["lut"] = normalize_lut(q["lut"])
        if not q["lut"]:
            q.pop("lut")
    return q or None
STAGE_NODE_TYPES = ("RT3DStage", "Spark3DStage")


def _unpack(obj):
    from .stage import rt_unpack_scene_obj
    return rt_unpack_scene_obj(obj)


def load_scene(path, node_id=None):
    """Accepts an .rtvp.json project, a plain / $rtpack scene JSON, or a ComfyUI workflow JSON (first 3D Stage, or `node_id`).
    Returns (scene_dict, source_info)."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict) and data.get("schema") == "rtvp-project/1" and isinstance(data.get("scene"), dict):
        return _unpack(data["scene"]), {"kind": "project", "path": os.path.abspath(path), "name": data.get("name")}
    if isinstance(data, dict) and isinstance(data.get("nodes"), list):
        stages = [n for n in data["nodes"] if isinstance(n, dict) and n.get("type") in STAGE_NODE_TYPES]
        if node_id is not None:
            stages = [n for n in stages if str(n.get("id")) == str(node_id)]
        if not stages:
            raise ValueError(f"no 3D Stage node{' ' + str(node_id) if node_id is not None else ''} in workflow {path}")
        node = stages[0]
        raw = (node.get("widgets_values") or [None])[0]
        scene = _unpack(json.loads(raw) if isinstance(raw, str) else raw)
        return scene, {"kind": "workflow", "path": os.path.abspath(path), "node_id": node.get("id"),
                       "stage_nodes": [n.get("id") for n in data["nodes"] if n.get("type") in STAGE_NODE_TYPES]}
    scene = _unpack(data)
    if not isinstance(scene, dict) or not isinstance(scene.get("objects"), list):
        raise ValueError(f"{path} is neither an RT scene nor a ComfyUI workflow")
    return scene, {"kind": "scene", "path": os.path.abspath(path)}


def prepare_stage_output(scene):
    """Run the scene through 🏛️3D Stage's own `build_stage` (as ComfyUI does before 🎬Shots out): strips the
    studio work-lights, applies Scene Layer visibility and Camera Control packets, adds all_* lists.
    Rendering the raw editor scene instead gives a different image than ComfyUI's Shots out."""
    from .stage import build_stage
    _time_data, stage_out = build_stage(scene)
    return stage_out


def list_shots(scene):
    """Shot Edit entries addressable by Shots out (their camera's qualified name)."""
    shots = scene.get("all_camera_shots") or scene.get("camera_shots") or []
    out = []
    for s in shots:
        if not isinstance(s, dict):
            continue
        out.append({
            "camera": s.get("qualifiedCameraName") or s.get("cameraName"),
            "shot_name": s.get("name"), "start": s.get("start"), "end": s.get("end"),
            "enabled": s.get("enabled", True), "prompt": s.get("compiledCameraPrompt"),
        })
    return out


def output_size(scene, width=None, height=None):
    meta = scene.get("meta") or {}
    src_w = int(meta.get("width") or 640)
    src_h = int(meta.get("height") or 360)
    w = int(width or src_w)
    h = int(height or max(64, int(round(w * src_h / float(src_w)))))
    # the stage clamps to 64..1920 x 64..1080; video encoders want even sizes
    w = max(64, min(1920, w))
    h = max(64, min(1080, h))
    return w - w % 2, h - h % 2


FRAME_WORDS = {"first": "first", "start": "first", "首": "first", "首帧": "first", "mid": "mid", "middle": "mid",
               "中": "mid", "中间": "mid", "中间帧": "mid", "last": "last", "end": "last", "尾": "last", "尾帧": "last"}


def shot_range(scene, shot):
    """(first, last) timeline frame the stage renders for a camera: the span of its enabled Shot Edit shots, cut at
    the scene's last frame (web/js/scene_io.js buildCameraPlan). The camera may be named by its short name too
    ("cam1" for the qualified "rig.cam1" / "rig:cam1", as the stage matches it)."""
    want = str(shot or "")
    rng = [(int(s.get("start") or 0), int(s["end"])) for s in list_shots(scene)
           if s.get("end") is not None and s.get("enabled") is not False
           and want in (s.get("camera"), s.get("shot_name"), re.split(r"[./:]", str(s.get("camera") or ""))[-1])]
    if not rng:
        raise ValueError(f"no enabled Shot Edit shot for camera {shot!r}")
    meta = scene.get("meta") or {}
    total = max(1, int(meta.get("total_frames") or meta.get("end") or 120))  # build_render_request's total_frames
    first = max(0, min(a for a, _ in rng))
    end = min(total, max(first + 1, max(b for _, b in rng)))  # `end` is exclusive (the stage renders start..end-1)
    return first, end - 1


def resolve_frames(spec, scene, shot):
    """0.8.7 single frames: '0,50,100' (also '，' / spaces), a list, or first / mid / last (首 / 中 / 尾) -> sorted
    timeline frames inside the shot. None / '' = the whole shot (None)."""
    if spec is None or spec == "" or spec == []:
        return None
    items = spec if isinstance(spec, (list, tuple)) else str(spec).replace("，", ",").replace("、", ",").replace(" ", ",").split(",")
    first, last = shot_range(scene, shot)
    out = set()
    for it in items:
        t = str(it).strip().lower()
        if not t:
            continue
        word = FRAME_WORDS.get(t)
        if word:
            out.add({"first": first, "mid": (first + last) // 2, "last": last}[word])
            continue
        try:
            f = int(t)
        except ValueError:
            raise ValueError(f"帧号看不懂：{it!r}（用数字，逗号隔开，或 first / mid / last）")
        if not first <= f <= last:
            raise ValueError(f"帧 {f} 不在镜头 {shot} 的范围 {first}–{last} 里")
        out.add(f)
    return sorted(out) or None


def build_render_request(scene, shot, passes=None, width=None, height=None, frame=0, request_id=None, quality=None,
                         frames=None):
    """The render request 🎬Shots out would send for one camera with every output linked (rt_vp/shots.py builds it
    for both hosts). `scene` is a stage output (prepare_stage_output). `frames` (resolve_frames): render only these
    timeline frames of the shot instead of the whole sequence (the stage skips the rest: web/js/scene_io.js)."""
    from .shots import parse_shots_config, build_render_request as _build_shots_request
    meta = scene.get("meta") or {}
    available = [s["camera"] for s in list_shots(scene) if s["camera"]]
    if not shot:
        if not available:
            raise ValueError("scene has no Shot Edit shot")
        shot = available[0]
    w, h = output_size(scene, width, height)
    if frames:
        frame = frames[0]
    groups = parse_shots_config({"groups": [{"camera": shot, "output": True, "frame": int(frame),
                                             "passes": list(passes or ALL_PASSES)}]})
    req, _info = _build_shots_request(
        scene, groups, width=w, height=h,
        total_frames=max(1, int(meta.get("total_frames") or meta.get("end") or 120)),
        fps=max(1, int(meta.get("fps") or 24)), high_quality=True, quality=quality, request_id=request_id)
    if frames:
        req["groups"][0]["frames"] = list(frames)
    return req


def seq_pass_names(request):
    """Pass name of every output sequence: per group one 'frame' row (its first pass) then each pass."""
    names = []
    for g in request["groups"]:
        ps = g.get("passes") or ["shader"]
        names.append(("frame", ps[0]))
        names.extend(("pass", p) for p in ps)
    return names
