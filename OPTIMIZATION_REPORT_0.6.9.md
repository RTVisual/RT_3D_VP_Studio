# RT 3D VP Studio 0.6.8 → 0.6.9 分析与优化报告

> 依据：0.6.8 zip 源码（与 `custom_nodes/RT_3D_VP_Studio` 已安装版本逐文件一致）+ 本机 `user/default/workflows` 下 6 份真实工作流 + 本机 ComfyUI 前端 1.53.6 源码。
> 优化后代码和补丁当时保存在本地，没有随仓库发布。

---

## 一、功能描述核实

| 描述项 | 结论 | 代码依据 / 需修正的说法 |
|---|---|---|
| ComfyUI 节点内嵌 Three.js 实时舞台 | ✅ 属实 | `web/index.html` + iframe，`three.min.js` r1xx，`SceneKeyframeApp` |
| 多视窗（单/左右/上下/四视图）+ 每视口 Shaded/Color/Depth/Normal | ✅ 属实 | `pane_views` / `pane_pass_modes` |
| FBX / GLB / OBJ 导入、TransformControls、层级颜色覆盖、工作室照明 | ✅ 属实 | `model_loader.js`、`gizmo_manager.js` |
| 3D 高斯泼溅（Gaussian Splat） | ✅ 属实（0.7.0 更正） | `scene_manager.js` 里有完整的实例化高斯泼溅渲染器（EWA 协方差投影 + CPU 深度排序）；之前看到的 `THREE.Points` 只是资产预览用的点云。0.7.0 补上了：参与数据通道、1–3 阶球谐视角相关颜色 |
| Scene Layers / stage_edit 非破坏性裁剪 | ✅ 属实 | `RTStageEditNode.edit_stage`、`local_overrides` |
| 第 1 层：关键帧 + CatmullRom 路径曲线 + Look-At | ✅ 属实 | `keyframe_engine.js`、`bezierTrajectory`、`aimMode` |
| 第 2 层：Camera Control / Curves / Audio Curve | ✅ 属实 | Audio 用 numpy STFT + HPSS 分离 vigor/drum |
| **Camera Solver“从实拍视频反求 3D 相机轨迹”** | ⚠️ 夸大 | 实现是**FFT 相位相关**（全图 + 四象限 2D 位移）→ 启发式映射为 pan/tilt/zoom/roll，没有特征点跟踪、本质矩阵或深度，**不是 3D 解算**。建议改称“参考视频运镜估计” |
| 第 3 层：Shot Edit（Blade、scaleConfig、Mix、Imp Cam Override/Delta） | ✅ 属实 | `track_manager.js` |
| Shots out 多通道（shader/color/depth/normal/pose）+ 未连线跳过 | ✅ 属实，但有前提 | 渲染发生在**浏览器 WebGL**，后端 `ev.wait(60s)` 等待 dataURL 回传——**必须有打开的 ComfyUI 浏览器标签页**，无法 headless / API 远程排队 |
| 自动差异化色卡（ID+颜色哈希、黄金角避让） | ✅ 属实 | `_allocateDistinctColorForUnit` |
| 4×4 c2w/w2c 外参 + 3×3 内参 + shot_prompt | ✅ 属实 | `_build_physical_camera_data_and_prompt` |
| **“直接对接 Wan2.1、CameraCtrl、VACE、ControlNet”** | ⚠️ 部分 | 内置目标配置只有 `minmax_h3 / wan_camera_native / wan_move_native / wanvideo_ati / ltx / seedance` 等；CameraCtrl、VACE、ControlNet 是“输出可接”，**没有专门适配**（如 CameraCtrl 的 Plücker、VACE 的 mask 约定） |
| Live Bridge（HTTP 路由 + WebSocket）、mcp_server.py、rt_ctl.py | ✅ 属实 | 零依赖 stdio JSON-RPC |
| MCP 直接返回 Base64 PNG | ✅ 属实 | 最多附 4 张 |
| Agent 指令集 | ✅ 0.6.9 已补全文档（原为 ⚠️ 文档不全） | 前端实际支持 `add_keyframe / update_shot / clear_shots / reset_scene / update_curve / upsert_object / upsert_camera / upsert_curve`，`AGENT_REFERENCE.md` 未列出 |

