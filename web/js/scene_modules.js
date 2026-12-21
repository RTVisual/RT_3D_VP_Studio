/* RT 3D VP Studio — scene modules (0.8.7 prototype): standard three.js code runs as-is inside the stage.
 * No side effects at import time (ComfyUI also imports every web/js/*.js into its own page).
 *
 * A scene module is an ES module under <input>/3d_assets/scenes/ (served by path from /rt_3d_vp/scenes/, so its own
 * relative imports work). It imports 'three' / 'three/addons/...' like any three.js code and gets the studio's THREE.
 *
 *   export default {
 *     params: { speed: 1, color: '#d4a017' },          // defaults; the stage stores only what the user changed
 *     async init(ctx) { ctx.root.add(mesh) },           // build once; Math.random is seeded here; keep per-instance state on ctx.state
 *     update(ctx) { ... ctx.t ... },                    // pure function of time: ctx.t (s), ctx.frame, ctx.fps, ctx.dt
 *     dispose(ctx) { },
 *   };
 *
 * The stage owns the clock: update() is called for exactly the frame being shown or rendered, in any order
 * (scrubbing, offline render), so it must not accumulate state across calls or read performance.now()/Date.now().
 * Math.random is seeded per frame. AnimationMixers: mixer.setTime(ctx.t), never mixer.update(delta).
 * TSL / node materials ('three/webgpu', 'three/tsl') need render_profile.renderer = "webgpu"; TSL `time` is the stage clock there.
 * RTVP's own layer on top: the record's transform / keyframes move the whole module, `params`, and `overrides`
 * ({"<name>/<child name>": {position, rotation (deg), scale, visible, "material.color": "#hex", ...}}) applied after
 * every update, so they win over what the code set.
 * 0.8.7: every node of the module's tree is also a stage record (type "module_part", id "<module id>/<path>") so the
 * outliner, selection, the inspector, scene layers and the colour / mask / depth passes see the parts. Parts are never
 * saved themselves and never moved by keyframes: edits to them become `overrides` of the module record.
 * 0.8.7: params.interactive = true marks a module that listens to the keyboard / mouse as its page did (state goes on
 * from frame to frame while played; not reproducible in renders). Its keys that are studio shortcuts (Q W E R, and A)
 * are Shift + key in the studio and reach the module as the plain key (app.js bindKeyboardShortcuts).
 * 0.8.7 WebGPU: `post(ctx, { scenePass, color, depth, camera, renderer })` puts the page's own post chain (screen-space
 * passes, its tone map and grade) into renders — contract in webgpu_look.js.
 * 0.8.7: `cameraLayers: [1, ...]` — layers the module draws on besides 0 that a camera should see (a page whose camera
 * enables extra layers); the stage's cameras get them. `async settle(ctx)` — an offline render awaits it after update()
 * for every frame: content that arrives asynchronously (a world streamed from a worker) is in place before the frame is
 * drawn. The viewport does not wait. bake_module_camera (app.js) turns a camera below the module into stage camera keys.
 * 0.8.7: `audio: { record(ctx) -> plain object, async render(ctx, records, { fps, sampleRate }) -> AudioBuffer }` — the
 * module's own sound: bake_module_audio (app.js) steps the module frame by frame calling record() after each update(),
 * then render() (e.g. an OfflineAudioContext replaying the records) becomes a stage audio track (set_audio).
 */

import { mulberry32 } from './codemodel_kit.js';

const SCENES_URL = '/rt_3d_vp/scenes/';

/**
 * Path segments of an object's children: the child's name when no sibling shares it, else "<name or type>#<n>"
 * (n-th among those siblings, 0-based). Code-built scenes name few things, so unnamed nodes still get a stable
 * address ("world/Group#3/Mesh#0") as long as the code builds the same tree — it does: init is seeded.
 */
export function childSegments(o) {
  const count = new Map(), seen = new Map();
  const key = c => c.name || c.type;
  for (const c of o.children) count.set(key(c), (count.get(key(c)) || 0) + 1);
  return o.children.map((c) => {
    const k = key(c);
    if (c.name && count.get(k) === 1) return [c, c.name];
    const n = seen.get(k) || 0;
    seen.set(k, n + 1);
    return [c, `${k}#${n}`];
  });
}

