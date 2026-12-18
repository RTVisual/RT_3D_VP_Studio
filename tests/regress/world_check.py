"""0.8.6 world building: asset library, code models, terrain / scatter / room / street, picture -> scene.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/world_check.py

  1. library (no browser): glTF + external .bin / texture packed into one GLB; offline search finds single models in the
     Kenney / Quaternius pack catalogue ("fire truck" = firetruck); category sizes (vehicles by length)
  2. build_model: kit code in the worker -> flat model (one mesh per material), 4-view preview, saved to the library,
     standing on the ground; broken code -> skipped with the error. 0.9.1: one material vocabulary (kit.mat('brass') =
     sand3d's brass on the stage preset, a sand3d build's car_paint / walnut take the stage presets, program colour kept;
     sand3d part skipped when not installed), kit.part puts a library model into kit code
  3. generate_terrain + river: flat action area at y 0, water below it, river surface object; scatter keeps off the water
     and keeps its spacing; same seed = same placement
  4. generate_room / generate_street: separate labelled objects, walls / road at the right size
  5. picture -> scene: calibrate_camera sets a fixed view (keyframes, look-at and shot motion removed), place_from_image
     puts a box back where it was in the picture (within 0.35 m, height within 3 %), compare_reference returns one image
  6. reference picture saved with the project; set_material with local texture maps (triplanar) changes the shader pass
  7. offline render of the built world: shader + mask frames written (data passes keep working with instanced scatter)
  8. network (skipped with RTVP_OFFLINE=1): place_asset from Poly Haven (real size, CC0), set_environment hdri
"""
import asyncio
import json
import os
import struct
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []
OFFLINE = os.environ.get("RTVP_OFFLINE") == "1"


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


from shot_edit_check import free_port, http  # noqa: E402


def library_unit(tmp):
    from rt_vp import asset_library as al
    import base64
    # a glTF with an external .bin and an external PNG
    d = os.path.join(tmp, "gltf")
    os.makedirs(d)
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
    open(os.path.join(d, "tex.png"), "wb").write(png)
    pos = struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0)
    open(os.path.join(d, "m.bin"), "wb").write(pos)
    gj = {"asset": {"version": "2.0"}, "buffers": [{"uri": "m.bin", "byteLength": 36}],
          "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36}],
          "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [1, 1, 0]}],
          "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "material": 0}]}],
          "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
          "textures": [{"source": 0}], "images": [{"uri": "tex.png"}], "nodes": [{"mesh": 0}], "scenes": [{"nodes": [0]}], "scene": 0}
    json.dump(gj, open(os.path.join(d, "m.gltf"), "w"))
    glb = al.pack_glb(os.path.join(d, "m.gltf"))
    jlen = struct.unpack("<I", glb[12:16])[0]
    j = json.loads(glb[20:20 + jlen])
    blen = struct.unpack("<I", glb[20 + jlen:24 + jlen])[0]
    check("library: glTF + external .bin + texture packed into one GLB",
          glb[:4] == b"glTF" and "uri" not in j["buffers"][0] and j["images"][0].get("bufferView") is not None
          and j["images"][0]["mimeType"] == "image/png" and blen >= 36 + len(png),
          json.dumps({"buffers": j["buffers"], "images": j["images"]}))
    s1 = al.search(tmp, "fire truck", "model", online=False, limit=3)["results"]
    s2 = al.search(tmp, "mug", "model", online=False, limit=3)["results"]
    s3 = al.search(tmp, "bus", "model", online=False, limit=3)["results"]
    check("library: offline search finds single models in the pack catalogue",
          s1 and s1[0]["id"] == "kenney:car-kit/firetruck" and s2 and s2[0]["id"] == "kenney:food-kit/mug"
          and s3 and s3[0]["id"].startswith("quaternius:publictransport/Bus"),
          json.dumps([[x["id"] for x in s] for s in (s1, s2, s3)]))
    check("library: real sizes by category (vehicles by length)",
          al.category_height("coffee mug") == 0.1 and al.category_length("red pickup truck") == 7.5 and al.category_length("sedan") == 4.7
          and al.category_length("office chair") is None and al.category_height("office chair") == 0.9)


def make_scene():
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 24
    return scene


