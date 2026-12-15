# 生成接口（M3、M4）

把 RT VP 渲染出的镜头交给图像 / 视频模型。所有后端都使用同一种中间格式“镜头任务”，并经过同一套闸门、缓存和记录。

代码在 `rt_vp/gen/`；测试在 `tests/gen/gen_check.py`。

## 1. 后端和模型

| 模型 | 层级 | 能力 | 说明 |
|---|---|---|---|
| `mock:passthrough` | mock | 全部 | 不调用任何模型，瞬间完成，零成本，结果固定：图像直接返回输入图（文生图返回按提示词生成的渐变图）；视频返回镜头自己的渲染帧，或在首尾帧之间做渐变。用来测试流程本身。 |
| `comfyui:krea2-turbo` | local | t2i、i2i | Krea-2 Turbo fp8，8 步。图生图把 RT VP 渲染帧编码成初始潜空间，`strength`（重绘强度）默认 0.4。 |
| `comfyui:minimax-h3-flf2v` | local | t2v、i2v、flf2v | MiniMax H3 首尾帧生视频，24 fps，带音频。`variant`：`quantfunc`（int4，需要 ComfyUI-QuantFunc）、`core`（int8 + 8 步加速 LoRA，只用核心节点）、`auto`（默认，有 QuantFunc 就用它）。帧数按官方模板对齐到 17k+5（2 秒 → 56 帧）。 |
| `agnes:agnes-image-2.1-flash` | free_hosted | t2i、i2i | Agnes 托管服务。输入图以 data URI 上传。官方页面写明目前免费试用，但预算闸门仍按标价计算（1K 档 $0.010/张）。Agnes 按“档位 + 比例”自己决定像素尺寸（实测 1K、16:9 返回 1312×736 RGBA），所以 `image.png` 会缩放裁切成请求的尺寸并转成 RGB，原图另存为 `image_native.png`；`openai:image` 也这样处理。 |
| `agnes:agnes-video-2.5` | paid | t2v、i2v、flf2v | 4–12 秒，720P/1080P，$0.025–0.040/秒。**首尾帧只接受公网 https URL**（这个接口没有上传功能），本地文件会被拒绝。`agnes-video-v2.0` 已于 2026-09-25 下线。 |
| `openai:image` | paid | t2i | 任意兼容 OpenAI `/images/generations` 的服务：`RTVP_COMPAT_BASE_URL`、`RTVP_COMPAT_API_KEY`、`RTVP_COMPAT_IMAGE_MODEL`、`RTVP_COMPAT_IMAGE_PRICE`。 |

### fal（M4）

一个 `FAL_KEY` 就能用到下面这些模型，全部是 paid 层级。价格是 2026-11-22 各模型页面上的标价，同一页面写了两个价格时按高的算。

| 模型 | 能力 | fal endpoint | 标价 | 说明 |
|---|---|---|---|---|
| `fal:flux-dev` | t2i、i2i | `fal-ai/flux/dev`、`fal-ai/flux/dev/image-to-image` | $0.025/百万像素 | 开放权重（FLUX.1 [dev]，权重本身限非商用） |
| `fal:ltx-2.3` | i2v、flf2v | `fal-ai/ltx-2.3/image-to-video` | $0.06–0.08/秒（按 0.08 算） | 开放权重（Lightricks）；时长 6/8/10 秒，1080p |
| `fal:minimax-h3` | t2v、i2v、flf2v | `minimax/h3/image-to-video` | 480P $0.05 / 768P $0.06 / 2K $0.13 / 4K $0.16 每秒 | 和本地 H3 同一系列，托管版 |
| `fal:wan-3.0` | i2v、flf2v | `alibaba/wan-3.0/image-to-video` | 480p $0.05 / 720p $0.10 / 1080p $0.20 每秒 | 只提供 API，没有开放权重 |
| `fal:kling-o3` | i2v、flf2v | `fal-ai/kling-video/o3/standard/image-to-video` | $0.084/秒（开音频 $0.112） | 闭源 |
| `fal:veo3.1-flf` | flf2v | `fal-ai/veo3.1/first-last-frame-to-video` | $0.20/秒（开音频 $0.40） | 闭源；时长 4/6/8 秒 |
| `fal:seedance-2.0` | i2v、flf2v | `bytedance/seedance-2.0/image-to-video` | 720p $0.3034、1080p $0.682 每秒 | 闭源 |

