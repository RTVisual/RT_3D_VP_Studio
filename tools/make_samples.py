#!/usr/bin/env python3
"""Build the sample projects in samples/ from agent ops, in the real editor (headless Chrome, standalone studio).

Every recipe below is a list of the same ops an agent sends (rt_apply_stage_ops). The editor applies them, the scene
is exported and written as samples/<key>.rtvp.json (a normal project document plus a "sample" block with the title,
description and a short walkthrough). `rtvp samples <key>` / the studio's 打开 list copy one into the projects folder.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tools/make_samples.py            # all
    venv/bin/python custom_nodes/RT_3D_VP_Studio/tools/make_samples.py quickstart
    venv/bin/python custom_nodes/RT_3D_VP_Studio/tools/make_samples.py --names blockout_desert   # list object names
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
PLUGIN = os.path.abspath(os.path.join(HERE, ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, os.path.join(PLUGIN, "tests", "regress"))

T = {"action": "set_timeline", "fps": 24, "width": 1280, "height": 720}

RECIPES = {
    "quickstart": {
        "title": "快速上手：两个镜头",
        "description": "几个基本体、一个 1.8 米的人物比例尺、黄昏天空和材质；一个环绕的全景镜头接一个推近的近景镜头。",
        "walkthrough": [
            "打开后按空格播放，时间线上能看到两段镜头：CamWide（0–47 帧）和 CamClose（48–95 帧）。",
            "点“渲染镜头”，镜头选“全部镜头”，画质选“草稿”，宽度 640，开始渲染；完成后打开对比页看全片和每个镜头。",
            "选中球，在检视面板把材质换成“镜面金属”；工具栏的“环境”换成“白天”，再渲染一次比较。",
            "在对话里让 Claude 加一个镜头或换个运镜，比如“CamClose 改成从左往右横移”。",
            "要生成时打开“生成”面板，选镜头、选这次出片和模型；本地模型需要先点顶栏的“启动 ComfyUI”。",
        ],
        "ops": [
            {**T, "total_frames": 96},
            {"action": "set_studio_lighting", "enabled": False},
            {"action": "add_object", "id": "ground", "name": "Ground", "object_type": "plane", "size": 30, "color": "#b8a27e", "material": "sand"},
            {"action": "add_object", "id": "crate", "name": "Crate", "object_type": "cube", "pos": [-2.2, 0.5, 0.2], "rot": [0, 20, 0], "color": "#8a6440", "material": "wood"},
            {"action": "add_object", "id": "ball", "name": "Ball", "object_type": "sphere", "pos": [0, 1, 1.2], "radius": 1, "color": "#2f6fd0", "material": "painted_metal"},
            {"action": "add_object", "id": "pillar", "name": "Pillar", "object_type": "cylinder", "pos": [2.3, 1.25, -1.2], "radius": 0.6, "height": 2.5, "color": "#9a9a94", "material": "concrete"},
            {"action": "add_object", "id": "person", "name": "Person", "object_type": "blockout_human_180", "pos": [-1.7, 0, 2.4], "rot": [0, 20, 0]},
            {"action": "add_object", "id": "sun", "name": "Sun", "object_type": "light_sun", "pos": [-8, 6, -6], "look_at": [0, 0, 0], "intensity": 1.6, "castShadow": True, "color": "#ffc98f"},
            {"action": "add_object", "id": "fill", "name": "Fill", "object_type": "light_ambient", "intensity": 0.25, "color": "#ffffff"},
            {"action": "set_environment", "preset": "dusk"},
            {"action": "add_camera", "id": "cam_wide", "name": "CamWide", "pos": [8, 3.4, 9], "fov": 40, "aimMode": "look_at", "target": "ball"},
            {"action": "add_curve", "id": "curve_wide", "name": "OrbitPath", "controlPoints": [[8, 3.4, 9], [0, 4, 11], [-8, 3.4, 8]],
             "startFrame": 0, "endFrame": 47, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_wide", "target": "cam_wide"},
            {"action": "add_camera", "id": "cam_close", "name": "CamClose", "pos": [3.4, 1.5, 6.2], "fov": 30, "aimMode": "look_at", "target": "ball"},
            {"action": "add_curve", "id": "curve_close", "name": "PushIn", "controlPoints": [[3.4, 1.5, 6.2], [2.9, 1.45, 5.3], [2.4, 1.4, 4.5]],
             "startFrame": 48, "endFrame": 95, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_close", "target": "cam_close"},
            {"action": "add_shot", "name": "CamWide", "camera": "CamWide", "start": 0, "end": 48},
            {"action": "add_shot", "name": "CamClose", "camera": "CamClose", "start": 48, "end": 96},
        ],
    },
    "desert_crane": {
        "title": "沙漠：升降大全景接低机位",
        "description": "沙漠沙丘整景，白天天空，沙和岩石材质；摇臂从低处升起的大全景，接一个贴地的低机位横移，前景是一辆轿车比例尺。",
        "walkthrough": [
            "这是一个“整景简模 + 比例尺”的例子：整景只是体块，车用来让 AI 和你判断尺度。",
            "CraneUp 演示摇臂升起，TrackLow 演示贴地横移，两段在 Shot Edit 里首尾相接。",
            "让 Claude 把环境改成“黄昏”，或者把车的材质改成“镜面金属”，再渲染一次比较。",
        ],
        "ops": [
            {**T, "total_frames": 120},
            {"action": "set_studio_lighting", "enabled": False},
            {"action": "add_object", "id": "desert", "name": "Desert", "object_type": "blockout_desert", "pos": [0, 0, 0], "material": "sand"},
            {"action": "add_object", "id": "car", "name": "Car", "object_type": "blockout_car", "pos": [2, 0, 6], "rot": [0, 35, 0], "color": "#b0301e", "material": "painted_metal"},
            {"action": "add_object", "id": "sun", "name": "Sun", "object_type": "light_sun", "pos": [20, 30, 10], "look_at": [0, 0, 0], "intensity": 2.0, "castShadow": True, "color": "#fff1dc"},
            {"action": "add_object", "id": "fill", "name": "Fill", "object_type": "light_ambient", "intensity": 0.3, "color": "#ffffff"},
            {"action": "set_environment", "preset": "day"},
            {"action": "add_camera", "id": "cam_crane", "name": "CraneUp", "pos": [-6, 1.2, 18], "fov": 45, "aimMode": "look_at", "target": "car"},
            {"action": "add_curve", "id": "curve_crane", "name": "Crane", "controlPoints": [[-6, 1.2, 18], [-8, 6, 22], [-10, 14, 26]],
             "startFrame": 0, "endFrame": 59, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_crane", "target": "cam_crane"},
            {"action": "add_camera", "id": "cam_low", "name": "TrackLow", "pos": [-3, 0.4, 10], "fov": 32, "aimMode": "look_at", "target": "car"},
            {"action": "add_curve", "id": "curve_low", "name": "Track", "controlPoints": [[-3, 0.4, 10], [1, 0.4, 11], [6, 0.4, 10.5]],
             "startFrame": 60, "endFrame": 119, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_low", "target": "cam_low"},
            {"action": "add_shot", "name": "CraneUp", "camera": "CraneUp", "start": 0, "end": 60},
            {"action": "add_shot", "name": "TrackLow", "camera": "TrackLow", "start": 60, "end": 120},
        ],
    },
    "living_room": {
        "title": "客厅：推镜和过肩",
        "description": "客厅整景和一个人物比例尺，阴天柔光加一盏台灯；先推向人物，再切到一个固定的近景。",
        "walkthrough": [
            "室内场景用“阴天”环境加点光源，比纯工作室灯更接近真实室内。",
            "DollyIn 是沿曲线推进，Closeup 是固定机位，适合拿去做首尾帧视频。",
            "整景简模是一个整体物体；要给家具分别上材质，可以用基本体自己搭，或者导入拆分好的模型，再让 Claude 用 set_material 按名字批量设置。",
        ],
        "ops": [
            {**T, "total_frames": 96},
            {"action": "set_studio_lighting", "enabled": False},
            {"action": "add_object", "id": "room", "name": "Room", "object_type": "blockout_living_room", "pos": [0, 0, 0]},
            {"action": "add_object", "id": "person", "name": "Person", "object_type": "blockout_human_180", "pos": [0.3, 0, -0.4], "rot": [0, 160, 0]},
            {"action": "add_object", "id": "lamp", "name": "Lamp", "object_type": "light_point", "pos": [1.6, 1.6, -1.4], "intensity": 2.2, "distance": 6, "color": "#ffcf8a"},
            {"action": "add_object", "id": "sky_fill", "name": "WindowLight", "object_type": "light_sun", "pos": [-6, 5, 4], "look_at": [0, 0, 0], "intensity": 0.8, "castShadow": True, "color": "#dfe8ff"},
            {"action": "set_environment", "preset": "overcast"},
            {"action": "add_camera", "id": "cam_dolly", "name": "DollyIn", "pos": [0.8, 1.55, 2.8], "fov": 42, "aimMode": "look_at", "target": "person"},
            {"action": "add_curve", "id": "curve_dolly", "name": "Dolly", "controlPoints": [[0.8, 1.55, 2.8], [0.65, 1.55, 2.2], [0.55, 1.55, 1.6]],
             "startFrame": 0, "endFrame": 47, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_dolly", "target": "cam_dolly"},
            {"action": "add_camera", "id": "cam_close", "name": "Closeup", "pos": [1.5, 1.45, 1.1], "fov": 38, "aimMode": "look_at", "target": "person"},
            {"action": "add_shot", "name": "DollyIn", "camera": "DollyIn", "start": 0, "end": 48},
            {"action": "add_shot", "name": "Closeup", "camera": "Closeup", "start": 48, "end": 96},
        ],
    },
    "cyber_night": {
        "title": "赛博城市夜景：俯冲",
        "description": "赛博城市整景，夜晚环境和几盏彩色点光；摄像机从高处俯冲进街道，接一个仰拍的机甲比例尺。",
        "walkthrough": [
            "夜景主要靠彩色点光源，环境只提供很暗的天空和雾。",
            "DiveIn 是长曲线俯冲，LookUp 是低角度仰拍机甲，用来表现尺度。",
            "渲染时画质选“胶片”或“路径追踪”，彩色灯光的效果最明显。",
        ],
        "ops": [
            {**T, "total_frames": 120},
            {"action": "set_studio_lighting", "enabled": False},
            {"action": "add_object", "id": "city", "name": "City", "object_type": "blockout_cyber_city", "pos": [0, 0, 0]},
            {"action": "add_object", "id": "mecha", "name": "Mecha", "object_type": "blockout_mecha_400", "pos": [0, 0, 4], "rot": [0, 180, 0], "color": "#5a6270", "material": "brushed_metal"},
            {"action": "add_object", "id": "neon_a", "name": "NeonMagenta", "object_type": "light_point", "pos": [-5, 4, 2], "intensity": 6, "distance": 18, "color": "#ff2fb4"},
            {"action": "add_object", "id": "neon_b", "name": "NeonCyan", "object_type": "light_point", "pos": [5, 5, 6], "intensity": 6, "distance": 18, "color": "#22e0ff"},
            {"action": "add_object", "id": "moon", "name": "Moon", "object_type": "light_sun", "pos": [-20, 30, -10], "look_at": [0, 0, 0], "intensity": 0.35, "color": "#9fb4ff"},
            {"action": "set_environment", "preset": "night"},
            {"action": "add_camera", "id": "cam_dive", "name": "DiveIn", "pos": [24, 26, 30], "fov": 50, "aimMode": "look_at", "target": "mecha"},
            {"action": "add_curve", "id": "curve_dive", "name": "Dive", "controlPoints": [[24, 26, 30], [12, 12, 22], [4, 3, 16]],
             "startFrame": 0, "endFrame": 59, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_dive", "target": "cam_dive"},
            {"action": "add_camera", "id": "cam_up", "name": "LookUp", "pos": [1.5, 0.5, 9], "fov": 36, "aimMode": "look_at", "target": "mecha"},
            {"action": "add_curve", "id": "curve_up", "name": "Arc", "controlPoints": [[1.5, 0.5, 9], [-1, 0.6, 9.2], [-3, 0.7, 8.6]],
             "startFrame": 60, "endFrame": 119, "facePath": False},
            {"action": "bind_curve", "curveId": "curve_up", "target": "cam_up"},
            {"action": "add_shot", "name": "DiveIn", "camera": "DiveIn", "start": 0, "end": 60},
            {"action": "add_shot", "name": "LookUp", "camera": "LookUp", "start": 60, "end": 120},
        ],
    },
}


async def run_in_editor(ops, after=None):
    """Fresh standalone studio + headless editor; apply ops; -> (exported scene, op results, extra)."""
    from aiohttp import ClientSession
    from u2_editor_check import CDP, post
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl

    data = tempfile.mkdtemp(prefix="rtvp_samples_")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    host = sa.StandaloneHost(data_root=data)
    project = ProjectStore(host.projects_dir())
    project.new("sample")
    srv = sa.StandaloneServer(host, project=project).start()
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_samples_chrome_")
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [srv.base_url + "/studio"], stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, env=hl._gl_env("gpu"))
    loop = asyncio.get_running_loop()
    extra = None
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
                    if await cdp.ev("!!(window.app && app.isReadyForSync)") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2.0)
                res = await loop.run_in_executor(None, post, srv.base_url, "/rt_3d_vp/live_command", {"ops": ops, "timeout": 180})
                await asyncio.sleep(2.0)
                if after:
                    extra = await cdp.ev(after)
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
        raise RuntimeError(f"editor exceptions: {exc[:3]}")
    return scene, res, extra


def build(key, recipe):
    from rt3dvp.rt_vp.standalone import _plugin_version
    scene, res, _ = asyncio.run(run_in_editor(recipe["ops"]))
    bad = [o for o in res.get("applied_ops") or [] if o.get("skipped") or o.get("error")]
    if res.get("status") != "ok" or bad:
        raise RuntimeError(f"{key}: ops failed: {res.get('status')} {bad[:3]}")
    shots = scene.get("camera_shots") or []
    scene.setdefault("meta", {}).pop("rtvp_project", None)
    doc = {"schema": "rtvp-project/1", "name": key, "revision": 1, "plugin_version": _plugin_version(),
           "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "modified_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
           "source": {"sample": key},
           "sample": {"title": recipe["title"], "description": recipe["description"], "walkthrough": recipe["walkthrough"],
                      "ops": recipe["ops"]},
           "scene": scene}
    out = os.path.join(PLUGIN, "samples", f"{key}.rtvp.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    print(f"sample '{key}': {len(scene.get('objects') or [])} objects, {len(shots)} shots, "
          f"{os.path.getsize(out) // 1024} KB -> {out}")


def main():
    import rtvp
    rtvp._load_plugin_package()
    args = sys.argv[1:]
    if args[:1] == ["--names"]:
        ops = [{"action": "add_object", "id": "probe", "object_type": args[1]}]
        scene, _, _ = asyncio.run(run_in_editor(ops))
        names = sorted({(o.get("name") or o.get("id")) for o in scene.get("objects") or []})
        print(len(names), "objects:", ", ".join(names))
        return
    for k in args or list(RECIPES):
        build(k, RECIPES[k])


if __name__ == "__main__":
    main()
