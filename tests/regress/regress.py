#!/usr/bin/env python3
"""RT 3D VP Studio — M0 regression baseline CLI.

    extract  : copy a 3D Stage scene out of a saved ComfyUI workflow into tests/regress/golden/<name>/
    capture  : render every golden scene (all passes + probe) in headless Chrome -> captures/<label>/
    compare  : diff two captures (pixels + probe) and print a pass/fail report

Run with the ComfyUI venv python from the ComfyUI root, e.g.
    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/regress.py capture --label baseline
"""
import argparse
import hashlib
import io
import json
import math
import os
import sys
import time
import uuid

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import harness  # noqa: E402

GOLDEN_DIR = os.path.join(HERE, "golden")
CAPTURE_DIR = os.path.join(HERE, "captures")
ALL_PASSES = ["shader", "color", "depth", "normal", "mask", "pose"]
THUMB_W = 64


# ============================================================================ extract
def _plugin_pkg():
    """The shipped plugin package (rt_vp.render_request etc.), imported without ComfyUI."""
    sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..", "..")))
    import rtvp
    if "rt3dvp" not in sys.modules:
        rtvp._load_plugin_package()
    import rt3dvp
    return rt3dvp


def cmd_extract(a):
    pkg = _plugin_pkg()
    from rt3dvp.rt_vp import render_request as rr
    wf_path = os.path.abspath(a.workflow)
    scene, src = rr.load_scene(wf_path, a.node)
    stage = rr.prepare_stage_output(scene)  # what ComfyUI hands to Shots out
    passes = a.passes.split(",") if a.passes else ALL_PASSES
    request = rr.build_render_request(stage, a.shot, passes, a.width or min(int((scene.get("meta") or {}).get("width") or 640), 640),
                                      a.height, frame=a.frame)
    request.pop("request_id", None)
    out = os.path.join(GOLDEN_DIR, a.name)
    os.makedirs(out, exist_ok=True)
    _dump(os.path.join(out, "scene.json"), scene)
    _dump(os.path.join(out, "stage.json"), stage)
    _dump(os.path.join(out, "request.json"), request)
    shot = request["groups"][0]["camera"]
    _dump(os.path.join(out, "source.json"), {
        "workflow": os.path.basename(wf_path),
        "workflow_sha256": _sha(open(wf_path, "rb").read()),
        "node_id": a.node, "shot": shot, "available_shots": [s["camera"] for s in rr.list_shots(stage)],
        "plugin_version": scene.get("plugin_version"), "note": a.note or "",
        "extracted_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "rendered_scene": "stage.json (RT3DStageNode.build_stage output, as ComfyUI renders it)",
    })
    print(f"golden '{a.name}': shot={shot} {request['width']}x{request['height']} passes={request['groups'][0]['passes']} "
          f"objects={len(stage.get('objects') or [])}/{len(scene.get('objects') or [])} -> {out}")


