"""0.9.2 flipbook effects: the flipbook scene module, add_flipbook and the TsubuNova render backend.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/flipbook_check.py

TsubuNova itself is not needed: a stand-in install (a folder with lib/flipbook.mjs, web/project.mjs and lib/version.mjs
that answers in the shape TsubuNova 5.0.0 does: Atlas.png + Atlas.json + Project.tsubunova.json) is run by the real
Node.js through rt_vp/tsubunova_flipbook.mjs. Its sheet is 2 x 2 cells, red / green / blue / white.
  1. catalogue: tsubunova is a source below 3d_assets/scenes/flipbook/, pinned to the release's Parts zip; its
     projects are kind "module" and found by search
  2. options are checked before anything runs
  3. render: the files land below 3d_assets/scenes/flipbook/<name>_<hash>/, the options reach TsubuNova, a second call
     is served from the folder, a failing project leaves no folder, a missing install says where to get it, a project
     outside input/ is refused
  4. in the studio (headless Chrome via cdp_smoke.py; writes _rtvp_flipbook_check/ and rtvpfbcheck_*/ below
     <input>/3d_assets/scenes/flipbook/, removed afterwards): add_flipbook with `project` renders from the camera's
     direction, the card has the effect's size and height, the cell follows the stage frame and is the right way up
     (pixel read back), a one-shot hides after its last cell; a plain sheet PNG plays with columns / rows / fps
"""
import base64
import glob
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
COMFY = os.path.abspath(os.path.join(PLUGIN, "..", ".."))
HOME = os.path.join(COMFY, "input", "3d_assets", "scenes", "flipbook")
sys.path.insert(0, PLUGIN)
RESULTS = []

from rt_vp import asset_library as al  # noqa: E402
from rt_vp import tsubunova_render as tn  # noqa: E402

COLOURS = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 255)]  # cell 0..3, row by row from the top left