其他发现：
- `README.md` 仍是 v0.1.4 内容（节点名 `RTCameraDirector` 已不存在）。
- `/rt_3d_vp/cache_vendor` 允许任意本地页面向 `web/vendor/` 写入 JS（仅当文件缺失时），属于供应链风险点，建议改为只接受与内置 SHA256 匹配的内容。
- 所有 `/rt_3d_vp/*` 路由无鉴权；ComfyUI 若以 `--listen 0.0.0.0` 运行，局域网任何人都能驱动 live_command 并读取场景。

---

## 二、保存 / 加载优化（已实施，功能不变）

### 2.1 诊断：工作流为什么动辄 0.5–1.8 MB

对真实工作流的拆解：

| 问题 | 证据 | 占比 |
|---|---|---|
| **场景存了两份** | ComfyUI 前端 1.53 的 `serialiseWidgetValues` 同时输出 `widgets_values` 与 `widgets_values_named`，插件只改写前者 | 文件中场景体积 ×2 |
| **稠密关键帧冗长** | 每帧一个 `{"frame":12,"value":[x,y,z],"interpolation":"smooth"}`，键名占大半 | 关键帧占场景 JSON 的 **71–90%** |
| **相同轨道重复** | 相机 `originalKeyframes`、`fbxBakedKeyframes`、各镜头 `cameraOverrides.originalKeyframes` 常常是同一份 200 帧数据 | 每份 ~31 KB |
| 旧格式残留 | 老工作流 `properties.spark_scene_data` + `properties.scene_json` + widget 三份 | 老文件 ×3 |

性能热点：
1. ComfyUI 的 ChangeTracker / 自动保存在几乎每次鼠标抬起、按键时调用 `graph.serialize()` → 插件 `onSerialize` 每次都完整执行 `exportSceneJSON()`（深拷贝所有相机、逐镜头编译 prompt）。
2. `localStorage.setItem` 钩子：只要字符串含 `RT3DStage` 且 >150 KB，就整包 `JSON.parse → sanitize → stringify`，而且 `sanitizeSceneDictInPlace` 会给每台相机**新增**一份 `keyframes = originalKeyframes` 拷贝——等于在存储副本里反向膨胀。它还会对**所有节点**第一个以 `{` 开头的 widget 下手，可能误改其他插件的数据。
3. `exportSceneJSON({forRuntimeStream:true})` 调用 `compileCameraPromptAndPreflight()` 两次。

### 2.2 实施的改动

| # | 改动 | 文件 |
|---|---|---|
| 1 | **无损紧凑格式 `$rtpack` v2**：稠密关键帧按列存储（连续帧记 `f0+n`），插值统一时只存一次，完全相同的轨道入池去重；仅作用于工作流文件，内存中的 `widget.value` 与发往后端的 prompt 仍是普通 JSON | `rt_3d_vp_studio.js`（`rtPackSceneJsonString` / `rtUnpackSceneJsonString`） |
| 2 | `onSerialize` 只写一份：`widgets_values[idx]` 存紧凑串，删除 `widgets_values_named.scene_json`（已核对前端 1.53.6：缺键时回退默认值，插件 `onConfigure` 再从 `widgets_values` 恢复） | 同上 |
| 3 | `onConfigure` 与 6 处读取 `scene_json` 的位置透明解码；旧工作流（普通 JSON / properties 旧格式）照常加载 | 同上 |
| 4 | **onSerialize 导出缓存** `exportSceneJSONCached()`：签名 = 场景修订号 + iframe 交互计数（pointer/key/wheel/message/input 任一事件即失效）+ 当前帧 + 轨道相机 + 全部视图状态；没有任何变化时直接复用上次导出 | `scene_io.js`、`app.js` |
| 5 | localStorage 钩子：已是紧凑格式直接放行；只处理 RT 节点；不再注入相机 keyframes 冗余 | `rt_3d_vp_studio.js` |
| 6 | 运行时导出只编译一次 prompt/preflight | `scene_io.js` |
| 7 | 后端 `rt_unpack_scene_obj` 兜底解码（外部脚本把工作流直接转成 API prompt 时也能跑） | `nodes.py` |
| 8 | 精简：删除 3 个 `.bak`（1.1 MB）；路由表从“两份手工列表”合并为单表；相机摘要去重；去掉重复 import；版本号统一为 0.6.9（含所有 `?v=` 缓存参数） | `__init__.py` 等 |

