# 立项：three.js r128 → r186.1 → r187.0 升级

- **状态**：U0–U4 已完成（2026-11-22）。**默认版本是 r187.0**，r186.1 保留一个版本作为回退开关；r128 已删除（见 §7 U4）。U5 见 `docs/U5_PLAN.md`：U5a 电影色彩已完成，U5b 路径追踪试验通过，U5c WebGPU 建议暂缓
- **2026-12-06 补充**：加入 **r188dev**（mrdoob/three.js 提交 f517b2b，`vendor_modules/three-r188dev/`，按文件从 raw.githubusercontent 下载并校验 sha256），仅作可选构建：`set_render_profile {"three": "r188dev"}` 或 `?three=r188dev`。原因是 r187 没有 `material.lightMapNode` / `receivedShadowNode`，依赖它们的 WebGPU 场景（Codevember 19 峡谷）在 r187 下没有反射光。npm 正式版发布 r188 后换成正式包，默认版本仍是 r187.0
- **2026-12-24 补充**：r188dev 已换成 npm 正式包 **r188.0**（`vendor_modules/three-r188.0/`，`three@0.188.0`），仍是可选构建：`set_render_profile {"three": "r188"}` 或 `?three=r188`；`r188dev` 这个名字保留为别名。默认版本仍是 r187.0，换默认之前要等 `postprocessing` 和 animaJS 支持 0.188，并比对旧项目的画面。
- **依据**：本仓库代码审计，以及官方 Migration Guide（已覆盖到 r188，wiki 最后编辑于 2026-11-19）
- **关联**：M2 成片画质。物理色彩流程、路径追踪和 WebGPU 都要以本次升级为前提

## 1. 为什么升级，目标是什么

现在用的 three.js 是 **r128（2021 年）**，只有旧的 UMD 全局构建（`web/vendor/three.min.js` 加上 `examples/js` 加载器）。它限制了三件事：

1. **画质上限**：没有现代色彩管理（sRGB 工作流、AgX/ACES 输出），没有物理灯光单位，也用不了 three-gpu-pathtracer、WebGPU 渲染器和 TSL 着色器。
2. **资产兼容性**：FBX、GLTF 加载器停留在 2021 年，之后的修复和功能（比如 r184 的 Z-up 自动转换）都没有。
3. **生态**：r161 已删除 UMD 构建，r148 删除了 `examples/js`。新的插件和示例全部是 ES 模块，旧架构没法直接用。

**本项目目标**：编辑器和出片切换到 **r186.1**。在"兼容模式"下：
- **数据通道**（color、mask、pose、depth、normal）和 probe 的结果与 r128 一致；
- **成片通道**（shader）视觉上接近 r128，并经过人工确认；
- ComfyUI 节点、独立工作室、无头出片、MCP 和 `rt_ctl` 的行为都不变。

**不在本项目范围内**，但会因为升级变得可做，列为后续 U5：物理色彩和灯光的"电影流程"、路径追踪出最终帧、WebGPU/TSL。

### 为什么选 r186.1

npm 上的最新版是 r187（2026-10-30）。r186.1（2026-09-24）是一个补丁版本，已经发布两个月。r187 改了 PMREM 的实现（材质外观会变）和渲染目标下 `setViewport` 的像素比行为；r188 又改了环境光和半球光的高光以及 LightProbe。先落地到 r186.1，r187/r188 留作独立的小步升级（见 U4）。

## 2. 现状审计（`web/js/*.js`，约 4.5 万行）