/** Path below the module root -> Object3D (segments as childSegments, joined by "/"). */
export function objectByPath(root, path) {
  let o = root;
  for (const seg of String(path).split('/').filter(Boolean)) {
    o = childSegments(o).find(([, s]) => s === seg)?.[0];
    if (!o) return null;
  }
  return o;
}

function setProp(obj, key, value, THREE) {
  const DEG = Math.PI / 180;
  if (key === 'rotation' && Array.isArray(value)) { obj.rotation.set(value[0] * DEG, value[1] * DEG, value[2] * DEG); return true; }
  const parts = key.split('.');
  let owner = obj;
  for (let i = 0; owner && i < parts.length - 1; i++) owner = owner[parts[i]];
  const k = parts[parts.length - 1];
  if (!owner || !(k in owner)) return false;
  const cur = owner[k];
  if (cur && cur.isColor) cur.set(value);
  else if (cur && typeof cur.fromArray === 'function' && Array.isArray(value)) cur.fromArray(value);
  else if (typeof value === typeof cur) owner[k] = value;
  else return false;
  if (owner.isMaterial) owner.needsUpdate = owner.needsUpdate || typeof value === 'boolean';
  return true;
}

function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose?.();
    for (const m of [].concat(o.material || [])) {
      for (const v of Object.values(m)) if (v && v.isTexture) v.dispose();
      m.dispose?.();
    }
  });
}

export class SceneModuleManager {
  constructor(app) {
    this.app = app;
    this.entries = new Map();  // record id -> entry
    this.pending = new Set();
  }

  get THREE() { return this.app.THREE || window.THREE; }

  /** Load (or reload after src / params / seed changed) the module of a scene_module record. */
  ensure(rec) {
    const job = this._ensure(rec).catch((e) => {
      console.warn('[RT 3D VP] scene module:', e);
      // WebGPU-only module code (storage textures, device.queue) fails on three's WebGL2 fallback with an internal
      // message: say what is actually missing
      const fallback = this.app.sceneManager?.renderer?.backend?.isWebGLBackend;
      // the browser's words for "this file, or one it imports, could not be fetched" (a module folder copied in part, a
      // three.js addon the installed build does not have)
      const unfetched = /dynamically imported module|Importing a module script failed/i.test(String(e?.message || ''));
      const error = (fallback ? '当前浏览器未启用 WebGPU（three 运行在 WebGL2 后备后端），用到 WebGPU 专有功能的模块无法运行。原始错误：' : '')
        + (unfetched ? '模块文件或它引用的某个文件没有取到（模块文件夹不完整，或这台机器上的 three.js 文件不全：看启动工作室的窗口里的提示，或运行体检）。原始错误：' : '')
        + String(e?.message || e);
      const ent = this.entries.get(rec.data.id);
      if (ent) ent.error = error;
      else this.entries.set(rec.data.id, { id: rec.data.id, rec, error, root: null });
      this.app.updateOutliner?.();  // the module's row says it failed (inspector_ui.js)
    }).finally(() => this.pending.delete(job));
    this.pending.add(job);
    return job;
  }

  /** 0.8.7: a loaded module runs interactively (params.interactive): app.js hands it Shift + Q/W/E/R/A as plain keys. */
  get interactive() {
    for (const e of this.entries.values()) if (e.ready && e.ctx?.params?.interactive) return true;
    return false;
  }

  /** 0.8.7: loaded modules with their own post chain (webgpu_look.js), in stage order; a hidden module's is off. */
  get posts() { return [...this.entries.values()].filter(e => e.ready && e.root && e.mod?.post && e.rec?.mesh?.visible !== false); }

