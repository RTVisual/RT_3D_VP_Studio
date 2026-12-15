#!/usr/bin/env python3
"""Headless studio + RT Monitor in the studio (0.8.2).

  headless     `rtvp serve --headless`: a hidden editor page starts by itself; the agent edits with no UI open
               (live_command add_object), the project autosaves
  hand-over    a studio page opens: the hidden editor hands over (its last edit is in the project, nothing lost), stops,
               the visible page shows everything; agent commands go to the visible page only
  come back    the page closes: the hidden editor comes back after a few seconds and answers the agent again
  monitor      /rt_3d_vp/monitor works in the studio: the open project is its "workflow", renders of the project are
               items (video served by /rt_3d_vp/review/file), feedback from the monitor reaches rt_get_review_feedback

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/headless_studio_check.py
"""
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def http(method, url, body=None, timeout=120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_for(fn, secs=40, step=0.5):
    end = time.time() + secs
    while time.time() < end:
        try:
            v = fn()
            if v:
                return v
        except Exception:
            pass
        time.sleep(step)
    return None


def comfy_monitor(C):
    """The RT Monitor on ComfyUI (its routes come from the kernel table since 0.8.2): workflows, feedback, file route."""
    import uuid
    page = urllib.request.urlopen(C + "/rt_3d_vp/monitor", timeout=10).status
    wid = "mcheck" + uuid.uuid4().hex[:10]
    http("POST", C + "/rt_3d_vp/review/active_workflow", {"id": wid, "name": "monitor_check"})
    act = http("GET", C + "/rt_3d_vp/review/active_workflow")
    ev = http("POST", C + "/rt_3d_vp/review/submit", {"action": "chat", "note": "ComfyUI 监视器测试", "workflow": {"id": wid}})
    fb = http("GET", C + f"/rt_3d_vp/review/feedback?wf={wid}&unread=1")
    try:
        bad = urllib.request.urlopen(C + "/rt_3d_vp/review/file?filename=passwd&subfolder=../../../../etc&type=output", timeout=5).status
    except urllib.error.HTTPError as e:
        bad = e.code
    check("ComfyUI: the monitor (kernel routes) — page, active workflow, feedback, file route confined",
          page == 200 and act.get("host") == "comfyui" and (act.get("active") or {}).get("id") == wid
          and ev.get("status") == "ok" and any(e.get("note") == "ComfyUI 监视器测试" for e in fb.get("events") or []) and bad == 404,
          f"page {page}, host {act.get('host')}, file {bad}")
    http("POST", C + "/rt_3d_vp/review/ack", {"all": True, "wf": wid})


def main():
    import argparse
    import urllib.error  # noqa: F401
    ap = argparse.ArgumentParser()
    ap.add_argument("--comfy", help="a running ComfyUI with this plugin: also check its RT Monitor")
    args = ap.parse_args()
    if args.comfy:
        comfy_monitor(args.comfy.rstrip("/"))
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import headless as hl, samples
    tmp = tempfile.mkdtemp(prefix="rtvp_headless_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    proj = samples.copy("quickstart", os.path.join(data, "user", "rtvp_projects"), name="hlcheck")
    port = free_port()
    S = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if k != "COMFYUI_URL"}
    env.update(RT_VP_STANDALONE_URL=S, RTVP_MCP_TARGET="studio")
    srv = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", proj, "--port", str(port),
                            "--headless"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    procs = [srv]

    def mcp(name, **args):
        msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input=json.dumps(msg) + "\n",
                           capture_output=True, text=True, env=env, timeout=150)
        return json.loads(json.loads(p.stdout.splitlines()[0])["result"]["content"][0]["text"])

    def info():
        return http("GET", S + "/rt_3d_vp/standalone/info", timeout=3)

    def file_has(oid):
        return oid in json.dumps(json.load(open(proj))["scene"].get("objects"))

    def add(oid, x):
        return http("POST", S + "/rt_3d_vp/live_command", {"ops": [{"action": "add_object", "id": oid, "object_type": "cube",
                                                                      "pos": [x, 0.5, 4]}], "detail": "summary", "timeout": 60})
    try:
        i0 = wait_for(lambda: (lambda d: d if d.get("background_editor") else None)(info()), 60)
        check("headless: the hidden editor starts by itself", bool(i0) and i0.get("headless") and i0.get("visible_editors") == 0,
              str({k: (i0 or {}).get(k) for k in ("headless", "background_editor", "visible_editors", "editors_connected")}))
        time.sleep(3)
        r = add("HL_Cube1", -3)
        ok1 = r.get("status") == "ok" and any(o.get("id") == "HL_Cube1" for o in r.get("applied_ops") or [])
        saved = wait_for(lambda: file_has("HL_Cube1"), 20)
        check("headless: agent edits with no UI open, the project autosaves", ok1 and bool(saved), f"{r.get('status')} saved={bool(saved)}")
        st = mcp("rt_inspect_stage")
        cnt = st.get("counts") or (st.get("stage") or {}).get("counts") or {}
        check("MCP routes to the headless studio", str(st.get("_host", "")).startswith("standalone") and cnt.get("objects", 0) >= 9,
              f"{st.get('_host')} {cnt.get('objects')} objects")

        # monitor: a render of the project shows up
        rr = mcp("rt_render_shot", shot="CamWide", passes=["shader"], width=320, wait=45)
        items = wait_for(lambda: (lambda d: d if d.get("items") else None)(http("GET", S + "/rt_3d_vp/review/items?wf=active")), 30)
        wf = (items or {}).get("workflow") or {}
        it = ((items or {}).get("items") or [{}])[0]
        q = urllib.parse.urlencode({"filename": it.get("filename", ""), "subfolder": it.get("subfolder", ""), "type": "output"})
        code = urllib.request.urlopen(S + "/rt_3d_vp/review/file?" + q, timeout=10).status if it.get("filename") else 0
        check("monitor: the open project is the workflow; its render is an item, served by /review/file",
              rr.get("status") == "ok" and wf.get("project") == "hlcheck" and it.get("kind") == "take" and it.get("camera") == "CamWide"
              and it["filename"].endswith(".mp4") and code == 200, f"{wf.get('name')} {it.get('kind')} {it.get('node_title')} {code}")
        # the monitor window is open (its heartbeat) and the agent waits for it (rt_ctl watch, run in the background)
        wfd = {"id": wf.get("id"), "name": wf.get("name")}
        http("POST", S + "/rt_3d_vp/review/presence", {"wf": wfd})
        stop_beat = []

        def beat():
            while not stop_beat:
                try:
                    http("POST", S + "/rt_3d_vp/review/presence", {"wf": wfd}, timeout=3)
                except Exception:
                    pass
                time.sleep(2)
        import threading
        threading.Thread(target=beat, daemon=True).start()
        watch = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rt_ctl.py"), "watch", "--interval", "0.5", "--max-wait", "60"],
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env)
        time.sleep(2)
        prev = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input=json.dumps(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "rt_capture_preview",
                                                                            "arguments": {"passes": ["shader"], "width": 320}}}) + "\n",
            capture_output=True, text=True, env=env, timeout=150)
        blocks = json.loads(prev.stdout.splitlines()[0])["result"]["content"]
        pres = json.loads(blocks[0]["text"])
        check("monitor open: rt_capture_preview keeps the previews out of the chat (they are in the monitor)",
              pres.get("shown_in_monitor") is True and not any(b.get("type") == "image" for b in blocks) and pres.get("preview_files"),
              f"{len(blocks)} blocks, shown_in_monitor={pres.get('shown_in_monitor')}")
        pv = http("GET", S + "/rt_3d_vp/review/items?wf=active").get("items") or []
        check("the preview is an item of the project's monitor", any(x.get("kind") == "stage_preview" for x in pv))
        ev = http("POST", S + "/rt_3d_vp/review/submit", {"action": "chat", "note": "球再大一点", "item": {k: it.get(k) for k in (
            "filename", "subfolder", "type", "kind", "camera", "take", "host")}})
        try:
            wout = json.loads(watch.communicate(timeout=30)[0].strip().splitlines()[-1])
        except Exception as e:
            wout = {"error": str(e)}
        check("rt_ctl watch wakes the agent when the user writes in the monitor", wout.get("reason") == "feedback"
              and wout.get("pending") and (wout.get("workflow") or {}).get("name") == "hlcheck", str(wout)[:160])
        hook = subprocess.run([sys.executable, os.path.join(PLUGIN, "rt_ctl.py"), "hook"], capture_output=True, text=True, env=env, timeout=20)
        check("prompt hook: the unread message becomes context of the next prompt", "球再大一点" in hook.stdout and "CamWide" in hook.stdout
              and "hlcheck" in hook.stdout, hook.stdout.strip()[:200])
        stop_beat.append(1)
        fb = mcp("rt_get_review_feedback")
        evs = fb.get("events") or []
        check("monitor feedback reaches rt_get_review_feedback (with the shot)", ev.get("status") == "ok" and any(
            e.get("note") == "球再大一点" and (e.get("item") or {}).get("camera") == "CamWide" for e in evs), str(evs)[:200])

        # a visible studio page opens -> hand-over
        add("HL_Cube2", -1.5)  # edit right before the page opens (must not be lost)
        cport = free_port()
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1600,900", f"--user-data-dir={os.path.join(tmp, 'c')}",
                                       f"--remote-debugging-port={cport}"] + hl._gl_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        i1 = wait_for(lambda: (lambda d: d if d.get("visible_editors") == 1 and not d.get("background_editor") else None)(info()), 40)
        check("hand-over: a studio page opens, the hidden editor stops", bool(i1), str(info())[:160])
        time.sleep(4)
        snap = http("GET", S + "/rt_3d_vp/standalone/project")
        st2 = mcp("rt_inspect_stage", query="HL_Cube")
        rows = json.dumps(st2)
        check("hand-over: nothing lost (both agent cubes in the file and in the visible page)",
              file_has("HL_Cube2") and "HL_Cube1" in rows and "HL_Cube2" in rows and not snap.get("handoff_pending"),
              f"file {file_has('HL_Cube2')}, page {'HL_Cube2' in rows}")
        r3 = add("HL_Cube3", 0)
        saved3 = wait_for(lambda: file_has("HL_Cube3"), 20)
        check("agent commands go to the visible page", r3.get("status") == "ok" and bool(saved3) and info().get("editors_connected") == 1)

        # the page closes -> the hidden editor comes back
        p = procs.pop()
        p.terminate()
        p.wait(10)
        i2 = wait_for(lambda: (lambda d: d if d.get("background_editor") and d.get("visible_editors") == 0 else None)(info()), 40)
        check("come back: the hidden editor returns after the page closes", bool(i2), str(info())[:160])
        time.sleep(3)
        r4 = add("HL_Cube4", 1.5)
        saved4 = wait_for(lambda: file_has("HL_Cube4"), 20)
        st4 = mcp("rt_inspect_stage", query="HL_Cube")
        check("come back: the agent edits again; earlier edits still there",
              r4.get("status") == "ok" and bool(saved4) and all(f"HL_Cube{i}" in json.dumps(st4) for i in (1, 2, 3, 4)))
    finally:
        for p in procs:
            try:
                p.terminate()
                p.wait(10)
            except Exception:
                p.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
