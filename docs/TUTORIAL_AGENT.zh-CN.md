<p align="center"><a href="TUTORIAL_AGENT.md">English</a> · <b>简体中文</b> · <a href="TUTORIAL_AGENT.ja.md">日本語</a></p>

# 基础教程：用 Agent 搭场景

不动手建模，只和 Agent 对话，从空场景做出一座喷泉石龛、一段 5 秒的镜头，再在画面上圈一圈让它改图。

下面是一次真实的对话。**你**说的话是原文；**Agent** 的回复保留主要内容，省略了和教程无关的部分。这次用的是 Claude Code，用 Codex 或 Antigravity 时也可以这样说。

## 准备

1. 把 Agent 接上 RTVP，只需要做一次。在插件文件夹里运行：

   Windows：

   ```shell
   .venv\Scripts\python tools\setup_agent_hosts.py --claude
   ```

   macOS / Linux：

   ```shell
   .venv/bin/python tools/setup_agent_hosts.py --claude
   ```

   用 Codex 或 Antigravity 时，把 `--claude` 换成 `--codex` 或 `--antigravity`。装好后重开 Agent。
2. 启动独立工作室，在浏览器里打开它。顶栏出现 <img src="media/tutorial/zh-CN/a-link.png" height="26" align="absmiddle" alt="Agent 通道已连接"> 就可以开始了。

工作室和 Agent 的对话窗口并排放，Agent 每改一步，工作室里马上就能看到。

## 第 1 步：新建空场景

> **你**：新建空场景

> **Agent**：空场景建好了，里面只有参考网格，没有相机、灯和物体。原来的项目已先保存。新项目暂时叫 `untitled`，还没有存成文件，想留下来就给我一个名字。

Agent 用的工具：`rt_project`

## 第 2 步：说出想要的场景

> **你**：请使用 Three.js，建一个「圆明园 3D 数字复原」场景。具体要求：
>
> 1. 3D 园林场景，包含湖泊、 道路、植被、亭台楼阁和西洋楼建筑群。
> 2. 重点展示海晏堂、大水法、观水法等建筑，建筑需要有一定细节。
> 3. 添加天空、灯光、阴影、雾效和动态水面，

> **Agent**：这段需求我直接在当前空场景里做。先看手册里建模、地形、水面和场景模块怎么用，再决定怎么搭。

> **你**：随便建个模型意思一下

> **Agent**：好，那就简化：只做一座小的「大水法」石龛加喷泉水池，配上草地、天空、阳光、薄雾和一台相机。

Agent 建好模型后，先看四个角度的预览图，自己发现了问题：

> **Agent**：形状认得出来，但山花和两个水盘悬空了，往下放一点。同时把环境、阳光和相机一起配好。

> **Agent**：太阳光的参数名我写错了，建成了点光源，改成平行光，再把工作室视图切到这台相机。

> **Agent**：一座简化的「大水法」建好了，在工作室里就能看到，视图已经切到相机 `Cam1`。场景里有带拱门和立柱的石龛、喷泉水池、草地、40 棵树，还有天空、带阴影的太阳光和薄雾。
>
> 这只是示意：没有海晏堂、观水法、湖泊、道路和中式亭台；水面和喷泉是静止的；造型是凭大致印象搭的，不是按史料复原。

Agent 用的工具：`rt_apply_stage_ops`（建模、种树、天空、灯光、相机）、`rt_capture_preview`

**学到什么**：要求可以随时改。说到一半想简单点，直接说就行，不用重新开始。

## 第 3 步：让镜头动起来

> **你**：随便做点镜头运动

> **Agent**：做一个 5 秒的弧线镜头：从左侧低处贴着喷泉起步，边绕边升高，最后停在右侧能看全石龛的位置，全程对准石龛。

Agent 先渲染了首、中、尾三帧来检查：

> **Agent**：三帧一模一样，相机没有动。曲线其实已经绑好了，很可能是我改完马上就渲染，用到的还是改动前的场景。重新渲染一次就能确认。

> **Agent**：镜头运动加好了，首、中、尾三帧构图正常，没有穿模。想看完整运动，在工作室里点播放就行。橙色的线是相机路径，可以直接拖控制点改。

Agent 用的工具：`rt_apply_stage_ops`（目标点、相机、路径曲线）、`rt_render_shot`（`frames=first,mid,last`）

自己看效果：点 <img src="media/tutorial/zh-CN/start.png" height="34" align="absmiddle" alt="回到开头"> 回到开头，再点 <img src="media/tutorial/zh-CN/play.png" height="34" align="absmiddle" alt="播放">。

