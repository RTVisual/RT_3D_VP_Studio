"""RT 3D VP Studio — RT Monitor (审片监视器) backend (kernel, both hosts since 0.8.2).

One monitor per "workflow": in ComfyUI a workflow is a graph (its id); in the standalone studio it is the open project
(id proj_<hash of the project key>), whose monitor also lists every take in the project's shot archive
(output/rtvp/<project>/<camera>/…: renders, ComfyUI Shots out takes, generations, stitched films).

Every ComfyUI workflow (identified by its graph id, the `id` saved in the workflow JSON) gets its own folder:

    output/rt_review/<workflow name>_<id[:8]>/
        previews/       3D Stage previews rendered for this workflow (rt_capture_preview)
        selects/        files the user kept in the monitor
        annotations/    annotated images sent from the monitor
        dropped/        images the user dragged into the monitor
        review.jsonl    every review action (rate / tag / keep / reject / note / annotate ...)
        outputs.json    index of this workflow's ComfyUI outputs (kept across restarts)
    output/rt_review/workflows.json   id -> {name, folder}

The ComfyUI page reports the active workflow (POST /rt_3d_vp/review/active_workflow). A monitor window opened
from the ComfyUI button is bound to one workflow (?wf=<id>); one opened without ?wf follows the active workflow.
A new workflow has a new id, so its monitor starts empty.
"""
import base64
import json
import os
import re
import shutil
import threading
import time
import uuid

_LOCK = threading.Lock()
_MEDIA_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm", ".mov", ".mkv"}
VALID_ACTIONS = {"rate", "tag", "keep", "reject", "clear", "note", "annotate", "save", "feedback", "chat", "confirm", "undo", "choice"}
# actions that are addressed to the agent and wake its monitor watcher (ratings/tags/keep are silent bookkeeping)
AGENT_ACTIONS = {"note", "annotate", "feedback", "chat", "confirm", "undo", "choice"}
_PRESENCE = {}     # wf_id -> last heartbeat of an open monitor window
_AGENT_POLL = {}   # wf_id -> {agent: last time that agent's watcher / tools polled} (agent "online")

# 0.8.3: several agents (Claude Code, Codex, Antigravity) can drive the same monitor. Every message the user sends is
# addressed to one of them (`to`), every agent has its own read marks (`read_by`) and online state.
# 0.8.9: agents answer in their own conversation (no reply cards in the monitor); callers that are none of the known
# agents (no name, Claude desktop's "local-agent-mode-…" client, …) count as "claude".
DEFAULT_AGENT = "claude"
KNOWN_AGENTS = {"claude": "Claude", "codex": "Codex", "antigravity": "Antigravity"}
BROADCAST = "all"
_MONITOR_TTL = 12.0
_AGENT_TTL = 10.0

_INDEX = None              # {wf_id: {"name", "folder", "created", "last_seen"}}
_EVENTS = {}               # wf_id -> [event, ...]
_OUTPUTS = {}              # wf_id -> {key: item}
_SEEN_PROMPTS = set()      # history prompt ids already indexed
_ACTIVE = {"id": None, "name": None, "path": None, "updated_at": 0.0}
_HOST = {"host": None, "active": None}  # configure(): the host's folders and (studio) the current-project provider
_INDEX_MTIME = [0.0]


def configure(host, active_provider=None):
    """Called by each host. `active_provider()` -> {"id", "name", "project"} or None (the studio's open project)."""
    _HOST["host"] = host
    _HOST["active"] = active_provider


def project_wf_id(project_key):
    import hashlib
    return "proj_" + hashlib.sha1(str(project_key).encode("utf-8")).hexdigest()[:16]


# ---------------------------------------------------------------------------------------------- paths
def _dirs():
    h = _HOST["host"]
    if h is not None and hasattr(h, "output_dir"):
        try:
            out = h.output_dir()
            d = {"output": out, "input": h.input_dir(), "temp": os.path.join(os.path.dirname(out), "temp")}
            pv = h.previews_dir() if hasattr(h, "previews_dir") else None
            if pv:  # 0.9.0: a studio project folder keeps its previews in <project>/previews
                d["previews"] = pv
            return d
        except Exception:
            pass
    try:
        import folder_paths
        return {"output": folder_paths.get_output_directory(), "temp": folder_paths.get_temp_directory(),
                "input": folder_paths.get_input_directory()}
    except Exception:
        base = os.getcwd()
        return {k: os.path.join(base, k) for k in ("output", "temp", "input")}


def _root():
    d = os.path.join(_dirs()["output"], "rt_review")
    os.makedirs(d, exist_ok=True)
    return d


def _safe_name(s, default="workflow"):
    s = re.sub(r"\.json$", "", str(s or ""), flags=re.I)
    s = re.sub(r"[^\w.\-]+", "_", s, flags=re.UNICODE).strip("._")
    return s[:60] or default


