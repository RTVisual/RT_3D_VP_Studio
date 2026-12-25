# RT 3D VP Studio v0.7.6 — Agent 完整操作参数手册（按需查阅）

> 指令定义的唯一来源是 `web/ops.schema.json`：前端执行前用它校验，MCP 用它生成参数说明，本文末尾的附录 A 也由它自动生成（`python3 tools/gen_agent_reference.py`）。
> 坐标：Three.js 右手 Y-up，单位米；`rot` 一律为**角度**（度），旋转顺序 YXZ。

## 0. 通用约定
- **请求外层**：`{"ops":[...], "node_id":"12", "queue_workflow":false}`。`node_id` 指定操作哪个 🏛️3D Stage；省略时依次取当前聚焦的 Stage、图中第一个 Stage。也可以不包 `ops`，直接发单个 op。
- **op 名字段**：`action`（推荐），也可以写 `op` 或 `type`，不区分大小写。
- **按 id 或名字查找**：大部分 op 的 `id` / `name` / `target` 先按 id 精确匹配，再按 `name` / `qualifiedName`（如 `test2.cam1`）匹配，名字不区分大小写。
- **执行顺序**：ops 依次执行。整批结束后只记**一次**撤销快照，所以一批 ops 在 ComfyUI 里 Ctrl+Z 一次就整体回退。
- **返回**：`applied_ops[]`（每个 op 的实际结果和真实 id）、`warnings[]`、`stage`（场景摘要）、`color_pass_map`，如有 `preview_files`、`comfy_queue_result` 也一并返回。
- **校验（0.7.1）**：未知指令会在 `applied_ops` 里返回 `skipped:true` 和已知指令列表；未知参数、类型不对、枚举值不对会写进 `warnings`，不会再被悄悄忽略。MCP 的 `rt_apply_stage_ops` 还会附带 `schema_issues`；大批量操作前可以先调 `rt_validate_ops` 做干跑。
- **对象尺寸（0.7.1）**：创建或修改对象后，`applied_ops` 会带上 `world_size`（包围盒尺寸，单位米）。摆放时以它为准，不要猜比例。
- **受保护对象**：`grid_default`（参考网格）不能创建、修改或删除，会返回 `skipped:true`。

## 1. 指令总表

| 指令 | 别名 / 同一实现 | 用途 |
|---|---|---|
| `clear_scene` | **`reset_scene`** | 清空场景 |
| `add_object` / `update_object` | **`upsert_object`** | 几何体 / 灯光 / 白模 / 角色 / 外部模型 |
| `delete_object` | `remove_object` | 删除对象 |
| `add_camera` / `update_camera` | **`upsert_camera`** | 相机 |
| `add_curve` / `update_curve` | **`upsert_curve`** | 3D 贝塞尔路径曲线 |
| `bind_curve` | — | 把曲线绑定到相机或物体 |
| `set_keyframes` | **`add_keyframe`** | 关键帧 |
| `add_shot` / `set_shots` | **`update_shot`** | Shot Edit 镜头 |
| **`clear_shots`** | — | 清空所有镜头 |
| `set_studio_lighting` / `set_timeline` / `set_viewport` | — | 环境、时间线、视口 |
| `capture_preview` | — | 离屏预览图（MCP：`rt_capture_preview`） |
| `configure_shots_out` | `set_shots_out` | 配置 🎬Shots out（MCP：`rt_configure_shots_out_and_queue`） |
| `add_graph_node` / `connect_graph_nodes` / `list_graph_nodes` | `connect_graph` | 编辑 ComfyUI 节点图 |
| `queue_comfy_workflow` | `run_workflow`、`queue_prompt` | 排队执行 ComfyUI 工作流 |
| `normalize_scale`（0.7.1） | — | 把导入模型统一到真实尺寸（米） |
| **`assign_scene_layer`（0.7.4）** | `upsert_scene_layer` | 新建或查找 Scene Layer 并设置成员 |

加粗的是 0.6.8 文档里漏掉的指令。MCP 另有两个工具：`rt_validate_ops`（只校验不执行）和 `rt_get_shot_spec`（读取上一次 🎬Shots out 测量到的结构化镜头描述）。

## 2. 场景
### `clear_scene` / `reset_scene`
`{"action":"reset_scene","keep_cameras":true}`
- `keep_cameras`：默认 **true**。为 `false` 时连相机一起删，并清空所有镜头。
- 只删顶层对象（子对象跟着父对象一起删），永远保留 `grid_default`。

### `set_timeline`
`{"action":"set_timeline","start_frame":0,"end_frame":96,"fps":24,"current_frame":0,"width":1280,"height":720,"playing":false}`
- `start_frame` / `end_frame` 是 3D Stage 自己的时间范围，也就是播放条上的开始 / 结束帧，随项目保存；`total_frames` 等于 `end_frame`（旧写法仍可用）。
- 0.8.5：ComfyUI 里上游连了 time date（或经 stage_in 串联）时以它为准、优先级最高，这时开始 / 结束 / fps 不改，返回 `skipped_range:true` 和原因。
- `width` 和 `height` 要一起传才生效。`playing` 与当前播放状态不同时切换播放/暂停。

### `set_studio_lighting`
`{"action":"set_studio_lighting","enabled":true,"intensity":0.25}`
- 工作室照明是舞台自带的补光。开着时按 `intensity` 进成片（ComfyUI 页面、无界面 Chrome、独立版、路径追踪都一样），关掉就没有。场景里没存过这个开关时按关处理。
- 新建的舞台默认开、强度 0.5。场景有自己的灯光时，出片前先关掉或调低。
- stage_edit 去掉灯光（`include_lights: false`）时，工作室照明也一起去掉。下游的 3D Stage 用自己的开关，不受上游影响。

### `set_viewport`
`{"action":"set_viewport","layout":"quad","pane_views":["top","director","left","front"],"pane_pass_modes":["shaded","shaded","color","depth"],"display_mode":"shaded"}`
- `layout`：`single | split-h | split-v | quad | close`（其他值按 `single` 处理）。
- `pane_views`：`orbit | camera | top | bottom | left | right | front | back`（`director` 同 `camera`）。`camera:<相机 id 或名字>` 给这个窗口指定自己的相机，例如 `["camera:camA","camera:camB","top","orbit"]`；每个相机窗口保留自己的相机，直到再次指定。结果里的 `pane_views` 是各窗口实际显示的内容。
- `pane_pass_modes`：`shaded | color | depth | normal`。

## 3. 对象
### `add_object` / `update_object` / `upsert_object`
三者的区别：

| | 按 `id`/`name` 找到时 | 找不到时 |
|---|---|---|
| `add_object` | **不查找，总是新建**（同 id 会重复，批量创建请保证 id 唯一） | 新建 |
| `update_object` | 修改 | **跳过，不报错** |
| **`upsert_object`** | 修改 | 新建（**推荐 Agent 默认使用，可以重复执行**） |

新建参数：
- `object_type`（也可写 `shape` / `primitive`），默认 `cube`：
  - 几何体：`cube|box`、`sphere`、`cylinder`、`triangle|cone|pyramid`、`plane|floor|ground`（Grid 网格平面：水平、5×5 米、默认在原点 `[0,0,0]`；`size:[宽X,长Z]` 或一个数，`divisions:[x,z]` 默认 10）、`null|empty`
  - 灯光：`light_point`、`light_spot`、`light_sun`（方向光）、`light_ambient`，也可以用 `lightType` 直接指定
  - 白模：`blockout_living_room`、`blockout_office`、`blockout_ancient`、`blockout_cyber_city`、`blockout_wasteland`、`blockout_mountain_river`、`blockout_forest`、`blockout_desert`、`blockout_wilderness`、`blockout_human_180`、`blockout_mecha_400`、`blockout_car`（0.6.8 文档里的 `blockout_street`、`blockout_stage` 并不存在）
  - 角色：`character|actor`，内置 UAL1 角色。可选 `activeClipIndex`（动画片段序号）、`animSpeed`、`overrideHierarchyColor`（默认 true）
  - 外部模型：传 `modelFile`（`input/` 下的相对路径，如 `3d_assets/hero.fbx`）或 `modelUrl`，可选 `fileName`
- 几何尺寸：`size`、`radius`、`height`、`segments`、`divisions`
- 通用：`id`、`name`、`pos`（默认 `[0,1,0]`）、`rot`、`scale`、`color`（默认 `#38bdf8`）、`overrideHierarchyColor`、`keyframes`（整体替换）
- **`prompt`（0.7.1）**：对象描述，如 `"a detective in a red trench coat"`。📝Shot Spec 用它生成镜头描述和分区提示词，随工作流保存，Inspector 里也能编辑。
- **尺寸（0.7.1）**：
  - `target_height`：把对象缩放到指定的真实高度（米）。
  - 外部模型默认自动识别单位（`normalize_units:true`）：最长边超过 150 视为厘米，超过 3000 视为毫米，45–150 且高度超过 40 视为英寸。传了 `scale` 或 `normalize_units:false` 时不做识别。

旋转保护：
- Grid（`plane`）本身就是水平的 XZ 平面，局部 Y 朝上，rot 默认 `[0,0,0]`，不用传 rot；网格线只在视口显示，不进出片。`object_type:"grid"` 指受保护的参考辅助线，不是这个物体。
- 角色只保留 Y 轴转向，X/Z 被锁为 0。要倾斜角色，传 `allow_tilt:true`。

灯光参数（新建和修改都可用）：`intensity`（默认 1.0）、`distance`（0 = 无限远）、`angle`（大于 π 按角度处理，否则按弧度；修改时上限 90°）、`penumbra`（默认 0.3）、`castShadow`、`enabled`。朝向用 `look_at:[x,y,z]` 或 `target:"Hero"`（取目标物体当前位置）。

```json
{"action":"upsert_object","id":"key_light","object_type":"light_spot","pos":[3,4,3],"look_at":[0,1,0],"intensity":1.0,"angle":30}
```

### `normalize_scale`（0.7.1）
`{"action":"normalize_scale","target":"Car","target_height":1.45}`；不传 `target_height` 时按单位自动识别。返回缩放倍数和缩放前后的尺寸。

### `assign_scene_layer` / `upsert_scene_layer`（0.7.4）
`{"action":"assign_scene_layer","layer":"建筑","objects":["Base_*","Tower_*","Hall_A_Body"],"exclusive":true}`
- `layer`：图层名或 id，找不到时新建（`create:false` 则跳过）。可选 `color`、`enabled`。
- `objects` / `match`：对象 id、名字，或通配符（`*`、`?`，只匹配顶层对象，子对象跟随父对象）。没匹配到的列在 `unmatched`。
- `mode`：`replace`（默认，整体替换成员）或 `add`。`exclusive`（默认 true）：把这些对象从其他图层移出。
- 返回 `layer_index`：图层序号决定 `mask` 通道颜色（0 红、1 绿、2 蓝、3 黄……），即 Shots out `object mask` 用的颜色。

### `delete_object` / `remove_object`
`{"action":"delete_object","id":"Box1"}`，也可以用 `name` 或 `target` 指定。

## 4. 相机
### `add_camera` / `update_camera` / `upsert_camera`
- 都会先按 `id` / `name` / `camera` 查找已有相机。**`add_camera` 和 `upsert_camera` 行为完全相同**：找到就修改，找不到就新建。`update_camera` 找不到时跳过。
- 新建默认值：`pos:[0,1.8,5]`、`rot:[-8,0,0]`、`fov:50`、`far:100`、`color:"#ffd166"`。默认自动为新相机建一条镜头轨道，`create_shot:false` 可关闭。
- 朝向：`rot` 优先；没传 `rot` 时用 `look_at:[x,y,z]` 一次性对准。持续盯住目标用 `target:"Hero"`（自动设 `aimMode:"look_at"`），也可以用 `targetObjectId` / `targetObjectName`。
- 镜头：`fov` 优先，否则用 `focalLengthMm`。另有 `far`。
- 其他：`color`、`aimMode`（`free|look_at`）、`targetAnchor`（如 `chest`、`head`）、`focusDistance`、`autoFocusTarget`、`dutchAngle`、`hudGuideMode`。
- `keyframes`：同时写入相机的原始关键帧（`originalKeyframes`，第 1 层）。
- `make_active`：默认 true，执行后把它设为当前相机。

```json
{"action":"upsert_camera","name":"CamA","pos":[0,1.6,4],"target":"Hero","targetAnchor":"head","focalLengthMm":35}
```

## 5. 路径曲线
### `add_curve` / `update_curve` / `upsert_curve`
- 按 `curveId` / `id` / `name` 查找已有曲线。找到时**只修改传入的字段**，没传的字段保持原值（0.7.1 起）。
- 找不到时：`add_curve` / `upsert_curve` 新建；`update_curve` **跳过**，返回 `skipped:true`。
- 新建时的默认值：`controlPoints` 为 3 个点、`closed:false`、`tension:0.5`、`startFrame:0`、`endFrame:总帧数`、`startPct:0`、`endPct:100`、`reverse:false`、`facePath:true`、`pathRotation:0`。
- 传了 `controlPoints` 就整组替换控制点，不能只改其中一个点。
- `controlPoints`（也可写 `points`）：`[[x,y,z],...]`，或 `[{pos:[x,y,z],autoSmoothHandles,mirrorTangentHandles},...]`。
- 绑定：`bindTarget`（也可写 `target`、`targetCameraId`、`targetObjectId`），可以填相机或物体。
- 环绕拍摄时设 `facePath:false`，再配合相机的 `target`。

