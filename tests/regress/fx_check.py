#!/usr/bin/env python3
"""0.8.5 realism features: drives the real studio page in headless Chrome (CDP), then renders with `rtvp.py render`.

  1. vendor modules load (n8ao, three.quarks); the viewport "成片预览" (AO + LUT) changes the camera pane only
  2. particles: frame N is identical however it is reached (forward, jump back, motion-blur sub-frames);
     pass visibility (shader / mask only with mask:true / never depth); saved with the project
  3. crowd: simulate_crowd bakes keys, nobody walks through obstacles or each other, re-run is identical, clear removes
  4. reflective floor layer: present in the shaded look, hidden in data passes; add_keyframe stores the right frame
  5. SMAA and the post chain of an export never draw on the screen (Chrome now and then drops that: a blank picture)
  6. offline: ao / soft_shadows / smaa change the shader pass and nothing else; particles change shader (and mask only
     with mask:true) but never depth; two renders are byte-identical

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/fx_check.py
"""
import asyncio
import glob
import json
import os
import re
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


def make_scene():
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 48
    return scene


async def main_async(tmp):
    import rtvp
    rtvp._load_plugin_package()
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    sp = os.path.join(tmp, "fx.json")
    json.dump(make_scene(), open(sp, "w"))
    port, cport = free_port(), free_port()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", sp, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    exported = None
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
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

                # 1. viewport preview
                vp = await ev("""(async () => {
                  sm.viewportLayout = 'single'; sm.paneViews[0] = 'director'; sm.paneCameraIds[0] = 'gcam'; sm.activeCameraMode = 'director';
                  const grab = () => { sm.renderNow(); const c = w.document.getElementById('three-canvas');
                    const g = c.getContext('webgl2') || c.getContext('webgl'); const W = c.width, H = c.height; const px = new Uint8Array(W * H * 4);
                    g.readPixels(0, 0, W, H, g.RGBA, g.UNSIGNED_BYTE, px); let s = 0; for (let i = 0; i < px.length; i += 97) s += px[i]; return s; };
                  const off = grab();
                  await app.setViewportFx({ enabled: true, follow: false, ao: true, lut: 'kodak2383' });
                  await new Promise(r => setTimeout(r, 300)); grab(); await new Promise(r => setTimeout(r, 300));
                  const on = grab();
                  const saved = (() => { const j = app.exportSceneJSON(); const d = typeof j === 'string' ? JSON.parse(j) : j; return d.viewport_fx; })();
                  await app.setViewportFx({ enabled: false });
                  await new Promise(r => setTimeout(r, 300));
                  const lutOnly = grab();  // 0.9.2: the toolbar LUT is a layer of its own, it stays with the preview off
                  await app.setViewportFx({ lut: 'none' });
                  const back = grab();
                  return { off, on, lutOnly, back, saved, n8: !!sm.viewportFxRenderer?.cache?.aoPasses?.size };
                })()""")
                check("viewport 成片预览: AO + LUT change the camera pane, off keeps the LUT, LUT none restores it, saved with the scene",
                      vp["on"] != vp["off"] and vp["lutOnly"] not in (vp["off"], vp["on"]) and vp["back"] == vp["off"]
                      and vp["saved"] == {"enabled": True, "follow": False, "ao": True, "lut": "kodak2383", "lut_free": True} and vp["n8"],
                      json.dumps(vp))

                # 2. particles
                r = await ev("app.executeAgentLiveCommand({ ops: [{ action: 'add_particles', name: 'Fire', preset: 'fire', pos: [0, 0, 0] },"
                             " { action: 'add_particles', name: 'Rain', preset: 'rain', pos: [0, 6, 0], area: 8 }] })")
                ops = r.get("applied_ops") or []
                built = await ev("(async () => { await app.particles.ready(); return { n: app.particles.systems.size, errors: app.particles.errors || [] }; })()")
                check("add_particles creates fire and rain", len(ops) == 2 and all(o.get("id") for o in ops) and built["n"] == 2,
                      json.dumps([ops, built], ensure_ascii=False)[:500])
                det = await ev("""(async () => {
                  const pm = app.particles; await pm.ready();
                  const snap = () => [...pm.systems.values()].map(e => { const out = [];
                    for (let i = 0; i < e.ps.particleNum; i++) { const q = e.ps.particles[i]; out.push(+q.position.x.toFixed(5), +q.position.y.toFixed(5), +q.position.z.toFixed(5)); }
                    return out.join(','); }).join('|');
                  pm.setFrame(0); for (let f = 1; f <= 30; f++) pm.setFrame(f);
                  const a = snap(); const n = [...pm.systems.values()].map(e => e.ps.particleNum);
                  pm.setFrame(45); pm.setFrame(30); const b = snap();
                  pm.setFrame(30.5); pm.setFrame(31); const c1 = snap();
                  pm.setFrame(0); for (let f = 1; f <= 31; f++) pm.setFrame(f); const c2 = snap();
                  return { same_back: a === b, same_sub: c1 === c2, n, light: [...pm.systems.values()].filter(e => e.light).length };
                })()""")
                check("particles: frame 30 identical forward and after jumping back; sub-frames land on the same state",
                      det["same_back"] and det["same_sub"] and all(x > 10 for x in det["n"]) and det["light"] == 1, json.dumps(det))
                pv = await ev("""(() => {
                  const pm = app.particles, b = pm.batch;
                  const vis = () => [b.visible, ...b.batches.map(x => x.visible)].join(',');
                  sm.applyViewportWireframeState('depth'); const depth = b.visible;
                  sm.applyViewportWireframeState('mask'); const maskOff = b.batches.every(x => !x.visible);
                  const fire = [...pm.systems.values()].find(e => e.p.preset === 'fire');
                  fire.p.passes.mask = true; fire.rec.data.passes.mask = true;
                  sm.applyViewportWireframeState('mask');
                  const idx = b.systemToBatchIndex.get(fire.ps); const fb = b.batches[idx];
                  const maskOn = fb.visible && fb.material === fire.mask && /rtMaskColor/.test(fb.material.fragmentShader);
                  // pixels: the mask pass with the fire in it differs from the one without
                  const px = () => { sm.panePassModes = ['mask', 'mask', 'mask', 'mask']; sm.viewportDisplayMode = 'mask'; sm.renderNow();
                    const c = w.document.getElementById('three-canvas'); const g = c.getContext('webgl2') || c.getContext('webgl');
                    const a = new Uint8Array(c.width * c.height * 4); g.readPixels(0, 0, c.width, c.height, g.RGBA, g.UNSIGNED_BYTE, a);
                    let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] + a[i + 1] + a[i + 2]; return s; };
                  const withFire = px();
                  fire.p.passes.mask = false; sm.applyViewportWireframeState('mask');
                  const without = px();
                  fire.p.passes.mask = true; sm.panePassModes = ['shaded', 'shaded', 'shaded', 'shaded']; sm.viewportDisplayMode = 'shaded';
                  sm.applyViewportWireframeState('shaded');
                  const shaded = b.visible && b.batches.every(x => x.visible) && fb.material === fb.userData.rtOrigMaterial;
                  fire.p.passes.mask = false; fire.rec.data.passes.mask = false;
                  return { depth, maskOff, maskOn, shaded, maskPixels: withFire !== without };
                })()""")
                check("particles: hidden in depth, mask only with mask:true (flat mask material), shader restored",
                      pv["depth"] is False and pv["maskOff"] and pv["maskOn"] and pv["shaded"] and pv["maskPixels"], json.dumps(pv))

                # 3. crowd
                await ev("app.executeAgentLiveCommand({ ops: [" + ",".join(
                    f"{{ action: 'add_object', object_type: 'cube', id: 'walker{i}', name: 'Walker{i}', pos: [-7, 0.25, {z}], size: 0.5 }}"
                    for i, z in enumerate((-1.2, -0.4, 0.4, 1.2))) + "] })")
                CROWD = ("app.executeAgentLiveCommand({ ops: [{ action: 'simulate_crowd', match: 'Walker', mode: 'follow_path',"
                         " path: [[-7, 0, 0], [7, 0, 0]], start: 0, end: 96, speed: 5, seed: 4 }] })")
                r1 = (await ev(CROWD)).get("applied_ops", [{}])[0]
                crowd = await ev("""(() => {
                  const ids = ['walker0', 'walker1', 'walker2', 'walker3'];
                  const obst = ['g_sphere', 'g_cyl', 'g_cube_a', 'g_cube_b'].map(id => { const r = sm.sceneObjects.get(id); const b = new THREE.Box3().setFromObject(r.mesh);
                    const c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3()); return { x: c.x, z: c.z, r: Math.max(s.x, s.z) / 2 }; });
                  let inside = 0, minPair = 99, endX = [];
                  for (let f = 0; f <= 96; f++) {
                    const P = ids.map(id => app.engine.evaluateObject(sm.sceneObjects.get(id).data, f).position);
                    for (const p of P) for (const o of obst) if (Math.hypot(p[0] - o.x, p[2] - o.z) < o.r + 0.2) inside++;
                    for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) minPair = Math.min(minPair, Math.hypot(P[i][0] - P[j][0], P[i][2] - P[j][2]));
                    if (f === 96) endX = P.map(p => +p[0].toFixed(2));
                  }
                  const keys = ids.map(id => JSON.stringify(sm.sceneObjects.get(id).data.keyframes));
                  return { inside, minPair: +minPair.toFixed(3), endX, keys };
                })()""")
                r2 = (await ev(CROWD)).get("applied_ops", [{}])[0]
                keys2 = await ev("['walker0', 'walker1', 'walker2', 'walker3'].map(id => JSON.stringify(sm.sceneObjects.get(id).data.keyframes))")
                check("simulate_crowd: keys baked, walkers reach the far side without entering obstacles or each other",
                      r1.get("keys", 0) > 8 and crowd["inside"] == 0 and crowd["minPair"] > 0.4 and min(crowd["endX"]) > 2 and r1.get("overlaps") == 0,
                      json.dumps({k: r1.get(k) for k in ("keys", "obstacles", "min_separation", "overlaps", "arrived")} | {k: crowd[k] for k in ("inside", "minPair", "endX")}))
                check("simulate_crowd: re-running gives identical keys (replaces only its own)", keys2 == crowd["keys"])
                r3 = (await ev("app.executeAgentLiveCommand({ ops: [{ action: 'simulate_crowd', match: 'Walker', clear: true }] })")).get("applied_ops", [{}])[0]
                left = await ev("['walker0','walker1'].map(id => { const k = sm.sceneObjects.get(id).data.keyframes || {}; return (k.position || []).length + (k.rotation || []).length; })")
                check("simulate_crowd clear:true removes the baked keys", r3.get("cleared") and left == [0, 0], json.dumps([r3, left]))
                await ev("app.executeAgentLiveCommand({ ops: [{ action: 'simulate_crowd', match: 'Walker', mode: 'follow_path', path: [[-7,0,0],[7,0,0]], start: 0, end: 96, speed: 5, seed: 4 }] })")

                # 4. reflective floor + add_keyframe fix
                rf = await ev("""(async () => {
                  await app.executeAgentLiveCommand({ ops: [{ action: 'set_material', id: 'g_ground', preset: 'reflective_floor' }] });
                  const g = sm.sceneObjects.get('g_ground'); let layer = null; g.mesh.traverse(o => { if (o.userData?.rtReflector) layer = o; });
                  // the layer must lie flat over the whole floor, and visibly change the camera pane
                  const bs = layer ? new THREE.Box3().setFromObject(layer).getSize(new THREE.Vector3()) : null;
                  const fs = new THREE.Box3().setFromObject(g.mesh).getSize(new THREE.Vector3());
                  sm.viewportLayout = 'single'; sm.paneViews[0] = 'director'; sm.paneCameraIds[0] = 'gcam'; sm.activeCameraMode = 'director';
                  const shot = () => { sm.renderNow(); const c = w.document.getElementById('three-canvas');
                    const gl = c.getContext('webgl2') || c.getContext('webgl'); const px = new Uint8Array(c.width * c.height * 4);
                    gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
                  // the reflection render (nested in the main one) must see the same light intensities (legacy ×PI once)
                  let pl = null; sm.scene.traverse(o => { if (!pl && o.isPointLight && o.visible) pl = o; });
                  const seen = []; const prevOBR = sm.scene.onBeforeRender;
                  sm.scene.onBeforeRender = (r, sc, c) => { seen.push(pl ? pl.intensity : -1); };
                  shot(); sm.scene.onBeforeRender = prevOBR;
                  const lightsOnce = seen.length >= 2 && seen.every(v => v === seen[0]);
                  const a = shot(); layer.visible = false; const b = shot(); layer.visible = true;
                  let diff = 0, n = 0; for (let i = 0; i < a.length; i += 4 * 7) { n++; if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 12) diff++; }
                  const flat = !!bs && bs.y < 0.01 && Math.abs(bs.x - fs.x) < 0.05 && Math.abs(bs.z - fs.z) < 0.05;
                  sm.applyViewportWireframeState('depth'); const hiddenDepth = layer && !layer.visible;
                  sm.applyViewportWireframeState('shaded'); const shown = layer && layer.visible;
                  await app.executeAgentLiveCommand({ ops: [{ action: 'add_keyframe', target: 'g_cube_a', frame: 10, pos: [-2.5, 0.5, 2] }] });
                  const k = (sm.sceneObjects.get('g_cube_a').data.keyframes.position || []).find(x => x.frame === 10);
                  // Grid (type plane): DCC-style default — flat, 5 x 5 m, at the origin, rot [0,0,0]; size / scale = width X, length Z
                  await app.executeAgentLiveCommand({ ops: [{ action: 'add_object', id: 'gp_axes', object_type: 'plane' }] });
                  const gp = sm.sceneObjects.get('gp_axes'); const box = () => new THREE.Box3().setFromObject(gp.mesh);
                  const b0 = box(), s0 = b0.getSize(new THREE.Vector3());
                  await app.executeAgentLiveCommand({ ops: [{ action: 'update_object', id: 'gp_axes', size: 4, scale: [2, 1, 3] }] });
                  const s1 = box().getSize(new THREE.Vector3());
                  const gridAxes = { type: gp.data.type, rot: gp.data.rot, pos: gp.data.pos, size0: [s0.x, s0.y, s0.z].map(v => +v.toFixed(3)),
                                     size: [s1.x, s1.y, s1.z].map(v => +v.toFixed(3)), wireViewportOnly: gp.mesh.children.some(c => c.isLineSegments && c.userData.rtViewportOnly) };
                  await app.executeAgentLiveCommand({ ops: [{ action: 'delete_object', id: 'gp_axes' }] });
                  return { layer: !!layer, flat, gridAxes, lightsOnce, seen, size: bs && [bs.x, bs.y, bs.z].map(v => +v.toFixed(3)), changed: +(diff / n).toFixed(4),
                           groundRot: g.data.rot, hiddenDepth, shown, saved: g.data.material?.reflect, key: k ? k.value : null };
                })()""")
                check("Grid (plane): flat 5x5 m at the origin, size/scale = width X / length Z; reflective_floor: flat reflection layer over the whole floor that visibly reflects (lights not double-scaled), hidden in data passes, saved as material.reflect",
                      rf["layer"] and rf["flat"] and rf["lightsOnce"] and rf["changed"] > 0.01 and rf["groundRot"] == [0, 0, 0] and rf["gridAxes"] == {"type": "plane", "rot": [0, 0, 0], "pos": [0, 0, 0], "size0": [5, 0, 5], "size": [8, 0, 12], "wireViewportOnly": True} and rf["hiddenDepth"] and rf["shown"] and (rf["saved"] or {}).get("strength") == 0.45, json.dumps(rf))
                check("add_keyframe (single frame) stores the value at that frame (argument order fixed)", rf["key"] == [-2.5, 0.5, 2], json.dumps(rf["key"]))
                await ev("app.executeAgentLiveCommand({ ops: [{ action: 'delete_keyframe', target: 'g_cube_a', frame: 10 }] })")
                await ev("(() => { const d = sm.sceneObjects.get('g_cube_a').data; if (d.keyframes) delete d.keyframes.position; return 1; })()")
                exported = await ev("(() => { const j = app.exportSceneJSON(); return typeof j === 'string' ? JSON.parse(j) : j; })()")
                types = [o.get("type") for o in exported.get("objects") or []]
                check("particles saved with the project", types.count("particles") == 2 and any(o.get("preset") == "rain" for o in exported["objects"]))

                # 5. the screen keeps its colour; a mid grey stays / a linear 0.5 becomes sRGB 188 (encoded once)
                js = open(os.path.join(PLUGIN, "web", "js", "render_quality.js"), encoding="utf-8").read()
                fxjs, pcjs = (re.search(rf"{n}\.js\?v=[^']+", js)[0] for n in ("render_fx", "post_chain"))
                ex = await ev("""(async () => { const base = new URL('js/', w.location.href).href, T = w.THREE, W = 64, H = 32;
                  const F = await w.eval(`import('${base}FXJS')`), PC = await w.eval(`import('${base}PCJS')`);
                  const r = new T.WebGLRenderer({ canvas: w.document.createElement('canvas'), preserveDrawingBuffer: true }), gl = r.getContext(); r.setSize(W, H, false);
                  r.setClearColor(0xff00ff, 1); r.clear();
                  const c = w.document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d', { willReadFrequently: true });
                  const mid = () => [...x.getImageData(W / 2, H / 2, 1, 1).data], screen = () => { const p = new Uint8Array(4); r.setRenderTarget(null); gl.readPixels(9, 9, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return [...p]; };
                  const s0 = screen(), cache = {}; x.fillStyle = 'rgb(90,120,150)'; x.fillRect(0, 0, W, H);
                  await F.applySMAAToCanvas(T, r, x, W, H, cache); const smaa = mid(), s1 = screen();
                  await PC.applyPostChain(T, r, { tone: 'LINEAR' }, new Float32Array(W * H * 4).fill(0.5).map((v, i) => i % 4 === 3 ? 1 : v), W, H, x); const post = mid(), s2 = screen();
                  cache.smaa.dispose(); r.dispose(); r.forceContextLoss(); return { s0, s1, s2, smaa, post }; })()""".replace("FXJS", fxjs).replace("PCJS", pcjs))
                check("SMAA and post chain of an export: right picture, nothing drawn on the screen", isinstance(ex, dict) and ex["s0"] == ex["s1"] == ex["s2"]
                      and ex["smaa"] == [90, 120, 150, 255] and all(abs(v - 188) <= 1 for v in ex["post"][:3]), json.dumps(ex)[:300])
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
    return exported


