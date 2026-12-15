/* RT 3D VP Studio v0.5.8.8 */
/**
 * CurveEditorComponent (动画曲线编辑器 / Graph Editor)
 * Replaces plain discrete keyframes with continuous, interactive Bezier/Spline Animation Curves.
 * Supports multi-entity tabs (double-click in hierarchy to open tabs), channel isolation,
 * real-time knot dragging, and time/value graph navigation.
 */
export class CurveEditorComponent {
  constructor(containerElement, keyframeEngine, sceneManager, onCurveChangeCallback) {
    this.container = containerElement;
    this.engine = keyframeEngine;
    this.sceneManager = sceneManager;
    this.onCurveChange = onCurveChangeCallback;

    // Tabs state - Director Camera is permanently pinned as the default first tab (cannot be deleted)
    this.tabs = [
      { id: 'director_cam_1', name: 'Camera1', type: 'camera' }
    ];
    this.activeTabId = 'director_cam_1';

    // Graph viewport coordinates
    this.viewMinY = -5;
    this.viewMaxY = 15;
    this.viewMinFrame = 0;
    this.viewMaxFrame = this.engine.totalFrames || 120;
    this.selectedChannelKey = 'position_x'; // Currently selected channel (e.g. 'position_x')
    this.selectedChannelKeys = new Set(['position_x']);
    this.marginL = 60; // Value ruler width
    this.marginR = 20;
    this.marginT = 30; // Frame ruler height
    this.marginB = 25;

    // Dragging, multi-knot marquee box selection & navigation state
    this.selectedKnot = null; // { objId, conf, key, keyIndex }
    this.selectedKnots = [];  // Array of { objId, conf, key, keyIndex }
    this.draggedKnot = null;   // { objId, conf, key, keyIndex }
    this.isBoxSelecting = false;
    this.boxSelectStart = null;
    this.boxSelectEnd = null;
    this.draggedHandle = null; // { knotInfo, handleType: 'in' | 'out' }
    this.isScrubbing = false;  // Only true when scrubbing top Frame Ruler
    this.isPanning = false;
    this.panStartX = 0;
    this.panStartY = 0;
    this.isZooming = false;
    this.zoomStartX = 0;
    this.zoomStartY = 0;
    this.hoveredKnot = null;
    this.hoveredHandle = null;
    this.isCollapsed = false;
    this.activeEditorMode = 'curves';
    this._savedDockHeight = '250px';

    // Active channels per object
    this.channelConfig = {
      position_x: { track: 'position', index: 0, label: 'Pos X (位移 X)', color: '#ff0055', enabled: true },
      position_y: { track: 'position', index: 1, label: 'Pos Y (位移 Y)', color: '#00f5d4', enabled: true },
      position_z: { track: 'position', index: 2, label: 'Pos Z (位移 Z)', color: '#3a86ff', enabled: true },
      rotation_x: { track: 'rotation', index: 0, label: 'Rot X (旋转 X)', color: '#ff7b00', enabled: true },
      rotation_y: { track: 'rotation', index: 1, label: 'Rot Y (旋转 Y)', color: '#9d4edd', enabled: true },
      rotation_z: { track: 'rotation', index: 2, label: 'Rot Z (旋转 Z)', color: '#ffd166', enabled: true },
      scale_x: { track: 'scale', index: 0, label: 'Scale X (缩放 X)', color: '#e0aaff', enabled: false },
      scale_y: { track: 'scale', index: 1, label: 'Scale Y (缩放 Y)', color: '#c77dff', enabled: false },
      scale_z: { track: 'scale', index: 2, label: 'Scale Z (缩放 Z)', color: '#7b2cbf', enabled: false },
      intensity: { track: 'intensity', index: -1, label: 'Intensity (亮度)', color: '#ffea00', enabled: true },
      fov: { track: 'fov', index: -1, label: 'FOV (视场角)', color: '#00b4d8', enabled: true }
    };

    this.initDOM();
    this.initEvents();
    this.resize();

    this.engine.onFrameUpdate(() => {
      this.draw();
    });
  }

  initDOM() {
    this.container.innerHTML = '';
    this.container.style.display = 'flex';
    this.container.style.flexDirection = 'column';
    this.container.style.height = '100%';
    this.container.style.background = '#12141a';

    // 1. TOP TABS BAR
    this.tabsBar = document.createElement('div');
    this.tabsBar.className = 'curve-editor-tabs-bar';
    this.tabsBar.style.minHeight = '32px';
    this.tabsBar.style.height = 'auto';
    this.tabsBar.style.background = '#181b24';
    this.tabsBar.style.borderBottom = '1px solid #282e3d';
    this.tabsBar.style.display = 'flex';
    this.tabsBar.style.flexWrap = 'wrap';
    this.tabsBar.style.alignItems = 'center';
    this.tabsBar.style.padding = '3px 8px';
    this.tabsBar.style.gap = '6px';
    this.container.appendChild(this.tabsBar);

    // 2. MAIN GRAPH WORKSPACE (Sidebar Channels + Curve Canvas)
    const mainWorkspace = document.createElement('div');
    this.mainWorkspace = mainWorkspace;
    mainWorkspace.style.flex = '1';
    mainWorkspace.style.display = 'flex';
    mainWorkspace.style.position = 'relative';
    mainWorkspace.style.overflow = 'hidden';
    this.container.appendChild(mainWorkspace);

    // Channels selector sidebar
    this.channelsSidebar = document.createElement('div');
    this.channelsSidebar.className = 'curve-channels-sidebar';
    this.channelsSidebar.style.width = '160px';
    this.channelsSidebar.style.background = '#151720';
    this.channelsSidebar.style.borderRight = '1px solid #282e3d';
    this.channelsSidebar.style.display = 'flex';
    this.channelsSidebar.style.flexDirection = 'column';
    this.channelsSidebar.style.padding = '6px';
    this.channelsSidebar.style.gap = '4px';
    this.channelsSidebar.style.overflowY = 'auto';
    mainWorkspace.appendChild(this.channelsSidebar);

    // Canvas container
    this.canvasWrapper = document.createElement('div');
    this.canvasWrapper.style.flex = '1';
    this.canvasWrapper.style.position = 'relative';
    this.canvasWrapper.style.overflow = 'hidden';
    mainWorkspace.appendChild(this.canvasWrapper);

    this.canvas = document.createElement('canvas');
    this.canvas.tabIndex = 0;
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    this.canvas.style.outline = 'none';
    this.canvas.style.userSelect = 'none';
    this.canvasWrapper.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    // 3. CAMERA SHOTS WORKSPACE (Unified Shared Timeline Ruler + Track Lanes, no extra CAMERA SHOTS header row)
    this.shotsWorkspace = document.createElement('div');
    this.shotsWorkspace.className = 'camera-shots-editor-workspace';
    this.shotsWorkspace.style.display = 'none';
    this.shotsWorkspace.innerHTML = `
      <div id="camera-shots-section" class="panel-section track-panel-section shots-tab-panel-section">
        <div id="camera-shots-scale-panel" class="camera-shots-scale-panel" style="display:none;"></div>
        <div id="camera-shots-body" class="camera-shots-unified-timeline">
          <div id="camera-shots-timeline-ruler" class="camera-shots-shared-ruler" title="点击或拖动时间线标尺快速切换当前帧"></div>
          <div id="camera-shots-tracks-stage" class="camera-shots-tracks-stage">
            <div id="camera-shots-shared-grid" class="camera-shots-shared-grid"></div>
            <div id="camera-shots-tracks" class="outliner-list track-list-container shots-timeline-tracks-container"></div>
          </div>
          <div id="camera-shots-shared-playhead" class="camera-shots-shared-playhead"></div>
        </div>
      </div>
    `;
    this.container.appendChild(this.shotsWorkspace);
  }

  // --- SINGLE-TAB MANAGEMENT & PER-CHANNEL CURVE OPERATIONS ---

  ensureCameraTab(activeId) {
    const isStageRole = (window.studioApp?.workspaceRoleMode === 'stage');
    let targetId = activeId;

    if (!targetId || !this.sceneManager.sceneObjects?.has(targetId)) {
      if (this.activeTabId && this.sceneManager.sceneObjects?.has(this.activeTabId)) {
        const curRec = this.sceneManager.sceneObjects.get(this.activeTabId);
        if (curRec && curRec.data?.type !== 'grid') {
          targetId = this.activeTabId;
        }
      }
    }

    const hasNonEmptyCurves = (r) => {
      if (!r || !r.data) return false;
      const kfs = r.data.keyframes;
      if (kfs && Object.values(kfs).some(arr => Array.isArray(arr) && arr.length > 0)) return true;
      const dc = r.data.denseCurves;
      if (dc && Object.values(dc).some(arr => Array.isArray(arr) && arr.length > 0)) return true;
      return false;
    };

    if (!targetId || !this.sceneManager.sceneObjects?.has(targetId)) {
      if (isStageRole) {
        const selId = this.sceneManager.selectedObjectId;
        const selRec = selId ? this.sceneManager.sceneObjects?.get(selId) : null;
        if (selRec && selRec.data?.type !== 'grid') {
          targetId = selId;
        } else {
          let bestId = null;
          let fallbackId = null;
          for (const [oid, orec] of (this.sceneManager.sceneObjects?.entries() || [])) {
            if (!orec || !orec.data || oid === 'grid_default' || orec.data.type === 'grid') continue;
            if (orec.data.type === 'camera_trajectory_curve' || orec.data.type === 'trajectory_control_point' || orec.data.type === 'trajectory_tangent_handle') continue;
            if (!fallbackId) fallbackId = oid;
            if (hasNonEmptyCurves(orec)) {
              bestId = oid;
              break;
            }
          }
          targetId = bestId || fallbackId || 'stage_default';
        }
      } else {
        const cams = this.sceneManager.getCameras ? this.sceneManager.getCameras() : [];
        if (cams.length > 0) {
          targetId = (this.sceneManager.activeCameraId && this.sceneManager.sceneObjects?.has(this.sceneManager.activeCameraId))
            ? this.sceneManager.activeCameraId
            : cams[0].data.id;
        } else {
          const selId = this.sceneManager.selectedObjectId;
          const selRec = selId ? this.sceneManager.sceneObjects?.get(selId) : null;
          targetId = (selRec && selRec.data?.type !== 'grid') ? selId : 'no_camera';
        }
      }
    }

    const rec = targetId ? this.sceneManager.sceneObjects?.get(targetId) : null;
    const tabName = (rec && rec.data?.name) ? rec.data.name : 'Animation Curves (动画编辑器)';
    const tabType = rec?.data?.type || (isStageRole ? 'stage' : 'camera');

    // Strictly maintain a SINGLE unique tab in both 🏛️3D Stage and 🎬Camera Director
    this.tabs = [
      {
        id: rec ? targetId : (isStageRole ? 'stage_default' : 'no_camera'),
        name: tabName,
        type: tabType,
        isDefaultStageTab: isStageRole
      }
    ];
    this.activeTabId = this.tabs[0].id;
  }

  syncEditorModeVisibility() {
    const isShots = (this.activeEditorMode === 'shots');
    if (this.mainWorkspace) {
      this.mainWorkspace.style.display = (this.isCollapsed || isShots) ? 'none' : 'flex';
    }
    if (this.shotsWorkspace) {
      this.shotsWorkspace.style.display = (this.isCollapsed || !isShots) ? 'none' : 'flex';
    }
  }

  setEditorMode(mode = 'curves') {
    this.activeEditorMode = (mode === 'shots') ? 'shots' : 'curves';
    this.syncEditorModeVisibility();
    this.renderTabs();
    if (!this.isCollapsed) {
      if (this.activeEditorMode === 'curves') {
        this.renderChannels();
        this.resize();
        this.fitView(false);
        this.draw();
      } else {
        window.studioApp?.renderCameraShotsTracks?.();
      }
    }
  }

  setCollapsed(collapsed) {
    this.isCollapsed = !!collapsed;
    const footer = document.querySelector('footer.timeline-dock');
    const splitterH = document.getElementById('splitter-timeline');
    this.syncEditorModeVisibility();
    const isViewportClosed = (window.studioApp?.sceneManager?.viewportLayout === 'close');
    if (isViewportClosed) {
      this.isCollapsed = false;
      this.syncEditorModeVisibility();
    }
    if (footer) {
      if (isViewportClosed) {
        footer.style.flex = '1 1 100%';
        footer.style.height = '100%';
        footer.style.minHeight = '0px';
      } else {
        footer.style.flex = '';
        if (this.isCollapsed) {
          if (footer.clientHeight > 80) {
            this._savedDockHeight = `${footer.clientHeight}px`;
          }
          document.documentElement.style.setProperty('--timeline-height', '68px');
          footer.style.height = '68px';
          footer.style.minHeight = '68px';
        } else {
          const restoreH = this._savedDockHeight || '220px';
          document.documentElement.style.setProperty('--timeline-height', restoreH);
          footer.style.height = restoreH;
          footer.style.minHeight = '80px';
        }
      }
    }
    if (splitterH) {
      splitterH.style.display = (this.isCollapsed || isViewportClosed) ? 'none' : '';
    }
    this.renderTabs();
    this.renderChannels();
    setTimeout(() => {
      if (!this.isCollapsed) {
        if (this.activeEditorMode === 'shots') {
          window.studioApp?.renderCameraShotsTracks?.();
        } else {
          this.resize();
          this.fitView(false);
          this.draw();
        }
      }
      window.studioApp?.updateAspectFrame?.();
      this.sceneManager?.onWindowResize?.();
    }, 30);
  }

  openOrAddTab(objId, autoActivate = true) {
    if (!objId) return;
    const record = this.sceneManager.sceneObjects.get(objId);
    if (!record || record.data?.type === 'grid') return;

    // Replace the single unique tab in-place with the newly double-clicked object
    this.activeTabId = objId;
    this.ensureCameraTab(objId);

    const applicable = this.getApplicableChannels(record);
    const appKeys = Object.keys(applicable);
    if (!this.selectedChannelKey || !applicable[this.selectedChannelKey]) {
      this.selectedChannelKey = appKeys.find(k => applicable[k].enabled) || appKeys[0] || null;
      this.selectedChannelKeys = this.selectedChannelKey ? new Set([this.selectedChannelKey]) : new Set();
    } else {
      this.selectedChannelKeys = new Set(
        Array.from(this.selectedChannelKeys || []).filter(k => !!applicable[k])
      );
      if (this.selectedChannelKeys.size === 0 && this.selectedChannelKey) {
        this.selectedChannelKeys.add(this.selectedChannelKey);
      }
    }

    if (autoActivate) {
      this.activeEditorMode = 'curves';
      if (this.isCollapsed) {
        this.setCollapsed(false);
      } else {
        this.syncEditorModeVisibility();
      }
      this.setActiveTab(objId);
    } else {
      this.renderTabs();
    }
  }

  setActiveTab(objId) {
    if (objId && this.sceneManager.sceneObjects?.has(objId)) {
      this.activeTabId = objId;
    }
    this.ensureCameraTab(this.activeTabId);
    const rec = this.getActiveRecord();
    if (rec) {
      const applicable = this.getApplicableChannels(rec);
      const appKeys = Object.keys(applicable);
      if (!this.selectedChannelKey || !applicable[this.selectedChannelKey]) {
        this.selectedChannelKey = appKeys.find(k => applicable[k].enabled) || appKeys[0] || null;
        this.selectedChannelKeys = this.selectedChannelKey ? new Set([this.selectedChannelKey]) : new Set();
      }
    }
    this.renderTabs();
    this.renderChannels();
    this.fitView(false);
    this.draw();
  }

