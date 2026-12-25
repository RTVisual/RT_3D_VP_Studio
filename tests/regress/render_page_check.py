"""Who renders a 🎬Shots out request in ComfyUI (nodes.py _rt_render_shots): the page that queued the workflow, else headless Chrome.

A page renders the scene it has open, so asking any other page gives another scene's frames without an error.
The page's half (web/js/rt_3d_vp_studio.js) needs a browser: open a workflow in a ComfyUI, then run
each_camera_check.py --comfy <url>, which queues a different one through the API.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/render_page_check.py
"""
import os
import sys
import threading
import time
import types

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
import rtvp  # noqa: E402

os.environ.pop("RT_VP_RENDER_BACKEND", None)
rtvp._load_plugin_package()
from rt3dvp import nodes  # noqa: E402
from rt3dvp.rt_vp import headless  # noqa: E402
from rt3dvp.rt_vp.shots import receive_webgl_shots_render_payload  # noqa: E402

asked = []


class Server:
    """PromptServer with two ComfyUI pages and a monitor window open; `answer` is what the asked page does."""
    client_id = None
    answer = None

    def __init__(self):
        self.sockets = {"page1": 1, "page2": 1, "rt-monitor-1": 1}

    def send_sync(self, event, req, sid=None):
        asked.append(sid)
        if self.answer == "close":
            threading.Timer(0.2, self.sockets.pop, [sid]).start()
        elif self.answer:
            receive_webgl_shots_render_payload({"request_id": req["request_id"], "status": self.answer, "by": sid})


sys.modules["server"] = types.SimpleNamespace(PromptServer=types.SimpleNamespace(instance=None))
headless.render_headless = lambda req, scene, wait: {"status": "ok", "by": "headless"}


def who(client_id, workflow_id, answer=None, backend=None):
    """-> (who rendered, which pages were asked)"""
    asked.clear()
    srv = sys.modules["server"].PromptServer.instance = Server()
    srv.client_id, srv.answer = client_id, answer
    if backend:
        os.environ["RT_VP_RENDER_BACKEND"] = backend
    res, errors = nodes._rt_render_shots({"request_id": f"r{time.time()}", "groups": [], "workflow_id": workflow_id}, {})
    os.environ.pop("RT_VP_RENDER_BACKEND", None)
    return (res or {}).get("by"), list(asked)


assert who("page1", "wf", "ok") == ("page1", ["page1"])              # 运行 in a page: that page alone
assert who(None, None, "ok") == ("headless", [])                     # /prompt without a client
assert who("script", "wf", "ok") == ("headless", [])                 # its client is not connected (any more)
assert who("page1", None, "ok") == ("headless", [])                  # comfy-cli borrows a page's client_id, sends no workflow
assert who("page1", "wf", "fallback") == ("headless", ["page1"])     # the page shows another workflow by now
t = time.time()
assert who("page1", "wf", "close") == ("headless", ["page1"]) and time.time() - t < 10  # closed while rendering: no long wait
assert who("page1", "wf", "ok", "headless") == ("headless", [])
assert who("page1", "wf", "ok", "browser") == ("page1", ["page1"])
assert who(None, None, "ok", "browser") == (None, [])                # forced to pages, none of them queued it: no frames, not wrong ones

# the stage says which node it is, so the page never has to guess
assert nodes.RT3DStageNode().build_stage(scene_json="{}", unique_id="7")[1]["stage_node_id"] == "7"
up = nodes.RT3DStageNode().build_stage(scene_json="{}", unique_id="7")[1]
assert nodes.RT3DStageNode().build_stage(scene_json="{}", unique_id="9", stage_in=nodes.PassThroughNode().passthrough(input=up)[0])[1]["stage_node_id"] == "9"
assert nodes.SelectCaseNode().select("1: input_1", input_0={"stage_node_id": "3"}, input_1=up)[0]["stage_node_id"] == "7"
assert nodes.RTStageEditNode().edit_stage(stage_in=up)[0]["stage_node_id"] == "7"
print("ALL PASS")