- **时长和分辨率**：会自动对齐到各模型支持的档位（例如 LTX 请求 7 秒按 8 秒，Veo 请求 5 秒按 6 秒），预估费用也按对齐后的值计算。实际发送的参数写在 `generation.json` 的 `provider_meta` 里。
- **音频**：默认关闭（`options.audio=true` 才打开），因为音频会让价格翻倍，而 RT VP 的镜头本身也没有声音设计。
- **本地帧上传**：用 fal 存储接口上传（流程和官方 fal-client 1.0.3 相同），并设置 1 天后过期。上传前必须 `allow_upload`。
- **队列**：查询状态和取结果都直接用提交时返回的 `status_url` / `response_url`。这两个地址不含 endpoint 的子路径，自己拼会拼错。
- **计费**：fal 只对成功的结果收费。提交被拒（4xx）记为 0；提交之后失败的按预估计入台账（偏保守）。台账和 `generation.json` 都记有 `request_id`，可以去 fal 后台核对实际扣费。

**本地 ComfyUI 引擎**：RT VP 按官方模板生成一个隐藏的 API 格式节点图，提交给一个正在运行的 ComfyUI，等它完成后下载结果。
- 地址用 `RTVP_COMFY_ENGINE_URL` 设置，默认 `http://127.0.0.1:8188`。注意不是 `COMFYUI_URL`，那个变量是给 MCP 和 `rt_ctl` 找 RT 服务器用的。
- 提交前会对照 `/object_info` 检查节点和模型文件；缺什么会直接报出名字，而不是等 ComfyUI 校验报错。
- 引擎存的文件放在 ComfyUI 输出目录的 `rtvp_engine/` 下，上传的输入图放在 `input/rtvp_engine/` 下。

**许可证**：每个结果的 `generation.json` 都会写明模型的许可证，并附上提醒：
- Krea 2 社区许可：超过规模门槛的商用需要单独签协议。
- MiniMax H3：禁止在美国、欧盟、英国、韩国本地使用，禁止蒸馏。

## 2. 镜头任务（`rtvp-shot-task/1`）

```json
{"model": "comfyui:minimax-h3-flf2v", "kind": "video", "mode": "flf2v",
 "prompt": "...", "negative": "", "width": 640, "height": 352, "seconds": 2.0, "fps": 24, "seed": 1,
 "inputs": {"first_frame": "<路径或 https URL>", "last_frame": "...", "image": "...", "references": [], "control": {}},
 "strength": 0.4, "options": {"variant": "auto", "steps": 6},
 "shot": {"name": "GCam", "render_dir": "...", "prompt_en": "...", "prompt_zh": "..."}}
```

- `kind` 和 `mode` 可以省略，系统会根据输入推断。
- 从渲染目录生成任务时（`task_from_render`），尺寸、fps、时长、首尾帧和镜头描述都取自渲染结果。
- 提示词：用户的 `prompt` 是画面内容；视频模式会在后面追加镜头运动描述（`Camera: ...`）。不写提示词时，直接用测得的镜头描述。
- `control`（深度 / 法线 / 姿态等）已经预留在格式里，目前的模型还用不上，留给之后带控制能力的模型。

## 3. 闸门、缓存、记录

在发送任何东西之前，依次检查：

1. **能力**：模型支持这个 mode；只接受 URL 的输入不能传本地文件。
2. **输入**：本地文件必须存在。通过 HTTP 接口调用时，文件还必须位于宿主的 input / output / temp 目录内。
3. **上传确认**：托管模型遇到本地图片时，必须显式传 `allow_upload=true`（命令行用 `--allow-upload`），否则返回 `needs_confirmation`，并列出会被上传的文件。
4. **单次预算**：预估费用大于 0 时，必须给出不低于预估值的 `max_cost_usd`（命令行用 `--max-cost`，环境变量 `RTVP_MAX_COST_USD`）。
5. **账户额度**（M4）：今日和本月已用金额加上本次预估，不能超过上限，否则返回 `budget_exceeded`。
6. **可用性**：API key 已设置；ComfyUI 能连上，节点和模型都在。

**缓存最先检查**：命中缓存的结果直接返回，不需要上传确认，也不花钱，所以不经过上面的闸门。

**账户额度和台账**（M4，`rt_vp/gen/budget.py`）：
- **上限**：写在 `<output>/rtvp_gen/budget.json`，格式 `{"daily_usd", "monthly_usd"}`；0 或不写表示不限。环境变量 `RTVP_BUDGET_DAILY_USD` / `RTVP_BUDGET_MONTHLY_USD` 优先。**只能由用户修改**（`rtvp.py budget --daily 2 --monthly 20`）；HTTP 和 MCP 只能读取（`GET /rt_3d_vp/gen/budget`、`rt_gen_budget`）。
- **台账**：`<output>/rtvp_gen/ledger.jsonl`，只追加不修改。付费请求发出前先记一笔“预留”（在文件锁内重新核对额度，所以几个请求同时发也不会一起超额），结束后再记“结算”。结算金额用服务方返回的实际费用；没有返回时就用标价预估。
- **统计**：还没结算的预留也按预估计入已用金额。
- **查看**：`rtvp.py budget` 显示今日 / 本月已用、上限、剩余，以及最近的付费请求和服务方 id。

