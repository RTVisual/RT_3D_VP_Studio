"""RT 3D VP Studio — asset library (0.8.6).

One shared library for every project: <ComfyUI>/input/3d_assets/library/rtvp/
    index.json                     every local item (models, materials, hdris, code models)
    LICENSES.csv                   one row per downloaded / built item
    _cache/                        remote catalogues (Poly Haven lists, Kenney / Quaternius pack pages)
    polyhaven/models/<id>/model.glb     polyhaven/textures/<id>/*.jpg     polyhaven/hdris/<id>/<id>_2k.hdr
    ambientcg/<id>/*.jpg
    kenney/<pack>/<model>.glb      (+ _pack/preview.png)
    quaternius/<pack>/<model>.(glb|fbx)
    codemodels/<slug>/model.json   (THREE.ObjectLoader JSON written by the editor's build_model op) + source.js + meta.json
                     or model.glb + source.py (backend sand3d); preview.png; .prev/ = the version it replaced (0.9.1)
                   /model.glb    (0.8.8 build_model backend sand3d) + source.py + meta.json
    threejs/ sand3d/ glsl-studies/ (0.8.8) files of three GitHub repositories at a pinned commit, by repository path
                                   (data/github_catalog.json, tools/build_github_catalog.py)

0.8.8: besides models / materials / HDRIs the catalogue has LUTs (kind lut: use as quality.lut "file:<file below
3d_assets/>"), sand3d programs and guides (kind program), glsl-studies shaders (kind shader) and three.js example pages
(kind example) — fetched like the rest, used by hand or by the agent. Their licences are per item (CC0, CC-BY, MIT,
Apache-2.0); items whose licence is non-commercial or not stated are `restricted`: listed last, never picked by
resolve(), fetched only by explicit id.

Sources are fetched on demand (nothing is bundled): Poly Haven (models, textures, HDRIs — public API),
ambientCG (PBR materials — public API), Kenney (3D packs: CC0 zips through the site's own free download link) and
Quaternius (CC0 packs hosted on Google Drive; Drive refuses popular files for a while once its daily quota is used up,
then search simply moves on to the other sources). Every model ends up as one self-contained file (glTF + .bin +
textures are packed into a .glb) so the editor loads it through /rt_3d_vp/serve_3d like any other asset.

No side effects at import time. Network calls carry a generic User-Agent only.
"""
import csv
import io
import json
import os
import re
import shutil
import struct
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
import http.cookiejar

UA = "Mozilla/5.0 (compatible; rtvp-asset-library/0.8.6)"
CATALOG_TTL = 7 * 24 * 3600
_LOCK = threading.RLock()

KINDS = ("model", "material", "hdri", "lut", "program", "shader", "example", "module",  # 0.9.2 module: for add_scene_module
         "code", "workflow", "any")  # 0.9.3 code for use(), ComfyUI workflows; any = candidates of every kind that can become a model

# Kenney 3D packs: keywords the pack is found by (model file names inside a downloaded pack are indexed too)
KENNEY_PACKS = {
    "car-kit": "car truck vehicle sedan suv van taxi police ambulance firetruck fire garbage tractor pickup delivery race wheel cone",
    "city-kit-commercial": "building shop store office skyscraper commercial tower city",
    "city-kit-suburban": "house home residential suburban fence driveway city",
    "city-kit-roads": "road street crossing crosswalk traffic light sign bridge streetlight lamp city",
    "city-kit-industrial": "factory warehouse chimney silo tank industrial building",
    "furniture-kit": "chair table sofa couch bed lamp desk cabinet shelf bookcase bathroom kitchen toilet bathtub sink tv television plant rug door window fridge stove washer computer",
    "food-kit": "food fruit apple banana bread cake cup mug plate bowl bottle burger pizza cheese wine glass pan pot",
    "nature-kit": "tree pine oak palm rock stone boulder bush plant flower grass mushroom log stump cliff tent campfire",
    "survival-kit": "tent campfire barrel crate box tool axe shovel bucket fence workbench",
    "pirate-kit": "ship boat cannon barrel chest palm dock pirate",
    "castle-kit": "castle wall tower gate medieval",
    "space-kit": "rocket spaceship satellite space astronaut",
    "space-station-kit": "space station corridor module",
    "train-kit": "train rail railway locomotive wagon tram",
    "watercraft-kit": "boat ship yacht canoe kayak sailboat watercraft",
    "racing-kit": "race track racing car barrier",
    "holiday-kit": "christmas tree gift present snowman candy",
    "graveyard-kit": "grave tombstone gravestone coffin fence crypt",
    "fantasy-town-kit": "house cart well market stall lantern town medieval",
    "retro-urban-kit": "building street urban apartment",
    "factory-kit": "conveyor machine factory robot arm",
    "modular-buildings": "building wall window door roof",
    "toy-car-kit": "toy car",
    "mini-forest": "tree forest bush rock",
    "mini-shop": "shop store counter shelf",
    "blaster-kit": "gun blaster weapon",
    "coaster-kit": "roller coaster track",
    "minigolf-kit": "golf",
    "brick-kit": "brick lego",
}

# Quaternius CC0 packs (Google Drive): keywords
QUATERNIUS_PACKS = {
    "cars": "car vehicle taxi police sedan sports",
    "publictransport": "bus tram taxi train public transport",
    "furniture": "chair table sofa couch bed lamp desk cabinet shelf",
    "ultimatefurniture": "chair table sofa couch bed lamp desk cabinet shelf furniture",
    "ultimatehomeinterior": "kitchen bathroom bedroom living room interior furniture",
    "buildings": "building house",
    "simplebuildings": "building house",
    "modularstreets": "street road sidewalk",
    "ultimatenature": "tree pine birch rock stone bush plant flower grass log stump",
    "simplenature": "tree rock bush plant",
    "ultimatestylizednature": "tree rock bush plant grass flower",
    "ultimatefood": "food fruit vegetable bread cake",
    "junkfood": "burger pizza fries soda hotdog food",
    "farmanimal": "cow pig sheep horse chicken animal farm",
    "ultimateanimatedanimals": "animal deer wolf fox horse dog cat",
    "ships": "ship boat",
    "spaceships": "spaceship ship space",
    "ultimatecrops": "crop corn wheat carrot plant farm",
    "farmbuildings": "barn farm silo windmill",
    "survival": "tent axe campfire survival",
}

# rough real heights (metres) by category word, used when a model has no real size (Kenney / Quaternius units vary)
CATEGORY_HEIGHTS = {
    "cup": 0.1, "mug": 0.1, "glass": 0.15, "bottle": 0.3, "plate": 0.03, "bowl": 0.08, "vase": 0.35, "book": 0.25,
    "lamp": 1.6, "chair": 0.9, "stool": 0.65, "table": 0.75, "desk": 0.75, "sofa": 0.85, "couch": 0.85, "bed": 0.6,
    "cabinet": 1.0, "shelf": 1.8, "bookcase": 1.9, "fridge": 1.8, "tv": 0.6, "television": 0.6, "door": 2.1,
    "car": 1.45, "sedan": 1.45, "taxi": 1.5, "police": 1.5, "suv": 1.8, "van": 2.1, "pickup": 1.85,
    "truck": 3.2, "firetruck": 3.3, "bus": 3.2, "tram": 3.4, "train": 3.8, "ambulance": 2.6, "tractor": 2.6,
    "bicycle": 1.05, "motorcycle": 1.1, "boat": 1.5, "ship": 12.0,
    "tree": 8.0, "pine": 12.0, "palm": 9.0, "bush": 1.2, "shrub": 1.2, "flower": 0.4, "grass": 0.4, "plant": 0.8,
    "rock": 0.6, "stone": 0.3, "boulder": 1.8, "log": 0.5, "stump": 0.5, "mushroom": 0.15,
    "house": 7.0, "building": 15.0, "skyscraper": 80.0, "tower": 20.0, "fence": 1.2, "streetlight": 6.0,
    "barrel": 0.9, "crate": 0.6, "box": 0.5, "bench": 0.85, "sign": 2.5, "cone": 0.7, "tent": 2.0,
    "person": 1.75, "man": 1.78, "woman": 1.66, "dog": 0.6, "cat": 0.3, "horse": 1.6, "cow": 1.5, "sheep": 0.9,
}


# ------------------------------------------------------------------------------------------------- paths & index
def library_root(input_dir):
    return os.path.join(input_dir, "3d_assets", "library", "rtvp")


