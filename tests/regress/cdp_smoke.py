#!/usr/bin/env python3
"""Studio smoke test over the Chrome DevTools Protocol (three.js upgrade U0+).

Starts the standalone studio on a golden scene, opens /studio in headless Chrome with remote debugging, collects
every console error/warning and uncaught exception from the page and the editor iframe, checks that the editor
came up (three.js revision, scene objects, agent channel), runs a live agent op + preview through the normal
/rt_3d_vp API, and prints a JSON report. Exit code 1 if the editor did not come up or threw exceptions.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/cdp_smoke.py --scene g1_primitives_lights --three r186
"""
import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)


def _pkg():
    import rtvp
    if "rt3dvp" not in sys.modules:
        rtvp._load_plugin_package()
    import rt3dvp
    return rt3dvp


EVALS = []
EVAL_TIMEOUT = [60.0]
SHOTS_DIR = [None]


def _post(base, path, body, timeout=60):
    req = urllib.request.Request(base + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or "{}")


def _get(base, path, timeout=30):
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        return json.loads(r.read().decode() or "{}")


async def _cdp_session(port, url_part, seconds, checks, base):
    from aiohttp import ClientSession
    async with ClientSession() as http:
        target = None
        for _ in range(100):
            try:
                async with http.get(f"http://127.0.0.1:{port}/json") as r:
                    targets = await r.json()
                target = next((t for t in targets if t.get("type") == "page" and url_part in t.get("url", "")), None)
                if target:
                    break
            except Exception:
                pass
            await asyncio.sleep(0.2)
        if not target:
            raise RuntimeError("studio page target not found")
        events = []
        async with http.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
            msg_id = 0
            pending = {}

            async def send(method, params=None, timeout=60):
                nonlocal msg_id
                msg_id += 1
                fut = asyncio.get_running_loop().create_future()
                pending[msg_id] = fut
                await ws.send_str(json.dumps({"id": msg_id, "method": method, "params": params or {}}))
                return await asyncio.wait_for(fut, timeout)

            async def reader():
                async for m in ws:
                    d = json.loads(m.data)
                    if "id" in d and d["id"] in pending:
                        pending.pop(d["id"]).set_result(d)
                        continue
                    meth = d.get("method")
                    p = d.get("params", {})
                    if meth == "Runtime.consoleAPICalled" and p.get("type") in ("error", "warning", "assert"):
                        text = " ".join(str(a.get("value", a.get("description", ""))) for a in p.get("args", []))
                        events.append({"kind": p["type"], "text": text[:500]})
                    elif meth == "Runtime.exceptionThrown":
                        ed = p.get("exceptionDetails", {})
                        events.append({"kind": "exception", "text": (ed.get("exception", {}).get("description") or ed.get("text", ""))[:800]})
                    elif meth == "Log.entryAdded" and p.get("entry", {}).get("level") in ("error", "warning"):
                        e = p["entry"]
                        events.append({"kind": "log-" + e["level"], "text": (e.get("text", "") + " " + e.get("url", ""))[:500]})

            rtask = asyncio.create_task(reader())
            await send("Runtime.enable")
            await send("Log.enable")
            # iframes share the CDP session's console stream via auto-attach of same-origin frames
            await send("Page.enable")

            async def ev(expr, timeout=60):
                r = await send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout)
                res = r.get("result", {})
                if res.get("exceptionDetails"):
                    return {"__error__": res["exceptionDetails"].get("text")}
                return res.get("result", {}).get("value")

            t0 = time.time()
            ready = None
            while time.time() - t0 < seconds:
                ready = await ev("(() => { const w = document.getElementById('frame')?.contentWindow; const a = w?.studioApp;"
                                 " return a ? { revision: w.THREE?.REVISION, build: w.RT_VP_THREE_BUILD || null, search: w.location.search,"
                                 " resolved: w.VendorLoader?.resolveThreeVersion?.() || null, compat: w.RT_VP_THREE_COMPAT || null,"
                                 " importmap: !!w.document.querySelector('script[type=importmap]'),"
                                 " objects: a.sceneManager?.sceneObjects?.size || 0, ready: !!a.isReadyForSync } : null })()")
                if ready and ready.get("ready") and ready.get("objects", 0) > 0:
                    break
                await asyncio.sleep(0.5)
            results = {"editor": ready}
            # agent op + preview through the normal API (exercises the live channel and offscreen rendering)
            loop = asyncio.get_running_loop()
            if ready and ready.get("ready"):
                await asyncio.sleep(2.0)
                for name, path, body in checks:
                    try:
                        results[name] = await loop.run_in_executor(None, _post, base, path, body)
                    except Exception as e:
                        results[name] = {"status": "error", "message": str(e)}
                await asyncio.sleep(1.0)
            # evaluated last: assets have loaded (the preview above waits for them)
            for i, expr in enumerate(EVALS):
                results[f"eval{i}"] = await ev("(() => { const w = document.getElementById('frame').contentWindow;"
                                                " const app = w.studioApp, THREE = w.THREE; return (" + expr + "); })()",
                                               timeout=EVAL_TIMEOUT[0])
                if SHOTS_DIR[0]:  # what is on screen after this expression (a WebGPU canvas reads back empty in-page)
                    import base64
                    shot = await send("Page.captureScreenshot", {"format": "png"})
                    with open(os.path.join(SHOTS_DIR[0], f"eval{i}.png"), "wb") as f:
                        f.write(base64.b64decode(shot["result"]["data"]))
            rtask.cancel()
            return results, events


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scene", default="g1_primitives_lights", help="golden scene name (tests/regress/golden/<name>)")
    ap.add_argument("--scene-file", help="any scene JSON or .rtvp.json project instead of a golden scene")
    ap.add_argument("--three", default=None, help="r187 (default build) | r186 (fallback)")
    ap.add_argument("--seconds", type=float, default=60)
    ap.add_argument("--gl", default="gpu", choices=["gpu", "swiftshader"])
    ap.add_argument("--webgpu", action="store_true", help="Chrome switches that expose WebGPU (as headless renders of "
                    "WebGPU projects use); without them a WebGPU project runs on three's WebGL2 fallback backend")
    ap.add_argument("--out", help="write the JSON report here too")
    ap.add_argument("--stage", action="store_true", help="load the golden's stage.json (what Shots out renders) instead of scene.json")
    ap.add_argument("--shots", help="directory: a page screenshot after each --eval (evalN.png)")
    ap.add_argument("--eval-timeout", type=float, default=60, help="seconds per --eval expression (default 60)")
    ap.add_argument("--eval", action="append", default=[],
                    help="JS expression evaluated in the editor iframe (app, THREE in scope); repeatable")
    a = ap.parse_args()
    EVALS.extend(a.eval)
    EVAL_TIMEOUT[0] = a.eval_timeout
    SHOTS_DIR[0] = a.shots

    pkg = _pkg()
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl

    data = tempfile.mkdtemp(prefix="rtvp_smoke_")
    comfy_input = os.path.abspath(os.path.join(PLUGIN, "..", "..", "input"))
    if os.path.isdir(comfy_input):
        os.symlink(comfy_input, os.path.join(data, "input"))
    host = sa.StandaloneHost(data_root=data)
    project = ProjectStore(host.projects_dir())
    if a.scene_file:
        doc = json.load(open(a.scene_file, encoding="utf-8"))
        scene = doc["scene"] if isinstance(doc.get("scene"), dict) else doc
        a.scene = os.path.basename(a.scene_file).split(".")[0]
    else:
        scene = json.load(open(os.path.join(HERE, "golden", a.scene, "stage.json" if a.stage else "scene.json"), encoding="utf-8"))
    project.new(a.scene, scene)
    srv = sa.StandaloneServer(host, project=project).start()
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_smoke_chrome_")
    url = f"{srv.base_url}/studio" + (f"?three={a.three}" if a.three else "")
    cmd = [hl.find_chrome(), "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
           "--mute-audio", "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}",
           "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] + hl._gl_flags(a.gl) + (
           hl._pu.webgpu_flags(a.gl) if a.webgpu else []) + [url]
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    checks = [
        ("state", "/rt_3d_vp/live_state", {}),
        ("live_op", "/rt_3d_vp/live_command", {"ops": [{"action": "upsert_object", "id": "smoke_cube", "type": "cube",
                                                        "name": "SmokeCube", "pos": [0, 1, 0], "color": "#ff2266"}]}),
        ("preview", "/rt_3d_vp/live_command", {"ops": [{"action": "capture_preview", "passes": ["shader", "depth"],
                                                        "width": 320, "height": 180}]}),
    ]
    try:
        results, events = asyncio.run(_cdp_session(port, "/studio", a.seconds, checks, srv.base_url))
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        srv.stop()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(data, ignore_errors=True)

    def short(r):
        if not isinstance(r, dict):
            return r
        return {k: r.get(k) for k in ("status", "message", "applied_ops", "preview_files") if k in r}

    exceptions = [e for e in events if e["kind"] == "exception"]
    errors = [e for e in events if e["kind"] in ("error", "log-error", "assert")]
    warnings = [e for e in events if "warning" in e["kind"]]
    report = {
        "three_requested": a.three, "scene": a.scene, "editor": results.get("editor"),
        "live_op": short(results.get("live_op")), "preview": short(results.get("preview")),
        "cameras": sorted(f"{c.get('name')}" for c in ((results.get("state") or {}).get("stage") or {}).get("cameras", [])),
        "object_types": dict(sorted(__import__("collections").Counter(o.get("type") for o in ((results.get("state") or {}).get("stage") or {}).get("objects", [])).items())),
        "evals": [results.get(f"eval{i}") for i in range(len(EVALS))],
        "exceptions": exceptions, "errors": errors,
        "warnings_unique": sorted({w["text"] for w in warnings})[:60], "warning_count": len(warnings),
    }
    print(json.dumps(report, ensure_ascii=False, indent=1))
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=1)
    ok = bool(results.get("editor") and results["editor"].get("ready")) and not exceptions
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
