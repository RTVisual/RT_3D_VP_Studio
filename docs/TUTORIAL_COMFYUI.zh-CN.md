<p align="center"><a href="TUTORIAL_COMFYUI.md">English</a> · <b>简体中文</b> · <a href="TUTORIAL_COMFYUI.ja.md">日本語</a></p>

# 基础教程：ComfyUI 版

接着[独立版教程](TUTORIAL_STANDALONE.zh-CN.md)的场景，在 ComfyUI 里给相机加一段运镜，然后渲染一张图。全程只用鼠标。

需要先[把插件挂到 ComfyUI](../README.zh-CN.md#挂到-comfyui可选)，并启动 ComfyUI。

## 先认识三个节点

| 节点 | 作用 |
|---|---|
| 🏛️3D Stage | 3D 场景，里面就是和独立版一样的编辑器 |
| 🎥Camera Control | 给相机加运镜，例如环绕、推近、震动 |
| 🎬Shots out | 把镜头渲染成图片，交给后面的节点 |

在 ComfyUI 画布的空白处，按住中键拖动是移动画布，滚轮是放大缩小。

## 1. 把场景带过来

在独立工作室点右上角 <img src="media/tutorial/zh-CN/top-comfy.png" height="36" align="absmiddle" alt="打开 ComfyUI">。ComfyUI 会打开一个新工作流，里面的 3D Stage 和 Shots out 已经连好，场景就是刚才做的那个。

也可以在 ComfyUI 里自己添加 3D Stage，再在节点的 <img src="media/tutorial/zh-CN/c-project.png" height="32" align="absmiddle" alt="c-project"> 里选项目。

## 2. 接管编辑

同一个项目同一时间只能在一边编辑。独立工作室还开着这个项目时，3D Stage 上会显示：

<img src="media/tutorial/zh-CN/c-readonly.png" height="32" align="absmiddle" alt="c-readonly">

1. 点它一下，浏览器会弹出确认框，点**确定**。
2. 变成 <img src="media/tutorial/zh-CN/c-editing.png" height="32" align="absmiddle" alt="c-editing">，就可以在这里改了。独立工作室那边会变成只读，并自动跟随这里的修改。

没有接管也能连线和渲染，但在这里改的场景不会存进项目。

## 3. 添加运镜节点

1. 在画布空白处点**右键**，依次选 <img src="media/tutorial/zh-CN/c-addnode.png" height="30" align="absmiddle" alt="c-addnode"> → <img src="media/tutorial/zh-CN/c-cat.png" height="26" align="absmiddle" alt="c-cat"> → <img src="media/tutorial/zh-CN/c-cc.png" height="26" align="absmiddle" alt="c-cc">。
2. 把新节点拖到 3D Stage 的左边。
3. 从它右侧的 <img src="media/tutorial/zh-CN/c-out.png" height="28" align="absmiddle" alt="c-out"> 按住圆点，拖到 3D Stage 左侧的 <img src="media/tutorial/zh-CN/c-in.png" height="28" align="absmiddle" alt="c-in"> 再松开。

## 4. 把运镜用到镜头上

**只连线，相机还不会动**，要在 Shot Edit 里指定给哪个镜头。

1. 在 3D Stage 编辑器的底部点 <img src="media/tutorial/zh-CN/c-shotedit.png" height="31" align="absmiddle" alt="c-shotedit">。看不到轨道时，把上方的分隔线往上拖。
2. 在 Camera1 这条轨道上点 <img src="media/tutorial/zh-CN/c-plus.png" height="19" align="absmiddle" alt="c-plus">，选 <img src="media/tutorial/zh-CN/c-plus-item.png" height="28" align="absmiddle" alt="c-plus-item">。
3. 轨道上出现 <img src="media/tutorial/zh-CN/c-trackbtn.png" height="19" align="absmiddle" alt="c-trackbtn">，就是接上了。

## 5. 选一种运镜

1. 在 Camera Control 节点上点 <img src="media/tutorial/zh-CN/c-motion.png" height="32" align="absmiddle" alt="c-motion">，选一种运镜，例如 **impact_shake (冲击震动)**。
2. 回到 3D Stage 点 <img src="media/tutorial/zh-CN/c-play.png" height="34" align="absmiddle" alt="c-play"> 看效果。
3. 太强或太弱就改 `strength`（强度），太快或太慢就改 `speed`（速度）。

## 6. 渲染一张图

1. 在 Shots out 节点上，把 **Camera** 选成 **Camera1**。
2. **quality** 是画质：**draft (草稿)** 最快，**film (胶片)** 效果更好。
3. **frame** 填要渲染第几帧，`0` 是第一帧。
4. 从右侧的 <img src="media/tutorial/zh-CN/c-slot-frame.png" height="28" align="absmiddle" alt="c-slot-frame"> 按住圆点，拖到画布空白处松开，在弹出的列表里选“预览图像”：

   <img src="media/tutorial/zh-CN/c-preview-item.png" height="64" align="absmiddle" alt="c-preview-item">

5. 点一下新出现的“预览图像”节点，再点它上方工具条里的 <img src="media/tutorial/zh-CN/c-run-node.png" height="40" align="absmiddle" alt="c-run-node">，只运行到这个节点。也可以点顶部的 <img src="media/tutorial/zh-CN/c-run.png" height="40" align="absmiddle" alt="c-run"> 运行整个工作流。
6. 渲染完，图片显示在“预览图像”里。

“预览图像”只存临时文件。要保留图片，换成“保存图像”节点。

## 单帧和整段

| 输出 | 得到什么 |
|---|---|
| <img src="media/tutorial/zh-CN/c-slot-frame.png" height="28" align="absmiddle" alt="c-slot-frame"> | 一张图，就是上面填的那一帧 |
| <img src="media/tutorial/zh-CN/c-slot-image.png" height="28" align="absmiddle" alt="c-slot-image"> | 整个镜头的所有帧，可以接视频节点 |

先用 `frame` 看一张，满意了再接 `image` 出整段，省时间。

## 遇到问题

- **点了“接管”没反应**：浏览器拦住了确认框。换 Chrome 或 Edge 这类普通浏览器打开 ComfyUI 再试。
- **播放时相机不动**：回到第 4 步，看轨道上有没有 <img src="media/tutorial/zh-CN/c-trackbtn.png" height="19" align="absmiddle" alt="c-trackbtn">，再确认 `motion_script` 不是“reset (重置)”。

## 接下来

- [ComfyUI 和独立工作室来回切换](COMFY_ROUNDTRIP.md)
- [基础教程：用 Agent 搭场景](TUTORIAL_AGENT.zh-CN.md)：只靠对话搭场景、做镜头、改图
- [10 分钟上手](QUICKSTART.md)：从示例项目做到成片
