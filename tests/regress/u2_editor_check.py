#!/usr/bin/env python3
"""three.js upgrade U2/U4: editor-wide regression between two builds (default r186.1 vs r187.0, both with the compat
profile), driven over the Chrome DevTools Protocol.

For each build the same script runs in a fresh standalone studio (headless Chrome, GPU):
  ops        every stage op family through /rt_3d_vp/live_command (objects, lights, camera, curve, keyframes,
             shots, layers, timeline, studio lighting, viewport, normalize_scale, delete, undo/redo)
  imports    FBX (Z-up + Y-up), glTF (animated, textured), GLB, OBJ (generated); PLY + .splat Gaussian splats on the default build only
  animation  bone world positions of an imported character at several frames
  viewport   every display mode rendered to the editor canvas
  ui         gizmo, outliner, inspector, curve editor, quad layout (must not throw)
  preview    capture_preview, every pass
  thumbs     asset-browser thumbnails (blockout + model)
  export     exported scene document (file compatibility between builds)
then compares the two builds check by check and prints a table. Exit code 1 if any check fails.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/u2_editor_check.py [--out DIR]
"""
import argparse
import asyncio
import base64
import io
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)

IMPORTS = [  # (id, modelFile under input/, note)
    ("imp_ual_zup", "3d_assets/UAL1_Standard.fbx", "FBX Z-up character, 43 clips"),
    ("imp_walk", "3d_assets/Standard Walk.fbx", "FBX animation"),
    ("imp_test2", "3d_assets/test2.fbx", "FBX with ortho camera"),
    ("imp_fox", "3d_assets/Fox.gltf", "glTF animated + textured"),
    ("imp_mannequin_glb", "3d_assets/Mannequin_F.glb", "GLB character"),
    ("imp_toy_glb", "toy.glb", "large textured GLB"),
]
# Gaussian splats are checked on the default build only, after everything the two builds compare: on the r186 fallback
# a splat in this full scene freezes the page on the next load (a splat alone loads fine); r187 has no such problem
SPLAT_IMPORTS = [("imp_splat", "3d_assets/gsplat-potted-plant.splat"), ("imp_ply", "3d_assets/rt_solver_1_607c2c.ply")]

OPS_A = [
    {"action": "set_timeline", "total_frames": 48, "fps": 24, "width": 960, "height": 540},
    {"action": "add_object", "id": "u2_ground", "object_type": "plane", "size": 40, "color": "#8a7f6a"},
    {"action": "add_object", "id": "u2_cube", "object_type": "cube", "pos": [0, 0.5, 0], "color": "#3498db", "prompt": "blue crate"},
    {"action": "add_object", "id": "u2_sphere", "object_type": "sphere", "pos": [2, 1, 0], "radius": 1, "color": "#e74c3c"},
    {"action": "add_object", "id": "u2_cyl", "object_type": "cylinder", "pos": [-2, 1, 0], "radius": 0.5, "height": 2, "color": "#2ecc71"},
    {"action": "add_object", "id": "u2_tri", "object_type": "triangle", "pos": [0, 1, -3], "color": "#f1c40f"},
    {"action": "add_object", "id": "u2_char", "object_type": "character", "pos": [3, 0, 2], "rot": [0, 30, 0]},
    {"action": "add_object", "id": "u2_car", "object_type": "blockout_car", "pos": [-5, 0, 3]},
    {"action": "add_object", "id": "u2_pt", "object_type": "light_point", "pos": [0, 3, 2], "intensity": 2, "distance": 12, "color": "#ffb347"},
    {"action": "add_object", "id": "u2_spot", "object_type": "light_spot", "pos": [4, 5, 4], "look_at": [0, 0, 0], "intensity": 1.5, "distance": 20, "angle": 35, "penumbra": 0.3, "castShadow": True},
    {"action": "add_object", "id": "u2_sun", "object_type": "light_sun", "pos": [5, 8, 3], "look_at": [0, 0, 0], "intensity": 1.0, "castShadow": True},
    {"action": "add_object", "id": "u2_amb", "object_type": "light_ambient", "intensity": 0.3},
    {"action": "add_camera", "id": "u2_cam", "name": "U2Cam", "pos": [6, 3, 8], "look_at": [0, 1, 0], "fov": 40},
    {"action": "add_curve", "id": "u2_curve", "controlPoints": [[6, 3, 8], [0, 4, 9], [-6, 3, 8]], "startFrame": 0, "endFrame": 47},
    {"action": "bind_curve", "curveId": "u2_curve", "target": "u2_cam"},
    {"action": "set_keyframes", "target": "u2_cube", "keyframes": {"0": {"pos": [0, 0.5, 0]}, "47": {"pos": [0, 0.5, -4], "rot": [0, 90, 0]}}},
    {"action": "add_shot", "camera": "U2Cam", "start": 0, "end": 48},
    {"action": "assign_scene_layer", "layer": "Props", "objects": ["u2_cube", "u2_sphere"], "create": True},
    {"action": "set_studio_lighting", "enabled": False},
    {"action": "normalize_scale", "target": "u2_char", "target_height": 1.8},
]
OPS_B = [  # destructive / history ops, after the snapshot of OPS_A
    {"action": "add_object", "id": "u2_tmp", "object_type": "cube", "pos": [9, 0.5, 9]},
    {"action": "delete_object", "id": "u2_tmp"},
    {"action": "undo"},
    {"action": "redo"},
    {"action": "set_viewport", "layout": "quad"},
    {"action": "set_viewport", "layout": "single"},
]