```json
{"action":"upsert_curve","name":"CamArc","color":"#f97316","controlPoints":[[-3.5,2,4],[0,2.2,5],[3.5,1.8,3.5]],"startFrame":0,"endFrame":48,"facePath":false,"bindTarget":"CamA"}
```

### `bind_curve`
`{"action":"bind_curve","curveId":"CamArc","target":"CamA"}`。曲线也可以用 `curve` / `id` 指定，目标也可以用 `bindTarget` / `camera` / `object`。

## 6. 关键帧
### `set_keyframes` / `add_keyframe`（同一实现，两种写法）
目标用 `target` / `id` / `name` 指定。
- **整轨写法**（传 `keyframes`）：按属性**整条替换**，没传的属性保持不变。
  `{"action":"set_keyframes","target":"CamA","keyframes":{"position":[{"frame":0,"value":[0,1.6,4]},{"frame":48,"value":[0,1.6,2]}],"fov":[{"frame":0,"value":50},{"frame":48,"value":35}]}}`
- **单帧写法**（传 `frame`）：在已有轨道上插入或覆盖一帧。
  `{"action":"add_keyframe","target":"Hero","frame":24,"pos":[1,0,0],"rot":[0,90,0],"interpolation":"smooth"}`
  - 可写的属性：`pos`→position、`rot`→rotation、`scale`、`fov`；`interpolation` 默认 `smooth`。
- 属性名：`position`、`rotation`、`scale`、`fov`。每个关键帧是 `{"frame":int,"value":...,"interpolation":"smooth|linear|bezier"}`。
- 目标是相机时，会同步写入它的原始关键帧，并重新合成相机动画。

## 7. 镜头（Shot Edit）
**轨道规则（0.8.5）**：只有一个 Shot Edit 面板，每台相机一条以相机命名的轨道（界面上 Imp Cam 轨道是它下面的半透明细轨道）。
- 每台相机只有**一条主轨**（它自己的关键帧、路径和运镜）。在工作室里打开 Shot Edit 时，没有轨道的相机会自动得到一条。加载项目和无头出片不会自动加轨道。
- 同一台相机的另一个镜头会成为主轨上的一个**片段**。片段之间不能重叠，首尾相接可以（`48–96` 接在 `0–48` 后面）。会重叠的 `add_shot` / `update_shot` 返回 `skipped:true` 和原因。
- 一台相机的其他轨道只能来自 **Imp Cam**（`importFromCamera`）：把源相机当时的镜头结果烘焙进来，之后改源相机不影响它。源相机变了以后，这条轨道会标“⟳ 源已变”。`{"action":"update_shot","id":"<轨道 id>","rebake":true}` 会按源相机现在的镜头重新烘焙。
- **Mix** 只用在同一台相机的两条轨道之间，比如主轨和 Imp Cam 轨道。同一条轨道上的片段之间、不同相机之间都不做 Mix。
- 按 `name` 找镜头时只匹配给定 `camera` 的镜头，每台相机都可以有自己的 `Shot1`。
- 体检相关代码：`shot_track_overlap`（同一轨道重叠，错误）、`shot_mix_rule`、`camera_extra_track`、`camera_no_track`。
- “All Cameras”出片顺序不变：按场景里的相机顺序，每台相机从它最早的片段开始，到最晚的片段结束。
- 🎬Shots out 的 `camera` 写 `Each Camera` 时每台相机各输出一份，后面接的节点对每台相机各跑一次。
- 编辑器视口（0.8.5）：只有一个 camera 视图时它按剪辑播放——当前帧被哪台相机的片段覆盖就显示哪台；几台重叠时选中的轨道优先，否则取面板上面的轨道（场景相机顺序）；没有片段覆盖时显示视图原来的相机。多个 camera 视图各播自己的相机。prev 选 1 / 2 / 3 / 4 个轨道条分别是单视图 / 双视图 / 三视图 / 四视图，视图标签只显示相机名。
- 缓入缓出（`easeIn` / `easeOut`）是时间重映射；不需要时**不要传**，两个都传 `false` 会去掉它（0.8.5 起不再留下 1.00x 的 Scale）。

### `add_shot` / `update_shot` / `set_shots`
- `set_shots`：`shots:[...]` 批量写入。`replace` 默认 true，会先删掉除上游（stage_in）镜头外的所有镜头。
- `add_shot` / `update_shot`：op 本身就是一个镜头。按 `id` 或 `name` 找已有镜头，找到时**只修改传入的字段**（0.7.1 起）：
  - 没传的 `start`、`end`、`enabled`、相机都保持原值。
  - 只改 `easeIn` 时，`easeOut` 和百分比设置也保持原值。
  - 换相机时会同时刷新原相机的镜头绑定。
- 找不到时：`add_shot` 新建；`update_shot` **跳过**，返回 `skipped:true`。
- 新建时的默认值：`start:0`、`end:总帧数`、`enabled:true`、相机为第一台相机。
- `add_shot` 遇到某台相机只有一条自动生成的空白镜头时，会直接复用它；`reuseDefaultSlot:false` 可关闭。
- 镜头参数：
  - `camera`（也可写 `cameraId` / `cameraName`，默认第一台相机）、`name`、`start`、`end`、`enabled`
  - 缓入缓出：`easeIn`、`easeOut`、`easeInEndPct`（默认 25）、`easeOutStartPct`（默认 75），也可以直接传 `scaleConfig`
  - `cameraControl`：内嵌程序化运镜（第 2 层）。
    `{"dolly":[0,-1.5],"pan":15,"tilt":[0,5],"roll":0,"truck":0,"pedestal":0,"fov":[50,35],"focus":3,"motion_script":"reset","strength":1,"speed":1,"override":false,"portName":"agent_cc_1"}`
    - 通道值是数字时表示恒定值（滑块），是数组时表示曲线采样；也可以直接写 `cam_pos_x/y/z`、`cam_rot_x/y/z`、`cam_fov`、`cam_focus`。
  - `appliedPorts`：引用 Stage 已连接的 Camera Control 输入端口名。
  - Imp Cam：`importFromCamera:"SrcCam"`，配合 `importMode:"override"|"delta"`，把源相机动画烘焙成目标 `camera` 的一个镜头。

```json
{"action":"set_shots","replace":true,"shots":[{"name":"S1","camera":"CamA","start":0,"end":48,"easeIn":true},{"name":"S2","camera":"CamB","start":48,"end":96,"cameraControl":{"dolly":[0,-1.2]}}]}
```

### `clear_shots`
`{"action":"clear_shots"}`：清空**全部**镜头，包括上游 stage_in 传来的镜头（`set_shots` 会保留它们），并取消选中。

## 8. 预览、输出与排队
### `capture_preview`（MCP：`rt_capture_preview`）
`{"action":"capture_preview","camera":"CamA","frame":24,"passes":["shader","color","depth","normal","pose"],"width":640,"height":360}`
- `camera` 也可以写 `shot`，默认 `All Cameras (连续合并多机位)`。PNG 保存在当前工作流的监视器目录 `output/rt_review/<工作流名>_<id8>/previews/`（0.7.5；不知道工作流时退回 `output/rt_vp_live_preview/`）。

### 单帧出片（0.8.7，MCP `rt_render_shot` 的 `frames`，只在独立工作室）
- `frames`：`'0,50,100'`（中文逗号也行）、列表 `[0, 50, 100]`，或 `'first,mid,last'`（首 / 中 / 尾）——只渲染镜头里的这些时间轴帧，PNG 按帧号命名（`shader/00050.png`），不出 MP4；帧必须在镜头范围内，不能和 `shot='all'` 一起用。命令行：`rtvp.py render … --frames 0,50,100`、`rt_ctl.py render --frames first,mid,last`。
- **规则**：测试 / 预览先出首、中、尾三帧给用户看，单帧没问题再问用户要不要出完整序列或视频。

### `configure_shots_out` / `set_shots_out`
- 单组写法：`{"action":"configure_shots_out","camera":"CamA","frame":0,"passes":["shader","depth"],"high_quality":true}`
- 多组写法：`{"action":"configure_shots_out","shots_out_node_id":"30","target_model":"wan_camera_native","groups":[{"camera":"CamA","frame":0,"passes":["shader","color"],"output":true},{"camera":"CamB","passes":["depth"]}]}`
- **真实感（0.8.5）**：quality 对象还可带 `ao`（`true` 或 `{radius 米, intensity, falloff, samples}`，N8AO 环境光遮蔽）、`soft_shadows`（`true` 或 `{softness 0–1, samples}`，每个采样挪动投影光源，平均出真实半影，会增加采样数）、`smaa: true`。路径追踪时不加 AO 和柔和阴影。都只改 shader 通道。WebGPU 项目还可带 `warmup`（0–64，0.9.1）：每帧先把同一帧多渲染这么多次（时间不动），TRAA、时域反射这类跨帧累积的效果收敛后再出图；场景模块用了这类效果时设 16–32。WebGPU 的 `post.bloom` 从 0.9.1 起作用在曝光之后（阈值按曝光后的亮度算，和 three.js 示例一致）。
- **LUT（0.8.5）**：quality 对象可带 `lut`：`portra400`、`portra160`、`velvia50`、`velvia100`、`kodachrome25`、`kodachrome64`、`vision3_250d`、`vision3_500t`、`kodak2383`、`kodak2393`、`fuji3513`、`fuji3510`、`cinestill800t`、`teal_orange`、`dark_moody`、`warm_vintage`、`bleach_bypass`、`pastel_film`、`black_white`（名字不区分大小写和空格，如 `"Kodak 2383"`）。电影负片和印片类（Vision3、2383/2393、3513/3510、CineStill）吃场景线性光的 Log，代替 `color.mode` 的色调映射；其余在 sRGB 显示空间、色调映射之后套用。`color.mode: "neutral"` 就是 Khronos PBR Neutral。例：`{"ssaa":2,"color":{"mode":"neutral","exposure":"auto"},"lut":"kodak2383"}`。
- **成片设置（每个镜头一套）**：`quality` 写预设名 `draft|high|cinema|film|pathtrace`，或 quality 对象（和 `rt_render_shot` 相同）。单组写法 `{"action":"configure_shots_out","camera":"CamA","quality":"film"}` 设到这个镜头；多组写法里写在 `groups[i].quality`，顶层 `quality` 是没有自己设置的组的默认值。例：`{"action":"configure_shots_out","groups":[{"camera":"CamA","passes":["shader"],"quality":"film","output":true},{"camera":"CamB","passes":["shader"],"quality":{"pathtrace":{"samples":128},"color":{"mode":"agx","exposure":"auto"}}}]}`。带路径追踪的请求自动改用后台无头 Chrome（独显）渲染。
- **物体层 mask（0.7.4）**：pass 写 `{"pass":"object mask","layer":"<Scene Layer 的 id 或名字>","tolerance":6}`；该行下方出现 `layer`（右侧 MASK 端口）和 `tolerance`。`layer` 留空 = 所有物体。舞台渲染无损的语义 `mask` 通道（每个 Scene Layer 整层含子层级一种纯色），再按所选图层的颜色取 mask；同一物体在多个图层时归第一个图层；超过 8 个图层时颜色会循环重复；pass 行自己的 image 端口输出同一 mask 的 RGB 预览。例：`{"action":"configure_shots_out","groups":[{"camera":"CamA","passes":["shader",{"pass":"object mask","layer":"Hero","tolerance":6}],"output":true}]}`
  - `output`：只有一个组能输出 `camera_data`，默认第一组。
  - 不传 `shots_out_node_id` 时，配置图中**所有** Shots out 节点。

### `queue_comfy_workflow` / `run_workflow` / `queue_prompt`
在当前批次最后排队执行整个工作流，等同于外层 `"queue_workflow":true`。

## 9. ComfyUI 节点图操作
- `list_graph_nodes`：`{"action":"list_graph_nodes","types":["RTShotsOut","KSampler"]}`，返回节点 id、类型、输入输出连线、简单 widget 值，以及已登记的别名。
- `add_graph_node`：`{"action":"add_graph_node","type":"RTCameraControl","alias":"cc1","title":"CC Dolly","pos":[800,200],"widgets":{"strength":1.0},"cc_config":{...}}`
  - 传了已存在的 `alias` 就复用该节点，可以重复执行。`cc_config` 只对 Camera Control 节点有效，会和现有配置合并。
- `connect_graph_nodes`（也可写 `connect_graph`）：`{"action":"connect_graph_nodes","from":"cc1","from_output":"camera_control","to":"stage","to_input":"camera_control"}`
  - `from` / `to`：节点 id、alias、标题都可以，`"stage"` 表示当前 Stage。
  - 端口可以写名字或序号。目标端口不存在时，`create_input:true` 会自动创建（可配 `input_type`）。

