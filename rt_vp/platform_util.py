"""RT 3D VP Studio kernel — operating-system differences in one place (0.8.2, Linux / Windows / macOS).

  find_ffmpeg / find_ffprobe   RT_VP_FFMPEG / RT_VP_FFPROBE, then PATH, then the imageio-ffmpeg wheel if installed
  chrome_candidates            install locations of Chrome / Chromium / Edge per OS (headless.find_chrome uses them)
  gl_flags / gl_env            ANGLE backend per OS (Linux EGL, Windows D3D11, macOS Metal); on Linux `discrete` pins
                               libglvnd's EGL to the NVIDIA driver; Windows / macOS pick the high-performance GPU
                               through Chrome's own switches
  utf8_stdio                   stdin / stdout / stderr in UTF-8, for programs an agent host talks to over pipes
  popen_detached / kill_tree   start a process in its own group / session and stop the whole tree
  comfy_launch_scripts         run scripts of a ComfyUI folder (run_gpu.sh, run_nvidia_gpu.bat, portable layout ...)
  user_data_default            ~/rtvp_data (Windows: %USERPROFILE%\\rtvp_data) when not inside ComfyUI
"""
import functools
import glob
import os
import shutil
import signal
import subprocess
import sys

IS_WIN = sys.platform.startswith("win")
IS_MAC = sys.platform == "darwin"
IS_LINUX = sys.platform.startswith("linux")
NVIDIA_EGL_VENDOR = "/usr/share/glvnd/egl_vendor.d/10_nvidia.json"


def path_in(path, root):
    """`path` lies inside `root` (both already absolute / resolved). False across Windows drives, where
    os.path.commonpath raises ValueError (plugin on H:, ComfyUI or a project folder on D:)."""
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:
        return False


def os_name():
    return "windows" if IS_WIN else "macos" if IS_MAC else "linux" if IS_LINUX else sys.platform


def utf8_stdio():
    """Agent hosts pipe UTF-8 to hooks and MCP servers; on Windows Python would use the system code page (cp936, cp932 ...)."""
    for s in (sys.stdin, sys.stdout, sys.stderr):
        if s is not None:
            s.reconfigure(encoding="utf-8", errors="replace")


# ---------------------------------------------------------------------------------------------------------- ffmpeg
def _which_tool(env_name, exe):
    env = os.environ.get(env_name)
    if env and os.path.isfile(env):
        return env
    p = shutil.which(exe)
    if p:
        return p
    return None


def find_ffmpeg():
    p = _which_tool("RT_VP_FFMPEG", "ffmpeg")
    if p:
        return p
    try:  # pip install imageio-ffmpeg ships a static ffmpeg (no ffprobe)
        import imageio_ffmpeg
        p = imageio_ffmpeg.get_ffmpeg_exe()
        return p if p and os.path.isfile(p) else None
    except Exception:
        return None


def find_ffprobe():
    p = _which_tool("RT_VP_FFPROBE", "ffprobe")
    if p:
        return p
    ff = find_ffmpeg()
    if ff:  # next to ffmpeg (Windows zips, Homebrew)
        cand = os.path.join(os.path.dirname(ff), "ffprobe" + (".exe" if IS_WIN else ""))
        if os.path.isfile(cand):
            return cand
    return None


# ---------------------------------------------------------------------------------------------------------- Chrome
def chrome_candidates():
    home = os.path.expanduser("~")
    c = []
    if IS_WIN:
        roots = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        roots += [r"C:\Program Files", r"C:\Program Files (x86)"]
        for r in [x for x in roots if x]:
            c += [os.path.join(r, "Google", "Chrome", "Application", "chrome.exe"),
                  os.path.join(r, "Chromium", "Application", "chrome.exe"),
                  os.path.join(r, "Microsoft", "Edge", "Application", "msedge.exe")]
        c += sorted(glob.glob(os.path.join(home, "AppData", "Local", "ms-playwright", "chromium-*", "chrome-win*",
                                           "chrome.exe")), reverse=True)
    elif IS_MAC:
        for app in ("Google Chrome", "Chromium", "Microsoft Edge", "Google Chrome Canary"):
            exe = "Microsoft Edge" if app == "Microsoft Edge" else app
            c += [f"/Applications/{app}.app/Contents/MacOS/{exe}", os.path.join(home, f"Applications/{app}.app/Contents/MacOS/{exe}")]
        c += sorted(glob.glob(os.path.join(home, "Library", "Caches", "ms-playwright", "chromium-*", "chrome-mac*",
                                           "*.app", "Contents", "MacOS", "*")), reverse=True)
    else:
        c += sorted(glob.glob(os.path.join(home, ".cache", "ms-playwright", "chromium-*", "chrome-linux*", "chrome")), reverse=True)
        c += ["/opt/google/chrome/chrome", "/snap/bin/chromium", "/usr/bin/microsoft-edge"]
    seen, out = set(), []
    for p in c:
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