OBJ_TEXT = "o tri\nv 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 3 4\nf 1 4 2\nf 2 4 3\n"

JS_PREFIX = "const w = document.getElementById('frame').contentWindow; const app = w.studioApp, THREE = w.THREE, sm = app.sceneManager;"

JS_RECORD_STATS = """
(ids) => ids.map((id) => {
  const r = sm.sceneObjects.get(id) || [...sm.sceneObjects.values()].find(x => x && x.data && (x.data.id === id || x.data.name === id));
  if (!r) return { id, missing: true };
  const m = r.rig || r.mesh || r.pointsMesh;
  if (!m) return { id, type: r.data.type, noMesh: true };
  m.updateMatrixWorld(true);
  const b = new THREE.Box3().setFromObject(m);
  let meshes = 0, tex = 0, mats = new Set(), cs = new Set(), verts = 0, bones = 0;
  m.traverse(o => {
    if (o.isMesh || o.isPoints) { meshes++; verts += o.geometry?.attributes?.position?.count || 0;
      for (const mt of (Array.isArray(o.material) ? o.material : [o.material])) { if (!mt) continue; mats.add(mt.type);
        for (const k of ['map', 'normalMap', 'emissiveMap', 'roughnessMap', 'metalnessMap']) if (mt[k]) { tex++; cs.add(String(mt[k].colorSpace ?? mt[k].encoding)); } } }
    if (o.isBone) bones++;
  });
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const splats = r.data.type === 'gaussian_splat' ? (r.data.splatCount ?? null) : null;
  return { id, type: r.data.type, splats, rot: [m.rotation.x, m.rotation.y, m.rotation.z].map(v => r3(v * 180 / Math.PI)),
           size: b.isEmpty() ? null : [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z].map(r3),
           meshes, verts, bones, materials: [...mats].sort(), textures: tex, colorSpaces: [...cs].sort(), clips: (r.clips || []).length };
})
"""


