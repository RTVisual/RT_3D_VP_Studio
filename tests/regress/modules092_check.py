"""0.9.2 animaJS / Eteru VFX scene modules' library sources, build_model backend bob (no browser, no network).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/modules092_check.py

  1. catalogue: animajs / eteru are sources with a `dest` below 3d_assets/scenes/, their items are kind "module" and
     found by search; eteru's runtime comes from a release zip pinned by sha256; the bundled modules exist
  2. fetch from a pinned zip: the wanted members land below input/3d_assets/<dest>/ with `file` relative to input/ and
     the licence logged; a zip whose sha256 differs is refused and nothing is written
  3. bob (a stand-in binary through RTVP_BOB; skipped on Windows): build writes a GLB to generated/ and returns Bob's
     report, a script error comes back with Bob's message, a missing binary says how to install it; a saved build is
     backend "bob" with source.pipe, a kit build of the same name is refused without replace, and a GLB model saved
     before 0.9.2 (no backend in meta.json) still counts as sand3d
The modules themselves (animals moving, effects drawn) were checked in the studio with cdp_smoke; see CHANGELOG.
"""
import hashlib
import json
import os
import pathlib
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []

from rt_vp import asset_library as al  # noqa: E402
from rt_vp import bob_build  # noqa: E402

# `bob eval --json --scene --out model.glb model.pipe` -> a GLB header + a part report, in the shape bob 1.0.1 prints
# them (a script error: exit 1 and {"ok": false, "error": ...} on stdout); "syntax error" in the script fails
STUB = r"""#!/usr/bin/env python3
import json, struct, sys
a = sys.argv[1:]
if "syntax error" in open(a[-1], encoding="utf-8").read():
    print(json.dumps({"ok": False, "error": "line 1 col 5: unexpected token"})); sys.exit(1)
j = json.dumps({"asset": {"version": "2.0"}}).encode(); j += b" " * (-len(j) % 4)
open(a[a.index("--out") + 1], "wb").write(struct.pack("<4sII", b"glTF", 2, 20 + len(j)) + struct.pack("<I4s", len(j), b"JSON") + j)
print(json.dumps({"ok": True, "parts": {"crate": {"faces": 6, "watertight": True, "volume": 1.0}}, "written": ["model.glb"]}))
"""


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def catalogue(tmp):
    gc = al._github_catalog()
    src = gc["sources"]
    items = {x["id"]: x for x in gc["items"]}
    arc = src.get("eteru", {}).get("archive") or {}
    check("catalogue: animajs / eteru sources live below 3d_assets/scenes/, eteru's runtime is pinned to a release zip",
          src.get("animajs", {}).get("dest") == "scenes/wildlife/animajs" and src.get("eteru", {}).get("dest") == "scenes/vfx/eteru"
          and len(arc.get("sha256", "")) == 64 and items["eteru:runtime"]["files"][0] == "dist/effect.mjs"
          and not items["eteru:runtime"].get("raw") and "src/index.js" in items["animajs:runtime"]["files"],
          json.dumps({k: {a: b for a, b in v.items() if a != "archive"} for k, v in src.items() if k in ("animajs", "eteru")}))
    hits = {q: [r["id"] for r in al.search(tmp, q, kind="module", online=False)["results"][:5]] for q in ("red fox", "furnace")}
    check("catalogue: species and effect documents are kind module and found by search",
          "animajs:red-fox" in hits["red fox"] and "eteru:furnace-breath" in hits["furnace"]
          and all(x["kind"] == "module" for i, x in items.items() if i.split(":")[0] in ("animajs", "eteru")), json.dumps(hits))
    check("bundled modules: scenes/wildlife/scene.js and scenes/vfx/scene.js",
          all(os.path.isfile(os.path.join(PLUGIN, "scenes", m, "scene.js")) for m in ("wildlife", "vfx")))