| 项目 | 数量 / 位置 | 结论 |
|---|---|---|
| 全局 `THREE` 用法（`window.THREE` / `this.THREE`） | 138 处 | 整个编辑器通过**唯一入口** `VendorLoader.loadAllDependencies()` 取得全局 THREE → 只需在这里加一层"模块转全局"的垫片，业务代码不用改 |
| `TransformControls` / `OrbitControls` | 只作为类传进来，**从未实例化**（gizmo 和相机控制器是自己写的） | r169 的 `getHelper()` 变更**不影响** |
| `*BufferGeometry` 旧别名、`Geometry`、`Face3`、`applyMatrix`、`THREE.Math` | 0 | 不受影响 |
| `outputEncoding` / `sRGBEncoding` | 3 处，已经写成新旧两种 API 都兼容的形式（`scene_manager.js:2656`、`model_loader.js:3444`） | 低风险 |
| 灯光创建 | `scene_manager.js:117-123`（棚灯：环境光 1.6、半球光 1.2、太阳光 2.5）、`:2444-2462`（场景灯）、`model_loader.js:3553`（缩略图） | **高影响**：灯光单位和衰减语义都变了（见 §3） |
| `decay` 设置 | `scene_manager.js:4405` | 场景文件里可能存有 decay，需要迁移 |
| 自定义着色器 | 深度通道：`MeshBasicMaterial` + `onBeforeCompile`，替换 `#include <project_vertex>` 和 `vec4 diffuseColor = …`（`scene_manager.js:1688`）；高斯泼溅：`ShaderMaterial`（`scene_manager.js:3183`，GLSL1 写法 `gl_FragColor` / `texture2D`） | 中风险：要确认被替换的这两行代码在新版内置着色器里还在；GLSL1 写法由 three 自动转换 |
| 材质参数 `skinning: true` | 深度和遮罩材质 | r129 起已废弃，只会产生警告，删掉即可 |
| `PCFSoftShadowMap` | 1 处 | r182 起已弃用，改用 `PCFShadowMap`（新版本身就是软阴影） |
| `PMREMGenerator` | 1 处（M2 天空光） | 低风险 |
| FBX/GLTF/OBJ 加载器 | 19 处 | **中高风险**：r184 起 FBX 会自动把 Z-up 转成 Y-up，可能和现有的手动旋转叠加；OBJ 默认要求 sRGB 工作流（r137） |
| `fflate` | FBXLoader 依赖 | 模块版的 FBXLoader 从 `libs/fflate.module.js` 导入，要一起放进 vendor |

**ComfyUI 的约束**：ComfyUI 会把插件 `web/` 下所有 `**/*.js` 自动导入它自己的页面（`ComfyUI/server.py:364`）。新版 three.js 只有 ES 模块，而且模块里有 `import 'three'` 这样的裸导入，在 ComfyUI 页面里解析不了，会报错。所以**新的 vendor 文件不能放在 `web/` 里**。ComfyUI 侧的扩展脚本本身不使用 THREE（已确认 `rt_3d_vp_studio.js` 里没有任何 THREE 引用）。

## 3. 破坏性变更的影响和对策

| 变更（版本） | 对本项目的影响 | 对策 |
|---|---|---|
| UMD 构建删除（r161），`examples/js` 删除（r148），裸导入需要 import map（r137） | 加载方式整体变化 | vendor 放到 `vendor_modules/three-r186.1/`（不在 `web/` 里），新增静态路由 `/rt_3d_vp/vendor/…`（两种宿主共用）；`index.html` 加 import map；`vendor_loader` 用 `import()` 加载，再把命名空间**复制**成可写对象挂到 `window.THREE`，并附上各个加载器 |
| `ColorManagement.enabled` 默认 true，`outputColorSpace` 默认 sRGB（r152） | 十六进制颜色会被当作 sRGB 转成线性，**color/mask 通道的颜色值会全部改变**，编辑器画面也会变 | 兼容模式：`ColorManagement.enabled = false`，`renderer.outputColorSpace = LinearSRGBColorSpace`。渲染到渲染目标时（texture 默认 NoColorSpace）不做转换，和 r128 一致 |
| 灯光：去掉了旧版着色器里"辐照度乘以 π"的处理（r155 默认，之后移除）；点光源和聚光灯的 decay 默认值从 1 改为 2（r147） | 所有灯光变暗约 π 倍；点光源和聚光灯的衰减曲线不同 | 兼容层在加载时换算：**强度 × π**。旧版 `distance = 0` 的灯没有衰减，换算成 `decay = 0` 可**完全等价**；`distance > 0` 的灯旧版用线性窗口，新版用平方反比窗口，**只能近似**，验收时单独审看。（已在 vendored 的 r128 源码中核实：旧版对直射光、环境光、半球光、光照贴图都做了 `irradiance *= PI`；旧版衰减公式为 `distance > 0 && decay > 0` 时取 `pow(saturate(1 - d/distance), decay)`，否则为 1。） |
| PBR 能量守恒调整，粗糙材质变亮（r181） | 成片通道明暗略有变化 | 不强求逐像素一致，按 §5 验收 |
| `PCFSoftShadowMap` 弃用（r182） | 阴影软硬略变 | 改用 `PCFShadowMap` |
| FBX Z-up 自动转换（r184） | 对 Z-up 的 FBX，可能在手动旋转之外再转一次 | 审计手动旋转逻辑，用 Z-up 和 Y-up 各一个样本做测试；必要时按文件头里的 up 轴取消重复旋转 |
| OBJ 要求 sRGB 工作流（r137） | 关闭色彩管理时，OBJ 贴图的颜色可能偏 | 逐一测试；必要时把贴图的 colorSpace 设为线性，和旧版保持一致 |
| WebGL1 不再支持（r163） | 无头 Chrome（ANGLE/EGL）和 SwiftShader 都支持 WebGL2 | 在 U0 里确认 |
| 内置着色器片段改名（r154：`encodings_fragment`、`output_fragment` 等） | 深度通道替换的两行代码如果变了，就会**悄悄失效** | 替换时加断言：没替换成功就报错，不能静默失败 |
| `Material.type` 改为静态（r170）、`Material.transparent` 修改后要设置 needsUpdate（r137） | 需要逐处核对 | U1 统一 grep 修正 |
| 渲染目标下 `setViewport` 不再乘像素比（r187） | r186.1 不受影响 | U4 升 r187 时处理 |