def _rel(input_dir, path):
    return os.path.relpath(path, input_dir).replace(os.sep, "/")


def _index_path(root):
    return os.path.join(root, "index.json")


def load_index(root):
    try:
        with open(_index_path(root), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) and isinstance(d.get("items"), dict) else {"items": {}}
    except Exception:
        return {"items": {}}


def _save_index(root, idx):
    os.makedirs(root, exist_ok=True)
    tmp = _index_path(root) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, indent=1)
    os.replace(tmp, _index_path(root))


def _put_item(root, item):
    with _LOCK:
        idx = load_index(root)
        idx["items"][item["id"]] = item
        _save_index(root, idx)


LICENSE_FIELDS = ["id", "file", "title", "author", "source", "source_url", "license", "license_url", "date", "notes"]


def _log_license(root, row):
    path = os.path.join(root, "LICENSES.csv")
    os.makedirs(root, exist_ok=True)  # 0.9.2 a module's files go below 3d_assets/scenes/: the library may not exist yet
    with _LOCK:
        exists = os.path.isfile(path)
        rows = []
        if exists:
            with open(path, newline="", encoding="utf-8") as f:
                rows = [r for r in csv.DictReader(f) if r.get("id") != row.get("id")]
        rows.append({k: row.get(k, "") for k in LICENSE_FIELDS})
        with open(path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=LICENSE_FIELDS)
            w.writeheader()
            w.writerows(rows)


# ------------------------------------------------------------------------------------------------- http
class _Http:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def get(self, url, timeout=60, headers=None):
        req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
        with self.opener.open(req, timeout=timeout) as r:
            return r.read()

    def json(self, url, timeout=60, headers=None):
        return json.loads(self.get(url, timeout, headers).decode("utf-8"))

    def download(self, url, dest, timeout=300, headers=None, max_bytes=800 * 1024 * 1024):
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
        tmp = dest + ".part"
        n = 0
        with self.opener.open(req, timeout=timeout) as r, open(tmp, "wb") as f:
            while True:
                chunk = r.read(1 << 16)
                if not chunk:
                    break
                n += len(chunk)
                if n > max_bytes:
                    raise RuntimeError(f"download larger than {max_bytes >> 20} MB: {url}")
                f.write(chunk)
        os.replace(tmp, dest)
        return dest


def _cached_json(root, name, fetch, ttl=CATALOG_TTL):
    path = os.path.join(root, "_cache", name)
    try:
        if os.path.isfile(path) and time.time() - os.path.getmtime(path) < ttl:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    try:
        data = fetch()
    except Exception:
        if os.path.isfile(path):  # offline: a stale catalogue beats none
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        raise
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return data


# ------------------------------------------------------------------------------------------------- glTF -> GLB
def _pad4(b, fill=b"\x00"):
    return b + fill * ((4 - len(b) % 4) % 4)


def _mime(name):
    n = name.lower()
    return "image/png" if n.endswith(".png") else ("image/webp" if n.endswith(".webp") else "image/jpeg")


def pack_glb(src, base_dir=None, read_file=None):
    """glTF (.gltf with external .bin / images, or .glb whose images are external files) -> one self-contained GLB.
    read_file(relpath) -> bytes overrides reading from base_dir (zip members)."""
    base_dir = base_dir or os.path.dirname(os.path.abspath(src)) if isinstance(src, str) else base_dir

    def rd(rel):
        rel = urllib.parse.unquote(rel)
        if read_file:
            return read_file(rel)
        with open(os.path.join(base_dir, rel), "rb") as f:
            return f.read()

    raw = src if isinstance(src, (bytes, bytearray)) else open(src, "rb").read()
    glb_bin = None
    if raw[:4] == b"glTF":
        jlen = struct.unpack("<I", raw[12:16])[0]
        gj = json.loads(raw[20:20 + jlen].decode("utf-8"))
        off = 20 + jlen
        if off + 8 <= len(raw):
            blen = struct.unpack("<I", raw[off:off + 4])[0]
            glb_bin = raw[off + 8:off + 8 + blen]
    else:
        gj = json.loads(raw.decode("utf-8"))
    import base64
    blobs, offsets = [], []
    total = 0
    for i, b in enumerate(gj.get("buffers") or []):
        uri = b.get("uri")
        if uri is None:
            data = glb_bin or b""
        elif uri.startswith("data:"):
            data = base64.b64decode(uri.split(",", 1)[1])
        else:
            data = rd(uri)
        data = _pad4(bytes(data))
        offsets.append(total)
        blobs.append(data)
        total += len(data)
    for bv in gj.get("bufferViews") or []:
        bv["byteOffset"] = bv.get("byteOffset", 0) + offsets[bv.get("buffer", 0)]
        bv["buffer"] = 0
    views = gj.setdefault("bufferViews", [])
    for img in gj.get("images") or []:
        uri = img.get("uri")
        if not uri:
            continue
        if uri.startswith("data:"):
            mime = uri[5:uri.index(";")] if ";" in uri else "image/png"
            data = base64.b64decode(uri.split(",", 1)[1])
        else:
            try:
                data = rd(uri)
            except Exception:
                continue  # a missing texture: keep the model, lose the map
            mime = img.get("mimeType") or _mime(uri)
        data_p = _pad4(data)
        views.append({"buffer": 0, "byteOffset": total, "byteLength": len(data)})
        blobs.append(data_p)
        total += len(data_p)
        img.pop("uri", None)
        img["bufferView"] = len(views) - 1
        img["mimeType"] = mime
    gj["buffers"] = [{"byteLength": total}] if total else []
    jb = _pad4(json.dumps(gj, separators=(",", ":")).encode("utf-8"), b" ")
    bb = b"".join(blobs)
    out = bytearray()
    length = 12 + 8 + len(jb) + (8 + len(bb) if bb else 0)
    out += struct.pack("<4sII", b"glTF", 2, length)
    out += struct.pack("<I4s", len(jb), b"JSON") + jb
    if bb:
        out += struct.pack("<I4s", len(bb), b"BIN\x00") + bb
    return bytes(out)


# ------------------------------------------------------------------------------------------------- search
_STOP = {"a", "an", "the", "of", "and", "with", "for", "model", "3d", "low", "poly", "lowpoly"}


def _tokens(s):
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", str(s or ""))  # WoodenChair_01 -> wooden chair 01
    return [t for t in re.split(r"[^a-z0-9]+", s.lower()) if t and t not in _STOP]


def _singular(t):
    if len(t) > 4 and t.endswith("ies"):
        return t[:-3] + "y"
    if len(t) > 3 and t.endswith("es") and t[-3] in "sxz":
        return t[:-2]
    if len(t) > 3 and t.endswith("s") and not t.endswith("ss"):
        return t[:-1]
    return t


def _score(qt, name, words):
    """name hits weigh most, plus how much of the name the query covers ("truck" beats "hand truck"); tags count less"""
    qs = [_singular(t) for t in qt]
    if not qs:
        return 0.0
    nt = [_singular(t) for t in _tokens(name) if not t.isdigit()]
    ws = set(_singular(t) for t in words)
    s = 0.0
    hit = 0
    for t in qs:
        if t in nt:
            s += 3.0
            hit += 1
        elif t in ws:
            s += 1.5
        elif len(t) >= 4 and (any(t in x for x in nt) or any(t in x for x in ws)):
            s += 0.5
    s /= len(qs)
    if nt and hit:
        s += hit / len(set(nt))
        if set(nt) <= set(qs):  # the whole name is in the query: "truck" for truck, not hand_truck
            s += 0.6
    if nt and "".join(qs) == "".join(nt):  # "fire truck" = firetruck
        s = max(s, 4.6)
    return s


MIN_SCORE = 1.6  # below: no real match (the agent builds the object with build_model instead)


def _catalog():
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "library_catalog.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"kenney": {}, "quaternius": {}}


def _github_catalog():
    """0.8.8 three.js / sand3d / glsl-studies resources (tools/build_github_catalog.py)"""
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "github_catalog.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"sources": {}, "items": []}


def _polyhaven_catalog(root, ptype):
    return _cached_json(root, f"polyhaven_{ptype}.json",
                        lambda: _Http().json(f"https://api.polyhaven.com/assets?t={ptype}", timeout=60))


