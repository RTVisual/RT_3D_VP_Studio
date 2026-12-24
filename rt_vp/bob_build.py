"""RT 3D VP Studio — build_model backend "bob" (0.9.2).

Bob (https://github.com/Bndrwe/bob, MIT) is one small binary that builds solids from a short script (boxes, revolves,
sweeps, exact booleans, bevels, gears, threads) in milliseconds and reports on every part: watertight, pieces, holes,
volume, bounding box, parts that almost touch. RTVP runs it as a subprocess and hands that report back with the build,
so the agent can fix a model before looking at the preview.
    RTVP_BOB=<path to bob>   or `bob` on PATH, or ~/.local/bin/bob (where Bob's installer puts it)
Bob is not shipped or installed by RTVP (INSTALL). The script text comes from build_model ops: it runs with the user's
rights (like any local code the agent writes), in a temp folder, with a time limit.
Scripts are Bob's own: metres, Z up, front toward -Y. Bob writes Y-up glTF, its (x, y, z) -> the stage's (x, z, -y):
on the stage the model is Y up with its front toward +Z, like the other backends (checked with bob 1.0.1).
One material per part: keep differently coloured pieces as separate parts.
Result: input/3d_assets/generated/<slug>_<hash>.glb; a saved build moves on to library/codemodels/<slug>/model.glb
(+ source.pipe, meta.json, preview.png) like a kit or sand3d build.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile

from . import asset_library as lib
from . import program_tools
from .human_sheet import bob_lines

TIMEOUT_S = 120
INSTALL = ("https://github.com/Bndrwe/bob/releases/latest : put bob-linux-x86_64 on PATH as `bob` (chmod +x), or run "
           "Bob's installer (tools/install.sh; Windows: tools/install.ps1, runs through WSL)")


def default_binary():
    return (os.environ.get("RTVP_BOB") or shutil.which("bob")
            or os.path.join(os.path.expanduser("~"), ".local", "bin", "bob"))


def available():
    return os.path.isfile(default_binary())


def _report(text):
    """`bob eval --json` prints the part report as JSON (one object, or one per line): parsed, else the text itself"""
    text = str(text or "").strip()
    try:
        return json.loads(text)
    except ValueError:
        rows = []
        for ln in text.splitlines():
            try:
                rows.append(json.loads(ln))
            except ValueError:
                return text[-3000:]
        return rows[0] if len(rows) == 1 else rows


def run_script(code, timeout=TIMEOUT_S):
    """Bob script text -> (GLB bytes, report). Raises RuntimeError with Bob's message (line, column, what is wrong)."""
    exe = default_binary()
    if not os.path.isfile(exe):
        raise RuntimeError(f"Bob is not installed (no binary at {exe}). {INSTALL}; or point RTVP_BOB at it. Without it: "
                           "leave out backend \"bob\" to build with the kit, or place_asset a library model")
    tmp = tempfile.mkdtemp(prefix="rtvp_bob_")
    try:
        with open(os.path.join(tmp, "model.pipe"), "w", encoding="utf-8") as f:
            f.write(code)
        try:  # relative paths in cwd: they also reach a Bob that runs through Docker / WSL
            r = subprocess.run([exe, "eval", "--json", "--scene", "--out", "model.glb", "model.pipe"], cwd=tmp,
                               capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"bob: the script ran longer than {timeout} s")
        out = os.path.join(tmp, "model.glb")
        rep = _report(r.stdout)
        if r.returncode != 0 or not os.path.isfile(out) or (isinstance(rep, dict) and rep.get("ok") is False):
            # with --json Bob reports a script error on stdout: {"ok": false, "error": "line 1 col 16: ..."}
            err = rep.get("error") if isinstance(rep, dict) else None
            raise RuntimeError("bob: " + str(err or (r.stderr or "").strip() or (r.stdout or "").strip() or f"exit {r.returncode}")[-3000:])
        with open(out, "rb") as f:
            return f.read(), rep
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def build(input_dir, name, code, human=None, spec=None, op=None):
    """human (0.9.3): a person's measurements, names starting with h_ in the script (human_sheet.bob_lines); spec: any thing's
    sizes, names starting with s_ (program_tools.py).
    -> {"file": the GLB under input/3d_assets/generated/ (relative to input/), "report": Bob's checks per part}.
    The page previews it; a saved build then moves into the library with asset_library.save_codemodel."""
    if human or spec:
        from . import human_build
        lines = (bob_lines(human_build.sheet(input_dir, human)) if human else []) + program_tools.bob_lines(spec)
        own = lambda text: re.sub(r"line (\d+)", lambda m: f"line {max(int(m[1]) - len(lines), 1)}", text)  # noqa: E731  as the agent counts them
        try:
            glb, report = run_script("\n".join(lines) + "\n" + code)
        except RuntimeError as e:
            raise RuntimeError(own(str(e))) from None
        report = json.loads(own(json.dumps(report)))
    else:
        glb, report = run_script(code)
    d = os.path.join(input_dir, "3d_assets", "generated")
    os.makedirs(d, exist_ok=True)
    fn = os.path.join(d, f"{lib._slug(name)}_{hashlib.sha1(glb).hexdigest()[:10]}.glb")
    with open(fn, "wb") as f:
        f.write(glb)
    return {"file": lib._rel(input_dir, fn), "report": report}
