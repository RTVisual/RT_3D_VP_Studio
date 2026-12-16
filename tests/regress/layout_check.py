#!/usr/bin/env python3
"""Viewport layout buttons (0.8.2), on the editor page of the studio (and of ComfyUI with --comfy URL):

  split      the two-pane button: left / right, click again top / bottom, again left / right; it stays highlighted and
             its icon line follows the orientation
  tri        the three-pane button: left half = Top (full height), right top = Camera, right bottom = Orbit; the pane
             headers and both splitters sit at the right places; dragging the right splitter moves only the right
             column's split
  saved      the layout is saved with the scene and restored after a reload
  screenshots  <out>/layout_split_h.png, layout_split_v.png, layout_tri.png

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/layout_check.py [--comfy http://127.0.0.1:8191] [--out DIR]
"""
import argparse
import asyncio
import base64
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


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


STATE = """(() => {
  const fr = __FRAME__;
  const w = fr ? fr.contentWindow : window;
  const a = w.studioApp || w.app;
  if (!a || !a.isReadyForSync) return null;
  const d = w.document, sm = a.sceneManager;
  const cv = sm.renderer.domElement;
  const W = cv.clientWidth || cv.width, H = cv.clientHeight || cv.height;
  const panes = sm.getPaneRects(W, H).map(p => ({i: p.index, view: p.view, x: p.x / W, y: p.y / H, w: p.w / W, h: p.h / H}));
  const vis = id => { const e = d.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
  const btn = d.getElementById('btn-layout-split-h'), tri = d.getElementById('btn-layout-tri');
  const ln = btn && btn.querySelector('svg line');
  return {layout: sm.viewportLayout, panes, W, H,
          splitActive: !!btn && btn.classList.contains('active'), triActive: !!tri && tri.classList.contains('active'),
          line: ln ? [ln.getAttribute('x1'), ln.getAttribute('y1'), ln.getAttribute('x2'), ln.getAttribute('y2')].join(',') : null,
          bars: ['pane1-overlay-bar', 'pane2-overlay-bar', 'pane3-overlay-bar', 'pane4-overlay-bar'].map(vis),
          splitter: vis('viewport-splitter-bar'), splitterV: vis('viewport-splitter-bar-v'),
          splitterVLeft: d.getElementById('viewport-splitter-bar-v')?.style.left,
          bar3Top: d.getElementById('pane3-overlay-bar')?.style.top,
          oldSplitV: !!d.getElementById('btn-layout-split-v'), title: tri ? tri.title : null, triLayout: tri ? tri.dataset.layout : null};
})()"""
CLICK = """(() => { const fr = __FRAME__; const d = fr ? fr.contentWindow.document : document;
  d.getElementById('%s').click(); return 1; })()"""


def near(a, b, tol=0.03):
    return abs(a - b) <= tol


