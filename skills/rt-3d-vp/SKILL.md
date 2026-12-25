---
name: rt-3d-vp
description: 用 RT 3D VP Studio（独立工作室 :8199 或 ComfyUI :8188 插件）搭 3D 场景、摆相机和运镜、编排 Shot Edit、出片渲染、调用图像/视频生成、在 RT 监视器里审片。用户提到 3D 舞台、虚拟制片、机位、镜头、运镜、Shots out、RT 监视器、rtvp，或要把 .blend / three.js 场景导入 RTVP 时使用。
version: 0.8.5
license: MIT
platforms: [linux, macos, windows]
---

# RT 3D VP Studio — 通用 Agent 导演指令（Codex / Antigravity / 其它 MCP 客户端）

插件目录：本文件往上两级，即 `skills/rt-3d-vp/` 的上两层，通常是 `<ComfyUI>/custom_nodes/RT_3D_VP_Studio`（下文 `$RTVP`；`<ComfyUI>` 是 ComfyUI 安装目录）。
参数手册：`$RTVP/AGENT_REFERENCE.md`；指令定义唯一来源：`$RTVP/web/ops.schema.json`；生成：`$RTVP/docs/GENERATION.md`。

## 0. 工具与名字
- 全部能力在 MCP 服务 `rt-3d-vp`（`mcp_server.py`）里，工具短名都是 `rt_*`，各客户端的完整名：
  - Codex：`mcp__rt_3d_vp__rt_inspect_stage`（工具是延迟加载的，找不到就按 `rt_3d_vp` 搜索）。
  - Antigravity：插件 `rt-3d-vp` 带的 MCP 服务，工具名就是 `rt_*`（必要时界面会加插件前缀）；“Additional Options (...) >
    MCP Servers”里能看到。
  - Claude Code：`mcp__rt-3d-vp__rt_inspect_stage`。下文一律写短名。
- 终端备用（`rtvp` 不在 PATH 上，一律写完整路径）：
  - `$PY` = `<ComfyUI>/venv/bin/python`，`$RTVP_BIN` = `<ComfyUI>/venv/bin/rtvp`
  - `$PY $RTVP/rt_ctl.py <status|op|preview|render|lint|review|watch|reply>`
  - Codex 默认沙箱禁网（连 127.0.0.1 也不行）：`rt_ctl.py`、`$RTVP_BIN` 都连不上工作室。**Codex 只用 MCP 工具**，
    需要等待的事（监视器反馈）都有对应的 MCP 写法。

## 1. 连哪一边（独立版 vs ComfyUI 版）
- 两边提供同一套 `/rt_3d_vp/*` 接口：工作室有页面开着时连工作室（:8199），否则 ComfyUI（:8188）优先、工作室兜底。
- 每个返回都带 `_host`，改场景前先 `rt_inspect_stage` 看清改的是哪一边。
- 固定一边：MCP 服务环境变量 `RTVP_MCP_TARGET=studio|comfyui`。
- 只属于 ComfyUI 的操作（`configure_shots_out`、queue、节点图）在工作室里返回 `skipped`；`rt_project` / `rt_render_shot` / `rt_open_in_comfyui` 只在工作室可用。
- 两边都没开：先 `rt_doctor`，再请用户启动（或 `systemctl --user start rtvp-studio`）。不要自己装软件、改系统设置。
- 被拒 `read_only` / `not_holder`：同一项目另一边持锁，告诉用户去那一边点“接管”。