## 10. 🎬Shots out 的 camera_data（0.7.1，schema `rt-camera-data/2`）
Shots out 渲染时，舞台会把**实际渲染用的**逐帧相机矩阵和场景测量数据一并返回。Python 端不再自己重算，图像和矩阵保证一致。原有字段全部保留，新增：
- `camera_source`：`stage_probe`（来自舞台，精确）或 `python_fallback`（拿不到渲染结果时的兜底）；`renderer`：`browser` / `headless:gpu` / `headless:swiftshader`。
- `convention`：坐标约定说明。`extrinsics_c2w` / `extrinsics_w2c` 是 OpenGL 约定；`extrinsics_c2w_opencv` / `extrinsics_w2c_opencv` 是 OpenCV 约定（x 右、y 下、z 前），CameraCtrl、RealEstate10K 类模型用后者。
- `intrinsics_per_frame`：逐帧 3×3 内参（像素）。
- `depth`：depth 通道的编码说明，包括 `near_m` / `far_m` 和换算公式。depth 是**逆深度**（白色为近），0.8.7 起量程逐帧测量再按时间平滑（像自动曝光：近端在对数空间约 0.5 秒高斯平滑，远端取前后 1 秒最大值，切镜处重新开始），所以不闪；`per_frame` 给出每帧的 `near_m` / `far_m`，`cuts` 是检测到的切镜帧。舞台到 Python 之间按 16 位无损传输。
- `color_map`：对象 → 色卡颜色；`objects_per_frame`：每帧每个对象的 2D 包围框、中心点、深度、是否可见。
- `openpose`：逐帧 OpenPose COCO-18 关键点（与 controlnet_aux 的 `POSE_KEYPOINT` 格式相同）。
- `shot_spec`：结构化镜头描述（见第 11 节）；`tracks_2d`：每个运动对象的 2D 轨迹。

渲染通道：`pose` 现在是标准 OpenPose 画法（COCO-18、controlnet_aux 配色），旧的整套骨骼画法改名为 `skeleton`。depth / normal / color / mask / pose 一律无损 PNG；color / normal 的背景是真正的清屏色，不再是舞台背景色。

## 11. 新节点（0.7.1）
- **🎞️Camera Export**：输入 `camera_data`，可选输出格式 `opencv_c2w_json` / `opencv_w2c_json` / `opengl_c2w_json` / `realestate10k_txt`，并输出 `plucker`（CameraCtrl 风格 Plücker 射线嵌入 `[F,6,H/d,W/d]`）。可选择相对首帧、尺度归一化（`max` / `first_step`）。
- **🎭Object Masks 已移除（0.7.4）**：改用 🎬Shots out 的 `object mask` pass（见第 8 节 `configure_shots_out`）。
- **📝Shot Spec**：输入 `camera_data`，输出：
  - `shot_spec_json`：景别、机位角度、运镜类型和幅度、焦段、主体和画面位置、速度；有切镜时分段，运动不跨切点计算。
  - `prompt`：中文或英文。
  - `regional_prompts_json`、`tracks_json`（ATI / 样条风格的 `{x,y}` 逐帧轨迹）、`pose_keypoints`。
- **📹Camera Solver** 新增可选项 `solver = vggt_3d`：用 VGGT 做真实 6DoF 位姿和 FOV 估计，可导出场景点云 PLY 到 `input/3d_assets/`。需安装 vggt 并把权重放在 `models/vggt/model.pt`；VGGT 不知道重力方向，首帧被视为水平。
  - 0.7.1：第 4 个输出口 `point_cloud`（路径字符串）可直接连 3D Stage 的 `stage_in`，点云会和解算出的相机对齐。
  - 相机对齐的做法：`solved_camera_out → 🎥Camera Control.camera_solver → 3D Stage.camera_control`；Stage 相机的基础位姿设为 `pos (0, 1.25, 3.8)`、`rot (0, 0, 0)`、FOV 等于解算出的 `estimated_fov_deg`；时间线长度等于视频帧数；Camera Control 设 `start = 0`、`end = 帧数 − 1`；在 Shot Edit 里把这个 Camera Control 端口应用到镜头上（Agent 可用 `update_shot` 的 `appliedPorts`）。
  - Agent 也可以直接加载点云：`{"action":"add_object","name":"RefCloud","modelFile":"3d_assets/rt_solver_xx.ply"}`。
  - 0.8.9：点云写成标准 3DGS PLY（f_dc、opacity、scale、rot 字段，带 `comment rt_vp_world_aligned`），SuperSplat、Spark 等别的泼溅工具读出来效果一致。泼溅大小取每个点在自身深度下的像素尺寸。旧的只含 RGB 的点云照样能读。

## 12. 渲染后端（0.7.1）
在 ComfyUI 页面里排队的工作流，由提交它的那个页面渲染（它打开的还得是同一张工作流）；其他情况（API 排队、远程调用、Agent 无人值守、页面已切走或关掉）后端会自动启动无头 Chrome，用同一套 Three.js 代码渲染。环境变量：
- `RT_VP_RENDER_BACKEND`：`auto` / `browser` / `headless`
- `RT_VP_CHROME`：浏览器路径
- `RT_VP_CHROME_GL`：`discrete`（默认，有独显时用独显；没有可用显卡会自动降级）/ `gpu`（系统默认显卡，混合显卡的机器上是核显，把独显显存留给 ComfyUI；Linux 上只影响 WebGL 项目）/ `swiftshader`（软件渲染）

## 13. RT 监视器的批注笔画
用户也可以把图片拖进监视器（列表里的 `kind:"drop"`），批注和发送与出片结果一样，`file_path` 就是这张图。
用户在 RT 监视器里画的批注随 `rt_get_review_feedback` 的事件返回：
- `annotation_path`：带批注的 PNG 路径，可以直接看图。
- `strokes[]`：每一笔包含
  - `mode`：`pen`（自由笔）/ `camera_curve`（镜头曲线）/ `select_region`（圈选物体或区域）/ `motion_arrow`（运动箭头）
  - `color`、`points`（归一化到 `0..1`）、`bbox_norm`、`center_norm`
  - 箭头另有 `start_norm`、`end_norm`、`direction_2d`

## 14. 造场景：素材库、代码建模、场景生成、看图建场景（0.8.6）

### 14.1 素材库（MCP `rt_library` + op `place_asset`）
- 一个库给所有项目用：`ComfyUI/input/3d_assets/library/rtvp/`，按来源分文件夹：`polyhaven/`（models / textures / hdris）、
  `ambientcg/`、`kenney/<包>/`、`quaternius/<包>/`、`codemodels/<名字>/`（build_model 做的）。`index.json` 是目录，
  `LICENSES.csv` 每个文件一行（来源、作者、许可）。只用 CC0，**用到时才下载**，不预装。
- 来源：Poly Haven（扫描级写实模型 / PBR 材质 / HDRI）、ambientCG（PBR 材质）、Kenney 和 Quaternius（风格化低多边形，常见物体覆盖面广）。
  Quaternius 放在 Google Drive 上，热门文件当天下载次数满了会被拒，这时自动换下一个候选，结果里的 `errors` 写明原因。
- 查询用**英文名词**：`"pickup truck"`、`"coffee mug"`、`"office chair"`、`"wood floor"`。先本地，再在线；`style`：`realistic`（Poly Haven 优先）/ `stylized` / `any`。
- `rt_library`：`{"action":"search","query":"street lamp"}` 看候选（id、名字、来源、真实尺寸、预览图）；`fetch` 下载；`list` 看本地有什么。
- `place_asset`：`{"action":"place_asset","query":"office chair","pos":[2,null,0],"yaw":30,"label":"chair"}`
  - 尺寸：Poly Haven 和 build_model 的是真实尺寸；Kenney / Quaternius 按类别自动定（车辆按车长，其余按高度），或自己给 `height` / `size`（最长水平边）。
  - `pos` 的 y 省略或 null = 站在地面上（Grid、地形、房间地板、马路都算地面）；`on:"Table"` = 放在那个物体上面。
  - `label` = 场景层名，也就是 mask 的类别（同名的放一层、一个遮罩色）。`prompt` 写这个物体的描述（区域提示词）。
  - 找不到像样的匹配时返回 `skipped` + 最接近的几个名字 —— 这时用 `build_model` 自己做。看 `candidates` 不满意时用 `asset:"<id>"` 指定。
- 材质贴图：`set_material` 加 `texture`：`{"action":"set_material","match":"Ground","preset":"concrete","texture":"asphalt"}`。
  默认按世界坐标三向投影（不需要 UV，`tile` = 一块贴图覆盖几米）；模型自带 UV 时 `triplanar:false`。`keep_color:true` 用物体颜色给贴图着色。
  物理材质参数：`clearcoat`、`sheen`、`transmission`、`ior`、`thickness`；新预设 `car_paint`、`clear_glass`、`ceramic`、`velvet`、`leather`、`water`。
- HDRI：`{"action":"set_environment","hdri":"sunset field"}`（背景 + 环境光）；`hdri_background:false` 只当环境光。
- 自定义环境（0.8.8）：最近一次不是预设的环境（导入的 three.js 场景、HDRI、手调的）存为场景的 `environment_custom`；切到白天、黄昏等预设后它还在，`{"action":"set_environment","preset":"custom"}` 或下拉框“自定义”切回。在某个预设上再改字段，结果会成为新的自定义环境。
- **GitHub 资源目录（0.8.8）**：同一个 `rt_library` 还能搜三个仓库里登记好的资源（`rt_vp/data/github_catalog.json`，固定提交，用到才下载到 `library/rtvp/<来源>/<仓库路径>`）：
  - `threejs:`：three.js 示例模型（`kind:"model"`，如 `threejs:models/gltf/RobotExpressive/RobotExpressive` 带动画、BoomBox、SheenChair、鞋、台灯、头部扫描、millipede 高斯泼溅）、LUT（`kind:"lut"`，下载后用返回的 `lut` 值，即 `quality.lut:"file:library/rtvp/threejs/examples/luts/…"`）、示例页面（`kind:"example"`，620 个，移植成场景模块时的参考代码）。
  - `sand3d:`：sand3d 示例模型（`kind:"model"`，真实米制，Apache-2.0）和程序 / 指南 / API（`kind:"program"`，给 `build_model` 的 sand3d 后端照着改）。
  - `glsl-studies:`：547 个 GLSL 研究（`kind:"shader"`，MIT），是全屏光线步进的独立画面，**不能直接贴到物体上**，只作参考或烘焙贴图用。
  - 许可逐项写在结果的 `license` 里，下载后记进 `LICENSES.csv`。带 `restricted` 的（非商用、Mixamo 条款、仓库没写许可）排在最后，`place_asset` 按 query 时永远不会自动选它；只有用户知道许可后，才用 `asset:"<id>"` 指定。
  - 0.9.2 `animajs:` / `eteru:`（`kind:"module"`）：给 `add_scene_module` 用的动物和特效，见 14.3.1。不用自己 `fetch`，模块第一次用到时自己下载（下载到 `3d_assets/scenes/wildlife/animajs/`、`scenes/vfx/eteru/`）；搜索是为了查物种名和效果名，如 `{"action":"search","kind":"module","query":"owl"}`。
  - 0.9.2 `tsubunova:`（`kind:"module"`，344 个，MIT）：TsubuNova 的特效项目文件，给 `add_flipbook` 的 `project` 用，见 14.3.1。`category` 是 `recipes` 的 88 个是成品效果，其余是单个部件。搜索如 `{"action":"search","kind":"module","query":"tsubunova fire"}`；不用自己 `fetch`，`add_flipbook` 用到时下载（9.5 MB 的部件包，固定 sha256，下载到 `3d_assets/scenes/flipbook/tsubunova/`）。
  - 已预先拉进库的：three.js 许可明确的 12 个模型、sand3d 的 30 多个示例模型和程序、three.js 示例用到的 17 张 Poly Haven HDRI（2k，`set_environment` 的 `hdri` 按名字可找到，如 `venice sunset`、`royal esplanade`、`studio small`）。

