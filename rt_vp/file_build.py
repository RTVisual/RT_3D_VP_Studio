"""RT 3D VP Studio — build_model backend "file" (0.9.3): a model file made by any tool, on this computer or elsewhere. The agent
runs whatever it likes (OpenSCAD, FreeCAD, its own script, a service) and hands over the result; RTVP makes it one GLB in
metres, standing the right way, measures it and keeps it in the library like every other model.

op: file    absolute path, or a path under input/  (.glb .gltf .obj .fbx .stl .ply .usd* .abc .blend)
    up      the file's axis that points up: "y" (glTF's own, the default), "z", "-z", "x" ...
    front   the file's axis that points to the front ("+z"; for up "z": "-y")
    height  metres (else the height in `spec`.size); or scale: a factor
    ground  true: centred, standing on the ground (default when anything above is given)
Formats other than glTF go through Blender (blender_build.py).
"""
import hashlib
import os
import shutil
import tempfile

import numpy as np

from . import asset_library as lib
from . import model_checks as glb

THROUGH_BLENDER = (".obj", ".fbx", ".stl", ".ply", ".usd", ".usda", ".usdc", ".usdz", ".abc", ".blend")
AXES = {"x": (1, 0, 0), "y": (0, 1, 0), "z": (0, 0, 1)}


def axis(text, what):
    t = str(text).strip().lower()
    if t.lstrip("+-") not in AXES:
        raise ValueError(f'{what}: "x", "y", "z" or one with a minus sign, not "{text}"')
    return np.array(AXES[t.lstrip("+-")], "f8") * (-1 if t[0] == "-" else 1)


def stand(j, blob, op, height=None):
    """Puts a node above everything that turns, scales and grounds the model"""
    up = axis(op.get("up") or "y", "up")
    front = axis(op.get("front") or ("-y" if abs(up[2]) else "z"), "front")
    if up @ front:
        raise ValueError(f"up ({op.get('up') or 'y'}) and front ({op.get('front') or 'default'}) must be different axes: give both")
    M = np.eye(4)
    M[:3, :3] = np.array([np.cross(up, front), up, front])
    s = j["scenes"][j.get("scene", 0)]
    j["nodes"].append({"name": "Model", "children": s["nodes"], "matrix": M.T.ravel().tolist()})
    s["nodes"] = [len(j["nodes"]) - 1]
    lo, hi = glb.box(j, blob)
    if hi[1] - lo[1] <= 0 and height:
        raise ValueError("height: the model is flat; give scale")
    M[:3] *= height / (hi[1] - lo[1]) if height else float(op.get("scale") or 1)
    if op.get("ground", True):
        j["nodes"][-1]["matrix"] = M.T.ravel().tolist()
        lo, hi = glb.box(j, blob)
        M[:3, 3] -= [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2]
    j["nodes"][-1]["matrix"] = M.T.ravel().tolist()


def take(input_dir, name, path, op, spec=None):
    """A model file -> {"file": GLB in generated/}"""
    full = os.path.realpath(path if os.path.isabs(path) else os.path.join(input_dir, path))
    ext = os.path.splitext(full)[1].lower()
    if not os.path.isfile(full):
        raise ValueError(f"file: there is no {path} on the computer the studio runs on")
    if ext in THROUGH_BLENDER:
        from . import blender_build
        return done(input_dir, name, os.path.join(input_dir, blender_build.run(input_dir, name, f"load({full!r})")["file"]), op, spec, own=True)
    if ext not in (".glb", ".gltf"):
        raise ValueError(f"file: {ext or 'no extension'} is not a model format RTVP reads: .glb .gltf {' '.join(THROUGH_BLENDER)}")
    return done(input_dir, name, full, op, spec)


def done(input_dir, name, path, op, spec=None, own=False):
    size = (spec or {}).get("size")
    height = float(op.get("height") or 0) or (float(size[1]) if size and not op.get("scale") else None)
    with tempfile.TemporaryDirectory(prefix="rtvp_file_") as tmp:
        one = os.path.join(tmp, "model.glb")
        j, blob = glb.unpack(lib.pack_glb(path))
        if height or any(op.get(k) for k in ("up", "front", "scale", "ground")):
            stand(j, blob, op, height)
        else:
            glb.box(j, blob)  # says so when there is nothing in it
        glb.write(one, j, blob)
        with open(one, "rb") as f:
            h = hashlib.sha1(f.read()).hexdigest()[:10]
        d = os.path.join(input_dir, "3d_assets", "generated")
        os.makedirs(d, exist_ok=True)
        fn = os.path.join(d, f"{lib._slug(name)}_{h}.glb")
        shutil.move(one, fn)
    if own and os.path.realpath(path) != os.path.realpath(fn):
        os.remove(path)
    return {"file": lib._rel(input_dir, fn)}


def finish(input_dir, res, backend):
    """The last step of every GLB backend: plain colours the stage shows right, and the numbers (res["mesh"])"""
    path = os.path.join(input_dir, res["file"])
    j, blob = glb.read(path)
    if backend != "sand3d":  # those the page corrects itself (materials.js)
        blob = glb.plain_colours(j, blob)
        glb.write(path, j, blob)
    res["mesh"] = glb.measure(j, blob)
    return res


def build(input_dir, name, code, human=None, spec=None, op=None):
    from .blender_build import patiently
    return patiently(take, input_dir, name, str((op or {}).get("file") or code), {k: v for k, v in (op or {}).items() if k in ("up", "front", "height", "scale", "ground")}, spec)