class CDP:
    def __init__(self, http, ws):
        self.http, self.ws, self.n, self.pending, self.events = http, ws, 0, {}, []

    async def reader(self):
        async for m in self.ws:
            d = json.loads(m.data)
            if "id" in d and d["id"] in self.pending:
                self.pending.pop(d["id"]).set_result(d)
                continue
            meth, p = d.get("method"), d.get("params", {})
            if meth == "Runtime.consoleAPICalled" and p.get("type") in ("error", "warning", "assert"):
                txt = " ".join(str(a.get("value", a.get("description", ""))) for a in p.get("args", []))
                self.events.append({"kind": p["type"], "text": txt[:400]})
            elif meth == "Runtime.exceptionThrown":
                ed = p.get("exceptionDetails", {})
                self.events.append({"kind": "exception", "text": (ed.get("exception", {}).get("description") or ed.get("text", ""))[:600]})

    async def send(self, method, params=None, timeout=120):
        self.n += 1
        fut = asyncio.get_running_loop().create_future()
        self.pending[self.n] = fut
        await self.ws.send_str(json.dumps({"id": self.n, "method": method, "params": params or {}}))
        return await asyncio.wait_for(fut, timeout)

    async def ev(self, body, timeout=120):
        """Evaluate `body` (an expression using w/app/THREE/sm) in the editor iframe; returns its JSON value."""
        expr = "(async () => { " + JS_PREFIX + " return (" + body + "); })()"
        r = await self.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout)
        res = r.get("result", {})
        if res.get("exceptionDetails"):
            ed = res["exceptionDetails"]
            return {"__error__": (ed.get("exception", {}).get("description") or ed.get("text"))[:400]}
        return res.get("result", {}).get("value")


def post(base, path, body, timeout=180):
    import urllib.request
    req = urllib.request.Request(base + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode() or "{}")
    except Exception as e:
        return {"status": "error", "message": str(e)}


def op_summary(res):
    out = []
    for o in (res or {}).get("applied_ops") or []:
        item = {k: o.get(k) for k in ("action", "id", "skipped", "reason") if o.get(k) is not None}
        if isinstance(o.get("world_size"), list):
            item["world_size"] = [round(float(v), 3) for v in o["world_size"]]
        out.append(item)
    r = {"status": (res or {}).get("status"), "ops": out, "warnings": (res or {}).get("warnings") or []}
    if (res or {}).get("status") != "ok":
        r["message"] = str((res or {}).get("message"))[:300]
    return r


def decode_png(data_url):
    if not isinstance(data_url, str) or "," not in data_url:
        return None
    return np.asarray(Image.open(io.BytesIO(base64.b64decode(data_url.split(",", 1)[1]))).convert("RGB"))


