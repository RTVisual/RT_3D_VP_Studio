/* RT 3D VP Studio — film / look LUTs for the beauty (shader) pass (0.8.5). No side effects at import time
 * (ComfyUI imports every web/js/*.js into its own page).
 *
 * Every LUT declares the colour space it expects as input; the renderer converts to it (render_quality.js):
 *
 *   space 'log'      motion-picture negative / print-film emulations. Input: scene-linear light (after exposure) encoded
 *                    to a Cineon-style log (13 stops, 18 % grey at 0.5). The film's own characteristic curve is the tone
 *                    map, so these replace the colour tone map (PBR Neutral / AgX / ACES). From a display-referred render
 *                    ("none" colour) the pixels are linearised (inverse sRGB) first.
 *   space 'display'  still-film and creative looks. Input / output: display-referred sRGB (0..1), applied after the tone
 *                    map and the sRGB transfer.
 *
 * Output is always display-referred sRGB. The looks are procedural approximations of the stocks' published character
 * (contrast, colour balance, saturation) — not the manufacturers' LUTs. Each one is baked once into a 33³ 3D LUT and
 * applied by trilinear lookup. toCubeText() writes the same table as a .cube file for other tools.
 *
 * 0.8.7 user LUT files: key 'file:<path under input/3d_assets>' (.cube with LUT_3D_SIZE / DOMAIN_MIN / DOMAIN_MAX, or
 * .3dl), space 'display' (sRGB in, sRGB out — what creative / Rec.709 LUTs expect). Loaded with ensureLut() before use;
 * getFilmLut() then returns them like the built-in ones.
 */

const LUT_SIZE = 33;

