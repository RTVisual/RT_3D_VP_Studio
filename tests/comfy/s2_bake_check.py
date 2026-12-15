#!/usr/bin/env python3
"""S2 (0.8.2): bake what the ComfyUI graph adds to a 🏛️3D Stage into the project (rt_vp/bake.py).

Kernel (always):
  graph      stage B gets stage_in from stage A (desert sample), a 🎥Camera Control packet on its first shot, a time set
  problem    the scene the ComfyUI editor saves still flags the upstream items: without the graph they are purged
  bake       -> plain objects / cameras / shots with "baked" markers, packet kept per port, time set in meta
  render     standalone render of the baked scene == render of the live stage_out (shader + depth, byte-identical)
  return     back in ComfyUI with the inputs connected: no doubled objects / cameras / shots; upstream changes win;
             the connected Camera Control replaces the baked packet; with the inputs gone the baked data stays
  studio     opening the ComfyUI-saved scene in the studio bakes it (report), the editor keeps the markers on export
ComfyUI (--comfy URL --data X, a ComfyUI whose user folder is X/user):
  route      POST /rt_3d_vp/project/link/bake from the scene; after running the graph, from the node's last stage_out

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/comfy/s2_bake_check.py [--comfy http://127.0.0.1:8191 --data X]
"""
import argparse
import asyncio
import copy
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, os.path.join(PLUGIN, "tests", "regress"))
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def http(method, url, body=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}


CC = {"motion_script": "orbit", "target": {"id": "ball", "name": "Ball", "pos": [0, 1, 1.2]}, "target_id": "ball",
      "target_name": "Ball", "target_pos": [0, 1, 1.2], "strength": 1, "speed": 1, "channels": {},
      "value_override": False, "motion_override": False, "node_id": "77"}
TIME = {"start": 0, "end": 72, "fps": 30, "width": 960, "height": 540}


def ids(lst):
    return [o.get("id") for o in lst or [] if isinstance(o, dict)]


