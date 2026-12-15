#!/usr/bin/env python3
"""Render settings (web/js/render_settings.js) and per-camera quality in 🎬Shots out.

  presets        the JS one-click presets produce exactly rt_vp/render_request.py QUALITY_PRESETS (needs `node`)
  roundtrip      quality object -> settings -> preset name for every preset
  lut            0.8.5 film / look LUTs: the setting reaches the quality object; a LUT changes the beauty pass, 'none'
                 does not; a Log LUT on top of a tone map replaces it
  pass-agnostic  the beauty pass does not depend on which data passes are requested (film and neutral EV0,
                 shader vs shader+depth; was broken: linearized the depth override materials)
  shots out      with --comfy: one Shots out with two camera groups (film / path tracing ACES +0.5 EV) queued on a real
                 ComfyUI; each group's frames equal `rtvp.py render` with the same settings, pixel for pixel

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/quality_settings_check.py [--comfy http://127.0.0.1:8191]

The ComfyUI must load this plugin and share this data folder's input/ (an isolated one:
`main.py --port 8191 --cpu --disable-all-custom-nodes --whitelist-custom-nodes RT_3D_VP_Studio`).
"""
import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--comfy", help="ComfyUI URL for the Shots out check (skipped without it)")
    a = ap.parse_args()
    import numpy as np
    from PIL import Image
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp.render_request import QUALITY_PRESETS

    tmp = tempfile.mkdtemp(prefix="rtvp_qs_check_")
    try:
        # ---------------------------------------------------------------- JS settings <-> Python presets
        node = shutil.which("node")
        if node:
            js = os.path.join(tmp, "rs.mjs")
            shutil.copy(os.path.join(PLUGIN, "web", "js", "render_settings.js"), js)
            shutil.copy(os.path.join(PLUGIN, "web", "js", "film_luts.js"), os.path.join(tmp, "film_luts.js"))
            with open(os.path.join(tmp, "package.json"), "w") as f:
                f.write('{"type": "module"}')
            probe = os.path.join(tmp, "probe.mjs")
            with open(probe, "w") as f:
                f.write("import * as R from './rs.mjs';\n"
                        "const out = {};\n"
                        "for (const k of R.PRESET_KEYS) out[k] = { q: R.settingsToQuality(R.PRESETS[k]), back: R.matchPreset(R.qualityToSettings(process.argv[2] ? JSON.parse(process.argv[2])[k] : null)), byName: R.matchPreset(R.qualityToSettings(k)) };\n"
                        "out._draft_agx = R.settingsToQuality({ ...R.PRESETS.draft, color: 'agx' });\n"
                        "out._pt_none = R.normalizeSettings({ method: 'pathtrace', color: 'none' }).color;\n"
                        "out._lut = R.settingsToQuality({ ...R.PRESETS.draft, lut: 'Kodak 2383' });\n"
                        "out._lut_preset = R.matchPreset({ ...R.PRESETS.film, lut: 'kodak2383' });\n"
                        "out._lut_back = R.qualityToSettings({ ssaa: 1, lut: 'portra400' }).lut;\n"
                        "console.log(JSON.stringify(out));\n")
            r = subprocess.run([node, probe, json.dumps(QUALITY_PRESETS)], capture_output=True, text=True, cwd=tmp, timeout=60)
            out = json.loads(r.stdout or "{}")
            canon = lambda o: json.dumps(o, sort_keys=True)
            bad = [k for k in QUALITY_PRESETS if canon((out.get(k) or {}).get("q")) != canon(QUALITY_PRESETS[k])]
            check("presets: JS settings == Python QUALITY_PRESETS", out and not bad, ", ".join(bad) or r.stderr.strip()[:120])
            bad = [k for k in QUALITY_PRESETS if (out.get(k) or {}).get("back") != k or (out.get(k) or {}).get("byName") != k]
            check("roundtrip: quality / preset name -> settings -> same preset", out and not bad, ", ".join(bad))
            check("no hidden extras: draft + AgX stays 1x, path tracing never 'none'",
                  (out.get("_draft_agx") or {}).get("ssaa") == 1 and out.get("_pt_none") == "agx")
            check("lut: setting -> quality.lut (names normalised), a LUT makes the preset 'custom', quality -> setting",
                  out.get("_lut") == {"ssaa": 1, "highlight_rolloff": True, "lut": "kodak2383"} and out.get("_lut_preset") == "custom"
                  and out.get("_lut_back") == "portra400", json.dumps([out.get("_lut"), out.get("_lut_preset"), out.get("_lut_back")]))
        else:
            check("presets (skipped: node not installed)", True)

        # ---------------------------------------------------------------- beauty pass independent of the data passes
        scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
        for sh in scene.get("camera_shots") or []:
            sh["end"] = 3
        for k in ("end", "end_frame", "total_frames"):
            scene["meta"][k] = 3
        sp = os.path.join(tmp, "g5_3f.json")
        json.dump(scene, open(sp, "w"))
        data = os.path.join(tmp, "data")
        os.makedirs(os.path.join(data, "input"), exist_ok=True)
        env = {**os.environ, "RT_VP_CHROME_GL": "discrete"} if os.path.isfile("/usr/share/glvnd/egl_vendor.d/10_nvidia.json") else None

        def render(name, quality, passes, width=None):
            out = os.path.join(tmp, name)
            cmd = [sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", sp, "--shot", "GCam",
                   "--no-video", "--passes", passes, "--quality", quality, "--out", out] + (["--width", str(width)] if width else [])
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=900, env=env)
            return out, p

        L = lambda f: np.asarray(Image.open(f).convert("RGB"), dtype=np.int16)
        frames = lambda d, pat="shader/*.png": sorted(glob.glob(os.path.join(d, pat)))

        def maxdiff(fa, fb):
            return [int(np.abs(L(x) - L(y)).max()) for x, y in zip(fa, fb)] if len(fa) == len(fb) and fa else None

        # ---------------------------------------------------------------- 0.8.5 LUTs
        base_q = json.dumps({"ssaa": 1, "highlight_rolloff": True})
        b0, _ = render("lut_base", base_q, "shader", 320)
        bn, _ = render("lut_none", json.dumps({"ssaa": 1, "highlight_rolloff": True, "lut": "none"}), "shader", 320)
        bl, p_l = render("lut_2383", json.dumps({"ssaa": 1, "highlight_rolloff": True, "lut": "kodak2383"}), "shader", 320)
        bw, _ = render("lut_bw", json.dumps({"ssaa": 1, "highlight_rolloff": True, "lut": "black_white"}), "shader", 320)
        d_none, d_lut = maxdiff(frames(b0), frames(bn)), maxdiff(frames(b0), frames(bl))
        check("lut 'none' == no LUT; Kodak 2383 changes the beauty pass", d_none is not None and max(d_none) == 0 and d_lut and max(d_lut) > 8,
              f"{d_none} {d_lut} {p_l.stderr[-200:] if not d_lut else ''}")
        bwf = frames(bw)
        if bwf:
            im = L(bwf[0])
            check("lut Black & White: grey pixels", int(np.abs(im[..., 0] - im[..., 1]).max()) <= 2 and int(np.abs(im[..., 1] - im[..., 2]).max()) <= 2)
        else:
            check("lut Black & White: grey pixels", False, "no frames")
        agx, _ = render("lut_agx", json.dumps({"ssaa": 1, "color": {"mode": "agx", "exposure": 0}}), "shader", 320)
        logl, _ = render("lut_agx_500t", json.dumps({"ssaa": 1, "color": {"mode": "agx", "exposure": 0}, "lut": "Kodak Vision3 500T"}), "shader", 320)
        d = maxdiff(frames(agx), frames(logl))
        check("Log LUT (Vision3 500T) replaces the AgX tone map", d and max(d) > 8, str(d))

        for tag, q in (("film", "film"), ("neutral EV0", json.dumps({"ssaa": 2, "color": {"mode": "neutral", "exposure": 0}}))):
            s1, _ = render(f"pa_{len(RESULTS)}_s", q, "shader", 320)
            s2, _ = render(f"pa_{len(RESULTS)}_sd", q, "shader,depth", 320)
            d = maxdiff(frames(s1), frames(s2))
            check(f"pass-agnostic: {tag} shader == shader+depth", d is not None and max(d) == 0, str(d))

        # ---------------------------------------------------------------- Shots out: one quality per camera group
        if not a.comfy:
            check("shots out (skipped: pass --comfy)", True)
        else:
            from rt3dvp.rt_vp import comfy_export as cx
            api, _ = cx.build_project_api(scene, "GCam", passes=("shader",), prefix="rtvp_qs_check")
            cfg = json.loads(api["shots"]["inputs"]["shots_config_json"])
            g0 = cfg["groups"][0]
            pt_q = {"pathtrace": {"samples": 64, "bounces": 6, "denoise": True}, "color": {"mode": "aces", "exposure": 0.5}}

            def grp(i, quality):
                g = dict(g0)
                g.update(frameRowId=f"shots_grp_{i}_frame", passRowIds=[f"shots_grp_{i}_pass_0"], output=(i == 0),
                         frame_linked=False, pass_linked=[True], quality=quality)
                return g
            cfg["groups"] = [grp(0, "film"), grp(1, pt_q)]
            api["shots"]["inputs"]["shots_config_json"] = json.dumps(cfg)
            api.pop("save_shader")
            run = f"rtvp_qs_check/{int(time.time())}"
            # outputs: 0 shot_prompt, 1 camera_data, 2 frame g0, 3 image g0, 4 frame g1, 5 image g1
            api["save_a"] = {"class_type": "SaveImage", "inputs": {"images": ["shots", 3], "filename_prefix": f"{run}/film"}}
            api["save_b"] = {"class_type": "SaveImage", "inputs": {"images": ["shots", 5], "filename_prefix": f"{run}/pt"}}
            url = a.comfy.rstrip("/")
            req = urllib.request.Request(url + "/prompt", json.dumps({"prompt": api}).encode(), {"Content-Type": "application/json"})
            pid = json.loads(urllib.request.urlopen(req, timeout=30).read())["prompt_id"]
            hist = None
            for _ in range(450):
                h = json.loads(urllib.request.urlopen(f"{url}/history/{pid}", timeout=30).read())
                if pid in h and h[pid].get("status", {}).get("completed") is not None:
                    hist = h[pid]
                    break
                time.sleep(2)
            ok = bool(hist) and hist["status"].get("status_str") == "success"
            check("shots out: two camera groups with different quality queued", ok, (hist or {}).get("status", {}).get("status_str", "timeout"))
            if ok:
                outdir = {}
                for nid, o in hist["outputs"].items():
                    ims = o.get("images") or []
                    outdir[nid] = [im["filename"] for im in ims]
                # fetch the saved frames through /view (the ComfyUI may write to another output folder)
                def fetch(nid, tag):
                    fs = []
                    for fn in outdir.get(nid, []):
                        p = os.path.join(tmp, f"so_{tag}_{fn}")
                        q = urllib.parse.urlencode({"filename": fn, "subfolder": run, "type": "output"})
                        with urllib.request.urlopen(f"{url}/view?{q}", timeout=60) as r, open(p, "wb") as f:
                            f.write(r.read())
                        fs.append(p)
                    return sorted(fs)
                so_film, so_pt = fetch("save_a", "film"), fetch("save_b", "pt")
                ref_film, _ = render("ref_film", "film", "shader")
                ref_pt, _ = render("ref_pt", json.dumps(pt_q), "shader")
                d1 = maxdiff(so_film, frames(ref_film))
                d2 = maxdiff(so_pt, frames(ref_pt))
                check("shots out: film group == rtvp.py render --quality film", d1 is not None and max(d1) == 0, str(d1))
                check("shots out: path-traced group == rtvp.py render (same settings)", d2 is not None and max(d2) == 0, str(d2))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
