# RT 3D VP Studio (v0.9.3) — 通用 Agent 指令（Codex / Antigravity / 其它 AGENTS.md 客户端）

- 完整导演规则：`skills/rt-3d-vp/SKILL.md`（与 Claude 的 `CLAUDE.md` 同步，去掉了 Claude 专属的后台唤醒 / 内置浏览器部分）。先读它。
- 工具：MCP 服务 `rt-3d-vp`（`mcp_server.py`，同时服务独立工作室 :8199 和 ComfyUI :8188，返回里的 `_host` 写明连的是哪边）。
  Codex 全名 `mcp__rt_3d_vp__rt_*`。
- 注册 / 卸载：`python3 tools/setup_agent_hosts.py --all [--profile lite] [--uninstall]`；部署说明见 `docs/AGENT_HOSTS.md`。
- 硬规则：改场景前 `rt_validate_ops`；出错先 `rt_doctor`；`rt_generate` 返回 `needs_confirmation` 必须先问用户；
  付费额度只能由用户用 `rtvp budget` 改；RT 监视器按 Agent 收发（MCP 环境变量 `RTVP_AGENT`，命令行 `--agent`）。
- 0.8.5 要点（细节在 SKILL.md 第 4、5、7 节）：Shot Edit 每台相机一条轨道、片段不能重叠（会重叠的 `add_shot` 返回 `skipped`）；
  不要传多余的 `easeIn` / `easeOut`；时间范围用 `set_timeline` 的 `start_frame` / `end_frame`（上游 time date 优先）；
  出片画质可带 `lut`、`ao`、`soft_shadows`、`smaa`；`rt_open_in_comfyui` 支持 `shot:"all"`、`minimal`，返回 `open_url`；
  新指令 `add_particles`（粒子）、`simulate_crowd`（群体运动烘焙成关键帧）、`set_material` 的 `reflective_floor`。
- 0.8.6 造场景：素材库（`rt_library`、`place_asset`，CC0、用到才下载到 `input/3d_assets/library/rtvp/`）、代码建模 `build_model`（看四视图预览）、
  `generate_terrain` / `scatter` / `generate_room` / `generate_street`、`set_material` 的 `texture`、`set_environment` 的 `hdri`；
  看图建场景 `set_reference_image` → `calibrate_camera` → `place_from_image` → `compare_reference`，或 `build_scene`（AGENT_REFERENCE 第 14 节）。
- 0.9.2 动物、特效、bob 建模：`add_scene_module` 的 `src` 多了 `wildlife/scene.js`（animaJS 的 263 个物种，`params.species`，真实尺寸，昆虫给 `scale` 10–20，`count` / `path` 成群或沿路线走）
  和 `vfx/scene.js`（Eteru 效果，`params.file`，只支持 WebGL），代码和模型第一次用时自己下载，物种和效果用 `rt_library` 搜 `kind:"module"`；
  `build_model` 加 `"backend":"bob"` 跑用户自己装的 bob，返回 `checks`（每个零件的封闭性、体积、包围盒、警告）。日常说法怎么对应见 SKILL.md 第 17 条，参数见 AGENT_REFERENCE 14.2 / 14.3.1。
- 建模（0.9.3）：用什么工具由你决定，RTVP 只给候选（`rt_library`，`kind:"any"`）、收结果、报数字，也不限于这台电脑上有的。`build_model` 的
  `backend`：`kit`、`bob`、`sand3d`、`blender`、`human`（人体，GNM）、`comfyui`（任何流程，本机或别处）、`file`（任何办法做好的模型文件）；`spec` 是各工具共用的尺寸。
  各自能做什么、不能做什么、要多久：`skills/rt-3d-vp/MODELING.md`。先问用户的只有：上传他们的图片、花钱、下载大模型、安装东西。
- 0.9.2 序列帧特效：`add_flipbook`，`file`（TsubuNova 导出的 `Atlas.json`，或行列式 PNG）直接播；`project:"tsubunova:<id>"` 调用户自己装的 TsubuNova 按相机方向渲染，
  没装时返回 `skipped` 和下载地址，不要替用户装（SKILL.md 第 18 条，AGENT_REFERENCE 14.3.1）。
- 0.9.2 导入 Blender 场景：用户给 `.blend` 时用 `rt_import_blend`（只用于独立工作室），细节在 SKILL.md 的“导入 Blender 场景”。
- 参数手册：`AGENT_REFERENCE.md`；ops 定义：`web/ops.schema.json`；生成：`docs/GENERATION.md`。
- 0.8.7：测试 / 预览先出首帧、中间帧、尾帧（`rt_render_shot` 的 `frames='first,mid,last'`，ComfyUI 用 `rt_capture_preview` 的 `frame`），单帧没问题再问用户要不要出完整序列或视频（SKILL.md 第 2 节）。
