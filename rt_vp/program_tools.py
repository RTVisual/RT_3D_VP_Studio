"""RT 3D VP Studio — what programs of the build_model backends share (0.9.3). No imports from RTVP: it also runs in the sand3d
environment and in Blender.

spec        any thing's sizes, written down once and read by every tool (a person's come from GNM: `human`). Free JSON; two names mean
            something: "size": [width, height, depth] of the whole thing in metres (the result is compared with it), and
            "points": {"front_axle": [0, 0.4, 1.6]} in the stage's axes (Y up, front +Z), which programs get in their own.
use("x")    code kept for reuse: <library>/code/x.py (sand3d, blender) or x.js (kit), else what ships in rt_vp/code/
"""
import os
import types


def slug(name):
    s = "".join(c if c.isascii() and c.isalnum() else "_" for c in str(name).lower())
    while "__" in s:
        s = s.replace("__", "_")
    return s.strip("_")[:60]


def for_programs(spec):
    """points -> Z up, front -Y"""
    if not spec:
        return spec
    return {**spec, **({"points": {k: (p[0], -p[2], p[1]) for k, p in spec["points"].items()}} if spec.get("points") else {})}


def bob_lines(spec):
    """s_wheel_d = 0.8, s_size = (...), s_front_axle = (...): the numbers of a spec as Bob names"""
    out = []

    def go(name, v):
        if isinstance(v, bool) or v is None:
            return
        if isinstance(v, (int, float)):
            out.append(f"{name} = {v:.6g}")
        elif isinstance(v, dict):
            for k, x in v.items():
                go(name if k == "points" else f"{name}_{slug(k)}", x)
        elif isinstance(v, (list, tuple)) and v and all(isinstance(x, (int, float)) for x in v):
            out.append(f"{name} = {'(' if len(v) == 3 else '['}{','.join(f'{x:.6g}' for x in v)}{')' if len(v) == 3 else ']'}")
    go("s", for_programs(spec) or {})
    return out


def find(folders, name, ext):
    for d in folders:
        file = os.path.join(d, slug(name) + ext)
        if os.path.isfile(file):
            return file
    there = sorted({f[:-len(ext)] for d in folders if os.path.isdir(d) for f in os.listdir(d) if f.endswith(ext)})
    raise FileNotFoundError(f'use("{name}"): no such code{" for this backend" if there else ""}; there is {", ".join(there) or "none yet"}')


def user(folders, names):
    """-> use(name) for Python programs: the file runs once, with the same names the program finds"""
    done = {}

    def use(name):
        file = find(folders, name, ".py")
        if file not in done:
            with open(file, encoding="utf-8") as f:
                text = f.read()
            space = {**names, "use": use, "__name__": slug(name), "__file__": file}
            exec(compile(text, file, "exec"), space)  # noqa: S102  the user's own code, like the program that asks for it
            done[file] = types.SimpleNamespace(**{k: v for k, v in space.items() if not k.startswith("__")})
        return done[file]
    return use
