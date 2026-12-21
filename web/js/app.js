/* RT 3D VP Studio v0.7.1 */
import { KeyframeEngine } from './keyframe_engine.js?v=0.8.6&r=1';
import { SceneManager } from './scene_manager.js?v=0.9.1&r=7';
import { CurveEditorComponent } from './curve_editor.js?v=0.8.6&r=2';
import { GizmoManager } from './gizmo_manager.js?v=0.8.6&r=1';
import { applySceneIOMixin } from './scene_io.js?v=0.9.1&r=7';
import { mergeQuality } from './render_quality.js?v=0.9.1&r=1';
import { applyEnvironment, normalizeEnvironment, matchEnvPreset, ENV_PRESETS } from './environment.js?v=0.8.6&r=1';
import { applyMaterial, normalizeMaterial, MATERIAL_PRESETS, MATERIAL_KEYS, texturesReady } from './materials.js?v=0.9.1&r=1';
import { applyInspectorUIMixin } from './inspector_ui.js?v=0.8.9&r=1';
import { applyShotMotion, shotMotion, MOTION_PRESETS, MOTION_KEYS } from './motion_panel.js?v=0.8.6&r=1';
import { TrackAudioPlayer } from './audio_tracks.js?v=0.8.7&r=1';
import { applyModelLoaderMixin } from './model_loader.js?v=0.9.1&r=1';
import { applyTrackManagerMixin } from './track_manager.js?v=0.8.9&r=8';
import { applyVPConditioningMixin } from './vp_conditioning.js?v=0.8.9&r=2';
import { applyWorldGenMixin, WORLDGEN_OPS } from './worldgen.js?v=0.9.1&r=5';
// Grid object (type 'plane'): agent object_type aliases
const PLANE_TYPES = ['plane', 'floor', 'ground', 'grid_plane'];
// View state: where the user looks, how the viewport is split, the playhead. Saved with the scene but not part of the
// undo history: undo / redo restore the document and leave the view as it is.
const VIEW_STATE_KEYS = ['orbit_camera', 'cardinal_state', 'camera_mode', 'viewport_layout', 'split_ratio', 'split_ratio_v',
  'pane_views', 'pane_camera_ids', 'pane_shot_names', 'pane_shot_ids', 'pane_pass_modes', 'active_pane_index',
  'current_frame', 'viewport_display_mode', 'user_hide_helpers', 'viewport_fx'];

export class SceneKeyframeApp {
  constructor(THREE, OrbitControls, TransformControls) {
    this.THREE = THREE;
    this.OrbitControls = OrbitControls;
    this.TransformControls = TransformControls;
    window.studioApp = this;

    this.engine = new KeyframeEngine(120, 24);
    this.realtimePlayback = true;
    this.audioSyncPlayback = true;
    this._rtFrameAccumulator = 0;
    this.canvas = document.getElementById('three-canvas');
    if (this.canvas) {
      this.canvas.addEventListener('pointerdown', () => {
        this.activeSelectionContext = 'viewport';
        if (this.curveEditor) {
          this.curveEditor.selectedKnot = null;
          this.curveEditor.selectedKnots = [];
        }
      });
    }
    this.initialFitAspectFrame();
    this.sceneManager = new SceneManager(this.canvas, THREE, OrbitControls, TransformControls);
    this.gizmoManager = new GizmoManager(this.sceneManager, this.engine);
    this.sceneManager.gizmoManager = this.gizmoManager;
    this.sceneManager.app = this;
    
    const curveContainer = document.getElementById('curve-editor-container') || document.querySelector('.timeline-dock');
    this.curveEditor = new CurveEditorComponent(curveContainer, this.engine, this.sceneManager, () => {
      this.needsFrameEvaluation = true;
      this.notifyChange();
    });

    this.sceneManager.inspectorUpdateCallback = () => {
      this.updateInspectorTransformsOnly();
      this.captureCameraBaseStagingPose();
    };
    const urlParams = new URLSearchParams(window.location.search || '');
    const initialRole = urlParams.get('role') || 'director';
    this.workspaceRoleMode = (initialRole === 'stage') ? 'stage' : 'director';
    this.targetProfile = 'minmax_h3';

    this.animationMixers = [];
    this.isUserScrubbing = false;
    this.needsFrameEvaluation = true;
    this.isPoseMode = false;
    this.activePoseCharacterId = null;
    this.selectedBone = null;

    // Scene Layers & Shot Edit state (0.8.5: one Shot Edit panel, one track per camera)
    this.sceneLayers = [];
    this.cameraShots = [];
    this.selectedSceneLayerId = null;
    this.selectedCameraShotId = null;
    this.sceneLayersCollapsed = false;
    this.cameraShotsCollapsed = false;
    this.activeShotCameraPickId = null;
    this.activeSceneLayerPick = null;
    this.shotRippleEnabled = true;
    this._sceneRevisionCounter = 1;
    this.connectedCameraControlsMap = {};
    this.connectedCameraControlPorts = [];
    this._targetPickSourceNodeId = null;

    // 3D Asset Library State (used in 🏛️3D Stage)
    this.libraryAssets = [];
    this.currentAssetFolder = '';
    this.assetSearchTerm = '';
    this.selectedAssetCardId = null;
    this.assetViewMode = 'grid';
    this.assetSortOrder = 'name_asc';

    // Undo / Redo History Stack (synced with ComfyUI Undo/Redo)
    this.undoStack = [];
    this.redoStack = [];
    this._isPerformingUndoRedo = false;
    this._maxUndoSteps = 50;

    // v0.7.1: interaction epoch for exportSceneJSONCached() — any user input or parent/agent message
    // inside the studio invalidates the serialize cache, so a cached export is never stale.
    this._serializeEpoch = 0;
    const bumpSerializeEpoch = () => { this._serializeEpoch++; };
    for (const evName of ['pointerup', 'pointermove', 'keyup', 'wheel', 'message', 'change', 'input']) {
      window.addEventListener(evName, bumpSerializeEpoch, true);
    }

    window.addEventListener('pointerdown', () => {
      try {
        window.focus();
        window.parent?.postMessage({ type: 'STUDIO_FOCUSED' }, '*');
      } catch (e) {}
    }, true);

    // Connect frame update: sync scrubber slider and model animations
    this.engine.onFrameUpdate((frame) => {
      for (const [oid, r] of this.sceneManager.sceneObjects.entries()) {
        if (r && r._hasUnrecordedMouseAdjustment && (this.engine.isPlaying || (r._unrecordedPose && r._unrecordedPose.frame !== frame))) {
          r._hasUnrecordedMouseAdjustment = false;
          r._unrecordedPose = null;
          if (r.data && (r.data.type === 'camera' || r.data.type === 'camera_ref')) {
            const st = this.engine.evaluateObject(r.data, frame);
            if (st) this.sceneManager.updateObjectTransform(oid, st);
          }
        }
      }
      const frameEl = document.getElementById('display-current-frame');
      if (frameEl) frameEl.textContent = String(Math.round(frame));

      const scrubber = document.getElementById('timeline-scrubber');
      if (scrubber && !this.isUserScrubbing) {
        scrubber.value = frame;
      }

      this.updateModelAnimations(frame);
      this.updateInspectorTransformsOnly();
      this.sceneManager.render();

      if (this.curveEditor) {
        this.curveEditor.draw();
      }
      this.updateCameraShotsTimelinePlayhead?.(frame);
    });

    // Connect real-time gizmo transformation callbacks
    this.gizmoManager.onTransforming = () => {
      this.updateInspectorTransformsOnly();
      this.captureCameraBaseStagingPose();
      if (this.isPoseMode && this.selectedBone) {
        const rx = document.getElementById('bone-rot-x');
        const ry = document.getElementById('bone-rot-y');
        const rz = document.getElementById('bone-rot-z');
        if (rx) rx.value = (this.selectedBone.rotation.x * 180 / Math.PI).toFixed(1);
        if (ry) ry.value = (this.selectedBone.rotation.y * 180 / Math.PI).toFixed(1);
        if (rz) rz.value = (this.selectedBone.rotation.z * 180 / Math.PI).toFixed(1);
        if (this.activePoseCharacterId) {
          const rec = this.sceneManager.sceneObjects.get(this.activePoseCharacterId);
          if (rec) this.sceneManager.updateJointMarkers(rec);
        }
      }
    };

    this.initLocalOverrides();
    this._hasUserInteractedSinceRestore = false;
    const markUserInteracted = () => {
      if (this.isReadyForSync && !this.isRestoringScene && !this._isImportingSceneIn && !this._isPerformingUndoRedo) {
        this._hasUserInteractedSinceRestore = true;
      }
    };
    ["pointerdown", "keydown", "wheel", "input", "change", "drop"].forEach(evtName => {
      window.addEventListener(evtName, markUserInteracted, { capture: true, passive: true });
    });

    this.gizmoManager.onTransformComplete = () => {
      this._hasUserInteractedSinceRestore = true;
      const selId = this.sceneManager.selectedObjectId;
      const rec = selId ? this.sceneManager.sceneObjects.get(selId) : null;
      if (rec && rec.data) {
        if ((rec.data.type === 'camera' || rec.data.type === 'camera_ref') && rec._hasUnrecordedMouseAdjustment) {
          this.updateInspectorTransformsOnly();
          this.sceneManager.render();
          return;
        }
        rec.data.userModifiedTransform = true;
        rec.data.userEditedWithGizmo = true;
        if (rec.data.type === 'group' || rec.isFbxImported) {
          rec.data.userTransformedGroup = true;
        }
        const patch = { userModifiedTransform: true, userEditedWithGizmo: true };
        if (rec.data.userTransformedGroup) patch.userTransformedGroup = true;
        if (rec.data.pos) patch.pos = [...rec.data.pos];
        if (rec.data.rot) patch.rot = [...rec.data.rot];
        if (rec.data.scale) patch.scale = [...rec.data.scale];
        if (rec.basePose) patch.basePose = JSON.parse(JSON.stringify(rec.basePose));
        if (rec.data.keyframes && Object.keys(rec.data.keyframes).length > 0 && this.engine.autoKey) {
          patch.keyframes = JSON.parse(JSON.stringify(rec.data.keyframes));
        }
        if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
          this.recordCameraEditForActiveShotOrDefault?.(selId, patch);
        } else {
          this.recordLocalOverride(selId, patch);
        }
      }
      this.curveEditor.draw();
      this.notifyChange({ immediateUndo: true });
    };

    try {
      this.bindUI();
      if (this.workspaceRoleMode !== 'stage') {
        this.initMotionPresetHandlers();
      }
      this.bindKeyboardShortcuts();
      this.initDefaultScene();
      this.applyRoleDOMCleanup(this.workspaceRoleMode);
      this.startAnimationLoop();
    } catch (e) {
      console.error("Critical error in SceneKeyframeApp initialization:", e);
    }

    // Synchronization from parent window (aspect ratio, camera updates, live input preview)
    window.addEventListener('message', (e) => {
      if (e.data?.type === 'UPDATE_TIME_SETTINGS' && e.data.time_locked === false && e.data.unlock_only) {
        // 0.8.5: no upstream time date any more -> the stage's own range (playback bar / agent) applies again
        this.setTimeRangeLock(false);
      } else if (e.data?.type === 'UPDATE_TIME_SETTINGS' || e.data?.type === 'UPDATE_TOTAL_FRAMES') {
        if (e.data.from_external_sync && e.data.time_locked !== false) this.setTimeRangeLock(true);
        const sf = e.data.start_frame !== undefined ? e.data.start_frame : (e.data.startFrame !== undefined ? e.data.startFrame : 0);
        const tf = e.data.end_frame || e.data.total_frames || e.data.totalFrames || 120;
        const fps = e.data.fps || 24;
        this.setTotalFrames(tf, fps, !!e.data.from_external_sync, sf);

      } else if (e.data?.type === 'START_PICK_TARGET') {
        this._targetPickSourceNodeId = e.data.source_node_id !== undefined ? e.data.source_node_id : null;
        this._targetPickSourceCameraId = null;
        this.startTargetPickMode(null);
        try { window.focus(); } catch (err) {}
      } else if (e.data?.type === 'CANCEL_PICK_TARGET') {
        this._targetPickSourceNodeId = null;
        this._targetPickSourceCameraId = null;
        this.cancelTargetPick();
      } else if (e.data?.type === 'ESCAPE_CANCEL_ALL') {
        this.cancelAllDropdownsAndPicks(false);
      } else if (e.data?.type === 'SYNC_STAGE_CAMERA_CONTROLS') {
        this.syncStageCameraControls(e.data.controls || {}, e.data.ports || []);
      } else if (e.data?.type === 'SYNC_STAGE_PORT_LAYERS') {
        this.syncStagePortLayers(e.data.connected_ports || []);
      } else if (e.data?.type === 'SPARK_STUDIO_UNDO') {
        this.undo();
      } else if (e.data?.type === 'SPARK_STUDIO_REDO') {
        this.redo();
      } else if (e.data?.type === 'UPDATE_ASPECT_RATIO') {
        const w = e.data.width || 1280;
        const h = e.data.height || 720;
        this.setResolution(w, h);

      } else if (e.data?.type === "CLEAR_SCENE_IN_SNAPSHOT") {
        this.clearSceneInSnapshot();
      } else if (e.data?.type === "SYNC_EXTERNAL_MODEL_URLS") {
        this.syncExternalModelConnections(e.data.models || []);
      } else if (e.data?.type === "SEED_UPSTREAM_SCENE_BASELINE") {
        if (e.data.scene_dict) {
          this.seedUpstreamSceneBaseline?.(e.data.scene_dict);
        }
      } else if (e.data?.type === "IMPORT_SCENE_IN_SNAPSHOT") {
        if (e.data.scene_dict) {
          this.importSceneInSnapshot(e.data.scene_dict);
        }
      } else if (e.data?.type === "RTVP_PROJECT_REVISION") {
        // S1 (0.8.2): the host saved this scene into its project; later exports carry the new revision
        if (e.data.file) this._projectLink = { file: String(e.data.file), revision: parseInt(e.data.revision, 10) || 0 };
      } else if (e.data?.type === "INIT_SCENE_DATA" || e.data?.type === "UPDATE_SCENE_DATA") {
        this.checkCoreFresh();
        if (e.data.scene_dict && typeof e.data.scene_dict === "object" && Object.keys(e.data.scene_dict).length > 0) {
          // 0.8.7: renderer / three build / lighting are fixed per page: restart for the scene's render profile (the host
          // sends the scene again on STUDIO_READY); no SCENE_RESTORED_ACK from this page
          const isSceneIn = e.data.type === "UPDATE_SCENE_DATA" && e.data.is_scene_in;
          const want = isSceneIn ? null : this.renderProfilePageWant(e.data.scene_dict.render_profile);
          if (want && this.reloadPageForRenderProfile(want)) return;
          if (!want) { try { for (const k of Object.keys(sessionStorage)) if (k.startsWith('rtvp_profile_reload:')) sessionStorage.removeItem(k); } catch (err) {} }
          if (isSceneIn) {
            this.importSceneInSnapshot(e.data.scene_dict);
          } else {
            this.loadSceneData(e.data.scene_dict, false);
          }
        }
        this.isReadyForSync = true;
        if (this.undoStack.length === 0) {
          this.recordUndoSnapshot(this.exportSceneJSON());
        }
        window.parent?.postMessage({ type: 'SCENE_RESTORED_ACK' }, '*');
      } else if (e.data?.type === "LOAD_3D_MODEL_URL" && e.data.url) {
        this.handleExternalModelConnection(e.data.url, e.data.filename);
      } else if (e.data?.type === "SET_WORKSPACE_ROLE_MODE" && e.data.role) {
        this.setWorkspaceRoleMode(e.data.role);
      }
    });

    this.isReadyForSync = false;
    this.checkCoreFresh();  // the files this page loaded with
    window.addEventListener('focus', () => this.checkCoreFresh());

    // Notify parent window that 3D Studio is fully initialized and ready
    setTimeout(() => {
      window.parent?.postMessage({ type: 'STUDIO_READY' }, '*');
      this.updateAspectFrame();
    }, 150);

    window.addEventListener('resize', () => {
      this.updateAspectFrame();
    });

    const stage = document.querySelector('.viewport-stage');
    const topHeader = document.querySelector('.top-header');
    if (stage && window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        this.updateAspectFrame();
      });
      ro.observe(stage);
      if (topHeader) ro.observe(topHeader);
    }
  }

  _normalizeOverrideLedger(src = null) {
    const rawDel = Array.isArray(src?.deletedIds)
      ? src.deletedIds
      : (Array.isArray(src?.deletedUpstreamIds) ? src.deletedUpstreamIds : []);
    const rawDelShots = Array.isArray(src?.deletedUpstreamShotIds) ? src.deletedUpstreamShotIds : [];
    const rawDetachedCams = Array.isArray(src?.detachedUpstreamCameraIds) ? src.detachedUpstreamCameraIds : [];
    const rawMods = (src?.modifiedObjects && typeof src.modifiedObjects === 'object')
      ? src.modifiedObjects
      : ((src?.objects && typeof src.objects === 'object') ? src.objects : {});
    return {
      deletedIds: Array.from(new Set(rawDel.filter(Boolean))),
      deletedUpstreamShotIds: Array.from(new Set(rawDelShots.filter(Boolean))),
      detachedUpstreamCameraIds: Array.from(new Set(rawDetachedCams.filter(Boolean))),
      modifiedObjects: JSON.parse(JSON.stringify(rawMods)),
      directorLighting: src?.directorLighting || src?.lighting || null
    };
  }

  initLocalOverrides(saved = null, savedUpstream = null) {
    this.localOverrides = this._normalizeOverrideLedger(saved);
    if (savedUpstream !== undefined && savedUpstream !== null) {
      this.upstreamOverrides = this._normalizeOverrideLedger(savedUpstream);
    } else if (!this.upstreamOverrides) {
      this.upstreamOverrides = this._normalizeOverrideLedger(null);
    }
  }

  mergeOverrideLedgers(baseLedger, topLedger) {
    const b = this._normalizeOverrideLedger(baseLedger);
    const t = this._normalizeOverrideLedger(topLedger);
    const mergedDeleted = Array.from(new Set([...b.deletedIds, ...t.deletedIds]));
    const mergedMods = {};
    const allIds = new Set([...Object.keys(b.modifiedObjects || {}), ...Object.keys(t.modifiedObjects || {})]);

    for (const oid of allIds) {
      const bObj = b.modifiedObjects?.[oid];
      const tObj = t.modifiedObjects?.[oid];
      if (bObj && !tObj) {
        mergedMods[oid] = JSON.parse(JSON.stringify(bObj));
      } else if (!bObj && tObj) {
        mergedMods[oid] = JSON.parse(JSON.stringify(tObj));
      } else if (bObj && tObj) {
        const combined = {
          ...JSON.parse(JSON.stringify(bObj)),
          ...JSON.parse(JSON.stringify(tObj))
        };
        if (bObj.childTransforms || tObj.childTransforms) {
          combined.childTransforms = {
            ...(bObj.childTransforms ? JSON.parse(JSON.stringify(bObj.childTransforms)) : {}),
            ...(tObj.childTransforms ? JSON.parse(JSON.stringify(tObj.childTransforms)) : {})
          };
        }
        if (bObj.childColors || tObj.childColors) {
          combined.childColors = {
            ...(bObj.childColors ? JSON.parse(JSON.stringify(bObj.childColors)) : {}),
            ...(tObj.childColors ? JSON.parse(JSON.stringify(tObj.childColors)) : {})
          };
        }
        if (bObj.childLights || tObj.childLights) {
          const mergedLights = bObj.childLights ? JSON.parse(JSON.stringify(bObj.childLights)) : {};
          if (tObj.childLights && typeof tObj.childLights === 'object') {
            for (const [lk, lv] of Object.entries(tObj.childLights)) {
              mergedLights[lk] = {
                ...(mergedLights[lk] || {}),
                ...(lv ? JSON.parse(JSON.stringify(lv)) : {})
              };
            }
          }
          combined.childLights = mergedLights;
        }
        if (Array.isArray(bObj.deletedChildNames) || Array.isArray(tObj.deletedChildNames)) {
          combined.deletedChildNames = Array.from(new Set([
            ...(Array.isArray(bObj.deletedChildNames) ? bObj.deletedChildNames : []),
            ...(Array.isArray(tObj.deletedChildNames) ? tObj.deletedChildNames : [])
          ]));
        }
        mergedMods[oid] = combined;
      }
    }

    const mergedDelShots = Array.from(new Set([...(b.deletedUpstreamShotIds || []), ...(t.deletedUpstreamShotIds || [])]));
    const mergedDetachedCams = Array.from(new Set([...(b.detachedUpstreamCameraIds || []), ...(t.detachedUpstreamCameraIds || [])]));
    return {
      deletedIds: mergedDeleted,
      deletedUpstreamShotIds: mergedDelShots,
      detachedUpstreamCameraIds: mergedDetachedCams,
      modifiedObjects: mergedMods,
      directorLighting: t.directorLighting || b.directorLighting || null
    };
  }

  getCumulativeOverrides() {
    if (!this.localOverrides) this.initLocalOverrides();
    if (!this.upstreamOverrides) this.upstreamOverrides = this._normalizeOverrideLedger(null);
    return this.mergeOverrideLedgers(this.upstreamOverrides, this.localOverrides);
  }

  extractUpstreamOverridesFromSceneDict(sceneDict) {
    const explicitUp = sceneDict?.upstream_overrides || sceneDict?.cumulative_overrides || sceneDict?.local_overrides || null;
    const baseUp = this._normalizeOverrideLedger(explicitUp);
    const derivedMods = {};

    const extractFromEntity = (o) => {
      if (!o || !o.id || o.id === 'grid_default' || o.type === 'grid') return;
      const patch = {};
      const isFbxGroup = !!(o.isFbxImported && (o.modelUrl || o.modelFile || o.type === 'group' || o.type === 'actor'));
      const hasExplicitTransform = !isFbxGroup || !!(
        o.userTransformedGroup ||
        o.userModifiedTransform ||
        (Array.isArray(o.pos) && (Math.abs(o.pos[0] || 0) > 1e-4 || Math.abs(o.pos[1] || 0) > 1e-4 || Math.abs(o.pos[2] || 0) > 1e-4)) ||
        (Array.isArray(o.rot) && (Math.abs(o.rot[0] || 0) > 1e-3 || Math.abs(o.rot[1] || 0) > 1e-3 || Math.abs(o.rot[2] || 0) > 1e-3)) ||
        (Array.isArray(o.scale) && (Math.abs((o.scale[0] ?? 1) - 1) > 1e-4 || Math.abs((o.scale[1] ?? 1) - 1) > 1e-4 || Math.abs((o.scale[2] ?? 1) - 1) > 1e-4))
      );
      if (hasExplicitTransform) {
        if (Array.isArray(o.pos)) patch.pos = [...o.pos];
        if (Array.isArray(o.rot)) patch.rot = [...o.rot];
        if (Array.isArray(o.scale)) patch.scale = [...o.scale];
        if (o.rotationOrder) patch.rotationOrder = o.rotationOrder;
        patch.userModifiedTransform = true;
        if (isFbxGroup) patch.userTransformedGroup = true;
      }
      for (const k of [
        'color', 'hasCustomColor', 'overrideHierarchyColor', 'keyframes',
        'childTransforms', 'childColors', 'childLights', 'deletedChildNames', 'stripEmbeddedLights',
        'animSpeed', 'activeClipIndex', 'freezeFirstFrame', 'isBakedStaticPose', 'bakedBoneRotations', 'bakedBonePositions',
        'enabled', 'intensity', 'distance', 'decay', 'angle', 'penumbra', 'castShadow', 'targetPos',
        'fov', 'userFov', 'far', 'userFar', 'near', 'focalLengthMm', 'focusDistance', 'autoFocusTarget',
        'targetObjectId', 'targetObjectName', 'targetObjectPos',
        'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle',
        'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset', 'basePose', 'isHoudiniAligned',
        'originalKeyframes', 'motionKeyframes', 'bezierTrajectory', 'motionPresetName',
        'size', 'divisions', 'radius', 'height', 'segments'
      ]) {
        if (o[k] !== undefined) {
          patch[k] = JSON.parse(JSON.stringify(o[k]));
        }
      }
      if (Object.keys(patch).length > 0) {
        derivedMods[o.id] = { ...(derivedMods[o.id] || {}), ...patch };
        if (o.type === 'camera' || o.type === 'camera_ref') {
          const strippedId = String(o.id).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, '');
          if (strippedId && strippedId !== o.id && o.isFbxImported) {
            derivedMods[strippedId] = { ...(derivedMods[strippedId] || {}), ...patch };
          }
          if (this.sceneManager?.resolveCameraRecordBySpec) {
            const resolvedCam = this.sceneManager.resolveCameraRecordBySpec(o);
            if (resolvedCam?.data?.id) {
              derivedMods[resolvedCam.data.id] = { ...(derivedMods[resolvedCam.data.id] || {}), ...patch };
            }
          }
        }
      }
    };

    if (Array.isArray(sceneDict?.objects)) {
      for (const o of sceneDict.objects) extractFromEntity(o);
    }
    if (Array.isArray(sceneDict?.cameras)) {
      for (const c of sceneDict.cameras) extractFromEntity(c);
    }
    if (sceneDict?.camera && typeof sceneDict.camera === 'object') {
      extractFromEntity(sceneDict.camera);
    }

    return this.mergeOverrideLedgers({ deletedIds: [], modifiedObjects: derivedMods }, baseUp);
  }

  recordLocalOverride(targetId, patch = {}) {
    if (this.isRestoringScene || this._isImportingSceneIn || this._isPerformingUndoRedo || !targetId || !patch) return;
    if (!this.localOverrides) this.initLocalOverrides();

    if (targetId === "__deleted__") {
      const delId = patch.id;
      if (delId) {
        if (!this.localOverrides.deletedIds.includes(delId)) {
          this.localOverrides.deletedIds.push(delId);
        }
        const stripped = String(delId).replace(/^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_/, "");
        if (stripped && stripped !== delId && !this.localOverrides.deletedIds.includes(stripped)) {
          this.localOverrides.deletedIds.push(stripped);
        }
        if (this.localOverrides.modifiedObjects) {
          delete this.localOverrides.modifiedObjects[delId];
        }
      }
      if (patch.rootId && Array.isArray(patch.deletedChildNames)) {
        if (!this.localOverrides.modifiedObjects) this.localOverrides.modifiedObjects = {};
        const rootPrev = this.localOverrides.modifiedObjects[patch.rootId] || {};
        rootPrev.deletedChildNames = Array.from(new Set([
          ...(Array.isArray(rootPrev.deletedChildNames) ? rootPrev.deletedChildNames : []),
          ...patch.deletedChildNames
        ]));
        this.localOverrides.modifiedObjects[patch.rootId] = rootPrev;
      }
      return;
    }

    if (targetId === "__lighting__") {
      this.localOverrides.directorLighting = {
        ...(this.localOverrides.directorLighting || {}),
        ...JSON.parse(JSON.stringify(patch))
      };
      return;
    }

    const cleanPatch = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        cleanPatch[k] = JSON.parse(JSON.stringify(v));
      }
    }
    if (Object.keys(cleanPatch).length === 0) return;

    if (Array.isArray(this.localOverrides.deletedIds)) {
      this.localOverrides.deletedIds = this.localOverrides.deletedIds.filter(id => id !== targetId);
    }
    if (!this.localOverrides.modifiedObjects) this.localOverrides.modifiedObjects = {};
    const prev = this.localOverrides.modifiedObjects[targetId] || {};
    this.localOverrides.modifiedObjects[targetId] = {
      ...prev,
      ...cleanPatch
    };

    // If editing a child node inside an imported FBX hierarchy, also persist childTransforms / childColors / childLights on the root FBX record
    const rec = this.sceneManager?.sceneObjects?.get(targetId);
    if (rec && rec.parentId) {
      let rootRec = rec;
      while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
        rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
      }
      if (rootRec && rootRec !== rec && rootRec.isFbxImported && rootRec.data?.id) {
        const rootId = rootRec.data.id;
        const rootPrev = this.localOverrides.modifiedObjects[rootId] || {};
        const cKey = rec.data?.name || targetId;
        if (cleanPatch.pos || cleanPatch.rot || cleanPatch.scale || cleanPatch.keyframes) {
          rec.data.userModifiedTransform = true;
          rec.data.userEditedWithGizmo = true;
          rootPrev.childTransforms = rootPrev.childTransforms || {};
          const cEntry = {
            ...(rootPrev.childTransforms[cKey] || {}),
            pos: rec.data?.pos ? [...rec.data.pos] : [0, 0, 0],
            rot: rec.data?.rot ? [...rec.data.rot] : [0, 0, 0],
            scale: rec.data?.scale ? [...rec.data.scale] : [1, 1, 1],
            userModifiedTransform: true,
            userEditedWithGizmo: true
          };
          if (cleanPatch.keyframes || (rec.data?.keyframes && Object.keys(rec.data.keyframes).length > 0)) {
            cEntry.keyframes = JSON.parse(JSON.stringify(cleanPatch.keyframes || rec.data.keyframes));
          }
          rootPrev.childTransforms[cKey] = cEntry;
          if (rec.data?.id) {
            rootPrev.childTransforms[rec.data.id] = JSON.parse(JSON.stringify(cEntry));
          }
        }
        if (cleanPatch.color) {
          rootPrev.childColors = rootPrev.childColors || {};
          rootPrev.childColors[cKey] = cleanPatch.color;
          if (rec.data?.id) rootPrev.childColors[rec.data.id] = cleanPatch.color;
        }
        if (rec.data?.type === 'light') {
          rec.data.userModifiedLight = true;
          rootPrev.childLights = rootPrev.childLights || {};
          const lEntry = {
            ...(rootPrev.childLights[cKey] || {}),
            ...cleanPatch,
            userModifiedLight: true
          };
          rootPrev.childLights[cKey] = lEntry;
          if (rec.data?.id) rootPrev.childLights[rec.data.id] = JSON.parse(JSON.stringify(lEntry));
        }
        this.localOverrides.modifiedObjects[rootId] = rootPrev;
      }
    }
  }

  mergeObjectWithLocalOverride(obj) {
    if (!obj || !obj.id) return obj;
    const effective = this.getCumulativeOverrides();
    const ov = effective?.modifiedObjects?.[obj.id];
    if (!ov || typeof ov !== 'object') return obj;
    const merged = {
      ...obj,
      ...JSON.parse(JSON.stringify(ov))
    };
    if (obj.childTransforms || ov.childTransforms) {
      merged.childTransforms = {
        ...(obj.childTransforms ? JSON.parse(JSON.stringify(obj.childTransforms)) : {}),
        ...(ov.childTransforms ? JSON.parse(JSON.stringify(ov.childTransforms)) : {})
      };
    }
    if (obj.childColors || ov.childColors) {
      merged.childColors = {
        ...(obj.childColors ? JSON.parse(JSON.stringify(obj.childColors)) : {}),
        ...(ov.childColors ? JSON.parse(JSON.stringify(ov.childColors)) : {})
      };
    }
    if (obj.childLights || ov.childLights) {
      merged.childLights = {
        ...(obj.childLights ? JSON.parse(JSON.stringify(obj.childLights)) : {}),
        ...(ov.childLights ? JSON.parse(JSON.stringify(ov.childLights)) : {})
      };
    }
    if (Array.isArray(obj.deletedChildNames) || Array.isArray(ov.deletedChildNames)) {
      merged.deletedChildNames = Array.from(new Set([
        ...(Array.isArray(obj.deletedChildNames) ? obj.deletedChildNames : []),
        ...(Array.isArray(ov.deletedChildNames) ? ov.deletedChildNames : [])
      ]));
    }
    return merged;
  }

  applyLocalOverridesToScene() {
    if (!this.sceneManager) return;
    const effective = this.getCumulativeOverrides();
    if (!effective) return;
    if (Array.isArray(effective.deletedIds)) {
      for (const delId of effective.deletedIds) {
        if (delId && this.sceneManager.sceneObjects.has(delId)) {
          this.sceneManager.deleteObject(delId);
        }
      }
    }
    const mods = effective.modifiedObjects || {};
    for (const [oid, patch] of Object.entries(mods)) {
      if (!patch || !this.sceneManager.sceneObjects.has(oid)) continue;
      const rec = this.sceneManager.sceneObjects.get(oid);
      if (!rec || !rec.data) continue;
      const targetMesh = rec.rig || rec.mesh;
      const allowTransformOverride = !rec.isDrivenByClip || !!patch.userEditedWithGizmo;
      if (patch.userEditedWithGizmo) {
        rec.data.userEditedWithGizmo = true;
      }
      if (allowTransformOverride && patch.pos && targetMesh) {
        rec.data.pos = [...patch.pos];
        rec.data.userModifiedTransform = true;
        if (rec.data.type === 'group' || (rec.isFbxImported && !rec.parentId)) {
          rec.data.userTransformedGroup = true;
        }
        targetMesh.position.set(patch.pos[0], patch.pos[1], patch.pos[2]);
      }
      if (allowTransformOverride && patch.rot && targetMesh) {
        const rOrd = patch.rotationOrder || rec.data.rotationOrder || targetMesh.rotation.order || 'YXZ';
        rec.data.rot = [...patch.rot];
        rec.data.rotationOrder = rOrd;
        rec.data.userModifiedTransform = true;
        if (rec.data.type === 'group' || (rec.isFbxImported && !rec.parentId)) {
          rec.data.userTransformedGroup = true;
        }
        targetMesh.rotation.order = rOrd;
        targetMesh.rotation.set(patch.rot[0] * Math.PI / 180, patch.rot[1] * Math.PI / 180, patch.rot[2] * Math.PI / 180, rOrd);
      }
      if (allowTransformOverride && patch.scale && targetMesh) {
        rec.data.scale = [...patch.scale];
        rec.data.userModifiedTransform = true;
        if (rec.data.type === 'group' || (rec.isFbxImported && !rec.parentId)) {
          rec.data.userTransformedGroup = true;
        }
        targetMesh.scale.set(patch.scale[0], patch.scale[1], patch.scale[2]);
      }
      if (patch.keyframes && typeof patch.keyframes === 'object' && Object.keys(patch.keyframes).length > 0) {
        rec.data.keyframes = JSON.parse(JSON.stringify(patch.keyframes));
      }
      if (patch.overrideHierarchyColor !== undefined) {
        rec.data.overrideHierarchyColor = !!patch.overrideHierarchyColor;
      }
      if (patch.hasCustomColor !== undefined) {
        rec.data.hasCustomColor = !!patch.hasCustomColor;
      }
      if (patch.color && (patch.hasCustomColor || patch.overrideHierarchyColor || !rec.isFbxImported || rec.data.type === 'light' || rec.data.type === 'camera' || rec.data.type === 'camera_ref' || rec.data.type === 'camera_trajectory_curve')) {
        this.sceneManager.setObjectColor(oid, patch.color, !!patch.hasCustomColor);
      }
      if (rec.isFbxImported && !rec.parentId && (patch.childTransforms || patch.childColors || patch.childLights || patch.deletedChildNames || patch.stripEmbeddedLights !== undefined || patch.animSpeed !== undefined || patch.activeClipIndex !== undefined || patch.freezeFirstFrame !== undefined || patch.isBakedStaticPose !== undefined || patch.bakedBoneRotations || patch.bakedBonePositions)) {
        this.applyFbxHierarchyOverrides?.(rec, patch);
      }
      if (rec.data.type === 'light') {
        this.sceneManager.updateLightParams(oid, patch);
      } else if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
        if (patch.isHoudiniAligned !== undefined && Boolean(patch.isHoudiniAligned) !== Boolean(rec.isHoudiniAligned)) {
          if (rec.isFbxImported && typeof this.toggleHoudiniCameraAlignment === 'function') {
            this.toggleHoudiniCameraAlignment(oid, true);
          } else {
            rec.isHoudiniAligned = !!patch.isHoudiniAligned;
            rec.data.isHoudiniAligned = !!patch.isHoudiniAligned;
          }
        }
        if (patch.basePose !== undefined) {
          rec.basePose = patch.basePose ? JSON.parse(JSON.stringify(patch.basePose)) : null;
          rec.data.basePose = rec.basePose;
        }
        if (patch.originalKeyframes) {
          rec.data.originalKeyframes = JSON.parse(JSON.stringify(patch.originalKeyframes));
        }
        if (patch.motionKeyframes !== undefined) {
          rec.data.motionKeyframes = patch.motionKeyframes ? JSON.parse(JSON.stringify(patch.motionKeyframes)) : null;
        }
        if (patch.bezierTrajectory !== undefined) {
          rec.data.bezierTrajectory = patch.bezierTrajectory ? JSON.parse(JSON.stringify(patch.bezierTrajectory)) : null;
          if (rec.data.bezierTrajectory && rec.data.motionKeyframes) {
            const btCid = rec.data.bezierTrajectory.curveId || `traj_curve_${oid}`;
            if (!this.sceneManager.sceneObjects.has(btCid)) {
              this.sceneManager.createOrUpdateBezierTrajectoryCurve(btCid, rec.data.bezierTrajectory);
            }
          }
        }
        if (patch.motionPresetName !== undefined) {
          rec.data.motionPresetName = patch.motionPresetName || 'reset';
        }
        if (patch.pos || patch.rot || patch.fov !== undefined || patch.far !== undefined || patch.userFov !== undefined || patch.userFar !== undefined) {
          rec.baseStagingPose = {
            pos: [...(rec.data.pos || [0, 1.25, 3.8])],
            rot: [...(rec.data.rot || [-5.2, 0, 0])],
            fov: patch.userFov || patch.fov || rec.data.userFov || rec.data.fov || 50,
            far: patch.userFar !== undefined ? patch.userFar : (patch.far !== undefined ? patch.far : (rec.data.userFar !== undefined ? rec.data.userFar : (rec.data.far || 100)))
          };
        }
        this.sceneManager.updateCameraParams(oid, patch);
        this.recomputeCameraComposite?.(oid);
      } else if (rec.data.type === 'cube' && Array.isArray(patch.size)) {
        this.sceneManager.updateCubeDimensions?.(oid, patch.size[0], patch.size[1], patch.size[2]);
      } else if (rec.data.type === 'sphere' && patch.radius !== undefined) {
        this.sceneManager.updateSphereDimensions?.(oid, patch.radius, patch.segments || rec.data.segments || 32);
      } else if (rec.data.type === 'cylinder' && (patch.radius !== undefined || patch.height !== undefined)) {
        this.sceneManager.updateCylinderDimensions?.(oid, patch.radius ?? rec.data.radius, patch.height ?? rec.data.height);
      } else if (rec.data.type === 'triangle' && (patch.radius !== undefined || patch.height !== undefined)) {
        this.sceneManager.updateTriangleDimensions?.(oid, patch.radius ?? rec.data.radius, patch.height ?? rec.data.height, patch.segments || rec.data.segments || 3);
      } else if (rec.data.type === 'plane' && (patch.size !== undefined || patch.divisions !== undefined)) {
        this.sceneManager.updatePlaneDimensions?.(oid, patch.size ?? rec.data.size, patch.divisions ?? rec.data.divisions);
      }
      if (targetMesh) targetMesh.updateMatrixWorld(true);
    }
  }

  notifyChange(options = {}) {
    this._sceneRevisionCounter = (this._sceneRevisionCounter || 1) + 1;
    this.sceneManager?.requestRender?.();
    if (this._shotsOutFrameCache) {
      this._shotsOutFrameCache.clear();
    }
    if (!this.isReadyForSync || this.isRestoringScene || this._isPerformingUndoRedo) return;
    if (!options || !options.suppressDownstreamSync) {
      this._hasUnsuppressedEditPending = true;
    }
    if (options && options.isCascadeSync) {
      this._hasCascadeSyncPending = true;
    }
    if (options && options.immediateUndo && !options.suppressUndo) {
      const immJson = this.exportSceneJSON();
      this.recordUndoSnapshot(immJson);
      this._hasUndoRecordPending = false;
    } else if (!options || !options.suppressUndo) {
      this._hasUndoRecordPending = true;
    }
    if (this._notifyTimeout) {
      clearTimeout(this._notifyTimeout);
    }
    this._notifyTimeout = setTimeout(() => {
      this._notifyTimeout = null;
      const suppressDownstream = !this._hasUnsuppressedEditPending;
      const isCascade = !!this._hasCascadeSyncPending;
      const shouldRecordUndo = !!this._hasUndoRecordPending;
      const isUserEdit = !suppressDownstream;
      this._hasUnsuppressedEditPending = false;
      this._hasCascadeSyncPending = false;
      this._hasUndoRecordPending = false;
      if (!this.isReadyForSync || this.isRestoringScene || this._isPerformingUndoRedo) return;
      this.updatePreflightUI?.();
      const sceneJson = this.exportSceneJSON();
      if (shouldRecordUndo) {
        this.recordUndoSnapshot(sceneJson);
      }
      try {
        window.parent?.postMessage({
          type: 'SCENE_KEYFRAME_UPDATE',
          json: sceneJson,
          suppress_downstream_sync: suppressDownstream,
          is_user_edit: isUserEdit,
          is_cascade_sync: isCascade
        }, '*');
      } catch (e) {}
    }, 200);
  }

  recordUndoSnapshot(jsonStr = null) {
    if (this.isRestoringScene || this._isPerformingUndoRedo) return;
    const full = jsonStr || this.exportSceneJSON();
    if (!full || full === '{}') return;
    let snap;
    try {
      const doc = JSON.parse(full);
      for (const k of VIEW_STATE_KEYS) delete doc[k];
      snap = JSON.stringify(doc);
    } catch (e) {
      return;
    }
    const top = this.undoStack.length > 0 ? this.undoStack[this.undoStack.length - 1] : null;
    if (snap === top) return;
    this.undoStack.push(snap);
    if (this.undoStack.length > this._maxUndoSteps) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.updateUndoRedoButtons();
  }

  canUndo() {
    return (this.undoStack && this.undoStack.length > 1) || !!this._notifyTimeout;
  }

  canRedo() {
    return this.redoStack && this.redoStack.length > 0;
  }

  updateUndoRedoButtons() {
    const btnUndo = document.getElementById('btn-undo');
    const btnRedo = document.getElementById('btn-redo');
    if (btnUndo) {
      const ok = this.canUndo();
      btnUndo.style.opacity = ok ? '1.0' : '0.4';
      btnUndo.disabled = !ok;
    }
    if (btnRedo) {
      const ok = this.canRedo();
      btnRedo.style.opacity = ok ? '1.0' : '0.4';
      btnRedo.disabled = !ok;
    }
  }

  undo() {
    const now = performance.now();
    if (this._lastUndoRedoTime && (now - this._lastUndoRedoTime < 80)) return false;
    this._lastUndoRedoTime = now;

    if (this._notifyTimeout) {
      clearTimeout(this._notifyTimeout);
      this._notifyTimeout = null;
      if (this._hasUndoRecordPending) {
        this._hasUndoRecordPending = false;
        const pendingJson = this.exportSceneJSON();
        this.recordUndoSnapshot(pendingJson);
      }
    }
    if (!this.undoStack || this.undoStack.length <= 1) return false;
    const curSnap = this.undoStack.pop();
    this.redoStack.push(curSnap);
    const prevSnap = this.undoStack[this.undoStack.length - 1];
    this.applyUndoRedoSnapshot(prevSnap);
    this.updateUndoRedoButtons();
    return true;
  }

  redo() {
    const now = performance.now();
    if (this._lastUndoRedoTime && (now - this._lastUndoRedoTime < 80)) return false;
    this._lastUndoRedoTime = now;

    if (!this.redoStack || this.redoStack.length === 0) return false;
    const nextSnap = this.redoStack.pop();
    this.undoStack.push(nextSnap);
    this.applyUndoRedoSnapshot(nextSnap);
    this.updateUndoRedoButtons();
    return true;
  }

  applyUndoRedoSnapshot(jsonStr) {
    if (!jsonStr) return;
    try {
      const parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
      // the snapshot holds the document only: restore it under the current view
      const view = JSON.parse(this.exportSceneJSON());
      for (const k of VIEW_STATE_KEYS) {
        if (k in view) parsed[k] = view[k];
      }
      const keepSelectedId = this.sceneManager.selectedObjectId;
      this._isPerformingUndoRedo = true;
      this.loadSceneData(parsed, false, true);
      this._isPerformingUndoRedo = false;
      if (keepSelectedId && keepSelectedId !== this.sceneManager.selectedObjectId && this.sceneManager.sceneObjects.has(keepSelectedId)) {
        this.gizmoManager.attachToObject(keepSelectedId);
      }
      window.parent?.postMessage({
        type: 'SCENE_KEYFRAME_UPDATE',
        json: JSON.stringify(parsed),
        is_undo_redo: true
      }, '*');
    } catch (e) {
      this._isPerformingUndoRedo = false;
      console.error('[SparkKeyframe] Undo/Redo restore error:', e);
    }
  }

  // 0.8.5: while an upstream time date drives the 3D Stage, its range wins (playback bar inputs read-only, agent
  // set_timeline start/end skipped). Without one, the playback bar / agent range is the stage's own time range.
  setTimeRangeLock(locked) {
    this.timeRangeLockedByHost = !!locked;
    for (const id of ['timeline-start-input', 'timeline-end-input']) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.disabled = this.timeRangeLockedByHost;
      el.title = this.timeRangeLockedByHost
        ? '时间范围由上游 time date 决定（优先级最高）；要在这里改，先断开上游 time date'
        : (id === 'timeline-start-input' ? '开始帧：3D Stage 的时间范围（回车生效）' : '结束帧：3D Stage 的时间范围（回车生效）');
    }
  }

  setTotalFrames(totalFrames, fps, fromExternalSync = false, startFrame = undefined) {
    if (!totalFrames || totalFrames < 1) return false;
    if (this.timeRangeLockedByHost && !fromExternalSync) {
      this.syncTimelineRangeInputs?.();
      return false;
    }
    const prevStart = this.engine.startFrame || 0;
    const prevTotal = this.engine.totalFrames;
    const prevFps = this.engine.fps;

    const sFrame = startFrame !== undefined ? Math.max(0, parseInt(startFrame, 10) || 0) : prevStart;
    const eFrame = Math.max(sFrame + 1, parseInt(totalFrames, 10) || 120);

    const maxShotEnd = Array.isArray(this.cameraShots) && this.cameraShots.length > 0
      ? Math.max(0, ...this.cameraShots.map(s => (s && typeof s.end === 'number') ? s.end : 0))
      : 0;
    this.engine.startFrame = sFrame;
    this.engine.endFrame = eFrame;
    this.engine.totalFrames = eFrame;
    this.shotsViewMinFrame = sFrame;
    this.shotsViewMaxFrame = Math.max(eFrame, maxShotEnd);
    if (fps) this.engine.fps = fps;
    if (this.engine.currentFrame < sFrame || this.engine.currentFrame > eFrame) {
      this.engine.setFrame(Math.max(sFrame, Math.min(eFrame, this.engine.currentFrame)));
    }
    const changed = (prevStart !== sFrame) || (prevTotal !== eFrame) || (fps && prevFps !== fps);

    // 1. Update "FRAME 000 / 157" indicator
    const totalDisplay = document.getElementById('display-total-frames');
    if (totalDisplay) {
      totalDisplay.textContent = `/ ${eFrame}`;
    }

    // 2. Update timeline scrubber slider min/max and frame labels
    const scrubber = document.getElementById('timeline-scrubber');
    if (scrubber) {
      scrubber.min = sFrame;
      scrubber.max = eFrame;
    }
    this.syncTimelineRangeInputs();

    // 3. Update preset toolbar start & end frame inputs if not user-edited
    const presetStart = document.getElementById('inner-preset-start');
    if (presetStart && !presetStart.dataset.userEdited) {
      presetStart.value = sFrame;
    }
    const presetEnd = document.getElementById('inner-preset-end') || document.getElementById('preset-end-frame');
    if (presetEnd && !presetEnd.dataset.userEdited) {
      presetEnd.value = eFrame;
    }

    // 4. Update Animation Curves (Graph Editor) time axis & fit view!
    if (this.curveEditor) {
      this.curveEditor.fitView();
      this.curveEditor.draw();
    }

    // 5. Update camera trajectory line if present
    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';
    this.sceneManager.updateCameraTrajectory(activeCamId);

    this.renderCameraShotsTracks?.();
    this.sceneManager.render();
    if (changed) {
      this.notifyChange({ suppressDownstreamSync: !!fromExternalSync });
    }
    return true;
  }

  syncTimelineRangeInputs() {
    const si = document.getElementById('timeline-start-input');
    const ei = document.getElementById('timeline-end-input');
    if (si && document.activeElement !== si) si.value = this.engine?.startFrame || 0;
    if (ei && document.activeElement !== ei) ei.value = this.engine?.totalFrames || 120;
  }

  setResolution(width, height) {
    this.sceneManager.setTargetResolution(width, height);
    const badge = document.getElementById('header-aspect-badge');
    const ratioStr = this.getRatioString(width, height);
    if (badge) {
      badge.textContent = `${ratioStr} (${width}×${height})`;
    }
    this.updateAspectFrame();
  }

  getRatioString(w, h) {
    const gcd = (a, b) => b === 0 ? a : gcd(b, a % b);
    const divisor = gcd(w, h);
    const rw = w / divisor;
    const rh = h / divisor;
    if (rw <= 21 && rh <= 21) {
      return `${rw}:${rh}`;
    }
    return (w / h).toFixed(2) + ':1';
  }

  initialFitAspectFrame() {
    const frame = document.getElementById('aspect-frame');
    if (!frame) return;
    frame.style.width = '100%';
    frame.style.height = '100%';
  }

  updateAspectFrame() {
    const topHeader = document.querySelector('.top-header');
    const splitRoot = document.querySelector('.workspace-split-root');
    if (topHeader && splitRoot) {
      const headerH = Math.ceil(topHeader.getBoundingClientRect().height || topHeader.offsetHeight || 40);
      if (headerH > 0) {
        splitRoot.style.height = `calc(100% - ${headerH}px)`;
      }
    }
    const stage = document.querySelector('.viewport-stage');
    const frame = document.getElementById('aspect-frame');
    const canvas = document.getElementById('three-canvas');
    if (!stage || !frame || !canvas) return;

    frame.style.width = '100%';
    frame.style.height = '100%';

    const res = this.sceneManager?.targetResolution || { width: 1280, height: 720 };
    const ratioStr = this.getRatioString(res.width, res.height);
    const labelText = ratioStr + ' (' + res.width + '×' + res.height + ')';
    const label = document.getElementById('aspect-ratio-label');
    if (label) {
      label.textContent = labelText;
    }

    if (this.sceneManager) {
      this.sceneManager.onWindowResize();
      this.updateCameraPaneAspectBorders();
    }
  }

  extractSolidBorderColor(rawColor, fallback = '#00d2ff') {
    if (!rawColor || typeof rawColor !== 'string') return fallback;
    const trimmed = rawColor.trim();
    const rgbaMatch = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbaMatch) {
      return `rgb(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]})`;
    }
    const hexMatch = trimmed.match(/#[0-9a-fA-F]{3,8}/);
    if (hexMatch) {
      return hexMatch[0];
    }
    return trimmed || fallback;
  }

  resolvePaneCameraBorderColor(pane) {
    if (!pane) return '#00d2ff';
    if (pane.shotId || pane.shotName) {
      const boundShot = (this.cameraShots || []).find(
        s => s && ((pane.shotId && s.id === pane.shotId) || (pane.shotName && s.name === pane.shotName))
      );
      if (boundShot && boundShot.color) {
        return this.extractSolidBorderColor(boundShot.color, '#00d2ff');
      }
    }
    const cRec = pane.cameraId ? this.sceneManager?.sceneObjects?.get(pane.cameraId) : null;
    if (cRec && cRec.data && cRec.data.color) {
      return this.extractSolidBorderColor(cRec.data.color, '#00d2ff');
    }
    return '#00d2ff';
  }

  updateCameraPaneAspectBorders(panes = null) {
    const frame = document.getElementById('aspect-frame');
    if (!frame || !this.sceneManager) return;
    const W = frame.clientWidth || 1;
    const H = frame.clientHeight || 1;
    const paneList = panes || this.sceneManager.getPaneRects(W, H);
    const res = this.sceneManager.targetResolution || { width: 1280, height: 720 };
    const ratioStr = this.getRatioString(res.width, res.height);
    const labelText = `${ratioStr} (${res.width}×${res.height})`;

    for (let i = 0; i < 4; i++) {
      const borderEl = document.getElementById(`pane${i + 1}-camera-border`);
      const labelEl = document.getElementById(`pane${i + 1}-aspect-label`);
      const p = paneList.find(item => item.index === i);
      const resolvedBorderColor = (p && p.view === 'director') ? this.resolvePaneCameraBorderColor(p) : '#00d2ff';
      if (labelEl) {
        if (p && p.view === 'director') {
          const cRec = p.cameraId ? this.sceneManager.sceneObjects.get(p.cameraId) : null;
          const rawCName = cRec?.data?.name || p.cameraId || 'Camera';
          const cName = String(rawCName).replace(/^Director\s+Camera\s*/i, 'Camera').trim();
          const rootInfo = (cRec && this.sceneManager.getCameraRootObjectInfo) ? this.sceneManager.getCameraRootObjectInfo(cRec) : null;
          const rPrefix = (rootInfo?.rootObjectName && !cName.startsWith(rootInfo.rootObjectName + '.')) ? `${rootInfo.rootObjectName}.` : '';
          // 0.8.5: the real camera name only (no "s01_…:" shot-name prefix from prev)
          labelEl.textContent = `[${rPrefix}${cName}] ${labelText}`;
          labelEl.style.color = resolvedBorderColor;
          labelEl.style.borderColor = resolvedBorderColor;
        } else {
          labelEl.textContent = labelText;
        }
      }
      if (!borderEl) continue;
      if (p && p.view === 'director' && p.renderRect) {
        borderEl.style.display = 'block';
        borderEl.style.left = `${Math.round(p.renderRect.x)}px`;
        borderEl.style.top = `${Math.round(p.renderRect.y)}px`;
        borderEl.style.width = `${Math.round(p.renderRect.w)}px`;
        borderEl.style.height = `${Math.round(p.renderRect.h)}px`;
        borderEl.style.borderColor = resolvedBorderColor;
        borderEl.style.boxShadow = `0 0 18px rgba(0, 0, 0, 0.35), inset 0 0 12px rgba(0, 0, 0, 0.55)`;

        const paneCamId = p.cameraId || this.sceneManager.activeCameraId || 'director_cam_1';
        const paneCamRec = this.sceneManager.sceneObjects.get(paneCamId) || this.sceneManager.sceneObjects.get(this.sceneManager.activeCameraId);
        const paneGuideMode = paneCamRec?.data?.hudGuideMode || 'all';
        const pSafe = borderEl.querySelector('.pane-hud-safe-area');
        const pThirds = borderEl.querySelector('.pane-hud-thirds-grid');
        const pCross = borderEl.querySelector('.pane-hud-center-cross');
        if (pSafe) pSafe.style.display = (paneGuideMode === 'all') ? 'block' : 'none';
        if (pThirds) pThirds.style.display = (paneGuideMode === 'all' || paneGuideMode === 'thirds') ? 'block' : 'none';
        if (pCross) pCross.style.display = (paneGuideMode === 'all') ? 'block' : 'none';
      } else {
        borderEl.style.display = 'none';
      }
    }

    const hud = document.getElementById('director-viewfinder-hud');
    if (hud) {
      const activeIdx = (this.sceneManager.viewportLayout === 'single') ? 0 : (this.sceneManager.activePaneIndex || 0);
      const dirPane = paneList.find(item => item.index === activeIdx && item.view === 'director') ||
                      paneList.find(item => item.view === 'director');
      if (dirPane && dirPane.renderRect && this.sceneManager.viewportLayout !== 'close') {
        const dirCamId = dirPane.cameraId || this.sceneManager.activeCameraId || 'director_cam_1';
        const dirCamRec = this.sceneManager.sceneObjects.get(dirCamId) || this.sceneManager.sceneObjects.get(this.sceneManager.activeCameraId);
        const guideMode = dirCamRec?.data?.hudGuideMode || 'all';
        if (!dirCamRec || guideMode === 'off') {
          hud.style.display = 'none';
        } else {
          hud.style.display = 'block';
          hud.style.left = `${Math.round(dirPane.renderRect.x)}px`;
          hud.style.top = `${Math.round(dirPane.renderRect.y)}px`;
          hud.style.width = `${Math.round(dirPane.renderRect.w)}px`;
          hud.style.height = `${Math.round(dirPane.renderRect.h)}px`;
          hud.style.right = 'auto';
          hud.style.bottom = 'auto';
          // Avoid duplicate overlay lines on dirPane since #director-viewfinder-hud renders them for dirPane
          const activeBorderEl = document.getElementById(`pane${dirPane.index + 1}-camera-border`);
          if (activeBorderEl) {
            const pSafe = activeBorderEl.querySelector('.pane-hud-safe-area');
            const pThirds = activeBorderEl.querySelector('.pane-hud-thirds-grid');
            const pCross = activeBorderEl.querySelector('.pane-hud-center-cross');
            if (pSafe) pSafe.style.display = 'none';
            if (pThirds) pThirds.style.display = 'none';
            if (pCross) pCross.style.display = 'none';
          }
          const safeArea = document.getElementById('hud-safe-area');
          const thirdsGrid = document.getElementById('hud-thirds-grid');
          const centerCross = document.getElementById('hud-center-cross');
          const telemetryBar = document.getElementById('hud-telemetry-bar');
          if (safeArea) safeArea.style.display = (guideMode === 'all') ? 'block' : 'none';
          if (thirdsGrid) thirdsGrid.style.display = (guideMode === 'all' || guideMode === 'thirds') ? 'block' : 'none';
          if (centerCross) centerCross.style.display = (guideMode === 'all') ? 'block' : 'none';
          if (telemetryBar) telemetryBar.style.display = (guideMode === 'all') ? 'flex' : 'none';
        }
      } else {
        hud.style.display = 'none';
      }
    }
  }

  getFoundationalBasePose(camRec) {
    if (!camRec) {
      return { pos: [0, 1.25, 3.8], rot: [-5.2, 0, 0], fov: 50, far: 100 };
    }
    // Live working staging pose (updated when user moves camera with mouse or gizmo) takes precedence during live editing,
    // while camRec.basePose stays strictly locked as the recorded Base Pose for one-click reset!
    // Never read camRec.mesh.position/rotation here because camRec.mesh is dynamically displaced by timeline & shot evaluation!
    if (camRec.baseStagingPose && Array.isArray(camRec.baseStagingPose.pos)) {
      return {
        pos: [...camRec.baseStagingPose.pos],
        rot: [...(camRec.baseStagingPose.rot || [-5.2, 0, 0])],
        fov: camRec.data?.userFov || camRec.baseStagingPose.fov || camRec.data?.fov || 50,
        far: camRec.data?.userFar !== undefined ? camRec.data.userFar : (camRec.baseStagingPose.far !== undefined ? camRec.baseStagingPose.far : (camRec.data?.far !== undefined ? camRec.data.far : 100))
      };
    }
    if (camRec.basePose && Array.isArray(camRec.basePose.pos)) {
      return {
        pos: [...camRec.basePose.pos],
        rot: [...(camRec.basePose.rot || [-5.2, 0, 0])],
        fov: camRec.basePose.fov || camRec.data?.userFov || camRec.data?.fov || 50,
        far: camRec.basePose.far !== undefined ? camRec.basePose.far : (camRec.data?.userFar !== undefined ? camRec.data.userFar : (camRec.data?.far !== undefined ? camRec.data.far : 100))
      };
    }
    if (camRec.initialPose && Array.isArray(camRec.initialPose.pos)) {
      camRec.baseStagingPose = {
        pos: [...camRec.initialPose.pos],
        rot: [...(camRec.initialPose.rot || [-5.2, 0, 0])],
        fov: camRec.data?.userFov || camRec.initialPose.fov || camRec.data?.fov || 50,
        far: camRec.data?.userFar !== undefined ? camRec.data.userFar : (camRec.initialPose.far !== undefined ? camRec.initialPose.far : (camRec.data?.far !== undefined ? camRec.data.far : 100))
      };
      return {
        pos: [...camRec.baseStagingPose.pos],
        rot: [...camRec.baseStagingPose.rot],
        fov: camRec.baseStagingPose.fov,
        far: camRec.baseStagingPose.far
      };
    }
    const curPos = Array.isArray(camRec.data?.pos) ? camRec.data.pos : [0, 1.25, 3.8];
    const curRot = Array.isArray(camRec.data?.rot) ? camRec.data.rot : [-5.2, 0, 0];
    camRec.baseStagingPose = {
      pos: [...curPos],
      rot: [...curRot],
      fov: camRec.data?.userFov || camRec.data?.fov || 50,
      far: camRec.data?.userFar !== undefined ? camRec.data.userFar : (camRec.data?.far !== undefined ? camRec.data.far : 100)
    };
    return {
      pos: [...curPos],
      rot: [...curRot],
      fov: camRec.baseStagingPose.fov,
      far: camRec.baseStagingPose.far
    };
  }

  getStackedBasePose(camRec) {
    const raw = this.getFoundationalBasePose(camRec);
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;

    const pOut = [...raw.pos];
    const rOut = [...raw.rot];
    const fovOut = (camRec?.data?.userFov !== undefined) ? camRec.data.userFov : (raw.fov || 50);
    const farOut = (camRec?.data?.userFar !== undefined) ? camRec.data.userFar : (raw.far !== undefined ? raw.far : 100);

    // 1. Stack Quick Shot Blocking local spatial offset onto Base Pose
    const sb = camRec?.data?.shotBlockOffset;
    if (sb && Array.isArray(sb.localPos) && THREE) {
      const euler = new THREE.Euler(
        raw.rot[0] * Math.PI / 180,
        raw.rot[1] * Math.PI / 180,
        raw.rot[2] * Math.PI / 180,
        'YXZ'
      );
      const q = new THREE.Quaternion().setFromEuler(euler);
      const vRight = new THREE.Vector3(1, 0, 0).applyQuaternion(q).normalize();
      const vUp = new THREE.Vector3(0, 1, 0).applyQuaternion(q).normalize();
      const vForward = new THREE.Vector3(0, 0, -1).applyQuaternion(q).normalize();

      const delta = new THREE.Vector3()
        .add(vRight.multiplyScalar(sb.localPos[0] || 0))
        .add(vUp.multiplyScalar(sb.localPos[1] || 0))
        .add(vForward.multiplyScalar(sb.localPos[2] || 0));

      pOut[0] += delta.x;
      pOut[1] += delta.y;
      pOut[2] += delta.z;
    }

    // 2. Stack Entity Parameters (Framing Offset Pan°/Tilt° & Dutch Roll°) onto Base Pose rotation
    const offX = parseFloat(camRec?.data?.framingOffsetX) || 0;
    const offY = parseFloat(camRec?.data?.framingOffsetY) || 0;
    const dutch = parseFloat(camRec?.data?.dutchAngle) || 0;

    rOut[0] += offY;
    rOut[1] -= offX;
    rOut[2] += dutch;

    return {
      pos: pOut,
      rot: rOut,
      fov: fovOut,
      far: farOut
    };
  }

  syncCameraBasePoseFromTransform(camId = null) {
    const targetCamId = camId || this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(targetCamId);
    if (!camRec || !camRec.data || (camRec.data.type !== 'camera' && camRec.data.type !== 'camera_ref')) return;
    if (!camRec.mesh) return;

    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const offX = parseFloat(camRec.data.framingOffsetX) || 0;
    const offY = parseFloat(camRec.data.framingOffsetY) || 0;
    const dutch = parseFloat(camRec.data.dutchAngle) || 0;

    const curRot = [
      camRec.mesh.rotation.x * 180 / Math.PI,
      camRec.mesh.rotation.y * 180 / Math.PI,
      camRec.mesh.rotation.z * 180 / Math.PI
    ];

    const baseRot = [
      curRot[0] - offY,
      curRot[1] + offX,
      curRot[2] - dutch
    ];

    let basePos = [camRec.mesh.position.x, camRec.mesh.position.y, camRec.mesh.position.z];
    const sb = camRec.data.shotBlockOffset;
    if (sb && Array.isArray(sb.localPos) && THREE) {
      const euler = new THREE.Euler(
        baseRot[0] * Math.PI / 180,
        baseRot[1] * Math.PI / 180,
        baseRot[2] * Math.PI / 180,
        'YXZ'
      );
      const q = new THREE.Quaternion().setFromEuler(euler);
      const vRight = new THREE.Vector3(1, 0, 0).applyQuaternion(q).normalize();
      const vUp = new THREE.Vector3(0, 1, 0).applyQuaternion(q).normalize();
      const vForward = new THREE.Vector3(0, 0, -1).applyQuaternion(q).normalize();

      const delta = new THREE.Vector3()
        .add(vRight.multiplyScalar(sb.localPos[0] || 0))
        .add(vUp.multiplyScalar(sb.localPos[1] || 0))
        .add(vForward.multiplyScalar(sb.localPos[2] || 0));

      basePos = [basePos[0] - delta.x, basePos[1] - delta.y, basePos[2] - delta.z];
    }

    const curFov = camRec.mesh.fov || camRec.data.fov || 50;
    const curFar = camRec.data.far !== undefined ? camRec.data.far : (camRec.mesh.far || 100);

    const bl = camRec._mouseDragBaseline;
    if (bl && Array.isArray(bl.startMeshPos) && Array.isArray(bl.startBasePos)) {
      const curPos = [camRec.mesh.position.x, camRec.mesh.position.y, camRec.mesh.position.z];
      const shortDiff = (a, b) => (((Number(a) - Number(b) + 180) % 360 + 360) % 360) - 180;
      const dPos = [
        curPos[0] - bl.startMeshPos[0],
        curPos[1] - bl.startMeshPos[1],
        curPos[2] - bl.startMeshPos[2]
      ];
      const dRot = [
        shortDiff(curRot[0], bl.startMeshRot[0]),
        shortDiff(curRot[1], bl.startMeshRot[1]),
        shortDiff(curRot[2], bl.startMeshRot[2])
      ];
      camRec.baseStagingPose = {
        pos: [bl.startBasePos[0] + dPos[0], bl.startBasePos[1] + dPos[1], bl.startBasePos[2] + dPos[2]],
        rot: [bl.startBaseRot[0] + dRot[0], bl.startBaseRot[1] + dRot[1], bl.startBaseRot[2] + dRot[2]],
        fov: curFov,
        far: curFar
      };
      return;
    }

    // Only update live staging pose; NEVER overwrite recorded camRec.basePose during mouse or gizmo movement
    // so that Base Pose can always reset the Director Cam back to its recorded pose!
    camRec.baseStagingPose = {
      pos: [...basePos],
      rot: [...baseRot],
      fov: curFov,
      far: curFar
    };
  }

  hasTrackVariation(kfsArr, eps = 1e-4) {
    if (!Array.isArray(kfsArr) || kfsArr.length < 2) return false;
    const v0 = kfsArr[0]?.value;
    if (v0 === undefined || v0 === null) return false;
    if (Array.isArray(v0)) {
      for (let i = 1; i < kfsArr.length; i++) {
        const vi = kfsArr[i]?.value;
        if (Array.isArray(vi)) {
          if (Math.hypot((vi[0] || 0) - (v0[0] || 0), (vi[1] || 0) - (v0[1] || 0), (vi[2] || 0) - (v0[2] || 0)) > eps) {
            return true;
          }
        }
      }
      return false;
    }
    const n0 = parseFloat(v0) || 0;
    for (let i = 1; i < kfsArr.length; i++) {
      const ni = parseFloat(kfsArr[i]?.value) || 0;
      if (Math.abs(ni - n0) > eps) return true;
    }
    return false;
  }

  hasOriginalAnimation(camRec) {
    if (!camRec || !camRec.data) return false;
    const orig = camRec.data.originalKeyframes;
    if (orig && typeof orig === 'object') {
      if ((Array.isArray(orig.position) && orig.position.length > 0) ||
          (Array.isArray(orig.rotation) && orig.rotation.length > 0) ||
          (Array.isArray(orig.fov) && this.hasTrackVariation(orig.fov, 0.01)) ||
          (orig._customChannels && Object.keys(orig._customChannels).length > 0)) {
        return true;
      }
    }
    return !!camRec.isFbxAnimatedCamera;
  }

  getActiveOverrideShotInfoAtFrame(camId, frame = null) {
    if (!camId || !this.sceneManager) return null;
    const f = frame !== null && frame !== undefined ? Number(frame) : (this.engine?.currentFrame || 0);
    const totalF = this.engine?.totalFrames || 120;
    const boundCurveRec = this.sceneManager.findTrajectoryCurveRecord?.(camId);
    if (boundCurveRec && (boundCurveRec.data?.targetObjectId === camId || boundCurveRec.data?.targetCameraId === camId)) {
      return { type: 'path_curve', curveRec: boundCurveRec };
    }
    const shotsForCam = (this.cameraShots || []).filter(s => {
      if (!s || s.enabled === false) return false;
      const r = this.syncShotCameraMetadata?.(s);
      return r?.data?.id === camId || s.cameraId === camId;
    });
    for (const s of shotsForCam) {
      const st = s.start !== undefined ? Number(s.start) : 0;
      const ed = Math.max(st, s.end !== undefined ? Number(s.end) : totalF);
      if (f < st || f > ed) continue;
      if (s.isImportedCameraShot && s.importMode !== 'delta') {
        return { type: 'imp_cam_override', shot: s, packet: s.embeddedControlPackets?.[0] || null };
      }
      if (Array.isArray(s.embeddedControlPackets)) {
        const ovPkt = s.embeddedControlPackets.find(p => p && (p.value_override || p.motion_override));
        if (ovPkt) {
          return { type: 'packet_override', shot: s, packet: ovPkt };
        }
      }
    }
    return null;
  }

  recomputeSingleCameraAfterParamEdit(camId, isLensChange = false) {
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.data) return;
    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';
    const camPreset = rec.data.motionPresetName || 'reset';
    if (camId === activeCamId && camPreset !== 'reset' && this.currentMotionPreset && this.currentMotionPreset !== 'reset' && (!isLensChange || camPreset === 'hitchcock')) {
      if (this.reTriggerCurrentMotionPreset) {
        this.reTriggerCurrentMotionPreset();
        return;
      }
    }
    if (this.recomputeCameraShotBindingsForCamera) {
      this.recomputeCameraShotBindingsForCamera(camId);
    } else {
      this.recomputeCameraComposite(camId);
    }
  }

  applyCameraLensFov(camId, newFov, explicitMm = null) {
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.data || (rec.data.type !== 'camera' && rec.data.type !== 'camera_ref')) return;
    this.ensureDefaultCameraState?.(rec);

    const fov = parseFloat(Math.max(10, Math.min(120, parseFloat(newFov) || 50)).toFixed(2));
    const mm = (explicitMm !== null && !isNaN(parseFloat(explicitMm)))
      ? parseFloat(Math.max(8, Math.min(300, parseFloat(explicitMm))).toFixed(1))
      : parseFloat(this.sceneManager.fovToFocalLength(fov).toFixed(1));

    rec.data.fov = fov;
    rec.data.userFov = fov;
    rec.data.focalLengthMm = mm;
    rec.data.hasUserCustomFov = true;

    if (rec.mesh) {
      rec.mesh.fov = fov;
      rec.mesh.updateProjectionMatrix();
    }
    if (rec.initialPose) rec.initialPose.fov = fov;
    if (rec.basePose) {
      rec.basePose.fov = fov;
      rec.data.basePose = JSON.parse(JSON.stringify(rec.basePose));
    }
    if (rec.baseStagingPose) {
      rec.baseStagingPose.fov = fov;
    }
    if (rec._unrecordedPose) {
      rec._unrecordedPose.fov = fov;
    }

    if (this.engine.autoKey) {
      if (!rec.data.originalKeyframes) {
        rec.data.originalKeyframes = { position: [], rotation: [], fov: [] };
      }
      const origHolder = { keyframes: rec.data.originalKeyframes };
      this.engine.setKeyframe(origHolder, 'fov', fov, this.engine.currentFrame);
    } else {
      if (Array.isArray(rec.data.originalKeyframes?.fov) && rec.data.originalKeyframes.fov.length > 0) {
        rec.data.originalKeyframes.fov.forEach(k => { if (k) k.value = fov; });
      }
      if (Array.isArray(rec.data.keyframes?.fov) && rec.data.keyframes.fov.length > 0) {
        rec.data.keyframes.fov.forEach(k => { if (k) k.value = fov; });
      }
    }

    if (rec.data.motionKeyframes) {
      rec.data.motionKeyframes.originFov = fov;
      if (rec.data.motionPresetName !== 'hitchcock' && Array.isArray(rec.data.motionKeyframes.fov)) {
        rec.data.motionKeyframes.fov.forEach(k => { if (k) k.value = fov; });
      }
    }

    this.recordCameraEditForActiveShotOrDefault(camId, {
      fov,
      userFov: fov,
      focalLengthMm: mm,
      hasUserCustomFov: true,
      basePose: rec.basePose ? JSON.parse(JSON.stringify(rec.basePose)) : undefined,
      originalKeyframes: rec.data.originalKeyframes ? JSON.parse(JSON.stringify(rec.data.originalKeyframes)) : undefined
    });
    this.sceneManager.updateCameraParams(camId, { fov, focalLengthMm: mm });
    this.recomputeSingleCameraAfterParamEdit(camId, true);
    this.evaluateLiveCameraDirecting();
    this.updateDirectorHudOverlay();
    if (this.curveEditor) this.curveEditor.draw();
    this.sceneManager.render();
    this.notifyChange();
  }

  discardUnrecordedCameraAdjustments(exceptId = null) {
    if (!this.sceneManager?.sceneObjects) return;
    let discardedAny = false;
    const curFrame = this.engine?.currentFrame || 0;
    for (const [oid, r] of this.sceneManager.sceneObjects.entries()) {
      if (!r || !r._hasUnrecordedMouseAdjustment) continue;
      if (exceptId && oid === exceptId) continue;
      r._hasUnrecordedMouseAdjustment = false;
      r._unrecordedPose = null;
      discardedAny = true;
      if (r.data && (r.data.type === 'camera' || r.data.type === 'camera_ref')) {
        const st = this.engine.evaluateObject(r.data, curFrame);
        if (st) {
          this.sceneManager.updateObjectTransform(oid, st);
        } else {
          this.recomputeCameraComposite?.(oid);
        }
      }
    }
    if (discardedAny) {
      this.needsFrameEvaluation = true;
      this.updateInspectorTransformsOnly?.();
      this.sceneManager.render();
    }
  }

  _rebuildFbxCameraKeyframesWithUserOffsets(rec) {
    if (!rec || !rec.data || !rec.data.fbxBakedKeyframes) return;
    const baked = rec.data.fbxBakedKeyframes;
    const uOff = rec.data.userOffsetKeyframes;
    if (!uOff || ((!uOff.position || uOff.position.length === 0) && (!uOff.rotation || uOff.rotation.length === 0) && (!uOff.scale || uOff.scale.length === 0))) {
      rec.data.originalKeyframes = JSON.parse(JSON.stringify(baked));
      return;
    }
    const nextPos = (baked.position || []).map(k => {
      const dP = (uOff.position && uOff.position.length > 0)
        ? this.engine.interpolateVector3(uOff.position, k.frame, [0, 0, 0])
        : [0, 0, 0];
      return {
        ...k,
        value: [
          parseFloat(((k.value[0] || 0) + dP[0]).toFixed(4)),
          parseFloat(((k.value[1] || 0) + dP[1]).toFixed(4)),
          parseFloat(((k.value[2] || 0) + dP[2]).toFixed(4))
        ]
      };
    });
    const nextRot = (baked.rotation || []).map(k => {
      const dR = (uOff.rotation && uOff.rotation.length > 0)
        ? this.engine.interpolateVector3(uOff.rotation, k.frame, [0, 0, 0])
        : [0, 0, 0];
      return {
        ...k,
        value: [
          parseFloat(((k.value[0] || 0) + dR[0]).toFixed(4)),
          parseFloat(((k.value[1] || 0) + dR[1]).toFixed(4)),
          parseFloat(((k.value[2] || 0) + dR[2]).toFixed(4))
        ]
      };
    });
    rec.data.originalKeyframes = {
      ...(rec.data.originalKeyframes || {}),
      position: nextPos,
      rotation: nextRot,
      fov: baked.fov ? JSON.parse(JSON.stringify(baked.fov)) : []
    };
    if (Array.isArray(uOff.scale) && uOff.scale.length > 0) {
      rec.data.originalKeyframes.scale = JSON.parse(JSON.stringify(uOff.scale));
    }
  }

  recordCameraKeyframeAtFrame(camId, frame, posVal, rotVal, scaleVal = null) {
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.data || (rec.data.type !== 'camera' && rec.data.type !== 'camera_ref')) return;
    this.ensureDefaultCameraState?.(rec);

    const p = Array.isArray(posVal) && posVal.length >= 3
      ? [parseFloat(posVal[0]) || 0, parseFloat(posVal[1]) || 0, parseFloat(posVal[2]) || 0]
      : (rec.mesh ? [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z] : [0, 1.25, 3.8]);
    const r = Array.isArray(rotVal) && rotVal.length >= 3
      ? [parseFloat(rotVal[0]) || 0, parseFloat(rotVal[1]) || 0, parseFloat(rotVal[2]) || 0]
      : (rec.mesh ? [rec.mesh.rotation.x * 180 / Math.PI, rec.mesh.rotation.y * 180 / Math.PI, rec.mesh.rotation.z * 180 / Math.PI] : [-5.2, 0, 0]);
    const s = Array.isArray(scaleVal) && scaleVal.length >= 3
      ? [parseFloat(scaleVal[0]) || 1, parseFloat(scaleVal[1]) || 1, parseFloat(scaleVal[2]) || 1]
      : (rec.mesh ? [rec.mesh.scale.x, rec.mesh.scale.y, rec.mesh.scale.z] : (rec.data.scale || [1, 1, 1]));

    rec._hasUnrecordedMouseAdjustment = false;
    rec._unrecordedPose = null;
    rec.data.pos = [...p];
    rec.data.rot = [...r];
    rec.data.scale = [...s];

    if (rec.mesh) {
      const rOrd = rec.data.rotationOrder || rec.mesh.rotation.order || 'YXZ';
      rec.mesh.position.set(p[0], p[1], p[2]);
      rec.mesh.rotation.order = rOrd;
      rec.mesh.rotation.set(r[0] * Math.PI / 180, r[1] * Math.PI / 180, r[2] * Math.PI / 180, rOrd);
      rec.mesh.scale.set(s[0], s[1], s[2]);
      rec.mesh.updateMatrixWorld(true);
    }

    const offX = parseFloat(rec.data.framingOffsetX) || 0;
    const offY = parseFloat(rec.data.framingOffsetY) || 0;
    const dutch = parseFloat(rec.data.dutchAngle) || 0;
    const rawTargetRot = [r[0] - offY, r[1] + offX, r[2] - dutch];

    if (rec.isFbxAnimatedCamera) {
      if (!rec.data.fbxBakedKeyframes && rec.data.originalKeyframes) {
        rec.data.fbxBakedKeyframes = JSON.parse(JSON.stringify(rec.data.originalKeyframes));
      }
      if (!rec.data.userOffsetKeyframes) {
        rec.data.userOffsetKeyframes = { position: [], rotation: [], scale: [] };
      }
      const baked = rec.data.fbxBakedKeyframes || { position: [], rotation: [] };
      const baseP = (Array.isArray(baked.position) && baked.position.length > 0)
        ? this.engine.interpolateVector3(baked.position, frame, p)
        : p;
      const baseR = (Array.isArray(baked.rotation) && baked.rotation.length > 0)
        ? this.engine.interpolateVector3(baked.rotation, frame, rawTargetRot)
        : rawTargetRot;
      const dP = [
        parseFloat((p[0] - baseP[0]).toFixed(4)),
        parseFloat((p[1] - baseP[1]).toFixed(4)),
        parseFloat((p[2] - baseP[2]).toFixed(4))
      ];
      const dR = [
        parseFloat((rawTargetRot[0] - baseR[0]).toFixed(4)),
        parseFloat((rawTargetRot[1] - baseR[1]).toFixed(4)),
        parseFloat((rawTargetRot[2] - baseR[2]).toFixed(4))
      ];
      const offHolder = { keyframes: rec.data.userOffsetKeyframes };
      this.engine.setKeyframe(offHolder, 'position', dP, frame);
      this.engine.setKeyframe(offHolder, 'rotation', dR, frame);
      if (Math.hypot(s[0] - 1, s[1] - 1, s[2] - 1) > 1e-4 || (Array.isArray(rec.data.userOffsetKeyframes.scale) && rec.data.userOffsetKeyframes.scale.length > 0)) {
        this.engine.setKeyframe(offHolder, 'scale', [...s], frame);
      }
      this._rebuildFbxCameraKeyframesWithUserOffsets(rec);
    } else {
      if (!rec.data.originalKeyframes) {
        rec.data.originalKeyframes = { position: [], rotation: [], fov: [] };
      }
      const origHolder = { keyframes: rec.data.originalKeyframes };
      this.engine.setKeyframe(origHolder, 'position', [...p], frame);
      this.engine.setKeyframe(origHolder, 'rotation', [...rawTargetRot], frame);
      if (Math.hypot(s[0] - 1, s[1] - 1, s[2] - 1) > 1e-4 || (Array.isArray(rec.data.originalKeyframes.scale) && rec.data.originalKeyframes.scale.length > 0)) {
        this.engine.setKeyframe(origHolder, 'scale', [...s], frame);
      }
    }

    this.syncCameraBasePoseFromTransform(camId);
    const posePatch = {
      pos: [...rec.data.pos],
      rot: [...rec.data.rot],
      scale: [...rec.data.scale],
      originalKeyframes: JSON.parse(JSON.stringify(rec.data.originalKeyframes)),
      keyframes: JSON.parse(JSON.stringify(rec.data.originalKeyframes))
    };
    if (rec.data.userOffsetKeyframes) {
      posePatch.userOffsetKeyframes = JSON.parse(JSON.stringify(rec.data.userOffsetKeyframes));
    }
    if (rec.basePose) posePatch.basePose = JSON.parse(JSON.stringify(rec.basePose));
    this.recordCameraEditForActiveShotOrDefault(camId, posePatch);
    this.recomputeCameraComposite(camId);
  }

  applyCameraPoseEdit(camId, newPos, newRot, newScale = null, isCommit = true) {
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.data || (rec.data.type !== 'camera' && rec.data.type !== 'camera_ref')) return;
    this.ensureDefaultCameraState?.(rec);

    const p = Array.isArray(newPos) && newPos.length >= 3
      ? [parseFloat(newPos[0]) || 0, parseFloat(newPos[1]) || 0, parseFloat(newPos[2]) || 0]
      : (rec.mesh ? [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z] : [0, 1.25, 3.8]);
    const r = Array.isArray(newRot) && newRot.length >= 3
      ? [parseFloat(newRot[0]) || 0, parseFloat(newRot[1]) || 0, parseFloat(newRot[2]) || 0]
      : (rec.mesh ? [rec.mesh.rotation.x * 180 / Math.PI, rec.mesh.rotation.y * 180 / Math.PI, rec.mesh.rotation.z * 180 / Math.PI] : [-5.2, 0, 0]);
    const s = Array.isArray(newScale) && newScale.length >= 3
      ? [parseFloat(newScale[0]) || 1, parseFloat(newScale[1]) || 1, parseFloat(newScale[2]) || 1]
      : (rec.mesh ? [rec.mesh.scale.x, rec.mesh.scale.y, rec.mesh.scale.z] : (rec.data.scale || [1, 1, 1]));

    if (rec.mesh) {
      const rOrd = rec.data.rotationOrder || rec.mesh.rotation.order || 'YXZ';
      rec.mesh.position.set(p[0], p[1], p[2]);
      rec.mesh.rotation.order = rOrd;
      rec.mesh.rotation.set(r[0] * Math.PI / 180, r[1] * Math.PI / 180, r[2] * Math.PI / 180, rOrd);
      rec.mesh.scale.set(s[0], s[1], s[2]);
      rec.mesh.updateMatrixWorld(true);
    }

    const curFrame = this.engine.currentFrame || 0;
    if (this.engine.autoKey) {
      if (isCommit) {
        rec._mouseDragBaseline = null;
        this.recordCameraKeyframeAtFrame(camId, curFrame, p, r, s);
      }
      return;
    }

    // If this camera already has keyframe animation (imported animated FBX camera or keyframed camera) and AutoKey is OFF:
    // keep the mouse/Gizmo adjustment as a temporary unrecorded pose at the current frame.
    if (this.hasOriginalAnimation(rec)) {
      rec._hasUnrecordedMouseAdjustment = true;
      rec._unrecordedPose = {
        frame: curFrame,
        pos: [...p],
        rot: [...r],
        scale: [...s],
        fov: rec.mesh?.fov || rec.data.fov || 50
      };
      if (rec.helper) rec.helper.update();
      this.updateInspectorTransformsOnly?.();
      this.updateDirectorHudOverlay?.();
      if (isCommit) this.sceneManager.render();
      return;
    }

    // Protect camera's own baseStagingPose when currently driven by an Override shot (e.g. Imp Cam Override) or bound Path Curve
    const activeOvInfo = this.getActiveOverrideShotInfoAtFrame?.(camId, curFrame);
    if (activeOvInfo) {
      if (activeOvInfo.type === 'imp_cam_override' && activeOvInfo.shot && isCommit) {
        const evalBefore = this.evaluateCameraStateForCameraAtFrame?.(camId, curFrame);
        if (evalBefore && Array.isArray(evalBefore.pos) && Array.isArray(evalBefore.rot)) {
          const shortDiff = (a, b) => (((Number(a) - Number(b) + 180) % 360 + 360) % 360) - 180;
          const dP = [p[0] - evalBefore.pos[0], p[1] - evalBefore.pos[1], p[2] - evalBefore.pos[2]];
          const dR = [shortDiff(r[0], evalBefore.rot[0]), shortDiff(r[1], evalBefore.rot[1]), shortDiff(r[2], evalBefore.rot[2])];
          if (Math.hypot(dP[0], dP[1], dP[2]) > 1e-4 || Math.hypot(dR[0], dR[1], dR[2]) > 1e-4) {
            for (const seg of (this.getRowSegmentsForShot?.(activeOvInfo.shot) || [activeOvInfo.shot])) {
              const pkt = seg?.embeddedControlPackets?.[0];
              if (pkt) {
                const prevOff = pkt._userPoseOffset || { pos: [0, 0, 0], rot: [0, 0, 0] };
                pkt._userPoseOffset = {
                  pos: [
                    Number(((prevOff.pos?.[0] || 0) + dP[0]).toFixed(4)),
                    Number(((prevOff.pos?.[1] || 0) + dP[1]).toFixed(4)),
                    Number(((prevOff.pos?.[2] || 0) + dP[2]).toFixed(4))
                  ],
                  rot: [
                    Number(((prevOff.rot?.[0] || 0) + dR[0]).toFixed(3)),
                    Number(((prevOff.rot?.[1] || 0) + dR[1]).toFixed(3)),
                    Number(((prevOff.rot?.[2] || 0) + dR[2]).toFixed(3))
                  ]
                };
              }
              if (seg) {
                delete seg._evaluatedPackets;
                delete seg._evaluatedPacketsCacheKey;
              }
            }
          }
        }
        rec._mouseDragBaseline = null;
        rec._hasUnrecordedMouseAdjustment = false;
        rec._unrecordedPose = null;
        this.recomputeSingleCameraAfterParamEdit(camId, false);
        if (rec.helper) rec.helper.update();
        this.updateInspectorTransformsOnly?.();
        this.updateDirectorHudOverlay?.();
        this.sceneManager.render();
        this.notifyChange();
        return;
      }
      rec._hasUnrecordedMouseAdjustment = true;
      rec._unrecordedPose = {
        frame: curFrame,
        pos: [...p],
        rot: [...r],
        scale: [...s],
        fov: rec.mesh?.fov || rec.data.fov || 50
      };
      if (isCommit) rec._mouseDragBaseline = null;
      if (rec.helper) rec.helper.update();
      this.updateInspectorTransformsOnly?.();
      this.updateDirectorHudOverlay?.();
      if (isCommit) this.sceneManager.render();
      return;
    }

    rec._hasUnrecordedMouseAdjustment = false;
    rec._unrecordedPose = null;

    this.syncCameraBasePoseFromTransform(camId);

    if (!isCommit) {
      if (rec.baseStagingPose) {
        rec.data.pos = [...rec.baseStagingPose.pos];
        rec.data.rot = [...rec.baseStagingPose.rot];
      } else {
        rec.data.pos = [...p];
        rec.data.rot = [...r];
      }
      rec.data.scale = [...s];
      return;
    }

    rec._mouseDragBaseline = null;

    // 1-step residual alignment on commit so that BaseStagingPose + CameraControl(curFrame) equals the exact mouse-placed pose (p, r)
    if (this.evaluateCameraStateForCameraAtFrame && rec.baseStagingPose) {
      for (const sh of (this.cameraShots || [])) {
        if (sh && sh.cameraId === camId) sh._evaluatedPacketsCacheKey = null;
      }
      const evalAtCur = this.evaluateCameraStateForCameraAtFrame(camId, curFrame);
      if (evalAtCur && Array.isArray(evalAtCur.pos) && Array.isArray(evalAtCur.rot)) {
        const shortDiff = (a, b) => (((Number(a) - Number(b) + 180) % 360 + 360) % 360) - 180;
        const resPos = [p[0] - evalAtCur.pos[0], p[1] - evalAtCur.pos[1], p[2] - evalAtCur.pos[2]];
        const resRot = [shortDiff(r[0], evalAtCur.rot[0]), shortDiff(r[1], evalAtCur.rot[1]), shortDiff(r[2], evalAtCur.rot[2])];
        if (Math.hypot(resPos[0], resPos[1], resPos[2]) > 1e-4 || Math.hypot(resRot[0], resRot[1], resRot[2]) > 1e-4) {
          rec.baseStagingPose.pos = [
            rec.baseStagingPose.pos[0] + resPos[0],
            rec.baseStagingPose.pos[1] + resPos[1],
            rec.baseStagingPose.pos[2] + resPos[2]
          ];
          rec.baseStagingPose.rot = [
            rec.baseStagingPose.rot[0] + resRot[0],
            rec.baseStagingPose.rot[1] + resRot[1],
            rec.baseStagingPose.rot[2] + resRot[2]
          ];
        }
      }
    }

    rec.data.pos = rec.baseStagingPose?.pos ? [...rec.baseStagingPose.pos] : [...p];
    rec.data.rot = rec.baseStagingPose?.rot ? [...rec.baseStagingPose.rot] : [...r];
    rec.data.scale = [...s];

    const posePatch = { pos: [...rec.data.pos], rot: [...rec.data.rot], scale: [...rec.data.scale] };
    if (rec.basePose) posePatch.basePose = JSON.parse(JSON.stringify(rec.basePose));
    if (rec.baseStagingPose) posePatch.baseStagingPose = JSON.parse(JSON.stringify(rec.baseStagingPose));
    this.recordCameraEditForActiveShotOrDefault(camId, posePatch);
    this.recomputeSingleCameraAfterParamEdit(camId, false);

    if (rec.mesh) {
      const rOrd = rec.data.rotationOrder || rec.mesh.rotation.order || 'YXZ';
      rec.mesh.position.set(p[0], p[1], p[2]);
      rec.mesh.rotation.order = rOrd;
      rec.mesh.rotation.set(r[0] * Math.PI / 180, r[1] * Math.PI / 180, r[2] * Math.PI / 180, rOrd);
      rec.mesh.scale.set(s[0], s[1], s[2]);
      rec.mesh.updateMatrixWorld(true);
    }
  }

  worldDeltaToCameraLocal(camRec, worldDeltaArr) {
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    if (!camRec || !camRec.mesh || !camRec.mesh.parent || camRec.mesh.parent === this.sceneManager.scene || !THREE) {
      return [...worldDeltaArr];
    }
    const parentObj = camRec.mesh.parent;
    parentObj.updateMatrixWorld(true);
    const invParent = new THREE.Matrix4().copy(parentObj.matrixWorld).invert();
    const vDelta = new THREE.Vector3(worldDeltaArr[0], worldDeltaArr[1], worldDeltaArr[2]).transformDirection(invParent);
    // Also account for parent scale magnitude
    const ps = new THREE.Vector3();
    parentObj.getWorldScale(ps);
    return [
      vDelta.x / (Math.abs(ps.x) > 1e-5 ? ps.x : 1),
      vDelta.y / (Math.abs(ps.y) > 1e-5 ? ps.y : 1),
      vDelta.z / (Math.abs(ps.z) > 1e-5 ? ps.z : 1)
    ];
  }

  getCameraParentHierarchy(camId) {
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.mesh) return [];
    const chain = [];
    let curr = rec.mesh.parent;
    let depthIdx = 0;
    while (curr && curr !== this.sceneManager.scene) {
      const ancId = curr.userData?.id;
      const ancRec = ancId ? this.sceneManager.sceneObjects.get(ancId) : null;
      const rotOrder = curr.rotation?.order || ancRec?.data?.rotationOrder || 'XYZ';
      if (curr.quaternion) {
        curr.rotation.setFromQuaternion(curr.quaternion, rotOrder);
      }
      chain.push({
        id: `null_parent_${ancId || curr.name || depthIdx}`,
        originalId: ancId || curr.name || `parent_${depthIdx}`,
        name: `${curr.name || ancRec?.data?.name || 'Transform'} (Null)`,
        type: 'null',
        pos: [curr.position.x, curr.position.y, curr.position.z],
        rot: [
          curr.rotation.x * 180 / Math.PI,
          curr.rotation.y * 180 / Math.PI,
          curr.rotation.z * 180 / Math.PI
        ],
        scale: [curr.scale.x, curr.scale.y, curr.scale.z],
        rotationOrder: rotOrder,
        keyframes: ancRec?.data?.originalKeyframes || ancRec?.data?.keyframes || {},
        originalKeyframes: ancRec?.data?.originalKeyframes || null
      });
      curr = curr.parent;
      depthIdx++;
    }
    // Reverse so order is outermost root -> immediate parent
    return chain.reverse();
  }

  startPathCurveTargetPick(curveId) {
    if (!curveId || !this.sceneManager.sceneObjects.has(curveId)) return;
    if (this.activePathTargetPickCurveId === curveId) {
      this.cancelPathCurveTargetPick();
      return;
    }
    this.activePathTargetPickCurveId = curveId;
    if (this.sceneManager?.canvas) this.sceneManager.canvas.style.cursor = 'crosshair';
    const banner = document.getElementById('engine-status-banner');
    if (banner) {
      banner.style.display = 'block';
      banner.innerHTML = '<span style="color:#00d2ff;font-weight:bold;">正在为「路径曲线」选择驱动目标：请在 3D 视口或 Scene Hierarchy 中点击任意相机、角色或物体 (按 Esc 取消)...</span>';
    }
    const curveRec = this.sceneManager.sceneObjects.get(curveId);
    if (curveRec && this.sceneManager.selectedObjectId === curveId) {
      this.renderEntitySpecificParams(curveRec);
    }
  }

  cancelPathCurveTargetPick() {
    if (!this.activePathTargetPickCurveId) return;
    const curveId = this.activePathTargetPickCurveId;
    this.activePathTargetPickCurveId = null;
    if (this.sceneManager?.canvas) this.sceneManager.canvas.style.cursor = 'default';
    const banner = document.getElementById('engine-status-banner');
    if (banner) banner.style.display = 'none';
    const curveRec = this.sceneManager.sceneObjects.get(curveId);
    if (curveRec && this.sceneManager.selectedObjectId === curveId) {
      this.renderEntitySpecificParams(curveRec);
    }
  }

  completePathCurveTargetPick(pickedId, fromViewport = false) {
    const curveId = this.activePathTargetPickCurveId;
    if (!curveId) return;
    this.activePathTargetPickCurveId = null;
    if (this.sceneManager?.canvas) this.sceneManager.canvas.style.cursor = 'default';
    const banner = document.getElementById('engine-status-banner');
    if (banner) banner.style.display = 'none';

    const curveRec = this.sceneManager.sceneObjects.get(curveId);
    if (!curveRec || curveRec.data?.type !== 'camera_trajectory_curve') return;

    let targetId = pickedId;
    let targetRec = targetId ? this.sceneManager.sceneObjects.get(targetId) : null;
    if (!targetRec || targetId === 'grid_default' || targetId === curveId || targetRec.data?.type === 'camera_trajectory_curve' || targetRec.data?.type === 'trajectory_control_point' || targetRec.data?.type === 'trajectory_tangent_handle') {
      if (this.sceneManager.selectedObjectId === curveId) this.renderEntitySpecificParams(curveRec);
      return;
    }

    // If clicked in 3D viewport on a child mesh/bone of a character or blockout group, resolve to its root object so the whole character/group moves along the path
    if (fromViewport && targetRec.parentId && targetRec.data?.type !== 'camera' && targetRec.data?.type !== 'camera_ref') {
      let rootR = targetRec;
      while (rootR && rootR.parentId && this.sceneManager.sceneObjects.has(rootR.parentId)) {
        rootR = this.sceneManager.sceneObjects.get(rootR.parentId);
      }
      if (rootR && rootR.data?.id) {
        targetId = rootR.data.id;
        targetRec = rootR;
      }
    }

    const oldTargetId = curveRec.data.targetObjectId || curveRec.data.targetCameraId || null;

    // 0. If any OTHER path curve was previously bound to targetId, unbind that other curve without deleting it
    for (const [otherCid, otherRec] of this.sceneManager.sceneObjects.entries()) {
      if (otherCid !== curveId && otherRec?.data?.type === 'camera_trajectory_curve') {
        if (otherRec.data.targetObjectId === targetId || otherRec.data.targetCameraId === targetId) {
          otherRec.data.targetObjectId = null;
          otherRec.data.targetCameraId = null;
          if (otherRec.data.bezierTrajectory && typeof otherRec.data.bezierTrajectory === 'object') {
            otherRec.data.bezierTrajectory.targetObjectId = null;
            otherRec.data.bezierTrajectory.targetCameraId = null;
          }
        }
      }
    }

    // 1. Rebind curveRec to the new targetId FIRST so cleaning up oldTargetId never mistakes curveRec as still bound to oldTargetId!
    curveRec.data.targetObjectId = targetId;
    curveRec.data.targetCameraId = targetId;
    if (curveRec.data.bezierTrajectory && typeof curveRec.data.bezierTrajectory === 'object') {
      curveRec.data.bezierTrajectory.curveId = curveId;
      curveRec.data.bezierTrajectory.targetObjectId = targetId;
      curveRec.data.bezierTrajectory.targetCameraId = targetId;
    }
    if (curveRec.mesh) {
      curveRec.mesh.visible = this.sceneManager.helpersVisible && !curveRec.data.hiddenBySceneLayer;
      if (curveRec.mesh.userData) curveRec.mesh.userData.targetCameraId = targetId;
    }
    for (const cid of (curveRec.childrenIds || [])) {
      const cr = this.sceneManager.sceneObjects.get(cid);
      if (cr?.data) cr.data.targetCameraId = targetId;
    }
    for (const hid of (curveRec.handleIds || [])) {
      const hr = this.sceneManager.sceneObjects.get(hid);
      if (hr?.data) hr.data.targetCameraId = targetId;
    }

    // 2. Cleanly detach oldTargetId without deleting or hiding the curve
    if (oldTargetId && oldTargetId !== targetId) {
      const oldRec = this.sceneManager.sceneObjects.get(oldTargetId);
      if (oldRec && oldRec.data) {
        if (oldRec.data.type === 'camera' || oldRec.data.type === 'camera_ref') {
          delete oldRec.data.pathCurveId;
          oldRec.data.motionKeyframes = null;
          oldRec.data.bezierTrajectory = null;
          oldRec.data.motionPresetName = 'reset';
          if (oldRec.defaultCameraState) {
            oldRec.defaultCameraState.pathCurveId = null;
            oldRec.defaultCameraState.motionKeyframes = null;
            oldRec.defaultCameraState.bezierTrajectory = null;
            oldRec.defaultCameraState.motionPresetName = 'reset';
          }
          for (const s of (this.cameraShots || [])) {
            if (s && s.cameraId === oldTargetId && s.cameraOverrides) {
              s.cameraOverrides.pathCurveId = null;
              s.cameraOverrides.motionKeyframes = null;
              s.cameraOverrides.bezierTrajectory = null;
              s.cameraOverrides.motionPresetName = 'reset';
            }
          }
          this.recordLocalOverride?.(oldTargetId, {
            pathCurveId: null,
            motionKeyframes: null,
            bezierTrajectory: null,
            motionPresetName: 'reset'
          });
          this.recomputeCameraComposite(oldTargetId);
        } else {
          delete oldRec.data.pathCurveId;
          delete oldRec.data.bezierTrajectory;
          if (oldRec.data.keyframes) {
            delete oldRec.data.keyframes.position;
            delete oldRec.data.keyframes.rotation;
          }
          this.recordLocalOverride?.(oldTargetId, {
            pathCurveId: null,
            bezierTrajectory: null,
            keyframes: oldRec.data.keyframes ? JSON.parse(JSON.stringify(oldRec.data.keyframes)) : {}
          });
        }
      }
    }

    if (targetRec.data.type === 'camera' || targetRec.data.type === 'camera_ref') {
      targetRec.data.pathCurveId = curveId;
      targetRec.data.motionPresetName = 'freehand_path';
    } else {
      targetRec.data.pathCurveId = curveId;
    }

    this.onTrajectoryCurveOrPointTransformed(curveId, true);
    this.gizmoManager.attachToObject(curveId);
    this.updateOutliner();
    this.updateInspector();
    this.sceneManager.render();
    this.notifyChange({ immediateUndo: true });
  }

  onTrajectoryCurveOrPointTransformed(id, isCommit = false) {
    const rec = this.sceneManager.sceneObjects.get(id);
    if (!rec || !rec.data) return;

    const curveId = (rec.data.type === 'camera_trajectory_curve') ? id : rec.data.parentId;
    const curveRec = this.sceneManager.sceneObjects.get(curveId);
    if (!curveRec) return;

    // If user dragged a 3D Bezier Tangent Handle directly, update its control point's handleIn / handleOut
    if (rec.data.type === 'trajectory_tangent_handle' && rec.data.cpId) {
      const cpRec = this.sceneManager.sceneObjects.get(rec.data.cpId);
      if (cpRec && cpRec.mesh && rec.mesh) {
        cpRec.data.autoSmoothHandles = false;
        const dx = parseFloat((rec.mesh.position.x - cpRec.mesh.position.x).toFixed(3));
        const dy = parseFloat((rec.mesh.position.y - cpRec.mesh.position.y).toFixed(3));
        const dz = parseFloat((rec.mesh.position.z - cpRec.mesh.position.z).toFixed(3));
        const deltaVec = [dx, dy, dz];
        const dLen = Math.hypot(dx, dy, dz);

        if (rec.data.handleType === 'in') {
          cpRec.data.handleIn = deltaVec;
          if (cpRec.data.mirrorTangentHandles !== false && Array.isArray(cpRec.data.handleOut) && dLen > 1e-4) {
            const outLen = Math.hypot(cpRec.data.handleOut[0], cpRec.data.handleOut[1], cpRec.data.handleOut[2]) || dLen;
            cpRec.data.handleOut = [
              parseFloat(((-dx / dLen) * outLen).toFixed(3)),
              parseFloat(((-dy / dLen) * outLen).toFixed(3)),
              parseFloat(((-dz / dLen) * outLen).toFixed(3))
            ];
          }
        } else {
          cpRec.data.handleOut = deltaVec;
          if (cpRec.data.mirrorTangentHandles !== false && Array.isArray(cpRec.data.handleIn) && dLen > 1e-4) {
            const inLen = Math.hypot(cpRec.data.handleIn[0], cpRec.data.handleIn[1], cpRec.data.handleIn[2]) || dLen;
            cpRec.data.handleIn = [
              parseFloat(((-dx / dLen) * inLen).toFixed(3)),
              parseFloat(((-dy / dLen) * inLen).toFixed(3)),
              parseFloat(((-dz / dLen) * inLen).toFixed(3))
            ];
          }
        }
      }
    }

    this.sceneManager.rebuildTrajectoryCurveGeometry(curveId);

    const targetId = curveRec.data.targetObjectId || curveRec.data.targetCameraId || null;
    const targetRec = targetId ? this.sceneManager.sceneObjects.get(targetId) : null;
    if (!targetRec || !targetRec.data) {
      this.sceneManager.render();
      if (isCommit) {
        if (this.sceneManager.selectedObjectId === id) {
          this.renderEntitySpecificParams(rec);
        }
        this.notifyChange();
      }
      return;
    }

    const sampledWorldPosKfs = this.sceneManager.sampleWorldPointsFromBezierTrajectory(curveId, 60);
    if (sampledWorldPosKfs && sampledWorldPosKfs.length >= 2) {
      const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
      const isTargetCam = (targetRec.data.type === 'camera' || targetRec.data.type === 'camera_ref');

      if (isTargetCam) {
        const camRec = targetRec;
        const targetCamId = targetId;
        camRec.data.pathCurveId = curveId;
        if (!camRec.data.motionKeyframes) {
          camRec.data.motionKeyframes = { position: [], rotation: [], fov: [] };
        }
        camRec.data.motionKeyframes.position = sampledWorldPosKfs;
        const p0 = [...(sampledWorldPosKfs[0]?.value || [0, 1.25, 3.8])];
        camRec.data.motionKeyframes.originPos = p0;

        const facePathOn = (curveRec.data.facePath !== undefined) ? !!curveRec.data.facePath : (curveRec.data.bezierTrajectory?.facePath !== undefined ? !!curveRec.data.bezierTrajectory.facePath : true);
        const curFov = camRec.data.userFov || camRec.data.fov || 50;
        const startF = sampledWorldPosKfs[0]?.frame ?? 0;
        const endF = sampledWorldPosKfs[sampledWorldPosKfs.length - 1]?.frame ?? (this.engine?.totalFrames || 120);
        const kfFov = [
          { frame: startF, value: curFov, interpolation: 'smooth' },
          { frame: endF, value: curFov, interpolation: 'smooth' }
        ];

        if ((facePathOn || camRec.data.aimMode === 'look_at') && THREE) {
          const kfRot = [];
          const camTargetId = camRec.data.targetObjectId || this.presetTargetId || null;
          const useLookAtTarget = (camRec.data.aimMode === 'look_at') || (camTargetId && !facePathOn);
          const anchorArr = useLookAtTarget
            ? (this.resolveControlPacketTargetInfo ? this.resolveControlPacketTargetInfo(camRec, null, camRec.data.targetAnchor || 'chest').pos : this.getTargetAnchorWorldPosition?.(camTargetId, camRec.data.targetAnchor || 'chest'))
            : null;
          const targetCenter = anchorArr
            ? new THREE.Vector3(anchorArr[0], anchorArr[1], anchorArr[2])
            : (camTargetId && !facePathOn ? this.getTargetCenter?.(camTargetId) : null);
          const dummyCam = new THREE.PerspectiveCamera();
          dummyCam.rotation.order = 'YXZ';
          let prevYaw = null;

          for (let i = 0; i < sampledWorldPosKfs.length; i++) {
            const cur = sampledWorldPosKfs[i];
            const next = sampledWorldPosKfs[Math.min(sampledWorldPosKfs.length - 1, i + 1)];
            const prev = sampledWorldPosKfs[Math.max(0, i - 1)];
            dummyCam.position.set(cur.value[0], cur.value[1], cur.value[2]);
            if (targetCenter) {
              dummyCam.lookAt(targetCenter);
            } else if (facePathOn) {
              let tangent = new THREE.Vector3(
                next.value[0] - cur.value[0],
                next.value[1] - cur.value[1],
                next.value[2] - cur.value[2]
              );
              if (tangent.lengthSq() <= 1e-6) {
                tangent.set(
                  next.value[0] - prev.value[0],
                  next.value[1] - prev.value[1],
                  next.value[2] - prev.value[2]
                );
              }
              if (tangent.lengthSq() > 1e-6) {
                tangent.normalize();
                dummyCam.lookAt(
                  cur.value[0] + tangent.x * 5,
                  cur.value[1] + tangent.y * 5,
                  cur.value[2] + tangent.z * 5
                );
              }
            }
            const pathRotDeg = parseFloat(curveRec.data.pathRotation ?? curveRec.data.bezierTrajectory?.pathRotation ?? 0) || 0;
            const pitchDeg = parseFloat(((dummyCam.rotation.x * 180 / Math.PI) + pathRotDeg).toFixed(3));
            let yawDeg = dummyCam.rotation.y * 180 / Math.PI;
            if (prevYaw !== null) {
              const diff = ((((yawDeg - prevYaw) % 360) + 540) % 360) - 180;
              yawDeg = prevYaw + diff;
            }
            prevYaw = yawDeg;
            kfRot.push({
              frame: cur.frame,
              value: [
                pitchDeg,
                parseFloat(yawDeg.toFixed(3)),
                0
              ],
              interpolation: 'smooth'
            });
          }
          const r0 = kfRot.length > 0 ? [...kfRot[0].value] : [...(camRec.data.rot || [0, 0, 0])];
          camRec.data.motionKeyframes.originRot = r0;
          camRec.data.motionKeyframes.originFov = curFov;
          camRec.data.motionKeyframes.rotation = kfRot;
          camRec.data.motionKeyframes.fov = kfFov;
          camRec.baseStagingPose = {
            pos: [...p0],
            rot: [...r0],
            fov: curFov,
            far: camRec.data.far || 100
          };
          camRec.data.pos = [...p0];
          camRec.data.rot = [...r0];
        } else {
          const rBase = [...(camRec.baseStagingPose?.rot || camRec.data.rot || [0, 0, 0])];
          camRec.data.motionKeyframes.originRot = rBase;
          camRec.data.motionKeyframes.originFov = curFov;
          camRec.data.motionKeyframes.rotation = [];
          camRec.data.motionKeyframes.fov = kfFov;
          camRec.baseStagingPose = {
            pos: [...p0],
            rot: [...rBase],
            fov: curFov,
            far: camRec.data.far || 100
          };
          camRec.data.pos = [...p0];
        }

        this.recordCameraEditForActiveShotOrDefault?.(targetCamId, {
          pos: [...(camRec.data.pos || p0)],
          rot: [...(camRec.data.rot || [0, 0, 0])],
          pathCurveId: curveId,
          baseStagingPose: camRec.baseStagingPose ? JSON.parse(JSON.stringify(camRec.baseStagingPose)) : undefined,
          motionKeyframes: JSON.parse(JSON.stringify(camRec.data.motionKeyframes)),
          bezierTrajectory: camRec.data.bezierTrajectory ? JSON.parse(JSON.stringify(camRec.data.bezierTrajectory)) : null,
          motionPresetName: camRec.data.motionPresetName
        });
        const isDraggingFromTargetCamView = !!(
          this.gizmoManager?.isTransforming &&
          camRec.mesh &&
          this.gizmoManager.transformCamera === camRec.mesh
        );
        const savedViewPos = isDraggingFromTargetCamView ? camRec.mesh.position.clone() : null;
        const savedViewQuat = isDraggingFromTargetCamView ? camRec.mesh.quaternion.clone() : null;
        if (isDraggingFromTargetCamView) {
          camRec._editingCurveInOwnView = true;
          camRec._curveEditViewPose = {
            pos: [savedViewPos.x, savedViewPos.y, savedViewPos.z],
            quat: [savedViewQuat.x, savedViewQuat.y, savedViewQuat.z, savedViewQuat.w]
          };
        }
        this.recomputeCameraShotBindingsForCamera?.(targetCamId);
        this.recomputeCameraComposite(targetCamId);
        if (isDraggingFromTargetCamView && camRec.mesh && savedViewPos && savedViewQuat) {
          camRec.mesh.position.copy(savedViewPos);
          camRec.mesh.quaternion.copy(savedViewQuat);
          camRec.mesh.rotation.setFromQuaternion(savedViewQuat, camRec.data.rotationOrder || 'YXZ');
          camRec.mesh.updateMatrixWorld(true);
        }
      } else {
        // Drive 3D Object or Character along the Path Curve!
        // Use YXZ rotationOrder so rotation[1] is horizontal heading along the segment (cur -> next)
        // and rotation[0] rotates around the horizontal left-right axis perpendicular to the segment (cur -> next).
        const pathRotDeg = parseFloat(curveRec.data.pathRotation ?? curveRec.data.bezierTrajectory?.pathRotation ?? 0) || 0;
        const pitchUpXDeg = parseFloat((-pathRotDeg).toFixed(3));
        targetRec.data.rotationOrder = 'YXZ';
        if (targetRec.mesh) {
          targetRec.mesh.rotation.order = 'YXZ';
        }
        const kfRot = [];
        let prevYaw = targetRec.data.rot?.[1] || 0;
        for (let i = 0; i < sampledWorldPosKfs.length; i++) {
          const cur = sampledWorldPosKfs[i];
          const next = sampledWorldPosKfs[Math.min(sampledWorldPosKfs.length - 1, i + 1)];
          const prev = sampledWorldPosKfs[Math.max(0, i - 1)];
          // Vector of the line between the current point on the curve and the next point (fallback to prev->cur at end point)
          let dx = next.value[0] - cur.value[0];
          let dz = next.value[2] - cur.value[2];
          if (Math.hypot(dx, dz) < 1e-4) {
            dx = next.value[0] - prev.value[0];
            dz = next.value[2] - prev.value[2];
          }
          let yawDeg = prevYaw;
          if (Math.hypot(dx, dz) > 1e-4) {
            const rawYaw = Math.atan2(dx, dz) * 180 / Math.PI;
            // Unwrap angle relative to prevYaw to prevent 180/-180 flips
            const diff = ((((rawYaw - prevYaw) % 360) + 540) % 360) - 180;
            yawDeg = parseFloat((prevYaw + diff).toFixed(3));
            prevYaw = yawDeg;
          }
          kfRot.push({
            frame: cur.frame,
            value: [pitchUpXDeg, yawDeg, 0],
            interpolation: 'smooth'
          });
        }
        const facePathObj = (curveRec.data.facePath !== undefined) ? !!curveRec.data.facePath : (curveRec.data.bezierTrajectory?.facePath !== undefined ? !!curveRec.data.bezierTrajectory.facePath : true);
        if (!targetRec.data.keyframes) targetRec.data.keyframes = {};
        targetRec.data.keyframes.position = sampledWorldPosKfs;
        if (facePathObj) {
          targetRec.data.keyframes.rotation = kfRot;
        }
        delete targetRec.data.keyframes.position_x;
        delete targetRec.data.keyframes.position_y;
        delete targetRec.data.keyframes.position_z;
        delete targetRec.data.keyframes.rotation_x;
        delete targetRec.data.keyframes.rotation_y;
        delete targetRec.data.keyframes.rotation_z;
        targetRec.data.pathCurveId = curveId;
        targetRec.data.bezierTrajectory = curveRec.data.bezierTrajectory ? JSON.parse(JSON.stringify(curveRec.data.bezierTrajectory)) : null;

        const state = this.engine.evaluateObject(targetRec.data, this.engine.currentFrame || 0);
        if (state) {
          this.sceneManager.updateObjectTransform(targetId, state);
          if (state.rotation) {
            targetRec.data.rot = [...state.rotation];
          }
        }
        this.recordLocalOverride?.(targetId, {
          rotationOrder: 'YXZ',
          keyframes: JSON.parse(JSON.stringify(targetRec.data.keyframes)),
          bezierTrajectory: targetRec.data.bezierTrajectory,
          pathCurveId: curveId
        });
        this.curveEditor?.draw?.();
      }
    }
    if (isCommit) {
      this.recordLocalOverride?.(curveId, {
        pos: [...(curveRec.data.pos || [0, 0, 0])],
        rot: [...(curveRec.data.rot || [0, 0, 0])],
        scale: [...(curveRec.data.scale || [1, 1, 1])],
        color: curveRec.data.color,
        hasCustomColor: !!curveRec.data.hasCustomColor,
        bezierTrajectory: curveRec.data.bezierTrajectory ? JSON.parse(JSON.stringify(curveRec.data.bezierTrajectory)) : null
      });
      if (this.sceneManager.selectedObjectId === id) {
        this.renderEntitySpecificParams(rec);
      }
      this.notifyChange();
    }
  }

  insertControlPointOnBezierCurve(curveId, afterIndex = null) {
    const curveRec = this.sceneManager.sceneObjects.get(curveId);
    if (!curveRec || curveRec.data.type !== 'camera_trajectory_curve') return;
    const targetId = curveRec.data.targetObjectId || curveRec.data.targetCameraId || null;

    this.sceneManager.rebuildTrajectoryCurveGeometry(curveId);
    const bt = curveRec.data.bezierTrajectory;
    if (!bt || !Array.isArray(bt.controlPoints) || bt.controlPoints.length < 2) return;

    const cps = bt.controlPoints;
    let insIdx = (afterIndex !== null && afterIndex >= 0 && afterIndex < cps.length - 1)
      ? afterIndex
      : Math.floor((cps.length - 1) / 2);

    const pA = cps[insIdx].localPos;
    const pB = cps[insIdx + 1].localPos;
    const fA = cps[insIdx].frame || 0;
    const fB = cps[insIdx + 1].frame || 120;
    const midPos = [
      parseFloat(((pA[0] + pB[0]) * 0.5).toFixed(3)),
      parseFloat(((pA[1] + pB[1]) * 0.5).toFixed(3)),
      parseFloat(((pA[2] + pB[2]) * 0.5).toFixed(3))
    ];
    const midFrame = Math.round((fA + fB) * 0.5);

    cps.splice(insIdx + 1, 0, {
      frame: midFrame,
      localPos: midPos,
      handleIn: [0, 0, 0],
      handleOut: [0, 0, 0],
      autoSmoothHandles: true
    });

    this.sceneManager.createOrUpdateBezierTrajectoryCurve(curveId, bt);
    const idSuffix = curveId;
    const newCpId = `traj_cp_${idSuffix}_${insIdx + 1}`;
    this.onTrajectoryCurveOrPointTransformed(curveId, true);
    this.updateOutliner();
    if (this.sceneManager.sceneObjects.has(newCpId)) {
      this.gizmoManager.setMode('translate');
      this.gizmoManager.attachToObject(newCpId);
    }
  }

  deleteControlPointOnBezierCurve(curveId, cpIndex) {
    const curveRec = this.sceneManager.sceneObjects.get(curveId);
    if (!curveRec || curveRec.data.type !== 'camera_trajectory_curve') return;

    this.sceneManager.rebuildTrajectoryCurveGeometry(curveId);
    const bt = curveRec.data.bezierTrajectory;
    if (!bt || !Array.isArray(bt.controlPoints) || bt.controlPoints.length <= 2) return;

    bt.controlPoints.splice(cpIndex, 1);
    this.sceneManager.createOrUpdateBezierTrajectoryCurve(curveId, bt);
    this.onTrajectoryCurveOrPointTransformed(curveId, true);
    this.updateOutliner();
    this.gizmoManager.attachToObject(curveId);
  }

  restoreCameraToBasePose(camId = null) {
    const targetCamId = camId || this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(targetCamId);
    if (!camRec || !camRec.data) return;
    this.ensureDefaultCameraState?.(camRec);

    // 1. Remove Motion Script (运镜脚本) effect and unbind any Path Curve without deleting the curve itself
    camRec._hasUnrecordedMouseAdjustment = false;
    camRec._unrecordedPose = null;
    delete camRec.data.pathCurveId;
    camRec.data.motionKeyframes = null;
    camRec.data.bezierTrajectory = null;
    camRec.data.motionPresetName = 'reset';
    for (const [, orec] of this.sceneManager.sceneObjects.entries()) {
      if (orec && orec.data?.type === 'camera_trajectory_curve') {
        if (orec.data.targetObjectId === targetCamId || orec.data.targetCameraId === targetCamId) {
          orec.data.targetObjectId = null;
          orec.data.targetCameraId = null;
          if (orec.data.bezierTrajectory && typeof orec.data.bezierTrajectory === 'object') {
            orec.data.bezierTrajectory.targetObjectId = null;
            orec.data.bezierTrajectory.targetCameraId = null;
          }
        }
      }
    }

    if (targetCamId === (this.sceneManager.activeCameraId || 'director_cam_1')) {
      this.currentMotionPreset = 'reset';
      const selPreset = document.getElementById('inner-preset-motion-select');
      if (selPreset) selPreset.value = 'reset';
    }

    // Clear temporary Quick Shot Blocking & manual framing offsets
    camRec.data.shotBlockPreset = null;
    camRec.data.shotBlockOffset = null;
    camRec.data.framingOffsetX = 0;
    camRec.data.framingOffsetY = 0;
    camRec.data.dutchAngle = 0;

    // 2. Check if camera has original animation keyframes (有动画关键帧的相机 vs 没动画的相机)
    if (this.hasOriginalAnimation(camRec)) {
      // Camera WITH original animation keyframes:
      // Only remove the Motion Script effect, preserving original keyframe motion (originalKeyframes) and camera_control (controlData)!
      this.recomputeCameraComposite(targetCamId);
    } else {
      // Camera WITHOUT original animation keyframes:
      // Reset to the latest recorded Base Pose (or initialPose if not yet recorded), while preserving camera_control (controlData)!
      const targetPose = camRec.basePose || camRec.initialPose || {
        pos: [0, 1.25, 3.8],
        rot: [-5.2, 0, 0],
        fov: 50,
        far: 100
      };

      camRec.baseStagingPose = {
        pos: [...targetPose.pos],
        rot: [...targetPose.rot],
        fov: targetPose.fov || 50,
        far: targetPose.far !== undefined ? targetPose.far : 100
      };

      const stacked = this.getStackedBasePose(camRec);
      camRec.data.pos = [...stacked.pos];
      camRec.data.rot = [...stacked.rot];
      camRec.data.fov = stacked.fov;
      camRec.data.userFov = stacked.fov;
      camRec.data.focalLengthMm = this.sceneManager.fovToFocalLength(stacked.fov);
      if (stacked.far !== undefined) {
        camRec.data.far = stacked.far;
        camRec.data.userFar = stacked.far;
      }

      if (camRec.mesh) {
        const rotOrder = camRec.data.rotationOrder || camRec.mesh.rotation.order || 'YXZ';
        camRec.mesh.position.set(stacked.pos[0], stacked.pos[1], stacked.pos[2]);
        camRec.mesh.rotation.order = rotOrder;
        camRec.mesh.rotation.set(
          stacked.rot[0] * Math.PI / 180,
          stacked.rot[1] * Math.PI / 180,
          stacked.rot[2] * Math.PI / 180,
          rotOrder
        );
        camRec.mesh.fov = stacked.fov;
        if (stacked.far !== undefined) camRec.mesh.far = Math.max(0.51, stacked.far);
        camRec.mesh.updateProjectionMatrix();
        camRec.mesh.updateMatrixWorld(true);
        if (camRec.helper) camRec.helper.update();
      }

      this.recomputeCameraComposite(targetCamId);
    }

    this.recordCameraEditForActiveShotOrDefault?.(targetCamId, {
      pos: [...(camRec.data.pos || [0, 1.25, 3.8])],
      rot: [...(camRec.data.rot || [-5.2, 0, 0])],
      fov: camRec.data.fov || 50,
      userFov: camRec.data.userFov || camRec.data.fov || 50,
      focalLengthMm: camRec.data.focalLengthMm || this.sceneManager.fovToFocalLength(camRec.data.fov || 50),
      shotBlockPreset: null,
      shotBlockOffset: null,
      framingOffsetX: 0,
      framingOffsetY: 0,
      dutchAngle: 0,
      motionKeyframes: null,
      bezierTrajectory: null,
      motionPresetName: 'reset'
    });

    if (this.sceneManager.cameraController?.syncDirectorTargetFromCamera) {
      this.sceneManager.cameraController.syncDirectorTargetFromCamera();
    }

    if (this.sceneManager.selectedObjectId === targetCamId) {
      this.renderEntitySpecificParams(camRec);
    }
    this.updateOutliner();
    this.updateInspectorTransformsOnly();
    this.updateDirectorHudOverlay();
    this.sceneManager.render();
    this.notifyChange();
  }

  captureCameraBaseStagingPose(camId = null) {
    const targetCamId = camId || this.sceneManager.selectedObjectId || this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(targetCamId);
    if (!camRec || !camRec.data || camRec.data.type !== 'camera') return;
    this.syncCameraBasePoseFromTransform(targetCamId);
  }

  onDirectorCameraMouseManipulated(explicitCamId = null, isCommit = true) {
    const activeCamId = explicitCamId || this.sceneManager.resolveEffectiveCameraId?.() || this.sceneManager.activeCameraId || 'director_cam_1';
    const camRec = this.sceneManager.sceneObjects.get(activeCamId);
    if (!camRec || !camRec.mesh) return;

    const navState = this.sceneManager.cameraController?.state;
    // If user manually rotates or pans in Director Cam view while LookAt was locked, switch Aim to 'free' so it doesn't snap back on release
    if ((navState === 'rotate' || navState === 'pan') && camRec.data?.aimMode === 'look_at') {
      camRec.data.aimMode = 'free';
      if (this.sceneManager.selectedObjectId === activeCamId) {
        const inspAim = document.getElementById('cam-aim-mode');
        if (inspAim) inspAim.value = 'free';
      }
    }

    const dutch = parseFloat(camRec.data?.dutchAngle) || 0;
    const rotOrder = camRec.data?.rotationOrder || camRec.mesh.rotation.order || 'YXZ';
    camRec.mesh.rotation.order = rotOrder;
    camRec.mesh.rotation.setFromQuaternion(camRec.mesh.quaternion, rotOrder);
    if (dutch !== 0) {
      camRec.mesh.rotation.z = dutch * Math.PI / 180;
    }

    const newPos = [camRec.mesh.position.x, camRec.mesh.position.y, camRec.mesh.position.z];
    const newRot = [
      camRec.mesh.rotation.x * 180 / Math.PI,
      camRec.mesh.rotation.y * 180 / Math.PI,
      camRec.mesh.rotation.z * 180 / Math.PI
    ];

    this.applyCameraPoseEdit(activeCamId, newPos, newRot, null, isCommit);

    if (camRec.helper) camRec.helper.update();
    this.updateInspectorTransformsOnly();
    this.updateDirectorHudOverlay();
  };

  initDefaultScene() {
    // 1. Studio Lighting default enabled in 🏛️3D Stage
    const enableDefaultLight = (this.workspaceRoleMode === 'stage');
    this.sceneManager.setStudioLighting(enableDefaultLight);
    const studioLightBtn = document.getElementById('btn-toggle-studio-lighting');
    if (studioLightBtn) {
      studioLightBtn.classList.toggle('active', enableDefaultLight);
      studioLightBtn.classList.toggle('off', !enableDefaultLight);
      studioLightBtn.textContent = enableDefaultLight ? '工作室照明: 开' : '工作室照明: 关';
    }

    // 2. New 3D Stage panel starts clean: NO default camera, empty Scene Layers, and empty Camera Shots
    this.sceneManager.activeCameraId = null;
    this._defaultCamDeleted = true;

    try {
      this.gizmoManager.setMode("translate");
      this.gizmoManager.detach();
    } catch(e) {
      console.error('Error initializing default scene:', e);
    } finally {
      this.ensureDefaultTracksInitialized();
      this.updateOutliner();
      this.updateInspector();
    }
  }

  initLayoutResizers() {
    const splitterV = document.getElementById("splitter-inspector");
    const splitterH = document.getElementById("splitter-timeline");
    const sidebar = document.querySelector(".right-sidebar");
    const timeline = document.querySelector(".timeline-dock");

    // 1. Vertical Splitter (Inspector width: left/right resize)
    if (splitterV && sidebar) {
      let startX = 0;
      let startW = 0;

      const onPointerMoveV = (e) => {
        const deltaX = e.clientX - startX;
        // Sidebar is on the right, so dragging left (negative deltaX) widens it
        const newWidth = Math.max(160, Math.min(window.innerWidth * 0.65, startW - deltaX));
        document.documentElement.style.setProperty("--sidebar-width", `${newWidth}px`);
        sidebar.style.width = `${newWidth}px`;
        this.updateAspectFrame();
        this.sceneManager?.onWindowResize();
        this.curveEditor?.resize?.();
      };

      const onPointerUpV = (e) => {
        try { if (e && e.pointerId) splitterV.releasePointerCapture(e.pointerId); } catch(err) {}
        splitterV.classList.remove("dragging");
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("pointermove", onPointerMoveV);
        window.removeEventListener("pointerup", onPointerUpV);
        this.updateAspectFrame();
        this.sceneManager?.onWindowResize();
        this.curveEditor?.resize?.();
      };

      splitterV.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        try { splitterV.setPointerCapture(e.pointerId); } catch(err) {}
        startX = e.clientX;
        startW = sidebar.offsetWidth;
        splitterV.classList.add("dragging");
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        window.addEventListener("pointermove", onPointerMoveV);
        window.addEventListener("pointerup", onPointerUpV);
      });
    }

    // 2. Horizontal Splitter (Timeline / Curve Editor height: up/down resize)
    if (splitterH && timeline) {
      let startY = 0;
      let startH = 0;

      const onPointerMoveH = (e) => {
        const deltaY = e.clientY - startY;
        // Timeline is on the bottom, so dragging up (negative deltaY) heightens it
        const newHeight = Math.max(80, Math.min(window.innerHeight * 0.75, startH - deltaY));
        if (this.curveEditor && this.curveEditor.isCollapsed && (startH - deltaY) > 60) {
          this.curveEditor.setCollapsed(false);
        }
        document.documentElement.style.setProperty("--timeline-height", `${newHeight}px`);
        timeline.style.flex = "";
        timeline.style.height = `${newHeight}px`;
        if (this.curveEditor) {
          this.curveEditor._savedDockHeight = `${newHeight}px`;
        }
        this.updateAspectFrame();
        this.sceneManager?.onWindowResize();
        this.curveEditor?.resize();
      };

      const onPointerUpH = (e) => {
        try { if (e && e.pointerId) splitterH.releasePointerCapture(e.pointerId); } catch(err) {}
        splitterH.classList.remove("dragging");
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("pointermove", onPointerMoveH);
        window.removeEventListener("pointerup", onPointerUpH);

        const refreshTimelineEditor = () => {
          this.updateAspectFrame();
          this.sceneManager?.onWindowResize();
          if (this.curveEditor) {
            this.curveEditor.resize();
            this.curveEditor.fitView();
            this.curveEditor.draw();
          }
        };

        refreshTimelineEditor();
        requestAnimationFrame(() => {
          refreshTimelineEditor();
          setTimeout(refreshTimelineEditor, 50);
        });
      };

      splitterH.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        try { splitterH.setPointerCapture(e.pointerId); } catch(err) {}
        startY = e.clientY;
        startH = timeline.offsetHeight;
        splitterH.classList.add("dragging");
        document.body.style.cursor = "row-resize";
        document.body.style.userSelect = "none";
        window.addEventListener("pointermove", onPointerMoveH);
        window.addEventListener("pointerup", onPointerUpH);
      });
    }
  }

  /** 0.8.2: scene environment (web/js/environment.js): background / sky / environment light / fog. null = studio. */
  /** 0.8.3: the project's render profile — {lighting: legacy|physical, three: r186|r187|r188dev, quality: {...}}.
   *  lighting / three are page-level (three_compat profile, three.js build): when they differ from this page the host
   *  reloads the editor with the right parameters after the current command (studio) and headless renders start their
   *  page with them; quality is the default final quality of every render of this project (an explicit request
   *  quality overrides it key by key). Returns {profile, reload_required}. */
  setRenderProfile(profile, { silent = false } = {}) {
    let n = null;
    if (profile && typeof profile === 'object') {
      n = {};
      const l = String(profile.lighting || '').toLowerCase();
      if (l === 'physical' || l === 'legacy' || l === 'standard') n.lighting = l;
      const rr = String(profile.renderer || '').toLowerCase();
      if (rr === 'webgpu' || rr === 'webgl') n.renderer = rr;  // 0.8.7
      const t = String(profile.three || '').toLowerCase().replace(/^three-?/, '');
      if (/^r?18[67]/.test(t)) n.three = 'r' + t.replace(/^r/, '').slice(0, 3);
      else if (/^r?188dev$/.test(t)) n.three = 'r188dev';  // 0.8.7: the dev build (vendor_loader.js)
      if (profile.quality && typeof profile.quality === 'object') n.quality = JSON.parse(JSON.stringify(profile.quality));
      if (profile.source && typeof profile.source === 'object') n.source = JSON.parse(JSON.stringify(profile.source));
      if (!Object.keys(n).length) n = null;
    }
    this._renderProfile = n;
    const reload = !!this.renderProfilePageWant(n);
    this._renderProfileReloadPending = reload && !silent;
    if (!silent) this.notifyChange?.({ immediateUndo: true });
    return { profile: n, reload_required: reload, page: this.renderProfilePage() };
  }

  /** 0.8.7: the page-level settings this page was started with (vendor_loader.js / three_compat). */
  renderProfilePage() {
    return {
      lighting: ['physical', 'standard'].includes(window.RT_VP_LIGHTING_PROFILE) ? window.RT_VP_LIGHTING_PROFILE : 'legacy',
      renderer: window.RT_VP_RENDERER === 'webgpu' ? 'webgpu' : 'webgl',
      three: String(window.RT_VP_THREE_BUILD || '').toLowerCase(),   // "r187.0"
    };
  }

  /** 0.8.7: what a render profile needs of the page ({lighting, renderer, three}), or null when this page has it.
   *  These are fixed when the page starts: the editor restarts itself for them (reloadPageForRenderProfile), in
   *  every host (standalone studio, ComfyUI node), which then hands it the scene again on STUDIO_READY. */
  renderProfilePageWant(p) {
    p = p || {};
    const have = this.renderProfilePage();
    const renderer = p.renderer === 'webgpu' ? 'webgpu' : 'webgl';
    const lighting = renderer === 'webgpu' ? 'standard' : (['physical', 'standard'].includes(p.lighting) ? p.lighting : 'legacy');
    const three = p.three ? String(p.three).toLowerCase() : null;
    if (lighting === have.lighting && renderer === have.renderer && !(three && !have.three.startsWith(three))) return null;
    return { lighting, renderer, three };
  }

  /** Restart this page with the settings `want` needs. A setting the page cannot take (no WebGPU, a missing build)
   *  would restart it forever: after two tries for the same settings it stays as it is and says so. */
  reloadPageForRenderProfile(want) {
    const key = 'rtvp_profile_reload:' + JSON.stringify(want);
    let tries = 0;
    try { tries = parseInt(sessionStorage.getItem(key), 10) || 0; sessionStorage.setItem(key, String(tries + 1)); } catch (e) { tries = 2; }  // no storage: no try count, so no restart (it could loop)
    if (tries >= 2) {
      console.warn('[RT 3D VP] the editor could not switch to the project\'s render profile; showing it as this page is:', want);
      this._renderProfilePageError = `编辑器无法切换到项目要求的渲染配置（${want.renderer} / ${want.three || '默认 three'} / ${want.lighting}），按当前页面配置显示`;
      return false;
    }
    const u = new URL(window.location.href);
    if (want.lighting === 'legacy') u.searchParams.delete('lighting'); else u.searchParams.set('lighting', want.lighting);
    if (want.renderer === 'webgpu') u.searchParams.set('renderer', 'webgpu'); else u.searchParams.delete('renderer');
    if (want.three) u.searchParams.set('three', want.three); else u.searchParams.delete('three');
    window.location.replace(u.href);
    return true;
  }

  /** 0.8.7: is this page's code still the server's? A ComfyUI tab survives plugin edits and server restarts (the
   *  frontend only reconnects), so its stage keeps editing and rendering with the old core while headless renders
   *  use the new one. Compares the server's web/ fingerprint (GET /rt_3d_vp/doctor?brief=1 web_build, both hosts)
   *  with the one at load; on a change shows a banner with a reload of this editor. Throttled to one request / 10 s. */
  async checkCoreFresh() {
    if (this._coreStale) return false;
    const now = Date.now();
    if (now - (this._coreBuildAt || 0) < 10000) return true;
    this._coreBuildAt = now;
    let build = null;
    try { build = (await (await fetch('/rt_3d_vp/doctor?brief=1', { cache: 'no-store' })).json()).web_build || null; } catch (e) {}
    if (!build) return true;  // a server without the fingerprint (older plugin) or offline: nothing to compare
    if (!this._coreBuild) { this._coreBuild = build; return true; }
    if (build === this._coreBuild) return true;
    this._coreStale = true;
    console.warn('[RT 3D VP Studio] the editor files changed on the server; this page still runs the old code');
    const bar = document.createElement('div');
    bar.id = 'rtvp-core-stale';
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:100000;display:flex;gap:10px;align-items:center;justify-content:center;'
      + 'padding:6px 10px;background:#7a4b00;color:#fff;font:13px/1.4 sans-serif;box-shadow:0 2px 6px rgba(0,0,0,.4)';
    bar.textContent = 'RTVP 核心代码已更新，这个编辑器还在用旧版本（预览和出片可能不对）。';
    const btn = document.createElement('button');
    btn.textContent = '刷新编辑器';
    btn.style.cssText = 'padding:2px 10px;cursor:pointer';
    btn.onclick = () => { this.flushSceneToHost(); setTimeout(() => location.reload(), 100); };
    bar.appendChild(btn);
    document.body.appendChild(bar);
    return false;
  }

  /** Hand the host the scene as it is now (notifyChange's message without its 200 ms wait). */
  flushSceneToHost() {
    if (!this.isReadyForSync) return;
    clearTimeout(this._notifyTimeout);
    this._notifyTimeout = null;
    try {
      window.parent?.postMessage({ type: 'SCENE_KEYFRAME_UPDATE', json: this.exportSceneJSON(), suppress_downstream_sync: false,
        is_user_edit: true, is_cascade_sync: false }, '*');
    } catch (e) {}
  }

  async setEnvironment(env, { silent = false } = {}) {
    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const n = normalizeEnvironment(env);
    const key = JSON.stringify(n);
    this._environment = n;
    // 0.8.8: the last non-preset environment (an import, an HDRI, hand-tuned) stays as "custom" while presets are tried
    if (n && matchEnvPreset(n) === 'custom') this._envCustom = n;
    if (key !== this._environmentKey || n?.sky?.sun_from_light) {
      this._environmentKey = key;
      const loadImage = (name) => new Promise((resolve, reject) => {
        const url = /^(https?:|blob:|data:|\/)/.test(name) ? name : `/rt_3d_vp/serve_3d?file=${encodeURIComponent(name)}`;
        if (/\.hdr(\?|$)/i.test(name)) {
          // 0.8.3: Radiance HDR (linear float; skies / environment light with their real range, e.g. a baked HDR sky)
          import('three/addons/loaders/HDRLoader.js').then(({ HDRLoader }) => new HDRLoader().load(url, resolve, undefined, reject)).catch(reject);
          return;
        }
        new THREE.TextureLoader().load(url, resolve, undefined, reject);
      });
      // 0.8.3: remembered while loading, so headless renders wait for it (headless_runner.waitForSceneAssets)
      const pending = applyEnvironment(THREE, this.sceneManager, n, loadImage);
      this._environmentPending = pending;
      try { await pending; } finally { if (this._environmentPending === pending) this._environmentPending = null; }
    }
    const sel = document.getElementById('env-preset');
    if (sel) {
      const co = sel.querySelector('option[value="custom"]');
      if (co) co.disabled = !this._envCustom;
      sel.value = matchEnvPreset(n);
    }
    if (!silent) this.notifyChange();
    return n;
  }

  /** S4 (0.8.2): camera motion of a shot without a ComfyUI Camera Control node (web/js/motion_panel.js).
   *  shotRef: shot id / name, or a camera id / name (its selected or first shot). spec null = remove. -> {shot, packet} */
  setShotMotion(shotRef, spec, { silent = false } = {}) {
    const shots = this.cameraShots || [];
    let shot = shots.find(s => s && (s.id === shotRef || s.name === shotRef));
    if (!shot) {
      const cam = this.sceneManager.sceneObjects.get(shotRef) || this.resolveEntityByIdOrName?.(shotRef);
      const camId = cam?.data?.id;
      const own = shots.filter(s => s && s.cameraId === camId);
      shot = own.find(s => s.id === this.selectedCameraShotId) || own[0] || null;
    }
    if (!shot) throw new Error(`no shot for "${shotRef}" (add one in Shot Edit first)`);
    const pkt = applyShotMotion(this, shot, spec);
    if (!silent) this.notifyChange();
    return { shot, packet: pkt };
  }

  /** 0.8.2: object material preset / values (web/js/materials.js). m = null removes it (original material). */
  setObjectMaterial(id, m, { silent = false } = {}) {
    const rec = this.sceneManager.sceneObjects.get(id) || this.resolveEntityByIdOrName?.(id);
    if (!rec || !rec.data) return null;
    const n = normalizeMaterial(m);
    if (n) rec.data.material = n; else delete rec.data.material;
    applyMaterial(this.THREE || window.THREE, rec, n);
    this.recordLocalOverride?.(rec.data.id, { material: n });
    if (!silent) { this.sceneManager.render?.(); this.notifyChange(); }
    const sel = document.getElementById('prop-material');
    if (sel && this.sceneManager.selectedObjectId === rec.data.id) sel.value = n ? n.preset : '';
    return n;
  }

  libraryTexturesReady() {
    return Promise.race([texturesReady(), new Promise(r => setTimeout(r, 30000))]);
  }

  particleManager() {
    // one manager per stage, also when several particle objects are created at the same time
    if (!this._particleManagerPromise) {
      // 0.8.7: three.quarks renders with WebGL shader materials
      if (this.sceneManager?.renderer?.isWebGPURenderer) return Promise.reject(new Error('粒子（three.quarks）在 WebGPU 渲染器下尚不可用'));
      this._particleManagerPromise = import('./particles.js?v=0.8.6&r=1').then(({ ParticleManager }) => {
        this.particles = new ParticleManager(this);
        this.particles.applyPassMode(this.sceneManager.viewportDisplayMode || 'shaded');
        return this.particles;
      });
      this._particleManagerPromise.catch(() => { this._particleManagerPromise = null; });
    }
    return this._particleManagerPromise;
  }

  /** Create (or with an existing id update) a particles object from scene data; builds its system asynchronously. */
  createParticlesObject(data) {
    const sm = this.sceneManager;
    const exists = data.id && sm.sceneObjects.get(data.id);
    const rec = exists || sm.createNullObject({ ...data, name: data.name || sm.getUniqueName(`粒子 ${data.preset || ''}`.trim()) });
    if (!rec) return null;
    const keep = ['id', 'name', 'pos', 'rot', 'scale', 'rotationOrder', 'parentId', 'keyframes', 'color', 'hasCustomColor'];
    for (const [k, v] of Object.entries(data)) if (!keep.includes(k) && v !== undefined) rec.data[k] = JSON.parse(JSON.stringify(v));
    rec.data.type = 'particles';
    if (rec.mesh) {
      rec.mesh.userData.type = 'particles';
      rec.mesh.traverse((o) => { if (o.isLineSegments && o.material?.color) o.material.color.set(0xf59e0b); });
    }
    this.particleManager().then(pm => pm.ensure(rec)).catch(e => console.warn("[RT 3D VP] particles:", e.message));
    return rec;
  }

  async upsertParticles(op, mustExist = false) {
    const ref = op.id || op.name;
    let rec = ref ? this.resolveEntityByIdOrName(ref) : null;
    if (rec && rec.data?.type !== 'particles') rec = null;
    if (!rec && mustExist) return null;
    const fields = {};
    for (const k of ['preset', 'rate', 'size', 'speed', 'wind', 'seed', 'prewarm', 'area', 'light', 'passes']) if (op[k] !== undefined) fields[k] = op[k];
    if (op.particle_color !== undefined || op.particleColor !== undefined) fields.particleColor = op.particle_color ?? op.particleColor;
    if (op.mask !== undefined) fields.passes = { ...(fields.passes || rec?.data?.passes || {}), mask: !!op.mask };
    if (!rec) {
      rec = this.createParticlesObject({ id: op.id || `particles_${Date.now()}_${Math.floor(Math.random() * 1000)}`, name: op.name,
                                         pos: Array.isArray(op.pos) ? op.pos : [0, 0, 0], rot: op.rot, scale: op.scale, ...fields });
    } else {
      if (Array.isArray(op.pos)) { rec.data.pos = [...op.pos]; rec.mesh?.position.set(op.pos[0], op.pos[1], op.pos[2]); }
      Object.assign(rec.data, JSON.parse(JSON.stringify(fields)));
      (await this.particleManager()).ensure(rec);
    }
    await (await this.particleManager()).ready();
    this.updateOutliner?.();
    this.sceneManager.render?.();
    return rec;
  }

  sceneModuleManager() {
    if (!this._sceneModulePromise) {
      this._sceneModulePromise = import('./scene_modules.js?v=0.8.7&r=11').then(({ SceneModuleManager }) => {
        this.sceneModules = new SceneModuleManager(this);
        return this.sceneModules;
      });
      this._sceneModulePromise.catch(() => { this._sceneModulePromise = null; });
    }
    return this._sceneModulePromise;
  }

  /** 0.8.7 scene module (web/js/scene_modules.js): a null record whose child is the module's own three.js tree. */
  createSceneModuleObject(data) {
    const sm = this.sceneManager;
    const exists = data.id && sm.sceneObjects.get(data.id);
    const rec = exists || sm.createNullObject({ ...data, name: data.name || sm.getUniqueName(`场景模块 ${String(data.src || '').split('/')[0]}`.trim()) });
    if (!rec) return null;
    for (const k of ['src', 'params', 'seed', 'overrides']) if (data[k] !== undefined) rec.data[k] = JSON.parse(JSON.stringify(data[k]));
    rec.data.type = 'scene_module';
    if (rec.mesh) rec.mesh.userData.type = 'scene_module';
    this.sceneModuleManager().then(m => m.ensure(rec));
    return rec;
  }

  async upsertSceneModule(op, mustExist = false) {
    const ref = op.id || op.name;
    let rec = ref ? this.resolveEntityByIdOrName(ref) : null;
    if (rec && rec.data?.type !== 'scene_module') rec = null;
    if (!rec && mustExist) return null;
    if (!rec) {
      rec = this.createSceneModuleObject({ id: op.id || `scene_module_${Date.now()}_${Math.floor(Math.random() * 1000)}`, name: op.name,
                                           pos: Array.isArray(op.pos) ? op.pos : [0, 0, 0], rot: op.rot, scale: op.scale,
                                           src: op.src, params: op.params, seed: op.seed, overrides: op.overrides });
    } else {
      const reload = (op.src !== undefined && op.src !== rec.data.src) || op.params !== undefined || op.seed !== undefined || op.reload;
      if (op.src !== undefined) rec.data.src = op.src;
      if (op.params !== undefined) rec.data.params = { ...(rec.data.params || {}), ...JSON.parse(JSON.stringify(op.params)) };
      if (op.seed !== undefined) rec.data.seed = op.seed;
      if (op.overrides !== undefined) {  // merged per path; a path set to null is removed
        const ov = { ...(rec.data.overrides || {}) };
        for (const [k, v] of Object.entries(op.overrides || {})) { if (v === null) delete ov[k]; else ov[k] = { ...(ov[k] || {}), ...v }; }
        rec.data.overrides = ov;
      }
      if (Array.isArray(op.pos)) { rec.data.pos = [...op.pos]; rec.mesh?.position.set(op.pos[0], op.pos[1], op.pos[2]); }
      const mgr = await this.sceneModuleManager();
      if (reload) mgr.ensure(rec); else mgr.setFrame(this.engine?.currentFrame || 0);
    }
    await (await this.sceneModuleManager()).ready();
    this.updateOutliner?.();
    this.sceneManager.render?.();
    return rec;
  }

  /**
   * 0.8.5 crowd motion: steering behaviours simulated with a fixed step and seed, baked into position / rotation
   * keyframes of each object (web/js/steering.js). Re-running replaces only the keys an earlier run baked
   * (rec.data.steering.frames); clear:true removes them. Characters get their walk clip speed matched to the motion.
   */
  /** 0.8.7 bake_module_camera {module, part?, camera, start?, end?}: steps the module through the frames and keys the
   *  stage camera (upsert_camera it first) on the pose and fov of the module's camera (part path, default its first one). */
  async bakeModuleCamera(op) {
    const mgr = this.sceneModules;
    const modRec = this.resolveEntityByIdOrName(op.module || op.id);
    const ent = modRec?.data?.type === 'scene_module' ? mgr?.entries.get(modRec.data.id) : null;
    if (!ent) throw new Error(`scene module not found: ${op.module || op.id}`);
    await mgr.ready();
    if (!ent.ready || !ent.root) throw new Error(`scene module ${ent.id} is not loaded: ${ent.error || 'not ready'}`);
    const camRec = this.resolveEntityByIdOrName(op.camera);
    if (!camRec || camRec.data?.type !== 'camera') throw new Error(`stage camera not found: ${op.camera} (upsert_camera first)`);
    const { objectByPath } = await import('./scene_modules.js?v=0.8.7&r=11');
    let cam = op.part ? objectByPath(ent.root, String(op.part).replace(new RegExp(`^${ent.id}/`), '')) : null;
    if (!cam && !op.part) ent.root.traverse(o => { if (!cam && o.isCamera) cam = o; });
    if (!cam?.isCamera) throw new Error(`no camera below ${ent.id}${op.part ? ' at ' + op.part : ''}`);
    const total = this.engine?.totalFrames || this.engine?.endFrame || 240;
    const start = Math.max(0, parseInt(op.start ?? 0, 10) || 0);
    const end = Math.max(start, parseInt(op.end ?? (total - 1), 10) || 0);
    const T = this.THREE || window.THREE, DEG = 180 / Math.PI;
    const p = new T.Vector3(), q = new T.Quaternion(), sc = new T.Vector3(), e = new T.Euler(0, 0, 0, 'YXZ');
    const keys = { position: [], rotation: [], fov: [] };
    let prev = null;
    const saved = this.engine?.currentFrame || 0;
    try {
      for (let f = start; f <= end; f++) {
        mgr.setFrame(f, [ent]);
        cam.updateMatrixWorld(true);
        cam.matrixWorld.decompose(p, q, sc);
        e.setFromQuaternion(q, 'YXZ');
        let r = [e.x * DEG, e.y * DEG, e.z * DEG];
        if (prev) r = r.map((v, i) => v + 360 * Math.round((prev[i] - v) / 360));  // no 359 -> 0 swing between keys
        prev = r;
        const rnd = (v, k) => Math.round(v * k) / k;
        keys.position.push({ frame: f, value: [...p.toArray()].map(v => rnd(v, 1e4)), interpolation: 'linear' });
        keys.rotation.push({ frame: f, value: r.map(v => rnd(v, 1e3)), interpolation: 'linear' });
        keys.fov.push({ frame: f, value: rnd(cam.fov || 50, 1e3), interpolation: 'linear' });
      }
    } finally {
      mgr.setFrame(saved, [ent]);
    }
    const d = camRec.data;
    d.rotationOrder = 'YXZ';
    d.keyframes = { ...(d.keyframes || {}), ...keys };
    d.originalKeyframes = JSON.parse(JSON.stringify(d.keyframes));
    if (camRec.defaultCameraState) camRec.defaultCameraState.originalKeyframes = JSON.parse(JSON.stringify(d.originalKeyframes));
    this.recomputeCameraComposite?.(d.id);
    this.notifyChange?.({ immediateUndo: true });
    return { module: ent.id, part: op.part || cam.name, camera: d.id, frames: [start, end], keys: keys.position.length };
  }

  /** 0.8.7 bake_module_audio {module, start?, end?, name?}: steps the module through the frames calling its
   *  audio.record(ctx) after each, renders the records with audio.render(ctx, records, {fps, sampleRate}) (an AudioBuffer),
   *  writes it to input/3d_assets/<module id>_audio.wav and puts it on the stage's audio tracks at `start` (same name =
   *  replaced, so re-running updates it). */
  async bakeModuleAudio(op) {
    const mgr = this.sceneModules;
    const modRec = this.resolveEntityByIdOrName(op.module || op.id);
    const ent = modRec?.data?.type === 'scene_module' ? mgr?.entries.get(modRec.data.id) : null;
    if (!ent) throw new Error(`scene module not found: ${op.module || op.id}`);
    await mgr.ready();
    if (!ent.ready || !ent.root) throw new Error(`scene module ${ent.id} is not loaded: ${ent.error || 'not ready'}`);
    const au = ent.mod?.audio;
    if (typeof au?.record !== 'function' || typeof au?.render !== 'function') {
      throw new Error(`scene module ${ent.id} has no sound (it exports no audio: {record, render})`);
    }
    const total = this.engine?.totalFrames || this.engine?.endFrame || 240;
    const start = Math.max(0, parseInt(op.start ?? 0, 10) || 0);
    const end = Math.max(start, parseInt(op.end ?? (total - 1), 10) || 0);
    const fps = this.engine?.fps || 24, rate = 48000;
    const records = [];
    const saved = this.engine?.currentFrame || 0;
    try {
      for (let f = start; f <= end; f++) {
        mgr.setFrame(f, [ent]);
        records.push(au.record(ent.ctx));
      }
    } finally {
      mgr.setFrame(saved, [ent]);
    }
    const buf = await au.render(ent.ctx, records, { fps, sampleRate: rate });
    // 16-bit PCM WAV, stereo (a mono buffer goes to both channels)
    const ch = [buf.getChannelData(0), buf.getChannelData(Math.min(1, buf.numberOfChannels - 1))];
    const n = buf.length, out = new DataView(new ArrayBuffer(44 + n * 4));
    const str = (o, t) => { for (let i = 0; i < t.length; i++) out.setUint8(o + i, t.charCodeAt(i)); };
    str(0, 'RIFF'); out.setUint32(4, 36 + n * 4, true); str(8, 'WAVEfmt '); out.setUint32(16, 16, true);
    out.setUint16(20, 1, true); out.setUint16(22, 2, true); out.setUint32(24, buf.sampleRate, true);
    out.setUint32(28, buf.sampleRate * 4, true); out.setUint16(32, 4, true); out.setUint16(34, 16, true);
    str(36, 'data'); out.setUint32(40, n * 4, true);
    let peak = 0;
    for (let i = 0, o = 44; i < n; i++) {
      for (const d of ch) {
        const v = Math.max(-1, Math.min(1, d[i]));
        peak = Math.max(peak, Math.abs(v));
        out.setInt16(o, v < 0 ? v * 32768 : v * 32767, true);
        o += 2;
      }
    }
    if (peak < 1e-5) throw new Error(`scene module ${ent.id}: the baked sound is silent`);
    const fd = new FormData();
    fd.append('file', new Blob([out.buffer], { type: 'audio/wav' }), `${ent.id}_audio.wav`);
    const up = await (await fetch('/rt_3d_vp/upload_3d', { method: 'POST', body: fd })).json();
    if (up?.status !== 'ok') throw new Error(`could not save the sound: ${up?.message || 'upload failed'}`);
    const track = { name: String(op.name || modRec.data.name || ent.id), file: String(up.rel_path).replace(/\\/g, '/'), start };
    this._audioTracks = [...(this._audioTracks || []).filter(t => t.name !== track.name), track];
    this.notifyChange?.({ immediateUndo: true });
    return { module: ent.id, track, frames: [start, end], seconds: +(n / buf.sampleRate).toFixed(3), peak: +peak.toFixed(4) };
  }

  async simulateCrowd(op) {
    const sm = this.sceneManager;
    const THREE = this.THREE || window.THREE;
    const { simulateCrowd, reduceKeys, CROWD_MODES } = await import('./steering.js?v=0.8.6&r=1');
    const SKIP = ['camera', 'camera_ref', 'grid', 'null', 'particles', 'camera_trajectory_curve', 'trajectory_control_point',
                  'trajectory_tangent_handle', 'camera_bg'];
    const isLight = (t) => String(t || '').startsWith('light');
    const recs = [];
    const refs = Array.isArray(op.objects) ? op.objects : (op.objects ? [op.objects] : []);
    for (const r of refs) {
      const rec = this.resolveEntityByIdOrName(r);
      if (rec && rec.data && !recs.includes(rec)) recs.push(rec);
    }
    if (op.match) {
      const m = String(op.match).toLowerCase();
      for (const [, rec] of sm.sceneObjects) {
        if (!rec?.data || rec.parentId || SKIP.includes(rec.data.type) || isLight(rec.data.type)) continue;
        if (String(rec.data.name || '').toLowerCase().includes(m) && !recs.includes(rec)) recs.push(rec);
      }
    }
    if (!recs.length) throw new Error('no objects (give objects:[ids or names] or match:"name part")');
    // the object's own pose before any crowd bake (restored by a re-run or clear, so every run starts from the same place)
    const clearBaked = (rec) => {
      const b = rec.data.steering;
      if (!b || !Array.isArray(b.frames)) return;
      for (const f of b.frames) { this.engine.deleteKeyframe(rec.data, 'position', f); this.engine.deleteKeyframe(rec.data, 'rotation', f); }
      for (const p of ['position', 'rotation']) if (Array.isArray(rec.data.keyframes?.[p]) && !rec.data.keyframes[p].length) delete rec.data.keyframes[p];
      if (b.origin) {
        rec.data.pos = [...b.origin.pos];
        rec.data.rot = [...b.origin.rot];
        const m = rec.rig || rec.mesh;
        if (m) {
          m.position.set(b.origin.pos[0], b.origin.pos[1], b.origin.pos[2]);
          m.rotation.set(b.origin.rot[0] * Math.PI / 180, b.origin.rot[1] * Math.PI / 180, b.origin.rot[2] * Math.PI / 180);
          m.updateMatrixWorld(true);
        }
      }
      delete rec.data.steering;
    };
    const refresh = (rec) => {
      const f = this.engine.currentFrame || 0;
      if (rec.data.keyframes && Object.keys(rec.data.keyframes).length) sm.updateObjectTransform(rec.data.id, this.engine.evaluateObject(rec.data, f));
    };
    if (op.clear) {
      for (const rec of recs) { clearBaked(rec); refresh(rec); }
      sm.render?.();
      return { cleared: recs.map(r => r.data.id) };
    }
    const mode = CROWD_MODES.includes(op.mode) ? op.mode : (op.target ? 'goto' : (op.curve || op.path ? 'follow_path' : 'wander'));
    const fps = this.engine.fps || 24;
    const start = op.start !== undefined ? parseInt(op.start, 10) : (this.engine.startFrame || 0);
    const end = op.end !== undefined ? parseInt(op.end, 10) : (this.engine.totalFrames || 120);
    // path: a path curve (id / name) or points
    let path = Array.isArray(op.path) ? op.path : null;
    if (!path && op.curve) {
      const cRec = this.resolveEntityByIdOrName(op.curve, 'camera_trajectory_curve');
      const curve = cRec ? sm.rebuildTrajectoryCurveGeometry(cRec.data.id) : null;
      if (!curve) throw new Error(`path curve not found: ${op.curve}`);
      cRec.mesh?.updateMatrixWorld(true);
      path = [];
      for (let i = 0; i <= 96; i++) {
        const p = (curve.getPointAt ? curve.getPointAt(i / 96) : curve.getPoint(i / 96)).clone();
        if (cRec.mesh) p.applyMatrix4(cRec.mesh.matrixWorld);
        path.push([p.x, p.y, p.z]);
      }
    }
    const box = new THREE.Box3(), sz = new THREE.Vector3(), ctr = new THREE.Vector3();
    const footprint = (rec) => {
      const m = rec.rig || rec.mesh;
      if (!m) return null;
      m.updateMatrixWorld(true);
      box.setFromObject(m);
      if (box.isEmpty()) return null;
      box.getSize(sz); box.getCenter(ctr);
      return { x: ctr.x, z: ctr.z, r: Math.max(sz.x, sz.z) / 2, h: sz.y };
    };
    const agents = [];
    for (const rec of recs) {
      clearBaked(rec);
      const st = (rec.data.keyframes && Object.keys(rec.data.keyframes).length) ? this.engine.evaluateObject(rec.data, start) : null;
      const m = rec.rig || rec.mesh;
      const pos = st?.position || (m ? [m.position.x, m.position.y, m.position.z] : (rec.data.pos || [0, 0, 0]));
      const fp = footprint(rec);
      const rot0 = rec.data.rot || (m ? [m.rotation.x * 180 / Math.PI, m.rotation.y * 180 / Math.PI, m.rotation.z * 180 / Math.PI] : [0, 0, 0]);
      agents.push({ id: rec.data.id, pos: [...pos], radius: Math.max(0.15, Math.min(2, fp ? fp.r * 0.8 : 0.3)), rec,
                    origin: { pos: m ? [m.position.x, m.position.y, m.position.z] : [...pos], rot: [...rot0] } });
    }
    const obstacles = [];
    if (op.obstacles !== false) {
      for (const [, rec] of sm.sceneObjects) {
        if (!rec?.data || rec.parentId || recs.includes(rec) || SKIP.includes(rec.data.type) || rec.data.type === 'plane'
            || isLight(rec.data.type) || rec.data.hiddenBySceneLayer || (rec.mesh && rec.mesh.visible === false)) continue;
        const fp = footprint(rec);
        if (fp && fp.h > 0.15 && fp.r > 0.05 && fp.r < 8) obstacles.push({ x: fp.x, z: fp.z, r: fp.r, id: rec.data.id });
      }
    }
    if (Array.isArray(op.obstacles)) {
      for (const o of op.obstacles) if (o && Array.isArray(o.pos)) obstacles.push({ x: +o.pos[0] || 0, z: +o.pos[2] || 0, r: Math.max(0.05, +o.radius || 0.5) });
    }
    const target = Array.isArray(op.target) ? op.target
      : (op.target ? (() => { const t = this.resolveEntityByIdOrName(op.target); const fp = t ? footprint(t) : null; return fp ? [fp.x, 0, fp.z] : null; })() : null);
    const res = simulateCrowd(agents.map(a => ({ id: a.id, pos: a.pos, radius: a.radius })), {
      mode, path, target, start, end, fps, seed: op.seed ?? 1,
      speed: op.speed, speed_jitter: op.speed_jitter, separation: op.separation, spread: op.spread, stagger: op.stagger,
      keep_y: op.keep_y, obstacles: obstacles.filter(o => !target || Math.hypot(o.x - target[0], o.z - target[2]) > o.r + 0.5)
    });
    const yawOffset = parseFloat(op.yaw_offset) || 0;
    let keys = 0;
    const warnings = [];
    for (const a of agents) {
      const rec = a.rec;
      const track = reduceKeys(res.tracks[a.id], op.tolerance ?? 0.02, 1.5);
      const m = rec.rig || rec.mesh;
      const baseRot = rec.data.rot || (m ? [m.rotation.x * 180 / Math.PI, m.rotation.y * 180 / Math.PI, m.rotation.z * 180 / Math.PI] : [0, 0, 0]);
      const userKeysInRange = ['position', 'rotation'].some(p => (rec.data.keyframes?.[p] || []).some(k => k.frame >= start && k.frame <= end));
      if (userKeysInRange) warnings.push(`${rec.data.name || rec.data.id}: has its own keyframes between ${start} and ${end}; they stay and mix with the crowd keys`);
      const frames = [];
      let lastYaw = null;
      for (const k of track) {
        this.engine.setKeyframe(rec.data, 'position', k.pos.map(v => Math.round(v * 10000) / 10000), k.frame, 'linear');
        const yaw = k.yaw === null ? lastYaw : k.yaw;
        if (op.face !== false && yaw !== null) {
          this.engine.setKeyframe(rec.data, 'rotation', [baseRot[0], Math.round((yaw + yawOffset) * 100) / 100, baseRot[2]], k.frame, 'linear');
          lastYaw = yaw;
        }
        frames.push(k.frame);
      }
      keys += frames.length;
      rec.data.steering = { mode, start, end, seed: op.seed ?? 1, frames, origin: a.origin };
      if ((rec.isCharacter || rec.data.isCharacter) && op.match_anim !== false) {
        const moving = res.tracks[a.id].filter(k => k.speed > 0.1);
        if (moving.length) {
          const avg = moving.reduce((t, k) => t + k.speed, 0) / moving.length;
          const ts = Math.max(0.3, Math.min(3, avg / (parseFloat(op.walk_speed) || 1.4)));
          rec.animSpeed = Math.round(ts * 100) / 100;
          rec.data.animSpeed = rec.animSpeed;
          for (const act of (rec.actions || [])) if (act) act.timeScale = rec.animSpeed;
        }
      }
      refresh(rec);
    }
    sm.render?.();
    if (res.stats.overlaps > 0) warnings.push(`${res.stats.overlaps} frame pairs where two agents overlap (raise separation or spread)`);
    return { mode, objects: agents.map(a => a.id), frames: [start, end], keys, obstacles: obstacles.length,
             min_separation: res.stats.min_separation, overlaps: res.stats.overlaps, arrived: res.stats.arrived,
             ...(warnings.length ? { warnings } : {}) };
  }

  /** 0.8.7: the beauty quality the next render from this page gets — the project's render_profile quality under the
   *  host page's render settings (the standalone 渲染设置: window.parent.rtvpHostQuality), key by key
   *  (render_quality.mergeQuality, the same merge every render uses). null = the plain Shots out look. */
  finalQuality() {
    const base = this._renderProfile?.quality || null;
    let over = null;
    try { over = window.parent !== window && typeof window.parent.rtvpHostQuality === 'function' ? window.parent.rtvpHostQuality() : null; } catch (e) {}
    return mergeQuality(base, over && typeof over === 'object' ? over : null) || null;
  }

  /** 0.8.5 "成片预览" in the camera panes: {enabled, follow, ao, lut}. Saved with the scene (viewport_fx).
   *  0.8.7 follow (default on): the panes show the final render quality (finalQuality(): colour, exposure, post chain,
   *  LUT, AO); follow off: the editor's colours plus the manual ao. 0.9.2: `lut` (the toolbar's LUT) is a layer of its
   *  own on the camera panes: it shows with the preview off, on, and over the render's LUT with follow; it never reaches
   *  a render. A LUT file that cannot be loaded is dropped and reported in `error`. */
  async setViewportFx(cfg = {}, { silent = false } = {}) {
    const sm = this.sceneManager;
    const prev = sm.viewportFx || { enabled: false, follow: true, ao: true, lut: 'none' };
    const { normalizeLutKey, ensureLut } = await import('./film_luts.js?v=0.8.7&r=1');
    const next = {
      enabled: cfg.enabled !== undefined ? !!cfg.enabled : !!prev.enabled,
      follow: cfg.follow !== undefined ? !!cfg.follow : prev.follow !== false,
      ao: cfg.ao !== undefined ? !!cfg.ao : prev.ao !== false,
      lut: cfg.lut !== undefined ? normalizeLutKey(cfg.lut) : (prev.lut || 'none')
    };
    sm.viewportFx = next;
    let error = null;
    // a LUT file that cannot be read is dropped here, whichever mode would show it
    if (next.lut !== 'none') try { await ensureLut(next.lut); } catch (e) { error = e.message || String(e); next.lut = 'none'; }
    if (next.enabled || next.lut !== 'none') {  // the LUT alone also draws the panes through the look renderer
      await this.ensureViewportFxRenderer();
      const cfg = next.enabled ? next : { enabled: true, follow: false, ao: false, lut: next.lut };  // as scene_manager draws it
      try { await sm.viewportFxRenderer.prepare(cfg); } catch (e) { error = error || e.message || String(e); }
    }
    this._viewportFxError = error;  // shown by syncViewportFxNote (e.g. the AO addon or a LUT file that cannot load)
    this.syncViewportFxUI();
    sm.render?.();
    if (!silent) this.notifyChange?.({ suppressUndo: true });
    return error ? { ...next, error } : next;
  }

  /** The camera panes' look renderer (sm.viewportFxRenderer), made once. 0.9.1: also without 成片预览 on WebGPU pages
   *  whose scene modules have a post(): scene_manager then draws the camera panes through it (0.9.2: without the modules' chain). */
  async ensureViewportFxRenderer() {
    const sm = this.sceneManager;
    if (!sm.viewportFxRenderer) {
      const THREE = this.THREE || window.THREE;
      let r;
      if (sm.renderer?.isWebGPURenderer) {
        // WebGPU: the render look itself (webgpu_look.js GpuLook) at the pane's size
        const { GpuViewportFx } = await import('./webgpu_look.js?v=0.9.1&r=5');
        r = new GpuViewportFx(THREE, sm.renderer);
        r.colorSource = () => this._renderProfile?.quality?.color || null;
        r.modulesSource = () => this.sceneModules?.posts || [];
      } else {
        const { ViewportFx } = await import('./render_fx.js?v=0.8.7&r=6');
        r = new ViewportFx(THREE);
        r.frameSource = () => [this.engine?.currentFrame || 0, this.engine?.fps || 24];
      }
      // the toolbar LUT over the render's (0.9.2): the panes only, the render keeps its own
      r.qualitySource = () => { const q = this.finalQuality(), lut = sm.viewportFx?.lut;
        return lut && lut !== 'none' ? { ...(q || {}), lut } : q; };
      r.onLoaded = () => sm.requestRender();  // 0.9: its lazy loads (AO addon, LUT file, WebGPU pipeline) landed
      sm.viewportFxRenderer = r;
    }
    return sm.viewportFxRenderer;
  }

  syncViewportFxUI() {
    const fx = this.sceneManager.viewportFx || { enabled: false, follow: true, ao: true, lut: 'none' };
    const btn = document.getElementById('btn-viewport-fx');
    if (btn) {
      btn.textContent = fx.enabled ? '成片预览: 开' : '成片预览: 关';
      btn.classList.toggle('active', !!fx.enabled);
    }
    const follow = document.getElementById('chk-viewport-fx-follow');
    if (follow) follow.checked = fx.follow !== false;
    const ao = document.getElementById('chk-viewport-fx-ao');
    if (ao) { ao.checked = fx.ao !== false; ao.disabled = fx.follow !== false; }
    const sel = document.getElementById('viewport-fx-lut');
    if (sel) {
      if (fx.lut && fx.lut !== 'none' && ![...sel.options].some(o => o.value === fx.lut)) this._addLutOption(sel, fx.lut);
      sel.value = fx.lut || 'none';
    }
  }

  /** 0.9.2: the ⓘ next to the 成片预览 controls says what the camera panes really show (the look renderer's status after a draw):
   *  a scene module that makes the picture itself, render settings the pane or WebGPU leaves out, a load error. */
  syncViewportFxNote() {
    const el = document.getElementById('viewport-fx-note');
    if (!el) return;
    const sm = this.sceneManager, fx = sm.viewportFx || {};
    const gpu = !!sm.renderer?.isWebGPURenderer;
    // WebGPU draws the camera panes through the look renderer whenever a scene module has a post(), also with fx off
    const st = (fx.enabled || (gpu && this.sceneModules?.posts?.length)) ? (sm.viewportFxRenderer?.status || {}) : {};
    const LABEL = { motion_blur: '运动模糊', dof: '景深', sky: '天空光', soft_shadows: '柔和阴影', pathtrace: '路径追踪' };
    // WebGPU: what its look leaves out (webgpu_look.js skipped); WebGL: what only the render adds to the pane's look
    const q = !gpu && fx.enabled && fx.follow ? (this.finalQuality() || {}) : {};
    const left = (gpu ? (st.skipped || []).filter(k => LABEL[k] || k.startsWith('post.')) : Object.keys(LABEL).filter(k => q[k])).map(k => LABEL[k] || k);
    const error = st.error || (fx.enabled && this._viewportFxError);
    let text = '', tip = '';
    const lutOver = fx.enabled && fx.follow !== false && fx.lut && fx.lut !== 'none';
    if (error) { text = '预览出错'; tip = error; }
    else if (st.own) { text = '模块自带成片'; tip = `场景模块 ${st.own} 自己输出成片画面：色彩、曝光、后期由它决定，这里最多只影响 AO 和 LUT。关掉成片预览看不带模块后期的画面`; }
    else if (!fx.enabled) { /* plain view */ }
    else if (left.length) {
      text = gpu ? `${left.length} 项不生效` : `${left.length} 项未预览`;
      tip = (gpu ? 'WebGPU 不渲染这些，出片也一样：' : '这些只在出片时有：') + left.join('、');
    } else if (st.follow && (!st.color || st.color === 'none') && !st.post && st.lut === 'none' && !st.ao) {
      text = '无可预览效果'; tip = '当前渲染设置里没有色彩、后期、LUT、AO：成片预览只隐藏辅助线';
    }
    if (lutOver && !error) {
      const name = document.getElementById('viewport-fx-lut')?.selectedOptions?.[0]?.textContent || fx.lut;
      const lutTip = `camera 视图套的是工具栏的 LUT（${name}）；出片用渲染设置里的 LUT，工具栏的不进出片。要和出片一致，把工具栏 LUT 选回“无”`;
      tip = tip ? tip + '\n' + lutTip : lutTip;
      text = text || '视图 LUT 不进出片';
    }
    // a mark with the text in its tooltip: the toolbar row is full, a label there wraps it and costs viewport height
    const title = text ? text + '\n' + tip : '';
    if (this._viewportFxNote === title) return;  // not el.title: the page translates it (i18n.js)
    this._viewportFxNote = el.title = title;
    el.style.display = text ? '' : 'none';
  }

  _addLutOption(sel, key) {
    const o = document.createElement('option');
    o.value = key;
    o.textContent = key.slice(5).split('/').pop() + '（文件）';
    o.title = 'input/3d_assets/' + key.slice(5);
    sel.insertBefore(o, sel.querySelector('option[value="__import__"]'));
  }

  /** 0.8.7: pick a .cube / .3dl file, upload it to input/3d_assets (the 3D upload route), return its LUT key. */
  async importLutFile() {
    const file = await new Promise((resolve) => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.cube,.3dl';
      inp.onchange = () => resolve(inp.files?.[0] || null);
      inp.click();
    });
    if (!file) return null;
    if (!/\.(cube|3dl)$/i.test(file.name)) throw new Error('只支持 .cube / .3dl 文件');
    const fd = new FormData();
    fd.append('file', file, file.name);
    const r = await (await fetch('/rt_3d_vp/upload_3d', { method: 'POST', body: fd })).json();
    if (r.status !== 'ok') throw new Error(r.message || '上传失败');
    const { ensureLut, normalizeLutKey } = await import('./film_luts.js?v=0.8.7&r=1');
    const key = normalizeLutKey('file:' + r.filename);
    await ensureLut(key);   // parse now: a bad file is reported here, not on the first render
    return key;
  }

  bindViewportFxUI() {
    const sel = document.getElementById('viewport-fx-lut');
    if (sel && !sel.options.length) {
      import('./film_luts.js?v=0.8.7&r=1').then(async ({ LUT_KEYS, LUT_LABELS, lutSpace, refreshUserLuts }) => {
        for (const k of LUT_KEYS) {
          const o = document.createElement('option');
          o.value = k;
          o.textContent = k === 'none' ? 'LUT：无' : `${LUT_LABELS[k]}${lutSpace(k) === 'log' ? ' (Log)' : ''}`;
          sel.appendChild(o);
        }
        const imp = document.createElement('option');
        imp.value = '__import__';
        imp.textContent = '导入 .cube / .3dl…';
        sel.appendChild(imp);
        for (const k of await refreshUserLuts()) this._addLutOption(sel, k);
        this.syncViewportFxUI();
      }).catch(() => {});
    }
    const btn = document.getElementById('btn-viewport-fx');
    if (btn) btn.onclick = () => this.setViewportFx({ enabled: !(this.sceneManager.viewportFx?.enabled) });
    const follow = document.getElementById('chk-viewport-fx-follow');
    if (follow) follow.onchange = () => this.setViewportFx({ follow: follow.checked });
    const ao = document.getElementById('chk-viewport-fx-ao');
    if (ao) ao.onchange = () => this.setViewportFx({ ao: ao.checked });
    if (sel) sel.onchange = async () => {
      let lut = sel.value;
      if (lut === '__import__') {
        try { lut = await this.importLutFile(); } catch (e) { alert('导入 LUT 失败：' + e.message); lut = null; }
        if (!lut) { this.syncViewportFxUI(); return; }
        if (![...sel.options].some(o => o.value === lut)) this._addLutOption(sel, lut);
      }
      const r = await this.setViewportFx({ lut });  // 0.9.2: on its own, the preview switch stays as it is
      if (r.error) alert('成片预览：' + r.error);
    };
  }

  setStudioLightingState(enabled, intensity = undefined) {
    const isOn = !!enabled;
    this.sceneManager.setStudioLighting(isOn);
    if (intensity !== undefined) {
      this.sceneManager.setStudioLightingIntensity(intensity);
      const sSlider = document.getElementById('studio-lighting-intensity');
      const sNum = document.getElementById('studio-lighting-intensity-num');
      const val = this.sceneManager.studioLightingIntensity;
      if (sSlider) sSlider.value = val.toFixed(1);
      if (sNum) sNum.value = val.toFixed(1);
    }
    const studioLightBtn = document.getElementById('btn-toggle-studio-lighting');
    if (studioLightBtn) {
      if (isOn) {
        studioLightBtn.classList.remove('off');
        studioLightBtn.classList.add('active');
        studioLightBtn.textContent = '工作室照明: 开';
      } else {
        studioLightBtn.classList.remove('active');
        studioLightBtn.classList.add('off');
        studioLightBtn.textContent = '工作室照明: 关';
      }
    }
  }

  setDirectorCameraLocked(locked) {
    this.sceneManager.directorCameraLocked = !!locked;
    const lockBtn = document.getElementById('btn-director-cam-lock');
    if (lockBtn) {
      const isLocked = this.sceneManager.directorCameraLocked;
      lockBtn.textContent = isLocked ? '锁定' : '解锁';
      lockBtn.classList.toggle('active', isLocked);
      lockBtn.style.borderColor = isLocked ? '#f59e0b' : '';
      lockBtn.style.color = isLocked ? '#f59e0b' : '';
      lockBtn.style.background = isLocked ? 'rgba(245, 158, 11, 0.18)' : '';
      lockBtn.title = isLocked
        ? 'Director Cam 视图已锁定 (点击解锁后可用鼠标左/中/右键旋转、平移、推拉导播相机)'
        : 'Director Cam 视图未锁定 (当前可直接用鼠标左/中/右键操控导播相机；点击可锁定视图)';
    }
  }

  setCameraViewMode(mode = 'director') {
    const validPaneModes = ['director', 'orbit', 'top', 'bottom', 'left', 'right', 'front', 'back'];
    const hasCams = this.sceneManager.getCameras().length > 0;
    let paneView = validPaneModes.includes(mode) ? mode : ((mode === 'orbit') ? 'orbit' : 'director');
    if (paneView === 'director' && !hasCams) {
      paneView = 'orbit';
    }
    const targetMode = (paneView === 'director') ? 'director' : 'orbit';
    this.sceneManager.activeCameraMode = targetMode;
    if (this.sceneManager.paneViews) {
      const activeIdx = (this.sceneManager.viewportLayout === 'single') ? 0 : (this.sceneManager.activePaneIndex || 0);
      this.sceneManager.paneViews[activeIdx] = paneView;
    }
    this.syncViewportLayoutUI?.();

    const camToggleBtn = document.getElementById('btn-camera-toggle');
    if (camToggleBtn) {
      const labelMap = {
        director: 'Director Cam',
        orbit: 'Orbit View',
        top: 'Top View',
        bottom: 'Bottom View',
        left: 'Left View',
        right: 'Right View',
        front: 'Front View',
        back: 'Back View'
      };
      camToggleBtn.textContent = labelMap[paneView] || ((targetMode === 'director') ? 'Director Cam' : 'Orbit View');
      camToggleBtn.classList.toggle('active', targetMode === 'director');
    }
    this.setDirectorCameraLocked(this.sceneManager.directorCameraLocked);

    const activeCam = this.sceneManager.getActiveCamera();
    if (this.gizmoManager?.transformControls) {
      this.gizmoManager.transformControls.camera = activeCam;
    }
    if (this.sceneManager?.cameraController) {
      this.sceneManager.cameraController.update();
    }
    if (this.sceneManager?.directorCameraHelper) {
      this.sceneManager.directorCameraHelper.visible = (targetMode !== 'director' && this.sceneManager.helpersVisible);
      this.sceneManager.directorCameraHelper.update();
    }
    if (this.gizmoManager?.attachedObject) {
      this.gizmoManager.update();
    }
    this.updateDirectorHudOverlay();
    this.sceneManager.render();
  }

  // options.focusShotEdit (default true): an explicit pick also focuses Shot Edit on the camera, which gives it a shot
  // track when it has none; the agent's camera op passes false for create_shot: false
  setActiveCamera(id, isUserExplicit = false, clearShotBinding = true, options = {}) {
    if (!this.sceneManager.setActiveCamera(id)) return;
    if (isUserExplicit) {
      this._userExplicitActiveCameraId = id;
      this._desiredActiveCameraId = id;
      if (clearShotBinding) {
        // the pick changes the camera of the pane being worked in; every other camera pane keeps its own camera
        const sm = this.sceneManager;
        const pi = (sm.viewportLayout === 'single') ? 0 : (sm.activePaneIndex || 0);
        if (sm.viewportLayout === 'single' || sm.paneViews?.[pi] === 'director') {
          for (const k of ['paneCameraIds', 'paneShotIds', 'paneShotNames']) {
            if (!Array.isArray(sm[k])) sm[k] = [null, null, null, null];
          }
          sm.paneCameraIds[pi] = id;
          sm.paneShotIds[pi] = null;
          sm.paneShotNames[pi] = null;
        }
      }
    }
    this.syncViewportLayoutUI?.();
    this.updateCameraPaneAspectBorders?.();
    this.updateOutliner();
    this.updateInspector();

    const camRec = this.sceneManager.sceneObjects.get(id);
    const camName = String(camRec?.data?.name || "Camera1").replace(/^Director\s+Camera\s*/i, "Camera");
    const pinnedTab = document.getElementById("tab-pinned-director-cam");
    if (pinnedTab) {
      pinnedTab.textContent = camName + " [ACTIVE]";
      pinnedTab.setAttribute("data-id", id);
    }
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab(id);
      this.curveEditor.setActiveTab(id);
      if (isUserExplicit && options.focusShotEdit !== false && !this.isRestoringScene && !this._isImportingSceneIn && !this._isInitialDefaultAttach && !this._inShotSelectCameraSwitch) {
        this.focusShotEditOnCamera?.(id);
      }
    }

    // Sync motion preset dropdown to newly active camera
    if (camRec && camRec.data) {
      const presetForCam = camRec.data.motionPresetName || (camRec.data.motionKeyframes ? (this.currentMotionPreset !== "reset" ? this.currentMotionPreset : "dolly_in") : "reset");
      this.currentMotionPreset = presetForCam;
      const selPreset = document.getElementById("inner-preset-motion-select");
      if (selPreset) selPreset.value = presetForCam;
    }

    // Refresh 3D trajectory visualizer for newly active camera
    this.sceneManager.updateCameraTrajectory(id);
    this.updateDirectorHudOverlay();

    this.needsFrameEvaluation = true;
    this.sceneManager.render();
    if (isUserExplicit && !this.isRestoringScene) {
      this.notifyChange();
    }
  }

  setViewportDisplayMode(mode = 'shaded') {
    if (mode === 'hide_helpers') {
      this.sceneManager.toggleUserHideHelpers(true);
      mode = 'shaded';
    }
    const validModes = ['shaded', 'color', 'graybox', 'depth', 'normal', 'checker', 'wireframe', 'mask'];  // 'mask' was missing (fell back to shaded)
    const validMode = validModes.includes(mode) ? mode : 'shaded';
    this.sceneManager.setViewportDisplayMode(validMode);
    const sel = document.getElementById('viewport-display-mode');
    if (sel && sel.value !== validMode) {
      sel.value = validMode;
    }
    const hideBtn = document.getElementById('btn-hide-helpers');
    if (hideBtn) {
      hideBtn.classList.toggle('active', !!this.sceneManager.userHideHelpers);
    }
  }

  bindUI() {
    this.initLayoutResizers();
    this.bindViewportFxUI?.();

    // 0. Dedicated Timeline Scrubber Slider
    const scrubber = document.getElementById('timeline-scrubber');
    const totalFramesBadge = document.getElementById('display-total-frames');
    // 0.8.5: editable start / end frame of the stage time range (Enter / blur applies, Esc reverts)
    for (const id of ['timeline-start-input', 'timeline-end-input']) {
      const el = document.getElementById(id);
      if (!el) continue;
      const commit = () => {
        const si = document.getElementById('timeline-start-input');
        const ei = document.getElementById('timeline-end-input');
        let st = parseInt(si?.value, 10);
        let ed = parseInt(ei?.value, 10);
        if (!Number.isFinite(st)) st = this.engine.startFrame || 0;
        if (!Number.isFinite(ed)) ed = this.engine.totalFrames || 120;
        st = Math.max(0, st);
        ed = Math.max(st + 1, ed);
        if (st !== (this.engine.startFrame || 0) || ed !== this.engine.totalFrames) {
          this.setTotalFrames(ed, this.engine.fps, false, st);
        }
        this.syncTimelineRangeInputs();
      };
      el.addEventListener('change', commit);
      el.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); el.blur(); }
        else if (ev.key === 'Escape') { this.syncTimelineRangeInputs(); el.value = id === 'timeline-start-input' ? (this.engine.startFrame || 0) : this.engine.totalFrames; el.blur(); }
      });
    }
    this.setTimeRangeLock(!!this.timeRangeLockedByHost);
    if (scrubber) {
      scrubber.min = 0;
      scrubber.max = this.engine.totalFrames;
      scrubber.value = this.engine.currentFrame;
      if (totalFramesBadge) totalFramesBadge.textContent = `/ ${this.engine.totalFrames}`;
      this.syncTimelineRangeInputs();

      scrubber.oninput = (e) => {
        this.isUserScrubbing = true;
        const f = parseInt(e.target.value, 10);
        if (!isNaN(f)) {
          this.engine.setFrame(f);
          this.needsFrameEvaluation = true;
          if (this.engine.isPlaying && this.audioSyncPlayback !== false) {
            this.notifyParentPlaybackState(true, f, false, true);
          }
        }
      };

      scrubber.onchange = () => {
        this.isUserScrubbing = false;
      };
    }

    // Import 3D Scene / Model / 3DGS button & file input
    const importBtn = document.getElementById('btn-import-3d');
    const importInput = document.getElementById('file-import-3d');
    if (importBtn && importInput) {
      importBtn.onclick = () => {
        this._targetSplatEntityId = null;
        importInput.value = '';
        importInput.click();
      };
    }
    if (importInput) {
      importInput.onchange = (e) => {
        if (e.target.files && e.target.files.length > 0) {
          const f = e.target.files[0];
          const targetSplatId = this._targetSplatEntityId;
          this._targetSplatEntityId = null;
          if (targetSplatId && this.sceneManager.sceneObjects.has(targetSplatId)) {
            const existingRec = this.sceneManager.sceneObjects.get(targetSplatId);
            this.load3DModel(f, f.name, existingRec?.data || { id: targetSplatId });
          } else {
            this.load3DModel(f, f.name);
          }
        }
      };
    }

    // Camera Background Image file input (supports multiple transparent PNG/WebP/JPG layers)
    const bgImgInput = document.getElementById('file-import-bg-image');
    if (bgImgInput) {
      bgImgInput.onchange = (e) => {
        const files = e.target.files;
        if (!files || files.length === 0) return;
        const targetId = this._targetBgEntityId;
        this._targetBgEntityId = null;
        if (targetId && this.sceneManager.sceneObjects.has(targetId)) {
          this.applyFileToCameraBackground(files[0], targetId);
          for (let i = 1; i < files.length; i++) {
            this.createCameraBackgroundFromFile(files[i]);
          }
        } else {
          for (let i = 0; i < files.length; i++) {
            this.createCameraBackgroundFromFile(files[i]);
          }
        }
      };
    }

    // Canvas Drag-and-Drop for 3D scene files (.fbx/.glb/.obj/.ply/.splat) and background images (.png/.webp/.jpg)
    if (this.canvas) {
      this.canvas.addEventListener('dragover', (e) => e.preventDefault());
      this.canvas.addEventListener('drop', (e) => {
        e.preventDefault();
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          for (let i = 0; i < e.dataTransfer.files.length; i++) {
            const file = e.dataTransfer.files[i];
            const ext = (file.name || '').split('.').pop().toLowerCase();
            if (['png', 'webp', 'jpg', 'jpeg', 'gif', 'svg'].includes(ext)) {
              this.createCameraBackgroundFromFile(file);
            } else {
              this.load3DModel(file, file.name);
            }
          }
        }
      });
    }

    // Fit Curves button in timeline header
    const fitCurvesBtn = document.getElementById('btn-fit-curves');
    if (fitCurvesBtn && this.curveEditor) {
      fitCurvesBtn.onclick = () => {
        this.curveEditor.fitView();
        this.curveEditor.draw();
      };
    }

    // 1. Tool Selection (Q, W, E, R)
    const toolSelect = document.getElementById('tool-select');
    const toolTranslate = document.getElementById('tool-translate');
    const toolRotate = document.getElementById('tool-rotate');
    const toolScale = document.getElementById('tool-scale');
    const toolPose = document.getElementById('tool-pose');

    if (toolPose) {
      toolPose.onclick = () => {
        this.togglePoseMode();
      };
    }

    const setActiveTool = (btn, mode) => {
      if (this.sceneManager.isDrawPathMode) {
        this.toggleFreehandDrawPathMode(false);
      }
      document.querySelectorAll('.tool-btn').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
      this.gizmoManager.setMode(mode);
    };

    // Bind editable numeric transform inputs (Position, Rotation, Scale)
    this.bindTransformInputs();



    if (toolSelect) toolSelect.onclick = () => setActiveTool(toolSelect, 'select');
    if (toolTranslate) toolTranslate.onclick = () => setActiveTool(toolTranslate, 'translate');
    if (toolRotate) toolRotate.onclick = () => setActiveTool(toolRotate, 'rotate');
    if (toolScale) toolScale.onclick = () => setActiveTool(toolScale, 'scale');

    // Auto-Key toggle
    const autoKeyBtn = document.getElementById('btn-autokey');
    if (autoKeyBtn) {
      autoKeyBtn.onclick = () => {
        this.engine.autoKey = !this.engine.autoKey;
        autoKeyBtn.classList.toggle('active', this.engine.autoKey);
      };
    }

    const undoBtn = document.getElementById('btn-undo');
    if (undoBtn) {
      undoBtn.onclick = () => this.undo();
    }
    const redoBtn = document.getElementById('btn-redo');
    if (redoBtn) {
      redoBtn.onclick = () => this.redo();
    }



    const camToggleBtn = document.getElementById('btn-camera-toggle');
    if (camToggleBtn) {
      camToggleBtn.onclick = () => {
        const nextMode = (this.sceneManager.activeCameraMode === 'director') ? 'orbit' : 'director';
        this.setCameraViewMode(nextMode);
        this.notifyChange();
      };
    }

    const camLockBtn = document.getElementById('btn-director-cam-lock');
    if (camLockBtn) {
      camLockBtn.onclick = () => {
        this.setDirectorCameraLocked(!this.sceneManager.directorCameraLocked);
        this.notifyChange();
      };
    }

    // Viewport Display Mode dropdown & Standalone Hide Helpers Toggle Button
    const displayModeSelect = document.getElementById('viewport-display-mode');
    if (displayModeSelect) {
      displayModeSelect.onchange = (e) => {
        this.setViewportDisplayMode(e.target.value || 'shaded');
        this.notifyChange();
      };
    }
    const hideHelpersBtn = document.getElementById('btn-hide-helpers');
    if (hideHelpersBtn) {
      hideHelpersBtn.onclick = () => {
        const isHidden = this.sceneManager.toggleUserHideHelpers();
        hideHelpersBtn.classList.toggle('active', isHidden);
        this.notifyChange();
      };
    }

    // Dual-Viewport Layout Buttons (Single / Split-H / Split-V) & Per-Pane Camera Selectors + Draggable Splitter
    this.initDualViewportLayoutEvents();

    // Quick Tool Rail (W/L Coordinate Space, Grid Snap, Focus F, Roll Leveler, Draw Camera Path)
    this.initQuickToolRailEvents();

    // Workspace Role Mode Switcher (Stage / Director / All) & Preflight Compiler Modal
    this.initRoleAndPreflightEvents();

    // v0.6.0: Initialize Scene Layers & Camera Shots Track UI
    this.initInspectorTracksUI();

    // 0.8.2: environment preset (web/js/environment.js); custom environments come from agents / scene files
    const envSel = document.getElementById('env-preset');
    if (envSel) {
      envSel.onchange = () => {
        const k = envSel.value;
        if (k === 'custom') { if (this._envCustom) this.setEnvironment(this._envCustom); }
        else if (k in ENV_PRESETS) this.setEnvironment(ENV_PRESETS[k]);
      };
    }

    // Default Studio Lighting Toggle + Intensity Slider & Number Input
    const studioLightBtn = document.getElementById('btn-toggle-studio-lighting');
    const studioLightSlider = document.getElementById('studio-lighting-intensity');
    const studioLightNum = document.getElementById('studio-lighting-intensity-num');

    if (studioLightBtn) {
      studioLightBtn.onclick = () => {
        const nextState = !this.sceneManager.studioLightingEnabled;
        this.setStudioLightingState(nextState);
        this.recordLocalOverride("__lighting__", { enabled: nextState });
        this.updateOutliner();
        this.notifyChange();
      };
    }

    const applyStudioIntensity = (rawVal, syncNum = true) => {
      let val = parseFloat(rawVal);
      if (isNaN(val)) val = 0.5;
      val = Math.max(0, Math.min(10, val));
      this.sceneManager.setStudioLightingIntensity(val);
      this.recordLocalOverride("__lighting__", { intensity: val });
      if (studioLightSlider && parseFloat(studioLightSlider.value) !== val) {
        studioLightSlider.value = val.toFixed(1);
      }
      if (syncNum && studioLightNum) {
        studioLightNum.value = val.toFixed(1);
      }
      this.notifyChange();
    };

    if (studioLightSlider) {
      studioLightSlider.addEventListener('input', (e) => applyStudioIntensity(e.target.value, true));
    }
    if (studioLightNum) {
      studioLightNum.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') studioLightNum.blur();
      });
      studioLightNum.addEventListener('input', (e) => {
        const raw = e.target.value.trim();
        if (raw === '' || raw.endsWith('.')) return;
        const v = parseFloat(raw);
        if (!isNaN(v)) applyStudioIntensity(v, false);
      });
      studioLightNum.addEventListener('change', (e) => applyStudioIntensity(e.target.value, true));
      studioLightNum.addEventListener('blur', (e) => applyStudioIntensity(e.target.value, true));
    }

    // 2. Entity Creation Dropdown
    const addEntityBtn = document.getElementById('btn-add-entity');
    const entityMenu = document.getElementById('entity-dropdown-menu');

    if (addEntityBtn && entityMenu) {
      addEntityBtn.onclick = (e) => {
        e.stopPropagation();
        entityMenu.classList.toggle('show');
      };
      window.addEventListener('click', () => entityMenu.classList.remove('show'));

      document.querySelectorAll('.add-item-action').forEach(item => {
        item.onclick = (e) => {
          const type = e.currentTarget.dataset.type;
          if (type === 'particles') {  // 0.8.5
            this.upsertParticles({ preset: e.currentTarget.dataset.preset || 'smoke', pos: [0, 0, 0] })
              .then((rec) => { if (rec) { this.sceneManager.selectObject?.(rec.data.id); this.updateInspector?.(); this.notifyChange?.(); } });
          } else {
            this.createEntityByType(type);
          }
          entityMenu.classList.remove('show');
        };
      });
    }

    // 3. Playback Controls + RT & Audio Checkboxes
    const initCurFrameEl = document.getElementById('display-current-frame');
    if (initCurFrameEl) {
      initCurFrameEl.textContent = String(Math.round(this.engine.currentFrame || 0));
    }
    const chkRt = document.getElementById('chk-playback-rt');
    if (chkRt) {
      chkRt.checked = this.realtimePlayback !== false;
      chkRt.onchange = (e) => {
        this.realtimePlayback = !!e.target.checked;
        this._rtFrameAccumulator = 0;
        this.notifyParentPlaybackState(this.engine.isPlaying, this.engine.currentFrame, false, false);
      };
    }
    const chkAudio = document.getElementById('chk-playback-audio');
    if (chkAudio) {
      chkAudio.checked = this.audioSyncPlayback !== false;
      chkAudio.onchange = (e) => {
        this.audioSyncPlayback = !!e.target.checked;
        this.notifyParentPlaybackState(this.engine.isPlaying, this.engine.currentFrame, false, false);
      };
    }

    const playBtn = document.getElementById('btn-play');
    if (playBtn) {
      playBtn.onclick = () => this.togglePlayback();
    }
    const prevFrameBtn = document.getElementById('btn-prev-frame');
    if (prevFrameBtn) {
      prevFrameBtn.onclick = () => {
        this.engine.step(-1);
        this.needsFrameEvaluation = true;
        if (this.engine.isPlaying && this.audioSyncPlayback !== false) {
          this.notifyParentPlaybackState(true, this.engine.currentFrame, false, true);
        }
      };
    }

    const nextFrameBtn = document.getElementById('btn-next-frame');
    if (nextFrameBtn) {
      nextFrameBtn.onclick = () => {
        this.engine.step(1);
        this.needsFrameEvaluation = true;
        if (this.engine.isPlaying && this.audioSyncPlayback !== false) {
          this.notifyParentPlaybackState(true, this.engine.currentFrame, false, true);
        }
      };
    }

    const jumpStartBtn = document.getElementById('btn-jump-start');
    if (jumpStartBtn) {
      jumpStartBtn.onclick = () => {
        this.engine.setFrame(this.engine.startFrame || 0);
        this.needsFrameEvaluation = true;
        if (this.engine.isPlaying && this.audioSyncPlayback !== false) {
          this.notifyParentPlaybackState(true, this.engine.currentFrame, false, true);
        }
      };
    }

    const jumpEndBtn = document.getElementById('btn-jump-end');
    if (jumpEndBtn) {
      jumpEndBtn.onclick = () => {
        this.engine.setFrame(this.engine.totalFrames);
        this.needsFrameEvaluation = true;
        if (this.engine.isPlaying && this.audioSyncPlayback !== false) {
          this.notifyParentPlaybackState(true, this.engine.currentFrame, false, true);
        }
      };
    }

    // Keyframe Action Buttons
    const addKeyBtn = document.getElementById('btn-insert-key');
    if (addKeyBtn) {
      addKeyBtn.onclick = () => {
        this.gizmoManager.captureCurrentTransformKeyframe();
        const selId = this.sceneManager.selectedObjectId;
        const rec = selId ? this.sceneManager.sceneObjects.get(selId) : null;
        if (rec && rec.data?.keyframes) {
          if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
            this.recordCameraEditForActiveShotOrDefault?.(selId, {
              originalKeyframes: rec.data.originalKeyframes ? JSON.parse(JSON.stringify(rec.data.originalKeyframes)) : {},
              keyframes: JSON.parse(JSON.stringify(rec.data.keyframes))
            });
          } else {
            this.recordLocalOverride(selId, { keyframes: JSON.parse(JSON.stringify(rec.data.keyframes)) });
          }
        }
        this.curveEditor.draw();
        this.notifyChange({ immediateUndo: true });
      };
    }

    const deleteKeyBtn = document.getElementById('btn-delete-key');
    if (deleteKeyBtn) {
      deleteKeyBtn.onclick = () => {
        const selId = this.sceneManager.selectedObjectId;
        if (!selId) return;
        const rec = this.sceneManager.sceneObjects.get(selId);
        if (rec) {
          const frame = this.engine.currentFrame;
          if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
            this.ensureDefaultCameraState?.(rec);
          }
          this.engine.deleteKeyframe(rec.data, 'position', frame);
          this.engine.deleteKeyframe(rec.data, 'rotation', frame);
          this.engine.deleteKeyframe(rec.data, 'scale', frame);
          this.engine.deleteKeyframe(rec.data, 'color', frame);
          if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
            rec._hasUnrecordedMouseAdjustment = false;
            rec._unrecordedPose = null;
            if (rec.isFbxAnimatedCamera && rec.data.userOffsetKeyframes) {
              const offHolder = { keyframes: rec.data.userOffsetKeyframes };
              this.engine.deleteKeyframe(offHolder, 'position', frame);
              this.engine.deleteKeyframe(offHolder, 'rotation', frame);
              this.engine.deleteKeyframe(offHolder, 'scale', frame);
              this._rebuildFbxCameraKeyframesWithUserOffsets(rec);
            } else if (rec.data.originalKeyframes) {
              const origHolder = { keyframes: rec.data.originalKeyframes };
              this.engine.deleteKeyframe(origHolder, 'position', frame);
              this.engine.deleteKeyframe(origHolder, 'rotation', frame);
              this.engine.deleteKeyframe(origHolder, 'scale', frame);
              this.engine.deleteKeyframe(origHolder, 'fov', frame);
            }
            this.recordCameraEditForActiveShotOrDefault?.(selId, {
              userOffsetKeyframes: rec.data.userOffsetKeyframes ? JSON.parse(JSON.stringify(rec.data.userOffsetKeyframes)) : undefined,
              originalKeyframes: rec.data.originalKeyframes ? JSON.parse(JSON.stringify(rec.data.originalKeyframes)) : {},
              keyframes: rec.data.originalKeyframes ? JSON.parse(JSON.stringify(rec.data.originalKeyframes)) : {}
            });
            this.recomputeCameraComposite(selId);
          } else {
            this.recordLocalOverride(selId, { keyframes: rec.data.keyframes ? JSON.parse(JSON.stringify(rec.data.keyframes)) : {} });
          }
          this.curveEditor.draw();
          this.needsFrameEvaluation = true;
          this.notifyChange({ immediateUndo: true });
        }
      };
    }

    // Frame & Total Frames display
    this.engine.onFrameUpdate((f) => {
      this.needsFrameEvaluation = true;
      const curFrameEl = document.getElementById('display-current-frame');
      if (curFrameEl) curFrameEl.textContent = String(Math.round(f));
      const targetFrameInput = document.getElementById('input-target-frame');
      if (targetFrameInput && document.activeElement !== targetFrameInput) {
        targetFrameInput.value = f;
      }
      this.updateInspectorTransformsOnly();
    });

    // Selection changes update inspector and outliner
    // Target pick mode click interceptor
    this.gizmoManager.onSelect((selId) => {
      if (this.activePathTargetPickCurveId && selId) {
        this.completePathCurveTargetPick(selId, true);
        return;
      }
      if (this.activeSceneLayerPick && selId) {
        this.completeSceneLayerObjectPick(selId);
        return;
      }
      if (this.isTargetPicking && this.sceneManager.selectedObjectId) {
        const pickingCamId = this._targetPickSourceCameraId || null;
        const pickedRec = this.sceneManager.sceneObjects.get(this.sceneManager.selectedObjectId);
        if (pickedRec && pickedRec.data?.type !== 'camera' && pickedRec.data?.type !== 'camera_ref') {
          this.setPresetTarget(this.sceneManager.selectedObjectId);
          if (pickingCamId && this.sceneManager.sceneObjects.has(pickingCamId)) {
            this.gizmoManager.attachToObject(pickingCamId);
          }
          return;
        } else {
          this.cancelTargetPick(true);
          return;
        }
      }
      if (selId && !this.isTargetPicking && !this.activeShotCameraPickId) {
        const selRec = this.sceneManager.sceneObjects.get(selId);
        if (selRec && (selRec.data?.type === 'camera' || selRec.data?.type === 'camera_ref')) {
          this.setActiveCamera(selId, true, true);
        }
      }
      if (this.isPoseMode && selId) {
        let rootRec = this.sceneManager.sceneObjects.get(selId);
        while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
          rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
        }
        const isChar = !!(rootRec && (rootRec.isCharacter || rootRec.data?.isCharacter || (rootRec.bones && rootRec.bones.length > 0)));
        if (!isChar) {
          this.setPoseMode(false, null, true);
        }
      }
      // v0.7.1: a selection made in the 3D viewport (or cleared there) becomes the hierarchy selection:
      // reset the outliner's multi-select set, expand the ancestors and scroll the row into view.
      const fromViewport = !this._isSelectingFromOutlinerClick;
      if (fromViewport) {
        this.selectedObjectIds = new Set(selId ? [selId] : []);
        this.activeSelectionContext = 'viewport';
        let anc = selId ? this.sceneManager.sceneObjects.get(selId) : null;
        while (anc && anc.parentId && this.sceneManager.sceneObjects.has(anc.parentId)) {
          anc = this.sceneManager.sceneObjects.get(anc.parentId);
          if (anc.isExpanded === false || anc.data?.isExpanded === false) {
            anc.isExpanded = true;
            if (anc.data) anc.data.isExpanded = true;
          }
        }
      }
      this.updateOutliner();
      if (fromViewport && selId) {
        try {
          const row = document.querySelector(`#outliner-items .outliner-item[data-id="${CSS.escape(selId)}"]`);
          row?.scrollIntoView({ block: 'nearest' });
        } catch (e) {}
      }
      this.updateInspector();
      this.curveEditor.draw();
    });


  }

  _purgeStaleEntityLedgerState(entityId) {
    if (!entityId) return;
    if (this.localOverrides) {
      if (Array.isArray(this.localOverrides.deletedIds)) {
        this.localOverrides.deletedIds = this.localOverrides.deletedIds.filter(id => id !== entityId);
      }
      if (this.localOverrides.modifiedObjects && this.localOverrides.modifiedObjects[entityId]) {
        delete this.localOverrides.modifiedObjects[entityId];
      }
    }
    if (this.upstreamOverrides) {
      if (Array.isArray(this.upstreamOverrides.deletedIds)) {
        this.upstreamOverrides.deletedIds = this.upstreamOverrides.deletedIds.filter(id => id !== entityId);
      }
      if (this.upstreamOverrides.modifiedObjects && this.upstreamOverrides.modifiedObjects[entityId]) {
        delete this.upstreamOverrides.modifiedObjects[entityId];
      }
    }
    if (this._savedCamerasById) {
      this._savedCamerasById.delete(entityId);
    }
  }

  createEntityByType(type) {
    if (this.undoStack && this.undoStack.length === 0) {
      this.recordUndoSnapshot(this.exportSceneJSON());
    }
    let rec;
    const rndX = (Math.random() - 0.5) * 6;
    const rndZ = (Math.random() - 0.5) * 6;

    switch (type) {
      case 'cube':
        rec = this.sceneManager.createCube({ pos: [rndX, 1, rndZ] });
        break;
      case 'plane':
        rec = this.sceneManager.createPlane({ pos: [0, 0, 0] });
        break;
      case 'light_ambient':
        rec = this.sceneManager.createLight({ lightType: 'ambient', color: '#ffffff', intensity: 1.0 });
        break;
      case 'sphere':
        rec = this.sceneManager.createSphere({ pos: [rndX, 1, rndZ] });
        break;
      case 'cylinder':
        rec = this.sceneManager.createCylinder({ pos: [rndX, 1.5, rndZ] });
        break;
      case 'triangle':
        rec = this.sceneManager.createTriangle({ pos: [rndX, 1.5, rndZ] });
        break;
      case 'line':
        rec = this.sceneManager.createStraightLine({ start: [rndX - 3, 0.5, rndZ], end: [rndX + 3, 0.5, rndZ] });
        break;
      case 'curve':
        rec = this.sceneManager.create3DCurve();
        break;
      case 'camera': {
        const isFirstCam = (this.sceneManager.getCameras().length === 0);
        rec = this.sceneManager.createDirectorCamera(
          isFirstCam
            ? { pos: [0, 1.25, 3.8], rot: [-5.2, 0, 0], fov: 50, keyframes: {} }
            : { pos: [rndX, 2.5, rndZ + 6] }
        );
        if (rec && rec.data?.id) {
          this._purgeStaleEntityLedgerState(rec.data.id);
          rec.defaultCameraState = null;
          this.ensureDefaultCameraState?.(rec);
          this.ensureCameraShotTrackForCamera?.(rec.data.id);
          this.setActiveCamera(rec.data.id, true, false);
          this.syncViewportLayoutUI?.();
        }
        break;
      }
      case 'null':
        rec = this.sceneManager.createNullObject({ pos: [0, 0, 0] });
        break;
      case 'camera_bg': {
        rec = this.sceneManager.createCameraBackgroundPlane({});
        const bgInput = document.getElementById('file-import-bg-image');
        if (bgInput && rec) {
          this._targetBgEntityId = rec.data.id;
          bgInput.value = '';
          bgInput.click();
        }
        break;
      }
      case 'gaussian_splat': {
        rec = this.sceneManager.createGaussianSplatObject(null, {});
        break;
      }
      case 'light_sun':
        rec = this.sceneManager.createLight({ lightType: 'directional', pos: [10, 20, 10] });
        break;
      case 'light_spot':
        rec = this.sceneManager.createLight({ lightType: 'spot', pos: [rndX, 8, rndZ] });
        break;
      case 'light_point':
        rec = this.sceneManager.createLight({ lightType: 'point', pos: [rndX, 3, rndZ] });
        break;
      case 'builtin_ual1_box_char':
        this.load3DModel('./assets/UAL1_Box_Character.fbx', 'UAL1_Box_Character.fbx');
        return;
      default:
        if (String(type || '').startsWith('blockout_')) {
          rec = this.sceneManager.createBlockoutPreset(type, { pos: [0, 0, 0] });
        }
        break;
    }

    if (rec) {
      if (rec.data?.id && type !== 'camera') {
        this._purgeStaleEntityLedgerState(rec.data.id);
      }
      this.sceneManager.applyViewportWireframeState?.();
      this.gizmoManager.attachToObject(rec.data.id);
      this.updateOutliner();
      this.updateInspector();
      this.curveEditor.draw();
      this.needsFrameEvaluation = true;
      this.notifyChange({ immediateUndo: true });
    }
  }

  // the camera-control ports of the enabled shots under the playhead: an audio-curve shot sounds only inside its own
  // [start, end) (the curve is indexed by absolute frame, so the parent keeps the offset from the timeline start)
  getActiveHighlightedAudioControlPorts(frame = this.engine.currentFrame) {
    if (this.audioSyncPlayback === false) return [];
    const shots = Array.isArray(this.cameraShots) ? this.cameraShots : [];
    const f = Number(frame) || 0;
    const activePorts = new Set();
    for (const s of shots) {
      if (!s || s.enabled === false) continue;
      // shortcut: the shot's own timeline range, not a scaled shot's source range; upgrade if scaled audio shots must sound
      if (typeof s.start === 'number' && f < s.start) continue;
      if (typeof s.end === 'number' && f >= s.end) continue;
      if (Array.isArray(s.appliedPorts)) {
        for (const p of s.appliedPorts) {
          if (p) activePorts.add(p);
        }
      }
    }
    return Array.from(activePorts);
  }

  notifyParentPlaybackState(isPlaying, currentFrame = this.engine.currentFrame, isLoopRestart = false, isSeek = false) {
    // 0.8.7: the stage's audio tracks play with real-time playback when "Audio" is ticked (web/js/audio_tracks.js).
    // This is also called for UI refreshes while playing: restart the sound only on play / pause, seek, loop or new tracks.
    try {
      const play = !!isPlaying && this.audioSyncPlayback !== false && this.realtimePlayback !== false && !!this._audioTracks?.length;
      const key = play ? JSON.stringify(this._audioTracks) : '';
      const last = this._trackAudioState;
      if (!last || last.play !== play || last.key !== key || (play && (isSeek || isLoopRestart))) {
        this._trackAudioState = { play, key };
        this._trackAudio ||= new TrackAudioPlayer();
        this._trackAudio.sync(this._audioTracks, play, () => Number(this.engine.currentFrame) || 0, Number(this.engine.fps) || 24);
      }
    } catch (e) { console.warn('[RT 3D VP] audio tracks:', e); }
    try {
      const activeAudioControlPorts = this.getActiveHighlightedAudioControlPorts(currentFrame);
      this._audioActivePortsKey = activeAudioControlPorts.join('|');
      window.parent?.postMessage({
        type: 'STUDIO_PLAYBACK_STATE',
        isPlaying: !!isPlaying,
        realtime: this.realtimePlayback !== false,
        audioSync: (this.audioSyncPlayback !== false) && activeAudioControlPorts.length > 0,
        activeAudioControlPorts,
        currentFrame: Number(currentFrame) || 0,
        startFrame: Number(this.engine.startFrame) || 0,
        totalFrames: Number(this.engine.totalFrames) || 120,
        fps: Number(this.engine.fps) || 24,
        isLoopRestart: !!isLoopRestart,
        isSeek: !!isSeek
      }, '*');
    } catch (e) {}
  }

  togglePlayback() {
    this.engine.isPlaying = !this.engine.isPlaying;
    this._rtFrameAccumulator = 0;
    if (this.engine.isPlaying) {
      // Discard any unrecorded mouse adjustments on animated cameras when Play is clicked so they restore to their keyframe state!
      for (const [, r] of this.sceneManager.sceneObjects.entries()) {
        if (r && r._hasUnrecordedMouseAdjustment) {
          r._hasUnrecordedMouseAdjustment = false;
          r._unrecordedPose = null;
        }
      }
      this.needsFrameEvaluation = true;
    }
    const playBtn = document.getElementById('btn-play');
    if (playBtn) {
      playBtn.classList.toggle('active-play', this.engine.isPlaying);
      playBtn.textContent = this.engine.isPlaying ? '⏸' : '▶';
    }
    this.notifyParentPlaybackState(this.engine.isPlaying, this.engine.currentFrame, false, false);
  }

  bindKeyboardShortcuts() {
    // 0.8.7: an interactive scene module (params.interactive) listens to the keyboard as its page did. Its keys that are
    // also studio shortcuts (Q W E R tools; A for the WASD set) are Shift + key for the module — handed on to it as the
    // plain key, never to the studio — and stay the studio's when pressed alone, never reaching the module. Shift itself
    // is the switch, not a key of the module's. (Arrows, Space and the rest are not remapped.)
    const MODULE_KEYS = new Set(['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyA']);
    const synthetic = this._moduleKeyEvents = new WeakSet();
    const held = new Set();
    const handOn = (type, e) => {
      const ev = new KeyboardEvent(type, { code: e.code, key: e.code.slice(3).toLowerCase(), repeat: e.repeat, bubbles: true, cancelable: true });
      synthetic.add(ev);
      window.dispatchEvent(ev);
    };
    const gate = (e) => {
      if (synthetic.has(e) || !this.sceneModules?.interactive) return;
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target?.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.type === 'keyup' && held.has(e.code)) { e.stopImmediatePropagation(); held.delete(e.code); handOn('keyup', e); return; }
      if (e.type !== 'keydown') return;
      if (e.key === 'Shift') { e.stopImmediatePropagation(); return; }
      if (!MODULE_KEYS.has(e.code)) return;
      e.stopImmediatePropagation();
      if (e.shiftKey) { e.preventDefault(); held.add(e.code); handOn('keydown', e); }
      else this._onStudioKeyDown(e);  // the studio's alone
    };
    window.addEventListener('keydown', gate, { capture: true });
    window.addEventListener('keyup', gate, { capture: true });
    window.addEventListener('blur', () => held.clear());
    window.addEventListener('keydown', this._onStudioKeyDown = (e) => {
      if (synthetic.has(e)) return;
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;

      if (e.ctrlKey || e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === 'z') {
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) {
            this.redo();
          } else {
            this.undo();
          }
          return;
        } else if (k === 'y') {
          e.preventDefault();
          e.stopPropagation();
          this.redo();
          return;
        } else if (k === 'c') {
          e.preventDefault();
          e.stopPropagation();
          this.handleContextCopy();
          return;
        } else if (k === 'v') {
          e.preventDefault();
          e.stopPropagation();
          this.handleContextPaste();
          return;
        }
      }

      switch (e.key.toLowerCase()) {
        case 'q':
          document.getElementById('tool-select')?.click();
          break;
        case 'w':
          document.getElementById('tool-translate')?.click();
          break;
        case 'e':
          document.getElementById('tool-rotate')?.click();
          break;
        case 'r':
          document.getElementById('tool-scale')?.click();
          break;
        case 'k':
          this.gizmoManager.captureCurrentTransformKeyframe();
          this.curveEditor.draw();
          this.notifyChange({ immediateUndo: true });
          break;
        case ' ':
          e.preventDefault();
          this.togglePlayback();
          break;
        case 'arrowleft':
          e.preventDefault();
          this.engine.step(-1);
          this.needsFrameEvaluation = true;
          break;
        case 'arrowright':
          e.preventDefault();
          this.engine.step(1);
          this.needsFrameEvaluation = true;
          break;
        case 'delete':
        case 'backspace':
          e.preventDefault();
          this.handleContextDelete();
          break;
      }
    });
  }


  handleContextDelete() {
    if (
      this.curveEditor?.selectedKnot ||
      (Array.isArray(this.curveEditor?.selectedKnots) && this.curveEditor.selectedKnots.length > 0)
    ) {
      this.activeSelectionContext = 'curve_editor';
      this.curveEditor.deleteSelectedKnot();
      return true;
    }
    if (this.activeSelectionContext === 'curve_editor') {
      return true;
    }
    if (
      this.activeSelectionContext === 'camera_shots' &&
      ((Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0) || this.selectedCameraShotId)
    ) {
      this.deleteSelectedCameraShotTracks();
      return true;
    }
    if (
      this.activeSelectionContext === 'scene_layers' &&
      ((this.selectedSceneLayerIds && this.selectedSceneLayerIds.size > 0) || this.selectedSceneLayerId)
    ) {
      this.deleteSelectedSceneLayerTracks();
      return true;
    }
    this.deleteSelectedObjectsBatch();
    return true;
  }

  deleteSelectedObjectsBatch() {
    const ids = new Set();
    if (this.selectedObjectIds && this.selectedObjectIds.size > 0) {
      for (const id of this.selectedObjectIds) {
        if (id && id !== 'grid_default') ids.add(id);
      }
    }
    if (this.sceneManager?.selectedObjectId && this.sceneManager.selectedObjectId !== 'grid_default') {
      ids.add(this.sceneManager.selectedObjectId);
    }
    if (ids.size === 0) return;
    const idList = Array.from(ids);
    for (let i = 0; i < idList.length; i++) {
      const isLast = (i === idList.length - 1);
      this.deleteSelectedObjectAndCleanup(idList[i], { skipNotify: !isLast });
    }
    if (this.selectedObjectIds) this.selectedObjectIds.clear();
  }

  deleteSelectedCameraShotTracks() {
    if (!Array.isArray(this.cameraShots) || this.cameraShots.length === 0) return;
    const ids = (Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0)
      ? [...this.selectedCameraShotIds]
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []);
    if (ids.length === 0) return;
    for (const sid of ids) {
      this.removeCameraShotTrack(sid);
    }
  }

  deleteSelectedSceneLayerTracks() {
    if (!Array.isArray(this.sceneLayers) || this.sceneLayers.length === 0) return;
    const ids = (this.selectedSceneLayerIds && this.selectedSceneLayerIds.size > 0)
      ? Array.from(this.selectedSceneLayerIds)
      : (this.selectedSceneLayerId ? [this.selectedSceneLayerId] : []);
    if (ids.length === 0) return;
    for (const lid of ids) {
      const idx = this.sceneLayers.findIndex(l => l && l.id === lid);
      if (idx !== -1) {
        this.sceneLayers.splice(idx, 1);
      }
    }
    if (this.selectedSceneLayerIds) this.selectedSceneLayerIds.clear();
    this.selectedSceneLayerId = this.sceneLayers.length > 0 ? this.sceneLayers[this.sceneLayers.length - 1].id : null;
    if (this.selectedSceneLayerId) this.selectedSceneLayerIds.add(this.selectedSceneLayerId);
    this.applyAllSceneLayersVisibility?.();
    this.renderSceneLayersTracks?.();
    this.updateOutliner?.();
    this.notifyChange({ immediateUndo: true });
  }

  handleContextCopy() {
    if (this.activeSelectionContext === 'camera_shots') {
      this.copySelectedCameraShots();
      return;
    }
    if (this.activeSelectionContext === 'scene_layers') {
      this.copySelectedSceneLayers();
      return;
    }
    if (this.activeSelectionContext === 'hierarchy' || this.activeSelectionContext === 'viewport') {
      this.copySelectedSceneObjects();
      return;
    }
    const isShotsTabOpen = !!(this.curveEditor && !this.curveEditor.isCollapsed && this.curveEditor.activeEditorMode === 'shots');
    const hasSelectedShot = !!((Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0) || this.selectedCameraShotId);
    if (isShotsTabOpen && hasSelectedShot) {
      this.activeSelectionContext = 'camera_shots';
      this.copySelectedCameraShots();
      return;
    }
    this.copySelectedSceneObjects();
  }

  handleContextPaste() {
    // Strictly paste the exact entity type that was most recently copied!
    if (this._lastCopiedClipboardType === 'camera_shots') {
      if (Array.isArray(this._copiedCameraShotsClipboard) && this._copiedCameraShotsClipboard.length > 0) {
        this.activeSelectionContext = 'camera_shots';
        this.pasteCopiedCameraShots();
      }
      return;
    }
    if (this._lastCopiedClipboardType === 'scene_layers') {
      if (Array.isArray(this._copiedSceneLayersClipboard) && this._copiedSceneLayersClipboard.length > 0) {
        this.activeSelectionContext = 'scene_layers';
        this.pasteCopiedSceneLayers();
      }
      return;
    }
    if (this._lastCopiedClipboardType === 'scene_objects') {
      if (Array.isArray(this._copiedSceneObjectsClipboard) && this._copiedSceneObjectsClipboard.length > 0) {
        this.pasteCopiedSceneObjects();
      }
      return;
    }
  }

  copySelectedCameraShots() {
    const selIds = (Array.isArray(this.selectedCameraShotIds) && this.selectedCameraShotIds.length > 0)
      ? this.selectedCameraShotIds
      : (this.selectedCameraShotId ? [this.selectedCameraShotId] : []);
    const selected = (this.cameraShots || []).filter(s => s && selIds.includes(s.id));
    if (selected.length === 0) return;
    this._copiedCameraShotsClipboard = JSON.parse(JSON.stringify(selected));
    this._copiedSceneLayersClipboard = [];
    this._copiedSceneObjectsClipboard = [];
    this._lastCopiedClipboardType = 'camera_shots';
    this.showShotStatusBanner?.(`<span style="color:#38bdf8;font-weight:bold;">已复制 ${selected.length} 个 Camera Shot 轨道条 (按 Ctrl+V 粘贴)</span>`, 2200);
  }

  pasteCopiedCameraShots() {
    if (!Array.isArray(this._copiedCameraShotsClipboard) || this._copiedCameraShotsClipboard.length === 0) return;
    const newIds = [];
    const rowMap = new Map();
    let pasteSkipped = 0;
    for (const src of this._copiedCameraShotsClipboard) {
      const oldRowKey = src.rowId || src.id;
      // 0.8.4: a pasted main-track segment joins that camera's main track and must not overlap it; Imp Cam tracks paste as new tracks
      const pasteMainKey = (!src.isImportedCameraShot && src.cameraId) ? this.getMainRowKeyForCamera?.(src.cameraId) : null;
      if (pasteMainKey) {
        if (this.findShotRowOverlap?.(pasteMainKey, { id: '__paste__', start: src.start, end: src.end })) {
          pasteSkipped++;
          continue;
        }
        const created = this.addCameraShotTrack({
          rowId: pasteMainKey, name: src.name, enabled: src.enabled !== false, cameraId: src.cameraId, cameraName: src.cameraName || null,
          appliedPorts: Array.isArray(src.appliedPorts) ? [...src.appliedPorts] : [],
          embeddedControlPackets: Array.isArray(src.embeddedControlPackets) ? JSON.parse(JSON.stringify(src.embeddedControlPackets)) : undefined,
          start: src.start, end: src.end, _segSrcStart: src._segSrcStart, _segSrcEnd: src._segSrcEnd,
          _fullSrcStart: src._fullSrcStart, _fullSrcEnd: src._fullSrcEnd, _userExplicitlyAdded: true,
          scaleConfig: src.scaleConfig ? JSON.parse(JSON.stringify(src.scaleConfig)) : undefined,
          skipRender: true, skipNotify: true
        });
        if (created) newIds.push(created.id);
        continue;
      }
      let mappedRow = rowMap.get(oldRowKey);
      if (!mappedRow) {
        const nextNum = this.getNextShotNumber ? this.getNextShotNumber() : ((this.cameraShots?.length || 0) + 1);
        mappedRow = {
          rowId: `shot_${Date.now()}_${nextNum}_${Math.floor(Math.random() * 10000)}`,
          name: `Shot${nextNum}`,
          color: this.getCameraShotColor ? this.getCameraShotColor(this.cameraShots.length) : src.color,
          hasFirstSeg: false
        };
        rowMap.set(oldRowKey, mappedRow);
      }
      const newSegId = !mappedRow.hasFirstSeg
        ? mappedRow.rowId
        : `shot_${Date.now()}_seg_${Math.floor(Math.random() * 100000)}`;
      mappedRow.hasFirstSeg = true;
      const created = this.addCameraShotTrack({
        id: newSegId,
        rowId: mappedRow.rowId,
        name: mappedRow.name,
        enabled: src.enabled !== false,
        color: mappedRow.color,
        cameraId: src.cameraId || null,
        cameraName: src.cameraName || null,
        rootObjectId: src.rootObjectId || null,
        rootObjectName: src.rootObjectName || null,
        qualifiedCameraName: src.qualifiedCameraName || null,
        appliedPorts: Array.isArray(src.appliedPorts) ? [...src.appliedPorts] : [],
        cameraOverrides: src.cameraOverrides ? JSON.parse(JSON.stringify(src.cameraOverrides)) : {},
        start: src.start,
        end: src.end,
        _segSrcStart: src._segSrcStart,
        _segSrcEnd: src._segSrcEnd,
        _fullSrcStart: src._fullSrcStart,
        _fullSrcEnd: src._fullSrcEnd,
        _userExplicitlyAdded: true,
        scaleConfig: src.scaleConfig ? JSON.parse(JSON.stringify(src.scaleConfig)) : undefined,
        skipRender: true,
        skipNotify: true
      });
      if (created) {
        newIds.push(created.id);
      }
    }
    if (pasteSkipped > 0) {
      this.showShotStatusBanner?.(`<span style="color:#f59e0b;font-weight:bold;">${pasteSkipped} 个主轨片段没有粘贴：原位粘贴会和同一相机主轨上的片段重叠（Imp Cam 轨道可以直接复制粘贴）</span>`, 3400);
    }
    if (newIds.length > 0) {
      this.activeSelectionContext = 'camera_shots';
      this.selectedCameraShotIds = newIds;
      this.selectedCameraShotId = newIds[newIds.length - 1];
      this.renderCameraShotsTracks?.();
      this.sceneManager?.render?.();
      this.notifyChange({ immediateUndo: true });
    }
  }

  copySelectedSceneLayers() {
    const selIds = (this.selectedSceneLayerIds && this.selectedSceneLayerIds.size > 0)
      ? Array.from(this.selectedSceneLayerIds)
      : (this.selectedSceneLayerId ? [this.selectedSceneLayerId] : []);
    const selected = (this.sceneLayers || []).filter(l => l && selIds.includes(l.id));
    if (selected.length === 0) return;
    this._copiedSceneLayersClipboard = JSON.parse(JSON.stringify(selected));
    this._copiedCameraShotsClipboard = [];
    this._copiedSceneObjectsClipboard = [];
    this._lastCopiedClipboardType = 'scene_layers';
    this.showShotStatusBanner?.(`<span style="color:#38bdf8;font-weight:bold;">已复制 ${selected.length} 个 Scene Layer 轨道条 (按 Ctrl+V 粘贴)</span>`, 2200);
  }

  pasteCopiedSceneLayers() {
    if (!Array.isArray(this._copiedSceneLayersClipboard) || this._copiedSceneLayersClipboard.length === 0) return;
    if (!Array.isArray(this.sceneLayers)) this.sceneLayers = [];
    const newIds = [];
    for (const src of this._copiedSceneLayersClipboard) {
      const nextNum = this.getNextLayerNumber ? this.getNextLayerNumber() : (this.sceneLayers.length + 1);
      const newLayerId = `layer_${Date.now()}_${nextNum}_${Math.floor(Math.random() * 1000)}`;
      const clonedObjIds = [];
      if (Array.isArray(src.objectIds)) {
        const srcSet = new Set(src.objectIds);
        const topLevelIds = src.objectIds.filter(oid => {
          let r = this.sceneManager?.sceneObjects?.get(oid);
          while (r && r.parentId) {
            if (srcSet.has(r.parentId)) return false;
            r = this.sceneManager.sceneObjects.get(r.parentId);
          }
          return true;
        });
        for (const oid of topLevelIds) {
          const clonedRec = this._cloneSingleSceneObjectById(oid);
          if (clonedRec?.data?.id) clonedObjIds.push(clonedRec.data.id);
        }
      }
      const newLayer = {
        id: newLayerId,
        name: `${src.name || "Layer"}_Copy`,
        enabled: src.enabled !== false,
        solo: false,
        locked: !!src.locked,
        allowSharedObjects: !!src.allowSharedObjects,
        color: src.color || this.getSceneLayerColor?.(this.sceneLayers.length),
        objectIds: clonedObjIds
      };
      this.sceneLayers.push(newLayer);
      newIds.push(newLayerId);
    }
    if (newIds.length > 0) {
      this.activeSelectionContext = 'scene_layers';
      this.selectedSceneLayerIds = new Set(newIds);
      this.selectedSceneLayerId = newIds[newIds.length - 1];
      this.applyAllSceneLayersVisibility?.();
      this.renderSceneLayersTracks?.();
      this.updateOutliner?.();
      this.updateInspector?.();
      this.sceneManager?.render?.();
      this.notifyChange({ immediateUndo: true });
    }
  }

  copySelectedSceneObjects() {
    const ids = new Set();
    if (this.selectedObjectIds && this.selectedObjectIds.size > 0) {
      for (const id of this.selectedObjectIds) {
        if (id && id !== 'grid_default' && this.sceneManager?.sceneObjects?.has(id)) ids.add(id);
      }
    }
    if (ids.size === 0 && this.sceneManager?.selectedObjectId && this.sceneManager.selectedObjectId !== 'grid_default') {
      ids.add(this.sceneManager.selectedObjectId);
    }
    for (const id of [...ids]) if (this.sceneManager.sceneObjects.get(id)?.isModulePart) ids.delete(id);  // code-built, can't be copied
    // Filter out child nodes if their ancestor is also in ids
    const filteredIds = Array.from(ids).filter(id => {
      let r = this.sceneManager.sceneObjects.get(id);
      while (r && r.parentId) {
        if (ids.has(r.parentId)) return false;
        r = this.sceneManager.sceneObjects.get(r.parentId);
      }
      return true;
    });
    if (filteredIds.length === 0) return;
    this._copiedSceneObjectsClipboard = filteredIds;
    this._copiedCameraShotsClipboard = [];
    this._copiedSceneLayersClipboard = [];
    this._lastCopiedClipboardType = 'scene_objects';
    this.showShotStatusBanner?.(`<span style="color:#38bdf8;font-weight:bold;">已复制 ${filteredIds.length} 个场景物体 (按 Ctrl+V 粘贴)</span>`, 2200);
  }

  _cloneSingleSceneObjectById(srcId) {
    const srcRec = srcId ? this.sceneManager?.sceneObjects?.get(srcId) : null;
    if (!srcRec || !srcRec.data || srcId === 'grid_default') return null;
    const d = JSON.parse(JSON.stringify(srcRec.data));
    const offsetPos = Array.isArray(d.pos) ? [d.pos[0] + 0.6, d.pos[1], d.pos[2] + 0.6] : [0.6, 0, 0.6];
    const desiredName = this.sceneManager.getUniqueName(d.name || d.type || 'Object');
    let newRec = null;

    if (srcRec.isProceduralBlockout || d.isProceduralBlockout || d.blockoutType) {
      newRec = this.sceneManager.createBlockoutPreset(d.blockoutType || 'blockout_living_room', {
        ...d,
        id: undefined,
        name: desiredName,
        pos: offsetPos
      });
    } else if (d.type === 'camera_trajectory_curve' && d.bezierTrajectory) {
      const newCurveId = `path_curve_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const btCopy = JSON.parse(JSON.stringify(d.bezierTrajectory));
      btCopy.curveId = newCurveId;
      btCopy.name = desiredName;
      btCopy.pos = offsetPos;
      btCopy.targetObjectId = null;
      btCopy.targetCameraId = null;
      newRec = this.sceneManager.createOrUpdateBezierTrajectoryCurve(newCurveId, btCopy);
    } else if (d.type === 'cube') {
      newRec = this.sceneManager.createCube({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'sphere') {
      newRec = this.sceneManager.createSphere({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'cylinder') {
      newRec = this.sceneManager.createCylinder({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'triangle') {
      newRec = this.sceneManager.createTriangle({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'plane') {
      newRec = this.sceneManager.createPlane({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'null') {
      newRec = this.sceneManager.createNullObject({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'light') {
      newRec = this.sceneManager.createLight({ ...d, id: undefined, name: desiredName, pos: offsetPos });
    } else if (d.type === 'camera' || d.type === 'camera_ref') {
      newRec = this.sceneManager.createDirectorCamera({ ...d, id: undefined, name: desiredName, pos: offsetPos });
      if (newRec?.data?.id) {
        this.ensureDefaultCameraState?.(newRec);
        this.ensureCameraShotTrackForCamera?.(newRec.data.id, { skipRender: true, skipNotify: true });
      }
    } else if (d.modelUrl || d.modelFile) {
      const newModelId = `fbx_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const savedCopy = {
        ...d,
        id: newModelId,
        name: desiredName,
        pos: offsetPos,
        userModifiedTransform: true,
        userEditedWithGizmo: true
      };
      this.load3DModelFromUrl?.(d.modelUrl || `/rt_3d_vp/serve_3d?file=${encodeURIComponent(d.fileName || d.modelFile)}`, d.fileName || desiredName, savedCopy);
      return { data: { id: newModelId } };
    } else if (srcRec.mesh && srcRec.mesh.geometry) {
      const THREE = this.THREE || this.sceneManager.THREE;
      const newMeshId = `mesh_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const clonedGeo = srcRec.mesh.geometry.clone();
      const clonedMat = srcRec.mesh.material?.clone ? srcRec.mesh.material.clone() : new THREE.MeshStandardMaterial({ color: d.color || '#38bdf8' });
      const clonedMesh = new THREE.Mesh(clonedGeo, clonedMat);
      clonedMesh.name = desiredName;
      clonedMesh.castShadow = true;
      clonedMesh.receiveShadow = true;
      clonedMesh.position.set(offsetPos[0], offsetPos[1], offsetPos[2]);
      clonedMesh.rotation.copy(srcRec.mesh.rotation);
      clonedMesh.scale.copy(srcRec.mesh.scale);
      clonedMesh.userData = { id: newMeshId, type: d.type || 'custom_mesh' };
      this.sceneManager.scene.add(clonedMesh);
      newRec = {
        data: {
          ...d,
          id: newMeshId,
          name: desiredName,
          parentId: null,
          pos: offsetPos
        },
        mesh: clonedMesh
      };
      this.sceneManager.sceneObjects.set(newMeshId, newRec);
    }

    if (newRec && newRec.data) {
      if (d.keyframes) {
        newRec.data.keyframes = JSON.parse(JSON.stringify(d.keyframes));
      }
      if (d.color && d.type !== 'camera' && d.type !== 'light') {
        this.sceneManager.setObjectColor?.(newRec.data.id, d.color, true);
      }
    }
    return newRec;
  }

  pasteCopiedSceneObjects() {
    if (!Array.isArray(this._copiedSceneObjectsClipboard) || this._copiedSceneObjectsClipboard.length === 0) return;
    const newIds = [];
    for (const srcId of this._copiedSceneObjectsClipboard) {
      const created = this._cloneSingleSceneObjectById(srcId);
      if (created?.data?.id && this.sceneManager.sceneObjects.has(created.data.id)) {
        newIds.push(created.data.id);
      }
    }
    if (newIds.length > 0) {
      this.selectedObjectIds = new Set(newIds);
      const lastId = newIds[newIds.length - 1];
      this.gizmoManager?.attachToObject?.(lastId);
    this.ensureAllSceneObjectsAssignedToLayers?.();
      this.renderSceneLayersTracks?.();
      this.renderCameraShotsTracks?.();
      this.updateOutliner?.();
      this.updateInspector?.();
      this.sceneManager?.render?.();
      this.notifyChange({ immediateUndo: true });
    }
  }

  deleteSelectedObjectAndCleanup(targetId, options = {}) {
    if (!targetId) return false;
    const rec = this.sceneManager.sceneObjects.get(targetId);
    if (!rec) return false;
    // 0.8.7: a scene module part belongs to the module's code: "delete" hides it (an override, saved with the module)
    if (rec.isModulePart) {
      this.sceneModules?.setPartOverride(targetId, { visible: false });
      if (!options.skipNotify) this.notifyChange?.({ immediateUndo: true });
      this.updateInspector?.();
      return true;
    }

    // If user deletes a Path Curve / trajectory curve directly, clean up its target and remove the curve
    if (rec.data?.type === 'camera_trajectory_curve') {
      const tId = rec.data.targetObjectId || rec.data.targetCameraId || null;
      const tRec = tId ? this.sceneManager.sceneObjects.get(tId) : null;
      if (tRec && (tRec.data?.type === 'camera' || tRec.data?.type === 'camera_ref')) {
        this.restoreCameraToBasePose(tId);
        this.sceneManager.removeBezierTrajectoryCurve(targetId);
        this.updateOutliner();
        this.updateInspector();
        this.sceneManager.render();
        this.notifyChange({ immediateUndo: true });
      } else {
        if (tRec && tRec.data) {
          delete tRec.data.pathCurveId;
          delete tRec.data.bezierTrajectory;
          if (tRec.data.keyframes) {
            delete tRec.data.keyframes.position;
            delete tRec.data.keyframes.rotation;
          }
        }
        this.sceneManager.removeBezierTrajectoryCurve(targetId);
        this.updateOutliner();
        this.updateInspector();
        this.sceneManager.render();
        this.notifyChange({ immediateUndo: true });
      }
      return true;
    }
    if (rec.data?.type === 'trajectory_control_point' && rec.data.parentId) {
      this.deleteControlPointOnBezierCurve(rec.data.parentId, rec.data.cpIndex ?? 0);
      return true;
    }
    if (rec.data?.type === 'trajectory_tangent_handle' && rec.data.cpId) {
      const cpRec = this.sceneManager.sceneObjects.get(rec.data.cpId);
      if (cpRec && cpRec.data) {
        cpRec.data.autoSmoothHandles = true;
        this.onTrajectoryCurveOrPointTransformed(rec.data.cpId, true);
        this.gizmoManager.attachToObject(rec.data.cpId);
      }
      return true;
    }

    let deletedChildRootId = null;
    let deletedChildNamesSnapshot = null;
    if (rec.parentId) {
      let rootRec = rec;
      while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
        rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
      }
      if (rootRec && rootRec !== rec && rootRec.isFbxImported && rootRec.data) {
        if (!Array.isArray(rootRec.data.deletedChildNames)) rootRec.data.deletedChildNames = [];
        if (rec.data?.id && !rootRec.data.deletedChildNames.includes(rec.data.id)) {
          rootRec.data.deletedChildNames.push(rec.data.id);
        }
        if (rec.data?.name && !rootRec.data.deletedChildNames.includes(rec.data.name)) {
          rootRec.data.deletedChildNames.push(rec.data.name);
        }
        deletedChildRootId = rootRec.data.id;
        deletedChildNamesSnapshot = [...rootRec.data.deletedChildNames];
      }
    }
    const isCam = (rec.data?.type === 'camera' || rec.data?.type === 'camera_ref');
    const isFromCamIn = !!(
      rec.isFromCameraIn ||
      rec.data?.isFromCameraIn ||
      String(targetId).startsWith('cam_in_') ||
      targetId === 'camera_in_director_cam'
    );

    const isUpstreamOrChildEntity = !!(
      rec.isFromSceneIn ||
      rec.data?.isFromSceneIn ||
      String(targetId).startsWith('up_cam_') ||
      deletedChildRootId
    );
    if (isUpstreamOrChildEntity) {
      this.recordLocalOverride("__deleted__", {
        id: targetId,
        name: rec.data?.name,
        rootId: deletedChildRootId,
        deletedChildNames: deletedChildNamesSnapshot
      });
    } else {
      this._purgeStaleEntityLedgerState(targetId);
    }
    if (isCam) {
      // 0.8.6: a deleted camera takes its own shots with it (upstream stage_in shots stay). They used to be kept as
      // hidden `_staleDeletedCamera` placeholders for a camera re-created under the same id, but that flag was never
      // saved: after a reload they came back as ordinary shots of a missing camera. Undo restores the scene snapshot.
      const ownShotIds = (this.cameraShots || []).filter(s => s && !s.isFromStageIn && s.cameraId === targetId).map(s => s.id);
      for (const sid of ownShotIds) this.removeCameraShotTrack?.(sid, { force: true, silent: true });
    }
    const deleted = this.sceneManager.deleteObject(targetId);
    if (!deleted) return false;

    if (this._savedCamerasById) {
      this._savedCamerasById.delete(targetId);
    }

    if (isCam) {
      if (targetId === 'director_cam_1') {
        this._defaultCamDeleted = true;
      }
      if (isFromCamIn) {
        this._cameraInSnapshotDeleted = true;
        const hasOtherCamIn = Array.from(this.sceneManager.sceneObjects.values()).some(
          r => r && (r.data?.type === 'camera' || r.data?.type === 'camera_ref') && (r.isFromCameraIn || r.data?.isFromCameraIn || String(r.data?.id).startsWith('cam_in_'))
        );
        if (!hasOtherCamIn) {
          const nullIds = [];
          for (const [nid, nrec] of this.sceneManager.sceneObjects.entries()) {
            if (nrec && nrec.data?.type === 'null' && (nrec.isFromCameraIn || nrec.data?.isFromCameraIn || String(nid).startsWith('null_'))) {
              nullIds.push(nid);
            }
          }
          for (const nid of nullIds) {
            this.sceneManager.deleteObject(nid);
          }
        }
      }

      if (this.curveEditor) {
        if (Array.isArray(this.curveEditor.tabs)) {
          this.curveEditor.tabs = this.curveEditor.tabs.filter(t => t.id !== targetId || t.isDefaultStageTab);
        } else if (this.curveEditor.tabs && this.curveEditor.tabs.delete) {
          this.curveEditor.tabs.delete(targetId);
        }
        if (Array.isArray(this.curveEditor.openTabs)) {
          this.curveEditor.openTabs = this.curveEditor.openTabs.filter(t => t !== targetId);
        }
      }

      const remainingCams = this.sceneManager.getCameras();
      if (remainingCams.length > 0) {
        const fallbackCamId = this.sceneManager.sceneObjects.has('director_cam_1')
          ? 'director_cam_1'
          : (this.sceneManager.activeCameraId && this.sceneManager.sceneObjects.has(this.sceneManager.activeCameraId)
              ? this.sceneManager.activeCameraId
              : remainingCams[0].data.id);
        this.setActiveCamera(fallbackCamId, true);
        this.gizmoManager.attachToObject(fallbackCamId);
      } else {
        this.sceneManager.activeCameraId = null;
        this.gizmoManager.detach();
        if (this.sceneManager.paneViews) {
          for (let i = 0; i < this.sceneManager.paneViews.length; i++) {
            if (this.sceneManager.paneViews[i] === 'director') {
              this.sceneManager.paneViews[i] = 'orbit';
            }
          }
        }
        this.setCameraViewMode('orbit');
        this.syncViewportLayoutUI();
        this.updateDirectorHudOverlay();
      }
      if (this.curveEditor) {
        this.curveEditor.ensureCameraTab();
      }
    }

    // Remove deleted object from any Scene Layers track bars
    if (Array.isArray(this.sceneLayers)) {
      for (const layer of this.sceneLayers) {
        if (layer && Array.isArray(layer.objectIds)) {
          layer.objectIds = layer.objectIds.filter(oid => oid !== targetId && !String(oid).startsWith(targetId + '/') && this._layerMemberAlive(oid));
        }
      }
    }
    if (isCam) this.renderCameraShotsTracks?.();  // its shots went with it

    if (!options?.skipNotify) {
      this.renderSceneLayersTracks?.();
      this.updateOutliner();
      this.updateInspector();
      if (this.curveEditor) {
        this.curveEditor.renderTabs?.();
        this.curveEditor.draw();
      }
      this.needsFrameEvaluation = true;
      this.notifyChange({ immediateUndo: true });
    }
    return true;
  }

  /**
   * 0.8.4: binary frame caches of imported Three.js models (rt_vp/threejs_import.py, `userData.rtFrameCache`): values
   * sampled every frame of the source that an AnimationClip cannot bind — InstancedMesh instanceMatrix / instanceColor
   * / count, texture offset / repeat / rotation, ShaderMaterial uniforms, the model's own visibility. Channel-major
   * Float32 data: channel c, sample i at c.offset + i * c.size. `frame` may be fractional (motion-blur sub-frames):
   * numbers are interpolated linearly, visibility / count take the nearest sample.
   */
  applyFrameCaches(frame) {
    for (const [, rec] of this.sceneManager.sceneObjects.entries()) {
      const root = rec?.mesh;
      const fc = root && !rec.parentId ? root.__rtFrameCache : null;
      if (!fc) continue;
      const { meta, data } = fc;
      const n = Math.max(1, meta.n | 0);
      const t = Number(frame) || 0, fr = meta.frames;
      let x;
      if (Array.isArray(fr) && fr.length === n && n > 1) {   // the sampled frame numbers (a step may leave the last one short)
        if (t <= fr[0]) x = 0;
        else if (t >= fr[n - 1]) x = n - 1;
        else {
          let lo = 0, hi = n - 1;
          while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fr[mid] <= t) lo = mid; else hi = mid; }
          x = lo + (t - fr[lo]) / ((fr[hi] - fr[lo]) || 1);
        }
      } else {
        x = Math.max(0, Math.min(n - 1, (t - (meta.f0 || 0)) / (meta.step || 1)));
      }
      const i0 = Math.floor(x), i1 = Math.min(n - 1, i0 + 1), a = x - i0;
      const near = a < 0.5 ? i0 : i1;
      for (const ch of meta.channels) {
        if (ch._node === undefined) {
          ch._node = ch.node === root.uuid ? root : (root.getObjectByProperty('uuid', ch.node) || null);
        }
        const node = ch._node;
        if (!node) continue;
        const s = ch.size | 0, o = ch.offset | 0;
        const p0 = o + i0 * s, p1 = o + i1 * s;
        if (ch.path === 'visible') { node.visible = data[o + near * s] > 0.5; continue; }
        if (ch.path === 'count') { node.count = Math.round(data[o + near * s]); continue; }
        if (ch.path === 'instanceMatrix' || ch.path === 'instanceColor') {
          const attr = node[ch.path];
          if (!attr || !attr.array) continue;
          const arr = attr.array, m = Math.min(s, arr.length);
          if (a === 0 || i0 === i1) arr.set(data.subarray(p0, p0 + m));
          else for (let k = 0; k < m; k++) arr[k] = data[p0 + k] + (data[p1 + k] - data[p0 + k]) * a;
          attr.needsUpdate = true;
          node.boundingSphere = null;
          node.boundingBox = null;
          continue;
        }
        // a property path below the node: "material.alphaMap.offset", "material.uniforms.uTime.value", ...
        if (ch._key === undefined) {
          const parts = ch.path.split('.');
          let obj = node;
          for (let k = 0; obj && k < parts.length - 1; k++) obj = obj[parts[k]];
          ch._owner = obj || null;
          ch._key = parts[parts.length - 1];
        }
        const owner = ch._owner;
        if (!owner) continue;
        const vals = ch._vals || (ch._vals = new Array(s));
        for (let k = 0; k < s; k++) vals[k] = data[p0 + k] + (data[p1 + k] - data[p0 + k]) * a;
        const target = owner[ch._key];
        if (target && typeof target.fromArray === 'function') target.fromArray(vals);
        else if (s === 1) owner[ch._key] = vals[0];
      }
    }
  }

  updateModelAnimations(frame, skipCameras = false) {
    // 0.8.7: the stage clock — scene modules' update(ctx) and TSL `time` (three_compat NodeFrame patch) read exactly this frame
    const T3 = this.THREE || window.THREE;
    if (T3) { const t = frame / (this.engine.fps || 30), prev = T3.__rtClock; T3.__rtClock = { t, dt: prev ? Math.max(0, t - prev.t) : 0 }; T3.__rtFrames = (T3.__rtFrames || 0) + 1; }
    this.sceneModules?.setFrame(frame);
    this.particles?.setFrame(frame);  // 0.8.5 particles (deterministic: frame N looks the same however it is reached)
    const hasMixers = !!(this.animationMixers && this.animationMixers.length > 0);
    const fps = this.engine.fps || 30;
    const curTime = frame / fps;

    const activeDraggingId = (!skipCameras && this.gizmoManager?.isTransforming) ? this.sceneManager.selectedObjectId : null;
    const isDirectorMouseNav = (!skipCameras && this.sceneManager.activeCameraMode === 'director' && this.sceneManager.cameraController?.isNavigating?.());
    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';

    // Protect any object/camera currently being dragged or holding an unrecorded mouse adjustment from being overwritten by mixer.setTime!
    const protectedSnapshots = new Map();
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.mesh) continue;
      const isPausedUnrecorded = (!skipCameras && !this.engine.isPlaying && rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose);
      const isBeingNavigated = (id === activeDraggingId) || (isDirectorMouseNav && id === activeCamId);
      if (isPausedUnrecorded || isBeingNavigated) {
        protectedSnapshots.set(id, {
          pos: [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z],
          rot: [rec.mesh.rotation.x, rec.mesh.rotation.y, rec.mesh.rotation.z, rec.mesh.rotation.order || 'YXZ'],
          quat: [rec.mesh.quaternion.x, rec.mesh.quaternion.y, rec.mesh.quaternion.z, rec.mesh.quaternion.w],
          scale: [rec.mesh.scale.x, rec.mesh.scale.y, rec.mesh.scale.z]
        });
      }
    }

    for (const mixer of (hasMixers ? this.animationMixers : [])) {
      const rec = mixer._ownerRecord;
      if (rec && rec.isBakedStaticPose && rec.bakedBoneRotations) {
        this.applySavedBoneRotations(rec);
        continue;
      }
      if (rec && rec.freezeFirstFrame) {
        mixer.setTime(0);
        if (rec.bakedBoneRotations) this.applySavedBoneRotations(rec);
        continue;
      }

      const curClipIdx = rec ? (rec.activeClipIndex || 0) : 0;
      const clip = (rec && rec.clips) ? rec.clips[curClipIdx] : null;
      const duration = (clip && clip.duration > 0) ? clip.duration : 1.0;
      const speed = (rec && rec.animSpeed !== undefined) ? rec.animSpeed : 1.0;

      let sampleTime = 0;
      if (speed === 0) {
        sampleTime = 0;
      } else if (speed > 0) {
        sampleTime = (curTime * speed) % duration;
      } else {
        // speed < 0: Reverse playback (负值倒放)
        const absSpeed = Math.abs(speed);
        const elapsed = (curTime * absSpeed) % duration;
        sampleTime = duration - elapsed;
        if (sampleTime >= duration) sampleTime = 0;
      }

      mixer.setTime(sampleTime);
    }

    for (const [id, snap] of protectedSnapshots.entries()) {
      const rec = this.sceneManager.sceneObjects.get(id);
      if (rec && rec.mesh) {
        rec.mesh.position.set(snap.pos[0], snap.pos[1], snap.pos[2]);
        rec.mesh.rotation.order = snap.rot[3];
        rec.mesh.rotation.set(snap.rot[0], snap.rot[1], snap.rot[2], snap.rot[3]);
        rec.mesh.quaternion.set(snap.quat[0], snap.quat[1], snap.quat[2], snap.quat[3]);
        rec.mesh.scale.set(snap.scale[0], snap.scale[1], snap.scale[2]);
        rec.mesh.updateMatrixWorld(true);
      }
    }

    this.applyFrameCaches(frame);

    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (rec.isFbxImported && rec.mesh) {
        if (rec.data?.type === 'camera' || rec.data?.type === 'camera_ref') {
          if (skipCameras) continue;
          const isPausedUnrecorded = (!this.engine.isPlaying && rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose);
          const isBeingNavigated = (id === activeDraggingId) || (isDirectorMouseNav && id === activeCamId);
          if (isPausedUnrecorded || isBeingNavigated) {
            if (isPausedUnrecorded && !isBeingNavigated) {
              const rOrd = rec.data.rotationOrder || rec.mesh.rotation.order || 'XYZ';
              rec.mesh.position.set(rec._unrecordedPose.pos[0], rec._unrecordedPose.pos[1], rec._unrecordedPose.pos[2]);
              rec.mesh.rotation.order = rOrd;
              rec.mesh.rotation.set(
                rec._unrecordedPose.rot[0] * Math.PI / 180,
                rec._unrecordedPose.rot[1] * Math.PI / 180,
                rec._unrecordedPose.rot[2] * Math.PI / 180,
                rOrd
              );
              if (Array.isArray(rec._unrecordedPose.scale)) {
                rec.mesh.scale.set(rec._unrecordedPose.scale[0] || 1, rec._unrecordedPose.scale[1] || 1, rec._unrecordedPose.scale[2] || 1);
              }
              rec.mesh.updateMatrixWorld(true);
            }
          } else {
            rec.mesh.rotation.setFromQuaternion(rec.mesh.quaternion, rec.mesh.rotation.order || 'XYZ');
            const kfs = rec.data.keyframes;
            const hasCompKeys = (kfs?.position && kfs.position.length > 0) || (kfs?.rotation && kfs.rotation.length > 0) || (rec.data.denseCurves && rec.data.denseCurves.position_x?.length > 0);
            if (hasCompKeys) {
              const state = this.engine.evaluateObject(rec.data, frame);
              this.sceneManager.updateObjectTransform(id, state);
            } else if (!this.hasOriginalAnimation(rec)) {
              const stacked = this.getStackedBasePose(rec);
              const rOrd = rec.data.rotationOrder || rec.mesh.rotation.order || 'XYZ';
              rec.mesh.position.set(stacked.pos[0], stacked.pos[1], stacked.pos[2]);
              rec.mesh.rotation.order = rOrd;
              rec.mesh.rotation.set(
                stacked.rot[0] * Math.PI / 180,
                stacked.rot[1] * Math.PI / 180,
                stacked.rot[2] * Math.PI / 180,
                rOrd
              );
              rec.mesh.updateMatrixWorld(true);
            }
          }
          if (rec.data.userFov !== undefined && (!rec.data.keyframes?.fov || !this.hasTrackVariation(rec.data.keyframes.fov, 0.01))) {
            rec.mesh.fov = rec.data.userFov;
            rec.data.fov = rec.data.userFov;
            rec.mesh.updateProjectionMatrix();
          }
        } else if (id !== activeDraggingId && rec.data?.type !== 'bone' && !rec.mesh?.isBone) {
          const kfs = rec.data?.keyframes;
          const isActionClipCurveOnly = !!(rec._boundActionClipEdit && !rec.data?.pathCurveId && !rec.data?.userEditedWithGizmo);
          const hasNodeKeys = !isActionClipCurveOnly && kfs && Object.values(kfs).some(arr => Array.isArray(arr) && arr.length > 0);
          const hasManualOverride = rec.isDrivenByClip
            ? !!rec.data?.userEditedWithGizmo
            : !!(rec.data?.userEditedWithGizmo || rec.data?.userModifiedTransform || rec.data?.userTransformedGroup);
          if (hasNodeKeys) {
            const state = this.engine.evaluateObject(rec.data, frame);
            this.sceneManager.updateObjectTransform(id, state);
          } else if (hasManualOverride) {
            if (Array.isArray(rec.data.pos)) {
              rec.mesh.position.set(rec.data.pos[0], rec.data.pos[1], rec.data.pos[2]);
            }
            if (Array.isArray(rec.data.rot)) {
              const rOrd = rec.data.rotationOrder || rec.mesh.rotation.order || 'XYZ';
              rec.mesh.rotation.order = rOrd;
              rec.mesh.rotation.set(
                rec.data.rot[0] * Math.PI / 180,
                rec.data.rot[1] * Math.PI / 180,
                rec.data.rot[2] * Math.PI / 180,
                rOrd
              );
            }
            if (Array.isArray(rec.data.scale)) {
              rec.mesh.scale.set(rec.data.scale[0], rec.data.scale[1], rec.data.scale[2]);
            }
            rec.mesh.updateMatrixWorld(true);
          } else {
            rec.mesh.rotation.setFromQuaternion(rec.mesh.quaternion, rec.mesh.rotation.order || 'XYZ');
            rec.data.pos = [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z];
            rec.data.rot = [rec.mesh.rotation.x * 180 / Math.PI, rec.mesh.rotation.y * 180 / Math.PI, rec.mesh.rotation.z * 180 / Math.PI];
          }
        }
        if (rec.helper) rec.helper.update();
      }
    }
  }

  startAnimationLoop() {
    let lastTime = performance.now();
    this._rtFrameAccumulator = 0;

    // 0.9: draw on demand. Input, edits, playback and async loads ask for frames (sceneManager.requestRender); with
    // nothing changing the loop does no work at all.
    const sm0 = this.sceneManager;
    const wake = () => sm0.requestRender();
    ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'keyup', 'resize', 'message'].forEach(ev =>
      window.addEventListener(ev, wake, { capture: true, passive: true }));
    const THREE0 = this.THREE || window.THREE;
    const lm = THREE0?.DefaultLoadingManager;  // textures and models loaded without their own manager
    if (lm && !lm._rtWake) {
      const itemEnd = lm.itemEnd.bind(lm);
      lm.itemEnd = (url) => { itemEnd(url); wake(); };
      lm._rtWake = true;
    }
    let wasPending = false;

    const loop = (time) => {
      requestAnimationFrame(loop);
      if (this._isRenderingShotsOutOffscreen) return;

      const pending = this._hasPendingAsyncWork();
      if (wasPending && !pending) sm0.requestRender();  // a load landed
      wasPending = pending;
      if (!this.engine.isPlaying && !pending && !this.gizmoManager?.isTransforming
          && !sm0.cameraController?.isNavigating?.() && performance.now() > (sm0._renderUntil || 0)) {
        lastTime = time;
        this._rtFrameAccumulator = 0;
        return;
      }

      const rawDelta = Math.max(0, (time - lastTime) / 1000);
      const delta = Math.min(rawDelta, 0.25);
      lastTime = time;

      if (this.engine.isPlaying) {
        if (this.realtimePlayback !== false) {
          const fps = Math.max(1, Number(this.engine.fps) || 24);
          const frameInterval = 1.0 / fps;
          this._rtFrameAccumulator = (this._rtFrameAccumulator || 0) + delta;
          if (this._rtFrameAccumulator >= frameInterval) {
            const steps = Math.max(1, Math.floor(this._rtFrameAccumulator / frameInterval));
            this._rtFrameAccumulator -= steps * frameInterval;
            const prevFrame = this.engine.currentFrame;
            this.engine.step(steps);
            if (this.audioSyncPlayback !== false && this.engine.currentFrame < prevFrame) {
              this.notifyParentPlaybackState(true, this.engine.currentFrame, true, false);
            }
            this.needsFrameEvaluation = true;
          }
        } else {
          this._rtFrameAccumulator = 0;
          const prevFrame = this.engine.currentFrame;
          this.engine.step(1);
          if (this.audioSyncPlayback !== false && this.engine.currentFrame < prevFrame) {
            this.notifyParentPlaybackState(true, this.engine.currentFrame, true, false);
          }
          this.needsFrameEvaluation = true;
        }
      } else {
        this._rtFrameAccumulator = 0;
      }
      // the playhead crossed into / out of a shot: the parent starts / stops that shot's audio-curve sound
      if (this.engine.isPlaying && this.audioSyncPlayback !== false
          && this.getActiveHighlightedAudioControlPorts().join('|') !== this._audioActivePortsKey) {
        this.notifyParentPlaybackState(true, this.engine.currentFrame, false, false);
      }
      this.updateModelAnimations(this.engine.currentFrame);

      // Synchronize all cameras: preserve user scale & apply user FOV/Depth overrides
      const activeDraggingCamId = this.gizmoManager.isTransforming ? this.sceneManager.selectedObjectId : null;
      for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
        if (rec.data && (rec.data.type === 'camera' || rec.data.type === 'camera_ref')) {
          const cam = rec.mesh;
          if (cam) {
            // 1. Preserve user or unrecorded camera scale (default [1, 1, 1])
            const isPausedUnrec = (!this.engine.isPlaying && rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose);
            if (isPausedUnrec && Array.isArray(rec._unrecordedPose.scale)) {
              cam.scale.set(rec._unrecordedPose.scale[0] || 1, rec._unrecordedPose.scale[1] || 1, rec._unrecordedPose.scale[2] || 1);
            } else if (id !== activeDraggingCamId) {
              const sc = (Array.isArray(rec.data.scale) && rec.data.scale.length >= 3) ? rec.data.scale : [1, 1, 1];
              cam.scale.set(sc[0] || 1, sc[1] || 1, sc[2] || 1);
            }

            // 2. Apply user-controlled FOV and Far (depth), while preserving animated FOV keyframes (e.g. Hitchcock Dolly Zoom)
            const hasAnimatedFov = rec.data.keyframes?.fov && rec.data.keyframes.fov.length > 0;
            if (!hasAnimatedFov && rec.data.userFov !== undefined) {
              cam.fov = rec.data.userFov;
            } else if (!cam.fov || cam.fov < 10 || cam.fov > 120) {
              cam.fov = 50;
            }

            if (rec.data.userFar !== undefined) {
              cam.far = Math.max(0.51, Math.min(10000, rec.data.userFar));
            } else if (rec.data.far !== undefined) {
              cam.far = Math.max(0.51, Math.min(10000, rec.data.far));
            } else if (!cam.far || cam.far < 0.51 || cam.far > 10000) {
              cam.far = 100;
            }

            cam.near = 0.05;
            cam.aspect = this.sceneManager.targetAspect || (16 / 9);
            cam.updateProjectionMatrix();

            if (rec.helper) {
              rec.helper.update();
            }
          }
        }
      }

      const activeDraggingId = this.gizmoManager.isTransforming ? this.sceneManager.selectedObjectId : null;
      const isDirectorMouseNav = (this.sceneManager.activeCameraMode === 'director' && this.sceneManager.cameraController?.isNavigating());
      const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';
      // FBX-imported objects and cameras were posed for this frame by updateModelAnimations above (the same code the
      // offscreen renders use)

      if (this.engine.isPlaying || this.needsFrameEvaluation) {
        this.needsFrameEvaluation = false;
        for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
          if (id === activeDraggingId) continue;
          if (isDirectorMouseNav && id === activeCamId) continue;
          if (!this.engine.isPlaying && rec._hasUnrecordedMouseAdjustment && rec._unrecordedPose) continue;
          if (rec.data?.type === 'camera_trajectory_curve' || rec.data?.type === 'trajectory_control_point' || rec.data?.type === 'trajectory_tangent_handle') continue;
          if (!this.engine.isPlaying && rec._editingCurveInOwnView && this.gizmoManager?.isTransforming) continue;
          if (rec.isFbxImported && rec.data?.type !== 'camera') continue;
          if (rec._boundActionClipEdit && !rec.data?.pathCurveId && !rec.data?.userEditedWithGizmo) continue;
          const kfs = rec.data?.keyframes;
          const hasKeys = kfs && Object.values(kfs).some(arr => Array.isArray(arr) && arr.length > 0);
          const dc = rec.data?.denseCurves;
          const hasDense = dc && Object.values(dc).some(arr => Array.isArray(arr) && arr.length > 0);
          if (rec.data?.type === 'camera' && !hasKeys && !hasDense) continue;
          const state = this.engine.evaluateObject(rec.data, this.engine.currentFrame);
          this.sceneManager.updateObjectTransform(id, state);
        }
      }

      this.evaluateLiveCameraDirecting();
      if (this.gizmoManager?.attachedObject && !this.gizmoManager.isTransforming) {
        this.gizmoManager.update();
      }
      this.updateDirectorHudOverlay();
      this.sceneManager.renderNow();
      this.syncViewportFxNote();
    };

    requestAnimationFrame(loop);
  }

  /** 0.9: something still loading that the viewport must show when it lands (the loop draws while this is true). */
  _hasPendingAsyncWork() {
    if ((this._pendingModelLoads?.size || 0) + (this._loadingUrls?.size || 0) > 0 || this._environmentPending) return true;
    if (this.particles?.pending?.size) return true;
    for (const e of (this.sceneModules?.entries?.values() || [])) if (!e.ready && !e.error) return true;
    for (const rec of this.sceneManager.sceneObjects.values()) if (rec._splatBuild) return true;
    return false;
  }

  initDualViewportLayoutEvents() {
    const btnSingle = document.getElementById('btn-layout-single');
    const btnSplitH = document.getElementById('btn-layout-split-h');
    const btnTri = document.getElementById('btn-layout-tri');
    const btnQuad = document.getElementById('btn-layout-quad');
    const btnClose = document.getElementById('btn-layout-close');

    if (btnSingle) btnSingle.onclick = () => this.setViewportLayout('single', true);
    // 0.8.2: one two-pane button: left / right, click again for top / bottom, and back
    if (btnSplitH) btnSplitH.onclick = () => this.setViewportLayout(this.sceneManager.viewportLayout === 'split-h' ? 'split-v' : 'split-h', true);
    if (btnTri) btnTri.onclick = () => this.setViewportLayout('tri', true);
    if (btnQuad) btnQuad.onclick = () => this.setViewportLayout('quad', true);
    if (btnClose) btnClose.onclick = () => this.setViewportLayout('close', true);

    const bindPaneSelect = (paneIdx, elId, fallbackView) => {
      const sel = document.getElementById(elId);
      if (!sel) return;
      sel.onchange = (e) => {
        let val = e.target.value || fallbackView;
        this.sceneManager.activePaneIndex = paneIdx;  // before setActiveCamera below, which rebinds the active pane
        if (!this.sceneManager.paneCameraIds) this.sceneManager.paneCameraIds = [null, null, null, null];
        if (!this.sceneManager.paneShotNames) this.sceneManager.paneShotNames = [null, null, null, null];
        if (!this.sceneManager.paneShotIds) this.sceneManager.paneShotIds = [null, null, null, null];
        if (val.startsWith('director:')) {
          const pickedCamId = val.slice(9);
          this.sceneManager.paneCameraIds[paneIdx] = pickedCamId;
          this.sceneManager.paneShotNames[paneIdx] = null;
          this.sceneManager.paneShotIds[paneIdx] = null;
          val = 'director';
          if (this.sceneManager.sceneObjects.has(pickedCamId)) {
            this.setActiveCamera(pickedCamId, true);
          }
        } else if (val === 'director') {
          if (this.sceneManager.getCameras().length === 0) {
            val = 'orbit';
            e.target.value = 'orbit';
          } else if (!this.sceneManager.paneCameraIds[paneIdx]) {
            this.sceneManager.paneCameraIds[paneIdx] = this.sceneManager.activeCameraId || this.sceneManager.getCameras()[0]?.data?.id || null;
          }
        } else {
          this.sceneManager.paneShotNames[paneIdx] = null;
          this.sceneManager.paneShotIds[paneIdx] = null;
        }
        this.sceneManager.paneViews[paneIdx] = val;
        this.sceneManager.activePaneIndex = paneIdx;
        this.sceneManager.activeCameraMode = (val === 'director') ? 'director' : 'orbit';
        this.syncViewportLayoutUI();
        this.updateDirectorHudOverlay();
        this.sceneManager.render();
        this.notifyChange();
      };
    };

    bindPaneSelect(0, 'pane1-view-select', 'top');
    bindPaneSelect(1, 'pane2-view-select', 'director');
    bindPaneSelect(2, 'pane3-view-select', 'left');
    bindPaneSelect(3, 'pane4-view-select', 'front');

    const bindPanePassSelect = (paneIdx, elId) => {
      const sel = document.getElementById(elId);
      if (!sel) return;
      sel.onchange = (e) => {
        if (!Array.isArray(this.sceneManager.panePassModes)) {
          this.sceneManager.panePassModes = ['shaded', 'shaded', 'shaded', 'shaded'];
        }
        this.sceneManager.panePassModes[paneIdx] = e.target.value || 'shaded';
        this.sceneManager.render();
        this.notifyChange();
      };
    };
    bindPanePassSelect(0, 'pane1-pass-select');
    bindPanePassSelect(1, 'pane2-pass-select');
    bindPanePassSelect(2, 'pane3-pass-select');
    bindPanePassSelect(3, 'pane4-pass-select');

    const splitter = document.getElementById('viewport-splitter-bar');
    const splitterV = document.getElementById('viewport-splitter-bar-v');
    const aspectFrame = document.getElementById('aspect-frame');
    if (splitter && aspectFrame) {
      let isDraggingSplit = false;
      let isDraggingSplitV = false;
      splitter.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        isDraggingSplit = true;
        splitter.classList.add('dragging');
      });
      if (splitterV) {
        splitterV.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          isDraggingSplitV = true;
          splitterV.classList.add('dragging');
        });
      }
      window.addEventListener('pointermove', (e) => {
        if (!isDraggingSplit && !isDraggingSplitV) return;
        const rect = aspectFrame.getBoundingClientRect();
        if (isDraggingSplit) {
          if (['split-h', 'quad', 'tri'].includes(this.sceneManager.viewportLayout)) {
            const ratio = (e.clientX - rect.left) / Math.max(100, rect.width);
            this.sceneManager.splitRatio = Math.max(0.15, Math.min(0.85, ratio));
          } else if (this.sceneManager.viewportLayout === 'split-v') {
            const ratio = (e.clientY - rect.top) / Math.max(80, rect.height);
            this.sceneManager.splitRatio = Math.max(0.15, Math.min(0.85, ratio));
          }
        }
        if (isDraggingSplitV && (this.sceneManager.viewportLayout === 'quad' || this.sceneManager.viewportLayout === 'tri')) {
          const ratioV = (e.clientY - rect.top) / Math.max(80, rect.height);
          this.sceneManager.splitRatioV = Math.max(0.15, Math.min(0.85, ratioV));
        }
        this.syncViewportLayoutUI();
        this.sceneManager.render();
      });
      window.addEventListener('pointerup', () => {
        if (isDraggingSplit || isDraggingSplitV) {
          isDraggingSplit = false;
          isDraggingSplitV = false;
          splitter.classList.remove('dragging');
          if (splitterV) splitterV.classList.remove('dragging');
          this.notifyChange();
        }
      });
    }

    this.syncViewportLayoutUI();
  }

  setViewportLayout(layout = 'single', isUserAction = true) {
    let valid = ['single', 'split-h', 'split-v', 'tri', 'quad', 'close'].includes(layout) ? layout : 'single';
    const prevLayout = this.sceneManager.viewportLayout || 'single';
    if (prevLayout !== 'close') {
      this._lastNonClosedViewportLayout = prevLayout;
    }
    // Clicking 'C' again when already in 'close' mode toggles the 3D viewport back open
    if (isUserAction && valid === 'close' && prevLayout === 'close') {
      valid = this._lastNonClosedViewportLayout || 'single';
    }
    this.sceneManager.viewportLayout = valid;
    if (!Array.isArray(this.sceneManager.paneViews) || this.sceneManager.paneViews.length < 4) {
      this.sceneManager.paneViews = [
        this.sceneManager.paneViews?.[0] || 'top',
        this.sceneManager.paneViews?.[1] || 'director',
        this.sceneManager.paneViews?.[2] || 'left',
        this.sceneManager.paneViews?.[3] || 'right'
      ];
    }

    if (valid === 'close') {
      if (this.curveEditor) {
        const footer = document.querySelector('footer.timeline-dock');
        if (footer && !this.curveEditor.isCollapsed && footer.clientHeight > 80 && prevLayout !== 'close') {
          this.curveEditor._savedDockHeight = `${footer.clientHeight}px`;
        }
        this.curveEditor.setCollapsed(false);
      }
    } else if (prevLayout === 'close') {
      if (this.curveEditor) {
        this.curveEditor.setCollapsed(false);
      }
    }

    if (isUserAction && valid !== 'close') {
      // Exact default views requested by user:
      // - 4视窗 (quad): 左上=top, 右上=camera (director), 左下=left, 右下=front
      // - 上下划分 (split-v): 上面=top, 下面=front
      // - 左右划分 (split-h): 左边=left, 右面=front
      if (valid === 'single') {
        const hasCams = this.sceneManager.getCameras().length > 0;
        this.sceneManager.paneViews[0] = hasCams ? 'director' : 'orbit';
        this.sceneManager.activePaneIndex = 0;
        this.sceneManager.activeCameraMode = hasCams ? 'director' : 'orbit';
      } else if (valid === 'quad') {
        const hasCams = this.sceneManager.getCameras().length > 0;
        this.sceneManager.paneViews = ['top', hasCams ? 'director' : 'orbit', 'left', 'front'];
      } else if (valid === 'tri') {
        // 三分屏: left half = top, right top = camera, right bottom = orbit
        const hasCams = this.sceneManager.getCameras().length > 0;
        this.sceneManager.paneViews[0] = 'top';
        this.sceneManager.paneViews[1] = hasCams ? 'director' : 'orbit';
        this.sceneManager.paneViews[2] = 'orbit';
        if (hasCams && !this.sceneManager.paneCameraIds?.[1]) {
          if (!this.sceneManager.paneCameraIds) this.sceneManager.paneCameraIds = [null, null, null, null];
          this.sceneManager.paneCameraIds[1] = this.sceneManager.activeCameraId || this.sceneManager.getCameras()[0]?.data?.id || null;
        }
      } else if (valid === 'split-v') {
        this.sceneManager.paneViews[0] = 'top';
        this.sceneManager.paneViews[1] = 'front';
      } else if (valid === 'split-h') {
        this.sceneManager.paneViews[0] = 'left';
        this.sceneManager.paneViews[1] = 'front';
      }
    }
    this.syncViewportLayoutUI();
    if (valid !== 'close') {
      this.updateAspectFrame?.();
      this.sceneManager?.onWindowResize?.();
      this.updateDirectorHudOverlay();
      this.sceneManager.render();
      requestAnimationFrame(() => {
        this.updateAspectFrame?.();
        this.sceneManager?.onWindowResize?.();
        this.sceneManager.render();
      });
    }
    if (isUserAction) {
      this.notifyChange();
    }
  }

  syncViewportLayoutUI() {
    const layout = this.sceneManager.viewportLayout || 'single';
    const isClosed = (layout === 'close');
    const mainWs = document.querySelector('.main-workspace');
    const appContainer = document.getElementById('app-container');
    const footerDock = document.querySelector('footer.timeline-dock');
    const splitterH = document.getElementById('splitter-timeline');
    if (mainWs) mainWs.classList.toggle('viewport-closed', isClosed);
    if (appContainer) appContainer.classList.toggle('viewport-closed', isClosed);
    if (isClosed) {
      if (splitterH) splitterH.style.display = 'none';
      if (footerDock) {
        footerDock.style.flex = '1 1 100%';
        footerDock.style.height = '100%';
        footerDock.style.minHeight = '0px';
      }
      if (this.curveEditor && this.curveEditor.isCollapsed) {
        this.curveEditor.isCollapsed = false;
        this.curveEditor.syncEditorModeVisibility?.();
        this.curveEditor.renderTabs?.();
      }
      requestAnimationFrame(() => {
        if (this.curveEditor) {
          this.curveEditor.resize?.();
          this.curveEditor.draw?.();
        }
        this.renderCameraShotsTracks?.();
      });
    } else if (footerDock && footerDock.style.flex === '1 1 100%') {
      footerDock.style.flex = '';
      const restoreH = this.curveEditor?._savedDockHeight || '220px';
      footerDock.style.height = this.curveEditor?.isCollapsed ? '68px' : restoreH;
      if (splitterH) splitterH.style.display = this.curveEditor?.isCollapsed ? 'none' : '';
    }

    const ratio = this.sceneManager.splitRatio !== undefined ? this.sceneManager.splitRatio : 0.5;
    const ratioV = this.sceneManager.splitRatioV !== undefined ? this.sceneManager.splitRatioV : 0.5;
    const pct = (ratio * 100).toFixed(1) + '%';
    const invPct = ((1 - ratio) * 100).toFixed(1) + '%';
    const pctV = (ratioV * 100).toFixed(1) + '%';

    document.querySelectorAll('.vp-layout-btn').forEach(btn => {
      const on = btn.dataset.layout === layout || (btn.dataset.layout === 'split' && (layout === 'split-h' || layout === 'split-v'));
      btn.classList.toggle('active', on);
    });
    // 0.8.2: the two-pane button shows its current orientation (vertical line = left / right, horizontal = top / bottom)
    const splitLine = document.querySelector('#btn-layout-split-h svg line');
    if (splitLine) {
      const tb = layout === 'split-v';
      splitLine.setAttribute('x1', tb ? '1.5' : '7'); splitLine.setAttribute('y1', tb ? '7' : '2');
      splitLine.setAttribute('x2', tb ? '12.5' : '7'); splitLine.setAttribute('y2', tb ? '7' : '12');
    }

    ['pane1-pass-select', 'pane2-pass-select', 'pane3-pass-select', 'pane4-pass-select'].forEach((id, idx) => {
      const el = document.getElementById(id);
      if (el) {
        const rawMode = this.sceneManager.panePassModes?.[idx];
        el.value = (!rawMode || rawMode === 'global') ? 'shaded' : rawMode;
      }
    });
    const pane1Bar = document.getElementById('pane1-overlay-bar');
    const pane1Badge = document.getElementById('pane1-label-badge');
    const pane1Select = document.getElementById('pane1-view-select');
    const pane2Bar = document.getElementById('pane2-overlay-bar');
    const pane2Select = document.getElementById('pane2-view-select');
    const pane3Bar = document.getElementById('pane3-overlay-bar');
    const pane3Select = document.getElementById('pane3-view-select');
    const pane4Bar = document.getElementById('pane4-overlay-bar');
    const pane4Select = document.getElementById('pane4-view-select');
    const splitter = document.getElementById('viewport-splitter-bar');
    const splitterV = document.getElementById('viewport-splitter-bar-v');

    const allCams = this.sceneManager.getCameras() || [];
    const syncOnePaneSelect = (selEl, paneIdx) => {
      if (!selEl) return;
      const curView = this.sceneManager.paneViews?.[paneIdx] || 'orbit';
      const boundCamId = this.sceneManager.paneCameraIds?.[paneIdx] || this.sceneManager.activeCameraId;
      // Rebuild camera options dynamically so multi-camera scenes show each camera distinctly
      const staticViews = [
        { value: 'orbit', label: 'Orbit (透视自由)' },
        { value: 'top', label: 'Top (顶视图)' },
        { value: 'bottom', label: 'Bottom (底视图)' },
        { value: 'left', label: 'Left (左视图)' },
        { value: 'right', label: 'Right (右视图)' },
        { value: 'front', label: 'Front (前视图)' },
        { value: 'back', label: 'Back (后视图)' }
      ];
      const formatShortCamName = (raw) => {
        if (!raw) return 'Camera';
        return String(raw).replace(/^Director\s+Camera\s*/i, 'Camera').trim();
      };
      selEl.innerHTML = '';
      if (allCams.length === 0) {
        const opt = document.createElement('option');
        opt.value = 'director';
        opt.textContent = 'Camera';
        selEl.appendChild(opt);
      } else if (allCams.length === 1) {
        const cName = formatShortCamName(allCams[0]?.data?.name || 'Camera1');
        const opt = document.createElement('option');
        opt.value = 'director';
        opt.textContent = cName;
        selEl.appendChild(opt);
      } else {
        const shortNameCounts = new Map();
        for (const cRec of allCams) {
          const sn = formatShortCamName(cRec.data?.name || cRec.data?.id);
          shortNameCounts.set(sn, (shortNameCounts.get(sn) || 0) + 1);
        }
        for (const cRec of allCams) {
          const cid = cRec.data.id;
          const sn = formatShortCamName(cRec.data.name || cid);
          const rootInfo = this.sceneManager.getCameraRootObjectInfo ? this.sceneManager.getCameraRootObjectInfo(cRec) : null;
          const cname = (shortNameCounts.get(sn) > 1 && rootInfo?.rootObjectName)
            ? `${rootInfo.rootObjectName}.${sn}`
            : sn;
          const opt = document.createElement('option');
          opt.value = `director:${cid}`;
          opt.textContent = cname;
          selEl.appendChild(opt);
        }
      }
      for (const sv of staticViews) {
        const opt = document.createElement('option');
        opt.value = sv.value;
        opt.textContent = sv.label;
        selEl.appendChild(opt);
      }
      if (curView === 'director') {
        const targetVal = (allCams.length > 1 && boundCamId) ? `director:${boundCamId}` : 'director';
        selEl.value = targetVal;
        if (selEl.value !== targetVal) selEl.value = selEl.options[0]?.value || 'director';
      } else {
        selEl.value = curView;
      }
    };
    syncOnePaneSelect(pane1Select, 0);
    syncOnePaneSelect(pane2Select, 1);
    syncOnePaneSelect(pane3Select, 2);
    syncOnePaneSelect(pane4Select, 3);

    // per layout: [top, right] of each pane's toolbar, then CSS of the two splitters
    const far = `calc(${invPct} + 10px)`, below = (p) => `calc(${p} + 8px)`;
    const vertical = { left: pct, top: '0', bottom: '0', right: 'auto' };
    const horizontal = (top, left) => ({ top, left, right: '0', bottom: 'auto' });
    const spec = {
      single: { bars: [['8px', '10px']] },
      'split-h': { bars: [['8px', far], ['8px', '10px']], v: vertical },
      'split-v': { bars: [['8px', '10px'], [below(pct), '10px']], h: horizontal(pct, '0') },
      tri: { bars: [['8px', far], ['8px', '10px'], [below(pctV), '10px']], v: vertical, h2: horizontal(pctV, pct) },
      quad: { bars: [['8px', far], ['8px', '10px'], [below(pctV), far], [below(pctV), '10px']], v: vertical, h2: horizontal(pctV, '0') }
    }[layout];
    if (!spec) return;
    [pane1Bar, pane2Bar, pane3Bar, pane4Bar].forEach((bar, i) => {
      if (!bar) return;
      const at = spec.bars[i];
      if (at) { bar.style.top = at[0]; bar.style.right = at[1]; }
      if (i > 0) bar.style.display = at ? 'flex' : 'none';
    });
    if (pane1Badge) pane1Badge.style.display = layout === 'single' ? 'none' : 'inline-block';
    const place = (el, css, cls) => {
      if (!el) return;
      el.style.display = css ? 'flex' : 'none';
      if (css) { el.className = `viewport-splitter-bar ${cls}`; Object.assign(el.style, css); }
    };
    place(splitter, spec.v || spec.h, spec.v ? 'split-h' : 'split-v');
    place(splitterV, spec.h2, 'split-v');
  }

  // =========================================================================
  // v0.6.0: INSPECTOR SCENE LAYERS & CAMERA SHOTS TRACK SYSTEM
  // =========================================================================

  initRoleAndPreflightEvents() {}

  applyRoleDOMCleanup(role) {
    this.workspaceRoleMode = 'stage';
    const roleBadge = document.getElementById('workspace-role-badge');
    if (roleBadge) roleBadge.textContent = '🏛️ 3D Stage';
    document.getElementById('inner-preset-toolbar')?.remove();
    document.getElementById('btn-preflight-status')?.remove();
    document.getElementById('preflight-modal')?.remove();
    document.getElementById('btn-add-cam')?.remove();
    document.getElementById('btn-import-3d')?.remove();

    this.initAssetLibrary();

    if (!this._hasRestoredPaneViews) {
      this.setCameraViewMode('orbit');
    } else {
      this.syncViewportLayoutUI();
      this.sceneManager.render();
    }
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab();
      this.curveEditor.setCollapsed(true);
    }
    this.updateOutliner();
  }

  setWorkspaceRoleMode(role = 'director', isUserAction = false) {
    const valid = (role === 'stage') ? 'stage' : 'director';
    if (this.workspaceRoleMode !== valid) {
      this.applyRoleDOMCleanup(valid);
    }
    if (isUserAction) {
      this.notifyChange();
    }
  }

  compileCameraPromptAndPreflight() { return { prompt: '', report: {} }; }

  updatePreflightUI() {}

  computeProjected2DTrajectories() { return []; }

  resolveEntityByIdOrName(idOrName, filterType = null) {
    if (!idOrName || !this.sceneManager?.sceneObjects) return null;
    const key = String(idOrName).trim();
    if (!key) return null;
    if (this.sceneManager.sceneObjects.has(key)) {
      const r = this.sceneManager.sceneObjects.get(key);
      if (!filterType || r?.data?.type === filterType || (filterType === 'camera' && (r?.data?.type === 'camera' || r?.data?.type === 'camera_ref'))) {
        return r;
      }
    }
    const lowerKey = key.toLowerCase();
    for (const [, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data) continue;
      if (filterType === 'camera' && rec.data.type !== 'camera' && rec.data.type !== 'camera_ref') continue;
      if (filterType && filterType !== 'camera' && rec.data.type !== filterType) continue;
      const rName = String(rec.data.name || '').trim();
      const rQual = String(rec.data.qualifiedName || '').trim();
      if (rName === key || rQual === key || rName.toLowerCase() === lowerKey || rQual.toLowerCase() === lowerKey) {
        return rec;
      }
    }
    return null;
  }

  getAgentColorPassMap() {
    const colorMap = {};
    if (!this.sceneManager?.sceneObjects) return colorMap;
    try {
      // Same allocation as the rendered colour pass (canonical order, independent of asset load timing),
      // so the reported colours always match the pixels.
      const sm = this.sceneManager;
      if (typeof sm.preallocateColorPass === 'function') sm.preallocateColorPass();
      else sm._resetColorPassCache?.();
      const ordered = typeof sm._colorPassOrderedEntries === 'function'
        ? sm._colorPassOrderedEntries().map(e => [e.id, e.rec])
        : [...sm.sceneObjects.entries()];
      for (const [id, rec] of ordered) {
        if (!rec || !rec.data || id === 'grid_default') continue;
        const t = rec.data.type;
        if (['camera', 'camera_ref', 'light', 'null', 'grid', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle'].includes(t)) {
          continue;
        }
        if (rec.parentId) {
          let p = this.sceneManager.sceneObjects.get(rec.parentId);
          let coveredByParent = false;
          while (p) {
            if (p.data?.overrideHierarchyColor) {
              coveredByParent = true;
              break;
            }
            p = p.parentId ? this.sceneManager.sceneObjects.get(p.parentId) : null;
          }
          if (coveredByParent) continue;
        }
        const hexInt = this.sceneManager.resolveHierarchyFlatColor
          ? this.sceneManager.resolveHierarchyFlatColor(rec, rec.mesh)
          : 0x38bdf8;
        // v0.7.1: resolveHierarchyFlatColor may return a CSS hex string or a number — normalise via THREE.Color
        let hexStr;
        try {
          hexStr = '#' + new this.THREE.Color(hexInt).getHexString();
        } catch (e) {
          hexStr = '#' + Number(hexInt >>> 0).toString(16).padStart(6, '0');
        }
        // v0.7.1: top-level ancestor, so object-mask passes can map a hierarchy's top name to all of its parts
        let rootRec = rec;
        while (rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
          rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
        }
        const cmKey = (colorMap[rec.data.name || id] && colorMap[rec.data.name || id].id !== id) ? `${rec.data.name || id}#${id}` : (rec.data.name || id);
        colorMap[cmKey] = {
          id,
          name: rec.data.name || id,
          rootId: rootRec.data?.id || id,
          rootName: rootRec.data?.name || rootRec.data?.id || id,
          type: t,
          baseColor: rec.data.color || '#38bdf8',
          colorPassHex: hexStr,
          overrideHierarchyColor: !!rec.data.overrideHierarchyColor
        };
      }
    } catch (e) {}
    return colorMap;
  }

  /** v0.7.1: agent ops schema (web/ops.schema.json), cached. Returns {byName, common} or null when unavailable. */
  async loadAgentOpsSchema() {
    if (this._opsSchemaCache !== undefined) return this._opsSchemaCache;
    try {
      const url = new URL('../ops.schema.json', import.meta.url).href;
      const raw = await (await fetch(url, { cache: 'no-store' })).json();
      const byName = {};
      for (const [name, spec] of Object.entries(raw.ops || {})) {
        const entry = { ...spec, params: spec.params || {}, paramNames: new Set(Object.keys(spec.params || {})) };
        byName[name] = entry;
        for (const al of (spec.aliases || [])) byName[al] = entry;
      }
      this._opsSchemaCache = { byName, common: new Set([...Object.keys(raw.common_params || {}), 'op', 'type', 'action', 'timeout', 'request_id', 'queue_workflow']) };
    } catch (e) {
      this._opsSchemaCache = null;
    }
    return this._opsSchemaCache;
  }

  /** v0.7.1: load3DModel() can resolve before the FBX/GLB record is registered — wait for it (by id, then name). */
  async waitForObjectRecord(id, name, timeoutMs = 20000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      const rec = (id && this.sceneManager.sceneObjects.get(id)) || (name && this.resolveEntityByIdOrName(name));
      const loading = (this._loadingUrls?.size || 0) + (this._inFlightModelLoads?.size || 0);
      if (rec && rec.data && (rec.rig || rec.mesh) && loading === 0) return rec;
      await new Promise(r => setTimeout(r, 100));
    }
    return (id && this.sceneManager.sceneObjects.get(id)) || (name && this.resolveEntityByIdOrName(name)) || null;
  }

  async executeAgentLiveCommand(cmdPayload = {}) {
    const res = await this._executeAgentLiveCommand(cmdPayload);
    this.sceneManager?.requestRender?.();
    // 0.8.7: set_render_profile changed a page-level setting: hand the host the scene, then restart this page with it
    // (after this command's result is back with the host: the host hands the scene in again on STUDIO_READY)
    if (this._renderProfileReloadPending) {
      this._renderProfileReloadPending = false;
      const want = this.renderProfilePageWant(this._renderProfile);
      if (want) {
        this.flushSceneToHost();
        setTimeout(() => this.reloadPageForRenderProfile(want), 100);
      }
    }
    return res;
  }

  async _executeAgentLiveCommand(cmdPayload = {}) {
    if (!cmdPayload || typeof cmdPayload !== 'object') {
      return { status: 'error', message: 'Empty command payload' };
    }
    if (this.undoStack && this.undoStack.length === 0) {
      this.recordUndoSnapshot(this.exportSceneJSON());
    }

    const ops = Array.isArray(cmdPayload.ops)
      ? cmdPayload.ops
      : [cmdPayload];

    const appliedOps = [];
    const warnings = [];
    let previewsOut = null;
    let previewFrame = this.engine?.currentFrame || 0;

    // v0.7.1: validate against web/ops.schema.json (single source shared with mcp_server.py and the docs)
    const schema = await this.loadAgentOpsSchema();

    const applySingleOp = async (op) => {
      if (!op || typeof op !== 'object') return;
      const action = String(op.action || op.op || (schema?.byName?.[String(op.type || '').toLowerCase()] ? op.type : '') || '').trim().toLowerCase();
      if (!action) {
        warnings.push({ op_index: ops.indexOf(op), message: 'op has no "action"' });
        return;
      }
      if (schema) {
        const spec = schema.byName[action];
        if (!spec) {
          appliedOps.push({ action, skipped: true, reason: `Unknown action "${action}". Known: ${Object.keys(schema.byName).sort().join(', ')}` });
          return;
        }
        if (spec.target === 'graph') return; // handled by the ComfyUI-side bridge
        const unknown = Object.keys(op).filter(k => !spec.paramNames.has(k) && !schema.common.has(k));
        if (unknown.length) warnings.push({ action, unknown_params: unknown, hint: 'ignored — see AGENT_REFERENCE.md' });
        for (const [k, pdef] of Object.entries(spec.params)) {
          if (pdef.required && op[k] === undefined && !(k === 'target' && (op.id || op.name))) warnings.push({ action, missing_param: k });
          if (op[k] === undefined || !pdef.type) continue;
          const v = op[k];
          // "number|array" = either type (same rule as mcp_server.validate_ops)
          const okType = (t) => t === 'array' ? Array.isArray(v)
            : t === 'object' ? (v && typeof v === 'object' && !Array.isArray(v))
            : t === 'integer' || t === 'number' ? (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))))
            : t === 'boolean' ? (typeof v === 'boolean')
            : t === 'string' ? (typeof v === 'string')
            : true;
          const ok = String(pdef.type).split('|').some(okType);
          if (!ok) warnings.push({ action, param: k, expected: pdef.type, got: Array.isArray(v) ? 'array' : typeof v });
          if (ok && pdef.enum && !pdef.enum.includes(v)) warnings.push({ action, param: k, expected_one_of: pdef.enum, got: v });
        }
      }

      // 0.8.6 world building: asset library, code models, terrain / scatter / room / street, picture -> scene (worldgen.js)
      if (WORLDGEN_OPS.has(action)) {
        const r = await this.runWorldGenOp(action, op);
        appliedOps.push(...(r.applied || []));
        if (r.previews) previewsOut = { ...(previewsOut || {}), ...r.previews };
        return;
      }

      if (action === 'clear_scene' || action === 'reset_scene') {
        const keepCameras = op.keep_cameras !== false;
        const toDel = [];
        for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
          if (id === 'grid_default' || rec?.data?.type === 'grid') continue;
          if (keepCameras && (rec?.data?.type === 'camera' || rec?.data?.type === 'camera_ref')) continue;
          if (rec?.parentId) continue;
          toDel.push(id);
        }
        for (const id of toDel) {
          this.deleteSelectedObjectAndCleanup(id, { skipNotify: true });
        }
        if (!keepCameras) {
          this.cameraShots = [];
        }
        appliedOps.push({ action: 'clear_scene', removed: toDel.length });

      } else if (action === 'add_object' || action === 'update_object' || action === 'upsert_object') {
        // v0.7.1: an op with modelFile/modelUrl and no explicit type loads the model (was silently a cube)
        const objType = String(op.object_type || op.shape || op.primitive || ((op.modelFile || op.modelUrl) ? 'model' : 'cube')).trim().toLowerCase();
        const targetKey = op.id || op.name;
        if (objType === 'grid' || String(targetKey || '') === 'grid_default') {
          appliedOps.push({ action, skipped: true, reason: 'Reference Stage Grid (grid_default) is protected and cannot be created or modified by agent.' });
          return;
        }
        let rec = (action === 'update_object' || (action === 'upsert_object' && targetKey))
          ? this.resolveEntityByIdOrName(targetKey)
          : null;

        if (!rec && action !== 'update_object') {
          const cfg = {
            id: op.id || undefined,
            name: op.name || undefined,
            pos: Array.isArray(op.pos) ? [...op.pos] : [0, 1, 0],
            rot: Array.isArray(op.rot) ? [...op.rot] : [0, 0, 0],
            scale: Array.isArray(op.scale) ? [...op.scale] : [1, 1, 1],
            color: op.color || '#38bdf8',
            hasCustomColor: !!op.color
          };
          // a plain number means a uniform size (the schema documents `size` as a number; creators expect arrays —
          // a number used to abort the whole batch with "size is not iterable")
          if (op.size !== undefined) {
            const n = Number(op.size);
            cfg.size = (typeof op.size === 'number' || (typeof op.size === 'string' && Number.isFinite(n)))
              ? (PLANE_TYPES.includes(objType) ? [n, n] : [n, n, n])
              : op.size;
          }
          if (op.radius !== undefined) cfg.radius = op.radius;
          if (op.height !== undefined) cfg.height = op.height;
          if (op.segments !== undefined) cfg.segments = op.segments;
          if (op.divisions !== undefined) cfg.divisions = op.divisions;

          if (objType === 'cube' || objType === 'box') {
            rec = this.sceneManager.createCube(cfg);
          } else if (objType === 'sphere') {
            rec = this.sceneManager.createSphere(cfg);
          } else if (objType === 'cylinder') {
            rec = this.sceneManager.createCylinder(cfg);
          } else if (objType === 'triangle' || objType === 'cone' || objType === 'pyramid') {
            rec = this.sceneManager.createTriangle(cfg);
          } else if (PLANE_TYPES.includes(objType)) {
            // Grid: flat 5 x 5 m at the origin unless pos / size / divisions say otherwise
            cfg.pos = Array.isArray(op.pos) ? [...op.pos] : [0, 0, 0];
            if (!op.color) delete cfg.color;
            rec = this.sceneManager.createPlane(cfg);
          } else if (objType === 'null' || objType === 'empty') {
            rec = this.sceneManager.createNullObject(cfg);
          } else if (objType === 'particles') {
            rec = this.createParticlesObject({ ...cfg, preset: op.preset, rate: op.rate, size: op.size, speed: op.speed, wind: op.wind,
                                               seed: op.seed, prewarm: op.prewarm, area: op.area, light: op.light,
                                               passes: op.passes || (op.mask !== undefined ? { mask: !!op.mask } : undefined),
                                               particleColor: op.particle_color });
            await this.particles?.ready();
          } else if (objType.startsWith('light')) {
            const lType = op.lightType || (objType.includes('spot') ? 'spot' : (objType.includes('sun') || objType.includes('dir') ? 'directional'
              : (objType.includes('hemi') ? 'hemisphere' : (objType.includes('amb') ? 'ambient' : 'point'))));
            rec = this.sceneManager.createLight({
              ...cfg,
              // 0.8.2: no color given -> the same warm white as a light added from the toolbar (was the object
              // default #38bdf8, i.e. a cyan light)
              color: op.color || (lType === 'ambient' ? '#ffffff' : '#fff0d0'),
              lightType: lType,
              ...(op.groundColor || op.ground_color ? { groundColor: String(op.groundColor || op.ground_color) } : {}),
              ...(op.shadow && typeof op.shadow === 'object' ? { shadow: op.shadow } : {}),
              intensity: op.intensity !== undefined ? parseFloat(op.intensity) : 1.0,
              distance: op.distance !== undefined ? parseFloat(op.distance) : 0,
              angle: op.angle !== undefined ? (parseFloat(op.angle) > Math.PI ? parseFloat(op.angle) * Math.PI / 180 : parseFloat(op.angle)) : (Math.PI / 6),
              penumbra: op.penumbra !== undefined ? parseFloat(op.penumbra) : 0.3,
              castShadow: op.castShadow !== false
            });
          } else if (objType.startsWith('blockout_')) {
            rec = this.sceneManager.createBlockoutPreset(objType, cfg);
          } else if (objType === 'character' || objType === 'actor' || objType === 'builtin_ual1_box_char') {
            const modelUrl = op.modelUrl || './assets/UAL1_Box_Character.fbx';
            const fileName = op.fileName || 'UAL1_Box_Character.fbx';
            const charState = {
              id: op.id || `char_${Date.now()}`,
              name: op.name || 'Character1',
              color: op.color || '#38bdf8',
              hasCustomColor: !!op.color,
              overrideHierarchyColor: op.overrideHierarchyColor !== undefined ? !!op.overrideHierarchyColor : true
            };
            if (Array.isArray(op.pos) && op.pos.length >= 3) {
              charState.pos = [Number(op.pos[0]) || 0, Number(op.pos[1]) || 0, Number(op.pos[2]) || 0];
            }
            if (Array.isArray(op.scale) && op.scale.length >= 3) {
              charState.scale = [Number(op.scale[0]) ?? 1, Number(op.scale[1]) ?? 1, Number(op.scale[2]) ?? 1];
            }
            // [agent patch] allow choosing the animation clip at creation time (plays directly, no fade)
            if (op.activeClipIndex !== undefined) charState.activeClipIndex = Number(op.activeClipIndex) || 0;
            if (op.animSpeed !== undefined) charState.animSpeed = Number(op.animSpeed);
            if (op.prompt !== undefined) charState.prompt = String(op.prompt || '');
            // Only apply rotation if user/agent explicitly requested a non-zero yaw or allow_tilt=true;
            // otherwise omit rot so FBXLoader preserves the character's native upright orientation!
            if (Array.isArray(op.rot) && op.rot.length >= 3) {
              const rx = op.allow_tilt ? (Number(op.rot[0]) || 0) : 0;
              const ry = Number(op.rot[1]) || 0;
              const rz = op.allow_tilt ? (Number(op.rot[2]) || 0) : 0;
              if (Math.abs(rx) > 1e-3 || Math.abs(ry) > 1e-3 || Math.abs(rz) > 1e-3) {
                charState.rot = [rx, ry, rz];
              }
            }
            await this.load3DModel(modelUrl, fileName, charState);
            const cRec = await this.waitForObjectRecord(charState.id, charState.name);
            if (cRec?.data && op.prompt !== undefined) cRec.data.prompt = String(op.prompt || '');
            let cScale = null;
            if (cRec && op.target_height) cScale = this.normalizeObjectScale?.(cRec, { targetHeight: parseFloat(op.target_height), autoUnits: false });
            appliedOps.push({ action, type: 'character', id: cRec?.data?.id || charState.id, name: charState.name, world_size: cRec ? this.getObjectWorldSize?.(cRec) : null, scale_normalization: cScale });
            return;
          } else if (op.modelUrl || op.modelFile) {
            const mFile = op.modelFile || op.modelUrl;
            const mUrl = op.modelUrl || `/rt_3d_vp/serve_3d?file=${encodeURIComponent(mFile)}`;
            const modState = {
              id: op.id || `model_${Date.now()}`,
              name: op.name || op.fileName || 'Model3D',
              overrideHierarchyColor: !!op.overrideHierarchyColor
            };
            // 0.8.7: keep the whole relative path (e.g. 3d_assets/threejs/<scene>/01_x.glb): a bare file name is not found on reload
            if (op.modelFile && !/^(https?:)?\/\//.test(op.modelFile) && !String(op.modelFile).startsWith('/rt_3d_vp/')) modState.modelFile = op.modelFile;
            if (Array.isArray(op.pos)) modState.pos = [...op.pos];
            if (Array.isArray(op.rot)) modState.rot = [...op.rot];
            if (Array.isArray(op.scale)) modState.scale = [...op.scale];
            if (op.color) { modState.color = op.color; modState.hasCustomColor = true; }
            if (op.prompt !== undefined) modState.prompt = String(op.prompt || '');
            // v0.7.1: 3DGS / point-cloud display options pass straight through
            for (const sk of ['autoCenter', 'flipY', 'splatScale', 'splatMode', 'opacity', 'cropRadius']) {
              if (op[sk] !== undefined) modState[sk] = op[sk];
            }
            await this.load3DModel(mUrl, op.fileName || mFile, modState);
            // v0.7.1: real-world scale on import (explicit target_height, or automatic cm/mm/inch detection)
            const mRec = await this.waitForObjectRecord(modState.id, modState.name);
            if (mRec?.data && op.prompt !== undefined) mRec.data.prompt = String(op.prompt || '');
            let scaleInfo = null;
            if (mRec && (op.target_height || (op.normalize_units !== false && !Array.isArray(op.scale)))) {
              scaleInfo = this.normalizeObjectScale?.(mRec, { targetHeight: op.target_height ? parseFloat(op.target_height) : null, autoUnits: op.normalize_units !== false });
            }
            appliedOps.push({ action, type: 'model_3d', id: mRec?.data?.id || modState.id, name: modState.name, world_size: mRec ? this.getObjectWorldSize?.(mRec) : null, scale_normalization: scaleInfo });
            return;
          } else {
            rec = this.sceneManager.createCube(cfg);
          }
        }

        if (rec && rec.data) {
          const oid = rec.data.id;
          if (op.name) rec.data.name = String(op.name);
          // v0.7.1: per-object description used for regional prompts / shot spec
          if (op.prompt !== undefined) rec.data.prompt = String(op.prompt || '');
          const targetMesh = rec.rig || rec.mesh;
          if (Array.isArray(op.pos) && op.pos.length >= 3 && targetMesh) {
            rec.data.pos = [Number(op.pos[0]) || 0, Number(op.pos[1]) || 0, Number(op.pos[2]) || 0];
            targetMesh.position.set(rec.data.pos[0], rec.data.pos[1], rec.data.pos[2]);
            rec.data.userModifiedTransform = true;
            rec.data.userEditedWithGizmo = true;
          }
          if (Array.isArray(op.rot) && op.rot.length >= 3 && targetMesh) {
            let rx = Number(op.rot[0]) || 0;
            let ry = Number(op.rot[1]) || 0;
            let rz = Number(op.rot[2]) || 0;
            // Built-in character is natively Y-up upright; lock X/Z tilt to 0 unless allow_tilt=true
            const isCharRec = !!(rec.isCharacter || rec.data.isCharacter || rec.data.type === 'actor' || String(rec.data.fileName || rec.data.modelFile || '').includes('UAL1_Box_Character'));
            if (isCharRec && !op.allow_tilt) {
              rx = 0;
              rz = 0;
            }
            rec.data.rot = [rx, ry, rz];
            const rOrd = rec.data.rotationOrder || targetMesh.rotation.order || 'YXZ';
            targetMesh.rotation.order = rOrd;
            targetMesh.rotation.set(rx * Math.PI / 180, ry * Math.PI / 180, rz * Math.PI / 180, rOrd);
            rec.data.userModifiedTransform = true;
            rec.data.userEditedWithGizmo = true;
          }
          if (Array.isArray(op.scale) && op.scale.length >= 3 && targetMesh) {
            rec.data.scale = [Number(op.scale[0]) ?? 1, Number(op.scale[1]) ?? 1, Number(op.scale[2]) ?? 1];
            targetMesh.scale.set(rec.data.scale[0], rec.data.scale[1], rec.data.scale[2]);
            rec.data.userModifiedTransform = true;
            rec.data.userEditedWithGizmo = true;
          }
          if (rec.data.type === 'plane' && (op.size !== undefined || op.divisions !== undefined)) {
            this.sceneManager.updatePlaneDimensions(rec.data.id, op.size, op.divisions);
          }
          if (op.overrideHierarchyColor !== undefined) {
            rec.data.overrideHierarchyColor = !!op.overrideHierarchyColor;
          }
          if (op.color) {
            rec.data.color = String(op.color);
            rec.data.hasCustomColor = true;
            if (rec.data.type === 'light') {
              this.sceneManager.updateLightParams(oid, { color: op.color });
            } else {
              this.sceneManager.setObjectColor(oid, op.color, true);
            }
          }
          if (rec.data.type === 'light') {
            const lPatch = {};
            for (const lk of ['intensity', 'distance', 'decay', 'angle', 'penumbra', 'enabled', 'castShadow', 'groundColor']) {
              if (op[lk] !== undefined) {
                if (lk === 'angle') {
                  const rawAng = parseFloat(op.angle);
                  lPatch.angle = rawAng > Math.PI ? Math.min(Math.PI / 2, rawAng * Math.PI / 180) : rawAng;
                } else {
                  lPatch[lk] = op[lk];
                }
              }
            }
            if (Object.keys(lPatch).length > 0) this.sceneManager.updateLightParams(oid, lPatch);
            if (rec.mesh && rec.mesh.target) {
              let lookPos = null;
              if (Array.isArray(op.look_at) && op.look_at.length >= 3) {
                lookPos = [Number(op.look_at[0]) || 0, Number(op.look_at[1]) || 0, Number(op.look_at[2]) || 0];
              } else if (op.target) {
                const tRec = this.resolveEntityByIdOrName(op.target);
                if (tRec && Array.isArray(tRec.data?.pos)) lookPos = [...tRec.data.pos];
              }
              if (lookPos) {
                if (!rec.mesh.target.parent) this.sceneManager.scene.add(rec.mesh.target);
                rec.mesh.target.position.set(lookPos[0], lookPos[1], lookPos[2]);
                rec.mesh.target.updateMatrixWorld(true);
                rec.data.targetPos = [...lookPos];  // 0.8.3: saved with the project (scene_manager.createLight restores it)
              }
            }
          }
          if (op.keyframes && typeof op.keyframes === 'object') {
            rec.data.keyframes = JSON.parse(JSON.stringify(op.keyframes));
          }
          if (targetMesh) targetMesh.updateMatrixWorld(true);
          if (rec.helper) rec.helper.update?.();
          let scaleInfo = null;
          if (op.target_height) {
            scaleInfo = this.normalizeObjectScale?.(rec, { targetHeight: parseFloat(op.target_height), autoUnits: false });
          }
          const matInfo = op.material !== undefined ? this.setObjectMaterial(oid, op.material, { silent: true }) : undefined;
          appliedOps.push({ action, id: oid, name: rec.data.name, type: rec.data.type, world_size: this.getObjectWorldSize?.(rec) || null, scale_normalization: scaleInfo,
                            ...(matInfo !== undefined ? { material: matInfo } : {}) });
        }

      } else if (action === 'normalize_scale') {
        // v0.7.1: {"action":"normalize_scale","target":"Car","target_height":1.45}  or  {"target":"Car"} for auto units
        const rec = this.resolveEntityByIdOrName(op.target || op.id || op.name);
        if (!rec || !rec.data) {
          appliedOps.push({ action, skipped: true, reason: `Object not found: ${op.target || op.id || op.name}` });
        } else {
          const info = this.normalizeObjectScale?.(rec, { targetHeight: op.target_height ? parseFloat(op.target_height) : null, autoUnits: op.auto_units !== false });
          appliedOps.push({ action, id: rec.data.id, name: rec.data.name, ...info });
        }

      } else if (action === 'delete_object' || action === 'remove_object') {
        const rec = this.resolveEntityByIdOrName(op.id || op.name || op.target);
        if (rec && (rec.data?.id === 'grid_default' || rec.data?.type === 'grid')) {
          appliedOps.push({ action: 'delete_object', skipped: true, reason: 'Reference Stage Grid (grid_default) cannot be deleted by agent.' });
          return;
        }
        if (rec && rec.data?.id) {
          const delId = rec.data.id;
          const delName = rec.data.name;
          this.deleteSelectedObjectAndCleanup(delId, { skipNotify: true });
          appliedOps.push({ action: 'delete_object', id: delId, name: delName });
        }

      } else if (action === 'add_camera' || action === 'update_camera' || action === 'upsert_camera') {
        const targetKey = op.id || op.name || op.camera;
        let camRec = targetKey ? this.resolveEntityByIdOrName(targetKey, 'camera') : null;
        if (!camRec && action !== 'update_camera') {
          camRec = this.sceneManager.createDirectorCamera({
            id: op.id || undefined,
            name: op.name || undefined,
            pos: Array.isArray(op.pos) ? [...op.pos] : [0, 1.8, 5.0],
            rot: Array.isArray(op.rot) ? [...op.rot] : [-8.0, 0, 0],
            fov: op.fov !== undefined ? parseFloat(op.fov) : (op.focalLengthMm ? this.sceneManager.focalLengthToFov(parseFloat(op.focalLengthMm)) : 50),
            // 0.8.7: no far / near given -> createCamera's defaults (far 2000 on the standard profile, near 0.5)
            far: op.far !== undefined ? parseFloat(op.far) : undefined,
            near: op.near !== undefined ? parseFloat(op.near) : undefined,
            color: op.color || '#ffd166',
            keyframes: op.keyframes || {}
          });
          if (camRec && camRec.data?.id) {
            this._purgeStaleEntityLedgerState(camRec.data.id);
            camRec.defaultCameraState = null;
            this.ensureDefaultCameraState?.(camRec);
            if (op.create_shot !== false) {
              this.ensureCameraShotTrackForCamera?.(camRec.data.id, { skipRender: true, skipNotify: true });
            }
          }
        }
        if (camRec && camRec.data) {
          const cid = camRec.data.id;
          if (op.name) camRec.data.name = String(op.name);
          if (Array.isArray(op.pos) && op.pos.length >= 3 && camRec.mesh) {
            camRec.data.pos = [Number(op.pos[0]) || 0, Number(op.pos[1]) || 0, Number(op.pos[2]) || 0];
            camRec.mesh.position.set(camRec.data.pos[0], camRec.data.pos[1], camRec.data.pos[2]);
          }
          if (Array.isArray(op.rot) && op.rot.length >= 3 && camRec.mesh) {
            camRec.data.rot = [Number(op.rot[0]) || 0, Number(op.rot[1]) || 0, Number(op.rot[2]) || 0];
            const rOrd = camRec.data.rotationOrder || 'YXZ';
            camRec.mesh.rotation.order = rOrd;
            camRec.mesh.rotation.set(camRec.data.rot[0] * Math.PI / 180, camRec.data.rot[1] * Math.PI / 180, camRec.data.rot[2] * Math.PI / 180, rOrd);
          } else if (Array.isArray(op.look_at) && op.look_at.length >= 3 && camRec.mesh && this.THREE) {
            const THREE = this.THREE;
            const targetV = new THREE.Vector3(Number(op.look_at[0]) || 0, Number(op.look_at[1]) || 0, Number(op.look_at[2]) || 0);
            camRec.mesh.rotation.order = 'YXZ';
            camRec.mesh.lookAt(targetV);
            camRec.data.rot = [
              parseFloat((camRec.mesh.rotation.x * 180 / Math.PI).toFixed(2)),
              parseFloat((camRec.mesh.rotation.y * 180 / Math.PI).toFixed(2)),
              parseFloat((camRec.mesh.rotation.z * 180 / Math.PI).toFixed(2))
            ];
          }
          const cPatch = {};
          if (op.fov !== undefined) {
            cPatch.fov = parseFloat(op.fov);
            cPatch.userFov = cPatch.fov;
            cPatch.focalLengthMm = this.sceneManager.fovToFocalLength(cPatch.fov);
          } else if (op.focalLengthMm !== undefined) {
            cPatch.focalLengthMm = parseFloat(op.focalLengthMm);
            cPatch.fov = this.sceneManager.focalLengthToFov(cPatch.focalLengthMm);
            cPatch.userFov = cPatch.fov;
          }
          if (op.near !== undefined && parseFloat(op.near) > 0) cPatch.near = parseFloat(op.near);
          if (op.far !== undefined) {
            cPatch.far = parseFloat(op.far);
            cPatch.userFar = cPatch.far;
          }
          for (const ck of ['color', 'aimMode', 'targetAnchor', 'focusDistance', 'autoFocusTarget', 'dutchAngle', 'hudGuideMode']) {
            if (op[ck] !== undefined) cPatch[ck] = op[ck];
          }
          if (op.target || op.targetObjectId || op.targetObjectName) {
            const tRec = this.resolveEntityByIdOrName(op.target || op.targetObjectId || op.targetObjectName);
            if (tRec && tRec.data) {
              cPatch.targetObjectId = tRec.data.id;
              cPatch.targetObjectName = tRec.data.name || tRec.data.id;
              cPatch.targetObjectPos = [...(tRec.data.pos || [0, 1, 0])];
              if (!op.aimMode) cPatch.aimMode = 'look_at';
            }
          }
          if (Object.keys(cPatch).length > 0) {
            Object.assign(camRec.data, cPatch);
            this.sceneManager.updateCameraParams(cid, cPatch);
          }
          camRec.baseStagingPose = {
            pos: [...(camRec.data.pos || [0, 1.25, 3.8])],
            rot: [...(camRec.data.rot || [-5.2, 0, 0])],
            fov: camRec.data.userFov || camRec.data.fov || 50,
            far: camRec.data.userFar !== undefined ? camRec.data.userFar : (camRec.data.far || 100)
          };
          if (camRec.defaultCameraState) {
            camRec.defaultCameraState.pos = [...camRec.baseStagingPose.pos];
            camRec.defaultCameraState.rot = [...camRec.baseStagingPose.rot];
            camRec.defaultCameraState.fov = camRec.baseStagingPose.fov;
            camRec.defaultCameraState.userFov = camRec.baseStagingPose.fov;
            camRec.defaultCameraState.baseStagingPose = JSON.parse(JSON.stringify(camRec.baseStagingPose));
          }
          if (op.keyframes && typeof op.keyframes === 'object') {
            camRec.data.originalKeyframes = JSON.parse(JSON.stringify(op.keyframes));
            camRec.data.keyframes = JSON.parse(JSON.stringify(op.keyframes));
          }
          // v0.7.1: exportSceneJSON() saves cameras from defaultCameraState, which was captured when the camera
          // was created. Keep it in sync, otherwise agent-set keyframes / aim targets were lost on save + reload.
          if (camRec.defaultCameraState) {
            const dcs = camRec.defaultCameraState;
            for (const [ck, cv] of Object.entries(cPatch)) {
              dcs[ck] = (cv && typeof cv === 'object') ? JSON.parse(JSON.stringify(cv)) : cv;
            }
            if (op.keyframes && typeof op.keyframes === 'object') {
              dcs.originalKeyframes = JSON.parse(JSON.stringify(op.keyframes));
            }
          }
          this.recomputeCameraComposite?.(cid);
          if (op.make_active !== false) {
            this.setActiveCamera(cid, true, false, { focusShotEdit: op.create_shot !== false });
          }
          appliedOps.push({ action, id: cid, name: camRec.data.name });
        }

      } else if (action === 'add_curve' || action === 'update_curve' || action === 'upsert_curve') {
        const existingRec = (op.curveId || op.id || op.name)
          ? this.resolveEntityByIdOrName(op.curveId || op.id || op.name, 'camera_trajectory_curve')
          : null;
        if (!existingRec && action === 'update_curve') {
          appliedOps.push({ action, skipped: true, reason: `Path curve not found: ${op.curveId || op.id || op.name || '(no id/name)'}` });
          return;
        }
        // v0.7.1: when updating an existing curve, any field the op omits keeps its current value
        // (previously omitted fields were reset to defaults because the curve is rebuilt from scratch).
        const prevBt = existingRec?.data?.bezierTrajectory || null;
        const hasNewPts = Array.isArray(op.controlPoints || op.points);
        const rawPts = hasNewPts
          ? (op.controlPoints || op.points)
          : ((prevBt && Array.isArray(prevBt.controlPoints) && prevBt.controlPoints.length >= 2)
            ? JSON.parse(JSON.stringify(prevBt.controlPoints))
            : [[-4, 1.8, 4], [0, 2.2, 5.5], [4, 1.8, 4]]);
        const keep = (key, parse, dflt) => (op[key] !== undefined
          ? parse(op[key])
          : (prevBt && prevBt[key] !== undefined && prevBt[key] !== null ? prevBt[key] : dflt));
        const normPts = rawPts.map((pt, idx) => {
          if (Array.isArray(pt)) {
            return { pos: [Number(pt[0]) || 0, Number(pt[1]) || 0, Number(pt[2]) || 0], autoSmoothHandles: true, mirrorTangentHandles: true };
          }
          if (pt && typeof pt === 'object' && Array.isArray(pt.pos)) {
            return {
              ...pt,
              pos: [Number(pt.pos[0]) || 0, Number(pt.pos[1]) || 0, Number(pt.pos[2]) || 0],
              autoSmoothHandles: pt.autoSmoothHandles !== false,
              mirrorTangentHandles: pt.mirrorTangentHandles !== false
            };
          }
          return { pos: [idx * 2 - 2, 1.5, 4], autoSmoothHandles: true, mirrorTangentHandles: true };
        });
        const curveId = existingRec?.data?.id || op.curveId || op.id || `path_curve_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        const toInt = (v) => parseInt(v, 10);
        const curveCfg = {
          curveId,
          name: op.name || existingRec?.data?.name || this.sceneManager.getUniqueName('路径曲线'),
          color: op.color || existingRec?.data?.color || '#00d2ff',
          hasCustomColor: !!(op.color || existingRec?.data?.hasCustomColor),
          closed: !!keep('closed', Boolean, false),
          tension: keep('tension', parseFloat, 0.5),
          startFrame: keep('startFrame', toInt, 0),
          endFrame: keep('endFrame', toInt, (this.engine?.totalFrames || 120)),
          startPct: keep('startPct', parseFloat, 0),
          endPct: keep('endPct', parseFloat, 100),
          reverse: !!keep('reverse', Boolean, false),
          facePath: !!keep('facePath', Boolean, true),
          pathRotation: keep('pathRotation', parseFloat, 0),
          pos: Array.isArray(op.pos) ? [...op.pos] : (existingRec?.data?.pos || [0, 0, 0]),
          rot: Array.isArray(op.rot) ? [...op.rot] : (existingRec?.data?.rot || [0, 0, 0]),
          scale: Array.isArray(op.scale) ? [...op.scale] : (existingRec?.data?.scale || [1, 1, 1]),
          controlPoints: normPts
        };
        this.sceneManager.createOrUpdateBezierTrajectoryCurve(curveId, curveCfg);
        this.onTrajectoryCurveOrPointTransformed?.(curveId, true);

        const bindKey = op.bindTarget || op.target || op.targetCameraId || op.targetObjectId;
        if (bindKey) {
          const targetRec = this.resolveEntityByIdOrName(bindKey);
          if (targetRec && targetRec.data?.id) {
            this.activePathTargetPickCurveId = curveId;
            this.completePathCurveTargetPick(targetRec.data.id, false);
          }
        }
        appliedOps.push({ action, curveId, name: curveCfg.name, bindTarget: bindKey || null });

      } else if (action === 'bind_curve') {
        const curveRec = this.resolveEntityByIdOrName(op.curveId || op.curve || op.id, 'camera_trajectory_curve');
        const targetRec = this.resolveEntityByIdOrName(op.target || op.bindTarget || op.camera || op.object);
        if (curveRec?.data?.id && targetRec?.data?.id) {
          this.activePathTargetPickCurveId = curveRec.data.id;
          this.completePathCurveTargetPick(targetRec.data.id, false);
          appliedOps.push({ action: 'bind_curve', curveId: curveRec.data.id, targetId: targetRec.data.id });
        }

      } else if (action === 'set_keyframes' || action === 'add_keyframe') {
        const rec = this.resolveEntityByIdOrName(op.target || op.id || op.name);
        if (rec && rec.data) {
          if (!rec.data.keyframes || typeof rec.data.keyframes !== 'object') {
            rec.data.keyframes = {};
          }
          if (op.keyframes && typeof op.keyframes === 'object') {
            for (const [prop, arr] of Object.entries(op.keyframes)) {
              if (Array.isArray(arr)) {
                rec.data.keyframes[prop] = JSON.parse(JSON.stringify(arr));
              }
            }
          } else if (op.frame !== undefined) {
            const f = parseInt(op.frame, 10) || 0;
            const interp = op.interpolation || 'smooth';
            // 0.8.5 fix: setKeyframe(data, prop, value, frame, interp) — value and frame were passed the other way round
            if (Array.isArray(op.pos)) this.engine.setKeyframe(rec.data, 'position', [...op.pos], f, interp);
            if (Array.isArray(op.rot)) this.engine.setKeyframe(rec.data, 'rotation', [...op.rot], f, interp);
            if (Array.isArray(op.scale)) this.engine.setKeyframe(rec.data, 'scale', [...op.scale], f, interp);
            if (op.fov !== undefined) this.engine.setKeyframe(rec.data, 'fov', parseFloat(op.fov), f, interp);
          }
          if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
            rec.data.originalKeyframes = JSON.parse(JSON.stringify(rec.data.keyframes));
            if (rec.defaultCameraState) {
              rec.defaultCameraState.originalKeyframes = JSON.parse(JSON.stringify(rec.data.originalKeyframes));
            }
            this.recomputeCameraComposite?.(rec.data.id);
          }
          appliedOps.push({ action, target: rec.data.id });
        }

      } else if (action === 'add_particles' || action === 'update_particles') {
        // 0.8.5 particle effects (web/js/particles.js): upsert by id / name
        try {
          const rec = await this.upsertParticles(op, action === 'update_particles');
          appliedOps.push(rec ? { action, id: rec.data.id, name: rec.data.name, preset: rec.data.preset, passes: rec.data.passes }
                              : { action, skipped: true, reason: `particles not found: ${op.id || op.name}` });
        } catch (e) {
          appliedOps.push({ action, skipped: true, reason: String(e.message || e) });
        }

      } else if (action === 'add_scene_module' || action === 'update_scene_module') {
        // 0.8.7 scene modules (web/js/scene_modules.js): standard three.js code under 3d_assets/scenes/, upsert by id / name
        try {
          const rec = await this.upsertSceneModule(op, action === 'update_scene_module');
          appliedOps.push(rec ? { action, id: rec.data.id, name: rec.data.name, module: this.sceneModules?.describe(rec.data.id, 2) }
                              : { action, skipped: true, reason: `scene module not found: ${op.id || op.name}` });
        } catch (e) {
          appliedOps.push({ action, skipped: true, reason: String(e.message || e) });
        }

      } else if (action === 'describe_scene_module') {
        const rec = this.resolveEntityByIdOrName(op.id || op.name);
        const d = rec?.data?.type === 'scene_module' ? this.sceneModules?.describe(rec.data.id, Number(op.depth) || 4) : null;
        appliedOps.push(d ? { action, id: rec.data.id, name: rec.data.name, module: d }
                          : { action, skipped: true, reason: `scene module not found: ${op.id || op.name}` });

      } else if (action === 'bake_module_camera') {
        // 0.8.7: a scene module's own camera (driven by its code) as keys of a stage camera
        try {
          appliedOps.push({ action, ...(await this.bakeModuleCamera(op)) });
        } catch (e) {
          appliedOps.push({ action, skipped: true, reason: String(e.message || e) });
        }

      } else if (action === 'bake_module_audio') {
        // 0.8.7: a scene module's own sound (its audio.record / audio.render) as a stage audio track
        try {
          appliedOps.push({ action, ...(await this.bakeModuleAudio(op)) });
        } catch (e) {
          appliedOps.push({ action, skipped: true, reason: String(e.message || e) });
        }

      } else if (action === 'simulate_crowd') {
        // 0.8.5 crowd / group motion (web/js/steering.js), baked into ordinary keyframes
        try {
          appliedOps.push({ action, ...(await this.simulateCrowd(op)) });
        } catch (e) {
          appliedOps.push({ action, skipped: true, reason: String(e.message || e) });
        }

      } else if (action === 'clear_shots') {
        this.cameraShots = [];
        this.selectedCameraShotId = null;
        this.selectedCameraShotIds = [];
        this.renderCameraShotsTracks?.();
        appliedOps.push({ action: 'clear_shots' });

      } else if (action === 'add_shot' || action === 'update_shot' || action === 'set_shots') {
        const shotsInput = (action === 'set_shots' && Array.isArray(op.shots)) ? op.shots : [op];
        if (action === 'set_shots' && op.replace !== false) {
          this.cameraShots = (this.cameraShots || []).filter(s => s && s.isFromStageIn);
        }
        for (const sSpec of shotsInput) {
          if (!sSpec || typeof sSpec !== 'object') continue;
          // v0.7.1: look up the target shot first so update_shot can keep fields the op omits
          // 0.8.4: a name only matches a shot of the given camera (every camera may have its own "Shot1")
          const camSpec = sSpec.camera || sSpec.cameraId || sSpec.cameraName;
          const camSpecRec = camSpec ? this.resolveEntityByIdOrName(camSpec, 'camera') : null;
          const camSpecId = camSpecRec?.data?.id || null;
          const matchedShot = (sSpec.id || sSpec.name)
            ? ((this.cameraShots || []).find(x => x && sSpec.id && x.id === sSpec.id)
              || (this.cameraShots || []).find(x => x && sSpec.name && x.name === sSpec.name && (!camSpecId || x.cameraId === camSpecId)))
            : null;
          if (!matchedShot && action === 'update_shot' && !sSpec.importFromCamera) {
            appliedOps.push({ action, skipped: true, reason: `Shot not found: ${sSpec.id || sSpec.name || '(no id/name)'}` });
            continue;
          }
          if (sSpec.rebake && matchedShot) {
            // 0.8.4: re-bake an Imp Cam track from its source camera's current motion
            if (!matchedShot.isImportedCameraShot) {
              appliedOps.push({ action: 'rebake_imp_cam', id: matchedShot.id, skipped: true, reason: 'not an Imp Cam track' });
            } else {
              const ok = this.rebakeImportedCameraRow?.(matchedShot);
              appliedOps.push({ action: 'rebake_imp_cam', id: matchedShot.id, name: matchedShot.name, from: matchedShot.importedFromCameraName, ok: !!ok });
            }
            continue;
          }
          const camRec = camSpecRec
            || (matchedShot?.cameraId ? this.sceneManager.sceneObjects.get(matchedShot.cameraId) : null)
            || this.sceneManager.getCameras()?.[0]
            || null;
          const camId = camRec?.data?.id || sSpec.cameraId || 'director_cam_1';
          const camName = camRec?.data?.name || sSpec.cameraName || 'Camera1';

          if (sSpec.importFromCamera) {
            const srcCamRec = this.resolveEntityByIdOrName(sSpec.importFromCamera, 'camera');
            if (srcCamRec?.data?.id && typeof this.importBakedShotFromCamera === 'function') {
              this.importBakedShotFromCamera(srcCamRec.data.id, camId, sSpec.importMode === 'delta' ? 'delta' : 'override');
              appliedOps.push({ action: 'import_camera_shot', from: srcCamRec.data.name, to: camName, mode: sSpec.importMode || 'override' });
              continue;
            }
          }

          let existingShot = matchedShot;
          if (!existingShot && action === 'add_shot') {
            // If an initial auto-generated full-range empty shot exists for this camera, reuse it if requested or add a new track
            const emptyDefault = (this.cameraShots || []).find(
              x => x && !x.isFromStageIn && x.cameraId === camId && !x._userExplicitlyAdded && (!x.embeddedControlPackets || x.embeddedControlPackets.length === 0)
            );
            if (emptyDefault && sSpec.reuseDefaultSlot !== false && (this.cameraShots || []).filter(x => x && x.cameraId === camId).length === 1) {
              existingShot = emptyDefault;
            }
          }

          // v0.7.1: omitted start/end keep the existing shot's values (previously reset to 0 / total frames)
          const stFrame = sSpec.start !== undefined
            ? parseInt(sSpec.start, 10)
            : (existingShot && Number.isFinite(existingShot.start) ? existingShot.start : 0);
          const edFrame = sSpec.end !== undefined
            ? parseInt(sSpec.end, 10)
            : (existingShot && Number.isFinite(existingShot.end) ? existingShot.end : (this.engine?.totalFrames || 120));
          let scaleCfg = existingShot?.scaleConfig ? JSON.parse(JSON.stringify(existingShot.scaleConfig)) : undefined;
          const easeEdit = sSpec.easeIn !== undefined || sSpec.easeOut !== undefined || sSpec.scaleConfig
            || sSpec.easeInEndPct !== undefined || sSpec.easeOutStartPct !== undefined;
          let dropScale = false;
          if (easeEdit) {
            const prevSc = scaleCfg || {};
            const wantIn = !!(sSpec.easeIn ?? sSpec.scaleConfig?.easeInEnabled ?? prevSc.easeInEnabled);
            const wantOut = !!(sSpec.easeOut ?? sSpec.scaleConfig?.easeOutEnabled ?? prevSc.easeOutEnabled);
            const prevRetimed = !!(prevSc.enabled && Math.abs((prevSc.origDuration || (edFrame - stFrame)) - (edFrame - stFrame)) > 0.5);
            // 0.8.5: easeIn/easeOut false (or a scaleConfig without eases) on an un-retimed shot is no Scale at all
            if (!wantIn && !wantOut && !prevRetimed && !(sSpec.scaleConfig && sSpec.scaleConfig.origDuration
                && Math.abs(sSpec.scaleConfig.origDuration - (edFrame - stFrame)) > 0.5)) {
              scaleCfg = undefined;
              dropScale = true;
            }
          }
          if (easeEdit && !dropScale) {
            const prevSc = scaleCfg || {};
            scaleCfg = {
              enabled: true,
              srcStart: stFrame,
              srcEnd: edFrame,
              origStart: stFrame,
              origDuration: Math.max(1, edFrame - stFrame),
              easeInEnabled: !!(sSpec.easeIn ?? sSpec.scaleConfig?.easeInEnabled ?? prevSc.easeInEnabled),
              easeOutEnabled: !!(sSpec.easeOut ?? sSpec.scaleConfig?.easeOutEnabled ?? prevSc.easeOutEnabled),
              easeInEndPct: sSpec.easeInEndPct ?? sSpec.scaleConfig?.easeInEndPct ?? prevSc.easeInEndPct ?? 25,
              easeOutStartPct: sSpec.easeOutStartPct ?? sSpec.scaleConfig?.easeOutStartPct ?? prevSc.easeOutStartPct ?? 75
            };
          }

          let embeddedPackets = existingShot?.embeddedControlPackets ? JSON.parse(JSON.stringify(existingShot.embeddedControlPackets)) : [];
          if (sSpec.cameraControl && typeof sSpec.cameraControl === 'object') {
            const cc = sSpec.cameraControl;
            const channels = {};
            const chMap = {
              dolly: 'cam_pos_z', truck: 'cam_pos_x', pedestal: 'cam_pos_y',
              pan: 'cam_rot_y', tilt: 'cam_rot_x', roll: 'cam_rot_z',
              fov: 'cam_fov', focus: 'cam_focus',
              cam_pos_x: 'cam_pos_x', cam_pos_y: 'cam_pos_y', cam_pos_z: 'cam_pos_z',
              cam_rot_x: 'cam_rot_x', cam_rot_y: 'cam_rot_y', cam_rot_z: 'cam_rot_z',
              cam_fov: 'cam_fov', cam_focus: 'cam_focus'
            };
            for (const [k, normK] of Object.entries(chMap)) {
              if (cc[k] !== undefined) {
                if (Array.isArray(cc[k])) {
                  channels[normK] = { type: 'curve', values: cc[k].map(Number) };
                } else if (typeof cc[k] === 'number') {
                  channels[normK] = { type: 'slider', sliderValue: Number(cc[k]) };
                }
              }
            }
            embeddedPackets = [{
              _portName: cc.portName || 'agent_cc_1',
              node_id: 'agent',
              start: stFrame,
              end: edFrame,
              value_override: !!cc.override,
              motion_script: cc.motion_script || 'reset',
              strength: cc.strength !== undefined ? parseFloat(cc.strength) : 1.0,
              speed: cc.speed !== undefined ? parseFloat(cc.speed) : 1.0,
              channels
            }];
          }

          if (existingShot) {
            // 0.8.4: the new range / camera must keep the track free of overlaps (one main track per camera)
            {
              let targetRowKey = existingShot.rowId || existingShot.id;
              if (existingShot.cameraId !== camId && !existingShot.isImportedCameraShot) {
                targetRowKey = this.getMainRowKeyForCamera?.(camId) || existingShot.id;
              }
              const ov = this.findShotRowOverlap?.(targetRowKey, { id: existingShot.id, name: existingShot.name, start: stFrame, end: edFrame });
              if (ov) {
                appliedOps.push({ action, id: existingShot.id, skipped: true,
                  reason: `${this.describeShotOverlap(ov)}: segments on one camera track must not overlap (shorten or remove the other segment, or pick another range)` });
                continue;
              }
              if (targetRowKey !== (existingShot.rowId || existingShot.id)) existingShot.rowId = targetRowKey;
            }
            if (sSpec.name) existingShot.name = String(sSpec.name);
            const prevShotCamId = existingShot.cameraId;
            existingShot.cameraId = camId;
            existingShot.cameraName = camName;
            existingShot.start = stFrame;
            existingShot.end = edFrame;
            // v0.7.1: omitted `enabled` keeps the current state (previously forced back to true)
            if (sSpec.enabled !== undefined) existingShot.enabled = sSpec.enabled !== false;
            else if (existingShot.enabled === undefined) existingShot.enabled = true;
            if (prevShotCamId && prevShotCamId !== camId) this.recomputeCameraShotBindingsForCamera?.(prevShotCamId);
            existingShot._userExplicitlyAdded = true;
            if (scaleCfg) existingShot.scaleConfig = scaleCfg;
            else if (dropScale) delete existingShot.scaleConfig;
            if (embeddedPackets.length > 0) existingShot.embeddedControlPackets = embeddedPackets;
            if (Array.isArray(sSpec.appliedPorts)) existingShot.appliedPorts = sSpec.appliedPorts.map(String); // [agent patch]
            this.selectedCameraShotId = existingShot.id;
            this.selectedCameraShotIds = [existingShot.id];
            this.recomputeCameraShotBindingsForCamera?.(camId);
            appliedOps.push({ action: 'update_shot', id: existingShot.id, name: existingShot.name, cameraName: camName, start: stFrame, end: edFrame });
          } else {
            const created = this.addCameraShotTrack({
              name: sSpec.name || undefined,
              cameraId: camId,
              cameraName: camName,
              start: stFrame,
              end: edFrame,
              enabled: sSpec.enabled !== false,
              scaleConfig: scaleCfg,
              embeddedControlPackets: embeddedPackets.length > 0 ? embeddedPackets : undefined,
              appliedPorts: Array.isArray(sSpec.appliedPorts) ? sSpec.appliedPorts.map(String) : undefined, // [agent patch]
              _userExplicitlyAdded: true,
              silentRuleError: true,
              skipRender: true,
              skipNotify: true
            });
            if (created) {
              this.selectedCameraShotId = created.id;
              this.selectedCameraShotIds = [created.id];
              this.recomputeCameraShotBindingsForCamera?.(camId);
              appliedOps.push({ action: 'add_shot', id: created.id, name: created.name, cameraName: camName, start: stFrame, end: edFrame,
                track: (created.rowId && created.rowId !== created.id) ? 'joined the camera main track as a segment' : 'main track' });
            } else {
              appliedOps.push({ action: 'add_shot', skipped: true, name: sSpec.name || null, cameraName: camName,
                reason: this._lastShotRuleError || 'shot not created' });
            }
          }
        }
        this.renderCameraShotsTracks?.();

      } else if (action === 'undo' || action === 'redo') {
        // v0.7.6: step the stage's own undo history (each agent batch = one step), e.g. the monitor's "撤销" button
        const steps = Math.max(1, Math.min(20, parseInt(op.steps ?? 1, 10) || 1));
        let done = 0;
        for (let i = 0; i < steps; i++) {
          this._lastUndoRedoTime = 0;
          const ok = action === 'undo' ? this.undo() : this.redo();
          if (!ok) break;
          done++;
        }
        appliedOps.push({ action, steps_requested: steps, steps_done: done, ...(done < steps ? { note: `only ${done} step(s) available` } : {}) });

      } else if (action === 'assign_scene_layer' || action === 'upsert_scene_layer') {
        // v0.7.4: create/find a Scene Layer and set its members by id, name or glob ("Dune_*").
        // exclusive (default) removes the members from every other layer; mode "replace" (default) or "add".
        if (!Array.isArray(this.sceneLayers)) this.sceneLayers = [];
        const layerRef = String(op.layer ?? op.name ?? op.id ?? '').trim();
        if (!layerRef) {
          appliedOps.push({ action, skipped: true, reason: 'missing "layer"' });
          return;
        }
        let layer = this.sceneLayers.find(l => l && String(l.id) === layerRef)
          || this.sceneLayers.find(l => l && String(l.name || '').toLowerCase() === layerRef.toLowerCase());
        let created = false;
        if (!layer) {
          if (op.create === false) {
            appliedOps.push({ action, skipped: true, reason: `Scene Layer "${layerRef}" not found (create:false)` });
            return;
          }
          // addSceneLayerTrack auto-fills a lone local layer with every unassigned object; undo that side effect
          const before = this.sceneLayers.map(l => [l, Array.isArray(l?.objectIds) ? [...l.objectIds] : l?.objectIds]);
          layer = this.addSceneLayerTrack({ name: layerRef, color: op.color });
          for (const [l, oids] of before) if (l) l.objectIds = oids;
          created = true;
        } else if (op.color) {
          layer.color = op.color;
        }
        const SKIP_TYPES = new Set(['grid', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle']);
        const ids = new Set();
        const unmatched = [];
        const entries = Array.from(this.sceneManager.sceneObjects.entries()).filter(([id, rec]) => id !== 'grid_default' && rec?.data && !SKIP_TYPES.has(rec.data.type));
        const refs = [...(Array.isArray(op.objects) ? op.objects : []), ...(Array.isArray(op.match) ? op.match : [])].map(r => String(r || '').trim()).filter(Boolean);
        const globToRegExp = (g) => new RegExp('^' + g.split('*').map(part => part.split('?').map(t => t.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('.')).join('.*') + '$', 'i');
        for (const ref of refs) {
          let hit = 0;
          if (ref.includes('*') || ref.includes('?')) {
            const rx = globToRegExp(ref);
            for (const [id, rec] of entries) {
              // top-level only (children follow their root), except scene module parts addressed by path: "shiomi_pier/world/*"
              if (rec.parentId && !(rec.isModulePart && ref.includes('/'))) continue;
              if (rx.test(id) || rx.test(String(rec.data.name || ''))) { ids.add(id); hit++; }
            }
          } else {
            const rec = this.sceneManager.sceneObjects.get(ref) || this.resolveEntityByIdOrName?.(ref);
            const rid = rec?.data?.id;
            if (rid && rid !== 'grid_default') { ids.add(rid); hit++; }
          }
          if (!hit) unmatched.push(ref);
        }
        const replace = String(op.mode || 'replace').toLowerCase() !== 'add';
        const next = replace ? [] : (Array.isArray(layer.objectIds) ? [...layer.objectIds] : []);
        for (const id of ids) if (!next.includes(id)) next.push(id);
        layer.objectIds = next;
        if (op.exclusive !== false) {
          for (const other of this.sceneLayers) {
            if (!other || other === layer || !Array.isArray(other.objectIds)) continue;
            other.objectIds = other.objectIds.filter(oid => !ids.has(oid));
          }
        }
        if (op.enabled !== undefined) layer.enabled = !!op.enabled;
        this.applyAllSceneLayersVisibility?.();
        this.renderSceneLayersTracks?.();
        this.updateOutliner?.();
        appliedOps.push({ action, id: layer.id, name: layer.name, created, count: layer.objectIds.length,
          layer_index: this.sceneLayers.indexOf(layer), ...(unmatched.length ? { unmatched } : {}) });

      } else if (action === 'set_shot_motion') {
        // S4 (0.8.2): {"action":"set_shot_motion","shot"|"camera": ..., "motion":"orbit"|"none", "strength", "speed", "target", "override"}
        const ref = op.shot || op.shotId || op.camera || op.cameraId || op.id;
        try {
          const spec = (!op.motion || op.motion === 'none') ? null : op;
          const { shot, packet } = this.setShotMotion(ref, spec, { silent: true });
          this.notifyChange();
          appliedOps.push({ action, shot: shot.id, shot_name: shot.name, camera: shot.cameraName, motion: packet ? packet.motion_script : null,
                            label: packet ? MOTION_PRESETS[packet.motion_script][0] : '无', strength: packet?.strength, speed: packet?.speed,
                            target: packet?.target_name, frames: packet ? [packet.start, packet.end] : null });
        } catch (e) {
          appliedOps.push({ action, skipped: true, reason: String(e.message || e), motions: MOTION_KEYS });
        }

      } else if (action === 'set_material') {
        // 0.8.2: {"action":"set_material","ids":[...]|"match":"Rock_","preset":"rock"} or values (roughness, metalness, ...)
        const ids = Array.isArray(op.ids) ? op.ids : (op.id || op.target ? [op.id || op.target] : []);
        const targets = [];
        for (const k of ids) { const r = this.resolveEntityByIdOrName?.(k); if (r?.data?.id) targets.push(r.data.id); }
        if (op.match) {
          const q = String(op.match).toLowerCase();
          for (const [oid, r] of this.sceneManager.sceneObjects) {
            if (r?.data && !['camera', 'camera_ref', 'light', 'grid'].includes(r.data.type)
                && (String(oid).toLowerCase().includes(q) || String(r.data.name || '').toLowerCase().includes(q)) && !targets.includes(oid)) targets.push(oid);
          }
        }
        let m = op.preset !== undefined ? (op.preset === 'none' || op.preset === null ? null : { ...op, preset: op.preset })
                                        : { ...op, preset: undefined };
        // 0.8.6: `texture` = an asset-library material (query or id) -> PBR maps, laid triplanar by default
        let texErr = null;
        if (m && op.texture) { try { m = await this.wgMaterialWithTexture(m); } catch (e) { texErr = String(e.message || e); delete m.texture; } }
        let applied = null;
        for (const oid of targets) applied = this.setObjectMaterial(oid, m, { silent: true });
        if (targets.length) { this.sceneManager.render?.(); this.notifyChange(); }
        appliedOps.push({ action, count: targets.length, ids: targets.slice(0, 50), material: applied, ...(texErr ? { texture_error: texErr } : {}),
                          ...(targets.length ? {} : { skipped: true, reason: 'no matching object' }) });

      } else if (action === 'list_assets') {
        // 0.8.2: what an agent can place: built-in blockout scenes / scale references, material presets
        const cat = (this.sceneManager.getBuiltInBlockoutCatalog?.() || []).map(c => ({ key: c.key, name: c.name, category: c.category, size: c.sizeStr }));
        appliedOps.push({ action, blockouts: cat, materials: MATERIAL_KEYS.map(k => ({ key: k, label: MATERIAL_PRESETS[k].label })) });

      } else if (action === 'set_render_profile') {
        // 0.8.3: merge into the current profile; a key set to null removes it, {"reset": true} clears the profile
        const cur = op.reset ? {} : { ...(this._renderProfile || {}) };
        for (const k of ['lighting', 'renderer', 'three', 'quality', 'source']) {
          if (op[k] === null) delete cur[k];
          else if (op[k] !== undefined) cur[k] = op[k];
        }
        const r = this.setRenderProfile(cur);
        appliedOps.push({ action: 'set_render_profile', render_profile: r.profile, reload_required: r.reload_required, page: r.page });

      } else if (action === 'set_audio') {
        // 0.8.7: the stage's soundtrack (scene.audio_tracks): files under input/, placed at a stage frame; the 3D Stage
        // node mixes them into its audio_out. tracks replaces the list (append:true adds); [] clears.
        const add = (Array.isArray(op.tracks) ? op.tracks : []).filter(t => t && t.file).map((t, i) => ({
          name: String(t.name || String(t.file).split('/').pop() || `audio_${i + 1}`), file: String(t.file),
          start: Math.max(0, parseInt(t.start ?? 0, 10) || 0) }));
        this._audioTracks = [...(op.append ? (this._audioTracks || []) : []), ...add];
        this.notifyChange?.({ immediateUndo: true });
        appliedOps.push({ action: 'set_audio', audio_tracks: this._audioTracks });

      } else if (action === 'set_environment') {
        // 0.8.2: {preset: studio|day|dusk|overcast|night} or fields merged into the current environment
        let env;
        let hdriInfo = null;
        if (op.hdri) {
          // 0.8.6: an asset-library HDRI (query or id): background + light, or light only (hdri_background: false)
          const r = await this.wgResolve(String(op.hdri), 'hdri', { asset: /:/.test(String(op.hdri)) ? op.hdri : undefined });
          hdriInfo = { asset: r.item.id, file: r.item.file, license: r.item.license };
          op = { ...op, preset: undefined, ...(op.hdri_background === false ? { light_image: r.item.file } : { background: 'image', image: r.item.file, light_image: '' }),
                 lighting: op.lighting ?? 1 };
        }
        if (op.preset === 'custom') env = this._envCustom || this._environment;  // 0.8.8: back to the saved custom environment
        else if (op.preset !== undefined) env = ENV_PRESETS[op.preset] === undefined ? this._environment : ENV_PRESETS[op.preset];
        else env = { ...(this._environment || { background: 'studio' }) };
        if (env && op.preset === undefined) {
          for (const k of ['background', 'color', 'image', 'light_image', 'lighting', 'background_intensity']) if (op[k] !== undefined) env[k] = op[k];
          if (op.sky && typeof op.sky === 'object') env.sky = { ...(env.sky || {}), ...op.sky };
          if (op.fog && typeof op.fog === 'object') env.fog = { ...(env.fog || {}), ...op.fog };
        }
        const n = await this.setEnvironment(env);
        appliedOps.push({ action: 'set_environment', environment: n, preset: matchEnvPreset(n), ...(hdriInfo ? { hdri: hdriInfo } : {}) });

      } else if (action === 'set_studio_lighting') {
        const en = op.enabled !== undefined ? !!op.enabled : true;
        const inten = op.intensity !== undefined ? parseFloat(op.intensity) : (this.sceneManager.studioLightingIntensity ?? 0.5);
        this.setStudioLightingState(en, inten);
        appliedOps.push({ action: 'set_studio_lighting', enabled: en, intensity: inten });

      } else if (action === 'set_timeline') {
        // start_frame / end_frame (total_frames = end_frame, kept as alias) set the stage's own time range; an upstream
        // time date (ComfyUI) has priority — then the range part is skipped with a note
        const endSpec = op.end_frame !== undefined ? op.end_frame : (op.end !== undefined ? op.end : op.total_frames);
        const startSpec = op.start_frame !== undefined ? op.start_frame : op.start;
        const tf = endSpec !== undefined ? parseInt(endSpec, 10) : (this.engine?.totalFrames || 120);
        const fps = op.fps !== undefined ? parseInt(op.fps, 10) : (this.engine?.fps || 24);
        const sf = startSpec !== undefined ? parseInt(startSpec, 10) : (this.engine?.startFrame || 0);
        let rangeNote = null;
        if (endSpec !== undefined || op.fps !== undefined || startSpec !== undefined) {
          if (this.timeRangeLockedByHost) {
            rangeNote = 'time range comes from the upstream time date (highest priority); start/end/fps not changed';
          } else {
            this.setTotalFrames(tf, fps, false, sf);
          }
        }
        if (op.width !== undefined && op.height !== undefined) {
          this.setResolution(parseInt(op.width, 10) || 1280, parseInt(op.height, 10) || 720);
        }
        if (op.current_frame !== undefined) {
          this.engine.setFrame(parseInt(op.current_frame, 10) || 0);
          this.updateModelAnimations(this.engine.currentFrame);
        }
        if (op.playing !== undefined && Boolean(op.playing) !== Boolean(this.engine.isPlaying)) {
          this.togglePlayback();
        }
        appliedOps.push({ action: 'set_timeline', start_frame: this.engine.startFrame || 0, end_frame: this.engine.totalFrames,
          total_frames: this.engine.totalFrames, fps: this.engine.fps, current_frame: this.engine.currentFrame,
          ...(rangeNote ? { skipped_range: true, reason: rangeNote } : {}) });

      } else if (action === 'set_viewport') {
        if (op.layout) {
          this.setViewportLayout(op.layout, false);
        }
        if (Array.isArray(op.pane_views)) {
          const sm = this.sceneManager;
          if (!Array.isArray(sm.paneCameraIds)) sm.paneCameraIds = [null, null, null, null];
          for (let i = 0; i < Math.min(4, op.pane_views.length); i++) {
            let v = op.pane_views[i];
            if (!v) continue;
            // camera pane: "camera" / "director", or "camera:<id or name>" to give this pane its own camera
            const m = String(v).match(/^(?:camera|director)(?::(.+))?$/);
            if (m) {
              v = 'director';
              if (m[1]) {
                const camRec = this.resolveEntityByIdOrName(m[1].trim(), 'camera');
                if (camRec?.data?.id) sm.paneCameraIds[i] = camRec.data.id;
                else warnings.push(`set_viewport: pane ${i + 1} camera "${m[1]}" not found; the pane shows the active camera`);
              }
            }
            sm.paneViews[i] = v;
          }
        }
        if (Array.isArray(op.pane_pass_modes)) {
          if (!Array.isArray(this.sceneManager.panePassModes)) {
            this.sceneManager.panePassModes = ['shaded', 'shaded', 'shaded', 'shaded'];
          }
          for (let i = 0; i < Math.min(4, op.pane_pass_modes.length); i++) {
            if (op.pane_pass_modes[i]) this.sceneManager.panePassModes[i] = op.pane_pass_modes[i];
          }
        }
        if (op.display_mode) {
          this.setViewportDisplayMode(op.display_mode);
          // Each pane's own pass mode wins over the global display mode, and panes default to 'shaded' — so a bare
          // display_mode never changed what the viewport showed. Apply it to every pane unless pane_pass_modes is given.
          if (!Array.isArray(op.pane_pass_modes)) {
            const m = this.sceneManager.viewportDisplayMode || 'shaded';
            this.sceneManager.panePassModes = [m, m, m, m];
          }
          this.sceneManager.render?.();
        }
        const fxRes = op.fx && typeof op.fx === 'object' ? await this.setViewportFx(op.fx, { silent: true }) : null;  // 0.8.5 成片预览
        this.syncViewportLayoutUI();
        const shownPanes = this.sceneManager.getPaneRects?.() || [];
        appliedOps.push({ action: 'set_viewport', layout: this.sceneManager.viewportLayout, pane_pass_modes: this.sceneManager.panePassModes,
          pane_views: shownPanes.map(p => p.view === 'director' ? `camera:${p.boundCameraId || p.cameraId}` : p.view),
          ...(this.sceneManager.viewportFx ? { fx: this.sceneManager.viewportFx } : {}),
          ...(fxRes?.error ? { fx_error: fxRes.error } : {}),
          ...(this.sceneManager.viewportFx?.enabled && this.sceneManager.viewportFxRenderer ? { fx_status: { ...this.sceneManager.viewportFxRenderer.status } } : {}) });

      } else if (action === 'capture_preview') {
        const frameIdx = op.frame !== undefined ? parseInt(op.frame, 10) : (this.engine?.currentFrame || 0);
        previewFrame = frameIdx;
        const passes = Array.isArray(op.passes) && op.passes.length > 0 ? op.passes : ['shader', 'color', 'depth'];
        const camSel = op.camera || op.shot || 'All Cameras (连续合并多机位)';
        const w = parseInt(op.width, 10) || this.sceneManager.targetResolution?.width || 640;
        const h = parseInt(op.height, 10) || this.sceneManager.targetResolution?.height || 360;
        previewsOut = {};
        for (const pName of passes) {
          // 0.8.3: the preview can carry the final quality (op.quality; true = the project's render_profile quality),
          // so the agent / RT Monitor sees the same colour pipeline as the render
          let pq = op.quality;
          if (pq === true) pq = this._renderProfile?.quality || null;
          else if (pq === undefined || pq === null || pq === false) pq = null;
          const req = {
            high_quality: true,
            preview: true,  // 0.9: one frame only (the depth range is measured around it, not over the whole timeline)
            ...(pq ? { quality: pq } : {}),
            width: w,
            height: h,
            render_width: w,
            render_height: h,
            total_frames: this.engine?.totalFrames || 120,
            fps: this.engine?.fps || 24,
            groups: [{
              camera: camSel,
              shot: camSel,
              output: true,
              frame: frameIdx,
              passes: [pName],
              frame_linked: true,
              pass_linked: [false]
            }]
          };
          const outs = await this.renderShotsOutPassesOffscreen(req);
          if (Array.isArray(outs) && Array.isArray(outs[0]) && typeof outs[0][0] === 'string' && outs[0][0].startsWith('data:image/')) {
            previewsOut[pName] = outs[0][0];
          }
        }
        appliedOps.push({ action: 'capture_preview', frame: frameIdx, passes: Object.keys(previewsOut) });
      }
    };

    for (const op of ops) {
      await applySingleOp(op);
    }

    this.ensureAllSceneObjectsAssignedToLayers?.();
    this.applyAllSceneLayersVisibility?.();
    this.renderSceneLayersTracks?.();
    this.renderCameraShotsTracks?.();
    this.sceneManager.applyViewportWireframeState?.();
    this.updateOutliner();
    this.updateInspector();
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab();
      this.curveEditor.renderTabs?.();
      this.curveEditor.draw();
    }
    this.needsFrameEvaluation = true;
    this.updateModelAnimations(this.engine?.currentFrame || 0);
    this.evaluateLiveCameraDirecting?.();
    this.updateDirectorHudOverlay?.();
    this.sceneManager.render();
    this.notifyChange({ immediateUndo: true });

    const exportedJson = this.exportSceneJSON();
    return {
      status: 'ok',
      applied_ops: appliedOps,
      warnings,
      scene_dict: JSON.parse(exportedJson),
      color_pass_map: this.getAgentColorPassMap(),
      frame: previewFrame,
      previews: previewsOut
    };
  }

}

applySceneIOMixin(SceneKeyframeApp);
applyInspectorUIMixin(SceneKeyframeApp);
applyModelLoaderMixin(SceneKeyframeApp);
applyTrackManagerMixin(SceneKeyframeApp);
applyVPConditioningMixin(SceneKeyframeApp);
applyWorldGenMixin(SceneKeyframeApp);
