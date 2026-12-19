#!/usr/bin/env python3
"""0.8.7: "成片预览" in the camera panes of a WebGPU page (webgpu_look.js GpuViewportFx).

Drives the real studio page in headless Chrome with WebGPU (CDP), like view_lut_check.py:
  1. follow on: the camera pane's picture (the pane-size look, read back) matches the offline render of the same
     camera and quality (PSNR), for the project's colour + bloom, and with AO + a film (log) LUT added
  2. follow off: the manual LUT (black_white) and AO apply to the pane (grey picture)
  3. switching it off gives the plain view back; no page exceptions
  4. split views (0.9.1): every pane draws at its own place on WebGPU (its y counts from the top); none is blacked out by a
     later pane drawn straight to the canvas (the camera pane's final look, a depth / normal pane)
  5. 0.9.2: the same frame rendered again with other render settings is a new picture (the frame cache key had no quality
     on WebGPU); a change in the studio's render settings asks the editor for a frame, and the options WebGPU does not
     render are greyed out there; follow off keeps a scene module's post() (it was dropped), and the toolbar's ⓘ says so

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
    # saved before 0.9.2 (no lut_free): this LUT was not showing (渲染设置 checked), so it must not show now either
    scene["viewport_fx"] = {"enabled": False, "follow": True, "ao": True, "lut": "black_white"}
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
  const offline = async (W, H, quality) => { const outs = await app.renderShotsOutPassesOffscreen({ high_quality: true, quality,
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
    if not scene_path:  # a scene module whose post() makes the finished picture: red only
        mod = os.path.join(tmp, "data", "input", "3d_assets", "scenes", "_fx_post")
        os.makedirs(mod)
        open(os.path.join(mod, "scene.js"), "w").write(
            "export default { init() {}, update() {}, post(ctx, { color }) {\n"
            "  return { node: ctx.THREE.TSL.vec4(color.r, 0, 0, 1), colorTransform: false }; } };\n")
        # three's ClusteredLighting with a BundleGroup (as the moss page): the light grid grows with the render size
        os.makedirs(mod.replace("_fx_post", "_cluster"))
        open(os.path.join(mod.replace("_fx_post", "_cluster"), "scene.js"), "w").write(
            "import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';\n"
            "export default { init(ctx) { const T = ctx.THREE, R = ctx.renderer; ctx.state = { lighting: R.lighting };\n"
            "  R.lighting = new ClusteredLighting(64, 32, 24, 64);\n"
            "  const g = new T.BundleGroup(); g.add(new T.Mesh(new T.SphereGeometry(1), new T.MeshStandardNodeMaterial()));\n"
            "  const l = new T.PointLight(0xffffff, 40); l.position.set(0, 3, 3); ctx.root.add(g, l); },\n"
            "  update() {}, dispose(ctx) { ctx.renderer.lighting.dispose?.(); ctx.renderer.lighting = ctx.state.lighting; } };\n")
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
                if ok and not scene_path:
                    r = await ev("({ ...sm.viewportFx })")
                    check("a scene saved before 0.9.2 with a toolbar LUT that was not showing opens without it", r.get("lut") == "none", json.dumps(r))
                if not ok:
                    return
                # a warm-up render: a scene module can bake its lighting after load and update some state (canyon: the ball's
                # reflection) only per rendered frame; the render waits for and does both, the comparison is about the preview
                await ev("(async () => {" + JS + " await offline(64, 36); return 1; })()", timeout=600)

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
                # 0.9.2: the toolbar LUT is a layer of its own: picked in the toolbar it shows with the preview off (and
                # leaves the switch alone), and over the render's LUT with 渲染设置 checked (the ⓘ says it is not in renders)
                r = await ev("(async () => {" + JS + """
                  const d = w.document, sel = d.getElementById('viewport-fx-lut');
                  await app.setViewportFx({ enabled: false, follow: true, ao: false, lut: 'none' });
                  sel.value = 'black_white'; await sel.onchange();
                  const fxOff = { ...sm.viewportFx };
                  if (!await ready()) return { fxOff, ready: false };
                  const off = grey((await grab()).px);
                  await app.setViewportFx({ enabled: true, follow: true });
                  if (!await ready()) return { fxOff, off, ready: false };
                  const follow = grey((await grab()).px), status = { ...fx0().status };
                  app.syncViewportFxNote();
                  return { fxOff, off, follow, status, disabled: sel.disabled, note: d.getElementById('viewport-fx-note').title };
                })()""", timeout=300)
                check("the toolbar LUT shows with the preview off and over the render's LUT with follow; picking it leaves the switch off",
                      r.get("fxOff", {}).get("enabled") is False and r.get("fxOff", {}).get("lut") == "black_white" and r.get("off", 99) <= 3
                      and r.get("follow", 99) <= 3 and r.get("disabled") is False and "LUT" in (r.get("note") or ""),
                      json.dumps(r, ensure_ascii=False)[:500])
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
                  return { status: { ...fx0().status }, mean_preview: mean((await grab()).px) };
                })()""", timeout=600)
                if not r.get("skipped"):
                    # 0.9.2: off is the work view (the project colour and exposure, without the modules' post()); 0.9.1 drew
                    # the modules' picture there too, so the switch changed nothing in these projects
                    check("fx off: the camera pane shows the scene without the scene modules' post(), not black or white",
                          r.get("status", {}).get("modules") == 0 and 3 < r.get("mean_preview", 0) < 245, json.dumps(r, ensure_ascii=False)[:500])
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
                # 0.9.1: split views on WebGPU. three's WebGPURenderer counts the viewport / scissor y from the top; the
                # panes passed WebGL's bottom-based y, so the top and bottom rows drew each other's picture. Record the
                # scissor of one four-pane render (plain panes, and the camera pane through 成片预览) against the pane rects
                r = await ev("""(async () => {
                  const R = sm.renderer, calls = [], orig = R.setScissor;
                  await app.setViewportFx({ enabled: true, follow: true });
                  app.setViewportLayout('quad', true);
                  for (let i = 0; i < 3; i++) { sm.renderNow(); await new Promise(res => setTimeout(res, 100)); }
                  R.setScissor = function (x, y, ww, hh) { if (typeof x === 'number' && hh !== undefined) calls.push([x, y, ww, hh]); return orig.apply(this, arguments); };
                  try { sm.renderNow(); } finally { R.setScissor = orig; }
                  const rects = sm.getPaneRects().map(p => { const q = p.renderRect || p; return { view: p.view, x: q.x, y: q.y, w: q.w, h: q.h }; });  // camera panes draw letterboxed
                  // the picture itself: each pane's mean brightness, read from the canvas texture in the render's own task
                  // (a WebGPU canvas can't be screenshot headless). A pane drawn straight to the canvas used to clear the
                  // whole canvas (a WebGPU clear ignores the scissor), blacking out the panes drawn before it
                  const means = async () => {
                    const be = R.backend, dev = be.device, c = R.domElement;
                    sm.renderNow();
                    const tex = be.context.getCurrentTexture(), W = tex.width, H = tex.height, bpr = Math.ceil(W * 4 / 256) * 256;
                    const buf = dev.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                    const enc = dev.createCommandEncoder(); enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [W, H]);
                    dev.queue.submit([enc.finish()]); await buf.mapAsync(GPUMapMode.READ);
                    const d = new Uint8Array(buf.getMappedRange()), pr = W / c.clientWidth;
                    const out = sm.getPaneRects().map(p => { const q = p.renderRect || p; let s = 0, n = 0;
                      for (let y = Math.floor(q.y * pr) + 4; y < (q.y + q.h) * pr - 4; y += 4) for (let x = Math.floor(q.x * pr) + 4; x < (q.x + q.w) * pr - 4; x += 4) {
                        const o = y * bpr + x * 4; s += d[o] + d[o + 1] + d[o + 2]; n++; }
                      return +(s / n / 3).toFixed(1); });
                    buf.unmap(); buf.destroy(); return out;
                  };
                  const lit = await means();
                  sm.panePassModes = sm.panePassModes || {}; const keep = sm.panePassModes[3];
                  sm.panePassModes[3] = 'depth';
                  let withDepth; try { withDepth = await means(); } finally { sm.panePassModes[3] = keep; }
                  await app.setViewportFx({ enabled: false });
                  app.setViewportLayout('single', true); sm.renderNow();
                  const bad = calls.filter(([x, y, ww, hh]) => !rects.some(p => p.x === x && p.y === y && p.w === ww && p.h === hh));
                  const seen = rects.map(p => calls.filter(([x, y]) => x === p.x && y === p.y).length);
                  return { rects, calls: calls.length, seen, bad: bad.slice(0, 4), lit, withDepth };
                })()""", timeout=120)
                check("split views on WebGPU: every pane (and the camera pane's final look) draws at its own place",
                      r.get("calls", 0) >= 4 and not r.get("bad") and all(n > 0 for n in r.get("seen", [0])) and len(r.get("rects", [])) == 4,
                      json.dumps(r, ensure_ascii=False)[:600])
                # 0.9.1: the camera pane's final look (and a depth / normal pane) no longer black out the panes before it
                check("split views on WebGPU: no pane blacked out by a later one (final-look camera pane, a depth pane last)",
                      len(r.get("lit", [])) == 4 and min(r["lit"]) > 6 and len(r.get("withDepth", [])) == 4 and min(r["withDepth"][:3]) > 6,
                      json.dumps({k: r.get(k) for k in ("lit", "withDepth")}))
                # 0.9.2: on WebGPU the quality was not in the frame cache key: the same frame with other render settings
                # came back as the cached picture (the scene itself unchanged)
                r = await ev("(async () => {" + JS + """
                  if (app.sceneModules && app.sceneModules.posts.length) return { skipped: 'a scene module makes the picture' };
                  const a = mean(await offline(64, 36, { color: { mode: 'agx', exposure: 0.5 } }));
                  const b = mean(await offline(64, 36, { color: { mode: 'agx', exposure: -3 } }));
                  return { a, b };
                })()""", timeout=300)
                if not r.get("skipped"):
                    check("the same frame rendered with other render settings is a new picture (frame cache)",
                          r.get("a", 0) > 2 * r.get("b", 1e9) and r.get("b", 0) > 0, json.dumps(r))
                # 0.9.2: the studio's render settings (host page): a change asks the editor for a frame (成片预览 follows
                # them, the editor draws on demand); what WebGPU does not render is greyed out
                r = await ev("""(async () => {
                  const d = w.parent.document, el = d.getElementById('rAo');
                  const flip = () => { el.checked = !el.checked; el.dispatchEvent(new w.parent.Event('change')); };
                  sm._renderUntil = 0; flip();
                  const asked = sm._renderUntil > w.performance.now();  // the editor frame's clock, not this page's
                  const greyed = ['rSsaa', 'rMb', 'rDof', 'rSky', 'rSoftShadows', 'rSmaa'].filter(id => d.getElementById(id).disabled);
                  flip();
                  return { asked, greyed, ao: d.getElementById('rAo').disabled, color: d.getElementById('rColor').disabled };
                })()""")
                check("render settings: a change asks for a frame; the options WebGPU does not render are greyed out",
                      r.get("asked") and len(r.get("greyed", [])) == 6 and r.get("ao") is False and r.get("color") is False, json.dumps(r))
                if not scene_path:
                    # 0.9.2: follow off (manual AO / LUT) dropped the scene modules' post(): the pane showed a picture the
                    # project never renders. The module here outputs red only
                    r = await ev("(async () => {" + JS + """
                      await app.executeAgentLiveCommand({ ops: [{ action: 'add_scene_module', id: 'fxpost', src: '_fx_post/scene.js' }] });
                      await app.sceneModules.ready();
                      const res = await app.setViewportFx({ enabled: true, follow: false, ao: false, lut: 'none' });
                      const error = (app.sceneModules.entries.get('fxpost') || {}).error || null;
                      if (!await ready()) return { res, ready: false, error, status: fx0() && fx0().status };
                      const px = (await grab()).px; let red = 0, other = 0;
                      for (let i = 0; i < px.length; i += 4) { red = Math.max(red, px[i]); other = Math.max(other, px[i + 1], px[i + 2]); }
                      const status = { ...fx0().status };
                      app.syncViewportFxNote();
                      const note = w.document.getElementById('viewport-fx-note').title;
                      await app.setViewportFx({ enabled: false });
                      let offOther = 0;  // 成片预览 off: the scene without the module's post(), so not red only
                      if (await ready()) { const p = (await grab()).px; for (let i = 0; i < p.length; i += 4) offOther = Math.max(offOther, p[i + 1], p[i + 2]); }
                      return { red, other, error, note, own: status.own, modules: status.modules, offOther, offModules: fx0().status.modules };
                    })()""", timeout=300)
                    check("follow off keeps a scene module's post(), 成片预览 off drops it; the toolbar's note names the module",
                          r.get("red", 0) > 20 and r.get("other", 99) <= 2 and r.get("own") == "fxpost" and "fxpost" in (r.get("note") or "")
                          and r.get("offOther", 0) > 20 and r.get("offModules") == 0,
                          json.dumps(r, ensure_ascii=False)[:500])
                    # 0.9.2: a render larger than any before made ClusteredLighting replace its grid storage; BundleGroups
                    # recorded earlier kept drawing with the destroyed one: that picture and every later one was black
                    r = await ev("(async () => {" + JS + """
                      await app.executeAgentLiveCommand({ ops: [{ action: 'add_scene_module', id: 'cluster', src: '_cluster/scene.js' }] });
                      await app.sceneModules.ready();
                      const error = (app.sceneModules.entries.get('cluster') || {}).error || null;
                      for (let i = 0; i < 5; i++) { sm.renderNow(); await new Promise(r => setTimeout(r, 100)); }
                      const small = mean(await offline(64, 36)), big = mean(await offline(1920, 1080)), after = mean(await offline(128, 72));  // not the cached 64x36
                      return { error, clustered: !!sm.renderer.lighting._activeRenders, small, big, after };
                    })()""", timeout=300)
                    check("a larger render with ClusteredLighting and a BundleGroup is not black, nor the ones after it",
                          r.get("clustered") and not r.get("error") and r.get("small", 0) > 2 and r.get("big", 0) > r["small"] / 2
                          and r.get("after", 0) > r["small"] / 2, json.dumps(r, ensure_ascii=False)[:500])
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
