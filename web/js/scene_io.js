/* RT 3D VP Studio v0.5.8.8 */
import { normalizeQuality, mergeQuality, qualitySignature, renderBeautyQuality, buildSkyEnvironment } from './render_quality.js?v=0.8.9&r=2';

class SceneIOModule {
  _sanitizeControlPacketForExport(cc, portName = null, shotStart = undefined, shotEnd = undefined) {
    if (!cc || typeof cc !== 'object') return null;
    const cleanChannels = {};
    const rawChannels = (cc.channels && typeof cc.channels === 'object') ? cc.channels : {};
    const chNames = ['cam_pos_x', 'cam_pos_y', 'cam_pos_z', 'cam_rot_x', 'cam_rot_y', 'cam_rot_z', 'cam_fov', 'cam_focus', 'Focus'];
    for (const chName of chNames) {
      const chVal = rawChannels[chName] || cc[chName];
      if (!chVal || typeof chVal !== 'object') continue;
      const normKey = (chName === 'Focus') ? 'cam_focus' : chName;
      const chType = chVal.type || 'slider';
      const entry = { type: chType };
      if (typeof chVal.sliderValue === 'number') {
        entry.sliderValue = chVal.sliderValue;
      }
      if ((chType === 'curve' || chType === 'array') && Array.isArray(chVal.values)) {
        entry.values = chVal.values;
      } else if (entry.sliderValue === undefined && Array.isArray(chVal.values) && chVal.values.length > 0) {
        entry.sliderValue = parseFloat(chVal.values[0]) || 0;
      }
      cleanChannels[normKey] = entry;
    }
    if (Object.keys(cleanChannels).length === 0 && Array.isArray(cc.spawned_items)) {
      for (const it of cc.spawned_items) {
        if (!it || !it.name) continue;
        const normKey = (it.name === 'Focus') ? 'cam_focus' : it.name;
        cleanChannels[normKey] = {
          type: 'slider',
          sliderValue: Number(it.value !== undefined ? it.value : 0) || 0
        };
      }
    }
    const rawTid = String(cc.target?.id || cc.target_id || '').trim();
    const rawTname = String(cc.target?.name || cc.target_name || 'target').trim();
    let liveTargetPos = null;
    if (rawTid || (rawTname && rawTname !== 'target')) {
      const tRec = this.resolveTargetObjectRecord
        ? this.resolveTargetObjectRecord(rawTid, rawTname)
        : (rawTid ? this.sceneManager?.sceneObjects?.get(rawTid) : null);
      if (tRec && tRec.data?.id && typeof this.getTargetAnchorWorldPosition === 'function') {
        liveTargetPos = this.getTargetAnchorWorldPosition(tRec.data.id, 'chest');
      }
    }
    const fallbackTargetPos = Array.isArray(cc.target?.pos)
      ? [...cc.target.pos]
      : (Array.isArray(cc.target_pos) ? [...cc.target_pos] : [0, 1.22, 0]);
    const finalTargetPos = liveTargetPos || fallbackTargetPos;
    return {
      _portName: portName || cc._portName || null,
      node_id: cc.node_id !== undefined ? cc.node_id : null,
      start: shotStart !== undefined ? shotStart : (cc.start !== undefined ? cc.start : 0),
      end: shotEnd !== undefined ? shotEnd : (cc.end !== undefined ? cc.end : 120),
      target: {
        id: rawTid,
        name: rawTname || 'target',
        pos: [...finalTargetPos]
      },
      target_id: rawTid,
      target_name: rawTname || 'target',
      target_pos: [...finalTargetPos],
      value_override: !!cc.value_override,
      motion_script: cc.motion_script || 'reset',
      motion_override: !!cc.motion_override,
      strength: cc.strength !== undefined ? parseFloat(cc.strength) : 1.0,
      speed: cc.speed !== undefined ? parseFloat(cc.speed) : 1.0,
      channels: cleanChannels,
      solver_motion: (cc.solver_motion && typeof cc.solver_motion === 'object')
        ? JSON.parse(JSON.stringify(cc.solver_motion))
        : undefined,
      _bakedBasePose: (cc._bakedBasePose && typeof cc._bakedBasePose === 'object')
        ? JSON.parse(JSON.stringify(cc._bakedBasePose))
        : (cc._rawBakedData && typeof cc._rawBakedData === 'object'
            ? {
                srcStart: cc._rawBakedData.srcStart,
                srcEnd: cc._rawBakedData.srcEnd,
                basePos: Array.isArray(cc._rawBakedData.basePos) ? [...cc._rawBakedData.basePos] : [0, 1.25, 3.8],
                baseRot: Array.isArray(cc._rawBakedData.baseRot) ? [...cc._rawBakedData.baseRot] : [-5.2, 0, 0],
                baseFov: cc._rawBakedData.baseFov || 50
              }
            : undefined),
      _userPoseOffset: (cc._userPoseOffset && typeof cc._userPoseOffset === 'object')
        ? JSON.parse(JSON.stringify(cc._userPoseOffset))
        : undefined
    };
  }

  _sanitizeLoadedSceneDict(sceneDict) {
    if (!sceneDict || typeof sceneDict !== 'object') return sceneDict;
    const stripCamTransient = (c) => {
      if (!c || typeof c !== 'object') return;
      delete c.denseCurves;
      delete c.dense_curves;
      delete c.trajectory;
      delete c.appliedCameraControls;
      delete c.controlData;
    };
    if (Array.isArray(sceneDict.objects)) sceneDict.objects.forEach(stripCamTransient);
    if (Array.isArray(sceneDict.cameras)) sceneDict.cameras.forEach(stripCamTransient);
    if (sceneDict.camera) stripCamTransient(sceneDict.camera);
    // Reconstruct sceneDict.cameras and sceneDict.camera from sceneDict.objects if deduplicated for compact persistence
    if (Array.isArray(sceneDict.objects)) {
      const objCams = sceneDict.objects.filter(o => o && (o.type === 'camera' || o.type === 'camera_ref'));
      const existingCams = Array.isArray(sceneDict.cameras) ? sceneDict.cameras : [];
      const mergedCams = [...objCams];
      const seenIds = new Set(objCams.map(c => c.id));
      for (const ec of existingCams) {
        if (ec && ec.id && !seenIds.has(ec.id)) {
          mergedCams.push(ec);
          seenIds.add(ec.id);
        }
      }
      if (mergedCams.length > 0) {
        sceneDict.cameras = mergedCams;
      }
      if (!sceneDict.camera && sceneDict.cameras && sceneDict.cameras.length > 0) {
        const actId = sceneDict.active_camera_id;
        sceneDict.camera = (actId && sceneDict.cameras.find(c => c && c.id === actId)) || sceneDict.cameras[0];
      }
    }
    if (Array.isArray(sceneDict.camera_shots)) {
      for (const s of sceneDict.camera_shots) {
        if (!s || typeof s !== 'object') continue;
        if (Array.isArray(s.embeddedControlPackets) && s.embeddedControlPackets.length > 0) {
          const deduped = [];
          const seen = new Set();
          for (const pkt of s.embeddedControlPackets) {
            if (!pkt || typeof pkt !== 'object') continue;
            const cleanPkt = this._sanitizeControlPacketForExport(pkt, pkt._portName, s._fullSrcStart ?? s.start, s._fullSrcEnd ?? s.end);
            if (!cleanPkt) continue;
            const key = `${cleanPkt._portName || ''}|${cleanPkt.node_id ?? ''}|${cleanPkt.motion_script}|${cleanPkt.start}|${cleanPkt.end}`;
            if (seen.has(key)) continue;
            seen.add(key);
            deduped.push(cleanPkt);
          }
          s.embeddedControlPackets = deduped;
        }
      }
    }
    return sceneDict;
  }

  _extractLightweightUpstreamState(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const copy = { ...obj };
    delete copy.denseCurves;
    delete copy.dense_curves;
    delete copy.trajectory;
    delete copy.appliedCameraControls;
    delete copy.controlData;
    return JSON.parse(JSON.stringify(copy));
  }

  _isTransformDifferentFromRaw(tCfg, rawState) {
    if (!tCfg || typeof tCfg !== 'object') return false;
    if (tCfg.userModifiedTransform || tCfg.userTransformedGroup) return true;
    if (tCfg.keyframes && typeof tCfg.keyframes === 'object' && Object.keys(tCfg.keyframes).length > 0) return true;
    if (!rawState || typeof rawState !== 'object') {
      const p = tCfg.pos;
      const r = tCfg.rot;
      const s = tCfg.scale;
      if (Array.isArray(p) && (Math.abs(p[0] || 0) > 1e-3 || Math.abs(p[1] || 0) > 1e-3 || Math.abs(p[2] || 0) > 1e-3)) return true;
      if (Array.isArray(r) && (Math.abs(r[0] || 0) > 1e-2 || Math.abs(r[1] || 0) > 1e-2 || Math.abs(r[2] || 0) > 1e-2)) return true;
      if (Array.isArray(s) && (Math.abs((s[0] ?? 1) - 1) > 1e-3 || Math.abs((s[1] ?? 1) - 1) > 1e-3 || Math.abs((s[2] ?? 1) - 1) > 1e-3)) return true;
      return false;
    }
    if (Array.isArray(tCfg.pos) && Array.isArray(rawState.pos)) {
      if (Math.abs((tCfg.pos[0] || 0) - (rawState.pos[0] || 0)) > 1e-3 ||
          Math.abs((tCfg.pos[1] || 0) - (rawState.pos[1] || 0)) > 1e-3 ||
          Math.abs((tCfg.pos[2] || 0) - (rawState.pos[2] || 0)) > 1e-3) {
        return true;
      }
    }
    if (Array.isArray(tCfg.rot) && Array.isArray(rawState.rot)) {
      if (Math.abs((tCfg.rot[0] || 0) - (rawState.rot[0] || 0)) > 1e-2 ||
          Math.abs((tCfg.rot[1] || 0) - (rawState.rot[1] || 0)) > 1e-2 ||
          Math.abs((tCfg.rot[2] || 0) - (rawState.rot[2] || 0)) > 1e-2) {
        return true;
      }
    }
    if (Array.isArray(tCfg.scale) && Array.isArray(rawState.scale)) {
      if (Math.abs((tCfg.scale[0] ?? 1) - (rawState.scale[0] ?? 1)) > 1e-3 ||
          Math.abs((tCfg.scale[1] ?? 1) - (rawState.scale[1] ?? 1)) > 1e-3 ||
          Math.abs((tCfg.scale[2] ?? 1) - (rawState.scale[2] ?? 1)) > 1e-3) {
        return true;
      }
    }
    return false;
  }