### 14.2 代码建模（op `build_model`）
库里没有、或要特定造型时用。`code` 是 JavaScript，在隔离的 worker 里运行（没有页面、没有网络、20 秒上限），可用 `THREE` 和零件库 `kit`，
**返回一个 THREE.Object3D**。单位米，Y 朝上，零件以自身中心为原点，用 `kit.at` 摆位置；结果自动“底面居中”。
```
kit.group(name)                          kit.at(obj, x, y, z, {rx, ry, rz (度), s | sx, sy, sz})
kit.box(w, h, d, {bevel, mat, color})     kit.cyl(rTop, rBottom, h, {seg, open})   kit.sphere(r)   kit.cone(r, h)   kit.capsule(r, len)
kit.torus(R, r, {arc})                    kit.plane(w, d)        kit.lathe([[r, y], ...])           kit.extrude([[x, y], ...], depth, {bevel, holes})
kit.tube([[x, y, z], ...], r)             kit.wheel(radius, width, {tire, rim, spokes})             kit.rock(size, {seed})   kit.tree({height, kind, seed})
kit.array(obj, n, [dx, dy, dz])           kit.mirrorX(obj)       kit.mat(preset, color)             kit.rand(seed)
kit.part('code:<名字>' | 库 id)          （0.9.1）库里的模型当零件，比如 sand3d 做的齿轮；按文件原尺寸，不带贴图
```
`mat` 用材质预设名（`car_paint`、`chrome`、`rubber`、`clear_glass`、`glass`、`plastic`、`wood`、`fabric`、`ceramic`、`brushed_metal`、`painted_metal`、`emissive` ...），0.9.1 起 sand3d 的材质名也能用（见下面“两个后端的统一规则”）。
例（马克杯）：
```json
{"action":"build_model","name":"Coffee Mug","category":"cup","label":"cup","pos":[0,null,2],
 "code":"const g = kit.group('Mug'); g.add(kit.lathe([[0,0],[0.04,0],[0.043,0.09],[0.039,0.092],[0.037,0.01],[0,0.01]], {mat:'ceramic', color:'#e8e4dc'})); const h = kit.torus(0.028, 0.007, {mat:'ceramic', color:'#e8e4dc', arc:200}); kit.at(h, 0.045, 0.048, 0, {rz:-100}); g.add(h); return g;"}
```
- 返回 `stats`（三角面数、尺寸）和一张**四视图预览**（正 / 右 / 背 / 3/4 俯视，1 米网格）。**一定要看图**：比例、朝向（车头朝 +Z）、零件有没有飞出去，不对就改代码重跑（同名覆盖）。
- 做好的模型存进库（`codemodels/<名字>/`：model.json、source.js、预览图），以后 `place_asset` 能直接找到（`asset:"code:<名字>"`）。
  同名重做就是替换（这是改模型的正常做法），被替换的那版留在 `codemodels/<名字>/.prev/`，结果里有 `replaced`。
- 车辆写法提示：车身 `kit.box(…,{bevel:0.08, mat:'car_paint'})` + 车窗 `clear_glass` + 4 个 `kit.wheel`（轮子绕 X 轴，车沿 Z 方向）。
- **sand3d 后端（0.8.8，`"backend":"sand3d"`）**：`code` 写成 sand3d 的 Python 程序（https://github.com/Sandflow-ai/sand3d，Apache-2.0），在服务端用它自己的 Python 跑（默认 `~/.local/share/rtvp/sand3d-venv`，或环境变量 `RTVP_SAND3D_PYTHON`；没装时报错里给出安装命令，`rt_doctor` 的“建模”一组也会显示），最多 180 秒。
  适合 kit 做不好的：布尔挖孔、倒圆角、放样 / 扫掠、齿轮螺纹、可动关节，以及草、苔藓、树、水、岩石这类自然形态。规则：`s3d` 已导入；定义 `build()` 返回根零件或装配。
  ```json
  {"action":"build_model","backend":"sand3d","name":"Side Table","pos":[2,null,0],
   "code":"def build():\n    top = s3d.extrude('top', s3d.rect(0.9, 0.6, r=0.04), 0.03)\n    s3d.fillet(top, 0.004, edges='top')\n    legs = s3d.at(s3d.cylinder('leg', 0.04, 0.72), on=s3d.grid(2, 2, 0.78, 0.48))\n    s3d.material([top, legs], 'walnut')\n    return s3d.assembly('side_table', s3d.at(top, z=0.72), legs)\n"}
  ```
  写之前先 `rt_library` 搜 `kind:"program"` 拉 `sand3d:api`（全部动词签名）和相近的示例程序照着改。程序报错时返回 Python 的报错原文。
- **bob 后端（0.9.2，`"backend":"bob"`）**：`code` 写 Bob 的脚本（https://github.com/Bndrwe/bob，MIT；一个 1 MB 的程序，毫秒级出模），在服务端跑，最多 120 秒。找 `bob` 的顺序：环境变量 `RTVP_BOB`、PATH、`~/.local/bin/bob`；没装时报错里写安装办法，`rt_doctor` 的“建模”一组也会显示。**RTVP 不装 bob，告诉用户自己装。**
  适合要精确的硬表面：布尔、倒角、抽壳、旋转体、扫掠、齿轮、螺纹。脚本规则（Bob 自己的）：米、Z 朝上、角度用度；形状以原点为中心，用 `z0=` 落地；`名字 = 形状 | 操作 | 操作` 一行一个零件；一个零件一种材质，不同颜色拆成不同零件。
  ```json
  {"action":"build_model","backend":"bob","name":"Vase","pos":[1,null,0],
   "code":"vase = revolve(spline([(0,0), (0.05,0), (0.09,0.06), (0.06,0.18), (0.035,0.24), (0.045,0.28)], 8), segs=64)\n  | shell(0.003) | smooth() | mat(\"ceramic\", color=(0.485,0.626,0.798))"}
  ```
  返回里多一个 `checks`（Bob 的检查原样）：`parts` 是按零件名的对象，每个零件有 `faces`、`watertight`、`volume`、`bbox_min` / `bbox_max`（Bob 自己的 Z 朝上坐标）、`material`，不是一整块时有 `components`，有通孔时有 `genus`；有问题时多一个 `warnings` 列表（如 `"line 3: cut misses the part"`：没切到的 cut、没连上的 add、差一点碰上的零件、不存在的材质名）。**先把 `checks` 改到没有警告，再看四视图**。脚本报错时返回 Bob 的报错原文（行、列、原因）。
  完整语法在用户机器上 `bob spec`（装好后）。坐标轴和 sand3d 一样：脚本里 Z 朝上、正面朝 -Y，进舞台后 Y 朝上、正面朝 +Z，Bob 的 (x, y, z) 到舞台是 (x, z, -y)（用 bob 1.0.1 验证过）。bob 的材质按 glTF 原样进舞台，不走下面那套统一材质名；金属材质（`steel` 等）在四视图预览里是黑的，因为预览没有环境反射，不是模型坏了。
- **两个后端的统一规则（0.9.1）**：
  - 单位：都是**米**。sand3d 自己的示例是毫米写的，照抄时在程序第一行加 `s3d.units("mm")`；没写 `units` 而结果大于 100 米时，返回里有 `warning` 提醒。
  - 坐标轴：进舞台后都是 Y 朝上、正面朝 +Z。kit 代码里就是这样；sand3d 程序里是它自己的 Z 朝上、正面朝 -Y（它所有动词都沿 Z 建），导出时自动换成舞台的方向：sand3d 的 (x, y, z) 到舞台是 (x, z, -y)。
  - 材质：一套名字。舞台预设（`car_paint`、`clear_glass`、`wood`、`brushed_metal`、`emissive`、`reflective_floor` ...）在 sand3d 程序里也能用；sand3d 的名字（`oak`、`walnut`、`steel`、`brass`、`copper`、`glossy_plastic`、`marble`、`bark`、`leaf`、`moss`、`grass`、`soil`、`snow` ...）在 `kit.mat` 和 `set_material` 里也能用。同一个名字在两个后端看起来一样（舞台按自己的预设显示；两边都有的名字以舞台预设为准，比如 `glass` 是半透明，要全透明用 `clear_glass`）。程序里自己给的颜色、粗糙度等保留。
  - 选哪个：简单道具、车辆简模、要快 → kit；布尔、圆角、放样、螺纹、关节、草木苔藓 → sand3d；装了 bob 且要封闭实体 / 每个零件的检查结果 → bob；两样都要 → 先用 sand3d 做零件存进库，再在 kit 里 `kit.part('code:<名字>')` 拼起来。kit 失败不会自动改用 sand3d，反过来也一样。
  - 同名：同一后端重做是替换；库里同名模型是另一个后端做的，默认跳过并说明原因，要换掉传 `replace:true`（从旧模型摆出来的物体会丢模型）。
  - 两个后端结果一样：都返回四视图预览、`stats`（面数、尺寸），库里都有预览图、尺寸和 `backend`，摆放规则相同。

### 14.3 场景生成（同一个 `id` 重跑 = 替换）
- 地形：`{"action":"generate_terrain","id":"land","style":"valley","size":[140,140],"height":9,"seed":3,"river":true}`。
  `style`：hills / mountains / valley / plains / dunes / canyon。中心 `flat`（默认半径为尺寸的 12%）保持 y=0 平地给表演区。`river:true` 自动沿 Z 蜿蜒，或 `{points:[[x,z],...], width, depth}`；会同时生成水面（label `water`）。贴图默认草地 / 沙 / 碎石，`texture` 可换。
- 散布：`{"action":"scatter","kind":"pine","count":120,"area":{"center":[0,0],"size":[130,130]},"height":[8,14],"keep_clear":{"center":[0,0],"radius":12}}`。
  `kind`：rock / boulder / tree / pine / bush（程序生成，不用下载），或 `query` 用库里的模型（`"query":"pine tree","style":"realistic"`）。
  自动避开陡坡（`max_slope`）、水面、`avoid` 里的物体，保持最小间距；整片是一个物体（实例化），一个 label。
- 房间：`{"action":"generate_room","id":"room","size":[6,5,2.8],"door":{"wall":"south"},"windows":[{"wall":"north","width":2}],"floor":"wood floor"}` → 地板 / 墙 / 窗（/ 天花板）分开的物体。
- 街道：`{"action":"generate_street","id":"st","length":80,"lanes":2}` → 马路（沥青贴图、车道线、斑马线）、人行道、两侧楼、路灯。
- 生成的都存为 `input/3d_assets/generated/*.json`，跟着项目保存，所有通道正常（mask 按 label）。

### 14.3.1 内置场景模块（0.8.8）
插件自带五个场景模块（0.9.2 加了动物和特效）（插件的 `scenes/` 目录；`input/3d_assets/scenes/` 下有同路径文件时用那份，可以复制过去改），用 `add_scene_module` 的 `src` 指定，记录的位置 / 关键帧移动整个模块：
- `ocean/scene.js`：three.js 的 Water + Sky（WebGL 用 Water.js / Sky.js，WebGPU 用 WaterMesh / SkyMesh），波纹法线贴图由代码生成。参数 `size`（米，默认 2000）、`water_color`、`distortion`、`wave_scale`（越大波纹越细；相机贴近水面时用 8–15）、`speed`、`sun_elevation`、`sun_azimuth`、`sun_intensity`、`sky`、`turbidity`、`rayleigh`、`mie`、`mie_g`、`tonemap`（`auto`：legacy 光照档的页面由模块自己压缩天空和高光，`on` / `off`）、`exposure`（0.5）。
- `lensflare/scene.js`：一盏点光加镜头光晕（光晕贴图由代码画，不用 three.js 自带的非商用贴图）。参数 `color`、`intensity`、`distance`、`glow_size`（1080 行画面上的像素）、`ghosts`。把模块放到光源位置（如太阳方向 1500 m 处，`intensity:0` 只要光晕）；有物体挡住光源时光晕和鬼影会消失。
- `clouds/scene.js`：光线步进的体积云（只支持 WebGL）。参数 `size`（[x,y,z] 米）、`color`、`threshold`、`opacity`、`range`、`steps`、`noise_scale`、`drift`（随时间漂移，噪声不平铺，长时间漂移会出现接缝）、`resolution`。
- `wildlife/scene.js`（0.9.2）：animaJS 的动物（MIT，263 个物种：哺乳动物、鸟、爬行类、鱼、昆虫 ...），动作由代码按舞台时间算，任意帧可渲染。WebGL / WebGPU 都行。参数：
  - `species`（默认 `red-fox`；用 `rt_library` 搜 `kind:"module"` 查名字，id `animajs:<物种>` 冒号后面那段）、`activity`（不给就用物种默认的；可用的值按类别不同：猫狗狐狸等食肉类 `walk` / `stalk` / `trot` / `run` / `sit` / `groom` / `sleep` / `idle`，马和牛 `walk` / `trot` / `gallop` / `graze` / `alert` / `idle` / `rest`，鸟 `flight` 或它栖息方式对应的那一个；鸟给了不支持的值会报错，见模块的 `update_error`）、`count`（几只）、`spread`（散开的半径，米）、`scale`（真实尺寸的倍数：瓢虫只有 8 毫米，昆虫常用 10–20）、`time_scale`。
  - `path`：`[[x,z],...]`（模块本地坐标，米）让动物沿路线走，`path_speed`（米/秒）、`path_closed`；不给就在原地附近活动。`perch_height`：鸟落脚点的高度。
  - 模块的 `pos` / `rot` / 关键帧移动动物活动的那块地面（本地 y=0 是地面）。地面是平的：不会贴合地形起伏，也不避开场景里的物体。
  - 第一次用某个物种时下载运行库和它所在的模型包（几 MB，要联网），之后离线可用。63 个昆虫模型改自 xr843 的 Insect World（MIT）。
