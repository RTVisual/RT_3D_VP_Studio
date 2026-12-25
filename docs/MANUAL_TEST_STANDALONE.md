# 独立版手动测试指南

这份指南覆盖独立版（不启动 ComfyUI 也能用的 RT VP）的全部新增和改动：

| 阶段 | 内容 |
|---|---|
| M1 | 独立渲染 / 工作室 |
| M2 | 成片画质 |
| M3 | 生成接口 |
| M4 | 云端与预算 |
| M5 | ComfyUI 往返 |
| U0–U4 | three.js r187 |
| U5a | 电影色彩 |
| U5b | 路径追踪 |

每一步都写了**怎么做**、**应该看到什么**、**不对时去哪里看**。

- **预计用时**：全部做完约 2–3 小时。可以按章节分几次做，每章开头都写了前提。
- **建议顺序**：第一部分不开 ComfyUI；第二部分再启动 ComfyUI。原因见“为什么分两部分”。
- **记录方式**：每完成一项就把 `[ ]` 改成 `[x]`。发现问题按文末的“反馈模板”记下来，回头发给我。

---

## 0. 准备（约 10 分钟）

### 0.1 关掉之前的测试进程

搬家后如果重启过电脑，这一步可以跳过。

```bash
ss -ltnp | grep -E ":(8188|8190|8191|8198|8199) "
```

有输出的话，记下末尾的 `pid=数字`，用 `kill <数字>` 一个个关掉。**不要用 `pkill -f`**，它会误杀别的进程。

### 0.2 打开一个终端，进入 ComfyUI 目录，定义一个简写

```bash
cd "/path/to/ComfyUI"
```

```bash
alias rtvp='venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py'
```

```bash
rtvp --help
```

注意两点：
- **`rtvp` 这个简写只在当前终端里有效。** 每开一个新终端都要先执行上面两条命令。不想每次都输，可以把它永久加进 `~/.bashrc`（之后新开的终端都能用）：
  ```bash
  echo "alias rtvp='\"/path/to/ComfyUI/venv/bin/python\" \"/path/to/ComfyUI/custom_nodes/RT_3D_VP_Studio/rtvp.py\"'" >> ~/.bashrc
  ```
- **指南里的命令都要在 ComfyUI 目录下运行**（`/path/to/ComfyUI`），因为 `user/default/workflows/…`、`output/…` 这些路径都是相对这个目录写的。如果终端提示符显示你在 `…/custom_nodes/RT_3D_VP_Studio` 里，先执行上面的 `cd`。只有 D1 的 `rt_ctl.py` 是在插件目录里运行。

- [ ] 能看到 `shots, render, models, generate, comfy-export, import, budget, serve` 八个子命令

### 0.3 浏览器

**用 Chrome 打开工作室。** Claude 桌面版的内置浏览器面板不支持 WebGL，编辑器打不开。

工作室是一个本地网页，要先在终端里启动（见 A1），终端打印出 `http://127.0.0.1:8199` 以后才能打开。打开方法任选一种：

1. **手动打开**：从应用菜单或桌面打开 Google Chrome，在地址栏输入 `http://127.0.0.1:8199/studio`，回车。
2. **用命令打开**：在另一个终端里运行
   ```bash
   google-chrome http://127.0.0.1:8199/studio
   ```
   Chrome 已经开着时，会在里面新开一个标签。
3. **启动时自动打开**：A1 的启动命令末尾加 `--open`，会用**系统默认浏览器**打开。如果默认浏览器不是 Chrome，打开后把地址复制到 Chrome 里。

打开后按 **F12**（或 Ctrl+Shift+I）打开开发者工具，切到 **Console** 标签，后面有几步要在这里输入命令或看报错。

打不开时：
- 先确认启动工作室的终端还开着、没有报错；
- 再确认地址是 `127.0.0.1:8199`，不是 8188（8188 是 ComfyUI）。

### 0.4 测试素材

- 主要用你自己的工作流 `user/default/workflows/rt_test_view.json`（3D Stage 节点 id 是 1，镜头 Cam_Concept 和 Camera2，100 帧，1280×720）。
- 想换别的工作流也可以，命令里的路径和 `--node` 跟着改就行。

### 0.5 为什么分两部分

`rt_ctl.py` 和 Claude 的 MCP 工具会**先连 ComfyUI（8188）**，连不上才改连独立工作室（8199）。所以测试“Agent 操作独立工作室”的时候，ComfyUI 必须是关着的，否则指令会发到 ComfyUI 去。

---

# 第一部分：不开 ComfyUI

## A. 独立工作室：编辑器与项目（约 30 分钟）

### A1 启动工作室

```bash
rtvp serve user/default/workflows/rt_test_view.json --node 1
```

- [ ] 终端打印 `RT 3D VP Studio standalone on http://127.0.0.1:8199`、项目名 `rt_test_view_stage1 (unsaved …)`，以及 `Ctrl+C to stop`
- 这个终端保持开着，后面再开一个新终端做别的事（新终端里记得重新执行 0.2 的两条命令）。

