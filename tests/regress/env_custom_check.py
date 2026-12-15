"""0.8.8 imported environment = the "custom" environment; presets can be tried and the custom one restored.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/env_custom_check.py

  1. three.js import (offline): an equirect PNG used as background + environment -> image background, lighting =
     environmentIntensity, background_intensity = backgroundIntensity; a float DataTexture environment (HDRLoader,
     flipY) -> light_image .hdr with the top row first; a cube map is reported, not imported
  2. editor (headless Chrome via cdp_smoke.py): a custom environment survives a preset (op and dropdown),
     set_environment {preset: "custom"} and the dropdown's custom entry restore it, it is saved as environment_custom
     and comes back when the scene is loaded
"""
import base64
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def png(w, h):
    raw = b"".join(b"\0" + bytes([200, 120, 40] * w) for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def scene(obj_extra, textures, images):
    mesh = {"uuid": "m1", "type": "Mesh", "name": "Box", "geometry": "g1", "material": "mt1", "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]}
    return {"metadata": {"version": 4.6, "type": "Object"},
            "geometries": [{"uuid": "g1", "type": "BoxGeometry", "width": 1, "height": 1, "depth": 1}],
            "materials": [{"uuid": "mt1", "type": "MeshStandardMaterial"}], "textures": textures, "images": images,
            "object": {"uuid": "s1", "type": "Scene", "children": [mesh], **obj_extra}}


def offline(tmp):
    from rt_vp import threejs_import as ti
    env_op = lambda r: next((o for o in r["ops"] if o["action"] == "set_environment"), {})
    url = "data:image/png;base64," + base64.b64encode(png(4, 2)).decode()
    r = ti.convert(scene({"background": "t1", "environment": "t1", "backgroundIntensity": 1.5, "environmentIntensity": 0.7},
                         [{"uuid": "t1", "image": "i1", "mapping": 303}], [{"uuid": "i1", "url": url}]), tmp, name="pano")
    e = env_op(r)
    ok = (e.get("background") == "image" and e.get("lighting") == 0.7 and e.get("background_intensity") == 1.5
          and "light_image" not in e and os.path.isfile(os.path.join(tmp, e.get("image", "-"))))
    check("import: equirect PNG -> image background + environment light", ok, json.dumps(e))

    # 2 x 2 RGBA float, HDRLoader order (top row first, flipY true): top row red 4.0, bottom row blue 0.5
    data = [4.0, 0, 0, 1, 4.0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0, 0.5, 1]
    r = ti.convert(scene({"background": 0x101010, "environment": "t2", "environmentIntensity": 2},
                         [{"uuid": "t2", "image": "i2", "mapping": 303, "flipY": True}],
                         [{"uuid": "i2", "url": {"data": data, "width": 2, "height": 2, "type": "Float32Array"}}]), tmp, name="hdr")
    e = env_op(r)
    b = open(os.path.join(tmp, e.get("light_image", "-")), "rb").read() if e.get("light_image") else b""
    px = b[b.index(b"+X 2\n") + 5:] if b else b""
    first = px[0] * 2.0 ** (px[3] - 136) if len(px) >= 16 else None  # RGBE: v = m * 2^(e - 128 - 8)
    last_b = px[14] * 2.0 ** (px[15] - 136) if len(px) >= 16 else None
    check("import: float environment -> light_image .hdr, top row first",
          e.get("background") == "color" and e.get("lighting") == 2 and e.get("light_image", "").endswith(".hdr")
          and first is not None and math.isclose(first, 4.0, rel_tol=0.02) and math.isclose(last_b, 0.5, rel_tol=0.02),
          f"{e} first={first} last_b={last_b}")

    r = ti.convert(scene({"background": "t3"}, [{"uuid": "t3", "image": "i3", "mapping": 301}],
                         [{"uuid": "i3", "url": [url] * 6}]), tmp, name="cube")
    check("import: cube-map background reported, not imported",
          not env_op(r).get("image") and any("立方体" in w for w in r["warnings"]), json.dumps(r["warnings"], ensure_ascii=False))


JS = r"""(async () => {
  const run = (op) => app.executeAgentLiveCommand({ ops: [op] });
  const sel = w.document.getElementById('env-preset'), opt = sel.querySelector('option[value="custom"]');
  const out = {};
  await run({ action: 'set_environment', preset: 'studio' });
  out.optDisabledBefore = opt.disabled;
  await run({ action: 'set_environment', background: 'color', color: '#123456', fog: { mode: 'none' } });
  out.selCustom = sel.value;
  await run({ action: 'set_environment', preset: 'dusk' });
  out.afterPreset = app._environment.background + '/' + app._environment.sky.preset + '/' + sel.value;
  out.optEnabled = !opt.disabled;
  const saved = JSON.parse(app.exportSceneJSON());
  out.savedCustom = saved.environment_custom && saved.environment_custom.color;
  await run({ action: 'set_environment', preset: 'custom' });
  out.restoredOp = app._environment.background + '/' + app._environment.color;
  sel.value = 'day'; sel.onchange(); await new Promise(r => setTimeout(r, 300));
  sel.value = 'custom'; sel.onchange(); await new Promise(r => setTimeout(r, 300));
  out.restoredUi = app._environment.background + '/' + app._environment.color;
  await run({ action: 'set_environment', preset: 'night' });
  app._envCustom = null;
  app.loadSceneData(saved);
  await new Promise(r => setTimeout(r, 1500));
  out.reloaded = (app._environment.sky || {}).preset + '/' + (app._envCustom && app._envCustom.color);
  return JSON.stringify(out);
})()"""


def browser(tmp):
    rep = os.path.join(tmp, "smoke.json")
    p = subprocess.run([sys.executable, os.path.join(HERE, "cdp_smoke.py"), "--eval", JS, "--out", rep, "--seconds", "90"],
                       capture_output=True, text=True, timeout=400)
    try:
        ev = json.load(open(rep))["evals"][0]
        o = json.loads(ev if isinstance(ev, str) else ev.get("value") if isinstance(ev, dict) else "{}")
    except Exception as e:
        check("editor: custom environment round trip", False, f"no result ({e}): {p.stdout[-400:]} {p.stderr[-400:]}")
        return
    ok = (o.get("optDisabledBefore") is True and o.get("selCustom") == "custom" and o.get("afterPreset") == "sky/dusk/dusk"
          and o.get("optEnabled") and o.get("savedCustom") == "#123456" and o.get("restoredOp") == "color/#123456"
          and o.get("restoredUi") == "color/#123456" and o.get("reloaded") == "dusk/#123456")
    check("editor: custom environment survives presets, restores (op + dropdown), saved and reloaded", ok, json.dumps(o))


def main():
    with tempfile.TemporaryDirectory() as tmp:
        offline(tmp)
        browser(tmp)
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
