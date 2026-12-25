# RT 3D VP Studio 独立运行（M1a + M1b）

不启动 ComfyUI，也能编辑 RT VP 场景、让 Claude 实时操作舞台，并把镜头渲染成各通道的图像序列和视频。渲染用的是插件自己的 three.js 代码，经无头 Chrome 执行，**输出和 ComfyUI 里 🎬Shots out 的结果逐像素一致**（验证方法见 `tests/regress/README.md`）。

第一次用，先看 `docs/QUICKSTART.md`（10 分钟上手：示例 → 改场景 → 出片 → 生成 → 和 ComfyUI 往返）。

## 安装：`rtvp` 命令（0.8.2）

- **和 ComfyUI 一起用（推荐）**：在 ComfyUI 目录里运行 `venv/bin/pip install -e custom_nodes/RT_3D_VP_Studio`。之后在任何目录都能用 `rtvp`（工作室和出片）、`rtvp-mcp`（MCP 服务）、`rtvp-ctl`（等同 `rt_ctl.py`）。插件照样作为 ComfyUI 节点加载，数据目录仍是这个 ComfyUI 的 `input/`、`output/`、`user/`。
- **不装 ComfyUI**：`pip install <插件文件夹>`（或打好的 wheel）。数据目录默认是 `~/rtvp_data`；设置 `RTVP_COMFY_ROOT=<某个 ComfyUI 目录>` 可以共用那个 ComfyUI 的文件夹。
- 不安装也行：`python rtvp.py …` 和以前一样能用。
- **插件放在 ComfyUI 外面（0.9.0）**：在插件文件夹运行 `python rtvp.py setup <ComfyUI 文件夹>`，记下 ComfyUI 和它的 Python（`rtvp_config.json`），把插件链接进 `custom_nodes`，写启动器 `rtvp.cmd` / `rtvp.sh`。详见 [`README.zh-CN.md`](README.zh-CN.md)“安装”。
- 安装包名是 `rt3dvp`（就是这个插件文件夹），包含编辑器网页、three.js 依赖和示例项目；不包含测试。
- 数据目录的顺序：`--data-dir` → `RT_VP_DATA_DIR` → 插件所在的 ComfyUI → `RTVP_COMFY_ROOT` → `rtvp setup` 记下的 ComfyUI → `~/rtvp_data`。打开项目文件夹后数据跟着项目走，“启动 ComfyUI”仍然用这个 ComfyUI。

## 环境检查：`rtvp doctor`（0.8.2）

`rtvp doctor` 逐项检查并给出修复方法：Python 和依赖、three.js 文件校验（只校验，不下载）、数据目录可写、Chrome 和显卡、ffmpeg / ffprobe、密钥文件（只列变量名）、可用的生成模型、ComfyUI 是否在运行以及两边插件版本是否一致、工作室、MCP 服务（并给出在 Claude Code 里注册的命令）。
- `--render`：实际渲染两帧，报告用的是显卡还是软件渲染，以及 WebGL 渲染器（显卡型号）。
- `--json`：机器可读。两个宿主都有 `GET /rt_3d_vp/doctor`；MCP 工具 `rt_doctor`。

## 示例项目（0.8.2）

`samples/` 里有四个示例：快速上手（两个镜头）、沙漠（升降大全景接低机位）、客厅（推镜和近景）、赛博城市夜景（俯冲）。它们都是用智能体指令搭出来的（`tools/make_samples.py`），所以也是“怎么用指令搭场景”的例子。
- `rtvp samples` 列出，`rtvp samples <名字>` 复制成新项目（不会覆盖已有项目）并打印操作步骤。
- 工作室顶栏“打开”的列表底部有“示例”，点一下就复制并打开。
- MCP：`rt_samples`（`key` 为空时列出；`open=true` 会替换工作室当前打开的项目）。

## 跨平台（0.8.2）

操作系统相关的处理都集中在 `rt_vp/platform_util.py`：

