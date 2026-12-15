/* RT 3D VP Studio v0.5.8.8 */
/**
 * GizmoManager
 * Professional DCC 3D Viewport Transform System (Translate, Rotate, Scale, Select)
 * Built with pure Three.js core geometries and materials. Zero external dependencies.
 * Matches standard 3D application workflow (Blender, Maya, Houdini, Cinema 4D, Unreal):
 * - Left Click on Gizmo Axis/Plane: Transforms object along that axis/plane in real-time.
 * - Left Click on Object: Selects object or transforms it directly if already selected.
 * - Left Click in Empty Space: Orbit/Rotate camera view (Houdini standard).
 * - Middle Click Drag: Houdini Pan (平移 / 摇移).
 * - Right Click Drag / Wheel: Houdini Dolly / Zoom (推拉 / 变焦).
 * - Compact size (reduced by 2x for professional precision).
 * - Ray-Plane intersection mathematics for 1:1 mouse-to-object tracking.
 */

export class GizmoManager {
  constructor(sceneManager, keyframeEngine) {
    this.sceneManager = sceneManager;
    this.engine = keyframeEngine;
    this.THREE = sceneManager.THREE;

    this.mode = 'translate'; // 'select' | 'translate' | 'rotate' | 'scale'
    this.coordSpace = 'world'; // 'world' | 'local'
    this.snappingEnabled = false;
    this.scaleFromBottom = true;
    this.startBottomWorldY = null;
    this.snapTranslateStep = 0.25;
    this.snapRotateRad = 15 * Math.PI / 180;
    this.snapScaleStep = 0.1;
    this.attachedObject = null;
    this.isTransforming = false;
    this.activeAxis = null;
    this.activeMode = null;
    this.hoveredHandle = null;

    this.onSelectCallbacks = [];
    this.onTransforming = null;
    this.onTransformComplete = null;

    this.raycaster = new this.THREE.Raycaster();

    this.gizmoGroup = new this.THREE.Group();
    this.gizmoGroup.name = 'DCC_GizmoGroup';
    this.gizmoGroup.renderOrder = 9999;
    this.sceneManager.scene.add(this.gizmoGroup);

    this.hitboxes = [];

    this.initGizmos();
  }

  onSelect(cb) {
    this.onSelectCallbacks.push(cb);
  }

