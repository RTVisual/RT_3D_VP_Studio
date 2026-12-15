"""Rebuild rt_vp/data/github_catalog.json (0.8.8): resources in three GitHub repositories, registered with their
licences so the asset library can find and fetch them on demand (rt_vp/asset_library.py, source ids threejs: /
sand3d: / glsl-studies:). Files are fetched from raw.githubusercontent.com at the commit pinned here.

    python3 tools/build_github_catalog.py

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


def main():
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

    with open(OUT, "w", encoding="utf-8") as f:
        json.dump({"sources": sources, "items": items}, f, ensure_ascii=False, indent=0)
    from collections import Counter
    print(OUT, len(items), dict(Counter((i["id"].split(":")[0], i["kind"]) for i in items)),
          "restricted:", sum(1 for i in items if i.get("restricted")))


if __name__ == "__main__":
    main()
