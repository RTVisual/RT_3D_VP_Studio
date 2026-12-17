<p align="center"><b>English</b> · <a href="TUTORIAL_COMFYUI.zh-CN.md">简体中文</a> · <a href="TUTORIAL_COMFYUI.ja.md">日本語</a></p>

# Basic tutorial: ComfyUI

Continue with the scene from the [standalone tutorial](TUTORIAL_STANDALONE.md): give the camera a move in ComfyUI, then render an image. Mouse only.

First [connect the plugin to ComfyUI](../README.md#connect-to-comfyui-optional) and start ComfyUI.

## Three nodes to know

| Node | What it does |
|---|---|
| 🏛️3D Stage | The 3D scene, with the same editor as the standalone studio inside |
| 🎥Camera Control | Adds a camera move, such as an orbit, a push in or a shake |
| 🎬Shots out | Renders the shot to images for the nodes after it |

On an empty part of the ComfyUI canvas, hold the middle button and drag to pan, and use the wheel to zoom.

## 1. Bring the scene over

In the standalone studio, click <img src="media/tutorial/en/top-comfy.png" height="36" align="absmiddle" alt="Open ComfyUI"> at the top right. ComfyUI opens a new workflow with 3D Stage and Shots out already connected, holding the scene you just made.

You can also add a 3D Stage yourself in ComfyUI and choose the project in the node's <img src="media/tutorial/en/c-project.png" height="32" align="absmiddle" alt="c-project">.

## 2. Take over editing

A project can be edited in only one place at a time. While the standalone studio has it open, 3D Stage shows this bar (in Chinese: "Read-only: the standalone studio is editing · click to take over"):

<img src="media/tutorial/en/c-readonly.png" height="32" align="absmiddle" alt="Read-only bar">

1. Click it. The browser asks you to confirm; click **OK**.
2. It changes to <img src="media/tutorial/en/c-editing.png" height="32" align="absmiddle" alt="Editing-here bar"> ("Editing here"), and you can edit in this node. The standalone studio becomes read-only and follows your changes.

You can connect nodes and render without taking over, but scene edits made here are not saved to the project.

## 3. Add a camera move node

1. **Right-click** an empty part of the canvas and choose <img src="media/tutorial/en/c-addnode.png" height="26" align="absmiddle" alt="Add Node"> → <img src="media/tutorial/en/c-cat.png" height="26" align="absmiddle" alt="c-cat"> → <img src="media/tutorial/en/c-cc.png" height="26" align="absmiddle" alt="c-cc">.
2. Drag the new node to the left of 3D Stage.
3. Hold the dot of <img src="media/tutorial/en/c-out.png" height="28" align="absmiddle" alt="camera_control output"> on its right side, drag to <img src="media/tutorial/en/c-in.png" height="28" align="absmiddle" alt="camera_control input"> on the left side of 3D Stage, and release.

## 4. Apply the move to a shot

**Connecting the nodes does not move the camera yet.** You choose the shot in Shot Edit.

1. Click <img src="media/tutorial/en/c-shotedit.png" height="31" align="absmiddle" alt="c-shotedit"> at the bottom of the 3D Stage editor. If you cannot see the tracks, drag the divider above them upward.
2. On the Camera1 track, click <img src="media/tutorial/en/c-plus.png" height="19" align="absmiddle" alt="c-plus"> and choose <img src="media/tutorial/en/c-plus-item.png" height="28" align="absmiddle" alt="c-plus-item">.
3. When <img src="media/tutorial/en/c-trackbtn.png" height="19" align="absmiddle" alt="CC button on the track"> appears on the track, it is connected.

## 5. Choose a move

1. On the Camera Control node, click <img src="media/tutorial/en/c-motion.png" height="32" align="absmiddle" alt="c-motion"> and choose a move, for example **impact_shake (冲击震动)**, a shake on impact.
2. Go back to 3D Stage and click <img src="media/tutorial/en/c-play.png" height="34" align="absmiddle" alt="Play"> to see it.
3. Too strong or too weak? Change `strength`. Too fast or too slow? Change `speed`.

## 6. Render an image

1. On the Shots out node, set **Camera** to **Camera1**.
2. **quality** is the image quality: **draft (草稿)** is the fastest, **film (胶片)** looks better.
3. **frame** is the frame to render; `0` is the first one.
4. Hold the dot of <img src="media/tutorial/en/c-slot-frame.png" height="28" align="absmiddle" alt="c-slot-frame"> on the right side, drag to an empty part of the canvas and release. In the list that opens, choose "Preview Image":

   <img src="media/tutorial/en/c-preview-item.png" height="64" align="absmiddle" alt="Preview Image">

5. Click the new Preview Image node, then <img src="media/tutorial/en/c-run-node.png" height="40" align="absmiddle" alt="Run to this node"> in the toolbar above it to run only up to this node. Or click <img src="media/tutorial/en/c-run.png" height="40" align="absmiddle" alt="Run"> at the top to run the whole workflow.
6. When rendering finishes, the image appears in Preview Image.

Preview Image only writes a temporary file. To keep the image, use a Save Image node instead.

## One frame or the whole shot

| Output | What you get |
|---|---|
| <img src="media/tutorial/en/c-slot-frame.png" height="28" align="absmiddle" alt="c-slot-frame"> | One image: the frame you set above |
| <img src="media/tutorial/en/c-slot-image.png" height="28" align="absmiddle" alt="c-slot-image"> | Every frame of the shot, ready for a video node |

Check one image with `frame` first, then connect `image` for the whole shot. It saves time.

## Troubleshooting

- **Nothing happens when you click the take-over bar**: the browser blocked the confirmation box. Open ComfyUI in a regular browser such as Chrome or Edge and try again.
- **The camera does not move during playback**: go back to step 4 and check that <img src="media/tutorial/en/c-trackbtn.png" height="19" align="absmiddle" alt="CC button on the track"> is on the track, then make sure `motion_script` is not "reset (重置)".

## Next

- [Basic tutorial: build a scene with an agent](TUTORIAL_AGENT.md)
- [Switching between ComfyUI and the standalone studio](COMFY_ROUNDTRIP.md) (in Chinese)
- [10-minute quickstart](QUICKSTART.md) (in Chinese): from a sample project to a finished film
