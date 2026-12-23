#!/usr/bin/env python3
"""RT 3D VP Studio — import a Blender scene (.blend) in one go.

    python3 rt_blend.py scene.blend             convert it, make a project of it, open it in the studio
    python3 rt_blend.py scene.blend --watch     the same, then again every time the .blend is saved
    python3 rt_blend.py scene.blend --no-open   only the files

The .blend stays the source and is never written. Import it again after changing it: what was changed in the studio (camera moves, shots,
moved parts, lamps, settings) stays, everything else follows the .blend. Object textures that need baking are kept and only made again for
objects whose shape or material changed. A .blend is known by its path: moved or renamed, it becomes a new project.

Needs Blender's Python: the sand3d environment of build_model (RTVP_SAND3D_PYTHON or its default place; tested with 4.5), or
--blender <Blender program> for files saved by a newer Blender (tested with 5.3.1). Result: <project folder>/<name>.rtvp.json and
<project folder>/input/3d_assets/scenes/blend/<name>_<id>/. Conversion: rt_vp/blend_convert.py; playback: scenes/blend/scene.js.
Not carried over (each import lists what it met): volumes, compositor, light linking, animated textures, lens shift (the camera is
turned instead). In real time light does not bounce; shots inside something get the light that Cycles finds there during the import
instead of the sky. The studio's path tracer takes about 20 million triangles and 300 pictures, and leaves out what only casts shadows.
Check: tests/regress/blend_check.py
"""
import argparse
import glob
import hashlib
import importlib
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

import rtvp  # the launcher next to this file: finds a Python with the plugin's packages, loads the plugin without ComfyUI

HERE = os.path.dirname(os.path.abspath(__file__))
CONVERTER = os.path.join(HERE, "rt_vp", "blend_convert.py")
FILES = r"(scene|sky|sky_light|view)_[0-9a-f]+\.(?:glb|hdr|cube)"  # what the converter makes, each named after its content


def say(text):
    print(f"[blend] {text}", flush=True)


def part(name):
    """rt_vp/<name>.py"""
    if "rt3dvp" not in sys.modules:
        rtvp._load_plugin_package()
    return importlib.import_module("rt3dvp.rt_vp." + name)


# ------------------------------------------------------------------------------------------------ .blend -> files
def stamp(paths):
    return {p: [os.path.getsize(p), os.stat(p).st_mtime_ns] if os.path.isfile(p) else None for p in paths}


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def made(X):
    """The files of an import. -> {kind: file name}"""
    return {re.fullmatch(FILES, f)[1]: f for f in (X["glb"], X["tone"].get("lut"), *(X["env"] or {}).values()) if f}


def convert(blend, out, blender=None, force=False):
    """Run Blender if the .blend, its libraries, its textures or the converter changed. -> what scene.json says"""
    with open(CONVERTER, "rb") as f:
        version = hashlib.md5(f.read()).hexdigest()
    state = os.path.join(out, "state.json")
    old, X = load(state), load(os.path.join(out, "scene.json"))
    if not force and old and X and old["version"] == version and stamp(old["files"]) == old["files"] and all(
            os.path.isfile(os.path.join(out, f)) for f in made(X).values()):
        say("和上次相同，不用重新转换")
        return X
    sand3d = part("sand3d_build")
    if blender:
        cmd = [blender, "-b", "--factory-startup", "--python-exit-code", "1", "-P", CONVERTER, "--", blend, out]
    elif os.path.isfile(sand3d.default_python()):
        cmd = [sand3d.default_python(), "-I", "-B", "-X", "utf8", CONVERTER, blend, out]
    else:
        raise RuntimeError(f"没有可用的 Blender。装一次 sand3d 环境：{sand3d.SETUP}\n或用 --blender 指定 Blender 程序")
    before, log = stamp([blend]), []
    os.makedirs(out, exist_ok=True)
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
    try:
        for line in p.stdout:
            if line.startswith("RTVP "):
                say(line[5:].rstrip())
            elif " | INFO: " not in line:
                log = log[-60:] + [line]
        code = p.wait()
    finally:
        if p.poll() is None:
            p.kill()
    if code:
        why = [x.strip() for x in log if x.strip()] or [f"Blender 退出代码 {code}"]
        raise RuntimeError(f"转换失败：{why[-1]}\n详细信息：\n" + "".join(log[-25:]))
    X = load(os.path.join(out, "scene.json"))
    with open(state, "w", encoding="utf-8") as f:
        json.dump({"version": version, "files": {**stamp(X["deps"]), **before}}, f, ensure_ascii=False)
    return X


