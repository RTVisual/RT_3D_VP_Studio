#!/usr/bin/env python3
"""The studio keeps a saved project's link (meta.rtvp_project = {file, revision, dir}) in its scene, whatever the editor
posts back: the scene sent to ComfyUI must carry it, or the 🏛️3D Stage node has to be linked by hand.

  1. save stamps the link with the project folder
  2. the editor posts a scene without the link (it loaded the scene before the save): the link is still there
  3. ... or an older link without dir: the project's own link wins
  4. the browser editor keeps dir when it re-serializes the link (scene_io.js)
  5. "打开 ComfyUI" (minimal export) of a scene with no camera yet: the 3D Stage alone, carrying the scene and its link
     (it used to fail, and ComfyUI opened without the scene)

    python3 tests/regress/project_link_keep_check.py
"""
import json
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
        from rt_vp import comfy_export as cx
        scene = pr.snapshot()["scene"]
        res = cx.export_to_files(scene, os.path.join(tmp, "out"), name="film", minimal=True, send=False, comfy_url="http://127.0.0.1:9")
        wf = json.load(open(res["file"], encoding="utf-8"))
        node = wf["nodes"][0] if len(wf["nodes"]) == 1 else {}
        sj = [json.loads(v) for v in node.get("widgets_values", []) if isinstance(v, str) and v.startswith("{")]
        check("no camera: the minimal export is the 3D Stage alone, with the project link",
              node.get("type") == "RT3DStage" and sj and sj[0]["meta"].get("rtvp_project") == want, str([res["nodes"], sj and sj[0]["meta"]]))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
