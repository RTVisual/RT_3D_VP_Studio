# 回归基线（M0 建立，M1 修订）

每次改动 RT VP，都重新渲染基线场景，再和存档逐帧比对，确认没有改坏。

## 基线代表什么

基线就是 **ComfyUI 里 🎬Shots out 节点的真实输出**。场景先经过 🏛️3D Stage 节点的 `build_stage` 处理（按图层开关过滤物体、合并运镜参数；基线场景不带工作室照明），再交给渲染页，和 ComfyUI 里的流程完全一样。`golden/<名称>/` 下有三个文件：

- `scene.json`：编辑器里的原始场景
- `stage.json`：实际渲染用的场景，即 `build_stage` 的输出
- `request.json`：渲染请求

> M0 最初直接用原始场景采集，结果带着棚灯，也没过滤隐藏图层，和 ComfyUI 出片不一致。M1 的对照实验发现了这个问题，已改正，并重新采集了基线。

## 两条采集路径

| `--via` | 说明 |
|---|---|
| `harness`（默认） | `harness.py`：独立的测试服务器，只实现 3 个接口，作为不依赖产品代码的参照 |
| `standalone` | 正式产品路径：`rt_vp/standalone.py` + 共享的 `rt_vp/server_core.py` |

两条路径打开的都是插件自己的 `web/index.html?rt_headless=…`，Chrome 启动参数和 `rt_vp/headless.py` 完全相同，而且**都不需要启动 ComfyUI**。

## 基线场景

| 名称 | 来源 | 覆盖内容 | 帧数 |
|---|---|---|---|
| `g1_primitives_lights` | `rt_test_view.json` 节点 1，镜头 Cam_Concept | 150+ 个基础几何体、4 盏灯、内置角色、2 条曲线、3 个图层、环绕运镜 | 100 |
| `g2_gaussian_splats` | `test (6).json` 节点 5，镜头 Camera1 | 高斯泼溅（2 个素材文件在磁盘上已丢失）、内置角色；图层过滤后剩 4 个物体 | 50 |
| `g3_fbx_characters` | `RT_studio.json` 节点 135，镜头 Camera1 | 外部带动画的 FBX 角色、手持抖动、7 个镜头（含 mix 镜头） | 42 |

每个场景渲染 6 个通道：shader、color、depth、normal、mask、pose，外加 probe 和 encodings。统一 640 宽。每张图都记录像素哈希和缩略图，每 10 帧存一张完整 PNG。

## 用法（在 ComfyUI 根目录，使用 ComfyUI 的 venv）

```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/regress.py capture --label after_change --via standalone
```
```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/regress.py compare baseline after_change
```

- 存档的基线是在默认显卡（核显）上渲染的。混合显卡的电脑现在默认用独显，直接比会有细微差别而报“回归”：采集时要在前面加 `RT_VP_CHROME_GL=gpu`。
- 全部通过时退出码为 0，有回归时为 1，报告写入 `captures/compare_<A>__<B>.json`。git 里只保存 `captures/baseline/`。
- 判定标准（color_map 有任何变化都算失败）：
  - color、mask、pose 要求像素完全一致；shader、depth、normal 允许缩略图平均差 ≤ 0.5，且存档帧 PSNR ≥ 45dB。
  - probe：相机矩阵差 ≤ 1e-5，包围框和关键点 ≤ 0.5 像素，深度相对差 ≤ 1e-4。
- 新增基线场景：`regress.py extract --workflow <工作流.json> --node <节点id> --name <名称> --shot <相机名>`。

## 基线重新采集（2026-12-08，0.8.9）

0.8.7 / 0.8.8 的改动（模型零件 id 改用物体 id、模型保留自身材质、高度雾等）改变了画面，但当时没有重新采集基线，所以 0.8.8 的代码对旧基线也是 6 个场景全部不通过。现在 6 个场景统一用 `--via standalone` 重新采集。新基线与另一次独立采集逐像素一致（6/6）。

g2 引用的两个 Camera Solver 点云文件在磁盘上已经不存在，所以基线画面里没有泼溅。泼溅的渲染（Spark / Radix 两个后端）改由 `splat_check.py` 检查。

## 已验证的一致性（2026-11-22）

