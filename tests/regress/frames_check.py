"""0.8.7 single frames: rt_vp/render_request.resolve_frames / build_render_request(frames=...). No server, no browser.
    python3 custom_nodes/RT_3D_VP_Studio/tests/regress/frames_check.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
from rt_vp.render_request import resolve_frames, shot_range  # noqa: E402

SCENE = {"meta": {"total_frames": 200},
         "camera_shots": [{"cameraName": "cam_a", "name": "A", "start": 10, "end": 110},
                          {"cameraName": "cam_b", "name": "B", "start": 0, "end": 48},
                          {"cameraName": "cam_c", "name": "C0", "start": 0, "end": 48, "enabled": False},
                          {"cameraName": "cam_c", "name": "C1", "start": 48, "end": 96},
                          {"qualifiedCameraName": "rig.cam1", "cameraName": "cam1", "name": "R", "start": 0, "end": 300}]}

assert shot_range(SCENE, "cam_a") == (10, 109)          # end is exclusive
assert resolve_frames(None, SCENE, "cam_a") is None      # the whole shot
assert resolve_frames("", SCENE, "cam_a") is None
assert resolve_frames("10,50,109", SCENE, "cam_a") == [10, 50, 109]
assert resolve_frames("50，10、 109 ,50", SCENE, "cam_a") == [10, 50, 109]   # Chinese commas, spaces, duplicates
assert resolve_frames([20, "30"], SCENE, "cam_a") == [20, 30]
assert resolve_frames("first,mid,last", SCENE, "cam_a") == [10, 59, 109]
assert resolve_frames("首,中,尾", SCENE, "cam_b") == [0, 23, 47]
assert resolve_frames("first", SCENE, "A") == [10]
# the range the stage renders: disabled shots left out, cut at the scene's last frame (scene_io.js buildCameraPlan)
assert shot_range(SCENE, "cam_c") == (48, 95)
assert shot_range(SCENE, "rig.cam1") == (0, 199)
assert resolve_frames("last", SCENE, "cam1") == [199]   # the short name of a qualified camera, as the stage matches it
for bad in ("9", "110", "abc", "1.5"):
    try:
        resolve_frames(bad, SCENE, "cam_a")
    except ValueError:
        continue
    raise AssertionError(f"{bad!r} should be refused")
try:
    resolve_frames("10", SCENE, "cam_c")   # only in the disabled shot: the stage would not render it
    raise AssertionError("a frame of a disabled shot should be refused")
except ValueError:
    pass
try:
    resolve_frames("0", SCENE, "nope")
    raise AssertionError("unknown camera should be refused")
except ValueError:
    pass
print("frames_check: ok")
