"""0.8.8 GitHub resource catalogue, build_model backend sand3d, built-in scene modules (no browser).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/assets088_check.py

  1. catalogue (offline): three.js / sand3d / glsl-studies items are searchable per kind; a restricted item (Mixamo,
     non-commercial, licence not stated) is listed but never picked by resolve()
  2. server: /rt_3d_vp/scenes/ serves the plugin's bundled modules, and a copy under input/3d_assets/scenes/ wins;
     a leading @<n>/ (scene_modules.js load token) is dropped
  3. sand3d (skipped when not installed): build_sand3d writes a GLB in metres (a 0.9 m table top is 0.9 wide), save=false
     goes to generated/, a broken program returns its Python error. 0.9.1: metres by default (s3d.units("mm") still
     works), RTVP material names accepted and every material tagged (extras s3d), save_model moves the build into the
     library (preview, backend), a rebuild keeps the old files in .prev/, the other backend's name is refused before the
     program runs unless replace, glb_file outside generated/ is refused
  4. network (skipped with RTVP_OFFLINE=1): fetching a .gltf item packs it into one GLB and logs its licence
The in-browser parts (modules rendering, decoders, previews) were checked by hand in the studio; see CHANGELOG 0.8.8.
"""
import json
import os
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []
OFFLINE = os.environ.get("RTVP_OFFLINE") == "1"

from shot_edit_check import free_port, http  # noqa: E402


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def glb_json(path):
    b = open(path, "rb").read()
    n = struct.unpack("<I", b[12:16])[0]
    return json.loads(b[20:20 + n])


def catalogue(tmp):
    from rt_vp import asset_library as al
    hits = {k: al.search(tmp, q, kind=k, online=False, limit=3)["results"]
            for q, k in (("robot", "model"), ("cinematic", "lut"), ("cobblestones", "shader"), ("washing machine", "program"), ("ocean", "example"))}
    check("catalogue: three.js / sand3d / glsl-studies items found by kind",
          hits["model"][0]["id"] == "threejs:models/gltf/RobotExpressive/RobotExpressive"
          and hits["lut"][0]["id"].startswith("threejs:luts/") and hits["shader"][0]["id"] == "glsl-studies:construction/14_cobblestones"
          and hits["program"][0]["id"] == "sand3d:programs/washing_machine" and hits["example"][0]["id"].startswith("threejs:examples/"),
          json.dumps({k: v[0]["id"] if v else None for k, v in hits.items()}))
    s = al.search(tmp, "soldier", kind="model", online=False)["results"]
    try:  # only the restricted Mixamo soldier matches, so resolve() must refuse (and download nothing)
        al.resolve(tmp, "soldier", kind="model")
        refused = False
    except LookupError:
        refused = True
    check("catalogue: a restricted item is listed but not auto-picked", s and s[0].get("restricted") and refused,
          json.dumps([(c["id"], c.get("restricted")) for c in s[:2]]))


