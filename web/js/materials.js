/* RT 3D VP Studio — material presets for objects (0.8.2). No side effects at import time.
 *
 * An object may carry `material = {preset, roughness, metalness, emissive, emissive_intensity, opacity}` in the scene
 * (saved with the object). Absent = the object keeps the material it was created with (regression-safe). The colour
 * stays the object's own `color`; presets set the surface response, so a "rock" can be any colour.
 * Applied to every MeshStandardMaterial / MeshPhysicalMaterial of the object's mesh hierarchy; the original values are
 * kept so removing the material restores them. Only the shaded (beauty) look changes: the colour / mask / depth /
 * normal passes use their own override materials.
 *
 * 0.8.5 `reflect: {strength 0..1, blur 0..1}` (presets reflective_floor / wet_floor): a planar reflection layer on
 * the object's top surface (mirror camera + oblique clip plane, after three.js's Reflector, MIT), blended over the
 * surface and blurred for rougher floors. It shows only in the shaded look: the data passes hide it
 * (userData.rtShaderOnly), so depth / normal / mask stay the floor itself. The path tracer ignores the layer and
 * reflects through the preset's low roughness instead.
 */

export const MATERIAL_PRESETS = {
  sand: { label: '沙', roughness: 0.95, metalness: 0.0 },
  rock: { label: '岩石', roughness: 0.88, metalness: 0.02 },
  concrete: { label: '混凝土', roughness: 0.82, metalness: 0.0 },
  wood: { label: '木头', roughness: 0.7, metalness: 0.0 },
  fabric: { label: '布料', roughness: 0.96, metalness: 0.0 },
  plastic: { label: '塑料', roughness: 0.42, metalness: 0.0 },
  rubber: { label: '橡胶', roughness: 0.9, metalness: 0.0 },
  painted_metal: { label: '喷漆金属', roughness: 0.45, metalness: 0.35 },
  brushed_metal: { label: '拉丝金属', roughness: 0.35, metalness: 0.9 },
  chrome: { label: '镜面金属', roughness: 0.06, metalness: 1.0 },
  glass: { label: '玻璃', roughness: 0.05, metalness: 0.0, opacity: 0.3 },
  emissive: { label: '发光体', roughness: 0.5, metalness: 0.0, emissive: 'self', emissive_intensity: 2.0 },
  reflective_floor: { label: '反光地面', roughness: 0.12, metalness: 0.0, reflect: { strength: 0.45, blur: 0.15 } },
  wet_floor: { label: '湿地面', roughness: 0.25, metalness: 0.0, reflect: { strength: 0.3, blur: 0.45 } },
  // 0.8.6 physical presets (MeshPhysicalMaterial: clear coat, sheen, transmission)
  car_paint: { label: '车漆', roughness: 0.32, metalness: 0.5, clearcoat: 1.0, clearcoat_roughness: 0.04 },
  clear_glass: { label: '透明玻璃', roughness: 0.02, metalness: 0.0, transmission: 1.0, ior: 1.5, thickness: 0.01 },
  ceramic: { label: '陶瓷', roughness: 0.2, metalness: 0.0, clearcoat: 0.8, clearcoat_roughness: 0.08 },
  velvet: { label: '丝绒', roughness: 0.85, metalness: 0.0, sheen: 1.0, sheen_roughness: 0.45 },
  leather: { label: '皮革', roughness: 0.55, metalness: 0.0, clearcoat: 0.25, clearcoat_roughness: 0.4 },
  water: { label: '水面', roughness: 0.03, metalness: 0.0, reflect: { strength: 0.6, blur: 0.04 } },
};
export const MATERIAL_KEYS = Object.keys(MATERIAL_PRESETS);

/**
 * 0.9.1 one material vocabulary for both build_model backends. sand3d's preset names (sand3d/materials.py) that have
 * no preset here map to the nearest one, with sand3d's default colour and what sets them apart; where both have a
 * name (glass, chrome, rock ...) the preset above is the one used. kit.mat('oak'), s3d.material(part, 'oak') and
 * set_material {preset:'oak'} mean the same surface. [preset, default colour, response overrides]
 */
