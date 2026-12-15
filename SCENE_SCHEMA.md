# RT 3D VP Studio — 场景文档与数据约定（`rt-scene/1`，v0.7.1）

## 1. 单一事实来源
- **场景文档**：3D Stage 的 `scene_json`，由 `exportSceneJSON()` 生成，带 `schema: "rt-scene/1"` 和 `plugin_version`。
- **唯一求值方**：浏览器或无头 Chrome 里的 Three.js 舞台。Shots out 渲染时，舞台把**实际渲染用的**逐帧相机矩阵和场景测量数据（probe）随图像一并返回，Python 端直接使用，不再重算（重算只作为拿不到渲染结果时的兜底，标记为 `camera_source: python_fallback`）。
- **工作流存储**：保存时 `scene_json` 写成无损紧凑格式 `{"$rtpack":2,"pool":{...},"scene":{...}}`（逐帧关键帧按列存储，相同轨道去重），只存一份（会删除 `widgets_values_named.scene_json`）。前端和后端（`nodes.rt_unpack_scene_obj`）都能透明解码。

## 2. 坐标约定
| 项目 | 约定 |
|---|---|
| 世界坐标 | Three.js 右手系，Y 轴向上，单位米，地面 `Y=0` |
| 旋转 | 欧拉角，单位度，顺序 `YXZ`（R = Ry·Rx·Rz） |
| 相机（OpenGL） | x 右、y 上、看向 −z；`extrinsics_c2w` / `extrinsics_w2c` |
| 相机（OpenCV） | x 右、y 下、看向 +z；`extrinsics_c2w_opencv = c2w_gl · diag(1,−1,−1,1)` |
| 内参 | 像素单位、方形像素、主点在图像中心；`fov` 指**垂直**视场角 |
| 焦距（mm） | 等效全画幅：`f = 12 / tan(fov_v / 2)`（传感器高 24 mm） |

## 3. 关键字段（节选）
| 字段 | 说明 |
|---|---|
| `meta` | `start_frame` / `end_frame` / `total_frames` / `fps` / `width` / `height`（0.8.5：开始 / 结束帧就是播放条上可编辑的时间范围；ComfyUI 里连了 time date 时以它为准） |
| `objects[]` | 对象：`id`、`name`、`type`、`pos`、`rot`、`scale`、`color`、`keyframes`、`prompt`（0.7.1）、`importScaleFactor`（0.7.1）… |
| `cameras[]` | 相机基础状态：`originalKeyframes`（第 1 层关键帧）、`aimMode`、`targetObjectId`、`fov`、`far` … |
| `path_curves[]` | 3D 贝塞尔路径：`controlPoints`、`startFrame` / `endFrame`、`facePath`、`reverse`、绑定目标 |
| `camera_shots[]` | Shot Edit：`cameraId`、`start` / `end`、`scaleConfig`、`embeddedControlPackets`（第 2 层运镜）、Imp Cam 字段 |
| `scene_layers[]` / `local_overrides` | 图层与非破坏性覆盖 |

## 4. Render probe（`rt-probe/1`，随 Shots out 渲染结果返回）
```json
{"schema":"rt-probe/1","group_index":0,"width":1280,"height":720,"fps":24,
 "color_map":{"Hero":{"id":"char_1","colorPassHex":"#f43f5e"}},
 "frames":[{"frame":0,"camera_id":"director_cam_1","camera_name":"CamA",
            "c2w_gl":[16 个数，Three.js 列主序],"fov":45,"aspect":1.778,"near":0.1,"far":100,
            "objects":[{"id":"…","name":"…","bbox":[x0,y0,x1,y1],"bbox_raw":[…],"center":[x,y],"depth":4.2,"visible":true,"prompt":"…"}],
            "people":[{"object_id":"…","pose_keypoints_2d":[x,y,c,…18 个关键点]}]}]}
```

## 5. Depth 通道
- 编码：**逆深度**，白色为近：`d = (1/z − 1/far) / (1/near − 1/far)`；背景 `d = 0`。
- `near` / `far` 在每个输出组（即每段输出视频）内固定，由低分辨率预渲染测得实际可见深度后确定。
- 舞台到 Python 按 16 位无损传输（R = 高字节，G = 低字节，B = 是否有几何体）；IMAGE 张量为 float32。
- 还原为米：`z = 1 / (d · (1/near − 1/far) + 1/far)`，`near` / `far` 见 `camera_data.depth`。

## 6. 版本兼容
- 0.7.1 能读取所有旧工作流（普通 JSON、旧版 `properties.spark_scene_data`）。
- 0.6.9 及以上保存的 `$rtpack` 工作流，0.6.8 及更早版本无法读取。
