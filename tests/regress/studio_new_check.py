#!/usr/bin/env python3
"""Studio “新建” (new project) on a real studio page (headless Chrome).

  new         with a project open, 新建 + 确定 shows a blank editor (the editor ignores an empty scene, so the studio
              reloads it) and the project becomes `untitled` (unsaved)
  again       add an object in the blank project, 新建 again -> blank again
  no loop     the editor is reloaded once per 新建, not continuously
  cancel      取消 keeps the scene

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/studio_new_check.py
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
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def http(method, url, body=None, timeout=60):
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


# objects the editor shows (iframe app), without helpers
COUNT = """(() => { const w = document.querySelector('iframe')?.contentWindow; const a = w && (w.studioApp || w.app);
  if (!a || !a.isReadyForSync) return -1;
  return [...a.sceneManager.sceneObjects.values()].filter(r => r && r.data && !r.parentId &&
    !['grid', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle'].includes(r.data.type)).length; })()"""


async def main_async():
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import headless as hl, samples

    tmp = tempfile.mkdtemp(prefix="rtvp_new_check_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    proj = samples.copy("quickstart", os.path.join(data, "user", "rtvp_projects"), name="newcheck")
    port, cport = free_port(), free_port()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", proj, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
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
        async with ClientSession() as sess:
            target = None
            for _ in range(150):
                try:
                    async with sess.get(f"http://127.0.0.1:{cport}/json") as rr:
                        target = next((t for t in await rr.json() if t.get("type") == "page" and "/studio" in t.get("url", "")), None)
                    if target:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with sess.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")

                async def wait_count(pred, secs=40):
                    n = None
                    for _ in range(int(secs * 2)):
                        n = await cdp.ev(COUNT)
                        if isinstance(n, int) and pred(n):
                            return n
                        await asyncio.sleep(0.5)
                    return n

                n0 = await wait_count(lambda n: n >= 8)
                await asyncio.sleep(2)
                # count editor (re)starts from here on
                await cdp.ev("(() => { window.__ready = 0; window.addEventListener('message', e => { if (e.data?.type === 'STUDIO_READY') window.__ready++; }); return 1; })()")
                await cdp.ev("(() => { window.confirm = () => false; document.getElementById('bNew').click(); return 1; })()")
                await asyncio.sleep(2)
                check("取消 keeps the scene", await cdp.ev(COUNT) == n0, f"{n0} objects")
                await cdp.ev("(() => { window.confirm = () => true; document.getElementById('bNew').click(); return 1; })()")
                n1 = await wait_count(lambda n: n >= 0 and n < 3)
                await asyncio.sleep(4)
                n1b = await cdp.ev(COUNT)
                snap = http("GET", S + "/rt_3d_vp/standalone/project")
                label = await cdp.ev("document.getElementById('proj').textContent")
                check("新建 + 确定 -> blank editor, project untitled (unsaved)",
                      isinstance(n1b, int) and 0 <= n1b < 3 and n0 >= 8 and snap.get("path") is None and label == "untitled",
                      f"{n0} -> {n1b} objects, path {snap.get('path')}, label {label}")
                r1 = await cdp.ev("window.__ready")
                # edit the blank project, then 新建 again
                http("POST", S + "/rt_3d_vp/live_command", {"ops": [{"action": "add_object", "id": "NewCheckCube", "object_type": "cube",
                                                                         "pos": [0, 0.5, 0]}], "detail": "summary"})
                await wait_count(lambda n: n >= 1 + (n1b or 0))
                await asyncio.sleep(2)
                await cdp.ev("(() => { document.getElementById('bNew').click(); return 1; })()")
                n2 = await wait_count(lambda n: n >= 0 and n < 3 and n == n1b)
                await asyncio.sleep(4)
                has_cube = await cdp.ev("(() => { const w = document.querySelector('iframe')?.contentWindow; const a = w && (w.studioApp || w.app); return !!a?.sceneManager?.sceneObjects?.has('NewCheckCube'); })()")
                check("新建 again after editing the blank project -> blank again", n2 == n1b and has_cube is False, f"{n2} objects, cube {has_cube}")
                r2 = await cdp.ev("window.__ready")
                await asyncio.sleep(5)
                r3 = await cdp.ev("window.__ready")
                check("one editor reload per 新建, no reload loop", r1 == 1 and r2 == 2 and r3 == 2, f"{r1}, {r2}, {r3}")
                rt.cancel()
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