def search(input_dir, query, kind="model", style="any", limit=12, online=True):
    """search_kind for one kind; "any" (0.9.3): candidates of every kind a model can come from, side by side. Candidates only: the agent
    decides whether to take one."""
    if kind != "any":
        return search_kind(input_dir, query, kind, style, limit, online)
    out, errors, each = [], [], max(4, limit // 3)
    for k in ("model", "code", "workflow", "program", "module", "example"):
        r = search_kind(input_dir, query, k, style, each, online)
        out += r["results"]
        errors += r.get("errors") or []
    return {"results": out, **({"errors": errors} if errors else {})}


def search_kind(input_dir, query, kind="model", style="any", limit=12, online=True):
    """-> [{source, id, name, kind, score, local, license, tags, dims_m?, preview?}] best first.
    style: realistic (Poly Haven first) | stylized (Kenney / Quaternius first) | any."""
    root = library_root(input_dir)
    qt = _tokens(query)
    out = []
    idx = load_index(root)["items"]
    for it in idx.values():
        if it.get("kind") != kind:
            continue
        sc = _score(qt, it.get("name", ""), list(it.get("tags") or []) + _tokens(it.get("category", "")))
        if sc > 0 and it.get("pack") in ("car-kit", "toy-car-kit") and style != "stylized":
            sc -= 0.8  # cartoon vehicle proportions: last choice unless stylized is asked for
        if sc > 0:
            out.append({**{k: it.get(k) for k in ("source", "id", "name", "kind", "license", "tags", "dims_m", "file", "category")},
                        "score": round(sc + 0.5 - (1.0 if it.get("restricted") else 0), 3), "local": True,
                        **({"restricted": it["restricted"]} if it.get("restricted") else {})})
    errors = []
    if online:
        if kind in ("model", "material", "hdri"):
            ptype = {"model": "models", "material": "textures", "hdri": "hdris"}[kind]
            try:
                cat = _polyhaven_catalog(root, ptype)
                for pid, a in cat.items():
                    sc = _score(qt, a.get("name", pid), list(a.get("tags") or []) + [t for c in a.get("categories") or [] for t in _tokens(c)])
                    if sc > 0:
                        dims = a.get("dimensions")
                        out.append({"source": "polyhaven", "id": f"polyhaven:{ptype}/{pid}", "name": a.get("name", pid), "kind": kind,
                                    "score": round(sc + (0.2 if style != "stylized" else -0.6), 3), "local": False, "license": "CC0",
                                    "tags": (a.get("tags") or [])[:8], "category": a.get("category"),
                                    "dims_m": [round(v / 1000.0, 3) for v in dims] if dims else None,
                                    "preview": f"https://cdn.polyhaven.com/asset_img/thumbs/{pid}.png?width=256"})
            except Exception as e:
                errors.append(f"polyhaven: {e}")
        if kind == "material":
            try:
                q = urllib.parse.quote(" ".join(qt) or str(query))
                d = _Http().json(f"https://ambientcg.com/api/v2/full_json?type=Material&q={q}&limit=12&include=tagData", timeout=40)
                for i, a in enumerate(d.get("foundAssets") or []):
                    aid = a.get("assetId")
                    sc = _score(qt, aid, a.get("tags") or []) or 0.5
                    out.append({"source": "ambientcg", "id": f"ambientcg:{aid}", "name": aid, "kind": "material",
                                "score": round(sc - 0.05 * i, 3), "local": False, "license": "CC0", "tags": (a.get("tags") or [])[:8],
                                "preview": f"https://acg-media.struffelproductions.com/file/ambientCG-Web/media/thumbnail/256-PNG/{aid}.png"})
            except Exception as e:
                errors.append(f"ambientcg: {e}")
    if kind in KEPT:  # 0.9.3
        found = kept(input_dir, kind)
        if kind == "workflow" and online:
            from . import comfyui_build
            found += [{"id": f"comfyui:{t['name']}", "kind": kind, "source": "ComfyUI templates", "name": t["title"], "local": False, "tags": t["tags"], "paid": t["paid"],
                       "notes": t["description"][:160]} for t in comfyui_build.templates() if "3D" in t["tags"] or "3d" in " ".join(t["tags"]).lower()]
        for it in found:
            sc = _score(qt, it["name"], _tokens(it.get("notes", "")) + _tokens(" ".join(it.get("tags") or [])) + _tokens(" ".join(it.get("offers") or [])))
            if sc > 0 or not qt:
                out.append({**it, "score": round(sc, 3)})
    gc = _github_catalog()  # 0.8.8: ships with the plugin, searchable offline
    for g in gc["items"]:
        if g.get("kind") != kind:
            continue
        sc = _score(qt, g.get("name", ""), list(g.get("tags") or []) + _tokens(g.get("category", "")))
        if sc > 0:
            src = g["id"].split(":", 1)[0]
            out.append({"source": src, "id": g["id"], "name": g.get("name"), "kind": kind, "license": g.get("license"),
                        "tags": (g.get("tags") or [])[:8], "category": g.get("category", ""), "local": False,
                        "score": round(sc - (1.0 if g.get("restricted") else 0) - (0.3 if src == "sand3d" and kind == "model" else 0), 3),
                        **({"restricted": g["restricted"]} if g.get("restricted") else {}),
                        **({"notes": g["notes"]} if g.get("notes") else {})})
    if kind == "model":  # pack catalogues ship with the plugin: searchable offline too
        bonus = 0.0 if style in ("any", "stylized") else -0.6
        cat = _catalog()
        toy = {"car-kit", "toy-car-kit"}  # cartoon proportions (big wheels, tall cabins): last choice for vehicles
        for src, packs, table in (("kenney", cat.get("kenney") or {}, KENNEY_PACKS),
                                  ("quaternius", cat.get("quaternius") or {}, QUATERNIUS_PACKS)):
            for slug, kw in table.items():
                words = kw.split()
                for mname in packs.get(slug) or []:
                    sc = _score(qt, mname, words)
                    if sc > 0:
                        out.append({"source": src, "id": f"{src}:{slug}/{mname}", "name": mname, "kind": "model",
                                    "score": round(sc + bonus - (0.15 if src == "quaternius" else 0)
                                                   - (0.8 if slug in toy and style != "stylized" else 0), 3), "local": False,
                                    "license": "CC0", "tags": words[:6], "category": slug, "stylized": True})
    # the same remote id already local: keep the local entry
    seen, res = set(), []
    for r in sorted(out, key=lambda r: (-r["score"], not r["local"])):
        if r["id"] in seen:
            continue
        seen.add(r["id"])
        res.append(r)
    return {"query": query, "kind": kind, "results": res[:max(1, int(limit))], "errors": errors}


# ------------------------------------------------------------------------------------------------- fetch
def _item(input_dir, *, id, kind, source, name, file=None, files=None, maps=None, tags=None, category=None, dims_m=None,
          license="CC0", author="", url="", preview=None, extra=None):
    it = {"id": id, "kind": kind, "source": source, "name": name, "license": license, "author": author, "url": url,
          "tags": list(tags or [])[:16], "category": category or "", "added": time.strftime("%Y-%m-%d")}
    if file:
        it["file"] = file
    if files:
        it["files"] = files
    if maps:
        it["maps"] = maps
    if dims_m:
        it["dims_m"] = dims_m
    if preview:
        it["preview"] = preview
    if extra:
        it.update(extra)
    return it


def _fetch_polyhaven(input_dir, ptype, pid, res="1k"):
    root = library_root(input_dir)
    h = _Http()
    info = _polyhaven_catalog(root, ptype).get(pid) or h.json(f"https://api.polyhaven.com/info/{pid}")
    files = h.json(f"https://api.polyhaven.com/files/{pid}")
    author = ", ".join((info.get("authors") or {}).keys())
    url = f"https://polyhaven.com/a/{pid}"
    tags = info.get("tags") or []
    if ptype == "models":
        g = (files.get("gltf") or {})
        rr = g.get(res) or g.get("1k") or next(iter(g.values()))
        entry = rr["gltf"]
        tmp = tempfile.mkdtemp(prefix="rtvp_ph_")
        try:
            gpath = h.download(entry["url"], os.path.join(tmp, os.path.basename(urllib.parse.urlparse(entry["url"]).path)))
            for rel, inc in (entry.get("include") or {}).items():
                h.download(inc["url"], os.path.join(tmp, rel))
            glb = pack_glb(gpath)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        d = os.path.join(root, "polyhaven", "models", pid)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "model.glb"), "wb") as f:
            f.write(glb)
        dims = info.get("dimensions")
        it = _item(input_dir, id=f"polyhaven:models/{pid}", kind="model", source="polyhaven", name=info.get("name", pid),
                   file=_rel(input_dir, os.path.join(d, "model.glb")), tags=tags + list(info.get("categories") or []),
                   category=info.get("category", ""), dims_m=[round(v / 1000.0, 4) for v in dims] if dims else None,
                   author=author, url=url)
    elif ptype == "hdris":
        hd = files.get("hdri") or {}
        rk = "2k" if "2k" in hd else next(iter(hd))
        e = hd[rk].get("hdr") or next(iter(hd[rk].values()))
        d = os.path.join(root, "polyhaven", "hdris", pid)
        fn = os.path.join(d, f"{pid}_{rk}.hdr")
        h.download(e["url"], fn)
        it = _item(input_dir, id=f"polyhaven:hdris/{pid}", kind="hdri", source="polyhaven", name=info.get("name", pid),
                   file=_rel(input_dir, fn), tags=tags + list(info.get("categories") or []), author=author, url=url)
    else:  # textures
        d = os.path.join(root, "polyhaven", "textures", pid)
        want = {"color": ["Diffuse", "diff"], "normal": ["nor_gl"], "roughness": ["Rough", "rough"], "ao": ["AO", "ao"],
                "displacement": ["Displacement", "disp"], "metalness": ["Metal", "metal"], "arm": ["arm"]}
        maps = {}
        for key, cands in want.items():
            for c in cands:
                m = files.get(c)
                if not m:
                    continue
                rr = m.get(res) or m.get("1k") or next(iter(m.values()))
                e = rr.get("jpg") or rr.get("png") or next(iter(rr.values()))
                fn = os.path.join(d, os.path.basename(urllib.parse.urlparse(e["url"]).path))
                h.download(e["url"], fn)
                maps[key] = _rel(input_dir, fn)
                break
        dims = info.get("dimensions")  # mm of the texture's real-world size
        it = _item(input_dir, id=f"polyhaven:textures/{pid}", kind="material", source="polyhaven", name=info.get("name", pid),
                   maps=maps, tags=tags + list(info.get("categories") or []), author=author, url=url,
                   extra={"tile_m": round(dims[0] / 1000.0, 3) if dims else 2.0})
    _log_license(root, {"id": it["id"], "file": it.get("file") or ";".join((it.get("maps") or {}).values()), "title": it["name"],
                        "author": author, "source": "Poly Haven", "source_url": url, "license": "CC0",
                        "license_url": "https://creativecommons.org/publicdomain/zero/1.0/", "date": time.strftime("%Y-%m-%d")})
    _put_item(root, it)
    return it