def comfy_saved_scene(B, out):
    """What the ComfyUI editor exports for node B while the graph is connected: B + flagged upstream items + packets."""
    sc = copy.deepcopy(B)
    have = set(ids(sc["objects"]))
    for o in out["all_objects"]:
        if o.get("isFromSceneIn") and o["id"] not in have:
            sc["objects"].append(copy.deepcopy(o))
    up = [copy.deepcopy(s) for s in out["all_camera_shots"] if s.get("isFromStageIn")]
    loc = {s["id"]: s for s in out["all_camera_shots"] if not s.get("isFromStageIn")}
    for s in sc["camera_shots"]:
        if s["id"] in loc and loc[s["id"]].get("embeddedControlPackets"):
            s["embeddedControlPackets"] = copy.deepcopy(loc[s["id"]]["embeddedControlPackets"])
    sc["camera_shots"] = up + sc["camera_shots"]
    return sc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--comfy")
    ap.add_argument("--data", help="folder whose user/ is the ComfyUI's user folder (projects in user/rtvp_projects)")
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import bake as bk
    from rt3dvp.rt_vp.stage import StageBuilder
    from rt3dvp.rt_vp.render_request import prepare_stage_output, build_render_request

    def stage(scene, **inp):
        return StageBuilder().build_stage(scene_json=json.dumps(scene), **inp)[1]

    A = json.load(open(os.path.join(PLUGIN, "samples", "desert_crane.rtvp.json")))["scene"]
    B = json.load(open(os.path.join(PLUGIN, "samples", "quickstart.rtvp.json")))["scene"]
    B["camera_shots"][0]["appliedPorts"] = ["camera_control"]
    A_out = stage(A)
    graph = {"stage_in": A_out, "camera_control": CC, "time date": TIME}
    out = stage(B, **graph)
    up_objs = [o for o in out["all_objects"] if o.get("isFromSceneIn")]
    up_shots = [s for s in out["all_camera_shots"] if s.get("isFromStageIn")]
    check("graph adds stage_in objects, cameras, upstream shots, a packet and the time set",
          len(up_objs) == 4 and len(up_shots) == 2 and out["all_camera_shots"][2]["embeddedControlPackets"][0]["motion_script"] == "orbit"
          and out["time_data"]["fps"] == 30, f"{len(up_objs)} objects, {len(up_shots)} upstream shots")

    saved = comfy_saved_scene(B, out)
    lost = prepare_stage_output(saved)
    check("without the graph the flagged upstream items are purged (the S2 problem)",
          bk.needs_bake(saved) and not any(o.get("isFromSceneIn") for o in lost["all_objects"])
          and "desert" not in ids(lost["all_objects"]))

    baked, rep = bk.bake(saved, out, node="comfyui#5")
    flags = [o["id"] for o in baked["objects"] if o.get("isFromSceneIn") or o.get("isExternalConnected")]
    check("bake: plain objects + cameras with markers, upstream shots, packet, time",
          not flags and rep["cameras"] == 2 and rep["shots"] == 2 and rep["packets"] == 1 and rep["time"]
          and all(o.get("baked", {}).get("from") == "stage_in" for o in baked["objects"] if o["id"] in ids(up_objs))
          and baked["meta"]["fps"] == 30 and baked["meta"]["rtvp_baked"]["node"] == "comfyui#5",
          json.dumps({k: rep[k] for k in ("objects", "cameras", "shots", "packets", "time", "source")}))
    st_b = prepare_stage_output(baked)
    check("standalone stage of the baked scene keeps everything the graph added",
          set(ids(up_objs)) <= set(ids(st_b["all_objects"])) and len(st_b["all_camera_shots"]) == len(out["all_camera_shots"])
          and st_b["time_data"] == out["time_data"]
          and [p["motion_script"] for p in st_b["all_camera_shots"][2]["embeddedControlPackets"]] == ["orbit"])
    again, rep2 = bk.bake(baked)
    check("baking twice changes nothing", not bk.needs_bake(baked) and rep2["objects"] == rep2["shots"] == 0)

    # ---- back in ComfyUI with the inputs connected
    back = stage(baked, **graph)
    all_ids = ids(back["all_objects"])
    shot_ids = ids(back["all_camera_shots"])
    check("return with inputs connected: no doubled objects / cameras / shots",
          len(all_ids) == len(set(all_ids)) == len(ids(out["all_objects"])) and len(shot_ids) == len(set(shot_ids)) == len(out["all_camera_shots"])
          and not any(str(i).startswith("up_cam_stage_in_") for i in all_ids), f"{len(all_ids)} objects, {len(shot_ids)} shots")
    A2 = copy.deepcopy(A)
    next(o for o in A2["objects"] if o["id"] == "car")["pos"] = [9, 0, 9]
    back2 = stage(baked, **{**graph, "stage_in": stage(A2)})
    car = next(o for o in back2["all_objects"] if o["id"] == "car")
    check("upstream changes win over the baked copy while connected", car["pos"] == [9, 0, 9], str(car["pos"]))
    cc2 = dict(CC, motion_script="dolly_in")
    back3 = stage(baked, **{**graph, "camera_control": cc2})
    pk = back3["all_camera_shots"][2]["embeddedControlPackets"]
    check("the connected Camera Control replaces the baked packet", [p["motion_script"] for p in pk] == ["dolly_in"], str([p.get("motion_script") for p in pk]))

    # ---- render: baked standalone stage == live stage_out
    from rt3dvp.rt_vp import standalone as sa
    tmp = tempfile.mkdtemp(prefix="rtvp_s2_")
    srv = sa.StandaloneServer(sa.StandaloneHost(data_root=tmp)).start()
    try:
        import numpy as np
        from PIL import Image

        def frames(stage_d):
            st2 = json.loads(json.dumps(stage_d))
            req = build_render_request(st2, "CamWide", ["shader", "depth"], 320, 180)
            res = sa.render_shot(srv, st2, req, timeout=300, log=lambda *_: None)
            outd = os.path.join(tmp, f"r{time.time_ns()}")
            sa.write_outputs(res, req, st2, outd, video=False, log=lambda *_: None)
            return {p: [np.asarray(Image.open(f).convert("RGB"), dtype=np.int16) for f in sorted(glob.glob(f"{outd}/{p}/*.png"))]
                    for p in ("shader", "depth")}
        live, bak = frames(out), frames(st_b)
        d = {p: (max(int(np.abs(x - y).max()) for x, y in zip(live[p], bak[p])) if live[p] and len(live[p]) == len(bak[p]) else -1)
             for p in ("shader", "depth")}
        n = len(live["shader"])
        moved = int(np.abs(live["shader"][0] - live["shader"][-1]).max()) if n > 1 else 0
        check("render: baked scene in the studio == the live ComfyUI stage (orbit packet, time set)",
              d["shader"] == 0 and d["depth"] == 0 and moved > 0 and n > 1 and n == len(live["depth"]), f"diff {d}, {n} frames, moves {moved}")
    finally:
        srv.stop()

    # ---- studio: opening the ComfyUI-saved scene bakes it; the editor keeps the markers
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import project_link as pl
    pdir = os.path.join(tmp, "user", "rtvp_projects")
    os.makedirs(pdir, exist_ok=True)
    ppath = os.path.join(pdir, "s2.rtvp.json")
    pl.create(ppath, saved, name="s2")
    ps = ProjectStore(pdir)
    ps.open(ppath)
    snap = ps.snapshot()
    check("studio open bakes the ComfyUI-saved scene (report, unsaved)",
          snap["baked"] and snap["baked"]["cameras"] == 2 and snap["dirty"] and not bk.needs_bake(snap["scene"]),
          (snap["baked"] or {}).get("summary", ""))
    exported = asyncio.run(editor_roundtrip(snap["scene"], tmp))
    eo = {o["id"]: o for o in exported.get("objects") or []}
    es = {s["id"]: s for s in exported.get("camera_shots") or []}
    check("editor round trip keeps the baked markers on objects and shots",
          eo.get("desert", {}).get("baked", {}).get("from") == "stage_in"
          and any((s.get("baked") or {}).get("from") == "stage_in" for s in es.values()),
          f"desert baked={eo.get('desert', {}).get('baked')}, shots baked={[k for k, s in es.items() if s.get('baked')]}")

    # ---- ComfyUI route
    if a.comfy and a.data:
        C = a.comfy.rstrip("/")
        cdir = os.path.join(a.data, "user", "rtvp_projects")
        os.makedirs(cdir, exist_ok=True)
        name = f"s2check_{int(time.time())}"
        code, r = http("POST", C + "/rt_3d_vp/project/link/create", {"name": name, "scene": saved})
        f = r.get("file")
        holder = "comfy:test:5"
        code, r = http("POST", C + "/rt_3d_vp/project/link/bake", {"file": f, "holder": holder, "node_id": "nope"})
        _, sc = http("GET", C + f"/rt_3d_vp/project/link/scene?file={f}")
        check("route bake from the scene: written, flags gone, lock held by the caller",
              code == 200 and r.get("written") and r["report"]["source"] == "scene" and not bk.needs_bake(sc.get("scene"))
              and (sc.get("lock") or {}).get("holder") == holder, f"{code} {r.get('summary')}")
        code, r2 = http("POST", C + "/rt_3d_vp/project/link/bake", {"file": f, "holder": "someone:else"})
        check("route bake refuses while another editor holds the lock", code == 409 and r2.get("code") == "not_holder", str(code))
        http("POST", C + "/rt_3d_vp/project/link/lock", {"file": f, "holder": holder, "action": "release"})
        # run the graph: stage "up" (desert) -> stage "s2" linked to a fresh project with the plain B scene
        code, r = http("POST", C + "/rt_3d_vp/project/link/create", {"name": name + "_run", "scene": B})
        f2 = r.get("file")
        Bl = copy.deepcopy(B)
        Bl.setdefault("meta", {})["rtvp_project"] = {"file": f2, "revision": 1}
        api = {"up": {"class_type": "RT3DStage", "inputs": {"scene_json": json.dumps(A)}},
               "s2": {"class_type": "RT3DStage", "inputs": {"scene_json": json.dumps(Bl), "stage_in": ["up", 1]}}}
        code, q = http("POST", C + "/prompt", {"prompt": api})
        pid = q.get("prompt_id")
        for _ in range(120):
            _, h = http("GET", f"{C}/history/{pid}")
            if h and pid in h and h[pid].get("status", {}).get("completed") is not None:
                break
            time.sleep(0.5)
        code, r = http("POST", C + "/rt_3d_vp/project/link/bake", {"file": f2, "holder": holder, "node_id": "s2"})
        _, sc = http("GET", C + f"/rt_3d_vp/project/link/scene?file={f2}")
        so = {o["id"]: o for o in (sc.get("scene") or {}).get("objects") or []}
        check("route bake after running the graph uses the node's last stage_out",
              code == 200 and r["report"]["source"] == "stage_out" and r["report"]["executed_at"]
              and so.get("desert", {}).get("baked", {}).get("node") == "comfyui#s2" and r["report"]["shots"] == 2,
              f"{code} {r.get('summary')} {r.get('report', {}).get('source')}")
        http("POST", C + "/rt_3d_vp/project/link/lock", {"file": f2, "holder": holder, "action": "release"})
        for fn in (f, f2):
            for ext in ("", ".lock"):
                try:
                    os.remove(os.path.join(cdir, fn + ext))
                except OSError:
                    pass
    shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


async def editor_roundtrip(scene, tmp):
    """Load the scene into a real editor page (standalone studio, headless Chrome) and export it again."""
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl
    host = sa.StandaloneHost(data_root=os.path.join(tmp, "ed"))
    project = ProjectStore(host.projects_dir())
    project.new("rt", scene)
    srv = sa.StandaloneServer(host, project=project).start()
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_s2_chrome_")
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [srv.base_url + "/studio"], stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, env=hl._gl_env("gpu"))
    try:
        async with ClientSession() as http_s:
            target = None
            for _ in range(150):
                try:
                    async with http_s.get(f"http://127.0.0.1:{port}/json") as r:
                        target = next((t for t in await r.json() if t.get("type") == "page" and "/studio" in t.get("url", "")), None)
                    if target:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with http_s.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(http_s, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                for _ in range(120):
                    if await cdp.ev("!!(window.app && app.isReadyForSync && app.sceneManager.sceneObjects.has('desert'))") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(1.5)
                out = await cdp.ev("JSON.parse(app.exportSceneJSON())")
                rt.cancel()
                return out
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        srv.stop()
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    main()
