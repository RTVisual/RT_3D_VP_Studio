<p align="center"><b>English</b> · <a href="TUTORIAL_AGENT.zh-CN.md">简体中文</a> · <a href="TUTORIAL_AGENT.ja.md">日本語</a></p>

# Basic tutorial: build a scene with an agent

No modeling by hand. Just by talking to an agent, go from an empty scene to a stone niche with a fountain and a 5-second shot, then circle something on the picture to have it changed.

This is a real conversation, translated from Chinese. **You** is what the user said, in full; the **Agent** replies keep the main points and leave out what is not relevant here. The agent was Claude Code; you can say the same things to Codex or Antigravity.

## Before you start

1. Connect the agent to RTVP. You only do this once. In the plugin folder, run:

   Windows:

   ```shell
   .venv\Scripts\python tools\setup_agent_hosts.py --claude
   ```

   macOS / Linux:

   ```shell
   .venv/bin/python tools/setup_agent_hosts.py --claude
   ```

   For Codex or Antigravity, replace `--claude` with `--codex` or `--antigravity`. Restart the agent afterwards.
2. Start the standalone studio and open it in your browser. When the top bar shows <img src="media/tutorial/en/a-link.png" height="22" align="absmiddle" alt="Agent channel connected">, you are ready.

Put the studio and the agent's chat side by side: every change the agent makes shows up in the studio right away.

## Step 1: create an empty scene

> **You**: Create a new empty scene

> **Agent**: The empty scene is ready. It only has the reference grid: no camera, lights or objects. Your previous project was saved first. The new one is called `untitled` for now and is not saved to a file yet; give me a name if you want to keep it.

Tool the agent used: `rt_project`

## Step 2: describe the scene you want

> **You**: Please use Three.js to build a "3D digital restoration of Yuanmingyuan (the Old Summer Palace)" scene. Requirements:
>
> 1. A 3D garden scene with lakes, paths, vegetation, pavilions and the group of Western-style buildings.
> 2. Focus on buildings such as Haiyantang, Dashuifa and Guanshuifa, with a fair amount of detail.
> 3. Add sky, lighting, shadows, fog and moving water.

> **Agent**: I will build this directly in the current empty scene. First I will check the manual for modeling, terrain, water and scene modules, then decide how to put it together.

> **You**: Just make any simple model to give the idea

> **Agent**: OK, let's simplify: one small Dashuifa stone niche with a fountain pool, plus grass, sky, sunlight, light fog and a camera.

After building the model, the agent looked at preview images from four angles and found problems on its own:

> **Agent**: The shape is recognizable, but the pediment and the two basins are floating, so I will lower them. I will set up the environment, sunlight and camera at the same time.

> **Agent**: I used the wrong parameter name for the sun and got a point light. I will change it to a directional light, then switch the studio view to this camera.

> **Agent**: A simplified Dashuifa is ready. You can see it in the studio, with the view switched to the camera `Cam1`. The scene has the stone niche with its arch and columns, a fountain pool, grass, 40 trees, sky, sunlight with shadows, and light fog.
>
> This is only a sketch: there is no Haiyantang, Guanshuifa, lake, path or Chinese pavilion; the water and the fountain do not move; and the shape follows a general impression, not a historical restoration.

Tools the agent used: `rt_apply_stage_ops` (model, trees, sky, lights, camera), `rt_capture_preview`

**Takeaway**: you can change your mind at any time. If you want something simpler halfway through, just say so; there is no need to start over.

## Step 3: make the camera move

> **You**: Add some simple camera movement

> **Agent**: I will make a 5-second arc: it starts low on the left, close to the fountain, rises as it circles, and ends on the right where the whole niche is visible, always facing the niche.

The agent first rendered the first, middle and last frames to check:

> **Agent**: The three frames are identical, so the camera did not move. The curve is in fact attached. Most likely I rendered right after the change and got the scene from before it. Rendering again will confirm this.

> **Agent**: The camera move is in. The first, middle and last frames are framed well and nothing clips through anything. To see the full move, press play in the studio. The orange line is the camera path, and you can drag its control points.

Tools the agent used: `rt_apply_stage_ops` (look-at point, camera, path curve), `rt_render_shot` (`frames=first,mid,last`)

See it yourself: click <img src="media/tutorial/en/start.png" height="34" align="absmiddle" alt="Jump to start"> to go back to the beginning, then <img src="media/tutorial/en/play.png" height="34" align="absmiddle" alt="Play">.

