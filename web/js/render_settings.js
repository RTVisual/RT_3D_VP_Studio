/* RT 3D VP Studio — beauty-pass render settings shared by the standalone render panel and 🎬Shots out.
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 *
 * The UI edits four independent settings; one-click presets only fill them in:
 *   method        raster | pathtrace (+ samples)
 *   ssaa          1-4 supersampling (raster only; path tracing anti-aliases through its own samples)
 *   effects       motion_blur, dof (+ fstop), sky; 0.8.5: ao (N8AO), soft_shadows (accumulated), smaa (raster only)
 *   color         none (display-referred, as in the editor) | neutral (Khronos PBR Neutral) | agx | aces
 *                 (+ exposure: 'auto' | EV) and lut: a film / look LUT (film_luts.js, 'none' = off)
 *
 * settingsToQuality() turns them into the `quality` object every render entry point takes (render_quality.js,
 * rtvp.py --quality, MCP rt_render_shot, Shots out groups[].quality). The presets map to exactly the objects of
 * rt_vp/render_request.py QUALITY_PRESETS, so a preset renders byte-identical to before.
 */

import { LUT_KEYS, LUT_LABELS, normalizeLutKey, lutLabel, lutKeys, refreshUserLuts } from './film_luts.js?v=0.8.7&r=1';

export { LUT_KEYS, LUT_LABELS, lutLabel, lutKeys, refreshUserLuts };

export const DEFAULT_SETTINGS = Object.freeze({
  method: 'raster', samples: 256, ssaa: 1, motion_blur: false, dof: false, fstop: 2.8, sky: false,
  color: 'none', exposure: 'auto', lut: 'none', ao: false, soft_shadows: false, smaa: false
});

export const PRESETS = Object.freeze({
  draft: { ...DEFAULT_SETTINGS },
  high: { ...DEFAULT_SETTINGS, ssaa: 3 },
  cinema: { ...DEFAULT_SETTINGS, ssaa: 2, motion_blur: true },
  film: { ...DEFAULT_SETTINGS, ssaa: 2, motion_blur: true, color: 'agx' },
  pathtrace: { ...DEFAULT_SETTINGS, method: 'pathtrace', color: 'agx' }
});
export const PRESET_KEYS = Object.freeze(['draft', 'high', 'cinema', 'film', 'pathtrace']);
export const PRESET_LABELS = Object.freeze({
  draft: '草稿', high: '高', cinema: '电影', film: '胶片', pathtrace: '路径追踪', custom: '自定义'
});
export const COLOR_KEYS = Object.freeze(['none', 'neutral', 'agx', 'aces']);
export const COLOR_LABELS = Object.freeze({ none: '原样', neutral: 'PBR Neutral', agx: 'AgX', aces: 'ACES' });

const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const clampNum = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

/** Fill in defaults and enforce the rules (path tracing has no "none" colour: it is linear light). */
export function normalizeSettings(s) {
  const o = { ...DEFAULT_SETTINGS, ...(s && typeof s === 'object' ? s : {}) };
  o.method = o.method === 'pathtrace' ? 'pathtrace' : 'raster';
  o.samples = clampInt(o.samples, 1, 16384, 256);
  o.ssaa = clampInt(o.ssaa, 1, 4, 1);
  o.motion_blur = !!o.motion_blur;
  o.dof = !!o.dof;
  o.fstop = clampNum(o.fstop, 0.7, 64, 2.8);
  o.sky = !!o.sky;
  o.color = COLOR_KEYS.includes(o.color) ? o.color : 'none';
  if (o.method === 'pathtrace' && o.color === 'none') o.color = 'agx';
  o.exposure = (o.exposure === 'auto' || o.exposure === '' || o.exposure == null) ? 'auto' : clampNum(o.exposure, -10, 10, 0);
  o.lut = normalizeLutKey(o.lut);
  o.ao = !!o.ao && o.method !== 'pathtrace';            // the path tracer has real occlusion and soft shadows
  o.soft_shadows = !!o.soft_shadows && o.method !== 'pathtrace';
  o.smaa = !!o.smaa && o.method !== 'pathtrace';
  return o;
}

/**
 * Settings -> quality object (null = the plain Shots out render). `base` is the previous quality object: advanced
 * fields the UI does not show (motion-blur samples / shutter, focus, lens samples, sky intensity, bounces, denoise)
 * are carried over from it instead of being reset.
 */
