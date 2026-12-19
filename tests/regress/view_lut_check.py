#!/usr/bin/env python3
"""0.8.7: postprocessing 6.39.6, user LUT files (.cube / .3dl) and the viewport "成片预览" following the final quality.

Drives the real studio page in headless Chrome (CDP) like fx_check.py, then renders with `rtvp.py render`:
  1. the page's import map loads postprocessing 6.39.6
  2. LUT files in input/3d_assets are listed (kind lut), offered in the viewport LUT menu, and an inverting .cube
     inverts the camera pane; a bad file is reported (fx_error), not applied
  3. follow: the camera pane shows the final quality (AgX colour; a post chain with a strong vignette) and is
     much closer to the offline render of the same camera (PSNR) than the editor look is; other panes and the scene's
     own textures are left untouched
  4. offline: quality lut "file:luts/invert.cube" inverts the shader pass (== 255 - the plain render), a .3dl gives the
     same picture, data passes are identical, and an unknown file fails the render instead of silently skipping

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/view_lut_check.py
"""
import asyncio
import glob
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


def write_luts(input_dir):
    """invert.cube / invert.3dl (17-point, the same inverting LUT) and a broken one, under input/3d_assets/luts."""
    d = os.path.join(input_dir, "3d_assets", "luts")
    os.makedirs(d, exist_ok=True)
    N = 17
    with open(os.path.join(d, "invert.cube"), "w") as f:
        f.write(f'TITLE "invert"\nLUT_3D_SIZE {N}\n')
        for b in range(N):
            for g in range(N):
                for r in range(N):
                    f.write(f"{1 - r / (N - 1):.6f} {1 - g / (N - 1):.6f} {1 - b / (N - 1):.6f}\n")
    with open(os.path.join(d, "invert.3dl"), "w") as f:
        f.write(" ".join(str(round(i * 1023 / (N - 1))) for i in range(N)) + "\n")
        for r in range(N):
            for g in range(N):
                for b in range(N):
                    f.write(" ".join(str(round((1 - c / (N - 1)) * 4095)) for c in (r, g, b)) + "\n")
    with open(os.path.join(d, "broken.cube"), "w") as f:
        f.write("LUT_3D_SIZE 4\n0 0 0\n")


def make_scene():
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 48
    return scene


PANE_JS = """
  const pane = () => { sm.setHelpersVisible(false); if (sm.grid) sm.grid.visible = false;  // the picture, not the editor overlays
    sm.renderNow(); const c = w.document.getElementById('three-canvas'); const g = c.getContext('webgl2');
    const p = sm.getPaneRects(c.width, c.height)[0]; const r = p.renderRect || p; const glY = c.height - (r.y + r.h);
    const W = Math.round(r.w), H = Math.round(r.h); const px = new Uint8Array(W * H * 4);
    g.readPixels(Math.round(r.x), Math.round(glY), W, H, g.RGBA, g.UNSIGNED_BYTE, px);
    const top = new Uint8Array(px.length); for (let y = 0; y < H; y++) top.set(px.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
    return { px: top, W, H }; };
  const decode = async (url, W, H) => { const im = new w.Image(); im.src = url; await im.decode();
    const cv = w.document.createElement('canvas'); cv.width = W; cv.height = H; const cx = cv.getContext('2d');
    cx.drawImage(im, 0, 0, W, H); return cx.getImageData(0, 0, W, H).data; };
  const psnr = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = a[i + c] - b[i + c]; s += d * d; n++; }
    return +(10 * Math.log10(255 * 255 / Math.max(1e-9, s / n))).toFixed(2); };
  const inv = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4 * 13) for (let c = 0; c < 3; c++) { s += Math.abs(255 - a[i + c] - b[i + c]); n++; } return +(s / n).toFixed(2); };
  const offline = async (quality, W, H) => { const outs = await app.renderShotsOutPassesOffscreen({ high_quality: true,
    ...(quality ? { quality } : {}), width: W, height: H, render_width: W, render_height: H, total_frames: 48, fps: 24,
    groups: [{ camera: 'GCam', shot: 'GCam', output: true, frame: 0, passes: ['shader'], frame_linked: true, pass_linked: [false] }] });
    return decode(outs[0][0], W, H); };
  sm.viewportLayout = 'single'; sm.paneViews[0] = 'director'; sm.paneCameraIds[0] = 'gcam'; sm.activeCameraMode = 'director';
  app.engine.currentFrame = 0;
"""


