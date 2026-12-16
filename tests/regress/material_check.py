#!/usr/bin/env python3
"""Material presets + asset listing (web/js/materials.js, 0.8.2), on a real studio page (headless Chrome) + MCP:

  rt_list_assets   built-in blockouts, the 12 material presets, environment presets, input/3d_assets files
  set_material     chrome on the sphere -> saved in the project; the shader pass changes, data passes byte-identical
  reload           rendering the saved project file (material applied on load) == the live render
  remove           preset none -> the shader pass is byte-identical to the original again

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/material_check.py
"""
import glob
import json
import os
import re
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


def http(method, url, body=None, timeout=300):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def main():
    import numpy as np
    from PIL import Image
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import headless as hl
    tmp = tempfile.mkdtemp(prefix="rtvp_mat_check_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input", "3d_assets"), exist_ok=True)
    open(os.path.join(data, "input", "3d_assets", "prop.glb"), "wb").write(b"glTF")
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for sh in scene.get("camera_shots") or []:
        sh["end"] = 2
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 2
    sphere = next(o["id"] for o in scene["objects"] if o.get("type") == "sphere")
    proj_dir = os.path.join(data, "user", "rtvp_projects")
    os.makedirs(proj_dir, exist_ok=True)
    proj = os.path.join(proj_dir, "matcheck.rtvp.json")
    json.dump({"schema": "rtvp-project/1", "name": "matcheck", "revision": 1, "scene": scene}, open(proj, "w"))
    L = lambda f: np.asarray(Image.open(f).convert("RGB"), dtype=np.int16)
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", proj, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    env = {k: v for k, v in os.environ.items() if k != "COMFYUI_URL"}
    env.update(RT_VP_STANDALONE_URL=S, RTVP_MCP_TARGET="studio")

    def mcp(name, **args):
        msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input=json.dumps(msg) + "\n",
                           capture_output=True, text=True, env=env, timeout=120)
        return json.loads(json.loads(p.stdout.splitlines()[0])["result"]["content"][0]["text"])

    def render(tag):
        r = http("POST", S + "/rt_3d_vp/standalone/render", {"shot": "GCam", "passes": ["shader", "color", "depth", "mask"], "width": 320, "video": False})
        return r.get("out_dir")

    def diff(a, b, p):
        fa, fb = sorted(glob.glob(f"{a}/{p}/*.png")), sorted(glob.glob(f"{b}/{p}/*.png"))
        return max(int(np.abs(L(x) - L(y)).max()) for x, y in zip(fa, fb)) if fa and len(fa) == len(fb) else -1
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1600,900", f"--user-data-dir={os.path.join(tmp, 'c')}", "--remote-debugging-port=0"]
                                      + hl._gl_flags("gpu") + [S + "/studio"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                      env=hl._gl_env("gpu")))
        for _ in range(60):
            if http("GET", S + "/rt_3d_vp/standalone/info")["editors_connected"]:
                break
            time.sleep(0.5)
        time.sleep(3)
        a = mcp("rt_list_assets")
        # every preset of web/js/materials.js (the list grows: 12 in 0.8.2, floors and more since 0.8.6)
        src = open(os.path.join(PLUGIN, "web", "js", "materials.js"), encoding="utf-8").read()
        body = src[src.index("export const MATERIAL_PRESETS = {"):]
        presets = re.findall(r"^  ([a-z_]+):", body[: body.index("\n};")], re.M)
        check(f"rt_list_assets: blockouts, the {len(presets)} material presets, environments, files",
              len(a.get("blockouts") or []) >= 10 and sorted(m.get("key") for m in a.get("materials") or []) == sorted(presets)
              and "dusk" in (a.get("environments") or [])
              and any(f["file"] == "3d_assets/prop.glb" for f in a.get("files") or []),
              f"{len(a.get('blockouts') or [])} blockouts, {len(a.get('materials') or [])} materials, files {[f['file'] for f in a.get('files') or []]}")
        base = render("base")
        r = mcp("rt_apply_stage_ops", ops=[{"action": "set_material", "ids": [sphere], "preset": "chrome"}])
        ap = (r.get("applied_ops") or [{}])[0]
        check("set_material chrome on the sphere", ap.get("count") == 1 and (ap.get("material") or {}).get("metalness") == 1.0, str(ap)[:160])
        time.sleep(2)
        chrome = render("chrome")
        d = {p: diff(base, chrome, p) for p in ("shader", "color", "depth", "mask")}
        check("shader changes, data passes byte-identical", d["shader"] > 0 and d["color"] == d["depth"] == d["mask"] == 0, str(d))
        saved = None
        for _ in range(20):
            saved = http("GET", S + "/rt_3d_vp/standalone/project")["scene"]
            if any(o.get("material") for o in saved.get("objects") or []):
                break
            time.sleep(0.5)
        so = next((o for o in saved.get("objects") or [] if o.get("id") == sphere), {})
        check("material saved with the object", (so.get("material") or {}).get("preset") == "chrome")
        http("POST", S + "/rt_3d_vp/standalone/project/save", {})
        cli = os.path.join(tmp, "cli")
        subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", proj, "--shot", "GCam",
                        "--width", "320", "--passes", "shader", "--no-video", "--out", cli], capture_output=True, text=True, timeout=600)
        check("rendering the saved project applies the material (== live render)", diff(chrome, cli, "shader") == 0, str(diff(chrome, cli, "shader")))
        mcp("rt_apply_stage_ops", ops=[{"action": "set_material", "match": sphere, "preset": "none"}])
        time.sleep(2)
        back = render("back")
        check("preset none restores the original material exactly", diff(base, back, "shader") == 0, str(diff(base, back, "shader")))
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