### 2.3 对比结果（实测，真实工作流）

**场景数据（单节点，文件内实际占用）**

| 工作流#节点 | 优化前 | 优化后 | 降幅 |
|---|---:|---:|---:|
| RT_studio#135 | 525 KB | 91 KB | −82.6% |
| RT_studio1#121 | 303 KB | 58 KB | −80.7% |
| RT_studio1#125 | 221 KB | 31 KB | −85.8% |
| rt_scene_tem#19 | 471 KB | 78 KB | −83.5% |
| rt_scene_tem#22 | 461 KB | 44 KB | −90.4% |
| rt_scene#2 | 554 KB | 191 KB | −65.5% |
| test-spark-test3#105 | 291 KB | 35 KB | −87.9% |
| **合计** | **2 981 KB** | **565 KB** | **−81.0%** |

**整份工作流文件**

| 文件 | 优化前 | 优化后 | 降幅 |
|---|---:|---:|---:|
| RT_studio.json | 545 KB | 128 KB | −76.5% |
| RT_studio1.json | 526 KB | 118 KB | −77.5% |
| rt_scene_tem.json | 930 KB | 148 KB | −84.1% |
| rt_scene.json | 998 KB | 205 KB | −79.4% |
| test-spark-test3.json | 1 777 KB | 995 KB | −44.0%（其余是非 RT 节点） |
| Unsaved Workflow (3).json | 1 277 KB | 136 KB | −89.4% |

**正确性**
- JS 编码 → JS 解码：12/12 节点与原始 JSON **逐值一致**；编码 ≤5 ms、解码 ≤4 ms（230 KB 场景）。
- JS 编码 → Python `rt_unpack_scene_obj`：12/12 一致。
- 全部 11 个前端模块 `node --check`（ESM）通过；Python `ast` 解析通过。
- 包体：10.8 MB → 9.9 MB（删 .bak）。

**运行时收益（按机制推算，未在浏览器里计时）**
- ComfyUI 每次 serialize：在 Stage iframe 未被操作时，从“完整导出（深拷贝 + N 次 prompt 编译）”变为一次字符串签名比较。
- localStorage 自动保存：紧凑工作流从“parse + stringify 整包”变为一次 `includes` 检查。
- ComfyUI 自身的撤销历史（每步存整图）与 localStorage 配额压力按文件体积同比下降约 80%。

### 2.4 兼容性与风险
- 0.6.9 读取任何旧工作流 ✅；**0.6.8 读取 0.6.9 保存的工作流 ❌**（旧版不认 `$rtpack`），升级后请勿回退插件版本，或回退前用旧版重新保存。
- 未做浏览器端到端测试（需替换已安装插件并重启 ComfyUI），建议按下列步骤验证：打开 `RT_studio.json` → 检查场景/相机/镜头 → 另存 → 重新加载 → 比对；复制粘贴 Stage 节点；跑一次 Shots out。

### 2.5 后续可做但本次未动（需要更大回归）
- `cameraOverrides` / `embeddedControlPackets` 中与相机默认值相同的字段省略（预计再降 10–20%）。
- 撤销栈：现在每步存整份场景字符串（50 步 × 200 KB ≈ 10 MB/节点），可改为 JSON Patch 增量。
- `rt_3d_vp_studio.js`（442 KB）、`track_manager.js`（330 KB）、`scene_manager.js`（269 KB）单文件过大，大量 `?.` 防御链与 `JSON.parse(JSON.stringify())` 深拷贝，建议按“场景模型 / 渲染 / UI / 桥接”拆分并引入 `structuredClone`。