async def run_page(url, label, out, cport, prof, reload_check=None, setup=None, frame="document.querySelector('iframe')"):
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,1000", f"--user-data-dir={prof}", f"--remote-debugging-port={cport}"]
                            + hl._gl_flags("gpu") + [url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu"))
    try:
        async with ClientSession() as sess:
            target = None
            for _ in range(150):
                try:
                    async with sess.get(f"http://127.0.0.1:{cport}/json") as rr:
                        target = next((t for t in await rr.json() if t.get("type") == "page" and url.split("/")[2] in t.get("url", "")), None)
                    if target:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with sess.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")

                async def page_ev(expr):
                    r = await cdp.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, 60)
                    res = r.get("result", {})
                    if res.get("exceptionDetails"):
                        return {"__error__": str(res["exceptionDetails"])[:300]}
                    return res.get("result", {}).get("value")

                async def frame_ev(expr):
                    return await page_ev(expr.replace("__FRAME__", frame))
                cdp.ev = frame_ev
                if setup:
                    await setup(page_ev)
                st = None
                for _ in range(120):
                    st = await cdp.ev(STATE)
                    if st:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2)

                async def click(bid):
                    await cdp.ev(CLICK % bid)
                    await asyncio.sleep(0.8)
                    return await cdp.ev(STATE)

                async def shot(name):
                    r = await cdp.send("Page.captureScreenshot", {"format": "png"})
                    p = os.path.join(out, f"{label}_{name}.png")
                    open(p, "wb").write(base64.b64decode((r.get("result") or r)["data"]))
                    return p

                # the title is translated into the page language (0.9.0 i18n): check the button itself, and that it has a tooltip
                check(f"{label}: old top/bottom button replaced by the three-pane button", st and not st["oldSplitV"] and st["triLayout"] == "tri"
                      and bool(st["title"]), str(st and [st["triLayout"], st["title"]]))
                s1 = await click("btn-layout-split-h")
                p1 = s1["panes"]
                check(f"{label}: split button -> left / right", s1["layout"] == "split-h" and len(p1) == 2 and near(p1[0]["w"], 0.5) and p1[1]["x"] > 0.4
                      and s1["splitActive"] and s1["line"] == "7,2,7,12", json.dumps(s1["panes"])[:160])
                await shot("split_h")
                s2 = await click("btn-layout-split-h")
                p2 = s2["panes"]
                check(f"{label}: click again -> top / bottom (Top / Front)", s2["layout"] == "split-v" and len(p2) == 2 and near(p2[0]["h"], 0.5)
                      and [p["view"] for p in p2] == ["top", "front"] and s2["splitActive"] and s2["line"] == "1.5,7,12.5,7")
                await shot("split_v")
                s3 = await click("btn-layout-split-h")
                check(f"{label}: and again -> left / right", s3["layout"] == "split-h" and s3["splitActive"])
                s4 = await click("btn-layout-tri")
                p4 = s4["panes"]
                ok = (s4["layout"] == "tri" and len(p4) == 3 and [p["view"] for p in p4] == ["top", "director", "orbit"]
                      and near(p4[0]["w"], 0.5) and near(p4[0]["h"], 1.0) and near(p4[1]["x"], 0.5) and near(p4[1]["h"], 0.5)
                      and near(p4[2]["x"], 0.5) and near(p4[2]["y"], 0.5) and near(p4[2]["w"], 0.5))
                check(f"{label}: three-pane: left half Top, right top Camera, right bottom Orbit", ok, json.dumps(p4)[:240])
                check(f"{label}: three-pane: headers and splitters", s4["triActive"] and not s4["splitActive"] and s4["bars"] == [True, True, True, False]
                      and s4["splitter"] and s4["splitterV"] and str(s4["splitterVLeft"]).startswith("50") and str(s4["bar3Top"]).startswith("calc(50"),
                      f"bars {s4['bars']}, splitterV left {s4['splitterVLeft']}")
                await shot("tri")
                # drag the right column's splitter to 30 % (only when the editor is on screen)
                size = await cdp.ev("(() => { const fr = __FRAME__; const w = fr ? fr.contentWindow : window; "
                                    "const r = w.document.getElementById('aspect-frame').getBoundingClientRect(); return [r.width, r.height]; })()")
                if not (isinstance(size, list) and size[0] > 100 and size[1] > 80):
                    print(f"[skip] {label}: drag check (editor not on screen: {size})")
                    if reload_check:
                        await reload_check(cdp, STATE)
                    rt.cancel()
                    return
                await cdp.ev("""(() => { const fr = __FRAME__; const w = fr ? fr.contentWindow : window; const d = w.document;
                  const sp = d.getElementById('viewport-splitter-bar-v'); const r = d.getElementById('aspect-frame').getBoundingClientRect();
                  sp.dispatchEvent(new w.PointerEvent('pointerdown', {bubbles: true, clientX: r.left + r.width * 0.75, clientY: r.top + r.height * 0.5}));
                  w.dispatchEvent(new w.PointerEvent('pointermove', {clientX: r.left + r.width * 0.75, clientY: r.top + r.height * 0.3}));
                  w.dispatchEvent(new w.PointerEvent('pointerup', {})); return 1; })()""")
                await asyncio.sleep(0.6)
                s5 = await cdp.ev(STATE)
                p5 = s5["panes"]
                check(f"{label}: dragging the right splitter moves only the right column's split",
                      near(p5[1]["h"], 0.3, 0.04) and near(p5[0]["h"], 1.0) and near(p5[0]["w"], 0.5), json.dumps(p5)[:200])
                if reload_check:
                    await asyncio.sleep(2.5)  # autosave
                    await reload_check(cdp, STATE)
                rt.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--comfy")
    ap.add_argument("--out", default=os.path.join(HERE, "captures", "layout"))
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import samples
    os.makedirs(a.out, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="rtvp_layout_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    proj = samples.copy("quickstart", os.path.join(data, "user", "rtvp_projects"), name="layoutcheck")
    port = free_port()
    S = f"http://127.0.0.1:{port}"
    srv = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", proj, "--port", str(port)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    async def reload_check(cdp, STATE):
        urllib.request.urlopen(urllib.request.Request(S + "/rt_3d_vp/standalone/project/save", data=b"{}", method="POST",
                                                      headers={"Content-Type": "application/json"}), timeout=30)
        saved = json.load(open(proj))["scene"].get("viewport_layout")
        await cdp.send("Page.reload", {})
        st = None
        await asyncio.sleep(3)
        for _ in range(120):
            st = await cdp.ev(STATE)
            if st and st["layout"] != "single":
                break
            await asyncio.sleep(0.5)
        check("studio: three-pane layout saved with the scene and restored after reload",
              saved == "tri" and st and st["layout"] == "tri" and len(st["panes"]) == 3, f"saved {saved}, restored {st and st['layout']}")
    try:
        for _ in range(60):
            try:
                urllib.request.urlopen(S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        asyncio.run(run_page(S + "/studio", "studio", a.out, free_port(), os.path.join(tmp, "c1"), reload_check))
        if a.comfy:
            # the real ComfyUI page with a 🏛️3D Stage node: the node's own editor iframe
            from rt3dvp.rt_vp import comfy_export as cx
            C = a.comfy.rstrip("/")
            wf, _, _ = cx.export_workflow(samples.scene_of("quickstart"), shot=None, gen="none", comfy_url=C, passes=["shader"],
                                          name="layoutcheck")
            A = "(window.app || window.comfyAPI?.app?.app)"

            async def setup(ev):
                for _ in range(160):
                    if await ev(f"!!({A} && {A}.graph && {A}.canvas)") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2)
                await ev("(() => { window.confirm = () => true; window.prompt = () => null; return 1; })()")
                await ev(f"(async()=>{{ await {A}.loadGraphData({json.dumps(wf)}); return 1; }})()")
                # zoom to 100 % on the stage node: ComfyUI hides DOM widgets (the editor) when zoomed out
                await ev(f"""(() => {{ const a = {A}; const n = a.graph._nodes.find(n => n.type === 'RT3DStage');
                    a.canvas.ds.scale = 1.0; a.canvas.ds.offset = [-n.pos[0] + 70, -n.pos[1] + 60];
                    a.canvas.setDirty(true, true); return 1; }})()""")
                await asyncio.sleep(3)
            asyncio.run(run_page(C + "/", "comfyui", a.out, free_port(), os.path.join(tmp, "c2"), setup=setup,
                                 frame=f"{A}.graph._nodes.find(n => n.type === 'RT3DStage')?._studioIframe"))
    finally:
        srv.terminate()
        try:
            srv.wait(10)
        except Exception:
            srv.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    print("screenshots:", a.out)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
