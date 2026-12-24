"""Runs one sand3d program and exports it as GLB (0.8.8 build_model backend "sand3d").

Executed by sand3d_build.py with the sand3d Python (its own venv: Blender's bpy has no wheel for every Python), as
`python -I sand3d_runner.py <program.py> <out.glb>`. Standalone on purpose: it must not import the plugin.
The program defines build() returning the root part / assembly (or sets `result`); `s3d` is pre-imported.

0.9.1 RTVP's rules, the same as the kit backend's: lengths in metres (a program may still call s3d.units("mm") before
its first verb, as sand3d's own examples assume mm), and RTVP's material preset names work as sand3d kinds. On the
stage every sand3d material takes the RTVP preset of its name (materials.js adoptSand3dMaterials), so the kinds added
here only need to be near enough for sand3d's own export. Axes stay sand3d's inside the program (Z up, front -Y: its
verbs build along Z); the GLB arrives Y up with the front facing +Z, like a kit model.
"""
import json
import os
import runpy
import struct
import sys

import sand3d as s3d
from sand3d import materials as _materials

# RTVP preset -> the sand3d kind it starts from, and what differs
RTVP_KINDS = {"wood": ("oak", {}), "brushed_metal": ("brushed_steel", {}), "emissive": ("light", {}),
              "car_paint": ("painted_metal", {"roughness": 0.32, "coat": 1.0}), "clear_glass": ("glass", {}),
              "reflective_floor": ("marble", {"roughness": 0.12}), "wet_floor": ("concrete", {"roughness": 0.25})}


def mark_materials(path):
    """Tag each material of the GLB with its sand3d kind (the first word of the name sand3d gives it) and what the
    program changed (the words after: "#rrggbb" / "(r, g, b)" colour, key=value), as glTF extras: material.userData.s3d
    on the stage. Blender's exporter does not carry sand3d's own tag, and a name alone could be any file's."""
    with open(path, "rb") as f:
        data = f.read()
    n = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:20 + n])
    if not doc.get("materials"):
        return
    for m in doc["materials"]:
        words = str(m.get("name", "")).split()
        if words:
            changed = {w.split("=")[0] for w in words[1:] if "=" in w}
            if any(w.startswith(("#", "(")) for w in words[1:]):
                changed.add("color")
            m.setdefault("extras", {})["s3d"] = {"kind": words[0], "set": sorted(changed)}
    js = json.dumps(doc, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    body = struct.pack("<II", len(js), 0x4E4F534A) + js + data[20 + n:]
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, 12 + len(body)) + body)


def main(program, out, more=None):
    s3d.units("m")
    for kind, (base, over) in RTVP_KINDS.items():
        _materials.PRESETS.setdefault(kind, {**_materials.PRESETS[base], **over})
    known = {}
    if more:  # 0.9.3 a person's measurements, a thing's sizes, code kept for reuse
        with open(more, encoding="utf-8") as f:
            known = json.load(f)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import human_sheet
    import program_tools
    names = {"s3d": s3d, "sand3d": s3d, "human": human_sheet.Sheet(known["sheet"]) if known.get("sheet") else None, "spec": known.get("spec")}
    names["use"] = program_tools.user(known.get("code") or [], dict(names))
    ns = runpy.run_path(program, init_globals=names)
    root = ns["build"]() if callable(ns.get("build")) else ns.get("result")
    if root is None:
        raise SystemExit("the program must define build() returning the root part / assembly (or set `result`)")
    s3d.export(root, out)  # GLB in metres, Y up
    mark_materials(out)


if __name__ == "__main__":
    main(*sys.argv[1:])