# ============================================================================ capture
def cmd_capture(a):
    names = a.only.split(",") if a.only else sorted(d for d in os.listdir(GOLDEN_DIR) if os.path.isdir(os.path.join(GOLDEN_DIR, d)))
    root = os.path.join(CAPTURE_DIR, a.label)
    if os.path.exists(root) and not a.overwrite:
        sys.exit(f"{root} exists (use --overwrite)")
    if a.three:
        os.environ["RT_VP_THREE"] = a.three  # standalone path: rt_vp/headless.py adds ?three= to the page URL
    if a.via == "standalone":
        # M1: the product path — rt_vp/standalone.py + shared rt_vp/server_core.py routes
        _plugin_pkg()
        from rt3dvp.rt_vp import standalone as sa
        srv = sa.StandaloneServer(sa.StandaloneHost()).start()
    else:
        srv = harness.HarnessServer().start()
    failures = 0
    try:
        for name in names:
            g = os.path.join(GOLDEN_DIR, name)
            scene_file = "stage.json" if os.path.isfile(os.path.join(g, "stage.json")) else "scene.json"
            scene = json.load(open(os.path.join(g, scene_file), encoding="utf-8"))
            req = json.load(open(os.path.join(g, "request.json"), encoding="utf-8"))
            req["request_id"] = f"m0_{name}_{uuid.uuid4().hex[:8]}"
            print(f"[{name}] rendering via {a.via} ...", flush=True)
            if a.via == "standalone":
                t0 = time.time()
                try:
                    res = sa.render_shot(srv, scene, req, timeout=a.timeout, log=lambda *_: None)
                except RuntimeError as e:
                    res = {"status": "error", "error": str(e)}
                info = {"gl_mode": "auto", "seconds": round(time.time() - t0, 2), "via": "standalone", "misses": [],
                        "three": res.get("three") if isinstance(res, dict) else None}
            else:
                res, info = harness.render(srv, req, scene, gl_mode=a.gl, timeout=a.timeout, three=a.three)
            ok = isinstance(res, dict) and res.get("status") == "ok"
            out = os.path.join(root, name)
            os.makedirs(out, exist_ok=True)
            summary = _save_result(out, req, res, keep_every=a.keep_every) if ok else None
            _dump(os.path.join(out, "run.json"), {
                "status": (res or {}).get("status") if isinstance(res, dict) else "timeout",
                "error": (res or {}).get("error") if isinstance(res, dict) else None,
                "renderer": (res or {}).get("renderer") if isinstance(res, dict) else None,
                **info,
            })
            if ok:
                n = sum(len(s["frames"]) for s in summary)
                print(f"[{name}] ok  {len(summary)} sequences / {n} images in {info['seconds']}s  three={info.get('three')}"
                      + (f"  (unserved: {', '.join(info['misses'])})" if info["misses"] else ""))
            else:
                failures += 1
                print(f"[{name}] FAILED: {(res or {}).get('error') if isinstance(res, dict) else 'timeout'}")
    finally:
        srv.stop()
    sys.exit(1 if failures else 0)


def _seq_pass_names(req):
    names = []
    for g in req["groups"]:
        ps = g.get("passes") or ["shader"]
        names.append(ps[0])  # the group's single "frame" row shows its first pass
        names.extend(ps)
    return names


def _save_result(out, req, res, keep_every):
    pass_names = _seq_pass_names(req)
    _dump(os.path.join(out, "probe.json"), res.get("probe"))
    _dump(os.path.join(out, "encodings.json"), res.get("encodings"))
    keep_dir = os.path.join(out, "keep")
    os.makedirs(keep_dir, exist_ok=True)
    # --overwrite: drop frames kept by an earlier capture of this scene (a shorter shot would leave strays)
    for f in os.listdir(keep_dir):
        if f.endswith(".png"):
            os.remove(os.path.join(keep_dir, f))
    summary, thumbs = [], {}
    for si, seq in enumerate(res.get("outputs") or []):
        pname = pass_names[si] if si < len(pass_names) else f"seq{si}"
        kind = "frame" if (si == 0 or (si < len(pass_names) and _is_frame_row(req, si))) else "pass"
        entry = {"index": si, "pass": pname, "kind": kind, "frames": []}
        tl = []
        items = seq if isinstance(seq, list) else []
        for fi, item in enumerate(items):
            raw = _item_bytes(item)
            if raw is None:
                entry["frames"].append({"skip": True, "value": item if isinstance(item, str) and len(item) < 64 else None})
                continue
            arr = np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"))
            keep = fi == 0 or fi == len(items) - 1 or (keep_every > 0 and fi % keep_every == 0)
            if keep:
                with open(os.path.join(keep_dir, f"s{si:02d}_{pname}_{fi:04d}.png"), "wb") as f:
                    f.write(raw)
            entry["frames"].append({
                "pixels_sha256": _sha(arr.tobytes()),
                "shape": list(arr.shape), "mean": round(float(arr.mean()), 4), "kept": keep,
            })
            tl.append(_thumb(arr))
        if tl:
            thumbs[f"s{si:02d}"] = np.stack(tl)
        summary.append(entry)
    np.savez_compressed(os.path.join(out, "thumbs.npz"), **thumbs)
    _dump(os.path.join(out, "frames.json"), summary)
    return summary


def _is_frame_row(req, si):
    cur = 0
    for g in req["groups"]:
        if si == cur:
            return True
        cur += 1 + len(g.get("passes") or ["shader"])
    return False


def _item_bytes(item):
    if isinstance(item, (bytes, bytearray)):
        return bytes(item)
    if isinstance(item, str) and item.startswith("data:") and "," in item:
        import base64
        return base64.b64decode(item.split(",", 1)[1])
    return None