// ---------------------------------------------------------------------------------------------------- definitions
// log stocks: per-channel sigmoid "print" curve over stops relative to 18 % grey.
//   contrast: slope per stop, pivot: per-channel stop offset (+ = channel darker), black/white: display floor / ceiling,
//   sat: saturation in display, tint: [shadow rgb, highlight rgb] additive tints, exp: overall stop shift
// display looks: wb gains, lift / gamma / gain, contrast around 0.5, sat, fade, split tone, hue tweaks, mono
const DEFS = {
  // --- still film (display)
  portra400: { label: 'Kodak Portra 400', space: 'display',
    wb: [1.04, 1.0, 0.94], contrast: 0.9, sat: 0.9, fade: 0.035, gain: 0.98,
    split: { shadow: [0.0, 0.01, 0.025], highlight: [0.035, 0.018, -0.01] }, skin: 0.06 },
  portra160: { label: 'Kodak Portra 160', space: 'display',
    wb: [1.02, 1.0, 0.97], contrast: 0.86, sat: 0.85, fade: 0.04, gain: 0.97,
    split: { shadow: [0.0, 0.012, 0.02], highlight: [0.025, 0.015, 0.0] }, skin: 0.05 },
  velvia50: { label: 'Fuji Velvia 50', space: 'display',
    wb: [1.0, 1.0, 1.03], contrast: 1.28, sat: 1.5, gamma: 1.06,
    split: { shadow: [0.0, -0.01, 0.025], highlight: [0.01, 0.0, -0.015] }, hue: { green: 1.25, blue: 1.2, red: 1.1 } },
  velvia100: { label: 'Fuji Velvia 100', space: 'display',
    wb: [1.0, 1.0, 1.02], contrast: 1.2, sat: 1.38, gamma: 1.04,
    split: { shadow: [0.0, -0.005, 0.02], highlight: [0.008, 0.004, -0.01] }, hue: { green: 1.18, blue: 1.15, red: 1.06 } },
  kodachrome25: { label: 'Kodak Kodachrome 25', space: 'display',
    wb: [1.03, 1.0, 0.95], contrast: 1.18, sat: 1.22, gamma: 1.05,
    split: { shadow: [-0.01, 0.0, 0.02], highlight: [0.03, 0.02, -0.02] }, hue: { red: 1.2, blue: 1.12, green: 0.95 } },
  kodachrome64: { label: 'Kodak Kodachrome 64', space: 'display',
    wb: [1.05, 1.0, 0.93], contrast: 1.14, sat: 1.15, gamma: 1.03, fade: 0.01,
    split: { shadow: [-0.005, 0.0, 0.018], highlight: [0.035, 0.022, -0.02] }, hue: { red: 1.16, blue: 1.08 } },
  // --- motion-picture negative + print (log)
  vision3_250d: { label: 'Kodak Vision3 250D', space: 'log',
    contrast: 0.52, pivot: [-0.05, 0.0, 0.08], black: 0.035, white: 0.965, sat: 0.97, exp: 0.1,
    tint: [[0.0, 0.006, 0.012], [0.012, 0.006, -0.008]] },
  vision3_500t: { label: 'Kodak Vision3 500T', space: 'log',
    contrast: 0.5, pivot: [0.12, 0.0, -0.14], black: 0.04, white: 0.955, sat: 0.94, exp: 0.15,
    tint: [[-0.008, 0.01, 0.022], [0.01, 0.004, -0.004]] },
  kodak2383: { label: 'Kodak 2383', space: 'log',
    contrast: 0.62, pivot: [-0.04, 0.0, 0.06], black: 0.02, white: 0.97, sat: 1.06,
    tint: [[-0.01, 0.008, 0.018], [0.018, 0.008, -0.012]] },
  kodak2393: { label: 'Kodak 2393', space: 'log',
    contrast: 0.68, pivot: [-0.05, 0.0, 0.05], black: 0.012, white: 0.975, sat: 1.12,
    tint: [[-0.012, 0.006, 0.02], [0.02, 0.01, -0.012]] },
  fuji3513: { label: 'Fujifilm 3513', space: 'log',
    contrast: 0.6, pivot: [0.0, -0.03, 0.02], black: 0.022, white: 0.97, sat: 1.04,
    tint: [[-0.006, 0.012, 0.014], [0.008, 0.01, -0.004]] },
  fuji3510: { label: 'Fujifilm 3510', space: 'log',
    contrast: 0.54, pivot: [0.02, -0.02, -0.01], black: 0.03, white: 0.965, sat: 0.98,
    tint: [[-0.008, 0.01, 0.02], [0.004, 0.008, 0.0]] },
  cinestill800t: { label: 'CineStill 800T', space: 'log',
    contrast: 0.56, pivot: [0.08, 0.02, -0.16], black: 0.03, white: 0.96, sat: 1.1, exp: 0.2,
    tint: [[-0.012, 0.012, 0.03], [0.03, -0.004, 0.01]] },
  // --- creative looks (display)
  teal_orange: { label: 'Teal & Orange', space: 'display',
    contrast: 1.1, sat: 1.08,
    split: { shadow: [-0.035, 0.015, 0.045], highlight: [0.045, 0.012, -0.04] }, tealOrange: 0.35 },
  dark_moody: { label: 'Dark Moody', space: 'display',
    contrast: 1.12, sat: 0.72, gamma: 1.18, gain: 0.92,
    split: { shadow: [-0.01, 0.012, 0.018], highlight: [0.01, 0.006, -0.006] } },
  warm_vintage: { label: 'Warm Vintage', space: 'display',
    wb: [1.07, 1.0, 0.86], contrast: 0.92, sat: 0.82, fade: 0.07, gain: 0.94,
    split: { shadow: [0.02, 0.01, -0.01], highlight: [0.03, 0.02, -0.02] } },
  bleach_bypass: { label: 'Bleach Bypass', space: 'display',
    contrast: 1.32, sat: 0.45, bleach: 0.55, gamma: 1.04 },
  pastel_film: { label: 'Pastel Film', space: 'display',
    contrast: 0.8, sat: 0.74, fade: 0.1, gain: 0.97, gamma: 0.92,
    split: { shadow: [0.0, 0.02, 0.016], highlight: [0.03, 0.006, 0.02] } },
  black_white: { label: 'Black & White', space: 'display',
    mono: [0.3, 0.59, 0.11], contrast: 1.16, gamma: 1.02 },
};

export const LUT_KEYS = Object.freeze(['none', ...Object.keys(DEFS)]);
export const LUT_LABELS = Object.freeze(Object.fromEntries([['none', '无'], ...Object.entries(DEFS).map(([k, d]) => [k, d.label])]));
export const LUT_SPACE_LABELS = Object.freeze({ log: 'Cineon Log（场景线性）→ sRGB，替代色调映射', display: 'sRGB 显示空间，在色调映射之后' });

