/* RT 3D VP Studio v0.5.8.8 */
class InspectorUIModule {
  renameSceneEntity(id, newName) {
    if (!id || !newName) return;
    const rec = this.sceneManager?.sceneObjects?.get(id);
    if (!rec || !rec.data) return;
    const trimmed = String(newName).trim();
    if (!trimmed || trimmed === rec.data.name || rec.isModulePart) {  // a part's name comes from the module's code
      this.updateOutliner();
      return;
    }
    rec.data.name = trimmed;
    if (rec.mesh) rec.mesh.name = trimmed;

    if (!rec.parentId && (rec.isFbxImported || rec.data.isFbxImported)) {
      rec.rootObjectName = trimmed;
      rec.data.rootObjectName = trimmed;
      const updateDescCams = (nodeId) => {
        const r = this.sceneManager.sceneObjects.get(nodeId);
        if (!r) return;
        if (r.data && (r.data.type === "camera" || r.data.type === "camera_ref")) {
          r.rootObjectName = trimmed;
          r.data.rootObjectName = trimmed;
          r.data.qualifiedName = `${trimmed}.${r.data.name || r.data.id}`;
        }
        if (Array.isArray(r.childrenIds)) {
          for (const cid of r.childrenIds) updateDescCams(cid);
        }
      };
      updateDescCams(id);
    }

    const isCamera = (rec.data.type === "camera" || rec.data.type === "camera_ref");
    if (isCamera) {
      if (rec.defaultCameraState) rec.defaultCameraState.name = trimmed;
      for (const s of (this.cameraShots || [])) {
        if (s && s.cameraId === id) {
          s.cameraName = trimmed;
          this.syncShotCameraMetadata?.(s);
        }
      }
      this.recordCameraEditForActiveShotOrDefault?.(id, { name: trimmed });
      this.syncViewportLayoutUI?.();
      this.updateCameraPaneAspectBorders?.();
      this.updateDirectorHudOverlay?.();
      this.renderCameraShotsTracks?.();
    }

    this.recordLocalOverride?.(id, { name: trimmed });
    if (this.curveEditor) {
      this.curveEditor.ensureCameraTab?.(this.curveEditor.activeTabId);
      this.curveEditor.renderTabs?.();
    }
    this.updateOutliner();
    this.updateInspector();
    this.notifyChange?.({ immediateUndo: true });
  }

  ensureSharedMarqueeBoxElement() {
    let box = document.getElementById("rt-marquee-selection-box");
    if (!box) {
      box = document.createElement("div");
      box.id = "rt-marquee-selection-box";
      box.style.cssText = "position:fixed;z-index:999998;pointer-events:none;display:none;border:1px dashed #00d2ff;background:rgba(0,210,255,0.15);border-radius:2px;box-sizing:border-box;";
      document.body.appendChild(box);
    }
    return box;
  }

  initOutlinerMarqueeSelection() {
    const shBody = document.getElementById("scene-hierarchy-body");
    const listEl = document.getElementById("outliner-items");
    const targetContainer = shBody || listEl;
    if (!targetContainer || targetContainer._hasOutlinerMarquee) return;
    targetContainer._hasOutlinerMarquee = true;

    targetContainer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.altKey) return;
      if (e.target.closest(".tree-toggle, .btn-make-active, input, button")) return;
      if (this.activePathTargetPickCurveId || this.activeSceneLayerPick || this.activeShotCameraPickId || this.isTargetPicking) return;
      this.activeSelectionContext = "hierarchy";

      const startX = e.clientX;
      const startY = e.clientY;
      let isMarquee = false;
      const box = this.ensureSharedMarqueeBoxElement();

