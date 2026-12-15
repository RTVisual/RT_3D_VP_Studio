#!/usr/bin/env python3
"""S4 (0.8.2): camera motion for a shot in the studio (web/js/motion_panel.js), no ComfyUI Camera Control node.

On a real studio page (headless Chrome) with the living_room sample (Closeup = a static camera):
  op         set_shot_motion orbit on Closeup (MCP rt_apply_stage_ops) -> packet `studio_motion`, target = the camera's
             look-at target; an unknown motion is refused with the list of motions
  render     the static shot now moves; the saved project renders the same from the CLI (rtvp render) as live
  kernel     the 3D Stage build (what ComfyUI runs before Shots out) carries the packet; lint does not flag it as a
             ComfyUI-only packet
  remove     motion none -> the render is byte-identical to the original again
  UI         selecting the camera shows the 运镜 row with the 18 motions and the shot it applies to

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/motion_check.py
"""
import asyncio
import glob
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
sys.path.insert(0, HERE)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def http(method, url, body=None, timeout=300):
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


async def main_async():
    import numpy as np
    from PIL import Image
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import headless as hl, samples, scene_lint
    from rt3dvp.rt_vp.render_request import prepare_stage_output

    tmp = tempfile.mkdtemp(prefix="rtvp_motion_check_")
    data = os.path.join(tmp, "data")
    pdir = os.path.join(data, "user", "rtvp_projects")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    proj = samples.copy("living_room", pdir, name="motioncheck")
    port = free_port()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", proj, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    env = {k: v for k, v in os.environ.items() if k != "COMFYUI_URL"}
    env.update(RT_VP_STANDALONE_URL=S, RTVP_MCP_TARGET="studio")

    def mcp(name, **args):
        msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input=json.dumps(msg) + "\n",
                           capture_output=True, text=True, env=env, timeout=120)
        return json.loads(json.loads(p.stdout.splitlines()[0])["result"]["content"][0]["text"])

    L = lambda f: np.asarray(Image.open(f).convert("RGB"), dtype=np.int16)

    def render():
        r = http("POST", S + "/rt_3d_vp/standalone/render", {"shot": "Closeup", "passes": ["shader"], "width": 320, "video": False})
        return sorted(glob.glob(f"{r['out_dir']}/shader/*.png"))

    def diff(fa, fb):
        return max(int(np.abs(L(x) - L(y)).max()) for x, y in zip(fa, fb)) if fa and len(fa) == len(fb) else -1

    def saved_scene(pred):
        for _ in range(30):
            sc = http("GET", S + "/rt_3d_vp/standalone/project")["scene"]
            if pred(sc):
                return sc
            time.sleep(0.5)
        return sc

    def closeup(sc):
        return next(s for s in sc["camera_shots"] if s.get("cameraName") == "Closeup")

    cport = free_port()
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1600,900", f"--user-data-dir={os.path.join(tmp, 'c')}",
                                       f"--remote-debugging-port={cport}"] + hl._gl_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        for _ in range(60):
            if http("GET", S + "/rt_3d_vp/standalone/info")["editors_connected"]:
                break
            time.sleep(0.5)
        time.sleep(3)
        base = render()
        still = max(int(np.abs(L(base[0]) - L(f)).max()) for f in base)
        r = mcp("rt_apply_stage_ops", ops=[{"action": "set_shot_motion", "camera": "Closeup", "motion": "dance"}])
        ap = (r.get("applied_ops") or [{}])[0]
        check("unknown motion is refused with the list of motions", ap.get("skipped") and "orbit" in (ap.get("motions") or []), str(ap)[:160])
        r = mcp("rt_apply_stage_ops", ops=[{"action": "set_shot_motion", "camera": "Closeup", "motion": "orbit", "strength": 1.5}])
        ap = (r.get("applied_ops") or [{}])[0]
        check("set_shot_motion orbit on the Closeup shot (target = the camera's look-at target)",
              ap.get("motion") == "orbit" and ap.get("label") == "环绕" and ap.get("target") == "Person" and ap.get("strength") == 1.5,
              str(ap)[:200])
        sc = saved_scene(lambda s: any(p.get("_portName") == "studio_motion" for p in closeup(s).get("embeddedControlPackets") or []))
        pk = [p for p in closeup(sc).get("embeddedControlPackets") or [] if p.get("_portName") == "studio_motion"]
        check("packet saved in the shot (port studio_motion)", len(pk) == 1 and pk[0]["motion_script"] == "orbit", str(pk)[:160])
        moved = render()
        mv = max(int(np.abs(L(moved[0]) - L(f)).max()) for f in moved)
        check("the static shot now moves", still == 0 and mv > 40 and diff(base, moved) > 0, f"static {still}, moving {mv}")
        http("POST", S + "/rt_3d_vp/standalone/project/save", {})
        cli = os.path.join(tmp, "cli")
        subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", proj, "--shot", "Closeup",
                        "--width", "320", "--passes", "shader", "--no-video", "--out", cli], capture_output=True, text=True, timeout=600)
        cf = sorted(glob.glob(f"{cli}/shader/*.png"))
        check("CLI render of the saved project == live render", diff(moved, cf) == 0, str(diff(moved, cf)))
        stage = prepare_stage_output(json.load(open(proj))["scene"])
        sp = [p for s in stage["camera_shots"] if s.get("cameraName") == "Closeup" for p in s.get("embeddedControlPackets") or []]
        codes = [i["code"] for i in scene_lint.lint(json.load(open(proj))["scene"])["issues"]]
        check("kernel stage build (ComfyUI) carries the packet; lint does not call it ComfyUI-only",
              [p.get("motion_script") for p in sp] == ["orbit"] and "camera_packet" not in codes and "static_camera_prompt" not in codes,
              f"{[p.get('motion_script') for p in sp]} {codes}")

        # UI row
        async with ClientSession() as sess:
            target = None
            for _ in range(50):
                async with sess.get(f"http://127.0.0.1:{cport}/json") as rr:
                    target = next((t for t in await rr.json() if t.get("type") == "page" and "/studio" in t.get("url", "")), None)
                if target:
                    break
                await asyncio.sleep(0.2)
            async with sess.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                ui = await cdp.ev("""(async () => {
                    app.sceneManager.selectObject ? app.sceneManager.selectObject('cam_close') : (app.sceneManager.selectedObjectId = 'cam_close');
                    app.updateInspector();
                    await new Promise(r => setTimeout(r, 800));
                    const doc = document.querySelector('iframe')?.contentDocument || document;
                    return {row: !!doc.getElementById('prop-motion-row'), sel: !!doc.getElementById('prop-motion')};
                })()""")
                rt.cancel()
        check("UI: 0.8.5 has no camera 运镜 row any more (agents only)",
              isinstance(ui, dict) and not ui.get("row") and not ui.get("sel"), str(ui)[:200])

        r = mcp("rt_apply_stage_ops", ops=[{"action": "set_shot_motion", "camera": "Closeup", "motion": "none"}])
        saved_scene(lambda s: not any(p.get("_portName") == "studio_motion" for p in closeup(s).get("embeddedControlPackets") or []))
        back = render()
        check("motion none -> byte-identical to the original", diff(base, back) == 0, str(diff(base, back)))
    finally:
        for p in procs:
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
    asyncio.run(main_async())