// a relative path under input/3d_assets: no leading slash, no '..' segment, .cube or .3dl
const FILE_LUT_RE = /^file:(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[^\\\0]+\.(?:cube|3dl)$/i;
export const isFileLut = (k) => typeof k === 'string' && FILE_LUT_RE.test(k);

/** 'kodak 2383' / 'Kodak2383' / 'kodak2383' -> 'kodak2383'; 'file:luts/My Look.cube' kept (path checked); unknown -> 'none'. */
export function normalizeLutKey(v) {
  if (v == null || v === false) return 'none';
  const raw = String(v).trim();
  if (/^file:/i.test(raw)) {
    const k = 'file:' + raw.slice(5).trim().replace(/\\/g, '/').replace(/^3d_assets\//, '');
    return isFileLut(k) ? k : 'none';
  }
  const s = raw.toLowerCase().replace(/[\s&_\-.]+/g, '');
  if (!s || s === 'none' || s === 'off') return 'none';
  for (const k of Object.keys(DEFS)) {
    if (k.replace(/_/g, '') === s || DEFS[k].label.toLowerCase().replace(/[\s&_\-.]+/g, '').endsWith(s)
        || DEFS[k].label.toLowerCase().replace(/[\s&_\-.]+/g, '') === s) return k;
  }
  return 'none';
}

export function lutSpace(key) { return isFileLut(key) ? 'display' : (DEFS[key]?.space || null); }

/** Display name: the built-in label, or the file name of a user LUT. */
export function lutLabel(key) {
  if (isFileLut(key)) return key.slice(5).split('/').pop();
  return LUT_LABELS[key] || LUT_LABELS.none;
}

// ---------------------------------------------------------------------------------------------------- colour helpers
const clamp01 = (x) => (x < 0 ? 0 : (x > 1 ? 1 : x));
export const LOG_STOPS = 13;   // log encoding covers 18 % grey ± 6.5 stops
export const linearToFilmLog = (c) => clamp01((Math.log2(Math.max(c, 1e-6) / 0.18) + LOG_STOPS / 2) / LOG_STOPS);
export const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function applySat(rgb, s) {
  const y = luma(rgb[0], rgb[1], rgb[2]);
  return [y + (rgb[0] - y) * s, y + (rgb[1] - y) * s, y + (rgb[2] - y) * s];
}

// smooth S curve around 0.5 (contrast 1 = identity)
function sCurve(x, c) {
  if (c === 1) return x;
  const t = clamp01(x);
  const k = Math.max(0.05, c);
  return t < 0.5 ? 0.5 * Math.pow(2 * t, k) : 1 - 0.5 * Math.pow(2 * (1 - t), k);
}

function rgbToHue(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d < 1e-6) return { h: 0, s: 0 };
  let h;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: d / Math.max(mx, 1e-6) };
}
// weight of a hue band (degrees) with a soft 60° falloff
const hueW = (h, centre) => { const d = Math.abs(((h - centre + 540) % 360) - 180); return d >= 60 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * d / 60); };

function evalDisplay(d, r, g, b) {
  let c = [r, g, b];
  if (d.wb) c = [c[0] * d.wb[0], c[1] * d.wb[1], c[2] * d.wb[2]];
  if (d.gamma) c = c.map(v => Math.pow(clamp01(v), d.gamma));
  if (d.mono) {
    const y = d.mono[0] * c[0] + d.mono[1] * c[1] + d.mono[2] * c[2];
    c = [y, y, y];
  }
  if (d.hue || d.tealOrange || d.skin) {
    const { h, s } = rgbToHue(c[0], c[1], c[2]);
    let f = 1;
    if (d.hue) f += (d.hue.red ? (d.hue.red - 1) * hueW(h, 0) : 0) + (d.hue.green ? (d.hue.green - 1) * hueW(h, 120) : 0)
      + (d.hue.blue ? (d.hue.blue - 1) * hueW(h, 220) : 0);
    if (f !== 1) c = applySat(c, f);
    if (d.tealOrange) {
      // pull skin / warm hues toward orange and cool hues toward teal
      const warm = hueW(h, 30) * s * d.tealOrange, cool = (hueW(h, 200) + hueW(h, 140) * 0.5) * s * d.tealOrange;
      c = [c[0] + 0.06 * warm - 0.05 * cool, c[1] + 0.015 * warm + 0.02 * cool, c[2] - 0.06 * warm + 0.05 * cool];
    }
    if (d.skin) {
      const w = hueW(h, 25) * s * d.skin;
      c = [c[0] + 0.5 * w * 0.1, c[1] + 0.2 * w * 0.1, c[2] - 0.2 * w * 0.1];
    }
  }
  if (d.bleach) {
    const y = luma(c[0], c[1], c[2]);
    const ov = (x) => (y < 0.5 ? 2 * x * y : 1 - 2 * (1 - x) * (1 - y));
    c = c.map(v => v + (ov(v) - v) * d.bleach);
  }
  if (d.contrast && d.contrast !== 1) c = c.map(v => sCurve(v, d.contrast));
  if (d.sat !== undefined && !d.mono) c = applySat(c, d.sat);
  if (d.split) {
    const y = clamp01(luma(c[0], c[1], c[2]));
    const sh = (1 - y) * (1 - y), hi = y * y;
    c = c.map((v, i) => v + d.split.shadow[i] * sh * 2 + d.split.highlight[i] * hi * 2);
  }
  if (d.gain) c = c.map(v => v * d.gain);
  if (d.fade) c = c.map(v => d.fade + v * (1 - d.fade));
  return c.map(clamp01);
}

