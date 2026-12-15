/* RT 3D VP Studio — scene environment: background, sky, environment light, fog (0.8.2).
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 *
 * Stored in the scene document as `environment` (both hosts, saved with the project / node). Absent = the legacy studio
 * look (dark backdrop 0x0e1117 + FogExp2 0.012), so existing scenes render exactly as before.
 *
 *   environment = {
 *     background: "studio" | "color" | "sky" | "image",
 *     color: "#rrggbb",                                   // background "color"
 *     sky: { preset: "day"|"dusk"|"overcast"|"night", elevation: deg, azimuth: deg, sun_from_light: true },
 *     image: "<asset name>",                              // background "image": equirectangular JPG / PNG in input/
 *     lighting: 0..3,                                     // environment light on PBR materials (sky / image); 0 = none
 *     fog: { mode: "studio"|"none"|"exp2"|"linear", color: "auto"|"#rrggbb", density, near, far,
 *            height: { base: y, top: y|"auto", top_amount: 0..1 } | null }  // 0.8.8: fog x1 at/below base -> x top_amount
 *                                                       // at top ("auto" = the highest fogged geometry; never below base)
 *   }
 * The sky is a procedural equirectangular texture (gradient + sun), used as the visible background, as PMREM
 * environment light and by the path tracer. Data passes (color / depth / normal / mask) clear background and fog
 * themselves, so they never see it.
 */

export const STUDIO_BG = 0x0e1117;
export const SKY_PRESETS = {
  day: { label: '白天', zenith: [0.20, 0.42, 0.80], horizon: [0.72, 0.82, 0.92], ground: [0.30, 0.27, 0.23], sun: [1.0, 0.96, 0.88], elevation: 50, glow: 0.25 },
  dusk: { label: '黄昏', zenith: [0.16, 0.20, 0.42], horizon: [0.98, 0.56, 0.30], ground: [0.20, 0.15, 0.13], sun: [1.0, 0.62, 0.32], elevation: 6, glow: 0.7 },
  overcast: { label: '阴天', zenith: [0.55, 0.58, 0.62], horizon: [0.74, 0.76, 0.78], ground: [0.32, 0.31, 0.30], sun: [0.9, 0.9, 0.9], elevation: 40, glow: 0.05 },
  night: { label: '夜晚', zenith: [0.01, 0.015, 0.04], horizon: [0.05, 0.07, 0.12], ground: [0.02, 0.02, 0.025], sun: [0.75, 0.8, 1.0], elevation: 35, glow: 0.15 },
};
// 0.8.8: preset fog thins with height: full at the horizon (y 0), a fifth at the highest fogged geometry
const PRESET_FOG_HEIGHT = { base: 0, top: 'auto', top_amount: 0.2 };
/** one-click presets for the toolbar / agents (fill the whole environment) */
export const ENV_PRESETS = {
  studio: null,
  day: { background: 'sky', sky: { preset: 'day', sun_from_light: true }, lighting: 1.0, fog: { mode: 'exp2', color: 'auto', density: 0.004, height: PRESET_FOG_HEIGHT } },
  dusk: { background: 'sky', sky: { preset: 'dusk', sun_from_light: false }, lighting: 0.8, fog: { mode: 'exp2', color: 'auto', density: 0.006, height: PRESET_FOG_HEIGHT } },
  overcast: { background: 'sky', sky: { preset: 'overcast', sun_from_light: false }, lighting: 1.2, fog: { mode: 'exp2', color: 'auto', density: 0.01, height: PRESET_FOG_HEIGHT } },
  night: { background: 'sky', sky: { preset: 'night', sun_from_light: false }, lighting: 0.3, fog: { mode: 'exp2', color: 'auto', density: 0.01, height: PRESET_FOG_HEIGHT } },
};
export const ENV_PRESET_LABELS = { studio: '工作室（默认）', day: '白天', dusk: '黄昏', overcast: '阴天', night: '夜晚', custom: '自定义' };

const num = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

const isFloatTex = (THREE, t) => !!t && (t.type === THREE.FloatType || t.type === THREE.HalfFloatType);

