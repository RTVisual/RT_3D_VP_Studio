#!/usr/bin/env python3
"""M5 checks: RT VP <-> ComfyUI round trip.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/comfy/m5_check.py [--comfy http://127.0.0.1:8191]

  roundtrip  scene -> project workflow -> load_scene / ProjectStore.open / `rtvp.py import` -> identical scene
  offline    project workflow export without any ComfyUI (built-in node specs)
  send       export with --send: the workflow lands in ComfyUI's library and reads back identically
  studio     POST /rt_3d_vp/standalone/comfy_export on a standalone server (none + flf2v, errors)
  mcp        rt_open_in_comfyui through mcp_server.py (stdio), pinned to that server
  ui         the studio page's "发送到 ComfyUI" button (headless Chrome)
Real-frontend loading and execution are covered by frontend_roundtrip.py and docs/COMFY_ROUNDTRIP.md.
"""
import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, os.path.join(PLUGIN, "tests", "regress"))
GOLDEN = os.path.join(PLUGIN, "tests", "regress", "golden")
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--comfy", default=os.environ.get("RTVP_COMFY_ENGINE_URL", "http://127.0.0.1:8191"))
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import comfy_export as cx
    from rt3dvp.rt_vp.render_request import load_scene
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import standalone as sa
    tmp = tempfile.mkdtemp(prefix="rtvp_m5_")
    up = cx.comfy_reachable(a.comfy)
    try:
        scene, _ = load_scene(os.path.join(GOLDEN, "g5_lights", "scene.json"))
        # ------------------------------------------------------------- offline + round trip
        res = cx.export_to_files(scene, os.path.join(tmp, "x"), name="g5", gen="none", passes=["shader", "depth"],
                                 comfy_url="http://127.0.0.1:9")  # nothing there: built-in specs
        wf = json.load(open(res["file"]))
        types = [n["type"] for n in wf["nodes"]]
        check("offline: project workflow without ComfyUI", res["node_definitions"].startswith("built-in")
              and types == ["RT3DStage", "RTShotsOut", "SaveImage", "SaveImage"], str(types))
        back, src = load_scene(res["file"])
        check("roundtrip: load_scene(exported) == scene", back == scene and src["kind"] == "workflow")
        st_node = next(n for n in wf["nodes"] if n["type"] == "RT3DStage")
        check("0.8.5: no Time Set; the stage keeps the scene's own time range (no time date input linked)",
              not any((i.get("name") == "time date" and i.get("link") is not None) for i in st_node.get("inputs") or []), str(st_node.get("inputs"))[:200])
        store = ProjectStore(os.path.join(tmp, "projects"))
        store.open(res["file"])
        check("roundtrip: ProjectStore.open(exported)", store.snapshot()["scene"] == scene)
        env = dict(os.environ)
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", os.path.join(tmp, "data"), "import",
                            res["file"], "--name", "g5_back"], capture_output=True, text=True, env=env, timeout=120)
        proj = os.path.join(tmp, "data", "user", "rtvp_projects", "g5_back.rtvp.json")

        def unlinked(sc):  # S1 (0.8.2): a project's scene carries meta.rtvp_project = {file, revision}
            sc = json.loads(json.dumps(sc))
            (sc.get("meta") or {}).pop("rtvp_project", None)
            return sc
        pscene = json.load(open(proj))["scene"] if os.path.isfile(proj) else {}
        ok = os.path.isfile(proj) and unlinked(pscene) == scene
        check("roundtrip: `rtvp.py import` -> .rtvp.json", ok, (p.stdout + p.stderr).strip()[-160:])
        check("roundtrip: the imported project scene is linked to its file",
              (pscene.get("meta") or {}).get("rtvp_project") == {"file": "g5_back.rtvp.json", "revision": 1},
              str((pscene.get("meta") or {}).get("rtvp_project")))
        # project -> workflow -> project -> workflow: identical graphs (deterministic export; the link marker aside)
        wf2, api2, _ = cx.export_workflow(unlinked(pscene), gen="none", passes=("shader", "depth"), name="g5")
        api1 = json.load(open(res["api_file"]))
        check("roundtrip: second export identical", api1 == api2)
        # ------------------------------------------------------------- generation exports + send
        if not up:
            check("send / generation exports (skipped: no ComfyUI)", True, a.comfy)
        else:
            for gen in ("i2i", "flf2v", "h3"):
                r = cx.export_to_files(scene, os.path.join(tmp, "x"), name="g5", gen=gen, prompt="photoreal still life",
                                       send=True, comfy_url=a.comfy)
                path = urllib.parse.quote(r["sent"]["path"], safe="") if r.get("sent") else ""
                got = None
                if path:
                    with urllib.request.urlopen(f"{a.comfy}/api/userdata/{path}", timeout=30) as resp:
                        got = json.loads(resp.read())
                check(f"send: {gen} workflow in ComfyUI library", got == json.load(open(r["file"])),
                      f"{r['nodes']} nodes -> {r['sent'] and r['sent']['path']}")
            try:
                cx.export_to_files(scene, os.path.join(tmp, "x"), gen="flf2v", comfy_url=a.comfy)
                check("export: generation without prompt refused", False)
            except cx.ExportError as e:
                check("export: generation without prompt refused", "prompt" in str(e))
        try:
            cx.export_to_files(scene, os.path.join(tmp, "x"), gen="flf2v", prompt="x", comfy_url="http://127.0.0.1:9")
            check("export: generation without ComfyUI refused", False)
        except cx.ExportError as e:
            check("export: generation without ComfyUI refused", "running ComfyUI" in str(e))
        # ------------------------------------------------------------- studio route + MCP + UI
        data = os.path.join(tmp, "sdata")
        os.makedirs(data)
        os.symlink(os.path.abspath(os.path.join(PLUGIN, "..", "..", "input")), os.path.join(data, "input"))
        host = sa.StandaloneHost(data_root=data)
        project = ProjectStore(host.projects_dir())
        project.open(os.path.join(GOLDEN, "g5_lights", "scene.json"))
        os.environ["RTVP_COMFY_ENGINE_URL"] = a.comfy
        srv = sa.StandaloneServer(host, project=project).start()
        try:
            def post(path, body):
                req = urllib.request.Request(srv.base_url + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
                try:
                    return json.loads(urllib.request.urlopen(req, timeout=120).read())
                except urllib.error.HTTPError as e:
                    return json.loads(e.read() or b"{}") | {"http": e.code}
            r = post("/rt_3d_vp/standalone/comfy_export", {"gen": "none", "passes": ["shader"], "send": up})
            check("studio route: project workflow", r.get("status") == "ok" and os.path.isfile(r["file"])
                  and r["file"].startswith(os.path.join(data, "output", "rtvp_comfy")) and (bool(r.get("sent")) == up),
                  f"{r.get('file')} sent={r.get('sent') and r['sent']['path']}")
            r = post("/rt_3d_vp/standalone/comfy_export", {"gen": "flf2v", "send": False})
            check("studio route: flf2v without prompt -> 400", r.get("http") == 400 and "prompt" in r.get("message", ""))
            env = dict(os.environ, COMFYUI_URL=srv.base_url)
            msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "rt_open_in_comfyui", "arguments": {
                "gen": "i2i" if up else "none", "prompt": "photoreal still life", "send": up}}}
            p = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input=json.dumps(msg) + "\n",
                               capture_output=True, text=True, env=env, timeout=120)
            rep = json.loads(json.loads(p.stdout.splitlines()[0])["result"]["content"][0]["text"])
            check("mcp: rt_open_in_comfyui", rep.get("status") == "ok" and rep.get("gen") == ("i2i" if up else "none"),
                  f"{rep.get('nodes')} nodes, sent {rep.get('sent') and rep['sent']['path']}")
            asyncio.run(ui_check(srv.base_url, up))
        finally:
            srv.stop()
            os.environ.pop("RTVP_COMFY_ENGINE_URL", None)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fails = [r for r in RESULTS if not r[1]]
    print(f"\n{'ALL PASS' if not fails else f'{len(fails)} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


async def ui_check(base, up):
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    prof = tempfile.mkdtemp(prefix="m5_ui_")
    port = 9435
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions",
                             "--window-size=1500,950", f"--user-data-dir={prof}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [base + "/studio"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        async with ClientSession() as http:
            t = None
            for _ in range(150):
                try:
                    async with http.get(f"http://127.0.0.1:{port}/json") as r:
                        t = next((x for x in await r.json() if x.get("type") == "page" and "/studio" in x.get("url", "")), None)
                    if t:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with http.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(http, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")

                async def ev(expr):
                    r = await cdp.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True})
                    return r.get("result", {}).get("result", {}).get("value")

                for _ in range(120):
                    if await ev("!!document.getElementById('frame').contentWindow.studioApp?.isReadyForSync"):
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2)
                await ev("document.getElementById('bRender').click(), 1")
                for _ in range(40):
                    if await ev("document.getElementById('rShot').value"):
                        break
                    await asyncio.sleep(0.25)
                await ev("document.getElementById('cGen').value='none', document.getElementById('cGo').click(), 1")
                txt = ""
                for _ in range(80):
                    txt = await ev("document.getElementById('comfyResult').textContent") or ""
                    if txt and "导出中" not in txt:
                        break
                    await asyncio.sleep(0.25)
                exc = [e for e in cdp.events if e["kind"] == "exception"]
                ok = (("已放进 ComfyUI 工作流列表" in txt) if up else ("已导出文件" in txt)) and not exc
                check("ui: studio 发送到 ComfyUI button", ok, txt.replace("\n", " | ")[:160])
                rt.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        shutil.rmtree(prof, ignore_errors=True)


if __name__ == "__main__":
    main()