def _valid_id(wf_id):
    return isinstance(wf_id, str) and re.fullmatch(r"[A-Za-z0-9_\-]{4,80}", wf_id or "") is not None


def _load_index():
    """workflows.json, re-read when another process (ComfyUI / the studio share the output folder) changed it."""
    global _INDEX
    p = os.path.join(_root(), "workflows.json")
    try:
        mt = os.path.getmtime(p)
    except OSError:
        mt = 0.0
    if _INDEX is None or mt > _INDEX_MTIME[0]:
        try:
            with open(p, encoding="utf-8") as f:
                _INDEX = json.load(f)
        except Exception:
            _INDEX = _INDEX if _INDEX is not None else {}
        _INDEX_MTIME[0] = mt
    return _INDEX


def _save_index():
    p = os.path.join(_root(), "workflows.json")
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(_INDEX, f, ensure_ascii=False, indent=1)
    os.replace(tmp, p)
    try:
        _INDEX_MTIME[0] = os.path.getmtime(p)
    except OSError:
        pass


def workflow_entry(wf_id, name=None, create=True, touch=False):
    """Index entry for a workflow; the folder name is fixed at first use (renaming the workflow keeps it)."""
    if not _valid_id(wf_id):
        return None
    idx = _load_index()
    e = idx.get(wf_id)
    dirty = False
    if e is None:
        if not create:
            return None
        e = {"name": name or "workflow", "folder": f"{_safe_name(name)}_{wf_id[:8]}", "created": time.time(), "last_seen": time.time()}
        idx[wf_id] = e
        dirty = True
    if name and name != e.get("name"):
        # a folder created before the workflow's name was known gets its proper name, while it holds no review log
        if e.get("name") in (None, "", "workflow") and e.get("folder", "").startswith("workflow_"):
            old = os.path.join(_root(), e["folder"])
            new_folder = f"{_safe_name(name)}_{wf_id[:8]}"
            new = os.path.join(_root(), new_folder)
            if not os.path.exists(os.path.join(old, "review.jsonl")) and not os.path.exists(new):
                try:
                    if os.path.isdir(old):
                        os.rename(old, new)
                    e["folder"] = new_folder
                except OSError:
                    pass
        e["name"] = name
        dirty = True
    if touch:
        e["last_seen"] = time.time()
        dirty = True
    if dirty:
        _save_index()
    return e


def _previews_dir(wf_id, name=None):
    """-> (folder, item type): the project folder's previews/ (0.9.0), else the workflow's rt_review/<wf>/previews."""
    pv = _dirs().get("previews")
    if pv:
        os.makedirs(pv, exist_ok=True)
        return pv, "previews"
    return workflow_dir(wf_id, "previews", name=name), "output"


def workflow_dir(wf_id, *parts, name=None):
    e = workflow_entry(wf_id, name)
    if not e:
        return None
    d = os.path.join(_root(), e["folder"], *parts)
    os.makedirs(d, exist_ok=True)
    return d


def resolve_workflow(ref):
    """'active' / None -> active workflow; an id; or a (case-insensitive) workflow name. Returns (id, entry)."""
    idx = _load_index()
    ref = (ref or "").strip()
    if (not ref or ref == "active") and _HOST["active"] is not None:
        try:
            cur = _HOST["active"]()
        except Exception:
            cur = None
        if cur and _valid_id(cur.get("id")):
            e = workflow_entry(cur["id"], cur.get("name"))
            if e is not None and cur.get("project") and e.get("project") != cur["project"]:
                e["project"] = cur["project"]
                _save_index()
            return cur["id"], e
    if not ref or ref == "active":
        wid = _ACTIVE.get("id")
        return (wid, idx.get(wid)) if wid else (None, None)
    if ref in idx:
        return ref, idx[ref]
    low = _safe_name(ref).lower()
    for wid, e in idx.items():
        if str(e.get("name", "")).lower() == ref.lower() or _safe_name(e.get("name")).lower() == low or e.get("folder", "").lower() == low:
            return wid, e
    return None, None


def set_active(wf):
    if not isinstance(wf, dict) or not _valid_id(wf.get("id")):
        return dict(_ACTIVE)
    with _LOCK:
        changed = _ACTIVE.get("id") != wf["id"]
        _ACTIVE.update({"id": wf["id"], "name": wf.get("name") or None, "path": wf.get("path"), "updated_at": time.time()})
        workflow_entry(wf["id"], wf.get("name"), touch=changed)
    return dict(_ACTIVE)


def resolve_item_path(item):
    """{filename, subfolder, type} -> absolute path inside ComfyUI's output/temp/input dir, or None."""
    if not isinstance(item, dict):
        return None
    base = _dirs().get(str(item.get("type") or "output"))
    fn = str(item.get("filename") or "")
    if not base or not fn:
        return None
    base = os.path.abspath(base)
    p = os.path.abspath(os.path.join(base, str(item.get("subfolder") or ""), fn))
    if os.path.commonpath([base, p]) != base:
        return None
    return p


