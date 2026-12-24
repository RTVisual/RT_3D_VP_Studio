"""0.9.3 building with any tool: the file door, shared sizes, kept code, small edits, numbers, ComfyUI (no browser, no network).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/modeling_check.py

  1. file: a finished GLB / OBJ / STL in millimetres, Z up, comes in standing, in metres, front to the front; wrong axes and formats say so
  2. numbers: a block with a hole, one inside out, one in the air, one stuck in another are found; a sound one is not accused
  3. spec: written once, read by name, in the axes of sand3d, Bob and Blender; `size` gives the height of a file without one
  4. kept code: use() finds the user's before RTVP's own, says what there is; save refuses to overwrite and refuses what is no workflow
  5. edits: change exactly one place, of the library's program or of a file; anything else is refused before anything is built
  6. comfyui, against a stand-in server: inputs are set by node id and title, the 3D file it saves comes back; pictures to another machine
     and paid nodes ask first; a missing node pack, a workflow without a 3D file and one in the wrong format say so
Blender and sand3d parts are SKIPPED where those are missing. Under half a minute.
"""
import http.server
import json
import os
import struct
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []

from rt_vp import asset_library as al  # noqa: E402
from rt_vp import blender_build, bob_build, comfyui_build, file_build, model_checks, program_tools, sand3d_build  # noqa: E402

FACES = [(0, 1, 3), (0, 3, 2), (4, 6, 7), (4, 7, 5), (0, 4, 5), (0, 5, 1), (2, 3, 7), (2, 7, 6), (0, 2, 6), (0, 6, 4), (1, 5, 7), (1, 7, 3)]


def ok(name, good, note=""):
    RESULTS.append(bool(good))
    print("PASS" if good else "FAIL", name, note if not good else "", flush=True)


def error(fn, *a, **k):
    try:
        fn(*a, **k)
    except Exception as e:  # noqa: BLE001
        return str(e)
    return ""


def block(x, y, z, w, h, d, flip=False, skip=()):
    V = [(x + a * w / 2, y + b * h / 2, z + c * d / 2) for a in (-1, 1) for b in (-1, 1) for c in (-1, 1)]
    return V, [f[::-1] if flip else f for i, f in enumerate(FACES) if i not in skip]


def glb(parts):
    """{name: (points, triangles)} -> bytes"""
    j, blob = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [], "accessors": [], "bufferViews": []}, b""
    for name, (V, F) in parts.items():
        at = len(j["accessors"])
        for data, kind, n, comp in ((b"".join(struct.pack("<3f", *v) for v in V), "VEC3", len(V), 5126), (b"".join(struct.pack("<3H", *f) for f in F), "SCALAR", 3 * len(F), 5123)):
            j["bufferViews"].append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data)})
            j["accessors"].append({"bufferView": len(j["bufferViews"]) - 1, "componentType": comp, "count": n, "type": kind,
                                   **({"min": [min(c) for c in zip(*V)], "max": [max(c) for c in zip(*V)]} if kind == "VEC3" else {})})
            blob += data + b"\0" * (-len(data) % 4)
        j["scenes"][0]["nodes"].append(len(j["nodes"]))
        j["nodes"].append({"name": name, "mesh": len(j["meshes"])})
        j["meshes"].append({"primitives": [{"attributes": {"POSITION": at}, "indices": at + 1}]})
    j["buffers"] = [{"byteLength": len(blob)}]
    text = json.dumps(j).encode()
    text += b" " * (-len(text) % 4)
    return struct.pack("<III", 0x46546C67, 2, 28 + len(text) + len(blob)) + struct.pack("<II", len(text), 0x4E4F534A) + text + struct.pack("<II", len(blob), 0x004E4942) + blob


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode())
    return path


def built(inp, res, backend="file"):
    return file_build.finish(inp, res, backend)["mesh"]


def near(a, b, eps=0.002):
    return len(a) == len(b) and all(abs(x - y) <= eps for x, y in zip(a, b))