| | Linux | Windows | macOS |
|---|---|---|---|
| 无头渲染的图形后端 | ANGLE + EGL | ANGLE + D3D11 | ANGLE + Metal |
| 路径追踪用独立显卡 | 指定 NVIDIA 的 EGL（需要 `/usr/share/glvnd/egl_vendor.d/10_nvidia.json`） | Chrome 的 `--force_high_performance_gpu` | 同 Windows |
| 找 Chrome | PATH、`/opt/google/chrome`、snap、Playwright | Program Files / LocalAppData 里的 Chrome、Chromium、Edge | /Applications 和 ~/Applications 里的 Chrome、Chromium、Edge |
| 一键启动 ComfyUI | `run_gpu.sh` / `run.sh` / `venv` | 便携版的 `run_nvidia_gpu.bat`、`python_embeded`，或 `venv\Scripts\python.exe` | 同 Linux |
| ffmpeg | PATH；`RT_VP_FFMPEG` / `RT_VP_FFPROBE`；`pip install imageio-ffmpeg`（只有 ffmpeg，没有 ffprobe） | 同左 | 同左 |
| 密钥文件 | `~/.config/rtvp/keys.env`，组或其他用户可写时拒绝读取 | 同一路径（`%USERPROFILE%\.config\rtvp\keys.env`），不检查权限位 | 同 Linux |

**注意**：目前只在 Linux 上实测过；Windows 和 macOS 的分支按各平台的惯例写成，还没有在真机上跑过。在这两个系统上先跑一次 `rtvp doctor --render`。

## 环境要求

- Python 3.10+，装有 `aiohttp`、`numpy`、`Pillow`。ComfyUI 的 venv 里都有，不需要 torch。
- Chrome、Chromium 或 Edge。也可以用 `RT_VP_CHROME` 指定路径。
- ffmpeg：生成 MP4 和拼接成片时需要；没有的话只输出 PNG 序列。
- three.js：内置 r187.0（默认），以及作为回退保留一个版本的 r186.1，都带兼容层，出片和以前一致。回退方式：工作室页面地址加 `?three=r186`；无头出片用 `rtvp.py --three r186 ...` 或 `RT_VP_THREE=r186`。详见 `docs/THREEJS_UPGRADE.md`。

## 一键启动：`rtvp studio`

- `rtvp studio --headless`：不打开任何页面，只在后台跑（见上一节）。
- `rtvp studio`：工作室没开时，启动它、打开最近编辑的项目并打开浏览器页面；已经开着时，只打开页面，不会重复启动。可以在后面加项目路径，打开指定项目。
- `rtvp studio --make-shortcut`（Linux）：在应用菜单和桌面生成“RT 3D VP Studio”图标，双击就是 `rtvp studio`。会开一个终端窗口显示日志，关掉这个窗口就会停止工作室，并释放编辑锁。
- Windows / macOS：给 `"<python>" "<插件>/rtvp.py" studio` 建一个快捷方式即可（加 `--make-shortcut` 运行时会打印这条命令）。

## 只在对话里用：无界面工作室 + RT 监视器（0.8.2）

不打开工作室界面，只在和 Claude 的对话里干活；结果和反馈都在 RT 监视器里。

- **`rtvp studio --headless`**（或 `rtvp serve <项目> --headless`）：工作室在后台启动一个看不见的编辑器页面，Claude 的指令照常执行，项目照常自动保存。
- **随时打开界面**：浏览器打开 `http://127.0.0.1:8199/studio`、双击桌面图标，或在对话里说“打开工作室界面”（MCP `rt_studio_ui`）。后台编辑器会先把最后的修改同步并保存，然后退出，界面接手；指令改发给这个界面。关掉界面后，几秒内后台编辑器自动回来。不会丢修改，也不会两个编辑器同时干活。
- **RT 监视器**（两边都有，地址 `/rt_3d_vp/monitor`）：
  - 独立版里，一个项目一个监视器。这个项目所有镜头的每次出片（独立版代码出片、ComfyUI Shots out）、生成结果、拼接成片和舞台预览都会自动出现；可以按“出片 / 生成 / 舞台 / 保留 / 未看”筛选，A/B 对比，打开“这个镜头的所有版本”对比页。
  - 评分、保留 / 弃用、标签、在画面上画（画笔、镜头路径、圈选、运动箭头），以及在底部输入栏写给 Claude 的话，都会作为反馈交给 Claude；Claude 会自动收到“看反馈”，回复写在 Claude 自己的对话里（0.8.9 起监视器里没有回复卡片）。
  - 放在哪里：Claude 桌面应用的内置浏览器面板（Claude 可以直接帮你打开，和对话并排；视频能正常播放），或者 `rtvp monitor` 打开一个独立的小窗口（Chrome 应用模式，可放在副屏）。