async def main_async(tmp):
    import rtvp
    rtvp._load_plugin_package()
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    data = os.path.join(tmp, "data")
    write_luts(os.path.join(data, "input"))
    sp = os.path.join(tmp, "view.json")
    json.dump(make_scene(), open(sp, "w"))
    port, cport = free_port(), free_port()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", sp, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        files = http("GET", S + "/rt_3d_vp/assets/files")["files"]
        luts = sorted(f["file"] for f in files if f["kind"] == "lut")
        only = http("GET", S + "/rt_3d_vp/assets/files?kind=lut")["files"]
        check("asset listing: .cube / .3dl under input/3d_assets are kind lut; ?kind=lut lists only them",
              luts == ["3d_assets/luts/broken.cube", "3d_assets/luts/invert.3dl", "3d_assets/luts/invert.cube"]
              and sorted(f["file"] for f in only) == luts, str([luts, only]))
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1400,900", f"--user-data-dir={os.path.join(tmp, 'c')}",
                                       f"--remote-debugging-port={cport}"] + hl._gl_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        for _ in range(60):
            if http("GET", S + "/rt_3d_vp/standalone/info")["editors_connected"]:
                break
            time.sleep(0.5)
        async with ClientSession() as sess:
            t = None
            for _ in range(50):
                async with sess.get(f"http://127.0.0.1:{cport}/json") as resp:
                    t = next((x for x in await resp.json() if x.get("type") == "page" and "/studio" in x.get("url", "")), None)
                if t:
                    break
                await asyncio.sleep(0.2)
            async with sess.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                task = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                ev = cdp.ev
                for _ in range(60):
                    if await ev("!!(app && sm && sm.getCameras && sm.getCameras().length === 1 && !app.isRestoringScene)") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(1.0)

                # 1. vendor
                pp = await ev("[...w.document.querySelectorAll('script[type=importmap]')].map(s => JSON.parse(s.textContent).imports.postprocessing)")
                check("import map: postprocessing 6.39.6", pp == ["/rt_3d_vp/vendor/postprocessing-6.39.6/build/index.js"], str(pp))

                # 2. LUT files in the viewport (manual, follow off)
                r = await ev("(async () => {" + PANE_JS + """
                  const opts = () => [...w.document.getElementById('viewport-fx-lut').options].map(o => o.value);
                  for (let i = 0; i < 40 && !opts().includes('file:luts/invert.cube'); i++) await new Promise(r => setTimeout(r, 100));
                  const off = pane();
                  const res = await app.setViewportFx({ enabled: true, follow: false, ao: false, lut: 'file:luts/invert.cube' });
                  await new Promise(r => setTimeout(r, 200));
                  const on = pane();
                  const bad = await app.setViewportFx({ lut: 'file:luts/broken.cube' });
                  const after = pane();
                  await app.setViewportFx({ enabled: false, lut: 'none' });
                  return { opts: opts().filter(k => k.startsWith('file:') || k === '__import__'), res, inv: inv(off.px, on.px),
                           bad_error: bad.error || null, bad_lut: bad.lut, same_after_bad: psnr(off.px, after.px) };
                })()""")
                check("viewport: LUT files offered in the menu (+ import entry)",
                      r.get("opts") == ["file:luts/broken.cube", "file:luts/invert.3dl", "file:luts/invert.cube", "__import__"], json.dumps(r.get("opts")))
                check("viewport: an inverting .cube inverts the camera pane (mean |255 - on - off| < 4)",
                      r.get("res", {}).get("lut") == "file:luts/invert.cube" and r.get("inv", 99) < 4, json.dumps({k: r.get(k) for k in ("res", "inv")}))
                check("viewport: a broken .cube is reported and dropped, the pane shows no LUT",
                      bool(r.get("bad_error")) and "needs 64 rows" in r["bad_error"] and r.get("bad_lut") == "none" and r.get("same_after_bad", 0) > 35,
                      json.dumps({k: r.get(k) for k in ("bad_error", "bad_lut", "same_after_bad")}, ensure_ascii=False))

                # 0.9.2: the toolbar LUT is a layer of its own: picked in the toolbar it shows with the preview off (and
                # leaves the switch alone), and over the render's LUT with 渲染设置 checked (the ⓘ says it is not in renders)
                r = await ev("(async () => {" + PANE_JS + """
                  const d = w.document, sel = d.getElementById('viewport-fx-lut'), wait = () => new Promise(r => setTimeout(r, 400));
                  await app.setViewportFx({ enabled: false, follow: true, ao: false, lut: 'none' }); await wait();
                  const plain = pane();
                  sel.value = 'file:luts/invert.cube'; await sel.onchange(); await wait();
                  const off = pane(), fxOff = { ...sm.viewportFx };
                  await app.setViewportFx({ enabled: true, follow: true }); await wait();
                  const follow = pane(), disabled = sel.disabled;
                  app.syncViewportFxNote(); const note = d.getElementById('viewport-fx-note').title;
                  await app.setViewportFx({ lut: 'none' }); await wait();
                  const followPlain = pane();
                  await app.setViewportFx({ enabled: false, lut: 'none' });
                  return { fxOff, off_inv: inv(plain.px, off.px), follow_inv: inv(followPlain.px, follow.px), disabled, note };
                })()""")
                check("viewport: the toolbar LUT shows with the preview off and over the render's LUT with follow; picking it leaves the switch off",
                      r.get("fxOff", {}).get("enabled") is False and r.get("off_inv", 99) < 4 and r.get("follow_inv", 99) < 6
                      and r.get("disabled") is False and "LUT" in (r.get("note") or ""), json.dumps(r, ensure_ascii=False)[:500])

                # 3. follow the final quality
                looks = {
                    "agx": {"color": {"mode": "agx", "exposure": 0.5}},
                    "post": {"post": {"tone": "AGX", "bloom": {"threshold": 0.8, "smoothing": 0.2, "intensity": 1.2, "radius": 0.7},
                                      "vignette": {"offset": 0.25, "darkness": 0.9}, "saturation": 0.25}},
                    "agx_lut": {"color": {"mode": "agx", "exposure": "auto"}, "lut": "file:luts/invert.cube"},
                }
                if os.environ.get("RTVP_VIEW_DUMP"):
                    await ev("(w.__dump = true)")
                fol = {}
                for name, q in looks.items():
                    fol[name] = await ev("(async () => {" + PANE_JS + f"""
                      const Q = {json.dumps(q)};
                      app.setRenderProfile({{ quality: Q }}, {{ silent: true }});
                      await app.setViewportFx({{ enabled: false }});
                      const editor = pane();
                      const texBefore = []; sm.scene.traverse(o => {{ const m = o.material; if (m && m.map) texBefore.push(m.map.uuid + m.map.colorSpace); }});
                      const res = await app.setViewportFx({{ enabled: true, follow: true }});
                      for (let i = 0; i < 30; i++) {{ pane(); await new Promise(r => setTimeout(r, 50)); }}   // post chain / LUT load, metering
                      const prev = pane();
                      const texAfter = []; sm.scene.traverse(o => {{ const m = o.material; if (m && m.map) texAfter.push(m.map.uuid + m.map.colorSpace); }});
                      const ref = await offline({{ ...Q, ssaa: 1 }}, prev.W, prev.H);
                      const plain = await offline(null, prev.W, prev.H);
                      const plainQ = await offline({{ ssaa: 1, highlight_rolloff: false }}, prev.W, prev.H);  // the quality path, no colour
                      if (w.__dump) {{ const toUrl = (px, W, H) => {{ const cv = w.document.createElement('canvas'); cv.width = W; cv.height = H;
                        cv.getContext('2d').putImageData(new w.ImageData(new Uint8ClampedArray(px), W, H), 0, 0); return cv.toDataURL('image/png'); }};
                        w.__dumps = w.__dumps || {{}}; w.__dumps[{json.dumps(name)}] = {{ editor: toUrl(editor.px, prev.W, prev.H), preview: toUrl(prev.px, prev.W, prev.H),
                          final: toUrl(ref, prev.W, prev.H), plain: toUrl(plain, prev.W, prev.H) }}; }}
                      const status = {{ ...sm.viewportFxRenderer.status }};
                      await app.setViewportFx({{ enabled: false }});
                      const back = pane();
                      return {{ W: prev.W, H: prev.H, status, follow: res.follow, editor_vs_final: psnr(editor.px, ref), preview_vs_final: psnr(prev.px, ref), editor_vs_plain: psnr(editor.px, plain), editor_vs_plain_q: psnr(editor.px, plainQ),
                                off_restored: psnr(editor.px, back.px), textures_untouched: JSON.stringify(texBefore) === JSON.stringify(texAfter) }};
                    }})()""", timeout=300)
                for name, f in fol.items():
                    # measured 42-43 dB (the editor look vs the plain quality-path render: 37.5 dB, overlays included)
                    ok = (f.get("follow") is True and f.get("preview_vs_final", 0) >= 38
                          and f.get("preview_vs_final", 0) >= f.get("editor_vs_final", 99) + 6
                          and f.get("off_restored", 0) > 40 and f.get("textures_untouched"))
                    check(f"follow {name}: the camera pane matches the final render (PSNR >= 38 dB, editor overlays hidden like a render)", ok, json.dumps(f))
                st = fol["post"].get("status", {})
                check("follow post: the chain ran on the GPU, nothing skipped", st.get("post") is True and not st.get("error") and not st.get("skipped"), json.dumps(st))
                await ev("(async () => { app.setRenderProfile(null, { silent: true }); return 1; })()")
                if os.environ.get("RTVP_VIEW_DUMP"):
                    import base64
                    dumps = await ev("w.__dumps || {}")
                    for look, imgs in (dumps or {}).items():
                        for k, url in imgs.items():
                            open(os.path.join(os.environ["RTVP_VIEW_DUMP"], f"{look}_{k}.png"), "wb").write(base64.b64decode(url.split(",", 1)[1]))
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


