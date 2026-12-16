"""RT 3D VP Studio — build_model backend "sand3d" (0.8.8).

sand3d (https://github.com/Sandflow-ai/sand3d, Apache-2.0) writes 3D objects as short Python programs over Blender's
bpy: booleans, fillets, lofts, sweeps, joints, and nature forms (grass, moss, trees, water, rock). It needs its own
Python (bpy wheels exist for 3.11 / 3.13 only), so it runs in a subprocess of that interpreter:
    RTVP_SAND3D_PYTHON=<python>   or the default venv below (set up with uv, see SETUP).
The program text comes from build_model ops: it runs with the user's rights (like any local code the agent writes),
in a temp folder, isolated mode (-I), with a time limit. Results: library/codemodels/<slug>/model.glb (+ source.py,
meta.json), or input/3d_assets/generated/<slug>_<hash>.glb with save=false.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

from . import asset_library as lib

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


def run_program(code, timeout=TIMEOUT_S):
    """sand3d program text -> GLB bytes. Raises RuntimeError with the program's traceback."""
    py = default_python()
    if not os.path.isfile(py):
        raise RuntimeError(f"sand3d is not installed (no Python at {py}). Set up once: {SETUP} "
                           "(or point RTVP_SAND3D_PYTHON at a Python 3.11 / 3.13 with sand3d)")
    tmp = tempfile.mkdtemp(prefix="rtvp_sand3d_")
    try:
        prog, out = os.path.join(tmp, "program.py"), os.path.join(tmp, "model.glb")
        with open(prog, "w", encoding="utf-8") as f:
            f.write(code)
        try:
            r = subprocess.run([py, "-I", "-X", "utf8", RUNNER, prog, out], cwd=tmp, capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"sand3d: the program ran longer than {timeout} s")
        if r.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("sand3d failed:\n" + (_clean_log(r.stderr) or _clean_log(r.stdout) or f"exit {r.returncode}"))
        with open(out, "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def build(input_dir, name, code, save=True, meta=None):
    """-> {"file": path relative to input/, "item": library item or None}"""
    glb = run_program(code)
    if not save:
        d = os.path.join(input_dir, "3d_assets", "generated")
        os.makedirs(d, exist_ok=True)
        fn = os.path.join(d, f"{lib._slug(name)}_{hashlib.sha1(glb).hexdigest()[:10]}.glb")
        with open(fn, "wb") as f:
            f.write(glb)
        return {"file": lib._rel(input_dir, fn), "item": None}
    root = lib.library_root(input_dir)
    slug = lib._slug(name)
    d = os.path.join(root, "codemodels", slug)
    os.makedirs(d, exist_ok=True)
    for stale in ("model.json", "source.js", "preview.png"):  # same name = replace, whichever backend built it before
        if os.path.isfile(os.path.join(d, stale)):
            os.remove(os.path.join(d, stale))
    with open(os.path.join(d, "model.glb"), "wb") as f:
        f.write(glb)
    with open(os.path.join(d, "source.py"), "w", encoding="utf-8") as f:
        f.write(code)
    meta = {**(meta or {}), "backend": "sand3d"}
    with open(os.path.join(d, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    it = lib._item(input_dir, id=f"code:{slug}", kind="model", source="code", name=name,
                   file=lib._rel(input_dir, os.path.join(d, "model.glb")), tags=list(meta.get("tags") or []) + lib._tokens(name),
                   category=meta.get("category", ""), license="own work", author="RT 3D VP build_model (sand3d)",
                   dims_m=meta.get("dims_m"), extra={"backend": "sand3d"})
    lib._log_license(root, {"id": it["id"], "file": it["file"], "title": name, "author": "built in RT 3D VP Studio (build_model, sand3d)",
                            "source": "own work", "license": "own work", "date": time.strftime("%Y-%m-%d"),
                            "notes": "made with sand3d (Apache-2.0)"})
    lib._put_item(root, it)
    return {"file": it["file"], "item": it}
