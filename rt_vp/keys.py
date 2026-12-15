"""RT 3D VP Studio kernel — load the user's API keys file into the process environment (both hosts).

The user keeps hosted-model keys in ~/.config/rtvp/keys.env (`KEY=value` or `export KEY=value` lines, chmod 600).
Before 0.8.2 a host only saw them when its terminal had run `source ~/.config/rtvp/keys.env` first, so a studio
started from another terminal had no Agnes / fal key. Both hosts now call `load_keys_file()` at startup.

Rules (the file is a convenience, not a general env loader):
  - variables already set in the environment win (an explicit `export` in the shell is never overridden);
  - only key-like names are taken: *_KEY, *_API_KEY, *_TOKEN, *_SECRET and RTVP_* / AGNES_* / FAL_* / OPENAI_*;
    anything else (PATH, LD_PRELOAD, PYTHON*, ...) is ignored and reported by name;
  - a group- or world-writable file is refused (someone else could inject values);
  - values are never logged or returned, only the variable names.
RTVP_KEYS_FILE=<path> uses another file; RTVP_KEYS_FILE=off disables loading.
"""
import os
import re
import stat

DEFAULT_PATH = os.path.join(os.path.expanduser("~"), ".config", "rtvp", "keys.env")
_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ALLOWED = re.compile(r"^(RTVP_|AGNES_|FAL_|OPENAI_)[A-Z0-9_]*$|^[A-Z0-9_]*(_KEY|_API_KEY|_TOKEN|_SECRET)$")
_DENY = re.compile(r"^(RTVP_KEYS_FILE|RT_VP_.*|PATH|LD_.*|DYLD_.*|PYTHON.*|HOME)$")

LAST = {"path": None, "loaded": [], "kept": [], "ignored": [], "error": None}


def keys_file_path():
    p = os.environ.get("RTVP_KEYS_FILE")
    if p is not None and p.strip().lower() in ("", "off", "0", "none", "false"):
        return None
    return os.path.expanduser(p) if p else DEFAULT_PATH


def _parse_value(raw):
    v = raw.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
        return v[1:-1]
    if " #" in v:  # trailing comment on an unquoted value
        v = v.split(" #", 1)[0].rstrip()
    return v


def load_keys_file(path=None, environ=None):
    """Load key-like variables from the keys file into `environ` (default os.environ). Returns a report with
    variable NAMES only: loaded (newly set), kept (already set, left alone), ignored (not key-like)."""
    env = os.environ if environ is None else environ
    path = path or keys_file_path()
    rep = {"path": path, "loaded": [], "kept": [], "ignored": [], "error": None}
    if not path:
        rep["error"] = "disabled (RTVP_KEYS_FILE=off)"
    elif not os.path.isfile(path):
        rep["error"] = "no keys file"
    else:
        try:
            st = os.stat(path)
            from .platform_util import file_is_private
            if not file_is_private(st):
                rep["error"] = "refused: the file is writable by group/others (chmod 600 it)"
            else:
                with open(path, encoding="utf-8") as f:
                    for line in f:
                        s = line.strip()
                        if not s or s.startswith("#"):
                            continue
                        if s.startswith("export "):
                            s = s[7:].lstrip()
                        if "=" not in s:
                            continue
                        name, raw = s.split("=", 1)
                        name = name.strip()
                        if not _NAME.match(name):
                            continue
                        if _DENY.match(name) or not _ALLOWED.match(name):
                            rep["ignored"].append(name)
                            continue
                        value = _parse_value(raw)
                        if not value:
                            continue
                        if env.get(name):
                            rep["kept"].append(name)
                        else:
                            env[name] = value
                            rep["loaded"].append(name)
        except OSError as e:
            rep["error"] = f"{type(e).__name__}: {e.strerror or e}"
    if environ is None:
        LAST.update(rep)
    return rep


def describe(rep=None):
    """One line for logs: which variables came from the keys file (names only)."""
    r = rep or LAST
    if r.get("error") and not r.get("loaded"):
        return f"keys file {r.get('path') or '-'}: {r['error']}"
    parts = [f"loaded {', '.join(r['loaded'])}" if r["loaded"] else "nothing new"]
    if r["kept"]:
        parts.append(f"already set {', '.join(r['kept'])}")
    if r["ignored"]:
        parts.append(f"ignored (not key-like) {', '.join(r['ignored'])}")
    return f"keys file {r['path']}: " + "; ".join(parts)
