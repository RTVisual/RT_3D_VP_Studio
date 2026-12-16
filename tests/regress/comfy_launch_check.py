#!/usr/bin/env python3
"""The studio's "start ComfyUI" button (rt_vp/comfy_launcher.py, platform_util.comfy_launch_scripts): which command it
picks for each kind of ComfyUI install, on fake folder trees (Windows simulated by patching IS_WIN; nothing is run).
Portable build (bat / python_embeded / AMD bat), git + venv\\Scripts, conda-style .venv\\python.exe, Linux .venv,
no ComfyUI Python (only a Python with torch, else a clear error), RTVP_COMFY_LAUNCH with quoted paths on Windows,
UTF-8 stdio for the started ComfyUI, and a forced stop on Windows.

    python3 tests/regress/comfy_launch_check.py
"""
import os
import shutil
import sys
import tempfile
from unittest import mock

PLUGIN = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
sys.path.insert(0, PLUGIN)
from rt_vp import comfy_launcher as cl, comfy_setup as cs, platform_util as pu  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def touch(*parts):
    p = os.path.join(*parts)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").close()
    return p


def comfy(base):
    """a ComfyUI root (main.py + comfy/) at base"""
    touch(base, "main.py")
    os.makedirs(os.path.join(base, "comfy"), exist_ok=True)
    return base


def first(root, win):
    with mock.patch.object(pu, "IS_WIN", win), mock.patch.object(cs, "IS_WIN", win):
        c = pu.comfy_launch_scripts(root)
    return c[0] if c else None