def server(tmp):
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input", "3d_assets", "scenes", "lensflare"))
    with open(os.path.join(data, "input", "3d_assets", "scenes", "lensflare", "scene.js"), "w") as f:
        f.write("// user copy\nexport default {};\n")
    sp = os.path.join(tmp, "p.json")
    json.dump(json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json"))), open(sp, "w"))
    port = free_port()
    S = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", sp, "--port", str(port)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        get = lambda p: urllib.request.urlopen(S + p, timeout=10).read().decode("utf-8", "replace")
        ocean, flare = get("/rt_3d_vp/scenes/ocean/scene.js"), get("/rt_3d_vp/scenes/lensflare/scene.js")
        try:
            get("/rt_3d_vp/scenes/../rt_vp/server_core.py")
            escaped = True
        except Exception:
            escaped = False
        check("scenes route: bundled module served, input copy wins, no path escape",
              "Water" in ocean and flare.startswith("// user copy") and not escaped)
        check("scenes route: a load token segment (@<n>/) is dropped, so sub-files resolve under it",
              get("/rt_3d_vp/scenes/@1796638943/lensflare/scene.js").startswith("// user copy"))
        # this data dir has no input/3d_assets link (like ComfyUI's input/): shared-library modules still resolve
        shared = os.path.join(PLUGIN, "3d_assets", "scenes")
        mods = sorted(d for d in (os.listdir(shared) if os.path.isdir(shared) else [])
                      if os.path.isfile(os.path.join(shared, d, "scene.js")))
        if mods:
            check("scenes route: a module of the shared <plugin>/3d_assets/scenes is served without an input link",
                  get(f"/rt_3d_vp/scenes/{mods[0]}/scene.js") == open(os.path.join(shared, mods[0], "scene.js"), encoding="utf-8").read(),
                  mods[0])
        else:
            print("[SKIP] no module in the shared 3d_assets/scenes")
        from rt_vp import sand3d_build
        if not sand3d_build.available():
            print("[SKIP] sand3d not installed:", sand3d_build.default_python())
            return
        code = ("s3d.units('mm')\ndef build():\n    top = s3d.box('top', 900, 600, 30)\n    leg = s3d.cylinder('leg', 40, 720)\n"
                "    return s3d.assembly('t', s3d.at(top, z=720), s3d.at(leg, on=s3d.grid(2, 2, 780, 480)))\n")
        r = http("POST", S + "/rt_3d_vp/library/build_sand3d", {"name": "Check Table", "code": code, "save": False}, timeout=240)
        ok = r.get("status") == "ok" and r["file"].startswith("3d_assets/generated/") and r["file"].endswith(".glb")
        detail = r.get("message", "")
        if ok:
            g = glb_json(os.path.join(data, "input", r["file"]))
            # metres: the exporter scales the root node; the top's local box is 900 x 30 x 600 (mm) under a 0.001 scale
            scales = [n.get("scale") for n in g["nodes"] if n.get("scale")]
            ok = any(abs(s[0] - 0.001) < 1e-9 for s in scales)
            detail = f"node scales {scales}"
        check("sand3d: build_sand3d (save=false) writes a GLB in metres to generated/", ok, detail)
        try:
            r = http("POST", S + "/rt_3d_vp/library/build_sand3d", {"name": "Broken", "code": "def build():\n    return s3d.no_such_verb()\n"}, timeout=240)
        except urllib.error.HTTPError as e:  # errors come back as 400 + JSON
            r = json.loads(e.read() or b"{}")
        check("sand3d: a broken program returns its Python error", r.get("status") == "error" and "no_such_verb" in r.get("message", ""),
              r.get("message", "")[-200:])

        def post(path, body):
            try:
                return http("POST", S + path, body, timeout=240)
            except urllib.error.HTTPError as e:
                return json.loads(e.read() or b"{}")
        png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
        prog = ("def build():\n    a = s3d.box('a', 0.9, 0.6, 0.03)\n    s3d.material(a, 'car_paint', color='#aa2222')\n"
                "    b = s3d.box('b', 0.1, 0.1, 0.1)\n    s3d.material(b, 'oak')\n    return s3d.assembly('t', a, b)\n")
        r = post("/rt_3d_vp/library/build_sand3d", {"name": "Check Unified", "code": prog, "save": True})
        ok = r.get("status") == "ok"
        detail = r.get("message", "")
        if ok:
            g = glb_json(os.path.join(data, "input", r["file"]))
            tags = {m["name"]: (m.get("extras") or {}).get("s3d") for m in g.get("materials", [])}
            acc = [g["accessors"][m["primitives"][0]["attributes"]["POSITION"]] for m in g["meshes"]]
            ok = (not any(n.get("scale") for n in g["nodes"]) and any(abs(a["max"][0] - a["min"][0] - 0.9) < 1e-4 for a in acc)
                  and tags.get("car_paint #aa2222") == {"kind": "car_paint", "set": ["color"]} and tags.get("oak") == {"kind": "oak", "set": []})
            detail = json.dumps(tags)
        check("sand3d: metres by default, RTVP material names, materials tagged for the stage (0.9.1)", ok, detail)
        if ok:
            s1 = post("/rt_3d_vp/library/save_model", {"name": "Check Unified", "glb_file": r["file"], "source": prog, "preview": png,
                                                       "meta": {"dims_m": [0.9, 0.1, 0.6]}})
            lib = os.path.join(data, "input", "3d_assets", "library", "rtvp", "codemodels", "check_unified")
            it = s1.get("item") or {}
            check("save_model: a sand3d build moves into the library with preview, size and backend (0.9.1)",
                  s1.get("status") == "ok" and it.get("backend") == "sand3d" and it.get("preview") and it.get("dims_m") == [0.9, 0.1, 0.6]
                  and os.path.isfile(os.path.join(lib, "model.glb")) and os.path.isfile(os.path.join(lib, "source.py"))
                  and not os.path.exists(os.path.join(data, "input", r["file"])) and s1.get("replaced") is None, json.dumps(s1)[:300])
            r2 = post("/rt_3d_vp/library/build_sand3d", {"name": "Check Unified", "code": prog, "save": True})
            s2 = post("/rt_3d_vp/library/save_model", {"name": "Check Unified", "glb_file": r2.get("file"), "source": prog})
            check("save_model: a rebuild replaces the model and keeps the old files in .prev/ (0.9.1)",
                  s2.get("status") == "ok" and s2.get("replaced") == "sand3d" and os.path.isfile(os.path.join(lib, ".prev", "model.glb"))
                  and os.path.isfile(os.path.join(lib, ".prev", "preview.png")) and os.path.isfile(os.path.join(lib, "model.glb")), json.dumps(s2)[:300])
            k = post("/rt_3d_vp/library/save_model", {"name": "Check Unified", "model": {"metadata": {}, "object": {}}, "source": "x"})
            post("/rt_3d_vp/library/save_model", {"name": "Check Kit", "model": {"metadata": {"type": "Object"}, "object": {"type": "Group"}}, "source": "return 1"})
            t0 = time.time()
            b = post("/rt_3d_vp/library/build_sand3d", {"name": "Check Kit", "code": "def build():\n    import time; time.sleep(30)\n", "save": True})
            fast = time.time() - t0 < 10
            check("names: a kit model is not replaced by sand3d without replace, refused before the program runs; and the reverse (0.9.1)",
                  k.get("status") == "error" and "replace:true" in k.get("message", "") and b.get("status") == "error"
                  and "replace:true" in b.get("message", "") and fast, json.dumps([k, b])[:400])
            bad = post("/rt_3d_vp/library/save_model", {"name": "Evil", "glb_file": "../../etc/passwd", "source": ""})
            bad2 = post("/rt_3d_vp/library/save_model", {"name": "Evil", "glb_file": "3d_assets/library/rtvp/codemodels/check_unified/model.glb"})
            check("save_model: glb_file only from 3d_assets/generated/ (0.9.1)", bad.get("status") == "error" and bad2.get("status") == "error",
                  json.dumps([bad, bad2])[:300])
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except Exception:
            proc.kill()


def network(tmp):
    from rt_vp import asset_library as al
    it = al.fetch(tmp, "threejs:models/gltf/MaterialsVariantsShoe/glTF/MaterialsVariantsShoe")
    g = glb_json(os.path.join(tmp, it["file"]))
    lic = open(os.path.join(al.library_root(tmp), "LICENSES.csv"), encoding="utf-8").read()
    check("fetch: .gltf item packed into one GLB, licence logged",
          it["file"].endswith(".glb") and all("uri" not in im for im in g.get("images", [])) and "CC-BY-4.0" in lic and "Shopify" in lic)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        catalogue(tmp)
        server(tmp)
        if not OFFLINE:
            network(os.path.join(tmp, "net"))
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
