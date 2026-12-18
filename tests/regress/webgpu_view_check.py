#!/usr/bin/env python3
"""0.8.7: "成片预览" in the camera panes of a WebGPU page (webgpu_look.js GpuViewportFx).

Drives the real studio page in headless Chrome with WebGPU (CDP), like view_lut_check.py:
  1. follow on: the camera pane's picture (the pane-size look, read back) matches the offline render of the same
     camera and quality (PSNR), for the project's colour + bloom, and with AO + a film (log) LUT added
  2. follow off: the manual LUT (black_white) and AO apply to the pane (grey picture)
  3. switching it off gives the plain view back; no page exceptions

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/webgpu_view_check.py [project.rtvp.json]
A project file (e.g. a WebGPU scene of your own) is rendered instead of the golden scene; RTVP_VIEW_SHOT=<png path>
saves a screenshot of the page with the preview on, RTVP_VIEW_DUMP=<dir> the preview and final pictures.
"""
import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


from shot_edit_check import free_port, http  # noqa: E402


def make_scene(path=None):
    if path:
        d = json.load(open(path))
        return d.get("scene", d)
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 48
    scene["render_profile"] = {"renderer": "webgpu", "quality": {"color": {"mode": "agx", "exposure": 0.5},
                                                                 "post": {"bloom": {"intensity": 0.3, "radius": 0.5, "threshold": 0.8}}}}
    return scene


JS = """
  const fx0 = () => sm.viewportFxRenderer;
  const cam = sm.getCameras()[0]; const camName = cam.data.name || cam.data.id;
  sm.viewportLayout = 'single'; sm.paneViews[0] = 'director'; sm.paneCameraIds[0] = cam.data.id; sm.activeCameraMode = 'director';
  app.engine.currentFrame = 0;
  sm.setHelpersVisible(false); if (sm.grid) sm.grid.visible = false;  // the picture, not the editor overlays (as view_lut_check)
  const ready = async () => { for (let i = 0; i < 100; i++) { sm.renderNow(); const f = fx0(); const l = f && f.looks && [...f.looks.values()][0];
    if (f && f.rt && l && l.pipe && !f._building) { sm.renderNow(); return true; } await new Promise(r => setTimeout(r, 100)); } return false; };
  const grab = async () => { sm.renderNow(); const f = fx0(); const px = await sm.renderer.readRenderTargetPixelsAsync(f.rt, 0, 0, f.rt.width, f.rt.height);
    return { px: new Uint8Array(px.buffer, px.byteOffset, px.byteLength), W: f.rt.width, H: f.rt.height }; };
  const decode = async (url, W, H) => { const im = new w.Image(); im.src = url; await im.decode();
    const cv = w.document.createElement('canvas'); cv.width = W; cv.height = H; const cx = cv.getContext('2d');
    cx.drawImage(im, 0, 0, W, H); return cx.getImageData(0, 0, W, H).data; };
  const psnr = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = a[i + c] - b[i + c]; s += d * d; n++; }
    return +(10 * Math.log10(255 * 255 / Math.max(1e-9, s / n))).toFixed(2); };
  const mean = (a) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] + a[i + 1] + a[i + 2]; return +(s / (a.length / 4 * 3)).toFixed(2); };
  const grey = (a) => { let m = 0; for (let i = 0; i < a.length; i += 4) m = Math.max(m, Math.abs(a[i] - a[i + 1]), Math.abs(a[i + 1] - a[i + 2])); return m; };
  const offline = async (W, H) => { const outs = await app.renderShotsOutPassesOffscreen({ high_quality: true,
    width: W, height: H, render_width: W, render_height: H, total_frames: 48, fps: 24,
    groups: [{ camera: camName, shot: camName, output: true, frame: 0, passes: ['shader'], frame_linked: true, pass_linked: [false] }] });
    return decode(outs[0][0], W, H); };
  const base = JSON.parse(JSON.stringify(app._renderProfile || {}));
"""