- `vfx/scene.js`（0.9.2）：Eteru ThreeJS VFX 的效果（Apache-2.0；法阵、火焰、能量束这类着色器特效）。只支持 WebGL。三种输入给一种：
  - `file`：素材库里现成的效果文档（8 个）：`eteru/examples/furnace-breath.effect.json`（喷火）、`eteru/examples/astral-bloom.composition.json`、`eteru/examples/aurora-weave.composition.json`、`eteru/assets/showcase/` 下的 `golden-loom.vfx.json`、`chronoshatter-astrolabe.vfx.json`、`ferrofluid-crucible.vfx.json`、`heart-of-the-eclipse.vfx.json`、`mycelial-nocturne-bloom.vfx.json`。`rt_library` 搜 `kind:"module"`、`eteru`，每条的 `notes` 里就是可以直接用的写法和时长。
  - `doc`：自己写的 eteru-vfx/1 文档（对象），只能用 `blk-*` 积木；先 `rt_library` `fetch` `eteru:blocks` 读积木说明。带 `"use":"fx:…"` 的文档引用 Eteru 工作室的预设目录，这里播不了。
  - `effect`：用户在 Eteru 工作室（https://sunnev.github.io/Eteru-ThreeJS-VFX/）导出的 Three.js 模块，放到 `input/3d_assets/scenes/vfx/` 下，写相对路径。预设目录里的 500 多个效果走这条路。
  - 时间：`start`（秒，效果从这时开始）、`speed`、`loop`（默认 true）、`duration`（覆盖效果自己的时长）、`hide_after`（不循环时播完隐藏）、`wind`（[x,y,z]）。效果自带尺寸（常见 5–15 米），用模块的 `scale` 缩放。
  - 只进 shader 通道；路径追踪不渲染。渲染器（3.9 MB）第一次用时下载。
- `flipbook/scene.js`（0.9.2）：序列帧特效，一张始终朝向相机的卡片按舞台时间换格。用 `add_flipbook` 操作放（它就是这个模块加上“调 TsubuNova 渲染”这一步），WebGL / WebGPU 都行。两种来源：
  - `file`：现成的序列帧，放在 `input/3d_assets/scenes/flipbook/` 下。用户在 [TsubuNova](https://github.com/HarukiExplorer/TsubuNova)（MIT，本地的 3D 特效编辑器）里导出的序列帧文件夹（`Atlas.json` + `Atlas.png` + `Project.tsubunova.json`）整个放进去，`file` 写 `<文件夹>/Atlas.json`：格子、每格时长、是否循环从 JSON 读，卡片的大小和离地高度从项目文件读。任何行列式的 PNG 也行：`{"action":"add_flipbook","file":"smoke.png","columns":8,"rows":8,"fps":24,"size":2}`。
  - `project`：一个 TsubuNova 项目（素材库 id `tsubunova:<id>`，或放在 `scenes/flipbook/` 下的 `.tsubunova.json`），由**用户自己装的 TsubuNova** 渲染成序列帧。渲染方向取 `camera`（默认当前相机）相对 `pos` 的方向，所以卡片上的画面就是从这台相机看过去的样子。
    ```json
    {"action":"add_flipbook","name":"MoonGarden","project":"tsubunova:moon-garden","pos":[0,0,0],"camera":"Cam1","aim_height":0.8,
     "options":{"frames":36,"tile":256},"start":1.0}
    ```
    找 TsubuNova 的顺序：环境变量 `RTVP_TSUBUNOVA`（解压出来的文件夹）、`~/TsubuNova`；Node 版要 PATH 上有 Node.js 22.15 以上，Windows 版自带。没装时返回 `skipped`，`reason` 里有下载地址，`rt_doctor` 的“特效”一栏也写着；**告诉用户，不要替用户装**。没装也能用 `file` 这条路。
    `options`（TsubuNova 的序列帧选项）：`frames` 16 / 36 / 64，`tile` 128 / 256 / 512，`yaw` / `pitch`（度；给了就不用 `camera`。`yaw` 0 是从舞台正面 +Z 看，`pitch` 正值是从上往下看），`zoom`，`ortho`，`start` / `end`（秒），`scale` 1 / 2，`samples` 1 / 2 / 4，`shutter`，`trim`。CPU 渲染，36 帧 256 像素大约几秒到几分钟；同一个项目和选项只渲染一次（结果在 `scenes/flipbook/<名字>_<哈希>/`）。返回里的 `view` 是实际用的角度。
  - 其他参数：`size`（卡片高度，米；默认用效果自己的尺寸）、`start`（秒）、`speed`、`loop`（默认按图集）、`hide_after`（一次性效果播完隐藏，默认 true）、`blend`（`normal` / `add`）、`opacity`。
  - 限制：卡片是从一个方向渲染的平面画面，相机绕着它转时画面不变。相机位置变化大的镜头，换个角度再渲染一次（改 `camera` 或 `options.yaw`），或者改用粒子 / vfx 模块。只进 shader 通道，路径追踪不渲染。用了 TsubuNova 的部件要告诉用户许可（MIT）。用 TsubuNova 5.0.0 实测过上下和俯仰方向；左右方向（`yaw` 的正负）还没有用不对称的效果核对过。
- 注意：相机默认远裁剪面 `far` 是 100 米，海面、远处的云和光晕要给相机设大一些（如 `far: 3000`）。天空盒是模块的一个部件，在 mask / color 通道里会盖满画面；要用这些数据通道时设 `sky:false`，天空改用 `set_environment`。
- 例：`{"action":"add_scene_module","id":"sea","src":"ocean/scene.js","params":{"sun_elevation":6}}`、`{"action":"add_scene_module","id":"flare","src":"lensflare/scene.js","pos":[-60,14,-160]}`。

### 14.4 看图建场景
用户给一张图时，**你自己看图**，按下面顺序做（或一次写成 `build_scene`）：
1. `set_reference_image`：`{"image":"<input 下的文件或 URL>","opacity":0.5}`，图半透明叠在 camera 视图上（只在视口，不进出片，随项目保存）。返回里提示画面比例不一致时，按图的比例设出片尺寸。
2. `calibrate_camera`：估镜头（`fov` 或 `focal_mm`）、机位高度 `height`（人眼约 1.6）、地平线在图里的位置 `horizon_y`（0 顶 .. 1 底，算俯仰）、`roll`。
   会去掉这台相机自己的位姿关键帧、运镜路径和“注视目标”（一张图就是一个固定视角）。
3. 地面 / 环境：Grid、`generate_terrain`、`generate_room` 或 `generate_street`；`set_environment`（`preset`、`time` 或 `hdri`）；太阳方向从阴影判断。
4. `place_from_image`：每个物体给图里的框 `bbox:[x0,y0,x1,y1]`（0..1，左上为原点），从相机穿过框底中心打到地面 = 位置，框顶给高度；
   框底是物体的近侧，自动往后挪半个进深。每项可以是 `query`（库）、`code`（build_model）或 `kind`+`count`（散布）；`facing`：camera / away / left / right，或 `yaw`；不在地面上的东西用 `on`。
5. `compare_reference`：返回“原图 | 渲染 | 50% 叠加”一张图，对比位置、大小、地平线、光向，不对就改，再比。
- `build_scene` 一次完成 1–5：`{"action":"build_scene","scene":{"environment":{"time":"dusk"},"ground":{"type":"street","length":60},"camera":{"name":"Cam1","fov":45,"height":1.6,"horizon_y":0.48},"reference":{"image":"ref.jpg"},"objects":[{"query":"sedan","bbox":[0.1,0.55,0.4,0.8],"label":"car"}],"lights":{"sun":{"azimuth":240,"elevation":15}}}}`。
- 局限：结果是“同样的场景”，不是“同一张图”；品牌外形、人物长相做不到一模一样（人物用内置角色）。

<!-- BEGIN GENERATED: ops.schema.json (tools/gen_agent_reference.py) -->

## 附录 A：全部指令参数速查（自动生成，schema 0.9.4）

| 指令 | 别名 | 作用域 | 说明 |
|---|---|---|---|
| `clear_scene` | `reset_scene` | stage | Remove all top-level objects (grid_default always kept). |
| `set_timeline` | — | stage | The stage's own time range (= the playback bar start / end frame inputs, saved in the project), fps, resolution, playhead. An upstream ComfyUI time date wins: then start/end/fps are skipped (skipped_range + reason). |
| `undo` | — | stage | Undo the last N stage edits (each agent batch is one step). Restores the scene only: viewport layout, pane views / cameras, orbit view and playhead stay as they are. |
| `redo` | — | stage | Redo N undone stage edits (scene only, like undo). |
| `assign_scene_layer` | `upsert_scene_layer` | stage | Create/find a Scene Layer and set its members (ids, names or globs like Dune_*; globs match top-level objects only, except scene module part ids: "shiomi_pier/world/*"). exclusive (default true) removes them from other layers; mode replace|add. The nearest layered record wins: a module part in Layer2 below a module in Layer1 is Layer2 (visibility and mask colour). |
| `set_studio_lighting` | — | stage | The stage's built-in fill light. While enabled it is in every render too (page, headless, standalone); turn it off when the scene has its own lights. |
| `set_viewport` | — | stage | Viewport layout and per-pane view / pass. |
| `add_object` | `update_object`, `upsert_object` | stage | add_object always creates; update_object only modifies (skips if not found); upsert_object modifies or creates. |
| `normalize_scale` | — | stage | Bring an object to real-world metres (v0.7.1). |
| `delete_object` | `remove_object` | stage | Delete an object (grid_default protected). |
| `add_camera` | `update_camera`, `upsert_camera` | stage | add_camera / upsert_camera modify an existing camera with the same id/name or create one; update_camera skips if not found. |
| `add_curve` | `update_curve`, `upsert_curve` | stage | Existing curves change only the passed fields; update_curve skips if not found. |
| `bind_curve` | — | stage | Bind a path curve to a camera or object. |
| `set_keyframes` | `add_keyframe` | stage | keyframes={prop:[...]} replaces whole tracks; frame + pos/rot/scale/fov inserts one key. |
| `add_shot` | `update_shot`, `set_shots` | stage | Existing shots change only the passed fields; update_shot skips if not found; set_shots replaces all non-upstream shots by default. 0.8.5 Shot Edit tracks (one panel, one track per camera): each camera has ONE main track; another shot of the same camera becomes a segment of that track and must not overlap its segments (else skipped with a reason) — give consecutive ranges (0-48, 48-96). Extra tracks of a camera come only from importFromCamera (Imp Cam, a baked copy; the source camera is untouched). A name matches a shot of the given camera only. update_shot with rebake:true re-bakes an Imp Cam track from its source. Omit easeIn/easeOut unless wanted (both false removes the ease). |
| `clear_shots` | — | stage | Remove every shot (including upstream ones). |
| `capture_preview` | — | stage | Offscreen preview PNGs saved to output/rt_vp_live_preview/. |
| `set_shot_motion` | — | stage | Camera motion for a shot without a ComfyUI Camera Control node (0.8.2): the same motion scripts, embedded as port studio_motion; renders the same in both hosts. motion none removes it. |
| `set_material` | — | stage | Material preset / values for objects (0.8.2): ids or match (part of id / name). Beauty pass only; colour stays the object's color. |
| `place_asset` | — | stage | 0.8.6 Place a model from the shared asset library (input/3d_assets/library/rtvp): local first, then Poly Haven (realistic) / Kenney / Quaternius (stylized), CC0, downloaded on demand. Real size (Poly Haven / code models as authored, others by category or height), stands on the ground (or `on` an object), labelled into a Scene Layer (mask class). No good match -> skipped with the closest names: build it with build_model. |
| `build_model` | — | stage | 0.8.6 Make a model with any tool and hand it over: a program in `code` / `code_file` for one of the backends, or a finished model file in `file`. The result stands on the ground, is kept in the library (codemodels/<name>, place_asset puts it anywhere again) and is placed. Answer: `mesh` = numbers about the file (size, open edges, flipped, floating or intersecting parts), `size_error` against spec.size, `checks` of the backend, then a 4-view picture with a 1 m grid. Which tool, or whether to take something ready-made, is your decision; what each can and cannot do and how long it takes: skills/rt-3d-vp/MODELING.md. All programs work in metres; kit and the stage: Y up, front +Z; sand3d, bob, blender: Z up, front -Y. Rebuilding a name replaces it (old files in codemodels/<name>/.prev/). |
| `add_flipbook` | — | stage | 0.9.2 A sprite-sheet effect (fire burst, magic circle, impact ...) on a card that faces the camera: built-in scene module flipbook/scene.js, upsert by id / name. Either `file`: a flipbook the user exported from TsubuNova (Atlas.json with Atlas.png and Project.tsubunova.json next to it) or any rows x columns PNG, below input/3d_assets/scenes/flipbook/. Or `project`: a TsubuNova project rendered into a flipbook by the user's own TsubuNova install (RTVP_TSUBUNOVA or ~/TsubuNova, see rt_doctor; not installed: skipped with the download address, tell the user, do not install it), seen from where `camera` stands relative to `pos`; the same project and options are rendered once (36 frames of 256 px take seconds to minutes on the CPU). The card is a flat picture from that one direction: for a camera that moves around the effect render it again from the new side, or use particles / the vfx module. Plays on the stage clock (any frame, any order); the effect's real size and height come from the project; WebGL and WebGPU; beauty pass only (not in mask / depth / normal), not path traced. TsubuNova is MIT: say so when you use its parts. |
| `generate_terrain` | — | stage | 0.8.6 Seeded terrain (ground): hills|mountains|valley|plains|dunes|canyon, optional river with a water surface, flat action area around flat.center (y = 0 there), slope / height colouring, library texture (triplanar). Same id = replace. |
| `scatter` | — | stage | 0.8.6 Scatter many copies (instanced, one object) over the ground: kind rock|boulder|tree|pine|bush (procedural, no download) or a library model (query / asset). Seeded; keeps off steep slopes, water, `avoid` objects and keep_clear; min spacing. |
| `generate_room` | — | stage | 0.8.6 A room: floor (library texture), walls with a door opening and window openings (+ glass), optional ceiling; separate objects with labels floor / wall / window / ceiling. |
| `generate_street` | — | stage | 0.8.6 A street along Z: road (asphalt texture, lane markings, crosswalk), sidewalks, a row of buildings on each side (windows), street lights. Objects labelled road / road marking / sidewalk / building / street light. |
| `set_reference_image` | — | stage | 0.8.6 Show a picture semi-transparent over the camera view (viewport only, never rendered; saved with the project) to match a scene to it. image = file under input/, URL or data URL; image null = remove. |
| `calibrate_camera` | — | stage | 0.8.6 Set a camera from what a picture shows: lens (fov or focal_mm), camera height above the ground, horizon_y (where the horizon is in the picture, 0 top .. 1 bottom -> pitch), roll, yaw, x / z. |
| `place_from_image` | — | stage | 0.8.6 Stand objects where they are in the picture: each object's bbox [x0, y0, x1, y1] (0..1, from the top left) -> ray from the calibrated camera through the bottom centre onto the ground (or `on` an object) = position; the box top gives the height. Each object is a place_asset (query / asset), build_model (code) or scatter (count + kind / query). |
| `compare_reference` | — | stage | 0.8.6 Render the camera and return one image: reference | render | 50% overlay, to check placement, scale, horizon and light against the picture. |
| `build_scene` | — | stage | 0.8.6 One scene description -> environment, ground (plane / terrain / room / street), calibrated camera, reference picture, objects (place_from_image), sun / lights, and a comparison image. The agent writes the description from the user's sentence or from looking at a picture. |
| `add_particles` | `update_particles` | stage | 0.8.5 particle effect (three.quarks), upsert by id / name; update_particles only modifies. Deterministic (seeded, fixed sub-steps): frame N always looks the same. Shader pass only, plus the mask pass with mask:true; never in depth / normal; not path-traced. |
| `add_scene_module` | `update_scene_module` | stage | 0.8.7 (prototype) scene module: standard three.js code (an ES module under input/3d_assets/scenes/, importing 'three' / 'three/addons/') runs as-is in the stage, no conversion. The stage owns the clock: the module's update(ctx) gets ctx.t / ctx.frame for exactly the frame shown or rendered; Math.random is seeded. The record's own transform / keyframes move the whole module. Upsert by id / name; update_scene_module only modifies (params / seed / src reload the module, overrides do not). Returns the module's named object tree. Every node of the module's tree is also a stage record (type module_part, id "<module id>/<path>"): select it, put it in a Scene Layer (assign_scene_layer), it gets its own colour in the color pass and its layer's colour in the mask pass. Parts are never saved themselves: edits (inspector, gizmo, delete = hide) become overrides. params.interactive = true: the module keeps its page's keyboard / mouse controls (state goes on while played; not reproducible in renders); its Q W E R A keys are Shift + key in the studio. WebGPU renders: a module may export post(ctx, {scenePass, color, depth, camera, renderer}) returning a vec4 node or {node, frame(camera, renderer), colorTransform: false} to run its page's own post chain (screen-space passes, its tone map / grade); colorTransform false skips render_profile.quality color / post. |
| `describe_scene_module` | — | stage | 0.8.7 (prototype) a scene module's params, defaults, errors, cameras, part count and object tree; every node has its part id ("<module id>/<path>", usable in assign_scene_layer; the path without the module id is the overrides key). |
| `bake_module_camera` | — | stage | 0.8.7 a scene module's own camera (moved by its code, e.g. a page's cameraman) as linear position / rotation (YXZ) / fov keys of a stage camera, one per frame: the module is stepped through start..end. upsert_camera the stage camera first; re-running replaces those keys. |
| `bake_module_audio` | — | stage | 0.8.7 a scene module's own sound as a stage audio track (set_audio): the module (one that exports audio: {record, render}) is stepped through start..end, its records rendered offline to input/3d_assets/<module id>_audio.wav, placed at start. Same track name = replaced, so re-running updates it. |
| `simulate_crowd` | — | stage | 0.8.5 crowd / group motion: steering (path following, arrive, separation, obstacle avoidance, wander, flocking) simulated with a fixed step and seed, baked into position / rotation keyframes. Re-running replaces only keys an earlier run baked; clear:true removes them. Characters get their walk clip speed matched. |
| `list_assets` | — | stage | Built-in blockout scenes / scale references and material presets (0.8.2; MCP rt_list_assets adds the files in input/3d_assets). |
| `set_environment` | — | stage | Scene environment (0.8.2): background / procedural sky / environment light / fog. Absent = the studio look. Beauty (shader) pass only; data passes unchanged. |
| `set_audio` | — | stage | 0.8.7: the stage's soundtrack (scene audio_tracks): audio files under input/ placed at a stage frame. ComfyUI's 3D Stage mixes them into its audio_out (AUDIO, the stage's frame range) for Save Audio / video nodes. |
| `set_render_profile` | — | stage | 0.8.3: the project's render profile, merged (a key set to null removes it; reset:true clears). lighting legacy (the stage's r128 look, default) | standard (0.8.7, stock three.js) | physical (three.js r155+ units and falloff, as modern three.js scenes); three r186 | r187 | r188 (opt-in) pins the build; quality is the default final quality of every render and of capture_preview quality:true (e.g. a post chain {post:{...}}). lighting / three restart the studio editor after the command and are passed to headless renders. |
| `configure_shots_out` | `set_shots_out` | graph | Configure 🎬Shots out node(s). |
| `add_graph_node` | — | graph | Create (or reuse by alias) a ComfyUI node. |
| `connect_graph_nodes` | `connect_graph` | graph | Link two node slots (ids, aliases, titles, or 'stage'). |
| `focus_node` | `show_node` | graph | Show one node on its own in the ComfyUI canvas at 100% zoom (zoom adjustable), centred and selected. node = id, alias, title or type (fuzzy). |
| `list_graph_nodes` | — | graph | List graph nodes, links and simple widget values. |
| `queue_comfy_workflow` | `run_workflow`, `queue_prompt` | graph | Queue the whole workflow after the batch. |

