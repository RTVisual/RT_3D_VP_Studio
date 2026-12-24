"""RT 3D VP Studio — people for the modelling backends (0.9.3): GNM's data files, the sheet of measurements of a person,
and the build_model backend "human".

GNM (https://github.com/google/GNM, Apache-2.0) is downloaded once, 135 MB at fixed versions, when the first person is
made: library/rtvp/gnm/. A person is a short JSON specification (human_model.py); the same specification gives the same
person every time, so its sheet is kept in gnm/sheets/ and other backends are given `human`: the name of such a model, or
a specification.
    build_model backend "human": `code` is the specification -> the body as a GLB with skeleton and expressions.
"""
import hashlib
import json
import os
import subprocess
import tempfile
import threading

from . import asset_library as lib

HERE = os.path.dirname(os.path.abspath(__file__))
_HF = "https://huggingface.co/google/gnm-v4/resolve/8d61589a34a9d2edbaf29a36bf280421f3aab632/v4_0/"
_GH = "https://raw.githubusercontent.com/google/GNM/69a73d4e70c0daacdb2af9e71cc8e52260868781/"
FILES = {
    "gnm_body.npz": (_HF + "gnm_body.npz", "262c7a3ff1a3b28926b3b251324a58c465eace7a8d1950c9da28f41db3556353"),
    "gnm_head.npz": (_HF + "gnm_head.npz", "89bfb586614cf9baf7afbbe552877d6e96ea9d1877117fb8d01ebca0b0a2fc44"),
    "identity_decoder_model.npz": (_GH + "gnm/shape/data/semantic_sampler/identity_decoder_model.npz",
                                   "8fea40438bcf168a4e921964900576f45b480fad5bb7bd73601aab6f7b2ea309"),
    "expression_decoder_model.npz": (_GH + "gnm/shape/data/semantic_sampler/expression_decoder_model.npz",
                                     "c49f8c409bb179ead7765aaea1606eaf3b7d2220064f8bdfe3db4a1b833eec4a"),
    "head_sparse_68.txt": (_GH + "gnm/shape/data/landmarks/head_sparse_68.txt",
                           "d8b6066a87ca37c48bcf4d0834542db841709b65cb983e873fa1e441a22219d0"),
    "LICENSE": (_GH + "LICENSE", "ba12fffb7f905c67daa3e0d9656e8638d3a0d0eee70862ec17da7db429be19f0")}
VERSION = 1  # of human_model.py's results: raise it when the same specification gives other numbers
_ONE = threading.Lock()


def folders(input_dir):
    """Where the data may be: this project's library, or the one of the ComfyUI this plugin sits in (135 MB once is enough)."""
    own = os.path.join(lib.library_root(input_dir), "gnm")
    comfy = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "input")
    return [own, os.path.join(lib.library_root(comfy), "gnm")]


def data_folder(input_dir):
    """-> the folder with all files, or None"""
    return next((d for d in folders(input_dir) if all(os.path.isfile(os.path.join(d, f)) for f in FILES)), None)


def ensure_data(input_dir):
    with _ONE:
        d = data_folder(input_dir)
        if d:
            return d
        d = folders(input_dir)[0]
        for f, (url, sha) in FILES.items():
            to = os.path.join(d, f)
            if os.path.isfile(to):
                continue
            lib._Http().download(url, to + ".new")
            with open(to + ".new", "rb") as g:
                got = hashlib.sha256(g.read()).hexdigest()
            if got != sha:
                os.remove(to + ".new")
                raise RuntimeError(f"GNM: {f} from {url} is not the expected file (sha256 {got[:12]}..., wanted {sha[:12]}...)")
            os.replace(to + ".new", to)
        lib._log_license(lib.library_root(input_dir), {
            "id": "gnm", "file": lib._rel(input_dir, d), "title": "GNM Head 4.0, GNM Body 4.0 (preview)", "author": "Google LLC", "source": "GNM",
            "source_url": "https://github.com/google/GNM", "license": "Apache-2.0", "license_url": "https://www.apache.org/licenses/LICENSE-2.0",
            "date": __import__("time").strftime("%Y-%m-%d"), "notes": "statistical model of people: base bodies and measurements"})
        return d


def specification(input_dir, human):
    """What an op's `human` means -> specification: a specification itself, or the name / library id of a model made with backend human."""
    if isinstance(human, dict):
        return human
    text = str(human or "").strip()
    if text.startswith("{"):
        return json.loads(text)
    slug = lib._slug(text[5:] if text.startswith("code:") else text)
    file = os.path.join(lib.library_root(input_dir), "codemodels", slug, "source.json")
    if not os.path.isfile(file):
        raise ValueError(f'human: no person named "{text}" in the library; make it first with build_model backend "human", or give a specification')
    with open(file, encoding="utf-8") as f:
        return json.load(f)


def _python(script, *args):
    """A command that runs a script where numpy is: the sand3d environment, or Blender."""
    from . import blender_build, sand3d_build
    if sand3d_build.available():
        return [sand3d_build.default_python(), "-I", "-X", "utf8", script, *args]
    if blender_build.default_binary():
        return blender_build.command(script, *args)
    raise RuntimeError(f"people need the sand3d environment or Blender: {sand3d_build.SETUP} (or RTVP_BLENDER=<path to blender>)")


def sheet(input_dir, human):
    """-> the measurements of a person (human_model.Person.sheet)"""
    spec = specification(input_dir, human)
    data = ensure_data(input_dir)
    text = json.dumps([VERSION, spec], sort_keys=True)
    kept = os.path.join(data, "sheets", hashlib.sha1(text.encode()).hexdigest()[:16] + ".json")
    if not os.path.isfile(kept):
        os.makedirs(os.path.dirname(kept), exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="rtvp_human_") as tmp:
            wanted, out = os.path.join(tmp, "wanted.json"), os.path.join(tmp, "sheet.json")
            with open(wanted, "w", encoding="utf-8") as f:
                json.dump(spec, f)
            r = subprocess.run(_python(os.path.join(HERE, "human_model.py"), data, wanted, out), cwd=tmp, capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=180)
            if not os.path.isfile(out):
                raise RuntimeError("human: " + ((r.stderr or r.stdout).strip().splitlines() or [f"exit {r.returncode}"])[-1])
            with open(out, encoding="utf-8") as f, open(kept + ".part", "w", encoding="utf-8") as g:
                g.write(f.read())
            os.replace(kept + ".part", kept)
    with open(kept, encoding="utf-8") as f:
        return json.load(f)


def summary(s):
    """The sheet as the agent gets it back: the numbers, not the outlines."""
    return {**{k: v for k, v in s.items() if k != "sections"},
            "sections": {k: {q: v for q, v in x.items() if q != "outline"} for k, x in s["sections"].items()}}


def build(input_dir, name, code, human=None, spec=None, op=None):
    from . import blender_build
    return blender_build.patiently(make, input_dir, name, code)


def make(input_dir, name, code):
    from . import blender_build
    spec = specification(input_dir, code)
    s = sheet(input_dir, spec)
    r = blender_build.run(input_dir, name, None, spec)
    return {**r, "report": {**(r.get("report") or {}), "human": summary(s)}}
