"""Rebuild rt_vp/data/github_catalog.json (0.8.8): resources in three GitHub repositories, registered with their
licences so the asset library can find and fetch them on demand (rt_vp/asset_library.py, source ids threejs: /
sand3d: / glsl-studies:). Files are fetched from raw.githubusercontent.com at the commit pinned here.

    python3 tools/build_github_catalog.py
    python3 tools/build_github_catalog.py --only animajs,eteru,tsubunova    (0.9.2: just these sources; the others keep their pins)

Licences: the repositories' own licence covers their code; three.js' example *assets* carry their own (README /
licence file next to them, Khronos sample-asset metadata). Only what is verified there is unrestricted; the rest is
`restricted` (non-commercial, Mixamo terms or not verified): search shows it last and resolve() never picks it on its
own — only an explicit asset id fetches it.
"""
import json
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), "rt_vp", "data", "github_catalog.json")
UA = {"User-Agent": "rtvp-catalog-builder"}

CC0 = ("CC0-1.0", "https://creativecommons.org/publicdomain/zero/1.0/")
BY4 = ("CC-BY-4.0", "https://creativecommons.org/licenses/by/4.0/")
BY3 = ("CC-BY-3.0", "https://creativecommons.org/licenses/by/3.0/")

# three.js examples/models: path -> (name, licence, author, tags, restricted note or None)
THREEJS_MODELS = {
    "gltf/RobotExpressive/RobotExpressive.glb": ("Robot Expressive", CC0, "Tomás Laulhé (Quaternius)", "robot character animated walk run dance", None),
    "gltf/Flower/Flower.glb": ("Flower", CC0, "Kenney (Don McCurdy edits)", "flower plant", None),
    "gltf/BoomBox.glb": ("Boom Box", CC0, "Microsoft", "boombox radio stereo speaker", None),
    "gltf/SheenChair.glb": ("Sheen Chair", CC0, "Eric Chadwick (Wayfair)", "chair armchair velvet furniture", None),
    "gltf/MaterialsVariantsShoe/glTF/MaterialsVariantsShoe.gltf": ("Shoe (material variants)", BY4, "Shopify", "shoe sneaker", None),
    "gltf/ClearcoatTest/ClearcoatTest.glb": ("Clearcoat Test", BY4, "Ed Mackey (AGI)", "material test spheres clearcoat", None),
    "gltf/IridescenceLamp.glb": ("Iridescence Lamp", BY4, "Eric Chadwick (Wayfair)", "lamp table lamp iridescent", None),
    "gltf/AnisotropyBarnLamp.glb": ("Barn Lamp", BY4, "Eric Chadwick (Wayfair)", "lamp barn lamp pendant", None),
    "gltf/IridescentDishWithOlives.glb": ("Dish with Olives", BY4, "Eric Chadwick (Wayfair)", "dish plate bowl olives food glass", None),
    "gltf/DispersionTest.glb": ("Dispersion Test", BY4, "Ed Mackey", "glass prism dispersion test", None),
    "gltf/LeePerrySmith/LeePerrySmith.glb": ("Lee Perry-Smith head scan", BY3, "Lee Perry-Smith (Infinite Realities)", "head face bust scan human", None),
    "splat/millipede.splat": ("Millipede (Gaussian splat)", BY4, "Fabian Plum", "millipede insect splat scan", None),
    # restricted: licence non-commercial, Mixamo terms, or not stated in the repository
    "gltf/DamagedHelmet/glTF/DamagedHelmet.gltf": ("Damaged Helmet", ("CC-BY-NC", ""), "theblueturtle_", "helmet sci-fi", "non-commercial"),
    "gltf/Nefertiti/Nefertiti.glb": ("Nefertiti bust", ("CC-BY-NC", ""), "Fraunhofer IGD", "bust statue head scan", "non-commercial"),
    "gltf/DragonAttenuation.glb": ("Dragon (attenuation)", ("Stanford Graphics licence", ""), "Stanford CG Lab / Morgan McGuire", "dragon glass", "Stanford scan terms"),
    "gltf/Soldier.glb": ("Soldier", ("Mixamo terms", ""), "Adobe Mixamo", "soldier character animated walk run idle", "Mixamo character: Adobe's terms, not verified"),
    "gltf/Xbot.glb": ("X Bot", ("Mixamo terms", ""), "Adobe Mixamo", "robot mannequin character animated", "Mixamo character: Adobe's terms, not verified"),
    "gltf/Michelle.glb": ("Michelle", ("Mixamo terms", ""), "Adobe Mixamo", "woman character animated dance", "Mixamo character: Adobe's terms, not verified"),
    "fbx/Samba Dancing.fbx": ("Samba Dancing", ("Mixamo terms", ""), "Adobe Mixamo", "dance character animated", "Mixamo character: Adobe's terms, not verified"),
    "gltf/Horse.glb": ("Horse (morph run)", ("CC-BY-NC-SA-3.0", ""), "ROME (3 Dreams of Black)", "horse animal animated run", "ROME assets are CC BY-NC-SA 3.0"),
    "gltf/Flamingo.glb": ("Flamingo (morph flight)", ("CC-BY-NC-SA-3.0", ""), "ROME (3 Dreams of Black)", "flamingo bird animated fly", "ROME assets are CC BY-NC-SA 3.0"),
    "gltf/Parrot.glb": ("Parrot (morph flight)", ("CC-BY-NC-SA-3.0", ""), "ROME (3 Dreams of Black)", "parrot bird animated fly", "ROME assets are CC BY-NC-SA 3.0"),
    "gltf/Stork.glb": ("Stork (morph flight)", ("CC-BY-NC-SA-3.0", ""), "ROME (3 Dreams of Black)", "stork bird animated fly", "ROME assets are CC BY-NC-SA 3.0"),
}
# every other glTF in examples/models/gltf: registered, licence not stated in the repository
THREEJS_UNVERIFIED_TAGS = {
    "LittlestTokyo": "city diorama tokyo street animated", "ferrari": "car sports car ferrari vehicle", "kira": "character woman",
    "nemetona": "statue character", "venice_mask": "mask carnival", "coffeeMug": "mug cup coffee", "coffeemat": "coffee machine",
    "steampunk_camera": "camera steampunk", "rolex": "watch wristwatch", "pool": "pool swimming", "tennyson-bust": "bust statue head",
    "space_ship_hallway": "spaceship corridor hallway interior sci-fi", "dungeon_warkarma": "dungeon interior", "bath_day": "bathroom interior",
    "readyplayer.me": "avatar character", "facecap": "face head morph", "collision-world": "level platforms", "gears": "gears machine",
    "godrays_demo": "pillars", "duck": "duck toy", "PrimaryIonDrive": "engine ion drive sci-fi", "ShaderBall": "shader ball material test",
    "ShaderBall2": "shader ball material test", "CarbonFrameBike": "bicycle bike", "AVIFTest": "house forest",
}
THREEJS_LUTS = ["Bourbon 64.CUBE", "Chemical 168.CUBE", "Clayton 33.CUBE", "Cubicle 99.CUBE", "Remy 24.CUBE", "Presetpro-Cinematic.3dl"]
FUNCTION_COLLECTIONS = ("sculpt", "materials", "volumes", "interfaces")  # glsl-studies: modules need the collection's 00_*.glsl


