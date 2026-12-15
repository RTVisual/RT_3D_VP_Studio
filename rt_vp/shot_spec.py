"""RT 3D VP Studio v0.7.1 — structured shot description computed from the scene probe.

Everything here is measured, not guessed: camera motion comes from the exact per-frame matrices the stage
rendered with, framing from the projected bounding box of the subject. The JSON is the source of truth;
`prompt_en` / `prompt_zh` are only template renderings of it (an LLM node or an agent can rewrite them).
"""
import math

import numpy as np

from .camera_exporters import c2w_from_threejs_elements, focal_mm_full_frame

ENV_TYPES = {"plane", "blockout", "gaussian_splat"}

FRAMING_LEVELS = [  # (min projected height / image height, key, en, zh)
    (3.0, "extreme_close_up", "extreme close-up", "大特写"),
    (1.6, "close_up", "close-up", "特写"),
    (1.0, "medium_close_up", "medium close-up", "近景"),
    (0.6, "medium_shot", "medium shot", "中景"),
    (0.35, "full_shot", "full shot", "全景"),
    (0.15, "wide_shot", "wide shot", "远景"),
    (0.0, "extreme_wide_shot", "extreme wide shot", "大远景"),
]

MOVE_TEXT = {
    "dolly_in": ("dolly in", "推镜头"), "dolly_out": ("dolly out", "拉镜头"),
    "truck_left": ("truck left", "向左横移"), "truck_right": ("truck right", "向右横移"),
    "pedestal_up": ("pedestal up", "升镜头"), "pedestal_down": ("pedestal down", "降镜头"),
    "pan_left": ("pan left", "向左摇"), "pan_right": ("pan right", "向右摇"),
    "tilt_up": ("tilt up", "向上摇"), "tilt_down": ("tilt down", "向下摇"),
    "roll_left": ("roll counter-clockwise", "逆时针滚转"), "roll_right": ("roll clockwise", "顺时针滚转"),
    "zoom_in": ("zoom in", "变焦推进"), "zoom_out": ("zoom out", "变焦拉远"),
    "orbit_left": ("orbit left around the subject", "向左环绕主体"),
    "orbit_right": ("orbit right around the subject", "向右环绕主体"),
    "static": ("static camera", "固定机位"),
}


def _framing(ratio):
    for th, key, en, zh in FRAMING_LEVELS:
        if ratio >= th:
            return {"key": key, "en": en, "zh": zh, "height_ratio": round(float(ratio), 3)}
    return {"key": "extreme_wide_shot", "en": "extreme wide shot", "zh": "大远景", "height_ratio": round(float(ratio), 3)}


def _thirds(x, w):
    r = x / max(1.0, w)
    return "left" if r < 1 / 3 else ("right" if r > 2 / 3 else "center")


def _angle_label(pitch):
    if pitch <= -60:
        return "overhead", "俯拍顶视", "overhead shot"
    if pitch <= -15:
        return "high_angle", "俯拍", "high-angle shot"
    if pitch >= 45:
        return "worms_eye", "极低仰拍", "worm's-eye view"
    if pitch >= 12:
        return "low_angle", "仰拍", "low-angle shot"
    return "eye_level", "平视", "eye-level shot"


def _yaw_pitch_roll(R):
    """Camera forward = -Z column (OpenGL). yaw around world Y, pitch above horizon, roll around forward."""
    fwd = -R[:, 2]
    yaw = math.degrees(math.atan2(-fwd[0], -fwd[2]))  # 0 = looking down -Z, positive = turning left
    pitch = math.degrees(math.asin(max(-1.0, min(1.0, fwd[1]))))
    up = R[:, 1]
    right_flat = np.cross(fwd, np.array([0.0, 1.0, 0.0]))
    if np.linalg.norm(right_flat) < 1e-6:
        roll = 0.0
    else:
        right_flat /= np.linalg.norm(right_flat)
        up_ref = np.cross(right_flat, fwd)
        roll = math.degrees(math.atan2(float(np.dot(up, right_flat)), float(np.dot(up, up_ref))))
    return yaw, pitch, roll


def _wrap(a):
    return (a + 180.0) % 360.0 - 180.0


