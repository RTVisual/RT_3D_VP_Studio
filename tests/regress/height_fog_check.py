"""0.8.8 height fog: set_environment fog.height scales the fog amount by world height (headless Chrome via cdp_smoke.py).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/height_fog_check.py

A black unlit plane 50 m in front of the camera, white FogExp2 density 0.02 (fog amount 1 - e^-1 = 0.63), rendered once
at world y 0 and once at y 100 (the same view, camera moved up). With height {base: 0, top: 50, top_amount: 0.1} the plane
at y 0 keeps the full fog and the one at y 100 gets a tenth; without height both get the full fog.
  1. the compat profile patched the fog chunks
  2. set_environment keeps fog.height (normalized) and fills the defaults (top "auto", top_amount 0.1)
  3. y 0: full fog; y 100: a tenth
  4. fog.height null: both full fog again (unchanged three.js fog)
  5. the environment set through window.THREE (another wrapper than app.THREE, as on the headless render page) works too
  6. top "auto" = the highest visible fogged mesh of the stage (a hidden one and one without fog do not count)
  7. a top below base is raised to base
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = []

JS = r"""(async () => {
  const T = app.THREE || window.THREE, r = app.sceneManager.renderer;
  const env = async (fog) => (await app.executeAgentLiveCommand({ ops: [{ action: 'set_environment', background: 'color', color: '#000000', fog }] }));
  const shot = (y) => {
    const scene = new T.Scene();
    scene.fog = new T.FogExp2(0xffffff, 0.02);
    const plane = new T.Mesh(new T.PlaneGeometry(20, 20), new T.MeshBasicMaterial({ color: 0x000000 }));
    plane.position.set(0, y, -50); scene.add(plane);
    const cam = new T.PerspectiveCamera(10, 1, 0.1, 1000); cam.position.set(0, y, 0); cam.updateMatrixWorld();
    const rt = new T.WebGLRenderTarget(8, 8), px = new Uint8Array(4);
    const prev = r.getRenderTarget(); r.setRenderTarget(rt); r.render(scene, cam); r.readRenderTargetPixels(rt, 4, 4, 1, 1, px);
    r.setRenderTarget(prev); rt.dispose();
    return px[0] / 255;
  };
  const out = { compat: (T.__rtCompat?.applied || []).filter(s => /height fog/.test(s)), problems: T.__rtCompat?.problems || [] };
  await env({ mode: 'exp2', color: '#ffffff', density: 0.02, height: { base: 0 } });
  out.env = app._environment?.fog;
  await env({ height: { base: 0, top: 50 } });
  out.on = [shot(0), shot(100)];
  await env({ height: null });
  out.off = [shot(0), shot(100)];
  // a page can hand the environment another THREE wrapper (window.THREE is not app.THREE): the headless render page did
  const keep = app.THREE; app.THREE = window.THREE;
  try { await env({ height: { base: 0, top: 50 } }); } finally { app.THREE = keep; }
  out.wrapper = [shot(0), shot(100)];
  // top "auto": a fogged 1 m box at y 300 is the top; hidden (y 1000) and fog-less (y 2000) meshes do not count
  await env({ height: { base: 0 } });
  const sm = app.sceneManager, add = (y, mat, vis = true) => { const m = new T.Mesh(new T.BoxGeometry(1, 1, 1), mat);
    m.position.y = y; m.visible = vis; sm.scene.add(m); return m; };
  const ms = [add(300, new T.MeshBasicMaterial()), add(1000, new T.MeshBasicMaterial(), false), add(2000, new T.MeshBasicMaterial({ fog: false }))];
  const rt = new T.WebGLRenderTarget(8, 8), cam = new T.PerspectiveCamera();
  r.setRenderTarget(rt); r.render(sm.scene, cam); r.setRenderTarget(null); rt.dispose();
  ms.forEach(m => sm.scene.remove(m));
  out.autoTop = T.ShaderLib.standard.uniforms.rtFogHeight.value.y;
  await env({ height: { base: 100, top: 0 } });
  out.clamped = app._environment?.fog?.height;
  await env({ height: null });
  return JSON.stringify(out);
})()"""


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    full = 1 - 2.718281828 ** -1
    with tempfile.TemporaryDirectory() as tmp:
        rep = os.path.join(tmp, "smoke.json")
        p = subprocess.run([sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--eval", JS, "--eval-timeout", "120",
                            "--out", rep, "--seconds", "30"], capture_output=True, text=True, timeout=400)
        try:
            ev = json.load(open(rep))["evals"][0]
            o = json.loads(ev if isinstance(ev, str) else ev.get("value") if isinstance(ev, dict) else "{}")
        except Exception as e:
            check("height fog", False, f"no result ({e}): {p.stdout[-400:]} {p.stderr[-400:]}")
            o = None
    if o:
        check("compat profile patched the fog chunks", o["compat"] and not o["problems"], json.dumps([o["compat"], o["problems"]]))
        h = (o.get("env") or {}).get("height")
        check("set_environment keeps fog.height with defaults", h == {"base": 0, "top": "auto", "top_amount": 0.1}, json.dumps(h))
        on, off = o["on"], o["off"]
        check("height on: y 0 full fog, y 100 a tenth", abs(on[0] - full) < 0.03 and abs(on[1] - full * 0.1) < 0.02, json.dumps(on))
        check("height null: both full fog", all(abs(v - full) < 0.03 for v in off), json.dumps(off))
        w = o["wrapper"]
        check("set through window.THREE: same result", abs(w[0] - full) < 0.03 and abs(w[1] - full * 0.1) < 0.02, json.dumps(w))
        check("top auto = the highest visible fogged mesh", abs((o.get("autoTop") or 0) - 300.5) < 1e-3, str(o.get("autoTop")))
        check("a top below base is raised to base", (o.get("clamped") or {}).get("top") == 100, json.dumps(o.get("clamped")))
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
