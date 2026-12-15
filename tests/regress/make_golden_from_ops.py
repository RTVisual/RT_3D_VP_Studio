#!/usr/bin/env python3
"""Build a golden scene from agent ops (for cases no saved workflow covers), in the editor (default three.js build).

Applies the ops of one of the recipes below in a fresh standalone studio (headless Chrome), waits for assets,
exports the scene document and writes tests/regress/golden/<name>/ like `regress.py extract` does
(scene.json, stage.json = RT3DStageNode.build_stage output, request.json, source.json).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/make_golden_from_ops.py g5_lights
"""
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)

def _cam(target):
    # orbit on a curve while aiming at `target` (facePath false, otherwise the camera looks along the path)
    return [
        {"action": "add_camera", "id": "gcam", "name": "GCam", "pos": [7, 3.2, 9], "fov": 38, "aimMode": "look_at", "target": target},
        {"action": "add_curve", "id": "gcurve", "controlPoints": [[7, 3.2, 9], [0, 3.8, 10.5], [-7, 3.2, 9]],
         "startFrame": 0, "endFrame": 47, "facePath": False},
        {"action": "bind_curve", "curveId": "gcurve", "target": "gcam"},
        {"action": "add_shot", "camera": "GCam", "start": 0, "end": 48},
    ]

RECIPES = {
    "g5_lights": {
        "note": "legacy light conversion: point lights with/without distance and decay, spot light with angle/penumbra/shadow, "
                "sun + ambient, PBR primitives; studio work-lights off",
        "ops": [
            {"action": "set_timeline", "total_frames": 48, "fps": 24, "width": 1280, "height": 720},
            {"action": "set_studio_lighting", "enabled": False},
            {"action": "add_object", "id": "g_ground", "object_type": "plane", "pos": [0, 0.02, 0], "size": 30, "color": "#9a927f"},
            {"action": "add_object", "id": "g_cube_a", "object_type": "cube", "pos": [-2.5, 0.5, 0], "color": "#d9d9d9"},
            {"action": "add_object", "id": "g_cube_b", "object_type": "cube", "pos": [2.5, 0.5, -1], "color": "#3d7fd6"},
            {"action": "add_object", "id": "g_sphere", "object_type": "sphere", "pos": [0, 1, 1.5], "radius": 1, "color": "#e0623a"},
            {"action": "add_object", "id": "g_cyl", "object_type": "cylinder", "pos": [0, 1.25, -3], "radius": 0.6, "height": 2.5, "color": "#6cc070"},
            {"action": "add_object", "id": "g_pt_far", "object_type": "light_point", "pos": [-3, 2.5, 2], "intensity": 3, "distance": 9, "color": "#ffb347"},
            {"action": "add_object", "id": "g_pt_inf", "object_type": "light_point", "pos": [3, 3, 3], "intensity": 0.6, "distance": 0, "color": "#9ecbff"},
            {"action": "add_object", "id": "g_spot", "object_type": "light_spot", "pos": [0, 6, 4], "look_at": [0, 0, 0], "intensity": 2.5,
             "distance": 16, "angle": 28, "penumbra": 0.35, "castShadow": True, "color": "#ffffff"},
            {"action": "add_object", "id": "g_sun", "object_type": "light_sun", "pos": [6, 9, -4], "look_at": [0, 0, 0], "intensity": 0.5, "castShadow": True},
            {"action": "add_object", "id": "g_amb", "object_type": "light_ambient", "intensity": 0.15},
        ] + _cam("g_sphere"),
    },
    "g6_textured_models": {
        "note": "textured + animated glTF (Fox), textured GLB (toy), sun light; studio work-lights off",
        "ops": [
            {"action": "set_timeline", "total_frames": 48, "fps": 24, "width": 1280, "height": 720},
            {"action": "set_studio_lighting", "enabled": False},
            {"action": "add_object", "id": "g_ground", "object_type": "plane", "pos": [0, 0.02, 0], "size": 30, "color": "#7f8a7a"},
            {"action": "add_object", "id": "g_fox", "modelFile": "3d_assets/Fox.gltf", "pos": [-1.5, 0, 0], "target_height": 1.0, "activeClipIndex": 1},
            {"action": "add_object", "id": "g_toy", "modelFile": "toy.glb", "pos": [1.8, 0, 0], "target_height": 1.6},
            {"action": "add_object", "id": "g_sun", "object_type": "light_sun", "pos": [5, 8, 6], "look_at": [0, 0, 0], "intensity": 1.2, "castShadow": True},
            {"action": "add_object", "id": "g_amb", "object_type": "light_ambient", "intensity": 0.35},
        ] + _cam("g_fox"),
    },
}


async def build(name, recipe):
    from aiohttp import ClientSession
    from u2_editor_check import CDP, post
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl
    from rt3dvp.rt_vp import render_request as rr

    data = tempfile.mkdtemp(prefix="rtvp_golden_")
    os.symlink(os.path.abspath(os.path.join(PLUGIN, "..", "..", "input")), os.path.join(data, "input"))
    host = sa.StandaloneHost(data_root=data)
    project = ProjectStore(host.projects_dir())
    project.new(name)
    srv = sa.StandaloneServer(host, project=project).start()
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_golden_chrome_")
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [srv.base_url + "/studio"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    loop = asyncio.get_running_loop()
    try:
        async with ClientSession() as http:
            target = None
            for _ in range(150):
                try:
                    async with http.get(f"http://127.0.0.1:{port}/json") as r:
                        target = next((t for t in await r.json() if t.get("type") == "page" and "/studio" in t.get("url", "")), None)
                    if target:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with http.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(http, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                for _ in range(120):
                    if await cdp.ev("!!(app && app.isReadyForSync)") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2.0)
                res = await loop.run_in_executor(None, post, srv.base_url, "/rt_3d_vp/live_command", {"ops": recipe["ops"], "timeout": 180})
                print(name, "ops:", res.get("status"), [o.get("action") + ("(skipped)" if o.get("skipped") else "") for o in res.get("applied_ops") or []])
                for _ in range(240):
                    if await cdp.ev("((app._pendingModelLoads?.size || 0) + (app._loadingUrls?.size || 0))") == 0:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2.0)
                scene = await cdp.ev("JSON.parse(app.exportSceneJSON())")
                exc = [e for e in cdp.events if e["kind"] == "exception"]
                rt.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        srv.stop()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(data, ignore_errors=True)
    if exc:
        raise RuntimeError(f"editor exceptions while building {name}: {exc[:3]}")
    stage = rr.prepare_stage_output(scene)
    request = rr.build_render_request(stage, "GCam", None, 640, 360)
    request.pop("request_id", None)
    out = os.path.join(HERE, "golden", name)
    os.makedirs(out, exist_ok=True)
    for fn, obj in (("scene.json", scene), ("stage.json", stage), ("request.json", request)):
        with open(os.path.join(out, fn), "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
    with open(os.path.join(out, "source.json"), "w", encoding="utf-8") as f:
        json.dump({"built_from": "agent ops (make_golden_from_ops.py)", "three": "default", "recipe": name, "ops": recipe["ops"],
                   "shot": "GCam", "note": recipe["note"], "extracted_at": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False, indent=1)
    print(f"golden '{name}': {len(stage.get('objects') or [])} objects -> {out}")


def main():
    import rtvp
    rtvp._load_plugin_package()
    names = sys.argv[1:] or list(RECIPES)
    for n in names:
        asyncio.run(build(n, RECIPES[n]))


if __name__ == "__main__":
    main()
