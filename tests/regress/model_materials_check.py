"""0.8.8 models keep their materials as authored, wherever the file lives (headless Chrome via cdp_smoke.py).

Before 0.8.8 the model loader ran an old white-model pass on every model outside 3d_assets/library|threejs: a material
darker than luminance 0.12 became #f8fafc, roughness / metalness were forced to 0.35 / 0.1, every side became double
and dark vertex colours were stripped. A dark roof imported from elsewhere rendered white.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/model_materials_check.py

Writes two one-triangle GLBs without normals, both called model.glb (dark red in a/, dark blue in b/), under
input/3d_assets/_rtvp_matcheck/, and removes them afterwards.
  1. a model outside 3d_assets/library|threejs keeps colour, roughness, metalness, single side; normals are filled in; it casts shadows
  2. delete it and place the other model.glb under the same id: the new file's material shows
  3. both files placed at once: each keeps its own material
"""
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
INPUT = os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", "input"))
DIR = os.path.join(INPUT, "3d_assets", "_rtvp_matcheck")
RESULTS = []
RED, BLUE = [0.05, 0.01, 0.01], [0.01, 0.01, 0.05]


def glb(color):
    pos = struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0)
    j = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0, "name": "tri"}],
         "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "material": 0}]}],
         "materials": [{"name": "dark", "pbrMetallicRoughness": {"baseColorFactor": color + [1], "roughnessFactor": 0.9, "metallicFactor": 0.0}}],
         "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [1, 1, 0]}],
         "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(pos)}], "buffers": [{"byteLength": len(pos)}]}
    jb = json.dumps(j).encode(); jb += b" " * ((4 - len(jb) % 4) % 4)
    return struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(jb) + 8 + len(pos)) + struct.pack("<I4s", len(jb), b"JSON") + jb \
        + struct.pack("<I4s", len(pos), b"BIN\x00") + pos


JS = r"""(async () => {
  const sm = app.sceneManager, sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const run = async (ops) => { await app.executeAgentLiveCommand({ ops }); await sleep(2500); };
  const mat = (id) => {
    let m = null, mesh = null; sm.sceneObjects.get(id)?.mesh?.traverse?.((c) => { if (c.isMesh && !m) { m = c.material; mesh = c; } });
    return m ? { color: m.color.toArray().map(v => +v.toFixed(4)), roughness: m.roughness, metalness: m.metalness, side: m.side,
                 normals: !!mesh.geometry.attributes.normal, cast: mesh.castShadow } : null;
  };
  const put = (id, file) => ({ action: 'upsert_object', id, modelFile: file, pos: [0, 0, 0], scale: [1, 1, 1], normalize_units: false });
  const out = {};
  await run([put('ma', '3d_assets/_rtvp_matcheck/a/model.glb')]);
  out.plain = mat('ma');
  await run([{ action: 'delete_object', id: 'ma' }, put('ma', '3d_assets/_rtvp_matcheck/b/model.glb')]);
  out.replaced = mat('ma');
  await run([put('mb', '3d_assets/_rtvp_matcheck/a/model.glb'), put('mc', '3d_assets/_rtvp_matcheck/b/model.glb')]);
  out.both = [mat('mb'), mat('mc')];
  return JSON.stringify(out);
})()"""


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def near(m, color):
    return bool(m) and all(abs(a - b) < 2e-3 for a, b in zip(m["color"], color))


def main():
    for sub, col in (("a", RED), ("b", BLUE)):
        os.makedirs(os.path.join(DIR, sub), exist_ok=True)
        with open(os.path.join(DIR, sub, "model.glb"), "wb") as f:
            f.write(glb(col))
    try:
        with tempfile.TemporaryDirectory() as tmp:
            rep = os.path.join(tmp, "smoke.json")
            p = subprocess.run([sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--eval", JS, "--eval-timeout", "200",
                                "--out", rep, "--seconds", "60"], capture_output=True, text=True, timeout=500)
            try:
                ev = json.load(open(rep))["evals"][0]
                o = json.loads(ev if isinstance(ev, str) else ev.get("value") if isinstance(ev, dict) else "{}")
            except Exception as e:
                check("model materials", False, f"no result ({e}): {p.stdout[-400:]} {p.stderr[-400:]}")
                o = None
    finally:
        shutil.rmtree(DIR, ignore_errors=True)
    if o:
        m = o.get("plain")
        check("model outside library/threejs keeps colour / roughness / metalness / single side", near(m, RED) and m["roughness"] == 0.9
              and m["metalness"] == 0 and m["side"] == 0, json.dumps(m))
        check("missing normals are filled in, the mesh casts shadows", m and m["normals"] and m["cast"], json.dumps(m))
        check("same id, other model.glb: the new file's material", near(o.get("replaced"), BLUE), json.dumps(o.get("replaced")))
        b = o.get("both") or [None, None]
        check("two model.glb files at once keep their own materials", near(b[0], RED) and near(b[1], BLUE), json.dumps(b))
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
