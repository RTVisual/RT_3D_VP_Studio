# 和 ComfyUI 双向往返（M5）

独立模式做的东西可以随时拿回 ComfyUI 精修；ComfyUI 里的工作流也可以导入成独立项目。代码在 `rt_vp/comfy_export.py`。

## 1. 导出：项目或镜头 → ComfyUI 工作流

导出的是**普通的 ComfyUI 工作流**（界面格式，节点、连线、分组都可以直接编辑）。有四种内容：

| `gen` | 内容 | 节点数（g5 场景） |
|---|---|---|
| `none` | 🏛️3D Stage（场景）→ 🎬Shots out（镜头 + 所选通道）→ 每个通道一个 Save Image；`minimal` 时只有前两个 | 4（2 个通道） |
| `i2i` | 渲染第一帧 → Krea-2 Turbo 图生图 | 13 |
| `flf2v` | 渲染首帧、尾帧 → 各做一次 Krea-2 图生图 → MiniMax H3 首尾帧视频（带音频） | 36 |
| `h3` | 渲染首帧、尾帧直接进 MiniMax H3 | 21 |

- **节点图**：和 `rtvp.py generate` 用的完全相同（步数、采样器、模型文件、H3 帧数规则），所以在 ComfyUI 里运行，得到的就是同一个结果。H3 默认使用核心节点 int8 + 8 步加速 LoRA；如果目标 ComfyUI 装了 ComfyUI-QuantFunc 并有对应文件，自动改用 int4 版本。
- **不带 ⏱️Time Set（0.8.5）**：舞台用项目自己的时间范围和画面尺寸（场景 `meta`，也就是播放条上的开始 / 结束帧）。用户在 ComfyUI 里自己连上 time date 时，以 time date 为准。
- **镜头**：`shot` 写相机名，或 `all`（`__all__`）导出全部镜头（Shots out 的 “All Cameras”），`__each__` 导出每个镜头各一份（“Each Camera”）。Shots out 的通道和画质（含 LUT）按请求里的 `passes` / `quality`。
- **工作室顶栏“打开 ComfyUI”**（0.8.5）：用“渲染镜头”面板里的镜头、通道和渲染设置导出 `minimal` 工作流，送进 ComfyUI 工作流库，再用 `?rtvp_workflow=<库里的路径>` 打开 ComfyUI；插件在那边新建一个空白工作流页并载入它。接口和 MCP 的返回里也有这个 `open_url`。
- **分组**：渲染、Krea-2 关键帧、H3 视频各占一个分组，标题写明镜头名。
- **怎么生成**：先在 ComfyUI 的 API 格式里搭好节点图，再按目标 ComfyUI 的 `/object_info` 转成界面格式。控件顺序、seed 后面的 `fixed`、SaveVideo 的嵌套选项（`format.codec`）都按节点定义生成，不针对单个节点写死。
- **ComfyUI 没开时**：只导出项目工作流（`none`），改用内置的节点定义。生成工作流必须连上 ComfyUI。

用法：

```bash
python3 rtvp.py comfy-export 项目.rtvp.json --shot Cam1 --gen flf2v --prompt "描述整个画面" --send
```

- 文件写到 `<数据目录>/output/rtvp_comfy/<名称>_<镜头>_<gen>.json`，旁边还有一份 `.api.json`（API 格式）。
- `--send` 会把工作流放进 ComfyUI 的工作流列表（`workflows/rtvp/...`，通过 ComfyUI 的 userdata 接口写入），在 ComfyUI 左侧的“工作流”里打开即可。**不会自动提交运行**。
- ComfyUI 的地址：`--comfy-url`，或环境变量 `RTVP_COMFY_ENGINE_URL`，默认 `http://127.0.0.1:8188`。

其他入口：
- **独立工作室**：在“渲染镜头”面板下方的“在 ComfyUI 中打开”里选内容、填提示词，点“发送到 ComfyUI”。镜头和通道沿用面板上方的选择。
- **HTTP**：`POST /rt_3d_vp/standalone/comfy_export {shot, gen, passes, prompt, ..., send}`。
- **MCP**：`rt_open_in_comfyui`。