### `clear_scene`（别名：reset_scene）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `keep_cameras` | boolean | true | false also removes cameras and all shots |

### `set_timeline`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `start_frame` | integer |  |  |
| `end_frame` | integer |  |  |
| `total_frames` | integer |  | alias of end_frame |
| `fps` | integer |  |  |
| `current_frame` | integer |  |  |
| `width` | integer |  | needs height too |
| `height` | integer |  | needs width too |
| `playing` | boolean |  |  |

### `undo`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `steps` | integer | 1 |  |

### `redo`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `steps` | integer | 1 |  |

### `assign_scene_layer`（别名：upsert_scene_layer）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `layer` | string（必填） |  |  |
| `objects` | array |  |  |
| `match` | array |  |  |
| `exclusive` | boolean | true |  |
| `mode` | string ∈ replace / add |  |  |
| `create` | boolean | true |  |
| `color` | string |  |  |
| `enabled` | boolean |  |  |

### `set_studio_lighting`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | true |  |
| `intensity` | number |  |  |

### `set_viewport`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `layout` | string ∈ single / split-h / split-v / tri / quad / close |  |  |
| `pane_views` | array |  | orbit|camera|top|bottom|left|right|front|back (director = camera). camera:<camera id or name> gives that pane its own camera; each camera pane keeps its camera until changed. Result pane_views shows what each pane shows. |
| `pane_pass_modes` | array |  | shaded|color|graybox|depth|normal|checker|wireframe|mask per pane |
| `display_mode` | string |  | applies to every pane unless pane_pass_modes is given |
| `fx` | object |  | 0.8.5 成片预览 in camera panes: {enabled, follow (0.8.7, default true: show the final render quality — colour, exposure, post chain, LUT, AO; result fx_status), ao (bool), lut (key|file:<path>|none; manual, used when follow is false)}; viewport only, renders unaffected; WebGL and WebGPU pages (WebGPU: the render look itself, webgpu_look.js) |

### `add_object`（别名：update_object, upsert_object）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `object_type` | string |  | cube|sphere|cylinder|triangle|plane (Grid: flat 5x5 m at the origin; aliases floor|ground)|null|character|light_point|light_spot|light_sun|light_ambient|light_hemisphere (0.8.3)|particles (0.8.5, see add_particles)|blockout_* (aliases: shape, primitive) |
| `groundColor` | string |  | light_hemisphere: colour from below (0.8.3) |
| `decay` | number |  | point / spot falloff exponent (physical-lights projects; 0.8.3) |
| `shadow` | object |  | light shadow settings when created (0.8.3): {bias, normalBias, radius, mapSize: [w, h], camera: {left, right, top, bottom, near, far}} |
| `shape` | string |  |  |
| `primitive` | string |  |  |
| `pos` | array |  |  |
| `rot` | array |  | degrees, YXZ |
| `scale` | array |  |  |
| `color` | string |  |  |
| `overrideHierarchyColor` | boolean |  |  |
| `prompt` | string |  | object description for regional prompts / Shot Spec (v0.7.1) |
| `material` | string|object |  | material preset (sand|rock|...|glass|emissive|none) or {preset, roughness, metalness, emissive, emissive_intensity, opacity} (0.8.2) |
| `target_height` | number |  | scale the object to this real height in metres (v0.7.1) |
| `normalize_units` | boolean | true | auto-detect cm/mm/inch exports of external models (v0.7.1) |
| `size` | number|array |  | number = uniform size; array = [w, h, d] (cube) / [width X, length Z] (plane, default [5,5]) |
| `radius` | number |  |  |
| `height` | number |  |  |
| `segments` | integer |  |  |
| `divisions` | integer |  |  |
| `modelFile` | string |  | path under ComfyUI/input, e.g. 3d_assets/car.glb |
| `modelUrl` | string |  |  |
| `fileName` | string |  |  |
| `activeClipIndex` | integer |  |  |
| `animSpeed` | number |  |  |
| `allow_tilt` | boolean |  |  |
| `lightType` | string |  |  |
| `intensity` | number |  |  |
| `distance` | number |  |  |
| `angle` | number |  | > pi = degrees, else radians |
| `penumbra` | number |  |  |
| `castShadow` | boolean |  |  |
| `enabled` | boolean |  |  |
| `look_at` | array |  |  |
| `target` | string |  |  |
| `keyframes` | object |  |  |
| `autoCenter` | boolean |  | 3DGS/PLY: recentre the cloud (default true; false for Camera Solver point clouds, which are auto-detected) |
| `flipY` | boolean |  | 3DGS/PLY: flip Y/Z (COLMAP convention) |
| `splatScale` | number |  | 3DGS/PLY: splat size multiplier |
| `splatMode` | string ∈ scene / background |  |  |
| `opacity` | number |  |  |
| `cropRadius` | number |  |  |

### `normalize_scale`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `target` | string（必填） |  |  |
| `id` | string |  |  |
| `name` | string |  |  |
| `target_height` | number |  |  |
| `auto_units` | boolean | true |  |

### `delete_object`（别名：remove_object）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `target` | string |  |  |

### `add_camera`（别名：update_camera, upsert_camera）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `camera` | string |  |  |
| `pos` | array |  |  |
| `rot` | array |  |  |
| `look_at` | array |  |  |
| `target` | string |  |  |
| `targetObjectId` | string |  |  |
| `targetObjectName` | string |  |  |
| `fov` | number |  |  |
| `focalLengthMm` | number |  |  |
| `far` | number |  |  |
| `near` | number |  | 0.8.7: near clip plane in metres (default 0.5; set it for cameras inside vehicles / rooms) |
| `color` | string |  |  |
| `aimMode` | string ∈ free / look_at |  |  |
| `targetAnchor` | string |  |  |
| `focusDistance` | number |  |  |
| `autoFocusTarget` | boolean |  |  |
| `dutchAngle` | number |  |  |
| `hudGuideMode` | string |  |  |
| `keyframes` | object |  |  |
| `create_shot` | boolean | true |  |
| `make_active` | boolean | true |  |

### `add_curve`（别名：update_curve, upsert_curve）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `curveId` | string |  |  |
| `id` | string |  |  |
| `name` | string |  |  |
| `color` | string |  |  |
| `controlPoints` | array |  |  |
| `points` | array |  |  |
| `closed` | boolean |  |  |
| `tension` | number |  |  |
| `startFrame` | integer |  |  |
| `endFrame` | integer |  |  |
| `startPct` | number |  |  |
| `endPct` | number |  |  |
| `reverse` | boolean |  |  |
| `facePath` | boolean |  |  |
| `pathRotation` | number |  |  |
| `pos` | array |  |  |
| `rot` | array |  |  |
| `scale` | array |  |  |
| `bindTarget` | string |  |  |
| `target` | string |  |  |
| `targetCameraId` | string |  |  |
| `targetObjectId` | string |  |  |