## 4. 关键设计

1. **两个版本并存，运行时切换**：URL 参数 `?three=r186`、环境变量 `RT_VP_THREE=r186`（无头出片会带上这个参数）、工作室设置，三者任选。r128 一直是默认版本，直到 U3 验收通过。**U3 起默认是 r186**，用 `?three=r128` / `RT_VP_THREE=r128` 回退，保留一个版本。
2. **兼容配置 `three_compat.js`**：只在新版本下生效。集中处理色彩管理、灯光换算、阴影类型、废弃的材质参数、着色器替换断言。将来做物理色彩流程（U5）时，改的也只是这一个文件里的配置。
3. **场景文件不变**：灯光强度仍然按 r128 的"旧单位"保存，由兼容层在运行时换算。这样两个版本可以读写同一个场景，ComfyUI 工作流也不需要迁移。等到 U5 引入物理单位时，再升级为 `rt-scene/2`，增加 `light_units` 字段。
4. **回归测试支持双版本**：`regress.py capture --three r186` 用同一批基线场景出片，再和 r128 基线比对。比对规则按通道分开（见 §5）。

## 5. 分阶段计划和验收标准

| 阶段 | 内容 | 验收 |
|---|---|---|
| **U0 基础设施** | 下载脚本固定 r186.1 的文件（核心 + 用到的 addons + fflate），附 sha256；`vendor_modules/` 和静态路由；import map；`vendor_loader` 双版本切换；`window.THREE` 垫片；无头出片支持版本参数 | r186 下页面启动无报错，能打开场景；默认的 r128 路径不变，回归 1,155 张图逐像素一致 |
| **U1 兼容层** | `three_compat.js`：色彩管理、灯光换算、阴影类型、材质参数、着色器替换断言；回归工具加 `--three` 参数 | （U1 中修订，原因见 §7）`regress.py upgrade-compare`：**depth 全图误差 ≤ 8 位精度的 1 个量化级；color、normal、mask 每帧差异像素 ≤ 3%；pose ≤ 0.1%；shader PSNR ≥ 30 dB；probe（相机矩阵 ≤ 1e-5、包围框 ≤ 0.5 像素）和 color_map 必须完全一致** |
| **U2 编辑器全面回归** | 视口、gizmo、曲线编辑、Shot Edit、FBX/GLTF/OBJ/PLY 导入（含 Z-up 样本）、高斯泼溅、角色动画、相机解算、M2 画质选项；新增基线场景 g4（点光源和聚光灯，含 distance 和 decay）和 g5（带贴图的 GLTF） | 写成可重复执行的检查清单：通过 Chrome 调试协议在无头编辑器里跑脚本化操作，再加一次人工过一遍 |
| **U3 切换默认版本** | 默认改为 r186，r128 留作回退开关；在隔离的 ComfyUI 实例里做端到端测试（方法同 M1a）；更新文档 | 两种宿主出片和基线一致（标准同 U1）；你确认成片视觉效果 |
| **U4 收尾** | 下一个版本删除 r128 和旧 vendor；评估升级到 r187/r188（处理 PMREM、setViewport、环境光高光的变化） | 回归通过 |
| **U5 后续项目（升级解锁）** | 成片的物理色彩流程（sRGB 工作流 + AgX/ACES、物理灯光单位，作为 M2 的"电影色彩"选项）；three-gpu-pathtracer 出最终帧；评估 WebGPU/TSL | 各自单独立项 |

规模估计：U0、U1 是主体，U2 以测试为主，U3、U4 较小。每个阶段结束都跑完整回归并单独提交，随时可以停在任意阶段，r128 始终可用。

## 6. 风险