// log input (0..1 on the 13-stop axis) -> display sRGB through a per-channel sigmoid print curve
function evalLog(d, lr, lg, lb) {
  const stops = [lr, lg, lb].map(v => v * LOG_STOPS - LOG_STOPS / 2 + (d.exp || 0));
  const lo = d.black, hi = d.white;
  // calibrated so 18 % grey (0 stops) lands near display 0.46 (sRGB of linear 0.18) before the per-channel pivots
  const mid = Math.log((0.46 - lo) / (hi - 0.46));
  let c = stops.map((s, i) => {
    const x = d.contrast * 3.2 * (s - (d.pivot ? d.pivot[i] : 0)) / 2.5 + mid;
    return lo + (hi - lo) / (1 + Math.exp(-x));
  });
  if (d.sat !== undefined) c = applySat(c, d.sat);
  if (d.tint) {
    const y = clamp01(luma(c[0], c[1], c[2]));
    const sh = (1 - y) * (1 - y), hiW = y * y;
    c = c.map((v, i) => v + d.tint[0][i] * sh * 2 + d.tint[1][i] * hiW * 2);
  }
  return c.map(clamp01);
}

/** One colour through a look, in the look's input space (see the header). */
export function evalLook(key, r, g, b) {
  const d = DEFS[key];
  if (!d) return [r, g, b];
  return d.space === 'log' ? evalLog(d, r, g, b) : evalDisplay(d, r, g, b);
}

// ---------------------------------------------------------------------------------------------------- 3D LUT
const cache = new Map();

/** Baked 33³ table (Float32Array, r fastest, like .cube) + its input space; null for 'none' / unknown / a user LUT
 *  file that ensureLut() has not loaded. */
export function getFilmLut(key) {
  const k = normalizeLutKey(key);
  if (k === 'none') return null;
  if (cache.has(k)) return cache.get(k);
  if (isFileLut(k)) return null;
  const N = LUT_SIZE;
  const t = new Float32Array(N * N * N * 3);
  let o = 0;
  for (let bi = 0; bi < N; bi++) {
    for (let gi = 0; gi < N; gi++) {
      for (let ri = 0; ri < N; ri++) {
        const out = evalLook(k, ri / (N - 1), gi / (N - 1), bi / (N - 1));
        t[o++] = out[0]; t[o++] = out[1]; t[o++] = out[2];
      }
    }
  }
  const lut = { key: k, label: DEFS[k].label, space: DEFS[k].space, size: N, table: t };
  cache.set(k, lut);
  return lut;
}

/** 0.8.7: a LUT table -> 3D texture (r fastest, then g, then b = x, y, z), the one texture every GPU path samples:
 *  the WebGL viewport preview (render_fx.js, RGBA8) and WebGPU renders (webgpu_look.js, half float: no 8-bit
 *  banding, and filterable on WebGPU without the float32-filterable feature). The CPU render path uses sampleLut(). */
