#!/usr/bin/env python3
"""
RT 3D VP Studio (v0.9.4) - Live Bridge CLI Controller for Claude Code / Codex
Zero third-party dependencies (uses Python standard library urllib.request).
Communicates with ComfyUI Live Bridge at http://127.0.0.1:8188/rt_3d_vp/*
"""
import os
import sys
import json
import time
import urllib.request
import urllib.error
import urllib.parse
import argparse

DEFAULT_COMFY_URL = os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188").rstrip("/")
# M1b: standalone studio (`rtvp.py serve`) serves the same API; routing: rt_vp/agent_route.py
STANDALONE_URL = os.environ.get("RT_VP_STANDALONE_URL", "http://127.0.0.1:8199").rstrip("/")
_URL_PINNED = "COMFYUI_URL" in os.environ


def _http_json(method, path, payload=None, base_url=DEFAULT_COMFY_URL, timeout=35.0):
    """0.8.2: routed by the kernel (rt_vp/agent_route.py), same as the MCP server: the standalone studio wins while one
    of its pages is open, else ComfyUI first. An explicit --url (or COMFYUI_URL) pins that URL."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from rt_vp.agent_route import Router
    pinned = _URL_PINNED or base_url != DEFAULT_COMFY_URL
    res = Router(base_url, STANDALONE_URL, pinned).call(method, path, payload, timeout, tag=False)
    if isinstance(res, dict) and res.get("status") == "error" and "code" in res:
        res["status"] = "http_error"  # rt_ctl's historical status name
    return res


def cmd_lint(args):
    """0.8.2: scene check-up of the live stage."""
    q = f"?node_id={urllib.parse.quote(str(args.node_id))}" if args.node_id else ""
    res = _http_json("GET", f"/rt_3d_vp/scene/lint{q}", base_url=args.url)
    if isinstance(res, dict) and isinstance(res.get("issues"), list):
        c = res.get("counts") or {}
        print(f"错误 {c.get('error', 0)}，警告 {c.get('warn', 0)}，提示 {c.get('info', 0)}")
        for i in res["issues"]:
            print(f"[{i['level']}] {i['message']}" + (f"  → {i['hint']}" if i.get("hint") else ""))
    else:
        print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_status(args):
    q = f"?node_id={urllib.parse.quote(str(args.node_id))}" if args.node_id else ""
    res = _http_json("GET", f"/rt_3d_vp/live_state{q}", base_url=args.url)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_op(args):
    try:
        payload = json.loads(args.json_str)
    except Exception as e:
        print(json.dumps({"status": "error", "message": f"Invalid JSON: {e}"}, ensure_ascii=False, indent=2))
        sys.exit(1)
    if args.node_id and isinstance(payload, dict) and "node_id" not in payload:
        payload["node_id"] = args.node_id
    res = _http_json("POST", "/rt_3d_vp/live_command", payload=payload, base_url=args.url, timeout=args.timeout)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_file(args):
    with open(args.json_file, "r", encoding="utf-8") as f:
        payload = json.load(f)
    if args.node_id and isinstance(payload, dict) and "node_id" not in payload:
        payload["node_id"] = args.node_id
    res = _http_json("POST", "/rt_3d_vp/live_command", payload=payload, base_url=args.url, timeout=args.timeout)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_preview(args):
    passes = [p.strip() for p in args.passes.split(",") if p.strip()]
    payload = {
        "action": "capture_preview",
        "camera": args.camera,
        "frame": args.frame,
        "passes": passes,
        "width": args.width,
        "height": args.height,
    }
    if args.node_id:
        payload["node_id"] = args.node_id
    res = _http_json("POST", "/rt_3d_vp/live_command", payload=payload, base_url=args.url, timeout=45.0)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_shots_out(args):
    passes = [p.strip() for p in args.passes.split(",") if p.strip()]
    payload = {
        "action": "configure_shots_out",
        "target_model": args.model,
        "high_quality": bool(args.high_quality),
        "camera": args.camera,
        "frame": args.frame,
        "passes": passes,
        "queue_workflow": bool(args.queue),
    }
    res = _http_json("POST", "/rt_3d_vp/live_command", payload=payload, base_url=args.url, timeout=45.0)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_review(args):
    """v0.7.4: feedback left in the RT Monitor window (/rt_3d_vp/monitor)."""
    import urllib.parse as _up
    q = _up.urlencode({"unread": "0" if args.all else "1", "limit": str(args.limit), "wf": args.workflow, "agent": args.agent})
    res = _http_json("GET", f"/rt_3d_vp/review/feedback?{q}", base_url=args.url)
    ids = [e.get("id") for e in (res.get("events") or [])] if isinstance(res, dict) else []
    if ids and args.mark_read:
        res["marked_read"] = _http_json("POST", "/rt_3d_vp/review/ack", payload={"ids": ids, "wf": "all", "agent": args.agent},
                                        base_url=args.url).get("marked_read")
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_watch(args):
    """v0.7.6: block until the RT Monitor of one workflow has something for the agent, or the monitor closes.

    Exits with one JSON line: reason = feedback | monitor_closed | monitor_not_open | timeout.
    Meant to run as a background task; the agent is woken when it exits and re-arms it after answering."""
    import time as _t
    import urllib.parse as _up
    wf = args.workflow
    t0 = _t.time()
    was_open = False
    while True:
        res = _http_json("GET", "/rt_3d_vp/review/pending?" + _up.urlencode({"wf": wf, "agent": args.agent}), base_url=args.url)
        w = (res or {}).get("workflow") or {}
        if w.get("id") and wf == "active":
            wf = w["id"]  # bind to the workflow that was active when watching started
        is_open = bool(res.get("monitor_open"))
        out = {"agent": args.agent, "workflow": {"id": w.get("id"), "name": w.get("name")}, "monitor_open": is_open,
               "waited_s": round(_t.time() - t0, 1)}
        if res.get("pending"):
            print(json.dumps({"reason": "feedback", "pending": res["pending"], **out}, ensure_ascii=False))
            return
        if was_open and not is_open:
            print(json.dumps({"reason": "monitor_closed", **out}, ensure_ascii=False))
            return
        if not is_open and not was_open and _t.time() - t0 > args.open_grace:
            print(json.dumps({"reason": "monitor_not_open", **out}, ensure_ascii=False))
            return
        was_open = was_open or is_open
        if _t.time() - t0 > args.max_wait:
            print(json.dumps({"reason": "timeout", **out}, ensure_ascii=False))
            return
        _t.sleep(args.interval)


AGENT_ACTIONS = ("note", "annotate", "feedback", "chat", "confirm", "undo", "choice")


AGENT_LABELS = {"claude": "Claude", "codex": "Codex", "antigravity": "Antigravity"}


def _hook_emit(text, fmt):
    """claude: plain stdout (Claude Code UserPromptSubmit); codex: Codex hooks.json UserPromptSubmit JSON;
    antigravity: Antigravity hooks.json PreInvocation JSON (injectSteps)."""
    if fmt == "antigravity":
        print(json.dumps({"injectSteps": [{"systemMessage": {"systemMessage": text}}]}, ensure_ascii=False))
    elif fmt == "codex":
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}}, ensure_ascii=False))
    else:
        print(text)


def _read_hook_stdin():
    """Hosts pipe a JSON payload to hooks: drain what is there, never wait on an open stdin. In a thread, because select()
    takes only sockets on Windows; with os.read, because a thread waiting in sys.stdin.buffer aborts Python at exit."""
    import queue
    import threading
    raw, chunks = b"", queue.Queue()

    def pump(fd):
        chunk = b"-"
        while chunk:
            try:
                chunk = os.read(fd, 1 << 16)
            except OSError:
                chunk = b""
            chunks.put(chunk)
    try:
        if not sys.stdin.isatty():
            threading.Thread(target=pump, args=(sys.stdin.fileno(),), daemon=True).start()
            while chunk := chunks.get(timeout=0.2):
                if len(raw) < (1 << 20):
                    raw += chunk
    except Exception:  # queue.Empty: nothing more came
        pass
    return raw


def _event_line(e):
    it = e.get("item") or {}
    where = it.get("camera") or it.get("node_title") or it.get("filename") or ""
    what = e.get("note") or {"annotate": "画了批注", "confirm": "点了确认", "undo": "点了撤销"}.get(e.get("action"), e.get("action"))
    if e.get("action") == "choice" and e.get("note"):
        what = "选了：" + e["note"]
    if e.get("strokes"):
        what += f"（{len(e['strokes'])} 笔）"
    return f"- {e.get('time', '')[11:16]} {what}" + (f"  [{where}]" if where else "")


def cmd_hook(args):
    """0.8.2: prompt hook — unread RT Monitor messages for this agent become context of the next prompt (the fallback
    when no `watch` is running). 0.8.3: per agent (--agent) and per host format (--format claude|codex|antigravity).
    0.8.4: --format antigravity (hooks.json PreInvocation: runs before every model call, so each message is injected
    once per conversation; the seen ids live in ~/.cache/rtvp/hook_seen_<agent>.json).
    Silent when there is nothing, a host is down, or anything fails; never marks anything read (rt_get_review_feedback does)."""
    raw = _read_hook_stdin()
    if args.format == "claude" and not _session_uses_rt(raw):
        return  # user-scope hook: stay out of sessions that never used RT VP
    conv, seen, seen_path = None, None, None
    if args.format == "antigravity":
        try:
            conv = str((json.loads(raw.decode("utf-8", "replace") or "{}") or {}).get("conversationId") or "") or None
        except Exception:
            conv = None
        seen_path = os.path.join(os.path.expanduser("~"), ".cache", "rtvp", f"hook_seen_{args.agent}.json")
        try:
            seen = json.load(open(seen_path, encoding="utf-8"))
        except Exception:
            seen = {}
    label = AGENT_LABELS.get(args.agent, args.agent)
    import urllib.parse as _up
    try:
        found = []
        for base in dict.fromkeys([STANDALONE_URL, DEFAULT_COMFY_URL]):
            try:
                req = urllib.request.Request(base + "/rt_3d_vp/review/feedback?" + _up.urlencode(
                    {"unread": "1", "limit": "12", "wf": "active", "agent": args.agent, "peek": "1"}))
                with urllib.request.urlopen(req, timeout=args.timeout) as r:
                    res = json.loads(r.read() or b"{}")
            except Exception:
                continue
            evs = [e for e in res.get("events") or [] if e.get("action") in AGENT_ACTIONS]
            if seen is not None and conv:
                evs = [e for e in evs if e.get("id") not in set(seen.get(conv) or [])]
            if evs:
                found.append((base, (res.get("workflow") or {}).get("name"), evs))
        if not found:
            if args.format == "antigravity":
                print("{}")   # Antigravity hooks must answer with a JSON object
            return
        parts = []
        for base, wf_name, evs in found:
            host = "独立工作室" if base == STANDALONE_URL else "ComfyUI"
            lines = [_event_line(e) for e in evs[-6:]]
            parts.append(f"[RT 监视器 · {host} · {wf_name or '当前'}] 有 {len(evs)} 条给 {label} 的未读反馈：\n" + "\n".join(lines))
        _hook_emit("看反馈\n" + "\n".join(parts) + "\n（用 rt_get_review_feedback 读取完整内容和批注图，照着做；结果直接在这个对话里回复，不发到监视器。）", args.format)
        if seen is not None and conv:
            try:
                ids = (seen.get(conv) or []) + [e.get("id") for _, _, evs in found for e in evs if e.get("id")]
                seen[conv] = ids[-200:]
                seen = dict(list(seen.items())[-50:])   # the last 50 conversations
                os.makedirs(os.path.dirname(seen_path), exist_ok=True)
                with open(seen_path, "w", encoding="utf-8") as f:
                    json.dump(seen, f)
            except Exception:
                pass
    except Exception:
        if args.format == "antigravity":
            print("{}")
        return


WAKE_DIR = os.path.join(os.path.expanduser("~"), ".cache", "rtvp")
RT_TOOL_MARKERS = ('"name":"mcp__rt-3d-vp__', '"name":"mcp__rt_3d_vp__')  # a tool call of this plugin's MCP server


def _session_uses_rt(raw):
    """Claude Code hook payload (bytes) -> has the session's transcript an rt-3d-vp tool call? True when unknown."""
    try:
        tp = (json.loads(raw.decode("utf-8", "replace") or "{}") or {}).get("transcript_path")
    except Exception:
        return True
    if not tp:
        return True
    try:
        with open(tp, encoding="utf-8", errors="replace") as f:
            return any(m in line for line in f for m in RT_TOOL_MARKERS)
    except OSError:
        return True


