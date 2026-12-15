"""0.8.8 update_scene_module reload re-imports a module's own sub-files too (headless Chrome via cdp_smoke.py).

Reload used to add ?r=<time> to scene.js only; its relative imports (./src/x.js) resolved without it, so the page
kept the old sub-files and an edit to them showed only after a page reload. The load token is now a path segment.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/module_reload_check.py

Writes a two-file module to <input>/3d_assets/scenes/_rtvp_reload_check/ (removed afterwards): scene.js imports
./src/part.js, whose module object is put on the root. After a reload it must be a new object.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
COMFY = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
MOD = os.path.join(COMFY, "input", "3d_assets", "scenes", "_rtvp_reload_check")

JS = r"""(async () => {
  const sm = () => app.sceneModules, sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const run = async (op) => { await app.executeAgentLiveCommand({ ops: [op] }); await sm().ready(); await sleep(300); };
  const part = () => sm().entries.get('rl')?.root?.userData?.part;
  await run({ action: 'add_scene_module', id: 'rl', src: '_rtvp_reload_check/scene.js' });
  const a = part();
  await run({ action: 'update_scene_module', id: 'rl', reload: true });
  const b = part();
  return JSON.stringify({ loaded: !!a, fresh: !!b && a !== b, error: sm().entries.get('rl')?.error || null });
})()"""


def main():
    os.makedirs(os.path.join(MOD, "src"), exist_ok=True)
    with open(os.path.join(MOD, "scene.js"), "w") as f:
        f.write("import * as part from './src/part.js';\n"
                "export default { init(ctx) { ctx.root.userData.part = part; }, update() {} };\n")
    with open(os.path.join(MOD, "src", "part.js"), "w") as f:
        f.write("export const value = 1;\n")
    try:
        with tempfile.TemporaryDirectory() as tmp:
            rep = os.path.join(tmp, "smoke.json")
            p = subprocess.run([sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--eval", JS, "--eval-timeout", "120",
                                "--out", rep, "--seconds", "60"], capture_output=True, text=True, timeout=400)
            try:
                ev = json.load(open(rep))["evals"][0]
                o = json.loads(ev if isinstance(ev, str) else ev.get("value") if isinstance(ev, dict) else "{}")
            except Exception as e:
                o = {"error": f"no result ({e}): {p.stdout[-400:]} {p.stderr[-400:]}"}
    finally:
        shutil.rmtree(MOD, ignore_errors=True)
    ok = o.get("loaded") and o.get("fresh") and not o.get("error")
    print(f"[{'PASS' if ok else 'FAIL'}] reload re-imports the module's sub-files  {json.dumps(o)}")
    print("ALL PASS" if ok else "1 FAIL", "(1 checks)")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
