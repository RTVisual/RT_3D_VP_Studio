#!/usr/bin/env python3
"""0.8.9 RT Monitor "Send" wakes the agent session (`rt_ctl.py wake`, Claude Code Stop hook with asyncRewake).

Runs a private review server (temp output dir, temp HOME), so the real monitor's messages are never touched.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/monitor_wake_check.py

  1. a session that never used the rt-3d-vp tools is not armed (exit 0 at once)
  2. the first run skips the backlog; a message sent afterwards wakes at once: exit 2, its text on stderr
  3. while waiting, the monitor shows the agent as listening (online)
  4. a message sent to another agent does not wake Claude
  5. a newer waiter replaces the older one (only the latest session is woken)
  6. a message wakes only once
"""
import asyncio
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RT_CTL = os.path.join(PLUGIN, "rt_ctl.py")
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(ok)
    print(f"[{'PASS' if ok else 'FAIL'}] {name}  {detail}")


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def main():
    from aiohttp import web
    from rt_vp import review
    tmp = tempfile.mkdtemp(prefix="rtvp_wake_")
    out_dir = os.path.join(tmp, "output")
    os.makedirs(out_dir)

    class Host:
        def output_dir(self):
            return out_dir

        def input_dir(self):
            return out_dir

    review.configure(Host())
    wf = {"id": "waketest" + uuid.uuid4().hex[:8], "name": "wake_test"}
    review.set_active(wf)
    port = free_port()
    base = f"http://127.0.0.1:{port}"

    def serve():
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        app = web.Application()
        for method, path, handler in review.routes_table(os.path.join(PLUGIN, "web")):
            app.router.add_route(method, path, handler)
        runner = web.AppRunner(app)
        loop.run_until_complete(runner.setup())
        loop.run_until_complete(web.TCPSite(runner, "127.0.0.1", port).start())
        loop.run_forever()

    threading.Thread(target=serve, daemon=True).start()
    time.sleep(0.5)

    def send(note, to="claude"):
        req = urllib.request.Request(base + "/rt_3d_vp/review/submit", json.dumps(
            {"action": "chat", "to": to, "note": note, "workflow": wf}).encode(), {"Content-Type": "application/json"})
        return json.loads(urllib.request.urlopen(req, timeout=5).read())["event"]["id"]

    def online():
        d = json.loads(urllib.request.urlopen(f"{base}/rt_3d_vp/review/agents?wf={wf['id']}", timeout=5).read())
        return next(a["online"] for a in d["agents"] if a["id"] == "claude")

    # PYTHONIOENCODING: the streams a Western Windows gives Python; the programs must still talk UTF-8 to their host
    # sitecustomize: select() refuses pipes, as on Windows
    with open(os.path.join(tmp, "sitecustomize.py"), "w") as f:
        f.write("import select\ndef _no(*a): raise OSError(10038, 'not a socket')\nselect.select = _no\n")
    env = dict(os.environ, HOME=tmp, RT_VP_STANDALONE_URL=base, COMFYUI_URL=base, PYTHONIOENCODING="cp1252", PYTHONPATH=tmp)
    rt_session = os.path.join(tmp, "rt.jsonl")
    with open(rt_session, "w") as f:
        f.write(json.dumps({"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "t1", "name": "mcp__rt-3d-vp__rt_inspect_stage", "input": {}}]}}, separators=(",", ":")) + "\n")
    other_session = os.path.join(tmp, "other.jsonl")
    with open(other_session, "w") as f:
        f.write(json.dumps({"type": "user", "message": {"content": "fix a bug; see rt_ctl.py and rt_inspect_stage"}}) + "\n")

    def waiter(transcript):
        p = subprocess.Popen([sys.executable, RT_CTL, "wake", "--interval", "0.2"], env=env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8")
        p.stdin.write(json.dumps({"hook_event_name": "Stop", "transcript_path": transcript}))
        p.stdin.close()
        return p

    # 1
    p = waiter(other_session)
    try:
        rc = p.wait(timeout=10)
    except subprocess.TimeoutExpired:
        p.kill()
        rc = None
    check("session without rt-3d-vp tool calls is not armed", rc == 0, f"exit {rc}")

    # 2 + 3
    send("backlog from before the hook existed")
    p = waiter(rt_session)
    time.sleep(1.5)
    check("first run skips the backlog", p.poll() is None)
    check("monitor shows the agent listening while it waits", online())
    # 4
    send("only for codex", to="codex")
    time.sleep(1.0)
    check("a message to another agent does not wake Claude", p.poll() is None)
    t0 = time.time()
    send("把田埂边缘再柔和一点\n第二行")
    try:
        rc = p.wait(timeout=10)
    except subprocess.TimeoutExpired:
        p.kill()
        rc = None
    err = p.stderr.read()
    check("Send wakes the session at once (exit 2)", rc == 2, f"exit {rc}, {time.time() - t0:.1f}s")
    check("the wake text starts with 看反馈 and carries the message",
          err.startswith("看反馈") and "把田埂边缘再柔和一点" in err and "rt_get_review_feedback" in err and "backlog" not in err, err.strip().splitlines()[0][:80] if err else "")

    # 5
    a = waiter(rt_session)
    time.sleep(1.0)
    b = waiter(rt_session)
    try:
        rc_a = a.wait(timeout=5)
    except subprocess.TimeoutExpired:
        a.kill()
        rc_a = None
    check("a newer waiter replaces the older one", rc_a is not None and rc_a != 2 and b.poll() is None, f"old exit {rc_a}")

    # 6
    time.sleep(1.0)
    check("an already-delivered message does not wake again", b.poll() is None)
    send("second message")
    try:
        rc = b.wait(timeout=10)
    except subprocess.TimeoutExpired:
        b.kill()
        rc = None
    err = b.stderr.read()
    check("the next message wakes the new waiter", rc == 2 and "second message" in err and "田埂" not in err, f"exit {rc}")

    # 7: the prompt hook (user scope) only speaks in sessions that used RT VP
    def prompt_hook(transcript):
        return subprocess.run([sys.executable, RT_CTL, "hook"], env=env, input=json.dumps({"transcript_path": transcript}),
                              capture_output=True, encoding="utf-8", timeout=20).stdout
    check("prompt hook stays silent in a session without rt-3d-vp tool calls", prompt_hook(other_session) == "")
    out = prompt_hook(rt_session)
    check("prompt hook brings 看反馈 + unread messages into an RT session", out.startswith("看反馈") and "second message" in out, out[:60])

    # Antigravity runs the hook before every model call: one conversation gets a message once
    send("for antigravity", to="antigravity")
    agy = [subprocess.run([sys.executable, RT_CTL, "--agent", "antigravity", "hook"], env=env, input='{"conversationId": "c1"}',
                          capture_output=True, encoding="utf-8", timeout=20).stdout.strip() for _ in range(2)]
    check("Antigravity gets a message once per conversation", "for antigravity" in agy[0] and agy[1] == "{}", str(agy)[:120])
    # a host that leaves stdin open: no waiting, clean exit
    p = subprocess.Popen([sys.executable, RT_CTL, "hook"], env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        rc = p.wait(timeout=10)
    except subprocess.TimeoutExpired:
        p.kill()
        rc = None
    check("an open stdin does not hold the hook up", rc == 0 and not p.stderr.read(), f"exit {rc}")

    # 8: the MCP server on the same streams: Chinese and emoji both ways
    ask = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "没有这个工具🎬", "arguments": {}}}
    out = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], env=env, capture_output=True, encoding="utf-8", timeout=20,
                         input=json.dumps(ask, ensure_ascii=False) + '\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n').stdout.splitlines()
    check("MCP server talks UTF-8 whatever the system code page", "没有这个工具🎬" in out[0] and "rt_inspect_stage" in out[1], str(out)[:120])

    print(("ALL PASS" if all(RESULTS) else "FAILED") + f" ({len(RESULTS)} checks)")
    sys.exit(0 if all(RESULTS) else 1)


if __name__ == "__main__":
    main()