def cmd_wake(args):
    """0.8.9: wake an idle agent session when the user sends something in the RT Monitor (Claude Code: a Stop hook with
    async + asyncRewake, so every finished turn re-arms it and nothing depends on the agent re-arming `watch`).
    Waits for a new message addressed to this agent in the active workflow of either host (keeps the agent "online"
    in the monitor meanwhile), then prints the messages and what to do on stderr and exits 2, which wakes the session.
    Exits 0 without waking when: the session never used RT VP (transcript_path in the hook payload has no rt-3d-vp tool
    call), a newer waiter of the same agent took over (the most recently active session wins), or --max-wait passed.
    Each message wakes once (ids in ~/.cache/rtvp/wake_seen_<agent>.json); the first run ever skips the backlog."""
    import signal
    if not args.any_session and not _session_uses_rt(_read_hook_stdin()):
        return
    os.makedirs(WAKE_DIR, exist_ok=True)
    pid_path = os.path.join(WAKE_DIR, f"wake_{args.agent}.pid")
    seen_path = os.path.join(WAKE_DIR, f"wake_seen_{args.agent}.json")
    me = str(os.getpid())
    try:  # replace the previous waiter of this agent (only if that pid really is one: pids get reused)
        old = int(open(pid_path).read().strip() or 0)
        with open(f"/proc/{old}/cmdline", "rb") as f:
            cmdline = f.read()
        if old != os.getpid() and b"rt_ctl.py" in cmdline and b"wake" in cmdline:
            os.kill(old, signal.SIGTERM)
    except Exception:
        pass
    with open(pid_path, "w") as f:
        f.write(me)
    first_run = not os.path.isfile(seen_path)
    try:
        seen = list(json.load(open(seen_path, encoding="utf-8")).get("ids") or [])
    except Exception:
        seen = []

    def save_seen(ids):
        with open(seen_path, "w", encoding="utf-8") as f:
            json.dump({"ids": (seen + ids)[-500:]}, f)

    hosts = list(dict.fromkeys([STANDALONE_URL, DEFAULT_COMFY_URL]))
    q = urllib.parse.urlencode({"wf": "active", "agent": args.agent})
    deadline = time.time() + args.max_wait
    while time.time() < deadline:
        try:
            if open(pid_path).read().strip() != me:
                return  # a newer session took over
        except OSError:
            return
        new = []
        for base in hosts:
            try:  # not a peek: while this waits, the monitor shows the agent as listening
                with urllib.request.urlopen(f"{base}/rt_3d_vp/review/pending?{q}", timeout=3) as r:
                    res = json.loads(r.read() or b"{}")
            except Exception:
                continue
            ids = [p["id"] for p in res.get("pending") or [] if p.get("id") and p["id"] not in seen]
            if ids:
                new.append((base, (res.get("workflow") or {}).get("name"), ids))
        if first_run:
            save_seen([i for _, _, ids in new for i in ids])
            seen = [*seen, *(i for _, _, ids in new for i in ids)]
            first_run, new = False, []
        if new:
            label = AGENT_LABELS.get(args.agent, args.agent)
            parts = []
            for base, wf_name, ids in new:
                host = "独立工作室" if base == STANDALONE_URL else "ComfyUI"
                try:
                    with urllib.request.urlopen(base + "/rt_3d_vp/review/feedback?" + urllib.parse.urlencode(
                            {"unread": "1", "limit": "20", "wf": "active", "agent": args.agent, "peek": "1"}), timeout=5) as r:
                        evs = [e for e in json.loads(r.read() or b"{}").get("events") or [] if e.get("id") in ids]
                except Exception:
                    evs = []
                lines = [_event_line(e) for e in evs[-6:]] or [f"- {len(ids)} 条新消息"]
                parts.append(f"[RT 监视器 · {host} · {wf_name or '当前'}] 用户刚在监视器里给 {label} 发了 {len(ids)} 条消息：\n" + "\n".join(lines))
            save_seen([i for _, _, ids in new for i in ids])
            print("看反馈\n" + "\n".join(parts) + "\n用 rt_get_review_feedback 读取完整内容和批注图，照着做；结果直接在这个对话里回复，不发到监视器。", file=sys.stderr)
            sys.exit(2)
        time.sleep(args.interval)