def gl_flags(mode):
    """Chrome switches for a GL mode: swiftshader (software), gpu (default GPU), discrete (high-performance GPU)."""
    if mode == "swiftshader":
        return ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
    common = ["--enable-gpu-rasterization", "--ignore-gpu-blocklist"]
    if IS_WIN:
        flags = ["--use-angle=d3d11"] + common
        if mode == "discrete":
            flags.append("--force_high_performance_gpu")
        return flags
    if IS_MAC:
        flags = ["--use-angle=metal"] + common
        if mode == "discrete":
            flags.append("--force_high_performance_gpu")
        return flags
    return ["--use-angle=gl-egl"] + common


def webgpu_flags(mode="gpu"):
    """0.8.7: Chrome switches that expose WebGPU in headless Chrome (render_profile.renderer = webgpu). Given after
    gl_flags(mode). On Linux WebGPU runs on Vulkan, and WebGL then has to go through ANGLE's Vulkan backend too: with
    ANGLE on GL-EGL next to the Vulkan feature, WebGL contexts fail (the background editor, which restarts itself
    between WebGL and WebGPU projects, needs both). The software mode keeps its own ANGLE."""
    flags = ["--enable-unsafe-webgpu"]
    if IS_LINUX:
        flags += ["--enable-features=Vulkan", "--disable-vulkan-surface"]
        if mode != "swiftshader":
            flags.append("--use-angle=vulkan")  # overrides gl_flags' --use-angle=gl-egl (the last switch wins)
    return flags


def gl_env(mode):
    env = dict(os.environ)
    if IS_LINUX and mode == "discrete" and os.path.isfile(NVIDIA_EGL_VENDOR):
        env.setdefault("__EGL_VENDOR_LIBRARY_FILENAMES", NVIDIA_EGL_VENDOR)  # the user's own driver choice wins
    return env


def discrete_gpu_available():
    """Is there a way to ask for the high-performance GPU? (Linux: NVIDIA EGL vendor file; Windows / macOS: the
    Chrome switch, which is a no-op on single-GPU machines.)"""
    if IS_LINUX:
        return os.path.isfile(NVIDIA_EGL_VENDOR)
    return IS_WIN or IS_MAC


# ---------------------------------------------------------------------------------------------------------- folder picker
_PS_PICK = ("Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = [Text.Encoding]::UTF8; "
            "if ($env:RTVP_KIND -eq 'file') { $d = New-Object System.Windows.Forms.OpenFileDialog; "
            "$d.InitialDirectory = $env:RTVP_INIT; $d.Title = $env:RTVP_TITLE; "
            "$d.Filter = 'RT 3D VP (*.rtvp.json)|*.rtvp.json|JSON (*.json)|*.json'; $ok = 'OK'; $out = 'FileName' } "
            "else { $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.SelectedPath = $env:RTVP_INIT; "
            "$d.Description = $env:RTVP_TITLE; $d.ShowNewFolderButton = $true; $out = 'SelectedPath' }; "
            "$f = New-Object System.Windows.Forms.Form -Property @{TopMost = $true}; "
            "if ($d.ShowDialog($f) -eq 'OK') { $d.$out }")


def _pick(kind, initial, title):
    """kind folder | file (a .rtvp.json / .json scene). -> (path | None when cancelled, error | None).
    Windows: PowerShell dialogs; macOS: osascript; Linux: zenity, then kdialog. The studio is local, so the dialog
    opens on the user's screen."""
    initial = initial if initial and os.path.isdir(initial) else os.path.expanduser("~")
    folder = kind == "folder"
    if IS_WIN:
        argv = ["powershell", "-NoProfile", "-STA", "-Command", _PS_PICK]
    elif IS_MAC:
        what = "choose folder" if folder else 'choose file of type {"public.json"}'
        argv = ["osascript", "-e", "on run argv", "-e",
                f"POSIX path of ({what} with prompt (item 2 of argv) default location (POSIX file (item 1 of argv)))",
                "-e", "end run", initial, title]
    elif shutil.which("zenity"):
        argv = ["zenity", "--file-selection", "--title", title, "--filename", initial.rstrip("/") + "/"]
        argv += ["--directory"] if folder else ["--file-filter=RT 3D VP | *.rtvp.json *.json"]
    elif shutil.which("kdialog"):
        argv = (["kdialog", "--getexistingdirectory", initial] if folder
                else ["kdialog", "--getopenfilename", initial, "*.rtvp.json *.json|RT 3D VP"]) + ["--title", title]
    else:
        return None, "no file picker on this machine (Linux: install zenity or kdialog)"
    try:
        r = subprocess.run(argv, capture_output=True,
                           env=dict(os.environ, RTVP_INIT=initial, RTVP_TITLE=title, RTVP_KIND=kind))
    except OSError as e:
        return None, str(e)
    p = r.stdout.decode("utf-8", "replace").strip()
    return (os.path.normpath(p) if r.returncode == 0 and p else None), None  # non-zero exit = cancelled