# ------------------------------------------------------------------------------------------------ files -> project
def thin(frames, rows, tol):
    """The keys that linear interpolation needs to come back to every frame's value within tol; one key: it never changes."""
    keep, todo = {0, len(rows) - 1}, [(0, len(rows) - 1)]
    while todo:
        a, b = todo.pop()
        worst, at = tol, None
        for i in range(a + 1, b):
            t = (i - a) / (b - a)
            d = max(abs(x + (y - x) * t - z) for x, y, z in zip(rows[a], rows[b], rows[i]))
            if d > worst:
                worst, at = d, i
        if at is not None:
            keep.add(at)
            todo += [(a, at), (at, b)]
    keep = sorted(keep)
    return [frames[0:1], rows[0:1]] if len(keep) == 2 and rows[0] == rows[-1] else [[frames[i] for i in keep], [rows[i] for i in keep]]


def build(X, folder, name):
    """scene.json -> the studio's scene: the module, native cameras and shots, layers, sky, look."""
    def ident(*what):  # the same thing keeps its id from import to import
        return "blend_" + hashlib.md5("|".join(map(str, what)).encode()).hexdigest()[:8]
    ids, frames, cams, shots = {n: ident(n) for n in X["cams"]}, list(range(X["start"], X["end"] + 1)), [], []
    for n, c in X["cams"].items():
        k, keys = c["keys"], {}
        for channel, tol in (("position", 1e-4), ("rotation", 1e-3), ("fov", 1e-3)):
            f, v = thin(frames, [x[channel] if channel != "fov" else [x[channel]] for x in k], tol)
            if len(f) > 1:
                keys[channel] = [dict(frame=a, value=b if channel != "fov" else b[0], interpolation="linear") for a, b in zip(f, v)]
        fov = round(k[0]["fov"], 1)  # as the studio stores it
        cams.append(dict(id=ids[n], name=n, type="camera", color="#ffd166", is_active=n == X["active"], fov=fov, userFov=fov,
                         focalLengthMm=round(12 / math.tan(math.radians(k[0]["fov"]) / 2), 2), focusDistance=k[0]["focus"],
                         near=c["near"], far=c["far"], userFar=c["far"], pos=k[0]["position"], rot=k[0]["rotation"], scale=[1, 1, 1],
                         rotationOrder="YXZ", aimMode="free", **({"originalKeyframes": keys} if keys else {})))
    for i, (n, f, c) in enumerate(X["shots"]):
        i_d = ident("shot", n, c, sum(q[0] == n and q[2] == c for q in X["shots"][:i]))
        shots.append(dict(id=i_d, rowId=i_d, name=n, enabled=True, cameraId=ids[c], cameraName=c, start=max(f, X["start"]),
                          end=X["shots"][i + 1][1] if i + 1 < len(X["shots"]) else X["end"] + 1))
    at = f"scenes/blend/{folder}/"
    q = dict(ssaa=2, ao=dict(radius=round(min(20, max(0.05, X["stats"]["radius"] * 0.07)), 2)),
             color=dict(mode=X["tone"]["mode"], exposure=X["tone"]["exposure"]))
    if "lut" in X["tone"]:
        q["lut"] = f"file:{at}{X['tone']['lut']}"
    seen = [X["cams"][c] for _, _, c in X["shots"]]
    if seen and all(c["dof"] for c in seen):
        q["dof"] = dict(fstop=seen[0]["keys"][0]["fstop"], focus="auto", samples=16)
    if X["shutter"]:
        q["motion_blur"] = dict(samples=8, shutter=min(1, X["shutter"]))
    at, sky = "3d_assets/" + at, X["env"]
    env = dict(background="image", image=at + sky["image"], light_image=at + sky["light_image"] if "light_image" in sky else "", lighting=1,
               background_intensity=1, fog=dict(mode="none")) if sky else dict(background="color", color="#000000", lighting=0, fog=dict(mode="none"))
    (w, h), end = X["size"], X["end"] + 1
    groups = X["groups"] + ["灯光"] * (X["stats"]["lamps"] > 0)

    def layer(n, o):
        return dict(id=ident("layer", n), name=n, enabled=True, solo=False, locked=False, allowSharedObjects=False, objectIds=o)
    return dict(schema="rt-scene/1", meta=dict(start=0, end=end, start_frame=0, end_frame=end, total_frames=end, fps=X["fps"], width=w, height=h,
                                               target_resolution=dict(width=w, height=h)),
                studio_lighting_enabled=False, viewport_fx=dict(enabled=True, follow=True, ao=True, lut="none"),
                render_profile=dict(lighting="standard", quality=q), environment=env,
                active_camera_id=ids.get(X["active"], ""), camera_shots=shots,
                scene_layers=[layer("全部", ["blend"] + [c["id"] for c in cams])] + [layer(g, ["blend/" + g]) for g in dict.fromkeys(groups)],
                objects=[dict(id="blend", name=name, type="scene_module", src="blend/scene.js", params=dict(file=f"{folder}/{X['glb']}"),
                              pos=[0, 0, 0], rot=[0, 0, 0], scale=[1, 1, 1])] + cams)


