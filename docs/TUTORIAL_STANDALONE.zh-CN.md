<p align="center"><a href="TUTORIAL_STANDALONE.md">English</a> · <b>简体中文</b> · <a href="TUTORIAL_STANDALONE.ja.md">日本語</a></p>

# 基础教程：独立版工作室

从空白项目开始，搭一个有地面、球、圆柱和角色的小场景，摆好相机，最后渲染一张图。全程只用鼠标，大约 10 分钟。

还没安装的话，先看 [README 的安装部分](../README.zh-CN.md#安装)。

教程里的按钮是中文界面。界面是英文时，点右上角 <img src="media/tutorial/zh-CN/top-menu.png" height="36" align="absmiddle" alt="菜单"> → <img src="media/tutorial/zh-CN/menu-lang.png" height="36" align="absmiddle" alt="语言"> → **中文**。

## 先记住鼠标怎么用

在 3D 画面的空白处按住拖动：

| 操作 | 作用 |
|---|---|
| 左键拖动 | 旋转视角 |
| 中键拖动 | 平移视角 |
| 右键拖动 | 推近、拉远 |
| 左键点物体 | 选中它 |

视图选的是相机（例如 Camera1）时，同样的操作会**真的移动这台相机**。

## 1. 新建项目

1. 点左上角 <img src="media/tutorial/zh-CN/top-project.png" height="36" align="absmiddle" alt="project">。
2. 点 <img src="media/tutorial/zh-CN/pd-pick.png" height="36" align="absmiddle" alt="浏览…"> 选一个文件夹，在“名称”里填项目名，例如 `test`。
3. 点 <img src="media/tutorial/zh-CN/pd-new.png" height="36" align="absmiddle" alt="new">。左上角显示项目名就成功了。

## 2. 放相机、地面和灯

新项目是空的，画面里的网格线只是参考线，不会被渲染。点顶部 <img src="media/tutorial/zh-CN/add.png" height="34" align="absmiddle" alt="Add">，每次选一项，依次加入：

1. <img src="media/tutorial/zh-CN/add-camera.png" height="33" align="absmiddle" alt="Camera"> 相机，名字是 Camera1
2. <img src="media/tutorial/zh-CN/add-grid.png" height="36" align="absmiddle" alt="Grid (网格平面)"> 地面
3. <img src="media/tutorial/zh-CN/add-sun.png" height="33" align="absmiddle" alt="Key Light (Sun)"> 太阳光

## 3. 放两个物体

1. <img src="media/tutorial/zh-CN/add.png" height="34" align="absmiddle" alt="Add"> → <img src="media/tutorial/zh-CN/add-sphere.png" height="33" align="absmiddle" alt="Sphere"> 球
2. <img src="media/tutorial/zh-CN/add.png" height="34" align="absmiddle" alt="Add"> → <img src="media/tutorial/zh-CN/add-cylinder.png" height="33" align="absmiddle" alt="Cylinder"> 圆柱
3. 两个物体刚加进来会叠在一起。选中圆柱，确认左侧的移动工具 <img src="media/tutorial/zh-CN/move.png" height="34" align="absmiddle" alt="移动 (W)"> 亮着，按住物体上的彩色箭头，把它拖到球旁边。

## 4. 把地面放大

1. 点右上角 <img src="media/tutorial/zh-CN/scene.png" height="34" align="absmiddle" alt="Scene"> 打开场景面板。
2. 在列表里点 <img src="media/tutorial/zh-CN/row-grid.png" height="36" align="absmiddle" alt="Grid">。
3. 点左侧的缩放工具 <img src="media/tutorial/zh-CN/scale.png" height="34" align="absmiddle" alt="缩放 (R)">，按住中心的手柄往外拖，放大到约 3.5 倍，让地面铺满画面。

## 5. 用图层管理物体（可选）

物体多了以后，用图层可以一次隐藏一组。

1. 在场景面板的 SCENE LAYERS 旁边点 <img src="media/tutorial/zh-CN/layer-add.png" height="28" align="absmiddle" alt="新建图层 +">，新建一个图层。
2. 点图层条上的 <img src="media/tutorial/zh-CN/layer-pick.png" height="21" align="absmiddle" alt="关联物体 +">，再点一个物体（画面里或列表里都行），它就归到这个图层。
3. 取消勾选 <img src="media/tutorial/zh-CN/layer-check.png" height="19" align="absmiddle" alt="显示 / 隐藏">，这一层的物体会在画面里隐藏；再勾上就回来。

## 6. 摆好相机

1. 点画面右上角的 <img src="media/tutorial/zh-CN/view-select.png" height="30" align="absmiddle" alt="视图选择">，选 **Camera1**。现在看到的就是相机拍到的画面。
2. 点左侧的选择工具 <img src="media/tutorial/zh-CN/select.png" height="34" align="absmiddle" alt="选择 (Q)">，用左、中、右键拖动画面，调到满意的角度。
3. 在场景列表里点 <img src="media/tutorial/zh-CN/row-camera.png" height="32" align="absmiddle" alt="Camera1">，右侧出现相机的参数。
4. 点 <img src="media/tutorial/zh-CN/base-pose.png" height="34" align="absmiddle" alt="Base Pose">，记住这个机位。
5. 以后不小心把相机弄乱了，点 <img src="media/tutorial/zh-CN/base-reset.png" height="34" align="absmiddle" alt="复位"> 就回到记住的机位。

## 7. 多个视图一起看（可选）

| 按钮 | 作用 |
|---|---|
| <img src="media/tutorial/zh-CN/single.png" height="28" align="absmiddle" alt="单视图"> | 一个视图 |
| <img src="media/tutorial/zh-CN/split.png" height="28" align="absmiddle" alt="双视图"> | 两个视图，再点一次在左右和上下之间切换 |
| <img src="media/tutorial/zh-CN/tri.png" height="28" align="absmiddle" alt="三视图"> | 三个视图 |
| <img src="media/tutorial/zh-CN/close-view.png" height="28" align="absmiddle" alt="C"> | 收起 3D 画面，给下面的时间轴让出空间；再点一次恢复 |

- 拖动视图之间的分隔线可以改大小。
- 每个视图右上角都能单独选角度，例如左视图、顶视图或相机。

## 8. 放一个角色

1. 点右上角 <img src="media/tutorial/zh-CN/asset.png" height="34" align="absmiddle" alt="Asset"> 打开素材库。
2. **双击**角色卡片，等几秒，角色会出现在场景中央。单击只是选中卡片，不会加入场景。

   <img src="media/tutorial/zh-CN/asset-character.png" height="122" align="absmiddle" alt="骨骼动作角色白模">

3. 用移动工具 <img src="media/tutorial/zh-CN/move.png" height="34" align="absmiddle" alt="移动 (W)"> 把角色拖到球的另一边。
4. 点 <img src="media/tutorial/zh-CN/single.png" height="28" align="absmiddle" alt="单视图"> 回到一个视图，点 <img src="media/tutorial/zh-CN/scene.png" height="34" align="absmiddle" alt="Scene"> 回到场景面板。
5. 点 <img src="media/tutorial/zh-CN/play.png" height="34" align="absmiddle" alt="播放"> 播放，角色会动起来。再点一次暂停，点 <img src="media/tutorial/zh-CN/start.png" height="34" align="absmiddle" alt="回到开头"> 回到开头。

## 9. 调画面气氛

1. 点 <img src="media/tutorial/zh-CN/env.png" height="30" align="absmiddle" alt="环境">，选 **白天**。天空和环境光一起变化。
2. 点 <img src="media/tutorial/zh-CN/fx.png" height="28" align="absmiddle" alt="成片预览">，在相机视图里直接看接近成片的效果。
3. 想试不同的色彩风格，先取消勾选 <img src="media/tutorial/zh-CN/follow.png" height="24" align="absmiddle" alt="渲染设置">，再点 <img src="media/tutorial/zh-CN/lut.png" height="30" align="absmiddle" alt="LUT"> 选一个，例如 **Kodak 2393** 或 **Fuji Velvia 50**。

这里手选的 LUT 只影响预览。要让渲染出来的图也带上它，在下一步的渲染面板里选同一个 LUT。

点 <img src="media/tutorial/zh-CN/helpers.png" height="34" align="absmiddle" alt="隐藏辅助"> 可以隐藏网格线和相机框，看得更清楚。

## 10. 渲染一张图

1. 点右上角 <img src="media/tutorial/zh-CN/top-render.png" height="36" align="absmiddle" alt="渲染镜头">。
2. “镜头”选 **Camera1**，旁边选 <img src="media/tutorial/zh-CN/r-mode.png" height="36" align="absmiddle" alt="单帧">。
3. “帧号”填 `0`，就是第一帧。
4. “预设”选 **胶片**。只想快速看一眼，就选 **草稿**。
5. 点 <img src="media/tutorial/zh-CN/r-go.png" height="36" align="absmiddle" alt="开始渲染">，等它完成。
6. 点 <img src="media/tutorial/zh-CN/top-monitor.png" height="36" align="absmiddle" alt="打开监视器"> 看结果。看完点“返回工作室”。

图片保存在项目文件夹的 `output/rtvp/<项目名>/Camera1/standalone/` 里。想要整段动画，把“单帧”换成“整段”，会得到图片序列和 MP4。

## 11. 保存，接着去 ComfyUI

- 点 <img src="media/tutorial/zh-CN/top-save.png" height="36" align="absmiddle" alt="保存"> 或按 Ctrl+S 保存。顶栏勾着“自动保存”时会自动存。
- 想用 ComfyUI 的模型继续做，点 <img src="media/tutorial/zh-CN/top-comfy.png" height="36" align="absmiddle" alt="打开 ComfyUI">。它会打开 ComfyUI，并把当前场景放进一个新的工作流。需要先[挂到 ComfyUI](../README.zh-CN.md#挂到-comfyui可选)。

## 接下来

- [基础教程：ComfyUI 版](TUTORIAL_COMFYUI.zh-CN.md)：接着这个场景，加运镜并在 ComfyUI 里出图
- [基础教程：用 Agent 搭场景](TUTORIAL_AGENT.zh-CN.md)：只靠对话搭场景、做镜头、改图
- [10 分钟上手](QUICKSTART.md)：从示例项目做到成片
- [独立版说明](../STANDALONE.md)：全部画质选项和命令行渲染
