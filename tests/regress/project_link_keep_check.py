#!/usr/bin/env python3
"""The studio keeps a saved project's link (meta.rtvp_project = {file, revision, dir}) in its scene, whatever the editor
posts back: the scene sent to ComfyUI must carry it, or the 🏛️3D Stage node has to be linked by hand.

  1. save stamps the link with the project folder
  2. the editor posts a scene without the link (it loaded the scene before the save): the link is still there
  3. ... or an older link without dir: the project's own link wins
  4. the browser editor keeps dir when it re-serializes the link (scene_io.js)

    python3 tests/regress/project_link_keep_check.py
"""
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
from rt_vp.project import ProjectStore  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_linkkeep_")
    try:
        pr = ProjectStore(tmp)
        pr.update_scene({"objects": [{"id": "a"}], "meta": {"fps": 24}})
        pr.save(os.path.join(tmp, "film.rtvp.json"))
        want = {"file": "film.rtvp.json", "revision": 1, "dir": os.path.abspath(tmp)}
        link = lambda: (pr.snapshot()["scene"].get("meta") or {}).get("rtvp_project")
        check("save stamps the link with the folder", link() == want, str(link()))
        pr.update_scene({"objects": [{"id": "a"}, {"id": "b"}], "meta": {"fps": 24}})
        check("an editor post without the link keeps it", link() == want and len(pr.snapshot()["scene"]["objects"]) == 2, str(link()))
        pr.update_scene({"objects": [], "meta": {"rtvp_project": {"file": "film.rtvp.json", "revision": 0}}})
        check("an older link without dir is replaced by the project's", link() == want, str(link()))
        src = open(os.path.join(PLUGIN, "web", "js", "scene_io.js"), encoding="utf-8").read()
        i = src.index("this._projectLink = (sceneDict.meta")
        check("the browser editor keeps dir when it re-serializes the link", "rtvp_project.dir" in src[i:i + 400])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