| 对比 | 结果 |
|---|---|
| 同一路径连续渲染三次（配色修复后） | 1,155/1,155 张图逐像素一致，包括 color 通道和 color_map |
| 独立路径 vs 基线 | 1,155/1,155 张图逐像素一致，probe 一致 |
| ComfyUI Shots out 输出 vs 基线 | g1、g3 的 684 张图一致。这条路径经过 Python 解码和 SaveImage；深度在 8 位精度内一致 |
| M1 新代码 vs v0.7.6 旧代码，都走 ComfyUI Shots out | 684/684 逐像素一致：M1 没有改变 ComfyUI 的行为 |
| ComfyUI 路由注册（新代码 vs 旧代码） | 14 个节点、32 条路由、45 个 router 条目完全相同 |

最后两项是在两个隔离的临时 ComfyUI 实例上做的（端口 8191 和 8192，`--cpu --whitelist-custom-nodes RT_3D_VP_Studio`，用户目录、数据库、输出目录都是临时的），没有碰正在使用的 ComfyUI。

## 已修复：color 通道配色不稳定（2026-11-22）

**以前的现象**：同一场景重复渲染时，color 通道颜色可能变化（g2）；上报的 `color_map` 和画面上的实际颜色对不上。修复前，g2 画面上只有 36% 的颜色、g3 只有 78% 能在 color_map 里找到。

**原因**：
1. 颜色按"先到先得、避开已用颜色"分配，遍历顺序是物体加入场景的顺序。高斯泼溅和 FBX 是异步加载的，所以分配顺序取决于谁先加载完。
2. 泼溅的颜色在缓存清空之前就已分配，而 color_map 又是单独重新分配的，两者用的不是同一份结果。
3. 新建骨骼角色的基础色相用了 `Math.random()`。

**修复**：
- 新增 `SceneManager.preallocateColorPass()`，按 `_colorPassOrderedEntries()` 的固定顺序一次性分配全部颜色：先按顶层物体 id 排序，同一层级里根物体在前，子物体按创建顺序排列。渲染、泼溅和 color_map 都从这份结果里读取。
- 角色色相改为由物体 id 的哈希决定。

修复后三个场景的 color_map 都能 100% 解释画面颜色。**g1 的 color 通道颜色因此和旧版本不同**（分配顺序变了），基线已重新采集。修复前的采集记录要比对时，可以加 `--allow-color-drift`。

## 已修复：无头渲染白等 90 秒（2026-11-22）

**以前的现象**：只要场景里有高斯泼溅，或者有任何模型加载失败，无头渲染都会先空等 90 秒（`headless_runner.js` 中等待素材的超时）才开始出片。g2 以前一次渲染约 96 秒。

**原因**：3D Stage 加载场景时会把每个模型登记到"待加载列表"（`_pendingModelLoads`），但只有 FBX、GLTF、OBJ **加载成功**时才会移除对应条目。**泼溅加载成功**和**任何模型加载失败**都会漏掉这一步，无头渲染只好一直等到超时。实测：g2 里只保留文件存在的 2 个泼溅，仍然要等 92 秒。

**修复**：新增 `_settleModelLoad()`，加载成功或失败都会调用，统一移除条目。失败的素材另记在 `_failedModelLoads` 里，避免反复重试（和以前一致），重新加载场景时会清空。无头渲染的结果现在会附带 `missing_assets`（加载失败的素材）和 `asset_wait_ms`（等待素材的耗时），`rtvp.py render` 会打印警告，并写入 `render.json`。

**结果**：g2 从约 96 秒降到 6.7 秒；所有基线逐像素不变。

## M2 成片画质（2026-11-22）

画质选项默认关闭，基线验证的就是关闭时的行为：1,155 张图逐像素不变。开启时另外做了验证：
- 电影档 + 景深渲染两次，逐帧完全一致，所以画质渲染同样可以复现。
- 运动模糊是连续的渐变，说明物体和相机确实按小数帧求值了。
- 对焦 2 米、f/1.0 时远景明显虚化；广角镜头对焦 12 米时几乎不虚，符合物理规律。

## three.js 升级工具（U0）

- **U4 起默认版本是 r187.0**：`captures/baseline` 是 r187 基线；`captures/baseline_r186` 是 r186.1 基线，用来检查回退开关（`capture --three r186` 后和它严格比较），删除 r186 时一起删除。r128 和它的基线已在 U4 删除。

