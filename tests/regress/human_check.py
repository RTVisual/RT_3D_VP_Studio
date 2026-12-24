"""0.9.3 people: build_model backends human and blender, and `human` in every backend (no browser, no network).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/human_check.py

  1. sheet of measurements (a made-up one): axes of the programs, a loop around the body keeps its distance from the
     skin, a wrong name says which there are; Bob gets the same numbers as names, its line numbers count the agent's lines
  2. data: files with a wrong sha256 are refused and not kept; a person's name leads to its specification
  3. long builds: the same call again waits for the same build, a failed one says why and can be tried again
  4. the Blender program comes from RTVP_BLENDER or rtvp_config.json, and `setup` keeps what stands there
  5. the real thing, where the GNM data and Blender (or the sand3d environment) are: wanted height and waist are met,
     the palms are on the thumbs' side, 64 bones, the wished expressions; a program with clothes, a part from the library, a pose and an animation gives one
     GLB with skeleton, shapes and clip; a program's error comes back with its line. SKIPPED otherwise, and it says so
About a minute.
"""
import json
import math
import os
import struct
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []

from rt_vp import asset_library as al  # noqa: E402
from rt_vp import blender_build, bob_build, comfy_setup, human_build, human_sheet, sand3d_build  # noqa: E402

RING = [[0.2 * math.cos(a), 1.0, 0.1 * math.sin(a)] for a in [2 * math.pi * k / 48 for k in range(48)]]
MADE_UP = {"joints": {"left_hand": [0.5, 1.0, 0.2]}, "landmarks": {"chin": [0, 1.5, 0.1]}, "measures": {"height": {"value": 1.7}, "waist": {"value": 0.9}},
           "sections": {"waist": {"center": [0, 1.0, 0], "direction": [0, 1, 0], "width": 0.4, "depth": 0.2, "girth": 0.97, "outline": RING}}}
SPEC = {"group": "asian", "gender": "male", "height": 1.68, "build": -0.6, "seed": 3, "measures": {"waist": 0.84}, "expressions": ["blink", "happy"]}


def ok(name, good, note=""):
    RESULTS.append(bool(good))
    print("PASS" if good else "FAIL", name, note if not good else "")


def error(fn, *a, **k):
    try:
        fn(*a, **k)
    except Exception as e:  # noqa: BLE001
        return str(e)
    return ""


def sheets():
    s = human_sheet.Sheet(MADE_UP)
    ok("sheet: Y up, front +Z -> Z up, front -Y", s.joint("left_hand") == (0.5, -0.2, 1.0))
    d = [math.hypot(p[0] / 0.2, p[1] / 0.1) for p in s.outline("waist", 0.01)]
    near = [min(math.dist(p, human_sheet.z_up(q)) for q in RING) for p in s.outline("waist", 0.01)]
    ok("sheet: outline(gap) is outside, that far off the skin", min(d) > 1.04 and 0.0085 < min(near) and max(near) < 0.0115, (min(d), min(near), max(near)))
    ok("sheet: a wrong name lists the right ones", "left_hand" in error(s.joint, "hand"))
    lines = human_sheet.bob_lines(MADE_UP)
    ok("bob names", {"h_left_hand", "h_chin", "h_height", "h_waist_at", "h_waist_w", "h_waist_ring"} <= {x.split(" = ")[0] for x in lines})
    if bob_build.available():
        try:
            real, human_build.sheet = human_build.sheet, lambda *_: MADE_UP
            with tempfile.TemporaryDirectory() as tmp:
                r = bob_build.build(tmp, "Belt", "belt = sweep([(-.002,-.02),(.002,-.02),(.002,.02),(-.002,.02)], h_waist_ring + [h_waist_ring[0]])", "x")
                box = r["report"]["parts"]["belt"]
                ok("bob: a belt from h_waist_ring", abs(box["bbox_max"][0] - 0.202) < 0.003 and abs(box["bbox_max"][2] - 1.02) < 0.003, box)
                ok("bob: errors count the agent's lines", "line 2 " in error(bob_build.build, tmp, "Bad", "a = box(1,1,1)\nb = nothing(2)", "x"))
        finally:
            human_build.sheet = real
    else:
        print("SKIPPED bob is not installed")


def data(tmp):
    files, download, where = human_build.FILES, al._Http.download, human_build.folders
    try:
        human_build.FILES = {"a.npz": ("https://example.invalid/a.npz", "0" * 64)}
        human_build.folders = lambda d: [os.path.join(tmp, "gnm")]

        def fake(self, url, dest, *a, **k):
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(b"something else")
        al._Http.download = fake
        ok("data: a wrong file is refused and not kept", "not the expected file" in error(human_build.ensure_data, tmp) and not os.listdir(os.path.join(tmp, "gnm")))
    finally:
        human_build.FILES, al._Http.download, human_build.folders = files, download, where
    d = os.path.join(al.library_root(tmp), "codemodels", "stone_mason")
    os.makedirs(d)
    with open(os.path.join(d, "source.json"), "w", encoding="utf-8") as f:
        json.dump(SPEC, f)
    ok("a name leads to its specification", human_build.specification(tmp, "Stone Mason") == SPEC == human_build.specification(tmp, "code:stone_mason")
       == human_build.specification(tmp, json.dumps(SPEC)))
    ok("an unknown name says what to do", 'backend "human"' in error(human_build.specification, tmp, "nobody"))


