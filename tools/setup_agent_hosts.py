#!/usr/bin/env python3
"""Register RT 3D VP Studio with other agent hosts: OpenAI Codex CLI/desktop and Google
Antigravity. One MCP server (mcp_server.py) serves both the standalone studio (:8199) and the
ComfyUI plugin (:8188).

  python3 tools/setup_agent_hosts.py --all                 # Claude Code hooks + Codex + Antigravity
  python3 tools/setup_agent_hosts.py --claude              # Claude Code only: monitor Send wakes the session
  python3 tools/setup_agent_hosts.py --antigravity         # Antigravity only (a plugin in ~/.gemini/config/plugins/)
  python3 tools/setup_agent_hosts.py --codex --profile lite # Codex with the 15 core tools only
  python3 tools/setup_agent_hosts.py --all --dry-run       # show what would change
  python3 tools/setup_agent_hosts.py --check               # MCP handshake + host listings
  python3 tools/setup_agent_hosts.py --all --uninstall     # remove the blocks / links again

Every edit sits between `# >>> rtvp-agent-hosts >>>` / `# <<< rtvp-agent-hosts <<<` markers (re-running replaces it)
and the original file is copied to <file>.rtvp-bak-<timestamp> first. API keys are never written anywhere.
See docs/AGENT_HOSTS.md.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

PLUGIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MCP_SERVER = os.path.join(PLUGIN, "mcp_server.py")
RT_CTL = os.path.join(PLUGIN, "rt_ctl.py")
SKILL_DIR = os.path.join(PLUGIN, "skills", "rt-3d-vp")
HOME = os.path.expanduser("~")
CODEX_HOME = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")
# Antigravity's global customization root (shared by the app, the IDE and the CLI): plugins/<name>/ bundle MCP servers,
# rules, skills and hooks
AGY_CONFIG = os.environ.get("ANTIGRAVITY_CONFIG") or os.path.join(HOME, ".gemini", "config")
AGY_MARK = ".rtvp-agent-hosts"   # marks the plugin folder as ours (--uninstall removes only that)
BEGIN, END = "# >>> rtvp-agent-hosts >>>", "# <<< rtvp-agent-hosts <<<"
SERVER_NAME = "rt-3d-vp"  # same name as the Claude Code registration

# "lite" = the everyday loop only (~30% fewer schema tokens)
LITE_TOOLS = ["rt_doctor", "rt_inspect_stage", "rt_validate_ops", "rt_apply_stage_ops", "rt_lint_stage", "rt_list_assets", "rt_library",
              "rt_capture_preview", "rt_render_shot", "rt_configure_shots_out_and_queue", "rt_list_gen_models",
              "rt_generate", "rt_gen_job", "rt_monitor_status", "rt_get_review_feedback"]


def _comfy_setup():
    """rt_vp/comfy_setup.py (standard library only) without importing the plugin package"""
    import importlib.util
    spec = importlib.util.spec_from_file_location("rtvp_comfy_setup", os.path.join(PLUGIN, "rt_vp", "comfy_setup.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def pick_python():
    """The ComfyUI Python has aiohttp/numpy/Pillow (rt_doctor runs rtvp.py with the same interpreter): RTVP_PYTHON or the
    one `rtvp setup` recorded, else the venv / python_embeded of the ComfyUI this plugin sits in."""
    return _comfy_setup().python() or sys.executable


def _is_link(p):
    """a symlink, or a Windows directory junction (what link_skill makes there)"""
    return os.path.islink(p) or (getattr(os.path, "isjunction", None) or (lambda _p: False))(p)


def server_env(args, agent):
    # RTVP_AGENT: the name this host answers the RT Monitor under (0.8.3: messages, read marks and cards are per agent)
    env = {"PYTHONIOENCODING": "utf-8", "RT_VP_STANDALONE_URL": args.studio_url, "RTVP_AGENT": agent}
    if args.target:
        env["RTVP_MCP_TARGET"] = args.target
    return env


# ---------------------------------------------------------------- marker blocks
def strip_block(text):
    return re.sub(r"\n?" + re.escape(BEGIN) + r".*?" + re.escape(END) + r"\n?", "\n", text, flags=re.S).rstrip() + "\n"


def write_with_backup(path, new_text, dry, label):
    old = open(path, encoding="utf-8").read() if os.path.exists(path) else ""
    if old == new_text:
        print(f"  = {label}: unchanged ({path})")
        return False
    if dry:
        print(f"  ~ {label}: would update {path}")
        return True
    if os.path.exists(path):
        bak = f"{path}.rtvp-bak-{time.strftime('%Y%m%d-%H%M%S')}"
        shutil.copy2(path, bak)
        print(f"  backup: {bak}")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(new_text)
    print(f"  + {label}: updated {path}")
    return True


def link_skill(dst, dry, remove=False):
    if remove:
        if _is_link(dst) and os.path.realpath(dst) == os.path.realpath(SKILL_DIR):
            print(f"  - skill link {dst}" + (" (dry)" if dry else ""))
            if not dry:
                try:
                    os.unlink(dst)
                except OSError:
                    os.rmdir(dst)  # a junction: removes the link only
        return
    if _is_link(dst) and os.path.realpath(dst) == os.path.realpath(SKILL_DIR):
        print(f"  = skill link ok: {dst}")
        return
    if os.path.exists(dst) or os.path.islink(dst):
        print(f"  ! {dst} exists and is not our link; left untouched")
        return
    print(f"  + skill link {dst} -> {SKILL_DIR}" + (" (dry)" if dry else ""))
    if not dry:
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        try:
            os.symlink(SKILL_DIR, dst, target_is_directory=True)
        except OSError:
            if os.name != "nt":
                raise
            import _winapi  # symlinks need admin / developer mode on Windows; a junction does not
            _winapi.CreateJunction(SKILL_DIR, dst)


def hook_cmd(py, agent):
    """Prompt hook: unread RT Monitor messages for this agent are added to the next prompt (like Claude's UserPromptSubmit)."""
    return f'"{py}" -X utf8 "{RT_CTL}" --agent {agent} hook'


# ---------------------------------------------------------------- Codex (~/.codex/config.toml, AGENTS.md, skills/)
def toml_str(s):
    return json.dumps(s, ensure_ascii=False)  # TOML basic strings use the same escapes as JSON


# read-only / stage-editing tools Codex may call without asking; rt_generate (uploads / money), rt_samples (replaces the
# project), rt_import_blend (runs the Blender program it is given), rt_stitch_film and rt_open_in_comfyui keep Codex's
# normal approval prompt
CODEX_AUTO_APPROVE = ["rt_doctor", "rt_inspect_stage", "rt_validate_ops", "rt_apply_stage_ops", "rt_import_threejs", "rt_lint_stage",
                      "rt_list_assets", "rt_capture_preview", "rt_render_shot", "rt_configure_shots_out_and_queue",
                      "rt_list_gen_models", "rt_gen_job", "rt_gen_budget", "rt_get_shot_spec",
                      "rt_monitor_status", "rt_get_review_feedback",
                      "rt_library"]  # 0.8.6: search / fetch CC0 assets into input/3d_assets/library/rtvp
TOOL_TABLE_RE = re.compile(r"^\[mcp_servers\." + re.escape(SERVER_NAME) + r"\.tools\.([A-Za-z0-9_]+)\]", re.M)
MAIN_TABLE_RE = re.compile(r"^\[mcp_servers\." + re.escape(SERVER_NAME) + r"\]\n.*?(?=^\[|\Z)", re.M | re.S)
ENV_TABLE_RE = re.compile(r"^\[mcp_servers\." + re.escape(SERVER_NAME) + r"\.env\]\n.*?(?=^\[|\Z)", re.M | re.S)


def codex_block(args, py, existing_tools):
    srv = f"mcp_servers.{SERVER_NAME}"  # bare TOML keys may contain '-'
    lines = [BEGIN, f"[{srv}]", f"command = {toml_str(py)}", f"args = [{toml_str(MCP_SERVER)}]",
             "startup_timeout_sec = 20", "tool_timeout_sec = 120"]
    if args.profile == "lite":
        lines.append("enabled_tools = [" + ", ".join(toml_str(t) for t in LITE_TOOLS) + "]")
    lines.append(f"[{srv}.env]")
    lines += [f"{k} = {toml_str(v)}" for k, v in server_env(args, "codex").items()]
    for t in CODEX_AUTO_APPROVE:
        if t not in existing_tools:
            lines += [f"[{srv}.tools.{t}]", 'approval_mode = "approve"']
    lines.append(END)
    return "\n".join(lines) + "\n"


CODEX_AGENTS = f"""{BEGIN}
# RT 3D VP Studio（独立版 :8199 / ComfyUI 版 :8188）
用户要搭 3D 场景、摆相机/运镜、编排 Shot Edit、出片或生成图像视频、看 RT 监视器反馈时：
1. 使用 MCP 服务 `{SERVER_NAME}` 的 `rt_*` 工具，Codex 里全名是 `mcp__rt_3d_vp__rt_inspect_stage` 这种形式（先 `rt_inspect_stage`，改场景前 `rt_validate_ops`，出错先 `rt_doctor`）。
2. 完整规则见技能 `rt-3d-vp`：`{os.path.join(SKILL_DIR, 'SKILL.md')}`。
3. `rt_generate` 返回 `needs_confirmation` 时必须先问用户；额度只能由用户用 `rtvp budget` 改。
4. 造场景（0.8.6）：常见物体 `place_asset`（`rt_library` 搜 CC0 素材库），没有就 `build_model` 写零件库代码并看四视图预览；
   地形 / 散布 / 房间 / 街道用 `generate_terrain` / `scatter` / `generate_room` / `generate_street`；看图建场景用
   `set_reference_image` → `calibrate_camera` → `place_from_image` → `compare_reference` 或 `build_scene`（技能第 14、15 条）。
5. 动物、特效、bob（0.9.2）：动物 `add_scene_module` 的 `src:"wildlife/scene.js"`（`params.species`），特效 `src:"vfx/scene.js"`
   （`params.file`，只支持 WebGL），物种和效果用 `rt_library` 搜 `kind:"module"`；`build_model` 加 `"backend":"bob"` 写 Bob 脚本，
   先把返回的 `checks` 改到没有警告。bob 要用户自己装，不要替用户装（技能第 17 条）。
6. 序列帧特效（0.9.2）：`add_flipbook`，`file` 播现成的序列帧（TsubuNova 导出的 `Atlas.json`，或行列式 PNG）；
   `project:"tsubunova:<id>"` 调用户自己装的 TsubuNova 按相机方向渲染，没装时返回 `skipped`，不要替用户装（技能第 18 条）。
7. 建模（0.9.3）：用什么工具由你决定，RTVP 只给候选（`rt_library`，`kind:"any"`）、收结果、报数字，也不限于这台电脑上有的。`build_model` 的
   `backend`：`kit`、`bob`、`sand3d`、`blender`、`human`（人体，GNM）、`comfyui`（任何流程，本机或别处）、`file`（任何办法做好的模型文件）；`spec` 是各工具共用的尺寸。
   各自能做什么、不能做什么、要多久：`skills/rt-3d-vp/MODELING.md`。先问用户的只有：上传他们的图片、花钱、下载大模型、安装东西。
{END}
"""


def do_codex(args, py):
    print("[codex]")
    cfg = os.path.join(CODEX_HOME, "config.toml")
    text = open(cfg, encoding="utf-8").read() if os.path.exists(cfg) else ""
    base = strip_block(text) if BEGIN in text else text
    if args.uninstall:
        new = base
        if TOOL_TABLE_RE.search(new) and not MAIN_TABLE_RE.search(new):
            # the user's own per-tool approval tables survive; give them back a plain server entry
            new = new.rstrip() + f"\n\n[mcp_servers.{SERVER_NAME}]\ncommand = \"python3\"\nargs = [{toml_str(MCP_SERVER)}]\n"
    else:
        if MAIN_TABLE_RE.search(base):
            print(f"  ~ adopting the existing [mcp_servers.{SERVER_NAME}] entry (old command/args/env replaced)")
            base = ENV_TABLE_RE.sub("", MAIN_TABLE_RE.sub("", base))
        new = base.rstrip() + "\n\n" + codex_block(args, py, set(TOOL_TABLE_RE.findall(base)))
        try:
            import tomllib
            tomllib.loads(new)
        except ImportError:
            pass
        except Exception as e:  # never write a config Codex cannot parse
            sys.exit(f"  ! generated config.toml does not parse: {e}")
    write_with_backup(cfg, new, args.dry_run, "config.toml")

    agents = os.path.join(CODEX_HOME, "AGENTS.md")
    text = open(agents, encoding="utf-8").read() if os.path.exists(agents) else ""
    base = strip_block(text) if BEGIN in text else text
    # replace the old hand-written 0.7.x section (it pointed at the stale plugin AGENTS.md)
    base = re.sub(r"\n*# RT 3D VP Studio 全局导演控制说明\n.*?(?=\n# |\Z)", "\n", base, flags=re.S).strip()
    new = (base + "\n") if args.uninstall else ((base + "\n\n") if base else "") + CODEX_AGENTS
    write_with_backup(agents, new, args.dry_run, "AGENTS.md")
    link_skill(os.path.join(CODEX_HOME, "skills", "rt-3d-vp"), args.dry_run, remove=args.uninstall)
    do_codex_hooks(args, py)


def do_codex_hooks(args, py):
    """~/.codex/hooks.json (Claude Code format): UserPromptSubmit -> `rt_ctl.py --agent codex hook` (JSON additionalContext).
    Our entry is recognised by its command (JSON has no comments), other hooks are kept."""
    path = os.path.join(CODEX_HOME, "hooks.json")
    try:
        data = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
    except Exception as e:
        print(f"  ! {path} is not valid JSON ({e}); hook not installed")
        return
    groups = ((data.setdefault("hooks", {})).setdefault("UserPromptSubmit", []))
    ours = lambda g: any(RT_CTL in str(h.get("command", "")) for h in (g.get("hooks") or []))
    groups[:] = [g for g in groups if not ours(g)]
    if not args.uninstall:
        groups.append({"hooks": [{"type": "command", "command": hook_cmd(py, "codex"), "timeout": 10}]})
    if not groups:
        data["hooks"].pop("UserPromptSubmit", None)
    new = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    if args.uninstall and data == {"hooks": {}}:
        if os.path.exists(path) and not args.dry_run:
            write_with_backup(path, new, args.dry_run, "hooks.json")
        return
    write_with_backup(path, new, args.dry_run, "hooks.json")


# ---------------------------------------------------------------- Claude Code (~/.claude/settings.json)
def do_claude_hooks(args, py):
    """User-scope Claude Code hooks (every project; rt_ctl skips sessions that never used the rt-3d-vp tools):
    Stop (async + asyncRewake) -> `rt_ctl.py wake`: a Send in the RT Monitor wakes the idle session with 看反馈;
    UserPromptSubmit -> `rt_ctl.py hook`: unread monitor messages join the next prompt (fallback).
    Our entries are recognised by their command; other hooks are kept."""
    path = os.path.join(os.path.expanduser("~"), ".claude", "settings.json")
    try:
        data = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
    except Exception as e:
        print(f"  ! {path} is not valid JSON ({e}); hooks not installed")
        return
    hooks = data.setdefault("hooks", {})
    want = {"Stop": {"type": "command", "command": f'"{py}" -X utf8 "{RT_CTL}" wake', "async": True, "asyncRewake": True,
                     "timeout": 86400},
            "UserPromptSubmit": {"type": "command", "command": f'"{py}" -X utf8 "{RT_CTL}" hook', "timeout": 10}}
    for event, entry in want.items():
        groups = hooks.setdefault(event, [])
        groups[:] = [g for g in groups if not any(RT_CTL in str(h.get("command", "")) for h in (g.get("hooks") or []))]
        if not args.uninstall:
            groups.append({"hooks": [entry]})
        if not groups:
            hooks.pop(event)
    if not hooks:
        data.pop("hooks")
    write_with_backup(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n", args.dry_run, "Claude Code hooks")
    if not args.dry_run and not args.uninstall:
        print("  note: running Claude Code sessions pick up new hooks after a restart (or /hooks review)")


# ---------------------------------------------------------------- Antigravity (~/.gemini/config/plugins/rt-3d-vp/)
AGY_RULE = """---
trigger: always_on
description: RT 3D VP Studio（rtvp）：3D 舞台、相机运镜、Shot Edit、出片、生成、RT 监视器都用 rt-3d-vp MCP 工具
---

# RT 3D VP Studio（rtvp）

- 用户要搭 3D 场景、摆相机和运镜、编排 Shot Edit、出片渲染、调用图像 / 视频生成、在 RT 监视器里审片，或提到
  rtvp / 3D Stage / Shots out / RT 监视器 / three.js 场景导入时：先激活技能 `rt-3d-vp`（完整规则），再调用 MCP 服务
  `rt-3d-vp` 的工具（`rt_inspect_stage`、`rt_validate_ops`、`rt_apply_stage_ops`、`rt_capture_preview`、`rt_render_shot`、
  `rt_get_review_feedback` 等）。改场景前先 `rt_inspect_stage`，批量指令先 `rt_validate_ops`。
- 你在 RT 监视器里的身份是 `antigravity`：用户在监视器里选 Antigravity 发来的消息会在下一次思考前注入；用
  `rt_get_review_feedback` 读取完整内容，结果直接在对话里回复（出片结果会自动进监视器）。
- 付费 / 上传类生成（`rt_generate` 的在线模型）先征得用户同意；预算只由用户设置。
- 造场景（0.8.6）：常见物体用 `place_asset`（`rt_library` 搜 CC0 素材库，用到才下载），库里没有就 `build_model` 写零件库代码、
  看返回的四视图预览再改；地形 / 散布 / 房间 / 街道用 `generate_terrain` / `scatter` / `generate_room` / `generate_street`；
  用户给图时按 `set_reference_image` → `calibrate_camera` → `place_from_image` → `compare_reference` 建场景（或 `build_scene`）。
- 动物、特效、bob（0.9.2）：动物用 `add_scene_module` 的 `src:"wildlife/scene.js"`（`params.species`），特效用 `src:"vfx/scene.js"`
  （`params.file`，只支持 WebGL），物种和效果用 `rt_library` 搜 `kind:"module"`；`build_model` 加 `"backend":"bob"` 写 Bob 脚本，
  先把返回的 `checks` 改到没有警告。bob 要用户自己装，不要替用户装（技能第 17 条）。
- 序列帧特效（0.9.2）：`add_flipbook`，`file` 播现成的序列帧（TsubuNova 导出的 `Atlas.json`，或行列式 PNG）；
  `project:"tsubunova:<id>"` 调用户自己装的 TsubuNova 按相机方向渲染，没装时返回 `skipped`，不要替用户装（技能第 18 条）。
- 建模（0.9.3）：用什么工具由你决定，RTVP 只给候选（`rt_library`，`kind:"any"`）、收结果、报数字，也不限于这台电脑上有的。`build_model` 的
  `backend`：`kit`、`bob`、`sand3d`、`blender`、`human`（人体，GNM）、`comfyui`（任何流程，本机或别处）、`file`（任何办法做好的模型文件）；`spec` 是各工具共用的尺寸。
  各自能做什么、不能做什么、要多久：`skills/rt-3d-vp/MODELING.md`。先问用户的只有：上传他们的图片、花钱、下载大模型、安装东西。
"""


def agy_files(args, py):
    plugin = {"name": "rt-3d-vp", "author": "RT 3D VP Studio"}   # only the documented manifest fields
    mcp = {"mcpServers": {SERVER_NAME: {"command": py, "args": [MCP_SERVER], "env": server_env(args, "antigravity")}}}
    hooks = {"rtvp-monitor": {"PreInvocation": [{"type": "command", "command": hook_cmd(py, "antigravity"), "timeout": 10}]}}
    dump = lambda o: json.dumps(o, ensure_ascii=False, indent=2) + "\n"
    return {"plugin.json": dump(plugin), "mcp_config.json": dump(mcp), "hooks.json": dump(hooks),
            os.path.join("rules", "AGENTS.md"): AGY_RULE, AGY_MARK: "written by RT 3D VP Studio tools/setup_agent_hosts.py\n"}


def do_antigravity(args, py):
    print("[antigravity]")
    root = os.path.join(AGY_CONFIG, "plugins", SERVER_NAME)
    ours = os.path.isfile(os.path.join(root, AGY_MARK))
    if args.uninstall:
        if not os.path.isdir(root):
            print(f"  = {root} not installed")
        elif not ours:
            print(f"  ! {root} was not written by this script; left untouched")
        else:
            print(f"  - {root}" + (" (dry)" if args.dry_run else ""))
            if not args.dry_run:
                link = os.path.join(root, "skills", SERVER_NAME)
                if _is_link(link):
                    try:
                        os.unlink(link)
                    except OSError:
                        os.rmdir(link)
                shutil.rmtree(root)
        return
    if os.path.isdir(root) and not ours:
        print(f"  ! {root} exists and was not written by this script; left untouched")
        return
    if not os.path.isdir(AGY_CONFIG):
        print(f"  ! {AGY_CONFIG} not found (start Antigravity once first)")
        return
    for rel, text in agy_files(args, py).items():
        path = os.path.join(root, rel)
        old = open(path, encoding="utf-8").read() if os.path.exists(path) else None
        if old == text:
            print(f"  = {rel}: unchanged")
            continue
        print(f"  {'~' if old is not None else '+'} {rel}" + (" (dry)" if args.dry_run else ""))
        if not args.dry_run:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
    link_skill(os.path.join(root, "skills", SERVER_NAME), args.dry_run)
    print("  Antigravity loads plugins when a conversation starts (enabled by default; Settings > plugins, or "
          "Additional Options (...) > MCP Servers to see the tools)")


# ---------------------------------------------------------------- check
def mcp_smoke(py):
    msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                                                          "clientInfo": {"name": "setup-check", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "rt_validate_ops", "arguments": {
                "ops": [{"action": "upsert_object", "id": "probe_box", "type": "cube", "pos": [0, 0.5, 0]}]}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "rt_inspect_stage", "arguments": {}}}]
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    p = subprocess.run([py, MCP_SERVER], input="\n".join(json.dumps(m) for m in msgs) + "\n", capture_output=True,
                       text=True, encoding="utf-8", errors="replace", timeout=120, env=env)
    out = {}
    for line in p.stdout.splitlines():
        try:
            r = json.loads(line)
            out[r.get("id")] = r
        except Exception:
            pass
    tools = (out.get(2) or {}).get("result", {}).get("tools") or []
    val = json.loads(out[3]["result"]["content"][0]["text"]) if 3 in out else {}
    ins = json.loads(out[4]["result"]["content"][0]["text"]) if 4 in out else {}
    print(f"  initialize: {'ok' if 1 in out else 'FAIL'}  tools: {len(tools)}  "
          f"schema chars: {len(json.dumps(tools, ensure_ascii=False))}")
    print(f"  rt_validate_ops: {val.get('status')}  {val.get('issues') or ''}")
    print(f"  rt_inspect_stage: status={ins.get('status')} host={ins.get('_host')} "
          f"{'' if ins.get('status') == 'ok' else (ins.get('message') or '')[:160]}")
    return 1 in out and len(tools) > 0