def _thumb(arr):
    h, w = arr.shape[:2]
    th = max(1, int(round(THUMB_W * h / float(w))))
    return np.asarray(Image.fromarray(arr).resize((THUMB_W, th), Image.Resampling.BOX), dtype=np.uint8)


# ============================================================================ compare
def cmd_compare(a):
    ra, rb = os.path.join(CAPTURE_DIR, a.a), os.path.join(CAPTURE_DIR, a.b)
    names = sorted(set(os.listdir(ra)) | set(os.listdir(rb)))
    report, all_ok = {}, True
    for name in names:
        r = _compare_scene(os.path.join(ra, name), os.path.join(rb, name), a)
        report[name] = r
        all_ok &= r["ok"]
        flag = "PASS" if r["ok"] else "FAIL"
        print(f"[{flag}] {name}: {r['headline']}")
        for p in r.get("problems", [])[:12]:
            print(f"        - {p}")
    out = os.path.join(CAPTURE_DIR, f"compare_{a.a}__{a.b}.json")
    _dump(out, report)
    print(f"\n{'ALL PASS' if all_ok else 'REGRESSION'}  (report: {out})")
    sys.exit(0 if all_ok else 1)


def _compare_scene(da, db, a):
    probs = []
    for d in (da, db):
        if not os.path.isdir(d):
            return {"ok": False, "headline": f"missing capture {d}", "problems": []}
    runa, runb = _load(da, "run.json"), _load(db, "run.json")
    if runa.get("status") != "ok" or runb.get("status") != "ok":
        return {"ok": False, "headline": f"render status {runa.get('status')} vs {runb.get('status')}", "problems": []}
    fa, fb = _load(da, "frames.json"), _load(db, "frames.json")
    if [(s["pass"], len(s["frames"])) for s in fa] != [(s["pass"], len(s["frames"])) for s in fb]:
        return {"ok": False, "headline": "sequence layout differs",
                "problems": [f"A={[(s['pass'], len(s['frames'])) for s in fa]}", f"B={[(s['pass'], len(s['frames'])) for s in fb]}"]}
    ta, tb = np.load(os.path.join(da, "thumbs.npz")), np.load(os.path.join(db, "thumbs.npz"))
    stats = {"images": 0, "identical": 0, "worst_thumb_mad": 0.0, "worst_psnr": math.inf}
    pra, prb = _load(da, "probe.json") or {}, _load(db, "probe.json") or {}
    cma = {k: (v or {}).get("colorPassHex") for k, v in (pra.get("color_map") or {}).items()}
    cmb = {k: (v or {}).get("colorPassHex") for k, v in (prb.get("color_map") or {}).items()}
    cm_diff = sorted(k for k in set(cma) | set(cmb) if cma.get(k) != cmb.get(k))
    warnings, color_suppressed = [], 0
    if cm_diff:
        # Colour-pass colours are deterministic since the colour fix (canonical allocation order); a changed
        # color_map is a regression unless the caller explicitly accepts it (e.g. comparing against a pre-fix capture).
        msg = f"color_map differs for {len(cm_diff)} objects (e.g. {cm_diff[:3]})"
        if a.allow_color_drift:
            warnings.append(msg)
        else:
            probs.append(msg)
    for sa, sb in zip(fa, fb):
        key = f"s{sa['index']:02d}"
        exact_pass = sa["pass"] in ("color", "mask", "pose")
        suppress = sa["pass"] == "color" and cm_diff and a.allow_color_drift
        for fi, (xa, xb) in enumerate(zip(sa["frames"], sb["frames"])):
            if xa.get("skip") or xb.get("skip"):
                if xa.get("skip") != xb.get("skip"):
                    probs.append(f"{key}/{sa['pass']} f{fi}: skip mismatch")
                continue
            stats["images"] += 1
            if xa["pixels_sha256"] == xb["pixels_sha256"]:
                stats["identical"] += 1
                continue
            if suppress:
                color_suppressed += 1
                continue
            j = sum(1 for x in sa["frames"][:fi] if not x.get("skip"))
            mad = float(np.abs(ta[key][j].astype(np.int16) - tb[key][j].astype(np.int16)).mean())
            stats["worst_thumb_mad"] = max(stats["worst_thumb_mad"], mad)
            psnr = None
            if xa.get("kept") and xb.get("kept"):
                psnr = _psnr_files(os.path.join(da, "keep", f"{key}_{sa['pass']}_{fi:04d}.png"),
                                   os.path.join(db, "keep", f"{key}_{sa['pass']}_{fi:04d}.png"), sa["pass"])
                stats["worst_psnr"] = min(stats["worst_psnr"], psnr)
            limit_mad = 0.0 if exact_pass else a.max_thumb_mad
            if mad > limit_mad + 1e-9 or (psnr is not None and not exact_pass and psnr < a.min_psnr) or \
               (exact_pass and psnr is not None and psnr < 99):
                probs.append(f"{key}/{sa['pass']} f{fi}: thumb_mad={mad:.3f}" + (f" psnr={psnr:.1f}dB" if psnr is not None else ""))
    probs += _compare_probe(pra, prb, a)
    probs += _compare_encodings(_load(da, "encodings.json"), _load(db, "encodings.json"))
    if color_suppressed:
        warnings.append(f"{color_suppressed} color-pass images differ together with the color_map (accepted by --allow-color-drift)")
    wp = "inf" if stats["worst_psnr"] == math.inf else f"{stats['worst_psnr']:.1f}dB"
    head = f"{stats['identical']}/{stats['images']} images bit-identical, worst thumb MAD {stats['worst_thumb_mad']:.3f}, worst kept PSNR {wp}"
    return {"ok": not probs, "headline": head, "problems": probs + [f"WARN {w}" for w in warnings],
            "stats": {**stats, "worst_psnr": wp, "color_map_diff": cm_diff}}


