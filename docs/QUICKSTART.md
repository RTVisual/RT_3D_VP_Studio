# 10 分钟上手：从示例到成片

这篇按顺序走一遍：独立工作室搭镜头 → 代码出片 → 需要时交给 ComfyUI 生成和精修。每一步都可以只用鼠标，也可以在对话里让 Claude 做。

## 0. 准备（1 分钟）

在 ComfyUI 目录里装一次命令（以后在任何目录都能用 `rtvp`）：

```bash
venv/bin/pip install -e custom_nodes/RT_3D_VP_Studio
```

不想安装也可以，把下文的 `rtvp` 换成 `venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py`。

想以后双击图标启动工作室：`rtvp studio --make-shortcut`（Linux，会在桌面和应用菜单生成“RT 3D VP Studio”）。

检查环境：

```bash
rtvp doctor --render
```

全部是 ✓ 或 · 就可以继续；有 ✗ 的照“修复”那一行处理。`--render` 会真的渲染两帧，告诉你用的是显卡还是软件渲染。

## 1. 打开示例（1 分钟）

```bash
rtvp samples
rtvp samples quickstart
```

第一条列出示例；第二条把“快速上手”复制成一个新项目，打印它的路径和操作步骤，最后一行就是打开它的命令（`rtvp serve "<路径>" --open`）。也可以直接 `rtvp serve --open`，再点顶栏“打开”，在列表底部的“示例”里点“快速上手：两个镜头”。

按空格播放：时间线上有两段镜头，CamWide（环绕的全景）接 CamClose（推近）。

## 2. 改场景（3 分钟）

- **环境**：工具栏的“环境”换成“白天”或“夜晚”。
- **材质**：选中球，检视面板的“材质”换成“镜面金属”。
- **运镜**：选中相机 CamClose，检视面板的“运镜”选“环绕”，强度 1.5。这和 ComfyUI 的 🎥Camera Control 节点是同一套运镜脚本，在 ComfyUI 里出片效果也一样。
- **对话**：在 Claude 里说“在球旁边加一个红色立方体”“CamWide 改成从高处俯拍”“所有物体名字带 Pillar 的设成混凝土”。
- **体检**：顶栏“体检”会列出没有灯、镜头超出时间线、提示词和运镜不符等问题。

## 3. 代码出片（2 分钟）

顶栏“渲染镜头”：
- 镜头选“时间线 all camera”，画质先用“草稿”，宽度 640，点“开始渲染”：两个镜头按时间线接成一条全片。
- 再选“每个镜头 each camera”渲染一次：两个镜头各出一版，下一步拿去生成。完成后都有对比页链接。
- 满意了再换“胶片”或“路径追踪”出正式版。

命令行一次出全片和每个镜头：`rtvp render <项目> --all --quality film`。

## 4. 生成（2 分钟）

顶栏“生成”：选镜头、选这次出片、选模型和方式（图生图 / 首尾帧视频 / 图生视频），写提示词，点生成。
- 本地模型（Krea2、MiniMax H3）需要 ComfyUI 在运行：点顶栏的“启动 ComfyUI”。
- 托管模型需要密钥（`~/.config/rtvp/keys.env`），要上传图片或要花钱时，页面会先问你。
- 每个镜头都有了视频后，点“拼接成片”，得到 `film.mp4`。

## 5. 需要节点图时：去 ComfyUI，再回来（1 分钟）

- 工作室“渲染镜头”面板的“在 ComfyUI 中打开”会生成一个关联到同一个项目的工作流。两边轮流编辑，同一时间只有一边能改。
- 在 ComfyUI 里连了 stage_in、Camera Control、Curves、Time Set 之后，点 3D Stage 节点上的“在独立工作室打开”：这些内容会先烘焙进项目文件，独立工作室里照样能看、能渲染。
- 再回到 ComfyUI 时，如果那些节点还连着，以节点图为准，不会重复。

## 出问题时

- 先跑 `rtvp doctor`。在对话里也可以让 Claude 调用 `rt_doctor`。
- 渲染黑屏或很慢：看 doctor 的“试渲染”一行，是不是退回了软件渲染。
- 更细的手动测试清单：`docs/MANUAL_TEST_STANDALONE.md`。