| 风险 | 可能性 | 缓解 |
|---|---|---|
| 带 distance 的点光源和聚光灯无法完全等价换算 | 高（数学上不等价） | 换算公式写进文档；用 g4 场景量化差异；必要时提供"旧版衰减"的自定义着色器补丁（侵入性较大，最后手段） |
| 用户已保存的场景在新版下明暗变化 | 中 | 默认版本切换（U3）前必须经过你的视觉确认；保留回退开关 |
| FBX 自动 Z-up 转换和已有的旋转叠加 | 中 | U2 专门测试 |
| 深度通道着色器替换失效 | 低（加了断言） | 失败时直接报错，不会悄悄产出错误的深度 |
| 新版 vendor 被 ComfyUI 自动导入 | 已规避 | 放在 `web/` 外，通过自有路由提供 |
| 离线环境拿不到新版 vendor | 中 | 下载脚本固定版本并校验 sha256，文件放进插件目录；不依赖 CDN |

## 7. 进展记录

### U0 基础设施（已完成，2026-11-22）

- **vendor**：`vendor_modules/three-r186.1/` 共 12 个模块文件，从核心和 5 个插件（FBX、GLTF、OBJ 加载器，Orbit、Transform 控件）追踪出完整依赖闭包，约 2.6MB，另有 LICENSE 和 `MANIFEST.json`（每个文件的 sha256）。来源是 npm tarball，按 registry 的 sha512 校验。`download_vendor.py` 的 `ensure_three_modules()` 会核对清单，缺失或被改动的文件会从固定版本的 tarball 里校验后补回（已实测）。
- **路由**：`/rt_3d_vp/vendor/{path}`，在 `rt_vp/server_core.py` 中，ComfyUI 和独立工作室共用。
- **切换方式**：
  - 编辑器页面：`?three=r186`（工作室 `/studio?three=r186` 会把参数传给编辑器），或者 `localStorage.rt_vp_three = "r186"`（ComfyUI 节点里也能用）。
  - 无头出片：`RT_VP_THREE=r186`、`rtvp.py --three r186`、`regress.py capture --three r186`。
  - 渲染结果的 `three` 字段会记录实际使用的版本。
- **加载方式**：`vendor_loader.js` 只在选择了新版、并且当前是编辑器自己的页面时，才插入 import map 并导入新版模块，然后把模块命名空间复制成可写对象挂到 `window.THREE`。r128 路径一行没变。
- **冒烟测试工具**：`tests/regress/cdp_smoke.py`，通过 Chrome 调试协议收集页面和编辑器 iframe 里的所有异常、错误和警告，并执行一次实时操作和预览。
- **顺带修复**：独立工作室的 `/studio` 重定向会丢掉查询参数。

**验收结果**：
- r128 默认路径：两条采集路径都是 1,155/1,155 张图逐像素一致。
- r186.1：编辑器正常启动，194 个物体，实时操作和预览正常，**0 个异常**。只有 3 条预期内的警告：
  1. FBX Z-up 自动旋转——**风险得到证实**，内置角色就是 Z-up 文件；
  2. `skinning` 材质参数已废弃；
  3. `PCFSoftShadowMap` 已移除，自动改用 `PCFShadowMap`。

### U1 的起点：r186.1 未加兼容层时的差异

| 场景 | 逐像素一致 | 不一致的图（按通道） | probe / 编码 |
|---|---|---|---|
| g1 | 95/601 | shader 101、color 100、depth 100、normal 100、mask 98、pose 1 | color_map 有 149 项变化；深度 far 值 453.8 → 447.3 |
| g2 | 122/301 | color 50、depth 50、normal 50、pose 18 | color_map 有 64 项变化 |
| g3 | 46/253 | color 42、depth 42、normal 42、mask 5、pose 25 | color_map 有 165 项变化；**包围框最大差 140.8 像素**；深度 far 值 33.9 → 32.8 |

对照画面看到的原因（待 U1 证实）：
1. **normal 通道整体发白**：`scene_io.js` 的离屏渲染目标会继承 `renderer.outputColorSpace`（新版默认 sRGB），多做了一次编码。用兼容模式的线性输出应能解决。
2. **color 通道配色全变**：色彩管理把十六进制颜色先转成线性再参与分配和输出。关闭色彩管理应能解决。
3. **包围框和深度范围变化**：几何本身一致（姿势、形状相同），疑似新版 `Box3.setFromObject` 对骨骼蒙皮网格的计算方式变了（会按骨骼变换计算）。U1 要确认这一点，并决定 probe 以哪种结果为准。
4. **pose 通道**：少量帧有差异，需要和第 3 点、FBX Z-up 旋转一起排查。

### U1 兼容层（已完成，2026-11-22）

`web/js/three_compat.js` 只在选择新版时生效（`?three_compat=0` 可以关掉，用来对照），共 10 项，每一项都会检查是否生效，失败时记录并报错：

