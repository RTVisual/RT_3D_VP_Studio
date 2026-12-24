"""0.9.0: this plugin folder can live anywhere (another drive, outside ComfyUI). `python rtvp.py setup [ComfyUI folder]`
records where ComfyUI is and which Python to use in <plugin>/rtvp_config.json, links the plugin into
<ComfyUI>/custom_nodes/RT_3D_VP_Studio (Windows: a directory junction, no admin rights needed) and writes a launcher
(rtvp.cmd / rtvp.sh) next to rtvp.py. Standard library only: runs with a Python that has none of the plugin's deps.

    python rtvp.py setup D:\\ComfyUI          (portable build: its folder or its ComfyUI sub folder)
    D:\\ComfyUI\\python_embeded\\python.exe rtvp.py setup      (no folder: the ComfyUI this Python belongs to)
"""
import json
import os
import sys

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PLUGIN_NAME = "RT_3D_VP_Studio"  # web assets are served at /extensions/RT_3D_VP_Studio: the link must have this name
CONFIG = os.path.join(PLUGIN_DIR, "rtvp_config.json")
IS_WIN = os.name == "nt"


def load():
    try:
        with open(CONFIG, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def find_root(path):
    """A ComfyUI folder (main.py + comfy/) at `path` or its ComfyUI/ sub folder (portable build) -> abs path | None"""
    if not path:
        return None
    path = os.path.abspath(os.path.expanduser(path))
    for d in (path, os.path.join(path, "ComfyUI")):
        if os.path.isfile(os.path.join(d, "main.py")) and os.path.isdir(os.path.join(d, "comfy")):
            return d
    return None


def find_python(root):
    """The Python that runs this ComfyUI: its venv (Windows also a conda-style env with python.exe at its top), or the
    portable build's python_embeded. Shared with the "start ComfyUI" button (platform_util.comfy_launch_scripts)."""
    exes = [("Scripts", "python.exe"), ("python.exe",)] if IS_WIN else [("bin", "python")]
    for c in [os.path.join(root, v, *e) for v in ("venv", ".venv") for e in exes] + [
              os.path.join(os.path.dirname(root), "python_embeded", "python.exe"),
              os.path.join(root, "python_embeded", "python.exe")]:
        if os.path.isfile(c):
            return c
    return None


def comfy_root():
    """Configured ComfyUI folder: env RTVP_COMFY_ROOT, else rtvp_config.json. None when unset or gone."""
    return find_root(os.environ.get("RTVP_COMFY_ROOT")) or find_root(load().get("comfyui"))


def python():
    """The Python for rtvp: env RTVP_PYTHON, else rtvp_config.json, else the venv / python_embeded of the ComfyUI this
    folder sits in (custom_nodes/<plugin>). None when none exists."""
    for c in (os.environ.get("RTVP_PYTHON"), load().get("python")):
        if c and os.path.isfile(c):
            return c
    root = find_root(os.path.dirname(os.path.dirname(PLUGIN_DIR)))
    return root and find_python(root)


def _root_of_running_python():
    """setup without a folder: the ComfyUI whose venv / python_embeded runs this script."""
    d = os.path.dirname(os.path.abspath(sys.executable))
    for _ in range(3):
        d = os.path.dirname(d)
        r = find_root(d)
        if r:
            return r
    return None


def _is_link(p):
    return os.path.islink(p) or (getattr(os.path, "isjunction", None) or (lambda _p: False))(p)


def same_dir(a, b):
    return os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))


def link_plugin(root):
    """<root>/custom_nodes/RT_3D_VP_Studio -> this folder. -> (ok, message). Never replaces a real folder."""
    link = os.path.join(root, "custom_nodes", PLUGIN_NAME)
    if os.path.isdir(link) and same_dir(link, PLUGIN_DIR):
        return True, f"已在 ComfyUI 里：{link}"
    if os.path.lexists(link) and not _is_link(link):
        return False, f"{link} 已存在且不是指向这里的链接，没有改动；请先把它移走或改名，再运行 setup"
    os.makedirs(os.path.dirname(link), exist_ok=True)
    if os.path.lexists(link):  # a link to an older copy of the plugin
        try:
            os.unlink(link)
        except OSError:
            os.rmdir(link)
    try:
        if IS_WIN:
            import _winapi
            _winapi.CreateJunction(PLUGIN_DIR, link)
        else:
            os.symlink(PLUGIN_DIR, link, target_is_directory=True)
    except OSError as e:
        return False, f"无法创建链接 {link}：{e}"
    return True, f"已链接：{link} -> {PLUGIN_DIR}"


def write_launcher(py):
    """rtvp.cmd (Windows, double-click starts the studio) / rtvp.sh: the configured Python + rtvp.py, any arguments."""
    if IS_WIN:
        p = os.path.join(PLUGIN_DIR, "rtvp.cmd")
        body = f'@echo off\r\nif "%~1"=="" (\r\n  "{py}" "%~dp0rtvp.py" studio\r\n) else (\r\n  "{py}" "%~dp0rtvp.py" %*\r\n)\r\n'
    else:
        p = os.path.join(PLUGIN_DIR, "rtvp.sh")
        body = f'#!/bin/sh\nif [ $# -eq 0 ]; then set -- studio; fi\nexec "{py}" "$(dirname "$0")/rtvp.py" "$@"\n'
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write(body)
    if not IS_WIN:
        os.chmod(p, 0o755)
    return p


def setup(argv):
    import argparse
    ap = argparse.ArgumentParser(prog="rtvp setup", description="ComfyUI 在哪里：记下位置和 Python，把插件链接进 custom_nodes")
    ap.add_argument("comfyui", nargs="?", help="ComfyUI 文件夹（便携版填它的文件夹或其中的 ComfyUI）；"
                                               "省略时用运行这个脚本的 Python 所属的 ComfyUI")
    ap.add_argument("--python", help="指定 Python（默认找 ComfyUI 的 venv 或 python_embeded）")
    ap.add_argument("--no-link", action="store_true", help="不把插件链接进 custom_nodes")
    a = ap.parse_args(argv)
    root = find_root(a.comfyui) if a.comfyui else _root_of_running_python()
    if not root:
        print(f"[rtvp] 找不到 ComfyUI（要有 main.py 和 comfy/）：{a.comfyui or '请写上 ComfyUI 文件夹'}")
        return 2
    py = a.python or find_python(root) or sys.executable
    if not os.path.isfile(py):
        print(f"[rtvp] 找不到 Python：{py}")
        return 2
    kept = load()  # "blender" and what else a person wrote there
    with open(CONFIG, "w", encoding="utf-8") as f:
        json.dump({**kept, "comfyui": root, "python": os.path.abspath(py)}, f, ensure_ascii=False, indent=2)
    print(f"[rtvp] ComfyUI：{root}\n[rtvp] Python：{py}\n[rtvp] 已写入 {CONFIG}")
    ok = True
    if not a.no_link:
        ok, msg = link_plugin(root)
        print("[rtvp] " + msg)
    launcher = write_launcher(os.path.abspath(py))
    print(f"[rtvp] 启动器：{launcher}（不带参数打开工作室，带参数同 rtvp.py）")
    print("[rtvp] 下一步：重启 ComfyUI；独立工作室运行 " + (launcher if IS_WIN else f'"{launcher}"')
          + "；检查环境：" + ("rtvp.cmd doctor" if IS_WIN else "./rtvp.sh doctor"))
    return 0 if ok else 1