def _fetch_ambientcg(input_dir, aid):
    root = library_root(input_dir)
    h = _Http()
    d = h.json(f"https://ambientcg.com/api/v2/full_json?type=Material&id={urllib.parse.quote(aid)}&include=downloadData,tagData,dimensionsData")
    a = (d.get("foundAssets") or [None])[0]
    if not a:
        raise ValueError(f"ambientCG asset not found: {aid}")
    dls = a["downloadFolders"]["default"]["downloadFiletypeCategories"]["zip"]["downloads"]
    pick = next((x for x in dls if x["attribute"] == "1K-JPG"), None) or min(dls, key=lambda x: x.get("size") or 1e12)
    tmp = tempfile.mkdtemp(prefix="rtvp_acg_")
    out_dir = os.path.join(root, "ambientcg", aid)
    maps = {}
    try:
        zp = h.download(pick["fullDownloadPath"], os.path.join(tmp, "m.zip"), max_bytes=200 * 1024 * 1024)
        with zipfile.ZipFile(zp) as z:
            os.makedirs(out_dir, exist_ok=True)
            for n in z.namelist():
                low = n.lower()
                key = ("color" if "_color" in low else "normal" if "_normalgl" in low else "roughness" if "_roughness" in low
                       else "ao" if "_ambientocclusion" in low else "metalness" if "_metalness" in low
                       else "displacement" if "_displacement" in low else "opacity" if "_opacity" in low else None)
                if key and low.endswith((".jpg", ".png")):
                    fn = os.path.join(out_dir, os.path.basename(n))
                    with open(fn, "wb") as f:
                        f.write(z.read(n))
                    maps[key] = _rel(input_dir, fn)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    url = f"https://ambientcg.com/view?id={aid}"
    it = _item(input_dir, id=f"ambientcg:{aid}", kind="material", source="ambientcg", name=aid, maps=maps,
               tags=a.get("tags") or [], url=url, author="ambientCG (Lennart Demes)", extra={"tile_m": 2.0})
    _log_license(root, {"id": it["id"], "file": ";".join(maps.values()), "title": aid, "author": "ambientCG",
                        "source": "ambientCG", "source_url": url, "license": "CC0",
                        "license_url": "https://creativecommons.org/publicdomain/zero/1.0/", "date": time.strftime("%Y-%m-%d")})
    _put_item(root, it)
    return it


def _kenney_pack(input_dir, slug):
    """download + unpack a Kenney 3D pack once; index every GLB in it -> list of items"""
    root = library_root(input_dir)
    d = os.path.join(root, "kenney", slug)
    idx = load_index(root)["items"]
    have = [it for it in idx.values() if it.get("source") == "kenney" and it.get("pack") == slug]
    if have:
        return have
    if slug not in KENNEY_PACKS:
        raise ValueError(f"unknown Kenney pack {slug}")
    h = _Http()
    page = f"https://kenney.nl/assets/{slug}"
    html = h.get(page).decode("utf-8", "replace")
    m = re.search(r"data-download-id='([0-9a-f]+)'", html)
    if not m:
        raise RuntimeError(f"Kenney: no download id on {page}")
    link = json.loads(h.get(f"https://kenney.nl/download-link/{m.group(1)}", headers={"Referer": page}).decode("utf-8"))
    if not link.get("url"):
        raise RuntimeError(f"Kenney: download refused ({link})")
    tmp = tempfile.mkdtemp(prefix="rtvp_kenney_")
    items = []
    try:
        zp = h.download(link["url"], os.path.join(tmp, "pack.zip"), headers={"Referer": page}, max_bytes=400 * 1024 * 1024)
        with zipfile.ZipFile(zp) as z:
            names = z.namelist()
            glbs = [n for n in names if n.lower().endswith(".glb") and "glb format" in n.lower()] or \
                   [n for n in names if n.lower().endswith(".glb")]
            os.makedirs(d, exist_ok=True)
            for n in glbs:
                base = os.path.dirname(n)
                def rd(rel, base=base):
                    cand = os.path.normpath(os.path.join(base, rel)).replace(os.sep, "/")
                    if cand in names:
                        return z.read(cand)
                    alt = [x for x in names if x.endswith("/" + os.path.basename(rel))]
                    return z.read(alt[0])
                glb = pack_glb(z.read(n), read_file=rd)
                mname = os.path.splitext(os.path.basename(n))[0]
                fn = os.path.join(d, mname + ".glb")
                with open(fn, "wb") as f:
                    f.write(glb)
                prev = next((x for x in names if x.lower().startswith("previews/") and os.path.splitext(os.path.basename(x))[0] == mname), None)
                pfile = None
                if prev:
                    pfile = os.path.join(d, "_previews", os.path.basename(prev))
                    os.makedirs(os.path.dirname(pfile), exist_ok=True)
                    with open(pfile, "wb") as f:
                        f.write(z.read(prev))
                items.append(_item(input_dir, id=f"kenney:{slug}/{mname}", kind="model", source="kenney", name=mname,
                                   file=_rel(input_dir, fn), tags=_tokens(mname) + KENNEY_PACKS[slug].split()[:4],
                                   category=slug, author="Kenney (www.kenney.nl)", url=page,
                                   preview=_rel(input_dir, pfile) if pfile else None, extra={"pack": slug, "stylized": True}))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    with _LOCK:
        idx = load_index(root)
        for it in items:
            idx["items"][it["id"]] = it
        _save_index(root, idx)
    _log_license(root, {"id": f"kenney:{slug}", "file": _rel(input_dir, d), "title": f"Kenney {slug}", "author": "Kenney",
                        "source": "Kenney", "source_url": page, "license": "CC0",
                        "license_url": "https://creativecommons.org/publicdomain/zero/1.0/", "date": time.strftime("%Y-%m-%d"),
                        "notes": f"{len(items)} models"})
    return items


