/* RT 3D VP Studio — offline beauty-pass quality (M2). No side effects at import time
 * (ComfyUI also imports every web/js/*.js into its own page).
 *
 * Used by renderShotsOutPassesOffscreen() for the `shader` pass only, and only when the render request carries a
 * `quality` object — without it the Shots out output is byte-for-byte what it was. Data passes (color / depth /
 * normal / mask / pose) are never touched, so conditioning stays exact.
 *
 *   quality = {
 *     ssaa: 1..4,                         // render k× larger, exact k×k box downsample
 *     motion_blur: { samples, shutter },  // shutter: fraction of a frame (0.5 = 180° shutter), centred on the frame
 *     dof: { fstop, focus, samples },     // thin-lens accumulation; focus: metres | "auto" (camera target / focusDistance)
 *     highlight_rolloff: true,            // float accumulation + soft shoulder above `knee` instead of hard clipping
 *     knee: 0.8,
 *     sky: { intensity },                 // procedural sky image-based light for PBR materials (adds ambient light)
 *     color: { mode, exposure },          // U5a cinema colour: linear workflow + agx | aces | neutral tone map + sRGB;
 *                                         // exposure: EV number, or "auto" (default; metered once per shot)
 *     pathtrace: { samples, bounces, denoise }  // U5b: three-gpu-pathtracer final frames (implies `color`)
 *     post: { tone, saturation, bloom, vignette, grain, ... }   // 0.8.3: a look's `post` block (post_chain.js):
 *                                         // linear workflow, then the post chain (pmndrs postprocessing)
 *                                         // replaces the CPU tone map; color.exposure still applies before it
 *   }
 * color.mode "none" (0.8.3): linear workflow + sRGB transfer, no tone curve (the post chain's tone: "NONE").
 *     ao: true | {radius, intensity, falloff, samples}   // 0.8.5 N8AO ambient occlusion on every sample (render_fx.js)
 *     soft_shadows: true | {softness 0..1, samples}       // 0.8.5 accumulated soft shadows (lights jittered per sample)
 *     smaa: true                          // 0.8.5 SMAA on the final image
 *     warmup: 0..64                       // 0.9.1 WebGPU: renders of the same frame before the kept one (stage clock
 *                                         // held, frameId advanced): temporal effects (TRAA, history buffers) settle
 *     lut: 'kodak2383' | 'portra400' | ...   // 0.8.5 film / look LUT (film_luts.js). A 'log' LUT takes scene-linear light
 *                                         // as Cineon-style log and replaces the tone map; a 'display' LUT runs on the
 *                                         // display sRGB image after it. Works with any colour mode (also none / post).
 *
 * Cinema colour (U5a, docs/U5_PLAN.md): material / light / background colours are converted sRGB -> linear for the
 * duration of the render (sRGB textures are already decoded by the GPU), lighting is accumulated in linear float, then
 * exposure (EV), the tone map (same curves as three.js r187: AgX, ACES Filmic, Khronos PBR Neutral) and the sRGB
 * transfer are applied once. Light intensity units and the scene file are unchanged. Without `color` nothing changes.
 *
 * All samples (motion-blur sub-frames × lens positions) are rendered into a float target and averaged in float, then
 * downsampled and quantised once — no 8-bit banding from accumulation.
 */

import { normalizeLutKey, ensureLut, getFilmLut, sampleLut, linearToFilmLog, srgbToLinear, applyLutToImageData } from './film_luts.js?v=0.8.7&r=1';
import { normalizeAO, normalizeSoftShadows, getAOPass, renderWithAO, jitterShadowLights, lightSample, applySMAAToCanvas } from './render_fx.js?v=0.8.7&r=8';

/** 0.8.7: the project's default quality (render_profile.quality) under a request / host quality, key by key — the one
 *  merge every render path uses (viewport app.finalQuality, renderShotsOutPassesOffscreen in-page and headless).
 *  over: undefined / null = the project's quality; false = none; a dict overrides keys (post: false drops the project's
 *  post chain). A colour block whose exposure is "auto" keeps the project's numeric exposure: that EV is the scene's
 *  calibration (physical light units), metering cannot recover it (WebGL clamps auto to ±2 EV, WebGPU has no meter). */
export function mergeQuality(base, over) {
  if (over === false) return false;
  if (!base || typeof base !== 'object' || !Object.keys(base).length) return over ?? null;
  if (!over || typeof over !== 'object') return { ...base };
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) { if (k === 'post' && v === false) delete out.post; else out[k] = v; }
  const bEx = base.color && typeof base.color === 'object' ? base.color.exposure : undefined;
  const oc = over.color;
  if (Number.isFinite(parseFloat(bEx)) && oc && typeof oc === 'object' && (oc.exposure === undefined || oc.exposure === null || oc.exposure === 'auto'))
    out.color = { ...oc, exposure: bEx };
  return out;
}

export function normalizeQuality(q) {
  if (!q || typeof q !== 'object') return null;
  const int = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const num = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const out = {
    ssaa: int(q.ssaa, 1, 4, 2),
    motion_blur: null,
    dof: null,
    highlight_rolloff: q.highlight_rolloff !== false,
    knee: num(q.knee, 0.5, 0.98, 0.8),
    sky: null,
    color: null,
    pathtrace: null,
    post: null,
    lut: null,
    ao: normalizeAO(q.ao),
    soft_shadows: normalizeSoftShadows(q.soft_shadows),
    smaa: !!q.smaa,
    warmup: int(q.warmup, 0, 64, 0),
    post_seed: int(q.seed, 0, 1e9, 7)
  };
  const lutKey = normalizeLutKey(q.lut);
  if (lutKey !== 'none') out.lut = lutKey;
  const mb = q.motion_blur;
  if (mb && mb !== false) {
    const o = typeof mb === 'object' ? mb : {};
    out.motion_blur = { samples: int(o.samples, 2, 64, 8), shutter: num(o.shutter, 0.05, 1.0, 0.5) };
  }
  const dof = q.dof;
  if (dof && dof !== false) {
    const o = typeof dof === 'object' ? dof : {};
    const focus = (o.focus === undefined || o.focus === null || o.focus === 'auto') ? 'auto' : num(o.focus, 0.05, 100000, 'auto');
    out.dof = { fstop: num(o.fstop, 0.7, 64, 2.8), focus, samples: int(o.samples, 4, 64, 16) };
  }
  const sky = q.sky;
  if (sky && sky !== false) {
    const o = typeof sky === 'object' ? sky : {};
    out.sky = { intensity: num(o.intensity, 0, 4, 0.6) };
  }
  const col = q.color;
  if (col && col !== false) {
    const o = typeof col === 'string' ? { mode: col } : (typeof col === 'object' ? col : {});
    const mode = String(o.mode || 'neutral').toLowerCase();
    const ex = (o.exposure === undefined || o.exposure === null || o.exposure === 'auto') ? 'auto' : num(o.exposure, -10, 10, 0);
    out.color = { mode: ['agx', 'aces', 'neutral', 'none'].includes(mode) ? mode : 'neutral', exposure: ex };
    out.highlight_rolloff = false; // the tone map owns the highlights
  }
  // 0.8.3: post chain. Linear workflow (sRGB -> linear materials, float accumulation); the chain owns the tone map.
  const post = q.post;
  if (post && typeof post === 'object') {
    out.post = JSON.parse(JSON.stringify(post));
    if (!out.color) out.color = { mode: 'none', exposure: 0 };
    out.highlight_rolloff = false;
    if (post.dof && !out.dof) { // a screen-space DOF needs the scene's depth: done as the stage's thin lens instead
      const f = parseFloat(post.dof.focus);
      out.dof = { fstop: num(post.dof.fstop, 0.7, 64, 2.8), focus: Number.isFinite(f) ? f : 'auto', samples: 16, from_post: true };
    }
  }
  const pt = q.pathtrace;
  if (pt && pt !== false) {
    const o = typeof pt === 'number' ? { samples: pt } : (typeof pt === 'object' ? pt : {});
    out.pathtrace = { samples: int(o.samples, 1, 16384, 256), bounces: int(o.bounces, 1, 32, 6),
                      denoise: o.denoise !== false, filter_glossy: num(o.filter_glossy, 0, 1, 0.5),
                      yield_every: int(o.yield_every, 0, 4096, 16),
                      sync_every: int(o.sync_every, 1, 256, 4), debug: !!o.debug };
    // path tracing is physically based and linear: it always goes through the cinema colour transform
    if (!out.color) out.color = { mode: 'neutral', exposure: 'auto' };
    out.highlight_rolloff = false;
    out.ao = null;            // the path tracer computes real occlusion
    out.soft_shadows = null;  // and its own light transport
  }
  return out;
}