### A2 打开页面、检查版本

1. Chrome 打开 `http://127.0.0.1:8199/studio`。
   - [ ] 顶栏有：RT 3D VP、项目名、新建、打开、保存、另存为、自动保存、Agent 通道状态、渲染镜头
   - [ ] 视口里是你的场景（基地、探测车、沙地），没有报错横幅
2. 在 Console 里输入：
   ```js
   document.getElementById('frame').contentWindow.RT_VP_THREE_BUILD
   ```
   - [ ] 返回 `"r187.0"`
3. 再输入：
   ```js
   document.getElementById('frame').contentWindow.THREE.__rtCompat
   ```
   - [ ] `profile: "r128-compat"`，`applied` 有 11 项，`problems` 是空数组
4. Console 里没有红色报错。黄色警告可以忽略。

### A3 编辑器手感（three.js 升级后最需要人眼确认的部分）

| # | 操作 | 看什么 | 结果 |
|---|---|---|---|
| 1 | 视口旋转、平移、缩放 | 手感、速度是否正常 | [ ] |
| 2 | 点选物体，用 gizmo 移动、旋转、缩放，再撤销（Ctrl+Z） | 选得准；gizmo 显示和响应正常；撤销有效 | [ ] |
| 3 | 打开曲线编辑器，拖关键帧和切线手柄 | 曲线和数值同步 | [ ] |
| 4 | 拖时间轴、点播放 | 动画正常，**不卡顿** | [ ] |
| 5 | 切成四分屏，每个分屏换不同显示模式（光影、色卡、深度、法线、遮罩……） | 每个画面都正确 | [ ] |
| 6 | 资源面板导入一个 FBX 和一个 GLB，看缩略图 | 缩略图亮度正常；模型朝向和大小正确 | [ ] |
| 7 | 属性面板里调灯光强度、距离、颜色，再调相机焦距 | 数值单位和以前一样，画面随之变化 | [ ] |
| 8 | 打开你最常用的一个复杂工作流场景（`rtvp serve 那个工作流.json --node <id>`） | **整体观感和以前一致**，这是最关键的一项 | [ ] |
| 9 | RT 监视器批注（画笔、圈选、箭头） | 正常 | [ ] |

### A4 项目文件

1. 改点东西，比如移动一个物体。
   - [ ] 顶栏出现“未保存”的圆点。勾着“自动保存”时，约 1 秒后自动保存，圆点消失。
2. 点“另存为”，输入 `manual_test`。
   - [ ] 右下角提示“已保存：…/user/rtvp_projects/manual_test.rtvp.json”
3. 点“新建”。
   - [ ] 刚保存过，所以不出现提示；场景变空，项目名变成 untitled，没有“未保存”的圆点
   - [ ] 加一个物体再点“新建”：出现“保存 / 不保存 / 取消”；点“取消”，物体还在
4. 点“打开”。
   - [ ] 列表里有 `manual_test`；点它，场景恢复，包括刚才的修改
5. 按 Ctrl+S。
   - [ ] 提示已保存
6. 再打开一个 Chrome 标签，也访问 `/studio`。
   - [ ] 弹出红色提示“已有 1 个其他工作室页面打开：它们会同时响应 Agent 指令并互相覆盖自动保存，请只保留一个。”确认后**关掉多出来的那个标签**。

### A5 three.js 回退开关

**这一节都在同一个标签里改地址，不要另开标签**（否则会触发多页面提醒）。

1. 地址改成 `http://127.0.0.1:8199/studio?three=r186`，在 Console 里看 `RT_VP_THREE_BUILD`。
   - [ ] 是 `"r186.1"`，场景观感和 r187 一样
2. 地址改成 `http://127.0.0.1:8199/studio?three=r128`。
   - [ ] Console 有一条黄色警告“three.js r128 was removed … using r187”，页面正常（加载的是 r187）
3. 地址改回 `http://127.0.0.1:8199/studio`（不带参数）。

---

## B. 工作室里渲染镜头（约 30 分钟）

点顶栏的“渲染镜头”，打开渲染面板。**宽度先填 640**，测试时会快很多。

每次渲染完成后，面板下方会显示尺寸、通道数、耗时、输出文件夹、镜头描述和“打开这个镜头的对比页”。输出在 `ComfyUI/output/rtvp/<项目>/<相机>/standalone/<时间>_<画质>/`（0.8.2 起按镜头归档）。

面板里的成片设置分成四项，互不重叠：**渲染**（光栅 + 抗锯齿倍数 / 路径追踪 + 采样数）、**效果**（运动模糊、景深、天空光）、**色彩**（原样 / Neutral / AgX / ACES + 曝光）。**预设**只是一键把这四项填好；改动任意一项后，预设显示为“自定义”。