def _drive_list(h, folder_id):
    html = h.get(f"https://drive.google.com/embeddedfolderview?id={folder_id}").decode("utf-8", "replace")
    out = []
    for m in re.finditer(r'href="https://drive\.google\.com/(drive/folders|file/d)/([A-Za-z0-9_-]+)[^"]*".*?flip-entry-title">([^<]+)', html, re.S):
        out.append({"folder": m.group(1) == "drive/folders", "id": m.group(2), "name": m.group(3).strip()})
    return out


def _quaternius_list(input_dir, slug):
    """pack -> [{name, id, fmt}] model files (cached); prefers glTF, then FBX"""
    root = library_root(input_dir)

    def fetch():
        h = _Http()
        html = h.get(f"https://quaternius.com/packs/{slug}.html").decode("utf-8", "replace")
        m = re.search(r"https://drive\.google\.com/drive/folders/([A-Za-z0-9_-]+)", html)
        if not m:
            raise RuntimeError(f"Quaternius: no download folder on pack page {slug}")
        top = _drive_list(h, m.group(1))
        sub = next((e for fmt in ("gltf", "glb", "fbx") for e in top if e["folder"] and e["name"].lower() == fmt), None)
        files = _drive_list(h, sub["id"]) if sub else [e for e in top if not e["folder"]]
        fmt = (sub["name"].lower() if sub else "")
        models = [{"name": os.path.splitext(e["name"])[0], "id": e["id"], "file": e["name"], "fmt": os.path.splitext(e["name"])[1][1:].lower()}
                  for e in files if not e["folder"] and e["name"].lower().endswith((".glb", ".gltf", ".fbx"))]
        extras = {e["name"]: e["id"] for e in files if not e["folder"] and not e["name"].lower().endswith((".glb", ".gltf", ".fbx"))}
        return {"slug": slug, "format": fmt, "models": models, "extras": extras}
    return _cached_json(root, f"quaternius_{slug}.json", fetch)


def _drive_download(h, file_id, dest):
    url = f"https://drive.usercontent.google.com/download?id={file_id}&export=download&confirm=t"
    h.download(url, dest, max_bytes=300 * 1024 * 1024)
    with open(dest, "rb") as f:
        head = f.read(512)
    if head.lstrip().lower().startswith(b"<!doctype html") or b"<html" in head.lower():
        os.remove(dest)
        raise RuntimeError("Google Drive refused the download (daily quota for this Quaternius file used up); try later "
                           "or another source")
    return dest


def _fetch_quaternius(input_dir, slug, model_name):
    root = library_root(input_dir)
    lst = _quaternius_list(input_dir, slug)
    qt = _tokens(model_name)
    best = max(lst["models"], key=lambda m: _score(qt, m["name"], []) if qt else 0, default=None)
    if not best:
        raise ValueError(f"Quaternius pack {slug} has no models")
    h = _Http()
    d = os.path.join(root, "quaternius", slug)
    os.makedirs(d, exist_ok=True)
    fn = os.path.join(d, best["file"])
    _drive_download(h, best["id"], fn)
    if best["fmt"] == "gltf":  # external .bin / textures from the same folder
        tmp = tempfile.mkdtemp(prefix="rtvp_q_")
        try:
            gj = json.load(open(fn, encoding="utf-8"))
            for ref in [b.get("uri") for b in gj.get("buffers") or []] + [i.get("uri") for i in gj.get("images") or []]:
                if ref and not ref.startswith("data:") and ref in lst["extras"]:
                    _drive_download(h, lst["extras"][ref], os.path.join(os.path.dirname(fn), ref))
            glb = pack_glb(fn)
            out = os.path.splitext(fn)[0] + ".glb"
            with open(out, "wb") as f:
                f.write(glb)
            fn = out
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    page = f"https://quaternius.com/packs/{slug}.html"
    it = _item(input_dir, id=f"quaternius:{slug}/{best['name']}", kind="model", source="quaternius", name=best["name"],
               file=_rel(input_dir, fn), tags=_tokens(best["name"]) + QUATERNIUS_PACKS.get(slug, "").split()[:4],
               category=slug, author="Quaternius", url=page, extra={"pack": slug, "stylized": True})
    _log_license(root, {"id": it["id"], "file": it["file"], "title": best["name"], "author": "Quaternius", "source": "Quaternius",
                        "source_url": page, "license": "CC0", "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
                        "date": time.strftime("%Y-%m-%d")})
    _put_item(root, it)
    return it