| 项目 | 原因（已在源码中核实） |
|---|---|
| `ColorManagement.enabled = false`，渲染器输出改为 `LinearSRGBColorSpace` | 否则十六进制颜色会被转换，离屏渲染目标会继承 sRGB 输出（normal 通道整体发白） |
| `Color.getHex` 改回 r128 的截断写法 | r186 改为四舍五入，color_map 里的颜色会差 1 |
| 点光源和聚光灯衰减换回 r128 公式（替换 `ShaderChunk.lights_pars_begin` 里的 `getDistanceAttenuation`） | 比立项时预估的更好：带 distance 的灯也能**完全等价**，不再只是近似 |
| 每次 `render()` 期间所有灯光强度 ×π，渲染完恢复 | r128 着色器里有 `irradiance *= PI`；在渲染期间换算，编辑器读写的始终是 r128 单位，场景文件不受影响 |
| PBR 直接光照去掉 `(1 − F)` 和多次散射补偿（`lights_physical_pars_fragment`） | r186 的漫反射因此整体暗约 4%（非金属材质的 F0 = 0.04）；去掉后亮度中位比值从 0.962 回到 1.000 |
| 点光源和聚光灯的 decay 默认值改回 1 | r147 起默认值为 2 |
| `Box3.expandByObject` 改回 r128 写法 | r151+ 对骨骼网格改用"对象级包围框"，而且只在第一次调用时计算、之后一直缓存（停在当时的姿势），probe 包围框最多差了 140 像素 |
| FBX 自动 Z-up 关闭（`FBXLoader.rtvpAutoZUp = false`） | 全新导入时，编辑器会直接采用加载器给出的根节点旋转；r186 会让 Z-up 角色站起来，r128 下是平躺的 |
| `PCFSoftShadowMap` 映射为 `PCFShadowMap`；材质的 `skinning` 参数直接忽略 | 已移除的旧 API，避免警告 |

**另外**：
- **FBXLoader 补丁**：`download_vendor.THREE_MODULE_PATCHES` 会生成 `FBXLoader.rtvp.js`，原始文件保持和 MANIFEST 一致，每处替换都必须恰好匹配一次。补丁内容：
  1. **恢复 FBX 正交相机**。r186 会把它变成一个空对象，导致 g3 场景里的 `cam1` 相机**直接消失**；这个问题是靠冒烟测试对比两个版本的相机列表发现的，逐像素回归测不出来。
  2. Z-up 自动旋转改为可开关。
- **深度通道**：着色器替换前先检查锚点，找不到就报错，不会再悄悄输出全白的深度。
- **回归工具**：新增基线场景 **g4_fbx_ortho_camera**（通过 FBX 正交相机渲染 200 帧）；新增 `regress.py upgrade-compare`；`cdp_smoke.py` 新增 `--eval`、相机列表、物体类型统计。

**验收结果**：
- r186 + 兼容层，4 个场景全部通过：
  - g1 shader PSNR 37.9–45 dB，超出 1 个量化级的像素占 1.4%；
  - g2、g3、g4 的 shader 基本一致（PSNR ≥ 82 dB）；
  - depth 最大差 0.9 个量化级；probe 和 color_map 完全一致。
- r128 默认路径：2,356/2,356 张图逐像素一致。
- 编辑器：0 个异常；r186 下剩下的唯一警告，r128 也有（"超过 4 个蒙皮权重"）。全新导入 3 个 FBX，根节点旋转和尺寸都和 r128 一致。

**为什么修订验收标准**：剩下的 color、normal、mask 差异，全部位于**完全重合或相切的面**上（深度冲突）。最大的一处在 g1：Hall_A_Roof（半径 4、长 26 的圆柱）和 Hall_A_Body（26×5×8 的立方体）两端的面完全重合，前后面相切。几何完全相同（深度通道一致），只是同一深度上画出了哪一个面，取决于两个版本细微的浮点差异，兼容层没法消除。修订后的标准用"深度全图一致 + color_map 一致 + probe 一致"来保证几何、配色和相机都没变，只放宽这类边缘翻转。

**U1 中发现的旧问题（r128 就有，和升级无关；已于 U1 之后修复，见 CHANGELOG）**：Shots out 下拉框和镜头数据里，FBX 相机的名字是 `test2.cam1`（点号），而编辑器内部的限定名是 `test2:cam1`（冒号，`model_loader.js:1054`）。按名字选择 FBX 相机时匹配不上，渲染器会**悄悄退回第一台相机**。真正的原因是：test2.fbx 被图层隐藏后，相机失去了父节点，限定名从 `test2.cam1` 变成了 `cam1`。修复后，g4 改回用 `test2.cam1` 这个名字选相机，结果和用 id 采集的基线逐像素一致（1,201/1,201）。

