"""The studio light switch (工作室照明) decides what renders show: on = in the picture with its intensity, off or absent = not.
The stage output used to drop the switch, so headless and standalone renders never had the light while a render in the
ComfyUI page always had it. Renders four small stills with headless Chrome (about 10 s).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/studio_light_check.py
"""
import json
import os
import sys
import tempfile

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
import rtvp  # noqa: E402

rtvp._load_plugin_package()
from rt3dvp import nodes  # noqa: E402
from rt3dvp.rt_vp import samples  # noqa: E402
from rt3dvp.rt_vp.render_request import build_render_request, prepare_stage_output  # noqa: E402
from rt3dvp.rt_vp.standalone import StandaloneHost, StandaloneServer  # noqa: E402


def scene(**light):
    s = samples.scene_of("quickstart")
    s.pop("studio_lighting_enabled", None), s.pop("studio_lighting_intensity", None)
    return {**s, **light}


ON = {"studio_lighting_enabled": True, "studio_lighting_intensity": 1.0}
switch = lambda s: (s.get("studio_lighting_enabled"), s.get("studio_lighting_intensity"))  # noqa: E731

# the switch goes through the stage, stage_edit and into the request the ComfyUI page gets
up = prepare_stage_output(scene(**ON))
assert switch(up) == (True, 1.0) and switch(build_render_request(up, None, ["shader"], 320, 180)["scene_dict"]) == (True, 1.0)
assert switch(prepare_stage_output(scene())) == (None, None)
edit = nodes.RTStageEditNode().edit_stage
assert switch(edit(stage_in=up)[0]) == (True, 1.0)
assert switch(edit(stage_in=up, stage_edit_config_json=json.dumps({"include_lights": False}))[0])[0] is False
# a stage further down has its own switch
down = nodes.RT3DStageNode().build_stage(scene_json=json.dumps(scene(studio_lighting_enabled=False)), stage_in=up)[1]
assert switch(down)[0] is False

tmp = tempfile.mkdtemp(prefix="rtvp_light_")
srv = StandaloneServer(StandaloneHost(data_root=tmp)).start()
try:
    def still(name, **light):
        out = os.path.join(tmp, name)
        srv.render_to_files(scene(**light), passes="shader", width=320, frames="0", out=out, log=lambda *a: None)
        return np.asarray(Image.open(os.path.join(out, "shader", "00000.png")).convert("RGB")).astype(float)
    absent, off = still("absent"), still("off", studio_lighting_enabled=False, studio_lighting_intensity=1.0)
    half, full = still("half", studio_lighting_enabled=True, studio_lighting_intensity=0.3), still("full", **ON)
finally:
    srv.stop()
print("average brightness: absent %.1f, off %.1f, 0.3 %.1f, 1.0 %.1f" % tuple(x.mean() for x in (absent, off, half, full)))
assert (absent == off).all()
assert off.mean() + 3 < half.mean() < full.mean() - 3
print("ALL PASS")
