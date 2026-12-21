"""RT 3D VP Studio — flipbooks rendered with the user's own TsubuNova (0.9.2).

TsubuNova (https://github.com/HarukiExplorer/TsubuNova, MIT) is a local 3D VFX editor. Its download carries a CPU
renderer that turns a project (.tsubunova.json) into a flipbook from any direction: a sheet of transparent frames with
their timing (Atlas.png + Atlas.json). RTVP runs that as a subprocess (tsubunova_flipbook.mjs) so add_flipbook can bake
an effect from the direction of a stage camera; scenes/flipbook/scene.js plays the result.
    RTVP_TSUBUNOVA=<the extracted TsubuNova folder>   or ~/TsubuNova
TsubuNova is not shipped or installed by RTVP (INSTALL). The Windows download has its own Node.js (runtime/node.exe),
the Node download needs `node` 22.15+ on PATH. Run with TsubuNova 5.0.0: lib/flipbook.mjs is its own module,
not a documented command, so another version may need this file changed (the error then says what is missing).
Result: input/3d_assets/scenes/flipbook/<name>_<hash>/ ; the same project and options are rendered once.
"""
import hashlib
import json
import os
import shutil
import subprocess

from . import asset_library as lib
from .platform_util import path_in

TIMEOUT_S = 600
INSTALL = ("https://github.com/HarukiExplorer/TsubuNova/releases/latest : extract TsubuNova-Node.zip (needs Node.js 22.15+) "
           "or TsubuNova-Windows-x64.zip to a folder, then set RTVP_TSUBUNOVA to that folder (or name it ~/TsubuNova)")
HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tsubunova_flipbook.mjs")
# what lib/flipbook.mjs accepts (5.0.0)
CHOICES = {"frames": (16, 36, 64), "tile": (128, 256, 512), "scale": (1, 2), "samples": (1, 2, 4)}
RANGES = {"yaw": (-360, 360), "pitch": (-90, 90), "zoom": (0.1, 12), "start": (0, 1e6), "end": (0, 1e6), "shutter": (0, 1)}
FLAGS = ("ortho", "trim")


def root():
    """-> the folder that holds lib/flipbook.mjs (the Windows download keeps it under app/), or None"""
    base = os.environ.get("RTVP_TSUBUNOVA") or os.path.join(os.path.expanduser("~"), "TsubuNova")
    for d in (base, os.path.join(base, "app")):
        if os.path.isfile(os.path.join(d, "lib", "flipbook.mjs")):
            return d
    return None


def node(app):
    """the download's own Node.js (Windows: runtime/node.exe next to app/), else `node` on PATH"""
    own = os.path.join(os.path.dirname(app), "runtime", "node.exe")
    return own if os.path.isfile(own) else shutil.which("node")


def available():
    """-> (ok, what was found or what is missing)"""
    app = root()
    if not app:
        return False, "TsubuNova not found"
    exe = node(app)
    return (True, f"{app} (node: {exe})") if exe else (False, f"{app}: no Node.js (22.15+) on PATH")


def options(d):
    """the flipbook options of a request, checked -> dict for lib/flipbook.mjs"""
    out = {}
    for k, v in (d or {}).items():
        if v is None:
            continue
        if k in CHOICES:
            if v not in CHOICES[k]:
                raise ValueError(f"{k} must be one of {list(CHOICES[k])}")
            out[k] = v
        elif k in RANGES:
            lo, hi = RANGES[k]
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
                raise ValueError(f"{k} must be a number in {lo} .. {hi}")
            out[k] = v
        elif k in FLAGS:
            out[k] = bool(v)
        else:
            raise ValueError(f"unknown flipbook option {k}")
    return out


def render(input_dir, project, name=None, opts=None):
    """project: a .tsubunova.json below input/ (absolute, or relative to input/). -> {"file": Atlas.json relative to
    3d_assets/scenes/flipbook/ (what the flipbook module's params.file takes), "manifest", "cached"}"""
    opts = options(opts)
    path = project if os.path.isabs(project) else os.path.join(input_dir, project)
    if not path_in(path, input_dir) or not os.path.isfile(path):
        raise ValueError(f"project file not found below input/: {project}")
    with open(path, "rb") as f:
        body = f.read()
    home = os.path.join(input_dir, "3d_assets", "scenes", "flipbook")
    key = hashlib.sha1(body + json.dumps(opts, sort_keys=True).encode()).hexdigest()[:10]
    stem = os.path.basename(path).split(".")[0]
    out = os.path.join(home, f"{lib._slug(name or stem)}_{key}")
    atlas = os.path.join(out, "Atlas.json")
    rel = os.path.relpath(atlas, home).replace(os.sep, "/")
    if os.path.isfile(atlas) and os.path.isfile(os.path.join(out, "Atlas.png")):
        with open(atlas, encoding="utf-8") as f:
            m = json.load(f)
        m.pop("cells", None)
        return {"file": rel, "manifest": m, "cached": True}
    app = root()
    exe = node(app) if app else None
    if not exe:
        raise RuntimeError(f"TsubuNova is not installed ({available()[1]}). {INSTALL}. Without it: export the flipbook "
                           "in TsubuNova yourself and give add_flipbook its Atlas.json as `file`")
    try:
        r = subprocess.run([exe, HELPER, app, path, out, json.dumps(opts)], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        shutil.rmtree(out, ignore_errors=True)
        raise RuntimeError(f"tsubunova: the render ran longer than {TIMEOUT_S} s (fewer frames or a smaller tile?)")
    try:
        rep = json.loads((r.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        rep = None
    if r.returncode != 0 or not isinstance(rep, dict) or not rep.get("ok") or not os.path.isfile(atlas):
        shutil.rmtree(out, ignore_errors=True)  # no half-written folder: the next call would take it for a finished one
        err = rep.get("error") if isinstance(rep, dict) else None
        raise RuntimeError("tsubunova: " + str(err or (r.stderr or "").strip() or (r.stdout or "").strip() or f"exit {r.returncode}")[-3000:])
    return {"file": rel, "manifest": rep["manifest"], "version": rep.get("version"), "cached": False}