  renderTabs() {
    this.ensureCameraTab(this.activeTabId);
    this.tabsBar.innerHTML = '';

    const isCurvesActive = (!this.isCollapsed && this.activeEditorMode === 'curves');
    const isShotsActive = (!this.isCollapsed && this.activeEditorMode === 'shots');

    const leftTabsGroup = document.createElement('div');
    leftTabsGroup.className = 'curve-tabs-left-group';
    leftTabsGroup.style.display = 'inline-flex';
    leftTabsGroup.style.alignItems = 'center';
    leftTabsGroup.style.gap = '6px';
    leftTabsGroup.style.flex = isShotsActive ? '1 1 0%' : '0 0 auto';

    const tab = this.tabs[0];
    if (tab) {
      const tabEl = document.createElement('div');
      tabEl.className = 'curve-tab-btn' + (isCurvesActive ? ' active' : '');
      tabEl.style.display = 'inline-flex';
      tabEl.style.alignItems = 'center';
      tabEl.style.gap = '6px';
      tabEl.style.padding = '4px 10px';
      tabEl.style.borderRadius = '4px';
      tabEl.style.fontSize = '11px';
      tabEl.style.cursor = 'pointer';
      tabEl.style.transition = 'all 0.15s ease';
      tabEl.style.background = isCurvesActive ? '#282e3d' : '#1b202b';
      tabEl.style.color = isCurvesActive ? '#00d2ff' : '#94a3b8';
      tabEl.style.border = isCurvesActive ? '1px solid #00d2ff55' : '1px solid #2e3545';

      const collapseIcon = isCurvesActive ? '收起' : '展开';
      const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';
      const isCurrentActiveCam = (tab.id === activeCamId && (tab.type === 'camera' || tab.type === 'camera_ref'));
      const isStageRole = (window.studioApp?.workspaceRoleMode === 'stage');

      tabEl.title = '双击场景层级中的任意物体可在此标签内切换曲线；点击标签可展开或折叠动画曲线编辑器';
      if (isStageRole || (tab.type !== 'camera' && tab.type !== 'camera_ref')) {
        tabEl.innerHTML = `
          <span style="font-weight:600;">${tab.name}</span>
          <span style="font-size:9px;color:${isCurvesActive ? '#38bdf8' : '#94a3b8'};background:${isCurvesActive ? 'rgba(56,189,248,0.15)' : 'rgba(148,163,184,0.12)'};padding:1px 5px;border-radius:3px;margin-left:3px;font-weight:700;">${collapseIcon}</span>
        `;
      } else {
        tabEl.innerHTML = `
          <span style="font-weight:600;">${tab.name}</span>
          <span style="font-size:9px;color:${isCurrentActiveCam ? '#34d399' : '#00d2ff'};background:${isCurrentActiveCam ? 'rgba(16,185,129,0.2)' : 'rgba(0,210,255,0.15)'};border:${isCurrentActiveCam ? '1px solid #10b981' : 'none'};padding:1px 5px;border-radius:3px;margin-left:3px;font-weight:700;letter-spacing:0.5px;">${isCurrentActiveCam ? 'ACTIVE' : 'CAMERA'}</span>
          <span style="font-size:9px;color:#94a3b8;margin-left:2px;">${collapseIcon}</span>
        `;
      }

      tabEl.onclick = () => {
        if (this.isCollapsed) {
          this.activeEditorMode = 'curves';
          this.setCollapsed(false);
        } else if (this.activeEditorMode !== 'curves') {
          this.setEditorMode('curves');
        } else {
          this.setCollapsed(true);
        }
      };

      leftTabsGroup.appendChild(tabEl);
    }

    // The one Shot Edit tab: every camera of the scene is a track in this panel (0.8.5).
    const studioApp = window.studioApp;
    const defaultShotTabEl = document.createElement('div');
    defaultShotTabEl.id = 'curve-tab-camera-shots';
    defaultShotTabEl.className = 'curve-tab-btn shot-edit-default-tab' + (isShotsActive ? ' active' : '');
    defaultShotTabEl.style.cssText = `display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:4px;font-size:11px;cursor:pointer;transition:all 0.15s ease;`
      + `background:${isShotsActive ? '#282e3d' : '#1b202b'};color:${isShotsActive ? '#00d2ff' : '#94a3b8'};border:${isShotsActive ? '1px solid #00d2ff55' : '1px solid #2e3545'};`;
    defaultShotTabEl.title = 'Shot Edit：每台相机一条轨道（Imp Cam 导入的轨道是它下面的细轨道）。点击展开 / 折叠';
    const defLabelSpan = document.createElement('span');
    defLabelSpan.style.fontWeight = '600';
    defLabelSpan.textContent = 'Shot Edit';
    defaultShotTabEl.appendChild(defLabelSpan);
    defaultShotTabEl.onclick = () => {
      if (this.isCollapsed) {
        this.activeEditorMode = 'shots';
        this.setCollapsed(false);
        studioApp?.openShotEditPanel?.();
      } else if (this.activeEditorMode !== 'shots') {
        this.setEditorMode('shots');
        studioApp?.openShotEditPanel?.();
      } else {
        this.setCollapsed(true);
      }
    };
    leftTabsGroup.appendChild(defaultShotTabEl);
    this.tabsBar.appendChild(leftTabsGroup);

    // When Camera Shots tab is expanded: center all action icons ('+', '-', 'push', 'ripple', 'chain') in auto-arranged flex row without overlapping
    if (isShotsActive) {
      const shotsBtnGroup = document.createElement('div');
      shotsBtnGroup.id = 'camera-shots-tab-actions';
      shotsBtnGroup.className = 'track-header-center-btns shots-top-center-toolbar';

      const btnCsImpCam = document.createElement('button');
      btnCsImpCam.id = 'btn-camera-shot-imp-cam';
      btnCsImpCam.type = 'button';
      btnCsImpCam.className = 'track-header-btn track-push-btn';
      btnCsImpCam.title = 'Imp Cam：把另一台相机的镜头结果烘焙导入“选中轨道的相机”，成为它下面的一条细轨道（源相机不受影响；选中细轨道按 Delete 删除）';
      btnCsImpCam.textContent = 'Imp Cam';
      btnCsImpCam.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.openImportCameraShotDropdown?.(btnCsImpCam, e);
      };

      const btnCsBlade = document.createElement('button');
      btnCsBlade.id = 'btn-camera-shot-blade';
      btnCsBlade.type = 'button';
      btnCsBlade.className = 'track-header-btn track-push-btn' + (window.studioApp?.isShotBladeMode ? ' active' : '');
      btnCsBlade.title = '刻刀 (Blade)：点击轨道条把它切成同一条轨道上首尾相接的片段，保留相机与运镜（同一条轨道上的片段不会重叠）';
      btnCsBlade.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" style="width:13px;height:13px;pointer-events:none;"><path d="M12.6 2.2L13.8 3.4L6.8 10.4L3.2 11.2L2.2 13.8L4.8 12.8L12.6 2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><line x1="8" y1="2" x2="8" y2="14.5" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.5"/></svg>';
      btnCsBlade.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.toggleShotBladeMode?.();
      };