def item_key(item):
    return f"{item.get('type') or 'output'}/{item.get('subfolder') or ''}/{item.get('filename') or ''}"


def _unique_dest(d, filename):
    stem, ext = os.path.splitext(os.path.basename(filename))
    dest = os.path.join(d, stem + ext)
    n = 1
    while os.path.exists(dest):
        dest = os.path.join(d, f"{stem}_{n}{ext}")
        n += 1
    return dest


# ---------------------------------------------------------------------------------------------- events
def norm_agent(name, default=DEFAULT_AGENT):
    """'Claude Code' -> 'claude', 'codex-mcp-client' -> 'codex', anything else -> claude."""
    s = str(name or "").strip().lower()
    if not s:
        return default
    if s in ("*", "any", BROADCAST):
        return BROADCAST
    for k in KNOWN_AGENTS:
        if k in s:
            return k
    return DEFAULT_AGENT


def agent_label(agent):
    return KNOWN_AGENTS.get(agent, "Agent")


def _for_agent(e, agent):
    """Is this event addressed to `agent`? A message without `to` is from before 0.8.3, when Claude was the only agent;
    silent bookkeeping (rate / tag / keep ...) has no `to` and is everyone's."""
    to = e.get("to") or (DEFAULT_AGENT if e.get("action") in AGENT_ACTIONS else None)
    return agent == BROADCAST or not to or to == BROADCAST or to == agent


def _unread_for(e, agent):
    if e.get("read") is True or not _for_agent(e, agent):
        return False  # read=True: an addressed event its agent acked, or an event from before 0.8.3
    if agent == BROADCAST:
        return not e.get("read_by")
    return agent not in (e.get("read_by") or [])


def _touch_agent(wf_id, agent):
    if agent and agent != BROADCAST:
        now = time.time()
        _AGENT_POLL.setdefault(wf_id, {})[agent] = now


def agents_status(wf_id):
    """Agents shown in the monitor (the known ones) with online / pending counts."""
    now = time.time()
    polls = _AGENT_POLL.get(wf_id) or {}
    with _LOCK:
        evs = list(_events(wf_id)) if wf_id else []
    out = []
    for a in KNOWN_AGENTS:
        out.append({"id": a, "label": agent_label(a), "online": (now - polls.get(a, 0)) < _AGENT_TTL,
                    "last_seen": polls.get(a) or 0,
                    "pending": sum(1 for e in evs if e.get("action") in AGENT_ACTIONS and (e.get("to") or DEFAULT_AGENT) == a
                                   and _unread_for(e, a))})
    return out