async def run_build(three, gl, data_dir, img_dir, log):
    from aiohttp import ClientSession
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl

    host = sa.StandaloneHost(data_root=data_dir)
    project = ProjectStore(host.projects_dir())
    project.new("u2_" + three)
    srv = sa.StandaloneServer(host, project=project).start()
    base = srv.base_url
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_u2_chrome_")
    url = f"{base}/studio" + f"?three={three}"
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}",
                             "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] + hl._gl_flags(gl) + [url],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    R = {"build": three}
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
                for _ in range(120):  # editor + agent channel up
                    ok = await cdp.ev("!!(app && app.isReadyForSync)")
                    info = await loop.run_in_executor(None, lambda: __import__("urllib.request").request.urlopen(base + "/rt_3d_vp/standalone/info").read())
                    if ok is True and json.loads(info).get("editors_connected"):
                        break
                    await asyncio.sleep(0.5)
                R["boot"] = await cdp.ev("({ revision: THREE.REVISION, compat: THREE.__rtCompat ? { problems: THREE.__rtCompat.problems, n: THREE.__rtCompat.applied.length } : null })")
                await asyncio.sleep(1.5)

                log(f"[{three}] ops A")
                R["ops_a"] = op_summary(await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command", {"ops": OPS_A, "timeout": 120}))
                await asyncio.sleep(2.0)
                R["prim_stats"] = await cdp.ev("(" + JS_RECORD_STATS + ")(['u2_ground','u2_cube','u2_sphere','u2_cyl','u2_tri','u2_char','u2_car'])")

                log(f"[{three}] imports")
                imp_res = {}
                for iid, mf, _note in IMPORTS:
                    imp_res[iid] = op_summary(await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command",
                                                                         {"ops": [{"action": "add_object", "id": iid, "modelFile": mf, "pos": [0, 0, -12]}], "timeout": 180}))
                R["import_ops"] = imp_res
                # wait for async loads to settle
                for _ in range(240):
                    pend = await cdp.ev("((app._pendingModelLoads?.size || 0) + (app._loadingUrls?.size || 0))")
                    if pend == 0:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(2.0)
                # OBJ from a generated File (no .obj asset on disk)
                R["obj_import"] = await cdp.ev(
                    "(async () => { const before = new Set(sm.sceneObjects.keys()); app.load3DModel(new w.File([" + json.dumps(OBJ_TEXT) + "], 'u2_tri.obj'), 'u2_tri.obj');"
                    " for (let i = 0; i < 100; i++) { await new Promise(r => setTimeout(r, 100)); const n = [...sm.sceneObjects.keys()].find(k => !before.has(k) && !sm.sceneObjects.get(k).parentId);"
                    " if (n) return (" + JS_RECORD_STATS + ")([n])[0]; } return { error: 'obj not loaded' }; })()")
                R["import_stats"] = await cdp.ev(
                    "(" + JS_RECORD_STATS + ")([...sm.sceneObjects.values()].filter(r => r && r.data && !r.parentId && (r.data.modelFile || r.data.modelUrl || r.data.type === 'gaussian_splat')).map(r => r.data.id))")
                R["failed_loads"] = await cdp.ev("[...(app._failedModelLoads?.values?.() || [])]")

                log(f"[{three}] animation")
                R["animation"] = await cdp.ev("""(() => {
                  const r = [...sm.sceneObjects.values()].find(x => x && x.data && !x.parentId && /UAL1_Standard/.test(x.data.modelFile || x.data.fileName || ''));
                  if (!r || !r.bones || !r.bones.length) return { error: 'no character' };
                  const names = r.bones.filter(b => b && b.isBone).map(b => b.name).sort().slice(0, 12);
                  const out = {};
                  for (const f of [0, 7, 19, 33]) {
                    app.updateModelAnimations(f, true);
                    const v = new THREE.Vector3();
                    out[f] = names.map(n => { const b = r.bones.find(x => x.name === n); b.updateMatrixWorld(true); b.getWorldPosition(v); return [v.x, v.y, v.z].map(q => Math.round(q * 1e4) / 1e4); });
                  }
                  return { clip: r.activeClip || null, bones: names, positions: out };
                })()""")

                log(f"[{three}] viewport modes")
                vp = {}
                for mode in ["shaded", "wireframe", "graybox", "checker", "color", "mask", "depth", "normal"]:
                    # the agent path: set_viewport display_mode (per-pane pass modes would override a direct switch)
                    await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command",
                                               {"ops": [{"action": "set_viewport", "display_mode": mode}], "timeout": 60})
                    await asyncio.sleep(0.4)
                    url_ = await cdp.ev("(() => { sm.renderNow(); return sm.renderer.domElement.toDataURL('image/png'); })()")
                    arr = decode_png(url_)
                    if arr is not None:
                        Image.fromarray(arr).save(os.path.join(img_dir, f"{three}_viewport_{mode}.png"))
                    vp[mode] = None if arr is None else list(arr.shape)
                await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command",
                                           {"ops": [{"action": "set_viewport", "display_mode": "shaded"}], "timeout": 60})
                R["viewport"] = vp

                log(f"[{three}] ui")
                R["ui"] = await cdp.ev("""(() => { const res = {};
                  const t = (k, f) => { try { f(); res[k] = 'ok'; } catch (e) { res[k] = 'ERROR ' + String(e && e.message || e).slice(0, 200); } };
                  t('gizmo', () => { app.gizmoManager?.attachToObject('u2_cube'); sm.renderNow(); app.gizmoManager?.detach?.(); });
                  t('outliner', () => app.updateOutliner());
                  t('inspector', () => { sm.selectedObjectId = 'u2_spot'; app.updateInspector(); sm.selectedObjectId = 'u2_cam'; app.updateInspector(); });
                  t('curve_editor', () => { app.curveEditor?.renderTabs?.(); app.curveEditor?.renderChannels?.(); app.curveEditor?.draw?.(); });
                  t('playback_seek', () => { for (const f of [0, 12, 24, 47]) { app.engine.currentFrame = f; app.updateModelAnimations?.(f, false); sm.renderNow(); } });
                  return res; })()""")
                R["ops_b"] = op_summary(await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command", {"ops": OPS_B, "timeout": 120}))
                R["undo_redo_state"] = await cdp.ev("({ tmp: sm.sceneObjects.has('u2_tmp'), cube: sm.sceneObjects.has('u2_cube') })")

                log(f"[{three}] preview")
                pv = await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command",
                                                {"ops": [{"action": "capture_preview", "camera": "U2Cam", "frame": 24,
                                                          "passes": ["shader", "color", "depth", "normal", "pose"], "width": 640, "height": 360}], "timeout": 180})
                files = (pv or {}).get("preview_files") or {}
                for k, fp in files.items():
                    try:
                        shutil.copyfile(fp, os.path.join(img_dir, f"{three}_preview_{k}.png"))
                    except Exception:
                        pass
                R["preview"] = sorted(files)

                log(f"[{three}] thumbnails")
                th = {}
                for key, asset in [("blockout_car", {"key": "blockout_car"}), ("fox", {"path": "3d_assets/Fox.gltf", "ext": "gltf"}),
                                   ("ual", {"path": "3d_assets/UAL1_Standard.fbx", "ext": "fbx"})]:
                    url_ = await cdp.ev(f"app._renderSingleAssetToDataURL({json.dumps(asset)})", timeout=60)
                    arr = decode_png(url_)
                    if arr is not None:
                        Image.fromarray(arr).save(os.path.join(img_dir, f"{three}_thumb_{key}.png"))
                    th[key] = None if arr is None else round(float(arr.mean()), 2)
                R["thumbs_mean"] = th

                log(f"[{three}] export")
                R["export"] = await cdp.ev("JSON.parse(app.exportSceneJSON())")
                n_events = len(cdp.events)  # the build comparison covers only what both builds ran
                if three != "r186":
                    log(f"[{three}] splats")
                    ops = {iid: op_summary(await loop.run_in_executor(None, post, base, "/rt_3d_vp/live_command",
                                                                      {"ops": [{"action": "add_object", "id": iid, "modelFile": mf, "pos": [0, 0, -12]}], "timeout": 120}))
                           for iid, mf in SPLAT_IMPORTS}
                    for _ in range(60):
                        if await cdp.ev("((app._pendingModelLoads?.size || 0) + (app._loadingUrls?.size || 0))", timeout=30) == 0:
                            break
                        await asyncio.sleep(0.5)
                    R["splat_errors"] = [e["text"][:200] for e in cdp.events[n_events:] if e["kind"] in ("error", "exception")]
                    R["splats"] = {"ops": ops, "stats": await cdp.ev("(" + JS_RECORD_STATS + ")(" + json.dumps([i for i, _ in SPLAT_IMPORTS]) + ")", timeout=30)}
                R["events"] = cdp.events[:n_events]
                rt.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        srv.stop()
        shutil.rmtree(profile, ignore_errors=True)
    return R