      const btnCsScale = document.createElement('button');
      btnCsScale.id = 'btn-camera-shot-scale';
      btnCsScale.type = 'button';
      btnCsScale.className = 'track-header-btn track-push-btn';
      btnCsScale.title = '时间缩放变速 (Scale — 点击对所选轨道应用/关闭时间缩放，拖动起止帧对数据进行加减速缩放)';
      btnCsScale.textContent = 'scale';
      btnCsScale.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.toggleScaleOnSelectedShots?.();
      };

      const btnCsRipple = document.createElement('button');
      btnCsRipple.id = 'btn-camera-shot-ripple';
      btnCsRipple.type = 'button';
      btnCsRipple.className = 'track-header-btn track-push-btn';
      btnCsRipple.title = '涟漪联动 (Ripple — 选中 2 个或更多 Shot 后点击建立联动关系，显示红色 [R] 标识；点击标识可取消联动)';
      btnCsRipple.textContent = 'ripple';
      btnCsRipple.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.applyRippleOnSelectedShots?.();
      };

      const btnCsChain = document.createElement('button');
      btnCsChain.id = 'btn-camera-shot-chain';
      btnCsChain.type = 'button';
      btnCsChain.className = 'track-header-btn track-push-btn';
      btnCsChain.title = '首尾帧相连 (Chain — 不改变相机本身的任何数据，仅对选中的多个 Shot 按时间刻度顺序自动首尾帧相连)';
      btnCsChain.textContent = 'chain';
      btnCsChain.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.snapSelectedShotToPrevShotEnd?.();
      };

      const btnCsMix = document.createElement('button');
      btnCsMix.id = 'btn-camera-shot-mix';
      btnCsMix.type = 'button';
      btnCsMix.className = 'track-header-btn track-push-btn';
      btnCsMix.title = 'Mix：同一台相机的两条轨道（主轨 ↔ Imp Cam 轨道）在重叠区间平滑转场；同一条轨道的片段之间、不同相机之间不做 Mix';
      btnCsMix.textContent = 'mix';
      btnCsMix.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.mixSelectedTwoShots?.();
      };

      const btnCsPush = document.createElement('button');
      btnCsPush.id = 'btn-camera-shot-push';
      btnCsPush.type = 'button';
      btnCsPush.className = 'track-header-btn track-push-btn';
      btnCsPush.title = '将选中轨道条 pick 的相机推送到单/双/四视窗预览 (Prev)';
      btnCsPush.textContent = 'prev';
      btnCsPush.onclick = (e) => {
        e.stopPropagation();
        window.studioApp?.pushSelectedShotsToViewports?.();
      };

      shotsBtnGroup.appendChild(btnCsImpCam);
      shotsBtnGroup.appendChild(btnCsBlade);
      shotsBtnGroup.appendChild(btnCsScale);
      shotsBtnGroup.appendChild(btnCsRipple);
      shotsBtnGroup.appendChild(btnCsChain);
      shotsBtnGroup.appendChild(btnCsMix);
      shotsBtnGroup.appendChild(btnCsPush);
      this.tabsBar.appendChild(shotsBtnGroup);

      const shotsRightSpacer = document.createElement('div');
      shotsRightSpacer.className = 'track-header-spacer shots-tab-right-spacer';
      shotsRightSpacer.style.flex = '1 1 0%';
      shotsRightSpacer.style.minWidth = '16px';
      this.tabsBar.appendChild(shotsRightSpacer);
      return;
    }

    if (!isCurvesActive) {
      return;
    }

    // Right-aligned auto-wrapping group: Fit + 缓动 (Easing) + 切线 (Tangent Mode)
    const rightToolsWrap = document.createElement('div');
    rightToolsWrap.className = 'curve-tabs-right-tools';
    rightToolsWrap.style.display = 'flex';
    rightToolsWrap.style.alignItems = 'center';
    rightToolsWrap.style.justifyContent = 'flex-end';
    rightToolsWrap.style.flexWrap = 'wrap';
    rightToolsWrap.style.gap = '6px';
    rightToolsWrap.style.marginLeft = 'auto';

    const addKeyBtn = document.createElement('button');
    addKeyBtn.id = 'btn-add-curve-keyframe';
    addKeyBtn.textContent = '+ 加帧';
    addKeyBtn.title = '在当前播放头帧位置为所选曲线插入关键帧 (或双击曲线任意位置直接添加关键帧)';
    addKeyBtn.style.background = 'rgba(16, 185, 129, 0.16)';
    addKeyBtn.style.color = '#34d399';
    addKeyBtn.style.border = '1px solid rgba(16, 185, 129, 0.5)';
    addKeyBtn.style.borderRadius = '4px';
    addKeyBtn.style.fontSize = '10px';
    addKeyBtn.style.fontWeight = '700';
    addKeyBtn.style.padding = '1px 7px';
    addKeyBtn.style.height = '22px';
    addKeyBtn.style.cursor = 'pointer';
    addKeyBtn.onclick = (e) => {
      e.stopPropagation();
      this.addKeyframeAtCurrentFrame();
    };
    rightToolsWrap.appendChild(addKeyBtn);

    const hasSelKnot = !!(this.selectedKnot || (Array.isArray(this.selectedKnots) && this.selectedKnots.length > 0));
    const delKeyBtn = document.createElement('button');
    delKeyBtn.id = 'btn-delete-curve-keyframe';
    delKeyBtn.textContent = '- 删帧';
    delKeyBtn.title = '删除当前选中的关键帧 (快捷键: Delete / Backspace)';
    delKeyBtn.style.background = hasSelKnot ? 'rgba(239, 68, 68, 0.22)' : 'rgba(148, 163, 184, 0.08)';
    delKeyBtn.style.color = hasSelKnot ? '#f87171' : '#64748b';
    delKeyBtn.style.border = hasSelKnot ? '1px solid rgba(239, 68, 68, 0.55)' : '1px solid #283042';
    delKeyBtn.style.borderRadius = '4px';
    delKeyBtn.style.fontSize = '10px';
    delKeyBtn.style.fontWeight = '700';
    delKeyBtn.style.padding = '1px 7px';
    delKeyBtn.style.height = '22px';
    delKeyBtn.style.cursor = hasSelKnot ? 'pointer' : 'default';
    delKeyBtn.onclick = (e) => {
      e.stopPropagation();
      this.deleteSelectedKnot();
    };
    rightToolsWrap.appendChild(delKeyBtn);

    const fitCurveBtn = document.createElement('button');
    fitCurveBtn.id = 'btn-fit-bezier-curve';
    fitCurveBtn.textContent = 'Fit';
    fitCurveBtn.title = '仅对当前选中的曲线进行高精度自适应贝塞尔拟合 (Fit Selected Curve to High-Precision Bezier Curve)';
    fitCurveBtn.style.background = 'rgba(56, 189, 248, 0.16)';
    fitCurveBtn.style.color = '#38bdf8';
    fitCurveBtn.style.border = '1px solid rgba(56, 189, 248, 0.5)';
    fitCurveBtn.style.borderRadius = '4px';
    fitCurveBtn.style.fontSize = '10px';
    fitCurveBtn.style.fontWeight = '700';
    fitCurveBtn.style.padding = '1px 8px';
    fitCurveBtn.style.height = '22px';
    fitCurveBtn.style.cursor = 'pointer';
    fitCurveBtn.onclick = (e) => {
      e.stopPropagation();
      this.fitDenseCurveToMinimalBezier();
    };
    rightToolsWrap.appendChild(fitCurveBtn);

    // 缓动 (Easing) moved between Fit and 切线
    const easingGroup = document.createElement('div');
    easingGroup.style.display = 'inline-flex';
    easingGroup.style.alignItems = 'center';
    easingGroup.style.gap = '5px';

    const easingLabel = document.createElement('span');
    easingLabel.textContent = '缓动 (Easing):';
    easingLabel.style.color = 'var(--text-muted)';
    easingLabel.style.fontSize = '11px';
    easingLabel.style.whiteSpace = 'nowrap';
    easingGroup.appendChild(easingLabel);

    const easingSelect = document.createElement('select');
    easingSelect.id = 'select-key-easing';
    easingSelect.style.height = '22px';
    easingSelect.style.background = '#181b24';
    easingSelect.style.border = '1px solid #334155';
    easingSelect.style.color = '#38bdf8';
    easingSelect.style.fontSize = '11px';
    easingSelect.style.borderRadius = '4px';
    easingSelect.style.padding = '1px 6px';
    easingSelect.style.outline = 'none';
    easingSelect.style.cursor = 'pointer';
    easingSelect.title = '切换选中关键帧或新建关键帧的缓动插值函数 (支持 12 种专业缓动)';

    const curEasing = this.selectedKnot?.key?.interpolation || this._lastSelectedEasing || 'smooth';
    const easingOpts = [
      { value: 'smooth', label: 'Smooth / Catmull-Rom (平滑)' },
      { value: 'bezier', label: 'Bezier (自定义切线)' },
      { value: 'ease', label: 'Ease (标准缓入缓出)' },
      { value: 'linear', label: 'Linear (线性匀速)' },
      { value: 'step', label: 'Hold / Step (定格阶跃)' },
      { value: 'ease_in', label: 'Ease In (加速渐入)' },
      { value: 'ease_out', label: 'Ease Out (减速渐出)' },
      { value: 'sine', label: 'Sine (正弦柔和缓动)' },
      { value: 'cubic', label: 'Cubic (三次方缓动)' },
      { value: 'quintic', label: 'Quintic (五次方强缓动)' },
      { value: 'expo', label: 'Expo (指数爆发缓动)' },
      { value: 'back', label: 'Back (弹性回拉过冲)' }
    ];
    for (const eo of easingOpts) {
      const opt = document.createElement('option');
      opt.value = eo.value;
      opt.textContent = eo.label;
      if (eo.value === curEasing) opt.selected = true;
      easingSelect.appendChild(opt);
    }
    easingSelect.addEventListener('change', (e) => {
      e.stopPropagation();
      this._lastSelectedEasing = e.target.value || 'smooth';
      this.applyEasingModeToSelection(this._lastSelectedEasing);
    });
    easingGroup.appendChild(easingSelect);
    rightToolsWrap.appendChild(easingGroup);

    const tanGroup = document.createElement('div');
    tanGroup.style.display = 'inline-flex';
    tanGroup.style.alignItems = 'center';
    tanGroup.style.gap = '3px';
    tanGroup.style.background = '#12151e';
    tanGroup.style.border = '1px solid #283042';
    tanGroup.style.borderRadius = '4px';
    tanGroup.style.padding = '2px 4px';

    const tanLabel = document.createElement('span');
    tanLabel.textContent = '切线:';
    tanLabel.style.fontSize = '10px';
    tanLabel.style.color = '#64748b';
    tanLabel.style.marginRight = '2px';
    tanGroup.appendChild(tanLabel);

    const curTanMode = this.selectedKnot?.key?.tangentMode || 'auto';
    const modes = [
      { id: 'auto', label: 'Auto', title: '自动平滑切线 (Catmull-Rom Auto - 仅作用于选中曲线/关键帧)' },
      { id: 'clamped', label: 'Clamped', title: '防过冲钳制切线 (Clamped - 仅作用于选中曲线/关键帧)' },
      { id: 'free', label: 'Free', title: '自由打断切线 (Free / Broken - 仅作用于选中曲线/关键帧)' },
      { id: 'aligned', label: 'Aligned', title: '对称对齐切线 (Aligned - 仅作用于选中曲线/关键帧)' },
      { id: 'flat', label: 'Flat', title: '水平零斜率切线 (Flat = 0 - 仅作用于选中曲线/关键帧)' },
      { id: 'vector', label: 'Vector', title: '线性指向切线 (Vector - 仅作用于选中曲线/关键帧)' }
    ];
    for (const m of modes) {
      const btn = document.createElement('button');
      btn.textContent = m.label;
      btn.title = m.title;
      const active = (curTanMode === m.id);
      btn.style.background = active ? 'rgba(0,210,255,0.2)' : 'transparent';
      btn.style.color = active ? '#00d2ff' : '#94a3b8';
      btn.style.border = active ? '1px solid rgba(0,210,255,0.45)' : '1px solid transparent';
      btn.style.borderRadius = '3px';
      btn.style.fontSize = '9px';
      btn.style.padding = '1px 5px';
      btn.style.cursor = 'pointer';
      btn.onclick = (e) => {
        e.stopPropagation();
        this.applyTangentModeToSelection(m.id);
      };
      tanGroup.appendChild(btn);
    }
    rightToolsWrap.appendChild(tanGroup);
    this.tabsBar.appendChild(rightToolsWrap);
  }

  getSelectedChannelKeys(rec = null) {
    const record = rec || this.getActiveRecord();
    if (!record) return [];
    const applicable = this.getApplicableChannels(record);
    const out = [];
    if (this.selectedChannelKeys && this.selectedChannelKeys.size > 0) {
      for (const k of this.selectedChannelKeys) {
        if (applicable[k] && applicable[k].enabled) out.push(k);
      }
    }
    if (out.length === 0 && this.selectedChannelKey && applicable[this.selectedChannelKey] && applicable[this.selectedChannelKey].enabled) {
      out.push(this.selectedChannelKey);
    }
    return out;
  }

  getDefaultChannelValue(rec, keyName, conf) {
    if (!rec || !rec.data) return 0;
    const c = conf || this.channelConfig[keyName];
    if (!c) return 0;
    if (c.track === 'position') {
      const idx = c.index >= 0 ? c.index : 0;
      if (rec.mesh && rec.mesh.position) {
        const arr = [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z];
        return parseFloat((arr[idx] || 0).toFixed(4));
      }
      return parseFloat(((rec.data.pos && rec.data.pos[idx]) || 0).toFixed(4));
    }
    if (c.track === 'rotation') {
      const idx = c.index >= 0 ? c.index : 0;
      if (rec.mesh && rec.mesh.rotation) {
        const arr = [
          rec.mesh.rotation.x * 180 / Math.PI,
          rec.mesh.rotation.y * 180 / Math.PI,
          rec.mesh.rotation.z * 180 / Math.PI
        ];
        return parseFloat((arr[idx] || 0).toFixed(4));
      }
      return parseFloat(((rec.data.rot && rec.data.rot[idx]) || 0).toFixed(4));
    }
    if (c.track === 'scale') {
      const idx = c.index >= 0 ? c.index : 0;
      if (rec.mesh && rec.mesh.scale) {
        const arr = [rec.mesh.scale.x, rec.mesh.scale.y, rec.mesh.scale.z];
        return parseFloat((arr[idx] !== undefined ? arr[idx] : 1).toFixed(4));
      }
      return parseFloat(((rec.data.scale && rec.data.scale[idx] !== undefined) ? rec.data.scale[idx] : 1).toFixed(4));
    }
    if (c.track === 'fov') {
      return parseFloat((rec.mesh?.fov || rec.data.fov || 50).toFixed(2));
    }
    if (c.track === 'intensity') {
      return parseFloat(((rec.mesh?.intensity !== undefined ? rec.mesh.intensity : rec.data.intensity) ?? 1).toFixed(2));
    }
    return 0;
  }

  ensureScalarChannelTrack(rec, keyName, conf = null) {
    if (!rec || !rec.data) return null;
    if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
      window.studioApp?.ensureDefaultCameraState?.(rec);
    }
    if (!conf) {
      conf = this.channelConfig[keyName] || this.getApplicableChannels(rec)?.[keyName];
    }
    if (!conf) return null;
    if (!rec.data.keyframes) rec.data.keyframes = {};
    const kfs = rec.data.keyframes;
    const totalF = Math.max(1, this.engine.totalFrames || 120);

    // 1. If already materialized as an independent scalar track (including empty array after deleting all knots), return it directly
    if (Array.isArray(kfs[keyName]) && (kfs[keyName].length === 0 || typeof kfs[keyName][0].value === 'number')) {
      if (rec.data.denseCurves && rec.data.denseCurves[keyName]) {
        delete rec.data.denseCurves[keyName];
      }
      if (kfs[keyName].length > 24 && !kfs[keyName]._wasAutoFitted) {
        const fitted = this.fitScalarTrackToCubicBezier(kfs[keyName]);
        fitted._wasAutoFitted = true;
        kfs[keyName] = fitted;
        if (conf.index < 0) kfs[conf.track] = fitted;
      }
      return kfs[keyName];
    }

    // 2. If denseCurves has exact composite samples for this channel, materialize from denseCurves[keyName] and fit if dense
    const dc = rec.data.denseCurves?.[keyName];
    if (Array.isArray(dc) && dc.length > 0) {
      let scalarTrack = [];
      for (let f = 0; f < dc.length && f <= totalF; f++) {
        if (dc[f] !== undefined) {
          scalarTrack.push({
            frame: f,
            value: parseFloat(Number(dc[f]).toFixed(4)),
            interpolation: 'smooth',
            tangentMode: 'auto'
          });
        }
      }
      if (scalarTrack.length > 20) {
        scalarTrack = this.fitScalarTrackToCubicBezier(scalarTrack);
      }
      scalarTrack._wasAutoFitted = true;
      kfs[keyName] = scalarTrack;
      if (conf.index < 0) kfs[conf.track] = scalarTrack;
      delete rec.data.denseCurves[keyName];
      return scalarTrack;
    }

    // 3. If shared Vec3 or scalar track (position, rotation, scale, fov) exists, extract all 3 sibling channels into kfs[track_x/y/z]
    const sharedTrack = kfs[conf.track];
    if (Array.isArray(sharedTrack) && sharedTrack.length > 0) {
      if (conf.index >= 0) {
        const suffixes = ['_x', '_y', '_z'];
        for (let cIdx = 0; cIdx < 3; cIdx++) {
          const sibKey = conf.track + suffixes[cIdx];
          if (!Array.isArray(kfs[sibKey])) {
            let sibArr = sharedTrack.map(k => ({
              frame: k.frame,
              value: parseFloat(Number(Array.isArray(k.value) ? k.value[cIdx] : k.value).toFixed(4)),
              interpolation: k.interpolation || 'smooth',
              tangentMode: k.tangentMode || 'auto',
              slope: Array.isArray(k.slopes) ? k.slopes[cIdx] : undefined,
              inSlope: Array.isArray(k.inSlopes) ? k.inSlopes[cIdx] : undefined,
              outSlope: Array.isArray(k.outSlopes) ? k.outSlopes[cIdx] : undefined
            }));
            if (sibArr.length > 24) {
              sibArr = this.fitScalarTrackToCubicBezier(sibArr);
            }
            sibArr._wasAutoFitted = true;
            kfs[sibKey] = sibArr;
          }
          if (rec.data.denseCurves && rec.data.denseCurves[sibKey]) {
            delete rec.data.denseCurves[sibKey];
          }
        }
        return kfs[keyName];
      } else {
        if (rec.data.denseCurves && rec.data.denseCurves[keyName]) {
          delete rec.data.denseCurves[keyName];
        }
        let sTrack = sharedTrack;
        if (sTrack.length > 24 && !sTrack._wasAutoFitted) {
          sTrack = this.fitScalarTrackToCubicBezier(sTrack);
          sTrack._wasAutoFitted = true;
        }
        kfs[keyName] = sTrack;
        kfs[conf.track] = sTrack;
        return sTrack;
      }
    }

    return null;
  }

  getChannelTrackInfo(rec, keyName, conf = null) {
    if (!rec || !rec.data) return { track: null, isScalar: true, index: -1, trackName: keyName };
    if (!conf) {
      conf = this.channelConfig[keyName] || this.getApplicableChannels(rec)?.[keyName];
    }
    if (!conf) return { track: null, isScalar: true, index: -1, trackName: keyName };
    const kfs = rec.data.keyframes || {};
    if (Array.isArray(kfs[keyName]) && (kfs[keyName].length === 0 || typeof kfs[keyName][0].value === 'number')) {
      if (kfs[keyName].length > 24 && !kfs[keyName]._wasAutoFitted) {
        const fitted = this.fitScalarTrackToCubicBezier(kfs[keyName]);
        fitted._wasAutoFitted = true;
        kfs[keyName] = fitted;
      }
      return { track: kfs[keyName], isScalar: true, index: -1, trackName: keyName };
    }
    const isCam = (rec.data.type === 'camera' || rec.data.type === 'camera_ref');
    const hasDense = Array.isArray(rec.data.denseCurves?.[keyName]) && rec.data.denseCurves[keyName].length > 0;
    const isCustomEditedCh = !!(rec.data.originalKeyframes?._customChannels?.[keyName]);
    if (isCam && hasDense && !isCustomEditedCh) {
      const origShared = rec.data.originalKeyframes?.[conf.track];
      if (Array.isArray(origShared) && origShared.length > 0) {
        return { track: origShared, isScalar: false, index: conf.index, trackName: conf.track };
      }
      return { track: null, isScalar: true, index: -1, trackName: keyName };
    }
    const hasShared = Array.isArray(kfs[conf.track]) && kfs[conf.track].length > 0;
    if (!isCam && (hasShared || hasDense)) {
      const matTrack = this.ensureScalarChannelTrack(rec, keyName, conf);
      if (Array.isArray(matTrack)) {
        return { track: matTrack, isScalar: true, index: -1, trackName: keyName };
      }
    } else if (isCam && hasShared && Array.isArray(rec.data.originalKeyframes?.[conf.track]) && rec.data.originalKeyframes[conf.track].length > 0) {
      return { track: kfs[conf.track], isScalar: false, index: conf.index, trackName: conf.track };
    }
    // 尚无关键帧的物体/相机不显示曲线和关键帧，保持为空
    return { track: null, isScalar: true, index: -1, trackName: keyName };
  }

  addKeyframeAtCurrentFrame() {
    const rec = this.getActiveRecord();
    if (!rec || !rec.data) return;
    const applicable = this.getApplicableChannels(rec);
    const selectedKeys = this.getSelectedChannelKeys(rec).filter(k => applicable[k] && applicable[k].enabled);
    const targetKeys = selectedKeys.length > 0
      ? selectedKeys
      : (this.selectedChannelKey && applicable[this.selectedChannelKey]?.enabled ? [this.selectedChannelKey] : []);
    if (targetKeys.length === 0) return;

    const frame = Math.round(this.engine.currentFrame || 0);
    if (!rec.data.keyframes) rec.data.keyframes = {};
    const addedKnots = [];

    for (const chKey of targetKeys) {
      const conf = applicable[chKey];
      if (!conf) continue;
      let track = this.ensureScalarChannelTrack(rec, chKey, conf);
      if (!track) {
        track = [];
        rec.data.keyframes[chKey] = track;
        if (conf.index < 0) rec.data.keyframes[conf.track] = track;
      }
      const defVal = this.getDefaultChannelValue(rec, chKey, conf);
      const val = track.length > 0
        ? parseFloat(this.engine.interpolateScalar(track, frame, defVal).toFixed(4))
        : defVal;
      let knot = track.find(k => Math.abs(k.frame - frame) < 1e-4);
      if (knot) {
        knot.value = val;
      } else {
        knot = { frame, value: val, interpolation: this._lastSelectedEasing || 'smooth', tangentMode: 'auto' };
        track.push(knot);
        track.sort((a, b) => a.frame - b.frame);
      }
      addedKnots.push({
        objId: rec.data.id,
        conf: { ...conf, keyName: chKey, track: chKey, index: -1 },
        key: knot,
        keyIndex: track.indexOf(knot),
        isScalar: true
      });
    }

    if (addedKnots.length > 0) {
      this.selectedKnots = addedKnots;
      this.selectedKnot = addedKnots[0];
      this.syncAfterChannelEdit(rec, targetKeys);
      this.renderTabs();
      this.draw();
      if (this.onCurveChange) this.onCurveChange();
    }
  }

  syncAfterChannelEdit(rec, editedChannelKeys = []) {
    if (!rec || !rec.data) return;
    const totalF = Math.max(1, this.engine.totalFrames || 120);
    const kfs = rec.data.keyframes || {};
    const rebuildVec3FromScalar = (vecName, fallbackArr) => {
      const kx = kfs[vecName + '_x'];
      const ky = kfs[vecName + '_y'];
      const kz = kfs[vecName + '_z'];
      if (!Array.isArray(kx) && !Array.isArray(ky) && !Array.isArray(kz)) return;
      const frameSet = new Set();
      if (Array.isArray(kx)) kx.forEach(k => frameSet.add(k.frame));
      if (Array.isArray(ky)) ky.forEach(k => frameSet.add(k.frame));
      if (Array.isArray(kz)) kz.forEach(k => frameSet.add(k.frame));
      const frames = Array.from(frameSet).sort((a, b) => a - b);
      if (frames.length === 0) {
        kfs[vecName] = [];
        return;
      }
      kfs[vecName] = frames.map(f => ({
        frame: f,
        value: [
          (Array.isArray(kx) && kx.length > 0) ? parseFloat(this.engine.interpolateScalar(kx, f, fallbackArr[0]).toFixed(4)) : fallbackArr[0],
          (Array.isArray(ky) && ky.length > 0) ? parseFloat(this.engine.interpolateScalar(ky, f, fallbackArr[1]).toFixed(4)) : fallbackArr[1],
          (Array.isArray(kz) && kz.length > 0) ? parseFloat(this.engine.interpolateScalar(kz, f, fallbackArr[2]).toFixed(4)) : fallbackArr[2]
        ],
        interpolation: 'smooth'
      }));
    };
    if (editedChannelKeys.some(k => k.startsWith('position'))) {
      rebuildVec3FromScalar('position', rec.data.pos || [0, 0, 0]);
    }
    if (editedChannelKeys.some(k => k.startsWith('rotation'))) {
      rebuildVec3FromScalar('rotation', rec.data.rot || [0, 0, 0]);
    }
    if (editedChannelKeys.some(k => k.startsWith('scale'))) {
      rebuildVec3FromScalar('scale', rec.data.scale || [1, 1, 1]);
    }
    if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
      window.studioApp?.ensureDefaultCameraState?.(rec);
      if (!rec.data.originalKeyframes) {
        rec.data.originalKeyframes = { position: [], rotation: [], fov: [] };
      }
      if (!rec.data.originalKeyframes._customChannels) {
        rec.data.originalKeyframes._customChannels = {};
      }
      // If camera previously had motionKeyframes (Layer 2) and user manually edits curves in Curve Editor,
      // promote sibling channels into originalKeyframes and clear motionKeyframes so Layer 1 + Layer 2 never double-add!
      if (rec.data.motionKeyframes) {
        const allCamChs = ['position_x', 'position_y', 'position_z', 'rotation_x', 'rotation_y', 'rotation_z', 'fov'];
        for (const ck of allCamChs) {
          this.ensureScalarChannelTrack(rec, ck);
          if (Array.isArray(rec.data.keyframes?.[ck])) {
            rec.data.originalKeyframes[ck] = JSON.parse(JSON.stringify(rec.data.keyframes[ck]));
            rec.data.originalKeyframes._customChannels[ck] = true;
          }
        }
        rebuildVec3FromScalar('position', rec.data.pos || [0, 1.25, 3.8]);
        rebuildVec3FromScalar('rotation', rec.data.rot || [-5.2, 0, 0]);
        rec.data.motionKeyframes = null;
      }
      for (const chKey of editedChannelKeys) {
        if (rec.data.denseCurves && rec.data.denseCurves[chKey]) {
          delete rec.data.denseCurves[chKey];
        }
        if (Array.isArray(rec.data.keyframes?.[chKey])) {
          rec.data.originalKeyframes[chKey] = JSON.parse(JSON.stringify(rec.data.keyframes[chKey]));
          rec.data.originalKeyframes._customChannels[chKey] = true;
        }
      }
      if (editedChannelKeys.some(k => k.startsWith('position')) && Array.isArray(rec.data.keyframes?.position)) {
        rec.data.originalKeyframes.position = JSON.parse(JSON.stringify(rec.data.keyframes.position));
      }
      if (editedChannelKeys.some(k => k.startsWith('rotation')) && Array.isArray(rec.data.keyframes?.rotation)) {
        rec.data.originalKeyframes.rotation = JSON.parse(JSON.stringify(rec.data.keyframes.rotation));
      }
      if (editedChannelKeys.includes('fov') && Array.isArray(rec.data.keyframes?.fov)) {
        rec.data.originalKeyframes.fov = JSON.parse(JSON.stringify(rec.data.keyframes.fov));
      }
      // Refresh camera trajectory array from evaluated channels so downstream outputs stay in sync
      const traj = [];
      for (let f = 0; f < totalF; f++) {
        const st = this.engine.evaluateObject(rec.data, f) || {};
        traj.push({
          frame: f,
          position: st.position || rec.data.pos || [0, 1.25, 3.8],
          rotation: st.rotation || rec.data.rot || [-5.2, 0, 0],
          fov: st.fov !== undefined ? st.fov : (rec.data.fov || 50)
        });
      }
      rec.data.trajectory = traj;
      if (window.studioApp?.recordCameraEditForActiveShotOrDefault) {
        window.studioApp.recordCameraEditForActiveShotOrDefault(rec.data.id, {
          motionKeyframes: rec.data.motionKeyframes,
          originalKeyframes: JSON.parse(JSON.stringify(rec.data.originalKeyframes)),
          keyframes: JSON.parse(JSON.stringify(rec.data.originalKeyframes))
        });
      }
    } else if (window.studioApp?.recordLocalOverride && Array.isArray(editedChannelKeys) && editedChannelKeys.length > 0) {
      const kfPatch = { ...(rec.data.keyframes ? JSON.parse(JSON.stringify(rec.data.keyframes)) : {}) };
      for (const chKey of editedChannelKeys) {
        if (Array.isArray(rec.data.keyframes?.[chKey])) {
          kfPatch[chKey] = JSON.parse(JSON.stringify(rec.data.keyframes[chKey]));
        }
      }
      if (Object.keys(kfPatch).length > 0) {
        window.studioApp.recordLocalOverride(rec.data.id, { keyframes: kfPatch });
      }
    }
    if (rec._boundActionClipEdit && window.studioApp?.syncEditedCurvesToCharacterActionClip) {
      window.studioApp.syncEditedCurvesToCharacterActionClip(rec, editedChannelKeys);
      return;
    }
    const state = this.engine.evaluateObject(rec.data, this.engine.currentFrame);
    if (state) this.sceneManager.updateObjectTransform(rec.data.id, state);
  }

  applyTangentModeToSelection(mode) {
    const rec = this.getActiveRecord();
    if (!rec || (!rec.data.keyframes && !rec.data.denseCurves)) return;
    const applicable = this.getApplicableChannels(rec);

    const setScalarKnotTangent = (k, tMode) => {
      if (!k) return;
      k.tangentMode = tMode;
      if (tMode === 'flat') {
        k.slope = 0;
        k.inSlope = 0;
        k.outSlope = 0;
      } else if (tMode === 'auto' || tMode === 'clamped' || tMode === 'vector') {
        delete k.slope;
        delete k.inSlope;
        delete k.outSlope;
      }
    };

    if (this.selectedKnot && this.selectedKnot.conf) {
      const chKey = this.selectedKnot.conf.keyName;
      const conf = applicable[chKey] || this.selectedKnot.conf;
      const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, conf);
      if (scalarTrack) {
        const targetK = scalarTrack.find(item => item.frame === this.selectedKnot.key?.frame) || scalarTrack[this.selectedKnot.keyIndex];
        if (targetK) {
          setScalarKnotTangent(targetK, mode);
          this.selectedKnot = { objId: rec.data.id, conf, key: targetK, keyIndex: scalarTrack.indexOf(targetK), isScalar: true };
        }
        this.syncAfterChannelEdit(rec, [chKey]);
      }
    } else {
      const selectedKeys = this.getSelectedChannelKeys(rec);
      if (selectedKeys.length === 0) return; // Strictly only apply to selected curves!
      for (const chKey of selectedKeys) {
        const conf = applicable[chKey];
        if (!conf) continue;
        const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, conf);
        if (Array.isArray(scalarTrack)) {
          scalarTrack.forEach(k => setScalarKnotTangent(k, mode));
        }
      }
      this.syncAfterChannelEdit(rec, selectedKeys);
    }

    this.renderTabs();
    this.draw();
    if (this.onCurveChange) this.onCurveChange();
  }

  applyEasingModeToSelection(easingMode) {
    this.engine.interpolationMode = easingMode;
    const rec = this.getActiveRecord();
    if (!rec || (!rec.data.keyframes && !rec.data.denseCurves)) return;
    const applicable = this.getApplicableChannels(rec);

    if (this.selectedKnot && this.selectedKnot.conf) {
      const chKey = this.selectedKnot.conf.keyName;
      const conf = applicable[chKey] || this.selectedKnot.conf;
      const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, conf);
      if (scalarTrack) {
        const targetK = scalarTrack.find(item => item.frame === this.selectedKnot.key?.frame) || scalarTrack[this.selectedKnot.keyIndex];
        if (targetK) {
          targetK.interpolation = easingMode;
          this.selectedKnot = { objId: rec.data.id, conf, key: targetK, keyIndex: scalarTrack.indexOf(targetK), isScalar: true };
        }
        this.syncAfterChannelEdit(rec, [chKey]);
      }
    } else {
      const selectedKeys = this.getSelectedChannelKeys(rec);
      if (selectedKeys.length === 0) return; // Strictly only apply to selected curves!
      for (const chKey of selectedKeys) {
        const conf = applicable[chKey];
        if (!conf) continue;
        const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, conf);
        if (Array.isArray(scalarTrack)) {
          scalarTrack.forEach(k => { k.interpolation = easingMode; });
        }
      }
      this.syncAfterChannelEdit(rec, selectedKeys);
    }

    this.draw();
    if (this.onCurveChange) this.onCurveChange();
  }

  /**
   * High-precision adaptive Cubic Hermite / Bezier curve fitter for a single 1D scalar channel track.
   * Combines extrema/inflection seeding, 2x2 least-squares tangent optimization per span,
   * adaptive subdivision to <0.6% amplitude error, and redundant knot pruning.
   */
  fitScalarTrackToCubicBezier(scalarTrack) {
    if (!Array.isArray(scalarTrack) || scalarTrack.length <= 2) return scalarTrack;
    const sorted = [...scalarTrack].sort((a, b) => a.frame - b.frame);
    const fStart = Math.round(sorted[0].frame);
    const fEnd = Math.round(sorted[sorted.length - 1].frame);
    if (fEnd <= fStart) return sorted;

    const N = fEnd - fStart + 1;
    const Y = new Float64Array(N);
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < N; i++) {
      const f = fStart + i;
      const v = this.engine.interpolateScalar(sorted, f, sorted[0].value);
      Y[i] = v;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    const valRange = maxV - minV;
    if (valRange < 1e-5) {
      return [
        { frame: fStart, value: parseFloat(Y[0].toFixed(4)), interpolation: 'bezier', tangentMode: 'flat', slope: 0, inSlope: 0, outSlope: 0 },
        { frame: fEnd, value: parseFloat(Y[N - 1].toFixed(4)), interpolation: 'bezier', tangentMode: 'flat', slope: 0, inSlope: 0, outSlope: 0 }
      ];
    }

    const getVal = (f) => Y[Math.max(0, Math.min(N - 1, Math.round(f) - fStart))];
    const fdSlope = (f) => {
      const f0 = Math.max(fStart, f - 1);
      const f1 = Math.min(fEnd, f + 1);
      return (getVal(f1) - getVal(f0)) / Math.max(1, f1 - f0);
    };

    // Solve optimal least-squares cubic Hermite tangents (m1Out, m2In) on [f1, f2] and compute max error
    const solveSegment = (f1, f2) => {
      const span = f2 - f1;
      const y1 = getVal(f1);
      const y2 = getVal(f2);
      if (span <= 1) {
        const s = y2 - y1;
        return { m1: s, m2: s, maxErr: 0, worstFrame: f1 };
      }

      const s1Prior = (getVal(Math.min(fEnd, f1 + 1)) - y1);
      const s2Prior = (y2 - getVal(Math.max(fStart, f2 - 1)));
      const reg = 1e-4;
      let a00 = reg;
      let a01 = 0;
      let a11 = reg;
      let b0 = reg * s1Prior;
      let b1 = reg * s2Prior;

      for (let f = f1 + 1; f < f2; f++) {
        const u = (f - f1) / span;
        const u2 = u * u;
        const u3 = u2 * u;
        const h00 = 2 * u3 - 3 * u2 + 1;
        const h01 = -2 * u3 + 3 * u2;
        const A = (u3 - 2 * u2 + u) * span;
        const B = (u3 - u2) * span;
        const r = getVal(f) - (h00 * y1 + h01 * y2);

        a00 += A * A;
        a01 += A * B;
        a11 += B * B;
        b0 += A * r;
        b1 += B * r;
      }

      const det = a00 * a11 - a01 * a01;
      let m1 = s1Prior;
      let m2 = s2Prior;
      if (Math.abs(det) > 1e-12) {
        m1 = (a11 * b0 - a01 * b1) / det;
        m2 = (a00 * b1 - a01 * b0) / det;
      }

      // Clamp extreme tangent slopes to prevent wild overshoot
      const maxSlope = (valRange / Math.max(1, span)) * 6.0;
      m1 = Math.max(-maxSlope, Math.min(maxSlope, m1));
      m2 = Math.max(-maxSlope, Math.min(maxSlope, m2));

      let maxErr = 0;
      let worstFrame = Math.round((f1 + f2) * 0.5);
      for (let f = f1 + 1; f < f2; f++) {
        const u = (f - f1) / span;
        const u2 = u * u;
        const u3 = u2 * u;
        const h00 = 2 * u3 - 3 * u2 + 1;
        const h10 = (u3 - 2 * u2 + u) * span;
        const h01 = -2 * u3 + 3 * u2;
        const h11 = (u3 - u2) * span;
        const yHat = h00 * y1 + h10 * m1 + h01 * y2 + h11 * m2;
        const err = Math.abs(yHat - getVal(f));
        if (err > maxErr) {
          maxErr = err;
          worstFrame = f;
        }
      }

      return { m1, m2, maxErr, worstFrame };
    };

    // 1. Seed initial knots with endpoints and prominent local extrema (peaks/valleys)
    const knotSet = new Set([fStart, fEnd]);
    for (let i = 1; i < N - 1; i++) {
      const dPrev = Y[i] - Y[i - 1];
      const dNext = Y[i + 1] - Y[i];
      if (dPrev * dNext < 0 && (Math.abs(dPrev) + Math.abs(dNext)) > valRange * 0.015) {
        knotSet.add(fStart + i);
      }
    }

    // 2. Adaptive subdivision until every cubic Hermite span fits within 0.6% of curve amplitude
    const tol = Math.max(1e-4, valRange * 0.006);
    const maxAllowedKnots = Math.min(28, Math.max(6, Math.ceil(N / 3)));

    for (let iter = 0; iter < 24; iter++) {
      const knots = Array.from(knotSet).sort((a, b) => a - b);
      if (knots.length >= maxAllowedKnots) break;
      let splitAdded = false;
      for (let i = 0; i < knots.length - 1; i++) {
        const f1 = knots[i];
        const f2 = knots[i + 1];
        if (f2 - f1 <= 1) continue;
        const seg = solveSegment(f1, f2);
        if (seg.maxErr > tol && seg.worstFrame > f1 && seg.worstFrame < f2) {
          knotSet.add(seg.worstFrame);
          splitAdded = true;
          if (knotSet.size >= maxAllowedKnots) break;
        }
      }
      if (!splitAdded) break;
    }

    // 3. Prune any redundant interior knots whose removal still satisfies the error tolerance
    let finalKnots = Array.from(knotSet).sort((a, b) => a - b);
    let i = 1;
    while (i < finalKnots.length - 1 && finalKnots.length > 2) {
      const fPrev = finalKnots[i - 1];
      const fNext = finalKnots[i + 1];
      const mergedSeg = solveSegment(fPrev, fNext);
      if (mergedSeg.maxErr <= tol * 1.15) {
        finalKnots.splice(i, 1);
      } else {
        i++;
      }
    }

    // 4. Solve final segments and construct Bezier keyframes with accurate inSlope & outSlope
    const segResults = [];
    for (let s = 0; s < finalKnots.length - 1; s++) {
      segResults.push(solveSegment(finalKnots[s], finalKnots[s + 1]));
    }

    return finalKnots.map((f, idx) => {
      const val = parseFloat(getVal(f).toFixed(4));
      const rawIn = (idx > 0) ? segResults[idx - 1].m2 : (segResults[0]?.m1 ?? fdSlope(f));
      const rawOut = (idx < segResults.length) ? segResults[idx].m1 : (segResults[segResults.length - 1]?.m2 ?? fdSlope(f));
      const inSlope = parseFloat(rawIn.toFixed(4));
      const outSlope = parseFloat(rawOut.toFixed(4));
      const diff = Math.abs(inSlope - outSlope);
      const scale = Math.max(0.02, Math.abs(inSlope) + Math.abs(outSlope));
      const isSmoothJoin = (idx === 0 || idx === finalKnots.length - 1) || (diff <= scale * 0.12);
      const avgSlope = parseFloat(((inSlope + outSlope) * 0.5).toFixed(4));

      return {
        frame: f,
        value: val,
        interpolation: 'bezier',
        tangentMode: isSmoothJoin ? 'aligned' : 'free',
        slope: isSmoothJoin ? avgSlope : outSlope,
        inSlope: isSmoothJoin ? avgSlope : inSlope,
        outSlope: isSmoothJoin ? avgSlope : outSlope
      };
    });
  }

  fitDenseCurveToMinimalBezier() {
    const rec = this.getActiveRecord();
    if (!rec || !rec.data) return;

    const applicable = this.getApplicableChannels(rec);
    const selectedKeys = this.getSelectedChannelKeys(rec);
    // Strictly apply Fit ONLY to the currently selected curve(s)
    if (selectedKeys.length === 0) return;

    const fittedKeys = [];
    for (const chKey of selectedKeys) {
      const conf = applicable[chKey];
      if (!conf) continue;
      const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, conf);
      if (Array.isArray(scalarTrack) && scalarTrack.length > 2) {
        const fitted = this.fitScalarTrackToCubicBezier(scalarTrack);
        rec.data.keyframes[chKey] = fitted;
        if (conf.index < 0) {
          rec.data.keyframes[conf.track] = fitted;
        }
        fittedKeys.push(chKey);
      }
    }

    if (fittedKeys.length === 0) return;

    this.syncAfterChannelEdit(rec, fittedKeys);

    // Select the second knot on the first fitted curve so its Bezier tangent handles appear immediately
    const firstChKey = fittedKeys[0];
    const conf = applicable[firstChKey];
    const tr = rec.data.keyframes[firstChKey];
    if (conf && Array.isArray(tr) && tr.length > 0) {
      const kIdx = Math.min(1, tr.length - 1);
      this.selectedKnot = { objId: rec.data.id, conf, key: tr[kIdx], keyIndex: kIdx, isScalar: true };
    }

    const easingSelect = document.getElementById('select-key-easing');
    if (easingSelect) easingSelect.value = 'bezier';

    this.renderTabs();
    this.draw();
    if (this.onCurveChange) this.onCurveChange();
  }

  renderChannels() {
    this.channelsSidebar.innerHTML = '';
    const record = this.getActiveRecord();
    if (!record) {
      this.channelsSidebar.innerHTML = '<span style="color:#64748b;font-size:11px;padding:6px;">No entity active</span>';
      return;
    }

    const title = document.createElement('div');
    title.style.fontSize = '10px';
    title.style.textTransform = 'uppercase';
    title.style.color = '#64748b';
    title.style.fontWeight = '700';
    title.style.padding = '4px 4px 6px 4px';
    title.style.display = 'flex';
    title.style.justifyContent = 'space-between';
    title.style.alignItems = 'center';
    title.innerHTML = '<span>Curves (曲线通道)</span>';

    const applicableChannels = this.getApplicableChannels(record);
    const appKeys = Object.keys(applicableChannels);

    const allBtn = document.createElement('span');
    const isAllSelected = (this.selectedChannelKeys && this.selectedChannelKeys.size === appKeys.length);
    allBtn.textContent = isAllSelected ? 'None (取消)' : 'All (全选)';
    allBtn.style.fontSize = '9px';
    allBtn.style.color = '#00d2ff';
    allBtn.style.cursor = 'pointer';
    allBtn.style.fontWeight = '600';
    allBtn.title = '全选或取消选择曲线通道';
    allBtn.onclick = (e) => {
      e.stopPropagation();
      if (isAllSelected) {
        this.selectedChannelKeys = new Set();
        this.selectedChannelKey = null;
      } else {
        this.selectedChannelKeys = new Set(appKeys);
        this.selectedChannelKey = appKeys[0] || null;
      }
      this.renderChannels();
      this.draw();
    };
    title.appendChild(allBtn);

    this.channelsSidebar.appendChild(title);

    for (const [key, conf] of Object.entries(applicableChannels)) {
      const isSelected = (this.selectedChannelKeys && this.selectedChannelKeys.has(key)) || (this.selectedChannelKey === key);

      const row = document.createElement('div');
      row.className = 'channel-item-row' + (isSelected ? ' selected' : '');
      row.style.display = 'flex';
      row.style.alignItems = 'center';
      row.style.gap = '6px';
      row.style.padding = '5px 6px';
      row.style.borderRadius = '4px';
      row.style.cursor = 'pointer';
      row.style.transition = 'all 0.12s ease';
      row.style.userSelect = 'none';

      if (isSelected) {
        row.style.background = '#222938';
        row.style.border = `1px solid ${conf.color}`;
        row.style.boxShadow = `inset 0 0 8px ${conf.color}33`;
      } else {
        row.style.background = conf.enabled ? '#171a23' : 'transparent';
        row.style.border = `1px solid ${conf.enabled ? '#262c3b' : 'transparent'}`;
      }

      row.innerHTML = `
        <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${conf.color};flex-shrink:0;"></span>
        <span style="font-size:11px;font-weight:${isSelected ? '700' : '400'};color:${conf.enabled ? (isSelected ? '#fff' : '#e2e8f0') : '#64748b'};flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${conf.label}</span>
        <input type="checkbox" ${conf.enabled ? 'checked' : ''} style="cursor:pointer;accent-color:${conf.color};margin:0;" title="Toggle visibility (显示/隐藏该曲线)">
      `;

      const chk = row.querySelector('input');
      chk.onclick = (e) => {
        e.stopPropagation();
        conf.enabled = chk.checked;
        if (!conf.enabled && this.selectedChannelKeys) {
          this.selectedChannelKeys.delete(key);
          if (this.selectedChannelKey === key) {
            this.selectedChannelKey = Array.from(this.selectedChannelKeys)[0] || null;
          }
        }
        this.renderChannels();
        this.draw();
      };

      row.onclick = (e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          if (!this.selectedChannelKeys) this.selectedChannelKeys = new Set();
          if (this.selectedChannelKeys.has(key)) {
            this.selectedChannelKeys.delete(key);
            if (this.selectedChannelKey === key) {
              this.selectedChannelKey = Array.from(this.selectedChannelKeys)[0] || null;
            }
          } else {
            this.selectedChannelKeys.add(key);
            this.selectedChannelKey = key;
            conf.enabled = true;
          }
        } else {
          if (this.selectedChannelKey === key && (!this.selectedChannelKeys || this.selectedChannelKeys.size === 1)) {
            this.selectedChannelKey = null;
            this.selectedChannelKeys = new Set();
          } else {
            this.selectedChannelKey = key;
            this.selectedChannelKeys = new Set([key]);
            conf.enabled = true;
          }
        }
        this.renderChannels();
        this.draw();
      };

      this.channelsSidebar.appendChild(row);
    }

    const selKeys = this.getSelectedChannelKeys(record);
    const fitBtn = document.createElement('button');
    fitBtn.className = 'btn-secondary';
    fitBtn.style.marginTop = 'auto';
    fitBtn.style.padding = '5px 8px';
    fitBtn.style.fontSize = '10px';
    fitBtn.style.fontWeight = '600';
    fitBtn.style.cursor = 'pointer';
    if (selKeys.length === 1) {
      const shortName = applicableChannels[selKeys[0]]?.label?.split(' ')[0] || 'Pos';
      fitBtn.textContent = `Fit ${shortName} (F)`;
    } else if (selKeys.length > 1) {
      fitBtn.textContent = `Fit Selected (${selKeys.length}) (F)`;
    } else {
      fitBtn.textContent = 'Fit Pos (F)';
    }
    fitBtn.title = '仅对当前选中的曲线自适应缩放视图范围 (快捷键 F)';
    fitBtn.onclick = () => this.fitView(true);
    this.channelsSidebar.appendChild(fitBtn);
  }

  getApplicableChannels(record) {
    const res = {};
    const type = record.data.type;

    if (type === 'light') {
      res.intensity = this.channelConfig.intensity;
      res.position_x = this.channelConfig.position_x;
      res.position_y = this.channelConfig.position_y;
      res.position_z = this.channelConfig.position_z;
    } else if (type === 'camera' || type === 'camera_ref') {
      res.fov = this.channelConfig.fov;
      res.position_x = this.channelConfig.position_x;
      res.position_y = this.channelConfig.position_y;
      res.position_z = this.channelConfig.position_z;
      res.rotation_x = this.channelConfig.rotation_x;
      res.rotation_y = this.channelConfig.rotation_y;
      res.rotation_z = this.channelConfig.rotation_z;
    } else {
      res.position_x = this.channelConfig.position_x;
      res.position_y = this.channelConfig.position_y;
      res.position_z = this.channelConfig.position_z;
      res.rotation_x = this.channelConfig.rotation_x;
      res.rotation_y = this.channelConfig.rotation_y;
      res.rotation_z = this.channelConfig.rotation_z;
      res.scale_x = this.channelConfig.scale_x;
      res.scale_y = this.channelConfig.scale_y;
      res.scale_z = this.channelConfig.scale_z;
      if (record.data?._actionClipExtraChannels && typeof record.data._actionClipExtraChannels === 'object') {
        for (const [ek, ev] of Object.entries(record.data._actionClipExtraChannels)) {
          if (ev) {
            if (!this.channelConfig[ek]) {
              this.channelConfig[ek] = { ...ev };
            }
            res[ek] = this.channelConfig[ek];
          }
        }
      }
    }

    for (const [k, v] of Object.entries(res)) {
      v.keyName = k;
    }
    return res;
  }
  getActiveRecord() {
    if (!this.activeTabId) return null;
    return this.sceneManager.sceneObjects.get(this.activeTabId);
  }

  // --- COORDINATE TRANSFORMATIONS ---

  frameToX(frame) {
    const w = this.canvas.width;
    const availW = Math.max(1, w - this.marginL - this.marginR);
    const range = (this.viewMaxFrame - this.viewMinFrame) || 1;
    return this.marginL + ((frame - this.viewMinFrame) / range) * availW;
  }

  xToFrame(x) {
    const w = this.canvas.width;
    const availW = Math.max(1, w - this.marginL - this.marginR);
    const range = (this.viewMaxFrame - this.viewMinFrame) || 1;
    const norm = (x - this.marginL) / availW;
    const f = this.viewMinFrame + norm * range;
    return Math.max(0, Math.min(Math.round(f), this.engine.totalFrames));
  }

  valToY(val) {
    const h = this.canvas.height;
    const availH = Math.max(1, h - this.marginT - this.marginB);
    const range = (this.viewMaxY - this.viewMinY) || 1;
    const norm = (val - this.viewMinY) / range;
    return (h - this.marginB) - norm * availH;
  }

  yToVal(y) {
    const h = this.canvas.height;
    const availH = Math.max(1, h - this.marginT - this.marginB);
    const norm = ((h - this.marginB) - y) / availH;
    return this.viewMinY + norm * (this.viewMaxY - this.viewMinY);
  }

  fitView(onlySelectedChannel = false) {
    const record = this.getActiveRecord();
    if (!record) return;

    let minV = Infinity;
    let maxV = -Infinity;
    const applicable = this.getApplicableChannels(record);

    // 当用户点击 Fit Pos (F) 或按快捷键 F (onlySelectedChannel = true) 时，仅对选中的曲线生效；
    // 初始化或切换物体标签时 (onlySelectedChannel = false)，自适应显示全部已启用的曲线
    const selectedKeys = this.getSelectedChannelKeys(record).filter(
      k => applicable[k] && applicable[k].enabled
    );

    const channelsToFit = (onlySelectedChannel && selectedKeys.length > 0)
      ? selectedKeys
      : Object.keys(applicable).filter(k => applicable[k].enabled);

    for (const keyName of channelsToFit) {
      const conf = applicable[keyName];
      if (!conf) continue;
      const dense = record.data.denseCurves ? record.data.denseCurves[keyName] : null;
      if (dense && Array.isArray(dense) && dense.length > 0) {
        for (let f = 0; f < dense.length && f <= this.engine.totalFrames; f++) {
          const val = dense[f];
          if (val < minV) minV = val;
          if (val > maxV) maxV = val;
        }
      }
      const trackInfo = this.getChannelTrackInfo(record, keyName, conf);
      const track = trackInfo ? trackInfo.track : null;
      if (track && track.length > 0) {
        for (const k of track) {
          const val = trackInfo.index >= 0 ? k.value[trackInfo.index] : k.value;
          if (typeof val === "number" && !Number.isNaN(val)) {
            if (val < minV) minV = val;
            if (val > maxV) maxV = val;
          }
        }
      }
    }

    if (minV !== Infinity && maxV !== -Infinity) {
      const span = maxV - minV;
      const pad = span > 0.001 ? span * 0.25 : 1.0;
      this.viewMinY = parseFloat((minV - pad).toFixed(2));
      this.viewMaxY = parseFloat((maxV + pad).toFixed(2));
    } else {
      this.viewMinY = -5;
      this.viewMaxY = 10;
    }

    this.viewMinFrame = this.engine.startFrame || 0;
    this.viewMaxFrame = this.engine.totalFrames || 120;
    this.draw();
  }

  // --- EVENTS & CURVE INTERACTION ---

  getCanvasCoords(e) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? (this.canvas.width / rect.width) : 1;
    const scaleY = rect.height > 0 ? (this.canvas.height / rect.height) : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY
    };
  }

  initEvents() {
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvas.addEventListener("dragstart", (e) => e.preventDefault());
    this.canvas.addEventListener("pointerdown", (e) => {
      try {
        if (e.pointerId != null) this.canvas.setPointerCapture(e.pointerId);
      } catch (err) {}
      this.onMouseDown(e);
    });
    this.canvas.addEventListener("pointerup", (e) => {
      try {
        if (e.pointerId != null && this.canvas.hasPointerCapture?.(e.pointerId)) {
          this.canvas.releasePointerCapture(e.pointerId);
        }
      } catch (err) {}
      this.onMouseUp(e);
    });
    this.canvas.addEventListener("pointercancel", (e) => {
      try {
        if (e.pointerId != null && this.canvas.hasPointerCapture?.(e.pointerId)) {
          this.canvas.releasePointerCapture(e.pointerId);
        }
      } catch (err) {}
      this.onMouseUp(e);
    });
    this.canvas.addEventListener("lostpointercapture", () => {
      this.onMouseUp();
    });
    if (this.mainWorkspace) {
      this.mainWorkspace.addEventListener("pointerdown", () => {
        if (window.studioApp && this.activeEditorMode === "curves") {
          window.studioApp.activeSelectionContext = "curve_editor";
        }
      });
    }
    window.addEventListener("pointermove", (e) => this.onMouseMove(e));
    window.addEventListener("pointerup", (e) => this.onMouseUp(e));
    window.addEventListener("mouseup", (e) => this.onMouseUp(e));
    window.addEventListener("blur", () => this.onMouseUp());
    this.canvas.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.canvas.addEventListener("dblclick", (e) => this.onDoubleClick(e));

    window.addEventListener("keydown", (e) => {
      if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) || e.target?.isContentEditable) return;
      if (e.key.toLowerCase() === "f") {
        this.fitView(true);
      } else if ((e.key === "Delete" || e.key === "Backspace") && (this.selectedKnot || (Array.isArray(this.selectedKnots) && this.selectedKnots.length > 0))) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (window.studioApp) {
          window.studioApp.activeSelectionContext = "curve_editor";
        }
        this.deleteSelectedKnot();
      }
    });

    window.addEventListener("resize", () => this.resize());
    if (this.canvasWrapper && typeof ResizeObserver !== "undefined") {
      this._canvasResizeObserver = new ResizeObserver(() => {
        if (!this.isCollapsed && this.activeEditorMode === "curves") {
          this.resize();
        }
      });
      this._canvasResizeObserver.observe(this.canvasWrapper);
    }

    const easingSelect = document.getElementById("select-key-easing");
    if (easingSelect) {
      easingSelect.addEventListener("change", (e) => {
        this.applyEasingModeToSelection(e.target.value || "smooth");
      });
    }
  }

  isKnotInSelection(keyName, keyObj) {
    if (!keyObj) return false;
    if (this.selectedKnot && this.selectedKnot.conf?.keyName === keyName && (this.selectedKnot.key === keyObj || Math.abs((this.selectedKnot.key?.frame ?? -999) - keyObj.frame) < 1e-4)) {
      return true;
    }
    if (Array.isArray(this.selectedKnots) && this.selectedKnots.length > 0) {
      return this.selectedKnots.some(sk => sk && sk.conf?.keyName === keyName && (sk.key === keyObj || Math.abs((sk.key?.frame ?? -999) - keyObj.frame) < 1e-4));
    }
    return false;
  }

  deleteSelectedKnot() {
    const knotsToDelete = (Array.isArray(this.selectedKnots) && this.selectedKnots.length > 0)
      ? [...this.selectedKnots]
      : (this.selectedKnot ? [this.selectedKnot] : []);
    if (knotsToDelete.length === 0) return;

    const rec = this.getActiveRecord();
    if (!rec || (!rec.data.keyframes && !rec.data.denseCurves)) return;

    const applicable = this.getApplicableChannels(rec);
    const editedChannels = new Set();
    for (const knotItem of knotsToDelete) {
      if (!knotItem || !knotItem.conf?.keyName || !knotItem.key) continue;
      const chKey = knotItem.conf.keyName;
      const track = this.ensureScalarChannelTrack(rec, chKey, applicable[chKey] || knotItem.conf);
      if (!track) continue;
      const idx = track.findIndex(k => k === knotItem.key || Math.abs(k.frame - knotItem.key.frame) < 1e-4);
      if (idx >= 0) {
        track.splice(idx, 1);
        editedChannels.add(chKey);
      }
    }

    this.selectedKnot = null;
    this.selectedKnots = [];
    if (editedChannels.size > 0) {
      this.syncAfterChannelEdit(rec, Array.from(editedChannels));
      const state = this.engine.evaluateObject(rec.data, this.engine.currentFrame);
      if (state && !rec._boundActionClipEdit) {
        this.sceneManager.updateObjectTransform(rec.data.id, state);
      }
      if (this.sceneManager.inspectorUpdateCallback) {
        this.sceneManager.inspectorUpdateCallback();
      }
    }
    this.renderTabs();
    this.draw();
    if (this.onCurveChange) this.onCurveChange();
  }

  resize() {
    const w = this.canvasWrapper?.clientWidth || 800;
    const h = this.canvasWrapper?.clientHeight || 200;
    if (w > 10 && h > 10) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.draw();
  }

  onMouseDown(e) {
    try {
      this.canvas.focus({ preventScroll: true });
    } catch (err) {}
    if (window.studioApp && this.activeEditorMode === "curves") {
      window.studioApp.activeSelectionContext = "curve_editor";
    }

    const { x, y } = this.getCanvasCoords(e);
    this._downClientX = e.clientX;
    this._downClientY = e.clientY;
    this._knotDragHasMoved = false;

    // 1. Middle button (MMB) or Alt+LMB -> Pan graph horizontally and vertically
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      e.preventDefault();
      this.isPanning = true;
      this.panStartX = x;
      this.panStartY = y;
      this.canvas.style.cursor = "grabbing";
      return;
    }

    // 2. Right button (RMB) -> Zoom graph with viewport-style smooth damping
    if (e.button === 2) {
      e.preventDefault();
      this.isZooming = true;
      this.zoomStartX = x;
      this.zoomStartY = y;
      this.canvas.style.cursor = "ns-resize";
      return;
    }

    if (e.button !== 0) return;
    e.preventDefault();

    // 3. Click in top Frame Ruler header: scrubs Playhead
    if (y <= this.marginT) {
      this.isScrubbing = true;
      this.engine.setFrame(this.xToFrame(x));
      return;
    }

    const rec = this.getActiveRecord();
    const applicable = rec ? this.getApplicableChannels(rec) : {};

    // 4. Check if clicking on an active Tangent Handle of selected keyframe
    const handleHit = this.hitTestHandle(x, y);
    if (handleHit) {
      if (rec && handleHit.knotInfo?.conf?.keyName) {
        const chKey = handleHit.knotInfo.conf.keyName;
        const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, applicable[chKey] || handleHit.knotInfo.conf);
        if (scalarTrack) {
          const targetF = handleHit.knotInfo.key.frame;
          const newIdx = scalarTrack.findIndex(k => Math.abs(k.frame - targetF) < 1e-4);
          if (newIdx >= 0) {
            handleHit.knotInfo.key = scalarTrack[newIdx];
            handleHit.knotInfo.keyIndex = newIdx;
            handleHit.knotInfo.conf = { ...handleHit.knotInfo.conf, track: chKey, index: -1 };
          }
        }
      }
      this.draggedHandle = handleHit;
      return;
    }

    // 5. Check if clicking on an existing curve knot
    const knotHit = this.hitTestKnot(x, y);
    if (knotHit) {
      const alreadyInMulti = this.isKnotInSelection(knotHit.conf?.keyName, knotHit.key) && this.selectedKnots.length > 1 && !e.shiftKey && !e.ctrlKey && !e.metaKey;
      if (rec && knotHit.conf && knotHit.conf.keyName) {
        const chKey = knotHit.conf.keyName;
        this.selectedChannelKey = chKey;
        if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !alreadyInMulti) {
          this.selectedChannelKeys.clear();
        }
        this.selectedChannelKeys.add(chKey);
        const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, applicable[chKey] || knotHit.conf);
        if (scalarTrack) {
          const targetF = knotHit.key.frame;
          const newIdx = scalarTrack.findIndex(k => Math.abs(k.frame - targetF) < 1e-4);
          if (newIdx >= 0) {
            knotHit.key = scalarTrack[newIdx];
            knotHit.keyIndex = newIdx;
            knotHit.conf = { ...knotHit.conf, track: chKey, index: -1 };
          }
        }
      }
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        const existIdx = this.selectedKnots.findIndex(sk => sk.conf?.keyName === knotHit.conf?.keyName && Math.abs(sk.key.frame - knotHit.key.frame) < 1e-4);
        if (existIdx >= 0) {
          this.selectedKnots.splice(existIdx, 1);
        } else {
          this.selectedKnots.push(knotHit);
        }
        this.selectedKnot = this.selectedKnots[this.selectedKnots.length - 1] || null;
      } else if (!alreadyInMulti) {
        this.selectedKnot = knotHit;
        this.selectedKnots = [knotHit];
      } else {
        this.selectedKnot = knotHit;
      }

      // Materialize all selected knots so multi-knot drag always references live scalar keyframe objects
      if (rec && Array.isArray(this.selectedKnots)) {
        for (const sk of this.selectedKnots) {
          if (!sk || !sk.conf?.keyName || !sk.key) continue;
          const skCh = sk.conf.keyName;
          const sTrack = this.ensureScalarChannelTrack(rec, skCh, applicable[skCh] || sk.conf);
          if (sTrack) {
            const idx = sTrack.findIndex(k => k === sk.key || Math.abs(k.frame - sk.key.frame) < 1e-4);
            if (idx >= 0) {
              sk.key = sTrack[idx];
              sk.keyIndex = idx;
              sk.conf = { ...sk.conf, track: skCh, index: -1 };
            }
          }
        }
      }

      this.draggedKnot = knotHit;
      this._dragStartFrame = knotHit.key.frame;
      this._dragStartVal = knotHit.conf.index >= 0 ? knotHit.key.value[knotHit.conf.index] : knotHit.key.value;
      this._multiDragSnapshot = this.selectedKnots.map(sk => ({
        knot: sk,
        initFrame: sk.key.frame,
        initVal: typeof (sk.conf.index >= 0 ? sk.key.value[sk.conf.index] : sk.key.value) === "number"
          ? (sk.conf.index >= 0 ? sk.key.value[sk.conf.index] : sk.key.value)
          : 0
      }));
      const easingSelect = document.getElementById("select-key-easing");
      if (easingSelect && knotHit.key?.interpolation) {
        easingSelect.value = knotHit.key.interpolation;
      }
      this.draw();
      return;
    }

    // 6. Clicked in empty graph workspace: start left-mouse drag marquee box selection
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
      this.selectedKnot = null;
      this.selectedKnots = [];
    }
    this.isBoxSelecting = true;
    this.boxSelectStart = { x, y };
    this.boxSelectEnd = { x, y };
    this.draw();
  }

  onMouseMove(e) {
    // Auto-release safety guard: if mouse button was released outside canvas/iframe, immediately end any active drag/pan/zoom/box-select!
    if (e.buttons !== undefined) {
      if ((this.draggedKnot || this.draggedHandle || this.isBoxSelecting || this.isScrubbing) && (e.buttons & 1) === 0) {
        this.onMouseUp(e);
        return;
      }
      if (this.isPanning && (e.buttons & 4) === 0 && !((e.buttons & 1) !== 0 && e.altKey)) {
        this.onMouseUp(e);
        return;
      }
      if (this.isZooming && (e.buttons & 2) === 0) {
        this.onMouseUp(e);
        return;
      }
    }

    const { x, y } = this.getCanvasCoords(e);

    // A. Middle Mouse Drag -> Pan graph in X and Y (exact 1:1 screen-to-graph mapping)
    if (this.isPanning) {
      const deltaX = x - this.panStartX;
      const deltaY = y - this.panStartY;
      this.panStartX = x;
      this.panStartY = y;

      const availW = Math.max(1, this.canvas.width - this.marginL - this.marginR);
      const availH = Math.max(1, this.canvas.height - this.marginT - this.marginB);
      const frameRange = this.viewMaxFrame - this.viewMinFrame;
      const valRange = this.viewMaxY - this.viewMinY;

      const shiftF = (deltaX / availW) * frameRange;
      const shiftV = (deltaY / availH) * valRange;

      this.viewMinFrame -= shiftF;
      this.viewMaxFrame -= shiftF;
      this.viewMinY += shiftV;
      this.viewMaxY += shiftV;

      this.canvas.style.cursor = "grabbing";
      this.draw();
      return;
    }

    // B. Right Mouse Drag -> Zoom graph in X and Y (exponential dampening matching viewport)
    if (this.isZooming) {
      const deltaX = x - this.zoomStartX;
      const deltaY = y - this.zoomStartY;
      this.zoomStartX = x;
      this.zoomStartY = y;

      const factorY = Math.exp(-deltaY * 0.005);
      const valMid = (this.viewMinY + this.viewMaxY) / 2;
      const valHalf = (this.viewMaxY - this.viewMinY) / 2 * factorY;
      this.viewMinY = valMid - valHalf;
      this.viewMaxY = valMid + valHalf;

      if (Math.abs(deltaX) > 0.5) {
        const factorX = Math.exp(-deltaX * 0.005);
        const frameMid = (this.viewMinFrame + this.viewMaxFrame) / 2;
        const frameHalf = (this.viewMaxFrame - this.viewMinFrame) / 2 * factorX;
        this.viewMinFrame = frameMid - frameHalf;
        this.viewMaxFrame = frameMid + frameHalf;
      }

      this.canvas.style.cursor = "ns-resize";
      this.draw();
      return;
    }

    // C. Dragging Tangent Handle to fine-tune curve curvature (strictly on the selected curve!)
    if (this.draggedHandle) {
      if (!this._knotDragHasMoved) {
        const moveDist = Math.hypot((e.clientX || 0) - (this._downClientX || 0), (e.clientY || 0) - (this._downClientY || 0));
        if (moveDist < 2) return;
        this._knotDragHasMoved = true;
      }
      const { knotInfo, handleType } = this.draggedHandle;
      const { conf, key } = knotInfo;
      const val = conf.index >= 0 ? key.value[conf.index] : key.value;
      const kx = this.frameToX(key.frame);
      const ky = this.valToY(val);

      let dx = x - kx;
      let dy = y - ky;
      if (handleType === "in") {
        dx = -dx;
        dy = -dy;
      }

      const targetScreenX = kx + dx;
      const targetScreenY = ky + dy;
      const targetFrame = this.xToFrame(targetScreenX);
      const targetVal = this.yToVal(targetScreenY);

      const recEarly = this.getActiveRecord();
      if (recEarly && recEarly.data.denseCurves && conf.keyName) {
        delete recEarly.data.denseCurves[conf.keyName];
      }
      const dF = targetFrame - key.frame;
      if (Math.abs(dF) > 0.01) {
        const slope = parseFloat(((targetVal - val) / dF).toFixed(4));
        if (!key.interpolation || key.interpolation !== "bezier") {
          key.interpolation = "bezier";
        }
        const tMode = key.tangentMode || "aligned";
        if (conf.index >= 0) {
          if (!key.slopes) key.slopes = [0, 0, 0];
          if (tMode === "free") {
            if (!key.inSlopes) key.inSlopes = [...key.slopes];
            if (!key.outSlopes) key.outSlopes = [...key.slopes];
            if (handleType === "in") key.inSlopes[conf.index] = slope;
            else key.outSlopes[conf.index] = slope;
          } else {
            key.tangentMode = "aligned";
            key.slopes[conf.index] = slope;
            if (key.inSlopes) key.inSlopes[conf.index] = slope;
            if (key.outSlopes) key.outSlopes[conf.index] = slope;
          }
        } else {
          if (tMode === "free") {
            if (handleType === "in") key.inSlope = slope;
            else key.outSlope = slope;
          } else {
            key.tangentMode = "aligned";
            key.slope = slope;
            key.inSlope = slope;
            key.outSlope = slope;
          }
        }
      }

      const rec = this.getActiveRecord();
      if (rec) {
        if (conf.keyName) this.syncAfterChannelEdit(rec, [conf.keyName]);
        if (!rec._boundActionClipEdit) {
          const state = this.engine.evaluateObject(rec.data, this.engine.currentFrame);
          this.sceneManager.updateObjectTransform(rec.data.id, state);
        }
        if (this.sceneManager.inspectorUpdateCallback) {
          this.sceneManager.inspectorUpdateCallback();
        }
      }

      this.draw();
      return;
    }

    // C2. Marquee Box Selection of Multiple Keyframe Knots
    if (this.isBoxSelecting && this.boxSelectStart) {
      this.boxSelectEnd = { x, y };
      const minX = Math.min(this.boxSelectStart.x, x);
      const maxX = Math.max(this.boxSelectStart.x, x);
      const minY = Math.min(this.boxSelectStart.y, y);
      const maxY = Math.max(this.boxSelectStart.y, y);
      const rec = this.getActiveRecord();
      if (rec && rec.data && (maxX - minX > 3 || maxY - minY > 3)) {
        const applicable = this.getApplicableChannels(rec);
        const hits = [];
        const hitChannelKeys = new Set();
        for (const [keyName, conf] of Object.entries(applicable)) {
          if (!conf.enabled) continue;
          const trackInfo = this.getChannelTrackInfo(rec, keyName, conf);
          const track = trackInfo ? trackInfo.track : null;
          if (!track || track.length === 0) continue;
          for (let i = 0; i < track.length; i++) {
            const k = track[i];
            const val = trackInfo.index >= 0 ? k.value[trackInfo.index] : k.value;
            const kx = this.frameToX(k.frame);
            const ky = this.valToY(val);
            if (kx >= minX && kx <= maxX && ky >= minY && ky <= maxY) {
              hits.push({
                objId: rec.data.id,
                conf: { ...conf, keyName, track: trackInfo.trackName, index: trackInfo.index },
                key: k,
                keyIndex: i
              });
              hitChannelKeys.add(keyName);
            }
          }
        }
        const materializedHits = [];
        for (const h of hits) {
          const chKey = h.conf.keyName;
          const scalarTrack = this.ensureScalarChannelTrack(rec, chKey, applicable[chKey]);
          if (scalarTrack) {
            const kIdx = scalarTrack.findIndex(k => Math.abs(k.frame - h.key.frame) < 1e-4);
            if (kIdx >= 0) {
              materializedHits.push({
                objId: rec.data.id,
                conf: { ...h.conf, track: chKey, index: -1 },
                key: scalarTrack[kIdx],
                keyIndex: kIdx
              });
            }
          }
        }
        this.selectedKnots = materializedHits;
        this.selectedKnot = materializedHits[0] || null;
        if (hitChannelKeys.size > 0) {
          this.selectedChannelKeys = hitChannelKeys;
          this.selectedChannelKey = Array.from(hitChannelKeys)[0];
        }
      }
      this.draw();
      return;
    }

    // D. Dragging Keyframe Knot(s) to adjust position in time/value
    if (this.draggedKnot) {
      if (!this._knotDragHasMoved) {
        const moveDist = Math.hypot((e.clientX || 0) - (this._downClientX || 0), (e.clientY || 0) - (this._downClientY || 0));
        if (moveDist < 3) return;
        this._knotDragHasMoved = true;
      }
      const rec = this.getActiveRecord();
      const newFrame = this.xToFrame(x);
      const newVal = parseFloat(this.yToVal(y).toFixed(3));
      const editedChs = new Set();

      if (Array.isArray(this._multiDragSnapshot) && this._multiDragSnapshot.length > 1) {
        const anchorSnap = this._multiDragSnapshot.find(s => s.knot === this.draggedKnot) || this._multiDragSnapshot[0];
        const deltaF = newFrame - anchorSnap.initFrame;
        const deltaV = newVal - anchorSnap.initVal;
        for (const snap of this._multiDragSnapshot) {
          const sk = snap.knot;
          if (!sk || !sk.key || !sk.conf) continue;
          if (rec && rec.data.denseCurves && sk.conf.keyName) {
            delete rec.data.denseCurves[sk.conf.keyName];
          }
          sk.key.frame = Math.max(0, Math.min(this.engine.totalFrames || 120, Math.round(snap.initFrame + deltaF)));
          const updatedV = parseFloat((snap.initVal + deltaV).toFixed(3));
          if (sk.conf.index >= 0 && Array.isArray(sk.key.value)) {
            sk.key.value[sk.conf.index] = updatedV;
          } else {
            sk.key.value = updatedV;
          }
          if (sk.conf.keyName) editedChs.add(sk.conf.keyName);
        }
      } else {
        const { conf, key } = this.draggedKnot;
        if (rec && rec.data.denseCurves && conf.keyName) {
          delete rec.data.denseCurves[conf.keyName];
        }
        key.frame = newFrame;
        if (conf.index >= 0 && Array.isArray(key.value)) {
          key.value[conf.index] = newVal;
        } else {
          key.value = newVal;
        }
        if (conf.keyName) editedChs.add(conf.keyName);
      }

      if (rec) {
        for (const ck of editedChs) {
          const tr = rec.data?.keyframes?.[ck];
          if (Array.isArray(tr)) {
            tr.sort((a, b) => a.frame - b.frame);
          }
        }
        if (this.selectedKnot && this.selectedKnot.conf?.keyName) {
          const tr = rec.data?.keyframes?.[this.selectedKnot.conf.keyName];
          if (Array.isArray(tr)) {
            const nIdx = tr.indexOf(this.selectedKnot.key);
            if (nIdx >= 0) this.selectedKnot.keyIndex = nIdx;
          }
        }
        if (editedChs.size > 0) this.syncAfterChannelEdit(rec, Array.from(editedChs));
        if (!rec._boundActionClipEdit) {
          const state = this.engine.evaluateObject(rec.data, this.engine.currentFrame);
          this.sceneManager.updateObjectTransform(rec.data.id, state);
        }
        if (this.sceneManager.inspectorUpdateCallback) {
          this.sceneManager.inspectorUpdateCallback();
        }
      }

      this.canvas.style.cursor = "grabbing";
      this.draw();
      return;
    }

    // E. Scrubbing playhead along Frame Ruler
    if (this.isScrubbing) {
      this.engine.setFrame(this.xToFrame(x));
      return;
    }

    // Hover state management
    const prevHoverKnot = this.hoveredKnot;
    const prevHoverHandle = this.hoveredHandle;

    this.hoveredHandle = this.hitTestHandle(x, y);
    this.hoveredKnot = this.hoveredHandle ? null : this.hitTestKnot(x, y);

    if (this.hoveredHandle) {
      this.canvas.style.cursor = "grab";
    } else if (this.hoveredKnot) {
      this.canvas.style.cursor = "pointer";
    } else if (y <= this.marginT) {
      this.canvas.style.cursor = "ew-resize";
    } else {
      this.canvas.style.cursor = "default";
    }

    if (prevHoverKnot !== this.hoveredKnot || prevHoverHandle !== this.hoveredHandle) {
      this.draw();
    }
  }

  onMouseUp() {
    let needsUiRefresh = false;
    if (this.isBoxSelecting) {
      this.isBoxSelecting = false;
      this.boxSelectStart = null;
      this.boxSelectEnd = null;
      needsUiRefresh = true;
    }
    if (this.draggedKnot) {
      const wasMoved = !!this._knotDragHasMoved;
      const rec = this.getActiveRecord();
      const chKeys = (Array.isArray(this.selectedKnots) && this.selectedKnots.length > 1)
        ? Array.from(new Set(this.selectedKnots.map(sk => sk.conf?.keyName).filter(Boolean)))
        : (this.draggedKnot.conf?.keyName ? [this.draggedKnot.conf.keyName] : []);
      if (wasMoved && rec && chKeys.length > 0) {
        const draggedSet = new Set((this.selectedKnots || [this.draggedKnot]).map(sk => sk?.key).filter(Boolean));
        for (const ck of chKeys) {
          const tr = rec.data?.keyframes?.[ck];
          if (Array.isArray(tr)) {
            // Remove any non-dragged knot that was overwritten onto the exact same frame
            for (let i = tr.length - 1; i >= 0; i--) {
              const k = tr[i];
              if (!draggedSet.has(k) && tr.some((other, j) => j !== i && draggedSet.has(other) && Math.abs(other.frame - k.frame) < 1e-4)) {
                tr.splice(i, 1);
              }
            }
            tr.sort((a, b) => a.frame - b.frame);
          }
        }
        if (this.selectedKnot && this.selectedKnot.conf?.keyName) {
          const tr = rec.data?.keyframes?.[this.selectedKnot.conf.keyName];
          if (Array.isArray(tr)) {
            const idx = tr.indexOf(this.selectedKnot.key);
            if (idx >= 0) this.selectedKnot.keyIndex = idx;
          }
        }
        this.syncAfterChannelEdit(rec, chKeys);
      }
      this.draggedKnot = null;
      this._multiDragSnapshot = null;
      this._knotDragHasMoved = false;
      needsUiRefresh = true;
      if (wasMoved && this.onCurveChange) this.onCurveChange();
    }
    if (this.draggedHandle) {
      const wasMoved = !!this._knotDragHasMoved;
      const rec = this.getActiveRecord();
      const chKey = this.draggedHandle.knotInfo?.conf?.keyName;
      if (wasMoved && rec && chKey) {
        this.syncAfterChannelEdit(rec, [chKey]);
      }
      this.draggedHandle = null;
      this._knotDragHasMoved = false;
      needsUiRefresh = true;
      if (wasMoved && this.onCurveChange) this.onCurveChange();
    }
    this.isScrubbing = false;
    this.isPanning = false;
    this.isZooming = false;
    this.canvas.style.cursor = "default";
    if (needsUiRefresh) {
      this.renderChannels();
      this.renderTabs();
      this.draw();
    }
  }

  onWheel(e) {
    e.preventDefault();
    e.stopPropagation();
    const zoomFactor = e.deltaY > 0 ? 1.08 : 0.92;
    const { x: mouseX, y: mouseY } = this.getCanvasCoords(e);
    const centerVal = this.yToVal(mouseY);

    const rangeY = (this.viewMaxY - this.viewMinY) * zoomFactor;
    this.viewMinY = centerVal - (centerVal - this.viewMinY) * zoomFactor;
    this.viewMaxY = this.viewMinY + rangeY;

    const centerF = this.xToFrame(mouseX);
    const rangeF = (this.viewMaxFrame - this.viewMinFrame) * zoomFactor;
    this.viewMinFrame = centerF - (centerF - this.viewMinFrame) * zoomFactor;
    this.viewMaxFrame = this.viewMinFrame + rangeF;

    this.draw();
  }

  onDoubleClick(e) {
    const { x, y } = this.getCanvasCoords(e);

    const frame = this.xToFrame(x);
    const val = parseFloat(this.yToVal(y).toFixed(3));

    const rec = this.getActiveRecord();
    if (!rec) return;

    // 仅在当前选中的曲线上双击添加关键帧
    const applicable = this.getApplicableChannels(rec);
    const selectedKeys = this.getSelectedChannelKeys(rec).filter(k => applicable[k] && applicable[k].enabled);
    const targetKey = selectedKeys[0] || (this.selectedChannelKey && applicable[this.selectedChannelKey]?.enabled ? this.selectedChannelKey : null);

    if (targetKey) {
      const conf = applicable[targetKey];
      if (!rec.data.keyframes) rec.data.keyframes = {};
      let track = this.ensureScalarChannelTrack(rec, targetKey, conf);
      if (!track) {
        track = [];
        rec.data.keyframes[targetKey] = track;
        if (conf.index < 0) rec.data.keyframes[conf.track] = track;
      }

      const existingK = track.find(k => k.frame === frame);
      if (existingK) {
        existingK.value = val;
      } else {
        track.push({ frame, value: val, interpolation: "smooth" });
        track.sort((a, b) => a.frame - b.frame);
      }

      this.syncAfterChannelEdit(rec, [targetKey]);
      const finalK = existingK || track.find(k => k.frame === frame) || track[track.length - 1];
      const scalarConf = { ...conf, keyName: targetKey, track: targetKey, index: -1 };
      this.selectedKnot = {
        objId: rec.data.id,
        conf: scalarConf,
        key: finalK,
        keyIndex: track.indexOf(finalK)
      };
      this.draw();
      if (this.onCurveChange) this.onCurveChange();
    }
  }

  getKnotSlope(track, keyIndex, conf) {
    const k = track[keyIndex];
    if (!k) return 0;
    if (conf.index >= 0) {
      if (k.slopes && k.slopes[conf.index] !== undefined) return k.slopes[conf.index];
    } else {
      if (k.slope !== undefined) return k.slope;
    }

    const prev = keyIndex > 0 ? track[keyIndex - 1] : null;
    const next = keyIndex < track.length - 1 ? track[keyIndex + 1] : null;

    const val = conf.index >= 0 ? k.value[conf.index] : k.value;
    const prevVal = prev ? (conf.index >= 0 ? prev.value[conf.index] : prev.value) : val;
    const nextVal = next ? (conf.index >= 0 ? next.value[conf.index] : next.value) : val;

    if (prev && next) {
      const dF = next.frame - prev.frame;
      return dF > 0 ? (nextVal - prevVal) / dF : 0;
    }
    if (prev) {
      const dF = k.frame - prev.frame;
      return dF > 0 ? (val - prevVal) / dF : 0;
    }
    if (next) {
      const dF = next.frame - k.frame;
      return dF > 0 ? (nextVal - val) / dF : 0;
    }
    return 0;
  }

  getHandlePositions(knotInfo) {
    const { objId, conf, key, keyIndex } = knotInfo;
    const rec = this.sceneManager.sceneObjects.get(objId);
    if (!rec || !rec.data.keyframes) return null;

    const trackInfo = this.getChannelTrackInfo(rec, conf.keyName || conf.track, conf);
    const track = trackInfo ? trackInfo.track : rec.data.keyframes[conf.track];
    if (!track || !track[keyIndex]) return null;
    const effIndex = trackInfo ? trackInfo.index : conf.index;
    const effConf = { ...conf, index: effIndex };

    const val = effIndex >= 0 ? key.value[effIndex] : key.value;
    const kx = this.frameToX(key.frame);
    const ky = this.valToY(val);

    const baseSlope = this.getKnotSlope(track, keyIndex, effConf);
    let inSlope = baseSlope;
    let outSlope = baseSlope;
    if (key.tangentMode === "free") {
      if (effIndex >= 0) {
        if (Array.isArray(key.inSlopes) && key.inSlopes[effIndex] !== undefined) inSlope = key.inSlopes[effIndex];
        if (Array.isArray(key.outSlopes) && key.outSlopes[effIndex] !== undefined) outSlope = key.outSlopes[effIndex];
      } else {
        if (typeof key.inSlope === "number") inSlope = key.inSlope;
        if (typeof key.outSlope === "number") outSlope = key.outSlope;
      }
    } else {
      if (effIndex >= 0) {
        if (Array.isArray(key.inSlopes) && key.inSlopes[effIndex] !== undefined) inSlope = key.inSlopes[effIndex];
        if (Array.isArray(key.outSlopes) && key.outSlopes[effIndex] !== undefined) outSlope = key.outSlopes[effIndex];
      } else {
        if (typeof key.inSlope === "number") inSlope = key.inSlope;
        if (typeof key.outSlope === "number") outSlope = key.outSlope;
      }
    }
    const handleLen = 35;
    const dF = 1.0;

    const pOutX = this.frameToX(key.frame + dF);
    const pOutY = this.valToY(val + outSlope * dF);
    const sxOut = pOutX - kx;
    const syOut = pOutY - ky;
    const lenOut = Math.hypot(sxOut, syOut) || 1;
    const outX = kx + (sxOut / lenOut) * handleLen;
    const outY = ky + (syOut / lenOut) * handleLen;

    const pInX = this.frameToX(key.frame + dF);
    const pInY = this.valToY(val + inSlope * dF);
    const sxIn = pInX - kx;
    const syIn = pInY - ky;
    const lenIn = Math.hypot(sxIn, syIn) || 1;
    const inX = kx - (sxIn / lenIn) * handleLen;
    const inY = ky - (syIn / lenIn) * handleLen;
    const slope = outSlope;

    return {
      center: { x: kx, y: ky },
      inHandle: { x: inX, y: inY },
      outHandle: { x: outX, y: outY },
      slope
    };
  }

  hitTestHandle(x, y) {
    if (!this.selectedKnot) return null;
    const hPos = this.getHandlePositions(this.selectedKnot);
    if (!hPos) return null;

    if (Math.hypot(x - hPos.inHandle.x, y - hPos.inHandle.y) <= 8) {
      return { knotInfo: this.selectedKnot, handleType: "in" };
    }
    if (Math.hypot(x - hPos.outHandle.x, y - hPos.outHandle.y) <= 8) {
      return { knotInfo: this.selectedKnot, handleType: "out" };
    }
    return null;
  }

  hitTestKnot(x, y) {
    const rec = this.getActiveRecord();
    if (!rec || !rec.data) return null;

    const applicable = this.getApplicableChannels(rec);
    // 优先命中当前选中的曲线通道
    const entries = Object.entries(applicable).sort(([kA], [kB]) => {
      const aSel = (this.selectedChannelKeys && this.selectedChannelKeys.has(kA)) || this.selectedChannelKey === kA ? 0 : 1;
      const bSel = (this.selectedChannelKeys && this.selectedChannelKeys.has(kB)) || this.selectedChannelKey === kB ? 0 : 1;
      return aSel - bSel;
    });

    for (const [keyName, conf] of entries) {
      if (!conf.enabled) continue;
      const trackInfo = this.getChannelTrackInfo(rec, keyName, conf);
      const track = trackInfo ? trackInfo.track : null;
      if (!track) continue;

      for (let i = 0; i < track.length; i++) {
        const k = track[i];
        const val = trackInfo.index >= 0 ? k.value[trackInfo.index] : k.value;
        const kx = this.frameToX(k.frame);
        const ky = this.valToY(val);

        const dist = Math.hypot(x - kx, y - ky);
        if (dist <= 10) {
          return {
            objId: rec.data.id,
            conf: { ...conf, keyName, track: trackInfo.trackName, index: trackInfo.index },
            key: k,
            keyIndex: i
          };
        }
      }
    }
    return null;
  }

  // --- DRAWING GRAPH & CONTINUOUS CURVES ---

  draw() {
    const cw = this.canvasWrapper?.clientWidth || 0;
    const ch = this.canvasWrapper?.clientHeight || 0;
    if (cw > 10 && ch > 10 && (this.canvas.width !== cw || this.canvas.height !== ch)) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const totalFrames = this.engine.totalFrames;

    ctx.clearRect(0, 0, w, h);

    // 1. Background grid
    ctx.fillStyle = "#0f1118";
    ctx.fillRect(0, 0, w, h);

    // Horizontal Value Grid Lines & Ruler
    const vSpan = this.viewMaxY - this.viewMinY;
    const stepY = this.calculateGridStep(vSpan);
    const startY = Math.ceil(this.viewMinY / stepY) * stepY;

    ctx.font = "10px monospace";
    ctx.textAlign = "right";

    for (let v = startY; v <= this.viewMaxY; v += stepY) {
      const y = this.valToY(v);
      const isZero = Math.abs(v) < 0.001;

      ctx.strokeStyle = isZero ? "#3b4354" : "#1c212d";
      ctx.lineWidth = isZero ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(this.marginL, y);
      ctx.lineTo(w - this.marginR, y);
      ctx.stroke();

      ctx.fillStyle = isZero ? "#00d2ff" : "#64748b";
      ctx.fillText(v.toFixed(stepY < 1 ? 1 : 0), this.marginL - 8, y + 3);
    }

    // Vertical Frame Grid Lines & Header Ruler
    ctx.fillStyle = "#181b24";
    ctx.fillRect(0, 0, w, this.marginT);

    const fSpan = (this.viewMaxFrame - this.viewMinFrame) || 120;
    const stepF = fSpan > 300 ? 50 : fSpan > 150 ? 20 : fSpan > 60 ? 10 : fSpan > 20 ? 5 : 1;
    const startF = Math.floor(this.viewMinFrame / stepF) * stepF;
    const endF = Math.ceil(this.viewMaxFrame / stepF) * stepF;

    ctx.textAlign = "center";
    for (let f = startF; f <= endF; f += stepF) {
      if (f < 0 || f > totalFrames) continue;
      const x = this.frameToX(f);
      if (x < this.marginL || x > w - this.marginR) continue;

      ctx.strokeStyle = "#232938";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, this.marginT);
      ctx.lineTo(x, h - this.marginB);
      ctx.stroke();

      ctx.fillStyle = "#64748b";
      ctx.fillText(f.toString(), x, this.marginT - 10);
    }

    // Coordinate Axes Lines & Titles
    ctx.strokeStyle = "#384561";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(this.marginL, this.marginT);
    ctx.lineTo(this.marginL, h - this.marginB);
    ctx.lineTo(w - this.marginR, h - this.marginB);
    ctx.stroke();

    ctx.fillStyle = "#94a3b8";
    ctx.font = "10px sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(`纵坐标 (值域: ${this.viewMinY.toFixed(1)} ~ ${this.viewMaxY.toFixed(1)})`, this.marginL + 8, this.marginT + 14);

    const rec = this.getActiveRecord();
    const applicable = rec ? this.getApplicableChannels(rec) : {};
    const selKeys = rec ? this.getSelectedChannelKeys(rec) : [];
    const selNames = selKeys.map(k => applicable[k]?.label?.split(" ")[0]).filter(Boolean);
    const selLabel = selNames.length > 0 ? ` | 选中曲线: ${selNames.join(", ")}` : "";

    ctx.textAlign = "right";
    ctx.fillText(`横坐标 (帧域: ${Math.round(this.viewMinFrame)}F → ${Math.round(this.viewMaxFrame)}F${selLabel})`, w - this.marginR - 4, h - this.marginB - 6);

    // 2. Draw Curves for Active Channels (Prioritizing Exact Original Dense Math Curves & Default Keyframe Curves)
    if (rec && rec.data) {
      for (const [keyName, conf] of Object.entries(applicable)) {
        if (!conf.enabled) continue;
        const trackInfo = this.getChannelTrackInfo(rec, keyName, conf);
        const track = trackInfo ? trackInfo.track : null;
        const dense = rec.data.denseCurves ? rec.data.denseCurves[keyName] : null;

        if ((!track || track.length === 0) && (!dense || dense.length === 0)) continue;

        const isSelected = (this.selectedChannelKeys && this.selectedChannelKeys.has(keyName)) || (this.selectedChannelKey === keyName);
        ctx.strokeStyle = conf.color;
        ctx.lineWidth = isSelected ? 3.2 : 1.6;
        ctx.globalAlpha = isSelected ? 1.0 : 0.72;
        if (isSelected) {
          ctx.shadowColor = conf.color;
          ctx.shadowBlur = 7;
        } else {
          ctx.shadowBlur = 0;
        }
        ctx.beginPath();

        if (dense && Array.isArray(dense) && dense.length > 0) {
          for (let f = 0; f < dense.length && f <= totalFrames; f++) {
            const cx = this.frameToX(f);
            const cy = this.valToY(dense[f]);
            if (f === 0) {
              ctx.moveTo(cx, cy);
            } else {
              ctx.lineTo(cx, cy);
            }
          }
        } else if (track && track.length > 0) {
          let started = false;
          const steps = totalFrames * 2;
          for (let i = 0; i <= steps; i++) {
            const frame = (i / steps) * totalFrames;
            let val;
            if (trackInfo.index >= 0) {
              const v3 = this.engine.interpolateVector3(track, frame, [0, 0, 0]);
              val = v3[trackInfo.index];
            } else {
              val = this.engine.interpolateScalar(track, frame, 0);
            }

            const cx = this.frameToX(frame);
            const cy = this.valToY(val);

            if (!started) {
              ctx.moveTo(cx, cy);
              started = true;
            } else {
              ctx.lineTo(cx, cy);
            }
          }
        }
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1.0;

        // Draw Knots (Keyframe Points)
        if (track && track.length > 0) {
          for (let i = 0; i < track.length; i++) {
            const k = track[i];
            const val = trackInfo.index >= 0 ? k.value[trackInfo.index] : k.value;
            const kx = this.frameToX(k.frame);
            const ky = this.valToY(val);

            const isKnotHovered = this.hoveredKnot && this.hoveredKnot.conf?.keyName === keyName && this.hoveredKnot.key === k;
            const isKnotSelected = this.isKnotInSelection(keyName, k);

            ctx.fillStyle = isKnotSelected ? "#ffffff" : (isKnotHovered ? "#00d2ff" : conf.color);
            ctx.beginPath();
            ctx.arc(kx, ky, isKnotSelected ? 6.5 : (isKnotHovered ? 5.5 : 4), 0, Math.PI * 2);
            ctx.fill();

            ctx.strokeStyle = isKnotSelected ? "#00d2ff" : "#0f1118";
            ctx.lineWidth = isKnotSelected ? 2.5 : 1.5;
            ctx.stroke();
          }
        }

        // Draw Tangent Handles if a knot on this track is selected
        if (this.selectedKnot && this.selectedKnot.conf?.keyName === keyName && this.selectedKnot.objId === rec.data.id) {
          const hPos = this.getHandlePositions(this.selectedKnot);
          if (hPos) {
            const { center, inHandle, outHandle } = hPos;

            ctx.strokeStyle = "#94a3b8";
            ctx.lineWidth = 1.5;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(inHandle.x, inHandle.y);
            ctx.lineTo(center.x, center.y);
            ctx.lineTo(outHandle.x, outHandle.y);
            ctx.stroke();
            ctx.setLineDash([]);

            const inHover = this.hoveredHandle && this.hoveredHandle.handleType === "in";
            ctx.fillStyle = inHover ? "#ffea00" : "#00d2ff";
            ctx.beginPath();
            ctx.arc(inHandle.x, inHandle.y, inHover ? 5.5 : 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = "#0f1118";
            ctx.lineWidth = 1.5;
            ctx.stroke();

            const outHover = this.hoveredHandle && this.hoveredHandle.handleType === "out";
            ctx.fillStyle = outHover ? "#ffea00" : "#00d2ff";
            ctx.beginPath();
            ctx.arc(outHandle.x, outHandle.y, outHover ? 5.5 : 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = "#0f1118";
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }
        }
      }
    }

    // 3. Playhead Cursor Needle
    const playheadX = this.frameToX(this.engine.currentFrame);

    ctx.strokeStyle = "#00d2ff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(playheadX, 0);
    ctx.lineTo(playheadX, h);
    ctx.stroke();

    // Playhead Header Badge
    ctx.fillStyle = "#00d2ff";
    ctx.beginPath();
    ctx.moveTo(playheadX - 6, 0);
    ctx.lineTo(playheadX + 6, 0);
    ctx.lineTo(playheadX + 6, 14);
    ctx.lineTo(playheadX, 20);
    ctx.lineTo(playheadX - 6, 14);
    ctx.closePath();
    ctx.fill();

    // 4. Draw Marquee Box Selection Rectangle if active
    if (this.isBoxSelecting && this.boxSelectStart && this.boxSelectEnd) {
      const rx = Math.min(this.boxSelectStart.x, this.boxSelectEnd.x);
      const ry = Math.min(this.boxSelectStart.y, this.boxSelectEnd.y);
      const rw = Math.abs(this.boxSelectEnd.x - this.boxSelectStart.x);
      const rh = Math.abs(this.boxSelectEnd.y - this.boxSelectStart.y);
      if (rw > 2 || rh > 2) {
        ctx.save();
        ctx.fillStyle = "rgba(0, 210, 255, 0.14)";
        ctx.strokeStyle = "#00d2ff";
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 3]);
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
      }
    }
  }

  calculateGridStep(range) {
    const rawStep = range / 8;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const residual = rawStep / magnitude;
    if (residual < 2) return magnitude;
    if (residual < 5) return 2 * magnitude;
    return 5 * magnitude;
  }
}