export const MATERIAL_ALIASES = {
  oak: ['wood', '#b48a5a'], walnut: ['wood', '#5e3b25'], pine: ['wood', '#d9b27c'], birch: ['wood', '#e2c9a0'],
  bark: ['wood', '#69503b', { roughness: 0.9 }],
  steel: ['brushed_metal', '#a8abb0', { roughness: 0.3, metalness: 1 }], brushed_steel: ['brushed_metal', '#b4b7bb'],
  aluminium: ['brushed_metal', '#c9ccd0', { roughness: 0.4 }],
  brass: ['brushed_metal', '#c9a24a', { roughness: 0.25, metalness: 1 }],
  copper: ['brushed_metal', '#c47a52', { roughness: 0.25, metalness: 1 }],
  glossy_plastic: ['plastic', '#d8d8d8', { roughness: 0.12, clearcoat: 0.5, clearcoat_roughness: 0.05 }],
  marble: ['ceramic', '#e8e6e1'],
  leaf: ['plastic', '#52703d', { roughness: 0.5 }], moss: ['fabric', '#596344'], grass: ['fabric', '#68794a', { roughness: 0.8 }],
  soil: ['sand', '#66503c', { roughness: 1 }], snow: ['sand', '#eef1f3', { roughness: 0.85 }], foam: ['fabric', '#f5f5f2'],
  light: ['emissive', '#fff1dc'], smoke: ['glass', '#ffffff', { opacity: 0.12 }], fog: ['glass', '#ffffff', { opacity: 0.08 }],
};

/** preset or sand3d name -> {preset (one of MATERIAL_PRESETS), color (default or undefined), ...response} | null */
export function presetSpec(name) {
  if (MATERIAL_PRESETS[name]) return { preset: name, ...MATERIAL_PRESETS[name] };
  const a = MATERIAL_ALIASES[name];
  return a ? { preset: a[0], ...MATERIAL_PRESETS[a[0]], color: a[1], ...(a[2] || {}) } : null;
}

const PHYS_PROPS = { clearcoat: 'clearcoat', clearcoat_roughness: 'clearcoatRoughness', sheen: 'sheen', sheen_roughness: 'sheenRoughness',
                     transmission: 'transmission', ior: 'ior', thickness: 'thickness', iridescence: 'iridescence' };

/** a new material for a preset / sand3d name (unknown: plastic) or a response object, in `color` or the preset's */
export function presetMaterial(THREE, spec = 'plastic', color = null) {
  const named = typeof spec === 'string';
  const p = named ? (presetSpec(spec) || presetSpec('plastic')) : (spec || {});
  const phys = Object.keys(PHYS_PROPS).some(k => p[k]);
  const m = phys ? new THREE.MeshPhysicalMaterial() : new THREE.MeshStandardMaterial();
  m.color.set(color || p.color || (p.preset === 'chrome' ? '#d8dde3' : p.preset === 'rubber' ? '#1c1c1e' : '#b8bcc4'));
  m.roughness = p.roughness ?? 0.5;
  m.metalness = p.metalness ?? 0;
  if (p.emissive) { m.emissive.copy(p.emissive === 'self' ? m.color : new THREE.Color(p.emissive)); m.emissiveIntensity = p.emissive_intensity ?? 1; }
  if (p.opacity !== undefined && p.opacity < 1) { m.transparent = true; m.opacity = p.opacity; m.depthWrite = false; }
  if (phys) for (const [k, prop] of Object.entries(PHYS_PROPS)) if (p[k] !== undefined) m[prop] = p[k];
  m.userData.rtMat = named ? spec : 'custom';
  m.name = named ? spec : 'custom';
  return m;
}

/**
 * 0.9.1 materials made by build_model's sand3d backend (glTF extras `s3d` = {kind, set: what the program changed},
 * written by sand3d_runner.py) become the stage's material of that name, so a sand3d 'oak' or 'car_paint' looks like
 * the kit's. A colour, roughness, metallic, opacity or emission the program set stays; without one the kit's default
 * for that name applies. Other files' materials are untouched. Mutates `root`; returns how many changed.
 */