// 0.8.8 height fog (WebGL; three_compat.js item 6): the fog amount by the world height of each surface point (not
// along the view ray), linear between base and top. top: a world y, never below base, or "auto" (default).
function fogHeight(h) {
  if (!h || typeof h !== 'object') return null;
  const base = num(h.base, -1e5, 1e5, 0);
  return { base, top: num(h.top, base, 2e5, 'auto'), top_amount: num(h.top_amount, 0, 1, 0.1) };
}

/** Highest world y of the visible meshes the fog reaches (material.fog on): height fog top "auto". Editor helpers
 *  (gizmos, sky meshes) render without fog and do not count. -Infinity when there is none. */
export function fogTopY(THREE, root, box = new THREE.Box3()) {
  let top = -Infinity;
  root.traverseVisible((o) => {
    if (!o.isMesh || ![].concat(o.material).some(m => m && m.fog)) return;
    // shortcut: instanced / batched boxes are measured once; recompute them if instances move far after that
    if ((o.isInstancedMesh || o.isBatchedMesh) && !o.boundingBox) o.computeBoundingBox();
    const bb = o.isInstancedMesh || o.isBatchedMesh ? o.boundingBox : (o.geometry.boundingBox || (o.geometry.computeBoundingBox(), o.geometry.boundingBox));
    if (!bb || bb.isEmpty()) return;
    top = Math.max(top, box.copy(bb).applyMatrix4(o.matrixWorld).max.y);
  });
  return top;
}

export function normalizeEnvironment(env) {
  if (!env || typeof env !== 'object') return null;
  const bg = ['studio', 'color', 'sky', 'image'].includes(env.background) ? env.background : 'studio';
  const sky = env.sky && typeof env.sky === 'object' ? env.sky : {};
  const preset = SKY_PRESETS[sky.preset] ? sky.preset : 'day';
  const fog = env.fog && typeof env.fog === 'object' ? env.fog : {};
  const out = {
    background: bg,
    color: typeof env.color === 'string' ? env.color : '#87a8d0',
    sky: { preset, elevation: num(sky.elevation, -10, 90, SKY_PRESETS[preset].elevation), azimuth: num(sky.azimuth, -360, 360, 135),
           sun_from_light: sky.sun_from_light !== false },
    image: typeof env.image === 'string' ? env.image : '',
    // 0.8.3: equirectangular image used ONLY as environment light (the background stays as set), e.g. a
    // baked sky light; `lighting` scales it (an HDR range stored as an 8-bit image needs gains above 3)
    light_image: typeof env.light_image === 'string' ? env.light_image : '',
    // 0.8.3: gain of a sky / image background (an 8-bit image of an HDR sky is stored divided by this)
    background_intensity: num(env.background_intensity, 0, 100, 1),
    lighting: num(env.lighting, 0, 50, bg === 'sky' || bg === 'image' || env.light_image ? 1 : 0),
    fog: { mode: ['studio', 'none', 'exp2', 'linear'].includes(fog.mode) ? fog.mode : 'studio',
           color: typeof fog.color === 'string' ? fog.color : 'auto',
           density: num(fog.density, 0, 0.2, 0.006), near: num(fog.near, 0, 1e5, 20), far: num(fog.far, 0, 1e6, 300),
           height: fogHeight(fog.height) },
  };
  return out;
}

export function matchEnvPreset(env) {
  const n = normalizeEnvironment(env);
  if (!n) return 'studio';
  for (const k of ['day', 'dusk', 'overcast', 'night']) {
    const p = normalizeEnvironment(ENV_PRESETS[k]);
    if (JSON.stringify({ ...p, sky: { ...p.sky, elevation: 0, azimuth: 0 } }) === JSON.stringify({ ...n, sky: { ...n.sky, elevation: 0, azimuth: 0 } })) return k;
  }
  return 'custom';
}

/** Sun direction (unit vector towards the sun) from the first visible directional light, else from elevation/azimuth. */
export function sunDirection(THREE, scene, sky) {
  if (sky.sun_from_light) {
    let d = null;
    scene.traverse((o) => {
      if (d || !o.isDirectionalLight || !o.visible) return;
      const tp = new THREE.Vector3();
      (o.target || { getWorldPosition: (v) => v.set(0, 0, 0) }).getWorldPosition(tp);
      o.updateMatrixWorld?.(true);
      d = new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).sub(tp);
      if (d.lengthSq() < 1e-9) d = null;
    });
    if (d) return d.normalize();
  }
  const el = sky.elevation * Math.PI / 180, az = sky.azimuth * Math.PI / 180;
  return new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
}