export function lutTexture(THREE, lut, { half = false } = {}) {
  const N = lut.size, t = lut.table;
  const data = half ? new Uint16Array(N * N * N * 4) : new Uint8Array(N * N * N * 4);
  const one = half ? THREE.DataUtils.toHalfFloat(1) : 255;
  for (let i = 0, j = 0; i < t.length; i += 3, j += 4) {
    for (let c = 0; c < 3; c++) {
      const v = Math.min(1, Math.max(0, t[i + c]));
      data[j + c] = half ? THREE.DataUtils.toHalfFloat(v) : Math.round(v * 255);
    }
    data[j + 3] = one;
  }
  const tex = new THREE.Data3DTexture(data, N, N, N);
  tex.format = THREE.RGBAFormat;
  tex.type = half ? THREE.HalfFloatType : THREE.UnsignedByteType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

/** Trilinear lookup; input in the LUT's space (0..1), output display sRGB (0..1). `out` (length 3) is reused. */
export function sampleLut(lut, r, g, b, out = [0, 0, 0]) {
  const N = lut.size, t = lut.table, M = N - 1;
  if (lut.domain) {  // .cube DOMAIN_MIN / DOMAIN_MAX
    const [lo, hi] = lut.domain;
    r = (r - lo[0]) / (hi[0] - lo[0]); g = (g - lo[1]) / (hi[1] - lo[1]); b = (b - lo[2]) / (hi[2] - lo[2]);
  }
  const fr = clamp01(r) * M, fg = clamp01(g) * M, fb = clamp01(b) * M;
  const r0 = Math.min(M - 1, fr | 0), g0 = Math.min(M - 1, fg | 0), b0 = Math.min(M - 1, fb | 0);
  const dr = fr - r0, dg = fg - g0, db = fb - b0;
  const idx = (ri, gi, bi) => ((bi * N + gi) * N + ri) * 3;
  for (let ch = 0; ch < 3; ch++) {
    const c000 = t[idx(r0, g0, b0) + ch], c100 = t[idx(r0 + 1, g0, b0) + ch];
    const c010 = t[idx(r0, g0 + 1, b0) + ch], c110 = t[idx(r0 + 1, g0 + 1, b0) + ch];
    const c001 = t[idx(r0, g0, b0 + 1) + ch], c101 = t[idx(r0 + 1, g0, b0 + 1) + ch];
    const c011 = t[idx(r0, g0 + 1, b0 + 1) + ch], c111 = t[idx(r0 + 1, g0 + 1, b0 + 1) + ch];
    const c00 = c000 + (c100 - c000) * dr, c10 = c010 + (c110 - c010) * dr;
    const c01 = c001 + (c101 - c001) * dr, c11 = c011 + (c111 - c011) * dr;
    const c0 = c00 + (c10 - c00) * dg, c1 = c01 + (c11 - c01) * dg;
    out[ch] = c0 + (c1 - c0) * db;
  }
  return out;
}

/** Apply a display-space-or-log LUT to an 8-bit RGBA canvas image (display-referred sRGB pixels). */
export function applyLutToImageData(lut, data) {
  const tmp = [0, 0, 0];
  const log = lut.space === 'log';
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    if (log) { r = linearToFilmLog(srgbToLinear(r)); g = linearToFilmLog(srgbToLinear(g)); b = linearToFilmLog(srgbToLinear(b)); }
    sampleLut(lut, r, g, b, tmp);
    data[i] = Math.round(tmp[0] * 255); data[i + 1] = Math.round(tmp[1] * 255); data[i + 2] = Math.round(tmp[2] * 255);
  }
}

/** The baked table as an Adobe / Resolve .cube text (input space noted in the title comment). */
export function toCubeText(key) {
  const lut = getFilmLut(key);
  if (!lut) return '';
  const lines = [`TITLE "RT 3D VP ${lut.label}"`, `# input: ${lut.space === 'log' ? `scene-linear -> log2(x/0.18) over ${LOG_STOPS} stops, 0.5 = 18% grey` : 'display sRGB'}; output: display sRGB`,
    `LUT_3D_SIZE ${lut.size}`];
  for (let i = 0; i < lut.table.length; i += 3) lines.push(`${lut.table[i].toFixed(6)} ${lut.table[i + 1].toFixed(6)} ${lut.table[i + 2].toFixed(6)}`);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------------- user LUT files
/** .cube (Adobe / Resolve: LUT_3D_SIZE, optional DOMAIN_MIN / DOMAIN_MAX, r fastest) or .3dl (grid line, then integer
 *  rows with b fastest; output bit depth from the largest value) -> {size, table (r fastest), domain?}. Throws on 1D
 *  LUTs and malformed files. */
export function parseLutText(text, name = '') {
  return /\.3dl$/i.test(name) ? parse3dl(String(text)) : parseCube(String(text));
}

function parseCube(text) {
  let size = 0, lo = [0, 0, 0], hi = [1, 1, 1];
  const v = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s[0] === '#') continue;
    const w = s.split(/\s+/);
    if (/^[-+.\d]/.test(w[0])) { if (w.length >= 3) v.push(+w[0], +w[1], +w[2]); continue; }
    const kw = w[0].toUpperCase();
    if (kw === 'LUT_3D_SIZE') size = parseInt(w[1], 10);
    else if (kw === 'LUT_1D_SIZE') throw new Error('1D .cube LUTs are not supported (3D only)');
    else if (kw === 'DOMAIN_MIN') lo = w.slice(1, 4).map(Number);
    else if (kw === 'DOMAIN_MAX') hi = w.slice(1, 4).map(Number);
  }
  if (!(size >= 2 && size <= 256)) throw new Error('.cube: missing or bad LUT_3D_SIZE');
  if (v.length !== size ** 3 * 3) throw new Error(`.cube: LUT_3D_SIZE ${size} needs ${size ** 3} rows, found ${v.length / 3}`);
  if (!v.every(Number.isFinite) || ![...lo, ...hi].every(Number.isFinite) || lo.length < 3 || hi.length < 3 || hi.some((x, i) => !(x > lo[i]))) {
    throw new Error('.cube: non-numeric values or a bad DOMAIN_MIN / DOMAIN_MAX');
  }
  const identityDomain = lo.every((x) => x === 0) && hi.every((x) => x === 1);
  return { size, table: Float32Array.from(v), ...(identityDomain ? {} : { domain: [lo, hi] }) };
}