## 2. 标准流程
1. `rt_inspect_stage`（默认精简；细节用 `query` / `ids`，`detail=full` 才全量）。
2. 写 ops → `rt_validate_ops` 预检 → `rt_apply_stage_ops`。一次 ≤ 10 条，看返回的 `applied_ops[]`（`skipped` 表示没找到对象）。
3. `rt_lint_stage` 体检，把错误和警告告诉用户。
4. `rt_capture_preview` 看预览（监视器开着时图不回传，自己要看传 `inline=true`）。
5. 出片：工作室 `rt_render_shot`（`shot='all'` 出全片）；ComfyUI `rt_configure_shots_out_and_queue`（`camera`：`All Cameras` 接成一条，`Each Camera` 每台相机各输出一份）。
   - **先单帧，再序列（0.8.7）**：测试、预览、改完要看效果时，不要一上来就渲染整段序列或视频。先只出首帧、中间帧、尾帧：
     工作室 `rt_render_shot(shot=..., frames='first,mid,last')`（也可写帧号 `'0,50,100'`；只出 PNG、按帧号命名、不出视频，
     不能和 `shot='all'` 一起用）；ComfyUI 用 `rt_capture_preview` 按镜头的首、中、尾帧各出一张（`frame` 参数），
     或 Shots out 的单帧行。把这几帧给用户看；单帧没问题后，**先问用户**要不要出完整序列 / 视频（说明大概耗时），
     得到同意再渲染整段或 `queue`。用户明确要求直接出全片时照做。
6. 生成：`rt_list_gen_models` → `rt_generate`（`render_dir` = 渲染返回的 `out_dir`）→ `rt_gen_job` 轮询 → 多镜头用 `rt_stitch_film`。

## 3. 长任务
MCP 调用最多等 45 秒：没做完返回 `status: running` + `job_id`。用 `rt_render_shot(job_id=...)` / `rt_gen_job(job_id)` 隔 20–30 秒轮询到 `ok`。本地模型冷启动要几分钟，视频更久。不要重复提交同一个任务。

## 4. 场景防呆（坐标：Three.js 右手 Y-up，地面 Y=0，前景 +Z）
1. 不碰辅助线 `grid_default`；实体地面用 Grid（`object_type:"plane"`，默认水平 5×5 米、在原点），不传 `rot`，用 `size:[宽,长]` 调大小。
2. 内置角色 `character` 原生站立，不传 `rot`（转向只传 `rot:[0,yaw,0]`）。
3. 强戏剧光强度默认 `1.0`，并关掉或调低工作室照明（它开着时会进成片，新舞台默认开）；聚光 / 太阳光用 `look_at` 指方向。
4. 相机优先 `look_at`，或 `target + aimMode:"look_at"`；环绕曲线 `facePath:false`。
5. 优先 `upsert_object` / `upsert_camera` / `upsert_curve`（可重复执行），批量添加时每个 id 唯一。
6. 摆放以 `applied_ops[].world_size`（米）为准；外部模型用 `target_height` / `normalize_scale`；给主体写 `prompt`。
7. 灰盒先改善再生成：`set_environment`（preset day/dusk/overcast/night），`set_material`（如 `{"action":"set_material","match":"Rock","preset":"rock"}`）；资源用 `rt_list_assets` 查。
8. 运镜：`{"action":"set_shot_motion","camera":"Cam1","motion":"orbit","strength":1.2}`（`motion:"none"` 去掉）。0.8.5 起工作室界面上没有“Motion / 运镜”这一行，运镜只能由你用这条指令设置。
9. 撤销：`{"action":"undo"}`。
10. Shot Edit 轨道（0.8.5）：
   - 只有一个 Shot Edit 面板，每台相机一条以相机命名的轨道（工作室里打开面板时自动补齐）。
   - 同一台相机的其他镜头是这条轨道上首尾相接、不重叠的片段（`0–48` 接 `48–96`），会重叠的 `add_shot` / `update_shot` 返回 `skipped` 和原因，告诉用户。
   - 按 `name` 找镜头时只匹配给定 `camera` 的镜头，每台相机都可以有自己的 `Shot1`。
   - 其他轨道只能来自 Imp Cam（`importFromCamera`，烘焙副本，界面上是半透明细轨道）；源相机变了以后，`update_shot` 加 `rebake:true` 重新烘焙。
   - Mix 只用在同一台相机的轨道和它的 Imp Cam 轨道之间，不跨相机。
   - 不需要缓入缓出时**不传** `easeIn` / `easeOut`（两个都传 `false` 会去掉缓入缓出）。
   - 编辑器里只有一个 camera 视图时，它按 Shot Edit 的剪辑播放：当前帧被哪台相机的片段覆盖就显示哪台；重叠时选中的轨道优先，否则取面板上面的轨道（场景相机顺序）。多个 camera 视图各播自己的相机。
