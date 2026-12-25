#!/usr/bin/env python3
"""U5b path tracing checks (docs/U5_PLAN.md). Renders a 4-frame cut of golden g5 through `rtvp.py render`:

  determinism   two runs (separate processes) -> every pass byte-identical
  data passes   color / depth / normal / mask / pose identical to a draft render on the same GPU
  convergence   16 / 64 / 256 spp vs 1024 spp: PSNR rises monotonically (and >= 30 dB at 256)
  unbiased      mean of 64 spp within 1% of 1024 spp (the light-order bias of the library's stableNoise is gone)
  fallback      r186 build -> clear error, no timeout
  vertex colours  RGB / normalized vertex colours look like the same colour set on the material (they came out black or white)
  gpu           path-traced jobs run on the discrete GPU when an NVIDIA EGL driver is present

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/pathtrace_check.py
"""
import glob
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
RESULTS = []

# Fills the view of a camera at params.eye looking at params.at. Top row: vertex colours as RGB float, RGB bytes, RGBA
# bytes; bottom row: the same colour as the material colour.
PATCHES = """import * as THREE from 'three';
export default { init(ctx) {
  const eye = new THREE.Vector3(...ctx.params.eye), at = new THREE.Vector3(...ctx.params.at), wall = new THREE.Group();
  wall.position.copy(eye).lerp(at, 0.5); wall.lookAt(eye);
  const s = eye.distanceTo(at) * 0.36, kinds = [[Float32Array, 3, 1], [Uint8Array, 3, 255], [Uint8Array, 4, 255]];
  kinds.forEach(([A, n, one], i) => [1, 0].forEach((row) => {
    const g = new THREE.PlaneGeometry(s * 0.45, s * 0.45), m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
    const rgb = [0, 1, 2].map((k) => +(k === i));
    if (row) {
      const a = new A(g.attributes.position.count * n);
      for (let v = 0; v < a.length; v++) a[v] = (v % n === 3 ? 1 : rgb[v % n]) * one;
      g.setAttribute('color', new THREE.BufferAttribute(a, n, one > 1)); m.vertexColors = true;
    } else m.color.setRGB(...rgb);
    const p = new THREE.Mesh(g, m); p.position.set((i - 1) * s * 0.5, (row - 0.5) * s * 0.5, 0); wall.add(p);
  }));
  const sun = new THREE.DirectionalLight(0xffffff, 1); sun.position.copy(eye); sun.target.position.copy(at);
  ctx.root.add(wall, sun, sun.target);
} };
"""


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    import numpy as np
    from PIL import Image
    tmp = tempfile.mkdtemp(prefix="rtvp_pt_check_")
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for sh in scene.get("camera_shots") or []:
        sh["end"] = 4
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 4
    sp = os.path.join(tmp, "g5_4f.json")
    json.dump(scene, open(sp, "w"))

    def render(name, quality=None, passes=None, env=None, three=None, size=(320, 180), extra=()):
        out = os.path.join(tmp, name)
        cmd = [sys.executable, os.path.join(PLUGIN, "rtvp.py")] + (["--three", three] if three else []) + list(extra) + [
            "render", sp, "--shot", "GCam", "--width", str(size[0]), "--height", str(size[1]), "--no-video", "--out", out]
        if passes:
            cmd += ["--passes", passes]
        if quality:
            cmd += ["--quality", json.dumps(quality)]
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=1500, env={**os.environ, **(env or {})})
        return out, p

    H = lambda d, p: [hashlib.sha256(open(f, "rb").read()).hexdigest() for f in sorted(glob.glob(f"{d}/{p}/*.png"))]
    L = lambda d: np.stack([np.asarray(Image.open(f).convert("RGB"), dtype=np.float64) for f in sorted(glob.glob(f"{d}/shader/*.png"))])
    try:
        q64 = {"pathtrace": {"samples": 64}}
        a, pa = render("det1", q64)
        b, _ = render("det2", q64)
        passes = ("shader", "color", "depth", "normal", "mask", "pose")
        check("determinism: two processes, all passes byte-identical", all(H(a, p) == H(b, p) and H(a, p) for p in passes),
              pa.stderr.strip().splitlines()[-1][:160] if pa.returncode else "")
        man = json.load(open(os.path.join(a, "render.json")))
        gpu = (man.get("quality") or {}).get("pathtrace", {}).get("gpu", "")
        nvidia = os.path.isfile("/usr/share/glvnd/egl_vendor.d/10_nvidia.json")
        check("gpu: discrete GPU for path tracing", (not nvidia) or ("NVIDIA" in gpu and man.get("renderer") == "headless:discrete"),
              f"{man.get('renderer')} | {gpu}")
        d, _ = render("draft_same_gpu", None, env={"RT_VP_CHROME_GL": "discrete"} if nvidia else None)
        check("data passes identical to draft on the same GPU", all(H(a, p) == H(d, p) for p in passes[1:]))
        ref_q = {"pathtrace": {"samples": 1024, "denoise": False}, "color": {"mode": "neutral", "exposure": 0}}
        ref, _ = render("c1024", ref_q, passes="shader")
        R = L(ref)
        ps, means = [], {}
        for n in (16, 64, 256):
            c, _ = render(f"c{n}", {"pathtrace": {"samples": n, "denoise": False}, "color": {"mode": "neutral", "exposure": 0}}, passes="shader")
            X = L(c)
            ps.append(10 * np.log10(255 ** 2 / max(((X - R) ** 2).mean(), 1e-9)))
            means[n] = X.mean()
        check("convergence: PSNR vs 1024 spp rises with samples", ps[0] < ps[1] < ps[2] and ps[2] >= 30,
              " / ".join(f"{n} spp {p:.1f} dB" for n, p in zip((16, 64, 256), ps)))
        check("unbiased: 64 spp mean within 1% of 1024 spp", abs(means[64] - R.mean()) / max(R.mean(), 1e-6) < 0.01,
              f"{means[64]:.2f} vs {R.mean():.2f}")
        _, pr = render("r186", {"pathtrace": {"samples": 8}}, passes="shader", three="r186")
        msg = (pr.stdout + pr.stderr).strip().splitlines()[-1] if (pr.stdout + pr.stderr).strip() else ""
        check("fallback: r186 -> clear error", pr.returncode != 0 and "r187" in msg and "timeout" not in msg, msg[:160])

        data = os.path.join(tmp, "data")
        mod = os.path.join(data, "input", "3d_assets", "scenes", "vertex_colours")
        os.makedirs(mod)
        with open(os.path.join(mod, "scene.js"), "w") as f:
            f.write(PATCHES)
        cam = next(o for o in scene["objects"] if o["id"] == "gcam")
        scene["objects"] = [o for o in scene["objects"] if o["type"] != "light"] + [{
            "id": "patches", "name": "patches", "type": "scene_module", "src": "vertex_colours/scene.js", "pos": [0, 0, 0],
            "rot": [0, 0, 0], "scale": [1, 1, 1], "keyframes": {}, "visible": True,
            "params": {"eye": cam["pos"], "at": cam["targetObjectPos"]}}]
        json.dump(scene, open(sp, "w"))
        v, pv = render("vertex", {"pathtrace": {"samples": 32, "denoise": False}, "color": {"mode": "neutral", "exposure": 0}},
                       passes="shader", extra=["--data-dir", data])
        X = L(v)[0] if pv.returncode == 0 else np.zeros((180, 320, 3))
        spot = lambda x, y: X[y - 8:y + 8, x - 8:x + 8].mean(axis=(0, 1))
        pairs = [(spot(x, 57), spot(x, 123)) for x in (94, 160, 226)]
        check("vertex colours: RGB float, RGB bytes and RGBA bytes match the material colour",
              all(np.abs(a - b).max() < 6 and b[i] > 40 for i, (a, b) in enumerate(pairs)),
              " | ".join(f"{np.round(a).astype(int).tolist()} vs {np.round(b).astype(int).tolist()}" for a, b in pairs))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
