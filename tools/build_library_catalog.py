"""Rebuild rt_vp/data/library_catalog.json: model names inside the Kenney 3D packs and Quaternius packs the asset
library knows (rt_vp/asset_library.py KENNEY_PACKS / QUATERNIUS_PACKS), so search can find single models before a
pack is downloaded. Kenney zips go to a temp folder and are deleted; Quaternius folders are only listed (no download).

    python3 tools/build_library_catalog.py [--only kenney|quaternius]
"""
import json
import os
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from rt_vp import asset_library as al  # noqa: E402

OUT = os.path.join(os.path.dirname(HERE), "rt_vp", "data", "library_catalog.json")


def kenney(cat):
    import re
    for slug in al.KENNEY_PACKS:
        if slug in cat["kenney"]:
            continue
        try:
            h = al._Http()
            page = f"https://kenney.nl/assets/{slug}"
            html = h.get(page).decode("utf-8", "replace")
            m = re.search(r"data-download-id='([0-9a-f]+)'", html)
            link = json.loads(h.get(f"https://kenney.nl/download-link/{m.group(1)}", headers={"Referer": page}).decode("utf-8"))
            with tempfile.TemporaryDirectory() as tmp:
                zp = h.download(link["url"], os.path.join(tmp, "p.zip"), headers={"Referer": page}, max_bytes=600 << 20)
                with zipfile.ZipFile(zp) as z:
                    names = z.namelist()
            glbs = [n for n in names if n.lower().endswith(".glb") and "glb format" in n.lower()] or [n for n in names if n.lower().endswith(".glb")]
            cat["kenney"][slug] = sorted({os.path.splitext(os.path.basename(n))[0] for n in glbs})
            print(f"kenney {slug}: {len(cat['kenney'][slug])}", flush=True)
        except Exception as e:
            print(f"kenney {slug}: FAILED {e}", flush=True)
        save(cat)


def quaternius(cat):
    for slug in al.QUATERNIUS_PACKS:
        if slug in cat["quaternius"]:
            continue
        try:
            with tempfile.TemporaryDirectory() as tmp:
                lst = al._quaternius_list(tmp, slug)
            cat["quaternius"][slug] = sorted({m["name"] for m in lst["models"]})
            print(f"quaternius {slug}: {len(cat['quaternius'][slug])} ({lst['format']})", flush=True)
        except Exception as e:
            print(f"quaternius {slug}: FAILED {e}", flush=True)
        save(cat)


def save(cat):
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(cat, f, indent=0, sort_keys=True)


if __name__ == "__main__":
    cat = {"kenney": {}, "quaternius": {}}
    if os.path.isfile(OUT):
        cat.update(json.load(open(OUT, encoding="utf-8")))
    only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
    if only in (None, "quaternius"):
        quaternius(cat)
    if only in (None, "kenney"):
        kenney(cat)
    save(cat)