- **反馈怎么到 Claude**：
  - Claude 在后台挂着 `rtvp-ctl watch`（`rt_ctl.py watch`）等你，你在监视器里写字、画、点按钮时它立即被唤醒，接着干活。
  - 兜底：Claude Code 的提示词钩子 `rt_ctl.py hook`。你在对话里发下一句话时，监视器里的未读反馈会自动带进来。
- **预览不进对话**：监视器开着时，`rt_capture_preview` 的预览图只放进监视器，不贴到对话里；Claude 需要自己看时会传 `inline=true`。

## 独立工作室：`rtvp.py serve`

```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py serve user/default/workflows/rt_test_view.json --node 1 --save-import --open
```

然后在浏览器里打开 `http://127.0.0.1:8199/studio`（加 `--open` 会自动打开）。

- **启动时打开什么**：
  - 一个项目文件（`.rtvp.json`）
  - 或者导入一个 ComfyUI 工作流或场景 JSON；`--save-import` 会把导入的内容立刻存成项目
  - 什么都不传，就从空白项目开始
- **顶栏功能**：新建、打开（列出项目文件夹里的项目）、保存（Ctrl+S）、另存为、自动保存开关、ComfyUI 状态、Agent 通道状态、体检、生成、渲染镜头。
- **项目文件**：保存在 `<数据目录>/user/rtvp_projects/<名称>.rtvp.json`，格式为 `rtvp-project/1`，里面是完整的场景文档。素材留在原位（`input/3d_assets` 等），不会复制。开启自动保存后，编辑器里的改动和 Agent 的操作都会在约 1 秒内写入文件。
- **渲染镜头**：选择镜头、宽度和通道（0.8.5 起默认只勾 shader）；镜头旁的“整段 / 单帧”（0.8.7）选单帧时只出“帧号”里写的帧（如 `0,50,100`，或 `first,mid,last`），PNG 按帧号命名、不出视频，命令行 `--frames`，结果是这个镜头的一个版本（见下面“按镜头归档”），输出内容和 `rtvp.py render` 相同。渲染完成后结果自动发送到 RT 监视器（0.8.9；ComfyUI 的 🎬Shots out 也一样）。面板里会显示一行体检结果。
- **生成**（0.8.2）：选镜头、选它的一次出片、选模型（图生图 / 首尾帧视频 / 图生视频），填提示词就能生成。托管模型要上传图片、付费模型要花钱时，页面会先弹窗问你，同意后才提交。生成结果显示在面板里，也会列进这个镜头的对比页。本地模型需要 ComfyUI 在运行（顶栏可以一键启动）。
- **体检**（0.8.2，`rt_vp/scene_lint.py`）：检查物体 id 重复、路径 / 相机 / 模型文件缺失、没有灯（工作室照明也关着，画面会很暗）、镜头超出时间线、镜头重名、提示词写了运镜但相机不动、没绑定的曲线、来自 ComfyUI Camera Control 的运镜包。MCP `rt_lint_stage`、`rt_ctl.py lint`、`/rt_3d_vp/scene/lint` 两个宿主都能用。
- **全部镜头和拼接成片**（0.8.2，`rt_vp/batch.py`）：
  - “渲染镜头”的镜头下拉框里有两项：“时间线 all camera”按时间线顺序把所有镜头接成一条全片（就是 Shots out 的 All Cameras），放在 `output/rtvp/<项目>/_edit/` 下，并附上切点清单 `edit.json` 和剪辑软件能导入的 `edit.edl`；“每个镜头 each camera”给每个镜头单独出一版，放进各自的镜头文件夹，方便逐个拿去生成。命令行 `rtvp.py render <文件> --all` 和 MCP `rt_render_shot shot='all'` 两样都出。
  - “生成”面板的“拼接成片”（命令行 `rtvp.py stitch <项目>`，MCP `rt_stitch_film`）：按全片的镜头顺序，取每个镜头最新的生成视频，统一尺寸、帧率和音轨（没声音的补静音）后接成 `film.mp4`，放在 `_edit/gen/` 下，也会列进全片的对比页。还没有生成视频的镜头会被跳过，并写明缺哪些。`--source standalone` 改为拼渲染预览。
