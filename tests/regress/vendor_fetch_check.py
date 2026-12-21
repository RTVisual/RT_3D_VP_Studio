#!/usr/bin/env python3
"""Front-end libraries left out of git (download_vendor.py) are fetched by the standalone studio too, through a mirror
when RTVP_NPM_REGISTRY is set, and a failure is reported instead of raised. No internet needed: a local server is the
"mirror".

  1. RTVP_NPM_REGISTRY rewrites the npm tarball URL (other URLs untouched)
  2. a mirror serving a different tarball is refused by the pinned integrity; nothing is written
  3. an unreachable mirror: ensure_all reports the set as failed, no exception
     3b. a set checked out with CRLF (Git for Windows) is repaired; a missing built file gets no mirror hint
  4. the studio checks at startup and reports it in /rt_3d_vp/standalone/info (state done, nothing failed here)
  5. re-patching (every run of the script) leaves the tracked MANIFEST.json and the patched copies byte-identical,
     also with Windows text-mode writes (LF -> CRLF, simulated): a CRLF MANIFEST made `git pull` refuse on Windows
  6. an opt-in build (three r188dev: skipped by the startup checks) is completed when a page first asks for it
     (server_core.ensure_optional_vendor): missing files and files of an older pin are fetched and verified, a file
     that does not match its sha256 is refused and nothing is written, a build that is not opt-in is left alone.
     A stand-in build fetched from file:// here. Without this a project on r188dev failed on a machine that never ran
     download_vendor.py: "Failed to fetch dynamically imported module" for a scene module importing a missing addon
     6b. files of a build that could not be completed are served without caching, a complete build as immutable, and
     the "@<pin>/" URL segment may hold a dot. A machine with files of the older pin served them as immutable under
     the new pin's URLs: after the files were repaired the browser still had the old ones ("does not provide an
     export named 'evaluateGridIrradiance'"), so the pin segment was bumped

    python3 tests/regress/vendor_fetch_check.py
"""
import http.server
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def load(path):
    spec = importlib.util.spec_from_file_location("dv_copy", path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def check_repatch_keeps_bytes():
    """5: apply_three_patches as on Windows: a text-mode write without newline= turns LF into CRLF there."""
    import builtins
    dv = load(os.path.join(PLUGIN, "download_vendor.py"))

    def win_open(file, mode="r", *a, **kw):
        if "b" not in mode and any(c in mode for c in "wax") and kw.get("newline") is None and len(a) < 4:
            kw["newline"] = "\r\n"
        return builtins.open(file, mode, *a, **kw)

    dv.open = win_open  # shadows the builtin inside download_vendor only
    for name in dv.THREE_MODULE_SETS:
        base = os.path.join(PLUGIN, "vendor_modules", name)
        man = os.path.join(base, "MANIFEST.json")
        if not os.path.isfile(man):
            continue
        before = open(man, "rb").read()
        try:
            ok = dv.apply_three_patches(name, log=lambda m: None)
            after = open(man, "rb").read()
            patched = json.loads(after).get("patched", {})
            crlf = [k for k in patched if b"\r\n" in open(os.path.join(base, k), "rb").read()]
        finally:
            if open(man, "rb").read() != before:
                open(man, "wb").write(before)
        check(f"{name}: re-patching keeps MANIFEST.json byte-identical and LF (Windows writes simulated)",
              ok and after == before and not crlf, f"changed={after != before} crlf_patched={crlf}")


def check_optional_build(tmp):
    import hashlib
    import pathlib
    sys.path.insert(0, PLUGIN)
    from rt_vp import server_core
    plugin = os.path.join(tmp, "plugin6")
    src = os.path.join(tmp, "upstream6")
    files = {"build/three.core.js": b"export const REVISION = '999dev';\n", "examples/jsm/lighting/Baker.js": b"export class Baker {}\n",
             "examples/jsm/objects/Sky.js": b"export class Sky {}\n"}
    for f, body in files.items():
        os.makedirs(os.path.dirname(os.path.join(src, f)), exist_ok=True)
        open(os.path.join(src, f), "wb").write(body)
    os.makedirs(plugin)
    # the script with one more set, opt-in, whose files come one by one from `upstream6`
    script = open(os.path.join(PLUGIN, "download_vendor.py"), encoding="utf-8").read()
    marker = "THREE_MODULE_PATCHES = {"
    assert marker in script
    script = script.replace(marker, 'THREE_MODULE_SETS["devbuild-9.9"] = {"files_base": %r, "optional": True}\n' % (pathlib.Path(src).as_uri() + "/")
                            + 'THREE_MODULE_SETS["plain-1.0"] = {"files_base": %r}\n' % (pathlib.Path(src).as_uri() + "/") + marker, 1)
    open(os.path.join(plugin, "download_vendor.py"), "w", encoding="utf-8").write(script)
    for name in ("devbuild-9.9", "plain-1.0"):
        dst = os.path.join(plugin, "vendor_modules", name)
        os.makedirs(os.path.join(dst, "build"))
        man = {"files": {f: hashlib.sha256(b).hexdigest() for f, b in files.items()}, "patched": {}}
        open(os.path.join(dst, "MANIFEST.json"), "wb").write(json.dumps(man, indent=1).encode("utf-8"))
        open(os.path.join(dst, "build", "three.core.js"), "wb").write(b"export const REVISION = 'older pin';\n")  # of an older pin
    dst = os.path.join(plugin, "vendor_modules", "devbuild-9.9")
    read = lambda f: open(os.path.join(dst, f), "rb").read() if os.path.isfile(os.path.join(dst, f)) else None
    ok = server_core.ensure_optional_vendor(plugin, "devbuild-9.9")
    check("an opt-in build is completed when first asked for: missing files fetched, a file of an older pin replaced",
          ok and all(read(f) == b for f, b in files.items()), str({f: read(f) == b for f, b in files.items()}))
    ok = server_core.ensure_optional_vendor(plugin, "plain-1.0")
    check("a build that is not opt-in is left to the startup check",
          ok and not os.path.exists(os.path.join(plugin, "vendor_modules", "plain-1.0", "examples")))
    os.remove(os.path.join(dst, "examples/jsm/lighting/Baker.js"))
    os.remove(os.path.join(dst, "examples/jsm/objects/Sky.js"))
    open(os.path.join(src, "examples/jsm/objects/Sky.js"), "wb").write(b"export class Sky { tampered() {} }\n")
    ok = server_core.ensure_optional_vendor(plugin, "devbuild-9.9")
    check("a fetched file that does not match its sha256 is refused, nothing is written",
          ok is False and read("examples/jsm/lighting/Baker.js") is None and read("examples/jsm/objects/Sky.js") is None)

    # 6b: the route itself, on the build as it is now (incomplete), then with the upstream file put right
    import asyncio
    import types
    os.makedirs(os.path.join(plugin, "web"))
    serve = next(h for m, p, h in server_core.build_route_table(server_core.Host(os.path.join(plugin, "web"))) if p.startswith("/rt_3d_vp/vendor/"))

    def get(path):
        server_core._VENDOR_CHECKS.clear()  # as a new run of the server
        res = asyncio.run(serve(types.SimpleNamespace(match_info={"path": path})))
        return res.status, res.headers.get("Cache-Control", "")
    status, cache = get("@pin.2/devbuild-9.9/build/three.core.js")
    check("a file of a build that could not be completed is served without caching", status == 200 and "no-store" in cache, f"{status} {cache}")
    open(os.path.join(src, "examples/jsm/objects/Sky.js"), "wb").write(files["examples/jsm/objects/Sky.js"])
    status, cache = get("@pin.2/devbuild-9.9/examples/jsm/objects/Sky.js")
    check("the first request completes the build; its files are served as immutable", status == 200 and "immutable" in cache, f"{status} {cache}")
    loader = open(os.path.join(PLUGIN, "web", "js", "vendor_loader.js"), encoding="utf-8").read()
    check("the r188dev URLs are not the ones that served files of the older pin", "/vendor/@4d1bdeb/" not in loader)


def main():
    check_repatch_keeps_bytes()
    tmp = tempfile.mkdtemp(prefix="rtvp_vendor_")
    hits = []

    class Mirror(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            body = b"not the real tarball"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    httpd = http.server.HTTPServer(("127.0.0.1", 0), Mirror)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    proc = None
    try:
        # a copy of the script with one library whose files are missing (MANIFEST and licence only, like a git clone)
        shutil.copy(os.path.join(PLUGIN, "download_vendor.py"), tmp)
        name = "n8ao-2.1.0"
        src = os.path.join(PLUGIN, "vendor_modules", name)
        dst = os.path.join(tmp, "vendor_modules", name)
        os.makedirs(dst)
        for f in ("MANIFEST.json", "LICENSE"):
            shutil.copy(os.path.join(src, f), dst)
        dv = load(os.path.join(tmp, "download_vendor.py"))
        dv.THREE_MODULE_SETS = {name: dv.THREE_MODULE_SETS[name]}
        mirror = f"http://127.0.0.1:{httpd.server_port}/"

        # 1
        os.environ["RTVP_NPM_REGISTRY"] = mirror
        url = dv._url(dv.THREE_MODULE_SETS[name]["tarball"])
        check("mirror rewrites the npm URL", url == mirror.rstrip("/") + "/n8ao/-/n8ao-2.1.0.tgz", url)
        check("other URLs are left alone", dv._url("https://raw.githubusercontent.com/x") == "https://raw.githubusercontent.com/x")

        # 2
        logs = []
        res = dv.ensure_all(log=logs.append)
        check("the mirror was asked for the tarball", hits == ["/n8ao/-/n8ao-2.1.0.tgz"], str(hits))
        check("a wrong tarball is refused by the pinned integrity", res["failed"] == [name] and any("integrity" in m for m in logs),
              str(res))
        check("nothing was written", not os.path.exists(os.path.join(dst, "dist")))

        # 3
        os.environ["RTVP_NPM_REGISTRY"] = f"http://127.0.0.1:{free_port()}"
        logs = []
        try:
            res = dv.ensure_all(log=logs.append)
            raised = None
        except Exception as e:
            raised = e
        check("an unreachable mirror is reported, not raised",
              raised is None and res["failed"] == [name] and res["net"] == [name] and any("download failed" in m and "RTVP_NPM_REGISTRY" in m for m in logs),
              str(raised or logs[-1:]))
        del os.environ["RTVP_NPM_REGISTRY"]

        # 3b. Git for Windows (autocrlf) checked a built set out with CRLF: repaired in place, verified against the pin
        rx = "radix-86e8b40"
        shutil.copytree(os.path.join(PLUGIN, "vendor_modules", rx), os.path.join(tmp, "vendor_modules", rx))
        js = os.path.join(tmp, "vendor_modules", rx, "radix.module.js")
        lf = open(js, "rb").read()
        open(js, "wb").write(lf.replace(b"\n", b"\r\n"))
        dv = load(os.path.join(tmp, "download_vendor.py"))
        dv.THREE_MODULE_SETS = {rx: dv.THREE_MODULE_SETS[rx]}
        res = dv.ensure_all(log=lambda m: None)
        check("CRLF checkout (Windows) of a built set is repaired, not reported", res["failed"] == [] and open(js, "rb").read() == lf, str(res))
        os.remove(js)
        logs = []
        res = dv.ensure_all(log=logs.append)
        check("a missing built file fails without a mirror hint (not a network problem)",
              res["failed"] == [rx] and res["net"] == [] and not any("RTVP_NPM_REGISTRY" in m for m in logs), str(logs))

        # 6
        check_optional_build(tmp)

        # 4
        port = free_port()
        env = dict(os.environ, HOME=os.path.join(tmp, "home"), USERPROFILE=os.path.join(tmp, "home"))
        proc = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", os.path.join(tmp, "data"), "serve",
                                 "--port", str(port)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        v = None
        for _ in range(120):
            try:
                v = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/rt_3d_vp/standalone/info", timeout=2)).get("vendor")
                if v and v.get("state") == "done":
                    break
            except Exception:
                pass
            time.sleep(0.5)
        check("the studio checks the libraries at startup and reports it", v and v.get("state") == "done" and v.get("failed") == [],
              json.dumps(v))
    finally:
        httpd.shutdown()
        if proc:
            proc.terminate()
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
