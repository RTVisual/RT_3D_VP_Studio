# RT 3D VP Studio 0.7.0 重构报告

范围：架构分析中的 10 条建议全部实施，“节点收敛”按要求未做。
测试环境：独立 ComfyUI 0.37.0 测试实例（端口 8199，单独目录，没有动你已安装的插件）+ 系统 Chrome（无头，GPU 为 Intel EGL）+ RTX 4090（VGGT）。

## 一、逐条完成情况

| # | 建议 | 0.7.0 的实现 | 验证结果 |
|---|---|---|---|
| 1 | 只保留一套场景求值 | 舞台渲染时随图像返回 render probe（每帧 `c2w` 矩阵、对象 2D 数据、OpenPose 关键点），`camera_data` 直接用它，Python 求值只作兜底；场景导出带 `rt-scene/1` 版本号；新增 `SCENE_SCHEMA.md` | `camera_source: stage_probe`；保存→重载后两台相机 96 帧逐帧误差 **0** |
| 2 | 渲染不依赖浏览器页面 | 后端自动启动无头 Chrome（`rt_vp/headless.py`，GPU 失败时退回 SwiftShader）；结果改为 multipart 二进制传输；后端从 prompt 判断哪些输出口已连接；多个页面同时连接时取第一个成功结果 | 纯 API 排队、没有任何页面连接：96 帧 × 5 通道 **23 秒**完成，结果与浏览器渲染一致 |
| 3 | 深度 / 法线通道精度 | depth 改为逆深度（白色为近）；每段输出视频固定一个量程，由实际可见像素测得；16 位无损传输；数据通道一律 PNG；color / normal / mask 用真正的清屏色；3DGS 参与数据通道 | 16 位打包解码完全一致；修复了原来逐帧归一化造成的闪烁 |
| 4 | 标准 OpenPose | `pose` 改为 COCO-18 + controlnet_aux 配色；`camera_data.openpose` 为 POSE_KEYPOINT 格式；旧画法改名 `skeleton` | 目测确认骨架配色和连线符合标准 |
| 5 | 相机格式与坐标约定 | `camera_data` 增加 OpenCV 外参、逐帧内参、约定说明；新节点 🎞️Camera Export：OpenCV / OpenGL JSON、RealEstate10K、Plücker | YXZ 欧拉角与原实现误差 1e-7；OpenCV 轴向、Plücker 射线方向逐项核对正确 |
| 6 | 实例控制 | 新节点 🎭Object Masks（从 color 通道精确取 mask）；每个对象可写 `prompt`（Inspector + Agent），随工作流保存 | 测试场景中地面 18.3%、柱子 15.7%、角色 1.4% 的像素被正确提取 |
| 7 | 结构化镜头描述 | 新节点 📝Shot Spec：景别、机位角度、运镜（在水平参考系中测量，推拉按主体距离变化判断）、焦段、主体、速度；有切镜时分段；中英文 prompt、分区提示词、ATI 风格轨迹；MCP `rt_get_shot_spec` | 输出示例：“Full shot of a detective in a red trench coat, eye-level shot, fast orbit right…, dolly in… Cut to: Medium close-up…, steady dolly in, 38mm lens, ending on a close-up.” |
| 8 | 真实 3D 相机反求 | 📹Camera Solver 新增 `vggt_3d`（`rt_vp/solver_vggt.py`）：6DoF 位姿 + FOV + 场景点云 PLY；超过关键帧上限时解算关键帧再插值；FFT 快速模式保留为默认 | 用已知真值的渲染视频测试：偏航 95.7°（真值 94.5°），FOV 42.2°（真值 45°），运动方向余弦相似度 **0.9996**，48 帧耗时 13 秒 |
| 9 | 资产尺寸与 3DGS | 导入模型自动识别单位（cm/mm/inch）或按 `target_height` 缩放；新增 `normalize_scale` 指令；返回 `world_size`；高斯泼溅支持 1–3 阶球谐视角相关颜色 | 角色返回尺寸 0.77×1.89×0.74 m；球谐测试：从 +X 看红色 0.989，从 −X 看 0.011（与解析值一致） |
| 10 | 单一定义与工程清理 | `web/ops.schema.json` 同时用于前端校验、MCP 参数说明、文档生成；新增 `rt_validate_ops` 和 `rt_ctl validate`；移除 `Storage.prototype.setItem` 改写；场景编解码拆到 `scene_codec.js`，新逻辑放在 `vp_conditioning.js` / `render_transport.js` / `headless_runner.js` / `rt_vp/`；README 重写 | 拼错的参数、未知指令、错误的枚举值、类型不对都能被报告；生成的文档表与 schema 一致（`--check` 通过） |

## 二、顺带修复的已有 bug（0.6.8 就存在）
1. **Agent 设置的相机关键帧和瞄准目标在保存后丢失**：导出读取的是相机创建时的 `defaultCameraState`，而 Agent 修改的是 `data`。现场看起来正常，保存重载后就没了。（这次无头渲染测出一台推镜相机变成了固定机位，才发现这个问题。）
2. **对象颜色表全部算成 `#000000`**（颜色为字符串时转换错误）。
3. **Agent 加载 FBX 后过早读取对象记录**：取不到尺寸，设置的属性也会丢。
4. **depth 每帧单独归一化**，同一物体在相邻帧亮度不同，会闪烁。
5. **color / normal 通道被舞台背景色污染**（背景是深蓝，不是纯色）。
6. **3DGS 在 depth / color / mask 通道里被画成彩色**。
7. 一次请求有多个页面响应时，**第一个失败的响应会被当成结果**。
8. Agent `add_object` 只传 `modelFile` 时，**悄悄建出一个立方体**，没有加载模型。

另外：Stage 导入 PLY 时默认会自动居中。这对普通 3DGS 文件是对的，但会让 Camera Solver 导出的点云和解算出的相机错位。现在 Solver 导出的 PLY 带标记，导入后保持原坐标（实测导入后中位高度 1.16 m，文件中为 1.15 m）。

## 三、兼容性
- 旧工作流全部可以打开；Shots out 原有输出口的顺序和类型没变，已有连线不受影响。
- Camera Solver 的新参数是追加在末尾的可选项，旧工作流的控件值不会错位。
- `pose` 通道的画法变为标准 OpenPose；需要旧画法时改选 `skeleton`。
- depth 通道的编码变为逆深度、整段固定量程（更适合 depth 控制模型）。如果下游依赖旧的线性灰度，需要调整。
- 0.6.9 起保存的工作流，0.6.8 及更早版本无法读取。

## 四、已知局限（如实说明）
- **VGGT 不知道重力方向**：首帧被当作水平。首帧有俯仰时，整体会带一个倾角（测试中有约 8° 俯仰、10° 滚转的偏差）。相对运动是准确的；需要时在 Stage 里把相机组调平。权重是非商用许可。
- **ATI 轨迹格式**：输出的是常见的逐帧 `{x, y}` 像素坐标列表。不同 ATI / Wan-Move 实现的输入格式不完全一样，接入前请对照目标节点确认。
- **无头渲染**：需要系统里有 Chrome / Chromium；首次启动约 2–3 秒。没有可用 GPU 时会退回 SwiftShader，结果相同但更慢。
- **测试覆盖**：上面的验证都在独立测试实例上用演示场景完成。你自己的大场景（大量 FBX、3DGS、多个 stage_edit）还没测过，建议先用复制的工作流试一遍。
- 内置的 ComfyUI 浏览器面板在这台机器上没有 WebGL，所以浏览器路径的测试是用系统 Chrome（CDP 驱动）打开完整的 ComfyUI 页面完成的。