- **环境：天空、背景和雾**（0.8.2，`web/js/environment.js`）：编辑器工具栏的“环境”下拉框有工作室（默认，和以前一样）、白天、黄昏、阴天、夜晚。天空是程序生成的，可以跟随场景里的平行光确定太阳方向；它同时用作可见背景和 PBR 环境光，路径追踪也会用它。雾的颜色自动取地平线的颜色。环境存在场景里（`environment` 字段），两边共用；只影响成片，color / depth / normal / mask 数据通道不变。智能体用 `set_environment`（预设或单项，比如只关掉雾）。`image` 背景可以用 `input/3d_assets` 里的等距柱状 JPG / PNG。
- **材质预设**（0.8.2，`web/js/materials.js`）：检视面板的“材质”有沙、岩石、混凝土、木头、布料、塑料、橡胶、喷漆金属、拉丝金属、镜面金属、玻璃、发光体。颜色仍然用物体自己的颜色，材质只改粗糙度、金属度、透明度和自发光；选“默认”会逐像素恢复原样。智能体用 `set_material`（`ids` 或 `match` 按名字批量设置，比如所有 `Rock_*` 设成岩石），或者在 `add_object` 时带上 `material`。
- **资产**：编辑器自带简模资产库（客厅、办公室、古建筑、赛博城市、废土、山川河流、森林、沙漠、荒原等整景，以及人、机甲、轿车比例尺），资产面板能列出 `input/3d_assets` 里的模型。MCP `rt_list_assets` 一次返回简模、材质预设、环境预设和这些文件。
- **按镜头归档**（0.8.2，S3，`rt_vp/shot_archive.py`）：一个镜头（Shots out 的一个相机组）的所有输出放在 `<数据目录>/output/rtvp/<项目>/<相机>/`：
  - `standalone/<时间>_<画质>/`：工作室和 `rtvp.py render` 的出片；
  - `comfy/<时间>/`：ComfyUI 🎬Shots out 打开 `archive` 后的输出（从工作室导出的工作流默认打开）；
  - 生成结果登记在同一个镜头里，文件留在 `output/rtvp_gen/` 的缓存中；
  - `shot.json`（镜头定义）、`takes.json`（所有版本）、`compare.html`（对比页：A/B 滑块或并排、按通道和帧对比，下方列出所有版本）。
  - 对比页可以直接双击打开，也可以通过 `/rt_3d_vp/output/rtvp/<项目>/<相机>/compare.html` 访问；这个接口只开放 `output/rtvp/` 和 `output/rtvp_gen/` 两个文件夹。
- **只开一个工作室页面**：多个页面会同时响应 Agent 指令，自动保存也会互相覆盖；检测到多个页面时会弹出提示。

### 让 Claude / Agent 操作

独立工作室通过 WebSocket 推送和 ComfyUI 相同名称的实时事件，所以 **`rt_ctl.py` 和 MCP 工具不用改，直接可用**：

- `rt_inspect_stage`、`rt_apply_stage_ops`、`rt_capture_preview` 照常使用。预览图保存在 `<数据目录>/output/rt_vp_live_preview/`。
- 新增 **`rt_render_shot`**（MCP）和 **`rt_ctl.py render`**：把当前项目的某个镜头渲染成文件，返回输出目录、镜头描述和缺失的素材。
- 只在 ComfyUI 里才有意义的操作（`configure_shots_out`、`queue_comfy_workflow`、`focus_node`、增删节点图等）会返回 `skipped`，并附上原因。
- **地址**（0.8.2，`rt_vp/agent_route.py`）：独立工作室有页面开着时优先连工作室，否则先连 ComfyUI（`:8188`）、连不上再连工作室（`:8199`）。每个返回里的 `_host` 写明连的是哪边。`RTVP_MCP_TARGET=studio|comfyui` 或 `COMFYUI_URL` 可以固定一边，`RT_VP_STANDALONE_URL` 修改工作室地址。
- **精简返回**（0.8.2）：`rt_inspect_stage` 默认只给计数和每个物体一行，用 `query` / `ids` 查细节，`detail=full` 返回全部；`rt_apply_stage_ops` 只回显改动的物体，`rt_capture_preview` 只返回文件路径和图片。