11. 时间范围（0.8.5）：`{"action":"set_timeline","start_frame":0,"end_frame":200}` 设 3D Stage 自己的时间范围（播放条上的开始 / 结束帧，随项目保存；`total_frames` 是 `end_frame` 的旧写法）。ComfyUI 里上游连了 time date 时以它为准，返回带 `skipped_range` 和原因，照实告诉用户。
12. 粒子（0.8.5）：`{"action":"add_particles","name":"Rain","preset":"rain","pos":[0,6,0],"area":12}`，预设有 fire / smoke / dust / sparks / embers / rain / snow / mist。默认只进 shader 通道，`mask:true` 才进 mask，depth 里永远没有；路径追踪不渲染粒子。同一帧不管怎么到达，结果都完全一样。
13. 群体运动（0.8.5）：`{"action":"simulate_crowd","objects":["A","B","C"],"mode":"follow_path","curve":"路线","start":0,"end":120,"speed":1.4}`，模式还有 `goto`（`target`）、`wander`、`flock`。自动避开彼此和场景物体，烘焙成关键帧；重跑只替换上次的，`clear:true` 删除。返回里的 `overlaps` > 0 就加大 `separation` 或 `spread`。
14. 造场景（0.8.6，细节见 AGENT_REFERENCE 第 14 节）：常见物体先 `place_asset`（`query` 用英文名词，`label` 当 mask 类别，y 省略=站在地上）；
   库里没有就 `build_model` 用零件库写代码，**看返回的四视图预览**检查比例再改；地形 `generate_terrain`（可带河流）、散布 `scatter`、房间 `generate_room`、街道 `generate_street`；
   贴图 `set_material` 的 `texture`，HDRI `set_environment` 的 `hdri`。素材只用 CC0、用到才下载，告诉用户来源和许可（返回里的 `source` / `license`）。