      const onMove = (me) => {
        const dx = me.clientX - startX;
        const dy = me.clientY - startY;
        if (!isMarquee && Math.hypot(dx, dy) > 5) {
          isMarquee = true;
          this._suppressNextOutlinerClick = true;
        }
        if (!isMarquee) return;

        const minX = Math.min(startX, me.clientX);
        const maxX = Math.max(startX, me.clientX);
        const minY = Math.min(startY, me.clientY);
        const maxY = Math.max(startY, me.clientY);
        box.style.display = "block";
        box.style.left = `${minX}px`;
        box.style.top = `${minY}px`;
        box.style.width = `${maxX - minX}px`;
        box.style.height = `${maxY - minY}px`;

        if (!this.selectedObjectIds) this.selectedObjectIds = new Set();
        if (!me.ctrlKey && !me.metaKey && !me.shiftKey) {
          this.selectedObjectIds.clear();
        }
        const items = (document.getElementById("outliner-items") || targetContainer).querySelectorAll(".outliner-item");
        let lastHitId = null;
        items.forEach(itemEl => {
          const r = itemEl.getBoundingClientRect();
          const hit = (r.right >= minX && r.left <= maxX && r.bottom >= minY && r.top <= maxY);
          const oid = itemEl.getAttribute("data-id");
          if (hit && oid) {
            this.selectedObjectIds.add(oid);
            lastHitId = oid;
          }
          itemEl.classList.toggle("selected", this.selectedObjectIds.has(oid));
        });
        if (lastHitId) {
          this.sceneManager.selectedObjectId = lastHitId;
        }
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        box.style.display = "none";
        if (isMarquee) {
          const primaryId = this.sceneManager.selectedObjectId || Array.from(this.selectedObjectIds || [])[0] || null;
          if (primaryId && this.sceneManager.sceneObjects.has(primaryId)) {
            this._isSelectingFromOutlinerClick = true;
            try {
              this.gizmoManager.attachToObject(primaryId);
            } finally {
              this._isSelectingFromOutlinerClick = false;
            }
          }
          this.updateInspector();
          setTimeout(() => { this._suppressNextOutlinerClick = false; }, 30);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  updateOutliner() {
    this.initOutlinerMarqueeSelection();
    const listEl = document.getElementById("outliner-items");
    if (!listEl) return;
    if (!this.selectedObjectIds) this.selectedObjectIds = new Set();
    if (this._isSelectingFromOutlinerClick) {
      const selId = this.sceneManager?.selectedObjectId || null;
      listEl.querySelectorAll(".outliner-item").forEach(el => {
        const eid = el.getAttribute("data-id");
        el.classList.toggle("selected", eid === selId || this.selectedObjectIds.has(eid));
      });
      return;
    }
    listEl.innerHTML = "";

    const activeCamId = this.sceneManager.activeCameraId || 'director_cam_1';

    // Find all root nodes (items without parentId or whose parent is not in sceneObjects)
    // Note: Stage Grid (grid_default / type === 'grid') exists in the 3D viewport but is hidden from Scene Hierarchy
    const rootIds = [];
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data) continue;
      if (id === 'grid_default' || rec.data.type === 'grid') continue;
      if (rec.data.hiddenBySceneLayer) continue;
      const pId = rec.parentId || rec.data.parentId;
      if (!pId || !this.sceneManager.sceneObjects.has(pId)) {
        rootIds.push(id);
      }
    }

    // Recursive node renderer
    const renderNode = (id, depth) => {
      const rec = this.sceneManager.sceneObjects.get(id);
      if (!rec || !rec.data) return;
      if (id === 'grid_default' || rec.data.type === 'grid') return;
      if (rec.data.hiddenBySceneLayer) return;

      const isSelected = (id === this.sceneManager.selectedObjectId) || !!(this.selectedObjectIds && this.selectedObjectIds.has(id));
      const isCamera = (rec.data.type === 'camera' || rec.data.type === 'camera_ref');
      const isActiveCamera = isCamera && (id === activeCamId);
      const hasChildren = (rec.childrenIds && rec.childrenIds.length > 0) || (rec.data.childrenIds && rec.data.childrenIds.length > 0);
      const isExpanded = rec.isExpanded !== false && rec.data.isExpanded !== false;

      const item = document.createElement("div");
      item.className = "outliner-item" + (isSelected ? " selected" : "");
      item.setAttribute("data-id", id);
      item.style.paddingLeft = `${depth * 14 + 6}px`;

      // 1. Expand/Collapse Toggle Button or Branch Connector
      let prefixHtml = "";
      if (hasChildren) {
        prefixHtml = `<button class="tree-toggle" data-id="${id}" title="${isExpanded ? '折叠' : '展开'}">${isExpanded ? '−' : '+'}</button>`;
      } else if (depth > 0) {
        prefixHtml = `<span class="tree-leaf-line" style="display:inline-block;width:14px;text-align:center;color:#64748b;font-family:monospace;font-size:12px;margin-right:4px;">└──</span>`;
      } else {
        prefixHtml = `<span class="tree-spacer" style="display:inline-block;width:14px;margin-right:4px;"></span>`;
      }

      // 2. Type Icon matching Houdini / 3D DCC styling
      let typeIcon = "";
      const lowerName = (rec.data.name || '').toLowerCase();
      const partKind = rec.data.type === 'module_part' ? rec.data.partKind : null;
      if (isCamera) {
        const cCol = rec.data.color || '#ffd166';
        typeIcon = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${cCol};box-shadow:0 0 5px ${cCol};margin-right:4px;"></span>🎥`;
      } else if (partKind) {
        typeIcon = partKind === 'light' ? (rec.data.lightType === 'directional' ? '☀️' : rec.data.lightType === 'spot' ? '🔦' : '💡')
          : partKind === 'camera' ? '🎥' : partKind === 'group' ? '📦' : '🔷';
      } else if (rec.data.type === "scene_module") {
        typeIcon = "🧩";
      } else if (rec.data.type === "light") {
        typeIcon = rec.data.lightType === "directional" ? "☀️" : rec.data.lightType === "spot" ? "🔦" : "💡";
      } else if (rec.data.type === "group" || rec.data.type === "container") {
        typeIcon = depth === 0 ? "🎬" : "📦";
      } else if (rec.data.type === "plane") {
        typeIcon = "▦";
      } else if (rec.data.type === "grid" || lowerName.includes('grid') || lowerName.includes('plane')) {
        typeIcon = "▤";
      } else if (rec.data.type === "cube" || lowerName.includes('box') || lowerName.includes('cube')) {
        typeIcon = "🧊";
      } else if (rec.data.type === "sphere" || lowerName.includes('sphere')) {
        typeIcon = "⚽";
      } else if (rec.data.type === "torus" || lowerName.includes('torus')) {
        typeIcon = "🍩";
      } else if (rec.data.type === "cylinder" || lowerName.includes('tube') || lowerName.includes('cylinder')) {
        typeIcon = "🔋";
      } else if (rec.data.type === "camera_bg") {
        typeIcon = "🖼️";
      } else if (rec.data.type === "gaussian_splat") {
        typeIcon = "✨";
      } else if (rec.data.type === "null") {
        typeIcon = "🎯";
      } else if (rec.data.type === "camera_trajectory_curve") {
        typeIcon = "📈";
      } else if (rec.data.type === "trajectory_control_point") {
        typeIcon = "🔹";
      } else if (rec.data.type === "curve") {
        typeIcon = "〰️";
      } else {
        typeIcon = "🔷";
      }

      if (!isCamera && rec.data.color && rec.data.type !== 'light' && rec.data.type !== 'grid') {
        typeIcon = `<span style="display:inline-block;width:7px;height:7px;border-radius:2px;background:${rec.data.color};margin-right:3px;"></span>` + typeIcon;
      }

      // 3. Category Tag ("类别"): synced dynamically with the color, opacity, and font of the containing Scene Layer track bar
      const layerStyleInfo = this.getSceneLayerStyleForObject ? this.getSceneLayerStyleForObject(id) : null;
      const catColor = layerStyleInfo ? layerStyleInfo.color : 'var(--text-muted)';
      const catStyle = `font-size:10.5px;font-weight:600;font-family:inherit;color:${catColor};text-transform:uppercase;line-height:1;`;

      let tagHtml = "";
      if (isCamera) {
        if (this.workspaceRoleMode === 'stage') {
          tagHtml = `<span class="outliner-category-tag" style="${catStyle}">CAM</span>`;
        } else {
          const cCol = rec.data.color || '#ffd166';
          if (isActiveCamera) {
            tagHtml = '<span style="font-size:9px;background:rgba(16,185,129,0.25);color:#34d399;border:1px solid #10b981;border-radius:3px;padding:1px 5px;font-weight:700;">⭐ ACTIVE</span>';
          } else {
            tagHtml = `<button class="btn-make-active" data-id="${id}" style="font-size:9px;background:rgba(59,130,246,0.15);color:${cCol};border:1px solid ${cCol};border-radius:3px;padding:1px 5px;cursor:pointer;" title="设为当前可用控制相机">设为可用</button>`;
          }
        }
      } else if (rec.data.type === 'light') {
        const isStudioDisabled = (!this.sceneManager.studioLightingEnabled && (id === 'light_ambient_default' || id === 'light_sun_default'));
        const isLightOff = isStudioDisabled || (rec.data.enabled === false) || (rec.mesh && rec.mesh.visible === false);
        tagHtml = isLightOff ?
          `<span style="font-size:9px;color:#ef4444;background:rgba(239,68,68,0.15);padding:1px 4px;border-radius:3px;">已关闭</span>` :
          `<span class="outliner-category-tag" style="${catStyle}">${rec.data.lightType || 'light'}</span>`;
      } else if (rec.data.type === 'camera_bg') {
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}">CAM BG</span>`;
      } else if (rec.data.type === 'gaussian_splat') {
        const modeTag = rec.data.splatMode === 'background' ? '3DGS BG' : '3DGS';
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}">${modeTag}</span>`;
      } else if (partKind) {
        const hidden = rec.mesh && rec.mesh.visible === false;
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}${hidden ? 'opacity:.45;' : ''}" title="场景模块的部件（由模块代码生成）">${hidden ? '隐藏 ' : ''}${partKind.toUpperCase()}</span>`;
      } else if (rec.data.type === 'scene_module') {
        // a module whose code failed shows nothing on the stage: say so where it is listed (the inspector has the text)
        const err = this.sceneModules?.entries.get(rec.data.id)?.error;
        tagHtml = err ? `<span class="outliner-category-tag" style="${catStyle}background:#7f1d1d;color:#fecaca;" title="${String(err).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">MODULE 错误</span>`
          : `<span class="outliner-category-tag" style="${catStyle}">MODULE</span>`;
      } else if (rec.data.type === 'null') {
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}">NULL</span>`;
      } else if (rec.data.type === 'camera_trajectory_curve') {
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}">BEZIER</span>`;
      } else if (rec.data.type === 'trajectory_control_point') {
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}">P${(rec.data.cpIndex || 0) + 1}</span>`;
      } else {
        const tagText = rec.data.type === 'group' ? 'OBJ' : (rec.data.type || "mesh");
        tagHtml = `<span class="outliner-category-tag" style="${catStyle}">${tagText}</span>`;
      }

      item.innerHTML = `
        <span class="outliner-name" style="display:flex;align-items:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
          ${prefixHtml}
          <span style="font-size:12px;margin-right:4px;display:inline-flex;align-items:center;">${typeIcon}</span>
          <span class="outliner-name-text" title="双击修改名称" style="overflow:hidden;text-overflow:ellipsis;cursor:text;">${rec.data.name}</span>
        </span>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
          ${tagHtml}
        </div>
      `;

      // Expand/Collapse Toggle Handler
      const toggleBtn = item.querySelector(".tree-toggle");
      if (toggleBtn) {
        toggleBtn.onclick = (e) => {
          e.stopPropagation();
          const nextState = !isExpanded;
          rec.isExpanded = nextState;
          if (rec.data) rec.data.isExpanded = nextState;
          this.updateOutliner();
        };
      }

      // Camera Make-Active Handler
      const makeActiveBtn = item.querySelector(".btn-make-active");
      if (makeActiveBtn) {
        makeActiveBtn.onclick = (e) => {
          e.stopPropagation();
          this.setActiveCamera(id, true);
        };
      }

      // Double-click on name text edits name inline (like track bars); double-click on rest of row opens Animation Curve Editor
      const nameTextEl = item.querySelector(".outliner-name-text");
      if (nameTextEl) {
        nameTextEl.ondblclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (this.activeSceneLayerPick || this.activeShotCameraPickId || this.isTargetPicking) return;
          this.enableInlineTrackRename?.(nameTextEl, rec.data.name, (newName) => {
            this.renameSceneEntity(id, newName);
          });
        };
      }

      item.ondblclick = (e) => {
        if (e.target && e.target.closest && e.target.closest(".outliner-name-text, .tree-toggle, .btn-make-active, input")) {
          return;
        }
        if (this.activeSceneLayerPick || this.activeShotCameraPickId || this.isTargetPicking) return;
        e.preventDefault();
        e.stopPropagation();
        this.curveEditor.openOrAddTab(id, true);
      };

      // Single-click attaches Gizmo or picks Scene Layer object / target / shot camera (updates .selected in-place so dblclick is never broken)
      item.onclick = (e) => {
        if (e.target && e.target.closest && e.target.closest("input.track-bar-name-input")) return;
        if (this.activePathTargetPickCurveId) {
          this.completePathCurveTargetPick(id, false);
          return;
        }
        if (this.activeSceneLayerPick) {
          this.completeSceneLayerObjectPick(id);
          return;
        }
        if (this.isTargetPicking) {
          if (!isCamera) {
            this.setPresetTarget(id);
          } else {
            this.cancelTargetPick(true);
          }
          return;
        }
        if (this.isPoseMode) {
          let rootRec = rec;
          while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
            rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
          }
          const isChar = !!(rootRec && (rootRec.isCharacter || rootRec.data?.isCharacter || (rootRec.bones && rootRec.bones.length > 0)));
          if (!isChar) {
            this.setPoseMode(false, null, true);
          } else if (rec.mesh && rec.mesh.isBone) {
            this.selectBoneInPoseMode(rec.mesh, rootRec.data.id);
            this.updateOutliner();
            return;
          } else if (rootRec.data.id !== this.activePoseCharacterId) {
            this.setPoseMode(true, rootRec.data.id);
            this.updateOutliner();
            return;
          }
        }
        if (this._suppressNextOutlinerClick) return;
        this.activeSelectionContext = "hierarchy";
        if (!this.selectedObjectIds) this.selectedObjectIds = new Set();
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          if (this.selectedObjectIds.has(id)) {
            this.selectedObjectIds.delete(id);
          } else {
            if (this.sceneManager.selectedObjectId && !this.selectedObjectIds.has(this.sceneManager.selectedObjectId)) {
              this.selectedObjectIds.add(this.sceneManager.selectedObjectId);
            }
            this.selectedObjectIds.add(id);
          }
        } else {
          this.selectedObjectIds = new Set([id]);
        }
        this._isSelectingFromOutlinerClick = true;
        try {
          this.gizmoManager.attachToObject(id);
          if (isCamera) {
            this.setActiveCamera(id, true, true);
          }
        } finally {
          this._isSelectingFromOutlinerClick = false;
        }
      };

      listEl.appendChild(item);

      // Render children if expanded
      if (hasChildren && isExpanded) {
        const children = rec.childrenIds || rec.data.childrenIds || [];
        for (const childId of children) {
          renderNode(childId, depth + 1);
        }
      }
    };

    const shBody = document.getElementById("scene-hierarchy-body");
    if (rootIds.length === 0) {
      if (shBody) shBody.style.display = "none";
      listEl.style.display = "none";
      return;
    }
    const isCollapsed = !!this.sceneHierarchyCollapsed;
    if (shBody) {
      shBody.style.display = isCollapsed ? "none" : "";
      shBody.classList.toggle("collapsed", isCollapsed);
    }
    listEl.style.display = isCollapsed ? "none" : "";

    // Render all root nodes
    for (const rootId of rootIds) {
      renderNode(rootId, 0);
    }
  }

  updateInspector() {
    const selId = this.sceneManager.selectedObjectId;
    const nameEl = document.getElementById('prop-name');
    const colorInput = document.getElementById('prop-color');
    const colorHexLabel = document.getElementById('prop-color-hex') || document.getElementById('prop-color-val');
    // 0.8.2: material preset of the selected object (web/js/materials.js via app.setObjectMaterial)
    const matSel = document.getElementById('prop-material');
    if (matSel) {
      const mrec = selId ? this.sceneManager.sceneObjects.get(selId) : null;
      const mtype = mrec?.data?.type;
      const canMat = !!mrec && !['camera', 'camera_ref', 'light', 'grid', 'null'].includes(mtype);
      const mrow = document.getElementById('prop-material-row');
      if (mrow) mrow.style.display = canMat ? 'flex' : 'none';
      matSel.value = canMat && mrec.data.material ? mrec.data.material.preset : '';
      matSel.onchange = () => { if (canMat && matSel.value !== 'custom') this.setObjectMaterial?.(selId, matSel.value || null); };
    }
    const deleteBtn = document.getElementById('btn-delete-object');
    const paramsContainer = document.getElementById('entity-params-content');

    const px = document.getElementById('pos-x');
    const py = document.getElementById('pos-y');
    const pz = document.getElementById('pos-z');
    const rx = document.getElementById('rot-x');
    const ry = document.getElementById('rot-y');
    const rz = document.getElementById('rot-z');
    const sx = document.getElementById('scale-x');
    const sy = document.getElementById('scale-y');
    const sz = document.getElementById('scale-z');

    const hierarchyWrap = document.getElementById('prop-color-hierarchy-wrap');
    const hierarchyChk = document.getElementById('prop-color-hierarchy-override');

    if (!selId) {
      const pr = document.getElementById('prop-prompt-row');
      if (pr) pr.style.display = 'none';
      if (nameEl) nameEl.textContent = 'None Selected';
      if (colorInput) {
        colorInput.disabled = true;
        colorInput.value = '#888888';
        colorInput.oninput = null;
      }
      if (colorHexLabel) colorHexLabel.textContent = '--';
      if (hierarchyWrap) hierarchyWrap.style.display = 'none';
      const palEl = document.getElementById('semantic-color-palette');
      if (palEl) palEl.innerHTML = '';
      this.syncDrawPathOptionsBarUI?.();
      [px, py, pz, rx, ry, rz, sx, sy, sz].forEach(inp => {
        if (inp) {
          inp.value = '';
          inp.disabled = true;
        }
      });
      if (paramsContainer) paramsContainer.innerHTML = '<span style="color:var(--text-muted);font-size:11px;">Select an object to customize its parameters.</span>';
      return;
    }

    const rec = this.sceneManager.sceneObjects.get(selId);
    if (!rec) return;

    if (nameEl) nameEl.textContent = `${rec.data.name}`;

    [px, py, pz, rx, ry, rz, sx, sy, sz].forEach(inp => {
      if (inp) inp.disabled = false;
    });

    // v0.7.1: per-object prompt (regional prompts / shot spec)
    const promptRow = document.getElementById('prop-prompt-row');
    const promptInput = document.getElementById('prop-object-prompt');
    if (promptRow && promptInput) {
      const t = rec.data.type;
      const showPrompt = !rec.parentId && !['camera', 'camera_ref', 'light', 'grid', 'camera_trajectory_curve', 'trajectory_control_point', 'trajectory_tangent_handle'].includes(t);
      promptRow.style.display = showPrompt ? 'flex' : 'none';
      if (document.activeElement !== promptInput) promptInput.value = rec.data.prompt || '';
      promptInput.oninput = (e) => {
        rec.data.prompt = String(e.target.value || '');
        this.recordLocalOverride?.(selId, { prompt: rec.data.prompt });
        this.notifyChange();
      };
    }

    if (colorInput) {
      colorInput.disabled = false;
      // Resolve if this is a wrapper group directly wrapping a light
      let lightTargetRec = (rec.data?.type === 'light') ? rec : null;
      if (!lightTargetRec && rec.childrenIds && rec.childrenIds.length === 1) {
        const cRec = this.sceneManager.sceneObjects.get(rec.childrenIds[0]);
        if (cRec && cRec.data?.type === 'light') lightTargetRec = cRec;
      }

      const isModelOrActor = !lightTargetRec && !!(rec.isCharacter || rec.data?.isCharacter || rec.data?.type === 'group');
      const isTopHierarchyObj = !lightTargetRec && !rec.parentId && rec.data.type !== 'camera' && rec.data.type !== 'camera_ref' &&
        ((Array.isArray(rec.childrenIds) && rec.childrenIds.length > 0) || rec.isFbxImported || rec.data?.type === 'group' || rec.data?.type === 'actor' || rec.data?.type === 'null');

      if (hierarchyWrap && hierarchyChk) {
        hierarchyWrap.style.display = isTopHierarchyObj ? 'inline-flex' : 'none';
        hierarchyChk.checked = !!rec.data.overrideHierarchyColor;
        hierarchyChk.onchange = (e) => {
          rec.data.overrideHierarchyColor = !!e.target.checked;
          if (rec.data.overrideHierarchyColor) {
            rec.data.hasCustomColor = true;
            rec.data.color = colorInput.value || rec.data.color || '#38bdf8';
            if (colorHexLabel) colorHexLabel.textContent = rec.data.color.toUpperCase();
          }
          this.recordLocalOverride(selId, {
            overrideHierarchyColor: rec.data.overrideHierarchyColor,
            hasCustomColor: rec.data.hasCustomColor,
            color: rec.data.color
          });
          this.sceneManager.refreshObjectHierarchyColors(selId);
          this.updateOutliner();
          this.notifyChange();
        };
      }

      let displayColor = '#ffffff';
      if (lightTargetRec) {
        displayColor = lightTargetRec.data.color || (lightTargetRec.mesh?.color ? '#' + lightTargetRec.mesh.color.getHexString() : '#fff0d0');
      } else if (rec.data.hasCustomColor && rec.data.color) {
        displayColor = rec.data.color;
      } else if (!isModelOrActor) {
        displayColor = rec.data.color || (rec.mesh?.material?.color ? '#' + rec.mesh.material.color.getHexString() : '#3498db');
        rec.data.color = displayColor;
      }

      colorInput.value = displayColor.startsWith('#') ? displayColor : '#' + displayColor;
      if (colorHexLabel) {
        colorHexLabel.textContent = (isModelOrActor && !rec.data.hasCustomColor) ? '原生贴图' : colorInput.value.toUpperCase();
      }

      colorInput.oninput = (e) => {
        const val = e.target.value;
        if (colorHexLabel) colorHexLabel.textContent = val.toUpperCase();
        rec.data.hasCustomColor = true;
        rec.data.color = val;
        if (lightTargetRec) {
          this.sceneManager.setObjectColor(lightTargetRec.data.id, val, true);
          this.recordLocalOverride(lightTargetRec.data.id, { hasCustomColor: true, color: val });
        } else {
          this.sceneManager.setObjectColor(selId, val, true);
          this.recordLocalOverride(selId, { hasCustomColor: true, color: val, overrideHierarchyColor: !!rec.data.overrideHierarchyColor });
        }
        if (rec.parentId) {
          let rootRec = rec;
          while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
            rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
          }
          if (rootRec && rootRec.data) {
            rootRec.data.childColors = rootRec.data.childColors || {};
            rootRec.data.childColors[rec.data.name] = val;
          }
        }
        if (this.engine.autoKey) {
          this.engine.setKeyframe(rec.data, 'color', val, this.engine.currentFrame);
          this.curveEditor.draw();
        }
        if (rec.data?.type === "camera" || rec.data?.type === "camera_ref") {
          this.updateCameraPaneAspectBorders?.();
        }
        this.updateOutliner();
        this.notifyChange();
      };

      const palEl = document.getElementById('semantic-color-palette');
      if (palEl) {
        const SEMANTIC_SWATCHES = [
          '#FF1744', '#00E676', '#2979FF', '#FFEA00', '#D500F9', '#00E5FF',
          '#FF6D00', '#76FF03', '#F50057', '#651FFF', '#1DE9B6', '#FFC400'
        ];
        palEl.innerHTML = '';
        for (const swHex of SEMANTIC_SWATCHES) {
          const swEl = document.createElement('div');
          swEl.className = 'semantic-color-swatch';
          swEl.setAttribute('role', 'button');
          swEl.setAttribute('tabindex', '0');
          swEl.style.setProperty('background', swHex, 'important');
          swEl.style.setProperty('background-color', swHex, 'important');
          swEl.title = `一键设为标准色卡 ${swHex}`;
          swEl.onclick = (ev) => {
            ev.stopPropagation();
            colorInput.value = swHex;
            colorInput.oninput?.({ target: colorInput });
          };
          palEl.appendChild(swEl);
        }
      }
    }

    if (deleteBtn) {
      // Allow deleting any object or camera (including default Director Camera 1); only protect the stage ground grid
      const isProtected = (selId === 'grid_default' || rec.data.type === 'grid');
      deleteBtn.style.display = isProtected ? 'none' : 'block';
      deleteBtn.onclick = () => {
        this.deleteSelectedObjectAndCleanup(selId);
      };
    }

    const quickAlignBtn = document.getElementById('btn-quick-houdini-align');
    if (quickAlignBtn) {
      if (rec.data.type === 'camera' && rec.isFbxImported) {
        if (quickAlignBtn) quickAlignBtn.style.display = 'inline-block';
        if (quickAlignBtn) quickAlignBtn.textContent = rec.isHoudiniAligned ? '已对齐Houdini' : '对齐Houdini';
        quickAlignBtn.style.background = rec.isHoudiniAligned ? '#10b981' : '#3b82f6';
        if (quickAlignBtn) quickAlignBtn.onclick = () => {
          this.toggleHoudiniCameraAlignment(selId);
        };
      } else {
        if (quickAlignBtn) quickAlignBtn.style.display = 'none';
        if (quickAlignBtn) quickAlignBtn.onclick = null;
      }
    }

    this.updateInspectorTransformsOnly();
    this.renderEntitySpecificParams(rec);
  }

  renderEntitySpecificParams(rec) {
    const container = document.getElementById('entity-params-content');
    if (!container) return;
    container.innerHTML = '';

    const id = rec.data.id;
    const type = rec.data.type;

    const bindInput = (selector, eventType, handler) => {
      const el = container.querySelector(selector);
      if (el) el.addEventListener(eventType, handler);
    };

    if (type === "null") {
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">节点类型</span>
          <span style="font-size:11px;color:#38bdf8;font-weight:600;">Null 空物体层级 (Transform Locator)</span>
        </div>
        <div style="font-size:10px;color:#94a3b8;line-height:1.4;margin-top:4px;">
          提供相机或子物体的父级空间坐标系变换（位置 / 旋转 / 缩放），确保跨场景层级与世界坐标 1:1 统一。
        </div>
      `;
      return;
    }
    if (type === "scene_module") {  // 0.8.7 scene module: its params as a form, its overrides
      const ent = this.sceneModules?.entries.get(id);
      const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      const params = { ...(ent?.defaults || {}), ...(ent?.ctx?.params || {}) };
      const field = (k, v) => {
        if (typeof v === 'boolean') return `<input data-p="${esc(k)}" type="checkbox" ${v ? 'checked' : ''}>`;
        if (typeof v === 'number') return `<input data-p="${esc(k)}" class="num-input" type="number" step="any" value="${v}" style="width:80px;">`;
        if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) return `<input data-p="${esc(k)}" type="color" value="${v}">`;
        if (typeof v === 'string') return `<input data-p="${esc(k)}" type="text" value="${esc(v)}" style="flex:1;height:22px;background:#181e2b;border:1px solid #283348;color:var(--text-primary);border-radius:4px;font-size:11px;">`;
        return `<span style="font-size:10px;color:#94a3b8;" title="用 update_scene_module 指令修改">${esc(JSON.stringify(v)).slice(0, 40)}</span>`;
      };
      const nOv = Object.keys(rec.data.overrides || {}).length;
      container.innerHTML = `
        <div style="font-size:10px;font-weight:700;color:#38bdf8;margin-bottom:4px;">场景模块 · ${esc(rec.data.src || '')}</div>
        ${ent?.error ? `<div style="font-size:10px;color:#ef4444;margin-bottom:4px;">${esc(ent.error)}</div>` : ''}
        ${Object.keys(params).length ? Object.entries(params).map(([k, v]) => `<div class="control-row"><span class="control-label">${esc(k)}</span>${field(k, v)}</div>`).join('')
          : '<div style="font-size:10px;color:#94a3b8;">这个模块没有参数。</div>'}
        <div class="control-row"><span class="control-label">部件覆盖</span><span style="font-size:11px;">${nOv} 个</span>
          ${nOv ? '<button id="sm-clear-ov" class="btn-secondary" style="font-size:10px;padding:1px 6px;margin-left:6px;">全部清除</button>' : ''}</div>
        <div style="font-size:10px;color:#94a3b8;line-height:1.4;margin-top:4px;">改参数会重新运行模块代码。部件在大纲里展开这个模块后可选中、分层、改可见/颜色/灯光，改动存成覆盖项。</div>
      `;
      container.querySelectorAll('[data-p]').forEach((el) => el.addEventListener('change', () => {
        const k = el.getAttribute('data-p');
        const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? parseFloat(el.value) : el.value;
        if (el.type === 'number' && !Number.isFinite(v)) return;
        this.upsertSceneModule?.({ id, params: { [k]: v } }, true).then(() => this.notifyChange?.({ immediateUndo: true }));
      }));
      bindInput('#sm-clear-ov', 'click', () => {
        this.upsertSceneModule?.({ id, overrides: Object.fromEntries(Object.keys(rec.data.overrides || {}).map(k => [k, null])) }, true)
          .then(() => { this.notifyChange?.({ immediateUndo: true }); this.renderEntitySpecificParams(rec); });
      });
      return;
    }
    if (type === "module_part") {  // 0.8.7 a node of a scene module's tree (scene_modules.js registerParts)
      const mgr = this.sceneModules;
      const d = rec.data, o = rec.mesh;
      const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      const modRec = this.sceneManager.sceneObjects.get(d.moduleId);
      const ov = (modRec?.data.overrides || {})[d.partPath] || {};
      const hex = (c) => (c && c.isColor ? '#' + c.getHexString() : '#ffffff');
      const mat = Array.isArray(o?.material) ? o.material[0] : o?.material;
      container.innerHTML = `
        <div style="font-size:10px;font-weight:700;color:#38bdf8;margin-bottom:4px;">模块部件 · ${esc(d.partKind)}</div>
        <div style="font-size:10px;color:#94a3b8;word-break:break-all;margin-bottom:4px;">${esc(d.partPath)}</div>
        <div class="control-row"><span class="control-label">可见</span><input id="mp-vis" type="checkbox" ${o?.visible !== false ? 'checked' : ''}></div>
        ${o?.isLight ? `
        <div class="control-row"><span class="control-label">灯光强度</span><input id="mp-int" class="num-input" type="number" step="any" min="0" value="${+(o.intensity || 0).toFixed(4)}" style="width:80px;"></div>
        <div class="control-row"><span class="control-label">灯光颜色</span><input id="mp-lcol" type="color" value="${hex(o.color)}"></div>` : ''}
        ${mat?.color?.isColor ? `
        <div class="control-row"><span class="control-label">材质颜色</span><input id="mp-mcol" type="color" value="${hex(mat.color)}" title="改的是这个部件的材质；代码里和别的部件共用的材质会一起变"></div>` : ''}
        <div class="control-row"><span class="control-label">覆盖项</span><span style="font-size:10px;word-break:break-all;">${Object.keys(ov).length ? esc(Object.keys(ov).join(', ')) : '无'}</span>
          ${Object.keys(ov).length ? '<button id="mp-clear" class="btn-secondary" style="font-size:10px;padding:1px 6px;margin-left:6px;">清除</button>' : ''}</div>
        <div style="font-size:10px;color:#94a3b8;line-height:1.4;margin-top:4px;">部件由模块代码生成，代码可能每帧设置它的位置 / 可见；这里的改动（含 Gizmo 移动、删除 = 隐藏）存成模块的覆盖项，压过代码的值。部件不能打关键帧。</div>
      `;
      const set = (props) => {
        mgr?.setPartOverride(id, props);
        this.notifyChange?.({ immediateUndo: true });
        this.renderEntitySpecificParams(rec);
        this.updateOutliner?.();
      };
      bindInput('#mp-vis', 'change', (e) => set({ visible: e.target.checked }));
      bindInput('#mp-int', 'change', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) set({ intensity: v }); });
      bindInput('#mp-lcol', 'change', (e) => set({ color: e.target.value }));
      bindInput('#mp-mcol', 'change', (e) => set({ 'material.color': e.target.value }));
      bindInput('#mp-clear', 'click', () => set(null));
      return;
    }
    if (type === "particles") {  // 0.8.5 particle effect (web/js/particles.js)
      const d = rec.data;
      const presets = [['fire', '火'], ['smoke', '烟'], ['dust', '尘'], ['sparks', '火花'], ['embers', '余烬'], ['rain', '雨'], ['snow', '雪'], ['mist', '薄雾']];
      const num = (k, dflt) => (d[k] !== undefined ? d[k] : dflt);
      const wind = Array.isArray(d.wind) ? d.wind : [0, 0, 0];
      container.innerHTML = `
        <div style="font-size:10px;font-weight:700;color:#f59e0b;margin-bottom:4px;">粒子特效（three.quarks，出片结果固定）</div>
        <div class="control-row"><span class="control-label">预设</span>
          <select id="pt-preset" style="flex:1;height:22px;background:#181e2b;border:1px solid #283348;color:var(--text-primary);border-radius:4px;font-size:11px;">
            ${presets.map(([k, l]) => `<option value="${k}" ${d.preset === k ? 'selected' : ''}>${l}</option>`).join('')}
          </select></div>
        <div class="control-row"><span class="control-label">发射量</span><input id="pt-rate" class="num-input" type="number" min="0" max="20" step="0.1" value="${num('rate', 1)}" style="width:64px;"></div>
        <div class="control-row"><span class="control-label">大小</span><input id="pt-size" class="num-input" type="number" min="0.05" max="20" step="0.1" value="${num('size', 1)}" style="width:64px;"></div>
        <div class="control-row"><span class="control-label">速度</span><input id="pt-speed" class="num-input" type="number" min="0" max="20" step="0.1" value="${num('speed', 1)}" style="width:64px;"></div>
        <div class="control-row"><span class="control-label">范围(米)</span><input id="pt-area" class="num-input" type="number" min="0.1" max="100" step="0.5" value="${num('area', 1)}" style="width:64px;" title="雨、雪、尘、雾的发射面宽度"></div>
        <div class="control-row"><span class="control-label">风 X / Z</span>
          <input id="pt-wind-x" class="num-input" type="number" step="0.1" value="${wind[0] || 0}" style="width:52px;">
          <input id="pt-wind-z" class="num-input" type="number" step="0.1" value="${wind[2] || 0}" style="width:52px;"></div>
        <div class="control-row"><span class="control-label">随机种子</span><input id="pt-seed" class="num-input" type="number" min="1" step="1" value="${num('seed', 1)}" style="width:64px;"></div>
        <div class="control-row"><span class="control-label">进 mask 通道</span><input id="pt-mask" type="checkbox" ${d.passes?.mask ? 'checked' : ''} title="勾选后在 mask 通道里以这个物体的遮罩色出现（做烟、火的遮罩）；depth / normal 通道里粒子始终不出现"></div>
        <div style="font-size:10px;color:#94a3b8;line-height:1.4;margin-top:4px;">粒子只在 shader 通道出现；勾选后也进 mask。路径追踪不渲染粒子。</div>
      `;
      const apply = () => {
        const v = (sel) => container.querySelector(sel);
        this.upsertParticles?.({ id, preset: v('#pt-preset').value, rate: v('#pt-rate').value, size: v('#pt-size').value,
          speed: v('#pt-speed').value, area: v('#pt-area').value, seed: v('#pt-seed').value,
          wind: [parseFloat(v('#pt-wind-x').value) || 0, 0, parseFloat(v('#pt-wind-z').value) || 0], mask: v('#pt-mask').checked }, true)
          .then(() => this.notifyChange?.({ immediateUndo: true }));
      };
      for (const sel of ['#pt-preset', '#pt-rate', '#pt-size', '#pt-speed', '#pt-area', '#pt-wind-x', '#pt-wind-z', '#pt-seed', '#pt-mask']) {
        bindInput(sel, 'change', apply);
      }
      return;
    }
    if (type === "camera_trajectory_curve") {
      const targetId = rec.data.targetObjectId || rec.data.targetCameraId || null;
      const targetRec = targetId ? this.sceneManager.sceneObjects.get(targetId) : null;
      const isTargetCam = !!(targetRec && (targetRec.data?.type === "camera" || targetRec.data?.type === "camera_ref"));
      const isPickingTarget = (this.activePathTargetPickCurveId === id);
      const targetBtnText = isPickingTarget
        ? "请在视窗或层级中点击目标... (Esc取消)"
        : (targetRec ? `${targetRec.data.name || targetId}` : "点击选择目标 (相机/角色/物体)");
      const tension = parseFloat((rec.data.bezierTension !== undefined ? rec.data.bezierTension : 0.5).toFixed(2));
      const startPct = Math.max(0, Math.min(99, parseFloat(rec.data.startPct !== undefined ? rec.data.startPct : 0) || 0));
      const endPct = Math.max(startPct + 1, Math.min(100, parseFloat(rec.data.endPct !== undefined ? rec.data.endPct : 100) || 100));
      const isReverse = !!rec.data.reverse;
      const facePath = rec.data.facePath !== undefined ? !!rec.data.facePath : (rec.data.bezierTrajectory?.facePath !== undefined ? !!rec.data.bezierTrajectory.facePath : true);
      const pathRotation = parseFloat((rec.data.pathRotation !== undefined ? (parseFloat(rec.data.pathRotation) || 0) : (rec.data.bezierTrajectory?.pathRotation || 0)).toFixed(1));
      const cids = rec.childrenIds || [];

      container.innerHTML = `
        <div style="font-size:10px;font-weight:700;color:#00d2ff;margin-bottom:4px;">路径曲线 (3D Bezier Path)</div>
        <div class="control-row">
          <span class="control-label">驱动目标</span>
          <div style="display:flex;align-items:center;gap:4px;flex:1;justify-content:flex-end;">
            <button id="btn-traj-select-cam" class="btn-secondary" style="height:22px;padding:0 8px;font-size:10px;color:${isPickingTarget ? "#ffea00" : (targetRec ? "#34d399" : "#38bdf8")};border:1px solid ${isPickingTarget ? "#ffea00" : (targetRec ? "#10b981" : "#38bdf8")};background:${isPickingTarget ? "rgba(250,204,21,0.16)" : (targetRec ? "rgba(16,185,129,0.12)" : "rgba(56,189,248,0.12)")};border-radius:4px;cursor:pointer;font-weight:600;" title="点击重新选择驱动目标（可选择任意相机、角色或物体沿此路径运动）">
              ${targetBtnText}
            </button>
          </div>
        </div>
        <div style="font-size:10px;color:#94a3b8;line-height:1.4;margin:4px 0 6px 0;padding:5px 7px;background:rgba(15,23,42,0.6);border-radius:4px;border:1px solid #1e293b;">
          点击上方<b>驱动目标</b>按钮可在 3D 视窗或场景层级中点选任意<b>相机、物体或角色</b>沿路径运动；可使用 <b>W / E / R</b> 或下方<b>控制点</b>实时调整路径形状。
        </div>
        <div class="control-row" style="margin-top:2px;">
          <span class="control-label" title="勾选后让相机或角色在曲线上从尾到头反向运动">运动方向</span>
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:11px;color:#f59e0b;font-weight:600;cursor:pointer;user-select:none;">
            <input id="traj-reverse-chk" type="checkbox" ${isReverse ? "checked" : ""} style="cursor:pointer;accent-color:#f59e0b;">
            <span>反向 (从尾到头反向运动)</span>
          </label>
        </div>
        <div class="control-row" style="margin-top:2px;">
          <span class="control-label" title="勾选后角色/物体沿路径切线方向自动朝前转向；若驱动相机且开启 LookAt Target，则边沿路径运动边注视目标">沿路径朝向</span>
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:11px;color:#10b981;font-weight:600;cursor:pointer;user-select:none;">
            <input id="traj-face-path-chk" type="checkbox" ${facePath ? "checked" : ""} style="cursor:pointer;accent-color:#10b981;">
            <span>沿路径切线朝向 (Face Path)</span>
          </label>
        </div>
        <div class="control-row">
          <span class="control-label" title="控制相机从曲线总长度的百分比位置开始运动 (例如 20%)">start (起点 %)</span>
          <div class="param-slider-group">
            <input id="traj-start-pct" class="param-slider" type="range" min="0" max="99" step="1" value="${startPct}">
            <input id="traj-start-pct-num" class="num-input" type="number" min="0" max="99" step="1" value="${startPct}" style="width:58px;text-align:right;">
            <span style="font-size:10px;color:#94a3b8;">%</span>
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="控制相机在曲线总长度的百分比位置结束运动 (例如 75%)">end (终点 %)</span>
          <div class="param-slider-group">
            <input id="traj-end-pct" class="param-slider" type="range" min="1" max="100" step="1" value="${endPct}">
            <input id="traj-end-pct-num" class="num-input" type="number" min="1" max="100" step="1" value="${endPct}" style="width:58px;text-align:right;">
            <span style="font-size:10px;color:#94a3b8;">%</span>
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="让物体或角色沿左右垂直于曲线上的点与下一个点之间的直线的轴向上旋转">rotation</span>
          <div class="param-slider-group">
            <input id="traj-path-rotation" class="param-slider" type="range" min="-180" max="180" step="1" value="${pathRotation}">
            <input id="traj-path-rotation-num" class="num-input" type="number" min="-360" max="360" step="1" value="${pathRotation}" style="width:58px;text-align:right;">
            <span style="font-size:10px;color:#94a3b8;">°</span>
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="调节三次贝塞尔曲线切线张力 (0=折线, 0.5=标准平滑贝塞尔, 1.0=大弧度)">贝塞尔曲率 (Tension)</span>
          <div class="param-slider-group">
            <input id="traj-tension" class="param-slider" type="range" min="0" max="1.2" step="0.05" value="${tension}">
            <input id="traj-tension-num" class="num-input" type="number" min="0" max="2.0" step="0.05" value="${tension}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div style="font-size:10px;font-weight:700;color:#f59e0b;margin:8px 0 4px 0;">点击选择/编辑曲线上的控制点 (${cids.length} 个)</div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px;">
          ${cids.map((cid, idx) => {
            const label = idx === 0 ? `P1(起点)` : (idx === cids.length - 1 ? `P${idx + 1}(终点)` : `P${idx + 1}`);
            const col = idx === 0 ? "#10b981" : (idx === cids.length - 1 ? "#ec4899" : "#f59e0b");
            return `<button class="traj-cp-pill" data-cp-id="${cid}" style="padding:3px 7px;font-size:10px;font-weight:600;border-radius:4px;border:1px solid ${col};background:rgba(15,23,42,0.8);color:${col};cursor:pointer;">${label}</button>`;
          }).join("")}
        </div>
        <div class="control-row" style="display:flex;gap:4px;margin-top:6px;">
          <button id="btn-traj-insert-cp" class="btn-primary" style="flex:1;height:26px;font-size:11px;background:#0284c7;border:1px solid #38bdf8;color:#fff;border-radius:4px;cursor:pointer;font-weight:600;">+ 在曲线中插入控制点</button>
          <button id="btn-traj-reset-xform" class="btn-secondary" style="height:26px;padding:0 8px;font-size:10px;border:1px solid #334155;color:#cbd5e1;border-radius:4px;cursor:pointer;" title="将整条轨迹曲线的旋转与缩放恢复为 1:1，起点对齐相机">重置变换</button>
        </div>
      `;

      const selCamBtn = container.querySelector("#btn-traj-select-cam");
      if (selCamBtn) {
        selCamBtn.onclick = (e) => {
          e.stopPropagation();
          this.startPathCurveTargetPick(id);
        };
      }

      container.querySelectorAll(".traj-cp-pill").forEach(btn => {
        btn.onclick = () => {
          const cpId = btn.dataset.cpId;
          if (cpId && this.sceneManager.sceneObjects.has(cpId)) {
            this.gizmoManager.setMode("translate");
            document.querySelectorAll(".tool-btn").forEach(b => b.classList.remove("active"));
            document.getElementById("tool-translate")?.classList.add("active");
            this.gizmoManager.attachToObject(cpId);
          }
        };
      });

      const applyTension = (raw, syncNum) => {
        let v = parseFloat(raw);
        if (isNaN(v)) v = 0.5;
        v = Math.max(0, Math.min(2.0, v));
        rec.data.bezierTension = v;
        const sEl = container.querySelector("#traj-tension");
        const nEl = container.querySelector("#traj-tension-num");
        if (sEl) sEl.value = v;
        if (syncNum && nEl) nEl.value = v;
        this.onTrajectoryCurveOrPointTransformed(id, true);
      };
      bindInput("#traj-tension", "input", (e) => applyTension(e.target.value, true));
      bindInput("#traj-tension-num", "change", (e) => applyTension(e.target.value, true));

      const applyPathRotation = (raw, syncBoth = true) => {
        let v = parseFloat(raw);
        if (isNaN(v)) v = 0;
        v = Math.max(-360, Math.min(360, parseFloat(v.toFixed(1))));
        rec.data.pathRotation = v;
        if (rec.data.bezierTrajectory) rec.data.bezierTrajectory.pathRotation = v;
        const rSlider = container.querySelector("#traj-path-rotation");
        const rNum = container.querySelector("#traj-path-rotation-num");
        if (syncBoth) {
          if (rSlider) rSlider.value = Math.max(-180, Math.min(180, v));
          if (rNum) rNum.value = v;
        }
        this.onTrajectoryCurveOrPointTransformed(id, false);
        this.notifyChange();
      };
      bindInput("#traj-path-rotation", "input", (e) => applyPathRotation(e.target.value, true));
      bindInput("#traj-path-rotation-num", "change", (e) => applyPathRotation(e.target.value, true));
      bindInput("#traj-path-rotation-num", "input", (e) => applyPathRotation(e.target.value, false));

      const applyCurveSubRangeAndDirection = (changedField = null) => {
        const revChk = container.querySelector("#traj-reverse-chk");
        const sSlider = container.querySelector("#traj-start-pct");
        const sNum = container.querySelector("#traj-start-pct-num");
        const eSlider = container.querySelector("#traj-end-pct");
        const eNum = container.querySelector("#traj-end-pct-num");

        let sVal = parseFloat(changedField === "startNum" ? sNum?.value : sSlider?.value);
        let eVal = parseFloat(changedField === "endNum" ? eNum?.value : eSlider?.value);
        if (isNaN(sVal)) sVal = rec.data.startPct ?? 0;
        if (isNaN(eVal)) eVal = rec.data.endPct ?? 100;
        sVal = Math.max(0, Math.min(99, Math.round(sVal)));
        eVal = Math.max(1, Math.min(100, Math.round(eVal)));
        if (changedField === "start" || changedField === "startNum") {
          if (sVal >= eVal) eVal = Math.min(100, sVal + 1);
        } else if (changedField === "end" || changedField === "endNum") {
          if (eVal <= sVal) sVal = Math.max(0, eVal - 1);
        } else {
          if (eVal <= sVal) eVal = Math.min(100, sVal + 1);
        }

        const rev = !!revChk?.checked;
        rec.data.startPct = sVal;
        rec.data.endPct = eVal;
        rec.data.reverse = rev;

        if (sSlider) sSlider.value = sVal;
        if (sNum) sNum.value = sVal;
        if (eSlider) eSlider.value = eVal;
        if (eNum) eNum.value = eVal;

        this.onTrajectoryCurveOrPointTransformed(id, false);
        this.notifyChange();
      };

      bindInput("#traj-reverse-chk", "change", () => applyCurveSubRangeAndDirection("reverse"));
      bindInput("#traj-face-path-chk", "change", (e) => {
        const fp = !!e.target.checked;
        rec.data.facePath = fp;
        if (rec.data.bezierTrajectory) rec.data.bezierTrajectory.facePath = fp;
        this.onTrajectoryCurveOrPointTransformed(id, false);
        this.notifyChange();
      });
      bindInput("#traj-start-pct", "input", () => applyCurveSubRangeAndDirection("start"));
      bindInput("#traj-start-pct-num", "change", () => applyCurveSubRangeAndDirection("startNum"));
      bindInput("#traj-end-pct", "input", () => applyCurveSubRangeAndDirection("end"));
      bindInput("#traj-end-pct-num", "change", () => applyCurveSubRangeAndDirection("endNum"));

      const insertBtn = container.querySelector("#btn-traj-insert-cp");
      if (insertBtn) {
        insertBtn.onclick = () => {
          this.insertControlPointOnBezierCurve(id);
        };
      }

      const resetXformBtn = container.querySelector("#btn-traj-reset-xform");
      if (resetXformBtn) {
        resetXformBtn.onclick = () => {
          rec.data.rot = [0, 0, 0];
          rec.data.scale = [1, 1, 1];
          rec.data.pathRotation = 0;
          if (rec.data.bezierTrajectory) rec.data.bezierTrajectory.pathRotation = 0;
          if (rec.mesh) {
            rec.mesh.rotation.set(0, 0, 0);
            rec.mesh.scale.set(1, 1, 1);
            rec.mesh.updateMatrixWorld(true);
          }
          this.onTrajectoryCurveOrPointTransformed(id, true);
          this.updateInspectorTransformsOnly();
        };
      }
      return;
    }
    if (type === "trajectory_control_point") {
      const curveId = rec.data.parentId;
      const curveRec = this.sceneManager.sceneObjects.get(curveId);
      const cids = curveRec?.childrenIds || [];
      const cpIdx = rec.data.cpIndex || 0;
      const autoSmooth = rec.data.autoSmoothHandles !== false;
      const mirrorHandles = rec.data.mirrorTangentHandles !== false;
      const hIn = rec.data.handleIn || [0, 0, 0];
      const hOut = rec.data.handleOut || [0, 0, 0];
      const hInId = rec.data.handleInId;
      const hOutId = rec.data.handleOutId;

      container.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
          <span style="font-size:10px;font-weight:700;color:#f59e0b;">贝塞尔轨迹控制点 P${cpIdx + 1} (Frame ${rec.data.frame || 0}F)</span>
          <button id="btn-cp-back-curve" class="btn-secondary" style="height:20px;padding:0 6px;font-size:10px;color:#00d2ff;border:1px solid #00d2ff;border-radius:3px;cursor:pointer;">选中整条曲线</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px;">
          ${cids.map((cid, idx) => {
            const isCur = (cid === id);
            return `<button class="traj-cp-pill" data-cp-id="${cid}" style="padding:2px 6px;font-size:10px;font-weight:${isCur ? "700" : "500"};border-radius:3px;border:1px solid ${isCur ? "#ffea00" : "#334155"};background:${isCur ? "rgba(250,204,21,0.2)" : "rgba(15,23,42,0.8)"};color:${isCur ? "#ffea00" : "#cbd5e1"};cursor:pointer;">P${idx + 1}</button>`;
          }).join("")}
        </div>
        <div style="margin-top:4px;padding:6px;border:1px solid #334155;border-radius:4px;background:rgba(15,23,42,0.55);">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
            <span style="font-size:10px;color:#38bdf8;font-weight:700;">贝塞尔切线手柄调节 (Handle In / Out)</span>
            <span style="font-size:9px;color:${autoSmooth ? "#10b981" : "#f59e0b"};font-weight:600;">${autoSmooth ? "自动平滑" : "手动调节"}</span>
          </div>
          <div style="font-size:9px;color:#94a3b8;margin-bottom:6px;line-height:1.35;">
            提示：可直接点击视窗中橙/青色切线端点拖拽，或对此控制点使用 <b>旋转(E) / 缩放(R)</b> 工具直接旋转/缩放切线手柄！
          </div>
          <div style="display:flex;gap:4px;margin-bottom:6px;">
            ${hInId ? `<button id="btn-cp-pick-hin" class="btn-secondary" style="flex:1;height:23px;font-size:10px;color:#38bdf8;border:1px solid #38bdf8;border-radius:3px;cursor:pointer;">拖拽入切线 (In)</button>` : ""}
            ${hOutId ? `<button id="btn-cp-pick-hout" class="btn-secondary" style="flex:1;height:23px;font-size:10px;color:#f59e0b;border:1px solid #f59e0b;border-radius:3px;cursor:pointer;">拖拽出切线 (Out)</button>` : ""}
          </div>
          <div class="control-row">
            <span class="control-label">入切线 (In XYZ)</span>
            <div style="display:flex;gap:3px;">
              <input id="cp-hin-x" class="num-input" type="number" step="0.1" value="${hIn[0]}" style="width:48px;text-align:right;">
              <input id="cp-hin-y" class="num-input" type="number" step="0.1" value="${hIn[1]}" style="width:48px;text-align:right;">
              <input id="cp-hin-z" class="num-input" type="number" step="0.1" value="${hIn[2]}" style="width:48px;text-align:right;">
            </div>
          </div>
          <div class="control-row" style="margin-top:4px;">
            <span class="control-label">出切线 (Out XYZ)</span>
            <div style="display:flex;gap:3px;">
              <input id="cp-hout-x" class="num-input" type="number" step="0.1" value="${hOut[0]}" style="width:48px;text-align:right;">
              <input id="cp-hout-y" class="num-input" type="number" step="0.1" value="${hOut[1]}" style="width:48px;text-align:right;">
              <input id="cp-hout-z" class="num-input" type="number" step="0.1" value="${hOut[2]}" style="width:48px;text-align:right;">
            </div>
          </div>
          <div class="control-row" style="margin-top:5px;display:flex;align-items:center;justify-content:space-between;">
            <label style="display:flex;align-items:center;gap:5px;font-size:10px;color:#cbd5e1;cursor:pointer;">
              <input type="checkbox" id="cp-mirror-chk" ${mirrorHandles ? "checked" : ""} style="accent-color:#38bdf8;cursor:pointer;">
              <span>对称联动切线方向</span>
            </label>
            <label style="display:flex;align-items:center;gap:5px;font-size:10px;color:#cbd5e1;cursor:pointer;">
              <input type="checkbox" id="cp-auto-smooth-chk" ${autoSmooth ? "checked" : ""} style="accent-color:#10b981;cursor:pointer;">
              <span>自动平滑</span>
            </label>
          </div>
        </div>
        <div class="control-row" style="display:flex;gap:4px;margin-top:6px;">
          <button id="btn-cp-insert-after" class="btn-secondary" style="flex:1;height:24px;font-size:10px;color:#38bdf8;border:1px solid #38bdf8;border-radius:4px;cursor:pointer;">+ 在此后插入点</button>
          ${cids.length > 2 ? `<button id="btn-cp-delete" class="btn-secondary" style="height:24px;padding:0 8px;font-size:10px;color:#ef4444;border:1px solid #ef4444;border-radius:4px;cursor:pointer;">删除此点</button>` : ""}
        </div>
      `;

      const backBtn = container.querySelector("#btn-cp-back-curve");
      if (backBtn && curveId) {
        backBtn.onclick = () => {
          this.gizmoManager.attachToObject(curveId);
        };
      }

      container.querySelectorAll(".traj-cp-pill").forEach(btn => {
        btn.onclick = () => {
          const cpId = btn.dataset.cpId;
          if (cpId && this.sceneManager.sceneObjects.has(cpId)) {
            this.gizmoManager.attachToObject(cpId);
          }
        };
      });

      const pickHInBtn = container.querySelector("#btn-cp-pick-hin");
      if (pickHInBtn && hInId) {
        pickHInBtn.onclick = () => {
          this.gizmoManager.setMode("translate");
          document.querySelectorAll(".tool-btn").forEach(b => b.classList.remove("active"));
          document.getElementById("tool-translate")?.classList.add("active");
          this.gizmoManager.attachToObject(hInId);
        };
      }
      const pickHOutBtn = container.querySelector("#btn-cp-pick-hout");
      if (pickHOutBtn && hOutId) {
        pickHOutBtn.onclick = () => {
          this.gizmoManager.setMode("translate");
          document.querySelectorAll(".tool-btn").forEach(b => b.classList.remove("active"));
          document.getElementById("tool-translate")?.classList.add("active");
          this.gizmoManager.attachToObject(hOutId);
        };
      }

      bindInput("#cp-mirror-chk", "change", (e) => {
        rec.data.mirrorTangentHandles = e.target.checked;
        this.notifyChange();
      });

      bindInput("#cp-auto-smooth-chk", "change", (e) => {
        rec.data.autoSmoothHandles = e.target.checked;
        this.onTrajectoryCurveOrPointTransformed(id, true);
        this.renderEntitySpecificParams(rec);
      });

      const updateHandles = () => {
        rec.data.autoSmoothHandles = false;
        const chk = container.querySelector("#cp-auto-smooth-chk");
        if (chk) chk.checked = false;
        rec.data.handleIn = [
          parseFloat(container.querySelector("#cp-hin-x")?.value) || 0,
          parseFloat(container.querySelector("#cp-hin-y")?.value) || 0,
          parseFloat(container.querySelector("#cp-hin-z")?.value) || 0
        ];
        rec.data.handleOut = [
          parseFloat(container.querySelector("#cp-hout-x")?.value) || 0,
          parseFloat(container.querySelector("#cp-hout-y")?.value) || 0,
          parseFloat(container.querySelector("#cp-hout-z")?.value) || 0
        ];
        this.onTrajectoryCurveOrPointTransformed(id, true);
      };
      ["#cp-hin-x", "#cp-hin-y", "#cp-hin-z", "#cp-hout-x", "#cp-hout-y", "#cp-hout-z"].forEach(sel => {
        bindInput(sel, "input", updateHandles);
      });

      const insAfterBtn = container.querySelector("#btn-cp-insert-after");
      if (insAfterBtn && curveId) {
        insAfterBtn.onclick = () => {
          this.insertControlPointOnBezierCurve(curveId, cpIdx);
        };
      }

      const delCpBtn = container.querySelector("#btn-cp-delete");
      if (delCpBtn && curveId) {
        delCpBtn.onclick = () => {
          this.deleteControlPointOnBezierCurve(curveId, cpIdx);
        };
      }
      return;
    }
    if (type === "trajectory_tangent_handle") {
      const cpId = rec.data.cpId;
      const cpRec = this.sceneManager.sceneObjects.get(cpId);
      const curveId = rec.data.parentId;
      const cpIdx = rec.data.cpIndex || 0;
      const isOut = (rec.data.handleType === "out");
      const hVec = isOut ? (cpRec?.data?.handleOut || [0, 0, 0]) : (cpRec?.data?.handleIn || [0, 0, 0]);
      const mirrorHandles = cpRec ? (cpRec.data.mirrorTangentHandles !== false) : true;

      container.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
          <span style="font-size:10px;font-weight:700;color:${isOut ? "#f59e0b" : "#38bdf8"};">P${cpIdx + 1} ${isOut ? "出切线手柄 (Handle Out)" : "入切线手柄 (Handle In)"}</span>
          <button id="btn-hdl-back-cp" class="btn-secondary" style="height:20px;padding:0 6px;font-size:10px;color:#ffea00;border:1px solid #ffea00;border-radius:3px;cursor:pointer;">返回控制点 P${cpIdx + 1}</button>
        </div>
        <div style="font-size:10px;color:#94a3b8;margin-bottom:6px;">
          可在 3D 视窗中直接拖动坐标轴手柄调节曲线切线弧度，或在下方微调相对控制点 P${cpIdx + 1} 的切线向量：
        </div>
        <div class="control-row">
          <span class="control-label">切线向量 (XYZ)</span>
          <div style="display:flex;gap:3px;">
            <input id="hdl-vec-x" class="num-input" type="number" step="0.1" value="${hVec[0]}" style="width:48px;text-align:right;">
            <input id="hdl-vec-y" class="num-input" type="number" step="0.1" value="${hVec[1]}" style="width:48px;text-align:right;">
            <input id="hdl-vec-z" class="num-input" type="number" step="0.1" value="${hVec[2]}" style="width:48px;text-align:right;">
          </div>
        </div>
        <div class="control-row" style="margin-top:6px;display:flex;align-items:center;justify-content:space-between;">
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
            <input type="checkbox" id="hdl-mirror-chk" ${mirrorHandles ? "checked" : ""} style="accent-color:#38bdf8;cursor:pointer;">
            <span>对称联动对侧切线方向</span>
          </label>
          <button id="btn-hdl-reset-auto" class="btn-secondary" style="height:22px;padding:0 8px;font-size:10px;color:#10b981;border:1px solid #10b981;border-radius:3px;cursor:pointer;">恢复自动平滑</button>
        </div>
      `;

      const backCpBtn = container.querySelector("#btn-hdl-back-cp");
      if (backCpBtn && cpId) {
        backCpBtn.onclick = () => {
          this.gizmoManager.attachToObject(cpId);
        };
      }

      bindInput("#hdl-mirror-chk", "change", (e) => {
        if (cpRec && cpRec.data) {
          cpRec.data.mirrorTangentHandles = e.target.checked;
          this.notifyChange();
        }
      });

      const resetAutoBtn = container.querySelector("#btn-hdl-reset-auto");
      if (resetAutoBtn && cpRec) {
        resetAutoBtn.onclick = () => {
          cpRec.data.autoSmoothHandles = true;
          this.onTrajectoryCurveOrPointTransformed(cpId, true);
          this.gizmoManager.attachToObject(cpId);
        };
      }

      const applyHdlVec = () => {
        if (!cpRec || !cpRec.mesh || !rec.mesh) return;
        const vx = parseFloat(container.querySelector("#hdl-vec-x")?.value) || 0;
        const vy = parseFloat(container.querySelector("#hdl-vec-y")?.value) || 0;
        const vz = parseFloat(container.querySelector("#hdl-vec-z")?.value) || 0;
        rec.mesh.position.set(cpRec.mesh.position.x + vx, cpRec.mesh.position.y + vy, cpRec.mesh.position.z + vz);
        rec.data.pos = [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z];
        this.gizmoManager.update();
        this.onTrajectoryCurveOrPointTransformed(id, true);
        this.updateInspectorTransformsOnly();
      };
      ["#hdl-vec-x", "#hdl-vec-y", "#hdl-vec-z"].forEach(sel => {
        bindInput(sel, "input", applyHdlVec);
      });
      return;
    }
    if (type === "custom_mesh") {
      const vCount = rec.data.geometry?.vertices?.length || 0;
      const fCount = rec.data.geometry?.faces?.length || 0;
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">Geometry</span>
          <span style="font-size:11px;font-family:monospace;color:#38bdf8;">${vCount} Verts / ${fCount} Faces</span>
        </div>
        <div class="control-row">
          <span class="control-label">Layer</span>
          <span style="font-size:11px;color:#f59e0b;font-weight:600;">Imported 3D Scene</span>
        </div>
      `;
      return;
    }
    if (type === "camera_bg") {
      const actCamId = this.sceneManager.activeCameraId || "director_cam_1";
      const actCamRec = this.sceneManager.sceneObjects.get(actCamId);
      const camName = actCamRec?.data?.name || actCamId;
      const maxCamDepth = Math.max(0, Math.min(10000, parseFloat(actCamRec?.data?.far ?? 100)));
      const depth = parseFloat((rec.data.depth !== undefined ? rec.data.depth : 35).toFixed(1));
      const offsetX = parseFloat((rec.data.offsetX || 0).toFixed(2));
      const offsetY = parseFloat((rec.data.offsetY || 0).toFixed(2));
      const rotX = parseFloat((rec.data.rot?.[0] || 0).toFixed(1));
      const rotY = parseFloat((rec.data.rot?.[1] || 0).toFixed(1));
      const rotZ = parseFloat((rec.data.rot?.[2] || 0).toFixed(1));
      const scaleX = parseFloat((rec.data.scale?.[0] || 1).toFixed(2));
      const scaleY = parseFloat((rec.data.scale?.[1] || 1).toFixed(2));
      const opacity = parseFloat((rec.data.opacity !== undefined ? rec.data.opacity : 1.0).toFixed(2));
      const alignToCamera = rec.data.alignToCamera !== false;
      const fitFrustum = rec.data.fitFrustum !== false;
      const fileName = rec.data.fileName || (rec.data.imageUrl ? "已加载背景图" : "默认透明预览板");

      container.innerHTML = `
        <div style="font-size:10px;font-weight:700;color:#38bdf8;margin-bottom:4px;">3D 视窗相机背景图 (关联激活相机)</div>
        <div class="control-row">
          <span class="control-label">当前关联相机</span>
          <span style="font-size:11px;color:#34d399;font-weight:600;">${camName} (Max Depth: ${maxCamDepth})</span>
        </div>
        <div class="control-row">
          <span class="control-label">图像文件</span>
          <span style="font-size:10px;color:#cbd5e1;font-family:monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px;" title="${fileName}">${fileName}</span>
        </div>
        <div class="control-row" style="display:flex;gap:4px;margin-top:4px;">
          <button id="btn-bg-upload-img" class="btn-primary" style="flex:1;height:26px;font-size:11px;background:#0284c7;border:1px solid #38bdf8;color:#fff;border-radius:4px;cursor:pointer;font-weight:600;">更换/导入图片</button>
          <button id="btn-bg-add-layer" class="btn-secondary" style="flex:1;height:26px;font-size:11px;border:1px solid #334155;color:#38bdf8;border-radius:4px;cursor:pointer;font-weight:600;">+ 新增背景图层</button>
        </div>
        <div class="control-row" style="margin-top:4px;">
          <span class="control-label">正面朝向相机</span>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
            <input type="checkbox" id="bg-align-cam-chk" ${alignToCamera ? "checked" : ""} style="accent-color:#10b981;cursor:pointer;">
            <span>正面永远对齐激活相机</span>
          </label>
        </div>
        <div class="control-row">
          <span class="control-label">视锥自适应</span>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
            <input type="checkbox" id="bg-fit-frustum-chk" ${fitFrustum ? "checked" : ""} style="accent-color:#38bdf8;cursor:pointer;">
            <span>随深度自动铺满相机视锥</span>
          </label>
        </div>
        <div class="control-row">
          <span class="control-label" title="在激活相机位置 (0) 与最大锥体深度 (${maxCamDepth}) 之间调节背景图前后距离">视锥深度 (0~${maxCamDepth})</span>
          <div class="param-slider-group">
            <input id="bg-depth" class="param-slider" type="range" min="0" max="${Math.max(1, maxCamDepth)}" step="0.5" value="${depth}">
            <input id="bg-depth-num" class="num-input" type="number" min="0" max="${Math.max(1, maxCamDepth)}" step="0.5" value="${depth}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">透明度 (Alpha)</span>
          <div class="param-slider-group">
            <input id="bg-opacity" class="param-slider" type="range" min="0" max="1" step="0.02" value="${opacity}">
            <input id="bg-opacity-num" class="num-input" type="number" min="0" max="1" step="0.02" value="${opacity}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div style="height:1px;background:#283042;margin:6px 0;"></div>
        <div style="font-size:10px;font-weight:700;color:#f59e0b;margin-bottom:2px;">视锥内位移 · 旋转 · 缩放微调</div>
        <div class="control-row">
          <span class="control-label">水平位移 (X)</span>
          <div class="param-slider-group">
            <input id="bg-off-x" class="param-slider" type="range" min="-50" max="50" step="0.1" value="${offsetX}">
            <input id="bg-off-x-num" class="num-input" type="number" min="-500" max="500" step="0.1" value="${offsetX}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">垂直位移 (Y)</span>
          <div class="param-slider-group">
            <input id="bg-off-y" class="param-slider" type="range" min="-50" max="50" step="0.1" value="${offsetY}">
            <input id="bg-off-y-num" class="num-input" type="number" min="-500" max="500" step="0.1" value="${offsetY}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">旋转偏移 (Z°)</span>
          <div class="param-slider-group">
            <input id="bg-rot-z" class="param-slider" type="range" min="-180" max="180" step="0.5" value="${rotZ}">
            <input id="bg-rot-z-num" class="num-input" type="number" min="-360" max="360" step="0.5" value="${rotZ}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">俯仰 / 偏航 (X°/Y°)</span>
          <div style="display:flex;gap:4px;flex:1;justify-content:flex-end;">
            <input id="bg-rot-x-num" class="num-input" type="number" min="-180" max="180" step="1" value="${rotX}" style="width:62px;text-align:right;" title="俯仰角 X°">
            <input id="bg-rot-y-num" class="num-input" type="number" min="-180" max="180" step="1" value="${rotY}" style="width:62px;text-align:right;" title="偏航角 Y°">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">水平缩放 (Scale X)</span>
          <div class="param-slider-group">
            <input id="bg-scale-x" class="param-slider" type="range" min="0.1" max="5" step="0.05" value="${scaleX}">
            <input id="bg-scale-x-num" class="num-input" type="number" min="0.02" max="50" step="0.05" value="${scaleX}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">垂直缩放 (Scale Y)</span>
          <div class="param-slider-group">
            <input id="bg-scale-y" class="param-slider" type="range" min="0.1" max="5" step="0.05" value="${scaleY}">
            <input id="bg-scale-y-num" class="num-input" type="number" min="0.02" max="50" step="0.05" value="${scaleY}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row" style="margin-top:6px;">
          <button id="btn-bg-reset-transform" class="btn-secondary" style="width:100%;height:24px;font-size:10px;border:1px solid #334155;color:#cbd5e1;cursor:pointer;border-radius:4px;">重置背景图位移/旋转/缩放</button>
        </div>
      `;

      const uploadBtn = container.querySelector("#btn-bg-upload-img");
      if (uploadBtn) {
        uploadBtn.onclick = () => {
          const bgInput = document.getElementById("file-import-bg-image");
          if (bgInput) {
            this._targetBgEntityId = id;
            bgInput.value = "";
            bgInput.click();
          }
        };
      }
      const addLayerBtn = container.querySelector("#btn-bg-add-layer");
      if (addLayerBtn) {
        addLayerBtn.onclick = () => {
          const bgInput = document.getElementById("file-import-bg-image");
          if (bgInput) {
            this._targetBgEntityId = null;
            bgInput.value = "";
            bgInput.click();
          } else {
            this.createEntityByType("camera_bg");
          }
        };
      }

      bindInput("#bg-align-cam-chk", "change", (e) => {
        this.sceneManager.updateCameraBackgroundParams(id, { alignToCamera: e.target.checked });
        this.updateInspectorTransformsOnly();
        this.notifyChange();
      });
      bindInput("#bg-fit-frustum-chk", "change", (e) => {
        this.sceneManager.updateCameraBackgroundParams(id, { fitFrustum: e.target.checked });
        this.updateInspectorTransformsOnly();
        this.notifyChange();
      });

      const bindBgPair = (sSel, nSel, minV, maxV, onApply) => {
        const sEl = container.querySelector(sSel);
        const nEl = container.querySelector(nSel);
        const apply = (raw, syncNum) => {
          let v = parseFloat(raw);
          if (isNaN(v)) v = 0;
          v = Math.max(minV, Math.min(maxV, v));
          if (sEl) sEl.value = v;
          if (syncNum && nEl) nEl.value = v;
          onApply(v);
          this.updateInspectorTransformsOnly();
          this.notifyChange();
        };
        if (sEl) sEl.addEventListener("input", (e) => apply(e.target.value, true));
        if (nEl) {
          nEl.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") nEl.blur(); });
          nEl.addEventListener("input", (e) => {
            const raw = e.target.value.trim();
            if (raw === "" || raw === "-" || raw.endsWith(".")) return;
            const v = parseFloat(raw);
            if (!isNaN(v)) apply(v, false);
          });
          nEl.addEventListener("change", (e) => apply(e.target.value, true));
          nEl.addEventListener("blur", (e) => apply(e.target.value, true));
        }
      };

      bindBgPair("#bg-depth", "#bg-depth-num", 0, Math.max(1, maxCamDepth), (v) => {
        this.sceneManager.updateCameraBackgroundParams(id, { depth: v });
      });
      bindBgPair("#bg-opacity", "#bg-opacity-num", 0, 1, (v) => {
        this.sceneManager.updateCameraBackgroundParams(id, { opacity: v });
      });
      bindBgPair("#bg-off-x", "#bg-off-x-num", -500, 500, (v) => {
        this.sceneManager.updateCameraBackgroundParams(id, { offsetX: v });
      });
      bindBgPair("#bg-off-y", "#bg-off-y-num", -500, 500, (v) => {
        this.sceneManager.updateCameraBackgroundParams(id, { offsetY: v });
      });
      bindBgPair("#bg-rot-z", "#bg-rot-z-num", -360, 360, (v) => {
        const curRot = rec.data.rot || [0, 0, 0];
        this.sceneManager.updateCameraBackgroundParams(id, { rot: [curRot[0], curRot[1], v] });
      });
      bindInput("#bg-rot-x-num", "input", (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v)) {
          const curRot = rec.data.rot || [0, 0, 0];
          this.sceneManager.updateCameraBackgroundParams(id, { rot: [v, curRot[1], curRot[2]] });
          this.updateInspectorTransformsOnly();
          this.notifyChange();
        }
      });
      bindInput("#bg-rot-y-num", "input", (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v)) {
          const curRot = rec.data.rot || [0, 0, 0];
          this.sceneManager.updateCameraBackgroundParams(id, { rot: [curRot[0], v, curRot[2]] });
          this.updateInspectorTransformsOnly();
          this.notifyChange();
        }
      });
      bindBgPair("#bg-scale-x", "#bg-scale-x-num", 0.02, 50, (v) => {
        const curScale = rec.data.scale || [1, 1, 1];
        this.sceneManager.updateCameraBackgroundParams(id, { scale: [v, curScale[1], 1] });
      });
      bindBgPair("#bg-scale-y", "#bg-scale-y-num", 0.02, 50, (v) => {
        const curScale = rec.data.scale || [1, 1, 1];
        this.sceneManager.updateCameraBackgroundParams(id, { scale: [curScale[0], v, 1] });
      });

      const resetBtn = container.querySelector("#btn-bg-reset-transform");
      if (resetBtn) {
        resetBtn.onclick = () => {
          this.sceneManager.updateCameraBackgroundParams(id, {
            offsetX: 0,
            offsetY: 0,
            rot: [0, 0, 0],
            scale: [1, 1, 1],
            alignToCamera: true,
            fitFrustum: true
          });
          this.renderEntitySpecificParams(rec);
          this.updateInspectorTransformsOnly();
          this.notifyChange();
        };
      }
      return;
    }
    if (type === "gaussian_splat") {
      const splatCount = rec.data.splatCount || 0;
      const splatMode = rec.data.splatMode || "scene";
      const splatScale = parseFloat((rec.data.splatScale !== undefined ? rec.data.splatScale : 1.0).toFixed(2));
      const anisotropy = parseFloat((rec.data.anisotropy !== undefined ? rec.data.anisotropy : 1.0).toFixed(2));
      const kernelSharpness = parseFloat((rec.data.kernelSharpness !== undefined ? rec.data.kernelSharpness : 1.0).toFixed(2));
      const opacity = parseFloat((rec.data.opacity !== undefined ? rec.data.opacity : 1.0).toFixed(2));
      const alphaCutoff = parseFloat((rec.data.alphaCutoff !== undefined ? rec.data.alphaCutoff : 0.015).toFixed(3));
      const cropRadius = parseFloat((rec.data.cropRadius !== undefined ? rec.data.cropRadius : 0.0).toFixed(1));
      const brightness = parseFloat((rec.data.brightness !== undefined ? rec.data.brightness : 1.0).toFixed(2));
      const saturation = parseFloat((rec.data.saturation !== undefined ? rec.data.saturation : 1.0).toFixed(2));
      const autoCenter = rec.data.autoCenter !== undefined ? !!rec.data.autoCenter : true;
      const flipY = !!rec.data.flipY;
      const lockToCamera = !!rec.data.lockToCamera;
      const fileName = rec.data.fileName || "内置实时高斯泼溅场景 (Procedural 3DGS)";

      container.innerHTML = `
        <div style="font-size:10px;font-weight:700;color:#a855f7;margin-bottom:4px;">3D Gaussian Splatting (EWA 各向异性协方差引擎)</div>
        <div class="control-row">
          <span class="control-label">高斯椭球总数</span>
          <span style="font-size:11px;color:#38bdf8;font-family:monospace;font-weight:700;">${splatCount.toLocaleString()} Splats</span>
        </div>
        <div class="control-row">
          <span class="control-label">数据源文件</span>
          <span style="font-size:10px;color:#cbd5e1;font-family:monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px;" title="${fileName}">${fileName}</span>
        </div>
        <div class="control-row" style="margin-top:4px;">
          <button id="btn-gs-load-file" type="button" class="btn-primary" style="width:100%;height:26px;font-size:11px;background:#7e22ce;border:1px solid #a855f7;color:#fff;border-radius:4px;cursor:pointer;font-weight:600;">
            导入 .splat / .ply 高斯泼溅文件
          </button>
          <input id="gs-local-file-input" type="file" accept=".splat,.ply" style="display:none;">
        </div>
        <div class="control-row" style="margin-top:4px;">
          <span class="control-label">应用模式</span>
          <select id="gs-mode-select" style="flex:1;height:24px;background:#181b24;border:1px solid #334155;color:#f8fafc;font-size:11px;border-radius:4px;padding:2px 6px;">
            <option value="scene" ${splatMode !== "background" ? "selected" : ""}>3D Scene (3D 自由场景模式)</option>
            <option value="background" ${splatMode === "background" ? "selected" : ""}>Background (实时环境背景化)</option>
          </select>
        </div>
        <div class="control-row" style="display:${splatMode === "background" ? "flex" : "none"};" id="gs-lock-cam-row">
          <span class="control-label">背景跟随相机</span>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
            <input type="checkbox" id="gs-lock-cam-chk" ${lockToCamera ? "checked" : ""} style="accent-color:#a855f7;cursor:pointer;">
            <span>中心随激活相机移动 (无限远天空盒感)</span>
          </label>
        </div>
        <div class="control-row">
          <span class="control-label">核大小 (Scale)</span>
          <div class="param-slider-group">
            <input id="gs-scale" class="param-slider" type="range" min="0.1" max="5.0" step="0.05" value="${splatScale}">
            <input id="gs-scale-num" class="num-input" type="number" min="0.05" max="10.0" step="0.05" value="${splatScale}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">各向异性 (Aniso)</span>
          <div class="param-slider-group">
            <input id="gs-aniso" class="param-slider" type="range" min="0.0" max="1.0" step="0.02" value="${anisotropy}">
            <input id="gs-aniso-num" class="num-input" type="number" min="0.0" max="1.0" step="0.02" value="${anisotropy}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">核锐度 (Sharp)</span>
          <div class="param-slider-group">
            <input id="gs-sharp" class="param-slider" type="range" min="0.2" max="4.0" step="0.05" value="${kernelSharpness}">
            <input id="gs-sharp-num" class="num-input" type="number" min="0.2" max="4.0" step="0.05" value="${kernelSharpness}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">不透明度 (Opacity)</span>
          <div class="param-slider-group">
            <input id="gs-opacity" class="param-slider" type="range" min="0.0" max="1.0" step="0.02" value="${opacity}">
            <input id="gs-opacity-num" class="num-input" type="number" min="0.0" max="1.0" step="0.02" value="${opacity}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">透明阈值 (Cutoff)</span>
          <div class="param-slider-group">
            <input id="gs-cutoff" class="param-slider" type="range" min="0.001" max="0.5" step="0.005" value="${alphaCutoff}">
            <input id="gs-cutoff-num" class="num-input" type="number" min="0.001" max="0.5" step="0.005" value="${alphaCutoff}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">飞点裁剪半径</span>
          <div class="param-slider-group">
            <input id="gs-crop" class="param-slider" type="range" min="0.0" max="80.0" step="0.5" value="${cropRadius}">
            <input id="gs-crop-num" class="num-input" type="number" min="0.0" max="200.0" step="0.5" value="${cropRadius}" style="width:70px;text-align:right;" title="0 = 不裁剪，调大可剔除远端悬浮噪点 (Floater)">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">亮度 (Brightness)</span>
          <div class="param-slider-group">
            <input id="gs-bright" class="param-slider" type="range" min="0.2" max="2.5" step="0.05" value="${brightness}">
            <input id="gs-bright-num" class="num-input" type="number" min="0.1" max="3.0" step="0.05" value="${brightness}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">饱和度 (Saturate)</span>
          <div class="param-slider-group">
            <input id="gs-sat" class="param-slider" type="range" min="0.0" max="2.5" step="0.05" value="${saturation}">
            <input id="gs-sat-num" class="num-input" type="number" min="0.0" max="2.5" step="0.05" value="${saturation}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">空间与深度</span>
          <div style="display:flex;flex-direction:column;gap:4px;flex:1;">
            <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
              <input type="checkbox" id="gs-autocenter-chk" ${autoCenter ? "checked" : ""} style="accent-color:#a855f7;cursor:pointer;">
              <span>自动居中点云重心 (消除 COLMAP 原点偏移)</span>
            </label>
            <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
              <input type="checkbox" id="gs-flip-y-chk" ${flipY ? "checked" : ""} style="accent-color:#38bdf8;cursor:pointer;">
              <span>翻转 Y 轴 (兼容 COLMAP / Luma / Postshot)</span>
            </label>
          </div>
        </div>
      `;

      const loadBtn = container.querySelector("#btn-gs-load-file");
      const gsLocalInput = container.querySelector("#gs-local-file-input");
      if (gsLocalInput) {
        gsLocalInput.onchange = (e) => {
          const f = e.target.files && e.target.files[0];
          if (!f) return;
          const existingRec = this.sceneManager.sceneObjects.get(id);
          this._targetSplatEntityId = null;
          this.load3DModel(f, f.name, existingRec?.data || { id });
        };
      }
      if (loadBtn) {
        loadBtn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (gsLocalInput) {
            gsLocalInput.value = "";
            gsLocalInput.click();
            return;
          }
          const importInput = document.getElementById("file-import-3d");
          if (importInput) {
            this._targetSplatEntityId = id;
            importInput.value = "";
            importInput.click();
          }
        };
      }

      bindInput("#gs-mode-select", "change", (e) => {
        const m = e.target.value;
        this.sceneManager.updateGaussianSplatParams(id, { splatMode: m });
        this.recordLocalOverride?.(id, { splatMode: m });
        const lockRow = container.querySelector("#gs-lock-cam-row");
        if (lockRow) lockRow.style.display = (m === "background") ? "flex" : "none";
        this.updateOutliner();
        this.notifyChange({ immediateUndo: true });
      });

      bindInput("#gs-lock-cam-chk", "change", (e) => {
        const lk = !!e.target.checked;
        this.sceneManager.updateGaussianSplatParams(id, { lockToCamera: lk });
        this.recordLocalOverride?.(id, { lockToCamera: lk });
        this.notifyChange({ immediateUndo: true });
      });

      bindInput("#gs-autocenter-chk", "change", (e) => {
        const ac = !!e.target.checked;
        this.sceneManager.updateGaussianSplatParams(id, { autoCenter: ac });
        this.recordLocalOverride?.(id, { autoCenter: ac });
        this.notifyChange({ immediateUndo: true });
      });

      bindInput("#gs-flip-y-chk", "change", (e) => {
        const fy = !!e.target.checked;
        this.sceneManager.updateGaussianSplatParams(id, { flipY: fy });
        this.recordLocalOverride?.(id, { flipY: fy });
        this.updateInspectorTransformsOnly();
        this.notifyChange({ immediateUndo: true });
      });

      const bindGsPair = (sSel, nSel, paramKey, minV, maxV, defV = 1.0) => {
        const sEl = container.querySelector(sSel);
        const nEl = container.querySelector(nSel);
        const apply = (raw, syncNum) => {
          let v = parseFloat(raw);
          if (isNaN(v)) v = defV;
          v = Math.max(minV, Math.min(maxV, v));
          if (sEl) sEl.value = v;
          if (syncNum && nEl) nEl.value = v;
          this.sceneManager.updateGaussianSplatParams(id, { [paramKey]: v });
          this.recordLocalOverride?.(id, { [paramKey]: v });
          this.notifyChange();
        };
        if (sEl) sEl.addEventListener("input", (e) => apply(e.target.value, true));
        if (nEl) {
          nEl.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") nEl.blur(); });
          nEl.addEventListener("input", (e) => {
            const raw = e.target.value.trim();
            if (raw === "" || raw.endsWith(".")) return;
            const v = parseFloat(raw);
            if (!isNaN(v)) apply(v, false);
          });
          nEl.addEventListener("change", (e) => apply(e.target.value, true));
          nEl.addEventListener("blur", (e) => apply(e.target.value, true));
        }
      };

      bindGsPair("#gs-scale", "#gs-scale-num", "splatScale", 0.05, 10.0, 1.0);
      bindGsPair("#gs-aniso", "#gs-aniso-num", "anisotropy", 0.0, 1.0, 1.0);
      bindGsPair("#gs-sharp", "#gs-sharp-num", "kernelSharpness", 0.2, 4.0, 1.0);
      bindGsPair("#gs-opacity", "#gs-opacity-num", "opacity", 0.0, 1.0, 1.0);
      bindGsPair("#gs-cutoff", "#gs-cutoff-num", "alphaCutoff", 0.001, 0.5, 0.015);
      bindGsPair("#gs-crop", "#gs-crop-num", "cropRadius", 0.0, 200.0, 0.0);
      bindGsPair("#gs-bright", "#gs-bright-num", "brightness", 0.1, 3.0, 1.0);
      bindGsPair("#gs-sat", "#gs-sat-num", "saturation", 0.0, 2.5, 1.0);
      return;
    }
        if (type === 'cube') {
      const size = rec.data.size || [2, 2, 2];
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">Width (宽 X)</span>
          <input id="cube-w" type="number" step="0.2" min="0.1" value="${size[0]}" style="width:70px;text-align:right;">
        </div>
        <div class="control-row">
          <span class="control-label">Height (高 Y)</span>
          <input id="cube-h" type="number" step="0.2" min="0.1" value="${size[1]}" style="width:70px;text-align:right;">
        </div>
        <div class="control-row">
          <span class="control-label">Length (长 Z)</span>
          <input id="cube-d" type="number" step="0.2" min="0.1" value="${size[2]}" style="width:70px;text-align:right;">
        </div>
      `;

      const updateCube = () => {
        const w = parseFloat(container.querySelector('#cube-w')?.value) || 2;
        const h = parseFloat(container.querySelector('#cube-h')?.value) || 2;
        const d = parseFloat(container.querySelector('#cube-d')?.value) || 2;
        this.sceneManager.updateCubeDimensions(id, w, h, d);
        this.notifyChange();
      };

      bindInput('#cube-w', 'input', updateCube);
      bindInput('#cube-h', 'input', updateCube);
      bindInput('#cube-d', 'input', updateCube);
      return;
    }
    else if (type === 'plane') {
      const size = rec.data.size || [5, 5], divs = rec.data.divisions || [10, 10];
      container.innerHTML = `
        <div class="control-row"><span class="control-label">Width (宽 X)</span>
          <input id="plane-w" type="number" step="0.5" min="0.01" value="${size[0]}" style="width:70px;text-align:right;"></div>
        <div class="control-row"><span class="control-label">Length (长 Z)</span>
          <input id="plane-d" type="number" step="0.5" min="0.01" value="${size[1]}" style="width:70px;text-align:right;"></div>
        <div class="control-row"><span class="control-label">Divisions (细分 X / Z)</span>
          <input id="plane-dx" type="number" step="1" min="1" max="400" value="${divs[0]}" style="width:50px;text-align:right;">
          <input id="plane-dz" type="number" step="1" min="1" max="400" value="${divs[1]}" style="width:50px;text-align:right;"></div>
      `;
      const updatePlane = () => {
        const v = (sel, def) => parseFloat(container.querySelector(sel)?.value) || def;
        this.sceneManager.updatePlaneDimensions(id, [v('#plane-w', 5), v('#plane-d', 5)], [v('#plane-dx', 10), v('#plane-dz', 10)]);
        this.notifyChange();
      };
      ['#plane-w', '#plane-d', '#plane-dx', '#plane-dz'].forEach(sel => bindInput(sel, 'input', updatePlane));
      return;
    }
    else if (type === 'sphere') {
      const radius = rec.data.radius || 1;
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">Radius (半径)</span>
          <input id="sphere-r" type="number" step="0.2" min="0.1" value="${radius}" style="width:70px;text-align:right;">
        </div>
      `;
      bindInput('#sphere-r', 'input', (e) => {
        const r = parseFloat(e.target.value) || 1;
        this.sceneManager.updateSphereDimensions(id, r);
        this.notifyChange();
      });
      return;
    }
    else if (type === 'cylinder') {
      const radius = rec.data.radius || 1;
      const height = rec.data.height || 3;
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">Radius (半径)</span>
          <input id="cyl-r" type="number" step="0.2" min="0.1" value="${radius}" style="width:70px;text-align:right;">
        </div>
        <div class="control-row">
          <span class="control-label">Height (高度)</span>
          <input id="cyl-h" type="number" step="0.2" min="0.1" value="${height}" style="width:70px;text-align:right;">
        </div>
      `;
      const updateCyl = () => {
        const r = parseFloat(container.querySelector('#cyl-r')?.value) || 1;
        const h = parseFloat(container.querySelector('#cyl-h')?.value) || 3;
        this.sceneManager.updateCylinderDimensions(id, r, h);
        this.notifyChange();
      };
      bindInput('#cyl-r', 'input', updateCyl);
      bindInput('#cyl-h', 'input', updateCyl);
      return;
    }
    else if (type === 'triangle') {
      const radius = rec.data.radius || 1.5;
      const height = rec.data.height || 3;
      const segments = rec.data.segments || 3;
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">Radius (半径)</span>
          <input id="tri-r" type="number" step="0.2" min="0.1" value="${radius}" style="width:70px;text-align:right;">
        </div>
        <div class="control-row">
          <span class="control-label">Height (高度)</span>
          <input id="tri-h" type="number" step="0.2" min="0.1" value="${height}" style="width:70px;text-align:right;">
        </div>
        <div class="control-row">
          <span class="control-label">Segments (棱数)</span>
          <input id="tri-s" type="number" step="1" min="3" max="32" value="${segments}" style="width:70px;text-align:right;">
        </div>
      `;
      const updateTri = () => {
        const r = parseFloat(container.querySelector('#tri-r')?.value) || 1.5;
        const h = parseFloat(container.querySelector('#tri-h')?.value) || 3;
        const s = parseInt(container.querySelector('#tri-s')?.value, 10) || 3;
        this.sceneManager.updateTriangleDimensions(id, r, h, s);
        this.notifyChange();
      };
      bindInput('#tri-r', 'input', updateTri);
      bindInput('#tri-h', 'input', updateTri);
      bindInput('#tri-s', 'input', updateTri);
      return;
    }
    else if (type === 'light' || (type === 'group' && rec.childrenIds?.length === 1 && this.sceneManager.sceneObjects.get(rec.childrenIds[0])?.data?.type === 'light')) {
      const lightRec = (type === 'light') ? rec : this.sceneManager.sceneObjects.get(rec.childrenIds[0]);
      const lightId = lightRec.data.id;
      const lMesh = lightRec.mesh;
      const lType = lightRec.data.lightType || (lMesh?.isSpotLight ? 'spot' : lMesh?.isPointLight ? 'point' : lMesh?.isAmbientLight ? 'ambient' : 'directional');
      const isEnabled = (lightRec.data.enabled !== undefined) ? !!lightRec.data.enabled : (lMesh ? lMesh.visible !== false : true);
      const intensity = parseFloat((lightRec.data.intensity !== undefined ? lightRec.data.intensity : (lMesh?.intensity ?? 2.0)).toFixed(2));
      const distance = parseFloat((lightRec.data.distance !== undefined ? lightRec.data.distance : (lMesh?.distance ?? 0)).toFixed(1));
      const decay = parseFloat((lightRec.data.decay !== undefined ? lightRec.data.decay : (lMesh?.decay ?? 2.0)).toFixed(1));
      const castShadow = (lightRec.data.castShadow !== undefined) ? !!lightRec.data.castShadow : !!(lMesh?.castShadow);

      const typeLabelMap = {
        directional: 'Directional (平行主光)',
        point: 'Point Light (点光源)',
        spot: 'Spot Light (聚光灯)',
        ambient: 'Ambient Light (环境光)'
      };

      let extraHtml = '';
      if (lType === 'point' || lType === 'spot') {
        extraHtml += `
          <div class="control-row">
            <span class="control-label" title="光照最大衰减距离 (0 表示无限远)">照射范围 (Range)</span>
            <div class="param-slider-group">
              <input id="light-distance" class="param-slider" type="range" min="0" max="100" step="1" value="${distance}">
              <input id="light-distance-num" class="num-input" type="number" min="0" max="500" step="1" value="${distance}" style="width:70px;text-align:right;">
            </div>
          </div>
          <div class="control-row">
            <span class="control-label" title="物理距离衰减率 (标准物理值为 2.0)">距离衰减 (Decay)</span>
            <div class="param-slider-group">
              <input id="light-decay" class="param-slider" type="range" min="0" max="4" step="0.1" value="${decay}">
              <input id="light-decay-num" class="num-input" type="number" min="0" max="10" step="0.1" value="${decay}" style="width:70px;text-align:right;">
            </div>
          </div>
        `;
      }
      if (lType === 'spot') {
        const angleDeg = Math.round(((lightRec.data.angle || lMesh?.angle || Math.PI / 6) * 180) / Math.PI);
        const penumbra = parseFloat((lightRec.data.penumbra !== undefined ? lightRec.data.penumbra : (lMesh?.penumbra ?? 0.3)).toFixed(2));
        extraHtml += `
          <div class="control-row">
            <span class="control-label">光锥角度 (Angle°)</span>
            <div class="param-slider-group">
              <input id="light-angle" class="param-slider" type="range" min="5" max="85" step="1" value="${angleDeg}">
              <input id="light-angle-num" class="num-input" type="number" min="5" max="90" step="1" value="${angleDeg}" style="width:70px;text-align:right;">
            </div>
          </div>
          <div class="control-row">
            <span class="control-label">边缘柔和 (Penumbra)</span>
            <div class="param-slider-group">
              <input id="light-penumbra" class="param-slider" type="range" min="0" max="1" step="0.05" value="${penumbra}">
              <input id="light-penumbra-num" class="num-input" type="number" min="0" max="1" step="0.05" value="${penumbra}" style="width:70px;text-align:right;">
            </div>
          </div>
        `;
      }
      if (lType !== 'ambient') {
        extraHtml += `
          <div class="control-row">
            <span class="control-label">投射阴影 (Shadow)</span>
            <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
              <input type="checkbox" id="light-shadow-chk" ${castShadow ? 'checked' : ''} style="accent-color:#38bdf8;cursor:pointer;">
              <span>开启实时投影</span>
            </label>
          </div>
        `;
      }

      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">光源类型</span>
          <span style="font-size:11px;color:#ffd166;font-weight:600;">${typeLabelMap[lType] || '场景光源'}</span>
        </div>
        <div class="control-row">
          <span class="control-label">光源状态</span>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
            <input type="checkbox" id="light-enabled-chk" ${isEnabled ? 'checked' : ''} style="accent-color:#10b981;cursor:pointer;">
            <span>启用此光源照明</span>
          </label>
        </div>
        <div class="control-row">
          <span class="control-label">光照强度 (Intensity)</span>
          <div class="param-slider-group">
            <input id="light-intensity" class="param-slider" type="range" min="0" max="15" step="0.1" value="${intensity}">
            <input id="light-intensity-num" class="num-input" type="number" min="0" max="100" step="0.1" value="${intensity}" style="width:70px;text-align:right;">
          </div>
        </div>
        ${extraHtml}
      `;

      const bindLightSliderNum = (sSel, nSel, paramKey, minV, maxV, transformFn = null) => {
        const sEl = container.querySelector(sSel);
        const nEl = container.querySelector(nSel);
        const applyV = (raw, syncNum) => {
          let v = parseFloat(raw);
          if (isNaN(v)) v = 0;
          v = Math.max(minV, Math.min(maxV, v));
          if (sEl) sEl.value = v;
          if (syncNum && nEl) nEl.value = v;
          const finalV = transformFn ? transformFn(v) : v;
          this.sceneManager.updateLightParams(lightId, { [paramKey]: finalV });
          this.notifyChange();
        };
        if (sEl) sEl.addEventListener('input', (e) => applyV(e.target.value, true));
        if (nEl) {
          nEl.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') nEl.blur(); });
          nEl.addEventListener('input', (e) => {
            const raw = e.target.value.trim();
            if (raw === '' || raw.endsWith('.')) return;
            const v = parseFloat(raw);
            if (!isNaN(v)) applyV(v, false);
          });
          nEl.addEventListener('change', (e) => applyV(e.target.value, true));
          nEl.addEventListener('blur', (e) => applyV(e.target.value, true));
        }
      };

      bindInput('#light-enabled-chk', 'change', (e) => {
        this.sceneManager.updateLightParams(lightId, { enabled: e.target.checked });
        this.updateOutliner();
        this.notifyChange();
      });

      bindLightSliderNum('#light-intensity', '#light-intensity-num', 'intensity', 0, 100);
      if (lType === 'point' || lType === 'spot') {
        bindLightSliderNum('#light-distance', '#light-distance-num', 'distance', 0, 500);
        bindLightSliderNum('#light-decay', '#light-decay-num', 'decay', 0, 10);
      }
      if (lType === 'spot') {
        bindLightSliderNum('#light-angle', '#light-angle-num', 'angle', 5, 90, (deg) => (deg * Math.PI) / 180);
        bindLightSliderNum('#light-penumbra', '#light-penumbra-num', 'penumbra', 0, 1);
      }
      bindInput('#light-shadow-chk', 'change', (e) => {
        this.sceneManager.updateLightParams(lightId, { castShadow: e.target.checked });
        this.notifyChange();
      });
      return;
    }
    else if (type === 'camera' || type === 'camera_ref') {
      const fov = parseFloat((rec.data.fov || rec.mesh?.fov || 50).toFixed(1));
      const focalMm = Math.round(rec.data.focalLengthMm || this.sceneManager.fovToFocalLength(fov));
      const focusDist = parseFloat((rec.data.focusDistance !== undefined ? rec.data.focusDistance : 3.8).toFixed(1));
      const autoFocus = !!rec.data.autoFocusTarget;
      const far = Math.round(rec.data.far !== undefined ? rec.data.far : (rec.mesh?.far !== undefined ? rec.mesh.far : 100));
      const aimMode = rec.data.aimMode || 'free';
      const targetAnchor = rec.data.targetAnchor || 'chest';
      const aimDamping = parseFloat((rec.data.aimDamping !== undefined ? rec.data.aimDamping : 0.35).toFixed(2));
      const offsetX = parseFloat((rec.data.framingOffsetX || 0).toFixed(1));
      const offsetY = parseFloat((rec.data.framingOffsetY || 0).toFixed(1));
      const dutchAngle = parseFloat((rec.data.dutchAngle || 0).toFixed(1));
      const hudGuideMode = rec.data.hudGuideMode || 'all';

      const standardLenses = [16, 24, 35, 50, 85, 135];
      const isPickingThisCamTarget = !!(this.isTargetPicking && this._targetPickSourceCameraId === id);
      const hasCamTarget = !!(rec.data.targetObjectId || (rec.data.targetObjectName && rec.data.targetObjectName !== 'target'));
      let camTargetBtnLabel = 'target';
      if (isPickingThisCamTarget) {
        camTargetBtnLabel = 'target: 拾取中...';
      } else if (hasCamTarget) {
        const liveTargetRec = this.resolveTargetObjectRecord
          ? this.resolveTargetObjectRecord(rec.data.targetObjectId, rec.data.targetObjectName)
          : (rec.data.targetObjectId ? this.sceneManager.sceneObjects.get(rec.data.targetObjectId) : null);
        camTargetBtnLabel = rec.data.targetObjectName || liveTargetRec?.data?.name || rec.data.targetObjectId || 'target';
      }

      container.innerHTML = `
        <div class="control-row" style="margin-bottom:6px;display:flex;gap:6px;">
          <button id="btn-cam-pick-target" type="button" class="btn-secondary ${isPickingThisCamTarget ? 'picking' : ''}" style="flex:1;height:26px;padding:3px 10px;font-size:11.5px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:6px;background:${isPickingThisCamTarget ? 'rgba(56, 189, 248, 0.25)' : 'linear-gradient(90deg, #1e293b, #0f172a)'};border:1px solid ${isPickingThisCamTarget || hasCamTarget ? '#38bdf8' : '#334155'};color:${isPickingThisCamTarget || hasCamTarget ? '#38bdf8' : '#cbd5e1'};border-radius:5px;cursor:pointer;" title="点击在 3D 视口或右侧层级列表中拾取物体作为此相机的视线追踪与运镜目标 (再次点击或按 Esc 取消并清空)">
            ${camTargetBtnLabel}
          </button>
        </div>
        <div class="control-row" style="margin-bottom:6px;display:flex;gap:4px;">
          <button id="btn-save-base-pose" class="btn-secondary" style="flex:1;height:26px;padding:3px 8px;font-size:11px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;border:1px solid #334155;transition:all 0.15s ease;" title="点击永远将相机当前的最新位置、旋转、FOV 记录为 Base Pose">
            ${rec.basePose ? 'Base Pose (已记录 · 点击记录最新)' : 'Base Pose (点击记录最新位姿)'}
          </button>
          <button id="btn-restore-initial-pose" class="btn-secondary" style="height:26px;padding:0 10px;font-size:11px;font-weight:600;color:#38bdf8;border:1px solid #334155;cursor:pointer;display:flex;align-items:center;justify-content:center;" title="${this.hasOriginalAnimation(rec) ? '有动画关键帧相机：点击复位仅移除运镜脚本效果，保留原本的关键帧运动和 camera_control 数据' : '无动画相机：点击复位到最新记录的 Base Pose（保留 camera_control 数据）'}">复位</button>
          <button id="btn-clear-base-pose" class="btn-secondary" style="width:26px;height:26px;padding:0;font-size:11px;color:#ef4444;border:1px solid #334155;cursor:pointer;display:${rec.basePose ? 'flex' : 'none'};align-items:center;justify-content:center;" title="清除已保存的 Base Pose 记录，恢复为未记录状态">✕</button>
        </div>
        <div style="font-size:10px;font-weight:700;color:#38bdf8;margin-bottom:2px;">电影镜头焦段 (35mm Full-Frame)</div>
        <div class="lens-pill-row">
          ${standardLenses.map(mm => `<button class="lens-pill-btn ${Math.abs(focalMm - mm) <= 2 ? 'active' : ''}" data-mm="${mm}" title="切换至 ${mm}mm 电影定焦镜头">${mm}mm</button>`).join('')}
        </div>
        <div class="control-row">
          <span class="control-label">等效焦距 (mm)</span>
          <div class="param-slider-group">
            <input id="cam-focal" class="param-slider" type="range" min="12" max="135" step="1" value="${focalMm}">
            <input id="cam-focal-num" class="num-input" type="number" min="12" max="200" step="1" value="${focalMm}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label">锥体角度 (FOV)</span>
          <div class="param-slider-group">
            <input id="cam-fov" class="param-slider" type="range" min="10" max="120" step="0.5" value="${fov}">
            <input id="cam-fov-num" class="num-input" type="number" min="10" max="120" step="0.5" value="${fov}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="相机对焦平面距离 (在视锥中显示高亮对焦框)">对焦距离 (Focus)</span>
          <div class="param-slider-group">
            <input id="cam-focus" class="param-slider" type="range" min="0.5" max="30" step="0.1" value="${focusDist}">
            <input id="cam-focus-num" class="num-input" type="number" min="0.3" max="100" step="0.1" value="${focusDist}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row" style="margin-top:-2px;">
          <span class="control-label">自动跟焦 Target</span>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1;cursor:pointer;">
            <input type="checkbox" id="cam-autofocus-chk" ${autoFocus ? 'checked' : ''} style="accent-color:#10b981;cursor:pointer;">
            <span>实时测量到目标锚点距离</span>
          </label>
        </div>
        <div class="control-row">
          <span class="control-label">锥体深度 (Depth)</span>
          <div class="param-slider-group">
            <input id="cam-far" class="param-slider" type="range" min="0" max="10000" step="1" value="${far}">
            <input id="cam-far-num" class="num-input" type="number" min="0" max="10000" step="1" value="${far}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row" style="margin-top:2px;">
          <span class="control-label">视窗背景图</span>
          <button id="btn-cam-add-bg-img" class="btn-secondary" style="flex:1;height:24px;font-size:10px;color:#38bdf8;border:1px solid rgba(56,189,248,0.45);background:rgba(56,189,248,0.08);border-radius:4px;cursor:pointer;font-weight:600;" title="添加关联到当前激活相机的3D视窗背景图层 (支持多张叠加、透明通道、视锥内旋转位移缩放)">
            + 添加关联背景图 (支持多张/透明)
          </button>
        </div>

        <div style="height:1px;background:#283042;margin:6px 0;"></div>
        <div style="font-size:10px;font-weight:700;color:#10b981;margin-bottom:2px;">视线追踪与构图解算 (Live Aim Solver)</div>

        <div class="control-row">
          <span class="control-label">视线模式 (Aim)</span>
          <select id="cam-aim-mode" style="flex:1;height:24px;background:#181b24;border:1px solid #334155;color:#f8fafc;font-size:11px;border-radius:4px;padding:2px 6px;">
            <option value="free" ${aimMode !== 'look_at' ? 'selected' : ''}>Free Rotation (自由朝向)</option>
            <option value="look_at" ${aimMode === 'look_at' ? 'selected' : ''}>LookAt Target (锁定注视目标)</option>
          </select>
        </div>
        <div class="control-row">
          <span class="control-label">目标锚点部位</span>
          <select id="cam-target-anchor" style="flex:1;height:24px;background:#181b24;border:1px solid #334155;color:#38bdf8;font-size:11px;border-radius:4px;padding:2px 6px;">
            <option value="chest" ${targetAnchor === 'chest' ? 'selected' : ''}>Chest 68% (胸部 / 中景中心)</option>
            <option value="head" ${targetAnchor === 'head' ? 'selected' : ''}>Head 86% (头部 / 眼神特写)</option>
            <option value="hips" ${targetAnchor === 'hips' ? 'selected' : ''}>Hips 50% (骨盆 / 全身重心)</option>
            <option value="root" ${targetAnchor === 'root' ? 'selected' : ''}>Root 0% (脚底 / 物体原点)</option>
          </select>
        </div>
        <div class="shot-block-grid" style="margin:4px 0;">
          <button class="shot-block-btn ${rec.data.shotBlockPreset === 'ots_left' ? 'active' : ''}" data-shot="ots_left" title="在 Base Pose 基础上叠加左肩过肩机位 (再次点击恢复)">左肩过肩 (OTS-L)</button>
          <button class="shot-block-btn ${rec.data.shotBlockPreset === 'ots_right' ? 'active' : ''}" data-shot="ots_right" title="在 Base Pose 基础上叠加右肩过肩机位 (再次点击恢复)">右肩过肩 (OTS-R)</button>
        </div>
        <div class="control-row">
          <span class="control-label">取景器构图线</span>
          <select id="cam-hud-guide" style="flex:1;height:24px;background:#181b24;border:1px solid #334155;color:#cbd5e1;font-size:11px;border-radius:4px;padding:2px 6px;">
            <option value="all" ${hudGuideMode === 'all' ? 'selected' : ''}>All Guides (九宫格三分线 + 安全框 + 十字)</option>
            <option value="thirds" ${hudGuideMode === 'thirds' ? 'selected' : ''}>Rule of Thirds (仅九宫格三分线)</option>
            <option value="off" ${hudGuideMode === 'off' ? 'selected' : ''}>Off (关闭取景器辅助层)</option>
          </select>
        </div>
        <div class="control-row">
          <span class="control-label" title="模拟真实摄影师云台阻尼滞后感 (0=机械死锁, 0.7=平滑跟拍)">跟随阻尼 (Damp)</span>
          <div class="param-slider-group">
            <input id="cam-damping" class="param-slider" type="range" min="0" max="0.95" step="0.05" value="${aimDamping}">
            <input id="cam-damping-num" class="num-input" type="number" min="0" max="0.95" step="0.05" value="${aimDamping}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="水平构图偏移角 (用于将人物置于左/右黄金分割线)">水平偏移 (Pan°)</span>
          <div class="param-slider-group">
            <input id="cam-offset-x" class="param-slider" type="range" min="-30" max="30" step="0.5" value="${offsetX}">
            <input id="cam-offset-x-num" class="num-input" type="number" min="-60" max="60" step="0.5" value="${offsetX}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="垂直构图偏移角 (调节人物头顶留白 Headroom)">垂直偏移 (Tilt°)</span>
          <div class="param-slider-group">
            <input id="cam-offset-y" class="param-slider" type="range" min="-20" max="20" step="0.5" value="${offsetY}">
            <input id="cam-offset-y-num" class="num-input" type="number" min="-45" max="45" step="0.5" value="${offsetY}" style="width:70px;text-align:right;">
          </div>
        </div>
        <div class="control-row">
          <span class="control-label" title="Z轴翻滚荷兰角 (Dutch Angle 倾斜构图)">荷兰倾斜 (Roll°)</span>
          <div class="param-slider-group">
            <input id="cam-dutch" class="param-slider" type="range" min="-45" max="45" step="0.5" value="${dutchAngle}">
            <input id="cam-dutch-num" class="num-input" type="number" min="-90" max="90" step="0.5" value="${dutchAngle}" style="width:70px;text-align:right;">
          </div>
        </div>

        ${this.sceneManager.sceneObjects.has(`traj_curve_${id}`) ? `
          <div class="control-row" style="margin-top:6px;">
            <button id="btn-cam-select-traj-curve" class="btn-secondary" style="width:100%;height:25px;font-size:10px;color:#00d2ff;border:1px solid rgba(0,210,255,0.5);background:rgba(0,210,255,0.1);border-radius:4px;cursor:pointer;font-weight:600;" title="选中运镜脚本生成的 3D 贝塞尔轨迹曲线进行位移/旋转/缩放或编辑控制点">
              编辑运镜 3D 贝塞尔轨迹曲线 & 控制点
            </button>
          </div>
        ` : ""}
        ${(rec.isFbxImported || rec.data?.isFbxImported || rec.isHoudiniAligned || rec.data?.isHoudiniAligned) ? `
          <div class="control-row" style="margin-top:6px;">
            <span class="control-label">Houdini 旋转对齐</span>
            <button id="btn-toggle-houdini-align" class="btn-primary" style="flex:1;padding:5px 8px;font-size:11px;background:${(rec.isHoudiniAligned || rec.data?.isHoudiniAligned) ? '#10b981' : '#3b82f6'};border:none;color:#fff;font-weight:700;border-radius:4px;cursor:pointer;" title="一键将相机旋转对齐为 Houdini 原始 Rx Ry Rz 格式">
              ${(rec.isHoudiniAligned || rec.data?.isHoudiniAligned) ? '已对齐 Houdini 原始数据' : '对齐 Houdini 旋转数据'}
            </button>
          </div>
        ` : ''}
      `;

      const syncLensPillHighlight = (curMm) => {
        container.querySelectorAll('.lens-pill-btn').forEach(btn => {
          const bMm = parseInt(btn.dataset.mm, 10);
          btn.classList.toggle('active', Math.abs(curMm - bMm) <= 2);
        });
      };

      const updateByFocalMm = (val, updateNumInput = true) => {
        const mm = Math.max(10, Math.min(200, parseFloat(val) || 35));
        const newFov = parseFloat(this.sceneManager.focalLengthToFov(mm).toFixed(1));
        this.applyCameraLensFov(id, newFov, mm);
        const elFocal = container.querySelector('#cam-focal');
        const elFocalNum = container.querySelector('#cam-focal-num');
        const elFov = container.querySelector('#cam-fov');
        const elFovNum = container.querySelector('#cam-fov-num');
        if (elFocal) elFocal.value = Math.round(mm);
        if (updateNumInput && elFocalNum) elFocalNum.value = Math.round(mm);
        if (elFov) elFov.value = newFov;
        if (elFovNum) elFovNum.value = newFov;
        syncLensPillHighlight(mm);
      };

      const updateFov = (val, updateNumInput = true) => {
        const f = parseFloat(Math.max(10, Math.min(120, parseFloat(val) || 50)).toFixed(1));
        const newMm = Math.round(this.sceneManager.fovToFocalLength(f));
        this.applyCameraLensFov(id, f, newMm);
        const elFov = container.querySelector('#cam-fov');
        const elFovNum = container.querySelector('#cam-fov-num');
        const elFocal = container.querySelector('#cam-focal');
        const elFocalNum = container.querySelector('#cam-focal-num');
        if (elFov) elFov.value = f;
        if (updateNumInput && elFovNum) elFovNum.value = f;
        if (elFocal) elFocal.value = newMm;
        if (elFocalNum) elFocalNum.value = newMm;
        syncLensPillHighlight(newMm);
      };

      container.querySelectorAll('.lens-pill-btn').forEach(btn => {
        btn.onclick = () => updateByFocalMm(btn.dataset.mm, true);
      });

      bindInput('#cam-focal', 'input', (e) => updateByFocalMm(e.target.value, true));
      bindInput('#cam-focal-num', 'change', (e) => updateByFocalMm(e.target.value, true));
      bindInput('#cam-focal-num', 'input', (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v) && v >= 10 && v <= 200) updateByFocalMm(v, false);
      });

      bindInput('#cam-fov', 'input', (e) => updateFov(e.target.value, true));
      bindInput('#cam-fov-num', 'change', (e) => updateFov(e.target.value, true));
      bindInput('#cam-fov-num', 'input', (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v) && v >= 10 && v <= 120) updateFov(v, false);
      });

      const updateFocus = (val, updateNum = true) => {
        this.ensureDefaultCameraState?.(rec);
        const fd = Math.max(0.3, Math.min(100, parseFloat(val) || 3.8));
        const elFocus = container.querySelector('#cam-focus');
        const elFocusNum = container.querySelector('#cam-focus-num');
        if (elFocus) elFocus.value = fd;
        if (updateNum && elFocusNum) elFocusNum.value = fd.toFixed(1);
        this.sceneManager.updateCameraParams(id, { focusDistance: fd });
        this.recordCameraEditForActiveShotOrDefault?.(id, { focusDistance: fd });
        this.updateDirectorHudOverlay();
        this.notifyChange();
      };
      bindInput('#cam-focus', 'input', (e) => updateFocus(e.target.value, true));
      bindInput('#cam-focus-num', 'change', (e) => updateFocus(e.target.value, true));
      bindInput('#cam-focus-num', 'input', (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v) && v >= 0.3) updateFocus(v, false);
      });

      bindInput('#cam-autofocus-chk', 'change', (e) => {
        this.ensureDefaultCameraState?.(rec);
        this.sceneManager.updateCameraParams(id, { autoFocusTarget: e.target.checked });
        this.recordCameraEditForActiveShotOrDefault?.(id, { autoFocusTarget: e.target.checked });
        this.evaluateLiveCameraDirecting();
        this.updateDirectorHudOverlay();
        this.notifyChange();
      });

      const updateFar = (val, syncNum = true) => {
        this.ensureDefaultCameraState?.(rec);
        let parsed = parseFloat(val);
        if (isNaN(parsed)) parsed = 100;
        const d = Math.max(0, Math.min(10000, Math.round(parsed)));
        const elFar = container.querySelector('#cam-far');
        const elFarNum = container.querySelector('#cam-far-num');
        if (elFar) elFar.value = d;
        if (syncNum && elFarNum) elFarNum.value = d;
        this.sceneManager.updateCameraParams(id, { far: d });
        if (rec.basePose) {
          rec.basePose.far = d;
          rec.data.basePose = JSON.parse(JSON.stringify(rec.basePose));
        }
        if (rec.baseStagingPose) {
          rec.baseStagingPose.far = d;
        }
        this.recordCameraEditForActiveShotOrDefault?.(id, {
          far: d,
          userFar: d,
          basePose: rec.basePose || undefined
        });
        this.notifyChange();
      };

      bindInput('#cam-far', 'input', (e) => updateFar(e.target.value, true));
      bindInput('#cam-far-num', 'change', (e) => updateFar(e.target.value, true));
      bindInput('#cam-far-num', 'input', (e) => {
        const raw = e.target.value.trim();
        if (raw === '') return;
        const v = parseFloat(raw);
        if (!isNaN(v) && v >= 0 && v <= 10000) updateFar(v, false);
      });

      const addBgBtn = container.querySelector('#btn-cam-add-bg-img');
      if (addBgBtn) {
        addBgBtn.onclick = () => {
          const bgInput = document.getElementById('file-import-bg-image');
          if (bgInput) {
            this._targetBgEntityId = null;
            bgInput.value = '';
            bgInput.click();
          } else {
            this.createEntityByType('camera_bg');
          }
        };
      }

      // Live Aim & Composition bindings
      bindInput('#cam-aim-mode', 'change', (e) => {
        this.ensureDefaultCameraState?.(rec);
        const mode = e.target.value;
        this.sceneManager.updateCameraParams(id, { aimMode: mode });
        this.recordCameraEditForActiveShotOrDefault?.(id, { aimMode: mode });
        this.recomputeCameraComposite(id);
        this.evaluateLiveCameraDirecting();
        this.updateDirectorHudOverlay();
        this.notifyChange();
      });

      bindInput('#cam-target-anchor', 'change', (e) => {
        this.ensureDefaultCameraState?.(rec);
        const anc = e.target.value;
        this.sceneManager.updateCameraParams(id, { targetAnchor: anc });
        this.recordCameraEditForActiveShotOrDefault?.(id, { targetAnchor: anc });
        if (id === (this.sceneManager.activeCameraId || 'director_cam_1')) {
          this.targetAnchor = anc;
        }
        this.recomputeSingleCameraAfterParamEdit(id, false);
        this.evaluateLiveCameraDirecting();
        this.updateDirectorHudOverlay();
        this.notifyChange();
      });

      const bindSliderAndNum = (sliderSel, numSel, paramKey, minV, maxV) => {
        const sEl = container.querySelector(sliderSel);
        const nEl = container.querySelector(numSel);
        const applyVal = (raw, syncNum) => {
          this.ensureDefaultCameraState?.(rec);
          let v = parseFloat(raw);
          if (isNaN(v)) v = 0;
          v = Math.max(minV, Math.min(maxV, v));
          if (sEl) sEl.value = v;
          if (syncNum && nEl) nEl.value = v;
          this.sceneManager.updateCameraParams(id, { [paramKey]: v });
          this.recordCameraEditForActiveShotOrDefault?.(id, { [paramKey]: v });
          this.recomputeCameraComposite(id);
          this.evaluateLiveCameraDirecting();
          this.updateDirectorHudOverlay();
          this.notifyChange();
        };
        if (sEl) sEl.addEventListener('input', (e) => applyVal(e.target.value, true));
        if (nEl) {
          nEl.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') nEl.blur(); });
          nEl.addEventListener('input', (e) => {
            const raw = e.target.value.trim();
            if (raw === '' || raw === '-' || raw.endsWith('.')) return;
            const v = parseFloat(raw);
            if (!isNaN(v)) applyVal(v, false);
          });
          nEl.addEventListener('change', (e) => applyVal(e.target.value, true));
          nEl.addEventListener('blur', (e) => applyVal(e.target.value, true));
        }
      };

      bindSliderAndNum('#cam-damping', '#cam-damping-num', 'aimDamping', 0, 0.95);
      bindSliderAndNum('#cam-offset-x', '#cam-offset-x-num', 'framingOffsetX', -60, 60);
      bindSliderAndNum('#cam-offset-y', '#cam-offset-y-num', 'framingOffsetY', -45, 45);
      bindSliderAndNum('#cam-dutch', '#cam-dutch-num', 'dutchAngle', -90, 90);

      // Quick Shot Blocking buttons
      container.querySelectorAll('.shot-block-btn').forEach(btn => {
        btn.onclick = () => {
          this.applyQuickShotBlocking(id, btn.dataset.shot);
        };
      });

      bindInput('#cam-hud-guide', 'change', (e) => {
        this.ensureDefaultCameraState?.(rec);
        this.sceneManager.updateCameraParams(id, { hudGuideMode: e.target.value });
        this.recordCameraEditForActiveShotOrDefault?.(id, { hudGuideMode: e.target.value });
        this.updateDirectorHudOverlay();
        this.notifyChange();
      });

      const btnAlign = container.querySelector('#btn-toggle-houdini-align');
      if (btnAlign) {
        btnAlign.onclick = () => {
          this.toggleHoudiniCameraAlignment(id);
        };
      }

      const btnSelTraj = container.querySelector('#btn-cam-select-traj-curve');
      if (btnSelTraj) {
        btnSelTraj.onclick = () => {
          const cId = `traj_curve_${id}`;
          if (this.sceneManager.sceneObjects.has(cId)) {
            this.gizmoManager.attachToObject(cId);
          }
        };
      }

      const btnPickTarget = container.querySelector('#btn-cam-pick-target');
      if (btnPickTarget) {
        btnPickTarget.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.toggleCameraTargetPickMode?.(id);
        };
      }

      // Base Pose (Always records latest pose) & Reset (复位) Handlers
      const btnBasePose = container.querySelector('#btn-save-base-pose');
      const btnClearBasePose = container.querySelector('#btn-clear-base-pose');

      const recordCurrentAsBasePose = () => {
        this.ensureDefaultCameraState?.(rec);
        this.syncCameraBasePoseFromTransform(id);
        const foundational = rec.baseStagingPose || {
          pos: [rec.mesh.position.x, rec.mesh.position.y, rec.mesh.position.z],
          rot: [rec.mesh.rotation.x * 180 / Math.PI, rec.mesh.rotation.y * 180 / Math.PI, rec.mesh.rotation.z * 180 / Math.PI],
          fov: rec.mesh.fov || rec.data.fov || 50,
          far: rec.data.far !== undefined ? rec.data.far : (rec.mesh.far || 100)
        };
        rec.basePose = {
          pos: [...foundational.pos],
          rot: [...foundational.rot],
          fov: foundational.fov,
          far: foundational.far
        };
        rec.data.basePose = JSON.parse(JSON.stringify(rec.basePose));
        this.recordCameraEditForActiveShotOrDefault?.(id, { basePose: rec.basePose });
        this.renderEntitySpecificParams(rec);
        this.recomputeSingleCameraAfterParamEdit(id, false);
        this.notifyChange();
      };

      if (btnBasePose) {
        if (rec.basePose) {
          btnBasePose.textContent = 'Base Pose (已记录 · 点击记录最新)';
          btnBasePose.style.borderColor = '#10b981';
          btnBasePose.style.color = '#34d399';
          btnBasePose.style.background = 'rgba(16, 185, 129, 0.12)';
          btnBasePose.title = `当前已记录 Base Pose: Pos[${rec.basePose.pos.map(v=>v.toFixed(1)).join(', ')}] Rot[${rec.basePose.rot.map(v=>v.toFixed(1)).join(', ')}] FOV:${rec.basePose.fov}° — 点击将相机当前的最新位姿更新记录为 Base Pose！`;
        } else {
          btnBasePose.textContent = 'Base Pose (点击记录最新位姿)';
          btnBasePose.style.borderColor = '#334155';
          btnBasePose.style.color = '#94a3b8';
          btnBasePose.style.background = 'transparent';
          btnBasePose.title = '点击将相机当前的最新位置、旋转、FOV 记录为 Base Pose';
        }

        // Base Pose button ALWAYS records the latest pose!
        btnBasePose.onclick = (e) => {
          e.stopPropagation();
          recordCurrentAsBasePose();
        };
      }

      const btnRestoreInitial = container.querySelector('#btn-restore-initial-pose');
      if (btnRestoreInitial) {
        btnRestoreInitial.onclick = (e) => {
          e.stopPropagation();
          this.restoreCameraToBasePose(id);
        };
      }

      if (btnClearBasePose) {
        btnClearBasePose.onclick = (e) => {
          e.stopPropagation();
          this.ensureDefaultCameraState?.(rec);
          rec.basePose = null;
          rec.data.basePose = null;
          this.recordCameraEditForActiveShotOrDefault?.(id, { basePose: null });
          this.renderEntitySpecificParams(rec);
          this.recomputeCameraComposite(id);
          this.notifyChange();
        };
      }
      return;
    }
    else if (type === 'grid') {
      const size = rec.data.size || 50;
      const divs = rec.data.divisions || 75;
      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">Grid Size (尺寸)</span>
          <input id="grid-size" type="number" step="10" min="10" max="200" value="${size}" style="width:70px;text-align:right;">
        </div>
        <div class="control-row">
          <span class="control-label">Divisions (分段)</span>
          <input id="grid-divs" type="number" step="10" min="10" max="200" value="${divs}" style="width:70px;text-align:right;">
        </div>
      `;
      const updateGrid = () => {
        const s = parseInt(container.querySelector('#grid-size')?.value, 10) || 50;
        const d = parseInt(container.querySelector('#grid-divs')?.value, 10) || 75;
        this.sceneManager.updateGridParams(id, s, d, rec.data.color || '#334155');
        this.notifyChange();
      };
      bindInput('#grid-size', 'input', updateGrid);
      bindInput('#grid-divs', 'input', updateGrid);
      return;
    }

    // Resolve to root character if a child mesh or bone is selected
    let charRootRec = rec;
    while (charRootRec && charRootRec.parentId) {
      const p = this.sceneManager.sceneObjects.get(charRootRec.parentId);
      if (p) charRootRec = p;
      else break;
    }
    const isChar = charRootRec.isCharacter || charRootRec.data?.isCharacter || (charRootRec.clips && charRootRec.clips.length > 0);

    if (isChar) {
      const boneCount = charRootRec.bones ? charRootRec.bones.length : (charRootRec.data?.boneCount || 0);
      const clips = charRootRec.clips || [];
      const curClipIdx = charRootRec.activeClipIndex || 0;
      const isFrozen = !!charRootRec.freezeFirstFrame;
      const animSpeed = charRootRec.animSpeed !== undefined ? charRootRec.animSpeed : 1.0;
      const inPoseMode = this.isPoseMode && (this.activePoseCharacterId === charRootRec.data.id);
      const activeBone = inPoseMode ? this.selectedBone : null;

      let boneCardHtml = '';
      if (inPoseMode && activeBone) {
        boneCardHtml = `
          <div style="border:1px solid #f59e0b;border-radius:6px;padding:8px;background:rgba(245,158,11,0.06);margin-top:8px;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
              <span style="font-weight:700;color:#f59e0b;font-size:11px;">选中骨骼: ${activeBone.name || 'Bone'}</span>
              <button id="btn-quick-exit-pose" style="background:transparent;border:1px solid #64748b;color:#cbd5e1;padding:1px 6px;border-radius:3px;cursor:pointer;font-size:10px;">退出姿态</button>
            </div>
            <div class="control-row" style="margin-top:4px;">
              <span class="control-label">旋转 X (俯仰)</span>
              <input id="bone-rot-x" type="number" step="1" value="${(activeBone.rotation.x * 180 / Math.PI).toFixed(1)}" style="width:70px;text-align:right;">
            </div>
            <div class="control-row" style="margin-top:4px;">
              <span class="control-label">旋转 Y (偏航)</span>
              <input id="bone-rot-y" type="number" step="1" value="${(activeBone.rotation.y * 180 / Math.PI).toFixed(1)}" style="width:70px;text-align:right;">
            </div>
            <div class="control-row" style="margin-top:4px;">
              <span class="control-label">旋转 Z (翻滚)</span>
              <input id="bone-rot-z" type="number" step="1" value="${(activeBone.rotation.z * 180 / Math.PI).toFixed(1)}" style="width:70px;text-align:right;">
            </div>
            <div style="display:flex;gap:6px;margin-top:8px;">
              <button id="btn-reset-bone-rot" class="btn-secondary" style="flex:1;height:24px;font-size:10px;padding:2px;">重置此骨骼</button>
              <button id="btn-reset-all-pose" class="btn-secondary" style="flex:1;height:24px;font-size:10px;padding:2px;">重置全部骨骼</button>
            </div>
          </div>
        `;
      }

      container.innerHTML = `
        <div class="control-row">
          <span class="control-label">资产类型</span>
          <span style="font-size:11px;color:#38bdf8;font-weight:600;">
            ${boneCount > 0 ? `骨骼蒙皮角色 (${boneCount} 个骨骼节点)` : `3D 场景组 (Scene Group)`}
          </span>
        </div>
        ${boneCount > 0 ? `
          <div class="control-row" style="margin-top:6px;">
            <span class="control-label">骨骼映射</span>
            <span style="font-size:10px;color:#10b981;font-family:monospace;font-weight:700;">OMNICAM_HUMANOID_V1 (${Object.keys(this.mapHumanoidRigBones(charRootRec)).length}/22 关节)</span>
          </div>
          <div class="control-row" style="margin-top:6px;">
            <span class="control-label">标准姿态库</span>
            <div style="flex:1;display:flex;gap:4px;">
              <select id="select-humanoid-pose-preset" style="flex:1;height:24px;background:#181b24;border:1px solid #334155;color:#f8fafc;font-size:11px;border-radius:4px;padding:1px 6px;">
                <option value="t_pose" ${(charRootRec.activePosePreset || 't_pose') === 't_pose' ? 'selected' : ''}>T-Pose (标准十字校准姿态)</option>
                <option value="a_pose" ${charRootRec.activePosePreset === 'a_pose' ? 'selected' : ''}>A-Pose (自然垂臂准备姿态)</option>
                <option value="natural_stand" ${charRootRec.activePosePreset === 'natural_stand' ? 'selected' : ''}>Natural Stand (自然放松站姿)</option>
                <option value="action_ready" ${charRootRec.activePosePreset === 'action_ready' ? 'selected' : ''}>Action Ready (战斗/运动警觉)</option>
                <option value="heroic" ${charRootRec.activePosePreset === 'heroic' ? 'selected' : ''}>Heroic (英雄挺拔亮相)</option>
                <option value="sit" ${charRootRec.activePosePreset === 'sit' ? 'selected' : ''}>Sit (标准坐姿)</option>
              </select>
              <button id="btn-apply-pose-preset" class="btn-secondary" style="height:24px;padding:0 8px;font-size:10px;color:#38bdf8;border-color:#38bdf8;">应用</button>
            </div>
          </div>
          <div class="control-row" style="margin-top:6px;">
            <button id="btn-bake-frame-pose" class="btn-secondary" style="width:100%;height:26px;font-size:11px;font-weight:600;border-color:${charRootRec.isBakedStaticPose ? '#f59e0b' : '#38bdf8'};color:${charRootRec.isBakedStaticPose ? '#fbbf24' : '#38bdf8'};background:${charRootRec.isBakedStaticPose ? 'rgba(245,158,11,0.15)' : 'rgba(56,189,248,0.1)'};cursor:pointer;border-radius:4px;" title="将当前时间线帧的角色动作定格并烘焙为可自由调节骨骼的静态姿态">
              ${charRootRec.isBakedStaticPose ? '已烘焙为静态姿态 (点击恢复动态片段)' : '当前动作帧烘焙为静态姿态 (Bake Frame to Pose)'}
            </button>
          </div>
          <div class="control-row" style="margin-top:6px;">
            <button id="btn-toggle-pose-mode" class="${inPoseMode ? 'btn-primary' : 'btn-secondary'}" style="width:100%;height:28px;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;background:${inPoseMode ? 'rgba(16, 185, 129, 0.25)' : '#0284c7'};border:1px solid ${inPoseMode ? '#10b981' : '#38bdf8'};color:${inPoseMode ? '#34d399' : '#fff'};border-radius:4px;cursor:pointer;transition:all 0.15s ease;">
              ${inPoseMode ? '退出骨骼姿态模式 (Exit Pose Mode)' : '进入骨骼姿态模式 (Pose Mode)'}
            </button>
          </div>
        ` : ''}
        ${boneCardHtml}
        ${clips.length > 0 ? `
          <div class="control-row" style="margin-top:8px;">
            <span class="control-label">动作库 (${clips.length})</span>
            <select id="select-model-clip" style="flex:1;background:#181b24;border:1px solid #334155;color:#f8fafc;font-size:11px;padding:3px 6px;border-radius:4px;outline:none;cursor:pointer;">
              ${clips.map((c, idx) => `<option value="${idx}" ${idx === curClipIdx ? 'selected' : ''}>${idx + 1}. ${c.name || 'Action'} (${c.duration.toFixed(1)}s)</option>`).join('')}
            </select>
          </div>
          <div class="control-row" style="margin-top:4px;">
            <span class="control-label"></span>
            <button id="btn-edit-action-clip" type="button" class="btn-secondary" style="flex:1;height:24px;font-size:11px;font-weight:700;color:#38bdf8;border:1px solid #38bdf8;background:rgba(56,189,248,0.14);border-radius:4px;cursor:pointer;" title="将当前所选动作库片段的所有关键帧传递到此角色的动画曲线编辑面板，并可编辑曲线实时影响此动作库">
              edit
            </button>
          </div>
          <div class="control-row" style="margin-top:8px;">
            <span class="control-label">动作速度</span>
            <div style="flex:1;display:flex;align-items:center;gap:6px;">
              <input type="range" id="model-anim-speed-slider" min="-10.0" max="10.0" step="0.1" value="${animSpeed.toFixed(1)}" style="flex:1;accent-color:#38bdf8;cursor:pointer;">
              <input type="number" id="model-anim-speed-num" min="-10.0" max="10.0" step="0.1" value="${animSpeed.toFixed(1)}" style="width:70px;background:#181b24;border:1px solid #334155;color:#38bdf8;font-size:11px;font-weight:600;padding:2px 4px;border-radius:4px;text-align:right;">
            </div>
          </div>
          <div id="model-anim-speed-status" style="font-size:10px;color:#94a3b8;margin-top:2px;text-align:right;">
            ${animSpeed < 0 ? `倒放 (${animSpeed.toFixed(1)}x)` : (animSpeed === 0 ? '静止 (0.0x)' : `正放 (${animSpeed.toFixed(1)}x)` )}
          </div>
          <div class="control-row" style="margin-top:8px;">
            <button id="btn-toggle-freeze-pose" class="${isFrozen ? 'btn-primary' : 'btn-secondary'}" style="width:100%;height:26px;font-size:11px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;border-radius:4px;border:1px solid ${isFrozen ? '#38bdf8' : '#334155'};background:${isFrozen ? 'rgba(56, 189, 248, 0.2)' : 'transparent'};color:${isFrozen ? '#38bdf8' : '#cbd5e1'};">
              ${isFrozen ? '恢复角色动作动画' : '屏蔽动作 / 锁定首帧 (T-Pose / 初始姿态)'}
            </button>
          </div>
        ` : ''}
      `;

      // Pose mode, Pose Preset, and Bake Current Frame to Pose listeners
      const poseModeBtn = container.querySelector('#btn-toggle-pose-mode');
      if (poseModeBtn) {
        poseModeBtn.onclick = () => {
          this.togglePoseMode(charRootRec.data.id);
        };
      }
      const applyPosePresetBtn = container.querySelector('#btn-apply-pose-preset');
      const posePresetSelect = container.querySelector('#select-humanoid-pose-preset');
      if (applyPosePresetBtn && posePresetSelect) {
        applyPosePresetBtn.onclick = () => {
          this.applyHumanoidPosePreset(charRootRec.data.id, posePresetSelect.value);
        };
      }
      const bakePoseBtn = container.querySelector('#btn-bake-frame-pose');
      if (bakePoseBtn) {
        bakePoseBtn.onclick = () => {
          this.toggleBakeCurrentFrameToPose(charRootRec.data.id);
        };
      }


      const quickExitBtn = container.querySelector('#btn-quick-exit-pose');
      if (quickExitBtn) {
        quickExitBtn.onclick = () => {
          this.setPoseMode(false);
        };
      }

      // Bone rotation inputs two-way binding
      if (activeBone) {
        const rxInput = container.querySelector('#bone-rot-x');
        const ryInput = container.querySelector('#bone-rot-y');
        const rzInput = container.querySelector('#bone-rot-z');
        const updateBoneRot = () => {
          const xDeg = parseFloat(rxInput?.value) || 0;
          const yDeg = parseFloat(ryInput?.value) || 0;
          const zDeg = parseFloat(rzInput?.value) || 0;
          activeBone.rotation.set(xDeg * Math.PI / 180, yDeg * Math.PI / 180, zDeg * Math.PI / 180);
          activeBone.updateMatrixWorld(true);
          this.recordCharacterBonePose(charRootRec);
          this.sceneManager.render();
          this.notifyChange();
        };
        [rxInput, ryInput, rzInput].forEach(inp => {
          if (inp) {
            inp.addEventListener('input', updateBoneRot);
            inp.addEventListener('change', updateBoneRot);
          }
        });

        const resetSingleBtn = container.querySelector('#btn-reset-bone-rot');
        if (resetSingleBtn) {
          resetSingleBtn.onclick = () => {
            this.resetBoneRotation(activeBone);
          };
        }

        const resetAllBtn = container.querySelector('#btn-reset-all-pose');
        if (resetAllBtn) {
          resetAllBtn.onclick = () => {
            this.resetAllBones(charRootRec.data.id);
          };
        }
      }

      const clipSelect = container.querySelector('#select-model-clip');
      if (clipSelect) {
        clipSelect.onchange = (e) => {
          this.setActiveModelClip(charRootRec.data.id, parseInt(e.target.value, 10) || 0);
        };
      }
      const editClipBtn = container.querySelector('#btn-edit-action-clip');
      if (editClipBtn) {
        editClipBtn.onclick = (e) => {
          e.stopPropagation();
          this.transferCharacterActionClipToCurveEditor(charRootRec.data.id);
        };
      }

      const speedSlider = container.querySelector('#model-anim-speed-slider');
      const speedNum = container.querySelector('#model-anim-speed-num');
      const speedStatus = container.querySelector('#model-anim-speed-status');

      const applySpeed = (val, updateInput = false) => {
        val = Math.max(-10.0, Math.min(10.0, val));
        charRootRec.animSpeed = val;
        if (charRootRec.data) charRootRec.data.animSpeed = val;

        if (charRootRec.actions) {
          for (const act of charRootRec.actions) {
            act.timeScale = val;
          }
        }

        if (speedSlider && parseFloat(speedSlider.value) !== val) {
          speedSlider.value = val.toFixed(1);
        }
        if (updateInput && speedNum) {
          speedNum.value = val.toFixed(1);
        }
        if (speedStatus) {
          speedStatus.textContent = val < 0 ? `倒放 (${val.toFixed(1)}x)` : (val === 0 ? '静止 (0.0x)' : `正放 (${val.toFixed(1)}x)`);
        }
        if (charRootRec.data?.id) {
          this.recordLocalOverride?.(charRootRec.data.id, { animSpeed: val });
        }
        this.updateModelAnimations(this.engine.currentFrame || 0);
        this.sceneManager.render();
        this.notifyChange();
      };

      if (speedSlider) {
        speedSlider.addEventListener('input', (e) => {
          const val = parseFloat(e.target.value) || 0;
          applySpeed(val, true);
        });
      }
      if (speedNum) {
        speedNum.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            speedNum.blur();
          }
        });
        speedNum.addEventListener('input', (e) => {
          const raw = e.target.value.trim();
          if (raw === '' || raw === '-' || raw.endsWith('.')) return;
          const val = parseFloat(raw);
          if (!isNaN(val)) {
            applySpeed(val, false);
          }
        });
        const finalizeSpeed = () => {
          const raw = speedNum.value.trim();
          let val = parseFloat(raw);
          if (isNaN(val)) val = 1.0;
          val = Math.max(-10.0, Math.min(10.0, val));
          applySpeed(val, true);
        };
        speedNum.addEventListener('change', finalizeSpeed);
        speedNum.addEventListener('blur', finalizeSpeed);
      }

      const freezeBtn = container.querySelector('#btn-toggle-freeze-pose');
      if (freezeBtn) {
        freezeBtn.onclick = () => {
          this.toggleFreezeFirstFrame(charRootRec.data.id);
        };
      }

      return;
    }
    else {
      container.innerHTML = '<span style="color:var(--text-muted);font-size:11px;">Standard transform properties only.</span>';
    }
  }

  bindTransformInputs() {
    const px = document.getElementById('pos-x');
    const py = document.getElementById('pos-y');
    const pz = document.getElementById('pos-z');

    const rx = document.getElementById('rot-x');
    const ry = document.getElementById('rot-y');
    const rz = document.getElementById('rot-z');

    const sx = document.getElementById('scale-x');
    const sy = document.getElementById('scale-y');
    const sz = document.getElementById('scale-z');

    const updatePos = () => {
      const selId = this.sceneManager.selectedObjectId;
      if (!selId) return;
      const rec = this.sceneManager.sceneObjects.get(selId);
      if (!rec) return;
      const targetObj = rec.rig || rec.mesh;
      const x = parseFloat(px?.value) || 0;
      const y = parseFloat(py?.value) || 0;
      const z = parseFloat(pz?.value) || 0;
      targetObj.position.set(x, y, z);
      rec.data.pos = [x, y, z];
      rec.data.userModifiedTransform = true;
      rec.data.userEditedWithGizmo = true;
      if (rec.data.type === 'group' || rec.isFbxImported) rec.data.userTransformedGroup = true;
      if (rec.data.type === 'camera_bg') {
        this.sceneManager.updateCameraBackgroundParams(selId, {
          offsetX: x,
          offsetY: y,
          depth: Math.max(0, z)
        });
        this.renderEntitySpecificParams(rec);
      }
      if (rec.data.type === 'camera_trajectory_curve' || rec.data.type === 'trajectory_control_point' || rec.data.type === 'trajectory_tangent_handle') {
        this.onTrajectoryCurveOrPointTransformed(selId, true);
        return;
      }
      if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
        this.applyCameraPoseEdit(selId, [x, y, z], rec.data.rot || [0, 0, 0]);
      } else {
        if (this.engine.autoKey) {
          this.engine.setKeyframe(rec.data, 'position', [x, y, z], this.engine.currentFrame);
        }
        this.recordLocalOverride(selId, {
          pos: [x, y, z],
          userModifiedTransform: true,
          userEditedWithGizmo: true,
          userTransformedGroup: rec.data.userTransformedGroup ? true : undefined,
          keyframes: this.engine.autoKey && rec.data.keyframes ? { position: rec.data.keyframes.position } : undefined
        });
      }
      if (rec.helper) rec.helper.update();
      this.sceneManager.render();
      this.curveEditor.draw();
      this.notifyChange();
    };

    const updateRot = () => {
      const selId = this.sceneManager.selectedObjectId;
      if (!selId) return;
      const rec = this.sceneManager.sceneObjects.get(selId);
      if (!rec) return;
      const targetObj = rec.rig || rec.mesh;
      const xDeg = parseFloat(rx?.value) || 0;
      const yDeg = parseFloat(ry?.value) || 0;
      const zDeg = parseFloat(rz?.value) || 0;
      const xRad = xDeg * Math.PI / 180;
      const yRad = yDeg * Math.PI / 180;
      const zRad = zDeg * Math.PI / 180;
      targetObj.rotation.order = targetObj.rotation.order || 'YXZ';
      targetObj.rotation.set(xRad, yRad, zRad, targetObj.rotation.order);
      rec.data.rot = [xDeg, yDeg, zDeg];
      rec.data.userModifiedTransform = true;
      rec.data.userEditedWithGizmo = true;
      if (rec.data.type === 'group' || rec.isFbxImported) rec.data.userTransformedGroup = true;
      if (rec.data.type === 'camera_bg') {
        this.sceneManager.updateCameraBackgroundParams(selId, { rot: [xDeg, yDeg, zDeg] });
        this.renderEntitySpecificParams(rec);
      }
      if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
        this.applyCameraPoseEdit(selId, rec.data.pos || [0, 1.25, 3.8], [xDeg, yDeg, zDeg]);
      } else {
        if (this.engine.autoKey) {
          this.engine.setKeyframe(rec.data, 'rotation', [xDeg, yDeg, zDeg], this.engine.currentFrame);
        }
        this.recordLocalOverride(selId, {
          rot: [xDeg, yDeg, zDeg],
          userModifiedTransform: true,
          userEditedWithGizmo: true,
          userTransformedGroup: rec.data.userTransformedGroup ? true : undefined,
          keyframes: this.engine.autoKey && rec.data.keyframes ? { rotation: rec.data.keyframes.rotation } : undefined
        });
      }
      if (rec.helper) rec.helper.update();
      this.sceneManager.render();
      this.curveEditor.draw();
      this.notifyChange();
    };

    const updateScale = () => {
      const selId = this.sceneManager.selectedObjectId;
      if (!selId) return;
      const rec = this.sceneManager.sceneObjects.get(selId);
      if (!rec) return;
      const targetObj = rec.rig || rec.mesh;
      const x = parseFloat(sx?.value) || 1;
      const y = parseFloat(sy?.value) || 1;
      const z = parseFloat(sz?.value) || 1;
      if (rec.data.type === 'camera_bg') {
        this.sceneManager.updateCameraBackgroundParams(selId, { scale: [x, y, 1] });
        this.renderEntitySpecificParams(rec);
      } else {
        let prevBottomY = null;
        if (this.gizmoManager?.scaleFromBottom && rec.data.type !== 'camera' && rec.data.type !== 'camera_ref' && rec.data.type !== 'camera_trajectory_curve' && rec.data.type !== 'trajectory_control_point') {
          try {
            targetObj.updateMatrixWorld(true);
            const b0 = new this.THREE.Box3().setFromObject(targetObj);
            if (!b0.isEmpty() && isFinite(b0.min.y)) prevBottomY = b0.min.y;
          } catch (e) {}
        }
        targetObj.scale.set(x, y, z);
        if (prevBottomY !== null) {
          try {
            targetObj.updateMatrixWorld(true);
            const b1 = new this.THREE.Box3().setFromObject(targetObj);
            if (!b1.isEmpty() && isFinite(b1.min.y)) {
              const dy = prevBottomY - b1.min.y;
              if (targetObj.parent && targetObj.parent !== this.sceneManager.scene) {
                const wPos = new this.THREE.Vector3();
                targetObj.getWorldPosition(wPos);
                wPos.y += dy;
                targetObj.parent.updateMatrixWorld(true);
                targetObj.position.copy(targetObj.parent.worldToLocal(wPos));
              } else {
                targetObj.position.y += dy;
              }
              targetObj.updateMatrixWorld(true);
              rec.data.pos = [targetObj.position.x, targetObj.position.y, targetObj.position.z];
              if (py && document.activeElement !== py) py.value = targetObj.position.y.toFixed(2);
            }
          } catch (e) {}
        }
        rec.data.scale = [x, y, z];
        rec.data.userModifiedTransform = true;
        rec.data.userEditedWithGizmo = true;
        if (rec.data.type === 'group' || rec.isFbxImported) rec.data.userTransformedGroup = true;
        if (rec.data.type === 'camera_trajectory_curve' || rec.data.type === 'trajectory_control_point') {
          this.onTrajectoryCurveOrPointTransformed(selId, true);
          return;
        }
      }
      if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
        this.applyCameraPoseEdit(selId, rec.data.pos || [0, 1.25, 3.8], rec.data.rot || [-5.2, 0, 0], [x, y, z]);
      } else {
        if (this.engine.autoKey) {
          this.engine.setKeyframe(rec.data, 'scale', [x, y, z], this.engine.currentFrame);
        }
        this.recordLocalOverride(selId, {
          scale: [x, y, z],
          userModifiedTransform: true,
          userEditedWithGizmo: true,
          userTransformedGroup: rec.data.userTransformedGroup ? true : undefined,
          keyframes: this.engine.autoKey && rec.data.keyframes ? { scale: rec.data.keyframes.scale } : undefined
        });
      }
      if (rec.helper) rec.helper.update();
      this.sceneManager.render();
      this.curveEditor.draw();
      this.notifyChange();
    };

    [px, py, pz].forEach(inp => { if (inp) inp.addEventListener('input', updatePos); });
    [rx, ry, rz].forEach(inp => { if (inp) inp.addEventListener('input', updateRot); });
    [sx, sy, sz].forEach(inp => { if (inp) inp.addEventListener('input', updateScale); });
  }

  updateInspectorTransformsOnly() {
    const selId = this.sceneManager.selectedObjectId;
    if (!selId) return;
    const rec = this.sceneManager.sceneObjects.get(selId);
    if (!rec) return;

    const targetObj = rec.rig || rec.mesh;
    const px = document.getElementById('pos-x');
    const py = document.getElementById('pos-y');
    const pz = document.getElementById('pos-z');

    const rx = document.getElementById('rot-x');
    const ry = document.getElementById('rot-y');
    const rz = document.getElementById('rot-z');

    const sx = document.getElementById('scale-x');
    const sy = document.getElementById('scale-y');
    const sz = document.getElementById('scale-z');

    if (rec.data.type === 'camera_bg') {
      if (px && document.activeElement !== px) px.value = (rec.data.offsetX || 0).toFixed(2);
      if (py && document.activeElement !== py) py.value = (rec.data.offsetY || 0).toFixed(2);
      if (pz && document.activeElement !== pz) pz.value = (rec.data.depth !== undefined ? rec.data.depth : 35).toFixed(2);

      if (rx && document.activeElement !== rx) rx.value = (rec.data.rot?.[0] || 0).toFixed(2);
      if (ry && document.activeElement !== ry) ry.value = (rec.data.rot?.[1] || 0).toFixed(2);
      if (rz && document.activeElement !== rz) rz.value = (rec.data.rot?.[2] || 0).toFixed(2);

      if (sx && document.activeElement !== sx) sx.value = (rec.data.scale?.[0] || 1).toFixed(2);
      if (sy && document.activeElement !== sy) sy.value = (rec.data.scale?.[1] || 1).toFixed(2);
      if (sz && document.activeElement !== sz) sz.value = "1.00";

      const bgDepthEl = document.getElementById('bg-depth');
      const bgDepthNum = document.getElementById('bg-depth-num');
      if (bgDepthEl && document.activeElement !== bgDepthEl && document.activeElement !== bgDepthNum) {
        bgDepthEl.value = rec.data.depth !== undefined ? rec.data.depth : 35;
        if (bgDepthNum) bgDepthNum.value = rec.data.depth !== undefined ? rec.data.depth : 35;
      }
      const bgOffX = document.getElementById('bg-off-x');
      const bgOffXNum = document.getElementById('bg-off-x-num');
      if (bgOffX && document.activeElement !== bgOffX && document.activeElement !== bgOffXNum) {
        bgOffX.value = rec.data.offsetX || 0;
        if (bgOffXNum) bgOffXNum.value = rec.data.offsetX || 0;
      }
      const bgOffY = document.getElementById('bg-off-y');
      const bgOffYNum = document.getElementById('bg-off-y-num');
      if (bgOffY && document.activeElement !== bgOffY && document.activeElement !== bgOffYNum) {
        bgOffY.value = rec.data.offsetY || 0;
        if (bgOffYNum) bgOffYNum.value = rec.data.offsetY || 0;
      }
      const bgScaleX = document.getElementById('bg-scale-x');
      const bgScaleXNum = document.getElementById('bg-scale-x-num');
      if (bgScaleX && document.activeElement !== bgScaleX && document.activeElement !== bgScaleXNum) {
        bgScaleX.value = rec.data.scale?.[0] || 1;
        if (bgScaleXNum) bgScaleXNum.value = rec.data.scale?.[0] || 1;
      }
      const bgScaleY = document.getElementById('bg-scale-y');
      const bgScaleYNum = document.getElementById('bg-scale-y-num');
      if (bgScaleY && document.activeElement !== bgScaleY && document.activeElement !== bgScaleYNum) {
        bgScaleY.value = rec.data.scale?.[1] || 1;
        if (bgScaleYNum) bgScaleYNum.value = rec.data.scale?.[1] || 1;
      }
    } else {
      if (px && document.activeElement !== px) px.value = targetObj.position.x.toFixed(2);
      if (py && document.activeElement !== py) py.value = targetObj.position.y.toFixed(2);
      if (pz && document.activeElement !== pz) pz.value = targetObj.position.z.toFixed(2);

      if (rx && document.activeElement !== rx) rx.value = (targetObj.rotation.x * 180 / Math.PI).toFixed(2);
      if (ry && document.activeElement !== ry) ry.value = (targetObj.rotation.y * 180 / Math.PI).toFixed(2);
      if (rz && document.activeElement !== rz) rz.value = (targetObj.rotation.z * 180 / Math.PI).toFixed(2);

      if (sx && document.activeElement !== sx) sx.value = targetObj.scale.x.toFixed(2);
      if (sy && document.activeElement !== sy) sy.value = targetObj.scale.y.toFixed(2);
      if (sz && document.activeElement !== sz) sz.value = targetObj.scale.z.toFixed(2);
    }

    if (rec.data.type === 'camera' || rec.data.type === 'camera_ref') {
      const fovInput = document.getElementById('cam-fov');
      const fovNum = document.getElementById('cam-fov-num');
      const focalInput = document.getElementById('cam-focal');
      const focalNum = document.getElementById('cam-focal-num');
      const curFov = parseFloat((targetObj.fov || rec.data.fov || 50).toFixed(1));
      const curMm = Math.round(rec.data.focalLengthMm || this.sceneManager.fovToFocalLength(curFov));
      if (fovInput && document.activeElement !== fovInput && document.activeElement !== fovNum) {
        fovInput.value = curFov;
        if (fovNum) fovNum.value = curFov;
      }
      if (focalInput && document.activeElement !== focalInput && document.activeElement !== focalNum) {
        focalInput.value = curMm;
        if (focalNum) focalNum.value = curMm;
      }
      const farInput = document.getElementById('cam-far');
      const farNum = document.getElementById('cam-far-num');
      if (farInput && document.activeElement !== farInput && document.activeElement !== farNum) {
        const curFar = Math.round(rec.data.far !== undefined ? rec.data.far : (targetObj.far || 100));
        farInput.value = curFar;
        if (farNum) farNum.value = curFar;
      }
    }

    if (this.isPoseMode && this.selectedBone) {
      const rx = document.getElementById('bone-rot-x');
      const ry = document.getElementById('bone-rot-y');
      const rz = document.getElementById('bone-rot-z');
      if (rx && document.activeElement !== rx) rx.value = (this.selectedBone.rotation.x * 180 / Math.PI).toFixed(1);
      if (ry && document.activeElement !== ry) ry.value = (this.selectedBone.rotation.y * 180 / Math.PI).toFixed(1);
      if (rz && document.activeElement !== rz) rz.value = (this.selectedBone.rotation.z * 180 / Math.PI).toFixed(1);
    }
  }

  cancelAllDropdownsAndPicks(notifyParent = true) {
    let cancelledAny = false;
    const openMenus = document.querySelectorAll('.rt-curves-dropdown-menu');
    if (openMenus.length > 0) {
      openMenus.forEach(el => el.remove());
      cancelledAny = true;
    }
    const entityMenu = document.getElementById('entity-dropdown-menu');
    if (entityMenu && entityMenu.classList.contains('show')) {
      entityMenu.classList.remove('show');
      cancelledAny = true;
    }
    if (this.activePathTargetPickCurveId) {
      this.cancelPathCurveTargetPick();
      cancelledAny = true;
    }
    if (this.activeSceneLayerPick) {
      this.cancelSceneLayerObjectPick();
      cancelledAny = true;
    }
    if (this.isShotBladeMode) {
      this.toggleShotBladeMode(false);
      cancelledAny = true;
    }
    if (this.isTargetPicking) {
      this.cancelTargetPick();
      cancelledAny = true;
    }
    if (notifyParent) {
      try {
        window.parent?.document?.querySelectorAll?.('.rt-curves-dropdown-menu')?.forEach(el => el.remove());
      } catch (err) {}
      window.parent?.postMessage({ type: 'TARGET_PICK_CANCELLED' }, '*');
    }
    return cancelledAny;
  }

  openCurvesStyleDropdownMenu({ clientX, clientY, anchorEl, items = [], selectedValues = [], onSelect }) {
    // Close any existing Curves-style dropdown menu
    document.querySelectorAll('.rt-curves-dropdown-menu').forEach(el => el.remove());

    const menu = document.createElement('div');
    menu.className = 'rt-curves-dropdown-menu';

    const selSet = new Set(Array.isArray(selectedValues) ? selectedValues.map(String) : [String(selectedValues)]);

    let cleanupListeners = () => {};

    if (!Array.isArray(items) || items.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'rt-curves-dropdown-empty';
      emptyEl.textContent = '(无可用项)';
      menu.appendChild(emptyEl);
    } else {
      for (const item of items) {
        if (!item) continue;
        const val = item.value !== undefined ? String(item.value) : String(item);
        const label = item.label !== undefined ? String(item.label) : val;
        const isSel = !!(item.selected || selSet.has(val));

        const row = document.createElement('div');
        row.className = 'rt-curves-dropdown-item' + (isSel ? ' is-selected' : '');
        const textSpan = document.createElement('span');
        textSpan.textContent = label;
        row.appendChild(textSpan);

        row.addEventListener('pointerdown', (e) => e.stopPropagation());
        row.addEventListener('mousedown', (e) => e.stopPropagation());
        row.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          cleanupListeners();
          menu.remove();
          if (typeof onSelect === 'function') {
            onSelect(val, item);
          }
        });
        menu.appendChild(row);
      }
    }

    document.body.appendChild(menu);

    // Position right below anchorEl if connected & non-empty, otherwise at click position, clamped to viewport
    const rawRect = (anchorEl && anchorEl.isConnected !== false) ? anchorEl.getBoundingClientRect() : null;
    const rect = (rawRect && (rawRect.width > 0 || rawRect.height > 0)) ? rawRect : null;
    if (rect && rect.width > 0) {
      menu.style.minWidth = `${Math.max(110, Math.round(rect.width))}px`;
    }
    let x = rect ? rect.left : (clientX !== undefined ? clientX : 100);
    let y = rect ? (rect.bottom + 2) : (clientY !== undefined ? clientY : 100);
    const mw = menu.offsetWidth || 130;
    const mh = menu.offsetHeight || 160;
    if (x + mw > window.innerWidth - 6) x = Math.max(6, window.innerWidth - mw - 6);
    if (y + mh > window.innerHeight - 6) y = Math.max(6, (rect ? rect.top - mh - 2 : window.innerHeight - mh - 6));
    menu.style.left = `${Math.round(x)}px`;
    menu.style.top = `${Math.round(y)}px`;
    menu._anchorEl = anchorEl || null;

    const closeOnOutside = (ev) => {
      if (!menu.contains(ev.target)) {
        cleanupListeners();
        menu.remove();
      }
    };
    const closeOnEsc = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        cleanupListeners();
        menu.remove();
      }
    };
    cleanupListeners = () => {
      window.removeEventListener('pointerdown', closeOnOutside, true);
      window.removeEventListener('mousedown', closeOnOutside, true);
      window.removeEventListener('keydown', closeOnEsc, true);
    };
    setTimeout(() => {
      window.addEventListener('pointerdown', closeOnOutside, true);
      window.addEventListener('mousedown', closeOnOutside, true);
      window.addEventListener('keydown', closeOnEsc, true);
    }, 0);
  }


  transferCharacterActionClipToCurveEditor(charId) {
    const charRec = this.sceneManager?.sceneObjects?.get(charId);
    if (!charRec || !Array.isArray(charRec.clips) || charRec.clips.length === 0) return;
    const clipIdx = charRec.activeClipIndex || 0;
    const clip = charRec.clips[clipIdx];
    if (!clip || !Array.isArray(clip.tracks)) return;

    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const fps = this.engine?.fps || 30;
    const tracks = clip.tracks || [];

    // Locate primary pelvis/root position, rotation/quaternion, and scale tracks
    const scoreTrack = (tName, propSuffix) => {
      if (!tName || !tName.endsWith(propSuffix)) return -1;
      const lower = tName.toLowerCase();
      if (lower.includes('hips') || lower.includes('pelvis')) return 100;
      if (lower.includes('root') || lower.includes('bip01') || lower.includes('armature')) return 80;
      if (lower.includes('spine')) return 60;
      return 20;
    };

    let bestPosTrack = null;
    let bestPosScore = -1;
    let bestRotTrack = null;
    let bestRotScore = -1;
    let bestScaleTrack = null;
    let bestScaleScore = -1;

    for (const tr of tracks) {
      if (!tr || !tr.name || !tr.times || tr.times.length === 0) continue;
      const pScore = scoreTrack(tr.name, '.position');
      if (pScore > bestPosScore) {
        bestPosScore = pScore;
        bestPosTrack = tr;
      }
      const qScore = Math.max(scoreTrack(tr.name, '.quaternion'), scoreTrack(tr.name, '.rotation'));
      if (qScore > bestRotScore) {
        bestRotScore = qScore;
        bestRotTrack = tr;
      }
      const sScore = scoreTrack(tr.name, '.scale');
      if (sScore > bestScaleScore) {
        bestScaleScore = sScore;
        bestScaleTrack = tr;
      }
    }

    if (!charRec.data.keyframes) charRec.data.keyframes = {};
    const kfs = charRec.data.keyframes;
    if (charRec.data.denseCurves) delete charRec.data.denseCurves;

    // Never pollute top-level charRec.data.keyframes.position / rotation with pelvis local bone transforms
    // (which would cause evaluateObject to rotate the entire character Group by pelvis +104.5 deg X and flip it upside-down!).
    if (!charRec.data.pathCurveId && !charRec.data.userEditedWithGizmo) {
      for (const topK of ['position', 'rotation', 'scale', 'position_x', 'position_y', 'position_z', 'rotation_x', 'rotation_y', 'rotation_z', 'scale_x', 'scale_y', 'scale_z']) {
        delete kfs[topK];
      }
      if (charRec.mesh) {
        const cleanPos = Array.isArray(charRec.rawFileState?.pos) ? charRec.rawFileState.pos : [0, 0, 0];
        const cleanRot = Array.isArray(charRec.rawFileState?.rot) ? charRec.rawFileState.rot : [0, 0, 0];
        charRec.data.pos = [...cleanPos];
        charRec.data.rot = [...cleanRot];
        charRec.mesh.position.set(cleanPos[0], cleanPos[1], cleanPos[2]);
        charRec.mesh.rotation.set(cleanRot[0] * Math.PI / 180, cleanRot[1] * Math.PI / 180, cleanRot[2] * Math.PI / 180);
        charRec.mesh.updateMatrixWorld(true);
      }
    }

    const fitIfDense = (arr) => {
      if (Array.isArray(arr) && arr.length > 16 && this.curveEditor && typeof this.curveEditor.fitScalarTrackToCubicBezier === 'function') {
        return this.curveEditor.fitScalarTrackToCubicBezier(arr);
      }
      return arr;
    };

    const extractVec3TrackToChannels = (tr, chX, chY, chZ) => {
      if (!tr || !tr.times || !tr.values) return;
      const arrX = [];
      const arrY = [];
      const arrZ = [];
      const seenF = new Set();
      for (let i = 0; i < tr.times.length; i++) {
        const f = Math.round(tr.times[i] * fps);
        if (seenF.has(f)) continue;
        seenF.add(f);
        const vx = parseFloat(Number(tr.values[i * 3] || 0).toFixed(4));
        const vy = parseFloat(Number(tr.values[i * 3 + 1] || 0).toFixed(4));
        const vz = parseFloat(Number(tr.values[i * 3 + 2] || 0).toFixed(4));
        arrX.push({ frame: f, value: vx, interpolation: 'smooth', tangentMode: 'auto' });
        arrY.push({ frame: f, value: vy, interpolation: 'smooth', tangentMode: 'auto' });
        arrZ.push({ frame: f, value: vz, interpolation: 'smooth', tangentMode: 'auto' });
      }
      kfs[chX] = fitIfDense(arrX);
      kfs[chY] = fitIfDense(arrY);
      kfs[chZ] = fitIfDense(arrZ);
    };

    const extractQuatOrEulerTrackToChannels = (tr, chX, chY, chZ) => {
      if (!tr || !tr.times || !tr.values || !THREE) return;
      const isQuat = tr.name.endsWith('.quaternion') || (tr.values.length === tr.times.length * 4);
      const arrX = [];
      const arrY = [];
      const arrZ = [];
      const seenF = new Set();
      const quat = new THREE.Quaternion();
      const euler = new THREE.Euler(0, 0, 0, 'XYZ');
      let prevDeg = [0, 0, 0];

      for (let i = 0; i < tr.times.length; i++) {
        const f = Math.round(tr.times[i] * fps);
        if (seenF.has(f)) continue;
        seenF.add(f);
        let rxDeg = 0, ryDeg = 0, rzDeg = 0;
        if (isQuat) {
          quat.set(
            tr.values[i * 4] || 0,
            tr.values[i * 4 + 1] || 0,
            tr.values[i * 4 + 2] || 0,
            tr.values[i * 4 + 3] !== undefined ? tr.values[i * 4 + 3] : 1
          );
          euler.setFromQuaternion(quat, 'XYZ');
          rxDeg = euler.x * 180 / Math.PI;
          ryDeg = euler.y * 180 / Math.PI;
          rzDeg = euler.z * 180 / Math.PI;
        } else {
          const stride = Math.max(1, Math.round(tr.values.length / tr.times.length));
          rxDeg = (tr.values[i * stride] || 0) * (Math.abs(tr.values[i * stride]) <= 6.5 ? (180 / Math.PI) : 1);
          ryDeg = (tr.values[i * stride + 1] || 0) * (Math.abs(tr.values[i * stride + 1]) <= 6.5 ? (180 / Math.PI) : 1);
          rzDeg = (tr.values[i * stride + 2] || 0) * (Math.abs(tr.values[i * stride + 2]) <= 6.5 ? (180 / Math.PI) : 1);
        }
        if (i > 0) {
          const unwrap = (cur, prev) => prev + (((((cur - prev) % 360) + 540) % 360) - 180);
          rxDeg = unwrap(rxDeg, prevDeg[0]);
          ryDeg = unwrap(ryDeg, prevDeg[1]);
          rzDeg = unwrap(rzDeg, prevDeg[2]);
        }
        prevDeg = [rxDeg, ryDeg, rzDeg];
        const vx = parseFloat(rxDeg.toFixed(3));
        const vy = parseFloat(ryDeg.toFixed(3));
        const vz = parseFloat(rzDeg.toFixed(3));
        arrX.push({ frame: f, value: vx, interpolation: 'smooth', tangentMode: 'auto' });
        arrY.push({ frame: f, value: vy, interpolation: 'smooth', tangentMode: 'auto' });
        arrZ.push({ frame: f, value: vz, interpolation: 'smooth', tangentMode: 'auto' });
      }
      kfs[chX] = fitIfDense(arrX);
      kfs[chY] = fitIfDense(arrY);
      kfs[chZ] = fitIfDense(arrZ);
    };

    const extraChannels = {};
    const extraTrackMap = {};
    const rootBoneLabel = (bestRotTrack?.name || bestPosTrack?.name || 'pelvis').split('.')[0].replace(/^.*[:|]/, '') || 'pelvis';

    if (bestPosTrack) {
      extractVec3TrackToChannels(bestPosTrack, 'act_pos_x', 'act_pos_y', 'act_pos_z');
      extraChannels.act_pos_x = { track: 'act_pos_x', index: -1, label: `${rootBoneLabel} PosX`, color: '#ff0055', enabled: true };
      extraChannels.act_pos_y = { track: 'act_pos_y', index: -1, label: `${rootBoneLabel} PosY`, color: '#00f5d4', enabled: true };
      extraChannels.act_pos_z = { track: 'act_pos_z', index: -1, label: `${rootBoneLabel} PosZ`, color: '#3a86ff', enabled: true };
    }
    if (bestRotTrack) {
      extractQuatOrEulerTrackToChannels(bestRotTrack, 'act_rot_x', 'act_rot_y', 'act_rot_z');
      extraChannels.act_rot_x = { track: 'act_rot_x', index: -1, label: `${rootBoneLabel} RotX`, color: '#ff7b00', enabled: true };
      extraChannels.act_rot_y = { track: 'act_rot_y', index: -1, label: `${rootBoneLabel} RotY`, color: '#9d4edd', enabled: true };
      extraChannels.act_rot_z = { track: 'act_rot_z', index: -1, label: `${rootBoneLabel} RotZ`, color: '#ffd166', enabled: true };
    }
    if (bestScaleTrack) {
      extractVec3TrackToChannels(bestScaleTrack, 'act_scale_x', 'act_scale_y', 'act_scale_z');
      extraChannels.act_scale_x = { track: 'act_scale_x', index: -1, label: `${rootBoneLabel} ScaleX`, color: '#e0aaff', enabled: false };
      extraChannels.act_scale_y = { track: 'act_scale_y', index: -1, label: `${rootBoneLabel} ScaleY`, color: '#c77dff', enabled: false };
      extraChannels.act_scale_z = { track: 'act_scale_z', index: -1, label: `${rootBoneLabel} ScaleZ`, color: '#7b2cbf', enabled: false };
    }

    // Also expose additional animated bone rotation tracks so every keyframe track in the clip is accessible
    const EXTRA_COLORS = ['#38bdf8', '#4ade80', '#f472b6', '#fb923c', '#a78bfa', '#2dd4bf', '#facc15', '#f87171'];
    let extraCount = 0;
    for (const tr of tracks) {
      if (!tr || tr === bestPosTrack || tr === bestRotTrack || tr === bestScaleTrack) continue;
      if (!tr.times || tr.times.length < 2) continue;
      if (extraCount >= 12) break;
      const rawBoneName = tr.name.split('.')[0].replace(/^.*[:|]/, '');
      const isQuat = tr.name.endsWith('.quaternion') || tr.name.endsWith('.rotation');
      const isPos = tr.name.endsWith('.position');
      if (!isQuat && !isPos) continue;
      const prefix = `clip_${extraCount}_${rawBoneName}`;
      const colBase = EXTRA_COLORS[extraCount % EXTRA_COLORS.length];
      if (isQuat) {
        extractQuatOrEulerTrackToChannels(tr, `${prefix}_rx`, `${prefix}_ry`, `${prefix}_rz`);
        extraChannels[`${prefix}_rx`] = { track: `${prefix}_rx`, index: -1, label: `${rawBoneName} RotX`, color: colBase, enabled: false };
        extraChannels[`${prefix}_ry`] = { track: `${prefix}_ry`, index: -1, label: `${rawBoneName} RotY`, color: colBase, enabled: false };
        extraChannels[`${prefix}_rz`] = { track: `${prefix}_rz`, index: -1, label: `${rawBoneName} RotZ`, color: colBase, enabled: false };
        extraTrackMap[prefix] = { trackName: tr.name, type: tr.name.endsWith('.quaternion') ? 'quaternion' : 'rotation', chs: [`${prefix}_rx`, `${prefix}_ry`, `${prefix}_rz`] };
        extraCount++;
      } else if (isPos) {
        extractVec3TrackToChannels(tr, `${prefix}_px`, `${prefix}_py`, `${prefix}_pz`);
        extraChannels[`${prefix}_px`] = { track: `${prefix}_px`, index: -1, label: `${rawBoneName} PosX`, color: colBase, enabled: false };
        extraChannels[`${prefix}_py`] = { track: `${prefix}_py`, index: -1, label: `${rawBoneName} PosY`, color: colBase, enabled: false };
        extraChannels[`${prefix}_pz`] = { track: `${prefix}_pz`, index: -1, label: `${rawBoneName} PosZ`, color: colBase, enabled: false };
        extraTrackMap[prefix] = { trackName: tr.name, type: 'position', chs: [`${prefix}_px`, `${prefix}_py`, `${prefix}_pz`] };
        extraCount++;
      }
    }

    charRec.data._actionClipExtraChannels = extraChannels;
    charRec._boundActionClipEdit = {
      clipIndex: clipIdx,
      clipName: clip.name || `Action_${clipIdx + 1}`,
      fps,
      posTrackName: bestPosTrack?.name || null,
      rotTrackName: bestRotTrack?.name || null,
      rotIsQuat: !!(bestRotTrack && bestRotTrack.name.endsWith('.quaternion')),
      scaleTrackName: bestScaleTrack?.name || null,
      extraTrackMap
    };

    if (this.curveEditor) {
      this.curveEditor.openOrAddTab(charId, true);
      const initSel = [];
      for (const k of ['act_pos_x', 'act_pos_y', 'act_pos_z', 'act_rot_x', 'act_rot_y', 'act_rot_z']) {
        if (extraChannels[k]) initSel.push(k);
      }
      this.curveEditor.selectedChannelKeys = new Set(initSel);
      this.curveEditor.selectedChannelKey = initSel[0] || null;
      this.curveEditor.renderChannels();
      this.curveEditor.fitView(false);
      this.curveEditor.draw();
    }

    this.showShotStatusBanner?.(`<span style="color:#38bdf8;font-weight:bold;">已将动作库「${clip.name || 'Action'}」的全部关键帧传递至动画曲线编辑面板，编辑曲线将实时修改此动作库！</span>`, 3600);
  }

  syncEditedCurvesToCharacterActionClip(rec, editedChannelKeys = []) {
    if (!rec || !rec._boundActionClipEdit || !Array.isArray(rec.clips)) return;
    const bindInfo = rec._boundActionClipEdit;
    const clip = rec.clips[bindInfo.clipIndex];
    if (!clip || !Array.isArray(clip.tracks)) return;

    const THREE = this.THREE || this.sceneManager.THREE || window.THREE;
    const fps = bindInfo.fps || this.engine?.fps || 30;
    const kfs = rec.data?.keyframes || {};

    const collectSampleFrames = (chX, chY, chZ) => {
      const trX = kfs[chX] || [];
      const trY = kfs[chY] || [];
      const trZ = kfs[chZ] || [];
      const hasBezier = [...trX, ...trY, ...trZ].some(k => k && k.interpolation === 'bezier');
      const frameSet = new Set();
      for (const k of trX) if (k && typeof k.frame === 'number') frameSet.add(Math.max(0, Math.round(k.frame)));
      for (const k of trY) if (k && typeof k.frame === 'number') frameSet.add(Math.max(0, Math.round(k.frame)));
      for (const k of trZ) if (k && typeof k.frame === 'number') frameSet.add(Math.max(0, Math.round(k.frame)));
      if (frameSet.size === 0) return [];
      const sortedF = Array.from(frameSet).sort((a, b) => a - b);
      if (sortedF.length >= 2) {
        const denseF = [];
        for (let f = sortedF[0]; f <= sortedF[sortedF.length - 1]; f++) denseF.push(f);
        return denseF;
      }
      return sortedF;
    };

    const updateClipTrackFromChannels = (trackName, type, chX, chY, chZ) => {
      if (!trackName) return;
      const trObj = clip.tracks.find(t => t && t.name === trackName);
      if (!trObj) return;
      const frames = collectSampleFrames(chX, chY, chZ);
      if (frames.length === 0) return;

      const trX = kfs[chX] || [];
      const trY = kfs[chY] || [];
      const trZ = kfs[chZ] || [];
      const defX = trX[0]?.value ?? 0;
      const defY = trY[0]?.value ?? 0;
      const defZ = trZ[0]?.value ?? 0;

      const times = new Float32Array(frames.length);
      if (type === 'quaternion' && THREE) {
        const values = new Float32Array(frames.length * 4);
        const euler = new THREE.Euler(0, 0, 0, 'XYZ');
        const quat = new THREE.Quaternion();
        for (let i = 0; i < frames.length; i++) {
          const f = frames[i];
          times[i] = f / fps;
          const rx = this.engine.interpolateScalar(trX, f, defX) * Math.PI / 180;
          const ry = this.engine.interpolateScalar(trY, f, defY) * Math.PI / 180;
          const rz = this.engine.interpolateScalar(trZ, f, defZ) * Math.PI / 180;
          euler.set(rx, ry, rz, 'XYZ');
          quat.setFromEuler(euler);
          values[i * 4] = quat.x;
          values[i * 4 + 1] = quat.y;
          values[i * 4 + 2] = quat.z;
          values[i * 4 + 3] = quat.w;
        }
        trObj.times = times;
        trObj.values = values;
      } else {
        const values = new Float32Array(frames.length * 3);
        for (let i = 0; i < frames.length; i++) {
          const f = frames[i];
          times[i] = f / fps;
          values[i * 3] = this.engine.interpolateScalar(trX, f, defX);
          values[i * 3 + 1] = this.engine.interpolateScalar(trY, f, defY);
          values[i * 3 + 2] = this.engine.interpolateScalar(trZ, f, defZ);
        }
        trObj.times = times;
        trObj.values = values;
      }

      if (!rec.data.editedActionClips) rec.data.editedActionClips = {};
      if (!rec.data.editedActionClips[bindInfo.clipIndex]) rec.data.editedActionClips[bindInfo.clipIndex] = {};
      rec.data.editedActionClips[bindInfo.clipIndex][trackName] = {
        times: Array.from(trObj.times),
        values: Array.from(trObj.values)
      };
    };

    const chSet = new Set(editedChannelKeys || []);
    if (chSet.size === 0 || chSet.has('act_pos_x') || chSet.has('act_pos_y') || chSet.has('act_pos_z')) {
      updateClipTrackFromChannels(bindInfo.posTrackName, 'position', 'act_pos_x', 'act_pos_y', 'act_pos_z');
    }
    if (chSet.size === 0 || chSet.has('act_rot_x') || chSet.has('act_rot_y') || chSet.has('act_rot_z')) {
      updateClipTrackFromChannels(bindInfo.rotTrackName, bindInfo.rotIsQuat ? 'quaternion' : 'rotation', 'act_rot_x', 'act_rot_y', 'act_rot_z');
    }
    if (chSet.size === 0 || chSet.has('act_scale_x') || chSet.has('act_scale_y') || chSet.has('act_scale_z')) {
      updateClipTrackFromChannels(bindInfo.scaleTrackName, 'scale', 'act_scale_x', 'act_scale_y', 'act_scale_z');
    }
    if (bindInfo.extraTrackMap) {
      for (const [, eInfo] of Object.entries(bindInfo.extraTrackMap)) {
        if (chSet.size === 0 || eInfo.chs.some(c => chSet.has(c))) {
          updateClipTrackFromChannels(eInfo.trackName, eInfo.type, eInfo.chs[0], eInfo.chs[1], eInfo.chs[2]);
        }
      }
    }

    if (typeof clip.resetDuration === 'function') {
      clip.resetDuration();
    }

    if (rec.mixer) {
      const prevAct = rec.actions?.[bindInfo.clipIndex];
      if (prevAct) {
        prevAct.stop();
        try { rec.mixer.uncacheAction(clip, rec.mesh); } catch (e) {}
      }
      try { rec.mixer.uncacheClip(clip); } catch (e) {}
      const newAct = rec.mixer.clipAction(clip);
      newAct.timeScale = rec.animSpeed !== undefined ? rec.animSpeed : 1.0;
      if ((rec.activeClipIndex || 0) === bindInfo.clipIndex) {
        newAct.play();
      }
      if (Array.isArray(rec.actions)) {
        rec.actions[bindInfo.clipIndex] = newAct;
      }
    }

    if (rec.data?.editedActionClips) {
      this.recordLocalOverride?.(rec.data.id, { editedActionClips: JSON.parse(JSON.stringify(rec.data.editedActionClips)) });
    }
    this.updateModelAnimations?.(this.engine?.currentFrame || 0);
    this.sceneManager?.render?.();
    this.notifyChange?.();
  }

  initGlobalCurvesStyleSelectInterceptor() {
    if (this._curvesSelectHooked) return;
    this._curvesSelectHooked = true;

    // Global Escape key listener inside 3D Stage to cancel all open dropdown menus and all active pick operations
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.cancelAllDropdownsAndPicks(true)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    }, true);

    // Intercept all <select> pointerdown events inside 3D Stage so every dropdown opens the Curves `function`-style menu
    // (Note: canceling pointerdown suppresses mousedown per W3C Pointer Events spec, so we MUST open the menu directly on pointerdown!)
    const interceptSelect = (e) => {
      const sel = e.target?.closest?.('select');
      if (!sel || sel.disabled) return;
      e.preventDefault();
      e.stopPropagation();

      // If clicking the exact same <select> whose menu is currently open, toggle it closed
      const existingMenu = document.querySelector('.rt-curves-dropdown-menu');
      if (existingMenu && existingMenu._anchorEl === sel) {
        existingMenu.remove();
        return;
      }

      const items = [];
      for (const opt of Array.from(sel.options || [])) {
        if (opt.disabled && opt.value === '') continue;
        items.push({
          value: opt.value,
          label: (opt.textContent || opt.label || opt.value).trim(),
          selected: (opt.value === sel.value)
        });
      }

      this.openCurvesStyleDropdownMenu({
        anchorEl: sel,
        items,
        selectedValues: [sel.value],
        onSelect: (chosenVal) => {
          if (sel.value !== chosenVal) {
            sel.value = chosenVal;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            if (typeof sel.onchange === 'function') {
              sel.onchange({ target: sel });
            }
          }
        }
      });
    };

    window.addEventListener('pointerdown', interceptSelect, true);
    window.addEventListener('mousedown', (e) => {
      const sel = e.target?.closest?.('select');
      if (sel && !sel.disabled) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }
}

export function applyInspectorUIMixin(TargetClass) {
  for (const key of Object.getOwnPropertyNames(InspectorUIModule.prototype)) {
    if (key !== 'constructor') {
      TargetClass.prototype[key] = InspectorUIModule.prototype[key];
    }
  }
}