**留给 U3 或 U5 的改进**（兼容模式下故意保持 r128 行为）：FBX 自动 Z-up（更正确）、按当前姿势计算骨骼网格包围框（更准确，但需要每帧重算）、PBR 能量守恒（物理上更正确）。

### U2 编辑器全面回归（自动化部分已完成，2026-11-22）

**工具**：
- `tests/regress/u2_editor_check.py`：在独立工作室里，用 Chrome 调试协议对 r128 和 r186 各跑一遍同样的脚本，逐项对比：
  - Agent 操作：全部舞台操作类型
  - 素材导入：FBX（Z-up 和 Y-up、带正交相机）、glTF（带动画和贴图）、GLB、PLY、`.splat`、现场生成的 OBJ
  - 骨骼动画采样
  - 视口的 8 种显示模式
  - UI 组件：gizmo、大纲、属性面板、曲线编辑器、播放跳帧、多视口布局
  - 预览各通道、素材缩略图
  - 导出的场景文档
- `tests/regress/make_golden_from_ops.py`：用 Agent 操作在 r128 编辑器里搭建基线场景。

**新增基线场景**：
- **g5_lights**：带 distance 的点光源、distance 为 0 的点光源、聚光灯（角度、半影、阴影）、太阳光和环境光，配 PBR 几何体；
- **g6_textured_models**：带贴图和动画的 Fox.gltf、带贴图的 toy.glb。

**结果**：
- `u2_editor_check.py`：20 项全部通过。0 个异常，两个版本的控制台警告和报错（按类型比较）完全相同；**两个版本导出的场景文档完全一致**。8 种视口模式的 PSNR 为 38–51 dB，预览的数据通道完全一致，缩略图 41 dB 以上。
- `regress.py upgrade-compare`：6 个基线场景全部通过（g5 灯光场景 shader ≥ 35.1 dB，g6 贴图场景 ≥ 32.9 dB）。
- M2 成片画质（电影档 + 景深 + 天空光）：两个版本 PSNR ≥ 36.8 dB。

**U2 中发现并修复的问题**：

| 问题 | 版本 | 修复 |
|---|---|---|
| 缩略图在 r186 下偏亮：缩略图渲染器只要发现有 `SRGBColorSpace` 就切换成 sRGB 输出 | r186 才有 | 兼容模式下保持线性输出（`model_loader.js`） |
| glTF 材质扩展（toy.glb 用了 `KHR_materials_specular`）让 r186 改用 MeshPhysicalMaterial，外观和 r128 不同 | r186 才有 | 兼容层关闭 r128 不认识的、会改变外观的材质扩展（共 9 个）；只影响能否加载的扩展（AVIF、meshopt、GPU 实例化）保留 |
| 模型零件的 color 颜色在两个版本下不同：分配顺序和颜色哈希都依赖零件 id 里的遍历计数器，而 glTF 节点顺序从 r148 起变了 | 两个版本都有 | 按"顶层根物体 id + 名字路径"排序和分配颜色；层级模型的 color 颜色因此**又变了一次**（和今天的配色修复一起发布，从此在两个版本下一致）；基线已重新采集，color_map 仍然能 100% 解释画面颜色 |
| Agent 的 `add_object` 传数字 `size`（schema 写的就是数字）会让**整批操作**崩溃（"size is not iterable"）；MCP 校验器反而把能用的数组写法标为错误 | r128 就有 | 数字自动展开为统一尺寸；schema 改为 `number\|array`；两侧校验器都支持 `a\|b` 这种多选一类型 |
| `set_viewport` 的 `display_mode` 不起作用：每个分屏的通道模式默认是 `shaded`，总会覆盖全局模式 | r128 就有 | 只传 `display_mode` 时，同时设置所有分屏 |
| 编辑器的 `setViewportDisplayMode` 漏了 `mask`，会悄悄退回 shaded | r128 就有 | 补上 |

**跨版本读写场景文件的结论**：两个版本导出的场景文档完全相同。零件级的编辑（`childTransforms`、`childColors`）同时按 id 和名字保存，读取时先查 id 再查名字。由于 id 里带遍历计数器，换版本后 id 可能对不上，但会退回按名字查找，结果仍然正确。**唯一的风险**是同一个模型里有重名节点时，按名字查找可能对错零件；目前 6 个基线场景和测试素材里都没有遇到。

**已知问题，尚未修复（不影响升级）**：一批 Agent 操作中只要有一个出错，整批都会作废，返回的错误不说明是第几个操作，Agent 很难定位。

### U3 切换默认版本（已完成，2026-11-22）