15. 看图建场景（0.8.6）：自己看图 → `set_reference_image` → `calibrate_camera`（镜头、高度、地平线）→ 地面和环境 → `place_from_image`（每个物体给框 bbox）→ `compare_reference` 对比修正；或一次 `build_scene`。
16. 更多素材和 sand3d（0.8.8）：`rt_library` 还能搜 three.js 示例模型、sand3d 模型 / 程序、glsl-studies 着色器（`kind`: model / lut / program / shader / example），用到才下载；`restricted` 的（非商用、Mixamo、许可没写）不会自动选中，只有给 id 才下载，用前告诉用户许可。`build_model` 加 `"backend":"sand3d"`，`code` 写 sand3d Python（`def build(): return …`）。0.9.1 起两个后端一套规则：单位都是米（照抄 sand3d 毫米示例时第一行加 `s3d.units("mm")`），进舞台都是 Y 朝上、正面 +Z（sand3d 程序里仍是 Z 朝上、正面 -Y），材质名通用（舞台预设和 sand3d 的 `oak` / `brass` / `moss` … 两边都能用，同名同样子）；kit 用 `kit.part('code:<名字>')` 拼库里的模型（比如 sand3d 做的零件）；同名重做是替换（旧版在 `.prev/`），换掉另一个后端做的同名模型要 `replace:true`。`rt_doctor` 显示 sand3d 装没装。内置场景模块 `add_scene_module` 的 `src`：`ocean`、`lensflare`、`clouds`（仅 WebGL）；远景把相机 `far` 调大（默认 100 m），要 mask 时海面 `sky:false` 再 `set_environment`。细节见 AGENT_REFERENCE 14.1 / 14.2 / 14.3.1。
17. 动物、特效、bob 建模（0.9.2）：动物 `{"action":"add_scene_module","src":"wildlife/scene.js","params":{"species":"red-fox"}}`（animaJS，263 个物种，真实尺寸，昆虫给 `scale` 10–20；`count`、`path` 成群或沿路线走；物种名用 `rt_library` 搜 `kind:"module"`）。特效 `src:"vfx/scene.js"`，`params.file` 填素材库里的 Eteru 效果文档（如 `eteru/examples/furnace-breath.effect.json`），只支持 WebGL，只进 shader 通道。两个模块的代码和模型第一次用时自己下载（要联网），告诉用户许可（animaJS MIT、Eteru Apache-2.0）。`build_model` 加 `"backend":"bob"` 时 `code` 写 Bob 脚本（米、Z 朝上），返回的 `checks` 是每个零件的封闭性、体积、包围盒和警告，先改到没有警告再看四视图；bob 要用户自己装，没装时返回里有安装办法，不要替用户装。用户用日常说法时这样对应：“加一团火 / 烟 / 雨”先用粒子 `add_particles` 的预设，要夸张的技能特效才用 vfx 模块；“鸭子游泳”这类先加水面（`ocean/scene.js` 或带河的地形），再把动物模块放在水面高度；“一群…”用动物模块的 `count` 和 `path`（`simulate_crowd` 只管舞台上的角色和模型，不管模块里的动物，动物之间不互相避让）；按常用名搜不到物种时换具体名字（鸭子 = `mallard`，素材库的搜索只认英文）。细节见 AGENT_REFERENCE 14.2 / 14.3.1。
18. 序列帧特效（0.9.2）：`{"action":"add_flipbook","name":"Burst","file":"<文件夹>/Atlas.json","pos":[0,0,0]}` 把一张序列帧（TsubuNova 导出的 `Atlas.json` + `Atlas.png`，或任何行列式 PNG 加 `columns` / `rows` / `fps`；放在 `input/3d_assets/scenes/flipbook/` 下）放成一张朝向相机的卡片，按舞台时间播放，WebGL / WebGPU 都行，只进 shader 通道。`project:"tsubunova:<id>"`（`rt_library` 搜 `kind:"module"`、`tsubunova` 加英文关键词，344 个，`recipes` 类是成品）会调用户自己装的 TsubuNova，按 `camera` 的方向渲染成序列帧再放上去；没装时返回 `skipped` 和下载地址，告诉用户，不要替用户装（`rt_doctor` 的“特效”一栏显示装没装）。卡片是从一个方向渲染的平面画面：相机绕着它转的镜头要换角度重渲，或改用粒子 / vfx 模块。用了 TsubuNova 的部件告诉用户许可（MIT）。细节见 AGENT_REFERENCE 14.3.1。
19. 建模（0.9.3）：用什么工具由你决定，RTVP 只给候选、收结果、报数字，也不限于这台电脑上有的。`build_model` 的 `backend` 有 `kit`、`bob`、`sand3d`、`blender`、`human`（人体，GNM）、`comfyui`（任何流程，本机、别的电脑或在线）、`file`（你用任何办法做好的模型文件）。`spec` 是各工具共用的一份尺寸；`code_file` / `edits` 省去重发程序；返回的 `mesh`、`size_error` 先看数字，再看图。每个工具能做什么、不能做什么、要多久，写在同目录的 `MODELING.md`，做比较复杂的模型前读一次。只有四件事先问用户：上传他们的图片、花钱、下载大模型、安装东西。