def pick_folder(initial=None, title="Select folder"):
    """0.9.0: the OS folder picker (the "project" dialog)."""
    return _pick("folder", initial, title)


def pick_scene_file(initial=None, title="Open"):
    """0.9.0: the OS file picker for a .rtvp.json scene anywhere on disk ("打开" → 浏览…)."""
    return _pick("file", initial, title)


# ---------------------------------------------------------------------------------------------------------- processes
def popen_detached(argv, **kw):
    """Popen in its own process group (POSIX session / Windows CREATE_NEW_PROCESS_GROUP) so kill_tree can stop it."""
    if IS_WIN:
        kw["creationflags"] = kw.get("creationflags", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200)
    else:
        kw["start_new_session"] = True
    return subprocess.Popen(argv, **kw)


def kill_tree(proc, force=False):
    """Stop a process started with popen_detached and everything it started."""
    if proc is None or proc.poll() is not None:
        return
    if IS_WIN:  # always /F: console programs ignore the polite close, which only added a 15 s wait
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL if force else signal.SIGTERM)
    except ProcessLookupError:
        pass


# ---------------------------------------------------------------------------------------------------------- ComfyUI
@functools.lru_cache(maxsize=8)  # the start button's status is polled; torch rarely appears mid-session
def has_torch(py):
    """Can this Python run ComfyUI at all? (the studio's own venv has no torch: ComfyUI would exit at once)"""
    if os.path.normcase(os.path.abspath(py)) == os.path.normcase(os.path.abspath(sys.executable)):
        import importlib.util
        return importlib.util.find_spec("torch") is not None
    try:
        return subprocess.run([py, "-c", "import importlib.util as u, sys; sys.exit(u.find_spec('torch') is None)"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def comfy_launch_scripts(root):
    """-> list of (argv, cwd, label) candidates to start the ComfyUI in `root`, best first; empty when no Python that
    can run ComfyUI is found (then the caller asks for RTVP_COMFY_LAUNCH)."""
    from .comfy_setup import find_python, python as configured_python
    out = []
    if IS_WIN:
        # portable build: ComfyUI_windows_portable/{run_nvidia_gpu.bat, python_embeded/, ComfyUI/}
        for base in (root, os.path.dirname(root)):
            for s in ("run_nvidia_gpu.bat", "run_gpu.bat", "run_amd_gpu.bat", "run.bat", "run_cpu.bat"):
                p = os.path.join(base, s)
                if os.path.isfile(p):
                    out.append((["cmd", "/c", p], base, s))
    else:
        for s in ("run_gpu.sh", "run.sh", "run_nvidia_gpu.sh"):
            p = os.path.join(root, s)
            if os.path.isfile(p):
                out.append((["bash", p], root, s))
    py = find_python(root)  # venv / .venv (Scripts\ or conda-style), python_embeded: the same lookup as `rtvp setup`
    if py:
        emb = os.path.basename(os.path.dirname(py)) == "python_embeded"
        out.append(([py, "-s", "main.py"] + (["--windows-standalone-build"] if emb else []), root,
                    ("python_embeded" if emb else os.path.relpath(py, root)) + " main.py"))
    else:  # no ComfyUI Python next to it: only a Python that has torch (the recorded one, else this one)
        for c in dict.fromkeys(p for p in (configured_python(), sys.executable) if p):
            if has_torch(c):
                out.append(([c, "-s", "main.py"], root, f"{c} main.py"))
                break
    return out


def user_data_default():
    return os.path.join(os.path.expanduser("~"), "rtvp_data")


def file_is_private(st):
    """keys file check: POSIX — not writable by group / others; Windows has no such mode bits (ACLs), so accept."""
    if IS_WIN:
        return True
    import stat
    return not (st.st_mode & (stat.S_IWGRP | stat.S_IWOTH))