**改动**：
- `vendor_loader.js` 的默认版本改为 r186；只有明确指定 `r128`（也认 `128`、`0.128.0`）才加载旧版。认不出的值一律按默认 r186 处理。
- 无头出片、测试服务器和冒烟测试只在明确指定版本时才在页面地址里加 `?three=`，不指定就跟随默认。
- 回归基线用 r186 重新采集，作为新的 `tests/regress/captures/baseline`；原来的 r128 基线改名为 `baseline_r128`，保留在 git 里作对照，到 U4 删除 r128 时一起删除。

**验收结果**：
| 检查 | 结果 |
|---|---|
| 新基线：测试服务器和独立工作室两条路径（严格比较） | 6/6 逐像素一致 |
| r128 旧基线 vs r186 新基线（U1 修订的跨版本标准） | 6/6 通过 |
| r128 回退开关：`--three r128` 重新采集 vs `baseline_r128`（严格比较） | 6/6 逐像素一致 |
| 隔离的 ComfyUI 实例（只加载本插件，无头渲染后端）跑 🎬Shots out，g1 和 g3 的 6 个通道 vs 新基线 | 全部逐帧一致（g1 511 张，g3 216 张） |
| ComfyUI 前端加载工作流后，节点里的编辑器 | r186，兼容层 11 项全部生效，0 个问题；加载工作流后 0 个异常、0 条报错 |
| 插件注册的节点和路由（与 U0 时的快照对比） | 14 个节点，34 条装饰器路由、48 条路由表项，无增减 |

**已有的问题，不是 U3 引入的**：ComfyUI 会自动导入插件 `web/` 下的所有脚本，包括 `web/vendor/` 里 r128 的 5 个示例脚本（FBX、GLTF、OBJ 加载器和 Orbit、Transform 控件）。它们在模块顶层直接引用全局 `THREE`，所以 ComfyUI 主页面启动时会报 5 次 `[vite:preloadError] THREE is not defined`。这不影响节点里的编辑器（编辑器在自己的 iframe 中加载 three.js）。初始快照里就有这个问题，U4 删除 r128 文件后会消失。

**怎么回退到 r128**（U3 时的说明；U4 起 r128 已删除，回退版本改为 r186，见 U4）：
- 独立工作室页面：`http://127.0.0.1:8199/studio?three=r128`（或在页面里执行 `localStorage.rt_vp_three = "r128"`）。
- `rtvp.py --three r128 render|serve ...`：让这个进程的**无头出片**用 r128（不影响工作室页面本身）。
- ComfyUI 节点：在浏览器控制台执行 `localStorage.rt_vp_three = "r128"` 后刷新；执行 `localStorage.removeItem("rt_vp_three")` 恢复默认。
- 无头出片：环境变量 `RT_VP_THREE=r128`，或在渲染请求里写 `"three": "r128"`。
- 回归测试：`regress.py capture --three r128`，比对基准用 `baseline_r128`。

### U4 收尾：删除 r128，升级到 r187.0（已完成，2026-11-22）

**为什么是 r187.0**：它是 npm 上的最新版（2026-10-30 发布，`latest` 标签）；r188 还没有发布。

**r187 的改动对本项目的影响**（逐项核对过）：
| r187 改动 | 影响 | 处理 |
|---|---|---|
| 物理材质的直接光照代码改写：新增可选的 EON 粗糙漫反射（`USE_DIFFUSE_ROUGHNESS`），漫反射一行从 `BRDF_Lambert(...) * (1.0 - F)` 改成 `diffuseBRDF * (1.0 - F)` | 兼容层的"去掉 (1−F)"补丁找不到原文，**自检立刻报出**（`problems` 里有一条），没有悄悄失效 | 补丁改为同时识别两种写法，且必须恰好匹配一次；r186 和 r187 都是 11 项全部生效 |
| 渲染目标绑定时，`setViewport` / `setScissor` 不再乘像素比 | 无：我们所有 `setViewport` 都在绑定渲染目标**之前**调用，而绑定时视口会被重置为渲染目标自己的 | 不需要改 |
| PMREM 实现变化 | 只影响 M2 的程序天空环境光 | 实测见下表 |