| # | 设置 | 预计耗时（640 宽，100 帧） | 应该看到 | 结果 |
|---|---|---|---|---|
| B1 | 镜头 Cam_Concept，6 个通道全勾，预设“草稿” | 约 20 秒 | 面板下方摘要写“光栅 1× · 原样色彩（与 ComfyUI Shots out 草稿逐像素一致）”；有 6 个通道文件夹 + 6 个 MP4 + cameras.json + shot_spec.json | [ ] |
| B2 | 只勾 shader，预设“高” | 约 10 秒 | 抗锯齿自动变成 3×；边缘比草稿平滑 | [ ] |
| B3 | 预设“电影” | 约 25 秒 | 抗锯齿 2×、运动模糊打勾；运动的物体有拖影 | [ ] |
| B4 | 预设“胶片” | 约 25 秒 | 在电影的基础上色彩变成 AgX、曝光可填；高光不刺白，整体亮度和草稿接近 | [ ] |
| B5 | 预设“草稿”，只把色彩改成 Neutral | 约 10 秒 | 预设变成“自定义”；抗锯齿**仍是 1×**（以前会悄悄加 2×）；最接近原样，但高光不截断 | [ ] |
| B6 | 色彩 ACES，曝光填 -1 | 约 10 秒 | 对比更强，整体暗一档。色彩切回“原样”时曝光框变灰 | [ ] |
| B7 | 色彩“原样”，勾“景深”，f/ 填 1.8 | 约 1 分钟 | f/ 框只在勾了景深时可填；焦点外的远景或近景虚化 | [ ] |
| B8 | 勾“天空光” | 约 15 秒 | PBR 材质多了环境光，暗部被提亮 | [ ] |
| B9 | 渲染选“路径追踪”，采样 64 | 约 1 分钟 | 抗锯齿换成采样框；色彩里“原样”变灰，自动改成 AgX；柔和的全局光照和软阴影 | [ ] |
| B10 | 预设“路径追踪”，再把曝光填 1 | 约 2.5 分钟 | 预设变成“自定义”，摘要写“路径追踪 256 采样 · AgX +1 EV”；比 B9 更干净、更亮一档 | [ ] |
| B11 | 镜头换 Camera2，预设“草稿” | 约 20 秒 | 是另一台相机的画面 | [ ] |
| B12 | 预设“胶片”，分别只勾 shader、再勾 shader + depth 各渲一次 | 约 1 分钟 | 两次的 shader 完全一样（以前带色彩时多勾 depth 会让成片变样，已修复） | [ ] |
| B13 | 刷新页面，再打开渲染面板 | — | 上次的设置还在（只保存在这个浏览器里） | [ ] |

每项检查：
- [ ] 打开输出文件夹里的 `shader.mp4` 看一遍，画面连续、没有闪烁
- [ ] B4–B10 打开 `render.json`，`quality.options` 和面板设置一致（`ssaa`、`motion_blur`、`dof`、`sky`、`color`、`pathtrace`），带色彩的还有 `exposure_ev`
- [ ] B9、B10 的 `render.json` 里 `renderer` 是 `headless:discrete`，`quality.pathtrace.gpu` 含 `NVIDIA GeForce RTX 4090`

已知限制，不算问题：
- 路径追踪不渲染线条（比如地面网格线）和高斯泼溅。
- 场景灯光是按原来的光栅观感调的，路径追踪的明暗分布会不一样。
- 自动曝光最多调 ±2 档，刻意做暗的夜景不会被拉成正常亮度。

---

## C. 命令行出片（约 20 分钟）

在第二个终端里（先执行 0.2 的两条命令）。

### C1 列出镜头

```bash
rtvp shots user/default/workflows/rt_test_view.json --node 1
```

- [ ] JSON 里有 `Cam_Concept` 和 `Camera2`，以及帧数、fps、宽高

### C2 各种渲染（输出到 `output/rtvp_renders/…`，也可以用 `--out 文件夹` 指定位置）

```bash
rtvp render user/default/workflows/rt_test_view.json --node 1 --shot Cam_Concept --width 640
```

```bash
rtvp render user/default/workflows/rt_test_view.json --node 1 --shot Cam_Concept --width 640 --passes shader --quality film
```

```bash
rtvp render user/default/workflows/rt_test_view.json --node 1 --shot Cam_Concept --width 640 --passes shader --color agx --exposure 0.5
```

```bash
rtvp render user/default/workflows/rt_test_view.json --node 1 --shot Cam_Concept --width 640 --passes shader,depth --pathtrace 128 --motion-blur 4
```

```bash
rtvp --three r186 render user/default/workflows/rt_test_view.json --node 1 --shot Cam_Concept --width 640 --passes shader --pathtrace 16
```

- [ ] 前四条最后都打印 `[rtvp] done: … -> 输出文件夹`，以及中文镜头描述
- [ ] 第四条的 shader 有路径追踪的柔和光照，depth 通道和普通渲染一样
- [ ] 第五条**马上**报错：“path tracing needs three.js r187+ …”，没有卡住等待

### C3 用项目文件渲染

```bash
rtvp render user/rtvp_projects/manual_test.rtvp.json --shot Cam_Concept --width 640 --passes shader
```