## 2. 导入：ComfyUI 工作流 → 项目

```bash
python3 rtvp.py import 工作流.json [--node <3D Stage 节点 id>] [--name 项目名]
```

这条命令会把工作流里第一个（或指定的）🏛️3D Stage 节点的场景存成 `.rtvp.json` 项目。`rtvp.py serve 工作流.json` 也能直接打开一个工作流（作为未保存的项目），这一点和之前一样。

## 3. 同一个项目，两边轮流编辑（S1，0.8.2）

导出和导入是复制；S1 让 ComfyUI 的 🏛️3D Stage 节点和独立工作室**共用同一个项目文件**（`user/rtvp_projects/<名字>.rtvp.json`），同一时间只有一边编辑。内核在 `rt_vp/project_link.py`，节点这边在 `web/js/project_link_client.js`。

- **关联**：场景里带 `meta.rtvp_project = {file, revision}`。工作室保存到项目文件夹的项目都会带上它，所以从工作室“发送到 ComfyUI”的工作流天生就是关联的。在 ComfyUI 里，3D Stage 节点顶部的 `project` 下拉可以选一个项目（用它替换节点的场景），也可以“用当前场景新建项目”，或选“不关联”。
- **编辑锁**：项目旁边的 `<文件>.lock`，持有者每 5 秒续一次，20 秒没续就自动失效。只有持有者能写项目文件，写入时还会核对版本号，避免覆盖别人刚存的版本。
  - 工作室：有页面开着时持有锁；没有页面开着时自动释放，不会挡住 ComfyUI。
  - ComfyUI 节点：锁空闲时，第一次编辑就会拿到锁；工作室正在编辑时，节点是只读的，按钮显示“只读：独立工作室 正在编辑 · 点此接管”。
  - **接管**：任何一边都可以接管，另一边会变成只读。工作室顶部出现提示条和“接管编辑”按钮；节点上则是 edit 按钮。
- **跟随**：没拿着锁的一边每 5 秒检查一次项目文件，有新版本就自动载入。所以在一边改完，另一边几秒内就能看到。
- **运行时**：ComfyUI 执行 3D Stage 节点时，如果项目文件比节点里缓存的场景新，就用项目文件出片。即使浏览器标签页没刷新，也不会渲染旧版本。
- **在独立工作室打开**：节点上的按钮依次做三件事：保存节点当前的场景，把节点图带来的内容烘焙进项目（见下面的 S2），交出锁；然后打开 `http://127.0.0.1:8199/studio?project=<文件>`。工作室要先用 `rtvp serve` 启动。
- **接口**（两个宿主都有）：`GET /rt_3d_vp/project/link/list|info|scene`、`POST /rt_3d_vp/project/link/lock|save|create|bake`（只接受 JSON，文件限定在项目文件夹内）；工作室另有 `POST /rt_3d_vp/standalone/project/takeover`。
- **测试**：`tests/comfy/s1_link_check.py`（20 项，含“在独立工作室打开”的交接）。用一个真实 ComfyUI 页面和一个工作室页面，跑完整个流程：工作室持锁、节点只读并跟随、工作室修改后节点跟上、ComfyUI 接管、工作室拒绝写入、ComfyUI 修改后工作室跟上、ComfyUI 关闭后工作室自动拿回锁。

## 3b. 把节点图的内容烘焙进项目（S2，0.8.2）

3D Stage 在 ComfyUI 里会从节点图拿到一些东西：stage_in 带来的物体和相机（常经过 🛠️stage_edit 筛选）、外接模型、上游的 Shot Edit 镜头、🎥Camera Control 的运镜（📈Curves 的数值在里面）、⏱️time set 的时间。没有节点图时（独立工作室），内核会把这些上游内容去掉，所以要先“烘焙”成普通数据。内核在 `rt_vp/bake.py`。