### `bind_curve`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `curveId` | string |  |  |
| `curve` | string |  |  |
| `id` | string |  |  |
| `target` | string |  |  |
| `bindTarget` | string |  |  |
| `camera` | string |  |  |
| `object` | string |  |  |

### `set_keyframes`（别名：add_keyframe）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `target` | string |  |  |
| `id` | string |  |  |
| `name` | string |  |  |
| `keyframes` | object |  |  |
| `frame` | integer |  |  |
| `pos` | array |  |  |
| `rot` | array |  |  |
| `scale` | array |  |  |
| `fov` | number |  |  |
| `interpolation` | string ∈ smooth / linear / bezier |  |  |

### `add_shot`（别名：update_shot, set_shots）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `shots` | array |  | set_shots only |
| `replace` | boolean | true | set_shots only |
| `id` | string |  |  |
| `name` | string |  |  |
| `camera` | string |  |  |
| `cameraId` | string |  |  |
| `cameraName` | string |  |  |
| `start` | integer |  |  |
| `end` | integer |  |  |
| `enabled` | boolean |  |  |
| `easeIn` | boolean |  | ease in (a time remap, shown as E); omit when not wanted — false on both removes it |
| `easeOut` | boolean |  |  |
| `easeInEndPct` | number |  |  |
| `easeOutStartPct` | number |  |  |
| `scaleConfig` | object |  |  |
| `cameraControl` | object |  |  |
| `appliedPorts` | array |  |  |
| `importFromCamera` | string |  |  |
| `importMode` | string ∈ override / delta |  |  |
| `reuseDefaultSlot` | boolean | true |  |
| `rebake` | boolean |  | update_shot on an Imp Cam track: re-bake it from the source camera's current motion |

### `clear_shots`
无参数。

### `capture_preview`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `camera` | string |  |  |
| `shot` | string |  |  |
| `frame` | integer |  |  |
| `passes` | array |  | shader|color|depth|normal|pose|skeleton |
| `width` | integer |  |  |
| `height` | integer |  |  |
| `quality` | object|boolean |  | 0.8.3: shade the shader pass with this final quality (as rt_render_shot); true = the project's render_profile quality |