- [ ] 能渲染，画面里有 A4 里做的修改

---

## D. Agent 操作独立工作室（约 20 分钟，ComfyUI 必须关着）

工作室页面要开着，顶栏应显示“Agent 通道已连接”。

### D1 用 rt_ctl.py（在第二个终端）

```bash
cd "/path/to/ComfyUI/custom_nodes/RT_3D_VP_Studio"
```

```bash
python3 rt_ctl.py status | head -30
```

- [ ] `active_node_id` 是 `standalone`，能看到场景信息

```bash
python3 rt_ctl.py op '{"ops":[{"action":"add_object","id":"test_box","object_type":"cube","pos":[1,0.5,2],"size":1.2,"color":"#e0a030"}]}'
```

- [ ] 浏览器里马上出现一个橙色方块；勾着自动保存时项目也会自动保存

```bash
python3 rt_ctl.py op '{"action":"configure_shots_out","camera":"Cam_Concept","passes":["shader"]}'
```

- [ ] 返回 `skipped: true`，原因写着“standalone studio has no ComfyUI graph …”

```bash
python3 rt_ctl.py preview --camera Cam_Concept --passes shader,depth --width 480 --height 270
```

- [ ] 返回预览图路径（在 `output/rt_vp_live_preview/`），打开看是对的

```bash
python3 rt_ctl.py render --shot Cam_Concept --width 480
```

- [ ] 渲染出整个镜头，返回输出文件夹

### D2 在 Claude 里用 MCP（在 Claude Code 里对我说）

**前提**：Claude 的 MCP 服务要在代码更新后重启过（重新打开 Claude Code 会话即可），否则看不到新工具。

依次这样说，每句看我是否调用了对应工具、结果对不对：

- [ ] “看一下现在的舞台” → `rt_inspect_stage`
- [ ] “在探测车旁边加一个蓝色的球” → `rt_apply_stage_ops`，浏览器里出现蓝球
- [ ] “渲染 Cam_Concept 这个镜头，用胶片画质，宽 480” → `rt_render_shot`，返回输出文件夹
- [ ] “有哪些生成模型能用” → `rt_list_gen_models`（这时没开 ComfyUI，本地模型显示不可用，mock 可用）
- [ ] “用 mock 模型把刚才那个镜头做成首尾帧视频” → `rt_generate`，返回 video.mp4
- [ ] “用 Agnes 把第一帧重绘一下” → 我应该**先停下来问你**（`needs_confirmation`：要上传图片），而不是直接上传
- [ ] “看看花了多少钱” → `rt_gen_budget`
- [ ] 让我“配置 Shots out 并排队” → 应该说明独立工作室里没有 ComfyUI 节点图，被跳过

---

# 第二部分：启动 ComfyUI

## E. 启动 ComfyUI（约 5 分钟）

1. 工作室（8199）可以继续开着。
2. 新开一个终端，带上密钥启动 ComfyUI：
   ```bash
   cd "/path/to/ComfyUI" && source ~/.config/rtvp/keys.env && ./run_gpu.sh
   ```
   如果之前已经把 `source ~/.config/rtvp/keys.env` 那一行加进了 `run_gpu.sh`，直接运行 `./run_gpu.sh` 即可。
   - [ ] 启动日志里 `RT_3D_VP_Studio` 没有 `IMPORT FAILED`。`llama-cpp_vllm` 失败是它自己的问题，和本插件无关。
3. 在 Chrome 打开 `http://127.0.0.1:8188`，按 F12 看 Console。
   - [ ] **没有** `[vite:preloadError] THREE is not defined`（U4 之前每次都有 5 条）

## F. 生成（约 40 分钟，大部分时间是首次加载模型）

在一个已经 `source ~/.config/rtvp/keys.env` 的终端里，执行 0.2 的两条命令。

### F1 模型列表

```bash
rtvp models
```

- [ ] `comfyui:krea2-turbo` 和 `comfyui:minimax-h3-flf2v` 显示 `[可用] http://127.0.0.1:8188`，H3 后面写着 `variant quantfunc`
- [ ] 两个 Agnes 模型显示 `[可用] AGNES_API_KEY set`
- [ ] `fal:*` 显示 FAL_KEY 未设置（没注册 fal 就是这样）

### F2 本地图生图（Krea2）

**提示词要描述整个画面**，包括建筑。只写主体的话，没提到的东西会被模型换掉。

```bash
rtvp generate user/default/workflows/rt_test_view.json --node 1 --shot Cam_Concept --width 768 --height 432 --model comfyui:krea2-turbo --mode i2i --frame 0 --strength 0.35 --prompt "a desert outpost with domed habitats, a tall cylindrical tower and long metal hangars, a six-wheeled rover and scattered boulders on orange sand, late afternoon sun, cinematic film still"
```

- [ ] 首次约 3 分钟（加载模型），打印 `完成：output/rtvp_gen/Cam_Concept_krea2-turbo_<哈希>/` 和许可证提醒
- [ ] 打开 `image.png`：构图和渲染帧一致，风格变成写实
- [ ] 同一个文件夹里有 `generation.json`，记着模型、许可证、输入文件的 sha256

