"""RT 3D VP Studio kernel — S2: bake what the ComfyUI graph adds to a stage into the project (0.8.2).

A 🏛️3D Stage in ComfyUI gets content from its graph: objects and cameras from `stage_in` (another stage, often through
🛠️stage_edit), external models (`stage_in` / model loaders), upstream Shot Edit shots, 🎥Camera Control packets (with
📈Curves values) on its ports, and ⏱️time set. Without the graph — in the standalone studio — those would vanish
(build_stage purges upstream items when nothing is connected). Baking turns them into ordinary scene data with a
source marker:

  objects / cameras   isFromSceneIn / isExternalConnected  ->  plain objects, "baked": {from, node, at}
  shots               isFromStageIn (upstream shots)        ->  plain shots, "baked": {from: "stage_in", ...}
  packets             embeddedControlPackets of every shot   ->  kept per port (_portName), "_baked": {node, at};
                                                                 appliedPorts stay, so a connected port wins again
  time                stage_out time_data (time set)         ->  scene meta (frames, fps, size)

Back in ComfyUI with the same input still connected, upstream content wins (no doubles): stage.build_stage replaces an
object baked from stage_in by the live one, and drops a baked shot that a live upstream shot of the same id replaces;
the editor (web/js/scene_io.js) does the same. A baked packet is replaced by its connected port. With the input gone,
the baked data simply stays.

  needs_bake(scene)                      upstream items still flagged in the scene?
  bake(scene, source=None, node=None)    -> (new scene, report); source = the node's last stage_out (else the scene)
  remember(node_id, stage_out) / last(node_id)   last executed stage_out per 3D Stage node (ComfyUI process)
"""
import copy
import json
import threading
import time

_LAST = {}
_LOCK = threading.Lock()
_DROP = ("isFromSceneIn", "isExternalConnected")


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def remember(node_id, stage_out):
    """Called by the 3D Stage node after every execution (nodes.py)."""
    if node_id is None or not isinstance(stage_out, dict):
        return
    try:
        snap = json.loads(json.dumps(stage_out, default=str))
    except Exception:
        return
    with _LOCK:
        _LAST[str(node_id)] = {"stage_out": snap, "at": _now(), "t": time.time()}


def last(node_id):
    with _LOCK:
        v = _LAST.get(str(node_id))
        return copy.deepcopy(v) if v else None


def _upstream_objects(src):
    seen, out = set(), []
    for key in ("all_objects", "objects", "cameras"):
        for o in src.get(key) or []:
            if isinstance(o, dict) and o.get("id") and o.get("id") not in seen and any(o.get(k) for k in _DROP):
                seen.add(o["id"])
                out.append(o)
    return out


def needs_bake(scene):
    if not isinstance(scene, dict):
        return False
    if _upstream_objects(scene):
        return True
    return any(isinstance(s, dict) and s.get("isFromStageIn") for s in scene.get("camera_shots") or [])


def bake(scene, source=None, node=None):
    """-> (baked scene, report). `source`: a stage_out of this scene's 3D Stage (all_objects / all_camera_shots /
    time_data); default: the scene itself (what the editor exported, packets already embedded)."""
    sc = copy.deepcopy(scene) if isinstance(scene, dict) else {}
    src = source if isinstance(source, dict) else sc
    at = _now()
    rep = {"objects": 0, "cameras": 0, "models": 0, "shots": 0, "packets": 0, "time": False,
           "source": "stage_out" if src is not sc else "scene", "node": node, "at": at}

    # ---- objects / cameras
    objs = sc.setdefault("objects", [])
    idx = {o.get("id"): i for i, o in enumerate(objs) if isinstance(o, dict)}
    for o in _upstream_objects(src):
        frm = "stage_in" if o.get("isFromSceneIn") else "model_in"
        b = copy.deepcopy(o)
        for k in _DROP:
            b.pop(k, None)
        b["baked"] = {"from": frm, "node": node, "at": at}
        if b["id"] in idx:
            objs[idx[b["id"]]] = b
        else:
            idx[b["id"]] = len(objs)
            objs.append(b)
        if b.get("type") in ("camera", "camera_ref"):
            rep["cameras"] += 1
        elif frm == "model_in":
            rep["models"] += 1
        else:
            rep["objects"] += 1
    # a separate cameras list (older scenes) must not keep flagged duplicates
    if isinstance(sc.get("cameras"), list):
        sc["cameras"] = [c for c in sc["cameras"] if not (isinstance(c, dict) and any(c.get(k) for k in _DROP))]

    # ---- shots and their control packets
    shots = sc.setdefault("camera_shots", [])
    sidx = {s.get("id"): i for i, s in enumerate(shots) if isinstance(s, dict)}
    src_shots = [s for s in (src.get("all_camera_shots") or src.get("camera_shots") or []) if isinstance(s, dict)]
    up_front = []
    for s in src_shots:
        pk = [dict(p, _baked={"node": node, "at": at}) for p in (s.get("embeddedControlPackets") or []) if isinstance(p, dict)]
        if s.get("isFromStageIn"):
            b = copy.deepcopy(s)
            b.pop("isFromStageIn", None)
            b["baked"] = {"from": "stage_in", "node": node, "at": at}
            if pk:
                b["embeddedControlPackets"] = pk
            if b.get("id") in sidx:
                shots[sidx[b["id"]]] = b
            else:
                up_front.append(b)
            rep["shots"] += 1
            rep["packets"] += len(pk)
        elif pk and s.get("id") in sidx:
            shots[sidx[s["id"]]]["embeddedControlPackets"] = pk
            rep["packets"] += len(pk)
    if up_front:
        sc["camera_shots"] = up_front + shots

    # ---- time set
    td = src.get("time_data") if src is not sc else None
    if isinstance(td, dict):
        from .stage import normalize_rt_time_data
        own = normalize_rt_time_data(None, sc.get("meta") or {})
        if all(own.get(k) == td.get(k) for k in ("start", "end", "fps", "width", "height")):
            td = None  # no ⏱️time set upstream: the stage used the scene's own timing
    if isinstance(td, dict):
        meta = sc.setdefault("meta", {})
        want = {"start": td.get("start"), "end": td.get("end"),
                "start_frame": td.get("start"), "end_frame": td.get("end"), "total_frames": td.get("end"),
                "fps": td.get("fps"), "width": td.get("width"), "height": td.get("height")}
        changed = {k: v for k, v in want.items() if v is not None and meta.get(k) != v}
        if changed:
            meta.update(changed)
            rep["time"] = True

    if any(rep[k] for k in ("objects", "cameras", "models", "shots", "packets")) or rep["time"]:
        sc.setdefault("meta", {})["rtvp_baked"] = {k: rep[k] for k in ("objects", "cameras", "models", "shots", "packets",
                                                                       "time", "source", "node", "at")}
    return sc, rep


def describe(rep):
    parts = []
    for k, zh in (("objects", "个物体"), ("cameras", "台相机"), ("models", "个外接模型"), ("shots", "个上游镜头"),
                  ("packets", "个运镜数据包")):
        if rep.get(k):
            parts.append(f"{rep[k]} {zh}")
    if rep.get("time"):
        parts.append("时间设置")
    return "、".join(parts) if parts else "没有需要烘焙的内容"


def is_baked_from_stage_in(o):
    b = o.get("baked") if isinstance(o, dict) else None
    return isinstance(b, dict) and b.get("from") == "stage_in"