def offline(tmp):
    import numpy as np
    from PIL import Image
    data = os.path.join(tmp, "rdata")
    write_luts(os.path.join(data, "input"))
    env = {**os.environ, "RT_VP_CHROME_GL": "discrete"} if os.path.isfile("/usr/share/glvnd/egl_vendor.d/10_nvidia.json") else None
    sc = make_scene()
    for k in ("end", "end_frame", "total_frames"):
        sc["meta"][k] = 26
    for sh in sc.get("camera_shots") or []:
        sh["start"], sh["end"] = 24, 26
    sp = os.path.join(tmp, "off.json")
    json.dump(sc, open(sp, "w"))

    def render(name, quality=None):
        out = os.path.join(tmp, "r_" + name)
        cmd = [sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", sp, "--no-video", "--passes", "shader,depth",
               "--width", "320", "--out", out] + (["--quality", json.dumps(quality)] if quality else [])
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=900, env=env)
        return out, p

    L = lambda f: np.asarray(Image.open(f).convert("RGB"), dtype=np.int16)
    frames = lambda d, pas: sorted(glob.glob(os.path.join(d, pas, "*.png")))
    base, _ = render("base", {"ssaa": 1, "highlight_rolloff": False})
    cube, _ = render("cube", {"ssaa": 1, "highlight_rolloff": False, "lut": "file:luts/invert.cube"})
    dl, _ = render("3dl", {"ssaa": 1, "highlight_rolloff": False, "lut": "file:luts/invert.3dl"})
    fb, fc, fd = frames(base, "shader"), frames(cube, "shader"), frames(dl, "shader")
    if not fb or len(fb) != len(fc) or len(fb) != len(fd):
        check("offline: renders produced", False, f"{len(fb)} {len(fc)} {len(fd)}")
        return
    inv_err = max(int(np.abs(255 - L(a) - L(b)).max()) for a, b in zip(fb, fc))
    same = max(int(np.abs(L(a) - L(b)).max()) for a, b in zip(fc, fd))
    depth = max(int(np.abs(L(a) - L(b)).max()) for a, b in zip(frames(base, "depth"), frames(cube, "depth")))
    check("offline lut file:luts/invert.cube: shader == 255 - plain (max err <= 2), depth identical", inv_err <= 2 and depth == 0, f"inv {inv_err} depth {depth}")
    check("offline: the .3dl (12-bit, b fastest) gives the same picture as the .cube", same <= 1, f"max {same}")
    miss, p = render("miss", {"ssaa": 1, "lut": "file:luts/nope.cube"})
    failed = p.returncode != 0 or not frames(miss, "shader")
    check("offline: a missing LUT file fails the render (not silently skipped)", failed and "nope.cube" in (p.stdout + p.stderr),
          (p.stdout + p.stderr)[-300:].replace("\n", " | "))


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_view_")
    try:
        asyncio.run(main_async(tmp))
        if os.environ.get("RTVP_VIEW_SKIP_OFFLINE") != "1":
            offline(tmp)
    finally:
        if not os.environ.get("RTVP_KEEP"):
            shutil.rmtree(tmp, ignore_errors=True)
        else:
            print("kept", tmp)
    fails = RESULTS.count(False)
    print(("ALL PASS" if not fails else f"{fails} FAIL") + f" ({len(RESULTS)} checks)")
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