**重复同一条命令**：
- [ ] 立刻返回 `缓存命中`，没有重新生成

**把 `--strength 0.35` 改成 0.6 再跑一次**：
- [ ] 重新生成（参数变了所以不走缓存），模型已加载约 3 秒；物体位置开始变化

### F3 首尾帧视频（Krea2 关键帧 + MiniMax H3）

1. 用 F2 的渲染文件夹（`output/rtvp_renders/` 下最新的那个）再生成最后一帧的关键帧：
   ```bash
   rtvp generate --from-render output/rtvp_renders/<F2 那个文件夹> --model comfyui:krea2-turbo --mode i2i --frame 99 --strength 0.35 --prompt "和 F2 同一段提示词"
   ```
2. 用两张关键帧生成 2 秒视频：
   ```bash
   rtvp generate --model comfyui:minimax-h3-flf2v --mode flf2v --first-frame <第一帧 image.png> --last-frame <最后一帧 image.png> --width 768 --height 432 --seconds 2 --prompt "同一段提示词. Camera: slow orbit"
   ```
   - [ ] 约 5 分钟（首次加载 32B 文本编码器），得到 `video.mp4`（56 帧，带音频）
   - [ ] 视频从第一张关键帧过渡到第二张，运动连贯
   - [ ] 提示里写着 MiniMax H3 的地区限制
3. 也可以直接用 mock 测流程，瞬间完成：
   ```bash
   rtvp generate --from-render output/rtvp_renders/<任意渲染文件夹> --model mock:passthrough --mode flf2v
   ```

### F4 托管模型 Agnes

```bash
rtvp generate --model agnes:agnes-image-2.1-flash --prompt "a blue glass vase with white tulips on an oak table, soft window light" --width 1024 --height 576 --max-cost 0.02
```

- [ ] 约 10–20 秒完成；`image.png` 是 1024×576，`image_native.png` 是 Agnes 原图（1312×736）
- [ ] 提示词要换成这次没跑过的：同样的请求会直接走缓存，不调用 Agnes，也不记账

**用本地渲染帧做图生图**：先不加 `--allow-upload`。

```bash
rtvp generate --from-render output/rtvp_renders/<任意渲染文件夹> --model agnes:agnes-image-2.1-flash --mode i2i --prompt "photoreal" --max-cost 0.02
```

- [ ] 被拦下：`upload_consent_required`，并列出将要上传的文件，**什么都没发出去**

同一条命令加上 `--allow-upload` 再跑：
- [ ] 完成，`generation.json` 里 `uploaded_inputs: true`

### F5 闸门和预算

```bash
rtvp generate --model agnes:agnes-video-2.5 --mode flf2v --first-frame <任意本地图> --last-frame <任意本地图> --prompt x --allow-upload --max-cost 1
```

- [ ] 拦下：`url_input_required`（Agnes 视频只收公网图片地址）

```bash
rtvp generate --model comfyui:krea2-turbo --mode flf2v --first-frame <图> --last-frame <图> --prompt x
```

- [ ] 拦下：`unsupported_mode`

```bash
rtvp budget
```

- [ ] 显示今日 / 本月已用金额，能看到 F4 的 Agnes 记录（每张标价 $0.010）

```bash
rtvp budget --daily 0.015
```

然后用 F4 的第一条命令换一段提示词再跑一次（因为缓存命中不收费，必须换提示词）：
- [ ] 若今日已用 + $0.010 超过 $0.015，会被 `budget_exceeded` 拦下，什么都没发出去

```bash
rtvp budget --daily 0
```

- [ ] 恢复为不限额

## G. 和 ComfyUI 往返（约 25 分钟）

### G1 从工作室发送到 ComfyUI

1. 回到工作室页面（8199），打开“渲染镜头”面板，选 Cam_Concept，通道只勾 shader。
2. 在“在 ComfyUI 中打开”里：
   - 内容选“只有渲染”，点“发送到 ComfyUI”
     - [ ] 提示“已放进 ComfyUI 工作流列表：workflows/rtvp/…_none.json”
   - 内容选“渲染 + Krea2 图生图（首帧）”，提示词填 F2 那段，再点“发送到 ComfyUI”
     - [ ] 提示 13 个节点
   - 内容选“渲染 + Krea2 首尾帧 + MiniMax H3 视频”，再发送一次
     - [ ] 提示约 35 个节点
3. 到 ComfyUI（8188）页面，在左侧“工作流”里找到 `rtvp` 文件夹，依次打开三个工作流：
   - [ ] 节点排成三组（渲染 / Krea-2 关键帧 / MiniMax H3 视频），组标题写着镜头名
   - [ ] 没有 ⏱️Time Set 节点；🏛️3D Stage 播放条上是 0–100 帧
   - [ ] 🏛️3D Stage 节点里显示的是你的场景，🎬Shots out 选的是 Cam_Concept
   - [ ] Console 没有红色报错