export function adoptSand3dMaterials(THREE, root) {
  const done = new Map();
  let n = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const list = Array.isArray(o.material) ? o.material : [o.material];
    const out = list.map((m) => {
      if (done.has(m)) return done.get(m);
      const tag = m.userData?.s3d, spec = tag && presetSpec(tag.kind);
      if (!spec || m.userData.rtMat) { done.set(m, m); return m; }
      const set = new Set(tag.set || []), r = { ...spec };
      if (set.has('roughness')) r.roughness = m.roughness;
      if (set.has('metallic')) r.metalness = m.metalness;
      if (set.has('opacity')) r.opacity = m.opacity;
      if (set.has('emission')) { r.emissive = 'self'; r.emissive_intensity = m.emissiveIntensity; }
      // glTF colours are linear; the stage may run without colour management (then getHexString does not convert), and
      // kit colours are sRGB hex. No colour given: the same default the kit uses for this name
      const c = m.color.clone();
      if (!THREE.ColorManagement?.enabled) c.convertLinearToSRGB();
      const nm = presetMaterial(THREE, r, set.has('color') ? '#' + c.getHexString() : null);
      nm.name = m.name; nm.userData = { ...m.userData, rtMat: tag.kind };
      if (m.vertexColors) nm.vertexColors = true;
      nm.side = m.side;
      done.set(m, nm); n++;
      return nm;
    });
    o.material = Array.isArray(o.material) ? out : out[0];
  });
  return n;
}

const num = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const PHYS = { clearcoat: [0, 1], clearcoat_roughness: [0, 1], sheen: [0, 1], sheen_roughness: [0, 1], transmission: [0, 1],
               ior: [1, 2.333], thickness: [0, 10], iridescence: [0, 1] };
const MAP_KEYS = ['color', 'normal', 'roughness', 'ao', 'metalness'];

/**
 * Three.js JSON round trip (0.8.6): Material.toJSON writes `attenuationDistance` = Infinity (the default: no absorption),
 * JSON text turns it into null, and MaterialLoader copies that null onto the material. The shader gets 0 and its
 * volumeAttenuation computes -log(1) / 0 = NaN, so transmissive glass (clear_glass in code models, imported glass)
 * renders white or black. Drop non-positive / non-finite values so the loader keeps the default. Call it on every
 * Object3D.toJSON document before saving it and before ObjectLoader parses one; mutates and returns `json`.
 */
export function jsonSafeMaterials(json) {
  for (const m of (json && Array.isArray(json.materials)) ? json.materials : []) {
    if (m && 'attenuationDistance' in m && !(Number.isFinite(m.attenuationDistance) && m.attenuationDistance > 0)) {
      delete m.attenuationDistance;
    }
  }
  return json;
}

/** preset name | object | null -> normalized material (null = none) */
export function normalizeMaterial(m) {
  if (m == null || m === '' || m === false || m === 'none') return null;
  if (typeof m === 'string') m = { preset: m };
  if (typeof m !== 'object') return null;
  if (!MATERIAL_PRESETS[m.preset] && MATERIAL_ALIASES[m.preset]) {  // 0.9.1 sand3d's names; the object keeps its colour
    const { color, ...resp } = presetSpec(m.preset);
    m = { ...resp, ...m, preset: resp.preset };
  }
  const P = MATERIAL_PRESETS[m.preset] || {};
  const out = {
    preset: MATERIAL_PRESETS[m.preset] ? m.preset : 'custom',
    roughness: num(m.roughness, 0, 1, P.roughness ?? 0.5),
    metalness: num(m.metalness, 0, 1, P.metalness ?? 0),
  };
  const em = m.emissive !== undefined ? m.emissive : P.emissive;
  if (em) { out.emissive = em; out.emissive_intensity = num(m.emissive_intensity, 0, 20, P.emissive_intensity ?? 1); }
  const op = m.opacity !== undefined ? m.opacity : P.opacity;
  if (op !== undefined && op < 1) out.opacity = num(op, 0.02, 1, 1);
  const rf = m.reflect !== undefined ? m.reflect : P.reflect;
  if (rf) {
    const r = typeof rf === 'object' ? rf : {};
    out.reflect = { strength: num(r.strength, 0, 1, P.reflect?.strength ?? 0.4), blur: num(r.blur, 0, 1, P.reflect?.blur ?? 0.2) };
  }
  // 0.8.6 physical response
  for (const [k, [lo, hi]] of Object.entries(PHYS)) {
    const v = m[k] !== undefined ? m[k] : P[k];
    if (v !== undefined && v !== null && Number(v) !== 0) out[k] = num(v, lo, hi, 0);
  }
  if (out.sheen && (m.sheen_color || P.sheen_color)) out.sheen_color = String(m.sheen_color || P.sheen_color);
  // 0.8.6 texture maps (paths relative to input/, from the asset library); the request's `texture` query is resolved
  // to `maps` by the app before this runs
  if (m.maps && typeof m.maps === 'object') {
    const maps = {};
    for (const k of MAP_KEYS) if (typeof m.maps[k] === 'string' && m.maps[k]) maps[k] = m.maps[k];
    if (!maps.roughness && typeof m.maps.arm === 'string' && !maps.ao) { maps.arm = m.maps.arm; }
    if (Object.keys(maps).length) {
      out.maps = maps;
      out.tile = num(m.tile, 0.02, 200, 2);
      out.triplanar = m.triplanar !== false;
      out.normal_scale = num(m.normal_scale, 0, 4, 1);
      out.ao_strength = num(m.ao_strength, 0, 1, 0.6);
      if (!out.triplanar) out.uv_repeat = num(m.uv_repeat, 0.01, 100, 1);
      if (m.keep_color) out.keep_color = true;
      if (m.texture) out.texture = String(m.texture);
      if (m.texture_id) out.texture_id = String(m.texture_id);
    }
  }
  return out;
}