### `set_shot_motion`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `shot` | string |  | shot id or name |
| `camera` | string |  | camera id or name (its selected or first shot) |
| `motion` | string |  | dolly_in|dolly_out|orbit|pan_left|pan_right|pedestal|tilt_up|tilt_down|follow|hitchcock|shake|handheld_breath|impact_shake|pov_head|wide_to_closeup|medium_to_closeup|ots_left_to_right|low_to_eye_orbit|none |
| `strength` | number | 1 |  |
| `speed` | number | 1 |  |
| `target` | string |  | object id or name (default: the camera's look-at target) |
| `start` | integer |  |  |
| `end` | integer |  |  |
| `override` | boolean |  | replace the camera's own motion instead of adding to it |

### `set_material`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `ids` | array |  |  |
| `id` | string |  |  |
| `match` | string |  | every object whose id or name contains this |
| `preset` | string |  | sand|rock|concrete|wood|fabric|plastic|rubber|painted_metal|brushed_metal|chrome|glass|emissive|reflective_floor|wet_floor (0.8.5)|car_paint|clear_glass|ceramic|velvet|leather|water (0.8.6)|none |
| `reflect` | object |  | 0.8.5 planar reflection layer on the top surface: {strength 0-1, blur 0-1}; shader pass only (floors, platforms, tables) |
| `roughness` | number |  |  |
| `metalness` | number |  |  |
| `emissive` | string |  | self|#rrggbb |
| `emissive_intensity` | number |  |  |
| `opacity` | number |  |  |
| `texture` | string |  | 0.8.6 asset-library material: a query ("wood floor", "asphalt", "red brick") or id (polyhaven:textures/<id>, ambientcg:<id>) -> PBR maps, downloaded on demand (CC0) |
| `tile` | number |  | 0.8.6 metres one texture repeat covers (triplanar; default from the library, ~2) |
| `triplanar` | boolean |  | 0.8.6 world-space projection (default true: no UVs needed); false = the model's own UVs (uv_repeat) |
| `uv_repeat` | number |  |  |
| `keep_color` | boolean |  | 0.8.6 tint the texture with the object's colour (default: texture colour) |
| `normal_scale` | number |  |  |
| `ao_strength` | number |  |  |
| `clearcoat` | number |  | 0..1 (0.8.6 physical) |
| `clearcoat_roughness` | number |  | 0..1 |
| `sheen` | number |  | 0..1 fabric sheen |
| `sheen_roughness` | number |  | 0..1 |
| `sheen_color` | string |  | #rrggbb |
| `transmission` | number |  | 0..1 see-through glass / liquid |
| `ior` | number |  | 1..2.33 |
| `thickness` | number |  | metres |
| `iridescence` | number |  | 0..1 |

### `place_asset`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string |  | English: "pickup truck", "coffee mug", "office chair" |
| `asset` | string |  | exact id from rt_library search (polyhaven:models/<id>, kenney:<pack>/<model>, quaternius:<pack>/<model>, code:<slug>) |
| `file` | string |  | a model file under input/ instead |
| `id` | string |  |  |
| `name` | string |  |  |
| `pos` | array |  | [x, y, z]; y null/omitted = on the ground |
| `height` | number |  | metres (overrides the automatic size) |
| `size` | number |  | longest horizontal side in metres |
| `yaw` | number |  | degrees |
| `rot` | array |  |  |
| `on` | string |  | object (id / name) to stand on, e.g. a table |
| `label` | string |  | Scene Layer / mask class (car, person, cup ...) |
| `prompt` | string |  |  |
| `style` | string ∈ any / realistic / stylized |  |  |
| `material` | string|object |  | material preset or set_material-style object (with texture) |
| `near_side_from` | array |  | [x, z] of the viewer: pos is the near side seen from there (place_from_image) |

### `build_model`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `name` | string（必填） |  |  |
| `code` | string|object |  | the program. backend human: the specification, e.g. {"group": "asian", "gender": "male", "height": 1.68, "build": -0.6, "seed": 3, "skin": "#c69a78", "measures": {"waist": 0.84}, "expressions": ["blink", "happy"]}: group asian | black | middle_eastern | white, gender male | female, seed = another person of the kind, variety 0..1 = how far from the average, build -1 slim .. 1 stout, height 1.35 .. 2.4 (adults only), measures in metres (the result lists all with the usual range); backend comfyui: a workflow in API format, or {"workflow": <that or a kept name>, "set": {"6.text": "...", "10.image": "/path.png"}} |
| `human` | string|object |  | 0.9.3 whose measurements the program gets: the name of a model made with backend human, or a specification. kit: `human` (the sheet: joints, landmarks, sections, measures; metres, Y up, front +Z); sand3d and blender: human.joint('left_hand'), .landmark('chin'), .measure('height'), .at / .width / .depth / .girth('waist'), .outline('waist', gap=0.01) (Z up, front -Y); bob: names like h_left_hand, h_waist_at, h_waist_w, h_waist_d, h_waist_ring, h_height; blender also human.body(), .wear(), .cover(), .pose(), .express() (rt_vp/blender_runner.py) |
| `backend` | string ∈ kit / sand3d / bob / blender / human / comfyui / file |  | kit (default; JavaScript: `return` an object made with THREE and the kit; seeds are fixed) | sand3d (Python, build() returns the part; up to 180 s) | bob (Bob script, metres) | 0.9.3 blender (Python with bpy; part('<name>') brings in a library model; a run over 25 s answers "still building": send the same op again to go on waiting) | human (a person's specification) | comfyui (any workflow that ends in a 3D file, on any ComfyUI) | file (a finished model: `file`) |
| `file` | string |  | 0.9.3 a model file made by any tool: full path or a file in input/; .glb .gltf, and through Blender .obj .fbx .stl .ply .usd* .abc .blend |
| `up` | string |  | file / comfyui: the file's axis that points up, y (default) z -z x ... |
| `front` | string |  | file / comfyui: the file's axis that points to the front, +z for up y, -y for up z |
| `scale` | number |  | file / comfyui: factor to metres (0.001 for millimetres); or give height |
| `ground` | boolean |  | file / comfyui: false = leave it where it is in the file |
| `code_file` | string |  | 0.9.3 full path of the program instead of code (.py .js .pipe .json) |
| `edits` | array |  | 0.9.3 [{old, new}]: change only these places of the library's own program of `name` (or of code_file); each old text must stand there exactly once |
| `spec` | string|object |  | 0.9.3 sizes all tools share, or the name of one given before: {"name": "cart", "size": [width, height, depth], "points": {"axle": [x, y, z]} (stage axes), anything else}. kit, sand3d, blender: `spec`; bob: s_<name> |
| `comfy_url` | string |  | comfyui: which ComfyUI (default RTVP_COMFY_ENGINE_URL, else this computer's 8188) |
| `allow_upload` | boolean |  | comfyui: only after the user agreed to send their pictures to another machine |
| `allow_paid` | boolean |  | comfyui: only after the user agreed to nodes that cost money |
| `license` | string |  | licence of a model that is not the user's own work |
| `made_from` | string |  | where such a model comes from |
| `preview` | boolean |  | false = numbers only, no 4-view picture |
| `category` | string |  |  |
| `tags` | array |  |  |
| `seed` | integer |  |  |
| `id` | string |  |  |
| `pos` | array |  |  |
| `height` | number |  | rescale to this height (metres) |
| `yaw` | number |  |  |
| `on` | string |  |  |
| `label` | string |  |  |
| `prompt` | string |  |  |
| `material` | string|object |  |  |
| `near_side_from` | array |  |  |
| `place` | boolean |  | default true |
| `save` | boolean |  | default true |
| `replace` | boolean |  | 0.9.1 replace a library model of the same name built by another backend (objects placed from it lose their model) |

### `add_flipbook`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `name` | string |  |  |
| `id` | string |  |  |
| `pos` | array |  | where the effect's origin (its ground point) stands |
| `file` | string |  | Atlas.json or a sheet PNG, relative to input/3d_assets/scenes/flipbook/ |
| `project` | string |  | library id tsubunova:<id> (rt_library kind module, query tsubunova + what you look for; 344 parts, category recipes = finished effects), or a .tsubunova.json below input/3d_assets/scenes/flipbook/ |
| `camera` | string|boolean |  | with project: the camera whose direction the flipbook is rendered from (default: the active camera; false: TsubuNova's own three-quarter view) |
| `aim_height` | number |  | with project: height above pos (metres) the camera's direction is measured to, default 0 |
| `options` | object |  | with project, TsubuNova's flipbook options: frames 16|36|64, tile 128|256|512, yaw / pitch (degrees; given: camera is not used. yaw 0 = from the stage's front +Z, pitch up = from above), zoom 0.1-12, ortho, start / end (seconds), scale 1|2, samples 1|2|4, shutter 0-1, trim |
| `size` | number |  | height of the card in metres (default: the effect's own; 1 for a plain sheet) |
| `start` | number |  | stage seconds at which it starts (hidden before) |
| `speed` | number |  |  |
| `loop` | boolean |  | default: as the sheet says |
| `hide_after` | boolean |  | a one-shot disappears after its last frame (default true) |
| `blend` | string ∈ normal / add |  |  |
| `opacity` | number |  |  |
| `columns` | integer |  |  |
| `rows` | integer |  |  |
| `frames` | integer |  |  |
| `fps` | number |  | columns / rows / frames / fps: for a plain sheet PNG |

### `generate_terrain`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `style` | string ∈ hills / mountains / valley / plains / dunes / canyon |  |  |
| `size` | number|array |  | [width X, depth Z] metres (default 120) |
| `height` | number |  | relief metres |
| `resolution` | integer |  |  |
| `seed` | integer |  |  |
| `river` | boolean|object |  | true or {points: [[x, z], ...] (default a meander along Z), width, depth, water, color, name, label} |
| `flat` | object|boolean |  | {center: [x, z], radius} kept flat at y 0 (default radius 12% of the size); false = none |
| `texture` | string|boolean |  | library material query (default grass / sand / rocky ground); false = colours only |
| `tile` | number |  |  |
| `label` | string |  |  |
| `prompt` | string |  |  |

### `scatter`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `kind` | string |  |  |
| `query` | string |  |  |
| `asset` | string |  |  |
| `count` | integer |  |  |
| `seed` | integer |  |  |
| `area` | object |  | {center: [x, z], size: [w, d]} |
| `center` | array |  |  |
| `radius` | number |  |  |
| `on` | string|array |  | ground object(s); default every ground (terrain / Grid / floors / roads) |
| `height` | number|array |  | metres or [min, max] |
| `max_slope` | number |  |  |
| `min_spacing` | number |  |  |
| `avoid` | array |  |  |
| `avoid_distance` | number |  |  |
| `avoid_water` | boolean |  |  |
| `water_distance` | number |  |  |
| `keep_clear` | object |  | {center: [x, z], radius} |
| `align_to_ground` | boolean |  |  |
| `random_yaw` | boolean |  |  |
| `yaw` | number |  |  |
| `variants` | integer |  |  |
| `color` | string |  |  |
| `trunk_color` | string |  |  |
| `roughness` | number |  |  |
| `flat` | number |  |  |
| `style` | string |  |  |
| `material` | string|object |  |  |
| `label` | string |  |  |
| `prompt` | string |  |  |

### `generate_room`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `size` | array |  | [width X, depth Z, height] (default [6, 5, 2.8]) |
| `wall_thickness` | number |  |  |
| `door` | object|boolean |  | {wall: south|north|east|west, width, height, offset} or false |
| `windows` | array|boolean |  | [{wall, width, height, sill, offset}] |
| `ceiling` | boolean |  |  |
| `floor` | string|object|boolean |  | texture query (default "wood floor") |
| `wall_color` | string |  |  |
| `wall_texture` | string |  |  |
| `pos` | array |  |  |
| `yaw` | number |  |  |
| `prompt` | string |  |  |

### `generate_street`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `length` | number |  |  |
| `lanes` | integer |  |  |
| `lane_width` | number |  |  |
| `sidewalk` | number |  |  |
| `buildings` | boolean |  |  |
| `building_height` | number|array |  |  |
| `building_depth` | number |  |  |
| `streetlights` | boolean |  |  |
| `light_spacing` | number |  |  |
| `markings` | boolean |  |  |
| `crosswalk` | boolean |  |  |
| `road_texture` | string |  |  |
| `sidewalk_texture` | string |  |  |
| `seed` | integer |  |  |
| `pos` | array |  |  |
| `yaw` | number |  |  |
| `prompt` | string |  |  |

### `set_reference_image`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `image` | string |  |  |
| `opacity` | number |  |  |
| `enabled` | boolean |  |  |

### `calibrate_camera`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `camera` | string |  |  |
| `fov` | number |  |  |
| `focal_mm` | number |  |  |
| `height` | number |  |  |
| `horizon_y` | number |  |  |
| `pitch` | number |  |  |
| `roll` | number |  |  |
| `yaw` | number |  |  |
| `x` | number |  |  |
| `z` | number |  |  |
| `pos` | array |  |  |
| `make_active` | boolean |  |  |
| `clear_keyframes` | boolean |  | default true: drop the camera's position / rotation / fov keyframes (a picture is one fixed view) |

### `place_from_image`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `camera` | string |  |  |
| `style` | string |  |  |
| `objects` | array（必填） |  | [{query | asset | code | kind+count, name, bbox | pos, height, yaw | facing: camera|away|left|right, on, label, prompt, material, category}] |

### `compare_reference`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `object` | string|array |  | 0.9.3 also answer in numbers: this object's outline in the camera (built_box) |
| `bbox` | array |  | the same thing in the reference picture [left, top, right, bottom], 0..1 -> box_error |
| `mask` | string |  | or a black and white picture of it (a file in input/, same framing as the reference) -> overlap 0..1, box_error |
| `preview` | boolean |  | false = numbers only |
| `camera` | string |  |  |
| `frame` | integer |  |  |
| `width` | integer |  |  |

### `build_scene`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `scene` | object（必填） |  | {environment: {preset|time|hdri, fog}, ground: {type: plane|terrain|room|street|none, ...generator params, texture}, camera: {name, fov|focal_mm, height, horizon_y, roll, yaw}, reference: {image, opacity}, objects: [...as place_from_image], lights: {sun: {azimuth, elevation, intensity, color}, extra: [...]}, style, compare} |

### `add_particles`（别名：update_particles）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `preset` | string ∈ fire / smoke / dust / sparks / embers / rain / snow / mist |  |  |
| `pos` | array |  | emitter position (rain / snow: put it above the scene, e.g. y 6) |
| `rate` | number |  | emission multiplier (default 1) |
| `size` | number |  | particle size multiplier |
| `speed` | number |  | speed multiplier |
| `area` | number |  | rain / snow / dust / mist: emitter width in metres |
| `wind` | array |  | [x, y, z] constant force (m/s²) |
| `seed` | integer |  |  |
| `prewarm` | number |  | seconds already running at frame 0 (default 3 for continuous effects) |
| `light` | boolean |  | fire: flickering point light (default on) |
| `particle_color` | string |  | #rrggbb tint |
| `mask` | boolean |  | also in the mask pass (in this object's mask colour) |

### `add_scene_module`（别名：update_scene_module）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `src` | string |  | path below input/3d_assets/scenes/, e.g. golden_valley/scene.js; 0.8.8 built-in modules (plugin scenes/, a copy under input wins): ocean/scene.js (three.js Water + Sky: params size, water_color, distortion, wave_scale, speed, sun_elevation, sun_azimuth, sky, turbidity ...), lensflare/scene.js (a point light with a lens flare: color, intensity, glow_size, ghosts), clouds/scene.js (ray-marched cloud volume, WebGL: size [x,y,z] m, color, threshold, opacity, range, steps, noise_scale, drift); 0.9.2, code and assets fetched on first use (rt_library kind module): wildlife/scene.js (animaJS animals, real size, moved by code: species (animajs:<species>), activity, count, spread, scale, time_scale, path [[x,z],...], path_speed, perch_height), vfx/scene.js (Eteru VFX effects, WebGL: file (eteru/... documents of the library, ids eteru:<name>) | doc (eteru-vfx/1 built from blk-* blocks) | effect (a Three.js module exported from the Eteru studio), start, speed, loop, duration, hide_after, wind) |
| `params` | object |  | module parameters (merged over the module's defaults and earlier values) |
| `seed` | integer |  |  |
| `overrides` | object |  | {"<child>/<grandchild>": {position, rotation (deg), scale, visible, "material.color": "#hex", "material.roughness": 0.4, ...}} by object path below the module root (a node's name when no sibling shares it, else "<name or type>#<n>", e.g. world/Group#3/Mesh#0 — describe_scene_module lists the ids); applied after every update, so they win over the code; merged per path, null removes a path |
| `pos` | array |  |  |
| `rot` | array |  |  |
| `scale` | array |  |  |
| `reload` | boolean |  | re-import the module file and the files it imports (after editing any of them) |

### `describe_scene_module`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string |  |  |
| `name` | string |  |  |
| `depth` | integer |  | tree depth (default 4) |

### `bake_module_camera`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `module` | string |  | scene module id / name |
| `camera` | string |  | stage camera id / name |
| `part` | string |  | the camera's path below the module (describe_scene_module); default its first camera |
| `start` | integer |  | first frame (default 0) |
| `end` | integer |  | last frame (default the project's last) |

### `bake_module_audio`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `module` | string |  | scene module id / name |
| `start` | integer |  | first frame (default 0) |
| `end` | integer |  | last frame (default the project's last) |
| `name` | string |  | track name (default the module's name) |

### `simulate_crowd`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `objects` | array |  | ids / names |
| `match` | string |  | every object whose name contains this |
| `mode` | string ∈ follow_path / goto / wander / flock |  |  |
| `curve` | string |  | path curve id / name (follow_path) |
| `path` | array |  | [[x,y,z], ...] instead of a curve |
| `target` |  |  | goto: [x,y,z] or an object id / name |
| `start` | integer |  |  |
| `end` | integer |  |  |
| `speed` | number |  | m/s (default 1.4 walking, 2 flock) |
| `speed_jitter` | number |  | 0-0.9 per-agent speed variation (default 0.15) |
| `separation` | number |  | extra gap between agents in metres (default 0.4) |
| `spread` | number |  | follow_path: lane width across the path (default 1.5 m) |
| `stagger` | number |  | frames between agents starting |
| `obstacles` |  |  | true (default: other objects in the scene) | false | [{pos, radius}] extra |
| `face` | boolean |  | turn to the walking direction (default true) |
| `yaw_offset` | number |  | degrees, for models not facing +Z |
| `keep_y` | boolean |  | false: follow the path height |
| `seed` | integer |  |  |
| `match_anim` | boolean |  | characters: walk clip speed = average speed / walk_speed (default true) |
| `walk_speed` | number |  | m/s the walk clip is made for (default 1.4) |
| `tolerance` | number |  | key reduction tolerance in metres (default 0.02) |
| `clear` | boolean |  | remove the baked keys |

### `list_assets`
无参数。

### `set_environment`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `preset` | string |  | studio|day|dusk|overcast|night (fills everything); 0.8.8 custom = back to the last non-preset environment (an imported scene's, an HDRI, hand-tuned), kept in the scene as environment_custom while presets are tried |
| `background` | string |  | studio|color|sky|image |
| `color` | string |  | #rrggbb for background color |
| `sky` | object |  | {preset: day|dusk|overcast|night, elevation, azimuth, sun_from_light: true} |
| `image` | string |  | equirectangular JPG/PNG under input/ (background image) |
| `lighting` | number |  | environment light on PBR materials 0..3 (sky / image; up to 50 for light_image) |
| `light_image` | string |  | 0.8.3: equirectangular image under input/ used only as environment light (background unchanged) |
| `background_intensity` | number |  | 0.8.3: gain of a sky / image background (HDR skies stored as 8-bit images) |
| `fog` | object |  | {mode: studio|none|exp2|linear, color: auto|#rrggbb, density, near, far, height: {base, top, top_amount} | null}. height (0.8.8, WebGL): fog amount x1 at or below world y base (the horizon), linear to x top_amount (0..1, default 0.1) at y top. top: a world y, raised to base when lower, or "auto" (default) = the highest visible fogged geometry, re-measured every frame. Scales each surface point by its own height, not along the view ray: looking down from high up, low ground still gets the full fog. Fields merge, so {fog: {height: {...}}} keeps the rest |
| `hdri` | string |  | 0.8.6 asset-library HDRI: query ("sunset", "overcast field", "studio") or id (polyhaven:hdris/<id>) -> background + environment light |
| `hdri_background` | boolean |  | 0.8.6 false = HDRI only lights the scene; the background stays as set |

### `set_audio`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `tracks` | array |  | [{name, file (path under input/), start (stage frame, default 0)}]; replaces the list, [] clears |
| `append` | boolean |  | add to the list instead of replacing it |

### `set_render_profile`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `lighting` | string ∈ legacy / physical / standard |  | standard (0.8.7) = stock three.js: colour management on, sRGB output, physical lights, no studio fog — for scene modules / standard three.js scenes |
| `renderer` | string ∈ webgl / webgpu |  | 0.8.7: webgpu = three.js WebGPURenderer (TSL / node materials, compute); always lighting standard. Restarts the editor. 0.8.9: Gaussian splats draw on both (webgl: Spark, webgpu: Radix); on webgpu their soft edges / overlaps blend in linear light and look slightly brighter than on webgl (which matches how 3DGS captures were trained) |
| `three` | string ∈ r186 / r187 / r188 / r188dev |  | r187 = default; r186 = fallback; r188 (0.9.3) = opt-in: newer TSL such as lightMapNode / receivedShadowNode, but the same scene can look a little different from r187 (ambient and hemisphere lights add reflections, weaker ambient occlusion, another sky in ocean/scene.js), and old add-ons such as Water2, Refractor, SSRPass, GTAOPass are gone; r188dev = old name of r188 |
| `quality` | object |  |  |
| `source` | object |  | where the profile came from (importer) |
| `reset` | boolean |  |  |

### `configure_shots_out`（别名：set_shots_out）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `camera` | string |  |  |
| `shot` | string |  |  |
| `frame` | integer |  |  |
| `passes` | array |  | pass names or {pass:"object mask", layer, tolerance} |
| `groups` | array |  |  |
| `high_quality` | boolean |  |  |
| `target_model` | string |  |  |
| `shots_out_node_id` | string |  |  |
| `archive` | boolean |  | also write each camera group's outputs into its shot folder output/rtvp/<project>/<camera>/comfy/ (compare.html) |
| `quality` | string|object |  | beauty-pass settings: preset draft|high|cinema|film|pathtrace or a quality object (as rt_render_shot; 0.8.5 lut: kodak2383, portra400, teal_orange, ... see AGENT_REFERENCE; 0.8.7 file:<path under input/3d_assets> = a .cube / .3dl). Single-camera form: that camera; with `groups`: default for groups without their own groups[].quality |

### `add_graph_node`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `type` | string（必填） |  |  |
| `node_type` | string |  |  |
| `alias` | string |  |  |
| `title` | string |  |  |
| `pos` | array |  |  |
| `widgets` | object |  |  |
| `cc_config` | object |  |  |

### `connect_graph_nodes`（别名：connect_graph）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `from` | string（必填） |  |  |
| `to` | string（必填） |  |  |
| `from_output` | string |  |  |
| `to_input` | string |  |  |
| `create_input` | boolean |  |  |
| `input_type` | string |  |  |

### `focus_node`（别名：show_node）
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `node` | string |  |  |
| `node_id` | string |  |  |
| `title` | string |  |  |
| `type` | string |  |  |
| `zoom` | number |  | fixed zoom (1 = 100%); disables fit |
| `fit` | boolean | false | opt-in: scale the node to fill the visible canvas |

### `list_graph_nodes`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `types` | array |  |  |

### `queue_comfy_workflow`（别名：run_workflow, queue_prompt）
无参数。

<!-- END GENERATED -->