def choose_subject(frames, target_id=None):
    """Aim target if visible, else the character with the largest average screen area, else largest visible prop."""
    stats = {}
    for fr in frames:
        for o in fr.get("objects") or []:
            st = stats.setdefault(o["id"], {"obj": o, "area": 0.0, "vis": 0, "is_char": False})
            if o.get("visible") and o.get("bbox"):
                b = o["bbox"]
                st["area"] += max(0.0, (b[2] - b[0]) * (b[3] - b[1]))
                st["vis"] += 1
        for p in fr.get("people") or []:
            if p.get("object_id") in stats:
                stats[p["object_id"]]["is_char"] = True
    if target_id and target_id in stats and stats[target_id]["vis"] > 0:
        return target_id
    chars = [k for k, v in stats.items() if v["is_char"] and v["vis"] > 0]
    if chars:
        return max(chars, key=lambda k: stats[k]["area"])
    props = [k for k, v in stats.items() if v["vis"] > 0 and str(v["obj"].get("type")) not in ENV_TYPES and not str(v["obj"].get("id", "")).startswith("blockout_")]
    return max(props, key=lambda k: stats[k]["area"]) if props else None


def _obj_at(frame, oid):
    for o in frame.get("objects") or []:
        if o["id"] == oid:
            return o
    return None


def _projected_height_ratio(o, H):
    rb = o.get("bbox_raw") or o.get("bbox")
    if not rb:
        return 0.0
    return max(0.0, (rb[3] - rb[1]) / max(1.0, H))


def classify_movement(c2ws, fovs, subject_dist, subject_dist_end=None):
    """Translation is measured in a level, yaw-only frame of the first camera (so a tilted camera does not turn
    a forward move into 'pedestal'); dolly is judged by the change of distance to the subject when known."""
    first, last = c2ws[0], c2ws[-1]
    R0 = first[:3, :3]
    d_world = last[:3, 3] - first[:3, 3]
    fwd_h = -R0[:, 2].copy()
    fwd_h[1] = 0.0
    if np.linalg.norm(fwd_h) < 1e-6:  # looking straight down/up: use camera up as forward reference
        fwd_h = R0[:, 1].copy()
        fwd_h[1] = 0.0
    fwd_h /= max(1e-9, np.linalg.norm(fwd_h))
    right_h = np.cross(fwd_h, np.array([0.0, 1.0, 0.0]))
    right, up, fwd = float(np.dot(d_world, right_h)), float(d_world[1]), float(np.dot(d_world, fwd_h))
    if subject_dist is not None and subject_dist_end is not None:
        fwd = float(subject_dist - subject_dist_end)  # positive = got closer to the subject
    y0, p0, r0 = _yaw_pitch_roll(R0)
    y1, p1, r1 = _yaw_pitch_roll(last[:3, :3])
    dyaw, dpitch, droll = _wrap(y1 - y0), p1 - p0, _wrap(r1 - r0)
    dfov = float(fovs[-1] - fovs[0])
    ref = max(0.3, 0.06 * (subject_dist or 3.0))
    moves = []
    is_orbit = abs(right) > ref and abs(dyaw) > 8 and (right > 0) == (dyaw > 0)
    if is_orbit:
        moves.append({"type": "orbit_right" if right > 0 else "orbit_left", "amount": round(abs(dyaw), 1), "unit": "deg"})
    else:
        if abs(right) > ref:
            moves.append({"type": "truck_right" if right > 0 else "truck_left", "amount": round(abs(right), 3), "unit": "m"})
        if abs(dyaw) > 3:
            moves.append({"type": "pan_left" if dyaw > 0 else "pan_right", "amount": round(abs(dyaw), 1), "unit": "deg"})
    if abs(fwd) > ref:
        moves.append({"type": "dolly_in" if fwd > 0 else "dolly_out", "amount": round(abs(fwd), 3), "unit": "m"})
    if abs(up) > ref:
        moves.append({"type": "pedestal_up" if up > 0 else "pedestal_down", "amount": round(abs(up), 3), "unit": "m"})
    if abs(dpitch) > 3:
        moves.append({"type": "tilt_up" if dpitch > 0 else "tilt_down", "amount": round(abs(dpitch), 1), "unit": "deg"})
    if abs(droll) > 3:
        moves.append({"type": "roll_left" if droll > 0 else "roll_right", "amount": round(abs(droll), 1), "unit": "deg"})
    if abs(dfov) > 2:
        moves.append({"type": "zoom_in" if dfov < 0 else "zoom_out", "amount": round(abs(dfov), 1), "unit": "deg_fov"})
    if not moves:
        moves.append({"type": "static", "amount": 0, "unit": ""})
    path_len = float(sum(np.linalg.norm(c2ws[i + 1][:3, 3] - c2ws[i][:3, 3]) for i in range(len(c2ws) - 1)))
    return moves, {"translation_m": {"right": round(right, 4), "up": round(up, 4), "toward_subject_or_forward": round(fwd, 4)},
                   "yaw_deg": round(dyaw, 2), "pitch_deg": round(dpitch, 2), "roll_deg": round(droll, 2),
                   "fov_delta_deg": round(dfov, 2), "path_length_m": round(path_len, 4)}