## 5. 画质与生成
- `quality`：`draft` / `high` / `cinema` / `film` / `pathtrace`，或对象（ssaa、motion_blur、dof、sky、color{mode: neutral|agx|aces, exposure}、lut）。`neutral` 就是 Khronos PBR Neutral。
- `lut`（0.8.5，胶片 / 风格 LUT）：`portra400` `portra160` `velvia50` `velvia100` `kodachrome25` `kodachrome64` `vision3_250d` `vision3_500t` `kodak2383` `kodak2393` `fuji3513` `fuji3510` `cinestill800t` `teal_orange` `dark_moody` `warm_vintage` `bleach_bypass` `pastel_film` `black_white`（名字不区分大小写和空格）。Vision3 / 2383 / 2393 / 3513 / 3510 / CineStill 吃场景线性光的 Log、代替 `color.mode` 的色调映射；其余在 sRGB 显示空间、色调映射之后套用。例：`{"ssaa":2,"color":{"mode":"neutral","exposure":"auto"},"lut":"kodak2383"}`。这些是近似模拟，不是厂商官方 LUT，告诉用户时照实说。
- 真实感（0.8.5）：`quality` 还可以带 `ao: true`、`soft_shadows: true`（或 `{softness: 0.3}`，会增加采样）、`smaa: true`，只改 shader 通道。地面反光用 `set_material` 的 `preset: "reflective_floor"` / `"wet_floor"`。
- 自己的 LUT（0.8.7）：`.cube` / `.3dl` 放在 `ComfyUI/input/3d_assets/` 下，`lut: "file:luts/名字.cube"`（sRGB 进出，色调映射之后）。
- 视口“成片预览”`set_viewport` 的 `fx: {enabled: true}` 默认按渲染设置显示，即跟随出片画质（0.8.7 `follow`，编辑器里的勾选项叫“渲染设置”），看 `fx_status`；`fx.lut`（工具栏的视图 LUT）是独立的一层（0.9.2）：预览关着也生效，跟随时盖住出片 LUT，设它不改 `enabled`，不进出片；不预览超采样、运动模糊、景深、柔和阴影、天空光、SMAA，路径追踪按光栅显示。WebGPU 工程同样可用（预览走出片的 GpuLook，含模块自带后期；关掉预览时 camera 视图不带模块后期，只套项目的色彩和曝光），自动曝光按 0 EV。
- three.js 版本（0.9.3）：默认 r187，一般不用改。只有场景模块要用 r187 没有的写法（如 `lightMapNode`、`receivedShadowNode`）时，才用 `{"action":"set_render_profile","three":"r188"}`。换了画面会变：环境光 / 半球光多出反射，环境光遮蔽变弱，`ocean/scene.js` 的天空颜色明显不同；已经调好的项目先问用户，换完出图比对。r188 删掉了一批旧扩展（`Water2`、`Refractor`、`SSRPass`、`GTAOPass`、`SSAOPass`、`TAARenderPass`、`GammaCorrectionShader` 等），模块引用它们会加载失败。旧项目里的 `r188dev` 就是 r188，不用改。
- ComfyUI 出片同样可以带 `quality`（含 `lut`）：`rt_configure_shots_out_and_queue` 的 `quality` 或 `groups[i].quality`。
- 图生图：`comfyui:krea2-turbo`，mode `i2i`，`strength` 0.3–0.4，提示词描述整个画面。
- 视频：`comfyui:minimax-h3-flf2v`，mode `flf2v`，最好先把首尾帧各做一次 i2i。
- **返回 `needs_confirmation`（要上传本地图片或要花钱）：必须先问用户**，用户同意后才带 `allow_upload` / `max_cost_usd` 重试，绝不自行设置。
- 返回 `budget_exceeded`：告诉用户额度只能由用户用 `rtvp budget`（`$RTVP_BIN budget`）修改，Agent 不得尝试。花费用 `rt_gen_budget` 查。
- 生成会占满 24 GB 显存。

## 6. RT 监视器（只在对话里用，不开工作室界面）
- 工作室无界面启动：`$RTVP_BIN studio --headless`（工作室没开时请用户运行，或 `systemctl --user start rtvp-studio`）；
  监视器地址 `http://127.0.0.1:8199/rt_3d_vp/monitor`（或用户运行 `$RTVP_BIN monitor`）。
- 渲染和出片结果自动进监视器（0.8.9：独立版“渲染镜头” / `rt_render_shot` 和 ComfyUI 🎬Shots out 完成后都会推送）；你的回复只写在自己的对话里，监视器里没有回复卡片。
- **多 Agent（0.8.3）**：监视器同时服务 Claude / Codex / Antigravity。用户在监视器里选一个 Agent 发消息，消息只发给它；已读标记、在线状态都按 Agent 分开。
  你的身份由 MCP 服务的 `RTVP_AGENT` 决定（安装脚本已设：Codex=`codex`，Antigravity=`antigravity`，Claude 默认 `claude`），
  `rt_get_review_feedback` / `rt_monitor_status` 只返回给你的消息。命令行一律带 `--agent <你>`。
- 等用户反馈：
  - Codex / Antigravity：循环调用 `rt_monitor_status(wait=40)`（在 RT 服务里等，不受沙箱影响），`reason` 是 `timeout` 就再调一次。
  - Antigravity 还有插件钩子（`PreInvocation`）：每次思考前把新来的、给你的监视器消息注入一次（同一对话不重复）。
  - 看 `reason`：`feedback` → `rt_get_review_feedback` 读取并处理；`timeout` → 再挂一次或回到对话；`monitor_closed` / `monitor_not_open` → 回到对话。
  - 没挂 watch 时，用户下一次在对话里说话，提示词钩子会把“[RT 监视器 …] 有 N 条给 <你> 的未读反馈”带进上下文：先 `rt_get_review_feedback` 读完再回答。
