#!/usr/bin/env python3
"""rt_blend.py: a .blend imported in one go looks as in Blender and can be imported again without losing work.

Makes a small .blend itself (needs the sand3d environment: Blender as a Python module), about one minute, no ComfyUI:

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/blend_check.py [--keep]

  1. import: project and files are there, camera cuts and collections came along
  2. imported again unchanged: nothing is converted
  3. the picture is the one Cycles makes: in real time and path traced (procedural texture, vertex colours, scatter,
     animated material, lamps, sky, AgX with a look and exposure); a room in real time (light that goes through no wall and
     changes with its lamp, a roof the camera does not see that keeps the sun out)
  4. changed on both sides: the studio's edits stay (moved part, camera, shot name, own object, fog), the rest follows the .blend
  5. a copy saved under another name keeps its files; files nobody uses are deleted
  6. a project of the same name that is something else is not touched
  7. a broken .blend: an error, exit code 1, the project as before
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []

SCENE = r'''
import bpy, math, sys
out, step = sys.argv[1], sys.argv[2]
D = bpy.data
if step == "make":
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    def put(o, c):
        for q in list(o.users_collection): q.objects.unlink(o)
        k = D.collections.get(c) or D.collections.new(c)
        if c not in s.collection.children: s.collection.children.link(k)
        k.objects.link(o)
    def mat(name, color, rough=.5, metal=0):
        m = D.materials.new(name); m.use_nodes = True; b = m.node_tree.nodes["Principled BSDF"]
        b.inputs["Base Color"].default_value = (*color, 1); b.inputs["Roughness"].default_value = rough; b.inputs["Metallic"].default_value = metal
        return m, m.node_tree, b
    def add(op, name, c, m, **k):
        getattr(bpy.ops.mesh, "primitive_" + op + "_add")(**k); o = bpy.context.object; o.name = name; o.data.materials.append(m); put(o, c); return o
    add("plane", "floor", "set", mat("grey", (.35, .33, .3), .6)[0], size=14)
    m, t, b = mat("marble", (1, 1, 1)); n = t.nodes.new("ShaderNodeTexNoise"); n.inputs["Scale"].default_value = 3
    r = t.nodes.new("ShaderNodeValToRGB"); r.color_ramp.elements[0].color = (.05, .25, .15, 1); r.color_ramp.elements[0].position = .45; r.color_ramp.elements[1].position = .55
    g = t.nodes.new("ShaderNodeTexCoord"); t.links.new(g.outputs["Object"], n.inputs["Vector"]); t.links.new(n.outputs["Fac"], r.inputs["Fac"]); t.links.new(r.outputs["Color"], b.inputs["Base Color"])
    add("cube", "block", "props", m, size=1.4, location=(-1.6, 0, .7))
    dense = add("ico_sphere", "statue", "props", m, subdivisions=7, radius=.8, location=(1.7, .3, .8))
    m, t, b = mat("lamp", (0, 0, 0)); b.inputs["Emission Color"].default_value = (1, .6, .3, 1); k = b.inputs["Emission Strength"]
    for f, v in ((1, 0), (24, 4)): k.default_value = v; k.keyframe_insert("default_value", frame=f)
    ball = add("uv_sphere", "ball", "props", m, radius=.4, location=(0, -1.2, .4))
    for f, z in ((1, .4), (24, 1.4)): ball.location.z = z; ball.keyframe_insert("location", frame=f)
    gone = add("cone", "gone", "props", mat("red", (.6, .05, .03))[0], radius1=.4, depth=.9, location=(3.3, -.6, .45))
    pebble = add("ico_sphere", "pebble", "hidden", mat("stone", (.5, .5, .52), .8)[0], radius=.12, location=(0, 0, -9)); D.collections["hidden"].hide_render = True
    for i in range(9):
        e = D.objects.new("copy%d" % i, None); e.instance_type = "COLLECTION"; e.instance_collection = D.collections["hidden"]; e.location = (-3 + i * .75, -2.2, 9.12); put(e, "set")
    l = D.objects.new("sun", D.lights.new("sun", "SUN")); l.data.energy = 3; l.data.angle = .02; l.rotation_euler = (.7, .3, .4); put(l, "lights")
    l = D.objects.new("point", D.lights.new("point", "POINT")); l.data.energy = 60; l.data.color = (1, .7, .5); l.location = (2.5, -2, 2.4); put(l, "lights")
    w = D.worlds.new("w"); s.world = w; w.use_nodes = True; w.node_tree.nodes["Background"].inputs[0].default_value = (.35, .45, .6, 1)
    wall = mat("wall", (.6, .5, .4), .8)[0]
    for i, (x, y, z, a, b, c) in enumerate(((0, 0, -.1, 5.4, 7.4, .2), (0, 0, 3.1, 5.4, 7.4, .2), (-2.6, 0, 1.5, .2, 7, 3), (0, 3.6, 1.5, 5.4, .2, 3), (0, -3.6, 1.5, 5.4, .2, 3),
                                            (2.6, -2.25, 1.5, .2, 2.5, 3), (2.6, 2.25, 1.5, .2, 2.5, 3), (2.6, 0, .4, .2, 2, .8), (2.6, 0, 2.7, .2, 2, .6), (3.5, -.7, 2.6, 1.6, 4, .1))):
        o = add("cube", "wall%d" % i, "room", wall, size=1, location=(14 + x, y, z), scale=(a, b, c)); o.visible_camera = i < 9
    add("cube", "plinth", "room", mat("dark", (.5, .06, .03))[0], size=1, location=(13.6, 1.5, .5)); add("uv_sphere", "gold", "room", mat("gold", (.9, .6, .2), .3, 1)[0], radius=.4, location=(13.6, 1.5, 1.4))
    l = D.objects.new("bulb", D.lights.new("bulb", "POINT")); l.data.color = (1, .7, .45); l.location = (13, -1.5, 2.6); put(l, "lights")
    for f, v in ((25, 0), (36, 150)): l.data.energy = v; l.data.keyframe_insert("energy", frame=f)
    for i, (name, at, to, lens) in enumerate((("cam_a", (0, -9, 2.2), (0, 0, .8), 45), ("cam_b", (5, -6, 3), (0, 0, .8), 35), ("cam_c", (11.8, -2.5, 1.6), (15.2, .4, 1.1), 24))):
        c = D.objects.new(name, D.cameras.new(name)); c.data.lens = lens; c.location = at; put(c, "cams")
        c.rotation_euler = (__import__("mathutils").Vector(to) - c.location).to_track_quat("-Z", "Y").to_euler(); s.camera = s.camera or c
        q = s.timeline_markers.new("shot_%d" % (i + 1), frame=1 + 12 * i); q.camera = c
    s.frame_start, s.frame_end = 1, 36; s.render.engine = "CYCLES"; s.cycles.samples = 96; s.cycles.use_denoising = False; s.cycles.seed = 1
    s.render.resolution_x, s.render.resolution_y = 640, 360; s.view_settings.view_transform = "AgX"; s.view_settings.look = "AgX - Medium High Contrast"; s.view_settings.exposure = -.4
    bpy.ops.wm.save_as_mainfile(filepath=out + "/scene.blend")
    for f in (6, 20, 34):
        s.frame_set(f); s.camera = D.objects["cam_" + "abc"[f // 13]]; s.render.filepath = out + "/ref_%02d.png" % f; bpy.ops.render.render(write_still=True)
else:
    bpy.ops.wm.open_mainfile(filepath=out + "/scene.blend"); s = bpy.context.scene
    D.objects["block"].location.x -= 1; D.objects.remove(D.objects["gone"]); D.objects["cam_a"].data.lens = 60
    c = D.collections.new("extra"); s.collection.children.link(c); o = D.objects.new("late", D.objects["block"].data); o.location = (0, 2, 1); c.objects.link(o)
    s.world.node_tree.nodes["Background"].inputs[1].default_value = .5
    bpy.ops.wm.save_mainfile()
'''


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def read(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write(path, doc):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False)


def main():
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import sand3d_build
    python = sand3d_build.default_python()
    if not os.path.isfile(python):
        print("SKIP: the sand3d environment is not installed:", sand3d_build.SETUP)
        return
    tmp = tempfile.mkdtemp(prefix="rtvp_blend_")
    data, blend = os.path.join(tmp, "data"), os.path.join(tmp, "scene.blend")
    os.makedirs(data)
    script = os.path.join(tmp, "scene.py")
    with open(script, "w", encoding="utf-8") as f:
        f.write(SCENE)

    def make(step):
        subprocess.run([python, "-I", "-B", script, tmp, step], check=True, stdout=subprocess.DEVNULL, timeout=300)

    def imported():
        r = subprocess.run([sys.executable, os.path.join(PLUGIN, "rt_blend.py"), blend, "--data-dir", data, "--no-open"], capture_output=True, text=True,
                           encoding="utf-8", timeout=300)
        return r.returncode, r.stdout + r.stderr

    def picture(proj, shot, frame, *more):
        out = os.path.join(tmp, "out", shot + "_".join(more))
        subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "render", proj, "--shot", shot, "--frames", str(frame), "--out", out,
                        "--passes", "shader", "--no-video", *more], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300)
        a, b = (np.asarray(Image.open(p).convert("RGB"), np.float32) for p in (os.path.join(out, "shader", f"{frame:05d}.png"), os.path.join(tmp, f"ref_{frame:02d}.png")))
        return round(float(np.abs(a - b).mean()), 1), round(float(a.mean() - b.mean()), 1), a - b

    try:
        make("make")
        code, log = imported()
        proj = os.path.join(data, "scene.rtvp.json")
        s = read(proj)["scene"] if os.path.isfile(proj) else {}
        folder = glob.glob(os.path.join(data, "input", "3d_assets", "scenes", "blend", "scene_*"))[0]
        files = lambda: {f for f in os.listdir(folder) if f.endswith((".glb", ".hdr", ".cube"))}  # noqa: E731
        shots = [(c["name"], c["start"], c["end"], c["cameraName"]) for c in s.get("camera_shots", [])]
        check("import: exit 0, project made", code == 0 and s, log[-600:] if code else "")
        check("import: the markers' cameras became shots", shots == [("shot_1", 1, 13, "cam_a"), ("shot_2", 13, 25, "cam_b"), ("shot_3", 25, 37, "cam_c")], str(shots))
        check("import: the collections became scene layers", {"set", "props", "灯光"} <= {x["name"] for x in s["scene_layers"]})
        first = files()

        code, log = imported()
        check("again, unchanged: nothing converted", code == 0 and "不用重新转换" in log and files() == first)

        for shot, frame in (("shot_1", 6), ("shot_2", 20)):
            d, b, _ = picture(proj, shot, frame)
            check(f"{shot} in real time is close to Cycles", d < 6 and abs(b) < 4, f"mean difference {d}/255, brightness {b:+}")
            d, b, _ = picture(proj, shot, frame, "--pathtrace", "64")
            check(f"{shot} path traced is close to Cycles", d < 5 and abs(b) < 4, f"mean difference {d}/255, brightness {b:+}")
        d, b, more = picture(proj, "shot_3", 34)
        check("shot_3, in a room, in real time is close to Cycles", d < 15 and abs(b) < 10, f"mean difference {d}/255, brightness {b:+}")
        floor = float(more[252:272, 270:370].mean())
        check("shot_3: a roof the camera does not see keeps the sun off the floor", abs(floor) < 30, f"brightness there {floor:+.0f}")

        doc = read(proj)
        s = doc["scene"]
        by = lambda s: {o["name"]: o for o in s["objects"]}  # noqa: E731
        by(s)["scene"]["overrides"] = {"props/statue": {"position": [1.7, 2.0, -0.3], "rotation": [0, 0, 0], "scale": [1, 1, 1]}}
        by(s)["cam_b"]["pos"] = [6, 3, 6]
        s["camera_shots"][1]["name"] = "mine"
        s["environment"]["fog"] = {"mode": "exp2", "density": 0.01}
        s["environment_custom"] = {"image": s["environment"]["image"]}  # the studio's own copy
        s["objects"].append({"id": "own", "name": "own", "type": "cube", "pos": [0, 0, 0]})
        write(proj, doc)
        shutil.copy(proj, os.path.join(data, "copy.rtvp.json"))
        make("change")
        code, log = imported()
        n = read(proj)["scene"]
        o, old, new = by(n), by(s), read(os.path.join(folder, "scene.json"))
        check("both changed: moved part, camera, shot name, own object and fog are still there", code == 0 and "own" in o and o["scene"].get("overrides") and
              o["cam_b"]["pos"] == [6, 3, 6] and [c["name"] for c in n["camera_shots"]] == ["shot_1", "mine", "shot_3"] and n["environment"]["fog"]["density"] == 0.01,
              log[-600:] if code else "")
        check("both changed: the rest follows the .blend", o["scene"]["params"]["file"].endswith(new["glb"]) and new["glb"] not in first and
              o["cam_a"]["fov"] < old["cam_a"]["fov"] and n["environment"]["image"].endswith(new["env"]["image"]) and "extra" in {x["name"] for x in n["scene_layers"]})
        check("both changed: the studio's own copy of the sky points to the new file", n["environment_custom"]["image"] == n["environment"]["image"] and
              new["env"]["image"] not in first)
        check("the copied project still has its files", first <= files())
        os.remove(os.path.join(data, "copy.rtvp.json"))
        imported()
        check("without the copy the old files are gone", files() == {new["glb"], new["env"]["image"], new["tone"]["lut"]}, str(files()))

        write(proj, {"schema": "rtvp-project/1", "name": "scene", "scene": {"objects": []}})
        was = read(proj)
        code, log = imported()
        check("a different project of the same name is left alone", code == 0 and read(proj) == was and os.path.isfile(os.path.join(data, "scene_2.rtvp.json")))

        with open(blend, "wb") as f:
            f.write(b"not a blend")
        was = read(os.path.join(data, "scene_2.rtvp.json"))
        code, log = imported()
        check("a broken .blend: error and exit code 1, project as before", code == 1 and "转换失败" in log and read(os.path.join(data, "scene_2.rtvp.json")) == was)
    finally:
        if "--keep" in sys.argv:
            print("kept:", tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)
    n = RESULTS.count(False)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
