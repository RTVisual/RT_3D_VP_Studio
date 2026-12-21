#!/usr/bin/env python3
"""RT 3D VP Studio — three.js vendor modules (docs/THREEJS_UPGRADE.md).

The editor loads three.js as ES modules from vendor_modules/<build>/ (r187.0 default, r186.1 fallback). Each build is
pinned to an npm tarball (sha512 integrity) and every file to a sha256 in its MANIFEST.json. Running this script
verifies all builds, restores missing or modified files from the pinned tarball, and regenerates the patched copies
(THREE_MODULE_PATCHES). The plugin runs the same check quietly at startup.

    python download_vendor.py

The tarballs come from registry.npmjs.org; set RTVP_NPM_REGISTRY to use a mirror instead (for example
https://registry.npmmirror.com). Every file is still checked against the pinned integrity / sha256, so a mirror cannot
change what gets installed.
"""

import os
import urllib.request

NPM_REGISTRY = "https://registry.npmjs.org"
MIRROR_HINT = "RTVP_NPM_REGISTRY=https://registry.npmmirror.com"  # what the error messages suggest


def _url(u):
    """npm tarball URL, rewritten to RTVP_NPM_REGISTRY when set (same /<pkg>/-/<file>.tgz layout on mirrors)."""
    mirror = os.environ.get("RTVP_NPM_REGISTRY", "").strip().rstrip("/")
    return mirror + u[len(NPM_REGISTRY):] if mirror and u.startswith(NPM_REGISTRY + "/") else u

# ---------------------------------------------------------------------------------------------------------------
# three.js ES-module builds (U0; r187 default since U4), pinned by npm integrity, kept OUTSIDE web/
# (ComfyUI auto-imports web/**/*.js into its own page; bare `import "three"` would fail there). Served by the
# /rt_3d_vp/vendor/ route. The file list lives in vendor_modules/<name>/MANIFEST.json (sha256 per file).
DEFAULT_THREE_MODULES = "three-r187.0"
THREE_MODULE_SETS = {
    "three-r187.0": {
        "tarball": "https://registry.npmjs.org/three/-/three-0.187.0.tgz",
        "integrity": "sha512-Qiu7R+Cmh8CstZsY1uJOSWnVlfo7ZtNLV7mF8Jltk3LB3AtDu9cRZlcnRKkAk8Y4z6KKw35z7Y7Urd7jWY8etA==",
    },
    # U5b path tracing (WebGL path only; loaded on demand by render_quality.js)
    "three-gpu-pathtracer-0.0.28": {
        "tarball": "https://registry.npmjs.org/three-gpu-pathtracer/-/three-gpu-pathtracer-0.0.28.tgz",
        "integrity": "sha512-Ybfa6qpRIU2QP4EXQJaawYZzVN4raSFqsr9qhXXVSiCi59fjef0pyyXztYYWqAnX7bweKmD70p2xMEWehl019A==",
    },
    "three-mesh-bvh-0.9.18": {
        "tarball": "https://registry.npmjs.org/three-mesh-bvh/-/three-mesh-bvh-0.9.18.tgz",
        "integrity": "sha512-S76hOBnsSG4jsuEyCu98K63klONG4NwJANabPY1LUD5l7oUgu2xtKC0IwnX/XyPzo4YZ1D7ZU+gHVA479UdQmA==",
    },
    # 0.8.3: pmndrs postprocessing — the post chain (quality.post, web/js/post_chain.js)
    # 0.8.7: 6.39.6 (peer three < 0.188, so r187 is in range); vs 6.39.5 only TextureEffect changed, which RT never uses
    "postprocessing-6.39.6": {
        "tarball": "https://registry.npmjs.org/postprocessing/-/postprocessing-6.39.6.tgz",
        "integrity": "sha512-HIVhnU8R9tF2YBMXOF2x+TKt3ia+caSHGsycSqrfkd426vH/jwm7w19YQCWsA8jMQJXvAsniLYMiJaNugxUFtA==",
    },
    # 0.8.5: N8AO ambient occlusion and three.quarks particles (+ its core)
    "n8ao-2.1.0": {
        "tarball": "https://registry.npmjs.org/n8ao/-/n8ao-2.1.0.tgz",
        "integrity": "sha512-b/L5N7QiwNqI4nE3larcZ5PVkUiy5zHjYC5u7nMC9z3w3t2eGkiSDAUcQlcDar2ZQ9W4ZiiHpcZ3QX1tf1Vsbw==",
    },
    "three.quarks-0.18.0": {
        "tarball": "https://registry.npmjs.org/three.quarks/-/three.quarks-0.18.0.tgz",
        "integrity": "sha512-Pp7TUHyIA6esrV/YVDma5dLn1lfGNd8rGW2usk9lRNZ7kRTT9aUlfVulwYhlHwHgwEWNL3ONQULK5XeMfTthHA==",
    },
    "quarks.core-0.18.0": {
        "tarball": "https://registry.npmjs.org/quarks.core/-/quarks.core-0.18.0.tgz",
        "integrity": "sha512-DxhGxsGLykIffHy74YZjcQOVRk09eB/1o+9DPiQveyAonpwIzpUu80EtwfZTjBVf9DvM0f8qLSXAjRqXKJ9IIQ==",
    },
    # 0.8.7: a three.js dev build, opt-in per project (render_profile.three = "r188dev"; r187 stays the default): the
    # commit Codevember 2026 pages pin (lightMapNode, receivedShadowNode and other post-r187 TSL). Not on npm: each file
    # comes from the commit itself and is checked against its sha256 in MANIFEST.json (no tarball integrity).
    # 0.9.1: 4d1bdeb (2026-12-16, adds LightProbeGridVoxelBaker). Pin an "Updated builds." commit only: on other dev
    # commits examples/jsm can be newer than build/ (tests/regress/three_build_exports_check.mjs catches that).
    "three-r188dev": {
        "files_base": "https://raw.githubusercontent.com/mrdoob/three.js/4d1bdebc743ea8ff94b323fa8d155ea94fc87074/",
        # opt-in per project: the startup check skips it (526 single files); fetched by download_vendor.py, or when a
        # page first asks for the build (0.9.2, server_core.ensure_optional_vendor)
        "optional": True,
    },
    # 0.8.9: Gaussian splats (web/js/splat_backends.js): Spark on the WebGL2 renderer, Radix on the WebGPU renderer
    "spark-2.4.0": {
        "tarball": "https://registry.npmjs.org/@sparkjsdev/spark/-/spark-2.4.0.tgz",
        "integrity": "sha512-aUjgBfhwDRcF3nUwiAD6Nh7IwvxEmW9liz2qrAXIm2BlPYBmn81QbXIpGFLBSr/o0TKGvEXbNIsKujgPGV/7QQ==",
    },
    # Not on npm in a form r187 accepts: built from this commit by tools/build_radix_vendor.sh, files kept in git
    "radix-86e8b40": {
        "build": "tools/build_radix_vendor.sh",
    },
    "three-r186.1": {
        "tarball": "https://registry.npmjs.org/three/-/three-0.186.1.tgz",
        "integrity": "sha512-blFeqb49wRCSGUGj7gtpfnSGHy2lwDk94RhUmS1c/hTby70kvChbWpkJ4Pm1390LqzzvTmzgXKHPEafJwCb8jA==",
    },
}