  initGizmos() {
    const THREE = this.THREE;

    // Helper material creator with depthTest disabled so gizmos render cleanly on top
    const makeMat = (color, opacity = 0.95) => {
      const m = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity,
        depthTest: false,
        depthWrite: false
      });
      m.userData = { origColor: color };
      return m;
    };

    // Hitbox material: transparent with low opacity so Raycaster CAN intersect it!
    const makeHitMat = () => new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.001,
      depthTest: false,
      depthWrite: false
    });

    // ==========================================
    // 1. TRANSLATE GIZMO (Houdini Style: Sharp Cones, Planar Corner Brackets & Center Screen Sphere)
    // ==========================================
    this.translateGizmo = new THREE.Group();
    this.translateGizmo.name = 'TranslateGizmo';

    // X Axis (Red)
    const shaftGeoX = new THREE.CylinderGeometry(0.013, 0.013, 0.85, 16);
    shaftGeoX.rotateZ(-Math.PI / 2);
    shaftGeoX.translate(0.425, 0, 0);
    const shaftMeshX = new THREE.Mesh(shaftGeoX, makeMat(0xef4444));
    this.translateGizmo.add(shaftMeshX);

    const coneGeoX = new THREE.ConeGeometry(0.046, 0.22, 16);
    coneGeoX.rotateZ(-Math.PI / 2);
    coneGeoX.translate(0.98, 0, 0);
    const coneMeshX = new THREE.Mesh(coneGeoX, makeMat(0xef4444));
    this.translateGizmo.add(coneMeshX);

    const hitGeoX = new THREE.CylinderGeometry(0.16, 0.16, 0.88, 12);
    hitGeoX.rotateZ(-Math.PI / 2);
    hitGeoX.translate(0.68, 0, 0);
    const hitMeshX = new THREE.Mesh(hitGeoX, makeHitMat());
    hitMeshX.userData = { mode: 'translate', axis: 'X', visual: [shaftMeshX, coneMeshX], color: 0xef4444 };
    this.translateGizmo.add(hitMeshX);
    this.hitboxes.push(hitMeshX);

    // Y Axis (Green)
    const shaftGeoY = new THREE.CylinderGeometry(0.013, 0.013, 0.85, 16);
    shaftGeoY.translate(0, 0.425, 0);
    const shaftMeshY = new THREE.Mesh(shaftGeoY, makeMat(0x22c55e));
    this.translateGizmo.add(shaftMeshY);

    const coneGeoY = new THREE.ConeGeometry(0.046, 0.22, 16);
    coneGeoY.translate(0, 0.98, 0);
    const coneMeshY = new THREE.Mesh(coneGeoY, makeMat(0x22c55e));
    this.translateGizmo.add(coneMeshY);

    const hitGeoY = new THREE.CylinderGeometry(0.16, 0.16, 0.88, 12);
    hitGeoY.translate(0, 0.68, 0);
    const hitMeshY = new THREE.Mesh(hitGeoY, makeHitMat());
    hitMeshY.userData = { mode: 'translate', axis: 'Y', visual: [shaftMeshY, coneMeshY], color: 0x22c55e };
    this.translateGizmo.add(hitMeshY);
    this.hitboxes.push(hitMeshY);

    // Z Axis (Blue)
    const shaftGeoZ = new THREE.CylinderGeometry(0.013, 0.013, 0.85, 16);
    shaftGeoZ.rotateX(Math.PI / 2);
    shaftGeoZ.translate(0, 0, 0.425);
    const shaftMeshZ = new THREE.Mesh(shaftGeoZ, makeMat(0x3b82f6));
    this.translateGizmo.add(shaftMeshZ);

    const coneGeoZ = new THREE.ConeGeometry(0.046, 0.22, 16);
    coneGeoZ.rotateX(Math.PI / 2);
    coneGeoZ.translate(0, 0, 0.98);
    const coneMeshZ = new THREE.Mesh(coneGeoZ, makeMat(0x3b82f6));
    this.translateGizmo.add(coneMeshZ);

    const hitGeoZ = new THREE.CylinderGeometry(0.16, 0.16, 0.88, 12);
    hitGeoZ.rotateX(Math.PI / 2);
    hitGeoZ.translate(0, 0, 0.68);
    const hitMeshZ = new THREE.Mesh(hitGeoZ, makeHitMat());
    hitMeshZ.userData = { mode: 'translate', axis: 'Z', visual: [shaftMeshZ, coneMeshZ], color: 0x3b82f6 };
    this.translateGizmo.add(hitMeshZ);
    this.hitboxes.push(hitMeshZ);

    // Houdini Planar Corner Brackets (XZ Floor, XY Front, YZ Side)
    // XZ Plane Square (Floor)
    const planeGeoXZ = new THREE.PlaneGeometry(0.24, 0.24);
    planeGeoXZ.rotateX(-Math.PI / 2);
    planeGeoXZ.translate(0.28, 0, 0.28);
    const planeMeshXZ = new THREE.Mesh(planeGeoXZ, makeMat(0x10b981, 0.45));
    this.translateGizmo.add(planeMeshXZ);
    const hitGeoPlaneXZ = new THREE.PlaneGeometry(0.38, 0.38);
    hitGeoPlaneXZ.rotateX(-Math.PI / 2);
    hitGeoPlaneXZ.translate(0.28, 0, 0.28);
    const hitMeshXZ = new THREE.Mesh(hitGeoPlaneXZ, makeHitMat());
    hitMeshXZ.userData = { mode: 'translate', axis: 'XZ', visual: [planeMeshXZ], color: 0x10b981 };
    this.translateGizmo.add(hitMeshXZ);
    this.hitboxes.push(hitMeshXZ);
    this.hitMeshXZ = hitMeshXZ;

    // XY Plane Square
    const planeGeoXY = new THREE.PlaneGeometry(0.24, 0.24);
    planeGeoXY.translate(0.28, 0.28, 0);
    const planeMeshXY = new THREE.Mesh(planeGeoXY, makeMat(0xf59e0b, 0.45));
    this.translateGizmo.add(planeMeshXY);
    const hitGeoPlaneXY = new THREE.PlaneGeometry(0.38, 0.38);
    hitGeoPlaneXY.translate(0.28, 0.28, 0);
    const hitMeshXY = new THREE.Mesh(hitGeoPlaneXY, makeHitMat());
    hitMeshXY.userData = { mode: 'translate', axis: 'XY', visual: [planeMeshXY], color: 0xf59e0b };
    this.translateGizmo.add(hitMeshXY);
    this.hitboxes.push(hitMeshXY);
    this.hitMeshXY = hitMeshXY;

    // YZ Plane Square
    const planeGeoYZ = new THREE.PlaneGeometry(0.24, 0.24);
    planeGeoYZ.rotateY(Math.PI / 2);
    planeGeoYZ.translate(0, 0.28, 0.28);
    const planeMeshYZ = new THREE.Mesh(planeGeoYZ, makeMat(0x06b6d4, 0.45));
    this.translateGizmo.add(planeMeshYZ);
    const hitGeoPlaneYZ = new THREE.PlaneGeometry(0.38, 0.38);
    hitGeoPlaneYZ.rotateY(Math.PI / 2);
    hitGeoPlaneYZ.translate(0, 0.28, 0.28);
    const hitMeshYZ = new THREE.Mesh(hitGeoPlaneYZ, makeHitMat());
    hitMeshYZ.userData = { mode: 'translate', axis: 'YZ', visual: [planeMeshYZ], color: 0x06b6d4 };
    this.translateGizmo.add(hitMeshYZ);
    this.hitboxes.push(hitMeshYZ);
    this.hitMeshYZ = hitMeshYZ;

    // Center 3-Axis (XYZ) Free Translation Sphere
    const centerSphereGeo = new THREE.SphereGeometry(0.068, 16, 16);
    const centerSphereMesh = new THREE.Mesh(centerSphereGeo, makeMat(0xf59e0b, 0.95));
    this.translateGizmo.add(centerSphereMesh);
    const hitCenterSphere = new THREE.Mesh(new THREE.SphereGeometry(0.25, 16, 16), makeHitMat());
    hitCenterSphere.userData = {
      mode: 'translate',
      axis: 'XYZ',
      isCenterHandle: true,
      visual: [centerSphereMesh, shaftMeshX, coneMeshX, shaftMeshY, coneMeshY, shaftMeshZ, coneMeshZ],
      color: 0xf59e0b
    };
    this.translateGizmo.add(hitCenterSphere);
    this.hitboxes.push(hitCenterSphere);
    this.hitCenterSphere = hitCenterSphere;

    this.gizmoGroup.add(this.translateGizmo);

    // ==========================================
    // 2. ROTATE GIZMO (Houdini Style: Orthogonal Rings & Outer Trackball Roll Ring)
    // ==========================================
    this.rotateGizmo = new THREE.Group();
    this.rotateGizmo.name = 'RotateGizmo';

    const ringRadius = 1.05;
    const ringTube = 0.016;

    // X Ring (Red)
    const ringGeoX = new THREE.TorusGeometry(ringRadius, ringTube, 14, 64);
    ringGeoX.rotateY(Math.PI / 2);
    const ringMeshX = new THREE.Mesh(ringGeoX, makeMat(0xef4444));
    this.rotateGizmo.add(ringMeshX);
    const hitRingGeoX = new THREE.TorusGeometry(ringRadius, 0.24, 8, 36);
    hitRingGeoX.rotateY(Math.PI / 2);
    const hitRingX = new THREE.Mesh(hitRingGeoX, makeHitMat());
    hitRingX.userData = { mode: 'rotate', axis: 'X', visual: [ringMeshX], color: 0xef4444 };
    this.rotateGizmo.add(hitRingX);
    this.hitboxes.push(hitRingX);
    this.hitRingX = hitRingX;

    // Y Ring (Green)
    const ringGeoY = new THREE.TorusGeometry(ringRadius, ringTube, 14, 64);
    ringGeoY.rotateX(Math.PI / 2);
    const ringMeshY = new THREE.Mesh(ringGeoY, makeMat(0x22c55e));
    this.rotateGizmo.add(ringMeshY);
    const hitRingGeoY = new THREE.TorusGeometry(ringRadius, 0.24, 8, 36);
    hitRingGeoY.rotateX(Math.PI / 2);
    const hitRingY = new THREE.Mesh(hitRingGeoY, makeHitMat());
    hitRingY.userData = { mode: 'rotate', axis: 'Y', visual: [ringMeshY], color: 0x22c55e };
    this.rotateGizmo.add(hitRingY);
    this.hitboxes.push(hitRingY);
    this.hitRingY = hitRingY;

    // Z Ring (Blue)
    const ringGeoZ = new THREE.TorusGeometry(ringRadius, ringTube, 14, 64);
    const ringMeshZ = new THREE.Mesh(ringGeoZ, makeMat(0x3b82f6));
    this.rotateGizmo.add(ringMeshZ);
    const hitRingGeoZ = new THREE.TorusGeometry(ringRadius, 0.24, 8, 36);
    const hitRingZ = new THREE.Mesh(hitRingGeoZ, makeHitMat());
    hitRingZ.userData = { mode: 'rotate', axis: 'Z', visual: [ringMeshZ], color: 0x3b82f6 };
    this.rotateGizmo.add(hitRingZ);
    this.hitboxes.push(hitRingZ);
    this.hitRingZ = hitRingZ;

    // Outer Screen Trackball Ring (Houdini View-Plane Roll Ring)
    const trackballGeo = new THREE.TorusGeometry(1.24, 0.011, 12, 64);
    const trackballMesh = new THREE.Mesh(trackballGeo, makeMat(0x94a3b8, 0.55));
    this.rotateGizmo.add(trackballMesh);
    const hitTrackball = new THREE.Mesh(new THREE.TorusGeometry(1.24, 0.22, 8, 36), makeHitMat());
    hitTrackball.userData = { mode: 'rotate', axis: 'SCREEN', visual: [trackballMesh], color: 0x94a3b8 };
    this.rotateGizmo.add(hitTrackball);
    this.hitboxes.push(hitTrackball);
    this.trackballMesh = trackballMesh;
    this.hitTrackball = hitTrackball;

    // Center 3-Axis (XYZ) Free Trackball Rotation Sphere at origin (0, 0, 0)
    const rotCenterVisualGeo = new THREE.SphereGeometry(0.068, 16, 16);
    const rotCenterVisualMesh = new THREE.Mesh(rotCenterVisualGeo, makeMat(0xf59e0b, 0.9));
    this.rotateGizmo.add(rotCenterVisualMesh);
    const hitRotateCenter = new THREE.Mesh(new THREE.SphereGeometry(0.36, 16, 16), makeHitMat());
    hitRotateCenter.userData = {
      mode: 'rotate',
      axis: 'XYZ',
      isCenterHandle: true,
      visual: [rotCenterVisualMesh, ringMeshX, ringMeshY, ringMeshZ],
      color: 0xf59e0b
    };
    this.rotateGizmo.add(hitRotateCenter);
    this.hitboxes.push(hitRotateCenter);
    this.hitRotateCenter = hitRotateCenter;

    this.gizmoGroup.add(this.rotateGizmo);

    // ==========================================
    // 3. SCALE GIZMO (Houdini Style: Stems + Cubes + Center Uniform Scale Box)
    // ==========================================
    this.scaleGizmo = new THREE.Group();
    this.scaleGizmo.name = 'ScaleGizmo';

    // X Scale
    const sShaftGeoX = new THREE.CylinderGeometry(0.013, 0.013, 0.85, 16);
    sShaftGeoX.rotateZ(-Math.PI / 2);
    sShaftGeoX.translate(0.425, 0, 0);
    const sShaftMeshX = new THREE.Mesh(sShaftGeoX, makeMat(0xef4444));
    this.scaleGizmo.add(sShaftMeshX);
    const boxGeoX = new THREE.BoxGeometry(0.09, 0.09, 0.09);
    boxGeoX.translate(0.92, 0, 0);
    const boxMeshX = new THREE.Mesh(boxGeoX, makeMat(0xef4444));
    this.scaleGizmo.add(boxMeshX);
    const hitScaleMeshX = new THREE.Mesh(hitGeoX.clone(), makeHitMat());
    hitScaleMeshX.userData = { mode: 'scale', axis: 'X', visual: [sShaftMeshX, boxMeshX], color: 0xef4444 };
    this.scaleGizmo.add(hitScaleMeshX);
    this.hitboxes.push(hitScaleMeshX);

    // Y Scale
    const sShaftGeoY = new THREE.CylinderGeometry(0.013, 0.013, 0.85, 16);
    sShaftGeoY.translate(0, 0.425, 0);
    const sShaftMeshY = new THREE.Mesh(sShaftGeoY, makeMat(0x22c55e));
    this.scaleGizmo.add(sShaftMeshY);
    const boxGeoY = new THREE.BoxGeometry(0.09, 0.09, 0.09);
    boxGeoY.translate(0, 0.92, 0);
    const boxMeshY = new THREE.Mesh(boxGeoY, makeMat(0x22c55e));
    this.scaleGizmo.add(boxMeshY);
    const hitScaleMeshY = new THREE.Mesh(hitGeoY.clone(), makeHitMat());
    hitScaleMeshY.userData = { mode: 'scale', axis: 'Y', visual: [sShaftMeshY, boxMeshY], color: 0x22c55e };
    this.scaleGizmo.add(hitScaleMeshY);
    this.hitboxes.push(hitScaleMeshY);

    // Z Scale
    const sShaftGeoZ = new THREE.CylinderGeometry(0.013, 0.013, 0.85, 16);
    sShaftGeoZ.rotateX(Math.PI / 2);
    sShaftGeoZ.translate(0, 0, 0.425);
    const sShaftMeshZ = new THREE.Mesh(sShaftGeoZ, makeMat(0x3b82f6));
    this.scaleGizmo.add(sShaftMeshZ);
    const boxGeoZ = new THREE.BoxGeometry(0.09, 0.09, 0.09);
    boxGeoZ.translate(0, 0, 0.92);
    const boxMeshZ = new THREE.Mesh(boxGeoZ, makeMat(0x3b82f6));
    this.scaleGizmo.add(boxMeshZ);
    const hitScaleMeshZ = new THREE.Mesh(hitGeoZ.clone(), makeHitMat());
    hitScaleMeshZ.userData = { mode: 'scale', axis: 'Z', visual: [sShaftMeshZ, boxMeshZ], color: 0x3b82f6 };
    this.scaleGizmo.add(hitScaleMeshZ);
    this.hitboxes.push(hitScaleMeshZ);

    // Center 3-Axis (XYZ) Simultaneous Scale Box (White)
    const centerBoxGeo = new THREE.BoxGeometry(0.12, 0.12, 0.12);
    const centerBoxMesh = new THREE.Mesh(centerBoxGeo, makeMat(0xffffff, 0.92));
    this.scaleGizmo.add(centerBoxMesh);
    const hitCenterBox = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.36, 0.36), makeHitMat());
    hitCenterBox.userData = {
      mode: 'scale',
      axis: 'XYZ',
      isCenterHandle: true,
      visual: [centerBoxMesh, sShaftMeshX, boxMeshX, sShaftMeshY, boxMeshY, sShaftMeshZ, boxMeshZ],
      color: 0xffffff
    };
    this.scaleGizmo.add(hitCenterBox);
    this.hitboxes.push(hitCenterBox);
    this.hitCenterBox = hitCenterBox;

    this.gizmoGroup.add(this.scaleGizmo);

    this.setMode(this.mode);
  }
  setMode(mode) {
    this.clearHover();
    this.mode = mode;
    this.translateGizmo.visible = (mode === 'translate' || mode === 'select');
    this.rotateGizmo.visible = (mode === 'rotate');
    this.scaleGizmo.visible = (mode === 'scale');

    this.gizmoGroup.visible = !!this.attachedObject;
    if (this.gizmoGroup.visible) {
      this.update();
    }
    this.sceneManager.render();
  }

  attachToObject(id) {
    const prevSelId = this.sceneManager.selectedObjectId;
    if (prevSelId && prevSelId !== id) {
      this.sceneManager.app?.discardUnrecordedCameraAdjustments?.(id);
    }
    this.sceneManager.selectedObjectId = id;
    const record = this.sceneManager.sceneObjects.get(id);
    if (record && (record.data?.type === 'camera' || record.data?.type === 'camera_ref') && !this.sceneManager.app?._isInitialDefaultAttach) {
      this.sceneManager.lastSelectedCameraId = id;
      if (!this.sceneManager.activeCameraId || !this.sceneManager.sceneObjects.has(this.sceneManager.activeCameraId)) {
        this.sceneManager.activeCameraId = id;
        this.sceneManager.directorCamera = record.mesh;
        this.sceneManager.directorCameraHelper = record.helper;
      }
    }
    if (this.sceneManager.updateTrajectoryCurvesSelectionState) {
      this.sceneManager.updateTrajectoryCurvesSelectionState();
    }

    if (record && (record.rig || record.mesh)) {
      this.attachedObject = record.rig || record.mesh;
      this.attachedObject.getWorldPosition(this.gizmoGroup.position);
      this.gizmoGroup.visible = true;
      this.setMode(this.mode);
      this.update();
    } else {
      this.attachedObject = null;
      this.gizmoGroup.visible = false;
    }

    for (const cb of this.onSelectCallbacks) {
      cb(id, record);
    }
    this.sceneManager.render();
  }

  attachToTarget(targetObj, id = null) {
    if (!targetObj) {
      this.detach();
      return;
    }
    this.attachedObject = targetObj;
    if (id) this.sceneManager.selectedObjectId = id;
    this.attachedObject.getWorldPosition(this.gizmoGroup.position);
    this.gizmoGroup.visible = true;
    this.setMode(this.mode);
    this.update();
    this.sceneManager.render();
  }

  detach() {
    if (this.sceneManager.selectedObjectId) {
      this.sceneManager.app?.discardUnrecordedCameraAdjustments?.(null);
    }
    this.sceneManager.selectedObjectId = null;
    if (this.sceneManager.updateTrajectoryCurvesSelectionState) {
      this.sceneManager.updateTrajectoryCurvesSelectionState();
    }
    this.attachedObject = null;
    this.gizmoGroup.visible = false;
    for (const cb of this.onSelectCallbacks) {
      cb(null, null);
    }
    this.sceneManager.render();
  }

  isTrajectoryEntity(rec) {
    const t = rec?.data?.type;
    return t === 'camera_trajectory_curve' || t === 'trajectory_control_point' || t === 'trajectory_tangent_handle';
  }

  isSelfActiveDirectorCamera(overrideViewMode = null, overrideCamera = null) {
    const viewMode = overrideViewMode || this.sceneManager.getActiveViewMode?.() || this.sceneManager.activeCameraMode;
    if (viewMode !== 'director') return false;
    const paneCam = overrideCamera || this.sceneManager.getActiveCamera();
    if (!paneCam || !this.attachedObject) return false;
    if (this.attachedObject === paneCam) return true;
    return false;
  }

  update(overrideCamera = null, overrideViewMode = null) {
    if (!this.attachedObject) {
      this.gizmoGroup.visible = false;
      return;
    }
    const viewMode = overrideViewMode || this.sceneManager.getActiveViewMode?.() || this.sceneManager.activeCameraMode;
    const camera = overrideCamera || this.sceneManager.getActiveCamera();
    if (this.isSelfActiveDirectorCamera(viewMode, camera)) {
      this.gizmoGroup.visible = false;
      return;
    }
    this.gizmoGroup.visible = true;
    this.attachedObject.updateMatrixWorld?.(true);
    this.attachedObject.getWorldPosition(this.gizmoGroup.position);

    const selRec = this.sceneManager.selectedObjectId ? this.sceneManager.sceneObjects.get(this.sceneManager.selectedObjectId) : null;
    if (this.coordSpace === 'local' && !this.isTrajectoryEntity(selRec)) {
      const objQuat = new this.THREE.Quaternion();
      this.attachedObject.getWorldQuaternion(objQuat);
      this.translateGizmo.quaternion.copy(objQuat);
    } else {
      this.translateGizmo.quaternion.identity();
    }

    camera.updateMatrixWorld?.(true);
    const camWorldPos = new this.THREE.Vector3();
    const camWorldQuat = new this.THREE.Quaternion();
    camera.getWorldPosition(camWorldPos);
    camera.getWorldQuaternion(camWorldQuat);

    let dist = camWorldPos.distanceTo(this.gizmoGroup.position);

    // In Director Cam mode, if a trajectory curve/point/handle OR another selected camera sits right at the viewing camera eye (dist < 0.45),
    // project the Gizmo 1.6m in front of the lens so its X/Y/Z handles are clearly visible & draggable!
    const isOtherCamSelected = (selRec?.data?.type === 'camera' || selRec?.data?.type === 'camera_ref') && this.attachedObject !== camera;
    if (viewMode === 'director' && (this.isTrajectoryEntity(selRec) || isOtherCamSelected)) {
      const camForward = new this.THREE.Vector3(0, 0, -1).applyQuaternion(camWorldQuat).normalize();
      const toGizmo = this.gizmoGroup.position.clone().sub(camWorldPos);
      const forwardDot = toGizmo.dot(camForward);
      if (this.isTrajectoryEntity(selRec) && (dist < 0.45 || forwardDot < 0.15)) {
        if (this.isTransforming && this.startGizmoWorldPos && this.startWorldPos) {
          const curW = new this.THREE.Vector3();
          this.attachedObject.getWorldPosition(curW);
          this.gizmoGroup.position.copy(this.startGizmoWorldPos).add(curW.sub(this.startWorldPos));
          dist = Math.max(0.45, camWorldPos.distanceTo(this.gizmoGroup.position));
        } else {
          this.gizmoGroup.position.copy(camWorldPos).add(camForward.multiplyScalar(1.6));
          dist = 1.6;
        }
      } else if (isOtherCamSelected && dist < 0.45) {
        this.gizmoGroup.position.copy(camWorldPos).add(camForward.multiplyScalar(1.6));
        dist = 1.6;
      }
    }

    // Houdini Gizmo Scaling (大小设置为 0.33)
    let factor = 1.0;
    if (camera.isPerspectiveCamera) {
      factor = dist * Math.tan((camera.fov / 2) * Math.PI / 180) * 0.33;
    } else if (camera.isOrthographicCamera) {
      const orthoHalfH = Math.abs(camera.top - camera.bottom) * 0.5;
      factor = Math.max(0.04, orthoHalfH * 0.28);
    } else {
      factor = Math.max(0.04, dist * 0.072);
    }
    if (this.attachedObject && this.attachedObject.isBone) {
      factor *= 0.65;
    } else if (this.isTrajectoryEntity(selRec)) {
      factor *= 0.62;
    }
    factor = Math.max(0.04, factor);
    this.gizmoGroup.scale.set(factor, factor, factor);

    if (this.trackballMesh && this.rotateGizmo.visible) {
      this.trackballMesh.quaternion.copy(camWorldQuat);
      if (this.hitTrackball) {
        this.hitTrackball.quaternion.copy(camWorldQuat);
      }
    }

    this.gizmoGroup.updateMatrixWorld(true);
  }

  getNDC(clientX, clientY) {
    if (this.sceneManager.getPaneAtClientXY) {
      return this.sceneManager.getPaneAtClientXY(clientX, clientY).ndc;
    }
    const rect = this.sceneManager.canvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * 2 - 1;
    const y = -((clientY - rect.top) / rect.height) * 2 + 1;
    return new this.THREE.Vector2(x, y);
  }

  checkGizmoHit(clientX, clientY) {
    const paneInfo = this.sceneManager.getPaneAtClientXY ? this.sceneManager.getPaneAtClientXY(clientX, clientY) : null;
    const viewMode = paneInfo?.view || this.sceneManager.activeCameraMode;
    const camera = paneInfo?.camera || this.sceneManager.getActiveCamera();
    if (!this.attachedObject || this.isSelfActiveDirectorCamera(viewMode, camera) || !this.gizmoGroup.visible) {
      return null;
    }
    this.update(camera, viewMode);

    const ndc = paneInfo ? paneInfo.ndc : this.getNDC(clientX, clientY);
    this.raycaster.setFromCamera(ndc, camera);

    const targetMode = (this.mode === 'select') ? 'translate' : this.mode;
    const activeHitboxes = this.hitboxes.filter(h => h.userData.mode === targetMode);
    const hits = this.raycaster.intersectObjects(activeHitboxes, false);
    if (hits.length === 0) return null;
    const centerHit = hits.find(h => h.object?.userData?.isCenterHandle);
    return centerHit ? centerHit.object : hits[0].object;
  }

  startTransform(hit, clientX, clientY) {
    if (!this.attachedObject) return;

    this.isTransforming = true;
    this.activeAxis = hit.userData.axis;
    this.activeMode = hit.userData.mode;

    const THREE = this.THREE;
    const paneInfo = this.sceneManager.getPaneAtClientXY ? this.sceneManager.getPaneAtClientXY(clientX, clientY) : null;
    this.transformCamera = paneInfo?.camera || this.sceneManager.getActiveCamera();
    this.transformViewMode = paneInfo?.view || this.sceneManager.activeCameraMode;
    const camera = this.transformCamera;
    this.update(camera, this.transformViewMode);

    const selId = this.sceneManager.selectedObjectId;
    const selRec = selId ? this.sceneManager.sceneObjects.get(selId) : null;
    if (selRec && (selRec.data?.type === 'camera' || selRec.data?.type === 'camera_ref')) {
      this.sceneManager.cameraController?.captureNavStartState?.(selId);
    }
    if (selRec?.data?.type === 'trajectory_control_point') {
      // Ensure tangent handles are initialized from current geometry before rotating/scaling a control point
      if (selRec.data.parentId) {
        this.sceneManager.rebuildTrajectoryCurveGeometry?.(selRec.data.parentId);
      }
      this.startCpHandleIn = [...(selRec.data.handleIn || [0, 0, 0])];
      this.startCpHandleOut = [...(selRec.data.handleOut || [0, 0, 0])];
      this.attachedObject.rotation.set(0, 0, 0);
      this.attachedObject.scale.set(1, 1, 1);
    }

    if (selRec && (selRec.data?.type === 'camera' || selRec.data?.type === 'camera_ref') && selRec.mesh) {
      const curMeshPos = [selRec.mesh.position.x, selRec.mesh.position.y, selRec.mesh.position.z];
      const curMeshRot = [
        selRec.mesh.rotation.x * 180 / Math.PI,
        selRec.mesh.rotation.y * 180 / Math.PI,
        selRec.mesh.rotation.z * 180 / Math.PI
      ];
      const bsp = selRec.baseStagingPose || selRec.basePose || selRec.data?.baseStagingPose || {
        pos: [...(selRec.data?.pos || curMeshPos)],
        rot: [...(selRec.data?.rot || curMeshRot)]
      };
      selRec._mouseDragBaseline = {
        startMeshPos: [...curMeshPos],
        startMeshRot: [...curMeshRot],
        startBasePos: [...(bsp.pos || curMeshPos)],
        startBaseRot: [...(bsp.rot || curMeshRot)]
      };
    }

    this.startPos = this.attachedObject.position.clone();
    this.startWorldPos = new THREE.Vector3();
    this.attachedObject.getWorldPosition(this.startWorldPos);
    this.startGizmoWorldPos = this.gizmoGroup.position.clone();
    this.startRot = this.attachedObject.rotation.clone();
    this.startScale = this.attachedObject.scale.clone();
    this.startBottomWorldY = null;
    if (this.activeMode === 'scale' && this.scaleFromBottom && !this.isTrajectoryEntity(selRec)) {
      try {
        this.attachedObject.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(this.attachedObject);
        if (!box.isEmpty() && isFinite(box.min.y)) {
          this.startBottomWorldY = box.min.y;
        }
      } catch (e) {}
    }
    this.startClientX = clientX;
    this.startClientY = clientY;

    const camWorldPos = new THREE.Vector3();
    camera.getWorldPosition(camWorldPos);
    const planeOrigin = this.startGizmoWorldPos || this.startWorldPos;

    // Build transformation plane through planeOrigin (supports both Perspective and Orthographic cameras)
    let camDir;
    if (camera.isOrthographicCamera) {
      const camQuat = new THREE.Quaternion();
      camera.getWorldQuaternion(camQuat);
      camDir = new THREE.Vector3(0, 0, 1).applyQuaternion(camQuat).normalize();
    } else {
      camDir = camWorldPos.clone().sub(planeOrigin);
      if (camDir.lengthSq() < 1e-6) {
        camDir.set(0, 0, 1);
      } else {
        camDir.normalize();
      }
    }
    const normal = new THREE.Vector3();

    if (this.activeMode === 'translate') {
      if (this.activeAxis === 'X') {
        normal.crossVectors(new THREE.Vector3(1, 0, 0), camDir).cross(new THREE.Vector3(1, 0, 0)).normalize();
        if (normal.lengthSq() < 0.001) normal.set(0, 1, 0);
      } else if (this.activeAxis === 'Y') {
        normal.crossVectors(new THREE.Vector3(0, 1, 0), camDir).cross(new THREE.Vector3(0, 1, 0)).normalize();
        if (normal.lengthSq() < 0.001) normal.set(0, 0, 1);
      } else if (this.activeAxis === 'Z') {
        normal.crossVectors(new THREE.Vector3(0, 0, 1), camDir).cross(new THREE.Vector3(0, 0, 1)).normalize();
        if (normal.lengthSq() < 0.001) normal.set(0, 1, 0);
      } else if (this.activeAxis === 'XZ') {
        normal.set(0, 1, 0);
      } else if (this.activeAxis === 'XY') {
        normal.set(0, 0, 1);
      } else if (this.activeAxis === 'YZ') {
        normal.set(1, 0, 0);
      } else if (this.activeAxis === 'SCREEN' || this.activeAxis === 'XYZ') {
        normal.copy(camDir);
      }
    } else if (this.activeMode === 'rotate') {
      this.startQuat = this.attachedObject.quaternion.clone();
      if (this.activeAxis === 'X') normal.set(1, 0, 0);
      else if (this.activeAxis === 'Y') normal.set(0, 1, 0);
      else if (this.activeAxis === 'Z') normal.set(0, 0, 1);
      else normal.copy(camDir);
    } else if (this.activeMode === 'scale') {
      normal.copy(camDir);
    }

    this.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, planeOrigin);

    const ndc = this.getNDC(clientX, clientY);
    this.raycaster.setFromCamera(ndc, camera);
    this.startPlanePoint = new THREE.Vector3();
    const hitP = this.raycaster.ray.intersectPlane(this.plane, this.startPlanePoint);
    if (!hitP) {
      this.startPlanePoint.copy(planeOrigin);
    }
  }

  dragTransform(clientX, clientY) {
    if (!this.isTransforming || !this.attachedObject || !this.plane) return;

    const THREE = this.THREE;
    const camera = this.transformCamera || this.sceneManager.getActiveCamera();
    const ndc = this.getNDC(clientX, clientY);
    this.raycaster.setFromCamera(ndc, camera);

    const currentPoint = new THREE.Vector3();
    const hit = this.raycaster.ray.intersectPlane(this.plane, currentPoint);
    if (!hit) return;

    const offset = currentPoint.clone().sub(this.startPlanePoint);

    if (this.activeMode === 'translate') {
      const worldDelta = new THREE.Vector3();
      if (this.activeAxis === 'X') {
        worldDelta.set(offset.dot(new THREE.Vector3(1, 0, 0)), 0, 0);
      } else if (this.activeAxis === 'Y') {
        worldDelta.set(0, offset.dot(new THREE.Vector3(0, 1, 0)), 0);
      } else if (this.activeAxis === 'Z') {
        worldDelta.set(0, 0, offset.dot(new THREE.Vector3(0, 0, 1)));
      } else if (this.activeAxis === 'XZ') {
        worldDelta.set(offset.x, 0, offset.z);
      } else if (this.activeAxis === 'XY') {
        worldDelta.set(offset.x, offset.y, 0);
      } else if (this.activeAxis === 'YZ') {
        worldDelta.set(0, offset.y, offset.z);
      } else if (this.activeAxis === 'SCREEN' || this.activeAxis === 'XYZ') {
        worldDelta.copy(offset);
      }

      if (this.coordSpace === 'local' && ['X', 'Y', 'Z'].includes(this.activeAxis)) {
        const objQuat = new THREE.Quaternion();
        this.attachedObject.getWorldQuaternion(objQuat);
        const axisVec = new THREE.Vector3(
          this.activeAxis === 'X' ? 1 : 0,
          this.activeAxis === 'Y' ? 1 : 0,
          this.activeAxis === 'Z' ? 1 : 0
        ).applyQuaternion(objQuat).normalize();
        let d = offset.dot(axisVec);
        if (this.snappingEnabled) {
          d = Math.round(d / this.snapTranslateStep) * this.snapTranslateStep;
        }
        worldDelta.copy(axisVec).multiplyScalar(d);
      } else if (this.snappingEnabled) {
        worldDelta.x = Math.round(worldDelta.x / this.snapTranslateStep) * this.snapTranslateStep;
        worldDelta.y = Math.round(worldDelta.y / this.snapTranslateStep) * this.snapTranslateStep;
        worldDelta.z = Math.round(worldDelta.z / this.snapTranslateStep) * this.snapTranslateStep;
      }

      if (this.attachedObject.parent && this.attachedObject.parent !== this.sceneManager.scene) {
        this.attachedObject.parent.updateMatrixWorld(true);
        const targetWorld = (this.startWorldPos || this.startPos).clone().add(worldDelta);
        const targetLocal = this.attachedObject.parent.worldToLocal(targetWorld);
        this.attachedObject.position.copy(targetLocal);
      } else {
        this.attachedObject.position.copy(this.startPos).add(worldDelta);
      }
    } else if (this.activeMode === 'rotate') {
      const mouseDeltaX = clientX - (this.startClientX || clientX);
      const mouseDeltaY = clientY - (this.startClientY || clientY);
      const rotSpeed = 0.012; // rad/px (~0.69 deg/px)

      const snapAngle = (ang) => this.snappingEnabled ? Math.round(ang / this.snapRotateRad) * this.snapRotateRad : ang;
      if (this.activeAxis === 'XYZ') {
        // 3D Trackball free 3-axis rotation around camera Right and Up axes simultaneously
        const camQuat = new THREE.Quaternion();
        camera.getWorldQuaternion(camQuat);
        const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(camQuat).normalize();
        const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camQuat).normalize();
        const camFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camQuat).normalize();
        const qYaw = new THREE.Quaternion().setFromAxisAngle(camUp, snapAngle(mouseDeltaX * rotSpeed));
        const qPitch = new THREE.Quaternion().setFromAxisAngle(camRight, snapAngle(mouseDeltaY * rotSpeed));
        const qRoll = new THREE.Quaternion().setFromAxisAngle(camFwd, snapAngle((mouseDeltaX - mouseDeltaY) * rotSpeed * 0.35));
        const nextQuat = (this.startQuat || new THREE.Quaternion().setFromEuler(this.startRot)).clone();
        nextQuat.premultiply(qYaw).premultiply(qPitch).premultiply(qRoll);
        this.attachedObject.rotation.setFromQuaternion(nextQuat, this.startRot.order || 'XYZ');
      } else if (this.activeAxis === 'Y') {
        this.attachedObject.rotation.y = this.startRot.y + snapAngle(mouseDeltaX * rotSpeed);
      } else if (this.activeAxis === 'X') {
        this.attachedObject.rotation.x = this.startRot.x + snapAngle(mouseDeltaY * rotSpeed);
      } else if (this.activeAxis === 'Z' || this.activeAxis === 'SCREEN') {
        const refOrigin = this.startGizmoWorldPos || this.startWorldPos || this.startPos;
        const v0 = this.startPlanePoint.clone().sub(refOrigin);
        const v1 = currentPoint.clone().sub(refOrigin);
        const angle = snapAngle(Math.atan2(v1.y, v1.x) - Math.atan2(v0.y, v0.x));
        this.attachedObject.rotation.z = this.startRot.z + angle;
      }

      // If rotating a trajectory_control_point, rotate its Bezier tangent handles (handleIn & handleOut) in 3D!
      const selRec = this.sceneManager.selectedObjectId ? this.sceneManager.sceneObjects.get(this.sceneManager.selectedObjectId) : null;
      if (selRec?.data?.type === 'trajectory_control_point' && this.startCpHandleIn && this.startCpHandleOut) {
        selRec.data.autoSmoothHandles = false;
        const qRot = new THREE.Quaternion().setFromEuler(this.attachedObject.rotation);
        const vIn = new THREE.Vector3(this.startCpHandleIn[0], this.startCpHandleIn[1], this.startCpHandleIn[2]).applyQuaternion(qRot);
        const vOut = new THREE.Vector3(this.startCpHandleOut[0], this.startCpHandleOut[1], this.startCpHandleOut[2]).applyQuaternion(qRot);
        selRec.data.handleIn = [parseFloat(vIn.x.toFixed(3)), parseFloat(vIn.y.toFixed(3)), parseFloat(vIn.z.toFixed(3))];
        selRec.data.handleOut = [parseFloat(vOut.x.toFixed(3)), parseFloat(vOut.y.toFixed(3)), parseFloat(vOut.z.toFixed(3))];
      }
    } else if (this.activeMode === 'scale') {
      const mouseDeltaX = clientX - (this.startClientX || clientX);
      const mouseDeltaY = clientY - (this.startClientY || clientY);
      if (this.activeAxis === 'XYZ') {
        // Simultaneous uniform 3-axis (X, Y, Z) scale at object center
        let factor = Math.max(0.05, 1 + (mouseDeltaX - mouseDeltaY) * 0.008);
        if (this.snappingEnabled) {
          factor = Math.max(0.05, Math.round(factor / this.snapScaleStep) * this.snapScaleStep);
        }
        this.attachedObject.scale.copy(this.startScale).multiplyScalar(factor);
      } else if (this.activeAxis === 'X') {
        const d = offset.dot(new THREE.Vector3(1, 0, 0));
        const factor = Math.max(0.05, 1 + d * 0.45);
        this.attachedObject.scale.x = this.startScale.x * factor;
      } else if (this.activeAxis === 'Y') {
        const d = offset.dot(new THREE.Vector3(0, 1, 0));
        const factor = Math.max(0.05, 1 + d * 0.45);
        this.attachedObject.scale.y = this.startScale.y * factor;
      } else if (this.activeAxis === 'Z') {
        const d = offset.dot(new THREE.Vector3(0, 0, 1));
        const factor = Math.max(0.05, 1 + d * 0.45);
        this.attachedObject.scale.z = this.startScale.z * factor;
      }

      // If scaling a trajectory_control_point, scale the length of its Bezier tangent handles (handleIn & handleOut)!
      const selRec = this.sceneManager.selectedObjectId ? this.sceneManager.sceneObjects.get(this.sceneManager.selectedObjectId) : null;
      if (this.scaleFromBottom && this.startBottomWorldY !== null && !this.isTrajectoryEntity(selRec) && selRec?.data?.type !== 'camera' && selRec?.data?.type !== 'camera_ref') {
        try {
          this.attachedObject.position.y = this.startPos.y;
          this.attachedObject.updateMatrixWorld(true);
          const curBox = new THREE.Box3().setFromObject(this.attachedObject);
          if (!curBox.isEmpty() && isFinite(curBox.min.y)) {
            const deltaY = this.startBottomWorldY - curBox.min.y;
            if (this.attachedObject.parent && this.attachedObject.parent !== this.sceneManager.scene) {
              const wPos = new THREE.Vector3();
              this.attachedObject.getWorldPosition(wPos);
              wPos.y += deltaY;
              this.attachedObject.parent.updateMatrixWorld(true);
              this.attachedObject.position.copy(this.attachedObject.parent.worldToLocal(wPos));
            } else {
              this.attachedObject.position.y += deltaY;
            }
            this.attachedObject.updateMatrixWorld(true);
          }
        } catch (e) {}
      }
      if (selRec?.data?.type === 'trajectory_control_point' && this.startCpHandleIn && this.startCpHandleOut) {
        selRec.data.autoSmoothHandles = false;
        const sx = this.attachedObject.scale.x;
        const sy = this.attachedObject.scale.y;
        const sz = this.attachedObject.scale.z;
        selRec.data.handleIn = [
          parseFloat((this.startCpHandleIn[0] * sx).toFixed(3)),
          parseFloat((this.startCpHandleIn[1] * sy).toFixed(3)),
          parseFloat((this.startCpHandleIn[2] * sz).toFixed(3))
        ];
        selRec.data.handleOut = [
          parseFloat((this.startCpHandleOut[0] * sx).toFixed(3)),
          parseFloat((this.startCpHandleOut[1] * sy).toFixed(3)),
          parseFloat((this.startCpHandleOut[2] * sz).toFixed(3))
        ];
        this.attachedObject.scale.set(1, 1, 1);
      }
    }

    this.update();

    this.syncTransformToData();
    if (this.onTransforming) this.onTransforming();
    this.sceneManager.render();
  }

  endTransform() {
    if (!this.isTransforming) return;
    this.isTransforming = false;
    this.activeAxis = null;
    this.activeMode = null;
    this.commitTransform();
    if (this.onTransformComplete) {
      this.onTransformComplete();
    }
    this.sceneManager.render();
  }

  hoverTest(clientX, clientY) {
    const paneInfo = this.sceneManager.getPaneAtClientXY ? this.sceneManager.getPaneAtClientXY(clientX, clientY) : null;
    const viewMode = paneInfo?.view || this.sceneManager.activeCameraMode;
    const camera = paneInfo?.camera || this.sceneManager.getActiveCamera();
    if (!this.attachedObject || this.isSelfActiveDirectorCamera(viewMode, camera) || this.mode === 'select' || !this.gizmoGroup.visible) {
      this.clearHover();
      return false;
    }
    this.update(camera, viewMode);

    const ndc = paneInfo ? paneInfo.ndc : this.getNDC(clientX, clientY);
    this.raycaster.setFromCamera(ndc, camera);

    const activeHitboxes = this.hitboxes.filter(h => h.userData.mode === this.mode);
    const hits = this.raycaster.intersectObjects(activeHitboxes, false);

    if (hits.length > 0) {
      const centerHit = hits.find(h => h.object?.userData?.isCenterHandle);
      const hit = centerHit ? centerHit.object : hits[0].object;
      if (this.hoveredHandle !== hit) {
        this.clearHover();
        this.hoveredHandle = hit;
        if (hit.userData.visual) {
          for (const v of hit.userData.visual) {
            v.material.color.setHex(0xffea00);
          }
        }
        this.sceneManager.render();
      }
      return true;
    } else {
      if (this.hoveredHandle) {
        this.clearHover();
        this.sceneManager.render();
      }
      return false;
    }
  }

  clearHover() {
    if (this.hoveredHandle) {
      if (this.hoveredHandle.userData.visual) {
        for (const v of this.hoveredHandle.userData.visual) {
          const origCol = v.material?.userData?.origColor !== undefined
            ? v.material.userData.origColor
            : this.hoveredHandle.userData.color;
          v.material.color.setHex(origCol);
        }
      }
      this.hoveredHandle = null;
    }
  }

  syncTransformToData() {
    const selId = this.sceneManager.selectedObjectId;
    if (!selId) return;
    const rec = this.sceneManager.sceneObjects.get(selId);
    if (!rec) return;

    const targetObj = rec.rig || rec.mesh;
    rec.data.pos = [targetObj.position.x, targetObj.position.y, targetObj.position.z];
    rec.data.rot = [
      targetObj.rotation.x * 180 / Math.PI,
      targetObj.rotation.y * 180 / Math.PI,
      targetObj.rotation.z * 180 / Math.PI
    ];
    rec.data.scale = [targetObj.scale.x, targetObj.scale.y, targetObj.scale.z];
    if (rec.data.type === 'group' || rec.isFbxImported) {
      rec.data.userTransformedGroup = true;
    }

    if (this.isTrajectoryEntity(rec)) {
      this.sceneManager.app?.onTrajectoryCurveOrPointTransformed?.(selId);
    }

    if (rec.helper) {
      rec.helper.update();
    }
  }

  commitTransform(forceRecordKey = false) {
    let selId = this.sceneManager.selectedObjectId;
    if (!selId && forceRecordKey && this.sceneManager.activeCameraMode === 'director') {
      selId = this.sceneManager.activeCameraId || 'director_cam_1';
    } else if (forceRecordKey && this.sceneManager.activeCameraMode === 'director') {
      const actCamId = this.sceneManager.activeCameraId || 'director_cam_1';
      const actCamRec = this.sceneManager.sceneObjects.get(actCamId);
      if (actCamRec && actCamRec._hasUnrecordedMouseAdjustment) {
        selId = actCamId;
      }
    }
    if (!selId) return;
    const rec = this.sceneManager.sceneObjects.get(selId);
    if (!rec) return;

    if (selId === this.sceneManager.selectedObjectId) {
      this.syncTransformToData();
    }

    if (this.isTrajectoryEntity(rec)) {
      this.sceneManager.app?.onTrajectoryCurveOrPointTransformed?.(selId, true);
      return;
    }

    const shouldRecord = forceRecordKey || this.engine.autoKey;
    if (!shouldRecord && (rec.data.type === 'camera' || rec.data.type === 'camera_ref')) {
      if (this.sceneManager.app?.applyCameraPoseEdit) {
        this.sceneManager.app.applyCameraPoseEdit(selId, rec.data.pos, rec.data.rot, rec.data.scale);
      } else {
        this.sceneManager.app?.syncCameraBasePoseFromTransform?.(selId);
        this.sceneManager.app?.recomputeCameraComposite?.(selId);
      }
      return;
    }

    if (!shouldRecord) return;

    const targetObj = rec.rig || rec.mesh;
    const frame = this.engine.currentFrame;
    const posVal = (rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose?.pos)
      ? [...rec._unrecordedPose.pos]
      : [targetObj.position.x, targetObj.position.y, targetObj.position.z];
    const rotVal = (rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose?.rot)
      ? [...rec._unrecordedPose.rot]
      : [
          targetObj.rotation.x * 180 / Math.PI,
          targetObj.rotation.y * 180 / Math.PI,
          targetObj.rotation.z * 180 / Math.PI
        ];
    const scaleVal = (rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose?.scale)
      ? [...rec._unrecordedPose.scale]
      : [targetObj.scale.x, targetObj.scale.y, targetObj.scale.z];

    if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
      if (this.sceneManager.app?.recordCameraKeyframeAtFrame) {
        this.sceneManager.app.recordCameraKeyframeAtFrame(selId, frame, posVal, rotVal, scaleVal);
      }
      return;
    }

    this.engine.setKeyframe(rec.data, 'position', posVal, frame);
    this.engine.setKeyframe(rec.data, 'rotation', rotVal, frame);
    this.engine.setKeyframe(rec.data, 'scale', scaleVal, frame);
  }

  captureCurrentTransformKeyframe() {
    this.commitTransform(true);
  }
}