4. 运行“只有渲染”的工作流。
   - [ ] 出图，和工作室渲染的 shader 一样
5. 运行“Krea2 图生图”的工作流。
   - [ ] 出一张写实风格的首帧
6. （可选，约 5 分钟）运行 H3 视频工作流。
   - [ ] 出一段视频
7. 在 ComfyUI 里改一下 Krea2 的提示词或强度再运行。
   - [ ] 可以正常手动精修

### G2 命令行导出和导入

```bash
rtvp comfy-export user/rtvp_projects/manual_test.rtvp.json --shot Cam_Concept --gen h3 --prompt "同一段提示词" --send
```

- [ ] 打印导出路径（`output/rtvp_comfy/…_h3.json`）和“已放进 ComfyUI 的工作流列表”

```bash
rtvp import output/rtvp_comfy/manual_test_Cam_Concept_none.json --name roundtrip_test
```

- [ ] 打印“已导入为项目：…/roundtrip_test.rtvp.json（N 个物体）”；在工作室里“打开”它，场景和 manual_test 完全一样

### G3 ComfyUI 节点里的编辑器（three.js 升级）

在 ComfyUI 里打开 `rt_test_view.json` 工作流：
- [ ] 3D Stage 节点里的编辑器正常显示，Console 没有报错
- [ ] 在 Console 里找到节点 iframe，查看 `RT_VP_THREE_BUILD`，是 `"r187.0"`

  （iframe 的 id 以 `keyframe-studio-iframe-` 开头，也可以直接相信下一项的出片结果）

- [ ] 运行 Shots out，结果和以前一样
- [ ] 回退测试：在 Console 执行 `localStorage.rt_vp_three = "r186"`，刷新页面，编辑器正常；测完执行 `localStorage.removeItem("rt_vp_three")` 再刷新

### G3b Shots out 的成片设置（每个镜头一套）

在 ComfyUI 里打开 G1 发送过去的“只有渲染”工作流（发送前工作室面板里选的是哪套成片设置，导出的 Shots out 就带着哪套）。

- [ ] 🎬Shots out 的 `Camera` 下面有一组原生控件：`quality`（预设）、`render`、`ssaa`（路径追踪时换成 `samples`）、`motion_blur`、`dof`（打开后多一个 `f_stop`）、`sky_light`、`color`、`exposure`（色彩为 none 时不显示）
- [ ] 节点顶部没有一个写着 `{"target_model":"wan2.1"…` 的文本框（旧问题，已修复）
- [ ] `quality` 选 `film (胶片)`：下面几项自动变成 2x、运动模糊开、agx、auto
- [ ] 把 `exposure` 改成 `+1`：`quality` 自动显示 `custom (自定义)`
- [ ] 点 `+ Add Camera Group`：第二个 `Camera` 下面也出现一整套控件，默认是 draft
- [ ] 第二组选 `pathtrace (路径追踪)`，给它的 `image` 接一个 Save Image，运行：
  - 第一组按 film 出片，第二组按路径追踪出片；运行期间编辑器不会卡住（路径追踪自动改在后台的独显上渲染）
  - 两组的成片分别和工作室用同样设置渲染的结果一样
- [ ] 保存工作流、关掉再打开：每组的设置都还在

### G3c 同一个项目轮流编辑（S1）

1. 工作室里打开 manual_test（已经保存过的项目），点“发送到 ComfyUI”，到 ComfyUI 里打开这个工作流。
   - [ ] 3D Stage 节点顶部显示 `project: manual_test.rtvp.json`，按钮写着“只读：独立工作室 正在编辑 · 点此接管”
2. 在工作室里移动一个物体。
   - [ ] 几秒内 ComfyUI 节点里的场景跟着变
3. 在 ComfyUI 节点上点“接管”。
   - [ ] 工作室顶部出现橙色提示条：ComfyUI 节点正在编辑，这里只读
4. 在 ComfyUI 节点里移动一个物体。
   - [ ] 几秒内工作室里跟着变；工作室里拖动物体不会被保存
5. 在工作室点“接管编辑”。
   - [ ] 提示条消失，节点按钮变回只读
6. 关掉 ComfyUI 的浏览器标签页。
   - [ ] 二十秒内工作室自动回到可编辑（如果之前是只读）
7. 节点上点“在独立工作室打开”。
   - [ ] 新标签页打开工作室并载入这个项目

### G4 ComfyUI 开着时的 Agent 指令

ComfyUI 开着时，`rt_ctl.py status` 会连 ComfyUI，而不是工作室：
- [ ] `active_node_id` 是 ComfyUI 里的节点 id，不是 `standalone`

如果想强制连工作室，在命令前加环境变量：
```bash
COMFYUI_URL=http://127.0.0.1:8199 python3 rt_ctl.py status
```
- [ ] 又是 `standalone`

---

## G5 第二批：对比页、生成面板、体检（0.8.2）