**缓存**：结果目录是 `<output>/rtvp_gen/<镜头>_<模型>_<内容哈希>/`。哈希由三部分算出：任务本身、输入文件的**字节内容**（与路径无关）、模型版本。相同的请求会直接返回已有结果；`force` 会重新生成。

**记录**：每个结果目录里有：
- `task.json`；
- `generation.json`：模型、层级、许可证提醒、输入文件的 sha256、是否上传过、预估费用、服务方返回的 id、耗时、各输出文件的 sha256。上传的 data URI 在记录里会被截短。

## 4. 用法

命令行：

```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py models
```

```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py generate 场景或工作流.json --shot Cam1 --model comfyui:krea2-turbo --mode i2i --strength 0.35 --prompt "写实棚拍静物，..."
```

```bash
venv/bin/python custom_nodes/RT_3D_VP_Studio/rtvp.py generate --from-render output/rtvp_renders/xxx --model comfyui:minimax-h3-flf2v --mode flf2v --seconds 2
```

**推荐流程（保持风格一致的视频）**：

1. 渲染镜头；
2. 用 `krea2-turbo` 对**第一帧和最后一帧**分别做图生图，`strength` 取 0.3–0.4，用同一段提示词；
3. 把这两张图作为 `first_frame` / `last_frame` 交给 `minimax-h3-flf2v`。

渲染场景的构图和镜头运动都会保留下来。

HTTP 接口（两种宿主都有）：
- `GET /rt_3d_vp/gen/models[?check=1]`
- `POST /rt_3d_vp/gen/submit {task | from_render, allow_upload, max_cost_usd, force, wait}`
- `GET /rt_3d_vp/gen/job?id=`
- 独立工作室的渲染：`POST /rt_3d_vp/standalone/render {..., wait}`，带 `wait` 时超时返回 `{status: running, job_id}`，再用 `GET /rt_3d_vp/standalone/render_job?id=` 查询；不带 `wait` 时一直等到渲染完（工作室页面、`rt_ctl.py render` 用这种）
- `GET /rt_3d_vp/gen/budget`（只读）

MCP 工具：
- `rt_list_gen_models`
- `rt_generate`：常用写法是先 `rt_render_shot`，再把它的 `out_dir` 作为 `render_dir` 传入。
- `rt_gen_job`
- `rt_gen_budget`（只读）

MCP 客户端对单次调用有 60 秒超时，超时后连任务编号也拿不到。所以 `rt_generate` 和 `rt_render_shot` 最多等 45 秒（环境变量 `RTVP_MCP_MAX_WAIT`，上限 50），没做完就返回 `status: running` 和 `job_id`，任务在后台继续跑。之后用 `rt_gen_job` 或 `rt_render_shot(job_id=...)` 轮询。

遇到 `needs_confirmation` 时，Agent 必须先问用户，再决定是否带上 `allow_upload` / `max_cost_usd` 重试。

## 5. 实测（2026-11-22，RTX 4090，本机 ComfyUI 0.37）

| 任务 | 结果 |
|---|---|
| Krea2 图生图 768×432 | 首次 184 秒（含加载模型），之后约 2 秒/张。`strength` 0.35 时布局几乎不变，0.5 时物体开始移位，0.55 加上只写主体的提示词时构图会丢失 |
| H3 首尾帧视频 640×352、2 秒（56 帧，带 AAC 音频），QuantFunc int4 | 301 秒（含加载 32B 文本编码器）；环绕运动连贯，首尾帧对得上 |
| `tests/gen/gen_check.py` | 45 项全部通过：任务校验、mock、缓存、闸门、假 Agnes 服务器上的请求和响应格式、节点图对照实时 `/object_info`、HTTP 和 MCP 端到端 |

**Agnes 实测**（2026-11-22）：文生图 1024×576 请求，20.6 秒返回，请求格式被正常接受；返回尺寸是 1312×736 RGBA，因此增加了上面的尺寸处理。Agnes 的图生图和视频还没有真实调用过。密钥建议放在 `~/.config/rtvp/keys.env`（权限 600）。从 0.8.2 起两个宿主启动时都会自动读取它，不用先 `source`；规则见 `rt_vp/keys.py`（环境里已有的变量优先，只接受像密钥的变量名，日志只报名字）。

**fal 实测**：还没有真实调用过，因为没有 `FAL_KEY`。请求格式和队列流程按 2026-11 的官方文档和 fal-client 1.0.3 源码实现，并用本地假服务器测过（`tests/gen/m4_checks.py`）。

## 6. 之后（M5 起）

- 用 fal 的账单接口（`/v1/models/billing-events?request_id=`，需要有账单权限的 key）自动核对实际扣费。
- 深度 / 姿态控制模型（如 LTX-2.5 + IC-LoRA）。
- SeedVR2 超分。
- 按 Shot Edit 时间线拼接多个镜头。
- 审片时对照 probe 检查生成结果。
- 工作室里的生成面板。