def archive(tmp):
    zp = os.path.join(tmp, "rel.zip")
    with zipfile.ZipFile(zp, "w") as z:
        z.writestr("Rel-1/dist/effect.mjs", "export const x = 1;\n")
        z.writestr("Rel-1/dist/licenses.txt", "notices\n")
        z.writestr("Rel-1/other.bin", "not wanted\n")
    sha = hashlib.sha256(open(zp, "rb").read()).hexdigest()
    gc, real = al._github_catalog(), al._github_catalog
    al._github_catalog = lambda: gc  # the catalogue is read from disk on every call: point the source at the local zip
    try:
        inp = os.path.join(tmp, "in_bad")
        gc["sources"]["eteru"]["archive"] = {"url": pathlib.Path(zp).as_uri(), "sha256": "0" * 64, "prefix": "Rel-1/"}
        try:
            al.fetch(inp, "eteru:runtime")
            err = ""
        except ValueError as e:
            err = str(e)
        check("pinned zip: another sha256 is refused, nothing written",
              "sha256" in err and not os.path.exists(os.path.join(inp, "3d_assets", "scenes", "vfx", "eteru", "dist", "effect.mjs")), err[:120])
        inp = os.path.join(tmp, "in_ok")
        gc["sources"]["eteru"]["archive"]["sha256"] = sha
        it = al.fetch(inp, "eteru:runtime")
        d = os.path.join(inp, "3d_assets", "scenes", "vfx", "eteru")
        lic = open(os.path.join(al.library_root(inp), "LICENSES.csv"), encoding="utf-8").read()
        check("pinned zip: wanted members land below 3d_assets/scenes/vfx/eteru/, `file` relative to input/, licence logged",
              it["file"] == "3d_assets/scenes/vfx/eteru/dist/effect.mjs" and os.path.isfile(os.path.join(d, "dist", "licenses.txt"))
              and not os.path.exists(os.path.join(d, "other.bin")) and "eteru:runtime" in lic and "Apache-2.0" in lic,
              json.dumps({"file": it["file"], "files": it.get("files")}))
    finally:
        al._github_catalog = real


def bob(tmp):
    if os.name == "nt":
        print("[SKIP] bob stand-in is a script: not on Windows")
        return
    stub = os.path.join(tmp, "bob")
    with open(stub, "w", encoding="utf-8") as f:
        f.write(STUB.replace("#!/usr/bin/env python3", "#!" + sys.executable))
    os.chmod(stub, 0o755)
    inp = os.path.join(tmp, "in_bob")
    old = os.environ.get("RTVP_BOB")
    try:
        os.environ["RTVP_BOB"] = os.path.join(tmp, "no_bob")
        try:
            bob_build.build(inp, "X", "a = box(1, 1, 1)")
            err = ""
        except RuntimeError as e:
            err = str(e)
        check("bob: a missing binary says how to install it", not bob_build.available() and "releases" in err and "RTVP_BOB" in err, err[:100])
        os.environ["RTVP_BOB"] = stub
        r = bob_build.build(inp, "Check Crate", "crate = box(1, 1, 1, z0=0)")
        glb = os.path.join(inp, r["file"])
        check("bob: build writes a GLB to generated/ and returns Bob's report",
              bob_build.available() and r["file"].startswith("3d_assets/generated/check_crate_") and open(glb, "rb").read(4) == b"glTF"
              and r["report"]["parts"]["crate"]["watertight"] is True, json.dumps(r))
        try:
            bob_build.build(inp, "Bad", "syntax error")
            err = ""
        except RuntimeError as e:
            err = str(e)
        check("bob: a script error comes back with Bob's message (line, column)", err == "bob: line 1 col 5: unexpected token", err[:100])
        it, was = al.save_codemodel(inp, "Check Crate", source="crate = box(1, 1, 1, z0=0)", glb_file=r["file"], backend="bob")
        d = os.path.join(al.library_root(inp), "codemodels", "check_crate")
        try:
            al.codemodel_slot(inp, "Check Crate", "kit")
            err = ""
        except ValueError as e:
            err = str(e)
        check("bob: a saved build is backend bob with source.pipe; a kit build of that name is refused without replace",
              it["backend"] == "bob" and was is None and os.path.isfile(os.path.join(d, "source.pipe")) and not os.path.exists(glb)
              and "bob model" in err and al.codemodel_slot(inp, "Check Crate", "kit", True)[1] == "bob", err[:90])
        os.remove(os.path.join(d, "meta.json"))
        check("a GLB model saved before 0.9.2 (no backend in meta.json) still counts as sand3d", al._codemodel_backend(d) == "sand3d")
    finally:
        os.environ.pop("RTVP_BOB", None)
        if old:
            os.environ["RTVP_BOB"] = old


def main():
    with tempfile.TemporaryDirectory() as tmp:
        catalogue(tmp)
        archive(tmp)
        bob(tmp)
    n = len(RESULTS) - sum(RESULTS)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
