"""0.9.2 工作室的“新建”：没有未保存的修改就直接新建，有就问 保存 / 不保存 / 取消；新建出来的是首次启动时的编辑器。

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/new_project_check.py

  1. ProjectStore (no browser): a blank new project is not "unsaved"; one made from a scene is; an edit makes it so
  2. studio page (headless Chrome via cdp_smoke.py), starting in a project whose render profile restarted the editor
     (lighting "standard": ?lighting=standard, no studio fog):
     - unsaved + 新建 -> the dialog; 取消 keeps the project and the editor
     - saved + 新建 -> no dialog; the editor is the page of a first start (no profile in its address, studio fog,
       only the default grid) and the blank project is not "unsaved"
     - 新建 on the blank project -> no dialog
     - edit + 新建 -> the dialog; 不保存 gives the blank project; 保存 writes the file first
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


JS = r"""(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id), F = () => $('frame').contentWindow, dlg = $('unsavedDlg');
  const until = async (fn, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (fn()) return true; return false; };
  const dot = () => $('dirty').style.visibility === 'visible';
  const proj = () => fetch('/rt_3d_vp/standalone/project', { cache: 'no-store' }).then(r => r.json());
  const files = async () => ((await fetch('/rt_3d_vp/standalone/projects', { cache: 'no-store' }).then(r => r.json())).projects || []).map(p => p.name);
  const clickNew = async () => { const old = F().studioApp; $('bNew').click(); const asked = await until(() => dlg.open, 2500); return { old, asked }; };
  const answer = (v) => dlg.querySelector(`button[value="${v}"]`).click();
  const edit = async () => { await F().studioApp.executeAgentLiveCommand({ ops: [{ action: 'upsert_object', id: 'np_cube', type: 'cube', name: 'NpCube', pos: [0, 1, 0] }] }); return until(dot); };
  const blank = async (old) => {  // the editor that replaced `old`, once it has loaded
    await until(() => { const a = F().studioApp; return a && a !== old && a.isReadyForSync; }, 40000);
    await sleep(1500);
    const W = F(), sm = W.studioApp.sceneManager, p = await proj();
    return { search: W.location.search, webgpu: !!sm.renderer.isWebGPURenderer, lighting: W.RT_VP_LIGHTING_PROFILE || 'legacy', fog: !!sm.scene.fog,
      objects: [...sm.sceneObjects.keys()], dirty: p.dirty, path: p.path, name: p.name, dot: dot(), asked: dlg.open };
  };
  const names = ['rtvp_new_check_a', 'rtvp_new_check_b'];
  window.prompt = () => names.shift();
  const out = { start: { search: w.location.search, fog: !!app.sceneManager.scene.fog, dot: dot() } };

  let r = await clickNew();                       // unsaved (the smoke test's cube): ask; 取消 changes nothing
  out.unsaved = { asked: r.asked };
  answer(''); await sleep(800);
  out.cancel = { closed: !dlg.open, sameEditor: F().studioApp === r.old, cube: F().studioApp.sceneManager.sceneObjects.has('smoke_cube'), name: (await proj()).name };

  $('bSave').click();                             // saved: straight to the blank project
  out.saved = { ok: await until(() => !dot()), path: (await proj()).path };
  r = await clickNew();
  out.savedNew = { asked: r.asked, ...(await blank(r.old)) };

  r = await clickNew(); await sleep(1500);        // the blank project itself: nothing to ask
  out.blankNew = { asked: r.asked, objects: [...F().studioApp.sceneManager.sceneObjects.keys()], dirty: (await proj()).dirty };

  out.edited = await edit();                      // edit + 不保存
  r = await clickNew(); out.discardAsked = r.asked; answer('discard');
  out.discard = await blank(r.old);

  await edit();                                   // edit + 保存: the file first, then the blank project
  r = await clickNew(); out.saveAsked = r.asked; answer('save');
  out.save = await blank(r.old);
  out.files = await files();
  return JSON.stringify(out);
})()"""


def store_checks():
    import rtvp
    if "rt3dvp" not in sys.modules:
        rtvp._load_plugin_package()
    from rt3dvp.rt_vp.project import ProjectStore
    with tempfile.TemporaryDirectory() as tmp:
        p = ProjectStore(tmp)
        p.new("untitled")
        check("blank new project is not unsaved", p.snapshot()["dirty"] is False)
        p.update_scene({"objects": [{"id": "a", "type": "cube"}]})
        check("an edit makes it unsaved", p.snapshot()["dirty"] is True)
        p.save()
        check("saved: not unsaved", p.snapshot()["dirty"] is False)
        p.new("from_scene", {"objects": [{"id": "a", "type": "cube"}]})
        check("a new project made from a scene is unsaved", p.snapshot()["dirty"] is True)


def page_checks():
    with tempfile.TemporaryDirectory() as tmp:
        scene = os.path.join(tmp, "std.json")
        with open(scene, "w") as f:
            json.dump({"schema": "rt-scene/1", "objects": [], "render_profile": {"lighting": "standard"}}, f)
        rep = os.path.join(tmp, "smoke.json")
        p = subprocess.run([sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--scene-file", scene, "--eval", JS,
                            "--eval-timeout", "200", "--out", rep, "--seconds", "60"], capture_output=True, text=True, timeout=500)
        try:
            o = json.loads(json.load(open(rep))["evals"][0])
        except Exception as e:
            check("studio page ran", False, f"{e}: {(p.stdout or '')[-300:]} {(p.stderr or '')[-600:]}")
            return
    first = lambda b: ("lighting=" not in b["search"] and "renderer=" not in b["search"] and "three=" not in b["search"]
                       and not b["webgpu"] and b["lighting"] == "legacy" and b["fog"] and b["objects"] == ["grid_default"])
    clean = lambda b: b["dirty"] is False and not b["dot"] and b["path"] is None and b["name"] == "untitled" and not b["asked"]
    check("precondition: the project restarted the editor (lighting=standard, no fog)",
          "lighting=standard" in o["start"]["search"] and not o["start"]["fog"] and o["start"]["dot"], str(o["start"]))
    check("unsaved + 新建: asks", o["unsaved"]["asked"])
    check("取消: project and editor stay", o["cancel"]["closed"] and o["cancel"]["sameEditor"] and o["cancel"]["cube"], str(o["cancel"]))
    check("saved + 新建: no question", o["saved"]["ok"] and o["saved"]["path"] and not o["savedNew"]["asked"], str(o["saved"]))
    check("new project: the editor of a first start", first(o["savedNew"]), str(o["savedNew"]))
    check("new project: nothing unsaved", clean(o["savedNew"]), str(o["savedNew"]))
    check("新建 on the blank project: no question, still blank",
          not o["blankNew"]["asked"] and o["blankNew"]["objects"] == ["grid_default"] and o["blankNew"]["dirty"] is False, str(o["blankNew"]))
    check("edit + 新建: asks", o["edited"] and o["discardAsked"])
    check("不保存: blank project", first(o["discard"]) and clean(o["discard"]), str(o["discard"]))
    check("保存: file written, then blank project", o["saveAsked"] and "rtvp_new_check_b" in o["files"] and first(o["save"]) and clean(o["save"]),
          f"{o['files']} {o['save']}")


def main():
    store_checks()
    page_checks()
    print(("ALL PASS" if all(RESULTS) else "FAILED") + f" ({sum(RESULTS)}/{len(RESULTS)} checks)")
    sys.exit(0 if all(RESULTS) else 1)


if __name__ == "__main__":
    main()