**学到什么**：先出三帧，没问题再出整段，省时间。如果改完后画面没变化，让 Agent 再渲染一次。

## 第 4 步：把预览发到监视器

> **你**：预览镜头发监视器

> **Agent**：整段预览视频已经渲染好，发到监视器了：120 帧、5 秒，草稿画质，960×540。监视器现在还没打开，点工作室右上角的“打开监视器”就能看到这段视频。

> **你**：打开监视器

> **Agent**：监视器打开了，正在播放刚才那段镜头预览。底部是缩略图，最左边的就是这段视频，旁边是之前的三帧和预览图。

也可以自己点工作室右上角的 <img src="media/tutorial/zh-CN/top-monitor.png" height="36" align="absmiddle" alt="打开监视器">。

Agent 用的工具：`rt_render_shot`。渲染结果会自动出现在监视器里。

## 第 5 步：圈出来让 Agent 改

文字说不清是哪棵树，直接在画面上圈：

1. 在监视器底部点一张缩略图，选要改的画面。
2. 点 <img src="media/tutorial/zh-CN/a-pen.png" height="34" align="absmiddle" alt="画笔">，把要改的地方圈起来。
3. 在最下面的输入框里写一句话，确认右侧选中的是 <img src="media/tutorial/zh-CN/a-claude.png" height="31" align="absmiddle" alt="Claude">，按回车或点 <img src="media/tutorial/zh-CN/a-send.png" height="42" align="absmiddle" alt="发送"> 发送。名字前是绿点，表示它在线。

> **你**（在监视器里）：去掉红圈内后面的树
>
> <img src="media/tutorial/zh-CN/a-circle.png" height="90" align="absmiddle" alt="红圈里的两棵树">

> **Agent**：收到监视器里的反馈，红圈里是左后方的两棵树。整片树林是一个物体，所以不能直接删单棵，我先算出圈里对应的是哪两棵。

> **Agent**：红圈里的两棵树去掉了，其他树和镜头都没动。新的整段预览已经发到监视器。原来的树林数据还留着，想恢复就说“把树加回来”。
>
> <img src="media/tutorial/zh-CN/a-circle-after.png" height="90" align="absmiddle" alt="去掉两棵树之后">

Agent 用的工具：`rt_get_review_feedback`（读文字和红圈的位置）、`rt_apply_stage_ops`、`rt_render_shot`

用 Claude Code 时，监视器里一发送，Agent 就会自动开始改。用其他 Agent 时，如果它没有反应，到对话里说一句“看反馈”。

监视器里还有这些工具：

| 工具 | 用来做什么 |
|---|---|
| <img src="media/tutorial/zh-CN/a-pen.png" height="34" align="absmiddle" alt="画笔"> | 随手圈画 |
| <img src="media/tutorial/zh-CN/a-cam.png" height="34" align="absmiddle" alt="镜头"> | 画一条相机路线 |
| <img src="media/tutorial/zh-CN/a-select.png" height="34" align="absmiddle" alt="选择"> | 圈出一个物体或一块区域 |
| <img src="media/tutorial/zh-CN/a-arrow.png" height="34" align="absmiddle" alt="箭头"> | 标出移动的方向 |
| <img src="media/tutorial/zh-CN/a-view.png" height="34" align="absmiddle" alt="查看"> | 回到普通查看，可以播放视频 |

看完点右上角的“返回工作室”，回到 3D 画面。

## 可以照着说的话

| 想做什么 | 可以这样说 |
|---|---|
| 看场景 | 看看现在场景里有什么 |
| 加东西 | 在喷泉旁边放一个站着的角色 |
| 改光线 | 换成黄昏，灯光暖一点 |
| 改镜头 | 镜头慢一点，最后停在石龛正面 |
| 看效果 | 先渲染首、中、尾三帧给我看 |
| 出成片 | 用胶片画质渲染整段视频 |
| 反悔 | 撤销刚才的修改 |
| 保存 | 把项目保存成 fountain |

## 用得更顺

- **一次说一件事**，看到结果再说下一件。
- **说清楚位置和大小**，例如“左后方”“大约 3 米高”。说不清就到监视器里圈。
- **让它说没做到的部分**。Agent 会简化，问一句“哪些没做”就清楚了。
- **渲染在你自己的电脑上，不花钱**。要上传图片或使用付费模型时，Agent 会先问你。

## 接下来

- [基础教程：独立版](TUTORIAL_STANDALONE.zh-CN.md)：自己动手搭场景
- [基础教程：ComfyUI 版](TUTORIAL_COMFYUI.zh-CN.md)：把场景接到 ComfyUI
- [Agent 接入细节](AGENT_HOSTS.md)