// ------------------------------------------------------------------------------------------- cinema colour (U5a)
// Column-major like GLSL mat3(c0, c1, c2): M * v = c0 * v.x + c1 * v.y + c2 * v.z
const mul3 = (m, r, g, b) => [m[0] * r + m[3] * g + m[6] * b, m[1] * r + m[4] * g + m[7] * b, m[2] * r + m[5] * g + m[8] * b];
const ACES_IN = [0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777];
const ACES_OUT = [1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602];
const REC2020_TO_SRGB = [1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187];
const SRGB_TO_REC2020 = [0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.0880, 0.0433, 0.0113, 0.8956];
const AGX_INSET = [0.856627153315983, 0.137318972929847, 0.11189821299995, 0.0951212405381588, 0.761241990602591,
  0.0767994186031903, 0.0482516061458583, 0.101439036467562, 0.811302368396859];
const AGX_OUTSET = [1.1271005818144368, -0.1413297634984383, -0.14132976349843826, -0.11060664309660323, 1.157823702216272,
  -0.11060664309660294, -0.016493938717834573, -0.016493938717834257, 1.2519364065950405];
const sat = (x) => (x < 0 ? 0 : (x > 1 ? 1 : x));

function rrtOdt(v) { return (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081); }

export function toneMap(mode, r, g, b) {
  if (mode === 'none') return [sat(r), sat(g), sat(b)];
  if (mode === 'aces') {
    const k = 1 / 0.6;
    let [x, y, z] = mul3(ACES_IN, r * k, g * k, b * k);
    [x, y, z] = mul3(ACES_OUT, rrtOdt(x), rrtOdt(y), rrtOdt(z));
    return [sat(x), sat(y), sat(z)];
  }
  if (mode === 'agx') {
    let [x, y, z] = mul3(SRGB_TO_REC2020, r, g, b);
    [x, y, z] = mul3(AGX_INSET, x, y, z);
    const lo = -12.47393, hi = 4.026069;
    const enc = (c) => sat((Math.log2(Math.max(c, 1e-10)) - lo) / (hi - lo));
    const con = (c) => { const c2 = c * c, c4 = c2 * c2; return 15.5 * c4 * c2 - 40.14 * c4 * c + 31.96 * c4 - 6.868 * c2 * c + 0.4298 * c2 + 0.1191 * c - 0.00232; };
    [x, y, z] = mul3(AGX_OUTSET, con(enc(x)), con(enc(y)), con(enc(z)));
    [x, y, z] = mul3(REC2020_TO_SRGB, Math.pow(Math.max(0, x), 2.2), Math.pow(Math.max(0, y), 2.2), Math.pow(Math.max(0, z), 2.2));
    return [sat(x), sat(y), sat(z)];
  }
  // Khronos PBR Neutral
  const start = 0.8 - 0.04, desat = 0.15;
  const m = Math.min(r, g, b);
  const off = m < 0.08 ? m - 6.25 * m * m : 0.04;
  r -= off; g -= off; b -= off;
  const peak = Math.max(r, g, b);
  if (peak < start) return [r, g, b];
  const d = 1 - start;
  const np = 1 - d * d / (peak + d - start);
  const s = np / peak;
  r *= s; g *= s; b *= s;
  const t = 1 - 1 / (desat * (peak - np) + 1);
  return [r + (np - r) * t, g + (np - g) * t, b + (np - b) * t];
}

/** Auto exposure (U5a): log-average linear luminance of the lit pixels (L > 0.01, so a black backdrop does not count)
 *  metered to mid-grey 0.18. Returns EV clamped to [-2, 2]: auto corrects brightness, it does not turn a deliberately dark
 *  (night) or bright shot into a mid-grey one — set a number for that. */
export function meterExposure(accum, n, scale = 1) {
  let s = 0, c = 0, sAll = 0;
  for (let i = 0; i < n * 3; i += 3) {
    const L = (0.2126 * accum[i] + 0.7152 * accum[i + 1] + 0.0722 * accum[i + 2]) * scale;
    const lg = Math.log(L + 1e-4);
    sAll += lg;
    if (L > 0.01) { s += lg; c++; }
  }
  const avg = c > n * 0.05 ? Math.exp(s / c) : Math.exp(sAll / Math.max(1, n));
  return Math.max(-2, Math.min(2, Math.log2(0.18 / Math.max(avg, 1e-6))));
}

export function linearToSRGB(c) { return c <= 0.0031308 ? 12.92 * Math.max(0, c) : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; }

const COLOR_KEYS = ['color', 'emissive', 'specularColor', 'sheenColor', 'attenuationColor'];
const TEX_KEYS = ['map', 'emissiveMap'];

/**
 * Convert the scene's sRGB-authored colours to linear for one render; returns a restore() function.
 * opts.colors / opts.textures (0.8.4, both default true): colours are linearized again for every accumulation sample
 * (animation — keyframed colours, baked clips, light keyframes — writes them anew each sub-frame), textures once.
 */
