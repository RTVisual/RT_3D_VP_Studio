#!/usr/bin/env python3
"""0.8.8 a save writes what the editor shows (standalone studio, headless editor page).

The editor reports its scene to the server about a second after an edit. Before 0.8.8 a save right after an edit
(an agent: live op, then rt_project save) wrote the server's older copy, and the editor's later sync could then
reload that older file over the edit. Now the save asks the editor for its current scene first.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/save_flush_check.py

  1. edit + save at once: the file has the edit
  2. the save says it got the editor's scene (flushed: true)
  3. a few seconds later the edit is still there (no reload of an older file)
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def http(method, url, body=None, timeout=120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def main():
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import samples
    tmp = tempfile.mkdtemp(prefix="rtvp_saveflush_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    proj = samples.copy("quickstart", os.path.join(data, "user", "rtvp_projects"), name="sfcheck")
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    S = f"http://127.0.0.1:{port}"
    srv = subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", proj, "--port", str(port),
                            "--headless"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    density = lambda: json.load(open(proj))["scene"].get("environment", {}).get("fog", {}).get("density")
    try:
        end = time.time() + 90
        while time.time() < end:
            try:
                if http("GET", S + "/rt_3d_vp/standalone/info", timeout=3).get("background_editor"):
                    break
            except Exception:
                pass
            time.sleep(0.5)
        time.sleep(3)
        r = http("POST", S + "/rt_3d_vp/live_command", {"ops": [{"action": "set_environment", "preset": "dusk"},
                 {"action": "set_environment", "fog": {"density": 0.0123}}], "detail": "summary", "timeout": 60})
        sv = http("POST", S + "/rt_3d_vp/standalone/project/save", {})
        check("edit + save at once: the file has the edit", r.get("status") == "ok" and density() == 0.0123, f"density={density()}")
        check("the save got the editor's scene", sv.get("flushed") is True, json.dumps({k: sv.get(k) for k in ("status", "flushed")}))
        time.sleep(4)
        check("a few seconds later the edit is still there", density() == 0.0123, f"density={density()}")
    finally:
        srv.terminate()
        try:
            srv.wait(10)
        except Exception:
            srv.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    n = RESULTS.count(False)
    print("ALL PASS" if not n else f"{n} FAIL", f"({len(RESULTS)} checks)")
    sys.exit(0 if not n else 1)


if __name__ == "__main__":
    main()