def sheet_png():
    """64 x 64 RGBA, four 32 px tiles filled with COLOURS"""
    rows = b"".join(b"\x00" + b"".join(bytes(COLOURS[(y // 32) * 2 + x // 32]) + b"\xff" for x in range(64)) for y in range(64))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64, 64, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


# lib/flipbook.mjs of the stand-in: flipbookFiles(project, options) -> {data: Map(file -> bytes), manifest}
STUB = r"""
const allowed=['frames','tile','yaw','pitch','zoom','ortho','start','end','scale','samples','shutter','trim'];
export async function flipbookFiles(p, options={}) {
  if (Object.keys(options).some(k => !allowed.includes(k))) throw Error('Unknown render option');
  if (p.name === 'bad') throw Error('This project cannot be rendered');
  const {yaw=26.36, pitch=15.47, zoom=1, ortho=false} = options, tile = 32, padding = 2, size = 64, end = p.duration;
  const cells = [0, 1, 2, 3].map(index => { const x = (index % 2) * tile + padding, y = Math.floor(index / 2) * tile + padding, w = tile - 2 * padding;
    return {index, time: index * end / 4, x, y, width: w, height: w, uv: [x / size, y / size, (x + w) / size, (y + w) / size]}; });
  const manifest = {version: 1, name: p.name, image: 'Atlas.png', width: size, height: size, columns: 2, rows: 2, tile, frames: 4, start: 0, end,
    secondsPerFrame: end / 4, fps: 4 / end, loop: !!p.loop, alpha: 'straight', origin: 'top-left', order: 'row-major', padding,
    camera: {yaw, pitch, zoom, ortho}, cells};
  const data = new Map([['Atlas.png', Buffer.from('@PNG@', 'base64')], ['Atlas.json', Buffer.from(JSON.stringify(manifest))],
    ['Project.tsubunova.json', Buffer.from(JSON.stringify(p))], ['README.txt', Buffer.from('stand-in')]]);
  return {data, manifest};
}
"""
PROJECT = {"version": 1, "name": "Check", "duration": 2, "span": 200, "focus": 50, "loop": False, "seed": 1, "layers": []}


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def stand_in(tmp):
    root = os.path.join(tmp, "TsubuNova")
    for d in ("lib", "web"):
        os.makedirs(os.path.join(root, d))
    files = {"lib/flipbook.mjs": STUB.replace("@PNG@", base64.b64encode(sheet_png()).decode()),
             "lib/version.mjs": "export const version='5.0.0';\n",
             "web/project.mjs": "export const parseProject = (text) => JSON.parse(text);\n"}
    for rel, body in files.items():
        with open(os.path.join(root, rel), "w", encoding="utf-8") as f:
            f.write(body)
    return root


def catalogue(tmp):
    gc = al._github_catalog()
    src = gc["sources"].get("tsubunova", {})
    items = [x for x in gc["items"] if x["id"].startswith("tsubunova:")]
    arc = src.get("archive") or {}
    check("catalogue: tsubunova lives below 3d_assets/scenes/flipbook/, its projects come from the pinned Parts zip",
          src.get("dest") == "scenes/flipbook/tsubunova" and len(arc.get("sha256", "")) == 64 and arc.get("url", "").endswith("TsubuNova-Parts.zip")
          and len(items) > 100 and all(x["kind"] == "module" and x["license"] == "MIT" and not x.get("raw")
                                       and x["files"][0].endswith(".tsubunova.json") for x in items),
          f"{len(items)} items, {src.get('tag')}")
    hits = [r["id"] for r in al.search(tmp, "tsubunova moon garden", kind="module", online=False)["results"][:5]]
    check("catalogue: a project is found by search", "tsubunova:moon-garden" in hits, str(hits))


def options():
    bad = []
    for o in ({"frames": 20}, {"tile": 100}, {"yaw": 400}, {"pitch": "10"}, {"colour": 1}, {"zoom": 0}):
        try:
            tn.options(o)
            bad.append(o)
        except ValueError:
            pass
    good = tn.options({"frames": 16, "tile": 128, "yaw": -45, "pitch": 25.2, "ortho": 1, "samples": None})
    check("options: unknown names and values out of range are refused, good ones pass",
          not bad and good == {"frames": 16, "tile": 128, "yaw": -45, "pitch": 25.2, "ortho": True}, f"accepted wrongly: {bad}; {good}")


def render(tmp, root):
    inp = os.path.join(tmp, "input")
    home = os.path.join(inp, "3d_assets", "scenes", "flipbook")
    os.makedirs(os.path.join(home, "tsubunova", "recipes"))
    proj = os.path.join(home, "tsubunova", "recipes", "check.tsubunova.json")
    with open(proj, "w", encoding="utf-8") as f:
        json.dump(PROJECT, f)
    os.environ["RTVP_TSUBUNOVA"] = root
    r = tn.render(inp, al._rel(inp, proj), "My Burst", {"frames": 16, "yaw": -45, "pitch": 25})
    out = os.path.join(home, os.path.dirname(r["file"]))
    check("render: Atlas.png / Atlas.json / Project.tsubunova.json land below scenes/flipbook/<name>_<hash>/, options reach TsubuNova",
          r["file"].startswith("my_burst_") and r["file"].endswith("/Atlas.json") and not r["cached"] and r.get("version") == "5.0.0"
          and all(os.path.isfile(os.path.join(out, n)) for n in ("Atlas.png", "Atlas.json", "Project.tsubunova.json"))
          and r["manifest"]["camera"]["yaw"] == -45 and "cells" not in r["manifest"], json.dumps(r)[:300])
    again = tn.render(inp, al._rel(inp, proj), "My Burst", {"frames": 16, "yaw": -45, "pitch": 25})
    other = tn.render(inp, al._rel(inp, proj), "My Burst", {"frames": 16, "yaw": 10, "pitch": 25})
    check("render: the same project and options are served from the folder, other options render anew",
          again["cached"] and again["file"] == r["file"] and other["file"] != r["file"] and not other["cached"], f"{again['file']} {other['file']}")
    with open(proj, "w", encoding="utf-8") as f:
        json.dump({**PROJECT, "name": "bad"}, f)
    before = sorted(os.listdir(home))
    try:
        tn.render(inp, al._rel(inp, proj), "Bad")
        msg = ""
    except RuntimeError as e:
        msg = str(e)
    check("render: TsubuNova's own message comes back, no half-made folder is left",
          "cannot be rendered" in msg and sorted(os.listdir(home)) == before, msg)
    try:
        tn.render(inp, os.path.join(tmp, "elsewhere.tsubunova.json"))
        msg = ""
    except ValueError as e:
        msg = str(e)
    check("render: a project outside input/ is refused", "not found below input/" in msg, msg)
    os.environ["RTVP_TSUBUNOVA"] = os.path.join(tmp, "nothing-here")
    try:
        tn.render(inp, al._rel(inp, proj), "Missing")
        msg = ""
    except RuntimeError as e:
        msg = str(e)
    check("render: without TsubuNova the error says where to get it and what works without it",
          "releases/latest" in msg and "RTVP_TSUBUNOVA" in msg and "Atlas.json" in msg and not tn.available()[0], msg[:200])
    os.environ["RTVP_TSUBUNOVA"] = root


JS = r"""(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const run = async (ops) => (await app.executeAgentLiveCommand({ ops })).applied_ops;
  const sm = app.sceneManager, st = (id) => app.sceneModules.entries.get(id)?.ctx?.state;
  await run([{ action: 'upsert_camera', name: 'CamT', pos: [3, 2.5, 3], look_at: [0, 0.5, 0] }]);
  const made = (await run([{ action: 'add_flipbook', id: 'fb', name: 'RtvpFbCheck', project: '_rtvp_flipbook_check/proj.tsubunova.json',
                             camera: 'CamT', aim_height: 0.5, options: { frames: 16 } }])).find(o => o.action === 'add_flipbook');
  await app.sceneModules.ready(); await sleep(300);
  const s = st('fb');
  if (!s) return JSON.stringify({ made, error: app.sceneModules.entries.get('fb')?.error || 'module not loaded' });
  const card = s.group.children[0], fps = app.engine?.fps || 24;
  const at = (seconds) => { app.sceneModules.setFrame(Math.round(seconds * fps)); return { frame: s.frame, visible: s.group.visible }; };
  const pixel = () => {
    const cam = app.wgShotCamera(app.wgCameraRec('CamT')), r = sm.renderer, rt = new THREE.WebGLRenderTarget(64, 36), px = new Uint8Array(4);
    // the module alone (no editor helpers in front); the editor's renderer does not clear by itself
    r.setRenderTarget(rt); r.clear(); r.render(app.sceneModules.entries.get('fb').root, cam); r.readRenderTargetPixels(rt, 32, 18, 1, 1, px); r.setRenderTarget(null); rt.dispose();
    return [...px];
  };
  const out = { made, size: [card.scale.x, card.scale.y], y: card.position.y, cells: s.cells.length, steps: [] };
  for (const t of [0, 0.6, 1.25, 1.9, 2.6]) out.steps.push({ t, ...at(t), px: pixel() });
  await run([{ action: 'update_scene_module', id: 'fb', params: { hide_after: false } }]);
  await app.sceneModules.ready(); await sleep(200);
  out.kept = { ...(() => { app.sceneModules.setFrame(Math.round(2.6 * fps)); const k = st('fb'); return { frame: k.frame, visible: k.group.visible }; })() };
  await run([{ action: 'delete_object', id: 'fb' }]);
  const plain = (await run([{ action: 'add_flipbook', id: 'sheet', file: '_rtvp_flipbook_check/sheet.png', columns: 2, rows: 2, fps: 2, loop: true, pos: [0, 0, 0] }])).find(o => o.action === 'add_flipbook');
  await app.sceneModules.ready(); await sleep(300);
  const p = st('sheet');
  out.plain = p ? { skipped: plain.skipped, cells: p.cells.length, size: p.group.children[0].scale.y,
                    frames: [0, 0.6, 2.1].map(t => { app.sceneModules.setFrame(Math.round(t * fps)); return p.frame; }) }
                : { error: app.sceneModules.entries.get('sheet')?.error || plain };
  return JSON.stringify(out);
})()"""


def studio(root):
    mine = os.path.join(HOME, "_rtvp_flipbook_check")
    os.makedirs(mine, exist_ok=True)
    with open(os.path.join(mine, "proj.tsubunova.json"), "w", encoding="utf-8") as f:
        json.dump(PROJECT, f)
    with open(os.path.join(mine, "sheet.png"), "wb") as f:
        f.write(sheet_png())
    os.environ["RTVP_TSUBUNOVA"] = root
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
        shutil.rmtree(mine, ignore_errors=True)
        for d in glob.glob(os.path.join(HOME, "rtvpfbcheck_*")):
            shutil.rmtree(d, ignore_errors=True)
        if not os.listdir(HOME):
            os.rmdir(HOME)  # this run made it
    made, steps = o.get("made") or {}, o.get("steps") or []
    view = made.get("view") or {}
    d = [3, 2.0, 3]  # camera - (pos + aim_height)
    yaw, pitch = math.degrees(math.atan2(-d[0], d[2])), math.degrees(math.asin(d[1] / math.sqrt(sum(x * x for x in d))))
    check("studio: add_flipbook renders the project from the camera's direction",
          not made.get("skipped") and made.get("rendered") and abs(view.get("yaw", 999) - yaw) < 0.02 and abs(view.get("pitch", 999) - pitch) < 0.02,
          json.dumps({k: made.get(k) for k in ("skipped", "reason", "file", "view", "rendered")}) + f" want yaw {yaw:.2f} pitch {pitch:.2f}" + str(o.get("error") or ""))
    check("studio: the card has the effect's size (span) and stands at its height (focus)",
          o.get("cells") == 4 and all(abs(v - 2) < 1e-6 for v in o.get("size") or [0]) and abs((o.get("y") or 0) - 0.5) < 1e-6,
          json.dumps({k: o.get(k) for k in ("size", "y", "cells")}))
    near = lambda px, c: px and all(abs(a - b) < 60 for a, b in zip(px[:3], c))
    want = [(0, True, COLOURS[0]), (1, True, COLOURS[1]), (2, True, COLOURS[2]), (3, True, COLOURS[3])]
    check("studio: the cell follows the stage time and the sheet is the right way up (pixel at the card's centre)",
          len(steps) == 5 and all(s["frame"] == f and s["visible"] is v and near(s["px"], c) for s, (f, v, c) in zip(steps, want))
          and not any(near(steps[4]["px"], c) for c in COLOURS),
          json.dumps(steps))
    check("studio: a one-shot hides after its last cell; with hide_after false it stays on it",
          len(steps) == 5 and steps[4]["visible"] is False and o.get("kept") == {"frame": 3, "visible": True},
          json.dumps({"after": steps[4] if len(steps) == 5 else None, "kept": o.get("kept")}))
    pl = o.get("plain") or {}
    check("studio: a plain sheet PNG plays with columns / rows / fps, 1 m high, looping",
          pl.get("cells") == 4 and pl.get("size") == 1 and pl.get("frames") == [0, 1, 0] and not pl.get("skipped"), json.dumps(pl))


def main():
    with tempfile.TemporaryDirectory() as tmp:
        catalogue(tmp)
        options()
        if not shutil.which("node"):
            print("[SKIP] no node on PATH: render and studio checks not run")
        else:
            root = stand_in(tmp)
            render(tmp, root)
            studio(root)
    fails = RESULTS.count(False)
    print("ALL PASS" if not fails else f"{fails} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not fails else 1)


if __name__ == "__main__":
    main()
