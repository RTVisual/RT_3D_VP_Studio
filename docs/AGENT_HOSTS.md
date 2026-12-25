# 让 Codex、Antigravity 使用 RT 3D VP Studio（独立版 + ComfyUI 版）

适用：RT 3D VP Studio 0.8.2，Codex CLI / 桌面版 0.146+，单机 RTX 4090 24 GB / 62 GB 内存。

## 0. 总体架构

```
 Claude Code ─┐
 Codex ───────┼─ stdio MCP ─▶ mcp_server.py（rt-3d-vp，纯标准库）──HTTP──▶ 独立工作室 :8199  /rt_3d_vp/*
 Antigravity ─┘                 rt_vp/agent_route.py 自动选路          └──▶ ComfyUI 插件  :8188  /rt_3d_vp/*
                                                                           │
                                                                           └─ 生成走 ComfyUI :8188（Krea2、MiniMax H3）
```

- **一个 MCP 服务同时覆盖两个版本**。选路规则：工作室有页面（含无界面编辑器）开着 → 工作室；否则 ComfyUI 优先、工作室兜底。
  返回值里的 `_host` 写明连的是哪边。要固定一边：`--target studio|comfyui`（写入 `RTVP_MCP_TARGET`）。
- **规则（技能）一份多用**：`skills/rt-3d-vp/SKILL.md`，Codex、Antigravity 通过符号链接加载，改插件里这一份就全部生效。
- MCP 用 ComfyUI 的 venv Python 启动（`rt_doctor` 需要 aiohttp / numpy / Pillow，系统 python3 没有 aiohttp）。

| 能力 | Claude Code | Codex | Antigravity |
|---|---|---|---|
| 舞台读写、预览、出片、生成 | ✓ | ✓ | ✓ |
| 造场景（0.8.6：素材库、代码建模、场景生成、看图建场景） | ✓ | ✓（`rt_library` 免确认） | ✓ |
| 预览图回传给模型看 | ✓ | ✓ | ✓ |
| 监视器对话（各收各的） | ✓ 发送即唤醒（`Stop` 钩子 `rt_ctl.py wake`）+ 提示词钩子 | 前台 watch + `hooks.json` 钩子 | `rt_monitor_status(wait)` + 插件 `PreInvocation` 钩子 |
| 终端 `rt_ctl.py` | ✓ | 默认沙箱禁网，用 MCP | ✓（终端命令按 Antigravity 的审批设置） |

## 1. 一键注册（已在本机执行过）

```bash
python3 /path/to/RT_3D_VP_Studio/tools/setup_agent_hosts.py --all
```

它做的事（全部在 `# >>> rtvp-agent-hosts >>>` 标记块内，原文件先备份成 `*.rtvp-bak-<时间>`，可重复执行）：

| 位置 | 内容 |
|---|---|
| `~/.codex/config.toml` | 接管原有的 `[mcp_servers.rt-3d-vp]`：venv Python、`startup_timeout_sec=20`、`tool_timeout_sec=120`、环境变量；为只读 / 改舞台类工具加 `approval_mode="approve"`。`rt_generate`、`rt_samples`、`rt_stitch_film`、`rt_open_in_comfyui` 保留 Codex 的确认 |
| `~/.codex/AGENTS.md` | 替换旧的 0.7.x 段落：指向技能、工具全名、付费确认规则 |
| `~/.codex/skills/rt-3d-vp` | → 插件 `skills/rt-3d-vp`（符号链接） |

常用参数：

```bash
python3 tools/setup_agent_hosts.py --codex --profile lite       # 只暴露 15 个核心工具
python3 tools/setup_agent_hosts.py --all --target studio        # 固定只连独立工作室
python3 tools/setup_agent_hosts.py --all --dry-run              # 只看会改什么
python3 tools/setup_agent_hosts.py --check                      # MCP 握手 + 实连 + 两边登记情况
python3 tools/setup_agent_hosts.py --all --uninstall            # 撤销（技能链接一起删）
```

lite 工具集：`rt_doctor rt_inspect_stage rt_validate_ops rt_apply_stage_ops rt_lint_stage rt_list_assets rt_library rt_capture_preview
rt_render_shot rt_configure_shots_out_and_queue rt_list_gen_models rt_generate rt_gen_job rt_monitor_status
rt_get_review_feedback`（完整 24 个工具的描述约 7–8k token，lite 约 4.8k）。

## 2. 后端常驻（让任何 Agent 随时能连）