def _psnr_files(pa, pb, pname):
    ia, ib = Image.open(pa).convert("RGB"), Image.open(pb).convert("RGB")
    xa, xb = np.asarray(ia, dtype=np.float64), np.asarray(ib, dtype=np.float64)
    if pname == "depth":  # 16-bit disparity packed in R/G, B = has-geometry
        xa = (xa[..., 0] * 256 + xa[..., 1]) / 65535.0 * (xa[..., 2] >= 128)
        xb = (xb[..., 0] * 256 + xb[..., 1]) / 65535.0 * (xb[..., 2] >= 128)
    else:
        xa, xb = xa / 255.0, xb / 255.0
    if xa.shape != xb.shape:
        return 0.0
    mse = float(np.mean((xa - xb) ** 2))
    return math.inf if mse == 0 else 10 * math.log10(1.0 / mse)


def _compare_probe(pa, pb, a):
    if not pa and not pb:
        return []
    if not pa or not pb:
        return ["probe missing on one side"]
    fa, fb = pa.get("frames") or [], pb.get("frames") or []
    if len(fa) != len(fb):
        return [f"probe frame count {len(fa)} vs {len(fb)}"]
    out, worst = [], {"c2w": 0.0, "fov": 0.0, "bbox": 0.0, "depth": 0.0, "kp": 0.0}
    for x, y in zip(fa, fb):
        if x.get("frame") != y.get("frame") or x.get("camera_id") != y.get("camera_id"):
            out.append(f"probe frame/camera mismatch at {x.get('frame')}")
            continue
        worst["c2w"] = max(worst["c2w"], _maxabs(x.get("c2w_gl"), y.get("c2w_gl")))
        worst["fov"] = max(worst["fov"], abs(float(x.get("fov") or 0) - float(y.get("fov") or 0)))
        oa = {o.get("id"): o for o in x.get("objects") or []}
        ob = {o.get("id"): o for o in y.get("objects") or []}
        if set(oa) != set(ob):
            out.append(f"f{x.get('frame')}: probe object set differs ({sorted(set(oa) ^ set(ob))[:5]})")
        for k in set(oa) & set(ob):
            if bool(oa[k].get("visible")) != bool(ob[k].get("visible")):
                out.append(f"f{x.get('frame')}: visibility of {k} differs")
            worst["bbox"] = max(worst["bbox"], _maxabs(oa[k].get("bbox"), ob[k].get("bbox")))
            da_, db_ = oa[k].get("depth"), ob[k].get("depth")
            if da_ is not None and db_ is not None:
                worst["depth"] = max(worst["depth"], abs(float(da_) - float(db_)) / max(1e-6, abs(float(da_))))
        pa_ = {p.get("object_id"): p.get("pose_keypoints_2d") for p in x.get("people") or []}
        pb_ = {p.get("object_id"): p.get("pose_keypoints_2d") for p in y.get("people") or []}
        for k in set(pa_) & set(pb_):
            worst["kp"] = max(worst["kp"], _maxabs(pa_[k], pb_[k]))
    lim = {"c2w": a.tol_c2w, "fov": 1e-4, "bbox": a.tol_px, "depth": a.tol_depth_rel, "kp": a.tol_px}
    out += [f"probe {k} worst diff {v:.6g} > {lim[k]}" for k, v in worst.items() if v > lim[k]]
    return out


