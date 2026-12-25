## [0.9.4] - 2026-12-25 - Windows 上的智能体能正常连接、监视器可以拖图、每台相机各输出一份、工作室照明开关处处生效

- **RT 监视器可以拖入图片**（`web/monitor.html`、`rt_vp/image_drop.py`、`rt_vp/review.py`）：把图片文件、网页里的图片或图片链接拖进监视器窗口，图片就进当前工作流 / 项目的结果列表（标“拖入”），完整显示、保持比例、跟着窗口缩放，和出片结果一样能批注、评分和发送。一次可以拖多张。
  - 图片存在这个监视器目录的 `dropped/` 里。PNG / JPEG / WebP / GIF 原样保存，BMP、TIFF、AVIF 等转成 PNG；单张最大 64 MB。
  - 链接先由页面自己取，网站不允许时再由服务端取：只认 http / https，只取图片，最多跳转 5 次，不访问本机和内网地址（跳转后的地址也查）。服务端取图不走系统代理。取不到时会说明原因，并建议先存成文件再拖。
  - 回归：`tests/regress/monitor_drop_check.py`。
- **独立版“渲染镜头”的“全部镜头”拆成两个选项**（`web/js/standalone_host.js`、`rt_vp/batch.py`、`rt_vp/standalone.py`）：“时间线 all camera”按时间线顺序把所有镜头接成一个输出；“每个镜头 each camera”每个镜头各输出一个。以前选一次两样都出。
  - 两种都会更新 `_edit/edit.json` / `edit.edl` 切点清单，之后都能“拼接成片”。
  - 智能体和命令行不变：`rt_render_shot shot='all'`、`rtvp.py render --all` 仍然是全片加每个镜头各一版。HTTP 接口 `/rt_3d_vp/standalone/render` 多了 `shot: "__each__"`。
  - 回归：`tests/regress/batch_check.py` 加四项。
- **🎬Shots out 的 Camera 多了 `Each Camera`**（`nodes.py`、`rt_vp/shots.py`、`web/js/rt_3d_vp_studio.js`）：每台相机各输出一份，后面接的节点（保存视频、生成等）对每台相机各跑一次；`shot_prompt` 和 `camera_data` 也是每台相机一份。旧工作流里存的值照常可用，输出不变。
  - 为此 Shots out 的输出在 ComfyUI 里都声明成列表，其他选项下列表只有一项，和以前的单个输出等效。更新后要重启 ComfyUI。
  - 回归：`tests/regress/each_camera_check.py`（`--comfy` 在真实 ComfyUI 里跑）。
- **修复：🎬Shots out 可能拿到别的工作流的画面，而且不报错**（`nodes.py`、`rt_vp/shots.py`、`web/js/rt_3d_vp_studio.js`）：以前渲染请求发给所有打开的 ComfyUI 页面，页面用自己当前打开的场景来渲染。用接口提交另一张工作流，或者在页面里点“运行”后、轮到它之前切到了别的工作流标签，出来的就是别的场景。
  - 现在只问提交这次运行的那个页面，而且它打开的必须还是同一张工作流，并按节点 id 取供图的那个 3D Stage；不符合时由后台的无界面 Chrome 按提交的内容渲染。接口提交（包括 comfy-cli）一律走无界面 Chrome。
  - 页面里点“运行”仍由页面渲染。一张图里有多个 3D Stage、经过 Select Case / PassThrough、3D Stage 在子图里时，也不会再认错舞台。
  - 渲染途中关掉页面，几秒内改走无界面 Chrome，不再最多等 10 分钟。
  - 设了 `RT_VP_RENDER_BACKEND=browser` 时，接口提交的工作流不再借用打开的页面，会没有画面并在日志里说明；这种情况用 `auto` 或 `headless`。
  - 更新后要重启 ComfyUI 并刷新页面。回归：`tests/regress/render_page_check.py`；页面开着时跑 `each_camera_check.py --comfy` 也能通过。
- **修复：🎬Shots out、stage_edit、3D Stage 放进子图后 `stage_in` 断开**（`web/js/rt_3d_vp_studio.js`）：页面只在最外层的图里查连线，查不到就把子图里的连线清掉，镜头列表变空，出来的也不是自己的场景。
  - 现在按节点所在的图查连线，并能穿过子图的输入、输出（多层嵌套也行）；改场景后，子图里的镜头列表跟着更新。
  - 3D Stage 或 Shots out 在子图里时，页面里点“运行”也由页面渲染，不再改走更慢的无界面 Chrome。
  - 页面没有渲染、改走无界面 Chrome 时，ComfyUI 日志里会写明原因。
  - 已知限制：ComfyUI 前端 1.53.6 把一个子图再打包进另一个子图时，会丢掉里面的连线（只用自带节点也一样）；进到子图里再建子图没有这个问题。
  - 回归：`tests/regress/subgraph_link_check.mjs`。
- **工作室照明的开关在所有出片方式里都起作用**（`rt_vp/stage.py`、`rt_vp/shots.py`、`nodes.py`、`web/js/scene_io.js`）：以前无界面 Chrome 和独立版出片时总是去掉这层补光，ComfyUI 页面出片时又总是带着，同一个场景亮度不一样。现在以舞台上的“工作室照明”开关为准：开着就按强度进成片，关掉就没有，几种方式的结果一致，路径追踪也一样。
  - **画面变化**：开关开着的场景，用独立版、接口提交或无界面 Chrome 出片会比以前亮；不想要就关掉开关。开关关着的场景、以及没存过这个开关的旧场景，画面不变。
  - stage_edit 去掉灯光时，工作室照明也一起去掉；下游的 3D Stage 用自己的开关。
  - 导入 three.js 场景（`replace`）时会关掉工作室照明，只留原场景的光。
  - `rt_lint_stage` 的“没有灯”只在工作室照明也关着时才提示。
  - 回归：`tests/regress/studio_light_check.py`。
- **修复：开了抗锯齿（SMAA）或后期效果时，偶尔出一张全黑图**（`web/js/render_fx.js`、`web/js/post_chain.js`）：出片的最后一步以前先画到页面的画布，再从画布取图。NVIDIA 显卡上的 Chrome 大约每秒有一个瞬间会丢掉刚画到画布上的内容，正好撞上时只剩清屏颜色。0.9.1 改过取图方式，没有解决这个原因。现在直接画进自己的缓冲再读取，不经过画布；画面和以前逐像素相同，出片时也不再改动编辑器画布的尺寸。
  - 验证：同样的时机反复执行，旧写法 2032 次丢了 81 次，新写法 2088 次一次没丢。回归：`tests/regress/fx_check.py` 加一项。
- **修复：Windows 上智能体的钩子和 MCP 服务乱码或连不上**（`rt_ctl.py`、`mcp_server.py`、`rt_vp/platform_util.py`）：中文、日文、西文 Windows 上 Python 默认用系统代码页收发文字，用 `python mcp_server.py` 直接登记的 MCP 服务返回不了工具列表，没带 `-X utf8` 的旧钩子也传不出监视器消息。现在两个程序自己固定用 UTF-8，旧的安装和手动配置更新插件后就能用，不用重装。macOS 和 Linux 不受影响。回归：`tests/regress/monitor_wake_check.py` 加了编码检查。
- **修复：Windows 上没用过 RT VP 的 Claude 会话也会被监视器消息唤醒**（`rt_ctl.py`）：钩子在 Windows 上读不到宿主传来的会话信息，分不清是哪个会话；Antigravity 因此会在同一个对话里反复收到同一条消息。现在三个系统用同一种读取方式。macOS 和 Linux 的行为不变。回归：`tests/regress/monitor_wake_check.py` 模拟 Windows 的管道限制。
- **3D Stage 节点的编辑按钮不再显示“第 N 版”**（`web/js/project_link_client.js`）：只改显示，版本号和持锁逻辑不变。

- **路径追踪出图时，靠顶点颜色上色的模型变黑或变白**（`web/js/render_quality.js`）：内置动物（例如赤狐）没有贴图，颜色存在顶点上，路径追踪出来是黑的，普通渲染正常，和灯光、工作室照明无关。原因在 `three-gpu-pathtracer` 0.0.28 合并模型的代码：场景里同时有不带顶点颜色的物体时，RGB 顶点颜色没有复制过去（黑），用字节存的 RGBA 顶点颜色按 0–255 原值复制（过曝成白）。现在出图前把顶点颜色统一转成浮点 RGBA，出完还原，场景本身不变。没有顶点颜色的场景画面不变（quickstart 两帧逐字节一致）。
  - 回归：`tests/regress/pathtrace_check.py` 加一项（三种存法的顶点颜色和同色材质对比，旧代码上会失败）。

## [0.9.3] - 2026-12-24 - 建模可接任何工具、GNM 人物和 Blender 后端、一条命令导入 Blender 场景、动物和特效模块、three.js r188 可选

- **three.js r188 正式版换掉开发版 r188dev（0.9.3）**（`download_vendor.py`、`vendor_modules/three-r188.0/MANIFEST.json`、`web/js/vendor_loader.js`、`web/js/app.js`、`web/ops.schema.json`）：r188 于 2026-12-21 发布，npm 包 `three@0.188.0`（校验 integrity 和每个文件的 sha256），仍按项目启用：`set_render_profile {"three":"r188"}` 或 `?three=r188`，默认还是 r187。
  - 写着 `r188dev` 的旧项目不用改，打开和出片都自动用 r188 正式版。
  - 下载改走 npm 的一个压缩包，不再从 GitHub 逐个取 500 多个文件，也能用 `RTVP_NPM_REGISTRY` 指定镜像。
  - r188 官方删掉了一批旧扩展（`Water2`、`Refractor`、`SSRPass`、`GTAOPass`、`SSAOPass`、`TAARenderPass`、`GammaCorrectionShader` 等 27 个文件）；自己写的场景模块如果引用了它们，要换写法或留在 r187。
  - 默认版本先不换：`postprocessing` 6.39.6 只支持 0.188 以下，animaJS 也是；r188 的环境光 / 半球光会多出反射，环境光遮蔽变弱，`ocean/scene.js` 的天空颜色明显不同，旧项目的画面会变。
  - 给 agent 的说明：`SKILL.md`、`CLAUDE.md`、`AGENT_REFERENCE.md` 写了什么时候用 r188、画面哪里会变、哪些扩展没有了。已经开着的 MCP 服务要重启（新开会话）才认得 `r188`，之前可以写 `r188dev`。
  - 回归：`tests/regress/three_version_names_check.mjs`（各种版本写法对应哪个构建）。

- **建模：用什么工具由 AI 决定，RTVP 给候选、收结果、报数字，不限于本机（0.9.3）**（`rt_vp/file_build.py`、`comfyui_build.py`、`model_checks.py`、`program_tools.py`、`rt_vp/code/`、`skills/rt-3d-vp/MODELING.md`）：
  - 统一交接口：`build_model` 加 `file`，任何程序做好的 glTF / OBJ / FBX / STL / PLY / USD / ABC / .blend 都能进素材库，`up`、`front`、`scale`、`height` 说明朝向和单位；以后换新工具不用改插件。
  - ComfyUI：`"backend":"comfyui"` 接受任何 API 格式的流程，本机、别的电脑或在线（`comfy_url`），`set` 按节点改输入，自动取回 3D 结果。传图到别的机器和收费节点先要用户同意（返回 `needs_confirmation`）。
  - 通用规格 `spec`：一份尺寸写一次，kit、sand3d、blender 里是 `spec`，bob 里是 `s_…`；`spec.size` 和做出来的差多少写在 `size_error`。人的尺寸仍由 GNM 提供（`human`）。
  - 说明书换成 `MODELING.md`：每个工具能做什么、不能做什么、要多久；去掉按部位选工具的表。
  - 省 token：`code_file` 传文件，`edits` 只改几行，`use("名字")` 引用留下的代码（自带 `basics`、`cloth`、`people`），`remember` 让布料模拟不重算，`preview:false` 不要图。`rt_library` 加 `save` 和 `code`、`workflow`、`any` 三类候选。
  - 先看数字：返回 `mesh`（尺寸、没封闭、反面、悬空、插进别的零件）；Blender 里的人多查手指、肘、膝有没有弯反；`compare_reference` 加 `object` 和 `bbox` / `mask`，返回位置偏差和轮廓重合度。
  - 修复：带转角零件的模型（例如转过一点的车轮）以前按外框的外框量尺寸，量大了，摆下来会悬空；现在按点来量。
  - 限制：ComfyUI 的官方模板是界面格式，要先导出 API 格式；收费节点没有实际花钱试过。
  - 回归：`tests/regress/modeling_check.py`。

- **做人物：GNM 底模，Blender 后端，各建模工具共用一份人物规格（0.9.3）**（`rt_vp/human_model.py`、`human_sheet.py`、`human_build.py`、`blender_build.py`、`blender_runner.py`）：
  - `build_model` 加 `"backend":"human"`：`code` 是一小段 JSON（人群、性别、身高、胖瘦、种子、指定尺寸、表情），用 Google 的 GNM（Apache-2.0）得到比例正确的身体：64 根骨头、四边形网格、分区皮肤材质、形态键表情，并返回全部关节、脸部标记点、围度和“这类人的正常范围”。数据第一次用时下载 135 MB，版本固定，核对 sha256。
  - `build_model` 加 `"backend":"blender"`：`code` 是 Blender 的 Python 程序，做衣服、头发、雕刻、骨骼动画；程序化材质自动烘焙，头发和曲线转成网格，整个角色导出成一个 GLB。`part("名字")` 取素材库里别的后端做的零件。用 `RTVP_BLENDER`、`rtvp_config.json` 的 `"blender"` 或 PATH 里的 Blender，都没有时用 sand3d 环境里的 bpy。超过 25 秒的构建先返回 “still building”，原样再发一次就接着等，不会重复开工。
  - 所有后端都认 `human`（底模的名字或规格）：kit、sand3d、blender 程序里是 `human`，bob 脚本里是 `h_waist_ring` 这类名字，所以头盔、革带、袖子都按同一个人的尺寸做。
  - `human.hand("left")` 给出手指、拇指侧、手心三个方向，手指按它弯就不会弯向手背；`human.wear(o, soft=30)` 让宽松衣服在腋下过渡得更宽；没有贴图的纯色材质导出成小贴图，舞台里颜色不再偏暗。
  - `rt_doctor` 的“建模”一组多了 Blender 和 GNM 数据两项。
  - 限制：没有动作重定向（内置动作套不到这种人物上，动作在 Blender 程序里做）；GNM 的身体模型是预览版；不能照着照片做成某个真人。
  - 回归：`tests/regress/human_check.py`。

- **导入 Blender 场景更快，结束时马上能知道**（`rt_vp/blend_convert.py`、`mcp_server.py`）：
  - 烘焙同时用显卡和 CPU：主进程从最适合显卡的部件（面数多的）开始，最多 2 个 CPU 帮手进程从另一头（小部件、大贴图）开始，直到会合。帮手数量按剩余内存和 CPU 线程数决定；要烘的不多时不开帮手；没有显卡或显卡出错时改用 CPU。缓存的键没变，旧的烘焙结果照用。
  - 实测（2640 万个三角形、173 个部件、403 张贴图，RTX 4090 + 32 线程）：材质阶段约 340 秒 → 138 秒；576 个烘焙文件和原来一一对应，图片平均差不到 0.01/255。整机内存占用最高约 18 GB。
  - 修复：`rt_import_blend` 的导入进程结束后要等下一次查询才被回收，在这之前用别的办法等待会一直以为它还在运行。
  - 回归：`tests/agent/agent_check.py` 加一项“不查询也能看到结束”。

- **Agent 能导入 Blender 场景，也能读到配乐、环境和渲染设置（0.9.2）**（`mcp_server.py`、`rt_vp/server_core.py`、`rt_vp/agent_view.py`）：
  - 新 MCP 工具 `rt_import_blend`（共 24 个）：调用 `rt_blend.py`；超过一次调用的等待时间就返回 `job_id`，再调一次接着等。它能指定要运行的 Blender 程序，所以不在 Codex 的免确认名单里。各份 Agent 说明都写了什么时候用它。
  - 修复：`set_audio`、`set_environment`、`set_render_profile` 写进场景的内容，`rt_inspect_stage` 读不回来（有配乐也显示 0 条音轨）。场景摘要现在带上这三项。
  - 回归：`tests/agent/agent_check.py` 加这两部分的检查。

- **一条命令导入 Blender 场景 `rt_blend.py`（0.9.2）**（`rt_blend.py`、`rt_vp/blend_convert.py`、`scenes/blend/scene.js`）：`python3 rt_blend.py 场景.blend` 把网格、材质、骨骼和物体动画、相机、镜头、灯光、天空和色彩管理带进 RTVP，生成项目并在工作室里打开。
  - **.blend 一直是源文件，不会被改写**：再导入一次（或用 `--watch`，每次保存自动导入）时，工作室里改过的相机、镜头、灯光、部件位置和设置保留，其余跟 .blend 走；形状和材质没变的物体沿用上次的烘焙贴图。
  - **转换**在后台用 `build_model` 的 sand3d 环境（Blender 4.5 的 Python）做：一个 GLB 加天空 HDR 和色彩 LUT；glTF 表达不了的（逐帧的灯光、可见性、材质数值）写在 GLB 的场景附加数据里，由内置模块 `blend/scene.js` 按舞台帧播放。`--blender` 可以换成装好的 Blender 程序。
  - **室内光**：实时渲染里天空光会穿墙，光线也不反弹。相机在室内的镜头，导入时用 Cycles 在场景里取环境图并校准亮度，代替天空照明；室外的镜头不变。
  - 实测（和 Cycles 的同一帧比，0–255）：有灯或窗的室内测试房间平均差 5–11。一个 4000 万个三角形、910 张贴图的室内场景：首次导入约 9 分钟，之后约 2 分半，内存最高 21 GB，在工作室里几秒打开。
  - 已知限制（每次导入会列出遇到的）：体积雾、合成器、灯光链接、动画贴图不带入，镜头移轴用转动相机近似；只靠发光物体照明的房间偏亮；路径追踪约在 2000 万个三角形、300 张贴图以内。用 `--blender` 指定的 Blender 5.3.1 导入过一个 5.3.1 的场景（384 个物体、1830 万个三角形、11 个镜头）。
  - 回归：`tests/regress/blend_check.py`（17 项，和 Cycles 的画面对照）。

- **用 three 开发版（r188dev）的项目在没下载过它的机器上打不开场景模块（0.9.2）**（`rt_vp/server_core.py`、`download_vendor.py`、`web/js/scene_modules.js`）：Windows 上打开 pendulum 场景全黑，模块一行报 “Failed to fetch dynamically imported module: …/pendulum/scene.js”。原因：r188dev 是按项目启用的可选构建，启动时的检查跳过它，只有手动运行 `download_vendor.py` 才会下载或更新；那台机器上它的文件缺失（或还是旧提交的），模块引用的 `LightProbeGridVoxelBaker.js` 取不到，整个模块就加载失败，而项目的曝光照常生效，所以画面全黑。
  - 现在页面第一次请求某个可选构建的文件时，服务端先核对这个构建（每次运行只核对一次），缺的、和固定校验值不符的文件从固定的 three.js 提交下载并校验后再响应。独立工作室和 ComfyUI 插件都走这条路。整套 525 个文件改成 8 路并行下载，实测 16 秒；有一个文件校验不过就什么都不写。
  - 下载不了时（连不上 raw.githubusercontent.com）：启动工作室的窗口里打印缺哪个构建和补救命令；模块一行的报错前面加一句说明（模块文件或它引用的文件没取到），不再只有浏览器那句英文。
  - 实测：本机删掉 r188dev 的 `LightProbeGridVoxelBaker.js` 后打开 pendulum，改之前报同一句错误，改之后文件自动补回（和原文件一致）、模块正常加载。回归 `tests/regress/vendor_fetch_check.py` 加 3 项（共 23 项）。没有在 Windows 上实测。
  - 补齐之后 Windows 上又报 “The requested module '../tsl/lighting/LightProbeGridNode.js' does not provide an export named 'evaluateGridIrradiance'”：那台机器之前放的是旧提交（f517b2b）的文件，却用新提交的地址（`@4d1bdeb/`）发给浏览器，而这些文件标的是“一年内不变”，所以磁盘上的文件修好了，浏览器还在用缓存里的旧文件（旧版的 `LightProbeGridNode.js` 确实没有这个导出，已对照旧提交核对）。改法：r188dev 的地址换成 `@4d1bdeb.2/`，旧缓存不再被用到；一个构建没能补齐时，它的文件不再让浏览器缓存。回归再加 3 项（共 26 项）。