def _build_segment(probe, frames, shot_name="", camera_target_id=None):
    if not frames:
        return {}
    W, H, fps = int(probe.get("width", 1280)), int(probe.get("height", 720)), int(probe.get("fps", 24))
    c2ws = [c2w_from_threejs_elements(f["c2w_gl"]) for f in frames]
    fovs = [float(f.get("fov", 50)) for f in frames]
    subj_id = choose_subject(frames, camera_target_id)
    subj0 = _obj_at(frames[0], subj_id) if subj_id else None
    subj1 = _obj_at(frames[-1], subj_id) if subj_id else None
    subj_dist = float(subj0["depth"]) if subj0 else None
    subj_dist_end = float(subj1["depth"]) if subj1 else None
    moves, motion = classify_movement(c2ws, fovs, subj_dist, subj_dist_end)
    duration = len(frames) / max(1, fps)
    speed_ms = motion["path_length_m"] / max(1e-6, duration)
    speed = "slow" if speed_ms < 0.4 and abs(motion["yaw_deg"]) / max(duration, 1e-6) < 10 else ("fast" if speed_ms > 2.0 else "medium")
    yaw0, pitch0, roll0 = _yaw_pitch_roll(c2ws[0][:3, :3])
    a_key, a_zh, a_en = _angle_label(pitch0)
    spec = {
        "schema": "rt-shot-spec/1",
        "shot": shot_name,
        "camera": frames[0].get("camera_name"),
        "frames": {"start": frames[0]["frame"], "end": frames[-1]["frame"] + 1, "count": len(frames)},
        "fps": fps,
        "duration_s": round(duration, 3),
        "resolution": [W, H],
        "lens": {
            "fov_v_start": round(fovs[0], 2), "fov_v_end": round(fovs[-1], 2),
            "focal_mm_ff_start": round(focal_mm_full_frame(fovs[0]), 1),
            "focal_mm_ff_end": round(focal_mm_full_frame(fovs[-1]), 1),
        },
        "camera_height_m": round(float(c2ws[0][1, 3]), 3),
        "angle": {"key": a_key, "pitch_deg": round(pitch0, 2), "en": a_en, "zh": a_zh},
        "dutch_deg": round(roll0, 2),
        "movement": moves,
        "motion": motion,
        "speed": speed,
        "subject": None,
        "subjects": [],
    }
    if subj0:
        f0 = _framing(_projected_height_ratio(subj0, H))
        f1 = _framing(_projected_height_ratio(subj1, H)) if subj1 else f0
        spec["subject"] = {
            "id": subj_id, "name": subj0.get("name"), "prompt": subj0.get("prompt") or "",
            "framing_start": f0, "framing_end": f1,
            "screen_position_start": _thirds(subj0["center"][0], W),
            "screen_position_end": _thirds(subj1["center"][0], W) if subj1 else None,
            "distance_m_start": round(float(subj0["depth"]), 3),
        }
    # all subjects visible in the shot (for regional prompts / masks)
    seen = {}
    for fr in frames:
        for o in fr.get("objects") or []:
            if not o.get("visible"):
                continue
            s = seen.setdefault(o["id"], {"id": o["id"], "name": o.get("name"), "type": o.get("type"), "prompt": o.get("prompt") or "",
                                          "color": o.get("color"), "visible_frames": 0, "first_bbox_norm": None})
            s["visible_frames"] += 1
            if s["first_bbox_norm"] is None and o.get("bbox"):
                b = o["bbox"]
                s["first_bbox_norm"] = [round(b[0] / W, 4), round(b[1] / H, 4), round(b[2] / W, 4), round(b[3] / H, 4)]
    spec["subjects"] = sorted(seen.values(), key=lambda s: -s["visible_frames"])
    spec["prompt_en"], spec["prompt_zh"] = render_prompts(spec)
    spec["regional_prompts"] = [
        {"name": s["name"], "prompt": s["prompt"] or s["name"], "bbox_norm": s["first_bbox_norm"], "color": s["color"]}
        for s in spec["subjects"] if s.get("first_bbox_norm") and (s["prompt"] or str(s.get("type")) not in ENV_TYPES)
    ]
    return spec


