#!/usr/bin/env python3
"""Keys file loading (rt_vp/keys.py). Uses temporary files with dummy values; never touches ~/.config/rtvp/keys.env.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/gen/keys_check.py
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def main():
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import keys as K
    tmp = tempfile.mkdtemp(prefix="rtvp_keys_check_")
    p = os.path.join(tmp, "keys.env")
    with open(p, "w") as f:
        f.write("# comment\n"
                "export AGNES_API_KEY='dummy-agnes'\n"
                "FAL_KEY=dummy-fal  # trailing comment\n"
                "MY_SERVICE_TOKEN=\"dummy token\"\n"
                "OPENAI_API_KEY=dummy-openai\n"
                "LD_PRELOAD=/tmp/evil.so\n"
                "PATH=/tmp/evil\n"
                "RTVP_KEYS_FILE=/tmp/other\n"
                "EMPTY_KEY=\n"
                "not a line\n")
    os.chmod(p, 0o600)
    env = {"OPENAI_API_KEY": "from-shell"}
    r = K.load_keys_file(p, environ=env)
    check("loads key-like names", sorted(r["loaded"]) == ["AGNES_API_KEY", "FAL_KEY", "MY_SERVICE_TOKEN"], str(r["loaded"]))
    check("values parsed (export, quotes, trailing comment)",
          env.get("AGNES_API_KEY") == "dummy-agnes" and env.get("FAL_KEY") == "dummy-fal" and env.get("MY_SERVICE_TOKEN") == "dummy token")
    check("shell value wins", env["OPENAI_API_KEY"] == "from-shell" and r["kept"] == ["OPENAI_API_KEY"])
    check("non-key names ignored (PATH, LD_PRELOAD, RTVP_KEYS_FILE)",
          {"LD_PRELOAD", "PATH", "RTVP_KEYS_FILE"} <= set(r["ignored"]) and "PATH" not in env and "LD_PRELOAD" not in env)
    check("report has names only", "dummy" not in json.dumps(r) and "dummy" not in K.describe(r))
    os.chmod(p, 0o666)
    env2 = {}
    r2 = K.load_keys_file(p, environ=env2)
    check("group/world-writable file refused", not env2 and "refused" in (r2["error"] or ""), r2["error"])
    os.chmod(p, 0o600)
    check("missing file is not an error for the host", K.load_keys_file(os.path.join(tmp, "none.env"), environ={})["error"] == "no keys file")
    # end to end: `rtvp models` with RTVP_KEYS_FILE and no key in the environment
    env3 = {k: v for k, v in os.environ.items() if k not in ("AGNES_API_KEY", "FAL_KEY")}
    env3["RTVP_KEYS_FILE"] = p
    pr = subprocess.run([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", tmp, "models", "--no-check"],
                        capture_output=True, text=True, env=env3, timeout=120)
    check("rtvp models reports the keys file (names only)", "loaded AGNES_API_KEY" in pr.stderr and "dummy" not in pr.stderr + pr.stdout,
          pr.stderr.strip().splitlines()[-1][:160] if pr.stderr.strip() else pr.stdout[-160:])
    env3["RTVP_KEYS_FILE"] = "off"
    pr = subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0, %r); import rtvp; rtvp._load_plugin_package();"
                         "from rt3dvp.rt_vp import keys as K; print(K.load_keys_file()['error'])" % PLUGIN],
                        capture_output=True, text=True, env=env3, timeout=60)
    check("RTVP_KEYS_FILE=off disables loading", "disabled" in pr.stdout, pr.stdout.strip() or pr.stderr[-120:])
    import shutil
    shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(f"\n{'ALL PASS' if not fails else f'{fails} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