def same(cur, old):
    """Is this still the imported value? (The studio rounds numbers and adds fields of its own.)"""
    if isinstance(old, dict):
        return isinstance(cur, dict) and all(k in cur and same(cur[k], v) for k, v in old.items())
    if isinstance(old, list):
        return isinstance(cur, list) and len(cur) == len(old) and all(same(a, b) for a, b in zip(cur, old))
    if isinstance(old, (int, float)) and isinstance(cur, (int, float)):
        return abs(cur - old) <= 2e-3 + 1e-5 * abs(old)
    return cur == old


def merge(cur, old, new, kept, where=()):
    """Three-way merge: what is still as it was imported takes the new value, what was changed in the studio stays (listed in `kept`)."""
    by = lambda v: {x["id"]: x for x in v} if v and all(isinstance(x, dict) and "id" in x for x in v) else None  # noqa: E731
    if isinstance(cur, list) and isinstance(new, list):
        if by(new) or by(old or []):
            return list(merge(by(cur) or {}, by(old or []) or {}, by(new) or {}, kept, where).values())
        if new and all(isinstance(x, str) for x in cur + new):  # members of a layer
            return [x for x in cur if x in new or x not in (old or [])] + [x for x in new if x not in cur and x not in (old or [])]
    if isinstance(cur, dict) and isinstance(new, dict):
        old, out = old if isinstance(old, dict) else {}, dict(cur)
        for k in [*new, *(k for k in old if k not in new)]:
            what = new.get(k, old.get(k))
            path = (*where, what.get("name", k) if isinstance(what, dict) else k)
            if k in new and k in cur:
                out[k] = merge(cur[k], old.get(k), new[k], kept, path)
            elif k in new and k not in old:
                out[k] = new[k]
            elif k in cur and k not in new:  # gone from the .blend
                if same(cur[k], old[k]):
                    del out[k]
                else:
                    kept.append(path)
        return out
    if same(cur, new):
        return cur
    if old is None or same(cur, old):
        return new
    kept.append(where)
    return cur


def project_of(projects, name, folder):
    """The project of this .blend, or where to put it: never over one that is something else."""
    n = 1
    while True:
        path = os.path.join(projects, name + (f"_{n}" if n > 1 else "") + ".rtvp.json")
        scene = (load(path) or {}).get("scene") or {}
        if not os.path.exists(path) or any(o.get("src") == "blend/scene.js" and str((o.get("params") or {}).get("file")).startswith(folder + "/")
                                           for o in scene.get("objects") or []):
            return path
        n += 1


def write_project(X, out, projects, path):
    """Make the project, or bring it up to date with the .blend."""
    pr, folder, now = part("project").ProjectStore(projects), os.path.basename(out), made(X)
    new, base = build(X, folder, os.path.basename(path)[:-len(".rtvp.json")]), os.path.join(out, "imported.json")
    text = json.dumps(new, ensure_ascii=False)
    if os.path.exists(path):
        pr.open(path)
        kept = []
        # without the record of the last import nobody can tell what was changed in the studio: all of it stays
        scene = json.dumps(merge(pr.scene, load(base) or new, new, kept), ensure_ascii=False)
        # the studio keeps copies of its own (the last hand-made environment, duplicated objects): they get the new files too
        pr.scene = json.loads(re.sub(re.escape(folder) + "/" + FILES, lambda m: f"{folder}/{now[m[1]]}" if m[1] in now else m[0], scene))
        if kept:
            what = {"environment": "环境", "render_profile": "渲染设置", "meta": "时长和画幅", "viewport_fx": "视口预览"}
            say("保留你在 RTVP 里改过的：" + "、".join(dict.fromkeys(what.get(k[0]) or str(k[min(1, len(k) - 1)]) for k in kept)))
    else:
        pr.new(os.path.basename(path)[:-len(".rtvp.json")])
        pr.scene = new
    pr.save(path)
    with open(base, "w", encoding="utf-8") as f:
        f.write(text)


def tidy(X, out, projects):
    """Delete what earlier imports left, except what a project (a copy under another name) still uses."""
    used = [*made(X).values()]
    for p in glob.glob(os.path.join(glob.escape(projects), "*.rtvp.json")):
        with open(p, encoding="utf-8", errors="replace") as f:
            used += [m[0] for m in re.finditer(FILES, f.read())]
    for f in os.listdir(out):
        if re.fullmatch(FILES, f) and f not in used:
            os.remove(os.path.join(out, f))