async def main_async(tmp, scene_path):
    import rtvp
    rtvp._load_plugin_package()
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    from rt3dvp.rt_vp import platform_util as pu
    sp = os.path.join(tmp, "view.json")
    json.dump(make_scene(scene_path), open(sp, "w"))
    port, cport = free_port(), free_port()
    S = f"http://127.0.0.1:{port}"
    # a project of the user's keeps its assets: served from the real data root
    data = [] if scene_path else ["--data-dir", os.path.join(tmp, "data")]
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py")] + data + ["serve", sp, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1400,900", f"--user-data-dir={os.path.join(tmp, 'c')}",
                                       f"--remote-debugging-port={cport}"] + hl._gl_flags("gpu") + pu.webgpu_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        async with ClientSession() as sess:
            t = None
            for _ in range(100):
                try:
                    async with sess.get(f"http://127.0.0.1:{cport}/json") as resp:
                        t = next((x for x in await resp.json() if x.get("type") == "page" and "/studio" in x.get("url", "")), None)
                except Exception:
                    t = None
                if t:
                    break
                await asyncio.sleep(0.2)
            async with sess.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                task = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                ev = cdp.ev
                ok = False
                for _ in range(240):   # the editor restarts itself on WebGPU for the project's render profile
                    r = await ev("!!(w.studioApp && sm && sm.renderer && sm.renderer.isWebGPURenderer && sm.getCameras().length && !app.isRestoringScene)")
                    if r is True:
                        ok = True
                        break
                    await asyncio.sleep(0.5)
                check("page on WebGPU with the scene", ok)
                if not ok:
                    return
                # a warm-up render: a scene module can bake its lighting after load and update some state (canyon: the ball's
                # reflection) only per rendered frame; the render waits for and does both, the comparison is about the preview
                await ev("(async () => {" + JS + " await offline(64, 36); return 1; })()", timeout=600)

                follow_psnr = {}
                looks = {"project": None, "ao_film_lut": {"ao": True, "lut": "kodak2383"}}
                for name, extra in looks.items():
                    r = await ev("(async () => {" + JS + f"""
                      const extra = {json.dumps(extra)};
                      if (extra) app.setRenderProfile({{ ...base, quality: {{ ...(base.quality || {{}}), ...extra }} }}, {{ silent: true }});
                      const res = await app.setViewportFx({{ enabled: true, follow: true }});
                      const isReady = await ready();
                      if (!isReady) return {{ res, ready: false, status: fx0() && fx0().status }};
                      const prev = await grab();
                      const ref = await offline(prev.W, prev.H);
                      await ready();
                      const status = {{ ...fx0().status }};
                      await app.setViewportFx({{ enabled: false }});
                      app.setRenderProfile(base, {{ silent: true }});
                      const toUrl = (px, W, H) => {{ const cv = w.document.createElement('canvas'); cv.width = W; cv.height = H;
                        cv.getContext('2d').putImageData(new w.ImageData(new Uint8ClampedArray(px), W, H), 0, 0); return cv.toDataURL('image/png'); }};
                      const dump = {json.dumps(bool(os.environ.get("RTVP_VIEW_DUMP")))} ? {{ preview: toUrl(prev.px, prev.W, prev.H), final: toUrl(ref, prev.W, prev.H) }} : null;
                      return {{ dump, res, W: prev.W, H: prev.H, status, preview_vs_final: psnr(prev.px, ref), mean_preview: mean(prev.px), mean_final: mean(ref) }};
                    }})()""", timeout=600)
                    for k, url in ((r or {}).pop("dump", None) or {}).items():
                        open(os.path.join(os.environ["RTVP_VIEW_DUMP"], f"{name}_{k}.png"), "wb").write(base64.b64decode(url.split(",", 1)[1]))
                    follow_psnr[name] = (r or {}).get("preview_vs_final", 0)
                    check(f"follow {name}: the camera pane matches the final render (PSNR >= 35 dB)",
                          not (r or {}).get("res", {}).get("error") and r.get("preview_vs_final", 0) >= 35
                          and not r.get("status", {}).get("error"), json.dumps(r, ensure_ascii=False)[:600])

                r = await ev("(async () => {" + JS + """
                  const res = await app.setViewportFx({ enabled: true, follow: false, ao: true, lut: 'black_white' });
                  if (!await ready()) return { res, ready: false };
                  const on = await grab();
                  const status = { ...fx0().status };
                  return { res, status, grey: grey(on.px), mean: mean(on.px) };
                })()""", timeout=300)
                check("follow off: the manual LUT (black_white) and AO apply to the pane",
                      r.get("res", {}).get("lut") == "black_white" and r.get("grey", 99) <= 3 and r.get("status", {}).get("ao")
                      and r.get("mean", 0) > 5, json.dumps(r, ensure_ascii=False)[:500])
                if os.environ.get("RTVP_VIEW_SHOT"):
                    # the WebGPU canvas, read in the same task as the render (headless screenshots show it empty)
                    url = await ev("(sm.renderNow(), w.document.getElementById('three-canvas').toDataURL('image/png'))")
                    open(os.environ["RTVP_VIEW_SHOT"], "wb").write(base64.b64decode(url.split(",", 1)[1]))
                r = await ev("(async () => { const res = await app.setViewportFx({ enabled: false, lut: 'none' }); sm.renderNow(); return res; })()")
                check("off again", r.get("enabled") is False, json.dumps(r))
                # 0.9.1: with 成片预览 off, a scene module's post() (a page's own grade) still draws the camera pane
                r = await ev("(async () => {" + JS + """
                  if (!(app.sceneModules && app.sceneModules.posts.length)) return { skipped: 'no scene module post()' };
                  if (!await ready()) return { ready: false, status: fx0() && fx0().status };
                  const prev = await grab();
                  const ref = await offline(prev.W, prev.H);
                  return { status: { ...fx0().status }, preview_vs_final: psnr(prev.px, ref), mean_preview: mean(prev.px), mean_final: mean(ref) };
                })()""", timeout=600)
                if not r.get("skipped"):
                    # as close to the final render as 成片预览 (follow) got above: a module scene's pane can differ from its
                    # render by itself (temporal effects); the plain view (project colour only) is far off
                    need = min(35, follow_psnr.get("project", 35) - 1)
                    check(f"fx off: a scene module's post() draws the camera pane (PSNR >= {need:.1f} dB vs the final render)",
                          r.get("preview_vs_final", 0) >= need and r.get("status", {}).get("modules"), json.dumps(r, ensure_ascii=False)[:500])
                # 0.9.1: build_model's 4-view preview on WebGPU (it read pixels synchronously, WebGL only). A wide slab under
                # a thin pole: in the front view (top-left quarter) most model pixels are in the lower half, not flipped
                r = await ev("""(async () => {
                  const res = await app.executeAgentLiveCommand({ ops: [{ action: 'build_model', name: 'WGPU Preview', save: false, place: false,
                    code: "const g = kit.group('T'); const b = kit.box(0.8, 0.2, 0.8, {color:'#ffffff'}); kit.at(b, 0, 0.1, 0); g.add(b); const p = kit.cyl(0.03, 0.03, 0.8, {color:'#ffffff'}); kit.at(p, 0, 0.6, 0); g.add(p); return g;" }] });
                  const op = res.applied_ops[0], url = res.previews && Object.values(res.previews)[0];
                  if (!url) return { op };
                  const im = new Image(); im.src = url; await im.decode();
                  const c = w.document.createElement('canvas'); c.width = im.width; c.height = im.height;
                  const g = c.getContext('2d'); g.drawImage(im, 0, 0);
                  const px = g.getImageData(0, 0, 320, 320).data;
                  let top = 0, bottom = 0;
                  for (let y = 24; y < 320; y++) for (let x = 0; x < 320; x++) {
                    const i = (y * 320 + x) * 4;
                    if (Math.abs(px[i] - 0x30) + Math.abs(px[i + 1] - 0x35) + Math.abs(px[i + 2] - 0x3f) > 60) { if (y < 160) top++; else bottom++; }
                  }
                  return { op: { skipped: op.skipped, reason: op.reason, stats: op.stats }, size: [im.width, im.height], top, bottom };
                })()""", timeout=120)
                check("build_model on WebGPU: 4-view preview made, not empty, the right way up",
                      not r.get("op", {}).get("skipped") and r.get("size") == [640, 640] and r.get("bottom", 0) > 2000
                      and r["bottom"] > 3 * r.get("top", 0), json.dumps(r, ensure_ascii=False)[:500])
                bad = [e for e in cdp.events if e["kind"] == "exception"]
                check("no page exceptions", not bad, json.dumps(bad[:3], ensure_ascii=False)[:500])
                task.cancel()
    finally:
        for p in procs[::-1]:
            p.terminate()
            try:
                p.wait(10)
            except Exception:
                p.kill()


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_gpuview_")
    try:
        asyncio.run(main_async(tmp, sys.argv[1] if len(sys.argv) > 1 else None))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(("ALL PASS" if not fails else f"{fails} FAIL") + f" ({len(RESULTS)} checks)")
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
