/* RT 3D VP Studio v0.5.8.8 */
import { bakeSplats, createSplatBackend } from './splat_backends.js?v=0.8.9&r=1';
/**
 * SceneManager
 * Manages Three.js scene graph, cameras, lights, primitives (Cube, Sphere, Cylinder,
 * Triangle/Cone, Curves, Lines, Grid, Actors), material color properties, and visual helpers.
 */
/** Grid (plane) size [width X, length Z] (a number = square) and subdivisions [x, z]; defaults 5 x 5 m, 10 x 10. */
export function normalizePlaneParams(d = {}) {
  const pair = (v, def, min, max, int) => {
    const a = Array.isArray(v) ? v : (v !== undefined && v !== null && v !== '' ? [v, v] : def);
    return [0, 1].map(k => { let x = Number(a[k] ?? a[0]); if (!Number.isFinite(x)) x = def[k]; x = Math.min(max, Math.max(min, x)); return int ? Math.round(x) : x; });
  };
  return { size: pair(d.size, [5, 5], 0.01, 10000, false), divisions: pair(d.divisions, [10, 10], 1, 400, true) };
}

export class SceneManager {
  // Layer i of the Scene Layers list is painted palette[i % 8] by the `mask` pass (objects in no layer: white).
  // Keep in sync with _RT_LAYER_MASK_PALETTE in nodes.py.
  static SEMANTIC_LAYER_MASK_PALETTE = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff', '#ff8800', '#00ff88'];
  constructor(canvasElement, THREE, OrbitControls, TransformControls) {
    this.canvas = canvasElement;
    this.THREE = THREE;
    this.OrbitControls = OrbitControls;
    this.TransformControls = TransformControls;

    this.sceneObjects = new Map(); // id -> { data, mesh, helper }
    this.selectedObjectId = null;
    this.lastSelectedCameraId = null;
    this.activeCameraMode = 'orbit'; // 'orbit' | 'director'
    this.activeCameraId = null;
    this.directorCameraLocked = false;
    this.helpersVisible = true;
    this.userHideHelpers = false;
    this.targetResolution = { width: 1280, height: 720 };
    this.targetAspect = 1280 / 720;

    // v1.5.1.0 Dual-Viewport Split Layout & Per-Pane Camera State
    this.viewportLayout = 'single'; // 'single' | 'split-h' | 'split-v' | 'tri' | 'quad'
    this.splitRatio = 0.5;          // 0.15 .. 0.85
    this.splitRatioV = 0.5;         // 0.15 .. 0.85
    this.paneViews = ['orbit', 'director', 'left', 'front']; // Each pane: 'director' | 'orbit' | 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back'
    this.panePassModes = ['shaded', 'shaded', 'shaded', 'shaded'];
    this.depthRangeUniforms = { uDepthNear: { value: 0.8 }, uDepthFar: { value: 32.0 } };
    this.autoNormalizeDepth = true;
    this.activePaneIndex = 0;
    this.isDrawPathMode = false;
    this._drawPathPoints = [];
    this._drawPathPreviewLine = null;
    this._forceSingleRenderPass = false;

    this.initScene();
  }

  initScene() {
    const THREE = this.THREE;
    const width = this.canvas.clientWidth || 1280;
    const height = this.canvas.clientHeight || 720;

    // 1. Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0e1117);
    this.scene.fog = window.RT_VP_LIGHTING_PROFILE === 'standard' ? null : new THREE.FogExp2(0x0e1117, 0.012);  // 0.8.7

    // 2. Viewport Orbit Camera & Cardinal View Cameras (Top, Bottom, Left, Right)
    this.orbitCamera = new THREE.PerspectiveCamera(50, width / height, 0.1, 20000);
    this.orbitCamera.position.set(0, 10, 22);
    this.orbitCamera.lookAt(0, 1, 0);

    this.cardinalCameras = {
      top: new THREE.OrthographicCamera(-12, 12, 8, -8, 0.05, 20000),
      bottom: new THREE.OrthographicCamera(-12, 12, 8, -8, 0.05, 20000),
      left: new THREE.OrthographicCamera(-12, 12, 8, -8, 0.05, 20000),
      right: new THREE.OrthographicCamera(-12, 12, 8, -8, 0.05, 20000),
      front: new THREE.OrthographicCamera(-12, 12, 8, -8, 0.05, 20000),
      back: new THREE.OrthographicCamera(-12, 12, 8, -8, 0.05, 20000)
    };
    this.cardinalState = {
      top: { target: new THREE.Vector3(0, 0, 0), dist: 28, up: new THREE.Vector3(0, 0, -1), dir: new THREE.Vector3(0, 1, 0) },
      bottom: { target: new THREE.Vector3(0, 0, 0), dist: 28, up: new THREE.Vector3(0, 0, 1), dir: new THREE.Vector3(0, -1, 0) },
      left: { target: new THREE.Vector3(0, 1.5, 0), dist: 26, up: new THREE.Vector3(0, 1, 0), dir: new THREE.Vector3(-1, 0, 0) },
      right: { target: new THREE.Vector3(0, 1.5, 0), dist: 26, up: new THREE.Vector3(0, 1, 0), dir: new THREE.Vector3(1, 0, 0) },
      front: { target: new THREE.Vector3(0, 1.5, 0), dist: 26, up: new THREE.Vector3(0, 1, 0), dir: new THREE.Vector3(0, 0, 1) },
      back: { target: new THREE.Vector3(0, 1.5, 0), dist: 26, up: new THREE.Vector3(0, 1, 0), dir: new THREE.Vector3(0, 0, -1) }
    };
    this.updateCardinalCameras();

    // 3. Renderer: WebGL, or (0.8.7, render_profile.renderer = webgpu) three.js' WebGPURenderer for TSL / node
    //    materials and compute. It must init() before the first frame; render() is a no-op until then.
    if (window.RT_VP_RENDERER === 'webgpu' && THREE.WebGPURenderer) {
      this.renderer = new THREE.WebGPURenderer({ canvas: this.canvas, antialias: true, stencil: true, powerPreference: "high-performance" });
      // headless Chrome answers the very first requestAdapter() of a fresh page with null while its GPU process starts,
      // and three would then fall back to its WebGL2 backend: wait (up to 5 s) for a real adapter first
      const adapterReady = async () => {
        for (let i = 0; navigator.gpu && i < 50; i++) {
          if (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null)) return;
          await new Promise(r => setTimeout(r, 100));
        }
      };
      this.rendererReady = adapterReady().then(() => this.renderer.init()).then(() => {
        this._gpuReady = true;
        console.info('[RT 3D VP Studio] WebGPURenderer ready (backend: ' + (this.renderer.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2 fallback') + ')');
        this.render();
      });
    } else {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        antialias: true,
        preserveDrawingBuffer: true,
        stencil: true,  // selection outline (_drawSelectionOutline)
        powerPreference: "high-performance"
      });
      this.rendererReady = Promise.resolve();
      this._gpuReady = true;
    }
    this.rendererReady.then(() => { THREE.__rtRenderer = this.renderer; });  // KTX2 glTF textures (vendor_loader.js)
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // 4. Houdini Camera Controller (Single unified navigation controller)
    this.cameraController = new HoudiniCameraController(this, THREE);
    this.orbitControls = this.cameraController; // for compatibility

    // 5. Default Lighting & Grid
    this.setupDefaultEnvironment();

    // 6. Raycaster for Selection
    this.raycaster = new THREE.Raycaster();
    this.mouse = new THREE.Vector2();

    // 7. Centralized Viewport Interaction Events (Gizmo + Selection + Houdini Nav)
    this.initEvents();

    // Resize listener
    window.addEventListener('resize', () => this.onWindowResize());
  }

  setupDefaultEnvironment() {
    const THREE = this.THREE;

    // Default Studio Lighting System (Internal lighting system, not added to sceneObjects)
    this.baseAmbientIntensity = 1.6;
    this.baseHemiIntensity = 1.2;
    this.baseSunIntensity = 2.5;
    this.studioLightingIntensity = 0.5;

    const ambient = new THREE.AmbientLight(0xffffff, this.baseAmbientIntensity * this.studioLightingIntensity);
    this.scene.add(ambient);

    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x475569, this.baseHemiIntensity * this.studioLightingIntensity);
    this.scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight(0xfffaed, this.baseSunIntensity * this.studioLightingIntensity);
    sunLight.position.set(15, 25, 15);
    sunLight.castShadow = true;
    this.configureLightShadow(sunLight, 'directional');
    this.scene.add(sunLight);

    // Studio lighting affects scene illumination based on its toggle, but never displays a light helper in the 3D viewport
    this.defaultAmbient = ambient;
    this.defaultHemi = hemiLight;
    this.defaultSun = sunLight;
    this.defaultSunHelper = null;
    this.studioLightingEnabled = true;

    // Stage Ground Grid (Visual stage reference - 1/3 finer helper grid)
    const gridMesh = this.createGrid(50, 75, '#334155');
    const gridRecord = {
      data: {
        id: 'grid_default',
        name: 'Stage Grid (地面网格)',
        type: 'grid',
        size: 50,
        divisions: 75,
        color: '#334155',
        keyframes: {}
      },
      mesh: gridMesh
    };
    gridMesh.userData = { id: 'grid_default', type: 'grid' };
    this.sceneObjects.set('grid_default', gridRecord);
    this.grid = gridMesh;

    // Shadow receiver plane
    const planeGeo = new THREE.PlaneGeometry(100, 100);
    const planeMat = new THREE.ShadowMaterial({ opacity: 0.35 });
    const shadowPlane = new THREE.Mesh(planeGeo, planeMat);
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.y = -0.01;
    shadowPlane.receiveShadow = true;
    this.shadowPlane = shadowPlane;
    this.scene.add(shadowPlane);
  }

  createOrUpdateBezierTrajectoryCurve(camId, bezierConfig = null) {
    const THREE = this.THREE;
    const passedRec = camId ? this.sceneObjects.get(camId) : null;
    const isPassedCurveId = !!(
      (passedRec && passedRec.data?.type === 'camera_trajectory_curve') ||
      (typeof camId === 'string' && (camId.startsWith('traj_curve_') || camId.startsWith('path_curve_')))
    );
    let curveId;
    let targetCamId = null;
    if (isPassedCurveId) {
      curveId = camId;
      targetCamId = bezierConfig?.targetObjectId !== undefined
        ? bezierConfig.targetObjectId
        : (bezierConfig?.targetCameraId !== undefined ? bezierConfig.targetCameraId : (passedRec?.data?.targetObjectId || passedRec?.data?.targetCameraId || null));
    } else if (camId && passedRec) {
      targetCamId = camId;
      curveId = bezierConfig?.curveId || `traj_curve_${targetCamId}`;
    } else {
      targetCamId = bezierConfig?.targetObjectId || bezierConfig?.targetCameraId || null;
      curveId = bezierConfig?.curveId || (camId && String(camId).startsWith('path_curve_') ? camId : (targetCamId ? `traj_curve_${targetCamId}` : `path_curve_${Date.now()}`));
    }
    const camRec = targetCamId ? this.sceneObjects.get(targetCamId) : null;
    const existingCurveRec = this.sceneObjects.get(curveId);
    const cfg = bezierConfig || existingCurveRec?.data?.bezierTrajectory || camRec?.data?.bezierTrajectory;
    if (!cfg || !Array.isArray(cfg.controlPoints) || cfg.controlPoints.length < 2) {
      if (isPassedCurveId) this.removeBezierTrajectoryCurve(curveId);
      else if (targetCamId) this.removeBezierTrajectoryCurve(targetCamId);
      return null;
    }

    // Remove previous control point and tangent handle records
    const existingCurve = this.sceneObjects.get(curveId);
    if (existingCurve) {
      if (existingCurve.handleIds) {
        for (const hid of [...existingCurve.handleIds]) {
          const hRec = this.sceneObjects.get(hid);
          if (hRec && hRec.mesh && hRec.mesh.parent) hRec.mesh.parent.remove(hRec.mesh);
          this.sceneObjects.delete(hid);
        }
      }
      if (existingCurve.childrenIds) {
        for (const cid of [...existingCurve.childrenIds]) {
          const cpRec = this.sceneObjects.get(cid);
          if (cpRec && cpRec.mesh && cpRec.mesh.parent) {
            cpRec.mesh.parent.remove(cpRec.mesh);
          }
          this.sceneObjects.delete(cid);
        }
      }
    }
    if (existingCurve && existingCurve.mesh) {
      if (existingCurve.mesh.parent) existingCurve.mesh.parent.remove(existingCurve.mesh);
      this.scene.remove(existingCurve.mesh);
    }

    const originPos = Array.isArray(cfg.pos) ? [...cfg.pos] : [0, 0, 0];
    const originRot = Array.isArray(cfg.rot) ? [...cfg.rot] : [0, 0, 0];
    const originScale = Array.isArray(cfg.scale) ? [...cfg.scale] : [1, 1, 1];
    const tension = cfg.tension !== undefined ? parseFloat(cfg.tension) : 0.5;
    const startFrame = cfg.startFrame !== undefined ? parseInt(cfg.startFrame, 10) : 0;
    const endFrame = cfg.endFrame !== undefined ? parseInt(cfg.endFrame, 10) : 120;

    const curveGroup = new THREE.Group();
    curveGroup.name = `BezierTrajectory_${targetCamId}`;
    curveGroup.position.set(originPos[0], originPos[1], originPos[2]);
    curveGroup.rotation.order = 'YXZ';
    curveGroup.rotation.set(
      originRot[0] * Math.PI / 180,
      originRot[1] * Math.PI / 180,
      originRot[2] * Math.PI / 180
    );
    curveGroup.scale.set(originScale[0], originScale[1], originScale[2]);
    curveGroup.userData = { id: curveId, type: 'camera_trajectory_curve', targetCameraId: targetCamId };
    curveGroup.visible = this.helpersVisible;

    const desiredCurveColor = cfg.color || existingCurveRec?.data?.color || '#00d2ff';
    const desiredHasCustomColor = !!(cfg.hasCustomColor || existingCurveRec?.data?.hasCustomColor || cfg.color);
    const curveBaseThreeCol = new THREE.Color(desiredCurveColor);

    // 1. Thin visual 3D Tube Mesh along Bezier curve (3x thin: 0.014) + invisible wide Pick Tube (radius 0.18) for easy click selection
    const dummyCurve = new THREE.LineCurve3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1));
    const tubeGeo = new THREE.TubeGeometry(dummyCurve, 16, 0.014, 8, false);
    const tubeMat = new THREE.MeshBasicMaterial({
      color: curveBaseThreeCol.clone(),
      transparent: true,
      opacity: 0.55,
      depthTest: false,
      depthWrite: false
    });
    const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
    tubeMesh.renderOrder = 996;
    tubeMesh.frustumCulled = false;
    tubeMesh.raycast = () => {};
    tubeMesh.userData = { id: curveId, type: 'camera_trajectory_curve' };
    curveGroup.add(tubeMesh);

    const pickTubeGeo = new THREE.TubeGeometry(dummyCurve, 16, 0.18, 8, false);
    const pickTubeMat = new THREE.MeshBasicMaterial({
      color: curveBaseThreeCol.clone(),
      transparent: true,
      opacity: 0.0,
      depthTest: false,
      depthWrite: false
    });
    const pickTubeMesh = new THREE.Mesh(pickTubeGeo, pickTubeMat);
    pickTubeMesh.renderOrder = 995;
    pickTubeMesh.frustumCulled = false;
    pickTubeMesh.userData = { id: curveId, type: 'camera_trajectory_curve' };
    curveGroup.add(pickTubeMesh);

    // 2. Crisp core Bezier spline line
    const lineGeo = new THREE.BufferGeometry();
    const lineMat = new THREE.LineBasicMaterial({
      color: curveBaseThreeCol.clone(),
      linewidth: 1,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false
    });
    const centerLine = new THREE.Line(lineGeo, lineMat);
    centerLine.renderOrder = 997;
    centerLine.frustumCulled = false;
    centerLine.raycast = () => {};
    curveGroup.add(centerLine);

    // 3. Bezier Tangent Handle lines (hidden until curve is selected)
    const tanGeo = new THREE.BufferGeometry();
    const tanMat = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.65,
      depthTest: false,
      depthWrite: false
    });
    const tangentLines = new THREE.LineSegments(tanGeo, tanMat);
    tangentLines.renderOrder = 996;
    tangentLines.frustumCulled = false;
    tangentLines.visible = false;
    tangentLines.raycast = () => {};
    curveGroup.add(tangentLines);

    this.scene.add(curveGroup);

    const childrenIds = [];
    const handleIds = [];
    const cpRecords = [];
    const M = cfg.controlPoints.length;

    const idSuffix = curveId;
    const createTangentHandleRecord = (cpId, cpIdx, handleType, lPos, hVec) => {
      const hId = `traj_hdl_${idSuffix}_${cpIdx}_${handleType}`;
      const isOut = (handleType === 'out');
      const hColor = isOut ? 0xf59e0b : 0x38bdf8;
      const hGeo = new THREE.OctahedronGeometry(0.032, 0);
      const hMat = new THREE.MeshBasicMaterial({
        color: hColor,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false
      });
      const hMesh = new THREE.Mesh(hGeo, hMat);
      hMesh.renderOrder = 999;
      hMesh.frustumCulled = false;
      hMesh.visible = false;
      hMesh.position.set(lPos[0] + hVec[0], lPos[1] + hVec[1], lPos[2] + hVec[2]);
      hMesh.userData = {
        id: hId,
        type: 'trajectory_tangent_handle',
        parentId: curveId,
        cpId: cpId,
        cpIndex: cpIdx,
        handleType: handleType,
        targetCameraId: targetCamId
      };
      const hHitGeo = new THREE.SphereGeometry(0.12, 8, 8);
      const hHitMat = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.0,
        depthTest: false,
        depthWrite: false
      });
      const hHitMesh = new THREE.Mesh(hHitGeo, hHitMat);
      hHitMesh.userData = hMesh.userData;
      hMesh.add(hHitMesh);
      curveGroup.add(hMesh);

      const hRec = {
        data: {
          id: hId,
          name: `P${cpIdx + 1} ${isOut ? '出切线手柄 (Handle Out)' : '入切线手柄 (Handle In)'}`,
          type: 'trajectory_tangent_handle',
          parentId: curveId,
          cpId: cpId,
          cpIndex: cpIdx,
          handleType: handleType,
          targetCameraId: targetCamId,
          pos: [hMesh.position.x, hMesh.position.y, hMesh.position.z],
          rot: [0, 0, 0],
          scale: [1, 1, 1],
          color: isOut ? '#f59e0b' : '#38bdf8',
          keyframes: {}
        },
        mesh: hMesh,
        parentId: curveId,
        isChildNode: true,
        baseColorHex: hColor
      };
      this.sceneObjects.set(hId, hRec);
      handleIds.push(hId);
      return hId;
    };

    for (let i = 0; i < M; i++) {
      const cpData = cfg.controlPoints[i];
      const cpId = `traj_cp_${idSuffix}_${i}`;
      const isStart = (i === 0);
      const isEnd = (i === M - 1);
      const cpColor = isStart ? 0x10b981 : (isEnd ? 0xec4899 : 0xf59e0b);

      // Control point spheres 3x smaller visually (0.042 / 0.035) + invisible hit sphere (0.14) for easy clicking when selected
      const spGeo = new THREE.SphereGeometry(isStart || isEnd ? 0.042 : 0.035, 14, 14);
      const spMat = new THREE.MeshBasicMaterial({
        color: cpColor,
        transparent: true,
        opacity: 0.96,
        depthTest: false,
        depthWrite: false
      });
      const spMesh = new THREE.Mesh(spGeo, spMat);
      spMesh.renderOrder = 999;
      spMesh.frustumCulled = false;
      spMesh.visible = false;
      const lPos = Array.isArray(cpData.localPos) ? cpData.localPos : (Array.isArray(cpData.pos) ? cpData.pos : [0, 0, 0]);
      spMesh.position.set(lPos[0], lPos[1], lPos[2]);
      spMesh.userData = {
        id: cpId,
        type: 'trajectory_control_point',
        parentId: curveId,
        targetCameraId: targetCamId,
        cpIndex: i
      };
      const cpHitGeo = new THREE.SphereGeometry(0.14, 10, 10);
      const cpHitMat = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.0,
        depthTest: false,
        depthWrite: false
      });
      const cpHitMesh = new THREE.Mesh(cpHitGeo, cpHitMat);
      cpHitMesh.userData = spMesh.userData;
      spMesh.add(cpHitMesh);
      curveGroup.add(spMesh);

      const hInVec = Array.isArray(cpData.handleIn) ? [...cpData.handleIn] : [0, 0, 0];
      const hOutVec = Array.isArray(cpData.handleOut) ? [...cpData.handleOut] : [0, 0, 0];
      const handleInId = (i > 0) ? createTangentHandleRecord(cpId, i, 'in', lPos, hInVec) : null;
      const handleOutId = (i < M - 1) ? createTangentHandleRecord(cpId, i, 'out', lPos, hOutVec) : null;

      const cpRec = {
        data: {
          id: cpId,
          name: `轨迹控制点 P${i + 1}${isStart ? ' (起点)' : (isEnd ? ' (终点)' : '')}`,
          type: 'trajectory_control_point',
          parentId: curveId,
          targetCameraId: targetCamId,
          cpIndex: i,
          frame: cpData.frame !== undefined ? cpData.frame : Math.round(startFrame + (i / Math.max(1, M - 1)) * (endFrame - startFrame)),
          pos: [lPos[0], lPos[1], lPos[2]],
          rot: [0, 0, 0],
          scale: [1, 1, 1],
          handleIn: hInVec,
          handleOut: hOutVec,
          handleInId: handleInId,
          handleOutId: handleOutId,
          autoSmoothHandles: cpData.autoSmoothHandles !== undefined ? !!cpData.autoSmoothHandles : true,
          mirrorTangentHandles: cpData.mirrorTangentHandles !== undefined ? !!cpData.mirrorTangentHandles : true,
          color: isStart ? '#10b981' : (isEnd ? '#ec4899' : '#f59e0b'),
          keyframes: {}
        },
        mesh: spMesh,
        parentId: curveId,
        isChildNode: true,
        baseColorHex: cpColor
      };
      this.sceneObjects.set(cpId, cpRec);
      childrenIds.push(cpId);
      cpRecords.push(cpRec);
    }

    const startPct = cfg.startPct !== undefined ? Math.max(0, Math.min(99, parseFloat(cfg.startPct) || 0)) : 0;
    const endPct = cfg.endPct !== undefined ? Math.max(startPct + 1, Math.min(100, parseFloat(cfg.endPct) || 100)) : 100;

    const desiredCurveName = cfg.name || existingCurveRec?.data?.name || this.getUniqueName('路径曲线');
    const curveRecord = {
      data: {
        id: curveId,
        name: desiredCurveName,
        type: 'camera_trajectory_curve',
        targetCameraId: targetCamId || null,
        targetObjectId: targetCamId || null,
        color: desiredCurveColor,
        hasCustomColor: desiredHasCustomColor,
        bezierTension: tension,
        startFrame: startFrame,
        endFrame: endFrame,
        startPct: startPct,
        endPct: endPct,
        reverse: !!cfg.reverse,
        facePath: cfg.facePath !== undefined ? !!cfg.facePath : (existingCurveRec?.data?.facePath !== undefined ? !!existingCurveRec.data.facePath : true),
        pathRotation: cfg.pathRotation !== undefined ? (parseFloat(cfg.pathRotation) || 0) : (existingCurveRec?.data?.pathRotation || 0),
        pos: [...originPos],
        rot: [...originRot],
        scale: [...originScale],
        childrenIds: childrenIds,
        isExpanded: false,
        keyframes: {}
      },
      mesh: curveGroup,
      tubeMesh: tubeMesh,
      pickTubeMesh: pickTubeMesh,
      centerLine: centerLine,
      tangentLines: tangentLines,
      cpRecords: cpRecords,
      childrenIds: childrenIds,
      handleIds: handleIds,
      isExpanded: false
    };

    this.sceneObjects.set(curveId, curveRecord);
    this.rebuildTrajectoryCurveGeometry(curveId);
    if (this.gizmoManager && !this.gizmoManager.isTransforming && this.selectedObjectId) {
      if (this.selectedObjectId === curveId || childrenIds.includes(this.selectedObjectId) || handleIds.includes(this.selectedObjectId)) {
        const newSelRec = this.sceneObjects.get(this.selectedObjectId);
        if (newSelRec && newSelRec.mesh && this.gizmoManager.attachedObject !== newSelRec.mesh) {
          this.gizmoManager.attachedObject = newSelRec.mesh;
          this.gizmoManager.update?.();
        }
      }
    }
    return curveRecord;
  }

  rebuildTrajectoryCurveGeometry(curveId) {
    const THREE = this.THREE;
    const curveRec = this.sceneObjects.get(curveId);
    if (!curveRec || curveRec.data.type !== 'camera_trajectory_curve') return null;

    if (curveRec.mesh) {
      curveRec.data.pos = [
        parseFloat(curveRec.mesh.position.x.toFixed(4)),
        parseFloat(curveRec.mesh.position.y.toFixed(4)),
        parseFloat(curveRec.mesh.position.z.toFixed(4))
      ];
      curveRec.data.rot = [
        parseFloat((curveRec.mesh.rotation.x * 180 / Math.PI).toFixed(4)),
        parseFloat((curveRec.mesh.rotation.y * 180 / Math.PI).toFixed(4)),
        parseFloat((curveRec.mesh.rotation.z * 180 / Math.PI).toFixed(4))
      ];
      curveRec.data.scale = [
        parseFloat(curveRec.mesh.scale.x.toFixed(4)),
        parseFloat(curveRec.mesh.scale.y.toFixed(4)),
        parseFloat(curveRec.mesh.scale.z.toFixed(4))
      ];
    }

    const cids = curveRec.childrenIds || [];
    const pts = [];
    const cpRecs = [];
    for (const cid of cids) {
      const r = this.sceneObjects.get(cid);
      if (r && r.mesh) {
        r.data.pos = [r.mesh.position.x, r.mesh.position.y, r.mesh.position.z];
        pts.push(r.mesh.position.clone());
        cpRecs.push(r);
      }
    }
    if (pts.length < 2) return null;

    const M = pts.length;
    const tension = curveRec.data.bezierTension !== undefined ? parseFloat(curveRec.data.bezierTension) : 0.5;
    const curvePath = new THREE.CurvePath();
    const tanVertices = [];

    for (let i = 0; i < M - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(M - 1, i + 2)];

      const cp0 = cpRecs[i];
      const cp1 = cpRecs[i + 1];

      let hOut;
      if (cp0.data.autoSmoothHandles !== false) {
        hOut = p1.clone().sub(pPrev).multiplyScalar(tension / 3.0);
        cp0.data.handleOut = [
          parseFloat(hOut.x.toFixed(3)),
          parseFloat(hOut.y.toFixed(3)),
          parseFloat(hOut.z.toFixed(3))
        ];
      } else {
        const ho = cp0.data.handleOut || [0, 0, 0];
        hOut = new THREE.Vector3(ho[0], ho[1], ho[2]);
      }

      let hIn;
      if (cp1.data.autoSmoothHandles !== false) {
        hIn = p0.clone().sub(pNext).multiplyScalar(tension / 3.0);
        cp1.data.handleIn = [
          parseFloat(hIn.x.toFixed(3)),
          parseFloat(hIn.y.toFixed(3)),
          parseFloat(hIn.z.toFixed(3))
        ];
      } else {
        const hi = cp1.data.handleIn || [0, 0, 0];
        hIn = new THREE.Vector3(hi[0], hi[1], hi[2]);
      }

      const b0 = p0.clone();
      const b1 = p0.clone().add(hOut);
      const b2 = p1.clone().add(hIn);
      const b3 = p1.clone();

      // Sync 3D tangent handle meshes with b1 (p0 + hOut) and b2 (p1 + hIn)
      if (cp0.data.handleOutId && this.sceneObjects.has(cp0.data.handleOutId)) {
        const hOutRec = this.sceneObjects.get(cp0.data.handleOutId);
        if (hOutRec?.mesh && !(this.gizmoManager?.isTransforming && this.selectedObjectId === cp0.data.handleOutId)) {
          hOutRec.mesh.position.copy(b1);
          hOutRec.data.pos = [b1.x, b1.y, b1.z];
        }
      }
      if (cp1.data.handleInId && this.sceneObjects.has(cp1.data.handleInId)) {
        const hInRec = this.sceneObjects.get(cp1.data.handleInId);
        if (hInRec?.mesh && !(this.gizmoManager?.isTransforming && this.selectedObjectId === cp1.data.handleInId)) {
          hInRec.mesh.position.copy(b2);
          hInRec.data.pos = [b2.x, b2.y, b2.z];
        }
      }

      const bezSeg = new THREE.CubicBezierCurve3(b0, b1, b2, b3);
      curvePath.add(bezSeg);

      tanVertices.push(b0.x, b0.y, b0.z, b1.x, b1.y, b1.z);
      tanVertices.push(b3.x, b3.y, b3.z, b2.x, b2.y, b2.z);
    }

    curveRec.curvePath = curvePath;

    // Sample points along the piecewise CubicBezierCurve3
    const divisions = Math.max(64, (M - 1) * 24);
    const sampledLocalPts = [];
    for (let s = 0; s <= divisions; s++) {
      const u = s / divisions;
      const pt = curvePath.getPoint(u);
      if (pt) sampledLocalPts.push(pt);
    }

    const rawStartPct = curveRec.data.startPct !== undefined ? parseFloat(curveRec.data.startPct) : 0;
    const rawEndPct = curveRec.data.endPct !== undefined ? parseFloat(curveRec.data.endPct) : 100;
    const startPct = Math.max(0, Math.min(99, isNaN(rawStartPct) ? 0 : rawStartPct));
    const endPct = Math.max(startPct + 1, Math.min(100, isNaN(rawEndPct) ? 100 : rawEndPct));
    curveRec.data.startPct = startPct;
    curveRec.data.endPct = endPct;
    const sRatio = startPct / 100.0;
    const eRatio = endPct / 100.0;

    if (sampledLocalPts.length >= 2) {
      if (curveRec.centerLine) {
        curveRec.centerLine.geometry.dispose();
        curveRec.centerLine.geometry = new THREE.BufferGeometry().setFromPoints(sampledLocalPts);
      }
      if (curveRec.tubeMesh) {
        let totalLen = 0;
        for (let k = 1; k < sampledLocalPts.length; k++) {
          totalLen += sampledLocalPts[k].distanceTo(sampledLocalPts[k - 1]);
        }
        curveRec.tubeMesh.geometry.dispose();
        if (curveRec.pickTubeMesh) curveRec.pickTubeMesh.geometry.dispose();
        if (totalLen > 0.005) {
          const fullSpline = new THREE.CatmullRomCurve3(sampledLocalPts);
          const segs = Math.min(96, divisions);
          // Sample active [startPct%, endPct%] segment for visual tubeMesh so user sees exact active region on curve
          const activeSegPts = [];
          const subSteps = Math.max(24, Math.round(segs * Math.max(0.1, eRatio - sRatio)));
          for (let j = 0; j <= subSteps; j++) {
            const uSub = sRatio + (j / subSteps) * (eRatio - sRatio);
            const ptSub = fullSpline.getPointAt ? fullSpline.getPointAt(Math.max(0, Math.min(1, uSub))) : fullSpline.getPoint(Math.max(0, Math.min(1, uSub)));
            if (ptSub) activeSegPts.push(ptSub);
          }
          const activeSpline = activeSegPts.length >= 2 ? new THREE.CatmullRomCurve3(activeSegPts) : fullSpline;
          curveRec.tubeMesh.geometry = new THREE.TubeGeometry(activeSpline, subSteps, 0.015, 8, false);
          curveRec.tubeMesh.visible = true;
          if (curveRec.pickTubeMesh) {
            curveRec.pickTubeMesh.geometry = new THREE.TubeGeometry(fullSpline, segs, 0.18, 8, false);
            curveRec.pickTubeMesh.visible = true;
          }
        } else {
          curveRec.tubeMesh.geometry = new THREE.SphereGeometry(0.045, 12, 12);
          curveRec.tubeMesh.visible = true;
          if (curveRec.pickTubeMesh) {
            curveRec.pickTubeMesh.geometry = new THREE.SphereGeometry(0.18, 12, 12);
            curveRec.pickTubeMesh.visible = true;
          }
        }
      }
    }

    if (curveRec.tangentLines) {
      curveRec.tangentLines.geometry.dispose();
      const tGeo = new THREE.BufferGeometry();
      tGeo.setAttribute('position', new THREE.Float32BufferAttribute(tanVertices, 3));
      curveRec.tangentLines.geometry = tGeo;
    }

    // Show control points & tangent handles ONLY when the curve, one of its control points, or one of its tangent handles is selected
    const selId = this.selectedObjectId;
    const hids = curveRec.handleIds || [];
    const isCurveOrCpSelected = (selId === curveId) || cids.includes(selId) || hids.includes(selId);
    if (curveRec.tangentLines) {
      curveRec.tangentLines.visible = isCurveOrCpSelected && this.helpersVisible;
    }
    const baseCurveColor = new THREE.Color(curveRec.data.color || '#00d2ff');
    if (curveRec.tubeMesh?.material) {
      if (selId === curveId) curveRec.tubeMesh.material.color.setHex(0xffea00);
      else curveRec.tubeMesh.material.color.copy(baseCurveColor);
      curveRec.tubeMesh.material.opacity = isCurveOrCpSelected ? 0.78 : 0.45;
    }
    if (curveRec.centerLine?.material) {
      if (selId === curveId) curveRec.centerLine.material.color.setHex(0xffea00);
      else curveRec.centerLine.material.color.copy(baseCurveColor);
    }
    for (const cpR of cpRecs) this._showCurvePoint(cpR, selId, isCurveOrCpSelected, 1.38);
    for (const hid of hids) this._showCurvePoint(this.sceneObjects.get(hid), selId, isCurveOrCpSelected, 1.45, hid);

    const serializedBt = {
      curveId: curveId,
      name: curveRec.data.name || '路径曲线',
      color: curveRec.data.color || '#00d2ff',
      hasCustomColor: !!curveRec.data.hasCustomColor,
      targetCameraId: curveRec.data.targetObjectId || curveRec.data.targetCameraId || null,
      targetObjectId: curveRec.data.targetObjectId || curveRec.data.targetCameraId || null,
      pos: [...curveRec.data.pos],
      rot: [...curveRec.data.rot],
      scale: [...curveRec.data.scale],
      tension: tension,
      startFrame: curveRec.data.startFrame,
      endFrame: curveRec.data.endFrame,
      startPct: startPct,
      endPct: endPct,
      reverse: !!curveRec.data.reverse,
      facePath: curveRec.data.facePath !== undefined ? !!curveRec.data.facePath : true,
      pathRotation: parseFloat(curveRec.data.pathRotation) || 0,
      controlPoints: cpRecs.map(r => ({
        frame: r.data.frame,
        localPos: [...r.data.pos],
        handleIn: [...(r.data.handleIn || [0, 0, 0])],
        handleOut: [...(r.data.handleOut || [0, 0, 0])],
        autoSmoothHandles: r.data.autoSmoothHandles !== false,
        mirrorTangentHandles: r.data.mirrorTangentHandles !== false
      }))
    };
    curveRec.data.bezierTrajectory = serializedBt;
    const tId = curveRec.data.targetObjectId || curveRec.data.targetCameraId;
    const targetCamRec = tId ? this.sceneObjects.get(tId) : null;
    if (targetCamRec && targetCamRec.data) {
      targetCamRec.data.bezierTrajectory = JSON.parse(JSON.stringify(serializedBt));
    }

    return curvePath;
  }

  findTrajectoryCurveRecord(idOrTargetId) {
    if (!idOrTargetId) return null;
    const direct = this.sceneObjects.get(idOrTargetId);
    if (direct && direct.data?.type === 'camera_trajectory_curve') return direct;
    for (const [, r] of this.sceneObjects.entries()) {
      if (r && r.data?.type === 'camera_trajectory_curve' && (r.data.targetObjectId === idOrTargetId || r.data.targetCameraId === idOrTargetId)) {
        return r;
      }
    }
    const byPref = this.sceneObjects.get(`traj_curve_${idOrTargetId}`);
    if (byPref && byPref.data?.type === 'camera_trajectory_curve') {
      const boundTarget = byPref.data.targetObjectId || byPref.data.targetCameraId || null;
      if (boundTarget === idOrTargetId) {
        return byPref;
      }
    }
    return null;
  }

  sampleWorldPointsFromBezierTrajectory(camId, numSamples = 60) {
    const THREE = this.THREE;
    const curveRec = this.findTrajectoryCurveRecord(camId || this.activeCameraId || 'director_cam_1');
    if (!curveRec || !curveRec.mesh) return null;
    const curveId = curveRec.data.id;

    curveRec.mesh.updateMatrixWorld(true);
    const curvePath = this.rebuildTrajectoryCurveGeometry(curveId);
    if (!curvePath) return null;

    const startF = curveRec.data.startFrame || 0;
    const endF = Math.max(startF + 1, curveRec.data.endFrame || 120);
    const rawStartPct = curveRec.data.startPct !== undefined ? parseFloat(curveRec.data.startPct) : 0;
    const rawEndPct = curveRec.data.endPct !== undefined ? parseFloat(curveRec.data.endPct) : 100;
    const startPct = Math.max(0, Math.min(99, isNaN(rawStartPct) ? 0 : rawStartPct));
    const endPct = Math.max(startPct + 1, Math.min(100, isNaN(rawEndPct) ? 100 : rawEndPct));
    const sRatio = startPct / 100.0;
    const eRatio = endPct / 100.0;
    const isReverse = !!curveRec.data.reverse;
    const steps = Math.max(2, numSamples);
    const result = [];

    let hasArcLen = false;
    try {
      const len = curvePath.getLength ? curvePath.getLength() : 0;
      hasArcLen = (len > 0.005 && typeof curvePath.getPointAt === 'function');
    } catch (e) {
      hasArcLen = false;
    }

    for (let i = 0; i <= steps; i++) {
      const uTime = i / steps;
      const uCurve = isReverse
        ? (eRatio - uTime * (eRatio - sRatio))
        : (sRatio + uTime * (eRatio - sRatio));
      const clampedU = Math.max(0, Math.min(1, uCurve));
      const f = Math.round(startF + uTime * (endF - startF));
      let localPt = null;
      try {
        localPt = hasArcLen ? curvePath.getPointAt(clampedU) : curvePath.getPoint(clampedU);
      } catch (e) {
        localPt = curvePath.getPoint(clampedU);
      }
      if (localPt) {
        const worldPt = localPt.clone().applyMatrix4(curveRec.mesh.matrixWorld);
        result.push({
          frame: f,
          value: [
            parseFloat(worldPt.x.toFixed(4)),
            parseFloat(worldPt.y.toFixed(4)),
            parseFloat(worldPt.z.toFixed(4))
          ],
          interpolation: 'smooth'
        });
      }
    }
    return result;
  }

  removeBezierTrajectoryCurve(camId = null) {
    const curveRec = this.findTrajectoryCurveRecord(camId || this.activeCameraId || 'director_cam_1');
    if (!curveRec) return;
    const curveId = curveRec.data.id;
    const targetCamId = curveRec.data.targetObjectId || curveRec.data.targetCameraId || this.activeCameraId || 'director_cam_1';
    if (curveRec) {
      if (curveRec.handleIds) {
        for (const hid of [...curveRec.handleIds]) {
          this.sceneObjects.delete(hid);
        }
      }
      if (curveRec.childrenIds) {
        for (const cid of [...curveRec.childrenIds]) {
          this.sceneObjects.delete(cid);
        }
      }
      if (curveRec.mesh) {
        if (curveRec.mesh.parent) curveRec.mesh.parent.remove(curveRec.mesh);
        this.scene.remove(curveRec.mesh);
      }
      this.sceneObjects.delete(curveId);
      if (this.selectedObjectId === curveId || (curveRec.childrenIds && curveRec.childrenIds.includes(this.selectedObjectId))) {
        this.selectedObjectId = targetCamId;
        this.gizmoManager?.attachToObject(targetCamId);
      }
    }
  }

  updateCameraTrajectory(camId = null) {
    const THREE = this.THREE;
    const targetCamId = camId || this.activeCameraId || 'director_cam_1';
    const rec = this.sceneObjects.get(targetCamId);
    if (!rec || !rec.data) {
      if (this.cameraTrajectoryLine) this.cameraTrajectoryLine.visible = false;
      return;
    }

    // Keep all 3D path curves visible whenever helpers are visible (unless hidden by Scene Layer)
    for (const [, orec] of this.sceneObjects.entries()) {
      if (orec?.data?.type === 'camera_trajectory_curve' && orec.mesh) {
        orec.mesh.visible = this.helpersVisible && !orec.data.hiddenBySceneLayer;
      }
    }

    const hasLocalMotionScript = !!(
      rec.data.motionKeyframes &&
      Array.isArray(rec.data.motionKeyframes.position) &&
      rec.data.motionKeyframes.position.length > 0
    );

    // If camera has an active Bezier Trajectory Curve, keep it updated and hide raw line (never auto-delete standalone path curves!)
    const existingCurveRec = this.findTrajectoryCurveRecord(targetCamId);
    const curveId = existingCurveRec?.data?.id || rec.data.bezierTrajectory?.curveId || null;
    if (hasLocalMotionScript && curveId && this.sceneObjects.has(curveId)) {
      const curveRec = this.sceneObjects.get(curveId);
      if (curveRec && curveRec.mesh) {
        curveRec.mesh.visible = this.helpersVisible && !curveRec.data?.hiddenBySceneLayer;
        this.rebuildTrajectoryCurveGeometry(curveId);
      }
      if (this.cameraTrajectoryLine) {
        this.cameraTrajectoryLine.visible = false;
      }
      this.render();
      return;
    } else if (hasLocalMotionScript && rec.data.bezierTrajectory && Array.isArray(rec.data.bezierTrajectory.controlPoints) && rec.data.bezierTrajectory.controlPoints.length >= 2) {
      this.createOrUpdateBezierTrajectoryCurve(curveId || `traj_curve_${targetCamId}`, rec.data.bezierTrajectory);
      if (this.cameraTrajectoryLine) {
        this.cameraTrajectoryLine.visible = false;
      }
      this.render();
      return;
    }

    // Only draw fallback cameraTrajectoryLine if this panel has local controlData (never draw upstream camera's baked originalKeyframes curve!)
    const hasLocalControl = !!(rec.data.controlData);
    if (!hasLocalMotionScript && !hasLocalControl) {
      if (this.cameraTrajectoryLine) {
        this.cameraTrajectoryLine.visible = false;
      }
      this.render();
      return;
    }

    const kfs = rec.data.keyframes || {};
    const dc = rec.data.denseCurves || {};
    const traj = rec.data.trajectory || [];

    const hasMotion = (kfs.position && kfs.position.length > 0) ||
                      (kfs.position_x && kfs.position_x.length > 0) ||
                      (dc.position_x && dc.position_x.length > 0) ||
                      (traj.length > 1);

    if (!hasMotion) {
      if (this.cameraTrajectoryLine) {
        this.cameraTrajectoryLine.visible = false;
      }
      this.render();
      return;
    }

    let totalFrames = this.app?.engine?.totalFrames || 120;
    if (kfs.position && kfs.position.length > 0) {
      const lastKey = kfs.position[kfs.position.length - 1];
      if (lastKey && typeof lastKey.frame === 'number') {
        totalFrames = Math.max(totalFrames, lastKey.frame + 1);
      }
    }
    if (traj.length > totalFrames) {
      totalFrames = traj.length;
    }
    const points = [];

    for (let f = 0; f < totalFrames; f++) {
      let pt = null;
      if (this.app?.engine) {
        const state = this.app.engine.evaluateObject(rec.data, f);
        if (state && state.position) {
          pt = new THREE.Vector3(state.position[0], state.position[1], state.position[2]);
          if (rec.mesh && rec.mesh.parent && rec.mesh.parent !== this.scene) {
            rec.mesh.parent.updateMatrixWorld(true);
            pt.applyMatrix4(rec.mesh.parent.matrixWorld);
          }
        }
      }
      if (!pt && traj[f] && traj[f].position) {
        pt = new THREE.Vector3(traj[f].position[0], traj[f].position[1], traj[f].position[2]);
      }
      if (pt) points.push(pt);
    }

    if (points.length < 2) {
      if (this.cameraTrajectoryLine) this.cameraTrajectoryLine.visible = false;
      this.render();
      return;
    }

    if (!this.cameraTrajectoryLine) {
      const geo = new THREE.BufferGeometry().setFromPoints(points);
      const mat = new THREE.LineBasicMaterial({
        color: 0x00d2ff,
        linewidth: 3,
        transparent: true,
        opacity: 0.95,
        depthTest: false
      });
      this.cameraTrajectoryLine = new THREE.Line(geo, mat);
      this.cameraTrajectoryLine.renderOrder = 999;
      this.cameraTrajectoryLine.frustumCulled = false;
      this.cameraTrajectoryLine.name = 'CameraTrajectoryLine';
      this.scene.add(this.cameraTrajectoryLine);
    } else {
      this.cameraTrajectoryLine.geometry.dispose();
      this.cameraTrajectoryLine.geometry = new THREE.BufferGeometry().setFromPoints(points);
      this.cameraTrajectoryLine.geometry.computeBoundingSphere();
      this.cameraTrajectoryLine.visible = true;
    }

    this.render();
  }

  clearCameraTrajectory(camId = null) {
    if (this.cameraTrajectoryLine) {
      this.cameraTrajectoryLine.visible = false;
      this.render();
    }
  }

  configureLightShadow(light, lightType = 'directional') {
    if (!light || !light.shadow) return;
    light.shadow.mapSize.width = 2048;
    light.shadow.mapSize.height = 2048;
    // Eliminate surface self-shadowing (shadow acne) and moiré rings on planes/spheres
    light.shadow.bias = -0.0006;
    if (light.shadow.normalBias !== undefined) {
      light.shadow.normalBias = 0.025;
    }
    if (lightType === 'directional' || light.isDirectionalLight) {
      // Wide orthographic shadow frustum [-60, 60] so directional light never projects a small quadrilateral frustum cutoff box onto the stage
      light.shadow.camera.near = 0.5;
      light.shadow.camera.far = 200;
      light.shadow.camera.left = -60;
      light.shadow.camera.right = 60;
      light.shadow.camera.top = 60;
      light.shadow.camera.bottom = -60;
      light.shadow.camera.updateProjectionMatrix();
    } else if (lightType === 'spot' || light.isSpotLight) {
      light.shadow.camera.near = 0.5;
      light.shadow.camera.far = Math.max(60, light.distance || 120);
      light.shadow.camera.updateProjectionMatrix();
    } else if (lightType === 'point' || light.isPointLight) {
      light.shadow.camera.near = 0.2;
      light.shadow.camera.far = Math.max(50, light.distance || 100);
      light.shadow.camera.updateProjectionMatrix?.();
    }
  }

  disableHelperShadowAndRaycast(helperObj) {
    if (!helperObj) return;
    helperObj.castShadow = false;
    helperObj.receiveShadow = false;
    helperObj.raycast = () => {};
    helperObj.traverse?.((child) => {
      child.castShadow = false;
      child.receiveShadow = false;
      child.raycast = () => {};
    });
  }

  applyStudioLightingToScene() {
    const isOn = !!this.studioLightingEnabled;
    const m = isOn ? (this.studioLightingIntensity !== undefined ? this.studioLightingIntensity : 0.5) : 0;

    if (this.defaultAmbient) {
      if (!this.defaultAmbient.parent && this.scene) this.scene.add(this.defaultAmbient);
      this.defaultAmbient.visible = isOn;
      this.defaultAmbient.intensity = (this.baseAmbientIntensity || 1.6) * m;
    }
    if (this.defaultHemi) {
      if (!this.defaultHemi.parent && this.scene) this.scene.add(this.defaultHemi);
      this.defaultHemi.visible = isOn;
      this.defaultHemi.intensity = (this.baseHemiIntensity || 1.2) * m;
    }
    if (this.defaultSun) {
      if (!this.defaultSun.parent && this.scene) this.scene.add(this.defaultSun);
      this.defaultSun.visible = isOn;
      this.defaultSun.intensity = (this.baseSunIntensity || 2.5) * m;
    }
    if (this.defaultSunHelper) {
      this.defaultSunHelper.visible = false;
    }

    // Note: Studio Lighting strictly controls ONLY the default studio lights (defaultAmbient, defaultHemi, defaultSun)
    // and NEVER overrides or modifies lights imported from 3D scenes/models.

    if (this.scene) {
      this.scene.traverse((obj) => {
        if (obj.isMesh && obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (mat) mat.needsUpdate = true;
          }
        }
      });
    }
  }

  setStudioLighting(enabled) {
    this.studioLightingEnabled = !!enabled;
    this.applyStudioLightingToScene();
    this.render();
  }

  setStudioLightingIntensity(multiplier) {
    let m = parseFloat(multiplier);
    if (isNaN(m)) m = 0.5;
    m = Math.max(0, Math.min(10, m));
    this.studioLightingIntensity = m;
    this.applyStudioLightingToScene();
    this.render();
  }

  createGrid(size = 50, divisions = 75, color = '#334155') {
    const THREE = this.THREE;
    const grid = new THREE.GridHelper(size, divisions, 0x00d2ff, new THREE.Color(color));
    if (grid.material) {
      if (Array.isArray(grid.material)) {
        grid.material.forEach(m => {
          if (m) {
            m.fog = false;
            m.transparent = true;
            m.opacity = 0.65;
            m.depthWrite = false;
          }
        });
      } else {
        grid.material.fog = false;
        grid.material.transparent = true;
        grid.material.opacity = 0.65;
        grid.material.depthWrite = false;
      }
    }
    // just under y=0 so a Grid / floor lying at y=0 covers it instead of z-fighting with it (like a DCC grid)
    grid.position.y = -0.004;
    this.scene.add(grid);
    return grid;
  }

  setHelpersVisible(visible) {
    if (this.app?._isRenderingShotsOutOffscreen) {
      visible = false;
    }
    this.helpersVisible = visible;
    for (const [id, rec] of this.sceneObjects.entries()) {
      if (rec.helper) {
        const farOk = (rec.data?.type !== 'camera') || (rec.data?.far === undefined || rec.data.far > 0);
        rec.helper.visible = farOk && (this.activeCameraMode !== 'director' || id !== this.activeCameraId) && visible;
      }
      if (rec.bgBorderLines) {
        rec.bgBorderLines.visible = (this.activeCameraMode !== 'director') && visible;
      }
      if (rec.data?.type === 'camera_trajectory_curve' && rec.mesh) {
        rec.mesh.visible = visible;
      }
      if (rec.nullAxesHelper) {
        rec.nullAxesHelper.visible = visible;
      }
      if (rec.focusPlaneGroup) {
        rec.focusPlaneGroup.visible = (this.activeCameraMode !== 'director' || id !== this.activeCameraId) && visible;
      }
      if (rec.data.type === 'grid' && rec.mesh) {
        rec.mesh.visible = visible && !this.sceneHasOwnGround();  // updateStageFloorHelpers
      }
      if (rec.skeletonHelper) {
        rec.skeletonHelper.visible = visible && (this.app?.isPoseMode || false) && (id === this.app?.activePoseCharacterId);
      }
      if (rec.jointGroup) {
        rec.jointGroup.visible = visible && (this.app?.isPoseMode || false) && (id === this.app?.activePoseCharacterId);
      }
      if (rec.boneMarkers) {
        rec.boneMarkers.forEach(m => {
          m.visible = visible && (this.app?.isPoseMode || false) && (id === this.app?.activePoseCharacterId) && !m.userData?.isNonAnatomical;
        });
      }
    }
    if (this.defaultSunHelper) {
      this.defaultSunHelper.visible = false;
    }
    if (this.directorCameraHelper) {
      this.directorCameraHelper.visible = (this.activeCameraMode !== 'director' && visible);
    }
    this.updateTrajectoryCurvesSelectionState();
    if (!this.app?._isRenderingShotsOutOffscreen) {
      this.render();
    }
  }

  updateTrajectoryCurvesSelectionState() {
    const selId = this.selectedObjectId;
    for (const [id, rec] of this.sceneObjects.entries()) {
      if (!rec || rec.data?.type !== 'camera_trajectory_curve') continue;
      const cids = rec.childrenIds || [];
      const hids = rec.handleIds || [];
      const isCurveOrCpSelected = (selId === id) || cids.includes(selId) || hids.includes(selId);
      if (rec.tangentLines) {
        rec.tangentLines.visible = isCurveOrCpSelected && this.helpersVisible;
      }
      const baseCurveColor = new this.THREE.Color(rec.data.color || '#00d2ff');
      if (rec.tubeMesh?.material) {
        if (selId === id) rec.tubeMesh.material.color.setHex(0xffea00);
        else rec.tubeMesh.material.color.copy(baseCurveColor);
        rec.tubeMesh.material.opacity = isCurveOrCpSelected ? 0.78 : 0.45;
      }
      if (rec.centerLine?.material) {
        if (selId === id) rec.centerLine.material.color.setHex(0xffea00);
        else rec.centerLine.material.color.copy(baseCurveColor);
      }
      for (const cid of cids) this._showCurvePoint(this.sceneObjects.get(cid), selId, isCurveOrCpSelected, 1.38, cid);
      for (const hid of hids) this._showCurvePoint(this.sceneObjects.get(hid), selId, isCurveOrCpSelected, 1.45, hid);
    }
  }

  /** A control point or bezier handle of a curve: shown while its curve is selected, highlighted when it is selected itself. */
  _showCurvePoint(rec, selId, visible, selectedScale, id = rec?.data?.id) {
    if (!rec?.mesh) return;
    rec.mesh.visible = visible && this.helpersVisible;
    if (!rec.mesh.material) return;
    rec.mesh.material.color.setHex(selId === id ? 0xffea00 : (rec.baseColorHex || 0xf59e0b));
    rec.mesh.scale.setScalar(selId === id ? selectedScale : 1.0);
  }

  getCheckerboardTexture() {
    if (this._checkerTexture) return this._checkerTexture;
    const THREE = this.THREE;
    const cvs = document.createElement('canvas');
    cvs.width = 512;
    cvs.height = 512;
    const ctx = cvs.getContext('2d');
    const cells = 8;
    const step = 512 / cells;
    for (let y = 0; y < cells; y++) {
      for (let x = 0; x < cells; x++) {
        const isDark = ((x + y) % 2 === 0);
        ctx.fillStyle = isDark ? '#1e293b' : '#cbd5e1';
        ctx.fillRect(x * step, y * step, step, step);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1;
        ctx.strokeRect(x * step, y * step, step, step);
      }
    }
    const tex = new THREE.CanvasTexture(cvs);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(2, 2);
    this._checkerTexture = tex;
    return tex;
  }

  toggleUserHideHelpers(forceState = undefined) {
    this.userHideHelpers = (forceState !== undefined) ? !!forceState : !this.userHideHelpers;
    const mode = this.viewportDisplayMode || 'shaded';
    const shouldShowHelpers = !this.userHideHelpers && !['depth', 'normal'].includes(mode);
    this.setHelpersVisible(shouldShowHelpers);
    return this.userHideHelpers;
  }

  updateAutoDepthRange(camera = null) {
    const THREE = this.THREE;
    const cam = camera || this.getActiveCamera() || this.orbitCamera;
    if (!cam) return;
    cam.updateMatrixWorld(true);
    const viewMat = cam.matrixWorldInverse;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const box = new THREE.Box3();
    const corners = [
      new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(),
      new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()
    ];

    for (const [id, rec] of this.sceneObjects.entries()) {
      if (!rec || !rec.data || !rec.mesh || rec.parentId) continue;
      if (rec.data.hiddenBySceneLayer) continue;
      const t = rec.data.type;
      if (['camera', 'camera_ref', 'light', 'grid', 'null', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle', 'camera_bg', 'gaussian_splat'].includes(t)) {
        continue;
      }
      const rootObj = rec.rig || rec.mesh;
      if (!rootObj || !rootObj.visible) continue;
      try {
        box.setFromObject(rootObj);
        if (box.isEmpty()) continue;
        const { min, max } = box;
        corners[0].set(min.x, min.y, min.z);
        corners[1].set(min.x, min.y, max.z);
        corners[2].set(min.x, max.y, min.z);
        corners[3].set(min.x, max.y, max.z);
        corners[4].set(max.x, min.y, min.z);
        corners[5].set(max.x, min.y, max.z);
        corners[6].set(max.x, max.y, min.z);
        corners[7].set(max.x, max.y, max.z);
        for (const c of corners) {
          c.applyMatrix4(viewMat);
          const zDist = -c.z;
          if (zDist > 0.05) {
            if (zDist < minZ) minZ = zDist;
            if (zDist > maxZ) maxZ = zDist;
          }
        }
      } catch (e) {}
    }

    if (!this.depthRangeUniforms) {
      this.depthRangeUniforms = { uDepthNear: { value: 0.8 }, uDepthFar: { value: 32.0 } };
    }
    if (isFinite(minZ) && isFinite(maxZ) && maxZ > minZ && this.autoNormalizeDepth !== false) {
      const pad = Math.max(0.15, (maxZ - minZ) * 0.04);
      this.depthRangeUniforms.uDepthNear.value = Math.max(0.1, minZ - pad);
      this.depthRangeUniforms.uDepthFar.value = Math.max(minZ + 1.2, maxZ + pad);
    } else {
      this.depthRangeUniforms.uDepthNear.value = 0.8;
      this.depthRangeUniforms.uDepthFar.value = Math.max(10.0, parseFloat(cam.far) < 500 ? parseFloat(cam.far) : 32.0);
    }
  }

  /**
   * 0.8.7: the viewport depth view shows what the depth pass writes — disparity (white = near) over the depth range
   * the GPU actually sees from this camera (vp_conditioning.measureVisibleDepthRange), not the bounding-box guess
   * through the legacy linear ramp, which turned everything white when one object (a scene module's whole world)
   * spans hundreds of metres. The probe runs between frames whenever the camera or the frame changed.
   */
  updateViewportDepthRange(cam) {
    const u = this.depthRangeUniforms || this._ensureSharedDepthUniforms?.();
    if (!u || !cam) return;
    if (!u.uDepthMode) u.uDepthMode = { value: 1.0 };
    if (!u.uDepthPack) u.uDepthPack = { value: 0.0 };
    u.uDepthMode.value = 1.0;
    u.uDepthPack.value = 0.0;
    cam.updateMatrixWorld(true);
    const key = cam.uuid + '|' + cam.matrixWorld.elements.map(v => v.toFixed(3)).join(',') + '|' + (cam.fov || 0).toFixed(2)
      + '|' + (this.app?.engine?.currentFrame ?? 0);
    const cache = this._viewDepth || (this._viewDepth = new Map());  // per camera: several depth panes don't thrash
    const got = cache.get(cam.uuid);
    if (got && got.key === key) { u.uDepthNear.value = got.near; u.uDepthFar.value = got.far; return; }
    if (got) { u.uDepthNear.value = got.near; u.uDepthFar.value = got.far; } else this.updateAutoDepthRange(cam);
    if (this._viewDepthBusy || typeof this.app?.measureVisibleDepthRange !== 'function') return;
    this._viewDepthBusy = true;
    setTimeout(async () => {
      try {
        if (this.app._isRenderingShotsOutOffscreen) return;
        const r = await this.app.measureVisibleDepthRange([cam], (c) => c);
        cache.set(cam.uuid, { key, near: r.near, far: r.far });
      } catch (e) {
        cache.set(cam.uuid, { key, near: u.uDepthNear.value, far: u.uDepthFar.value });
      } finally {
        this._viewDepthBusy = false;
        this._lastAppliedOffscreenMaterialMode = null;
        this.applyViewportWireframeState();  // the probe left depth materials on everything
        this.render();
      }
    }, 0);
  }

  setViewportDisplayMode(mode = 'shaded') {
    if (mode === 'hide_helpers') {
      this.userHideHelpers = true;
      mode = 'shaded';
    }
    const validModes = ['shaded', 'color', 'graybox', 'depth', 'normal', 'checker', 'wireframe', 'mask'];
    const validMode = validModes.includes(mode) ? mode : 'shaded';
    this.viewportDisplayMode = validMode;
    this._lastAppliedOffscreenMaterialMode = validMode;
    this.wireframeMode = (validMode === 'wireframe');
    const shouldShowHelpers = !this.userHideHelpers && !['depth', 'normal', 'mask'].includes(validMode);
    if (validMode === 'depth') {
      this.updateViewportDepthRange(this.getActiveCamera() || this.orbitCamera);
    }
    this.applyViewportWireframeState();
    this.setHelpersVisible(shouldShowHelpers);
    this.render();
  }

  setOffscreenPassMaterialMode(mode = 'shaded', camera = null) {
    const validModes = ['shaded', 'color', 'graybox', 'depth', 'normal', 'checker', 'wireframe', 'mask'];
    const validMode = validModes.includes(mode) ? mode : 'shaded';
    if (validMode === 'depth') {
      if (this._lockedDepthRange && this.depthRangeUniforms) {
        // v0.7.1: Shots out locks one depth range per shot — no per-frame renormalisation (flicker)
        this.depthRangeUniforms.uDepthNear.value = this._lockedDepthRange.near;
        this.depthRangeUniforms.uDepthFar.value = this._lockedDepthRange.far;
      } else {
        this.updateAutoDepthRange(camera);
      }
    }
    this.setSplatPassMode(validMode);
    if (this.viewportDisplayMode === validMode && this._lastAppliedOffscreenMaterialMode === validMode) {
      return;
    }
    this.viewportDisplayMode = validMode;
    this._lastAppliedOffscreenMaterialMode = validMode;
    this.wireframeMode = (validMode === 'wireframe');
    this.applyViewportWireframeState(validMode);
  }

  _resetColorPassCache() {
    this._colorPassAssignedByUnitId = new Map();
    this._colorPassUsedRgbList = [];
  }

  /** Types that never get a colour-pass colour (shared by the render traversal and the pre-allocation). */
  static COLOR_PASS_SKIP_TYPES = ['camera', 'camera_ref', 'light', 'grid', 'null', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle', 'camera_bg'];

  /** True for a mesh the pass materials apply to (helpers, cameras, focus planes, lines and points excluded). */
  _isPassMaterialMesh(child) {
    if (child.isCamera || child.isLight || child.isCameraHelper || child.isLightHelper || child.isGridHelper || child.isLine || child.isLineSegments || child.isPoints) return false;
    if (child.userData?.isJointMarker || child.userData?.isFocusPlane || child.userData?.isHelper) return false;
    if (child.userData?.rtShaderOnly) return false;  // 0.8.5 reflection layers: shaded look only
    if (child.name === 'CameraFocusPlane' || child.parent?.name === 'CameraFocusPlane' || child.parent?.isCamera) return false;
    let pCheck = child.parent;
    while (pCheck && pCheck !== this.scene) {
      if (pCheck.isCamera || pCheck.name === 'CameraFocusPlane' || pCheck.userData?.isFocusPlane) return false;
      pCheck = pCheck.parent;
    }
    return !!(child.isMesh && child.material);
  }

  /** Name path of a 3D node below `stopAt` ("Body/Back/Leg"): stable across three.js loader versions. */
  _colorPassNamePath(node, stopAt) {
    const parts = [];
    let cur = node;
    let guard = 0;
    while (cur && cur !== stopAt && cur !== this.scene && guard++ < 256) {
      parts.push(String(cur.name || cur.userData?.id || cur.type || ''));
      cur = cur.parent;
    }
    return parts.reverse().join('/');
  }

  /**
   * Scene objects in a canonical order that depends neither on asset load timing nor on how a loader orders a
   * model's nodes: grouped by top-level ancestor id (sorted), root first, then by the record's name path inside
   * its model (creation order only breaks ties between identically named siblings).
   * sceneObjects' own insertion order follows async load completion (splats, FBX), and glTF node order changed in
   * three.js r148 — colour-pass colours, allocated first-come with collision avoidance, depended on both.
   */
  _colorPassOrderedEntries() {
    const entries = [];
    let ins = 0;
    for (const [id, rec] of this.sceneObjects.entries()) {
      let root = rec;
      let guard = 0;
      const names = [];
      while (root && guard++ < 256) {
        const pid = root.parentId || root.data?.parentId;
        if (!pid || !this.sceneObjects.has(pid)) break;
        names.push(String(root.data?.name || root.data?.id || ''));
        root = this.sceneObjects.get(pid);
      }
      const rootId = String(root?.data?.id || id);
      entries.push({ id, rec, ins: ins++, rootId, isRoot: rootId === String(id), path: names.reverse().join('/') });
    }
    entries.sort((a, b) => {
      if (a.rootId !== b.rootId) return a.rootId < b.rootId ? -1 : 1;
      if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1;
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return a.ins - b.ins;
    });
    return entries;
  }

  /**
   * Reset the colour-pass cache and allocate every unit the colour pass will draw, in canonical order.
   * All draw units are collected first and sorted by (top-level root id, name path), so neither record creation
   * order nor a loader's scene-graph order influences the colours. Later resolveHierarchyFlatColor() calls (mesh
   * traversal, splat uniforms, the agent colour map) then hit the cache, so all of them agree.
   */
  preallocateColorPass() {
    // 0.9: the allocation depends only on the scene (edits bump the revision) and its nodes: a render calls this for
    // every colour frame, so it is redone only when one of them changed
    let nodes = 0;
    this.scene.traverse(() => { nodes++; });
    const sig = `${this.app?._sceneRevisionCounter || 0}|${this.sceneObjects.size}|${nodes}`;
    if (sig === this._colorPassSig && this._colorPassAssignedByUnitId) return;
    this._colorPassSig = sig;
    this._resetColorPassCache();
    const reqs = [];
    let seq = 0;
    for (const { rec, rootId } of this._colorPassOrderedEntries()) {
      if (!rec || !rec.data) continue;
      const t = rec.data.type;
      const rootRec = this.sceneObjects.get(rootId);
      const stopAt = (rootRec && (rootRec.rig || rootRec.mesh))?.parent || null;
      if (t === 'gaussian_splat') {
        if (rec.pointsMesh) reqs.push({ rootId, path: this._colorPassNamePath(rec.pointsMesh, stopAt), seq: seq++, rec, child: rec.pointsMesh });
        continue;
      }
      if (!rec.mesh || this.constructor.COLOR_PASS_SKIP_TYPES.includes(t)) continue;
      rec.mesh.traverse?.((child) => {
        if (this._isPassMaterialMesh(child)) reqs.push({ rootId, path: this._colorPassNamePath(child, stopAt), seq: seq++, rec, child });
      });
    }
    reqs.sort((a, b) => {
      if (a.rootId !== b.rootId) return a.rootId < b.rootId ? -1 : 1;
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return a.seq - b.seq;
    });
    for (const r of reqs) this.resolveHierarchyFlatColor(r.rec, r.child);
  }

  _hashString32(str) {
    let h = 2166136261 >>> 0;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  _allocateDistinctColorForUnit(unitId, baseHex, preferExactBase = false, hashKey = null) {
    if (!this._colorPassAssignedByUnitId) this._resetColorPassCache();
    const key = String(unitId || 'default_unit');
    // hashKey: stable identity used to seed the hue (unitId of a model part embeds a traversal counter that differs
    // between three.js loader versions); the cache stays keyed by unitId
    const hk = String(hashKey || key);
    if (this._colorPassAssignedByUnitId.has(key)) {
      return this._colorPassAssignedByUnitId.get(key);
    }

    const THREE = this.THREE;
    const isDistinctEnough = (r, g, b) => {
      if (r + g + b < 95) return false;
      for (const used of this._colorPassUsedRgbList) {
        const dr = r - used[0];
        const dg = g - used[1];
        const db = b - used[2];
        const distSq = dr * dr * 0.30 + dg * dg * 0.59 + db * db * 0.11;
        if (distSq < 900) return false;
      }
      return true;
    };

    const registerColor = (colObj) => {
      const r = Math.round(colObj.r * 255);
      const g = Math.round(colObj.g * 255);
      const b = Math.round(colObj.b * 255);
      const hex = '#' + colObj.getHexString();
      this._colorPassUsedRgbList.push([r, g, b]);
      this._colorPassAssignedByUnitId.set(key, hex);
      return hex;
    };

    let baseCol = null;
    const hsl = { h: 0, s: 0.78, l: 0.56 };
    if (baseHex && typeof baseHex === 'string') {
      try {
        baseCol = new THREE.Color(baseHex);
        baseCol.getHSL(hsl);
      } catch (e) {
        baseCol = null;
      }
    }

    // 1. If the object has a vibrant base color (or explicit custom/override color) not yet used by any other object, use it directly
    const isVibrantBase = Boolean(baseCol && hsl.s > 0.25 && hsl.l > 0.18 && hsl.l < 0.85);
    if ((preferExactBase || isVibrantBase) && baseCol) {
      const r0 = Math.round(baseCol.r * 255);
      const g0 = Math.round(baseCol.g * 255);
      const b0 = Math.round(baseCol.b * 255);
      if (isDistinctEnough(r0, g0, b0)) {
        return registerColor(baseCol);
      }
    }

    // 2. Otherwise combine Object ID + Object Color deterministically and step via golden angle until collision-free
    const normHex = String(baseHex || '').toLowerCase();
    const comboHash = this._hashString32(`${hk}|${normHex}`);
    const idHash = this._hashString32(hk);
    const baseHueDeg = (baseCol && hsl.s > 0.12) ? (hsl.h * 360) : (idHash % 360);
    const idHueOffset = (comboHash % 359) + 1;

    const candCol = new THREE.Color();
    for (let attempt = 0; attempt < 72; attempt++) {
      const hueDeg = (baseHueDeg + idHueOffset * 0.61803398875 * 360 + attempt * 137.507764) % 360;
      const sat = Math.max(0.64, Math.min(0.92, (hsl.s > 0.25 ? hsl.s : 0.76) + (((comboHash + attempt) % 5) - 2) * 0.05));
      const light = Math.max(0.42, Math.min(0.72, (hsl.l > 0.25 && hsl.l < 0.80 ? hsl.l : 0.56) + ((((comboHash >>> 3) + attempt) % 5) - 2) * 0.05));
      candCol.setHSL(((hueDeg % 360) + 360) % 360 / 360, sat, light);
      const r = Math.round(candCol.r * 255);
      const g = Math.round(candCol.g * 255);
      const b = Math.round(candCol.b * 255);
      if (isDistinctEnough(r, g, b) || attempt === 71) {
        return registerColor(candCol);
      }
    }
    return registerColor(candCol);
  }

  resolveHierarchyFlatColor(rec, childMesh) {
    // Walk up from childMesh to find the most specific sceneObjects record owning this mesh
    let startRec = rec;
    if (childMesh) {
      let curObj = childMesh;
      while (curObj && curObj !== this.scene) {
        if (curObj.userData?.id && this.sceneObjects.has(curObj.userData.id)) {
          startRec = this.sceneObjects.get(curObj.userData.id);
          break;
        }
        curObj = curObj.parent;
      }
    }

    const chain = [];
    let curr = startRec;
    const visited = new Set();
    while (curr && !visited.has(curr)) {
      visited.add(curr);
      chain.unshift(curr);
      const pid = curr.parentId || curr.data?.parentId;
      curr = (pid && this.sceneObjects.has(pid)) ? this.sceneObjects.get(pid) : null;
    }

    // 1. Hierarchy with "覆盖整个层级" (overrideHierarchyColor) checked counts as ONE single logical object
    for (const anc of chain) {
      if (anc?.data?.overrideHierarchyColor) {
        const ancId = String(anc.data.id || 'hierarchy_root');
        const ancColor = anc.data.color || '#38bdf8';
        return this._allocateDistinctColorForUnit(ancId, ancColor, true);
      }
    }

    // 2. Otherwise each individual object / sub-part is its own logical object keyed by its object ID + object color
    const isHierarchyRootContainer = Boolean(
      startRec &&
      !startRec.parentId &&
      ((Array.isArray(startRec.childrenIds) && startRec.childrenIds.length > 0) ||
       startRec.isFbxImported ||
       startRec.data?.type === 'group' ||
       startRec.data?.type === 'actor')
    );

    let unitId;
    if (isHierarchyRootContainer && childMesh && childMesh !== startRec.mesh) {
      unitId = childMesh.userData?.id || `${startRec.data?.id || 'root'}::${childMesh.name || childMesh.uuid}`;
    } else if (startRec?.data?.id) {
      if (childMesh && childMesh !== startRec.mesh && !startRec.mesh?.isBone && childMesh.name) {
        unitId = `${startRec.data.id}::${childMesh.name}`;
      } else {
        unitId = String(startRec.data.id);
      }
    } else {
      unitId = childMesh?.uuid || 'default_obj';
    }

    let baseHex = (!isHierarchyRootContainer && startRec?.data?.color) ? startRec.data.color : null;
    if (!baseHex && childMesh) {
      const origMat = Array.isArray(childMesh._savedOriginalMaterial)
        ? childMesh._savedOriginalMaterial[0]
        : (childMesh._savedOriginalMaterial || (Array.isArray(childMesh.material) ? childMesh.material[0] : childMesh.material));
      if (origMat?.color && typeof origMat.color.getHexString === 'function') {
        baseHex = '#' + origMat.color.getHexString();
      }
    }
    const preferExactBase = Boolean(!isHierarchyRootContainer && startRec?.data?.hasCustomColor && startRec?.data?.color);
    // Parts of an imported model: seed the colour with "<top-level id>::<name path>" instead of the part's record id
    // ("node_<model>_<counter>_<name>" — the counter follows loader traversal order, which differs across three.js
    // versions). Top-level objects keep their own (user / agent chosen) id.
    let hashKey = null;
    const topRec = chain[0];
    const isPart = !!(startRec && (startRec.parentId || startRec.data?.parentId)) || (isHierarchyRootContainer && childMesh && childMesh !== startRec.mesh);
    if (isPart && topRec?.data?.id) {
      const topObj = topRec.rig || topRec.mesh;
      const node = (childMesh && childMesh !== startRec.mesh) ? childMesh : (startRec.rig || startRec.mesh);
      if (node) hashKey = `${topRec.data.id}::${this._colorPassNamePath(node, topObj ? topObj.parent : null)}`;
    }
    return this._allocateDistinctColorForUnit(unitId, baseHex || '#38bdf8', preferExactBase, hashKey);
  }

  // v0.7.4: layer -> flat colour used by the `mask` pass (Shots out `object mask` reads this back from the render result)
  getSemanticLayerMaskColors() {
    const layers = Array.isArray(window.studioApp?.sceneLayers) ? window.studioApp.sceneLayers : [];
    const palette = this.constructor.SEMANTIC_LAYER_MASK_PALETTE;
    return layers.map((l, i) => ({
      id: l?.id != null ? String(l.id) : null,
      name: l?.name != null ? String(l.name) : null,
      enabled: l?.enabled !== false,
      color: palette[i % palette.length]
    }));
  }

  resolveSemanticLayerMaskColor(rec, childMesh = null) {
    const SEMANTIC_ID_PALETTE = this.constructor.SEMANTIC_LAYER_MASK_PALETTE || [
      '#ff0000', // Layer 1: Pure Red
      '#00ff00', // Layer 2: Pure Green
      '#0000ff', // Layer 3: Pure Blue
      '#ffff00', // Layer 4: Pure Yellow
      '#ff00ff', // Layer 5: Pure Magenta
      '#00ffff', // Layer 6: Pure Cyan
      '#ff8800', // Layer 7: High-contrast Orange
      '#00ff88'  // Layer 8: High-contrast Mint
    ];
    const app = window.studioApp;
    const layers = Array.isArray(app?.sceneLayers) ? app.sceneLayers : [];
    // 0.8.7: the record that owns this mesh (a scene module part, an imported model part), not the one being traversed
    for (let o = childMesh; o && o !== this.scene; o = o.parent) {
      const own = o.userData?.id && this.sceneObjects.get(o.userData.id);
      if (own) { rec = own; break; }
    }
    if (layers.length > 0 && rec && rec.data?.id) {
      const candidateIds = [rec.data.id];
      let cur = rec;
      let guard = 0;
      while (cur && cur.parentId && this.sceneObjects.has(cur.parentId) && guard < 16) {
        candidateIds.push(cur.parentId);
        cur = this.sceneObjects.get(cur.parentId);
        guard++;
      }
      // the nearest record wins (a part in Layer2 below a module in Layer1 is Layer2), like the layer visibility
      for (const cid of candidateIds) {
        for (let lIdx = 0; lIdx < layers.length; lIdx++) {
          const layer = layers[lIdx];
          if (!layer || layer.enabled === false || !Array.isArray(layer.objectIds)) continue;
          if (layer.objectIds.includes(cid)) return SEMANTIC_ID_PALETTE[lIdx % SEMANTIC_ID_PALETTE.length];
        }
      }
    }
    return '#ffffff';
  }

  _getSharedFlatColorMaterial(hexCol, isSkinned) {
    if (!this._sharedFlatColorMatPool) this._sharedFlatColorMatPool = new Map();
    const key = `${String(hexCol || '#ffffff').toLowerCase()}_${isSkinned ? 1 : 0}`;
    let mat = this._sharedFlatColorMatPool.get(key);
    if (!mat) {
      mat = new this.THREE.MeshBasicMaterial({
        color: new this.THREE.Color(hexCol || '#ffffff'),
        skinning: !!isSkinned,
        side: this.THREE.DoubleSide
      });
      this._sharedFlatColorMatPool.set(key, mat);
    }
    return mat;
  }

  /**
   * 0.8.7 WebGPU: a pass material for one original node material that keeps what shapes the surface — its positionNode
   * (vertex displacement: wind, bent tracks) and its alpha cut-out — so depth / normal / colour / mask line up with the
   * beauty pass. Cached on the original per pass material.
   */
  _passVariant(passMat, orig) {
    const THREE = this.THREE;
    if (!passMat || !orig || Array.isArray(orig) || !orig.isNodeMaterial || !this.renderer?.isWebGPURenderer) return passMat;
    const cut = orig.alphaTest > 0 && (orig.map || orig.opacityNode);
    if (!orig.positionNode && !cut) return passMat;
    const cache = orig.userData.__rtPassVariants || (orig.userData.__rtPassVariants = new Map());
    let v = cache.get(passMat);
    if (!v) {
      v = passMat.isNodeMaterial ? passMat.clone() : Object.assign(new THREE.MeshBasicNodeMaterial(), { color: passMat.color?.clone?.() });
      for (const k of ['colorNode', 'normalNode']) if (passMat[k]) v[k] = passMat[k];
      if (passMat.isMeshNormalMaterial) v = new THREE.MeshNormalNodeMaterial();
      v.positionNode = orig.positionNode || null;
      v.side = orig.side;
      if (cut) {
        v.alphaTest = orig.alphaTest;
        v.opacityNode = orig.opacityNode || THREE.TSL.texture(orig.map).a;
      }
      cache.set(passMat, v);
    }
    return v;
  }

  _getSharedPassMaterial(mode, isSkinned) {
    const THREE = this.THREE;
    if (!this._sharedPassMatPool) this._sharedPassMatPool = new Map();
    const key = `${mode}_${isSkinned ? 1 : 0}`;
    if (this._sharedPassMatPool.has(key)) return this._sharedPassMatPool.get(key);
    let mat = null;
    if (mode === 'graybox') {
      mat = new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.62,
        metalness: 0.08,
        skinning: !!isSkinned
      });
    } else if (mode === 'normal') {
      mat = new THREE.MeshNormalMaterial({
        skinning: !!isSkinned
      });
    } else if (mode === 'checker') {
      mat = new THREE.MeshStandardMaterial({
        map: this.getCheckerboardTexture(),
        roughness: 0.5,
        metalness: 0.05,
        skinning: !!isSkinned
      });
    } else if (mode === 'depth') {
      if (!this.depthRangeUniforms) {
        this.depthRangeUniforms = { uDepthNear: { value: 0.8 }, uDepthFar: { value: 32.0 } };
      }
      const dUniforms = this.depthRangeUniforms;
      // v0.7.1: uDepthMode 0 = legacy viewport ramp, 1 = inverse depth / disparity (Depth-Anything / MiDaS convention,
      // near = white), 2 = metric linear 0..far (probing). uDepthPack 1 = lossless 16-bit in R(hi) G(lo), B = coverage.
      if (!dUniforms.uDepthMode) dUniforms.uDepthMode = { value: 0.0 };
      if (!dUniforms.uDepthPack) dUniforms.uDepthPack = { value: 0.0 };
      if (this.renderer?.isWebGPURenderer && THREE.TSL && THREE.MeshBasicNodeMaterial) {
        // 0.8.7 WebGPU: the same depth encodings as the GLSL patch below, as a TSL colour node (node materials have
        // no onBeforeCompile). reference() reads the shared uniform objects every frame.
        const T = THREE.TSL;
        const near = T.reference('value', 'float', dUniforms.uDepthNear), far = T.reference('value', 'float', dUniforms.uDepthFar);
        const dMode = T.reference('value', 'float', dUniforms.uDepthMode), dPack = T.reference('value', 'float', dUniforms.uDepthPack);
        const d = T.positionView.z.negate();
        const ramp = T.clamp(T.float(1).sub(d.sub(near).div(T.max(far.sub(near), 0.5)).mul(0.92)), 0.05, 1.0);
        const invN = T.float(1).div(T.max(near, 1e-4)), invF = T.float(1).div(T.max(far, near.add(1e-4)));
        const inverse = T.clamp(T.float(1).div(T.max(d, 1e-4)).sub(invF).div(T.max(invN.sub(invF), 1e-6)), 0.0, 1.0);
        const metric = T.clamp(d.div(T.max(far, 1e-4)), 0.0, 1.0);
        const normD = T.select(dMode.lessThan(0.5), ramp, T.select(dMode.lessThan(1.5), inverse, metric));
        const q = T.floor(normD.mul(65535.0).add(0.5)), hi = T.floor(q.div(256.0));
        mat = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, fog: false });
        mat.colorNode = T.select(dPack.greaterThan(0.5), T.vec3(hi.div(255.0), q.sub(hi.mul(256.0)).div(255.0), 1.0), T.vec3(normD));
        mat.toneMapped = false;
        this._sharedPassMatPool.set(key, mat);
        return mat;
      }
      mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        skinning: !!isSkinned,
        side: THREE.DoubleSide
      });
      mat.onBeforeCompile = (shader) => {
        // three.js upgrade (U1): the depth pass rewrites two lines of the built-in MeshBasic shader. If a three.js
        // version renames them the replace would silently do nothing and every depth frame would be plain white —
        // fail loudly instead.
        const VS_ANCHOR = '#include <project_vertex>';
        const FS_ANCHOR = 'vec4 diffuseColor = vec4( diffuse, opacity );';
        if (!shader.vertexShader.includes(VS_ANCHOR) || !shader.fragmentShader.includes(FS_ANCHOR)) {
          const msg = '[RT 3D VP Studio] depth pass: built-in shader anchors not found (three.js ' + (THREE.REVISION || '?') + ') — depth output would be wrong';
          console.error(msg);
          this._depthPassShaderError = msg;
          throw new Error(msg);
        }
        shader.uniforms.uDepthNear = dUniforms.uDepthNear;
        shader.uniforms.uDepthFar = dUniforms.uDepthFar;
        shader.uniforms.uDepthMode = dUniforms.uDepthMode;
        shader.uniforms.uDepthPack = dUniforms.uDepthPack;
        shader.vertexShader = 'varying float vSparkLinearDepth;\n' + shader.vertexShader.replace(
          '#include <project_vertex>',
          '#include <project_vertex>\n  vSparkLinearDepth = -mvPosition.z;'
        );
        shader.fragmentShader = 'uniform float uDepthNear;\nuniform float uDepthFar;\nuniform float uDepthMode;\nuniform float uDepthPack;\nvarying float vSparkLinearDepth;\n' + shader.fragmentShader.replace(
          'vec4 diffuseColor = vec4( diffuse, opacity );',
          [
            'float normD;',
            '  if (uDepthMode < 0.5) {',
            '    float spanD = max(0.5, uDepthFar - uDepthNear);',
            '    normD = clamp(1.0 - (vSparkLinearDepth - uDepthNear) / spanD * 0.92, 0.05, 1.0);',
            '  } else if (uDepthMode < 1.5) {',
            '    float invN = 1.0 / max(uDepthNear, 1e-4);',
            '    float invF = 1.0 / max(uDepthFar, uDepthNear + 1e-4);',
            '    normD = clamp((1.0 / max(vSparkLinearDepth, 1e-4) - invF) / max(invN - invF, 1e-6), 0.0, 1.0);',
            '  } else {',
            '    normD = clamp(vSparkLinearDepth / max(uDepthFar, 1e-4), 0.0, 1.0);',
            '  }',
            '  vec3 depthRGB = vec3(normD);',
            '  if (uDepthPack > 0.5) {',
            '    float q = floor(normD * 65535.0 + 0.5);',
            '    float hi = floor(q / 256.0);',
            '    depthRGB = vec3(hi / 255.0, (q - hi * 256.0) / 255.0, 1.0);',
            '  }',
            '  vec4 diffuseColor = vec4( depthRGB, opacity );'
          ].join('\n')
        );
      };
    }
    if (mat) this._sharedPassMatPool.set(key, mat);
    return mat;
  }

  applyViewportWireframeState(overrideMode = null) {
    const mode = overrideMode || this.viewportDisplayMode || 'shaded';
    if (mode === 'color') {
      // allocate before the splat uniforms are set, in load-order-independent order
      this.preallocateColorPass();
    }
    this.setSplatPassMode?.(mode);
    const isWire = (mode === 'wireframe');
    if (this.shadowPlane) {
      this.shadowPlane.visible = (mode === 'shaded' && !this.app?._isRenderingShotsOutOffscreen && !this.sceneHasOwnGround());
    }
    for (const [id, rec] of this.sceneObjects.entries()) {
      if (!rec || !rec.data || !rec.mesh) continue;
      const t = rec.data.type;
      if (t === 'gaussian_splat' || this.constructor.COLOR_PASS_SKIP_TYPES.includes(t)) {
        continue;
      }
      const isModule = rec.isModulePart || t === 'scene_module';
      rec.mesh.traverse?.((child) => {
        if (child.userData?.rtShaderOnly) child.visible = (mode === 'shaded' || mode === 'wireframe');
        if (child.userData?.rtWireOnly) child.visible = isWire;
        // 0.8.7: a scene module's points / lines / additive or soft (transparent, no depth write) meshes are effects
        // (lamp glows, rain streaks, dust motes, puffs): light and haze, not surfaces — beauty only, never in data
        // passes. Swapped to an invisible material (not .visible, which the module's code may own).
        const mat = child.isMesh && (child._savedOriginalMaterial || child.material);
        const effect = child.isPoints || child.isLine
          || (mat && (mat.blending === this.THREE.AdditiveBlending || (mat.transparent && mat.depthWrite === false)));
        if (isModule && effect) {
          if (!child._savedOriginalMaterial) child._savedOriginalMaterial = child.material;
          child.material = (mode === 'shaded' || mode === 'wireframe') ? child._savedOriginalMaterial
            : (this._hiddenPassMaterial || (this._hiddenPassMaterial = Object.assign(new this.THREE.PointsMaterial(), { visible: false })));
          return;
        }
        if (this._isPassMaterialMesh(child)) {
          if (!child._savedOriginalMaterial) {
            child._savedOriginalMaterial = child.material;
          }
          const isSkinned = !!child.isSkinnedMesh;
          if (mode === 'color') {
            const hexCol = this.resolveHierarchyFlatColor(rec, child);
            child.material = this._passVariant(this._getSharedFlatColorMaterial(hexCol, isSkinned), child._savedOriginalMaterial);
          } else if (mode === 'mask') {
            const maskHex = this.resolveSemanticLayerMaskColor(rec, child);
            child.material = this._passVariant(this._getSharedFlatColorMaterial(maskHex, isSkinned), child._savedOriginalMaterial);
          } else if (mode === 'graybox' || mode === 'normal' || mode === 'depth' || mode === 'checker') {
            child.material = this._passVariant(this._getSharedPassMaterial(mode, isSkinned), child._savedOriginalMaterial);
          } else {
            child.material = child._savedOriginalMaterial;
            const mats = Array.isArray(child.material) ? child.material : [child.material];
            mats.forEach(m => {
              if (!m) return;
              if (m._origWireframe === undefined) {
                m._origWireframe = !!m.wireframe;
              }
              // 0.9: only a real change needs a rebuild (this runs for every mesh at every pass switch of a render)
              const wf = isWire ? true : m._origWireframe;
              if (m.wireframe !== wf) { m.wireframe = wf; m.needsUpdate = true; }
            });
          }
        }
      });
    }
    this.app?.particles?.applyPassMode(mode);  // 0.8.5 particles: shader always, mask only when asked, never in data passes
  }

  getUniqueName(desiredName, currentId = null) {
    if (!desiredName || typeof desiredName !== 'string') desiredName = 'Object';
    desiredName = desiredName.trim();

    const existingNames = new Set();
    for (const [id, rec] of this.sceneObjects.entries()) {
      if (currentId && id === currentId) continue;
      if (rec && rec.data && rec.data.name) {
        existingNames.add(rec.data.name.trim());
      }
    }

    if (!existingNames.has(desiredName)) {
      return desiredName;
    }

    let base = desiredName;
    let counter = 1;
    const dotMatch = desiredName.match(/^(.*?)\.(\d{3,})$/);
    if (dotMatch) {
      base = dotMatch[1];
      counter = parseInt(dotMatch[2], 10) + 1;
    } else {
      const parenMatch = desiredName.match(/^(.*?)\s*\((\d+)\)$/);
      if (parenMatch) {
        base = parenMatch[1];
        counter = parseInt(parenMatch[2], 10) + 1;
      }
    }

    let candidate = `${base}.${String(counter).padStart(3, '0')}`;
    while (existingNames.has(candidate)) {
      counter++;
      candidate = `${base}.${String(counter).padStart(3, '0')}`;
    }
    return candidate;
  }

  updateJointMarkers(rec) {
    if (!rec || !rec.bones || !rec.boneMarkers) return;
    const tempPos = new this.THREE.Vector3();
    for (let i = 0; i < rec.bones.length; i++) {
      const b = rec.bones[i];
      const m = rec.boneMarkers[i];
      if (b && m) {
        b.getWorldPosition(tempPos);
        m.position.copy(tempPos);
        if (m.userData?.isNonAnatomical) {
          m.visible = false;
        }
      }
    }
  }

  setTargetResolution(width, height) {
    this.targetResolution = { width, height };
    this.targetAspect = width / height;

    if (this.directorCamera) {
      this.directorCamera.aspect = this.targetAspect;
      this.directorCamera.updateProjectionMatrix();
      if (this.directorCameraHelper) {
        this.directorCameraHelper.update();
      }
    }
    this.onWindowResize();
    this.render();
  }

  // --- ENTITY CREATION METHODS ---

  createNullObject(data = {}) {
    const THREE = this.THREE;
    const id = data.id || `null_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const name = data.name || this.getUniqueName("Null (空物体层级)");
    const pos = Array.isArray(data.pos) ? [...data.pos] : [0, 0, 0];
    const rot = Array.isArray(data.rot) ? [...data.rot] : [0, 0, 0];
    const scale = Array.isArray(data.scale) ? [...data.scale] : [1, 1, 1];
    const rotOrder = data.rotationOrder || "XYZ";
    const parentId = data.parentId || null;

    if (this.sceneObjects.has(id)) {
      const existing = this.sceneObjects.get(id);
      if (existing.mesh) {
        existing.mesh.position.set(pos[0], pos[1], pos[2]);
        existing.mesh.rotation.order = rotOrder;
        existing.mesh.rotation.set(rot[0] * Math.PI / 180, rot[1] * Math.PI / 180, rot[2] * Math.PI / 180, rotOrder);
        existing.mesh.scale.set(scale[0], scale[1], scale[2]);
        existing.mesh.updateMatrixWorld(true);
      }
      existing.data.pos = pos;
      existing.data.rot = rot;
      existing.data.scale = scale;
      existing.data.rotationOrder = rotOrder;
      if (data.overrideHierarchyColor !== undefined) existing.data.overrideHierarchyColor = !!data.overrideHierarchyColor;
      if (data.hasCustomColor !== undefined) existing.data.hasCustomColor = !!data.hasCustomColor;
      if (data.color) existing.data.color = data.color;
      if (data.keyframes) existing.data.keyframes = JSON.parse(JSON.stringify(data.keyframes));
      if (data.originalKeyframes) existing.data.originalKeyframes = JSON.parse(JSON.stringify(data.originalKeyframes));
      return existing;
    }

    const group = new THREE.Group();
    group.name = name;
    group.position.set(pos[0], pos[1], pos[2]);
    group.rotation.order = rotOrder;
    group.rotation.set(rot[0] * Math.PI / 180, rot[1] * Math.PI / 180, rot[2] * Math.PI / 180, rotOrder);
    group.scale.set(scale[0], scale[1], scale[2]);
    group.userData = { id, type: "null" };

    // Subtle 3-axis Null locator crosshair helper
    const pts = [
      -0.35, 0, 0,  0.35, 0, 0,
       0, -0.35, 0, 0,  0.35, 0,
       0, 0, -0.35, 0, 0,  0.35
    ];
    const axesGeo = new THREE.BufferGeometry();
    axesGeo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    const axesMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.65,
      depthWrite: false
    });
    const nullAxesHelper = new THREE.LineSegments(axesGeo, axesMat);
    nullAxesHelper.visible = this.helpersVisible;
    this.disableHelperShadowAndRaycast(nullAxesHelper);
    group.add(nullAxesHelper);

    if (parentId && this.sceneObjects.has(parentId)) {
      const parentRec = this.sceneObjects.get(parentId);
      if (parentRec && parentRec.mesh) {
        parentRec.mesh.add(group);
        parentRec.childrenIds = parentRec.childrenIds || [];
        if (!parentRec.childrenIds.includes(id)) parentRec.childrenIds.push(id);
        if (parentRec.data) parentRec.data.childrenIds = parentRec.childrenIds;
      } else {
        this.scene.add(group);
      }
    } else {
      this.scene.add(group);
    }
    group.updateMatrixWorld(true);

    const objRecord = {
      data: {
        id,
        name,
        type: "null",
        pos,
        rot,
        scale,
        rotationOrder: rotOrder,
        parentId: parentId,
        childrenIds: [],
        isExpanded: true,
        overrideHierarchyColor: !!data.overrideHierarchyColor,
        hasCustomColor: !!data.hasCustomColor,
        color: data.color || "#38bdf8",
        keyframes: data.keyframes ? JSON.parse(JSON.stringify(data.keyframes)) : {},
        originalKeyframes: data.originalKeyframes ? JSON.parse(JSON.stringify(data.originalKeyframes)) : null
      },
      mesh: group,
      nullAxesHelper,
      parentId: parentId,
      childrenIds: [],
      isExpanded: true
    };

    this.sceneObjects.set(id, objRecord);
    return objRecord;
  }

  /**
   * Grid (type 'plane'): a flat subdivided plane like a DCC grid/plane primitive — horizontal (XZ, normal +Y),
   * 5 x 5 m, at the origin, rotation [0,0,0]. `size` [width X, length Z], `divisions` [x, z]. The wire overlay is
   * a viewport aid only (hidden in every render pass).
   */
  createPlane(data = {}) {
    const THREE = this.THREE;
    const id = data.id || `plane_${Date.now()}`;
    const name = data.name || this.getUniqueName('Grid');
    const color = data.color || '#8b9099';
    const { size, divisions } = normalizePlaneParams(data);
    const geo = this._planeGeometry(size, divisions);
    const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: 0.8, metalness: 0, side: THREE.DoubleSide });
    mat.shadowSide = THREE.FrontSide;
    const mesh = new THREE.Mesh(geo, mat);
    const pos = Array.isArray(data.pos) ? data.pos.map(Number) : [0, 0, 0];
    const rot = Array.isArray(data.rot) ? data.rot.map(Number) : [0, 0, 0];
    const scale = Array.isArray(data.scale) ? data.scale.map(Number) : [1, 1, 1];
    mesh.position.set(pos[0] || 0, pos[1] || 0, pos[2] || 0);
    mesh.rotation.set((rot[0] || 0) * Math.PI / 180, (rot[1] || 0) * Math.PI / 180, (rot[2] || 0) * Math.PI / 180);
    mesh.scale.set(scale[0] ?? 1, scale[1] ?? 1, scale[2] ?? 1);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    const wire = new THREE.LineSegments(new THREE.WireframeGeometry(geo),
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.22, depthWrite: false }));
    wire.userData.rtViewportOnly = true;
    wire.userData.rtWireOnly = true;  // surface grid lines: wireframe view only (applyViewportWireframeState)
    wire.visible = !!this.wireframeMode;
    wire.raycast = () => {};
    mesh.add(wire);
    mesh.userData = { id, type: 'plane' };
    this.scene.add(mesh);
    const objRecord = {
      data: { id, name, type: 'plane', color, size: [...size], divisions: [...divisions],
              pos: [mesh.position.x, mesh.position.y, mesh.position.z], rot: [...rot], scale: [...scale], keyframes: {} },
      mesh
    };
    this.sceneObjects.set(id, objRecord);
    this.render();
    return objRecord;
  }

  _planeGeometry(size, divisions) {
    const geo = new this.THREE.PlaneGeometry(size[0], size[1], divisions[0], divisions[1]);
    geo.rotateX(-Math.PI / 2);
    return geo;
  }

  _createPrimitiveMesh(type, defaultName, defaultColor, geo, defaultY, data = {}, extraData = {}) {
    const THREE = this.THREE;
    const id = data.id || `${type}_${Date.now()}`;
    const name = data.name || (type === 'triangle' ? defaultName : this.getUniqueName(defaultName));
    const color = data.color || defaultColor;
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      roughness: type === 'sphere' ? 0.3 : 0.4,
      metalness: type === 'sphere' ? 0.2 : 0.1
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.position.set(data.pos?.[0] || 0, data.pos?.[1] ?? defaultY, data.pos?.[2] || 0);
    if (data.rot) mesh.rotation.set(data.rot[0] * Math.PI / 180, data.rot[1] * Math.PI / 180, data.rot[2] * Math.PI / 180);
    if (data.scale) mesh.scale.set(data.scale[0], data.scale[1], data.scale[2]);
    const objRecord = {
      data: {
        id,
        name,
        type,
        color,
        ...extraData,
        keyframes: data.keyframes !== undefined ? data.keyframes : {}
      },
      mesh
    };
    mesh.userData = { id, type };
    this.scene.add(mesh);
    this.sceneObjects.set(id, objRecord);
    return objRecord;
  }

  createCube(data = {}) {
    const size = data.size || [2, 2, 2];
    const geo = new this.THREE.BoxGeometry(size[0], size[1], size[2]);
    return this._createPrimitiveMesh('cube', 'Cube', '#3498db', geo, size[1] / 2, data, {
      size: [...size],
      pos: [data.pos?.[0] || 0, data.pos?.[1] || size[1] / 2, data.pos?.[2] || 0]
    });
  }

  createSphere(data = {}) {
    const radius = data.radius || 1;
    const segments = data.segments || 32;
    const geo = new this.THREE.SphereGeometry(radius, segments, segments);
    return this._createPrimitiveMesh('sphere', 'Sphere', '#e74c3c', geo, radius, data, { radius, segments });
  }

  createCylinder(data = {}) {
    const radius = data.radius || 1;
    const height = data.height || 3;
    const geo = new this.THREE.CylinderGeometry(radius, radius, height, 32);
    return this._createPrimitiveMesh('cylinder', 'Cylinder', '#2ecc71', geo, height / 2, data, { radius, height });
  }

  createTriangle(data = {}) {
    const radius = data.radius || 1.5;
    const height = data.height || 3;
    const segments = data.segments || 3;
    const geo = new this.THREE.ConeGeometry(radius, height, segments);
    return this._createPrimitiveMesh('triangle', 'Cone / Pyramid', '#f39c12', geo, height / 2, data, { radius, height, segments });
  }

  fovToFocalLength(fovDeg) {
    const f = Math.max(8, Math.min(150, parseFloat(fovDeg) || 50));
    const rad = (f * Math.PI) / 360.0;
    const tanVal = Math.tan(rad);
    if (tanVal <= 0.0001) return 50;
    return parseFloat((12.0 / tanVal).toFixed(1));
  }

  focalLengthToFov(mm) {
    const m = Math.max(8, Math.min(300, parseFloat(mm) || 35));
    const fovDeg = (360.0 / Math.PI) * Math.atan(12.0 / m);
    return parseFloat(Math.max(10, Math.min(120, fovDeg)).toFixed(1));
  }

  createFocusPlaneHelper(colorHex = '#38bdf8') {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.name = 'CameraFocusPlane';

    const planeGeo = new THREE.PlaneGeometry(1, 1);
    const planeMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(colorHex),
      transparent: true,
      opacity: 0.08,
      side: THREE.DoubleSide,
      depthWrite: false
    });
    const planeMesh = new THREE.Mesh(planeGeo, planeMat);
    planeMesh.userData = { isFocusPlane: true, isHelper: true };
    planeMesh.raycast = () => {};
    group.add(planeMesh);

    // Border & center reticle crosshair in unit space [-0.5, 0.5]
    const pts = [
      // Outer rectangle
      -0.5, -0.5, 0,   0.5, -0.5, 0,
       0.5, -0.5, 0,   0.5,  0.5, 0,
       0.5,  0.5, 0,  -0.5,  0.5, 0,
      -0.5,  0.5, 0,  -0.5, -0.5, 0,
      // Center focus crosshair
      -0.08, 0, 0,     0.08, 0, 0,
       0, -0.08, 0,    0,  0.08, 0,
      // Inner focus bracket corners
      -0.18, -0.18, 0, -0.12, -0.18, 0,
      -0.18, -0.18, 0, -0.18, -0.12, 0,
       0.18, -0.18, 0,  0.12, -0.18, 0,
       0.18, -0.18, 0,  0.18, -0.12, 0,
       0.18,  0.18, 0,  0.12,  0.18, 0,
       0.18,  0.18, 0,  0.18,  0.12, 0,
      -0.18,  0.18, 0, -0.12,  0.18, 0,
      -0.18,  0.18, 0, -0.18,  0.12, 0
    ];
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const lineMat = new THREE.LineBasicMaterial({
      color: new THREE.Color(colorHex),
      transparent: true,
      opacity: 0.65,
      depthWrite: false
    });
    const lines = new THREE.LineSegments(lineGeo, lineMat);
    lines.raycast = () => {};
    group.add(lines);
    group.raycast = () => {};

    lines.userData = { isFocusPlane: true, isHelper: true };
    group.userData = { planeMesh, lines, isFocusPlane: true, isHelper: true };
    return group;
  }

  updateCameraFocusPlane(record) {
    if (!record || !record.mesh || !record.focusPlaneGroup) return;
    const cam = record.mesh;
    const d = Math.max(0.3, parseFloat(record.data.focusDistance) || 3.8);
    const fov = parseFloat(cam.fov || record.data.fov) || 50;
    const aspect = this.targetAspect || cam.aspect || (16 / 9);

    const h = 2.0 * d * Math.tan((fov * Math.PI) / 360.0);
    const w = h * aspect;

    record.focusPlaneGroup.position.set(0, 0, -d);
    record.focusPlaneGroup.scale.set(Math.max(0.1, w), Math.max(0.1, h), 1);

    const isAuto = !!record.data.autoFocusTarget;
    const tint = isAuto ? '#10b981' : (record.data.color || '#38bdf8');
    const { planeMesh, lines } = record.focusPlaneGroup.userData || {};
    if (planeMesh?.material) planeMesh.material.color.set(tint);
    if (lines?.material) lines.material.color.set(tint);
  }

  getCameras() {
    const list = [];
    for (const [id, rec] of this.sceneObjects) {
      if (rec.data && rec.data.type === 'camera') {
        list.push(rec);
      }
    }
    return list;
  }

  getCameraRootObjectInfo(camIdOrRec) {
    const rec = (typeof camIdOrRec === 'string') ? this.sceneObjects.get(camIdOrRec) : camIdOrRec;
    if (!rec || !rec.data) {
      return { rootObjectId: null, rootObjectName: null, qualifiedName: '' };
    }
    const camName = rec.data.name || rec.data.id || 'Camera';
    let cur = rec;
    let topRec = null;
    const visited = new Set([rec.data.id]);
    while (cur && cur.parentId && this.sceneObjects.has(cur.parentId) && !visited.has(cur.parentId)) {
      visited.add(cur.parentId);
      cur = this.sceneObjects.get(cur.parentId);
      if (cur) topRec = cur;
    }
    const rootObjectId = (topRec && topRec.data?.id !== rec.data.id)
      ? topRec.data.id
      : (rec.data.rootObjectId || rec.rootObjectId || null);
    const rootObjectName = (topRec && topRec.data?.id !== rec.data.id)
      ? (topRec.data.name || topRec.data.fileName || topRec.data.id)
      : (rec.data.rootObjectName || rec.rootObjectName || null);
    const qualifiedName = rootObjectName ? `${rootObjectName}.${camName}` : camName;
    return { rootObjectId, rootObjectName, qualifiedName };
  }

  resolveCameraRecordBySpec(spec) {
    if (!spec) return null;
    const specObj = (typeof spec === 'string') ? { id: spec } : spec;
    const rawId = specObj.cameraId || specObj.id || null;
    const reqRootName = specObj.rootObjectName || null;
    const reqCamName = specObj.cameraName || specObj.name || null;
    const reqQualName = specObj.qualifiedCameraName || specObj.qualifiedName || null;

    const isSpecFromStageIn = !!(specObj.isFromSceneIn || specObj.isFromStageIn || (rawId && String(rawId).startsWith('up_cam_')));
    const verifyRootMatch = (cRec) => {
      if (!cRec || !cRec.data || (cRec.data.type !== 'camera' && cRec.data.type !== 'camera_ref')) return false;
      if (!cRec.isFbxImported && !cRec.data.isFbxImported) {
        const isRecFromStageIn = !!(cRec.isFromSceneIn || cRec.data.isFromSceneIn || String(cRec.data.id).startsWith('up_cam_'));
        if (isSpecFromStageIn !== isRecFromStageIn) return false;
      }
      if (!reqRootName) return true;
      const info = this.getCameraRootObjectInfo(cRec);
      if (!info.rootObjectName) return true;
      return info.rootObjectName === reqRootName;
    };

    if (rawId && this.sceneObjects.has(rawId)) {
      const directRec = this.sceneObjects.get(rawId);
      if (verifyRootMatch(directRec)) return directRec;
    }

    if (rawId) {
      const strippedId = String(rawId).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
      if (strippedId !== rawId && this.sceneObjects.has(strippedId)) {
        const sRec = this.sceneObjects.get(strippedId);
        if (verifyRootMatch(sRec)) return sRec;
      }
      for (const [cid, cRec] of this.sceneObjects.entries()) {
        if (!cRec || !cRec.data || (cRec.data.type !== 'camera' && cRec.data.type !== 'camera_ref')) continue;
        const cStripped = String(cid).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
        if ((cid === rawId || cStripped === strippedId || cRec.data.origCameraId === rawId || cRec.data.origCameraId === strippedId) && verifyRootMatch(cRec)) {
          return cRec;
        }
      }
    }

    if (reqCamName || reqQualName) {
      for (const [, cRec] of this.sceneObjects.entries()) {
        if (!cRec || !cRec.data || (cRec.data.type !== 'camera' && cRec.data.type !== 'camera_ref')) continue;
        const info = this.getCameraRootObjectInfo(cRec);
        if (reqRootName && (info.rootObjectName || '') !== reqRootName) continue;
        if (!reqRootName && info.rootObjectName && specObj.rootObjectName === null) {
          // If spec explicitly had rootObjectName: null (standalone), prefer standalone first
          continue;
        }
        const normReqQual = reqQualName ? String(reqQualName).replace(":", ".") : null;
        const normInfoQual = info.qualifiedName ? String(info.qualifiedName).replace(":", ".") : null;
        if ((normReqQual && normInfoQual === normReqQual) || (reqCamName && cRec.data.name === reqCamName)) {
          return cRec;
        }
      }
    }
    return null;
  }

  setActiveCamera(id) {
    if (!this.sceneObjects.has(id)) return false;
    const rec = this.sceneObjects.get(id);
    if (!rec || (rec.data.type !== 'camera' && rec.data.type !== 'camera_ref')) return false;
    rec.data.type = 'camera';

    this.activeCameraId = id;
    for (const [cId, cRec] of this.sceneObjects) {
      if (cRec.data && cRec.data.type === 'camera') {
        cRec.data.is_active = (cId === id);
        if (cRec.helper) {
          cRec.helper.visible = (this.activeCameraMode !== 'director' || cId !== id) && this.helpersVisible;
          cRec.helper.update();
        }
        if (cRec.focusPlaneGroup) {
          cRec.focusPlaneGroup.visible = (this.activeCameraMode !== 'director' || cId !== id) && this.helpersVisible;
        }
      }
    }

    this.directorCamera = rec.mesh;
    this.directorCameraHelper = rec.helper;

    if (this.directorCamera) {
      this.directorCamera.aspect = this.targetAspect || (16 / 9);
      this.directorCamera.updateProjectionMatrix();
    }
    this.updateCameraBackgroundPlanes();
    return true;
  }

  createCamera(data = {}) {
    const THREE = this.THREE;
    let id = data.id;
    if (!id) {
      if (!this.sceneObjects.has('director_cam_1')) {
        id = 'director_cam_1';
      } else {
        let counter = 2;
        while (this.sceneObjects.has('director_cam_' + counter) || this.sceneObjects.has('camera_' + counter)) {
          counter++;
        }
        id = 'director_cam_' + counter;
      }
    }
    let rawCamName = data.name || (id === 'director_cam_1' ? 'Camera1' : ('Camera' + id.replace('director_cam_', '').replace('camera_', '')));
    rawCamName = String(rawCamName).replace(/^Director\s+Camera\s*/i, 'Camera');
    const name = rawCamName;

    if (this.sceneObjects.has(id)) {
      const existing = this.sceneObjects.get(id);
      if (data.keyframes) existing.data.keyframes = data.keyframes;
      if (data.pos) existing.mesh.position.set(data.pos[0], data.pos[1], data.pos[2]);
      if (data.rot) existing.mesh.rotation.set(data.rot[0] * Math.PI / 180, data.rot[1] * Math.PI / 180, data.rot[2] * Math.PI / 180);
      if (data.fov) {
        existing.data.fov = data.fov;
        existing.mesh.fov = data.fov;
        existing.mesh.updateProjectionMatrix();
      }
      return existing;
    }
    const fov = data.fov || 50;
    const aspect = this.targetAspect || (16 / 9);
    const initNear = data.near !== undefined ? parseFloat(data.near) : 0.5;
    // 0.8.7: standard three.js scenes (lighting "standard") are often kilometres deep: 2000 m default far plane there
    const defFar = window.RT_VP_LIGHTING_PROFILE === 'standard' ? 2000 : 100;
    const initFar = data.far !== undefined ? Math.max(0, Math.min(10000, parseFloat(data.far))) : defFar;

    const rotOrder = data.rotationOrder || 'YXZ';
    const parentId = data.parentId || null;
    const camera = new THREE.PerspectiveCamera(fov, aspect, initNear, Math.max(initNear + 0.01, initFar));
    camera.position.set(data.pos?.[0] !== undefined ? data.pos[0] : 0, data.pos?.[1] !== undefined ? data.pos[1] : 4, data.pos?.[2] !== undefined ? data.pos[2] : 14);
    camera.rotation.order = rotOrder;
    if (data.rot) {
      camera.rotation.set(data.rot[0] * Math.PI / 180, data.rot[1] * Math.PI / 180, data.rot[2] * Math.PI / 180, rotOrder);
    } else {
      camera.lookAt(0, 1, 0);
    }

    // Visual Camera Helper with distinct color
    const camColor = data.color || this.getNextCameraColor();
    const helper = new THREE.CameraHelper(camera);
    helper.material.vertexColors = false;
    helper.material.color = new THREE.Color(camColor);
    helper.visible = this.helpersVisible;
    helper.raycast = () => {}; // Prevent camera frustum lines from blocking viewport mouse operations
    this.scene.add(helper);

    if (parentId && this.sceneObjects.has(parentId)) {
      const parentRec = this.sceneObjects.get(parentId);
      if (parentRec && parentRec.mesh) {
        parentRec.mesh.add(camera);
        parentRec.childrenIds = parentRec.childrenIds || [];
        if (!parentRec.childrenIds.includes(id)) parentRec.childrenIds.push(id);
        if (parentRec.data) parentRec.data.childrenIds = parentRec.childrenIds;
      } else {
        this.scene.add(camera);
      }
    } else {
      this.scene.add(camera);
    }
    camera.updateMatrixWorld(true);

    const is_active = (data.is_active !== undefined) ? !!data.is_active : (id === 'director_cam_1' || this.getCameras().length === 0);

    // Base Pose is explicitly null by default when unrecorded
    const basePose = data.basePose ? JSON.parse(JSON.stringify(data.basePose)) : null;

    const focusPlaneGroup = this.createFocusPlaneHelper(camColor);
    focusPlaneGroup.visible = this.helpersVisible && (this.activeCameraMode !== 'director' || !is_active);
    camera.add(focusPlaneGroup);

    const focalLengthMm = data.focalLengthMm !== undefined ? parseFloat(data.focalLengthMm) : this.fovToFocalLength(fov);
    const focusDistance = data.focusDistance !== undefined ? parseFloat(data.focusDistance) : 3.8;

    const objRecord = {
      data: {
        id,
        name,
        type: 'camera',
        color: camColor,
        is_active,
        fov,
        focalLengthMm,
        focusDistance,
        autoFocusTarget: data.autoFocusTarget !== undefined ? !!data.autoFocusTarget : false,
        targetObjectId: data.targetObjectId || '',
        targetObjectName: data.targetObjectName || 'target',
        targetObjectPos: Array.isArray(data.targetObjectPos) ? [...data.targetObjectPos] : null,
        aimMode: data.aimMode || 'free',
        targetAnchor: data.targetAnchor || 'chest',
        aimDamping: data.aimDamping !== undefined ? parseFloat(data.aimDamping) : 0.35,
        framingOffsetX: data.framingOffsetX !== undefined ? parseFloat(data.framingOffsetX) : 0,
        framingOffsetY: data.framingOffsetY !== undefined ? parseFloat(data.framingOffsetY) : 0,
        dutchAngle: data.dutchAngle !== undefined ? parseFloat(data.dutchAngle) : 0,
        hudGuideMode: data.hudGuideMode || 'all',
        near: initNear,
        far: initFar,
        userFar: data.userFar !== undefined ? Math.max(0, Math.min(10000, parseFloat(data.userFar))) : initFar,
        pos: [camera.position.x, camera.position.y, camera.position.z],
        rot: [camera.rotation.x * 180 / Math.PI, camera.rotation.y * 180 / Math.PI, camera.rotation.z * 180 / Math.PI],
        scale: Array.isArray(data.scale) && data.scale.length >= 3 ? [...data.scale] : [1, 1, 1],
        rotationOrder: rotOrder,
        parentId: parentId,
        keyframes: data.keyframes !== undefined ? data.keyframes : {},
        originalKeyframes: data.originalKeyframes ? JSON.parse(JSON.stringify(data.originalKeyframes)) : null,
        motionKeyframes: data.motionKeyframes || null,
        bezierTrajectory: data.bezierTrajectory || null,
        controlData: data.controlData || null,
        basePose: basePose
      },
      mesh: camera,
      helper,
      focusPlaneGroup,
      parentId: parentId,
      basePose: basePose,
      baseStagingPose: data.baseStagingPose ? JSON.parse(JSON.stringify(data.baseStagingPose)) : {
        pos: [camera.position.x, camera.position.y, camera.position.z],
        rot: [camera.rotation.x * 180 / Math.PI, camera.rotation.y * 180 / Math.PI, camera.rotation.z * 180 / Math.PI],
        fov: fov,
        far: initFar
      },
      initialPose: {
        pos: [camera.position.x, camera.position.y, camera.position.z],
        rot: [camera.rotation.x * 180 / Math.PI, camera.rotation.y * 180 / Math.PI, camera.rotation.z * 180 / Math.PI],
        fov: fov,
        far: initFar
      }
    };

    camera.userData = { id, type: 'camera' };
    this.updateCameraFocusPlane(objRecord);
    this.sceneObjects.set(id, objRecord);

    if (is_active || !this.activeCameraId) {
      this.setActiveCamera(id);
    }
    return objRecord;
  }

  createDirectorCamera(data = {}) {
    return this.createCamera(data);
  }

  createLight(data = {}) {
    const THREE = this.THREE;
    const type = data.lightType || 'spot'; // 'spot' | 'point' | 'directional'
    const id = data.id || `light_${Date.now()}`;
    const name = data.name || this.getUniqueName(type === 'spot' ? 'Spot Light' : type === 'point' ? 'Point Light' : type === 'ambient' ? 'Ambient Light' : type === 'hemisphere' ? 'Hemisphere Light' : 'Sun Light');
    const color = data.color || '#fff0d0';
    const intensity = data.intensity !== undefined ? data.intensity : 2.0;

    let light;
    let helper;

    if (type === 'ambient') {
      light = new THREE.AmbientLight(new THREE.Color(color), intensity);
      light.position.set(data.pos?.[0] ?? 0, data.pos?.[1] ?? 10, data.pos?.[2] ?? 0);
      helper = null;
    } else if (type === 'hemisphere') {
      // 0.8.3: sky colour from above, ground colour from below (three.js HemisphereLight; a soft fill light)
      light = new THREE.HemisphereLight(new THREE.Color(color), new THREE.Color(data.groundColor || '#444444'), intensity);
      light.position.set(data.pos?.[0] ?? 0, data.pos?.[1] ?? 10, data.pos?.[2] ?? 0);
      helper = null;
    } else if (type === 'spot') {
      light = new THREE.SpotLight(new THREE.Color(color), intensity);
      light.position.set(data.pos?.[0] ?? 5, data.pos?.[1] ?? 10, data.pos?.[2] ?? 5);
      light.angle = data.angle || Math.PI / 6;
      light.penumbra = data.penumbra !== undefined ? data.penumbra : 0.3;
      light.castShadow = data.castShadow !== undefined ? !!data.castShadow : true;
      this.configureLightShadow(light, 'spot');
      helper = new THREE.SpotLightHelper(light);
    } else if (type === 'point') {
      light = new THREE.PointLight(new THREE.Color(color), intensity, data.distance !== undefined ? data.distance : 0);
      light.position.set(data.pos?.[0] ?? 0, data.pos?.[1] ?? 4, data.pos?.[2] ?? 0);
      light.castShadow = data.castShadow !== undefined ? !!data.castShadow : true;
      this.configureLightShadow(light, 'point');
      helper = new THREE.PointLightHelper(light, 0.5);
    } else {
      light = new THREE.DirectionalLight(new THREE.Color(color), intensity);
      light.position.set(data.pos?.[0] ?? 10, data.pos?.[1] ?? 15, data.pos?.[2] ?? 10);
      light.castShadow = data.castShadow !== undefined ? !!data.castShadow : true;
      this.configureLightShadow(light, 'directional');
      helper = new THREE.DirectionalLightHelper(light, 1);
    }

    // 0.8.3: shadow settings carried over from an imported scene (bias, normalBias, radius, mapSize, shadow camera)
    if (data.shadow && typeof data.shadow === 'object' && light.shadow) {
      const sh = data.shadow, n = (v) => Number.isFinite(Number(v));
      if (n(sh.bias)) light.shadow.bias = Number(sh.bias);
      if (n(sh.normalBias)) light.shadow.normalBias = Number(sh.normalBias);
      if (n(sh.radius)) light.shadow.radius = Number(sh.radius);
      if (Array.isArray(sh.mapSize) && n(sh.mapSize[0]) && n(sh.mapSize[1])) light.shadow.mapSize.set(Number(sh.mapSize[0]), Number(sh.mapSize[1]));
      const c = sh.camera || {};
      for (const k of ['left', 'right', 'top', 'bottom', 'near', 'far', 'fov']) if (n(c[k]) && light.shadow.camera[k] !== undefined) light.shadow.camera[k] = Number(c[k]);
      light.shadow.camera.updateProjectionMatrix?.();
    }
    // 0.8.3: a saved decay (physical-lights projects: three's default is 2; legacy pages patch it to 1)
    if (data.decay !== undefined && light.decay !== undefined && Number.isFinite(Number(data.decay))) light.decay = Number(data.decay);
    this.scene.add(light);
    // 0.8.3: spot / sun aim persists (look_at used to last only for the session; a reopened project aimed at 0,0,0)
    const hasTargetPos = (type === 'spot' || type === 'directional') && Array.isArray(data.targetPos) && data.targetPos.length >= 3;
    if (hasTargetPos && light.target) {
      light.target.position.set(Number(data.targetPos[0]) || 0, Number(data.targetPos[1]) || 0, Number(data.targetPos[2]) || 0);
      if (!light.target.parent) this.scene.add(light.target);
      light.target.updateMatrixWorld(true);
      helper?.update?.();
    }
    if (helper) {
      helper.visible = this.helpersVisible;
      this.disableHelperShadowAndRaycast(helper);
      this.scene.add(helper);
    }

    const objRecord = {
      data: {
        id,
        name,
        type: 'light',
        lightType: type,
        enabled: data.enabled !== false,
        color,
        intensity,
        angle: data.angle || Math.PI / 6,
        penumbra: data.penumbra !== undefined ? data.penumbra : 0.3,
        distance: data.distance || 25,
        ...(hasTargetPos ? { targetPos: data.targetPos.slice(0, 3).map(v => Number(v) || 0) } : {}),
        ...(type === 'hemisphere' ? { groundColor: data.groundColor || '#444444' } : {}),
        ...(data.shadow && typeof data.shadow === 'object' ? { shadow: JSON.parse(JSON.stringify(data.shadow)) } : {}),
        ...(data.decay !== undefined && light.decay !== undefined ? { decay: light.decay } : {}),
        isFromSceneIn: !!data.isFromSceneIn,
        sourcePortName: data.sourcePortName || null,
        keyframes: data.keyframes || {
          position: [{ frame: 0, value: [light.position.x, light.position.y, light.position.z], interpolation: 'smooth' }]
        }
      },
      mesh: light,
      helper,
      isFromSceneIn: !!data.isFromSceneIn
    };

    light.userData = { id, type: 'light' };
    this.sceneObjects.set(id, objRecord);
    return objRecord;
  }

  
  // --- CAMERA-ASSOCIATED BACKGROUND IMAGES (MULTI-PLANE ALPHA PLATES) ---

  createDefaultBgPreviewTexture() {
    const THREE = this.THREE;
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 288;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, 512, 288);

    // Subtle semi-transparent gradient backdrop with alpha grid
    const grad = ctx.createLinearGradient(0, 0, 0, 288);
    grad.addColorStop(0, "rgba(15, 23, 42, 0.72)");
    grad.addColorStop(0.5, "rgba(30, 58, 138, 0.48)");
    grad.addColorStop(1, "rgba(15, 23, 42, 0.72)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 288);

    ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
    ctx.lineWidth = 2;
    ctx.strokeRect(4, 4, 504, 280);

    ctx.fillStyle = "rgba(226, 232, 240, 0.9)";
    ctx.font = "bold 20px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Camera Background Layer", 256, 135);
    ctx.font = "14px sans-serif";
    ctx.fillStyle = "rgba(56, 189, 248, 0.9)";
    ctx.fillText("支持 PNG/WebP 透明通道 · 关联激活相机视锥", 256, 168);

    const tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return tex;
  }

  createCameraBackgroundPlane(data = {}) {
    const THREE = this.THREE;
    const id = data.id || `cam_bg_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const name = data.name || this.getUniqueName("Camera Background (相机背景图)");

    const actCamRec = this.sceneObjects.get(this.activeCameraId || "director_cam_1");
    const camMaxDepth = Math.max(1, parseFloat(actCamRec?.data?.far ?? 100));

    // Count existing background layers so new layers stagger slightly in depth by default
    let existingBgCount = 0;
    for (const [, r] of this.sceneObjects.entries()) {
      if (r.data && r.data.type === "camera_bg") existingBgCount++;
    }
    const defaultDepth = Math.min(camMaxDepth, Math.max(5, Math.round(camMaxDepth * 0.5) + existingBgCount * 8));
    const depth = data.depth !== undefined ? Math.max(0, Math.min(10000, parseFloat(data.depth))) : defaultDepth;
    const offsetX = data.offsetX !== undefined ? parseFloat(data.offsetX) : 0;
    const offsetY = data.offsetY !== undefined ? parseFloat(data.offsetY) : 0;
    const rot = Array.isArray(data.rot) ? [...data.rot] : [0, 0, 0];
    const scale = Array.isArray(data.scale) ? [...data.scale] : [1, 1, 1];
    const opacity = data.opacity !== undefined ? Math.max(0, Math.min(1, parseFloat(data.opacity))) : 1.0;
    const alignToCamera = data.alignToCamera !== undefined ? !!data.alignToCamera : true;
    const fitFrustum = data.fitFrustum !== undefined ? !!data.fitFrustum : true;
    const visible = data.visible !== undefined ? !!data.visible : true;
    const imageAspect = data.imageAspect || (16 / 9);

    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.createDefaultBgPreviewTexture(),
      transparent: true,
      opacity: opacity,
      alphaTest: 0.005,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: true
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.visible = visible;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData = { id, type: "camera_bg" };

    // Subtle cyan helper frame in Orbit View so user can see and select background plate bounds
    const borderPts = [
      -0.5, -0.5, 0,  0.5, -0.5, 0,
       0.5, -0.5, 0,  0.5,  0.5, 0,
       0.5,  0.5, 0, -0.5,  0.5, 0,
      -0.5,  0.5, 0, -0.5, -0.5, 0
    ];
    const borderGeo = new THREE.BufferGeometry();
    borderGeo.setAttribute("position", new THREE.Float32BufferAttribute(borderPts, 3));
    const borderMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.55,
      depthWrite: false
    });
    const bgBorderLines = new THREE.LineSegments(borderGeo, borderMat);
    bgBorderLines.raycast = () => {};
    bgBorderLines.visible = (this.activeCameraMode !== "director") && this.helpersVisible;
    mesh.add(bgBorderLines);

    this.scene.add(mesh);

    const objRecord = {
      data: {
        id,
        name,
        type: "camera_bg",
        cameraId: data.cameraId || this.activeCameraId || "director_cam_1",
        imageUrl: data.imageUrl || "",
        fileName: data.fileName || "",
        imageAspect,
        depth,
        offsetX,
        offsetY,
        pos: data.pos || [0, 0, 0],
        rot,
        scale,
        opacity,
        alignToCamera,
        fitFrustum,
        visible,
        keyframes: data.keyframes || {}
      },
      mesh,
      bgBorderLines,
      _baseSize: [1, 1]
    };

    this.sceneObjects.set(id, objRecord);

    if (data.imageUrl) {
      this.setCameraBackgroundTexture(id, data.imageUrl, data.fileName);
    }

    this.updateCameraBackgroundPlanes();
    this.render();
    return objRecord;
  }

  setCameraBackgroundTexture(id, imageUrl, fileName = "") {
    const rec = this.sceneObjects.get(id);
    if (!rec || rec.data.type !== "camera_bg") return;
    const THREE = this.THREE;
    rec.data.imageUrl = imageUrl;
    if (fileName) rec.data.fileName = fileName;

    const loader = new THREE.TextureLoader();
    loader.load(
      imageUrl,
      (tex) => {
        if (tex.image && tex.image.width > 0 && tex.image.height > 0) {
          rec.data.imageAspect = tex.image.width / tex.image.height;
        }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.needsUpdate = true;
        if (rec.mesh && rec.mesh.material) {
          if (rec.mesh.material.map && rec.mesh.material.map !== tex) {
            try { rec.mesh.material.map.dispose(); } catch (e) {}
          }
          rec.mesh.material.map = tex;
          rec.mesh.material.transparent = true;
          rec.mesh.material.needsUpdate = true;
        }
        this.updateCameraBackgroundPlanes();
        this.render();
      },
      undefined,
      (err) => {
        console.warn("[SceneManager] Failed to load camera background image:", err);
      }
    );
  }

  updateCameraBackgroundParams(id, params = {}) {
    const rec = this.sceneObjects.get(id);
    if (!rec || rec.data.type !== "camera_bg") return;

    const actCamRec = this.sceneObjects.get(this.activeCameraId || "director_cam_1");
    const maxCamDepth = Math.max(0, parseFloat(actCamRec?.data?.far ?? 100));

    if (params.depth !== undefined) {
      const d = parseFloat(params.depth);
      rec.data.depth = isNaN(d) ? 35 : Math.max(0, Math.min(maxCamDepth > 0 ? maxCamDepth : 10000, d));
    }
    if (params.offsetX !== undefined) {
      rec.data.offsetX = parseFloat(params.offsetX) || 0;
    }
    if (params.offsetY !== undefined) {
      rec.data.offsetY = parseFloat(params.offsetY) || 0;
    }
    if (params.rot !== undefined && Array.isArray(params.rot)) {
      rec.data.rot = [
        parseFloat(params.rot[0]) || 0,
        parseFloat(params.rot[1]) || 0,
        parseFloat(params.rot[2]) || 0
      ];
    }
    if (params.scale !== undefined && Array.isArray(params.scale)) {
      rec.data.scale = [
        Math.max(0.02, parseFloat(params.scale[0]) || 1),
        Math.max(0.02, parseFloat(params.scale[1]) || 1),
        1
      ];
    }
    if (params.opacity !== undefined) {
      const op = Math.max(0, Math.min(1, parseFloat(params.opacity)));
      rec.data.opacity = isNaN(op) ? 1.0 : op;
      if (rec.mesh?.material) {
        rec.mesh.material.opacity = rec.data.opacity;
        rec.mesh.material.needsUpdate = true;
      }
    }
    if (params.alignToCamera !== undefined) {
      rec.data.alignToCamera = !!params.alignToCamera;
    }
    if (params.fitFrustum !== undefined) {
      rec.data.fitFrustum = !!params.fitFrustum;
    }
    if (params.visible !== undefined) {
      rec.data.visible = !!params.visible;
      if (rec.mesh) rec.mesh.visible = rec.data.visible;
    }

    this.updateCameraBackgroundPlanes();
    this.render();
  }

  updateCameraBackgroundPlanes() {
    const THREE = this.THREE;
    const actCamId = this.activeCameraId || "director_cam_1";
    const actCamRec = this.sceneObjects.get(actCamId);
    const actCam = actCamRec?.mesh || this.getActiveUsableCamera();
    if (!actCam) return;

    actCam.updateMatrixWorld(true);
    const camPos = new THREE.Vector3();
    const camQuat = new THREE.Quaternion();
    const camScale = new THREE.Vector3();
    actCam.matrixWorld.decompose(camPos, camQuat, camScale);

    const vRight = new THREE.Vector3(1, 0, 0).applyQuaternion(camQuat).normalize();
    const vUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camQuat).normalize();
    const vForward = new THREE.Vector3(0, 0, -1).applyQuaternion(camQuat).normalize();

    const maxDepth = Math.max(0, parseFloat(actCamRec?.data?.far ?? actCam.far ?? 100));
    const fov = parseFloat(actCam.fov || actCamRec?.data?.fov) || 50;
    const aspect = this.targetAspect || actCam.aspect || (16 / 9);

    const activeGizmoDragging = this.gizmoManager?.isTransforming ? this.selectedObjectId : null;
    const gizmoMode = this.gizmoManager?.mode || "translate";

    for (const [id, rec] of this.sceneObjects.entries()) {
      if (!rec || !rec.data || rec.data.type !== "camera_bg" || !rec.mesh) continue;

      rec.data.cameraId = actCamId;
      if (rec.bgBorderLines) {
        rec.bgBorderLines.visible = (this.activeCameraMode !== "director") && this.helpersVisible;
      }

      if (rec.data.visible === false || maxDepth <= 0) {
        rec.mesh.visible = false;
        continue;
      }
      rec.mesh.visible = true;

      if (activeGizmoDragging === id) {
        // User is actively manipulating this background plane with 3D Viewport Gizmo!
        const rel = new THREE.Vector3().copy(rec.mesh.position).sub(camPos);
        const newDepth = Math.max(0.05, Math.min(Math.max(0.05, maxDepth), rel.dot(vForward)));
        const newOffX = rel.dot(vRight);
        const newOffY = rel.dot(vUp);

        rec.data.depth = parseFloat(newDepth.toFixed(2));
        rec.data.offsetX = parseFloat(newOffX.toFixed(3));
        rec.data.offsetY = parseFloat(newOffY.toFixed(3));

        // Clamp world position strictly between camera position (0.05) and max frustum depth
        rec.mesh.position.copy(camPos)
          .add(vForward.clone().multiplyScalar(newDepth))
          .add(vRight.clone().multiplyScalar(newOffX))
          .add(vUp.clone().multiplyScalar(newOffY));
        rec.data.pos = [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z];

        if (gizmoMode === "rotate") {
          if (rec.data.alignToCamera !== false) {
            const qLocal = camQuat.clone().invert().multiply(rec.mesh.quaternion);
            const eLocal = new THREE.Euler().setFromQuaternion(qLocal, "YXZ");
            rec.data.rot = [
              parseFloat((eLocal.x * 180 / Math.PI).toFixed(2)),
              parseFloat((eLocal.y * 180 / Math.PI).toFixed(2)),
              parseFloat((eLocal.z * 180 / Math.PI).toFixed(2))
            ];
          } else {
            rec.data.rot = [
              parseFloat((rec.mesh.rotation.x * 180 / Math.PI).toFixed(2)),
              parseFloat((rec.mesh.rotation.y * 180 / Math.PI).toFixed(2)),
              parseFloat((rec.mesh.rotation.z * 180 / Math.PI).toFixed(2))
            ];
          }
        } else if (gizmoMode === "scale") {
          const bW = rec._baseSize ? Math.max(0.01, rec._baseSize[0]) : 1;
          const bH = rec._baseSize ? Math.max(0.01, rec._baseSize[1]) : 1;
          rec.data.scale = [
            parseFloat(Math.max(0.02, rec.mesh.scale.x / bW).toFixed(3)),
            parseFloat(Math.max(0.02, rec.mesh.scale.y / bH).toFixed(3)),
            1
          ];
        }
        rec.mesh.renderOrder = -Math.round(newDepth * 10);
        rec.mesh.updateMatrixWorld(true);
        continue;
      }

      // Standard evaluation: position between camera (0) and maxDepth
      const rawD = parseFloat(rec.data.depth !== undefined ? rec.data.depth : 35);
      const d = Math.max(0.05, Math.min(Math.max(0.05, maxDepth), isNaN(rawD) ? 35 : rawD));
      const offX = parseFloat(rec.data.offsetX) || 0;
      const offY = parseFloat(rec.data.offsetY) || 0;

      const frustumH = 2.0 * d * Math.tan((fov * Math.PI) / 360.0);
      const frustumW = frustumH * aspect;
      const baseH = Math.max(0.05, frustumH);
      const baseW = (rec.data.fitFrustum !== false)
        ? Math.max(0.05, frustumW)
        : Math.max(0.05, baseH * (rec.data.imageAspect || aspect));
      rec._baseSize = [baseW, baseH];

      const sx = Math.max(0.02, parseFloat(rec.data.scale?.[0]) || 1);
      const sy = Math.max(0.02, parseFloat(rec.data.scale?.[1]) || 1);
      rec.mesh.scale.set(baseW * sx, baseH * sy, 1);

      rec.mesh.position.copy(camPos)
        .add(vForward.clone().multiplyScalar(d))
        .add(vRight.clone().multiplyScalar(offX))
        .add(vUp.clone().multiplyScalar(offY));
      rec.data.pos = [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z];

      const rx = (parseFloat(rec.data.rot?.[0]) || 0) * Math.PI / 180;
      const ry = (parseFloat(rec.data.rot?.[1]) || 0) * Math.PI / 180;
      const rz = (parseFloat(rec.data.rot?.[2]) || 0) * Math.PI / 180;

      if (rec.data.alignToCamera !== false) {
        // Default front face (+Z) always aligned to active camera, plus user local rotation offset
        const qOffset = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, "YXZ"));
        rec.mesh.quaternion.copy(camQuat).multiply(qOffset);
        rec.mesh.rotation.setFromQuaternion(rec.mesh.quaternion, "YXZ");
      } else {
        rec.mesh.rotation.order = "YXZ";
        rec.mesh.rotation.set(rx, ry, rz, "YXZ");
      }

      rec.mesh.renderOrder = -Math.round(d * 10);
      rec.mesh.updateMatrixWorld(true);
    }
  }

  // --- 3D GAUSSIAN SPLATTING (3DGS) REAL-TIME BACKGROUND & SCENE ---

  generateProceduralGaussianSplats(count = 18000) {
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const opacities = new Float32Array(count);
    const scales = new Float32Array(count);
    const scalesVec3 = new Float32Array(count * 3);
    const quats = new Float32Array(count * 4);
    // 0.8.9: seeded, so the placeholder cloud renders the same in every run
    let seed = 12345;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

    for (let i = 0; i < count; i++) {
      const t = i / count;
      const idx3 = i * 3;
      const idx4 = i * 4;
      if (i < count * 0.55) {
        const angle = t * Math.PI * 42.0;
        const radius = 3.5 + (i % 100) * 0.14;
        const height = Math.sin(angle * 0.35) * 2.2 + ((i % 29) - 10) * 0.12;
        positions[idx3 + 0] = Math.cos(angle) * radius;
        positions[idx3 + 1] = Math.max(-0.2, height);
        positions[idx3 + 2] = Math.sin(angle) * radius;

        colors[idx3 + 0] = 0.15 + 0.45 * (0.5 + 0.5 * Math.sin(angle));
        colors[idx3 + 1] = 0.55 + 0.40 * (0.5 + 0.5 * Math.cos(angle * 0.7));
        colors[idx3 + 2] = 0.85 + 0.15 * Math.sin(t * 12.0);
        opacities[i] = 0.65;
        scales[i] = 0.14;
        scalesVec3[idx3 + 0] = 0.22;
        scalesVec3[idx3 + 1] = 0.08;
        scalesVec3[idx3 + 2] = 0.14;
        const halfYaw = -angle * 0.5;
        quats[idx4 + 0] = 0;
        quats[idx4 + 1] = Math.sin(halfYaw);
        quats[idx4 + 2] = 0;
        quats[idx4 + 3] = Math.cos(halfYaw);
      } else {
        const u = rand();
        const v = rand();
        const theta = u * 2.0 * Math.PI;
        const phi = Math.acos(2.0 * v - 1.0);
        const r = 14.0 + rand() * 12.0;
        positions[idx3 + 0] = r * Math.sin(phi) * Math.cos(theta);
        positions[idx3 + 1] = Math.abs(r * Math.cos(phi)) * 0.65 - 1.0;
        positions[idx3 + 2] = r * Math.sin(phi) * Math.sin(theta);

        const hRatio = Math.max(0, Math.min(1, (positions[idx3 + 1] + 2.0) / 14.0));
        colors[idx3 + 0] = 0.12 + 0.35 * (1.0 - hRatio);
        colors[idx3 + 1] = 0.28 + 0.45 * hRatio;
        colors[idx3 + 2] = 0.52 + 0.45 * hRatio;
        opacities[i] = 0.45;
        scales[i] = 0.32;
        scalesVec3[idx3 + 0] = 0.44;
        scalesVec3[idx3 + 1] = 0.24;
        scalesVec3[idx3 + 2] = 0.32;
        quats[idx4 + 0] = 0;
        quats[idx4 + 1] = Math.sin(theta * 0.5);
        quats[idx4 + 2] = 0;
        quats[idx4 + 3] = Math.cos(theta * 0.5);
      }
    }
    return { count, positions, colors, opacities, scales, scalesVec3, quats, centerOffset: [0, 0, 0], sceneRadius: 18.0 };
  }

  /** Parsed splat buffers (model_loader / procedural) -> an object's raw splats, with defaults for missing fields. */
  _splatRawFrom(buf) {
    const count = buf.count || 0;
    let scalesVec3 = buf.scalesVec3;
    if (!scalesVec3 || scalesVec3.length < count * 3) {
      scalesVec3 = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) scalesVec3.fill(buf.scales?.[i] ?? 0.08, i * 3, i * 3 + 3);
    }
    let quats = buf.quats;
    if (!quats || quats.length < count * 4) {
      quats = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) quats[i * 4 + 3] = 1.0;
    }
    return {
      count, positions: buf.positions, scalesVec3, quats, colors: buf.colors, opacities: buf.opacities,
      centerOffset: Array.isArray(buf.centerOffset) ? [...buf.centerOffset] : [0, 0, 0],
      sceneRadius: buf.sceneRadius || 15.0,
      // v0.7.1: view-dependent colour, drawn by Spark / Radix since 0.8.9
      shDegree: buf.shDegree || 0, shCoeffs: buf.shCoeffs || 0, shDC: buf.shDC || null, shRest: buf.shRest || null
    };
  }

  /** 0.8.9: the splat backend of this page's renderer (splat_backends.js: Spark on WebGL2, Radix on WebGPU). */
  _splatBackend() {
    return this._splatBackendP || (this._splatBackendP = createSplatBackend(this).then(b => (this._splats = b)));
  }

  _splatRecs() {
    return [...this.sceneObjects.values()].filter(r => r?.data?.type === 'gaussian_splat' && r.pointsMesh);
  }

  _splatPassColor(rec, mode) {
    return mode === 'color'
      ? this.resolveHierarchyFlatColor?.(rec, rec.pointsMesh)
      : this.resolveSemanticLayerMaskColor?.(rec, rec.pointsMesh);
  }

  /** Bakes an object's params into its splats and uploads them; edits made while a build runs are built once after it. */
  _rebuildSplats(rec) {
    rec._splatBuildDue = true;
    if (rec._splatBuild) return rec._splatBuild;
    const p = rec._splatBuild = this._splatBackend().then(async (be) => {
      rec._splatBuildDue = false;
      if (this.sceneObjects.get(rec.data.id) !== rec) return;
      rec.splatBaked = bakeSplats(rec.splatRaw, rec.data);
      await be.build(rec, rec.splatBaked);
      be.setPass(this._splatPassMode || 'shaded', [rec], (r, m) => this._splatPassColor(r, m));
      this.render();
    }).catch((e) => {
      console.error('[RT 3D VP Studio] Gaussian splats:', e);
      this._splatError = String(e?.message || e);
    }).finally(() => {
      if (rec._splatBuild === p) rec._splatBuild = null;
      if (rec._splatBuildDue && this.sceneObjects.get(rec.data.id) === rec) this._rebuildSplats(rec);
    });
    return p;
  }

  createGaussianSplatObject(parsedData = null, data = {}) {
    const THREE = this.THREE;
    const id = data.id || `gsplat_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const name = data.name || this.getUniqueName("3D Gaussian Splatting (高斯泼溅)");
    const raw = this._splatRawFrom((parsedData && parsedData.positions && parsedData.count > 0)
      ? parsedData
      : this.generateProceduralGaussianSplats(18000));
    const num = (v, dflt) => { const x = parseFloat(v); return Number.isFinite(x) ? x : dflt; };
    // v0.7.3: 0 / negative / NaN crop radii (written by older versions) hide the whole cloud -> "auto"
    const cropRaw = parseFloat(data.cropRadius);

    const container = new THREE.Group();
    container.name = name;
    // the drawn splats live under this node (lockToCamera moves it); splat_backends.js adds the library's object
    const pointsMesh = new THREE.Object3D();
    container.add(pointsMesh);
    // Lightweight proxy selection box so clicking in viewport selects the 3DGS container cleanly
    const proxyMesh = new THREE.Mesh(new THREE.BoxGeometry(2.5, 2.5, 2.5), new THREE.MeshBasicMaterial({ visible: false }));
    proxyMesh.userData = { id, type: "gaussian_splat" };
    container.add(proxyMesh);

    const flipY = !!data.flipY;
    const initPos = data.pos || [0, 0, 0];
    let initRot = data.rot || [0, 0, 0];
    if (flipY && Math.abs((initRot[0] || 0) - 180) < 1e-2 && !initRot[1] && !initRot[2]) {
      initRot = [0, 0, 0];
    }
    const initScale = data.scale || [1, 1, 1];
    container.position.set(initPos[0], initPos[1], initPos[2]);
    container.rotation.order = "YXZ";
    container.rotation.set(initRot[0] * Math.PI / 180, initRot[1] * Math.PI / 180, initRot[2] * Math.PI / 180);
    container.scale.set(initScale[0], initScale[1], initScale[2]);
    container.userData = { id, type: "gaussian_splat" };
    this.scene.add(container);

    const objRecord = {
      data: {
        id,
        name,
        type: "gaussian_splat",
        modelUrl: data.modelUrl || "",
        modelFile: data.modelFile || "",
        fileName: data.fileName || "",
        splatCount: raw.count,
        splatMode: data.splatMode || "scene", // "scene" | "background"
        splatScale: num(data.splatScale, 1.0),
        opacity: num(data.opacity, 1.0),
        flipY,
        lockToCamera: !!data.lockToCamera,
        anisotropy: num(data.anisotropy, 1.0),
        kernelSharpness: num(data.kernelSharpness, 1.0),
        alphaCutoff: num(data.alphaCutoff, 0.015),
        cropRadius: (Number.isFinite(cropRaw) && cropRaw > 0) ? cropRaw : Math.max(50.0, raw.sceneRadius * 3.0),
        brightness: num(data.brightness, 1.0),
        saturation: num(data.saturation, 1.0),
        autoCenter: !!data.autoCenter,
        centerOffset: Array.isArray(data.centerOffset) ? [...data.centerOffset] : [...raw.centerOffset],
        pos: [...initPos],
        rot: [...initRot],
        scale: [...initScale],
        keyframes: data.keyframes || {}
      },
      mesh: container,
      pointsMesh,
      proxyMesh,
      splatRaw: raw
    };
    this.sceneObjects.set(id, objRecord);
    this._rebuildSplats(objRecord);
    this.render();
    return objRecord;
  }

  replaceGaussianSplatGeometry(id, parsedData, fileMeta = {}) {
    const rec = this.sceneObjects.get(id);
    if (!rec || rec.data.type !== "gaussian_splat" || !parsedData) return;
    const raw = rec.splatRaw = this._splatRawFrom(parsedData);
    rec.data.splatCount = raw.count;
    rec.data.centerOffset = [...raw.centerOffset];
    if (raw.sceneRadius) rec.data.cropRadius = Math.max(20.0, parseFloat((raw.sceneRadius * 2.5).toFixed(1)));
    for (const k of ['modelUrl', 'modelFile', 'fileName']) if (fileMeta[k] !== undefined) rec.data[k] = fileMeta[k];
    if (fileMeta.name !== undefined) {
      rec.data.name = fileMeta.name;
      if (rec.mesh) rec.mesh.name = fileMeta.name;
    }
    if (fileMeta.defaultFlipY !== undefined) rec.data.flipY = !!fileMeta.defaultFlipY;
    // Auto-enable center offset if imported point cloud is far from origin
    if (Math.hypot(raw.centerOffset[0], raw.centerOffset[1], raw.centerOffset[2]) > 2.5) rec.data.autoCenter = true;
    this._rebuildSplats(rec);
    this.render();
  }

  updateGaussianSplatParams(id, params = {}) {
    const rec = this.sceneObjects.get(id);
    if (!rec || rec.data.type !== "gaussian_splat") return;
    // params baked into the splats: [min, max, default]
    const BAKED = {
      splatScale: [0.02, 10.0, 1.0], opacity: [0.0, 1.0, 1.0], anisotropy: [0.0, 1.0, 1.0], kernelSharpness: [0.2, 4.0, 1.0],
      alphaCutoff: [0.001, 0.8, 0.015], cropRadius: [0.5, 1000.0, 50.0], brightness: [0.1, 4.0, 1.0], saturation: [0.0, 3.0, 1.0]
    };
    let bake = false;
    for (const [k, [lo, hi, dflt]] of Object.entries(BAKED)) {
      if (params[k] === undefined) continue;
      const x = parseFloat(params[k]);
      const v = Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : dflt;
      if (v !== rec.data[k]) { rec.data[k] = v; bake = true; }
    }
    if (params.autoCenter !== undefined && !!params.autoCenter !== rec.data.autoCenter) {
      rec.data.autoCenter = !!params.autoCenter;
      bake = true;
    }
    if (params.splatMode !== undefined) rec.data.splatMode = params.splatMode;  // "scene" | "background"
    if (params.lockToCamera !== undefined) rec.data.lockToCamera = !!params.lockToCamera;
    if (params.flipY !== undefined) {
      rec.data.flipY = !!params.flipY;
      if (rec.splatBaked) this._splats?.place(rec, rec.splatBaked.origin);
    }
    if (bake) this._rebuildSplats(rec);
    this.updateGaussianSplats();
    this.render();
  }

  _ensureSharedDepthUniforms() {
    if (!this.depthRangeUniforms) {
      this.depthRangeUniforms = { uDepthNear: { value: 0.8 }, uDepthFar: { value: 32.0 } };
    }
    const u = this.depthRangeUniforms;
    if (!u.uDepthMode) u.uDepthMode = { value: 0.0 };
    if (!u.uDepthPack) u.uDepthPack = { value: 0.0 };
    return u;
  }

  /** v0.7.1: Gaussian splats in data passes. depth -> depth encoding; color/mask -> the object's flat card colour;
   *  normal -> camera-facing normal; others -> beauty. */
  setSplatPassMode(mode = 'shaded') {
    this._splatPassMode = mode;
    this._splats?.setPass(mode, this._splatRecs(), (r, m) => this._splatPassColor(r, m));
  }

  /** Per render: background splats that follow the camera, visibility and the depth pass's camera. */
  updateGaussianSplats(renderCam = null) {
    const recs = this._splatRecs();
    if (!recs.length) return;
    const actCam = renderCam || this.getActiveCamera();
    for (const rec of recs) {
      if (rec.data.splatMode === "background" && rec.data.lockToCamera && actCam) {
        const camWorldPos = actCam.getWorldPosition(new this.THREE.Vector3());
        rec.mesh.updateMatrixWorld(true);
        rec.pointsMesh.position.copy(rec.mesh.worldToLocal(camWorldPos));
      } else {
        rec.pointsMesh.position.set(0, 0, 0);
      }
    }
    this._splats?.sync(actCam, recs);
  }

  /** 0.8.9: before a captured frame: splats built and uploaded, and sorted for `camera` (Spark sorts on a worker). */
  async prepareGaussianSplats(camera = null) {
    const recs = this._splatRecs();
    if (!recs.length) return;
    const be = await this._splatBackend();
    while (recs.some(r => r._splatBuild)) await Promise.all(recs.map(r => r._splatBuild));
    const cam = camera || this.getActiveCamera();
    this.scene.updateMatrixWorld(true);
    this.updateGaussianSplats(cam);
    await be.prepare(cam);
  }

  // --- ACTOR ARCHETYPES ---
  getBuiltInBlockoutCatalog() {
    return [
      { id: 'builtin_ual1_box_char', key: 'builtin_ual1_box_char', name: '骨骼动作角色白模 (43动作)', category: '骨骼角色', icon: '', sizeStr: '65骨骼 · 43动作库', ext: 'FBX', modelUrl: './assets/UAL1_Box_Character.fbx', fileName: 'UAL1_Box_Character.fbx' },
      { id: 'blockout_living_room', key: 'blockout_living_room', name: '客厅白模 (Living Room)', category: '室内空间', icon: '', sizeStr: '6.0m × 5.0m 整景', ext: 'SCENE' },
      { id: 'blockout_office', key: 'blockout_office', name: '办公室白模 (Office)', category: '室内空间', icon: '', sizeStr: '8.0m × 6.0m 整景', ext: 'SCENE' },
      { id: 'blockout_ancient', key: 'blockout_ancient', name: '中式古建筑 (Ancient Hall)', category: '建筑场景', icon: '', sizeStr: '48m × 28m 扩建整景', ext: 'SCENE' },
      { id: 'blockout_cyber_city', key: 'blockout_cyber_city', name: '赛博城市 (Cyberpunk City)', category: '城市街区', icon: '', sizeStr: '72m × 44m 街道立交', ext: 'SCENE' },
      { id: 'blockout_wasteland', key: 'blockout_wasteland', name: '末世废土 (Wasteland Ruins)', category: '废土场景', icon: '', sizeStr: '68m × 42m 断桥废墟', ext: 'SCENE' },
      { id: 'blockout_mountain_river', key: 'blockout_mountain_river', name: '山川河流 (Mountain & River)', category: '自然地貌', icon: '', sizeStr: '78m × 44m 扩建整景', ext: 'SCENE' },
      { id: 'blockout_forest', key: 'blockout_forest', name: '森林空地 (Forest)', category: '自然地貌', icon: '', sizeStr: '60m × 40m 森林河谷', ext: 'SCENE' },
      { id: 'blockout_desert', key: 'blockout_desert', name: '沙漠沙丘 (Desert)', category: '自然地貌', icon: '', sizeStr: '72m × 44m 扩建整景', ext: 'SCENE' },
      { id: 'blockout_wilderness', key: 'blockout_wilderness', name: '野外荒原 (Wilderness)', category: '自然地貌', icon: '', sizeStr: '66m × 40m 荒原河道', ext: 'SCENE' },
      { id: 'blockout_human_180', key: 'blockout_human_180', name: '1.8m 标准人物比例尺', category: '比例尺参考', icon: '', sizeStr: '高 1.80m 标准人', ext: 'SCALE' },
      { id: 'blockout_mecha_400', key: 'blockout_mecha_400', name: '4.0m 机甲巨物比例尺', category: '比例尺参考', icon: '', sizeStr: '高 4.00m 机甲', ext: 'SCALE' },
      { id: 'blockout_car', key: 'blockout_car', name: '4.6m 标准轿车比例尺', category: '比例尺参考', icon: '', sizeStr: '4.6m × 1.85m', ext: 'SCALE' }
    ];
  }

  createBlockoutPreset(presetKey = 'blockout_living_room', data = {}) {
    const THREE = this.THREE;
    const isPreviewOnly = !!data.previewOnly;
    const cleanKey = String(presetKey || 'blockout_living_room').trim();
    const id = data.id || `${cleanKey}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    const titleMap = {
      blockout_living_room: '客厅白模 (Living Room)',
      blockout_office: '办公室白模 (Office)',
      blockout_ancient: '中式古建筑 (Ancient Architecture)',
      blockout_cyber_city: '赛博城市 (Cyberpunk City)',
      blockout_wasteland: '末世废土 (Post-Apocalyptic Wasteland)',
      blockout_mountain_river: '山川河流 (Mountain & River)',
      blockout_forest: '森林空地 (Forest)',
      blockout_desert: '沙漠沙丘 (Desert)',
      blockout_wilderness: '野外荒原 (Wilderness)',
      blockout_human_180: '1.8m标准人物 (Human 1.8m)',
      blockout_mecha_400: '4.0m机甲巨物 (Mecha 4.0m)',
      blockout_car: '标准轿车 (Sedan Car)'
    };
    const desiredTitle = data.name || this.getUniqueName(titleMap[cleanKey] || 'Scene Blockout');
    const rootGroup = new THREE.Group();
    rootGroup.name = desiredTitle;
    const pos = Array.isArray(data.pos) ? [...data.pos] : [0, 0, 0];
    const rot = Array.isArray(data.rot) ? [...data.rot] : [0, 0, 0];
    const scale = Array.isArray(data.scale) ? [...data.scale] : [1, 1, 1];
    rootGroup.position.set(pos[0], pos[1], pos[2]);
    rootGroup.rotation.set(rot[0] * Math.PI / 180, rot[1] * Math.PI / 180, rot[2] * Math.PI / 180);
    rootGroup.scale.set(scale[0], scale[1], scale[2]);
    rootGroup.userData = { id, type: 'group', isProceduralBlockout: true, blockoutType: cleanKey };

    const childrenIds = [];
    const blockoutPartsMeta = [];
    const deletedSet = new Set(Array.isArray(data.deletedChildNames) ? data.deletedChildNames : []);
    let partSeq = 1;

    const addPart = (partName, shape, dims, partPos, partRot, hexColor, partScale = null) => {
      const childId = `${id}_part_${partSeq++}`;
      if (deletedSet.has(partName) || deletedSet.has(childId)) return null;
      const savedColor = data.childColors?.[partName] || data.childColors?.[childId] || hexColor;
      const savedXform = data.childTransforms?.[partName] || data.childTransforms?.[childId] || null;
      const defaultScale = (Array.isArray(partScale) && partScale.length >= 3) ? [...partScale] : [1, 1, 1];
      const effPos = savedXform?.pos ? [...savedXform.pos] : [...partPos];
      const effRot = savedXform?.rot ? [...savedXform.rot] : [...(partRot || [0, 0, 0])];
      const effScale = savedXform?.scale ? [...savedXform.scale] : defaultScale;

      let geo;
      if (shape === 'cylinder') {
        geo = new THREE.CylinderGeometry(dims[0], dims[1], dims[2], dims[3] || 18);
      } else if (shape === 'cone') {
        geo = new THREE.ConeGeometry(dims[0], dims[1], dims[2] || 4);
      } else if (shape === 'sphere') {
        geo = new THREE.SphereGeometry(dims[0], dims[1] || 16, dims[2] || 12);
      } else {
        geo = new THREE.BoxGeometry(dims[0], dims[1], dims[2]);
      }

      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(savedColor),
        roughness: 0.48,
        metalness: 0.08,
        side: THREE.DoubleSide
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = partName;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.position.set(effPos[0], effPos[1], effPos[2]);
      mesh.rotation.set(effRot[0] * Math.PI / 180, effRot[1] * Math.PI / 180, effRot[2] * Math.PI / 180);
      mesh.scale.set(effScale[0], effScale[1], effScale[2]);
      mesh.userData = { id: childId, type: 'custom_mesh', parentRootId: id };
      rootGroup.add(mesh);
      if (isPreviewOnly) return mesh;

      const childRec = {
        data: {
          id: childId,
          name: partName,
          type: shape === 'box' ? 'cube' : (shape === 'cylinder' ? 'cylinder' : (shape === 'sphere' ? 'sphere' : 'triangle')),
          parentId: id,
          pos: effPos,
          rot: effRot,
          scale: effScale,
          color: savedColor,
          hasCustomColor: true,
          keyframes: savedXform?.keyframes ? JSON.parse(JSON.stringify(savedXform.keyframes)) : {}
        },
        mesh,
        parentId: id,
        isChildNode: true,
        rawFileState: {
          pos: [...partPos],
          rot: [...(partRot || [0, 0, 0])],
          scale: [...defaultScale]
        }
      };
      this.sceneObjects.set(childId, childRec);
      childrenIds.push(childId);
      blockoutPartsMeta.push({
        name: partName,
        shape,
        dims: [...dims],
        pos: effPos,
        rot: effRot,
        scale: effScale,
        color: savedColor
      });
      return childRec;
    };

    if (cleanKey === 'blockout_living_room') {
      // Floor top surface at Y = 0.0 (dims[1]=0.1, pos.y=-0.05) & L-Shaped Walls with Window Cutout
      addPart('Floor_地面', 'box', [6.4, 0.1, 5.4], [0, -0.05, 0], [0, 0, 0], '#475569');
      addPart('Wall_Back_背景墙', 'box', [6.4, 3.0, 0.18], [0, 1.5, -2.6], [0, 0, 0], '#64748b');
      addPart('Wall_Left_Bottom_窗下墙', 'box', [0.18, 0.9, 5.4], [-3.11, 0.45, 0], [0, 0, 0], '#94a3b8');
      addPart('Wall_Left_Top_窗上梁', 'box', [0.18, 0.6, 5.4], [-3.11, 2.7, 0], [0, 0, 0], '#94a3b8');
      addPart('Wall_Left_Rear_左后墙柱', 'box', [0.18, 1.5, 1.4], [-3.11, 1.65, -2.0], [0, 0, 0], '#94a3b8');
      addPart('Wall_Left_Front_左前墙柱', 'box', [0.18, 1.5, 1.4], [-3.11, 1.65, 2.0], [0, 0, 0], '#94a3b8');
      // L-Sofa, Cushions, Rug, Coffee Table, TV Stand & TV, Floor Lamp (aligned to Y = 0.0 floor top)
      addPart('Rug_地毯', 'box', [3.6, 0.02, 2.6], [0.2, -0.008, 0.2], [0, 0, 0], '#0284c7');
      addPart('Sofa_Base_沙发座', 'box', [2.8, 0.42, 0.95], [0.2, 0.21, 1.45], [0, 0, 0], '#f97316');
      addPart('Sofa_Back_沙发靠背', 'box', [2.8, 0.52, 0.22], [0.2, 0.68, 1.82], [0, 0, 0], '#ea580c');
      addPart('Sofa_Chaise_贵妃榻', 'box', [0.95, 0.42, 1.75], [-0.72, 0.21, 1.05], [0, 0, 0], '#fb923c');
      addPart('CoffeeTable_茶几', 'box', [1.4, 0.42, 0.75], [0.4, 0.21, 0.05], [0, 0, 0], '#eab308');
      addPart('TV_Stand_电视柜', 'box', [2.6, 0.48, 0.5], [0.2, 0.24, -2.2], [0, 0, 0], '#10b981');
      addPart('TV_Screen_电视屏幕', 'box', [1.85, 1.05, 0.08], [0.2, 1.15, -2.35], [0, 0, 0], '#ec4899');
      addPart('FloorLamp_Pole_落地灯杆', 'cylinder', [0.04, 0.06, 1.75, 12], [-1.85, 0.875, -1.85], [0, 0, 0], '#a855f7');
      addPart('FloorLamp_Shade_灯罩', 'cylinder', [0.24, 0.32, 0.38, 16], [-1.85, 1.82, -1.85], [0, 0, 0], '#d946ef');
    } else if (cleanKey === 'blockout_office') {
      // Floor top surface at Y = 0.0 (dims[1]=0.1, pos.y=-0.05)
      addPart('Office_Floor_地面', 'box', [8.4, 0.1, 6.4], [0, -0.05, 0], [0, 0, 0], '#475569');
      addPart('Office_Wall_Back_后墙', 'box', [8.4, 3.2, 0.18], [0, 1.6, -3.1], [0, 0, 0], '#64748b');
      addPart('Office_Pillar_L_左立柱', 'box', [0.45, 3.2, 0.45], [-3.8, 1.6, -2.8], [0, 0, 0], '#94a3b8');
      addPart('Office_Pillar_R_右立柱', 'box', [0.45, 3.2, 0.45], [3.8, 1.6, -2.8], [0, 0, 0], '#94a3b8');
      // 4 Workstation Desks + Partitions + Monitors + Chairs (resting on Y = 0.0)
      const deskCoords = [[-1.9, -0.6], [0.5, -0.6], [-1.9, 1.2], [0.5, 1.2]];
      deskCoords.forEach(([dx, dz], idx) => {
        const n = idx + 1;
        addPart(`Desk_${n}_办公桌`, 'box', [1.6, 0.74, 0.8], [dx, 0.37, dz], [0, 0, 0], '#06b6d4');
        addPart(`Partition_${n}_屏风隔断`, 'box', [1.64, 1.15, 0.08], [dx, 0.575, dz - 0.42], [0, 0, 0], '#3b82f6');
        addPart(`Monitor_${n}_显示器`, 'box', [0.62, 0.38, 0.06], [dx, 0.97, dz - 0.18], [0, 0, 0], '#ec4899');
        addPart(`Chair_${n}_办公椅`, 'box', [0.52, 0.88, 0.52], [dx, 0.44, dz + 0.58], [0, 0, 0], '#f59e0b');
      });
      // Side Conference Table & Filing Cabinet
      addPart('MeetingTable_会议长桌', 'box', [1.4, 0.76, 2.8], [2.8, 0.38, 0.3], [0, 0, 0], '#10b981');
      addPart('FilingCabinet_文件柜', 'box', [2.2, 1.85, 0.55], [-2.2, 0.925, -2.65], [0, 0, 0], '#84cc16');
    } else if (cleanKey === 'blockout_ancient') {
      // Ground top surface at Y = 0.0 (dims[1]=0.1, pos.y=-0.05)
      addPart('Courtyard_庭院地面', 'box', [48.0, 0.1, 28.0], [0, -0.05, -7.0], [0, 0, 0], '#475569');
      // Courtyard core aligned to Y = 0.0 ground
      addPart('Terrace_Base_一层台基', 'box', [10.4, 0.65, 6.6], [0, 0.325, -2.2], [0, 0, 0], '#94a3b8');
      addPart('Terrace_Upper_二层台基', 'box', [8.8, 0.45, 5.2], [0, 0.87, -2.2], [0, 0, 0], '#cbd5e1');
      addPart('Steps_Center_御路踏道', 'box', [2.4, 0.6, 2.0], [0, 0.30, 1.6], [18, 0, 0], '#eab308');
      addPart('MainHall_Body_主殿殿身', 'box', [7.2, 3.4, 3.8], [0, 2.75, -2.2], [0, 0, 0], '#ef4444');
      for (const px of [-3.6, -1.8, 0, 1.8, 3.6]) {
        addPart(`Pillar_Front_${px > 0 ? 'R' : 'L'}${Math.abs(px)}_前檐柱`, 'cylinder', [0.22, 0.24, 3.4, 14], [px, 2.75, -0.1], [0, 0, 0], '#dc2626');
      }
      addPart('Roof_Lower_下层飞檐', 'box', [9.8, 0.45, 5.8], [0, 4.60, -2.1], [0, 0, 0], '#f59e0b');
      addPart('Roof_Upper_上层大顶', 'cone', [5.6, 2.2, 4], [0, 5.80, -2.1], [0, 45, 0], '#d97706');
      addPart('Roof_Ridge_正脊吻兽', 'box', [5.4, 0.42, 0.35], [0, 6.60, -2.1], [0, 0, 0], '#fde047');
      addPart('SideHall_West_西配殿', 'box', [2.4, 2.8, 5.2], [-6.2, 1.40, 1.2], [0, 0, 0], '#10b981');
      addPart('SideRoof_West_西配殿顶', 'cone', [2.8, 1.4, 4], [-6.2, 3.40, 1.2], [0, 45, 0], '#059669');
      addPart('SideHall_East_东配殿', 'box', [2.4, 2.8, 5.2], [6.2, 1.40, 1.2], [0, 0, 0], '#06b6d4');
      addPart('SideRoof_East_东配殿顶', 'cone', [2.8, 1.4, 4], [6.2, 3.40, 1.2], [0, 45, 0], '#0891b2');
      // Expanded Rear Courtyard: Grand Rear Palace (后寝大殿), Rear Terrace, & Imperial Walkway
      addPart('RearWalkway_后庭丹陛甬道', 'box', [2.6, 0.25, 5.2], [0, 0.125, -8.0], [0, 0, 0], '#cbd5e1');
      addPart('RearTerrace_后殿高台', 'box', [14.0, 0.9, 7.2], [0, 0.45, -14.2], [0, 0, 0], '#94a3b8');
      addPart('RearHall_Body_后寝大殿', 'box', [10.6, 4.2, 4.6], [0, 3.00, -14.2], [0, 0, 0], '#b91c1c');
      addPart('RearHall_RoofLower_后殿重檐', 'box', [13.2, 0.5, 6.6], [0, 5.30, -14.2], [0, 0, 0], '#f59e0b');
      addPart('RearHall_RoofTop_后殿大顶', 'cone', [7.5, 2.6, 4], [0, 6.80, -14.2], [0, 45, 0], '#d97706');
      // Expanded Left (-X) & Right (+X) Courtyards: Bell & Drum Towers (钟鼓楼), Side Wing Halls, & Corner Pavilions (角楼/凉亭)
      addPart('BellTower_Base_西侧钟楼台座', 'box', [4.8, 2.2, 4.8], [-14.5, 1.10, -3.5], [0, 0, 0], '#64748b');
      addPart('BellTower_Body_西侧钟楼楼身', 'box', [3.2, 3.4, 3.2], [-14.5, 3.90, -3.5], [0, 0, 0], '#dc2626');
      addPart('BellTower_Roof_西侧钟楼攒尖顶', 'cone', [3.4, 2.2, 4], [-14.5, 6.70, -3.5], [0, 45, 0], '#f59e0b');
      addPart('DrumTower_Base_东侧鼓楼台座', 'box', [4.8, 2.2, 4.8], [14.5, 1.10, -3.5], [0, 0, 0], '#64748b');
      addPart('DrumTower_Body_东侧鼓楼楼身', 'box', [3.2, 3.4, 3.2], [14.5, 3.90, -3.5], [0, 0, 0], '#dc2626');
      addPart('DrumTower_Roof_东侧鼓楼攒尖顶', 'cone', [3.4, 2.2, 4], [14.5, 6.70, -3.5], [0, 45, 0], '#f59e0b');
      addPart('WestWing_Rear_西后厢房', 'box', [3.2, 3.0, 7.6], [-11.5, 1.50, -12.5], [0, 0, 0], '#0d9488');
      addPart('WestWing_RearRoof_西后厢房顶', 'cone', [3.8, 1.6, 4], [-11.5, 3.80, -12.5], [0, 45, 0], '#0f766e');
      addPart('EastWing_Rear_东后厢房', 'box', [3.2, 3.0, 7.6], [11.5, 1.50, -12.5], [0, 0, 0], '#0284c7');
      addPart('EastWing_RearRoof_东后厢房顶', 'cone', [3.8, 1.6, 4], [11.5, 3.80, -12.5], [0, 45, 0], '#0369a1');
      // Corner Hexagonal Pavilions & Perimeter Palace Walls
      const pavCoords = [[-19.5, 3.2, 'SW_西南'], [19.5, 3.2, 'SE_东南'], [-19.5, -16.8, 'NW_西北'], [19.5, -16.8, 'NE_东北']];
      pavCoords.forEach(([px, pz, tag]) => {
        addPart(`Pavilion_${tag}_凉亭基座`, 'cylinder', [2.1, 2.2, 0.5, 6], [px, 0.25, pz], [0, 0, 0], '#94a3b8');
        addPart(`Pavilion_${tag}_凉亭柱廊`, 'cylinder', [1.4, 1.4, 2.6, 6], [px, 1.80, pz], [0, 0, 0], '#ef4444');
        addPart(`Pavilion_${tag}_六角亭顶`, 'cone', [2.5, 1.8, 6], [px, 3.95, pz], [0, 0, 0], '#eab308');
      });
      addPart('PalaceWall_Back_后宫墙', 'box', [46.0, 2.6, 0.6], [0, 1.30, -20.2], [0, 0, 0], '#b91c1c');
      addPart('PalaceWall_West_西宫墙', 'box', [0.6, 2.6, 26.0], [-23.2, 1.30, -7.0], [0, 0, 0], '#b91c1c');
      addPart('PalaceWall_East_东宫墙', 'box', [0.6, 2.6, 26.0], [23.2, 1.30, -7.0], [0, 0, 0], '#b91c1c');
      // Ancient Cypress Trees (古柏) & Bronze Incense Burner in Expanded Courtyard
      addPart('IncenseBurner_宝鼎香炉', 'cylinder', [0.65, 0.52, 1.35, 12], [0, 0.675, 3.8], [0, 0, 0], '#f59e0b');
      const cypressCoords = [[-10.2, 3.5], [10.2, 3.5], [-9.2, -7.8], [9.2, -7.8], [-16.8, -9.5], [16.8, -9.5], [-6.8, -18.2], [6.8, -18.2]];
      cypressCoords.forEach(([cx, cz], idx) => {
        addPart(`Cypress_${idx + 1}_Trunk_古柏树干`, 'cylinder', [0.24, 0.32, 2.6, 8], [cx, 1.30, cz], [0, 0, 0], '#78350f');
        addPart(`Cypress_${idx + 1}_Crown_古柏树冠`, 'cone', [1.45, 3.6, 7], [cx, 3.85, cz], [0, idx * 30, 0], '#15803d');
      });
    } else if (cleanKey === 'blockout_mountain_river') {
      // River Water & Banks top surface aligned at Y = 0.0 so characters standing at Y=0 are never submerged
      addPart('River_Water_河流水面', 'box', [78.0, 0.12, 44.0], [0, -0.06, -11.0], [0, 0, 0], '#0284c7');
      // Banks, mountains, and shoals aligned to Y = 0.0
      addPart('Bank_Left_左河岸滩涂', 'box', [9.5, 0.55, 22.0], [-8.2, -0.273, 0], [0, 6, 0], '#65a30d');
      addPart('Bank_Right_右河岸滩涂', 'box', [9.5, 0.55, 22.0], [8.2, -0.273, 0], [0, -6, 0], '#84cc16');
      addPart('Mtn_Left_Main_左主峰', 'cone', [6.2, 11.5, 6], [-9.5, 5.8, -4.5], [0, 15, 0], '#f97316');
      addPart('Mtn_Left_Sub_左次峰', 'cone', [4.8, 7.8, 5], [-7.5, 3.9, 3.2], [0, 35, 0], '#fb923c');
      addPart('Mtn_Right_Main_右主峰', 'cone', [6.8, 13.0, 6], [10.0, 6.5, -2.5], [0, -20, 0], '#a855f7');
      addPart('Mtn_Right_Front_右前峰', 'cone', [4.2, 6.4, 5], [7.2, 3.2, 5.0], [0, 10, 0], '#c084fc');
      addPart('Mtn_Distant_远景高山', 'cone', [9.5, 15.5, 7], [0.5, 7.75, -11.5], [0, 25, 0], '#6366f1');
      addPart('Rock_Shoal_1_河心礁石1', 'sphere', [1.1, 8, 6], [-1.4, 0.35, 2.2], [0, 0, 0], '#eab308');
      addPart('Rock_Shoal_2_河心礁石2', 'sphere', [0.85, 8, 6], [1.6, 0.28, -1.8], [0, 0, 0], '#facc15');
      // Expanded Riverbanks & Terraces in Left, Right, and Back zones (top surface at Y = 0.0)
      addPart('Bank_Ext_West_西侧广阔岸地', 'box', [24.0, 0.65, 44.0], [-25.5, -0.323, -11.0], [0, 2, 0], '#4d7c0f');
      addPart('Bank_Ext_East_东侧广阔岸地', 'box', [24.0, 0.65, 44.0], [25.5, -0.323, -11.0], [0, -2, 0], '#65a30d');
      addPart('Bank_Rear_Left_左后河湾岸滩', 'box', [11.0, 0.58, 22.0], [-9.2, -0.288, -22.0], [0, -8, 0], '#84cc16');
      addPart('Bank_Rear_Right_右后河湾岸滩', 'box', [11.0, 0.58, 22.0], [9.8, -0.288, -22.0], [0, 10, 0], '#65a30d');
      // Highly Varied Distant & Flanking Mountain Shapes (Spire Peaks, Sprawling Ridges, Stepped Cliffs, Karst Pillars, Low Foothills)
      addPart('Mtn_West_Spire_西侧奇险剑峰', 'cone', [4.2, 21.5, 4], [-18.5, 10.75, -7.2], [4, 28, -5], '#ea580c', [0.75, 1.25, 0.85]);
      addPart('Mtn_West_LongRidge_西侧横亘长岭', 'cone', [9.5, 11.2, 6], [-24.5, 5.6, 2.5], [0, -18, 0], '#f97316', [1.85, 0.82, 0.72]);
      addPart('Mtn_West_Foothill_西南低矮丘陵', 'sphere', [5.2, 9, 7], [-15.8, 1.8, 6.8], [0, 15, 0], '#fb923c', [1.45, 0.52, 1.15]);
      addPart('Mtn_West_Mesa_西北断崖台山', 'box', [13.5, 14.8, 8.2], [-28.5, 7.4, -15.5], [0, 14, -4], '#c2410c');
      addPart('Mtn_West_FarColossus_西北极远巨峰', 'cone', [13.0, 28.5, 7], [-31.0, 14.25, -26.5], [0, 35, 0], '#9a3412', [1.25, 1.15, 0.9]);
      addPart('Mtn_East_Karst1_东侧喀斯特孤峰', 'cylinder', [2.8, 3.8, 18.5, 6], [17.8, 9.25, -6.0], [3, -15, 4], '#9333ea', [0.85, 1.15, 0.95]);
      addPart('Mtn_East_KarstCap_孤峰尖顶', 'cone', [3.2, 6.5, 6], [17.5, 20.8, -6.0], [0, 20, 0], '#a855f7');
      addPart('Mtn_East_BroadMassif_东侧宽阔山峦', 'cone', [10.8, 13.5, 5], [25.5, 6.75, 1.8], [0, -32, 0], '#a855f7', [1.65, 0.78, 1.25]);
      addPart('Mtn_East_CliffSlab_东岸倾斜岩壁', 'box', [6.5, 9.8, 11.5], [14.8, 4.9, -15.0], [8, -12, 14], '#7e22ce');
      addPart('Mtn_East_FarTwinL_东北远景双子峰左', 'cone', [6.5, 24.0, 4], [26.0, 12.0, -25.0], [0, 18, -4], '#6b21a8', [0.82, 1.2, 0.88]);
      addPart('Mtn_East_FarTwinR_东北远景双子峰右', 'cone', [5.2, 19.5, 5], [32.2, 9.75, -22.5], [0, -25, 6], '#7e22ce', [0.9, 1.05, 0.78]);
      addPart('Mtn_Rear_GrandPeak_远景中央擎天主峰', 'cone', [14.5, 29.0, 7], [-2.2, 14.5, -28.0], [0, 12, 0], '#4f46e5', [1.35, 1.1, 0.85]);
      addPart('Mtn_Rear_Saddle_远景马鞍横山', 'box', [19.0, 11.5, 6.5], [-13.5, 5.75, -25.5], [5, -16, -8], '#6366f1');
      addPart('Mtn_Rear_Needle_远景偏右险峻石笋峰', 'cone', [3.8, 22.5, 5], [11.8, 11.25, -26.8], [-4, 28, 5], '#818cf8', [0.7, 1.3, 0.75]);
      // Varied River Shoals (Flat Rock Slabs, Jagged Reefs, Round Cobbles) & Diverse Riparian Trees
      const extraShoals = [
        ['Rock_Shoal_Slab1_扁平河滩岩', 'sphere', [1.3, 8, 6], [-2.4, 0.25, -8.5], [0, 22, 0], '#eab308', [1.85, 0.35, 1.25]],
        ['Rock_Shoal_Jagged2_棱角暗礁', 'cone', [1.1, 2.2, 4], [2.6, 0.9, -14.8], [14, 35, -10], '#facc15', [1.2, 0.85, 0.9]],
        ['Rock_Shoal_Boulder3_河湾巨砾', 'sphere', [1.5, 8, 6], [-1.5, 0.55, -21.5], [0, -18, 0], '#ca8a04', [1.3, 0.72, 1.5]],
        ['Rock_Shoal_Flat4_远景浅滩石', 'box', [2.8, 0.45, 1.9], [2.1, 0.22, -27.2], [4, 28, -3], '#eab308', [1, 1, 1]],
        ['Rock_Bank_West_西岸卧石', 'sphere', [1.6, 7, 6], [-15.2, 0.75, 4.2], [0, 40, 0], '#a16207', [1.6, 0.55, 1.1]],
        ['Rock_Bank_East_东岸立石', 'box', [1.8, 3.2, 1.5], [15.8, 1.8, -1.5], [-8, 15, 12], '#ca8a04', [1, 1, 1]]
      ];
      extraShoals.forEach(([rName, shape, dims, rpos, rrot, col, rsc]) => {
        addPart(rName, shape, dims, rpos, rrot, col, rsc);
      });
      const bankTrees = [
        [-14.5, 6.2, 0.85, 'cone', [0.75, 1.35, 0.75], '#10b981'],
        [-16.8, -2.5, 1.55, 'sphere', [1.55, 0.78, 1.4], '#15803d'],
        [-15.0, -14.0, 1.15, 'cone', [1.1, 1.0, 1.1], '#059669'],
        [-24.2, -11.5, 1.85, 'cone', [0.8, 1.45, 0.8], '#047857'],
        [14.8, 6.5, 1.4, 'sphere', [1.6, 0.72, 1.5], '#16a34a'],
        [16.5, -3.2, 0.9, 'cone', [0.7, 1.3, 0.7], '#10b981'],
        [15.4, -15.8, 1.65, 'sphere', [1.4, 0.85, 1.35], '#15803d'],
        [24.8, -11.8, 2.05, 'cone', [1.25, 1.15, 1.25], '#065f46']
      ];
      bankTrees.forEach(([tx, tz, sc, crownShape, crownScale, col], idx) => {
        const th = 2.0 * sc;
        const ch = 3.4 * sc;
        addPart(`RiverTree_${idx + 1}_Trunk_河岸树干`, 'cylinder', [0.18 * sc, 0.28 * sc, th, 8], [tx, th * 0.5, tz], [0, 0, 0], '#78350f');
        if (crownShape === 'sphere') {
          addPart(`RiverTree_${idx + 1}_Crown_阔叶树冠`, 'sphere', [1.45 * sc, 10, 8], [tx, th + 0.9 * sc, tz], [0, idx * 35, 0], col, crownScale);
        } else {
          addPart(`RiverTree_${idx + 1}_Crown_针叶树冠`, 'cone', [1.5 * sc, ch, 7], [tx, th + ch * 0.42, tz], [0, idx * 35, 0], col, crownScale);
        }
      });
    } else if (cleanKey === 'blockout_forest') {
      // Ground top surface at Y = 0.0 (dims[1]=0.14, pos.y=-0.07)
      addPart('Forest_Ground_林地地面', 'box', [60.0, 0.14, 40.0], [0, -0.07, -10.0], [0, 0, 0], '#3f6212');
      // Original ring of 10 trees and 2 rocks (kept 100% unchanged)
      const treeSpecs = [
        [-5.2, -5.5, 1.15, '#10b981'], [-2.0, -6.8, 1.35, '#059669'], [2.4, -6.4, 1.25, '#34d399'],
        [5.8, -4.8, 1.1, '#10b981'], [-6.5, -1.2, 1.2, '#22c55e'], [6.4, -0.8, 1.3, '#16a34a'],
        [-5.8, 3.6, 1.0, '#4ade80'], [5.6, 3.8, 1.05, '#10b981'], [-3.4, -3.2, 0.9, '#14b8a6'],
        [3.6, -3.0, 0.95, '#0d9488']
      ];
      treeSpecs.forEach(([tx, tz, sc, col], idx) => {
        const n = idx + 1;
        const trunkH = 2.2 * sc;
        const crownH = 3.8 * sc;
        addPart(`Tree_${n}_Trunk_树干`, 'cylinder', [0.22 * sc, 0.3 * sc, trunkH, 10], [tx, trunkH * 0.5, tz], [0, 0, 0], '#92400e');
        addPart(`Tree_${n}_Crown_树冠`, 'cone', [1.65 * sc, crownH, 7], [tx, trunkH + crownH * 0.42, tz], [0, idx * 25, 0], col);
      });
      addPart('Forest_Rock_L_林间巨石左', 'sphere', [1.1, 7, 6], [-2.8, 0.55, 1.5], [0, 20, 0], '#64748b');
      addPart('Forest_Rock_R_林间巨石右', 'sphere', [0.85, 7, 6], [2.9, 0.42, 0.8], [0, -15, 0], '#94a3b8');

      // Winding, curving river meandering through the middle of the Forest scene (z: -29.5 -> +9.5)
      const forestRiverWaypoints = [
        [-1.8, -29.5], [0.8, -26.0], [2.6, -22.2], [1.2, -18.5],
        [-2.2, -14.8], [-3.0, -11.2], [-0.4, -8.2], [0.3, -5.0],
        [-0.9, -1.8], [1.1, 1.5], [-0.8, 5.2], [0.9, 9.5]
      ];
      for (let i = 0; i < forestRiverWaypoints.length - 1; i++) {
        const [x0, z0] = forestRiverWaypoints[i];
        const [x1, z1] = forestRiverWaypoints[i + 1];
        const mx = parseFloat(((x0 + x1) * 0.5).toFixed(2));
        const mz = parseFloat(((z0 + z1) * 0.5).toFixed(2));
        const dx = x1 - x0;
        const dz = z1 - z0;
        const segLen = parseFloat((Math.hypot(dx, dz) + 0.65).toFixed(2));
        const yawDeg = parseFloat((Math.atan2(dx, dz) * 180 / Math.PI).toFixed(1));
        const segW = parseFloat((2.1 + 0.35 * Math.sin(i * 0.9)).toFixed(2));
        addPart(`Forest_River_Seg_${i + 1}_林间蜿蜒河段`, 'box', [segW, 0.05, segLen], [mx, -0.023, mz], [0, yawDeg, 0], i % 2 === 0 ? '#0284c7' : '#0ea5e9');
      }

      // Expanded Forest: Richly varied tree sizes (0.6x shrubs to 2.3x ancient giants) and crown shapes (tall spire cones, wide umbrella spheres, flat-top cylinders, multi-tier pines)
      const variedForestSpecs = [
        // [tx, tz, sc, style ('spire'|'umbrella'|'ancient'|'layered'|'pine'), col]
        [-11.5, 6.2, 0.85, 'spire', '#16a34a'], [-15.8, 4.5, 1.75, 'umbrella', '#15803d'],
        [-21.5, 6.8, 1.1, 'pine', '#22c55e'], [-26.2, 3.2, 2.15, 'ancient', '#047857'],
        [-12.4, -2.5, 1.35, 'layered', '#059669'], [-18.2, -1.8, 0.78, 'spire', '#34d399'],
        [-24.5, -3.6, 1.85, 'umbrella', '#16a34a'], [-14.0, -9.5, 1.05, 'pine', '#0d9488'],
        [-20.8, -10.5, 2.25, 'ancient', '#065f46'], [-26.8, -11.8, 0.92, 'spire', '#10b981'],
        [-11.2, -16.5, 1.5, 'umbrella', '#22c55e'], [-17.5, -18.2, 1.95, 'layered', '#059669'],
        [-23.8, -19.5, 0.88, 'pine', '#16a34a'], [-9.5, -24.2, 2.1, 'ancient', '#15803d'],
        [-16.2, -25.8, 1.25, 'spire', '#10b981'], [-24.5, -26.5, 2.35, 'umbrella', '#047857'],
        [11.2, 6.0, 1.6, 'umbrella', '#10b981'], [16.4, 4.8, 0.82, 'spire', '#15803d'],
        [22.0, 6.5, 1.9, 'ancient', '#16a34a'], [26.5, 2.8, 1.15, 'pine', '#22c55e'],
        [12.8, -2.2, 0.75, 'pine', '#34d399'], [18.5, -1.5, 1.7, 'layered', '#059669'],
        [24.8, -4.2, 2.05, 'umbrella', '#15803d'], [13.6, -9.8, 1.1, 'spire', '#0d9488'],
        [20.2, -11.2, 2.2, 'ancient', '#065f46'], [26.4, -12.5, 0.95, 'pine', '#22c55e'],
        [10.8, -16.2, 1.65, 'umbrella', '#16a34a'], [17.2, -17.8, 0.85, 'spire', '#059669'],
        [23.5, -20.2, 2.15, 'layered', '#15803d'], [9.8, -23.8, 1.3, 'pine', '#10b981'],
        [16.8, -25.5, 2.3, 'ancient', '#047857'], [24.8, -26.2, 1.45, 'spire', '#16a34a'],
        [-5.8, -13.5, 0.9, 'spire', '#14b8a6'], [5.8, -13.2, 1.55, 'umbrella', '#10b981'],
        [-6.4, -21.0, 1.85, 'layered', '#059669'], [6.4, -20.5, 0.8, 'pine', '#22c55e']
      ];
      variedForestSpecs.forEach(([tx, tz, sc, style, col], idx) => {
        const n = idx + 11;
        if (style === 'spire') {
          const th = 1.8 * sc;
          const ch = 5.4 * sc;
          addPart(`Tree_${n}_Trunk_瘦杉树干`, 'cylinder', [0.16 * sc, 0.24 * sc, th, 8], [tx, th * 0.5, tz], [0, 0, 0], '#78350f');
          addPart(`Tree_${n}_Crown_尖塔杉冠`, 'cone', [1.15 * sc, ch, 6], [tx, th + ch * 0.45, tz], [0, idx * 29, 0], col, [0.78, 1.28, 0.78]);
        } else if (style === 'umbrella') {
          const th = 2.4 * sc;
          addPart(`Tree_${n}_Trunk_阔叶树干`, 'cylinder', [0.26 * sc, 0.36 * sc, th, 9], [tx, th * 0.5, tz], [0, 0, 0], '#78350f');
          addPart(`Tree_${n}_Crown_伞状树冠`, 'sphere', [1.75 * sc, 10, 8], [tx, th + 1.05 * sc, tz], [0, idx * 23, 0], col, [1.55, 0.68, 1.42]);
        } else if (style === 'ancient') {
          const th = 2.8 * sc;
          addPart(`Tree_${n}_Trunk_古木主干`, 'cylinder', [0.35 * sc, 0.52 * sc, th, 10], [tx, th * 0.5, tz], [0, 0, 0], '#5c2d0c');
          addPart(`Tree_${n}_Crown_古木巨冠`, 'sphere', [2.1 * sc, 11, 9], [tx, th + 1.35 * sc, tz], [0, idx * 19, 0], col, [1.45, 0.88, 1.35]);
        } else if (style === 'layered') {
          const th = 2.1 * sc;
          addPart(`Tree_${n}_Trunk_重冠树干`, 'cylinder', [0.22 * sc, 0.32 * sc, th, 8], [tx, th * 0.5, tz], [0, 0, 0], '#78350f');
          addPart(`Tree_${n}_CrownLow_下层树冠`, 'cone', [1.95 * sc, 2.8 * sc, 7], [tx, th + 1.1 * sc, tz], [0, idx * 17, 0], col, [1.2, 0.9, 1.2]);
          addPart(`Tree_${n}_CrownTop_上层树冠`, 'cone', [1.35 * sc, 2.6 * sc, 7], [tx, th + 2.7 * sc, tz], [0, idx * 37, 0], '#34d399');
        } else {
          const th = 2.2 * sc;
          const ch = 3.8 * sc;
          addPart(`Tree_${n}_Trunk_松树干`, 'cylinder', [0.22 * sc, 0.3 * sc, th, 9], [tx, th * 0.5, tz], [0, 0, 0], '#78350f');
          addPart(`Tree_${n}_Crown_松树冠`, 'cone', [1.65 * sc, ch, 7], [tx, th + ch * 0.42, tz], [0, idx * 29, 0], col);
        }
      });
      // Low Forest Shrubs, Fallen Hollow Logs & Varied Boulders
      const shrubsAndLogs = [
        ['Bush_1_低矮灌木簇', 'sphere', [0.95, 8, 6], [-9.2, 0.45, 2.8], [0, 15, 0], '#4ade80', [1.55, 0.58, 1.25]],
        ['Bush_2_河岸灌木丛', 'sphere', [1.1, 8, 6], [8.8, 0.52, -5.2], [0, -25, 0], '#22c55e', [1.4, 0.62, 1.65]],
        ['Bush_3_深林阔叶丛', 'sphere', [1.35, 8, 6], [-15.2, 0.65, -13.5], [0, 40, 0], '#16a34a', [1.7, 0.55, 1.3]],
        ['Bush_4_东林矮灌木', 'sphere', [1.2, 8, 6], [15.5, 0.58, -14.2], [0, 10, 0], '#4ade80', [1.35, 0.6, 1.5]],
        ['FallenLog_1_林间倒木左', 'cylinder', [0.28, 0.32, 4.6, 8], [-9.8, 0.32, -6.4], [88, 32, 15], '#78350f', [1, 1, 1]],
        ['FallenLog_2_林间倒木右', 'cylinder', [0.25, 0.3, 4.2, 8], [10.4, 0.3, -11.5], [90, -24, -10], '#78350f', [1, 1, 1]],
        ['Forest_FlatRock_1_青苔扁石', 'sphere', [1.35, 7, 6], [-14.5, 0.42, -5.8], [0, 20, 0], '#475569', [1.75, 0.42, 1.2]],
        ['Forest_Crag_2_林间棱角立石', 'cone', [1.2, 3.2, 4], [14.8, 1.6, -6.8], [8, -28, 6], '#64748b', [0.9, 1.15, 1.25]],
        ['Forest_Boulder_3_远景巨砾左', 'sphere', [1.65, 7, 6], [-19.5, 0.85, -14.2], [0, 35, 0], '#475569', [1.4, 0.75, 1.1]],
        ['Forest_Boulder_4_远景巨砾右', 'sphere', [1.5, 7, 6], [20.5, 0.65, -14.8], [0, -18, 0], '#64748b', [1.2, 0.6, 1.55]]
      ];
      shrubsAndLogs.forEach(([bName, shape, dims, bpos, brot, col, bsc]) => {
        addPart(bName, shape, dims, bpos, brot, col, bsc);
      });
    } else if (cleanKey === 'blockout_desert') {
      // Ground top surface at Y = 0.0 (dims[1]=0.14, pos.y=-0.07)
      addPart('Desert_Floor_沙漠基底', 'box', [72.0, 0.14, 44.0], [0, -0.07, -11.0], [0, 0, 0], '#d97706');
      // Original desert dunes & yardang rocks (kept 100% unchanged)
      addPart('Dune_Back_Left_远景左沙丘', 'cone', [8.5, 5.2, 6], [-6.5, 2.6, -7.2], [0, 22, 0], '#f59e0b');
      addPart('Dune_Back_Right_远景右沙丘', 'cone', [9.5, 6.4, 6], [6.2, 3.2, -6.5], [0, -18, 0], '#fbbf24');
      addPart('Dune_Mid_中景沙脊', 'box', [14.0, 1.8, 4.5], [-1.5, 0.9, -2.5], [0, 14, -8], '#f97316');
      addPart('Yardang_Rock_1_风蚀雅丹岩左', 'box', [2.2, 3.8, 1.6], [-4.5, 1.9, 1.2], [0, 18, 4], '#b45309');
      addPart('Yardang_Rock_2_风蚀雅丹岩右', 'box', [1.8, 2.9, 1.4], [4.2, 1.45, 2.0], [0, -24, -3], '#92400e');

      // Expanded Desert: Highly varied dunes (Long sweeping wind ridges, Low barchan mounds, Towering star dunes) & Diverse Yardang / Sandstone formations
      addPart('Dune_West_LongRidge_西侧流线长沙梁', 'cone', [9.5, 5.8, 5], [-21.5, 2.9, -3.8], [0, 28, 0], '#f59e0b', [2.15, 0.72, 0.78]);
      addPart('Dune_West_LowMound_西南低缓沙包', 'sphere', [6.2, 10, 7], [-25.5, 1.2, 5.2], [0, -15, 0], '#fbbf24', [1.65, 0.35, 1.15]);
      addPart('Dune_West_MegaStar_西北巨型星状沙山', 'cone', [13.5, 15.5, 6], [-26.0, 7.75, -22.5], [0, 35, 0], '#d97706', [1.35, 1.15, 0.92]);
      addPart('Dune_East_Crescent_东侧新月形沙丘', 'cone', [10.2, 6.8, 6], [22.0, 3.4, -3.2], [0, -24, 0], '#fbbf24', [0.82, 0.95, 1.95]);
      addPart('Dune_East_LowWave_东南起伏沙浪', 'box', [15.5, 1.6, 5.2], [23.5, 0.8, 5.8], [4, 18, -6], '#f59e0b');
      addPart('Dune_East_MegaRidge_东北远景高大沙岭', 'cone', [14.2, 17.8, 5], [25.5, 8.9, -21.5], [0, -30, 0], '#eab308', [1.55, 1.1, 0.85]);
      addPart('Dune_Rear_Colossus_远景中央主沙峰', 'cone', [16.0, 19.5, 7], [0.8, 9.75, -26.5], [0, 12, 0], '#f97316', [1.45, 1.05, 0.82]);
      addPart('Dune_Rear_Slope_远景偏左斜沙坡', 'box', [18.5, 4.5, 7.5], [-12.8, 2.25, -19.0], [8, -16, -10], '#f59e0b');
      // Diverse Wind-Eroded Yardang Rocks: Mushroom Rock, Tall Sandstone Spire, Stepped Mesa, Tilted Fin, Natural Arch
      addPart('Yardang_Mushroom_Stem_西侧风蚀蘑菇岩柱', 'cylinder', [0.95, 0.65, 4.2, 7], [-14.2, 2.1, 3.4], [0, 15, 4], '#92400e');
      addPart('Yardang_Mushroom_Cap_西侧风蚀蘑菇岩顶', 'sphere', [2.2, 8, 6], [-14.2, 4.4, 3.4], [0, 25, -5], '#b45309', [1.45, 0.48, 1.2]);
      addPart('Yardang_West_Mesa_西侧平顶雅丹方山', 'box', [7.8, 5.6, 4.2], [-18.5, 2.8, -12.5], [0, -14, -2], '#92400e');
      addPart('Yardang_West_Spire_西北风蚀高耸石针', 'cone', [1.8, 11.5, 4], [-30.5, 5.75, -10.2], [5, 32, -6], '#78350f', [0.75, 1.2, 0.85]);
      addPart('Yardang_East_Fin_东侧倾斜风蚀岩刃', 'box', [1.6, 7.4, 5.8], [15.2, 3.7, 2.8], [6, -28, 14], '#b45309');
      addPart('Yardang_East_Stepped1_东侧阶梯雅丹底座', 'box', [8.4, 3.8, 5.0], [18.8, 1.9, -12.0], [0, 18, 0], '#92400e');
      addPart('Yardang_East_Stepped2_东侧阶梯雅丹上层', 'box', [5.2, 3.4, 3.2], [19.2, 5.4, -12.2], [0, 18, 0], '#b45309');
      addPart('Yardang_East_Monolith_东北巨型风蚀方柱', 'box', [3.6, 12.2, 3.2], [30.2, 6.1, -11.0], [-4, -35, -5], '#78350f');
      addPart('Desert_Arch_PillarL_后方天生桥左石柱', 'box', [2.2, 6.2, 2.4], [8.5, 3.1, -14.5], [0, -12, 4], '#92400e');
      addPart('Desert_Arch_PillarR_后方天生桥右石柱', 'box', [2.2, 6.2, 2.4], [13.5, 3.1, -13.5], [0, -12, -4], '#92400e');
      addPart('Desert_Arch_Span_后方天生桥横梁', 'box', [7.6, 1.8, 2.6], [11.0, 6.5, -14.0], [0, -12, 2], '#b45309');
      addPart('Yardang_Rear_Cluster_后方残垣断壁', 'box', [5.8, 4.8, 2.0], [-7.2, 2.4, -14.5], [0, 16, 6], '#b45309');
    } else if (cleanKey === 'blockout_wilderness') {
      // Ground top surface at Y = 0.0 (dims[1]=0.14, pos.y=-0.07)
      addPart('Wild_Ground_荒原地面', 'box', [66.0, 0.14, 40.0], [0, -0.07, -10.0], [0, 0, 0], '#4d7c0f');
      // Original wilderness objects (kept 100% unchanged)
      addPart('Cliff_Plateau_远景断崖高地', 'box', [15.0, 5.2, 5.5], [0, 2.6, -7.2], [0, 5, 0], '#78716c');
      addPart('Slope_Left_左侧坡地', 'box', [6.5, 2.2, 8.0], [-6.8, 1.1, -1.5], [0, 12, -10], '#65a30d');
      addPart('Boulder_1_荒原巨石1', 'sphere', [1.45, 7, 6], [-3.2, 0.85, 1.2], [12, 30, 0], '#a8a29e');
      addPart('Boulder_2_荒原巨石2', 'sphere', [1.05, 7, 6], [3.5, 0.65, 0.6], [-8, 15, 0], '#d6d3d1');
      addPart('DeadTree_枯木桩', 'cylinder', [0.18, 0.28, 2.6, 8], [2.4, 1.3, 2.2], [8, 0, -12], '#78350f');

      // Distinct winding, curving river in the right-middle area of the Wilderness scene (x: +9..+22, z: -29..+9.5)
      const wildRiverWaypoints = [
        [18.5, -29.2], [13.2, -25.5], [9.8, -21.0], [12.6, -16.8],
        [19.2, -13.0], [22.4, -8.8], [17.5, -4.5], [11.2, -0.8],
        [9.6, 2.8], [14.2, 6.2], [19.8, 9.5]
      ];
      for (let i = 0; i < wildRiverWaypoints.length - 1; i++) {
        const [x0, z0] = wildRiverWaypoints[i];
        const [x1, z1] = wildRiverWaypoints[i + 1];
        const mx = parseFloat(((x0 + x1) * 0.5).toFixed(2));
        const mz = parseFloat(((z0 + z1) * 0.5).toFixed(2));
        const dx = x1 - x0;
        const dz = z1 - z0;
        const segLen = parseFloat((Math.hypot(dx, dz) + 0.8).toFixed(2));
        const yawDeg = parseFloat((Math.atan2(dx, dz) * 180 / Math.PI).toFixed(1));
        const segW = parseFloat((2.6 + 0.55 * Math.cos(i * 1.1)).toFixed(2));
        addPart(`Wild_River_Seg_${i + 1}_荒原右中蜿蜒河段`, 'box', [segW, 0.05, segLen], [mx, -0.023, mz], [0, yawDeg, 0], i % 2 === 0 ? '#0369a1' : '#0284c7');
      }

      // Expanded Wilderness: High-contrast Mesas, Spire Buttes, Tilted Hogback Crags, Varied Boulders & Branching Deadwood
      addPart('Mesa_West_WideBase_西侧宽阔阶梯方山底层', 'box', [16.5, 4.8, 9.5], [-21.5, 2.4, -6.8], [0, 14, 0], '#78716c');
      addPart('Mesa_West_UpperCap_西侧阶梯方山顶层', 'box', [10.2, 3.8, 6.2], [-22.2, 6.7, -7.2], [0, 14, 0], '#57534e');
      addPart('Butte_NW_Spire_西北险峻孤峰石柱', 'cylinder', [2.4, 3.6, 15.5, 5], [-24.5, 7.75, -21.5], [0, -18, 3], '#57534e', [1.1, 1.0, 0.82]);
      addPart('Hogback_West_西南倾斜断层岩脊', 'box', [11.5, 4.2, 4.8], [-17.2, 1.8, 4.6], [8, -22, -18], '#65a30d');
      addPart('Mesa_Rear_Colossus_远景巨型平顶断崖', 'box', [25.0, 11.5, 8.2], [-2.5, 5.75, -24.5], [0, -4, 0], '#78716c');
      addPart('Crag_Rear_Peak_远景断崖上方尖耸岩峰', 'cone', [6.5, 9.5, 4], [-7.5, 15.8, -25.0], [0, 28, -5], '#57534e', [1.3, 1.0, 0.75]);
      addPart('Cliff_East_Wall_东侧河谷陡峭岩壁', 'box', [7.2, 9.8, 16.5], [28.2, 4.9, -15.5], [0, 8, -4], '#a8a29e');
      addPart('Slope_East_Terrace_河东低缓台地', 'box', [8.5, 1.8, 10.5], [27.0, 0.9, 2.8], [0, 12, 8], '#4d7c0f');

      const variedWildRocks = [
        ['Wild_FlatSlab_1_扁平荒原盘石', 'sphere', [1.8, 7, 6], [-12.5, 0.45, 3.8], [0, 25, 0], '#a8a29e', [1.85, 0.36, 1.3]],
        ['Wild_JaggedSpike_2_犬牙怪石左', 'cone', [1.6, 4.8, 4], [-26.5, 2.4, 2.5], [14, 35, -12], '#78716c', [0.85, 1.2, 1.15]],
        ['Wild_GiantBoulder_3_巨型风化砾石', 'sphere', [2.2, 7, 6], [-14.2, 1.35, -14.0], [8, -20, 5], '#d6d3d1', [1.35, 0.82, 1.1]],
        ['Wild_SplitRock_4_裂谷立石', 'box', [2.4, 4.5, 1.8], [-8.5, 2.25, -16.5], [-6, 22, 14], '#a8a29e', [1, 1, 1]],
        ['Wild_RiverRock_5_河畔卵石', 'sphere', [1.3, 7, 6], [7.2, 0.42, -12.5], [0, 15, 0], '#78716c', [1.5, 0.48, 1.2]],
        ['Wild_Crag_6_河湾尖石', 'cone', [1.3, 3.6, 5], [8.2, 1.8, 4.8], [-10, 18, 8], '#d6d3d1', [1.1, 1.0, 0.8]],
        ['Wild_BankSlab_7_东岸层岩', 'box', [3.8, 1.2, 2.6], [22.8, 0.6, -1.8], [5, -24, -6], '#a8a29e', [1, 1, 1]],
        ['Wild_Monolith_8_东北巨石碑', 'box', [2.8, 6.4, 2.2], [24.2, 3.2, -24.5], [8, 30, -10], '#78716c', [1, 1, 1]]
      ];
      variedWildRocks.forEach(([rName, shape, dims, rpos, rrot, col, rsc]) => {
        addPart(rName, shape, dims, rpos, rrot, col, rsc);
      });
      const deadTrees = [
        [-11.2, -5.5, 3.8, 12, -10, true], [-18.5, 1.2, 2.2, -14, 16, false], [7.8, -4.2, 4.4, 8, 12, true],
        [23.5, -6.5, 3.2, -11, -14, true], [-4.5, -14.8, 2.5, 15, 9, false], [16.2, 3.2, 3.6, -10, 11, true]
      ];
      deadTrees.forEach(([tx, tz, th, rx, rz, hasBranch], idx) => {
        addPart(`DeadTree_Ext_${idx + 2}_荒原枯木主干`, 'cylinder', [0.15, 0.32, th, 7], [tx, th * 0.48, tz], [rx, idx * 40, rz], '#78350f');
        if (hasBranch) {
          addPart(`DeadTree_Ext_${idx + 2}_Branch_枯枝分叉`, 'cylinder', [0.08, 0.14, th * 0.55, 6], [tx + 0.45, th * 0.68, tz], [rx + 28, idx * 40, rz - 38], '#78350f');
        }
      });
    } else if (cleanKey === 'blockout_cyber_city') {
      // Cyberpunk City with Ground top surface at Y = 0.0 (dims[1]=0.14, pos.y=-0.07)
      addPart('Cyber_Ground_城市基底', 'box', [72.0, 0.14, 44.0], [0, -0.07, -11.0], [0, 0, 0], '#1e293b');
      // 1. Main North-South Avenue, East-West Cross Street, Median & Sidewalk Plazas aligned to Y = 0.0
      addPart('Street_Main_中央主干道', 'box', [9.0, 0.06, 44.0], [0, -0.028, -11.0], [0, 0, 0], '#334155');
      addPart('Street_Cross_横向十字大道', 'box', [72.0, 0.06, 8.0], [0, -0.026, -5.5], [0, 0, 0], '#334155');
      addPart('Road_Median_Front_前段中央隔离带', 'box', [0.45, 0.16, 12.0], [0, 0.08, 4.5], [0, 0, 0], '#0ea5e9');
      addPart('Road_Median_Rear_后段中央隔离带', 'box', [0.45, 0.16, 19.0], [0, 0.08, -21.5], [0, 0, 0], '#0ea5e9');
      addPart('Sidewalk_SW_西南街区步廊台', 'box', [28.0, 0.14, 14.0], [-19.5, -0.06, 3.2], [0, 0, 0], '#475569');
      addPart('Sidewalk_SE_东南街区步廊台', 'box', [28.0, 0.14, 14.0], [19.5, -0.06, 3.2], [0, 0, 0], '#475569');
      addPart('Sidewalk_NW_西北街区步廊台', 'box', [28.0, 0.14, 21.0], [-19.5, -0.06, -21.2], [0, 0, 0], '#475569');
      addPart('Sidewalk_NE_东北街区步廊台', 'box', [28.0, 0.14, 21.0], [19.5, -0.06, -21.2], [0, 0, 0], '#475569');

      // 2. Multi-Level Elevated Overpass / Interchange (双层跨街立交高架桥 + 左右上下匝道 + 桥墩群)
      addPart('Overpass_Deck_Lower_一层主高架桥面', 'box', [68.0, 0.55, 5.4], [0, 5.4, -5.5], [0, 0, 0], '#64748b');
      addPart('Overpass_Rail_Front_高架前侧霓虹护栏', 'box', [68.0, 0.65, 0.25], [0, 5.95, -2.9], [0, 0, 0], '#00e5ff');
      addPart('Overpass_Rail_Back_高架后侧霓虹护栏', 'box', [68.0, 0.65, 0.25], [0, 5.95, -8.1], [0, 0, 0], '#f43f5e');
      addPart('Overpass_Deck_Upper_二层斜跨立交高架', 'box', [56.0, 0.55, 4.6], [0, 9.6, -11.5], [0, 22, 0], '#94a3b8');
      addPart('Overpass_Upper_Rail_二层立交光带护栏', 'box', [56.0, 0.62, 0.25], [0, 10.15, -9.3], [0, 22, 0], '#d946ef');
      addPart('Overpass_Ramp_West_西侧下桥引道匝道', 'box', [15.5, 0.45, 3.8], [-14.5, 2.75, -0.8], [0, 0, -19.5], '#0284c7');
      addPart('Overpass_Ramp_East_东侧上桥引道匝道', 'box', [15.5, 0.45, 3.8], [14.5, 2.75, -10.2], [0, 0, 19.5], '#0284c7');
      for (const px of [-24.0, -11.5, -5.2, 5.2, 11.5, 24.0]) {
        addPart(`Overpass_Pier_L1_${px > 0 ? 'E' : 'W'}${Math.abs(px)}_一层立交桥墩`, 'cylinder', [0.58, 0.68, 5.2, 12], [px, 2.65, -5.5], [0, 0, 0], '#475569');
      }
      for (const [ux, uz] of [[-16.5, -18.0], [-5.2, -13.5], [5.2, -9.5], [16.5, -5.0]]) {
        addPart(`Overpass_Pier_L2_${ux > 0 ? 'E' : 'W'}${Math.abs(ux)}_二层立交高桥墩`, 'cylinder', [0.55, 0.65, 9.4, 12], [ux, 4.75, uz], [0, 0, 0], '#64748b');
      }
      // Overhead Pedestrian Skybridge connecting mid-ground towers across the main street
      addPart('Skybridge_空中连廊天桥', 'box', [12.8, 2.2, 2.8], [0, 13.2, -16.5], [0, 0, 0], '#ec4899');

      // 3. Mid-Ground Street-Front Cyber Buildings & Holographic Billboards
      addPart('Bldg_Front_West_左前赛博商业楼', 'box', [6.8, 11.5, 6.2], [-8.8, 5.8, 3.5], [0, 0, 0], '#3b82f6');
      addPart('Bldg_Front_West_Sign_左前全息招牌', 'box', [0.35, 5.2, 3.8], [-5.2, 7.5, 3.5], [0, 0, 0], '#00e5ff');
      addPart('Bldg_Front_East_右前阶梯霓虹大厦', 'box', [7.2, 14.2, 6.5], [9.2, 7.1, 3.2], [0, 0, 0], '#8b5cf6');
      addPart('Bldg_Front_East_Crown_右前大厦斜顶', 'cone', [4.5, 4.2, 4], [9.2, 16.3, 3.2], [0, 45, 0], '#d946ef');
      addPart('Bldg_Mid_West_左中连廊大楼', 'box', [7.4, 18.5, 7.8], [-9.2, 9.25, -15.8], [0, 0, 0], '#06b6d4');
      addPart('Bldg_Mid_East_右中连廊大楼', 'box', [7.4, 20.0, 7.8], [9.2, 10.0, -15.8], [0, 0, 0], '#6366f1');
      addPart('Holo_Portal_Arch_主街霓虹龙门架', 'box', [10.4, 1.4, 0.8], [0, 7.8, 2.2], [0, 0, 0], '#f59e0b');

      // 4. Distant & Flanking Megastructures with Wide Random Variation in Size & Shape (Pyramids, Cylinders, Hex Towers, Needles, Slabs)
      addPart('Mega_Arcology_Pyramid_远景巨型金字塔总部', 'cone', [13.5, 29.0, 4], [-1.5, 14.5, -26.8], [0, 45, 0], '#4f46e5', [1.35, 1.0, 0.85]);
      addPart('Mega_Spire_Tower_远景摩天尖塔主体', 'cylinder', [3.6, 4.4, 34.0, 8], [11.5, 17.0, -27.2], [0, 22, 0], '#ec4899');
      addPart('Mega_Spire_Antenna_远景摩天尖塔天线', 'cylinder', [0.18, 0.35, 8.5, 8], [11.5, 38.2, -27.2], [0, 0, 0], '#00e5ff');
      addPart('Tower_NW_Cylinder_西北圆柱反应堆大厦', 'cylinder', [4.8, 4.8, 24.5, 18], [-21.5, 12.25, -24.5], [0, 0, 0], '#14b8a6');
      addPart('Tower_NW_Ring_西北大厦发光环', 'cylinder', [5.6, 5.6, 1.8, 18], [-21.5, 18.5, -24.5], [0, 0, 0], '#fde047');
      addPart('Tower_West_Slab_西侧宽体扁平数据大厦', 'box', [4.8, 27.5, 13.5], [-26.5, 13.75, -14.2], [0, 12, 0], '#2563eb');
      addPart('Tower_SW_Hex_西南六角棱柱高楼', 'cylinder', [4.2, 4.2, 19.5, 6], [-21.0, 9.75, 4.5], [0, 30, 0], '#f97316');
      addPart('Tower_SW_LowAnnex_西南低矮街角附楼', 'box', [8.5, 6.2, 5.8], [-28.5, 3.1, 6.2], [0, 0, 0], '#10b981');
      addPart('Tower_NE_Twin1_东北双子高塔左', 'box', [5.4, 31.0, 5.4], [21.5, 15.5, -25.5], [0, -8, 0], '#9333ea');
      addPart('Tower_NE_Twin2_东北双子高塔右', 'box', [4.8, 26.5, 5.4], [28.8, 13.25, -24.2], [0, -8, 0], '#a855f7');
      addPart('Tower_East_Stepped1_东侧阶梯巨构底层', 'box', [11.5, 12.0, 9.5], [25.5, 6.0, -13.5], [0, 0, 0], '#0891b2');
      addPart('Tower_East_Stepped2_东侧阶梯巨构上层', 'box', [7.2, 11.5, 6.2], [25.5, 17.75, -13.5], [0, 0, 0], '#06b6d4');
      addPart('Tower_SE_Prism_东南三棱锥锋芒大厦', 'cone', [5.8, 22.5, 3], [22.5, 11.25, 4.8], [0, 18, 0], '#f43f5e', [1.2, 1.0, 0.9]);
      addPart('Tower_SE_Factory_东南低矮工业舱体', 'cylinder', [4.5, 4.5, 9.2, 14], [29.5, 3.2, 5.5], [0, 0, 90], '#eab308');
    } else if (cleanKey === 'blockout_wasteland') {
      // Post-Apocalyptic Wasteland with Ground top surface at Y = 0.0 (dims[1]=0.14, pos.y=-0.07)
      addPart('Wasteland_Ground_废土荒原基底', 'box', [68.0, 0.14, 42.0], [0, -0.07, -10.5], [0, 0, 0], '#78350f');
      // 1. Cracked Desert Highway & Collapsed Elevated Overpass Bridge aligned to Y = 0.0
      addPart('Ruined_Highway_Front_前段破损公路', 'box', [7.2, 0.08, 16.0], [-0.8, -0.038, 2.0], [0, -6, 0], '#44403c');
      addPart('Ruined_Highway_Rear_后段断裂公路', 'box', [7.0, 0.08, 22.0], [1.2, -0.038, -19.0], [0, 8, 0], '#44403c');
      addPart('Collapsed_Bridge_West_西段坍塌倾斜断桥面', 'box', [14.5, 0.65, 5.0], [-9.2, 2.35, -4.2], [6, 12, -18], '#78716c');
      addPart('Collapsed_Bridge_East_东段悬空断裂高架桥', 'box', [13.5, 0.65, 5.0], [10.8, 4.6, -3.8], [-3, -8, 4], '#a8a29e');
      addPart('Collapsed_Bridge_FarWest_西远端残存引桥', 'box', [11.0, 0.6, 4.8], [-24.5, 4.2, -6.5], [2, 15, -3], '#57534e');
      addPart('Broken_Pier_1_左断桥墩', 'cylinder', [0.65, 0.78, 4.4, 10], [-15.2, 2.2, -5.0], [8, 0, -10], '#57534e');
      addPart('Broken_Pier_2_中坍塌矮墩', 'cylinder', [0.68, 0.82, 2.1, 10], [-2.2, 1.05, -3.5], [-12, 0, 15], '#78716c');
      addPart('Broken_Pier_3_右悬空支撑桥墩', 'cylinder', [0.65, 0.78, 4.6, 10], [6.2, 2.3, -3.6], [4, 0, -5], '#78716c');
      addPart('Broken_Pier_4_右远端桥墩', 'cylinder', [0.65, 0.78, 4.5, 10], [15.5, 2.25, -4.0], [-5, 0, 7], '#57534e');

      // 2. Foreground / Midground Survivor Shelters, Shipping Containers, Wrecked Vehicles & Impact Craters (aligned to Y = 0.0)
      addPart('Container_Shelter_1_废土集装箱掩体左', 'box', [2.5, 2.6, 6.2], [-5.8, 1.30, 3.2], [0, 24, 0], '#dc2626');
      addPart('Container_Shelter_2_叠放集装箱上层', 'box', [2.5, 2.6, 6.2], [-5.6, 3.90, 3.0], [0, 12, -4], '#d97706');
      addPart('Wrecked_Bus_废弃装甲大巴残骸', 'box', [2.6, 2.8, 8.2], [5.8, 1.30, 2.8], [6, -32, 12], '#ca8a04');
      addPart('Crater_Rim_Main_中央弹坑环形隆起', 'cylinder', [3.8, 4.8, 0.36, 14], [0.5, 0.12, -9.2], [0, 0, 0], '#451a03');
      addPart('Rubble_Pile_1_断桥碎石废墟堆', 'cone', [3.2, 2.2, 5], [-3.2, 1.1, -4.2], [0, 35, 0], '#57534e', [1.45, 0.7, 1.2]);

      // 3. Distant & Flanking Wasteland Ruins, Leaning Skyscrapers, Cooling Towers, Silos & Crags (High Size & Shape Diversity)
      addPart('Ruined_Skyscraper_West_西侧倾斜摩天楼残骸', 'box', [6.8, 19.5, 5.8], [-15.5, 9.2, -15.8], [11, 18, -14], '#64748b');
      addPart('Ruined_Skyscraper_Top_西侧残楼塌陷斜顶', 'cone', [4.8, 5.5, 4], [-13.8, 18.2, -14.2], [18, 42, -22], '#475569');
      addPart('Cooling_Tower_Base_东北废弃核冷却塔下段', 'cylinder', [5.2, 6.8, 11.5, 16], [19.5, 5.75, -18.5], [0, 0, 3], '#9a3412');
      addPart('Cooling_Tower_Upper_东北废弃核冷却塔上段', 'cylinder', [5.8, 5.2, 6.5, 16], [19.2, 14.5, -18.5], [4, 0, 5], '#b45309');
      addPart('Rusted_SphereSilo_东侧巨型球形储气罐', 'sphere', [4.4, 14, 12], [24.5, 4.4, -7.2], [0, 0, 0], '#ea580c');
      addPart('Fallen_Tank_Silo_东南倒塌圆柱燃料罐', 'cylinder', [2.2, 2.2, 9.5, 14], [18.5, 2.0, 4.2], [8, 28, 86], '#b45309');
      addPart('Ruined_Factory_Hull_西北巨型工业厂房残壳', 'box', [13.5, 9.2, 8.4], [-24.5, 4.6, -22.5], [0, -14, 4], '#78350f');
      addPart('Factory_Chimney_1_厂房倾斜高烟囱1', 'cylinder', [0.85, 1.35, 22.0, 10], [-27.5, 11.0, -24.5], [6, 0, -8], '#991b1b');
      addPart('Factory_Chimney_2_厂房断裂半截烟囱2', 'cylinder', [0.9, 1.35, 12.5, 10], [-21.5, 6.25, -25.2], [-4, 0, 5], '#7f1d1d');
      addPart('Ruined_Monolith_Rear_远景中央倾颓巨厦主楼', 'box', [9.5, 26.5, 6.8], [-2.5, 12.8, -26.5], [-8, 12, 9], '#475569');
      addPart('Ruined_Monolith_Wing_远景中央巨厦断翼', 'box', [6.2, 14.5, 5.5], [5.8, 7.0, -25.2], [6, -15, -12], '#64748b');
      addPart('Leaning_Pylon_1_西侧倾倒高压铁塔', 'cone', [1.8, 16.5, 4], [-22.5, 7.8, 3.8], [14, 25, -18], '#a16207', [0.65, 1.15, 0.65]);
      addPart('Leaning_Pylon_2_后方远景高压铁塔', 'cone', [1.8, 18.0, 4], [10.5, 8.8, -16.2], [-10, -20, 14], '#a16207', [0.65, 1.15, 0.65]);
      addPart('Wasteland_Mesa_FarEast_东北远景荒漠断崖', 'box', [14.0, 15.5, 7.5], [27.5, 7.75, -26.5], [0, -18, -5], '#92400e');
      addPart('Wasteland_Spire_FarWest_西南风化奇石尖峰', 'cone', [4.5, 14.0, 5], [-29.0, 7.0, -3.5], [8, 30, -10], '#78350f', [0.8, 1.2, 1.1]);
      addPart('Wasteland_DeadTree_1_废土枯树左', 'cylinder', [0.18, 0.34, 3.8, 7], [-11.8, 1.9, 5.2], [14, 20, -16], '#451a03');
      addPart('Wasteland_DeadTree_2_废土枯树右', 'cylinder', [0.16, 0.3, 3.4, 7], [13.5, 1.7, 5.8], [-12, -30, 14], '#451a03');
    } else if (cleanKey === 'blockout_human_180') {
      // Exact 1.80m tall standard human dummy with feet at Y=0 and forward nose visor (+Z)
      addPart('Legs_双腿(0~0.88m)', 'box', [0.38, 0.88, 0.22], [0, 0.44, 0], [0, 0, 0], '#0284c7');
      addPart('Torso_躯干(0.88~1.48m)', 'box', [0.46, 0.60, 0.26], [0, 1.18, 0], [0, 0, 0], '#38bdf8');
      addPart('Arm_L_左臂', 'box', [0.14, 0.58, 0.16], [-0.32, 1.16, 0], [0, 0, 0], '#0ea5e9');
      addPart('Arm_R_右臂', 'box', [0.14, 0.58, 0.16], [0.32, 1.16, 0], [0, 0, 0], '#0ea5e9');
      addPart('Head_头部(1.52~1.80m)', 'sphere', [0.14, 16, 14], [0, 1.66, 0], [0, 0, 0], '#f59e0b');
      addPart('Visor_正脸朝向标', 'box', [0.18, 0.06, 0.12], [0, 1.67, 0.12], [0, 0, 0], '#ef4444');
    } else if (cleanKey === 'blockout_mecha_400') {
      // Exact 4.00m tall Mecha giant with feet at Y=0 and chest core (+Z)
      addPart('Mecha_Feet_机甲足部', 'box', [1.35, 0.36, 0.85], [0, 0.18, 0.08], [0, 0, 0], '#475569');
      addPart('Mecha_Legs_机甲双腿', 'box', [1.15, 1.64, 0.58], [0, 1.18, 0], [0, 0, 0], '#6366f1');
      addPart('Mecha_Torso_机甲胸甲', 'box', [1.45, 1.35, 0.82], [0, 2.68, 0], [0, 0, 0], '#ec4899');
      addPart('Mecha_Core_胸口核心(+Z)', 'cylinder', [0.26, 0.26, 0.16, 16], [0, 2.75, 0.42], [90, 0, 0], '#00e5ff');
      addPart('Mecha_Shoulder_L_左肩甲', 'box', [0.58, 0.62, 0.88], [-1.02, 3.12, 0], [0, 0, 12], '#a855f7');
      addPart('Mecha_Shoulder_R_右肩甲', 'box', [0.58, 0.62, 0.88], [1.02, 3.12, 0], [0, 0, -12], '#a855f7');
      addPart('Mecha_Arm_L_左机械臂', 'box', [0.38, 1.35, 0.42], [-1.05, 2.22, 0.1], [0, 0, 0], '#8b5cf6');
      addPart('Mecha_Arm_R_右机械臂', 'box', [0.38, 1.35, 0.42], [1.05, 2.22, 0.1], [0, 0, 0], '#8b5cf6');
      addPart('Mecha_Head_机甲头部(4.0m)', 'box', [0.52, 0.56, 0.52], [0, 3.72, 0], [0, 0, 0], '#facc15');
    } else if (cleanKey === 'blockout_car') {
      // Standard 4.6m × 1.85m × 1.45m Sedan Car with wheels touching Y=0
      addPart('Car_Chassis_车身底盘', 'box', [1.85, 0.62, 4.6], [0, 0.56, 0], [0, 0, 0], '#ef4444');
      addPart('Car_Cabin_乘员舱', 'box', [1.58, 0.56, 2.3], [0, 1.15, -0.2], [0, 0, 0], '#38bdf8');
      addPart('Car_Wheel_FL_左前轮', 'cylinder', [0.34, 0.34, 0.24, 16], [-0.88, 0.34, 1.42], [0, 0, 90], '#334155');
      addPart('Car_Wheel_FR_右前轮', 'cylinder', [0.34, 0.34, 0.24, 16], [0.88, 0.34, 1.42], [0, 0, 90], '#334155');
      addPart('Car_Wheel_RL_左后轮', 'cylinder', [0.34, 0.34, 0.24, 16], [-0.88, 0.34, -1.42], [0, 0, 90], '#334155');
      addPart('Car_Wheel_RR_右后轮', 'cylinder', [0.34, 0.34, 0.24, 16], [0.88, 0.34, -1.42], [0, 0, 90], '#334155');
    }

    rootGroup.updateMatrixWorld(true);
    if (isPreviewOnly) {
      return rootGroup;
    }
    this.scene.add(rootGroup);

    const rootRec = {
      data: {
        id,
        name: desiredTitle,
        type: 'group',
        isProceduralBlockout: true,
        blockoutType: cleanKey,
        blockoutParts: blockoutPartsMeta,
        pos,
        rot,
        scale,
        childrenIds,
        isExpanded: false,
        overrideHierarchyColor: !!data.overrideHierarchyColor,
        hasCustomColor: !!data.hasCustomColor,
        color: data.color || '#38bdf8',
        deletedChildNames: Array.isArray(data.deletedChildNames) ? [...data.deletedChildNames] : [],
        childTransforms: data.childTransforms ? JSON.parse(JSON.stringify(data.childTransforms)) : {},
        childColors: data.childColors ? JSON.parse(JSON.stringify(data.childColors)) : {},
        keyframes: data.keyframes ? JSON.parse(JSON.stringify(data.keyframes)) : {}
      },
      mesh: rootGroup,
      childrenIds,
      isExpanded: false,
      isProceduralBlockout: true,
      rawFileState: {
        pos: [0, 0, 0],
        rot: [0, 0, 0],
        scale: [1, 1, 1]
      }
    };

    this.sceneObjects.set(id, rootRec);
    this.applyViewportWireframeState();
    this.render();
    return rootRec;
  }

  // --- PARAMETERS EDITING (Cube dimensions, light intensity, etc.) ---

  updateCubeDimensions(id, width, height, depth) {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'cube') return;

    record.data.size = [width, height, depth];
    record.mesh.geometry.dispose();
    record.mesh.geometry = new this.THREE.BoxGeometry(width, height, depth);
    this.render();
  }

  updateSphereDimensions(id, radius, segments = 32) {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'sphere') return;

    record.data.radius = radius;
    record.data.segments = segments;
    record.mesh.geometry.dispose();
    record.mesh.geometry = new this.THREE.SphereGeometry(radius, segments, segments);
    this.render();
  }

  updateCylinderDimensions(id, radius, height) {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'cylinder') return;

    record.data.radius = radius;
    record.data.height = height;
    record.mesh.geometry.dispose();
    record.mesh.geometry = new this.THREE.CylinderGeometry(radius, radius, height, 32);
    this.render();
  }

  updateTriangleDimensions(id, radius, height, segments = 3) {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'triangle') return;

    record.data.radius = radius;
    record.data.height = height;
    record.data.segments = segments;
    record.mesh.geometry.dispose();
    record.mesh.geometry = new this.THREE.ConeGeometry(radius, height, segments);
    this.render();
  }

  /** Grid (plane): width X / length Z and subdivisions, rebuilt in place. */
  updatePlaneDimensions(id, size, divisions) {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'plane' || !record.mesh) return;
    const n = normalizePlaneParams({ size: size ?? record.data.size, divisions: divisions ?? record.data.divisions });
    record.data.size = n.size;
    record.data.divisions = n.divisions;
    const geo = this._planeGeometry(n.size, n.divisions);
    record.mesh.geometry?.dispose();
    record.mesh.geometry = geo;
    const wire = record.mesh.children?.find(ch => ch && ch.isLineSegments);
    if (wire) { wire.geometry?.dispose(); wire.geometry = new this.THREE.WireframeGeometry(geo); }
    this.render();
  }

  updateLightParams(id, params = {}) {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'light') return;

    const light = record.mesh;
    if (!light) return;

    if (params.enabled !== undefined) {
      light.visible = !!params.enabled;
      record.data.enabled = !!params.enabled;
    }
    if (params.intensity !== undefined) {
      light.intensity = params.intensity;
      record.data.intensity = params.intensity;
    }
    if (params.color !== undefined) {
      if (light.color) light.color.set(params.color);
      record.data.color = params.color;
    }
    if (params.angle !== undefined && light.angle !== undefined) {
      light.angle = params.angle;
      record.data.angle = params.angle;
    }
    if (params.penumbra !== undefined && light.penumbra !== undefined) {
      light.penumbra = params.penumbra;
      record.data.penumbra = params.penumbra;
    }
    if (params.distance !== undefined && light.distance !== undefined) {
      light.distance = params.distance;
      record.data.distance = params.distance;
    }
    if (params.decay !== undefined && light.decay !== undefined) {
      light.decay = params.decay;
      record.data.decay = params.decay;
    }
    if (params.groundColor !== undefined && light.groundColor) {
      light.groundColor.set(params.groundColor);
      record.data.groundColor = params.groundColor;
    }
    if (params.castShadow !== undefined && !light.isAmbientLight && !light.isHemisphereLight) {
      light.castShadow = !!params.castShadow;
      record.data.castShadow = !!params.castShadow;
    }
    if (record.helper && record.helper.update) {
      record.helper.update();
    }
    this.app?.recordLocalOverride?.(id, params);
    this.render();
  }

  updateCameraParams(id, params = {}) {
    const record = this.sceneObjects.get(id);
    if (!record || (record.data.type !== 'camera' && record.data.type !== 'camera_ref')) return;

    const cam = record.mesh;
    if (params.focalLengthMm !== undefined) {
      const mm = Math.max(8, Math.min(300, parseFloat(params.focalLengthMm) || 35));
      record.data.focalLengthMm = mm;
      const computedFov = this.focalLengthToFov(mm);
      cam.fov = computedFov;
      record.data.fov = computedFov;
      record.data.userFov = computedFov;
    }
    if (params.fov !== undefined) {
      const f = Math.max(10, Math.min(120, parseFloat(params.fov) || 50));
      cam.fov = f;
      record.data.fov = f;
      record.data.userFov = f;
      if (params.focalLengthMm === undefined) {
        record.data.focalLengthMm = this.fovToFocalLength(f);
      }
    }
    if (params.near !== undefined) {
      cam.near = params.near;
      record.data.near = params.near;
    }
    if (params.far !== undefined) {
      const parsedFar = parseFloat(params.far);
      const clampedFar = isNaN(parsedFar) ? 100 : Math.max(0, Math.min(10000, parsedFar));
      cam.far = Math.max((cam.near || 0.5) + 0.01, clampedFar);
      record.data.far = clampedFar;
      record.data.userFar = clampedFar;
      record.data.depth = clampedFar;
      if (record.helper) {
        record.helper.visible = (clampedFar > 0) && (this.activeCameraMode !== 'director' || id !== this.activeCameraId) && this.helpersVisible;
      }
    }
    if (params.focusDistance !== undefined) {
      record.data.focusDistance = Math.max(0.3, Math.min(10000, parseFloat(params.focusDistance) || 3.8));
    }
    if (params.autoFocusTarget !== undefined) {
      record.data.autoFocusTarget = !!params.autoFocusTarget;
    }
    if (params.targetObjectId !== undefined) {
      record.data.targetObjectId = params.targetObjectId || '';
    }
    if (params.targetObjectName !== undefined) {
      record.data.targetObjectName = params.targetObjectName || 'target';
    }
    if (params.targetObjectPos !== undefined) {
      record.data.targetObjectPos = Array.isArray(params.targetObjectPos) ? [...params.targetObjectPos] : null;
    }
    if (params.aimMode !== undefined) {
      record.data.aimMode = params.aimMode;
    }
    if (params.targetAnchor !== undefined) {
      record.data.targetAnchor = params.targetAnchor;
    }
    if (params.aimDamping !== undefined) {
      record.data.aimDamping = Math.max(0, Math.min(0.95, parseFloat(params.aimDamping) || 0));
    }
    if (params.framingOffsetX !== undefined) {
      record.data.framingOffsetX = parseFloat(params.framingOffsetX) || 0;
    }
    if (params.framingOffsetY !== undefined) {
      record.data.framingOffsetY = parseFloat(params.framingOffsetY) || 0;
    }
    if (params.dutchAngle !== undefined) {
      record.data.dutchAngle = parseFloat(params.dutchAngle) || 0;
    }
    if (params.hudGuideMode !== undefined) {
      record.data.hudGuideMode = params.hudGuideMode;
    }
    if (params.shotBlockPreset !== undefined) {
      record.data.shotBlockPreset = params.shotBlockPreset;
    }
    if (params.shotBlockOffset !== undefined) {
      record.data.shotBlockOffset = params.shotBlockOffset ? JSON.parse(JSON.stringify(params.shotBlockOffset)) : null;
    }
    if (params.color !== undefined) {
      record.data.color = params.color;
      if (record.helper && record.helper.material) {
        record.helper.material.color = new this.THREE.Color(params.color);
        record.helper.material.vertexColors = false;
        record.helper.material.needsUpdate = true;
      }
    }
    cam.updateProjectionMatrix();
    this.updateCameraFocusPlane(record);
    this.updateCameraBackgroundPlanes();
    if (record.helper) {
      record.helper.update();
    }
    const camPatch = { ...params };
    if (params.focalLengthMm !== undefined || params.fov !== undefined) {
      camPatch.fov = record.data.fov;
      camPatch.userFov = record.data.userFov;
      camPatch.focalLengthMm = record.data.focalLengthMm;
    }
    if (params.far !== undefined) {
      camPatch.far = record.data.far;
      camPatch.userFar = record.data.userFar;
      camPatch.depth = record.data.depth;
    }
    this.app?.recordLocalOverride?.(id, camPatch);
    this.render();
  }

  updateGridParams(id, size, divisions, color = '#334155') {
    const record = this.sceneObjects.get(id);
    if (!record || record.data.type !== 'grid') return;

    this.scene.remove(record.mesh);
    record.data.size = size;
    record.data.divisions = divisions;
    record.data.color = color;

    const newGrid = this.createGrid(size, divisions, color);
    newGrid.visible = this.helpersVisible && !this.sceneHasOwnGround();  // updateStageFloorHelpers
    newGrid.userData = { id, type: 'grid' };
    record.mesh = newGrid;
    this.grid = newGrid;
    this.render();
  }

  // --- TRANSFORMS & MATERIAL UPDATES ---

  updateObjectTransform(id, evaluatedState) {
    const record = this.sceneObjects.get(id);
    if (!record || !evaluatedState) return;
    // 0.8.7: a scene module's parts are placed by the module's code + its overrides (scene_modules.js), never here
    if (record.isModulePart) return;
    if (record.data?.type === "camera_bg") {
      const kfs = record.data.keyframes || {};
      const hasKfs = Object.values(kfs).some(arr => Array.isArray(arr) && arr.length > 0);
      if (!hasKfs) return;
    }

    const mesh = record.mesh;

    if (evaluatedState.position) {
      mesh.position.set(evaluatedState.position[0], evaluatedState.position[1], evaluatedState.position[2]);
    }
    if (evaluatedState.rotation) {
      const rotOrder = record.data.rotationOrder || mesh.rotation.order || 'YXZ';
      mesh.rotation.set(
        evaluatedState.rotation[0] * Math.PI / 180,
        evaluatedState.rotation[1] * Math.PI / 180,
        evaluatedState.rotation[2] * Math.PI / 180,
        rotOrder
      );
    }
    if (evaluatedState.scale) {
      mesh.scale.set(evaluatedState.scale[0], evaluatedState.scale[1], evaluatedState.scale[2]);
    }
    if (evaluatedState.fov !== undefined && (record.data.type === 'camera' || mesh.isPerspectiveCamera)) {
      mesh.fov = evaluatedState.fov;
      mesh.updateProjectionMatrix();
    }
    if (evaluatedState.color && record.data.type !== 'light' && record.data.type !== 'grid') {
      this.setObjectColor(id, evaluatedState.color, false);
    }
    // 0.8.4: light keyframes (intensity / colour / aim point) drive the light itself; the record keeps its base values
    if (record.data.type === 'light' && mesh) {
      if (evaluatedState.intensity !== undefined && mesh.intensity !== undefined) mesh.intensity = evaluatedState.intensity;
      if (evaluatedState.color && mesh.color) mesh.color.set(evaluatedState.color);
      if (evaluatedState.targetPos && mesh.target) {
        mesh.target.position.set(evaluatedState.targetPos[0], evaluatedState.targetPos[1], evaluatedState.targetPos[2]);
        mesh.target.updateMatrixWorld(true);
      }
    }

    mesh.updateMatrixWorld(true);

    if (record.helper) {
      record.helper.update();
    }
  }

  setObjectColor(id, hexColor, updateData = true) {
    const record = this.sceneObjects.get(id);
    if (!record) return;

    if (updateData) {
      record.data.color = hexColor;
      record.data.hasCustomColor = true;
    }

    if (record.data.type === 'camera' || record.data.type === 'camera_ref') {
      if (record.helper && record.helper.material) {
        record.helper.material.color = new this.THREE.Color(hexColor);
        record.helper.material.vertexColors = false;
        record.helper.material.needsUpdate = true;
      }
      this.render();
      return;
    }

    if (record.data.type === 'light') {
      this.updateLightParams(id, { color: hexColor });
      return;
    }

    if (record.data.type === 'camera_trajectory_curve') {
      if (record.data.bezierTrajectory && typeof record.data.bezierTrajectory === 'object') {
        record.data.bezierTrajectory.color = hexColor;
        record.data.bezierTrajectory.hasCustomColor = true;
      }
      const cObj = new this.THREE.Color(hexColor);
      const isSelected = (this.selectedObjectId === id);
      if (record.tubeMesh?.material) {
        if (isSelected) record.tubeMesh.material.color.setHex(0xffea00);
        else record.tubeMesh.material.color.copy(cObj);
        record.tubeMesh.material.needsUpdate = true;
      }
      if (record.centerLine?.material) {
        if (isSelected) record.centerLine.material.color.setHex(0xffea00);
        else record.centerLine.material.color.copy(cObj);
        record.centerLine.material.needsUpdate = true;
      }
      this.render();
      return;
    }

    const color = new this.THREE.Color(hexColor);
    const applyMatColor = (m) => {
      if (!m) return m;
      if (!m._isUniqueColorMat) {
        try {
          m = m.clone();
          m._isUniqueColorMat = true;
        } catch (e) {}
      }
      if (m.color) m.color.copy(color);
      else m.color = color.clone();
      m.vertexColors = false;
      if (m.emissive && m.emissiveIntensity > 0 && m.color.r === 0 && m.color.g === 0 && m.color.b === 0) {
        m.emissive.setHex(0x000000);
      }
      m.needsUpdate = true;
      return m;
    };

    const shouldOverrideChildren = !!record.data?.overrideHierarchyColor;

    const applyColor = (obj) => {
      if (!obj) return;
      if (obj.isCamera || obj.isLight || obj.isCameraHelper || obj.isLightHelper || obj.isGridHelper) return;
      if (obj.userData?.isFocusPlane || obj.userData?.isHelper || obj.name === 'CameraFocusPlane') return;
      if (!shouldOverrideChildren && obj !== record.mesh && obj.userData?.id && obj.userData.id !== id) {
        return;
      }
      if (obj.isMesh && obj.material) {
        if (!obj._origShadedMaterial) {
          const srcMat = obj._savedOriginalMaterial || obj.material;
          obj._origShadedMaterial = Array.isArray(srcMat) ? srcMat.map(m => m?.clone ? m.clone() : m) : (srcMat?.clone ? srcMat.clone() : srcMat);
        }
        if (obj.geometry?.attributes?.color && updateData) {
          obj.geometry.deleteAttribute('color');
        }
        if (Array.isArray(obj.material)) {
          obj.material = obj.material.map(applyMatColor);
        } else {
          obj.material = applyMatColor(obj.material);
        }
        if (obj._savedOriginalMaterial) {
          obj._savedOriginalMaterial = obj.material;
        }
      }
      if (obj.children && obj.children.length > 0) {
        obj.children.forEach(applyColor);
      }
    };
    applyColor(record.mesh);
    this.applyViewportWireframeState();
    this.render();
  }

  refreshObjectHierarchyColors(id) {
    const record = this.sceneObjects.get(id);
    if (!record || !record.mesh) return;
    if (record.data.overrideHierarchyColor && record.data.color) {
      this.setObjectColor(id, record.data.color, true);
      return;
    }
    // Restore original shaded materials on descendants that don't have their own custom color
    const restoreNode = (obj) => {
      if (!obj) return;
      if (obj.isCamera || obj.isLight || obj.userData?.isFocusPlane || obj.name === 'CameraFocusPlane') return;
      const nodeId = obj.userData?.id;
      const nodeRec = (nodeId && this.sceneObjects.has(nodeId)) ? this.sceneObjects.get(nodeId) : null;
      if (nodeRec && nodeId !== id && nodeRec.data?.hasCustomColor && nodeRec.data?.color) {
        this.setObjectColor(nodeId, nodeRec.data.color, false);
        return;
      }
      if (obj.isMesh && obj._origShadedMaterial) {
        const restored = Array.isArray(obj._origShadedMaterial)
          ? obj._origShadedMaterial.map(m => m?.clone ? m.clone() : m)
          : (obj._origShadedMaterial?.clone ? obj._origShadedMaterial.clone() : obj._origShadedMaterial);
        obj.material = restored;
        obj._savedOriginalMaterial = restored;
      }
      if (obj.children && obj.children.length > 0) {
        obj.children.forEach(restoreNode);
      }
    };
    restoreNode(record.mesh);
    this.applyViewportWireframeState();
    this.render();
  }

  getNextCameraColor() {
    const PALETTE = [
      '#ffd166', // 1. Golden Yellow (Director Camera 1)
      '#38bdf8', // 2. Sky Blue
      '#34d399', // 3. Emerald Green
      '#c084fc', // 4. Lavender Purple
      '#fb923c', // 5. Coral Orange
      '#f472b6', // 6. Hot Pink
      '#a3e635', // 7. Lime Green
      '#22d3ee'  // 8. Bright Cyan
    ];
    let camCount = 0;
    for (const [k, v] of this.sceneObjects) {
      if (v.data && (v.data.type === 'camera' || v.data.type === 'camera_ref')) {
        camCount++;
      }
    }
    return PALETTE[camCount % PALETTE.length];
  }

  deleteObject(id) {
    const record = this.sceneObjects.get(id);
    if (!record) return false;
    // a scene module's code and a particle system live outside the record: unloaded with it on every path (opening
    // another project, restoring a scene, clear_scene), not only the editor's delete. 0.9.1: a module left loaded from
    // the previous project kept its post() in the camera view (pendulum's dark grade over moss: a black camera pane)
    if (record.data?.type === 'scene_module') this.app?.sceneModules?.remove(id);
    if (record.data?.type === 'particles') this.app?.particles?.remove(id);

    // Remove from parent's childrenIds if attached to a parent node
    if (record.parentId) {
      const parentRec = this.sceneObjects.get(record.parentId);
      if (parentRec && parentRec.childrenIds) {
        parentRec.childrenIds = parentRec.childrenIds.filter(cid => cid !== id);
        if (parentRec.data) parentRec.data.childrenIds = parentRec.childrenIds;
      }
    }

    if (record.handleIds && record.handleIds.length > 0) {
      for (const hid of [...record.handleIds]) {
        this.sceneObjects.delete(hid);
      }
    }
    // Delete children nodes recursively
    if (record.childrenIds && record.childrenIds.length > 0) {
      const cids = [...record.childrenIds];
      for (const cid of cids) {
        this.deleteObject(cid);
      }
    }

    // Unbind any path curves that were targeting this deleted object or camera (never delete the path curve itself!)
    if (record.data?.type !== 'camera_trajectory_curve' && record.data?.type !== 'trajectory_control_point' && record.data?.type !== 'trajectory_tangent_handle') {
      for (const [, orec] of this.sceneObjects.entries()) {
        if (orec && orec.data?.type === 'camera_trajectory_curve') {
          if (orec.data.targetObjectId === id || orec.data.targetCameraId === id) {
            orec.data.targetObjectId = null;
            orec.data.targetCameraId = null;
            if (orec.data.bezierTrajectory && typeof orec.data.bezierTrajectory === 'object') {
              orec.data.bezierTrajectory.targetObjectId = null;
              orec.data.bezierTrajectory.targetCameraId = null;
            }
            if (orec.mesh?.userData) orec.mesh.userData.targetCameraId = null;
            for (const cid of (orec.childrenIds || [])) {
              const cr = this.sceneObjects.get(cid);
              if (cr?.data) cr.data.targetCameraId = null;
            }
            for (const hid of (orec.handleIds || [])) {
              const hr = this.sceneObjects.get(hid);
              if (hr?.data) hr.data.targetCameraId = null;
            }
          }
        }
      }
    }

    // Camera deletion handling: allow deleting any camera (including director_cam_1); if no cameras remain, auto-switch viewports to Orbit
    let orphanedNullParentId = null;
    const isDeletingCamera = (record.data?.type === 'camera' || record.data?.type === 'camera_ref');
    if (isDeletingCamera) {
      const cams = this.getCameras();
      if (this.cameraTrajectoryLine) {
        this.cameraTrajectoryLine.visible = false;
      }
      if (record.focusPlaneGroup) {
        if (record.focusPlaneGroup.parent) record.focusPlaneGroup.parent.remove(record.focusPlaneGroup);
        this.scene.remove(record.focusPlaneGroup);
      }
      if (this.directorCamera === record.mesh) {
        this.directorCamera = null;
        this.directorCameraHelper = null;
      }
      // Check if parent is a Null node created for camera_in that will become empty
      if (record.parentId) {
        const pRec = this.sceneObjects.get(record.parentId);
        if (pRec && (pRec.data?.type === 'null' || pRec.isFromCameraIn)) {
          orphanedNullParentId = record.parentId;
        }
      }
      const remainingCams = cams.filter(c => c.data.id !== id);
      if (remainingCams.length > 0) {
        if (this.activeCameraId === id) {
          const nextCam = remainingCams.find(c => c.data.id === 'director_cam_1') || remainingCams[0];
          if (this.app?.setActiveCamera) {
            this.app.setActiveCamera(nextCam.data.id, true);
          } else {
            this.setActiveCamera(nextCam.data.id);
          }
        }
      } else {
        this.activeCameraId = null;
        this.directorCamera = null;
        this.directorCameraHelper = null;
        this.activeCameraMode = 'orbit';
        if (Array.isArray(this.paneViews)) {
          for (let i = 0; i < this.paneViews.length; i++) {
            if (this.paneViews[i] === 'director') {
              this.paneViews[i] = 'orbit';
            }
          }
        }
      }
    }

    if (record.mixer && this.app && Array.isArray(this.app.animationMixers)) {
      try { record.mixer.stopAllAction?.(); } catch (e) {}
      this.app.animationMixers = this.app.animationMixers.filter(m => m !== record.mixer);
    }
    if (record.rig) {
      if (record.rig.parent) record.rig.parent.remove(record.rig);
      this.scene.remove(record.rig);
    }
    if (record.mesh) {
      // Extinguish any lights on or inside record.mesh before removing from parent graph
      record.mesh.traverse?.((child) => {
        if (child.isLight) {
          child.intensity = 0;
          child.visible = false;
          child.castShadow = false;
          if (child.target && child.target.parent) {
            child.target.parent.remove(child.target);
          }
        }
      });
      if (record.mesh.parent) {
        record.mesh.parent.remove(record.mesh);
      }
      this.scene.remove(record.mesh);
    }
    if (record.helper) {
      if (record.helper.parent) record.helper.parent.remove(record.helper);
      this.scene.remove(record.helper);
      if (record.helper.dispose) {
        try { record.helper.dispose(); } catch (e) {}
      }
    }
    if (record.skeletonHelper) this.scene.remove(record.skeletonHelper);
    if (record.jointGroup) this.scene.remove(record.jointGroup);
    if (record.data?.type === 'gaussian_splat') this._splats?.remove(record);
    this.sceneObjects.delete(id);

    // Refresh scene materials so WebGLRenderer updates shader light uniforms immediately
    this.scene.traverse((obj) => {
      if (obj.isMesh && obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        mats.forEach(m => { if (m) m.needsUpdate = true; });
      }
    });

    // Recursively clean up any upward Null parent hierarchy nodes that now have no children
    let curNullId = orphanedNullParentId;
    while (curNullId && this.sceneObjects.has(curNullId)) {
      const nullRec = this.sceneObjects.get(curNullId);
      const remainingKids = (nullRec?.childrenIds || []).filter(cid => this.sceneObjects.has(cid));
      if (nullRec && (nullRec.data?.type === 'null' || nullRec.isFromCameraIn) && remainingKids.length === 0) {
        const nextParentId = nullRec.parentId;
        if (nullRec.mesh) {
          if (nullRec.mesh.parent) nullRec.mesh.parent.remove(nullRec.mesh);
          this.scene.remove(nullRec.mesh);
        }
        this.sceneObjects.delete(curNullId);
        if (nextParentId && this.sceneObjects.has(nextParentId)) {
          const upRec = this.sceneObjects.get(nextParentId);
          if (upRec && upRec.childrenIds) {
            upRec.childrenIds = upRec.childrenIds.filter(cid => cid !== curNullId);
            if (upRec.data) upRec.data.childrenIds = upRec.childrenIds;
          }
        }
        curNullId = nextParentId;
      } else {
        break;
      }
    }

    if (this.selectedObjectId === id) {
      this.selectedObjectId = null;
    }
    if (this.lastSelectedCameraId === id) {
      this.lastSelectedCameraId = null;
    }
    if (!record.parentId) {
      this.sweepOrphanedSceneObjects();
    }
    this.render();
    return true;
  }

  sweepOrphanedSceneObjects() {
    if (!this.scene) return;
    const validTopObjects = new Set([
      this.defaultAmbient,
      this.defaultHemi,
      this.defaultSun,
      this.defaultSun?.target,
      this.defaultSunHelper,
      this.shadowPlane,
      this.grid,
      this.cameraTrajectoryLine,
      this._drawPathPreviewLine,
      this.gizmoManager?.gizmoGroup,
      this.gizmoManager?.control
    ].filter(Boolean));

    const markTopAncestor = (obj) => {
      if (!obj) return;
      let cur = obj;
      while (cur.parent && cur.parent !== this.scene) {
        cur = cur.parent;
      }
      validTopObjects.add(cur);
    };

    for (const [, rec] of this.sceneObjects.entries()) {
      if (!rec) continue;
      if (rec.mesh) {
        markTopAncestor(rec.mesh);
        if (rec.mesh.target) markTopAncestor(rec.mesh.target);
      }
      if (rec.rig) markTopAncestor(rec.rig);
      if (rec.helper) markTopAncestor(rec.helper);
      if (rec.skeletonHelper) markTopAncestor(rec.skeletonHelper);
      if (rec.jointGroup) markTopAncestor(rec.jointGroup);
      if (rec.focusPlaneGroup) markTopAncestor(rec.focusPlaneGroup);
    }

    const childrenCopy = [...this.scene.children];
    for (const child of childrenCopy) {
      if (!child || validTopObjects.has(child)) continue;
      child.traverse?.((sub) => {
        if (sub.isLight) {
          sub.intensity = 0;
          sub.visible = false;
          sub.castShadow = false;
        }
      });
      this.scene.remove(child);
    }
  }

  // --- RENDER LOOP ---

  resolveEffectiveCameraId(paneIndex = null) {
    const pIdx = (paneIndex !== null && paneIndex !== undefined)
      ? paneIndex
      : ((this.viewportLayout === 'single') ? 0 : (this.activePaneIndex || 0));
    const paneCamId = this.paneCameraIds?.[pIdx];
    if (paneCamId && this.sceneObjects.has(paneCamId)) {
      const pRec = this.sceneObjects.get(paneCamId);
      if (pRec && (pRec.data?.type === 'camera' || pRec.data?.type === 'camera_ref')) {
        return paneCamId;
      }
    }
    if (this.activeCameraId && this.sceneObjects.has(this.activeCameraId)) {
      const actRec = this.sceneObjects.get(this.activeCameraId);
      if (actRec && (actRec.data?.type === 'camera' || actRec.data?.type === 'camera_ref')) {
        return this.activeCameraId;
      }
    }
    if (this.lastSelectedCameraId && this.sceneObjects.has(this.lastSelectedCameraId)) {
      const lastRec = this.sceneObjects.get(this.lastSelectedCameraId);
      if (lastRec && (lastRec.data?.type === 'camera' || lastRec.data?.type === 'camera_ref')) {
        return this.lastSelectedCameraId;
      }
    }
    if (this.sceneObjects.has('director_cam_1')) {
      const defRec = this.sceneObjects.get('director_cam_1');
      if (defRec && (defRec.data?.type === 'camera' || defRec.data?.type === 'camera_ref')) {
        return 'director_cam_1';
      }
    }
    const cams = this.getCameras();
    if (cams.length > 0) return cams[0].data.id;
    return null;
  }

  getActiveUsableCamera() {
    const effId = this.resolveEffectiveCameraId();
    if (effId && this.sceneObjects.has(effId)) {
      return this.sceneObjects.get(effId).mesh;
    }
    if (this.directorCamera) return this.directorCamera;
    const cams = this.getCameras();
    if (cams.length > 0) return cams[0].mesh;
    return this.orbitCamera;
  }

  updateCardinalCameras() {
    if (!this.cardinalCameras || !this.cardinalState) return;
    const fallbackAspect = (this.canvas?.clientWidth || 1280) / Math.max(1, this.canvas?.clientHeight || 720);
    for (const [k, cam] of Object.entries(this.cardinalCameras)) {
      const st = this.cardinalState[k];
      if (!st) continue;
      const asp = (cam._lastAspect && cam._lastAspect > 0) ? cam._lastAspect : fallbackAspect;
      const halfH = st.dist * 0.35;
      const halfW = halfH * asp;
      if (cam.isOrthographicCamera) {
        cam.left = -halfW;
        cam.right = halfW;
        cam.top = halfH;
        cam.bottom = -halfH;
        cam.near = -Math.max(1000, st.dist * 10);
        cam.far = Math.max(5000, Math.max(30, st.dist * 1.5) + st.dist * 10);
      }
      cam.up.copy(st.up);
      cam.position.copy(st.target).addScaledVector(st.dir, Math.max(30, st.dist * 1.5));
      cam.lookAt(st.target);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
    }
  }

  getCameraForViewMode(viewMode, aspect = null, specificCameraId = null) {
    let cam = this.orbitCamera;
    let effectiveView = viewMode;
    let targetCamId = specificCameraId;
    if (typeof effectiveView === 'string' && effectiveView.startsWith('director:')) {
      targetCamId = effectiveView.slice(9);
      effectiveView = 'director';
    }
    if (effectiveView === 'director') {
      if (this.getCameras().length === 0) {
        cam = this.orbitCamera;
      } else if (targetCamId && this.sceneObjects.has(targetCamId)) {
        const cRec = this.sceneObjects.get(targetCamId);
        cam = (cRec && cRec.mesh && cRec.mesh.isCamera) ? cRec.mesh : this.getActiveUsableCamera();
      } else {
        cam = this.getActiveUsableCamera();
      }
    } else if (this.cardinalCameras && this.cardinalCameras[effectiveView]) {
      cam = this.cardinalCameras[viewMode];
      if (aspect && aspect > 0) {
        cam._lastAspect = aspect;
      }
      this.updateCardinalCameras();
      return cam;
    } else {
      cam = this.orbitCamera;
      this.fitOrbitClip();
    }
    if (cam && cam.isPerspectiveCamera && aspect && aspect > 0) {
      cam.aspect = aspect;
      cam.updateProjectionMatrix();
    }
    return cam;
  }

  // Editor orbit camera only (shot cameras keep their own clip planes): keep the orbit target between near and far at
  // any zoom distance. Between 2 and 1000 units away this is the old fixed 0.1 / 20000.
  fitOrbitClip() {
    const cam = this.orbitCamera, target = this.cameraController?.target;
    if (!cam || !target) return;
    const d = cam.position.distanceTo(target);
    const near = Math.max(1e-6, Math.min(0.1, d * 0.05), d * 1e-4), far = Math.max(20000, d * 50);
    if (cam.near === near && cam.far === far) return;
    cam.near = near; cam.far = far;
    cam.updateProjectionMatrix();
  }

  getActiveViewMode() {
    if (this.viewportLayout === 'single') {
      return this.paneViews?.[0] || this.activeCameraMode || 'orbit';
    }
    const idx = this.activePaneIndex || 0;
    return this.paneViews?.[idx] || this.activeCameraMode || 'orbit';
  }

  getActiveCamera() {
    const pIdx = (this.viewportLayout === 'single') ? 0 : (this.activePaneIndex || 0);
    const viewMode = this.getActiveViewMode();
    const paneCamId = (viewMode === 'director')
      ? (this.paneCameraIds?.[pIdx] || this.activeCameraId)
      : null;
    return this.getCameraForViewMode(viewMode, null, paneCamId);
  }

  fitAspectRect(px, py, pw, ph, targetAspect) {
    const aspect = (targetAspect && targetAspect > 0) ? targetAspect : (16 / 9);
    const pad = 2;
    const availW = Math.max(40, pw - pad * 2);
    const availH = Math.max(40, ph - pad * 2);
    let rw, rh;
    if (availW / availH > aspect) {
      rh = availH;
      rw = Math.round(rh * aspect);
    } else {
      rw = availW;
      rh = Math.round(rw / aspect);
    }
    const rx = px + Math.round((pw - rw) / 2);
    const ry = py + Math.round((ph - rh) / 2);
    return { x: rx, y: ry, w: rw, h: rh };
  }


  setObjectLayerVisibility(id, visible, recursive = true) {
    const applyVis = (nodeId) => {
      const rec = this.sceneObjects.get(nodeId);
      if (!rec) return;
      const isVis = !!visible;
      if (rec.data) {
        rec.data.hiddenBySceneLayer = !isVis;
      }
      const rootObj = rec.rig || rec.mesh;
      if (rootObj && rec.data?.type !== 'camera' && rec.data?.type !== 'camera_ref') {
        if (rec.data?.type === 'light') {
          rootObj.visible = isVis && (rec.data?.enabled !== false);
        } else {
          rootObj.visible = isVis;
        }
      }
      if (rec.helper) {
        rec.helper.visible = isVis && this.helpersVisible;
      }
      if (rec.light) {
        rec.light.visible = isVis && (rec.data?.enabled !== false);
      }
      if (!isVis && this.selectedObjectId === nodeId && this.gizmoManager) {
        this.gizmoManager.detach();
      }
      if (recursive && Array.isArray(rec.childrenIds)) {
        for (const cid of rec.childrenIds) applyVis(cid);
      }
    };
    applyVis(id);
  }

  getPaneRects(canvasW, canvasH) {
    const w = Math.max(100, canvasW || this.canvas.clientWidth || 800);
    const h = Math.max(50, canvasH || this.canvas.clientHeight || 450);
    let rawPanes;
    if (this.viewportLayout === 'split-h') {
      const w0 = Math.max(60, Math.min(w - 60, Math.round(w * (this.splitRatio || 0.5))));
      rawPanes = [
        { index: 0, view: this.paneViews[0] || 'left', x: 0, y: 0, w: w0, h: h },
        { index: 1, view: this.paneViews[1] || 'front', x: w0, y: 0, w: w - w0, h: h }
      ];
    } else if (this.viewportLayout === 'split-v') {
      const h0 = Math.max(50, Math.min(h - 50, Math.round(h * (this.splitRatio || 0.5))));
      rawPanes = [
        { index: 0, view: this.paneViews[0] || 'top', x: 0, y: 0, w: w, h: h0 },
        { index: 1, view: this.paneViews[1] || 'front', x: 0, y: h0, w: w, h: h - h0 }
      ];
    } else if (this.viewportLayout === 'tri') {
      // 0.8.2: left half = one tall pane (Top); right half split top / bottom (Camera / Orbit)
      const w0 = Math.max(60, Math.min(w - 60, Math.round(w * (this.splitRatio || 0.5))));
      const h0 = Math.max(50, Math.min(h - 50, Math.round(h * (this.splitRatioV || 0.5))));
      rawPanes = [
        { index: 0, view: this.paneViews[0] || 'top', x: 0, y: 0, w: w0, h: h },
        { index: 1, view: this.paneViews[1] || 'director', x: w0, y: 0, w: w - w0, h: h0 },
        { index: 2, view: this.paneViews[2] || 'orbit', x: w0, y: h0, w: w - w0, h: h - h0 }
      ];
    } else if (this.viewportLayout === 'quad') {
      const w0 = Math.max(60, Math.min(w - 60, Math.round(w * (this.splitRatio || 0.5))));
      const h0 = Math.max(50, Math.min(h - 50, Math.round(h * (this.splitRatioV || 0.5))));
      rawPanes = [
        { index: 0, view: this.paneViews[0] || 'top', x: 0, y: 0, w: w0, h: h0 },
        { index: 1, view: this.paneViews[1] || 'director', x: w0, y: 0, w: w - w0, h: h0 },
        { index: 2, view: this.paneViews[2] || 'left', x: 0, y: h0, w: w0, h: h - h0 },
        { index: 3, view: this.paneViews[3] || 'front', x: w0, y: h0, w: w - w0, h: h - h0 }
      ];
    } else {
      rawPanes = [
        { index: 0, view: this.paneViews[0] || this.activeCameraMode || 'orbit', x: 0, y: 0, w: w, h: h }
      ];
    }

    const hasAnyCam = this.getCameras().length > 0;
    let switchedToOrbit = false;
    for (const p of rawPanes) {
      if (typeof p.view === 'string' && p.view.startsWith('director:')) {
        const cid = p.view.slice(9);
        p.view = 'director';
        if (this.paneViews) this.paneViews[p.index] = 'director';  // bind once, then the pane's camera can change
        if (!this.paneCameraIds) this.paneCameraIds = [null, null, null, null];
        this.paneCameraIds[p.index] = cid;
      }
      if (p.view === 'director' && !hasAnyCam) {
        p.view = 'orbit';
        if (this.paneViews) this.paneViews[p.index] = 'orbit';
        this.activeCameraMode = 'orbit';
        switchedToOrbit = true;
      }
      if (p.view === 'director') {
        // split layouts: a camera pane owns its camera — an unbound (or deleted) one takes the active camera once and
        // keeps it. The single view follows the active camera while unbound.
        if (!this.paneCameraIds) this.paneCameraIds = [null, null, null, null];
        let camId = this.paneCameraIds[p.index];
        if (!camId || !this.sceneObjects.has(camId)) {
          camId = this.activeCameraId || null;
          if (this.viewportLayout !== 'single') this.paneCameraIds[p.index] = camId;
        }
        p.cameraId = camId;
        p.shotName = (this.paneShotNames && this.paneShotNames[p.index]) || null;
        p.shotId = (this.paneShotIds && this.paneShotIds[p.index]) || null;
        p.renderRect = this.fitAspectRect(p.x, p.y, p.w, p.h, this.targetAspect || (16 / 9));
      } else {
        p.cameraId = null;
        p.shotName = null;
        p.shotId = null;
        p.renderRect = { x: p.x, y: p.y, w: p.w, h: p.h };
      }
    }
    if (switchedToOrbit) {
      this.app?.syncViewportLayoutUI?.();
    }
    // 0.8.5: with exactly one camera view (whatever the layout), it plays the Shot Edit edit: the camera whose track
    // covers the current frame (overlap: the selected track's camera, else the upper track). Several camera views
    // each keep their own camera.
    const dirPanes = rawPanes.filter(p => p.view === 'director');
    let cutCamId = null;
    if (dirPanes.length === 1 && this.app?.resolveEditCutAtFrame) {
      const cut = this.app.resolveEditCutAtFrame(this.app.engine?.currentFrame || 0);
      if (cut && cut.cameraId && this.sceneObjects.has(cut.cameraId)) {
        const p = dirPanes[0];
        cutCamId = cut.cameraId;
        p.boundCameraId = p.cameraId;
        p.cameraId = cut.cameraId;
        p.shotId = cut.shotId;
        p.editCut = true;
      }
    }
    if (cutCamId !== this._lastEditCutCamId) {
      this._lastEditCutCamId = cutCamId;
      // pane label / border / HUD follow the camera on screen (outside this render pass)
      queueMicrotask(() => this.app?.updateDirectorHudOverlay?.());
    }
    return rawPanes;
  }

  getPaneAtClientXY(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const cw = Math.max(100, rect.width || this.canvas.clientWidth || 800);
    const ch = Math.max(50, rect.height || this.canvas.clientHeight || 450);
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const panes = this.getPaneRects(cw, ch);
    let chosen = panes[0];
    for (const p of panes) {
      if (localX >= p.x && localX <= p.x + p.w && localY >= p.y && localY <= p.y + p.h) {
        chosen = p;
        break;
      }
    }
    const r = chosen.renderRect || chosen;
    const ndcX = ((localX - r.x) / Math.max(1, r.w)) * 2 - 1;
    const ndcY = -((localY - r.y) / Math.max(1, r.h)) * 2 + 1;
    const camera = this.getCameraForViewMode(chosen.view, r.w / Math.max(1, r.h), chosen.cameraId);
    return {
      paneIndex: chosen.index,
      view: chosen.view,
      cameraId: chosen.cameraId || null,
      rect: r,
      outerRect: chosen,
      ndc: new this.THREE.Vector2(ndcX, ndcY),
      camera
    };
  }

  setActivePaneFromEvent(clientX, clientY) {
    const info = this.getPaneAtClientXY(clientX, clientY);
    this.activePaneIndex = info.paneIndex;
    this.activeCameraMode = (info.view === 'director') ? 'director' : 'orbit';
    if (info.view === 'director' && info.cameraId && this.sceneObjects.has(info.cameraId)) {
      this.activeCameraId = info.cameraId;
      const cRec = this.sceneObjects.get(info.cameraId);
      if (cRec && cRec.mesh) {
        this.directorCamera = cRec.mesh;
        this.directorCameraHelper = cRec.helper;
      }
    }
    return info;
  }

  focusOnSelectedObject() {
    const THREE = this.THREE;
    const targetPos = new THREE.Vector3(0, 1, 0);
    let focusDist = 8.0;
    if (this.selectedObjectId && this.sceneObjects.has(this.selectedObjectId)) {
      const rec = this.sceneObjects.get(this.selectedObjectId);
      const obj = rec?.rig || rec?.mesh;
      if (obj) {
        obj.updateMatrixWorld(true);
        obj.getWorldPosition(targetPos);
        try {
          const box = new THREE.Box3().setFromObject(obj);
          if (!box.isEmpty()) {
            const sphere = new THREE.Sphere();
            box.getBoundingSphere(sphere);
            targetPos.copy(sphere.center);
            focusDist = Math.max(2.5, Math.min(60, sphere.radius * 2.8));
          }
        } catch (e) {}
      }
    }
    const viewMode = this.getActiveViewMode();
    if (this.cardinalState && this.cardinalState[viewMode]) {
      this.cardinalState[viewMode].target.copy(targetPos);
      this.cardinalState[viewMode].dist = Math.max(4, focusDist * 1.5);
      this.updateCardinalCameras();
    } else if (viewMode === 'director') {
      const cam = this.getActiveUsableCamera();
      if (cam && !this.directorCameraLocked) {
        // the focused object becomes this camera's navigation pivot (parent space, like the camera position)
        const pivot = (cam.parent && cam.parent !== this.scene) ? cam.parent.worldToLocal(targetPos.clone()) : targetPos;
        this.cameraController.directorTarget.copy(pivot);
        this.cameraController.applyLocalLookAt(cam, pivot);
        cam.updateMatrixWorld(true);
        this.cameraController.rememberDirectorPivot(cam);
      }
    } else {
      const dir = new THREE.Vector3().subVectors(this.orbitCamera.position, this.cameraController.target).normalize();
      if (dir.lengthSq() < 0.001) dir.set(0, 0.4, 1).normalize();
      this.cameraController.target.copy(targetPos);
      this.orbitCamera.position.copy(targetPos).addScaledVector(dir, focusDist);
      this.orbitCamera.lookAt(targetPos);
    }
    this.render();
  }

  /** 0.9: the viewport draws on demand. Something changed: draw for the next `ms` (settling effects such as aim damping
   *  keep moving a few frames). The app's animation loop does the drawing (renderNow). */
  requestRender(ms = 500) {
    const until = performance.now() + ms;
    if (until > (this._renderUntil || 0)) this._renderUntil = until;
  }

  /** Ask for a viewport draw (on demand, see requestRender). Code that reads the canvas right away uses renderNow(). */
  render() {
    this.requestRender();
  }

  /** WebGPU: a draw with no tone map and linear output (depth / normal views) goes straight to the canvas, and its clear
   *  wipes the whole canvas (a WebGPU clear ignores the scissor), the panes drawn before included. Such a pane renders
   *  into its own target, which is then copied into the pane without a clear. x, y, w, h: CSS px, y from the top. */
  _renderPaneOffscreen(cam, x, y, w, h) {
    const R = this.renderer, T = this.THREE, pr = R.getPixelRatio();
    const pw = Math.max(1, Math.round(w * pr)), ph = Math.max(1, Math.round(h * pr));
    const rt = this._paneRT || (this._paneRT = new T.RenderTarget(pw, ph));
    if (rt.width !== pw || rt.height !== ph) rt.setSize(pw, ph);
    if (!this._paneBlit) {
      const m = new T.NodeMaterial();
      m.fragmentNode = T.TSL.vec4(T.TSL.texture(rt.texture).rgb, 1);
      this._paneBlit = new T.QuadMesh(m);
    }
    const prev = R.getRenderTarget(), ac = R.autoClear;
    try {
      R.setRenderTarget(rt);
      R.setViewport(0, 0, w, h); R.setScissorTest(false);
      R.render(this.scene, cam);
      R.setRenderTarget(prev);
      R.autoClear = false;
      R.setViewport(x, y, w, h); R.setScissor(x, y, w, h); R.setScissorTest(true);
      this._paneBlit.render(R);
    } finally {
      R.setRenderTarget(prev); R.autoClear = ac;
    }
  }

  /** Skeleton helpers and joint spheres show only for the character being posed. */
  _updatePoseHelpers() {
    for (const [id, rec] of this.sceneObjects.entries()) {
      if (rec.skeletonHelper) {
        rec.skeletonHelper.visible = this.helpersVisible && (this.app?.isPoseMode || false) && (id === this.app?.activePoseCharacterId);
        if (rec.skeletonHelper.visible) {
          rec.skeletonHelper.update();
        }
      }
      if (rec.jointGroup) {
        rec.jointGroup.visible = this.helpersVisible && (this.app?.isPoseMode || false) && (id === this.app?.activePoseCharacterId);
      }
      if (rec.boneMarkers && rec.jointGroup?.visible) {
        this.updateJointMarkers(rec);
      }
    }
  }

  renderNow() {
    if (!this._gpuReady) return;  // 0.8.7 WebGPU: before init() resolves
    if (this.skipViewport) return;  // 0.9: headless job page (headless_runner.js): nothing is shown, renders are offscreen
    if (this.app?._isRenderingShotsOutOffscreen) return;
    if (this.cameraController) {
      this.cameraController.update();
    }
    this.updateCardinalCameras();

    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(100, Math.floor(rect.width || this.canvas.clientWidth || 800));
    const height = Math.max(50, Math.floor(rect.height || this.canvas.clientHeight || 450));

    if (this.defaultSunHelper) {
      this.defaultSunHelper.visible = false;
    }

    this._updatePoseHelpers();

    this.updateCameraBackgroundPlanes();
    this.updateGaussianSplats();

    this.updateStageFloorHelpers();

    this.renderer.setSize(width, height, false);
    this.renderer.setClearColor(0x0e1117, 1.0);

    if (this._forceSingleRenderPass) {
      const camera = this.getCameraForViewMode('director', width / height);
      if (this.directorCameraHelper) this.directorCameraHelper.visible = false;
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, width, height);
      this.renderer.setClearColor(0x0e1117, 1.0);
      this.renderer.render(this.scene, camera);
      return;
    }

    // Clear full canvas letterbox/pillarbox area first
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, width, height);
    this.renderer.setClearColor(0x06080d, 1.0);
    this.renderer.clear(true, true, false);

    const panes = this.getPaneRects(width, height);
    const savedMode = this.activeCameraMode;
    this.renderer.setScissorTest(true);

    const savedFog = this.scene.fog;
    if (this.app) {
      this.app._lastEvaluatedPaneSceneFrame = this.app.engine?.currentFrame || 0;
    }
    // 0.9: shadow maps depend on the scene, not on the view: WebGL redraws them for a pane only when it shows another
    // scene frame (Shot Edit time remap) or pass than the pane before
    const shadowMap = this.renderer.isWebGPURenderer ? null : this.renderer.shadowMap;
    const shadowAuto = shadowMap ? (this._shadowAutoBase ??= shadowMap.autoUpdate) : null;  // base value: a draw that threw never leaves it off
    let shadowKey = null;
    for (const pane of panes) {
      const r = pane.renderRect || pane;
      const isDir = (pane.view === 'director');
      const isCardinal = (pane.view === 'top' || pane.view === 'bottom' || pane.view === 'left' || pane.view === 'right' || pane.view === 'front' || pane.view === 'back');
      this.activeCameraMode = isDir ? 'director' : 'orbit';
      const paneCamId = isDir ? (pane.cameraId || this.activeCameraId) : null;
      if (isDir && paneCamId && this.app?.applyPaneShotCameraState) {
        this.app.applyPaneShotCameraState(pane);
      } else if (this.app?._evaluateSceneObjectsAtFrameForPane) {
        this.app._evaluateSceneObjectsAtFrameForPane(this.app.engine?.currentFrame || 0);
      }
      const paneCam = this.getCameraForViewMode(pane.view, r.w / Math.max(1, r.h), paneCamId);
      this.updateGaussianSplats(paneCam);

      // Orthographic views (Top, Bottom, Left, Right, Front, Back) never use distance fog; Left/Right orient grid to YZ plane, Front/Back orient grid to XY plane
      this.scene.fog = isCardinal ? null : savedFog;
      if (this.grid) {
        if (pane.view === 'left' || pane.view === 'right') {
          this.grid.rotation.set(0, 0, Math.PI / 2);
        } else if (pane.view === 'front' || pane.view === 'back') {
          this.grid.rotation.set(Math.PI / 2, 0, 0);
        } else {
          this.grid.rotation.set(0, 0, 0);
        }
        this.grid.updateMatrixWorld(true);
      }

      if (this.gizmoManager && this.gizmoManager.update) {
        this.gizmoManager.update(paneCam, pane.view);
      }
      if (this.directorCameraHelper) {
        this.directorCameraHelper.visible = ((!isDir || paneCamId !== 'director_cam_1') && this.helpersVisible);
        this.directorCameraHelper.update();
      }
      for (const [cId, cRec] of this.sceneObjects.entries()) {
        if (cRec.helper && (cRec.data?.type === 'camera' || cRec.data?.type === 'camera_ref')) {
          const farOk = (cRec.data?.far === undefined || cRec.data.far > 0);
          cRec.helper.visible = farOk && (!isDir || cId !== paneCamId) && this.helpersVisible;
          if (cRec.helper.visible && cRec.helper.update) cRec.helper.update();
        }
        if (cRec.focusPlaneGroup) {
          cRec.focusPlaneGroup.visible = (!isDir || cId !== paneCamId) && this.helpersVisible;
          this.updateCameraFocusPlane(cRec);
        }
      }

      const globalPassMode = this.viewportDisplayMode || 'shaded';
      const panePassPref = (this.panePassModes && this.panePassModes[pane.index]) ? this.panePassModes[pane.index] : 'global';
      const effPassMode = (panePassPref && panePassPref !== 'global') ? panePassPref : globalPassMode;
      const isSpecialPass = (effPassMode !== globalPassMode);
      const prevGridVis = this.grid ? this.grid.visible : true;
      const prevShadowVis = this.shadowPlane ? this.shadowPlane.visible : true;
      const prevGizmoVis = this.gizmoManager?.gizmoGroup ? this.gizmoManager.gizmoGroup.visible : false;

      if (effPassMode === 'depth') {
        this.updateViewportDepthRange(paneCam);
      }
      if (isSpecialPass) {
        this.applyViewportWireframeState(effPassMode);
      }
      if (['color', 'depth', 'normal', 'mask', 'wireframe'].includes(effPassMode)) {
        this.scene.fog = null;
        if (this.grid) this.grid.visible = false;
        if (this.shadowPlane) this.shadowPlane.visible = false;
        if (this.gizmoManager?.gizmoGroup && isSpecialPass) this.gizmoManager.gizmoGroup.visible = false;
      }

      if (shadowMap) {
        const key = `${this.app?._lastEvaluatedPaneSceneFrame}|${effPassMode}`;
        shadowMap.autoUpdate = shadowAuto && key !== shadowKey;
        shadowKey = key;
      }
      // the pane's y for setViewport / setScissor: WebGL counts from the bottom, three's WebGPURenderer from the top
      // (0.9.1: the bottom-based y put WebGPU panes in each other's place, top and bottom rows swapped)
      const vpY = this.renderer.isWebGPURenderer ? r.y : height - (r.y + r.h);
      this.renderer.setViewport(r.x, vpY, r.w, r.h);
      this.renderer.setScissor(r.x, vpY, r.w, r.h);
      const paneClearHex = (effPassMode === 'normal') ? 0x8080ff : (['color', 'depth', 'mask'].includes(effPassMode) ? 0x000000 : 0x0e1117);
      this.renderer.setClearColor(paneClearHex, 1.0);
      // 0.8.5 "成片预览": camera panes in the shaded look render through render_fx.ViewportFx (AO + LUT)
      let fxCfg = this.viewportFx;
      // WebGPU pages whose scene modules have a post(): camera panes go through the look renderer without 成片预览 too,
      // for the project colour and exposure (a real-luminance scene is white without). 0.9.2: without the modules'
      // post() there, so that 成片预览 off / on is the work view / the finished picture
      // 0.9.2: the toolbar LUT is a layer of its own: it shows without 成片预览 too (the work view plus that LUT)
      const offLut = !fxCfg?.enabled && fxCfg?.lut && fxCfg.lut !== 'none' ? fxCfg.lut : 'none';
      if (!fxCfg?.enabled && isDir && effPassMode === 'shaded'
          && (offLut !== 'none' || (this.renderer.isWebGPURenderer && this.app?.sceneModules?.posts?.length))) {
        fxCfg = { enabled: true, follow: false, ao: false, lut: offLut, modules: false };
        if (!this.viewportFxRenderer?.ready) this._modFx ||= this.app.ensureViewportFxRenderer().then(r => r.prepare(fxCfg)).then(() => this.requestRender?.()).catch(e => console.warn('[RT VP] camera pane look:', e)).finally(() => { this._modFx = null; });
      }
      const fxPane = isDir && effPassMode === 'shaded' && fxCfg?.enabled && this.viewportFxRenderer;
      // WebGPURenderer on its WebGL2 fallback (no WebGPU in the browser): each clear() is one more full-screen output
      // pass (~7 ms) and the pane's render clears the same colour itself (autoClear). Kept on real WebGPU: no CPU gain
      // there and its canvas can't be read back headless to prove the picture unchanged
      if (!this.renderer.backend?.isWebGLBackend || !this.renderer.autoClear || fxPane) this.renderer.clear(true, true, false);
      const fxDone = !!(fxPane
        && this.viewportFxRenderer.renderPane(this.renderer, this.scene, paneCam, r.x, vpY, r.w, r.h, fxCfg, paneClearHex,
          [this.shadowPlane, this.gizmoManager?.gizmoGroup, this.cameraTrajectoryLine]));
      if (!fxDone) {
        // 0.8.7: data views are values, not colours: linear output and no tone mapping (standard profile / WebGPU)
        const dataView = ['depth', 'normal'].includes(effPassMode), flatView = ['color', 'mask'].includes(effPassMode);
        const savedOCS = this.renderer.outputColorSpace, savedTM = this.renderer.toneMapping, savedTE = this.renderer.toneMappingExposure;
        if (dataView) this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        if (dataView || flatView) this.renderer.toneMapping = THREE.NoToneMapping;
        // WebGPU: the shaded view takes the project's tone map and exposure (render_profile.quality.color, as renders
        // do in webgpu_look.js): a scene in physical units (sun in lux) is white at 0 EV
        const look = (effPassMode === 'shaded' && this.renderer.isWebGPURenderer) ? this.app?._renderProfile?.quality?.color : null;
        if (look) {
          const tm = { aces: 'ACESFilmicToneMapping', agx: 'AgXToneMapping', neutral: 'NeutralToneMapping', none: 'NoToneMapping' }[look.mode];
          if (tm && THREE[tm] !== undefined) this.renderer.toneMapping = THREE[tm];
          if (typeof look.exposure === 'number') this.renderer.toneMappingExposure = Math.pow(2, look.exposure);
        }
        // a WebGPU scene's sky node (scene module) would paint over the data view's clear colour
        const savedBgNode = this.scene.backgroundNode;
        if (dataView || flatView) this.scene.backgroundNode = null;
        if (dataView && this.renderer.isWebGPURenderer) this._renderPaneOffscreen(paneCam, r.x, vpY, r.w, r.h);
        else this.renderer.render(this.scene, paneCam);
        this.scene.backgroundNode = savedBgNode;
        this.renderer.outputColorSpace = savedOCS;
        this.renderer.toneMapping = savedTM;
        this.renderer.toneMappingExposure = savedTE;
      }
      // 0.8.6: reference picture over camera panes (viewport only, worldgen.js set_reference_image)
      if (isDir && effPassMode === 'shaded' && this.app?._refOverlay?.enabled) this.app.drawReferenceOverlay?.(this.renderer, r.w, r.h);
      if (effPassMode === 'shaded' || effPassMode === 'wireframe') this._drawSelectionOutline(paneCam, r.x, vpY, r.w, r.h);

      if (this.grid) this.grid.visible = prevGridVis;
      if (this.shadowPlane) this.shadowPlane.visible = prevShadowVis;
      if (this.gizmoManager?.gizmoGroup && isSpecialPass) this.gizmoManager.gizmoGroup.visible = prevGizmoVis;
      if (isSpecialPass) {
        this.applyViewportWireframeState(globalPassMode);
      }
    }
    if (shadowMap) shadowMap.autoUpdate = shadowAuto;
    this.scene.fog = savedFog;
    if (this.grid) {
      this.grid.rotation.set(0, 0, 0);
      this.grid.updateMatrixWorld(true);
    }

    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, width, height);
    this.activeCameraMode = savedMode;
    this.app?.updateCameraPaneAspectBorders?.(panes);
  }

  /**
   * 0.9: orange outline around the selected objects (viewport only). Stencil silhouette: the selected meshes write
   * stencil 1, then are drawn flat at 8 one-pixel-ring offsets where the stencil is not 1. Only basic materials, so
   * it works on WebGL and WebGPU; seen through occluders like an x-ray outline.
   */
  _drawSelectionOutline(cam, x, y, w, h) {
    const THREE = this.THREE;
    if (!this.helpersVisible || !this.renderer.getContextAttributes?.()?.stencil && !this.renderer.isWebGPURenderer) return;
    const ids = new Set(this.app?.selectedObjectIds || []);
    if (this.selectedObjectId) ids.add(this.selectedObjectId);
    const skipTypes = ['camera', 'camera_ref', 'light', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle'];
    const meshes = [];
    for (const id of ids) {
      const rec = this.sceneObjects.get(id);
      if (!rec?.mesh || id === 'grid_default' || skipTypes.includes(rec.data?.type)) continue;
      rec.mesh.traverseVisible(o => { if (o.isMesh && !o.userData?.isHelper && !o.userData?.isFocusPlane) meshes.push(o); });
    }
    if (!meshes.length) return;
    const LAYER = 31;
    if (!this._outlineMats) {
      const base = { depthTest: false, depthWrite: false, fog: false, toneMapped: false, stencilWrite: true, stencilRef: 1 };
      this._outlineMats = {
        mask: new THREE.MeshBasicMaterial({ ...base, colorWrite: false, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp }),
        line: new THREE.MeshBasicMaterial({ ...base, color: 0xff9a1f, stencilFunc: THREE.NotEqualStencilFunc, stencilWriteMask: 0 })
      };
    }
    const r = this.renderer, scene = this.scene;
    const saved = { mask: cam.layers.mask, bg: scene.background, bgNode: scene.backgroundNode, env: scene.environment,
      fog: scene.fog, override: scene.overrideMaterial, autoClear: r.autoClear, shadow: r.shadowMap.autoUpdate };
    for (const m of meshes) m.layers.enable(LAYER);
    try {
      cam.layers.set(LAYER);
      scene.background = null; scene.environment = null; scene.fog = null;
      if (saved.bgNode !== undefined) scene.backgroundNode = null;
      r.autoClear = false;
      r.shadowMap.autoUpdate = false;
      r.clear(false, false, true);
      scene.overrideMaterial = this._outlineMats.mask;
      r.render(scene, cam);
      scene.overrideMaterial = this._outlineMats.line;
      const px = 2;
      for (const [dx, dy] of [[px, 0], [-px, 0], [0, px], [0, -px], [px, px], [-px, px], [px, -px], [-px, -px]]) {
        r.setViewport(x + dx, y + dy, w, h);
        r.render(scene, cam);
      }
    } finally {
      for (const m of meshes) m.layers.disable(LAYER);
      cam.layers.mask = saved.mask;
      scene.background = saved.bg; scene.environment = saved.env; scene.fog = saved.fog;
      if (saved.bgNode !== undefined) scene.backgroundNode = saved.bgNode;
      scene.overrideMaterial = saved.override;
      r.autoClear = saved.autoClear;
      r.shadowMap.autoUpdate = saved.shadow;
      r.setViewport(x, y, w, h);
    }
  }

  /** 0.8.6: the scene brings its own visible ground (rec.data.ground: generate_terrain) */
  sceneHasOwnGround() {
    for (const rec of this.sceneObjects.values()) {
      if (rec?.data?.ground && rec.mesh && rec.mesh.visible !== false) return true;
    }
    return false;
  }

  /**
   * Stage-floor helpers — the reference grid (grid_default, 50 m) and the shadow catcher (100 m) — model a flat studio
   * floor at y = 0. A scene with its own ground has relief above and below 0: the helpers would cut through hills and
   * hover over valleys and rivers, the shadow catcher darkening them and showing up in water reflections. One rule,
   * applied every viewport frame: shown only while the scene has no ground of its own (the grid also follows the
   * helpers toggle, the shadow catcher the shaded pass). Offscreen renders hide both themselves (scene_io) and are
   * left alone here.
   */
  updateStageFloorHelpers() {
    if (this.app?._isRenderingShotsOutOffscreen) return;
    const own = this.sceneHasOwnGround();
    if (this.grid) this.grid.visible = !!this.helpersVisible && !own;
    if (this.shadowPlane) this.shadowPlane.visible = (this.viewportDisplayMode || 'shaded') === 'shaded' && !own;
  }

  onWindowResize() {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(100, Math.floor(rect.width || this.canvas.clientWidth || 800));
    const height = Math.max(50, Math.floor(rect.height || this.canvas.clientHeight || 450));

    const camera = this.getActiveCamera();
    if (camera.isPerspectiveCamera) {
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    } else if (camera.isOrthographicCamera) {
      camera._lastAspect = width / height;
      this.updateCardinalCameras();
    }

    if (this.directorCamera) {
      this.directorCamera.aspect = width / height;
      this.directorCamera.updateProjectionMatrix();
    }
    if (this.directorCameraHelper) {
      this.directorCameraHelper.visible = (this.activeCameraMode !== 'director' && this.helpersVisible);
      this.directorCameraHelper.update();
    }
    for (const [cId, cRec] of this.sceneObjects.entries()) {
      if (cRec.focusPlaneGroup) {
        cRec.focusPlaneGroup.visible = (this.activeCameraMode !== 'director' || cId !== this.activeCameraId) && this.helpersVisible;
        this.updateCameraFocusPlane(cRec);
      }
    }

    if (this.defaultSunHelper) {
      this.defaultSunHelper.visible = false;
    }

    this._updatePoseHelpers();

    this.renderer.setSize(width, height, false);
    this.render();
  }

  initEvents() {
    const canvas = this.canvas;

    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    canvas.addEventListener('pointerdown', (e) => {
      canvas.focus();
      const paneInfo = this.setActivePaneFromEvent(e.clientX, e.clientY);

      // Middle button -> Houdini Pan (平移 / 摇移)
      if (e.button === 1) {
        e.preventDefault();
        this.cameraController.startPan(e.clientX, e.clientY, paneInfo);
        return;
      }

      // Right button -> Houdini Dolly / Zoom (推拉 / 变焦)
      if (e.button === 2) {
        e.preventDefault();
        this.cameraController.startDolly(e.clientX, e.clientY, paneInfo);
        return;
      }

      // Left button (0):
      if (e.button === 0) {
        // Freehand Draw Camera Path mode interception
        if (this.isDrawPathMode) {
          e.preventDefault();
          this.startFreehandDrawStroke(e.clientX, e.clientY, paneInfo);
          return;
        }
        // Scene Layer / Target / Shot Camera pick mode: allow drag-orbiting on pointerdown, and resolve pick in pointerup without Gizmo interception
        const isAnyPickMode = !!(this.app?.activePathTargetPickCurveId || this.app?.activeSceneLayerPick || this.app?.activeShotCameraPickId || this.app?.isTargetPicking);
        if (!isAnyPickMode) {
          // 1. Check if clicking directly on an active Gizmo handle
          const gizmoHit = this.gizmoManager?.checkGizmoHit(e.clientX, e.clientY);
          if (gizmoHit) {
            this.gizmoManager.startTransform(gizmoHit, e.clientX, e.clientY);
            canvas.style.cursor = 'grabbing';
            return;
          }
        }

        // POSE MODE INTERCEPTION: Strict exclusivity! Only manipulate gizmo or pick bones of active character!
        if (this.app?.isPoseMode) {
          const boneHit = this.app.pickBoneAt(e.clientX, e.clientY);
          if (boneHit) {
            this.app.selectBoneInPoseMode(boneHit.bone, boneHit.rootId);
            return;
          }
          // In pose mode, clicking anywhere else orbits view around character without selecting mesh/objects!
          this.cameraController.startRotate(e.clientX, e.clientY);
          return;
        }

        // 2. Start Rotate/Tumble immediately on Left Mouse Down (for both Orbit View and unlocked Director Cam View),
        //    and record pointerdown coordinates so a click-without-drag (<= 4px) selects the 3D object under the cursor!
        this._leftClickCandidate = { x: e.clientX, y: e.clientY, dragged: false };
        this.cameraController.startRotate(e.clientX, e.clientY, paneInfo);
      }
    });

    window.addEventListener('pointermove', (e) => {
      if (this._isDrawingPathStroke) {
        this.continueFreehandDrawStroke(e.clientX, e.clientY);
        return;
      }
      // 1. If transforming gizmo
      if (this.gizmoManager?.isTransforming) {
        this.gizmoManager.dragTransform(e.clientX, e.clientY);
        return;
      }

      if (this._leftClickCandidate && !this._leftClickCandidate.dragged) {
        const distPx = Math.hypot(e.clientX - this._leftClickCandidate.x, e.clientY - this._leftClickCandidate.y);
        if (distPx > 5) {
          this._leftClickCandidate.dragged = true;
        }
      }

      // 2. If navigating camera
      if (this.cameraController?.isNavigating()) {
        this.cameraController.onMouseMove(e.clientX, e.clientY);
        this.render();
        return;
      }

      // 3. Idle hover on canvas: test gizmo highlight & bone hover in Pose Mode
      const rect = canvas.getBoundingClientRect();
      const isInside = (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom);
      if (isInside) {
        if (this.app?.isPoseMode) {
          const isHoveringGizmo = this.gizmoManager?.hoverTest(e.clientX, e.clientY);
          if (isHoveringGizmo) {
            canvas.style.cursor = 'grab';
          } else {
            this.app.updateBoneHover(e.clientX, e.clientY);
          }
        } else if (this.gizmoManager) {
          const isHoveringGizmo = this.gizmoManager.hoverTest(e.clientX, e.clientY);
          canvas.style.cursor = isHoveringGizmo ? 'grab' : 'default';
        }
      }
    });

    window.addEventListener('pointerup', (e) => {
      if (this._isDrawingPathStroke) {
        this.endFreehandDrawStroke();
        return;
      }
      if (this.gizmoManager?.isTransforming) {
        this.gizmoManager.endTransform();
        canvas.style.cursor = 'default';
      }
      if (this.cameraController?.isNavigating()) {
        this.cameraController.endNavigation();
      }
      if (e.button === 0 && this._leftClickCandidate) {
        const wasDragged = this._leftClickCandidate.dragged;
        this._leftClickCandidate = null;
        if (!wasDragged && !this.app?.isPoseMode) {
          if (this.app?.activePathTargetPickCurveId) {
            const objHit = this.raycastSceneObjects(e.clientX, e.clientY);
            if (objHit && objHit.id && objHit.id !== 'grid_default' && this.sceneObjects.has(objHit.id)) {
              this.app.completePathCurveTargetPick(objHit.id, true);
            } else {
              this.app.cancelPathCurveTargetPick();
            }
            return;
          }
          if (this.app?.activeSceneLayerPick) {
            const objHit = this.raycastSceneObjects(e.clientX, e.clientY);
            if (objHit && objHit.id && objHit.id !== 'grid_default' && this.sceneObjects.has(objHit.id)) {
              this.app.completeSceneLayerObjectPick(objHit.id);
            }
            return;
          }
          if (this.app?.isTargetPicking) {
            const hit = this.raycastSceneObjects(e.clientX, e.clientY);
            const hitRec = hit?.id ? this.sceneObjects.get(hit.id) : null;
            if (hit && hit.id !== (this.activeCameraId || 'director_cam_1') && hitRec?.data?.type !== 'camera' && hitRec?.data?.type !== 'camera_ref') {
              this.app.setPresetTarget(hit.id);
            } else {
              this.app.cancelTargetPick(true);
            }
            return;
          }
          const objHit = this.raycastSceneObjects(e.clientX, e.clientY);
          if (objHit) {
            this.gizmoManager.attachToObject(objHit.id);
          } else {
            const curSelRec = this.selectedObjectId ? this.sceneObjects.get(this.selectedObjectId) : null;
            if (this.gizmoManager?.mode === 'select' || curSelRec?.data?.type === 'camera_trajectory_curve' || curSelRec?.data?.type === 'trajectory_control_point' || curSelRec?.data?.type === 'trajectory_tangent_handle') {
              this.gizmoManager.detach();
            }
          }
        }
      }
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const paneInfo = this.setActivePaneFromEvent(e.clientX, e.clientY);
      this.cameraController.dollyByWheel(e.deltaY, paneInfo);
      this.render();
    }, { passive: false });
  }

  sampleDrawPlanePoint(clientX, clientY) {
    const THREE = this.THREE;
    const paneInfo = this.getPaneAtClientXY(clientX, clientY);
    this.raycaster.setFromCamera(paneInfo.ndc, paneInfo.camera);
    // Default drawing plane is strictly on ground level (Y = 0.0)
    let plane;
    if (paneInfo.view === 'left' || paneInfo.view === 'right') {
      const normalX = paneInfo.view === 'left' ? 1 : -1;
      plane = new THREE.Plane(new THREE.Vector3(normalX, 0, 0), 0);
    } else if (paneInfo.view === 'front' || paneInfo.view === 'back') {
      const normalZ = paneInfo.view === 'front' ? 1 : -1;
      plane = new THREE.Plane(new THREE.Vector3(0, 0, normalZ), 0);
    } else {
      plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    }
    const hitPt = new THREE.Vector3();
    let ok = this.raycaster.ray.intersectPlane(plane, hitPt);
    if (!ok || hitPt.length() > 180) {
      const camDir = new THREE.Vector3();
      paneInfo.camera.getWorldDirection(camDir);
      const planeCenter = paneInfo.camera.position.clone().add(camDir.clone().multiplyScalar(8));
      const viewPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir.clone().negate(), planeCenter);
      ok = this.raycaster.ray.intersectPlane(viewPlane, hitPt);
    }
    return ok ? hitPt : null;
  }

  startFreehandDrawStroke(clientX, clientY, paneInfo) {
    const THREE = this.THREE;
    const pt = this.sampleDrawPlanePoint(clientX, clientY);
    if (!pt) return;
    this._isDrawingPathStroke = true;
    this._drawPathPoints = [pt.clone()];

    if (this._drawPathPreviewLine) {
      this.scene.remove(this._drawPathPreviewLine);
    }
    const geo = new THREE.BufferGeometry().setFromPoints([pt, pt.clone()]);
    const mat = new THREE.LineBasicMaterial({ color: 0xffea00, linewidth: 2, depthTest: false, depthWrite: false });
    this._drawPathPreviewLine = new THREE.Line(geo, mat);
    this._drawPathPreviewLine.renderOrder = 1000;
    this.scene.add(this._drawPathPreviewLine);
    this.render();
  }

  continueFreehandDrawStroke(clientX, clientY) {
    if (!this._isDrawingPathStroke) return;
    const pt = this.sampleDrawPlanePoint(clientX, clientY);
    if (!pt) return;
    const last = this._drawPathPoints[this._drawPathPoints.length - 1];
    if (!last || last.distanceTo(pt) >= 0.18) {
      this._drawPathPoints.push(pt.clone());
      if (this._drawPathPreviewLine) {
        this._drawPathPreviewLine.geometry.dispose();
        this._drawPathPreviewLine.geometry = new this.THREE.BufferGeometry().setFromPoints(this._drawPathPoints);
      }
      this.render();
    }
  }

  endFreehandDrawStroke() {
    this._isDrawingPathStroke = false;
    if (this._drawPathPreviewLine) {
      this.scene.remove(this._drawPathPreviewLine);
      this._drawPathPreviewLine.geometry.dispose();
      this._drawPathPreviewLine = null;
    }
    if (this._drawPathPoints && this._drawPathPoints.length >= 2) {
      this.app?.finishFreehandCameraPath?.(this._drawPathPoints);
    }
    this._drawPathPoints = [];
    this.render();
  }

  raycastSceneObjects(clientX, clientY) {
    const paneInfo = this.getPaneAtClientXY(clientX, clientY);
    const camera = paneInfo.camera;
    this.raycaster.setFromCamera(paneInfo.ndc, camera);

    this.raycaster.params.Line = { threshold: 0.25 };

    if (this.app?.activeShotCameraPickId) {
      const viewingCamId = (paneInfo.view === 'director') ? (paneInfo.cameraId || this.activeCameraId) : null;
      let bestCamId = null;
      let bestDistSq = 0.85 * 0.85;
      const camPos = new this.THREE.Vector3();
      const projPos = new this.THREE.Vector3();
      for (const [id, rec] of this.sceneObjects.entries()) {
        if (!rec || !rec.mesh || (rec.data?.type !== 'camera' && rec.data?.type !== 'camera_ref')) continue;
        if (id === viewingCamId) continue;
        rec.mesh.getWorldPosition(camPos);
        const rayDistSq = this.raycaster.ray.distanceSqToPoint(camPos);
        if (rayDistSq < bestDistSq) {
          bestDistSq = rayDistSq;
          bestCamId = id;
        } else if (camera) {
          projPos.copy(camPos).project(camera);
          const ndcDist = Math.hypot(projPos.x - paneInfo.ndc.x, projPos.y - paneInfo.ndc.y);
          if (projPos.z >= -1 && projPos.z <= 1 && ndcDist < 0.085) {
            bestCamId = id;
          }
        }
      }
      if (bestCamId) {
        return { id: bestCamId, object: this.sceneObjects.get(bestCamId).mesh };
      }
    }

    const pickTargets = [];
    for (const [id, rec] of this.sceneObjects.entries()) {
      if (!rec || !rec.data) continue;
      if (rec.data.type === 'grid') continue;
      // Never raycast cameras, camera frustum helpers, or trajectory curves in 3D viewport
      // so they never interfere with Left/Middle/Right mouse button viewport navigation!
      if (rec.data.type === 'camera' || rec.data.type === 'camera_ref' || rec.data.type === 'camera_trajectory_curve' || rec.data.type === 'trajectory_control_point' || rec.data.type === 'trajectory_tangent_handle') continue;
      if (!this.app?.activeSceneLayerPick && this.app?.isObjectLockedBySceneLayer?.(id)) continue;
      if (this.app?.workspaceRoleMode === 'director' && !this.app?.isTargetPicking) continue;
      if (rec.mesh) {
        rec.mesh.userData = rec.mesh.userData || {};
        rec.mesh.userData.id = id;
        pickTargets.push(rec.mesh);
      }
    }

    // 1. On stationary click, allow selecting visible trajectory tangent handles, control points (including hit spheres), AND the wide invisible pickTubeMesh of the Bezier curve
    const cpTargets = [];
    const curveTubeTargets = [];
    for (const [id, rec] of this.sceneObjects.entries()) {
      if ((rec?.data?.type === 'trajectory_tangent_handle' || rec?.data?.type === 'trajectory_control_point') && rec.mesh && rec.mesh.visible) {
        cpTargets.push(rec.mesh);
      } else if (rec?.data?.type === 'camera_trajectory_curve' && rec.mesh?.visible) {
        const hitTarget = rec.pickTubeMesh || rec.tubeMesh;
        if (hitTarget && hitTarget.visible) {
          curveTubeTargets.push(hitTarget);
        }
      }
    }
    if (cpTargets.length > 0 && !this.app?.activePathTargetPickCurveId) {
      const cpHits = this.raycaster.intersectObjects(cpTargets, true);
      for (const h of cpHits) {
        const cpId = h.object?.userData?.id || h.object?.parent?.userData?.id;
        if (cpId && this.sceneObjects.has(cpId)) {
          return { id: cpId, object: this.sceneObjects.get(cpId).mesh };
        }
      }
    }
    if (curveTubeTargets.length > 0 && !this.app?.activePathTargetPickCurveId) {
      const curveHits = this.raycaster.intersectObjects(curveTubeTargets, false);
      for (const h of curveHits) {
        const curveId = h.object?.userData?.id;
        if (curveId && this.sceneObjects.has(curveId)) {
          return { id: curveId, object: h.object };
        }
      }
    }

    const intersects = this.raycaster.intersectObjects(pickTargets, true);
    if (intersects.length > 0) {
      for (const hit of intersects) {
        let hitObj = hit.object;
        if (hitObj.name === 'CameraFocusPlane' || hitObj.parent?.name === 'CameraFocusPlane') continue;
        if (hitObj.isCameraHelper || hitObj.isLightHelper || hitObj.isGridHelper) continue;
        if (hitObj.userData?.type === 'trajectory_control_point' && hitObj.userData?.id) {
          return { id: hitObj.userData.id, object: hitObj };
        }
        if (hitObj.userData?.isBoneBoxMesh && !this.app?.isPoseMode && hitObj.userData.rootId && this.sceneObjects.has(hitObj.userData.rootId)) {
          const rootRec = this.sceneObjects.get(hitObj.userData.rootId);
          return { id: hitObj.userData.rootId, object: rootRec?.mesh || hitObj };
        }
        let resolvedId = hitObj.userData?.id;
        let curr = hitObj;
        while (curr && curr !== this.scene) {
          if (curr.userData?.id && this.sceneObjects.has(curr.userData.id)) {
            resolvedId = curr.userData.id;
            hitObj = curr;
            break;
          }
          curr = curr.parent;
        }
        if (resolvedId) {
          const rec = this.sceneObjects.get(resolvedId);
          if (rec && (rec.data?.type === 'camera' || rec.data?.type === 'camera_ref')) continue;
          return { id: resolvedId, object: hitObj };
        }
      }
    }

    // Allow stationary click on another camera's 3D position in the viewport (and prioritize camera hits during activeShotCameraPickId)
    if (this.helpersVisible || this.app?.activeShotCameraPickId || this.app?.activePathTargetPickCurveId) {
      const viewingCamId = (paneInfo.view === 'director') ? (paneInfo.cameraId || this.activeCameraId) : null;
      let bestCamId = null;
      const maxRayDist = (this.app?.activeShotCameraPickId || this.app?.activePathTargetPickCurveId) ? 0.85 : 0.45;
      let bestDistSq = maxRayDist * maxRayDist;
      const camPos = new this.THREE.Vector3();
      const projPos = new this.THREE.Vector3();
      for (const [id, rec] of this.sceneObjects.entries()) {
        if (!rec || !rec.mesh || (rec.data?.type !== 'camera' && rec.data?.type !== 'camera_ref')) continue;
        if (id === viewingCamId && !this.app?.activeShotCameraPickId) continue;
        rec.mesh.getWorldPosition(camPos);
        const rayDistSq = this.raycaster.ray.distanceSqToPoint(camPos);
        if (rayDistSq < bestDistSq) {
          bestDistSq = rayDistSq;
          bestCamId = id;
        } else if ((this.app?.activeShotCameraPickId || this.app?.activePathTargetPickCurveId) && camera) {
          projPos.copy(camPos).project(camera);
          const ndcDist = Math.hypot(projPos.x - paneInfo.ndc.x, projPos.y - paneInfo.ndc.y);
          if (projPos.z >= -1 && projPos.z <= 1 && ndcDist < 0.085) {
            bestCamId = id;
          }
        }
      }
      if (bestCamId) {
        return { id: bestCamId, object: this.sceneObjects.get(bestCamId).mesh };
      }
    }
    return null;
  }
}

/**
 * HoudiniCameraController
 * Fully integrated, zero-dependency 3D camera controller matching Houdini navigation standards:
 * - Left Click (empty space): Rotate / Tumble
 * - Middle Click: Pan (screen space)
 * - Right Click / Wheel: Dolly / Zoom (along view direction)
 */
export class HoudiniCameraController {
  constructor(sceneManager, THREE) {
    this.sceneManager = sceneManager;
    this.THREE = THREE;
    this.enabled = true;

    this.target = new THREE.Vector3(0, 1, 0);
    this.directorTarget = new THREE.Vector3(0, 1, 0);

    // near-unlimited zoom; the orbit camera's clip planes follow the distance (SceneManager.fitOrbitClip)
    this.minDistance = 1e-3;
    this.maxDistance = 1e6;
    this.minPolarAngle = 0.01;
    this.maxPolarAngle = Math.PI - 0.01;

    this.state = "none"; // "none" | "rotate" | "pan" | "dolly"

    this.spherical = new THREE.Spherical();
    this.startPoint = new THREE.Vector2();
    this.currentPoint = new THREE.Vector2();
  }

  canNavigate() {
    if (!this.enabled) return false;
    const isDir = ((this.activeViewMode || this.sceneManager.activeCameraMode) === 'director');
    if (isDir && this.sceneManager.directorCameraLocked) {
      return false;
    }
    return true;
  }

  resolveNavCameraId(paneInfo = null) {
    if (paneInfo?.cameraId && this.sceneManager.sceneObjects.has(paneInfo.cameraId)) {
      return paneInfo.cameraId;
    }
    if (this.activeNavCameraId && this.sceneManager.sceneObjects.has(this.activeNavCameraId)) {
      return this.activeNavCameraId;
    }
    const pIdx = (this.sceneManager.viewportLayout === 'single') ? 0 : (this.sceneManager.activePaneIndex || 0);
    const paneCamId = this.sceneManager.paneCameraIds?.[pIdx];
    if (paneCamId && this.sceneManager.sceneObjects.has(paneCamId)) {
      return paneCamId;
    }
    if (this.sceneManager.activeCameraId && this.sceneManager.sceneObjects.has(this.sceneManager.activeCameraId)) {
      return this.sceneManager.activeCameraId;
    }
    return this.sceneManager.resolveEffectiveCameraId(pIdx);
  }

  getActiveNavCamera() {
    const isDir = ((this.activeViewMode || this.sceneManager.activeCameraMode) === 'director');
    if (isDir) {
      const navCamId = this.resolveNavCameraId();
      if (navCamId && this.sceneManager.sceneObjects.has(navCamId)) {
        return this.sceneManager.sceneObjects.get(navCamId).mesh;
      }
      return this.sceneManager.getActiveUsableCamera();
    }
    return this.sceneManager.orbitCamera;
  }

  getActiveNavTarget() {
    const isDir = ((this.activeViewMode || this.sceneManager.activeCameraMode) === 'director');
    if (isDir) {
      return this.directorTarget;
    }
    return this.target;
  }

  applyLocalLookAt(camera, target) {
    if (!camera || !target) return;
    if (!camera.parent || camera.parent === this.sceneManager.scene) {
      camera.lookAt(target);
      return;
    }
    // When camera has a parent (e.g. Null parent hierarchy or FBX group), both camera.position and target
    // are in parent-local space, so compute LookAt matrix directly in parent-local space!
    const m1 = new this.THREE.Matrix4();
    m1.lookAt(camera.position, target, camera.up);
    camera.quaternion.setFromRotationMatrix(m1);
    const rotOrder = camera.rotation.order || 'YXZ';
    camera.rotation.setFromQuaternion(camera.quaternion, rotOrder);
  }

  // A camera view tumbles / dollies / pans around a pivot kept per camera, like the orbit view's target: it lasts
  // between drags while the camera stays where navigation left it, and is found again (the surface under the view
  // centre, else the focus distance) once anything else has moved the camera. Pivot is in the camera's parent space.
  syncDirectorTargetFromCamera() {
    const isDir = ((this.activeViewMode || this.sceneManager.activeCameraMode) === 'director');
    if (!isDir) return;
    const activeCamId = this.resolveNavCameraId();
    const camRec = activeCamId ? this.sceneManager.sceneObjects.get(activeCamId) : null;
    const camera = camRec?.mesh || this.getActiveNavCamera();
    if (!camera) return;
    const nav = camera._rtNavPivot;
    if (nav && nav.pos.distanceTo(camera.position) <= 1e-6 * Math.max(1, nav.pos.length()) && nav.quat.angleTo(camera.quaternion) < 1e-5) {
      this.directorTarget.copy(nav.point);
      return;
    }
    this.directorTarget.copy(this.findDirectorPivot(camera, camRec?.data?.focusDistance));
    this.rememberDirectorPivot(camera);
  }

  findDirectorPivot(camera, focusDistance) {
    const THREE = this.THREE, sm = this.sceneManager;
    camera.updateMatrixWorld(true);
    const origin = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const dir = new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld);
    const skip = new Set(['grid', 'camera', 'camera_ref', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle']);
    const targets = [];
    for (const rec of sm.sceneObjects.values()) {
      if (rec?.mesh?.visible && !skip.has(rec.data?.type)) targets.push(rec.mesh);
    }
    let point = null;
    try {
      sm.raycaster.set(origin, dir);
      sm.raycaster.camera = camera;
      const hit = sm.raycaster.intersectObjects(targets, true)
        .find(h => h.object.isMesh && h.object.visible && h.distance > camera.near && h.object.name !== 'CameraFocusPlane');
      if (hit) point = hit.point.clone();
    } catch (e) {}
    if (!point) point = origin.addScaledVector(dir, Math.max(0.5, parseFloat(focusDistance) || 3.8));
    return (camera.parent && camera.parent !== sm.scene) ? camera.parent.worldToLocal(point) : point;
  }

  rememberDirectorPivot(camera) {
    if (!camera) return;
    camera._rtNavPivot = { point: this.directorTarget.clone(), pos: camera.position.clone(), quat: camera.quaternion.clone() };
  }

  isNavigating() {
    return this.state !== "none";
  }

  captureNavStartState(camId) {
    if (!camId) return;
    const camRec = this.sceneManager.sceneObjects.get(camId);
    if (!camRec || !camRec.mesh || !camRec.data) return;
    const rotOrder = camRec.data.rotationOrder || camRec.mesh.rotation.order || 'YXZ';
    camRec.mesh.rotation.order = rotOrder;
    camRec.mesh.rotation.setFromQuaternion(camRec.mesh.quaternion, rotOrder);
    const curMeshPos = [camRec.mesh.position.x, camRec.mesh.position.y, camRec.mesh.position.z];
    const curMeshRot = [
      camRec.mesh.rotation.x * 180 / Math.PI,
      camRec.mesh.rotation.y * 180 / Math.PI,
      camRec.mesh.rotation.z * 180 / Math.PI
    ];
    const bsp = camRec.baseStagingPose || camRec.basePose || camRec.data.baseStagingPose || {
      pos: [...(camRec.data.pos || curMeshPos)],
      rot: [...(camRec.data.rot || curMeshRot)]
    };
    camRec._mouseDragBaseline = {
      startMeshPos: [...curMeshPos],
      startMeshRot: [...curMeshRot],
      startBasePos: [...(bsp.pos || curMeshPos)],
      startBaseRot: [...(bsp.rot || curMeshRot)]
    };
  }

  startRotate(clientX, clientY, paneInfo = null) {
    this.activeViewMode = paneInfo?.view || this.sceneManager.getActiveViewMode();
    this.activePaneRect = paneInfo?.rect || null;
    this.activeNavCameraId = (this.activeViewMode === 'director') ? this.resolveNavCameraId(paneInfo) : null;
    if (this.sceneManager.cardinalState && this.sceneManager.cardinalState[this.activeViewMode]) {
      // In Top/Bottom/Left/Right orthogonal views, LMB drag in empty space pans the ortho view
      this.state = "pan";
      this.startPoint.set(clientX, clientY);
      return;
    }
    if (!this.canNavigate()) return;
    if (this.activeNavCameraId) this.captureNavStartState(this.activeNavCameraId);
    this.syncDirectorTargetFromCamera();
    this.state = "rotate";
    this.startPoint.set(clientX, clientY);
  }

  startPan(clientX, clientY, paneInfo = null) {
    this.activeViewMode = paneInfo?.view || this.sceneManager.getActiveViewMode();
    this.activePaneRect = paneInfo?.rect || null;
    this.activeNavCameraId = (this.activeViewMode === 'director') ? this.resolveNavCameraId(paneInfo) : null;
    if (!this.sceneManager.cardinalState?.[this.activeViewMode] && !this.canNavigate()) return;
    if (this.activeNavCameraId) this.captureNavStartState(this.activeNavCameraId);
    this.syncDirectorTargetFromCamera();
    this.state = "pan";
    this.startPoint.set(clientX, clientY);
  }

  startDolly(clientX, clientY, paneInfo = null) {
    this.activeViewMode = paneInfo?.view || this.sceneManager.getActiveViewMode();
    this.activePaneRect = paneInfo?.rect || null;
    this.activeNavCameraId = (this.activeViewMode === 'director') ? this.resolveNavCameraId(paneInfo) : null;
    if (!this.sceneManager.cardinalState?.[this.activeViewMode] && !this.canNavigate()) return;
    if (this.activeNavCameraId) this.captureNavStartState(this.activeNavCameraId);
    this.syncDirectorTargetFromCamera();
    this.state = "dolly";
    this.startPoint.set(clientX, clientY);
  }

  endNavigation() {
    const wasNav = this.state !== "none";
    const wasDir = ((this.activeViewMode || this.sceneManager.activeCameraMode) === 'director');
    const navCamId = this.activeNavCameraId || this.resolveNavCameraId();
    this.state = "none";
    this.activeNavCameraId = null;
    if (wasNav && wasDir && navCamId) {
      this.sceneManager.app?.onDirectorCameraMouseManipulated(navCamId, true);
      const camRec = this.sceneManager.sceneObjects.get(navCamId);
      if (camRec) camRec._mouseDragBaseline = null;
      if (!camRec?._hasUnrecordedMouseAdjustment) {
        if (this.sceneManager.app?.currentMotionPreset && this.sceneManager.app.currentMotionPreset !== 'reset') {
          this.sceneManager.app.reTriggerCurrentMotionPreset?.();
        }
        this.sceneManager.app?.notifyChange();
      }
      this.rememberDirectorPivot(camRec?.mesh);
    }
  }

  onMouseMove(clientX, clientY) {
    if (this.state === "none") return;
    const viewMode = this.activeViewMode || this.sceneManager.getActiveViewMode();
    const cardinal = this.sceneManager.cardinalState?.[viewMode];

    this.currentPoint.set(clientX, clientY);
    const deltaX = this.currentPoint.x - this.startPoint.x;
    const deltaY = this.currentPoint.y - this.startPoint.y;
    this.startPoint.copy(this.currentPoint);

    const canvas = this.sceneManager.canvas;
    const h = Math.max(80, this.activePaneRect?.h || canvas.clientHeight || 500);
    const w = Math.max(80, this.activePaneRect?.w || canvas.clientWidth || 800);

    if (cardinal) {
      const cam = this.sceneManager.cardinalCameras[viewMode];
      if (this.state === "pan") {
        const visibleWidth = cam.isOrthographicCamera
          ? Math.abs(cam.right - cam.left)
          : (2.0 * cardinal.dist * Math.tan((cam.fov * 0.5) * Math.PI / 180) * (w / h));
        const visibleHeight = cam.isOrthographicCamera
          ? Math.abs(cam.top - cam.bottom)
          : (2.0 * cardinal.dist * Math.tan((cam.fov * 0.5) * Math.PI / 180));
        const panX = -(deltaX / w) * visibleWidth;
        const panY = (deltaY / h) * visibleHeight;
        cam.updateMatrixWorld(true);
        const vRight = new this.THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).normalize().multiplyScalar(panX);
        const vUp = new this.THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1).normalize().multiplyScalar(panY);
        cardinal.target.add(vRight).add(vUp);
        this.sceneManager.updateCardinalCameras();
      } else if (this.state === "dolly") {
        const dragAmount = -deltaY * 0.75 + deltaX * 0.25;
        cardinal.dist = Math.max(this.minDistance, Math.min(this.maxDistance, cardinal.dist * Math.exp(-dragAmount * 0.005)));
        this.sceneManager.updateCardinalCameras();
      }
      return;
    }

    if (!this.canNavigate()) return;
    const camera = this.getActiveNavCamera();
    const navTarget = this.getActiveNavTarget();
    if (!camera || !navTarget) return;

    const offset = new this.THREE.Vector3().copy(camera.position).sub(navTarget);
    this.spherical.setFromVector3(offset);

    if (this.state === "rotate") {
      const rotateSpeed = 0.005;
      this.spherical.theta -= deltaX * rotateSpeed;
      this.spherical.phi -= deltaY * rotateSpeed;
      this.spherical.phi = Math.max(this.minPolarAngle, Math.min(this.maxPolarAngle, this.spherical.phi));
      this.spherical.makeSafe();

      offset.setFromSpherical(this.spherical);
      camera.position.copy(navTarget).add(offset);
      this.applyLocalLookAt(camera, navTarget);
    } else if (this.state === "pan") {
      const targetDistance = Math.max(this.minDistance, offset.length());
      if (camera.isPerspectiveCamera) {
        const halfFovRad = (camera.fov * 0.5) * Math.PI / 180;
        const visibleHeight = 2.0 * targetDistance * Math.tan(halfFovRad);
        const visibleWidth = visibleHeight * (w / h);

        const panX = -(deltaX / w) * visibleWidth;
        const panY = (deltaY / h) * visibleHeight;

        camera.updateMatrix();
        const vRight = new this.THREE.Vector3();
        vRight.setFromMatrixColumn(camera.matrix, 0).normalize().multiplyScalar(panX);

        const vUp = new this.THREE.Vector3();
        vUp.setFromMatrixColumn(camera.matrix, 1).normalize().multiplyScalar(panY);

        navTarget.add(vRight).add(vUp);
        camera.position.add(vRight).add(vUp);
        this.applyLocalLookAt(camera, navTarget);
      }
    } else if (this.state === "dolly") {
      const dollySpeed = 0.005;
      const dragAmount = -deltaY * 0.75 + deltaX * 0.25;
      const factor = Math.exp(-dragAmount * dollySpeed);
      this.spherical.radius *= factor;
      this.spherical.radius = Math.max(this.minDistance, Math.min(this.maxDistance, this.spherical.radius));

      offset.setFromSpherical(this.spherical);
      camera.position.copy(navTarget).add(offset);
      this.applyLocalLookAt(camera, navTarget);
    }

    if ((this.activeViewMode || this.sceneManager.activeCameraMode) === 'director') {
      camera.updateMatrixWorld(true);
      this.sceneManager.app?.onDirectorCameraMouseManipulated(this.activeNavCameraId || this.resolveNavCameraId(), false);
      this.rememberDirectorPivot(camera);
    }
  }

  dollyByWheel(deltaY, paneInfo = null) {
    const viewMode = paneInfo?.view || this.sceneManager.getActiveViewMode();
    const cardinal = this.sceneManager.cardinalState?.[viewMode];
    if (cardinal) {
      const factor = deltaY > 0 ? 1.08 : 0.92;
      cardinal.dist = Math.max(this.minDistance, Math.min(this.maxDistance, cardinal.dist * factor));
      this.sceneManager.updateCardinalCameras();
      return;
    }
    this.activeViewMode = viewMode;
    if (!this.canNavigate()) return;
    this.activeNavCameraId = (viewMode === 'director') ? this.resolveNavCameraId(paneInfo) : null;
    if (viewMode === 'director') {
      if (this.activeNavCameraId) this.captureNavStartState(this.activeNavCameraId);
      this.syncDirectorTargetFromCamera();
    }
    const camera = this.getActiveNavCamera();
    const navTarget = this.getActiveNavTarget();
    if (!camera || !navTarget) return;

    const offset = new this.THREE.Vector3().copy(camera.position).sub(navTarget);
    this.spherical.setFromVector3(offset);

    const factor = deltaY > 0 ? 1.08 : 0.92;
    this.spherical.radius *= factor;
    this.spherical.radius = Math.max(this.minDistance, Math.min(this.maxDistance, this.spherical.radius));

    offset.setFromSpherical(this.spherical);
    camera.position.copy(navTarget).add(offset);
    this.applyLocalLookAt(camera, navTarget);

    if (viewMode === 'director') {
      camera.updateMatrixWorld(true);
      const navCamId = this.activeNavCameraId || this.resolveNavCameraId(paneInfo);
      this.sceneManager.app?.onDirectorCameraMouseManipulated(navCamId, true);
      const camRec = navCamId ? this.sceneManager.sceneObjects.get(navCamId) : null;
      if (camRec) camRec._mouseDragBaseline = null;
      this.activeNavCameraId = null;
      if (!camRec?._hasUnrecordedMouseAdjustment) {
        this.sceneManager.app?.notifyChange();
      }
      this.rememberDirectorPivot(camera);
    }
  }

  update() {
    const camera = this.sceneManager.orbitCamera;
    if (!camera) return;
    camera.lookAt(this.target);
  }
}

export class BuiltinOrbitControls extends HoudiniCameraController {}
