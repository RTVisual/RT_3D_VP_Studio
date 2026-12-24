<p align="center"><a href="README.md">English</a> · <b>简体中文</b> · <a href="README.ja.md">日本語</a></p>

https://github.com/user-attachments/assets/525e879b-edf9-48de-8423-e6c952e1eee3

<sub>演示中的第三方场景：[Shiomi Pier](https://github.com/shubhu121/shiomi-pier)（shubhu121，MIT）、[Codevember 2026 · 19](https://mrdoob.github.io/codevember-2026/19/)（mrdoob，MIT）；其余场景为作者自制。</sub>

<div align="center">

# RT 3D VP Studio

**代码视频和 AI Agent 之间的 3D 虚拟制片工作室：导入 three.js 场景 JSON 或场景代码，调整后交给 Agent 修改或直接出片。**<br>
**Agent 搭场景、排机位、出通道，你随时接手微调；也可以接上 ComfyUI，细调运镜，把通道交给视频生成模型。**

[![version](https://img.shields.io/badge/version-0.9.3-2ea44f)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-AGPL--3.0%20%2B%20commercial-blue)](LICENSE)
[![python](https://img.shields.io/badge/python-3.10%2B-3776ab?logo=python&logoColor=white)](pyproject.toml)
[![three.js](https://img.shields.io/badge/three.js-r187-000000?logo=threedotjs&logoColor=white)](THIRD_PARTY_NOTICES.md)
[![ComfyUI](https://img.shields.io/badge/ComfyUI-custom%20node-8a2be2)](#与-comfyui-整合把通道交给视频模型)
[![MCP](https://img.shields.io/badge/MCP-24%20tools-ff6b35)](#agent--mcp)

[简介](#简介) · [教程](#教程) · [功能](#功能一览) · [mcp](#rt-3d-vp-studio--mcp) · [架构](#技术结构) · [流程](#使用流程) · [安装](#安装) · [声明](#声明与免责)

</div>

---

## 简介

RT 3D VP Studio 是一个**基于 three.js 的轻量 3D 软件**，专门为三件事设计：

- **代码视频**：场景、镜头、动画都是 JSON 数据和代码，能被脚本生成、版本管理、批量渲染。
- **AI Agent 驱动**：Claude Code、Codex、Antigravity 通过 MCP 直接搭场景、调机位、出片、生成视频。
- **接上视频模型**：通过 ComfyUI 或视频生成平台把条件通道交给视频生成模型。

但它不是一个“交给 AI 就看不见”的黑盒。同一个场景随时可以在编辑器里打开，**你亲手拖相机、改关键帧、剪镜头**，Agent 下一步直接读到你的修改；意见和批注通过 RT 监视器发给它。控制权始终在你手里。

> 一句话：**Agent 负责体力活，你负责导演决定。**

---

## 教程

图文基础教程，每个按钮都有小图。第一次用，从第一篇开始。

| 教程 | 做什么 | 步骤 |
|---|---|---|
| [**独立版工作室**](docs/TUTORIAL_STANDALONE.zh-CN.md) | 搭一个小场景，摆好相机，渲染一张图，不需要 ComfyUI | 新建项目 → 放相机、地面和灯 → 放物体 → 图层 → 摆相机 → 放角色 → 调气氛 → 渲染 → 保存 |
| [**ComfyUI 版**](docs/TUTORIAL_COMFYUI.zh-CN.md) | 把这个场景带到 ComfyUI，加运镜并出图 | 带过来 → 接管编辑 → Camera Control → Shot Edit → 选运镜 → 渲染 |
| [**用 Agent 搭场景**](docs/TUTORIAL_AGENT.zh-CN.md) | 只靠对话搭场景、做镜头、改图，附一次真实对话 | 接入 Agent → 新建空场景 → 说出想要的场景 → 镜头运动 → 监视器预览 → 圈出来改 |

---

## 功能一览

### 一个完整的 three.js 3D 软件

| 方面 | 内容 |
|---|---|
| 场景 | 简模（立方体、球、圆柱、平面 Grid…）、灯光、骨骼角色、FBX / GLB / OBJ、3D 高斯泼溅（Spark）、粒子（火、烟、雨、雪…）、地形 / 房间 / 街道生成、散布、场景模块（海面、体积云、镜头光晕） |
| 建模 | **代码建模**（`build_model`）：Agent 用零件库写 JavaScript，在隔离环境里生成模型，返回四视图预览自检，做好的模型存进素材库复用；可选 **sand3d** 后端（Python CAD：布尔挖孔、倒圆角、放样、齿轮螺纹，以及草、树、岩石等自然形态，需另装） |
| 动画 | 关键帧、路径曲线、数学曲线、音频驱动曲线、群体运动（跟路径 / 漫游 / 集群，自动避让） |
| 运镜 | 焦距、对焦、荷兰角、`look_at` 瞄准；推拉、环绕、摇移、升降、跟拍、希区柯克变焦、手持晃动、过肩等程序化运镜预设 |
| 渲染 | 画质 `draft` → `film`，色调映射（Neutral / AgX / ACES）、AO、柔和阴影、景深、运动模糊；可选路径追踪 |
| 素材 | 按需下载的 CC0 素材库（Poly Haven、ambientCG、Kenney、Quaternius 等），HDRI 环境、PBR 材质预设 |
| 导入 | three.js 场景 JSON（editor 导出、`Object3D.toJSON()`）连同灯光、背景、环境贴图；Blender 场景（`.blend`）连同材质、动画、相机、灯光 |

### 独立版直接出片

不装、不开 ComfyUI 也能出片。独立工作室的“渲染镜头”、MCP `rt_render_shot` 和命令行 `rtvp.py render` 用同一个渲染器，结果和 ComfyUI 的 🎬Shots out 一致。

- 每个镜头输出各通道的 PNG 序列、MP4、相机数据和镜头单；`shot='all'` 出全片并附切点清单。
- 先出首、中、尾三帧（`frames='first,mid,last'`）确认，再出整段。
- 输出按 `项目 / 相机` 归档，同一镜头的所有版本（含 ComfyUI 出片和生成结果）在 `compare.html` 里并排对比。

### 实时 LUT，所见即所得

- 视口里的相机视图按出片画质显示：色彩模式、曝光、后期效果链、LUT、AO 都实时生效，编辑器辅助线自动隐藏。
- 内置胶片和风格 LUT（如 `kodak2383`、`portra400`、`teal_orange`），胶片类 LUT 代替色调映射。
- 自己的 `.cube` / `.3dl` 可以直接导入，视口里立刻看到效果，出片用同一个 LUT。

### 3D 虚拟制片工作室 + 3D 导演台

- **多机位 + Shot Edit 剪辑轨**：每台相机一条轨道，片段首尾相接，支持 Imp Cam 烘焙副本和同机 Mix。
- **镜头单**：每个镜头导出结构化描述（Shot Spec：主体、景别、运动、中英文提示词、分区提示词、2D 轨迹）。
- **看图建场景**：给一张参考图，标定相机，按物体框摆放，再对比修正。
- **舞台音轨**：时间轴上放音频，和画面一起播放、一起输出。

### RT 监视器：和 Agent 之间的反馈回路

- 出片和生成完成后，结果自动推送到监视器，对话里只留简短状态。
- 评分、保留 / 弃用、标签、写意见，A/B 分割对比。
- 批注画笔：自由笔、镜头曲线、圈选物体、运动箭头。笔画以归一化坐标交给 Agent，Agent 能读出“把相机往这条线上走”“这个物体往右移”。
- 消息可以指定发给 Claude Code、Codex 或 Antigravity。Claude Code 收到后会被直接唤醒；Codex 和 Antigravity 在下一轮读到。
- 每个工作流一个独立监视器和目录（`output/rt_review/<工作流>/`），全部操作留有记录。

### 与 ComfyUI 整合：把通道交给视频模型

作为 ComfyUI 自定义节点，**🏛️3D Stage → 🎬Shots out** 一次输出视频模型需要的**精确条件数据**，都是 ComfyUI 的标准 IMAGE / MASK，直接连到下游节点：

| 输出 | 用途 |
|---|---|
| `shader`（beauty） | 首尾帧、i2i / v2v 参考 |
| `depth`（逆深度）、`normal` | 深度 / 法线控制 |
| `color`（色卡）、`mask`（按图层的对象 mask） | 分区控制、局部重绘 |
| `pose`（OpenPose） | 人物动作控制 |
| `camera_data` | 相机矩阵（OpenCV / OpenGL）、RealEstate10K、Plücker 嵌入（🎞️Camera Export） |
| `shot_prompt` | 镜头描述与提示词（📝Shot Spec） |
| `audio_out` | 按舞台帧范围混好的音轨 |

<details>
<summary><b>全部节点</b></summary>

| 节点 | 作用 |
|---|---|
| 🏛️3D Stage | 实时 3D 舞台：搭场景、排机位、关键帧、Shot Edit |
| 🛠️stage_edit | 非破坏性地裁剪上游的场景、灯光和机位 |
| 🎬Shots out | 按相机组输出单帧和序列通道，加 `camera_data`、`shot_prompt` |
| 🎞️Camera Export | `camera_data` → 矩阵 JSON、RealEstate10K txt、Plücker 嵌入 |
| 📝Shot Spec | 结构化镜头描述、中英文提示词、分区提示词、2D 轨迹、OpenPose 关键点 |
| 🎥Camera Control · 📈Curves · Audio Curve | 程序化运镜、数学曲线、音频驱动 |
| 📹Camera Solver | 参考视频 → 相机轨迹（2D 估计，或可选的 VGGT 6DoF + 点云） |
| ⏱️time set · Group Switch · Select Case · Pass Through | 时间参数与流程工具 |

</details>

---

## RT 3D VP Studio + MCP

### 效率

- **一次调用改一批**：`rt_apply_stage_ops` 接收指令列表；`rt_validate_ops` 先校验参数；`upsert_*` 可以重复执行；找不到的对象返回 `skipped` 和原因，不会中断整批。
- **省 token**：`rt_inspect_stage` 默认返回精简视图（计数 + 每个物体一行），细节按 `query` / `ids` 再查；Codex 可用 lite 配置只暴露 15 个核心工具。
- **改完即看**：WebGL 实时视口，不用等离线渲染；先出首 / 中 / 尾三帧，确认再出整段。
- **长任务不卡对话**：渲染和生成超过 45 秒就返回 `job_id`，之后轮询结果。
- **出片前体检**：`rt_lint_stage` 查重复 id、缺灯、镜头超出时间线等问题。

### 与 ComfyUI 无缝衔接

- **同一个编辑器**：ComfyUI 节点里嵌的就是独立工作室的编辑器，界面和 Agent 指令完全一样；MCP 自动连到正在开着的那一边。
- **一键往返**：工作室的“打开 ComfyUI”把场景导出成工作流（3D Stage → Shots out），在新标签页载入；`rtvp.py import` 把工作流存回项目。
- **一个项目，两边轮流编辑**：两边编辑同一个项目文件，同一时间只有一边能写，另一边只读并自动跟随。
- **通道直接进模型**：Shots out 的输出是 ComfyUI 标准类型，接 ControlNet、视频模型节点不需要转换。
- **生成也走你的 ComfyUI**：本地模型（Krea2、MiniMax H3）在你自己的 ComfyUI 里运行；独立工作室可以一键启动它。
- **结果统一归档**：两边的出片和生成结果都存进同一个镜头文件夹，在 `compare.html` 里对比。

### 局限（选用前请了解）

- **不是 DCC 的替代品**：没有雕刻、绑定、物理仿真和节点材质。复杂模型请在 Blender 等软件里做好，再导入 GLB / FBX。
- **画质定位**：实时渲染加基础路径追踪，定位是条件图和参考帧；最终画面可以在 ComfyUI 或视频模型平台上细化。
- **出片依赖浏览器**：需要 Chrome / Edge 和 GPU；没有 GPU 时可用软件渲染，但很慢。
- **MCP 单次调用有 60 秒上限**：长任务要轮询。
- **新项目**：主要在 Linux 上开发和测试，Windows / macOS 欢迎提 Issue；部分生成模型有地区和商用限制（见 [`MODEL_LICENSES.md`](MODEL_LICENSES.md)）。

---

## 技术结构

```mermaid
flowchart LR
  A["🤖 Agent<br/>Claude Code · Codex<br/>Antigravity<br/>MCP 24 个工具<br/>rt_ctl 命令行"]
  M["🖥️ RT 监视器<br/>看片 · 评分 · 批注"]
  H["🏛️ 宿主（同一套 API）<br/>独立工作室 :8199<br/>ComfyUI 节点 :8188"]
  A ~~~ M ~~~ H
  A == 搭场景 · 出片指令 ==> H
  H -- 推送出片结果 --> M
  M -- 用户反馈 · 唤醒 --> A
  H <--> ED["three.js 编辑器"]
  H --> HL["无头 Chrome<br/>离线出片"]
  H --> GEN["生成模型<br/>本地 ComfyUI / 托管服务"]
```

| 层 | 内容 |
|---|---|
| 前端 | 原生 ES 模块，无构建步骤；three.js r187（回退 r186），WebGL 为主，部分功能支持 WebGPU |
| 后端 | Python 3.10+，aiohttp；ComfyUI 和独立工作室共用 `rt_vp/` 里的同一套服务代码 |
| 出片 | 有页面打开时用浏览器渲染，否则自动启动无头 Chrome / Edge；ffmpeg 合成 MP4 |
| 数据 | 场景是 JSON（`SCENE_SCHEMA.md`），项目文件 `.rtvp.json` + 项目文件夹（input / output / previews） |
| 指令 | `web/ops.schema.json` 是 Agent 指令的唯一定义；说明见 `AGENT_REFERENCE.md` |

### 第三方组件

全部随仓库提供或由 `download_vendor.py` 按 npm 校验值（sha512 / sha256）固定下载，可离线运行。详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

| 组件 | 用途 | 许可 |
|---|---|---|
| three.js r186.1 / r187.0 | 3D 引擎 | MIT |
| three-gpu-pathtracer · three-mesh-bvh | 路径追踪、加速结构 | MIT |
| Spark · radix（World Labs） | 3D 高斯泼溅 | MIT |
| postprocessing | 后期效果链 | zlib |
| N8AO | 环境光遮蔽 | CC0 |
| three.quarks | 粒子 | MIT |
| Quaternius Universal Animation Library | 内置角色 | CC0 |

Python 依赖：`numpy`、`Pillow`、`aiohttp`（ComfyUI 自带）。外部程序：Chrome / Chromium / Edge（无头出片），ffmpeg（MP4）。

可选：[sand3d](https://github.com/Sandflow-ai/sand3d)（代码建模后端，Apache-2.0，单独安装，运行在它自己的 Python 里）、VGGT（相机反求，见下文安装）。

---

## 使用流程

```mermaid
flowchart LR
  A["① 描述想要的镜头<br/>（对话或参考图）"] --> B["② Agent 搭场景<br/>排机位、运镜"]
  B --> C["③ 首 / 中 / 尾帧预览"]
  C --> D{"④ 你来审<br/>监视器 / 编辑器"}
  D -- 批注、手绘、亲手改 --> B
  D -- 通过 --> E["⑤ 出整段通道<br/>beauty · depth · mask · pose …"]
  E --> F["⑥ 生成视频<br/>i2i 首尾帧 → flf2v"]
  F --> G["⑦ 拼成片 film.mp4"]
```

1. **描述**：在 Agent 里说想要什么，或者给一张参考图。
2. **搭场景**：Agent 调 `rt_apply_stage_ops` 摆物体、灯光、相机，`rt_lint_stage` 体检。
3. **先单帧**：只出首、中、尾三帧给你看，不浪费时间渲染整段。
4. **审片**：在 RT 监视器里评分、批注、手绘，或者打开编辑器亲手改，再交还 Agent。
5. **出通道**：`rt_render_shot` 或 ComfyUI 的 🎬Shots out 出整段多通道序列。
6. **生成**：`rt_generate` 调本地 ComfyUI 或托管模型，图生图做首尾帧，再首尾帧生视频。
7. **成片**：`rt_stitch_film` 把各镜头最新的视频按顺序拼成 `film.mp4`，同一镜头的所有版本都能在 `compare.html` 里对比。

10 分钟上手见 [`docs/QUICKSTART.md`](docs/QUICKSTART.md)。

---

## 安装

需要 **Git**、**Python 3.10+**（从 python.org 安装时勾选 “Add to PATH”）和 **Chrome 或 Edge**（Windows 自带的 Edge 就行）。要输出 MP4 还需要 ffmpeg，没有的话只输出 PNG 序列。插件文件夹放在**任何盘、任何目录**都可以。第一次启动会从 npm 下载 three.js 等依赖，需要联网。

下面每一步都分 Windows（PowerShell）和 macOS / Linux 两种写法。不需要激活虚拟环境，直接用 `.venv` 里的完整路径。

### 下载并建环境

Windows：

```shell
git clone https://github.com/RTVisual/RT_3D_VP_Studio.git
cd RT_3D_VP_Studio
python -m venv .venv
.venv\Scripts\pip install -e .
```

macOS / Linux：

```shell
git clone https://github.com/RTVisual/RT_3D_VP_Studio.git
cd RT_3D_VP_Studio
python3 -m venv .venv
.venv/bin/pip install -e .
```

`-e` 表示直接用这个文件夹里的代码：以后 `git pull` 就是更新。装好后不要移动或删除这个文件夹。

### 挂到 ComfyUI（可选）

只用独立工作室就跳过这一步。

Windows：

```shell
.venv\Scripts\python rtvp.py setup "<你的 ComfyUI 文件夹>"
```

macOS / Linux：

```shell
.venv/bin/python rtvp.py setup "<你的 ComfyUI 文件夹>"
```

`<你的 ComfyUI 文件夹>` 换成 ComfyUI 所在的文件夹（里面有 `main.py` 的那一层；便携版填含 `ComfyUI\` 和 `python_embeded\` 的那一层），在哪个盘都可以，例如 `"F:\ComfyUI"`、`"~/ComfyUI"`。路径里有空格时要保留引号。

`setup` 会：

1. 把 ComfyUI 的位置和它的 Python 记进 `rtvp_config.json`；
2. 在 `ComfyUI/custom_nodes/RT_3D_VP_Studio` 建一个指向这里的链接（Windows 用目录联接，不需要管理员；那里已有真实文件夹时不动它）；
3. 写启动器 `rtvp.cmd`（Windows）/ `rtvp.sh`。

然后重启 ComfyUI，节点就在了。挂上之后，工作室的项目和输出改用 ComfyUI 的 `input`、`output`、`user` 文件夹；之前放在 `~/rtvp_data` 的项目用工作室的“打开 → 浏览…”找。

### 启动工作室

Windows：

```shell
.venv\Scripts\rtvp studio
```

macOS / Linux：

```shell
.venv/bin/rtvp studio
```

浏览器会打开 `http://127.0.0.1:8199/studio`。这个窗口要一直开着，关掉就停止工作室。挂了 ComfyUI 的话，也可以双击 `rtvp.cmd`（或运行 `./rtvp.sh`）。检查环境：`.venv\Scripts\rtvp doctor --render`（macOS / Linux：`.venv/bin/rtvp doctor --render`）。

第一次启动要联网：几个前端库（后期和成片预览、AO、粒子、高斯泼溅要用）不在 git 里，工作室启动时从 npm 下载，按固定的校验值核对，窗口里会显示下载结果。下载失败时页面上会提示，这些功能用不了。补下载（连不上 npm 或很慢时可以换镜像）：

Windows：

```bat
set RTVP_NPM_REGISTRY=https://registry.npmmirror.com
.venv\Scripts\python download_vendor.py
```

macOS / Linux：

```shell
RTVP_NPM_REGISTRY=https://registry.npmmirror.com .venv/bin/python download_vendor.py
```

换镜像不影响安全：文件仍按固定的校验值核对，对不上就不装。

<details>
<summary><b>更多安装方式和说明</b></summary>

- **不建虚拟环境，直接用便携版 ComfyUI 的 Python**：`"<便携版 ComfyUI 文件夹>\python_embeded\python.exe" rtvp.py setup`（不写文件夹 = 这个 Python 所属的 ComfyUI），之后用 `rtvp.cmd` 启动。
- **直接 clone 进 `ComfyUI/custom_nodes`**：不用 `setup`，直接用。
- 换了 ComfyUI 或挪了插件文件夹，再运行一次 `setup`；`git pull` 后两边都用新代码。
- 用任何 Python 运行 `rtvp.py` 都行：缺 aiohttp / numpy / Pillow 时会自动改用记下的 ComfyUI Python。
- 没挂 ComfyUI 时，项目和输出放在 `~/rtvp_data`（Windows 上是 `C:\Users\<用户名>\rtvp_data`），详见 [`STANDALONE.md`](STANDALONE.md)。
- `rtvp_config.json` 和启动器只属于这台电脑，不进 git。

</details>

### Agent / MCP

Windows：

```shell
.venv\Scripts\python tools\setup_agent_hosts.py --codex
```

macOS / Linux：

```shell
.venv/bin/python tools/setup_agent_hosts.py --codex
```

`--codex` 可以换成 `--claude`、`--antigravity` 或 `--all`；脚本最后会检查 MCP 连接（单独检查用 `--check`）。挂了 ComfyUI 的话，在 `setup` 之后运行，这样 Agent 和 ComfyUI 用同一个 Python。装好后重开 Agent。

24 个 MCP 工具，常用的有 `rt_inspect_stage`、`rt_apply_stage_ops`、`rt_validate_ops`、`rt_capture_preview`、`rt_render_shot`、`rt_configure_shots_out_and_queue`、`rt_generate`、`rt_get_review_feedback`。各 Agent 的接入细节见 [`docs/AGENT_HOSTS.md`](docs/AGENT_HOSTS.md)，指令手册见 [`AGENT_REFERENCE.md`](AGENT_REFERENCE.md)。

<details>
<summary><b>可选：VGGT 3D 相机反求</b></summary>

```bash
pip install --no-deps git+https://github.com/facebookresearch/vggt.git
```

把权重放到 `ComfyUI/models/vggt/model.pt`（HuggingFace `facebook/VGGT-1B`，非商用许可；商用请用 `facebook/VGGT-1B-Commercial`）。

</details>

---

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | 10 分钟上手 |
| [`STANDALONE.md`](STANDALONE.md) | 独立工作室、命令行出片、画质选项 |
| [`AGENT_REFERENCE.md`](AGENT_REFERENCE.md) | Agent 指令手册 |
| [`SCENE_SCHEMA.md`](SCENE_SCHEMA.md) | 场景数据约定 |
| [`docs/GENERATION.md`](docs/GENERATION.md) | 图像 / 视频生成、额度 |
| [`docs/COMFY_ROUNDTRIP.md`](docs/COMFY_ROUNDTRIP.md) | 独立工作室和 ComfyUI 之间往返 |
| [`CHANGELOG.md`](CHANGELOG.md) | 更新记录 |

---

## 声明与免责

**许可**

- Copyright (C) 2026 Li Feng。以 **AGPL-3.0-only** 开源，附加条款见 [`ADDITIONAL_TERMS.md`](ADDITIONAL_TERMS.md)。
- 遵守 AGPL 即可商用；用本软件渲染出来的图片和视频商用，本身不需要商业授权。
- 不想遵守 AGPL（闭源修改、嵌入产品或 SaaS、公司不能用 AGPL）时需要商业授权，见 [`COMMERCIAL.md`](COMMERCIAL.md)。
- 名称和图标的使用见 [`TRADEMARKS.md`](TRADEMARKS.md)。
- 目前欢迎提 Issue，暂不接受 PR（贡献者协议还在准备中）。

**免责**

- 本软件按“原样”提供，不附带任何明示或暗示的担保（AGPL-3.0 第 15、16 条）。请在重要项目中自行备份。
- **文档**：本软件的文档和说明由 AI 辅助编辑，不保证完全正确。与软件实际行为不一致时以软件为准，发现错误欢迎提 Issue。
- **第三方模型和服务**：生成功能调用的模型和托管服务（ComfyUI 本地模型、fal、Agnes 等）各有自己的许可和条款，部分不允许商用或在某些地区使用，见 [`MODEL_LICENSES.md`](MODEL_LICENSES.md)。使用前请自行确认。
- **费用**：托管模型按调用收费，由你和服务商结算。本软件提供每日 / 每月额度上限和调用前确认，但费用由你承担。
- **素材**：素材库按需下载的模型、贴图、HDRI 保留各自的许可；标为 `restricted` 的素材不会被自动选用。下载内容的合规使用由你负责。
- **生成内容**：用本软件和 AI 模型生成的内容由使用者负责，请遵守所在地法律和各模型的使用政策，不得用于侵权、冒充他人或误导性内容。
- **隐私**：本软件不包含遥测或使用统计。只有你使用素材库、npm 依赖下载或托管生成时，才会连接对应的服务。本地服务默认只监听本机（127.0.0.1）。
- 本项目与 Blender Foundation、Comfy Org、three.js 作者、Anthropic、OpenAI、Google 及文中提到的模型厂商均无隶属或合作关系；相关名称和商标归各自所有者。

<div align="center">

**鋭唐視覚芸術株式会社** · Made with three.js · 欢迎提 Issue

</div>
