# RT 3D VP Studio (v0.9.3) — Agent 极简导演指令

- **工具**：优先调用 `rt-3d-vp` MCP（`rt_inspect_stage` / `rt_apply_stage_ops` / `rt_validate_ops` / `rt_capture_preview` / `rt_configure_shots_out_and_queue` / `rt_get_shot_spec`）；终端可用 `python3 rt_ctl.py`。
- **坐标系**：Three.js 右手 Y-up（地面 `Y=0`，前景 `+Z`）。
- **默认动画优先级（灵活不写死）**：原始关键帧（`set_keyframes` / `add_curve`）→ 专业运镜（`Camera Control`）→ 多镜剪辑（`Shot Edit`）；按用户需求可直接跳到任意层级。
- **核心防呆**：
  1. 禁碰参考辅助线 `grid_default`；实体地面用 Grid（`object_type:"plane"`）：默认水平、5×5 米、在原点，不传 `rot`，用 `size` 调大小。
  2. 内置角色 `character` 原生站立，不传 `rot`（仅需转向时传 `rot:[0,yaw,0]`）。
  3. 强戏剧光默认强度 `1.0`（配低/关工作室照明），聚光/太阳光用 `look_at` 指方向。
  4. 相机优先用 `look_at` 或 `target + aimMode:"look_at"`；环绕曲线设 `facePath:false`。
  5. 创建/修改优先用 `upsert_object`/`upsert_camera`/`upsert_curve`（可重复执行）；`update_*` 只改传入字段、找不到会跳过（看 `applied_ops` 里的 `skipped`）。
  6. 以 `applied_ops[].world_size`（米）为准摆放；外部模型可用 `target_height` 或 `normalize_scale` 统一尺寸；给主体写 `prompt`（对象描述），用于镜头描述和分区提示词。
  7. 用户在 RT 监视器里画的批注（标注图和笔画坐标 `camera_curve`/`select_region`/`motion_arrow`）随 `rt_get_review_feedback` 返回，格式见 AGENT_REFERENCE 第 13 节。
- **审片反馈（0.7.5）**：每个 ComfyUI 工作流有独立的 RT 监视器和目录 `output/rt_review/<工作流名>_<id8>/`。用户说“看反馈”时调用 `rt_get_review_feedback`（默认 `workflow:"active"` 当前工作流；可填工作流名、id 或 `all`）。
- **监视器对话模式（0.7.6；0.8.9 起发送即唤醒）**：用户在 RT 监视器里点发送，你会被自动唤醒，系统提醒里带着“[RT 监视器 …] 用户刚在监视器里给 Claude 发了 N 条消息”。这是 Claude Code 的 `Stop` 钩子（`async` + `asyncRewake`，运行 `rt_ctl.py wake`）：每轮结束后它在后台等监视器消息，用户一发送就唤醒会话。只唤醒用过 rt-3d-vp 工具、最近结束一轮的那个会话，每条消息只唤醒一次。**不要再自己挂 `rt_ctl.py watch`**（会重复唤醒）；只有没装这个钩子时才用 watch（见 `docs/AGENT_HOSTS.md`）。钩子用 `python3 tools/setup_agent_hosts.py --claude` 安装（写进 `~/.claude/settings.json`，装好后重开会话）。被唤醒后：
  1. 唤醒提示以“看反馈”开头：用 `rt_get_review_feedback` 读消息和批注图，照着做。
  2. 结果直接在这个对话里回复（0.8.9 起监视器里没有回复卡片，也没有 `rt_monitor_reply`）。用户下次发送会再次唤醒你。