- 收到“看反馈”（唤醒或钩子带进来的）：`rt_get_review_feedback` 读完照着做，结果直接在对话里回复。
- 多个 Agent 可以同时挂 watch，各收各的；但**同一个舞台同一时间只让一个 Agent 修改**。

## 7. 其它
- 舞台音轨（0.8.7）：场景的 `audio_tracks`（`{"action":"set_audio","tracks":[{"name","file":"input/ 下的路径","start":舞台帧}]}`，替换整个列表，`append:true` 追加，`[]` 清空）。场景模块自己的声音（模块导出 `audio: {record, render}`，如 golden_line）用 `{"action":"bake_module_audio","module":"…"}` 离线渲染成 `input/3d_assets/<模块 id>_audio.wav` 并放上音轨（同名替换，可重跑）。编辑器（工作室和 ComfyUI 视口）在实时播放且勾选 Audio 时跟着时间轴播放音轨。ComfyUI 的 🏛️3D Stage 第三个输出 `audio_out`（AUDIO，按舞台帧范围混好，没有音轨时是静音），接 ComfyUI 自带的保存音频 / 视频节点出文件。Shot Edit 里不显示音轨。
- 导入 Three.js 场景（threejs.org/editor 导出、`Object3D.toJSON()`、编辑器 `app.json`）：`rt_import_threejs`（`path`；`mode:"add"` 并入，`"replace"` 会清空舞台，先问用户；可先 `dry_run`）。背景 / 环境贴图（0.8.8，含 HDR）也导入，成为“自定义”环境；切预设后用 `set_environment {"preset":"custom"}` 切回。把返回的 `warnings` 告诉用户。GLB / FBX / OBJ 用 `add_object` + `modelFile`。
- 导入 Blender 场景（0.9.2）：用户给的是 `.blend` 时用 MCP `rt_import_blend`（`path`），不用先从 Blender 导出 GLB。只用于独立工作室；大场景首次导入要几分钟，返回 `status:"running"` 就带 `job_id` 再调。`log` 里提示“文件由更新的 Blender 保存”时，用 `blender` 指定用户装的 Blender 程序再导一次。`.blend` 不会被改写，改过后再导入一次即可：工作室里改过的保留，其余跟 `.blend` 走。把 `log` 里“注意：”开头的几条告诉用户。
- 项目管理（独立工作室）：`rt_project`（`action`：`status` / `list` / `new` / `open` / `save`）；新建空白场景直接用 `rt_project(action="new")`，不要对当前项目直接 `reset_scene` 以免自动保存覆盖旧文件（当前项目有未保存改动时先问用户，需要时传 `save_first:true`）。
- 示例项目：`rt_samples`；`open=true` 会替换当前项目，先问用户。
- 用户拖进监视器的图：事件里 `item.kind` 是 `"drop"`，`file_path` 就是这张图。它是用户给的参考图，不是出片结果，也没有镜头和相机信息。
- 监视器批注：`rt_get_review_feedback` 的事件带标注图和笔画坐标（`camera_curve` / `select_region` / `motion_arrow`），格式见 AGENT_REFERENCE 第 13 节。
- 镜头导出到 ComfyUI：`rt_open_in_comfyui`（gen: none/i2i/flf2v/h3；`shot:"all"` = 全部镜头；`minimal:true` = 只要 🏛️3D Stage → 🎬Shots out 两个节点，不带 Save Image），只放进工作流列表，不排队。导出的工作流不带 ⏱️Time Set，舞台用项目自己的时间范围。返回的 `open_url` 在浏览器里打开会让 ComfyUI 新建一个空白工作流页并载入它（等同工作室顶栏的“打开 ComfyUI”）。
- `baked_items`：从 ComfyUI 节点图烘焙来的内容，回到 ComfyUI 时若上游还连着会被覆盖，改前提醒用户。
- 出错先 `rt_doctor`（`render=true` 试渲染），把失败项和“修复”转告用户。