### 2.1 独立版：无界面工作室

```bash
mkdir -p ~/.config/systemd/user
cp /path/to/ComfyUI/custom_nodes/RT_3D_VP_Studio/tools/systemd/rtvp-studio.service ~/.config/systemd/user/
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now rtvp-studio
```

临时用：`/path/to/ComfyUI/venv/bin/rtvp studio --headless`。监视器：`http://127.0.0.1:8199/rt_3d_vp/monitor`（或 `rtvp monitor`）。
注意：无界面工作室常驻时，MCP 一律优先连工作室；要让 Agent 改 ComfyUI 里的 3D Stage，先停工作室或用 `--target comfyui`。

### 2.2 ComfyUI 版

照常启动 ComfyUI（:8188），打开含 🏛️3D Stage 的工作流。没有浏览器页面时出片会自动用无头 Chrome 渲染。
本地生成模型（Krea2 Turbo、MiniMax H3）走 `RTVP_COMFY_ENGINE_URL`（默认 :8188），独立版也依赖它。

## 3. Codex 使用要点

- 新开 Codex 会话后直接说需求（例：“在 RT 工作室里放一个角色和一台环绕相机，出 draft 片”）。工具是延迟加载的，全名 `mcp__rt_3d_vp__rt_*`。
- MCP 服务不受 Codex 沙箱限制；但 Codex 终端里的 `rt_ctl.py` 默认沙箱禁网连不上 127.0.0.1——用 MCP 工具，
  或在该项目放开网络：`[sandbox_workspace_write] network_access = true`。
- `rt_generate` 每次都会弹 Codex 确认；即便同意，服务端遇到上传 / 花钱仍返回 `needs_confirmation`，必须再问你。

## 3.1 Antigravity 使用要点（0.8.4）

- 安装：`python3 $RTVP/tools/setup_agent_hosts.py --antigravity`（`--all` 也包含）。写的是一个 Antigravity **插件**
  `~/.gemini/config/plugins/rt-3d-vp/`（全局配置根，应用、IDE、命令行共用）：

| 文件 | 作用 |
|---|---|
| `plugin.json` | 插件声明（只用文档里的字段：`name`、`author`） |
| `mcp_config.json` | MCP 服务 `rt-3d-vp`：ComfyUI venv 的 Python 启动 `mcp_server.py`，`RTVP_AGENT=antigravity` |
| `rules/AGENTS.md` | 常驻规则（`always_on`）：遇到 3D 舞台 / 出片 / 监视器就激活技能、用 MCP 工具 |
| `skills/rt-3d-vp` | 指向插件里 `skills/rt-3d-vp` 的符号链接（与 Codex 同一份规则） |
| `hooks.json` | `PreInvocation` 钩子：`rt_ctl.py --agent antigravity hook`，把给 Antigravity 的未读监视器消息注入上下文；钩子在每次调用模型前运行，同一条消息在同一个对话里只注入一次（记录在 `~/.cache/rtvp/hook_seen_antigravity.json`） |
| `.rtvp-agent-hosts` | 标记这个文件夹由安装脚本写入；`--antigravity --uninstall` 只删带这个标记的文件夹 |

- 插件默认启用（`~/.gemini/config/config.json` 的 `plugins` 里没有记录时）；在设置的插件页可以关掉。新开一个对话才会加载，
  在 **Additional Options (...) > MCP Servers** 里能看到 `rt-3d-vp` 和它的工具。
- 权限预设是“请求审核”时，第一次调用 MCP 工具会问你；可以选“总是允许”。`rt_generate`（上传 / 花钱）服务端照样会返回
  `needs_confirmation`，必须再问你。

## 4. 多个 Agent 同时在线的规则

1. **一个舞台同一时间只让一个 Agent 改**（Claude / Codex / Antigravity 没有互斥锁，后写覆盖）。
2. **监视器按 Agent 收发（0.8.3）**：用户在监视器里选 Claude / Codex / Antigravity 发消息，只有被选中的收到；已读、在线状态各自独立（见 4.1）；回复写在各自的对话里，监视器里没有回复卡片（0.8.9）。
3. 独立版和 ComfyUI 版之间的项目锁（S1）照旧：被拒 `read_only` / `not_holder` 时去另一边点“接管”。
4. 付费额度是全局的（`rtvp budget`），任何 Agent 都改不了。

## 4.1 RT 监视器多 Agent 对话（0.8.3）