### G5.1 按镜头归档和对比页
1. 在工作室用 Cam_Concept 渲染两次：预设“草稿”一次、“胶片”一次。
   - [ ] 两次的输出文件夹都在 `output/rtvp/manual_test/Cam_Concept/standalone/` 下
   - [ ] 点“打开这个镜头的对比页”，A / B 分别是这两个版本；在画面上移动鼠标，左右两半分别显示 A 和 B
   - [ ] “方式”改成“并排”、拖动“帧”滑块、切换“通道”都正常；下面“全部版本”列出两张卡片
2. 用 G1 发送过去的工作流在 ComfyUI 里运行一次（Shots out 的 `archive` 默认是开的）。
   - [ ] 对比页刷新后多出一个“ComfyUI”版本，可以和独立版逐帧对比

### G5.2 工作室里的生成
1. 点顶栏“生成”。镜头选 Cam_Concept，出片选刚才的“胶片”版本，模型选 Krea-2 Turbo（需要 ComfyUI 在运行），方式选“图生图”，强度 0.4，写一段提示词。
   - [ ] 面板显示“生成中…”和进度，完成后显示生成的图和“打开这个镜头的对比页”
   - [ ] 对比页里多了一个“生成”版本，可以和渲染版本做 A/B 对比
2. 模型换成 Agnes 图片，点“开始生成”。
   - [ ] 先弹出“会上传下面这些文件……同意上传吗？”。点“取消”，显示“已取消”，什么都不发送
3. （可选）点“确定”同意上传。如果还弹出费用确认，再确认。
   - [ ] 生成结果同样列进对比页

### G5.3 场景体检
1. 点顶栏“体检”。
   - [ ] manual_test 至少显示两条警告：镜头 Shot1（0–120）超出时间线（0–100）、两个镜头都叫“Shot1”；还有两条提示：没绑定的“路径曲线.001”、Shot1 的运镜来自 ComfyUI Camera Control（节点 5，orbit）
2. 打开“渲染镜头”面板。
   - [ ] “开始渲染”上方有一行体检摘要，点它会打开体检详情
3. 在对话里让我“体检一下舞台”。
   - [ ] 我会用 `rt_lint_stage`，列出同样的问题

## G6 第三批：全部镜头、拼接、环境、材质（0.8.2）

### G6.1 全部镜头和拼接成片
1. 渲染面板的镜头选“时间线 all camera”，宽度 640，点“开始渲染”；完成后再选“每个镜头 each camera”渲染一次。
   - [ ] 第一次提示“时间线上 2 个镜头接成了一个”，第二次提示“每个镜头各输出了一个（共 2 个）”，并列出 Cam_Concept 和 Camera2 的文件夹
   - [ ] `output/rtvp/manual_test/_edit/standalone/…/` 里有 `edit.json` 和 `edit.edl`；用记事本打开 EDL，有两段，每段写着相机名
2. 用“生成”面板给 Cam_Concept 和 Camera2 各生成一段视频（H3 首尾帧，或先用 mock 走一遍流程）。
3. 点“生成”面板的“拼接成片”。
   - [ ] 面板里出现 `film.mp4` 播放器，两个镜头前后相接，有声音（如果源视频有）
   - [ ] 全片的对比页里多出一个“生成 · 成片”版本

### G6.2 环境
1. 编辑器工具栏的“环境”依次选白天、黄昏、阴天、夜晚。
   - [ ] 视口背景变成对应的天空，远处有同色调的雾；再选“工作室”，回到原来的深色背景
2. 选“黄昏”，渲染一次（胶片画质）。
   - [ ] 成片里有黄昏天空；depth 和 mask 通道和不加天空时一样
3. 在对话里让我“把雾关掉，其他不变”。
   - [ ] 我会用 `set_environment` 的 `fog.mode = none`，环境下拉框变成“自定义”

### G6.3 材质
1. 选中一块岩石，检视面板的“材质”选“岩石”；选中车身选“喷漆金属”，车窗选“玻璃”。
   - [ ] 视口里质感立刻变化，颜色不变；选回“默认”，恢复原样
2. 在对话里让我“所有 Rock 开头的物体设成岩石材质，沙丘设成沙”。
   - [ ] 我会用 `set_material` 的 `match` 批量设置，返回设置了多少个物体
3. 保存，关掉工作室再打开。
   - [ ] 材质和环境都还在

## G7 第四批：安装、自检、示例、烘焙、运镜（0.8.2）

### G7.1 安装和自检
1. 在 ComfyUI 目录运行 `venv/bin/pip install -e custom_nodes/RT_3D_VP_Studio`，然后换到任意目录运行 `rtvp --help`。
   - [ ] 能看到 shots、render、serve、doctor、samples 等子命令
2. 运行 `rtvp doctor --render`。
   - [ ] 每一组都有结果；“试渲染”一行写着 headless:gpu 和显卡名，不是 SwiftShader
   - [ ] 停掉 ComfyUI 再跑一次：ComfyUI 一行变成“没有运行；可以从工作室一键启动”