export function linearizeScene(THREE, scene, opts = {}) {
  // 0.8.7 standard profile: colour management is on, so colours are already linear and textures carry their colour space
  if (THREE.ColorManagement && THREE.ColorManagement.enabled) return () => {};
  const doColors = opts.colors !== false, doTex = opts.textures !== false;
  const undo = [];
  const texSeen = new Set();
  const lin = (col) => { if (doColors && col && col.isColor) { undo.push([col, col.r, col.g, col.b]); col.convertSRGBToLinear(); } };
  scene.traverse((o) => {
    if (o.isLight) { lin(o.color); lin(o.groundColor); }
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of mats) {
      if (!m || m.isShaderMaterial || m.isRawShaderMaterial) continue; // custom shaders (e.g. splats) keep their colours
      for (const k of COLOR_KEYS) lin(m[k]);
      if (!doTex) continue;
      const tpColor = m.userData?.rtTp?.flags?.color ? m.userData.rtTp.flags.uniforms.rtTpColor.value : null;
      for (const k of [...TEX_KEYS, ...(tpColor ? ['__rtTp'] : [])]) {
        const t = k === '__rtTp' ? tpColor : m[k];
        if (t && t.isTexture && !texSeen.has(t) && t.colorSpace !== THREE.SRGBColorSpace && !t.isDataTexture) {
          texSeen.add(t);
          const prev = t.colorSpace;
          t.colorSpace = THREE.SRGBColorSpace; // 8-bit colour textures are sRGB-authored; let the GPU decode them
          t.needsUpdate = true;
          undo.push(() => { t.colorSpace = prev; t.needsUpdate = true; });
        }
      }
    }
  });
  if (scene.background && scene.background.isColor) lin(scene.background);
  if (scene.fog && scene.fog.color) lin(scene.fog.color);
  return () => {
    for (let i = undo.length - 1; i >= 0; i--) {
      const u = undo[i];
      if (typeof u === 'function') u(); else u[0].setRGB(u[1], u[2], u[3]);
    }
  };
}

export function qualitySignature(Q) {
  return Q ? `q${JSON.stringify(Q)}` : '';
}

/** Highlight roll-off: identity below the knee, smooth exponential shoulder towards 1 above it (C1-continuous). */
function rolloff(x, knee) {
  if (x <= knee) return x < 0 ? 0 : x;
  const s = 1 - knee;
  return knee + s * (1 - Math.exp(-(x - knee) / s));
}

/** Low-discrepancy sample positions: motion-blur time offsets and lens positions (concentric disk via golden angle). */
function samplePlan(Q) {
  const nMb = Q.motion_blur ? Q.motion_blur.samples : 1;
  const nDof = Q.dof ? Q.dof.samples : 1;
  const nSoft = Q.soft_shadows ? Q.soft_shadows.samples : 1;
  const n = Math.max(nMb, nDof, nSoft);
  const plan = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    // time: stratified across the open shutter, centred on the frame
    const dt = Q.motion_blur ? ((i + 0.5) / n - 0.5) * Q.motion_blur.shutter : 0;
    // lens: Vogel spiral covers the unit disk uniformly for any n; rotate by a fixed offset so i=0 is not the centre
    let lx = 0, ly = 0;
    if (Q.dof) {
      const r = Math.sqrt((i + 0.5) / n);
      const a = i * golden + 0.618;
      lx = r * Math.cos(a);
      ly = r * Math.sin(a);
    }
    const [sx, sy] = Q.soft_shadows ? lightSample(i, n) : [0, 0];
    plan.push({ dt, lx, ly, sx, sy });
  }
  return plan;
}

/** Procedural sky (zenith / horizon / ground gradient + soft sun) prefiltered into a PMREM environment map. */
export function buildSkyEnvironment(THREE, renderer, intensity = 0.6, sunDir = null) {
  const scene = new THREE.Scene();
  const geo = new THREE.SphereGeometry(50, 64, 32);
  const zenith = new THREE.Color(0.32, 0.46, 0.72);
  const horizon = new THREE.Color(0.78, 0.82, 0.86);
  const ground = new THREE.Color(0.22, 0.20, 0.18);
  const sun = (sunDir && sunDir.lengthSq() > 0) ? sunDir.clone().normalize() : new THREE.Vector3(0.4, 0.8, 0.45).normalize();
  const cols = [];
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const y = v.y;
    if (y >= 0) c.copy(horizon).lerp(zenith, Math.pow(y, 0.6));
    else c.copy(horizon).lerp(ground, Math.min(1, Math.pow(-y, 0.4)));
    const sd = Math.max(0, v.dot(sun));
    c.r += 1.6 * Math.pow(sd, 64) + 0.15 * Math.pow(sd, 6);
    c.g += 1.5 * Math.pow(sd, 64) + 0.13 * Math.pow(sd, 6);
    c.b += 1.3 * Math.pow(sd, 64) + 0.10 * Math.pow(sd, 6);
    cols.push(c.r * intensity, c.g * intensity, c.b * intensity);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, toneMapped: false });
  scene.add(new THREE.Mesh(geo, mat));
  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromScene(scene, 0.0);
  pmrem.dispose();
  geo.dispose();
  mat.dispose();
  return rt; // caller disposes (rt.texture is the environment)
}

/**
 * Render the beauty pass for one output frame with the quality options and leave the 8-bit result in `capCtx`
 * (W×H). `ctx` supplies the hooks into the stage:
 *   THREE, renderer, scene, W, H,
 *   applyFrameState(t) -> camMesh   (t may be fractional; must also be called with the integer frame afterwards),
 *   prepareShaderRender(camMesh, rW, rH)   (material mode, helper visibility, splat sorting, clear colour; may be async)
 *   resolveFocus(camMesh, t) -> metres
 */