export function settingsToQuality(s, base) {
  const S = normalizeSettings(s);
  const B = base && typeof base === 'object' ? base : {};
  const pick = (k, d) => (B[k] && typeof B[k] === 'object' ? { ...d, ...B[k] } : d);
  if (S.method === 'raster' && S.ssaa === 1 && !S.motion_blur && !S.dof && !S.sky && S.color === 'none' && S.lut === 'none'
      && !S.ao && !S.soft_shadows && !S.smaa) return null;
  const q = {};
  if (S.method === 'pathtrace') {
    const pt = pick('pathtrace', { samples: 256, bounces: 6, denoise: true });
    pt.samples = S.samples;
    q.pathtrace = pt;
  } else {
    q.ssaa = S.ssaa;
  }
  if (S.motion_blur) q.motion_blur = pick('motion_blur', { samples: 8, shutter: 0.5 });
  if (S.dof) q.dof = { ...pick('dof', { focus: 'auto' }), fstop: S.fstop };
  if (S.sky) q.sky = pick('sky', { intensity: 0.6 });
  if (S.color === 'none') q.highlight_rolloff = true;  // float pipeline: soft shoulder instead of hard clipping
  else q.color = { mode: S.color, exposure: S.exposure };
  if (S.lut !== 'none') q.lut = S.lut;
  if (S.ao) q.ao = (B.ao && typeof B.ao === 'object') ? { ...B.ao } : true;
  if (S.soft_shadows) q.soft_shadows = (B.soft_shadows && typeof B.soft_shadows === 'object') ? { ...B.soft_shadows } : true;
  if (S.smaa) q.smaa = true;
  return q;
}

/** Quality object or preset name -> settings (for loading a saved config into the UI). */
export function qualityToSettings(q) {
  if (q == null || q === '' || q === false) return { ...PRESETS.draft };
  if (typeof q === 'string') return { ...(PRESETS[q.trim().toLowerCase()] || PRESETS.draft) };
  if (typeof q !== 'object') return { ...PRESETS.draft };
  const pt = q.pathtrace;
  const col = q.color;
  const colObj = typeof col === 'string' ? { mode: col } : (col && typeof col === 'object' ? col : null);
  return normalizeSettings({
    method: pt ? 'pathtrace' : 'raster',
    samples: pt ? (typeof pt === 'number' ? pt : (pt.samples ?? 256)) : 256,
    ssaa: q.ssaa ?? 2,  // render_quality.js defaults a quality object without ssaa to 2x
    motion_blur: !!q.motion_blur,
    dof: !!q.dof,
    fstop: (q.dof && typeof q.dof === 'object' && q.dof.fstop) || 2.8,
    sky: !!q.sky,
    color: colObj ? String(colObj.mode || 'neutral').toLowerCase() : (pt ? 'neutral' : 'none'),
    exposure: colObj && colObj.exposure !== undefined ? colObj.exposure : 'auto',
    lut: q.lut || 'none',
    ao: !!q.ao, soft_shadows: !!q.soft_shadows, smaa: !!q.smaa
  });
}

/** Which preset these settings are ('custom' when none matches). */
export function matchPreset(s) {
  const S = normalizeSettings(s);
  for (const k of PRESET_KEYS) {
    const P = normalizeSettings(PRESETS[k]);
    const same = ['method', 'motion_blur', 'dof', 'sky', 'color'].every(f => P[f] === S[f])
      && (S.method === 'pathtrace' ? S.samples === P.samples : S.ssaa === P.ssaa)
      && S.exposure === 'auto' && S.lut === 'none' && !S.ao && !S.soft_shadows && !S.smaa;
    if (same) return k;
  }
  return 'custom';
}

/** Short human summary, e.g. "光栅 2× · 运动模糊 · AgX 自动曝光". */
export function describeSettings(s) {
  const S = normalizeSettings(s);
  const parts = [S.method === 'pathtrace' ? `路径追踪 ${S.samples} 采样` : `光栅 ${S.ssaa}×`];
  if (S.motion_blur) parts.push('运动模糊');
  if (S.dof) parts.push(`景深 f/${S.fstop}`);
  if (S.sky) parts.push('天空光');
  if (S.ao) parts.push('AO');
  if (S.soft_shadows) parts.push('柔和阴影');
  if (S.smaa) parts.push('SMAA');
  parts.push(S.color === 'none' ? '原样色彩' : `${COLOR_LABELS[S.color]} ${S.exposure === 'auto' ? '自动曝光' : `${S.exposure > 0 ? '+' : ''}${S.exposure} EV`}`);
  if (S.lut !== 'none') parts.push(`LUT ${lutLabel(S.lut)}`);
  return parts.join(' · ');
}