# ---------------------------------------------------------------------------- comparison
def psnr(a, b):
    if a.shape != b.shape:
        return 0.0
    mse = float(np.mean((a.astype(np.float64) - b.astype(np.float64)) ** 2))
    return 99.0 if mse == 0 else 10 * math.log10(255.0 ** 2 / mse)


import re
_GEN_ID = re.compile(r"^(shot|layer|curve|cam|obj|group|null|node)_\d{10,}(_\d+){0,2}$|^blob:")  # 0.8.4: shot ids carry a random suffix
_ENC = {"3000": "", "3001": "srgb"}  # old Texture.encoding constants -> colorSpace


def _norm(v):
    if isinstance(v, str):
        if _GEN_ID.match(v):
            return "<generated>"
        return _ENC.get(v, v)
    return v


def num_diff(x, y, path="", out=None, rel=1e-3, skip=(), names=("A", "B")):
    """Collect numeric/structural differences between two JSON values (generated ids / blob URLs ignored)."""
    out = [] if out is None else out
    if any(s in path for s in skip):
        return out
    x, y = _norm(x), _norm(y)
    if isinstance(x, list) and isinstance(y, list) and all(isinstance(v, str) for v in x + y):
        x, y = sorted(_norm(v) for v in x), sorted(_norm(v) for v in y)
    if isinstance(x, dict) and isinstance(y, dict):
        for k in sorted(set(x) | set(y)):
            if k not in x or k not in y:
                out.append(f"{path}.{k}: only in {names[0] if k in x else names[1]}")
            else:
                num_diff(x[k], y[k], f"{path}.{k}", out, rel, skip, names)
    elif isinstance(x, list) and isinstance(y, list):
        if len(x) != len(y):
            out.append(f"{path}: length {len(x)} vs {len(y)}")
        for i, (p, q) in enumerate(zip(x, y)):
            num_diff(p, q, f"{path}[{i}]", out, rel, skip, names)
    elif isinstance(x, (int, float)) and isinstance(y, (int, float)) and not isinstance(x, bool):
        if abs(x - y) > rel * max(1.0, abs(x)):
            out.append(f"{path}: {x} vs {y}")
    elif x != y:
        out.append(f"{path}: {str(x)[:60]!r} vs {str(y)[:60]!r}")
    return out