### 从工作室启动 ComfyUI（0.8.2）

本地模型（Krea2、MiniMax H3）和导出工作流的精修都在你自己的 ComfyUI 里运行。工作室顶栏显示它的状态：
- 没运行时点“启动 ComfyUI”。工作室在后台运行 ComfyUI 目录里的 `run_gpu.sh`（依次找 `run_gpu.sh`、`run.sh`、`run_nvidia_gpu.sh`，都没有就用 `python main.py`），日志写到 `user/rtvp_logs/comfyui_<时间>.log`，就绪后显示“运行中”。
- ComfyUI 在运行时按钮是“打开 ComfyUI”（0.8.5）：把当前场景按“渲染镜头”面板的镜头、通道和渲染设置导出成 🏛️3D Stage →（stage_out → stage_in）→ 🎬Shots out 的工作流，送进 ComfyUI 的工作流库，再打开 ComfyUI；插件在那边新建一个空白工作流页并载入它。从这里启动的 ComfyUI 旁边还有“停止”；你自己在终端启动的，工作室不会去停它。关闭工作室不会停掉它启动的 ComfyUI（你可能正在里面工作）。
- 命令行：`rtvp.py comfy start`（等到就绪）、`rtvp.py comfy status`。
- 数据目录不是 ComfyUI 根目录时，用环境变量 `RTVP_COMFY_LAUNCH` 指定启动命令；`RTVP_COMFY_ENGINE_URL` 指定地址（默认 `http://127.0.0.1:8188`）。
- 启动命令只来自这两个来源，不接受网页请求里传来的命令。

## 命令行出片：`rtvp.py render`

```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py render user/default/workflows/RT_studio.json --node 135 --shot Camera1 --width 1280
```

- 输入可以是项目文件（`.rtvp.json`）、ComfyUI 工作流 JSON（默认用第一个 3D Stage，或用 `--node` 指定），也可以是场景 JSON（普通格式或 `$rtpack` 格式）。
- `rtvp.py shots <文件>`：列出场景里的镜头。
- `--passes shader,depth,...`：选择要渲染的通道，默认全部 6 个（shader、color、depth、normal、mask、pose）。
- `--editor-view`：渲染编辑器里看到的原始场景，保留隐藏图层。默认渲染 Shots out 视角。
- `--out`：输出目录。默认（0.8.2 起）是镜头文件夹里的一个版本：`<数据目录>/output/rtvp/<项目>/<相机>/standalone/<时间>_<画质>/`，同一个镜头的所有版本可以在旁边的 `compare.html` 里对比。
- `--data-dir`：数据目录。插件放在 `ComfyUI/custom_nodes` 里时，默认直接用 ComfyUI 的 `input/`、`output/`、`user/`，否则用 `./rtvp_data`。也可以用环境变量 `RT_VP_DATA_DIR` 设置。

## 成片画质（M2）

画质选项**只作用于 shader（成片）通道**。color、depth、normal、mask、pose 这些数据通道始终和 Shots out 精确一致，保证给生成模型的控制信号不变。不指定画质时（`draft`，默认），输出和 ComfyUI 的 Shots out 逐像素相同。

| 预设 | 内容 | 960×540、100 帧实测耗时（RTX 4090） |
|---|---|---|
| `draft` | 等同 Shots out | 约 7.6 秒 |
| `high` | 3× 超采样 + 高光柔和压缩 | 约 18 秒 |
| `cinema` | 2× 超采样 + 8 子帧运动模糊（180° 快门）+ 高光柔和压缩 | 约 34 秒 |

可单独叠加或覆盖的选项：