async def main_async(tmp):
    import rtvp
    rtvp._load_plugin_package()
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    # a local texture for the material test (no network)
    from PIL import Image
    im = Image.new("RGB", (64, 64))
    for y in range(64):
        for x in range(64):
            im.putpixel((x, y), (200, 60, 40) if (x // 8 + y // 8) % 2 else (40, 160, 200))
    im.save(os.path.join(data, "input", "wc_checker.png"))
    sp = os.path.join(tmp, "world.json")
    json.dump(make_scene(), open(sp, "w"))
    port, cport = free_port(), free_port()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", sp, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    exported = None
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1400,900", f"--user-data-dir={os.path.join(tmp, 'c')}",
                                       f"--remote-debugging-port={cport}"] + hl._gl_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        for _ in range(60):
            if http("GET", S + "/rt_3d_vp/standalone/info")["editors_connected"]:
                break
            time.sleep(0.5)
        async with ClientSession() as sess:
            t = None
            for _ in range(50):
                async with sess.get(f"http://127.0.0.1:{cport}/json") as resp:
                    t = next((x for x in await resp.json() if x.get("type") == "page" and "/studio" in x.get("url", "")), None)
                if t:
                    break
                await asyncio.sleep(0.2)
            async with sess.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                task = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                ev = cdp.ev
                for _ in range(60):
                    if await ev("!!(app && sm && sm.getCameras && sm.getCameras().length === 1 && !app.isRestoringScene)") is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(1.0)
                await ev("(async () => { w.__run = async (ops) => { const r = await app.executeAgentLiveCommand({ ops }); return { ops: r.applied_ops, previews: r.previews ? Object.keys(r.previews) : [], warnings: r.warnings }; }; return 1; })()")

                # 2. build_model
                bm = await ev("""(async () => {
                  const r = await w.__run([{ action: 'build_model', name: 'WC Mug', category: 'cup', label: 'cup', pos: [0, null, 2],
                    code: "const g = kit.group('Mug'); g.add(kit.lathe([[0,0],[0.04,0],[0.043,0.09],[0.039,0.092],[0.037,0.01],[0,0.01]], {mat:'ceramic', color:'#e8e4dc'})); const h = kit.torus(0.028, 0.007, {mat:'ceramic', color:'#e8e4dc', arc:200}); kit.at(h, 0.045, 0.048, 0, {rz:-100}); g.add(h); return g;" }]);
                  const o = r.ops[0]; const rec = sm.sceneObjects.get(o.id);
                  const b = new THREE.Box3().setFromObject(rec.mesh);
                  let meshes = 0; rec.mesh.traverse(x => { if (x.isMesh) meshes++; });
                  const lib = await (await fetch('/rt_3d_vp/library/list?source=code')).json();
                  const bad = await w.__run([{ action: 'build_model', name: 'WC Bad', code: 'return 42;' }]);
                  const gy = app.wgGroundAt(0, 2, app.wgGroundMeshes(null, rec)).y;
                  return { stats: o.stats, previews: r.previews, minY: b.min.y - gy, meshes, inLib: lib.items.some(i => i.id === 'code:wc_mug'), bad: bad.ops[0] };
                })()""")
                st = bm.get("stats") or {}
                check("build_model: worker build, flat model, 4-view preview, saved to the library, standing on the ground",
                      st.get("size") and abs(st["size"][1] - 0.092) < 0.002 and bm["previews"] == ["model_WC_Mug"] and abs(bm["minY"]) < 1e-3
                      and bm["meshes"] == 1 and bm["inLib"], json.dumps({k: bm[k] for k in ("stats", "previews", "minY", "meshes", "inLib")}))
                check("build_model: broken code -> skipped with the error", bm["bad"].get("skipped") and "Object3D" in bm["bad"].get("reason", ""),
                      json.dumps(bm["bad"])[:300])

                # 0.9.1 one material vocabulary, kit.part
                from rt_vp import sand3d_build
                has_s3d = sand3d_build.available()
                mv = await ev("""(async (hasS3d) => {
                  const mat = (id) => { let m = null; sm.sceneObjects.get(id).mesh.traverse(x => { if (x.isMesh && !m) m = x.material; }); return m; };
                  const one = (m) => m && { type: m.type, r: +m.roughness.toFixed(3), mt: +m.metalness.toFixed(3), c: m.color.getHexString(), cc: m.clearcoat ?? null, rt: m.userData.rtMat };
                  const k = (await w.__run([{ action: 'build_model', name: 'WC Brass', save: false, pos: [3, null, 0], code: "return kit.box(0.2, 0.2, 0.2, {mat:'brass'});" }])).ops[0];
                  const pair = (await w.__run([{ action: 'build_model', name: 'WC Pair', save: false, place: false,
                    code: "const g = kit.group('P'); const a = kit.part('WC Mug'), b = kit.part('code:wc_mug'); kit.at(b, 0.3, 0, 0); g.add(a); g.add(b); return g;" }])).ops[0];
                  const out = { kit: one(mat(k.id)), pair: pair.stats || pair };
                  if (hasS3d) {
                    const r = (await w.__run([{ action: 'build_model', backend: 'sand3d', name: 'WC S3D', save: false, pos: [-3, null, 0],
                      code: "def build():\\n    a = s3d.box('body', 0.4, 0.2, 0.1)\\n    s3d.material(a, 'car_paint', color='#aa2222')\\n    b = s3d.box('nose', 0.1, 0.1, 0.1)\\n    s3d.material(b, 'walnut')\\n    s3d.at(b, y=-0.25)\\n    return s3d.assembly('t', a, b)\\n" }])).ops[0];
                    const mats = {}, z = {};
                    sm.sceneObjects.get(r.id).mesh.traverse(x => { if (x.isMesh) { const k = x.material.userData.rtMat; mats[k] = one(x.material);
                      z[k] = +new THREE.Box3().setFromObject(x).getCenter(new THREE.Vector3()).z.toFixed(3); } });
                    out.s3d = { stats: r.stats, mats, z };
                  }
                  return out;
                })""" + f"({'true' if has_s3d else 'false'})")
                kt = mv.get("kit") or {}
                check("materials: kit.mat('brass') = sand3d's brass on the brushed_metal preset (0.9.1)",
                      kt.get("r") == 0.25 and kt.get("mt") == 1 and kt.get("c") == "c9a24a" and kt.get("rt") == "brass", json.dumps(kt))
                ps = mv.get("pair") or {}
                check("kit.part: a library model twice in one kit model (0.9.1)",
                      isinstance(ps, dict) and ps.get("size") and ps["size"][0] > 0.3 and abs(ps["size"][1] - 0.092) < 0.002, json.dumps(ps)[:300])
                if has_s3d:
                    s3 = mv.get("s3d") or {}
                    m = s3.get("mats") or {}
                    cp, wn, zz = m.get("car_paint") or {}, m.get("walnut") or {}, s3.get("z") or {}
                    near = lambda a, b: bool(a) and all(abs(int(a[i:i + 2], 16) - int(b[i:i + 2], 16)) <= 1 for i in (0, 2, 4))
                    check("sand3d: metres, car_paint / walnut take the stage presets, program colour kept, front -Y -> +Z (0.9.1)",
                          s3.get("stats", {}).get("size") and abs(s3["stats"]["size"][0] - 0.4) < 1e-3
                          and cp.get("type") == "MeshPhysicalMaterial" and cp.get("cc") == 1 and cp.get("r") == 0.32 and near(cp.get("c"), "aa2222")
                          and wn.get("r") == 0.7 and near(wn.get("c"), "5e3b25") and zz.get("walnut", -9) > zz.get("car_paint", 9),
                          json.dumps(s3)[:400])
                else:
                    print("[SKIP] sand3d not installed:", sand3d_build.default_python())

                # 3. terrain + river + scatter
                tr = await ev("""(async () => {
                  await w.__run([{ action: 'clear_scene', keep_cameras: true }]);
                  const a = await w.__run([{ action: 'generate_terrain', id: 'wc_land', style: 'valley', size: [100, 100], height: 8, seed: 3, river: { points: [[22, -60], [18, 0], [24, 60]], width: 6 }, texture: false }]);
                  const t = a.ops[0];
                  const g0 = app.wgGroundAt(0, 0, app.wgGroundMeshes()).y;
                  const bed = app.wgGroundAt(18, 0, app.wgGroundMeshes('wc_land')).y;
                  const s1 = await w.__run([{ action: 'scatter', id: 'wc_rocks', kind: 'rock', count: 40, area: { center: [0, 0], size: [90, 90] }, seed: 5, height: [0.4, 1.2] }]);
                  const rec = sm.sceneObjects.get('wc_rocks'); const pts = [];
                  rec.mesh.traverse(o => { if (o.isInstancedMesh) { const m = new THREE.Matrix4(), p = new THREE.Vector3(); for (let i = 0; i < o.count; i++) { o.getMatrixAt(i, m); p.setFromMatrixPosition(m); pts.push([p.x, p.z]); } } });
                  const river = sm.sceneObjects.get('wc_land').data.terrain.river;
                  const dist = (x, z) => { let b = 1e9; const P = river.points; for (let i = 0; i < P.length - 1; i++) { const [ax, az] = P[i], [bx, bz] = P[i + 1]; const dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz || 1; const u = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L)); b = Math.min(b, Math.hypot(ax + dx * u - x, az + dz * u - z)); } return b; };
                  const inWater = pts.filter(([x, z]) => dist(x, z) < river.width / 2).length;
                  let minPair = 1e9; for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) minPair = Math.min(minPair, Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]));
                  const first = JSON.stringify(pts.slice(0, 5));
                  await w.__run([{ action: 'scatter', id: 'wc_rocks', kind: 'rock', count: 40, area: { center: [0, 0], size: [90, 90] }, seed: 5, height: [0.4, 1.2] }]);
                  const pts2 = []; sm.sceneObjects.get('wc_rocks').mesh.traverse(o => { if (o.isInstancedMesh) { const m = new THREE.Matrix4(), p = new THREE.Vector3(); for (let i = 0; i < o.count; i++) { o.getMatrixAt(i, m); p.setFromMatrixPosition(m); pts2.push([p.x, p.z]); } } });
                  return { t, g0, bed, scatter: s1.ops[0], n: pts.length, inWater, minPair, same: first === JSON.stringify(pts2.slice(0, 5)),
                           riverRec: !!sm.sceneObjects.get('wc_land_river'), gen: sm.sceneObjects.get('wc_land').data.modelFile };
                })()""")
                check("generate_terrain: flat action area at y 0, river bed under its water surface, saved as a generated model",
                      abs(tr["g0"]) < 0.05 and tr["bed"] < tr["t"].get("river", {}).get("water_level", -99) - 0.5 and tr["riverRec"]
                      and str(tr["gen"]).startswith("3d_assets/generated/"), json.dumps({k: tr[k] for k in ("t", "g0", "bed", "riverRec", "gen")})[:500])
                check("scatter: all placed, none in the water, spacing kept, same seed = same placement",
                      tr["n"] == 40 and tr["inWater"] == 0 and tr["minPair"] > 0.2 and tr["same"],
                      json.dumps({k: tr[k] for k in ("scatter", "n", "inWater", "minPair", "same")}))

                # 4. room / street
                rs = await ev("""(async () => {
                  await w.__run([{ action: 'clear_scene', keep_cameras: true }]);
                  const a = await w.__run([{ action: 'generate_room', id: 'wc_room', size: [6, 5, 2.8], windows: [{ wall: 'north', width: 2 }], floor: false }]);
                  const walls = new THREE.Box3().setFromObject(sm.sceneObjects.get('wc_room_walls').mesh).getSize(new THREE.Vector3());
                  const b = await w.__run([{ action: 'generate_street', id: 'wc_st', length: 60, lanes: 2, road_texture: false, sidewalk_texture: false }]);
                  const road = new THREE.Box3().setFromObject(sm.sceneObjects.get('wc_st_road').mesh).getSize(new THREE.Vector3());
                  return { room: a.ops[0].objects.map(o => o.label), walls: [walls.x, walls.y, walls.z].map(v => +v.toFixed(2)),
                           street: b.ops[0].objects.map(o => o.label), road: [road.x, road.z].map(v => +v.toFixed(2)), ground: sm.sceneObjects.get('wc_st_road').data.ground };
                })()""")
                check("generate_room / generate_street: labelled objects at the right size",
                      rs["room"] == ["floor", "wall", "window"] and rs["walls"] == [6.3, 2.8, 5.3]
                      and rs["street"][:3] == ["road", "road marking", "sidewalk"] and "building" in rs["street"] and "street light" in rs["street"]
                      and rs["road"] == [7, 60] and rs["ground"] is True, json.dumps(rs))

                # 5. picture -> scene
                pic = await ev("""(async () => {
                  await w.__run([{ action: 'clear_scene', keep_cameras: true }, { action: 'add_object', object_type: 'plane', name: 'Ground', size: 60 }]);
                  const cal = await w.__run([{ action: 'calibrate_camera', camera: 'GCam', fov: 50, height: 1.6, horizon_y: 0.45, yaw: 0, x: 0, z: 6 }]);
                  await w.__run([{ action: 'add_object', object_type: 'cube', id: 'truth', size: [2, 2, 2], pos: [3, 1, -4], color: '#c0392b' }]);
                  const cap = await app.executeAgentLiveCommand({ ops: [{ action: 'capture_preview', camera: 'GCam', passes: ['shader'], width: 640, height: 360 }] });
                  const cam = sm.sceneObjects.get('gcam'), c = app.wgShotCamera(cam);
                  const b = new THREE.Box3().setFromObject(sm.sceneObjects.get('truth').mesh), pts = [];
                  for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) { const v = new THREE.Vector3(x, y, z).project(c); pts.push([(v.x + 1) / 2, (1 - v.y) / 2]); }
                  const bbox = [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
                  await w.__run([{ action: 'delete_object', id: 'truth' }]);
                  const ref = await w.__run([{ action: 'set_reference_image', image: cap.previews.shader, opacity: 0.5 }]);
                  await w.__run([{ action: 'place_from_image', camera: 'GCam', objects: [{ name: 'WC Box', bbox, yaw: 0, code: "return kit.box(2,2,2,{color:'#2e86de'});" }] }]);
                  const rec = app.resolveEntityByIdOrName('WC Box');
                  const cmp = await w.__run([{ action: 'compare_reference', camera: 'GCam', width: 320 }]);
                  const exp = (() => { const j = app.exportSceneJSON(); return typeof j === 'string' ? JSON.parse(j) : j; })();
                  return { cal: cal.ops[0], camRot: cam.data.rot, aim: cam.data.aimMode, motion: !!cam.data.motionKeyframes, pos: rec.data.pos, size: app.getObjectWorldSize(rec),
                           ref: ref.ops[0], cmp: cmp.previews, saved: exp.reference_image };
                })()""")
                err = ((pic["pos"][0] - 3) ** 2 + (pic["pos"][2] + 4) ** 2) ** 0.5
                check("calibrate_camera: fixed view from lens / height / horizon (look-at, motion, keyframes removed)",
                      pic["camRot"][0] == pic["cal"]["rot"][0] and abs(pic["cal"]["rot"][0] + 2.67) < 0.02 and pic["aim"] == "free" and not pic["motion"],
                      json.dumps({k: pic[k] for k in ("cal", "camRot", "aim", "motion")}))
                check("place_from_image: box back where it was in the picture (<0.35 m, height <3 %); compare image returned",
                      err < 0.35 and abs(pic["size"][1] - 2) < 0.06 and pic["cmp"] == ["compare"], json.dumps({"err": round(err, 3), "pos": pic["pos"], "size": pic["size"]}))
                check("set_reference_image: a captured picture stored as a file, saved with the project",
                      str(pic["ref"].get("image", "")).startswith("3d_assets/reference_") and (pic["saved"] or {}).get("image") == pic["ref"]["image"],
                      json.dumps({"ref": pic["ref"], "saved": pic["saved"]}))

                # 6. local texture maps (triplanar): shader changes
                mt = await ev("""(async () => {
                  sm.viewportLayout = 'single'; sm.paneViews[0] = 'director'; sm.paneCameraIds[0] = 'gcam'; sm.activeCameraMode = 'director';
                  await w.__run([{ action: 'set_reference_image', enabled: false }, { action: 'set_environment', preset: 'day' }]);
                  const shot = () => { sm.renderNow(); const c = w.document.getElementById('three-canvas'); const gl = c.getContext('webgl2') || c.getContext('webgl');
                    const px = new Uint8Array(c.width * c.height * 4); gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px); let s = 0; for (let i = 0; i < px.length; i += 61) s += px[i]; return s; };
                  const a = shot();
                  const r = await w.__run([{ action: 'set_material', match: 'Ground', preset: 'concrete', maps: { color: 'wc_checker.png' }, tile: 1 }]);
                  await app.libraryTexturesReady(); await new Promise(r => setTimeout(r, 300));
                  const b = shot();
                  const g = app.resolveEntityByIdOrName('Ground'); let tp = false; g.mesh.traverse(o => { if (o.material?.userData?.rtTp) tp = true; });
                  return { a, b, mat: r.ops[0].material, tp };
                })()""")
                check("set_material with texture maps: triplanar on the shader look, saved as material.maps",
                      mt["a"] != mt["b"] and mt["tp"] and (mt["mat"] or {}).get("maps", {}).get("color") == "wc_checker.png" and mt["mat"].get("triplanar") is True,
                      json.dumps(mt)[:400])

                # 8. network
                if OFFLINE:
                    print("[SKIP] network checks (RTVP_OFFLINE=1)")
                else:
                    nw = await ev("""(async () => {
                      const a = await w.__run([{ action: 'place_asset', query: 'wooden chair', style: 'realistic', pos: [-2, null, 0], label: 'chair' }]);
                      const b = await w.__run([{ action: 'set_environment', hdri: 'sunset' }]);
                      const lib = await (await fetch('/rt_3d_vp/library/list?source=polyhaven&kind=model')).json();
                      const it = lib.items.find(i => i.id === a.ops[0].asset);
                      return { chair: a.ops[0], env: b.ops[0], dims: it && it.dims_m };
                    })()""", timeout=300)
                    ch = nw["chair"]
                    check("network: place_asset from Poly Haven at real size (CC0); set_environment hdri",
                          ch.get("source") == "polyhaven" and ch.get("license") == "CC0" and ch.get("size") and nw.get("dims")
                          and min(abs(ch["size"][1] - d) for d in nw["dims"]) < 0.02
                          and nw["env"].get("hdri", {}).get("license") == "CC0" and nw["env"]["environment"]["background"] == "image",
                          json.dumps(nw)[:500])
                # world for the offline render
                await ev("""(async () => {
                  await w.__run([{ action: 'clear_scene', keep_cameras: true }, { action: 'set_environment', preset: 'day' }]);
                  await w.__run([{ action: 'generate_terrain', id: 'r_land', style: 'hills', size: [60, 60], height: 4, seed: 2, texture: false }]);
                  await w.__run([{ action: 'scatter', id: 'r_trees', kind: 'tree', count: 25, area: { center: [0, -10], size: [50, 30] }, seed: 1 }]);
                  await w.__run([{ action: 'build_model', name: 'WC Mug', code: "return kit.cyl(0.4, 0.4, 1, {color:'#ffffff'});", pos: [0, null, 0], label: 'cup' }]);
                  await w.__run([{ action: 'calibrate_camera', camera: 'GCam', fov: 50, height: 2, horizon_y: 0.4, yaw: 0, x: 0, z: 8 }]);
                  return 1; })()""")
                exported = await ev("(() => { const j = app.exportSceneJSON(); return typeof j === 'string' ? JSON.parse(j) : j; })()")
                bad = [e for e in cdp.events if e["kind"] == "exception"]
                check("no page exceptions", not bad, json.dumps(bad[:3], ensure_ascii=False)[:500])
                task.cancel()
    finally:
        for p in procs[::-1]:
            p.terminate()
            try:
                p.wait(10)
            except Exception:
                p.kill()
    return exported, data


def offline(tmp, scene, data):
    from PIL import Image
    import numpy as np
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = 2
    sp = os.path.join(tmp, "world_saved.json")
    json.dump(scene, open(sp, "w"))
    out = os.path.join(tmp, "r_world")
    env = {**os.environ, "RT_VP_CHROME_GL": "discrete"} if os.path.isfile("/usr/share/glvnd/egl_vendor.d/10_nvidia.json") else None
    p = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", sp, "--no-video",
                        "--passes", "shader,mask,depth", "--width", "320", "--out", out], capture_output=True, text=True, timeout=900, env=env)
    files = {k: sorted(os.listdir(os.path.join(out, k))) if os.path.isdir(os.path.join(out, k)) else [] for k in ("shader", "mask", "depth")}
    ok = p.returncode == 0 and all(files.values())
    detail = ""
    if ok:
        m = np.asarray(Image.open(os.path.join(out, "mask", files["mask"][0])).convert("RGB")).reshape(-1, 3)
        colours = len({tuple(c) for c in m[::7]})
        sh = np.asarray(Image.open(os.path.join(out, "shader", files["shader"][0])).convert("RGB")).astype(float)
        ok = colours >= 3 and sh.std() > 5
        detail = f"mask colours {colours}, shader std {sh.std():.1f}"
    else:
        detail = (p.stdout[-400:] + p.stderr[-400:]).replace("\n", " ")
    check("offline render of the built world (terrain, instanced trees, code model): shader / mask / depth written", ok, detail)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        library_unit(tmp)
        scene, data = asyncio.run(main_async(tmp))
        if scene and os.environ.get("RTVP_WORLD_SKIP_OFFLINE") != "1":
            offline(tmp, scene, data)
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
