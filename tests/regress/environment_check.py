#!/usr/bin/env python3
"""Scene environment (web/js/environment.js, 0.8.2): background / sky / environment light / fog.

  render   golden g5 with a dusk sky vs without: the shader pass changes (sky at the top of the frame), the data passes
           (color / depth / normal / mask) stay byte-identical; path tracing uses the sky; no environment = unchanged
           (the regression suite covers that bit for bit)
  live     studio page + MCP: set_environment preset dusk -> saved in the project's scene; preset studio -> removed

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/environment_check.py
"""
import glob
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
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def get(url, timeout=10):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read())


def main():
    import numpy as np
    from PIL import Image
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import headless as hl
    tmp = tempfile.mkdtemp(prefix="rtvp_env_check_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for sh in scene.get("camera_shots") or []:
        sh["end"] = 3
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 3
    paths = {}
    for name, env in (("none", None), ("dusk", {"background": "sky", "sky": {"preset": "dusk", "sun_from_light": False},
                                                "lighting": 1.0, "fog": {"mode": "exp2", "color": "auto", "density": 0.004}})):
        s = json.loads(json.dumps(scene))
        if env:
            s["environment"] = env
        paths[name] = os.path.join(tmp, f"env_{name}.json")
        json.dump(s, open(paths[name], "w"))
    L = lambda f: np.asarray(Image.open(f).convert("RGB"), dtype=np.int16)
    procs = []
    try:
        outs = {}
        for name, p in paths.items():
            outs[name] = os.path.join(tmp, "r_" + name)
            r = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", p, "--shot", "GCam",
                                "--width", "320", "--no-video", "--out", outs[name]], capture_output=True, text=True, timeout=600)
            check(f"render ({name})", r.returncode == 0)
        diffs = {}
        for pss in ("shader", "color", "depth", "normal", "mask"):
            a, b = sorted(glob.glob(f"{outs['none']}/{pss}/*.png")), sorted(glob.glob(f"{outs['dusk']}/{pss}/*.png"))
            diffs[pss] = max(int(np.abs(L(x) - L(y)).max()) for x, y in zip(a, b)) if a and len(a) == len(b) else -1
        check("data passes identical with and without the sky", all(diffs[p] == 0 for p in ("color", "depth", "normal", "mask")), str(diffs))
        top_none = L(sorted(glob.glob(f"{outs['none']}/shader/*.png"))[0])[:12].mean()
        top_dusk = L(sorted(glob.glob(f"{outs['dusk']}/shader/*.png"))[0])[:12].mean()
        check("shader pass shows the sky (bright top rows)", diffs["shader"] > 0 and top_dusk > top_none + 40, f"{top_none:.0f} -> {top_dusk:.0f}")
        out_pt = os.path.join(tmp, "r_pt")
        r = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", paths["dusk"], "--shot", "GCam",
                            "--width", "320", "--no-video", "--passes", "shader", "--quality",
                            json.dumps({"pathtrace": {"samples": 16}, "color": {"mode": "agx", "exposure": 0}}), "--out", out_pt],
                           capture_output=True, text=True, timeout=900)
        top_pt = L(sorted(glob.glob(f"{out_pt}/shader/*.png"))[0])[:12].mean() if r.returncode == 0 else 0
        check("path tracing renders the sky as background", r.returncode == 0 and top_pt > top_none + 40, f"top {top_pt:.0f}")

        # live: agent op on the studio
        s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
        S = f"http://127.0.0.1:{port}"
        procs.append(subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", paths["none"],
                                       "--port", str(port)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        for _ in range(60):
            try:
                get(S + "/rt_3d_vp/standalone/info", 2)
                break
            except Exception:
                time.sleep(0.5)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1600,900", f"--user-data-dir={os.path.join(tmp, 'c')}", "--remote-debugging-port=0"]
                                      + hl._gl_flags("gpu") + [S + "/studio"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                      env=hl._gl_env("gpu")))
        for _ in range(60):
            if get(S + "/rt_3d_vp/standalone/info")["editors_connected"]:
                break
            time.sleep(0.5)
        time.sleep(3)
        env = {k: v for k, v in os.environ.items() if k not in ("COMFYUI_URL",)}
        env["RT_VP_STANDALONE_URL"] = S
        env["RTVP_MCP_TARGET"] = "studio"

        def mcp(ops):
            msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "rt_apply_stage_ops", "arguments": {"ops": ops}}}
            p = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input=json.dumps(msg) + "\n",
                               capture_output=True, text=True, env=env, timeout=120)
            return json.loads(json.loads(p.stdout.splitlines()[0])["result"]["content"][0]["text"])
        r1 = mcp([{"action": "set_environment", "preset": "dusk"}])
        ap = (r1.get("applied_ops") or [{}])[0]
        check("set_environment preset dusk applied", ap.get("preset") == "dusk" and (ap.get("environment") or {}).get("background") == "sky", str(ap)[:160])
        sc = None
        for _ in range(20):
            sc = get(S + "/rt_3d_vp/standalone/project").get("scene") or {}
            if sc.get("environment"):
                break
            time.sleep(0.5)
        check("environment saved in the project's scene", (sc.get("environment") or {}).get("sky", {}).get("preset") == "dusk")
        r2 = mcp([{"action": "set_environment", "fog": {"mode": "none"}}])
        ap2 = (r2.get("applied_ops") or [{}])[0]
        check("partial update keeps the sky, changes the fog", (ap2.get("environment") or {}).get("fog", {}).get("mode") == "none"
              and ap2.get("environment", {}).get("background") == "sky" and ap2.get("preset") == "custom", str(ap2)[:160])
        mcp([{"action": "set_environment", "preset": "studio"}])
        for _ in range(20):
            sc = get(S + "/rt_3d_vp/standalone/project").get("scene") or {}
            if "environment" not in sc:
                break
            time.sleep(0.5)
        check("preset studio removes the environment (legacy look)", "environment" not in sc)
    finally:
        for p in procs:
            p.terminate()
            try:
                p.wait(10)
            except Exception:
                p.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