def offline(tmp, scene):
    """Renders with rtvp.py render (shader, mask, depth; 3 frames, 320 px) and compares passes."""
    import numpy as np
    from PIL import Image
    data = os.path.join(tmp, "rdata")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    env = {**os.environ, "RT_VP_CHROME_GL": "discrete"} if os.path.isfile("/usr/share/glvnd/egl_vendor.d/10_nvidia.json") else None

    def scene_file(name, mutate):
        sc = json.loads(json.dumps(scene))
        for k in ("end", "end_frame", "total_frames"):
            sc["meta"][k] = 26
        for sh in sc.get("camera_shots") or []:
            sh["start"], sh["end"] = 24, 26
        mutate(sc)
        p = os.path.join(tmp, name + ".json")
        json.dump(sc, open(p, "w"))
        return p

    def render(name, path, quality=None, passes="shader,mask,depth"):
        out = os.path.join(tmp, "r_" + name)
        cmd = [sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", path, "--no-video", "--passes", passes,
               "--width", "320", "--out", out] + (["--quality", json.dumps(quality)] if quality else [])
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=900, env=env)
        if p.returncode != 0:
            print(p.stdout[-800:], p.stderr[-800:])
        return out

    L = lambda f: np.asarray(Image.open(f).convert("RGB"), dtype=np.int16)

    def diff(a, b, pas):
        fa, fb = sorted(glob.glob(os.path.join(a, pas, "*.png"))), sorted(glob.glob(os.path.join(b, pas, "*.png")))
        if not fa or len(fa) != len(fb):
            return None
        return max(int(np.abs(L(x) - L(y)).max()) for x, y in zip(fa, fb))

    no_fx = scene_file("nofx", lambda sc: sc.update(objects=[o for o in sc["objects"] if o.get("type") != "particles"]))
    plain = scene_file("plain", lambda sc: sc.update(objects=[o for o in sc["objects"] if o.get("type") != "particles"],
                                                      ) or [o.pop("material", None) for o in sc["objects"] if o.get("id") == "g_ground"])
    base = render("base", plain)
    for tag, q in (("ao", {"ssaa": 1, "highlight_rolloff": True, "ao": True}),
                   ("soft", {"ssaa": 1, "highlight_rolloff": True, "soft_shadows": {"softness": 0.5, "samples": 8}}),
                   ("smaa", {"ssaa": 1, "highlight_rolloff": True, "smaa": True})):
        o = render(tag, plain, q)
        ds, dm, dd = diff(base, o, "shader"), diff(base, o, "mask"), diff(base, o, "depth")
        check(f"offline {tag}: shader changes, mask and depth identical", ds and ds > 3 and dm == 0 and dd == 0, f"shader {ds} mask {dm} depth {dd}")
    refl = render("refl", no_fx)
    ds, dm, dd = diff(base, refl, "shader"), diff(base, refl, "mask"), diff(base, refl, "depth")
    check("offline reflective floor: shader changes, mask and depth identical", ds and ds > 3 and dm == 0 and dd == 0, f"shader {ds} mask {dm} depth {dd}")
    def fx_layer(sc, mask=False, keep=True):
        # particles in their own scene layer (a mask colour of their own), the fire moved where GCam sees it
        ids = [o["id"] for o in sc["objects"] if o.get("type") == "particles"]
        for o in sc["objects"]:
            if o.get("type") == "particles":
                if o.get("preset") == "fire":
                    o["pos"], o["size"] = [2.5, 0.05, 4.0], 2
                o.setdefault("passes", {}).update(mask=mask)
        if not keep:
            sc["objects"] = [o for o in sc["objects"] if o.get("type") != "particles"]
        world = [o["id"] for o in sc["objects"] if o.get("type") not in ("particles", "camera", "light", "grid")]
        lay = lambda i, n, objs: {"id": i, "name": n, "enabled": True, "solo": False, "locked": False, "allowSharedObjects": False,
                                  "color": "rgba(245, 158, 11, 0.5)", "objectIds": objs}
        # layer 1 (red) = everything else, layer 2 (green) = the particles: their mask colour differs from the floor's
        sc["scene_layers"] = [lay("layer_world", "World", world), lay("layer_fx", "FX", ids)]
    empty = render("pe", scene_file("empty", lambda sc: fx_layer(sc, keep=False)))
    full = scene_file("full", lambda sc: fx_layer(sc))
    p1, p2 = render("p1", full), render("p2", full)
    ds, dm, dd = diff(empty, p1, "shader"), diff(empty, p1, "mask"), diff(empty, p1, "depth")
    check("offline particles: shader changes, mask (mask:false) and depth identical", ds and ds > 3 and dm == 0 and dd == 0, f"shader {ds} mask {dm} depth {dd}")
    same = [diff(p1, p2, x) for x in ("shader", "mask", "depth")]
    check("offline particles: two renders byte-identical", same == [0, 0, 0], str(same))
    pm = render("pm", scene_file("masked", lambda sc: fx_layer(sc, mask=True)))
    check("offline particles mask:true: mask changes, depth identical", (diff(p1, pm, "mask") or 0) > 0 and diff(p1, pm, "depth") == 0,
          f"mask {diff(p1, pm, 'mask')} depth {diff(p1, pm, 'depth')}")


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_fx_")
    try:
        scene = asyncio.run(main_async(tmp))
        if scene and os.environ.get("RTVP_FX_SKIP_OFFLINE") != "1":
            offline(tmp, scene)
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