def build_shot_spec(probe, shot_name="", camera_target_id=None, lang_default="en"):
    """One spec per output sequence. Sequences that cut between cameras get one segment per camera run
    (motion is never measured across a cut); the top level mirrors the first segment for convenience."""
    frames = probe.get("frames") or []
    if not frames:
        return {}
    runs = []
    for fr in frames:
        if not runs or runs[-1][-1].get("camera_id") != fr.get("camera_id") or fr["frame"] != runs[-1][-1]["frame"] + 1:
            runs.append([fr])
        else:
            runs[-1].append(fr)
    segments = [_build_segment(probe, r, shot_name=shot_name, camera_target_id=camera_target_id) for r in runs]
    top = dict(segments[0])
    top["frames"] = {"start": frames[0]["frame"], "end": frames[-1]["frame"] + 1, "count": len(frames)}
    top["duration_s"] = round(len(frames) / max(1, int(probe.get("fps", 24))), 3)
    top["cuts"] = len(segments) - 1
    if len(segments) > 1:
        top["segments"] = segments
        top["prompt_en"] = " Cut to: ".join(seg["prompt_en"] for seg in segments)
        top["prompt_zh"] = " 切至：".join(seg["prompt_zh"] for seg in segments)
        seen, merged = set(), []
        for seg in segments:
            for rp in seg.get("regional_prompts", []):
                if rp["name"] not in seen:
                    seen.add(rp["name"])
                    merged.append(rp)
        top["regional_prompts"] = merged
    return top


def render_prompts(spec):
    moves = [m["type"] for m in spec.get("movement", [])]
    mv_en = ", ".join(MOVE_TEXT[m][0] for m in moves if m in MOVE_TEXT)
    mv_zh = "，".join(MOVE_TEXT[m][1] for m in moves if m in MOVE_TEXT)
    speed_en = {"slow": "slow", "medium": "steady", "fast": "fast"}[spec.get("speed", "medium")]
    speed_zh = {"slow": "缓慢", "medium": "平稳", "fast": "快速"}[spec.get("speed", "medium")]
    lens = spec["lens"]
    lens_en = f"{lens['focal_mm_ff_start']:.0f}mm lens"
    lens_zh = f"{lens['focal_mm_ff_start']:.0f}mm 焦段"
    subj = spec.get("subject")
    if subj:
        who = subj.get("prompt") or subj.get("name") or "the subject"
        fr = subj["framing_start"]
        en = f"{fr['en'].capitalize()} of {who}, {spec['angle']['en']}, {speed_en} {mv_en}, {lens_en}."
        zh = f"{fr['zh']}，{who}，{spec['angle']['zh']}，{speed_zh}{mv_zh}，{lens_zh}。"
        if subj["framing_end"]["key"] != fr["key"]:
            en = en[:-1] + f", ending on a {subj['framing_end']['en']}."
            zh = zh[:-1] + f"，结束于{subj['framing_end']['zh']}。"
    else:
        en = f"{spec['angle']['en'].capitalize()}, {speed_en} {mv_en}, {lens_en}."
        zh = f"{spec['angle']['zh']}，{speed_zh}{mv_zh}，{lens_zh}。"
    others = [s for s in spec.get("subjects", []) if s.get("prompt") and (not subj or s["id"] != subj["id"])]
    if others:
        en = en[:-1] + ". Also in frame: " + "; ".join(f"{s['prompt']} ({s['name']})" for s in others[:6]) + "."
        zh = zh[:-1] + "。画面中还有：" + "；".join(f"{s['prompt']}（{s['name']}）" for s in others[:6]) + "。"
    return en, zh


def ati_tracks(probe, object_ids=None, include_static=False):
    """Per-object 2D centre tracks, one {"x","y"} per frame in output pixels (ATI / spline-editor style),
    plus visibility. Static objects (screen motion < 1px) are skipped unless include_static."""
    frames = probe.get("frames") or []
    tracks = {}
    for fr in frames:
        for o in fr.get("objects") or []:
            if object_ids and o["id"] not in object_ids and o.get("name") not in object_ids:
                continue
            t = tracks.setdefault(o["id"], {"id": o["id"], "name": o.get("name"), "points": [], "visible": []})
            t["points"].append({"x": float(o["center"][0]), "y": float(o["center"][1])})
            t["visible"].append(bool(o.get("visible")))
    out = []
    for t in tracks.values():
        xs = [p["x"] for p in t["points"]]
        ys = [p["y"] for p in t["points"]]
        moved = (max(xs) - min(xs) + max(ys) - min(ys)) > 1.0 if xs else False
        if moved or include_static:
            out.append(t)
    return out
