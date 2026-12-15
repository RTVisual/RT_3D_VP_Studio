"""Runs one sand3d program and exports it as GLB (0.8.8 build_model backend "sand3d").

Executed by sand3d_build.py with the sand3d Python (its own venv: Blender's bpy has no wheel for every Python), as
`python -I sand3d_runner.py <program.py> <out.glb>`. Standalone on purpose: it must not import the plugin.
The program defines build() returning the root part / assembly (or sets `result`); `s3d` is pre-imported.
"""
import runpy
import sys

import sand3d as s3d


def main(program, out):
    ns = runpy.run_path(program, init_globals={"s3d": s3d, "sand3d": s3d})
    root = ns["build"]() if callable(ns.get("build")) else ns.get("result")
    if root is None:
        raise SystemExit("the program must define build() returning the root part / assembly (or set `result`)")
    s3d.export(root, out)  # GLB in metres, Y up


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