def files(inp, tmp):
    # in the file: millimetres, Z up, front -Y; 200 wide, 100 deep, 400 high, the nose at the front
    parts = {"Post": block(0, 0, 200, 200, 100, 400), "Nose": block(0, -60, 300, 20, 22, 20)}
    src = write(f"{tmp}/post.glb", glb(parts))
    res = file_build.take(inp, "Post", src, {"up": "z", "scale": 0.001})
    m = built(inp, res)
    ok("file: millimetres with Z up come in standing, in metres", near(m["size"], [0.2, 0.4, 0.121]) and abs(m["lowest"]) < 1e-3, m)
    j, blob = model_checks.read(os.path.join(inp, res["file"]))
    P = {n: p for n, p, _, _ in model_checks.parts(j, blob)}
    ok("file: the nose points to +Z, to the front", P["Nose"][:, 2].max() > P["Post"][:, 2].max(), {k: v.max(0) for k, v in P.items()})
    ok("file: `height`, or the height of the spec, sets the size", near([built(inp, file_build.take(inp, "Post", src, {"up": "z", "height": 2}))["size"][1],
       built(inp, file_build.take(inp, "Post", src, {"up": "z"}, {"size": [1, 3, 1]}))["size"][1]], [2, 3]))
    notes = [error(file_build.take, inp, "Post", src, {"up": "z", "front": "z"}), error(file_build.take, inp, "Post", f"{tmp}/none.glb", {}),
             error(file_build.take, inp, "Post", write(f"{tmp}/a.step", "x"), {}), error(file_build.take, inp, "Post", write(f"{tmp}/bad.glb", b"nothing"), {})]
    ok("file: wrong axes, a missing file, an unknown format, a broken file say so", all(notes), notes)
    ok("file: a path out of input/ by ../ is refused", error(file_build.take, inp, "Post", "../" * 12 + "etc/hostname.glb", {}))


def numbers(inp, tmp):
    parts = {"Base": block(0, 50, 0, 200, 100, 100), "Post": block(0, 190, 0, 20, 300, 20), "Lid": block(0, 460, 0, 60, 10, 60, skip=(0,)), "Wrong": block(150, 50, 0, 20, 20, 20, flip=True)}
    m = built(inp, file_build.take(inp, "Faulty", write(f"{tmp}/faulty.glb", glb(parts)), {"scale": 0.001}))
    ok("numbers: the hole, the inside out one, the two in the air, the one stuck in another",
       m.get("open") == {"Lid": 3} and list(m.get("flipped", {})) == ["Wrong"] and set(m.get("floating", {})) == {"Lid", "Wrong"} and list(m.get("inside", {})) == ["Post in Base"], m)
    m = built(inp, file_build.take(inp, "Sound", write(f"{tmp}/sound.glb", glb({"Base": block(0, 0.5, 0, 1, 1, 1), "Top": block(0, 1.25, 0, 0.5, 0.5, 0.5)})), {}))
    ok("numbers: nothing is said about two sound blocks that touch", set(m) == {"size", "lowest", "triangles", "parts"}, m)


def specs(inp, tmp):
    wanted = {"name": "Small Cart", "size": [1, 0.8, 2], "wheel": {"d": 0.6}, "points": {"axle": [0, 0.3, 0.5]}}
    al.spec(inp, wanted)
    ok("spec: kept under its name and read by it; an unknown name says which there are", al.spec(inp, "small cart") == wanted and "small_cart" in error(al.spec, inp, "ship"))
    ok("spec: Bob gets names, points with Z up", {"s_wheel_d = 0.6", "s_axle = (0,-0.5,0.3)"} <= set(program_tools.bob_lines(wanted)), program_tools.bob_lines(wanted))
    if bob_build.available():
        m = built(inp, bob_build.build(inp, "Wheel", 'wheel = cylinder(r=s_wheel_d/2, h=0.1, axis=y)\n', None, wanted), "bob")
        ok("spec: a Bob wheel has the wheel's size", near([m["size"][0], m["size"][1]], [0.6, 0.6], 0.01), m)
    else:
        print("SKIPPED Bob: not installed")
    if sand3d_build.available():
        m = built(inp, sand3d_build.build(inp, "Box", 'def build():\n    d = spec["wheel"]["d"]\n    return s3d.box(\'b\', d, d, d) if spec["points"]["axle"][1] == -0.5 else None\n', None, wanted), "sand3d")
        ok("spec: sand3d reads it", near(m["size"], [0.6] * 3, 0.01), m)
    else:
        print("SKIPPED sand3d: not installed")


