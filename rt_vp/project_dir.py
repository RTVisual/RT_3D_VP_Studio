"""RT 3D VP Studio — project folders for the standalone studio ("project" button).

A project folder is the studio's data folder for one production:

  <folder>/<name>/
    rtvp_project.json   marks the folder as an rtvp project
    *.rtvp.json         the scene files ("新建 / 打开 / 保存" work on these)
    input/              reference material (images, audio, video)
    input/3d_assets  -> <plugin>/3d_assets, shared by every project (models, library downloads, LUTs, scene modules);
                        a symlink, a junction on Windows (no admin rights needed), kept out of git
    output/             renders (output/rtvp/<project>/<camera>/...) and the RT Monitor's files
    previews/           3D Stage previews (rt_capture_preview)

The last folder used is remembered in ~/.config/rtvp/studio.json and reopened when the studio starts.
"""
import json
import os
import string
import time

from .platform_util import IS_WIN
from .project import safe_name

MARKER = "rtvp_project.json"
SUBDIRS = ("input", "output", "previews")
PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHARED_ASSETS = os.path.join(PLUGIN_DIR, "3d_assets")
STATE_FILE = os.path.join(os.path.expanduser("~"), ".config", "rtvp", "studio.json")


def is_project(path):
    return bool(path) and os.path.isfile(os.path.join(path, MARKER))


def _link_dir(target, link):
    """link -> target directory. Returns True when linked; a broken link (folder copied to another machine) is
    replaced; a real folder already there is kept (that project then has its own assets)."""
    os.makedirs(target, exist_ok=True)
    if os.path.isdir(link):
        return os.path.realpath(link) == os.path.realpath(target)
    if os.path.lexists(link):  # broken link or junction
        try:
            os.unlink(link)
        except OSError:
            os.rmdir(link)
    try:
        if IS_WIN:
            import _winapi
            _winapi.CreateJunction(target, link)
        else:
            os.symlink(target, link, target_is_directory=True)
        return True
    except OSError:
        os.makedirs(link, exist_ok=True)
        return False


def ensure(root, name=None):
    """Create the sub folders, the shared-assets link and the marker (missing parts only). -> assets linked?"""
    for d in SUBDIRS:
        os.makedirs(os.path.join(root, d), exist_ok=True)
    linked = _link_dir(SHARED_ASSETS, os.path.join(root, "input", "3d_assets"))
    marker = os.path.join(root, MARKER)
    if not os.path.isfile(marker):
        with open(marker, "w", encoding="utf-8") as f:
            json.dump({"rtvp_project": 1, "name": name or os.path.basename(root),
                       "created_at": time.strftime("%Y-%m-%dT%H:%M:%S")}, f, ensure_ascii=False, indent=2)
    return linked


def create(parent, name):
    """"new": <parent>/<name> as a project folder (an existing project of that name is just opened)."""
    parent = os.path.abspath(parent)
    if not os.path.isdir(parent):
        raise ValueError(f"folder not found: {parent}")
    root = os.path.join(parent, safe_name(name))
    if os.path.isdir(root) and not is_project(root) and os.listdir(root):
        raise ValueError(f"{root} already exists and is not an rtvp project folder")
    ensure(root, safe_name(name))
    return root


def select(path, name):
    """"select": an rtvp project folder opens as it is; any other folder gets a new project <path>/<name>."""
    path = os.path.abspath(path)
    if is_project(path):
        ensure(path)
        return path
    return create(path, name or "untitled")


def _state():
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_state(**kw):
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        st = {**_state(), **kw}
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False)
    except OSError:
        pass


def remember(root):
    """The studio's current project folder (None: back to the data folder's user/rtvp_projects). ComfyUI reads it too."""
    _write_state(project_dir=root)


def remember_data_root(root):
    """The data folder the running studio uses (input/ output/ user/). ComfyUI also reads asset files and project files
    from it: with the plugin outside ComfyUI the two may use different folders (~/rtvp_data before `rtvp setup`, or a
    studio started before it), and a scene sent to ComfyUI would lose every model it references."""
    _write_state(data_root=os.path.abspath(root))


def studio_data_root():
    d = _state().get("data_root")
    return d if isinstance(d, str) and os.path.isdir(d) else None


def legacy_projects_dir():
    """Where scene files lived before project folders: ComfyUI's user/rtvp_projects (else <data>/user/rtvp_projects).
    A project link without a folder (older ComfyUI nodes) points there."""
    from .project_link import default_projects_dir
    d = default_projects_dir()
    if d:
        return d
    from .standalone import detect_data_root
    return os.path.join(detect_data_root(), "user", "rtvp_projects")


def link_dir(d, current):
    """Folder of a project link (meta.rtvp_project.dir, or a request's dir): an rtvp project folder, the legacy
    folder or the host's current one; any other folder is refused (-> legacy). No folder -> legacy."""
    legacy = legacy_projects_dir()
    if isinstance(d, str) and d.strip():
        ad = os.path.abspath(d)
        sd = studio_data_root()
        ok = [legacy, current or legacy] + ([os.path.join(sd, "user", "rtvp_projects")] if sd else [])
        if is_project(ad) or os.path.normcase(ad) in {os.path.normcase(os.path.abspath(x)) for x in ok}:
            return ad
    return legacy


def last():
    p = _state().get("project_dir")
    return p if isinstance(p, str) and is_project(p) else None


def list_dirs(path=None):
    """Folder browser for the project dialog: sub folders of `path` (no files, no hidden folders)."""
    path = os.path.abspath(os.path.expanduser(path or "~"))
    if not os.path.isdir(path):
        raise ValueError(f"folder not found: {path}")
    dirs = []
    try:
        names = os.listdir(path)
    except PermissionError:
        names = []
    for n in sorted(names, key=str.lower):
        p = os.path.join(path, n)
        if n.startswith(".") or not os.path.isdir(p):
            continue
        dirs.append({"name": n, "path": p, "project": is_project(p)})
    parent = os.path.dirname(path)
    roots = [f"{c}:\\" for c in string.ascii_uppercase if os.path.isdir(f"{c}:\\")] if IS_WIN else ["/"]
    return {"path": path, "parent": parent if parent != path else None, "dirs": dirs, "is_project": is_project(path),
            "roots": roots, "home": os.path.expanduser("~")}


if __name__ == "__main__":  # self-check: python -m rt_vp.project_dir
    import tempfile
    with tempfile.TemporaryDirectory() as t:
        r = create(t, "My Film")
        assert is_project(r) and all(os.path.isdir(os.path.join(r, d)) for d in SUBDIRS)
        assert os.path.realpath(os.path.join(r, "input", "3d_assets")) == os.path.realpath(SHARED_ASSETS)
        assert select(r, "x") == r                       # a project opens as it is
        os.makedirs(os.path.join(t, "plain"))
        assert select(os.path.join(t, "plain"), "Film2") == os.path.join(t, "plain", "Film2")
        assert [d["name"] for d in list_dirs(t)["dirs"] if d["project"]] == ["My Film"]
        os.makedirs(os.path.join(t, "busy", "stuff"))
        try:
            create(t, "busy")
            raise AssertionError("non-empty non-project folder accepted")
        except ValueError:
            pass
    print("project_dir self-check ok")