/** Procedural equirectangular sky (sRGB, 8-bit): gradient zenith -> horizon -> ground, sun disc + glow. Deterministic. */
export function skyTexture(THREE, sky, sun, w = 1024, h = 512) {
  const P = SKY_PRESETS[sky.preset] || SKY_PRESETS.day;
  const data = new Uint8Array(w * h * 4);
  const lerp = (a, b, t) => a + (b - a) * t;
  const enc = (x) => Math.max(0, Math.min(255, Math.round(255 * Math.pow(Math.max(0, Math.min(1, x)), 1 / 2.2))));
  for (let j = 0; j < h; j++) {
    // DataTexture with flipY false: row 0 is v = 0, and three's equirect lookup puts v = 0 at the nadir
    // (v = asin(dir.y) / pi + 0.5), so row 0 = straight down, last row = zenith. Filling it top-first painted the
    // ground colour overhead: a brown sky, and water / glossy floors reflecting it black from above.
    const theta = ((j + 0.5) / h - 0.5) * Math.PI;  // -pi/2 (down) .. +pi/2 (up); row 0 = bottom
    const y = Math.sin(theta), cy = Math.cos(theta);
    for (let i = 0; i < w; i++) {
      const phi = ((i + 0.5) / w) * 2 * Math.PI - Math.PI;
      const vx = cy * Math.sin(phi), vz = cy * Math.cos(phi);
      let r, g, b;
      if (y >= 0) { const t = Math.pow(y, 0.55); r = lerp(P.horizon[0], P.zenith[0], t); g = lerp(P.horizon[1], P.zenith[1], t); b = lerp(P.horizon[2], P.zenith[2], t); }
      else { const t = Math.min(1, Math.pow(-y * 4, 0.6)); r = lerp(P.horizon[0], P.ground[0], t); g = lerp(P.horizon[1], P.ground[1], t); b = lerp(P.horizon[2], P.ground[2], t); }
      const sd = Math.max(0, vx * sun.x + y * sun.y + vz * sun.z);
      const disc = sd > 0.9994 ? 1 : 0;
      const k = disc * 2.0 + P.glow * Math.pow(sd, 32) + 0.35 * P.glow * Math.pow(sd, 4) * (y >= -0.02 ? 1 : 0);
      r += P.sun[0] * k; g += P.sun[1] * k; b += P.sun[2] * k;
      const o = (j * w + i) * 4;
      data[o] = enc(r); data[o + 1] = enc(g); data[o + 2] = enc(b); data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false;
  tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export function horizonColor(THREE, env) {
  const n = normalizeEnvironment(env);
  if (!n) return new THREE.Color(STUDIO_BG);
  if (n.background === 'sky') { const h = SKY_PRESETS[n.sky.preset].horizon; return new THREE.Color().setRGB(h[0], h[1], h[2], THREE.LinearSRGBColorSpace); }
  if (n.background === 'color') return new THREE.Color(n.color);
  return new THREE.Color(STUDIO_BG);
}

function disposeState(st) {
  try { st?.bg?.dispose?.(); } catch (e) {}
  try { st?.envRT?.dispose?.(); } catch (e) {}
}

/**
 * Apply `env` to a SceneManager-like `sm` ({scene, renderer}). `loadImage(name) -> Promise<Texture>` loads an asset
 * (background "image"). Stores the state in sm._rtEnv and scene.userData.rtvpEnv ({equirect, lighting}) for the path
 * tracer. Returns the normalized environment (null = studio default).
 */
export async function applyEnvironment(THREE, sm, env, loadImage = null) {
  const scene = sm.scene;
  const n = normalizeEnvironment(env);
  disposeState(sm._rtEnv);
  sm._rtEnv = { env: n };
  if ('backgroundIntensity' in scene) scene.backgroundIntensity = 1;
  scene.userData.rtvpEnv = null;
  scene.environment = null;
  if ('environmentIntensity' in scene) scene.environmentIntensity = 1;
  // 0.8.7: the studio fog is an editor look; standard three.js scenes (lighting "standard") get none, as in three.js
  const studioFog = () => (typeof window !== 'undefined' && window.RT_VP_LIGHTING_PROFILE === 'standard') ? null : new THREE.FogExp2(STUDIO_BG, 0.012);
  // shortcut: WebGL only (shader chunk patch); the WebGPU renderer's node fog ignores height — add a fogNode when a
  // WebGPU project needs it (scene.fogNode outlives scene.fog = null, so the data passes would have to clear it too)
  // via ShaderLib: shared by every THREE wrapper of the page (app.THREE / window.THREE are different objects)
  const fh = THREE.ShaderLib?.standard?.uniforms?.rtFogHeight?.value, h = n && n.fog.height;
  if (fh) Object.assign(fh, h ? { x: h.base, y: h.top === 'auto' ? h.base : h.top, z: h.top_amount, w: 1 } : { x: 0, y: 0, z: 0, w: 0 });
  // top "auto": measured before every render of this scene (after three updated the world matrices), so it follows
  // models that load, move or change; the prototype's no-op onBeforeRender comes back otherwise
  delete scene.onBeforeRender;
  if (fh && h && h.top === 'auto') {
    const box = new THREE.Box3();
    scene.onBeforeRender = () => { fh.y = Math.max(h.base, fogTopY(THREE, scene, box)); };
  }
  if (!n) {
    scene.background = new THREE.Color(STUDIO_BG);
    scene.fog = studioFog();
    return null;
  }
  let equirect = null;
  if (n.background === 'sky') {
    equirect = skyTexture(THREE, n.sky, sunDirection(THREE, scene, n.sky));
  } else if (n.background === 'image' && n.image && loadImage) {
    try {
      equirect = await loadImage(n.image);
      equirect.mapping = THREE.EquirectangularReflectionMapping;
      if (!isFloatTex(THREE, equirect)) equirect.colorSpace = THREE.SRGBColorSpace;  // .hdr stays linear
    } catch (e) { console.warn('[RT 3D VP Studio] environment image failed:', n.image, e); }
  }
  if (equirect) {
    scene.background = equirect;
    if ('backgroundIntensity' in scene) scene.backgroundIntensity = n.background_intensity;
    sm._rtEnv.bg = equirect;
    if (n.lighting > 0) {
      const pmrem = new THREE.PMREMGenerator(sm.renderer);
      const rt = pmrem.fromEquirectangular(equirect);
      pmrem.dispose();
      sm._rtEnv.envRT = rt;
      scene.environment = rt.texture;
      if ('environmentIntensity' in scene) scene.environmentIntensity = n.lighting;
    }
    scene.userData.rtvpEnv = { equirect, lighting: n.lighting, background: true };
  } else if (n.background === 'color') {
    scene.background = new THREE.Color(n.color);
  } else {
    scene.background = new THREE.Color(STUDIO_BG);
  }
  if (!equirect && n.light_image && loadImage && n.lighting > 0) {
    try {
      const li = await loadImage(n.light_image);
      li.mapping = THREE.EquirectangularReflectionMapping;
      if (!isFloatTex(THREE, li)) li.colorSpace = THREE.SRGBColorSpace;
      const pmrem = new THREE.PMREMGenerator(sm.renderer);
      const rt = pmrem.fromEquirectangular(li);
      pmrem.dispose();
      sm._rtEnv.bg = li;
      sm._rtEnv.envRT = rt;
      scene.environment = rt.texture;
      if ('environmentIntensity' in scene) scene.environmentIntensity = n.lighting;
      scene.userData.rtvpEnv = { equirect: li, lighting: n.lighting, background: false };
    } catch (e) { console.warn('[RT 3D VP Studio] environment light image failed:', n.light_image, e); }
  }
  const fogCol = n.fog.color === 'auto' ? horizonColor(THREE, n) : new THREE.Color(n.fog.color);
  if (n.fog.mode === 'studio') scene.fog = studioFog();
  else if (n.fog.mode === 'none') scene.fog = null;
  else if (n.fog.mode === 'linear') scene.fog = new THREE.Fog(fogCol, n.fog.near, n.fog.far);
  else scene.fog = new THREE.FogExp2(fogCol, n.fog.density);
  return n;
}