  _isUpstreamFieldChanged(obj, prevUp, key) {
    if (!prevUp) return true;
    const a = obj?.[key];
    const b = prevUp?.[key];
    if (a === b) return false;
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.length <= 4 && typeof a[0] === 'number') {
      for (let i = 0; i < a.length; i++) {
        if (Math.abs((a[i] || 0) - (b[i] || 0)) > 1e-4) return true;
      }
      return false;
    }
    return JSON.stringify(a) !== JSON.stringify(b);
  }
  _instantiateOrUpdateMeshEntity(obj, isFromSceneIn = false, prevUp = null) {
    if (!obj) return null;
    const isNew = !this.sceneManager.sceneObjects.has(obj.id);
    const effObj = (isFromSceneIn && this.mergeObjectWithLocalOverride)
      ? this.mergeObjectWithLocalOverride(obj)
      : obj;
    if (isNew) {
      if (effObj.isProceduralBlockout && effObj.blockoutType) {
        const bRec = this.sceneManager.createBlockoutPreset(effObj.blockoutType, effObj);
        if (bRec) this.applyFbxHierarchyOverrides(bRec, effObj);
      } else if (effObj.type === 'cube') this.sceneManager.createCube(effObj);
      else if (effObj.type === 'plane') this.sceneManager.createPlane(effObj);
      else if (effObj.type === 'sphere') this.sceneManager.createSphere(effObj);
      else if (effObj.type === 'cylinder') this.sceneManager.createCylinder(effObj);
      else if (effObj.type === 'triangle') this.sceneManager.createTriangle(effObj);
    }
    const existing = this.sceneManager.sceneObjects.get(obj.id);
    if (existing) {
      if (isFromSceneIn || obj.isFromSceneIn) {
        existing.isFromSceneIn = true;
        if (existing.data) {
          existing.data.isFromSceneIn = true;
          if (obj.sourcePortName) existing.data.sourcePortName = obj.sourcePortName;
        }
      }
      const localOv = (isFromSceneIn && this.localOverrides?.modifiedObjects?.[obj.id]) || null;
      const changed = (k) => {
        if (!isFromSceneIn) return true;
        // Downstream localOverrides always take precedence over upstream!
        if (localOv && localOv[k] !== undefined) return false;
        if (!isNew && !prevUp) return true;
        return this._isUpstreamFieldChanged(obj, prevUp, k);
      };
      if (isNew || !isFromSceneIn || changed('color') || changed('hasCustomColor')) {
        const src = isNew ? effObj : obj;
        if (src.color && (src.hasCustomColor || !isFromSceneIn)) {
          this.sceneManager.setObjectColor(obj.id, src.color, !!src.hasCustomColor);
        }
      }
      if ((isNew || !isFromSceneIn || changed('pos')) && (isNew ? effObj.pos : obj.pos) && existing.mesh) {
        const p = isNew ? effObj.pos : obj.pos;
        existing.data.pos = [...p];
        existing.mesh.position.set(p[0], p[1], p[2]);
      }
      if ((isNew || !isFromSceneIn || changed('rot')) && (isNew ? effObj.rot : obj.rot) && existing.mesh) {
        const r = isNew ? effObj.rot : obj.rot;
        existing.data.rot = [...r];
        existing.mesh.rotation.set(r[0] * Math.PI / 180, r[1] * Math.PI / 180, r[2] * Math.PI / 180);
      }
      if ((isNew || !isFromSceneIn || changed('scale')) && (isNew ? effObj.scale : obj.scale) && existing.mesh) {
        const s = isNew ? effObj.scale : obj.scale;
        existing.data.scale = [...s];
        existing.mesh.scale.set(s[0], s[1], s[2]);
      }
      if ((isNew || !isFromSceneIn || changed('keyframes')) && (isNew ? effObj.keyframes : obj.keyframes) && existing.data) {
        const kfs = isNew ? effObj.keyframes : obj.keyframes;
        existing.data.keyframes = JSON.parse(JSON.stringify(kfs));
      }
      if (!isNew) {
        if (obj.type === 'cube' && changed('size') && Array.isArray(obj.size)) {
          this.sceneManager.updateCubeDimensions?.(obj.id, obj.size[0], obj.size[1], obj.size[2]);
        } else if (obj.type === 'sphere' && (changed('radius') || changed('segments')) && obj.radius !== undefined) {
          this.sceneManager.updateSphereDimensions?.(obj.id, obj.radius, obj.segments || 32);
        } else if (obj.type === 'cylinder' && (changed('radius') || changed('height')) && obj.radius !== undefined) {
          this.sceneManager.updateCylinderDimensions?.(obj.id, obj.radius, obj.height);
        } else if (obj.type === 'triangle' && (changed('radius') || changed('height') || changed('segments')) && obj.radius !== undefined) {
          this.sceneManager.updateTriangleDimensions?.(obj.id, obj.radius, obj.height, obj.segments || 3);
        } else if (obj.type === 'plane' && (changed('size') || changed('divisions')) && (obj.size || obj.divisions)) {
          this.sceneManager.updatePlaneDimensions?.(obj.id, obj.size, obj.divisions);
        }
      }
    }
    return existing;
  }

  seedUpstreamSceneBaseline(sceneDict) {
    if (!sceneDict || typeof sceneDict !== 'object') return;
    this._hasImportedSceneInSnapshot = true;
    this._sceneInExplicitlyCleared = false;
    if (!this._lastUpstreamStateById) this._lastUpstreamStateById = new Map();
    if (!this._savedCamerasById) this._savedCamerasById = new Map();
    if (this.extractUpstreamOverridesFromSceneDict) {
      this.upstreamOverrides = this.extractUpstreamOverridesFromSceneDict(sceneDict);
    }
    const rawObjects = Array.isArray(sceneDict.objects) ? sceneDict.objects : [];
    const incomingIds = new Set();
    for (const o of rawObjects) {
      if (o && o.id) {
        incomingIds.add(o.id);
        this._lastUpstreamStateById.set(o.id, this._extractLightweightUpstreamState(o));
        const existing = this.sceneManager?.sceneObjects?.get(o.id);
        if (existing) {
          existing.isFromSceneIn = true;
          if (existing.data) {
            existing.data.isFromSceneIn = true;
            if (o.sourcePortName) existing.data.sourcePortName = o.sourcePortName;
          }
        }
        // Also merge cumulative overrides into any pending/in-flight 3D model savedState
        if ((o.modelUrl || o.modelFile) && this.mergeObjectWithLocalOverride) {
          const mergedPending = this.mergeObjectWithLocalOverride({
            ...(this._pendingModelSavedStates?.get(o.id) || o),
            isFromSceneIn: true
          });
          this._pendingModelSavedStates?.set(o.id, mergedPending);
          const cleanB = this.cleanBaseName?.(o.modelFile || o.modelUrl || o.fileName || o.name);
          if (cleanB) {
            this._pendingModelSavedStatesByClean?.set(cleanB, mergedPending);
          }
          if (this._inFlightModelLoads) {
            for (const [ik, iv] of this._inFlightModelLoads.entries()) {
              if (iv && (iv.id === o.id || (cleanB && ik.includes(cleanB)))) {
                this._inFlightModelLoads.set(ik, mergedPending);
              }
            }
          }
        }
      }
    }
    if (incomingIds.size > 0) {
      this._activeSceneInObjectIds = new Set(incomingIds);
    }
    if (Array.isArray(sceneDict.cameras)) {
      for (const c of sceneDict.cameras) {
        if (c && c.id) {
          const effCam = this.mergeObjectWithLocalOverride ? this.mergeObjectWithLocalOverride(c) : c;
          this._savedCamerasById.set(c.id, effCam);
          const strippedId = String(c.id).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
          if (strippedId !== c.id) this._savedCamerasById.set(strippedId, effCam);
          if (c.rootObjectName) {
            this._savedCamerasById.set(`${c.rootObjectName}::${c.id}`, effCam);
            this._savedCamerasById.set(`${c.rootObjectName}::${strippedId}`, effCam);
            if (c.name) this._savedCamerasById.set(`${c.rootObjectName}:${c.name}`, effCam);
          }
          this._lastUpstreamStateById.set(c.id, this._extractLightweightUpstreamState(c));
          const cRec = this.sceneManager?.resolveCameraRecordBySpec?.(c) || this.sceneManager?.sceneObjects?.get(c.id);
          if (cRec && cRec.data && (cRec.isFromSceneIn || cRec.data.isFromSceneIn || cRec.isFbxImported || String(cRec.data.id).startsWith('up_cam_'))) {
            this._lastUpstreamStateById.set(cRec.data.id, this._extractLightweightUpstreamState(c));
          }
        }
      }
    }
    // Apply cumulative overrides (upstreamOverrides + localOverrides) across the scene!
    if (Array.isArray(sceneDict.path_curves)) {
      sceneDict.path_curves.forEach((pc, idx) => {
        if (pc && Array.isArray(pc.controlPoints) && pc.controlPoints.length >= 2) {
          const cid = pc.curveId || (pc.targetCameraId ? `traj_curve_${pc.targetCameraId}_${idx}` : (pc.targetObjectId ? `path_curve_${pc.targetObjectId}_${idx}` : `path_curve_${Date.now()}_${idx}`));
          pc.curveId = cid;
          this.sceneManager.createOrUpdateBezierTrajectoryCurve(cid, pc);
          this.onTrajectoryCurveOrPointTransformed?.(cid, false);
        }
      });
    }
    this.applyLocalOverridesToScene?.();
    if (Array.isArray(sceneDict.camera_shots)) {
      this._syncUpstreamCameraShots(sceneDict.camera_shots);
    }
    if (Array.isArray(sceneDict.connected_ports)) {
      this.syncStagePortLayers?.(sceneDict.connected_ports);
    }
    this.sceneManager?.render?.();
  }

  isCameraDetachedFromUpstream(camIdOrSpec) {
    if (!camIdOrSpec) return false;
    const effOv = this.getCumulativeOverrides ? this.getCumulativeOverrides() : this.localOverrides;
    const detachedList = Array.isArray(effOv?.detachedUpstreamCameraIds) ? effOv.detachedUpstreamCameraIds : [];
    const checkId = (cid) => {
      if (!cid) return false;
      if (detachedList.includes(cid)) return true;
      const stripped = String(cid).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
      if (stripped && detachedList.includes(stripped)) return true;
      const rec = this.sceneManager?.sceneObjects?.get(cid);
      if (rec?.data?.detachedFromUpstream) return true;
      return false;
    };
    if (typeof camIdOrSpec === 'string') {
      return checkId(camIdOrSpec);
    }
    if (typeof camIdOrSpec === 'object') {
      if (checkId(camIdOrSpec.id) || checkId(camIdOrSpec.cameraId) || checkId(camIdOrSpec.origCameraId) || checkId(camIdOrSpec.name)) {
        return true;
      }
      const r = this.sceneManager?.resolveCameraRecordBySpec?.(camIdOrSpec);
      if (r?.data && (r.data.detachedFromUpstream || checkId(r.data.id))) {
        return true;
      }
    }
    return false;
  }

  _syncUpstreamCameraShots(incomingShots = []) {
    if (!Array.isArray(this.cameraShots)) this.cameraShots = [];
    const effOv = this.getCumulativeOverrides ? this.getCumulativeOverrides() : this.localOverrides;
    const delShotSet = new Set(Array.isArray(effOv?.deletedUpstreamShotIds) ? effOv.deletedUpstreamShotIds : []);
    const isUpShotDeleted = (sid) => {
      if (!sid || delShotSet.size === 0) return false;
      if (delShotSet.has(sid)) return true;
      const raw = String(sid).replace(/^up_shot_/, '');
      return delShotSet.has(raw) || delShotSet.has(`up_shot_${raw}`);
    };

    const upShots = Array.isArray(incomingShots) ? incomingShots.filter(s => s && s.enabled !== false) : [];
    const syncedUpShots = [];
    for (let idx = 0; idx < upShots.length; idx++) {
      const us = upShots[idx];
      const upId = us.id ? (String(us.id).startsWith('up_shot_') ? us.id : `up_shot_${us.id}`) : `up_shot_${idx + 1}`;
      const upRowId = us.rowId ? (String(us.rowId).startsWith('up_shot_') ? us.rowId : `up_shot_${us.rowId}`) : upId;
      if (isUpShotDeleted(upId) || isUpShotDeleted(us.id) || isUpShotDeleted(upRowId)) continue;
      const resolvedCam = this.sceneManager?.resolveCameraRecordBySpec?.(us);
      const resolvedCamId = resolvedCam?.data?.id || us.cameraId || null;
      if (this.isCameraDetachedFromUpstream(resolvedCamId || us)) continue;
      syncedUpShots.push({
        id: upId,
        rowId: upRowId,
        name: us.name || `Shot${idx + 1}`,
        enabled: true,
        isFromStageIn: true,
        color: 'linear-gradient(90deg, rgba(100, 116, 139, 0.75), rgba(71, 85, 105, 0.75))',
        cameraId: resolvedCamId,
        cameraName: us.cameraName || resolvedCam?.data?.name || null,
        rootObjectId: us.rootObjectId || resolvedCam?.rootObjectId || resolvedCam?.data?.rootObjectId || null,
        rootObjectName: us.rootObjectName || resolvedCam?.rootObjectName || resolvedCam?.data?.rootObjectName || null,
        qualifiedCameraName: us.qualifiedCameraName || resolvedCam?.data?.qualifiedName || null,
        appliedPorts: Array.isArray(us.appliedPorts) ? [...us.appliedPorts] : [],
        cameraOverrides: (us.cameraOverrides && typeof us.cameraOverrides === 'object')
          ? JSON.parse(JSON.stringify(us.cameraOverrides))
          : {},
        isImportedCameraShot: !!us.isImportedCameraShot,
        importedFromCameraId: us.importedFromCameraId || null,
        importedFromCameraName: us.importedFromCameraName || null,
        importMode: us.importMode || null,
        embeddedControlPackets: Array.isArray(us.embeddedControlPackets)
          ? us.embeddedControlPackets.map(p => this._sanitizeControlPacketForExport(p, p?._portName, us._fullSrcStart ?? us.start, us._fullSrcEnd ?? us.end)).filter(Boolean)
          : [],
        start: us.start !== undefined ? us.start : 0,
        end: us.end !== undefined ? us.end : (this.engine?.totalFrames || 120),
        _segSrcStart: us._segSrcStart !== undefined ? us._segSrcStart : undefined,
        _segSrcEnd: us._segSrcEnd !== undefined ? us._segSrcEnd : undefined,
        _fullSrcStart: us._fullSrcStart !== undefined ? us._fullSrcStart : undefined,
        _fullSrcEnd: us._fullSrcEnd !== undefined ? us._fullSrcEnd : undefined,
        scaleConfig: (us.scaleConfig && typeof us.scaleConfig === 'object') ? JSON.parse(JSON.stringify(us.scaleConfig)) : undefined,
        linkMode: us.linkMode || null,
        rippleGroupId: us.rippleGroupId || null,
        chainGroupId: us.chainGroupId || null,
        mixGroupId: us.mixGroupId || null,
        mixPartnerId: us.mixPartnerId ? (String(us.mixPartnerId).startsWith('up_shot_') ? us.mixPartnerId : `up_shot_${us.mixPartnerId}`) : null,
        mixRole: us.mixRole || null,
        mixLinks: Array.isArray(us.mixLinks) ? us.mixLinks.map(ml => ({
          ...ml,
          partnerId: ml.partnerId ? (String(ml.partnerId).startsWith('up_shot_') ? ml.partnerId : `up_shot_${ml.partnerId}`) : null
        })) : undefined
      });
    }

    const camsWithUpShots = new Set(syncedUpShots.map(s => s.cameraId).filter(Boolean));
    const syncedUpIds = new Set(syncedUpShots.map(s => s.id));
    const localShots = this.cameraShots.filter(s => {
      if (!s || s.isFromStageIn) return false;
      // S2 (0.8.2): a shot baked from stage_in (rt_vp/bake.py) is replaced by the live upstream shot of the same id
      if (s.baked && s.baked.from === 'stage_in' && syncedUpIds.has(s.id)) return false;
      if (s.cameraId && camsWithUpShots.has(s.cameraId) && !s._userExplicitlyAdded) {
        const hasPorts = Array.isArray(s.appliedPorts) && s.appliedPorts.length > 0;
        const hasEmbedded = Array.isArray(s.embeddedControlPackets) && s.embeddedControlPackets.length > 0;
        const hasOv = s.cameraOverrides && Object.keys(s.cameraOverrides).length > 0;
        if (!hasPorts && !hasEmbedded && !hasOv && !s.isImportedCameraShot && !s.scaleConfig?.enabled && s._segSrcStart === undefined) {
          return false;
        }
      }
      return true;
    });

    this.cameraShots = [...syncedUpShots, ...localShots];

    const cams = this.sceneManager?.getCameras?.() || [];
    for (const cRec of cams) {
      const cid = cRec?.data?.id;
      if (!cid) continue;
      if (!camsWithUpShots.has(cid) && !this.isCameraDetachedFromUpstream(cid)) {
        this.ensureCameraShotTrackForCamera?.(cid, { skipRender: true, skipNotify: true });
      }
      this.recomputeCameraShotBindingsForCamera?.(cid);
    }

    if (!this.selectedCameraShotId || !this.cameraShots.some(s => s && s.id === this.selectedCameraShotId)) {
      this.selectedCameraShotId = this.cameraShots[0]?.id || null;
      this.selectedCameraShotIds = this.selectedCameraShotId ? [this.selectedCameraShotId] : [];
    }
    this.renderCameraShotsTracks?.();
  }

  clearSceneInSnapshot() {
    this._sceneInExplicitlyCleared = true;
    this._activeSceneInObjectIds = new Set();
    if (this._normalizeOverrideLedger) {
      this.upstreamOverrides = this._normalizeOverrideLedger(null);
    }
    if (this._savedCamerasById) this._savedCamerasById.clear();
    if (this._inFlightModelLoads) {
      for (const [k, v] of this._inFlightModelLoads.entries()) {
        if (!v || v.isFromSceneIn) this._inFlightModelLoads.delete(k);
      }
    }
    if (this._pendingModelSavedStates) {
      for (const [k, v] of this._pendingModelSavedStates.entries()) {
        if (v && v.isFromSceneIn) this._pendingModelSavedStates.delete(k);
      }
    }
    if (this._pendingModelSavedStatesByClean) {
      for (const [k, v] of this._pendingModelSavedStatesByClean.entries()) {
        if (v && v.isFromSceneIn) {
          this._pendingModelSavedStatesByClean.delete(k);
          this._loadingUrls?.delete(k);
          this._pendingModelLoads?.delete(k);
        }
      }
    }
    const toRemove = [];
    const markSubtree = (nodeId) => {
      if (!nodeId || toRemove.includes(nodeId)) return;
      toRemove.push(nodeId);
      const r = this.sceneManager.sceneObjects.get(nodeId);
      if (r && Array.isArray(r.childrenIds)) {
        for (const cid of r.childrenIds) markSubtree(cid);
      }
    };
    if (this._lastUpstreamStateById && this._lastUpstreamStateById.size > 0) {
      for (const uid of this._lastUpstreamStateById.keys()) {
        markSubtree(uid);
      }
      this._lastUpstreamStateById.clear();
    }
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || id === 'grid_default' || rec.data?.type === 'grid') continue;
      if (rec.isFromSceneIn || rec.data?.isFromSceneIn || rec.data?.sourcePortName?.startsWith('stage_in') || String(id).startsWith('up_cam_')) {
        markSubtree(id);
      }
    }
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || id === 'grid_default' || rec.data?.type === 'grid') continue;
      if (rec.parentId && (toRemove.includes(rec.parentId) || !this.sceneManager.sceneObjects.has(rec.parentId))) {
        markSubtree(id);
      }
    }

    const hadUpstreamLayers = Array.isArray(this.sceneLayers) && this.sceneLayers.some(l => l && (l.isFromStageIn || String(l.sourcePort || '').startsWith('stage_in')));
    if (hadUpstreamLayers) {
      for (const l of this.sceneLayers) {
        if (l && (l.isFromStageIn || String(l.sourcePort || '').startsWith('stage_in')) && Array.isArray(l.objectIds)) {
          for (const oid of l.objectIds) markSubtree(oid);
        }
      }
      this.sceneLayers = this.sceneLayers.filter(l => l && !l.isFromStageIn && !String(l.sourcePort || '').startsWith('stage_in'));
      this.renderSceneLayersTracks?.();
    }

    const hadUpstreamShots = Array.isArray(this.cameraShots) && this.cameraShots.some(s => s && s.isFromStageIn);
    const hadSceneIn = this._hasImportedSceneInSnapshot || toRemove.length > 0 || hadUpstreamShots || hadUpstreamLayers;
    this._hasImportedSceneInSnapshot = false;

    if (hadUpstreamShots) {
      const affectedCamIds = new Set(this.cameraShots.filter(s => s && s.isFromStageIn && s.cameraId).map(s => s.cameraId));
      this.cameraShots = this.cameraShots.filter(s => s && !s.isFromStageIn);
      if (!this.cameraShots.some(s => s.id === this.selectedCameraShotId)) {
        this.selectedCameraShotId = this.cameraShots[0]?.id || null;
        this.selectedCameraShotIds = this.selectedCameraShotId ? [this.selectedCameraShotId] : [];
      }
      for (const cid of affectedCamIds) {
        if (this.sceneManager.sceneObjects.has(cid)) {
          this.recomputeCameraShotBindingsForCamera?.(cid);
        }
      }
      this.renderCameraShotsTracks?.();
    }

    if (this.workspaceRoleMode === 'director') {
      this.setStudioLightingState(false, 1.0);
    }

    if (toRemove.length > 0) {
      for (const id of toRemove) {
        if (this.sceneManager.sceneObjects.has(id)) {
          this.sceneManager.deleteObject(id);
        }
        this._savedCamerasById?.delete(id);
        if (this.curveEditor && Array.isArray(this.curveEditor.tabs)) {
          this.curveEditor.tabs = this.curveEditor.tabs.filter(t => t.id !== id || t.isDefaultStageTab);
        }
      }
    }
    this.sceneManager.sweepOrphanedSceneObjects?.();

    if (!hadSceneIn) return;

    if (this.sceneManager.selectedObjectId && !this.sceneManager.sceneObjects.has(this.sceneManager.selectedObjectId)) {
      this.sceneManager.selectedObjectId = null;
      this.gizmoManager?.detach?.();
    }
    const remainingCams = this.sceneManager.getCameras();
    if (remainingCams.length > 0) {
      const nextCamId = (this.sceneManager.activeCameraId && this.sceneManager.sceneObjects.has(this.sceneManager.activeCameraId))
        ? this.sceneManager.activeCameraId
        : remainingCams[0].data.id;
      this.setActiveCamera(nextCamId, false);
    } else {
      this.sceneManager.activeCameraId = null;
      this.sceneManager.lastSelectedCameraId = null;
      if (Array.isArray(this.sceneManager.paneCameraIds)) {
        this.sceneManager.paneCameraIds = [null, null, null, null];
      }
      if (Array.isArray(this.sceneManager.paneShotNames)) {
        this.sceneManager.paneShotNames = [null, null, null, null];
      }
      if (Array.isArray(this.sceneManager.paneShotIds)) {
        this.sceneManager.paneShotIds = [null, null, null, null];
      }
      this.setCameraViewMode('orbit');
      this.syncViewportLayoutUI();
    }

    this.sceneManager.applyStudioLightingToScene?.();
    this.sceneManager.applyViewportWireframeState?.();
    this.updateOutliner();
    this.updateInspector();
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab();
      this.curveEditor.renderTabs?.();
      this.curveEditor.draw();
    }
    this.updateDirectorHudOverlay();
    this.sceneManager.render();
    this._isImportingSceneIn = false;
    this.isRestoringScene = false;
    this.notifyChange({ isCascadeSync: true, suppressUndo: true });
  }

  applyFbxHierarchyOverrides(rootRec, savedState) {
    if (!rootRec || !savedState) return;
    const isRootDiff = this._isTransformDifferentFromRaw(savedState, rootRec.rawFileState);
    if (isRootDiff) {
      rootRec.data.userModifiedTransform = true;
      rootRec.data.userTransformedGroup = true;
      if (savedState.pos && rootRec.mesh) {
        rootRec.data.pos = [...savedState.pos];
        rootRec.mesh.position.set(savedState.pos[0], savedState.pos[1], savedState.pos[2]);
      }
      if (savedState.rot && rootRec.mesh) {
        rootRec.data.rot = [...savedState.rot];
        rootRec.mesh.rotation.set(savedState.rot[0] * Math.PI / 180, savedState.rot[1] * Math.PI / 180, savedState.rot[2] * Math.PI / 180);
      }
      if (savedState.scale && rootRec.mesh) {
        rootRec.data.scale = [...savedState.scale];
        rootRec.mesh.scale.set(savedState.scale[0], savedState.scale[1], savedState.scale[2]);
      }
    }
    if (savedState.keyframes && Object.keys(savedState.keyframes).length > 0) {
      rootRec.data.keyframes = JSON.parse(JSON.stringify(savedState.keyframes));
    }
    if (savedState.overrideHierarchyColor !== undefined) {
      rootRec.data.overrideHierarchyColor = !!savedState.overrideHierarchyColor;
    }
    // v0.7.1 data fields that the per-type loaders do not know about
    for (const k of ['prompt', 'importScaleFactor']) {
      if (savedState[k] !== undefined && savedState[k] !== null) rootRec.data[k] = savedState[k];
    }
    if (savedState.color) {
      rootRec.data.color = savedState.color;
    }
    if (savedState.hasCustomColor !== undefined) {
      rootRec.data.hasCustomColor = !!savedState.hasCustomColor;
    } else if (rootRec.data.overrideHierarchyColor && rootRec.data.color) {
      rootRec.data.hasCustomColor = true;
    }
    if ((rootRec.data.hasCustomColor || rootRec.data.overrideHierarchyColor) && rootRec.data.color) {
      this.sceneManager.setObjectColor(rootRec.data.id, rootRec.data.color, true);
    }

    // Collect all descendant records of rootRec
    const descRecs = [];
    const collectDesc = (nodeId) => {
      const r = this.sceneManager.sceneObjects.get(nodeId);
      if (!r) return;
      if (nodeId !== rootRec.data.id) descRecs.push(r);
      if (Array.isArray(r.childrenIds)) {
        for (const cid of [...r.childrenIds]) collectDesc(cid);
      }
    };
    collectDesc(rootRec.data.id);

    // 1. Apply deletedChildNames additively if any child objects were deleted in upstream or local stage
    if (Array.isArray(savedState.deletedChildNames) && savedState.deletedChildNames.length > 0) {
      rootRec.data.deletedChildNames = Array.from(new Set([
        ...(Array.isArray(rootRec.data.deletedChildNames) ? rootRec.data.deletedChildNames : []),
        ...savedState.deletedChildNames
      ]));
      const delSet = new Set(rootRec.data.deletedChildNames);
      for (const cRec of descRecs) {
        if (cRec && cRec.data && (delSet.has(cRec.data.id) || delSet.has(cRec.data.name))) {
          this.sceneManager.deleteObject(cRec.data.id);
        }
      }
    }

    // 2. Apply childTransforms additively (skipping skeletal bones & clip-animated nodes unless explicitly edited by user via Gizmo/Inspector!)
    if (savedState.childTransforms && typeof savedState.childTransforms === 'object') {
      if (!rootRec.data.childTransforms || typeof rootRec.data.childTransforms !== 'object') {
        rootRec.data.childTransforms = {};
      }
      for (const cRec of descRecs) {
        if (!cRec || !cRec.data || !this.sceneManager.sceneObjects.has(cRec.data.id)) continue;
        if (cRec.data.type === 'bone' || cRec.mesh?.isBone) continue;
        const tCfg = savedState.childTransforms[cRec.data.id] || savedState.childTransforms[cRec.data.name];
        if (!tCfg) continue;
        const hasChildKfs = !!(tCfg.keyframes && Object.keys(tCfg.keyframes).length > 0);
        if (cRec.isDrivenByClip && !tCfg.userEditedWithGizmo && !hasChildKfs) {
          if (tCfg.overrideHierarchyColor !== undefined) {
            cRec.data.overrideHierarchyColor = !!tCfg.overrideHierarchyColor;
          }
          continue;
        }
        const isChildMod = this._isTransformDifferentFromRaw(tCfg, cRec.rawFileState) || !!tCfg.overrideHierarchyColor;
        if (!isChildMod) continue;
        cRec.data.userModifiedTransform = true;
        if (tCfg.userEditedWithGizmo) {
          cRec.data.userEditedWithGizmo = true;
        }
        if (tCfg.pos && cRec.mesh) {
          cRec.data.pos = [...tCfg.pos];
          cRec.mesh.position.set(tCfg.pos[0], tCfg.pos[1], tCfg.pos[2]);
        }
        if (tCfg.rot && cRec.mesh) {
          cRec.data.rot = [...tCfg.rot];
          const rOrd = cRec.data.rotationOrder || cRec.mesh.rotation.order || 'XYZ';
          cRec.mesh.rotation.order = rOrd;
          cRec.mesh.rotation.set(tCfg.rot[0] * Math.PI / 180, tCfg.rot[1] * Math.PI / 180, tCfg.rot[2] * Math.PI / 180, rOrd);
        }
        if (tCfg.scale && cRec.mesh) {
          cRec.data.scale = [...tCfg.scale];
          cRec.mesh.scale.set(tCfg.scale[0], tCfg.scale[1], tCfg.scale[2]);
        }
        if (tCfg.keyframes && Object.keys(tCfg.keyframes).length > 0) {
          cRec.data.keyframes = JSON.parse(JSON.stringify(tCfg.keyframes));
        }
        if (tCfg.overrideHierarchyColor !== undefined) {
          cRec.data.overrideHierarchyColor = !!tCfg.overrideHierarchyColor;
        }
        const savedChildEntry = {
          pos: [...(cRec.data.pos || [0, 0, 0])],
          rot: [...(cRec.data.rot || [0, 0, 0])],
          scale: [...(cRec.data.scale || [1, 1, 1])],
          userModifiedTransform: true,
          userEditedWithGizmo: !!cRec.data.userEditedWithGizmo
        };
        if (cRec.data.keyframes && Object.keys(cRec.data.keyframes).length > 0) {
          savedChildEntry.keyframes = JSON.parse(JSON.stringify(cRec.data.keyframes));
        }
        if (cRec.data.overrideHierarchyColor) {
          savedChildEntry.overrideHierarchyColor = true;
        }
        const cKey = cRec.data.name || cRec.data.id;
        if (cKey) rootRec.data.childTransforms[cKey] = savedChildEntry;
        if (cRec.data.id) rootRec.data.childTransforms[cRec.data.id] = JSON.parse(JSON.stringify(savedChildEntry));
        if (cRec.helper) cRec.helper.update?.();
      }
    }

    // 3. Apply childColors additively
    if (savedState.childColors && typeof savedState.childColors === 'object') {
      rootRec.data.childColors = {
        ...(rootRec.data.childColors || {}),
        ...savedState.childColors
      };
      for (const cRec of descRecs) {
        if (!cRec || !cRec.data || !this.sceneManager.sceneObjects.has(cRec.data.id)) continue;
        const cHex = rootRec.data.childColors[cRec.data.id] || rootRec.data.childColors[cRec.data.name];
        if (cHex) {
          cRec.data.hasCustomColor = true;
          cRec.data.color = cHex;
          this.sceneManager.setObjectColor(cRec.data.id, cHex, true);
        }
      }
    }

    // 4. Apply childLights & stripEmbeddedLights toggle from stage_edit
    if (savedState.childLights && typeof savedState.childLights === 'object') {
      rootRec.data.childLights = {
        ...(rootRec.data.childLights ? JSON.parse(JSON.stringify(rootRec.data.childLights)) : {}),
        ...JSON.parse(JSON.stringify(savedState.childLights))
      };
      for (const cRec of descRecs) {
        if (!cRec || cRec.data?.type !== 'light' || !this.sceneManager.sceneObjects.has(cRec.data.id)) continue;
        const lCfg = rootRec.data.childLights[cRec.data.id] || rootRec.data.childLights[cRec.data.name];
        if (lCfg) {
          this.sceneManager.updateLightParams(cRec.data.id, lCfg);
          if (lCfg.pos && cRec.mesh) {
            cRec.data.pos = [...lCfg.pos];
            cRec.data.userModifiedTransform = true;
            cRec.mesh.position.set(lCfg.pos[0], lCfg.pos[1], lCfg.pos[2]);
          }
          if (lCfg.rot && cRec.mesh) {
            cRec.data.rot = [...lCfg.rot];
            cRec.data.userModifiedTransform = true;
            cRec.mesh.rotation.set(lCfg.rot[0] * Math.PI / 180, lCfg.rot[1] * Math.PI / 180, lCfg.rot[2] * Math.PI / 180);
          }
          if (cRec.helper) cRec.helper.update?.();
        }
      }
    }
    const stripLights = !!savedState.stripEmbeddedLights;
    rootRec.data.stripEmbeddedLights = stripLights;
    for (const cRec of descRecs) {
      if (!cRec || cRec.data?.type !== 'light' || !cRec.mesh) continue;
      if (stripLights) {
        cRec.mesh.visible = false;
        cRec.mesh.intensity = 0;
        cRec.mesh.castShadow = false;
        if (cRec.helper) cRec.helper.visible = false;
      } else {
        const lCfg = savedState.childLights?.[cRec.data.id] || savedState.childLights?.[cRec.data.name];
        const en = lCfg?.enabled !== undefined ? !!lCfg.enabled : (cRec.data.enabled !== false);
        const inten = lCfg?.intensity !== undefined ? parseFloat(lCfg.intensity) : (cRec.data.intensity !== undefined ? parseFloat(cRec.data.intensity) : 2.0);
        cRec.mesh.visible = en && !cRec.data.hiddenBySceneLayer;
        cRec.mesh.intensity = en ? (isNaN(inten) ? 2.0 : inten) : 0;
        if (cRec.helper) cRec.helper.visible = en && !cRec.data.hiddenBySceneLayer && this.sceneManager.helpersVisible;
      }
    }

    // If top-level overrideHierarchyColor is checked, enforce top-level color across entire hierarchy after child overrides
    if (rootRec.data.overrideHierarchyColor && rootRec.data.color) {
      rootRec.data.hasCustomColor = true;
      this.sceneManager.setObjectColor(rootRec.data.id, rootRec.data.color, true);
    }
    if (savedState.animSpeed !== undefined) {
      rootRec.animSpeed = parseFloat(savedState.animSpeed);
      if (isNaN(rootRec.animSpeed)) rootRec.animSpeed = 1.0;
      rootRec.data.animSpeed = rootRec.animSpeed;
      if (Array.isArray(rootRec.actions)) {
        for (const act of rootRec.actions) act.timeScale = rootRec.animSpeed;
      }
    }
    if (savedState.activeClipIndex !== undefined && savedState.activeClipIndex !== rootRec.activeClipIndex) {
      this.setActiveModelClip?.(rootRec.data.id, savedState.activeClipIndex);
    }
    if (savedState.freezeFirstFrame !== undefined) {
      rootRec.freezeFirstFrame = !!savedState.freezeFirstFrame;
      rootRec.data.freezeFirstFrame = rootRec.freezeFirstFrame;
    }
    if (savedState.isBakedStaticPose !== undefined) {
      rootRec.isBakedStaticPose = !!savedState.isBakedStaticPose;
      rootRec.data.isBakedStaticPose = rootRec.isBakedStaticPose;
    }
    if (savedState.bakedBonePositions) {
      rootRec.bakedBonePositions = JSON.parse(JSON.stringify(savedState.bakedBonePositions));
      rootRec.data.bakedBonePositions = JSON.parse(JSON.stringify(savedState.bakedBonePositions));
    }
    if (savedState.bakedBoneRotations) {
      rootRec.bakedBoneRotations = JSON.parse(JSON.stringify(savedState.bakedBoneRotations));
      rootRec.data.bakedBoneRotations = JSON.parse(JSON.stringify(savedState.bakedBoneRotations));
      this.applySavedBoneRotations?.(rootRec);
    }
    const isActionClipCurveOnly = !!(rootRec._boundActionClipEdit && !rootRec.data?.pathCurveId && !rootRec.data?.userEditedWithGizmo);
    if (!isActionClipCurveOnly && rootRec.data.keyframes && Object.keys(rootRec.data.keyframes).length > 0) {
      const st = this.engine.evaluateObject(rootRec.data, this.engine.currentFrame || 0);
      if (st) this.sceneManager.updateObjectTransform(rootRec.data.id, st);
    }
    if (rootRec.mesh) rootRec.mesh.updateMatrixWorld(true);
  }

  syncExternalModelConnections(models = []) {
    const validModels = Array.isArray(models) ? models : [];
    const connectedCleanNames = new Set(
      validModels.map(m => this.cleanBaseName(m?.filename || m?.url || '')).filter(Boolean)
    );

    const toRemove = [];
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data || rec.parentId) continue;
      if ((rec.isExternalConnected || rec.data.isExternalConnected) && !rec.isFromSceneIn && !rec.data.isFromSceneIn) {
        const recClean = this.cleanBaseName(rec.data.fileName || rec.data.modelFile || rec.data.modelUrl || rec.data.name || '');
        if (!recClean || !connectedCleanNames.has(recClean)) {
          toRemove.push(id);
        }
      }
    }

    let removedAny = false;
    for (const id of toRemove) {
      if (this.sceneManager.sceneObjects.has(id)) {
        this.deleteSelectedObjectAndCleanup(id);
        removedAny = true;
      }
    }

    for (const m of validModels) {
      if (m && m.url) {
        this.handleExternalModelConnection(m.url, m.filename);
      }
    }

    if (removedAny) {
      this.updateOutliner();
      this.updateInspector();
      this.sceneManager.render();
      this.notifyChange();
    }
  }

  _applyCameraPayloadToRecord(camRec, camPayload, isNewCam, changed) {
    if (!camRec || !camRec.data || !camPayload) return;
    const targetCamId = camRec.data.id;
    if (!isNewCam && (camRec.data.detachedFromUpstream || this.isCameraDetachedFromUpstream?.(targetCamId) || this.isCameraDetachedFromUpstream?.(camPayload))) {
      return;
    }
    if (isNewCam || camRec.isFromSceneIn || camRec.data?.isFromSceneIn || String(targetCamId).startsWith('up_cam_')) {
      camRec.isFromSceneIn = true;
      camRec.data.isFromSceneIn = true;
      if (camPayload.sourcePortName) {
        camRec.data.sourcePortName = camPayload.sourcePortName;
      }
    }
    if (camPayload.origCameraId) camRec.data.origCameraId = camPayload.origCameraId;
    if (camPayload.rootObjectId !== undefined) {
      camRec.rootObjectId = camPayload.rootObjectId;
      camRec.data.rootObjectId = camPayload.rootObjectId;
    }
    if (camPayload.rootObjectName !== undefined) {
      camRec.rootObjectName = camPayload.rootObjectName;
      camRec.data.rootObjectName = camPayload.rootObjectName;
    }
    if (camPayload.qualifiedName !== undefined) {
      camRec.data.qualifiedName = camPayload.qualifiedName;
    }
    if (changed('name') && camPayload.name && (isNewCam || camRec.isFromSceneIn || camRec.data?.isFromSceneIn || targetCamId !== 'director_cam_1')) {
      camRec.data.name = camPayload.name;
    }
    // Only attach standalone cameras under Null hierarchy nodes (never inject non-FBX cameras into FBX childrenIds)
    if (!camRec.isFbxImported && camPayload.parentId && String(camPayload.parentId).startsWith('null_') && this.sceneManager.sceneObjects.has(camPayload.parentId)) {
      const parentRec = this.sceneManager.sceneObjects.get(camPayload.parentId);
      if (parentRec && parentRec.mesh && camRec.mesh && camRec.mesh.parent !== parentRec.mesh) {
        parentRec.mesh.add(camRec.mesh);
        camRec.parentId = camPayload.parentId;
        camRec.data.parentId = camPayload.parentId;
        parentRec.childrenIds = parentRec.childrenIds || [];
        if (!parentRec.childrenIds.includes(targetCamId)) parentRec.childrenIds.push(targetCamId);
      }
    }
    // Sync Houdini alignment toggle first if changed on an FBX camera
    if (camPayload.isHoudiniAligned !== undefined && Boolean(camPayload.isHoudiniAligned) !== Boolean(camRec.isHoudiniAligned)) {
      if (camRec.isFbxImported && typeof this.toggleHoudiniCameraAlignment === 'function') {
        this.toggleHoudiniCameraAlignment(targetCamId, true);
      } else {
        camRec.isHoudiniAligned = !!camPayload.isHoudiniAligned;
        camRec.data.isHoudiniAligned = !!camPayload.isHoudiniAligned;
      }
    }
    if (changed('pos') && camPayload.pos && camRec.mesh) {
      camRec.data.pos = [...camPayload.pos];
      camRec.mesh.position.set(camPayload.pos[0], camPayload.pos[1], camPayload.pos[2]);
      if (camRec.baseStagingPose) camRec.baseStagingPose.pos = [...camPayload.pos];
    }
    if ((changed('rot') || changed('rotationOrder') || changed('isHoudiniAligned')) && camPayload.rot && camRec.mesh) {
      const rOrd = camPayload.rotationOrder || camRec.data.rotationOrder || 'YXZ';
      camRec.data.rotationOrder = rOrd;
      camRec.data.rot = [...camPayload.rot];
      camRec.mesh.rotation.order = rOrd;
      camRec.mesh.rotation.set(camPayload.rot[0] * Math.PI / 180, camPayload.rot[1] * Math.PI / 180, camPayload.rot[2] * Math.PI / 180, rOrd);
      if (camRec.baseStagingPose) camRec.baseStagingPose.rot = [...camPayload.rot];
    }
    if ((changed('fov') || changed('focalLengthMm')) && camRec.mesh) {
      const nextFov = camPayload.fov || (camPayload.focalLengthMm ? this.sceneManager.focalLengthToFov(camPayload.focalLengthMm) : 50);
      camRec.data.fov = nextFov;
      camRec.data.userFov = nextFov;
      camRec.data.focalLengthMm = camPayload.focalLengthMm || this.sceneManager.fovToFocalLength(nextFov);
      camRec.mesh.fov = nextFov;
      camRec.mesh.updateProjectionMatrix();
      if (camRec.baseStagingPose) camRec.baseStagingPose.fov = nextFov;
    }
    if (changed('near') && camPayload.near !== undefined && camRec.mesh) {
      camRec.data.near = camPayload.near;
      camRec.mesh.near = camPayload.near;
      camRec.mesh.updateProjectionMatrix();
    }
    if (changed('far') || changed('depth') || changed('userFar')) {
      if (camPayload.far !== undefined || camPayload.depth !== undefined || camPayload.userFar !== undefined) {
        const dVal = camPayload.userFar !== undefined ? camPayload.userFar : (camPayload.far !== undefined ? camPayload.far : camPayload.depth);
        camRec.data.far = dVal;
        camRec.data.userFar = dVal;
        camRec.data.depth = dVal;
        if (camRec.mesh) {
          camRec.mesh.far = dVal;
          camRec.mesh.updateProjectionMatrix();
        }
        if (camRec.helper) camRec.helper.update();
        if (camRec.baseStagingPose) camRec.baseStagingPose.far = dVal;
      }
    }
    const stageCamExtra = {};
    for (const k of ['focalLengthMm', 'focusDistance', 'autoFocusTarget', 'targetObjectId', 'targetObjectName', 'targetObjectPos', 'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle', 'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset', 'color', 'near']) {
      if (camPayload[k] !== undefined && changed(k)) {
        camRec.data[k] = camPayload[k];
        stageCamExtra[k] = camPayload[k];
      }
    }
    if (Object.keys(stageCamExtra).length > 0) {
      this.sceneManager.updateCameraParams(targetCamId, stageCamExtra);
    }
    if (changed('basePose') && camPayload.basePose !== undefined) {
      camRec.basePose = camPayload.basePose ? JSON.parse(JSON.stringify(camPayload.basePose)) : null;
      camRec.data.basePose = camRec.basePose;
    }
    if (changed('motionKeyframes') && camPayload.motionKeyframes !== undefined) {
      camRec.data.motionKeyframes = camPayload.motionKeyframes ? JSON.parse(JSON.stringify(camPayload.motionKeyframes)) : null;
    }
    if (changed('bezierTrajectory') && camPayload.bezierTrajectory !== undefined) {
      camRec.data.bezierTrajectory = camPayload.bezierTrajectory ? JSON.parse(JSON.stringify(camPayload.bezierTrajectory)) : null;
      if (!camRec.data.bezierTrajectory || !camRec.data.motionKeyframes) {
        this.sceneManager.removeBezierTrajectoryCurve(targetCamId);
      } else {
        this.sceneManager.createOrUpdateBezierTrajectoryCurve(targetCamId, camRec.data.bezierTrajectory);
      }
    }
    if (changed('motionPresetName') && camPayload.motionPresetName !== undefined) {
      camRec.data.motionPresetName = camPayload.motionPresetName || 'reset';
    }
    if (changed('originalKeyframes') || changed('keyframes') || changed('isHoudiniAligned')) {
      if (camPayload.originalKeyframes) {
        camRec.data.originalKeyframes = JSON.parse(JSON.stringify(camPayload.originalKeyframes));
      } else if (camPayload.isFromCameraIn && camPayload.keyframes && (this.hasTrackVariation(camPayload.keyframes.position, 0.0005) || this.hasTrackVariation(camPayload.keyframes.rotation, 0.01))) {
        camRec.data.originalKeyframes = JSON.parse(JSON.stringify(camPayload.keyframes));
      }
      if (camPayload.keyframes) {
        camRec.data.keyframes = JSON.parse(JSON.stringify(camPayload.keyframes));
      }
    }
    if (!camRec.baseStagingPose) {
      camRec.baseStagingPose = {
        pos: [...(camRec.data.pos || [0, 1.25, 3.8])],
        rot: [...(camRec.data.rot || [-5.2, 0, 0])],
        fov: camRec.data.userFov || camRec.data.fov || 50,
        far: camRec.data.userFar !== undefined ? camRec.data.userFar : (camRec.data.far || 100)
      };
    }
    this.recomputeCameraComposite(targetCamId);
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab(targetCamId);
    }
  }

  importSceneInSnapshot(sceneDict) {
    if (!sceneDict || typeof sceneDict !== "object") return;
    this.isRestoringScene = true;
    this._isImportingSceneIn = true;
    this._hasImportedSceneInSnapshot = true;
    this._sceneInExplicitlyCleared = false;
    if (!this._lastUpstreamStateById) this._lastUpstreamStateById = new Map();
    if (this.extractUpstreamOverridesFromSceneDict) {
      this.upstreamOverrides = this.extractUpstreamOverridesFromSceneDict(sceneDict);
    }

    // 1. Studio lighting (工作室照明) is strictly local to each 3D Stage panel and never overwritten by stage_in

    // 2. Collect incoming objects & index saved camera states (qualified by rootObjectName + id)
    if (!this._savedCamerasById) this._savedCamerasById = new Map();
    const indexSavedCam = (c) => {
      if (!c || !c.id) return;
      this._savedCamerasById.set(c.id, c);
      const strippedId = String(c.id).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
      if (strippedId !== c.id) this._savedCamerasById.set(strippedId, c);
      if (c.origCameraId) this._savedCamerasById.set(c.origCameraId, c);
      if (c.rootObjectName) {
        this._savedCamerasById.set(`${c.rootObjectName}::${c.id}`, c);
        this._savedCamerasById.set(`${c.rootObjectName}::${strippedId}`, c);
        if (c.name) this._savedCamerasById.set(`${c.rootObjectName}:${c.name}`, c);
      }
    };

    const rawObjects = Array.isArray(sceneDict.objects) ? sceneDict.objects : [];
    const objects = [];
    const seenIds = new Set();
    const incomingFbxCameras = [];

    const effectiveOverrides = this.getCumulativeOverrides ? this.getCumulativeOverrides() : this.localOverrides;
    const deletedUpSet = new Set(Array.isArray(effectiveOverrides?.deletedIds) ? effectiveOverrides.deletedIds : []);
    const isDeletedLocally = (cid) => {
      if (!cid || deletedUpSet.size === 0) return false;
      if (deletedUpSet.has(cid)) return true;
      const stripped = String(cid).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
      return stripped !== cid && deletedUpSet.has(stripped);
    };

    for (const ro of rawObjects) {
      if (!ro || !ro.id || isDeletedLocally(ro.id)) continue;
      if ((ro.type === 'camera' || ro.type === 'camera_ref') && ro.isFbxImported) {
        indexSavedCam(ro);
        incomingFbxCameras.push(ro);
        continue;
      }
      if (ro.type === 'camera' || ro.type === 'camera_ref') {
        indexSavedCam(ro);
      }
      objects.push(ro);
      seenIds.add(ro.id);
    }
    if (Array.isArray(sceneDict.cameras)) {
      for (const c of sceneDict.cameras) {
        if (!c || !c.id || isDeletedLocally(c.id)) continue;
        indexSavedCam(c);
        if (c.isFbxImported) {
          incomingFbxCameras.push(c);
        } else if (!seenIds.has(c.id)) {
          objects.push(c);
          seenIds.add(c.id);
        }
      }
    }
    if (sceneDict.camera && sceneDict.camera.id) {
      indexSavedCam(sceneDict.camera);
      if (sceneDict.camera.isFbxImported) {
        incomingFbxCameras.push(sceneDict.camera);
      } else if (!seenIds.has(sceneDict.camera.id)) {
        objects.push(sceneDict.camera);
        seenIds.add(sceneDict.camera.id);
      }
    }

    const incomingIds = new Set(objects.map(o => o?.id).filter(Boolean));
    this._activeSceneInObjectIds = new Set(incomingIds);
    if (this._inFlightModelLoads) {
      for (const [k, v] of this._inFlightModelLoads.entries()) {
        if (v && v.isFromSceneIn && v.id && !incomingIds.has(v.id)) {
          this._inFlightModelLoads.delete(k);
        }
      }
    }
    if (this._pendingModelSavedStates) {
      for (const [k, v] of this._pendingModelSavedStates.entries()) {
        if (v && v.isFromSceneIn && !incomingIds.has(k)) {
          this._pendingModelSavedStates.delete(k);
        }
      }
    }
    if (this._pendingModelSavedStatesByClean) {
      for (const [k, v] of this._pendingModelSavedStatesByClean.entries()) {
        if (v && v.isFromSceneIn && v.id && !incomingIds.has(v.id)) {
          this._pendingModelSavedStatesByClean.delete(k);
          this._loadingUrls?.delete(k);
          this._pendingModelLoads?.delete(k);
        }
      }
    }

    const keptStageFbxIds = new Set();
    const markStageFbxKept = (nodeId) => {
      if (!nodeId || keptStageFbxIds.has(nodeId)) return;
      const r = this.sceneManager.sceneObjects.get(nodeId);
      if (!r) return;
      // Never shield non-FBX standalone cameras inside keptStageFbxIds
      if ((r.data?.type === 'camera' || r.data?.type === 'camera_ref') && !r.isFbxImported) {
        return;
      }
      keptStageFbxIds.add(nodeId);
      if (Array.isArray(r.childrenIds)) {
        for (const cid of r.childrenIds) markStageFbxKept(cid);
      }
    };
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (rec && rec.isFbxImported && !rec.parentId && incomingIds.has(id)) {
        markStageFbxKept(id);
      }
    }

    const upstreamLayerObjIds = new Set();
    for (const l of (this.sceneLayers || [])) {
      if (l && (l.isFromStageIn || String(l.sourcePort || '').startsWith('stage_in')) && Array.isArray(l.objectIds)) {
        for (const oid of l.objectIds) upstreamLayerObjIds.add(oid);
      }
    }

    // 3. Remove ONLY previously imported upstream objects (and their entire child hierarchies) that are NO LONGER in incomingIds!
    const toRemove = [];
    const markRemoveSubtree = (nodeId) => {
      if (!nodeId || toRemove.includes(nodeId)) return;
      toRemove.push(nodeId);
      const r = this.sceneManager.sceneObjects.get(nodeId);
      if (r && Array.isArray(r.childrenIds)) {
        for (const cid of r.childrenIds) markRemoveSubtree(cid);
      }
    };
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (id === 'grid_default' || rec?.data?.type === 'grid') continue;
      if (incomingIds.has(id) || keptStageFbxIds.has(id)) continue;
      if (rec?.data?.type === 'camera_trajectory_curve' || rec?.data?.type === 'trajectory_control_point' || rec?.data?.type === 'trajectory_tangent_handle') continue;
      const isUpObj = !!(
        rec?.isFromSceneIn ||
        rec?.data?.isFromSceneIn ||
        rec?.data?.sourcePortName?.startsWith('stage_in') ||
        String(id).startsWith('up_cam_') ||
        upstreamLayerObjIds.has(id) ||
        this._lastUpstreamStateById?.has(id)
      );
      if (!isUpObj) continue;
      if (rec?.data?.detachedFromUpstream || this.isCameraDetachedFromUpstream?.(id)) continue;
      markRemoveSubtree(id);
    }
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (id === 'grid_default' || rec?.data?.type === 'grid') continue;
      if (incomingIds.has(id) || keptStageFbxIds.has(id)) continue;
      if (rec?.parentId && (toRemove.includes(rec.parentId) || !this.sceneManager.sceneObjects.has(rec.parentId))) {
        markRemoveSubtree(id);
      }
    }
    for (const id of toRemove) {
      if (this.sceneManager.sceneObjects.has(id)) {
        this.sceneManager.deleteObject(id);
      }
      this._lastUpstreamStateById.delete(id);
      this._savedCamerasById?.delete(id);
      if (this.curveEditor && Array.isArray(this.curveEditor.tabs)) {
        this.curveEditor.tabs = this.curveEditor.tabs.filter(t => t.id !== id || t.isDefaultStageTab);
      }
    }

    // 4. First create or differentially update any Null hierarchy nodes
    for (const obj of objects) {
      if (obj && obj.type === 'null') {
        const prevUp = this._lastUpstreamStateById.get(obj.id) || null;
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          const nRec = this.sceneManager.createNullObject(obj);
          if (nRec) {
            nRec.isFromSceneIn = true;
            nRec.data.isFromSceneIn = true;
          }
        } else {
          const nRec = this.sceneManager.sceneObjects.get(obj.id);
          const changed = (k) => this._isUpstreamFieldChanged(obj, prevUp, k);
          if (nRec && nRec.mesh) {
            if (changed('pos') && obj.pos) {
              nRec.data.pos = [...obj.pos];
              nRec.mesh.position.set(obj.pos[0], obj.pos[1], obj.pos[2]);
            }
            if (changed('rot') && obj.rot) {
              nRec.data.rot = [...obj.rot];
              nRec.mesh.rotation.set(obj.rot[0] * Math.PI / 180, obj.rot[1] * Math.PI / 180, obj.rot[2] * Math.PI / 180);
            }
            if (changed('scale') && obj.scale) {
              nRec.data.scale = [...obj.scale];
              nRec.mesh.scale.set(obj.scale[0], obj.scale[1], obj.scale[2]);
            }
          }
        }
        this._lastUpstreamStateById.set(obj.id, this._extractLightweightUpstreamState(obj));
      }
    }

    // 5. Create or differentially update all objects, lights, models, and cameras from upstream 🏛️3D Stage
    for (const obj of objects) {
      if (!obj || obj.id === 'grid_default' || obj.type === 'grid' || obj.type === 'null') continue;
      if (obj.type === 'camera_trajectory_curve' || obj.type === 'trajectory_control_point' || obj.type === 'trajectory_tangent_handle') {
        continue;
      }
      if (obj.type === 'camera' || obj.type === 'camera_ref') {
        if (obj.isFbxImported) {
          incomingFbxCameras.push(obj);
          continue;
        }

        let targetCamId = obj.id;
        const isNewCam = !this.sceneManager.sceneObjects.has(targetCamId);
        let camPayload = { ...(this.mergeObjectWithLocalOverride ? this.mergeObjectWithLocalOverride(obj) : obj), isFromSceneIn: true };
        const prevUp = this._lastUpstreamStateById.get(targetCamId) || null;
        const localCamOv = this.localOverrides?.modifiedObjects?.[targetCamId] || null;
        const changed = (k) => {
          if (isNewCam) return true;
          if (localCamOv && localCamOv[k] !== undefined) return false;
          if (!prevUp) return true;
          return this._isUpstreamFieldChanged(obj, prevUp, k);
        };

        if (isNewCam) {
          this.sceneManager.createCamera(camPayload);
        }
        const camRec = this.sceneManager.sceneObjects.get(targetCamId);
        if (camRec) {
          this._applyCameraPayloadToRecord(camRec, camPayload, isNewCam, changed);
        }
        this._lastUpstreamStateById.set(targetCamId, this._extractLightweightUpstreamState(obj));
      } else if (obj.type !== 'gaussian_splat' && (obj.modelUrl || obj.modelFile)) {
        const isNewModel = !this.sceneManager.sceneObjects.has(obj.id);
        const mergedModelObj = this.mergeObjectWithLocalOverride ? this.mergeObjectWithLocalOverride(obj) : obj;
        const snapshotObj = { ...mergedModelObj, ignoreEmbeddedCameras: false, isFromSceneIn: true };
        if (!isNewModel) {
          const existingRoot = this.sceneManager.sceneObjects.get(obj.id);
          existingRoot.isFromSceneIn = true;
          if (existingRoot.data) existingRoot.data.isFromSceneIn = true;
          this.applyFbxHierarchyOverrides(existingRoot, snapshotObj);
        } else {
          this.load3DModel(obj.modelUrl || obj.modelFile, obj.fileName || obj.name, snapshotObj);
        }
        this._lastUpstreamStateById.set(obj.id, this._extractLightweightUpstreamState(obj));
      } else if (obj.type === 'particles') {
        this.createParticlesObject?.(obj);
      } else if (obj.type === 'scene_module') {
        this.createSceneModuleObject?.(obj);
      } else if (['actor', 'custom_mesh', 'cube', 'plane', 'sphere', 'cylinder', 'triangle'].includes(obj.type) || obj.actorType || (obj.isProceduralBlockout && obj.blockoutType)) {
        const prevUp = this._lastUpstreamStateById.get(obj.id) || null;
        this._instantiateOrUpdateMeshEntity(obj, true, prevUp);
        this._lastUpstreamStateById.set(obj.id, this._extractLightweightUpstreamState(obj));
      } else if (obj.type === 'camera_bg') {
        const prevUp = this._lastUpstreamStateById.get(obj.id) || null;
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          const r = this.sceneManager.createCameraBackgroundPlane(obj);
          if (r) { r.isFromSceneIn = true; r.data.isFromSceneIn = true; }
          if (obj.imageUrl) {
            this.sceneManager.setCameraBackgroundTexture(obj.id, obj.imageUrl, obj.fileName);
          }
        } else if (!prevUp || JSON.stringify(obj) !== JSON.stringify(prevUp)) {
          this.sceneManager.updateCameraBackgroundParams(obj.id, obj);
        }
        this._lastUpstreamStateById.set(obj.id, this._extractLightweightUpstreamState(obj));
      } else if (obj.type === 'gaussian_splat') {
        const prevUp = this._lastUpstreamStateById.get(obj.id) || null;
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          if (obj.modelUrl || obj.modelFile) {
            this.load3DModel(obj.modelUrl || obj.modelFile, obj.fileName || obj.name, { ...obj, isFromSceneIn: true });
          } else {
            const r = this.sceneManager.createGaussianSplatObject(null, obj);
            if (r) { r.isFromSceneIn = true; r.data.isFromSceneIn = true; }
          }
        } else if (!prevUp || JSON.stringify(obj) !== JSON.stringify(prevUp)) {
          this.sceneManager.updateGaussianSplatParams?.(obj.id, obj);
        }
        this._lastUpstreamStateById.set(obj.id, this._extractLightweightUpstreamState(obj));
      } else if (obj.type === 'light') {
        const prevUp = this._lastUpstreamStateById.get(obj.id) || null;
        const isNewLight = !this.sceneManager.sceneObjects.has(obj.id);
        if (isNewLight) {
          const effLight = this.mergeObjectWithLocalOverride ? this.mergeObjectWithLocalOverride(obj) : obj;
          const r = this.sceneManager.createLight({ ...effLight, isFromSceneIn: true });
          if (r) {
            r.isFromSceneIn = true;
            r.data.isFromSceneIn = true;
            if (obj.sourcePortName) r.data.sourcePortName = obj.sourcePortName;
          }
        } else {
          const lRec = this.sceneManager.sceneObjects.get(obj.id);
          const localLightOv = this.localOverrides?.modifiedObjects?.[obj.id] || null;
          const changed = (k) => {
            if (localLightOv && localLightOv[k] !== undefined) return false;
            if (!prevUp) return true;
            return this._isUpstreamFieldChanged(obj, prevUp, k);
          };
          if (lRec) {
            lRec.isFromSceneIn = true;
            if (lRec.data) {
              lRec.data.isFromSceneIn = true;
              if (obj.sourcePortName) lRec.data.sourcePortName = obj.sourcePortName;
            }
            if (changed('pos') && obj.pos && lRec.mesh) {
              lRec.data.pos = [...obj.pos];
              lRec.mesh.position.set(obj.pos[0], obj.pos[1], obj.pos[2]);
            }
            if (changed('rot') && obj.rot && lRec.mesh) {
              lRec.data.rot = [...obj.rot];
              lRec.mesh.rotation.set(obj.rot[0] * Math.PI / 180, obj.rot[1] * Math.PI / 180, obj.rot[2] * Math.PI / 180);
            }
            const lightPatch = {};
            for (const lk of ['enabled', 'intensity', 'color', 'angle', 'penumbra', 'distance', 'decay', 'castShadow']) {
              if (obj[lk] !== undefined && changed(lk)) lightPatch[lk] = obj[lk];
            }
            if (Object.keys(lightPatch).length > 0) {
              this.sceneManager.updateLightParams(obj.id, lightPatch);
            }
          }
        }
        this._lastUpstreamStateById.set(obj.id, this._extractLightweightUpstreamState(obj));
      }
    }

    // 5B. Differentially sync any already-loaded FBX embedded cameras (qualified by rootObjectName + id)
    if (incomingFbxCameras.length > 0) {
      const seenFbxCams = new Set();
      for (const fbxCam of incomingFbxCameras) {
        if (!fbxCam || !fbxCam.id) continue;
        const cKey = `${fbxCam.rootObjectName || ''}::${fbxCam.id}`;
        if (seenFbxCams.has(cKey)) continue;
        seenFbxCams.add(cKey);
        const cRec = this.sceneManager.resolveCameraRecordBySpec(fbxCam);
        if (!cRec || !cRec.data) continue;
        const targetCamId = cRec.data.id;
        const prevUp = this._lastUpstreamStateById.get(targetCamId) || null;
        const localFbxCamOv = this.localOverrides?.modifiedObjects?.[targetCamId] || null;
        const changed = (k) => {
          if (localFbxCamOv && localFbxCamOv[k] !== undefined) return false;
          if (!prevUp) return true;
          return this._isUpstreamFieldChanged(fbxCam, prevUp, k);
        };
        this._applyCameraPayloadToRecord(cRec, { ...fbxCam, id: targetCamId, isFromSceneIn: true }, false, changed);
        this._lastUpstreamStateById.set(targetCamId, this._extractLightweightUpstreamState(fbxCam));
      }
    }

    this.applyLocalOverridesToScene?.();

    // 6. Sync upstream Camera Shots (including their embedded Camera Control data) as gray selectable read-only tracks in Downstream
    if (Array.isArray(sceneDict.camera_shots)) {
      this._syncUpstreamCameraShots(sceneDict.camera_shots);
    }
    if (Array.isArray(sceneDict.connected_ports)) {
      this.syncStagePortLayers?.(sceneDict.connected_ports);
    }

    if (this.sceneManager.selectedObjectId && !this.sceneManager.sceneObjects.has(this.sceneManager.selectedObjectId)) {
      this.sceneManager.selectedObjectId = null;
      this.gizmoManager?.detach?.();
    }
    if (Array.isArray(this.sceneManager.paneCameraIds)) {
      for (let i = 0; i < this.sceneManager.paneCameraIds.length; i++) {
        const pcid = this.sceneManager.paneCameraIds[i];
        if (pcid && !this.sceneManager.sceneObjects.has(pcid)) {
          this.sceneManager.paneCameraIds[i] = null;
          if (Array.isArray(this.sceneManager.paneShotNames)) this.sceneManager.paneShotNames[i] = null;
          if (Array.isArray(this.sceneManager.paneShotIds)) this.sceneManager.paneShotIds[i] = null;
        }
      }
    }
    const remainingCamsAfterImport = this.sceneManager.getCameras();
    if (remainingCamsAfterImport.length === 0) {
      this.sceneManager.activeCameraId = null;
      this.sceneManager.lastSelectedCameraId = null;
      if (Array.isArray(this.sceneManager.paneCameraIds)) this.sceneManager.paneCameraIds = [null, null, null, null];
      if (Array.isArray(this.sceneManager.paneShotNames)) this.sceneManager.paneShotNames = [null, null, null, null];
      if (Array.isArray(this.sceneManager.paneShotIds)) this.sceneManager.paneShotIds = [null, null, null, null];
      this.setCameraViewMode('orbit');
      this.syncViewportLayoutUI();
    } else if (!this.sceneManager.activeCameraId || !this.sceneManager.sceneObjects.has(this.sceneManager.activeCameraId)) {
      this.setActiveCamera(remainingCamsAfterImport[0].data.id, false);
    }

    this.sceneManager.sweepOrphanedSceneObjects?.();
    this.sceneManager.applyStudioLightingToScene?.();
    this.sceneManager.applyViewportWireframeState?.();
    this.updateOutliner();
    this.updateInspector();
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab();
      this.curveEditor.renderTabs?.();
      this.curveEditor.draw();
    }
    this.updateDirectorHudOverlay();
    this.sceneManager.render();
    this._isImportingSceneIn = false;
    this.isRestoringScene = false;
    this.notifyChange({ isCascadeSync: true, suppressUndo: true });
  }

  loadSceneData(sceneDict, isExternalSceneIn = false, isInPlaceUndoRedo = false) {
    if (!sceneDict || typeof sceneDict !== "object") return;
    this._sanitizeLoadedSceneDict(sceneDict);
    this.isRestoringScene = true;
    this._sceneInExplicitlyCleared = false;
    this._hasUserInteractedSinceRestore = false;
    this.initLocalOverrides(
      sceneDict.local_overrides || null,
      sceneDict.upstream_overrides || sceneDict.cumulative_overrides || null
    );
    const aliveSavedIds = new Set();
    if (Array.isArray(sceneDict.objects)) {
      for (const o of sceneDict.objects) {
        if (o && o.id) aliveSavedIds.add(o.id);
      }
    }
    if (Array.isArray(sceneDict.cameras)) {
      for (const c of sceneDict.cameras) {
        if (c && c.id) aliveSavedIds.add(c.id);
      }
    }
    if (sceneDict.camera && sceneDict.camera.id) {
      aliveSavedIds.add(sceneDict.camera.id);
    }
    if (aliveSavedIds.size > 0) {
      if (this.localOverrides && Array.isArray(this.localOverrides.deletedIds)) {
        this.localOverrides.deletedIds = this.localOverrides.deletedIds.filter(id => !aliveSavedIds.has(id));
      }
      if (this.upstreamOverrides && Array.isArray(this.upstreamOverrides.deletedIds)) {
        this.upstreamOverrides.deletedIds = this.upstreamOverrides.deletedIds.filter(id => !aliveSavedIds.has(id));
      }
    }
    if (Array.isArray(sceneDict.objects) && sceneDict.objects.some(o => o && o.isFromSceneIn)) {
      this._hasImportedSceneInSnapshot = true;
    }

    // S1 (0.8.2): keep the project link (meta.rtvp_project = {file, revision}) so exports carry it back
    this._projectLink = (sceneDict.meta && sceneDict.meta.rtvp_project && sceneDict.meta.rtvp_project.file)
      ? { file: String(sceneDict.meta.rtvp_project.file), revision: parseInt(sceneDict.meta.rtvp_project.revision, 10) || 0,
          ...(sceneDict.meta.rtvp_project.dir ? { dir: String(sceneDict.meta.rtvp_project.dir) } : {}) }  // 0.9.0 dir: the project folder
      : null;

    // Restore meta settings (total_frames, fps, target_resolution)
    if (sceneDict.meta) {
      const mStart = sceneDict.meta.start !== undefined ? sceneDict.meta.start : (sceneDict.meta.start_frame || 0);
      const mEnd = sceneDict.meta.end || sceneDict.meta.end_frame || sceneDict.meta.total_frames;
      if (mEnd) {
        this.setTotalFrames(mEnd, sceneDict.meta.fps, true, mStart);
      }
      // The scene's own frame size (the camera resolution). setResolution, not just the field: the camera aspect, the
      // director camera and the header badge follow it. ComfyUI without an upstream time date sends no
      // UPDATE_ASPECT_RATIO afterwards, so this is the only place its cameras get the size.
      const tr = sceneDict.meta.target_resolution || {};
      const rw = parseInt(tr.width || sceneDict.meta.width, 10);
      const rh = parseInt(tr.height || sceneDict.meta.height, 10);
      if (rw > 0 && rh > 0) this.setResolution(rw, rh);
    }

    this._cameraInSnapshotDeleted = !!sceneDict.camera_in_deleted;

    // Restore override setting
    // Note: Asset Library (3D 资产库) is completely independent of scene import/export (scene_in / scene_out)
    // so loading or syncing scene data never overwrites or breaks the Asset Library panel!

    const rawJsonStr = JSON.stringify(sceneDict);
    if (!isInPlaceUndoRedo && this._lastRestoredJson === rawJsonStr) {
      this.isRestoringScene = false;
      return;
    }
    this._lastRestoredJson = rawJsonStr;

    const incomingObjs = Array.isArray(sceneDict.objects) ? sceneDict.objects : [];
    const incomingTopIds = new Set(incomingObjs.map(o => o?.id).filter(Boolean));
    if (Array.isArray(sceneDict.cameras)) {
      for (const c of sceneDict.cameras) {
        if (c && c.id) incomingTopIds.add(c.id);
      }
    }

    // Identify already-loaded 3D FBX/GLTF hierarchies that still exist in incomingObjs so Undo/Redo updates them in-place without re-downloading!
    const keptFbxTreeIds = new Set();
    const markSubtreeKept = (nodeId) => {
      if (!nodeId || keptFbxTreeIds.has(nodeId)) return;
      keptFbxTreeIds.add(nodeId);
      const r = this.sceneManager.sceneObjects.get(nodeId);
      if (r && Array.isArray(r.childrenIds)) {
        for (const cid of r.childrenIds) markSubtreeKept(cid);
      }
    };
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (rec && rec.isFbxImported && !rec.parentId && incomingTopIds.has(id)) {
        markSubtreeKept(id);
      }
    }

    this._defaultCamDeleted = !!sceneDict.default_cam_deleted;

    // Clean up objects that are not in keptFbxTreeIds (or removed during Undo/Redo)
    const toRemove = [];
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (id === 'grid_default') continue;
      if (id === 'director_cam_1' && incomingTopIds.has('director_cam_1')) continue;
      if (rec?.isFromCameraIn && incomingTopIds.has(id)) continue;
      if (keptFbxTreeIds.has(id)) continue;
      if (isInPlaceUndoRedo && incomingTopIds.has(id)) continue;
      toRemove.push(id);
    }
    for (const id of toRemove) {
      this.sceneManager.deleteObject(id);
    }

    const objects = sceneDict.objects || [];
    let activeCamId = sceneDict.active_camera_id || (sceneDict.camera && sceneDict.camera.id);
    if (!activeCamId && Array.isArray(sceneDict.cameras)) {
      const actCamEntry = sceneDict.cameras.find(c => c && c.is_active);
      if (actCamEntry) activeCamId = actCamEntry.id;
    }
    if (isExternalSceneIn && this._userExplicitActiveCameraId && this.sceneManager.sceneObjects.has(this._userExplicitActiveCameraId)) {
      activeCamId = this._userExplicitActiveCameraId;
    }
    this._desiredActiveCameraId = activeCamId || null;

    // Index all saved camera states (including child FBX cameras) so async model loads can restore them
    this._savedCamerasById = new Map();
    if (Array.isArray(sceneDict.cameras)) {
      for (const c of sceneDict.cameras) {
        if (c && c.id) this._savedCamerasById.set(c.id, c);
      }
    }
    if (sceneDict.camera && sceneDict.camera.id) {
      this._savedCamerasById.set(sceneDict.camera.id, sceneDict.camera);
    }
    for (const obj of objects) {
      if (obj && (obj.type === "camera" || obj.type === "camera_ref") && obj.id) {
        this._savedCamerasById.set(obj.id, obj);
      }
    }

    this._pendingModelLoads = new Map();
    this._failedModelLoads = new Map();  // a new scene load retries previously failed assets
    if (!this._pendingModelSavedStates) this._pendingModelSavedStates = new Map();
    if (!this._pendingModelSavedStatesByClean) this._pendingModelSavedStatesByClean = new Map();
    for (const obj of objects) {
      if (obj && (obj.modelUrl || obj.modelFile) && !this.sceneManager.sceneObjects.has(obj.id)) {
        const mergedObj = this.mergeObjectWithLocalOverride ? this.mergeObjectWithLocalOverride(obj) : obj;
        const base = this.cleanBaseName(mergedObj.modelFile || mergedObj.modelUrl || mergedObj.fileName || mergedObj.name);
        if (base) {
          this._pendingModelLoads.set(base, !!mergedObj.isExternalConnected);
          this._pendingModelSavedStatesByClean.set(base, JSON.parse(JSON.stringify(mergedObj)));
        }
        if (mergedObj.id) {
          this._pendingModelSavedStates.set(mergedObj.id, JSON.parse(JSON.stringify(mergedObj)));
        }
      }
    }

    // First create any "null" hierarchy objects so child nodes or cameras can parent to them
    const nullIds = new Set();
    for (const obj of objects) {
      if (obj && obj.type === "null") {
        const nRec = this.sceneManager.createNullObject(obj);
        if (nRec) {
          nRec.isFromCameraIn = !!(obj.isFromCameraIn || String(obj.id).startsWith("null_parent_") || String(obj.id).startsWith("null_cam_in_"));
          nRec.data.isFromCameraIn = nRec.isFromCameraIn;
          nRec.isFromSceneIn = !!obj.isFromSceneIn;
          nRec.data.isFromSceneIn = nRec.isFromSceneIn;
          if (obj.sourcePortName) nRec.data.sourcePortName = obj.sourcePortName;
          nullIds.add(obj.id);
        }
      }
    }

    // Also restore any non-FBX cameras (including camera_in cameras parented under Null nodes!) from sceneDict.cameras / sceneDict.camera
    const allObjectsToRestore = [...objects];
    const objIds = new Set(objects.map(o => o?.id).filter(Boolean));
    const candidateCams = [];
    if (Array.isArray(sceneDict.cameras)) candidateCams.push(...sceneDict.cameras);
    if (sceneDict.camera && typeof sceneDict.camera === "object") candidateCams.push(sceneDict.camera);
    for (const c of candidateCams) {
      if (!c || !c.id || objIds.has(c.id)) continue;
      const isCamIn = !!(c.isFromCameraIn || String(c.id).startsWith("cam_in_") || c.id === "camera_in_director_cam");
      const hasNullParent = !!(c.parentId && (nullIds.has(c.parentId) || String(c.parentId).startsWith("null_")));
      if (!c.parentId || isCamIn || hasNullParent) {
        allObjectsToRestore.push(c);
        objIds.add(c.id);
      }
    }

    for (const obj of allObjectsToRestore) {
      if (!obj || obj.id === "grid_default" || obj.type === "grid" || obj.type === "null") continue;
      if (obj.type === "camera_trajectory_curve" || obj.type === "trajectory_control_point" || obj.type === "trajectory_tangent_handle") continue;

      if (obj.type === "camera" || obj.type === "camera_ref") {
        // Reconstruct parent_hierarchy Null nodes if attached to this camera and not yet created
        if (Array.isArray(obj.parent_hierarchy) && obj.parent_hierarchy.length > 0 && !this.sceneManager.sceneObjects.has(obj.parentId)) {
          let lastNullId = null;
          for (let i = 0; i < obj.parent_hierarchy.length; i++) {
            const pNode = obj.parent_hierarchy[i];
            if (!pNode) continue;
            const nId = pNode.id || `null_cam_in_${i}`;
            const nRec = this.sceneManager.createNullObject({
              id: nId,
              name: pNode.name || `Null_${i + 1}`,
              pos: pNode.pos || [0, 0, 0],
              rot: pNode.rot || [0, 0, 0],
              scale: pNode.scale || [1, 1, 1],
              rotationOrder: pNode.rotationOrder || "XYZ",
              parentId: lastNullId,
              keyframes: pNode.keyframes || {},
              originalKeyframes: pNode.originalKeyframes || null
            });
            if (nRec) {
              nRec.isFromCameraIn = true;
              nRec.data.isFromCameraIn = true;
              lastNullId = nRec.data.id;
            }
          }
          if (lastNullId && !obj.parentId) {
            obj.parentId = lastNullId;
          }
        }
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          this.sceneManager.createCamera(obj);
        }
        const existing = this.sceneManager.sceneObjects.get(obj.id);
        if (existing) {
          existing.isFromCameraIn = !!(obj.isFromCameraIn || String(obj.id).startsWith('cam_in_') || obj.id === 'camera_in_director_cam');
          existing.data.isFromCameraIn = existing.isFromCameraIn;
          existing.isFromSceneIn = !!(obj.isFromSceneIn || String(obj.id).startsWith('up_cam_'));
          existing.data.isFromSceneIn = existing.isFromSceneIn;
          if (obj.parentId && this.sceneManager.sceneObjects.has(obj.parentId)) {
            const parentRec = this.sceneManager.sceneObjects.get(obj.parentId);
            if (parentRec && parentRec.mesh && existing.mesh && existing.mesh.parent !== parentRec.mesh) {
              parentRec.mesh.add(existing.mesh);
              existing.parentId = obj.parentId;
              existing.data.parentId = obj.parentId;
              parentRec.childrenIds = parentRec.childrenIds || [];
              if (!parentRec.childrenIds.includes(obj.id)) parentRec.childrenIds.push(obj.id);
            }
          }
          if (obj.fbxBakedKeyframes) {
            existing.data.fbxBakedKeyframes = JSON.parse(JSON.stringify(obj.fbxBakedKeyframes));
          }
          if (obj.userOffsetKeyframes) {
            existing.data.userOffsetKeyframes = JSON.parse(JSON.stringify(obj.userOffsetKeyframes));
          }
          existing.data.originalKeyframes = obj.originalKeyframes ? JSON.parse(JSON.stringify(obj.originalKeyframes)) : null;
          if (existing.data.originalKeyframes && !this.hasTrackVariation(existing.data.originalKeyframes.fov, 0.01)) {
            existing.data.originalKeyframes.fov = [];
          }
          existing.data.keyframes = obj.keyframes ? JSON.parse(JSON.stringify(obj.keyframes)) : {};
          existing.data.motionKeyframes = obj.motionKeyframes ? JSON.parse(JSON.stringify(obj.motionKeyframes)) : null;
          existing.data.bezierTrajectory = obj.bezierTrajectory ? JSON.parse(JSON.stringify(obj.bezierTrajectory)) : null;
          if (obj.pathCurveId) existing.data.pathCurveId = obj.pathCurveId;
          else if (existing.data.bezierTrajectory?.curveId) existing.data.pathCurveId = existing.data.bezierTrajectory.curveId;
          const hasExplicitPathCurves = Array.isArray(sceneDict.path_curves) && sceneDict.path_curves.length > 0;
          if (!hasExplicitPathCurves) {
            if (!existing.data.bezierTrajectory || !existing.data.motionKeyframes) {
              this.sceneManager.removeBezierTrajectoryCurve(obj.id);
            } else {
              const cid = existing.data.pathCurveId || existing.data.bezierTrajectory.curveId || obj.id;
              this.sceneManager.createOrUpdateBezierTrajectoryCurve(cid, existing.data.bezierTrajectory);
            }
          }
          existing.data.motionPresetName = obj.motionPresetName || 'reset';
          existing.data.controlData = obj.controlData ? JSON.parse(JSON.stringify(obj.controlData)) : null;
          if (obj.basePose !== undefined) {
            existing.basePose = obj.basePose;
            existing.data.basePose = obj.basePose;
          }
          if (obj.pos) {
            existing.data.pos = [...obj.pos];
            existing.mesh.position.set(obj.pos[0], obj.pos[1], obj.pos[2]);
          }
          if (obj.rot) {
            existing.data.rot = [...obj.rot];
            existing.mesh.rotation.set(obj.rot[0] * Math.PI / 180, obj.rot[1] * Math.PI / 180, obj.rot[2] * Math.PI / 180);
          }
          if (Array.isArray(obj.scale) && obj.scale.length >= 3) {
            existing.data.scale = [...obj.scale];
            existing.mesh.scale.set(obj.scale[0], obj.scale[1], obj.scale[2]);
          }
          if (obj.fov) {
            existing.data.fov = obj.fov;
            existing.data.userFov = obj.fov;
            existing.mesh.fov = obj.fov;
            existing.mesh.updateProjectionMatrix();
          }
          if (obj.far !== undefined || obj.depth !== undefined || obj.userFar !== undefined) {
            const dVal = obj.userFar !== undefined ? obj.userFar : (obj.far !== undefined ? obj.far : obj.depth);
            existing.data.far = dVal;
            existing.data.userFar = dVal;
            existing.data.depth = dVal;
            existing.mesh.far = dVal;
            existing.mesh.updateProjectionMatrix();
            if (existing.helper) existing.helper.update();
          }
          const camExtra = {};
          for (const k of ['focalLengthMm', 'focusDistance', 'autoFocusTarget', 'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle', 'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset']) {
            if (obj[k] !== undefined) {
              existing.data[k] = obj[k];
              camExtra[k] = obj[k];
            }
          }
          if (Object.keys(camExtra).length > 0) {
            this.sceneManager.updateCameraParams(obj.id, camExtra);
          }
          if (obj.color) {
            this.sceneManager.setObjectColor(obj.id, obj.color, true);
          }
          existing.baseStagingPose = {
            pos: [...(existing.data.pos || [0, 1.25, 3.8])],
            rot: [...(existing.data.rot || [-5.2, 0, 0])],
            fov: existing.data.userFov || existing.data.fov || 50,
            far: existing.data.userFar !== undefined ? existing.data.userFar : (existing.data.far || 100)
          };
          this.recomputeCameraComposite(obj.id);
        }
      } else if (obj.type !== "gaussian_splat" && (obj.modelUrl || obj.modelFile)) {
        const mergedModel = this.mergeObjectWithLocalOverride ? this.mergeObjectWithLocalOverride(obj) : obj;
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          this.load3DModel(mergedModel.modelUrl || mergedModel.modelFile, mergedModel.fileName || mergedModel.name, mergedModel);
        } else {
          const existing = this.sceneManager.sceneObjects.get(obj.id);
          if (existing) {
            const hasUserXform = !!obj.userTransformedGroup;
            existing.data.userTransformedGroup = hasUserXform;
            if (obj.pos && (!obj.ignoreEmbeddedCameras || hasUserXform)) {
              existing.data.pos = [...obj.pos];
              if (existing.mesh) existing.mesh.position.set(obj.pos[0], obj.pos[1], obj.pos[2]);
            } else if (obj.ignoreEmbeddedCameras && !hasUserXform) {
              existing.data.pos = [0, 0, 0];
              if (existing.mesh) existing.mesh.position.set(0, 0, 0);
            }
            if (obj.rot && (!obj.ignoreEmbeddedCameras || hasUserXform)) {
              existing.data.rot = [...obj.rot];
              if (existing.mesh) existing.mesh.rotation.set(obj.rot[0] * Math.PI / 180, obj.rot[1] * Math.PI / 180, obj.rot[2] * Math.PI / 180);
            } else if (obj.ignoreEmbeddedCameras && !hasUserXform) {
              existing.data.rot = [0, 0, 0];
              if (existing.mesh) existing.mesh.rotation.set(0, 0, 0);
            }
            if (obj.scale) {
              existing.data.scale = [...obj.scale];
              if (existing.mesh) existing.mesh.scale.set(obj.scale[0], obj.scale[1], obj.scale[2]);
            }
            if (obj.keyframes) {
              existing.data.keyframes = JSON.parse(JSON.stringify(obj.keyframes));
            }
            if (obj.animSpeed !== undefined) {
              existing.animSpeed = parseFloat(obj.animSpeed);
              existing.data.animSpeed = existing.animSpeed;
              if (existing.actions) {
                for (const act of existing.actions) act.timeScale = existing.animSpeed;
              }
            }
            if (obj.activeClipIndex !== undefined) {
              this.setActiveModelClip(obj.id, obj.activeClipIndex);
            }
            if (obj.freezeFirstFrame !== undefined) {
              existing.freezeFirstFrame = !!obj.freezeFirstFrame;
              existing.data.freezeFirstFrame = existing.freezeFirstFrame;
            }
            if (obj.isBakedStaticPose !== undefined) {
              existing.isBakedStaticPose = !!obj.isBakedStaticPose;
              existing.data.isBakedStaticPose = existing.isBakedStaticPose;
            }
            if (obj.bakedBonePositions) {
              existing.bakedBonePositions = JSON.parse(JSON.stringify(obj.bakedBonePositions));
              existing.data.bakedBonePositions = JSON.parse(JSON.stringify(obj.bakedBonePositions));
            }
            if (obj.bakedBoneRotations) {
              existing.bakedBoneRotations = JSON.parse(JSON.stringify(obj.bakedBoneRotations));
              existing.data.bakedBoneRotations = JSON.parse(JSON.stringify(obj.bakedBoneRotations));
              this.applySavedBoneRotations(existing);
            }
            if (obj.overrideHierarchyColor !== undefined) {
              existing.data.overrideHierarchyColor = !!obj.overrideHierarchyColor;
            }
            this.applyFbxHierarchyOverrides(existing, obj);
            if (obj.color && (obj.hasCustomColor || obj.overrideHierarchyColor)) {
              this.sceneManager.setObjectColor(obj.id, obj.color, true);
            }
          }
        }
      } else if (obj.type === 'particles') {
        this.createParticlesObject?.(obj);
      } else if (obj.type === 'scene_module') {
        this.createSceneModuleObject?.(obj);
      } else if (['actor', 'custom_mesh', 'cube', 'plane', 'sphere', 'cylinder', 'triangle'].includes(obj.type) || obj.actorType || (obj.isProceduralBlockout && obj.blockoutType)) {
        this._instantiateOrUpdateMeshEntity(obj, !!obj.isFromSceneIn);
      } else if (obj.type === "camera_bg") {
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          this.sceneManager.createCameraBackgroundPlane(obj);
        } else {
          this.sceneManager.updateCameraBackgroundParams(obj.id, obj);
          if (obj.imageUrl) {
            this.sceneManager.setCameraBackgroundTexture(obj.id, obj.imageUrl, obj.fileName);
          }
        }
        const bgRec = this.sceneManager.sceneObjects.get(obj.id);
        if (bgRec && obj.isFromSceneIn) {
          bgRec.isFromSceneIn = true;
          if (bgRec.data) {
            bgRec.data.isFromSceneIn = true;
            if (obj.sourcePortName) bgRec.data.sourcePortName = obj.sourcePortName;
          }
        }
      } else if (obj.type === "gaussian_splat") {
        if (obj.modelUrl || obj.modelFile) {
          if (!this.sceneManager.sceneObjects.has(obj.id)) {
            this.load3DModel(obj.modelUrl || obj.modelFile, obj.fileName || obj.name, obj);
          } else {
            this.sceneManager.updateGaussianSplatParams(obj.id, obj);
          }
        } else if (!this.sceneManager.sceneObjects.has(obj.id)) {
          this.sceneManager.createGaussianSplatObject(null, obj);
        }
        const gsRec = this.sceneManager.sceneObjects.get(obj.id);
        if (gsRec && obj.isFromSceneIn) {
          gsRec.isFromSceneIn = true;
          if (gsRec.data) {
            gsRec.data.isFromSceneIn = true;
            if (obj.sourcePortName) gsRec.data.sourcePortName = obj.sourcePortName;
          }
        }
      } else if (obj.type === "light") {
        if (!this.sceneManager.sceneObjects.has(obj.id)) {
          this.sceneManager.createLight(obj);
        }
        const existing = this.sceneManager.sceneObjects.get(obj.id);
        if (existing) {
          if (obj.isFromSceneIn) {
            existing.isFromSceneIn = true;
            if (existing.data) {
              existing.data.isFromSceneIn = true;
              if (obj.sourcePortName) existing.data.sourcePortName = obj.sourcePortName;
            }
          }
          if (obj.color) this.sceneManager.updateLightParams(obj.id, { color: obj.color });
          if (obj.intensity !== undefined) this.sceneManager.updateLightParams(obj.id, { intensity: obj.intensity });
          if (obj.pos) existing.mesh.position.set(obj.pos[0], obj.pos[1], obj.pos[2]);
          if (obj.rot) existing.mesh.rotation.set(obj.rot[0] * Math.PI / 180, obj.rot[1] * Math.PI / 180, obj.rot[2] * Math.PI / 180);
        }
      }
    }

    const remainingCams = this.sceneManager.getCameras();
    const activeCam = (activeCamId && this.sceneManager.sceneObjects.has(activeCamId))
      ? activeCamId
      : (remainingCams.length > 0 ? remainingCams[0].data.id : null);
    if (activeCam && this.sceneManager.sceneObjects.has(activeCam)) {
      this.setActiveCamera(activeCam);
    } else if (remainingCams.length === 0) {
      this.sceneManager.activeCameraId = null;
    }

    // Restore orbit camera state if saved
    if (sceneDict.orbit_camera && this.sceneManager.orbitCamera) {
      const oc = sceneDict.orbit_camera;
      if (oc.pos) this.sceneManager.orbitCamera.position.set(oc.pos[0], oc.pos[1], oc.pos[2]);
      if (oc.rot) this.sceneManager.orbitCamera.rotation.set(oc.rot[0] * Math.PI / 180, oc.rot[1] * Math.PI / 180, oc.rot[2] * Math.PI / 180);
      if (oc.fov) {
        this.sceneManager.orbitCamera.fov = oc.fov;
        this.sceneManager.orbitCamera.updateProjectionMatrix();
      }
      if (oc.target && this.sceneManager.cameraController?.target) {
        this.sceneManager.cameraController.target.set(oc.target[0], oc.target[1], oc.target[2]);
        this.sceneManager.orbitCamera.lookAt(this.sceneManager.cameraController.target);
      }
    }

    // Restore timeline current frame
    if (sceneDict.current_frame !== undefined) {
      this.engine.setFrame(parseInt(sceneDict.current_frame, 10) || 0);
    }

    if (sceneDict.director_camera_locked !== undefined) {
      this.setDirectorCameraLocked(!!sceneDict.director_camera_locked);
    }
    // 0.8.2: scene environment (absent = studio look, exactly as before)
    this._envCustom = sceneDict.environment_custom || null;  // 0.8.8 (setEnvironment replaces it when the scene's own is custom)
    this.setEnvironment?.(sceneDict.environment || null, { silent: true });
    // 0.8.3: render profile (lighting model, three.js build, default final quality); absent = the stage as before
    this.setRenderProfile?.(sceneDict.render_profile || null, { silent: true });
    this._audioTracks = Array.isArray(sceneDict.audio_tracks) ? sceneDict.audio_tracks : [];  // 0.8.7 set_audio
    if (this.workspaceRoleMode === 'director' && !this._hasImportedSceneInSnapshot && !objects.some(o => o && o.isFromSceneIn)) {
      this.setStudioLightingState(false, 0.5);
    } else if (sceneDict.studio_lighting_enabled !== undefined || sceneDict.studio_lighting_intensity !== undefined) {
      const en = sceneDict.studio_lighting_enabled !== undefined ? !!sceneDict.studio_lighting_enabled : this.sceneManager.studioLightingEnabled;
      const inten = sceneDict.studio_lighting_intensity !== undefined ? sceneDict.studio_lighting_intensity : 0.5;
      this.setStudioLightingState(en, inten);
    }
    for (const obj of objects) {
      if (obj && obj.id && obj.overrideHierarchyColor !== undefined) {
        const r = this.sceneManager.sceneObjects.get(obj.id);
        if (r && r.data) {
          r.data.overrideHierarchyColor = !!obj.overrideHierarchyColor;
          if (obj.color) r.data.color = obj.color;
          if (obj.hasCustomColor !== undefined) r.data.hasCustomColor = !!obj.hasCustomColor;
          if (r.data.overrideHierarchyColor && r.data.color) {
            r.data.hasCustomColor = true;
            this.sceneManager.setObjectColor(obj.id, r.data.color, true);
          }
        }
      }
    }
    // 0.8.2: object material presets (web/js/materials.js) — absent = the material the object was created with
    for (const obj of objects) {
      if (obj && obj.id && obj.material) this.setObjectMaterial?.(obj.id, obj.material, { silent: true });
      // S2 (0.8.2): keep the bake marker (rt_vp/bake.py) — creators only copy the fields they know
      if (obj && obj.id && obj.baked && typeof obj.baked === 'object') {
        const bRec = this.sceneManager.sceneObjects.get(obj.id);
        if (bRec?.data) bRec.data.baked = JSON.parse(JSON.stringify(obj.baked));
      }
    }
    if (!this._isHeadlessStage?.()) this.restoreReferenceOverlay?.(sceneDict.reference_image || null);
    if (sceneDict.viewport_fx && typeof sceneDict.viewport_fx === 'object' && !this._isHeadlessStage?.()) {
      this.setViewportFx?.(sceneDict.viewport_fx, { silent: true }).catch?.(() => {});
    }
    if (sceneDict.user_hide_helpers !== undefined) {
      this.sceneManager.toggleUserHideHelpers(!!sceneDict.user_hide_helpers);
      const hideBtn = document.getElementById('btn-hide-helpers');
      if (hideBtn) hideBtn.classList.toggle('active', !!this.sceneManager.userHideHelpers);
    }
    if (!isInPlaceUndoRedo) this.setViewportDisplayMode('shaded');  // undo / redo keep the view
    // Restore lastSelectedCameraId (used by 🏛️3D Stage camera viewport resolution priority)
    if (sceneDict.last_selected_camera_id !== undefined) {
      this.sceneManager.lastSelectedCameraId = sceneDict.last_selected_camera_id || null;
    }
    // Restore cardinal orthographic camera pan/zoom states (Top, Bottom, Left, Right)
    if (sceneDict.cardinal_state && typeof sceneDict.cardinal_state === 'object' && this.sceneManager.cardinalState) {
      for (const [k, st] of Object.entries(sceneDict.cardinal_state)) {
        if (st && this.sceneManager.cardinalState[k]) {
          if (Array.isArray(st.target) && st.target.length >= 3) {
            this.sceneManager.cardinalState[k].target.set(st.target[0], st.target[1], st.target[2]);
          }
          if (typeof st.dist === 'number' && st.dist > 0) {
            this.sceneManager.cardinalState[k].dist = st.dist;
          }
        }
      }
      this.sceneManager.updateCardinalCameras();
    }
    // Restore viewport layout, split ratio, active pane index, and per-pane views without overwriting paneViews!
    if (typeof sceneDict.active_pane_index === 'number') {
      this.sceneManager.activePaneIndex = sceneDict.active_pane_index;
    }
    if (typeof sceneDict.split_ratio === 'number') {
      this.sceneManager.splitRatio = Math.max(0.15, Math.min(0.85, sceneDict.split_ratio));
    }
    if (typeof sceneDict.split_ratio_v === 'number') {
      this.sceneManager.splitRatioV = Math.max(0.15, Math.min(0.85, sceneDict.split_ratio_v));
    }
    if (Array.isArray(sceneDict.scene_layers)) {
      this.sceneLayers = JSON.parse(JSON.stringify(sceneDict.scene_layers));
      this._sceneLayersInitialized = true;
    }
    if (Array.isArray(sceneDict.camera_shots)) {
      this.cameraShots = JSON.parse(JSON.stringify(sceneDict.camera_shots));
      this._cameraShotsInitialized = true;
      this._hasCompletedInitialCameraControlSync = false;
      const maxRestoredEnd = Math.max(0, ...this.cameraShots.map(s => (s && typeof s.end === 'number') ? s.end : 0));
      if (maxRestoredEnd > (this.shotsViewMaxFrame || 0)) {
        this.shotsViewMaxFrame = maxRestoredEnd;
      }
      const validRestoredShotIds = new Set(this.cameraShots.map(s => s?.id).filter(Boolean));
      if (sceneDict.selected_camera_shot_id && validRestoredShotIds.has(sceneDict.selected_camera_shot_id)) {
        this.selectedCameraShotId = sceneDict.selected_camera_shot_id;
      }
      if (Array.isArray(sceneDict.selected_camera_shot_ids)) {
        this.selectedCameraShotIds = sceneDict.selected_camera_shot_ids.filter(id => validRestoredShotIds.has(id));
      }
    }
    this.ensureDefaultTracksInitialized();
    this.applyAllSceneLayersVisibility();
    if (Array.isArray(sceneDict.pane_pass_modes) && sceneDict.pane_pass_modes.length >= 1) {
      const normPass = (m) => (!m || m === 'global') ? 'shaded' : m;
      this.sceneManager.panePassModes = [
        normPass(sceneDict.pane_pass_modes[0]),
        normPass(sceneDict.pane_pass_modes[1]),
        normPass(sceneDict.pane_pass_modes[2]),
        normPass(sceneDict.pane_pass_modes[3])
      ];
    }
    if (Array.isArray(sceneDict.pane_camera_ids)) {
      this.sceneManager.paneCameraIds = [
        sceneDict.pane_camera_ids[0] || null,
        sceneDict.pane_camera_ids[1] || null,
        sceneDict.pane_camera_ids[2] || null,
        sceneDict.pane_camera_ids[3] || null
      ];
    }
    if (Array.isArray(sceneDict.pane_shot_names)) {
      this.sceneManager.paneShotNames = [
        sceneDict.pane_shot_names[0] || null,
        sceneDict.pane_shot_names[1] || null,
        sceneDict.pane_shot_names[2] || null,
        sceneDict.pane_shot_names[3] || null
      ];
    }
    if (Array.isArray(sceneDict.pane_shot_ids)) {
      this.sceneManager.paneShotIds = [
        sceneDict.pane_shot_ids[0] || null,
        sceneDict.pane_shot_ids[1] || null,
        sceneDict.pane_shot_ids[2] || null,
        sceneDict.pane_shot_ids[3] || null
      ];
    }
    if (Array.isArray(sceneDict.pane_views) && sceneDict.pane_views.length >= 2) {
      this._hasRestoredPaneViews = true;
      this.sceneManager.paneViews = [
        sceneDict.pane_views[0] || 'orbit',
        sceneDict.pane_views[1] || 'director',
        sceneDict.pane_views[2] || 'left',
        sceneDict.pane_views[3] || 'right'
      ];
      this.setViewportLayout(sceneDict.viewport_layout || 'single', false);
      const actIdx = (this.sceneManager.viewportLayout === 'single') ? 0 : (this.sceneManager.activePaneIndex || 0);
      const actPaneView = this.sceneManager.paneViews[actIdx] || 'orbit';
      this.sceneManager.activeCameraMode = (actPaneView === 'director') ? 'director' : 'orbit';
      this.syncViewportLayoutUI();
      this.updateDirectorHudOverlay();
    } else {
      if (sceneDict.viewport_layout) {
        this.setViewportLayout(sceneDict.viewport_layout, false);
      }
      const savedCamMode = sceneDict.camera_mode || 'director';
      this.setCameraViewMode(savedCamMode);
    }
    // Role mode is strictly determined by the node type (RT3DStage vs RTCameraDirector)
    if (sceneDict.target_profile) {
      this.targetProfile = sceneDict.target_profile;
      const profSel = document.getElementById('select-target-profile');
      if (profSel) profSel.value = this.targetProfile;
    }
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab(activeCam);
      this.curveEditor.setActiveTab(activeCam);
      this.curveEditor.fitView();
      this.curveEditor.draw();
    }
    if (activeCam) {
      this.sceneManager.updateCameraTrajectory(activeCam);
      this.gizmoManager.attachToObject(activeCam);
    } else {
      this.gizmoManager.detach();
    }
    this.updateModelAnimations(this.engine.currentFrame || 0);
    // Also update any kept FBX child cameras from _savedCamerasById during in-place Undo/Redo
    if (this._savedCamerasById && this._savedCamerasById.size > 0) {
      for (const [cId, savedCam] of this._savedCamerasById.entries()) {
        if (!keptFbxTreeIds.has(cId)) continue;
        const cRec = this.sceneManager.sceneObjects.get(cId);
        if (!cRec || !cRec.data) continue;
        if (savedCam.pos && cRec.mesh) {
          cRec.data.pos = [...savedCam.pos];
          cRec.mesh.position.set(savedCam.pos[0], savedCam.pos[1], savedCam.pos[2]);
        }
        if (savedCam.rot && cRec.mesh) {
          const rOrd = savedCam.rotationOrder || cRec.data.rotationOrder || 'XYZ';
          cRec.data.rot = [...savedCam.rot];
          cRec.mesh.rotation.order = rOrd;
          cRec.mesh.rotation.set(savedCam.rot[0] * Math.PI / 180, savedCam.rot[1] * Math.PI / 180, savedCam.rot[2] * Math.PI / 180, rOrd);
        }
        cRec.basePose = savedCam.basePose ? JSON.parse(JSON.stringify(savedCam.basePose)) : null;
        cRec.data.basePose = cRec.basePose;
        const keptCamExtra = {};
        for (const k of ['fov', 'userFov', 'far', 'userFar', 'focalLengthMm', 'focusDistance', 'autoFocusTarget', 'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle', 'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset', 'color']) {
          if (savedCam[k] !== undefined) {
            cRec.data[k] = savedCam[k];
            keptCamExtra[k] = savedCam[k];
          }
        }
        if (Object.keys(keptCamExtra).length > 0) {
          this.sceneManager.updateCameraParams(cId, keptCamExtra);
        }
        cRec.baseStagingPose = {
          pos: [...(cRec.data.pos || [0, 1.25, 3.8])],
          rot: [...(cRec.data.rot || [-5.2, 0, 0])],
          fov: cRec.data.userFov || cRec.data.fov || 50,
          far: cRec.data.userFar !== undefined ? cRec.data.userFar : (cRec.data.far || 100)
        };
        if (savedCam.originalKeyframes) {
          cRec.data.originalKeyframes = JSON.parse(JSON.stringify(savedCam.originalKeyframes));
          if (!this.hasTrackVariation(cRec.data.originalKeyframes.fov, 0.01)) {
            cRec.data.originalKeyframes.fov = [];
          }
        }
        cRec.data.motionKeyframes = savedCam.motionKeyframes ? JSON.parse(JSON.stringify(savedCam.motionKeyframes)) : null;
        cRec.data.bezierTrajectory = savedCam.bezierTrajectory ? JSON.parse(JSON.stringify(savedCam.bezierTrajectory)) : null;
        cRec.data.controlData = savedCam.controlData ? JSON.parse(JSON.stringify(savedCam.controlData)) : null;
        if (!(Array.isArray(sceneDict.path_curves) && sceneDict.path_curves.length > 0)) {
          if (!cRec.data.bezierTrajectory || !cRec.data.motionKeyframes) {
            this.sceneManager.removeBezierTrajectoryCurve(cId);
          }
        }
        cRec.data.motionPresetName = savedCam.motionPresetName || 'reset';
        this.recomputeCameraComposite(cId);
      }
    }

    this.applyLocalOverridesToScene?.();
    for (const [cid, cRec] of this.sceneManager.sceneObjects.entries()) {
      if (cRec && cRec.data && (cRec.data.type === 'camera' || cRec.data.type === 'camera_ref')) {
        // If a camera has a single local Shot track that stored pose edits in cameraOverrides before saving,
        // unify that pose into the camera record and defaultCameraState so the camera is never locked after reload!
        const camShots = (this.cameraShots || []).filter(s => s && !s.isFromStageIn && (s.cameraId === cid || s.cameraName === cRec.data.name));
        if (camShots.length > 0) {
          const primaryShot = camShots.find(s => s.id === this.selectedCameraShotId) || camShots[camShots.length - 1];
          const ov = primaryShot?.cameraOverrides;
          if (ov && typeof ov === 'object') {
            const ovPos = ov.pos || ov.baseStagingPose?.pos;
            const ovRot = ov.rot || ov.baseStagingPose?.rot;
            if (Array.isArray(ovPos) && ovPos.length >= 3) {
              cRec.data.pos = [...ovPos];
              if (cRec.mesh) cRec.mesh.position.set(ovPos[0], ovPos[1], ovPos[2]);
            }
            if (Array.isArray(ovRot) && ovRot.length >= 3) {
              cRec.data.rot = [...ovRot];
              if (cRec.mesh) {
                const rOrd = cRec.data.rotationOrder || cRec.mesh.rotation.order || 'YXZ';
                cRec.mesh.rotation.order = rOrd;
                cRec.mesh.rotation.set(ovRot[0] * Math.PI / 180, ovRot[1] * Math.PI / 180, ovRot[2] * Math.PI / 180, rOrd);
              }
            }
            if (ov.fov || ov.userFov) {
              const fVal = ov.userFov || ov.fov;
              cRec.data.fov = fVal;
              cRec.data.userFov = fVal;
              if (cRec.mesh) {
                cRec.mesh.fov = fVal;
                cRec.mesh.updateProjectionMatrix();
              }
            }
            cRec.baseStagingPose = {
              pos: [...(cRec.data.pos || [0, 1.25, 3.8])],
              rot: [...(cRec.data.rot || [-5.2, 0, 0])],
              fov: cRec.data.userFov || cRec.data.fov || 50,
              far: cRec.data.userFar !== undefined ? cRec.data.userFar : (cRec.data.far || 100)
            };
          }
        }
        cRec.defaultCameraState = null;
        this.ensureDefaultCameraState?.(cRec);
      }
    }
    // Restore all path curves from sceneDict.path_curves so they appear in SCENE HIERARCHY
    const restoredCurveIds = new Set();
    if (Array.isArray(sceneDict.path_curves)) {
      sceneDict.path_curves.forEach((pc, idx) => {
        if (pc && Array.isArray(pc.controlPoints) && pc.controlPoints.length >= 2) {
          let cid = pc.curveId || (pc.targetCameraId ? `traj_curve_${pc.targetCameraId}` : (pc.targetObjectId ? `path_curve_${pc.targetObjectId}` : `path_curve_${Date.now()}_${idx}`));
          if (restoredCurveIds.has(cid)) {
            cid = `${cid}_${idx}`;
          }
          pc.curveId = cid;
          restoredCurveIds.add(cid);
          this.sceneManager.createOrUpdateBezierTrajectoryCurve(cid, pc);
          this.onTrajectoryCurveOrPointTransformed?.(cid, false);
        }
      });
    }
    // Fallback: restore any legacy path curves bound to objects/characters/cameras that were not in sceneDict.path_curves
    for (const [oid, orec] of this.sceneManager.sceneObjects.entries()) {
      if (orec && orec.data && orec.data.pathCurveId && orec.data.bezierTrajectory) {
        const cid = orec.data.pathCurveId;
        if (!restoredCurveIds.has(cid) && !this.sceneManager.sceneObjects.has(cid)) {
          const pc = orec.data.bezierTrajectory;
          if (Array.isArray(pc.controlPoints) && pc.controlPoints.length >= 2) {
            restoredCurveIds.add(cid);
            this.sceneManager.createOrUpdateBezierTrajectoryCurve(cid, pc);
            this.onTrajectoryCurveOrPointTransformed?.(cid, false);
          }
        }
      }
    }

    if (this.selectedCameraShotId) {
      const selShot = (this.cameraShots || []).find(s => s && s.id === this.selectedCameraShotId);
      const selCamRec = selShot ? this.syncShotCameraMetadata?.(selShot) : null;
      if (selCamRec?.data?.id) {
        this.applyShotEffectiveCameraStateToRecord?.(selCamRec.data.id, selShot);
        this.recomputeCameraShotBindingsForCamera?.(selCamRec.data.id);
      }
    }
    // v0.7.1: restore generic data fields (per-object prompt etc.) for objects created synchronously above
    for (const so of (Array.isArray(sceneDict?.objects) ? sceneDict.objects : [])) {
      if (!so || !so.id) continue;
      const r = this.sceneManager.sceneObjects.get(so.id);
      if (!r || !r.data) continue;
      for (const k of ['prompt', 'importScaleFactor']) {
        if (so[k] !== undefined && so[k] !== null && r.data[k] === undefined) r.data[k] = so[k];
      }
    }
    this.updateOutliner();
    this.updateInspector();
    this.sceneManager.render();
    this.isRestoringScene = false;
    if (!this._isPerformingUndoRedo) {
      this.undoStack = [];
      this.redoStack = [];
      this.recordUndoSnapshot(this.exportSceneJSON());
    }
  }

  // v0.7.1: cheap signature of everything exportSceneJSON() reads that can change WITHOUT notifyChange()
  // (view state, playback frame) plus an interaction epoch bumped on any pointer/key/wheel/message event
  // inside the studio iframe. While the signature is unchanged, onSerialize reuses the previous export.
  exportSceneJSONCached() {
    const sm = this.sceneManager || {};
    const oc = sm.orbitCamera;
    const ot = sm.cameraController?.target;
    let viewSig = '';
    try {
      viewSig = JSON.stringify([
        sm.activeCameraId, sm.activeCameraMode, sm.directorCameraLocked, sm.studioLightingEnabled, sm.studioLightingIntensity,
        sm.viewportDisplayMode, sm.userHideHelpers, sm.viewportLayout, sm.splitRatio, sm.splitRatioV,
        sm.paneViews, sm.paneCameraIds, sm.paneShotNames, sm.paneShotIds, sm.panePassModes, sm.activePaneIndex,
        sm.lastSelectedCameraId, sm.targetResolution, sm.cardinalState,
        this.selectedCameraShotId, this.selectedCameraShotIds, this.workspaceRoleMode, this.targetProfile,
        this.cameraControlOverride, this._cameraInSnapshotDeleted
      ]);
    } catch (e) {
      return this.exportSceneJSON();
    }
    const sig = [
      this._sceneRevisionCounter || 0, this._serializeEpoch || 0,
      this.engine?.currentFrame, this.engine?.startFrame, this.engine?.totalFrames, this.engine?.fps,
      oc ? [oc.position.x, oc.position.y, oc.position.z, oc.rotation.x, oc.rotation.y, oc.rotation.z, oc.fov].join(',') : '',
      ot ? [ot.x, ot.y, ot.z].join(',') : '',
      sm.sceneObjects ? sm.sceneObjects.size : 0,
      viewSig
    ].join('|');
    if (this._serializeCache && this._serializeCache.sig === sig) return this._serializeCache.json;
    const json = this.exportSceneJSON();
    this._serializeCache = { sig, json };
    return json;
  }

  exportSceneJSON(options = {}) {
    const forRuntimeStream = !!(options && options.forRuntimeStream);
    // v0.7.1: compile prompt/preflight once per runtime export (was evaluated twice)
    const runtimePreflight = forRuntimeStream ? (this.compileCameraPromptAndPreflight?.() || null) : null;
    const activeCamId = (this.sceneManager.activeCameraId && this.sceneManager.sceneObjects.has(this.sceneManager.activeCameraId))
      ? this.sceneManager.activeCameraId
      : (this.sceneManager.getCameras()[0]?.data?.id || null);
    const activeCamRec = activeCamId ? this.sceneManager.sceneObjects.get(activeCamId) : null;

    // Clean camera data helper: exports the camera's default baseline state (while per-shot overrides are stored in camera_shots[i].cameraOverrides)
    const cleanCam = (rec) => {
      if (!rec || !rec.data) return null;
      const d = JSON.parse(JSON.stringify(rec.data));
      const def = rec.defaultCameraState || null;
      delete d.denseCurves;
      delete d.dense_curves;
      delete d.trajectory;
      delete d.appliedCameraControls;
      delete d.controlData;
      d.is_active = (rec.data.id === activeCamId);
      const camMesh = rec.mesh;
      const foundational = def?.baseStagingPose || def?.basePose || (this.getFoundationalBasePose
        ? this.getFoundationalBasePose(rec)
        : (rec.baseStagingPose || rec.basePose || rec.initialPose || {
            pos: d.pos || [0, 1.25, 3.8],
            rot: d.rot || [-5.2, 0, 0],
            fov: d.fov || 50,
            far: d.far !== undefined ? d.far : 100
          }));
      d.pos = [...(def?.pos || foundational.pos || [0, 1.25, 3.8])];
      d.rot = [...(def?.rot || foundational.rot || [-5.2, 0, 0])];
      d.scale = [...(def?.scale || rec.data.scale || [1, 1, 1])];
      d.fov = def?.userFov || def?.fov || rec.data.userFov || foundational.fov || d.fov || 50;
      d.far = def?.userFar !== undefined ? def.userFar : (def?.far !== undefined ? def.far : (rec.data.userFar !== undefined ? rec.data.userFar : (foundational.far !== undefined ? foundational.far : (d.far !== undefined ? d.far : (camMesh?.far || 100)))));
      d.depth = d.far;
      d.userFar = d.far;
      d.userFov = d.fov;
      d.focalLengthMm = def?.focalLengthMm || rec.data.focalLengthMm || this.sceneManager.fovToFocalLength(d.fov);
      if (def) {
        for (const k of ['focusDistance', 'autoFocusTarget', 'targetObjectId', 'targetObjectName', 'targetObjectPos', 'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle', 'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset', 'motionKeyframes', 'bezierTrajectory', 'motionPresetName']) {
          if (def[k] !== undefined) {
            d[k] = (def[k] !== null && typeof def[k] === 'object') ? JSON.parse(JSON.stringify(def[k])) : def[k];
          }
        }
      }
      if (d.targetObjectId || (d.targetObjectName && d.targetObjectName !== 'target')) {
        const tRec = this.resolveTargetObjectRecord
          ? this.resolveTargetObjectRecord(d.targetObjectId, d.targetObjectName)
          : (d.targetObjectId ? this.sceneManager?.sceneObjects?.get(d.targetObjectId) : null);
        if (tRec && tRec.data?.id && typeof this.getTargetAnchorWorldPosition === 'function') {
          d.targetObjectPos = this.getTargetAnchorWorldPosition(tRec.data.id, d.targetAnchor || 'chest');
        }
      }
      d.rotationOrder = camMesh?.rotation?.order || d.rotationOrder || 'YXZ';
      d.baseStagingPose = {
        pos: [...d.pos],
        rot: [...d.rot],
        fov: d.fov,
        far: d.far
      };
      const rootInfo = this.sceneManager.getCameraRootObjectInfo?.(rec) || { rootObjectId: null, rootObjectName: null, qualifiedName: d.name || rec.data.id };
      d.rootObjectId = rootInfo.rootObjectId;
      d.rootObjectName = rootInfo.rootObjectName;
      d.qualifiedName = rootInfo.qualifiedName;
      d.isFbxImported = !!(rec.isFbxImported || rec.data.isFbxImported);
      d.basePose = (def && def.basePose !== undefined) ? (def.basePose ? JSON.parse(JSON.stringify(def.basePose)) : null) : (rec.basePose || d.basePose || null);
      d.isHoudiniAligned = !!(rec.isHoudiniAligned || rec.data.isHoudiniAligned);
      d.isFromCameraIn = !!(rec.isFromCameraIn || rec.data.isFromCameraIn || String(rec.data.id).startsWith('cam_in_') || rec.data.id === 'camera_in_director_cam');
      d.isFromSceneIn = !!(rec.isFromSceneIn || rec.data.isFromSceneIn || String(rec.data.id).startsWith('up_cam_'));
      d.parentId = rec.parentId || rec.data.parentId || null;
      d.color = rec.data.color || '#ffd166';
      d.parent_hierarchy = this.getCameraParentHierarchy(rec.data.id);
      const baseOrigKfs = (def && def.originalKeyframes !== undefined) ? def.originalKeyframes : rec.data.originalKeyframes;
      d.originalKeyframes = baseOrigKfs ? JSON.parse(JSON.stringify(baseOrigKfs)) : null;
      if (forRuntimeStream) {
        d.keyframes = d.originalKeyframes ? JSON.parse(JSON.stringify(d.originalKeyframes)) : {};
      } else {
        delete d.keyframes;
        delete d.upstreamSynthesizedKeyframes;
      }
      return d;
    };

    const allCams = [];
    const cleanedCamById = new Map();
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (rec && rec.data && (rec.data.type === 'camera' || rec.data.type === 'camera_ref')) {
        const cleaned = cleanCam(rec);
        if (cleaned) {
          allCams.push(cleaned);
          cleanedCamById.set(id, cleaned);
        }
      }
    }

    const orbitCam = this.sceneManager.orbitCamera;
    const orbitTarget = this.sceneManager.cameraController?.target;
    const orbitState = orbitCam ? {
      pos: [orbitCam.position.x, orbitCam.position.y, orbitCam.position.z],
      rot: [orbitCam.rotation.x * 180 / Math.PI, orbitCam.rotation.y * 180 / Math.PI, orbitCam.rotation.z * 180 / Math.PI],
      fov: orbitCam.fov || 50,
      target: orbitTarget ? [orbitTarget.x, orbitTarget.y, orbitTarget.z] : [0, 1, 0]
    } : null;

    const sceneExport = {
      schema: 'rt-scene/1',
      plugin_version: '0.9.0',
      meta: {
        start: this.engine.startFrame || 0,
        end: this.engine.totalFrames,
        start_frame: this.engine.startFrame || 0,
        end_frame: this.engine.totalFrames,
        total_frames: this.engine.totalFrames,
        fps: this.engine.fps,
        width: this.sceneManager.targetResolution?.width || 1280,
        height: this.sceneManager.targetResolution?.height || 720,
        target_resolution: this.sceneManager.targetResolution,
        ...(this._projectLink ? { rtvp_project: { ...this._projectLink } } : {})
      },
      current_frame: this.engine.currentFrame || 0,
      camera_mode: this.sceneManager.activeCameraMode || 'director',
      director_camera_locked: !!this.sceneManager.directorCameraLocked,
      ...(this._environment ? { environment: this._environment } : {}),
      ...(this._envCustom ? { environment_custom: this._envCustom } : {}),
      ...(this._renderProfile ? { render_profile: this._renderProfile } : {}),
      ...(this._audioTracks?.length ? { audio_tracks: this._audioTracks } : {}),
      studio_lighting_enabled: !!this.sceneManager.studioLightingEnabled,
      studio_lighting_intensity: this.sceneManager.studioLightingIntensity !== undefined ? this.sceneManager.studioLightingIntensity : 0.5,
      viewport_display_mode: this.sceneManager.viewportDisplayMode || 'shaded',
      ...(this.sceneManager.viewportFx ? { viewport_fx: { ...this.sceneManager.viewportFx } } : {}),
      ...(this.referenceOverlayState?.() ? { reference_image: this.referenceOverlayState() } : {}),
      user_hide_helpers: !!this.sceneManager.userHideHelpers,
      viewport_layout: this.sceneManager.viewportLayout || 'single',
      split_ratio: this.sceneManager.splitRatio !== undefined ? this.sceneManager.splitRatio : 0.5,
      split_ratio_v: this.sceneManager.splitRatioV !== undefined ? this.sceneManager.splitRatioV : 0.5,
      pane_views: this.sceneManager.paneViews ? [...this.sceneManager.paneViews] : ['orbit', 'director', 'left', 'right'],
      pane_camera_ids: this.sceneManager.paneCameraIds ? [...this.sceneManager.paneCameraIds] : [null, null, null, null],
      pane_shot_names: this.sceneManager.paneShotNames ? [...this.sceneManager.paneShotNames] : [null, null, null, null],
      pane_shot_ids: this.sceneManager.paneShotIds ? [...this.sceneManager.paneShotIds] : [null, null, null, null],
      pane_pass_modes: this.sceneManager.panePassModes ? [...this.sceneManager.panePassModes] : ['shaded', 'shaded', 'shaded', 'shaded'],
      scene_layers: (() => {
        this.ensureAllSceneObjectsAssignedToLayers?.();
        return this.sceneLayers ? JSON.parse(JSON.stringify(this.sceneLayers)) : [];
      })(),
      camera_shots: (this.cameraShots || []).map(shot => {
        const shotCamRec = shot.cameraId ? this.sceneManager.sceneObjects.get(shot.cameraId) : this.sceneManager.resolveCameraRecordBySpec?.(shot);
        const shotCamRoot = shotCamRec ? this.sceneManager.getCameraRootObjectInfo?.(shotCamRec) : null;
        const sCopy = {
          id: shot.id,
          rowId: shot.rowId || shot.id,
          name: shot.name,
          enabled: shot.enabled !== false,
          isFromStageIn: !!shot.isFromStageIn,
          color: shot.color,
          cameraId: shotCamRec?.data?.id || shot.cameraId || null,
          cameraName: shotCamRec?.data?.name || shot.cameraName || null,
          rootObjectId: shotCamRoot?.rootObjectId ?? shot.rootObjectId ?? null,
          rootObjectName: shotCamRoot?.rootObjectName ?? shot.rootObjectName ?? null,
          qualifiedCameraName: shotCamRoot?.qualifiedName ?? shot.qualifiedCameraName ?? null,
          appliedPorts: Array.isArray(shot.appliedPorts) ? [...shot.appliedPorts] : [],
          cameraOverrides: (shot.cameraOverrides && typeof shot.cameraOverrides === 'object' && Object.keys(shot.cameraOverrides).length > 0)
            ? JSON.parse(JSON.stringify(shot.cameraOverrides))
            : undefined,
          isImportedCameraShot: shot.isImportedCameraShot ? true : undefined,
          importedFromCameraId: shot.importedFromCameraId || undefined,
          importedFromCameraName: shot.importedFromCameraName || undefined,
          importMode: shot.importMode || undefined,
          importedSourceSig: shot.importedSourceSig || undefined,
          importedSourceRange: Array.isArray(shot.importedSourceRange) ? [...shot.importedSourceRange] : undefined,
          start: shot.start,
          end: shot.end,
          linkMode: shot.linkMode || undefined,
          rippleGroupId: shot.rippleGroupId || undefined,
          chainGroupId: shot.chainGroupId || undefined,
          mixGroupId: shot.mixGroupId || undefined,
          mixPartnerId: shot.mixPartnerId || undefined,
          mixRole: shot.mixRole || undefined,
          mixLinks: (Array.isArray(shot.mixLinks) && shot.mixLinks.length > 0) ? JSON.parse(JSON.stringify(shot.mixLinks)) : undefined,
          _segSrcStart: shot._segSrcStart !== undefined ? shot._segSrcStart : undefined,
          _segSrcEnd: shot._segSrcEnd !== undefined ? shot._segSrcEnd : undefined,
          _fullSrcStart: shot._fullSrcStart !== undefined ? shot._fullSrcStart : undefined,
          _fullSrcEnd: shot._fullSrcEnd !== undefined ? shot._fullSrcEnd : undefined,
          _userExplicitlyAdded: shot._userExplicitlyAdded ? true : undefined,
          baked: (shot.baked && typeof shot.baked === 'object') ? JSON.parse(JSON.stringify(shot.baked)) : undefined,
          scaleConfig: (shot.scaleConfig && typeof shot.scaleConfig === 'object') ? JSON.parse(JSON.stringify(shot.scaleConfig)) : undefined,
          compiledCameraPrompt: this.compileShotDirectorPrompt ? this.compileShotDirectorPrompt(shot) : (shot.compiledCameraPrompt || undefined)
        };
        const packets = [];
        const pktExportStart = shot._fullSrcStart !== undefined ? shot._fullSrcStart : shot.start;
        const pktExportEnd = shot._fullSrcEnd !== undefined ? shot._fullSrcEnd : shot.end;
        const hasAppliedPorts = Array.isArray(shot.appliedPorts) && shot.appliedPorts.length > 0;
        if (shot.isFromStageIn || shot.isImportedCameraShot || (!hasAppliedPorts && Array.isArray(shot.embeddedControlPackets) && shot.embeddedControlPackets.length > 0)) {
          const seen = new Set();
          for (const pkt of (shot.embeddedControlPackets || [])) {
            const cleanPkt = this._sanitizeControlPacketForExport(pkt, pkt?._portName, pktExportStart, pktExportEnd);
            if (!cleanPkt) continue;
            const k = `${cleanPkt._portName || ''}|${cleanPkt.node_id ?? ''}|${cleanPkt.motion_script}|${cleanPkt.start}|${cleanPkt.end}`;
            if (seen.has(k)) continue;
            seen.add(k);
            packets.push(cleanPkt);
          }
        } else if (hasAppliedPorts) {
          for (const pName of shot.appliedPorts) {
            const cc = this.connectedCameraControlsMap?.[pName]
              || (shot.embeddedControlPackets || []).find(p => p && p._portName === pName);
            if (cc) {
              const cleanPkt = this._sanitizeControlPacketForExport(cc, pName, pktExportStart, pktExportEnd);
              if (cleanPkt) packets.push(cleanPkt);
            }
          }
        }
        if (packets.length > 0) {
          sCopy.embeddedControlPackets = packets;
        }
        return sCopy;
      }),
      selected_camera_shot_id: this.selectedCameraShotId || null,
      selected_camera_shot_ids: Array.isArray(this.selectedCameraShotIds) ? [...this.selectedCameraShotIds] : [],
      active_pane_index: this.sceneManager.activePaneIndex || 0,
      last_selected_camera_id: this.sceneManager.lastSelectedCameraId || null,
      cardinal_state: this.sceneManager.cardinalState ? Object.fromEntries(
        Object.entries(this.sceneManager.cardinalState).map(([k, st]) => [
          k,
          { target: st.target ? [st.target.x, st.target.y, st.target.z] : [0, 0, 0], dist: st.dist || 26 }
        ])
      ) : null,
      workspace_role_mode: this.workspaceRoleMode || 'all',
      target_profile: this.targetProfile || 'external_reference_video',
      camera_prompt: forRuntimeStream ? (runtimePreflight?.prompt || '') : undefined,
      preflight_report: forRuntimeStream ? (runtimePreflight?.report || {}) : undefined,
      tracks_2d: forRuntimeStream ? (this.computeProjected2DTrajectories?.(12) || []) : undefined,
      orbit_camera: orbitState,
      active_camera_id: activeCamId,
      default_cam_deleted: !this.sceneManager.sceneObjects.has('director_cam_1'),
      camera_in_deleted: !!this._cameraInSnapshotDeleted,
      override_camera_control: !!this.cameraControlOverride,
      local_overrides: (() => {
        if (this.localOverrides && Array.isArray(this.localOverrides.deletedIds)) {
          this.localOverrides.deletedIds = this.localOverrides.deletedIds.filter(id => !this.sceneManager.sceneObjects.has(id));
        }
        const rawLo = this.localOverrides || { deletedIds: [], modifiedObjects: {} };
        if (forRuntimeStream) return rawLo;
        const compactMod = {};
        for (const [mk, mv] of Object.entries(rawLo.modifiedObjects || {})) {
          if (!mv || typeof mv !== 'object') continue;
          const cMv = { ...mv };
          delete cMv.originalKeyframes;
          delete cMv.upstreamSynthesizedKeyframes;
          delete cMv.denseCurves;
          delete cMv.trajectory;
          compactMod[mk] = cMv;
        }
        return {
          deletedIds: rawLo.deletedIds || [],
          deletedUpstreamShotIds: rawLo.deletedUpstreamShotIds || [],
          detachedUpstreamCameraIds: rawLo.detachedUpstreamCameraIds || [],
          modifiedObjects: compactMod
        };
      })(),
      upstream_overrides: forRuntimeStream ? (this.upstreamOverrides || { deletedIds: [], modifiedObjects: {} }) : undefined,
      cumulative_overrides: forRuntimeStream ? (this.getCumulativeOverrides ? this.getCumulativeOverrides() : (this.localOverrides || { deletedIds: [], modifiedObjects: {} })) : undefined,
      camera: forRuntimeStream ? (activeCamId ? (cleanedCamById.get(activeCamId) || cleanCam(activeCamRec)) : undefined) : undefined,
      cameras: forRuntimeStream ? allCams : allCams.filter(c => c && c.isFbxImported),
      path_curves: (() => {
        const curves = [];
        for (const [, crec] of this.sceneManager.sceneObjects.entries()) {
          if (crec && crec.data?.type === 'camera_trajectory_curve' && crec.data.bezierTrajectory) {
            curves.push(JSON.parse(JSON.stringify(crec.data.bezierTrajectory)));
          }
        }
        return curves;
      })(),

      objects: []
    };

    // Export ALL top-level scene objects preserving their exact identities & live transforms
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (rec && rec.data) {
        if (rec.data.type === 'camera_trajectory_curve' || rec.data.type === 'trajectory_control_point' || rec.data.type === 'trajectory_tangent_handle') continue;
        if (rec.data.type === 'null') {
          const nullData = JSON.parse(JSON.stringify(rec.data));
          nullData.isFromCameraIn = !!(rec.isFromCameraIn || rec.data.isFromCameraIn);
          if (rec.mesh) {
            nullData.pos = [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z];
            nullData.rot = [rec.mesh.rotation.x * 180 / Math.PI, rec.mesh.rotation.y * 180 / Math.PI, rec.mesh.rotation.z * 180 / Math.PI];
            nullData.scale = [rec.mesh.scale.x, rec.mesh.scale.y, rec.mesh.scale.z];
          }
          sceneExport.objects.push(nullData);
          continue;
        }
        // Always export standalone and camera_in cameras in objects (even when parented under a Null node!)
        if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
          const isCamIn = !!(rec.isFromCameraIn || rec.data.isFromCameraIn || String(id).startsWith('cam_in_') || id === 'camera_in_director_cam');
          if (!rec.isFbxImported || isCamIn) {
            sceneExport.objects.push(cleanedCamById.get(id) || cleanCam(rec));
          }
          continue;
        }
        if (rec.parentId != null || rec.isChildNode) continue;

        const objData = JSON.parse(JSON.stringify(rec.data));
        if (rec.isFromSceneIn || rec.data.isFromSceneIn) {
          objData.isFromSceneIn = true;
        }
        const objMesh = rec.rig || rec.mesh;
        if (objMesh && rec.data.type !== 'camera_bg') {
          objData.pos = [objMesh.position.x, objMesh.position.y, objMesh.position.z];
          objData.rot = [objMesh.rotation.x * 180 / Math.PI, objMesh.rotation.y * 180 / Math.PI, objMesh.rotation.z * 180 / Math.PI];
          objData.scale = [objMesh.scale.x, objMesh.scale.y, objMesh.scale.z];
        }
        if (rec.animSpeed !== undefined) objData.animSpeed = rec.animSpeed;
        if (rec.activeClipIndex !== undefined) objData.activeClipIndex = rec.activeClipIndex;
        if (rec.freezeFirstFrame !== undefined) objData.freezeFirstFrame = rec.freezeFirstFrame;
        if (rec.isBakedStaticPose !== undefined) objData.isBakedStaticPose = rec.isBakedStaticPose;
        if (rec.bakedBoneRotations) objData.bakedBoneRotations = JSON.parse(JSON.stringify(rec.bakedBoneRotations));
        if (rec.bakedBonePositions) objData.bakedBonePositions = JSON.parse(JSON.stringify(rec.bakedBonePositions));
        if (rec.isExternalConnected !== undefined) objData.isExternalConnected = rec.isExternalConnected;

        // Note: Skeletal animations & bind pose are natively driven by FBX clips & mixer

        if (rec.data.type !== 'gaussian_splat' && (rec.isProceduralBlockout || rec.data.isProceduralBlockout || rec.isFbxImported || rec.data.isFbxImported || rec.data.modelFile || rec.data.modelUrl)) {
          if (rec.isProceduralBlockout || rec.data.isProceduralBlockout) {
            objData.isProceduralBlockout = true;
            objData.blockoutType = rec.data.blockoutType;
          } else {
            objData.isFbxImported = true;
          }
          if (objData.type === 'actor' && !objData.actorType) {
            objData.type = 'group';
          }
          const hasRootClips = !!(rec.mixer || (Array.isArray(rec.clips) && rec.clips.length > 0));
          const isRootModified = rec.isDrivenByClip
            ? !!rec.data.userEditedWithGizmo
            : !!(rec.data.userEditedWithGizmo || rec.data.userTransformedGroup || rec.data.userModifiedTransform || (!hasRootClips && this._isTransformDifferentFromRaw(objData, rec.rawFileState)));
          objData.userTransformedGroup = isRootModified;
          objData.userModifiedTransform = isRootModified;
          if (rec.data.userEditedWithGizmo) {
            objData.userEditedWithGizmo = true;
          }
          if (Array.isArray(rec.data.deletedChildNames) && rec.data.deletedChildNames.length > 0) {
            objData.deletedChildNames = [...rec.data.deletedChildNames];
          }
          if (Array.isArray(rec.childrenIds) && rec.childrenIds.length > 0) {
            const cColors = { ...(rec.data.childColors || {}) };
            const cLights = { ...(rec.data.childLights ? JSON.parse(JSON.stringify(rec.data.childLights)) : {}) };
            const cTransforms = {};
            const collectDescendantOverrides = (nodeId) => {
              const cRec = this.sceneManager.sceneObjects.get(nodeId);
              if (!cRec || !cRec.data) return;
              const cKey = cRec.data.name || cRec.data.id;
              const isBoneNode = (cRec.data.type === 'bone' || cRec.mesh?.isBone);
              if (!isBoneNode && cRec.data.type !== 'camera' && cRec.data.type !== 'camera_ref') {
                const cMesh = cRec.mesh;
                const livePos = cMesh ? [cMesh.position.x, cMesh.position.y, cMesh.position.z] : cRec.data.pos;
                const liveRot = cMesh ? [cMesh.rotation.x * 180 / Math.PI, cMesh.rotation.y * 180 / Math.PI, cMesh.rotation.z * 180 / Math.PI] : cRec.data.rot;
                const liveScale = cMesh ? [cMesh.scale.x, cMesh.scale.y, cMesh.scale.z] : cRec.data.scale;
                const hasKfs = !!(cRec.data.keyframes && Object.keys(cRec.data.keyframes).length > 0);
                const isMod = (cRec.isDrivenByClip || hasRootClips)
                  ? !!(cRec.data.userEditedWithGizmo || hasKfs || cRec.data.overrideHierarchyColor)
                  : !!(cRec.data.userEditedWithGizmo || cRec.data.userModifiedTransform || hasKfs || cRec.data.overrideHierarchyColor || this._isTransformDifferentFromRaw({ pos: livePos, rot: liveRot, scale: liveScale }, cRec.rawFileState));
                if (isMod) {
                  const entry = {
                    pos: livePos,
                    rot: liveRot,
                    scale: liveScale,
                    userModifiedTransform: true,
                    userEditedWithGizmo: !!cRec.data.userEditedWithGizmo
                  };
                  if (hasKfs) {
                    entry.keyframes = cRec.data.keyframes;
                  }
                  if (cRec.data.overrideHierarchyColor) {
                    entry.overrideHierarchyColor = true;
                  }
                  if (cKey) cTransforms[cKey] = entry;
                  if (cRec.data.id) cTransforms[cRec.data.id] = entry;
                }
              }
              if (cRec.data.hasCustomColor && cRec.data.color) {
                if (cKey) cColors[cKey] = cRec.data.color;
                if (cRec.data.id) cColors[cRec.data.id] = cRec.data.color;
              }
              if (cRec.data.type === 'light') {
                const cMesh = cRec.mesh;
                const lEntry = {
                  enabled: cRec.data.enabled !== false,
                  intensity: cRec.data.intensity,
                  color: cRec.data.color,
                  pos: cMesh ? [cMesh.position.x, cMesh.position.y, cMesh.position.z] : cRec.data.pos,
                  rot: cMesh ? [cMesh.rotation.x * 180 / Math.PI, cMesh.rotation.y * 180 / Math.PI, cMesh.rotation.z * 180 / Math.PI] : cRec.data.rot
                };
                if (cKey) cLights[cKey] = lEntry;
                if (cRec.data.id) cLights[cRec.data.id] = lEntry;
              }
              if (Array.isArray(cRec.childrenIds)) {
                for (const subId of cRec.childrenIds) collectDescendantOverrides(subId);
              }
            };
            for (const subId of rec.childrenIds) collectDescendantOverrides(subId);
            if (Object.keys(cTransforms).length > 0) objData.childTransforms = cTransforms;
            else delete objData.childTransforms;
            if (Object.keys(cColors).length > 0) objData.childColors = cColors;
            else delete objData.childColors;
            if (Object.keys(cLights).length > 0) objData.childLights = cLights;
            else delete objData.childLights;
          }
        }
        objData.overrideHierarchyColor = !!rec.data.overrideHierarchyColor;
        const isHierarchyOrActor = !!(rec.isFbxImported || rec.data.type === "group" || rec.data.type === "actor" || rec.isCharacter || rec.data.isCharacter);
        if ((rec.data.hasCustomColor || rec.data.overrideHierarchyColor) && rec.data.color) {
          objData.hasCustomColor = true;
          objData.color = rec.data.color;
        } else if (rec.data.overrideHierarchyColor) {
          objData.hasCustomColor = true;
          objData.color = "#38bdf8";
        } else if (!isHierarchyOrActor && rec.data.color) {
          objData.color = rec.data.color;
        } else {
          delete objData.color;
          delete objData.hasCustomColor;
        }
        sceneExport.objects.push(objData);
      }
    }

    // Preserve any 3D models that are still asynchronously loading so their saved state (including overrideHierarchyColor) is never lost
    if (this._pendingModelSavedStates && this._pendingModelSavedStates.size > 0) {
      const exportedIds = new Set(sceneExport.objects.map(o => o?.id).filter(Boolean));
      for (const [pendId, pendObj] of this._pendingModelSavedStates.entries()) {
        if (pendObj && !exportedIds.has(pendId) && !this.sceneManager.sceneObjects.has(pendId)) {
          sceneExport.objects.push(JSON.parse(JSON.stringify(pendObj)));
          exportedIds.add(pendId);
        }
      }
    }

    return JSON.stringify(sceneExport);
  }

  // =========================================================================
  // v1.5.1.0: DUAL-VIEWPORT SPLIT LAYOUT, QUICK RAIL, FREEHAND PATH,
  //           OMNICAM_HUMANOID_V1 POSE BAKING, PREFLIGHT & 2D TRACK COMPILER
  // =========================================================================
  /** M2 depth of field: focus distance in metres for a camera mesh at the current frame state. */
  _resolveCameraFocusDistance(camMesh) {
    const THREE = this.THREE || this.sceneManager?.THREE || window.THREE;
    let camRec = null;
    for (const [, rec] of this.sceneManager.sceneObjects.entries()) {
      if (rec && rec.mesh === camMesh) { camRec = rec; break; }
    }
    const camPos = new THREE.Vector3().setFromMatrixPosition(camMesh.matrixWorld);
    const d = camRec?.data || {};
    if (d.targetObjectId && d.autoFocusTarget !== false && typeof this.getTargetAnchorWorldPosition === 'function') {
      try {
        const p = this.getTargetAnchorWorldPosition(d.targetObjectId, d.targetAnchor || 'chest');
        if (Array.isArray(p) && p.length >= 3) {
          const dist = camPos.distanceTo(new THREE.Vector3(p[0], p[1], p[2]));
          if (Number.isFinite(dist) && dist > 0.05) return dist;
        }
      } catch (e) {}
    }
    const fd = parseFloat(d.focusDistance);
    return Number.isFinite(fd) && fd > 0.05 ? fd : 3.8;
  }

  async renderShotsOutPassesOffscreen(req) {
    if (!req || !this.sceneManager || !this.sceneManager.renderer) return null;
    await this.sceneManager.rendererReady;  // 0.8.7 WebGPU: render() is a no-op until init() resolved (undefined on WebGL)
    this.checkCoreFresh?.();  // 0.8.7: a render from a page with old code says so (banner), see app.checkCoreFresh
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const W = Math.max(64, Math.min(1920, parseInt(req.width, 10) || 640));
    const H = Math.max(64, Math.min(1080, parseInt(req.height, 10) || 360));
    const totalFrames = Math.max(1, parseInt(req.total_frames, 10) || this.engine?.totalFrames || 120);
    const groups = Array.isArray(req.groups) && req.groups.length > 0
      ? req.groups
      : [{ shot: "All Shots (连续合并多镜头)", frame: 0, passes: ["shader"] }];

    const capCanvas = document.createElement("canvas");
    capCanvas.width = W;
    capCanvas.height = H;
    const capCtx = capCanvas.getContext("2d", { willReadFrequently: true });

    // Freeze visible 3D Stage viewport with a static snapshot overlay so offscreen rendering NEVER flashes or plays in the 3D Stage UI!
    let freezeOverlayCanvas = null;
    try {
      const srcCanvas = this.sceneManager.canvas;
      const parentBox = srcCanvas?.parentElement;
      if (srcCanvas && parentBox && this.sceneManager.viewportLayout !== 'close' && srcCanvas.width > 0 && srcCanvas.height > 0) {
        this.sceneManager.renderNow();  // drawn now: the overlay copies the canvas right below
        freezeOverlayCanvas = document.createElement("canvas");
        freezeOverlayCanvas.width = srcCanvas.width;
        freezeOverlayCanvas.height = srcCanvas.height;
        freezeOverlayCanvas.style.cssText = "position:absolute;inset:0;width:100% !important;height:100% !important;z-index:15;pointer-events:none;display:block;";
        const fCtx = freezeOverlayCanvas.getContext("2d");
        fCtx?.drawImage(srcCanvas, 0, 0, freezeOverlayCanvas.width, freezeOverlayCanvas.height);
        parentBox.appendChild(freezeOverlayCanvas);
      }
    } catch (e) {}

    // 0.8.5: particle systems build asynchronously (three.quarks import): wait until every one exists
    if (this.particles) await this.particles.ready();
    if (this.sceneModules) await this.sceneModules.ready();  // 0.8.7
    await this.libraryTexturesReady?.();  // 0.8.6 asset-library material maps
    // Save current viewport state & pause interactive rAF loop so yielding never causes contention
    this._isRenderingShotsOutOffscreen = true;
    const savedFrame = this.engine ? this.engine.currentFrame : 0;
    const savedDisplayMode = this.sceneManager.viewportDisplayMode || "shaded";
    const savedHelpersVisible = this.sceneManager.helpersVisible;
    const savedUserHideHelpers = this.sceneManager.userHideHelpers;
    const savedGridVis = this.sceneManager.grid ? this.sceneManager.grid.visible : true;
    const savedShadowPlaneVis = this.sceneManager.shadowPlane ? this.sceneManager.shadowPlane.visible : false;
    const savedGizmoVis = this.gizmoManager?.gizmoGroup ? this.gizmoManager.gizmoGroup.visible : false;
    const savedFog = this.sceneManager.scene.fog;
    const savedObjVis = new Map();
    const savedWireVis = [];
    const savedOtherHelperLinesVis = [];

    let hasAnimatedSceneObjects = false;
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      const m = rec?.rig || rec?.mesh;
      if (m) savedObjVis.set(id, m.visible);
      // 0.8.4: imported Three.js models with a baked clip / frame cache animate even when hidden at the current frame
      if (rec?.data?.type === 'particles' || rec?.data?.type === 'scene_module') hasAnimatedSceneObjects = true;  // 0.8.5: a simulation changes every frame
      if (!rec?.parentId && (rec?.mesh?.__rtFrameCache || (rec?.mixer && Array.isArray(rec.clips) && rec.clips.length && !rec.isCharacter))) {
        hasAnimatedSceneObjects = true;
      }
      if (rec && m && m.visible) {
        const hasActiveClip = Boolean(rec.activeClip && rec.activeClip !== "None" && rec.activeClip !== "none");
        if ((rec.isCharacter || rec.data?.isCharacter) && hasActiveClip && Array.isArray(rec.clips) && rec.clips.length > 0 && !rec.freezeFirstFrame && !rec.isBakedStaticPose && rec.animSpeed !== 0) {
          hasAnimatedSceneObjects = true;
        }
        const kfs = rec.data?.keyframes;
        if (kfs && typeof kfs === "object" && rec.data?.type !== "camera" && rec.data?.type !== "camera_ref") {
          for (const [kProp, kArr] of Object.entries(kfs)) {
            if (Array.isArray(kArr) && kArr.length > 1) {
              hasAnimatedSceneObjects = true;
              break;
            }
            if (kProp === "_customChannels" && kArr && typeof kArr === "object") {
              for (const chArr of Object.values(kArr)) {
                if (Array.isArray(chArr) && chArr.length > 1) {
                  hasAnimatedSceneObjects = true;
                  break;
                }
              }
            }
          }
        }
      }
    }
    this.sceneManager.scene.traverse((ch) => {
      if ((ch.isGridHelper || ch.isLine || ch.isLineSegments || ch.isCameraHelper || ch.isLightHelper)) {
        savedOtherHelperLinesVis.push({ ch, vis: ch.visible });
      }
    });

    let depthU = null;
    let savedDepthUniforms = null;
    try {
      // 1. Hide all viewport UI helpers, reference floor grid, shadowPlane, gizmos, camera frustums, trajectory curves ONCE upfront
      this.sceneManager.setHelpersVisible(false);
      if (this.sceneManager.grid) this.sceneManager.grid.visible = false;
      if (this.sceneManager.shadowPlane) this.sceneManager.shadowPlane.visible = false;
      if (this.gizmoManager?.gizmoGroup) this.gizmoManager.gizmoGroup.visible = false;
      if (this.sceneManager.cameraTrajectoryLine) this.sceneManager.cameraTrajectoryLine.visible = false;
      for (const hItem of savedOtherHelperLinesVis) {
        hItem.ch.visible = false;
      }

      const isHighQuality = Boolean(req.high_quality);
      // M2: optional offline quality for the beauty (shader) pass — absent => output identical to before.
      // Per camera group: groups[i].quality (Shots out camera settings) wins over the request-wide req.quality.
      // Q / qualityInfo are switched per group in the group loop below (setGroupQuality).
      let Q = null;
      let gpuQ = null;  // 0.8.7: quality of a WebGPU page (webgpu_look.js: tone map, exposure, bloom)
      let qualityInfo = null;
      const qualityByGroup = [];
      const cameraWarnings = [];  // requested cameras that could not be resolved (rendered through a fallback camera)
      const warnCamera = (requested, usedRec) => {
        if (cameraWarnings.some(w => w.requested === requested)) return;  // groups and the probe resolve the same name
        const msg = `requested camera "${requested}" not found; rendered with "${usedRec?.data?.name || usedRec?.data?.id}" instead`;
        console.warn('[RT 3D VP Studio] Shots out: ' + msg);
        cameraWarnings.push({ requested, used: usedRec?.data?.id || null, message: msg });
      };
      if (!this._qualityCache) this._qualityCache = {};
      this._qualityCache.autoEV = new Map();  // U5a: auto exposure is metered once per shot (and settings) of this request
      let skyIntensity = null;
      const ensureSky = (q) => {
        if (!q || !q.sky || skyIntensity === q.sky.intensity) return;
        try { this._qualityCache.skyRT?.dispose(); } catch (e) {}
        let sunDir = null;
        this.sceneManager.scene.traverse((o) => {
          if (!sunDir && o.isDirectionalLight && o.visible) {
            const tp = new THREE.Vector3();
            (o.target || { getWorldPosition: (v) => v.set(0, 0, 0) }).getWorldPosition(tp);
            sunDir = new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).sub(tp);
          }
        });
        this._qualityCache.skyRT = buildSkyEnvironment(THREE, this.sceneManager.renderer, q.sky.intensity, sunDir);
        skyIntensity = q.sky.intensity;
      };
      const setGroupQuality = (grp, gIdx) => {
        const own = grp && typeof grp === "object" && Object.prototype.hasOwnProperty.call(grp, "quality");
        // 0.8.7: the project's render_profile quality under the request / group quality (a group's own non-dict quality
        // stays as given) — the same merge for in-page (ComfyUI browser tab, standalone editor) and headless renders
        const raw = own ? grp.quality : req.quality;
        Q = normalizeQuality(own && (!raw || typeof raw !== 'object') ? raw : mergeQuality(this._renderProfile?.quality, raw));
        qualityInfo = Q ? { options: Q, frames: 0, samples: 0, ssaa: null, float: null, focus_m: [] } : null;
        qualityByGroup[gIdx] = qualityInfo;
        gpuQ = null;
        if (Q && this.sceneManager.renderer.isWebGPURenderer) { gpuQ = Q; Q = null; qualityInfo.renderer = 'webgpu'; }
        ensureSky(Q);
      };
      // v0.7.1 conditioning options
      const useBlobTransport = req.transport === "blob";
      const depthEncoding = String(req.depth_encoding || "disparity"); // "disparity16" | "disparity" | "legacy"
      const depthModeValue = depthEncoding === "legacy" ? 0.0 : 1.0;
      const depthPackValue = depthEncoding === "disparity16" ? 1.0 : 0.0;
      depthU = this.ensureDepthUniforms ? this.ensureDepthUniforms() : null;
      savedDepthUniforms = depthU ? { near: depthU.uDepthNear.value, far: depthU.uDepthFar.value, mode: depthU.uDepthMode.value, pack: depthU.uDepthPack.value } : null;
      let activeDepthRange = null;
      let depthCacheTag = "";
      const depthRangesByGroup = [];
      const fastW = Math.min(W, Math.max(64, parseInt(req.render_width, 10) || 640));
      const fastH = Math.max(64, Math.round(fastW * (H / Math.max(1, W))));
      const hqSsaaW = Math.min(2560, Math.round(W * 1.5));
      const hqSsaaH = Math.min(1440, Math.round(H * 1.5));

      if (!this._shotsOutFrameCache) {
        this._shotsOutFrameCache = new Map();
      }
      // 0.8.7: colorSpace per pass — depth / normal are data (linear), the others follow the renderer's output colour
      // space (sRGB in the standard profile: hex mask colours round-trip through colour management exactly)
      const getOrCreateOffscreenRT = (keyProp, tw, th, linearFilter, colorSpace = null) => {
        const filterMode = linearFilter ? THREE.LinearFilter : THREE.NearestFilter;
        const cs = colorSpace || this.sceneManager.renderer.outputColorSpace;
        if (colorSpace) keyProp += '_' + colorSpace;
        let rt = this[keyProp];
        if (!rt || rt.width !== tw || rt.height !== th || rt.texture?.minFilter !== filterMode || (rt.texture && rt.texture.colorSpace !== cs)) {
          if (rt) {
            try { rt.dispose(); } catch (e) {}
          }
          rt = new THREE.WebGLRenderTarget(tw, th, {
            minFilter: filterMode,
            magFilter: filterMode,
            format: THREE.RGBAFormat,
            type: THREE.UnsignedByteType,
            depthBuffer: true,
            stencilBuffer: false,
            samples: 0
          });
          if (cs && rt.texture) rt.texture.colorSpace = cs;
          this[keyProp] = rt;
        }
        return rt;
      };

      const stageCanvas = document.createElement("canvas");
      const stageCtx = stageCanvas.getContext("2d", { willReadFrequently: true });
      // canvases a WebGL pass is finished on while the next one renders (renderSingleFramePasses), made like the two above
      const finishCanvases = [], inflight = [];
      const newFinishCanvases = () => {
        const cap = document.createElement("canvas"), stage = document.createElement("canvas");
        cap.width = W; cap.height = H;
        return { cap, stage, capCtx: cap.getContext("2d", { willReadFrequently: true }), stageCtx: stage.getContext("2d", { willReadFrequently: true }) };
      };
      const savedShadowEnabled = this.sceneManager.renderer.shadowMap ? this.sceneManager.renderer.shadowMap.enabled : false;
      if (this.sceneManager.renderer.shadowMap && isHighQuality) {
        this.sceneManager.renderer.shadowMap.enabled = true;
        this.sceneManager.renderer.shadowMap.needsUpdate = true;
      }

      const savedPixelRatio = this.sceneManager.renderer.getPixelRatio ? this.sceneManager.renderer.getPixelRatio() : 1;
      this.sceneManager.renderer.setPixelRatio(1);
      this.sceneManager.renderer.setScissorTest(false);
      this.sceneManager._lastAppliedOffscreenMaterialMode = null;

      // 2. Apply stage_in / stage_edit object & light visibility filtering if provided
      const sd = req.scene_dict || {};
      if (Array.isArray(sd.objects) && (sd._filteredByStageEdit || sd.objects.length > 0)) {
        const allowedTopIds = new Set();
        const hiddenLayerIds = new Set();
        let stripLights = false;
        for (const o of sd.objects) {
          if (!o || !o.id) continue;
          const rawId = String(o.id).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, "");
          allowedTopIds.add(o.id);
          allowedTopIds.add(rawId);
          if (o.hiddenBySceneLayer) {
            hiddenLayerIds.add(o.id);
            hiddenLayerIds.add(rawId);
          }
          if (o.stripEmbeddedLights) stripLights = true;
        }
        for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
          if (!rec || !rec.data || rec.parentId) continue;
          const t = rec.data.type;
          if (t === "grid" || id === "grid_default" || t === "camera" || t === "camera_ref" || t === "camera_trajectory_curve" || t === "trajectory_control_point" || t === "trajectory_tangent_handle") {
            continue;
          }
          const m = rec.rig || rec.mesh;
          if (!m) continue;
          if (sd._filteredByStageEdit) {
            m.visible = allowedTopIds.has(id) && !hiddenLayerIds.has(id);
          } else if (hiddenLayerIds.has(id)) {
            m.visible = false;
          }
          if (stripLights && m.visible) {
            m.traverse((ch) => {
              if (ch.isLight) ch.visible = false;
            });
          }
        }
      }

      // Prefer stage_in filtered shots if Stage Edit filtered the shots, while syncing embeddedControlPackets from backend sdShots
      const liveShots = Array.isArray(this.cameraShots) ? this.cameraShots : [];
      const sdShots = Array.isArray(sd.camera_shots) ? sd.camera_shots : [];
      const matchLiveWithSdShot = (ls) => {
        if (!ls || sdShots.length === 0) return ls;
        const strippedLid = String(ls.id || '').replace(/^up_shot_/, '');
        const sdMatch = sdShots.find(s => s && (
          s.id === ls.id ||
          String(s.id || '').replace(/^up_shot_/, '') === strippedLid ||
          (s.name && s.name === ls.name && (!s.cameraName || s.cameraName === ls.cameraName))
        ));
        if (sdMatch && Array.isArray(sdMatch.embeddedControlPackets) && sdMatch.embeddedControlPackets.length > 0) {
          if (!Array.isArray(ls.embeddedControlPackets) || ls.embeddedControlPackets.length === 0 || ls.isFromStageIn) {
            ls.embeddedControlPackets = JSON.parse(JSON.stringify(sdMatch.embeddedControlPackets));
            ls._evaluatedPacketsCacheKey = null;
          }
        }
        return ls;
      };
      for (const ls of liveShots) matchLiveWithSdShot(ls);
      const allShots = (sd._filteredByStageEdit && sdShots.length > 0)
        ? sdShots.map(s => {
            const strippedSid = String(s?.id || '').replace(/^up_shot_/, '');
            return liveShots.find(ls => ls && (ls.id === s.id || String(ls.id || '').replace(/^up_shot_/, '') === strippedSid || ls.name === s.name)) || s;
          })
        : (liveShots.length > 0 ? liveShots : sdShots);

      const sceneCams = this.sceneManager.getCameras?.() || [];
      const getEnabledShotsForCamRec = (cRec, pool = allShots) => {
        if (!cRec || !cRec.data) return [];
        const cid = cRec.data.id;
        return pool.filter(s => {
          if (!s || s.enabled === false) return false;
          if (s.cameraId === cid) return true;
          const r = this.syncShotCameraMetadata?.(s);
          return r?.data?.id === cid;
        });
      };
      const buildCameraPlan = (cRec, customShots = null) => {
        const cid = cRec?.data?.id || this.sceneManager.activeCameraId || "director_cam_1";
        const cShots = Array.isArray(customShots) ? customShots : getEnabledShotsForCamRec(cRec, allShots);
        let st = 0;
        let ed = totalFrames;
        if (cShots.length > 0) {
          st = Math.max(0, Math.min(...cShots.map(s => parseInt(s.start !== undefined ? s.start : 0, 10) || 0)));
          ed = Math.min(totalFrames, Math.max(st + 1, ...cShots.map(s => parseInt(s.end !== undefined ? s.end : totalFrames, 10) || totalFrames)));
        }
        return {
          id: cid,
          cameraId: cid,
          cameraName: cRec?.data?.name || cid,
          camRec: cRec,
          start: st,
          end: ed,
          shotsPool: cShots
        };
      };
      const resolveCameraPlansForGroup = (selStr) => {
        const isAll = !selStr || selStr === "All Cameras (连续合并多机位)" || selStr === "All Shots (连续合并多镜头)" || selStr === "All Cameras" || selStr === "All Shots" || selStr === "ALL";
        if (isAll) {
          const camsWithShots = sceneCams.filter(c => getEnabledShotsForCamRec(c, allShots).length > 0);
          const chosenCams = camsWithShots.length > 0 ? camsWithShots : sceneCams;
          if (chosenCams.length > 0) {
            return chosenCams.map(c => buildCameraPlan(c));
          }
        } else {
          // 1. Match scene camera by name, qualifiedName, or id ("root.cam" and the legacy FBX "root:cam" are the same name)
          const normQ = (v) => String(v || '').replace(/:/g, '.');
          const matchedCam = sceneCams.find(c => c?.data && (c.data.name === selStr || c.data.id === selStr
              || (c.data.qualifiedName && normQ(c.data.qualifiedName) === normQ(selStr))
              || normQ(this.sceneManager.getCameraRootObjectInfo?.(c)?.qualifiedName) === normQ(selStr)))
            || this.sceneManager.resolveCameraRecordBySpec?.({ cameraId: selStr, cameraName: selStr, qualifiedCameraName: selStr });
          if (matchedCam) {
            return [buildCameraPlan(matchedCam)];
          }
          // 1b. Shot Edit rows record which camera a qualified name means ("test2.cam1" -> cam_test2_cam1). Needed when
          //     the camera's parent model is hidden by a Scene Layer: the camera stays, but its live qualified name
          //     loses the "test2." prefix, so step 1 cannot see it.
          const shotForCam = [...allShots, ...liveShots, ...sdShots].find(s => s && s.cameraId
            && ((s.qualifiedCameraName && normQ(s.qualifiedCameraName) === normQ(selStr)) || s.cameraName === selStr));
          if (shotForCam) {
            const cRec = this.sceneManager.sceneObjects.get(shotForCam.cameraId)
              || this.sceneManager.resolveCameraRecordBySpec?.({ cameraId: shotForCam.cameraId });
            if (cRec) return [buildCameraPlan(cRec)];
          }
          // 2. Backward-compatible fallback if a legacy Shot name/id was passed
          const foundShot = allShots.find(s => s && (s.name === selStr || s.id === selStr || s.rowId === selStr))
            || liveShots.find(s => s && (s.name === selStr || s.id === selStr || s.rowId === selStr))
            || sdShots.find(s => s && (s.name === selStr || s.id === selStr || s.rowId === selStr));
          if (foundShot) {
            const cRec = this.syncShotCameraMetadata?.(foundShot) || this.sceneManager.resolveCameraRecordBySpec?.(foundShot) || sceneCams[0];
            const targetRowKey = foundShot.rowId || foundShot.id;
            const segPool = allShots.length > 0 ? allShots : (liveShots.length > 0 ? liveShots : sdShots);
            const rowSegs = segPool
              .filter(s => s && ((s.rowId || s.id) === targetRowKey || (foundShot.name && s.name === foundShot.name)))
              .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
            return [buildCameraPlan(cRec, rowSegs.length > 0 ? rowSegs : [foundShot])];
          }
          if (sceneCams.length > 0) {
            // used to happen silently: the shot was rendered through a different camera than requested
            warnCamera(selStr, sceneCams[0]);
            return [buildCameraPlan(sceneCams[0])];
          }
        }
        const fallbackCam = (this.sceneManager.activeCameraId ? this.sceneManager.sceneObjects.get(this.sceneManager.activeCameraId) : null) || sceneCams[0];
        if (selStr && !isAll) warnCamera(selStr, fallbackCam);
        return [buildCameraPlan(fallbackCam)];
      };

      const renderPoseSkeletonToCtx = (camMesh) => {
        capCtx.fillStyle = "#000000";
        capCtx.fillRect(0, 0, W, H);
        if (!camMesh || !THREE) return;
        camMesh.updateMatrixWorld(true);
        camMesh.updateProjectionMatrix();

        const limbColors = [
          "#00d9ff", "#00f5a6", "#ffd933", "#ff5959", "#ff8c33", "#ffd933",
          "#59ff59", "#33d9ff", "#6673ff", "#f24dcc", "#f24dcc", "#f280e6",
          "#4df2cc", "#4df2cc", "#80f2e6"
        ];
        const v0 = new THREE.Vector3();
        const v1 = new THREE.Vector3();

        let colorIdx = 0;
        for (const [, rec] of this.sceneManager.sceneObjects.entries()) {
          if (!rec) continue;
          const m = rec.rig || rec.mesh;
          if (!m || !m.visible) continue;
          const bones = rec.bones || [];
          if (bones.length === 0) continue;

          m.updateMatrixWorld(true);
          capCtx.lineCap = "round";
          capCtx.lineWidth = Math.max(2, Math.round(W / 150));

          const baseJr = Math.max(3, Math.round(W / 130));
          const jointPts = [];
          for (const b of bones) {
            if (!b || !b.isBone) continue;
            if (this.isNonAnatomicalBone && this.isNonAnatomicalBone(rec, b)) continue;

            const relScale = this.getHumanoidBoneRelativeScale ? this.getHumanoidBoneRelativeScale(rec, b) : 1.0;
            const jRadius = Math.max(1.5, Math.round(baseJr * relScale));

            b.getWorldPosition(v0);
            const p0 = v0.clone().project(camMesh);
            if (p0.z >= -1 && p0.z <= 1) {
              const x0 = (p0.x * 0.5 + 0.5) * W;
              const y0 = (-p0.y * 0.5 + 0.5) * H;
              jointPts.push({ x: x0, y: y0, r: jRadius, color: limbColors[colorIdx % limbColors.length] });
              if (b.parent && b.parent.isBone) {
                const isParentNonAnat = this.isNonAnatomicalBone ? this.isNonAnatomicalBone(rec, b.parent) : false;
                if (!isParentNonAnat) {
                  b.parent.getWorldPosition(v1);
                  const p1 = v1.clone().project(camMesh);
                  if (p1.z >= -1 && p1.z <= 1) {
                    const x1 = (p1.x * 0.5 + 0.5) * W;
                    const y1 = (-p1.y * 0.5 + 0.5) * H;
                    capCtx.strokeStyle = limbColors[colorIdx % limbColors.length];
                    capCtx.beginPath();
                    capCtx.moveTo(x1, y1);
                    capCtx.lineTo(x0, y0);
                    capCtx.stroke();
                  }
                }
              }
              colorIdx++;
            }
          }
          for (const jp of jointPts) {
            capCtx.fillStyle = jp.color;
            capCtx.beginPath();
            capCtx.arc(jp.x, jp.y, jp.r || baseJr, 0, Math.PI * 2);
            capCtx.fill();
          }
        }
      };

      let evaluatedStaticSceneOnce = false;

      // v0.7.1: frame-state evaluation (animations + camera) is shared by rendering and the scene probe
      const applyFrameState = (shotObj, frameIdx) => {
        // a scene module's update may draw (reflections, sun maps) with the scene's own materials: not the last
        // frame's colour / depth / mask pass materials, which would otherwise still be on
        if (this.sceneModules?.entries.size) this.sceneManager.setOffscreenPassMaterialMode("shaded");
        if (this.engine) {
          this.engine.currentFrame = frameIdx;
        }
        // Only evaluate skeletal/object animations per-frame if the scene actually has animated objects (or on the first frame)
        if (hasAnimatedSceneObjects || !evaluatedStaticSceneOnce) {
          evaluatedStaticSceneOnce = true;
          this.updateModelAnimations?.(frameIdx, true);
          for (const [oid, orec] of this.sceneManager.sceneObjects.entries()) {
            if (!orec || !orec.data || orec.parentId) continue;
            const ot = orec.data.type;
            if (ot === "camera" || ot === "camera_ref" || ot === "grid") continue;
            if (orec.data.keyframes && Object.keys(orec.data.keyframes).length > 0 && this.engine) {
              const stObj = this.engine.evaluateObject(orec.data, frameIdx);
              this.sceneManager.updateObjectTransform(oid, stObj);
            }
          }
        }

        let camRec = shotObj?.camRec
          || (shotObj?.cameraId ? this.sceneManager.sceneObjects.get(shotObj.cameraId) : null)
          || this.syncShotCameraMetadata?.(shotObj)
          || this.sceneManager.resolveCameraRecordBySpec?.(shotObj)
          || (this.sceneManager.activeCameraId ? this.sceneManager.sceneObjects.get(this.sceneManager.activeCameraId) : null)
          || this.sceneManager.getCameras?.()?.[0];

        const camMesh = camRec?.mesh || this.sceneManager.directorCamera;
        if (camRec && camMesh) {
          const stCam = (this.evaluateCameraStateForCameraAtFrame && camRec.data?.id)
            ? this.evaluateCameraStateForCameraAtFrame(camRec.data.id, frameIdx, Array.isArray(shotObj?.shotsPool) ? shotObj.shotsPool : allShots)
            : this.evaluateCameraStateForShot?.(shotObj, frameIdx);
          if (stCam) {
            const rOrd = camRec.data?.rotationOrder || camMesh.rotation.order || "YXZ";
            camMesh.position.set(stCam.pos[0], stCam.pos[1], stCam.pos[2]);
            camMesh.rotation.order = rOrd;
            camMesh.rotation.set(
              stCam.rot[0] * Math.PI / 180,
              stCam.rot[1] * Math.PI / 180,
              stCam.rot[2] * Math.PI / 180,
              rOrd
            );
            if (stCam.fov && camMesh.isPerspectiveCamera) {
              camMesh.fov = stCam.fov;
            }
          }
          camMesh.aspect = W / H;
          camMesh.updateProjectionMatrix();
          camMesh.updateMatrixWorld(true);
        }

        this.sceneManager.updateCameraBackgroundPlanes?.();
        return camMesh;
      };

      // the depth range of one frame (measureDepthTrack), else the group's
      const depthRangeAt = (plan, frame) => {
        if (!activeDepthRange) return null;
        const i = activeDepthRange.index?.get(plan)?.get(frame);
        const r = (i !== undefined) ? activeDepthRange.frames[i] : null;
        return r ? { near: r[0], far: r[1] } : { near: activeDepthRange.near, far: activeDepthRange.far };
      };

      const renderSingleFramePasses = async (shotObj, frameIdx, passList) => {
        window.__rtHeadlessProgress = { frame: frameIdx };  // M2: reported by the headless heartbeat
        const camMesh = applyFrameState(shotObj, frameIdx);
        if (this.sceneModules?.entries.size) await this.sceneModules.settle();  // 0.8.7: streamed module content in place

        // Compute deterministic per-frame cache signature for this shot + camera pose + quality mode
        const camSig = camMesh
          ? `${camMesh.position.x.toFixed(3)},${camMesh.position.y.toFixed(3)},${camMesh.position.z.toFixed(3)}|${camMesh.rotation.x.toFixed(3)},${camMesh.rotation.y.toFixed(3)},${camMesh.rotation.z.toFixed(3)}|${(camMesh.fov || 50).toFixed(2)}`
          : 'nocam';
        const qTag = (isHighQuality ? "hq_ssaa" : "fast") + qualitySignature(Q);
        const sceneSig = hasAnimatedSceneObjects
          ? `${W}x${H}|${qTag}|${this._sceneRevisionCounter || 1}|${frameIdx}|${camSig}`
          : `${W}x${H}|${qTag}|${this._sceneRevisionCounter || 1}|${camSig}`;

        // v0.7.1: data passes (depth/normal/color/mask/pose/skeleton) are ALWAYS lossless PNG;
        // only beauty-style passes may use JPEG in fast mode. transport "blob" skips base64 entirely.
        const encodeCanvasForPass = async (modeKey, canvas = capCanvas) => {
          const lossy = !isHighQuality && !Q && (modeKey === "shader" || modeKey === "graybox" || modeKey === "checker" || modeKey === "wireframe");
          const mime = lossy ? "image/jpeg" : "image/png";
          const url = lossy ? canvas.toDataURL(mime, 0.9) : canvas.toDataURL(mime);
          if (!useBlobTransport) return url;
          // same bytes as toBlob, but toBlob waits for idle time (~17 ms/image headless) vs ~3 ms here
          const bin = atob(url.slice(url.indexOf(",") + 1));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return new Blob([bytes], { type: mime });
        };

        const outDataUrls = {};
        for (const pName of passList) {
          const modeKey = (pName === "shaded") ? "shader" : pName;
          const frameDepth = (modeKey === "depth") ? depthRangeAt(shotObj, frameIdx) : null;
          const cacheKey = `${sceneSig}|${modeKey}|${useBlobTransport ? "b" : "u"}|${modeKey === "depth" ? depthCacheTag + (frameDepth ? `:${frameDepth.near.toFixed(4)}:${frameDepth.far.toFixed(4)}` : "") : ""}`;
          if (this._shotsOutFrameCache && this._shotsOutFrameCache.has(cacheKey)) {
            outDataUrls[pName] = this._shotsOutFrameCache.get(cacheKey);
            continue;
          }

          if (modeKey === "pose" || modeKey === "skeleton") {
            // v0.7.1: "pose" = standard OpenPose COCO-18 (controlnet_aux colours); "skeleton" = legacy full-rig drawing
            if (modeKey === "pose" && typeof this.collectOpenPosePeople === "function") {
              const people = this.collectOpenPosePeople(camMesh, W, H);
              if (people.length > 0) {
                this.drawOpenPoseToCtx(capCtx, people, W, H);
              } else {
                renderPoseSkeletonToCtx(camMesh);
              }
            } else {
              renderPoseSkeletonToCtx(camMesh);
            }
            const encodedUrl = await encodeCanvasForPass(modeKey);
            outDataUrls[pName] = encodedUrl;
            if (this._shotsOutFrameCache) {
              if (this._shotsOutFrameCache.size > 600) {
                const oldestKey = this._shotsOutFrameCache.keys().next().value;
                this._shotsOutFrameCache.delete(oldestKey);
              }
              this._shotsOutFrameCache.set(cacheKey, encodedUrl);
            }
            continue;
          }

          if (modeKey === "shader" && Q) {
            const sm = this.sceneManager;
            const info = await renderBeautyQuality({
              THREE, renderer: sm.renderer, scene: sm.scene, W, H,
              applyFrameState: (t) => applyFrameState(shotObj, t),
              prepareShaderRender: async (cm, qW, qH) => {
                sm.updateGaussianSplats?.(cm);
                if (sm.grid) sm.grid.visible = false;
                if (sm.shadowPlane) sm.shadowPlane.visible = false;
                for (const hItem of savedOtherHelperLinesVis) hItem.ch.visible = false;
                for (const wItem of savedWireVis) wItem.ch.visible = true;
                sm.setOffscreenPassMaterialMode("shaded", cm);
                sm.scene.fog = savedFog;
                sm.renderer.setClearColor(0x0e1117, 1.0);
                await sm.prepareGaussianSplats?.(cm);
              },
              resolveFocus: (cm, t) => this._resolveCameraFocusDistance(cm),
              fps: req.fps || this.engine?.fps || 24,
              autoKey: String(shotObj?.id || shotObj?.rowId || shotObj?.qualifiedCameraName || shotObj?.cameraName || 'shot')
                + (Q.pathtrace ? '|pt' : '')
            }, Q, frameIdx, capCtx, this._qualityCache);
            // the other passes (and the probe) use the frame itself, not the last sub-frame / lens sample
            applyFrameState(shotObj, frameIdx);
            if (qualityInfo) {
              qualityInfo.frames += 1;
              qualityInfo.samples = info.samples;
              qualityInfo.ssaa = info.ssaa;
              qualityInfo.float = info.float;
              if (info.focus != null && qualityInfo.focus_m.length < 2000) qualityInfo.focus_m.push(Math.round(info.focus * 1000) / 1000);
              if (info.exposure_ev != null) qualityInfo.exposure_ev = info.exposure_ev;
              if (Q.post && this._qualityCache.postSkipped?.length) qualityInfo.post_skipped = this._qualityCache.postSkipped;
              if (info.pathtrace) {  // U5b: last frame's stats + running totals
                const tot = (qualityInfo.pathtrace?.total_seconds || 0) + (info.pathtrace.seconds || 0);
                qualityInfo.pathtrace = { ...info.pathtrace, total_seconds: Math.round(tot * 100) / 100 };
              }
            }
            const encodedQ = await encodeCanvasForPass(modeKey);
            outDataUrls[pName] = encodedQ;
            if (this._shotsOutFrameCache) {
              if (this._shotsOutFrameCache.size > 600) this._shotsOutFrameCache.delete(this._shotsOutFrameCache.keys().next().value);
              this._shotsOutFrameCache.set(cacheKey, encodedQ);
            }
            continue;
          }

          const isVisualAAPass = (modeKey === "shader" || modeKey === "graybox" || modeKey === "checker" || modeKey === "wireframe");
          const rW = isHighQuality ? (isVisualAAPass ? hqSsaaW : W) : fastW;
          const rH = isHighQuality ? (isVisualAAPass ? hqSsaaH : H) : fastH;
          const linearDataPass = (modeKey === "depth" || modeKey === "normal");
          const offscreenRT = getOrCreateOffscreenRT(
            isHighQuality ? (isVisualAAPass ? "_shotsOutRenderTargetHQ" : "_shotsOutRenderTargetExact") : "_shotsOutRenderTargetFast",
            rW, rH, isHighQuality && isVisualAAPass, linearDataPass ? THREE.LinearSRGBColorSpace : null
          );

          this.sceneManager.updateGaussianSplats?.(camMesh);

          // Enforce helper grid, shadowPlane, and scene helper lines hidden before every single offscreen render
          if (this.sceneManager.grid) this.sceneManager.grid.visible = false;
          if (this.sceneManager.shadowPlane) this.sceneManager.shadowPlane.visible = false;
          for (const hItem of savedOtherHelperLinesVis) {
            hItem.ch.visible = false;
          }
          // (the Grid object's wire overlay is a viewport aid: hidden with the other helper lines in every pass)
          for (const wItem of savedWireVis) {
            wItem.ch.visible = (modeKey === "shader");
          }

          if (modeKey === "shader") {
            this.sceneManager.setOffscreenPassMaterialMode("shaded", camMesh);
            this.sceneManager.scene.fog = savedFog;
            this.sceneManager.renderer.setClearColor(0x0e1117, 1.0);
          } else if (modeKey === "color") {
            this.sceneManager.setOffscreenPassMaterialMode("color", camMesh);
            this.sceneManager.scene.fog = null;
            this.sceneManager.renderer.setClearColor(0x000000, 1.0);
          } else if (modeKey === "graybox") {
            this.sceneManager.setOffscreenPassMaterialMode("graybox", camMesh);
            this.sceneManager.scene.fog = savedFog;
            this.sceneManager.renderer.setClearColor(0x0e1117, 1.0);
          } else if (modeKey === "depth") {
            if (depthU) {
              this.sceneManager._lockedDepthRange = frameDepth;
              depthU.uDepthMode.value = depthModeValue;
              depthU.uDepthPack.value = depthPackValue;
            }
            this.sceneManager.setOffscreenPassMaterialMode("depth", camMesh);
            this.sceneManager.scene.fog = null;
            this.sceneManager.renderer.setClearColor(0x000000, 1.0);
          } else if (modeKey === "normal") {
            this.sceneManager.setOffscreenPassMaterialMode("normal", camMesh);
            this.sceneManager.scene.fog = null;
            // 0.8.7: the flat normal (0.5, 0.5, 1) as a value — with colour management on, a hex clear colour would be
            // decoded from sRGB (0x80 -> 0.216) before it reaches the linear target
            this.sceneManager.renderer.setClearColor(new THREE.Color().setRGB(0.5019608, 0.5019608, 1, THREE.LinearSRGBColorSpace), 1.0);
          } else if (modeKey === "checker") {
            this.sceneManager.setOffscreenPassMaterialMode("checker", camMesh);
            this.sceneManager.scene.fog = savedFog;
            this.sceneManager.renderer.setClearColor(0x0e1117, 1.0);
          } else if (modeKey === "wireframe") {
            this.sceneManager.setOffscreenPassMaterialMode("wireframe", camMesh);
            this.sceneManager.scene.fog = null;
            this.sceneManager.renderer.setClearColor(0x0e1117, 1.0);
          } else if (modeKey === "mask") {
            this.sceneManager.setOffscreenPassMaterialMode("mask", camMesh);
            this.sceneManager.scene.fog = null;
            this.sceneManager.renderer.setClearColor(0x000000, 1.0);
          }
          // 0.8.9: splats built, in this pass's look and sorted for this camera before the frame is drawn
          await this.sceneManager.prepareGaussianSplats?.(camMesh);

          this.sceneManager.renderer.setSize(rW, rH, false);
          this.sceneManager.renderer.setViewport(0, 0, rW, rH);
          // v0.7.1: data passes must use their own clear colour (scene.background would paint navy into color/normal/mask)
          const isDataPass = (modeKey === "color" || modeKey === "depth" || modeKey === "normal" || modeKey === "mask");
          const savedSceneBg = this.sceneManager.scene.background, savedSceneBgNode = this.sceneManager.scene.backgroundNode;
          if (stageCanvas.width !== rW || stageCanvas.height !== rH) {
            stageCanvas.width = rW;
            stageCanvas.height = rH;
          }
          const R = this.sceneManager.renderer;
          if (R.isWebGPURenderer) {
            // 0.8.7 WebGPU: output colour space / tone mapping are applied only to the output target, so every pass renders
            // to an output render target (the canvas can't be used: drawImage of a WebGPU canvas reads back empty headless)
            let look = null;
            const modPosts = modeKey === "shader" ? (this.sceneModules?.posts || []) : [];
            if ((gpuQ || modPosts.length) && modeKey === "shader") {
              if (!this._gpuLook) { const { GpuLook } = await import('./webgpu_look.js?v=0.8.7&r=7'); this._gpuLook = new GpuLook(THREE, R); }
              look = this._gpuLook;
              await look.ensure(gpuQ, this.sceneManager.scene, camMesh, modPosts);
              if (qualityInfo) { qualityInfo.frames += 1; if (look.skipped.length) qualityInfo.webgpu_skipped = look.skipped; }
            }
            const savedOCS = R.outputColorSpace, savedTM = R.toneMapping;
            if (isDataPass) { R.outputColorSpace = linearDataPass ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace; R.toneMapping = THREE.NoToneMapping; }
            if (isDataPass) { this.sceneManager.scene.background = null; this.sceneManager.scene.backgroundNode = null; }
            const outRT = this._gpuOutRT || (this._gpuOutRT = new THREE.RenderTarget(rW, rH));
            if (outRT.width !== rW || outRT.height !== rH) outRT.setSize(rW, rH);
            R.setOutputRenderTarget(outRT);
            R.setRenderTarget(null);
            try { if (look) look.render(); else R.render(this.sceneManager.scene, camMesh); }
            finally { R.setOutputRenderTarget(null); }
            const px = await R.readRenderTargetPixelsAsync(outRT, 0, 0, rW, rH);  // sRGB bytes, rows top-first
            stageCtx.putImageData(new ImageData(new Uint8ClampedArray(px.buffer, px.byteOffset, px.byteLength), rW, rH), 0, 0);
            if (isDataPass) { this.sceneManager.scene.background = savedSceneBg; this.sceneManager.scene.backgroundNode = savedSceneBgNode; }
            R.outputColorSpace = savedOCS; R.toneMapping = savedTM;
            if (rW === W && rH === H) {
              capCtx.clearRect(0, 0, W, H);
              capCtx.drawImage(stageCanvas, 0, 0);
            } else {
              capCtx.imageSmoothingEnabled = isHighQuality && isVisualAAPass;
              if (capCtx.imageSmoothingEnabled) capCtx.imageSmoothingQuality = "high";
              capCtx.clearRect(0, 0, W, H);
              capCtx.drawImage(stageCanvas, 0, 0, rW, rH, 0, 0, W, H);
            }
          } else {
          R.setRenderTarget(offscreenRT);
          if (isDataPass) { this.sceneManager.scene.background = null; this.sceneManager.scene.backgroundNode = null; }
          this.sceneManager.renderer.clear(true, true, false);
          // 0.9: data passes are unlit: no shadow-map redraw for them (the shader pass of the frame draws its own)
          const shadowAuto = R.shadowMap.autoUpdate;
          if (isDataPass) R.shadowMap.autoUpdate = false;
          try { this.sceneManager.renderer.render(this.sceneManager.scene, camMesh); } finally { R.shadowMap.autoUpdate = shadowAuto; }
          if (isDataPass) { this.sceneManager.scene.background = savedSceneBg; this.sceneManager.scene.backgroundNode = savedSceneBgNode; }
          // 0.9: the pixels are copied into a GPU buffer right here (before the first await) and come back while the
          // next pass renders; flip / scale / encode then run on canvases of their own (not capCtx, the next image's)
          const rawPixelBuf = new Uint8Array(rW * rH * 4);
          const readback = this.sceneManager.renderer.readRenderTargetPixelsAsync(offscreenRT, 0, 0, rW, rH, rawPixelBuf);
          this.sceneManager.renderer.setRenderTarget(null);
          const done = readback.then(async () => {
            const fc = finishCanvases.pop() || newFinishCanvases();
            try {
              const flippedImgData = fc.stageCtx.createImageData(rW, rH);
              const flippedData = flippedImgData.data;
              const rowBytes = rW * 4;
              for (let y = 0; y < rH; y++) {
                const srcOff = (rH - 1 - y) * rowBytes;
                flippedData.set(rawPixelBuf.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
              }
              if (rW === W && rH === H) {
                fc.capCtx.putImageData(flippedImgData, 0, 0);
              } else {
                if (fc.stage.width !== rW || fc.stage.height !== rH) { fc.stage.width = rW; fc.stage.height = rH; }
                fc.stageCtx.putImageData(flippedImgData, 0, 0);
                fc.capCtx.imageSmoothingEnabled = isHighQuality && isVisualAAPass;
                if (fc.capCtx.imageSmoothingEnabled) fc.capCtx.imageSmoothingQuality = "high";
                fc.capCtx.clearRect(0, 0, W, H);
                fc.capCtx.drawImage(fc.stage, 0, 0, rW, rH, 0, 0, W, H);
              }
              return await encodeCanvasForPass(modeKey, fc.cap);
            } finally {
              finishCanvases.push(fc);
            }
          });
          outDataUrls[pName] = done;
          if (this._shotsOutFrameCache) {  // a later frame hitting this key waits for the same image
            if (this._shotsOutFrameCache.size > 600) this._shotsOutFrameCache.delete(this._shotsOutFrameCache.keys().next().value);
            this._shotsOutFrameCache.set(cacheKey, done);
            done.catch(() => { if (this._shotsOutFrameCache?.get(cacheKey) === done) this._shotsOutFrameCache.delete(cacheKey); });
          }
          inflight.push(done);
          if (inflight.length > 12) await inflight.shift();  // bounds the pixel buffers in flight
          continue;
          }  // WebGL
          const encodedUrl = await encodeCanvasForPass(modeKey);
          outDataUrls[pName] = encodedUrl;
          if (this._shotsOutFrameCache) {
            if (this._shotsOutFrameCache.size > 600) {
              const oldestKey = this._shotsOutFrameCache.keys().next().value;
              this._shotsOutFrameCache.delete(oldestKey);
            }
            this._shotsOutFrameCache.set(cacheKey, encodedUrl);
          }
        }
        return outDataUrls;  // 0.9: a WebGL pass's value may still be a promise (readback pipeline): callers await it
      };

      const outputs = [];
      let lastYieldTime = performance.now();
      const pickedFrames = (g) => {
        const set = Array.isArray(g?.frames) && g.frames.length ? new Set(g.frames.map(n => parseInt(n, 10))) : null;
        return set ? (f) => set.has(f) : () => true;
      };

      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const grp = groups[gIdx];
        setGroupQuality(grp, gIdx);
        const reqPasses = Array.isArray(grp.passes) && grp.passes.length > 0 ? grp.passes : ["shader"];
        const isFrameLinked = (grp.frame_linked !== false);
        const passLinkedArr = (Array.isArray(grp.pass_linked) && grp.pass_linked.length === reqPasses.length)
          ? grp.pass_linked
          : reqPasses.map(() => true);
        const linkedUniquePasses = Array.from(new Set(reqPasses.filter((_, idx) => passLinkedArr[idx] !== false)));
        const camSel = grp.camera || grp.shot;
        const camPlansToRun = resolveCameraPlansForGroup(camSel);
        // 0.8.7 single frames (rt_vp/render_request.resolve_frames): only these timeline frames of the sequence
        const keepFrame = pickedFrames(grp);
        // the plan and timeline frame of this group's single-frame row (`frame`)
        const singleFrameTarget = () => {
          let clampedF = Math.max(0, Math.min(totalFrames, parseInt(grp.frame, 10) || 0));
          let activePlanForF = camPlansToRun[0];
          if (camPlansToRun.length > 0 && activePlanForF) {
            const firstP = camPlansToRun[0];
            const lastP = camPlansToRun[camPlansToRun.length - 1];
            const stMin = Math.max(0, parseInt(firstP.start !== undefined ? firstP.start : 0, 10) || 0);
            const edMax = Math.max(stMin + 1, parseInt(lastP.end !== undefined ? lastP.end : totalFrames, 10) || totalFrames);
            if (clampedF < stMin || clampedF >= edMax) {
              clampedF = stMin;
            }
            for (const pCand of camPlansToRun) {
              const st = pCand.start !== undefined ? pCand.start : 0;
              const ed = pCand.end !== undefined ? pCand.end : totalFrames;
              if (clampedF >= st && clampedF <= ed) {
                activePlanForF = pCand;
                break;
              }
            }
          }
          return [activePlanForF, clampedF];
        };

        // v0.7.1: depth ranges measured from the visible pixels; 0.8.7: one per frame, smoothed over time
        // (vp_conditioning.measureDepthTrack)
        activeDepthRange = null;
        if (depthModeValue > 0.5 && reqPasses.includes("depth") && typeof this.measureDepthTrack === "function") {
          const seq = [];
          for (const cPlan of camPlansToRun) {
            const sS = Math.max(0, parseInt(cPlan.start ?? 0, 10) || 0);
            const sE = Math.max(sS + 1, parseInt(cPlan.end ?? totalFrames, 10) || totalFrames);
            for (let f = sS; f < sE; f++) if (keepFrame(f)) seq.push({ plan: cPlan, frame: f });
          }
          // 0.9: a preview (capture_preview) outputs only the single-frame row: only that frame's range is measured
          let wanted = null;
          if (req.preview && isFrameLinked && reqPasses[0] === "depth" && !linkedUniquePasses.includes("depth")) {
            const [tPlan, tFrame] = singleFrameTarget();
            const i = seq.findIndex(it => it.plan === tPlan && it.frame === tFrame);
            if (i >= 0) wanted = new Set([i]);
          }
          try {
            activeDepthRange = await this.measureDepthTrack(seq, applyFrameState, parseFloat(req.fps) || this.engine?.fps || 24, wanted);
            const byPlan = new Map();
            seq.forEach((it, i) => { if (!byPlan.has(it.plan)) byPlan.set(it.plan, new Map()); byPlan.get(it.plan).set(it.frame, i); });
            activeDepthRange.index = byPlan;
          } catch (e) {
            console.warn("[RT 3D VP Studio] depth range:", e);
            activeDepthRange = null;
          }
          this.sceneManager._lastAppliedOffscreenMaterialMode = null;
        }
        depthRangesByGroup[gIdx] = activeDepthRange && {
          near: activeDepthRange.near, far: activeDepthRange.far, measured: activeDepthRange.measured,
          frames: activeDepthRange.frames.filter(Boolean).map(([n, f]) => [+n.toFixed(5), +f.toFixed(4)]), cuts: activeDepthRange.cuts,
        };
        depthCacheTag = depthEncoding;

        // 1. Single frame output for this group's `frame` row (only rendered if the single-frame port is connected)
        if (isFrameLinked) {
          const firstPass = reqPasses[0];
          const [activePlanForF, clampedF] = singleFrameTarget();
          const singleRes = await renderSingleFramePasses(activePlanForF, clampedF, [firstPass]);
          outputs.push([await singleRes[firstPass]]);
        } else {
          outputs.push(["__SKIP__"]);
        }

        // 2. Sequence outputs for each pass row in this group (only rendered for pass ports that are actually connected!)
        if (linkedUniquePasses.length === 0) {
          for (let pi = 0; pi < reqPasses.length; pi++) {
            outputs.push(["__SKIP__"]);
          }
        } else {
          const seqByPass = {};
          for (const up of linkedUniquePasses) seqByPass[up] = [];

          for (const cPlan of camPlansToRun) {
            const sStart = Math.max(0, parseInt(cPlan.start !== undefined ? cPlan.start : 0, 10) || 0);
            const sEnd = Math.max(sStart + 1, parseInt(cPlan.end !== undefined ? cPlan.end : totalFrames, 10) || totalFrames);
            for (let f = sStart; f < sEnd; f++) {
              if (!keepFrame(f)) continue;
              const fRes = await renderSingleFramePasses(cPlan, f, linkedUniquePasses);
              for (const up of linkedUniquePasses) {
                seqByPass[up].push(fRes[up]);
              }
              if (performance.now() - lastYieldTime > 32) {
                await new Promise(r => setTimeout(r, 0));
                lastYieldTime = performance.now();
              }
            }
          }

          for (const up of linkedUniquePasses) seqByPass[up] = await Promise.all(seqByPass[up]);
          for (let pi = 0; pi < reqPasses.length; pi++) {
            const pName = reqPasses[pi];
            if (passLinkedArr[pi] !== false && seqByPass[pName]) {
              outputs.push(seqByPass[pName]);
            } else {
              outputs.push(["__SKIP__"]);
            }
          }
        }
      }

      // v0.7.1 scene probe: exact camera matrices + per-object 2D data + OpenPose keypoints for one group
      const probeIdx = (req.probe && Number.isInteger(req.probe.group_index)) ? req.probe.group_index : null;
      if (probeIdx !== null && groups[probeIdx]) {
        const pg = groups[probeIdx];
        const plans = resolveCameraPlansForGroup(pg.camera || pg.shot);
        const keepProbe = pickedFrames(pg);
        const colorMap = this.getAgentColorPassMap ? this.getAgentColorPassMap() : {};
        const withObjects = req.probe.objects !== false;
        const withPose = req.probe.pose !== false;
        const frames = [];
        for (const cPlan of plans) {
          const sS = Math.max(0, parseInt(cPlan.start ?? 0, 10) || 0);
          const sE = Math.max(sS + 1, parseInt(cPlan.end ?? totalFrames, 10) || totalFrames);
          for (let f = sS; f < sE; f++) {
            if (!keepProbe(f)) continue;
            const camMesh = applyFrameState(cPlan, f);
            if (!camMesh) continue;
            camMesh.updateMatrixWorld(true);
            const fr = {
              frame: f,
              camera_id: cPlan.cameraId,
              camera_name: cPlan.cameraName,
              c2w_gl: Array.from(camMesh.matrixWorld.elements), // column-major, OpenGL / Three.js convention
              fov: camMesh.fov || 50,
              aspect: camMesh.aspect || (W / H),
              near: camMesh.near,
              far: camMesh.far
            };
            if (withObjects && this.probeObjects2D) fr.objects = this.probeObjects2D(camMesh, W, H, colorMap);
            if (withPose && this.collectOpenPosePeople) fr.people = this.collectOpenPosePeople(camMesh, W, H);
            frames.push(fr);
            if (performance.now() - lastYieldTime > 32) {
              await new Promise(r => setTimeout(r, 0));
              lastYieldTime = performance.now();
            }
          }
        }
        outputs.probe = {
          schema: "rt-probe/1",
          group_index: probeIdx,
          width: W,
          height: H,
          fps: parseInt(req.fps, 10) || this.engine?.fps || 24,
          color_map: colorMap,
          frames
        };
      }
      outputs.encodings = {
        depth: depthEncoding === "disparity16" ? "rg16_disparity" : (depthEncoding === "legacy" ? "gray_legacy" : "gray_disparity"),
        depth_ranges: depthRangesByGroup,
        // v0.7.4: Scene Layer -> `mask` pass colour, so Shots out `object mask` matches layers by id, not list position
        layer_mask_colors: this.sceneManager?.getSemanticLayerMaskColors?.() || []
      };
      // `quality`: the first group with settings (single-shot renders: that shot); `quality_by_group` when several
      const qFirst = qualityByGroup.find(Boolean);
      if (qFirst) outputs.encodings.quality = qFirst;
      if (groups.length > 1 && qFirst) outputs.encodings.quality_by_group = qualityByGroup.map(x => x || null);
      if (cameraWarnings.length) outputs.encodings.camera_warnings = cameraWarnings;
      return outputs;
    } finally {
      this._isRenderingShotsOutOffscreen = false;
      this.sceneManager._lockedDepthRange = null;
      if (depthU && savedDepthUniforms) {
        depthU.uDepthNear.value = savedDepthUniforms.near;
        depthU.uDepthFar.value = savedDepthUniforms.far;
        depthU.uDepthMode.value = savedDepthUniforms.mode;
        depthU.uDepthPack.value = savedDepthUniforms.pack;
      }
      try {
        this.sceneManager.renderer.setRenderTarget(null);
        this.sceneManager.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        if (this.sceneManager.renderer.shadowMap) {
          this.sceneManager.renderer.shadowMap.enabled = savedShadowEnabled;
        }
      } catch (e) {}
      this.sceneManager._lastAppliedOffscreenMaterialMode = null;
      // Restore all saved viewport & scene state
      for (const hItem of savedOtherHelperLinesVis) {
        hItem.ch.visible = hItem.vis;
      }
      for (const wItem of savedWireVis) {
        wItem.ch.visible = wItem.vis;
      }
      for (const [id, vis] of savedObjVis.entries()) {
        const rec = this.sceneManager.sceneObjects.get(id);
        const m = rec?.rig || rec?.mesh;
        if (m) {
          m.visible = vis;
          m.traverse?.((ch) => {
            if (ch.isLight) ch.visible = true;
          });
        }
      }
      this.sceneManager.scene.fog = savedFog;
      this.sceneManager.userHideHelpers = savedUserHideHelpers;
      this.sceneManager.setViewportDisplayMode(savedDisplayMode);
      this.sceneManager.setHelpersVisible(savedHelpersVisible);
      if (this.sceneManager.grid) this.sceneManager.grid.visible = savedGridVis;
      if (this.sceneManager.shadowPlane) this.sceneManager.shadowPlane.visible = savedShadowPlaneVis;
      if (this.gizmoManager?.gizmoGroup) this.gizmoManager.gizmoGroup.visible = savedGizmoVis;
      if (this.engine) {
        this.engine.setFrame(savedFrame);
        this.updateModelAnimations?.(savedFrame);
      }
      this.updateAspectFrame?.();
      this.sceneManager?.onWindowResize?.();
      this.sceneManager.renderNow();  // the viewport is back before the overlay goes
      if (freezeOverlayCanvas) {
        freezeOverlayCanvas.remove();
        freezeOverlayCanvas = null;
      }
    }
  }

}

export function applySceneIOMixin(TargetClass) {
  for (const key of Object.getOwnPropertyNames(SceneIOModule.prototype)) {
    if (key !== 'constructor') {
      TargetClass.prototype[key] = SceneIOModule.prototype[key];
    }
  }
}
