#!/usr/bin/env python3
"""Batch render + stitching (rt_vp/batch.py, 0.8.2) on golden g1 (two cameras in Shot Edit):

  render --all   the edit (All Cameras) lands in output/rtvp/<project>/_edit/standalone/... with edit.json / edit.edl,
                 one cut per Shot Edit shot in order; every camera also gets its own take in its own shot folder
  stitch         mock first/last-frame videos per camera -> `rtvp stitch` -> film.mp4 with every clip, AAC audio,
                 duration = sum of the clips; listed on the _edit compare page; source=standalone stitches the previews
  studio panel   时间线 all camera = the edit alone, 每个镜头 each camera = one take per camera alone; the cut list is the
                 same either way and stitching works after either

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/batch_check.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def rtvp(data, *args, timeout=900):
    return subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, *args],
                          capture_output=True, text=True, timeout=timeout)


def panel(data, scene, cuts, cams):
    """The two entries of the studio's 渲染镜头 panel, each in its own project."""
    from rt3dvp.rt_vp import shot_archive as sa, batch
    from rt3dvp.rt_vp.standalone import StandaloneHost, StandaloneServer
    srv = StandaloneServer(StandaloneHost(data_root=data)).start()
    out = os.path.join(data, "output")

    def render(project, **body):
        body = {"scene": {**scene, "meta": {**scene["meta"], "rtvp_project": {"file": f"{project}.rtvp.json"}}}, "passes": "shader", "width": 320, **body}
        req = urllib.request.Request(f"http://127.0.0.1:{srv.port}/rt_3d_vp/standalone/render", json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
        res = json.load(urllib.request.urlopen(req, timeout=300))
        project = sa.project_key(body["scene"], "scene")
        takes = {c: [t for t in sa.list_takes(sa.shot_dir(out, project, c)) if t["kind"] == "standalone"] for c in [batch.EDIT, *cams]}
        film = batch.stitch_latest(out, project, source="standalone", log=lambda *a: None) if body["shot"] == "__each__" else None
        return res, {k: len(v) for k, v in takes.items()}, film
    try:
        res, n, _ = render("whole", shot="__all__", each=False)
        check("时间线 all camera: the edit alone", n == {batch.EDIT: 1, **{c: 0 for c in cams}} and res["batch"]["shots"] == [], str(n))
        res, n, film = render("each", shot="__each__")
        check("每个镜头 each camera: one take per camera, no edit", n == {batch.EDIT: 0, **{c: 1 for c in cams}}
              and [s["camera"] for s in res["batch"]["shots"]] == cams, str(n))
        check("the same cut list as the edit's", res["batch"]["cuts"] == cuts)
        check("stitching works after it", film and len(film["clips"]) == len(cams), str(film)[:160])
    finally:
        srv.stop()


def main():
    import rtvp as _r
    _r._load_plugin_package()
    from rt3dvp.rt_vp import shot_archive as sa, batch
    tmp = tempfile.mkdtemp(prefix="rtvp_batch_check_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    scene = json.load(open(os.path.join(HERE, "golden", "g1_primitives_lights", "scene.json")))
    # keep it short: two shots of 12 frames each
    shots = [s for s in scene.get("camera_shots") or [] if s.get("enabled", True)]
    for i, s in enumerate(shots):
        s["start"], s["end"] = 0, 12
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 12
    sp = os.path.join(tmp, "batchproj.json")
    json.dump(scene, open(sp, "w"))
    out = os.path.join(data, "output")
    try:
        p = rtvp(data, "render", sp, "--all", "--width", "320", "--passes", "shader")
        check("render --all ok", p.returncode == 0, (p.stdout + p.stderr).strip().splitlines()[-1][:160] if (p.stdout + p.stderr).strip() else "")
        edit_dir = sa.shot_dir(out, "batchproj", batch.EDIT)
        et = [t for t in sa.list_takes(edit_dir) if t["kind"] == "standalone"]
        check("the edit is a take in _edit/", len(et) == 1 and et[0].get("cuts", 0) >= 1, str([t.get("summary") for t in et]))
        ej = json.load(open(os.path.join(edit_dir, et[0]["dir"], "edit.json"))) if et else {}
        cuts = ej.get("cuts") or []
        cams = list(dict.fromkeys(c["camera"] for c in cuts))
        frames = len(et[0]["passes"]["shader"]["frames"]) if et else 0
        check("cut list covers the edit in order", cuts and cuts[0]["edit_in"] == 0 and cuts[-1]["edit_out"] == frames
              and all(a["edit_out"] == b["edit_in"] for a, b in zip(cuts, cuts[1:])), f"{len(cuts)} cuts, {frames} frames, cameras {cams}")
        edl = open(os.path.join(edit_dir, et[0]["dir"], "edit.edl")).read() if et else ""
        check("CMX3600 EDL written", edl.startswith("TITLE:") and edl.count("FROM CLIP NAME") == len(cuts))
        per = {c: [t for t in sa.list_takes(sa.shot_dir(out, "batchproj", c)) if t["kind"] == "standalone"] for c in cams}
        check("every camera got its own take", all(len(v) == 1 for v in per.values()), str({k: len(v) for k, v in per.items()}))
        # stitch the render previews
        p = rtvp(data, "stitch", "batchproj", "--source", "standalone")
        check("stitch --source standalone", p.returncode == 0, (p.stdout + p.stderr).strip()[-160:])
        # generated clips per camera (mock first/last frame video) -> stitch gen
        for c, v in per.items():
            if v:
                rtvp(data, "generate", "--model", "mock:passthrough", "--mode", "flf2v",
                     "--from-render", os.path.join(sa.shot_dir(out, "batchproj", c), v[0]["dir"]), "--force")
        p = rtvp(data, "stitch", "batchproj")
        check("stitch (generated videos)", p.returncode == 0, (p.stdout + p.stderr).strip()[-200:])
        films = [t for t in sa.list_takes(edit_dir) if t["kind"] == "gen" and (t.get("videos") or {}).get("film")]
        film = os.path.join(edit_dir, films[-1]["videos"]["film"]) if films else ""
        info = batch._probe(film) if film else {}
        clips = json.load(open(os.path.join(os.path.dirname(film), "edit.json")))["clips"] if film else []
        durs = sum(batch._probe(c["clip"]).get("duration") or 0 for c in clips)
        check("film.mp4: every camera, audio track, duration = sum of the clips",
              films and len(clips) == len(cams) and info.get("audio") and abs((info.get("duration") or 0) - durs) < 0.3,
              f"{len(clips)} clips, {info.get('duration')} s vs {durs:.2f} s, audio {info.get('audio')}")
        page = open(os.path.join(edit_dir, "compare.html"), encoding="utf-8").read()
        check("the _edit compare page lists the edit and the films", page.count('"kind":') == len(sa.list_takes(edit_dir)) >= 3)
        p = rtvp(data, "stitch", "nosuchproject")
        check("stitch without an edit -> clear error", p.returncode != 0 and "render all shots first" in (p.stdout + p.stderr))
        panel(os.path.join(tmp, "panel"), scene, cuts, cams)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
