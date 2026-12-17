<p align="center"><b>English</b> · <a href="TUTORIAL_STANDALONE.zh-CN.md">简体中文</a> · <a href="TUTORIAL_STANDALONE.ja.md">日本語</a></p>

# Basic tutorial: standalone studio

Start from an empty project, build a small scene with a ground, a sphere, a cylinder and a character, set up the camera, and render one image. Mouse only, about 10 minutes.

Not installed yet? See [Install in the README](../README.md#install).

The buttons shown here are from the English interface. To switch the language, click <img src="media/tutorial/en/top-menu.png" height="36" align="absmiddle" alt="Menu"> at the top right → <img src="media/tutorial/en/menu-lang.png" height="36" align="absmiddle" alt="Language"> → **English**.

## First, the mouse

Hold a button on an empty part of the 3D view and drag:

| Action | What it does |
|---|---|
| Left drag | Rotate the view |
| Middle drag | Pan the view |
| Right drag | Move closer or farther |
| Left click an object | Select it |

When the view is set to a camera (for example Camera1), the same actions **really move that camera**.

## 1. Create a project

1. Click <img src="media/tutorial/en/top-project.png" height="36" align="absmiddle" alt="project"> at the top left.
2. Click <img src="media/tutorial/en/pd-pick.png" height="36" align="absmiddle" alt="Browse…"> to choose a folder, then type a project name in "Name", for example `test`.
3. Click <img src="media/tutorial/en/pd-new.png" height="36" align="absmiddle" alt="new">. When the name appears at the top left, the project is ready.

## 2. Add a camera, a ground and a light

A new project is empty. The grid lines in the view are only a guide and are never rendered. Click <img src="media/tutorial/en/add.png" height="34" align="absmiddle" alt="Add"> at the top and pick one item at a time:

1. <img src="media/tutorial/en/add-camera.png" height="33" align="absmiddle" alt="Camera"> the camera, named Camera1
2. <img src="media/tutorial/en/add-grid.png" height="33" align="absmiddle" alt="Grid (grid plane)"> the ground
3. <img src="media/tutorial/en/add-sun.png" height="33" align="absmiddle" alt="Key Light (Sun)"> sunlight

## 3. Add two objects

1. <img src="media/tutorial/en/add.png" height="34" align="absmiddle" alt="Add"> → <img src="media/tutorial/en/add-sphere.png" height="33" align="absmiddle" alt="Sphere">
2. <img src="media/tutorial/en/add.png" height="34" align="absmiddle" alt="Add"> → <img src="media/tutorial/en/add-cylinder.png" height="33" align="absmiddle" alt="Cylinder">
3. New objects start in the same place. Select the cylinder, check that the move tool <img src="media/tutorial/en/move.png" height="34" align="absmiddle" alt="Move (W)"> on the left is lit, then hold one of the colored arrows on the object and drag it next to the sphere.

## 4. Make the ground larger

1. Click <img src="media/tutorial/en/scene.png" height="34" align="absmiddle" alt="Scene"> at the top right to open the scene panel.
2. Click <img src="media/tutorial/en/row-grid.png" height="36" align="absmiddle" alt="Grid"> in the list.
3. Click the scale tool <img src="media/tutorial/en/scale.png" height="34" align="absmiddle" alt="Scale (R)"> on the left, hold the center handle and drag outward to about 3.5 times the size, until the ground fills the view.

## 5. Organize objects with layers (optional)

Once there are many objects, a layer lets you hide a whole group at once.

1. Next to SCENE LAYERS in the scene panel, click <img src="media/tutorial/en/layer-add.png" height="28" align="absmiddle" alt="New layer"> to create a layer.
2. Click <img src="media/tutorial/en/layer-pick.png" height="21" align="absmiddle" alt="Add to layer"> on the layer, then click an object in the view or in the list. It now belongs to this layer.
3. Uncheck <img src="media/tutorial/en/layer-check.png" height="19" align="absmiddle" alt="Show layer"> to hide the layer's objects in the view. Check it again to bring them back.

## 6. Set up the camera

1. Click <img src="media/tutorial/en/view-select.png" height="30" align="absmiddle" alt="View menu"> at the top right of the view and choose **Camera1**. You now see what the camera sees.
2. Click the select tool <img src="media/tutorial/en/select.png" height="34" align="absmiddle" alt="Select"> on the left, then drag with the left, middle and right buttons until you like the framing.
3. Click <img src="media/tutorial/en/row-camera.png" height="32" align="absmiddle" alt="Camera1"> in the scene list. The camera's settings appear on the right.
4. Click <img src="media/tutorial/en/base-pose.png" height="34" align="absmiddle" alt="Base Pose"> to remember this position.
5. If you move the camera by accident later, click <img src="media/tutorial/en/base-reset.png" height="34" align="absmiddle" alt="Reset"> to return to it.

## 7. Work with several views (optional)

| Button | What it does |
|---|---|
| <img src="media/tutorial/en/single.png" height="28" align="absmiddle" alt="One view"> | One view |
| <img src="media/tutorial/en/split.png" height="28" align="absmiddle" alt="Two views"> | Two views; click again to switch between side by side and stacked |
| <img src="media/tutorial/en/tri.png" height="28" align="absmiddle" alt="Three views"> | Three views |
| <img src="media/tutorial/en/close-view.png" height="28" align="absmiddle" alt="Collapse 3D view"> | Collapse the 3D view to make room for the timeline below; click again to restore it |

- Drag the divider between views to resize them.
- Each view has its own menu at the top right, for example left, top or a camera.

## 8. Add a character

1. Click <img src="media/tutorial/en/asset.png" height="34" align="absmiddle" alt="Asset"> at the top right to open the asset library.
2. **Double-click** the character card and wait a few seconds. The character appears in the middle of the scene. A single click only selects the card and adds nothing.

   <img src="media/tutorial/en/asset-character.png" height="122" align="absmiddle" alt="Character card">

3. Use the move tool <img src="media/tutorial/en/move.png" height="34" align="absmiddle" alt="Move (W)"> to drag the character to the other side of the sphere.
4. Click <img src="media/tutorial/en/single.png" height="28" align="absmiddle" alt="One view"> to return to one view, and <img src="media/tutorial/en/scene.png" height="34" align="absmiddle" alt="Scene"> to return to the scene panel.
5. Click <img src="media/tutorial/en/play.png" height="34" align="absmiddle" alt="Play"> and the character starts moving. Click again to pause, and <img src="media/tutorial/en/start.png" height="34" align="absmiddle" alt="Jump to start"> to go back to the beginning.

## 9. Set the mood

1. Click <img src="media/tutorial/en/env.png" height="30" align="absmiddle" alt="Environment"> and choose **Day**. The sky and the ambient light change together.
2. Click <img src="media/tutorial/en/fx.png" height="28" align="absmiddle" alt="Final-look preview"> to see a near-final look right in the camera view.
3. To try other color styles, first uncheck <img src="media/tutorial/en/follow.png" height="21" align="absmiddle" alt="Render settings">, then click <img src="media/tutorial/en/lut.png" height="30" align="absmiddle" alt="LUT"> and pick one, for example **Kodak 2393** or **Fuji Velvia 50**.

A LUT picked here only affects the preview. To get it in the rendered image, choose the same LUT in the render panel in the next step.

Click <img src="media/tutorial/en/helpers.png" height="34" align="absmiddle" alt="Hide helpers"> to hide the grid lines and camera frames for a clearer view.

## 10. Render an image

1. Click <img src="media/tutorial/en/top-render.png" height="36" align="absmiddle" alt="Render shot"> at the top right.
2. Set "Shot" to **Camera1**, and the menu next to it to <img src="media/tutorial/en/r-mode.png" height="36" align="absmiddle" alt="Single frame">.
3. Set "Frame number" to `0`, the first frame.
4. Set "Preset" to **Film**. For a quick look, choose **Draft**.
5. Click <img src="media/tutorial/en/r-go.png" height="36" align="absmiddle" alt="Start rendering"> and wait for it to finish.
6. Click <img src="media/tutorial/en/top-monitor.png" height="36" align="absmiddle" alt="Open monitor"> to see the result. When you are done, click "Back to Studio".

The image is saved in the project folder under `output/rtvp/<project name>/Camera1/standalone/`. For the whole animation, change "Single frame" to "Full range"; you get an image sequence and an MP4.

## 11. Save, then continue in ComfyUI

- Click <img src="media/tutorial/en/top-save.png" height="36" align="absmiddle" alt="Save"> or press Ctrl+S. With "Auto save" checked in the top bar, it saves by itself.
- To continue with ComfyUI's models, click <img src="media/tutorial/en/top-comfy.png" height="36" align="absmiddle" alt="Open ComfyUI">. It opens ComfyUI and puts the current scene into a new workflow. This needs the plugin [connected to ComfyUI](../README.md#connect-to-comfyui-optional) first.

## Next

- [Basic tutorial: ComfyUI](TUTORIAL_COMFYUI.md): take this scene, add a camera move and render in ComfyUI
- [Basic tutorial: build a scene with an agent](TUTORIAL_AGENT.md): build, shoot and revise just by talking
- [10-minute quickstart](QUICKSTART.md) (in Chinese): from a sample project to a finished film
- [Standalone studio guide](../STANDALONE.md) (in Chinese): all quality options and command-line rendering
