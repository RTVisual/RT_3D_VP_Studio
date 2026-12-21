// vfx — built-in RTVP scene module (0.9.2): the effects of Eteru-ThreeJS-VFX on the stage.
// Eteru-ThreeJS-VFX is by SunneV, Apache-2.0 (https://github.com/SunneV/Eteru-ThreeJS-VFX). None of it ships with
// RTVP: its effect renderer (dist/effect.mjs of the release pinned in rt_vp/data/github_catalog.json, the file the
// studio's "Three.js module" export is made from) is fetched on first use into input/3d_assets/scenes/vfx/eteru/
// (library item eteru:runtime) and keeps its own licence header.
//
// What to play, one of:
//   file: 'eteru/assets/showcase/golden-loom.vfx.json'   a document file below this module's folder
//                               (input/3d_assets/scenes/vfx/). The library's ready-made ones (rt_library kind module,
//                               ids eteru:<name>) are fetched on first use; your own: "JSON project" saved from the studio
//   doc: {...}                  the document itself: eteru-vfx/1 built from blocks (blk-*, reference: library item
//                               eteru:blocks), or a JSON project
//   effect: 'my-effect.mjs'     a "Three.js module" exported from the studio, next to this module
// A document that points into the studio's preset catalogue ("use": "fx:505") does not play here: the catalogue is
// part of the studio, not of the renderer. Export that preset from the studio instead.
// The stage owns the clock: effect.update(seconds) is called for the frame shown or rendered. WebGL only (GLSL).
import * as THREE from 'three';

// the one JSON.parse argument of the renderer template that Eteru's own export replaces (src/export/module.js)
const SLOT = '"__ETERU_THREEJS_VFX_USER_PRESET_853AE3__"';

/** A file below this module's folder; one of the library's (eteru/...) is downloaded on first use, licence logged. */
async function libraryFile(ctx, path, id) {
  const url = ctx.url(path);
  let r = await fetch(url);
  if (!r.ok && id) {
    const f = await (await fetch('/rt_3d_vp/library/fetch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
    })).json();
    if (f.status !== 'ok') throw new Error(`素材库下载 ${id} 失败：${f.message || ''}`);
    r = await fetch(url);
  }
  if (!r.ok) throw new Error('读不到文件 3d_assets/scenes/vfx/' + path);
  return r;
}

async function load(ctx) {
  const p = ctx.params;
  if (p.effect) return import(ctx.url(p.effect));
  const file = String(p.file || '').replace(/^\/+/, '');
  const doc = p.doc || (file ? await (await libraryFile(ctx, file, /^eteru\//.test(file) ? 'eteru:' + file.split('/').pop().split('.')[0] : null)).json() : null);
  if (!doc) throw new Error('vfx 模块需要 params.file、doc 或 effect 之一（现成的效果：rt_library 搜 kind module、eteru）');
  if (JSON.stringify(doc).includes('"use":')) throw new Error('这个文档引用了 Eteru 工作室的预设目录（"use"），渲染器单独播不了：在工作室里把它导出成 Three.js 模块，用 params.effect');
  const text = await (await libraryFile(ctx, 'eteru/dist/effect.mjs', 'eteru:runtime')).text();
  const at = text.indexOf(SLOT);
  if (at < 0) throw new Error('Eteru 运行时文件里找不到预设占位符（版本不匹配？）');
  // as Eteru's renderModule(): the document goes in as a JSON string literal, never as code
  const src = text.slice(0, at) + JSON.stringify(JSON.stringify(doc)) + text.slice(at + SLOT.length);
  const blob = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  try { return await import(blob); } finally { URL.revokeObjectURL(blob); }
}

export default {
  params: {
    file: '',
    doc: null,
    effect: '',
    options: {},     // passed to createEffect(): overrides of the preset's settings (scale, palette, seed ...)
    start: 0,        // stage seconds at which the effect starts; it is hidden before
    speed: 1,
    loop: false,     // replay every `duration` seconds
    duration: 0,     // seconds of one take for loop / hide_after (0 = the effect's own)
    hide_after: false,  // hide once a take is over (one-shot effects)
    wind: [0, 0],    // horizontal wind [x, z]
  },

  async init(ctx) {
    if (ctx.renderer?.isWebGPURenderer) throw new Error('vfx 模块是 WebGL 着色器，WebGPU 渲染器下不能用：set_render_profile {"renderer": "webgl"}');
    const mod = await load(ctx);
    const fx = (mod.createEffect || mod.default)({ ...ctx.params.options });
    if (!fx?.group?.isObject3D || typeof fx.update !== 'function') throw new Error('这个文件不是 Eteru 的 Three.js 效果模块（createEffect() 没有返回 {group, update}）');
    fx.group.name = fx.group.name || 'effect';
    ctx.root.add(fx.group);
    ctx.state = { fx };
    this.update(ctx);
  },

  update(ctx) {
    const fx = ctx.state?.fx, p = ctx.params;
    if (!fx) return;
    let s = (ctx.t - p.start) * p.speed;
    const len = Number(p.duration) || Number(fx.duration) || 0;
    fx.group.visible = s >= 0 && !(p.hide_after && len && !p.loop && s > len);
    if (p.loop && len) s = ((s % len) + len) % len;
    fx.update(Math.max(0, s), p.wind);
  },

  dispose(ctx) {
    try { ctx.state?.fx?.dispose(); } catch { /* already gone */ }
    ctx.state = null;
  },
};