- `--ssaa N`（1–4）：按 N 倍分辨率渲染，再做精确的 N×N 平均缩小。
- `--motion-blur [采样数]`、`--shutter 0.5`：在快门开启时间内按小数帧取多个子帧（物体、骨骼动画、相机运动都会模糊）。快门以帧为单位，0.5 即 180°。
- `--dof --fstop 2.8 [--focus 米|auto] [--dof-samples 16]`：薄透镜景深。光圈按全画幅等效焦距换算，场景单位为米。对焦用 `auto` 时，相机开启了"自动对焦到目标"就取到目标的距离，否则用相机的对焦距离（HUD 上显示的 Focus）。广角镜头远距离对焦时景深本来就很深，这是物理正确的结果。
- `--sky [强度]`：程序生成的天空环境光（基于图像的照明），**只对 PBR（MeshStandard）材质生效**，会让画面变亮。
- `--no-rolloff`：关闭高光柔和压缩，改为直接截断。

所有子帧和镜头采样都在浮点缓冲里累积，最后只量化一次，不会因为多次叠加出现色带。工作室的渲染面板和 ComfyUI 🎬Shots out 的每个镜头组用同一套设置（`web/js/render_settings.js`）：渲染（光栅 + 抗锯齿 / 路径追踪 + 采样）、效果（运动模糊、景深、天空光）、色彩（原样 / Neutral / AgX / ACES + 曝光），预设只是一键填好这几项。MCP 用 `rt_render_shot` 的 `quality` 参数，Shots out 存在 `groups[i].quality`。

**长时间渲染**：无头渲染页每 4 秒发一次心跳。只有页面启动不了，或者心跳中断超过 90 秒（`RT_VP_HEADLESS_STALL`），才会判定失败并改用软件渲染重试。以前的做法是"GPU 渲染 120 秒内没完成就重来"，高画质渲染会因此被误判，退回到慢上百倍的软件渲染。总时长上限默认 6 小时（`RT_VP_HEADLESS_TIMEOUT` 或 `--timeout`）。

### 电影色彩（U5a）

`--color neutral|agx|aces`（或预设 `--quality film`）：在线性光照下渲染，再做色调映射和 sRGB 输出，高光不再截断。`neutral` 就是 Khronos PBR Neutral。曝光默认自动（每个镜头测一次），也可以用 `--exposure <EV>` 指定。只作用于 shader 通道。详见 `docs/U5_PLAN.md`。

`--ao`、`--soft-shadows [0–1]`、`--smaa`（0.8.5，`web/js/render_fx.js`）：环境光遮蔽、柔和阴影（每个采样挪动投影光源）、SMAA 抗锯齿，只改 shader 通道。“渲染镜头”面板的效果一栏有同样的开关。

`--lut <名字>`（0.8.5，`web/js/film_luts.js`）：胶片 / 风格 LUT，如 `kodak2383`、`portra400`、`teal_orange`（完整列表见 `AGENT_REFERENCE.md`）。电影负片和印片类吃场景线性光的 Log、代替色调映射；其余在 sRGB 显示空间、色调映射之后套用。工作室“渲染镜头”和 Shots out 每个镜头的 color 下面都有同样的 LUT 下拉框。

`--lut file:<路径>`（0.8.7）：自己的 `.cube` / `.3dl`，路径相对 `input/3d_assets/`（如 `file:luts/my_look.cube`）。按 sRGB 显示空间处理，在色调映射之后套用；`.cube` 支持 `DOMAIN_MIN` / `DOMAIN_MAX`，不支持 1D LUT。文件缺失或格式不对时渲染失败并说明原因。“渲染镜头”面板和编辑器的 LUT 菜单会列出这些文件，编辑器菜单里还能直接导入。

### 路径追踪（U5b）

`--pathtrace [采样数]`（或 `--quality pathtrace`）：shader 通道改用路径追踪，带全局光照、软阴影和颜色互相渗透。960×540、256 采样在 RTX 4090 上每帧约 1–1.5 秒，并自动使用独显。不渲染线条和高斯泼溅。详见 `docs/U5_PLAN.md`。

## 输出文件

| 文件 | 内容 |
|---|---|
| `<通道>/00000.png …` | 逐帧图像。`depth/` 是 **16 位**逆深度（越近越白，背景为 0，换算方法见 `SCENE_SCHEMA.md` §5） |
| `<通道>.mp4` | 预览视频（H.264）。depth 的 MP4 是 8 位预览 |
| `frame_shader.png` | 单帧画面，对应 Shots out 的 frame 行 |
| `cameras.json` | 每帧的 OpenCV 和 OpenGL 相机外参、内参 K、等效焦距 |
| `shot_spec.json` | 从实际渲染结果测出的镜头描述：景别、角度、运镜，以及中英文提示词 |
| `probe.json` / `encodings.json` | 舞台返回的原始测量数据 |
| `render.json` | 本次渲染的清单和耗时；`missing_assets` 列出加载失败（已跳过）的素材 |

