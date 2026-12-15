#!/usr/bin/env python3
"""S1 (0.8.2): one project file, ComfyUI 🏛️3D Stage node and standalone studio editing it in turn.

Needs a running ComfyUI with this plugin whose user folder is <X>/user (the test's projects live in <X>/user/rtvp_projects
and the studio is started with --data-dir <X>), e.g.

    main.py --port 8191 --cpu --disable-all-custom-nodes --whitelist-custom-nodes RT_3D_VP_Studio --user-directory <X>/user
    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/comfy/s1_link_check.py --comfy http://127.0.0.1:8191

  kernel    create / lock / renew / takeover / release / save (not_holder, conflict) / path refusal / newest_scene
  studio    holds the lock while its page is open; read-only + follows while ComfyUI edits; takes the lock back when free
  comfyui   a linked stage node: shows the link, follows studio saves, "接管" takes the lock, its edits land in the file
"""
import argparse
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
sys.path.insert(0, os.path.join(PLUGIN, "tests", "regress"))
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def http(method, url, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}
    except (urllib.error.URLError, ConnectionError, TimeoutError):
        return 0, {}


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_for(fn, timeout=30, every=0.5):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if v:
            return v
        time.sleep(every)
    return None


async def comfy_page(comfy, chrome_port, prof):
    """Open ComfyUI in headless Chrome; returns (proc, http session, cdp, reader task)."""
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,1000", f"--user-data-dir={prof}", f"--remote-debugging-port={chrome_port}"]
                            + hl._gl_flags("gpu") + [comfy + "/"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    sess = ClientSession()
    t = None
    for _ in range(150):
        try:
            async with sess.get(f"http://127.0.0.1:{chrome_port}/json") as r:
                t = next((x for x in await r.json() if x.get("type") == "page" and comfy.split("//")[1] in x.get("url", "")), None)
            if t:
                break
        except Exception:
            pass
        await asyncio.sleep(0.2)
    ws = await sess.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0)
    cdp = CDP(sess, ws)
    task = asyncio.create_task(cdp.reader())
    await cdp.send("Runtime.enable")
    return proc, sess, cdp, task


async def js(cdp, expr, timeout=60):
    r = await cdp.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout)
    res = r.get("result", {})
    if res.get("exceptionDetails"):
        return {"__error__": str(res["exceptionDetails"])[:400]}
    return res.get("result", {}).get("value")


