"""0.8.9: finished renders / Shots out results are pushed to the workflow's RT Monitor (rt_vp/review.push_result /
push_frames), and unknown MCP clients (e.g. Claude desktop's "local-agent-mode-rt-3d-vp") count as Claude.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/monitor_push_check.py
"""
import os
import sys
import tempfile
import uuid

import numpy as np

PLUGIN = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, PLUGIN)
from rt_vp import review  # noqa: E402

tmp = tempfile.mkdtemp(prefix="rtvp_push_")


class Host:
    def output_dir(self):
        return os.path.join(tmp, "output")

    def input_dir(self):
        return os.path.join(tmp, "input")


os.makedirs(Host().output_dir(), exist_ok=True)
review.configure(Host())
wf = {"id": "pushtest" + uuid.uuid4().hex[:8], "name": "push_test"}
review.set_active(wf)

# a still in the output folder (studio render) -> one item; a path outside the output folder is refused
still = os.path.join(Host().output_dir(), "rtvp", "p", "Cam1", "shader", "00000.png")
os.makedirs(os.path.dirname(still))
open(still, "wb").write(b"x")
assert review.push_result([still, os.path.join(tmp, "outside.png")], "Cam1 · 独立版", camera="Cam1", host="standalone") == 1
# decoded frames (Shots out): 1 frame -> PNG, several -> MP4 (or the first frame as PNG without ffmpeg)
assert review.push_frames([np.zeros((8, 8, 3), np.float32)], 24, "Cam2 · Shots out", camera="Cam2") == 1
assert review.push_frames([np.full((8, 8, 3), k / 4, np.float32) for k in range(4)], 24, "Cam3 · Shots out", camera="Cam3") == 1
items = review.list_items(wf["id"])
assert [it["camera"] for it in items] == ["Cam3", "Cam2", "Cam1"], items  # newest first
assert all(os.path.isfile(review.resolve_item_path(it)) for it in items)
# pushing the same file again does not list it twice
review.push_result([still], "Cam1 · 独立版", camera="Cam1")
assert len(review.list_items(wf["id"])) == 3

assert review.norm_agent("local-agent-mode-rt-3d-vp") == "claude"
assert review.norm_agent("codex-mcp-client") == "codex"
assert [a["id"] for a in review.agents_status(wf["id"])] == list(review.KNOWN_AGENTS)
print("ALL PASS")
