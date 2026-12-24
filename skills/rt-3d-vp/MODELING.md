# 建模：有哪些工具、各自的能力和限制（0.9.3）

用什么由你决定。下面不排名次，也不是固定步骤；可以只用一种、混着用，或者完全自己写（任何语言、任何程序，只要最后有一个模型文件）。不限于这台电脑上有的东西。
RTVP 负责四件事：收模型、记尺寸、查错、放进场景。`rt_library`（`kind:"any"`）能列出候选素材、代码和流程，用不用你定。

先问用户再做的只有四样：上传他们的图片、花钱、下载大模型、安装节点包或程序。返回里出现 `needs_confirmation` 时同样先问，用户同意后再带上对应的字段重发。

## 1. 交接口：一个 op，任何来源

`{"action":"build_model","name":"…","backend":"…","code":"…"}`

- `file`：任何工具做好的模型（完整路径或 input/ 里的文件）。glTF / GLB 直接收；`.obj .fbx .stl .ply .usd* .abc .blend` 要这台电脑有 Blender。
  朝向和单位用 `up`（文件里朝上的轴，默认 `y`）、`front`（朝前的轴）、`scale`（毫米文件写 0.001）或 `height`（做成多少米高）说明，`ground:false` 不落到地面。
- `code_file`：程序写成文件，传完整路径，不必把正文再发一遍。
- `edits`：`[{"old":"…","new":"…"}]`，只改素材库里这个模型的程序（或 `code_file`）的几行；`old` 必须正好出现一次。
- `place:false` 只入库，`preview:false` 不要四视图，`license` / `made_from` 写明来源（别人的模型要写，默认记为“not stated”）。
- 做好的模型都在素材库里：以后 `place_asset` 直接放，`part("名字")`（Blender）、`kit.part('code:名字')`（kit）当零件用。

## 2. 工具

| `backend` | 能做 | 不能做 / 要注意 | 一般用时 |
|---|---|---|---|
| `kit`（JavaScript） | 盒、柱、车削、挤出、管、轮、石、树拼成的物件；THREE 的全部几何 | 没有布尔、圆角；材质是预设 | 1 秒内 |
| `bob`（Bob 脚本） | 有准确尺寸的硬物：布尔、圆角、螺纹；每个零件报封闭性、体积、警告 | 软的、有机的形状；用户要自己装 | 1–3 秒 |
| `sand3d`（Python） | 布尔、圆角、放样、扫掠；有关节的机构；草、苔、树、水、石 | 不做布料、雕刻、骨骼蒙皮；上限 180 秒 | 几秒到几十秒 |
| `blender`（Python，bpy） | Blender 的全部：布料和物理模拟、毛发、雕刻、几何节点、蒙皮、表情、动画、程序材质烘焙；读各种格式 | 要装 Blender；复杂程序慢；超过 25 秒先回“还在做”，同一个 op 再发一次接着等 | 5–60 秒 |
| `human`（JSON 规格） | 比例正确的人体：骨骼、表情、尺寸（Google GNM） | 统计模型，不能做成某个真人；没有衣服、头发；第一次下载 135 MB | 5–10 秒 |
| `comfyui`（API 格式流程） | ComfyUI 能跑的一切：图片 / 文字生成 3D、多视图、人体重建、自动绑骨、贴图……新模型、新节点包不用改 RTVP | 背面和细节是猜的，尺寸要自己给；拓扑较乱；有的流程收费 | 看模型，几十秒到几分钟 |
| `file` | 你用别的办法做出来的任何模型 | 程序不在素材库里，下次改要自己留着 | 1 秒左右 |

不经过 `build_model` 的：
- 参考图 → 场景：`set_reference_image`、`calibrate_camera`、`place_from_image`、`build_scene`、`compare_reference`：从一张图定机位，按图里的位置和大小摆物体。
- 现成的：`place_asset`（素材库和联网的 CC0 模型）、`spawn_character`（内置角色，带动作）、`simulate_crowd`、`add_scene_module`（动物、海、地形、特效）、`rt_import_blend`（整个 .blend 场景）。
- 你自己：能算就直接写出网格（例如用 numpy 写 .obj 或 .glb），交给 `file`。