def main():
    tmp = tempfile.mkdtemp(prefix="rtvp_launch_")
    no_torch = mock.patch.object(pu, "has_torch", lambda py: False)
    try:
        # portable build: ComfyUI_windows_portable/{run_nvidia_gpu.bat, python_embeded/, ComfyUI/}
        port = os.path.join(tmp, "portable")
        root = comfy(os.path.join(port, "ComfyUI"))
        emb = touch(port, "python_embeded", "python.exe")
        bat = touch(port, "run_nvidia_gpu.bat")
        argv, cwd, how = first(root, True)
        check("portable: run_nvidia_gpu.bat in the portable folder", argv == ["cmd", "/c", bat] and cwd == port, how)
        os.remove(bat)
        amd = touch(port, "run_amd_gpu.bat")
        argv, cwd, how = first(root, True)
        check("portable AMD: run_amd_gpu.bat", argv == ["cmd", "/c", amd], how)
        os.remove(amd)
        argv, cwd, how = first(root, True)
        check("portable, no bat: python_embeded -s main.py --windows-standalone-build",
              argv == [emb, "-s", "main.py", "--windows-standalone-build"] and cwd == root, how)
        check("setup records the same Python (python_embeded)", cs.find_python(root) == emb)

        # git install + venv\Scripts\python.exe
        root = comfy(os.path.join(tmp, "git"))
        py = touch(root, "venv", "Scripts", "python.exe")
        with mock.patch.object(cs, "IS_WIN", True):
            got = cs.find_python(root)
        argv, cwd, how = first(root, True)
        check("venv\\Scripts\\python.exe -s main.py", argv == [py, "-s", "main.py"] and cwd == root and got == py, how)

        # conda-style env: .venv\python.exe (the case that used to fall back to the studio's Python)
        root = comfy(os.path.join(tmp, "conda"))
        py = touch(root, ".venv", "python.exe")
        with no_torch:
            argv, cwd, how = first(root, True)
        with mock.patch.object(cs, "IS_WIN", True):
            got = cs.find_python(root)
        check(".venv\\python.exe (conda-style) -s main.py", argv == [py, "-s", "main.py"], how)
        check("setup finds the conda-style .venv\\python.exe too", got == py, str(got))
        with mock.patch.object(cs, "IS_WIN", False):
            check("Linux ignores a top-level .venv/python.exe", cs.find_python(root) is None)

        # Linux: .venv/bin/python, run_gpu.sh first
        root = comfy(os.path.join(tmp, "linux"))
        py = touch(root, ".venv", "bin", "python")
        argv, _, how = first(root, False)
        check("Linux .venv/bin/python -s main.py", argv == [py, "-s", "main.py"], how)
        sh = touch(root, "run_gpu.sh")
        argv, _, how = first(root, False)
        check("Linux run_gpu.sh first", argv == ["bash", sh], how)

        # no ComfyUI Python: never start ComfyUI with a Python that has no torch
        root = comfy(os.path.join(tmp, "bare"))
        with no_torch, mock.patch.object(cs, "python", lambda: None):
            c = first(root, True)
            argv, cwd, how = cl.launch_command(root)
        check("no Python with torch: no candidate", c is None)
        check("... and a clear error naming RTVP_COMFY_LAUNCH", argv is None and "RTVP_COMFY_LAUNCH" in how, how[:90])
        other = touch(tmp, "elsewhere", "python.exe")
        with mock.patch.object(pu, "has_torch", lambda p: p == other), mock.patch.object(cs, "python", lambda: other):
            argv, _, how = first(root, True)
        check("recorded Python with torch is used", argv == [other, "-s", "main.py"], how)
        pu.has_torch.cache_clear() if hasattr(pu.has_torch, "cache_clear") else None
        check("has_torch is False for a Python without torch (this one?)",
              pu.has_torch(sys.executable) == (__import__("importlib").util.find_spec("torch") is not None))

        # RTVP_COMFY_LAUNCH on Windows: quotes around a path with spaces are removed
        cmd = r'"D:\my comfy\.venv\python.exe" -s main.py --port 8188'
        with mock.patch.dict(os.environ, {"RTVP_COMFY_LAUNCH": cmd}), mock.patch.object(pu, "IS_WIN", True):
            argv, _, how = cl.launch_command(root)
        check("RTVP_COMFY_LAUNCH (Windows): quoted path kept whole, quotes removed",
              argv == [r"D:\my comfy\.venv\python.exe", "-s", "main.py", "--port", "8188"], str(argv))
        with mock.patch.dict(os.environ, {"RTVP_COMFY_LAUNCH": "'/opt/my comfy/python' main.py"}), \
                mock.patch.object(pu, "IS_WIN", False):
            argv, _, _ = cl.launch_command(root)
        check("RTVP_COMFY_LAUNCH (POSIX) unchanged", argv == ["/opt/my comfy/python", "main.py"], str(argv))

        # the started ComfyUI writes UTF-8 to its log (Windows would use GBK)
        root = comfy(os.path.join(tmp, "run"))
        touch(root, ".venv", "bin", "python")
        seen = {}

        class FakeProc:
            pid = 4242

            def poll(self):
                return None

        def fake_popen(argv, **kw):
            seen.update(kw)
            return FakeProc()
        cl._STATE.update(proc=None)
        with mock.patch.object(cl, "reachable", lambda *a, **k: False), mock.patch.object(pu, "popen_detached", fake_popen), \
                mock.patch.object(cl, "status", lambda d: {}), mock.patch.object(pu, "IS_WIN", False), \
                mock.patch.object(cs, "IS_WIN", False):
            r = cl.launch(root)
        env = seen.get("env") or {}
        check("launch: PYTHONIOENCODING=utf-8, RT_VP_STANDALONE removed",
              r.get("status") == "ok" and env.get("PYTHONIOENCODING") == "utf-8" and "RT_VP_STANDALONE" not in env)
        cl._STATE.update(proc=None)

        # stop on Windows: taskkill /T /F at once
        calls = []
        with mock.patch.object(pu, "IS_WIN", True), mock.patch.object(pu.subprocess, "run", lambda a, **k: calls.append(a)):
            pu.kill_tree(FakeProc())
        check("Windows stop: taskkill /T /F", calls == [["taskkill", "/PID", "4242", "/T", "/F"]], str(calls))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