- 监视器侧栏和输入栏左侧可以选 **Claude / Codex / Antigravity**（以及任何自报名字的 Agent）；绿点 = 正在监听，黄色数字 = 它还没读的消息。
- 消息带收件人 `to`；每个 Agent 有自己的已读标记和在线状态。不认识的 MCP 客户端名算 Claude。评分、标签、保留这类无声记录所有 Agent 都看得到；升级前的旧消息算 Claude 的。
- 身份：MCP 服务读 `RTVP_AGENT`（安装脚本已为 Codex / Antigravity 设好），没有就用 MCP 客户端握手里的名字；命令行 `rt_ctl.py --agent <名字>`。
- 唤醒方式（和 Claude 一样“发了就有人接”）：

| Agent | 挂着等（监视器模式） | 没挂时的兜底 |
|---|---|---|
| Claude Code | `Stop` 钩子 `rt_ctl.py wake`（`async` + `asyncRewake`，不用 Agent 自己挂；见下） | `UserPromptSubmit` 钩子（`.claude/settings.local.json`） |
| Codex | 循环调用 MCP `rt_monitor_status(wait=40)`（沙箱里命令行连不上工作室） | `~/.codex/hooks.json` 的 `UserPromptSubmit`（JSON `additionalContext`） |
| Antigravity | 循环调用 MCP `rt_monitor_status(wait=40)` | 插件 `hooks.json` 的 `PreInvocation`（JSON `injectSteps` 系统消息，每条只注入一次） |

- **Claude Code 发送即唤醒（0.8.9）**：运行 `python3 tools/setup_agent_hosts.py --claude`（`--all` 也包含），它在 `~/.claude/settings.json` 里加 `Stop`（唤醒）和 `UserPromptSubmit`（兜底）两个钩子，保留已有钩子，`--uninstall` 去掉；装好后要重开 Claude Code 会话。两个钩子都只在用过 rt-3d-vp 工具的会话里起作用。下面是 `Stop` 钩子的写法：
  每轮结束后它在后台等监视器消息（这期间监视器里 Claude 显示绿点“在线”）；用户点发送，它带着消息内容以退出码 2 结束，Claude Code 立刻唤醒会话。
  只有用过 rt-3d-vp 工具的会话会挂上（其他会话不受打扰）；同时开着几个这样的会话时，最近结束一轮的那个接收；每条消息只唤醒一次；
  第一次运行跳过已有的未读消息（它们仍由 `UserPromptSubmit` 钩子带进下一句话）。测试：`tests/regress/monitor_wake_check.py`。

  ```json
  "Stop": [{"hooks": [{"type": "command", "async": true, "asyncRewake": true, "timeout": 86400,
    "command": "\"/path/to/ComfyUI/venv/bin/python\" -X utf8 \"/path/to/ComfyUI/custom_nodes/RT_3D_VP_Studio/rt_ctl.py\" wake"}]}]
  ```
  Codex / Antigravity 没有文档化的“后台钩子唤醒”机制，仍按上表挂着等。

- **首次要你批准钩子**：Codex 新钩子需在 Codex 启动时的 hooks 审核里点“信任”。

## 5. 验证清单

```bash
python3 /path/to/ComfyUI/custom_nodes/RT_3D_VP_Studio/tools/setup_agent_hosts.py --check
```

```bash
codex exec --skip-git-repo-check -s read-only "调用 rt_inspect_stage，一句话说出 _host、物体和相机数量"
```

Antigravity：新开一个对话，说“调用 rt_inspect_stage，一句话说出 _host、物体和相机数量”。

本机 2026-11-25 实测：MCP 握手（标准 JSON-RPC）✓，实连独立工作室 ✓，Codex 端到端调用 ✓
（`_host: standalone`，6 个物体、2 台相机）。

## 6. 排错

| 现象 | 处理 |
|---|---|
| `connection error … 8188 … 8199` | 两边都没开：启动 2.1 或 ComfyUI；`rt_doctor` |
| Codex 说找不到工具 | `codex mcp get rt-3d-vp`；让它按 `rt_3d_vp` 搜索延迟加载的工具 |
| Antigravity 里没有 rt-3d-vp | 新开对话；设置的插件页确认 `rt-3d-vp` 是开着的；`setup_agent_hosts.py --check` 看插件文件夹 |
| 渲染 / 生成超过 45 秒 | 正常：返回 `job_id`，用 `rt_render_shot(job_id)` / `rt_gen_job` 轮询 |