def code(inp, tmp):
    al.keep(inp, {"kind": "code", "name": "Wheels", "text": '"""Round things"""\n\n\ndef wheel(d, w=0.1):\n    return d * w\n'})
    it = next(i for i in al.search(inp, "wheel", "code", online=False)["results"] if i["id"] == "code:wheels")
    ok("code: search shows what a kept piece offers", it["offers"] == ["wheel(d, w=0.1)"] and it["notes"] == "Round things", it)
    use = program_tools.user(al.code_folders(inp), {})
    ok("code: use() gives it, and says what there is for a wrong name", use("wheels").wheel(2) == 0.2 and "cloth" in error(use, "sails"), error(use, "sails"))
    al.keep(inp, {"kind": "code", "name": "basics", "text": "mine = 1\n"})
    ok("code: the user's own comes before RTVP's", program_tools.user(al.code_folders(inp), {})("basics").mine == 1)
    os.remove(os.path.join(al.library_root(inp), "code", "basics.py"))
    ok("code: save does not overwrite by itself", "replace" in error(al.keep, inp, {"kind": "code", "name": "Wheels", "text": "x = 1"}))
    bad = write(os.path.join(al.library_root(inp), "code", "broken.py"), "def (:\n")
    ok("code: a broken file is refused by save and does not hide the others", "not Python" in error(al.keep, inp, {"kind": "code", "name": "js", "text": "const a = 1"})
       and {"code:wheels", "code:broken"} <= {i["id"] for i in al.kept(inp, "code")})
    os.remove(bad)
    ok("candidates: `any` puts kinds side by side", {"code", "program"} & {i["kind"] for i in al.search(inp, "wheel", "any", online=False)["results"]})


def edits(inp, tmp):
    f = write(f"{tmp}/p.py", "a = 1\nb = 1\n")
    ok("edits: one place of a file", al.program(inp, {"code_file": f, "edits": [{"old": "a = 1", "new": "a = 2"}]})[0] == "a = 2\nb = 1\n")
    ok("edits: a text that stands twice, or nowhere, is refused", "2 times" in error(al.program, inp, {"code_file": f, "edits": [{"old": "= 1", "new": ""}]})
       and "0 times" in error(al.program, inp, {"code_file": f, "edits": [{"old": "zz", "new": ""}]}))
    folder = os.path.join(al.library_root(inp), "codemodels", "wheel")
    write(f"{folder}/source.pipe", "cylinder(d=1)")
    write(f"{folder}/model.glb", glb({"Wheel": block(0, 0, 0, 1, 1, 1)}))
    write(f"{folder}/meta.json", json.dumps({"backend": "bob"}))
    ok("edits: a library model's own program, with its backend", al.program(inp, {"name": "Wheel", "edits": [{"old": "d=1", "new": "d=2"}]}) == ("cylinder(d=2)", "bob"))
    ok("code_file: only programs", error(al.program, inp, {"code_file": "/etc/hostname"}) and error(al.program, inp, {"code_file": "p.py"}))


class Stand(http.server.BaseHTTPRequestHandler):
    """what comfyui_build asks of a ComfyUI"""
    got, saved = [], "x.glb"

    def log_message(self, *a):
        pass

    def reply(self, d):
        data = d if isinstance(d, bytes) else json.dumps(d).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        p = self.path
        if p.startswith("/object_info/"):
            k = p.rsplit("/", 1)[1]
            self.reply({} if k == "Unknown" else {k: {"input": {}, "api_node": k == "Paid"}})
        elif p.startswith("/history"):
            self.reply({"1": {"status": {"completed": True, "status_str": "success"}, "outputs": {"9": {"3d": [{"filename": Stand.saved, "subfolder": "", "type": "output"}]}}}})
        elif p.startswith("/view"):
            self.reply(glb({"Lion": block(0, 0.5, 0, 1, 1, 1)}))
        else:
            self.reply({"queue_running": [], "queue_pending": []})

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        Stand.got.append((self.path, body))
        self.reply({"name": "up.png", "subfolder": "", "type": "input"} if "upload" in self.path else {"prompt_id": "1", "number": 1, "node_errors": {}})