def _compare_encodings(ea, eb):
    ea, eb = ea or {}, eb or {}
    out = []
    for k in sorted(set(ea) | set(eb)):
        va, vb = ea.get(k), eb.get(k)
        if k == "depth_ranges":
            if _maxabs(va, vb, rel=True) > 1e-4:
                out.append(f"encodings.depth_ranges differ: {va} vs {vb}")
        elif va != vb:
            out.append(f"encodings.{k} differs: {va} vs {vb}")
    return out


def _maxabs(x, y, rel=False):
    fx, fy = _flat(x), _flat(y)
    if len(fx) != len(fy):
        return math.inf
    m = 0.0
    for p, q in zip(fx, fy):
        d = abs(p - q)
        if rel:
            d /= max(1e-6, abs(p))
        m = max(m, d)
    return m


def _flat(v):
    if v is None:
        return []
    if isinstance(v, (int, float)):
        return [float(v)]
    if isinstance(v, dict):
        return [z for k in sorted(v) for z in _flat(v[k])]
    if isinstance(v, (list, tuple)):
        return [z for e in v for z in _flat(e)]
    return []


# ============================================================================ upgrade-compare (three.js U1)
# Coplanar / tangent faces (z-fighting) resolve differently across three.js versions while geometry is identical, so
# colour/normal/mask allow a few flipped pixels — geometry changes are caught by depth (<= 1 8-bit level everywhere),
# colour assignment by the exact color_map check, cameras/boxes by the exact probe check.
UPGRADE_LIMITS = {  # per kept frame; see docs/THREEJS_UPGRADE.md §5 (revised in U1)
    "color": ("px_frac", 0.03), "mask": ("px_frac", 0.03), "normal": ("px_frac", 0.03),
    "pose": ("px_frac", 0.001), "depth": ("max_levels8", 1.0), "shader": ("psnr", 30.0),
}


def cmd_upgrade_compare(a):
    """Cross-version check: data passes within edge-flip tolerances, beauty PSNR, probe/color_map exact."""
    ra, rb = os.path.join(CAPTURE_DIR, a.a), os.path.join(CAPTURE_DIR, a.b)
    report, all_ok = {}, True
    for name in sorted(set(os.listdir(ra)) & set(os.listdir(rb))):
        da, db = os.path.join(ra, name), os.path.join(rb, name)
        if not os.path.isdir(da):
            continue
        fa = _load(da, "frames.json") or []
        per_pass, probs = {}, []
        for s_ in fa:
            if s_["kind"] != "pass":
                continue
            p = s_["pass"]
            for fi, x in enumerate(s_["frames"]):
                if not x.get("kept"):
                    continue
                fn = f"s{s_['index']:02d}_{p}_{fi:04d}.png"
                pa, pb = os.path.join(da, "keep", fn), os.path.join(db, "keep", fn)
                if not os.path.isfile(pb):
                    probs.append(f"{fn} missing in B")
                    continue
                A = np.asarray(Image.open(pa).convert("RGB"), dtype=np.int32)
                B = np.asarray(Image.open(pb).convert("RGB"), dtype=np.int32)
                st = per_pass.setdefault(p, {"frames": 0, "worst": 0.0 if p != "shader" else math.inf})
                st["frames"] += 1
                kind, lim = UPGRADE_LIMITS.get(p, ("px_frac", 0.01))
                if kind == "psnr":
                    v = _psnr_files(pa, pb, p)
                    st["worst"] = min(st["worst"], v)
                    bad = v < lim
                elif kind == "max_levels8":
                    dA = (A[..., 0] * 256 + A[..., 1]) * (A[..., 2] >= 128)
                    dB = (B[..., 0] * 256 + B[..., 1]) * (B[..., 2] >= 128)
                    v = float(np.abs(dA - dB).max()) / 256.0
                    st["worst"] = max(st["worst"], v)
                    bad = v > lim
                else:
                    v = float((np.abs(A - B).max(-1) > 1).mean())
                    st["worst"] = max(st["worst"], v)
                    bad = v > lim
                if bad:
                    probs.append(f"{fn}: {kind}={v:.4g} (limit {lim})")
        probs += _compare_probe(_load(da, "probe.json"), _load(db, "probe.json"), a)
        cma = {k: (v or {}).get("colorPassHex") for k, v in ((_load(da, "probe.json") or {}).get("color_map") or {}).items()}
        cmb = {k: (v or {}).get("colorPassHex") for k, v in ((_load(db, "probe.json") or {}).get("color_map") or {}).items()}
        cmd = sorted(k for k in set(cma) | set(cmb) if cma.get(k) != cmb.get(k))
        if cmd:
            probs.append(f"color_map differs for {len(cmd)} objects (e.g. {cmd[:3]})")
        ok = not probs
        all_ok &= ok
        report[name] = {"ok": ok, "passes": per_pass, "problems": probs}
        summ = ", ".join(f"{p} {'PSNR≥' if UPGRADE_LIMITS.get(p, ('',))[0] == 'psnr' else 'worst '}"
                         f"{(st['worst'] if st['worst'] != math.inf else 99):.4g}" for p, st in per_pass.items())
        print(f"[{'PASS' if ok else 'FAIL'}] {name}: {summ}")
        for pr in probs[:10]:
            print(f"        - {pr}")
    out = os.path.join(CAPTURE_DIR, f"upgrade_{a.a}__{a.b}.json")
    _dump(out, report)
    print(f"\n{'ALL PASS' if all_ok else 'FAIL'}  (report: {out})")
    sys.exit(0 if all_ok else 1)


