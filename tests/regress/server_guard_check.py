#!/usr/bin/env python3
"""0.8.7 server guards (standalone server, no browser):
  1. /rt_3d_vp/serve_3d sends files from the data folders only: an absolute path or ../ outside them is a 404
  2. a request from another origin (a web page in the user's browser) or with a foreign Host (DNS rebinding) is a 403;
     the studio's own same-origin requests and Origin-less clients (rt_ctl, MCP) go through
  3. both hosts keep the shared Host methods (projects_dir, plugin_version, messages): ComfyUI's project link
     (/rt_3d_vp/project/link/*, 接管 on the 3D Stage node) failed when path_under had split class Host in two

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/server_guard_check.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
from shot_edit_check import free_port  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def req(url, method="GET", body=None, headers=None):
    r = urllib.request.Request(url, method=method, data=body, headers=headers or {})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def host_methods():
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp.server_core import Host, ComfyHost
    from rt3dvp.rt_vp.standalone import StandaloneHost
    want = ("projects_dir", "plugin_version", "no_editor_message", "no_channel_message", "timeout_message", "asset_roots")
    for cls in (ComfyHost, StandaloneHost):
        missing = [m for m in want if not hasattr(cls, m)]
        check(f"host methods: {cls.__name__}", not missing, f"missing {missing}")
    from rt3dvp.rt_vp.project_dir import last as last_project_dir
    pdir = ComfyHost(os.path.join(PLUGIN, "web")).projects_dir()
    cur = last_project_dir()  # 0.9.0: the studio's open project folder wins when there is one
    check("host methods: ComfyHost().projects_dir() is the project folder, else <user>/rtvp_projects",
          pdir == cur if cur else pdir.replace(os.sep, "/").endswith("user/rtvp_projects"), pdir)
    check("host methods: Host has no stray module functions inside", "path_under" not in vars(Host))


def main():
    host_methods()
    tmp = tempfile.mkdtemp(prefix="rtvp_guard_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input", "3d_assets"))
    open(os.path.join(data, "input", "3d_assets", "ok.txt"), "w").write("asset")
    secret = os.path.join(tmp, "secret.env")   # outside the data folder
    open(secret, "w").write("KEY=1")
    port = free_port()
    S = f"http://127.0.0.1:{port}"
    p = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", "--port", str(port)],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(60):
            try:
                if req(S + "/rt_3d_vp/standalone/info")[0] == 200:
                    break
            except Exception:
                pass
            time.sleep(0.5)
        q = urllib.request.quote
        st, body = req(S + "/rt_3d_vp/serve_3d?file=" + q("3d_assets/ok.txt"))
        check("serve_3d: a file in input/ is served", st == 200 and body == b"asset", str(st))
        st, _ = req(S + "/rt_3d_vp/serve_3d?file=" + q(secret))
        check("serve_3d: an absolute path outside the data folders is refused", st == 404, str(st))
        rel = os.path.relpath(secret, os.path.join(data, "input"))
        st, _ = req(S + "/rt_3d_vp/serve_3d?file=" + q(rel))
        check("serve_3d: a ../ path out of the data folders is refused", st == 404, f"{st} {rel}")

        cmd = json.dumps({"action": "noop", "timeout": 1}).encode()
        st, _ = req(S + "/rt_3d_vp/live_command", "POST", cmd, {"Content-Type": "text/plain", "Origin": "http://evil.example"})
        check("another origin: live_command (text/plain, the no-preflight kind) is refused", st == 403, str(st))
        st, _ = req(S + "/rt_3d_vp/upload_3d", "POST", b"--x--\r\n", {"Content-Type": "multipart/form-data; boundary=x",
                                                                     "Origin": "http://evil.example"})
        check("another origin: upload_3d is refused", st == 403, str(st))
        st, _ = req(S + "/rt_3d_vp/standalone/project", headers={"Host": f"evil.example:{port}"})
        check("a foreign Host (DNS rebinding) is refused", st == 403, str(st))
        st, _ = req(S + "/rt_3d_vp/standalone/info", headers={"Origin": S})
        check("same origin goes through", st == 200, str(st))
        st, _ = req(S + "/rt_3d_vp/standalone/info", headers={"Host": f"localhost:{port}", "Origin": f"http://localhost:{port}"})
        check("localhost by name goes through", st == 200, str(st))
        st, _ = req(S + "/rt_3d_vp/live_command", "POST", cmd, {"Content-Type": "application/json"})
        check("a client without Origin (rt_ctl / MCP) is not refused", st != 403, str(st))
    finally:
        p.terminate()
        try:
            p.wait(10)
        except Exception:
            p.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(("ALL PASS" if not fails else f"{fails} FAIL") + f" ({len(RESULTS)} checks)")
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