- **多 Agent 监视器（0.8.3）**：监视器里用户可以选 Claude / Codex / Antigravity 发消息，你只会收到发给 Claude 的（以及升级前的旧消息）；不认识的 MCP 客户端名（如桌面版的 `local-agent-mode-…`）都算 Claude。规则同步在 `skills/rt-3d-vp/SKILL.md`（给 Codex / Antigravity 用），改这里时一起改。
- **导入 Three.js 场景（0.8.3）**：用户给的是 three.js 场景文件（threejs.org/editor 导出、`Object3D.toJSON()`、编辑器 `app.json`）时，用 MCP `rt_import_threejs`（`path`；`mode:"add"` 并入当前舞台，`"replace"` 会清空舞台，先问用户；不确定时先 `dry_run`）。每个顶层物体成为一个模型对象，相机带镜头，灯光和背景 / 雾一起导入；0.8.8 起场景的等距柱状背景 / 环境贴图（含 HDR）也一起导入，成为“自定义”环境：之后可以切白天、黄昏等预设，`set_environment {"preset":"custom"}`（或环境下拉框的“自定义”）切回导入的环境；把返回的 `warnings` 告诉用户。GLB / FBX / OBJ 仍用 `add_object` + `modelFile`。
- **导入 Blender 场景（0.9.2）**：用户给的是 `.blend` 时用 MCP `rt_import_blend`（`path`），不用先从 Blender 导出 GLB。只用于独立工作室；大场景首次导入要几分钟，返回 `status:"running"` 就带 `job_id` 再调。`log` 里提示“文件由更新的 Blender 保存”时，用 `blender` 指定用户装的 Blender 程序再导一次。`.blend` 不会被改写，改过后再导入一次即可：工作室里改过的保留，其余跟 `.blend` 走。把 `log` 里“注意：”开头的几条告诉用户。命令行：`python3 rt_blend.py 场景.blend`（`--watch`：每次保存自动导入）。
- **舞台音轨（0.8.7）**：场景的 `audio_tracks`（`{"action":"set_audio","tracks":[{"name","file":"input/ 下的路径","start":舞台帧}]}`，替换整个列表，`append:true` 追加，`[]` 清空）。场景模块自己的声音（模块导出 `audio: {record, render}`，如 golden_line）用 `{"action":"bake_module_audio","module":"…"}` 离线渲染成 `input/3d_assets/<模块 id>_audio.wav` 并放上音轨（同名替换，可重跑）。编辑器（工作室和 ComfyUI 视口）在实时播放且勾选 Audio 时跟着时间轴播放音轨。ComfyUI 的 🏛️3D Stage 第三个输出 `audio_out`（AUDIO，按舞台帧范围混好，没有音轨时是静音），接 ComfyUI 自带的保存音频 / 视频节点出文件。Shot Edit 里不显示音轨。
- **单独显示节点（0.7.6）**：用户说“单独显示/打开某个节点”时，执行 `{"action":"focus_node","node":"3D Stage"}`，ComfyUI 画布会缩放到 100% 并居中、选中这个节点。
- **物体层 mask（0.7.4）**：Shots out 的 pass 写 `{"pass":"object mask","layer":"<图层名或 id>","tolerance":6}`。🎭Object Masks 节点已移除。
- **独立模式（不需要 ComfyUI）**：`python3 rtvp.py serve [项目.rtvp.json | 工作流.json] --open` 打开独立工作室 `http://127.0.0.1:8199/studio`。MCP 和 `rt_ctl.py` 的连接目标：工作室有页面开着时优先连工作室，否则 8188 优先、8199 兜底（`RTVP_MCP_TARGET=studio|comfyui` 可固定；返回里的 `_host` 写明连的是哪边），舞台操作的用法完全不变。`rt_inspect_stage` 默认返回精简视图（计数 + 每个物体一行），用 `query` / `ids` 查细节，`detail=full` 才返回全部。出片用 MCP `rt_render_shot` 或 `rt_ctl.py render --shot <相机名>`，结果和 Shots out 一致。只属于 ComfyUI 的操作（configure_shots_out、queue、节点图）会返回 skipped。命令行直接出片：`python3 rtvp.py render <文件> --shot <相机名>`。成片画质：`quality` 可选 `draft` / `high` / `cinema` / `film`，也可以传对象（ssaa、motion_blur、dof、sky、color）。`color: {mode: neutral|agx|aces, exposure: auto|EV}` 会在线性光照下渲染再做色调映射：`neutral` 最接近编辑器里的观感，`agx` 偏胶片。`pathtrace: {samples}`（或预设 `pathtrace`）用路径追踪出最终帧：全局光照、软阴影，960×540、256 采样约 1–1.5 秒一帧，不渲染线条和高斯泼溅。这些选项只影响 shader 通道。ComfyUI 里同样的设置在 🎬Shots out 每个镜头组的控件上（`groups[i].quality`；智能体用 `configure_shots_out` 的 `quality`，单镜头写法设到那个镜头）。详见 `STANDALONE.md` 和 `docs/U5_PLAN.md`。
- **生成图像和视频（M3）**：
  - 先用 `rt_list_gen_models` 看有哪些模型。常用流程：先 `rt_render_shot`，再 `rt_generate`（把渲染的 `out_dir` 作为 `render_dir` 传入）。
    - 图生图：`comfyui:krea2-turbo`，mode `i2i`，`strength` 取 0.3–0.4 可以保住构图；提示词要描述整个画面，不要只写主体。
    - 视频：`comfyui:minimax-h3-flf2v`，mode `flf2v`。最好先把第一帧和最后一帧各做一次 i2i，再作为首尾帧传入。
  - 返回 `needs_confirmation`（会上传本地图片，或者要花钱）时，**先问用户**，再决定是否带上 `allow_upload` / `max_cost_usd` 重试，绝不自行设置。
  - 结果用 `rt_gen_job` 查询。MCP 调用 60 秒就会超时，所以 `rt_generate` 和 `rt_render_shot` 最多等 45 秒：没做完就返回 `status: running` 和 `job_id`。之后分别用 `rt_gen_job(job_id)`、`rt_render_shot(job_id=...)` 轮询，直到 `ok`。本地模型冷启动要几分钟，视频更久。
  - 付费模型（`fal:*`、Agnes 视频）受用户设定的每日 / 每月额度限制。返回 `budget_exceeded` 时告诉用户：额度只能由用户用 `rtvp.py budget` 修改，Agent 无法也不应尝试修改。花费情况用 `rt_gen_budget` 查看。详见 `docs/GENERATION.md`。