def _from_archive(h, arc, wanted):
    """0.9.2 files of a release zip pinned by sha256 (build output that is not in the repository): {member: dest}.
    arc = {url, sha256, prefix}. Only the wanted members are kept."""
    import hashlib
    tmp = tempfile.mkdtemp(prefix="rtvp_lib_")
    try:
        zp = h.download(arc["url"], os.path.join(tmp, "a.zip"), max_bytes=200 * 1024 * 1024)
        sha = hashlib.sha256()
        with open(zp, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                sha.update(chunk)
        if sha.hexdigest() != arc["sha256"]:
            raise ValueError(f"{arc['url']}: sha256 {sha.hexdigest()} is not the pinned {arc['sha256']}")
        with zipfile.ZipFile(zp) as z:
            for rel, dest in wanted.items():
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                with z.open(arc.get("prefix", "") + rel) as s, open(dest + ".part", "wb") as f:
                    shutil.copyfileobj(s, f)
                os.replace(dest + ".part", dest)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _fetch_github(input_dir, asset_id):
    """0.8.8 three.js / sand3d / glsl-studies item -> files under library/<source>/<repository path> (pinned commit).
    A .gltf with external files is packed into one .glb next to it (the editor loads one file per model)."""
    gc = _github_catalog()
    g = next((x for x in gc["items"] if x["id"] == asset_id), None)
    if not g:
        raise ValueError(f"unknown asset id {asset_id}")
    src = asset_id.split(":", 1)[0]
    meta = gc["sources"][src]
    root = library_root(input_dir)
    # 0.9.2 `dest`: code a scene module imports lives below 3d_assets/scenes/ (served by path, so relative imports work)
    base = os.path.join(input_dir, "3d_assets", meta["dest"]) if meta.get("dest") else os.path.join(root, src)
    h = _Http()
    paths, missing = [], {}
    for rel in g["files"]:
        dest = os.path.normpath(os.path.join(base, rel))  # not realpath: input/ may be a link, `file` stays below it
        if os.path.commonpath([os.path.realpath(base), os.path.realpath(dest)]) != os.path.realpath(base):
            raise ValueError(f"bad catalogue path {rel}")
        if not os.path.isfile(dest):
            missing[rel] = dest
        paths.append(dest)
    if missing and meta.get("archive") and not g.get("raw"):  # raw: a file of the repository itself
        _from_archive(h, meta["archive"], missing)
    elif missing:
        for rel, dest in missing.items():
            url = f"https://raw.githubusercontent.com/{meta['repo']}/{meta['ref']}/" + urllib.parse.quote(rel)
            h.download(url, dest, max_bytes=200 * 1024 * 1024)
    main = paths[0]
    if main.endswith(".gltf"):
        glb = main[:-5] + ".glb"
        with open(glb, "wb") as f:
            f.write(pack_glb(main))
        main = glb
    repo_url = (meta["archive"]["url"] if meta.get("archive") and not g.get("raw")
                else f"https://github.com/{meta['repo']}/blob/{meta['ref']}/{g['files'][0]}")
    it = _item(input_dir, id=asset_id, kind=g["kind"], source=src, name=g["name"], file=_rel(input_dir, main),
               files=[_rel(input_dir, p) for p in paths[1:]] or None, tags=g.get("tags"), category=g.get("category"),
               license=g.get("license", ""), author=g.get("author", ""), url=repo_url,
               extra={k: g[k] for k in ("restricted", "notes") if g.get(k)})
    if g["kind"] == "lut":  # quality.lut takes a path below input/3d_assets/
        it["lut"] = "file:" + os.path.relpath(main, os.path.join(input_dir, "3d_assets")).replace(os.sep, "/")
    _log_license(root, {"id": asset_id, "file": it["file"], "title": g["name"], "author": g.get("author", ""),
                        "source": meta["repo"], "source_url": repo_url, "license": g.get("license", ""),
                        "license_url": g.get("license_url", ""), "date": time.strftime("%Y-%m-%d"),
                        "notes": g.get("restricted") or g.get("notes") or ""})
    _put_item(root, it)
    return it


def fetch(input_dir, asset_id, query=None, res="1k"):
    """asset_id from search(): polyhaven:<models|textures|hdris>/<id>, ambientcg:<id>, kenney:<pack>[/<model>],
    quaternius:<pack>[/<model>], or a local id. A pack id picks the model in the pack that best matches `query`."""
    root = library_root(input_dir)
    idx = load_index(root)["items"]
    if asset_id in idx and _local_ok(input_dir, idx[asset_id]):
        return idx[asset_id]
    src, _, rest = str(asset_id).partition(":")
    if src == "polyhaven":
        ptype, _, pid = rest.partition("/")
        return _fetch_polyhaven(input_dir, ptype, pid, res=res)
    if src == "ambientcg":
        return _fetch_ambientcg(input_dir, rest)
    if src == "kenney":
        slug, _, model = rest.partition("/")
        items = _kenney_pack(input_dir, slug)
        want = model or query or ""
        qt = _tokens(want)
        if model:
            hit = next((it for it in items if it["name"] == model), None)
            if hit:
                return hit
        if not items:
            raise RuntimeError(f"Kenney pack {slug} has no GLB models")
        return max(items, key=lambda it: (_score(qt, it["name"], []), -len(it["name"])))
    if src == "quaternius":
        slug, _, model = rest.partition("/")
        return _fetch_quaternius(input_dir, slug, model or query or "")
    if src in _github_catalog()["sources"]:
        return _fetch_github(input_dir, asset_id)
    raise ValueError(f"unknown asset id {asset_id}")


def _local_ok(input_dir, it):
    f = it.get("file")
    if f:
        return os.path.isfile(os.path.join(input_dir, f))
    return all(os.path.isfile(os.path.join(input_dir, p)) for p in (it.get("maps") or {}).values())


def resolve(input_dir, query, kind="model", style="any", prefer=None, min_score=None):
    """best local-or-remote match, fetched -> item (with `file` / `maps` relative to input/). Tries the next candidate
    when a download fails (Drive quota, network)."""
    if prefer:
        return fetch(input_dir, prefer, query=query)
    s = search(input_dir, query, kind=kind, style=style, limit=8)
    errors = list(s.get("errors") or [])
    # restricted licences (non-commercial / not stated) are only fetched by explicit id (prefer / fetch)
    good = [c for c in s["results"] if not c.get("restricted")
            and c["score"] >= (min_score if min_score is not None else (MIN_SCORE if kind == "model" else 1.0))]
    if not good:
        raise LookupError(f"no good {kind} match for '{query}'"
                          + (f"; closest: {', '.join(c['name'] for c in s['results'][:4])}" if s["results"] else "")
                          + ("; build it with build_model" if kind == "model" else ""))
    for cand in good:
        try:
            it = fetch(input_dir, cand["id"], query=query)
            return {**it, "candidates": [c["id"] for c in s["results"][:5]], "errors": errors}
        except Exception as e:
            errors.append(f"{cand['id']}: {e}")
    raise LookupError(f"nothing found for {kind} '{query}'" + (f" ({'; '.join(errors[:4])})" if errors else ""))


def list_items(input_dir, kind=None, source=None):
    if kind in KEPT:
        return kept(input_dir, kind)
    items = load_index(library_root(input_dir))["items"].values()
    return [it for it in items if (not kind or it.get("kind") == kind) and (not source or it.get("source") == source)]


# ------------------------------------------------------------------------------------------------- code models
def _slug(s):
    s = re.sub(r"[^a-z0-9]+", "_", str(s or "").lower()).strip("_")
    return s[:60] or "model"


CODEMODEL_FILES = ("model.json", "model.glb", "source.js", "source.py", "source.pipe", "source.json", "source.txt", "meta.json", "preview.png")
GLB_BACKENDS = {"sand3d": ("source.py", "sand3d (Apache-2.0)"), "bob": ("source.pipe", "Bob (MIT)"),  # 0.9.2 bob
                "blender": ("source.py", "Blender"), "human": ("source.json", "GNM (Google, Apache-2.0) and Blender"),  # 0.9.3
                "comfyui": ("source.json", "a ComfyUI workflow"), "file": ("source.txt", "a tool of the agent's choice")}


def _codemodel_backend(d):
    """the backend of the model in a codemodels/ folder, or None. 0.9.2: meta.json says which GLB backend built it"""
    if os.path.isfile(os.path.join(d, "model.glb")):
        try:
            with open(os.path.join(d, "meta.json"), encoding="utf-8") as f:
                b = json.load(f).get("backend")
        except (OSError, ValueError):
            b = None
        return b if b in GLB_BACKENDS else "sand3d"
    return "kit" if os.path.isfile(os.path.join(d, "model.json")) else None


PROGRAMS = {".py", ".js", ".mjs", ".pipe", ".json", ".txt"}
KEPT = {"code": ("code", (".py", ".js")), "workflow": ("workflows", (".json",))}  # kind -> (folder in the library, file types)
SHIPPED_CODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "code")


def code_folders(input_dir):
    """where use("<name>") looks: the user's library, then what ships with the plugin"""
    return [os.path.join(library_root(input_dir), "code"), SHIPPED_CODE]


def program(input_dir, d):
    """0.9.3 The program of a build_model op that does not carry it: `code_file` (a file on this computer), or the one the library
    keeps with the model `name`; then `edits` [{old, new}], each `old` standing there exactly once. -> (code, backend)"""
    backend = d.get("backend")
    if d.get("code_file"):
        path = os.path.expanduser(str(d["code_file"]))
        if not os.path.isabs(path) or os.path.splitext(path)[1].lower() not in PROGRAMS or not os.path.isfile(path):
            raise ValueError(f"code_file: an existing file with its full path, one of {' '.join(sorted(PROGRAMS))}: {path}")
    elif d.get("edits"):
        folder = os.path.join(library_root(input_dir), "codemodels", _slug(d.get("name") or ""))
        backend = _codemodel_backend(folder)
        if not backend:
            raise ValueError(f'edits: the library has no model "{d.get("name")}" to change; send code or code_file')
        path = os.path.join(folder, GLB_BACKENDS[backend][0] if backend in GLB_BACKENDS else "source.js")
    else:
        raise ValueError("build_model needs `code`, `code_file`, or `edits` of a model in the library (backend file: `file`)")
    with open(path, encoding="utf-8") as f:
        code = f.read()
    for e in d.get("edits") or []:
        n = code.count(str(e.get("old") or "")) if e.get("old") else 0
        if n != 1:
            raise ValueError(f"edits: this text stands {n} times in the program, it must be once: {str(e.get('old'))[:120]}")
        code = code.replace(str(e["old"]), str(e.get("new") or ""))
    return code, backend


def spec(input_dir, value):
    """0.9.3 What an op's `spec` means: a spec itself (with a "name" it is kept), or the name of one kept before"""
    if not value:
        return None
    folder = os.path.join(library_root(input_dir), "specs")
    if isinstance(value, str) and value.lstrip().startswith("{"):
        value = json.loads(value)
    if isinstance(value, dict):
        if value.get("name"):
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, _slug(value["name"]) + ".json"), "w", encoding="utf-8") as f:
                json.dump(value, f, ensure_ascii=False, indent=1)
        return value
    file = str(value) if str(value).endswith(".json") and os.path.isabs(str(value)) else os.path.join(folder, _slug(value) + ".json")
    if not os.path.isfile(file):
        there = sorted(f[:-5] for f in os.listdir(folder)) if os.path.isdir(folder) else []
        raise ValueError(f'spec: none named "{value}"; there is {", ".join(there) or "none yet"}. Give it once as an object with a "name"')
    with open(file, encoding="utf-8") as f:
        return json.load(f)


