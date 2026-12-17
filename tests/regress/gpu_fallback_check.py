"""0.9.1 GPU choice: renders and the background editor work without a usable GPU (WebGL and WebGPU projects), without
the old two-minute wait, and SMAA / post frames are not black on the discrete GPU.
    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/gpu_fallback_check.py
Drivers are hidden with environment variables, which only works on Linux; elsewhere only the mode logic is checked.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, PLUGIN)
from rt_vp import headless as hl, platform_util as pu  # noqa: E402

fails = []

EDITOR = r"""
import importlib.util, json, sys, tempfile, time, urllib.request
sp = importlib.util.spec_from_file_location("launcher", sys.argv[1]); m = importlib.util.module_from_spec(sp)
sp.loader.exec_module(m); m._load_plugin_package("rt3dvp")
from rt3dvp.rt_vp import standalone as st
srv = st.StandaloneServer(st.StandaloneHost(data_root=tempfile.mkdtemp())).start()
status, t0 = None, time.time()
try:
    srv.enable_headless()
    body = json.dumps({"ops": [{"action": "add_object", "object_type": "box", "name": "B"}]}).encode()
    while status != "ok" and time.time() - t0 < 40:
        time.sleep(0.5)
        try:
            req = urllib.request.Request(srv.base_url + "/rt_3d_vp/live_command", body, {"Content-Type": "application/json"})
            status = json.load(urllib.request.urlopen(req, timeout=20)).get("status")
        except OSError as e:
            status = str(e)
finally:
    srv.stop()
print("EDITOR", status)
"""


def check(name, ok, info=""):
    print(("ok   " if ok else "FAIL ") + name + (f"  [{info}]" if info else ""), flush=True)
    if not ok:
        fails.append(name)


def check_modes():
    real = hl.probe_gl
    quiet = lambda *_: None
    try:
        for gpus, first, want in (({"discrete": "NV", "gpu": "Intel"}, "discrete", ["discrete", "gpu", "swiftshader"]),
                                  ({"discrete": "", "gpu": "Intel"}, "discrete", ["gpu", "swiftshader"]),
                                  ({"discrete": "", "gpu": ""}, "discrete", ["swiftshader"]),
                                  ({"gpu": None}, "gpu", ["gpu", "swiftshader"]),  # no answer: the mode is still tried
                                  ({"gpu": "Intel"}, "swiftshader", ["swiftshader"])):
            hl.probe_gl = lambda chrome, mode, webgpu=False: gpus[mode]
            got = hl.gl_modes("chrome", first, log=quiet)
            check(f"modes {gpus} first={first}", got == want, "" if got == want else str(got))
    finally:
        hl.probe_gl = real


def main():
    check_modes()
    if not pu.IS_LINUX or not hl.find_chrome():
        return
    import numpy as np
    from PIL import Image
    tmp = tempfile.mkdtemp(prefix="rtvp_gpu_check_")
    bad = os.path.join(tmp, "no_egl.json")
    with open(bad, "w") as f:
        json.dump({"file_format_version": "1.0.0", "ICD": {"library_path": "libEGL_missing.so.0"}}, f)
    no_gpu = {"__EGL_VENDOR_LIBRARY_FILENAMES": bad, "VK_ICD_FILENAMES": "/nonexistent"}
    with open(os.path.join(HERE, "golden", "g5_lights", "scene.json")) as f:
        scene = json.load(f)

    def render(name, env, quality, frames, webgpu=False):
        sc = json.loads(json.dumps(scene))
        for sh in sc.get("camera_shots") or []:
            sh["end"] = frames
        for k in ("end", "end_frame", "total_frames"):
            sc["meta"][k] = frames
        if webgpu:
            sc["render_profile"] = {"renderer": "webgpu"}
        sp, out = os.path.join(tmp, name + ".json"), os.path.join(tmp, name)
        with open(sp, "w") as f:
            json.dump(sc, f)
        t0 = time.time()
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "render", sp, "--shot", "GCam", "--width", "320",
                            "--height", "180", "--no-video", "--passes", "shader,depth", "--quality", json.dumps(quality),
                            "--out", out], capture_output=True, text=True, timeout=600, env={**os.environ, **env})
        if p.returncode:
            return None, 0, [], p.stderr.strip()[-200:]
        with open(os.path.join(out, "render.json")) as f:
            man = json.load(f)
        lum = [float(np.asarray(Image.open(f).convert("L")).mean()) for f in sorted(glob.glob(out + "/shader/*.png"))]
        return man["renderer"], time.time() - t0, lum, ""

    steady = lambda lum, n: len(lum) == n and min(lum) > 1 and min(lum) > 0.7 * sorted(lum)[n // 2]
    try:
        for webgpu in (False, True):
            kind = "webgpu" if webgpu else "webgl"
            mode, dt, lum, err = render(f"nogpu_{kind}", no_gpu, {"ssaa": 1, "smaa": True}, 3, webgpu)
            check(f"no GPU, {kind}: renders in software without the two-minute wait",
                  mode == "headless:swiftshader" and dt < 60 and steady(lum, 3), err or f"{mode} {dt:.1f}s")
        if pu.discrete_gpu_available():
            q = {"ssaa": 1, "smaa": True, "color": {"mode": "agx"}, "post": {"bloom": {"intensity": 0.2}}}
            mode, dt, lum, err = render("discrete", {"RT_VP_CHROME_GL": "discrete"}, q, 60)
            check("discrete GPU: no black or dark frame with SMAA + post", steady(lum, 60), err or f"{mode} min {min(lum or [0]):.1f}")
        for name, env in (("with GPU", {}), ("no GPU", no_gpu)):
            p = subprocess.run([sys.executable, "-c", EDITOR, os.path.join(PLUGIN, "rtvp.py")], capture_output=True, text=True,
                               timeout=120, env={**os.environ, **env})
            check(f"background editor, {name}: an edit works", "EDITOR ok" in p.stdout, p.stdout.strip()[-120:])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


main()
print("gpu_fallback_check:", "FAILED " + ", ".join(fails) if fails else "ok")
sys.exit(1 if fails else 0)
