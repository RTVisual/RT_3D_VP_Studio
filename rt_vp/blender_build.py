"""RT 3D VP Studio — build_model backend "blender" (0.9.3): a Python program for Blender itself, for what the other backends
cannot do: sculpted detail, cloth, hair, skinned and animated characters, procedural materials (they are baked).

    RTVP_BLENDER=<path to blender>, or "blender": "<path>" in rtvp_config.json, or `blender` on PATH; else the Blender module
    inside the sand3d environment
The program text comes from build_model ops: it runs with the user's rights (like any local code the agent writes), in a
temp folder, with a time limit. blender_runner.py says what a program finds and what it leaves behind.
Result: input/3d_assets/generated/<slug>_<hash>.glb; a saved build moves on to library/codemodels/<slug>/model.glb.
"""
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import threading
from concurrent.futures import Future, TimeoutError as Late

from . import asset_library as lib
from .program_tools import for_programs

RUNNER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "blender_runner.py")
TIMEOUT_S = 900
WAIT_S = 25  # one call waits this long (an agent's op has 30 s); the same call again goes on waiting for the same build
_JOBS, _LOCK, _TURN = {}, threading.Lock(), threading.Lock()  # one Blender at a time
SETUP = "RTVP_BLENDER=<path to the blender program>, or \"blender\": \"<path>\" in rtvp_config.json (https://www.blender.org/download/, 4.2 or newer), or set up the sand3d environment"


def default_binary():
    """The Blender program of this computer, or None"""
    from . import comfy_setup
    exe = os.environ.get("RTVP_BLENDER") or comfy_setup.load().get("blender")
    if exe:
        return exe if os.path.isfile(exe) else None
    return shutil.which("blender")


def available():
    from . import sand3d_build
    return bool(default_binary()) or sand3d_build.available()


def command(script, *args):
    from . import sand3d_build
    exe = default_binary()
    if exe:
        return [exe, "-b", "--factory-startup", "--python-exit-code", "1", "-P", script, "--", *args]
    return [sand3d_build.default_python(), "-I", "-X", "utf8", script, "--", *args]


def _why(r):
    """What went wrong, out of everything Blender prints: from the program's traceback on"""
    text = (r.stdout or "") + "\n" + (r.stderr or "")
    at = text.rfind("Traceback (most recent call last)")
    return (text[at:] if at >= 0 else text).strip()[-3000:] or f"exit {r.returncode}"


def run(input_dir, name, code, human=None, spec=None):
    """A program (None: only the person) -> {"file": GLB below input/, "report": ...}"""
    if not available():
        raise RuntimeError(f"no Blender on this computer: {SETUP}")
    from . import human_build
    root, slug = lib.library_root(input_dir), lib._slug(name)
    job = {"parts": os.path.join(root, "codemodels"), "cache": os.path.join(root, "_cache", "blender", slug), "name": name,
           "code": lib.code_folders(input_dir), "spec": for_programs(spec)}
    if human:
        spec = human_build.specification(input_dir, human)
        job.update(person=spec, sheet=human_build.sheet(input_dir, spec), data=human_build.ensure_data(input_dir))
    tmp = tempfile.mkdtemp(prefix="rtvp_blender_")
    try:
        out = os.path.join(tmp, "model.glb")
        if code is not None:
            job["program"] = os.path.join(tmp, "program.py")
            with open(job["program"], "w", encoding="utf-8") as f:
                f.write(code)
        with open(os.path.join(tmp, "job.json"), "w", encoding="utf-8") as f:
            json.dump(job, f)
        try:
            with _TURN:
                r = subprocess.run(command(RUNNER, os.path.join(tmp, "job.json"), out), cwd=tmp, capture_output=True, text=True, encoding="utf-8",
                                   errors="replace", stdin=subprocess.DEVNULL, timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"blender: the program ran longer than {TIMEOUT_S} s")
        if r.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("blender failed:\n" + _why(r))
        with open(out + ".json", encoding="utf-8") as f:
            report = json.load(f)
        with open(out, "rb") as f:
            h = hashlib.sha1(f.read()).hexdigest()[:10]
        d = os.path.join(input_dir, "3d_assets", "generated")
        os.makedirs(d, exist_ok=True)
        fn = os.path.join(d, f"{slug}_{h}.glb")
        shutil.move(out, fn)
        return {"file": lib._rel(input_dir, fn), "report": report}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def patiently(fn, *args):
    """fn(*args) in the background. Not done after WAIT_S: an error that says so, and the same arguments pick the build up again."""
    key = hashlib.sha1(json.dumps([fn.__module__, *args], sort_keys=True, default=str).encode()).hexdigest()
    with _LOCK:
        for k in [k for k, j in _JOBS.items() if j.done() and k != key][:-8]:  # results nobody came back for
            del _JOBS[k]
        job = _JOBS.get(key)
        if job is None:
            job = _JOBS[key] = Future()

            def work():
                try:
                    job.set_result(fn(*args))
                except BaseException as e:  # noqa: BLE001  handed to whoever waits
                    job.set_exception(e)
            threading.Thread(target=work, daemon=True).start()  # daemon: closing the studio does not wait for Blender
    try:
        res = job.result(WAIT_S)
    except Late:
        if not job.done():
            raise RuntimeError("still building: send exactly the same op again to go on waiting (it is not started twice)") from None
        raise
    finally:
        if job.done():
            with _LOCK:
                _JOBS.pop(key, None)
    return res


def build(input_dir, name, code, human=None, spec=None, op=None):
    return patiently(run, input_dir, name, code, human, spec)
