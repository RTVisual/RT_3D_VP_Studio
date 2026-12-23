"""RT 3D VP Studio kernel — compact views of the live stage for agents (both hosts).

The full stage summary (server_core.summarize_scene_dict_for_agent) plus the colour-pass map is 100+ KB for a real scene
(156 objects: ~125 KB), and every live command echoed all of it. MCP clients cap a tool result well below that, so an
agent could not read its own stage or see a preview. `detail=summary` returns:

  counts        objects by type, lights, cameras, curves, shots, layers, colour-map entries
  objects       one compact row per object: id, type, pos (2 decimals), plus name / path / keyframes / light / model only
                when they say something; `query` (substring of id or name) and `ids` narrow the list, `limit` caps it
  details       full rows for the objects named in `ids` (or touched by the ops of a live command)
  cameras, path_curves (no control points), camera_shots (prompt cut to 200 chars), scene_layers

`detail=full` is the previous payload, unchanged (rt_ctl.py and older clients use it).
"""

DETAILS = ("summary", "full")
_PROMPT_CHARS = 200


def _r(v, nd=2):
    try:
        return [round(float(x), nd) for x in v]
    except Exception:
        return v


def _obj_row(o):
    row = {"id": o.get("id"), "type": o.get("type"), "pos": _r(o.get("pos") or [0, 0, 0])}
    if o.get("name") and o.get("name") != o.get("id"):
        row["name"] = o["name"]
    if o.get("pathCurveId"):
        row["path"] = o["pathCurveId"]
    if o.get("keyframeCounts"):
        row["keys"] = o["keyframeCounts"]
    if o.get("type") == "light":
        row["light"] = o.get("lightType")
        row["intensity"] = o.get("intensity")
        if o.get("enabled") is False:
            row["enabled"] = False
    if o.get("modelFile"):
        row["model"] = o["modelFile"]
    if o.get("blockoutType"):
        row["blockout"] = o["blockoutType"]
    return row


def _layer_row(layer, query=None, ids=None):
    """Layer without its member list (a count instead); members only when the caller narrowed the objects."""
    row = {k: v for k, v in layer.items() if k not in ("objectIds", "objects", "members")}
    members = layer.get("objectIds") or layer.get("objects") or layer.get("members")
    if isinstance(members, list):
        row["object_count"] = len(members)
        if query or ids:
            want = {str(i) for i in (ids or [])}
            q = (query or "").lower()
            row["objects"] = [m for m in members if (q and q in str(m).lower()) or str(m) in want]
    return row


def _match(o, q):
    q = q.lower()
    return q in str(o.get("id") or "").lower() or q in str(o.get("name") or "").lower()