- **画面质量（0.8.2）**：灰盒场景要先改善再拿去生成。用 `set_environment`（`preset` 可选 day / dusk / overcast / night）加天空和雾；用 `set_material` 按名字批量设置材质（比如 `{"action":"set_material","match":"Rock","preset":"rock"}`）。可用的简模、材质预设和模型文件用 `rt_list_assets` 查。
- **先单帧，再序列（0.8.7）**：测试、预览或改完要看效果时，不要一上来就渲染整段序列或视频。先只出首帧、中间帧、尾帧：工作室用 `rt_render_shot(shot=..., frames='first,mid,last')`（也可写帧号 `'0,50,100'`，中文逗号也行；只出 PNG、按帧号命名、不出视频，不能和 `shot='all'` 一起用；命令行 `rt_ctl.py render --shot <相机> --frames first,mid,last`）；ComfyUI 用 `rt_capture_preview` 在镜头的首、中、尾帧各出一张（`frame` 参数），或 Shots out 的单帧行。把这几帧给用户看；单帧没问题后，**先问用户**要不要出完整序列 / 视频（说明大概耗时），同意后再渲染整段或排队。用户明确要求直接出全片时照做。
- **全部镜头和成片（0.8.2）**：`rt_render_shot` 传 `shot='all'`，会渲染全片（附切点清单）并给每个镜头单独出一版；各镜头生成视频后，用 `rt_stitch_film` 拼成 `film.mp4`。
- **只在对话里用（0.8.2，用户偏好）**：用户希望不开工作室界面、结果和反馈都在 RT 监视器里看，不在对话里看结果。
  - 工作室没开时，用 `rtvp studio --headless`（Bash 后台运行）启动无界面工作室；用户要亲手看或改场景时，用 `rt_studio_ui` 在用户浏览器里打开界面（后台编辑器会自动交接）。
  - 监视器放在 Claude 桌面应用的内置浏览器面板里（`preview_start` 打开 `http://127.0.0.1:8199/rt_3d_vp/monitor`），或者让用户运行 `rtvp monitor`。
  - 独立版“渲染镜头” / `rt_render_shot` 和 ComfyUI 🎬Shots out 完成后，结果自动推送到监视器（0.8.9）；对话里只说简短状态，不贴图片。监视器开着时 `rt_capture_preview` 不会把图贴进对话，自己需要看时传 `inline=true`。
  - 回复后不用挂 watch：用户在监视器里发送时 `Stop` 钩子会唤醒你（见上面“监视器对话模式”）。
  - 用户消息里出现“[RT 监视器 …] 有 N 条给 Claude 的未读反馈”（提示词钩子带进来的）时，先用 `rt_get_review_feedback` 读完再回答。
