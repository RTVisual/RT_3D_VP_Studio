/* RT 3D VP Studio — world building (0.8.6). No side effects at import time (ComfyUI imports every web/js/*.js).
 *
 * Agent ops (dispatched from app.executeAgentLiveCommand):
 *   place_asset        a model from the shared asset library (rt_vp/asset_library.py: local first, then Poly Haven /
 *                      Kenney / Quaternius, CC0, downloaded on demand), real size, standing on the ground, labelled
 *   build_model        an object written as code with the parts kit (codemodel_kit.js) in a worker; 4-view preview
 *                      sheet for self-checking; saved to the library (codemodels/) and placed
 *   generate_terrain   seeded height field (hills / mountains / valley / plains / dunes / canyon), optional river with
 *                      a water surface, flat action area, textured
 *   scatter            library model or procedural rock / tree / pine / bush instanced over the ground (slope, spacing,
 *                      water and object avoidance, seeded)
 *   generate_room      floor, walls with door / window openings, windows, optional ceiling
 *   generate_street    road with markings, sidewalks, building rows, street lights
 *   set_reference_image / calibrate_camera / place_from_image / compare_reference / build_scene
 *                      the "understand a picture" route: overlay the picture on the camera view, set the camera from
 *                      the horizon / lens / height, stand objects where they are in the picture (bbox -> ground ray),
 *                      compare render and picture side by side, or do all of it from one scene description
 *
 * Everything generated is written as a model file (input/3d_assets/generated/*.json, THREE.ObjectLoader format, or a
 * scatter file) and loaded through the normal model path, so it is saved with the project, renders in every pass and
 * gets its mask colour / layer like any imported model. Generators are deterministic for a seed.
 */
import { makeKit, groundCenter, flattenByMaterial, mulberry32, makeNoise3, modelStats, modelBox } from './codemodel_kit.js?v=0.9.3&r=2';
import { jsonSafeMaterials, adoptSand3dMaterials } from './materials.js?v=0.9.1&r=1';

export const WORLDGEN_OPS = new Set(['place_asset', 'build_model', 'add_flipbook', 'generate_terrain', 'scatter', 'generate_room', 'generate_street',
  'set_reference_image', 'calibrate_camera', 'place_from_image', 'compare_reference', 'build_scene']);