def waiting():
    begun, wait, blender_build.WAIT_S = [], blender_build.WAIT_S, 0.3

    def slow(x):
        begun.append(x)
        time.sleep(0.5)
        if x == "bad" and len(begun) < 3:
            raise RuntimeError("line 7: no")
        return x
    try:
        first, second = error(blender_build.patiently, slow, "good"), blender_build.patiently(slow, "good")
        ok("a long build: once begun, the same call picks it up", "same op again" in first and second == "good" and begun == ["good"], (first, begun))
        error(blender_build.patiently, slow, "bad")
        again = error(blender_build.patiently, slow, "bad")
        time.sleep(0.1)
        ok("a failed build says why, and can be tried again", again == "line 7: no" and not blender_build._JOBS and "same op" in error(blender_build.patiently, slow, "bad"), again)
        time.sleep(0.6)
        ok("... and then succeeds", blender_build.patiently(slow, "bad") == "bad")
    finally:
        blender_build.WAIT_S = wait


def program(tmp):
    env, config = os.environ.pop("RTVP_BLENDER", None), comfy_setup.CONFIG
    comfy_setup.CONFIG = os.path.join(tmp, "rtvp_config.json")
    try:
        with open(comfy_setup.CONFIG, "w", encoding="utf-8") as f:
            json.dump({"blender": __file__}, f)
        a = blender_build.default_binary()
        os.environ["RTVP_BLENDER"] = sys.executable
        ok("Blender: rtvp_config.json, and RTVP_BLENDER before it", a == __file__ and blender_build.default_binary() == sys.executable)
    finally:
        os.environ.pop("RTVP_BLENDER", None)
        comfy_setup.CONFIG = config
        if env is not None:
            os.environ["RTVP_BLENDER"] = env


def glb(input_dir, r):
    with open(os.path.join(input_dir, r["file"]), "rb") as f:
        size = struct.unpack("<3I2I", f.read(20))[3]
        return json.loads(f.read(size))


CLOTHES = '''
def build():
    b = human.body()
    ring = human.outline("chest", gap=0.02)
    me = bpy.data.meshes.new("Tube")
    low = [(x, y, z - 0.25) for x, y, z in ring]
    me.from_pydata(ring + low, [], [(i, (i + 1) % 48, 48 + (i + 1) % 48, 48 + i) for i in range(48)])
    o = bpy.data.objects.new("Tube", me)
    bpy.context.scene.collection.objects.link(o)
    human.wear(o)
    n = len(b.data.vertices)
    assert human.cover(o) > 100 and len(b.data.vertices) < n
    for q in part("Buckle"):
        human.wear(q, bone="spine_1")
    for side in ("left", "right"):  # the thumb lies on the palm's side of the hand: fingers bent that way close, the other way break
        f, w, palm = human.hand(side)
        thumb = Vector(human.joint("left_hand_thumb_3")) - Vector(human.joint("left_hand"))
        if side == "right":
            thumb.x = -thumb.x
        assert thumb.dot(palm) > 0.02 and abs(palm @ f) < 1e-6, side
    human.pose({"left_upper_arm": (0, 40, 0)}, 1)
    human.pose({"left_upper_arm": (0, 0, 0)}, 12)
    human.express({"blink": 0}, 1)
    human.express({"blink": 1}, 12)
    bpy.context.scene.frame_end = 12
'''


def real(tmp):
    where = human_build.data_folder(tmp)
    if not where or not blender_build.available():
        print("SKIPPED the real builds: they need the GNM data (made with the first person) and Blender")
        return
    s = human_build.sheet(tmp, SPEC)
    ok("a person: wanted height and waist are met", abs(s["measures"]["height"]["value"] - 1.68) < 0.002 and abs(s["measures"]["waist"]["value"] - 0.84) < 0.004 and not s.get("missed"),
       (s["measures"]["height"], s["measures"]["waist"], s.get("missed")))
    ok("a wrong specification says what is possible", "asian" in error(human_build.sheet, tmp, {"group": "martian"}))
    r = human_build.make(tmp, "Mason", json.dumps(SPEC))
    g = glb(tmp, r)
    ok("body: 64 bones, two expressions, one person", len(g["skins"][0]["joints"]) >= 64 and r["report"]["expressions"] == ["blink", "happy"]
       and abs(r["report"]["parts"]["Body"]["max"][2] - 1.68) < 0.01, r["report"])
    al.save_codemodel(tmp, "Mason", source=json.dumps(SPEC), glb_file=r["file"], backend="human")
    if sand3d_build.available():
        r = sand3d_build.build(tmp, "Buckle", "def build():\n    return s3d.assembly('b', s3d.at(s3d.box('buckle', .04, .01, .04), z=human.at('waist')[2], y=human.at('waist')[1] - human.depth('waist') / 2 - .01))\n", "Mason")
        al.save_codemodel(tmp, "Buckle", source="", glb_file=r["file"], backend="sand3d")
        r = blender_build.run(tmp, "Dressed", CLOTHES, "Mason")
        g = glb(tmp, r)
        ok("dressed: skeleton, shapes, a clip, the part from the library", len(r["report"]["parts"]) == 3 and g["skins"] and r["report"]["frames"] == [1, 12]
           and len(g["animations"]) == 1 and {c["target"]["path"] for c in g["animations"][0]["channels"]} >= {"rotation", "weights"}, r["report"])
    else:
        print("SKIPPED clothes and parts: no sand3d environment")
    ok("a program's error comes back with its line", "line 2" in (e := error(blender_build.run, tmp, "Bad", "x = 1\nnothing_here()\n")) and "nothing_here" in e, e)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        sheets()
        data(tmp)
        waiting()
        program(tmp)
        real(tmp)
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