- **环境出问题（0.8.2）**：渲染失败、很慢、生成模型不可用、连不上时，先调用 `rt_doctor`（`render=true` 会试渲染），把失败项和“修复”告诉用户。不要自己去装软件或改系统设置。
- **示例（0.8.2）**：用户想从头试或要参考场景时，用 `rt_samples` 列出示例；复制并打开（`open=true`）会替换工作室当前的项目，先问用户。
- **运镜（0.8.2，0.8.5 起界面上没有这一行，只能由智能体设置）**：给某个镜头加运镜不需要 ComfyUI 的 Camera Control 节点，用 `{"action":"set_shot_motion","camera":"Cam1","motion":"orbit","strength":1.2}`（可选 `target`、`speed`；`motion: "none"` 去掉）。可选的运镜见 `AGENT_REFERENCE.md`。
- **Shot Edit 轨道（0.8.5）**：只有一个 Shot Edit 面板，每台相机一条以相机命名的轨道。同一台相机的其他镜头是这条轨道上的片段，片段之间不能重叠，首尾相接可以，比如 `0–48` 接 `48–96`。会重叠的 `add_shot` / `update_shot` 返回 `skipped` 和原因，看到后告诉用户。按 `name` 找镜头时只匹配给定 `camera` 的镜头。一台相机的其他轨道只能来自 Imp Cam（`importFromCamera`，烘焙副本，源相机不受影响；界面上是半透明细轨道）；源相机改动后，用 `update_shot` 加 `rebake:true` 重新烘焙。Mix 只用在同一台相机的主轨道和 Imp Cam 轨道之间，不跨相机。不需要缓入缓出时不要传 `easeIn` / `easeOut`。详见 `AGENT_REFERENCE.md` 第 7 节。
- **时间范围（0.8.5）**：`{"action":"set_timeline","start_frame":0,"end_frame":200}` 设 3D Stage 自己的时间范围（也就是播放条上的开始 / 结束帧）。ComfyUI 里上游连了 time date 时以它为准，返回里带 `skipped_range` 和原因。
- **LUT（0.8.5）**：出片画质对象可带 `lut`（如 `kodak2383`、`portra400`、`teal_orange`，完整列表见 `AGENT_REFERENCE.md`）；胶片和印片类 LUT 代替色调映射。`color.mode: "neutral"` 就是 Khronos PBR Neutral。ComfyUI 出片用 `rt_configure_shots_out_and_queue` 的 `quality` / `groups[i].quality`。
- **真实感（0.8.5）**：
  - 出片画质对象可带 `ao: true`（环境光遮蔽）、`soft_shadows: true | {softness 0–1}`（柔和阴影，会增加采样数）、`smaa: true`，只影响 shader 通道。
  - 地面用 `set_material` 的 `reflective_floor` / `wet_floor` 做反光。
  - 视口预览用 `set_viewport` 的 `fx: {enabled, follow, ao, lut}`。0.8.7 起 `follow` 默认开：camera 视图按出片画质显示（色彩、曝光、后期链、LUT、AO，隐藏编辑器辅助线），返回 `fx_status`；`follow:false` 才用手选的 `ao`。`lut`（工具栏的视图 LUT）是独立的一层（0.9.2）：预览关着也生效，`follow` 时盖住出片 LUT，设它不会改 `enabled`，也不进出片；出片的 LUT 用画质对象的 `lut`。带 `post()` 的场景模块项目（WebGPU）：预览关着时 camera 视图不带模块后期，开着才是成片（0.9.2）。
  - 自己的 LUT（0.8.7）：把 `.cube` / `.3dl` 放进 `ComfyUI/input/3d_assets/`（建议 `luts/` 子目录），画质里写 `"lut": "file:luts/名字.cube"`；sRGB 进、sRGB 出，在色调映射之后套用。文件坏了或找不到时出片直接报错。