function parse3dl(text) {
  let grid = null;
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s[0] === '#' || /[a-z]/i.test(s)) continue;  // comments and headers ("3DMESH", "Mesh 4 12", "LUT8", ...)
    const w = s.split(/\s+/).map(Number);
    if (!grid) { if (w.length !== 3) grid = w; continue; }  // the grid line (17 / 33 / 65 points; a 3-point grid is not supported)
    if (w.length === 3) rows.push(w);
  }
  if (!grid) throw new Error('.3dl: missing the grid line');
  const N = grid.length;
  if (rows.length !== N ** 3) throw new Error(`.3dl: a ${N}-point grid needs ${N ** 3} rows, found ${rows.length}`);
  let maxV = 0;
  for (const r of rows) { if (!r.every(Number.isFinite)) throw new Error('.3dl: non-numeric values'); maxV = Math.max(maxV, r[0], r[1], r[2]); }
  const scale = 1 / (2 ** Math.max(1, Math.ceil(Math.log2(maxV + 1))) - 1);  // 1023 -> 10 bit, 4095 -> 12 bit
  const t = new Float32Array(N ** 3 * 3);
  rows.forEach((r, i) => {
    const bi = i % N, gi = Math.floor(i / N) % N, ri = Math.floor(i / (N * N));
    const o = ((bi * N + gi) * N + ri) * 3;
    t[o] = r[0] * scale; t[o + 1] = r[1] * scale; t[o + 2] = r[2] * scale;
  });
  return { size: N, table: t };
}

const pending = new Map();

/** Make a LUT usable by getFilmLut(): built-in keys at once, user files fetched from the server and parsed once per
 *  page. Resolves the LUT (null for 'none'); rejects with a readable error (missing file, bad format).
 *  shortcut: a file replaced under the same name is picked up only by a new page (reload), when that matters add a
 *  size / mtime check. */
export async function ensureLut(key) {
  const k = normalizeLutKey(key);
  if (!isFileLut(k)) return getFilmLut(k);
  if (cache.has(k)) return cache.get(k);
  if (!pending.has(k)) {
    pending.set(k, (async () => {
      const rel = k.slice(5);
      const r = await fetch('/rt_3d_vp/serve_3d?file=' + encodeURIComponent('3d_assets/' + rel));
      if (!r.ok) throw new Error(`LUT file not found: input/3d_assets/${rel}`);
      let parsed;
      try { parsed = parseLutText(await r.text(), rel); } catch (e) { throw new Error(`LUT ${rel}: ${e.message}`); }
      const lut = { key: k, label: lutLabel(k), space: 'display', ...parsed };
      cache.set(k, lut);
      return lut;
    })().finally(() => pending.delete(k)));
  }
  return pending.get(k);
}

let userKeys = [];
/** Re-list the .cube / .3dl files under input/3d_assets (server); returns their keys. */
export async function refreshUserLuts() {
  try {
    const j = await (await fetch('/rt_3d_vp/assets/files?kind=lut')).json();
    userKeys = (j.files || []).filter((f) => f.kind === 'lut').map((f) => normalizeLutKey('file:' + f.file)).filter(isFileLut);
  } catch (e) { /* no server (tests): keep the last list */ }
  return userKeys;
}

/** Every selectable key: 'none', the built-in looks, then the user files from the last refreshUserLuts(). */
export function lutKeys() { return [...LUT_KEYS, ...userKeys]; }