def _events(wf_id):
    if wf_id not in _EVENTS:
        evs = []
        d = workflow_dir(wf_id)
        p = os.path.join(d, "review.jsonl") if d else None
        if p and os.path.isfile(p):
            with open(p, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        try:
                            evs.append(json.loads(line))
                        except Exception:
                            pass
        _EVENTS[wf_id] = evs
    return _EVENTS[wf_id]


def _rewrite(wf_id):
    p = os.path.join(workflow_dir(wf_id), "review.jsonl")
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for e in _events(wf_id):
            f.write(json.dumps(e, ensure_ascii=False) + "\n")
    os.replace(tmp, p)


def state_snapshot(wf_id):
    out = {}
    for e in _events(wf_id):
        k = e.get("key")
        if not k:
            continue
        st = out.setdefault(k, {"rating": 0, "tags": [], "status": "", "notes": 0, "saved_path": None, "annotations": 0})
        a = e.get("action")
        if e.get("rating") is not None:
            st["rating"] = int(e.get("rating") or 0)
        if isinstance(e.get("tags"), list):
            st["tags"] = e["tags"]
        if a in ("keep", "save"):
            st["status"] = "keep"
        elif a == "reject":
            st["status"] = "reject"
        elif a == "clear":
            st["status"] = ""
        if e.get("saved_path"):
            st["saved_path"] = e["saved_path"]
        if e.get("note"):
            st["notes"] += 1
        if e.get("annotation_path"):
            st["annotations"] += 1
    return out


def submit(data):
    wf = data.get("workflow") if isinstance(data.get("workflow"), dict) else {}
    wf_id = wf.get("id") if _valid_id(wf.get("id")) else resolve_workflow("active")[0]
    if not wf_id:
        raise ValueError("no workflow: open the monitor from the ComfyUI 'RT 监视器' button (or open a project in the studio)")
    entry = workflow_entry(wf_id, wf.get("name"))
    item = data.get("item") if isinstance(data.get("item"), dict) else {}
    action = str(data.get("action") or "feedback")
    if action not in VALID_ACTIONS:
        raise ValueError(f"unknown action '{action}'")
    src = resolve_item_path(item)
    ev = {
        "id": uuid.uuid4().hex[:12], "ts": time.time(), "time": time.strftime("%Y-%m-%d %H:%M:%S"), "action": action,
        "workflow_id": wf_id, "workflow_name": entry.get("name"),
        "key": item_key(item) if item.get("filename") else None,
        "item": {k: item.get(k) for k in ("filename", "subfolder", "type", "kind", "prompt_id", "node_id",
                                         "node_title", "class_type", "frame", "pass", "media_time",
                                         "camera", "take", "host", "model", "source_take") if item.get(k) is not None},
        "file_path": src if (src and os.path.isfile(src)) else None,
        "read": False,
    }
    if action in AGENT_ACTIONS:
        ev["to"] = norm_agent(data.get("to"))  # the agent the monitor's composer / card button addressed
        ev["read_by"] = []
    if data.get("rating") is not None:
        ev["rating"] = max(0, min(5, int(data.get("rating") or 0)))
    if isinstance(data.get("tags"), list):
        ev["tags"] = [str(t)[:40] for t in data["tags"] if str(t).strip()][:20]
    note = str(data.get("note") or "").strip()
    if note:
        ev["note"] = note[:4000]
    if action in ("save", "keep") and ev["file_path"]:
        dest = _unique_dest(workflow_dir(wf_id, "selects"), ev["file_path"])
        shutil.copy2(ev["file_path"], dest)
        ev["saved_path"] = os.path.abspath(dest)
    img = data.get("annotation_data_url")
    if isinstance(img, str) and "," in img:
        p = os.path.join(workflow_dir(wf_id, "annotations"), f"{time.strftime('%Y%m%d_%H%M%S')}_{ev['id']}.png")
        with open(p, "wb") as f:
            f.write(base64.b64decode(img.split(",", 1)[1]))
        ev["annotation_path"] = os.path.abspath(p)
    if isinstance(data.get("strokes"), list) and data["strokes"]:
        # monitor brush format: mode = pen | camera_curve | select_region | motion_arrow, normalised points,
        # bbox_norm / center_norm, and start_norm / end_norm / direction_2d for arrows
        ev["strokes"] = data["strokes"][:200]
        cv = data.get("canvas")
        if isinstance(cv, dict) and cv.get("width") and cv.get("height"):
            ev["canvas"] = {"width": int(cv["width"]), "height": int(cv["height"])}
    with _LOCK:
        _events(wf_id).append(ev)
        with open(os.path.join(workflow_dir(wf_id), "review.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
    return ev


def feedback(wf_ref="active", unread_only=True, limit=20, actions=None, agent=DEFAULT_AGENT, touch=True):
    """touch=False: a peek (the monitor's own unread counter, prompt hooks) that must not mark the agent online."""
    agent = norm_agent(agent)
    if wf_ref == "all":
        wids = list(_load_index().keys())
    else:
        wid, _ = resolve_workflow(wf_ref)
        if not wid:
            return {"status": "error", "message": "no active workflow known yet — open ComfyUI (with RT 3D VP Studio) or pass workflow=<id|name|all>",
                    "workflows": list_workflows()}
        wids = [wid]
        if touch:
            _touch_agent(wid, agent)
    with _LOCK:
        evs = [e for w in wids for e in _events(w) if _for_agent(e, agent)]
    total_unread = sum(1 for e in evs if _unread_for(e, agent))
    if unread_only:
        evs = [e for e in evs if _unread_for(e, agent)]
    if actions:
        evs = [e for e in evs if e.get("action") in actions]
    evs = sorted(evs, key=lambda e: e.get("ts", 0))[-max(1, int(limit)):]
    states = {}
    for w in wids:
        st = state_snapshot(w)
        for e in evs:
            if e.get("workflow_id", w) == w and e.get("key") in st:
                states[e["key"]] = st[e["key"]]
    idx = _load_index()
    return {"status": "ok", "workflow": None if wf_ref == "all" else {"id": wids[0], **(idx.get(wids[0]) or {})},
            "agent": agent, "count": len(evs), "unread_total": total_unread, "events": evs, "item_states": states}


def ack(ids=None, all_=False, wf_ref=None, agent=DEFAULT_AGENT):
    agent = norm_agent(agent)
    wids = list(_load_index().keys()) if (not wf_ref or wf_ref == "all") else [resolve_workflow(wf_ref)[0]]
    idset = set(ids or [])
    n = 0
    with _LOCK:
        for w in [w for w in wids if w]:
            changed = False
            for e in _events(w):
                if _unread_for(e, agent) and (all_ or e.get("id") in idset):
                    if agent == BROADCAST or (e.get("to") or (DEFAULT_AGENT if e.get("action") in AGENT_ACTIONS else None)) == agent:
                        e["read"] = True  # read by everyone it was for
                    else:
                        e.setdefault("read_by", []).append(agent)
                    n += 1
                    changed = True
            if changed:
                _rewrite(w)
    return {"status": "ok", "marked_read": n, "agent": agent}


def list_workflows():
    idx = _load_index()
    out = []
    for wid, e in sorted(idx.items(), key=lambda kv: -kv[1].get("last_seen", 0)):
        out.append({"id": wid, "name": e.get("name"), "folder": e.get("folder"), "active": wid == _ACTIVE.get("id"),
                    "unread": sum(1 for ev in _events(wid) if ev.get("action") in AGENT_ACTIONS and not ev.get("read")
                                  and not (ev.get("to") in (None, BROADCAST) and ev.get("read_by")))})
    return out


# ---------------------------------------------------------------------------------------------- items
def _outputs(wf_id):
    if wf_id not in _OUTPUTS:
        p = os.path.join(workflow_dir(wf_id), "outputs.json")
        try:
            with open(p, encoding="utf-8") as f:
                _OUTPUTS[wf_id] = json.load(f)
        except Exception:
            _OUTPUTS[wf_id] = {}
    return _OUTPUTS[wf_id]


def _save_outputs(wf_id):
    p = os.path.join(workflow_dir(wf_id), "outputs.json")
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(_OUTPUTS[wf_id], f, ensure_ascii=False)
    os.replace(tmp, p)


def sync_history():
    """Index finished ComfyUI prompts into their workflow's outputs.json (survives restarts; history does not)."""
    try:
        import server
        hist = server.PromptServer.instance.prompt_queue.get_history(max_items=200)
    except Exception:
        return
    changed = set()
    with _LOCK:
        for pid, h in (hist or {}).items():
            if pid in _SEEN_PROMPTS or not isinstance(h, dict) or not h.get("outputs"):
                continue
            prompt = h.get("prompt") or []
            extra = prompt[3] if len(prompt) > 3 and isinstance(prompt[3], dict) else {}
            wf_id = ((extra.get("extra_pnginfo") or {}).get("workflow") or {}).get("id")
            _SEEN_PROMPTS.add(pid)
            if not _valid_id(wf_id):
                continue
            graph = prompt[2] if len(prompt) > 2 and isinstance(prompt[2], dict) else {}
            ts = 0
            for m in (h.get("status") or {}).get("messages") or []:
                if isinstance(m, (list, tuple)) and len(m) > 1 and isinstance(m[1], dict) and m[1].get("timestamp"):
                    ts = max(ts, m[1]["timestamp"] / 1000.0)
            ts = ts or float(extra.get("create_time") or 0) / 1000.0 or time.time()
            outs = _outputs(wf_id)
            for nid, o in h["outputs"].items():
                nd = graph.get(nid) or {}
                for arr in (o or {}).values():
                    if not isinstance(arr, list):
                        continue
                    for i, f in enumerate(arr):
                        if not isinstance(f, dict) or not f.get("filename"):
                            continue
                        it = {"filename": f["filename"], "subfolder": f.get("subfolder") or "", "type": f.get("type") or "output",
                              "kind": "comfy", "prompt_id": pid, "node_id": nid, "class_type": nd.get("class_type") or "",
                              "node_title": ((nd.get("_meta") or {}).get("title")) or nd.get("class_type") or f"节点 {nid}",
                              "ts": ts + i * 0.001}
                        k = item_key(it)
                        if k not in outs:
                            outs[k] = it
                            changed.add(wf_id)
        for w in changed:
            _save_outputs(w)


def _archive_items(project):
    """S3 shot archive of a project -> monitor items: every render take (its shader video, else the first frame),
    ComfyUI Shots out take, generation and stitched film."""
    from . import shot_archive as sa
    out_dir = _dirs()["output"]
    items = []
    for sh in sa.list_shots(out_dir, project):
        sdir, cam = sh["dir"], sh["camera"]
        cam_label = "全片" if cam == "_edit" else cam
        try:
            compare = sa.compare_url(out_dir, sdir)
        except Exception:
            compare = None
        for t in sa.list_takes(sdir):
            kind = t.get("kind")
            media = None
            if kind in ("standalone", "comfy"):
                vids = t.get("videos") or {}
                passes = t.get("passes") or {}
                pick = "shader" if ("shader" in vids or "shader" in passes) else next(iter(vids or passes), None)
                if pick and vids.get(pick):
                    media = vids[pick]
                elif pick and (passes.get(pick) or {}).get("frames"):
                    media = os.path.join(passes[pick]["dir"], passes[pick]["frames"][0])
            else:
                files = t.get("files") or {}
                media = files.get("video") or files.get("film") or files.get("image")
            if not media:
                continue
            p = os.path.normpath(os.path.join(sdir, media))
            if not os.path.isfile(p) or os.path.commonpath([os.path.abspath(out_dir), os.path.abspath(p)]) != os.path.abspath(out_dir):
                continue
            rel = os.path.relpath(p, out_dir).replace("\\", "/")
            sub, fn = (rel.rsplit("/", 1) if "/" in rel else ("", rel))
            try:
                ts = time.mktime(time.strptime(t.get("time", ""), "%Y-%m-%d %H:%M:%S"))
            except Exception:
                ts = os.path.getmtime(p)
            # rt_vp/batch.py files the stitched film as a generation take of the whole edit (_edit)
            k2 = ("film" if cam == "_edit" else "gen") if kind == "gen" else "take"
            host = {"standalone": "独立版", "comfy": "ComfyUI", "gen": "生成"}.get(kind, kind or "")
            title = f"{cam_label} · {t.get('summary') or host}" + (f" · {host}" if kind in ("standalone", "comfy") else "")
            it = {"filename": fn, "subfolder": sub, "type": "output", "kind": k2, "ts": ts, "node_title": title,
                  "camera": cam_label, "take": t.get("dir") or t.get("time"), "host": kind, "compare_url": compare,
                  "model": t.get("model"), "source_take": t.get("source"), "frames": t.get("frames"),
                  "size": t.get("size"), "passes_available": sorted((t.get("passes") or {}).keys())}
            it["key"] = item_key(it)
            items.append(it)
    return items


def push_result(files, title, camera=None, kind="take", host=None, workflow=None):
    """0.8.9: a finished render (studio 渲染镜头 / rt_render_shot) or ComfyUI Shots out -> the workflow's RT Monitor.
    `files`: absolute paths inside the output folder. Returns the number of items added (0 when no workflow is known)."""
    wf = workflow if isinstance(workflow, dict) and _valid_id(workflow.get("id")) else None
    wid = wf["id"] if wf else resolve_workflow("active")[0]
    if not wid:
        return 0
    out_dir = os.path.abspath(_dirs()["output"])
    now, n = time.time(), 0
    with _LOCK:
        outs = _outputs(wid)
        for i, p in enumerate(files or []):
            p = os.path.abspath(str(p))
            if not os.path.isfile(p) or os.path.commonpath([out_dir, p]) != out_dir:
                continue
            sub, fn = os.path.split(os.path.relpath(p, out_dir))
            it = {"filename": fn, "subfolder": sub.replace("\\", "/"), "type": "output", "kind": kind,
                  "node_title": title, "camera": camera, "host": host, "ts": now + i * 0.001}
            outs[item_key(it)] = it
            n += 1
        if n:
            _save_outputs(wid)
    return n


def push_frames(frames, fps, title, camera=None, workflow=None, host="comfy"):
    """Decoded frames (HxWx3 floats 0–1) -> rt_review/<workflow>/takes/ (MP4 when several frames and ffmpeg is there,
    else the first frame as PNG) -> push_result."""
    import tempfile
    import numpy as np
    from PIL import Image
    wf = workflow if isinstance(workflow, dict) and _valid_id(workflow.get("id")) else None
    wid = wf["id"] if wf else resolve_workflow("active")[0]
    if not wid or not frames:
        return 0
    d = workflow_dir(wid, "takes", name=(wf or {}).get("name"))
    stem = f"{_safe_name(camera or 'shot', 'shot')}_{time.strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}"

    def to8(a):
        a = np.asarray(a)
        a = np.stack([a] * 3, -1) if a.ndim == 2 else a[..., :3]
        return (np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8)
    path = None
    if len(frames) > 1:
        from .gen.media import encode_mp4
        with tempfile.TemporaryDirectory() as tmp:
            for k, a in enumerate(frames):
                Image.fromarray(to8(a)).save(os.path.join(tmp, f"{k:05d}.png"), compress_level=1)
            path = encode_mp4(tmp, os.path.join(d, stem + ".mp4"), fps or 24, crf=20)
    if not path:
        path = os.path.join(d, stem + ".png")
        Image.fromarray(to8(frames[0])).save(path)
    return push_result([path], title, camera=camera, host=host, workflow={"id": wid})


def add_image(data, name, wf_id):
    """An image the user dragged into the monitor -> rt_review/<workflow>/dropped/ -> an item like any pushed result
    (annotate, rate, send). Returns its key."""
    from . import image_drop
    data, ext = image_drop.check(data)
    name = os.path.basename(str(name or "").replace("\\", "/"))[:120]
    p = _unique_dest(workflow_dir(wf_id, "dropped"), _safe_name(os.path.splitext(name)[0], "image") + ext)
    with open(p, "wb") as f:
        f.write(data)
    push_result([p], name or os.path.basename(p), kind="drop", workflow={"id": wf_id})
    sub, fn = os.path.split(os.path.relpath(p, _dirs()["output"]))
    return item_key({"filename": fn, "subfolder": sub.replace("\\", "/")})


def list_items(wf_id, limit=200):
    if not _valid_id(wf_id):
        return []
    sync_history()
    items = []
    proj = (_load_index().get(wf_id) or {}).get("project")
    if proj:
        try:
            items.extend(_archive_items(proj))
        except Exception as e:
            print(f"[RT 3D VP Studio] monitor: shot archive of {proj} not listed: {e}")
    for k, it in list(_outputs(wf_id).items()):
        p = resolve_item_path(it)
        if p and os.path.isfile(p):
            items.append(dict(it, key=k))
    pdir, ptype = _previews_dir(wf_id)
    sub = "" if ptype == "previews" else os.path.relpath(pdir, _dirs()["output"]).replace("\\", "/")
    for fn in os.listdir(pdir):
        if os.path.splitext(fn)[1].lower() not in _MEDIA_EXT:
            continue
        try:
            mt = os.path.getmtime(os.path.join(pdir, fn))
        except OSError:
            continue
        m = re.match(r"^(?:node(\d+)_)?f(\d+)_([a-z_]+)_\d+\.", fn)
        it = {"filename": fn, "subfolder": sub, "type": ptype, "kind": "stage_preview", "ts": mt,
              "node_id": m.group(1) if m else None, "frame": int(m.group(2)) if m else None, "pass": m.group(3) if m else None}
        it["key"] = item_key(it)
        items.append(it)
    items.sort(key=lambda x: -x.get("ts", 0))
    seen = set()  # a pushed render can also be listed from the project's shot archive
    items = [it for it in items if not (it["key"] in seen or seen.add(it["key"]))]
    return items[:max(1, int(limit))]


def save_previews(previews_dict, prefix, workflow=None):
    """Data-URL previews -> PNG files in the workflow's previews/ folder (falls back to output/rt_vp_live_preview)."""
    if isinstance(workflow, dict) and _valid_id(workflow.get("id")):
        wf = workflow
    else:
        wid, e = resolve_workflow("active")
        wf = {"id": wid, "name": (e or {}).get("name")} if wid else None
    out_dir = _previews_dir(wf["id"], name=wf.get("name"))[0] if wf else None
    if not out_dir:
        out_dir = os.path.join(_dirs()["output"], "rt_vp_live_preview")
        os.makedirs(out_dir, exist_ok=True)
    saved = {}
    ts = int(time.time() * 1000)
    for key, d_url in (previews_dict or {}).items():
        if not isinstance(d_url, str) or "," not in d_url:
            continue
        try:
            fn = f"{prefix}_{re.sub(r'[^a-zA-Z0-9_.-]+', '_', str(key))}_{ts}.png"
            fp = os.path.join(out_dir, fn)
            with open(fp, "wb") as f:
                f.write(base64.b64decode(d_url.split(",", 1)[1]))
            saved[key] = os.path.abspath(fp)
        except Exception:
            pass
    return saved


# ---------------------------------------------------------------------------------------------- routes
def register(routes, web, web_path):
    """Old entry point (kept for callers that pass ComfyUI's route table)."""
    return routes_table(web_path)


def routes_table(web_path):
    """All /rt_3d_vp/monitor + /rt_3d_vp/review/* routes (both hosts; rt_vp/server_core.build_route_table)."""
    from aiohttp import web
    no_cache = {"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"}

    def _wf_param(request):
        return (request.query.get("wf") or "").strip() or "active"

    async def _monitor_page(request):
        return web.FileResponse(os.path.join(web_path, "monitor.html"), headers=no_cache)

    async def _file(request):
        """0.8.2: a monitor item's file ({filename, subfolder, type} inside output / input / temp) — both hosts
        (the monitor used ComfyUI's /view before)."""
        q = request.query
        p = resolve_item_path({"filename": q.get("filename"), "subfolder": q.get("subfolder") or "", "type": q.get("type") or "output"})
        if not p or not os.path.isfile(p) or os.path.splitext(p)[1].lower() not in _MEDIA_EXT:
            raise web.HTTPNotFound()
        return web.FileResponse(p, headers={"Cache-Control": "max-age=60"})

    async def _active(request):
        if request.method == "POST":
            try:
                data = await request.json()
            except Exception:
                data = {}
            return web.json_response({"status": "ok", "active": set_active(data if isinstance(data, dict) else {})})
        wid, e = resolve_workflow("active")
        act = dict(_ACTIVE) if not _HOST["active"] else {"id": wid, "name": (e or {}).get("name"), "project": (e or {}).get("project")}
        return web.json_response({"status": "ok", "active": act, "workflows": list_workflows(),
                                  "host": getattr(_HOST["host"], "name", None)})

    async def _items(request):
        wid, e = resolve_workflow(_wf_param(request))
        try:
            limit = int(request.query.get("limit", 200))
        except ValueError:
            limit = 200
        return web.json_response({"status": "ok", "workflow": {"id": wid, **(e or {})} if wid else None,
                                  "items": list_items(wid, limit) if wid else []})

    async def _state(request):
        wid, _ = resolve_workflow(_wf_param(request))
        with _LOCK:
            st = state_snapshot(wid) if wid else {}
        return web.json_response({"status": "ok", "items": st})

    async def _submit(request):
        try:
            data = await request.json()
            if not isinstance(data, dict):
                raise ValueError("invalid JSON body")
            return web.json_response({"status": "ok", "event": submit(data)})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=400)

    async def _drop(request):
        """An image dragged into the monitor: the file as the body (?name=), or JSON {url} for a link the page may not
        read itself (rt_vp/image_drop.py)."""
        import asyncio
        import urllib.parse
        from . import image_drop
        try:
            wid, _ = resolve_workflow(_wf_param(request))
            if not wid:
                raise ValueError("还不知道当前是哪个项目或工作流：先打开一个项目，或在 ComfyUI 顶栏点“RT 监视器”。")
            name = request.query.get("name")
            if request.content_type == "application/json":
                url = str((await request.json()).get("url") or "")
                data = await image_drop.fetch(url)
                name = name or urllib.parse.unquote(urllib.parse.urlsplit(url).path)
            else:
                data = await image_drop.read(request.content)
            key = await asyncio.get_running_loop().run_in_executor(None, add_image, data, name, wid)
            return web.json_response({"status": "ok", "key": key})
        except ValueError as e:
            return web.json_response({"status": "error", "message": str(e)}, status=400)

    async def _feedback(request):
        q = request.query
        unread = str(q.get("unread", "1")).lower() not in ("0", "false", "no")
        try:
            limit = int(q.get("limit", 20))
        except ValueError:
            limit = 20
        actions = [a for a in str(q.get("actions", "")).split(",") if a] or None
        return web.json_response(feedback(_wf_param(request), unread, limit, actions, q.get("agent"),
                                          # only a caller that names itself counts as "online" (pre-0.8.3 monitor pages poll this without agent / peek)
                                          touch=bool(q.get("agent")) and str(q.get("peek", "0")).lower() in ("0", "false", "no", "")))

    async def _ack(request):
        try:
            data = await request.json()
        except Exception:
            data = {}
        data = data if isinstance(data, dict) else {}
        return web.json_response(ack(data.get("ids"), bool(data.get("all")), data.get("wf"), data.get("agent")))

    async def _presence(request):
        try:
            raw = await request.text()  # navigator.sendBeacon posts text/plain
            data = json.loads(raw) if raw else {}
        except Exception:
            data = {}
        wf = data.get("wf") if isinstance(data, dict) else None
        if isinstance(wf, dict) and _valid_id(wf.get("id")):
            workflow_entry(wf["id"], wf.get("name"))
            if data.get("closing"):
                _PRESENCE.pop(wf["id"], None)
            else:
                _PRESENCE[wf["id"]] = time.time()
        return web.json_response({"status": "ok"})

    async def _pending(request):
        wid, e = resolve_workflow(_wf_param(request))
        if not wid:
            return web.json_response({"status": "ok", "workflow": None, "monitor_open": False, "pending": []})
        agent = norm_agent(request.query.get("agent"))
        if str(request.query.get("peek", "0")).lower() in ("0", "false", "no", ""):
            _touch_agent(wid, agent)  # a watcher polling = this agent is online (peek=1: just looking)
        with _LOCK:
            pend = [{"id": ev["id"], "action": ev.get("action"), "time": ev.get("time"), "to": ev.get("to")}
                    for ev in _events(wid) if ev.get("action") in AGENT_ACTIONS and _unread_for(ev, agent)]
        return web.json_response({"status": "ok", "workflow": {"id": wid, **(e or {})}, "agent": agent,
                                  "monitor_open": (time.time() - _PRESENCE.get(wid, 0)) < _MONITOR_TTL,
                                  "pending": pend})

    async def _agents(request):
        wid, _ = resolve_workflow(_wf_param(request))
        return web.json_response({"status": "ok", "agents": agents_status(wid) if wid else []})

    return [
        ("POST", "/rt_3d_vp/review/presence", _presence),
        ("GET", "/rt_3d_vp/review/pending", _pending),
        ("GET", "/rt_3d_vp/review/agents", _agents),
        ("GET", "/rt_3d_vp/monitor", _monitor_page),
        ("GET", "/rt_3d_vp/review/file", _file),
        ("GET", "/rt_3d_vp/review/active_workflow", _active),
        ("POST", "/rt_3d_vp/review/active_workflow", _active),
        ("GET", "/rt_3d_vp/review/items", _items),
        ("GET", "/rt_3d_vp/review/state", _state),
        ("POST", "/rt_3d_vp/review/submit", _submit),
        ("POST", "/rt_3d_vp/review/drop", _drop),
        ("GET", "/rt_3d_vp/review/feedback", _feedback),
        ("POST", "/rt_3d_vp/review/ack", _ack),
    ]