- **three.js 版本（0.9.3）**：默认 r187，一般不用改。只有场景模块要用 r187 没有的写法（如 `lightMapNode`、`receivedShadowNode`）时，才用 `{"action":"set_render_profile","three":"r188"}`。换了画面会变：环境光 / 半球光多出反射，环境光遮蔽变弱，`ocean/scene.js` 的天空颜色明显不同；已经调好的项目先问用户，换完出图比对。r188 删掉了一批旧扩展（`Water2`、`Refractor`、`SSRPass`、`GTAOPass`、`SSAOPass`、`TAARenderPass`、`GammaCorrectionShader` 等），模块引用它们会加载失败。旧项目里的 `r188dev` 就是 r188，不用改。
- **粒子（0.8.5）**：`{"action":"add_particles","name":"Fire","preset":"fire","pos":[0,0,0]}`，预设有 fire / smoke / dust / sparks / embers / rain / snow / mist。雨和雪放在场景上方（如 y 6，用 `area` 设宽度）。默认只进 shader 通道，`mask:true` 才进 mask，depth / normal 里永远没有；路径追踪不渲染粒子。
- **群体运动（0.8.5）**：`{"action":"simulate_crowd","match":"Walker","mode":"follow_path","curve":"路径曲线","start":0,"end":96}`，模式还有 `goto`（`target`）、`wander`、`flock`。会自动避开彼此和场景里的物体，结果写成关键帧；重跑只替换上次烘焙的关键帧，`clear:true` 删除。把返回里的 `overlaps` / `warnings` 告诉用户。
- **造场景（0.8.6）**：常见物体先 `place_asset`（素材库 `input/3d_assets/library/rtvp`，Poly Haven / Kenney / Quaternius CC0，用到才下载；`query` 用英文名词，`label` 当 mask 类别）；库里没有就 `build_model` 写零件库代码，**看四视图预览**再改。
  地形 `generate_terrain`（`river:true` 带河流水面）、散布 `scatter`（rock / tree / pine / bush 或库模型）、房间 `generate_room`、街道 `generate_street`；贴图 `set_material` 的 `texture`、HDRI `set_environment` 的 `hdri`。MCP `rt_library` 搜索 / 下载 / 列出。告诉用户用了哪些素材和许可。
- **看图建场景（0.8.6）**：用户给图时自己看图，`set_reference_image` → `calibrate_camera`（`fov` / `height` / `horizon_y`）→ 地面和环境 → `place_from_image`（物体框 bbox）→ `compare_reference` 对比修正，或一次 `build_scene`。细节见 AGENT_REFERENCE 第 14 节。
- **更多素材和第二个建模后端（0.8.8）**：`rt_library` / `place_asset` 还能搜到 GitHub 目录里的 three.js 示例模型、sand3d 示例模型和程序、glsl-studies 着色器（`kind` 多了 `lut` / `program` / `shader` / `example`），用到才下载；标了 `restricted` 的（非商用、Mixamo、许可没写）不会被自动选中，只有给出 id 才下载，用前告诉用户许可。`build_model` 加 `"backend":"sand3d"` 时 `code` 写 sand3d 的 Python（`def build(): return …`）；没装 sand3d 时返回里有安装命令，`rt_doctor` 也会显示。0.9.1 起两个后端统一：单位都是米（照抄 sand3d 毫米示例加 `s3d.units("mm")`），进舞台都是 Y 朝上、正面 +Z，材质名通用（同名同样子），`kit.part('code:<名字>')` 把库里的模型（如 sand3d 零件）拼进 kit 模型，同名重做是替换（旧版在 `.prev/`），换另一个后端做的同名模型要 `replace:true`。内置场景模块 `add_scene_module` 的 `src`：`ocean`（海面 + 天空）、`lensflare`（镜头光晕）、`clouds`（体积云，仅 WebGL）；远景要把相机 `far` 调大（默认 100 m），要 mask 时海面用 `sky:false` 再 `set_environment`。细节见 AGENT_REFERENCE 14.1 / 14.2 / 14.3.1。
- **动物、特效、bob 建模（0.9.2）**：动物用 `{"action":"add_scene_module","src":"wildlife/scene.js","params":{"species":"red-fox"}}`（animaJS，263 个物种，真实尺寸，昆虫要给 `scale` 10–20；`count`、`path` 让它们成群或沿路线走；物种名用 `rt_library` 搜 `kind:"module"`）。特效用 `src:"vfx/scene.js"`，`params.file` 填素材库里的 Eteru 效果文档（如 `eteru/examples/furnace-breath.effect.json`），只支持 WebGL，只进 shader 通道。两个模块的代码和模型第一次用时自己下载（要联网），告诉用户许可（animaJS MIT、Eteru Apache-2.0）。`build_model` 加 `"backend":"bob"` 时 `code` 写 Bob 脚本（米、Z 朝上），返回的 `checks` 是每个零件的封闭性、体积、包围盒和警告，先改到没有警告再看四视图；bob 要用户自己装，没装时返回里有安装办法，不要替用户装。用户用日常说法时这样对应：“加一团火 / 烟 / 雨”先用粒子 `add_particles` 的预设，要夸张的技能特效才用 vfx 模块；“鸭子游泳”这类先加水面（`ocean/scene.js` 或带河的地形），再把动物模块放在水面高度；“一群…”用动物模块的 `count` 和 `path`（`simulate_crowd` 只管舞台上的角色和模型，不管模块里的动物，动物之间不互相避让）；按常用名搜不到物种时换具体名字（鸭子 = `mallard`，素材库的搜索只认英文）。细节见 AGENT_REFERENCE 14.2 / 14.3.1。
- **建模（0.9.3）**：用什么工具由你决定，RTVP 只给候选（`rt_library`，`kind:"any"`）、收结果、报数字，也不限于这台电脑上有的。`build_model` 的
  `backend`：`kit`、`bob`、`sand3d`、`blender`、`human`（人体，GNM）、`comfyui`（任何流程，本机或别处）、`file`（任何办法做好的模型文件）；`spec` 是各工具共用的尺寸。
  各自能做什么、不能做什么、要多久：`skills/rt-3d-vp/MODELING.md`。先问用户的只有：上传他们的图片、花钱、下载大模型、安装东西。
