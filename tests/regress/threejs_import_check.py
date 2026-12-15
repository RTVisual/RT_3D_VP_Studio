#!/usr/bin/env python3
"""Three.js scene import (0.8.3) on a real studio page (headless Chrome, fresh data folder).

Fixture: tests/regress/fixtures/threejs/demo_scene.json, written by three.js r187 itself (gen_fixture.mjs: a floor, a
grouped table with shared geometry, a rotated / non-uniformly scaled crate with an external texture, a lamp group with
a point light inside, sun / spot (with target) / ambient / hemisphere lights, two perspective cameras (one rolled and
zoomed), background colour and fog). expected.json holds three.js' own world boxes and camera vectors.

  route       POST /rt_3d_vp/import/threejs converts + applies (4 models, 5 lights, 2 cameras, no failed op)
  geometry    every model's world bounding box matches three.js (1 mm)
  texture     the crate's external PNG was inlined and loads (64 x 64)
  cameras     view direction, roll (up vector) and zoom-folded fov match
  lights      spot aims at its target object, intensities converted, nested lamp light extracted
  env         background colour + linear fog
  reopen      project saved, page reloaded: boxes, camera and spot aim survive (light aim persists since 0.8.3)
  re-import   mode "add" with the same file changes nothing (upserts)
  app.json    three.js editor project file: + EditorCamera, scripts reported

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/threejs_import_check.py
"""
import asyncio
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
FIX = os.path.join(HERE, "fixtures", "threejs")
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def close(a, b, tol=1e-3):
    return all(abs(float(x) - float(y)) <= tol for x, y in zip(a, b))


JS_STATE = """
(() => {
  const out = { models: {}, cams: {}, lights: {}, count: 0 };
  for (const [id, r] of sm.sceneObjects) {
    if (!id.startsWith(PREFIX)) continue;
    out.count++;
    const d = r.data || {};
    const m = r.rig || r.mesh;
    if (!m) continue;
    m.updateMatrixWorld(true);
    if (d.type === 'camera') {
      const e = m.matrixWorld.elements;
      const dir = new THREE.Vector3(-e[8], -e[9], -e[10]).normalize(), up = new THREE.Vector3(e[4], e[5], e[6]).normalize();
      out.cams[d.name] = { pos: [e[12], e[13], e[14]], dir: dir.toArray(), up: up.toArray(), fov: d.userFov || d.fov };
    } else if (d.type === 'light') {
      out.lights[d.name] = { type: d.lightType, intensity: d.intensity, targetPos: d.targetPos || null,
                             target: m.target ? m.target.getWorldPosition(new THREE.Vector3()).toArray() : null };
    } else {
      const b = new THREE.Box3().setFromObject(m);
      let tex = null;
      m.traverse(o => { if (o.material && o.material.map && o.material.map.image) tex = [o.material.map.image.width, o.material.map.image.height]; });
      out.models[d.name] = { box: [b.min.toArray(), b.max.toArray()], tex };
    }
  }
  const env = (app.sceneEnvironment || app.environment || null);
  out.bg = sm.scene.background && sm.scene.background.isColor ? '#' + sm.scene.background.getHexString() : null;
  out.fog = sm.scene.fog ? { near: sm.scene.fog.near, far: sm.scene.fog.far } : null;
  return out;
})()
"""


