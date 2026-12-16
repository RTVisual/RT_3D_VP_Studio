"""RT 3D VP Studio kernel — start / stop the user's own ComfyUI from the standalone studio (0.8.2).

The studio does the 3D work; ComfyUI is the engine for local models (Krea2, MiniMax H3) and for refining exported
workflows. Instead of "open another terminal and run ComfyUI", the studio starts it on demand:

  command   RTVP_COMFY_LAUNCH (a command line, split like a shell would, no shell) if set; else, when the data folder
            is a ComfyUI root: its run_gpu.sh / run.sh / run_nvidia_gpu.sh (run with bash) or `<python> main.py`
  where     the ComfyUI root (cwd), detached in its own session; output to <data>/user/rtvp_logs/comfyui_<time>.log
  ready     when <engine url>/system_stats answers (RTVP_COMFY_ENGINE_URL, default http://127.0.0.1:8188)
  stop      only a ComfyUI this process started (SIGTERM to its process group, SIGKILL after 15 s); a ComfyUI the
            user started is never touched. Closing the studio leaves the ComfyUI it started running (you may be working
            in it); stop it from its terminal or the studio button before closing.

The command comes from the environment / the data folder, never from an HTTP request.
"""
import os
import shlex
import signal
import subprocess
import sys
import threading
import time
import urllib.request

from . import platform_util as _pu

SCRIPTS = ("run_gpu.sh", "run.sh", "run_nvidia_gpu.sh")  # Linux / macOS; Windows: see platform_util.comfy_launch_scripts
_LOCK = threading.Lock()
_STATE = {"proc": None, "started": None, "log": None, "command": None, "stopping": False}


def engine_url():
    return (os.environ.get("RTVP_COMFY_ENGINE_URL") or "http://127.0.0.1:8188").rstrip("/")


def reachable(url=None, timeout=2.0):
    try:
        with urllib.request.urlopen((url or engine_url()) + "/system_stats", timeout=timeout):
            return True
    except Exception:
        return False


def comfy_root(data_root):
    """The ComfyUI folder: the data folder when it is a ComfyUI root (main.py + comfy/), else None."""
    if data_root and os.path.isfile(os.path.join(data_root, "main.py")) and os.path.isdir(os.path.join(data_root, "comfy")):
        return os.path.abspath(data_root)
    return None


def launch_command(data_root):
    """-> (argv, cwd, how) or (None, None, reason)"""
    env_cmd = os.environ.get("RTVP_COMFY_LAUNCH", "").strip()
    root = comfy_root(data_root)
    if env_cmd:
        argv = shlex.split(env_cmd, posix=not _pu.IS_WIN)
        if _pu.IS_WIN:  # non-POSIX splitting keeps the quotes: "D:\my comfy\python.exe" would name no file
            argv = [a[1:-1] if len(a) >= 2 and a[0] == a[-1] == '"' else a for a in argv]
        return argv, root or os.getcwd(), "RTVP_COMFY_LAUNCH"
    if not root:
        return None, None, ("the data folder is not a ComfyUI root; set RTVP_COMFY_LAUNCH to the command that starts "
                            "your ComfyUI")
    # 0.8.2: per OS (rt_vp/platform_util.py): run_gpu.sh / run.sh on Linux & macOS, run_nvidia_gpu.bat or the portable
    # build's python_embeded on Windows, else <venv python> main.py
    cands = _pu.comfy_launch_scripts(root)
    if not cands:
        return None, None, (f"no Python that can run the ComfyUI in {root} (venv / .venv / python_embeded, or one with "
                            "torch); set RTVP_COMFY_LAUNCH to the command that starts your ComfyUI")
    return cands[0]


def _alive(proc):
    return proc is not None and proc.poll() is None


def status(data_root):
    with _LOCK:
        proc = _STATE["proc"]
        ours = _alive(proc)
        exit_code = None if (proc is None or ours) else proc.returncode
        st = {"url": engine_url(), "running": reachable(), "launched_here": ours,
              "pid": proc.pid if ours else None, "log": _STATE["log"], "command": _STATE["command"],
              "started": _STATE["started"]}
    if ours and not st["running"]:
        st["state"] = "starting"
    elif st["running"]:
        st["state"] = "running"
    else:
        st["state"] = "stopped"
        if exit_code is not None:
            st["exit_code"] = exit_code
            st["log_tail"] = _tail(st["log"])
    argv, _, how = launch_command(data_root)
    st["can_launch"] = argv is not None
    st["launch_with"] = how
    return st


def _tail(path, n=12):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 4000))
            return f.read().decode("utf-8", "replace").splitlines()[-n:]
    except Exception:
        return None


def launch(data_root):
    """Start ComfyUI unless it already answers. -> status dict (state starting / running) or {status: error}."""
    if reachable():
        return {**status(data_root), "status": "ok", "message": "ComfyUI is already running"}
    with _LOCK:
        if _alive(_STATE["proc"]):
            pass  # still starting
        else:
            argv, cwd, how = launch_command(data_root)
            if not argv:
                return {"status": "error", "message": how}
            log_dir = os.path.join(data_root, "user", "rtvp_logs")
            os.makedirs(log_dir, exist_ok=True)
            log = os.path.join(log_dir, f"comfyui_{time.strftime('%Y%m%d_%H%M%S')}.log")
            env = dict(os.environ)
            env.pop("RT_VP_STANDALONE", None)  # the plugin inside that ComfyUI must register its nodes
            # stdout goes to the log file: Windows would encode it in the ANSI code page (GBK), and a print() of a
            # character it lacks (an emoji in a node name) raises in that ComfyUI. Only stdio changes, not open().
            env["PYTHONIOENCODING"] = "utf-8"
            try:
                with open(log, "ab") as lf:
                    proc = _pu.popen_detached(argv, cwd=cwd, stdout=lf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                              env=env)
            except OSError as e:
                return {"status": "error", "message": f"could not start ComfyUI ({' '.join(argv)}): {e}"}
            _STATE.update(proc=proc, started=time.strftime("%Y-%m-%d %H:%M:%S"), log=log, command=" ".join(argv),
                          stopping=False)
    return {**status(data_root), "status": "ok"}


def stop(data_root, timeout=15.0):
    """Stop the ComfyUI this process started; never one started elsewhere."""
    with _LOCK:
        proc = _STATE["proc"]
        if not _alive(proc):
            msg = ("ComfyUI was not started from here; stop it where it was started" if reachable()
                   else "ComfyUI is not running")
            return {"status": "error", "message": msg}
        _STATE["stopping"] = True
        _pu.kill_tree(proc)
    try:
        proc.wait(timeout)
    except subprocess.TimeoutExpired:
        _pu.kill_tree(proc, force=True)
        proc.wait(5)
    return {**status(data_root), "status": "ok", "message": "ComfyUI stopped"}