function eachStdMaterial(root, fn) {
  root?.traverse?.((o) => {
    if (o.userData?.rtShaderOnly || o.isLine || o.isPoints) return;
    // pass modes (color / mask / depth ...) swap o.material for a shared pass material and keep the shaded one
    // in _savedOriginalMaterial (scene_manager applyPassMode), which they put back later: edit that one
    const src = o._savedOriginalMaterial || o.material;
    if (!src) return;
    const arr = Array.isArray(src);
    const mats = arr ? src : [src];
    mats.forEach((m, i) => { if (m && (m.isMeshStandardMaterial || m.isMeshPhysicalMaterial)) fn(m, o, arr ? i : -1); });
  });
}

// ------------------------------------------------------------------------------------------------ textures
const _texCache = new Map();
const _pending = new Set();
/** resolves when every library texture requested so far has loaded (offline renders wait for it) */
export function texturesReady() { return Promise.all([..._pending]).then(() => undefined, () => undefined); }

function texUrl(path) { return /^(https?:|data:|\/)/.test(path) ? path : `/rt_3d_vp/serve_3d?file=${encodeURIComponent(path)}`; }

function loadTex(THREE, path, color) {
  const key = path + (color ? '|c' : '');
  if (_texCache.has(key)) return _texCache.get(key);
  const tex = new THREE.TextureLoader().load(texUrl(path), () => { _pending.delete(p); }, undefined, () => { _pending.delete(p); });
  let p = null;
  p = new Promise((res) => { const t0 = Date.now(); const wait = () => (tex.image && tex.image.complete !== false && tex.image.width) || Date.now() - t0 > 30000 ? res() : setTimeout(wait, 50); wait(); });
  _pending.add(p);
  p.then(() => _pending.delete(p));
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  // colour maps stay raw like every other texture on the stage (legacy viewport); the final-quality colour workflow
  // (render_quality.linearizeScene) switches them to sRGB decoding for the render, triplanar ones included
  void color;
  _texCache.set(key, tex);
  return tex;
}

const TP_VERT_PARS = 'varying vec3 vRtTpPos;\nvarying vec3 vRtTpNrm;\n';
const TP_FRAG_PARS = `varying vec3 vRtTpPos;
varying vec3 vRtTpNrm;
uniform float rtTpScale; uniform float rtTpNormalScale; uniform float rtTpAO;
uniform sampler2D rtTpColor; uniform sampler2D rtTpNormal; uniform sampler2D rtTpRough; uniform sampler2D rtTpOcc;
vec3 rtTpW() { vec3 w = pow(abs(normalize(vRtTpNrm)), vec3(4.0)); return w / (w.x + w.y + w.z); }
vec4 rtTp(sampler2D t) { vec3 w = rtTpW(); vec3 p = vRtTpPos / rtTpScale;
  return texture2D(t, p.zy) * w.x + texture2D(t, p.xz) * w.y + texture2D(t, p.xy) * w.z; }
`;