- `regress.py capture --three r186|r187`：指定版本采集（不指定 = 默认 r187），两条路径都支持。
- `regress.py upgrade-compare <旧版本基线> <新版本采集>`：跨版本验收（U1 修订的标准，见 `docs/THREEJS_UPGRADE.md` §5）。
- 基线场景 **g4_fbx_ortho_camera**：按限定名 `test2.cam1` 选择 FBX 里的正交相机，渲染 200 帧。它的父模型被图层隐藏——以前会悄悄退回 Camera1；r186 原版 FBXLoader 还会直接丢掉这台相机。
- `cdp_smoke.py --scene g1_primitives_lights [--three r186] [--eval '<JS>']`：在无头 Chrome 里打开独立工作室，收集所有异常、错误和警告，并执行一次实时操作和预览。编辑器没起来，或者出现异常时，退出码为 1。

## three.js 升级 U2 工具

- `u2_editor_check.py [--builds r186,r187]`：编辑器全面回归，参照版本和候选版本对比 20 项（Agent 操作、导入、动画、视口 8 种模式、UI、预览、缩略图、导出的场景文档）。结果写入 `captures/u2/`。
- `make_golden_from_ops.py <名称>`：用 Agent 操作在编辑器里搭建基线场景（g5_lights、g6_textured_models 当时是在 r128 下搭建的）。
- 基线场景 **g5_lights**：各类灯光（带 distance 和 decay、聚光灯阴影）。**g6_textured_models**：带贴图和动画的 glTF 和 GLB。

## 已知问题

暂无。

## U5b 路径追踪

- `pathtrace_check.py`：用 g5 的 4 帧片段检查 6 项：
  - 两个进程逐字节一致；
  - 数据通道和同一块 GPU 上的 draft 相同；
  - 收敛性（16、64、256 采样对 1024 采样）；
  - 无偏；
  - r186 报错；
  - 运行在独显上。
- `quality_settings_check.py [--comfy http://127.0.0.1:8191]`：成片设置（四项 + 预设）和 Shots out 每个镜头组的画质，8 项：
  - JS 预设和 Python 的 `QUALITY_PRESETS` 一致、设置往返、没有隐藏附加项（需要 `node`）；
  - 成片不随所选数据通道变化（film、neutral EV0：只出 shader 和 shader + depth 逐像素相同）；
  - 带 `--comfy` 时：在真实 ComfyUI 里一个 Shots out 放两个镜头组（film / 路径追踪），两组分别和 `rtvp.py render` 逐像素相同。测试用的 ComfyUI 可以这样起：`main.py --port 8191 --cpu --disable-all-custom-nodes --whitelist-custom-nodes RT_3D_VP_Studio`。
- `view_lut_check.py`（0.8.7）：13 项。postprocessing 6.39.6 进 import map；`input/3d_assets` 下的 .cube / .3dl 被列出（`kind: lut`）、进编辑器 LUT 菜单，
  反相 .cube 让 camera 视图反相，坏文件报错且不套用；成片预览跟随出片（AgX、后期链、AgX + 文件 LUT）时 camera 视图和同机位离线出片 PSNR ≥ 38 dB（实测 42–43），
  其他视图和场景贴图不变；离线 `file:` LUT 反相 == 255 − 原图、.3dl 与 .cube 同图、深度不变、缺文件时渲染失败。`RTVP_VIEW_SKIP_OFFLINE=1` 只跑页面部分，`RTVP_VIEW_DUMP=<目录>` 存对比图。
- `webgpu_view_check.py`（0.8.7）：7 项（0.9.1 加 WebGPU 下 `build_model` 的四视图预览：有图、不空、没上下颠倒）。WebGPU 页面的成片预览（`webgpu_look.js` GpuViewportFx）：跟随出片时 camera 视图（窗格大小的离屏画面）
  和同机位离线出片 PSNR ≥ 35 dB（项目色彩 + 泛光；再加 AO + 胶片 LUT），不跟随时手动黑白 LUT + AO 生效，关掉恢复，无页面异常。
  可传一个工程文件（例如峡谷 `user/rtvp_projects/canyon_erosion.rtvp.json`，用真实数据目录）；`RTVP_VIEW_DUMP=<目录>` 存对比图，
  `RTVP_VIEW_SHOT=<png>` 存整张画布（headless 截图看不到 WebGPU 画布，所以在渲染后同步 toDataURL）。