def keep(input_dir, d):
    """0.9.3 rt_library action "save": {kind: code | workflow, name, file | text, ext, replace} -> what search shows of it"""
    if d.get("kind") not in KEPT or not d.get("name"):
        raise ValueError('save: kind "code" or "workflow", a name, and file (full path) or text')
    where, types = KEPT[d["kind"]]
    text = str(d.get("text") or "")
    ext = str(d.get("ext") or types[0])
    if d.get("file"):
        text, ext = program(input_dir, {"code_file": d["file"]})[0], os.path.splitext(str(d["file"]))[1].lower()
    if ext not in types or not text.strip():
        raise ValueError(f"save: {d['kind']} is text in {' or '.join(types)}")
    if ext == ".json":
        from . import comfyui_build
        text = json.dumps(comfyui_build.graph(input_dir, text)[0], ensure_ascii=False, indent=1)  # says so when it is not in API format
    if ext == ".py":
        try:
            compile(text, d["name"], "exec")
        except SyntaxError as e:
            raise ValueError(f'save: not Python, {e} (JavaScript for the kit: ext ".js")') from None
    file = os.path.join(library_root(input_dir), where, _slug(d["name"]) + ext)
    if os.path.exists(file) and d.get("replace") is not True:
        raise ValueError(f"save: {os.path.basename(file)} exists; replace: true overwrites it")
    os.makedirs(os.path.dirname(file), exist_ok=True)
    with open(file, "w", encoding="utf-8") as f:
        f.write(text)
    return next(it for it in kept(input_dir, d["kind"]) if it["file"] == file)


def kept(input_dir, kind):
    """code for use() and workflows as library items; what a piece of code offers is read from the code itself"""
    where, types = KEPT[kind]
    out, seen = [], set()
    for folder in [os.path.join(library_root(input_dir), where)] + ([SHIPPED_CODE] if kind == "code" else []):
        for fn in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
            name, ext = os.path.splitext(fn)
            if ext not in types or fn in seen:
                continue
            seen.add(fn)
            file = os.path.join(folder, fn)
            it = {"id": f"{kind}:{name}", "kind": kind, "source": "RTVP" if folder == SHIPPED_CODE else "yours", "name": name, "file": file, "local": True}
            try:
                it.update(_offers(file, ext))
            except (OSError, ValueError, SyntaxError, KeyError, AttributeError) as e:  # one bad file must not hide the others
                it["notes"] = f"cannot be read: {e}"
            out.append(it)
    return out


def _offers(file, ext):
    import ast
    with open(file, encoding="utf-8") as f:
        text = f.read()
    if ext == ".json":
        return {"notes": "build_model backend comfyui; nodes: " + ", ".join(f"{i} {(n.get('_meta') or {}).get('title') or n['class_type']}" for i, n in json.loads(text).items())[:400]}
    if ext == ".js":
        return {"notes": text.strip().split("\n")[0].strip("/* ")[:300], "for": "kit"}
    t = ast.parse(text)
    fns = [f"{n.name}({ast.unparse(n.args)})" for n in t.body if isinstance(n, ast.FunctionDef) and not n.name.startswith("_")]
    fns += [n.name for n in t.body if isinstance(n, ast.ClassDef)]
    return {"notes": (ast.get_docstring(t) or "").strip()[:600], "offers": fns, "for": "blender" if "bpy" in text or "bmesh" in text else "sand3d, blender"}


def codemodel_slot(input_dir, name, backend, replace=False):
    """0.9.1 codemodels/<slug>/ for a build_model result -> (folder, backend of the model there now or None).

    Rebuilding a model under its name with the same backend replaces it (that is how a model gets fixed, and objects
    placed from it keep their file). A model of the other backend is replaced only with `replace`: its file goes away,
    so objects placed from it lose their model."""
    d = os.path.join(library_root(input_dir), "codemodels", _slug(name))
    old = _codemodel_backend(d)
    if old and old != backend and not replace:
        raise ValueError(f'the library already has a {old} model named "{name}" (codemodels/{_slug(name)}): pass replace:true to '
                         f'replace it with this {backend} model (objects placed from it lose their model), or use another name')
    return d, old