export async function renderBeautyQuality(ctx, Q, frameIdx, capCtx, cache) {
  if (Q.lut) await ensureLut(Q.lut);  // 0.8.7: a user LUT file is fetched once; a missing / bad file fails the render
  if (Q.pathtrace) return renderPathTraced(ctx, Q, frameIdx, capCtx, cache);
  const { THREE, renderer, scene, W, H } = ctx;
  const maxTex = Math.min(renderer.capabilities?.maxTextureSize || 4096, 8192);
  let k = Q.ssaa;
  while (k > 1 && (W * k > maxTex || H * k > maxTex)) k--;
  const rW = W * k;
  const rH = H * k;

  const canFloat = !!(renderer.capabilities?.isWebGL2 || renderer.extensions?.has?.('OES_texture_float'));
  const useFloat = canFloat;
  if (!cache.rt || cache.rt.width !== rW || cache.rt.height !== rH || cache.rtFloat !== useFloat) {
    try { cache.rt?.dispose(); } catch (e) {}
    cache.rt = new THREE.WebGLRenderTarget(rW, rH, {
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, format: THREE.RGBAFormat,
      type: useFloat ? THREE.FloatType : THREE.UnsignedByteType, depthBuffer: true, stencilBuffer: false
    });
    cache.rtFloat = useFloat;
  }
  // 0.9.1: samples are summed (and box-downsampled) on the GPU and read back once. On the CPU where floats can't be
  // blended, and for the frame that meters the auto exposure (it is measured on the full-size image)
  const onGpu = useFloat && renderer.extensions.has('EXT_float_blend')
    && !(Q.color?.exposure === 'auto' && !cache.autoEV?.has(ctx.autoKey || 'shot'));
  const aW = onGpu ? W : rW, aH = onGpu ? H : rH;
  if (cache.readBuf?.length !== aW * aH * 4) {
    cache.readBuf = useFloat ? new Float32Array(aW * aH * 4) : new Uint8Array(aW * aH * 4);
    cache.accum = new Float32Array(aW * aH * 3);
  }
  const sum = onGpu ? gpuSum(THREE, renderer, cache, W, H) : null;
  const rt = cache.rt;
  const read = cache.readBuf;
  const accum = cache.accum;
  accum.fill(0);
  sum?.clear();

  const plan = samplePlan(Q);
  const savedEnv = scene.environment;
  if (Q.sky && cache.skyRT) scene.environment = cache.skyRT.texture;
  // Linearized lazily, right after the first prepareShaderRender(): the stage may still carry another pass's override
  // materials here (e.g. depth, after the per-shot depth-range measurement), and linearizing those instead of the beauty
  // materials made the shader pass depend on which data passes were requested.
  let restoreColors = null, restoreTextures = null;
  const clearTmp = new THREE.Color();

  const scale = useFloat ? 1 : 1 / 255;
  const tmpPos = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  let focusUsed = null;
  const addPixels = () => {
    for (let p = 0, a = 0; p < read.length; p += 4, a += 3) {
      accum[a] += read[p] * scale; accum[a + 1] += read[p + 1] * scale; accum[a + 2] += read[p + 2] * scale;
    }
  };
  try {
    for (const s of plan) {
      // 0.8.4: back to the authored (sRGB) colours before this sample's animation state is applied, linearized again below
      if (restoreColors) { restoreColors(); restoreColors = null; }
      const t = frameIdx + s.dt;
      const camMesh = ctx.applyFrameState(t);
      if (!camMesh) continue;
      let restoreCam = null;
      if (Q.dof && camMesh.isPerspectiveCamera) {
        const F = (Q.dof.focus === 'auto') ? ctx.resolveFocus(camMesh, t) : Q.dof.focus;
        focusUsed = F;
        // full-frame equivalent focal length from the vertical FOV (24 mm sensor height), aperture = f / N
        const fMm = 12 / Math.tan((camMesh.fov * Math.PI / 180) / 2);
        const apertureR = (fMm / Q.dof.fstop) / 2 / 1000; // metres (scene units are metres)
        const dx = s.lx * apertureR;
        const dy = s.ly * apertureR;
        tmpPos.copy(camMesh.position);
        camMesh.updateMatrixWorld(true);
        right.setFromMatrixColumn(camMesh.matrixWorld, 0).normalize();
        up.setFromMatrixColumn(camMesh.matrixWorld, 1).normalize();
        // camera.position is in parent space; convert the world-space lens offset if the camera is parented
        const off = right.multiplyScalar(dx).add(up.multiplyScalar(dy));
        if (camMesh.parent) {
          const pInv = new THREE.Matrix4().copy(camMesh.parent.matrixWorld).invert();
          const wp = new THREE.Vector3().setFromMatrixPosition(camMesh.matrixWorld).add(off).applyMatrix4(pInv);
          camMesh.position.copy(wp);
        } else {
          camMesh.position.add(off);
        }
        camMesh.updateMatrixWorld(true);
        // shear the frustum so the focus plane stays fixed in the image (off-axis lens)
        const e = camMesh.projectionMatrix.elements;
        e[8] = -e[0] * dx / F;
        e[9] = -e[5] * dy / F;
        camMesh.projectionMatrixInverse.copy(camMesh.projectionMatrix).invert();
        restoreCam = () => { camMesh.position.copy(tmpPos); camMesh.updateProjectionMatrix(); camMesh.updateMatrixWorld(true); };
      }
      await ctx.prepareShaderRender(camMesh, rW, rH);
      if (Q.color) {
        if (!restoreTextures) restoreTextures = linearizeScene(THREE, scene, { colors: false });
        restoreColors = linearizeScene(THREE, scene, { textures: false });
      }
      if (Q.color && !(THREE.ColorManagement && THREE.ColorManagement.enabled)) { // the stage sets an sRGB clear colour for the backdrop: linearize it too
        renderer.getClearColor(clearTmp);
        renderer.setClearColor(clearTmp.convertSRGBToLinear(), renderer.getClearAlpha());
      }
      renderer.setSize(rW, rH, false);
      renderer.setViewport(0, 0, rW, rH);
      const restoreLights = Q.soft_shadows ? jitterShadowLights(THREE, scene, camMesh, s.sx, s.sy, Q.soft_shadows) : null;
      if (Q.ao) {
        const aoPass = await getAOPass(scene, camMesh, rW, rH, Q.ao, cache);
        renderer.setRenderTarget(rt);
        renderer.clear(true, true, false);
        renderWithAO(renderer, aoPass, rt);
      } else {
        renderer.setRenderTarget(rt);
        renderer.clear(true, true, false);
        renderer.render(scene, camMesh);
      }
      if (restoreLights) restoreLights();
      if (sum) sum.add(rt.texture, k);
      else {
        renderer.readRenderTargetPixels(rt, 0, 0, rW, rH, read);
        addPixels();
      }
      renderer.setRenderTarget(null);
      if (restoreCam) restoreCam();
      // keep the page responsive for long accumulations
      if (plan.length > 8) await new Promise(r => setTimeout(r, 0));
    }
  } finally {
    scene.environment = savedEnv;
    if (restoreColors) restoreColors();
    if (restoreTextures) restoreTextures();
  }

  if (sum) {
    await renderer.readRenderTargetPixelsAsync(sum.rt, 0, 0, W, H, read);
    addPixels();
  }
  // summed on the GPU: already W×H, every pixel the sum of k×k sub-pixels
  const size = sum ? [W, H, 1, plan.length * k * k] : [rW, rH, k, plan.length];
  const ev = Q.post ? await writePost(ctx, Q, cache, capCtx, accum, ...size, frameIdx)
    : writeOutput(ctx, Q, cache, capCtx, accum, ...size);
  if (Q.smaa) await applySMAAToCanvas(THREE, renderer, capCtx, W, H, cache);
  return { ssaa: k, samples: plan.length, float: useFloat, focus: focusUsed, exposure_ev: Q.color ? Math.round(ev * 1000) / 1000 : null,
           ...(Q.ao ? { ao: true } : {}), ...(Q.soft_shadows ? { soft_shadows: true } : {}), ...(Q.smaa ? { smaa: true } : {}) };
}