def compare(A, B, img_dir, na="r186", nb="r187"):
    """A = reference build `na`, B = candidate build `nb`."""
    rows = []

    def row(name, ok, detail):
        rows.append((name, "PASS" if ok else "FAIL", detail))

    exa = [e for e in A["events"] if e["kind"] == "exception"]
    exb = [e for e in B["events"] if e["kind"] == "exception"]
    row("boot / compat", not (B["boot"].get("compat") or {}).get("problems") and not exb,
        f"{na} exceptions {len(exa)}, {nb} exceptions {len(exb)}; compat {B['boot'].get('compat')}")
    wa = {e["text"][:90] for e in A["events"] if e["kind"] == "warning"}
    wb = {e["text"][:90] for e in B["events"] if e["kind"] == "warning"}
    row("console warnings", not (wb - wa), f"new in {nb}: {sorted(wb - wa)[:6]}; gone: {sorted(wa - wb)[:4]}")
    kind = lambda t: re.sub(r"(error:).*", r"\1", t, flags=re.S)[:90]  # same failure; message and stack (port, build dir) vary
    ea = {kind(e["text"]) for e in A["events"] if e["kind"] == "error" and "favicon" not in e["text"]}
    eb = {kind(e["text"]) for e in B["events"] if e["kind"] == "error" and "favicon" not in e["text"]}
    row("console errors", not (eb - ea), f"new in {nb}: {sorted(eb - ea)[:6]}")
    for k in ("ops_a", "ops_b", "import_ops"):
        d = num_diff(A[k], B[k], k)
        row(f"agent {k}", not d, "; ".join(d[:6]) or f"{len(json.dumps(A[k]))} bytes identical")
    for k in ("prim_stats", "import_stats", "obj_import", "failed_loads", "undo_redo_state", "ui", "preview", "viewport"):
        d = num_diff(A.get(k), B.get(k), k)
        row(k, not d, "; ".join(d[:6]) or "identical")
    d = num_diff(A["animation"], B["animation"], "animation", rel=1e-3)
    sp = B.get("splats") or {}
    # known, not about splats: the OBJ loaded from a generated File (never on the server) is re-fetched by name -> 404
    errs = [t for t in B.get("splat_errors") or [] if "u2_tri.obj" not in t]
    row(f"splats .splat + PLY ({nb} only)", not errs and len(sp.get("stats") or []) == len(SPLAT_IMPORTS) and all(
        st.get("type") == "gaussian_splat" and (st.get("splats") or 0) > 0 for st in sp.get("stats") or []),
        f"errors {errs[:3]}; " + str([(st.get("id"), st.get("splats")) for st in sp.get("stats") or []]))
    row("animation bones", not d, "; ".join(d[:4]) or f"{len((A['animation'] or {}).get('bones') or [])} bones x 4 frames identical (1e-3)")
    # images: viewport modes, previews, thumbnails
    for kind in ("viewport", "preview", "thumb"):
        worst, detail = 99.0, []
        cut = len(na) + 1
        for fa in sorted(f for f in os.listdir(img_dir) if f.startswith(f"{na}_{kind}_")):
            fb = nb + "_" + fa[cut:]
            if not os.path.exists(os.path.join(img_dir, fb)):
                detail.append(f"{fa[cut:]} missing in {nb}")
                worst = 0
                continue
            a = np.asarray(Image.open(os.path.join(img_dir, fa)).convert("RGB"))
            b = np.asarray(Image.open(os.path.join(img_dir, fb)).convert("RGB"))
            p = psnr(a, b)
            worst = min(worst, p)
            detail.append(f"{fa[cut:-4].replace(kind + '_', '')} {p:.1f}dB")
        row(f"images: {kind}", worst >= 30.0, ", ".join(detail))
    tm = num_diff(A["thumbs_mean"], B["thumbs_mean"], "thumbs_mean", rel=0.03)
    row("thumbnail brightness", not tm, "; ".join(tm) or str(A["thumbs_mean"]))
    # exported scene document (file compatibility)
    skip = ("plugin_version", "camera_shots", ".id", "rowId", "timestamp", "created", "_cache")
    d = num_diff(A["export"], B["export"], "scene", rel=1e-3, skip=skip)
    row("export (scene file)", not d, "; ".join(d[:8]) or "same document")
    return rows


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=os.path.join(HERE, "captures", "u2"))
    ap.add_argument("--gl", default="gpu", choices=["gpu", "swiftshader"])
    ap.add_argument("--builds", default="r186,r187", help="reference,candidate (default: r186.1 fallback vs r187.0 default)")
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    os.makedirs(a.out, exist_ok=True)
    img_dir = os.path.join(a.out, "images")
    shutil.rmtree(img_dir, ignore_errors=True)
    os.makedirs(img_dir)
    results = {}
    for three in a.builds.split(","):
        data = tempfile.mkdtemp(prefix="rtvp_u2_")
        comfy_input = os.path.abspath(os.path.join(PLUGIN, "..", "..", "input"))
        os.symlink(comfy_input, os.path.join(data, "input"))
        t0 = time.time()
        try:
            results[three] = asyncio.run(run_build(three, a.gl, data, img_dir, lambda m: print(m, flush=True)))
        finally:
            shutil.rmtree(data, ignore_errors=True)
        print(f"[{three}] done in {time.time() - t0:.0f}s", flush=True)
        with open(os.path.join(a.out, f"{three}.json"), "w", encoding="utf-8") as f:
            json.dump(results[three], f, ensure_ascii=False, indent=1)
    na, nb = a.builds.split(",")[:2]
    rows = compare(results[na], results[nb], img_dir, na, nb)
    w = max(len(r[0]) for r in rows)
    print()
    for name, verdict, detail in rows:
        print(f"[{verdict}] {name.ljust(w)}  {detail[:300]}")
    with open(os.path.join(a.out, "report.json"), "w", encoding="utf-8") as f:
        json.dump([{"check": n, "verdict": v, "detail": d} for n, v, d in rows], f, ensure_ascii=False, indent=1)
    fails = sum(1 for r in rows if r[1] == "FAIL")
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'}  (report: {os.path.join(a.out, 'report.json')})")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