  async ready() {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  async _ensure(rec) {
    const THREE = this.THREE;
    const id = rec.data.id;
    const src = String(rec.data.src || '').replace(/^\/+/, '');
    // trust boundary: only local files under <input>/3d_assets/scenes/ (the server refuses anything else)
    if (!src || /^[a-z]+:|\.\.(\/|$)/i.test(src)) throw new Error(`scene module src must be a path under 3d_assets/scenes/: ${src}`);
    this.remove(id);
    // The load's token goes in the path, not a query: a module's relative imports (./src/x.js) keep it, so an
    // edited sub-file is fetched anew on reload too (the server drops the @<n>/ segment).
    const url = new URL(`${SCENES_URL}@${Date.now()}/${src}`, window.location.origin).href;
    const ns = await import(url);
    const mod = ns.default || ns;
    const defaults = { ...(mod.params || {}) };
    const root = new THREE.Group();
    root.name = 'module';
    root.userData.rtSceneModule = id;
    const fps = this.app.engine?.fps || 24;
    const ctx = {
      THREE, root, fps, t: 0, dt: 0, frame: 0,
      params: { ...defaults, ...(rec.data.params || {}) },
      seed: Number(rec.data.seed) || 1,
      renderer: this.app.sceneManager?.renderer || null,
      scene: this.app.sceneManager?.scene || null,
      url: (p) => new URL(p, url).href,  // a file next to the module
    };
    const ent = { id, rec, mod, ctx, root, error: null, defaults, src };
    this.entries.set(id, ent);
    rec.mesh.add(root);
    // WebGPU: the renderer's device exists only once init() resolved (code that computes in init needs it)
    await this.app.sceneManager?.rendererReady;
    // shortcut: an async init gets the seeded Math.random only until its first await; keep init sync for full determinism
    const real = Math.random;
    Math.random = mulberry32(ctx.seed);
    let p;
    try { p = mod.init?.(ctx); } finally { Math.random = real; }
    await p;
    ent.ready = true;  // the stage drives update() only from here: an async init's state is not there before
    // A material's mrtNode is written for the page's own MRT pass (velocity for TRAA and the like); the stage's
    // passes have no MRT, and three r187 then compiles the fragment with an empty output struct, which fails to build
    // (nothing drawn). The stage never reads those outputs: dropped. (Only materials present after init.)
    if (ctx.renderer?.isWebGPURenderer) {
      root.traverse((o) => { for (const m of [].concat(o.material || [])) if (m?.mrtNode) { m.mrtNode = null; m.needsUpdate = true; } });
    }
    // TSL / node materials only render on the WebGPU renderer; on a WebGL page they would break every frame
    if (!ctx.renderer?.isWebGPURenderer) {
      let nodeMat = false;
      root.traverse((o) => { for (const m of [].concat(o.material || [])) if (m && m.isNodeMaterial) nodeMat = true; });
      if (nodeMat) {
        rec.mesh.remove(root);
        ent.root = null;
        throw new Error('这个模块用了 TSL 节点材质，需要 WebGPU 渲染器：set_render_profile {"renderer": "webgpu"}');
      }
    }
    this.setFrame(this.app.engine?.currentFrame || 0, [ent]);
    this.registerParts(ent);
  }

  /** Mirror the module's tree as part records below the module record (see the header). */
  registerParts(ent) {
    const sm = this.app.sceneManager;
    const modRec = ent.rec;
    if (!sm || !ent.root) return;
    const expanded = this._expanded || (this._expanded = new Set());
    const DEG = 180 / Math.PI;
    ent.parts = [];
    modRec.childrenIds = [];
    const walk = (obj, parentRec, path) => {
      for (const [c, seg] of childSegments(obj)) {
        const p = path ? `${path}/${seg}` : seg;
        const id = `${ent.id}/${p}`;
        const kind = c.isLight ? 'light' : c.isCamera ? 'camera' : (c.isMesh || c.isPoints || c.isLine || c.isSprite) ? 'mesh' : 'group';
        const m = Array.isArray(c.material) ? c.material[0] : c.material;
        const data = {
          id, name: c.name || seg, type: 'module_part', partKind: kind, partPath: p, moduleId: ent.id,
          lightType: c.isDirectionalLight ? 'directional' : c.isSpotLight ? 'spot' : c.isLight ? 'point' : undefined,
          parentId: parentRec.data.id, isExpanded: expanded.has(id),
          pos: c.position.toArray(), rot: [c.rotation.x * DEG, c.rotation.y * DEG, c.rotation.z * DEG], scale: c.scale.toArray(),
          color: (c.color?.isColor ? '#' + c.color.getHexString() : m?.color?.isColor ? '#' + m.color.getHexString() : undefined),
          keyframes: {},
        };
        const rec = { data, mesh: c, parentId: parentRec.data.id, childrenIds: [], isExpanded: data.isExpanded, isModulePart: true };
        c.userData.id = id;
        sm.sceneObjects.set(id, rec);
        parentRec.childrenIds.push(id);
        ent.parts.push(rec);
        walk(c, rec, p);
      }
    };
    walk(ent.root, modRec, '');
    this.app.applyAllSceneLayersVisibility?.();
    this.app.updateOutliner?.();
  }

  unregisterParts(ent) {
    const sm = this.app.sceneManager;
    if (!ent?.parts || !sm) return;
    const expanded = this._expanded || (this._expanded = new Set());
    for (const r of ent.parts) {
      if (r.isExpanded) expanded.add(r.data.id); else expanded.delete(r.data.id);
      if (sm.selectedObjectId === r.data.id) this.app.gizmoManager?.detach?.();
      this.app.selectedObjectIds?.delete?.(r.data.id);
      sm.sceneObjects.delete(r.data.id);
    }
    ent.parts = [];
    if (ent.rec) ent.rec.childrenIds = [];
  }

  /** The module entry and override path of a part record id. */
  partOf(partId) {
    const rec = this.app.sceneManager?.sceneObjects.get(partId);
    if (!rec?.isModulePart) return null;
    const ent = this.entries.get(rec.data.moduleId);
    return ent ? { ent, rec, path: rec.data.partPath } : null;
  }

  /** Merge override props into a part (a prop set to null drops it; props null drops the part's overrides). */
  setPartOverride(partId, props) {
    const hit = this.partOf(partId);
    if (!hit) return false;
    const data = hit.ent.rec.data;
    const ov = { ...(data.overrides || {}) };
    if (props === null) delete ov[hit.path];
    else {
      const cur = { ...(ov[hit.path] || {}) };
      for (const [k, v] of Object.entries(props)) { if (v === null) delete cur[k]; else cur[k] = v; }
      if (Object.keys(cur).length) ov[hit.path] = cur; else delete ov[hit.path];
    }
    data.overrides = ov;
    this.setFrame(this.app.engine?.currentFrame || 0, [hit.ent]);
    return true;
  }

  /** A gizmo / inspector edit of a part (it sets the object and flags the record) becomes a transform override. */
  _syncPartEdits(e) {
    if (!e.parts?.length) return;
    const sm = this.app.sceneManager;
    const dragging = this.app.gizmoManager?.isTransforming ? sm?.selectedObjectId : null;
    const DEG = 180 / Math.PI;
    let changed = false;
    for (const r of e.parts) {
      if (!(r.data.userModifiedTransform || r.data.id === dragging)) continue;
      const o = r.mesh, path = r.data.partPath;
      const ov = e.rec.data.overrides = { ...(e.rec.data.overrides || {}) };
      ov[path] = { ...(ov[path] || {}), position: o.position.toArray(),
                   rotation: [o.rotation.x * DEG, o.rotation.y * DEG, o.rotation.z * DEG], scale: o.scale.toArray() };
      r.data.userModifiedTransform = false;
      r.data.userEditedWithGizmo = false;
      if (r.data.id !== dragging) changed = true;
    }
    if (changed) this.app.notifyChange?.({ immediateUndo: true });
  }

  remove(id) {
    const e = this.entries.get(id);
    if (!e) return;
    this.unregisterParts(e);
    try { e.mod?.dispose?.(e.ctx); } catch (err) { console.warn('[RT 3D VP] scene module dispose:', err); }
    if (e.root) { e.root.parent?.remove(e.root); disposeTree(e.root); }
    this.entries.delete(id);
  }

  /** 0.8.7: offline renders await every module's settle(ctx) after setFrame (see the header). */
  async settle() {
    for (const e of this.entries.values()) {
      if (!e.ready || !e.root || !e.mod?.settle) continue;
      try { await e.mod.settle(e.ctx); } catch (err) { console.warn('[RT 3D VP] scene module settle:', err); }
    }
  }

  /** The stage's cameras see the layers the loaded modules declare (cameraLayers). */
  _showLayers() {
    let mask = 0;
    for (const e of this.entries.values()) if (e.ready && e.root) for (const l of [].concat(e.mod?.cameraLayers || [])) mask |= (1 << l);
    if (!mask) return;
    const sm = this.app.sceneManager;
    const cams = [sm?.orbitCamera, sm?.directorCamera, ...Object.values(sm?.cardinalCameras || {}), ...(sm?.getCameras?.() || []).map(r => r.mesh)];
    for (const c of cams) if (c?.layers) c.layers.mask |= mask;
  }

  /** Drive every module to `frame` (any order: scrub, play, offline render). */
  setFrame(frame, only = null) {
    if (!this.entries.size) return;
    this._showLayers();
    const real = Math.random;
    try {
      for (const e of (only || this.entries.values())) {
        if (!e.root || !e.mod || !e.ready) continue;
        const c = e.ctx;
        const fps = this.app.engine?.fps || c.fps;
        const t = Number(frame) / fps;
        c.dt = t - c.t; c.t = t; c.frame = Number(frame); c.fps = fps;
        this._syncPartEdits(e);
        if (e.mod.update) {
          Math.random = mulberry32((c.seed * 73856093) ^ Math.round(c.frame * 1000));
          try { e.mod.update(c); e.updateError = null; }
          catch (err) { if (!e.updateError) console.warn('[RT 3D VP] scene module update:', err); e.updateError = String(err?.message || err); }
          finally { Math.random = real; }
        }
        this.applyOverrides(e);
        // a scene layer that hides a part wins over the code, which may set .visible every frame
        if (e.parts) for (const r of e.parts) if (r.data.hiddenBySceneLayer) r.mesh.visible = false;
        // the inspector shows the selected part's live transform (parts skip the stage's own transform loops)
        const sel = this.app.sceneManager?.sceneObjects.get(this.app.sceneManager?.selectedObjectId);
        if (sel?.isModulePart && sel.data.moduleId === e.id) {
          const o = sel.mesh, DEG = 180 / Math.PI;
          sel.data.pos = o.position.toArray();
          sel.data.rot = [o.rotation.x * DEG, o.rotation.y * DEG, o.rotation.z * DEG];
          sel.data.scale = o.scale.toArray();
        }
        e.root.updateMatrixWorld(true);
      }
    } finally {
      Math.random = real;
    }
  }

  applyOverrides(e) {
    const ov = e.rec.data.overrides;
    if (!ov || typeof ov !== 'object') return;
    const missing = [];
    for (const [path, props] of Object.entries(ov)) {
      const o = objectByPath(e.root, path);
      if (!o) { missing.push(path); continue; }
      for (const [k, v] of Object.entries(props || {})) if (!setProp(o, k, v, this.THREE)) missing.push(`${path}:${k}`);
    }
    e.overrideMissing = missing;
  }

  /** What the agent / inspector sees: params, errors, the named tree below the module root. */
  describe(id, depth = 3) {
    const e = this.entries.get(id);
    if (!e) return null;
    const cams = [];
    let meshes = 0;
    e.root?.traverse((o) => { if (o.isMesh || o.isPoints || o.isLine) meshes++; if (o.isCamera) cams.push(o.name || o.uuid); });
    // id = the part's stage record id (assign_scene_layer, select, overrides key = id without "<module id>/")
    const tree = (o, d, path) => {
      const n = { id: `${id}/${path}`, name: o.name || '', type: o.type };
      if (o.children.length) n.children = d < depth ? childSegments(o).map(([c, seg]) => tree(c, d + 1, `${path}/${seg}`)) : o.children.length;
      return n;
    };
    return {
      src: e.src, error: e.error || null, update_error: e.updateError || null,
      params: e.ctx?.params || null, defaults: e.defaults || null,
      meshes, cameras: cams, override_missing: e.overrideMissing?.length ? e.overrideMissing : undefined,
      parts: e.parts?.length || 0,
      tree: e.root ? childSegments(e.root).map(([c, seg]) => tree(c, 1, seg)) : [],
    };
  }
}