# ============================================================================ utils
def _sha(b):
    return hashlib.sha256(b).hexdigest()


def _dump(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1, default=lambda o: f"<{type(o).__name__}>")


def _load(d, fn):
    p = os.path.join(d, fn)
    return json.load(open(p, encoding="utf-8")) if os.path.isfile(p) else None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("extract")
    e.add_argument("--workflow", required=True)
    e.add_argument("--node", required=True)
    e.add_argument("--name", required=True)
    e.add_argument("--shot")
    e.add_argument("--passes", help=f"comma list (default {','.join(ALL_PASSES)})")
    e.add_argument("--width", type=int)
    e.add_argument("--height", type=int)
    e.add_argument("--frame", type=int, default=0)
    e.add_argument("--note")
    c = sub.add_parser("capture")
    c.add_argument("--label", required=True)
    c.add_argument("--only")
    c.add_argument("--gl", default="gpu", choices=["gpu", "swiftshader"])
    c.add_argument("--three", help="three.js build: r187 (default) | r186 (fallback; docs/THREEJS_UPGRADE.md)")
    c.add_argument("--via", default="harness", choices=["harness", "standalone"],
                   help="harness = independent M0 test server; standalone = the shipped rt_vp/standalone.py path")
    c.add_argument("--timeout", type=float, default=900)
    c.add_argument("--keep-every", type=int, default=10, help="keep every Nth full PNG (first/last always)")
    c.add_argument("--overwrite", action="store_true")
    m = sub.add_parser("compare")
    m.add_argument("a")
    m.add_argument("b")
    m.add_argument("--min-psnr", type=float, default=45.0)
    m.add_argument("--max-thumb-mad", type=float, default=0.5, help="mean abs diff on 0-255 thumbnails")
    m.add_argument("--tol-c2w", type=float, default=1e-5)
    m.add_argument("--tol-px", type=float, default=0.5)
    m.add_argument("--tol-depth-rel", type=float, default=1e-4)
    m.add_argument("--allow-color-drift", action="store_true",
                   help="accept colour-pass / color_map differences (only for comparing against captures made "
                        "before the deterministic colour fix)")
    u = sub.add_parser("upgrade-compare", help="three.js upgrade check: data passes within edge-flip tolerance, "
                                                "beauty PSNR >= 30 dB, probe and color_map exact (kept frames)")
    u.add_argument("a")
    u.add_argument("b")
    u.add_argument("--tol-c2w", type=float, default=1e-5)
    u.add_argument("--tol-px", type=float, default=0.5)
    u.add_argument("--tol-depth-rel", type=float, default=1e-4)
    a = ap.parse_args()
    {"extract": cmd_extract, "capture": cmd_capture, "compare": cmd_compare, "upgrade-compare": cmd_upgrade_compare}[a.cmd](a)


if __name__ == "__main__":
    main()