def save_codemodel(input_dir, name, model_json=None, source="", meta=None, preview_png=None, glb_file=None, replace=False,
                   backend=None):
    """build_model result -> library/codemodels/<slug>/: model.json (kit: THREE.ObjectLoader JSON) or model.glb (the
    other backends, `backend`: `glb_file`, the build under input/3d_assets/generated/, moved here), source.js / source.py /
    source.pipe / source.json, meta.json, preview.png.
    0.9.1: the files it replaces move to .prev/ (one generation back). -> (library item, backend replaced or None)"""
    import base64
    backend = (backend if backend in GLB_BACKENDS else "sand3d") if glb_file else "kit"
    src = None
    if glb_file:  # a path from the page: only a GLB build_model wrote to generated/
        gen = os.path.realpath(os.path.join(input_dir, "3d_assets", "generated"))
        src = os.path.realpath(os.path.join(input_dir, str(glb_file)))
        if os.path.dirname(src) != gen or not src.endswith(".glb") or not os.path.isfile(src):
            raise ValueError(f"glb_file must be a GLB build_model wrote to 3d_assets/generated/: {glb_file}")
    elif not isinstance(model_json, dict):
        raise ValueError("model (Object3D JSON) or glb_file required")
    d, old = codemodel_slot(input_dir, name, backend, replace)
    root = library_root(input_dir)
    if old:
        prev = os.path.join(d, ".prev")
        shutil.rmtree(prev, ignore_errors=True)
        os.makedirs(prev)
        for fn in CODEMODEL_FILES:
            if os.path.isfile(os.path.join(d, fn)):
                os.replace(os.path.join(d, fn), os.path.join(prev, fn))
    os.makedirs(d, exist_ok=True)
    model = os.path.join(d, "model.glb" if glb_file else "model.json")
    if glb_file:
        shutil.move(src, model)
    else:
        with open(model, "w", encoding="utf-8") as f:
            json.dump(model_json, f, separators=(",", ":"))
    with open(os.path.join(d, GLB_BACKENDS[backend][0] if glb_file else "source.js"), "w", encoding="utf-8") as f:
        f.write(source or "")
    meta = {**(meta or {}), "backend": backend}
    with open(os.path.join(d, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    prev_png = None
    if isinstance(preview_png, str) and preview_png.startswith("data:image"):
        prev_png = os.path.join(d, "preview.png")
        with open(prev_png, "wb") as f:
            f.write(base64.b64decode(preview_png.split(",", 1)[1]))
    by = "RT 3D VP build_model" + (f" ({backend})" if glb_file else "")
    licence = meta.get("license") or ("not stated" if backend in ("file", "comfyui") else "own work")
    it = _item(input_dir, id=f"code:{_slug(name)}", kind="model", source="code", name=name, file=_rel(input_dir, model),
               tags=list(meta.get("tags") or []) + _tokens(name), category=meta.get("category", ""), license=licence,
               author=by, dims_m=meta.get("dims_m"), preview=_rel(input_dir, prev_png) if prev_png else None,
               extra={"backend": backend})
    _log_license(root, {"id": it["id"], "file": it["file"], "title": name, "author": f"built in RT 3D VP Studio ({by})",
                        "source": meta.get("made_from") or "own work", "license": licence, "date": time.strftime("%Y-%m-%d"),
                        **({"notes": "made with " + GLB_BACKENDS[backend][1]} if glb_file else {})})
    _put_item(root, it)
    return it, old


# vehicles are scaled by length (stylized packs have toy-like proportions; height alone makes a car 2.8 m long)
CATEGORY_LENGTHS = {"car": 4.5, "sedan": 4.7, "taxi": 4.7, "police": 4.8, "suv": 4.8, "van": 5.1, "pickup": 5.4,
                    "truck": 7.5, "firetruck": 9.0, "garbage": 8.0, "bus": 12.0, "ambulance": 6.0, "tractor": 4.2,
                    "bicycle": 1.75, "motorcycle": 2.1, "boat": 5.5, "yacht": 14.0, "ship": 40.0, "tram": 24.0,
                    "train": 20.0, "locomotive": 18.0, "wagon": 16.0, "sofa": 2.1, "couch": 2.1, "bed": 2.1}


def category_length(name_or_tags):
    toks = [_singular(t) for t in (_tokens(name_or_tags) if isinstance(name_or_tags, str) else name_or_tags)]
    for t in reversed(toks):
        if t in CATEGORY_LENGTHS:
            return CATEGORY_LENGTHS[t]
        if t in CATEGORY_HEIGHTS:
            return None
    return None


def category_height(name_or_tags):
    """typical real height (m) for a name like 'red pickup truck', or None"""
    toks = [_singular(t) for t in (_tokens(name_or_tags) if isinstance(name_or_tags, str) else name_or_tags)]
    for t in reversed(toks):  # the head noun is usually last: "coffee cup", "pickup truck"
        if t in CATEGORY_HEIGHTS:
            return CATEGORY_HEIGHTS[t]
    return None


# ------------------------------------------------------------------------------------------------- generated files
def save_generated(input_dir, name, data):
    """world generators (terrain / room / street / scatter) -> input/3d_assets/generated/<slug>_<hash>.json; returns the
    path relative to input/ (loaded like any model file, so it is saved with the project)"""
    import hashlib
    raw = json.dumps(data, separators=(",", ":")).encode("utf-8")
    h = hashlib.sha1(raw).hexdigest()[:10]
    d = os.path.join(input_dir, "3d_assets", "generated")
    os.makedirs(d, exist_ok=True)
    fn = os.path.join(d, f"{_slug(name)}_{h}.json")
    if not os.path.isfile(fn):
        with open(fn + ".tmp", "wb") as f:
            f.write(raw)
        os.replace(fn + ".tmp", fn)
    return _rel(input_dir, fn)


def routes(host):
    """/rt_3d_vp/library/* for both hosts (server_core.build_route_table)."""
    import asyncio
    from aiohttp import web

    def run(fn, *a, **k):
        return asyncio.get_running_loop().run_in_executor(None, lambda: fn(*a, **k))

    async def _body(request):
        try:
            d = await request.json()
            return d if isinstance(d, dict) else {}
        except Exception:
            return {}

    def _err(e, status=400):
        return web.json_response({"status": "error", "message": str(e)}, status=status)

    async def api_search(request):
        q = request.query
        try:
            res = await run(search, host.input_dir(), q.get("q") or q.get("query") or "", kind=q.get("kind") or "model",
                            style=q.get("style") or "any", limit=int(q.get("limit") or 12), online=q.get("online") != "0")
            return web.json_response({"status": "ok", **res})
        except Exception as e:
            return _err(e)

    async def api_resolve(request):
        d = await _body(request)
        kind = d.get("kind") or "model"
        try:
            it = await run(resolve, host.input_dir(), d.get("query") or d.get("q") or "", kind=kind, style=d.get("style") or "any",
                           prefer=d.get("asset") or None, min_score=d.get("min_score"))
            q = d.get("query") or it.get("name") or ""
            return web.json_response({"status": "ok", "item": it, "category_height": category_height(q) or category_height(it.get("name", "")),
                                      "category_length": category_length(q) or category_length(it.get("name", ""))})
        except LookupError as e:
            return web.json_response({"status": "not_found", "message": str(e)})
        except Exception as e:
            return _err(e)

    async def api_fetch(request):
        d = await _body(request)
        try:
            it = await run(fetch, host.input_dir(), d.get("asset") or d.get("id") or "", query=d.get("query"))
            return web.json_response({"status": "ok", "item": it})
        except Exception as e:
            return _err(e)

    async def api_list(request):
        q = request.query
        items = list_items(host.input_dir(), kind=q.get("kind") or None, source=q.get("source") or None)
        return web.json_response({"status": "ok", "root": library_root(host.input_dir()), "count": len(items), "items": items})

    async def api_save_model(request):
        """build_model result -> library: {name, model (kit JSON) | glb_file (+ backend: one of GLB_BACKENDS), source, meta, preview, replace}
        -> {item, replaced: the backend of the model it replaced (its files are in .prev/) or null}"""
        d = await _body(request)
        try:
            it, old = await run(save_codemodel, host.input_dir(), d.get("name") or "model", d.get("model"), source=d.get("source") or "",
                                meta=d.get("meta") or {}, preview_png=d.get("preview"), glb_file=d.get("glb_file"),
                                replace=d.get("replace") is True, backend=d.get("backend"))
            return web.json_response({"status": "ok", "item": it, "replaced": old})
        except Exception as e:
            return _err(e)

    def api_build(backend):
        """build_model's server-side backends, "sand3d" (0.8.8, Python), "bob" (0.9.2, Bob script), "blender" (Python) and
        "human" (a person's specification, 0.9.3): {name, code, human, save, replace} -> {file: the GLB in generated/,
        report (bob: its checks per part; blender / human: parts, warnings, measurements)}.
        0.9.1: the page previews it, then save_model moves it into the library; with save the name is checked first,
        so a clash does not wait for the program."""
        async def handler(request):
            import importlib
            mod = importlib.import_module(f".{backend}_build", __package__)
            d = await _body(request)
            try:
                code = str(d.get("code") or "")
                if not code.strip() and backend != "file":
                    raise ValueError(f"code ({backend} program) required")
                name = d.get("name") or "model"
                if d.get("save") is not False:
                    codemodel_slot(host.input_dir(), name, backend, d.get("replace") is True)
                from . import file_build
                res = await run(mod.build, host.input_dir(), name, code, d.get("human"), await run(spec, host.input_dir(), d.get("spec")), d)
                res = await run(file_build.finish, host.input_dir(), res, backend)
                return web.json_response({"status": "ok", **res})
            except Exception as e:
                return _err(e)
        return handler

    async def api_human(request):
        """0.9.3 for kit code: {human: the name of a build_model "human" model, or a specification; spec} -> {sheet: the person's measurements, spec}"""
        from . import human_build
        try:
            d = await _body(request)
            sheet = await run(human_build.sheet, host.input_dir(), d["human"]) if d.get("human") else None
            return web.json_response({"status": "ok", "sheet": sheet, "spec": await run(spec, host.input_dir(), d.get("spec"))})
        except Exception as e:
            return _err(e)

    async def api_program(request):
        """0.9.3 {name, code_file | edits, backend} -> {code, backend}; {use: [names]} -> {code: {name: text}} what kit code asks for with use()"""
        from . import program_tools
        try:
            d = await _body(request)
            if d.get("use"):
                code = {}
                for n in d["use"]:
                    with open(program_tools.find(code_folders(host.input_dir()), n, ".js"), encoding="utf-8") as f:
                        code[n] = f.read()
                return web.json_response({"status": "ok", "code": code})
            code, backend = await run(program, host.input_dir(), d)
            return web.json_response({"status": "ok", "code": code, "backend": backend})
        except Exception as e:
            return _err(e)

    async def api_keep(request):
        try:
            return web.json_response({"status": "ok", "item": await run(keep, host.input_dir(), await _body(request))})
        except Exception as e:
            return _err(e)

    async def api_render_flipbook(request):
        """0.9.2 add_flipbook with `project`: {project: a library id (tsubunova:<id>, fetched first) or a .tsubunova.json
        below input/3d_assets/scenes/flipbook/, name, options} -> {file: Atlas.json for the flipbook module, manifest}.
        Rendered by the user's own TsubuNova (tsubunova_render.py)."""
        from . import tsubunova_render as tn
        d = await _body(request)
        try:
            project = str(d.get("project") or "").strip()
            if not project:
                raise ValueError("project (library id tsubunova:<id>, or a .tsubunova.json below 3d_assets/scenes/flipbook/) required")
            if ":" in project and not os.path.isabs(project):
                project = (await run(fetch, host.input_dir(), project))["file"]
            else:
                project = os.path.join("3d_assets", "scenes", "flipbook", project)
            res = await run(tn.render, host.input_dir(), project, d.get("name"), d.get("options"))
            return web.json_response({"status": "ok", **res})
        except Exception as e:
            return _err(e)

    async def api_save_generated(request):
        d = await _body(request)
        try:
            if not isinstance(d.get("data"), dict):
                raise ValueError("data (JSON object) required")
            rel = await run(save_generated, host.input_dir(), d.get("name") or "generated", d["data"])
            return web.json_response({"status": "ok", "file": rel})
        except Exception as e:
            return _err(e)

    return [
        ("GET", "/rt_3d_vp/library/search", api_search),
        ("POST", "/rt_3d_vp/library/resolve", api_resolve),
        ("POST", "/rt_3d_vp/library/fetch", api_fetch),
        ("GET", "/rt_3d_vp/library/list", api_list),
        ("POST", "/rt_3d_vp/library/save_model", api_save_model),
        ("POST", "/rt_3d_vp/library/save_generated", api_save_generated),
        *[("POST", f"/rt_3d_vp/library/build_{b}", api_build(b)) for b in GLB_BACKENDS],
        ("POST", "/rt_3d_vp/library/program", api_program),
        ("POST", "/rt_3d_vp/library/keep", api_keep),
        ("POST", "/rt_3d_vp/library/human", api_human),
        ("POST", "/rt_3d_vp/library/render_flipbook", api_render_flipbook),
    ]