function triplanarCompile(flags) {
  return (shader) => {
    const u = shader.uniforms;
    Object.assign(u, flags.uniforms);
    shader.vertexShader = TP_VERT_PARS + shader.vertexShader.replace('#include <project_vertex>',
      '#include <project_vertex>\n  vRtTpPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\n  vRtTpNrm = normalize(mat3(modelMatrix) * objectNormal);');
    let fs = TP_FRAG_PARS + shader.fragmentShader;
    if (flags.color) fs = fs.replace('#include <map_fragment>', '#include <map_fragment>\n  diffuseColor *= rtTp(rtTpColor);');
    if (flags.ao) fs = fs.replace('#include <map_fragment>', '#include <map_fragment>\n  diffuseColor.rgb *= mix(1.0, rtTp(rtTpOcc).r, rtTpAO);');
    if (flags.rough) fs = fs.replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n  roughnessFactor *= rtTp(rtTpRough).g;');
    if (flags.normal) {
      fs = fs.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  {
    vec3 nW = normalize(vRtTpNrm); vec3 w = rtTpW(); vec3 p = vRtTpPos / rtTpScale;
    vec3 tx = texture2D(rtTpNormal, p.zy).xyz * 2.0 - 1.0; vec3 ty = texture2D(rtTpNormal, p.xz).xyz * 2.0 - 1.0;
    vec3 tz = texture2D(rtTpNormal, p.xy).xyz * 2.0 - 1.0;
    tx.xy *= rtTpNormalScale; ty.xy *= rtTpNormalScale; tz.xy *= rtTpNormalScale;
    tx = vec3(tx.xy + nW.zy, abs(tx.z) * nW.x); ty = vec3(ty.xy + nW.xz, abs(ty.z) * nW.y); tz = vec3(tz.xy + nW.xy, abs(tz.z) * nW.z);
    vec3 wn = normalize(tx.zyx * w.x + ty.xzy * w.y + tz.xyz * w.z);
    normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
  }`);
    }
    shader.fragmentShader = fs;
  };
}

function setMaps(THREE, mat, n, o) {
  const maps = n && n.maps;
  // restore what the material had before any library maps
  if (o.maps === undefined) o.maps = { map: mat.map, normalMap: mat.normalMap, roughnessMap: mat.roughnessMap, aoMap: mat.aoMap, metalnessMap: mat.metalnessMap, color: mat.color.clone() };
  mat.map = o.maps.map; mat.normalMap = o.maps.normalMap; mat.roughnessMap = o.maps.roughnessMap; mat.aoMap = o.maps.aoMap; mat.metalnessMap = o.maps.metalnessMap;
  if (mat.userData.rtTp) { mat.onBeforeCompile = mat.userData.rtTp.prev || (() => {}); delete mat.customProgramCacheKey; delete mat.userData.rtTp; }
  if (!maps) { mat.color.copy(o.maps.color); return; }
  if (!n.keep_color) mat.color.setRGB(1, 1, 1); else mat.color.copy(o.maps.color);
  const tex = (k) => maps[k] ? loadTex(THREE, maps[k], k === 'color') : null;
  const color = tex('color'), normal = tex('normal'), rough = tex('roughness') || (maps.arm ? loadTex(THREE, maps.arm, false) : null);
  const ao = tex('ao') || (maps.arm ? loadTex(THREE, maps.arm, false) : null);
  if (n.triplanar) {
    const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); white.needsUpdate = true;
    // one set of uniform objects per material, updated in place: when the program cache key is unchanged
    // (same map kinds) three.js reuses the compiled program and the uniforms bound at its first compile without
    // calling onBeforeCompile again, so fresh uniform objects would never reach the shader (texture swaps ignored)
    const U = mat.userData.rtTpU || (mat.userData.rtTpU = { rtTpScale: { value: 1 }, rtTpNormalScale: { value: 1 }, rtTpAO: { value: 1 },
      rtTpColor: { value: null }, rtTpNormal: { value: null }, rtTpRough: { value: null }, rtTpOcc: { value: null } });
    U.rtTpScale.value = n.tile; U.rtTpNormalScale.value = n.normal_scale; U.rtTpAO.value = n.ao_strength;
    U.rtTpColor.value = color || white; U.rtTpNormal.value = normal || white; U.rtTpRough.value = rough || white; U.rtTpOcc.value = ao || white;
    const flags = { color: !!color, normal: !!normal, rough: !!rough, ao: !!ao, uniforms: U };
    // the model's own UV colour map (e.g. a Kenney colormap atlas) would tint the library texture; drop it
    // unless keep_color asks to keep the original look (setMaps restores it from o.maps on the next call)
    if (color && !n.keep_color) mat.map = null;
    const key = `rtTp${+flags.color}${+flags.normal}${+flags.rough}${+flags.ao}`;
    mat.userData.rtTp = { prev: mat.onBeforeCompile, flags };
    mat.onBeforeCompile = triplanarCompile(flags);
    mat.customProgramCacheKey = () => key;
  } else {
    // UV mode (models with their own UVs): uv_repeat tiles the texture over the UV square
    for (const t of [color, normal, rough, ao]) if (t) t.repeat.set(n.uv_repeat, n.uv_repeat);
    if (color) mat.map = color;
    if (normal) { mat.normalMap = normal; mat.normalScale.set(n.normal_scale, n.normal_scale); }
    if (rough) mat.roughnessMap = rough;
    if (ao) { mat.aoMap = ao; mat.aoMapIntensity = n.ao_strength; }
    if (maps.metalness) mat.metalnessMap = loadTex(THREE, maps.metalness, false);
  }
}

/** Swap one shaded material on obj: in the live slot while it shows that material, and in the copy the pass
 *  modes restore (_savedOriginalMaterial), so the next pass switch does not bring the old material back. */
function replaceMaterial(obj, index, oldMat, newMat) {
  for (const key of ['material', '_savedOriginalMaterial']) {
    const cur = obj[key];
    if (!cur) continue;
    if (Array.isArray(cur)) { if (index >= 0 && cur[index] === oldMat) cur[index] = newMat; }
    else if (cur === oldMat) obj[key] = newMat;
  }
}

function toPhysical(THREE, mat, obj, index) {
  if (mat.isMeshPhysicalMaterial) return mat;
  const phys = new THREE.MeshPhysicalMaterial();
  THREE.MeshStandardMaterial.prototype.copy.call(phys, mat);
  phys.defines = { STANDARD: '', PHYSICAL: '' };
  phys.userData = { ...mat.userData, rtvpStd: mat };
  replaceMaterial(obj, index, mat, phys);
  return phys;
}

function fromPhysical(mat, obj, index) {
  const std = mat.userData?.rtvpStd;
  if (!std) return mat;
  replaceMaterial(obj, index, mat, std);
  mat.dispose();
  return std;
}

/** Apply (or with m=null restore) a material on an object record {mesh, data}. */
export function applyMaterial(THREE, rec, m) {
  const mesh = rec && rec.mesh;
  if (!mesh) return;
  const n = normalizeMaterial(m);
  const wantPhys = !!n && Object.keys(PHYS).some(k => n[k]);
  eachStdMaterial(mesh, (mat0, obj, index) => {
    let mat = mat0;
    if (wantPhys) mat = toPhysical(THREE, mat, obj, index);
    else if (mat.userData?.rtvpStd) mat = fromPhysical(mat, obj, index);
    if (!mat.userData.rtvpOrig) {
      mat.userData.rtvpOrig = { roughness: mat.roughness, metalness: mat.metalness, emissive: mat.emissive ? mat.emissive.getHex() : 0,
                                emissiveIntensity: mat.emissiveIntensity, opacity: mat.opacity, transparent: mat.transparent,
                                depthWrite: mat.depthWrite };
    }
    const o = mat.userData.rtvpOrig;
    if (!n) {
      mat.roughness = o.roughness; mat.metalness = o.metalness; mat.emissive?.setHex(o.emissive);
      mat.emissiveIntensity = o.emissiveIntensity; mat.opacity = o.opacity; mat.transparent = o.transparent; mat.depthWrite = o.depthWrite;
    } else {
      mat.roughness = n.roughness; mat.metalness = n.metalness;
      if (n.emissive && mat.emissive) {
        if (n.emissive === 'self') mat.emissive.copy(mat.color); else mat.emissive.set(n.emissive);
        mat.emissiveIntensity = n.emissive_intensity;
      } else if (mat.emissive) { mat.emissive.setHex(o.emissive); mat.emissiveIntensity = o.emissiveIntensity; }
      const op = n.opacity !== undefined ? n.opacity : o.opacity;
      mat.opacity = op; mat.transparent = op < 1 ? true : o.transparent; mat.depthWrite = op < 1 ? false : o.depthWrite;
      if (mat.isMeshPhysicalMaterial) {
        mat.clearcoat = n.clearcoat || 0; mat.clearcoatRoughness = n.clearcoat_roughness ?? 0;
        mat.sheen = n.sheen || 0; mat.sheenRoughness = n.sheen_roughness ?? 1;
        if (n.sheen_color) mat.sheenColor.set(n.sheen_color); else mat.sheenColor.setHex(0xffffff);
        mat.transmission = n.transmission || 0; mat.ior = n.ior || 1.5; mat.thickness = n.thickness || 0;
        mat.iridescence = n.iridescence || 0;
      }
    }
    setMaps(THREE, mat, n, o);
    mat.needsUpdate = true;
  });
  setReflection(THREE, rec, n && n.reflect ? n.reflect : null);
}

// ------------------------------------------------------------------------------------------------ planar reflection
function makeReflector(THREE, width, depth, cfg) {
  const geo = new THREE.PlaneGeometry(width, depth);
  const rt = new THREE.WebGLRenderTarget(512, 512, { type: THREE.HalfFloatType, samples: 4 });
  const textureMatrix = new THREE.Matrix4();
  const mat = new THREE.ShaderMaterial({
    name: 'RTReflector',
    uniforms: { tDiffuse: { value: rt.texture }, textureMatrix: { value: textureMatrix },
                strength: { value: cfg.strength }, blur: { value: cfg.blur } },
    vertexShader: `uniform mat4 textureMatrix; varying vec4 vUv;
      #include <common>
      #include <logdepthbuf_pars_vertex>
      void main() { vUv = textureMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `uniform sampler2D tDiffuse; uniform float strength; uniform float blur; varying vec4 vUv;
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        vec2 uv = vUv.xy / vUv.w; vec4 c = vec4(0.0); float b = blur * 0.012; float w = 0.0;
        for (int x = -2; x <= 2; x++) for (int y = -2; y <= 2; y++) {
          float k = exp(-float(x * x + y * y) / 4.0); c += texture2D(tDiffuse, uv + vec2(float(x), float(y)) * b) * k; w += k; }
        c /= w;
        gl_FragColor = vec4(c.rgb, strength);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'RTReflection';
  mesh.rotation.x = -Math.PI / 2;
  mesh.renderOrder = 2;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.raycast = () => {};
  mesh.userData.rtShaderOnly = true;
  mesh.userData.rtReflector = { rt, textureMatrix };
  const plane = new THREE.Plane(), normal = new THREE.Vector3(), wp = new THREE.Vector3(), cp = new THREE.Vector3();
  const rot = new THREE.Matrix4(), look = new THREE.Vector3(), view = new THREE.Vector3(), target = new THREE.Vector3();
  const clip = new THREE.Vector4(), q = new THREE.Vector4(), vcam = new THREE.PerspectiveCamera(), size = new THREE.Vector2();
  mesh.onBeforeRender = (renderer, scene, camera) => {
    if (!camera.isPerspectiveCamera) return;
    wp.setFromMatrixPosition(mesh.matrixWorld);
    cp.setFromMatrixPosition(camera.matrixWorld);
    rot.extractRotation(mesh.matrixWorld);
    normal.set(0, 0, 1).applyMatrix4(rot);
    view.subVectors(wp, cp);
    if (view.dot(normal) > 0) return;  // seen from below
    view.reflect(normal).negate().add(wp);
    rot.extractRotation(camera.matrixWorld);
    look.set(0, 0, -1).applyMatrix4(rot).add(cp);
    target.subVectors(wp, look).reflect(normal).negate().add(wp);
    vcam.position.copy(view);
    vcam.up.set(0, 1, 0).applyMatrix4(rot).reflect(normal);
    vcam.lookAt(target);
    vcam.near = camera.near; vcam.far = camera.far;
    vcam.updateMatrixWorld();
    vcam.projectionMatrix.copy(camera.projectionMatrix);
    textureMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    textureMatrix.multiply(vcam.projectionMatrix).multiply(vcam.matrixWorldInverse).multiply(mesh.matrixWorld);
    plane.setFromNormalAndCoplanarPoint(normal, wp).applyMatrix4(vcam.matrixWorldInverse);
    clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    const e = vcam.projectionMatrix.elements;
    q.set((Math.sign(clip.x) + e[8]) / e[0], (Math.sign(clip.y) + e[9]) / e[5], -1.0, (1.0 + e[10]) / e[14]);
    clip.multiplyScalar(2.0 / clip.dot(q));
    e[2] = clip.x; e[6] = clip.y; e[10] = clip.z + 1.0; e[14] = clip.w;
    vcam.projectionMatrixInverse.copy(vcam.projectionMatrix).invert();
    // half the resolution of what is being rendered now (offline SSAA targets included)
    const cur = renderer.getRenderTarget();
    if (cur) size.set(cur.width, cur.height); else renderer.getDrawingBufferSize(size);
    const rw = Math.max(64, Math.round(size.x / 2)), rh = Math.max(64, Math.round(size.y / 2));
    if (rt.width !== rw || rt.height !== rh) rt.setSize(rw, rh);
    // hide the reflecting object itself (with this layer): the mirror camera sits under the surface, and a
    // double-sided floor seen from below would otherwise cover everything it should reflect
    const host = mesh.parent || mesh, hostVis = host.visible;
    host.visible = false;
    const xr = renderer.xr.enabled, sh = renderer.shadowMap.autoUpdate;
    renderer.xr.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.setRenderTarget(rt);
    renderer.state.buffers.depth.setMask(true);
    renderer.clear();
    renderer.render(scene, vcam);
    renderer.xr.enabled = xr;
    renderer.shadowMap.autoUpdate = sh;
    renderer.setRenderTarget(cur);
    host.visible = hostVis;
  };
  return mesh;
}

/** Add / update / remove the reflection layer of an object record (cfg null removes it). */
export function setReflection(THREE, rec, cfg) {
  const root = rec && rec.mesh;
  if (!root || !THREE) return;
  // 0.8.7: the planar reflector is a WebGL ShaderMaterial (WebGPU pages: three's ReflectorNode would be the port)
  if (cfg && typeof window !== 'undefined' && window.RT_VP_RENDERER === 'webgpu') {
    console.warn('[RT 3D VP Studio] reflective floor is not available on the WebGPU renderer yet');
    return;
  }
  let layer = null;
  root.traverse((o) => { if (o.userData?.rtReflector) layer = o; });
  if (!cfg) {
    if (layer) {
      layer.parent?.remove(layer);
      layer.userData.rtReflector.rt.dispose();
      layer.geometry.dispose();
      layer.material.dispose();
    }
    return;
  }
  if (layer) {
    layer.material.uniforms.strength.value = cfg.strength;
    layer.material.uniforms.blur.value = cfg.blur;
    return;
  }
  // top surface of the object, in its own space (floors / platforms / tables)
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  root.traverse((o) => {
    if (!o.isMesh || o.userData?.rtReflector || !o.geometry) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    const b = o.geometry.boundingBox.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    box.union(b);
  });
  if (box.isEmpty()) return;
  const sz = box.getSize(new THREE.Vector3());
  const layerMesh = makeReflector(THREE, Math.max(0.01, sz.x), Math.max(0.01, sz.z), cfg);
  layerMesh.position.set((box.min.x + box.max.x) / 2, box.max.y + 0.002, (box.min.z + box.max.z) / 2);
  root.add(layerMesh);
}
