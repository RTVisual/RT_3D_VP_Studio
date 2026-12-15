"""0.8.8 parts of models loaded from files with the same base name keep their own ids (headless Chrome via cdp_smoke.py).

Library models are all called model.glb. Part ids were "node_<file base name>_<n>_<name>", so three rocks shared one part
record and deleting or re-placing one rock removed another rock's mesh (the record stayed, the rock vanished from renders).
Part / light ids now use the object's own id.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/model_ids_check.py

  1. three objects from one file + one from another file (both model.glb): every part id is distinct
  2. the same place_asset batch sent again (upserts): every object still has its mesh
  3. delete one object, place another file under its id, set a material on a third: every object still has its mesh
Uses Poly Haven rock_07 / rock_09 (CC0) from the asset library; downloads them once if missing.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = []

JS = r"""(async () => {
  const sm = app.sceneManager, sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const run = async (ops) => { await app.executeAgentLiveCommand({ ops }); await sleep(2000); };
  const ids = ['ma', 'mb', 'mc', 'md'];
  const meshes = () => Object.fromEntries(ids.map(id => {
    const r = sm.sceneObjects.get(id); let n = 0;
    r?.mesh?.traverse?.((c) => { if (c.isMesh) n++; });
    return [id, r ? n : -1];
  }));
  const place = [['ma', 'rock_07', -6], ['mb', 'rock_07', 0], ['mc', 'rock_07', 6], ['md', 'rock_09', 12]]
    .map(([id, m, x]) => ({ action: 'place_asset', id, asset: 'polyhaven:models/' + m, pos: [x, null, -10], size: 2 }));
  const out = {};
  await run(place);
  const parts = [];
  for (const id of ids) for (const c of sm.sceneObjects.get(id)?.childrenIds || []) parts.push(c);
  out.parts = parts; out.partsUnique = new Set(parts).size === parts.length;
  out.first = meshes();
  await run(place);
  out.again = meshes();
  await run([{ action: 'delete_object', id: 'mb' },
             { action: 'place_asset', id: 'mb', asset: 'polyhaven:models/rock_09', pos: [0, null, -10], size: 2 },
             { action: 'set_material', id: 'mc', preset: 'rock' }]);
  out.replaced = meshes();
  return JSON.stringify(out);
})()"""


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        rep = os.path.join(tmp, "smoke.json")
        p = subprocess.run([sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--eval", JS, "--eval-timeout", "400",
                            "--out", rep, "--seconds", "90"], capture_output=True, text=True, timeout=700)
        try:
            ev = json.load(open(rep))["evals"][0]
            o = json.loads(ev if isinstance(ev, str) else ev.get("value") if isinstance(ev, dict) else "{}")
        except Exception as e:
            check("model ids", False, f"no result ({e}): {p.stdout[-400:]} {p.stderr[-400:]}")
            o = None
    if o:
        all1 = lambda d: d and all(v >= 1 for v in d.values())
        check("parts of same-named files get distinct ids", o.get("partsUnique") and all1(o.get("first")), json.dumps([o.get("parts"), o.get("first")]))
        check("re-sent place_asset batch keeps every mesh", all1(o.get("again")), json.dumps(o.get("again")))
        check("delete + re-place + set_material keeps the other objects' meshes", all1(o.get("replaced")), json.dumps(o.get("replaced")))
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
