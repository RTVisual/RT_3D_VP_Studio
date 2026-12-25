"""🎬Shots out `Each Camera` (rt_vp/shots.py): one output per camera, the other groups once, old saved values unchanged.

With --comfy the node also runs in a real ComfyUI: Each Camera -> one saved video per camera, their frames in a row are
the All Cameras frames next to it (also with a page open there on another workflow, see render_page_check.py).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/each_camera_check.py [--comfy http://127.0.0.1:8191]
"""
import io
import json
import os
import sys
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..", "..")))
import rtvp  # noqa: E402

rtvp._load_plugin_package()
from rt3dvp.rt_vp.shots import (camera_names, each_camera_runs, merge_camera_runs, parse_shots_config,  # noqa: E402
                                ALL_CAMERAS, EACH_CAMERA)
from rt3dvp.rt_vp.render_request import prepare_stage_output  # noqa: E402

stage = prepare_stage_output(json.load(open(os.path.join(HERE, "golden", "g1_primitives_lights", "scene.json"))))
cams = camera_names(stage)
assert len(cams) == 2, cams

# Which cameras: those with an enabled shot, or every camera when none has one; an imported camera by its full name
two = {"cameras": [{"id": "a", "name": "A"}, {"id": "b", "name": "B", "qualifiedName": "RTCamera/B"}, {"id": "a", "name": "A"}]}
assert camera_names(two) == ["A", "RTCamera/B"]
assert camera_names({**two, "camera_shots": [{"cameraId": "b"}, {"cameraId": "a", "enabled": False}]}) == ["RTCamera/B"]
assert camera_names({}) == []


def groups(*cameras):
    return parse_shots_config({"groups": [{"camera": c, "passes": ["shader", "object mask"]} for c in cameras]}, {})


# Values saved in old workflows: one run, the very same groups, every slot one entry
for old in (ALL_CAMERAS, "All Cameras", "Cam1", cams[1]):
    g = groups(old)
    assert each_camera_runs(g, stage) == [g], old
    slots = 2 + 1 + 1 + 2  # shot_prompt, camera_data, the frame port, shader, object mask (image + mask)
    assert merge_camera_runs(g, [tuple(range(slots))]) == tuple([i] for i in range(slots)), old

# Each Camera next to an ordinary group: a run per camera, the ordinary group renders in the first one only
g = groups(EACH_CAMERA, cams[0])
for x in g:
    x["pass_linked"], x["frame_linked"] = [True, True], True
runs = each_camera_runs(g, stage)
assert [r[0]["camera"] for r in runs] == cams
assert runs[0][1] is g[1] and runs[1][1]["skip"] and not any(runs[1][1]["pass_linked"]) and not runs[1][1]["frame_linked"]
n = 2 + 2 * 4
out = merge_camera_runs(g, [tuple(f"{r}.{i}" for i in range(n)) for r in range(2)])
assert out[2:6] == tuple([f"0.{i}", f"1.{i}"] for i in range(2, 6)), out  # its slots: an entry per camera
assert out[6:] == tuple([f"0.{i}"] for i in range(6, n)), out             # the ordinary group's: one
assert each_camera_runs(groups("each camera"), stage)[1][0]["camera"] == cams[1]  # however it is written


def on_comfy(url):
    import numpy as np
    from PIL import Image
    from rt3dvp.rt_vp import comfy_export as cx
    scene = json.load(open(os.path.join(HERE, "golden", "g1_primitives_lights", "scene.json")))
    for i, s in enumerate(scene["camera_shots"]):
        s["start"], s["end"] = 0, 4 + 2 * i  # 4 and 6 frames: the outputs differ in length
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 6
    api, _ = cx.build_project_api(scene, "__each__", passes=("shader",), prefix="rtvp_each")
    cfg = json.loads(api["shots"]["inputs"]["shots_config_json"])
    assert [g["camera"] for g in cfg["groups"]] == [EACH_CAMERA], cfg
    g0 = cfg["groups"][0]
    cfg["groups"] = [{**g0, "camera": c, "shot": c, "output": i == 0, "frameRowId": f"g{i}_frame", "passRowIds": [f"g{i}_pass_0"]}
                     for i, c in enumerate((EACH_CAMERA, ALL_CAMERAS))]
    api["shots"]["inputs"]["shots_config_json"] = json.dumps(cfg)
    run = f"rtvp_each/{int(time.time())}"
    # outputs: 0 shot_prompt, 1 camera_data, 2 frame g0, 3 image g0, 4 frame g1, 5 image g1
    flow = {k: v for k, v in api.items() if not k.startswith("save")}
    flow["video"] = {"class_type": "CreateVideo", "inputs": {"images": ["shots", 3], "fps": 24.0}}
    for node, cls, inp in (("films", "SaveVideo", {"video": ["video", 0], "format": "auto", "codec": "auto"}),
                           ("each", "SaveImage", {"images": ["shots", 3]}), ("all", "SaveImage", {"images": ["shots", 5]}),
                           ("prompts", "PreviewAny", {"source": ["shots", 0]})):
        flow[node] = {"class_type": cls, "inputs": {**inp, **({} if node == "prompts" else {"filename_prefix": f"{run}/{node}"})}}
    req = urllib.request.Request(url + "/prompt", json.dumps({"prompt": flow}).encode(), {"Content-Type": "application/json"})
    pid, t = json.load(urllib.request.urlopen(req, timeout=30))["prompt_id"], time.time()
    while not (h := json.load(urllib.request.urlopen(f"{url}/history/{pid}", timeout=30)).get(pid)):
        assert time.time() - t < 90, "timeout"
        time.sleep(0.5)
    assert h["status"]["status_str"] == "success", json.dumps(h["status"])[-900:]

    def pixels(node):
        q = [urllib.parse.urlencode({k: im[k] for k in ("filename", "subfolder", "type")}) for im in h["outputs"][node]["images"]]
        return [np.asarray(Image.open(io.BytesIO(urllib.request.urlopen(f"{url}/view?{x}", timeout=30).read()))) for x in q]
    films, each, whole = h["outputs"]["films"]["images"], pixels("each"), pixels("all")
    assert len(films) == 2, films
    assert len(each) == len(whole) == 10 and all((a == b).all() for a, b in zip(each, whole)), (len(each), len(whole))
    assert not (each[0] == each[4]).all()  # two different cameras
    print("comfy:", [f["filename"] for f in films], "prompts:", len(h["outputs"]["prompts"]["text"]))


if "--comfy" in sys.argv:
    on_comfy(sys.argv[sys.argv.index("--comfy") + 1].rstrip("/"))
print("ALL PASS")
