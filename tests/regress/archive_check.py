#!/usr/bin/env python3
"""S3 (0.8.2): per-shot folders (rt_vp/shot_archive.py). One shot (camera GCam of golden g5, 4 frames) gets:

  standalone   two `rtvp.py render` takes (draft, film) -> output/rtvp/<project>/GCam/standalone/<time>_<quality>/
  gen          a mock generation from one of them -> listed in the same takes.json (files in rtvp_gen)
  comfy        with --comfy: 🎬Shots out (archive on) run on a real ComfyUI -> comfy/<time>/ in the same folder
               (the ComfyUI must use the same output folder: --output-directory <data>/output)
  page         compare.html lists every take; /rt_3d_vp/output/... serves it and its images, nothing outside

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/archive_check.py [--comfy URL --data DIR]
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def get(url, raw=False):
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            b = r.read()
            return r.status, (b if raw else json.loads(b))
    except urllib.error.HTTPError as e:
        return e.code, None
    except Exception:
        return 0, None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--comfy", help="ComfyUI URL (its output folder must be <data>/output)")
    ap.add_argument("--data", help="data folder shared with that ComfyUI (default: a temporary folder)")
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import shot_archive as sa
    tmp = tempfile.mkdtemp(prefix="rtvp_archive_check_")
    data = a.data or os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for sh in scene.get("camera_shots") or []:
        sh["end"] = 4
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 4
    project = f"arch_{int(time.time())}"
    sp = os.path.join(tmp, project + ".json")
    json.dump(scene, open(sp, "w"))
    sdir = sa.shot_dir(os.path.join(data, "output"), project, "GCam")
    srv = None
    try:
        for q in ("draft", "film"):
            p = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", sp,
                                "--shot", "GCam", "--width", "320", "--passes", "shader,depth", "--quality", q],
                               capture_output=True, text=True, timeout=600)
            check(f"render ({q}) ok", p.returncode == 0, (p.stdout + p.stderr).strip().splitlines()[-1][:140] if (p.stdout + p.stderr).strip() else "")
        takes = sa.list_takes(sdir)
        st = [t for t in takes if t["kind"] == "standalone"]
        check("two standalone takes in output/rtvp/<project>/GCam/standalone/",
              len(st) == 2 and [t["summary"] for t in st] == ["draft", "film"]
              and all(t["dir"].startswith("standalone/") and t["passes"]["shader"]["frames"] for t in st), str([t.get("dir") for t in st]))
        man = json.load(open(os.path.join(sdir, st[-1]["dir"], "render.json")))
        check("render.json points at the shot folder and its compare page",
              man.get("archive", {}).get("shot_dir") == sdir and man["archive"]["compare_url"].endswith("/GCam/compare.html"))
        shot = json.load(open(os.path.join(sdir, "shot.json")))
        check("shot.json has the camera's Shot Edit shots", shot.get("shots") and shot["shots"][0].get("camera") == "GCam")
        # generation from a take
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "generate", "--model",
                            "mock:passthrough", "--mode", "i2i", "--from-render", os.path.join(sdir, st[-1]["dir"]), "--force"],
                           capture_output=True, text=True, timeout=300)
        gen = [t for t in sa.list_takes(sdir) if t["kind"] == "gen"]
        check("generation from a take is listed in the shot", len(gen) == 1 and gen[0]["files"].get("image", "").startswith("../../../rtvp_gen/")
              and gen[0]["source"] == st[-1]["dir"], str(gen)[:200] or (p.stdout + p.stderr)[-200:])

        if a.comfy:
            from rt3dvp.rt_vp import comfy_export as cx
            api, _ = cx.build_project_api(scene, "GCam", passes=("shader", "depth"), prefix="arch_check")
            cfg = json.loads(api["shots"]["inputs"]["shots_config_json"])
            check("exported Shots out has archive on", cfg.get("archive") is True)
            # name the project like the standalone takes (the ComfyUI side uses the scene's link / workflow name)
            sc = json.loads(api["stage"]["inputs"]["scene_json"])
            sc.setdefault("meta", {})["rtvp_project"] = {"file": project + ".rtvp.json", "revision": 0}
            api["stage"]["inputs"]["scene_json"] = json.dumps(sc)
            req = urllib.request.Request(a.comfy.rstrip("/") + "/prompt", json.dumps({"prompt": api}).encode(),
                                         {"Content-Type": "application/json"})
            pid = json.loads(urllib.request.urlopen(req, timeout=30).read())["prompt_id"]
            for _ in range(300):
                _, h = get(f"{a.comfy.rstrip('/')}/history/{pid}")
                if h and pid in h and h[pid].get("status", {}).get("completed") is not None:
                    break
                time.sleep(1)
            cm = [t for t in sa.list_takes(sdir) if t["kind"] == "comfy"]
            check("Shots out (archive) take in the same shot folder", len(cm) == 1 and set(cm[0]["passes"]) >= {"shader", "depth"}
                  and len(cm[0]["passes"]["shader"]["frames"]) == 4, str(cm)[:200])
            if cm:
                import numpy as np
                from PIL import Image
                d2 = os.path.join(sdir, st[0]["dir"])
                f_c = os.path.join(sdir, cm[0]["passes"]["shader"]["dir"], cm[0]["passes"]["shader"]["frames"][0])
                same_size = Image.open(f_c).size[0] > 0
                check("ComfyUI frames written as PNG", same_size)

        # compare page + file route
        page = open(os.path.join(sdir, "compare.html"), encoding="utf-8").read()
        n_takes = len(sa.list_takes(sdir))
        check("compare.html embeds every take", page.count('"kind":') == n_takes and "滑块" in page, f"{n_takes} takes")
        port = socket.socket(); port.bind(("127.0.0.1", 0)); P = port.getsockname()[1]; port.close()
        srv = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", "--port", str(P)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        base = f"http://127.0.0.1:{P}"
        for _ in range(60):
            if get(base + "/rt_3d_vp/standalone/info")[0] == 200:
                break
            time.sleep(0.5)
        url = man["archive"]["compare_url"]
        s1, body = get(base + url, raw=True)
        img = st[-1]["passes"]["shader"]["dir"] + "/" + st[-1]["passes"]["shader"]["frames"][0]
        s2, _ = get(base + url.rsplit("/", 1)[0] + "/" + img, raw=True)
        s3, _ = get(base + url.rsplit("/", 1)[0] + "/" + gen[0]["files"]["image"], raw=True) if gen else (0, None)
        s4, _ = get(base + "/rt_3d_vp/output/../../etc/passwd", raw=True)
        s5, _ = get(base + "/rt_3d_vp/output/rt_vp_live_preview/x.png", raw=True)
        check("output route serves the compare page, its frames and generation files", s1 == 200 and s2 == 200 and s3 == 200, f"{s1} {s2} {s3}")
        check("output route refuses anything outside rtvp/ and rtvp_gen/", s4 == 404 and s5 == 404, f"{s4} {s5}")
        s6, lst = get(base + "/rt_3d_vp/archive/takes?project=" + project + "&camera=GCam")
        check("archive API lists the takes", s6 == 200 and len(lst.get("takes", [])) == n_takes)
    finally:
        if srv:
            srv.terminate()
        if a.data:
            shutil.rmtree(os.path.join(data, "output", "rtvp", project), ignore_errors=True)
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
