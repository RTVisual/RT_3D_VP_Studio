#!/usr/bin/env python3
"""Scene check-up rules (rt_vp/scene_lint.py) on small crafted scenes: each rule fires when it should and stays quiet on
a clean scene (no false positives on a camera that moves through a path, keyframes or a Camera Control packet).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/lint_check.py
"""
import copy
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


CLEAN = {
    "meta": {"start": 0, "end": 100},
    "objects": [{"id": "Sun", "type": "light", "lightType": "directional", "enabled": True},
                {"id": "Box", "type": "cube", "pathCurveId": "c1"},
                {"id": "Hero", "type": "character", "modelFile": "hero.fbx"}],
    "cameras": [{"id": "cam1", "name": "CamA", "pathCurveId": None, "keyframes": {"position": [{"frame": 0}, {"frame": 50}]}},
                {"id": "cam2", "name": "CamB"}],
    "path_curves": [{"curveId": "c1", "name": "BoxPath", "targetObjectId": "Box"}],
    "camera_shots": [{"id": "s1", "name": "Wide", "cameraId": "cam1", "cameraName": "CamA", "start": 0, "end": 50,
                      "compiledCameraPrompt": "35mm lens, slow dolly in"},
                     {"id": "s2", "name": "Close", "cameraId": "cam2", "cameraName": "CamB", "start": 50, "end": 100,
                      "compiledCameraPrompt": "50mm lens, static locked-off shot"}],
}


def codes(scene, resolver=None):
    from rt_vp.scene_lint import lint
    return [i["code"] for i in lint(scene, resolver)["issues"]]


def main():
    found = lambda name: name == "hero.fbx"
    check("clean scene: no issues", codes(CLEAN, found) == [], str(codes(CLEAN, found)))

    def variant(fn):
        s = copy.deepcopy(CLEAN)
        fn(s)
        return codes(s, found)

    check("dup_object_id", "dup_object_id" in variant(lambda s: s["objects"].append({"id": "Box", "type": "sphere"})))
    check("path_missing", "path_missing" in variant(lambda s: s["objects"][1].update(pathCurveId="gone")))
    check("shot_camera_missing", "shot_camera_missing" in variant(lambda s: s["camera_shots"][0].update(cameraId="nope", cameraName="Nope")))
    check("shot_range (end <= start)", "shot_range" in variant(lambda s: s["camera_shots"][0].update(end=0)))
    check("shot_range (outside timeline)", "shot_range" in variant(lambda s: s["camera_shots"][1].update(end=120)))
    # 0.8.4: names are per camera, and the segments of one track share the track name
    check("dup_shot_name: same name on two cameras is fine", "dup_shot_name" not in variant(lambda s: s["camera_shots"][1].update(name="Wide")))
    seg = lambda **kw: dict({"id": "s3", "name": "Wide", "cameraId": "cam1", "cameraName": "CamA", "start": 50, "end": 100}, **kw)
    check("dup_shot_name: two tracks of one camera", "dup_shot_name" in variant(lambda s: s["camera_shots"].append(seg(rowId="s3"))))
    check("dup_shot_name: blade segments of one track are fine", "dup_shot_name" not in variant(lambda s: s["camera_shots"].append(seg(rowId="s1"))))
    check("shot_track_overlap", "shot_track_overlap" in variant(lambda s: s["camera_shots"].append(seg(rowId="s1", name="W2", start=40))))
    check("touching segments are not an overlap", "shot_track_overlap" not in variant(lambda s: s["camera_shots"].append(seg(rowId="s1", name="W2"))))
    check("camera_extra_track", "camera_extra_track" in variant(lambda s: s["camera_shots"].append(seg(name="W2"))))
    check("Imp Cam track is not an extra main track", "camera_extra_track" not in variant(lambda s: s["camera_shots"].append(
        seg(name="W2", isImportedCameraShot=True, importedFromCameraId="cam2"))))

    def mix(s, a, b):
        s["camera_shots"][a]["mixLinks"] = [{"groupId": "m", "partnerId": s["camera_shots"][b]["id"], "role": "out"}]
    check("shot_mix_rule: across cameras", "shot_mix_rule" in variant(lambda s: mix(s, 0, 1)))
    check("shot_mix_rule: inside one track", "shot_mix_rule" in variant(lambda s: (s["camera_shots"].append(seg(rowId="s1", name="W2")), mix(s, 0, 2))))
    check("Mix between main and Imp Cam track of one camera is fine", "shot_mix_rule" not in variant(lambda s: (
        s["camera_shots"].append(seg(name="Imp", start=30, isImportedCameraShot=True)), mix(s, 0, 2))))
    check("camera_no_track", "camera_no_track" in variant(lambda s: s["cameras"].append({"id": "cam3", "name": "CamC"})))
    check("no_lights", "no_lights" in variant(lambda s: s["objects"][0].update(enabled=False)))
    check("missing_asset", "missing_asset" in codes(CLEAN, lambda n: False))
    check("a sky environment counts as light", "no_lights" not in variant(lambda s: (s["objects"][0].update(enabled=False),
          s.update(environment={"background": "sky", "sky": {"preset": "day"}, "lighting": 1}))))
    check("disabled_shot", "disabled_shot" in variant(lambda s: s["camera_shots"][1].update(enabled=False)))
    check("curve_unbound", "curve_unbound" in variant(lambda s: s["path_curves"].append({"curveId": "c2", "name": "Spare"})))
    check("static_camera_prompt", "static_camera_prompt" in variant(lambda s: s["cameras"][0].update(keyframes={})))
    check("camera moving through a path is not flagged",
          "static_camera_prompt" not in variant(lambda s: (s["cameras"][0].update(keyframes={}), s["cameras"][0].update(pathCurveId="c1"))))
    pk = {"_portName": "camera_control", "node_id": "5", "motion_script": "orbit"}
    v = variant(lambda s: (s["cameras"][0].update(keyframes={}), s["camera_shots"][0].update(embeddedControlPackets=[pk])))
    check("Camera Control packet counts as motion (info, no warning)", "static_camera_prompt" not in v and "camera_packet" in v, str(v))
    real = os.path.join(PLUGIN, "tests", "regress", "golden", "g1_primitives_lights", "scene.json")
    from rt_vp.scene_lint import lint
    r = lint(json.load(open(real)))
    check("golden g1 runs (no errors)", r["counts"]["error"] == 0, json.dumps(r["counts"]))
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
