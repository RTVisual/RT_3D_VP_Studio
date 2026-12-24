#!/usr/bin/env python3
"""Agent channel checks (0.8.2): compact stage views (rt_vp/agent_view.py) and host routing (rt_vp/agent_route.py).

Starts its own studio (`rtvp.py serve` on golden g1, ~150 objects, in a temporary data folder) and opens the studio page
in headless Chrome as the editor, then talks to it through mcp_server.py over stdio:

  views     rt_inspect_stage summary is small and complete (counts), query / ids narrow it, detail=full still works;
            rt_apply_stage_ops echoes only the touched objects; rt_capture_preview returns files + an inline image
  routing   studio with a page open is called first; without one ComfyUI first (needs --comfy); pinning; studio-only
            routes and job lookups fall through to the other host
  .blend    rt_import_blend makes a project in the running studio and opens it, waiting over several calls (needs the
            sand3d environment: Blender as a Python module)

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/agent/agent_check.py [--comfy http://127.0.0.1:8191]
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def get(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read())


class Mcp:
    def __init__(self, env):
        self.p = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, text=True, env=env)
        self.n = 0

    def tool(self, name, **args):
        self.n += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": "tools/call",
                                       "params": {"name": name, "arguments": args}}) + "\n")
        self.p.stdin.flush()
        while True:
            m = json.loads(self.p.stdout.readline())
            if m.get("id") == self.n:
                break
        blocks = m["result"]["content"]
        txt = blocks[0]["text"]
        return json.loads(txt), len(txt.encode("utf-8")), sum(len(b["data"]) for b in blocks if b.get("type") == "image")

    def close(self):
        self.p.terminate()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--comfy", help="a running ComfyUI with this plugin, for the two-host routing checks")
    a = ap.parse_args()
    from rt_vp import headless
    from rt_vp.agent_route import Router, job_found, not_404
    chrome = headless.find_chrome()
    if not chrome:
        check("chrome found", False, "no Chrome / Chromium")
        sys.exit(1)
    tmp = tempfile.mkdtemp(prefix="rtvp_agent_check_")
    os.makedirs(os.path.join(tmp, "data", "input"), exist_ok=True)
    port = free_port()
    studio = f"http://127.0.0.1:{port}"
    scene = os.path.join(PLUGIN, "tests", "regress", "golden", "g1_primitives_lights", "scene.json")
    srv = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", os.path.join(tmp, "data"),
                            "serve", scene, "--port", str(port)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    browser = None
    mcp = None
    try:
        for _ in range(60):
            try:
                get(studio + "/rt_3d_vp/standalone/info", 1)
                break
            except Exception:
                time.sleep(0.5)
        mode = "gpu"
        browser = subprocess.Popen([chrome, "--headless=new", "--no-first-run", "--no-default-browser-check",
                                    "--disable-extensions", "--mute-audio", "--window-size=1600,900",
                                    f"--user-data-dir={os.path.join(tmp, 'chrome')}", "--remote-debugging-port=0",
                                    "--disable-background-timer-throttling", "--disable-renderer-backgrounding"]
                                   + headless._gl_flags(mode) + [studio + "/studio"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=headless._gl_env(mode))
        n_objs = 0
        for _ in range(90):
            try:
                st = get(studio + "/rt_3d_vp/live_state?detail=summary", 5)
                n_objs = ((st.get("stage") or {}).get("counts") or {}).get("objects", 0)
                if n_objs > 100:
                    break
            except Exception:
                pass
            time.sleep(1)
        check("studio page connected with the scene", n_objs > 100, f"{n_objs} objects")

        env = {k: v for k, v in os.environ.items() if k not in ("COMFYUI_URL", "RTVP_MCP_TARGET")}
        env["RT_VP_STANDALONE_URL"] = studio
        mcp = Mcp(env)
        d, size, _ = mcp.tool("rt_inspect_stage")
        cnt = (d.get("stage") or {}).get("counts") or {}
        check("inspect summary: complete counts, under 20 KB", size < 20000 and cnt.get("objects") == n_objs,
              f"{size} bytes, {cnt.get('objects')} objects, host {d.get('_host')}")
        f, fsize, _ = mcp.tool("rt_inspect_stage", detail="full")
        check("inspect detail=full still returns everything", fsize > 3 * size and f["stage"].get("color_pass_map"), f"{fsize} bytes")
        first = next((o for o in d["stage"]["objects"] if o.get("type") not in ("grid", "plane")), {})
        q, _, _ = mcp.tool("rt_inspect_stage", query=first.get("id", "")[:6])
        check("query narrows the rows", 0 < len(q["stage"]["objects"]) < len(d["stage"]["objects"]), f"{len(q['stage']['objects'])} rows")
        i, _, _ = mcp.tool("rt_inspect_stage", ids=[first.get("id")])
        check("ids -> full row in details", [x.get("id") for x in i["stage"].get("details", [])] == [first.get("id")])
        r, rsize, _ = mcp.tool("rt_apply_stage_ops", ops=[{"action": "upsert_object", "id": "AgentCheck_Ball", "object_type": "sphere",
                                                            "radius": 0.5, "pos": [0, 0.5, 0], "color": "#ff0000"}])
        check("apply ops echoes only touched objects", r.get("status") == "ok" and rsize < 4000
              and [x.get("id") for x in (r.get("stage") or {}).get("details", [])] == ["AgentCheck_Ball"], f"{rsize} bytes")
        cam = (d["stage"].get("camera_shots") or [{}])[0].get("camera") or "All Cameras (连续合并多机位)"
        c, csize, isize = mcp.tool("rt_capture_preview", camera=cam, frame=0, passes=["shader"], width=480, height=270)
        check("preview: small JSON + inline image", c.get("preview_files") and csize < 4000 and isize > 1000,
              f"json {csize} bytes, image {isize} b64 chars")
        mcp.tool("rt_apply_stage_ops", ops=[{"action": "delete_object", "id": "AgentCheck_Ball"}])
        lt, lsize, _ = mcp.tool("rt_lint_stage")
        check("rt_lint_stage: issues + counts of the live stage", isinstance(lt.get("issues"), list)
              and set(lt.get("counts") or {}) == {"error", "warn", "info"} and lsize < 8000,
              f"{lt.get('counts')} ({lsize} bytes)")

        audio = {"name": "score", "file": "audio/score.wav", "start": 3}
        mcp.tool("rt_apply_stage_ops", ops=[{"action": "set_audio", "tracks": [audio]}, {"action": "set_environment", "preset": "dusk"},
                                            {"action": "set_render_profile", "quality": {"ssaa": 2}}])
        for detail in ("summary", "full"):
            st = mcp.tool("rt_inspect_stage", detail=detail)[0]["stage"]
            check(f"inspect {detail}: soundtrack, environment and render profile read back", (st.get("audio_tracks") or [{}])[0].get("file") == audio["file"]
                  and ((st.get("environment") or {}).get("sky") or {}).get("preset") == "dusk"
                  and ((st.get("render_profile") or {}).get("quality") or {}).get("ssaa") == 2,
                  str([st.get(k) for k in ("audio_tracks", "environment", "render_profile")])[:300])

        # routing
        comfy = (a.comfy or "http://127.0.0.1:1").rstrip("/")
        r1 = Router(comfy, studio, pinned=False, target="")
        check("studio page open -> studio first", [k for k, _ in r1.order()][0] == "standalone")
        check("pin / RTVP_MCP_TARGET", [k for k, _ in Router(comfy, studio, pinned=True, target="").order()] == ["comfyui"]
              and [k for k, _ in Router(comfy, studio, pinned=False, target="studio").order()] == ["standalone"])
        r2 = Router(comfy, studio, pinned=False, target="")
        r2.studio_has_editor = lambda: False
        check("no studio page -> ComfyUI first", [k for k, _ in r2.order()][0] == "comfyui")
        res = r2.call("GET", "/rt_3d_vp/standalone/shots", find=not_404)
        check("studio-only route reaches the studio", (res or {}).get("_host", "").startswith("standalone"), (res or {}).get("_host"))
        res = r2.call("GET", "/rt_3d_vp/gen/job?id=nope", find=job_found)
        check("unknown job id -> error after asking the hosts", (res or {}).get("status") == "error")
        if a.comfy:
            res = r2.call("GET", "/rt_3d_vp/live_state")
            check("ComfyUI answers when it is first", (res or {}).get("_host", "").startswith("comfyui"), (res or {}).get("_host"))

        # a .blend
        import mcp_server  # in this process, to make it answer long before any import can be done
        import rtvp
        rtvp._load_plugin_package()
        from rt3dvp.rt_vp import sand3d_build
        python, blend = sand3d_build.default_python(), os.path.join(tmp, "Agent Check.blend")
        check("rt_import_blend: no such file -> error", mcp.tool("rt_import_blend", path=blend)[0].get("status") == "error")
        check("rt_import_blend: unknown job -> error", mcp.tool("rt_import_blend", job_id="blend_0")[0].get("status") == "error")
        if not os.path.isfile(python):
            print("SKIP: rt_import_blend, the sand3d environment is not installed:", sand3d_build.SETUP)
        else:
            subprocess.run([python, "-I", "-B", "-c", "import bpy, sys; bpy.ops.wm.save_as_mainfile(filepath=sys.argv[1])", blend],
                           check=True, stdout=subprocess.DEVNULL, timeout=120)
            with open(blend, "rb") as f:
                before = f.read()
            mcp.tool("rt_project", action="save")
            mcp_server.STANDALONE_URL, mcp_server.MAX_WAIT = studio, 0.1
            res, again = (mcp_server._import_blend({"path": blend}) for _ in range(2))
            mcp_server.MAX_WAIT, waits = 1, 0
            check("rt_import_blend: still running -> job_id, the same import when asked again",
                  res.get("status") == "running" and again.get("job_id") == res.get("job_id"), f"{res} {again}")
            p, end = mcp_server._BLEND_JOBS[res["job_id"]][0], time.time() + 180
            while p.returncode is None and time.time() < end:  # only looks, does not ask: a finished import nobody collects looks alive to others
                time.sleep(0.5)
            check("rt_import_blend: its end shows without asking", p.returncode is not None)
            while res.get("status") == "running" and waits < 180:
                res, waits = mcp_server._import_blend({"job_id": res["job_id"]}), waits + 1
            proj = str(res.get("project"))
            check("rt_import_blend: project made in the studio's folder", res.get("status") == "ok" and proj.startswith(tmp) and os.path.isfile(proj),
                  f"{waits} more calls, {res}")
            shown = get(studio + "/rt_3d_vp/standalone/project").get("path")
            check("rt_import_blend: open in the studio", bool(shown) and os.path.realpath(shown) == os.path.realpath(proj), str(shown))
            with open(blend, "rb") as f:
                check("rt_import_blend: the .blend is not written", f.read() == before)
    finally:
        for p in (mcp,):
            if p:
                p.close()
        for p in (browser, srv):
            if p:
                p.terminate()
                try:
                    p.wait(10)
                except Exception:
                    p.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