**Takeaway**: render three frames first, and the whole shot only when they look right. It saves time. If the picture has not changed after an edit, ask the agent to render again.

## Step 4: send the preview to the monitor

> **You**: Preview the shot and send it to the monitor

> **Agent**: The full preview video is rendered and sent to the monitor: 120 frames, 5 seconds, draft quality, 960×540. The monitor is not open yet; click "Open monitor" at the top right of the studio to see the video.

> **You**: Open the monitor

> **Agent**: The monitor is open and playing the preview. Thumbnails are at the bottom: the leftmost one is this video, next to the three frames and preview images from before.

You can also click <img src="media/tutorial/en/top-monitor.png" height="36" align="absmiddle" alt="Open monitor"> at the top right of the studio yourself.

Tool the agent used: `rt_render_shot`. Rendered results appear in the monitor automatically.

## Step 5: circle what you want changed

It is hard to say in words which tree you mean, so circle it on the picture:

1. Click a thumbnail at the bottom of the monitor to choose the picture.
2. Click <img src="media/tutorial/en/a-pen.png" height="34" align="absmiddle" alt="Brush"> and circle the part you want changed.
3. Write a sentence in the box at the very bottom, check that <img src="media/tutorial/en/a-claude.png" height="31" align="absmiddle" alt="Claude"> is selected on the right, then press Enter or click <img src="media/tutorial/en/a-send.png" height="42" align="absmiddle" alt="Send">. A green dot before the name means the agent is online.

> **You** (in the monitor): Remove the trees at the back inside the red circle
>
> <img src="media/tutorial/en/a-circle.png" height="90" align="absmiddle" alt="The two trees in the red circle">

> **Agent**: I got your feedback from the monitor. The red circle holds two trees at the back left. The whole grove is one object, so a single tree cannot simply be deleted; I will first work out which two are inside the circle.

> **Agent**: The two trees in the red circle are gone. The other trees and the camera move are unchanged. A new full preview is in the monitor. The original grove data is kept, so to undo this just say "put the trees back".
>
> <img src="media/tutorial/en/a-circle-after.png" height="90" align="absmiddle" alt="After removing the two trees">

Tools the agent used: `rt_get_review_feedback` (reads the text and where the circle is), `rt_apply_stage_ops`, `rt_render_shot`

With Claude Code, the agent starts working as soon as you send from the monitor. With other agents, if nothing happens, say "check the feedback" in the chat.

The monitor has these tools too:

| Tool | What it is for |
|---|---|
| <img src="media/tutorial/en/a-pen.png" height="34" align="absmiddle" alt="Brush"> | Draw freely |
| <img src="media/tutorial/en/a-cam.png" height="34" align="absmiddle" alt="Shot"> | Draw a camera path |
| <img src="media/tutorial/en/a-select.png" height="34" align="absmiddle" alt="Select"> | Circle an object or an area |
| <img src="media/tutorial/en/a-arrow.png" height="34" align="absmiddle" alt="Arrow"> | Show the direction of a movement |
| <img src="media/tutorial/en/a-view.png" height="34" align="absmiddle" alt="View"> | Back to normal viewing, where you can play the video |

When you are done, click "Back to Studio" at the top right to return to the 3D view.

## Things you can say

| Goal | Say something like |
|---|---|
| Look at the scene | What is in the scene right now? |
| Add something | Put a standing character next to the fountain |
| Change the light | Make it dusk, with warmer light |
| Change the shot | Slow the camera down and end in front of the niche |
| Check the result | Render the first, middle and last frames for me |
| Make the final | Render the whole video in film quality |
| Go back | Undo the last change |
| Save | Save the project as fountain |

## Tips

- **One thing at a time.** Look at the result before asking for the next change.
- **Say where and how big**, for example "at the back left" or "about 3 meters tall". If words are not enough, circle it in the monitor.
- **Ask what is missing.** Agents simplify; "what did you leave out?" makes it clear.
- **Rendering runs on your own computer and costs nothing.** The agent asks first before uploading images or using a paid model.

## Next

- [Basic tutorial: standalone studio](TUTORIAL_STANDALONE.md): build a scene by hand
- [Basic tutorial: ComfyUI](TUTORIAL_COMFYUI.md): bring the scene into ComfyUI
- [Agent setup in detail](AGENT_HOSTS.md) (in Chinese)
