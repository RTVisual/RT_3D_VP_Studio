#!/usr/bin/env python3
"""RT 3D VP Studio standalone launcher — runs without a ComfyUI process.

    python rtvp.py shots  <scene-or-workflow.json>
    python rtvp.py render <scene-or-workflow.json> [--shot CAM] [--passes shader,depth] [--width 1280]
    python rtvp.py serve  [--port 8199]
    python rtvp.py setup  [ComfyUI folder]   (this folder anywhere: link it into ComfyUI, write rtvp.cmd / rtvp.sh)

Needs Python 3.10+ with aiohttp, numpy, Pillow (the ComfyUI venv has them), Chrome/Chromium, and ffmpeg for MP4s.
"""
import importlib.util
import os
import sys

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_plugin_package(name="rt3dvp"):
    """Import this folder as a package under a fixed name, whatever the folder is called."""
    os.environ["RT_VP_STANDALONE"] = "1"  # __init__.py then skips ComfyUI route registration
    # never shadow stdlib/ComfyUI modules with the plugin's top-level files (nodes.py, mcp_server.py, ...)
    sys.path[:] = [p for p in sys.path if os.path.abspath(p or ".") != PLUGIN_DIR]
    spec = importlib.util.spec_from_file_location(name, os.path.join(PLUGIN_DIR, "__init__.py"),
                                                  submodule_search_locations=[PLUGIN_DIR])
    pkg = importlib.util.module_from_spec(spec)
    sys.modules[name] = pkg
    spec.loader.exec_module(pkg)
    return pkg


def _comfy_setup():
    """rt_vp/comfy_setup.py on its own (standard library only): no package import, no deps needed."""
    spec = importlib.util.spec_from_file_location("rtvp_comfy_setup", os.path.join(PLUGIN_DIR, "rt_vp", "comfy_setup.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _missing_deps():
    return [m for m in ("aiohttp", "numpy", "PIL") if importlib.util.find_spec(m) is None]


def cli(argv=None):
    """`rtvp` console script (pip install) and `python rtvp.py` both land here."""
    args = sys.argv[1:] if argv is None else list(argv)
    if not __package__ and args[:1] == ["setup"]:
        return _comfy_setup().setup(args[1:])
    if not __package__ and _missing_deps():
        # 0.9.0: any Python can start rtvp; without the deps it hands over to the configured one (rtvp setup), once
        py = _comfy_setup().python()
        if py and not os.environ.get("RTVP_REEXEC") \
                and os.path.normcase(os.path.abspath(py)) != os.path.normcase(os.path.abspath(sys.executable)):
            import subprocess
            return subprocess.call([py, os.path.abspath(__file__)] + args, env={**os.environ, "RTVP_REEXEC": "1"})
        sys.exit(f"[rtvp] 这个 Python 缺少 {', '.join(_missing_deps())}：先运行 `python rtvp.py setup <ComfyUI 文件夹>`，"
                 "或用 ComfyUI 的 Python 运行 rtvp.py")
    if __package__:  # installed package: rt3dvp.rtvp
        os.environ["RT_VP_STANDALONE"] = "1"
        from .rt_vp import standalone
    else:
        _load_plugin_package()
        from rt3dvp.rt_vp import standalone
    return standalone.main(argv)


if __name__ == "__main__":
    rc = cli()
    sys.exit(rc if isinstance(rc, int) else 0)  # the standalone commands keep their old exit status (0 unless they exit)
