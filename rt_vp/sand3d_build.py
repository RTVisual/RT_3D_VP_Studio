"""RT 3D VP Studio — build_model backend "sand3d" (0.8.8).

sand3d (https://github.com/Sandflow-ai/sand3d, Apache-2.0) writes 3D objects as short Python programs over Blender's
bpy: booleans, fillets, lofts, sweeps, joints, and nature forms (grass, moss, trees, water, rock). It needs its own
Python (bpy wheels exist for 3.11 / 3.13 only), so it runs in a subprocess of that interpreter:
    RTVP_SAND3D_PYTHON=<python>   or the default venv below (set up with uv, see SETUP).
The program text comes from build_model ops: it runs with the user's rights (like any local code the agent writes),
in a temp folder, isolated mode (-I), with a time limit. Result: input/3d_assets/generated/<slug>_<hash>.glb; a saved
build moves on to library/codemodels/<slug>/model.glb (+ source.py, meta.json, preview.png) like a kit build.
0.9.1: lengths in metres and RTVP's material names, like the kit (sand3d_runner.py).
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

from . import asset_library as lib
from .program_tools import for_programs

RUNNER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sand3d_runner.py")
TIMEOUT_S = 180
SETUP = ("uv venv --python 3.11 ~/.local/share/rtvp/sand3d-venv && "
         "VIRTUAL_ENV=~/.local/share/rtvp/sand3d-venv uv pip install sand3d")


def default_python():
    if sys.platform == "win32":
        base = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "rtvp", "sand3d-venv", "Scripts", "python.exe")
    else:
        base = os.path.join(os.path.expanduser("~"), ".local", "share", "rtvp", "sand3d-venv", "bin", "python")
    return os.environ.get("RTVP_SAND3D_PYTHON") or base


def available():
    return os.path.isfile(default_python())


def _clean_log(text):
    # Blender's exporter logs every step at INFO; keep what explains a failure
    lines = [ln for ln in str(text or "").splitlines() if ln.strip() and " | INFO: " not in ln]
    return "\n".join(lines)[-3000:]


def run_program(code, timeout=TIMEOUT_S, more=None):
    """sand3d program text -> GLB bytes; `more` (0.9.3): {"sheet": a person's measurements (`human` in the program), "spec", "code": folders of use()}.
    Raises RuntimeError with the program's traceback."""
    py = default_python()
    if not os.path.isfile(py):
        raise RuntimeError(f"sand3d is not installed (no Python at {py}). Set up once: {SETUP} "
                           "(or point RTVP_SAND3D_PYTHON at a Python 3.11 / 3.13 with sand3d). Without it: leave out "
                           "backend \"sand3d\" to build with the kit, or place_asset a library model")
    tmp = tempfile.mkdtemp(prefix="rtvp_sand3d_")
    try:
        prog, out = os.path.join(tmp, "program.py"), os.path.join(tmp, "model.glb")
        with open(prog, "w", encoding="utf-8") as f:
            f.write(code)
        known = os.path.join(tmp, "more.json")
        with open(known, "w", encoding="utf-8") as f:
            json.dump(more or {}, f)
        try:
            r = subprocess.run([py, "-I", "-X", "utf8", RUNNER, prog, out, known], cwd=tmp, capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"sand3d: the program ran longer than {timeout} s")
        if r.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("sand3d failed:\n" + (_clean_log(r.stderr) or _clean_log(r.stdout) or f"exit {r.returncode}"))
        with open(out, "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def build(input_dir, name, code, human=None, spec=None, op=None):
    """-> {"file": the GLB under input/3d_assets/generated/ (path relative to input/)}. The page previews it; a saved
    build then moves into the library with asset_library.save_codemodel, the same step as a kit build (0.9.1)."""
    from . import human_build
    glb = run_program(code, more={"sheet": human_build.sheet(input_dir, human) if human else None, "spec": for_programs(spec), "code": lib.code_folders(input_dir)})
    d = os.path.join(input_dir, "3d_assets", "generated")
    os.makedirs(d, exist_ok=True)
    fn = os.path.join(d, f"{lib._slug(name)}_{hashlib.sha1(glb).hexdigest()[:10]}.glb")
    with open(fn, "wb") as f:
        f.write(glb)
    return {"file": lib._rel(input_dir, fn)}