## 架构：一个内核，两个薄宿主（0.8.1）

独立版和 ComfyUI 版是**同一套代码**。3D 编辑器、出片渲染、成片设置、接口、生成和导出都在内核里，两个宿主只负责“把内核装进各自的环境”：

| 部分 | 文件 | 谁在用 |
|---|---|---|
| 3D 编辑器（舞台、时间线、检视器、出片渲染、画质） | `web/index.html` + `web/js/app.js`、`scene_manager.js`、`scene_io.js`、`render_quality.js`、`render_settings.js` 等 | 两边：ComfyUI 的 3D Stage 节点和独立工作室打开的是同一个页面 |
| 舞台场景管线：图层过滤、Camera Control 控制包、素材导入 | `rt_vp/stage.py`（`StageBuilder.build_stage`） | 两边：ComfyUI 的 🏛️3D Stage 节点直接继承它；独立版出片前调用它 |
| Shots out 渲染协议：解析镜头组配置、标记已连接端口、拼渲染请求、收结果、解码帧 | `rt_vp/shots.py`（`parse_shots_config`、`apply_linked_slots`、`build_render_request`） | 两边：🎬Shots out 节点和 `rtvp.py render` / 工作室“渲染镜头”调用同一组函数 |
| `/rt_3d_vp/*` 接口、无头 Chrome、生成、导出、项目文件 | `rt_vp/server_core.py`、`headless.py`、`gen/`、`comfy_export.py`、`project.py` | 两边 |
| 智能体实时通道的状态和结果上报 | `web/js/host_bridge.js` | 两边的宿主页面 |
| **ComfyUI 宿主** | `__init__.py`（登记节点、挂接口）、`nodes.py`（节点类：读控件、调内核）、`web/js/rt_3d_vp_studio.js`（节点界面：Shots out 控件、Camera Control、Curves、节点图指令） | 只有 ComfyUI |
| **独立宿主** | `rtvp.py`、`rt_vp/standalone.py`（服务器和命令行）、`web/studio.html` + `web/js/standalone_host.js`（工作室页面） | 只有独立版 |

独立版只加载内核（`RT_VP_STANDALONE=1` 时 `__init__.py` 不登记节点，也不导入 `nodes.py`），不依赖 ComfyUI。ComfyUI 里才有的东西（节点图、Camera Control、Curves、Audio Curve、Camera Solver）留在 ComfyUI 宿主里。

```
浏览器 studio.html ─┬─ iframe index.html（编辑器本体，与 ComfyUI 节点里的完全相同）
  standalone_host.js │      ↑ INIT_SCENE_DATA / SCENE_KEYFRAME_UPDATE（postMessage）
  host_bridge.js     └─ WebSocket /rt_3d_vp/standalone/ws（实时事件，与 ComfyUI websocket 同名）

rtvp.py ──> rt_vp/standalone.py ──> rt_vp/server_core.py  <── __init__.py（ComfyUI 宿主）
                 │                     （共享的 /rt_3d_vp/* 接口）
                 ├─ rt_vp/project.py（项目文件：新建、打开、保存，原子写入）
                 ├─ rt_vp/render_request.py（读取场景 → stage.build_stage → shots.build_render_request）
                 └─ rt_vp/headless.py（无头 Chrome，ComfyUI 的无头兜底也用它）
```

ComfyUI 和独立进程共用同一张接口表，宿主只需提供四样东西：推送通道、输入/输出目录、素材查找、`web/` 目录。独立模式额外的接口都在 `/rt_3d_vp/standalone/*` 下，修改类接口只接受 `application/json`，防止跨站表单提交；HTTP 接口只能读写数据目录里的项目文件。

两边仍各存一份场景数据：ComfyUI 存在 3D Stage 节点的控件里，独立版存在 `.rtvp.json` 里。让节点直接关联项目文件、只存一份，是下一步（S1）。

## 生成图像和视频（M3）：`rtvp.py generate`

