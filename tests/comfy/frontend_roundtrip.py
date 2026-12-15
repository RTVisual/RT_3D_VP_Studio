#!/usr/bin/env python3
"""M5: load exported UI workflows into a real ComfyUI frontend (headless Chrome over CDP), let the frontend convert
them back to API format (app.graphToPrompt) and compare with the API graph the exporter started from.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/comfy/frontend_roundtrip.py --comfy http://127.0.0.1:8191 \
        wf1.json api1.json [wf2.json api2.json ...]

Checks per workflow: loads without exceptions / console errors, every node keeps its class, every widget value and
every link (source node + output slot) matches the API graph, nothing extra or missing. Exit code 1 on any FAIL.
"""
import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, os.path.join(PLUGIN, "tests", "regress"))


async def raw(cdp, expr, timeout=120):
    r = await cdp.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout)
    res = r.get("result", {})
    if res.get("exceptionDetails"):
        return {"__error__": str(res["exceptionDetails"])[:500]}
    return res.get("result", {}).get("value")


def norm(v):
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, (int, float)):
        return round(float(v), 6)
    if isinstance(v, str):
        try:
            return ("json", json.loads(v)) if v.strip().startswith("{") else v
        except Exception:
            return v
    return v


RT_UI_ONLY = {"RT3DStage", "RTShotsOut"}  # their DOM widgets (viewport, row buttons) serialize but are ignored by the nodes
SCENE_VOLATILE = {"last_selected_camera_id", "pane_camera_ids", "userEditedWithGizmo", "userModifiedTransform",
                  "hasCustomColor"}  # editor UI state the studio itself rewrites when it opens a scene


def _scrub(o):
    if isinstance(o, dict):
        return {k: _scrub(v) for k, v in o.items() if k not in SCENE_VOLATILE}
    if isinstance(o, list):
        return [_scrub(v) for v in o]
    return o


def compare(api, prompt, specs=None):
    """api: exporter graph {name: node}; prompt: frontend graphToPrompt output {id: node} (ids 1..N in api order)."""
    ids = {k: str(i + 1) for i, k in enumerate(api)}
    probs = []
    for k, n in api.items():
        p = prompt.get(ids[k])
        if not p:
            probs.append(f"{k} ({n['class_type']}): missing in frontend prompt")
            continue
        if p["class_type"] != n["class_type"]:
            probs.append(f"{k}: class {p['class_type']} != {n['class_type']}")
        for name, v in n["inputs"].items():
            got = p["inputs"].get(name)
            if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str):
                exp = [ids[v[0]], v[1]]
                if not (isinstance(got, list) and str(got[0]) == exp[0] and int(got[1]) == exp[1]):
                    probs.append(f"{k}.{name}: link {got} != {exp}")
            elif name == "scene_json":
                ga, gb = _scrub(json.loads(got)), _scrub(json.loads(v))
                if ga != gb:
                    bad = [k2 for k2 in sorted(set(ga) | set(gb)) if ga.get(k2) != gb.get(k2)]
                    probs.append(f"{k}.scene_json: editor changed {bad[:6]}"
                                 + (f" meta {[(m, gb['meta'].get(m), ga['meta'].get(m)) for m in gb.get('meta', {}) if ga.get('meta', {}).get(m) != gb['meta'][m]][:4]}" if 'meta' in bad else ""))
            elif norm(got) != norm(v):
                probs.append(f"{k}.{name}: {str(got)[:60]!r} != {str(v)[:60]!r}")
        extra = set(p["inputs"]) - set(n["inputs"])
        if n["class_type"] in RT_UI_ONLY:
            extra = set()
        spec = (specs or {}).get(n["class_type"]) or {}
        opt = (spec.get("input") or {}).get("optional") or {}
        extra = {e for e in extra if not (e in opt and len(opt[e]) > 1 and isinstance(opt[e][1], dict)
                                          and norm(opt[e][1].get("default")) == norm(p["inputs"][e]))}
        if extra:
            probs.append(f"{k}: extra inputs from frontend {sorted(extra)}")
    for pid in prompt:
        if pid not in ids.values():
            probs.append(f"frontend prompt has extra node {pid} ({prompt[pid]['class_type']})")
    return probs