- **序列帧特效（0.9.2）**：`{"action":"add_flipbook","name":"Burst","file":"<文件夹>/Atlas.json","pos":[0,0,0]}` 把一张序列帧（TsubuNova 导出的 `Atlas.json` + `Atlas.png`，或任何行列式 PNG 加 `columns` / `rows` / `fps`；放在 `input/3d_assets/scenes/flipbook/` 下）放成一张朝向相机的卡片，按舞台时间播放，WebGL / WebGPU 都行，只进 shader 通道。`project:"tsubunova:<id>"`（`rt_library` 搜 `kind:"module"`、`tsubunova` 加英文关键词，344 个，`recipes` 类是成品）会调用户自己装的 TsubuNova，按 `camera` 的方向渲染成序列帧再放上去；没装时返回 `skipped` 和下载地址，告诉用户，不要替用户装（`rt_doctor` 的“特效”一栏显示装没装）。卡片是从一个方向渲染的平面画面：相机绕着它转的镜头要换角度重渲，或改用粒子 / vfx 模块。用了 TsubuNova 的部件告诉用户许可（MIT）。细节见 AGENT_REFERENCE 14.3.1。
- **camera 视图按剪辑播放（0.8.5）**：编辑器里只有一个 camera 视图时，它显示当前帧上 Shot Edit 片段覆盖的相机（重叠时选中的轨道优先，否则面板上面的轨道）；多个 camera 视图各播自己的。向用户解释“视口里看到的是哪台相机”时按这个规则。
- **从 ComfyUI 带回来的内容（0.8.2）**：体检里的 `baked_items` 表示这些物体或镜头是从 ComfyUI 节点图烘焙来的。在工作室里可以改，但用户回到 ComfyUI、那条输入还连着时会以上游为准，改之前提醒用户。
- **体检和按镜头归档（0.8.2）**：渲染或生成前，先用 `rt_lint_stage` 检查舞台（id 重复、没有灯、镜头超出时间线等），把错误和警告告诉用户。出片默认写到 `output/rtvp/<项目>/<相机>/standalone/…`，同一个镜头的所有版本（ComfyUI 和生成结果也在内）都可以在 `compare.html` 里对比。`rt_render_shot` 返回的 `archive.compare_url` 就是对比页的地址。
- **同一个项目两边轮流编辑（S1）**：场景的 `meta.rtvp_project` 把它关联到 `user/rtvp_projects/` 里的项目文件，项目文件是唯一的权威版本。同一时间只有持锁的一边（工作室或某个 3D Stage 节点）能写，另一边只读并自动跟随。智能体改场景前用 `rt_inspect_stage` 看 `_host`，确认改的是正在编辑的那一边；被拒时（`read_only` / `not_holder`）告诉用户在那一边点“接管”。详见 `docs/COMFY_ROUNDTRIP.md` 第 3 节。
- **在 ComfyUI 中打开（M5）**：独立工作室里的镜头可以用 `rt_open_in_comfyui` 导出为普通的 ComfyUI 工作流，并放进 ComfyUI 的工作流列表（`workflows/rtvp/...`），由用户自己打开、精修、运行。`gen` 可选 `none` / `i2i` / `flf2v` / `h3`，生成类需要 `prompt`。0.8.5：`shot:"all"` 导出全部镜头，`minimal:true` 只导出 🏛️3D Stage → 🎬Shots out；不再带 ⏱️Time Set；返回的 `open_url` 打开后 ComfyUI 会新建空白工作流页并载入它（工作室顶栏“打开 ComfyUI”就是这样做的）。反方向用 `rtvp.py import 工作流.json` 存成项目。详见 `docs/COMFY_ROUNDTRIP.md`。
- **详细参数手册（按需查阅）**：`AGENT_REFERENCE.md`