这台电脑装了哪些：`rt_doctor` 的“建模”。没装的也可以用，只是安装前要问用户。

## 3. 尺寸规格 `spec`：一份尺寸，各工具共用

任何东西都可以先写一份：`"spec":{"name":"cart","size":[宽,高,深],"wheel":{"d":0.9},"points":{"axle":[0,0.45,0]}}`，之后写 `"spec":"cart"` 就行。内容自由，只有三个名字有含义：
- `name`：存起来，以后按名字用；
- `size`：整体的宽、高、深（米），做完返回 `size_error`（做出来的减去要求的，单独做零件时不用管它）；
- `points`：关键点，按舞台的轴写（Y 朝上、+Z 朝前），各工具里自动换成它自己的轴。

程序里：`kit` / `sand3d` / `blender` 有 `spec`（没给就是空），`bob` 有 `s_wheel_d`、`s_axle` 这样的名字。人的尺寸由 GNM 提供：带 `"human":"<底模名或规格>"`，各工具都读得到关节、围度、轮廓（`human.at('waist')`、`human.girth(…)`、`human.outline('waist', gap=0.01)`），衣服、头盔、腰带可以按它做。用不用 GNM 你定。

## 4. 代码可以留着用

- 程序里 `use("名字")`：`sand3d` / `blender` 读 `.py`，`kit` 读 `.js`（正文以 `return {…}` 结束）。先找素材库的 `code/`，再找插件自带的。
- 自带的：`basics`（建网格、纯色材质）、`cloth`（织物材质、布料模拟、包边、还原到骨骼初始姿势）、`people`（衣服裁片、头发、按世界方向摆骨骼、手握柄）。
- 查看：`rt_library` `{"action":"search","kind":"code"}` 返回说明、函数和文件位置。留下你写得好的：`{"action":"save","kind":"code","name":"…","file":"/路径/x.py"}`，流程同样 `kind:"workflow"`。
- Blender 程序里 `remember([影响结果的数据], make)`：长的模拟只算一次，数据没变就直接取（`cloth.drape` 已经这样做）；`load("/路径/x.fbx")` 读入任何模型。

## 5. 先看数字，再看图

`build_model` 返回 `mesh`：`size`、`lowest`（最低点，应接近 0）、`triangles`，有问题时才出现：`open`（没封闭的边数，布、头发、薄片本来就有）、`flipped`（反面，画面上会缺一块）、`floating`（没碰到任何东西的零件和它的距离）、`inside`（零件插进另一个零件里的比例，插接的地方本来就有）、`empty`（面积为零的面）。带骨骼的模型量的是初始姿势（`pose:"rest"`），不是摆好之后的。Blender 做的人还有 `warnings`：多少点在身体里，哪根手指、肘、膝弯反了。这些是提示，是不是错由你判断。
`compare_reference` 加 `"object":"名字"`，再加 `"bbox":[左,上,右,下]`（从参考图读出来的 0–1）或 `"mask":"黑白图"`，返回 `box_error`、`overlap`（1 是轮廓完全重合）。
数字对了再看一张图。只要数字时用 `preview:false`。

## 6. ComfyUI：本机、别的电脑、在线

- `code` 是 API 格式的流程，或 `{"workflow":"<存过的名字或流程>","set":{"6.text":"…","10.image":"/路径/图.png"}}`：`set` 按节点号或标题改输入，图片自动传过去。流程里要有保存 3D 的节点（如 `SaveGLB`），RTVP 取它的结果，再按 `up` / `front` / `height` 摆正。
- `comfy_url` 指定哪台 ComfyUI（不写就用 `RTVP_COMFY_ENGINE_URL`，再不行用本机 8188）。传图到别的机器要 `allow_upload:true`，收费节点要 `allow_paid:true`，都要先问用户。
- 找流程：`rt_library` `kind:"workflow"` 列出存过的和那台 ComfyUI 带的官方模板（标出收费的）；官方模板是界面格式，要在 ComfyUI 里“导出（API）”，或用 comfy-cli 的工具转换。社区节点包在 ComfyUI-Manager 的列表里，3D 方面有绑骨、拆件、贴图、重拓扑等，装之前问用户。