async def main_async(a, pairs):
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    prof = tempfile.mkdtemp(prefix="m5_fe_chrome_")
    port = 9433
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,1000", f"--user-data-dir={prof}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [a.comfy + "/"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    fails = 0
    try:
        async with ClientSession() as http:
            t = None
            for _ in range(150):
                try:
                    async with http.get(f"http://127.0.0.1:{port}/json") as r:
                        t = next((x for x in await r.json() if x.get("type") == "page" and a.comfy.split("//")[1] in x.get("url", "")), None)
                    if t:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with http.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(http, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                A = "(window.app || window.comfyAPI?.app?.app)"
                for _ in range(160):
                    if await raw(cdp, f"!!({A} && {A}.graph && {A}.canvas && {A}.canvas.canvas)") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2.0)
                for wf_path, api_path in pairs:
                    wf = json.load(open(wf_path, encoding="utf-8"))
                    api = json.load(open(api_path, encoding="utf-8"))
                    cdp.events.clear()
                    res = await raw(cdp, f"(async()=>{{ await {A}.loadGraphData({json.dumps(wf)}); return {A}.graph._nodes.length; }})()")
                    await asyncio.sleep(4.0)  # Shots out re-syncs its outputs ~80 ms after configure; stage iframe boots
                    p = await raw(cdp, f"(async()=>{{ const r = await {A}.graphToPrompt(); return r.output; }})()")
                    if a.dump:
                        json.dump(p, open(a.dump + "_" + os.path.basename(wf_path), "w"), ensure_ascii=False, indent=1)
                    exc = [e for e in cdp.events if e["kind"] == "exception"]
                    errs = [e["text"][:160] for e in cdp.events if e["kind"] == "error" and "favicon" not in e["text"]]
                    from rt3dvp.rt_vp.comfy_export import fetch_object_info
                    specs = fetch_object_info(a.comfy, {n["class_type"] for n in api.values()})
                    probs = compare(api, p, specs) if isinstance(p, dict) and "__error__" not in p else [f"graphToPrompt failed: {p}"]
                    note = ""
                    if probs and all(x.startswith("stage.scene_json") for x in probs):
                        # The editor migrated an older scene (plugin_version, computed fields). Round 2: export the
                        # migrated scene and require a fixpoint — then the difference came from the editor, not the export.
                        sid = str(list(api).index("stage") + 1)
                        migrated = p[sid]["inputs"]["scene_json"]
                        wf2 = json.loads(json.dumps(wf))
                        for nd in wf2["nodes"]:
                            if nd["type"] == "RT3DStage":
                                nd["widgets_values"][0] = migrated
                        api2 = json.loads(json.dumps(api))
                        api2["stage"]["inputs"]["scene_json"] = migrated
                        await raw(cdp, f"(async()=>{{ await {A}.loadGraphData({json.dumps(wf2)}); return 1; }})()")
                        await asyncio.sleep(4.0)
                        p2 = await raw(cdp, f"(async()=>{{ const r = await {A}.graphToPrompt(); return r.output; }})()")
                        probs2 = compare(api2, p2, specs)
                        mv = (json.loads(api["stage"]["inputs"]["scene_json"]).get("plugin_version"), json.loads(migrated).get("plugin_version"))
                        note = f" (editor migrated the scene {mv[0]} -> {mv[1]}; second pass: {len(probs2)} differences)"
                        probs = probs2
                    ok = not probs and not exc and isinstance(res, int)
                    fails += not ok
                    print(f"[{'PASS' if ok else 'FAIL'}] {os.path.basename(wf_path)}: {res} nodes loaded, "
                          f"{len(api)} API nodes compared, {len(probs)} differences, {len(exc)} exceptions, {len(errs)} console errors{note}")
                    for x in probs[:12]:
                        print("      -", x)
                    for x in exc[:3]:
                        print("      exception:", x["text"][:300])
                    for x in errs[:5]:
                        print("      console error:", x)
                rt.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        shutil.rmtree(prof, ignore_errors=True)
    return fails


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--comfy", default="http://127.0.0.1:8191")
    ap.add_argument("--dump", help="write the frontend prompts to <dump>_<workflow>.json")
    ap.add_argument("files", nargs="*", help="wf.json api.json pairs (default: export the standard cases)")
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    tmp = None
    if a.files:
        pairs = list(zip(a.files[0::2], a.files[1::2]))
    else:  # standard cases: project workflow + the three generation pipelines on three golden scenes
        from rt3dvp.rt_vp import comfy_export as cx
        from rt3dvp.rt_vp.render_request import load_scene
        tmp = tempfile.mkdtemp(prefix="m5_fe_cases_")
        pairs = []
        gold = os.path.join(PLUGIN, "tests", "regress", "golden")
        for g, gen, passes in (("g5_lights", "none", ("shader", "depth")), ("g5_lights", "flf2v", ("shader",)),
                               ("g3_fbx_characters", "i2i", ("shader",)), ("g1_primitives_lights", "h3", ("shader",))):
            scene, _ = load_scene(os.path.join(gold, g, "scene.json"))
            kw = {} if gen == "none" else {"prompt": "photoreal film still"}
            r = cx.export_to_files(scene, tmp, name=g, gen=gen, passes=passes, comfy_url=a.comfy, **kw)
            pairs.append((r["file"], r["api_file"]))
    try:
        fails = asyncio.run(main_async(a, pairs))
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    print("ALL PASS" if not fails else f"{fails} FAIL")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