---

## 三、架构与流程：更科学、更简洁的调整建议

### 3.1 现状架构
```
3D Stage(iframe, Three.js) ──scene_json(STRING widget)──► Python 节点 ──► Shots out
        ▲                                                        │
        │      WebSocket 请求渲染  ◄────────────────────────────┘
        └──── 浏览器 WebGL 离屏渲染 → dataURL PNG → HTTP 回传 → numpy 张量
Agent ─► mcp_server.py ─► /rt_3d_vp/live_command ─► WebSocket ─► 浏览器执行
```
核心问题：**“场景真相”只存在于浏览器 iframe**。Python 只拿到导出快照，渲染与 Agent 操作都必须绕回浏览器。

### 3.2 建议
1. **场景文档单一真相（Scene Document）**：定义带版本号的 `rt-scene` JSON Schema（对象/相机/曲线/镜头/层），前后端共用一个纯函数求值器（`evaluate(scene, frame) → 相机矩阵/物体变换`）。目前 JS 与 Python 各写了一套相机求值（`_evaluate_camera_at_frame` vs `getEffectiveCameraStateForShot`），历次 CHANGELOG 里大部分 bug（Override/Delta 漂移、曲线二次叠加、±180° 翻转）都是两套逻辑不一致导致的。
2. **渲染可脱离浏览器**：保留浏览器预览，但为 Shots out 增加 headless 渲染后端（优先 `pyrender`/`moderngl` 只做 color/depth/normal/ID 这类无光照通道——这些恰恰是视频模型最需要的；shader 通道再走浏览器）。这样 API 排队、远程 GPU、Agent 批量生成都不再依赖开着的标签页，也省掉 dataURL PNG 的编解码与 HTTP 体积。
3. **节点收敛**：现在 12 个节点里 `GroupSwitch/SelectCase/PassThrough` 是通用工具，与 VP 无关，可拆出或用 ComfyUI 原生子图替代；`TimeSet` 可并入 Stage 的 `TIME_DATA`。核心链路保持 `Stage → (stage_edit) → Shots out` 三个节点即可。
4. **对齐当前视频模型的控制形态**（2025–2026 主流）：
   - 相机：输出 **Plücker 射线嵌入**（CameraCtrl / AC3D / 多数相机可控 DiT 直接用）与 RealEstate10K 格式位姿文本；
   - 实例：色卡之外输出**逐对象 mask 序列 + 对象 ID JSON**（VACE、Wan-Move、各类 subject-control 用 mask 而非颜色）；
   - 运动：现有 `tracks_2d` 投影轨迹可直接输出为 **ATI / Wan-Move 点轨迹**格式（已部分实现，建议标准化）；
   - 首帧：Shots out 的 frame 输出 + 文本 prompt 组合成 I2V 首帧条件。
5. **3DGS 与 Solver 的定位**：要么接入真正的 3DGS 渲染（如 gsplat.js / Spark 的 WebGL 排序渲染），要么在 UI 中明确标注“点云预览”；Camera Solver 可选接入 MegaSaM / VGGT / DUSt3R 一类前馈位姿估计模型做真正 3D 反解，FFT 方案保留为“快速估计”。
6. **存储外置可选**：场景超过阈值时写入 `input/rt_scenes/<hash>.rtscene.json`，工作流只存引用 + hash（类似 LoadImage）。版本管理、Agent 读写、diff 都会变容易。

---

## 四、让 AI Agent 更灵活、更全面、更自由介入的具体方案