def compact_stage(stage, detail="summary", query=None, ids=None, limit=300, touched=None, color_map_entries=None):
    """`stage`: summarize_scene_dict_for_agent output. Returns it unchanged for detail=full."""
    if detail == "full" or not isinstance(stage, dict):
        return stage
    objs = [o for o in stage.get("objects") or [] if isinstance(o, dict)]
    by_type = {}
    for o in objs:
        by_type[o.get("type") or "?"] = by_type.get(o.get("type") or "?", 0) + 1
    sel = objs
    if query:
        sel = [o for o in sel if _match(o, query)]
    ids = [str(i) for i in (ids or []) if i is not None]
    if ids:
        idset = set(ids)
        sel = [o for o in sel if str(o.get("id")) in idset or str(o.get("name")) in idset]
    limit = max(0, int(limit if limit is not None else 300))
    shots = []
    for s in stage.get("camera_shots") or []:
        if not isinstance(s, dict):
            continue
        p = s.get("compiledCameraPrompt") or s.get("prompt") or ""
        shots.append({"id": s.get("id"), "name": s.get("name"), "camera": s.get("cameraName") or s.get("cameraId"),
                      "camera_id": s.get("cameraId"), "start": s.get("start"), "end": s.get("end"),
                      "enabled": s.get("enabled", True),
                      "prompt": (p[:_PROMPT_CHARS] + "…") if len(p) > _PROMPT_CHARS else p})
    curves = []
    for c in stage.get("path_curves") or []:
        if not isinstance(c, dict):
            continue
        cc = {k: v for k, v in c.items() if k not in ("controlPoints", "points", "samples", "handles")}
        n = c.get("controlPoints") or c.get("points")
        if isinstance(n, list):
            cc["point_count"] = len(n)
        curves.append(cc)
    cams = []
    for c in stage.get("cameras") or []:
        if not isinstance(c, dict):
            continue
        cc = {k: v for k, v in c.items() if k not in ("keyframeTracks",)}
        for k in ("pos", "rot"):
            if k in cc:
                cc[k] = _r(cc[k])
        if c.get("keyframeTracks"):
            cc["keyframe_tracks"] = len(c["keyframeTracks"])
        cams.append(cc)
    want_details = set(ids) | set(str(t) for t in (touched or []))
    out = {
        "detail": "summary",
        "node_id": stage.get("node_id"),
        "meta": stage.get("meta"),
        "counts": {"objects": len(objs), "by_type": by_type, "cameras": len(cams), "path_curves": len(curves),
                   "camera_shots": len(shots), "scene_layers": len(stage.get("scene_layers") or []),
                   "audio_tracks": len(stage.get("audio_tracks") or []),
                   **({"color_map_entries": color_map_entries} if color_map_entries is not None else {})},
        "objects": [_obj_row(o) for o in sel[:limit]],
        "cameras": cams,
        "path_curves": curves,
        "camera_shots": shots,
        "scene_layers": [_layer_row(l, query, ids) for l in stage.get("scene_layers") or [] if isinstance(l, dict)],
        "audio_tracks": stage.get("audio_tracks") or [],  # 0.8.7 set_audio / bake_module_audio
        "environment": stage.get("environment"),
        "render_profile": stage.get("render_profile"),
    }
    if len(sel) > limit:
        out["objects_truncated"] = {"shown": limit, "matching": len(sel),
                                    "hint": "narrow with query=<part of id/name> or ids=[...], or raise limit"}
    if query or ids:
        out["filter"] = {**({"query": query} if query else {}), **({"ids": ids} if ids else {})}
    if want_details:
        out["details"] = [o for o in objs if str(o.get("id")) in want_details or str(o.get("name")) in want_details]
    return out


def touched_ids(applied_ops):
    """Object / camera ids named by the applied ops of a live command (for `details`)."""
    ids = []
    for op in applied_ops or []:
        if not isinstance(op, dict):
            continue
        for k in ("id", "target", "object_id", "camera_id"):
            v = op.get(k)
            if isinstance(v, str) and v and v not in ids:
                ids.append(v)
    return ids


def compact_live_state(resp, detail="summary", query=None, ids=None, limit=300, color_map=False):
    """/rt_3d_vp/live_state response -> compact form (detail=summary)."""
    if detail == "full" or not isinstance(resp, dict) or not isinstance(resp.get("stage"), dict):
        return resp
    stage = resp["stage"]
    cmap = stage.get("color_pass_map") or {}
    out = {k: v for k, v in resp.items() if k != "stage"}
    out["stage"] = compact_stage(stage, detail, query=query, ids=ids, limit=limit, color_map_entries=len(cmap))
    if color_map:
        out["stage"]["color_pass_map"] = {k: v.get("colorPassHex") if isinstance(v, dict) else v for k, v in cmap.items()}
    return out


def compact_command_result(out, detail="summary"):
    """/rt_3d_vp/live_command response -> compact form: counts + rows of the objects the ops touched."""
    if detail == "full" or not isinstance(out, dict):
        return out
    res = {k: v for k, v in out.items() if k not in ("stage", "color_pass_map")}
    cmap = out.get("color_pass_map") or {}
    if isinstance(out.get("stage"), dict):
        st = compact_stage(out["stage"], "summary", touched=touched_ids(out.get("applied_ops")), limit=0,
                           color_map_entries=len(cmap))
        res["stage"] = {k: st[k] for k in ("detail", "node_id", "counts", "details") if k in st}
        res["stage"]["hint"] = "rt_inspect_stage for the object list, cameras and shots"
    return res