async def main_async(a):
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import project_link as pl
    from rt3dvp.rt_vp import comfy_export as cx
    from rt3dvp.rt_vp import headless as hl
    C = a.comfy.rstrip("/")
    st, lst = http("GET", C + "/rt_3d_vp/project/link/list")
    pdir = lst.get("projects_dir")
    check("ComfyUI serves the link API", st == 200 and pdir, str(pdir))
    if not pdir or os.path.basename(os.path.dirname(pdir)) != "user":
        print("ComfyUI's user folder must be <X>/user (see the docstring)")
        return
    data_root = os.path.dirname(os.path.dirname(pdir))
    tmp = tempfile.mkdtemp(prefix="rtvp_s1_check_")
    name = f"s1check_{int(time.time())}"
    scene = json.load(open(os.path.join(PLUGIN, "tests", "regress", "golden", "g5_lights", "scene.json")))
    procs, file = [], None
    try:
        # ------------------------------------------------------------ kernel API
        st, r = http("POST", C + "/rt_3d_vp/project/link/create", {"name": name, "scene": scene})
        file = r.get("file")
        check("create project", st == 200 and r.get("revision") == 1, str(r)[:120])
        L = C + "/rt_3d_vp/project/link"
        _, r1 = http("POST", L + "/lock", {"file": file, "holder": "A", "host": "test"})
        _, r2 = http("POST", L + "/lock", {"file": file, "holder": "B", "host": "test"})
        check("lock: first holder gets it, second sees held", r1.get("status") == "ok" and r2.get("status") == "held")
        st, r = http("POST", L + "/save", {"file": file, "holder": "B", "base_revision": 1, "scene": scene})
        check("save by a non-holder -> 409 not_holder", st == 409 and r.get("code") == "not_holder")
        st, r = http("POST", L + "/save", {"file": file, "holder": "A", "base_revision": 1, "scene": scene})
        check("save by the holder -> revision 2", st == 200 and r.get("revision") == 2)
        st, r = http("POST", L + "/save", {"file": file, "holder": "A", "base_revision": 1, "scene": scene})
        check("stale base revision -> 409 conflict", st == 409 and r.get("code") == "conflict")
        _, r = http("POST", L + "/lock", {"file": file, "holder": "B", "host": "test", "action": "takeover"})
        _, r2 = http("POST", L + "/lock", {"file": file, "holder": "A", "host": "test"})
        check("takeover moves the lock; the old holder sees held", r.get("status") == "ok" and r2.get("status") == "held")
        http("POST", L + "/lock", {"file": file, "holder": "B", "action": "release"})
        st, _ = http("GET", L + "/scene?file=" + urllib.request.quote("../../secret"))
        st2, _ = http("POST", L + "/create", {"name": "../../escape_try", "scene": {}})
        inside = os.path.isfile(os.path.join(pdir, "escape_try.rtvp.json"))
        outside = os.path.exists(os.path.join(os.path.dirname(os.path.dirname(pdir)), "escape_try.rtvp.json"))
        for f in ("escape_try.rtvp.json",):
            try:
                os.remove(os.path.join(pdir, f))
            except OSError:
                pass
        check("paths are confined to the projects folder", st == 404 and inside and not outside, f"{st} {st2}")
        stale = pl.stamp(json.loads(json.dumps(scene)), file, 1)
        newer, note = pl.newest_scene(stale, pdir)
        check("run time: a stale node copy renders the newer file", newer is not stale and pl.link_of(newer)["revision"] == 2, note)

        # ------------------------------------------------------------ studio holds the lock while its page is open
        sport = free_port()
        S = f"http://127.0.0.1:{sport}"
        procs.append(subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data_root, "serve",
                                       os.path.join(pdir, file), "--port", str(sport)],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        wait_for(lambda: http("GET", S + "/rt_3d_vp/standalone/info")[0] == 200, 30)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions",
                                       "--mute-audio", "--window-size=1600,900", f"--user-data-dir={os.path.join(tmp, 'c1')}",
                                       "--remote-debugging-port=0"] + hl._gl_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        lk = wait_for(lambda: (http("GET", L + "/info?file=" + file)[1].get("lock") or {}).get("host") == "studio", 40)
        check("studio takes the lock once its page is open", bool(lk))

        # ------------------------------------------------------------ ComfyUI page with a linked stage node
        _, sc = http("GET", L + "/scene?file=" + file)
        wf, _, _ = cx.export_workflow(sc["scene"], shot=None, gen="none", comfy_url=C, passes=["shader"], name=name)
        proc, sess, cdp, task = await comfy_page(C, free_port(), os.path.join(tmp, "c2"))
        procs.append(proc)
        A = "(window.app || window.comfyAPI?.app?.app)"
        for _ in range(160):
            if await js(cdp, f"!!({A} && {A}.graph && {A}.canvas)") is True:
                break
            await asyncio.sleep(0.5)
        await asyncio.sleep(2)
        await js(cdp, "window.confirm = () => true; window.prompt = () => null; 1")
        await js(cdp, f"(async()=>{{ await {A}.loadGraphData({json.dumps(wf)}); return 1; }})()")
        NODE = f"{A}.graph._nodes.find(n => n.type === 'RT3DStage')"
        st_node = None
        for _ in range(60):
            st_node = await js(cdp, f"(() => {{ const n = {NODE}; const L = n && n._rtProjectLink; return L ? {{file: L.file, rev: L.revision, holding: L.holding, lockHost: L.lock && L.lock.host}} : null; }})()")
            if st_node and st_node.get("file") and st_node.get("lockHost"):
                break
            await asyncio.sleep(1)
        check("ComfyUI node picks up the link, read-only while the studio edits",
              bool(st_node) and st_node.get("file") == file and not st_node.get("holding") and st_node.get("lockHost") == "studio", str(st_node))
        wlabels = await js(cdp, f"{NODE}.widgets.filter(w => ['project','edit','在独立工作室打开'].includes(w.name) || /编辑|只读/.test(w.label || '')).map(w => [w.name, w.label || '', String(w.value)])")
        check("node shows native project widgets", isinstance(wlabels, list) and len(wlabels) >= 3, str(wlabels)[:200])

        # studio edit -> file -> ComfyUI follows
        st, r = http("POST", S + "/rt_3d_vp/live_command", {"ops": [{"action": "upsert_object", "id": "S1_FromStudio",
                                                                     "object_type": "sphere", "pos": [1, 1, 1]}], "detail": "summary"})
        rev_s = wait_for(lambda: (lambda d: d["revision"] if "S1_FromStudio" in json.dumps(d.get("scene")) else None)(http("GET", L + "/scene?file=" + file)[1]), 20)
        check("studio edit autosaved into the project", bool(rev_s), f"revision {rev_s}")
        got = None
        for _ in range(20):
            got = await js(cdp, f"(() => {{ const n = {NODE}; return {{has: (n._savedSceneData || '').includes('S1_FromStudio'), rev: n._rtProjectLink.revision}}; }})()")
            if got and got.get("has"):
                break
            await asyncio.sleep(1)
        check("ComfyUI node follows the studio save", bool(got) and got.get("has") and got.get("rev") == rev_s, str(got))

        # ComfyUI takes over -> studio read-only
        await js(cdp, f"(() => {{ const n = {NODE}; const w = n.widgets.find(w => w.name === 'edit' || /接管|在这里编辑/.test(w.label || '')); w.callback(); return 1; }})()")
        await asyncio.sleep(1.5)
        hold = await js(cdp, f"{NODE}._rtProjectLink.holding")
        ro = wait_for(lambda: http("GET", S + "/rt_3d_vp/standalone/project")[1].get("read_only") is True, 15)
        check("“接管” in ComfyUI: node holds the lock, studio becomes read-only", hold is True and bool(ro))
        st, r = http("POST", S + "/rt_3d_vp/standalone/project/scene", {"scene": scene, "autosave": True})
        check("studio refuses edits while read-only (409)", st == 409 and r.get("code") in ("read_only", "not_holder"), str(st))

        # ComfyUI edit -> file -> studio follows
        await js(cdp, f"(() => {{ const n = {NODE}; const w = n._studioIframe.contentWindow; const sApp = w.studioApp || w.app; "
                      f"return !!sApp; }})()")
        st, r = http("POST", C + "/rt_3d_vp/live_command", {"ops": [{"action": "upsert_object", "id": "S1_FromComfy",
                                                                     "object_type": "cube", "pos": [2, 0.5, 2]}],
                                                             "detail": "summary"})
        rev_c = wait_for(lambda: (lambda d: d["revision"] if "S1_FromComfy" in json.dumps(d.get("scene")) else None)(http("GET", L + "/scene?file=" + file)[1]), 20)
        check("ComfyUI edit saved into the project", bool(rev_c) and rev_c > (rev_s or 0), f"revision {rev_c} (live_command {st})")
        fol = wait_for(lambda: "S1_FromComfy" in json.dumps(http("GET", S + "/rt_3d_vp/standalone/project")[1].get("scene")), 20)
        check("studio follows the ComfyUI save", bool(fol))

        # S2 (0.8.2): "在独立工作室打开" while ComfyUI edits: save, bake into the file, hand the lock over, open the studio
        rev_before = http("GET", L + "/info?file=" + file)[1].get("revision")
        await js(cdp, "window.__opened = []; window.open = (u) => { window.__opened.push(u); "
                      "return { location: { set href(v) { window.__opened.push(v); } } }; }; 1")
        await js(cdp, f"(() => {{ const n = {NODE}; n.widgets.find(w => w.name === '在独立工作室打开').callback(); return 1; }})()")
        opened = None
        for _ in range(30):
            opened = await js(cdp, "window.__opened")
            if isinstance(opened, list) and len(opened) >= 2:
                break
            await asyncio.sleep(0.5)
        handed = wait_for(lambda: http("GET", S + "/rt_3d_vp/standalone/project")[1].get("read_only") is False, 25)
        info = http("GET", L + "/info?file=" + file)[1]
        check("“在独立工作室打开”: bakes, hands the lock to the studio, opens the studio tab",
              isinstance(opened, list) and opened[:1] == ["about:blank"] and len(opened) == 2
              and opened[1].endswith("/studio?project=" + urllib.parse.quote(file)) and bool(handed)
              and info.get("revision", 0) >= (rev_before or 0),
              f"opened {opened}, studio editing {bool(handed)}, revision {rev_before} -> {info.get('revision')}")

        # ComfyUI page closes -> lock released -> studio edits again
        await js(cdp, "window.dispatchEvent(new Event('beforeunload')); 1")
        back = wait_for(lambda: http("GET", S + "/rt_3d_vp/standalone/project")[1].get("read_only") is False, 25)
        check("ComfyUI releases on leave; studio takes the lock back", bool(back))
        await sess.close()
        task.cancel()
    finally:
        for p in procs:
            p.terminate()
            try:
                p.wait(10)
            except Exception:
                p.kill()
        if file:
            for f in (os.path.join(pdir, file), os.path.join(pdir, file) + ".lock"):
                try:
                    os.remove(f)
                except OSError:
                    pass
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--comfy", default="http://127.0.0.1:8191")
    a = ap.parse_args()
    asyncio.run(main_async(a))
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