def comfy(inp, tmp):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stand)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    op = {"comfy_url": f"http://127.0.0.1:{srv.server_port}", "height": 2}
    flow = {"5": {"class_type": "Text", "inputs": {"text": ""}, "_meta": {"title": "Prompt"}}, "7": {"class_type": "LoadImage", "inputs": {"image": ""}}, "9": {"class_type": "SaveGLB", "inputs": {}}}
    al.keep(inp, {"kind": "workflow", "name": "Lion", "text": json.dumps(flow)})
    pic = write(f"{tmp}/lion.png", b"\x89PNG")
    run = lambda c, **k: comfyui_build.build(inp, "Lion", json.dumps(c), op={**op, **k})  # noqa: E731
    m = built(inp, run({"workflow": "Lion", "set": {"Prompt.text": "a stone lion", "7.image": pic}}), "comfyui")
    sent = json.loads(Stand.got[-1][1])["prompt"]
    ok("comfyui: a kept workflow with its inputs set, its 3D file in the wanted height", m["size"][1] == 2 and sent["5"]["inputs"]["text"] == "a stone lion" and "up.png" in sent["7"]["inputs"]["image"], (m, sent))
    n = len(Stand.got)
    away = dict(op, comfy_url="http://gpu.example:8188")
    ok("comfyui: pictures to another machine and paid nodes ask first, nothing is sent",
       "needs_confirmation" in error(comfyui_build.build, inp, "Lion", json.dumps({"workflow": "Lion", "set": {"7.image": pic}}), op=away)
       and "needs_confirmation" in error(run, {"1": {"class_type": "Paid", "inputs": {}}}) and len(Stand.got) == n)
    ok("comfyui: a missing node pack, a wrong input, the interface's format say so", "Unknown" in error(run, {"1": {"class_type": "Unknown", "inputs": {}}})
       and "5 Text" in error(run, {"workflow": "Lion", "set": {"99.text": "x"}}) and "API" in error(run, {"nodes": [], "links": []}))
    Stand.saved = "x.png"
    ok("comfyui: a workflow that saves no 3D file says what it saved", "x.png" in error(run, {"workflow": "Lion"}))
    srv.shutdown()


def blender(inp, tmp):
    if not blender_build.available():
        print("SKIPPED Blender: none set up")
        return
    V, F = block(0, 0, 200, 200, 100, 400)
    src = write(f"{tmp}/post.obj", "o Post\n" + "".join("v %f %f %f\n" % v for v in V) + "".join("f %d %d %d\n" % tuple(i + 1 for i in f) for f in F))
    ok("Blender: an .obj comes through the file door", near(built(inp, file_build.take(inp, "Post", src, {"up": "z", "scale": 0.001}))["size"], [0.2, 0.4, 0.1]))
    prog = f'''b, s = use("basics"), spec["wheel"]["d"]
o = load({src!r})[0]
n = remember([s, "a"], lambda: {{"k": np.array([s * 2])}})["k"][0]
o.scale = (n / 200,) * 3
o.data.materials.clear()
o.data.materials.append(b.flat("Red", (0.5, 0.02, 0.02), 0.5))
print("axle", spec["points"]["axle"])
'''
    t = time.time()
    res = blender_build.run(inp, "Post 2", prog, None, al.spec(inp, "small cart"))
    m = built(inp, res, "blender")
    j, _ = model_checks.read(os.path.join(inp, res["file"]))
    ok("Blender: spec, use, load, remember; a plain colour arrives as a picture", max(m["size"]) > 2.3 and "baseColorTexture" in j["materials"][0]["pbrMetallicRoughness"], (m, j.get("materials")))
    print(f"     ({time.time() - t:.1f} s)")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="rtvp_modeling_") as tmp:
        inp = os.path.join(tmp, "input")
        os.makedirs(inp)
        for part in (files, numbers, specs, code, edits, comfy, blender):
            try:
                part(inp, tmp)
            except Exception as e:  # noqa: BLE001
                import traceback
                traceback.print_exc()
                ok(f"{part.__name__}: runs", False, e)
    print(f"{sum(RESULTS)}/{len(RESULTS)}")
    sys.exit(0 if all(RESULTS) else 1)