def do_check(py):
    print(f"[check] python={py}")
    ok = mcp_smoke(py)
    for name, cmd in (("codex", ["codex", "mcp", "get", SERVER_NAME]),):
        if shutil.which(cmd[0]):
            p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
            txt = (p.stdout + p.stderr).strip()
            hit = [l for l in txt.splitlines() if SERVER_NAME in l or "command" in l or "enabled" in l][:8]
            print(f"  {name}: " + ("\n    ".join([""] + hit) if hit else f"rtvp not listed ({txt[:200]})"))
    agy = os.path.join(AGY_CONFIG, "plugins", SERVER_NAME)
    if os.path.isdir(agy):
        try:
            m = json.load(open(os.path.join(agy, "mcp_config.json"), encoding="utf-8"))["mcpServers"][SERVER_NAME]
            sk = os.path.realpath(os.path.join(agy, "skills", SERVER_NAME))
            print(f"  antigravity: plugin {agy}\n    RTVP_AGENT={m['env'].get('RTVP_AGENT')}  skill -> {sk}")
        except Exception as e:
            print(f"  antigravity: plugin folder present but unreadable ({e})")
    return ok


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--claude", action="store_true", help="Claude Code: Stop / UserPromptSubmit hooks in ~/.claude/settings.json")
    ap.add_argument("--codex", action="store_true")
    ap.add_argument("--antigravity", action="store_true", help="Google Antigravity: plugin in ~/.gemini/config/plugins/")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--profile", choices=["full", "lite"], default="full", help="lite = 15 core tools (Codex)")
    ap.add_argument("--target", choices=["", "studio", "comfyui"], default="", help="pin the host (default: auto routing)")
    ap.add_argument("--studio-url", default="http://127.0.0.1:8199")
    ap.add_argument("--uninstall", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    py = pick_python()
    if not (args.claude or args.codex or args.antigravity or args.all or args.check):
        ap.print_help()
        return
    if args.claude or args.all:
        do_claude_hooks(args, py)
    if args.codex or args.all:
        do_codex(args, py)
    if args.antigravity or args.all:
        do_antigravity(args, py)
    if args.check or ((args.codex or args.antigravity or args.all) and not args.dry_run and not args.uninstall):
        sys.exit(0 if do_check(py) else 1)


if __name__ == "__main__":
    main()
