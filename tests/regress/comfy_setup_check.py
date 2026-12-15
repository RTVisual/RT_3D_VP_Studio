#!/usr/bin/env python3
"""`rtvp.py setup` (rt_vp/comfy_setup.py): the plugin folder outside ComfyUI (other folder / drive). A copy of the plugin
in <tmp>/H/123sh/RT_3D_VP_Studio and a fake ComfyUI in <tmp>/D/ComfUI: setup with a Python that has no deps links the
plugin into custom_nodes, records ComfyUI + its Python and writes the launcher; a dep-less Python hands over to the
recorded one; the studio finds ComfyUI (data folder, start button) even with a project folder open; path checks do not
raise across Windows drives; the agent installer picks the recorded Python. Run with the ComfyUI venv Python:

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/comfy_setup_check.py
"""
import json
import ntpath
import os
import shutil
import subprocess
import sys
import tempfile
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
BARE = shutil.which("python3", path="/usr/bin:/bin") or "python3"  # no aiohttp / numpy (checked below)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def run(py, *args, env=None, cwd=None):
    p = subprocess.run([py, *args], capture_output=True, text=True, timeout=120, env=env, cwd=cwd)
    return p.returncode, p.stdout + p.stderr


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_setup_")
    try:
        plug = os.path.join(tmp, "H", "123sh", "RT_3D_VP_Studio")
        files = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=PLUGIN, capture_output=True,
                               text=True, check=True).stdout.split("\n")
        for rel in files:
            if rel and not rel.startswith("tests/") and os.path.isfile(os.path.join(PLUGIN, rel)):
                os.makedirs(os.path.dirname(os.path.join(plug, rel)), exist_ok=True)
                shutil.copy2(os.path.join(PLUGIN, rel), os.path.join(plug, rel))
        comfy = os.path.join(tmp, "D", "ComfUI")
        for d in ("comfy", "custom_nodes", "input", "output", "user", "venv/bin"):
            os.makedirs(os.path.join(comfy, d), exist_ok=True)
        for f in ("main.py", "folder_paths.py"):
            open(os.path.join(comfy, f), "w").close()
        vpy = os.path.join(comfy, "venv", "bin", "python")
        with open(vpy, "w") as f:
            f.write(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
        os.chmod(vpy, 0o755)
        env = {**os.environ, "HOME": tmp}
        for k in ("RTVP_COMFY_ROOT", "RTVP_PYTHON", "RT_VP_DATA_DIR"):
            env.pop(k, None)
        rtvp = os.path.join(plug, "rtvp.py")

        bare_ok = run(BARE, "-c", "import aiohttp")[0] != 0
        check("test Python has no deps", bare_ok, BARE)

        rc, out = run(BARE, rtvp, "setup", comfy, env=env)
        cfg = json.load(open(os.path.join(plug, "rtvp_config.json"), encoding="utf-8")) if rc == 0 else {}
        link = os.path.join(comfy, "custom_nodes", "RT_3D_VP_Studio")
        check("setup runs with a dep-less Python", rc == 0, out.strip().splitlines()[-1] if out.strip() else "")
        check("config: ComfyUI folder + its venv Python", cfg == {"comfyui": comfy, "python": vpy}, str(cfg))
        check("plugin linked into custom_nodes/RT_3D_VP_Studio",
              os.path.islink(link) and os.path.realpath(link) == os.path.realpath(plug))
        sh = os.path.join(plug, "rtvp.sh")
        check("launcher rtvp.sh written, executable", os.access(sh, os.X_OK) and vpy in open(sh).read())
        rc, out = run(BARE, rtvp, "setup", comfy, env=env)
        check("setup again is harmless", rc == 0 and "已在 ComfyUI 里" in out)

        # portable layout: the folder given holds ComfyUI/ and python_embeded/ (Windows); find_root goes one level in
        port = os.path.join(tmp, "P")
        os.makedirs(port)
        os.rename(comfy, os.path.join(port, "ComfyUI"))
        rc, out = run(BARE, rtvp, "setup", "--no-link", port, env=env)
        cfg2 = json.load(open(os.path.join(plug, "rtvp_config.json"), encoding="utf-8"))
        check("portable folder -> its ComfyUI sub folder", rc == 0 and cfg2["comfyui"] == os.path.join(port, "ComfyUI"), str(cfg2))
        os.rename(os.path.join(port, "ComfyUI"), comfy)

        # a real folder where the link would go is never replaced
        os.unlink(link)
        os.makedirs(os.path.join(link, "keep"))
        rc, out = run(BARE, rtvp, "setup", comfy, env=env)
        check("existing real folder left untouched (exit 1)", rc == 1 and os.path.isdir(os.path.join(link, "keep")), out.strip().splitlines()[-2:][0])
        shutil.rmtree(link)
        rc, _ = run(BARE, rtvp, "setup", comfy, env=env)
        rc2, out = run(BARE, rtvp, "setup", "--python", os.path.join(tmp, "nope"), comfy, env=env)
        check("missing --python refused", rc == 0 and rc2 == 2)
        run(BARE, rtvp, "setup", comfy, env=env)

        # a dep-less Python hands over to the recorded one: `comfy status` runs and sees the fake ComfyUI
        rc, out = run(BARE, rtvp, "comfy", "status", env=env, cwd=tmp)
        last = out.strip().splitlines()[-1] if out.strip() else ""
        try:
            st = json.loads(last)
        except ValueError:
            st = {}
        check("dep-less Python -> recorded Python (rtvp comfy status)", rc == 0 and st.get("can_launch") is True, last)
        rc, out = run(BARE, rtvp, "comfy", "status", env={**env, "RTVP_REEXEC": "1"}, cwd=tmp)
        check("no deps and no hand-over -> clear message, no traceback", rc != 0 and "rtvp.py setup" in out and "Traceback" not in out)

        # in the plugin copy, with the deps: data folder and the ComfyUI start button, also with a project folder open
        probe = (
            "import importlib.util,os,sys,json\n"
            f"P={plug!r}\n"
            "spec=importlib.util.spec_from_file_location('rt3dvp',os.path.join(P,'__init__.py'),submodule_search_locations=[P])\n"
            "m=importlib.util.module_from_spec(spec);sys.modules['rt3dvp']=m;spec.loader.exec_module(m)\n"
            "from rt3dvp.rt_vp import standalone as sa, project_dir as pd, comfy_launcher as cl\n"
            "h=sa.StandaloneHost();a=h.data_root\n"
            f"h.set_project_dir(pd.create({tmp!r},'proj'))\n"
            "print(json.dumps([a,h.data_root,h.comfy_dir,cl.status(h.comfy_dir).get('can_launch')]))\n")
        rc, out = run(sys.executable, "-c", probe, env={**env, "RT_VP_STANDALONE": "1"}, cwd=tmp)
        try:
            a, d, c, can = json.loads(out.strip().splitlines()[-1])
        except Exception:
            a = d = c = can = None
        check("studio data folder = recorded ComfyUI", a == comfy, str(a))
        check("project folder open: data -> project, ComfyUI button still works",
              d == os.path.join(tmp, "proj") and c == comfy and can is True, f"{d} {c} {can}")

        # agent installer: the recorded Python
        rc, out = run(BARE, "-c", "import importlib.util as u,sys;"
                      f"s=u.spec_from_file_location('h',{os.path.join(plug, 'tools', 'setup_agent_hosts.py')!r});"
                      "m=u.module_from_spec(s);s.loader.exec_module(m);print(m.pick_python())", env=env)
        check("agent installer picks the recorded Python", out.strip().splitlines()[-1:] == [vpy], out.strip()[-200:])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    # cross-drive path checks (Windows): commonpath raises there; the checks must answer False instead
    sys.path.insert(0, os.path.dirname(PLUGIN))
    os.environ["RT_VP_STANDALONE"] = "1"  # no ComfyUI server module here
    from RT_3D_VP_Studio.rt_vp.platform_util import path_in
    from RT_3D_VP_Studio.rt_vp import server_core
    with mock.patch("os.path.commonpath", ntpath.commonpath), mock.patch("os.path.abspath", ntpath.abspath):
        try:
            ok = (path_in(r"H:\123sh\x.glb", r"D:\ComfUI\input") is False
                  and path_in(r"D:\ComfUI\input\x.glb", r"D:\ComfUI\input") is True
                  and server_core.path_under(r"H:\p\x.glb", [r"D:\ComfUI\input", r"H:\p"]) is True)
        except ValueError as e:
            ok = f"raised {e}"
    check("path checks across Windows drives: no ValueError", ok is True, str(ok))

    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