# ------------------------------------------------------------------------------------------------ the running studio
def call(port, route, body=None, timeout=60):
    r = urllib.request.Request(f"http://127.0.0.1:{port}/rt_3d_vp/standalone/{route}", None if body is None else json.dumps(body).encode(),
                               {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=timeout) as f:
            return json.loads(f.read() or b"{}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"RTVP 工作室没有接受（{e.code}）：{e.read().decode('utf-8', 'replace')[:300]}") from None


def running(port):
    try:
        return call(port, "info", timeout=2)
    except (RuntimeError, OSError, ValueError):
        return None


def run(a):
    """One import. -> {file: stamp} that it was made from"""
    blend = os.path.abspath(a.blend)
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", a.name or os.path.splitext(os.path.basename(blend))[0]).strip("._") or "blend"
    live = None if a.data_dir else running(a.port)
    if live:
        root, projects = live["data_root"], live["projects_dir"]
    else:
        host, last = part("standalone").StandaloneHost(data_root=a.data_dir), part("project_dir").last()
        if last and not a.data_dir:
            host.set_project_dir(last)
        root, projects = host.data_root, a.data_dir and host.data_root or host.projects_dir()
    folder = f"{name}_{hashlib.md5(blend.encode()).hexdigest()[:6]}"
    out = os.path.join(root, "input", "3d_assets", "scenes", "blend", folder)
    X = convert(blend, out, a.blender, a.force)

    path, live = project_of(projects, name, folder), None if a.data_dir else running(a.port)  # converting takes a while: look again
    shown = call(a.port, "project") if live else {}
    mine = bool(shown.get("path")) and os.path.realpath(shown["path"]) == os.path.realpath(path)
    lock = part("project_link").lock_state(path)
    if mine:
        call(a.port, "project/save", {})  # the open page's latest edits go to its file first
    elif lock["alive"]:
        raise RuntimeError(f"{path} 正在别处打开（{lock.get('label') or lock.get('holder')}）。在那边保存并关掉，再导入一次")
    write_project(X, out, projects, path)
    s = X["stats"]
    say(f"项目：{path}")
    say(f"{s['meshes']} 个网格、{s['materials']} 种材质、{s['lamps']} 盏灯、{len(X['cams'])} 台相机、{len(X['shots'])} 个镜头，"
        f"GLB {s['bytes'] / 1e6:.1f} MB")
    for n in X["notes"]:
        say(f"注意：{n}")
    if mine or live and not a.no_open and not shown.get("dirty"):
        call(a.port, "project/open", {"path": path})
        if not a.no_open and live["editors_connected"] <= live["background_editor"]:  # nobody is looking
            webbrowser.open(f"http://127.0.0.1:{a.port}/studio")
        say("已在 RTVP 工作室里打开")
    elif live and not a.no_open:
        say(f"工作室里的项目 {shown.get('name')} 有没保存的修改，没有替你切换：先保存它，再在工作室里打开 {os.path.basename(path)}")
    elif not a.no_open:
        where = ["--data-dir", a.data_dir] if a.data_dir else []
        part("platform_util").popen_detached([sys.executable, os.path.join(HERE, "rtvp.py"), *where, "studio", "--port", str(a.port), path],
                                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        say("正在启动 RTVP 工作室")
    tidy(X, out, projects)
    return load(os.path.join(out, "state.json"))["files"]


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("blend")
    p.add_argument("--name", help="project name (default: the file's name)")
    p.add_argument("--watch", action="store_true", help="import again every time the .blend is saved (Ctrl+C ends it)")
    p.add_argument("--no-open", action="store_true", help="do not touch the studio")
    p.add_argument("--force", action="store_true", help="convert even if nothing changed")
    p.add_argument("--blender", help="Blender program to use instead of the bundled bpy")
    p.add_argument("--data-dir", help="write to this folder instead of the studio's current project folder")
    p.add_argument("--port", type=int, default=8199, help="port of the studio")
    a = p.parse_args()
    if not os.path.isfile(a.blend):
        p.error(f"找不到文件：{a.blend}")
    while True:
        files = stamp([os.path.abspath(a.blend)])
        try:
            files = run(a)
        except (RuntimeError, OSError) as e:
            say(str(e))
            if not a.watch:
                sys.exit(1)
        if not a.watch:
            return
        say("等待 Blender 保存…（Ctrl+C 结束）")
        now = files
        while now == files or stamp(files) != now:  # nothing yet, or still being written
            now = stamp(files)
            time.sleep(1)


if __name__ == "__main__":
    try:
        python = rtvp._missing_deps() and not os.environ.get("RTVP_REEXEC") and rtvp._comfy_setup().python()
        if python:  # any Python can start this, as with rtvp.py
            sys.exit(subprocess.call([python, os.path.abspath(__file__), *sys.argv[1:]], env={**os.environ, "RTVP_REEXEC": "1"}))
        main()
    except KeyboardInterrupt:
        pass