def cmd_queue(args):
    payload = {"action": "queue_comfy_workflow", "queue_workflow": True}
    res = _http_json("POST", "/rt_3d_vp/live_command", payload=payload, base_url=args.url, timeout=30.0)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_demo(args):
    demo_payload = {
        "ops": [
            {"action": "clear_scene", "keep_cameras": False},
            {"action": "set_timeline", "start_frame": 0, "end_frame": 96, "fps": 24, "current_frame": 0, "width": 1280, "height": 720},
            {"action": "set_studio_lighting", "enabled": True, "intensity": 0.25},
            {"action": "add_object", "object_type": "plane", "name": "Studio_Floor", "size": 11, "color": "#334155"},
            {"action": "add_object", "object_type": "cylinder", "name": "Center_Pedestal", "pos": [0, 0.35, 0], "scale": [1.6, 0.35, 1.6], "color": "#0ea5e9"},
            {"action": "add_object", "object_type": "character", "name": "Hero_Actor", "pos": [0, 0.70, 0], "rot": [0, 0, 0], "scale": [1, 1, 1], "color": "#f43f5e", "overrideHierarchyColor": True},
            {"action": "add_object", "object_type": "cube", "name": "Left_Pillar", "pos": [-2.4, 1.2, -1.2], "scale": [0.45, 2.4, 0.45], "color": "#10b981"},
            {"action": "add_object", "object_type": "sphere", "name": "Right_Orb", "pos": [2.2, 1.4, -0.8], "scale": [0.7, 0.7, 0.7], "color": "#a855f7"},
            {"action": "add_object", "object_type": "light_spot", "name": "Warm_Key_Light", "pos": [-3.2, 4.2, 3.0], "look_at": [0, 1.2, 0], "color": "#ffedd5", "intensity": 1.0},
            {"action": "add_object", "object_type": "light_point", "name": "Cool_Rim_Light", "pos": [3.0, 2.8, -2.5], "color": "#38bdf8", "intensity": 0.8},
            {
                "action": "add_camera",
                "id": "director_cam_1",
                "name": "Cam_Orbit_Wide",
                "pos": [-3.8, 2.1, 4.2],
                "look_at": [0, 1.35, 0],
                "fov": 45,
                "target": "Hero_Actor",
                "aimMode": "look_at"
            },
            {
                "action": "add_curve",
                "curveId": "path_curve_orbit_1",
                "name": "Orbit_Arc_Curve",
                "color": "#f97316",
                "startFrame": 0,
                "endFrame": 48,
                "controlPoints": [
                    [-3.8, 2.1, 4.2],
                    [-1.2, 2.3, 5.0],
                    [2.0, 1.9, 4.4],
                    [3.6, 1.7, 2.6]
                ],
                "bindTarget": "Cam_Orbit_Wide"
            },
            {
                "action": "add_camera",
                "id": "director_cam_2",
                "name": "Cam_Dolly_Close",
                "pos": [0, 1.65, 3.2],
                "look_at": [0, 1.55, 0],
                "fov": 35,
                "keyframes": {
                    "position": [
                        {"frame": 48, "value": [0, 1.65, 3.2], "interpolation": "smooth"},
                        {"frame": 96, "value": [0, 1.60, 1.65], "interpolation": "smooth"}
                    ]
                }
            },
            {
                "action": "set_shots",
                "replace": True,
                "shots": [
                    {"name": "Shot1_Orbit", "camera": "Cam_Orbit_Wide", "start": 0, "end": 48, "easeIn": True, "easeOut": True},
                    {"name": "Shot2_CloseIn", "camera": "Cam_Dolly_Close", "start": 48, "end": 96, "easeIn": True, "easeOut": True}
                ]
            },
            {
                "action": "set_viewport",
                "layout": "quad",
                "pane_views": ["top", "director", "left", "front"],
                "pane_pass_modes": ["shaded", "shaded", "color", "depth"]
            },
            {
                "action": "configure_shots_out",
                "target_model": "wan2.1",
                "high_quality": True,
                "camera": "All Cameras (连续合并多机位)",
                "frame": 12,
                "passes": ["shader", "color", "depth"]
            }
        ]
    }
    if args.preview:
        demo_payload["ops"].append({
            "action": "capture_preview",
            "camera": "All Cameras (连续合并多机位)",
            "frame": 12,
            "passes": ["shader", "color", "depth"]
        })
    if args.queue:
        demo_payload["queue_workflow"] = True
    res = _http_json("POST", "/rt_3d_vp/live_command", payload=demo_payload, base_url=args.url, timeout=45.0)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_validate(args):
    """v0.7.1: dry-run ops against web/ops.schema.json (no ComfyUI needed)."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from mcp_server import validate_ops
    payload = json.loads(args.json_str)
    ops = payload.get("ops") if isinstance(payload, dict) and "ops" in payload else (payload if isinstance(payload, list) else [payload])
    issues = validate_ops(ops)
    print(json.dumps({"status": "ok" if not issues else "issues", "issues": issues}, ensure_ascii=False, indent=2))
    if issues:
        sys.exit(2)


def cmd_shot_spec(args):
    res = _http_json("GET", "/rt_3d_vp/last_shot_spec", base_url=args.url)
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_render(args):
    """M1b: standalone studio only — render a shot of the open project to files."""
    body = {}
    if args.shot:
        body["shot"] = args.shot
    if args.passes:
        body["passes"] = [p.strip() for p in args.passes.split(",") if p.strip()]
    if args.width:
        body["width"] = args.width
    if args.editor_view:
        body["editor_view"] = True
    if args.no_video:
        body["video"] = False
    if args.frames:
        body["frames"] = args.frames
    if args.quality:
        q = args.quality.strip()
        body["quality"] = json.loads(q) if q.startswith("{") else q
    res = _http_json("POST", "/rt_3d_vp/standalone/render", body, base_url=args.url, timeout=max(args.timeout, 1800.0))
    if res.get("status") == "http_error" and res.get("code") == 404:
        res = {"status": "error", "message": "render needs the standalone studio (`rtvp.py serve`); in ComfyUI use shots-out + queue"}
    print(json.dumps(res, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser(description="RT 3D VP Studio Live Bridge CLI for Claude / Codex")
    parser.add_argument("--url", default=DEFAULT_COMFY_URL, help="ComfyUI server URL (default: http://127.0.0.1:8188; falls back to the standalone studio on :8199)")
    parser.add_argument("--node-id", default=None, help="Optional target RT3DStage node ID")
    parser.add_argument("--timeout", type=float, default=35.0, help="Command timeout in seconds")
    parser.add_argument("--agent", default=(os.environ.get("RTVP_AGENT") or "claude").strip().lower(),
                        help="who is talking to the RT Monitor: claude | codex | antigravity (env RTVP_AGENT; default claude)")

    sub = parser.add_subparsers(dest="subcmd", required=True)

    sub.add_parser("status", help="Inspect current live 3D Stage objects, cameras, curves, Shot Edit tracks, and color-card map")
    sub.add_parser("lint", help="Scene check-up of the live stage (duplicate ids, missing cameras / paths / models, no lights, ...)")

    p_op = sub.add_parser("op", help="Send a JSON command or batch of {'ops': [...]} to live 3D Stage")
    p_op.add_argument("json_str", help="JSON string of operation or {'ops': [...]}")

    p_file = sub.add_parser("file", help="Send operations from a JSON file to live 3D Stage")
    p_file.add_argument("json_file", help="Path to JSON file")

    p_prev = sub.add_parser("preview", help="Render offscreen preview PNGs (shader/color/depth/normal) and save to output/rt_vp_live_preview/")
    p_prev.add_argument("--camera", default="All Cameras (连续合并多机位)", help="Camera name or All Cameras")
    p_prev.add_argument("--frame", type=int, default=0, help="Frame index to capture")
    p_prev.add_argument("--passes", default="shader,color,depth", help="Comma-separated passes: shader,color,depth,normal,pose")
    p_prev.add_argument("--width", type=int, default=640)
    p_prev.add_argument("--height", type=int, default=360)

    p_so = sub.add_parser("shots-out", help="Configure 🎬Shots out node passes & camera selection")
    p_so.add_argument("--model", default="wan2.1", help="Target model (e.g. wan2.1)")
    p_so.add_argument("--camera", default="All Cameras (连续合并多机位)", help="Camera selection")
    p_so.add_argument("--frame", type=int, default=0, help="Single reference frame index")
    p_so.add_argument("--passes", default="shader,color,depth", help="Comma-separated pass list")
    p_so.add_argument("--high-quality", action="store_true", help="Enable full-resolution high quality render")
    p_so.add_argument("--queue", action="store_true", help="Immediately trigger ComfyUI Queue Prompt after configuring")

    p_val = sub.add_parser("validate", help="Dry-run ops against web/ops.schema.json (no ComfyUI needed)")
    p_val.add_argument("json_str", help="JSON op, list of ops, or {'ops': [...]}")
    sub.add_parser("shot-spec", help="Structured shot spec measured by the last 🎬Shots out run")
    sub.add_parser("queue", help="Trigger ComfyUI Queue Prompt to generate downstream video/images")
    p_rev = sub.add_parser("review", help="Read feedback from the RT Monitor window (/rt_3d_vp/monitor)")
    p_rev.add_argument("--all", action="store_true", help="Include already-read events")
    p_rev.add_argument("--limit", type=int, default=20)
    p_rev.add_argument("--mark-read", action="store_true", help="Mark returned events as read")
    p_rev.add_argument("--workflow", default="active", help="'active', a workflow id or name, or 'all'")
    p_watch = sub.add_parser("watch", help="Wait until the RT Monitor sends something to the agent (or closes)")
    p_watch.add_argument("--workflow", default="active")
    p_watch.add_argument("--interval", type=float, default=2.0)
    p_watch.add_argument("--max-wait", type=float, default=3300.0, help="seconds before exiting with reason=timeout")
    p_watch.add_argument("--open-grace", type=float, default=20.0, help="exit if no monitor window shows up within this time")
    p_hook = sub.add_parser("hook", help="Claude Code UserPromptSubmit hook: print unread RT Monitor messages for the agent "
                                         "(silent when none)")
    p_hook.add_argument("--timeout", type=float, default=1.5)
    p_hook.add_argument("--format", choices=["claude", "codex", "antigravity"], default=None,
                        help="output shape of the host's prompt hook (default: same as --agent, else claude)")
    p_wake = sub.add_parser("wake", help="Claude Code Stop hook (async + asyncRewake): exit 2 with the user's message as soon as "
                                         "the RT Monitor sends something to the agent, which wakes the idle session")
    p_wake.add_argument("--interval", type=float, default=1.0)
    p_wake.add_argument("--max-wait", type=float, default=82800.0, help="give up quietly after this many seconds (keep it under the hook timeout)")
    p_wake.add_argument("--any-session", action="store_true", help="also wake sessions that never used the rt-3d-vp tools")

    p_demo = sub.add_parser("demo", help="Build a complete multi-camera + 3D Bezier curve + Shot Edit showcase scene live in 3D Stage")
    p_demo.add_argument("--preview", action="store_true", help="Also capture shader/color/depth preview PNGs")
    p_demo.add_argument("--queue", action="store_true", help="Also trigger ComfyUI workflow generation")

    p_render = sub.add_parser("render", help="Standalone studio only: render a shot of the open project to PNG/MP4/cameras/shot spec")
    p_render.add_argument("--shot", help="Camera name of the Shot Edit shot (default: first)")
    p_render.add_argument("--passes", help="Comma list of shader,color,depth,normal,mask,pose (default: all)")
    p_render.add_argument("--width", type=int)
    p_render.add_argument("--editor-view", action="store_true", help="Raw editor scene instead of the Shots out view")
    p_render.add_argument("--no-video", action="store_true")
    p_render.add_argument("--quality", help="draft | high | cinema, or a JSON quality object (shader pass only)")
    p_render.add_argument("--frames", help="0.8.7: only these frames, e.g. 0,50,100 or first,mid,last (stills, no MP4)")

    args = parser.parse_args()
    args.agent = (args.agent or "claude").strip().lower()
    if args.subcmd == "hook" and args.format is None:
        args.format = args.agent if args.agent in ("codex", "antigravity") else "claude"
    if args.subcmd == "render":
        cmd_render(args)
    elif args.subcmd == "lint":
        cmd_lint(args)
    elif args.subcmd == "status":
        cmd_status(args)
    elif args.subcmd == "op":
        cmd_op(args)
    elif args.subcmd == "file":
        cmd_file(args)
    elif args.subcmd == "preview":
        cmd_preview(args)
    elif args.subcmd == "shots-out":
        cmd_shots_out(args)
    elif args.subcmd == "validate":
        cmd_validate(args)
    elif args.subcmd == "shot-spec":
        cmd_shot_spec(args)
    elif args.subcmd == "review":
        cmd_review(args)
    elif args.subcmd == "watch":
        cmd_watch(args)
    elif args.subcmd == "hook":
        cmd_hook(args)
    elif args.subcmd == "wake":
        cmd_wake(args)
    elif args.subcmd == "queue":
        cmd_queue(args)
    elif args.subcmd == "demo":
        cmd_demo(args)


if __name__ == "__main__":
    from rt_vp.platform_util import utf8_stdio
    utf8_stdio()
    main()