### G7.2 示例
1. 工作室顶栏“打开”，列表底部点“快速上手：两个镜头”。
   - [ ] 打开一个新项目 quickstart（或 quickstart_2），提示第一步怎么做；原来的示例文件没变
2. 依次打开沙漠、客厅、赛博夜景，各播放一遍。
   - [ ] 都有两个镜头，画面正常（没有发青的灯光）

### G7.3 烘焙（S2）
1. 在 ComfyUI 里放两个 3D Stage：上游的打开“沙漠”示例的场景，下游的关联一个项目，把上游的 stage_out 连到下游的 stage_in，运行一次。
2. 下游节点点“在独立工作室打开”。
   - [ ] ComfyUI 提示“已把 …个物体、…台相机…烘焙进 …”；工作室打开后能看到沙漠和车，渲染里也有
   - [ ] 工作室“体检”里有一条“…是从 ComfyUI 节点图烘焙来的”
3. 回到 ComfyUI，在下游节点点 edit 接管，再运行一次。
   - [ ] 大纲里沙漠和车各只有一份；上游移动车的位置，下游跟着变

### G7.4 运镜面板（S4）
1. 选中一台固定机位的相机（比如客厅示例的 Closeup），检视面板的“运镜”选“环绕”，强度 1.5。
   - [ ] 播放时相机绕着人物转；下方写着“应用到镜头 Closeup（48–96 帧）”
2. 保存，在 ComfyUI 里打开这个项目并用 Shots out 出片。
   - [ ] ComfyUI 出片也在环绕，和工作室一致
3. “运镜”选回“无”。
   - [ ] 相机恢复固定

## G8 只在对话里用：无界面工作室 + RT 监视器（0.8.2）

1. 运行 `rtvp studio --headless`（或让 Claude 启动）。
   - [ ] 没有打开任何页面；`rtvp doctor` 的工作室一行显示运行中
2. 在对话里让 Claude 打开监视器（内置浏览器面板），再让它“给 CamWide 出一版草稿”。
   - [ ] 出片完成后自动出现在监视器里，视频能播放；右侧有 Claude 的结果卡片；对话里没有贴图
3. 在监视器底部输入“球再大一点”，回车。
   - [ ] Claude 自动接着干（不用回到对话里催），新结果和新卡片出现在监视器里
4. 在对话里说“打开工作室界面”。
   - [ ] 浏览器打开工作室，场景是最新的（包括刚才的修改）；之后 Claude 的修改直接出现在界面里
5. 关掉工作室界面，等 10 秒，再让 Claude 改点东西。
   - [ ] 照常生效，监视器里出现新结果
6. 运行 `rtvp monitor`。
   - [ ] 弹出一个独立的监视器小窗口，内容和面板里的一样

## H. 收尾

1. 工作室终端按 Ctrl+C 关掉；ComfyUI 正常关闭。
2. 测试产生的文件（都在 ComfyUI 目录下，可以删）：
   - `output/rtvp_renders/`、`output/rtvp_gen/`、`output/rtvp_comfy/`、`output/rt_vp_live_preview/`、`output/rtvp_engine/`、`output/rtvp/`
   - `user/rtvp_projects/manual_test.rtvp.json`、`roundtrip_test.rtvp.json`
   - ComfyUI 工作流列表里的 `rtvp` 文件夹
   - 花费台账在 `output/rtvp_gen/ledger.jsonl`，想保留记录就别删

---

## 不对的时候去哪里看

| 现象 | 先看这里 |
|---|---|
| 工作室打不开或白屏 | 启动工作室的终端输出；Chrome Console |
| 渲染失败 | 终端最后几行；输出文件夹里的 `render.json`（`camera_warnings`、`missing_assets`） |
| 渲染很慢 | `render.json` 的 `renderer`：路径追踪应为 `headless:discrete`；`quality.pathtrace.gpu` 应是 4090 |
| 生成失败 | `output/rtvp_gen/<名字>.partial/generation.json` 的 `error` 字段；ComfyUI 终端日志 |
| 生成被拦下 | 提示里的代码（`upload_consent_required`、`budget_required`、`budget_exceeded`、`url_input_required`、`unsupported_mode`、`model_unavailable`），后面都写了怎么处理 |
| 本地模型不可用 | `rtvp models` 里写着缺哪个节点或文件 |
| Agent 指令没反应 | 工作室顶栏的 Agent 状态；ComfyUI 是不是开着（见 0.5） |

## 反馈模板

每个问题复制一份：

```
编号：（例如 B7）
做了什么：
看到什么：
期望什么：
相关文件：（render.json / generation.json 的路径，或截图）
```

## 相关文档

- `STANDALONE.md`：独立版总说明
- `docs/GENERATION.md`：生成接口、闸门、预算
- `docs/COMFY_ROUNDTRIP.md`：和 ComfyUI 往返
- `docs/U5_PLAN.md`：电影色彩、路径追踪
- `docs/THREEJS_UPGRADE.md`：three.js 升级
