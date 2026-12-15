/* RT 3D VP Studio v0.5.8.8 */
class TrackManagerModule {
  recomputeCameraComposite(camId = null) {
    const targetCamId = camId || this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(targetCamId);
    if (!camRec || !camRec.data) return;

    const totalFrames = this.engine.totalFrames || 120;
    const isOverride = !!this.cameraControlOverride;
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;

    // 1. Foundation Layer: Original Keyframe Motion (if animated camera) OR Base Pose (if static camera)
    const hasOrigAnim = this.hasOriginalAnimation(camRec);
    const origKfs = hasOrigAnim ? camRec.data.originalKeyframes : null;
    if (!hasOrigAnim) {
      camRec.data.keyframes = {};
    }
    const home = this.getStackedBasePose(camRec);

    const pBase = [...home.pos];
    const rBase = [...home.rot];
    const fovBase = home.fov || 50;

    // 2. Motion Script Keyframes Layer (运镜脚本 & 3D Bezier Trajectory Curve)
    const motionKfs = camRec.data.motionKeyframes;

    // 3. Applied Camera Controls (from Camera Shots)
    const appliedCCList = Array.isArray(camRec.data.appliedCameraControls)
      ? camRec.data.appliedCameraControls.filter(Boolean)
      : [];
    const shotsForCam = (this.cameraShots || []).filter(s => {
      if (!s || s.enabled === false) return false;
      const r = this.syncShotCameraMetadata?.(s);
      return r?.data?.id === targetCamId || s.cameraId === targetCamId;
    });
    const hasShotDrivenMotion = shotsForCam.some(s =>
      (Array.isArray(s.appliedPorts) && s.appliedPorts.length > 0) ||
      (Array.isArray(s.embeddedControlPackets) && s.embeddedControlPackets.length > 0) ||
      (s.scaleConfig && s.scaleConfig.enabled) ||
      (Array.isArray(s.mixLinks) && s.mixLinks.length > 0) ||
      !!s.mixGroupId
    );

    const hasAnyMotion = hasOrigAnim || (motionKfs && !isOverride) || appliedCCList.length > 0 || hasShotDrivenMotion;
    if (!hasAnyMotion) {
      camRec.data.keyframes = {};
      camRec.data.denseCurves = {};
      camRec.data.trajectory = [];
      if (camRec.mesh) {
        const rotOrder = camRec.data.rotationOrder || camRec.mesh.rotation.order || 'YXZ';
        camRec.mesh.position.set(pBase[0], pBase[1], pBase[2]);
        camRec.mesh.rotation.order = rotOrder;
        camRec.mesh.rotation.set(
          rBase[0] * Math.PI / 180,
          rBase[1] * Math.PI / 180,
          rBase[2] * Math.PI / 180,
          rotOrder
        );
        camRec.mesh.fov = fovBase;
        camRec.mesh.updateProjectionMatrix();
        camRec.mesh.updateMatrixWorld(true);
        camRec.data.pos = [...pBase];
        camRec.data.rot = [...rBase];
        camRec.data.fov = fovBase;
        if (camRec.helper) camRec.helper.update();
      }
      if (this.curveEditor) {
        this.curveEditor.ensureCameraTab(targetCamId);
        this.curveEditor.draw();
      }
      this.sceneManager.clearCameraTrajectory(targetCamId);
      this.updateInspectorTransformsOnly();
      this.sceneManager.render();
      return;
    }

    // Dense curve buffers for composition
    const compPosKfs = [];
    const compRotKfs = [];
    const compFovKfs = [];
    const denseCurves = {
      position_x: [], position_y: [], position_z: [],
      rotation_x: [], rotation_y: [], rotation_z: [],
      fov: []
    };
    const trajectory = [];

    const mOriginPos = motionKfs?.originPos || (motionKfs?.position?.[0]?.value) || pBase;
    const mOriginRot = motionKfs?.originRot || (motionKfs?.rotation?.[0]?.value) || rBase;
    const mOriginFov = motionKfs?.originFov !== undefined ? motionKfs.originFov : ((motionKfs?.fov?.[0]?.value) || fovBase);

    const offX = parseFloat(camRec.data.framingOffsetX) || 0;
    const offY = parseFloat(camRec.data.framingOffsetY) || 0;
    const dutch = parseFloat(camRec.data.dutchAngle) || 0;
    const sb = camRec.data.shotBlockOffset;

    for (let f = 0; f < totalFrames; f++) {
      let px = pBase[0];
      let py = pBase[1];
      let pz = pBase[2];
      let rx = rBase[0];
      let ry = rBase[1];
      let rz = rBase[2];
      let fov = fovBase;

      // Layer 1: Original Keyframe Motion (for animated cameras, supporting independent per-channel curves)
      if (hasOrigAnim && origKfs) {
        if (origKfs.position && origKfs.position.length > 0) {
          const op = this.engine.interpolateVector3(origKfs.position, f, pBase);
          px = op[0];
          py = op[1];
          pz = op[2];
        }
        if (Array.isArray(origKfs.position_x) && origKfs.position_x.length > 0) {
          px = this.engine.interpolateScalar(origKfs.position_x, f, px);
        }
        if (Array.isArray(origKfs.position_y) && origKfs.position_y.length > 0) {
          py = this.engine.interpolateScalar(origKfs.position_y, f, py);
        }
        if (Array.isArray(origKfs.position_z) && origKfs.position_z.length > 0) {
          pz = this.engine.interpolateScalar(origKfs.position_z, f, pz);
        }
        if (origKfs.rotation && origKfs.rotation.length > 0) {
          const orot = this.engine.interpolateVector3(origKfs.rotation, f, rBase);
          rx = orot[0] + offY;
          ry = orot[1] - offX;
          rz = orot[2] + dutch;
        }
        if (Array.isArray(origKfs.rotation_x) && origKfs.rotation_x.length > 0) {
          rx = this.engine.interpolateScalar(origKfs.rotation_x, f, rBase[0]) + offY;
        }
        if (Array.isArray(origKfs.rotation_y) && origKfs.rotation_y.length > 0) {
          ry = this.engine.interpolateScalar(origKfs.rotation_y, f, rBase[1]) - offX;
        }
        if (Array.isArray(origKfs.rotation_z) && origKfs.rotation_z.length > 0) {
          rz = this.engine.interpolateScalar(origKfs.rotation_z, f, rBase[2]) + dutch;
        }
        if (origKfs.fov && origKfs.fov.length > 0) {
          fov = this.engine.interpolateScalar(origKfs.fov, f, fovBase);
        }
        if (sb && Array.isArray(sb.localPos) && THREE) {
          const euler = new THREE.Euler(rx * Math.PI / 180, ry * Math.PI / 180, rz * Math.PI / 180, 'YXZ');
          const q = new THREE.Quaternion().setFromEuler(euler);
          const vR = new THREE.Vector3(1, 0, 0).applyQuaternion(q).normalize();
          const vU = new THREE.Vector3(0, 1, 0).applyQuaternion(q).normalize();
          const vF = new THREE.Vector3(0, 0, -1).applyQuaternion(q).normalize();
          const deltaSb = new THREE.Vector3()
            .add(vR.multiplyScalar(sb.localPos[0] || 0))
            .add(vU.multiplyScalar(sb.localPos[1] || 0))
            .add(vF.multiplyScalar(sb.localPos[2] || 0));
          const localSb = this.worldDeltaToCameraLocal(camRec, [deltaSb.x, deltaSb.y, deltaSb.z]);
          px += localSb[0];
          py += localSb[1];
          pz += localSb[2];
        }
      }

      // Layer 2: Motion Script / 3D Bezier Trajectory Curve (if not overridden by camera_control)
      if (!isOverride && motionKfs) {
        const boundCurveRec = this.sceneManager?.findTrajectoryCurveRecord?.(targetCamId);
        const isBoundToPathCurve = !!(boundCurveRec && (boundCurveRec.data?.targetObjectId === targetCamId || boundCurveRec.data?.targetCameraId === targetCamId));
        if (isBoundToPathCurve) {
          if (motionKfs.position && motionKfs.position.length > 0) {
            const mPosWorld = this.engine.interpolateVector3(motionKfs.position, f, mOriginPos);
            if (camRec.mesh && camRec.mesh.parent && camRec.mesh.parent !== this.sceneManager.scene && THREE) {
              camRec.mesh.parent.updateMatrixWorld(true);
              const localPt = camRec.mesh.parent.worldToLocal(new THREE.Vector3(mPosWorld[0], mPosWorld[1], mPosWorld[2]));
              px = localPt.x;
              py = localPt.y;
              pz = localPt.z;
            } else {
              px = mPosWorld[0];
              py = mPosWorld[1];
              pz = mPosWorld[2];
            }
          }
          if (motionKfs.rotation && motionKfs.rotation.length > 0) {
            const mRot = this.engine.interpolateVector3(motionKfs.rotation, f, mOriginRot);
            rx = mRot[0] + offY;
            ry = mRot[1] - offX;
            rz = mRot[2] + dutch;
          }
          if (motionKfs.fov && motionKfs.fov.length > 0) {
            fov = this.engine.interpolateScalar(motionKfs.fov, f, mOriginFov);
          }
        } else {
          if (motionKfs.position && motionKfs.position.length > 0) {
            const mPosWorld = this.engine.interpolateVector3(motionKfs.position, f, mOriginPos);
            const worldDelta = [
              mPosWorld[0] - mOriginPos[0],
              mPosWorld[1] - mOriginPos[1],
              mPosWorld[2] - mOriginPos[2]
            ];
            const localDelta = this.worldDeltaToCameraLocal(camRec, worldDelta);
            px += localDelta[0];
            py += localDelta[1];
            pz += localDelta[2];
          }
          if (motionKfs.rotation && motionKfs.rotation.length > 0) {
            const mRot = this.engine.interpolateVector3(motionKfs.rotation, f, mOriginRot);
            rx += (mRot[0] - mOriginRot[0]);
            ry += (mRot[1] - mOriginRot[1]);
            rz += (mRot[2] - mOriginRot[2]);
          }
          if (motionKfs.fov && motionKfs.fov.length > 0) {
            const mFov = this.engine.interpolateScalar(motionKfs.fov, f, mOriginFov);
            fov += (mFov - mOriginFov);
          }
        }
      }

      // Layer v0.5.8.8 Camera Shots applied Camera Control packets
      let activeCcWithTarget = null;
      let ccAlreadyLookedAtTarget = false;
      let ccDeltaRx = 0, ccDeltaRy = 0, ccDeltaRz = 0;
      let ccOvRx = undefined, ccOvRy = undefined, ccOvRz = undefined;
      const TARGET_LOOK_SCRIPTS = new Set(['orbit', 'pedestal', 'follow', 'hitchcock', 'wide_to_closeup', 'medium_to_closeup', 'ots_left_to_right', 'low_to_eye_orbit', 'pov_head']);

      if (appliedCCList.length > 0) {
        for (const cc of appliedCCList) {
          if (!cc) continue;
          const ccStart = cc._segStart !== undefined ? Number(cc._segStart) : Math.max(0, parseInt(cc.start !== undefined ? cc.start : 0, 10) || 0);
          const ccEnd = cc._segEnd !== undefined ? Number(cc._segEnd) : Math.max(ccStart, parseInt(cc.end !== undefined ? cc.end : totalFrames, 10) || totalFrames);
          if (f < ccStart || f > ccEnd) continue;

          if (cc.target?.id || cc.target_id || (cc.target?.name && cc.target.name !== 'target') || (cc.target_name && cc.target_name !== 'target')) {
            activeCcWithTarget = cc;
          }

          // A. Motion Script from Camera Control (target-based)
          if (cc._evaluatedMotion && cc.motion_script && cc.motion_script !== 'reset') {
            const em = cc._evaluatedMotion;
            const mP = em.posByFrame?.[f] || em.originPos || pBase;
            const mR = em.rotByFrame?.[f] || em.originRot || rBase;
            const mF = em.fovByFrame?.[f] !== undefined ? em.fovByFrame[f] : (em.originFov || fovBase);
            const isTargetLookScript = TARGET_LOOK_SCRIPTS.has(cc.motion_script);
            if (isTargetLookScript) ccAlreadyLookedAtTarget = true;
            if (cc.motion_override) {
              px = mP[0];
              py = mP[1];
              pz = mP[2];
              rx = mR[0];
              ry = mR[1];
              rz = mR[2];
              fov = mF;
              if (!isTargetLookScript) {
                ccDeltaRx += (mR[0] - em.originRot[0]);
                ccDeltaRy += (mR[1] - em.originRot[1]);
                ccDeltaRz += (mR[2] - em.originRot[2]);
              }
            } else {
              px += (mP[0] - em.originPos[0]);
              py += (mP[1] - em.originPos[1]);
              pz += (mP[2] - em.originPos[2]);
              const dRx = (mR[0] - em.originRot[0]);
              const dRy = (mR[1] - em.originRot[1]);
              const dRz = (mR[2] - em.originRot[2]);
              rx += dRx;
              ry += dRy;
              rz += dRz;
              fov += (mF - em.originFov);
              if (!isTargetLookScript) {
                ccDeltaRx += dRx;
                ccDeltaRy += dRy;
                ccDeltaRz += dRz;
              }
            }
          }

          // B. Spawned Value Channels from Camera Control
          const chData = cc.channels || {};
          const vOv = !!cc.value_override;
          const getChVal = (chObj) => {
            if (!chObj) return undefined;
            if (Array.isArray(chObj.values) && chObj.values.length > 0) {
              const idx = Math.min(chObj.values.length - 1, Math.max(0, f));
              return chObj.values[idx];
            }
            if (typeof chObj.sliderValue === 'number') return chObj.sliderValue;
            return undefined;
          };

          const vPx = getChVal(chData.cam_pos_x);
          const vPy = getChVal(chData.cam_pos_y);
          const vPz = getChVal(chData.cam_pos_z);
          const vRx = getChVal(chData.cam_rot_x);
          const vRy = getChVal(chData.cam_rot_y);
          const vRz = getChVal(chData.cam_rot_z);
          const vFov = getChVal(chData.cam_fov);
          const vFocus = getChVal(chData.cam_focus);

          if (vOv) {
            const uPoseOff = cc._userPoseOffset;
            const uDx = uPoseOff?.pos?.[0] || 0;
            const uDy = uPoseOff?.pos?.[1] || 0;
            const uDz = uPoseOff?.pos?.[2] || 0;
            const uDrx = uPoseOff?.rot?.[0] || 0;
            const uDry = uPoseOff?.rot?.[1] || 0;
            const uDrz = uPoseOff?.rot?.[2] || 0;
            if (vPx !== undefined) px = vPx + uDx;
            if (vPy !== undefined) py = vPy + uDy;
            if (vPz !== undefined) pz = vPz + uDz;
            if (vRx !== undefined) { rx = vRx + uDrx; ccOvRx = rx; }
            if (vRy !== undefined) { ry = vRy + uDry; ccOvRy = ry; }
            if (vRz !== undefined) { rz = vRz + uDrz; ccOvRz = rz; }
            if (vFov !== undefined) fov = Math.max(10, Math.min(120, vFov));
          } else {
            if (vPx !== undefined) px += vPx;
            if (vPy !== undefined) py += vPy;
            if (vPz !== undefined) pz += vPz;
            if (vRx !== undefined) { rx += vRx; ccDeltaRx += vRx; }
            if (vRy !== undefined) { ry += vRy; ccDeltaRy += vRy; }
            if (vRz !== undefined) { rz += vRz; ccDeltaRz += vRz; }
            if (vFov !== undefined) fov = Math.max(10, Math.min(120, fov + vFov));
          }

          if (vFocus !== undefined && f === (this.engine.currentFrame || 0)) {
            const baseFoc = parseFloat(camRec.data.userFocusDistance || 3.8);
            const nextFoc = vOv ? Math.max(0.3, vFocus) : Math.max(0.3, baseFoc + vFocus);
            camRec.data.focusDistance = parseFloat(nextFoc.toFixed(2));
          }
        }
      }

      // Layer 4: Live Aim Solver (LookAt Target Anchor + Framing Offsets + Dutch Roll)
      const aimMode = camRec.data.aimMode || 'free';
      const dutchRoll = parseFloat(camRec.data.dutchAngle) || 0;
      if (aimMode === 'look_at' && !ccAlreadyLookedAtTarget) {
        const targetInfo = this.resolveControlPacketTargetInfo(camRec, activeCcWithTarget, camRec.data.targetAnchor || 'chest');
        const anchorPos = targetInfo.pos;
        const vx = anchorPos[0] - px;
        const vy = anchorPos[1] - py;
        const vz = anchorPos[2] - pz;
        const dXZ = Math.sqrt(vx * vx + vz * vz);
        let targetPitch = Math.atan2(vy, Math.max(0.0001, dXZ)) * 180 / Math.PI;
        let targetYaw = Math.atan2(-vx, -vz) * 180 / Math.PI;

        const offX = parseFloat(camRec.data.framingOffsetX) || 0;
        const offY = parseFloat(camRec.data.framingOffsetY) || 0;
        targetYaw -= offX;
        targetPitch += offY;

        const damp = Math.max(0, Math.min(0.95, parseFloat(camRec.data.aimDamping) || 0));
        if (f === 0 || damp <= 0.001) {
          rx = targetPitch;
          ry = targetYaw;
        } else {
          const prevRx = denseCurves.rotation_x[f - 1];
          let prevRy = denseCurves.rotation_y[f - 1];
          while (targetYaw - prevRy > 180) targetYaw -= 360;
          while (targetYaw - prevRy < -180) targetYaw += 360;
          const alpha = 1.0 - damp;
          rx = prevRx + (targetPitch - prevRx) * alpha;
          ry = prevRy + (targetYaw - prevRy) * alpha;
        }
        rz = dutchRoll;
        rx = (ccOvRx !== undefined) ? ccOvRx : (rx + ccDeltaRx);
        ry = (ccOvRy !== undefined) ? ccOvRy : (ry + ccDeltaRy);
        rz = (ccOvRz !== undefined) ? ccOvRz : (rz + ccDeltaRz);
      }

      denseCurves.position_x.push(parseFloat(px.toFixed(4)));
      denseCurves.position_y.push(parseFloat(py.toFixed(4)));
      denseCurves.position_z.push(parseFloat(pz.toFixed(4)));
      denseCurves.rotation_x.push(parseFloat(rx.toFixed(4)));
      denseCurves.rotation_y.push(parseFloat(ry.toFixed(4)));
      denseCurves.rotation_z.push(parseFloat(rz.toFixed(4)));
      denseCurves.fov.push(parseFloat(fov.toFixed(2)));

      trajectory.push({
        frame: f,
        position: [px, py, pz],
        rotation: [rx, ry, rz],
        fov: fov
      });
    }

    if (shotsForCam.length > 0 && this.evaluateCameraStateForCameraAtFrame) {
      for (let f = 0; f < totalFrames; f++) {
        const st = this.evaluateCameraStateForCameraAtFrame(targetCamId, f);
        if (st && Array.isArray(st.pos) && Array.isArray(st.rot)) {
          denseCurves.position_x[f] = parseFloat(st.pos[0].toFixed(4));
          denseCurves.position_y[f] = parseFloat(st.pos[1].toFixed(4));
          denseCurves.position_z[f] = parseFloat(st.pos[2].toFixed(4));
          denseCurves.rotation_x[f] = parseFloat(st.rot[0].toFixed(4));
          denseCurves.rotation_y[f] = parseFloat(st.rot[1].toFixed(4));
          denseCurves.rotation_z[f] = parseFloat(st.rot[2].toFixed(4));
          denseCurves.fov[f] = parseFloat((st.fov || fovBase).toFixed(2));
          trajectory[f] = {
            frame: f,
            position: [...st.pos],
            rotation: [...st.rot],
            fov: st.fov || fovBase
          };
        }
      }
    }

    const hasProceduralOrExternal = Boolean(
      (!isOverride && motionKfs) ||
      appliedCCList.length > 0 ||
      hasShotDrivenMotion ||
      (camRec.data.aimMode === 'look_at') ||
      (sb && Array.isArray(sb.localPos)) ||
      Math.abs(offX) > 1e-4 ||
      Math.abs(offY) > 1e-4 ||
      Math.abs(dutch) > 1e-4
    );

    if (origKfs && typeof origKfs === 'object') {
      camRec.data.keyframes = JSON.parse(JSON.stringify(origKfs));
    } else if (!isOverride && motionKfs && typeof motionKfs === 'object') {
      camRec.data.keyframes = {
        position: Array.isArray(motionKfs.position) ? JSON.parse(JSON.stringify(motionKfs.position)) : [],
        rotation: Array.isArray(motionKfs.rotation) ? JSON.parse(JSON.stringify(motionKfs.rotation)) : [],
        fov: Array.isArray(motionKfs.fov) ? JSON.parse(JSON.stringify(motionKfs.fov)) : []
      };
    } else {
      camRec.data.keyframes = {};
    }

    if (hasProceduralOrExternal) {
      if (origKfs && origKfs._customChannels && !motionKfs) {
        for (const chKey of Object.keys(origKfs._customChannels)) {
          if (Array.isArray(origKfs[chKey])) {
            camRec.data.keyframes[chKey] = JSON.parse(JSON.stringify(origKfs[chKey]));
            delete denseCurves[chKey];
          }
        }
      }
      camRec.data.denseCurves = denseCurves;
    } else {
      camRec.data.denseCurves = {};
    }
    camRec.data.trajectory = trajectory;

    this.needsFrameEvaluation = true;
    const curFrame = this.engine.currentFrame || 0;
    const curState = this.engine.evaluateObject(camRec.data, curFrame);
    const camCtrl = this.sceneManager?.cameraController;
    const isActivelyManipulatingThisCam = !!(
      (this.gizmoManager?.isTransforming && this.sceneManager.selectedObjectId === targetCamId) ||
      (camCtrl?.isNavigating?.() && ((camCtrl.activeViewMode || this.sceneManager.activeCameraMode) === 'director') && (camCtrl.activeNavCameraId === targetCamId || !camCtrl.activeNavCameraId))
    );
    const isDraggingCurveInThisCam = !!(
      this.gizmoManager?.isTransforming &&
      camRec.mesh &&
      this.gizmoManager.transformCamera === camRec.mesh &&
      camRec._editingCurveInOwnView
    );
    if (curState && !isDraggingCurveInThisCam && !isActivelyManipulatingThisCam) {
      this.sceneManager.updateObjectTransform(targetCamId, curState);
      if (curState.fov && camRec.mesh) {
        camRec.mesh.fov = curState.fov;
        camRec.mesh.updateProjectionMatrix();
      }
      if (camRec.helper) {
        camRec.helper.update();
      }
    }

    this.sceneManager.updateCameraTrajectory(targetCamId);

    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab(targetCamId);
      this.curveEditor.draw();
    }

    this.updateInspectorTransformsOnly();
    this.sceneManager.render();
  }

  initMotionPresetHandlers() {
    this.presetTargetId = null;
    this.isTargetPicking = false;
    this._targetPickSourceCameraId = null;
    this._targetPickSourceNodeId = null;
    this.cameraControlOverride = false;
    this.currentMotionPreset = 'reset';
  }

  resolveTargetObjectRecord(targetId, targetName = null) {
    if (!this.sceneManager?.sceneObjects) return null;
    const tid = String(targetId || '').trim();
    const tname = String(targetName || '').trim();
    if (tid && this.sceneManager.sceneObjects.has(tid)) {
      return this.sceneManager.sceneObjects.get(tid);
    }
    if (tid) {
      const strippedTid = tid.replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '').replace(/_s\d+$/, '');
      if (strippedTid && this.sceneManager.sceneObjects.has(strippedTid)) {
        return this.sceneManager.sceneObjects.get(strippedTid);
      }
      for (const [oid, rec] of this.sceneManager.sceneObjects.entries()) {
        if (!rec || !rec.data) continue;
        if (rec.data.origId === tid || String(oid).replace(/_s\d+$/, '') === strippedTid) {
          return rec;
        }
      }
    }
    if (tname && tname !== 'target' && tname !== 'Origin') {
      for (const [, rec] of this.sceneManager.sceneObjects.entries()) {
        if (!rec || !rec.data || rec.data.type === 'camera' || rec.data.type === 'camera_ref') continue;
        if (rec.data.name === tname) return rec;
        let rootRec = rec;
        const visited = new Set([rec.data.id]);
        while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId) && !visited.has(rootRec.parentId)) {
          visited.add(rootRec.parentId);
          rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
        }
        const rootName = (rootRec && rootRec !== rec && rootRec.data?.name) ? rootRec.data.name : null;
        if (rootName && `${rootName}.${rec.data.name}` === tname) {
          return rec;
        }
      }
    }
    return null;
  }

  resolveControlPacketTargetInfo(camRec, cc = null, anchorMode = null) {
    const effAnchor = anchorMode || camRec?.data?.targetAnchor || 'chest';
    // Priority 1: Camera Control node's own "target" object (if set)
    if (cc && typeof cc === 'object') {
      const ccTid = String(cc.target?.id || cc.target_id || '').trim();
      const ccTname = String(cc.target?.name || cc.target_name || '').trim();
      const hasCcTarget = Boolean(ccTid || (ccTname && ccTname !== 'target'));
      if (hasCcTarget) {
        const resolvedRec = this.resolveTargetObjectRecord(ccTid, ccTname);
        if (resolvedRec && resolvedRec.data?.id) {
          return {
            id: resolvedRec.data.id,
            name: ccTname && ccTname !== 'target' ? ccTname : (resolvedRec.data.name || resolvedRec.data.id),
            pos: this.getTargetAnchorWorldPosition(resolvedRec.data.id, effAnchor),
            source: 'camera_control'
          };
        }
        const rawPos = (Array.isArray(cc.target?.pos) && cc.target.pos.length >= 3)
          ? cc.target.pos
          : ((Array.isArray(cc.target_pos) && cc.target_pos.length >= 3) ? cc.target_pos : null);
        if (rawPos) {
          return {
            id: ccTid,
            name: ccTname || ccTid || 'target',
            pos: [parseFloat(rawPos[0]) || 0, parseFloat(rawPos[1]) || 0, parseFloat(rawPos[2]) || 0],
            source: 'camera_control'
          };
        }
      }
    }

    // Priority 2: Camera parameter's own "target" object (if set on camera)
    const camTid = String(camRec?.data?.targetObjectId || '').trim();
    const camTname = String(camRec?.data?.targetObjectName || '').trim();
    const hasCamTarget = Boolean(camTid || (camTname && camTname !== 'target'));
    if (hasCamTarget) {
      const resolvedCamTarget = this.resolveTargetObjectRecord(camTid, camTname);
      if (resolvedCamTarget && resolvedCamTarget.data?.id) {
        return {
          id: resolvedCamTarget.data.id,
          name: camTname && camTname !== 'target' ? camTname : (resolvedCamTarget.data.name || resolvedCamTarget.data.id),
          pos: this.getTargetAnchorWorldPosition(resolvedCamTarget.data.id, effAnchor),
          source: 'camera'
        };
      }
      const camPos = camRec?.data?.targetObjectPos;
      if (Array.isArray(camPos) && camPos.length >= 3) {
        return {
          id: camTid,
          name: camTname || camTid || 'target',
          pos: [parseFloat(camPos[0]) || 0, parseFloat(camPos[1]) || 0, parseFloat(camPos[2]) || 0],
          source: 'camera'
        };
      }
    }

    // Priority 3: Legacy presetTargetId or default fallback
    if (!cc && this.presetTargetId && this.sceneManager?.sceneObjects?.has(this.presetTargetId)) {
      const pRec = this.sceneManager.sceneObjects.get(this.presetTargetId);
      return {
        id: this.presetTargetId,
        name: pRec?.data?.name || this.presetTargetId,
        pos: this.getTargetAnchorWorldPosition(this.presetTargetId, effAnchor),
        source: 'preset'
      };
    }

    return {
      id: '',
      name: 'Origin',
      pos: this.getTargetAnchorWorldPosition(null, effAnchor),
      source: 'default'
    };
  }

  toggleCameraTargetPickMode(camId) {
    if (!camId) return;
    if (this.isTargetPicking && this._targetPickSourceCameraId === camId) {
      this.cancelTargetPick(true);
    } else {
      this._targetPickSourceNodeId = null;
      this._targetPickSourceCameraId = camId;
      this.startTargetPickMode(camId);
    }
  }

  cancelTargetPick(clearRecord = true) {
    const srcCamId = this._targetPickSourceCameraId || null;
    const srcNodeId = this._targetPickSourceNodeId !== undefined ? this._targetPickSourceNodeId : null;
    this.isTargetPicking = false;
    this._targetPickSourceCameraId = null;
    this._targetPickSourceNodeId = null;
    if (clearRecord && !srcCamId) {
      this.presetTargetId = null;
    }
    this.canvas.style.cursor = 'default';
    const banner = document.getElementById('engine-status-banner');
    if (banner) banner.style.display = 'none';

    if (srcCamId) {
      const camRec = this.sceneManager?.sceneObjects?.get(srcCamId);
      if (camRec && camRec.data) {
        if (clearRecord) {
          this.ensureDefaultCameraState?.(camRec);
          const nextAim = (camRec.data.aimMode === 'look_at') ? 'free' : (camRec.data.aimMode || 'free');
          const patch = {
            targetObjectId: '',
            targetObjectName: 'target',
            targetObjectPos: null,
            aimMode: nextAim
          };
          this.sceneManager.updateCameraParams(srcCamId, patch);
          this.recordCameraEditForActiveShotOrDefault?.(srcCamId, patch);
          this.recomputeCameraShotBindingsForCamera?.(srcCamId);
          this.evaluateLiveCameraDirecting?.();
          this.updateDirectorHudOverlay?.();
          this.notifyChange?.({ immediateUndo: true });
        }
        if (this.sceneManager.selectedObjectId === srcCamId) {
          this.renderEntitySpecificParams?.(camRec);
        }
      }
      return;
    }

    window.parent?.postMessage({ type: 'TARGET_PICK_CANCELLED', clear_target: !!clearRecord, source_node_id: srcNodeId }, '*');
    if (clearRecord) {
      this.evaluateLiveCameraDirecting?.();
      this.updateDirectorHudOverlay?.();
      this.notifyChange?.();
    }
  }

  startTargetPickMode(camId = null) {
    this.isTargetPicking = true;
    if (camId !== undefined && camId !== null) {
      this._targetPickSourceCameraId = camId;
    }
    this.canvas.style.cursor = 'crosshair';
    const banner = document.getElementById('engine-status-banner');
    if (banner) {
      banner.style.display = 'block';
      banner.innerHTML = '<span style="color:#38bdf8;font-weight:bold;">目标拾取中：请在 3D 视口或右侧层级列表中点击任意物体 (再次点击 target 或按 Esc 取消并清空)...</span>';
    }

    const btnCamTarget = document.getElementById('btn-cam-pick-target');
    if (btnCamTarget && this._targetPickSourceCameraId) {
      btnCamTarget.classList.add('picking');
      btnCamTarget.style.setProperty('background', 'rgba(56, 189, 248, 0.25)', 'important');
      btnCamTarget.style.setProperty('border-color', '#38bdf8', 'important');
      btnCamTarget.style.setProperty('color', '#38bdf8', 'important');
      btnCamTarget.textContent = 'target: 拾取中...';
    }

  }

  setPresetTarget(objectId) {
    const srcCamId = this._targetPickSourceCameraId || null;
    const srcNodeId = this._targetPickSourceNodeId !== undefined ? this._targetPickSourceNodeId : null;
    this.isTargetPicking = false;
    this._targetPickSourceCameraId = null;
    this._targetPickSourceNodeId = null;
    this.canvas.style.cursor = 'default';
    const banner = document.getElementById('engine-status-banner');
    if (banner) banner.style.display = 'none';

    const rec = this.sceneManager.sceneObjects.get(objectId);
    let rootRec = rec;
    const visited = new Set([objectId]);
    while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId) && !visited.has(rootRec.parentId)) {
      visited.add(rootRec.parentId);
      rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
    }
    const baseObjName = rec?.data?.name || objectId || 'target';
    const rootObjName = (rootRec && rootRec !== rec && rootRec.data?.name) ? rootRec.data.name : null;
    const targetName = (rootObjName && !String(baseObjName).startsWith(rootObjName + '.'))
      ? `${rootObjName}.${baseObjName}`
      : baseObjName;

    if (srcCamId) {
      const camRec = this.sceneManager.sceneObjects.get(srcCamId);
      if (camRec && camRec.data) {
        this.ensureDefaultCameraState?.(camRec);
        const anchorPos = this.getTargetAnchorWorldPosition(objectId, camRec.data.targetAnchor || 'chest');
        let focusDist = camRec.data.focusDistance || 3.8;
        if (camRec.mesh) {
          const dx = anchorPos[0] - camRec.mesh.position.x;
          const dy = anchorPos[1] - camRec.mesh.position.y;
          const dz = anchorPos[2] - camRec.mesh.position.z;
          focusDist = parseFloat(Math.max(0.3, Math.sqrt(dx * dx + dy * dy + dz * dz)).toFixed(2));
        }
        const patch = {
          targetObjectId: objectId,
          targetObjectName: targetName,
          targetObjectPos: anchorPos,
          aimMode: 'look_at',
          focusDistance: focusDist
        };
        this.sceneManager.updateCameraParams(srcCamId, patch);
        this.recordCameraEditForActiveShotOrDefault?.(srcCamId, patch);
        this.presetTargetId = objectId;
        this.recomputeCameraShotBindingsForCamera?.(srcCamId);
        this.evaluateLiveCameraDirecting();
        this.updateDirectorHudOverlay();
        if (this.sceneManager.selectedObjectId === srcCamId) {
          this.renderEntitySpecificParams?.(camRec);
        }
        this.notifyChange({ immediateUndo: true });
      }
      return;
    }

    this.presetTargetId = objectId;
    // Compute world position of picked target for Camera Control node
    const pickedWorldPos = this.getTargetAnchorWorldPosition(objectId, 'chest');

    // Notify parent ComfyUI window
    window.parent?.postMessage({
      type: 'TARGET_PICKED',
      id: objectId,
      name: targetName,
      pos: pickedWorldPos,
      source_node_id: srcNodeId
    }, '*');

    // Update camera focus distance to the newly picked Target (without moving camera position unless in 'pov_head')
    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(activeCamId);
    if (camRec && camRec.mesh) {
      const anchorPos = this.getTargetAnchorWorldPosition(objectId, camRec.data?.targetAnchor || 'chest');
      const dx = anchorPos[0] - camRec.mesh.position.x;
      const dy = anchorPos[1] - camRec.mesh.position.y;
      const dz = anchorPos[2] - camRec.mesh.position.z;
      const dist = Math.max(0.3, Math.sqrt(dx * dx + dy * dy + dz * dz));
      this.sceneManager.updateCameraParams(activeCamId, { focusDistance: parseFloat(dist.toFixed(2)) });
    }

    if (this.currentMotionPreset === 'pov_head' || this.currentMotionPreset === 'follow' || this.currentMotionPreset === 'pedestal' || this.currentMotionPreset === 'hitchcock') {
      if (this.reTriggerCurrentMotionPreset) this.reTriggerCurrentMotionPreset();
    } else {
      this.recomputeCameraComposite(activeCamId);
    }

    this.evaluateLiveCameraDirecting();
    this.updateDirectorHudOverlay();
    if (this.sceneManager.selectedObjectId === activeCamId && camRec) {
      this.renderEntitySpecificParams(camRec);
    }
    this.notifyChange();
  }

  getTargetAnchorWorldPosition(targetId = null, anchorMode = null) {
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const tId = targetId || this.presetTargetId;
    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(activeCamId);
    const mode = anchorMode || camRec?.data?.targetAnchor || document.getElementById('inner-preset-target-anchor')?.value || 'chest';

    if (tId && this.sceneManager.sceneObjects.has(tId)) {
      let rec = this.sceneManager.sceneObjects.get(tId);
      let rootRec = rec;
      while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
        rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
      }

      const objMesh = (rec && (rec.rig || rec.mesh)) || (rootRec && (rootRec.rig || rootRec.mesh));
      if (objMesh) {
        objMesh.updateMatrixWorld(true);

        // 1. Try matching skeleton bone when target is a character
        const bones = (rootRec && rootRec.bones && rootRec.bones.length > 0) ? rootRec.bones : (rec.bones || []);
        if (bones.length > 0 && mode !== 'root') {
          let regex = null;
          if (mode === 'head') regex = /head|neck|eye|skull/i;
          else if (mode === 'chest') regex = /spine2|spine1|chest|upperchest|rib|spine/i;
          else if (mode === 'hips') regex = /hips|pelvis|root|waist/i;

          if (regex) {
            const matchedBone = bones.find(b => regex.test(b.name || ''));
            if (matchedBone) {
              const wp = new THREE.Vector3();
              matchedBone.getWorldPosition(wp);
              return [wp.x, wp.y, wp.z];
            }
          }
        }

        // 2. Fallback to World Bounding Box proportional height
        const box = new THREE.Box3().setFromObject(objMesh);
        if (!box.isEmpty()) {
          const min = box.min;
          const max = box.max;
          const cx = (min.x + max.x) * 0.5;
          const cz = (min.z + max.z) * 0.5;
          const h = Math.max(0.05, max.y - min.y);
          let ratio = 0.68;
          if (mode === 'head') ratio = 0.86;
          else if (mode === 'chest') ratio = 0.68;
          else if (mode === 'hips') ratio = 0.50;
          else if (mode === 'root') ratio = 0.0;
          return [cx, min.y + h * ratio, cz];
        }

        return [objMesh.position.x, objMesh.position.y, objMesh.position.z];
      }
      if (Array.isArray(rec?.data?.pos) && rec.data.pos.length >= 3) {
        return [parseFloat(rec.data.pos[0]) || 0, parseFloat(rec.data.pos[1]) || 0, parseFloat(rec.data.pos[2]) || 0];
      }
    }

    // Default fallback when no target is picked: adult human standing at (0,0,0) with 1.75m height
    if (mode === 'head') return [0, 1.52, 0];
    if (mode === 'hips') return [0, 0.90, 0];
    if (mode === 'root') return [0, 0.0, 0];
    return [0, 1.22, 0];
  }

  getTargetHeadPose(targetId = null) {
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const tId = targetId || this.presetTargetId;
    let rec = tId ? this.sceneManager.sceneObjects.get(tId) : null;
    if (!rec) {
      // Find first character in scene if no target explicitly selected
      for (const [, r] of this.sceneManager.sceneObjects.entries()) {
        if (r.isCharacter || (r.bones && r.bones.length > 0)) {
          rec = r;
          break;
        }
      }
    }
    if (rec) {
      let rootRec = rec;
      while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
        rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
      }
      const bones = (rootRec && rootRec.bones) || rec.bones || [];
      const headBone = bones.find(b => /head/i.test(b.name || '')) || bones.find(b => /neck/i.test(b.name || ''));
      if (headBone) {
        headBone.updateMatrixWorld(true);
        const wp = new THREE.Vector3();
        const wq = new THREE.Quaternion();
        headBone.getWorldPosition(wp);
        headBone.getWorldQuaternion(wq);
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(wq).normalize();
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(wq).normalize();
        // Offset slightly forward from head center to avoid inside-head mesh clipping
        wp.add(forward.clone().multiplyScalar(0.14)).add(up.clone().multiplyScalar(0.06));
        const lookAtPt = wp.clone().add(forward.clone().multiplyScalar(2.0));
        const m4 = new THREE.Matrix4().lookAt(wp, lookAtPt, new THREE.Vector3(0, 1, 0));
        const camQuat = new THREE.Quaternion().setFromRotationMatrix(m4);
        const euler = new THREE.Euler().setFromQuaternion(camQuat, 'YXZ');
        return {
          pos: [wp.x, wp.y, wp.z],
          rot: [euler.x * 180 / Math.PI, euler.y * 180 / Math.PI, euler.z * 180 / Math.PI]
        };
      }
    }
    const anchor = this.getTargetAnchorWorldPosition(tId, 'head');
    return {
      pos: [anchor[0], anchor[1], anchor[2] + 0.15],
      rot: [0, 180, 0]
    };
  }

  evaluateLiveCameraDirecting() {
    const activeDraggingId = this.gizmoManager?.isTransforming ? this.sceneManager.selectedObjectId : null;
    const isDirectorMouseNav = (this.sceneManager.activeCameraMode === 'director' && this.sceneManager.cameraController?.isNavigating());
    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';

    for (const [cId, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data || (rec.data.type !== 'camera' && rec.data.type !== 'camera_ref')) continue;
      const cam = rec.mesh;
      if (!cam) continue;

      const aimMode = rec.data.aimMode || 'free';
      const isPovPreset = (cId === activeCamId && this.currentMotionPreset === 'pov_head');
      const dutchRoll = parseFloat(rec.data.dutchAngle) || 0;
      const camTargetInfo = this.resolveControlPacketTargetInfo(rec, null, rec.data.targetAnchor || 'chest');
      const anchorPos = camTargetInfo.pos;
      if (rec.data.targetObjectId && camTargetInfo.source === 'camera') {
        rec.data.targetObjectPos = [...anchorPos];
      }

      // 1. Auto-Focus tracking distance calculation (Target position controls camera focus distance)
      if (rec.data.autoFocusTarget) {
        const dx = anchorPos[0] - cam.position.x;
        const dy = anchorPos[1] - cam.position.y;
        const dz = anchorPos[2] - cam.position.z;
        const dist = Math.max(0.3, Math.sqrt(dx * dx + dy * dy + dz * dz));
        rec.data.focusDistance = parseFloat(dist.toFixed(2));
        if (this.sceneManager.selectedObjectId === cId) {
          const fSlider = document.getElementById('cam-focus');
          const fNum = document.getElementById('cam-focus-num');
          if (fSlider && document.activeElement !== fSlider) fSlider.value = rec.data.focusDistance;
          if (fNum && document.activeElement !== fNum) fNum.value = rec.data.focusDistance.toFixed(1);
        }
      }

      // 2. Live Aiming / POV mounting when not actively manipulating camera via Gizmo or Director Cam mouse
      const isBeingManipulated = (cId === activeDraggingId) || (isDirectorMouseNav && cId === activeCamId);
      if (!isBeingManipulated) {
        if (isPovPreset) {
          // ONLY in 'pov_head' (POV 第一人称) does Target's position determine Camera's position!
          const pov = this.getTargetHeadPose(camTargetInfo.id || this.presetTargetId);
          const offX = parseFloat(rec.data.framingOffsetX) || 0;
          const offY = parseFloat(rec.data.framingOffsetY) || 0;
          cam.position.set(pov.pos[0], pov.pos[1], pov.pos[2]);
          cam.rotation.order = 'YXZ';
          cam.rotation.set(
            (pov.rot[0] + offY) * Math.PI / 180,
            (pov.rot[1] - offX) * Math.PI / 180,
            (pov.rot[2] + dutchRoll) * Math.PI / 180
          );
          rec.data.pos = [...pov.pos];
          rec.data.rot = [pov.rot[0] + offY, pov.rot[1] - offX, pov.rot[2] + dutchRoll];
        } else if (aimMode === 'look_at') {
          // In LookAt mode: Target position ONLY affects the camera's focal sightline (rotation), NEVER camera position!
          const vx = anchorPos[0] - cam.position.x;
          const vy = anchorPos[1] - cam.position.y;
          const vz = anchorPos[2] - cam.position.z;
          const dXZ = Math.sqrt(vx * vx + vz * vz);
          let targetPitch = Math.atan2(vy, Math.max(0.0001, dXZ)) * 180 / Math.PI;
          let targetYaw = Math.atan2(-vx, -vz) * 180 / Math.PI;

          const offX = parseFloat(rec.data.framingOffsetX) || 0;
          const offY = parseFloat(rec.data.framingOffsetY) || 0;
          targetYaw -= offX;
          targetPitch += offY;

          const damp = Math.max(0, Math.min(0.95, parseFloat(rec.data.aimDamping) || 0));
          if (!rec._smoothedAim || damp <= 0.001) {
            rec._smoothedAim = { pitch: targetPitch, yaw: targetYaw };
          } else {
            while (targetYaw - rec._smoothedAim.yaw > 180) targetYaw -= 360;
            while (targetYaw - rec._smoothedAim.yaw < -180) targetYaw += 360;
            const alpha = 1.0 - damp;
            rec._smoothedAim.pitch += (targetPitch - rec._smoothedAim.pitch) * alpha;
            rec._smoothedAim.yaw += (targetYaw - rec._smoothedAim.yaw) * alpha;
          }

          cam.rotation.order = 'YXZ';
          cam.rotation.set(
            rec._smoothedAim.pitch * Math.PI / 180,
            rec._smoothedAim.yaw * Math.PI / 180,
            dutchRoll * Math.PI / 180
          );
          rec.data.rot = [rec._smoothedAim.pitch, rec._smoothedAim.yaw, dutchRoll];
        }
      }

      // 3. Refresh 3D Focus Distance Plane
      this.sceneManager.updateCameraFocusPlane(rec);
    }
  }

  updateDirectorHudOverlay() {
    const hud = document.getElementById('director-viewfinder-hud');
    if (!hud) return;

    const layout = this.sceneManager.viewportLayout || 'single';
    if (layout === 'close') {
      hud.style.display = 'none';
      return;
    }
    const frame = document.getElementById('aspect-frame');
    const W = frame?.clientWidth || this.sceneManager.canvas?.clientWidth || 800;
    const H = frame?.clientHeight || this.sceneManager.canvas?.clientHeight || 450;
    const paneList = this.sceneManager.getPaneRects(W, H);
    const activeIdx = (layout === 'single') ? 0 : (this.sceneManager.activePaneIndex || 0);
    const dirPane = paneList.find(item => item.index === activeIdx && item.view === 'director') ||
                    paneList.find(item => item.view === 'director');

    this.updateCameraPaneAspectBorders(paneList);

    const activeCamId = dirPane?.cameraId || this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(activeCamId) || this.sceneManager.sceneObjects.get(this.sceneManager.activeCameraId);
    const guideMode = camRec?.data?.hudGuideMode || 'all';

    if (!dirPane || !camRec || guideMode === 'off') {
      hud.style.display = 'none';
      return;
    }

    hud.style.display = 'block';
    const safeArea = document.getElementById('hud-safe-area');
    const thirdsGrid = document.getElementById('hud-thirds-grid');
    const centerCross = document.getElementById('hud-center-cross');
    const telemetryBar = document.getElementById('hud-telemetry-bar');

    if (safeArea) safeArea.style.display = (guideMode === 'all') ? 'block' : 'none';
    if (thirdsGrid) thirdsGrid.style.display = (guideMode === 'all' || guideMode === 'thirds') ? 'block' : 'none';
    if (centerCross) centerCross.style.display = (guideMode === 'all') ? 'block' : 'none';

    if (telemetryBar) {
      telemetryBar.style.display = (guideMode === 'all') ? 'flex' : 'none';
      const curFov = Math.round(camRec.mesh?.fov || camRec.data.fov || 50);
      const curMm = Math.round(this.sceneManager.fovToFocalLength(curFov));
      const focusD = (camRec.data.focusDistance !== undefined ? camRec.data.focusDistance : 3.8).toFixed(1);
      const afTag = camRec.data.autoFocusTarget ? ' [AF]' : ' [MF]';
      const aimMode = camRec.data.aimMode || 'free';
      const anchorNameMap = { head: 'Head', chest: 'Chest', hips: 'Hips', root: 'Root' };
      const anchorLabel = anchorNameMap[camRec.data.targetAnchor || 'chest'] || 'Chest';
      const hudTargetInfo = this.resolveControlPacketTargetInfo(camRec, null, camRec.data.targetAnchor || 'chest');
      let tName = hudTargetInfo.name || 'Origin';
      let aimDesc = 'Free';
      if (this.currentMotionPreset === 'pov_head') aimDesc = `POV: ${tName}`;
      else if (aimMode === 'look_at') aimDesc = `LookAt: ${tName} (${anchorLabel})`;

      const lockTag = this.sceneManager.directorCameraLocked ? ' [LOCK]' : '';
      const dutch = parseFloat(camRec.data.dutchAngle) || 0;
      const dutchStr = dutch !== 0 ? ` | Roll: ${dutch > 0 ? '+' : ''}${dutch.toFixed(0)}°` : '';
      telemetryBar.textContent = `${curMm}mm (FOV ${curFov}°)${lockTag} | Focus: ${focusD}m${afTag} | ${aimDesc}${dutchStr}`;
    }
  }

  applyQuickShotBlocking(camId, shotType) {
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.mesh) return;
    this.ensureDefaultCameraState?.(rec);

    // Ensure foundational basePose is initialized before stacking Shot Blocking
    if (!rec.basePose && !rec.baseStagingPose) {
      this.syncCameraBasePoseFromTransform(camId);
    }

    // Clicking the same active shot blocking preset toggles it off (restoring pure Base Pose)
    if (rec.data.shotBlockPreset === shotType) {
      rec.data.shotBlockPreset = null;
      rec.data.shotBlockOffset = null;
      this.sceneManager.updateCameraParams(camId, {
        framingOffsetX: 0,
        framingOffsetY: 0
      });
    } else {
      // Pure spatial & framing offsets stacked onto Base Pose (does NOT touch lens mm/FOV or teleport to Target!)
      let localPos = [0, 0, 0]; // [Right, Up, Forward] in Base Pose local space
      let offsetX = 0;
      let offsetY = 0;

      if (shotType === 'ots_left') {
        localPos = [-0.55, 0.08, 0.75]; // Shift left -0.55m, push in +0.75m from Base Pose
        offsetX = 10;
      } else if (shotType === 'ots_right') {
        localPos = [0.55, 0.08, 0.75]; // Shift right +0.55m, push in +0.75m from Base Pose
        offsetX = -10;
      }

      rec.data.shotBlockPreset = shotType;
      rec.data.shotBlockOffset = { localPos };
      this.sceneManager.updateCameraParams(camId, {
        framingOffsetX: offsetX,
        framingOffsetY: offsetY
      });
    }

    this.recordCameraEditForActiveShotOrDefault?.(camId, {
      shotBlockPreset: rec.data.shotBlockPreset,
      shotBlockOffset: rec.data.shotBlockOffset,
      framingOffsetX: rec.data.framingOffsetX,
      framingOffsetY: rec.data.framingOffsetY
    });
    // Recompute motion preset or static composite on top of the newly stacked Base Pose strictly for camId
    this.recomputeSingleCameraAfterParamEdit(camId, false);

    this.evaluateLiveCameraDirecting();
    this.renderEntitySpecificParams(rec);
    this.updateInspectorTransformsOnly();
    this.updateDirectorHudOverlay();
    this.sceneManager.render();
    this.notifyChange();
  }

  getSceneLayerColor(index = 0) {
    // 50% transparent orange-yellow color family (橙黄色系)
    const palette = [
      'rgba(245, 158, 11, 0.5)',
      'rgba(234, 88, 12, 0.5)',
      'rgba(250, 204, 21, 0.5)',
      'rgba(217, 119, 6, 0.5)',
      'rgba(249, 115, 22, 0.5)',
      'rgba(251, 191, 36, 0.5)',
      'rgba(194, 65, 12, 0.5)',
      'rgba(253, 224, 71, 0.5)'
    ];
    return palette[Math.abs(index) % palette.length];
  }

  getCameraShotColor(index = 0) {
    // 50% transparent blue-cyan color family (蓝青色系)
    const palette = [
      'rgba(56, 189, 248, 0.5)',
      'rgba(6, 182, 212, 0.5)',
      'rgba(14, 165, 233, 0.5)',
      'rgba(45, 212, 191, 0.5)',
      'rgba(59, 130, 246, 0.5)',
      'rgba(34, 211, 238, 0.5)',
      'rgba(2, 132, 199, 0.5)',
      'rgba(20, 184, 166, 0.5)'
    ];
    return palette[Math.abs(index) % palette.length];
  }

  ensureDefaultTracksInitialized() {
    if (!Array.isArray(this.sceneLayers)) {
      this.sceneLayers = [];
    }
    if (!Array.isArray(this.cameraShots)) {
      this.cameraShots = [];
    }
    // New 3D Stage node does NOT auto-create a default Scene Layer ('Layer1')
    if (!this.selectedSceneLayerIds) {
      this.selectedSceneLayerIds = new Set(this.selectedSceneLayerId ? [this.selectedSceneLayerId] : []);
    }
    this._sceneLayersInitialized = true;
    this._cameraShotsInitialized = true;
    if (!Array.isArray(this.selectedCameraShotIds)) {
      this.selectedCameraShotIds = this.selectedCameraShotId ? [this.selectedCameraShotId] : [];
    }
    // Auto-create Shot tracks for any cameras in the scene if no shots exist yet (or bind untouched initial shot)
    if (!this.isRestoringScene && this.sceneManager?.getCameras) {
      const cams = this.sceneManager.getCameras();
      if (cams.length > 0 && this.cameraShots.length === 0) {
        for (const cRec of cams) {
          if (cRec?.data?.id) {
            this.ensureCameraShotTrackForCamera(cRec.data.id, { skipRender: true, skipNotify: true });
          }
        }
      } else if (cams.length > 0 && this.cameraShots.length === 1 && !this.cameraShots[0].cameraId && !this.cameraShots[0].cameraName) {
        this.cameraShots[0].cameraId = cams[0].data.id;
        this.syncShotCameraMetadata(this.cameraShots[0]);
      }
    }
    this.ensureAllSceneObjectsAssignedToLayers();
    this.renderSceneLayersTracks();
    this.renderCameraShotsTracks();
  }

  ensureCameraShotTrackForCamera(camId, options = {}) {
    if (!camId || !this.sceneManager?.sceneObjects?.has(camId)) return null;
    const camRec = this.sceneManager.sceneObjects.get(camId);
    if (!camRec || (camRec.data?.type !== 'camera' && camRec.data?.type !== 'camera_ref')) return null;
    if (!Array.isArray(this.cameraShots)) this.cameraShots = [];

    // Check if the camera already has a track of its own (0.8.4: Imp Cam tracks do not count — the camera still needs its main track)
    const existing = this.cameraShots.find(s => {
      if (!s || s.isImportedCameraShot) return false;
      if (s.cameraId === camId) return true;
      const r = this.syncShotCameraMetadata(s);
      return r?.data?.id === camId;
    });
    if (existing) {
      if (!options.skipRender) this.renderCameraShotsTracks();
      return existing;
    }

    // If there is a single untouched unbound placeholder shot, bind it to this camera
    if (
      this.cameraShots.length === 1 &&
      !this.cameraShots[0].isFromStageIn &&
      !this.cameraShots[0].cameraId &&
      !this.cameraShots[0].cameraName &&
      (!this.cameraShots[0].appliedPorts || this.cameraShots[0].appliedPorts.length === 0)
    ) {
      const s0 = this.cameraShots[0];
      s0.cameraId = camId;
      s0.rowId = s0.rowId || s0.id;
      this.syncShotCameraMetadata(s0);
      this.applyShotEffectiveCameraStateToRecord(camId, s0);
      this.recomputeCameraShotBindingsForCamera(camId);
      if (!options.skipRender) this.renderCameraShotsTracks();
      if (!options.skipNotify) this.notifyChange();
      return s0;
    }

    return this.addCameraShotTrack({
      cameraId: camId,
      cameraName: camRec.data?.name || null,
      skipRender: options.skipRender,
      skipNotify: options.skipNotify
    });
  }

  /** A layer member still exists: a stage record, or a part of a scene module that is (re)building its parts
   *  (0.8.7: parts come back only when the module's init ends; a part id is "<module id>/<path>"). */
  _layerMemberAlive(oid) {
    const objs = this.sceneManager?.sceneObjects;
    if (!objs || objs.has(oid)) return !!objs;
    const i = String(oid).indexOf('/');
    return i > 0 && objs.get(oid.slice(0, i))?.data?.type === 'scene_module';
  }

  ensureAllSceneObjectsAssignedToLayers() {
    if (!this.sceneManager || !Array.isArray(this.sceneLayers) || this.sceneLayers.length === 0) return;
    const hasPendingAsyncModels = !!(
      this.isRestoringScene ||
      (this._pendingModelSavedStates && this._pendingModelSavedStates.size > 0) ||
      (this._loadingUrls && this._loadingUrls.size > 0) ||
      (this._pendingModelLoads && this._pendingModelLoads.size > 0) ||
      (this._inFlightModelLoads && this._inFlightModelLoads.size > 0) ||
      (this.sceneModules && this.sceneModules.pending.size > 0)  // 0.8.7: layers may list module parts not built yet
    );
    const assignedSet = new Set();
    for (const l of this.sceneLayers) {
      if (l && Array.isArray(l.objectIds)) {
        if (!hasPendingAsyncModels) {
          l.objectIds = l.objectIds.filter(oid => oid && oid !== 'grid_default' && this._layerMemberAlive(oid));
        } else {
          l.objectIds = l.objectIds.filter(oid => oid && oid !== 'grid_default');
        }
        for (const oid of l.objectIds) assignedSet.add(oid);
      }
    }

    const hasDescendantAssigned = (nodeId) => {
      const r = this.sceneManager.sceneObjects.get(nodeId);
      if (!r || !Array.isArray(r.childrenIds)) return false;
      for (const cid of r.childrenIds) {
        if (assignedSet.has(cid) || hasDescendantAssigned(cid)) return true;
      }
      return false;
    };
    const localLayers = this.sceneLayers.filter(l => l && !l.sourcePort && !l.isFromStageIn);

    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data || id === 'grid_default' || rec.data.type === 'grid') continue;
      if (rec.data.type === 'camera_trajectory_curve' || rec.data.type === 'trajectory_control_point' || rec.data.type === 'trajectory_tangent_handle') continue;
      if (rec.parentId) continue;

      if (assignedSet.has(id) || hasDescendantAssigned(id)) continue;
      if (rec.data._unlinkedFromLayers) continue;

      if (rec.data.sourcePortName || rec.isFromSceneIn || rec.data.isFromSceneIn) {
        const portLayer = this.sceneLayers.find(l => l && l.sourcePort === rec.data.sourcePortName);
        if (portLayer) {
          if (!Array.isArray(portLayer.objectIds)) portLayer.objectIds = [];
          portLayer.objectIds.push(id);
          assignedSet.add(id);
          continue;
        }
      }
      if (localLayers.length === 1) {
        const targetLocal = localLayers[0];
        if (!Array.isArray(targetLocal.objectIds)) targetLocal.objectIds = [];
        targetLocal.objectIds.push(id);
        assignedSet.add(id);
      }
    }
  }

  getSceneLayerStyleForObject(objectId) {
    if (!objectId || !Array.isArray(this.sceneLayers) || this.sceneLayers.length === 0) return null;
    let rootId = objectId;
    let rec = this.sceneManager?.sceneObjects?.get(objectId);
    while (rec && rec.parentId && this.sceneManager.sceneObjects.has(rec.parentId)) {
      rootId = rec.parentId;
      rec = this.sceneManager.sceneObjects.get(rootId);
    }
    const matchingEntries = [];
    for (let i = 0; i < this.sceneLayers.length; i++) {
      const layer = this.sceneLayers[i];
      if (!layer || !Array.isArray(layer.objectIds)) continue;
      if (layer.objectIds.includes(objectId) || layer.objectIds.includes(rootId)) {
        matchingEntries.push({ layer, index: i });
      }
    }
    if (matchingEntries.length === 0) return null;
    const selectedMatch = matchingEntries.find(e => e.layer.id === this.selectedSceneLayerId);
    const primaryMatch = selectedMatch
      || matchingEntries.find(e => !e.layer.allowSharedObjects)
      || matchingEntries[matchingEntries.length - 1];
    const color = primaryMatch.layer.color || this.getSceneLayerColor(primaryMatch.index);
    return {
      layer: primaryMatch.layer,
      color
    };
  }

  initInspectorTracksUI() {
    this.ensureDefaultTracksInitialized();

    const slHeader = document.getElementById('scene-layers-header');
    const slBody = document.getElementById('scene-layers-body');
    const btnSlAdd = document.getElementById('btn-scene-layer-add');
    const btnSlRemove = document.getElementById('btn-scene-layer-remove');

    const csHeader = document.getElementById('camera-shots-header');
    const csBody = document.getElementById('camera-shots-body');
    const btnCsPush = document.getElementById('btn-camera-shot-push');

    if (slHeader && slBody) {
      slHeader.onclick = (e) => {
        if (e.target.closest('button')) return;
        if (!Array.isArray(this.sceneLayers) || this.sceneLayers.length === 0) return;
        this.sceneLayersCollapsed = !this.sceneLayersCollapsed;
        slHeader.classList.toggle('collapsed', this.sceneLayersCollapsed);
        slBody.classList.toggle('collapsed', this.sceneLayersCollapsed);
        this.renderSceneLayersTracks();
      };
    }

    if (btnSlAdd) {
      btnSlAdd.onclick = (e) => {
        e.stopPropagation();
        if (this.sceneLayersCollapsed) {
          this.sceneLayersCollapsed = false;
          slHeader?.classList.remove('collapsed');
          slBody?.classList.remove('collapsed');
        }
        this.addSceneLayerTrack();
      };
    }

    if (btnSlRemove) {
      btnSlRemove.onclick = (e) => {
        e.stopPropagation();
        this.removeSceneLayerTrack(null, false, btnSlRemove);
      };
    }

    if (csHeader && csBody) {
      csHeader.onclick = (e) => {
        if (e.target.closest('button')) return;
        if (!Array.isArray(this.cameraShots) || this.cameraShots.length === 0) return;
        this.cameraShotsCollapsed = !this.cameraShotsCollapsed;
        csHeader.classList.toggle('collapsed', this.cameraShotsCollapsed);
        csBody.classList.toggle('collapsed', this.cameraShotsCollapsed);
        this.renderCameraShotsTracks();
      };
    }

    if (btnCsPush) {
      btnCsPush.onclick = (e) => {
        e.stopPropagation();
        this.pushSelectedShotsToViewports();
      };
    }

    const shHeader = document.getElementById('scene-hierarchy-header');
    const shBody = document.getElementById('scene-hierarchy-body');
    if (shHeader && shBody) {
      shHeader.onclick = (e) => {
        if (e.target.closest('button')) return;
        const listEl = document.getElementById('outliner-items');
        if (!listEl || listEl.children.length === 0) return;
        this.sceneHierarchyCollapsed = !this.sceneHierarchyCollapsed;
        shHeader.classList.toggle('collapsed', this.sceneHierarchyCollapsed);
        shBody.classList.toggle('collapsed', this.sceneHierarchyCollapsed);
        shBody.style.display = this.sceneHierarchyCollapsed ? 'none' : '';
        listEl.style.display = this.sceneHierarchyCollapsed ? 'none' : '';
      };
    }
  }

  ensureDefaultCameraState(camRec) {
    if (!camRec || !camRec.data || (camRec.data.type !== 'camera' && camRec.data.type !== 'camera_ref')) return null;
    if (!camRec.defaultCameraState) {
      const d = camRec.data;
      const bsp = camRec.baseStagingPose || camRec.basePose || camRec.initialPose || {
        pos: [...(d.pos || [0, 1.25, 3.8])],
        rot: [...(d.rot || [-5.2, 0, 0])],
        fov: d.userFov || d.fov || 50,
        far: d.userFar !== undefined ? d.userFar : (d.far !== undefined ? d.far : 100)
      };
      camRec.defaultCameraState = {
        pos: [...(bsp.pos || d.pos || [0, 1.25, 3.8])],
        rot: [...(bsp.rot || d.rot || [-5.2, 0, 0])],
        fov: d.userFov || bsp.fov || d.fov || 50,
        userFov: d.userFov || bsp.fov || d.fov || 50,
        focalLengthMm: d.focalLengthMm || (this.sceneManager?.fovToFocalLength ? this.sceneManager.fovToFocalLength(d.userFov || d.fov || 50) : 35),
        hasUserCustomFov: !!d.hasUserCustomFov,
        far: d.userFar !== undefined ? d.userFar : (bsp.far !== undefined ? bsp.far : (d.far !== undefined ? d.far : 100)),
        userFar: d.userFar !== undefined ? d.userFar : (bsp.far !== undefined ? bsp.far : (d.far !== undefined ? d.far : 100)),
        focusDistance: d.focusDistance !== undefined ? d.focusDistance : 3.8,
        autoFocusTarget: !!d.autoFocusTarget,
        targetObjectId: d.targetObjectId || '',
        targetObjectName: d.targetObjectName || 'target',
        targetObjectPos: Array.isArray(d.targetObjectPos) ? [...d.targetObjectPos] : null,
        aimMode: d.aimMode || 'free',
        targetAnchor: d.targetAnchor || 'chest',
        aimDamping: d.aimDamping !== undefined ? d.aimDamping : 0.35,
        framingOffsetX: d.framingOffsetX || 0,
        framingOffsetY: d.framingOffsetY || 0,
        dutchAngle: d.dutchAngle || 0,
        hudGuideMode: d.hudGuideMode || 'all',
        shotBlockPreset: d.shotBlockPreset || null,
        shotBlockOffset: d.shotBlockOffset ? JSON.parse(JSON.stringify(d.shotBlockOffset)) : null,
        basePose: camRec.basePose ? JSON.parse(JSON.stringify(camRec.basePose)) : (d.basePose ? JSON.parse(JSON.stringify(d.basePose)) : null),
        baseStagingPose: camRec.baseStagingPose ? JSON.parse(JSON.stringify(camRec.baseStagingPose)) : JSON.parse(JSON.stringify(bsp)),
        isHoudiniAligned: !!(camRec.isHoudiniAligned || d.isHoudiniAligned),
        originalKeyframes: d.originalKeyframes ? JSON.parse(JSON.stringify(d.originalKeyframes)) : null,
        motionKeyframes: d.motionKeyframes ? JSON.parse(JSON.stringify(d.motionKeyframes)) : null,
        bezierTrajectory: d.bezierTrajectory ? JSON.parse(JSON.stringify(d.bezierTrajectory)) : null,
        motionPresetName: d.motionPresetName || 'reset'
      };
    }
    return camRec.defaultCameraState;
  }

  getRowSegmentsForShot(shotOrId) {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length === 0 || !shotOrId) return [];
    let targetShot = null;
    if (typeof shotOrId === 'object') {
      targetShot = shotOrId;
    } else {
      targetShot = this.cameraShots.find(s => s && (s.id === shotOrId || s.rowId === shotOrId || s.name === shotOrId)) || null;
    }
    const rowKey = targetShot ? (targetShot.rowId || targetShot.id) : String(shotOrId);
    const defStart = this.engine?.startFrame || 0;
    const defEnd = Math.max(defStart + 1, this.engine?.totalFrames || 120);
    return this.cameraShots
      .filter(s => s && (s.rowId || s.id) === rowKey)
      .sort((a, b) => {
        const sa = a.start !== undefined ? a.start : defStart;
        const sb = b.start !== undefined ? b.start : defStart;
        if (sa !== sb) return sa - sb;
        const ea = a.end !== undefined ? a.end : defEnd;
        const eb = b.end !== undefined ? b.end : defEnd;
        if (ea !== eb) return ea - eb;
        return this.cameraShots.indexOf(a) - this.cameraShots.indexOf(b);
      });
  }

  // -----------------------------------------------------------------------------------------------------------------
  // 0.8.4 Shot Edit rules — one panel, every camera:
  //   * every camera has ONE main track (its own keys / path / Camera Control); the Blade splits it into segments
  //   * a camera gets more tracks only from Imp Cam (a baked copy of another camera; the source stays untouched)
  //   * segments on one track never overlap (touching is fine: next.start >= prev.end) and never Mix with each other;
  //     Mix only joins two tracks of the SAME camera — cameras exchange data only through Imp Cam
  // -----------------------------------------------------------------------------------------------------------------
  _shotTimes(s) {
    const defStart = this.engine?.startFrame || 0;
    const defEnd = Math.max(defStart + 1, this.engine?.totalFrames || 120);
    const st = (s && s.start !== undefined && s.start !== null) ? Number(s.start) : defStart;
    const ed = (s && s.end !== undefined && s.end !== null) ? Number(s.end) : defEnd;
    return [st, ed];
  }

  _isHeadlessStage() {
    try {
      return /[?&]rt_headless=/.test(window.location.search || '') || !!window.__RT_HEADLESS__;
    } catch (e) {
      return false;
    }
  }

  isShotEditPanelVisible() {
    const ce = this.curveEditor;
    return !!(ce && ce.activeEditorMode === 'shots' && !ce.isCollapsed);
  }

  // The local main track of a camera (rowId), or null. Upstream (stage_in) shots are not local tracks.
  getMainRowKeyForCamera(camId) {
    if (!camId) return null;
    for (const s of (this.cameraShots || [])) {
      if (s && !s.isFromStageIn && !s.isImportedCameraShot && s.cameraId === camId) {
        return s.rowId || s.id;
      }
    }
    return null;
  }

  // Does the camera already have a track of its own (local main track or a locked upstream track)?
  cameraHasOwnShotTrack(camId) {
    if (!camId) return false;
    return (this.cameraShots || []).some(s => s && !s.isImportedCameraShot
      && (s.cameraId === camId || this.syncShotCameraMetadata(s)?.data?.id === camId));
  }

  // First overlapping pair on a track, or null. `candidate` ({id?, start, end}) is checked as if it were on the track
  // (replacing the shot with the same id).
  findShotRowOverlap(rowKey, candidate = null) {
    if (!rowKey) return null;
    const segs = [];
    for (const s of (this.cameraShots || [])) {
      if (!s || (s.rowId || s.id) !== rowKey) continue;
      if (candidate && candidate.id && s.id === candidate.id) continue;
      const [st, ed] = this._shotTimes(s);
      segs.push({ shot: s, st, ed });
    }
    if (candidate) {
      const [st, ed] = this._shotTimes(candidate);
      segs.push({ shot: candidate, st, ed });
    }
    segs.sort((a, b) => (a.st - b.st) || (a.ed - b.ed));
    for (let k = 1; k < segs.length; k++) {
      if (segs[k].st < segs[k - 1].ed) return [segs[k - 1].shot, segs[k].shot];
    }
    return null;
  }

  checkShotMixRule(a, b) {
    if (!a || !b) return { ok: false, reason: '需要选中两个片段' };
    if ((a.rowId || a.id) === (b.rowId || b.id)) {
      return { ok: false, reason: '同一条轨道上的片段不做 Mix（它们首尾相接即可）；要转场，请在另一条轨道（Imp Cam 导入的轨道）上做' };
    }
    const ca = a.cameraId || this.syncShotCameraMetadata(a)?.data?.id || null;
    const cb = b.cameraId || this.syncShotCameraMetadata(b)?.data?.id || null;
    if (ca && cb && ca !== cb) {
      return { ok: false, reason: `「${a.name}」和「${b.name}」属于不同相机：相机之间只通过 Imp Cam 交换数据，先把一台相机 Imp Cam 导入另一台，再在同一台相机的两条轨道之间 Mix` };
    }
    return { ok: true };
  }

  findShotOverlapInRows(rowKeys) {
    for (const rk of (rowKeys || [])) {
      const ov = this.findShotRowOverlap(rk);
      if (ov) return ov;
    }
    return null;
  }

  describeShotOverlap(ov) {
    if (!ov) return '';
    const fmt = (s) => {
      const [st, ed] = this._shotTimes(s);
      return `「${s.name || s.id}」${st}–${ed}F`;
    };
    return `${fmt(ov[0])} 和 ${fmt(ov[1])} 会在同一条轨道上重叠`;
  }

  // The camera a Shot Edit tool acts on: the selected shot's camera, else the only camera.
  getShotEditContextCameraId() {
    const sel = this.selectedCameraShotId ? (this.cameraShots || []).find(s => s && s.id === this.selectedCameraShotId) : null;
    if (sel) {
      const cid = this.syncShotCameraMetadata(sel)?.data?.id || sel.cameraId;
      if (cid) return cid;
    }
    const cams = this.sceneManager?.getCameras?.() || [];
    if (cams.length === 1) return cams[0]?.data?.id || null;
    return null;
  }

  // "Open / click Shot Edit": every camera in the scene gets its own track. UI only (never in a headless render or
  // while a scene is being restored), so loading a project never changes what it renders.
  ensureShotTracksForAllCameras(options = {}) {
    if (this.isRestoringScene || this._isHeadlessStage() || !this.sceneManager?.getCameras) return 0;
    if (!Array.isArray(this.cameraShots)) this.cameraShots = [];
    let created = 0;
    const keepSel = this.selectedCameraShotId;
    const keepSelIds = Array.isArray(this.selectedCameraShotIds) ? [...this.selectedCameraShotIds] : [];
    for (const cRec of this.sceneManager.getCameras()) {
      const cid = cRec?.data?.id;
      if (!cid || this.cameraHasOwnShotTrack(cid)) continue;
      const s = this.ensureCameraShotTrackForCamera(cid, { skipRender: true, skipNotify: true });
      if (s) created++;
    }
    if (created > 0) {
      if (keepSel) {
        this.selectedCameraShotId = keepSel;
        this.selectedCameraShotIds = keepSelIds;
      }
      if (!options.skipNotify) this.notifyChange?.();
    }
    return created;
  }

  getActiveSelectedShotForCamera(camId) {
    if (!camId || !this.selectedCameraShotId) return null;
    const shot = (this.cameraShots || []).find(s => s && s.id === this.selectedCameraShotId);
    if (!shot || shot.isFromStageIn) return null;
    const r = this.syncShotCameraMetadata(shot);
    if ((r && r.data?.id === camId) || shot.cameraId === camId) {
      return shot;
    }
    return null;
  }

  recordCameraEditForActiveShotOrDefault(camId, patch = {}) {
    if (!camId || !patch || typeof patch !== 'object') return;
    const camRec = this.sceneManager?.sceneObjects?.get(camId);
    if (!camRec) return;
    this.ensureDefaultCameraState(camRec);

    const applyPatchToOverrideObj = (ovObj) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) {
          ovObj[k] = (v !== null && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v;
        }
      }
      if (patch.pos || patch.rot || patch.fov !== undefined || patch.far !== undefined || patch.userFov !== undefined || patch.userFar !== undefined) {
        const curBsp = ovObj.baseStagingPose || camRec.baseStagingPose || camRec.defaultCameraState?.baseStagingPose || {};
        ovObj.baseStagingPose = {
          pos: [...(patch.pos || curBsp.pos || camRec.data.pos || [0, 1.25, 3.8])],
          rot: [...(patch.rot || curBsp.rot || camRec.data.rot || [-5.2, 0, 0])],
          fov: patch.userFov || patch.fov || curBsp.fov || camRec.data.fov || 50,
          far: patch.userFar !== undefined ? patch.userFar : (patch.far !== undefined ? patch.far : (curBsp.far !== undefined ? curBsp.far : (camRec.data.far || 100)))
        };
      }
    };

    const activeShot = this.getActiveSelectedShotForCamera(camId);
    if (activeShot && !activeShot.isFromStageIn) {
      if (!activeShot.cameraOverrides || typeof activeShot.cameraOverrides !== 'object') {
        activeShot.cameraOverrides = {};
      }
      applyPatchToOverrideObj(activeShot.cameraOverrides);
      const rowSegs = this.getRowSegmentsForShot(activeShot);
      if (rowSegs.length > 1) {
        for (const seg of rowSegs) {
          if (seg && seg.id !== activeShot.id && !seg.isFromStageIn) {
            seg.cameraOverrides = JSON.parse(JSON.stringify(activeShot.cameraOverrides));
          }
        }
      }
    } else {
      // When manipulating the camera without a specific Shot selected for it (e.g. after saving & reopening file),
      // sync any existing cameraOverrides on shots bound to this camera so stale shot overrides never lock or snap the camera back!
      for (const s of (this.cameraShots || [])) {
        if (!s || s.isFromStageIn) continue;
        const r = this.syncShotCameraMetadata(s);
        if ((r && r.data?.id === camId) || s.cameraId === camId) {
          if (s.cameraOverrides && typeof s.cameraOverrides === 'object' && Object.keys(s.cameraOverrides).length > 0) {
            applyPatchToOverrideObj(s.cameraOverrides);
          }
        }
      }
    }

    // Always keep the camera's baseline defaultCameraState and localOverrides up to date!
    const def = camRec.defaultCameraState;
    if (def) {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) {
          def[k] = (v !== null && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v;
        }
      }
      if (patch.keyframes && !patch.originalKeyframes) {
        def.originalKeyframes = JSON.parse(JSON.stringify(patch.keyframes));
      }
      if (patch.pos || patch.rot || patch.fov !== undefined || patch.far !== undefined || patch.userFov !== undefined || patch.userFar !== undefined) {
        def.baseStagingPose = {
          pos: [...(patch.pos || def.pos || [0, 1.25, 3.8])],
          rot: [...(patch.rot || def.rot || [-5.2, 0, 0])],
          fov: patch.userFov || patch.fov || def.userFov || def.fov || 50,
          far: patch.userFar !== undefined ? patch.userFar : (patch.far !== undefined ? patch.far : (def.userFar !== undefined ? def.userFar : 100))
        };
      }
    }
    this.recordLocalOverride?.(camId, patch);
  }

  getEffectiveCameraStateForShot(camRec, shot = null) {
    if (!camRec || !camRec.data) return null;
    const d = camRec.data;
    const bsp = camRec.baseStagingPose || camRec.basePose || d.baseStagingPose || d.basePose || {
      pos: [...(d.pos || [0, 1.25, 3.8])],
      rot: [...(d.rot || [-5.2, 0, 0])],
      fov: d.userFov || d.fov || 50,
      far: d.userFar !== undefined ? d.userFar : (d.far !== undefined ? d.far : 100)
    };
    // v0.5.8.8 Direction 4 (Single Source of Truth):
    // Layer 1 (Camera Base Transform & Keyframes) ALWAYS reads directly from camRec.data.
    // Only upstream read-only stage_in shots may carry frozen cameraOverrides from an upstream node.
    const eff = {
      pos: [...(bsp.pos || d.pos || [0, 1.25, 3.8])],
      rot: [...(bsp.rot || d.rot || [-5.2, 0, 0])],
      fov: d.userFov || bsp.fov || d.fov || 50,
      userFov: d.userFov || bsp.fov || d.fov || 50,
      focalLengthMm: d.focalLengthMm || (this.sceneManager?.fovToFocalLength ? this.sceneManager.fovToFocalLength(d.userFov || d.fov || 50) : 35),
      hasUserCustomFov: !!d.hasUserCustomFov,
      far: d.userFar !== undefined ? d.userFar : (bsp.far !== undefined ? bsp.far : (d.far !== undefined ? d.far : 100)),
      userFar: d.userFar !== undefined ? d.userFar : (bsp.far !== undefined ? bsp.far : (d.far !== undefined ? d.far : 100)),
      focusDistance: d.focusDistance !== undefined ? d.focusDistance : 3.8,
      autoFocusTarget: !!d.autoFocusTarget,
      targetObjectId: d.targetObjectId || '',
      targetObjectName: d.targetObjectName || 'target',
      targetObjectPos: Array.isArray(d.targetObjectPos) ? [...d.targetObjectPos] : null,
      aimMode: d.aimMode || 'free',
      targetAnchor: d.targetAnchor || 'chest',
      aimDamping: d.aimDamping !== undefined ? d.aimDamping : 0.35,
      framingOffsetX: d.framingOffsetX || 0,
      framingOffsetY: d.framingOffsetY || 0,
      dutchAngle: d.dutchAngle || 0,
      hudGuideMode: d.hudGuideMode || 'all',
      shotBlockPreset: d.shotBlockPreset || null,
      shotBlockOffset: d.shotBlockOffset ? JSON.parse(JSON.stringify(d.shotBlockOffset)) : null,
      basePose: camRec.basePose || d.basePose || null,
      baseStagingPose: bsp,
      isHoudiniAligned: !!(camRec.isHoudiniAligned || d.isHoudiniAligned),
      originalKeyframes: d.originalKeyframes || null,
      motionKeyframes: d.motionKeyframes || null,
      bezierTrajectory: d.bezierTrajectory || null,
      motionPresetName: d.motionPresetName || 'reset'
    };

    const ov = (shot && shot.isFromStageIn && shot.cameraOverrides && typeof shot.cameraOverrides === 'object')
      ? shot.cameraOverrides
      : null;
    if (!ov) return eff;

    for (const k of [
      'pos', 'rot', 'fov', 'userFov', 'focalLengthMm', 'hasUserCustomFov',
      'far', 'userFar', 'focusDistance', 'autoFocusTarget',
      'targetObjectId', 'targetObjectName', 'targetObjectPos',
      'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle',
      'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset', 'basePose', 'baseStagingPose',
      'isHoudiniAligned', 'motionKeyframes', 'bezierTrajectory', 'motionPresetName'
    ]) {
      if (ov[k] !== undefined) {
        eff[k] = Array.isArray(ov[k]) ? [...ov[k]] : ((ov[k] !== null && typeof ov[k] === 'object') ? { ...ov[k] } : ov[k]);
      }
    }
    return eff;
  }

  applyShotEffectiveCameraStateToRecord(camId, shot = null) {
    if (!camId || !this.sceneManager?.sceneObjects.has(camId)) return;
    const camRec = this.sceneManager.sceneObjects.get(camId);
    if (!camRec || !camRec.data || (camRec.data.type !== 'camera' && camRec.data.type !== 'camera_ref')) return;
    // v0.5.8.8 Single Source of Truth: never clobber camRec.data.pos/rot with stale shot.cameraOverrides!
    this.ensureDefaultCameraState(camRec);
  }

  clearCameraShotSelection() {
    const prevShot = this.selectedCameraShotId
      ? (this.cameraShots || []).find(s => s && s.id === this.selectedCameraShotId)
      : null;
    const prevCamRec = prevShot ? this.syncShotCameraMetadata(prevShot) : null;
    const prevCamId = prevCamRec?.data?.id || prevShot?.cameraId || null;

    this.selectedCameraShotId = null;
    this.selectedCameraShotIds = [];

    if (prevCamId && this.sceneManager?.sceneObjects?.has(prevCamId)) {
      this.applyShotEffectiveCameraStateToRecord(prevCamId, null);
      this.recomputeCameraShotBindingsForCamera(prevCamId);
    }
    this.renderCameraShotsTracks();
    this.updateInspector?.();
    this.curveEditor?.draw?.();
    this.sceneManager?.render?.();
    this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
  }

  selectCameraShotTrack(shotId, isCtrlMulti = false, rerender = false) {
    if (!shotId) return;
    this.activeSelectionContext = 'camera_shots';
    try { window.focus(); } catch (err) {}
    if (!Array.isArray(this.selectedCameraShotIds)) {
      this.selectedCameraShotIds = this.selectedCameraShotId ? [this.selectedCameraShotId] : [];
    }
    if (isCtrlMulti) {
      const idx = this.selectedCameraShotIds.indexOf(shotId);
      if (idx !== -1 && this.selectedCameraShotIds.length > 1) {
        this.selectedCameraShotIds.splice(idx, 1);
        this.selectedCameraShotId = this.selectedCameraShotIds[this.selectedCameraShotIds.length - 1] || null;
      } else if (idx === -1) {
        this.selectedCameraShotIds.push(shotId);
        this.selectedCameraShotId = shotId;
      } else {
        this.selectedCameraShotId = shotId;
      }
    } else {
      this.selectedCameraShotIds = [shotId];
      this.selectedCameraShotId = shotId;
    }

    // Update DOM selection highlight immediately on every segment bar (.shot-track-bar) before any camera/inspector sync
    if (rerender) {
      this.renderCameraShotsTracks();
    } else {
      const container = document.getElementById('camera-shots-tracks');
      if (container) {
        const selSet = new Set(this.selectedCameraShotIds);
        container.querySelectorAll('.shot-track-bar').forEach(barEl => {
          const sid = barEl.dataset.shotId || barEl.closest('.inspector-track-lane')?.dataset?.id;
          const isSel = !!(sid && (selSet.has(sid) || sid === this.selectedCameraShotId));
          barEl.classList.toggle('selected', isSel);
          const ccBtn = barEl.querySelector('button.track-cc-trigger:not(.minus-btn)');
          if (ccBtn) {
            ccBtn.classList.toggle('active', isSel && ccBtn.textContent !== '+');
          }
        });
      }
    }

    const activeShot = (this.cameraShots || []).find(s => s && s.id === this.selectedCameraShotId);
    const resolvedRec = activeShot ? this.syncShotCameraMetadata(activeShot) : null;
    if (resolvedRec && resolvedRec.data?.id) {
      const targetCamId = resolvedRec.data.id;
      this.applyShotEffectiveCameraStateToRecord(targetCamId, activeShot);
      // 0.8.4: selecting another segment of the camera that is already active does no camera / viewport work
      // (bindings only change when tracks change, and those paths recompute themselves); with several panes open,
      // only the active pane switches camera instead of every pane.
      const sameCamActive = this.sceneManager?.activeCameraId === targetCamId;
      if (!sameCamActive) {
        this.recomputeCameraShotBindingsForCamera?.(targetCamId);
        const prevSuppress = !!this._inShotSelectCameraSwitch;
        this._inShotSelectCameraSwitch = true;
        try {
          const multi = this.sceneManager?.viewportLayout && this.sceneManager.viewportLayout !== 'single';
          if (multi && Array.isArray(this.sceneManager.paneCameraIds)) {
            const pi = this.sceneManager.activePaneIndex || 0;
            if (this.sceneManager.paneViews?.[pi] === 'director' || this.sceneManager.paneCameraIds[pi]) {
              this.sceneManager.paneCameraIds[pi] = targetCamId;
            }
            this.setActiveCamera(targetCamId, true, false);
          } else {
            this.setActiveCamera(targetCamId, true, true);
          }
        } finally {
          this._inShotSelectCameraSwitch = prevSuppress;
        }
      }
      if (!this.activeShotCameraPickId) {
        this.gizmoManager?.attachToObject?.(targetCamId);
      }
      this.syncViewportLayoutUI?.();
      this.updateCameraPaneAspectBorders?.();
      this.updateInspector?.();
      this.curveEditor?.draw?.();
    }
    this.activeSelectionContext = 'camera_shots';
    this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
  }

  syncShotCameraMetadata(shot) {
    if (!shot || !this.sceneManager) return null;
    if (!shot.cameraId && !shot.cameraName && !shot.qualifiedCameraName) {
      return null;
    }
    const camRec = this.sceneManager.resolveCameraRecordBySpec
      ? this.sceneManager.resolveCameraRecordBySpec(shot)
      : (shot.cameraId ? this.sceneManager.sceneObjects.get(shot.cameraId) : null);
    if (camRec && camRec.data) {
      shot.cameraId = camRec.data.id;
      shot.cameraName = camRec.data.name || shot.cameraName || camRec.data.id;
      const rootInfo = this.sceneManager.getCameraRootObjectInfo
        ? this.sceneManager.getCameraRootObjectInfo(camRec)
        : { rootObjectId: camRec.rootObjectId || null, rootObjectName: camRec.rootObjectName || null, qualifiedName: camRec.data.name || camRec.data.id };
      shot.rootObjectId = rootInfo.rootObjectId || null;
      shot.rootObjectName = rootInfo.rootObjectName || null;
      shot.qualifiedCameraName = rootInfo.qualifiedName || shot.cameraName;
      return camRec;
    }
    return null;
  }

  // A camera picked by the user (outliner / viewport): Shot Edit shows it — its track gets selected (keeps the current
  // selection when it already belongs to this camera). There is only one Shot Edit panel (0.8.5).
  focusShotEditOnCamera(camId) {
    const rec = camId ? this.sceneManager?.sceneObjects?.get(camId) : null;
    if (!rec || (rec.data?.type !== 'camera' && rec.data?.type !== 'camera_ref')) return;
    this.ensureCameraShotTrackForCamera(camId, { skipRender: true, skipNotify: true });
    const curSel = this.selectedCameraShotId ? (this.cameraShots || []).find(s => s && s.id === this.selectedCameraShotId) : null;
    if (!curSel || curSel.cameraId !== camId) {
      const mk = this.getMainRowKeyForCamera(camId);
      const seg = mk ? this.getRowSegmentsForShot(mk)[0] : this.getActiveEnabledShotForCamera(camId);
      if (seg) {
        this.selectedCameraShotId = seg.id;
        this.selectedCameraShotIds = [seg.id];
      }
    }
    if (this.curveEditor && this.curveEditor.activeEditorMode === 'shots' && !this.curveEditor.isCollapsed) {
      this.renderCameraShotsTracks();
    }
  }

  // Shot Edit tab opened / clicked: every camera gets its track (ensure runs inside renderCameraShotsTracks).
  openShotEditPanel() {
    this.renderCameraShotsTracks();
    this.updateInspector?.();
  }

  getShotEditCameraDisplayName(camId) {
    if (!camId) return 'Camera';
    const rec = this.sceneManager?.sceneObjects?.get(camId);
    if (rec && rec.data?.name) {
      return String(rec.data.name);
    }
    const shot = (this.cameraShots || []).find(s => s && s.cameraId === camId && (s.cameraName || s.qualifiedCameraName));
    if (shot) {
      return String(shot.cameraName || shot.qualifiedCameraName);
    }
    return String(camId);
  }

  getShotsForCamera(camId) {
    if (!camId || !Array.isArray(this.cameraShots)) return [];
    return this.cameraShots.filter(s => {
      if (!s) return false;
      if (s.cameraId === camId) return true;
      const r = this.syncShotCameraMetadata(s);
      return r?.data?.id === camId;
    });
  }

  getActiveEnabledShotForCamera(camId) {
    const shots = this.getShotsForCamera(camId);
    if (shots.length === 0) return null;
    const enabledShots = shots.filter(s => s.enabled !== false);
    if (enabledShots.length > 0) {
      const sel = enabledShots.find(s => s.id === this.selectedCameraShotId);
      if (sel) {
        const segs = this.getRowSegmentsForShot(sel);
        return segs[0] || sel;
      }
      const segs = this.getRowSegmentsForShot(enabledShots[0]);
      return segs[0] || enabledShots[0];
    }
    const segs = this.getRowSegmentsForShot(shots[0]);
    return segs[0] || shots[0];
  }

  activateExclusiveShotRowForCamera(targetShot) {
    if (!targetShot || !Array.isArray(this.cameraShots)) return;
    const camRec = this.syncShotCameraMetadata(targetShot);
    const camId = camRec?.data?.id || targetShot.cameraId || this.getShotEditContextCameraId();
    if (!camId) {
      for (const seg of this.getRowSegmentsForShot(targetShot)) {
        if (seg) seg.enabled = true;
      }
      return;
    }

    // Collect all shots on this camera that belong to targetShot's row OR are linked to targetShot via Chain / Mix / Ripple
    const camShots = this.getShotsForCamera(camId);
    const activeIds = new Set();
    const queue = [targetShot];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || activeIds.has(cur.id)) continue;
      activeIds.add(cur.id);
      const rKey = cur.rowId || cur.id;
      for (const peer of camShots) {
        if (!peer || activeIds.has(peer.id)) continue;
        const sameRow = (peer.rowId || peer.id) === rKey;
        const sameChain = !!(cur.chainGroupId && peer.chainGroupId === cur.chainGroupId);
        const sameRipple = !!(cur.rippleGroupId && peer.rippleGroupId === cur.rippleGroupId);
        const sameMix = this._getShotMixLinks(cur).some(ml => ml.partnerId === peer.id);
        if (sameRow || sameChain || sameRipple || sameMix) {
          queue.push(peer);
        }
      }
    }

    for (const s of camShots) {
      if (!s || s.isFromStageIn) continue;
      if (activeIds.has(s.id)) {
        s.enabled = true;
      }
    }

    this.recomputeCameraShotBindingsForCamera(camId);
  }

  pushSelectedShotsToViewports() {
    if (!this.sceneManager) return;
    if (!Array.isArray(this.selectedCameraShotIds)) {
      this.selectedCameraShotIds = this.selectedCameraShotId ? [this.selectedCameraShotId] : [];
    }
    const validMap = new Map();
    for (const s of (this.cameraShots || [])) {
      if (s && s.id) validMap.set(s.id, s);
    }
    let rawSelectedShots = this.selectedCameraShotIds.map(id => validMap.get(id)).filter(Boolean);
    if (rawSelectedShots.length === 0 && this.selectedCameraShotId && validMap.has(this.selectedCameraShotId)) {
      rawSelectedShots = [validMap.get(this.selectedCameraShotId)];
    }
    if (rawSelectedShots.length === 0 && this.cameraShots?.length > 0) {
      rawSelectedShots = [this.cameraShots[0]];
    }
    // 0.8.5: one view per selected track bar (in selection order), segments of one track included
    const selectedShots = [...new Map(rawSelectedShots.map(x => [x.id, x])).values()];
    if (selectedShots.length === 0) return;

    const resolveShotCam = (shot) => {
      const rec = this.syncShotCameraMetadata(shot);
      if (rec && rec.data?.id) return rec.data.id;
      if (shot?.cameraId && this.sceneManager.sceneObjects.has(shot.cameraId)) {
        return shot.cameraId;
      }
      return this.sceneManager.activeCameraId || this.sceneManager.getCameras()[0]?.data?.id || null;
    };

    if (!this.sceneManager.paneCameraIds) this.sceneManager.paneCameraIds = [null, null, null, null];
    if (!this.sceneManager.paneShotNames) this.sceneManager.paneShotNames = [null, null, null, null];
    if (!this.sceneManager.paneShotIds) this.sceneManager.paneShotIds = [null, null, null, null];

    if (selectedShots.length === 1) {
      const s0 = selectedShots[0];
      const cam0 = resolveShotCam(s0);
      this.sceneManager.viewportLayout = 'single';
      this.sceneManager.paneViews = [cam0 ? 'director' : 'orbit', 'director', 'left', 'right'];
      this.sceneManager.paneCameraIds = [cam0, null, null, null];
      this.sceneManager.paneShotNames = [s0.name, null, null, null];
      this.sceneManager.paneShotIds = [s0.id, null, null, null];
      // 0.8.5: one camera view plays the edit; put the playhead inside the previewed shot so it is the one on screen
      const f0 = Number(this.engine?.currentFrame || 0);
      if (this.engine && (f0 < Number(s0.start ?? 0) || f0 >= Number(s0.end ?? f0 + 1))) {
        this.engine.setFrame(Number(s0.start ?? 0));
        this.needsFrameEvaluation = true;
      }
      this.sceneManager.activePaneIndex = 0;
      this.sceneManager.activeCameraMode = cam0 ? 'director' : 'orbit';
      if (cam0) this.setActiveCamera(cam0, true, false);
    } else if (selectedShots.length === 2) {
      const [s0, s1] = selectedShots;
      const cam0 = resolveShotCam(s0);
      const cam1 = resolveShotCam(s1);
      // Toggle between top/bottom split ('split-v') and left/right split ('split-h') on repeated push clicks
      const nextLayout = (this.sceneManager.viewportLayout === 'split-v') ? 'split-h' : 'split-v';
      this.sceneManager.viewportLayout = nextLayout;
      this.sceneManager.paneViews = [
        cam0 ? 'director' : 'orbit',
        cam1 ? 'director' : 'orbit',
        'left',
        'right'
      ];
      this.sceneManager.paneCameraIds = [cam0, cam1, null, null];
      this.sceneManager.paneShotNames = [s0.name, s1.name, null, null];
      this.sceneManager.paneShotIds = [s0.id, s1.id, null, null];
      this.sceneManager.activePaneIndex = 0;
      this.sceneManager.activeCameraMode = cam0 ? 'director' : 'orbit';
      if (cam0) this.setActiveCamera(cam0, true, false);
    } else if (selectedShots.length === 3) {
      const [s0, s1, s2] = selectedShots;
      const cam0 = resolveShotCam(s0);
      const cam1 = resolveShotCam(s1);
      const cam2 = resolveShotCam(s2);
      // 0.8.5: three selected track bars -> the 3-view layout (left tall pane + right top / bottom), one camera view each
      this.sceneManager.viewportLayout = 'tri';
      this.sceneManager.paneViews = [
        cam0 ? 'director' : 'orbit',
        cam1 ? 'director' : 'orbit',
        cam2 ? 'director' : 'orbit',
        'orbit'
      ];
      this.sceneManager.paneCameraIds = [cam0, cam1, cam2, null];
      this.sceneManager.paneShotNames = [s0.name, s1.name, s2.name, null];
      this.sceneManager.paneShotIds = [s0.id, s1.id, s2.id, null];
      this.sceneManager.activePaneIndex = 0;
      this.sceneManager.activeCameraMode = cam0 ? 'director' : 'orbit';
      if (cam0) this.setActiveCamera(cam0, true, false);
    } else {
      // 4 or more selected: take the last 4 selected track bars
      const [s0, s1, s2, s3] = selectedShots.slice(-4);
      const cam0 = resolveShotCam(s0);
      const cam1 = resolveShotCam(s1);
      const cam2 = resolveShotCam(s2);
      const cam3 = resolveShotCam(s3);
      this.sceneManager.viewportLayout = 'quad';
      this.sceneManager.paneViews = [
        cam0 ? 'director' : 'orbit',
        cam2 ? 'director' : 'orbit',
        cam1 ? 'director' : 'orbit',
        cam3 ? 'director' : 'orbit'
      ];
      this.sceneManager.paneCameraIds = [cam0, cam2, cam1, cam3];
      this.sceneManager.paneShotNames = [s0.name, s2.name, s1.name, s3.name];
      this.sceneManager.paneShotIds = [s0.id, s2.id, s1.id, s3.id];
      this.sceneManager.activePaneIndex = 0;
      this.sceneManager.activeCameraMode = cam0 ? 'director' : 'orbit';
      if (cam0) this.setActiveCamera(cam0, true, false);
    }

    this.syncViewportLayoutUI?.();
    this.updateCameraPaneAspectBorders?.();
    this.updateDirectorHudOverlay?.();
    this.sceneManager.render();
    this.notifyChange();
  }

  getNextLayerNumber() {
    let maxNum = 0;
    for (const l of (this.sceneLayers || [])) {
      const m = String(l.name || '').match(/^Layer(\d+)$/i);
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    }
    return Math.max(maxNum + 1, (this.sceneLayers?.length || 0) + 1);
  }

  getNextShotNumber(targetCamId = null) {
    const camId = targetCamId !== null ? targetCamId : this.getShotEditContextCameraId();
    const pool = camId ? this.getShotsForCamera(camId) : (this.cameraShots || []);
    let maxNum = 0;
    const uniqueRows = new Set();
    for (const s of pool) {
      if (!s) continue;
      uniqueRows.add(s.rowId || s.id);
      const m = String(s.name || '').match(/^Shot(\d+)$/i);
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    }
    return Math.max(maxNum + 1, uniqueRows.size + 1);
  }

  addSceneLayerTrack(options = {}) {
    this._userDeletedAllSceneLayers = false;
    if (Array.isArray(this.sceneLayers) && this.sceneLayers.length > 0) {
      this.ensureAllSceneObjectsAssignedToLayers();
    }
    const nextNum = this.getNextLayerNumber();
    const colorIdx = this.sceneLayers.length;
    const newLayer = {
      id: options.id || `layer_${Date.now()}_${nextNum}`,
      name: options.name || `Layer${nextNum}`,
      enabled: options.enabled !== undefined ? !!options.enabled : true,
      solo: !!options.solo,
      locked: !!options.locked,
      allowSharedObjects: !!options.allowSharedObjects,
      color: options.color || this.getSceneLayerColor(colorIdx),
      objectIds: Array.isArray(options.objectIds) ? [...options.objectIds] : [],
      sourcePort: options.sourcePort || null
    };
    this.sceneLayers.push(newLayer);
    this.selectedSceneLayerId = newLayer.id;
    this.ensureAllSceneObjectsAssignedToLayers();
    this.renderSceneLayersTracks();
    this.updateOutliner?.();
    this.notifyChange();
    return newLayer;
  }

  closeLayerDeleteConfirmPopover() {
    if (this._activeLayerConfirmCleanup) {
      this._activeLayerConfirmCleanup();
      this._activeLayerConfirmCleanup = null;
    }
    document.querySelectorAll('.rt-layer-confirm-popover').forEach(el => el.remove());
  }

  showLayerDeleteConfirmPopover(anchorEl, layer, objCount, onConfirm) {
    this.closeLayerDeleteConfirmPopover();
    const pop = document.createElement('div');
    pop.className = 'rt-layer-confirm-popover';

    const msg = document.createElement('div');
    msg.className = 'rt-layer-confirm-msg';
    msg.textContent = `「${layer.name || 'Layer'}」包含 ${objCount} 个物体，确定删除该图层轨道及场景中包含的物体吗？`;

    const btns = document.createElement('div');
    btns.className = 'rt-layer-confirm-btns';

    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'rt-layer-confirm-cancel';
    btnCancel.textContent = '取消';
    btnCancel.onclick = (e) => {
      e.stopPropagation();
      this.closeLayerDeleteConfirmPopover();
    };

    const btnOk = document.createElement('button');
    btnOk.type = 'button';
    btnOk.className = 'rt-layer-confirm-ok';
    btnOk.textContent = '确定';
    btnOk.onclick = (e) => {
      e.stopPropagation();
      this.closeLayerDeleteConfirmPopover();
      onConfirm?.();
    };

    btns.appendChild(btnCancel);
    btns.appendChild(btnOk);
    pop.appendChild(msg);
    pop.appendChild(btns);
    document.body.appendChild(pop);

    const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: window.innerWidth - 220, bottom: 80, top: 60, right: window.innerWidth - 190 };
    const popRect = pop.getBoundingClientRect();
    let left = rect.right + 6;
    let top = rect.top - 4;
    if (left + popRect.width > window.innerWidth - 8) {
      left = Math.max(8, rect.left - popRect.width - 6);
    }
    if (left < 8) {
      left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, rect.left));
      top = rect.bottom + 4;
    }
    if (top + popRect.height > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - popRect.height - 8);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    const onDocDown = (ev) => {
      if (!pop.contains(ev.target) && ev.target !== anchorEl) {
        this.closeLayerDeleteConfirmPopover();
      }
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        this.closeLayerDeleteConfirmPopover();
      }
    };
    setTimeout(() => {
      window.addEventListener('pointerdown', onDocDown, true);
      window.addEventListener('keydown', onKeyDown, true);
    }, 0);
    this._activeLayerConfirmCleanup = () => {
      window.removeEventListener('pointerdown', onDocDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }

  removeSceneLayerTrack(targetLayerId = null, forceConfirm = false, anchorEl = null) {
    if (!Array.isArray(this.sceneLayers) || this.sceneLayers.length === 0) return;
    let idx = -1;
    const idToRemove = targetLayerId || this.selectedSceneLayerId;
    if (idToRemove) {
      idx = this.sceneLayers.findIndex(l => l.id === idToRemove);
    }
    // If none selected, target the bottom-most track
    if (idx === -1) {
      idx = this.sceneLayers.length - 1;
    }
    const targetLayer = this.sceneLayers[idx];
    if (!targetLayer) return;

    const validObjIds = (Array.isArray(targetLayer.objectIds) ? targetLayer.objectIds : []).filter(
      oid => oid && oid !== 'grid_default' && this.sceneManager?.sceneObjects?.has(oid)
    );
    const uniqueRootObjIds = new Set(validObjIds.map(oid => {
      let r = this.sceneManager.sceneObjects.get(oid);
      let curId = oid;
      while (r && r.parentId && this.sceneManager.sceneObjects.has(r.parentId)) {
        curId = r.parentId;
        r = this.sceneManager.sceneObjects.get(curId);
      }
      return curId;
    }));

    // If the layer contains objects and user has not confirmed yet, pop up confirmation next to '-' button
    if (uniqueRootObjIds.size > 0 && !forceConfirm) {
      const btnEl = anchorEl || document.getElementById('btn-scene-layer-remove');
      this.showLayerDeleteConfirmPopover(btnEl, targetLayer, uniqueRootObjIds.size, () => {
        this.removeSceneLayerTrack(targetLayer.id, true, btnEl);
      });
      return;
    }

    this.closeLayerDeleteConfirmPopover();
    if (this.activeSceneLayerPick && this.activeSceneLayerPick.layerId === targetLayer.id) {
      this.cancelSceneLayerObjectPick();
    }
    const [removed] = this.sceneLayers.splice(idx, 1);

    // When confirmed, delete all objects contained in the removed layer from the 3D scene
    if (uniqueRootObjIds.size > 0 || validObjIds.length > 0) {
      for (const rootId of uniqueRootObjIds) {
        if (this.sceneManager?.sceneObjects?.has(rootId)) {
          this.deleteSelectedObjectAndCleanup(rootId, { skipNotify: true });
        }
      }
      for (const oid of validObjIds) {
        if (this.sceneManager?.sceneObjects?.has(oid)) {
          this.deleteSelectedObjectAndCleanup(oid, { skipNotify: true });
        }
      }
      // Clean up any deleted object IDs from remaining layers
      for (const otherL of (this.sceneLayers || [])) {
        if (otherL && Array.isArray(otherL.objectIds)) {
          otherL.objectIds = otherL.objectIds.filter(oid => this._layerMemberAlive(oid));
        }
      }
    }

    if (this.sceneLayers.length === 0) {
      this._userDeletedAllSceneLayers = true;
    }
    if (this.selectedSceneLayerId === removed?.id) {
      this.selectedSceneLayerId = this.sceneLayers.length > 0 ? this.sceneLayers[this.sceneLayers.length - 1].id : null;
    }
    this.applyAllSceneLayersVisibility();
    this.renderSceneLayersTracks();
    this.renderCameraShotsTracks?.();
    this.updateOutliner?.();
    this.updateInspector?.();
    this.sceneManager.render();
    this.notifyChange({ immediateUndo: true });
  }

  isObjectLockedBySceneLayer(objectId) {
    if (!objectId || !Array.isArray(this.sceneLayers) || this.sceneLayers.length === 0) return false;
    let rootId = objectId;
    let rec = this.sceneManager?.sceneObjects?.get(objectId);
    while (rec && rec.parentId && this.sceneManager.sceneObjects.has(rec.parentId)) {
      rootId = rec.parentId;
      rec = this.sceneManager.sceneObjects.get(rootId);
    }
    let inLocked = false;
    let inUnlockedEnabled = false;
    for (const layer of this.sceneLayers) {
      if (!layer || !Array.isArray(layer.objectIds)) continue;
      if (layer.objectIds.includes(objectId) || layer.objectIds.includes(rootId)) {
        if (layer.locked) {
          inLocked = true;
        } else if (layer.enabled !== false) {
          inUnlockedEnabled = true;
        }
      }
    }
    return inLocked && !inUnlockedEnabled;
  }

  applyAllSceneLayersVisibility() {
    if (!this.sceneManager) return;
    this.ensureAllSceneObjectsAssignedToLayers();
    const rawSoloLayers = (this.sceneLayers || []).filter(l => l && l.solo);
    if (rawSoloLayers.length > 1) {
      for (let i = 0; i < rawSoloLayers.length - 1; i++) {
        rawSoloLayers[i].solo = false;
      }
    }
    const soloLayers = rawSoloLayers.length > 0 ? [rawSoloLayers[rawSoloLayers.length - 1]] : [];
    const hasSolo = soloLayers.length > 0;
    const soloSet = new Set();
    if (hasSolo) {
      for (const layer of soloLayers) {
        if (Array.isArray(layer.objectIds)) {
          for (const oid of layer.objectIds) soloSet.add(oid);
        }
      }
    }
    const hiddenSet = new Set();
    for (const layer of (this.sceneLayers || [])) {
      if (layer && layer.enabled === false && Array.isArray(layer.objectIds)) {
        for (const oid of layer.objectIds) {
          hiddenSet.add(oid);
        }
      }
    }
    const enabledSet = new Set();
    for (const layer of (this.sceneLayers || [])) {
      if (layer && layer.enabled !== false && Array.isArray(layer.objectIds)) {
        for (const oid of layer.objectIds) {
          enabledSet.add(oid);
        }
      }
    }
    const resolveNodeVisibility = (nodeId) => {
      let curId = nodeId;
      while (curId) {
        const inSolo = soloSet.has(curId);
        const inEnabled = enabledSet.has(curId);
        const inHidden = hiddenSet.has(curId);
        if (inSolo || inEnabled || inHidden) {
          if (hasSolo) return inSolo;
          return !(inHidden && !inEnabled);
        }
        const r = this.sceneManager.sceneObjects.get(curId);
        curId = r?.parentId || null;
      }
      return hasSolo ? false : true;
    };

    const visById = new Map();
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || id === 'grid_default' || rec.data?.type === 'grid') continue;
      if (rec.data?.type === 'camera_trajectory_curve' || rec.data?.type === 'trajectory_control_point' || rec.data?.type === 'trajectory_tangent_handle') continue;
      visById.set(id, resolveNodeVisibility(id));
    }

    for (const [id, shouldBeVisible] of visById.entries()) {
      this.sceneManager.setObjectLayerVisibility(id, shouldBeVisible, false);
    }

    // Ensure any ancestor container Group/Object3D stays visible=true if at least one of its descendants is visible,
    // because in Three.js a hidden parent Group hides all of its children even when child.visible === true!
    for (const [id, shouldBeVisible] of visById.entries()) {
      if (!shouldBeVisible) continue;
      let pId = this.sceneManager.sceneObjects.get(id)?.parentId;
      while (pId) {
        const pRec = this.sceneManager.sceneObjects.get(pId);
        if (!pRec) break;
        const pObj = pRec.rig || pRec.mesh;
        if (pObj && !pObj.isMesh) {
          pObj.visible = true;
        }
        pId = pRec.parentId;
      }
    }

    this.updateOutliner?.();
    this.updateInspector?.();
    this.sceneManager.render();
  }

  cancelSceneLayerObjectPick() {
    if (!this.activeSceneLayerPick) return;
    this.activeSceneLayerPick = null;
    if (this.canvas) this.canvas.style.cursor = 'default';
    const banner = document.getElementById('engine-status-banner');
    if (banner) banner.style.display = 'none';
    this.renderSceneLayersTracks();
  }

  startSceneLayerObjectPick(layerId, mode = 'add') {
    const layer = (this.sceneLayers || []).find(l => l && l.id === layerId);
    if (!layer) return;
    if (this.activeSceneLayerPick && this.activeSceneLayerPick.layerId === layerId && this.activeSceneLayerPick.mode === mode) {
      this.cancelSceneLayerObjectPick();
      return;
    }
    if (this.isTargetPicking) {
      this.cancelTargetPick(false);
    }
    this.selectedSceneLayerId = layerId;
    this.activeSceneLayerPick = { layerId, mode };
    if (this.canvas) this.canvas.style.cursor = 'crosshair';
    const banner = document.getElementById('engine-status-banner');
    if (banner) {
      banner.style.display = 'block';
      const lName = layer.name || 'Layer';
      if (mode === 'add') {
        banner.innerHTML = `<span style="color:#f59e0b;font-weight:bold;">图层关联拾取中 (${lName})：请在 3D 视口或场景层级中点击要关联到此轨道的物体 (按 Esc 取消)...</span>`;
      } else {
        banner.innerHTML = `<span style="color:#f59e0b;font-weight:bold;">图层移除关联拾取中 (${lName})：请在 3D 视口或场景层级中点击要从此轨道移除关联的物体 (按 Esc 取消)...</span>`;
      }
    }
    this.renderSceneLayersTracks();
    this.updateOutliner?.();
    try { window.focus(); } catch (err) {}
  }

  completeSceneLayerObjectPick(pickedObjectId) {
    if (!this.activeSceneLayerPick) return;
    const { layerId, mode } = this.activeSceneLayerPick;
    this.activeSceneLayerPick = null;
    if (this.canvas) this.canvas.style.cursor = 'default';
    const banner = document.getElementById('engine-status-banner');
    if (banner) banner.style.display = 'none';

    if (!pickedObjectId || pickedObjectId === 'grid_default') {
      this.renderSceneLayersTracks();
      return;
    }
    this.associateObjectWithLayerById(layerId, pickedObjectId, mode === 'add');
  }

  associateObjectWithLayerById(layerId, targetObjId, associate = true) {
    const layer = (this.sceneLayers || []).find(l => l && l.id === layerId);
    if (!layer || !targetObjId || targetObjId === 'grid_default') {
      this.renderSceneLayersTracks();
      return;
    }
    const selRec = this.sceneManager?.sceneObjects?.get(targetObjId);
    if (!selRec) {
      this.renderSceneLayersTracks();
      return;
    }
    let rootId = targetObjId;
    let rec = selRec;
    const ancestorIds = new Set();
    while (rec && rec.parentId && this.sceneManager.sceneObjects.has(rec.parentId)) {
      ancestorIds.add(rec.parentId);
      rootId = rec.parentId;
      rec = this.sceneManager.sceneObjects.get(rootId);
    }

    // Collect ONLY the selected targetObjId and its own descendants (do NOT force rootId if user picked a child hierarchy node!)
    const subtreeIds = new Set([targetObjId]);
    const collectSub = (nid) => {
      const r = this.sceneManager.sceneObjects.get(nid);
      if (!r || !Array.isArray(r.childrenIds)) return;
      for (const cid of r.childrenIds) {
        if (!subtreeIds.has(cid)) {
          subtreeIds.add(cid);
          collectSub(cid);
        }
      }
    };
    collectSub(targetObjId);

    if (!Array.isArray(layer.objectIds)) layer.objectIds = [];
    if (associate) {
      if (!layer.allowSharedObjects) {
        for (const otherL of (this.sceneLayers || [])) {
          if (!otherL || otherL.id === layer.id || otherL.allowSharedObjects || !Array.isArray(otherL.objectIds)) continue;
          // If otherL held an ancestor (e.g. rootId) and user is moving a specific child subtree out of it,
          // split the ancestor in otherL into the remaining sibling branches so only targetObjId moves!
          if (ancestorIds.size > 0 && otherL.objectIds.some(id => ancestorIds.has(id))) {
            const expandedKeep = new Set();
            const collectRemaining = (nid) => {
              if (subtreeIds.has(nid)) return;
              const r = this.sceneManager.sceneObjects.get(nid);
              if (!r) return;
              if (!ancestorIds.has(nid)) {
                expandedKeep.add(nid);
              }
              if (Array.isArray(r.childrenIds)) {
                for (const cid of r.childrenIds) collectRemaining(cid);
              }
            };
            for (const oid of otherL.objectIds) {
              if (ancestorIds.has(oid)) {
                collectRemaining(oid);
              } else if (!subtreeIds.has(oid)) {
                expandedKeep.add(oid);
              }
            }
            otherL.objectIds = Array.from(expandedKeep);
          } else {
            otherL.objectIds = otherL.objectIds.filter(id => !subtreeIds.has(id));
          }
        }
      }

      if (selRec?.data) delete selRec.data._unlinkedFromLayers;
      for (const sid of subtreeIds) {
        if (!layer.objectIds.includes(sid)) {
          layer.objectIds.push(sid);
        }
      }
    } else {
      layer.objectIds = layer.objectIds.filter(id => !subtreeIds.has(id));
      if (selRec?.data) selRec.data._unlinkedFromLayers = true;
      for (const sid of subtreeIds) {
        this.sceneManager.setObjectLayerVisibility(sid, true, false);
      }
    }
    this.selectedSceneLayerId = layer.id;
    this.applyAllSceneLayersVisibility();
    this.renderSceneLayersTracks();
    this.updateOutliner?.();
    this.notifyChange({ immediateUndo: true });
  }

  syncStagePortLayers(connectedPorts = []) {
    if (!Array.isArray(this.sceneLayers)) this.ensureDefaultTracksInitialized();
    const validPorts = Array.isArray(connectedPorts) ? connectedPorts : [];
    this._lastConnectedStagePorts = validPorts;
    const activePortMap = new Map();
    for (const p of validPorts) {
      if (p && p.portName) activePortMap.set(p.portName, p);
    }

    // 1. Remove any auto-created Scene Layer tracks whose stage_in* or model_3d_in* port was disconnected, and delete their objects
    const remainingLayers = [];
    let removedAny = false;
    for (const layer of this.sceneLayers) {
      if (layer && layer.sourcePort && !activePortMap.has(layer.sourcePort)) {
        if (Array.isArray(layer.objectIds)) {
          for (const oid of layer.objectIds) {
            if (this.sceneManager.sceneObjects.has(oid)) {
              this.sceneManager.deleteObject(oid);
            }
          }
        }
        removedAny = true;
      } else {
        remainingLayers.push(layer);
      }
    }
    this.sceneLayers = remainingLayers;

    // 2. Sync Scene Layer tracks for each connected stage_in* / model_3d_in* port
    for (const [portName, portInfo] of activePortMap.entries()) {
      if (portInfo.type === 'stage_in' && Array.isArray(portInfo.upstreamLayers)) {
        const upLayers = portInfo.upstreamLayers;
        const upLayerIds = new Set(upLayers.map(u => u?.id).filter(Boolean));
        // Remove stale layers from this stage_in port that are no longer in upLayers and delete their orphaned objects
        const nextPortObjSet = new Set(Array.isArray(portInfo.objectIds) ? portInfo.objectIds : []);
        this.sceneLayers = this.sceneLayers.filter(l => {
          if (!l || l.sourcePort !== portName) return true;
          const keep = upLayerIds.has(l.id);
          if (!keep && Array.isArray(l.objectIds)) {
            for (const oid of l.objectIds) {
              if (!nextPortObjSet.has(oid) && this.sceneManager.sceneObjects.has(oid)) {
                this.sceneManager.deleteObject(oid);
              }
            }
            removedAny = true;
          }
          return keep;
        });

        for (let idx = 0; idx < upLayers.length; idx++) {
          const uLayer = upLayers[idx];
          if (!uLayer || !uLayer.id) continue;
          let layer = this.sceneLayers.find(l => l && l.sourcePort === portName && l.id === uLayer.id);
          if (!layer) {
            layer = {
              id: uLayer.id,
              upstreamLayerId: uLayer.upstreamLayerId || null,
              name: uLayer.name || `Layer${this.getNextLayerNumber()}`,
              enabled: true,
              color: uLayer.color || this.getSceneLayerColor(this.sceneLayers.length),
              objectIds: Array.isArray(uLayer.objectIds) ? [...uLayer.objectIds] : [],
              sourcePort: portName,
              isFromStageIn: true
            };
            this.sceneLayers.push(layer);
          } else {
            if (uLayer.name) layer.name = uLayer.name;
            if (uLayer.color) layer.color = uLayer.color;
            if (Array.isArray(uLayer.objectIds)) {
              layer.objectIds = [...uLayer.objectIds];
            }
            layer.isFromStageIn = true;
          }
        }
        continue;
      }

      let layer = this.sceneLayers.find(l => l && l.sourcePort === portName);
      if (!layer) {
        const nextNum = this.getNextLayerNumber();
        layer = {
          id: `layer_port_${portName}`,
          name: `Layer${nextNum}`,
          enabled: true,
          color: this.getSceneLayerColor(this.sceneLayers.length),
          objectIds: [],
          sourcePort: portName
        };
        this.sceneLayers.push(layer);
      }

      // Collect matching object IDs in sceneObjects for this port, skipping any object already assigned to another exclusive Scene Layer
      const exclusivelyAssignedElsewhere = new Set();
      for (const otherL of this.sceneLayers) {
        if (!otherL || otherL.id === layer.id || otherL.allowSharedObjects || !Array.isArray(otherL.objectIds)) continue;
        for (const oid of otherL.objectIds) {
          exclusivelyAssignedElsewhere.add(oid);
          let r = this.sceneManager?.sceneObjects?.get(oid);
          while (r && r.parentId) {
            exclusivelyAssignedElsewhere.add(r.parentId);
            r = this.sceneManager.sceneObjects.get(r.parentId);
          }
        }
      }
      const matchedIds = new Set(
        (Array.isArray(layer.objectIds) ? layer.objectIds : []).filter(oid => !exclusivelyAssignedElsewhere.has(oid))
      );
      if (Array.isArray(portInfo.objectIds)) {
        for (const oid of portInfo.objectIds) {
          if (!exclusivelyAssignedElsewhere.has(oid)) matchedIds.add(oid);
        }
      }
      const cleanPortFile = portInfo.filename ? this.cleanBaseName(portInfo.filename) : '';
      for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
        if (!rec || !rec.data || id === 'grid_default' || rec.parentId) continue;
        if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') continue;
        if (exclusivelyAssignedElsewhere.has(id)) continue;
        if (rec.data.sourcePortName === portName) {
          matchedIds.add(id);
        } else if (portInfo.type === 'model_3d_in' && cleanPortFile) {
          const recClean = this.cleanBaseName(rec.data.fileName || rec.data.modelFile || rec.data.modelUrl || rec.data.name || '');
          if (recClean && recClean === cleanPortFile) {
            matchedIds.add(id);
          }
        } else if (portInfo.type === 'stage_in' && (rec.isFromSceneIn || rec.data.isFromSceneIn) && !rec.data.sourcePortName) {
          matchedIds.add(id);
        }
      }
      layer.objectIds = Array.from(matchedIds);
    }

    // 3. Remove any upstream Camera Shots tracks and upstream stage_in objects/cameras whose stage_in* port was disconnected
    const hasStageInPort = Array.from(activePortMap.values()).some(p => p && p.type === 'stage_in');
    const orphanSceneInIds = [];
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || id === 'grid_default' || rec.data?.type === 'grid') continue;
      const isUp = !!(rec.isFromSceneIn || rec.data?.isFromSceneIn || String(id).startsWith('up_cam_'));
      if (!isUp) continue;
      const sPort = rec.data?.sourcePortName;
      if (!hasStageInPort || (sPort && !activePortMap.has(sPort))) {
        orphanSceneInIds.push(id);
      }
    }
    if (orphanSceneInIds.length > 0) {
      for (const oid of orphanSceneInIds) {
        if (this.sceneManager.sceneObjects.has(oid)) {
          this.sceneManager.deleteObject(oid);
        }
      }
      if (this.sceneManager.selectedObjectId && !this.sceneManager.sceneObjects.has(this.sceneManager.selectedObjectId)) {
        this.sceneManager.selectedObjectId = null;
        this.gizmoManager?.detach?.();
      }
      if (this.sceneManager.getCameras().length === 0) {
        this.sceneManager.activeCameraId = null;
        this.sceneManager.lastSelectedCameraId = null;
        this.setCameraViewMode?.('orbit');
        this.syncViewportLayoutUI?.();
      }
      removedAny = true;
    }
    if (Array.isArray(this.cameraShots) && this.cameraShots.some(s => s && s.isFromStageIn)) {
      const prevLen = this.cameraShots.length;
      this.cameraShots = this.cameraShots.filter(s => {
        if (!s || !s.isFromStageIn) return true;
        if (!hasStageInPort) return false;
        if (s.sourcePortName && !activePortMap.has(s.sourcePortName)) return false;
        return true;
      });
      if (this.cameraShots.length !== prevLen) {
        if (!this.cameraShots.some(s => s.id === this.selectedCameraShotId)) {
          this.selectedCameraShotId = this.cameraShots[0]?.id || null;
          this.selectedCameraShotIds = this.selectedCameraShotId ? [this.selectedCameraShotId] : [];
        }
        this.renderCameraShotsTracks();
        removedAny = true;
      }
    }

    if (removedAny) {
      this.sceneManager.sweepOrphanedSceneObjects?.();
    }
    this.applyAllSceneLayersVisibility();
    this.renderSceneLayersTracks();
    if (removedAny) {
      this.updateOutliner();
      this.updateInspector();
    }
  }

  enableInlineTrackRename(nameSpan, currentName, onCommit) {
    if (!nameSpan || nameSpan.querySelector('input')) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'track-bar-name-input';
    input.value = currentName || '';
    // Match ComfyUI Nodes 2.0 inline title rename: transparent background, left-aligned, zero box
    input.style.setProperty('background', 'transparent', 'important');
    input.style.setProperty('background-color', 'transparent', 'important');
    input.style.setProperty('border', 'none', 'important');
    input.style.setProperty('box-shadow', 'none', 'important');
    input.style.setProperty('outline', 'none', 'important');
    input.style.setProperty('text-align', 'left', 'important');
    const compFont = window.getComputedStyle ? window.getComputedStyle(nameSpan).fontSize : '10.5px';
    const fontPx = parseFloat(compFont) || 10.5;
    const isLargeShotFont = fontPx > 13;
    input.style.setProperty('padding', '0', 'important');
    input.style.setProperty('margin', '0', 'important');
    input.style.setProperty('font-size', `${fontPx}px`, 'important');
    input.style.setProperty('height', isLargeShotFont ? '21px' : '15px', 'important');
    input.style.setProperty('line-height', isLargeShotFont ? '21px' : '15px', 'important');

    const syncInputWidth = () => {
      const len = Math.max(3, (input.value || '').length);
      const charW = isLargeShotFont ? 9.8 : 6.6;
      const maxW = isLargeShotFont ? 135 : 82;
      const px = Math.max(34, Math.min(maxW, Math.ceil(len * charW + 8)));
      input.style.setProperty('width', `${px}px`, 'important');
      input.style.setProperty('min-width', '28px', 'important');
      input.style.setProperty('max-width', `${maxW}px`, 'important');
    };
    syncInputWidth();
    input.addEventListener('input', syncInputWidth);

    nameSpan.textContent = '';
    nameSpan.appendChild(input);
    input.focus();
    input.select();

    let committed = false;
    const finish = (save) => {
      if (committed) return;
      committed = true;
      const nextVal = (input.value || '').trim();
      if (save && nextVal) {
        onCommit(nextVal);
      } else {
        onCommit(currentName);
      }
    };

    input.addEventListener('mousedown', (e) => e.stopPropagation());
    input.addEventListener('pointerdown', (e) => e.stopPropagation());
    input.addEventListener('mouseup', (e) => e.stopPropagation());
    input.addEventListener('pointerup', (e) => e.stopPropagation());
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
    input.addEventListener('keyup', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  }

  initSceneLayersMarqueeSelection() {
    const slBody = document.getElementById('scene-layers-body');
    const container = document.getElementById('scene-layers-tracks');
    const targetEl = slBody || container;
    if (!targetEl || targetEl._hasSceneLayersMarquee) return;
    targetEl._hasSceneLayersMarquee = true;

    targetEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.altKey) return;
      if (e.target.closest('button, input, label, .track-bar-name')) return;
      this.activeSelectionContext = 'scene_layers';

      const startX = e.clientX;
      const startY = e.clientY;
      let isMarquee = false;
      const box = this.ensureSharedMarqueeBoxElement ? this.ensureSharedMarqueeBoxElement() : null;

      const onMove = (me) => {
        if (!isMarquee && Math.hypot(me.clientX - startX, me.clientY - startY) > 5) {
          isMarquee = true;
          this._suppressNextLayerClick = true;
        }
        if (!isMarquee || !box) return;
        const minX = Math.min(startX, me.clientX);
        const maxX = Math.max(startX, me.clientX);
        const minY = Math.min(startY, me.clientY);
        const maxY = Math.max(startY, me.clientY);
        box.style.display = 'block';
        box.style.left = `${minX}px`;
        box.style.top = `${minY}px`;
        box.style.width = `${maxX - minX}px`;
        box.style.height = `${maxY - minY}px`;

        if (!this.selectedSceneLayerIds) this.selectedSceneLayerIds = new Set();
        if (!me.ctrlKey && !me.metaKey && !me.shiftKey) {
          this.selectedSceneLayerIds.clear();
        }
        const lanes = (document.getElementById('scene-layers-tracks') || targetEl).querySelectorAll('.inspector-track-lane');
        let lastHitId = null;
        lanes.forEach(laneEl => {
          const barEl = laneEl.querySelector('.layer-track-bar') || laneEl;
          const r = barEl.getBoundingClientRect();
          const hit = (r.right >= minX && r.left <= maxX && r.bottom >= minY && r.top <= maxY);
          const lid = laneEl.dataset.id;
          if (hit && lid) {
            this.selectedSceneLayerIds.add(lid);
            lastHitId = lid;
          }
          barEl.classList.toggle('selected', this.selectedSceneLayerIds.has(lid));
        });
        if (lastHitId) {
          this.selectedSceneLayerId = lastHitId;
        }
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (box) box.style.display = 'none';
        if (isMarquee) {
          this.updateOutliner?.();
          setTimeout(() => { this._suppressNextLayerClick = false; }, 30);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  renderSceneLayersTracks() {
    this.initGlobalCurvesStyleSelectInterceptor?.();
    this.initSceneLayersMarqueeSelection();
    if (!this.selectedSceneLayerIds) {
      this.selectedSceneLayerIds = new Set(this.selectedSceneLayerId ? [this.selectedSceneLayerId] : []);
    }
    const slBody = document.getElementById('scene-layers-body');
    const container = document.getElementById('scene-layers-tracks');
    if (!container) return;
    container.innerHTML = '';

    const slHeader = document.getElementById('scene-layers-header');
    const hasTracks = Array.isArray(this.sceneLayers) && this.sceneLayers.length > 0;
    if (slHeader) {
      slHeader.classList.toggle('collapsed', !!this.sceneLayersCollapsed);
    }
    if (slBody) {
      slBody.classList.toggle('collapsed', !!this.sceneLayersCollapsed);
      slBody.style.display = (!hasTracks || this.sceneLayersCollapsed) ? 'none' : '';
    }
    container.style.display = (hasTracks && !this.sceneLayersCollapsed) ? 'flex' : 'none';
    if (!hasTracks || this.sceneLayersCollapsed) return;

    for (let i = 0; i < (this.sceneLayers || []).length; i++) {
      const layer = this.sceneLayers[i];
      if (!layer) continue;
      const isSelected = (layer.id === this.selectedSceneLayerId) || !!(this.selectedSceneLayerIds && this.selectedSceneLayerIds.has(layer.id));

      // Track lane is purely auxiliary display (not selectable)
      const lane = document.createElement('div');
      lane.className = 'inspector-track-lane';
      lane.dataset.id = layer.id;

      const bar = document.createElement('div');
      bar.className = 'inspector-track-bar layer-track-bar' + (isSelected ? ' selected' : '');
      bar.style.left = '0%';
      bar.style.width = '100%';
      bar.style.background = layer.color || this.getSceneLayerColor(i);
      const countBadge = Array.isArray(layer.objectIds) && layer.objectIds.length > 0 ? ` (${layer.objectIds.length})` : '';
      bar.title = `${layer.name}${layer.sourcePort ? ' [' + layer.sourcePort + ']' : ''}${countBadge} — 双击名字直接修改，右侧 + / - 关联或取消关联当前选中物体`;

      const leftWrap = document.createElement('div');
      leftWrap.className = 'track-bar-left';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'track-bar-checkbox';
      chk.checked = layer.enabled !== false;
      chk.title = '取消勾选在视窗中隐藏此轨道条关联的场景内容';
      chk.addEventListener('pointerdown', (e) => e.stopPropagation());
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', (e) => {
        layer.enabled = !!e.target.checked;
        this.applyAllSceneLayersVisibility();
        this.notifyChange();
      });

      const nameSpan = document.createElement('span');
      nameSpan.className = 'track-bar-name';
      nameSpan.textContent = layer.name || `Layer${i + 1}`;
      nameSpan.title = '双击直接修改轨道条名字';
      const triggerLayerRename = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.selectedSceneLayerId = layer.id;
        container.querySelectorAll('.layer-track-bar').forEach(b => b.classList.remove('selected'));
        bar.classList.add('selected');
        this.enableInlineTrackRename(nameSpan, layer.name, (newName) => {
          layer.name = newName;
          this.renderSceneLayersTracks();
          this.notifyChange();
        });
      };
      let lastLayerNameClickTime = 0;
      nameSpan.addEventListener('pointerdown', (e) => e.stopPropagation());
      nameSpan.addEventListener('click', (e) => {
        e.stopPropagation();
        this.selectedSceneLayerId = layer.id;
        container.querySelectorAll('.layer-track-bar').forEach(b => b.classList.remove('selected'));
        bar.classList.add('selected');
        const now = performance.now();
        if (now - lastLayerNameClickTime < 350) {
          lastLayerNameClickTime = 0;
          triggerLayerRename(e);
        } else {
          lastLayerNameClickTime = now;
        }
      });
      nameSpan.addEventListener('dblclick', triggerLayerRename);

      const btnSolo = document.createElement('button');
      btnSolo.type = 'button';
      btnSolo.className = 'track-bar-mini-btn solo-btn' + (layer.solo ? ' active' : '');
      btnSolo.textContent = 'S';
      btnSolo.title = '独显此图层 (Solo — 仅显示开启了 S 的图层物体)';
      btnSolo.addEventListener('pointerdown', (e) => e.stopPropagation());
      btnSolo.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextSolo = !layer.solo;
        for (const otherL of (this.sceneLayers || [])) {
          if (otherL) {
            otherL.solo = (otherL.id === layer.id) ? nextSolo : false;
          }
        }
        this.applyAllSceneLayersVisibility();
        this.renderSceneLayersTracks();
        this.notifyChange();
      });

      const btnLock = document.createElement('button');
      btnLock.type = 'button';
      btnLock.className = 'track-bar-mini-btn lock-btn' + (layer.locked ? ' active' : '');
      btnLock.textContent = 'L';
      btnLock.title = '锁定此图层 (Lock — 防止在 3D 视口中误点选该图层关联的物体)';
      btnLock.addEventListener('pointerdown', (e) => e.stopPropagation());
      btnLock.addEventListener('click', (e) => {
        e.stopPropagation();
        layer.locked = !layer.locked;
        if (layer.locked && this.sceneManager?.selectedObjectId && this.isObjectLockedBySceneLayer(this.sceneManager.selectedObjectId)) {
          this.gizmoManager?.detach?.();
        }
        this.renderSceneLayersTracks();
        this.notifyChange();
      });

      leftWrap.appendChild(chk);
      leftWrap.appendChild(btnSolo);
      leftWrap.appendChild(btnLock);
      leftWrap.appendChild(nameSpan);

      const rightWrap = document.createElement('div');
      rightWrap.className = 'track-bar-right';

      const isPickingAdd = !!(this.activeSceneLayerPick && this.activeSceneLayerPick.layerId === layer.id && this.activeSceneLayerPick.mode === 'add');
      const isPickingRemove = !!(this.activeSceneLayerPick && this.activeSceneLayerPick.layerId === layer.id && this.activeSceneLayerPick.mode === 'remove');

      const btnLink = document.createElement('button');
      btnLink.type = 'button';
      btnLink.className = 'track-bar-btn' + (isPickingAdd ? ' picking' : '');
      btnLink.textContent = '+';
      btnLink.title = '点击后在 3D 视口或场景层级中拾取物体并关联到此图层轨道 (按 Esc 取消)';
      btnLink.addEventListener('pointerdown', (e) => e.stopPropagation());
      btnLink.addEventListener('click', (e) => {
        e.stopPropagation();
        this.startSceneLayerObjectPick(layer.id, 'add');
      });

      const btnUnlink = document.createElement('button');
      btnUnlink.type = 'button';
      btnUnlink.className = 'track-bar-btn minus-btn' + (isPickingRemove ? ' picking' : '');
      btnUnlink.textContent = '-';
      btnUnlink.title = '点击后在 3D 视口或场景层级中拾取物体并从此图层轨道移除关联 (按 Esc 取消)';
      btnUnlink.addEventListener('pointerdown', (e) => e.stopPropagation());
      btnUnlink.addEventListener('click', (e) => {
        e.stopPropagation();
        this.startSceneLayerObjectPick(layer.id, 'remove');
      });

      const cWrap = document.createElement('label');
      cWrap.className = 'track-bar-c-wrap';
      cWrap.title = '勾选 "c" 后，此图层轨道可以包含其他图层轨道中的物体；默认不勾选时一个物体只能属于唯一图层';
      cWrap.addEventListener('pointerdown', (e) => e.stopPropagation());
      cWrap.addEventListener('click', (e) => e.stopPropagation());

      const cChk = document.createElement('input');
      cChk.type = 'checkbox';
      cChk.className = 'track-bar-c-checkbox';
      cChk.checked = !!layer.allowSharedObjects;
      cChk.addEventListener('pointerdown', (e) => e.stopPropagation());
      cChk.addEventListener('click', (e) => e.stopPropagation());
      cChk.addEventListener('change', (e) => {
        layer.allowSharedObjects = !!e.target.checked;
        if (!layer.allowSharedObjects && Array.isArray(layer.objectIds) && layer.objectIds.length > 0) {
          // Enforce uniqueness: remove objects from this layer if they already belong to another layer
          const otherAssigned = new Set();
          for (const otherL of (this.sceneLayers || [])) {
            if (!otherL || otherL.id === layer.id || !Array.isArray(otherL.objectIds)) continue;
            for (const oid of otherL.objectIds) otherAssigned.add(oid);
          }
          if (otherAssigned.size > 0) {
            layer.objectIds = layer.objectIds.filter(oid => !otherAssigned.has(oid));
          }
        }
        this.applyAllSceneLayersVisibility();
        this.renderSceneLayersTracks();
        this.updateOutliner?.();
        this.notifyChange({ immediateUndo: true });
      });

      const cLbl = document.createElement('span');
      cLbl.className = 'track-bar-c-label';
      cLbl.textContent = 'c';

      cWrap.appendChild(cChk);
      cWrap.appendChild(cLbl);

      rightWrap.appendChild(btnLink);
      rightWrap.appendChild(btnUnlink);
      rightWrap.appendChild(cWrap);

      bar.appendChild(leftWrap);
      bar.appendChild(rightWrap);

      bar.addEventListener('click', (e) => {
        if (this._suppressNextLayerClick) return;
        if (e.target.closest('button, input, label')) return;
        this.activeSelectionContext = 'scene_layers';
        if (!this.selectedSceneLayerIds) this.selectedSceneLayerIds = new Set();
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          if (this.selectedSceneLayerIds.has(layer.id)) {
            this.selectedSceneLayerIds.delete(layer.id);
          } else {
            if (this.selectedSceneLayerId) this.selectedSceneLayerIds.add(this.selectedSceneLayerId);
            this.selectedSceneLayerIds.add(layer.id);
          }
          this.selectedSceneLayerId = layer.id;
        } else {
          this.selectedSceneLayerId = layer.id;
          this.selectedSceneLayerIds = new Set([layer.id]);
        }
        container.querySelectorAll('.inspector-track-lane').forEach(lEl => {
          const bEl = lEl.querySelector('.layer-track-bar');
          if (bEl) bEl.classList.toggle('selected', this.selectedSceneLayerIds.has(lEl.dataset.id));
        });
        this.updateOutliner?.();
      });
      // double-click the bar (not its name / buttons) selects every scene object of this layer
      bar.addEventListener('dblclick', (e) => {
        if (e.target.closest('.track-bar-name, button, input, label')) return;
        e.preventDefault();
        const ids = (layer.objectIds || []).filter(oid => this.sceneManager?.sceneObjects?.has(oid));
        if (ids.length === 0) return;
        this.activeSelectionContext = 'hierarchy';
        this.selectedObjectIds = new Set(ids);
        this._isSelectingFromOutlinerClick = true;
        try {
          this.gizmoManager.attachToObject(ids[ids.length - 1]);
        } finally {
          this._isSelectingFromOutlinerClick = false;
        }
      });

      lane.appendChild(bar);
      container.appendChild(lane);
    }
  }

  // -------------------------------------------------------------------------
  // Camera Shots Track Management & Camera Control Port Binding
  // -------------------------------------------------------------------------

  formatCCPortShortId(portName) {
    if (!portName) return '';
    const s = String(portName).trim();
    if (s === 'camera_control') return 'cc';
    const m = s.match(/^camera_control_(\d+)$/) || s.match(/(\d+)$/);
    if (m) return `cc${m[1]}`;
    return s;
  }

  formatShotAddCCButtonLabel(shot) {
    if (!shot || !Array.isArray(shot.appliedPorts) || shot.appliedPorts.length === 0) {
      return '+';
    }
    const ccShortList = shot.appliedPorts.map(p => this.formatCCPortShortId(p)).filter(Boolean);
    return ccShortList.length > 0 ? ccShortList.join(',') : '+';
  }

  openImportCameraShotDropdown(anchorBtn, event = null, targetCamIdOverride = null) {
    // 0.8.4: the target is explicit (camera group header) or the selected shot's camera — never a hidden "current tab"
    const targetCamId = targetCamIdOverride || this.getShotEditContextCameraId();
    if (!targetCamId) {
      this.showShotStatusBanner('<span style="color:#f59e0b;font-weight:bold;">Imp Cam：先选中目标相机的一个片段，或在相机组头上点 Imp Cam</span>', 3000);
      return;
    }
    const targetName = this.getShotEditCameraDisplayName(targetCamId);
    const allCams = this.sceneManager?.getCameras?.() || [];
    const otherCams = allCams.filter(c => c && c.data && c.data.id && c.data.id !== targetCamId);
    const items = [];
    if (otherCams.length === 0) {
      items.push({ value: '', label: '暂无其他相机可导入', selected: false });
    } else {
      for (const cRec of otherCams) {
        const cid = cRec.data.id;
        const cLabel = this.sceneManager?.getCameraQualifiedDisplayName?.(cRec) || cRec.data.name || cid;
        items.push({
          value: cid,
          label: `${cLabel} → ${targetName}`,
          selected: false
        });
      }
    }
    this.openCurvesStyleDropdownMenu({
      clientX: event?.clientX || 0,
      clientY: event?.clientY || 0,
      anchorEl: anchorBtn,
      items,
      selectedValues: [],
      onSelect: (chosenCamId) => {
        if (!chosenCamId) return;
        this.importBakedShotFromCamera(String(chosenCamId), targetCamId, 'override');
      }
    });
  }

  // Imp Cam bake (0.8.4: shared by import and re-bake): the source camera's evaluated pose per frame, as one packet
  // (override = absolute values, delta = relative to the pose at the source range start)
  _bakeImportedCameraPacket(srcCamRec, importMode = 'override') {
    const totalFrames = Math.max(1, this.engine?.totalFrames || 120);
    const srcEnabledShots = this.getShotsForCamera(srcCamRec.data.id).filter(s => s && s.enabled !== false);
    let srcStart = 0;
    let srcEnd = totalFrames;
    if (srcEnabledShots.length > 0) {
      srcStart = Math.max(0, Math.min(...srcEnabledShots.map(s => Number(s.start ?? 0))));
      srcEnd = Math.min(totalFrames, Math.max(srcStart + 1, ...srcEnabledShots.map(s => Number(s.end ?? totalFrames))));
    }

    const baseSt0 = this.evaluateCameraStateForCameraAtFrame(srcCamRec.data.id, srcStart) || {
      pos: [...(srcCamRec.data.pos || [0, 1.25, 3.8])],
      rot: [...(srcCamRec.data.rot || [-5.2, 0, 0])],
      fov: srcCamRec.data.userFov || srcCamRec.data.fov || 50
    };

    const absPosX = [], absPosY = [], absPosZ = [];
    const absRotX = [], absRotY = [], absRotZ = [];
    const absFov = [];
    const shortDegDiff = (a, b) => (((Number(b) - Number(a) + 180) % 360 + 360) % 360) - 180;

    let prevRx = null, prevRy = null, prevRz = null;
    for (let f = 0; f <= totalFrames; f++) {
      const st = this.evaluateCameraStateForCameraAtFrame(srcCamRec.data.id, f) || baseSt0;
      absPosX.push(Number(st.pos[0].toFixed(4)));
      absPosY.push(Number(st.pos[1].toFixed(4)));
      absPosZ.push(Number(st.pos[2].toFixed(4)));
      const curRx = Number(st.rot[0]) || 0;
      const curRy = Number(st.rot[1]) || 0;
      const curRz = Number(st.rot[2]) || 0;
      const unwRx = (prevRx === null) ? curRx : (prevRx + shortDegDiff(prevRx, curRx));
      const unwRy = (prevRy === null) ? curRy : (prevRy + shortDegDiff(prevRy, curRy));
      const unwRz = (prevRz === null) ? curRz : (prevRz + shortDegDiff(prevRz, curRz));
      prevRx = unwRx;
      prevRy = unwRy;
      prevRz = unwRz;
      absRotX.push(Number(unwRx.toFixed(3)));
      absRotY.push(Number(unwRy.toFixed(3)));
      absRotZ.push(Number(unwRz.toFixed(3)));
      absFov.push(Number((st.fov || 50).toFixed(3)));
    }

    const refIdx = Math.max(0, Math.min(totalFrames, Math.round(srcStart)));
    const refBasePos = [absPosX[refIdx] ?? baseSt0.pos[0], absPosY[refIdx] ?? baseSt0.pos[1], absPosZ[refIdx] ?? baseSt0.pos[2]];
    const refBaseRot = [absRotX[refIdx] ?? baseSt0.rot[0], absRotY[refIdx] ?? baseSt0.rot[1], absRotZ[refIdx] ?? baseSt0.rot[2]];
    const refBaseFov = absFov[refIdx] ?? (baseSt0.fov || 50);

    const isDelta = (importMode === 'delta');
    const posX = [], posY = [], posZ = [];
    const rotX = [], rotY = [], rotZ = [];
    const fovArr = [];

    for (let f = 0; f <= totalFrames; f++) {
      if (isDelta) {
        posX.push(Number((absPosX[f] - refBasePos[0]).toFixed(4)));
        posY.push(Number((absPosY[f] - refBasePos[1]).toFixed(4)));
        posZ.push(Number((absPosZ[f] - refBasePos[2]).toFixed(4)));
        rotX.push(Number((absRotX[f] - refBaseRot[0]).toFixed(3)));
        rotY.push(Number((absRotY[f] - refBaseRot[1]).toFixed(3)));
        rotZ.push(Number((absRotZ[f] - refBaseRot[2]).toFixed(3)));
        fovArr.push(Number((absFov[f] - refBaseFov).toFixed(3)));
      } else {
        posX.push(absPosX[f]);
        posY.push(absPosY[f]);
        posZ.push(absPosZ[f]);
        rotX.push(absRotX[f]);
        rotY.push(absRotY[f]);
        rotZ.push(absRotZ[f]);
        fovArr.push(absFov[f]);
      }
    }

    const rawBakedData = {
      srcStart,
      srcEnd,
      basePos: refBasePos,
      baseRot: refBaseRot,
      baseFov: refBaseFov,
      posX: absPosX,
      posY: absPosY,
      posZ: absPosZ,
      rotX: absRotX,
      rotY: absRotY,
      rotZ: absRotZ,
      fov: absFov
    };

    const srcDisplayName = this.sceneManager.getCameraQualifiedDisplayName?.(srcCamRec) || srcCamRec.data.name || srcCamRec.data.id;
    const bakedPacket = {
      _portName: `imp_cam_${srcCamRec.data.id}`,
      start: srcStart,
      end: srcEnd,
      value_override: !isDelta,
      motion_script: 'reset',
      motion_override: false,
      strength: 1.0,
      speed: 1.0,
      _bakedBasePose: {
        srcStart,
        srcEnd,
        basePos: [...refBasePos],
        baseRot: [...refBaseRot],
        baseFov: refBaseFov
      },
      _rawBakedData: rawBakedData,
      channels: {
        cam_pos_x: { type: 'array', values: posX },
        cam_pos_y: { type: 'array', values: posY },
        cam_pos_z: { type: 'array', values: posZ },
        cam_rot_x: { type: 'array', values: rotX },
        cam_rot_y: { type: 'array', values: rotY },
        cam_rot_z: { type: 'array', values: rotZ },
        cam_fov:   { type: 'array', values: fovArr }
      }
    };

    return { bakedPacket, srcStart, srcEnd, srcDisplayName, isDelta };
  }

  // 0.8.4: a short fingerprint of a camera's evaluated motion over a frame range (9 samples, rounded), used to tell
  // whether an Imp Cam track still matches its source camera.
  _cameraMotionSignature(camId, start, end) {
    if (!camId) return null;
    const st = Math.round(Number(start) || 0);
    const ed = Math.max(st + 1, Math.round(Number(end) || st + 1));
    const parts = [];
    for (let k = 0; k <= 8; k++) {
      const f = Math.round(st + ((ed - st) * k) / 8);
      const v = this.evaluateCameraStateForCameraAtFrame(camId, f);
      if (!v) return null;
      parts.push((v.pos || []).map(x => (Number(x) || 0).toFixed(3)).join(','),
        (v.rot || []).map(x => (Number(x) || 0).toFixed(2)).join(','), (Number(v.fov) || 0).toFixed(2));
    }
    let h = 2166136261;
    const str = parts.join('|');
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16);
  }

  // Has the source camera of an Imp Cam track changed since it was baked? (cached for half a second per source + range)
  isImportedRowSourceStale(shot) {
    if (!shot || !shot.isImportedCameraShot || !shot.importedSourceSig || !shot.importedFromCameraId) return false;
    if (!this.sceneManager?.sceneObjects?.has(shot.importedFromCameraId)) return false;
    const [st, ed] = Array.isArray(shot.importedSourceRange) ? shot.importedSourceRange : this._shotTimes(shot);
    const key = `${shot.importedFromCameraId}|${st}|${ed}`;
    if (!this._impSigCache) this._impSigCache = new Map();
    const now = performance.now();
    let c = this._impSigCache.get(key);
    if (!c || now - c.t > 500) {
      c = { t: now, sig: this._cameraMotionSignature(shot.importedFromCameraId, st, ed) };
      this._impSigCache.set(key, c);
    }
    return !!(c.sig && c.sig !== shot.importedSourceSig);
  }

  // Re-bake an Imp Cam track from its source camera's current motion. The track keeps its segments, times, Scale and
  // mode; only the baked pose data is replaced. Never automatic: the user (or an agent) asks for it.
  rebakeImportedCameraRow(rowKeyOrShot) {
    const rk = (rowKeyOrShot && typeof rowKeyOrShot === 'object') ? (rowKeyOrShot.rowId || rowKeyOrShot.id) : rowKeyOrShot;
    const segs = this.getRowSegmentsForShot(rk).filter(s => s && s.isImportedCameraShot && !s.isFromStageIn);
    if (segs.length === 0) return false;
    const s0 = segs[0];
    const srcCamRec = s0.importedFromCameraId ? this.sceneManager?.sceneObjects?.get(s0.importedFromCameraId) : null;
    if (!srcCamRec || !srcCamRec.data) {
      this.showShotStatusBanner(`<span style="color:#f59e0b;font-weight:bold;">重新烘焙失败：源相机「${s0.importedFromCameraName || s0.importedFromCameraId}」已不在场景里</span>`, 3000);
      return false;
    }
    const { bakedPacket, srcStart, srcEnd, srcDisplayName } = this._bakeImportedCameraPacket(srcCamRec, s0.importMode === 'delta' ? 'delta' : 'override');
    const sig = this._cameraMotionSignature(srcCamRec.data.id, srcStart, srcEnd);
    for (const seg of segs) {
      seg.embeddedControlPackets = [JSON.parse(JSON.stringify(bakedPacket))];
      seg.importedFromCameraName = srcDisplayName;
      seg.importedSourceRange = [srcStart, srcEnd];
      seg.importedSourceSig = sig;
      delete seg._evaluatedPackets;
      delete seg._evaluatedPacketsCacheKey;
    }
    this._impSigCache?.clear?.();
    if (s0.cameraId) this.recomputeCameraShotBindingsForCamera(s0.cameraId);
    this.evaluateLiveCameraDirecting?.();
    this.renderCameraShotsTracks();
    this.sceneManager?.render?.();
    this.notifyChange({ immediateUndo: true });
    this.showShotStatusBanner(`<span style="color:#38bdf8;font-weight:bold;">已按「${srcDisplayName}」现在的镜头重新烘焙轨道「${s0.name}」</span>`, 2600);
    return true;
  }

  importBakedShotFromCamera(srcCamId, targetCamId = null, importMode = 'override') {
    const destCamId = targetCamId || this.getShotEditContextCameraId();
    if (!srcCamId || !destCamId || !this.sceneManager) return null;
    const srcCamRec = this.sceneManager.sceneObjects.get(srcCamId) || this.sceneManager.resolveCameraRecordBySpec?.({ cameraId: srcCamId, id: srcCamId, name: srcCamId });
    const destCamRec = this.sceneManager.sceneObjects.get(destCamId) || this.sceneManager.resolveCameraRecordBySpec?.({ cameraId: destCamId, id: destCamId, name: destCamId });
    if (!srcCamRec || !srcCamRec.data || !destCamRec || !destCamRec.data) return null;
    if (srcCamRec.data.id === destCamRec.data.id) {
      this.showShotStatusBanner('<span style="color:#f59e0b;font-weight:bold;">Imp Cam：不能把相机导入到它自己</span>', 2600);
      return null;
    }


    // Snapshot destination camera's clean pre-import baseStagingPose if not currently overridden by an Imp Cam shot
    const existingImpShots = this.getShotsForCamera(destCamRec.data.id).filter(s => s && s.enabled !== false && s.isImportedCameraShot);
    if (existingImpShots.length === 0) {
      const cleanBsp = destCamRec.baseStagingPose || destCamRec.basePose || {
        pos: [...(destCamRec.data.pos || [0, 1.25, 3.8])],
        rot: [...(destCamRec.data.rot || [-5.2, 0, 0])],
        fov: destCamRec.data.userFov || destCamRec.data.fov || 50,
        far: destCamRec.data.userFar !== undefined ? destCamRec.data.userFar : (destCamRec.data.far || 100)
      };
      destCamRec._cleanPreImpBasePose = JSON.parse(JSON.stringify(cleanBsp));
    }

    const { bakedPacket, srcStart, srcEnd, srcDisplayName, isDelta } = this._bakeImportedCameraPacket(srcCamRec, importMode);

    const created = this.addCameraShotTrack({
      cameraId: destCamRec.data.id,
      cameraName: destCamRec.data.name || null,
      start: srcStart,
      end: srcEnd,
      enabled: true,
      isImportedCameraShot: true,
      importedFromCameraId: srcCamRec.data.id,
      importedFromCameraName: srcDisplayName,
      importMode: isDelta ? 'delta' : 'override',
      embeddedControlPackets: [bakedPacket],
      skipRender: true,
      skipNotify: true
    });
    if (!created) return null;
    // 0.8.4: remember what the source camera looked like, so the track can say when the source has changed since
    created.importedSourceRange = [srcStart, srcEnd];
    created.importedSourceSig = this._cameraMotionSignature(srcCamRec.data.id, srcStart, srcEnd);

    this.recomputeCameraShotBindingsForCamera(destCamRec.data.id);
    this.evaluateLiveCameraDirecting?.();
    this.renderCameraShotsTracks();
    this.sceneManager.render();
    this.notifyChange({ immediateUndo: true });
    this.showShotStatusBanner(
      `<span style="color:#38bdf8;font-weight:700;">已将「${srcDisplayName}」Shot Edit 勾选轨道合成数据烘焙导入为 ${destCamRec.data.name || destCamRec.data.id} 的独立轨道「${created.name}」(${isDelta ? '相对运镜 Δ' : '覆盖机位'})</span>`,
      3200
    );
    return created;
  }

  addCameraShotTrack(options = {}) {
    let defaultCamId = options.cameraId !== undefined ? options.cameraId : this.getShotEditContextCameraId();
    if (!defaultCamId && this.sceneManager) {
      const fallbackCam = this.sceneManager.activeCameraId || this.sceneManager.getCameras?.()?.[0]?.data?.id || null;
      if (fallbackCam) {
        defaultCamId = fallbackCam;
      }
    }
    this._lastShotRuleError = null;
    const tStart = this.engine?.startFrame || 0;
    const tEnd = Math.max(tStart + 1, this.engine?.totalFrames || 120);
    const reqStart = options.start !== undefined ? options.start : tStart;
    const reqEnd = options.end !== undefined ? options.end : tEnd;

    // 0.8.4: a camera has one main track. A new non-Imp-Cam shot of a camera that already has one becomes a segment
    // of that track, and must not overlap the segments already there.
    let joinRowKey = null;
    let joinRowSeg = null;
    if (!options.isImportedCameraShot && !options.rowId && defaultCamId) {
      joinRowKey = this.getMainRowKeyForCamera(defaultCamId);
      if (joinRowKey) {
        const ov = this.findShotRowOverlap(joinRowKey, { id: '__new_shot__', name: options.name || '新片段', start: reqStart, end: reqEnd });
        if (ov) {
          this._lastShotRuleError = `相机已有主轨，新片段 ${reqStart}–${reqEnd}F 会和主轨上的片段重叠（${this.describeShotOverlap(ov)}）：先缩短或删除那个片段，或改用别的帧范围`;
          if (!options.silentRuleError) {
            this.showShotStatusBanner(`<span style="color:#f59e0b;font-weight:bold;">${this._lastShotRuleError}</span>`, 3600);
          }
          return null;
        }
        joinRowSeg = this.getRowSegmentsForShot(joinRowKey)[0] || null;
      }
    }

    const nextNum = this.getNextShotNumber(defaultCamId);
    const colorIdx = this.cameraShots.length;
    const newShotId = options.id || `shot_${Date.now()}_${nextNum}_${Math.floor(Math.random() * 10000)}`;
    const newShot = {
      id: newShotId,
      rowId: options.rowId || joinRowKey || newShotId,
      name: options.name || `Shot${nextNum}`,
      enabled: options.enabled !== undefined ? !!options.enabled : (joinRowSeg ? joinRowSeg.enabled !== false : true),
      color: options.color || joinRowSeg?.color || this.getCameraShotColor(colorIdx),
      cameraId: defaultCamId,
      cameraName: options.cameraName || null,
      rootObjectId: options.rootObjectId || null,
      rootObjectName: options.rootObjectName || null,
      qualifiedCameraName: options.qualifiedCameraName || null,
      appliedPorts: Array.isArray(options.appliedPorts) ? [...options.appliedPorts] : [],
      cameraOverrides: (options.cameraOverrides && typeof options.cameraOverrides === 'object')
        ? JSON.parse(JSON.stringify(options.cameraOverrides))
        : {},
      start: options.start !== undefined ? options.start : tStart,
      end: options.end !== undefined ? options.end : tEnd,
      linkMode: options.linkMode || null,
      rippleGroupId: options.rippleGroupId || null,
      chainGroupId: options.chainGroupId || null,
      mixGroupId: options.mixGroupId || null,
      mixPartnerId: options.mixPartnerId || null,
      mixRole: options.mixRole || null,
      mixLinks: Array.isArray(options.mixLinks) ? JSON.parse(JSON.stringify(options.mixLinks)) : undefined,
      isImportedCameraShot: !!options.isImportedCameraShot,
      importedFromCameraId: options.importedFromCameraId || null,
      importedFromCameraName: options.importedFromCameraName || null,
      importMode: options.importMode || (options.isImportedCameraShot ? 'override' : null),
      embeddedControlPackets: Array.isArray(options.embeddedControlPackets)
        ? JSON.parse(JSON.stringify(options.embeddedControlPackets))
        : undefined,
      _segSrcStart: options._segSrcStart !== undefined ? options._segSrcStart : undefined,
      _segSrcEnd: options._segSrcEnd !== undefined ? options._segSrcEnd : undefined,
      _fullSrcStart: options._fullSrcStart !== undefined ? options._fullSrcStart : undefined,
      _fullSrcEnd: options._fullSrcEnd !== undefined ? options._fullSrcEnd : undefined,
      _userExplicitlyAdded: options._userExplicitlyAdded ? true : undefined,
      scaleConfig: (options.scaleConfig && typeof options.scaleConfig === 'object')
        ? JSON.parse(JSON.stringify(options.scaleConfig))
        : undefined
    };
    this._syncShotLegacyLinkFields(newShot);
    this.syncShotCameraMetadata(newShot);
    this.cameraShots.push(newShot);
    this.selectedCameraShotId = newShot.id;
    this.selectedCameraShotIds = [newShot.id];
    if (newShot.cameraId) {
      this.recomputeCameraShotBindingsForCamera(newShot.cameraId);
    }
    if (!options.skipRender) this.renderCameraShotsTracks();
    if (!options.skipNotify) this.notifyChange();
    return newShot;
  }

  showShotStatusBanner(htmlMsg, durationMs = 3400) {
    const banner = document.getElementById('engine-status-banner');
    if (!banner) return;
    banner.style.display = 'block';
    banner.innerHTML = htmlMsg;
    if (this._shotBannerTimer) clearTimeout(this._shotBannerTimer);
    this._shotBannerTimer = setTimeout(() => {
      if (!this.activeShotCameraPickId && banner) {
        banner.style.display = 'none';
      }
    }, durationMs);
  }

  _getShotMixLinks(shot) {
    if (!shot) return [];
    const validShotIds = new Set((this.cameraShots || []).map(s => s?.id).filter(Boolean));
    const links = [];
    if (Array.isArray(shot.mixLinks) && shot.mixLinks.length > 0) {
      for (const ml of shot.mixLinks) {
        if (ml && ml.groupId && ml.partnerId && validShotIds.has(ml.partnerId)) {
          if (!links.some(x => x.groupId === ml.groupId || x.partnerId === ml.partnerId)) {
            links.push({ groupId: ml.groupId, partnerId: ml.partnerId, role: ml.role || 'out' });
          }
        }
      }
    } else if (shot.mixGroupId && shot.mixPartnerId && validShotIds.has(shot.mixPartnerId)) {
      links.push({ groupId: shot.mixGroupId, partnerId: shot.mixPartnerId, role: shot.mixRole || 'out' });
    }
    return links;
  }

  _syncShotLegacyLinkFields(shot) {
    if (!shot) return;
    const mLinks = this._getShotMixLinks(shot);
    if (mLinks.length > 0) {
      shot.mixLinks = mLinks;
      shot.mixGroupId = mLinks[mLinks.length - 1].groupId;
      shot.mixPartnerId = mLinks[mLinks.length - 1].partnerId;
      shot.mixRole = mLinks[mLinks.length - 1].role;
    } else {
      delete shot.mixLinks;
      delete shot.mixGroupId;
      delete shot.mixPartnerId;
      delete shot.mixRole;
    }
    const modes = [];
    if (shot.rippleGroupId) modes.push('ripple');
    if (shot.chainGroupId) modes.push('chain');
    if (mLinks.length > 0) modes.push('mix');
    if (modes.length > 0) {
      shot.linkMode = modes.join('_');
    } else {
      delete shot.linkMode;
    }
  }

  _clearShotRippleLink(shot) {
    if (!shot || !shot.rippleGroupId) return;
    const prevRippleId = shot.rippleGroupId;
    delete shot.rippleGroupId;
    this._syncShotLegacyLinkFields(shot);

    const remaining = (this.cameraShots || []).filter(s => s && s.id !== shot.id && s.rippleGroupId === prevRippleId);
    if (remaining.length < 2) {
      for (const r of remaining) {
        delete r.rippleGroupId;
        this._syncShotLegacyLinkFields(r);
      }
    }
  }

  _clearShotChainLink(shot) {
    if (!shot || !shot.chainGroupId) return;
    const prevChainId = shot.chainGroupId;
    delete shot.chainGroupId;
    this._syncShotLegacyLinkFields(shot);

    const remaining = (this.cameraShots || []).filter(s => s && s.id !== shot.id && s.chainGroupId === prevChainId);
    if (remaining.length < 2) {
      for (const r of remaining) {
        delete r.chainGroupId;
        this._syncShotLegacyLinkFields(r);
      }
    }
  }

  _clearShotMixLink(shot, targetMixGroupId = null) {
    if (!shot) return;
    const curLinks = this._getShotMixLinks(shot);
    const toRemove = targetMixGroupId
      ? curLinks.filter(l => l.groupId === targetMixGroupId)
      : curLinks;
    const removeGroupIds = new Set(toRemove.map(l => l.groupId));
    const removePartnerIds = new Set(toRemove.map(l => l.partnerId));

    shot.mixLinks = curLinks.filter(l => !removeGroupIds.has(l.groupId));
    if (shot.mixGroupId && removeGroupIds.has(shot.mixGroupId)) {
      delete shot.mixGroupId;
      delete shot.mixPartnerId;
      delete shot.mixRole;
    }
    this._syncShotLegacyLinkFields(shot);

    for (const s of (this.cameraShots || [])) {
      if (!s || s.id === shot.id) continue;
      if (removePartnerIds.has(s.id) || (s.mixGroupId && removeGroupIds.has(s.mixGroupId))) {
        const sLinks = this._getShotMixLinks(s).filter(l => !removeGroupIds.has(l.groupId) && l.partnerId !== shot.id);
        s.mixLinks = sLinks;
        if (s.mixGroupId && removeGroupIds.has(s.mixGroupId)) {
          delete s.mixGroupId;
          delete s.mixPartnerId;
          delete s.mixRole;
        }
        this._syncShotLegacyLinkFields(s);
      }
    }
  }

  _clearShotLinkage(shot) {
    if (!shot) return;
    this._clearShotRippleLink(shot);
    this._clearShotChainLink(shot);
    this._clearShotMixLink(shot, null);
  }

  _syncShotAppliedPortsRange(shot, notifyParent = true) {
    if (!shot || !Array.isArray(shot.appliedPorts) || shot.appliedPorts.length === 0) return;
    if (shot._fullSrcStart !== undefined || this.getRowSegmentsForShot(shot).length > 1) return;
    for (const pName of shot.appliedPorts) {
      if (this.connectedCameraControlsMap?.[pName]) {
        this.connectedCameraControlsMap[pName].start = shot.start;
        this.connectedCameraControlsMap[pName].end = shot.end;
      }
    }
    // in ComfyUI the parent answers with a widget write + whole-graph propagation + a camera resync: never per drag frame
    if (!notifyParent) return;
    try {
      window.parent?.postMessage({
        type: 'SHOT_TRACK_RANGE_UPDATED',
        shotId: shot.id,
        cameraId: shot.cameraId,
        appliedPorts: shot.appliedPorts,
        start: shot.start,
        end: shot.end
      }, '*');
    } catch (err) {}
  }

  removeCameraShotTrack(targetShotId = null, options = {}) {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length === 0) return;
    // 0.8.4: removes exactly the given / selected shot (no guessing "the last one of the current camera")
    const idToRemove = targetShotId || this.selectedCameraShotId;
    if (!idToRemove) {
      this.showShotStatusBanner('<span style="color:#f59e0b;font-weight:bold;">先选中要删除的片段</span>', 2400);
      return;
    }
    const idx = this.cameraShots.findIndex(s => s && s.id === idToRemove);
    if (idx === -1) return;
    if (!options.force) {
      const cand = this.cameraShots[idx];
      const candCamId = cand.cameraId || this.syncShotCameraMetadata(cand)?.data?.id || null;
      const camExists = !!(candCamId && this.sceneManager?.sceneObjects?.has(candCamId));
      if (!cand.isFromStageIn && !cand.isImportedCameraShot && camExists) {
        const ownLeft = this.cameraShots.filter(s => s && s !== cand && !s.isImportedCameraShot
          && s.cameraId === candCamId);
        if (ownLeft.length === 0) {
          this.showShotStatusBanner(`<span style="color:#f59e0b;font-weight:bold;">「${this.getShotEditCameraDisplayName(candCamId)}」只剩这一个主轨片段：每台相机保留一条主轨；不想让它出片就取消勾选</span>`, 3400);
          return;
        }
      }
    }
    const [removed] = this.cameraShots.splice(idx, 1);
    if (removed) {
      this._clearShotLinkage(removed);
    }

    // If a gray-locked upstream Shot Edit track bar is deleted in downstream 3D Stage,
    // record its deletion and detach the corresponding camera so it is no longer affected by upstream!
    if (removed && removed.isFromStageIn) {
      if (!this.localOverrides) this.initLocalOverrides?.();
      if (this.localOverrides) {
        if (!Array.isArray(this.localOverrides.deletedUpstreamShotIds)) {
          this.localOverrides.deletedUpstreamShotIds = [];
        }
        if (!Array.isArray(this.localOverrides.detachedUpstreamCameraIds)) {
          this.localOverrides.detachedUpstreamCameraIds = [];
        }
        const addDelShotId = (sid) => {
          if (!sid) return;
          if (!this.localOverrides.deletedUpstreamShotIds.includes(sid)) {
            this.localOverrides.deletedUpstreamShotIds.push(sid);
          }
          const rawSid = String(sid).replace(/^up_shot_/, '');
          if (rawSid && !this.localOverrides.deletedUpstreamShotIds.includes(rawSid)) {
            this.localOverrides.deletedUpstreamShotIds.push(rawSid);
          }
        };
        addDelShotId(removed.id);
        if (removed.rowId) addDelShotId(removed.rowId);

        const targetCamRec = this.syncShotCameraMetadata(removed) || (removed.cameraId ? this.sceneManager?.sceneObjects?.get(removed.cameraId) : null);
        const detachCamId = targetCamRec?.data?.id || removed.cameraId || null;
        if (detachCamId) {
          const extraUpShots = this.cameraShots.filter(s => s && s.isFromStageIn && (s.cameraId === detachCamId || (removed.rowId && s.rowId === removed.rowId)));
          for (const ex of extraUpShots) {
            addDelShotId(ex.id);
            if (ex.rowId) addDelShotId(ex.rowId);
          }
          this.cameraShots = this.cameraShots.filter(s => !(s && s.isFromStageIn && (s.cameraId === detachCamId || (removed.rowId && s.rowId === removed.rowId))));

          const addDetachCam = (cid) => {
            if (!cid) return;
            if (!this.localOverrides.detachedUpstreamCameraIds.includes(cid)) {
              this.localOverrides.detachedUpstreamCameraIds.push(cid);
            }
            const stripped = String(cid).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
            if (stripped && !this.localOverrides.detachedUpstreamCameraIds.includes(stripped)) {
              this.localOverrides.detachedUpstreamCameraIds.push(stripped);
            }
          };
          addDetachCam(detachCamId);
          if (targetCamRec?.data?.origCameraId) addDetachCam(targetCamRec.data.origCameraId);
          if (targetCamRec?.data?.name) addDetachCam(targetCamRec.data.name);

          if (targetCamRec && targetCamRec.data) {
            targetCamRec.data.detachedFromUpstream = true;
            targetCamRec.isFromSceneIn = false;
            targetCamRec.data.isFromSceneIn = false;
            targetCamRec.isFbxAnimatedCamera = false;
            targetCamRec.data.upstreamBakedBaseline = false;
            targetCamRec.data.originalKeyframes = null;
            targetCamRec.data.keyframes = {};
            targetCamRec.data.denseCurves = {};
            targetCamRec.data.trajectory = [];
            targetCamRec.data.appliedCameraControls = [];
            targetCamRec.data.motionKeyframes = null;
            targetCamRec.data.bezierTrajectory = null;
            if (targetCamRec.defaultCameraState) {
              targetCamRec.defaultCameraState.originalKeyframes = null;
              targetCamRec.defaultCameraState.motionKeyframes = null;
              targetCamRec.defaultCameraState.bezierTrajectory = null;
            }
            this.showShotStatusBanner?.(
              `<span style="color:#38bdf8;font-weight:700;">已删除上游锁定轨道「${removed.name || removed.id}」，相机「${targetCamRec.data.name || detachCamId}」已解除上游绑定，不再受上游影响</span>`,
              3000
            );
          }
        }
      }
    }

    if (Array.isArray(this.selectedCameraShotIds)) {
      this.selectedCameraShotIds = this.selectedCameraShotIds.filter(id => id !== removed?.id && this.cameraShots.some(s => s && s.id === id));
    }
    if (!this.selectedCameraShotId || !this.cameraShots.some(s => s && s.id === this.selectedCameraShotId)) {
      this.selectedCameraShotId = this.selectedCameraShotIds?.[this.selectedCameraShotIds.length - 1]
        || (this.cameraShots.length > 0 ? this.cameraShots[this.cameraShots.length - 1].id : null);
    }
    if (removed && removed.cameraId) {
      const remCamRec = this.sceneManager?.sceneObjects?.get(removed.cameraId) || this.syncShotCameraMetadata(removed);
      const remCamId = remCamRec?.data?.id || removed.cameraId;
      for (const s of (this.cameraShots || [])) {
        if (s && (s.cameraId === remCamId || s.cameraId === removed.cameraId)) {
          delete s._evaluatedPackets;
          delete s._evaluatedPacketsCacheKey;
        }
      }
      if (remCamRec) {
        remCamRec._hasUnrecordedMouseAdjustment = false;
        remCamRec._unrecordedPose = null;
        remCamRec._mouseDragBaseline = null;
        const stillHasImpShots = this.getShotsForCamera(remCamId).some(s => s && s.enabled !== false && s.isImportedCameraShot);
        if (!stillHasImpShots && remCamRec._cleanPreImpBasePose) {
          remCamRec.baseStagingPose = JSON.parse(JSON.stringify(remCamRec._cleanPreImpBasePose));
          if (remCamRec.defaultCameraState) {
            remCamRec.defaultCameraState.baseStagingPose = JSON.parse(JSON.stringify(remCamRec._cleanPreImpBasePose));
            remCamRec.defaultCameraState.pos = [...remCamRec._cleanPreImpBasePose.pos];
            remCamRec.defaultCameraState.rot = [...remCamRec._cleanPreImpBasePose.rot];
          }
          delete remCamRec._cleanPreImpBasePose;
        }
      }
      const remCamShots = this.getShotsForCamera(remCamId).filter(s => !s.isFromStageIn);
      if (remCamShots.length > 0 && !remCamShots.some(s => s.enabled !== false)) {
        this.activateExclusiveShotRowForCamera(remCamShots[remCamShots.length - 1]);
      } else {
        this.recomputeCameraShotBindingsForCamera(remCamId);
      }
    }
    // options.silent: part of a larger edit (deleting the camera) that renders and records one undo step itself
    if (options.silent) return;
    this.renderCameraShotsTracks();
    this.sceneManager.render();
    this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
    this.notifyChange({ immediateUndo: true });
  }

  evaluateCameraControlMotionForShot(camRec, cc, totalFrames, customHome = null) {
    const presetName = cc?.motion_script || 'reset';
    if (!camRec || !presetName || presetName === 'reset') return null;

    const home = (customHome && Array.isArray(customHome.pos) && Array.isArray(customHome.rot))
      ? customHome
      : this.getStackedBasePose(camRec);
    const startF = Math.max(0, parseInt(cc.start !== undefined ? cc.start : 0, 10) || 0);
    const endF = Math.max(startF + 1, parseInt(cc.end !== undefined ? cc.end : totalFrames, 10) || totalFrames);

    const posByFrame = {};
    const rotByFrame = {};
    const fovByFrame = {};

    for (let f = startF; f <= Math.min(totalFrames, endF); f++) {
      const cState = this.evaluateCameraControlMotionAtFrame(camRec, cc, f, totalFrames, home);
      if (cState) {
        posByFrame[f] = cState.pos;
        rotByFrame[f] = cState.rot;
        fovByFrame[f] = cState.fov;
      }
    }

    return {
      originPos: [...home.pos],
      originRot: [...home.rot],
      originFov: home.fov || 50,
      posByFrame,
      rotByFrame,
      fovByFrame
    };
  }

  evaluateCameraControlMotionAtFrame(camRec, cc, fFloat, totalFrames, customHome = null) {
    const presetName = cc?.motion_script || 'reset';
    if (!camRec || !presetName || presetName === 'reset') return null;

    const THREE = this.THREE || this.sceneManager?.THREE || window.THREE;
    if (!THREE) return null;

    const home = (customHome && Array.isArray(customHome.pos) && Array.isArray(customHome.rot))
      ? customHome
      : this.getStackedBasePose(camRec);
    const startF = Math.max(0, parseFloat(cc.start !== undefined ? cc.start : 0) || 0);
    const endF = Math.max(startF + 1, parseFloat(cc.end !== undefined ? cc.end : totalFrames) || totalFrames);
    const dur = Math.max(1, endF - startF);
    const len = Math.max(0.1, parseFloat(cc.strength) || 1.0);
    const speedMultiplier = Math.max(0.1, parseFloat(cc.speed) || 1.0);

    const resolvedTarget = this.resolveControlPacketTargetInfo(camRec, cc, 'chest');
    const T = resolvedTarget.pos;
    const tId = resolvedTarget.id;

    const pHome = [...home.pos];
    const rHome = [...home.rot];
    const fovHome = home.fov || 50;

    const pBase = new THREE.Vector3(pHome[0], pHome[1], pHome[2]);
    const rotEuler = new THREE.Euler(rHome[0] * Math.PI / 180, rHome[1] * Math.PI / 180, rHome[2] * Math.PI / 180, 'YXZ');
    const qBase = new THREE.Quaternion().setFromEuler(rotEuler);

    const vForward = new THREE.Vector3(0, 0, -1).applyQuaternion(qBase).normalize();
    const vRight = new THREE.Vector3(1, 0, 0).applyQuaternion(qBase).normalize();
    const vUp = new THREE.Vector3(0, 1, 0).applyQuaternion(qBase).normalize();

    const vTarget = new THREE.Vector3(T[0], T[1], T[2]);
    const toTarget = vTarget.clone().sub(pBase);
    const curDist = Math.max(0.5, toTarget.length());
    const smooth = (x) => x * x * (3 - 2 * x);
    const timeSpeedRatio = (dur / 120.0) * speedMultiplier;

    const calcLookAt = (eye, target) => {
      const vx = target[0] - eye[0];
      const vy = target[1] - eye[1];
      const vz = target[2] - eye[2];
      const dXZ = Math.sqrt(vx * vx + vz * vz);
      const pitch = Math.atan2(vy, Math.max(0.0001, dXZ)) * 180 / Math.PI;
      const yaw = Math.atan2(-vx, -vz) * 180 / Math.PI;
      return [pitch, yaw, 0];
    };

    const lerpAngle = (a, b, w) => {
      const d = ((((b - a) % 360) + 540) % 360) - 180;
      return a + d * w;
    };

    const t = Math.max(0, Math.min(1, (Number(fFloat) - startF) / dur));
    const p = smooth(t);
    let pos = [...pHome];
    let rot = [...rHome];
    let fov = fovHome;

    if (presetName === 'dolly_in') {
      const moveDist = 2.5 * len * timeSpeedRatio;
      const curPos = pBase.clone().add(vForward.clone().multiplyScalar(moveDist * p));
      pos = [curPos.x, curPos.y, curPos.z];
    } else if (presetName === 'dolly_out') {
      const moveDist = 2.8 * len * timeSpeedRatio;
      const curPos = pBase.clone().add(vForward.clone().multiplyScalar(-moveDist * p));
      pos = [curPos.x, curPos.y, curPos.z];
    } else if (presetName === 'orbit') {
      const center = vTarget.clone();
      const vRel = pBase.clone().sub(center);
      const baseRadius = Math.max(0.25, Math.sqrt(vRel.x * vRel.x + vRel.z * vRel.z));
      const baseAngle = Math.atan2(vRel.x, vRel.z);
      const radius = baseRadius;
      const numRevs = (dur / 120.0) * speedMultiplier * len;
      const angle = baseAngle + 2.0 * Math.PI * numRevs * p;
      const px = center.x + radius * Math.sin(angle);
      const pz = center.z + radius * Math.cos(angle);
      const py = pHome[1] + 0.15 * len * Math.sin(2.0 * Math.PI * numRevs * t);
      pos = [px, py, pz];
      const baseLook = calcLookAt(pHome, T);
      const look = calcLookAt(pos, T);
      rot = [look[0] + (rHome[0] - baseLook[0]), look[1] + (rHome[1] - baseLook[1]), rHome[2]];
    } else if (presetName === 'pan_left') {
      const panDeg = 30.0 * len * timeSpeedRatio;
      rot = [rHome[0], rHome[1] + panDeg * p, rHome[2]];
    } else if (presetName === 'pan_right') {
      const panDeg = 30.0 * len * timeSpeedRatio;
      rot = [rHome[0], rHome[1] - panDeg * p, rHome[2]];
    } else if (presetName === 'pedestal') {
      const liftDist = 1.6 * len * timeSpeedRatio;
      pos = [pHome[0], pHome[1] + liftDist * p, pHome[2]];
      const baseLook = calcLookAt(pHome, T);
      const curLook = calcLookAt(pos, T);
      rot = [rHome[0] + (curLook[0] - baseLook[0]), rHome[1] + (curLook[1] - baseLook[1]), rHome[2]];
    } else if (presetName === 'tilt_up') {
      const tiltDeg = 20.0 * len * timeSpeedRatio;
      rot = [rHome[0] + tiltDeg * p, rHome[1], rHome[2]];
    } else if (presetName === 'tilt_down') {
      const tiltDeg = 20.0 * len * timeSpeedRatio;
      rot = [rHome[0] - tiltDeg * p, rHome[1], rHome[2]];
    } else if (presetName === 'follow') {
      const fwdDist = 2.4 * len * timeSpeedRatio;
      const lat = 0.8 * len * Math.sin(Math.PI * p);
      const curPos = pBase.clone().add(vForward.clone().multiplyScalar(fwdDist * p)).add(vRight.clone().multiplyScalar(lat));
      pos = [curPos.x, curPos.y, curPos.z];
      const baseLook = calcLookAt(pHome, T);
      const curLook = calcLookAt(pos, T);
      rot = [rHome[0] + (curLook[0] - baseLook[0]), rHome[1] + (curLook[1] - baseLook[1]), rHome[2]];
    } else if (presetName === 'hitchcock') {
      const d0 = Math.max(1.2, curDist || 3.8);
      const moveDist = Math.min(d0 - 0.35, 1.8 * len * timeSpeedRatio);
      const curD = Math.max(0.35, d0 - moveDist * p);
      const curPos = pBase.clone().add(vForward.clone().multiplyScalar(d0 - curD));
      pos = [curPos.x, curPos.y, curPos.z];
      const tan0 = Math.tan((fovHome / 2) * Math.PI / 180);
      fov = Math.min(105, Math.max(12, 2 * Math.atan(tan0 * (d0 / Math.max(0.15, curD))) * 180 / Math.PI));
      const baseLook = calcLookAt(pHome, T);
      const curLook = calcLookAt(pos, T);
      rot = [rHome[0] + (curLook[0] - baseLook[0]), rHome[1] + (curLook[1] - baseLook[1]), rHome[2]];
    } else if (presetName === 'shake') {
      const numShakeCycles = Math.max(1, Math.round((dur / 120.0) * 3.0 * speedMultiplier));
      const env = Math.sin(Math.PI * t);
      const phase = 2.0 * Math.PI * numShakeCycles * t;
      const maxDist = 0.12 * len;
      const maxRot = 1.5 * len;
      const curPos = pBase.clone()
        .add(vRight.clone().multiplyScalar(maxDist * env * (0.7 * Math.sin(phase * 1.5) + 0.3 * Math.sin(phase * 3.2))))
        .add(vUp.clone().multiplyScalar(maxDist * env * (0.6 * Math.cos(phase * 1.2) + 0.4 * Math.cos(phase * 2.8))))
        .add(vForward.clone().multiplyScalar((maxDist * 0.5) * env * Math.sin(phase * 2.1)));
      pos = [curPos.x, curPos.y, curPos.z];
      rot = [
        rHome[0] + maxRot * env * (0.7 * Math.sin(phase * 1.3) + 0.3 * Math.sin(phase * 2.9)),
        rHome[1] + maxRot * env * (0.8 * Math.cos(phase * 1.1) + 0.2 * Math.cos(phase * 2.5)),
        rHome[2] + (maxRot * 0.6) * env * Math.sin(phase * 1.7)
      ];
    } else if (presetName === 'handheld_breath') {
      const cycles = Math.max(1, (dur / 90.0) * speedMultiplier);
      const ph = 2.0 * Math.PI * cycles * t;
      const ampPos = 0.035 * len;
      const ampRot = 0.65 * len;
      const curPos = pBase.clone()
        .add(vRight.clone().multiplyScalar(ampPos * (0.6 * Math.sin(ph) + 0.4 * Math.cos(ph * 0.5 + 0.8))))
        .add(vUp.clone().multiplyScalar(ampPos * 1.3 * (0.75 * Math.sin(ph * 0.8 - 0.4) + 0.25 * Math.sin(ph * 1.7))))
        .add(vForward.clone().multiplyScalar(ampPos * 0.4 * Math.cos(ph * 0.6)));
      pos = [curPos.x, curPos.y, curPos.z];
      rot = [
        rHome[0] + ampRot * (0.8 * Math.sin(ph * 0.8 - 0.2) + 0.2 * Math.cos(ph * 1.9)),
        rHome[1] + ampRot * 0.7 * Math.sin(ph * 0.5 + 0.5),
        rHome[2] + ampRot * 0.45 * Math.sin(ph * 0.9 + 1.1)
      ];
    } else if (presetName === 'impact_shake') {
      const freq = 14.0 * speedMultiplier;
      const attack = Math.min(1.0, t / 0.05);
      const decay = attack * Math.exp(-4.2 * t);
      const ph = 2.0 * Math.PI * freq * t;
      const maxPosAmp = 0.22 * len;
      const maxRotAmp = 3.2 * len;
      const curPos = pBase.clone()
        .add(vRight.clone().multiplyScalar(maxPosAmp * decay * Math.sin(ph * 1.3)))
        .add(vUp.clone().multiplyScalar(maxPosAmp * decay * Math.cos(ph * 1.7)))
        .add(vForward.clone().multiplyScalar(maxPosAmp * 0.5 * decay * Math.sin(ph * 0.9)));
      pos = [curPos.x, curPos.y, curPos.z];
      rot = [
        rHome[0] + maxRotAmp * decay * Math.sin(ph * 1.1),
        rHome[1] + maxRotAmp * 0.7 * decay * Math.cos(ph * 1.5),
        rHome[2] + maxRotAmp * 0.8 * decay * Math.sin(ph * 2.1)
      ];
    } else if (presetName === 'pov_head') {
      const pov = this.getTargetHeadPose(tId);
      pos = [...pov.pos];
      rot = [...pov.rot];
    } else if (presetName === 'wide_to_closeup') {
      // Direction 1 Goal-Driven Transition: Wide Shot -> Intimate Close-Up on Target Head/Chest
      const dirFromTarget = pBase.clone().sub(vTarget);
      if (dirFromTarget.lengthSq() < 1e-4) dirFromTarget.set(0, 0, 1);
      dirFromTarget.normalize();
      const closeDist = Math.max(1.05, 1.45 / Math.max(0.4, len));
      const headFocus = [T[0], T[1] + 0.14, T[2]];
      const pGoal = [
        headFocus[0] + dirFromTarget.x * closeDist,
        headFocus[1] + 0.05,
        headFocus[2] + dirFromTarget.z * closeDist
      ];
      pos = [
        pHome[0] + (pGoal[0] - pHome[0]) * p,
        pHome[1] + (pGoal[1] - pHome[1]) * p,
        pHome[2] + (pGoal[2] - pHome[2]) * p
      ];
      const baseLook = calcLookAt(pHome, headFocus);
      const lookGoal = calcLookAt(pGoal, headFocus);
      rot = [
        rHome[0] + lerpAngle(0, lookGoal[0] - baseLook[0], p),
        rHome[1] + lerpAngle(0, lookGoal[1] - baseLook[1], p),
        rHome[2]
      ];
      const fovGoal = Math.max(20, Math.min(40, fovHome * 0.58));
      fov = fovHome + (fovGoal - fovHome) * p;
    } else if (presetName === 'medium_to_closeup') {
      // Direction 1 Goal-Driven Transition: Medium Shot -> Emotional Close-Up
      const dirFromTarget = pBase.clone().sub(vTarget);
      if (dirFromTarget.lengthSq() < 1e-4) dirFromTarget.set(0, 0, 1);
      dirFromTarget.normalize();
      const closeDist = Math.max(0.95, 1.25 / Math.max(0.4, len));
      const headFocus = [T[0], T[1] + 0.16, T[2]];
      const pGoal = [
        headFocus[0] + dirFromTarget.x * closeDist,
        headFocus[1] + 0.04,
        headFocus[2] + dirFromTarget.z * closeDist
      ];
      pos = [
        pHome[0] + (pGoal[0] - pHome[0]) * p,
        pHome[1] + (pGoal[1] - pHome[1]) * p,
        pHome[2] + (pGoal[2] - pHome[2]) * p
      ];
      const baseLook = calcLookAt(pHome, headFocus);
      const lookGoal = calcLookAt(pGoal, headFocus);
      rot = [
        rHome[0] + lerpAngle(0, lookGoal[0] - baseLook[0], p),
        rHome[1] + lerpAngle(0, lookGoal[1] - baseLook[1], p),
        rHome[2]
      ];
      const fovGoal = Math.max(22, Math.min(36, fovHome * 0.68));
      fov = fovHome + (fovGoal - fovHome) * p;
    } else if (presetName === 'ots_left_to_right') {
      // Direction 1 Goal-Driven Transition: Over-The-Shoulder Left (OTS-L) -> Over-The-Shoulder Right (OTS-R)
      const latShift = 1.35 * len * p;
      const arcBack = -0.28 * len * Math.sin(Math.PI * p);
      const curPos = pBase.clone()
        .add(vRight.clone().multiplyScalar(latShift))
        .add(vForward.clone().multiplyScalar(arcBack));
      pos = [curPos.x, curPos.y, curPos.z];
      const baseLook = calcLookAt(pHome, T);
      const curLook = calcLookAt(pos, T);
      rot = [
        rHome[0] + (curLook[0] - baseLook[0]),
        rHome[1] + (curLook[1] - baseLook[1]),
        rHome[2]
      ];
    } else if (presetName === 'low_to_eye_orbit') {
      // Direction 1 Goal-Driven Transition: Heroic Low-Angle Orbit rising to Eye-Level
      const center = vTarget.clone();
      const vRel = pBase.clone().sub(center);
      const baseRadius = Math.max(0.9, Math.sqrt(vRel.x * vRel.x + vRel.z * vRel.z));
      const baseAngle = Math.atan2(vRel.x, vRel.z);
      const orbitSpan = (Math.PI * 0.5) * len * Math.max(0.5, timeSpeedRatio);
      const angle = baseAngle + orbitSpan * p;
      const px = center.x + baseRadius * Math.sin(angle);
      const pz = center.z + baseRadius * Math.cos(angle);
      const lowY = Math.max(0.12, pHome[1] - 0.55 * len * (1 - p));
      const eyeY = Math.max(0.3, T[1] + 0.08);
      const py = lowY * (1 - p) + eyeY * p;
      pos = [px, py, pz];
      const baseLook = calcLookAt([pHome[0], lowY, pHome[2]], T);
      const curLook = calcLookAt(pos, T);
      rot = [
        rHome[0] + (curLook[0] - baseLook[0]),
        rHome[1] + (curLook[1] - baseLook[1]),
        rHome[2]
      ];
    }

    // Direction 2 Guardrail: Prevent camera ground penetration (Y >= 0.05m)
    if (pHome[1] >= 0.05 && pos[1] < 0.05) {
      pos[1] = 0.05;
    }

    return {
      originPos: pHome,
      originRot: rHome,
      originFov: fovHome,
      pos,
      rot,
      fov
    };
  }

  _buildEvaluatedPacketsForSingleShot(shot, camRec, totalFrames, cacheKey = null, customHome = null) {
    if (!shot || !camRec) return [];
    const packets = [];
    const effStart = (shot.scaleConfig && shot.scaleConfig.enabled && shot.scaleConfig.srcStart !== undefined)
      ? Number(shot.scaleConfig.srcStart)
      : (shot._segSrcStart !== undefined ? Number(shot._segSrcStart) : (shot.start !== undefined ? Number(shot.start) : 0));
    const effEnd = (shot.scaleConfig && shot.scaleConfig.enabled && shot.scaleConfig.origDuration !== undefined)
      ? (effStart + Math.max(1, Number(shot.scaleConfig.origDuration)))
      : (shot._segSrcEnd !== undefined ? Math.max(effStart, Number(shot._segSrcEnd)) : Math.max(effStart, shot.end !== undefined ? Number(shot.end) : totalFrames));
    const ccSpanStart = (shot._fullSrcStart !== undefined) ? Number(shot._fullSrcStart) : effStart;
    const ccSpanEnd = (shot._fullSrcEnd !== undefined) ? Math.max(ccSpanStart + 1, Number(shot._fullSrcEnd)) : Math.max(ccSpanStart + 1, effEnd);
    const segWinStart = shot.start !== undefined ? Number(shot.start) : ccSpanStart;
    const segWinEnd = shot.end !== undefined ? Number(shot.end) : ccSpanEnd;
    const maxEvalFrames = Math.max(totalFrames, ccSpanEnd + 1, effEnd + 1);
    const ports = Array.isArray(shot.appliedPorts) ? shot.appliedPorts : [];
    if (shot.isFromStageIn || (ports.length === 0 && Array.isArray(shot.embeddedControlPackets) && shot.embeddedControlPackets.length > 0)) {
      if (Array.isArray(shot.embeddedControlPackets) && shot.embeddedControlPackets.length > 0) {
        for (const rawCC of shot.embeddedControlPackets) {
          if (!rawCC) continue;
          const ccCopy = JSON.parse(JSON.stringify(rawCC));
          ccCopy.start = ccSpanStart;
          ccCopy.end = ccSpanEnd;
          ccCopy._segStart = segWinStart;
          ccCopy._segEnd = segWinEnd;
          ccCopy._shotId = shot.id;
          ccCopy._evaluatedMotion = this.evaluateCameraControlMotionForShot(camRec, ccCopy, maxEvalFrames, customHome);
          packets.push(ccCopy);
        }
      }
    } else {
      for (const portName of ports) {
        const rawCC = this.connectedCameraControlsMap?.[portName]
          || (shot.embeddedControlPackets || []).find(p => p && p._portName === portName);
        if (!rawCC) continue;
        const ccCopy = JSON.parse(JSON.stringify(rawCC));
        ccCopy.start = ccSpanStart;
        ccCopy.end = ccSpanEnd;
        ccCopy._segStart = segWinStart;
        ccCopy._segEnd = segWinEnd;
        ccCopy._shotId = shot.id;
        ccCopy._evaluatedMotion = this.evaluateCameraControlMotionForShot(camRec, ccCopy, maxEvalFrames, customHome);
        packets.push(ccCopy);
      }
    }
    shot._evaluatedPackets = packets;
    shot._evaluatedPacketsCacheKey = cacheKey;
    return packets;
  }


  _mapShotScaledFrame(shot, rawFrame) {
    const fRaw = Number(rawFrame || 0);
    if (!shot) return fRaw;
    const sStart = shot.start !== undefined ? Number(shot.start) : 0;
    const sEnd = Math.max(sStart, shot.end !== undefined ? Number(shot.end) : (this.engine?.totalFrames || 120));
    const newDur = Math.max(1, sEnd - sStart);

    if (!shot.scaleConfig || !shot.scaleConfig.enabled) {
      if (shot._segSrcStart !== undefined) {
        const segS0 = Number(shot._segSrcStart);
        if (shot._segSrcEnd !== undefined) {
          const segSpan = Math.max(0, Number(shot._segSrcEnd) - segS0);
          const barSpan = Math.max(0, sEnd - sStart);
          if (Math.abs(segSpan - barSpan) < 1e-4 || barSpan <= 0) {
            return segS0 + (fRaw - sStart);
          }
          return segS0 + ((fRaw - sStart) / barSpan) * segSpan;
        }
        return segS0 + (fRaw - sStart);
      }
      return fRaw;
    }

    const sc = shot.scaleConfig;
    const origDur = Math.max(1, Number(sc.origDuration) || (Number(sc.srcEnd) - Number(sc.srcStart)) || newDur);
    const srcStart = sc.srcStart !== undefined ? Number(sc.srcStart) : (sc.origStart !== undefined ? Number(sc.origStart) : sStart);

    const t = fRaw - sStart;
    if (t <= 0) return srcStart;
    if (t >= newDur) return srcStart + origDur;

    const easeInOn = (sc.easeInEnabled !== undefined) ? !!sc.easeInEnabled : false;
    const easeOutOn = (sc.easeOutEnabled !== undefined) ? !!sc.easeOutEnabled : false;

    if (!easeInOn && !easeOutOn) {
      return srcStart + (t / newDur) * origDur;
    }

    const pIn = easeInOn ? Math.max(0, Math.min(0.49, (Number(sc.easeInEndPct) || 0) / 100.0)) : 0;
    const pOutStart = easeOutOn ? Math.max(pIn + 0.02, Math.min(1.0, (sc.easeOutStartPct !== undefined ? Number(sc.easeOutStartPct) : 90) / 100.0)) : 1.0;
    const pOut = easeOutOn ? Math.max(0, 1.0 - pOutStart) : 0;

    const t_in = pIn * newDur;
    const t_out = pOut * newDur;
    const halfRamp = 0.5 * (t_in + t_out);
    const denom = Math.max(0.01, newDur - halfRamp);
    let v_mid = (origDur - halfRamp) / denom;
    if (v_mid < 0.01) v_mid = 0.01;

    let s = 0;
    if (t <= t_in && t_in > 1e-4) {
      s = t + 0.5 * ((v_mid - 1.0) / t_in) * t * t;
    } else if (t <= newDur - t_out) {
      const s_in = t_in * 0.5 * (1.0 + v_mid);
      s = s_in + (t - t_in) * v_mid;
    } else {
      const s_in = t_in * 0.5 * (1.0 + v_mid);
      const s_mid = Math.max(0, newDur - t_in - t_out) * v_mid;
      const w = t - (newDur - t_out);
      s = s_in + s_mid + w * v_mid + (t_out > 1e-4 ? 0.5 * ((1.0 - v_mid) / t_out) * w * w : 0);
    }

    return srcStart + Math.max(0, Math.min(origDur, s));
  }

  toggleShotBladeMode(forceState = null) {
    this.isShotBladeMode = (forceState !== null) ? !!forceState : !this.isShotBladeMode;
    const btnBlade = document.getElementById('btn-camera-shot-blade');
    if (btnBlade) btnBlade.classList.toggle('active', this.isShotBladeMode);
    const csBody = document.getElementById('camera-shots-body');
    if (csBody) csBody.classList.toggle('blade-mode-active', this.isShotBladeMode);
    this.renderCameraShotsTracks();
  }

  splitCameraShotAtFrame(shotId, cutFrame) {
    if (!Array.isArray(this.cameraShots)) return null;
    const idx = this.cameraShots.findIndex(s => s && s.id === shotId && !s.isFromStageIn);
    if (idx === -1) return null;
    const shot = this.cameraShots[idx];
    const defStart = this.engine?.startFrame || 0;
    const defEnd = Math.max(defStart + 1, this.engine?.totalFrames || 120);
    const origStart = shot.start !== undefined ? Number(shot.start) : defStart;
    const origEnd = shot.end !== undefined ? Number(shot.end) : defEnd;
    const cFrame = Math.round(cutFrame);
    if (cFrame <= origStart || cFrame > origEnd) return null;

    shot.rowId = shot.rowId || shot.id;
    const rowSegsBefore = this.getRowSegmentsForShot(shot);
    const canonicalName = rowSegsBefore[0]?.name || shot.name || 'Shot1';
    const canonicalEnabled = rowSegsBefore[0] ? (rowSegsBefore[0].enabled !== false) : (shot.enabled !== false);
    const canonicalCameraId = rowSegsBefore[0]?.cameraId || shot.cameraId || null;

    const midSrc = Math.round(this._mapShotScaledFrame(shot, cFrame));
    const s0 = (shot.scaleConfig && shot.scaleConfig.enabled)
      ? Number(shot.scaleConfig.srcStart ?? origStart)
      : (shot._segSrcStart !== undefined ? Number(shot._segSrcStart) : origStart);
    const s1 = (shot.scaleConfig && shot.scaleConfig.enabled)
      ? Number(shot.scaleConfig.srcEnd ?? origEnd)
      : (shot._segSrcEnd !== undefined ? Number(shot._segSrcEnd) : origEnd);
    const fullSrcStart = shot._fullSrcStart !== undefined ? Number(shot._fullSrcStart) : s0;
    const fullSrcEnd = shot._fullSrcEnd !== undefined ? Number(shot._fullSrcEnd) : s1;

    const clampedMidSrc = Math.max(s0 + 1, Math.min(s1, midSrc));
    const leftSrcEnd = Math.max(s0, clampedMidSrc - 1);
    const leftEndFrame = Math.max(origStart, cFrame - 1);

    let leftScaleCfg = undefined;
    let rightScaleCfg = undefined;
    if (shot.scaleConfig && shot.scaleConfig.enabled) {
      leftScaleCfg = {
        ...JSON.parse(JSON.stringify(shot.scaleConfig)),
        origStart: origStart,
        origEnd: leftEndFrame,
        origDuration: Math.max(1, leftSrcEnd - s0),
        srcStart: s0,
        srcEnd: leftSrcEnd
      };
      rightScaleCfg = {
        ...JSON.parse(JSON.stringify(shot.scaleConfig)),
        origStart: cFrame,
        origEnd: origEnd,
        origDuration: Math.max(1, s1 - clampedMidSrc),
        srcStart: clampedMidSrc,
        srcEnd: s1
      };
    }

    shot.name = canonicalName;
    shot.enabled = canonicalEnabled;
    shot.end = leftEndFrame;
    shot._segSrcStart = s0;
    shot._segSrcEnd = leftSrcEnd;
    shot._fullSrcStart = fullSrcStart;
    shot._fullSrcEnd = fullSrcEnd;
    if (leftScaleCfg) shot.scaleConfig = leftScaleCfg;

    const newShotId = `shot_${Date.now()}_seg_${Math.floor(Math.random() * 10000)}`;
    const rightShot = {
      id: newShotId,
      rowId: shot.rowId,
      name: canonicalName,
      enabled: canonicalEnabled,
      color: shot.color,
      cameraId: canonicalCameraId,
      cameraName: shot.cameraName || null,
      rootObjectId: shot.rootObjectId || null,
      rootObjectName: shot.rootObjectName || null,
      qualifiedCameraName: shot.qualifiedCameraName || null,
      appliedPorts: Array.isArray(shot.appliedPorts) ? [...shot.appliedPorts] : [],
      isImportedCameraShot: !!shot.isImportedCameraShot,
      importedFromCameraId: shot.importedFromCameraId || null,
      importedFromCameraName: shot.importedFromCameraName || null,
      importMode: shot.importMode || null,
      importedSourceSig: shot.importedSourceSig || undefined,
      importedSourceRange: Array.isArray(shot.importedSourceRange) ? [...shot.importedSourceRange] : undefined,
      embeddedControlPackets: Array.isArray(shot.embeddedControlPackets)
        ? JSON.parse(JSON.stringify(shot.embeddedControlPackets))
        : undefined,
      cameraOverrides: shot.cameraOverrides ? JSON.parse(JSON.stringify(shot.cameraOverrides)) : {},
      start: cFrame,
      end: origEnd,
      _segSrcStart: clampedMidSrc,
      _segSrcEnd: s1,
      _fullSrcStart: fullSrcStart,
      _fullSrcEnd: fullSrcEnd,
      _userExplicitlyAdded: shot._userExplicitlyAdded ? true : undefined,
      scaleConfig: rightScaleCfg
    };
    this.syncShotCameraMetadata(rightShot);
    this.cameraShots.splice(idx + 1, 0, rightShot);
    this.selectedCameraShotId = rightShot.id;
    this.selectedCameraShotIds = [rightShot.id];
    if (rightShot.cameraId) {
      this.recomputeCameraShotBindingsForCamera(rightShot.cameraId);
    }
    this.renderCameraShotsTracks();
    this.sceneManager?.render?.();
    this.notifyChange({ immediateUndo: true });
    return rightShot;
  }

  resetShotScaleToOriginal(shot, options = {}) {
    if (!shot) return;
    const defStart = this.engine?.startFrame || 0;
    const defEnd = Math.max(defStart + 1, this.engine?.totalFrames || 120);
    const curStart = shot.start !== undefined ? shot.start : defStart;
    const curEnd = shot.end !== undefined ? shot.end : defEnd;
    const sc = shot.scaleConfig;
    const origDur = Math.max(
      1,
      sc?.origDuration ||
      (sc?.srcEnd !== undefined && sc?.srcStart !== undefined ? (sc.srcEnd - sc.srcStart) : 0) ||
      (shot._segSrcEnd !== undefined && shot._segSrcStart !== undefined ? (shot._segSrcEnd - shot._segSrcStart) : (curEnd - curStart))
    );
    const savedSrcStart = sc?.srcStart !== undefined ? sc.srcStart : (shot._segSrcStart !== undefined ? shot._segSrcStart : curStart);
    const newEnd = curStart + origDur;
    const tailDelta = newEnd - curEnd;
    // 0.8.4: back to 1:1 length must not run into the next segment of the same track
    const scaleOv = this.findShotRowOverlap(shot.rowId || shot.id, { id: shot.id, name: shot.name, start: curStart, end: newEnd });
    if (scaleOv) {
      this.showShotStatusBanner(`<span style="color:#f59e0b;font-weight:bold;">取消 Scale 没有执行：恢复原长 ${curStart}–${newEnd}F 后，${this.describeShotOverlap(scaleOv)}。先把后面的片段挪开</span>`, 3600);
      return false;
    }

    const rowSegs = this.getRowSegmentsForShot(shot);
    delete shot.scaleConfig;
    if (rowSegs.length > 1) {
      shot._segSrcStart = savedSrcStart;
      shot._segSrcEnd = savedSrcStart + origDur;
    } else {
      delete shot._segSrcStart;
      delete shot._segSrcEnd;
    }
    shot.end = newEnd;

    // Scale segment start/end changes do not shift or affect other segments.

    this._syncShotAppliedPortsRange(shot);
    if (shot.cameraId) this.recomputeCameraShotBindingsForCamera(shot.cameraId);
    if (!options.skipRender) {
      this.renderCameraShotsTracks();
      this.sceneManager?.render?.();
      this.notifyChange({ immediateUndo: true });
    }
  }

  toggleScaleOnSelectedShots() {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length === 0) return;
    const selIds = (Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0)
      ? this.selectedCameraShotIds
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []);
    const targets = this.cameraShots.filter(s => s && !s.isFromStageIn && selIds.includes(s.id));
    if (targets.length === 0) {
      this.showShotStatusBanner('<span style="color:#f59e0b;font-weight:bold;">Scale 变速：请先点击选中一个需要开启时间缩放的 Shot 轨道条！</span>');
      return;
    }

    const defStart = this.engine?.startFrame || 0;
    const defEnd = Math.max(defStart + 1, this.engine?.totalFrames || 120);
    const allAlreadyEnabled = targets.every(s => s.scaleConfig && s.scaleConfig.enabled);

    for (const s of targets) {
      if (allAlreadyEnabled) {
        this.resetShotScaleToOriginal(s, { skipRender: true });
      } else {
        const curSt = s.start !== undefined ? s.start : defStart;
        const curEd = Math.max(curSt + 1, s.end !== undefined ? s.end : defEnd);
        const srcSt = s._segSrcStart !== undefined ? s._segSrcStart : curSt;
        const srcEd = s._segSrcEnd !== undefined ? Math.max(srcSt + 1, s._segSrcEnd) : curEd;
        const dur = Math.max(1, srcEd - srcSt);
        if (!s.scaleConfig) {
          s.scaleConfig = {
            enabled: true,
            origStart: srcSt,
            origEnd: srcEd,
            origDuration: dur,
            srcStart: srcSt,
            srcEnd: srcEd,
            easeEnabled: false,
            easeInEnabled: false,
            easeOutEnabled: false,
            easeInEndPct: 6,
            easeOutStartPct: 90
          };
        } else {
          s.scaleConfig.enabled = true;
          if (s.scaleConfig.easeInEnabled === undefined) {
            s.scaleConfig.easeInEnabled = false;
          }
          if (s.scaleConfig.easeOutEnabled === undefined) {
            s.scaleConfig.easeOutEnabled = false;
          }
          s.scaleConfig.easeEnabled = !!(s.scaleConfig.easeInEnabled || s.scaleConfig.easeOutEnabled);
          if (!s.scaleConfig.origDuration) {
            s.scaleConfig.origStart = srcSt;
            s.scaleConfig.origEnd = srcEd;
            s.scaleConfig.origDuration = dur;
            s.scaleConfig.srcStart = srcSt;
            s.scaleConfig.srcEnd = srcEd;
          }
        }
      }
      if (s.cameraId) this.recomputeCameraShotBindingsForCamera(s.cameraId);
    }

    this.curveEditor?.renderTabs?.();
    this.renderCameraShotsTracks();
    this.sceneManager?.render?.();
    this.notifyChange({ immediateUndo: true });
  }

  renderCameraShotsScalePanel() {
    const panel = document.getElementById('camera-shots-scale-panel');
    if (!panel) return;
    const selShot = (this.cameraShots || []).find(s => s && !s.isFromStageIn && s.id === this.selectedCameraShotId);
    if (!selShot || !selShot.scaleConfig || !selShot.scaleConfig.enabled) {
      panel.style.display = 'none';
      panel.innerHTML = '';
      return;
    }

    const sc = selShot.scaleConfig;
    const curSt = selShot.start !== undefined ? selShot.start : 0;
    const curEd = Math.max(curSt + 1, selShot.end !== undefined ? selShot.end : 120);
    const newDur = Math.max(1, curEd - curSt);
    const origDur = Math.max(1, sc.origDuration || (sc.srcEnd - sc.srcStart) || newDur);
    const srcSt = sc.srcStart !== undefined ? sc.srcStart : (sc.origStart ?? curSt);
    const srcEd = srcSt + origDur;
    const rAvg = origDur / newDur;
    const easeInOn = (sc.easeInEnabled !== undefined) ? !!sc.easeInEnabled : false;
    const easeOutOn = (sc.easeOutEnabled !== undefined) ? !!sc.easeOutEnabled : false;
    const pIn = Math.max(0, Math.min(49, Math.round(parseFloat(sc.easeInEndPct) || 0)));
    const pOutStart = Math.max(pIn + 2, Math.min(100, Math.round(sc.easeOutStartPct !== undefined ? parseFloat(sc.easeOutStartPct) : 90)));
    const speedModeLabel = Math.abs(rAvg - 1.0) < 0.01 ? '1.00x' : (rAvg < 1.0 ? `减速${rAvg.toFixed(2)}x` : `加速${rAvg.toFixed(2)}x`);

    panel.style.display = 'flex';
    panel.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:3px 10px;background:#151924;border-bottom:1px solid #283042;font-size:10.5px;color:#cbd5e1;flex-shrink:0;';
    panel.innerHTML = `
      <span style="font-family:monospace;color:#cbd5e1;font-weight:600;" title="拖动轨道条首尾边缘可缩放时长（减速/加速）；整体平移轨道条可同步平移所影响的源数据帧范围">
        【<b style="color:#38bdf8;">${srcSt}F-${srcEd}F</b>】-&gt; 【<b style="color:#4ade80;">${curSt}F-${curEd}F</b>】
      </span>
      <span style="padding:1px 6px;border-radius:3px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.5);color:#fbbf24;font-weight:700;font-family:monospace;">
        ${speedModeLabel}
      </span>
      <label style="display:inline-flex;align-items:center;gap:3px;cursor:pointer;color:#e2e8f0;font-weight:600;margin-left:4px;" title="勾选后前段 0% 至指定百分比速度从 1.0x 平滑过渡到目标速度">
        <input id="shot-scale-ease-in-chk" type="checkbox" ${easeInOn ? 'checked' : ''} style="accent-color:#38bdf8;cursor:pointer;margin:0;">
        <span>淡入0%-</span>
      </label>
      <input id="shot-scale-ease-in" type="number" min="0" max="49" step="1" value="${pIn}" style="width:40px;height:18px;background:#0f172a;border:1px solid #334155;color:#38bdf8;font-size:10px;font-family:monospace;border-radius:3px;padding:0 3px;text-align:right;" title="淡入结束百分比">
      <span style="color:#94a3b8;margin-left:-4px;">%</span>
      <label style="display:inline-flex;align-items:center;gap:3px;cursor:pointer;color:#e2e8f0;font-weight:600;margin-left:4px;" title="勾选后从指定百分比至 100% 速度从目标速度平滑恢复到 1.0x">
        <input id="shot-scale-ease-out-chk" type="checkbox" ${easeOutOn ? 'checked' : ''} style="accent-color:#38bdf8;cursor:pointer;margin:0;">
        <span>淡出</span>
      </label>
      <input id="shot-scale-ease-out" type="number" min="51" max="100" step="1" value="${pOutStart}" style="width:40px;height:18px;background:#0f172a;border:1px solid #334155;color:#38bdf8;font-size:10px;font-family:monospace;border-radius:3px;padding:0 3px;text-align:right;" title="淡出开始百分比">
      <span style="color:#94a3b8;margin-left:-4px;">%-100%</span>
      <button id="btn-shot-scale-reset" type="button" class="btn-secondary" style="margin-left:auto;height:19px;padding:0 6px;font-size:10px;border:1px solid #334155;color:#cbd5e1;border-radius:3px;cursor:pointer;" title="将当前轨道条恢复为原始 1:1 长度 (${origDur}F)">恢复1:1</button>
    `;

    const chkEaseIn = panel.querySelector('#shot-scale-ease-in-chk');
    if (chkEaseIn) {
      chkEaseIn.onchange = (e) => {
        sc.easeInEnabled = !!e.target.checked;
        sc.easeEnabled = !!(sc.easeInEnabled || (sc.easeOutEnabled !== undefined ? sc.easeOutEnabled : sc.easeEnabled));
        this.renderCameraShotsTracks();
        this.sceneManager?.render?.();
        this.notifyChange();
      };
    }
    const chkEaseOut = panel.querySelector('#shot-scale-ease-out-chk');
    if (chkEaseOut) {
      chkEaseOut.onchange = (e) => {
        sc.easeOutEnabled = !!e.target.checked;
        sc.easeEnabled = !!((sc.easeInEnabled !== undefined ? sc.easeInEnabled : sc.easeEnabled) || sc.easeOutEnabled);
        this.renderCameraShotsTracks();
        this.sceneManager?.render?.();
        this.notifyChange();
      };
    }
    const inpIn = panel.querySelector('#shot-scale-ease-in');
    if (inpIn) {
      inpIn.onchange = (e) => {
        sc.easeInEndPct = Math.max(0, Math.min(49, parseInt(e.target.value, 10) || 0));
        this.renderCameraShotsTracks();
        this.sceneManager?.render?.();
        this.notifyChange();
      };
    }
    const inpOut = panel.querySelector('#shot-scale-ease-out');
    if (inpOut) {
      inpOut.onchange = (e) => {
        sc.easeOutStartPct = Math.max(51, Math.min(100, parseInt(e.target.value, 10) || 90));
        this.renderCameraShotsTracks();
        this.sceneManager?.render?.();
        this.notifyChange();
      };
    }
    const btnReset = panel.querySelector('#btn-shot-scale-reset');
    if (btnReset) {
      btnReset.onclick = (e) => {
        e.stopPropagation();
        this.resetShotScaleToOriginal(selShot);
      };
    }
  }

  evaluateCameraStateForShot(shot, rawFrame, _skipMixBlend = false, _strictSingleShotWindow = false) {
    if (!shot || !this.sceneManager) return null;
    let camRec = this.syncShotCameraMetadata(shot);
    if (!camRec) {
      const fallbackCamId = this.sceneManager.activeCameraId || this.sceneManager.getCameras?.()?.[0]?.data?.id || null;
      camRec = fallbackCamId ? this.sceneManager.sceneObjects.get(fallbackCamId) : null;
    }
    if (!camRec || !camRec.data) return null;

    const eff = this.getEffectiveCameraStateForShot(camRec, shot) || camRec.data;
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const totalFrames = this.engine?.totalFrames || 120;
    const sStart = Math.max(0, parseInt(shot.start !== undefined ? shot.start : 0, 10) || 0);
    const sEnd = Math.max(sStart, parseInt(shot.end !== undefined ? shot.end : totalFrames, 10) || totalFrames);
    const clampedRawF = Math.max(sStart, Math.min(sEnd, Number(rawFrame || 0)));
    const f = this._mapShotScaledFrame(shot, clampedRawF);

    const rawBsp = eff.baseStagingPose || eff.basePose || {
      pos: eff.pos || camRec.data.pos || [0, 1.25, 3.8],
      rot: eff.rot || camRec.data.rot || [-5.2, 0, 0],
      fov: eff.userFov || eff.fov || camRec.data.fov || 50,
      far: eff.userFar !== undefined ? eff.userFar : (eff.far !== undefined ? eff.far : 100)
    };
    const offX = parseFloat(eff.framingOffsetX) || 0;
    const offY = parseFloat(eff.framingOffsetY) || 0;
    const dutch = parseFloat(eff.dutchAngle) || 0;
    const sb = eff.shotBlockOffset;

    const homePos = [...(rawBsp.pos || [0, 1.25, 3.8])];
    const rawRot = [...(rawBsp.rot || [-5.2, 0, 0])];
    if (sb && Array.isArray(sb.localPos) && THREE) {
      const eulerSb = new THREE.Euler(rawRot[0] * Math.PI / 180, rawRot[1] * Math.PI / 180, rawRot[2] * Math.PI / 180, 'YXZ');
      const qSb = new THREE.Quaternion().setFromEuler(eulerSb);
      const vR = new THREE.Vector3(1, 0, 0).applyQuaternion(qSb).normalize();
      const vU = new THREE.Vector3(0, 1, 0).applyQuaternion(qSb).normalize();
      const vF = new THREE.Vector3(0, 0, -1).applyQuaternion(qSb).normalize();
      const dSb = new THREE.Vector3()
        .add(vR.multiplyScalar(sb.localPos[0] || 0))
        .add(vU.multiplyScalar(sb.localPos[1] || 0))
        .add(vF.multiplyScalar(sb.localPos[2] || 0));
      homePos[0] += dSb.x;
      homePos[1] += dSb.y;
      homePos[2] += dSb.z;
    }
    const home = {
      pos: homePos,
      rot: [rawRot[0] + offY, rawRot[1] - offX, rawRot[2] + dutch],
      fov: eff.userFov || eff.fov || rawBsp.fov || 50,
      far: eff.userFar !== undefined ? eff.userFar : (eff.far !== undefined ? eff.far : 100)
    };

    let px = home.pos[0];
    let py = home.pos[1];
    let pz = home.pos[2];
    let rx = home.rot[0];
    let ry = home.rot[1];
    let rz = home.rot[2];
    let fov = home.fov || 50;

    const origKfs = eff.originalKeyframes;
    const hasOrigAnim = !!(origKfs && typeof origKfs === 'object' && (
      (Array.isArray(origKfs.position) && origKfs.position.length > 0) ||
      (Array.isArray(origKfs.rotation) && origKfs.rotation.length > 0) ||
      (Array.isArray(origKfs.fov) && this.hasTrackVariation(origKfs.fov, 0.01)) ||
      (origKfs._customChannels && Object.keys(origKfs._customChannels).length > 0)
    )) || !!camRec.isFbxAnimatedCamera;

    if (hasOrigAnim && origKfs) {
      if (Array.isArray(origKfs.position) && origKfs.position.length > 0) {
        const op = this.engine.interpolateVector3(origKfs.position, f, home.pos);
        px = op[0]; py = op[1]; pz = op[2];
      }
      if (Array.isArray(origKfs.position_x) && origKfs.position_x.length > 0) px = this.engine.interpolateScalar(origKfs.position_x, f, px);
      if (Array.isArray(origKfs.position_y) && origKfs.position_y.length > 0) py = this.engine.interpolateScalar(origKfs.position_y, f, py);
      if (Array.isArray(origKfs.position_z) && origKfs.position_z.length > 0) pz = this.engine.interpolateScalar(origKfs.position_z, f, pz);
      if (Array.isArray(origKfs.rotation) && origKfs.rotation.length > 0) {
        const orot = this.engine.interpolateVector3(origKfs.rotation, f, home.rot);
        rx = orot[0] + offY; ry = orot[1] - offX; rz = orot[2] + dutch;
      }
      if (Array.isArray(origKfs.rotation_x) && origKfs.rotation_x.length > 0) rx = this.engine.interpolateScalar(origKfs.rotation_x, f, home.rot[0]) + offY;
      if (Array.isArray(origKfs.rotation_y) && origKfs.rotation_y.length > 0) ry = this.engine.interpolateScalar(origKfs.rotation_y, f, home.rot[1]) - offX;
      if (Array.isArray(origKfs.rotation_z) && origKfs.rotation_z.length > 0) rz = this.engine.interpolateScalar(origKfs.rotation_z, f, home.rot[2]) + dutch;
      if (Array.isArray(origKfs.fov) && origKfs.fov.length > 0) fov = this.engine.interpolateScalar(origKfs.fov, f, fov);
      if (sb && Array.isArray(sb.localPos) && THREE) {
        const euler = new THREE.Euler(rx * Math.PI / 180, ry * Math.PI / 180, rz * Math.PI / 180, 'YXZ');
        const q = new THREE.Quaternion().setFromEuler(euler);
        const vR = new THREE.Vector3(1, 0, 0).applyQuaternion(q).normalize();
        const vU = new THREE.Vector3(0, 1, 0).applyQuaternion(q).normalize();
        const vF = new THREE.Vector3(0, 0, -1).applyQuaternion(q).normalize();
        const deltaSb = new THREE.Vector3()
          .add(vR.multiplyScalar(sb.localPos[0] || 0))
          .add(vU.multiplyScalar(sb.localPos[1] || 0))
          .add(vF.multiplyScalar(sb.localPos[2] || 0));
        const localSb = this.worldDeltaToCameraLocal(camRec, [deltaSb.x, deltaSb.y, deltaSb.z]);
        px += localSb[0];
        py += localSb[1];
        pz += localSb[2];
      }
    }

    // Apply camera's own Motion Script / 3D Bezier Trajectory Curve if present and not overridden
    const motionKfs = eff.motionKeyframes;
    if (!this.cameraControlOverride && motionKfs) {
      const mOriginPos = motionKfs.originPos || (motionKfs.position?.[0]?.value) || home.pos;
      const mOriginRot = motionKfs.originRot || (motionKfs.rotation?.[0]?.value) || home.rot;
      const mOriginFov = motionKfs.originFov !== undefined ? motionKfs.originFov : ((motionKfs.fov?.[0]?.value) || fov);
      const boundCurveRec = this.sceneManager?.findTrajectoryCurveRecord?.(camRec.data.id);
      const isBoundToPathCurve = !!(boundCurveRec && (boundCurveRec.data?.targetObjectId === camRec.data.id || boundCurveRec.data?.targetCameraId === camRec.data.id));
      if (isBoundToPathCurve) {
        if (motionKfs.position && motionKfs.position.length > 0) {
          const mPosWorld = this.engine.interpolateVector3(motionKfs.position, f, mOriginPos);
          if (camRec.mesh && camRec.mesh.parent && camRec.mesh.parent !== this.sceneManager.scene && THREE) {
            camRec.mesh.parent.updateMatrixWorld(true);
            const localPt = camRec.mesh.parent.worldToLocal(new THREE.Vector3(mPosWorld[0], mPosWorld[1], mPosWorld[2]));
            px = localPt.x;
            py = localPt.y;
            pz = localPt.z;
          } else {
            px = mPosWorld[0];
            py = mPosWorld[1];
            pz = mPosWorld[2];
          }
        }
        if (motionKfs.rotation && motionKfs.rotation.length > 0) {
          const mRot = this.engine.interpolateVector3(motionKfs.rotation, f, mOriginRot);
          rx = mRot[0] + offY;
          ry = mRot[1] - offX;
          rz = mRot[2] + dutch;
        }
        if (motionKfs.fov && motionKfs.fov.length > 0) {
          fov = this.engine.interpolateScalar(motionKfs.fov, f, mOriginFov);
        }
      } else {
        if (motionKfs.position && motionKfs.position.length > 0) {
          const mPosWorld = this.engine.interpolateVector3(motionKfs.position, f, mOriginPos);
          const worldDelta = [
            mPosWorld[0] - mOriginPos[0],
            mPosWorld[1] - mOriginPos[1],
            mPosWorld[2] - mOriginPos[2]
          ];
          const localDelta = this.worldDeltaToCameraLocal(camRec, worldDelta);
          px += localDelta[0];
          py += localDelta[1];
          pz += localDelta[2];
        }
        if (motionKfs.rotation && motionKfs.rotation.length > 0) {
          const mRot = this.engine.interpolateVector3(motionKfs.rotation, f, mOriginRot);
          rx += (mRot[0] - mOriginRot[0]);
          ry += (mRot[1] - mOriginRot[1]);
          rz += (mRot[2] - mOriginRot[2]);
        }
        if (motionKfs.fov && motionKfs.fov.length > 0) {
          const mFov = this.engine.interpolateScalar(motionKfs.fov, f, mOriginFov);
          fov += (mFov - mOriginFov);
        }
      }
    }

    // Apply ONLY this single shot's Camera Control packets (validated by cache signature so stale poses never carry over!)
    const serializeCCSig = (p, c) => {
      if (!c) return p;
      const tPos = Array.isArray(c.target?.pos) ? c.target.pos.join(',') : (Array.isArray(c.target_pos) ? c.target_pos.join(',') : '');
      const tId = c.target?.id || c.target_id || '';
      const chSig = c.channels ? JSON.stringify(c.channels) : '';
      const smSig = c.solver_motion ? `${c.solver_motion.strength ?? 1}:${c.solver_motion.speed ?? 1}:${(c.solver_motion.dx || []).slice(0, 5).join(',')}:${(c.solver_motion.dz || []).slice(0, 5).join(',')}` : '';
      return `${p}:${c.motion_script || ''}:${c.strength ?? 1}:${c.speed ?? 1}:${c.motion_override ? 1 : 0}:${c.value_override ? 1 : 0}:${tId}:${tPos}:${chSig}:${smSig}`;
    };
    const hasPorts = Array.isArray(shot.appliedPorts) && shot.appliedPorts.length > 0;
    const portsSig = (shot.isFromStageIn || (!hasPorts && Array.isArray(shot.embeddedControlPackets) && shot.embeddedControlPackets.length > 0))
      ? (Array.isArray(shot.embeddedControlPackets) ? shot.embeddedControlPackets.map((c, idx) => serializeCCSig(c?._portName || idx, c)).join('|') : '')
      : (hasPorts ? shot.appliedPorts.map(p => {
          const c = this.connectedCameraControlsMap?.[p] || (shot.embeddedControlPackets || []).find(ep => ep && ep._portName === p);
          return serializeCCSig(p, c);
        }).join('|') : '');
    const camTargetInfoForSig = this.resolveControlPacketTargetInfo(camRec, null, eff.targetAnchor || 'chest');
    const camTargetSig = `${camTargetInfoForSig.id}:${camTargetInfoForSig.pos.map(v => Number(v || 0).toFixed(3)).join(',')}`;
    const segScaleSig = `${shot._segSrcStart ?? ''}:${shot._segSrcEnd ?? ''}:${shot._fullSrcStart ?? ''}:${shot._fullSrcEnd ?? ''}:${shot.scaleConfig?.enabled ? `${shot.scaleConfig.srcStart}:${shot.scaleConfig.origDuration}` : ''}`;
    const pktCacheKey = `${camRec.data.id}|${home.pos.join(',')}|${home.rot.join(',')}|${home.fov}|${sStart}|${sEnd}|${totalFrames}|${segScaleSig}|${camTargetSig}|${portsSig}`;
    const shotPackets = (Array.isArray(shot._evaluatedPackets) && shot._evaluatedPacketsCacheKey === pktCacheKey)
      ? shot._evaluatedPackets
      : this._buildEvaluatedPacketsForSingleShot(shot, camRec, totalFrames, pktCacheKey, home);

    let activeCcWithTarget = null;
    let ccAlreadyLookedAtTarget = false;
    let ccDeltaRx = 0, ccDeltaRy = 0, ccDeltaRz = 0;
    let ccOvRx = undefined, ccOvRy = undefined, ccOvRz = undefined;
    const TARGET_LOOK_SCRIPTS = new Set(['orbit', 'pedestal', 'follow', 'hitchcock', 'wide_to_closeup', 'medium_to_closeup', 'ots_left_to_right', 'low_to_eye_orbit', 'pov_head']);

    for (const cc of shotPackets) {
      if (!cc) continue;
      const ccStart = Math.max(0, parseInt(cc.start !== undefined ? cc.start : sStart, 10) || 0);
      const ccEnd = Math.max(ccStart + 1, parseInt(cc.end !== undefined ? cc.end : sEnd, 10) || totalFrames);
      if (f < ccStart || f > ccEnd) continue;

      if (cc.target?.id || cc.target_id || (cc.target?.name && cc.target.name !== 'target') || (cc.target_name && cc.target_name !== 'target')) {
        activeCcWithTarget = cc;
      }

      if (cc.motion_script && cc.motion_script !== 'reset') {
        const isTargetLookScript = TARGET_LOOK_SCRIPTS.has(cc.motion_script);
        if (isTargetLookScript) ccAlreadyLookedAtTarget = true;
        // Direction 4: Continuous mathematical evaluation F(f) at floating-point scaled frame f
        const contMotion = this.evaluateCameraControlMotionAtFrame(camRec, cc, f, Math.max(totalFrames, ccEnd + 1), home);
        if (contMotion) {
          const mP = contMotion.pos;
          const mR = contMotion.rot;
          const mF = contMotion.fov;
          if (cc.motion_override) {
            px = mP[0]; py = mP[1]; pz = mP[2];
            rx = mR[0]; ry = mR[1]; rz = mR[2];
            fov = mF;
            if (!isTargetLookScript) {
              ccDeltaRx += (mR[0] - contMotion.originRot[0]);
              ccDeltaRy += (mR[1] - contMotion.originRot[1]);
              ccDeltaRz += (mR[2] - contMotion.originRot[2]);
            }
          } else {
            px += (mP[0] - contMotion.originPos[0]);
            py += (mP[1] - contMotion.originPos[1]);
            pz += (mP[2] - contMotion.originPos[2]);
            const dRx = (mR[0] - contMotion.originRot[0]);
            const dRy = (mR[1] - contMotion.originRot[1]);
            const dRz = (mR[2] - contMotion.originRot[2]);
            rx += dRx;
            ry += dRy;
            rz += dRz;
            fov += (mF - contMotion.originFov);
            if (!isTargetLookScript) {
              ccDeltaRx += dRx;
              ccDeltaRy += dRy;
              ccDeltaRz += dRz;
            }
          }
          if (home.pos[1] >= 0.05 && py < 0.05) {
            py = 0.05;
          }
        }
      }

      if (cc.solver_motion && typeof cc.solver_motion === 'object' && Array.isArray(cc.solver_motion.dx) && cc.solver_motion.dx.length > 0) {
        const sm = cc.solver_motion;
        const uSm = Math.max(0, Math.min(1, (f - ccStart) / Math.max(1, ccEnd - ccStart)));
        const sampleSm = (arr) => {
          if (!Array.isArray(arr) || arr.length === 0) return 0;
          const pos = uSm * (arr.length - 1);
          const i0 = Math.floor(pos);
          const i1 = Math.min(arr.length - 1, i0 + 1);
          const fr = pos - i0;
          return (Number(arr[i0]) || 0) * (1 - fr) + (Number(arr[i1]) || 0) * fr;
        };
        const sDx = sampleSm(sm.dx);
        const sDy = sampleSm(sm.dy);
        const sDz = sampleSm(sm.dz);
        const sDrx = sampleSm(sm.drx);
        const sDry = sampleSm(sm.dry);
        const sDrz = sampleSm(sm.drz);
        if (THREE) {
          const rotEuler = new THREE.Euler(home.rot[0] * Math.PI / 180, home.rot[1] * Math.PI / 180, home.rot[2] * Math.PI / 180, 'YXZ');
          const qBase = new THREE.Quaternion().setFromEuler(rotEuler);
          const vRight = new THREE.Vector3(1, 0, 0).applyQuaternion(qBase).normalize();
          const vUp = new THREE.Vector3(0, 1, 0).applyQuaternion(qBase).normalize();
          const vForward = new THREE.Vector3(0, 0, -1).applyQuaternion(qBase).normalize();
          const wDelta = new THREE.Vector3()
            .add(vRight.multiplyScalar(sDx))
            .add(vUp.multiplyScalar(sDy))
            .add(vForward.multiplyScalar(-sDz));
          px += wDelta.x;
          py += wDelta.y;
          pz += wDelta.z;
        } else {
          px += sDx;
          py += sDy;
          pz += sDz;
        }
        rx += sDrx;
        ry += sDry;
        rz += sDrz;
        ccDeltaRx += sDrx;
        ccDeltaRy += sDry;
        ccDeltaRz += sDrz;
      }

      const chData = cc.channels || {};
      const vOv = !!cc.value_override;
      const getChVal = (chObj) => {
        if (!chObj) return undefined;
        if (Array.isArray(chObj.values) && chObj.values.length > 0) {
          const len = chObj.values.length;
          const clamped = Math.max(0, Math.min(len - 1, f));
          const i0 = Math.floor(clamped);
          const i1 = Math.min(len - 1, i0 + 1);
          const frac = clamped - i0;
          const v0 = Number(chObj.values[i0]) || 0;
          const v1 = Number(chObj.values[i1]) || v0;
          return v0 + (v1 - v0) * frac;
        }
        if (typeof chObj.sliderValue === 'number') return chObj.sliderValue;
        return undefined;
      };

      const vPx = getChVal(chData.cam_pos_x);
      const vPy = getChVal(chData.cam_pos_y);
      const vPz = getChVal(chData.cam_pos_z);
      const vRx = getChVal(chData.cam_rot_x);
      const vRy = getChVal(chData.cam_rot_y);
      const vRz = getChVal(chData.cam_rot_z);
      const vFov = getChVal(chData.cam_fov);

      if (vOv) {
        const isImpCamPkt = !!(shot?.isImportedCameraShot || String(cc._portName || '').startsWith('imp_cam_'));
        if (isImpCamPkt) {
          const uPoseOff = cc._userPoseOffset;
          const uDx = uPoseOff?.pos?.[0] || 0;
          const uDy = uPoseOff?.pos?.[1] || 0;
          const uDz = uPoseOff?.pos?.[2] || 0;
          const uDrx = uPoseOff?.rot?.[0] || 0;
          const uDry = uPoseOff?.rot?.[1] || 0;
          const uDrz = uPoseOff?.rot?.[2] || 0;
          if (vPx !== undefined) px = vPx + uDx;
          if (vPy !== undefined) py = vPy + uDy;
          if (vPz !== undefined) pz = vPz + uDz;
          if (vRx !== undefined) { rx = vRx + uDrx; ccOvRx = rx; }
          if (vRy !== undefined) { ry = vRy + uDry; ccOvRy = ry; }
          if (vRz !== undefined) { rz = vRz + uDrz; ccOvRz = rz; }
          if (vFov !== undefined) fov = Math.max(10, Math.min(120, vFov));
        } else {
          const initP = camRec.initialPose?.pos || [0, 1.25, 3.8];
          const initR = camRec.initialPose?.rot || [-5.2, 0, 0];
          const uOffPx = home.pos[0] - (initP[0] ?? 0);
          const uOffPy = home.pos[1] - (initP[1] ?? 1.25);
          const uOffPz = home.pos[2] - (initP[2] ?? 3.8);
          const uOffRx = home.rot[0] - (initR[0] ?? -5.2);
          const uOffRy = home.rot[1] - (initR[1] ?? 0);
          const uOffRz = home.rot[2] - (initR[2] ?? 0);
          if (vPx !== undefined) px = vPx + uOffPx;
          if (vPy !== undefined) py = vPy + uOffPy;
          if (vPz !== undefined) pz = vPz + uOffPz;
          if (vRx !== undefined) { rx = vRx + uOffRx; ccOvRx = rx; }
          if (vRy !== undefined) { ry = vRy + uOffRy; ccOvRy = ry; }
          if (vRz !== undefined) { rz = vRz + uOffRz; ccOvRz = rz; }
          if (vFov !== undefined) fov = Math.max(10, Math.min(120, vFov));
        }
      } else {
        if (vPx !== undefined) px += vPx;
        if (vPy !== undefined) py += vPy;
        if (vPz !== undefined) pz += vPz;
        if (vRx !== undefined) { rx += vRx; ccDeltaRx += vRx; }
        if (vRy !== undefined) { ry += vRy; ccDeltaRy += vRy; }
        if (vRz !== undefined) { rz += vRz; ccDeltaRz += vRz; }
        if (vFov !== undefined) fov = Math.max(10, Math.min(120, fov + vFov));
      }
    }

    // Apply Live Aim Solver (LookAt Target Anchor) if configured on camera
    const aimMode = eff.aimMode || 'free';
    if (aimMode === 'look_at' && !ccAlreadyLookedAtTarget) {
      const targetInfo = this.resolveControlPacketTargetInfo(camRec, activeCcWithTarget, eff.targetAnchor || 'chest');
      const anchorPos = targetInfo.pos;
      const vx = anchorPos[0] - px;
      const vy = anchorPos[1] - py;
      const vz = anchorPos[2] - pz;
      const dXZ = Math.sqrt(vx * vx + vz * vz);
      rx = (Math.atan2(vy, Math.max(0.0001, dXZ)) * 180 / Math.PI) + offY;
      ry = (Math.atan2(-vx, -vz) * 180 / Math.PI) - offX;
      rz = dutch;
      rx = (ccOvRx !== undefined) ? ccOvRx : (rx + ccDeltaRx);
      ry = (ccOvRy !== undefined) ? ccOvRy : (ry + ccDeltaRy);
      rz = (ccOvRz !== undefined) ? ccOvRz : (rz + ccDeltaRz);
    }

    const baseState = {
      pos: [
        Number.isFinite(px) ? px : home.pos[0],
        Number.isFinite(py) ? py : home.pos[1],
        Number.isFinite(pz) ? pz : home.pos[2]
      ],
      rot: [
        Number.isFinite(rx) ? rx : home.rot[0],
        Number.isFinite(ry) ? ry : home.rot[1],
        Number.isFinite(rz) ? rz : home.rot[2]
      ],
      fov: (Number.isFinite(fov) && fov >= 10 && fov <= 120) ? fov : (home.fov || 50)
    };

    // Mix Crossfade Transition: supports one or more Mix links on this shot (coexisting with Chain).
    // Across the overlapping frame interval of the paired Mix shots, the earlier shot's camera data fades out (1 -> 0)
    // and the later shot's camera data fades in (0 -> 1).
    if (!_skipMixBlend) {
      const mLinks = this._getShotMixLinks(shot);
      if (mLinks.length > 0) {
        const curF = Number(rawFrame || 0);
        for (const ml of mLinks) {
          const partnerShot = (this.cameraShots || []).find(s =>
            s && s.id === ml.partnerId && s.enabled !== false
          );
          if (!partnerShot) continue;
          const idxSelf = (this.cameraShots || []).indexOf(shot);
          const idxPart = (this.cameraShots || []).indexOf(partnerShot);
          const stSelf = shot.start !== undefined ? shot.start : 0;
          const edSelf = shot.end !== undefined ? shot.end : totalFrames;
          const stPart = partnerShot.start !== undefined ? partnerShot.start : 0;
          const edPart = partnerShot.end !== undefined ? partnerShot.end : totalFrames;
          const isSelfEarlier = (stSelf < stPart) || (stSelf === stPart && (edSelf < edPart || (edSelf === edPart && idxSelf < idxPart)));
          const shotOut = isSelfEarlier ? shot : partnerShot;
          const shotIn = isSelfEarlier ? partnerShot : shot;
          const outStart = shotOut.start ?? 0;
          const outEnd = shotOut.end ?? totalFrames;
          const inStart = shotIn.start ?? 0;
          const inEnd = shotIn.end ?? totalFrames;
          const ovStart = Math.max(outStart, inStart);
          const ovEnd = Math.min(outEnd, inEnd);

          if (ovEnd > ovStart) {
            if (curF >= ovStart && curF <= ovEnd) {
              const t = Math.max(0, Math.min(1, (curF - ovStart) / Math.max(1, ovEnd - ovStart)));
              const wIn = t * t * (3 - 2 * t);
              const wOut = 1 - wIn;
              const stateOut = isSelfEarlier ? baseState : this.evaluateCameraStateForShot(shotOut, curF, true);
              const stateIn = isSelfEarlier ? this.evaluateCameraStateForShot(shotIn, curF, true) : baseState;
              if (stateOut && stateIn) {
                const blendPos = [
                  stateOut.pos[0] * wOut + stateIn.pos[0] * wIn,
                  stateOut.pos[1] * wOut + stateIn.pos[1] * wIn,
                  stateOut.pos[2] * wOut + stateIn.pos[2] * wIn
                ];
                let blendRot;
                if (THREE) {
                  const eOut = new THREE.Euler(stateOut.rot[0] * Math.PI / 180, stateOut.rot[1] * Math.PI / 180, stateOut.rot[2] * Math.PI / 180, 'YXZ');
                  const eIn = new THREE.Euler(stateIn.rot[0] * Math.PI / 180, stateIn.rot[1] * Math.PI / 180, stateIn.rot[2] * Math.PI / 180, 'YXZ');
                  const qOut = new THREE.Quaternion().setFromEuler(eOut);
                  const qIn = new THREE.Quaternion().setFromEuler(eIn);
                  if (qOut.dot(qIn) < 0) {
                    qIn.set(-qIn.x, -qIn.y, -qIn.z, -qIn.w);
                  }
                  const qBlend = qOut.clone().slerp(qIn, wIn);
                  const eBlend = new THREE.Euler().setFromQuaternion(qBlend, 'YXZ');
                  blendRot = [eBlend.x * 180 / Math.PI, eBlend.y * 180 / Math.PI, eBlend.z * 180 / Math.PI];
                } else {
                  const lerpAngle = (a, b, w) => {
                    const d = ((((b - a) % 360) + 540) % 360) - 180;
                    return a + d * w;
                  };
                  blendRot = [
                    lerpAngle(stateOut.rot[0], stateIn.rot[0], wIn),
                    lerpAngle(stateOut.rot[1], stateIn.rot[1], wIn),
                    lerpAngle(stateOut.rot[2], stateIn.rot[2], wIn)
                  ];
                }
                if (stateOut.pos[1] >= 0.05 && stateIn.pos[1] >= 0.05 && blendPos[1] < 0.05) {
                  blendPos[1] = 0.05;
                }
                const blendFov = (stateOut.fov || 50) * wOut + (stateIn.fov || 50) * wIn;
                return {
                  pos: blendPos,
                  rot: blendRot,
                  fov: blendFov
                };
              }
            } else if (!_strictSingleShotWindow) {
              if (curF < ovStart && curF >= outStart && !isSelfEarlier) {
                return this.evaluateCameraStateForShot(shotOut, curF, true) || baseState;
              }
              if (curF > ovEnd && curF <= inEnd && isSelfEarlier) {
                return this.evaluateCameraStateForShot(shotIn, curF, true) || baseState;
              }
            }
          }
        }
      }
    }

    return baseState;
  }

  // 0.8.5: which camera a single camera view shows at `frame` — the Shot Edit edit. Enabled tracks whose segment covers
  // the frame ([start, end); the last frame of the timeline also counts its end) are candidates; when cameras overlap,
  // the camera of a selected track wins, else the upper track in the panel (scene camera order). -> {cameraId, shotId}|null
  resolveEditCutAtFrame(frame) {
    const shots = this.cameraShots;
    if (!Array.isArray(shots) || shots.length === 0 || !this.sceneManager) return null;
    const f = Number(frame) || 0;
    const objs = this.sceneManager.sceneObjects;
    const covering = (inclusiveEnd) => shots.filter(s => {
      if (!s || s.enabled === false || !s.cameraId || !objs.has(s.cameraId)) return false;
      const st = Number(s.start ?? 0), ed = Number(s.end ?? st + 1);
      return f >= st && (inclusiveEnd ? f <= ed : f < ed);
    });
    let cands = covering(false);
    if (cands.length === 0) cands = covering(true);
    if (cands.length === 0) return null;
    const camIds = [...new Set(cands.map(s => s.cameraId))];
    let pick = null;
    if (camIds.length > 1) {
      const sel = new Set(Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length
        ? this.selectedCameraShotIds : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []));
      if (sel.size) {
        const selCams = new Set(shots.filter(s => s && sel.has(s.id)).map(s => s.cameraId));
        pick = cands.find(s => sel.has(s.id)) || cands.find(s => selCams.has(s.cameraId)) || null;
      }
    }
    if (!pick) {
      const order = new Map((this.sceneManager.getCameras?.() || []).map((c, k) => [c?.data?.id, k]));
      const rank = (s) => [order.has(s.cameraId) ? order.get(s.cameraId) : 1e9, s.isImportedCameraShot ? 1 : 0, shots.indexOf(s)];
      pick = cands.slice().sort((a, b) => {
        const ra = rank(a), rb = rank(b);
        return (ra[0] - rb[0]) || (ra[1] - rb[1]) || (ra[2] - rb[2]);
      })[0];
    }
    return { cameraId: pick.cameraId, shotId: pick.id };
  }

  _evaluateSceneObjectsAtFrameForPane(targetFrame) {
    if (!this.sceneManager) return;
    const f = Number(targetFrame || 0);
    if (typeof this._lastEvaluatedPaneSceneFrame === 'number' && Math.abs(this._lastEvaluatedPaneSceneFrame - f) < 1e-3) return;
    this._lastEvaluatedPaneSceneFrame = f;

    this.updateModelAnimations?.(f, true);
    const activeDraggingId = this.gizmoManager?.isTransforming ? this.sceneManager.selectedObjectId : null;
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data || id === activeDraggingId) continue;
      if (rec.data.type === 'camera' || rec.data.type === 'camera_ref' || rec.data.type === 'grid' || rec.data.type === 'camera_trajectory_curve' || rec.data.type === 'trajectory_control_point') continue;
      if (rec.isFbxImported) continue;
      const kfs = rec.data.keyframes;
      const hasKeys = kfs && Object.values(kfs).some(arr => Array.isArray(arr) && arr.length > 0);
      if (hasKeys && this.engine) {
        const state = this.engine.evaluateObject(rec.data, f);
        this.sceneManager.updateObjectTransform(id, state);
      }
    }
  }

  applyPaneShotCameraState(pane) {
    if (!pane || pane.view !== 'director' || !pane.cameraId) return;
    const camRec = this.sceneManager?.sceneObjects.get(pane.cameraId);
    if (!camRec || !camRec.mesh) return;
    this.ensureDefaultCameraState(camRec);

    const activeDraggingId = this.gizmoManager?.isTransforming ? this.sceneManager.selectedObjectId : null;
    const camCtrl = this.sceneManager.cameraController;
    const isNavigatingThisPaneCam = !!(
      camCtrl?.isNavigating?.() &&
      ((camCtrl.activeViewMode || this.sceneManager.activeCameraMode) === 'director') &&
      (camCtrl.activeNavCameraId === pane.cameraId ||
       pane.index === (this.sceneManager.activePaneIndex || 0) ||
       this.sceneManager.viewportLayout === 'single')
    );
    if (this.engine?.isPlaying || !this.gizmoManager?.isTransforming) {
      camRec._editingCurveInOwnView = false;
    }
    if (
      pane.cameraId === activeDraggingId ||
      (camRec._editingCurveInOwnView && this.gizmoManager?.isTransforming) ||
      isNavigatingThisPaneCam
    ) {
      return;
    }
    if (!this.engine?.isPlaying && camRec._hasUnrecordedMouseAdjustment && camRec._unrecordedPose) {
      return;
    }

    const curFrame = this.engine?.currentFrame || 0;
    const totalF = this.engine?.totalFrames || 120;

    // Evaluate all enabled Shot Edit tracks for this camera simultaneously (supporting Scale, Blade segments, Chain, Mix, and multi-track Camera Control stacking)
    const shotsForCam = (this.cameraShots || []).filter(s => {
      if (!s || s.enabled === false) return false;
      const r = this.syncShotCameraMetadata(s);
      return r?.data?.id === pane.cameraId || s.cameraId === pane.cameraId;
    });
    if (shotsForCam.length === 0) {
      this._evaluateSceneObjectsAtFrameForPane(curFrame);
      try {
        const stBase = this.evaluateCameraStateForCameraAtFrame(pane.cameraId, curFrame);
        if (stBase && Array.isArray(stBase.pos) && Array.isArray(stBase.rot)) {
          const rotOrder = camRec.data?.rotationOrder || camRec.mesh.rotation.order || 'YXZ';
          camRec.mesh.position.set(stBase.pos[0], stBase.pos[1], stBase.pos[2]);
          camRec.mesh.rotation.order = rotOrder;
          camRec.mesh.rotation.set(
            stBase.rot[0] * Math.PI / 180,
            stBase.rot[1] * Math.PI / 180,
            stBase.rot[2] * Math.PI / 180,
            rotOrder
          );
          if (stBase.fov && Number.isFinite(stBase.fov) && camRec.mesh.isPerspectiveCamera) {
            camRec.mesh.fov = stBase.fov;
            camRec.mesh.updateProjectionMatrix();
          }
          camRec.mesh.updateMatrixWorld(true);
        }
      } catch (err) {}
      return;
    }

    // Determine scene frame (if primary active segment uses Scale time-remapping)
    let sceneEvalFrame = curFrame;
    const activeAtCur = shotsForCam.filter(s => {
      const st = s.start !== undefined ? s.start : 0;
      const ed = s.end !== undefined ? s.end : totalF;
      return curFrame >= st && curFrame <= ed;
    });
    const primarySeg = activeAtCur[0] || shotsForCam[0];
    if (primarySeg && ((primarySeg.scaleConfig && primarySeg.scaleConfig.enabled) || primarySeg._segSrcStart !== undefined)) {
      sceneEvalFrame = this._mapShotScaledFrame(primarySeg, curFrame);
    }
    this._evaluateSceneObjectsAtFrameForPane(sceneEvalFrame);

    try {
      const st = this.evaluateCameraStateForCameraAtFrame(pane.cameraId, curFrame);
      if (!st || !Array.isArray(st.pos) || !Array.isArray(st.rot)) return;
      if (!Number.isFinite(st.pos[0]) || !Number.isFinite(st.pos[1]) || !Number.isFinite(st.pos[2])) return;
      if (!Number.isFinite(st.rot[0]) || !Number.isFinite(st.rot[1]) || !Number.isFinite(st.rot[2])) return;

      const rotOrder = camRec.data?.rotationOrder || camRec.mesh.rotation.order || 'YXZ';
      camRec.mesh.position.set(st.pos[0], st.pos[1], st.pos[2]);
      camRec.mesh.rotation.order = rotOrder;
      camRec.mesh.rotation.set(
        st.rot[0] * Math.PI / 180,
        st.rot[1] * Math.PI / 180,
        st.rot[2] * Math.PI / 180,
        rotOrder
      );
      if (st.fov && Number.isFinite(st.fov) && camRec.mesh.isPerspectiveCamera) {
        camRec.mesh.fov = st.fov;
        camRec.mesh.updateProjectionMatrix();
      }
      camRec.mesh.updateMatrixWorld(true);
    } catch (err) {}
  }

  evaluateCameraStateForCameraAtFrame(cameraId, rawFrame, customShotsPool = null) {
    if (!cameraId || !this.sceneManager) return null;
    const camRec = this.sceneManager.sceneObjects.get(cameraId) || this.sceneManager.resolveCameraRecordBySpec?.({ cameraId, id: cameraId, name: cameraId });
    if (!camRec || !camRec.data) return null;

    const pool = Array.isArray(customShotsPool) ? customShotsPool : (this.cameraShots || []);
    const shotsForCam = pool.filter(s => {
      if (!s || s.enabled === false) return false;
      if (s.cameraId === camRec.data.id || s.cameraId === cameraId) return true;
      const r = this.syncShotCameraMetadata(s);
      return r?.data?.id === camRec.data.id;
    });

    const totalFrames = this.engine?.totalFrames || 120;
    const curF = Number(rawFrame || 0);

    // If no enabled Shot tracks exist for this camera, evaluate its Layer 1 baseline at curF
    if (shotsForCam.length === 0) {
      const dummyShot = { id: `__base_${camRec.data.id}`, cameraId: camRec.data.id, start: 0, end: totalFrames, appliedPorts: [] };
      return this.evaluateCameraStateForShot(dummyShot, curF, true, true);
    }

    // Group enabled shots by track row (rowId || id) so Blade segments on the same row act as one track row
    const rowsMap = new Map();
    for (const s of shotsForCam) {
      const rKey = s.rowId || s.id;
      if (!rowsMap.has(rKey)) rowsMap.set(rKey, []);
      rowsMap.get(rKey).push(s);
    }
    for (const segs of rowsMap.values()) {
      segs.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
    }

    // Clamp curF to the overall active span [minStart, maxEnd] of this camera's enabled Shot Edit tracks
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const s of shotsForCam) {
      const st = s.start !== undefined ? Number(s.start) : 0;
      const ed = Math.max(st, s.end !== undefined ? Number(s.end) : totalFrames);
      if (st < minStart) minStart = st;
      if (ed > maxEnd) maxEnd = ed;
    }
    const evalF = (minStart <= maxEnd) ? Math.max(minStart, Math.min(maxEnd, curF)) : curF;

    // Resolve active segments across all enabled track rows at evalF
    const activeSegs = [];
    for (const segs of rowsMap.values()) {
      const match = segs.find((s, idx) => {
        const st = s.start !== undefined ? Number(s.start) : 0;
        const ed = Math.max(st, s.end !== undefined ? Number(s.end) : totalFrames);
        const nextSeg = segs[idx + 1];
        const nextSt = nextSeg && nextSeg.start !== undefined ? Number(nextSeg.start) : null;
        return (idx === segs.length - 1 || (nextSt !== null && nextSt > ed))
          ? (evalF >= st && evalF <= ed)
          : (evalF >= st && evalF < ed);
      });
      if (match) {
        activeSegs.push(match);
      }
    }

    if (activeSegs.length === 0) {
      // Fallback to nearest segment in time if evalF is in a gap between non-contiguous tracks
      let nearest = shotsForCam[0];
      let bestDist = Infinity;
      for (const s of shotsForCam) {
        const st = s.start !== undefined ? Number(s.start) : 0;
        const ed = Math.max(st + 1, s.end !== undefined ? Number(s.end) : totalFrames);
        const d = evalF < st ? (st - evalF) : (evalF > ed ? (evalF - ed) : 0);
        if (d < bestDist) {
          bestDist = d;
          nearest = s;
        }
      }
      return this.evaluateCameraStateForShot(nearest, evalF, false, true);
    }

    if (activeSegs.length === 1) {
      return this.evaluateCameraStateForShot(activeSegs[0], evalF, false, true);
    }

    // Multiple track rows are simultaneously active at evalF!
    // 1. Compute baseline Layer 1 camera state (without any Shot Camera Control packets) at primary segment's scaled frame
    const primarySeg = activeSegs[0];
    const baseDummy = {
      id: `__layer1_${camRec.data.id}`,
      cameraId: camRec.data.id,
      start: primarySeg.start,
      end: primarySeg.end,
      _segSrcStart: primarySeg._segSrcStart,
      _segSrcEnd: primarySeg._segSrcEnd,
      scaleConfig: primarySeg.scaleConfig,
      appliedPorts: [],
      embeddedControlPackets: []
    };
    const baseState = this.evaluateCameraStateForShot(baseDummy, evalF, true, true);
    if (!baseState) return this.evaluateCameraStateForShot(primarySeg, evalF, false, true);

    let px = baseState.pos[0];
    let py = baseState.pos[1];
    let pz = baseState.pos[2];
    let rx = baseState.rot[0];
    let ry = baseState.rot[1];
    let rz = baseState.rot[2];
    let fov = baseState.fov || 50;

    // 2. Superimpose each active track row's delta (with Mix crossfade weight if two active rows are in a Mix overlap)
    const activeIdsSet = new Set(activeSegs.map(s => s.id));
    for (let i = 0; i < activeSegs.length; i++) {
      const seg = activeSegs[i];
      let weight = 1.0;
      const mLinks = this._getShotMixLinks(seg);
      for (const ml of mLinks) {
        if (activeIdsSet.has(ml.partnerId)) {
          const partner = activeSegs.find(x => x.id === ml.partnerId);
          if (partner) {
            const stSelf = seg.start ?? 0;
            const edSelf = seg.end ?? totalFrames;
            const stPart = partner.start ?? 0;
            const edPart = partner.end ?? totalFrames;
            const idxSelf = shotsForCam.indexOf(seg);
            const idxPart = shotsForCam.indexOf(partner);
            const isSelfEarlier = (stSelf < stPart) || (stSelf === stPart && (edSelf < edPart || (edSelf === edPart && idxSelf < idxPart)));
            const ovStart = Math.max(stSelf, stPart);
            const ovEnd = Math.min(edSelf, edPart);
            if (ovEnd > ovStart && evalF >= ovStart && evalF <= ovEnd) {
              const t = Math.max(0, Math.min(1, (evalF - ovStart) / Math.max(1, ovEnd - ovStart)));
              const wIn = t * t * (3 - 2 * t);
              weight = isSelfEarlier ? (1 - wIn) : wIn;
            }
          }
        }
      }

      const segSingleState = this.evaluateCameraStateForShot(seg, evalF, true, true);
      if (!segSingleState) continue;
      const segBaseDummy = {
        id: `__layer1_${seg.id}`,
        cameraId: camRec.data.id,
        start: seg.start,
        end: seg.end,
        _segSrcStart: seg._segSrcStart,
        _segSrcEnd: seg._segSrcEnd,
        scaleConfig: seg.scaleConfig,
        appliedPorts: [],
        embeddedControlPackets: []
      };
      const segLayer1 = this.evaluateCameraStateForShot(segBaseDummy, evalF, true, true) || baseState;

      const shortDegDiff = (a, b) => (((Number(b) - Number(a) + 180) % 360 + 360) % 360) - 180;
      const isOverrideSeg = !!(
        (seg.isImportedCameraShot && seg.importMode !== 'delta') ||
        (Array.isArray(seg.embeddedControlPackets) && seg.embeddedControlPackets.some(p => p && p.value_override))
      );
      if (isOverrideSeg && weight >= 0.9999) {
        px = segSingleState.pos[0];
        py = segSingleState.pos[1];
        pz = segSingleState.pos[2];
        rx = segSingleState.rot[0];
        ry = segSingleState.rot[1];
        rz = segSingleState.rot[2];
        fov = segSingleState.fov || 50;
      } else if (isOverrideSeg) {
        px = px * (1 - weight) + segSingleState.pos[0] * weight;
        py = py * (1 - weight) + segSingleState.pos[1] * weight;
        pz = pz * (1 - weight) + segSingleState.pos[2] * weight;
        rx += shortDegDiff(rx, segSingleState.rot[0]) * weight;
        ry += shortDegDiff(ry, segSingleState.rot[1]) * weight;
        rz += shortDegDiff(rz, segSingleState.rot[2]) * weight;
        fov = fov * (1 - weight) + (segSingleState.fov || 50) * weight;
      } else {
        px += (segSingleState.pos[0] - segLayer1.pos[0]) * weight;
        py += (segSingleState.pos[1] - segLayer1.pos[1]) * weight;
        pz += (segSingleState.pos[2] - segLayer1.pos[2]) * weight;
        rx += (segSingleState.rot[0] - segLayer1.rot[0]) * weight;
        ry += (segSingleState.rot[1] - segLayer1.rot[1]) * weight;
        rz += (segSingleState.rot[2] - segLayer1.rot[2]) * weight;
        fov += ((segSingleState.fov || 50) - (segLayer1.fov || 50)) * weight;
      }
    }

    if (baseState.pos[1] >= 0.05 && py < 0.05) {
      py = 0.05;
    }
    fov = Math.max(10, Math.min(120, fov));

    return {
      pos: [px, py, pz],
      rot: [rx, ry, rz],
      fov
    };
  }

  recomputeCameraShotBindingsForCamera(cameraId) {
    if (!cameraId || !this.sceneManager?.sceneObjects.has(cameraId)) return;
    const camRec = this.sceneManager.sceneObjects.get(cameraId);
    if (!camRec || !camRec.data) return;

    const totalFrames = this.engine?.totalFrames || 120;
    const shotsForCam = (this.cameraShots || []).filter(s => {
      if (!s || s.enabled === false) return false;
      const r = this.syncShotCameraMetadata(s);
      return r?.data?.id === cameraId || s.cameraId === cameraId;
    });

    // Precompute each shot's own packets and combine ALL enabled Shot tracks for this camera!
    const allPackets = [];
    for (const shot of shotsForCam) {
      const pkts = this._buildEvaluatedPacketsForSingleShot(shot, camRec, totalFrames);
      if (Array.isArray(pkts)) {
        allPackets.push(...pkts);
      }
    }

    camRec.data.appliedCameraControls = allPackets;
    this.recomputeCameraComposite(cameraId);
  }

  syncStageCameraControls(controlsMap = {}, connectedPorts = []) {
    if (!this._prevCameraControlRanges) {
      this._prevCameraControlRanges = new Map();
    }
    const isInitialControlSync = !this._hasCompletedInitialCameraControlSync;
    this._hasCompletedInitialCameraControlSync = true;

    this.connectedCameraControlsMap = controlsMap || {};
    this.connectedCameraControlPorts = Array.isArray(connectedPorts) ? connectedPorts : Object.keys(this.connectedCameraControlsMap);

    // Check which camera_control ports actually had their [start, end] modified by the user in the RTCameraControl node UI
    const changedRangePorts = new Set();
    for (const [pName, cc] of Object.entries(this.connectedCameraControlsMap)) {
      if (!cc || cc.start === undefined || cc.end === undefined) continue;
      const prev = this._prevCameraControlRanges.get(pName);
      if (prev && (prev.start !== cc.start || prev.end !== cc.end)) {
        changedRangePorts.add(pName);
      }
      this._prevCameraControlRanges.set(pName, { start: cc.start, end: cc.end });
    }

    const affectedCameras = new Set();
    for (const shot of (this.cameraShots || [])) {
      if (!shot) continue;
      if (!shot.isFromStageIn && Array.isArray(shot.appliedPorts)) {
        shot.appliedPorts = shot.appliedPorts.filter(p => this.connectedCameraControlPorts.includes(p));
        // Never overwrite saved shot.start/shot.end on initial scene restore, or when the shot belongs to a Chain or Mix group!
        if (shot.appliedPorts.length > 0 && !shot._isDraggingTrackBar && !isInitialControlSync && !shot.linkMode && this.getRowSegmentsForShot(shot).length <= 1) {
          const primaryPort = shot.appliedPorts[shot.appliedPorts.length - 1];
          const cc = this.connectedCameraControlsMap[primaryPort];
          if (cc && cc.start !== undefined && cc.end !== undefined && changedRangePorts.has(primaryPort)) {
            shot.start = cc.start;
            shot.end = cc.end;
          }
        }
        // Keep embeddedControlPackets on local shots synced with connectedCameraControlsMap
        if (shot.appliedPorts.length > 0) {
          const effSt = shot._fullSrcStart !== undefined ? shot._fullSrcStart : shot.start;
          const effEd = shot._fullSrcEnd !== undefined ? shot._fullSrcEnd : shot.end;
          shot.embeddedControlPackets = shot.appliedPorts.map(pName => {
            const rawCC = this.connectedCameraControlsMap[pName];
            if (!rawCC) return null;
            return this._sanitizeControlPacketForExport
              ? this._sanitizeControlPacketForExport(rawCC, pName, effSt, effEd)
              : { ...JSON.parse(JSON.stringify(rawCC)), _portName: pName, start: effSt, end: effEd };
          }).filter(Boolean);
        } else if (!shot.isImportedCameraShot) {
          shot.embeddedControlPackets = [];
        }
      }
      if (shot.cameraId) affectedCameras.add(shot.cameraId);
    }

    for (const camId of affectedCameras) {
      this.recomputeCameraShotBindingsForCamera(camId);
    }
    this.renderCameraShotsTracks();
    this.sceneManager.render();
    this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
    if (!this.isRestoringScene && (!isInitialControlSync || this.connectedCameraControlPorts.length > 0)) {
      this.notifyChange({ suppressUndo: true });
    }
  }

  getShotsTimelineViewRange() {
    const defStart = this.engine?.startFrame || 0;
    const maxShotEnd = Array.isArray(this.cameraShots) && this.cameraShots.length > 0
      ? Math.max(0, ...this.cameraShots.map(s => (s && typeof s.end === 'number') ? s.end : 0))
      : 0;
    const defEnd = Math.max(defStart + 1, this.engine?.totalFrames || 120, maxShotEnd);
    if (
      typeof this.shotsViewMinFrame !== 'number' ||
      typeof this.shotsViewMaxFrame !== 'number' ||
      isNaN(this.shotsViewMinFrame) ||
      isNaN(this.shotsViewMaxFrame) ||
      this.shotsViewMaxFrame <= this.shotsViewMinFrame
    ) {
      this.shotsViewMinFrame = defStart;
      this.shotsViewMaxFrame = defEnd;
    }
    const timeStart = this.shotsViewMinFrame;
    const timeEnd = this.shotsViewMaxFrame;
    const timeSpan = Math.max(1e-3, timeEnd - timeStart);
    return { timeStart, timeEnd, timeSpan, defStart, defEnd };
  }

  initCameraShotsWorkspaceInteractions() {
    const ws = document.querySelector('.camera-shots-editor-workspace') || document.getElementById('camera-shots-body');
    if (!ws || ws._hasShotsMouseBindings) return;
    ws._hasShotsMouseBindings = true;

    ws.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    });
    ws.addEventListener('auxclick', (e) => {
      if (e.button === 1) e.preventDefault();
    });

    ws.addEventListener('pointerdown', (e) => {
      // 1. Middle Mouse Button (MMB) or Alt+LMB below the time ruler -> Pan entire track bar view
      if (e.button === 1 || (e.button === 0 && e.altKey)) {
        if (e.target.closest('#camera-shots-timeline-ruler')) return;
        e.preventDefault();
        e.stopPropagation();
        const { timeStart, timeEnd } = this.getShotsTimelineViewRange();
        const startX = e.clientX;
        const startY = e.clientY;
        const initMinF = timeStart;
        const initMaxF = timeEnd;
        const initScrollTop = ws.scrollTop || 0;
        const stageEl = document.getElementById('camera-shots-tracks-stage') || ws;
        const stageW = Math.max(60, stageEl.clientWidth || 600);
        ws.style.cursor = 'grabbing';

        const onMove = (me) => {
          const dx = me.clientX - startX;
          const dy = me.clientY - startY;
          const span = initMaxF - initMinF;
          const shiftF = (dx / stageW) * span;
          this.shotsViewMinFrame = initMinF - shiftF;
          this.shotsViewMaxFrame = initMaxF - shiftF;
          ws.scrollTop = initScrollTop - dy;
          this.renderCameraShotsTracks();
        };
        const onUp = () => {
          ws.style.cursor = '';
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        return;
      }

      // 2. Right Mouse Button (RMB) -> Zoom entire track bar view + shared time ruler horizontally
      if (e.button === 2) {
        e.preventDefault();
        e.stopPropagation();
        let lastX = e.clientX;
        ws.style.cursor = 'ew-resize';

        const onMove = (me) => {
          const deltaX = me.clientX - lastX;
          lastX = me.clientX;
          if (Math.abs(deltaX) > 0.5) {
            const { timeStart, timeEnd } = this.getShotsTimelineViewRange();
            const factorX = Math.exp(-deltaX * 0.005);
            const frameMid = (timeStart + timeEnd) * 0.5;
            const frameHalf = Math.max(1.5, Math.min(5000, ((timeEnd - timeStart) * 0.5) * factorX));
            this.shotsViewMinFrame = frameMid - frameHalf;
            this.shotsViewMaxFrame = frameMid + frameHalf;
            this.renderCameraShotsTracks();
          }
        };
        const onUp = () => {
          ws.style.cursor = '';
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        return;
      }

      // 3. Left Mouse Button (LMB) on blank space inside Camera Shots panel -> Marquee Box Selection or Deselect all Shot tracks
      if (e.button === 0 && !e.altKey) {
        if (e.target.closest('.shot-track-bar, #camera-shots-timeline-ruler, #camera-shots-scale-panel, button, input, select')) {
          return;
        }
        this.activeSelectionContext = 'camera_shots';
        const startX = e.clientX;
        const startY = e.clientY;
        let isMarquee = false;
        const initSelIds = (e.ctrlKey || e.metaKey || e.shiftKey) && Array.isArray(this.selectedCameraShotIds)
          ? [...this.selectedCameraShotIds]
          : [];
        const box = this.ensureSharedMarqueeBoxElement ? this.ensureSharedMarqueeBoxElement() : null;

        const onMove = (me) => {
          if (!isMarquee && Math.hypot(me.clientX - startX, me.clientY - startY) > 5) {
            isMarquee = true;
          }
          if (!isMarquee || !box) return;
          const minX = Math.min(startX, me.clientX);
          const maxX = Math.max(startX, me.clientX);
          const minY = Math.min(startY, me.clientY);
          const maxY = Math.max(startY, me.clientY);
          box.style.display = 'block';
          box.style.left = `${minX}px`;
          box.style.top = `${minY}px`;
          box.style.width = `${maxX - minX}px`;
          box.style.height = `${maxY - minY}px`;

          const combinedSet = new Set(initSelIds);
          const bars = ws.querySelectorAll('.shot-track-bar');
          bars.forEach(barEl => {
            const r = barEl.getBoundingClientRect();
            const hit = (r.right >= minX && r.left <= maxX && r.bottom >= minY && r.top <= maxY);
            const sid = barEl.dataset.shotId || barEl.closest('.inspector-track-lane')?.dataset?.id;
            if (hit && sid) {
              combinedSet.add(sid);
            }
          });
          const hitIds = Array.from(combinedSet);
          bars.forEach(barEl => {
            const sid = barEl.dataset.shotId || barEl.closest('.inspector-track-lane')?.dataset?.id;
            barEl.classList.toggle('selected', !!(sid && combinedSet.has(sid)));
          });
          this.selectedCameraShotIds = hitIds;
          this.selectedCameraShotId = hitIds[hitIds.length - 1] || null;
        };

        const onUp = (ue) => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          if (box) box.style.display = 'none';
          if (!isMarquee && Math.hypot(ue.clientX - startX, ue.clientY - startY) <= 5) {
            this.clearCameraShotSelection();
          } else if (isMarquee) {
            this.renderCameraShotsTracks();
            this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
          }
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      }
    });
  }

  renderSharedCameraShotsTimelineRuler(timeStart, timeEnd, curFrame) {
    const rulerEl = document.getElementById('camera-shots-timeline-ruler');
    const gridEl = document.getElementById('camera-shots-shared-grid');
    const playheadEl = document.getElementById('camera-shots-shared-playhead');
    const timeSpan = Math.max(1e-3, timeEnd - timeStart);

    if (rulerEl) {
      rulerEl.innerHTML = '';
      const stepF = timeSpan > 300 ? 50 : timeSpan > 150 ? 20 : timeSpan > 60 ? 10 : timeSpan > 20 ? 5 : 1;
      const minorStepF = stepF >= 10 ? (stepF / 5) : 1;
      const firstTick = Math.ceil(timeStart / minorStepF) * minorStepF;
      const lastTick = Math.floor(timeEnd / minorStepF) * minorStepF;

      if (gridEl) gridEl.innerHTML = '';

      for (let f = firstTick; f <= lastTick; f += minorStepF) {
        const pct = ((f - timeStart) / timeSpan) * 100;
        if (pct < -0.5 || pct > 100.5) continue;
        const isMajor = (Math.abs(f % stepF) < 1e-4) || (Math.abs(f - Math.round(timeStart)) < 1e-4) || (Math.abs(f - Math.round(timeEnd)) < 1e-4);

        const rTick = document.createElement('div');
        rTick.className = 'shots-ruler-tick ' + (isMajor ? 'major' : 'minor');
        rTick.style.left = `${pct.toFixed(3)}%`;
        rulerEl.appendChild(rTick);

        if (isMajor) {
          if (gridEl) {
            const gLine = document.createElement('div');
            gLine.className = 'shots-shared-grid-line';
            gLine.style.left = `${pct.toFixed(3)}%`;
            gridEl.appendChild(gLine);
          }
          const lbl = document.createElement('span');
          lbl.className = 'shots-ruler-label' + (pct <= 1.5 ? ' edge-start' : (pct >= 98.5 ? ' edge-end' : ''));
          lbl.style.left = `${pct.toFixed(3)}%`;
          lbl.textContent = String(Math.round(f));
          rulerEl.appendChild(lbl);
        }
      }

      if (!rulerEl._hasScrubListener) {
        rulerEl._hasScrubListener = true;
        const scrubFromEvent = (ev) => {
          const rect = rulerEl.getBoundingClientRect();
          if (!rect || rect.width <= 0) return;
          const { timeStart: vS, timeEnd: vE, defStart, defEnd } = this.getShotsTimelineViewRange();
          const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
          const targetF = Math.max(defStart, Math.min(defEnd, Math.round(vS + ratio * (vE - vS))));
          this.engine?.setFrame(targetF);
        };
        rulerEl.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          scrubFromEvent(e);
          const onMove = (me) => scrubFromEvent(me);
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        });
      }
    }

    if (playheadEl) {
      const curPct = ((curFrame - timeStart) / timeSpan) * 100;
      playheadEl.style.display = (curPct >= -1 && curPct <= 101) ? 'block' : 'none';
      playheadEl.style.left = `${Math.max(0, Math.min(100, curPct)).toFixed(3)}%`;
    }
  }

  updateCameraShotsTimelinePlayhead(frame = undefined) {
    const playheadEl = document.getElementById('camera-shots-shared-playhead');
    if (!playheadEl) return;
    const curFrame = frame !== undefined ? frame : (this.engine?.currentFrame || 0);
    const { timeStart, timeSpan } = this.getShotsTimelineViewRange();
    const curPct = ((curFrame - timeStart) / timeSpan) * 100;
    playheadEl.style.display = (curPct >= -1 && curPct <= 101) ? 'block' : 'none';
    playheadEl.style.left = `${Math.max(0, Math.min(100, curPct)).toFixed(3)}%`;
  }

  computeShotAIVelocityWarning(shot) {
    if (!shot) return { warn: false, reasons: [] };
    const reasons = [];
    const sStart = shot.start !== undefined ? Number(shot.start) : 0;
    const sEnd = Math.max(sStart + 1, shot.end !== undefined ? Number(shot.end) : 120);
    const curDur = Math.max(1, sEnd - sStart);

    if (shot.scaleConfig && shot.scaleConfig.enabled) {
      const origDur = Math.max(1, Number(shot.scaleConfig.origDuration) || curDur);
      const speedRatio = origDur / curDur;
      if (speedRatio > 1.8) {
        reasons.push(`Scale 加速倍率过高 (${speedRatio.toFixed(2)}x > 1.80x)，可能导致 AI 视频生成画面撕裂或动态模糊崩溃`);
      }
    }

    const ports = Array.isArray(shot.appliedPorts) ? shot.appliedPorts : [];
    for (const pName of ports) {
      const cc = this.connectedCameraControlsMap?.[pName] || (shot.embeddedControlPackets || []).find(ep => ep && ep._portName === pName);
      if (cc && cc.motion_script && cc.motion_script !== 'reset') {
        const str = parseFloat(cc.strength) || 1.0;
        const spd = parseFloat(cc.speed) || 1.0;
        if (str * spd > 2.2) {
          reasons.push(`${pName} (${cc.motion_script}) 强度×速度 (${(str * spd).toFixed(2)}) 超出 AI 稳定阈值 (2.2)`);
        }
      }
    }

    const mLinks = this._getShotMixLinks(shot);
    for (const ml of mLinks) {
      const pShot = (this.cameraShots || []).find(s => s && s.id === ml.partnerId);
      if (pShot) {
        const ovStart = Math.max(sStart, pShot.start ?? 0);
        const ovEnd = Math.min(sEnd, pShot.end ?? 120);
        const ovDur = ovEnd - ovStart;
        if (ovDur > 0 && ovDur < 8) {
          reasons.push(`Mix 转场重叠区间过短 (${ovDur}F < 8F)，快速甩镜转场易引发 AI 几何崩坏`);
        }
      }
    }

    return {
      warn: reasons.length > 0,
      reasons
    };
  }

  compileShotDirectorPrompt(shot) {
    if (!shot) return '';
    const camRec = this.syncShotCameraMetadata(shot);
    const fov = camRec?.data?.userFov || camRec?.data?.fov || 50;
    const focalMm = Math.round(camRec?.data?.focalLengthMm || (this.sceneManager?.fovToFocalLength ? this.sceneManager.fovToFocalLength(fov) : 35));
    const lensDesc = focalMm <= 20 ? `${focalMm}mm ultra-wide cinema lens` :
                     focalMm <= 30 ? `${focalMm}mm wide-angle cinema lens` :
                     focalMm <= 60 ? `${focalMm}mm standard cinema prime lens` :
                     `${focalMm}mm telephoto portrait cinema lens`;

    const presetBlock = camRec?.data?.shotBlockPreset;
    const blockMap = {
      closeup: 'intimate close-up framing (CU)',
      wide: 'establishing wide shot framing (WS)',
      ots_left: 'over-the-shoulder left framing (OTS-L)',
      ots_right: 'over-the-shoulder right framing (OTS-R)'
    };
    const framingStr = blockMap[presetBlock] || 'cinematic medium framing';

    const motionLabels = {
      dolly_in: 'smooth dolly-in push toward subject',
      dolly_out: 'smooth dolly-out pull back',
      orbit: 'orbital tracking arc around subject',
      pan_left: 'cinematic pan left',
      pan_right: 'cinematic pan right',
      pedestal: 'vertical pedestal crane lift',
      tilt_up: 'camera tilt up',
      tilt_down: 'camera tilt down',
      follow: 'dynamic tracking follow shot',
      hitchcock: 'Hitchcock dolly-zoom vertigo effect',
      shake: 'handheld action camera shake',
      handheld_breath: 'subtle organic handheld breathing motion',
      impact_shake: 'high-energy impact camera shake',
      pov_head: 'first-person POV perspective',
      wide_to_closeup: 'goal-driven transition from wide shot pushing into intimate close-up on subject',
      medium_to_closeup: 'goal-driven transition from medium shot pushing into emotional close-up',
      ots_left_to_right: 'lateral arc transition from over-the-shoulder left (OTS-L) to over-the-shoulder right (OTS-R)',
      low_to_eye_orbit: 'heroic low-angle orbital tracking shot rising to eye-level framing'
    };

    const motionDescs = [];
    const ports = Array.isArray(shot.appliedPorts) ? shot.appliedPorts : [];
    for (const pName of ports) {
      const cc = this.connectedCameraControlsMap?.[pName] || (shot.embeddedControlPackets || []).find(ep => ep && ep._portName === pName);
      if (cc && cc.motion_script && cc.motion_script !== 'reset') {
        motionDescs.push(motionLabels[cc.motion_script] || cc.motion_script);
      }
    }
    if (motionDescs.length === 0 && camRec?.data?.motionPresetName && camRec.data.motionPresetName !== 'reset') {
      motionDescs.push(motionLabels[camRec.data.motionPresetName] || '3D Bezier path trajectory camera movement');
    }

    let speedDesc = '1.0x real-time speed';
    if (shot.scaleConfig && shot.scaleConfig.enabled) {
      const sStart = shot.start !== undefined ? Number(shot.start) : 0;
      const sEnd = Math.max(sStart + 1, shot.end !== undefined ? Number(shot.end) : 120);
      const curDur = Math.max(1, sEnd - sStart);
      const origDur = Math.max(1, Number(shot.scaleConfig.origDuration) || curDur);
      const rAvg = origDur / curDur;
      if (rAvg < 0.95) speedDesc = `smooth ${rAvg.toFixed(2)}x slow-motion time-remapped`;
      else if (rAvg > 1.05) speedDesc = `${rAvg.toFixed(2)}x speed-ramped`;
    }

    const parts = [lensDesc, framingStr];
    if (motionDescs.length > 0) parts.push(motionDescs.join(', '));
    else parts.push('locked-off steady camera');
    parts.push(speedDesc);

    const compiled = parts.join(', ');
    shot.compiledCameraPrompt = compiled;
    return compiled;
  }

  // A distinct colour per camera (scene order): the left edge and chip of its Shot Edit lane.
  getShotEditCameraColor(camId) {
    const PAL = ['#38bdf8', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#facc15', '#60a5fa', '#fb7185'];
    const cams = this.sceneManager?.getCameras?.() || [];
    const idx = cams.findIndex(c => c?.data?.id === camId);
    return PAL[(idx >= 0 ? idx : 0) % PAL.length];
  }

  // The lane may have been re-rendered (detached) since this bar was built: measure the lane that is on the page now.
  _liveShotLaneRect(lane) {
    let el = lane;
    if (!el || !el.isConnected) {
      const rk = lane?.dataset?.rowId;
      el = (rk && document.querySelector(`.shot-timeline-lane[data-row-id="${CSS.escape(rk)}"]`))
        || document.getElementById('camera-shots-tracks') || lane;
    }
    return el.getBoundingClientRect();
  }

  renderCameraShotsTracks() {
    this.initGlobalCurvesStyleSelectInterceptor?.();
    this.initCameraShotsWorkspaceInteractions();
    const csBody = document.getElementById('camera-shots-body');
    const container = document.getElementById('camera-shots-tracks');
    if (!container) return;
    // a drag owns the bars it moves; it re-renders once on pointerup
    if (this._shotBarDragActive) {
      this._shotTracksDirtyDuringDrag = true;
      return;
    }
    container.innerHTML = '';

    const { timeStart, timeEnd, timeSpan, defStart, defEnd } = this.getShotsTimelineViewRange();
    const curFrame = this.engine?.currentFrame || 0;

    if (csBody) {
      csBody.style.display = 'flex';
      csBody.classList.toggle('blade-mode-active', !!this.isShotBladeMode);
    }
    container.style.display = 'flex';
    // opening / showing Shot Edit gives every camera its own track (UI only — never in headless renders)
    if (!this._ensuringShotTracks && this.isShotEditPanelVisible()) {
      this._ensuringShotTracks = true;
      try {
        this.ensureShotTracksForAllCameras();
      } finally {
        this._ensuringShotTracks = false;
      }
    }
    this.renderCameraShotsScalePanel();
    this.renderSharedCameraShotsTimelineRuler(timeStart, timeEnd, curFrame);
    this.curveEditor?.renderTabs?.();

    const sceneCams = this.sceneManager?.getCameras?.() || [];
    if (!Array.isArray(this.cameraShots)) this.cameraShots = [];
    if (this.cameraShots.length === 0) return;

    const selSet = new Set(Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0
      ? this.selectedCameraShotIds
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []));

    const SCALE_GROUP_COLORS = ['#facc15', '#fde047', '#f59e0b', '#fbbf24', '#eab308', '#fef08a', '#d97706', '#fcd34d'];
    const RIPPLE_GROUP_COLORS = ['#ef4444', '#f87171', '#fb7185', '#fca5a5', '#e11d48', '#f43f5e', '#dc2626', '#fda4af'];
    const CHAIN_GROUP_COLORS = ['#38bdf8', '#60a5fa', '#0ea5e9', '#93c5fd', '#2563eb', '#7dd3fc', '#3b82f6', '#bae6fd'];
    const MIX_GROUP_COLORS = ['#c084fc', '#a855f7', '#e879f9', '#d8b4fe', '#9333ea', '#f0abfc', '#7e22ce', '#f5d0fe'];
    const scaleGroupColorMap = new Map();
    const rippleGroupColorMap = new Map();
    const chainGroupColorMap = new Map();
    const mixGroupColorMap = new Map();
    for (const s of this.cameraShots) {
      if (!s) continue;
      this._syncShotLegacyLinkFields(s);
      const sRowKey = s.rowId || s.id;
      if (s.scaleConfig && s.scaleConfig.enabled && !scaleGroupColorMap.has(sRowKey)) {
        scaleGroupColorMap.set(sRowKey, SCALE_GROUP_COLORS[scaleGroupColorMap.size % SCALE_GROUP_COLORS.length]);
      }
      if (s.rippleGroupId && !rippleGroupColorMap.has(s.rippleGroupId)) {
        rippleGroupColorMap.set(s.rippleGroupId, RIPPLE_GROUP_COLORS[rippleGroupColorMap.size % RIPPLE_GROUP_COLORS.length]);
      }
      if (s.chainGroupId && !chainGroupColorMap.has(s.chainGroupId)) {
        chainGroupColorMap.set(s.chainGroupId, CHAIN_GROUP_COLORS[chainGroupColorMap.size % CHAIN_GROUP_COLORS.length]);
      }
      for (const ml of this._getShotMixLinks(s)) {
        if (ml.groupId && !mixGroupColorMap.has(ml.groupId)) {
          mixGroupColorMap.set(ml.groupId, MIX_GROUP_COLORS[mixGroupColorMap.size % MIX_GROUP_COLORS.length]);
        }
      }
    }

    // 0.8.5: one lane per camera (named after the camera) in scene order = the "All Cameras" edit order; under it a
    // thin, half-transparent lane per Imp Cam track; shots whose camera is gone come last.
    const camOrder = new Map(sceneCams.map((c, k) => [c?.data?.id, k]));
    const camRecByShotId = new Map();
    const shotIdx = new Map();
    const rowsByKey = new Map();
    this.cameraShots.forEach((s, k) => {
      if (!s) return;
      shotIdx.set(s.id, k);
      camRecByShotId.set(s.id, this.syncShotCameraMetadata(s));
      const rk = s.rowId || s.id;
      if (!rowsByKey.has(rk)) rowsByKey.set(rk, []);
      rowsByKey.get(rk).push(s);
    });
    const rows = [];
    for (const [rk, segs] of rowsByKey) {
      segs.sort((a, b) => {
        const [sa, ea] = this._shotTimes(a);
        const [sb, eb] = this._shotTimes(b);
        return (sa - sb) || (ea - eb) || (shotIdx.get(a.id) - shotIdx.get(b.id));
      });
      const head = segs[0];
      const camId = camRecByShotId.get(head.id)?.data?.id || null;
      rows.push({
        rk, segs, camId,
        imported: !!head.isImportedCameraShot,
        order: [camId && camOrder.has(camId) ? camOrder.get(camId) : 1e9, head.isImportedCameraShot ? 1 : 0, Math.min(...segs.map(x => shotIdx.get(x.id)))]
      });
    }
    rows.sort((a, b) => (a.order[0] - b.order[0]) || (a.order[1] - b.order[1]) || (a.order[2] - b.order[2]));
    const showCcButtons = (Array.isArray(this.connectedCameraControlPorts) && this.connectedCameraControlPorts.length > 0);

    for (const row of rows) {
      const rowKey = row.rk;
      const rowSegs = row.segs;
      const lane = document.createElement('div');
      lane.className = 'inspector-track-lane shot-timeline-lane' + (row.imported ? ' shot-imp-lane' : '');
      lane.dataset.id = rowSegs[0].id;
      lane.dataset.rowId = rowKey;
      lane.dataset.cameraId = row.camId || '';
      if (row.camId) lane.style.setProperty('--cam-color', this.getShotEditCameraColor(row.camId));
      if (row.camId && this.sceneManager?.activeCameraId === row.camId) lane.classList.add('cam-active');
      rowSegs.forEach((shot, segIdxInRow) => {
      const i = shotIdx.get(shot.id);
      const isUpstreamLocked = !!shot.isFromStageIn;
      const isSelected = selSet.has(shot.id) || (shot.id === this.selectedCameraShotId);
      const shotStart = shot.start !== undefined ? shot.start : defStart;
      const shotEnd = shot.end !== undefined ? shot.end : defEnd;
      const leftPct = ((shotStart - timeStart) / timeSpan) * 100;
      const widthPct = Math.max(0.5, ((shotEnd - shotStart) / timeSpan) * 100);
      const isFirstSegInRow = segIdxInRow === 0;

      const bar = document.createElement('div');
      bar.dataset.shotId = shot.id;
      bar.className = 'inspector-track-bar shot-track-bar'
        + (isUpstreamLocked ? ' upstream-locked' : '')
        + (isSelected ? ' selected' : '')
        + (this.isShotBladeMode && !isUpstreamLocked ? ' blade-cuttable' : '');
      bar.style.left = `${leftPct.toFixed(3)}%`;
      bar.style.width = `${widthPct.toFixed(3)}%`;
      bar.style.background = isUpstreamLocked
        ? 'linear-gradient(90deg, rgba(100, 116, 139, 0.75), rgba(71, 85, 105, 0.75))'
        : (shot.color || this.getCameraShotColor(i));

      const camRec = camRecByShotId.get(shot.id) || null;
      const camLabel = shot.qualifiedCameraName || camRec?.data?.name || shot.cameraName || shot.cameraId || '未选相机';
      const appliedStr = Array.isArray(shot.appliedPorts) && shot.appliedPorts.length > 0
        ? ` | 已应用: ${shot.appliedPorts.join(', ')}`
        : '';
      bar.title = isUpstreamLocked
        ? `${shot.name} [${shotStart}F - ${shotEnd}F] → 相机: ${camLabel}（来自上游 3D Stage，可选中或按 Ctrl 多选后点击 prev 切换视图；如需修改请在上游调整）`
        : `${shot.name} [${shotStart}F - ${shotEnd}F] → 相机: ${camLabel}${appliedStr}（点击选中，Ctrl 多选；拖动移动，拖两端改起止帧）`;

      const leftWrap = document.createElement('div');
      leftWrap.className = 'track-bar-left';
      if (isFirstSegInRow) leftWrap.appendChild(this._buildShotLaneHead(row, shot, isUpstreamLocked));
      if (!row.imported && shot.name) {
        // each segment shows its own shot name (double-click renames that segment only)
        const segName = document.createElement('span');
        segName.className = 'track-bar-name track-seg-name';
        segName.textContent = shot.name;
        segName.title = isUpstreamLocked ? `${shot.name}（来自上游 3D Stage）` : `镜头「${shot.name}」（双击改名，只改这个片段；按住可拖动）`;
        segName.dataset.renameKey = `shot:${shot.id}`;
        segName._rtRename = () => {
          const live = document.querySelector(`.track-seg-name[data-rename-key="shot:${CSS.escape(shot.id)}"]`) || segName;
          this.enableInlineTrackRename(live, shot.name, (newName) => {
            shot.name = newName;
            this.renderCameraShotsTracks();
            this.notifyChange();
          });
        };
        leftWrap.appendChild(segName);
      }
      // 1. Scale badge [S]: Yellow box, links same-track segments. Clicking cancels scale & restores 1:1 length
      const scRatio = (shot.scaleConfig && shot.scaleConfig.enabled)
        ? Math.max(1, shot.scaleConfig.origDuration || Math.max(1, shotEnd - shotStart)) / Math.max(1, shotEnd - shotStart) : 1;
      const scEase = !!(shot.scaleConfig && (shot.scaleConfig.easeInEnabled || shot.scaleConfig.easeOutEnabled));
      // 0.8.5: a 1.00x "Scale" without eases changes nothing -> no badge; eases only -> an "E" badge, not "S"
      if (shot.scaleConfig && shot.scaleConfig.enabled && (Math.abs(scRatio - 1) > 0.005 || scEase)) {
        const sColor = scaleGroupColorMap.get(shot.rowId || shot.id) || '#facc15';
        const rAvg = scRatio;
        const easeOnly = Math.abs(scRatio - 1) <= 0.005;
        const sBadge = document.createElement('span');
        sBadge.className = 'shot-link-badge scale-badge';
        sBadge.textContent = easeOnly ? 'E' : 'S';
        sBadge.style.setProperty('color', sColor, 'important');
        sBadge.style.setProperty('border-color', sColor, 'important');
        sBadge.style.setProperty('background', `${sColor}26`, 'important');
        sBadge.title = easeOnly
          ? `缓入缓出（时长不变）${shot.scaleConfig.easeInEnabled ? ' · 缓入' : ''}${shot.scaleConfig.easeOutEnabled ? ' · 缓出' : ''}（点击取消）`
          : `Scale 时间缩放 [${rAvg.toFixed(2)}x]（黄色 [S] 标识；点击立即取消缩放并恢复 1:1 时长）`;
        sBadge.addEventListener('pointerdown', (e) => e.stopPropagation());
        sBadge.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isUpstreamLocked) return;
          this.resetShotScaleToOriginal(shot);
        });
        leftWrap.appendChild(sBadge);
      }

      // 2. Ripple badge [R]: Red box, links multi-selected shots. Clicking cancels ripple for this shot; < 2 dissolves group
      if (shot.rippleGroupId) {
        const rColor = rippleGroupColorMap.get(shot.rippleGroupId) || '#ef4444';
        const rBadge = document.createElement('span');
        rBadge.className = 'shot-link-badge ripple-badge';
        rBadge.textContent = 'R';
        rBadge.style.setProperty('color', rColor, 'important');
        rBadge.style.setProperty('border-color', rColor, 'important');
        rBadge.style.setProperty('background', `${rColor}26`, 'important');
        rBadge.title = 'Ripple 涟漪联动组（红色 [R] 标识；同组颜色一致，拖动同步平移；点击解除联动，组内少于 2 个全部解除）';
        rBadge.addEventListener('pointerdown', (e) => e.stopPropagation());
        rBadge.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isUpstreamLocked) return;
          this._clearShotRippleLink(shot);
          this.renderCameraShotsTracks();
          this.notifyChange({ immediateUndo: true });
        });
        leftWrap.appendChild(rBadge);
      }

      // 3. Chain badge [C]: Blue box, connects head-to-tail. Clicking cancels chain for this shot; < 2 dissolves group
      if (shot.chainGroupId) {
        const cColor = chainGroupColorMap.get(shot.chainGroupId) || '#38bdf8';
        const cBadge = document.createElement('span');
        cBadge.className = 'shot-link-badge chain-badge';
        cBadge.textContent = 'C';
        cBadge.style.setProperty('color', cColor, 'important');
        cBadge.style.setProperty('border-color', cColor, 'important');
        cBadge.style.setProperty('background', `${cColor}26`, 'important');
        cBadge.title = 'Chain 首尾相连组（蓝色 [C] 标识；同组颜色一致，拖动首尾联动；点击解除相连，组内少于 2 个全部解除）';
        cBadge.addEventListener('pointerdown', (e) => e.stopPropagation());
        cBadge.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isUpstreamLocked) return;
          this._clearShotChainLink(shot);
          this.renderCameraShotsTracks();
          this.sceneManager?.render?.();
          this.notifyChange({ immediateUndo: true });
        });
        leftWrap.appendChild(cBadge);
      }

      // 4. Mix badge [M]: Purple box, crossfades overlapping region. Clicking cancels mix for this shot; < 2 dissolves group
      const shotMixLinks = this._getShotMixLinks(shot);
      for (const ml of shotMixLinks) {
        const mColor = mixGroupColorMap.get(ml.groupId) || '#c084fc';
        const mBadge = document.createElement('span');
        mBadge.className = 'shot-link-badge mix-badge';
        mBadge.textContent = 'M';
        mBadge.style.setProperty('color', mColor, 'important');
        mBadge.style.setProperty('border-color', mColor, 'important');
        mBadge.style.setProperty('background', `${mColor}29`, 'important');
        const pObj = (this.cameraShots || []).find(s => s && s.id === ml.partnerId);
        mBadge.title = `Mix 转场组（紫色 [M] 标识；与 ${pObj?.name || ml.partnerId} 重叠平滑转场；点击解除转场，组内少于 2 个全部解除）`;
        mBadge.addEventListener('pointerdown', (e) => e.stopPropagation());
        mBadge.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isUpstreamLocked) return;
          this._clearShotMixLink(shot, ml.groupId);
          this.renderCameraShotsTracks();
          this.sceneManager?.render?.();
          this.notifyChange({ immediateUndo: true });
        });
        leftWrap.appendChild(mBadge);
      }
      const centerActionsWrap = document.createElement('div');
      centerActionsWrap.className = 'track-bar-center-actions';

      const rightSpacer = document.createElement('span');
      rightSpacer.className = 'track-bar-right-spacer';

      if (isUpstreamLocked) {
        const lockCamTag = document.createElement('span');
        lockCamTag.className = 'track-upstream-cam-tag';
        lockCamTag.textContent = `${camLabel}`;
        centerActionsWrap.appendChild(lockCamTag);
      } else if (showCcButtons) {
        // ComfyUI camera_control ports: "+" applies a connected port to this segment, "-" removes one (only shown when
        // the 3D Stage node has camera_control inputs, or the segment already uses one)
        const btnAddMenu = document.createElement('button');
        btnAddMenu.type = 'button';
        const addBtnLabel = this.formatShotAddCCButtonLabel(shot);
        btnAddMenu.className = 'track-cc-trigger' + (isSelected && addBtnLabel !== '+' ? ' active' : '');
        btnAddMenu.textContent = addBtnLabel;
        btnAddMenu.title = addBtnLabel === '+'
          ? '点选 3D Stage 输入端已连接的 camera_control 端口名称应用给此轨道'
          : `已应用 camera_control: ${addBtnLabel}（点击可继续添加或查看已连接端口）`;
        btnAddMenu.addEventListener('pointerdown', (e) => e.stopPropagation());
        btnAddMenu.addEventListener('click', (e) => {
          e.stopPropagation();
          this.selectCameraShotTrack(shot.id, false, false);
          const ports = Array.isArray(this.connectedCameraControlPorts) ? this.connectedCameraControlPorts : [];
          const items = ports.map(pName => ({
            value: pName,
            label: pName,
            selected: Array.isArray(shot.appliedPorts) && shot.appliedPorts.includes(pName)
          }));
          this.openCurvesStyleDropdownMenu({
            clientX: e.clientX,
            clientY: e.clientY,
            anchorEl: btnAddMenu,
            items,
            selectedValues: shot.appliedPorts || [],
            onSelect: (chosenPort) => {
              if (!chosenPort) return;
              if (!Array.isArray(shot.appliedPorts)) shot.appliedPorts = [];
              if (!shot.appliedPorts.includes(chosenPort)) {
                shot.appliedPorts.push(chosenPort);
              }
              const ccData = this.connectedCameraControlsMap?.[chosenPort];
              if (ccData && ccData.start !== undefined && ccData.end !== undefined && this.getRowSegmentsForShot(shot).length <= 1) {
                shot.start = ccData.start;
                shot.end = ccData.end;
              }
              if (shot.cameraId) {
                this.recomputeCameraShotBindingsForCamera(shot.cameraId);
              }
              this.renderCameraShotsTracks();
              this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
              this.notifyChange();
            }
          });
        });

        const btnRemMenu = document.createElement('button');
        btnRemMenu.type = 'button';
        btnRemMenu.className = 'track-cc-trigger minus-btn';
        btnRemMenu.textContent = '-';
        btnRemMenu.title = '点选已应用给本轨道条的 camera_control 端口名称以删除控制';
        btnRemMenu.addEventListener('pointerdown', (e) => e.stopPropagation());
        btnRemMenu.addEventListener('click', (e) => {
          e.stopPropagation();
          this.selectCameraShotTrack(shot.id, false, false);
          const applied = Array.isArray(shot.appliedPorts) ? shot.appliedPorts : [];
          const items = applied.map(pName => ({
            value: pName,
            label: pName,
            selected: true
          }));
          this.openCurvesStyleDropdownMenu({
            clientX: e.clientX,
            clientY: e.clientY,
            anchorEl: btnRemMenu,
            items,
            selectedValues: applied,
            onSelect: (remPort) => {
              if (!remPort) return;
              if (Array.isArray(shot.appliedPorts)) {
                shot.appliedPorts = shot.appliedPorts.filter(p => p !== remPort);
              }
              if (shot.cameraId) {
                this.recomputeCameraShotBindingsForCamera(shot.cameraId);
              }
              this.renderCameraShotsTracks();
              this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
              this.notifyChange();
            }
          });
        });

        centerActionsWrap.appendChild(btnAddMenu);
        centerActionsWrap.appendChild(btnRemMenu);
      }

      // Direction 2 Guardrail: AI Velocity / Angular Jump Warning Badge + Auto-Compiled Director Prompt
      const aiWarnInfo = this.computeShotAIVelocityWarning(shot);
      const compiledPrompt = this.compileShotDirectorPrompt(shot);
      if (compiledPrompt) {
        bar.title += `\nAI导演提示词: ${compiledPrompt}`;
      }
      if (aiWarnInfo.warn) {
        const wBadge = document.createElement('span');
        wBadge.className = 'shot-link-badge ai-warn-badge';
        wBadge.textContent = '!';
        wBadge.style.cssText = 'color:#fb923c !important;border:1px solid #f97316 !important;background:rgba(249,115,22,0.22) !important;padding:0 4px;border-radius:3px;font-size:9.5px;font-weight:800;cursor:help;';
        wBadge.title = `AI 运镜超速预警：\n• ${aiWarnInfo.reasons.join('\n• ')}`;
        leftWrap.appendChild(wBadge);
        bar.style.boxShadow = 'inset 0 0 0 1px rgba(249, 115, 22, 0.85)';
      }

      if (!isUpstreamLocked) {
        const leftEdge = document.createElement('div');
        leftEdge.className = 'shot-bar-edge-handle left';
        leftEdge.dataset.edge = 'left';
        leftEdge.title = '拖动左边缘调整镜头起始帧 (Start Frame)';
        bar.appendChild(leftEdge);

        const rightEdge = document.createElement('div');
        rightEdge.className = 'shot-bar-edge-handle right';
        rightEdge.dataset.edge = 'right';
        rightEdge.title = '拖动右边缘调整镜头结束帧 (End Frame)';
        bar.appendChild(rightEdge);
      }

      bar.appendChild(leftWrap);
      bar.appendChild(centerActionsWrap);
      bar.appendChild(rightSpacer);

      if (!isUpstreamLocked && this.isShotBladeMode) {
        const bladeGuide = document.createElement('div');
        bladeGuide.className = 'shot-blade-cut-guide';
        bladeGuide.style.cssText = 'position:absolute;top:0;bottom:0;width:2px;background:#ff0055;box-shadow:0 0 6px #ff0055;pointer-events:none;display:none;z-index:15;';
        bar.appendChild(bladeGuide);
        bar.addEventListener('pointermove', (me) => {
          if (!this.isShotBladeMode) {
            bladeGuide.style.display = 'none';
            return;
          }
          const bRect = bar.getBoundingClientRect();
          if (bRect.width > 4) {
            const relX = Math.max(2, Math.min(bRect.width - 2, me.clientX - bRect.left));
            bladeGuide.style.left = `${relX}px`;
            bladeGuide.style.display = 'block';
          }
        });
        bar.addEventListener('pointerleave', () => {
          bladeGuide.style.display = 'none';
        });
      }

      bar.addEventListener('pointerdown', (e) => this._onShotBarPointerDown(e, {
        shot, bar, lane, container, isUpstreamLocked, timeStart, timeSpan, defStart, defEnd, shotStart, shotEnd, camLabel
      }));

      lane.appendChild(bar);
      });
      container.appendChild(lane);
    }
  }

  // Left head of a Shot Edit lane (on its first segment): the enable checkbox and
  //  - a camera lane: colour chip + camera name (click: select the track and look through the camera; double-click: rename the camera)
  //  - an Imp Cam lane: "↳ source" badge (click: override / delta) and "⟳ 源已变" when the source camera changed
  //  - a lane whose camera is gone: "未关联相机"
  _buildShotLaneHead(row, shot, isUpstreamLocked) {
    const wrap = document.createElement('span');
    wrap.className = 'shot-lane-head';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'track-bar-checkbox';
    chk.checked = shot.enabled !== false;
    chk.disabled = isUpstreamLocked;
    chk.title = isUpstreamLocked ? '来自上游的镜头轨道（请在上游节点勾选/取消勾选）' : '启用 / 屏蔽这条轨道（不勾选就不出片）';
    chk.addEventListener('pointerdown', (e) => e.stopPropagation());
    chk.addEventListener('click', (e) => e.stopPropagation());
    if (!isUpstreamLocked) {
      chk.addEventListener('change', (e) => {
        const nextEn = !!e.target.checked;
        for (const seg of row.segs) seg.enabled = nextEn;
        if (shot.cameraId) this.recomputeCameraShotBindingsForCamera(shot.cameraId);
        this.renderCameraShotsTracks();
        this.sceneManager?.render?.();
        this.notifyParentPlaybackState?.(this.engine?.isPlaying, this.engine?.currentFrame, false, false);
        this.notifyChange();
      });
    }
    wrap.appendChild(chk);
    if (row.imported) {
      const isDelta = shot.importMode === 'delta';
      const b = document.createElement('span');
      b.className = 'shot-link-badge imp-cam-badge';
      b.textContent = `↳ ${isDelta ? 'Δ ' : ''}${shot.importedFromCameraName || 'Imp Cam'}`;
      b.title = `导入自相机「${shot.importedFromCameraName || '?'}」的烘焙轨道（${isDelta ? '相对运镜 Δ' : '覆盖机位'}；点击切换覆盖 / 相对；选中后按 Delete 删除这条轨道）`;
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!isUpstreamLocked) this.toggleImportedRowMode(shot);
      });
      wrap.appendChild(b);
      if (!isUpstreamLocked && this.isImportedRowSourceStale(shot)) {
        const st = document.createElement('span');
        st.className = 'shot-link-badge shot-imp-stale-badge';
        st.textContent = '⟳ 源已变';
        st.title = `源相机「${shot.importedFromCameraName}」导入后又改过了；这条轨道仍是导入时的烘焙结果。点击按源相机现在的镜头重新烘焙（保留片段、时间和 Scale）`;
        st.addEventListener('pointerdown', (e) => e.stopPropagation());
        st.addEventListener('click', (e) => {
          e.stopPropagation();
          this.rebakeImportedCameraRow(shot);
        });
        wrap.appendChild(st);
      }
      return wrap;
    }
    const name = document.createElement('span');
    name.className = 'track-bar-name track-cam-name';
    if (!row.camId) {
      name.classList.add('muted');
      name.textContent = '未关联相机';
      name.title = '这些片段指向的相机不在场景里：选中后按 Delete 删除，或用智能体 update_shot 换一台相机';
      wrap.appendChild(name);
      return wrap;
    }
    const chip = document.createElement('span');
    chip.className = 'shot-cam-chip';
    wrap.appendChild(chip);
    name.textContent = this.getShotEditCameraDisplayName(row.camId);
    name.title = '点击：选中这条轨道并通过这台相机看；双击：给相机改名；按住可拖动';
    name.dataset.renameKey = `cam:${row.camId}`;
    name._rtRename = () => {
      const live = document.querySelector(`.track-cam-name[data-rename-key="cam:${CSS.escape(row.camId)}"]`) || name;
      this.enableInlineTrackRename(live, live.textContent, (newName) => this.renameSceneEntity?.(row.camId, newName));
    };
    wrap.appendChild(name);
    return wrap;
  }

  // Imp Cam track: switch between override (absolute pose) and delta (relative move on top of the camera).
  toggleImportedRowMode(shot) {
    if (!shot || shot.isFromStageIn) return;
    const nextMode = (shot.importMode === 'delta') ? 'override' : 'delta';
    const totalFrames = Math.max(1, this.engine?.totalFrames || 120);
    const shortDeg = (a, b) => (((Number(b) - Number(a) + 180) % 360 + 360) % 360) - 180;
    const rowSegs = this.getRowSegmentsForShot(shot);
    let rawData = null;
    for (const seg of rowSegs) {
      if (seg?.embeddedControlPackets?.[0]?._rawBakedData) {
        rawData = seg.embeddedControlPackets[0]._rawBakedData;
        break;
      }
    }
    // If _rawBakedData was not stored in memory (e.g. after scene load), reconstruct from channels + _bakedBasePose or live source camera
    if (!rawData) {
      const pkt0 = shot.embeddedControlPackets?.[0];
      const chs0 = pkt0?.channels;
      const bPose = pkt0?._bakedBasePose;
      const sSt = Number(bPose?.srcStart ?? shot._fullSrcStart ?? shot.start ?? 0);
      const refIdx = Math.max(0, Math.min(totalFrames, Math.round(sSt)));
      if (chs0 && chs0.cam_pos_x && (shot.importMode !== 'delta' || bPose)) {
        const unpack = (ch, defV = 0) => {
          const out = [];
          for (let f = 0; f <= totalFrames; f++) {
            if (Array.isArray(ch?.values) && ch.values.length > 0) {
              out.push(Number(ch.values[Math.min(ch.values.length - 1, f)]) || 0);
            } else if (typeof ch?.sliderValue === 'number') {
              out.push(ch.sliderValue);
            } else {
              out.push(defV);
            }
          }
          return out;
        };
        const chPx = unpack(chs0.cam_pos_x, 0);
        const chPy = unpack(chs0.cam_pos_y, 1.25);
        const chPz = unpack(chs0.cam_pos_z, 3.8);
        const chRx = unpack(chs0.cam_rot_x, -5.2);
        const chRy = unpack(chs0.cam_rot_y, 0);
        const chRz = unpack(chs0.cam_rot_z, 0);
        const chFv = unpack(chs0.cam_fov, 50);
        const isCurrentlyDelta = (shot.importMode === 'delta');
        const bpP = Array.isArray(bPose?.basePos) ? bPose.basePos : [chPx[refIdx] || 0, chPy[refIdx] || 1.25, chPz[refIdx] || 3.8];
        const bpR = Array.isArray(bPose?.baseRot) ? bPose.baseRot : [chRx[refIdx] || -5.2, chRy[refIdx] || 0, chRz[refIdx] || 0];
        const bpF = bPose?.baseFov || chFv[refIdx] || 50;
        const absPx = [], absPy = [], absPz = [], absRx = [], absRy = [], absRz = [], absFv = [];
        let pRx = null, pRy = null, pRz = null;
        for (let f = 0; f <= totalFrames; f++) {
          absPx.push(Number((isCurrentlyDelta ? (chPx[f] + bpP[0]) : chPx[f]).toFixed(4)));
          absPy.push(Number((isCurrentlyDelta ? (chPy[f] + bpP[1]) : chPy[f]).toFixed(4)));
          absPz.push(Number((isCurrentlyDelta ? (chPz[f] + bpP[2]) : chPz[f]).toFixed(4)));
          const rX = isCurrentlyDelta ? (chRx[f] + bpR[0]) : chRx[f];
          const rY = isCurrentlyDelta ? (chRy[f] + bpR[1]) : chRy[f];
          const rZ = isCurrentlyDelta ? (chRz[f] + bpR[2]) : chRz[f];
          pRx = (pRx === null) ? rX : (isCurrentlyDelta ? rX : (pRx + shortDeg(pRx, rX)));
          pRy = (pRy === null) ? rY : (isCurrentlyDelta ? rY : (pRy + shortDeg(pRy, rY)));
          pRz = (pRz === null) ? rZ : (isCurrentlyDelta ? rZ : (pRz + shortDeg(pRz, rZ)));
          absRx.push(Number(pRx.toFixed(3)));
          absRy.push(Number(pRy.toFixed(3)));
          absRz.push(Number(pRz.toFixed(3)));
          absFv.push(Number((isCurrentlyDelta ? (chFv[f] + bpF) : chFv[f]).toFixed(3)));
        }
        rawData = {
          srcStart: sSt,
          srcEnd: Number(bPose?.srcEnd ?? shot._fullSrcEnd ?? shot.end ?? totalFrames),
          basePos: isCurrentlyDelta ? [...bpP] : [absPx[refIdx], absPy[refIdx], absPz[refIdx]],
          baseRot: isCurrentlyDelta ? [...bpR] : [absRx[refIdx], absRy[refIdx], absRz[refIdx]],
          baseFov: isCurrentlyDelta ? bpF : (absFv[refIdx] || 50),
          posX: absPx, posY: absPy, posZ: absPz,
          rotX: absRx, rotY: absRy, rotZ: absRz,
          fov: absFv
        };
      } else if (shot.importedFromCameraId) {
        const baseSt0 = this.evaluateCameraStateForCameraAtFrame(shot.importedFromCameraId, sSt) || { pos: [0, 1.25, 3.8], rot: [-5.2, 0, 0], fov: 50 };
        const absPx = [], absPy = [], absPz = [], absRx = [], absRy = [], absRz = [], absFv = [];
        let pRx = null, pRy = null, pRz = null;
        for (let f = 0; f <= totalFrames; f++) {
          const st = this.evaluateCameraStateForCameraAtFrame(shot.importedFromCameraId, f) || baseSt0;
          absPx.push(Number(st.pos[0].toFixed(4)));
          absPy.push(Number(st.pos[1].toFixed(4)));
          absPz.push(Number(st.pos[2].toFixed(4)));
          const cRx = Number(st.rot[0]) || 0;
          const cRy = Number(st.rot[1]) || 0;
          const cRz = Number(st.rot[2]) || 0;
          pRx = (pRx === null) ? cRx : (pRx + shortDeg(pRx, cRx));
          pRy = (pRy === null) ? cRy : (pRy + shortDeg(pRy, cRy));
          pRz = (pRz === null) ? cRz : (pRz + shortDeg(pRz, cRz));
          absRx.push(Number(pRx.toFixed(3)));
          absRy.push(Number(pRy.toFixed(3)));
          absRz.push(Number(pRz.toFixed(3)));
          absFv.push(Number((st.fov || 50).toFixed(3)));
        }
        rawData = {
          srcStart: sSt,
          srcEnd: Number(shot._fullSrcEnd ?? shot.end ?? totalFrames),
          basePos: [absPx[refIdx] ?? baseSt0.pos[0], absPy[refIdx] ?? baseSt0.pos[1], absPz[refIdx] ?? baseSt0.pos[2]],
          baseRot: [absRx[refIdx] ?? baseSt0.rot[0], absRy[refIdx] ?? baseSt0.rot[1], absRz[refIdx] ?? baseSt0.rot[2]],
          baseFov: absFv[refIdx] ?? (baseSt0.fov || 50),
          posX: absPx, posY: absPy, posZ: absPz,
          rotX: absRx, rotY: absRy, rotZ: absRz,
          fov: absFv
        };
      }
    }

    if (rawData) {
      const pxA = [], pyA = [], pzA = [], rxA = [], ryA = [], rzA = [], fvA = [];
      const bP = rawData.basePos || [0, 1.25, 3.8];
      const bR = rawData.baseRot || [-5.2, 0, 0];
      const bF = rawData.baseFov || 50;
      const len = Math.max(totalFrames + 1, rawData.posX?.length || 0);
      for (let f = 0; f < len; f++) {
        const idx = Math.min((rawData.posX?.length || 1) - 1, f);
        const ax = rawData.posX[idx] ?? bP[0];
        const ay = rawData.posY[idx] ?? bP[1];
        const az = rawData.posZ[idx] ?? bP[2];
        const arx = rawData.rotX[idx] ?? bR[0];
        const ary = rawData.rotY[idx] ?? bR[1];
        const arz = rawData.rotZ[idx] ?? bR[2];
        const afv = rawData.fov[idx] ?? bF;
        if (nextMode === 'delta') {
          pxA.push(Number((ax - bP[0]).toFixed(4)));
          pyA.push(Number((ay - bP[1]).toFixed(4)));
          pzA.push(Number((az - bP[2]).toFixed(4)));
          rxA.push(Number((arx - bR[0]).toFixed(3)));
          ryA.push(Number((ary - bR[1]).toFixed(3)));
          rzA.push(Number((arz - bR[2]).toFixed(3)));
          fvA.push(Number((afv - bF).toFixed(3)));
        } else {
          pxA.push(Number(ax.toFixed(4)));
          pyA.push(Number(ay.toFixed(4)));
          pzA.push(Number(az.toFixed(4)));
          rxA.push(Number(arx.toFixed(3)));
          ryA.push(Number(ary.toFixed(3)));
          rzA.push(Number(arz.toFixed(3)));
          fvA.push(Number(afv.toFixed(3)));
        }
      }
      for (const seg of rowSegs) {
        seg.importMode = nextMode;
        if (Array.isArray(seg.embeddedControlPackets) && seg.embeddedControlPackets[0]) {
          seg.embeddedControlPackets[0].value_override = (nextMode !== 'delta');
          seg.embeddedControlPackets[0]._rawBakedData = JSON.parse(JSON.stringify(rawData));
          seg.embeddedControlPackets[0].channels = {
            cam_pos_x: { type: 'array', values: pxA },
            cam_pos_y: { type: 'array', values: pyA },
            cam_pos_z: { type: 'array', values: pzA },
            cam_rot_x: { type: 'array', values: rxA },
            cam_rot_y: { type: 'array', values: ryA },
            cam_rot_z: { type: 'array', values: rzA },
            cam_fov:   { type: 'array', values: fvA }
          };
        }
        delete seg._evaluatedPackets;
        delete seg._evaluatedPacketsCacheKey;
      }
    }
    if (shot.cameraId) {
      const destCamRec = this.sceneManager?.sceneObjects?.get(shot.cameraId);
      if (destCamRec) {
        destCamRec._hasUnrecordedMouseAdjustment = false;
        destCamRec._unrecordedPose = null;
        if (nextMode === 'delta' && destCamRec._cleanPreImpBasePose) {
          destCamRec.baseStagingPose = JSON.parse(JSON.stringify(destCamRec._cleanPreImpBasePose));
        }
      }
      this.recomputeCameraShotBindingsForCamera(shot.cameraId);
    }
    this.evaluateLiveCameraDirecting?.();
    this.renderCameraShotsTracks();
    this.sceneManager?.render?.();
    this.notifyChange({ immediateUndo: true });
  }

  // pointerdown on a Shot Edit bar: select / Ctrl-select, Blade cut, or drag (move / trim the left or right edge).
  _onShotBarPointerDown(e, ctx) {
    const { shot, bar, lane, container, isUpstreamLocked, timeStart, timeSpan, defStart, defEnd, shotStart, shotEnd, camLabel } = ctx;
    if (e.button !== 0 || e.altKey) return;
    if (e.target.closest('button, select, input, .shot-link-badge')) return;
    e.preventDefault();
    e.stopPropagation();
    this.activeSelectionContext = 'camera_shots';
    // names are drag handles too; a quick second press on one renames (the first press may have re-rendered the lane)
    const nameEl = e.target.closest('.track-bar-name');
    if (nameEl && typeof nameEl._rtRename === 'function' && !isUpstreamLocked && !this.isShotBladeMode) {
      const now = performance.now();
      const prev = this._lastShotNamePress;
      if (prev && prev.key === nameEl.dataset.renameKey && now - prev.t < 350) {
        this._lastShotNamePress = null;
        nameEl._rtRename();
        return;
      }
      this._lastShotNamePress = { key: nameEl.dataset.renameKey, t: now };
    }

    // If Blade (刻刀) mode is active, split this Shot track bar at the clicked frame into multiple segments on the same row!
    if (this.isShotBladeMode && !isUpstreamLocked) {
      const laneRect = this._liveShotLaneRect(lane);
      const laneW = Math.max(60, laneRect.width);
      const ratio = Math.max(0, Math.min(1, (e.clientX - laneRect.left) / laneW));
      const cutFrame = Math.round(timeStart + ratio * timeSpan);
      if (cutFrame > shotStart && cutFrame <= shotEnd) {
        this.splitCameraShotAtFrame(shot.id, cutFrame);
      }
      return;
    }

    const edgeEl = e.target.closest('.shot-bar-edge-handle');
    const dragMode = edgeEl ? edgeEl.dataset.edge : 'move';
    const isMultiSelectMod = !!(e.ctrlKey || e.metaKey || e.shiftKey);
    const wasAlreadySelected = Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.includes(shot.id);
    const hadMultiSelection = Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 1;

    let deferSingleSelectOnUp = false;
    let deferCtrlToggleOffOnUp = false;
    // from here until pointerup the bars on the page stay the ones being dragged (renderCameraShotsTracks waits)
    if (!isUpstreamLocked) {
      this._shotBarDragActive = true;
      this._shotTracksDirtyDuringDrag = false;
    }

    if (isMultiSelectMod) {
      if (!wasAlreadySelected) {
        this.selectCameraShotTrack(shot.id, true);
      } else {
        this.selectedCameraShotId = shot.id;
        deferCtrlToggleOffOnUp = true;
      }
    } else if (wasAlreadySelected && hadMultiSelection && dragMode === 'move') {
      // Preserve multi-selection on pointerdown so dragging moves all selected track bars together!
      this.selectedCameraShotId = shot.id;
      deferSingleSelectOnUp = true;
    } else {
      this.selectCameraShotTrack(shot.id, false);
    }

    this.renderCameraShotsScalePanel();
    if (isUpstreamLocked) return;
    bar.classList.add('dragging');

    const startClientX = e.clientX;
    const laneRect = this._liveShotLaneRect(lane);
    const laneW = Math.max(60, laneRect.width);
    const initStart = shot.start !== undefined ? shot.start : defStart;
    const initEnd = shot.end !== undefined ? shot.end : defEnd;
    const dur = Math.max(1, initEnd - initStart);
    const initScaleSrcStart = (shot.scaleConfig && shot.scaleConfig.enabled)
      ? (shot.scaleConfig.srcStart !== undefined ? shot.scaleConfig.srcStart : (shot.scaleConfig.origStart ?? initStart))
      : initStart;
    const initScaleOrigDur = (shot.scaleConfig && shot.scaleConfig.enabled)
      ? Math.max(1, shot.scaleConfig.origDuration || (shot.scaleConfig.srcEnd - shot.scaleConfig.srcStart) || dur)
      : dur;

    const initSegSrcStart = shot._segSrcStart;
    const initSegSrcEnd = shot._segSrcEnd;
    const allEditable = (this.cameraShots || []).filter(s => s && !s.isFromStageIn);
    const initMap = new Map();
    for (const s of allEditable) {
      const st = s.start !== undefined ? s.start : defStart;
      const ed = s.end !== undefined ? s.end : defEnd;
      initMap.set(s.id, {
        shot: s,
        idx: this.cameraShots.indexOf(s),
        initStart: st,
        initEnd: ed,
        dur: Math.max(1, ed - st),
        initScaleSrcStart: (s.scaleConfig && s.scaleConfig.enabled) ? (s.scaleConfig.srcStart ?? (s.scaleConfig.origStart ?? st)) : st,
        initScaleOrigDur: (s.scaleConfig && s.scaleConfig.enabled) ? Math.max(1, s.scaleConfig.origDuration || (s.scaleConfig.srcEnd - s.scaleConfig.srcStart) || (ed - st)) : Math.max(1, ed - st),
        initSegSrcStart: s._segSrcStart,
        initSegSrcEnd: s._segSrcEnd,
        barEl: container.querySelector(`.shot-track-bar[data-shot-id="${s.id}"]`)
      });
    }

    const byInitOrder = (a, b) => {
      const ia = initMap.get(a.id);
      const ib = initMap.get(b.id);
      return (ia.initStart - ib.initStart) || (ia.initEnd - ib.initEnd) || (ia.idx - ib.idx);
    };
    const groupBy = (keyFn) => {
      const g = new Map();
      for (const x of allEditable) {
        const k = keyFn(x);
        if (!k) continue;
        if (!g.has(k)) g.set(k, []);
        g.get(k).push(x);
      }
      for (const list of g.values()) list.sort(byInitOrder);
      return g;
    };
    const rowPeersByKey = groupBy(x => x.rowId || x.id);
    const ripplePeersById = groupBy(x => x.rippleGroupId);
    const chainPeersById = groupBy(x => x.chainGroupId);
    const editableById = new Map(allEditable.map(x => [x.id, x]));
    const sameRowPeers = allEditable
      .filter(s => (s.rowId || s.id) === (shot.rowId || shot.id))
      .sort((a, b) => {
        const ia = initMap.get(a.id);
        const ib = initMap.get(b.id);
        if (ia.initStart !== ib.initStart) return ia.initStart - ib.initStart;
        if (ia.initEnd !== ib.initEnd) return ia.initEnd - ib.initEnd;
        return ia.idx - ib.idx;
      });

    const activeDragSelectionIds = (dragMode === 'move' && Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.includes(shot.id))
      ? this.selectedCameraShotIds.filter(id => initMap.has(id))
      : [shot.id];

    shot._isDraggingTrackBar = true;
    let hasDragged = false;

    // 0.8.4: every pointer move tries the wanted frame delta and, if two segments of one track would overlap, steps
    // back toward 0 until they only touch. Candidates are applied to the shot data only; DOM + camera recompute run
    // once per animation frame for the shots that actually moved (and the cameras they belong to).
    const rawInit = new Map();
    for (const s of allEditable) {
      rawInit.set(s.id, {
        start: s.start, end: s.end,
        hasSc: !!s.scaleConfig,
        scSrcStart: s.scaleConfig ? s.scaleConfig.srcStart : undefined,
        scSrcEnd: s.scaleConfig ? s.scaleConfig.srcEnd : undefined,
        segS: s._segSrcStart, segE: s._segSrcEnd
      });
    }
    const restoreAllToInit = () => {
      for (const s of allEditable) {
        const r = rawInit.get(s.id);
        if (!r) continue;
        s.start = r.start;
        s.end = r.end;
        if (r.hasSc && s.scaleConfig) {
          s.scaleConfig.srcStart = r.scSrcStart;
          s.scaleConfig.srcEnd = r.scSrcEnd;
        }
        if (r.segS === undefined) delete s._segSrcStart; else s._segSrcStart = r.segS;
        if (r.segE === undefined) delete s._segSrcEnd; else s._segSrcEnd = r.segE;
      }
    };
    const applyCandidate = (deltaFrames) => {
      restoreAllToInit();
      const moved = new Set([shot.id]);
        let nextStart = initStart;
        let nextEnd = initEnd;
        // Free movement without clamping to time date [defStart, defEnd]
        if (dragMode === 'left') {
          nextStart = Math.min(initEnd - 1, initStart + deltaFrames);
          nextEnd = initEnd;
        } else if (dragMode === 'right') {
          nextStart = initStart;
          nextEnd = Math.max(initStart + 1, initEnd + deltaFrames);
        } else {
          nextStart = initStart + deltaFrames;
          nextEnd = nextStart + dur;
        }

        {
          const headDelta = nextStart - initStart;
          const tailDelta = nextEnd - initEnd;
          shot.start = nextStart;
          shot.end = nextEnd;

          if (dragMode === 'move') {
            const shiftDelta = nextStart - initStart;
            if (shot.scaleConfig && shot.scaleConfig.enabled && sameRowPeers.length <= 1 && initSegSrcStart === undefined) {
              shot.scaleConfig.srcStart = initScaleSrcStart + shiftDelta;
              shot.scaleConfig.srcEnd = shot.scaleConfig.srcStart + initScaleOrigDur;
            }
          } else if (!shot.scaleConfig?.enabled && initSegSrcStart !== undefined && initSegSrcEnd !== undefined) {
            // Unscaled segment on a split row trimmed at left/right edge: keep 1:1 source frame mapping
            shot._segSrcStart = initSegSrcStart + headDelta;
            shot._segSrcEnd = Math.max(shot._segSrcStart + 1, initSegSrcEnd + tailDelta);
          }
          const visited = new Map();

          if (dragMode === 'move') {
            // WHOLE TRACK BAR DRAG (move):
            // 1. Move all currently selected editable track bars together
            // 2. Cascade across all active relationships (Same-row segments, Ripple, Chain, Mix)
            const queue = [];
            for (const selId of activeDragSelectionIds) {
              const sInfo = initMap.get(selId);
              if (!sInfo) continue;
              const d = { headDelta, tailDelta, isMoveShift: true };
              visited.set(selId, d);
              queue.push({ s: sInfo.shot, ...d });
            }

            while (queue.length > 0) {
              const { s: curShot, headDelta: curHeadD, tailDelta: curTailD } = queue.shift();
              const curInfo = initMap.get(curShot.id);
              if (!curInfo) continue;

              // (A) Same-track segments (sharing rowId):
              // Only the FIRST segment on the track row drives the other segments when dragged;
              // other segments can be dragged individually without moving any other segment!
              const curRowKey = curShot.rowId || curShot.id;
              const rowPeers = rowPeersByKey.get(curRowKey) || [];
              if (rowPeers.length > 1 && rowPeers[0].id === curShot.id) {
                for (const peer of rowPeers) {
                  if (!visited.has(peer.id)) {
                    const d = { headDelta: curHeadD, tailDelta: curTailD, isMoveShift: true };
                    visited.set(peer.id, d);
                    queue.push({ s: peer, ...d });
                  }
                }
              }

              // (B) Ripple group (sharing rippleGroupId)
              if (curShot.rippleGroupId) {
                const ripplePeers = ripplePeersById.get(curShot.rippleGroupId) || [];
                for (const peer of ripplePeers) {
                  if (!visited.has(peer.id)) {
                    const d = { headDelta: curHeadD, tailDelta: curTailD, isMoveShift: true };
                    visited.set(peer.id, d);
                    queue.push({ s: peer, ...d });
                  }
                }
              }

              // (C) Chain group (sharing chainGroupId)
              if (curShot.chainGroupId) {
                const chainPeers = chainPeersById.get(curShot.chainGroupId) || [];
                for (const peer of chainPeers) {
                  if (!visited.has(peer.id)) {
                    const d = { headDelta: curHeadD, tailDelta: curTailD, isMoveShift: true };
                    visited.set(peer.id, d);
                    queue.push({ s: peer, ...d });
                  }
                }
              }

              // (D) Mix group (connected via mixLinks)
              const curMixLinks = this._getShotMixLinks(curShot);
              for (const ml of curMixLinks) {
                const pShot = editableById.get(ml.partnerId);
                if (pShot && !visited.has(pShot.id)) {
                  const d = { headDelta: curHeadD, tailDelta: curTailD, isMoveShift: true };
                  visited.set(pShot.id, d);
                  queue.push({ s: pShot, ...d });
                }
              }
            }
          } else {
            // START / END FRAME TRIMMING (left / right):
            // Dragging start/end frames of a Scale-applied segment ONLY scales that segment itself and NEVER affects other segments!
            visited.set(shot.id, { headDelta, tailDelta, isMoveShift: false });
            const isShotScaled = !!(shot.scaleConfig && shot.scaleConfig.enabled);
            if (!isShotScaled && sameRowPeers.length > 1) {
              const selfRowIdx = sameRowPeers.findIndex(p => p.id === shot.id);
              if (selfRowIdx === 0 && dragMode === 'right' && tailDelta !== 0) {
                // Default after Blade split (when not a Scale segment): ONLY the 1st segment drives non-Scale segments on the row
                for (let k = 1; k < sameRowPeers.length; k++) {
                  const peer = sameRowPeers[k];
                  if (peer.scaleConfig && peer.scaleConfig.enabled) continue;
                  visited.set(peer.id, {
                    headDelta: tailDelta,
                    tailDelta: tailDelta,
                    isMoveShift: false
                  });
                }
              }
            }

            const isScaleTrim = isShotScaled;

            let isAdjustingMixOverlapEdge = false;
            const selfMixLinks = this._getShotMixLinks(shot);
            for (const ml of selfMixLinks) {
              const pInfo = initMap.get(ml.partnerId);
              if (!pInfo) continue;
              const ovStart = Math.max(initStart, pInfo.initStart);
              const ovEnd = Math.min(initEnd, pInfo.initEnd);
              if (ovEnd > ovStart) {
                if (dragMode === 'right' && initEnd <= pInfo.initEnd) {
                  isAdjustingMixOverlapEdge = true;
                } else if (dragMode === 'left' && initStart >= pInfo.initStart) {
                  isAdjustingMixOverlapEdge = true;
                }
              }
            }

            if (!isScaleTrim && !isAdjustingMixOverlapEdge && shot.chainGroupId) {
              const chainPeers = chainPeersById.get(shot.chainGroupId) || [];
              const curChainIdx = chainPeers.findIndex(m => m.id === shot.id);
              if (curChainIdx !== -1) {
                const shiftPeerAndSameRow = (peerShot, shiftD) => {
                  const peerRowKey = peerShot.rowId || peerShot.id;
                  const peerRowSegs = rowPeersByKey.get(peerRowKey) || [];
                  for (const rs of peerRowSegs) {
                    if (!visited.has(rs.id)) {
                      visited.set(rs.id, { headDelta: shiftD, tailDelta: shiftD, isMoveShift: false });
                    }
                  }
                };
                if (dragMode === 'left' && headDelta !== 0) {
                  for (let k = 0; k < curChainIdx; k++) {
                    shiftPeerAndSameRow(chainPeers[k], headDelta);
                  }
                } else if (dragMode === 'right' && tailDelta !== 0) {
                  for (let k = curChainIdx + 1; k < chainPeers.length; k++) {
                    shiftPeerAndSameRow(chainPeers[k], tailDelta);
                  }
                }
              }
            }
          }

          for (const [sid, d] of visited.entries()) {
            if (sid === shot.id) continue;
            const rt = initMap.get(sid);
            if (!rt) continue;
            const rStart = rt.initStart + d.headDelta;
            const rEnd = Math.max(rStart + 1, rt.initEnd + d.tailDelta);
            rt.shot.start = rStart;
            rt.shot.end = rEnd;
            if (d.isMoveShift) {
              const sShift = rStart - rt.initStart;
              if (rt.shot.scaleConfig && rt.shot.scaleConfig.enabled && rt.initSegSrcStart === undefined) {
                rt.shot.scaleConfig.srcStart = rt.initScaleSrcStart + sShift;
                rt.shot.scaleConfig.srcEnd = rt.shot.scaleConfig.srcStart + rt.initScaleOrigDur;
              }
            }
            moved.add(sid);
          }
        }
      return moved;
    };
    const candidateKeepsTracksClean = (moved) => {
      const rows = new Set();
      for (const id of moved) {
        const s = initMap.get(id)?.shot;
        if (s) rows.add(s.rowId || s.id);
      }
      return !this.findShotOverlapInRows([...rows]);
    };

    let lastAppliedDelta = 0;
    let everMoved = new Set();
    let clampNoticeShown = false;
    let pendingMoveEvt = null;
    let moveRafId = 0;
    // the bars follow the pointer every frame; the cameras (viewport) are recomputed at most every ~50 ms and once more
    // on pointerup — a camera recompute grows with the timeline length and must not hold the bar back
    const dirtyCams = new Set();
    let lastRecomputeAt = 0;
    let recomputeTimer = 0;
    const flushCamRecompute = () => {
      if (recomputeTimer) {
        clearTimeout(recomputeTimer);
        recomputeTimer = 0;
      }
      if (dirtyCams.size === 0) return;
      for (const cid of dirtyCams) this.recomputeCameraShotBindingsForCamera(cid);
      dirtyCams.clear();
      lastRecomputeAt = performance.now();
      this.sceneManager?.render?.();
    };
    const scheduleCamRecompute = () => {
      const wait = 50 - (performance.now() - lastRecomputeAt);
      if (wait <= 0) flushCamRecompute();
      else if (!recomputeTimer) recomputeTimer = setTimeout(flushCamRecompute, wait);
    };
    const processMove = () => {
      moveRafId = 0;
      const moveEvt = pendingMoveEvt;
      pendingMoveEvt = null;
      if (!moveEvt) return;
      const dx = moveEvt.clientX - startClientX;
      if (Math.abs(dx) >= 2) hasDragged = true;
      const wanted = Math.round((dx / laneW) * timeSpan);
      // walk from the last clean position toward the wanted delta and stop before the first frame that would make two
      // segments of one track overlap (a fast move can never jump a segment over its neighbour; cost = frames moved)
      let usedDelta = lastAppliedDelta;
      if (wanted !== lastAppliedDelta) {
        const step = wanted > lastAppliedDelta ? 1 : -1;
        for (let d = lastAppliedDelta + step; ; d += step) {
          if (!candidateKeepsTracksClean(applyCandidate(d))) break;
          usedDelta = d;
          if (d === wanted) break;
        }
      }
      const moved = applyCandidate(usedDelta);
      if (usedDelta !== wanted && !clampNoticeShown) {
        clampNoticeShown = true;
        this.showShotStatusBanner('<span style="color:#f59e0b;font-weight:bold;">已贴住同一轨道上的相邻片段：同一条轨道上的片段不能重叠（要整体后移，先用 Ripple 把它们联动）</span>', 2600);
      }
      if (usedDelta === lastAppliedDelta) return;
      lastAppliedDelta = usedDelta;
      for (const id of moved) everMoved.add(id);

      this.renderCameraShotsScalePanel();
      for (const id of everMoved) {
        const rt = initMap.get(id);
        if (!rt) continue;
        this._syncShotAppliedPortsRange(rt.shot, false);
        if (rt.shot.cameraId) dirtyCams.add(rt.shot.cameraId);
        const el = (rt.shot === shot) ? bar : rt.barEl;
        if (el) {
          const [rs, re] = this._shotTimes(rt.shot);
          el.style.left = `${(((rs - timeStart) / timeSpan) * 100).toFixed(3)}%`;
          el.style.width = `${Math.max(0.5, ((re - rs) / timeSpan) * 100).toFixed(3)}%`;
        }
      }
      bar.title = `${shot.name} [${shot.start}F - ${shot.end}F] → 相机: ${camLabel}`;
      scheduleCamRecompute();
    };
    const onMove = (moveEvt) => {
      pendingMoveEvt = moveEvt;
      if (!moveRafId) moveRafId = requestAnimationFrame(processMove);
    };

    const onUp = () => {
      if (moveRafId) {
        cancelAnimationFrame(moveRafId);
        processMove();
      }
      flushCamRecompute();
      shot._isDraggingTrackBar = false;
      // the ComfyUI camera-control nodes learn the final ranges once, on release
      for (const id of everMoved) {
        const rt = initMap.get(id);
        if (rt) this._syncShotAppliedPortsRange(rt.shot);
      }
      bar.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      this._shotBarDragActive = false;
      const dirty = this._shotTracksDirtyDuringDrag;
      this._shotTracksDirtyDuringDrag = false;
      if (hasDragged) {
        this.renderCameraShotsTracks();
        this.notifyChange();
        return;
      }
      if (deferCtrlToggleOffOnUp) {
        this.selectCameraShotTrack(shot.id, true);
      } else if (deferSingleSelectOnUp) {
        this.selectCameraShotTrack(shot.id, false);
      }
      this.renderCameraShotsScalePanel();
      if (dirty) this.renderCameraShotsTracks();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  applyRippleOnSelectedShots() {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length < 2) return;
    const selIds = (Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0)
      ? this.selectedCameraShotIds
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []);
    const selected = (this.cameraShots || []).filter(s => s && !s.isFromStageIn && selIds.includes(s.id));
    if (selected.length < 2) {
      this.showShotStatusBanner('<span style="color:#ef4444;font-weight:bold;">Ripple 涟漪联动：请按住 Ctrl 或框选 2 个或更多需要建立联动关系的 Shot 轨道！</span>', 2600);
      return;
    }
    const rippleGroupId = `ripple_${Date.now()}`;
    for (const s of selected) {
      this._clearShotRippleLink(s);
      s.rippleGroupId = rippleGroupId;
      this._syncShotLegacyLinkFields(s);
    }
    if (selected[0]?.cameraId) {
      this.activateExclusiveShotRowForCamera(selected[0]);
    }
    const names = Array.from(new Set(selected.map(s => s.name))).join(' + ');
    this.showShotStatusBanner(`<span style="color:#ef4444;font-weight:bold;">Ripple 涟漪联动组已建立：${names}（显示红色 [R] 标识；点击标识可取消联动）</span>`, 2600);
    this.renderCameraShotsTracks();
    this.notifyChange({ immediateUndo: true });
  }

  snapSelectedShotToPrevShotEnd() {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length < 2) return;
    const selIds = Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0
      ? this.selectedCameraShotIds
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []);

    const selectedEntries = [];
    for (let idx = 0; idx < this.cameraShots.length; idx++) {
      const s = this.cameraShots[idx];
      if (s && !s.isFromStageIn && selIds.includes(s.id)) {
        selectedEntries.push({ shot: s, idx });
      }
    }
    if (selectedEntries.length < 2) {
      this.showShotStatusBanner('<span style="color:#38bdf8;font-weight:bold;">Chain 首尾相连：请按住 Ctrl 选中 2 个或更多需要相连的 Shot 轨道！</span>');
      return;
    }

    const defStart = this.engine?.startFrame || 0;
    const totalF = Math.max(defStart + 1, this.engine?.totalFrames || 120);

    // Sort selected shots by their timeline order (start frame ascending, then end frame ascending, then track order)
    selectedEntries.sort((a, b) => {
      const sa = a.shot.start !== undefined ? a.shot.start : defStart;
      const sb = b.shot.start !== undefined ? b.shot.start : defStart;
      if (sa !== sb) return sa - sb;
      const ea = a.shot.end !== undefined ? a.shot.end : totalF;
      const eb = b.shot.end !== undefined ? b.shot.end : totalF;
      if (ea !== eb) return ea - eb;
      return a.idx - b.idx;
    });

    // 0.8.4: snapshot so a Chain that would make two segments of one track overlap can be undone before anything else runs
    const chainSnap = (this.cameraShots || []).filter(s => s && !s.isFromStageIn).map(s => ({
      s, start: s.start, end: s.end, chainGroupId: s.chainGroupId, linkMode: s.linkMode
    }));
    const chainGroupId = `chain_${Date.now()}`;
    for (const entry of selectedEntries) {
      // Preserve any existing Mix links on the shot while assigning the new Chain group!
      this._clearShotChainLink(entry.shot);
      entry.shot.chainGroupId = chainGroupId;
      this._syncShotLegacyLinkFields(entry.shot);
    }

    // Do NOT alter any camera data (pos/rot/fov/cameraId/cameraOverrides); ONLY connect start & end frames head-to-tail in timeline order!
    const firstShot = selectedEntries[0].shot;
    const firstStart = firstShot.start !== undefined ? firstShot.start : defStart;
    const firstEnd = Math.max(firstStart + 1, firstShot.end !== undefined ? firstShot.end : totalF);
    firstShot.start = firstStart;
    firstShot.end = firstEnd;
    this._syncShotAppliedPortsRange(firstShot);
    let runningEnd = firstEnd;

    const affectedCamIds = new Set();
    if (firstShot.cameraId) affectedCamIds.add(firstShot.cameraId);

    for (let k = 1; k < selectedEntries.length; k++) {
      const curShot = selectedEntries[k].shot;
      const cSt = curShot.start !== undefined ? curShot.start : defStart;
      const cEd = curShot.end !== undefined ? curShot.end : totalF;
      const curDur = Math.max(1, cEd - cSt);
      curShot.start = runningEnd;
      curShot.end = curShot.start + curDur;
      runningEnd = curShot.end;
      this._syncShotAppliedPortsRange(curShot);
      if (curShot.cameraId) affectedCamIds.add(curShot.cameraId);
    }

    {
      const touchedRows = new Set(selectedEntries.map(e => e.shot.rowId || e.shot.id));
      const ov = this.findShotOverlapInRows([...touchedRows]);
      if (ov) {
        for (const r of chainSnap) {
          r.s.start = r.start;
          r.s.end = r.end;
          r.s.chainGroupId = r.chainGroupId;
          r.s.linkMode = r.linkMode;
          this._syncShotLegacyLinkFields(r.s);
          this._syncShotAppliedPortsRange(r.s);
        }
        this.showShotStatusBanner(`<span style="color:#38bdf8;font-weight:bold;">Chain 没有执行：${this.describeShotOverlap(ov)}。同一条轨道上的片段不能重叠</span>`, 3600);
        this.renderCameraShotsTracks();
        return;
      }
    }

    if (typeof this.shotsViewMaxFrame === 'number' && runningEnd > this.shotsViewMaxFrame) {
      this.shotsViewMaxFrame = runningEnd;
    }

    if (firstShot?.cameraId) {
      this.activateExclusiveShotRowForCamera(firstShot);
    }
    for (const cid of affectedCamIds) {
      this.recomputeCameraShotBindingsForCamera(cid);
    }

    const chainNames = selectedEntries.map(e => e.shot.name).join(' ➔ ');
    this.showShotStatusBanner(`<span style="color:#38bdf8;font-weight:bold;">Chain 已首尾相连：${chainNames}（不改变相机数据，可同时与 Mix 共存）</span>`);

    this.renderCameraShotsTracks();
    this.updateInspector?.();
    this.sceneManager?.render?.();
    this.notifyChange({ immediateUndo: true });
  }

  mixSelectedTwoShots() {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length < 2) return;
    const selIds = Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0
      ? this.selectedCameraShotIds
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []);

    const selectedEntries = [];
    for (let idx = 0; idx < this.cameraShots.length; idx++) {
      const s = this.cameraShots[idx];
      if (s && !s.isFromStageIn && selIds.includes(s.id)) {
        selectedEntries.push({ shot: s, idx });
      }
    }

    if (selectedEntries.length !== 2) {
      this.showShotStatusBanner(`<span style="color:#c084fc;font-weight:bold;">Mix 转场：只能选中两个 Shot 轨道（当前选中 ${selectedEntries.length} 个，请按住 Ctrl 选中 2 个重叠的 Shot）！</span>`);
      return;
    }

    const defStart = this.engine?.startFrame || 0;
    const totalF = Math.max(defStart + 1, this.engine?.totalFrames || 120);

    selectedEntries.sort((a, b) => {
      const sa = a.shot.start !== undefined ? a.shot.start : defStart;
      const sb = b.shot.start !== undefined ? b.shot.start : defStart;
      if (sa !== sb) return sa - sb;
      const ea = a.shot.end !== undefined ? a.shot.end : totalF;
      const eb = b.shot.end !== undefined ? b.shot.end : totalF;
      if (ea !== eb) return ea - eb;
      return a.idx - b.idx;
    });

    const shotOut = selectedEntries[0].shot;
    const shotIn = selectedEntries[1].shot;
    // 0.8.4: Mix joins two tracks of the same camera; segments of one track never mix, cameras only exchange data via Imp Cam
    const mixRule = this.checkShotMixRule(shotOut, shotIn);
    if (!mixRule.ok) {
      this.showShotStatusBanner(`<span style="color:#c084fc;font-weight:bold;">Mix：${mixRule.reason}</span>`, 3600);
      return;
    }
    const sA = shotOut.start !== undefined ? shotOut.start : defStart;
    const eA = shotOut.end !== undefined ? shotOut.end : totalF;
    const sB = shotIn.start !== undefined ? shotIn.start : defStart;
    const eB = shotIn.end !== undefined ? shotIn.end : totalF;
    const ovStart = Math.max(sA, sB);
    const ovEnd = Math.min(eA, eB);

    if (ovEnd <= ovStart) {
      this.showShotStatusBanner(`<span style="color:#f59e0b;font-weight:bold;">Mix 转场：${shotOut.name} 与 ${shotIn.name} 在时间刻度上没有重叠部分，请先拖动轨道条使它们部分重叠后再点击 mix！</span>`);
      return;
    }

    // Preserve any existing Chain group on shotOut and shotIn while adding/updating this Mix pair!
    const existingPairLink = this._getShotMixLinks(shotOut).find(l => l.partnerId === shotIn.id);
    if (existingPairLink) {
      this._clearShotMixLink(shotOut, existingPairLink.groupId);
    }

    const mixGroupId = `mix_${Date.now()}`;
    const outLinks = this._getShotMixLinks(shotOut);
    outLinks.push({ groupId: mixGroupId, partnerId: shotIn.id, role: 'out' });
    shotOut.mixLinks = outLinks;
    this._syncShotLegacyLinkFields(shotOut);

    const inLinks = this._getShotMixLinks(shotIn);
    inLinks.push({ groupId: mixGroupId, partnerId: shotOut.id, role: 'in' });
    shotIn.mixLinks = inLinks;
    this._syncShotLegacyLinkFields(shotIn);

    if (shotOut.cameraId) this.activateExclusiveShotRowForCamera(shotOut);
    if (shotIn.cameraId && shotIn.cameraId !== shotOut.cameraId) {
      this.activateExclusiveShotRowForCamera(shotIn);
    }

    this.showShotStatusBanner(`<span style="color:#c084fc;font-weight:bold;">Mix 转场已启用：${shotOut.name} (淡出) ➔ ${shotIn.name} (淡入)，重叠转场区间 [${ovStart}F - ${ovEnd}F]</span>`);

    this.renderCameraShotsTracks();
    this.updateInspector?.();
    this.sceneManager?.render?.();
    this.notifyChange({ immediateUndo: true });
  }

  dropSelectedObjectToFloor(targetId = null) {
    const selId = targetId || this.sceneManager?.selectedObjectId;
    if (!selId || selId === 'grid_default') return;
    const rec = this.sceneManager?.sceneObjects?.get(selId);
    if (!rec || !rec.data) return;
    if (rec.data.type === 'camera' || rec.data.type === 'camera_ref' || rec.data.type === 'light') return;
    const targetObj = rec.rig || rec.mesh;
    if (!targetObj) return;

    const THREE = this.THREE || this.sceneManager.THREE;
    targetObj.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(targetObj);
    if (box.isEmpty() || !isFinite(box.min.y)) return;

    const deltaY = -box.min.y;
    if (Math.abs(deltaY) < 1e-4) return;

    if (targetObj.parent && targetObj.parent !== this.sceneManager.scene) {
      const wPos = new THREE.Vector3();
      targetObj.getWorldPosition(wPos);
      wPos.y += deltaY;
      targetObj.parent.updateMatrixWorld(true);
      targetObj.position.copy(targetObj.parent.worldToLocal(wPos));
    } else {
      targetObj.position.y += deltaY;
    }
    targetObj.updateMatrixWorld(true);
    rec.data.pos = [targetObj.position.x, targetObj.position.y, targetObj.position.z];
    rec.data.userModifiedTransform = true;
    if (rec.data.type === 'group' || rec.isFbxImported || rec.isProceduralBlockout) {
      rec.data.userTransformedGroup = true;
    }
    if (this.engine?.autoKey) {
      this.engine.setKeyframe(rec.data, 'position', [...rec.data.pos], this.engine.currentFrame);
    }
    this.recordLocalOverride?.(selId, {
      pos: [...rec.data.pos],
      userModifiedTransform: true,
      userTransformedGroup: rec.data.userTransformedGroup ? true : undefined
    });
    this.gizmoManager?.update?.();
    this.updateInspectorTransformsOnly?.();
    this.sceneManager.render();
    this.notifyChange({ immediateUndo: true });
  }

  initQuickToolRailEvents() {
    const btnCoord = document.getElementById('btn-coord-space');
    const btnSnap = document.getElementById('btn-grid-snap');
    const btnBottomScale = document.getElementById('btn-bottom-scale');
    const btnDropFloor = document.getElementById('btn-drop-floor');
    const btnFocus = document.getElementById('btn-focus-selected');
    const btnRollLevel = document.getElementById('btn-roll-level');
    const btnDrawPath = document.getElementById('tool-draw-path');

    if (btnCoord) {
      btnCoord.onclick = () => {
        const next = (this.gizmoManager.coordSpace === 'local') ? 'world' : 'local';
        this.gizmoManager.coordSpace = next;
        btnCoord.textContent = (next === 'local') ? 'L' : 'W';
        btnCoord.classList.toggle('active', next === 'local');
        this.gizmoManager.update();
        this.sceneManager.render();
      };
    }

    if (btnSnap) {
      btnSnap.onclick = () => {
        this.gizmoManager.snappingEnabled = !this.gizmoManager.snappingEnabled;
        btnSnap.classList.toggle('active', this.gizmoManager.snappingEnabled);
      };
    }

    if (btnBottomScale) {
      btnBottomScale.classList.toggle('active', !!this.gizmoManager.scaleFromBottom);
      btnBottomScale.onclick = () => {
        this.gizmoManager.scaleFromBottom = !this.gizmoManager.scaleFromBottom;
        btnBottomScale.classList.toggle('active', !!this.gizmoManager.scaleFromBottom);
      };
    }

    if (btnDropFloor) {
      btnDropFloor.onclick = () => {
        this.dropSelectedObjectToFloor();
      };
    }

    if (btnFocus) {
      btnFocus.onclick = () => {
        this.sceneManager.focusOnSelectedObject();
      };
    }

    if (btnRollLevel) {
      btnRollLevel.onclick = () => {
        const camId = this.sceneManager.activeCameraId || 'director_cam_1';
        const camRec = this.sceneManager.sceneObjects.get(camId);
        if (camRec && camRec.mesh) {
          camRec.mesh.rotation.z = 0;
          camRec.data.rot[2] = 0;
          camRec.data.dutchAngle = 0;
          if (Array.isArray(camRec.data.keyframes?.rotation)) {
            camRec.data.keyframes.rotation.forEach(k => { if (Array.isArray(k.value)) k.value[2] = 0; });
          }
          if (Array.isArray(camRec.data.originalKeyframes?.rotation)) {
            camRec.data.originalKeyframes.rotation.forEach(k => { if (Array.isArray(k.value)) k.value[2] = 0; });
          }
          this.recomputeCameraComposite(camId);
          this.updateInspectorTransformsOnly();
          this.sceneManager.render();
          this.notifyChange();
        }
      };
    }

    if (btnDrawPath) {
      btnDrawPath.onclick = () => {
        this.toggleFreehandDrawPathMode();
      };
    }

    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target?.tagName)) return;
      if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey) {
        this.sceneManager.focusOnSelectedObject();
      }
    });
  }

  toggleFreehandDrawPathMode(forceState = null) {
    const next = (forceState !== null) ? !!forceState : !this.sceneManager.isDrawPathMode;
    this.sceneManager.isDrawPathMode = next;
    const btnDrawPath = document.getElementById('tool-draw-path');
    if (next) {
      this._drawPathSelectedIdAtStart = this.sceneManager.selectedObjectId || null;
      document.querySelectorAll('#tool-select, #tool-translate, #tool-rotate, #tool-scale, #tool-pose').forEach(b => b.classList.remove('active'));
    }
    if (btnDrawPath) btnDrawPath.classList.toggle('active', next);
    this.sceneManager.canvas.style.cursor = next ? 'crosshair' : 'default';
    this.sceneManager.render();
  }

  finishFreehandCameraPath(rawPoints) {
    if (!rawPoints || rawPoints.length < 2) return;
    const THREE = this.THREE;
    // Do NOT auto-create a camera! Only auto-bind to a camera if the currently selected entity is a camera that does NOT already have a bound path curve.
    const selId = this.sceneManager.selectedObjectId || this._drawPathSelectedIdAtStart || null;
    const selRec = selId ? this.sceneManager.sceneObjects.get(selId) : null;
    const isSelCam = !!(selRec && (selRec.data?.type === 'camera' || selRec.data?.type === 'camera_ref'));
    const existingBoundCurve = (isSelCam && selId) ? this.sceneManager.findTrajectoryCurveRecord(selId) : null;
    const camId = (isSelCam && !existingBoundCurve) ? selId : null;
    const camRec = camId ? this.sceneManager.sceneObjects.get(camId) : null;

    // Smooth raw points with 3-point moving average
    const smoothed = rawPoints.map((pt, idx) => {
      if (idx === 0 || idx === rawPoints.length - 1) return pt.clone();
      const prev = rawPoints[idx - 1];
      const next = rawPoints[idx + 1];
      return new THREE.Vector3(
        (prev.x + pt.x * 2 + next.x) * 0.25,
        (prev.y + pt.y * 2 + next.y) * 0.25,
        (prev.z + pt.z * 2 + next.z) * 0.25
      );
    });

    const arcLengths = [0];
    for (let i = 1; i < smoothed.length; i++) {
      arcLengths.push(arcLengths[i - 1] + smoothed[i].distanceTo(smoothed[i - 1]));
    }
    const totalLen = Math.max(0.001, arcLengths[arcLengths.length - 1]);
    const numCtrl = Math.min(7, Math.max(4, Math.round(totalLen / 3.0) + 2));
    const startF = this.engine?.startFrame || 0;
    const totalF = this.engine?.totalFrames || 120;
    const pHome = [smoothed[0].x, 0.0, smoothed[0].z];

    const controlPoints = [];
    for (let c = 0; c < numCtrl; c++) {
      const u = c / (numCtrl - 1);
      const targetArc = u * totalLen;
      let idx = 0;
      while (idx < arcLengths.length - 2 && arcLengths[idx + 1] < targetArc) idx++;
      const segLen = Math.max(1e-5, arcLengths[idx + 1] - arcLengths[idx]);
      const frac = Math.max(0, Math.min(1, (targetArc - arcLengths[idx]) / segLen));
      const p = new THREE.Vector3().lerpVectors(smoothed[idx], smoothed[idx + 1] || smoothed[idx], frac);
      controlPoints.push({
        frame: Math.round(startF + u * (totalF - startF)),
        localPos: [
          parseFloat((p.x - pHome[0]).toFixed(4)),
          parseFloat(((p.y || 0) - pHome[1]).toFixed(4)),
          parseFloat((p.z - pHome[2]).toFixed(4))
        ],
        handleIn: [0, 0, 0],
        handleOut: [0, 0, 0],
        autoSmoothHandles: true
      });
    }

    this._pathCurveSeq = (this._pathCurveSeq || 0) + 1;
    const curveId = `path_curve_${Date.now()}_${this._pathCurveSeq}_${Math.floor(Math.random() * 1000)}`;
    const curveName = this.sceneManager.getUniqueName('路径曲线');
    const bezierConfig = {
      curveId,
      name: curveName,
      targetCameraId: camId || null,
      targetObjectId: camId || null,
      pos: [...pHome],
      rot: [0, 0, 0],
      scale: [1, 1, 1],
      tension: 0.5,
      startFrame: startF,
      endFrame: totalF,
      startPct: 0,
      endPct: 100,
      reverse: false,
      controlPoints
    };

    if (camRec && camRec.data) {
      camRec.data.pathCurveId = curveId;
      camRec.data.bezierTrajectory = bezierConfig;
      camRec.data.motionPresetName = 'freehand_path';
    }
    this.sceneManager.createOrUpdateBezierTrajectoryCurve(curveId, bezierConfig);
    this.onTrajectoryCurveOrPointTransformed(curveId, true);
    this.toggleFreehandDrawPathMode(false);
    document.getElementById('tool-translate')?.classList.add('active');
    this.gizmoManager.setMode('translate');
    this.gizmoManager.attachToObject(curveId);
    this.updateOutliner();
    this.updateInspector();
    this.notifyChange({ immediateUndo: true });
  }

  // --- FEATURE #9: OMNICAM_HUMANOID_V1 RIG MAPPING & POSE BAKING ---
}

export function applyTrackManagerMixin(TargetClass) {
  for (const key of Object.getOwnPropertyNames(TrackManagerModule.prototype)) {
    if (key !== 'constructor') {
      TargetClass.prototype[key] = TrackManagerModule.prototype[key];
    }
  }
}