把渲染出的镜头交给模型，有三类后端：
- `mock:passthrough`：零成本，用来测试流程；
- 本地 ComfyUI 引擎：`comfyui:krea2-turbo` 出图，`comfyui:minimax-h3-flf2v` 做首尾帧生视频；
- 托管服务：Agnes 和 OpenAI 兼容接口。

托管模型上传本地图片前要先确认（`--allow-upload`），付费模型要先给预算（`--max-cost`）。结果按内容缓存在 `<数据目录>/output/rtvp_gen/` 下，每个结果都附 `generation.json`，写明模型、许可证和输入。

```bash
python3 rtvp.py models
```

```bash
python3 rtvp.py generate 场景.json --shot Cam1 --model comfyui:krea2-turbo --mode i2i --strength 0.35 --prompt "..."
```

付费模型（fal、Agnes 视频）受每日 / 每月额度限制，用 `python3 rtvp.py budget --daily 2 --monthly 20` 设置，不带参数运行可以查看花费。详见 `docs/GENERATION.md`。

## 和 ComfyUI 往返（M5）

- **导出**：`python3 rtvp.py comfy-export 项目.rtvp.json --shot Cam1 [--gen none|i2i|flf2v|h3 --prompt "..."] --send`，导出为普通的 ComfyUI 工作流，并放进 ComfyUI 的工作流列表。工作室里对应的操作在“渲染镜头”面板的“在 ComfyUI 中打开”。
- **导入**：`python3 rtvp.py import 工作流.json`，存成项目。
- **导入 Three.js 场景（0.8.3）**：`rtvp import 场景.json [--name 项目名] [--legacy-lights]`。文件是 threejs.org/editor 的导出、`Object3D.toJSON()` 的输出或编辑器的 `app.json` 时，由正在运行的工作室（先 `rtvp studio --headless`）建成新项目：每个顶层物体一个模型（存在 `input/3d_assets/threejs/<名字>/`），相机带 Shot Edit 镜头，灯光、背景色和雾一起导入。工作室里也可以直接把 `.json` 拖进视口；智能体用 MCP `rt_import_threejs`。不导入编辑器脚本、面光源、正交相机和背景贴图（会给出提示）。
- **导入 Blender 场景（0.9.2）**：`python3 rt_blend.py 场景.blend [--watch] [--no-open] [--blender Blender程序]`，网格、材质、动画、相机和镜头、灯光、天空、色彩管理一起成为项目；智能体用 MCP `rt_import_blend`。`.blend` 不会被改写，再导入一次时工作室里的修改保留。默认用 `build_model` 的 sand3d 环境（Blender 4.5），更新版本保存的文件用 `--blender` 指定程序。

- **烘焙**（S2，0.8.2）：ComfyUI 节点图带给 3D Stage 的内容（stage_in 的物体和相机、外接模型、上游镜头、Camera Control / Curves 运镜、Time Set）在 3D Stage 节点点“在独立工作室打开”时写进项目文件；工作室打开项目时也会自动烘焙残留的上游内容。

详见 `docs/COMFY_ROUNDTRIP.md`。

## 运镜面板（S4，0.8.2）

选中一台相机，检视面板会出现“运镜”：推、拉、环绕、摇、升降、俯仰、跟随、希区柯克变焦、手持、冲击震动、第一人称、全景推近景、过肩横移等 18 种，外加强度、速度和目标物体。它作用于这台相机当前选中的镜头（没有选中就用它的第一个镜头）。
- 用的是和 🎥Camera Control 节点完全相同的运镜脚本和数据包格式，存在镜头里（端口名 `studio_motion`），所以工作室、ComfyUI 视口和 Shots out 出片都一样，不需要节点。
- 镜头同时连着 ComfyUI 的 Camera Control 时，两个都会生效。
- 智能体指令：`set_shot_motion`（`camera` 或 `shot`、`motion`、`strength`、`speed`、`target`；`motion: "none"` 去掉）。

## 尚未包含

- Windows 和 macOS 还没有实测（见“跨平台”）。
- RT 监视器（审片）目前只在 ComfyUI 里注册。
- 内置浏览器面板（Claude 桌面版）不支持 WebGL，编辑器打不开，请用 Chrome 等普通浏览器访问工作室。