- `server_guard_check.py`（0.8.7，不开浏览器）：9 项。`serve_3d` 只发数据目录里的文件（绝对路径、`../` 出去都是 404）；
  别的 Origin（text/plain、multipart 这类不需预检的请求）和外来 Host（DNS 重绑定）是 403，同源和不带 Origin 的客户端照常。
- `lut_file_check.mjs`（0.8.7，Node 22+，不开浏览器）：LUT 键的路径检查、.cube（含 DOMAIN）/ .3dl 解析、错误信息。
- `gpu_fallback_check.py`：选显卡和回退：屏蔽显卡驱动后 WebGL / WebGPU 项目仍能出片、后台编辑器能编辑，不再空等 2 分钟；独显上 SMAA + 后期没有黑帧（屏蔽驱动只在 Linux 上有效）。
- `frames_check.py`（0.8.7，不开服务器）：单帧帧号解析（`render_request.resolve_frames`）：逗号 / 中文逗号、first / mid / last（首 / 中 / 尾）、越界、小数和看不懂的帧号报错；范围跳过停用镜头、截到工程总帧数；限定名相机可用短名。
- `module_reload_check.py`（0.8.8，开无头 Chrome）：1 项。写一个两文件的临时模块（scene.js 导入 ./src/part.js，跑完删掉），重载后子文件必须是新导入的模块对象。
- `height_fog_check.py`（0.8.8，开无头 Chrome）：7 项。兼容层给雾着色器打了高度补丁；`set_environment` 的 `fog.height` 保存并补默认值（top "auto"、top_amount 0.1）；白色 FogExp2 下 50 米外的黑平面，y=0 雾量不变、y=100 只剩十分之一；`height: null` 后两处都是原来的雾；经 `window.THREE`（和 `app.THREE` 不是同一个对象，无头出片页就是这样）设置结果一样；top "auto" 取舞台上受雾影响的可见网格的最高点（隐藏的、不受雾影响的不算）；top 低于 base 时按 base 算。
- `save_flush_check.py`（0.8.8，开无头工作室）：3 项。改完立刻 `POST /standalone/project/save`（不带 scene）：文件里是改后的场景、返回 `flushed: true`、几秒后改动还在（没被旧文件重新载入冲掉）。
- `model_materials_check.py`（0.8.8，开无头 Chrome）：4 项。两个都叫 model.glb 的深色单三角 GLB（暗红 / 暗蓝，不带法线，放在 `input/3d_assets/_rtvp_matcheck/`，跑完删掉）：素材库 / threejs 以外的模型保持颜色、粗糙度、金属度和单面；补上法线并投影；同一个 id 删掉后换另一个 model.glb，显示新文件的材质；两个同时放各是各的材质。
- `model_ids_check.py`（0.8.8，开无头 Chrome）：3 项。同一个文件放三次、另一个同名文件（都叫 model.glb）放一次：零件 id 互不相同；同一批 place_asset 重发、删一个再换文件放回 + 改材质后，每个物体都还有网格（用素材库的 rock_07 / rock_09，没有就下载一次）。
- `env_custom_check.py`（0.8.8，开无头 Chrome）：4 项。three.js 导入：等距柱状 PNG 当背景 + 环境光（强度对应）、浮点环境贴图写成 .hdr（行序正确）、立方体贴图只报警告；编辑器：自定义环境切预设后还在，op 和下拉框都能切回，存为 `environment_custom` 并随场景载入。
- `assets088_check.py`（0.8.8，不开浏览器）：6 项。GitHub 目录按 kind 搜得到、`restricted` 不被自动选中；`/rt_3d_vp/scenes/` 发插件自带模块、input 里的副本优先、路径出不去；sand3d `build_sand3d`（没装就跳过）出米制 GLB、坏程序返回 Python 报错；联网下载 .gltf 打包成 GLB 并记许可（`RTVP_OFFLINE=1` 跳过）。
- `modules092_check.py`（0.9.2，不开浏览器、不联网）：10 项。目录里 animajs / eteru 两个来源下载到 `3d_assets/scenes/` 下、条目是 `kind:"module"` 且搜得到；从固定 sha256 的发布包取文件，sha256 不对就拒绝；bob 后端（用替身程序，Windows 跳过）：出 GLB 和检查报告、脚本报错原样返回、没装时给安装办法、存库后 `backend` 是 bob、同名的 kit 模型不传 `replace` 被拒、0.9.2 之前存的 GLB 模型仍算 sand3d。
- `modeling_check.py`（未发布，不开浏览器、不联网，约 5 秒）：27 项。任何工具的模型文件从 `file` 进来（毫米、Z 朝上、朝向、高度）、数字检查能找出故意做坏的模型而不冤枉好的、`spec` 在 bob / sand3d / Blender 里一致、`use()` 和保存代码、`edits` 只改一处、ComfyUI 流程（用假服务器：改输入、取回结果、传图和花钱先问）。没装的工具跳过并写明。
- `human_check.py`（未发布，不开浏览器、不联网，约 50 秒）：18 项。人物规格的读法和缓存、规格传给各个后端、`rtvp_config.json` 里的 Blender 路径不会被安装步骤冲掉、“还在做，请原样再发一次”的等待方式；机器上有 GNM 数据和 Blender（或 sand3d 环境）时再真做一遍：身高腰围对得上、手心在拇指一侧、64 根骨骼、表情、一段动画、贴图。
- `flipbook_check.py`（0.9.2，要 Node；开无头 Chrome）：13 项，不需要装 TsubuNova（用一个替身安装目录，真跑 Node）。目录里 tsubunova 来源固定到发布的部件包、项目搜得到；序列帧选项先检查；渲染结果落在 `3d_assets/scenes/flipbook/<名字>_<哈希>/`、同样的项目和选项不重渲、失败不留半成品、没装时报错里有下载地址、input 之外的项目被拒绝；工作室里 `add_flipbook` 按相机方向渲染、卡片用效果的尺寸和高度、格子跟舞台时间走且上下没颠倒（读回像素）、一次性效果播完隐藏、普通行列 PNG 能播。运行时在 `<input>/3d_assets/scenes/flipbook/` 下写临时文件，结束后删除。
- `new_project_check.py`（0.9.2，开无头 Chrome）：14 项。项目存储：新建的空项目不算未保存，编辑后才算。工作室页面：有未保存的修改时点“新建”出现提示，取消后项目和编辑器不变；保存后点“新建”不提示；新建出来的编辑器页面地址里没有上一个项目的渲染配置（从 `lighting=standard` 的项目开始），有工作室雾、只有默认网格、不算未保存；“不保存”和“保存”两个按钮各走一遍。
- `blend_check.py`（0.9.2，要 sand3d 环境的 bpy，没装就跳过；开无头 Chrome）：17 项，约 45 秒。自己做一个小 .blend 再导入：项目和文件齐全，没改过就不重新转换；实时和路径追踪的画面和 Cycles 对照，包括一个室内镜头（光不穿墙、随灯变化，镜头里看不见的屋顶照样挡住太阳）；两边都改过之后再导入，工作室里的改动保留、其余跟 .blend 走；另存项目用到的文件不删、没人用的删掉；同名的别的项目不碰；坏的 .blend 报错并返回 1，项目不变。
- `merge_quality_check.mjs`（0.8.7，Node 22+，不开浏览器）：项目画质垫在请求画质下（`render_quality.mergeQuality`）：auto 曝光保留项目数值 EV、post: false、quality: false、不改输入。
- `nodeframe_clock_check.mjs`（0.9.1，Node 22+，不开浏览器）：WebGPU 离线出片不再重复上一帧：每个舞台帧（`THREE.__rtFrames`）都推进 three 的 `NodeFrame.frameId`，FRAME 类节点（渲染管线的场景 PassNode）每帧重新渲染；three 自己的 `update()` 照常计数。
- `three_build_exports_check.mjs [vendor_modules/<构建>]`（0.9.1）：three.js 开发版的扩展（`examples/jsm`）引用的名字，在 `build/` 里都要存在。three.js 开发分支不是每个提交都重新打包，固定到没重新打包的提交时这里会报出来。
- `cdp_smoke.py --eval-timeout <秒>`：`--eval` 里放耗时较长的页面内检查（例如路径追踪后的场景恢复）时使用。
