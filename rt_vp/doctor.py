"""RT 3D VP Studio kernel — `rtvp doctor`: is this machine ready, and how to fix what is not (0.8.2).

Every check returns {id, group, label, status: ok|warn|fail|info, detail, fix?}. Nothing here changes anything:
no downloads, no installs, no key values (the keys file is reported by variable NAME only).

  run(data_root, host=None, render=False, ...)   all checks -> {"status", "platform", "checks": [...]}
  render probe (--render)                         renders 2 frames of the quickstart sample in headless Chrome and
                                                  reports GPU / software mode and the WebGL renderer string
  routes(host)                                    GET /rt_3d_vp/doctor (both hosts; ?brief=1 = version only)
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request

from . import platform_util as pu

PLUGIN_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
ORDER = {"fail": 0, "warn": 1, "info": 2, "ok": 3}


def _c(cid, group, label, status, detail="", fix=None):
    d = {"id": cid, "group": group, "label": label, "status": status, "detail": detail}
    if fix:
        d["fix"] = fix
    return d


def web_build():
    """0.8.7: fingerprint of the editor's files (web/: paths, sizes, mtimes). The core page compares it with the one it
    loaded with and asks for a refresh when they differ (a ComfyUI tab survives plugin edits and server restarts)."""
    h = hashlib.sha1()
    root = os.path.join(PLUGIN_DIR, "web")
    for d, dirs, files in os.walk(root):
        dirs.sort()
        for f in sorted(files):
            try:
                st = os.stat(os.path.join(d, f))
            except OSError:
                continue
            h.update(f"{os.path.relpath(os.path.join(d, f), root)}|{st.st_size}|{st.st_mtime_ns}\n".encode())
    return h.hexdigest()[:16]


def plugin_version():
    try:
        import re
        with open(os.path.join(PLUGIN_DIR, "__init__.py"), encoding="utf-8") as f:
            m = re.search(r'__version__\s*=\s*"([^"]+)"', f.read())
        return m.group(1) if m else None
    except Exception:
        return None


def install_kind():
    parts = os.path.normpath(PLUGIN_DIR).split(os.sep)
    if "custom_nodes" in parts:
        return "comfyui_custom_node"
    if "site-packages" in parts or "dist-packages" in parts:
        return "pip_package"
    return "folder"


def _get_json(url, timeout=3.0):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def _first_line(argv, timeout=10):
    try:
        r = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
        return ((r.stdout or r.stderr or "").strip().splitlines() or [""])[0]
    except Exception as e:
        return f"({e.__class__.__name__})"


# ---------------------------------------------------------------------------------------------------------- checks
def check_python():
    out = []
    v = sys.version_info
    out.append(_c("python", "运行环境", "Python", "ok" if v >= (3, 10) else "fail",
                  f"{v.major}.{v.minor}.{v.micro}  {sys.executable}",
                  None if v >= (3, 10) else "需要 Python 3.10 或更高版本"))
    missing = []
    vers = []
    for mod, pipname in (("aiohttp", "aiohttp"), ("numpy", "numpy"), ("PIL", "Pillow")):
        try:
            m = __import__(mod)
            vers.append(f"{pipname} {getattr(m, '__version__', '?')}")
        except Exception:
            missing.append(pipname)
    out.append(_c("python_deps", "运行环境", "Python 依赖", "fail" if missing else "ok",
                  ", ".join(vers) + (f"；缺少 {', '.join(missing)}" if missing else ""),
                  f"{sys.executable} -m pip install {' '.join(missing)}" if missing else None))
    kind = install_kind()
    kind_zh = {"comfyui_custom_node": "ComfyUI 插件目录", "pip_package": "pip 安装包", "folder": "独立文件夹"}[kind]
    out.append(_c("plugin", "运行环境", "RT 3D VP Studio", "info",
                  f"版本 {plugin_version() or '?'}，{kind_zh}：{PLUGIN_DIR}；系统 {pu.os_name()}"))
    return out


def check_three():
    base = os.path.join(PLUGIN_DIR, "vendor_modules")
    out = []
    required = {"three-r187.0"}
    names = sorted(d for d in os.listdir(base) if os.path.isfile(os.path.join(base, d, "MANIFEST.json"))) if os.path.isdir(base) else []
    for name in sorted(set(names) | required):
        man = os.path.join(base, name, "MANIFEST.json")
        if not os.path.isfile(man):
            out.append(_c(f"three:{name}", "three.js", name, "fail", "缺少 MANIFEST.json",
                          f"在插件目录运行：{sys.executable} download_vendor.py"))
            continue
        files = json.load(open(man, encoding="utf-8")).get("files") or {}
        bad = []
        for f, h in files.items():
            p = os.path.join(base, name, f)
            try:
                with open(p, "rb") as fh:
                    if hashlib.sha256(fh.read()).hexdigest() != h:
                        bad.append(f)
            except OSError:
                bad.append(f)
        st = "ok" if not bad else ("fail" if name in required else "warn")
        out.append(_c(f"three:{name}", "three.js", name, st,
                      f"{len(files)} 个文件校验通过" if not bad else f"{len(bad)} 个文件缺失或被改动（例如 {bad[0]}）",
                      None if not bad else f"在插件目录运行：{sys.executable} download_vendor.py（会从 npm 下载固定版本并校验；连不上 npm 时可先设置环境变量 RTVP_NPM_REGISTRY=https://registry.npmmirror.com）"))
    return out


def check_data(data_root, host=None):
    out = []
    inp = host.input_dir() if host else os.path.join(data_root, "input")
    outp = host.output_dir() if host else os.path.join(data_root, "output")
    proj = host.projects_dir() if host else os.path.join(data_root, "user", "rtvp_projects")
    writable = True
    try:
        os.makedirs(outp, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".rtvp_doctor_", dir=outp)
        os.close(fd)
        os.remove(tmp)
    except Exception:
        writable = False
    out.append(_c("data", "数据目录", "数据目录", "ok" if writable else "fail",
                  f"{data_root}（输出 {outp}）",
                  None if writable else "输出目录不可写：换一个目录（--data-dir 或环境变量 RT_VP_DATA_DIR）"))
    assets = os.path.join(inp, "3d_assets")
    n_assets = sum(len(fs) for _, _, fs in os.walk(assets)) if os.path.isdir(assets) else 0
    n_proj = len([f for f in os.listdir(proj) if f.endswith(".rtvp.json")]) if os.path.isdir(proj) else 0
    stale = []
    if os.path.isdir(proj):
        for f in os.listdir(proj):
            if f.endswith(".lock"):
                try:
                    beat = json.load(open(os.path.join(proj, f), encoding="utf-8")).get("beat") or 0
                    if time.time() - float(beat) > 60:
                        stale.append(f[:-5])
                except Exception:
                    pass
    out.append(_c("projects", "数据目录", "项目和素材", "info",
                  f"{n_proj} 个项目（{proj}），input/3d_assets 里 {n_assets} 个文件"
                  + (f"；{len(stale)} 个过期的编辑锁（会自动失效）" if stale else "")))
    return out


def check_chrome():
    out = []
    from .headless import find_chrome
    ch = find_chrome()
    if not ch:
        out.append(_c("chrome", "渲染", "Chrome / Chromium", "fail", "没有找到",
                      "安装 Google Chrome 或 Chromium；装在非标准位置时用环境变量 RT_VP_CHROME 指定可执行文件"))
        return out
    ver = "" if pu.IS_WIN else _first_line([ch, "--version"])
    out.append(_c("chrome", "渲染", "Chrome / Chromium", "ok", f"{ver}  {ch}".strip()))
    # the GPU each kind of project renders on (the same probe the renderer uses)
    from . import headless as hl
    for label, webgpu in (("WebGL 项目", False), ("WebGPU 项目", True)):
        notes = []
        mode = hl.gl_modes(ch, hl.default_mode(), webgpu, log=notes.append)[0]
        soft = mode == "swiftshader"
        gl = "" if soft else hl.probe_gl(ch, mode, webgpu) or "探测没有回答，渲染时直接尝试"
        out.append(_c("gpu", "渲染", f"显卡（{label}）", "warn" if soft else "ok",
                      "没有可用的显卡，用软件渲染（能用，但很慢，建议用草稿画质）" if soft else f"{mode}：{gl}",
                      "检查显卡驱动；Linux 还需要 EGL（WebGPU 需要 Vulkan）" if soft else None))
    return out


def check_render(log=None):
    """Render 2 frames of the quickstart sample at 160 px through the standalone headless path."""
    from . import samples
    from .standalone import StandaloneHost, StandaloneServer, render_shot
    from .render_request import build_render_request, prepare_stage_output
    try:
        scene = samples.scene_of("quickstart")
    except Exception as e:
        return [_c("render", "渲染", "试渲染", "warn", f"没有示例场景：{e}")]
    for sh in scene.get("camera_shots") or []:
        sh["end"] = min(int(sh.get("end") or 2), int(sh.get("start") or 0) + 2)
    tmp = tempfile.mkdtemp(prefix="rtvp_doctor_")
    lines = []
    srv = None
    try:
        srv = StandaloneServer(StandaloneHost(data_root=tmp)).start()
        stage = prepare_stage_output(scene)
        req = build_render_request(stage, None, ["shader"], 160, 90)
        t0 = time.time()
        res = render_shot(srv, stage, req, timeout=240, log=lambda m: lines.append(str(m)))
        dt = time.time() - t0
        mode = str(res.get("renderer") or "")
        gl = res.get("gl_renderer") or "?"
        soft = "swiftshader" in mode or "SwiftShader" in str(gl)
        return [_c("render", "渲染", "试渲染", "warn" if soft else "ok",
                   f"{mode}，{dt:.1f} 秒；WebGL：{gl}",
                   "现在是软件渲染（很慢）：检查显卡驱动；Linux 无桌面时需要 EGL，或设置 RT_VP_CHROME_GL=gpu 再试" if soft else None)]
    except Exception as e:
        return [_c("render", "渲染", "试渲染", "fail", f"{e}；{' / '.join(lines[-3:])}",
                   "先确认 Chrome 检查通过；用 rtvp render <项目> 看完整日志")]
    finally:
        if srv:
            try:
                srv.stop()
            except Exception:
                pass
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)


def check_ffmpeg():
    ff, fp = pu.find_ffmpeg(), pu.find_ffprobe()
    out = []
    if ff:
        out.append(_c("ffmpeg", "视频", "ffmpeg", "ok", f"{_first_line([ff, '-version'])[:60]}  {ff}"))
    else:
        out.append(_c("ffmpeg", "视频", "ffmpeg", "warn", "没有找到：不会生成 MP4 预览，也不能拼接成片",
                      "安装 ffmpeg 并加入 PATH（或 pip install imageio-ffmpeg；也可用 RT_VP_FFMPEG 指定路径）"))
    if fp:
        out.append(_c("ffprobe", "视频", "ffprobe", "ok", fp))
    else:
        out.append(_c("ffprobe", "视频", "ffprobe", "warn", "没有找到：拼接成片需要它",
                      "安装完整的 ffmpeg（含 ffprobe），或用 RT_VP_FFPROBE 指定路径"))
    return out


def check_modeling(input_dir=None):
    """0.9.1 build_model backends: kit is built in; sand3d is optional, its own Python (sand3d_build.py)"""
    from . import sand3d_build
    out = [_c("model_kit", "建模", "build_model kit", "ok", "内置（JavaScript 零件库，在浏览器里运行）")]
    py = sand3d_build.default_python()
    if sand3d_build.available():
        out.append(_c("model_sand3d", "建模", "build_model sand3d", "ok", py))
    else:
        out.append(_c("model_sand3d", "建模", "build_model sand3d", "info",
                      "没装（可选）：布尔、圆角、放样、关节、草木苔藓用它；没装时用 kit 或 place_asset",
                      "装一次（约 900 MB）：" + sand3d_build.SETUP))
    from . import bob_build  # 0.9.2
    exe = bob_build.default_binary()
    if bob_build.available():
        out.append(_c("model_bob", "建模", "build_model bob", "ok", exe))
    else:
        out.append(_c("model_bob", "建模", "build_model bob", "info",
                      "没装（可选）：精确布尔、倒角、齿轮、螺纹，毫秒级出模并返回每个零件的检查结果；没装时用 kit 或 sand3d",
                      "自己装（1 MB，Linux x86-64；Windows 走 WSL）：" + bob_build.INSTALL))
    from . import blender_build, human_build  # 0.9.3
    if blender_build.available():
        out.append(_c("model_blender", "建模", "build_model blender / human", "ok", blender_build.default_binary() or "sand3d 环境里的 Blender 模块"))
    else:
        out.append(_c("model_blender", "建模", "build_model blender / human", "info",
                      "没有 Blender（可选）：人物、衣服、头发、精细雕刻用它；没有时人物用内置角色", blender_build.SETUP))
    data = human_build.data_folder(input_dir) if input_dir else None
    from . import comfyui_build
    cli = comfyui_build.client({})
    try:
        cli._req("GET", "/system_stats", timeout=2)
        out.append(_c("model_comfyui", "建模", "build_model comfyui", "ok", f"{cli.url} 在运行"))
    except Exception:  # noqa: BLE001
        out.append(_c("model_comfyui", "建模", "build_model comfyui", "info", f"{cli.url} 没有在运行；用时先启动，或在 op 里用 comfy_url 指定别的机器"))
    out.append(_c("model_gnm", "建模", "人物参考数据 GNM", "ok" if data else "info", data or "还没下载：第一次做人物时自动下载（约 135 MB，Apache-2.0）"))
    from . import tsubunova_render  # 0.9.2
    ok, what = tsubunova_render.available()
    if ok:
        out.append(_c("fx_tsubunova", "特效", "add_flipbook TsubuNova", "ok", what))
    else:
        out.append(_c("fx_tsubunova", "特效", "add_flipbook TsubuNova", "info",
                      f"没装（可选，{what}）：把 TsubuNova 的特效按镜头角度渲染成序列帧；没装时可以在 TsubuNova 里自己导出序列帧，"
                      "用 add_flipbook 的 file 放进来", "自己装：" + tsubunova_render.INSTALL))
    return out


def check_keys():
    from . import keys
    env = dict(os.environ)
    rep = keys.load_keys_file(environ=env)
    path = rep.get("path")
    err = rep.get("error")
    names = sorted(set(rep.get("loaded") or []) | set(rep.get("kept") or []))
    if err and "refused" in str(err):
        return [_c("keys", "生成", "API 密钥文件", "warn", f"{path}：{err}", f"chmod 600 {path}")]
    if err:
        return [_c("keys", "生成", "API 密钥文件", "info", f"{path or '未启用'}：{err}（托管模型需要时再配置）")]
    return [_c("keys", "生成", "API 密钥文件", "ok", f"{path}：{', '.join(names) or '没有可用的变量'}（只列名字）")]


def check_models(timeout=12.0):
    import threading
    box = {}

    def work():
        try:
            from .gen import list_models
            box["models"] = list_models(check=True)
        except Exception as e:
            box["error"] = str(e)
    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(timeout)
    if "models" not in box:
        return [_c("models", "生成", "生成模型", "warn", box.get("error") or f"检查超过 {timeout:.0f} 秒")]
    ms = box["models"]
    ok = [m["id"] for m in ms if m.get("available")]
    return [_c("models", "生成", "生成模型", "ok" if ok else "info",
               f"{len(ok)}/{len(ms)} 个可用" + (f"：{', '.join(ok[:8])}{' …' if len(ok) > 8 else ''}" if ok else
                                              "（本地模型需要 ComfyUI 在运行；托管模型需要密钥）"))]


def check_comfy(data_root, self_is_comfy=False):
    from . import comfy_launcher as cl
    url = cl.engine_url()
    if self_is_comfy:
        return [_c("comfy", "ComfyUI", "ComfyUI", "ok", f"当前就在 ComfyUI 里运行（版本 {plugin_version()}）")]
    if not cl.reachable(url):
        argv, _, how = cl.launch_command(data_root)
        return [_c("comfy", "ComfyUI", "ComfyUI", "info",
                   f"{url} 没有运行；" + (f"可以从工作室一键启动（{how}）" if argv else f"无法一键启动：{how}"),
                   None if argv else "设置 RTVP_COMFY_LAUNCH 为启动 ComfyUI 的命令，或让数据目录指向 ComfyUI 根目录")]
    try:
        info = _get_json(url + "/rt_3d_vp/doctor?brief=1")
    except Exception:
        info = None
    if not info:
        return [_c("comfy", "ComfyUI", "ComfyUI", "warn", f"{url} 在运行，但没有加载 RT 3D VP 插件（或版本早于 0.8.2）",
                   "把插件放进 ComfyUI/custom_nodes 后重启 ComfyUI")]
    mine, theirs = plugin_version(), info.get("plugin_version")
    same_dir = os.path.normcase(os.path.realpath(info.get("plugin_dir") or "")) == os.path.normcase(os.path.realpath(PLUGIN_DIR))
    st = "ok" if mine == theirs else "warn"
    detail = f"{url} 运行中，插件版本 {theirs}" + ("（和这里是同一份插件）" if same_dir else f"（插件位置 {info.get('plugin_dir')}）")
    return [_c("comfy", "ComfyUI", "ComfyUI", st, detail,
               None if st == "ok" else f"两边插件版本不一致（这里 {mine}）：更新后重启 ComfyUI")]


def check_studio():
    url = (os.environ.get("RT_VP_STANDALONE_URL") or "http://127.0.0.1:8199").rstrip("/")
    try:
        info = _get_json(url + "/rt_3d_vp/standalone/info", timeout=2)
    except Exception:
        return [_c("studio", "工作室", "独立工作室", "info", f"{url} 没有运行（rtvp serve 启动）")]
    pr = (info.get("project") or {}).get("name") if isinstance(info.get("project"), dict) else info.get("project")
    return [_c("studio", "工作室", "独立工作室", "ok",
               f"{url} 运行中，{info.get('editors_connected', 0)} 个编辑器页面" + (f"，项目 {pr}" if pr else ""))]


def check_mcp():
    script = os.path.join(PLUGIN_DIR, "mcp_server.py")
    msg = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n"
    try:
        p = subprocess.run([sys.executable, "-X", "utf8", script], input=msg, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20)
        n = len(json.loads(p.stdout.splitlines()[0])["result"]["tools"])
    except Exception as e:
        return [_c("mcp", "智能体", "MCP 服务", "fail", f"mcp_server.py 没有正常应答：{e}",
                   f"手动运行看报错：{sys.executable} {script}")]
    import shutil
    exe = shutil.which("rtvp-mcp")
    cmd = (f'claude mcp add rt-3d-vp -- "{exe}"' if exe and install_kind() == "pip_package"
           else f'claude mcp add rt-3d-vp -- "{sys.executable}" "{script}"')
    return [_c("mcp", "智能体", "MCP 服务", "ok", f"{n} 个工具；在 Claude Code 里注册：{cmd}")]


# ---------------------------------------------------------------------------------------------------------- run
def run(data_root=None, host=None, render=False, models=True, mcp=True, log=None):
    if data_root is None and host is not None:
        data_root = getattr(host, "data_root", None) or os.path.dirname(host.input_dir())
    is_comfy = getattr(host, "name", "") == "comfyui"
    checks = []
    for fn in (check_python, check_three, lambda: check_data(data_root, host), check_chrome):
        try:
            checks += fn()
        except Exception as e:
            checks.append(_c("error", "内部", getattr(fn, "__name__", "check"), "warn", f"检查出错：{e}"))
    if render:
        checks += check_render(log)
    checks += check_ffmpeg()
    checks += check_modeling(host.input_dir() if host is not None else data_root and os.path.join(data_root, "input"))
    checks += check_keys()
    if models:
        checks += check_models()
    checks += check_comfy(data_root, self_is_comfy=is_comfy)
    if not is_comfy:
        checks += check_studio()
    if mcp:
        checks += check_mcp()
    worst = min((ORDER[c["status"]] for c in checks), default=3)
    status = {0: "fail", 1: "warn"}.get(worst, "ok")
    return {"status": status, "platform": pu.os_name(), "plugin_version": plugin_version(), "plugin_dir": PLUGIN_DIR,
            "install": install_kind(), "data_root": data_root, "checks": checks}


ICON = {"ok": "✓", "warn": "!", "fail": "✗", "info": "·"}


def format_text(rep):
    lines = [f"RT 3D VP Studio {rep.get('plugin_version') or ''} 环境检查（{rep.get('platform')}）", ""]
    group = None
    for c in rep["checks"]:
        if c["group"] != group:
            group = c["group"]
            lines.append(f"[{group}]")
        lines.append(f"  {ICON[c['status']]} {c['label']}：{c['detail']}")
        if c.get("fix"):
            lines.append(f"      修复：{c['fix']}")
    n = {s: sum(1 for c in rep["checks"] if c["status"] == s) for s in ICON}
    lines += ["", {"ok": "全部就绪。", "warn": "可以使用，但有需要注意的项。", "fail": "有必须修复的项。"}[rep["status"]]
              + f"（通过 {n['ok']}，提示 {n['info']}，注意 {n['warn']}，失败 {n['fail']}）"]
    return "\n".join(lines)


def routes(host):
    from aiohttp import web
    import asyncio

    async def _doctor(request):
        if request.query.get("brief"):
            return web.json_response({"status": "ok", "host": getattr(host, "name", None), "plugin_version": plugin_version(),
                                      "plugin_dir": PLUGIN_DIR, "install": install_kind(), "web_build": web_build()})
        loop = asyncio.get_running_loop()
        rep = await loop.run_in_executor(None, lambda: run(host=host, render=False,
                                                           models=request.query.get("models") != "0",
                                                           mcp=request.query.get("mcp") == "1"))
        return web.json_response(rep)

    return [("GET", "/rt_3d_vp/doctor", _doctor)]