/** Adds float images into one W×H float target by blending; each pixel takes the sum of its k×k source pixels. */
function gpuSum(THREE, renderer, cache, W, H) {
  if (cache.sum?.rt.width === W && cache.sum.rt.height === H) return cache.sum;
  cache.sum?.dispose();
  const rt = new THREE.WebGLRenderTarget(W, H, {
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, format: THREE.RGBAFormat, type: THREE.FloatType, depthBuffer: false
  });
  const mat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false, toneMapped: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    uniforms: { map: { value: null }, k: { value: 1 } },
    vertexShader: 'in vec3 position; void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `precision highp float; uniform highp sampler2D map; uniform int k; out vec4 sum;
      void main() {
        ivec2 p = ivec2(gl_FragCoord.xy) * k; vec3 c = vec3(0.0);
        for (int y = 0; y < k; y++) for (int x = 0; x < k; x++) c += texelFetch(map, p + ivec2(x, y), 0).rgb;
        sum = vec4(c, 1.0);
      }`
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const scene = new THREE.Scene().add(quad), cam = new THREE.Camera();
  cache.sum = {
    rt,
    clear() {
      const col = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha();
      renderer.setRenderTarget(rt);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
      renderer.setClearColor(col, alpha);
      renderer.setRenderTarget(null);
    },
    add(texture, k) {
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      mat.uniforms.map.value = texture;
      mat.uniforms.k.value = k;
      renderer.setRenderTarget(rt);
      renderer.render(scene, cam);
      renderer.autoClear = autoClear;
    },
    dispose() { rt.dispose(); mat.dispose(); quad.geometry.dispose(); }
  };
  return cache.sum;
}

function exposureEV(ctx, Q, cache, accum, rW, rH, nSamples) {
  if (!Q.color) return 0;
  if (Q.color.exposure !== 'auto') return Q.color.exposure;
  // metered on the first frame rendered for this shot, then kept for the whole shot (no flicker)
  if (!cache.autoEV) cache.autoEV = new Map();
  const key = ctx.autoKey || 'shot';
  if (!cache.autoEV.has(key)) cache.autoEV.set(key, meterExposure(accum, rW * rH, 1 / nSamples));
  return cache.autoEV.get(key);
}

/** 0.8.3: average + k×k downsample into a linear float RGBA image (GL row order), exposure applied, then the
 *  post chain (post_chain.js) draws the display image into capCtx. Returns the EV used. */
async function writePost(ctx, Q, cache, capCtx, accum, rW, rH, k, nSamples, frameIdx) {
  const { W, H, THREE, renderer } = ctx;
  const ev = exposureEV(ctx, Q, cache, accum, rW, rH, nSamples);
  const gain = Math.pow(2, ev) / (nSamples * k * k);
  if (!cache.postBuf || cache.postBuf.length !== W * H * 4) cache.postBuf = new Float32Array(W * H * 4);
  const out = cache.postBuf;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < k; sy++) {
        let a = ((y * k + sy) * rW + x * k) * 3;
        for (let sx = 0; sx < k; sx++, a += 3) { r += accum[a]; g += accum[a + 1]; b += accum[a + 2]; }
      }
      const o = (y * W + x) * 4;
      out[o] = r === r ? r * gain : 0; out[o + 1] = g === g ? g * gain : 0; out[o + 2] = b === b ? b * gain : 0; out[o + 3] = 1;
    }
  }
  const { applyPostChain } = await import('./post_chain.js?v=0.9.0&r=5');
  const fps = ctx.fps || 24;
  const res = await applyPostChain(THREE, renderer, Q.post, out, W, H, capCtx, { frame: Math.floor(frameIdx), t: frameIdx / fps, seed: Q.post_seed });
  cache.postSkipped = res.skipped;
  const lut = Q.lut ? getFilmLut(Q.lut) : null;
  if (lut) {  // the post chain drew a display image: the LUT goes on top of it (log LUTs re-linearise it first)
    const img = capCtx.getImageData(0, 0, W, H);
    applyLutToImageData(lut, img.data);
    capCtx.putImageData(img, 0, 0);
  }
  return ev;
}

/** Average `nSamples` accumulated samples, k×k box downsample, flip Y (GL rows are bottom-up), then the cinema colour
 *  transform (exposure + tone map + sRGB) or roll-off / clip, and quantise once into capCtx. Returns the EV used. */
function writeOutput(ctx, Q, cache, capCtx, accum, rW, rH, k, nSamples) {
  const { W, H } = ctx;
  const inv = 1 / (nSamples * k * k);
  const img = capCtx.createImageData(W, H);
  const d = img.data;
  const ro = Q.highlight_rolloff;
  const knee = Q.knee;
  const cm = Q.color ? Q.color.mode : null;
  const ev = exposureEV(ctx, Q, cache, accum, rW, rH, nSamples);
  const expo = Math.pow(2, ev);
  const lut = Q.lut ? getFilmLut(Q.lut) : null;
  const logLut = !!(lut && lut.space === 'log');
  const lt = [0, 0, 0];
  for (let y = 0; y < H; y++) {
    const srcY0 = (H - 1 - y) * k;
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < k; sy++) {
        let a = ((srcY0 + sy) * rW + x * k) * 3;
        for (let sx = 0; sx < k; sx++, a += 3) {
          r += accum[a]; g += accum[a + 1]; b += accum[a + 2];
        }
      }
      r *= inv; g *= inv; b *= inv;
      if (!(r === r && g === g && b === b)) { r = 0; g = 0; b = 0; } // NaN guard (path tracer fireflies)
      if (logLut && cm) {
        // film emulation from scene-linear light: Cineon-style log in, the film curve is the tone map
        sampleLut(lut, linearToFilmLog(r * expo), linearToFilmLog(g * expo), linearToFilmLog(b * expo), lt);
        r = lt[0]; g = lt[1]; b = lt[2];
      } else {
        if (cm) {
          const t = toneMap(cm, r * expo, g * expo, b * expo);
          r = linearToSRGB(t[0]); g = linearToSRGB(t[1]); b = linearToSRGB(t[2]);
        } else if (ro) { r = rolloff(r, knee); g = rolloff(g, knee); b = rolloff(b, knee); }
        if (lut) {
          if (logLut) sampleLut(lut, linearToFilmLog(srgbToLinear(Math.min(1, r))), linearToFilmLog(srgbToLinear(Math.min(1, g))), linearToFilmLog(srgbToLinear(Math.min(1, b))), lt);
          else sampleLut(lut, r, g, b, lt);
          r = lt[0]; g = lt[1]; b = lt[2];
        }
      }
      const o = (y * W + x) * 4;
      d[o] = Math.max(0, Math.min(255, Math.round(r * 255)));
      d[o + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      d[o + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      d[o + 3] = 255;
    }
  }
  capCtx.putImageData(img, 0, 0);
  return ev;
}

// ------------------------------------------------------------------------------------------- path tracing (U5b)
/**
 * Final frames with three-gpu-pathtracer (WebGL, needs three >= r187; docs/U5_PLAN.md). Per output frame:
 *   motion-blur sub-frames (if any) each get ceil(samples / n) path-traced samples; depth of field uses the path
 *   tracer's physical camera (same full-frame-equivalent aperture as the raster lens); the result is linear float
 *   and goes through the cinema colour transform (writeOutput).
 * Scene conversion for the duration of the build (everything restored afterwards):
 *   - visibility as the Shots out beauty pass (ctx.prepareShaderRender); lights under hidden parents are hidden too
 *   - meshes with custom shader materials (Gaussian splats, ...) are skipped and reported
 *   - colours sRGB -> linear (U5a), light intensities x PI (legacy units, as the compat renderer does)
 *   - ambient / hemisphere lights (not supported by the path tracer) -> an equal-energy gradient environment
 *     (radiance = colour x intensity reproduces the raster's ambient term on diffuse surfaces); `sky` adds its gradient
 */
async function loadPathTracer(THREE, cache) {
  if (cache.PT) return cache.PT;
  if (parseInt(THREE.REVISION, 10) < 187) {
    throw new Error(`path tracing needs three.js r187+ (this page runs r${THREE.REVISION}; use the default build)`);
  }
  cache.PT = await import('three-gpu-pathtracer');
  return cache.PT;
}

function prepareSceneForPathTracing(THREE, scene, Q, cache) {
  const undo = [];
  const report = { skipped_custom_shader: 0, skipped_non_surface: 0, lights: 0, ambient_to_environment: 0 };
  const hiddenAncestor = (o) => { for (let p = o.parent; p; p = p.parent) if (!p.visible) return true; return false; };
  const amb = new THREE.Color(0, 0, 0);
  const top = new THREE.Color(0, 0, 0);
  const bottom = new THREE.Color(0, 0, 0);
  scene.traverse((o) => {
    // spot / directional light targets usually live outside the scene graph: the raster renderer gets their world
    // matrix from whoever updated it last (the editor loop); the path tracer copies it now, so update it now
    if (o.isLight && o.target && o.target.isObject3D) o.target.updateMatrixWorld(true);
    if (o.isLight && o.visible && hiddenAncestor(o)) { o.visible = false; undo.push(() => { o.visible = true; }); }
    if (o.isMesh && o.visible && !Array.isArray(o.material) && o.geometry && o.geometry.groups && o.geometry.groups.length) {
      // BoxGeometry / CylinderGeometry carry groups with materialIndex 0..n for multi-material use. With a single
      // material the raster renderer ignores them, but the path tracer's merge keeps the group indices, so some faces
      // pick up OTHER objects' materials (which ones depends on the uuid order of the material list -> results flip
      // between runs). Drop the groups for the build.
      const g = o.geometry, saved = g.groups;
      if (!g.__rtvpGroupsSaved) { g.__rtvpGroupsSaved = true; g.groups = []; undo.push(() => { g.groups = saved; delete g.__rtvpGroupsSaved; }); }
      report.ungrouped = (report.ungrouped || 0) + 1;
    }
    if (o.isMesh && o.visible) {
      const mats = (Array.isArray(o.material) ? o.material : [o.material]).filter(Boolean);
      if (mats.some(m => m.isShaderMaterial || m.isRawShaderMaterial)) {
        o.visible = false; undo.push(() => { o.visible = true; });
        report.skipped_custom_shader++;
      } else if (mats.length && mats.every(m => m.visible === false || m.colorWrite === false || m.wireframe ||
                                                 (m.transparent && m.opacity < 0.05))) {
        // no surface in the raster image (wireframe light icons, invisible picking proxies, gizmo hit areas): the
        // path tracer would treat them as solid geometry — e.g. a light icon sphere enclosing its point light
        o.visible = false; undo.push(() => { o.visible = true; });
        report.skipped_non_surface++;
      }
    }
  });
  // Deterministic uuids for the build: the path tracer sorts meshes, lights and textures by uuid, and uuids are random
  // per page load, so the same scene would be merged / sampled in a different order in every process. Key each
  // object by its editor id (nearest ancestor with userData.id) + child-index path, sort, assign rtvp-pt-* uuids.
  const stableKey = (o) => {
    const path = [];
    let c = o;
    while (c && !(c.userData && c.userData.id) && c.parent) { path.push(c.parent.children.indexOf(c)); c = c.parent; }
    return `${(c && c.userData && c.userData.id) || '~'}/${path.reverse().join('.')}|${o.name || ''}|${o.type}`;
  };
  const meshes = [], lightsList = [];
  scene.traverseVisible((o) => { if (o.isMesh) meshes.push(o); else if (o.isLight) lightsList.push(o); });
  const assign = (list, prefix) => {
    list.map(o => [stableKey(o), o]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).forEach(([, o], i) => {
      const u0 = o.uuid; o.uuid = `rtvp-pt-${prefix}-${String(i).padStart(6, '0')}`; undo.push(() => { o.uuid = u0; });
    });
  };
  assign(meshes, 'm');
  assign(lightsList, 'l');
  // The path tracer's merge (0.0.28) only copies float RGBA vertex colours correctly: next to a mesh without vertex
  // colours, RGB ones come out black and normalized bytes white. Kept per attribute, so an unchanged mesh is not rebuilt every frame.
  if (!cache.ptColors) cache.ptColors = new WeakMap();
  meshes.forEach(({ geometry }) => {
    const c = geometry && geometry.attributes.color;
    if (!c || (c.itemSize === 4 && !c.normalized && c.array instanceof Float32Array)) return;
    const version = c.data ? c.data.version : c.version;
    let hit = cache.ptColors.get(c);
    if (!hit || hit.version !== version) {
      const rgba = new THREE.BufferAttribute(new Float32Array(c.count * 4), 4);
      for (let i = 0; i < c.count; i++) rgba.setXYZW(i, c.getX(i), c.getY(i), c.getZ(i), c.itemSize === 4 ? c.getW(i) : 1);
      cache.ptColors.set(c, hit = { version, rgba });
    }
    geometry.setAttribute('color', hit.rgba);
    undo.push(() => { geometry.setAttribute('color', c); });
  });
  const texKeys = new Map();
  meshes.forEach((o) => {
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    mats.forEach((m, mi) => {
      if (!m) return;
      for (const [k, v] of Object.entries(m)) if (v && v.isTexture && !texKeys.has(v)) texKeys.set(v, `${o.uuid}/${mi}/${k}`);
    });
  });
  [...texKeys.entries()].sort((x, y) => (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0)).forEach(([t], i) => {
    const u0 = t.uuid; t.uuid = `rtvp-pt-t-${String(i).padStart(6, '0')}`; undo.push(() => { t.uuid = u0; });
    if (t.source && t.source.uuid) { const s0 = t.source.uuid; t.source.uuid = `rtvp-pt-s-${String(i).padStart(6, '0')}`; undo.push(() => { t.source.uuid = s0; }); }
  });
  const restoreColors = linearizeScene(THREE, scene); // light colours are linear from here on
  // 0.8.3: physical-lights pages (THREE.__rtCompat.physical) already use three's own units: no ×PI on punctual lights,
  // and the ambient term is irradiance (diffuse = albedo × E / PI), so its equal-energy environment is E / PI
  const physical = !!(THREE.__rtCompat && THREE.__rtCompat.physical);
  const ambK = physical ? 1 / Math.PI : 1;
  scene.traverse((o) => {
    if (!o.isLight || !o.visible || hiddenAncestor(o)) return;
    if (o.isAmbientLight) { amb.add(o.color.clone().multiplyScalar(o.intensity * ambK)); report.ambient_to_environment++; return; }
    if (o.isHemisphereLight) {
      top.add(o.color.clone().multiplyScalar(o.intensity * ambK)); bottom.add(o.groundColor.clone().multiplyScalar(o.intensity * ambK));
      report.ambient_to_environment++; return;
    }
    if (typeof o.intensity === 'number') {
      if (!physical) { const i0 = o.intensity; o.intensity = i0 * Math.PI; undo.push(() => { o.intensity = i0; }); }
      report.lights++;
    }
  });
  top.add(amb); bottom.add(amb);
  if (Q.sky) { // same palette as buildSkyEnvironment (zenith / ground), linear
    const k = Q.sky.intensity;
    top.add(new THREE.Color(0.32, 0.46, 0.72).multiplyScalar(k));
    bottom.add(new THREE.Color(0.22, 0.20, 0.18).multiplyScalar(k));
  }
  const savedEnv = scene.environment, savedEnvI = scene.environmentIntensity, savedBg = scene.background;
  const userEnv = scene.userData && scene.userData.rtvpEnv;  // 0.8.2: environment.js sky / image
  if (userEnv && userEnv.equirect) {
    scene.environment = userEnv.lighting > 0 ? userEnv.equirect : null;
    scene.environmentIntensity = userEnv.lighting || 1;
    if (userEnv.background !== false) scene.background = userEnv.equirect;  // 0.8.3: light_image keeps the background
    report.environment = userEnv.background === false ? 'scene light image' : 'scene sky / image';
    if (amb.r + amb.g + amb.b > 0) report.ambient_ignored_with_scene_environment = true;
  } else if (top.r + top.g + top.b + bottom.r + bottom.g + bottom.b > 0) {
    if (!cache.ptEnv) cache.ptEnv = new cache.PT.GradientEquirectTexture(64);
    const env = cache.ptEnv;
    if (!env.topColor.equals(top) || !env.bottomColor.equals(bottom)) {
      env.topColor.copy(top); env.bottomColor.copy(bottom); env.exponent = 1; env.update();
    }
    scene.environment = env;
    scene.environmentIntensity = 1;
  } else {
    scene.environment = null;
  }
  return {
    report,
    setBackground: (color) => { if (!(userEnv && userEnv.equirect)) scene.background = color; },
    restore: () => {
      scene.environment = savedEnv; scene.environmentIntensity = savedEnvI; scene.background = savedBg;
      restoreColors();
      for (let i = undo.length - 1; i >= 0; i--) undo[i]();
    }
  };
}

async function renderPathTraced(ctx, Q, frameIdx, capCtx, cache) {
  const { THREE, renderer, scene, W, H } = ctx;
  const PT = await loadPathTracer(THREE, cache);
  const P = Q.pathtrace;
  if (!cache.pt || cache.ptRenderer !== renderer) {
    try { cache.pt?.dispose(); } catch (e) {}
    // The path tracer builds its blue-noise / stratification tables with Math.random() when it is constructed (the
    // generators keep a reference to Math.random). Seed it for the construction so every page and every run gets
    // the same tables: with stableNoise the frames are then reproducible byte for byte.
    const origRandom = Math.random;
    let seed = 0x5eed1234;
    Math.random = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    let pt;
    try { pt = new PT.WebGLPathTracer(renderer); } finally { Math.random = origRandom; }
    pt.renderToCanvas = false; pt.rasterizeScene = false; pt.renderDelay = 0; pt.minSamples = 0; pt.fadeDuration = 0;
    pt.dynamicLowRes = false; pt.tiles.set(1, 1); pt.renderScale = 1; pt.synchronizeRenderSize = true;
    pt.multipleImportanceSampling = true;
    // NOT the library's stableNoise: its seeded stratification draws the light-selection dimension non-uniformly, so
    // the converged image depends on the (uuid) order of the lights (measured: 36.8 vs 32.8 mean for two orders at
    // 512 spp; 34.7 for both without it). Reproducibility comes from seeding Math.random per frame instead (below).
    pt.stableNoise = false;
    cache.pt = pt;
    cache.ptRenderer = renderer;
    cache.ptWarm = false;
  }
  const pt = cache.pt;
  pt.bounces = P.bounces;
  pt.filterGlossyFactor = P.filter_glossy;  // blurs glossy paths after the first diffuse bounce: removes caustic fireflies
  pt.stableNoise = false;
  const nSub = Q.motion_blur ? Q.motion_blur.samples : 1;
  const spp = Math.max(1, Math.ceil(P.samples / nSub));
  const savedPR = renderer.getPixelRatio();
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  let accum = null, rW = W, rH = H, focusUsed = null, report = null, compileMs = 0;
  const tm = { scene_ms: 0, sample_ms: 0, read_ms: 0 };
  const clearTmp = new THREE.Color();
  const t0 = performance.now();
  try {
    for (let si = 0; si < nSub; si++) {
      const dt = Q.motion_blur ? ((si + 0.5) / nSub - 0.5) * Q.motion_blur.shutter : 0;
      const camMesh = ctx.applyFrameState(frameIdx + dt);
      if (!camMesh) continue;
      ctx.prepareShaderRender(camMesh, W, H);
      camMesh.updateMatrixWorld(true);
      // path tracer camera in world space; physical camera when depth of field is on
      let cam = camMesh;
      if (Q.dof && camMesh.isPerspectiveCamera) {
        if (!cache.ptCam) cache.ptCam = new PT.PhysicalCamera();
        cam = cache.ptCam;
        cam.fov = camMesh.fov; cam.aspect = camMesh.aspect; cam.near = camMesh.near; cam.far = camMesh.far;
        cam.zoom = camMesh.zoom; cam.filmGauge = 24 * Math.max(camMesh.aspect, 1); // 24 mm sensor height, like the raster lens
        cam.updateProjectionMatrix();
        cam.matrixAutoUpdate = false;
        cam.matrix.copy(camMesh.matrixWorld);
        cam.matrixWorld.copy(camMesh.matrixWorld);
        const F = (Q.dof.focus === 'auto') ? ctx.resolveFocus(camMesh, frameIdx + dt) : Q.dof.focus;
        focusUsed = F;
        cam.focusDistance = F;
        cam.apertureBlades = 0;
        cam.bokehSize = (12 / Math.tan((camMesh.fov * Math.PI / 180) / 2)) / Q.dof.fstop; // aperture diameter, mm
      }
      renderer.getClearColor(clearTmp);
      const prep = prepareSceneForPathTracing(THREE, scene, Q, cache);
      report = prep.report;
      prep.setBackground(clearTmp.clone().convertSRGBToLinear()); // the stage backdrop, seen by camera rays that miss
      const ts = performance.now();
      try {
        pt.setScene(scene, cam);  // incremental: refits the BVH when only transforms changed
        if (P.debug && !cache.ptDebug) {
          const f = (v) => Math.round(v * 1000) / 1000;
          const lights = [];
          scene.traverse((o) => { if (o.isLight && o.visible && !o.isAmbientLight) lights.push({ type: o.type, name: o.name, i: f(o.intensity), d: o.distance, decay: o.decay, pos: new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).toArray().map(f), tgt: o.target ? new THREE.Vector3().setFromMatrixPosition(o.target.matrixWorld).toArray().map(f) : null }); });
          cache.ptDebug = { materials: (pt._materials || []).map(m => ({ type: m.type, color: m.color?.getHexString?.(), r: f(m.roughness ?? -1), m: f(m.metalness ?? -1), map: !!m.map, side: m.side, tr: m.transparent, op: m.opacity, em: m.emissive?.getHexString?.(), vc: m.vertexColors, flat: m.flatShading, ts: f(m.transmission ?? 0) })), lights,
            meshes: (() => { const a = []; scene.traverseVisible(o => { if (o.isMesh) a.push({ n: o.name, mat: (Array.isArray(o.material) ? 'multi' : o.material?.color?.getHexString?.()), tri: (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3, attrs: Object.keys(o.geometry.attributes).join('+'), groups: o.geometry.groups.length }); }); return a; })() };
        }
      } finally {
        prep.restore();           // the path tracer has copied geometry, materials, lights and environment
      }
      tm.scene_ms += performance.now() - ts;
      const tsm = performance.now();
      let guard = 0, lastSync = 0;
      const gl = renderer.getContext();
      // WebGL finish() does not block in Chrome: without a real sync hundreds of path-tracing samples queue up in one
      // command stream and the GPU watchdog loses the context (the frame reads back black). A fence every few samples
      // bounds the queue; it is polled without blocking the page (WebGL2).
      const gpuSync = async () => {
        if (!gl.fenceSync) { renderer.readRenderTargetPixels(pt.target, 0, 0, 1, 1, new Float32Array(4)); return; }
        const f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        while (gl.getSyncParameter(f, gl.SYNC_STATUS) !== gl.SIGNALED) {
          if (gl.isContextLost()) break;
          await new Promise(r => setTimeout(r, 1));
        }
        gl.deleteSync(f);
      };
      // reproducible and unbiased: the sampler draws its random numbers from a generator seeded by the frame (and
      // sub-frame) index. (Restarting the stratified sampler per frame — like the library's stableNoise — biases the
      // light selection again: 36.8 vs 32.7 for two light orders, so the sampler state just carries on.)
      let rs = (Math.imul((frameIdx * 64 + si) | 0, 0x9E3779B1) ^ 0x5eed) | 0;
      const frameRandom = () => { rs = rs + 0x6D2B79F5 | 0; let t = Math.imul(rs ^ rs >>> 15, 1 | rs); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
      const seededSample = () => {
        const orig = Math.random;
        Math.random = frameRandom;
        try { pt.renderSample(); } finally { Math.random = orig; }
      };
      const sampleLoop = async (target) => {
        while (pt.samples < target && guard++ < spp * 4 + 20000) {
          seededSample();
          if (pt.isCompiling) { const tw = performance.now(); await new Promise(r => setTimeout(r, 25)); compileMs += performance.now() - tw; continue; }
          if (pt.samples - lastSync >= P.sync_every) { lastSync = pt.samples; await gpuSync(); }
          if (gl.isContextLost()) throw new Error('WebGL context lost while path tracing (GPU watchdog); lower samples or resolution');
          if (P.yield_every && guard % P.yield_every === 0) await new Promise(r => setTimeout(r, 0)); // keep the page (and its heartbeat) alive
        }
        await gpuSync();
      };
      if (!cache.ptWarm) {
        // first use of this path tracer: the very first samples after compilation come out different (lazy uniform /
        // texture uploads); render one throw-away sample, then restart, so the first frame equals every later one
        await sampleLoop(1);
        pt.reset();
        lastSync = 0;
        cache.ptWarm = true;
      }
      await sampleLoop(spp);
      if (gl.isContextLost()) throw new Error('WebGL context lost while path tracing (GPU watchdog); lower samples or resolution');
      renderer.getContext().finish();
      tm.sample_ms += performance.now() - tsm;
      const trd = performance.now();
      let tex = pt.target;
      if (P.denoise) {
        if (!cache.ptDenoise) {
          cache.ptDenoise = new PT.DenoiseMaterial({ map: null, sigma: 5.0, kSigma: 1.0, threshold: 0.03 }); // library defaults
          cache.ptDenoise.toneMapped = false;
        }
        if (!cache.ptDnRT || cache.ptDnRT.width !== tex.width || cache.ptDnRT.height !== tex.height) {
          try { cache.ptDnRT?.dispose(); } catch (e) {}
          cache.ptDnRT = new THREE.WebGLRenderTarget(tex.width, tex.height, { type: THREE.FloatType, format: THREE.RGBAFormat,
            minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
        }
        cache.ptDenoise.map = tex.texture;
        if (!cache.ptQuadScene) {
          cache.ptQuadScene = new THREE.Scene();
          cache.ptQuadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
          cache.ptQuadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), cache.ptDenoise));
        }
        const prevRT = renderer.getRenderTarget();
        renderer.setRenderTarget(cache.ptDnRT);
        renderer.render(cache.ptQuadScene, cache.ptQuadCam);
        renderer.setRenderTarget(prevRT);
        tex = cache.ptDnRT;
      }
      rW = tex.width; rH = tex.height;
      if (!cache.ptRead || cache.ptRead.length !== rW * rH * 4) cache.ptRead = new Float32Array(rW * rH * 4);
      if (!accum || accum.length !== rW * rH * 3) accum = new Float32Array(rW * rH * 3);
      renderer.readRenderTargetPixels(tex, 0, 0, rW, rH, cache.ptRead);
      const rd = cache.ptRead;
      for (let p = 0, a = 0; p < rd.length; p += 4, a += 3) {
        accum[a] += rd[p]; accum[a + 1] += rd[p + 1]; accum[a + 2] += rd[p + 2];
      }
      tm.read_ms += performance.now() - trd;
    }
  } finally {
    renderer.setPixelRatio(savedPR);
  }
  const k = Math.max(1, Math.round(rW / W));
  const ptAccum = accum || new Float32Array(W * H * 3);
  const ev = Q.post ? await writePost(ctx, Q, cache, capCtx, ptAccum, rW, rH, k, nSub, frameIdx)
    : writeOutput(ctx, Q, cache, capCtx, ptAccum, rW, rH, k, nSub);
  if (!cache.ptGpu) {
    try {
      const gl = renderer.getContext(); const e = gl.getExtension('WEBGL_debug_renderer_info');
      cache.ptGpu = e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    } catch (e) { cache.ptGpu = 'unknown'; }
  }
  return { ssaa: k, samples: spp * nSub, float: true, focus: focusUsed, exposure_ev: Math.round(ev * 1000) / 1000,
           pathtrace: { gpu: cache.ptGpu, spp_per_subframe: spp, subframes: nSub, bounces: P.bounces, denoise: P.denoise,
                        seconds: Math.round((performance.now() - t0) / 10) / 100, shader_compile_wait_s: Math.round(compileMs / 10) / 100,
                        ...(P.debug ? { debug: cache.ptDebug } : {}),
                        scene_s: Math.round(tm.scene_ms) / 1000, sampling_s: Math.round(tm.sample_ms - compileMs) / 1000,
                        readback_s: Math.round(tm.read_ms) / 1000,
                        ...(report || {}) } };
}