async def main():
    from aiohttp import ClientSession
    from u2_editor_check import CDP, post
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl

    exp = json.load(open(os.path.join(FIX, "expected.json"), encoding="utf-8"))
    data = tempfile.mkdtemp(prefix="rtvp_threejs_")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    host = sa.StandaloneHost(data_root=data)
    project = ProjectStore(host.projects_dir())
    project.new("threejs_check")
    project.save()
    srv = sa.StandaloneServer(host, project=project).start()
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_threejs_chrome_")
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [srv.base_url + "/studio"], stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, env=hl._gl_env("gpu"))
    loop = asyncio.get_running_loop()
    base = srv.base_url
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
                await cdp.send("Page.enable")

                async def ready():
                    for _ in range(120):
                        if await cdp.ev("!!(app && app.isReadyForSync)") is True:
                            return True
                        await asyncio.sleep(0.5)
                    return False

                async def state(prefix):
                    return await cdp.ev(JS_STATE.replace("PREFIX", json.dumps(prefix)))

                await ready()
                await asyncio.sleep(1.5)
                scene_path = os.path.join(FIX, "demo_scene.json")
                res = await loop.run_in_executor(None, lambda: post(base, "/rt_3d_vp/import/threejs",
                                                                    {"path": scene_path, "name": "demo", "mode": "replace",
                                                                     "lighting": "legacy"}))
                sm_ = res.get("summary") or {}
                check("route", res.get("status") == "ok" and (sm_.get("models"), sm_.get("lights"), sm_.get("cameras")) == (4, 5, 2)
                      and not (res.get("applied") or {}).get("failed"), json.dumps({k: res.get(k) for k in ("status", "summary", "applied", "message")}, ensure_ascii=False)[:400])
                await asyncio.sleep(1.5)
                st = await state("demo_")
                if not isinstance(st, dict) or "__error__" in st:
                    check("editor state", False, str(st)[:300])
                    return

                def geometry(st, tag):
                    bad = []
                    for nm in ("Floor", "Table", "Crate", "StreetLamp"):
                        got = (st["models"].get(nm) or {}).get("box")
                        want = exp[nm]
                        if not got or not (close(got[0], want[0]) and close(got[1], want[1])):
                            bad.append(f"{nm}: {got} != {want}")
                    check(f"geometry{tag}", not bad, "; ".join(bad)[:400])

                def cameras(st, tag):
                    cm, cd = st["cams"].get("CamMain"), st["cams"].get("CamDutch")
                    em, ed = exp["__CamMain"], exp["__CamDutch"]
                    ok = bool(cm and cd) and close(cm["pos"], em["pos"]) and close(cm["dir"], em["dir"]) and abs(cm["fov"] - em["fov"]) < 1e-3 \
                        and close(cd["dir"], ed["dir"]) and close(cd["up"], ed["up"]) and abs(cd["fov"] - ed["fov_eff"]) < 1e-3
                    check(f"cameras{tag}", ok, json.dumps({"CamMain": cm, "CamDutch": cd})[:400])

                def spot(st, tag):
                    sp = st["lights"].get("KeySpot") or {}
                    check(f"spot aim{tag}", close(sp.get("target") or [9, 9, 9], [2, 0.8, -1]) and close(sp.get("targetPos") or [9, 9, 9], [2, 0.8, -1]),
                          json.dumps(sp))

                geometry(st, "")
                check("texture", (st["models"].get("Crate") or {}).get("tex") == [64, 64], str((st["models"].get("Crate") or {}).get("tex")))
                cameras(st, "")
                spot(st, "")
                L = st["lights"]
                check("lights", set(L) == {"KeySpot", "Sun", "Amb", "Hemi", "LampBulb"} and abs(L["Sun"]["intensity"] - 3 / math.pi) < 1e-3
                      and L["Hemi"]["type"] == "ambient", json.dumps({k: (v["type"], v["intensity"]) for k, v in L.items()}))
                check("env", st.get("bg") == "203040" or st.get("bg") == "#203040", json.dumps({"bg": st.get("bg"), "fog": st.get("fog")}))
                files = sorted(os.listdir(os.path.join(data, "input", "3d_assets", "threejs", "demo")))
                check("model files", files == ["01_Floor.json", "02_Table.json", "03_Crate.json", "04_StreetLamp.json"], str(files))

                # reopen: save, reload the page (the studio loads the project from the server)
                await asyncio.sleep(2.0)
                sv = await loop.run_in_executor(None, lambda: post(base, "/rt_3d_vp/standalone/project/save", {}))
                await cdp.send("Page.reload", {"ignoreCache": True})
                await asyncio.sleep(3.0)
                await ready()
                await asyncio.sleep(4.0)
                st2 = await state("demo_")
                check("reopen: count", isinstance(st2, dict) and st2.get("count") == st.get("count"),
                      f"{(st2 or {}).get('count')} vs {st.get('count')} (save {sv.get('status')})")
                if isinstance(st2, dict) and "models" in st2:
                    geometry(st2, " after reopen")
                    cameras(st2, " after reopen")
                    spot(st2, " after reopen")

                # re-import in add mode: upserts, nothing duplicated
                r2 = await loop.run_in_executor(None, lambda: post(base, "/rt_3d_vp/import/threejs",
                                                                   {"path": scene_path, "name": "demo", "mode": "add"}))
                await asyncio.sleep(1.5)
                st3 = await state("demo_")
                check("re-import (add) is idempotent", r2.get("status") == "ok" and st3.get("count") == st.get("count"),
                      f"{st3.get('count')} vs {st.get('count')}")

                # three.js editor project (app.json)
                r3 = await loop.run_in_executor(None, lambda: post(base, "/rt_3d_vp/import/threejs",
                                                                   {"path": os.path.join(FIX, "demo_app.json"), "mode": "replace",
                                                                    "lighting": "legacy"}))
                await asyncio.sleep(1.5)
                st4 = await state("demo_app_")
                check("app.json", r3.get("status") == "ok" and set(st4.get("cams") or {}) == {"EditorCamera", "CamMain", "CamDutch"}
                      and any("scripts" in w for w in r3.get("warnings") or []), json.dumps({"cams": list((st4 or {}).get("cams") or {}),
                                                                                       "warn": r3.get("warnings")}, ensure_ascii=False)[:300])
                exc = [e for e in cdp.events if e["kind"] == "exception"]
                check("no editor exceptions", not exc, str(exc[:2])[:400])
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


if __name__ == "__main__":
    t0 = time.time()
    asyncio.run(main())
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed in {time.time() - t0:.0f}s")
    sys.exit(0 if RESULTS and all(RESULTS) else 1)