const DEG = Math.PI / 180;
const num = (v, d) => { const x = Number(v); return Number.isFinite(x) ? x : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const pair = (v, d) => Array.isArray(v) ? [num(v[0], d[0]), num(v[1] ?? v[0], d[1])] : (v !== undefined && v !== null ? [num(v, d[0]), num(v, d[1])] : [...d]);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const uid = (p) => `${p}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e5).toString(36)}`;

async function api(path, body) {
  const r = await fetch(`/rt_3d_vp/library/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ status: 'error', message: `HTTP ${r.status}` }));
  return j;
}

function threeModuleUrl() {
  const el = document.querySelector('script[type="importmap"][data-rt-three]');
  try { const u = JSON.parse(el.textContent).imports.three; return new URL(u, window.location.href).href; } catch (e) { return null; }
}

/** 2D distance from (x, z) to a polyline [[x, z], ...] */
function polyDist(x, z, pts) {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, az] = pts[i], [bx, bz] = pts[i + 1];
    const dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz || 1;
    const t = clamp(((x - ax) * dx + (z - az) * dz) / L, 0, 1);
    const px = ax + dx * t - x, pz = az + dz * t - z;
    best = Math.min(best, Math.hypot(px, pz));
  }
  return best;
}

function densify(pts, step) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, az] = pts[i], [bx, bz] = pts[i + 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
    for (let k = 0; k < n; k++) out.push([ax + (bx - ax) * k / n, az + (bz - az) * k / n]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

export function applyWorldGenMixin(App) {
  Object.assign(App.prototype, WorldGen);
}

const WorldGen = {
  // ------------------------------------------------------------------------------------------------ dispatch
  async runWorldGenOp(action, op) {
    try {
      switch (action) {
        case 'place_asset': return { applied: [await this.wgPlaceAsset(op)] };
        case 'build_model': return await this.wgBuildModel(op);
        case 'add_flipbook': return { applied: [await this.wgFlipbook(op)] };
        case 'generate_terrain': return { applied: [await this.wgTerrain(op)] };
        case 'scatter': return { applied: [await this.wgScatter(op)] };
        case 'generate_room': return { applied: [await this.wgRoom(op)] };
        case 'generate_street': return { applied: [await this.wgStreet(op)] };
        case 'set_reference_image': return { applied: [await this.wgReference(op)] };
        case 'calibrate_camera': return { applied: [await this.wgCalibrate(op)] };
        case 'place_from_image': return { applied: [await this.wgPlaceFromImage(op)] };
        case 'compare_reference': return await this.wgCompare(op);
        case 'build_scene': return await this.wgBuildScene(op);
        default: return { applied: [{ action, skipped: true, reason: 'unknown world op' }] };
      }
    } catch (e) {
      console.warn('[RT 3D VP Studio] ' + action, e);
      return { applied: [{ action, skipped: true, reason: String(e && e.message || e) }] };
    }
  },

  async wgSub(ops) {
    const r = await this.executeAgentLiveCommand({ ops, detail: 'summary' });
    return r?.applied_ops || [];
  },

  async wgResolve(query, kind = 'model', opts = {}) {
    const r = await api('resolve', { query, kind, style: opts.style || 'any', asset: opts.asset || undefined, min_score: opts.min_score });
    if (r.status === 'ok') return r;
    throw new Error(r.message || `${kind} '${query}' not found`);
  },

  /** material request with `texture` (library query or id) -> material object with maps */
  async wgMaterialWithTexture(m) {
    if (!m || typeof m !== 'object' || !m.texture || m.maps) return m;
    const r = await this.wgResolve(String(m.texture), 'material', { asset: /:/.test(String(m.texture)) ? m.texture : undefined });
    return { ...m, maps: r.item.maps, tile: m.tile ?? r.item.tile_m ?? 2, texture_id: r.item.id };
  },

  // ------------------------------------------------------------------------------------------------ placing records
  async wgLoadFile(file, state = {}) {
    const id = state.id || uid(state.prefix || 'asset');
    const st = { id, name: state.name || 'Asset', pos: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1, 1] };
    await this.load3DModel(`/rt_3d_vp/serve_3d?file=${encodeURIComponent(file)}`, file, st);
    const rec = await this.waitForObjectRecord(id, st.name);
    if (!rec) throw new Error(`model did not load: ${file}`);
    if (state.prompt) rec.data.prompt = String(state.prompt);
    if (state.generator) rec.data.generator = state.generator;
    if (state.ground) rec.data.ground = true;
    return rec;
  },

  wgGroundMeshes(onRef = null, exclude = null) {
    const out = [];
    const sm = this.sceneManager;
    const take = (rec) => { const root = rec.rig || rec.mesh; if (root && root.visible !== false) out.push(root); };
    if (onRef) {
      for (const ref of (Array.isArray(onRef) ? onRef : [onRef])) {
        const rec = this.resolveEntityByIdOrName?.(ref);
        if (rec && rec !== exclude) take(rec);
      }
      return out;
    }
    for (const [, rec] of sm.sceneObjects) {
      if (!rec?.data || rec === exclude || rec.parentId) continue;
      if (rec.data.ground || rec.data.type === 'plane') take(rec);
    }
    return out;
  },

  /** highest ground hit at (x, z) -> {y, normal} (y = 0 plane when nothing is hit) */
  wgGroundAt(x, z, meshes) {
    const THREE = this.THREE;
    if (!this._wgRay) this._wgRay = new THREE.Raycaster();
    const rc = this._wgRay;
    rc.set(new THREE.Vector3(x, 2000, z), new THREE.Vector3(0, -1, 0));
    rc.far = 4000;
    const hits = meshes.length ? rc.intersectObjects(meshes, true).filter(h => h.object.isMesh && !h.object.userData?.rtShaderOnly) : [];
    if (hits.length) {
      const h = hits[0];
      const n = h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : new THREE.Vector3(0, 1, 0);
      return { y: h.point.y, normal: n, hit: true };
    }
    return { y: 0, normal: new THREE.Vector3(0, 1, 0), hit: false };
  },

  /** scale to a height / footprint, turn, stand the bounds' bottom centre on the ground (or `on` an object) at pos */
  wgPlaceRecord(rec, { pos = null, height = null, size = null, yaw = null, on = null, keepY = false, from = null } = {}) {
    const THREE = this.THREE;
    const root = rec.rig || rec.mesh;
    root.updateMatrixWorld(true);
    let box = modelBox(THREE, root);
    if (box.isEmpty()) return;
    let sz = box.getSize(new THREE.Vector3());
    let factor = 1;
    if (height && sz.y > 1e-6) factor = height / sz.y;
    else if (size && Math.max(sz.x, sz.z) > 1e-6) factor = size / Math.max(sz.x, sz.z);
    if (factor !== 1 && Number.isFinite(factor)) {
      const sc = Array.isArray(rec.data.scale) ? rec.data.scale : [root.scale.x, root.scale.y, root.scale.z];
      rec.data.scale = sc.map(v => v * factor);
      root.scale.set(...rec.data.scale);
    }
    if (yaw !== null && yaw !== undefined) {
      const r0 = Array.isArray(rec.data.rot) ? rec.data.rot : [0, 0, 0];
      rec.data.rot = [r0[0], num(yaw, 0), r0[2]];
      root.rotation.order = rec.data.rotationOrder || root.rotation.order || 'XYZ';
      root.rotation.set(rec.data.rot[0] * DEG, rec.data.rot[1] * DEG, rec.data.rot[2] * DEG);
    }
    root.updateMatrixWorld(true);
    box = modelBox(THREE, root);
    const c = box.getCenter(new THREE.Vector3());
    const p = Array.isArray(pos) ? pos : [c.x, null, c.z];
    let tx = num(p[0], c.x), tz = num(p[2], c.z);
    if (Array.isArray(from) && from.length >= 2) {
      // `pos` is where the near side stands (seen from `from` = the camera's x, z): centre = pos + half the depth
      let dx = tx - num(from[0], 0), dz = tz - num(from[1], 0); const L = Math.hypot(dx, dz);
      if (L > 1e-6) {
        dx /= L; dz /= L;
        let half = 0;
        for (const x of [box.min.x, box.max.x]) for (const z of [box.min.z, box.max.z]) half = Math.max(half, (x - c.x) * dx + (z - c.z) * dz);
        tx += dx * half; tz += dz * half;
      }
    }
    let ty;
    if (p[1] !== null && p[1] !== undefined && keepY) ty = num(p[1], 0);
    else if (p[1] !== null && p[1] !== undefined && !on) ty = num(p[1], 0);
    else ty = this.wgGroundAt(tx, tz, this.wgGroundMeshes(on, rec)).y;
    root.position.x += tx - c.x;
    root.position.z += tz - c.z;
    root.position.y += ty - box.min.y;
    root.updateMatrixWorld(true);
    rec.data.pos = [root.position.x, root.position.y, root.position.z].map(v => Math.round(v * 1e4) / 1e4);
    rec.data.userModifiedTransform = true;
    rec.data.userEditedWithGizmo = true;
  },

  /** generated parts are built in their own local frame (origin = room / street centre): set the root directly */
  wgSetRoot(rec, pos, yaw) {
    const root = rec.rig || rec.mesh;
    root.position.set(num(pos?.[0], 0), num(pos?.[1], 0), num(pos?.[2], 0));
    root.rotation.set(0, num(yaw, 0) * DEG, 0);
    root.updateMatrixWorld(true);
    rec.data.pos = [root.position.x, root.position.y, root.position.z];
    rec.data.rot = [0, num(yaw, 0), 0];
    rec.data.userModifiedTransform = true;
    rec.data.userEditedWithGizmo = true;
  },

  async wgLabel(pairs) {
    // [[id, label], ...] -> one Scene Layer per label (mask colour per class)
    const by = new Map();
    for (const [id, label] of pairs) if (id && label) { if (!by.has(label)) by.set(label, []); by.get(label).push(id); }
    if (!by.size) return;
    await this.wgSub([...by.entries()].map(([layer, objects]) => ({ action: 'assign_scene_layer', layer, objects, mode: 'add' })));
  },

  wgSummary(rec, extra = {}) {
    return { id: rec.data.id, name: rec.data.name, pos: rec.data.pos, size: this.getObjectWorldSize?.(rec), ...extra };
  },

  // ------------------------------------------------------------------------------------------------ place_asset
  async wgPlaceAsset(op) {
    const query = op.query || op.object || op.name || '';
    let item, catH = null, catL = null;
    if (op.file) item = { id: 'file:' + op.file, file: op.file, source: 'file', name: op.name || op.file.split('/').pop() };
    else {
      const r = await this.wgResolve(query, 'model', { style: op.style, asset: op.asset });
      item = r.item; catH = r.category_height; catL = r.category_length;
    }
    const rec = await this.wgLoadFile(item.file, { id: op.id, name: op.name || item.name, prefix: 'asset', prompt: op.prompt });
    rec.data.libraryAsset = item.id;
    let height = op.height !== undefined ? num(op.height, null) : null;
    let size = op.size ? num(op.size, null) : null;
    // Kenney / Quaternius (and three.js example) units vary: vehicles by their length (toy-like proportions), everything
    // else by height; sand3d exports metres (0.8.8)
    if (!height && !size && !['polyhaven', 'code', 'file', 'sand3d'].includes(item.source)) { if (catL) size = catL; else height = catH; }
    // a file of unknown origin gets its units guessed; op.units === 'm' (build_model: code models are authored in metres)
    // keeps the real size — the guess shrank large code models (a 760 m causeway to 7.6 m, a 53 m pagoda to 1.4 m)
    if (!height && !op.size && item.source === 'file' && op.units !== 'm') this.normalizeObjectScale?.(rec, { autoUnits: true });
    const yaw = op.yaw !== undefined ? op.yaw : (Array.isArray(op.rot) ? op.rot[1] : null);
    this.wgPlaceRecord(rec, { pos: op.pos || [0, null, 0], height, size, yaw, on: op.on || null, from: op.near_side_from || null });
    if (op.material) {
      try { this.setObjectMaterial(rec.data.id, await this.wgMaterialWithTexture(typeof op.material === 'string' ? { preset: op.material } : op.material), { silent: true }); } catch (e) { /* keep authored */ }
    }
    if (op.label) await this.wgLabel([[rec.data.id, op.label]]);
    this.notifyChange?.();
    return { action: 'place_asset', ...this.wgSummary(rec), asset: item.id, source: item.source, license: item.license,
             author: item.author, file: item.file, ...(item.candidates ? { candidates: item.candidates } : {}) };
  },

  // ------------------------------------------------------------------------------------------------ build_model
  /** 0.9.3 use('<name>') in kit code: <library>/code/<name>.js, loaded here (the worker has no network) */
  async wgKitCode(code) {
    const names = [...new Set([...code.matchAll(/\buse\(\s*(['"`])([^'"`]+)\1/g)].map(m => m[2]))];
    if (!names.length) return {};
    const r = await api('program', { use: names });
    if (r.status !== 'ok') throw new Error(r.message);
    return r.code;
  },

  async wgBuildInWorker(code, name, seed, parts = {}, human = null, spec = null, kept = {}) {
    const threeUrl = threeModuleUrl();
    if (!threeUrl) throw new Error('three.js import map not found (studio page only)');
    const url = new URL('./codemodel_worker.js?v=0.9.3&r=3', import.meta.url);
    const w = new Worker(url, { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('build_model: the code ran longer than 20 s')), 20000);
        w.onmessage = (ev) => { clearTimeout(t); ev.data?.ok ? resolve(ev.data) : reject(new Error(ev.data?.error || 'build failed')); };
        w.onerror = (ev) => { clearTimeout(t); reject(new Error(ev.message || 'worker error')); };
        w.postMessage({ threeUrl, code, name, seed, parts, human, spec, kept });
      });
    } finally { w.terminate(); }
  },

  /** four views (front / right / back / 3/4 top) of an object on a 1 m grid -> PNG data URL */
  async wgPreviewSheet(obj, title = '') {
    const THREE = this.THREE, R = this.sceneManager.renderer;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x30353f);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x50505a, 0.9));
    const d1 = new THREE.DirectionalLight(0xffffff, 1.4); d1.position.set(4, 7, 5); scene.add(d1);
    const d2 = new THREE.DirectionalLight(0xbfd4ff, 0.5); d2.position.set(-5, 3, -4); scene.add(d2);
    scene.add(obj);
    const box = modelBox(THREE, obj);
    const size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
    const rad = Math.max(0.05, size.length() / 2);
    const g = new THREE.GridHelper(Math.max(2, Math.ceil(Math.max(size.x, size.z) * 1.6)), Math.max(2, Math.ceil(Math.max(size.x, size.z) * 1.6)), 0x7a8494, 0x4a5260);
    g.position.y = box.min.y; scene.add(g);
    // 0.9.1 WebGPU: colour space is applied only to the output target, and pixels come back asynchronously, rows top-first
    const gpu = !!R.isWebGPURenderer;
    const S = 320, rt = new (gpu ? THREE.RenderTarget : THREE.WebGLRenderTarget)(S, S, { samples: 4 });
    const cam = new THREE.PerspectiveCamera(30, 1, rad / 50, rad * 40);
    const canvas = document.createElement('canvas'); canvas.width = S * 2; canvas.height = S * 2;
    const ctx = canvas.getContext('2d');
    const views = [[0, 8, 'front'], [90, 8, 'right'], [180, 8, 'back'], [40, 32, '3/4']];
    const prevRT = R.getRenderTarget(), prevSc = R.getScissorTest(), prevOut = gpu ? R.getOutputRenderTarget() : null;
    R.setScissorTest(false);
    let px = new Uint8Array(S * S * 4);
    try {
    for (const [i, [az, el, label]] of views.entries()) {
      const dist = rad / Math.sin(15 * DEG) * 1.05;
      cam.position.set(c.x + Math.sin(az * DEG) * Math.cos(el * DEG) * dist, c.y + Math.sin(el * DEG) * dist, c.z + Math.cos(az * DEG) * Math.cos(el * DEG) * dist);
      cam.lookAt(c);
      if (gpu) { R.setOutputRenderTarget(rt); R.setRenderTarget(null); } else R.setRenderTarget(rt);
      R.setClearColor(0x30353f, 1);
      if (!gpu) R.clear(true, true, false);  // WebGPU: render() clears the output target itself (clear() there recurses)
      R.render(scene, cam);
      if (gpu) px = await R.readRenderTargetPixelsAsync(rt, 0, 0, S, S); else R.readRenderTargetPixels(rt, 0, 0, S, S, px);
      const img = ctx.createImageData(S, S);
      for (let y = 0; y < S; y++) img.data.set(px.subarray((gpu ? y : S - 1 - y) * S * 4, (gpu ? y + 1 : S - y) * S * 4), y * S * 4);
      ctx.putImageData(img, (i % 2) * S, Math.floor(i / 2) * S);
      ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect((i % 2) * S, Math.floor(i / 2) * S, 70, 20);
      ctx.fillStyle = '#e8edf5'; ctx.font = '13px sans-serif'; ctx.fillText(label, (i % 2) * S + 6, Math.floor(i / 2) * S + 15);
    }
    } finally {
      if (gpu) R.setOutputRenderTarget(prevOut);
      R.setRenderTarget(prevRT); R.setScissorTest(prevSc);
      rt.dispose();
      scene.remove(obj);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(0, S * 2 - 22, S * 2, 22);
    ctx.fillStyle = '#ffd166'; ctx.font = '13px sans-serif';
    ctx.fillText(`${title}  ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} m  (grid 1 m)`, 8, S * 2 - 7);
    return canvas.toDataURL('image/png');
  },

  /** a model file (path under input/) -> Object3D off the stage, sand3d materials as the stage shows them */
  async wgLoadModelObject(file) {
    const THREE = this.THREE, url = `/rt_3d_vp/serve_3d?file=${encodeURIComponent(file)}`;
    let obj;
    if (/\.json$/i.test(file)) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`could not load ${file} (${r.status})`);
      obj = new THREE.ObjectLoader().parse(jsonSafeMaterials(await r.json()));
    } else obj = (await new Promise((res, rej) => new THREE.GLTFLoader().load(url, res, undefined, rej))).scene;
    adoptSand3dMaterials(THREE, obj);
    return obj;
  },

  /** 0.9.1 kit.part('<library id>') in kit code: load those models here (the worker has no network) -> {id: JSON} */
  async wgKitParts(code) {
    const ids = [...new Set([...code.matchAll(/\bkit\.part\(\s*(['"`])([^'"`]+)\1/g)].map(m => m[2]))];
    const parts = {};
    for (const id of ids) {
      // a bare name = a build_model model: its library id, slugged like asset_library._slug
      const want = id.includes(':') ? id : `code:${id.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'model'}`;
      const r = await this.wgResolve(want, 'model', { asset: want });
      if (r.item?.id !== want) throw new Error(`kit.part: no library model '${want}' (build it first, or rt_library to find an id)`);
      const json = (await this.wgLoadModelObject(r.item.file)).toJSON();
      // the worker cannot decode images: parts come without texture maps
      delete json.images; delete json.textures;
      for (const m of json.materials || []) for (const k of Object.keys(m)) if (/map$/i.test(k)) delete m[k];
      parts[id] = jsonSafeMaterials(json);
    }
    return parts;
  },

  /**
   * build_model, all backends (0.9.1: one path). kit: JavaScript in a worker -> Object3D JSON; sand3d (0.8.8): a Python
   * program, bob (0.9.2): a Bob script, blender (0.9.3): a Blender program, human (0.9.3): the specification of a person
   * (JSON), all run on the server -> GLB in generated/ (most also return checks). `human` (a person's name in the library, or
   * a specification) gives every backend that person's measurements. Then the same steps: four-view preview, the library (save_model: name check, .prev/ backup, preview, size), placing.
   */
  async wgBuildModel(op) {
    const name = String(op.name || 'Model');
    // 0.9.3 the program may stay in a file (code_file), or be the library's own with a few changes (edits)
    if (!op.code && (op.code_file || op.edits)) {
      const r = await api('program', { name, backend: op.backend, code_file: op.code_file, edits: op.edits });
      if (r.status !== 'ok') throw new Error(r.message || 'no program');
      op = { ...op, code: r.code, backend: op.backend || r.backend };
    }
    const backend = op.backend || (op.file ? 'file' : 'kit');  // the server knows the others; one it does not know answers so
    if (!op.code && !(backend === 'file' && op.file)) throw new Error('build_model needs `code`, `code_file`, `edits` of a model in the library, or `file` (a model file made by any tool)');
    const THREE = this.THREE, code = typeof op.code === 'object' ? JSON.stringify(op.code) : String(op.code || op.file), sand3d = backend !== 'kit';  // sand3d: a server-side backend (GLB)
    const { human = null, spec = null } = op;
    let checks = null;
    const save = op.save !== false, place = op.place !== false, replace = op.replace === true;
    let obj, stats, model = null, file = null, mesh = null, sizes = null;
    if (sand3d) {
      const r = await api('build_' + backend, { ...op, name, code, save, replace });  // with save, a name clash fails before the run
      if (r.status !== 'ok' && /\b404\b|not found/i.test(r.message || '')) throw new Error(`no backend "${backend}" (kit, sand3d, bob, blender, human, comfyui, file)`);
      if (r.status !== 'ok') throw new Error(r.message || backend + ' build failed');
      file = r.file; checks = r.report ?? null; mesh = r.mesh;
      obj = await this.wgLoadModelObject(file);
      stats = modelStats(THREE, obj);
    } else {
      const who = (human || spec) && await api('human', { human, spec });
      if (who && who.status !== 'ok') throw new Error(who.message || 'no measurements');
      sizes = who?.spec;
      const built = await this.wgBuildInWorker(code, name, num(op.seed, 1), await this.wgKitParts(code), who?.sheet || null, sizes || null, await this.wgKitCode(code));
      model = built.json; stats = built.stats;
      obj = new THREE.ObjectLoader().parse(jsonSafeMaterials(model));  // also what save_model writes below
    }
    const preview = op.preview === false ? null : await this.wgPreviewSheet(obj, name);
    const applied = { action: 'build_model', backend, name, stats };
    if (mesh) applied.mesh = mesh;  // 0.9.3 numbers about the file: size, open edges, flipped, floating, inside (model_checks.py)
    if (spec && !sizes) sizes = (await api('human', { spec })).spec;
    if (sizes?.size) applied.size_error = stats.size.map((v, i) => Math.round((v - sizes.size[i]) * 1000) / 1000);  // metres, built minus wanted
    if (checks) applied.checks = checks;  // bob: watertight, pieces, volume, bbox per part, warnings; human: the measurements
    const previews = preview ? { [`model_${name}`.replace(/[^\w-]+/g, '_').slice(0, 60)]: preview } : {};
    if (backend === 'sand3d' && !/\bunits\s*\(/.test(code) && Math.max(...stats.size) > 100) {
      applied.warning = `${stats.size.join(' x ')} m: sand3d programs are in metres here; one written in millimetres (like sand3d's examples) needs s3d.units("mm") first`;
    }
    if (save) {
      const s = await api('save_model', { name, ...(sand3d ? { glb_file: file, backend } : { model }), source: code, replace, preview,
        meta: { category: op.category || '', tags: op.tags || [], dims_m: stats.size, triangles: stats.triangles, prompt: op.prompt || '',
          ...(op.license ? { license: op.license } : {}), ...(op.made_from ? { made_from: op.made_from } : {}) } });
      if (s.status !== 'ok') throw new Error(s.message || 'saving the model failed');
      file = s.item.file; applied.asset = s.item.id;
      if (s.replaced) applied.replaced = { backend: s.replaced, backup: file.replace(/[^/]+$/, '.prev/') };
    } else if (!sand3d && place) {
      // save: false keeps the model out of the shared library, but the stage still loads it from a file: write it to the
      // generated folder (saved with the project, like terrain / scatter results). Without this it was never placed.
      const s = await api('save_generated', { name, data: model });
      if (s.status !== 'ok') throw new Error(s.message || 'saving the model failed');
      file = s.file;
    }
    if (file) applied.file = file;
    if (place && file) {
      const placed = await this.wgPlaceAsset({ file, id: op.id, name, pos: op.pos, height: op.height, yaw: op.yaw, on: op.on, near_side_from: op.near_side_from,
                                               label: op.label, prompt: op.prompt, material: op.material, units: 'm' });
      Object.assign(applied, { id: placed.id, pos: placed.pos, size: placed.size });
    }
    return { applied: [applied], previews };
  },

  // ------------------------------------------------------------------------------------------------ saving generated objects
  async wgSaveObject(obj, name, state = {}) {
    // flat (one mesh per material, transforms baked): the model loader keeps only the top-level transform
    let hasInst = false; obj.traverse(o => { if (o.isInstancedMesh) hasInst = true; });
    const flat = hasInst ? obj : flattenByMaterial(this.THREE, obj, name);
    const s = await api('save_generated', { name, data: jsonSafeMaterials(flat.toJSON()) });
    if (s.status !== 'ok') throw new Error(s.message || 'saving failed');
    const rec = await this.wgLoadFile(s.file, { name, ...state });
    return rec;
  },

  async wgReplace(id) {
    // re-running a generator with the same id replaces the previous result
    if (id && this.sceneManager.sceneObjects.has(id)) this.deleteSelectedObjectAndCleanup?.(id, { skipNotify: true });
  },

  async wgApplyMat(rec, m) {
    if (!m) return null;
    try { return this.setObjectMaterial(rec.data.id, await this.wgMaterialWithTexture(m), { silent: true }); } catch (e) {
      // no network / no match: keep the generated colours
      const { texture, ...rest } = m;
      return this.setObjectMaterial(rec.data.id, rest, { silent: true });
    }
  },

  // ------------------------------------------------------------------------------------------------ terrain
  terrainSpec(op) {
    const style = ['hills', 'mountains', 'valley', 'plains', 'dunes', 'canyon'].includes(op.style) ? op.style : 'hills';
    const size = pair(op.size, [120, 120]).map(v => clamp(v, 4, 4000));
    const res = clamp(Math.round(num(op.resolution, Math.min(220, Math.max(64, Math.round(Math.max(...size) / 0.7))))), 16, 400);
    const seed = Math.round(num(op.seed, 1));
    const height = clamp(num(op.height, style === 'mountains' ? 18 : style === 'plains' ? 1.5 : style === 'dunes' ? 4 : 7), 0, 500);
    let river = null;
    if (op.river) {
      const rv = typeof op.river === 'object' ? op.river : {};
      let pts = Array.isArray(rv.points) && rv.points.length >= 2 ? rv.points.map(p => [num(p[0], 0), num(p[1] ?? p[2], 0)]) : null;
      if (!pts) {
        const rnd = mulberry32(seed * 101 + 7), A = size[0] * 0.1, ph = rnd() * 6.28, n = 14;
        pts = [];
        for (let i = 0; i <= n; i++) {
          const z = -size[1] * 0.55 + size[1] * 1.1 * i / n;
          pts.push([A * Math.sin(z / size[1] * Math.PI * 2 * 0.8 + ph) + (rnd() - 0.5) * A * 0.4 + num(rv.offset, 0), z]);
        }
      }
      river = { points: pts, width: clamp(num(rv.width, Math.max(3, size[0] * 0.06)), 0.5, 200), depth: clamp(num(rv.depth, 1.2), 0.1, 30),
                water: rv.water !== false, color: rv.color || '#3d5d61' };
    }
    const flat = op.flat === false ? null : {
      center: pair(op.flat?.center, [0, 0]), radius: clamp(num(op.flat?.radius ?? op.flat_radius, Math.min(...size) * 0.12), 0, 2000) };
    return { style, size, res, seed, height, river, flat, name: op.name || 'Terrain',
             texture: op.texture === false ? null : (op.texture || (style === 'dunes' ? 'polyhaven:textures/sand_01'
               : style === 'mountains' || style === 'canyon' ? 'polyhaven:textures/rocks_ground_04' : 'polyhaven:textures/leafy_grass')),
             tile: op.tile !== undefined ? num(op.tile, 3) : undefined };
  },

  terrainHeight(spec) {
    const noise = makeNoise3(spec.seed);
    const [W, D] = spec.size, H = spec.height;
    const f = (x, z) => {
      const nx = x / 45, nz = z / 45;
      switch (spec.style) {
        case 'plains': return 0.5 * noise.fbm(nx * 0.6, 0.1, nz * 0.6, 4);
        case 'mountains': { const r = 1 - Math.abs(noise.fbm(nx * 0.7, 1.3, nz * 0.7, 6)); const e = Math.min(1, Math.hypot(x / (W * 0.5), z / (D * 0.5))); return r * r * 1.3 - 0.25 + e * 0.6; }
        case 'dunes': return 0.5 * Math.sin(x * 0.11 + noise.fbm(nx, 2, nz, 3) * 5) + 0.3 * noise.fbm(nx * 2, 3, nz * 2, 3);
        case 'canyon': { const s = Math.min(1, Math.abs(x) / (W * 0.18)); return smooth(0.4, 0.75, s) * 1.2 + 0.15 * noise.fbm(nx * 2, 0.4, nz * 2, 4); }
        case 'valley': { const s = Math.min(1, Math.abs(x) / (W * 0.45)); return s * s * 1.5 + 0.35 * noise.fbm(nx, 0.7, nz, 5); }
        default: return 0.75 * noise.fbm(nx, 0.5, nz, 5) + 0.15 * noise.fbm(nx * 3, 2.5, nz * 3, 3);
      }
    };
    let base = (x, z) => f(x, z) * H;
    if (spec.flat && spec.flat.radius > 0) {
      const [cx, cz] = spec.flat.center, r = spec.flat.radius, h0 = base(cx, cz);
      const b0 = base;
      base = (x, z) => { const d = Math.hypot(x - cx, z - cz); return (b0(x, z) - h0) * smooth(r, r * 1.8, d); };
    } else {
      const h0 = base(0, 0), b0 = base;
      base = (x, z) => b0(x, z) - h0;
    }
    if (!spec.river) return { h: base };
    const rv = spec.river, pts = rv.points, half = rv.width / 2, bank = Math.max(rv.width * 0.9, 2);
    let water = Infinity;
    for (const p of densify(pts, 2)) water = Math.min(water, base(p[0], p[1]));
    water -= 0.3;
    const bed = water - rv.depth;
    const h = (x, z) => {
      const b = base(x, z), d = polyDist(x, z, pts);
      if (d < half) return bed + (d / half) * (d / half) * rv.depth * 0.8;
      const bankH = Math.min(b, water + 0.25 + (d - half) * 0.15);
      return d < half + bank ? bankH + (b - bankH) * smooth(half, half + bank, d) : b;
    };
    return { h, water, dist: (x, z) => polyDist(x, z, pts) };
  },

  async wgTerrain(op) {
    const THREE = this.THREE;
    const spec = this.terrainSpec(op);
    const { h, water, dist } = this.terrainHeight(spec);
    const [W, D] = spec.size, n = spec.res;
    const geo = new THREE.PlaneGeometry(W, D, n, Math.max(8, Math.round(n * D / W)));
    geo.rotateX(-Math.PI / 2);
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) p.setY(i, h(p.getX(i), p.getZ(i)));
    geo.computeVertexNormals();
    const nrm = geo.attributes.normal, col = new Float32Array(p.count * 3);
    const textured = !!spec.texture;
    const C = textured ? { grass: [1, 1, 1], rock: [0.74, 0.72, 0.68], sand: [1, 0.93, 0.78], snow: [1, 1, 1], mud: [0.72, 0.66, 0.58] }
                       : { grass: [0.36, 0.48, 0.23], rock: [0.48, 0.45, 0.42], sand: [0.73, 0.65, 0.49], snow: [0.92, 0.94, 0.96], mud: [0.33, 0.29, 0.24] };
    const noise = makeNoise3(spec.seed + 99);
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i), ny = nrm.getY(i);
      let c = spec.style === 'dunes' ? C.sand : C.grass;
      const rockT = smooth(0.86, 0.7, ny);
      c = c.map((v, k) => v + (C.rock[k] - v) * rockT);
      if (spec.style === 'mountains') { const s = smooth(spec.height * 0.55, spec.height * 0.8, y + noise(x * 0.1, 0, z * 0.1) * 2) * smooth(0.6, 0.8, ny); c = c.map((v, k) => v + (C.snow[k] - v) * s); }
      if (dist) {
        const d = dist(x, z), w = spec.river.width;
        const sandT = 1 - smooth(w * 0.5, w * 1.3, d);
        c = c.map((v, k) => v + ((y < water ? C.mud : C.sand)[k] - v) * sandT);
      }
      const v = 0.92 + 0.08 * noise(x * 0.35, 1, z * 0.35);
      col[i * 3] = c[0] * v; col[i * 3 + 1] = c[1] * v; col[i * 3 + 2] = c[2] * v;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
    const mesh = new THREE.Mesh(geo, mat); mesh.name = spec.name; mesh.receiveShadow = true; mesh.castShadow = true;
    await this.wgReplace(op.id);
    const rec = await this.wgSaveObject(mesh, spec.name, { id: op.id || uid('terrain'), ground: true, prompt: op.prompt,
      generator: { type: 'terrain', params: { ...op, action: undefined } } });
    rec.data.terrain = { style: spec.style, size: spec.size, river: spec.river ? { points: spec.river.points, width: spec.river.width } : null, water };
    // ground: true also hides the y = 0 stage-floor helpers (reference grid, shadow catcher): scene_manager.updateStageFloorHelpers
    if (spec.texture) await this.wgApplyMat(rec, { preset: 'custom', roughness: 0.95, metalness: 0, texture: spec.texture, tile: spec.tile, keep_color: true });
    const out = { action: 'generate_terrain', ...this.wgSummary(rec), style: spec.style, seed: spec.seed };
    const labels = [[rec.data.id, op.label || 'ground']];
    if (spec.river && spec.river.water) {
      const wrec = await this.wgRiverSurface(spec, water, op);
      out.river = { id: wrec.data.id, water_level: Math.round(water * 100) / 100, width: spec.river.width };
      labels.push([wrec.data.id, op.river?.label || 'water']);
    }
    await this.wgLabel(labels);
    this.notifyChange?.();
    return out;
  },

  async wgRiverSurface(spec, water, op) {
    const THREE = this.THREE;
    const pts = densify(spec.river.points, 1.5), half = spec.river.width * 0.5 * 1.15;
    const pos = [], uv = [], idx = [];
    let along = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let tx = b[0] - a[0], tz = b[1] - a[1]; const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
      const [x, z] = pts[i];
      if (i) along += Math.hypot(x - pts[i - 1][0], z - pts[i - 1][1]);
      pos.push(x - tz * half, water, z + tx * half, x + tz * half, water, z - tx * half);
      uv.push(0, along / 4, 1, along / 4);
      if (i) { const k = i * 2; idx.push(k - 2, k - 1, k, k - 1, k + 1, k); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx); g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: new THREE.Color(spec.river.color), roughness: 0.04, metalness: 0 }));
    m.name = 'River'; m.receiveShadow = true;
    const id = op.river?.id || (op.id ? op.id + '_river' : uid('river'));
    await this.wgReplace(id);
    const rec = await this.wgSaveObject(m, op.river?.name || 'River', { id, generator: { type: 'river', of: op.id || null } });
    this.setObjectMaterial(rec.data.id, { preset: 'water' }, { silent: true });
    return rec;
  },

  // ------------------------------------------------------------------------------------------------ scatter
  async wgBufferUtils() {
    if (!this._wgBGU) this._wgBGU = import('three/addons/utils/BufferGeometryUtils.js').catch(() => null);
    return this._wgBGU;
  },

  /** proto (ground-centred Object3D) + world matrices -> Group of InstancedMesh (one per sub-mesh) */
  wgInstanced(proto, matrices, name) {
    const THREE = this.THREE;
    const g = new THREE.Group(); g.name = name;
    proto.updateMatrixWorld(true);
    const meshes = []; proto.traverse(o => { if (o.isMesh) meshes.push(o); });
    const tmp = new THREE.Matrix4();
    for (const m of meshes) {
      const im = new THREE.InstancedMesh(m.geometry, m.material, matrices.length);
      im.name = m.name || 'part';
      matrices.forEach((M, i) => { tmp.multiplyMatrices(M, m.matrixWorld); im.setMatrixAt(i, tmp); });
      im.instanceMatrix.needsUpdate = true; im.castShadow = true; im.receiveShadow = true;
      im.computeBoundingSphere(); if (im.computeBoundingBox) im.computeBoundingBox();
      g.add(im);
    }
    return g;
  },

  wgScatterPoints(op, protoHeight) {
    const THREE = this.THREE;
    const seed = Math.round(num(op.seed, 1)), rnd = mulberry32(seed * 7919 + 13);
    const count = clamp(Math.round(num(op.count, 40)), 1, 5000);
    const area = op.area || {};
    const center = pair(area.center ?? op.center, [0, 0]);
    const size = area.size !== undefined || op.radius === undefined ? pair(area.size ?? op.size, [60, 60]) : null;
    const radius = op.radius !== undefined ? num(op.radius, 30) : null;
    const ground = this.wgGroundMeshes(op.on || null);
    const maxSlope = num(op.max_slope, 32);
    const hr = pair(op.height, [protoHeight * 0.8, protoHeight * 1.2]);
    const spacing = num(op.min_spacing, Math.max(0.3, (hr[0] + hr[1]) * 0.12));
    const keepClear = op.keep_clear ? { c: pair(op.keep_clear.center, [0, 0]), r: num(op.keep_clear.radius, 6) } : null;
    // water from generated terrain, and objects to keep away from
    const waters = [];
    if (op.avoid_water !== false) for (const [, r] of this.sceneManager.sceneObjects) if (r?.data?.terrain?.river) waters.push(r.data.terrain.river);
    const avoid = [];
    for (const ref of [].concat(op.avoid || [])) {
      const r = this.resolveEntityByIdOrName?.(ref); const root = r && (r.rig || r.mesh); if (!root) continue;
      const b = new THREE.Box3().setFromObject(root), c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3());
      avoid.push({ x: c.x, z: c.z, r: Math.max(s.x, s.z) / 2 + num(op.avoid_distance, 1) });
    }
    const pts = [];
    let tries = 0;
    while (pts.length < count && tries < count * 60) {
      tries++;
      let x, z;
      if (radius !== null) { const a = rnd() * Math.PI * 2, d = Math.sqrt(rnd()) * radius; x = center[0] + Math.cos(a) * d; z = center[1] + Math.sin(a) * d; }
      else { x = center[0] + (rnd() - 0.5) * size[0]; z = center[1] + (rnd() - 0.5) * size[1]; }
      if (keepClear && Math.hypot(x - keepClear.c[0], z - keepClear.c[1]) < keepClear.r) continue;
      if (waters.some(w => polyDist(x, z, w.points) < w.width * 0.5 + num(op.water_distance, 1.5))) continue;
      if (avoid.some(a => Math.hypot(x - a.x, z - a.z) < a.r)) continue;
      if (pts.some(p => Math.hypot(p.x - x, p.z - z) < spacing)) continue;
      const g = this.wgGroundAt(x, z, ground);
      if (ground.length && !g.hit) continue;
      if (Math.acos(clamp(g.normal.y, -1, 1)) / DEG > maxSlope) continue;
      const hh = hr[0] + (hr[1] - hr[0]) * rnd();
      pts.push({ x, z, y: g.y, n: g.normal, s: hh / Math.max(1e-6, protoHeight), yaw: op.random_yaw === false ? num(op.yaw, 0) : rnd() * 360,
                 variant: Math.floor(rnd() * 1e6) });
    }
    const M = [];
    const q = new THREE.Quaternion(), qt = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
    for (const p of pts) {
      q.setFromAxisAngle(up, p.yaw * DEG);
      if (op.align_to_ground) { qt.setFromUnitVectors(up, p.n); q.premultiply(qt); }
      const sink = protoHeight * p.s * 0.02;
      M.push({ m: new THREE.Matrix4().compose(new THREE.Vector3(p.x, p.y - sink, p.z), q.clone(), new THREE.Vector3(p.s, p.s, p.s)), variant: p.variant,
               t: [p.x, p.y - sink, p.z, p.yaw, p.s, ...(op.align_to_ground ? [p.n.x, p.n.y, p.n.z] : [])] });
    }
    return { M, requested: count, placed: pts.length };
  },

  /** scatter file -> instanced group (model_loader JSON branch) */
  async buildScatterFromSpec(spec) {
    const THREE = this.THREE;
    const gltf = await new Promise((res, rej) => new THREE.GLTFLoader().load(`/rt_3d_vp/serve_3d?file=${encodeURIComponent(spec.asset)}`, res, undefined, rej));
    const src = gltf.scene;
    src.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    const proto = groundCenter(THREE, src, 'proto');
    proto.scale.setScalar(num(spec.proto_scale, 1));
    const up = new THREE.Vector3(0, 1, 0), q = new THREE.Quaternion(), qt = new THREE.Quaternion();
    const M = (spec.instances || []).map((t) => {
      q.setFromAxisAngle(up, num(t[3], 0) * DEG);
      if (t.length >= 8) { qt.setFromUnitVectors(up, new THREE.Vector3(t[5], t[6], t[7]).normalize()); q.premultiply(qt); }
      return new THREE.Matrix4().compose(new THREE.Vector3(t[0], t[1], t[2]), q.clone(), new THREE.Vector3(t[4], t[4], t[4]));
    });
    const g = this.wgInstanced(proto, M, spec.name || 'Scatter');
    return g;
  },

  async wgScatter(op) {
    const THREE = this.THREE;
    const kind = String(op.kind || '').toLowerCase();
    const proc = ['rock', 'rocks', 'tree', 'pine', 'bush', 'boulder'].includes(kind) && !op.query && !op.asset;
    const name = op.name || (proc ? kind[0].toUpperCase() + kind.slice(1) + 's' : 'Scatter');
    const id = op.id || uid('scatter');
    await this.wgReplace(id);
    let rec, info;
    if (proc) {
      const kit = makeKit(THREE), rnd = mulberry32(num(op.seed, 1) * 31 + 1);
      const nv = clamp(Math.round(num(op.variants, 5)), 1, 12), variants = [];
      const baseH = kind === 'rock' || kind === 'rocks' ? 0.6 : kind === 'boulder' ? 1.8 : kind === 'bush' ? 1.2 : kind === 'pine' ? 12 : 8;
      for (let v = 0; v < nv; v++) {
        const s = Math.floor(rnd() * 1e6);
        let o = (kind === 'tree' || kind === 'pine' || kind === 'bush') ? kit.tree({ height: baseH, seed: s, kind: kind === 'tree' ? 'broadleaf' : kind, leaves: op.color, trunk: op.trunk_color })
          : kit.rock(baseH, { seed: s, color: op.color || '#7d7a73', rough: num(op.roughness, 0.35), flat: num(op.flat, 0.3) });
        o = flattenByMaterial(THREE, groundCenter(THREE, o, 'v' + v), 'v' + v);
        variants.push(o);
      }
      const { M, requested, placed } = this.wgScatterPoints(op, baseH);
      const root = new THREE.Group(); root.name = name;
      variants.forEach((v, i) => { const mats = M.filter(m => m.variant % nv === i).map(m => m.m); if (mats.length) root.add(this.wgInstanced(v, mats, `${name}_${i}`)); });
      rec = await this.wgSaveObject(root, name, { id, prompt: op.prompt, generator: { type: 'scatter', params: { ...op, action: undefined } } });
      info = { kind, requested, placed, variants: nv };
    } else {
      const r = await this.wgResolve(op.query || kind, 'model', { style: op.style, asset: op.asset });
      const item = r.item;
      const gltf = await new Promise((res, rej) => new THREE.GLTFLoader().load(`/rt_3d_vp/serve_3d?file=${encodeURIComponent(item.file)}`, res, undefined, rej));
      const proto = groundCenter(THREE, gltf.scene, 'proto');
      const sz = modelBox(THREE, proto).getSize(new THREE.Vector3());
      const realH = ['polyhaven', 'code'].includes(item.source) ? sz.y
        : (r.category_length ? sz.y * r.category_length / Math.max(1e-6, sz.x, sz.z) : (r.category_height || sz.y));
      const protoScale = realH / Math.max(1e-6, sz.y);
      const { M, requested, placed } = this.wgScatterPoints(op, realH);
      const spec = { rtvp: 'scatter', name, asset: item.file, proto_scale: protoScale, instances: M.map(m => m.t.map(v => Math.round(v * 1000) / 1000)) };
      const s = await api('save_generated', { name, data: spec });
      if (s.status !== 'ok') throw new Error(s.message || 'saving failed');
      rec = await this.wgLoadFile(s.file, { id, name, prompt: op.prompt, generator: { type: 'scatter', params: { ...op, action: undefined } } });
      rec.data.libraryAsset = item.id;
      info = { asset: item.id, source: item.source, license: item.license, requested, placed };
    }
    if (op.material) await this.wgApplyMat(rec, typeof op.material === 'string' ? { preset: op.material } : op.material);
    await this.wgLabel([[rec.data.id, op.label || (proc ? (kind.startsWith('rock') || kind === 'boulder' ? 'rock' : kind === 'bush' ? 'bush' : 'tree') : (op.query || 'object'))]]);
    this.notifyChange?.();
    return { action: 'scatter', id: rec.data.id, name, ...info };
  },

  // ------------------------------------------------------------------------------------------------ room
  async wgRoom(op) {
    const THREE = this.THREE, kit = makeKit(THREE);
    const [w, d, h] = Array.isArray(op.size) ? [num(op.size[0], 6), num(op.size[1], 5), num(op.size[2], 2.8)] : [6, 5, 2.8];
    const t = clamp(num(op.wall_thickness, 0.15), 0.02, 1);
    const base = op.id || uid('room'), name = op.name || 'Room';
    const sides = {
      south: { L: w + 2 * t, pos: [0, 0, d / 2 + t / 2], ry: 0 }, north: { L: w + 2 * t, pos: [0, 0, -d / 2 - t / 2], ry: 180 },
      east: { L: d, pos: [w / 2 + t / 2, 0, 0], ry: 90 }, west: { L: d, pos: [-w / 2 - t / 2, 0, 0], ry: -90 },
    };
    const door = op.door === false ? null : { wall: 'south', width: 0.9, height: 2.1, offset: 0, ...(typeof op.door === 'object' ? op.door : {}) };
    const windows = Array.isArray(op.windows) ? op.windows : (op.windows === false ? [] : [{ wall: 'north', width: 1.6, height: 1.3, sill: 0.9, offset: 0 }]);
    const walls = kit.group(name + ' Walls'), glass = kit.group(name + ' Windows');
    const wallMat = kit.mat('concrete', op.wall_color || '#d8d3ca');
    for (const [key, s] of Object.entries(sides)) {
      const L = s.L, hw = L / 2;
      let outline = [[-hw, 0], [hw, 0], [hw, h], [-hw, h]];
      if (door && door.wall === key) {
        const x0 = clamp(num(door.offset, 0) - door.width / 2, -hw + 0.1, hw - 0.1), x1 = clamp(num(door.offset, 0) + door.width / 2, -hw + 0.1, hw - 0.1), dh = Math.min(h - 0.05, door.height);
        outline = [[-hw, 0], [x0, 0], [x0, dh], [x1, dh], [x1, 0], [hw, 0], [hw, h], [-hw, h]];
      }
      const holes = [];
      for (const win of windows.filter(wi => (wi.wall || 'north') === key)) {
        const ww = num(win.width, 1.4), wh = num(win.height, 1.2), sill = num(win.sill, 0.9), off = num(win.offset, 0);
        const x0 = clamp(off - ww / 2, -hw + 0.1, hw - 0.1), x1 = clamp(off + ww / 2, -hw + 0.1, hw - 0.1), y0 = clamp(sill, 0.05, h - 0.1), y1 = clamp(sill + wh, y0 + 0.05, h - 0.05);
        holes.push([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
        const pane = kit.box(x1 - x0, y1 - y0, 0.02, { mat: 'glass', color: '#cfe0e8' });
        const frame = kit.group('frame'); frame.add(pane);
        for (const [fx, fy, fw, fh] of [[(x0 + x1) / 2, y0, x1 - x0, 0.05], [(x0 + x1) / 2, y1, x1 - x0, 0.05], [x0, (y0 + y1) / 2, 0.05, y1 - y0], [x1, (y0 + y1) / 2, 0.05, y1 - y0]]) {
          frame.add(kit.at(kit.box(fw, fh, t * 0.6, { mat: 'painted_metal', color: '#e9e9e6' }), fx - (x0 + x1) / 2, fy - (y0 + y1) / 2, 0));
        }
        kit.at(frame, (x0 + x1) / 2, (y0 + y1) / 2, 0);
        const holder = kit.group('win'); holder.add(frame); kit.at(holder, s.pos[0], s.pos[1], s.pos[2], { ry: s.ry }); glass.add(holder);
      }
      const wall = kit.extrude(outline, t, { holes, material: wallMat });
      wall.name = 'Wall_' + key;
      const holder = kit.group('w'); holder.add(wall); kit.at(holder, s.pos[0], s.pos[1], s.pos[2], { ry: s.ry }); walls.add(holder);
    }
    const floor = kit.at(kit.box(w + 2 * t, 0.06, d + 2 * t, { mat: 'wood', color: '#b08a62' }), 0, -0.03, 0); floor.name = name + ' Floor';
    const pos = Array.isArray(op.pos) ? op.pos : [0, 0, 0], yaw = num(op.yaw, 0);
    const out = { action: 'generate_room', name, size: [w, d, h], objects: [] };
    const make = async (obj, suffix, label, material, ground = false) => {
      const id = `${base}_${suffix}`; await this.wgReplace(id);
      const rec = await this.wgSaveObject(obj, `${name} ${suffix[0].toUpperCase() + suffix.slice(1)}`, { id, ground, prompt: op.prompt, generator: { type: 'room', part: suffix, params: { ...op, action: undefined } } });
      this.wgSetRoot(rec, pos, yaw);
      if (material) await this.wgApplyMat(rec, material);
      out.objects.push({ id, name: rec.data.name, label });
      return [id, label];
    };
    const labels = [];
    labels.push(await make(floor, 'floor', 'floor', op.floor === false ? null : { preset: 'wood', texture: typeof op.floor === 'string' ? op.floor : (op.floor?.texture || 'wood floor'), tile: op.floor?.tile ?? 2 }, true));
    labels.push(await make(walls, 'walls', 'wall', op.wall_texture ? { preset: 'concrete', texture: op.wall_texture, keep_color: true, tile: 2 } : null));
    if (glass.children.length) labels.push(await make(glass, 'windows', 'window', null));
    if (op.ceiling) {
      const ceil = kit.at(kit.box(w + 2 * t, 0.08, d + 2 * t, { mat: 'concrete', color: '#eeece7' }), 0, h + 0.04, 0);
      labels.push(await make(ceil, 'ceiling', 'ceiling', null));
    }
    await this.wgLabel(labels);
    this.notifyChange?.();
    return out;
  },

  // ------------------------------------------------------------------------------------------------ street
  async wgStreet(op) {
    const THREE = this.THREE, kit = makeKit(THREE), U = await this.wgBufferUtils();
    const L = clamp(num(op.length, 60), 10, 1000), lanes = clamp(Math.round(num(op.lanes, 2)), 1, 8), lw = num(op.lane_width, 3.5);
    const roadW = lanes * lw, sw = num(op.sidewalk, 3), curb = 0.15;
    const seed = Math.round(num(op.seed, 1)), rnd = mulberry32(seed * 977 + 5);
    const base = op.id || uid('street'), name = op.name || 'Street';
    const merge = (meshes, material) => {
      const geos = meshes.map(m => { m.updateMatrixWorld(true); const g = m.geometry.clone().applyMatrix4(m.matrixWorld); return g.index ? g.toNonIndexed() : g; });
      for (const g of geos) for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv', 'color'].includes(k)) g.deleteAttribute(k);
      const mg = U?.mergeGeometries ? U.mergeGeometries(geos, false) : null;
      if (!mg) { const gr = new THREE.Group(); meshes.forEach(m => gr.add(m)); return gr; }
      const m = new THREE.Mesh(mg, material); m.castShadow = m.receiveShadow = true; return m;
    };
    // road + markings
    const road = kit.plane(roadW, L, { mat: 'concrete', color: '#3a3b3d' }); road.name = name + ' Road'; road.position.y = 0.005;
    const paint = kit.mat({ roughness: 0.6, metalness: 0 }, '#e9e6dc');
    const marks = [];
    if (op.markings !== false) {
      for (let i = 1; i < lanes; i++) {
        const x = -roadW / 2 + i * lw, center = (lanes % 2 === 0 && i === lanes / 2);
        for (let z = -L / 2 + 1.5; z < L / 2 - 1.5; z += center ? 0.0001 + L : 6) {
          const seg = center ? L - 3 : 3;
          marks.push(kit.at(kit.box(0.14, 0.01, seg, { material: paint }), x, 0.012, center ? 0 : z + seg / 2));
          if (center) break;
        }
      }
      for (const sx of [-1, 1]) marks.push(kit.at(kit.box(0.14, 0.01, L, { material: paint }), sx * (roadW / 2 - 0.3), 0.012, 0));
      if (op.crosswalk !== false) for (let x = -roadW / 2 + 0.5; x < roadW / 2 - 0.4; x += 0.9) marks.push(kit.at(kit.box(0.5, 0.01, 3, { material: paint }), x + 0.25, 0.013, L * 0.3));
    }
    // sidewalks
    const walks = [-1, 1].map(sx => kit.at(kit.box(sw, curb, L, { mat: 'concrete', color: '#a7a49d' }), sx * (roadW / 2 + sw / 2), curb / 2, 0));
    // buildings (vertex-coloured bodies + window glass), one object per side
    const palette = ['#b9a58f', '#9c8d7e', '#c8c1b4', '#8e9aa3', '#a86f5a', '#d4c9a8', '#7f7a72', '#b0b8bd'];
    const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
    const glassMat = kit.mat({ roughness: 0.08, metalness: 0.4 }, '#2b3a46');
    const bh = pair(op.building_height, [8, 26]), bd = num(op.building_depth, 12);
    const sides = [];
    if (op.buildings !== false) {
      for (const sx of [-1, 1]) {
        const bodies = [], wins = [];
        let z = -L / 2;
        while (z < L / 2 - 4) {
          const bw = Math.min(L / 2 - z, 8 + rnd() * 10), hh = bh[0] + (bh[1] - bh[0]) * rnd(), dd = bd * (0.8 + rnd() * 0.4);
          const cx = sx * (roadW / 2 + sw + dd / 2 + 0.2), cz = z + bw / 2;
          const body = kit.at(kit.box(dd, hh, bw - 0.4, { material: bodyMat }), cx, hh / 2, cz);
          const c = new THREE.Color(palette[Math.floor(rnd() * palette.length)]);
          const n = body.geometry.attributes.position.count, cols = new Float32Array(n * 3);
          for (let i = 0; i < n; i++) { cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b; }
          body.geometry.setAttribute('color', new THREE.BufferAttribute(cols, 3));
          bodies.push(body);
          const floors = Math.max(1, Math.floor((hh - 1) / 3.2)), cols2 = Math.max(1, Math.floor((bw - 1.5) / 2.4));
          const fx = cx - sx * (dd / 2 + 0.01);
          for (let f = 0; f < floors; f++) for (let k = 0; k < cols2; k++) {
            if (f === 0 && rnd() < 0.3) continue;
            wins.push(kit.at(kit.box(0.04, 1.6, 1.3, { material: glassMat }), fx, 1.4 + f * 3.2 + 0.8, z + 1.2 + k * ((bw - 2.4) / Math.max(1, cols2 - 1 || 1)) + (cols2 === 1 ? (bw - 2.4) / 2 : 0)));
          }
          z += bw;
        }
        const g = new THREE.Group(); g.name = `${name} Buildings ${sx < 0 ? 'L' : 'R'}`;
        for (const b of bodies) b.geometry = b.geometry.index ? b.geometry.toNonIndexed() : b.geometry;
        g.add(merge(bodies, bodyMat)); if (wins.length) g.add(merge(wins, glassMat));
        sides.push([g, sx < 0 ? 'buildings_l' : 'buildings_r']);
      }
    }
    // street lights
    const lights = [];
    if (op.streetlights !== false) {
      const sp = num(op.light_spacing, 16);
      for (const sx of [-1, 1]) for (let z = -L / 2 + sp / 2; z < L / 2; z += sp) {
        const x = sx * (roadW / 2 + 0.5);
        lights.push(kit.at(kit.cyl(0.07, 0.09, 6, { mat: 'painted_metal', color: '#3c4147', seg: 12 }), x, 3 + curb, z));
        lights.push(kit.at(kit.box(1.4, 0.08, 0.1, { mat: 'painted_metal', color: '#3c4147' }), x - sx * 0.65, 6 + curb, z));
        lights.push(kit.at(kit.box(0.5, 0.12, 0.25, { mat: 'emissive', color: '#fff1d0' }), x - sx * 1.25, 5.92 + curb, z));
      }
    }
    const pos = Array.isArray(op.pos) ? op.pos : [0, 0, 0], yaw = num(op.yaw, 0);
    const out = { action: 'generate_street', name, length: L, road_width: roadW, objects: [] };
    const labels = [];
    const make = async (obj, suffix, label, material, ground = false) => {
      const id = `${base}_${suffix}`; await this.wgReplace(id);
      const rec = await this.wgSaveObject(obj, `${name} ${suffix}`, { id, ground, prompt: op.prompt, generator: { type: 'street', part: suffix, params: { ...op, action: undefined } } });
      this.wgSetRoot(rec, pos, yaw);
      if (material) await this.wgApplyMat(rec, material);
      out.objects.push({ id, name: rec.data.name, label });
      labels.push([id, label]);
    };
    await make(road, 'road', 'road', { preset: 'concrete', roughness: 0.9, texture: op.road_texture || 'asphalt', tile: 4, keep_color: true }, true);
    if (marks.length) await make(merge(marks, paint), 'markings', 'road marking', null);
    const wg = new THREE.Group(); walks.forEach(wk => wg.add(wk));
    await make(wg, 'sidewalks', 'sidewalk', { preset: 'concrete', texture: op.sidewalk_texture || 'paving stones', tile: 2, keep_color: true }, true);
    for (const [g, suffix] of sides) await make(g, suffix, 'building', null);
    if (lights.length) {
      const byMat = new Map(); for (const m of lights) { const k = m.material.uuid; if (!byMat.has(k)) byMat.set(k, []); byMat.get(k).push(m); }
      const lg = new THREE.Group(); for (const ms of byMat.values()) lg.add(merge(ms, ms[0].material));
      await make(lg, 'streetlights', 'street light', null);
    }
    await this.wgLabel(labels);
    this.notifyChange?.();
    return out;
  },

  // ------------------------------------------------------------------------------------------------ reference picture
  async wgReference(op) {
    const THREE = this.THREE;
    if (op.enabled === false || op.image === null || op.image === '') {
      this._refOverlay = op.image === null || op.image === '' ? null : { ...(this._refOverlay || {}), enabled: false };
      this.sceneManager.render?.(); this.notifyChange?.();
      return { action: 'set_reference_image', enabled: false };
    }
    const prev = this._refOverlay || {};
    let image = op.image !== undefined ? String(op.image) : prev.image;
    if (!image) throw new Error('set_reference_image needs `image` (a file in input/, a URL or a data URL)');
    if (image.startsWith('data:image')) {
      // keep the project small: a pasted / captured picture is stored as a file in input/3d_assets
      const blob = await (await fetch(image)).blob();
      const fd = new FormData();
      fd.append('file', blob, `reference_${Date.now().toString(36)}.${blob.type.includes('jpeg') ? 'jpg' : 'png'}`);
      const up = await (await fetch('/rt_3d_vp/upload_3d', { method: 'POST', body: fd })).json().catch(() => ({}));
      const f = up && up.url ? new URLSearchParams(up.url.split('?')[1] || '').get('file') : null;
      if (f) image = f;
    }
    const url = /^(data:|https?:|\/)/.test(image) ? image : `/rt_3d_vp/serve_3d?file=${encodeURIComponent(image)}`;
    const tex = image === prev.image && prev.texture ? prev.texture : await new THREE.TextureLoader().loadAsync(url);
    tex.colorSpace = THREE.NoColorSpace;  // shown exactly as the picture (the stage outputs unconverted values)
    this._refOverlay = { image, texture: tex, opacity: clamp(num(op.opacity, prev.opacity ?? 0.5), 0, 1), enabled: true,
                         aspect: tex.image.width / Math.max(1, tex.image.height) };
    this.sceneManager.render?.(); this.notifyChange?.();
    const tr = this.sceneManager.targetResolution || {};
    const ra = (tr.width || 16) / (tr.height || 9);
    return { action: 'set_reference_image', image: image.startsWith('data:') ? '(data URL)' : image, opacity: this._refOverlay.opacity, image_size: [tex.image.width, tex.image.height],
             ...(Math.abs(ra - this._refOverlay.aspect) > 0.02 ? { note: `the picture is ${this._refOverlay.aspect.toFixed(3)}:1, the render ${ra.toFixed(3)}:1 — overlay is letterboxed; set the render size to the picture's aspect for a 1:1 match` } : {}) };
  },

  referenceOverlayState() {
    const r = this._refOverlay;
    return r ? { image: r.image, opacity: r.opacity, enabled: !!r.enabled } : null;
  },

  async restoreReferenceOverlay(state) {
    if (!state || !state.image) { this._refOverlay = null; return; }
    try { await this.wgReference({ ...state }); if (state.enabled === false) this._refOverlay.enabled = false; } catch (e) { /* missing file */ }
  },

  /** viewport only: the picture over a camera pane (scene_manager pane loop); never in renders */
  drawReferenceOverlay(renderer, w, h) {
    const ref = this._refOverlay;
    if (!ref || !ref.enabled || !ref.texture) return;
    const THREE = this.THREE;
    if (!this._refQuad) {
      const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const mat = new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat); scene.add(mesh);
      this._refQuad = { scene, cam, mesh, mat };
    }
    const q = this._refQuad, pa = w / Math.max(1, h);
    q.mat.map = ref.texture; q.mat.opacity = ref.opacity; q.mat.needsUpdate = q.mat.map !== q._lastMap; q._lastMap = ref.texture;
    if (ref.aspect > pa) q.mesh.scale.set(1, pa / ref.aspect, 1); else q.mesh.scale.set(ref.aspect / pa, 1, 1);
    const ac = renderer.autoClear; renderer.autoClear = false;
    renderer.render(q.scene, q.cam);
    renderer.autoClear = ac;
  },

  // ------------------------------------------------------------------------------------------------ add_flipbook
  /**
   * 0.9.2 a sprite-sheet effect on a card that faces the camera (scenes/flipbook/scene.js). `file`: an Atlas.json (or a
   * rows x columns PNG) below 3d_assets/scenes/flipbook/. `project`: a TsubuNova project (library id tsubunova:<id>, or a
   * .tsubunova.json there) rendered into a flipbook by the user's own TsubuNova, seen from where `camera` stands.
   */
  async wgFlipbook(op) {
    const pos = Array.isArray(op.pos) ? op.pos.map(Number) : [0, 0, 0];
    let file = op.file, made = null;
    if (!file) {
      if (!op.project) throw new Error('add_flipbook needs `file` (an Atlas.json below 3d_assets/scenes/flipbook/) or `project` (tsubunova:<id>: rt_library kind module, query tsubunova)');
      const options = { ...(op.options || {}) };
      const cam = (op.camera !== false && options.yaw === undefined && options.pitch === undefined) ? this.wgCameraRec(op.camera) : null;
      const obj = cam && (cam.rig || cam.mesh);
      if (obj) {
        // TsubuNova's (x, y, z) is the stage's (x, z, y): yaw 0 looks at the effect from the stage's front (+Z)
        const d = obj.getWorldPosition(new this.THREE.Vector3()).sub(new this.THREE.Vector3(...pos));
        d.y -= num(op.aim_height, 0);  // the card's centre is above `pos` for most effects; its height is only known after the render
        if (d.lengthSq() > 1e-8) {
          d.normalize();
          options.yaw = +(Math.atan2(-d.x, d.z) / DEG).toFixed(2);
          options.pitch = +(Math.asin(clamp(d.y, -1, 1)) / DEG).toFixed(2);
        }
      }
      made = await api('render_flipbook', { project: op.project, name: op.name, options });
      if (made.status !== 'ok') throw new Error(made.message || 'flipbook render failed');
      file = made.file;
    }
    const params = { ...(op.params || {}), file };
    for (const k of ['size', 'start', 'speed', 'loop', 'hide_after', 'blend', 'opacity', 'columns', 'rows', 'frames', 'fps']) if (op[k] !== undefined) params[k] = op[k];
    const rec = await this.upsertSceneModule({ id: op.id, name: op.name || 'Flipbook', src: 'flipbook/scene.js', pos, scale: op.scale, params });
    const out = { action: 'add_flipbook', id: rec.data.id, name: rec.data.name, file, module: this.sceneModules?.describe(rec.data.id, 2) };
    if (made) Object.assign(out, { rendered: !made.cached, view: made.manifest?.camera, frames: made.manifest?.frames, seconds_per_frame: made.manifest?.secondsPerFrame });
    return out;
  },

  // ------------------------------------------------------------------------------------------------ camera from a picture
  wgCameraRec(ref) {
    const sm = this.sceneManager;
    return (ref && this.resolveEntityByIdOrName?.(ref, 'camera')) || sm.sceneObjects.get(sm.activeCameraId) || sm.getCameras?.()[0] || null;
  },

  async wgCalibrate(op) {
    const sm = this.sceneManager;
    let cam = this.wgCameraRec(op.camera);
    if (!cam) {
      await this.wgSub([{ action: 'add_camera', name: op.camera || 'Camera_Ref', pos: [0, 1.6, 6], rot: [0, 0, 0] }]);
      cam = this.wgCameraRec(op.camera || 'Camera_Ref');
    }
    if (!cam) throw new Error('no camera');
    const fov = op.fov !== undefined ? num(op.fov, 50) : (op.focal_mm !== undefined ? sm.focalLengthToFov(num(op.focal_mm, 35)) : num(cam.data.fov, 50));
    const r0 = cam.data.rot || [0, 0, 0], p0 = cam.data.pos || [0, 1.6, 6];
    let pitch = op.pitch !== undefined ? num(op.pitch, 0) : r0[0];
    if (op.horizon_y !== undefined) {
      const ndc = (0.5 - clamp(num(op.horizon_y, 0.5), -1, 2)) * 2;
      pitch = -Math.atan(ndc * Math.tan(fov * DEG / 2)) / DEG;
    }
    const pos = [op.x !== undefined ? num(op.x, 0) : (op.pos ? num(op.pos[0], p0[0]) : p0[0]),
                 op.height !== undefined ? num(op.height, 1.6) : (op.pos ? num(op.pos[1], p0[1]) : p0[1]),
                 op.z !== undefined ? num(op.z, 0) : (op.pos ? num(op.pos[2], p0[2]) : p0[2])];
    const yaw = op.yaw !== undefined ? num(op.yaw, 0) : r0[1], roll = op.roll !== undefined ? num(op.roll, 0) : r0[2];
    const rot = [Math.round(pitch * 100) / 100, yaw, roll];
    // a picture is one fixed view: the camera's own pose keyframes would move it away again
    let cleared = 0;
    if (op.clear_keyframes !== false) {
      if (cam.data.keyframes) {
        for (const k of ['position', 'rotation', 'fov', 'pos', 'rot']) {
          if (Array.isArray(cam.data.keyframes[k]) && cam.data.keyframes[k].length) { cleared += cam.data.keyframes[k].length; delete cam.data.keyframes[k]; }
        }
      }
      // camera moves / aim (look-at a target) would turn it away from the picture's view
      for (const k of ['motionKeyframes', 'bezierTrajectory', 'pathCurveId', 'originalKeyframes']) delete cam.data[k];
      cam.data.motionPresetName = 'reset';
    }
    await this.wgSub([{ action: 'update_camera', id: cam.data.id, pos, rot, fov, ...(op.clear_keyframes !== false ? { aimMode: 'free' } : {}) }]);
    // Shot Edit shots of this camera carry their own pose / motion: the picture's view replaces them
    let shots = 0;
    if (op.clear_keyframes !== false) {
      for (const sh of (this.cameraShots || [])) {
        if (!sh || sh.cameraId !== cam.data.id || !sh.cameraOverrides) continue;
        const o = sh.cameraOverrides;
        for (const k of ['pathCurveId', 'motionKeyframes', 'bezierTrajectory', 'motionPresetName', 'baseStagingPose', 'keyframes']) delete o[k];
        if (o.pos !== undefined) o.pos = [...pos];
        if (o.rot !== undefined) o.rot = [...rot];
        if (o.fov !== undefined) o.fov = fov;
        shots++;
      }
      // the camera's resting pose (used when no keyframes / shot override applies)
      const far = cam.data.far ?? 100;
      cam.baseStagingPose = { pos: [...pos], rot: [...rot], fov, far };
      cam.data.basePose = null; cam.basePose = null;
      this.ensureDefaultCameraState?.(cam);
      if (cam.defaultCameraState) {
        Object.assign(cam.defaultCameraState, { pos: [...pos], rot: [...rot], fov, userFov: fov, baseStagingPose: { pos: [...pos], rot: [...rot], fov, far },
          pathCurveId: null, motionKeyframes: null, bezierTrajectory: null, motionPresetName: 'reset', aimMode: 'free' });
      }
      this.recordCameraEditForActiveShotOrDefault?.(cam.data.id, { pos: [...pos], rot: [...rot], fov, userFov: fov, aimMode: 'free' });
      this.sceneManager.render?.(); this.notifyChange?.();
    }
    if (op.make_active !== false) { try { this.setActiveCamera?.(cam.data.id, true, false); } catch (e) { /* keep */ } }
    return { action: 'calibrate_camera', camera: cam.data.name, id: cam.data.id, pos, rot, fov: Math.round(fov * 100) / 100,
             focal_mm: Math.round(sm.fovToFocalLength(fov) * 10) / 10, ...(cleared ? { cleared_keyframes: cleared } : {}), ...(shots ? { shots_updated: shots } : {}) };
  },

  /** a THREE camera matching a stage camera at the render aspect */
  wgShotCamera(cam) {
    const THREE = this.THREE, sm = this.sceneManager;
    const tr = sm.targetResolution || { width: 1280, height: 720 };
    const c = new THREE.PerspectiveCamera(num(cam.data.fov, 50), (tr.width || 16) / (tr.height || 9), 0.05, 5000);
    cam.mesh.updateMatrixWorld(true);
    cam.mesh.matrixWorld.decompose(c.position, c.quaternion, new THREE.Vector3());
    c.updateMatrixWorld(true);
    return c;
  },

  /** picture point (u, v in 0..1 from the top left) -> ray */
  wgRay(camera, u, v) {
    const THREE = this.THREE, rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2(u * 2 - 1, -(v * 2 - 1)), camera);
    return rc;
  },

  /** bbox [x0, y0, x1, y1] in the picture -> {pos (bottom centre on the ground), height, width, distance} */
  wgFromBBox(camera, bbox, onRef = null) {
    const THREE = this.THREE;
    const [x0, y0, x1, y1] = bbox.map(v => num(v, 0));
    const cu = (x0 + x1) / 2;
    const rc = this.wgRay(camera, cu, y1);
    const ground = this.wgGroundMeshes(onRef);
    let P = null;
    if (ground.length) { const hit = rc.intersectObjects(ground, true).find(h => h.object.isMesh); if (hit) P = hit.point.clone(); }
    if (!P) {
      const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      P = rc.ray.intersectPlane(plane, new THREE.Vector3());
    }
    if (!P) return null;  // the bottom of the box is above the horizon
    const toCam = new THREE.Vector3(camera.position.x - P.x, 0, camera.position.z - P.z).normalize();
    const vplane = new THREE.Plane().setFromNormalAndCoplanarPoint(toCam, P);
    const top = this.wgRay(camera, cu, y0).ray.intersectPlane(vplane, new THREE.Vector3());
    const left = this.wgRay(camera, x0, y1).ray.intersectPlane(vplane, new THREE.Vector3());
    const right = this.wgRay(camera, x1, y1).ray.intersectPlane(vplane, new THREE.Vector3());
    return { pos: [P.x, P.y, P.z], height: top ? Math.max(0.01, top.y - P.y) : null,
             width: left && right ? left.distanceTo(right) : null, distance: camera.position.distanceTo(P),
             yaw_to_camera: Math.atan2(toCam.x, toCam.z) / DEG };
  },

  async wgPlaceFromImage(op) {
    const cam = this.wgCameraRec(op.camera);
    if (!cam) throw new Error('no camera (calibrate_camera first)');
    const camera = this.wgShotCamera(cam);
    const results = [];
    for (const o of (Array.isArray(op.objects) ? op.objects : [])) {
      const bb = Array.isArray(o.bbox) && o.bbox.length === 4 ? this.wgFromBBox(camera, o.bbox, o.on || null) : null;
      if (Array.isArray(o.bbox) && !bb) { results.push({ name: o.name || o.query, skipped: true, reason: 'the bottom of the box is above the horizon (not on the ground): give pos or on' }); continue; }
      const height = o.height !== undefined ? num(o.height, null) : (bb?.height ?? null);
      const facing = { camera: 0, away: 180, left: 90, right: -90 }[o.facing || 'camera'] ?? 0;
      const yaw = o.yaw !== undefined ? num(o.yaw, 0) : (bb ? bb.yaw_to_camera + facing : null);
      const pos = o.pos || (bb ? bb.pos : [0, null, 0]);
      let sub;
      const nearFrom = bb && !o.pos ? [camera.position.x, camera.position.z] : undefined;
      if (o.code) sub = { action: 'build_model', near_side_from: nearFrom, name: o.name || 'Model', code: o.code, pos, height, yaw, on: o.on, label: o.label, prompt: o.prompt, category: o.category, material: o.material };
      else if (o.count && (o.kind || o.query)) sub = { action: 'scatter', name: o.name, kind: o.kind, query: o.query, count: o.count, center: [pos[0], pos[2]], radius: num(o.radius, 6), label: o.label, seed: o.seed, height: o.height };
      else sub = { action: 'place_asset', near_side_from: nearFrom, query: o.query || o.name, asset: o.asset, name: o.name, pos, height, yaw, on: o.on, label: o.label, prompt: o.prompt, style: o.style || op.style, material: o.material };
      const r = await this.wgSub([sub]);
      results.push({ name: o.name || o.query, from_bbox: bb ? { distance: Math.round(bb.distance * 100) / 100, height: Math.round((bb.height || 0) * 100) / 100 } : null, result: r[0] });
    }
    return { action: 'place_from_image', camera: cam.data.name, count: results.length, results };
  },

  async wgCompare(op) {
    const cam = this.wgCameraRec(op.camera);
    const ref = this._refOverlay;
    if (!ref || !ref.texture) throw new Error('set_reference_image first');
    const w = clamp(Math.round(num(op.width, 640)), 160, 1600), h = Math.round(w / ((this.sceneManager.targetResolution?.width || 16) / (this.sceneManager.targetResolution?.height || 9)));
    const r = await this.executeAgentLiveCommand({ ops: [{ action: 'capture_preview', camera: cam ? cam.data.name : undefined, frame: op.frame, passes: ['shader'], width: w, height: h }], detail: 'summary' });
    const shot = r?.previews?.shader;
    if (!shot) throw new Error('capture failed');
    const load = (src) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src; });
    const render = await load(shot);
    const pic = ref.texture.image;
    const cv = document.createElement('canvas'); cv.width = w * 3; cv.height = h + 22; const ctx = cv.getContext('2d');
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, cv.width, cv.height);
    const drawFit = (im, x) => { const a = im.width / im.height, pa = w / h; let dw = w, dh = h; if (a > pa) dh = w / a; else dw = h * a; ctx.drawImage(im, x + (w - dw) / 2, (h - dh) / 2, dw, dh); };
    drawFit(pic, 0); ctx.drawImage(render, w, 0, w, h);
    ctx.drawImage(render, 2 * w, 0, w, h); ctx.globalAlpha = 0.5; drawFit(pic, 2 * w); ctx.globalAlpha = 1;
    ctx.fillStyle = '#ffd166'; ctx.font = '13px sans-serif';
    ctx.fillText('reference', 6, h + 16); ctx.fillText('render', w + 6, h + 16); ctx.fillText('overlay 50%', 2 * w + 6, h + 16);
    const numbers = op.object ? await this.wgCompareNumbers(op, cam, w, h) : null;
    return { applied: [{ action: 'compare_reference', camera: cam?.data?.name, size: [w, h], ...(numbers || {}) }], previews: op.preview === false ? {} : { compare: cv.toDataURL('image/png') } };
  },

  /** 0.9.3 the object's outline in the camera against the same thing in the reference picture (`bbox` read off the picture, or `mask`,
   * a black and white picture of the same framing). Shares of the picture, from its top left; things standing in front are not counted. */
  async wgCompareNumbers(op, cam, w, h) {
    const THREE = this.THREE, pic = this._refOverlay.texture.image, names = [].concat(op.object);
    if (!cam) throw new Error('compare_reference: no camera');
    const canvas = () => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c.getContext('2d', { willReadFrequently: true }); };
    const wide = pic.width / pic.height > w / h, fw = wide ? 1 : h * pic.width / pic.height / w, fh = wide ? w * pic.height / pic.width / h : 1;
    const box = (on) => {
      let x0 = w, y0 = h, x1 = -1, y1 = -1;
      for (let i = 0; i < on.length; i++) if (on[i]) { const x = i % w, y = (i / w) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      return x1 < 0 ? null : [[x0, w, fw], [y0, h, fh], [x1 + 1, w, fw], [y1 + 1, h, fh]].map(([v, n, f]) => Math.round(((v / n - 0.5) / f + 0.5) * 1000) / 1000);
    };
    const engine = this.engine, was = engine?.currentFrame, ctx = canvas(), v = new THREE.Vector3();
    const at = (f) => { engine.setFrame(f); this.updateModelAnimations?.(f); };
    if (op.frame !== undefined && engine) at(op.frame);
    try {
      const camera = this.wgShotCamera(cam);
      for (const name of names) {
        const rec = this.resolveEntityByIdOrName(name), root = rec && (rec.rig || rec.mesh);
        if (!root) throw new Error(`compare_reference: no object "${name}"`);
        root.updateMatrixWorld(true);
        root.traverseVisible(o => {
          const p = o.isMesh && o.geometry?.attributes?.position;
          if (!p) return;
          const P = new Float32Array(p.count * 3), index = o.geometry.index;
          for (let i = 0; i < p.count; i++) {  // z: kept only to drop what is behind the camera
            o.getVertexPosition(i, v).applyMatrix4(o.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
            const z = v.z; v.applyMatrix4(camera.projectionMatrix);
            P[i * 3] = (v.x + 1) / 2 * w; P[i * 3 + 1] = (1 - v.y) / 2 * h; P[i * 3 + 2] = z;
          }
          ctx.beginPath();
          for (let i = 0, n = index ? index.count : p.count; i + 2 < n; i += 3) {
            let [a, b, c] = [0, 1, 2].map(k => 3 * (index ? index.getX(i + k) : i + k));
            if (P[a + 2] > -0.05 || P[b + 2] > -0.05 || P[c + 2] > -0.05) continue;
            if ((P[b] - P[a]) * (P[c + 1] - P[a + 1]) < (P[c] - P[a]) * (P[b + 1] - P[a + 1])) [b, c] = [c, b];  // one winding, or they cancel out
            ctx.moveTo(P[a], P[a + 1]); ctx.lineTo(P[b], P[b + 1]); ctx.lineTo(P[c], P[c + 1]); ctx.closePath();
          }
          ctx.fill();
        });
      }
    } finally { if (op.frame !== undefined && engine) at(was); }
    const on = (c, test) => { const d = c.getImageData(0, 0, w, h).data, r = new Uint8Array(w * h); for (let i = 0; i < r.length; i++) r[i] = test(d, i * 4) ? 1 : 0; return r; };
    const built = on(ctx, (d, i) => d[i + 3] > 127), out = { object: op.object, built_box: box(built) };
    let wanted = Array.isArray(op.bbox) && op.bbox.length === 4 ? op.bbox.map(Number) : null;
    if (op.mask) {
      const src = /^(data:|https?:|\/)/.test(op.mask) ? op.mask : `/rt_3d_vp/serve_3d?file=${encodeURIComponent(op.mask)}`;
      const im = (await new THREE.TextureLoader().loadAsync(src)).image, m = canvas();
      m.fillStyle = '#000'; m.fillRect(0, 0, w, h);
      m.drawImage(im, (1 - fw) / 2 * w, (1 - fh) / 2 * h, fw * w, fh * h);
      const there = on(m, (d, i) => d[i] > 127);
      let both = 0, any = 0;
      for (let i = 0; i < built.length; i++) { both += built[i] & there[i]; any += built[i] | there[i]; }
      out.overlap = any ? Math.round(both / any * 1000) / 1000 : 0;  // 1 = the same outline
      wanted = box(there);
    }
    if (wanted && out.built_box) out.box_error = out.built_box.map((b, i) => Math.round((b - wanted[i]) * 1000) / 1000);  // left, top, right, bottom: built minus wanted
    if (!out.built_box) out.note = 'the object is not in the picture';
    return out;
  },

  // ------------------------------------------------------------------------------------------------ build_scene
  /** one scene description -> the ops above, in order (environment, ground, camera, reference, objects, lights) */
  async wgBuildScene(op) {
    const d = op.scene || op.description || op;
    const steps = [];
    const env = d.environment || {};
    if (env.hdri) steps.push({ action: 'set_environment', hdri: env.hdri, lighting: env.lighting, hdri_background: env.background !== false });
    else if (env.preset || env.time) steps.push({ action: 'set_environment', preset: env.preset || { day: 'day', noon: 'day', morning: 'day', dusk: 'dusk', sunset: 'dusk', evening: 'dusk', night: 'night', overcast: 'overcast' }[env.time] || 'day' });
    if (env.fog) steps.push({ action: 'set_environment', fog: env.fog });
    const g = d.ground || {};
    if (g.type === 'terrain' || g.style) steps.push({ action: 'generate_terrain', ...g, type: undefined });
    else if (g.type === 'room') steps.push({ action: 'generate_room', ...g, type: undefined });
    else if (g.type === 'street') steps.push({ action: 'generate_street', ...g, type: undefined });
    else if (g.type !== 'none') steps.push({ action: 'add_object', object_type: 'plane', name: g.name || 'Ground', size: g.size || 40, ...(g.color ? { color: g.color } : {}) });
    const cam = d.camera || {};
    if (Object.keys(cam).length) steps.push({ action: 'calibrate_camera', ...cam });
    if (d.reference?.image) steps.push({ action: 'set_reference_image', ...d.reference });
    const results = [];
    for (const s of steps) results.push(...await this.wgSub([s]));
    // ground material after the plane exists
    if (g.type !== 'terrain' && g.type !== 'room' && g.type !== 'street' && g.type !== 'none' && (g.texture || g.material)) {
      results.push(...await this.wgSub([{ action: 'set_material', match: g.name || 'Ground', ...(typeof g.material === 'string' ? { preset: g.material } : (g.material || { preset: 'concrete' })), ...(g.texture ? { texture: g.texture } : {}) }]));
    }
    const objs = Array.isArray(d.objects) ? d.objects : [];
    if (objs.length) results.push(...await this.wgSub([{ action: 'place_from_image', camera: cam.name || cam.camera, objects: objs, style: d.style }]));
    const L = d.lights || {};
    if (L.sun) {
      const az = num(L.sun.azimuth, 135) * DEG, el = num(L.sun.elevation, 40) * DEG;
      results.push(...await this.wgSub([{ action: 'add_object', object_type: 'light_sun', name: L.sun.name || 'Sun', pos: [Math.sin(az) * Math.cos(el) * 40, Math.sin(el) * 40, Math.cos(az) * Math.cos(el) * 40],
        intensity: num(L.sun.intensity, 2.5), color: L.sun.color || '#fff4e0' }]));
    }
    for (const l of (Array.isArray(L.extra) ? L.extra : [])) results.push(...await this.wgSub([{ action: 'add_object', object_type: l.type || 'light_point', name: l.name, pos: l.pos, intensity: l.intensity, color: l.color }]));
    let previews = null;
    if (d.compare !== false && this._refOverlay?.texture) {
      const c = await this.wgCompare({ camera: cam.name || cam.camera });
      previews = c.previews; results.push(...c.applied);
    }
    return { applied: [{ action: 'build_scene', steps: results.length, results }], previews };
  },
};