- **序列帧特效 `add_flipbook`，可调用用户自己装的 TsubuNova 渲染（0.9.2）**（`scenes/flipbook/scene.js`、`rt_vp/tsubunova_render.py`、`rt_vp/tsubunova_flipbook.mjs`、`web/js/worldgen.js`、`rt_vp/asset_library.py`、`rt_vp/data/github_catalog.json`、`tools/build_github_catalog.py`、`rt_vp/doctor.py`、`web/ops.schema.json`）：[TsubuNova](https://github.com/HarukiExplorer/TsubuNova)（MIT）是本地的 3D 特效编辑器，能把特效从任意方向渲染成带透明通道的序列帧。它的程序不随插件分发，也不由插件下载。
  - **内置模块 `flipbook/scene.js`**：一张朝向相机的卡片按舞台时间换格，任意帧、任意顺序出片结果一样；WebGL 和 WebGPU 都行；只进 shader 通道。读 TsubuNova 导出的 `Atlas.json`（格子、每格时长、是否循环），旁边有 `Project.tsubunova.json` 时卡片用效果的真实尺寸和离地高度；也能播任何行列式 PNG（`columns` / `rows` / `fps`）。
  - **操作 `add_flipbook`**：`file` 播现成的序列帧（放在 `input/3d_assets/scenes/flipbook/` 下）；`project`（素材库 id `tsubunova:<id>` 或一个 `.tsubunova.json`）调用户自己装的 TsubuNova 渲染，方向取 `camera` 相对 `pos` 的方向，同一个项目和选项只渲染一次。找 TsubuNova：`RTVP_TSUBUNOVA` 或 `~/TsubuNova`（Node 版要 Node.js 22.15+，Windows 版自带）；没装时操作返回 `skipped` 和下载地址，`rt_doctor` 多一项“特效 / add_flipbook TsubuNova”。
  - **素材库来源 `tsubunova`**：发布包 `TsubuNova-Parts.zip`（9.5 MB，固定 sha256）里的 344 个项目文件（88 个成品、256 个部件），`kind:"module"`，用到才下载。
  - 实测：回归 `tests/regress/flipbook_check.py` 13 项全过（替身安装目录，真跑 Node 和无头 Chrome）；WebGPU 下四格颜色和时间也对；`tsubunova:moon-garden` 从发布包里取出来能读。
  - 用真实的 TsubuNova 5.0.0（Node 版，Node 24）跑过：`tsubunova:moon-garden` 按相机方向渲染（16 帧、128 像素）并放上舞台，上下没颠倒，俯仰方向对，卡片大小合理。**没有验证的**：左右方向（`yaw` 的正负、画面有没有镜像），这个效果左右对称看不出来，要用不对称的效果核对。调用入口（`lib/flipbook.mjs` 的 `flipbookFiles`）不是它公开的命令行，换版本可能要改 `rt_vp/tsubunova_flipbook.mjs`。
  - 已知限制：卡片是一个方向的平面画面，相机绕着它转时不会变；模块自身的旋转不参与角度计算。

- **工作室的“新建”按通常软件的逻辑走（0.9.2）**（`web/js/standalone_host.js`、`web/studio.html`、`rt_vp/project.py`）：
  - 当前项目没有未保存的修改：不提示，直接新建。有未保存的修改：提示“保存 / 不保存 / 取消”；选保存而项目还没存过文件时先问名称，保存失败或取消就留在当前项目。“打开”（列表、浏览、示例）和切换项目文件夹用同一个判断；从列表打开项目以前不检查未保存的修改，现在也检查。
  - 新建出来的是首次启动时的编辑器：以前只是原地重载编辑器页面，上一个项目的渲染器、three 版本和光照模式留在页面地址里，所以打开过 WebGPU 项目再新建，空场景仍跑在 WebGPU / r188dev 上、没有工作室雾，地面还多出一片暗色（阴影接收平面在 WebGPU 下没有灯时被画成半透明的黑）。现在空项目一律回到启动时的编辑器页面；智能体用 `rt_project(action="new")` 新建时也一样。
  - 新建的空项目不再算“未保存”，第一次编辑后才算。
  - 没有改的：阴影接收平面在 WebGPU 下没有灯时发黑这个渲染问题还在（关了灯的 WebGPU 项目里能看到）；智能体新建时不传 `save_first` 仍会直接丢弃未保存的修改。
  - 回归：`tests/regress/new_project_check.py`（14 项）。

- **动物、特效两个新的内置场景模块，第三个建模后端 bob（0.9.2）**（`scenes/wildlife/scene.js`、`scenes/vfx/scene.js`、`rt_vp/bob_build.py`、`rt_vp/asset_library.py`、`rt_vp/data/github_catalog.json`、`tools/build_github_catalog.py`、`web/js/worldgen.js`、`rt_vp/doctor.py`、`web/ops.schema.json`）：三样都不随插件分发，用到才下载（bob 由用户自己装），许可记进 `LICENSES.csv`。
  - **动物 `wildlife/scene.js`**：[animaJS](https://github.com/maxliebscher/animaJS)（MIT，v0.6.0）的 263 个物种，真实尺寸，动作由代码按时间算出来，所以任意帧、任意顺序出片结果都一样。`{"action":"add_scene_module","id":"fox","src":"wildlife/scene.js","params":{"species":"red-fox"},"pos":[2,0,1]}`。参数 `species`、`activity`、`count`、`spread`、`scale`、`time_scale`、`path`（让它沿路线走）、`path_speed`、`perch_height`。模块的位置 / 关键帧移动动物活动的那块地面。WebGL 和 WebGPU 都能用。素材库里每个物种一条（`animajs:<物种>`，`kind:"module"`），第一次用时下载运行库（约 60 个 js）和这个物种所在的模型包。其中 63 个昆虫模型改自 xr843 的 Insect World（MIT），声明文件一起下载；animaJS 自带的 12 个 AI 生成雕塑模型没有收进目录。
  - **特效 `vfx/scene.js`**：播放 [Eteru ThreeJS VFX](https://github.com/SunneV/Eteru-ThreeJS-VFX)（Apache-2.0）的效果。三种输入：`file`（素材库里现成的 8 个效果文档，`eteru:<名字>`）、`doc`（照 `eteru:blocks` 的积木说明自己写的 eteru-vfx/1 文档）、`effect`（在 Eteru 工作室里导出的 Three.js 模块）。参数 `start`（秒）、`speed`、`loop`、`duration`、`hide_after`、`wind`。渲染器（3.9 MB）第一次用时从固定的发布包下载并校验 sha256。只支持 WebGL，WebGPU 项目里会报错说明。引用 Eteru 预设目录的文档（带 `"use"`）渲染器单独播不了，会报错并提示改用导出的模块。只进 shader 通道（和粒子一样是着色器画的半透明效果）。
  - **`build_model` 的 `"backend":"bob"`**：`code` 写 [Bob](https://github.com/Bndrwe/bob)（MIT）的脚本，在服务端用 `bob` 程序跑（`RTVP_BOB`、PATH 或 `~/.local/bin/bob`），最多 120 秒。返回里多一个 `checks`：每个零件是否封闭、几块、体积、包围盒，以及 Bob 的警告，不看图就能先改掉一批错。之后和另外两个后端一样：四视图预览、存进库（`source.pipe`）、摆放、同名保护。没装时报错里写安装办法，`rt_doctor` 的“建模”一组多一行。RTVP 不下载也不安装 bob。
  - 素材库：`kind` 多了 `module`；目录来源可以带 `dest`（下载到 `3d_assets/scenes/` 下，模块按路径引用）和 `archive`（从固定 sha256 的发布包里取文件）。顺带修了两处：input 目录是软链接时，GitHub 目录条目的 `file` 记成了跳出 input 的路径；库目录还不存在时下载会在记许可那一步失败。
  - 实测：WebGL 下狐狸、马、狍子（3 只）、知更鸟、绿头鸭、蜻蜓、蜜蜂、草蛇都能加载并随帧移动，WebGPU 下狐狸、马、知更鸟出图正常；Furnace Breath、Golden Loom 两个效果在页内出图里可见。bob 后端用 bob 1.0.1 跑过：文档里的花瓶例子出模、预览、摆放正常，`checks` 带零件检查和警告（没切到的 cut 会报出来），脚本报错返回行列和原因，朝向和 sand3d 一致（正面 +Z）；存库和同名重做（旧版留在 .prev）也用真的 bob 走过；换后端的同名保护用替身程序测。测试 `tests/regress/modules092_check.py`（10 项，不开浏览器、不联网）。
  - 已知限制：animaJS 要求 three 低于 0.188，切到 r188 时要等它更新；动物没有骨骼动画片段可导出，只能在舞台里播；特效模块在路径追踪和 depth / normal / mask 通道里没有。
- **工具栏的 LUT 不再和“成片预览”绑在一起**（`web/js/app.js`、`web/js/scene_manager.js`、`web/js/scene_io.js`、`web/index.html`）：以前工具栏的 LUT 只在预览开着、且不勾“渲染设置”时生效：默认状态下下拉框是灰的，选一个 LUT 会顺带把预览打开，关掉预览或勾上“渲染设置”后下拉框还显示着选中的 LUT 而画面上没有。现在它是独立叠在 camera 视图上的一层：
  - 预览关着、开着，勾不勾“渲染设置”，都能选，选了就生效；选 LUT 不再改预览开关。
  - 预览开着且勾了“渲染设置”时，工具栏 LUT 选了就在视图里盖住出片 LUT，ⓘ 提示“视图 LUT 不进出片”；选“无”就显示出片 LUT，和以前一样。
  - 出片不变，只认渲染设置（画质对象）里的 LUT。
  - 旧项目：以前存下、当时没有生效的工具栏 LUT（预览关着或勾着“渲染设置”），打开后仍然不生效；当时生效的照旧。
  - 智能体：`set_viewport` 的 `fx.lut` 同样变成独立的一层，设它不会改 `enabled`。WebGL 和 WebGPU、独立版和 ComfyUI 版都一样（改在共用的核心代码里）。
- **“成片预览”关掉时，相机视图不再带场景模块自己的后期**（`web/js/scene_manager.js`、`web/js/webgpu_look.js`、`web/js/app.js`）：带 `post()` 的场景模块项目（moss、pendulum_cathedral、nest_beeches 这类，WebGPU）从 0.9.1 起不管预览开不开都画模块的后期，开关在这些项目上没有任何效果。现在关 = 工作视图：场景套项目的色彩和曝光，不带模块的景深、调色、光束；开（手选或“渲染设置”）= 成片，带模块后期。出片不受影响，一直带。工具栏的 ⓘ “模块自带成片”只在开着时出现。注意：这类项目默认（预览关着）看到的不再是成片的样子，要点开预览。实测带不带模块后期每帧耗时相差不到 1.3 毫秒（1554×608），关掉主要是换一个清楚的工作画面，不是为了提速。
- **moss 在编辑器页面里出单帧是全黑的**（`web/js/three_compat.js`）：用了 three 分簇灯光（`ClusteredLighting`）和渲染包（`BundleGroup`）的 WebGPU 场景，出片尺寸比之前渲染过的都大时（页内出片按 1.5 倍渲染，1080p 基本必中；只出 depth / normal 通道也算），分簇灯光会换一块更大的网格缓冲并销毁旧的，而之前录好的渲染包还绑着旧缓冲，WebGPU 拒绝整遍绘制：这一张和之后每一张都是黑的，相机视图也不再更新，要重新载入项目才恢复。这是 three 的问题（r187、r188dev 都有）。现在每次渲染前先按这次的尺寸调好网格，缓冲换了就让场景里的渲染包重新录制。后台整段渲染不受影响（它第一次渲染就是出片尺寸）。回归检查加在 `tests/regress/webgpu_view_check.py`，同时修了其中一项偶尔误报的检查（比较时间用错了页面的时钟）。
- **成片预览：改了设置看不出变化的几处**（`web/js/scene_io.js`、`web/js/webgpu_look.js`、`web/js/scene_manager.js`、`web/js/standalone_host.js`、`web/js/app.js`、`web/index.html`）：
  - **WebGPU 项目改了渲染设置后，同一帧再出片拿到的是旧图**：出片的帧缓存按画质区分，但 WebGPU 上画质没有算进去，场景没动时改色彩、曝光、LUT、AO 再出同一帧，返回的还是上一次的图。现在画质算进缓存。WebGL 不受影响。
  - **在工作室的渲染设置里改选项，相机视图要动一下鼠标才更新**：编辑器只在有变化时重画（0.9），渲染设置在外层页面，改了没有通知它。现在改完立即重画。
  - **成片预览开着、不勾“渲染设置”（手选 AO / LUT）时，带 `post()` 的场景模块项目显示的不是成片画面**：这个模式把模块自己的后期去掉了，手选的 LUT 套在一个项目不会出的画面上。现在和出片时一样保留模块的后期。只影响 WebGPU。
  - **工具栏多了一个状态提示**（成片预览控件右边的黄色 ⓘ，有话要说时才出现，鼠标停上去看内容）：场景模块自己输出成片时写“模块自带成片”（色彩、曝光、后期由模块决定）；渲染设置里有预览不出来的项（运动模糊、景深、天空光、柔和阴影、路径追踪）时列出来，WebGPU 上写明出片也不渲染；渲染设置里没有任何可预览的效果、预览加载出错（如 LUT 文件、AO 组件）也会提示。
  - **工作室渲染设置里，WebGPU 项目不渲染的选项变灰**：抗锯齿倍数、运动模糊、景深、天空光、柔和阴影、SMAA、路径追踪。以前可以勾，但出片和预览都没有效果，也没有提示。选项的值保留，换到 WebGL 项目时照常生效。
  - 智能体：`set_viewport` 返回的 `fx_status` 在 WebGPU 上多一个 `own`（自己输出成片的场景模块 id，没有时为 null）。

- **Windows 上运行过 `download_vendor.py` 后 `git pull` 报“本地修改将被覆盖”**（`download_vendor.py`）：脚本每次运行都会重写 `vendor_modules/three-*/MANIFEST.json`，用的是文本模式写入，Windows 上写成 CRLF。这些文件在 git 里不做换行转换（要按 sha256 校验），所以 Windows 的 git 认为它们被改了；GitHub 上的 MANIFEST 一更新（比如 r188dev 升到 4d1bdeb），`git pull` 就拒绝合并。现在按 LF 写入，内容不变时不写。Mac 和 Linux 本来就写 LF，不受影响；已发布的文件名也检查过，没有 Windows / Mac 上会冲突的大小写、非法字符或过长路径。**已经遇到这个错误的 Windows 用户**：在插件目录里运行一次 `git restore vendor_modules`（只丢换行差别），再 `git pull`。回归检查 `tests/regress/vendor_fetch_check.py` 新增模拟 Windows 写入（旧代码上会失败）。

- **WebGPU 项目的分屏画面放错了格子**（`web/js/scene_manager.js`、`web/js/webgpu_look.js`）：WebGPU 项目点上下分屏、三分屏、四分屏后，上下两行的画面互相对调（比如“Top view”格里画的是左视图），窗格标题和取景框的位置是对的。从 0.8.7 支持 WebGPU 起就这样，WebGL 不受影响。原因：分屏按 WebGL 的习惯从画布底部算每个窗格的 y，three 的 WebGPU 渲染器是从顶部算的。现在 WebGPU 下按顶部算，成片预览和场景模块 `post()` 的相机窗格也一样。回归检查 `tests/regress/webgpu_view_check.py` 新增四分屏一项（旧代码上会失败）。
- **在同一个工作室页面里换项目后，上一个项目的场景模块还在运行**（`web/js/scene_manager.js`、`web/js/app.js`）：比如先开 pendulum_cathedral 再开 moss_garden，pendulum 的模块没有卸载，它的 `post()` 仍参与相机视图，把 moss 的画面按 pendulum 极暗的曝光（−9.76 EV）出成一片黑；切换成片预览时只在新画面搭好前的一瞬间看到正常的普通视图。只有在编辑器里单独删除模块物体时才会卸载模块，打开别的项目、恢复场景都不会。现在模块和粒子在删除场景物体的公共函数里卸载，所有途径都生效。回归检查 `tests/regress/module_reload_check.py` 新增“打开别的场景 / clear_scene 后模块已卸载”（旧代码上会失败）。
- **WebGPU 分屏时相机窗格把前面的窗格涂黑**（`web/js/webgpu_look.js`、`web/js/scene_manager.js`）：三分屏、四分屏里有相机窗格，且相机窗格走成片预览或场景模块 `post()`（比如 pendulum_cathedral）时，排在它前面的左上窗格（通常是 top 视图）整块变黑；深度 / 法线模式的窗格也会把它前面的所有窗格涂黑。原因：three 的 WebGPU 渲染器在不做色调映射、输出线性时直接画到画布上，`autoClear` 的清屏会清掉整个画布（WebGPU 的清屏不受裁剪框限制）。现在成片画面拷进窗格时不清屏；深度 / 法线窗格先画进自己的目标再拷进窗格。WebGL 不受影响。`webgpu_view_check.py` 的四分屏检查改为直接读画布像素（旧代码上会失败）。
- **发版脚本检查版本号漏改**（`tools/make_release.sh`）：版本号除了 `pyproject.toml` 还手写在 13 个文件里（`scene_io.js` 会写进每个保存的场景），以前漏改一处也照样发布。现在逐个文件核对版本号那一行，有漏的就列出来并停止。

## [0.9.1] - 2026-12-18 - WebGPU 出片和建模修复、kit 和 sand3d 统一规则、导入的网页场景更接近原网页

### 本次新增和修复

- **WebGPU 出片不再重复上一帧**（`web/js/three_compat.js`、`web/js/app.js`）：设了出片画质（颜色、bloom、LUT 等）或场景模块带 `post()` 的 WebGPU 项目，离线出片时部分帧会原样重复上一帧，没有报错，出现哪几帧和渲染速度有关。原因：three 的渲染管线里，场景通道每个浏览器帧只画一次，而离线出片会在同一个浏览器帧里连出几帧。现在每个舞台帧都算新的一帧。实测 12 帧连续出片，以前 3 处重复，现在没有。回归检查 `tests/regress/nodeframe_clock_check.mjs`。
- **`build_model` 的 kit 和 sand3d 两个后端统一规则**（`web/js/materials.js`、`web/js/worldgen.js`、`web/js/codemodel_kit.js`、`web/js/codemodel_worker.js`、`web/js/model_loader.js`、`rt_vp/sand3d_runner.py`、`rt_vp/sand3d_build.py`、`rt_vp/asset_library.py`、`rt_vp/doctor.py`）：
  - **单位都是米**：sand3d 程序以前默认毫米，现在和 kit 一样用米。照抄 sand3d 自己的毫米示例时在第一行加 `s3d.units("mm")`；没写 `units` 而模型大于 100 米时，返回里有提醒。**以前写的毫米程序重跑会大 1000 倍**，要加这一行。
  - **坐标轴**：进舞台都是 Y 朝上、正面朝 +Z（核对过：sand3d 程序里朝 -Y 的部分到舞台上朝 +Z）。sand3d 程序内部仍是它自己的 Z 朝上，因为它的动词都沿 Z 建。
  - **材质一套名字**：舞台预设（`car_paint`、`wood`、`clear_glass` ...）在 sand3d 程序里能用；sand3d 的名字（`oak`、`brass`、`marble`、`moss` ... 共 21 个）在 `kit.mat` 和 `set_material` 里能用（以前 kit 遇到不认识的名字悄悄变成塑料）。同一个名字两个后端看起来一样：舞台加载 sand3d 做的模型时按自己的预设显示，程序里给的颜色、粗糙度等保留；sand3d 运行器给材质加了标记，别的 GLB 不受影响。
  - **一条保存路径**：两个后端都先出四视图预览再存进库，库里都有预览图、尺寸、面数和 `backend`（以前 sand3d 做的没有预览图和尺寸）。
  - **同名保护**：以前同名模型会被另一个后端悄悄覆盖、删掉。现在同一后端重做照常替换，被替换的那版留在 `codemodels/<名字>/.prev/`，结果里有 `replaced`；库里同名模型是另一个后端做的，默认跳过并说明原因，传 `replace:true` 才换（sand3d 在跑程序之前就检查）。
  - **组合**：kit 代码里 `kit.part('code:<名字>')` 能把库里的模型（比如 sand3d 做的齿轮）当零件用，按文件原尺寸，不带贴图。
  - **体检**：`rtvp doctor` / `rt_doctor` 新增“建模”一组，显示 sand3d 装没装和安装命令；没装时的报错也提示改用 kit 或 `place_asset`。
- **WebGPU 项目里的 `build_model` 能用了**（`web/js/worldgen.js`）：kit 和 sand3d 两个后端以前在 WebGPU 项目里都失败（`R.readRenderTargetPixels is not a function`），模型不会放进场景。四视图预览在 WebGPU 下改为渲染到输出目标再异步读像素（行序从上到下），也不再手动清屏（three 里会无限递归）。回归检查 `webgpu_view_check.py` 新增一项（去掉修复时失败）。
- **导入的网页场景更接近原网页（WebGPU）**：
  - **不开“成片预览”时，camera 视图也用场景模块自己的输出**（`web/js/scene_manager.js`、`web/js/app.js`、`web/js/webgpu_look.js`）：模块的 `post()`（原网页的调色、曝光）以前只在出片和成片预览里起作用，普通视图只用项目颜色，用真实亮度单位的场景（单摆大教堂）几乎全白。现在 camera 视图在模块有 `post()` 时走同一条管线；编辑视图（透视、顶视等）不变。`webgpu_view_check.py` 加了一项，用单摆项目跑：以前 19.5 dB，现在 30.9 dB，和开成片预览时一样。
  - **bloom 作用在曝光之后**（`web/js/webgpu_look.js`）：`quality.post.bloom` 以前加在曝光前的线性光上，阈值的单位跟着场景亮度单位变，真实亮度单位的场景整片泛灰（峡谷项目首帧黑位 0.146，去掉 bloom 是 0.114）。现在阈值按曝光后的亮度算，和 three.js 示例、Codevember 原网页一致；峡谷现在和不加 bloom 一样（它没有超过阈值的高光）。曝光为 0 EV 的项目不受影响。
  - **新画质选项 `warmup`（0–64）**（`web/js/scene_io.js`、`web/js/render_quality.js`）：WebGPU 出片时先把同一帧多渲染几次（舞台时间不动，只推进 three 的帧号），TRAA、时域反射这类跨帧累积的效果收敛后再读像素。同一帧单独出和在序列里出，结果逐像素一致。
- **three.js 开发版 r188dev 更新到 4d1bdeb（2026-12-16）**（`download_vendor.py`、`vendor_modules/three-r188dev/MANIFEST.json`）：原来是 f517b2b（12-04）。新版带 `LightProbeGridVoxelBaker` 等新扩展，Codevember 18 这类场景不用再自己复制 three.js 的文件。开发版只能固定在 three.js 的“Updated builds.”提交上：别的提交里扩展代码可能比打包好的 `build/` 新，加载时报“does not provide an export named …”（12-18 的提交就是这样）。新检查 `tests/regress/three_build_exports_check.mjs` 逐个核对扩展引用的名字在 `build/` 里都存在。验收（和默认 r187 比较）：6 个回归场景只有深度通道每帧最多 1 个边缘像素不同；编辑器回归 20 项中 18 项一致，资源缩略图暗约 4%（`blockout_car` 83.6 vs 87.1，`fox` 36.2 vs 37.9）；兼容层 0 个问题。开发版的文件地址带上固定的提交号（`/rt_3d_vp/vendor/@4d1bdeb/three-r188dev/…`，`web/js/vendor_loader.js`、`rt_vp/server_core.py`）：这些文件按一年不变缓存，以前换提交后浏览器会继续用旧文件，和新文件混用就报错。

### 12-16 和 12-17 已随 GitHub 更新发出（当时版本号仍是 0.9.0）

这些改动在 0.9.0 发布之后陆续推到了 GitHub，但没有改版本号，这里归入 0.9.1。

- **高画质出片快很多，画面不变**：同一台机器（Intel 核显 + RTX 4090）、同样设置，`scst1_2_2` 的 361 帧 cinema + SMAA 从 2,636 秒降到 126 秒；`cyber_night` 60 帧 cinema 从 59 秒降到 5.5 秒。同一块显卡上和旧版比较：普通通道逐像素一致，高画质通道最多差 2/255。
  - **默认用独显**（`rt_vp/headless.py`、`rt_vp/standalone.py`）：以前只有路径追踪用独显，其余 WebGL 项目在混合显卡的电脑上跑在核显上。没有独显或驱动不可用时自动换默认显卡，再不行用软件渲染。显存要留给 ComfyUI 时设 `RT_VP_CHROME_GL=gpu`。换了显卡，画面会有肉眼看不出的细微差别。
  - **运动模糊 / 超采样在显卡上累加**（`web/js/render_quality.js`）：每帧只读回一次像素。显卡不支持时仍用原来的 CPU 累加；自动曝光的测光帧也照旧。
  - **图片编码放到 Worker**（新文件 `web/js/frame_encoder.js`、`web/js/scene_io.js`）：不再卡住渲染；不能用 Worker 时在页面里编码。
  - **写深度图、编码视频、ComfyUI 解码图片改成并行**（`rt_vp/standalone.py`、`nodes.py`）。
- **没有显卡也能正常出片和编辑**（`rt_vp/headless.py`、`rt_vp/standalone.py`）：启动后台 Chrome 前先用一个极小的页面探测显卡（不到 1 秒，每个进程每种模式一次）。没有可用显卡时直接用软件渲染，以前每次出片先空等 120 秒，WebGPU 项目直接失败，后台编辑器（`studio --headless`）能连上但编辑全部报错。独显驱动损坏时同样直接换默认显卡。页面初始化失败也会马上报告原因。测试 `tests/regress/gpu_fallback_check.py`。
- **SMAA 和后期不再出黑帧**（`web/js/render_fx.js`、`web/js/post_chain.js`）：在 NVIDIA 显卡上从 WebGL 画布取图偶尔拿到黑帧或旧画面，改成直接读像素。路径追踪默认用独显，也受影响。
- **`rtvp doctor` 显示实际使用的显卡**（`rt_vp/doctor.py`）：WebGL 项目和 WebGPU 项目分开列出。
- **代码清理，净减约 690 行**：删掉没人调用的函数和样式；把重复的相机姿态计算、相机状态字段、曲线点高亮、泼溅数据、视口布局、ComfyUI 节点端口等合并成一处。行为不变：随机相机、界面样式和 ComfyUI 节点状态都和清理前对比过，没有差异。
- **高画质出片后恢复视口的阴影开关**（`web/js/scene_io.js`）：以前这一步出错但没有提示。
- **没有相机的场景也能“打开 ComfyUI”**（`rt_vp/comfy_export.py`、`web/js/standalone_host.js`）：场景里还没有相机时导出直接失败（the scene has no Shot Edit shots），工作室只打开一个空的 ComfyUI，看起来像“没有关联、要手动选”。现在只导出 🏛️3D Stage（带场景和项目关联），提示加相机后再发送会带上 🎬Shots out；完整导出（非 minimal）照旧要求有镜头。
- **发到 ComfyUI 的场景自动关联项目**（`rt_vp/project.py`、`web/js/scene_io.js`）：工作室编辑器把场景发回服务器时，带的是它载入时的场景，没有项目关联（或旧格式、没有 `dir`）；保存后只要再编辑一下，项目里的场景就丢了关联，发到 ComfyUI 后 🏛️3D Stage 节点要手动选项目。现在工作室收到编辑器的场景时按项目本身重新写入关联；浏览器编辑器重新序列化时也保留 `dir`；判断“文件在项目文件夹里”时忽略 Windows 上的大小写和斜杠差异。测试 `tests/regress/project_link_keep_check.py`。
- **Windows：Git 换行转换不再让前端库校验失败**（`download_vendor.py`、`.gitattributes`）：Git for Windows 默认把文本文件检出成 CRLF，`vendor_modules` 里的文件因此和固定的校验值对不上；能从 npm 重新下载的会被悄悄重下，从源码构建的 radix 则一直报缺失。现在检查时发现只差 CRLF 的文件就按 LF 写回（仍按校验值核对），`.gitattributes` 让新 clone 不再转换这些文件。下载镜像的提示只在确实下载失败时出现，不再写“国内网络”。
- **独立工作室启动时补齐前端依赖**（`download_vendor.py`、`rt_vp/standalone.py`、`web/js/standalone_host.js`）：git clone 里没有的前端库（three.js 的大部分 addons、postprocessing、N8AO、three.quarks、Spark）以前只在 ComfyUI 加载插件时下载，只用独立工作室时一直缺，成片预览、AO、LUT、粒子和高斯泼溅都不工作。现在工作室启动时在后台检查并下载，窗口里显示下载结果，失败时页面上提示。新环境变量 `RTVP_NPM_REGISTRY` 可换 npm 镜像（如 `https://registry.npmmirror.com`），文件仍按固定的校验值核对。下载失败不再在启动线程里抛异常；按项目启用的 r188dev 不再在每次启动时检查。README 三种语言写明第一次启动要联网。测试 `tests/regress/vendor_fetch_check.py`。
- **ComfyUI 也读工作室的数据目录**（`rt_vp/project_dir.py`、`rt_vp/server_core.py`、`rt_vp/standalone.py`）：插件放在 ComfyUI 外面时，工作室和 ComfyUI 可能用不同的数据目录（`rtvp setup` 之前的 `~/rtvp_data`，或 setup 时工作室还开着），传到 ComfyUI 的场景里引用的模型、场景模块都会 404，看起来是空的。工作室启动时把自己的数据目录记进 `~/.config/rtvp/studio.json`，ComfyUI 找素材、场景模块和关联的项目文件时多看这个目录的 `input/` 和 `user/rtvp_projects/`。用 `--data-dir` / `RT_VP_DATA_DIR` 启动的工作室不记录。测试 `tests/regress/studio_data_root_check.py`。
- **Windows：子进程输出按 UTF-8 读**（`tools/setup_agent_hosts.py`、`mcp_server.py`、`rt_vp/doctor.py`、`rt_vp/batch.py` 等）：中文 Windows 上 `setup_agent_hosts.py --check` 不再因 GBK 解码崩溃；rt_doctor、ffmpeg（路径含中文）、sand3d 同样修复；Python 子进程和 Codex / Claude Code 钩子命令加 `-X utf8`，钩子里的中文不再乱码。
- **工作室“启动 ComfyUI”**（`rt_vp/platform_util.py`、`rt_vp/comfy_launcher.py`、`rt_vp/comfy_setup.py`）：认 conda 风格的 `.venv\python.exe` / `venv\python.exe`（和 `rtvp setup` 共用同一个查找），启动时加 `-s`；认便携版的 `run_amd_gpu.bat`；找不到 ComfyUI 的 Python 时，只用装有 torch 的 Python，否则提示设置 `RTVP_COMFY_LAUNCH`，不再用工作室自己的 Python 硬启动（会因为没有 torch 立刻退出）；启动的 ComfyUI 输出按 UTF-8 写进日志（中文 Windows 上插件打印 emoji 会出错）；Windows 上 `RTVP_COMFY_LAUNCH` 里带引号的路径（含空格）能用了；Windows 上停止 ComfyUI 直接强制结束，不再多等 15 秒。测试 `tests/regress/comfy_launch_check.py`。

## [0.9.0] - 2026-12-15 - 首个公开版本：AGPL-3.0 + 商业授权、项目文件夹、视口所见即所得、自己的 LUT、postprocessing 6.39.6

- **许可（0.9.0）**：改为 AGPL-3.0-only + 商业授权（`LICENSE`、`NOTICE`、`ADDITIONAL_TERMS.md`、`COMMERCIAL.md`、`TRADEMARKS.md`、`COMPLIANCE.md`）；补齐 `THIRD_PARTY_NOTICES.md`、`MODEL_LICENSES.md`；编辑器顶栏加“关于”窗口（版权、许可、源码地址）。去掉 rtvp-unrender 技能和 `rt_get_modeling_guide` 工具；文档里的本机路径换成通用写法。
- **界面语言和菜单（0.9.0）**（`web/js/i18n.js`、`web/i18n/en.json`、`web/i18n/ja.json`、`web/studio.html`、`tools/i18n_extract.py`）：工作室顶栏去掉左边的品牌字，“打开监视器”右边加菜单按钮（☰）：**语言**（English / 中文 / 日本語，默认 English）和**关于**（原来编辑器里的“关于”移到这里；ComfyUI 里的编辑器仍用自己的 ⓘ）。切换语言即时生效：工作室、编辑器和同一地址打开的 RT 监视器的文字、提示、按钮说明和弹窗一起切换，选择记在浏览器里（`localStorage` 的 `rtvp_lang`）。界面原文是中文，按原文查 `web/i18n/<语言>.json`，整句 → 带参数的句式 → 句中词条。ComfyUI 里的编辑器和 RT 监视器：从独立工作室“打开 ComfyUI”时沿用工作室的语言（地址带 `rtvp_lang`）；之后只在 ComfyUI 自己的语言设置（`Comfy.Locale`：中文 / 日本語，其他语言用 English）改变时跟着切换；节点上画在画布里的控件文字不翻译。新加界面文字后运行 `python3 tools/i18n_extract.py` 查缺哪些翻译，`node tests/regress/i18n_check.mjs` 检查翻译逻辑。
- **插件放在哪里都行（0.9.0）**（`rt_vp/comfy_setup.py`、`rtvp.py`、`tools/setup_agent_hosts.py`）：插件文件夹可以在任何盘、任何目录。`python rtvp.py setup <ComfyUI 文件夹>`（便携版也行；不写文件夹时用运行它的 Python 所属的 ComfyUI）把 ComfyUI 和它的 Python 记进 `rtvp_config.json`，把插件链接进 `custom_nodes/RT_3D_VP_Studio`（Windows 用目录联接，不需要管理员；已有真实文件夹时不动），并写启动器 `rtvp.cmd` / `rtvp.sh`（不带参数打开工作室）。缺依赖的 Python 运行 `rtvp.py` 时自动改用记下的 Python；独立工作室、`rtvp comfy` 和 Agent 安装脚本都认这个配置。修复：打开项目文件夹后“启动 / 停止 ComfyUI”找不到 ComfyUI；插件和 ComfyUI 或项目文件夹不在同一个盘时，Windows 上的文件路径检查会出错（`os.path.commonpath` 跨盘抛异常）；Agent 安装脚本在 Windows 上建技能链接需要管理员（改用目录联接），也认便携版的 `python_embeded`。测试 `tests/regress/comfy_setup_check.py`。
- **项目文件夹（0.9.0）**（`rt_vp/project_dir.py`、`rt_vp/standalone.py`、`web/studio.html`、`web/js/standalone_host.js`）：
  - 工作室顶栏“新建”左边加 **project**：在文件夹列表或系统文件夹选择器（“浏览…”）里新建 / 选择项目文件夹。项目文件夹里有 `input/`（参考素材）、`output/`（出片和监视器文件）、`previews/`（3D Stage 预览）和 `rtvp_project.json`；`input/3d_assets` 链接到插件根目录共享的 `3d_assets/`（模型、素材库下载、LUT，所有项目共用，不进 git；Windows 用目录联接，不需要管理员权限）。
  - 项目文件夹就是数据目录；下次启动自动回到上次的项目文件夹（`~/.config/rtvp/studio.json`），`--data-dir` / `RT_VP_DATA_DIR` 仍然优先。
  - “新建 / 打开 / 保存”操作场景文件：“打开”列出项目文件夹根目录的 `.rtvp.json`；“浏览…”用系统文件选择器打开任意位置的场景文件，保存写回原文件（文件在项目文件夹里时切到那个项目）。路径只来自服务器端的系统选择器。
  - project / 打开 / 渲染面板按 Esc 关闭。
- **ComfyUI 节点跟随项目文件夹（0.9.0）**（`rt_vp/project_link.py`、`rt_vp/server_core.py`、`rt_vp/stage.py`、`web/js/project_link_client.js`）：🏛️3D Stage 的 project 列表和新建用工作室当前的项目文件夹；关联标记 `meta.rtvp_project` 多了 `dir`（只接受 rtvp 项目文件夹或原来的 `user/rtvp_projects`，旧关联没有 `dir` 时仍到原来的文件夹找）；“在独立工作室打开”带上文件夹；ComfyUI 也在当前项目的 `input/` 和共享 `3d_assets/` 里找素材。
- **修复：ComfyUI 里相机分辨率**（`web/js/scene_io.js`）：载入场景时只记下了分辨率数值、没有更新画面比例，ComfyUI 没连 time date 时相机停在 16:9；现在按场景的分辨率设置相机。

- **选中描边、按图层全选、独立版渲染进度（0.8.9）**（`web/js/scene_manager.js`、`web/js/track_manager.js`、`web/js/standalone_host.js`、`rt_vp/standalone.py`、`rt_vp/headless.py`）：
  - 选中的物体（含多选）在视口里显示橙色描边（模板缓冲轮廓，WebGL / WebGPU 都可用，被遮挡部分也显示轮廓）；隐藏辅助线时不画。
  - 双击场景层轨道条的非名字区域，选中这个图层的所有物体（双击名字仍是改名）。
  - 独立版去掉顶栏“生成”按钮和生成面板（及 `tests/regress/gen_panel_check.py`）；MCP `rt_generate` 和后端生成接口保留。
  - “开始渲染”后提示“正在渲染第 N 帧（起–止）”（无头页面心跳每秒上报当前帧，`render_job` 返回 `frame`）。
  - 顶栏“渲染镜头”右边加“打开监视器”：在同一个浏览器的新标签页打开 RT 监视器；Claude 内置浏览器不能由页面开新标签页（会把工作室页面换掉），在那里改为盖在工作室上的一层，“返回工作室”关闭。
  - “开始渲染”后按钮变成“停止渲染”，再点终止渲染任务（新接口 `POST /rt_3d_vp/standalone/render_cancel`：关掉无头页面，任务状态为 `cancelled`；全部镜头时后面的镜头也不再渲染）；停止或失败的渲染不留空的版本文件夹。
  - 修复：渲染镜头面板关上再打开（或点面板里的体检摘要）时，镜头下拉框回到第一个镜头，结果渲染了默认镜头；现在保留之前选的镜头。

- **RT 监视器：出片结果自动推送，去掉回复卡片（0.8.9）**（`rt_vp/review.py`、`rt_vp/standalone.py`、`nodes.py`、`web/monitor.html`、`rt_ctl.py`、`mcp_server.py`）：
  - 独立版“渲染镜头” / `rt_render_shot`（shader 视频，单帧时每张 PNG）和 ComfyUI 🎬Shots out（每个镜头组第一个通道，多帧 MP4、单帧 PNG，写进 `rt_review/<工作流>/takes/`）完成后都推送到当前工作流的监视器；“渲染镜头”面板去掉了“打开这个镜头的对比页”。
  - 去掉监视器里的 Agent 回复卡片、确认 / 撤销按钮、`rt_monitor_reply` 工具、`rt_ctl.py reply` 和 `/rt_3d_vp/review/agent_reply`（换成只读的 `/rt_3d_vp/review/agents`）。用户在监视器里发送后，所选 Agent 被唤醒时收到以“看反馈”开头的提示，回复写在它自己的对话里。
  - 不认识的 MCP 客户端名（如 Claude 桌面版的 `local-agent-mode-rt-3d-vp`）算 Claude，监视器里不再多出一个 Agent。
  - 修复 Claude 没被唤醒：唤醒钩子以前只写在文档里、没人安装。`tools/setup_agent_hosts.py --claude`（`--all` 也包含）把 `Stop`（`rt_ctl.py wake`，async + asyncRewake）和 `UserPromptSubmit`（`rt_ctl.py hook`）装进 `~/.claude/settings.json`；提示词钩子也只在用过 rt-3d-vp 工具的会话里说话。

- **RT 监视器：发送即唤醒 Agent，输入框自动换行（0.8.9）**（`rt_ctl.py` wake、`web/monitor.html`）：
  - 以前 Agent 要自己在后台挂 `rt_ctl.py watch`，它在每条消息后、超时、监视器没开或关闭时都会退出，还固定在一个工作流上；Agent 忘了重挂，用户发的消息就一直没人看，直到用户在对话框里说话。现在 Claude Code 用 `Stop` 钩子（`async` + `asyncRewake`）运行 `rt_ctl.py wake`：每轮结束自动在后台等，跟着当前工作流，用户一点发送就以退出码 2 带着消息内容唤醒会话，并告诉它先回“处理中”、读反馈、再回结果卡。只挂在用过 rt-3d-vp 工具的会话上；同一 Agent 只保留最新的一个等待者；每条消息只唤醒一次；第一次运行跳过积压的未读。配置见 `docs/AGENT_HOSTS.md`，测试 `tests/regress/monitor_wake_check.py`（私有服务器，不碰真实监视器）。Codex / Antigravity 不变。
  - 监视器画面可以像视口一样导航：右键拖动缩放、中键拖动平移、滚轮缩放，双击或按 R 复位 100%（工具栏显示当前缩放比例）；切换条目时复位。
  - 监视器底部输入框改成会自动换行、随内容变高（最多约 8 行后滚动）的文本框：Enter 发送，Shift+Enter 换行；发送后恢复一行高。

- **修复：相机视图导航、多相机窗口、撤销（0.8.9）**（`web/js/scene_manager.js`、`web/js/app.js`、`web/js/scene_io.js`）：
  - 相机视图的右键推拉 / 左键转动 / 中键平移围绕每台相机自己的中心点，和 Orbit 的目标点一样在两次拖动之间保留；相机被别的操作移动后重新找：画面中心射线打到的表面，打不到用对焦距离。以前每次按下都把中心点放回正前方对焦距离（默认 3.8m），一次拖动最多推 3.8m。F 聚焦的物体成为该相机的中心点。
  - 多窗口各有自己的相机：选相机（大纲、视口、窗口下拉框、设为活动）只改正在操作的相机窗口，以前会把所有相机窗口改成同一台；分屏里未绑定的相机窗口第一次显示时取活动相机并保留。
  - 撤销历史只存场景：视角（Orbit、正交视图）、分屏布局、各窗口视图和相机、播放头、显示模式不进历史，撤销 / 重做不改它们，选中对象也保持。以前撤销会把视角跳回快照时的位置，看起来像撤掉了之前的视角拖动。
  - agent：`set_viewport` 的 `pane_views` 支持 `camera:<相机 id 或名字>` 给窗口指定相机，`camera` 现在真的是相机视图（以前文档有但没实现，显示成 Orbit）；结果返回各窗口实际显示的 `pane_views`。`undo` / `redo` 不再还原视口布局。

- **高斯泼溅换成 Spark / Radix（0.8.9）**（`web/js/splat_backends.js`，`scene_manager.js` 里的泼溅部分）：自己写的 GLSL 泼溅着色器删掉了。WebGL2 页面用 Spark 2.4.0（`vendor_modules/spark-2.4.0`，MIT，npm 原包）；WebGPU 页面用 Radix（`vendor_modules/radix-86e8b40`，MIT，按固定提交用 `tools/build_radix_vendor.sh` 构建。npm 上的 0.0.1 会给 `renderer.compute()` 多传派发大小，three r187 直接报错，所以不能用）。以前 WebGPU 工程里泼溅完全不显示（WebGPURenderer 画不了 GLSL ShaderMaterial），现在两种渲染器都能显示，也支持 SH 1–3 阶。
  - 编辑器参数（大小、不透明度、各向异性、锐度、alpha 阈值、裁剪半径、亮度、饱和度、自动居中）在 CPU 上烘进泼溅数据；flipY 和原点放在物体变换里，SH 方向因此保持正确。
  - 数据通道（depth / color / mask / normal）用每个物体的 GPU modifier 实现：每个泼溅只画 alpha ≥ 0.35 的不透明核心，填平面色或编码后的视深（公式和网格的深度通道相同）。切换通道不重新上传数据。color 通道的像素和 `color_map` 完全一致。
  - 截帧前调用 `prepareGaussianSplats(camera)`，等泼溅建好、为这台相机排好序再画（Spark 的排序在 worker 里，`update()` 碰上正在进行的排序会直接返回，所以要等它结束）。两个后端的 5 个通道连续渲染两次，逐像素一致。
  - 已知差异：WebGPU 管线在线性帧缓冲里做 alpha 混合，泼溅软边和重叠处比 WebGL（按 sRGB 混合，和 3DGS 训练时一致）略亮。单一颜色的泼溅两边输出完全相同。
  - 检查面板去掉了“深度排序 / 写入深度”两个开关，两个库都会排序。
- **Camera Solver 输出标准 3DGS PLY（0.8.9）**（`rt_vp/solver_vggt.py`）：以前只写 x/y/z + RGB，别的泼溅工具（Spark、SuperSplat 等）读这种点云时，大小和不透明度只能各自猜。现在写标准字段：f_dc（0 阶 SH）、opacity（logit 0.85）、scale_0..2（log，取每个点在自身深度下的像素尺寸 × 0.6，抽稀后按比例放大）、rot（单位四元数），继续带 `comment rt_vp_world_aligned`。旧的 RGB 点云照样能读。用旧点云按 0.06 m 转写成新格式，两个后端渲染结果逐像素一致。

- **高度雾（0.8.8）**（`web/js/three_compat.js` 第 6 项、`web/js/environment.js`）：`set_environment` 的 `fog` 加 `height: {base, top, top_amount}`：世界高度 base（地平线）及以下雾量不变，往上线性减到 top 处的 top_amount 倍（默认 0.1），远山山顶透出来、谷底和地平线仍有雾。top 默认 `"auto"`＝场景里受雾影响的可见几何体的最高点，每帧重新量（模型载入、移动都跟着变）；给数值时低于 base 按 base 算。雾量按每个表面点自己的高度缩放，不沿视线累积：从高处往下拍，低处地面仍是满雾。环境预设（白天 / 黄昏 / 阴天 / 夜晚）的雾都带上高度渐变 `{base: 0, top: "auto", top_amount: 0.2}`（地平线满雾、最高处五分之一），4 个样例工程同步更新。实现是改 three 的雾着色器片段，所有内置材质共用一个 `rtFogHeight` 参数；不设 height 时着色器结果不变。只支持 WebGL，WebGPU 工程忽略这一项。测试 `tests/regress/height_fog_check.py`。
- **修复：改完马上保存，存进去的是旧场景（0.8.8）**（`rt_vp/standalone.py`、`web/js/standalone_host.js`）：编辑器大约 1 秒后才把改动报给服务端，代理改完立刻 `rt_project save`（`POST /rt_3d_vp/standalone/project/save` 不带 scene）写进文件的是服务端手里的旧场景，之后编辑器同步时还可能把这份旧文件重新载入、冲掉改动。现在保存前先向编辑器要它当前的场景（`RT_STANDALONE_FLUSH` 带 id，页面直接取编辑器的场景回传），最多等 5 秒；返回里 `flushed` 表示拿到了没有。测试 `tests/regress/save_flush_check.py`（不加修复时 2 项失败）。
- **修复：导入的模型丢失自己的材质（0.8.8）**（`web/js/model_loader.js`、`web/js/worldgen.js`）：载入模型时还在跑早期“白模”时期的一段处理：亮度低于 0.12 的材质改成 #f8fafc，粗糙度 / 金属度强制 0.35 / 0.1，所有面改双面，偏暗的顶点色删掉，平的网格不投影。后来只给素材库、three.js 导入和 scatter 加了 `rtKeepAuthored` 豁免，其他位置的模型（例如 `input/3d_assets/` 下自己放的 GLB）深色屋顶渲成白色。现在这段处理和 `rtKeepAuthored` 标记一起删掉：所有模型保持文件里的材质，只给没有法线的网格补法线；投影标记只有 three.js JSON 自带，其他格式的网格都投影并接受投影。测试 `tests/regress/model_materials_check.py`（用旧代码 3 项失败）。
- **修复：重载场景模块时子文件不更新（0.8.8）**（`web/js/scene_modules.js`、`rt_vp/server_core.py`）：`update_scene_module reload` 只给 scene.js 加了 `?r=时间`，它相对导入的文件（如 `./src/ball.js`）不带这个参数，浏览器继续用旧的，改了子文件要重开页面才生效。现在这个标记放进路径（`/rt_3d_vp/scenes/@<n>/…`），相对导入会继承它，服务端去掉这一段再找文件。测试 `tests/regress/module_reload_check.py`（不加修复时失败），`assets088_check.py` 加了路由一项。
- **修复：同名文件的模型互相“偷”网格（0.8.8）**（`web/js/model_loader.js`）：模型内部零件 / 灯光的 id 用的是文件名（`node_<文件名>_<序号>_<名字>`），素材库里的模型都叫 model.glb，几块石头的零件共用一个 id；删除或重放其中一块时，删掉的是另一块的网格——记录还在，画面里那块石头没了。现在零件 id 用物体自己的 id（相机原来就是这样）；没有指定 id 的普通导入 id 不变。测试 `tests/regress/model_ids_check.py`（去掉修复时 3 项全失败）。
- **GitHub 资源目录（0.8.8）**（`rt_vp/data/github_catalog.json`，由 `tools/build_github_catalog.py` 按固定提交生成；`rt_vp/asset_library.py`）：three.js（示例模型、LUT、620 个示例页）、sand3d（Apache-2.0 示例模型、程序、指南）、glsl-studies（547 个着色器）共 1380 条，只登记、用到才从 raw.githubusercontent.com 下载，.gltf 打包成一个 GLB，许可写进 LICENSES.csv。`kind` 加 `lut` / `program` / `shader` / `example`。非商用、Mixamo、许可没写的 41 条标 `restricted`：搜索时排在最后，`resolve()` 不会自动选，只有给 id 才下载。
- **build_model 第二个后端 sand3d（0.8.8）**（`rt_vp/sand3d_build.py`、`rt_vp/sand3d_runner.py`、`POST /rt_3d_vp/library/build_sand3d`、`web/js/worldgen.js`）：`"backend":"sand3d"` 时 `code` 是 sand3d 的 Python 程序，在它自己的 Python（3.11 / 3.13，默认 `~/.local/share/rtvp/sand3d-venv`，或 `RTVP_SAND3D_PYTHON`）里隔离运行、限时 180 s，导出米制 GLB；存进 `library/codemodels/<名字>/` （model.glb + source.py），按真实尺寸放置；程序出错时返回它的 Python 报错。
- **内置场景模块（0.8.8）**（`scenes/ocean`、`scenes/lensflare`、`scenes/clouds`，`/rt_3d_vp/scenes/` 先找 `input/3d_assets/scenes/` 再找插件自带的）：海面 + 天空（Water / Sky，WebGPU 用 WaterMesh / SkyMesh，法线贴图程序生成，legacy 画质下自带色调压缩）、镜头光晕（贴图自己画，不用示例里的 CC BY-NC-SA 图；WebGL 用加法混合的精灵，three 的 Lensflare.js 在 RTVP 的浮点渲染目标上拷贝帧缓冲失败，会出黑块）、体积云（改自 webgl_volume_cloud，仅 WebGL）。
- **导入的环境 = 自定义环境（0.8.8）**（`web/js/app.js` setEnvironment / set_environment、`web/js/scene_io.js`、`rt_vp/threejs_import.py`）：最近一次不是预设的环境存为场景的 `environment_custom`，切预设不丢，下拉框的“自定义”和 `set_environment {preset:"custom"}` 切回。three.js 导入现在带上等距柱状的背景 / 环境贴图：图片原样写出，浮点数据（HDRLoader 的 HDR）写成 Radiance .hdr，强度取 backgroundIntensity / environmentIntensity；立方体贴图、背景模糊和旋转只给警告。测试 `tests/regress/env_custom_check.py`。
- **glTF 解码器（0.8.8）**（`web/js/vendor_loader.js`）：`THREE.GLTFLoader` 默认带 Draco、Meshopt 和 KTX2（three r187 自带的解码库），压缩过的 glTF 直接能读。测试 `tests/regress/assets088_check.py`。
- **修复：ComfyUI 里 3D Stage 节点“在这里编辑 / 接管”无效**（`rt_vp/server_core.py`）：上一版的安全修复把模块函数
  `path_under` 插进了 `class Host` 中间，后面的 `projects_dir`、`plugin_version` 和几条提示变成了它里面的死代码。独立版的
  StandaloneHost 自己有 `projects_dir`，没受影响；ComfyUI 的 `/rt_3d_vp/project/link/*` 全部报 AttributeError，节点读不到锁、
  接管失败，前端还把错误吞了。现在 `path_under` 在类外；节点接管失败会提示原因（`web/js/project_link_client.js`）。
  `server_guard_check.py` 加了两个宿主的方法检查；`tests/comfy/s1_link_check.py` 20/20。
- **舞台音轨和 3D Stage 的 audio_out**（`web/js/app.js` set_audio、`web/js/scene_io.js`、`rt_vp/stage.py` stage_audio、
  `nodes.py` RT3DStageNode、`rt_vp/threejs_import.py`）：场景多了 `audio_tracks`（文件 + 起始舞台帧），
  核心编辑器存取，两个宿主共用。
  🏛️3D Stage 加第三个输出 `audio_out`（AUDIO，48 kHz 立体声，按舞台帧范围混音，单声道不降电平），
  旧工作流里的节点载入时自动补上这个口。场景模块可导出 `audio: {record, render}`，`bake_module_audio` 逐帧记录后离线渲染成
  `input/3d_assets/<模块 id>_audio.wav` 放上音轨（golden_line 接了原仓库的声音引擎，照它 capture/film.js 的做法）。编辑器实时播放
  且勾选 Audio 时跟着时间轴播放音轨（`web/js/audio_tracks.js`：播放 / 暂停 / 拖动 / 循环时对齐）。测试 `tests/regress/audio_check.py`。
- **WebGPU 出片的 LUT 和 AO**（`web/js/webgpu_look.js`、`web/js/film_luts.js` lutTexture）：LUT 用 three 的 Lut3DNode 套
  `film_luts.js` 的同一张表（半浮点 3D 纹理），规则和 WebGL 一致：log 类（胶片 / 印片）吃曝光后的场景线性光转 Cineon Log、替代色调
  映射，display 类在色调映射 + sRGB 之后，.cube 的 DOMAIN 生效；模块自己出最终画面时 LUT 接在它后面。AO 用 three 的 GTAO（只用深度），
  N8AO 的参数照搬（强度 2.5 = GTAO 1），在模块后期链之前。两项不再列进 `webgpu_skipped`。3D 纹理构建挪到 `film_luts.js`，
  WebGL 视口预览（RGBA8）和 WebGPU 出片（半浮点）共用。
- **WebGPU 视口的成片预览**（`web/js/webgpu_look.js` GpuViewportFx，`web/js/app.js` setViewportFx）：WebGPU 工程（例如峡谷）的
  camera 视图也能开“成片预览”了，以前直接提示“尚未支持”。它就是出片用的 GpuLook（色调映射、曝光、泛光、AO、LUT、模块自带后期），
  按窗格大小渲染到离屏目标再贴进窗格，所以预览和出片是同一段代码；勾“渲染设置”时跟随出片画质，不勾时是编辑器色彩加手动 AO / LUT。
  管线异步搭建，搭好之前窗格显示普通视图。新测试 `tests/regress/webgpu_view_check.py`：camera 视图和同机位离线出片 PSNR 实测
  54–55 dB（标准场景）/ 45–46 dB（峡谷）。
- **安全：素材接口只发数据目录里的文件**（`rt_vp/server_core.py` asset_roots / path_under，两个宿主共用）：
  `/rt_3d_vp/serve_3d`、`serve_audio` 以前接受绝对路径和 `../`，能读走机器上任何文件（例如 `~/.config/rtvp/keys.env`）；
  ComfyUI 开 `--listen` 时局域网里谁都能读。现在只发 input / output / temp / models、插件自带素材和场景自己的文件夹里的文件。
- **安全：独立版拒绝别的网页发来的请求**（`rt_vp/standalone.py` _same_origin 中间件）：核心路由不管 Content-Type 都按 JSON 读，
  浏览器里任何网页都能用 text/plain 或表单 POST 遥控 8199（改场景、覆盖素材）。现在 Origin 和 Host 不一致的请求、绑在本机时
  Host 不是本机的请求（DNS 重绑定）一律 403，同 ComfyUI 的 origin_only_middleware；rt_ctl / MCP 不带 Origin，不受影响。
  测试 `tests/regress/server_guard_check.py`。
- **审计修复**：单帧帧号按舞台实际渲染的范围检查（跳过停用镜头、截到工程总帧数），回来的张数对不上就报错而不是错位命名；
  限定名相机（`rig.cam1`）可以用短名带单帧；`1.5` 这种帧号报错而不是当成 1；WebGPU 成片预览搭建失败后不再每帧重试，错误留在
  `fx_status`；编辑器超时后才到的回复、标签页中途关掉留下的分段上传不再永远占内存。
- **编辑器“跟随出片”改名“渲染设置”**（`web/index.html`，成片预览一组的勾选项；行为不变）。
- **单帧出片**（`rt_vp/render_request.py` resolve_frames、`web/js/scene_io.js`、独立版“渲染镜头”面板）：渲染请求的镜头组可带
  `frames`，核心只渲染这些时间轴帧（深度量程、序列、相机探测都只取这几帧）；`'0,50,100'`（中文逗号也行）或 `first,mid,last`
  （首 / 中 / 尾），越界或看不懂报错，不能和全部镜头一起用。输出 PNG 按帧号命名，不出 MP4，版本目录带 `_frames`。入口：面板“整段 / 单帧”、
  `rtvp.py render --frames`、`rt_ctl.py render --frames`、MCP `rt_render_shot` 的 `frames`。测试 `tests/regress/frames_check.py`。
- **Agent 规则：先单帧再序列**（`skills/rt-3d-vp/SKILL.md`、`CLAUDE.md`、`AGENTS.md`、`AGENT_REFERENCE.md`、`rt_render_shot` 说明）：
  测试 / 预览先出首帧、中间帧、尾帧给用户看，没问题再问要不要出完整序列或视频。
- **审查修复**：WebGPU 出片的后期管线按模块实例缓存（`web/js/webgpu_look.js`）——模块用同样参数重新载入（宿主重发场景）后
  不再沿用旧模块的节点和 frame 回调（旧模块不再 update，光柱时间等会冻住）；浏览器不给 sessionStorage 时不再为渲染配置重启页面
  （没有次数记录可能无限重载）；新增 `tests/regress/merge_quality_check.mjs`（项目画质合并规则）。
- **旧代码页面提示刷新**（`web/js/app.js` checkCoreFresh、`rt_vp/doctor.py` web_build）：ComfyUI 重启或插件改动后，前端只重连
  不刷新，3D Stage 会一直用旧核心预览和出片（headless 出片却是新代码，两边结果不一样）。核心在载入时记下服务端 `web/` 文件指纹
  （`GET /rt_3d_vp/doctor?brief=1` 的 `web_build`，两端共用），窗口获得焦点、收到场景、开始出片时再比一次（最多 10 秒一次）；
  不一致就在编辑器顶部显示提示条，“刷新编辑器”先把场景交回宿主再重载本页。
- **项目画质合并收进核心**（`web/js/render_quality.js` mergeQuality）：项目 `render_profile.quality` 垫在请求 / 分组画质下面、逐键合并，
  现在由页面自己做，页内出片（ComfyUI 浏览器标签、独立版编辑器）、headless 出片和视口成片预览用同一个函数；`rt_vp/headless.py`
  的 merge_quality 删除（只保留把 render_profile 的页面级设置写进 URL）。以前 ComfyUI 页内出片不合并项目画质 → cinema 0 EV 发白。
  新规则：请求的 `color.exposure` 为 auto / 缺省时保留项目的数值曝光（物理单位场景的标定，如峡谷 -8.9 EV；WebGL 的 auto 只到 ±2 EV，
  WebGPU 没有测光）→ film / pathtrace 预设不再把这类场景冲白。WebGPU 项目的 pathtrace 仍按光栅出图并列入 `webgpu_skipped`。
- **成片预览跟随出片**（`web/js/render_fx.js` ViewportFx、`web/js/app.js` finalQuality）：`viewport_fx.follow`（默认开）时 camera 视图按出片画质显示——
  项目 `render_profile.quality` 加上当前“渲染设置”（独立版），逐键合并，和出片一样：线性色彩（材质颜色转线性，颜色贴图用按 sRGB 解码的副本，场景自己的贴图不改）、
  曝光（数字，或 auto 每 30 帧在视图上测光）、色彩模式的色调映射（three 的 AgX / ACES / PBR Neutral，和离线曲线一致），或后期链（同一套 pmndrs 效果，在 GPU 上跑）、LUT、AO；
  和出片一样隐藏编辑器辅助线、网格、灯光 / 相机辅助物、gizmo。实测 camera 视图和同机位离线出片 42–43 dB（编辑器原样画面对出片 4–19 dB）。
  不预览：超采样、运动模糊、景深、柔和阴影、天空光、SMAA；路径追踪按光栅显示。ComfyUI 里只跟随项目渲染配置（Shots out 节点各组的画质不进视口）。
  `follow:false` 是 0.8.5 的手选 AO + LUT。`set_viewport` 返回 `fx_status`（色彩模式、是否有后期、LUT、曝光 EV、错误）。
- **自己的 LUT 文件**（`web/js/film_luts.js`）：`lut: "file:<input/3d_assets 下的路径>"`，`.cube`（LUT_3D_SIZE、DOMAIN_MIN/MAX）或 `.3dl`（按最大值判断 10/12/16 位，b 最快）。
  sRGB 进 sRGB 出，在色调映射之后套用。路径不能以 `/` 开头、不能含 `..`（JS 和 Python 两边都检查）。离线出片、编辑器成片预览、独立版“渲染镜头”、ComfyUI Shots out 的 LUT 下拉都列出这些文件；
  编辑器 LUT 菜单可“导入 .cube / .3dl…”（走 3D 上传接口，导入时就解析，坏文件当场报错）。文件缺失或格式不对：出片失败并给出原因，不会悄悄不套。`/rt_3d_vp/assets/files` 增加 `kind: "lut"`。
- **场景模块（原型）**（`web/js/scene_modules.js`、`rt_vp/server_core.py`）：标准 three.js 代码不经转化直接在舞台里运行。模块放在
  `input/3d_assets/scenes/`（按路径由 `/rt_3d_vp/scenes/` 提供，模块内的相对 import 可用），照常 `import * as THREE from 'three'`，
  导出 `{params, init(ctx), update(ctx), dispose(ctx)}`。舞台掌控时钟：`update` 收到的就是正在显示或渲染的那一帧的 `ctx.t`，
  `Math.random` 按种子固定，所以拖动时间轴、离线渲染逐帧结果一致。项目里只存模块路径、改过的参数和覆盖项（按物体名路径）。
  指令 `add_scene_module` / `update_scene_module` / `describe_scene_module`；示例 `scenes/golden_valley/scene.js`。
- **标准 three.js 配置**（`render_profile.lighting: "standard"`，`web/js/three_compat.js`、`scene_manager.js`、`environment.js`）：和原版 three.js 一样——
  开 ColorManagement、sRGB 输出、物理光照单位，不加工作室雾，相机默认 far 2000。同一个场景模块和纯 three.js 页面对比平均差 0.9/255。
  数据通道在色彩管理下仍是精确值（法线通道清屏色按线性给，以前是 55,55,255）。
- **WebGPU 渲染器 + TSL 节点材质**（`render_profile.renderer: "webgpu"`，自动用 standard）：页面的 `three` 换成 `three.webgpu.js`，`three/webgpu`、`three/tsl` 都可 import；
  场景模块可直接用 TSL（`positionNode`、`colorNode`、SkyMesh 等）。示例 `scenes/tsl_meadow/scene.js`，项目 `tsl_meadow`。
  - TSL `time` / `deltaTime` 跟舞台时钟（NodeFrame 的 time 改成读当前帧），离线渲染两次 72 帧逐像素相同。
  - 出片：每个通道渲染到输出 RenderTarget 再异步回读（无头 Chrome 里对 WebGPU canvas 做 drawImage 读出来是空的）；深度量程探测也改成异步回读，两种渲染器都能用。
  - 画质（`webgpu_look.js`）：色调映射、曝光 EV、bloom 用 three 自己的 RenderPipeline；和同设置的纯 three.js WebGPU 页面平均差 7.6/255（差在参照页的 time 跑真实时钟）。
    其余画质项不做，在 `quality.webgpu_skipped` 里列出（如 ssaa）。
  - 通道材质保留原材质的 `positionNode` 和 alpha 裁剪，深度 / 法线 / 颜色 / mask 和 beauty 对齐；深度用 TSL 写同样的编码。
  - 无头 Chrome 刚开页面时第一次 requestAdapter 会返回空，three 会退回 WebGL2：先等到真的适配器再 init；离线渲染先等渲染器就绪。
  - WebGPU 下不支持（会报错或跳过，不会悄悄出错图）：成片预览、粒子、反光地面、路径追踪、N8AO、pmndrs 后期链；高斯泼溅、多窗格、build_model 预览图未测。
  - 在 WebGL 页面加载用了节点材质的模块：模块不加载，报错提示改 `renderer`。
- **场景模块的部件**（`web/js/scene_modules.js`、`inspector_ui.js`、`scene_manager.js`）：模块代码生成的每个节点都是舞台记录（类型 `module_part`，id `<模块 id>/<路径>`，
  路径段是节点名，同名或无名时为 `<名字或类型>#<序号>`，如 `shiomi_pier/world/Group#3/Mesh#0`）。大纲里模块可展开，部件可选中、聚焦、放进场景分层；
  color 通道每个部件一个颜色，mask 通道按部件所在的层着色，分层关闭时部件在所有通道里隐藏（代码每帧设的 `visible` 也压得住）。
  部件不单独保存：检查器里改可见 / 灯光强度和颜色 / 材质颜色、Gizmo 移动、删除（= 隐藏）都写进模块的 `overrides`，压过代码的值。部件不能打关键帧、不能复制和改名。
  模块检查器把 `params` 显示成表单（改了会重新运行模块），可一键清除全部覆盖。`describe_scene_module` 的树带每个部件的 id，`assign_scene_layer` 可用 `"<模块 id>/world/*"` 这样的通配。
  shiomi_pier 共 447 个部件。
- **mask 按最近的记录取层**（`scene_manager.resolveSemanticLayerMaskColor`）：从网格往上找第一个在某层里的记录（和分层显隐的规则一致）；以前按层的顺序，祖先在更前的层里时子物体被染成祖先的层色。
- **数据通道不画模块的点 / 线特效**：场景模块里的 Points / Line（路灯光晕、雨丝等）、加色混合（AdditiveBlending）或半透明不写深度的 Mesh（浮尘、光斑、扬沙）只出现在 shader 通道，color / mask / depth / normal 里换成不可见材质（不动 `visible`，那是模块代码的）。
- **场景模块初始化完成前不调 update**：异步 `init` 还在跑（侵蚀、烘焙等 GPU 预计算）时，舞台不再对它逐帧调用 `update`。
- **WebGPU 下去掉模块材质的 `mrtNode`**：为页面自带 MRT 通道（TRAA 用的 velocity 等）写的 `mrtNode`，在没有 MRT 的舞台通道里会让 three r187 编出空的输出结构体、整条管线失败（什么都画不出）；舞台用不到这些输出，init 后统一去掉。
- **`three-mesh-bvh/webgpu`**：import map 映射到 vendor 里的 three-mesh-bvh 0.9.18（同一个锁定的 npm 包，补入 `src/webgpu/` 18 个文件，MANIFEST 已更新），标准的 WebGPU BVH 代码（计算着色器光线求交）可以直接运行。
- **three r188dev（可选构建）**：`set_render_profile {"three": "r188dev"}` / `?three=r188dev` 载入 three.js 开发版（提交 f517b2b，`vendor_modules/three-r188dev/`，`download_vendor.py` 按文件下载并校验 sha256）。r187 没有 `material.lightMapNode` 和 `receivedShadowNode`，用到它们的 WebGPU 场景（Codevember 19 峡谷的反射光）只能在这里正常显示。默认仍是 r187.0。
- **交互模块的快捷键**：模块 `params.interactive = true` 且已载入时，原作里和工作室快捷键冲突的 Q / W / E / R / A 在工作室里改成 Shift + 键，模块收到的仍是不带 Shift 的原键；单按这些键仍是工作室的工具切换。代价：Shift 本身被吞掉，原作的 Shift 加速跑不可用；方向键和空格没有改（空格仍是播放）。
- **模块自带后期（WebGPU，仅出片）**：模块可导出 `post(ctx, { scenePass, color, depth, camera, renderer })`，返回 vec4 节点，或 `{ node, frame?(camera, renderer), colorTransform?: false }`。`webgpu_look.js` 把它接在场景通道后面；`colorTransform: false` 表示这已经是最终画面（自带色调映射、调色、sRGB），此时 `quality.color` / `quality.post` 跳过并写进 `webgpu_skipped`。屏幕空间效果（体积光、雾）和原作自己的调色因此能进成片。编辑器视口开“成片预览”（勾“渲染设置”）时也显示它。
- **编辑器自己按工程的渲染配置重开（核心，两个宿主通用）**：renderer / three 版本 / 光照是页面级设置，只能在页面启动时决定。以前只有独立版宿主（`standalone_host.js`）会比较工程要求并重开编辑器，ComfyUI 节点永远以默认配置（WebGL、r187）打开，WebGPU 工程（例如峡谷）在节点里因此只剩一条模块记录、什么都不显示。现在由核心编辑器自己处理：收到场景时如果页面配置不对，就带上参数重开自己（`reloadPageForRenderProfile`），宿主在新的 STUDIO_READY 上照常再发一次场景；`set_render_profile` 先把场景交给宿主，等指令结果返回后再重开。同一组设置连续两次切换失败就停下，按当前页面显示。独立版宿主里原来那套切换逻辑已删除；它收到 STUDIO_READY 时会先保存上一个编辑器交来的改动。
- **场景模块等渲染器就绪后再初始化**：WebGPU 渲染器异步初始化，GPU 设备没准备好时，在 init 里做计算的模块（峡谷的侵蚀模拟）会报错 `reading 'queue'`，出片整片黑屏。现在模块初始化前先等 `sceneManager.rendererReady`。
- **模块出错时大纲有提示**：模块代码失败时，大纲里这一行显示红色的"MODULE 错误"，悬停可看原因；属性面板仍显示完整错误。以前失败只写进控制台，看起来就是一个空场景。
- **无头 Chrome 的 WebGPU 参数在 Linux 上不再弄坏 WebGL**：开了 Vulkan 特性时，WebGL 也要走 ANGLE 的 Vulkan 后端（`--use-angle=vulkan`）。以前后台编辑器（`rtvp studio --headless`）带着这组参数打开 WebGL 工程会建不了 WebGL 上下文，编辑器初始化失败，指令报 `applyViewportWireframeState` 错误。软件渲染回退模式不受影响。
- **WebGPU 视口套用工程的色调映射和曝光**：着色视图按 `render_profile.quality.color`（mode、数值 EV）显示，和出片一致。之前视口固定按 0 EV、不做色调映射显示，物理单位的场景（阳光以勒克斯计，例如峡谷的 -8.9 EV）在编辑器里整片发白。bloom 等后期仍只在出片里有。
- **出片时模块在各通道之间更新**：每帧更新模块之前先换回原材质。之前上一帧最后一个数据通道（mask 等）的替换材质还在，模块在 update 里自己画的东西（峡谷钢球的反射）就画成了黑的。
- **图层里的模块子部件不再被清掉**：模块重载或工程载入时，子部件要等 init 结束才重新登记，这段时间里它们的图层归属会被当成"对象已删除"清掉（保存后就丢了）。现在只要所属模块还在就保留。
- **WebGPU 天空不进数据通道**：模块设置的 `scene.backgroundNode`（TSL 天空）在 color / mask / depth / normal 渲染、视口数据视图和 depth 量程探测中同 `scene.background` 一样暂时清空。
- **depth 量程逐帧跟随**（`vp_conditioning.measureDepthTrack`、`scene_io.js`、`rt_vp/shots.py`）：以前一个输出视频锁一个量程，从车厢（0.3 m）一路拍到码头（150 m）的长镜头里，
  6 m 处的视差只有 0.05，室外几乎全黑。现在每帧在 160×90 上测可见深度（近端取 0.5% 分位，几颗贴脸像素不再把整幅压黑），近端在对数空间按约 0.5 秒高斯平滑，
  远端取前后 1 秒最大值（视差几乎不受远端影响，但真实物体不能落到 0 = 背景），检测到切镜（换相机、位置 / 朝向 / FOV 突变）重新开始平滑。
  shiomi_pier 抽样帧的 depth 中位数 0.03–0.22 → 0.12–0.64，相邻帧近端变化最大 5.7%。元数据 `depth.per_frame`（每帧 `near_m` / `far_m`）和 `cuts`，仍可换算米制；
  独立版写在 `encodings.json` 的 `depth_ranges[].frames`（`[near, far]`）。
  量程探测修复：探测渲染时去掉雾和背景（和 depth 通道本身一样）。场景模块每帧重设 `scene.fog`，雾色混进打包的深度后远处像素被当成背景，
  shiomi_pier 的量程被截在 51 m，50 m 外的吊车在 depth 里消失；现在远端 110–210 m。
- **视口 depth 显示 = 出片编码**（`scene_manager.updateViewportDepthRange`）：视口 depth 以前用旧线性渐变 + 顶层物体包围盒估量程，一个跨几百米的物体（模块的整个世界）就让近处远处都发白；
  现在和出片一样是视差，量程用 GPU 实测当前相机看到的深度（相机或帧变了才重测，每个相机各自缓存）。
- **相机近裁剪面**（`upsert_camera` 新增 `near`，`web/ops.schema.json`、`web/js/app.js`）：以前 near 固定 0.5，进车厢 / 室内的镜头会被裁掉；新建和更新都可设，`far` 新建时也按指令给的值。
- **AO + 后期叠帧修复**（`web/js/post_chain.js`、`web/js/render_fx.js`）：pmndrs `EffectComposer` 构造时把 `renderer.autoClear` 永久改成 false，
  而后期链是在建好链之后才记录 autoClear 的；结果是第一帧之后 N8AO 自己画 beauty 时不清屏，AO + 后期同时开的离线出片前后帧叠成拖影。现在建 composer 后立刻还原。
- **长镜头出片回传分段**（`web/js/render_transport.js`、`rt_vp/server_core.py`）：出片结果以前一次 POST 回服务器，Chrome 单个请求体约 2 GB 封顶，
  长镜头（如 1350 帧 960 宽，1.4 GB PNG）会 `Failed to fetch` 整个出片失败。现在超过 256 MB 先分段上传（`{"part": true}`），最后一段带 meta 合并。
- **测试场景：shiomi_pier**（MIT，作者 shubhu121；只用于开发测试，未随发布附带）：一个完整的第三方 three.js 短片按场景模块原样运行（src/ 未改，只去掉播放器 / 声音 / 录像机后期），
  影片相机由原来的 `placeCamera` 逐帧放置，采样成 RTVP 相机关键帧。采样用的是一个开发用小工具，没有随发布附带。
- **模型路径修复**（`web/js/app.js`）：`upsert_object` 带 `modelFile` 时舞台记录保留完整相对路径（如 `3d_assets/threejs/<场景>/01_x.json`），
  以前只存文件名，重新打开项目 / 离线出片时 Three.js 导入的模型都找不到（lint 报 missing_asset）。
- **导入的 GLB 保留原材质**（`web/js/model_loader.js`）：`3d_assets/threejs/` 下的 GLB 和素材库一样按原样使用材质与顶点色（以前会被“提亮 PBR / 去掉顶点色”预处理）。
- **postprocessing 6.39.5 → 6.39.6**：peer 范围变成 three < 0.188，r187 正式在支持范围内；两版只差 TextureEffect（rtvp 不用），后期链结果不变。
- 测试：`tests/regress/view_lut_check.py`（导入、坏文件、视口跟随出片的 PSNR、离线 .cube/.3dl 反相、缺文件报错）、`tests/regress/lut_file_check.mjs`（解析器，Node 22+）；`fx_check.py` 改为 `follow:false` 的手选预览。

## [0.8.6] - 2026-11-28 - 造场景（素材库、代码建模、场景生成、看图建场景）+ 真实感（AO、柔和阴影、SMAA、反光地面、粒子、群体运动、LUT）+ Shot Edit 简化 + 新 Grid

版本号 0.8.2 -> 0.8.6（pyproject、__version__、MCP serverInfo、rt_ctl、指令 schema、编辑器 plugin_version、页面标题、README / AGENTS），页面模块的缓存参数统一为 ?v=0.8.6&r=1，浏览器会重新加载新脚本。下面包含 0.8.3–0.8.6 的全部改动。

- **造场景（0.8.6）**：智能体一句话搭出常见物体、材质、环境，或照一张图建场景（`web/js/worldgen.js`、`rt_vp/asset_library.py`、`web/js/codemodel_kit.js`）。
  - **共享素材库** `ComfyUI/input/3d_assets/library/rtvp/`（所有项目共用，`index.json` 目录 + `LICENSES.csv` 许可记录）。来源只用 CC0，**用到时才下载**，按来源放进各自文件夹：
    Poly Haven（扫描级模型、PBR 材质、HDRI，公开 API）、ambientCG（PBR 材质）、Kenney（3D 包，约 3400 个模型）、Quaternius（Google Drive，当天配额满时自动换下一个候选）。
    glTF + 外部 .bin / 贴图下载后打包成一个自包含 GLB；Kenney / Quaternius 包里的模型名做成目录（`rt_vp/data/library_catalog.json`，`tools/build_library_catalog.py` 重建），离线也能搜到单个模型。
    搜索：英文名词，名字命中优先、整名匹配加分；风格 realistic / stylized / any；卡通比例的车辆包排在后面。
  - **`place_asset`**：按名字或 id 放模型。真实尺寸（Poly Haven 和代码模型按原尺寸，Kenney / Quaternius 按类别：车辆按车长，其余按高度），站在地面上（或 `on` 某物体上），`label` 进场景层（mask 类别）。找不到时返回最接近的候选，提示用 `build_model`。库里的 GLB 保留原始 PBR 材质。
  - **`build_model` 代码建模**：智能体写 JavaScript，用零件库 `kit`（box / cyl / lathe / extrude / tube / wheel / rock / tree …，材质用预设名），在隔离的 worker 里运行（无页面、无网络、20 秒上限）。
    结果底面居中、按材质合并成平的模型（模型加载器只保留顶层变换），返回四视图预览（1 米网格）给智能体自检，存进库（`codemodels/<名字>/`：model.json、source.js、预览图）可重复使用。
  - **材质升级**：`set_material` 的 `texture`（库材质查询或 id）→ 颜色 / 法线 / 粗糙度 / AO 贴图；默认世界坐标三向投影，不需要 UV；`keep_color` 用物体颜色着色。
    物理材质参数 clearcoat / sheen / transmission / ior / thickness / iridescence，新预设车漆、透明玻璃、陶瓷、丝绒、皮革、水面。只改 shader 通道；出片画质流程把三向投影的颜色贴图一起按 sRGB 解码。
  - **HDRI**：`set_environment` 的 `hdri`（背景 + 环境光，或 `hdri_background:false` 只当环境光）。
  - **场景生成**（带种子、同 id 重跑替换，生成结果存为 `input/3d_assets/generated/*.json`，跟项目保存，所有通道正常）：
    `generate_terrain`（丘陵 / 山地 / 山谷 / 平原 / 沙丘 / 峡谷，中心平地 y=0，坡度 / 高度着色，可带河流和水面）、
    `scatter`（程序生成的石头 / 树 / 松树 / 灌木，或库模型；实例化成一个物体；避开陡坡、水面、指定物体，保持间距）、
    `generate_room`（地板、带门洞窗洞的墙、窗、可选天花板）、`generate_street`（马路贴图、车道线、斑马线、人行道、两排楼、路灯）。
  - **看图建场景**：`set_reference_image`（图半透明叠在 camera 视图上，只在视口，随项目保存；粘贴 / 截取的图存成文件）、
    `calibrate_camera`（镜头、机位高度、地平线位置 → 俯仰；去掉这台相机的位姿关键帧、运镜路径、注视目标和镜头里的运镜，固定成一个视角）、
    `place_from_image`（物体在图里的框 → 从相机穿过框底打到地面定位置，框顶定高度，按近侧后移半个进深）、`compare_reference`（原图 | 渲染 | 50% 叠加一张图）、`build_scene`（一份场景描述一次完成）。
  - MCP 新工具 `rt_library`（search / fetch / list）；AGENT_REFERENCE 第 14 节、SKILL.md、CLAUDE.md、AGENTS.md 更新。测试 `tests/regress/world_check.py`（15 项，`RTVP_OFFLINE=1` 跳过联网项）。
  - 已知局限：结果是“同样的场景”而不是“同一张图”；Quaternius 的热门文件受 Google Drive 每日配额限制；路径追踪不走三向投影（贴图在路径追踪里不显示，物体颜色仍在）。

- **真实感：后期、柔和阴影、反光地面**（`web/js/render_fx.js`、`web/js/materials.js`）：
  - **AO（环境光遮蔽）**：画质对象 `ao: true | {radius, intensity, falloff, samples}`，用 N8AO（n8ao 2.1.0，ISC，固定在 `vendor_modules/`）。出片时每个采样都做，超采样、运动模糊、景深照常平均。路径追踪本身有遮蔽，开路径追踪时不加。
  - **柔和阴影**：`soft_shadows: true | {softness 0–1, samples}`。每个采样把投影光源在它的大小范围内挪一下（点光 / 聚光 0.5 米宽、太阳 3° 宽，乘 softness），平均出真实的半影：贴地处硬、离得远处软。
    - 原计划移植 drei 的 PCSS，但 three r187 的 PCF 阴影用硬件比较采样，做不了 PCSS 需要的遮挡物搜索，所以改用这个物理方法。视口里的软阴影仍用每盏灯已有的 `shadow.radius`。
  - **SMAA**：`smaa: true`，在最终画面上做，比超采样便宜。
  - **反光地面**：材质预设 `reflective_floor` / `wet_floor`，或 `set_material` 的 `reflect: {strength, blur}`。在物体顶面加一层平面反射（镜像相机 + 斜裁剪面，参照 three.js Reflector，MIT），按强度混合、按模糊柔化；分辨率跟着当前画面走，超采样出片也清楚。只在 shader 通道显示，数据通道里隐藏；路径追踪靠预设的低粗糙度反射。
    - 画反射时先把反光物体自己（连同这一层）藏起来：镜像相机在地面下方，双面的地面会从下面挡住所有该被映出的东西（第一版因此只映出地面自己的背面，看起来像没有反光）；裁剪偏移改为 0。
    - 倒影亮度：兼容层（`three_compat.js`）在每次 `render()` 前把灯光乘 π（r128 的灯光单位），反射是嵌在主渲染里的一次渲染，灯被乘了两次 π，倒影比物体亮约 3 倍、像在发光。现在只在最外层渲染缩放一次。
  - 以上都只改 shader 通道：color / depth / normal / mask / pose 逐像素不变。独立版“渲染镜头”效果一栏和 Shots out 每个镜头新增 AO / 柔和阴影 / SMAA 开关；`rtvp render --ao --soft-shadows [0.3] --smaa`。
- **新的 Grid 物体，替换旧的 Grid Plane**：Add 菜单 “Grid (网格平面)”，物体类型 `plane`。像 DCC 的 Grid / Plane 一样：水平（局部 Y 朝上，旋转 0/0/0）、默认 5×5 米、10×10 细分、放在原点 `[0,0,0]`。属性面板可改宽（X）、长（Z）和细分；智能体 `add_object` 用 `object_type: "plane"`（别名 `floor` / `ground`），`size` 为 `[宽X, 长Z]` 或一个数，`update_object` 也能改 `size` / `divisions`。网格线只在视口显示，出片的任何通道里都没有。参考辅助线下移 4 毫米，被地面盖住而不再闪烁，也不再在加地面后自动隐藏。
  - 旧的 `grid_mesh`（XY 平面绕 X 转 -90°，局部 Y/Z 轴互换）及其代码全部删除，不兼容旧项目：旧项目里的 Grid Plane 打开后不会出现，需要重新加 Grid。智能体的 `raw_rot` 参数去掉。回归基线、示例项目、测试和文档都改用 `plane`，基线重新抓取（地面网格线不再进 shader 通道）。
- **视口“成片预览”**：工具栏“成片预览”开关，带 AO 勾选和 LUT 下拉。camera 视图先渲染到离屏目标（开 AO 时用半分辨率的 N8AO），再按渲染器原来的色调映射和输出编码画回去，最后套和出片同一张 33³ LUT。只影响视口，随项目保存（`viewport_fx`）；智能体用 `set_viewport` 的 `fx: {enabled, ao, lut}`。
- **粒子**（`web/js/particles.js`，three.quarks 0.18 + quarks.core，MIT）：新物体类型 `particles`，8 个预设：火、烟、尘、火花、余烬、雨、雪、薄雾。可调发射量、大小、速度、范围、风、种子、预热、着色；火自带一盏确定性闪烁的点光。
  - **出片结果固定**：固定子步长 1/(8·fps)，模拟时用固定种子的随机数替换 `Math.random`。往前播放就继续模拟，往回拖就从头重模拟，所以第 N 帧不管怎么到达都完全一样；运动模糊的子帧落在 1/8 帧格上。不写磁盘缓存。
  - **通道**：shader 里总有；`mask: true` 时也进 mask（这个物体的遮罩色，透明度测试）；depth / normal / color 里永远没有。路径追踪不渲染粒子。
  - 界面：Add 菜单里有“粒子：烟 / 火”，属性面板可调全部参数。智能体：`add_particles` / `update_particles`，或 `add_object` 的 `object_type: "particles"`。
- **群体运动**（`web/js/steering.js`，自己写的 steering）：`simulate_crowd`，模式有沿路线走、走到目标点、闲逛、成群移动。都带彼此避让和前视避障，障碍物自动取场景里的其他物体，也可另外指定。固定步长和种子，同样参数结果一样；烘焙成普通的位置 / 朝向关键帧，并精简关键帧数量。重跑只替换上次烘焙的关键帧，从原位置重新开始；`clear: true` 删除。角色的走路动画速度跟着移动速度调。
- **修复：`add_keyframe` 单帧写法写错帧**：调用 `setKeyframe` 时帧号和值的参数顺序反了，关键帧的 frame 会变成数组。
- 测试：新增 `tests/regress/fx_check.py`（18 项：视口预览、粒子同帧一致与通道、群体运动避让与重跑一致、反光地面、关键帧修复，以及离线出片中 AO / 柔和阴影 / SMAA / 反光地面 / 粒子只改 shader 通道、两次出片逐字节相同）。

- **Shot Edit：一个面板，每台相机一条轨道**（`web/js/track_manager.js`）：
  - **只有一个 Shot Edit 面板**：去掉了相机参数里的“Shot Edit: 相机名”按钮和每台相机单独的标签；也去掉了面板工具栏的 `+` / `-`、每台相机的组头行（“主轨 + …”）和“成片顺序”条。
  - **每台相机一条以相机命名的轨道**：按场景相机顺序排列，也就是“All Cameras”的出片顺序。轨道左边是相机颜色和相机名，点名字选中这条轨道并通过这台相机看，双击改相机名；每个片段显示自己的镜头名，双击只改这个片段。Imp Cam 导入的轨道是相机轨道下面的细轨道，半透明（50%），带“↳ 源相机”标记（点击切换覆盖 / 相对），选中后按 Delete 删除。ComfyUI 的 camera_control 端口 `+` / `-` 只在 3D Stage 连了 camera_control 时出现。
  - **每台相机自动有一条轨道**：在工作室里打开或点击 Shot Edit 时，没有轨道的相机会自动加一条。加载项目、无头出片和恢复场景时不会加，所以打开旧项目不会改变出片结果。在视口或层级里选中一台相机，Shot Edit 选中它的轨道。
  - **轨道规则**：
    - 同一台相机的其他镜头是它轨道上的片段，界面、粘贴和智能体 `add_shot` / `update_shot` 都按这条规则处理。
    - 同一条轨道上的片段不能重叠，首尾相接可以。拖动和修剪会停在贴住相邻片段的那一帧，鼠标移得再快也不会跨过相邻片段。Chain 和“取消 Scale 恢复原长”如果会造成重叠，就不执行并给出提示。
    - 其他轨道只能来自 Imp Cam，不能把相机导入到它自己。
    - Mix 只用在同一台相机的两条轨道之间：同一条轨道上的片段之间、不同相机之间都会拒绝并说明原因。
    - 每台相机最后一个轨道片段不能删除，不想出片就取消勾选。
  - **工具作用于选中片段所在的相机**：Imp Cam、编号等不再依赖隐藏的“当前标签相机”。以前没有绑定相机的片段会被自动绑到当前标签的相机，现在去掉了。
  - **Imp Cam 源变化检测**：导入时记下源相机运动的指纹（`importedSourceSig` / `importedSourceRange`，随项目保存）。源相机之后改了，细轨道上会出现“⟳ 源已变”，点击后按源相机现在的镜头重新烘焙，保留片段、时间和 Scale。智能体用 `update_shot` 加 `rebake:true`。
  - **拖动流畅、实时**：
    - 轨道条宽度就是它的帧范围（去掉 86px 的最小宽度：短片段以前会画到相邻片段上，拖起来像在跳）。
    - 拖动期间面板不重绘，轨道条不会脱离页面（以前选中片段时切换相机会重绘，拖的是已经不在页面上的元素，松手才看到结果）。
    - 按住相机名或片段名也能拖动。
    - 轨道条每帧跟着鼠标走；相机重算（随时间线变长而变慢）最多每 50 ms 一次，松手时再算一次。
    - 防重叠从上一个合法位置逐帧推进，开销只和这一帧移动的帧数有关；联动关系（同轨、Ripple、Chain、Mix）在按下时建好表。
    - 选中同一台相机的另一个片段时不再重复切换相机；多分屏时只换当前分屏。
  - **名字按相机区分**：智能体按 `name` 找镜头时只匹配给定 `camera` 的镜头。
  - **体检**：新增 `shot_track_overlap`（错误）、`shot_mix_rule`、`camera_extra_track`、`camera_no_track`。`dup_shot_name` 只在同一台相机的两条轨道同名时报告。
  - **智能体镜头不再带多余的 1.00x Scale**：`add_shot` / `set_shots` / `update_shot` 传 `easeIn: false` / `easeOut: false` 时以前也会建一个时长不变的 Scale，轨道上显示“S”；现在只有真的开启缓入或缓出才建，都关掉时去掉。只有缓入缓出、时长没变的片段显示“E”。
  - 测试：`tests/regress/shot_edit_check.py`（37 项，用 CDP 驱动真实工作室页面，含拖动实时性和中途重绘）；`lint_check` 增加 10 项。新镜头 id 带随机后缀，`u2_editor_check` 的自动 id 识别规则也跟着放宽。
- **camera 视图按 Shot Edit 剪辑播放**（`resolveEditCutAtFrame`，`scene_manager.getPaneRects`）：不管视口怎么分，只要只有一个 camera 视图，它就显示当前帧上 Shot Edit 轨道覆盖的那台相机，播放和拖动时间线都按剪辑切换。几台相机的片段在同一帧重叠时，选中轨道的相机优先；没有选中的，取面板里排在上面的轨道（场景相机顺序，相机轨道先于 Imp Cam 细轨道）。没有片段覆盖时显示视图原来绑定的相机。视图标签、边框、HUD 和视口里的鼠标导航都跟着屏幕上的相机走。有两个以上 camera 视图时各自播放自己的相机。
- **prev**：camera 视图的标签和下拉菜单只显示真实的相机名，不再带镜头名前缀（如 `s01_…:`）；预览单个镜头时，播放头不在这个镜头里就跳到它的开头，保证屏幕上就是这个镜头。选 3 个轨道条时改用三视图布局（左边一个高视图 + 右边上下两个），三个都是 camera 视图，按选中顺序各放一个；每个选中的轨道条都占一个视图（以前同一条轨道上的几个片段只算一个）。
- **去掉相机参数里的“Motion / 运镜”**（连同强度、速度、目标）：界面上不再有这一行。智能体仍可用 `set_shot_motion` 给镜头加运镜，已有项目里的运镜照常出片。
- **播放条的开始帧 / 结束帧可以直接改**：数字框回车生效，就是 3D Stage 自己的时间范围，随项目保存（`meta.start` / `meta.end`）。智能体用 `set_timeline` 的 `start_frame` / `end_frame`（`total_frames` 仍可用，等于 `end_frame`）。上游连了 time date（或经 stage_in 串联）时以它为准、优先级最高：数字框变只读，智能体改范围会被跳过并说明原因。ComfyUI 里没连 time date 的 3D Stage 不再被强制改回 0–120 帧和 1280×720。
- **独立版“渲染镜头”**：通道默认只勾 shader。
- **独立版“打开 ComfyUI”**：把当前场景导出为 🏛️3D Stage →（stage_out → stage_in）→ 🎬Shots out 的工作流存进 ComfyUI 的工作流库，再打开 ComfyUI；插件在那边新建一个空白工作流页并载入它。Shots out 的镜头（含“全部镜头”）、通道和渲染设置（预设、抗锯齿、效果、色彩、LUT）与“渲染镜头”面板一致。从这里启动的 ComfyUI 另有“停止”按钮。导出的工作流不再带 ⏱️Time Set：舞台用场景自己的时间范围。
- **色彩：Neutral 就是 Khronos PBR Neutral**：算法不变，Shots out 和“渲染镜头”里的名字改成“PBR Neutral”。
- **胶片 / 风格 LUT**（`web/js/film_luts.js`）：Shots out 每个镜头的 color 下面、独立版“渲染镜头”的色彩下面新增 `LUT`：Kodak Portra 400 / 160、Kodak Vision3 250D / 500T、Kodak 2383 / 2393、Fujifilm 3513 / 3510、Fuji Velvia 50 / 100、Kodak Kodachrome 25 / 64、CineStill 800T、Teal & Orange、Dark Moody、Warm Vintage、Bleach Bypass、Pastel Film、Black & White。
  - **色彩空间**：每个 LUT 声明自己的输入空间，渲染器自动转换。电影负片和印片类（Vision3、2383 / 2393、3513 / 3510、CineStill 800T）吃场景线性光编码成的 Cineon 式 Log（13 档，18% 灰在 0.5），自带胶片曲线，代替 PBR Neutral / AgX / ACES 色调映射；色彩为“原样”时先把显示图转回线性。其余在 sRGB 显示空间、色调映射之后套用。后期链之后也能套。
  - 每个 LUT 烘焙成 33³ 的 3D LUT、三线性插值；`toCubeText()` 可写出 `.cube`。这些是按胶片特性做的近似，不是厂商的官方 LUT。
  - 画质对象新增 `lut`（智能体、MCP `rt_render_shot`、`rtvp render --lut`、Shots out 的 `quality` 都可用；名字不区分大小写和空格）。只改 LUT 时预设显示为“自定义”。
  - 测试：`quality_settings_check` 新增 4 项（设置 ↔ 画质对象、`none` 与不加逐像素相同、2383 改变画面、黑白输出为灰、Log LUT 替代 AgX）。

- **Antigravity 接入**：`tools/setup_agent_hosts.py --antigravity`（`--all` 也包含）写一个 Antigravity 插件 `~/.gemini/config/plugins/rt-3d-vp/`：MCP 服务（`RTVP_AGENT=antigravity`）、常驻规则、共享技能 `skills/rt-3d-vp`（符号链接）、`PreInvocation` 监视器钩子；`--uninstall` 只删带标记的文件夹。RT 监视器的 Agent 列表加上 Antigravity；`rt_ctl.py hook --format antigravity` 输出 `injectSteps`，因为钩子在每次调用模型前运行，同一对话里每条消息只注入一次。说明见 `docs/AGENT_HOSTS.md` 3.1。
- **Three.js 导入：模型内部动画、灯光动画、显隐、粒子和滚动贴图都带过来**：
  - **灯光关键帧真正生效**：`intensity` / `color` 关键帧以前会算出来但没有用到灯上；新增 `targetPos` 关键帧（聚光 / 平行光的照射目标）。导入器把每帧的灯光强度、颜色、目标写成这些关键帧；模型里的灯单独导入后带位置关键帧，跟着模型走。
  - **模型内部的动画烘成 three.js `AnimationClip`**：每帧采样每个子物体的局部位置 / 旋转 / 缩放、显隐，以及材质的颜色 / 自发光 / 自发光强度 / 透明度，只留在动的通道（直线能还原的帧省掉），写进模型文件，由舞台已有的 `AnimationMixer` 播放。材质轨道（`<节点>.material.opacity`）以前会被模型加载器的轨道过滤丢掉，改用 three.js 自己的 `PropertyBinding.parseTrackName` 判断节点。
  - **逐帧缓存**（`<模型>.rtcache.bin` + `userData.rtFrameCache`，`app.applyFrameCaches`）：InstancedMesh 的 `instanceMatrix` / `instanceColor` / `count`、贴图 offset / repeat / rotation、ShaderMaterial uniform、顶层物体的显隐；运动模糊子帧之间插值。出片时有缓存或动画片段的模型都按帧更新（即使当前帧是隐藏的）。
  - **修复：出片的线性工作流只在第一个采样把颜色转成线性**：动画每个子帧重写颜色后，HDR 颜色会被再转一次（30 → 约 3500），Bloom 出现巨大光斑；现在每个采样先还原再线性化（贴图只转一次）。
  - **修复：新建灯光时坐标为 0 的分量被换成默认值**（`data.pos[0] || 5`：原点上方的聚光灯被放到 x=5），而这个错位置又写进了灯光自动带的第 0 帧关键帧，之后每帧都按它摆放。改成只在没给坐标时用默认值。
  - 实测：`threejs_import_check` 15/15，基线 2934 张逐位一致，画质设置检查通过。
  - ShaderMaterial 的颜色 uniform 在导入时转成线性（舞台出片不碰自定义着色器的颜色）；不在 three.js 核心里的几何体（RoundedBoxGeometry 等）按顶点数据导出。
- **Codex 可用性补齐**：
  - MCP `rt_monitor_status` 新增 `wait`：在 RT 服务里等监视器消息（最多约 42 秒），代替 Codex 沙箱里连不上本机的 `rt_ctl.py watch`。
  - 规则文件里的 `rtvp` 命令改为完整路径（它在 ComfyUI 的 venv 里，不在 PATH 上）；Codex 只用 MCP 工具。`setup_agent_hosts.py` 为 `rt_import_threejs` 加上 Codex 自动批准。
  - 实测：Codex 在只读沙箱里通过 MCP 完成监视器等待。
- **物理光照 + 后期链**：
  - **物理光照模式**：`render_profile.lighting = physical`（新指令 `set_render_profile`，场景顶层字段 `render_profile`）。页面级配置：兼容层不再套用旧式光照（×π、无平方反比衰减、decay=1、r128 能量项），其余保证数据通道一致的补丁不变。工作室打开这种项目时自动用 `?lighting=physical` 重启编辑器，无头出片也带上；路径追踪按物理单位处理。`render_profile.three` 固定 three.js 版本，`render_profile.quality` 是每次出片的默认画质（请求里的画质按键覆盖，`post: false` 去掉后期）。
  - **后期链**：`quality.post` 接收 look 的 `post` 块，用 pmndrs `postprocessing` 6.39.5（Zlib，`vendor_modules/` 按 npm 校验值固定）搭建（`web/js/post_chain.js`）；输入是线性浮点累积，超采样 / 运动模糊 / 景深照旧。色彩模式新增 `none`（线性工作流 + sRGB，不做色调映射）。
  - **预览 = 成片**：`capture_preview` / MCP `rt_capture_preview` 新增 `quality`（`true` = 项目的成片画质），结果与成片逐字节相同。
  - **舞台**：新灯光类型 `light_hemisphere`（天空色 + 地面色）；灯光 `decay`、`shadow`（bias、normalBias、radius、mapSize、阴影相机）随项目保存；环境新增 `light_image`（只用作环境光的等距柱状图）和 `background_intensity`；`.hdr` 环境图（three.js `HDRLoader`，已加入两套 vendor）。无头出片等环境图加载完再画第 0 帧。
  - **Three.js 导入**：新项目（`mode: replace`）默认用物理光照、强度原样（`lighting: legacy` 换算到旧式光照，`add` 模式默认）；导入的模型保留原材质和阴影标记（不再套用 FBX 的材质升级）；没命名的物体按几何体命名；灯光沿用原场景的阴影参数。
  - 实测：旧项目画面不变：6 个基线场景 2934 张图逐像素一致；u2、环境、材质、体检、新建、无界面工作室、画质、路径追踪、运镜、批量、归档、布局检查全部通过。
- **导入 Three.js 场景**（内核，独立版和 ComfyUI 的 3D Stage 都生效）：能读 three.js 自己写的场景文件——threejs.org/editor 的 Export Scene / Export Object、`Object3D.toJSON()` 的输出、three.js 编辑器的项目文件 `app.json`。
  - `rt_vp/threejs_import.py`：每个顶层物体存成一个自包含的 Three.js JSON（`input/3d_assets/threejs/<名字>/`，外部贴图内嵌为 data URL），世界变换变成物体的位置 / 角度 / 缩放；透视相机变成相机 + 一个 Shot Edit 镜头（zoom 折算进 fov，保留 roll）；点光 / 聚光 / 平行光 / 环境光 / 半球光变成舞台灯光（强度从 three.js 物理光照换算到舞台的旧式光照，`legacy_lights` 用于 r155 以前的场景）；背景色和雾变成 `set_environment`；物体 `userData.prompt` / `description` 作为物体描述。嵌在模型里的灯光和相机单独导入。不导入：编辑器脚本、面光源、正交相机、背景 / 环境贴图（都会给出提示）。
  - 编辑器：`.json` 模型用 `THREE.ObjectLoader` 读取；把 `.json` 场景文件拖进视口或用“导入”选择，会整场导入到当前舞台。
  - 接口 `POST /rt_3d_vp/import/threejs`（`path` 或 `content`，`mode: add|replace`，`dry_run`）；MCP `rt_import_threejs`；`rtvp import 场景.json` 在正在运行的工作室里建成新项目。`add` 模式全部是 upsert，重复导入同一个文件只会更新。
  - **修复：聚光灯和平行光的朝向会保存了**：`look_at` 以前只在当前会话有效，项目重新打开后都指向原点。现在写进灯光的 `targetPos`，打开项目时恢复（智能体加的灯和导入的灯都受益）。
  - 测试：`tests/regress/threejs_import_check.py`（15 项：接口、几何包围盒与 three.js 一致、贴图、相机朝向 / roll / zoom、灯光目标、环境、保存后重新打开、重复导入、app.json）。夹具由 `tests/regress/fixtures/threejs/gen_fixture.mjs` 用 three.js r187 生成。
- **多 Agent：Codex 接入，RT 监视器按 Agent 收发**：监视器去掉“对 Claude 说”，侧栏和输入栏可选 Claude / Codex；消息带收件人 `to`，已读标记、结果卡片、在线状态按 Agent 分开（升级前的旧消息算 Claude 的）。MCP 身份取 `RTVP_AGENT`，否则取 MCP 客户端名；`rt_ctl.py --agent`，`hook --format claude|codex`。`tools/setup_agent_hosts.py` 一键注册到 Codex；规则在 `skills/rt-3d-vp/SKILL.md`；部署方案见 `docs/AGENT_HOSTS.md`。
- **一键启动**：`rtvp studio`。工作室已经开着时，只打开页面；没开时，启动它并打开最近的项目。`--make-shortcut` 在 Linux 的桌面和应用菜单生成启动图标。工作室收到 SIGTERM 或 SIGHUP（比如关掉终端窗口）时，和按 Ctrl+C 一样会释放项目的编辑锁。
- **只在对话里用：无界面工作室 + RT 监视器**：
  - **监视器进内核**（`rt_vp/review.py`）：两边都有 `/rt_3d_vp/monitor`。独立版的“工作流”是当前项目，项目镜头归档里的出片（独立版和 ComfyUI）、生成、成片和预览都是监视器条目。新增 `/rt_3d_vp/review/file`（两边通用，限定在数据目录内）。监视器新增“出片”筛选，条目显示镜头、出处、模型、通道和对比页链接；独立版隐藏 ComfyUI 队列。
  - **无界面工作室**：`rtvp studio --headless` / `rtvp serve --headless`。后台隐藏编辑器自动启动，智能体照常操作；打开界面时后台先同步、保存再退出，界面接手（指令只发给可见页面）；界面关掉后几秒内后台编辑器自动回来。MCP `rt_studio_ui` 在用户浏览器里打开界面。
  - **反馈叫醒智能体**：`rt_ctl.py watch` 在两边都可用；新增 `rt_ctl.py hook`（Claude Code 提示词钩子：把未读的监视器反馈带进下一条消息，没有时不输出）。监视器开着时，`rt_capture_preview` 不把预览图贴进对话（`inline=true` 可强制）。
  - `rtvp monitor`：用 Chrome 应用模式把监视器开成独立小窗口。
  - 测试：`tests/regress/headless_studio_check.py`（16 项：无界面编辑、交接、恢复、监视器条目和反馈、watch 唤醒、提示词钩子、预览不进对话、ComfyUI 监视器）。
- **视图划分按钮**（编辑器内核，独立版和 ComfyUI 的 3D Stage 都生效）：原来的“左右分屏”按钮改为两分屏切换：点一下左右分屏，再点一下上下分屏（上 Top / 下 Front），可以来回切换，图标随方向变化。原来的“上下分屏”按钮改为**三分屏**（新布局 `tri`）：左半边是整列高的 Top 视图，右半边上下各一个，上面 Camera、下面 Orbit。两条分隔条都能拖动，右侧那条只调整右半边的上下比例。布局随场景保存；指令 `set_viewport` 的 `layout` 增加 `tri`。测试：`tests/regress/layout_check.py`（加 `--comfy` 时也会检查 ComfyUI 节点里的编辑器）。
- **修复：工作室“新建”后场景不变**：新项目的场景是空的，编辑器收到空场景会直接忽略，继续显示原来的场景。现在遇到空场景时，工作室会重新载入编辑器，得到和首次启动一样的空白场景（按钮、智能体新建、打开空项目都适用）。测试：`tests/regress/studio_new_check.py`（4 项）。

## [0.8.2] - 2026-11-24 - 一个内核两个宿主 + 项目关联和烘焙 + 按镜头归档 + 全片和拼接 + 环境和材质 + 运镜面板 + rtvp 命令和自检

独立工作室负责搭场景和代码出片，ComfyUI 负责生成和精修，两边共用一个内核和同一个项目文件。0.8.1 的“薄壳”重构也合并在这个版本里（见下面的“重构”）。从 0.8.0 升级：重启 ComfyUI 和独立工作室，浏览器强制刷新一次；想用 `rtvp` 命令，在 ComfyUI 目录运行 `venv/bin/pip install -e custom_nodes/RT_3D_VP_Studio`。


### 新增：智能体通道（都在内核里，两个宿主共用）
- **精简的舞台视图**（`rt_vp/agent_view.py`）：`/rt_3d_vp/live_state?detail=summary`、`live_command` 的 `detail=summary`。一个 156 个物体的场景，MCP `rt_inspect_stage` 从约 125 KB 降到 14 KB：各类型计数、每个物体一行（id、类型、位置，路径 / 关键帧 / 灯光 / 模型只在有时出现）、相机、曲线（不含控制点）、镜头（提示词截到 200 字）、图层（成员数）。`query`（id 或名字的一部分）和 `ids` 缩小范围，`ids` 的完整信息放在 `details`。`rt_apply_stage_ops` 只回显被改动的物体（约 1 KB），`rt_capture_preview` 只返回文件路径（约 1 KB）和图片。`detail=full` 和不带参数的旧客户端（`rt_ctl.py`）不变。MCP 输出改为紧凑 JSON。
- **连接目标**（`rt_vp/agent_route.py`，MCP 和 `rt_ctl.py` 共用）：独立工作室有页面开着时优先连工作室，否则 ComfyUI 优先、工作室兜底。以前一启动 ComfyUI，智能体就悄悄从工作室跳到了 ComfyUI 的舞台。`RTVP_MCP_TARGET=studio|comfyui` 或设置 `COMFYUI_URL` 可固定一边。只属于工作室的接口（出片、导出）和任务查询会自动再问另一边。每个返回都带 `_host`，写明连的是哪边。
- **自动加载密钥文件**（`rt_vp/keys.py`）：两个宿主启动时读取 `~/.config/rtvp/keys.env`（`RTVP_KEYS_FILE` 可改路径，`off` 关闭）。环境里已有的变量优先；只接受像密钥的变量名（`*_KEY`、`*_TOKEN`、`*_SECRET`、`RTVP_*`、`AGNES_*`、`FAL_*`、`OPENAI_*`），`PATH`、`LD_PRELOAD` 之类一律忽略；文件对组或其他人可写时拒绝读取；日志和接口只报变量名，不报值。以前工作室只有在同一终端先 `source` 过才有 Agnes 的 key。`/rt_3d_vp/gen/models` 返回 `keys_file`（只有名字）。
- **从工作室启动 ComfyUI**（`rt_vp/comfy_launcher.py`）：顶栏显示 ComfyUI 状态（未运行 / 启动中 / 运行中），一键启动你的 `run_gpu.sh`（或 `RTVP_COMFY_LAUNCH`），日志在 `user/rtvp_logs/`；只停止从这里启动的那个。接口 `GET /rt_3d_vp/standalone/comfy/status`、`POST .../comfy/launch`、`POST .../comfy/stop`；命令行 `rtvp.py comfy start|status`。
- **S1：同一个项目，两边轮流编辑**（`rt_vp/project_link.py`、`web/js/project_link_client.js`，说明见 `docs/COMFY_ROUNDTRIP.md` 第 3 节）：场景带 `meta.rtvp_project = {file, revision}`，项目文件是唯一的权威版本。编辑锁有租期（20 秒），只有持锁的一边能写，写入时核对版本号。另一边只读，每 5 秒跟随一次文件的新版本，任何一边都可以“接管”。ComfyUI 3D Stage 节点顶部新增原生控件：关联项目 / 用当前场景新建 / 解除关联、接管、在独立工作室打开。工作室有页面开着时持锁，被接管后显示只读提示条，对方释放后自动拿回锁；`/studio?project=<文件>` 直接打开项目。ComfyUI 执行时，项目文件比节点缓存新就用文件出片。编辑器导出场景时保留关联标记。测试 `tests/comfy/s1_link_check.py`（19 项）；`m5_check` 改为忽略关联标记后比较，并新增一项检查（16 项）。
- **S3：按镜头归档和对比页**（`rt_vp/shot_archive.py`）：一个镜头（Shots out 的一个相机组）的所有输出放在 `output/rtvp/<项目>/<相机>/`：独立版出片（`standalone/`，`rtvp.py render` 和工作室默认都写到这里）、ComfyUI 🎬Shots out（新增原生开关 `archive`，从工作室导出的工作流默认打开）、由这些版本生成的结果（登记在 `takes.json`，文件留在 `rtvp_gen` 缓存里）。`compare.html` 是一个自带数据的对比页：A/B 滑块或并排，可以按通道和帧对比，下方列出所有版本。3D Stage 的输出保留 `meta.rtvp_project`，所以 ComfyUI 的版本会进同一个项目文件夹。接口：`/rt_3d_vp/archive/shots|takes`、`/rt_3d_vp/output/<路径>`（只开放 `rtvp/` 和 `rtvp_gen/`）。
- **工作室生成面板**：顶栏“生成”。选镜头和它的一次出片，选模型和方式（图生图 / 首尾帧视频 / 图生视频），用不了的模型不可选，并注明托管、付费、需要 ComfyUI。上传确认和费用确认在页面里问用户，同意后才提交。生成过程中显示进度，完成后显示图片或视频，以及对比页链接。
- **场景体检**（`rt_vp/scene_lint.py`）：物体 id 重复、路径 / 镜头相机 / 模型文件缺失、没有灯、镜头超出时间线或结束不大于开始、镜头重名、提示词写了运镜但相机不动（路径、关键帧、Camera Control 运镜包都算运动）、没绑定的曲线、来自 ComfyUI 的运镜包。接口 `GET|POST /rt_3d_vp/scene/lint`，MCP `rt_lint_stage`，`rt_ctl.py lint`；工作室顶栏“体检”，渲染面板里显示一行摘要。
- **全部镜头和拼接成片**（`rt_vp/batch.py`）：`rtvp render --all` / 工作室“全部镜头” / MCP `rt_render_shot shot='all'`。先把全片（All Cameras，按 Shot Edit 顺序接好）渲染进 `_edit` 镜头文件夹，附上 `edit.json`、`edit.edl`（CMX3600，每个镜头一个切点）；然后每个镜头再单独出一版。`rtvp stitch` / 工作室“拼接成片” / MCP `rt_stitch_film`：按切点顺序取每个镜头最新的生成视频（或渲染预览），统一尺寸、帧率、AAC 立体声后拼接成 `film.mp4`，并列进全片的对比页。工作室的长渲染改为轮询渲染任务。
- **环境**（`web/js/environment.js`）：场景字段 `environment`，包含背景（工作室 / 纯色 / 程序天空 / 图片）、天空预设（白天 / 黄昏 / 阴天 / 夜晚，太阳方向可跟随平行光）、PBR 环境光，以及雾（工作室 / 无 / 指数 / 线性，颜色自动取地平线）。程序天空是一张确定的等距柱状贴图，同时用作背景、环境光和路径追踪的环境。不设置时和以前逐位相同；数据通道不受影响。编辑器工具栏新增“环境”下拉框；智能体指令 `set_environment`。体检：开着环境光的天空或图片算作光源。
- **材质预设**（`web/js/materials.js`）：物体字段 `material`（预设或粗糙度、金属度、自发光、透明度），共 12 个预设。检视面板新增“材质”下拉框；指令 `set_material`（按 `ids` 或 `match` 批量设置）、`add_object material`、`list_assets`；MCP `rt_list_assets`（简模、材质、环境、`input/3d_assets` 文件），接口 `GET /rt_3d_vp/assets/files`。去掉材质会逐像素恢复原样；数据通道不变。
- 测试：`tests/regress/batch_check.py`（10 项）、`environment_check.py`（9 项）、`material_check.py`（6 项）、`lint_check.py`（16 项）。
- 测试：`tests/regress/archive_check.py`（13 项，含真实 ComfyUI 的 Shots out 版本）、`tests/regress/gen_panel_check.py`（6 项，通过 CDP 驱动真实工作室页面）、`tests/regress/lint_check.py`（15 项）；`agent_check` 增加 `rt_lint_stage`（14 项）。
- 测试：`tests/agent/agent_check.py`（13 项，自己起工作室并用无头 Chrome 当编辑器）、`tests/gen/keys_check.py`（9 项，用临时文件和假值）。

### 新增：第四批（安装、自检、跨平台、示例、烘焙、运镜面板）
- **`rtvp` 命令**：`pyproject.toml` 增加 build-system 和三个命令：`rtvp`、`rtvp-mcp`、`rtvp-ctl`；安装包名 `rt3dvp`（就是这个插件文件夹）。以 `rt3dvp` 导入时按独立版处理，不登记节点。数据目录依次取：`RT_VP_DATA_DIR` → 所在 ComfyUI → `RTVP_COMFY_ROOT` → `~/rtvp_data`。
- **`rtvp doctor`**（`rt_vp/doctor.py`）：检查 Python 依赖、three.js 文件校验、数据目录、Chrome 和显卡、ffmpeg、密钥文件（只列名字）、生成模型、ComfyUI 和插件版本、工作室、MCP，每项附修复方法。`--render` 实际试渲染并报告 WebGL 渲染器；`GET /rt_3d_vp/doctor`；MCP `rt_doctor`。无头渲染结果新增 `gl_renderer`。
- **跨平台**（`rt_vp/platform_util.py`）：ffmpeg / ffprobe 查找（含 `RT_VP_FFMPEG`、imageio-ffmpeg）；各系统的 Chrome / Edge 位置；ANGLE 后端（Linux EGL / Windows D3D11 / macOS Metal）和高性能显卡开关；进程组的启动和结束（Windows 用 `taskkill /T`）；Windows 的 ComfyUI 启动方式（便携版 bat、python_embeded、venv）；密钥文件权限检查在 Windows 跳过；Windows 控制台输出中文不再报错。只在 Linux 实测过。
- **示例项目**（`samples/`、`rt_vp/samples.py`、`tools/make_samples.py`）：快速上手、沙漠、客厅、赛博夜景，都由智能体指令搭成。`rtvp samples [名字]`、`GET /rt_3d_vp/samples`、`POST /rt_3d_vp/samples/copy`、MCP `rt_samples`、工作室“打开”列表底部的示例区。另有 `docs/QUICKSTART.md`（10 分钟上手）。
- **S2 烘焙**（`rt_vp/bake.py`，说明见 `docs/COMFY_ROUNDTRIP.md` 第 3b 节）：把 ComfyUI 节点图带给 3D Stage 的内容（stage_in 的物体和相机、外接模型、上游镜头、Camera Control / Curves 运镜、Time Set）转成带来源标记的普通数据。3D Stage 节点会记住上次执行的 `stage_out`，节点上的“在独立工作室打开”依次保存、烘焙、交锁，再打开工作室；工作室打开项目时也会自动烘焙。回到 ComfyUI 时，输入还连着的以上游为准，不会重复（内核和编辑器都按来源标记替换）。新增接口 `POST /rt_3d_vp/project/link/bake`，体检新增 `baked_items` 和 `upstream_unbaked`。
- **S4 运镜面板**（`web/js/motion_panel.js`）：选中相机后，检视面板有“运镜”一栏，提供和 Camera Control 相同的 18 种运镜脚本，以及强度、速度、目标物体。数据包存在镜头里（端口 `studio_motion`），两边出片一致。指令 `set_shot_motion`；体检不再把工作室运镜当成“只能在 ComfyUI 里改”。
- **修复**：智能体添加灯光时不写颜色，默认成了物体的青色 `#38bdf8`（视口和出片都是青光），改为和工具栏加灯一致的暖白（环境光为白色）。
- 测试：`tests/comfy/s2_bake_check.py`（14 项）、`tests/regress/motion_check.py`（8 项），`s1_link_check.py` 增加交接按钮检查（20 项）。

### 重构（出片、接口、行为都不变）
- **舞台场景管线进内核**：`build_stage`（去棚灯、图层过滤、Camera Control 控制包、all_* 列表）、场景解包、素材导入原样搬进 `rt_vp/stage.py`（`StageBuilder`）。ComfyUI 的 🏛️3D Stage 节点直接继承它，独立版出片前调用 `stage.build_stage`。
- **Shots out 渲染协议进内核**：渲染结果的收发、通道和图层 mask 工具、画质解析、帧解码、camera_data 都搬进 `rt_vp/shots.py`；新增 `parse_shots_config`、`apply_linked_slots`、`build_render_request`。🎬Shots out 节点和独立版（`rtvp.py render`、工作室“渲染镜头”）改为调用同一组函数，以前是各写一份。
- **独立版只加载内核**：`RT_VP_STANDALONE=1` 时 `__init__.py` 不登记节点、不导入 `nodes.py`；音频分离、视频运镜求解这两个只服务于节点界面的接口改为调用时才导入。`nodes.py` 从 4,672 行减到约 3,400 行，旧名字都从内核再导出，外部引用不受影响。
- **宿主桥合一**：新增 `web/js/host_bridge.js`，ComfyUI 宿主（`rt_3d_vp_studio.js`）和独立宿主（`standalone_host.js`）用同一份代码上报舞台状态和指令结果。
- 架构说明见 `STANDALONE.md` 的“架构”一节。

### 验证
- 改动前（v0.8.0）后的 Shots out 渲染请求逐字段相同：单镜头、两个镜头 + object mask + 画质、已连接端口标记、旧格式配置 4 种配置；6 个 golden 场景的 `build_stage` 输出、镜头提示词、camera_data 完全相同。独立版请求只差在分组格式和 Shots out 对齐（`mask_linked`、`pass_params` 默认值、预设名先展开）。
- 回归 6/6 逐位相同；`quality_settings_check` 8/8（真实 ComfyUI 两个镜头组 vs 独立版逐像素相同）；`m5_check` 15/15；`gen_check` 65/65；`pathtrace_check` 6/6。
- 智能体实时通道：独立工作室和 ComfyUI 里分别用 `rt_ctl.py` 读状态、加物体、下发 Shots out 配置（ComfyUI）/ 正确跳过节点图指令（独立版）、截预览，全部正常。

## [0.8.0] - 2026-11-23 - 独立版 + three.js r187 + 生成接口 + ComfyUI 往返 + 电影色彩 + 路径追踪 + 成片设置

本版包含 M1a 独立渲染、M1b 独立工作室、M2 成片画质、M3 生成接口、M4 云端与预算、M5 ComfyUI 往返、U0–U4 three.js 升级到 r187.0、U5a 电影色彩、U5b 路径追踪，以及下面的成片设置整理。手动测试步骤见 `docs/MANUAL_TEST_STANDALONE.md`。

### 新增：成片设置（`web/js/render_settings.js`，`docs/U5_PLAN.md`）
- 独立工作室的渲染面板和 ComfyUI 🎬Shots out 共用同一套设置，四项互不重叠：
  - 渲染：光栅（抗锯齿 1×–4×）/ 路径追踪（采样数）；
  - 效果：运动模糊、景深（光圈）、天空光；
  - 色彩：原样 / Neutral / AgX / ACES，加曝光（自动或 EV）；路径追踪没有“原样”；
  - 预设（草稿、高、电影、胶片、路径追踪）只是一键填好上面几项，改动后显示为“自定义”。五个预设的出片和以前逐字节相同。
- 去掉了旧“画质”“色彩”两个下拉框的隐藏行为：草稿加色彩会悄悄加 2× 超采样；某些组合下曝光被忽略；两个路径追踪入口的默认色彩不同。
- **Shots out 每个镜头一套**：每个 `Camera` 组下面有原生控件（`quality`、`render`、`ssaa` / `samples`、`motion_blur`、`dof` / `f_stop`、`sky_light`、`color`、`exposure`），存在 `groups[i].quality`；新加的镜头组也有自己的一套。顶层 `quality` 是默认值，也接受预设名。
- 带路径追踪的 Shots out 请求自动改用后台无头 Chrome 在独显上渲染，不再占用编辑器标签页。
- 智能体：`configure_shots_out` 的 `quality`（单镜头写法设到该镜头）和 `groups[i].quality`；M5 导出（命令行 `--quality`、工作室面板、MCP `rt_open_in_comfyui`）会把设置带进导出的 Shots out。
- 工作室面板的设置会记在浏览器里，刷新后还在。

### 新增：MCP 长任务
- `rt_generate`、`rt_render_shot` 最多等 45 秒（`RTVP_MCP_MAX_WAIT`，上限 50），没做完就返回 `status: running` 和 `job_id`，之后用 `rt_gen_job` / `rt_render_shot(job_id=...)` 轮询。以前 MCP 客户端 60 秒超时后连任务编号都拿不到。
- 独立工作室的渲染接口支持 `wait`，新增 `GET /rt_3d_vp/standalone/render_job?id=`；不带 `wait` 时仍然同步等待（工作室页面、`rt_ctl.py render`）。

### 修复
- 带色彩（线性光照）的光栅成片会随所选数据通道变化：每个镜头先测 depth 范围时场景挂着深度材质，线性化发生在切回成片材质之前。g5 在固定曝光下只出 shader 和 shader + depth 最大相差 106 级。现在两者逐像素相同，只出 shader 的结果和以前一样。
- ComfyUI 经典画布里，Shots out 节点顶部残留一个显示默认配置的文本框。

### 测试
- 新增 `tests/regress/quality_settings_check.py`（8 项，含真实 ComfyUI 里两个镜头组和 `rtvp.py render` 逐像素对比）；`gen_check` 增加渲染任务和等待上限检查。
- 回归 6/6 逐位相同；`pathtrace_check` 6/6；`m5_check` 15/15；`gen_check` 全部通过。

### 新增（U5b，`docs/U5_PLAN.md`）
- **路径追踪出最终帧**：
  - `quality.pathtrace = {samples, bounces, denoise}`，或预设 `pathtrace`；命令行 `--pathtrace [N]`，工作室里勾选“路径追踪”。
  - 使用 three-gpu-pathtracer 0.0.28 和 three-mesh-bvh 0.9.18（固定版本、完整性校验，按需加载），需要 r187 以上。
  - 只作用于 shader 通道，自动走线性光照和色调映射；可以和运动模糊、景深、天空光一起使用。
  - 960×540、256 采样，在 RTX 4090 上每帧约 1–1.5 秒。
  - 可复现：两个独立进程的结果逐字节相同。无偏：64 采样的平均亮度和 1024 采样相差 0.06%。
  - 渲染后场景完全恢复，包括颜色、强度、可见性、几何分组和 UUID。
- **无头渲染选择显卡**：`RT_VP_CHROME_GL=discrete`。带路径追踪的请求自动使用 NVIDIA 显卡，原先默认用的是 Intel 核显。
- 测试 `tests/regress/pathtrace_check.py`（6 项）；`cdp_smoke.py --eval-timeout`；命令行的 `--quality` 也接受 JSON 对象。

### 修复
- 无头渲染时，页面报出的 JavaScript 错误不再被当成 GPU 问题反复换模式重试，而是直接返回原始错误。

### 新增（U5a，`docs/U5_PLAN.md`）
- **电影色彩** `quality.color = {mode: neutral|agx|aces, exposure: auto|EV}`，只作用于 shader 通道：
  - 线性光照：渲染期间把材质、灯光、背景色转成线性值，渲染后完全恢复；
  - 色调映射：三种曲线和 three.js r187 在 GPU 上的输出完全一致；
  - sRGB 输出；
  - 自动曝光：每个镜头测一次，范围 ±2 EV。
- 新增预设 `film`（电影档 + AgX）；命令行 `--color`、`--exposure`；工作室渲染面板新增“色彩”“曝光”。
- 默认出片和数据通道都不变（回归 6/6）。
- U5b 路径追踪的可行性试验、U5c WebGPU 的评估结论见 `docs/U5_PLAN.md`。

### 新增（M5，`docs/COMFY_ROUNDTRIP.md`）
- **导出到 ComfyUI**：项目或镜头可以导出为普通的 ComfyUI 工作流，按 `gen` 分四种：
  - `none`：Time Set + 3D Stage + Shots out + 保存；
  - `i2i`：渲染首帧 + Krea-2 图生图；
  - `flf2v`：Krea-2 处理首尾帧 + MiniMax H3 视频；
  - `h3`：渲染帧直接进 H3。
  节点图和 `rtvp.py generate` 相同，按目标 ComfyUI 的 `/object_info` 生成界面格式；渲染、关键帧、视频各占一个分组。
- **入口**：
  - 命令行：`rtvp.py comfy-export ... [--send]`；
  - 独立工作室“渲染镜头”面板里的“在 ComfyUI 中打开”；
  - 接口 `POST /rt_3d_vp/standalone/comfy_export`；
  - MCP `rt_open_in_comfyui`。
  `--send` 会把工作流放进 ComfyUI 的工作流列表，不会自动运行。
- **导入**：`rtvp.py import 工作流.json` 把 3D Stage 节点里的场景存成 `.rtvp.json` 项目。
- **测试**：
  - `tests/comfy/frontend_roundtrip.py`：在真实 ComfyUI 前端加载导出的工作流，转回 API 格式逐项对照；
  - `tests/comfy/m5_check.py`：往返、发送、工作室、MCP、按钮。

### 新增（M4，`docs/GENERATION.md`）
- **fal 后端**：一个 `FAL_KEY` 覆盖开放权重和闭源模型：`fal:flux-dev`、`fal:ltx-2.3`、`fal:minimax-h3`、`fal:wan-3.0`、`fal:kling-o3`、`fal:veo3.1-flf`、`fal:seedance-2.0`。
  - 本地帧经 fal 存储上传，1 天后过期；查询状态和取结果都用 fal 返回的地址。
  - 时长和分辨率自动对齐到各模型支持的档位；音频默认关闭。
- **账户额度**：每日 / 每月上限（`rtvp.py budget --daily/--monthly`，或 `RTVP_BUDGET_*_USD`）。付费请求发出前先在台账 `ledger.jsonl` 里预留，结束后结算。超额返回 `budget_exceeded`。
- **只读查询**：`GET /rt_3d_vp/gen/budget`、MCP `rt_gen_budget`。额度只能由用户在命令行修改。
- 命中缓存的结果最先返回，不需要上传确认也不花钱。
- 测试新增 `tests/gen/m4_checks.py`（假 fal 服务器和台账），合计 56 项。

### 新增（M3 生成接口，`docs/GENERATION.md`）
- **镜头任务** `rtvp-shot-task/1`：所有生成后端统一使用的中间格式。可以从渲染目录自动生成：尺寸、fps、时长、首尾帧和镜头描述都取自渲染结果。
- **后端**：
  - `mock:passthrough`：零成本，结果固定，用来测试流程；
  - 本地 ComfyUI 引擎：`comfyui:krea2-turbo`（t2i / i2i），`comfyui:minimax-h3-flf2v`（t2v / i2v / flf2v，QuantFunc int4 或核心节点 int8 + LoRA，自动选择）；
  - 托管：Agnes（`agnes-image-2.1-flash`、`agnes-video-2.5`），以及任意 OpenAI 兼容的出图接口。
- **闸门**：
  - 托管模型上传本地图片前必须确认；
  - 有费用的模型必须给出预算上限（按标价预估）；
  - 只接受 URL 的输入不能传本地文件；
  - 通过 HTTP 接口调用时，输入文件必须位于宿主的数据目录内。
- **缓存和记录**：结果按任务内容和输入文件字节的哈希缓存；每个结果都写 `generation.json`，记录模型、许可证提醒、输入 sha256、是否上传、预估费用、服务方 id 和耗时。
- **入口**：
  - 命令行：`rtvp.py models`、`rtvp.py generate`；
  - HTTP（两种宿主共用）：`/rt_3d_vp/gen/models|submit|job`；
  - MCP：`rt_list_gen_models`、`rt_generate`、`rt_gen_job`。
- 托管服务出的图会缩放裁切成请求的尺寸并转成 RGB（`image.png`），原图另存为 `image_native.*`。Agnes 实测：请求 1024×576，返回 1312×736 RGBA。
- 测试 `tests/gen/gen_check.py`，共 46 项，不需要 GPU、网络或 API key。

### 修复
- ComfyUI 宿主的输出目录改为 ComfyUI 实际配置的目录（`--output-directory`）；默认配置下和以前相同。

### 变更
- **three.js 升级到 r187.0（最新版），删除 r128（升级 U4）**：
  - 默认 r187.0；r186.1 作为回退开关再保留一个版本（`?three=r186`、`localStorage.rt_vp_three = "r186"`、`RT_VP_THREE=r186`、`rtvp.py --three r186`）。出片和 r186 一致：数据通道逐像素相同，shader 通道 ≥ 70.6 dB。
  - 兼容层适配 r187 改写过的物理材质直接光照代码（两种写法都识别，必须恰好匹配一次）。
  - 删除 r128：`web/vendor/`、加载器里的 CDN 下载和 r128 分支、`POST /rt_3d_vp/cache_vendor` 路由、`baseline_r128`。请求 `?three=r128` 时给出警告并加载默认版本。
  - 插件启动时改为静默校验 `vendor_modules/` 的 sha256，缺失或被改动的文件从固定版本的 npm tarball 补回；不再从 CDN 下载任何脚本。
  - 修复：ComfyUI 主页面启动时的 5 条 `[vite:preloadError] THREE is not defined`（来自已删除的 r128 脚本）。
  - 回归基线改为 r187 采集；r186 基线保留为 `baseline_r186`。`u2_editor_check.py` 可比较任意两个版本（默认 r186,r187）。
- **默认 three.js 改为 r186.1（升级 U3）**：经兼容层（`three_compat.js`）渲染，Shots out 和独立出片与 r128 时的成片一致（升级验收标准见 `docs/THREEJS_UPGRADE.md` §5；隔离 ComfyUI 实例中 Shots out 与新基线逐像素一致）。
  - r128 作为回退开关再保留一个版本：`?three=r128`、`localStorage.rt_vp_three = "r128"`、`RT_VP_THREE=r128`、`rtvp.py --three r128`。
  - 回归基线改为 r186 采集；原 r128 基线保留为 `tests/regress/captures/baseline_r128`。

### 新增
- **three.js 升级 U0（预览，默认仍为 r128）**：
  - r186.1 的 ES 模块放在 `vendor_modules/`，经 npm 完整性校验，通过 `/rt_3d_vp/vendor/` 路由提供（不放在 `web/` 里，因为 ComfyUI 会自动导入其中的脚本）。
  - 切换方式：`?three=r186`、`localStorage.rt_vp_three`、`RT_VP_THREE`、`rtvp.py --three`、`regress.py --three`。
  - 新增冒烟测试 `tests/regress/cdp_smoke.py`。
  - 详见 `docs/THREEJS_UPGRADE.md`。
- **three.js 升级 U1（兼容层，默认仍为 r128）**：
  - `web/js/three_compat.js` 让 r186 的出片和 r128 一致：关闭色彩管理并使用线性输出，`getHex` 截断，r128 灯光（×π、旧衰减公式、decay 默认 1），去掉 PBR 直接光照的能量项，包围框、阴影和废弃参数也按 r128 处理。
  - FBXLoader 补丁：恢复 FBX 正交相机；Z-up 自动旋转改为可开关。
  - 深度通道着色器替换加了断言。
  - 新增基线场景 g4 和 `regress.py upgrade-compare`。
- **three.js 升级 U2（编辑器全面回归）**：
  - 新增 `tests/regress/u2_editor_check.py`，对 r128 和 r186 跑同样的操作并逐项对比，共 20 项；新增基线场景 g5（灯光）、g6（贴图模型），以及搭建基线的 `make_golden_from_ops.py`。
  - 兼容层新增：关闭 r128 不认识的、会改变外观的 glTF 材质扩展。
  - 缩略图在兼容模式下保持 r128 的线性输出。
- **成片画质（M2）**：只作用于 shader 通道，数据通道保持精确；不指定时输出不变。
  - 预设：`draft`（= Shots out）、`high`（3× 超采样）、`cinema`（2× 超采样 + 8 子帧运动模糊）。
  - 可单独设置：超采样、运动模糊（按小数帧取子帧）、薄透镜景深（自动对焦到相机目标或对焦距离）、高光柔和压缩、程序天空环境光。
  - 采样在浮点缓冲中累积。
  - 用法：`rtvp.py render --quality ... --ssaa/--motion-blur/--dof/--sky`、工作室"渲染镜头"面板、MCP `rt_render_shot` 的 `quality`、Shots out 配置的 `quality` 字段。
  - 实现见 `web/js/render_quality.js`。
- **独立工作室**：`rtvp.py serve [项目 | 工作流] --open` 打开 `http://127.0.0.1:8199/studio`，其中就是 ComfyUI 节点里那个编辑器，外加一条顶栏：新建、打开、保存（Ctrl+S）、另存为、自动保存、Agent 通道状态、渲染镜头。
  - 项目文件 `<数据目录>/user/rtvp_projects/*.rtvp.json`，格式为 `rtvp-project/1`。
  - 实时指令通道：独立工作室通过 WebSocket 推送和 ComfyUI 同名的事件，所以 `rt_ctl.py` 和 MCP 工具不用改，直接可用。
  - 只在 ComfyUI 里才有意义的操作会返回 skipped，并附上原因。
  - 同时打开多个工作室页面时会提醒。
- MCP 工具 `rt_render_shot` 和 `rt_ctl.py render`：把独立工作室当前项目的一个镜头渲染成文件。
- MCP 和 `rt_ctl.py`：默认地址 `:8188` 连不上时，自动改连独立工作室 `:8199`（地址可用 `RT_VP_STANDALONE_URL` 修改；设置了 `COMFYUI_URL` 就固定用它）。
- `rtvp.py render` 和 `shots` 也接受 `.rtvp.json` 项目文件。
- **不启动 ComfyUI 也能出片**：新增 `rtvp.py render <工作流或场景.json>`，输出 6 个通道的 PNG 序列（深度为 16 位）、MP4 预览、`cameras.json`（OpenCV/GL 外参和内参）以及 `shot_spec.json`（中英文镜头描述）。输出和 ComfyUI 的 🎬Shots out 逐像素一致。说明见 `STANDALONE.md`。
- `rtvp.py shots`：列出场景里的镜头；`rtvp.py serve`：独立提供编辑器页面和接口（实时指令通道放在 M1b）。
- 回归测试 `tests/regress/`：基线场景、独立的测试服务器，以及 `capture` / `compare` 命令。

### 修复
- **Agent 的 `add_object` 传数字 `size` 会让整批操作作废**（"size is not iterable"，schema 写的却是数字）：现在数字按统一尺寸处理；schema 改为 `number|array`，MCP 和编辑器两侧的校验器都支持多选一类型（以前反而把能用的数组写法标为错误）。
- **`set_viewport` 的 `display_mode` 不生效**：分屏默认的 `shaded` 总会覆盖全局模式。现在只传 `display_mode` 时会同时设置所有分屏。另外补上了编辑器显示模式列表里漏掉的 `mask`（以前会退回 shaded）。
- **color 通道里模型零件的颜色改为按名字路径分配**：零件颜色不再受模型加载器的节点遍历顺序影响（three.js r148 起 glTF 节点顺序变了），r128 和 r186 下的颜色因此一致。**层级模型的 color 颜色会再变一次**，和上面的配色修复一起发布，之后固定不变。
- **按名字选择 FBX 相机时，会悄悄改用第一台相机**（r128 就有）：
  - 起因：FBX 模型被图层隐藏后，模型里的相机仍会保留（镜头用到它），但它失去了父节点，限定名就从 `test2.cam1` 变成了 `cam1`，Shots out 和 `rtvp` 按 `test2.cam1` 找不到。FBX 导入时用的还是冒号写法 `test2:cam1`，进一步加剧了不一致。
  - 修复：渲染器（`scene_io.js`）和 Python 侧（`nodes.py`）都会先查镜头数据里"限定名 → 相机 id"的对应关系，比较限定名时冒号视同点号。
  - 确实找不到相机时，仍会退回第一台相机，但**不再静默**：渲染结果写入 `encodings.camera_warnings`，ComfyUI 日志、`rtvp.py render`、工作室和 MCP 结果里都会显示警告。
- 独立工作室：`/studio` 重定向时保留查询参数（以前会丢掉 `?three=` 等参数）。
- **长时间无头渲染被误判失败、退回软件渲染**：以前 GPU 渲染必须在 120 秒内全部完成，否则就整段改用 SwiftShader 软件渲染重来（慢上百倍）。现在渲染页每 4 秒发一次心跳（`/rt_3d_vp/headless_heartbeat`），只有页面启动不了或心跳中断超过 90 秒才重试。总时长上限改为 6 小时（`RT_VP_HEADLESS_TIMEOUT`）。
- **color 通道配色不稳定，上报的颜色表和画面对不上**：
  - 颜色原来按物体加载完成的先后顺序分配。高斯泼溅和 FBX 是异步加载的，所以同一场景重复渲染时颜色可能变化。
  - 泼溅的颜色在缓存清空前就已分配，`color_map` 又是单独重新分配的，导致上报给 Agent、区域提示词和物体遮罩用的 `color_map` 和实际画面不一致。修复前，测试场景中只有 36%–78% 的画面颜色能在表里找到。
  - 现在按物体 id 的固定顺序一次性分配，渲染、泼溅和 `color_map` 共用同一份结果。新建骨骼角色的色相也从随机改为由 id 哈希决定。
  - **注意**：部分已有场景的 color 通道颜色会和之前不同，但从此固定不变。

- **无头渲染（API 排队、无浏览器、独立渲染）白等 90 秒**：只要场景里有高斯泼溅（即使文件都在），或者有任何模型加载失败，渲染都会先等满 90 秒的素材超时。原因是这两种情况都没有从"待加载列表"里移除登记。现在成功和失败都会统一清理；失败的素材不会反复重试，并会出现在渲染结果的 `missing_assets` 里，`rtvp.py render` 会打印警告。测试场景 g2 从约 96 秒降到 6.7 秒，画面不变。

### 调整
- 所有 `/rt_3d_vp/*` 接口从 `__init__.py` 移到 `rt_vp/server_core.py`，由 ComfyUI 和独立进程共用；ComfyUI 侧的路由和行为不变（已逐像素对比验证）。
- `rt_vp/headless.py` 的 `render_headless` 新增 `base_url` 参数。
- 环境变量 `RT_VP_STANDALONE=1` 会跳过 ComfyUI 路由注册（`rtvp.py` 自动设置）。

---

更早的版本（0.1–0.7.x）是未公开的开发版本，记录从略。
