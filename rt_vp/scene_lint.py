"""RT 3D VP Studio kernel — scene check-up ("场景体检", 0.8.2). Both hosts, MCP and the studio use it.

lint(scene, resolve_asset=None) -> {"issues": [{level, code, message, ids, hint}], "counts": {...}}
levels: error (the render will be wrong), warn (probably not what you want), info (worth knowing).

Checks (on the editor scene, the same document both hosts save):
  dup_object_id         two objects share an id (agent batches with reused ids)                       error
  path_missing          an object / camera follows a path curve that does not exist                   error
  shot_camera_missing   a Shot Edit shot points at a camera that is not in the scene                  error
  shot_range            a shot ends before it starts, or lies outside the timeline                    warn
  dup_shot_name         two tracks of the same camera share a name (segments of one track count once)  warn
  shot_track_overlap    two segments on one Shot Edit track overlap (0.8.4: a track is a sequence)     error
  shot_mix_rule         a Mix inside one track, or between two cameras (cameras exchange data only
                        through Imp Cam; Mix joins two tracks of the same camera)                     warn
  camera_extra_track    a camera has more than one main track (extra tracks come only from Imp Cam)   warn
  camera_no_track       a camera without a Shot Edit track: "All Cameras" skips it; opening Shot Edit
                        in the studio gives it one                                                    info
  no_lights             no enabled scene light: renders only have the studio work-lights, which
                        🎬Shots out / rtvp render strip -> dark frames                                warn
  missing_asset         a model file the stage cannot find (rendered without it)                      warn
  static_camera_prompt  the shot prompt describes camera motion but the camera does not move
                        (no path, no keyframes, no Camera Control packet)                             warn
  disabled_shot         a shot is disabled (not rendered by "All Cameras")                            info
  curve_unbound         a path curve nothing follows                                                  info
  camera_packet         a shot's motion comes from a ComfyUI Camera Control node (embedded packet):
                        it renders the same in both hosts, but is edited only in ComfyUI               info
  baked_items           objects / shots baked from the ComfyUI graph (S2, rt_vp/bake.py): back in ComfyUI
                        with that input still connected, the upstream version wins                    info
  upstream_unbaked      upstream items still flagged (stage_in / external model / upstream shot): a
                        render without the graph drops them — open the project in the studio to bake  warn
"""
import re

MOTION_WORDS = re.compile(r"orbit|dolly|pan(?:ning)?\b|tilt|truck|track(?:ing)?|crane|pedestal|push[- ]?in|pull[- ]?out|"
                          r"zoom|arc|path trajectory|handheld|shake|环绕|推|拉|摇|移|跟|升降|俯仰|轨迹|手持", re.I)
STATIC_WORDS = re.compile(r"static|locked[- ]off|固定|静止", re.I)
LEVELS = ("error", "warn", "info")


def _issue(level, code, message, ids=None, hint=None):
    d = {"level": level, "code": code, "message": message}
    if ids:
        d["ids"] = [str(i) for i in ids]
    if hint:
        d["hint"] = hint
    return d


def _cameras(scene):
    cams = {}
    for c in scene.get("cameras") or []:
        if isinstance(c, dict) and c.get("id"):
            cams[c["id"]] = c
    for o in scene.get("objects") or []:
        if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref") and o.get("id"):
            cams.setdefault(o["id"], o)
    return cams


def _has_keys(o):
    kf = o.get("keyframes")
    if isinstance(kf, dict) and any(isinstance(v, list) and len(v) > 1 for v in kf.values()):
        return True
    tr = o.get("keyframeTracks")
    return bool(isinstance(tr, list) and tr)