def gh(path):
    with urllib.request.urlopen(urllib.request.Request("https://api.github.com/" + path, headers=UA), timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def head(repo, branch):
    return gh(f"repos/{repo}/commits/{branch}")["sha"]


def tree(repo, sha, sub=None):
    if sub:  # a subfolder's tree (three.js' full tree is too big for one call)
        for part in sub.split("/"):
            sha = next(x["sha"] for x in gh(f"repos/{repo}/git/trees/{sha}")["tree"] if x["path"] == part)
    d = gh(f"repos/{repo}/git/trees/{sha}?recursive=1")
    return [x["path"] for x in d["tree"] if x["type"] == "blob"]


def words(stem):
    return re.sub(r"[_\-.]+", " ", re.sub(r"^\d+_", "", stem)).strip()


def animajs():
    """0.9.2 animaJS (MIT): procedural animals for the bundled scene module scenes/wildlife/scene.js. One item per
    species (files: its pack's near GLB) and animajs:runtime (the library's code), all below scenes/wildlife/animajs/
    so the module imports them by path. The optional AI-generated sculpts (extras/sculpts) are left out."""
    repo = "maxliebscher/animaJS"
    tag = gh(f"repos/{repo}/releases/latest")["tag_name"]
    ref = head(repo, tag)
    files = tree(repo, ref)
    raw = lambda p: json.loads(urllib.request.urlopen(urllib.request.Request(
        f"https://raw.githubusercontent.com/{repo}/{ref}/{p}", headers=UA), timeout=60).read().decode("utf-8"))
    mit = {"license": "MIT", "license_url": f"https://github.com/{repo}/blob/{ref}/LICENSE"}
    notice = ["LICENSE", "THIRD_PARTY.md", "assets/credits/InsectWorld.txt"]
    items = [{"id": "animajs:runtime", "kind": "module", "name": "animaJS runtime", "tags": ["animajs", "runtime", "animals"],
              "files": sorted(p for p in files if re.match(r"src/[^/]+\.js$", p)) + notice, **mit, "author": "maxliebscher",
              "notes": "code of scenes/wildlife/scene.js (the module fetches it itself)"}]
    core = raw("assets/insects.json")
    packs = {"core": {"source": "Insect World", "near": {"file": core["file"]}, "entries": core["report"]},
             **raw("assets/extended.json")["packs"], **raw("assets/animals.json")["packs"]}
    for pack, p in packs.items():
        own = p.get("source") == "animaJS"
        for e in p["entries"]:
            key = e["key"]
            items.append({"id": "animajs:" + key, "kind": "module", "name": words(key), "category": pack,
                          "tags": ["animal"] + key.split("-") + [pack.lower()], "files": ["assets/" + p["near"]["file"]] + notice, **mit,
                          "author": "maxliebscher (animaJS)" if own else "xr843 (Insect World), adapted by maxliebscher (animaJS)",
                          "notes": 'add_scene_module {"src":"wildlife/scene.js","params":{"species":"%s"}}; span %.3g m' % (key, e["span"])})
    return {"repo": repo, "ref": ref, "tag": tag, "license": "MIT (63 insect models: MIT, (c) xr843, notice kept)",
            "dest": "scenes/wildlife/animajs"}, items


def eteru():
    """0.9.2 Eteru-ThreeJS-VFX (Apache-2.0): the effect renderer the studio exports modules from (dist/effect.mjs, a build
    output: taken from the release zip, pinned by the release's SHA256SUMS) for scenes/vfx/scene.js."""
    repo = "SunneV/Eteru-ThreeJS-VFX"
    rel = gh(f"repos/{repo}/releases/latest")
    tag = rel["tag_name"]
    assets = {a["name"]: a["browser_download_url"] for a in rel["assets"]}
    zname = next(n for n in assets if n.endswith("-offline.zip"))
    sums = urllib.request.urlopen(urllib.request.Request(assets["SHA256SUMS.txt"], headers=UA), timeout=60).read().decode("utf-8")
    sha = next(ln.split()[0] for ln in sums.splitlines() if ln.strip().endswith(zname))
    items = [{"id": "eteru:runtime", "kind": "module", "name": "Eteru VFX runtime", "tags": ["eteru", "vfx", "effects", "runtime"],
              "files": ["dist/effect.mjs", "dist/licenses.txt"], "license": "Apache-2.0",
              "license_url": "https://www.apache.org/licenses/LICENSE-2.0", "author": "SunneV",
              "notes": "effect renderer of scenes/vfx/scene.js (the module fetches it itself)"}]
    ref = head(repo, tag)
    apache = {"license": "Apache-2.0", "license_url": "https://www.apache.org/licenses/LICENSE-2.0", "author": "SunneV"}
    # documents the renderer plays on its own: built from blocks (blk-*), no reference into the studio's preset catalogue
    for p in [f + "/" + n for f in ("examples", "assets/showcase") for n in tree(repo, ref, f) if n.endswith(".json")]:
        doc = json.loads(urllib.request.urlopen(urllib.request.Request(
            f"https://raw.githubusercontent.com/{repo}/{ref}/{p}", headers=UA), timeout=60).read().decode("utf-8"))
        if '"use"' in json.dumps(doc):
            continue
        stem = p.rsplit("/", 1)[-1].split(".", 1)[0]
        items.append({"id": "eteru:" + stem, "kind": "module", "name": doc.get("name") or words(stem), "raw": True, "files": [p],
                      "tags": ["vfx", "effect"] + stem.split("-") + list((doc.get("taxonomy") or {}).get("tags") or []), **apache,
                      "notes": 'add_scene_module {"src":"vfx/scene.js","params":{"file":"eteru/%s"}}; %s s; %s'
                               % (p, doc.get("duration", "?"), (doc.get("description") or "")[:160])})
    items.append({"id": "eteru:blocks", "kind": "module", "name": "Eteru VFX blocks reference", "raw": True, **apache,
                  "tags": ["vfx", "blocks", "reference", "eteru"], "files": ["docs/BLOCKS.md", "src/blocks/catalog.js"],
                  "notes": "the blk-* kinds and their parameters, to write a params.doc for vfx/scene.js: "
                           '{"format":"eteru-vfx/1","level":"effect","palette":[3 hex],"duration":s,"seed":n,"render":{"kind":"blk-...","params":{}}}'})
    return {"repo": repo, "ref": ref, "tag": tag, "license": "Apache-2.0", "dest": "scenes/vfx/eteru",
            "archive": {"url": assets[zname], "sha256": sha, "prefix": zname[:-len("-offline.zip")] + "/"}}, items


def tsubunova():
    """0.9.2 TsubuNova (MIT): the 344 parts of its release (88 of them finished combinations) as project files, to be
    rendered into flipbooks by the user's own TsubuNova (add_flipbook; rt_vp/tsubunova_render.py). Taken from the
    release's Parts zip, pinned by its SHA256SUMS; the zip's manifest.json lists them."""
    import hashlib
    import io
    import zipfile
    repo = "HarukiExplorer/TsubuNova"
    rel = gh(f"repos/{repo}/releases/latest")
    tag = rel["tag_name"]
    assets = {a["name"]: a["browser_download_url"] for a in rel["assets"]}
    zname = "TsubuNova-Parts.zip"
    sums = urllib.request.urlopen(urllib.request.Request(assets["SHA256SUMS.txt"], headers=UA), timeout=60).read().decode("utf-8")
    sha = next(ln.split()[0] for ln in sums.splitlines() if ln.strip().endswith(zname))
    body = urllib.request.urlopen(urllib.request.Request(assets[zname], headers=UA), timeout=300).read()
    assert hashlib.sha256(body).hexdigest() == sha, "TsubuNova-Parts.zip does not match SHA256SUMS.txt"
    z = zipfile.ZipFile(io.BytesIO(body))
    prefix = next(n for n in z.namelist() if n.endswith("/manifest.json"))[:-len("manifest.json")]
    man = json.loads(z.read(prefix + "manifest.json").decode("utf-8"))
    mit = {"license": "MIT", "license_url": f"https://github.com/{repo}/blob/{tag}/LICENSE", "author": "TsubuNova contributors"}
    items = []
    for p in man["projects"]:
        names = p.get("names") or {}
        items.append({"id": "tsubunova:" + p["id"], "kind": "module", "name": names.get("en") or words(p["id"]), "files": [p["file"]],
                      "tags": ["vfx", "effect", "flipbook", "tsubunova", p["group"]] + words(p["id"]).lower().split()
                              + words(names.get("en") or "").lower().split(), "category": p["group"], **mit,
                      "notes": 'add_flipbook {"project":"tsubunova:%s"} (needs the user\'s own TsubuNova; rt_doctor); %s s; %s layer(s); %s'
                               % (p["id"], round(float(p.get("duration") or 0), 2), p.get("layers", "?"), names.get("zh-CN") or "")})
    return {"repo": repo, "ref": head(repo, tag), "tag": tag, "license": "MIT", "dest": "scenes/flipbook/tsubunova",
            "archive": {"url": assets[zname], "sha256": sha, "prefix": prefix}}, items


EXTRA = {"animajs": animajs, "eteru": eteru, "tsubunova": tsubunova}


def main():
    only = next((a.split("=", 1)[-1] if "=" in a else sys.argv[i + 2] for i, a in enumerate(sys.argv[1:]) if a.startswith("--only")), None)
    if only:  # just these sources: the rest of the file (and its pinned commits) stays
        with open(OUT, encoding="utf-8") as f:
            d = json.load(f)
        for src in only.split(","):
            d["sources"][src], new = EXTRA[src]()
            d["items"] = [i for i in d["items"] if not i["id"].startswith(src + ":")] + new
        with open(OUT, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=0)
        print(OUT, len(d["items"]), "updated:", only)
        return
    items = []
    # ---------------------------------------------------------------- three.js
    repo, ref = "mrdoob/three.js", head("mrdoob/three.js", "dev")
    models = tree(repo, ref, "examples/models")
    for path, (name, (lic, lurl), author, tags, restricted) in THREEJS_MODELS.items():
        assert path in models, path
        extra = []
        if path.endswith(".gltf"):  # external .bin / textures in the same folder
            folder = path.rsplit("/", 1)[0] + "/"
            extra = [p for p in models if p.startswith(folder) and p != path and not p.endswith((".md", ".gif"))]
        items.append({"id": "threejs:models/" + path.rsplit(".", 1)[0], "kind": "model", "name": name, "tags": tags.split(),
                      "files": ["examples/models/" + p for p in [path] + extra], "license": lic, "license_url": lurl,
                      "author": author, **({"restricted": restricted} if restricted else {})})
    for p in models:
        stem = p.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        if p.startswith("gltf/") and p.endswith(".glb") and not any(i["id"] == "threejs:models/" + p[:-4] for i in items) and stem in THREEJS_UNVERIFIED_TAGS:
            items.append({"id": "threejs:models/" + p[:-4], "kind": "model", "name": words(stem), "tags": THREEJS_UNVERIFIED_TAGS[stem].split(),
                          "files": ["examples/models/" + p], "license": "not stated", "license_url": "", "author": "",
                          "restricted": "licence not stated in the three.js repository"})
    for lut in THREEJS_LUTS:
        items.append({"id": "threejs:luts/" + lut.rsplit(".", 1)[0], "kind": "lut", "name": words(lut.rsplit(".", 1)[0]),
                      "tags": ["lut", "grade", "film", "look"] + words(lut.rsplit(".", 1)[0]).lower().split(),
                      "files": ["examples/luts/" + lut], "license": "free LUT packs (RocketStock / FreePresets.com)", "license_url": "",
                      "author": "RocketStock / FreePresets.com", "restricted": "free LUT pack terms, not verified"})
    pages = sorted(p for p in tree(repo, ref, "examples") if "/" not in p and p.endswith(".html") and p != "index.html")
    for p in pages:
        stem = p[:-5]
        items.append({"id": "threejs:examples/" + stem, "kind": "example", "name": words(stem), "tags": stem.split("_"),
                      "files": ["examples/" + p], "license": "MIT", "license_url": "https://github.com/mrdoob/three.js/blob/dev/LICENSE",
                      "author": "three.js authors", "notes": "example page (code MIT; the assets it loads have their own licences): port it to a scene module"})
    sources = {"threejs": {"repo": repo, "ref": ref, "license": "MIT (code); example assets: per item"}}

    # ---------------------------------------------------------------- sand3d
    repo, ref = "Sandflow-ai/sand3d", head("Sandflow-ai/sand3d", "main")
    files = tree(repo, ref)
    for p in files:
        stem = p.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        if p.startswith("site/assets/examples/") and p.endswith(".glb"):
            items.append({"id": "sand3d:examples/" + stem, "kind": "model", "name": words(stem.replace("start_", "")),
                          "tags": stem.split("_"), "files": [p], "license": "Apache-2.0",
                          "license_url": "https://www.apache.org/licenses/LICENSE-2.0", "author": "Sandflow (sand3d examples)"})
        elif p.startswith(("programs/", "docs/examples/", "docs/site/toys/")) and p.endswith(".py"):
            items.append({"id": "sand3d:programs/" + stem, "kind": "program", "name": words(stem), "tags": stem.split("_"),
                          "files": [p], "license": "Apache-2.0", "license_url": "https://www.apache.org/licenses/LICENSE-2.0",
                          "author": "Sandflow", "notes": "sand3d program: read it, adapt it, run it with build_model backend sand3d"})
        elif p.startswith("docs/guides/") and p.endswith(".md") and stem != "index":
            items.append({"id": "sand3d:guides/" + stem, "kind": "program", "name": "guide " + words(stem), "tags": ["guide"] + stem.split("-"),
                          "files": [p], "license": "Apache-2.0", "license_url": "https://www.apache.org/licenses/LICENSE-2.0", "author": "Sandflow"})
    items.append({"id": "sand3d:api", "kind": "program", "name": "sand3d API reference", "tags": ["api", "reference", "sand3d"],
                  "files": ["docs/api.md"], "license": "Apache-2.0", "license_url": "https://www.apache.org/licenses/LICENSE-2.0", "author": "Sandflow"})
    sources["sand3d"] = {"repo": repo, "ref": ref, "license": "Apache-2.0"}

    # ---------------------------------------------------------------- glsl-studies
    repo, ref = "gokayfem/glsl-studies", head("gokayfem/glsl-studies", "main")
    files = set(tree(repo, ref))
    for p in sorted(files):
        m = re.match(r"([a-z_]+)/lib/((\d+)_[a-z0-9_]+)\.glsl$", p)
        if not m or m.group(3) == "00":
            continue
        col, stem = m.group(1), m.group(2)
        deps = sorted(f for f in files if f.startswith(f"{col}/lib/00_") and f.endswith(".glsl")) if col in FUNCTION_COLLECTIONS else []
        prev = f"previews/{col}/{stem}.jpg"
        items.append({"id": f"glsl-studies:{col}/{stem}", "kind": "shader", "name": words(stem), "category": col,
                      "tags": [col] + words(stem).split(), "files": [p] + deps + ([prev] if prev in files else []),
                      "license": "MIT", "license_url": "https://github.com/gokayfem/glsl-studies/blob/main/LICENSE", "author": "gokayfem",
                      "notes": ("function module (prepend the 00_ files)" if deps else "full-screen fragment shader (uResolution, uTime)")})
    sources["glsl-studies"] = {"repo": repo, "ref": ref, "license": "MIT"}
    for src, fn in EXTRA.items():
        sources[src], new = fn()
        items += new

    with open(OUT, "w", encoding="utf-8") as f:
        json.dump({"sources": sources, "items": items}, f, ensure_ascii=False, indent=0)
    from collections import Counter
    print(OUT, len(items), dict(Counter((i["id"].split(":")[0], i["kind"]) for i in items)),
          "restricted:", sum(1 for i in items if i.get("restricted")))


if __name__ == "__main__":
    main()
