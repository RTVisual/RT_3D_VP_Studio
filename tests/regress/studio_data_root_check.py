#!/usr/bin/env python3
"""ComfyUI also reads files from the data folder the running studio uses (rt_vp/project_dir.remember_data_root):
with the plugin outside ComfyUI the studio may keep its assets in ~/rtvp_data while ComfyUI has its own input/.

  1. state file: remember_data_root keeps the project folder entry and the other way round; a missing folder is ignored
  2. project_asset_dirs / SceneAssetImporter: a library model under <studio data>/input/3d_assets resolves
  3. link_dir: a project link into <studio data>/user/rtvp_projects is accepted (was: sent to ComfyUI's folder)
  4. /rt_3d_vp/scenes/: a scene module under <studio data>/input/3d_assets/scenes is served by another host
     (a second data folder standing in for ComfyUI), with no path escape
  5. a studio started with --data-dir does not record its folder (tests and one-off runs leave the state alone)

    python3 tests/regress/studio_data_root_check.py
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
from rt_vp import project_dir as pd, server_core as sc  # noqa: E402
from rt_vp.stage import SceneAssetImporter  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def write(path, text=""):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def serve(data, home, port):
    env = dict(os.environ, HOME=home, USERPROFILE=home)
    env.pop("RT_VP_DATA_DIR", None)
    proc = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", "--port", str(port)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/rt_3d_vp/standalone/info", timeout=2)
            return proc
        except Exception:
            time.sleep(0.5)
    return proc


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_dataroot_")
    state = os.path.join(tmp, "home", ".config", "rtvp", "studio.json")
    studio = os.path.join(tmp, "rtvp_data")  # the studio's data folder (not ComfyUI's)
    glb = write(os.path.join(studio, "input", "3d_assets", "library", "rtvp", "polyhaven", "chair.glb"), "glb")
    write(os.path.join(studio, "input", "3d_assets", "scenes", "my_mod", "scene.js"), "// studio module\nexport default {};\n")
    os.makedirs(os.path.join(studio, "user", "rtvp_projects"))
    proj = os.path.join(tmp, "MyFilm")
    write(os.path.join(proj, pd.MARKER), "{}")
    procs = []
    try:
        with mock.patch.object(pd, "STATE_FILE", state):
            # 1. state file
            pd.remember(proj)
            pd.remember_data_root(studio)
            pd.remember(proj)
            st = json.load(open(state, encoding="utf-8"))
            check("state: project folder and data folder kept side by side",
                  st.get("project_dir") == proj and st.get("data_root") == os.path.abspath(studio) and pd.last() == proj, str(st))
            check("state: studio_data_root returns the folder", pd.studio_data_root() == os.path.abspath(studio))

            # 2. assets
            dirs = sc.project_asset_dirs()
            check("project_asset_dirs: project input, studio data input, shared 3d_assets (no duplicates)",
                  dirs == [os.path.join(proj, "input"), os.path.join(os.path.abspath(studio), "input"), pd.SHARED_ASSETS], str(dirs))
            got = SceneAssetImporter.resolve_filepath("3d_assets/library/rtvp/polyhaven/chair.glb")
            check("a library model in the studio's data folder resolves", got and os.path.samefile(got, glb), str(got))

            # 3. project links
            sp = os.path.join(studio, "user", "rtvp_projects")
            check("link_dir accepts the studio's user/rtvp_projects", pd.link_dir(sp, None) == os.path.abspath(sp))
            other = os.path.join(tmp, "elsewhere")
            os.makedirs(other)
            check("link_dir still refuses any other folder", pd.link_dir(other, None) != os.path.abspath(other))

            # 1b. a folder that is gone is ignored
            pd.remember_data_root(os.path.join(tmp, "gone"))
            check("a missing data folder is ignored", pd.studio_data_root() is None and
                  sc.project_asset_dirs() == [os.path.join(proj, "input"), pd.SHARED_ASSETS])

        # 4. scene modules over HTTP: a second data folder stands in for ComfyUI, the state file names the studio's
        home = os.path.join(tmp, "home")
        st = {"data_root": os.path.abspath(studio)}
        write(state, json.dumps(st))
        comfy = os.path.join(tmp, "comfy_data")
        os.makedirs(os.path.join(comfy, "input"))
        port = free_port()
        procs.append(serve(comfy, home, port))
        get = lambda p: urllib.request.urlopen(f"http://127.0.0.1:{port}{p}", timeout=10).read().decode("utf-8", "replace")
        try:
            body = get("/rt_3d_vp/scenes/my_mod/scene.js")
        except Exception as e:
            body = f"{type(e).__name__}: {e}"
        check("scene module in the studio's data folder is served by the other host", body.startswith("// studio module"), body[:60])
        try:
            get("/rt_3d_vp/scenes/../../../user/rtvp_projects")
            escaped = True
        except Exception:
            escaped = False
        check("scenes route: still no path escape", not escaped)

        # 5. --data-dir runs leave the recorded folder alone
        after = json.load(open(state, encoding="utf-8"))
        check("a studio started with --data-dir does not record its data folder", after == st, str(after))
    finally:
        for p in procs:
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