| 内容 | 烘焙后 |
|---|---|
| stage_in 的物体、相机，外接模型 | 普通物体，带 `baked: {from, node, at}` 来源标记 |
| 上游镜头 | 普通镜头，带来源标记 |
| Camera Control / Curves 运镜 | 镜头里按端口名保存的数据包，带 `_baked`；`appliedPorts` 保留 |
| Time Set | 写进场景的帧数、帧率和分辨率 |

- **什么时候烘焙**：
  - 在 3D Stage 节点上点“在独立工作室打开”时。优先用这个节点上次执行的结果（`stage_out`，最完整）；没执行过就用节点里的场景。
  - 工作室打开项目时，如果场景里还有上游标记，也会自动烘焙，并提示烘焙了什么。这时项目会显示未保存，下次保存时写进文件。
- **回到 ComfyUI**：如果那条输入还连着，以上游为准，按来源标记替换，不会出现两份。内核的 `build_stage` 和编辑器都这样处理：烘焙的物体、相机会被实时的上游版本替换；烘焙的上游镜头会被同 id 的实时镜头替换；连着的 Camera Control 端口会替换同名的烘焙数据包。输入已经断开的，烘焙的数据就留着当普通数据用。
- **在工作室里改烘焙来的物体**：可以改，也能渲染。但回到 ComfyUI、上游还连着时，会以上游为准。
- **Stage Edit**：它是上下游之间的筛选器，效果体现在下游 3D Stage 收到的 stage_in 里，所以烘焙下游那个 3D Stage 就包含了它。
- **体检**：`baked_items`（提示哪些内容是烘焙来的、来自哪个节点）；`upstream_unbaked`（独立版里还有带上游标记的内容，不连节点图出片时会丢）。
- **接口**：`POST /rt_3d_vp/project/link/bake {file, holder, node_id?, base_revision?}`。只有在锁空闲或本来就由调用方持有时才写入，另一个编辑器持有锁时返回 409。
- **测试**：`tests/comfy/s2_bake_check.py`（14 项）。烘焙后，工作室渲染和 ComfyUI 实时节点图的渲染逐像素一致（shader 和 depth 都是）。
- **运镜面板（S4）**：独立工作室检视面板的“运镜”使用同一套运镜脚本，可以不用 Camera Control 节点，见 `STANDALONE.md`。

## 4. 验证（2026-11-22）

| 检查 | 结果 |
|---|---|
| `tests/comfy/frontend_roundtrip.py`：导出 4 种工作流（g5 只渲染、g5 flf2v、g3 i2i、g1 h3），在真实的 ComfyUI 前端里加载，用 `graphToPrompt` 转回 API 格式，逐个节点、控件值和连线（源节点 + 输出槽位）对照导出器的节点图 | 4/4 通过，0 处差异，0 个异常 |
| 旧版本场景（g3 为 0.7.0，g1 为 0.7.3） | 编辑器打开时会迁移到 0.7.6（版本号和几个计算字段）。把迁移后的场景再导出、再加载一次，结果完全不变，说明差异来自编辑器自身，而不是导出 |
| 导出的项目工作流（g5，shader + depth）在 ComfyUI 里实际运行 | 48 + 48 帧，与 `rtvp.py render` 逐帧一致 |
| 三种生成工作流提交给 ComfyUI | 校验全部通过（模型文件名和下拉选项都有效） |
| `tests/comfy/m5_check.py` | 15/15 通过：离线导出；场景经工作流往返后完全相同（`load_scene`、`ProjectStore.open`、`rtvp.py import`）；重复导出结果一致；发送到 ComfyUI 后能原样读回；工作室接口；MCP；工作室页面上的按钮 |

**未验证**：
- 在 GPU 上实际运行导出的生成工作流。测试用的是一个只加载本插件的 CPU 模式 ComfyUI，所以只做了提交校验；节点图和 M3 里在 GPU 上跑通的那几个相同，只多了 `ImageFromBatch` / `ImageScale` 两种取帧和缩放节点。
- 从 ComfyUI 左侧“工作流”列表里点开导出的文件。测试是用 `loadGraphData` 加载的，侧栏打开走的是同一个函数。