**删除 r128**：
- 删除 `web/vendor/`（r128 的 `three.min.js`、fflate 和 5 个 `examples/js` 脚本，共 924KB），以及 `vendor_loader.js` 里的 CDN 竞速下载、跨 iframe 脚本缓存和 r128 加载分支。
- 删除 `POST /rt_3d_vp/cache_vendor` 路由：它只用来把 CDN 下载的 r128 脚本存进 `web/vendor/`（`OPTIMIZATION_REPORT_0.6.9.md` 也把它列为供应链风险点）。
- 插件启动时不再从 CDN 补下载 r128，改为静默校验 `vendor_modules/` 下各版本的 sha256，缺失或被改动的文件从固定版本的 npm tarball 校验后补回，并重新生成补丁文件。已实测：删掉 r187 的 FBXLoader 原文件和补丁文件后启动，两者都恢复，且和原来逐字节相同。
- 删除 `tests/regress/captures/baseline_r128`。
- 仍然请求 `?three=r128`（比如旧书签、`localStorage` 里存的值）时，会打印一条警告并加载默认版本，不会报错。
- 兼容层的名字仍叫 `r128-compat`：它代表的是"r128 时代的成片外观"（场景文件里的灯光单位、颜色、包围框都按这个约定保存），和 r128 这个文件已经无关。要换成物理色彩流程，属于 U5。

**版本策略**：默认 **r187.0**；**r186.1 保留一个版本作为回退**（`?three=r186`、`localStorage.rt_vp_three = "r186"`、`RT_VP_THREE=r186`、`rtvp.py --three r186`），下一次升级时删除。`captures/baseline` 是 r187 基线，`captures/baseline_r186` 用来严格检查回退开关。

**验收结果**：
| 检查 | 结果 |
|---|---|
| r187 vs r186 基线（严格比较） | 全部通过：g2、g3、g4、g6 逐像素一致；只有 shader 通道有极小差异（g1 3/100 帧，g5 48/48 帧，最差 70.6 dB，肉眼不可见）；所有数据通道和 color_map 完全一致 |
| r187 新基线：测试服务器和独立工作室两条路径（严格比较） | 6/6 逐像素一致 |
| r186 回退开关：`--three r186` 重新采集 vs `baseline_r186`（严格比较） | 6/6 逐像素一致 |
| `u2_editor_check.py`（r186 vs r187） | 20/20 通过；两版本的 Agent 操作结果、预览、动画骨骼、导出的场景文档完全相同，视口各模式 ≥ 82.7 dB |
| M2 电影档 + 景深 + 天空光（g5，48 帧） | r186 vs r187 最低 53.6 dB（PMREM 改动的影响很小） |
| 隔离的 ComfyUI 跑 🎬Shots out，g1 和 g3 的 6 个通道 vs 新基线 | 727 张全部逐帧一致 |
| ComfyUI 前端加载工作流后，节点里的编辑器 | r187，兼容层 11 项全部生效，0 个异常、0 条报错 |
| ComfyUI 主页面的 `[vite:preloadError] THREE is not defined` | 5 条 → **0 条**（`web/vendor/` 删除后消失） |
| 插件注册的节点和路由 | 14 个节点不变；路由只少了 `cache_vendor` 一条（33 条装饰器路由、47 条路由表项） |

## 8. U2 人工检查清单

（U3 前已完成。r128 已在 U4 删除；以后升级时可以用同一份清单对比默认版本和回退版本。）

自动化测试覆盖不到手感和交互，需要你在两个版本下各过一遍，对比有没有差别：
- **独立工作室**：打开 `http://127.0.0.1:8199/studio`（默认 r187）；对照组 `http://127.0.0.1:8199/studio?three=r186`。
- **ComfyUI 节点**：默认就是 r187；对照组在浏览器控制台执行 `localStorage.rt_vp_three = "r186"` 后刷新，执行 `localStorage.removeItem("rt_vp_three")` 恢复默认。

| # | 检查项 | 看什么 |
|---|---|---|
| 1 | 视口导航：旋转、平移、缩放（Houdini 式操作） | 手感、速度是否一样 |
| 2 | 点击选中物体，gizmo 移动 / 旋转 / 缩放，再撤销 | 选中是否准确，gizmo 是否正常显示和响应 |
| 3 | 曲线编辑器：拖动关键帧和切线手柄 | 曲线和数值是否同步 |
| 4 | 时间轴拖动、播放；含角色动画的场景（如 RT_studio） | 动画是否一致，**帧率是否下降** |
| 5 | 四分屏，各分屏切换不同通道（光影、色卡、深度、法线、遮罩……） | 画面是否正确 |
| 6 | 资源面板导入 FBX / GLB / PLY，看缩略图 | 缩略图亮度、模型朝向、大小 |
| 7 | 属性面板：调灯光强度、距离、颜色；调相机焦距、对焦距离 | 显示的数值单位与 r128 相同，画面变化一致 |
| 8 | 打开一个**你自己的**复杂工作流场景 | 整体观感是否和 r128 一致（这是 U3 切换默认版本前最关键的一项） |
| 9 | RT 监视器（含批注） | 是否正常 |
| 10 | 在 r186 下保存场景，再用 r128 打开（以及反过来） | 两边打开后是否一样 |
