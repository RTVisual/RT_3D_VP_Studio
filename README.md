<p align="center"><b>English</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a></p>

https://github.com/user-attachments/assets/525e879b-edf9-48de-8423-e6c952e1eee3

<sub>Third-party scenes in the demo: [Shiomi Pier](https://github.com/shubhu121/shiomi-pier) (shubhu121, MIT) and [Codevember 2026 · 19](https://mrdoob.github.io/codevember-2026/19/) (mrdoob, MIT). All other scenes were made by the author.</sub>

<div align="center">

# RT 3D VP Studio

**A 3D virtual production studio between code video and AI agents: import a three.js scene JSON or scene code, adjust it, then hand it to an agent to revise or render.**<br>
**Agents build the set, place the cameras and render the passes; you can take over and fine-tune at any time. Or connect ComfyUI, refine the camera moves, and send the passes to video generation models.**

[![version](https://img.shields.io/badge/version-0.9.4-2ea44f)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-AGPL--3.0%20%2B%20commercial-blue)](LICENSE)
[![python](https://img.shields.io/badge/python-3.10%2B-3776ab?logo=python&logoColor=white)](pyproject.toml)
[![three.js](https://img.shields.io/badge/three.js-r187-000000?logo=threedotjs&logoColor=white)](THIRD_PARTY_NOTICES.md)
[![ComfyUI](https://img.shields.io/badge/ComfyUI-custom%20node-8a2be2)](#comfyui-integration-passes-for-video-models)
[![MCP](https://img.shields.io/badge/MCP-24%20tools-ff6b35)](#agent--mcp)

[Overview](#overview) · [Tutorials](#tutorials) · [Features](#features) · [MCP](#rt-3d-vp-studio--mcp) · [Architecture](#architecture) · [Workflow](#workflow) · [Install](#install) · [License](#license-and-disclaimer)

</div>

---

## Overview

RT 3D VP Studio is a **lightweight 3D application built on three.js**, designed for three things:

- **Code video**: scenes, shots and animation are JSON data and code, so scripts can generate them, version control can track them, and they render in batches.
- **Driven by AI agents**: Claude Code, Codex and Antigravity build scenes, set up cameras, render and generate video directly through MCP.
- **Connected to video models**: the conditioning passes go to video generation models through ComfyUI or a video generation platform.

It is not a black box that the AI works in out of sight. The same scene can be opened in the editor at any time: **you drag cameras, edit keyframes and cut shots yourself**, and the agent reads your changes on its next step; comments and annotations reach it through the RT Monitor. You stay in control.

> In short: **the agent does the legwork, you make the directing decisions.**

---

## Tutorials

Step-by-step basic tutorials with pictures of every button. New here? Start with the first one.

| Tutorial | What you do | Steps |
|---|---|---|
| [**Standalone studio**](docs/TUTORIAL_STANDALONE.md) | Build a small scene, set up the camera and render an image; no ComfyUI needed | Create a project → add a camera, a ground and a light → add objects → layers → camera → character → mood → render → save |
| [**ComfyUI**](docs/TUTORIAL_COMFYUI.md) | Bring that scene into ComfyUI, add a camera move and render | Bring the scene over → take over editing → Camera Control → Shot Edit → choose a move → render |
| [**Build a scene with an agent**](docs/TUTORIAL_AGENT.md) | Build, shoot and revise just by talking, with a real conversation | Connect the agent → empty scene → describe the scene → camera move → preview in the monitor → circle and revise |

---

## Features

### A complete three.js 3D application

| Area | What it covers |
|---|---|
| Scene | Primitives (cube, sphere, cylinder, Grid plane…), lights, rigged characters, FBX / GLB / OBJ, 3D Gaussian splats (Spark), particles (fire, smoke, rain, snow…), terrain / room / street generators, scattering, scene modules (ocean, volumetric clouds, lens flare) |
| Modeling | **Code modeling** (`build_model`): the agent writes JavaScript against a parts library, the model is built in an isolated worker and returns a four-view preview to check itself; finished models go into the asset library for reuse. Optional **sand3d** backend (Python CAD: boolean cuts, fillets, lofts, gears and threads, plus natural forms such as grass, trees and rocks; installed separately) |
| Animation | Keyframes, path curves, math curves, audio-driven curves, crowd motion (follow path / wander / flock, with avoidance) |
| Camera | Focal length, focus, Dutch angle, `look_at` aiming; procedural camera-move presets: dolly, orbit, pan, crane, follow, dolly zoom, handheld shake, over-the-shoulder and more |
| Rendering | Quality `draft` → `film`, tone mapping (Neutral / AgX / ACES), AO, soft shadows, depth of field, motion blur; optional path tracing |
| Assets | On-demand CC0 asset library (Poly Haven, ambientCG, Kenney, Quaternius and more), HDRI environments, PBR material presets |
| Import | three.js scene JSON (editor export, `Object3D.toJSON()`) together with lights, background and environment maps; Blender scenes (`.blend`) with materials, animation, cameras and lights |

### Render straight from the standalone studio

No ComfyUI needed to render. The studio's "Render shot", MCP `rt_render_shot` and the command line `rtvp.py render` share one renderer, and the results match ComfyUI's 🎬Shots out.

- Each shot outputs PNG sequences for every pass, an MP4, camera data and a shot sheet; `shot='all'` renders the whole edit with a cut list.
- Render the first, middle and last frames first (`frames='first,mid,last'`) to check, then the full shot.
- Output is filed by `project / camera`, and every version of a shot (including ComfyUI renders and generated results) can be compared side by side in `compare.html`.

### Real-time LUTs: what you see is what you render

- The camera view in the viewport shows the render quality: color mode, exposure, the post-processing chain, LUT and AO all apply live, and editor helpers are hidden.
- Built-in film and style LUTs (such as `kodak2383`, `portra400`, `teal_orange`); film LUTs replace tone mapping.
- Your own `.cube` / `.3dl` files can be imported directly; the viewport shows the result immediately and renders use the same LUT.

### 3D virtual production studio + 3D director's desk

- **Multi-camera + Shot Edit tracks**: one track per camera, clips butt end to end, with Imp Cam baked copies and Mix within the same camera.
- **Shot sheets**: every shot exports a structured description (Shot Spec: subject, shot size, motion, prompts in Chinese and English, regional prompts, 2D trajectories).
- **Build from a reference image**: give it an image, calibrate the camera, place objects from their bounding boxes, then compare and correct.
- **Stage audio tracks**: put audio on the timeline; it plays and exports together with the picture.

### RT Monitor: the feedback loop with your agent

- When a render or generation finishes, the result is pushed to the monitor; the chat only gets a short status.
- Ratings, keep / reject, tags, written notes, A/B split comparison.
- Annotation brushes: freehand, camera curve, region select, motion arrow. Strokes reach the agent as normalized coordinates, so it can read "move the camera along this line" or "move this object to the right".
- Messages can be addressed to Claude Code, Codex or Antigravity. Claude Code is woken up as soon as a message arrives; Codex and Antigravity read it on their next turn.
- Each workflow has its own monitor and folder (`output/rt_review/<workflow>/`), and every action is logged.

### ComfyUI integration: passes for video models

As a ComfyUI custom node, **🏛️3D Stage → 🎬Shots out** outputs the **exact conditioning data** video models need in one go, all as standard ComfyUI IMAGE / MASK that connect straight to downstream nodes:

| Output | Use |
|---|---|
| `shader` (beauty) | First / last frames, i2i / v2v reference |
| `depth` (inverse depth), `normal` | Depth / normal control |
| `color` (ID colors), `mask` (per-layer object masks) | Regional control, inpainting |
| `pose` (OpenPose) | Character motion control |
| `camera_data` | Camera matrices (OpenCV / OpenGL), RealEstate10K, Plücker embeddings (🎞️Camera Export) |
| `shot_prompt` | Shot description and prompts (📝Shot Spec) |
| `audio_out` | Audio mixed over the stage frame range |

<details>
<summary><b>All nodes</b></summary>

| Node | Purpose |
|---|---|
| 🏛️3D Stage | Real-time 3D stage: build scenes, place cameras, keyframes, Shot Edit |
| 🛠️stage_edit | Non-destructively trim the upstream scene, lights and cameras |
| 🎬Shots out | Single-frame and sequence passes per camera group, plus `camera_data` and `shot_prompt` |
| 🎞️Camera Export | `camera_data` → matrix JSON, RealEstate10K txt, Plücker embeddings |
| 📝Shot Spec | Structured shot description, prompts in Chinese and English, regional prompts, 2D trajectories, OpenPose keypoints |
| 🎥Camera Control · 📈Curves · Audio Curve | Procedural camera moves, math curves, audio-driven curves |
| 📹Camera Solver | Reference video → camera track (2D estimate, or optional VGGT 6DoF + point cloud) |
| ⏱️time set · Group Switch · Select Case · Pass Through | Timing parameters and flow utilities |

</details>

---

## RT 3D VP Studio + MCP

### Efficiency

- **Many edits per call**: `rt_apply_stage_ops` takes a list of operations; `rt_validate_ops` checks parameters first; `upsert_*` can run repeatedly; objects that are not found return `skipped` with a reason instead of stopping the batch.
- **Fewer tokens**: `rt_inspect_stage` returns a compact view by default (counts + one line per object), with details on request via `query` / `ids`; Codex can use the lite profile that exposes only 15 core tools.
- **See changes at once**: a real-time WebGL viewport, no waiting for offline renders; render the first / middle / last frames, confirm, then render the full shot.
- **Long jobs don't block the chat**: renders and generations that take more than 45 seconds return a `job_id` to poll.
- **Check before rendering**: `rt_lint_stage` finds duplicate ids, missing lights, shots beyond the timeline and similar problems.

### Seamless with ComfyUI

- **One editor**: the ComfyUI node embeds the same editor as the standalone studio, with the same interface and agent operations; MCP connects to whichever side is open.
- **One-click round trip**: the studio's "Open ComfyUI" exports the scene as a workflow (3D Stage → Shots out) and loads it in a new tab; `rtvp.py import` saves a workflow back as a project.
- **One project, edited from both sides in turn**: both sides edit the same project file; only one side can write at a time, and the other is read-only and follows along.
- **Passes go straight into models**: Shots out outputs standard ComfyUI types, so ControlNet and video model nodes need no conversion.
- **Generation runs on your ComfyUI**: local models (Krea2, MiniMax H3) run in your own ComfyUI; the standalone studio can start it with one click.
- **Results in one place**: renders and generated results from both sides go into the same shot folder and can be compared in `compare.html`.

### Limitations (please read before choosing it)

- **Not a DCC replacement**: no sculpting, rigging, physics simulation or node materials. Build complex models in Blender or similar tools and import them as GLB / FBX.
- **Image quality**: real-time rendering plus basic path tracing, aimed at conditioning images and reference frames; refine the final picture in ComfyUI or on a video model platform.
- **Rendering needs a browser**: Chrome / Edge and a GPU; software rendering works without a GPU but is slow.
- **An MCP call is limited to 60 seconds**: long jobs are polled.
- **A new project**: developed and tested mainly on Linux; issues about Windows / macOS are welcome. Some generation models have regional and commercial-use limits (see [`MODEL_LICENSES.md`](MODEL_LICENSES.md)).

---

## Architecture

```mermaid
flowchart LR
  A["🤖 Agent<br/>Claude Code · Codex<br/>Antigravity<br/>MCP 24 tools<br/>rt_ctl CLI"]
  M["🖥️ RT Monitor<br/>review · rate · annotate"]
  H["🏛️ Hosts (one API)<br/>Standalone studio :8199<br/>ComfyUI node :8188"]
  A ~~~ M ~~~ H
  A == build scenes · render ==> H
  H -- push results --> M
  M -- user feedback · wake --> A
  H <--> ED["three.js editor"]
  H --> HL["Headless Chrome<br/>offline rendering"]
  H --> GEN["Generation models<br/>local ComfyUI / hosted"]
```

| Layer | Details |
|---|---|
| Frontend | Native ES modules, no build step; three.js r187 (fallback r186), mainly WebGL, some features support WebGPU |
| Backend | Python 3.10+, aiohttp; ComfyUI and the standalone studio share the same server code in `rt_vp/` |
| Rendering | In the browser when a page is open, otherwise headless Chrome / Edge is started automatically; ffmpeg builds the MP4 |
| Data | Scenes are JSON (`SCENE_SCHEMA.md`); a project is a `.rtvp.json` file plus a project folder (input / output / previews) |
| Operations | `web/ops.schema.json` is the single definition of agent operations; see `AGENT_REFERENCE.md` |

### Third-party components

All are shipped with the repository or downloaded by `download_vendor.py` pinned to npm checksums (sha512 / sha256), and can run offline. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

| Component | Use | License |
|---|---|---|
| three.js r186.1 / r187.0 | 3D engine | MIT |
| three-gpu-pathtracer · three-mesh-bvh | Path tracing, acceleration structures | MIT |
| Spark · radix (World Labs) | 3D Gaussian splatting | MIT |
| postprocessing | Post-processing chain | zlib |
| N8AO | Ambient occlusion | CC0 |
| three.quarks | Particles | MIT |
| Quaternius Universal Animation Library | Built-in character | CC0 |

Python dependencies: `numpy`, `Pillow`, `aiohttp` (all included with ComfyUI). External programs: Chrome / Chromium / Edge (headless rendering), ffmpeg (MP4).

Optional: [sand3d](https://github.com/Sandflow-ai/sand3d) (code modeling backend, Apache-2.0, installed separately and run in its own Python) and VGGT (camera solving, see Install below).

---

## Workflow

```mermaid
flowchart LR
  A["① Describe the shot<br/>(chat or reference image)"] --> B["② Agent builds the set<br/>cameras, moves"]
  B --> C["③ First / middle / last frame preview"]
  C --> D{"④ You review<br/>monitor / editor"}
  D -- annotate, draw, edit by hand --> B
  D -- approved --> E["⑤ Render full passes<br/>beauty · depth · mask · pose …"]
  E --> F["⑥ Generate video<br/>i2i first/last frames → flf2v"]
  F --> G["⑦ Assemble film.mp4"]
```

1. **Describe**: tell the agent what you want, or give it a reference image.
2. **Build**: the agent calls `rt_apply_stage_ops` to place objects, lights and cameras, and `rt_lint_stage` to check the stage.
3. **Single frames first**: only the first, middle and last frames are rendered for you to see, so no time is wasted on a full shot.
4. **Review**: rate, annotate and draw in the RT Monitor, or open the editor and change things yourself, then hand it back to the agent.
5. **Render passes**: `rt_render_shot` or ComfyUI's 🎬Shots out renders the full multi-pass sequences.
6. **Generate**: `rt_generate` calls local ComfyUI or hosted models: image-to-image for the first and last frames, then first/last-frame to video.
7. **Assemble**: `rt_stitch_film` joins the latest video of each shot in order into `film.mp4`; every version of a shot can be compared in `compare.html`.

Get started in 10 minutes: [`docs/QUICKSTART.md`](docs/QUICKSTART.md).

---

## Install

You need **Git**, **Python 3.10+** (when installing from python.org, tick “Add to PATH”) and **Chrome or Edge** (the Edge that comes with Windows is fine). For MP4 output you also need ffmpeg; without it you get PNG sequences only. The plugin folder can live on **any drive, in any folder**. The first start downloads three.js and other dependencies from npm, so it needs an internet connection.

Each step below is given for Windows (PowerShell) and macOS / Linux. There is no need to activate the virtual environment: the commands use the full path inside `.venv`.

### Download and create the environment

Windows:

```shell
git clone https://github.com/RTVisual/RT_3D_VP_Studio.git
cd RT_3D_VP_Studio
python -m venv .venv
.venv\Scripts\pip install -e .
```

macOS / Linux:

```shell
git clone https://github.com/RTVisual/RT_3D_VP_Studio.git
cd RT_3D_VP_Studio
python3 -m venv .venv
.venv/bin/pip install -e .
```

`-e` means the code in this folder is used directly: `git pull` is the update. Do not move or delete the folder after installing.

### Connect to ComfyUI (optional)

Skip this step if you only use the standalone studio.

Windows:

```shell
.venv\Scripts\python rtvp.py setup "<path to your ComfyUI folder>"
```

macOS / Linux:

```shell
.venv/bin/python rtvp.py setup "<path to your ComfyUI folder>"
```

Replace `<path to your ComfyUI folder>` with the folder where your ComfyUI is (the one that contains `main.py`; for the portable build, the level containing `ComfyUI\` and `python_embeded\`), on any drive, for example `"F:\ComfyUI"` or `"~/ComfyUI"`. Keep the quotes if the path contains spaces.

`setup`:

1. records the ComfyUI location and its Python in `rtvp_config.json`;
2. creates a link to this folder at `ComfyUI/custom_nodes/RT_3D_VP_Studio` (a directory junction on Windows, no admin rights needed; a real folder already there is left alone);
3. writes the launchers `rtvp.cmd` (Windows) / `rtvp.sh`.

Then restart ComfyUI and the nodes are there. Once connected, the studio keeps its projects and outputs in ComfyUI's `input`, `output` and `user` folders; projects made before in `~/rtvp_data` can be opened with the studio's “Open → Browse…”.

### Start the studio

Windows:

```shell
.venv\Scripts\rtvp studio
```

macOS / Linux:

```shell
.venv/bin/rtvp studio
```

The browser opens `http://127.0.0.1:8199/studio`. Keep this window open: closing it stops the studio. If you connected ComfyUI, you can also double-click `rtvp.cmd` (or run `./rtvp.sh`). To check the environment: `.venv\Scripts\rtvp doctor --render` (macOS / Linux: `.venv/bin/rtvp doctor --render`).

The first start needs the internet: a few front-end libraries (used by post effects and the finished-look preview, AO, particles and Gaussian splats) are not in git. The studio downloads them from npm when it starts, checks them against pinned hashes and prints the result in its window. If the download fails, the page says so and those features do not work. To retry, optionally through an npm mirror:

Windows:

```bat
set RTVP_NPM_REGISTRY=https://registry.npmmirror.com
.venv\Scripts\python download_vendor.py
```

macOS / Linux:

```shell
RTVP_NPM_REGISTRY=https://registry.npmmirror.com .venv/bin/python download_vendor.py
```

A mirror cannot change what gets installed: every file is still checked against the pinned hashes and refused if it differs.

<details>
<summary><b>More install options and notes</b></summary>

- **No virtual environment, using the portable ComfyUI's Python**: `"<portable ComfyUI folder>\python_embeded\python.exe" rtvp.py setup` (no folder = the ComfyUI this Python belongs to), then start with `rtvp.cmd`.
- **Clone directly into `ComfyUI/custom_nodes`**: works without `setup`.
- Run `setup` again after changing ComfyUI or moving the plugin folder; after `git pull` both sides use the new code.
- Any Python can run `rtvp.py`: without aiohttp / numpy / Pillow it switches to the recorded ComfyUI Python.
- Without ComfyUI, projects and outputs live in `~/rtvp_data` (on Windows `C:\Users\<user>\rtvp_data`); see [`STANDALONE.md`](STANDALONE.md).
- `rtvp_config.json` and the launchers belong to this computer only and are not tracked by git.

</details>

### Agent / MCP

Windows:

```shell
.venv\Scripts\python tools\setup_agent_hosts.py --codex
```

macOS / Linux:

```shell
.venv/bin/python tools/setup_agent_hosts.py --codex
```

Replace `--codex` with `--claude`, `--antigravity` or `--all` as needed; the script checks the MCP connection at the end (`--check` checks on its own). If you connected ComfyUI, run this after `setup`, so the agent and ComfyUI use the same Python. Restart the agent afterwards.

24 MCP tools; the most used are `rt_inspect_stage`, `rt_apply_stage_ops`, `rt_validate_ops`, `rt_capture_preview`, `rt_render_shot`, `rt_configure_shots_out_and_queue`, `rt_generate` and `rt_get_review_feedback`. See [`docs/AGENT_HOSTS.md`](docs/AGENT_HOSTS.md) for setting up each agent and [`AGENT_REFERENCE.md`](AGENT_REFERENCE.md) for the operations reference.

<details>
<summary><b>Optional: VGGT 3D camera solving</b></summary>

```bash
pip install --no-deps git+https://github.com/facebookresearch/vggt.git
```

Put the weights at `ComfyUI/models/vggt/model.pt` (HuggingFace `facebook/VGGT-1B`, non-commercial license; for commercial use, use `facebook/VGGT-1B-Commercial`).

</details>

---

## Documentation

The detailed documents below are currently written in Chinese.

| Document | Contents |
|---|---|
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | Get started in 10 minutes |
| [`STANDALONE.md`](STANDALONE.md) | Standalone studio, command-line rendering, quality options |
| [`AGENT_REFERENCE.md`](AGENT_REFERENCE.md) | Agent operations reference |
| [`SCENE_SCHEMA.md`](SCENE_SCHEMA.md) | Scene data conventions |
| [`docs/GENERATION.md`](docs/GENERATION.md) | Image / video generation, budgets |
| [`docs/COMFY_ROUNDTRIP.md`](docs/COMFY_ROUNDTRIP.md) | Round trips between the standalone studio and ComfyUI |
| [`CHANGELOG.md`](CHANGELOG.md) | Changelog |

---

## License and disclaimer

**License**

- Copyright (C) 2026 Li Feng. Open source under **AGPL-3.0-only**, with additional terms in [`ADDITIONAL_TERMS.md`](ADDITIONAL_TERMS.md).
- Commercial use is allowed as long as you follow the AGPL; using images and videos rendered with this software commercially does not by itself need a commercial license.
- If you do not want to follow the AGPL (closed-source modifications, embedding in a product or SaaS, a company that cannot use AGPL software), you need a commercial license; see [`COMMERCIAL.md`](COMMERCIAL.md).
- For use of the name and logo, see [`TRADEMARKS.md`](TRADEMARKS.md).
- Issues are welcome; pull requests are not accepted yet (the contributor agreement is still being prepared).

**Disclaimer**

- This software is provided "as is", without any express or implied warranty (AGPL-3.0 Sections 15 and 16). Please keep your own backups for important projects.
- **Documentation**: the documentation and instructions of this software were edited with the help of AI and are not guaranteed to be fully accurate. If they disagree with how the software behaves, the software is authoritative; please report errors in an issue.
- **Third-party models and services**: the models and hosted services used for generation (local ComfyUI models, fal, Agnes and others) have their own licenses and terms; some do not allow commercial use or use in certain regions. See [`MODEL_LICENSES.md`](MODEL_LICENSES.md) and check before use.
- **Costs**: hosted models charge per call, settled between you and the provider. This software provides daily / monthly budget limits and asks before calls, but the costs are yours.
- **Assets**: models, textures and HDRIs downloaded from the asset library keep their own licenses; assets marked `restricted` are never picked automatically. You are responsible for using downloaded content in compliance.
- **Generated content**: content generated with this software and AI models is the user's responsibility. Follow local laws and each model's usage policy, and do not use it for infringement, impersonation or misleading content.
- **Privacy**: this software has no telemetry or usage statistics. It connects to outside services only when you use the asset library, npm dependency downloads or hosted generation. Local services listen only on this machine (127.0.0.1) by default.
- This project is not affiliated with or endorsed by the Blender Foundation, Comfy Org, the three.js authors, Anthropic, OpenAI, Google or the model vendors mentioned here; their names and trademarks belong to their respective owners.

<div align="center">

**鋭唐視覚芸術株式会社** · Made with three.js · Issues welcome

</div>
