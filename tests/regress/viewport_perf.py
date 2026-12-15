#!/usr/bin/env python3
"""Editor performance check: viewport frame cost and offscreen render cost, measured inside the page.

Runs cdp_smoke.py (isolated studio + headless Chrome with the regress GL flags) with an in-page probe that wraps
the render calls and times them. Reports, per scenario (idle / playing x single / quad view):
  draws_per_s   viewport draws per second (renderer.render calls of the editor's own viewport)
  tick_ms       main-thread cost of one animation frame
  fps           animation frames per second
  shadow_ms     shadow-map cost per frame
and for Shots out rendering: ms per image (all six passes) and a single-frame depth preview.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/viewport_perf.py --scene g1_primitives_lights
    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/viewport_perf.py --scene-file user/rtvp_projects/x.rtvp.json
    ... --check   exit 1 when a target below is missed (idle draws, quad playback fps, preview, render)
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))

PROBE = r"""
(async () => {
  const sm = app.sceneManager, r = sm.renderer, w = sm.canvas.ownerDocument.defaultView, P = w.performance;
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  const T = {};
  const wrap = (obj, name, key) => { const f = obj && obj[name]; if (typeof f !== 'function') return;
    obj[name] = function (...a) { const t = P.now(); const x = f.apply(this, a);
      const done = () => { (T[key] = T[key] || { n: 0, ms: 0 }); T[key].n++; T[key].ms += P.now() - t; };
      if (x && typeof x.then === 'function') return x.finally(done); done(); return x; }; };
  wrap(r, 'render', 'render'); if (r.shadowMap?.render) wrap(r.shadowMap, 'render', 'shadow');
  const origRaf = w.requestAnimationFrame.bind(w);
  let tick = { n: 0, ms: 0, gaps: 0, last: 0 };
  w.requestAnimationFrame = cb => origRaf(ts => { const t = P.now(); if (tick.last) tick.gaps += t - tick.last; tick.last = t;
    try { cb(ts); } finally { tick.n++; tick.ms += P.now() - t; } });
  const layout = (l) => { app.setViewportLayout?.(l, true); };
  const run = async (label, ms) => {
    for (const k in T) delete T[k]; tick = { n: 0, ms: 0, gaps: 0, last: 0 };
    await sleep(ms);
    const n = Math.max(1, tick.n);
    return { label, draws_per_s: +((T.render?.n || 0) * 1000 / ms).toFixed(1), tick_ms: +(tick.ms / n).toFixed(2),
             fps: +(1000 * Math.max(0, tick.n - 1) / Math.max(1, tick.gaps)).toFixed(1),
             shadow_ms: +((T.shadow?.ms || 0) / n).toFixed(2) };
  };
  await sleep(1500);
  const out = { backend: r.isWebGPURenderer ? 'webgpu' : 'webgl', objects: sm.sceneObjects.size, runs: [] };
  app.engine.isPlaying = false;
  layout('single'); await sleep(1500); out.runs.push(await run('idle_single', 2000));
  layout('quad'); await sleep(1500); out.runs.push(await run('idle_quad', 2000));
  layout('single'); app.engine.isPlaying = true; await sleep(300); out.runs.push(await run('play_single', 2000));
  layout('quad'); await sleep(300); out.runs.push(await run('play_quad', 2000));
  app.engine.isPlaying = false; layout('single'); await sleep(300);
  // on-demand drawing must never leave the view stale: after an agent op (no input at all) the canvas equals a fresh draw
  const snap = () => { const c = sm.canvas.ownerDocument.createElement('canvas'); c.width = 160; c.height = 90;
    const x = c.getContext('2d'); x.drawImage(sm.canvas, 0, 0, 160, 90); return x.getImageData(0, 0, 160, 90).data; };
  // a WebGPURenderer canvas (either backend) keeps no drawing buffer: it reads back blank once shown, so there the
  // check is that the view was redrawn after the op
  let lastDraw = 0; const rn = sm.renderNow; sm.renderNow = function (...a) { lastDraw = P.now(); return rn.apply(this, a); };
  const stale = async (ops) => { await app.executeAgentLiveCommand({ ops, detail: 'summary' }); const t = P.now(); await sleep(1000);
    if (r.isWebGPURenderer) return lastDraw > t ? 0 : 'not redrawn';
    const a = snap(); sm.renderNow(); const b = snap();
    let d = 0; for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 2) d++; return d; };
  out.stale_px = {
    add: await stale([{ action: 'upsert_object', id: 'perf_probe', type: 'cube', name: 'PerfProbe', pos: [0, 1.5, 0], color: '#ff2266' }]),
    move: await stale([{ action: 'upsert_object', id: 'perf_probe', type: 'cube', name: 'PerfProbe', pos: [1, 1.5, 0.5] }]),
    remove: await stale([{ action: 'delete_object', id: 'perf_probe' }]) };
  // Shots out: every pass of the first camera's whole range, and a single-frame depth preview (capture_preview)
  const cam = (sm.getCameras?.() || [])[0]?.data?.name;
  if (cam) {
    const passes = ['shader', 'color', 'depth', 'normal', 'mask', 'pose'];
    const req = { high_quality: true, width: 640, height: 360, render_width: 640, render_height: 360,
      total_frames: app.engine.totalFrames, fps: app.engine.fps,
      groups: [{ camera: cam, shot: cam, output: true, passes, frame_linked: true, pass_linked: passes.map(() => true) }] };
    let t = P.now(); const outs = await app.renderShotsOutPassesOffscreen(req);
    const imgs = (outs || []).reduce((a, x) => a + (Array.isArray(x) ? x.length : 0), 0);
    out.render = { images: imgs, ms_per_image: +((P.now() - t) / Math.max(1, imgs)).toFixed(2) };
    t = P.now();
    await app.executeAgentLiveCommand({ ops: [{ action: 'capture_preview', camera: cam, passes: ['depth'], width: 640, height: 360 }], detail: 'summary' });
    out.depth_preview_ms = Math.round(P.now() - t);
  }
  return out;
})()
"""

TARGETS = {  # --check
    "idle_single.draws_per_s": ("<=", 1.0),
    "idle_quad.draws_per_s": ("<=", 1.0),
    "play_quad.fps": (">=", 55.0),
    "depth_preview_ms": ("<=", 300),
    "render.ms_per_image": ("<=", 4.0),  # g1: 18.3 before 0.9, 3.8 after
}


def _flat(rep):
    f = {f"{r['label']}.{k}": v for r in rep.get("runs", []) for k, v in r.items() if k != "label"}
    f["depth_preview_ms"] = rep.get("depth_preview_ms")
    f["render.ms_per_image"] = (rep.get("render") or {}).get("ms_per_image")
    return f


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scene", default="g1_primitives_lights")
    ap.add_argument("--scene-file")
    ap.add_argument("--out", help="write the JSON report here")
    ap.add_argument("--webgpu", action="store_true", help="expose WebGPU in Chrome (WebGPU projects; else three's WebGL2 fallback)")
    ap.add_argument("--check", action="store_true", help="exit 1 when a target is missed")
    a = ap.parse_args()
    fd, tmp = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    cmd = [sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--seconds", "120", "--eval-timeout", "300",
           "--eval", PROBE, "--out", tmp] + (["--webgpu"] if a.webgpu else []) + (["--scene-file", a.scene_file] if a.scene_file else ["--scene", a.scene])
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)
    try:
        smoke = json.load(open(tmp, encoding="utf-8"))
    finally:
        os.remove(tmp)
    rep = (smoke.get("evals") or [None])[0]
    if not isinstance(rep, dict) or "runs" not in rep:
        print(json.dumps({"error": "probe failed", "editor": smoke.get("editor"), "result": rep,
                          "exceptions": smoke.get("exceptions")}, ensure_ascii=False, indent=1))
        sys.exit(2)
    rep["exceptions"] = smoke.get("exceptions") or []
    print(f"backend {rep['backend']}, {rep['objects']} objects")
    for r in rep["runs"]:
        print(f"  {r['label']:<12} draws/s {r['draws_per_s']:>6}  tick {r['tick_ms']:>6} ms  fps {r['fps']:>5}  shadow {r['shadow_ms']:>5} ms")
    print(f"  render       {rep.get('render')}")
    print(f"  depth preview {rep.get('depth_preview_ms')} ms")
    print(f"  stale pixels after agent ops (must be 0) {rep.get('stale_px')}")
    if rep["exceptions"]:
        print(f"  page exceptions: {len(rep['exceptions'])}")
    if a.out:
        json.dump(rep, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    if a.check:
        flat, bad = _flat(rep), []
        for k, (op, lim) in TARGETS.items():
            v = flat.get(k)
            if v is None or (v > lim if op == "<=" else v < lim):
                bad.append(f"{k} = {v} (target {op} {lim})")
        if any((rep.get("stale_px") or {"missing": 1}).values()):
            bad.append(f"stale viewport after agent ops: {rep.get('stale_px')}")
        for b in bad:
            print("  MISS", b)
        sys.exit(1 if bad or rep["exceptions"] else 0)


if __name__ == "__main__":
    main()
