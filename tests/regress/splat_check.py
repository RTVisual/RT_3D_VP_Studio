#!/usr/bin/env python3
"""0.8.9: Gaussian splats on both renderers (Spark on WebGL2, Radix on WebGPU) and the Camera Solver's 3DGS PLY.

  1. _write_ply writes a standard 3DGS PLY: the fields read back to the input colours, opacity 0.85 and sizes
  2. the g2 scene with its built-in (procedural) cloud, rendered headless with each renderer: splats in the shader,
     color and depth passes; color-pass splat pixels are exactly the object's colour in color_map; a second render
     is pixel-identical

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/splat_check.py
"""
import json
import os
import re
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def ply_roundtrip(tmp):
    from rt_vp.solver_vggt import _write_ply, SH_C0
    pts = np.array([[0, 1, 2], [3, 4, 5], [-1, 0.5, 2]], np.float32)
    cols = np.array([[1, 0, 0], [0.2, 0.4, 0.6], [0.5, 0.5, 0.5]], np.float32)
    sigma = np.array([0.01, 0.05, 0.2], np.float32)
    path = os.path.join(tmp, "solver.ply")
    _write_ply(path, pts, cols, sigma)
    raw = open(path, "rb").read()
    i = raw.index(b"end_header\n") + 11
    head = raw[:i].decode()
    names = re.findall(r"property float (\S+)", head)
    rec = np.frombuffer(raw[i:], dtype=[(k, "<f4") for k in names])
    check("PLY header: world-aligned 3DGS fields", "comment rt_vp_world_aligned" in head and names == [
        "x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2",
        "rot_0", "rot_1", "rot_2", "rot_3"], str(names))
    rgb = 0.5 + SH_C0 * np.stack([rec["f_dc_0"], rec["f_dc_1"], rec["f_dc_2"]], 1)
    check("PLY colours", np.allclose(rgb, cols, atol=1e-5))
    check("PLY opacity 0.85", np.allclose(1 / (1 + np.exp(-rec["opacity"])), 0.85, atol=1e-5))
    check("PLY sizes", np.allclose(np.exp(rec["scale_1"]), sigma, rtol=1e-5) and np.all(rec["rot_0"] == 1))


def render(scene, out):
    cmd = [sys.executable, os.path.join(PLUGIN, "rtvp.py"), "render", scene, "--frames", "first",
           "--passes", "shader,color,depth", "--width", "640", "--height", "360", "--no-video", "--out", out]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    return p.returncode == 0, (p.stdout + p.stderr)[-400:]


def load(d, p):
    return np.asarray(Image.open(os.path.join(d, p, "00000.png")).convert("RGB"))


def splat_colour(out):
    probe = json.load(open(os.path.join(out, "probe.json")))
    found = []

    def walk(o):
        if isinstance(o, dict):
            for v in (o.get("color_map") or {}).values():
                if isinstance(v, dict) and v.get("type") == "gaussian_splat":
                    found.append(v["colorPassHex"])
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
    walk(probe)
    h = int(found[0].lstrip("#"), 16)
    return (h >> 16) & 255, (h >> 8) & 255, h & 255


def backends(tmp):
    stage = json.load(open(os.path.join(HERE, "golden", "g2_gaussian_splats", "stage.json")))
    stage = stage.get("scene", stage)
    for o in stage["objects"]:
        if o.get("type") == "gaussian_splat":  # the files are gone: every splat object gets the built-in cloud
            for k in ("modelUrl", "modelFile", "fileName"):
                o.pop(k, None)
    for renderer in ("webgl", "webgpu"):
        stage["render_profile"] = {"renderer": renderer}
        scene = os.path.join(tmp, f"{renderer}.json")
        json.dump(stage, open(scene, "w"))
        outs = [os.path.join(tmp, f"{renderer}_{k}") for k in (1, 2)]
        ok = all(render(scene, o)[0] for o in outs)
        check(f"{renderer}: renders", ok)
        if not ok:
            continue
        # the cloud fills the top of the frame (sky), away from the character in the middle
        sky = (slice(0, 120), slice(0, 250))
        shader, color, depth = (load(outs[0], p)[sky] for p in ("shader", "color", "depth"))
        bg = shader[-1, 0].astype(int)
        check(f"{renderer}: splats in shader", (np.abs(shader.astype(int) - bg).sum(2) > 30).sum() > 200)
        lit = color.reshape(-1, 3)[color.reshape(-1, 3).sum(1) > 0]
        want = splat_colour(outs[0])
        if renderer == "webgl":
            exact = (lit == want).all(1).mean() if len(lit) else 0
            check(f"{renderer}: color pass = color_map", len(lit) > 200 and exact > 0.98,
                  f"{len(lit)} px, {exact:.1%} exactly {want}")
        else:  # the WebGPU renderer is multisampled: small discs are mostly edge pixels, the colour blended with black
            strong = lit[lit.sum(1) > 150].astype(float)
            w = np.array(want, float)
            cos = (strong @ w) / (np.linalg.norm(strong, axis=1) * np.linalg.norm(w)) if len(strong) else np.zeros(1)
            check(f"{renderer}: color pass = color_map (x coverage)", len(strong) > 100 and cos.min() > 0.995,
                  f"{len(strong)} px, min cos {cos.min():.4f} to {want}")
        check(f"{renderer}: splats in depth", (depth.sum(2) > 0).sum() > 200)
        same = all((load(outs[0], p) == load(outs[1], p)).all() for p in ("shader", "color", "depth"))
        check(f"{renderer}: second render identical", same)


def main():
    with tempfile.TemporaryDirectory(prefix="rtvp_splat_check_") as tmp:
        ply_roundtrip(tmp)
        backends(tmp)
    print(f"{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