def ensure_three_modules(name=DEFAULT_THREE_MODULES, log=print):
    """Verify vendor_modules/<name>/ against its MANIFEST; re-fetch from the pinned npm tarball if needed."""
    import base64
    import hashlib
    import io
    import json
    import tarfile
    script_dir = os.path.dirname(os.path.abspath(__file__))
    dst = os.path.join(script_dir, "vendor_modules", name)
    man_path = os.path.join(dst, "MANIFEST.json")
    if not os.path.isfile(man_path):
        log(f"[✗] {man_path} missing — cannot know which files to install")
        return False
    manifest = json.load(open(man_path, encoding="utf-8"))
    bad = []
    for f, h in manifest["files"].items():
        p = os.path.join(dst, f)
        data = open(p, "rb").read() if os.path.isfile(p) else None
        if data is not None and hashlib.sha256(data).hexdigest() != h and b"\r\n" in data:
            # Git for Windows (core.autocrlf) checks text out with CRLF: the pinned file is the LF one
            lf = data.replace(b"\r\n", b"\n")
            if hashlib.sha256(lf).hexdigest() == h:
                with open(p, "wb") as fh:
                    fh.write(lf)
                data = lf
        if data is None or hashlib.sha256(data).hexdigest() != h:
            bad.append(f)
    if not bad:
        log(f"[✓] {name}: {len(manifest['files'])} files verified")
        return True
    spec = THREE_MODULE_SETS[name]
    if "build" in spec:
        log(f"[✗] {name}: {len(bad)} files missing/changed; restore them from git or rebuild with {spec['build']}")
        return False
    if "files_base" in spec:
        log(f"[-] {name}: {len(bad)} files missing/changed, downloading from {spec['files_base']} ...")
        from concurrent.futures import ThreadPoolExecutor

        def get(f):
            req = urllib.request.Request(spec["files_base"] + f, headers={"User-Agent": "rt-3d-vp-vendor"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                return f, resp.read()
        try:
            with ThreadPoolExecutor(8) as pool:  # some 500 single files: one at a time takes minutes
                got = list(pool.map(get, bad))
        except OSError as e:
            log(f"[✗] {name}: download failed ({e})")
            return False
        for f, content in got:
            if hashlib.sha256(content).hexdigest() != manifest["files"][f]:
                log(f"[✗] {f}: sha256 differs from MANIFEST — refusing")
                return False
        for f, content in got:
            os.makedirs(os.path.dirname(os.path.join(dst, f)), exist_ok=True)
            with open(os.path.join(dst, f), "wb") as fh:
                fh.write(content)
        log(f"[✓] {name}: restored {len(bad)} files")
        return True
    url = _url(spec["tarball"])
    log(f"[-] {name}: {len(bad)} files missing/changed, downloading {url} ...")
    req = urllib.request.Request(url, headers={"User-Agent": "rt-3d-vp-vendor"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = resp.read()
    except OSError as e:  # URLError, timeouts, connection resets: report, never a traceback in a startup thread
        log(f"[✗] {name}: download failed ({e}); behind a slow or blocked network set {MIRROR_HINT} and retry")
        return False
    algo, b64 = spec["integrity"].split("-", 1)
    if base64.b64encode(hashlib.new(algo, data).digest()).decode() != b64:
        log("[✗] tarball integrity mismatch — refusing to install")
        return False
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        for f in bad:
            member = t.getmember("package/" + f)
            content = t.extractfile(member).read()
            if hashlib.sha256(content).hexdigest() != manifest["files"][f]:
                log(f"[✗] {f}: sha256 differs from MANIFEST — refusing")
                return False
            os.makedirs(os.path.dirname(os.path.join(dst, f)), exist_ok=True)
            with open(os.path.join(dst, f), "wb") as fh:
                fh.write(content)
    log(f"[✓] {name}: restored {len(bad)} files")
    return True


# Patched copies of pristine vendor files (pristine files stay byte-identical to the npm tarball / MANIFEST).
# Each patch is an exact replacement that must match once, otherwise generation fails (never silently skipped).
_FBX_PATCHES = [
    {
        # U1: r128's FBXLoader created OrthographicCamera for FBX orthographic cameras; r186 replaces them with
        # an empty Object3D ("not supported yet"), so FBX-embedded ortho cameras vanished from the stage.
        "src": "examples/jsm/loaders/FBXLoader.js",
        "dst": "examples/jsm/loaders/FBXLoader.rtvp.js",
        "edits": [
            ("\tObject3D,\n\tPerspectiveCamera,\n", "\tObject3D,\n\tOrthographicCamera,\n\tPerspectiveCamera,\n"),
            ("\t\t\t\tcase 1: // Orthographic\n"
             "\t\t\t\t\tconsole.warn( 'THREE.FBXLoader: Orthographic cameras not supported yet.' );\n"
             "\t\t\t\t\tmodel = new Object3D();\n",
             "\t\t\t\tcase 1: // Orthographic (RT 3D VP patch: restored from r128)\n"
             "\t\t\t\t\tmodel = new OrthographicCamera( - width / 2, width / 2, height / 2, - height / 2, nearClippingPlane, farClippingPlane );\n"),
            # U1: r184+ rotates Z-up files to Y-up at the root; r128 did not, and the editor adopts the loader's
            # root rotation for freshly imported models (Z-up characters lay flat in r128). Opt-out switch so
            # the r128 compat profile keeps old behaviour: FBXLoader.rtvpAutoZUp = false.
            ("\t\t\tif ( upAxis === 2 ) {\n",
             "\t\t\tif ( upAxis === 2 && FBXLoader.rtvpAutoZUp !== false ) { // RT 3D VP patch: switchable\n"),
        ],
    },
]
# 0.9: backport of r188's FBXLoader change: compressed arrays inflate into a buffer of the size their header gives
# (fflate otherwise regrows its output; ~2/3 of parsing the 6.5 MB UAL1 character, 540 ms). Same bytes out.
_FBX_INFLATE_BACKPORT = (
    "\t\t\t\tconst data = unzlibSync( new Uint8Array( reader.getArrayBuffer( compressedLength ) ) );\n",
    "\t\t\t\tconst elementSize = ( type === 'b' || type === 'c' ) ? 1 : ( type === 'f' || type === 'i' ) ? 4 : 8;\n\n"
    "\t\t\t\tconst compressed = new Uint8Array( reader.getArrayBuffer( compressedLength ) );\n"
    "\t\t\t\tconst out = new Uint8Array( arrayLength * elementSize );\n\n"
    "\t\t\t\tconst data = unzlibSync( compressed, { out } ); // RT 3D VP patch: backport from r188\n",
)
THREE_MODULE_PATCHES = {
    name: _FBX_PATCHES if name >= "three-r188" else [{**_FBX_PATCHES[0], "edits": _FBX_PATCHES[0]["edits"] + [_FBX_INFLATE_BACKPORT]}]
    for name in THREE_MODULE_SETS if name.startswith("three-r")
}


def apply_three_patches(name=DEFAULT_THREE_MODULES, log=print):
    """Regenerate patched copies from the verified pristine files; returns True when all patches applied."""
    import hashlib
    import json
    script_dir = os.path.dirname(os.path.abspath(__file__))
    base = os.path.join(script_dir, "vendor_modules", name)
    man_path = os.path.join(base, "MANIFEST.json")
    manifest = json.load(open(man_path, encoding="utf-8"))
    patched = {}
    for patch in THREE_MODULE_PATCHES.get(name, []):
        text = open(os.path.join(base, patch["src"]), encoding="utf-8").read()
        for old, new in patch["edits"]:
            n = text.count(old)
            if n != 1:
                log(f"[✗] patch for {patch['src']}: anchor found {n} times (expected 1): {old[:60]!r}")
                return False
            text = text.replace(old, new)
        header = f"/* RT 3D VP Studio: patched copy of {patch['src']} (see download_vendor.THREE_MODULE_PATCHES) */\n"
        out = os.path.join(base, patch["dst"])
        with open(out, "w", encoding="utf-8", newline="\n") as f:
            f.write(header + text)
        patched[patch["dst"]] = {"from": patch["src"], "sha256": hashlib.sha256((header + text).encode("utf-8")).hexdigest()}
        log(f"[✓] patched {patch['dst']}")
    manifest["patched"] = patched
    # MANIFEST.json is tracked by git with no line-ending conversion (.gitattributes: vendor_modules/** -text): written
    # with LF and only when it changed, else a Windows checkout shows it modified (CRLF) and `git pull` refuses
    data = json.dumps(manifest, indent=1).encode("utf-8")
    with open(man_path, "rb") as f:
        same = f.read() == data
    if not same:
        with open(man_path, "wb") as f:
            f.write(data)
    return True


def ensure_all(log=print, optional=False, repatch=False):
    """Verify every module set (the opt-in ones only with optional=True), restore what is missing and re-patch
    (always with repatch=True, as the script does).
    -> {"failed": [names], "restored": [names]}. Never raises."""
    failed, restored, net = [], [], []
    for name, spec in THREE_MODULE_SETS.items():
        if spec.get("optional") and not optional:
            continue
        ok, got, no_net = ensure_set(name, log=log, repatch=repatch)
        if got:
            restored.append(name)
        if not ok:
            failed.append(name)
            if no_net:
                net.append(name)
    return {"failed": failed, "restored": restored, "net": net}


def ensure_set(name, log=print, repatch=False):
    """One module set: verify, restore what is missing or changed, re-patch.
    -> (ok, something was restored, it failed on the download). Never raises.
    The opt-in sets are checked with this when a page first asks for one (rt_vp/server_core.py)."""
    import json
    try:
        base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor_modules", name)
        msgs = []
        ok = ensure_three_modules(name, log=lambda m: (msgs.append(m), log(m)))
        patched = json.load(open(os.path.join(base, "MANIFEST.json"), encoding="utf-8")).get("patched", {})
        stale = [d for d in patched if not os.path.isfile(os.path.join(base, d))]
        got = any("restored" in m for m in msgs)
        if ok and (repatch or stale or got):
            ok = apply_three_patches(name, log=log)
        return ok, got, not ok and any("download failed" in m for m in msgs)
    except Exception as e:
        log(f"[✗] {name}: check failed: {e}")
        return False, False, False


def ensure_three_modules_quiet():
    """Startup check (plugin __init__): verify every module set, restore and re-patch silently when needed; only
    problems are printed."""
    res = ensure_all(log=lambda m: print(f"[RT 3D VP Studio] three.js modules {m}") if m.startswith("[✗]") else None)
    if res["failed"]:
        print(f"[RT 3D VP Studio] front-end libraries incomplete ({', '.join(res['failed'])}): run download_vendor.py "
              f"in the plugin folder" + (f"; if npm cannot be reached, set {MIRROR_HINT} first" if res["net"] else ""))
    return res


if __name__ == "__main__":
    _res = ensure_all(optional=True, repatch=True)
    ok = not _res["failed"]
    print("[*] three.js 依赖已就绪，可完全离线运行" if ok else
          f"[✗] three.js 依赖不完整（{', '.join(_res['failed'])}），见上方日志" +
          (f"；连不上 npm 时可先设置环境变量 {MIRROR_HINT} 再运行" if _res["net"] else ""))
    raise SystemExit(0 if ok else 1)