### 4.1 现状不足
| 问题 | 影响 |
|---|---|
| `rt_apply_stage_ops.ops` 的 schema 是 `items: {type: object}` | Agent 只能靠文档猜参数，错误要等浏览器执行后才知道 |
| `rt_apply_stage_ops` / `rt_capture_preview` 不能指定 `node_id` | 多个 Stage 时只能操作“当前聚焦”的那个 |
| 每次调用都返回完整场景摘要 | 大场景浪费上下文 |
| 无检查点/回滚、无 dry-run | Agent 不敢大胆尝试 |
| 只能操作 Stage 内部，不能改 ComfyUI 图（加节点、连线、改 Shots out 以外的下游参数） | “一键生视频”实际依赖用户事先搭好的图 |
| 生成结果拿不回来 | `queue_workflow` 后 Agent 看不到生成的视频帧，闭环断在最后一步 |
| 所有能力依赖浏览器标签页 | 关掉页面 Agent 就失明 |
| 8 个已实现 op 未写进文档 | 能力被浪费 |

### 4.2 方案（按优先级）

**P0：工具接口加固（改 `mcp_server.py` + `AGENT_REFERENCE.md`，1–2 天）**
1. 为每个 op 写完整 JSON Schema（用 `oneOf` 按 `action` 区分），MCP 侧先校验，错误立即返回，并补全 8 个隐藏 op 的文档。
2. 所有工具加 `node_id` 参数；`rt_inspect_stage` 加 `fields` / `detail: "summary"|"full"` 与 `ids` 过滤，ops 结果只回传**变更 diff**。
3. 新增 `rt_checkpoint(name)` / `rt_restore(name)` / `rt_undo(n)`（前端已有撤销栈，直接暴露）与 `dry_run: true`（只校验不执行）。
4. 统一 ID：所有 op 接受 `id` 或 `name`，返回解析后的真实 ID，杜绝批量 add 时 ID 冲突（这也是你记忆里记录过的坑）。

**P1：从“操作 Stage”到“操作整条流程”（1 周）**
5. `rt_graph_ops`：读/改 ComfyUI 当前图（加节点、连线、设 widget），走前端 `app.graph` API，让 Agent 能自己把 Shots out 接到 Wan/VACE/LTX 工作流。
6. `rt_queue_and_wait(prompt_id)` + `rt_fetch_outputs`：排队后等待完成，返回输出视频的抽帧拼图（如 4×4 contact sheet），Agent 可以**看着成片**决定改镜头还是改 prompt——这才是完整闭环。与已安装的 comfy-mcp 可直接配合。
7. `rt_list_assets` / `rt_import_asset(path|url)`：浏览 `input/3d_assets`，导入 FBX/GLB/背景图，并返回包围盒尺寸，Agent 摆放时不必猜比例。
8. 语义查询：`rt_query(“Hero 在 Camera1 画面中占比/是否被遮挡/是否出画”)`，前端用投影 + 射线检测直接算出数值，比让模型看图估计更可靠。

**P2：更自由的介入方式（2–4 周）**
9. **事件订阅**：MCP 支持 `notifications`，用户在视口里移动物体、渲染完成时主动推送给 Agent（现在是 Agent 轮询）。
10. **Headless 场景服务**：基于第三节的单一场景文档 + 共享求值器，让 Agent 在浏览器关闭时也能读写场景、计算相机矩阵、渲染 color/depth/ID 通道。
11. **高层导演 DSL**：在原始 op 之上加 `compose_shot(subject="Hero", framing="medium close-up", angle="low", move="dolly_in", duration=48)`，由插件内部换算为相机位置、焦距、路径曲线（复用现有 `motion_preset`/`shotBlockPreset` 逻辑）。原始 op 保留给精细控制。
12. **安全**：Live Bridge 加随机 token（写入 `~/.config/rt_3d_vp/token`，mcp_server 自动读取），非 localhost 默认拒绝。

### 4.3 推荐最小落地路径
P0 全部 → P1 的 6（成片回看）和 5（改图）→ P2 的 10（headless）。前两步只动 Python/MCP 与少量前端接口，风险低、收益最大；第三步是架构级改造，建议与第三节的“单一场景文档”一起做。