def lint(scene, resolve_asset=None, host=None):
    if not isinstance(scene, dict):
        return {"issues": [_issue("error", "no_scene", "没有场景数据")], "counts": {"error": 1, "warn": 0, "info": 0}}
    issues = []
    objs = [o for o in scene.get("objects") or [] if isinstance(o, dict)]
    curves = {c.get("curveId"): c for c in scene.get("path_curves") or [] if isinstance(c, dict) and c.get("curveId")}
    cams = _cameras(scene)
    shots = [s for s in scene.get("camera_shots") or [] if isinstance(s, dict)]
    meta = scene.get("meta") or {}

    # ids
    seen, dups = {}, []
    for o in objs:
        oid = o.get("id")
        if oid in seen and oid not in dups:
            dups.append(oid)
        seen[oid] = True
    if dups:
        issues.append(_issue("error", "dup_object_id", f"{len(dups)} 个物体 id 重复：{', '.join(map(str, dups[:8]))}", dups,
                             "改名或删掉重复的物体；智能体批量 add_object 时每个物体要用不同的 id"))

    # paths
    followed = set()
    for o in list(objs) + [c for c in cams.values() if c not in objs]:
        pid = o.get("pathCurveId")
        if pid:
            followed.add(pid)
            if pid not in curves:
                issues.append(_issue("error", "path_missing", f"{o.get('name') or o.get('id')} 跟随的路径曲线 {pid} 不存在",
                                     [o.get("id")], "重新绑定路径，或解除绑定"))
    for cid, c in curves.items():
        if cid not in followed and not c.get("targetCameraId") and not c.get("targetObjectId"):
            issues.append(_issue("info", "curve_unbound", f"路径曲线“{c.get('name') or cid}”没有绑定任何物体或相机", [cid],
                                 "用不到的话可以删掉"))

    # lights
    lights = [o for o in objs if o.get("type") == "light" and o.get("enabled", True) is not False and not o.get("hiddenBySceneLayer")]
    env = scene.get("environment") if isinstance(scene.get("environment"), dict) else {}
    env_lit = env.get("background") in ("sky", "image") and float(env.get("lighting", 1) or 0) > 0
    if not lights and not env_lit:
        issues.append(_issue("warn", "no_lights", "场景里没有开着的灯：出片时会去掉工作室补光，画面会很暗",
                             hint="加一盏太阳光或环境光（编辑器里的“工作室补光”不会进成片）"))

    # assets
    if resolve_asset:
        miss = []
        for o in objs:
            mf = o.get("modelFile") or o.get("fileName")
            if mf and not str(mf).startswith(("http://", "https://", "/rt_3d_vp/")):
                try:
                    if not resolve_asset(mf):
                        miss.append((o.get("id"), mf))
                except Exception:
                    pass
        if miss:
            issues.append(_issue("warn", "missing_asset", f"{len(miss)} 个模型文件找不到：" + "；".join(f"{i}（{m}）" for i, m in miss[:5]),
                                 [i for i, _ in miss], "把文件放回 input/3d_assets，或重新导入"))

    # shots
    names = {}
    t_start = int(meta.get("start", meta.get("start_frame", 0)) or 0)
    t_end = int(meta.get("end", meta.get("end_frame", meta.get("total_frames", 0))) or 0)
    for s in shots:
        label = s.get("name") or s.get("id")
        cam_id, cam_name = s.get("cameraId"), s.get("qualifiedCameraName") or s.get("cameraName")
        names.setdefault(label, []).append(s)
        if cam_id and cam_id not in cams and not any((c.get("name") == cam_name) for c in cams.values()):
            issues.append(_issue("error", "shot_camera_missing", f"镜头“{label}”用的相机 {cam_name or cam_id} 不在场景里", [s.get("id")],
                                 "在 Shot Edit 里给这个镜头换一台相机，或删掉镜头"))
        try:
            st, en = int(s.get("start") or 0), int(s.get("end") or 0)
        except (TypeError, ValueError):
            st, en = 0, 0
        if en <= st:
            issues.append(_issue("warn", "shot_range", f"镜头“{label}”的结束帧 {en} 不大于开始帧 {st}", [s.get("id")]))
        elif t_end and (st < t_start or en > t_end):
            issues.append(_issue("warn", "shot_range", f"镜头“{label}”（{st}–{en}）超出了时间线（{t_start}–{t_end}）", [s.get("id")],
                                 "超出部分不会被渲染"))
        if s.get("enabled") is False:
            issues.append(_issue("info", "disabled_shot", f"镜头“{label}”已停用，“All Cameras”出片时会跳过它", [s.get("id")]))
        pk = [p for p in s.get("embeddedControlPackets") or [] if isinstance(p, dict)]
        moving_pk = [p for p in pk if (p.get("motion_script") or "reset") not in ("reset", "reset (重置)") or p.get("channels")]
        comfy_pk = [p for p in moving_pk if p.get("node_id") != "studio"]  # S4: studio motion is edited in the studio
        if comfy_pk:
            p = comfy_pk[0]
            issues.append(_issue("info", "camera_packet",
                                 f"镜头“{label}”的运镜来自 ComfyUI 的 Camera Control 节点（节点 {p.get('node_id', '?')}，{p.get('motion_script')}）："
                                 "两边出片效果相同，但只能在 ComfyUI 里修改", [s.get("id")]))
        cam = cams.get(cam_id) or next((c for c in cams.values() if c.get("name") == cam_name), None)
        prompt = s.get("compiledCameraPrompt") or ""
        if cam and prompt and MOTION_WORDS.search(prompt) and not STATIC_WORDS.search(prompt):
            moves = bool(cam.get("pathCurveId")) or _has_keys(cam) or bool(moving_pk) or (cam.get("aimMode") == "look_at" and cam.get("targetObjectId"))
            if not moves:
                issues.append(_issue("warn", "static_camera_prompt",
                                     f"镜头“{label}”的提示词写着运镜（{MOTION_WORDS.search(prompt).group(0)}），但相机 {cam_name} 没有路径、关键帧或运镜包",
                                     [s.get("id"), cam.get("id")], "给相机加运动，或在 Shot Edit 里改提示词"))
    # S2 (0.8.2): content baked from / still flagged by the ComfyUI graph
    baked_o = [o for o in objs if isinstance(o, dict) and isinstance(o.get("baked"), dict)]
    baked_s = [s for s in shots if isinstance(s, dict) and isinstance(s.get("baked"), dict)]
    if baked_o or baked_s:
        nodes = sorted({str((x.get("baked") or {}).get("node")) for x in baked_o + baked_s if (x.get("baked") or {}).get("node")})
        issues.append(_issue("info", "baked_items",
                             f"{len(baked_o)} 个物体、{len(baked_s)} 个镜头是从 ComfyUI 节点图烘焙来的（{', '.join(nodes) or '来源未记录'}）："
                             "在这里可以照常渲染和修改；回到 ComfyUI 时，如果那条输入还连着，会以上游为准",
                             [x.get("id") for x in baked_o + baked_s][:50]))
    flagged = [o for o in objs if isinstance(o, dict) and (o.get("isFromSceneIn") or o.get("isExternalConnected"))]
    flagged_s = [s for s in shots if isinstance(s, dict) and s.get("isFromStageIn")]
    if (flagged or flagged_s) and host != "comfyui":  # in ComfyUI the graph is there: normal
        issues.append(_issue("warn", "upstream_unbaked",
                             f"{len(flagged)} 个物体、{len(flagged_s)} 个镜头还标着来自 ComfyUI 上游：不连节点图出片时会被去掉",
                             [x.get("id") for x in flagged + flagged_s][:50],
                             "在独立工作室打开这个项目（会自动烘焙），或在 ComfyUI 里点“在独立工作室打开”"))
    # 0.8.4: names only need to be unique per camera (shot folders are per camera); one track's segments count once
    for n, lst in names.items():
        per_cam = {}
        for x in lst:
            per_cam.setdefault(x.get("cameraId") or x.get("cameraName"), {}).setdefault(x.get("rowId") or x.get("id"), x)
        for cam_key, rows in per_cam.items():
            if len(rows) > 1:
                rl = list(rows.values())
                issues.append(_issue("warn", "dup_shot_name", f"相机 {rl[0].get('cameraName') or cam_key} 有 {len(rl)} 条轨道都叫“{n}”",
                                     [x.get("id") for x in rl], "在 Shot Edit 里改成不同的名字，出片文件夹和提示词更好区分"))

    # 0.8.4 Shot Edit tracks: a track is a sequence of segments; Mix only between two tracks of one camera
    by_id = {s.get("id"): s for s in shots if s.get("id")}
    rows = {}
    for s in shots:
        rows.setdefault(s.get("rowId") or s.get("id"), []).append(s)

    def _rng(s):
        try:
            return int(s.get("start") or 0), int(s.get("end") or 0)
        except (TypeError, ValueError):
            return 0, 0
    for rk, segs in rows.items():
        segs = sorted(segs, key=lambda x: _rng(x))
        for a, b in zip(segs, segs[1:]):
            (a0, a1), (b0, b1) = _rng(a), _rng(b)
            if b0 < a1:
                issues.append(_issue("error", "shot_track_overlap",
                                     f"同一条轨道上的片段“{a.get('name') or a.get('id')}”（{a0}–{a1}）和“{b.get('name') or b.get('id')}”（{b0}–{b1}）重叠",
                                     [a.get("id"), b.get("id")], "在 Shot Edit 里缩短其中一个片段，让它们首尾相接"))
    seen_mix = set()
    for s in shots:
        links = [l for l in s.get("mixLinks") or [] if isinstance(l, dict)]
        if not links and s.get("mixPartnerId"):
            links = [{"partnerId": s.get("mixPartnerId")}]
        for l in links:
            p = by_id.get(l.get("partnerId"))
            if not p:
                continue
            key = tuple(sorted((str(s.get("id")), str(p.get("id")))))
            if key in seen_mix:
                continue
            seen_mix.add(key)
            if (s.get("rowId") or s.get("id")) == (p.get("rowId") or p.get("id")):
                issues.append(_issue("warn", "shot_mix_rule", f"“{s.get('name')}”和“{p.get('name')}”在同一条轨道上做了 Mix",
                                     [s.get("id"), p.get("id")], "同一条轨道的片段首尾相接即可；转场放在 Imp Cam 导入的另一条轨道上"))
            elif s.get("cameraId") and p.get("cameraId") and s.get("cameraId") != p.get("cameraId"):
                issues.append(_issue("warn", "shot_mix_rule", f"“{s.get('name')}”和“{p.get('name')}”属于不同相机却做了 Mix",
                                     [s.get("id"), p.get("id")], "先用 Imp Cam 把一台相机导入另一台，再在同一台相机的两条轨道之间 Mix"))
    main_rows = {}
    for s in shots:
        if s.get("isImportedCameraShot") or s.get("isFromStageIn") or not s.get("cameraId"):
            continue
        main_rows.setdefault(s["cameraId"], set()).add(s.get("rowId") or s.get("id"))
    for cid, rks in main_rows.items():
        if len(rks) > 1:
            cname = (cams.get(cid) or {}).get("name") or cid
            issues.append(_issue("warn", "camera_extra_track", f"相机 {cname} 有 {len(rks)} 条主轨（每台相机只应有一条，其余轨道应来自 Imp Cam）",
                                 [s.get("id") for s in shots if s.get("cameraId") == cid and (s.get("rowId") or s.get("id")) in rks][:20],
                                 "把多余主轨上的片段挪到主轨的空档里，或删掉"))
    with_track = {s.get("cameraId") for s in shots if s.get("cameraId") and not s.get("isImportedCameraShot")}
    with_track |= {s.get("cameraName") for s in shots if s.get("cameraName") and not s.get("isImportedCameraShot")}
    no_track = [c for cid, c in cams.items() if cid not in with_track and c.get("name") not in with_track]
    if no_track and shots:
        issues.append(_issue("info", "camera_no_track",
                             f"{len(no_track)} 台相机还没有 Shot Edit 轨道（{', '.join(str(c.get('name') or c.get('id')) for c in no_track[:6])}）：“All Cameras”出片会跳过它们",
                             [c.get("id") for c in no_track][:20], "在工作室里打开 Shot Edit 会自动给每台相机加一条轨道"))

    order = {lv: i for i, lv in enumerate(LEVELS)}
    issues.sort(key=lambda d: order.get(d["level"], 9))
    counts = {lv: sum(1 for d in issues if d["level"] == lv) for lv in LEVELS}
    return {"issues": issues, "counts": counts}
