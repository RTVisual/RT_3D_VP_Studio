/* RT 3D VP Studio — beauty-pass effects shared by the offline render (render_quality.js) and the viewport (0.8.5).
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 *
 *   ao            N8AO screen-space ambient occlusion (n8ao 2.1.0, ISC; vendor_modules/). Offline: every accumulation
 *                 sample renders through an N8AOPass instead of a plain render, so SSAA / motion blur / DOF / soft
 *                 shadows still average it. Viewport: the "成片效果预览" pane render.
 *   smaa          SMAA on the final display image (pmndrs postprocessing SMAAEffect) — cheap anti-aliasing.
 *   soft_shadows  accumulated soft shadows: every sample moves each shadow-casting light inside its source size
 *                 (Vogel disk), the average gives physical penumbrae (hard at contact, softer with distance).
 *   viewport LUT  the same 33³ table as the offline LUT (film_luts.js), as a 3D texture on the camera pane.
 *   viewport      0.8.7 "成片预览" can follow the final render quality: linear colours, exposure (auto metered on the
 *                 pane), the colour tone map, the post chain (post_chain.js, on the GPU) and the LUT.
 * Only the shader (beauty) look changes; data passes (color / depth / normal / mask / pose) never use these.
 */
import { getFilmLut, ensureLut, isFileLut, lutTexture } from './film_luts.js?v=0.8.7&r=1';

const clampNum = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

// ------------------------------------------------------------------------------------------------ settings
export const AO_DEFAULTS = Object.freeze({ radius: 1.0, intensity: 2.5, falloff: 1.0, samples: 16 });
export const SOFT_SHADOW_DEFAULTS = Object.freeze({ softness: 0.3, samples: 16 });

/** true | {radius (m), intensity, falloff, samples} -> normalized or null */
export function normalizeAO(v) {
  if (!v) return null;
  const o = typeof v === 'object' ? v : {};
  return {
    radius: clampNum(o.radius, 0.05, 20, AO_DEFAULTS.radius),
    intensity: clampNum(o.intensity, 0.1, 10, AO_DEFAULTS.intensity),
    falloff: clampNum(o.falloff ?? o.distance_falloff, 0.05, 10, AO_DEFAULTS.falloff),
    samples: clampInt(o.samples, 4, 64, AO_DEFAULTS.samples),
  };
}

/** true | number (softness) | {softness 0..1, samples} -> normalized or null.
 *  softness 1 = a 0.5 m wide point / spot source, a 3° wide sun. */
export function normalizeSoftShadows(v) {
  if (!v) return null;
  const o = typeof v === 'object' ? v : (typeof v === 'number' ? { softness: v } : {});
  return {
    softness: clampNum(o.softness, 0.01, 1, SOFT_SHADOW_DEFAULTS.softness),
    samples: clampInt(o.samples, 4, 64, SOFT_SHADOW_DEFAULTS.samples),
  };
}

// ------------------------------------------------------------------------------------------------ N8AO
let N8 = null;
async function n8ao() {
  if (!N8) N8 = await import('n8ao');
  return N8;
}

/** An N8AOPass for this camera and size (cached in `cache.aoPasses`), configured from `cfg` (normalizeAO). */
export async function getAOPass(scene, camera, w, h, cfg, cache, { halfRes = false } = {}) {
  if (!cache.aoPasses) cache.aoPasses = new Map();
  const key = `${camera.uuid}|${w}x${h}|${camera.isOrthographicCamera ? 'o' : 'p'}|${halfRes ? 'h' : 'f'}`;
  let pass = cache.aoPasses.get(key);
  if (!pass) {
    if (cache.aoPasses.size >= 4) disposeAOPasses(cache);
    const { N8AOPass } = await n8ao();
    pass = new N8AOPass(scene, camera, w, h);
    pass.renderToScreen = false;
    cache.aoPasses.set(key, pass);
  }
  pass.scene = scene;
  pass.camera = camera;
  const c = pass.configuration;
  const set = (k, v) => { if (c[k] !== v) c[k] = v; };
  set('aoRadius', cfg.radius);
  set('distanceFalloff', cfg.falloff);
  set('intensity', cfg.intensity);
  set('aoSamples', cfg.samples);
  set('denoiseSamples', 8);
  set('denoiseRadius', 12);
  set('halfRes', !!halfRes);
  set('gammaCorrection', false);   // in = out colour space: the stage decides the encoding, not the AO pass
  set('screenSpaceRadius', false);
  set('accumulate', false);
  return pass;
}

export function disposeAOPasses(cache) {
  if (!cache?.aoPasses) return;
  for (const p of cache.aoPasses.values()) { try { p.dispose?.(); } catch (e) {} }
  cache.aoPasses.clear();
}

/** Render scene+camera with AO into `target` (the pass renders the beauty itself). */
export function renderWithAO(renderer, pass, target) {
  pass.render(renderer, target, null);
  renderer.setRenderTarget(target);
}

// ------------------------------------------------------------------------------------------------ soft shadows
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** Point i of n on the unit disk (Vogel spiral), decorrelated from the lens samples by another phase. */
export function lightSample(i, n) {
  const r = Math.sqrt((i + 0.5) / n);
  const a = i * GOLDEN + 2.1;
  return [r * Math.cos(a), r * Math.sin(a)];
}

/**
 * Move every visible shadow-casting light inside its source size for this sample; returns restore().
 * Directional / spot lights move perpendicular to their light direction (the target stays), point lights in the
 * plane perpendicular to the direction to the camera. Sizes: point / spot radius = softness × 0.25 m (a 0.5 m wide
 * source at softness 1); sun: angular radius softness × 1.5° (3° wide at 1).
 */
export function jitterShadowLights(THREE, scene, camera, sx, sy, cfg) {
  const moved = [];
  const wp = new THREE.Vector3(), tp = new THREE.Vector3(), dir = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  scene.traverseVisible((o) => {
    if (!o.isLight || !o.castShadow || !(o.isDirectionalLight || o.isSpotLight || o.isPointLight)) return;
    o.updateMatrixWorld(true);
    wp.setFromMatrixPosition(o.matrixWorld);
    let offsetLen;
    if (o.isPointLight) {
      if (camera) { camera.getWorldPosition(tp); dir.subVectors(tp, wp); } else dir.set(0, -1, 0);
      offsetLen = cfg.softness * 0.25;
    } else {
      o.target.updateMatrixWorld(true);
      tp.setFromMatrixPosition(o.target.matrixWorld);
      dir.subVectors(tp, wp);
      offsetLen = o.isDirectionalLight
        ? dir.length() * Math.tan(cfg.softness * 1.5 * Math.PI / 180)
        : cfg.softness * 0.25;
    }
    if (dir.lengthSq() < 1e-10) dir.set(0, -1, 0);
    dir.normalize();
    e1.crossVectors(dir, Math.abs(dir.y) > 0.95 ? e2.set(1, 0, 0) : up).normalize();
    e2.crossVectors(dir, e1).normalize();
    const world = wp.clone().addScaledVector(e1, sx * offsetLen).addScaledVector(e2, sy * offsetLen);
    const saved = o.position.clone();
    if (o.parent) o.parent.worldToLocal(world);
    o.position.copy(world);
    o.updateMatrixWorld(true);
    moved.push([o, saved]);
  });
  return () => {
    for (const [o, p] of moved) { o.position.copy(p); o.updateMatrixWorld(true); }
  };
}

// ------------------------------------------------------------------------------------------------ SMAA (offline)
let PP = null;
async function pp() {
  if (!PP) PP = await import('postprocessing');
  return PP;
}

/** An export's composer (all passes added) draws its last pass into a W×H target of its own, returned, not on the screen:
 *  about once a second Chrome on NVIDIA drops what was just drawn to the WebGL canvas, and the picture was the bare clear
 *  colour. `isXRRenderTarget`: three encodes for display exactly as it does for the screen. */
export function drawOffscreen(THREE, composer, W, H, colorSpace) {
  composer.inputBuffer.setSize(W, H);  // composer.setSize() would resize the canvas too
  composer.outputBuffer.setSize(W, H);
  for (const pass of composer.passes) pass.setSize(W, H);
  const out = new THREE.WebGLRenderTarget(W, H, { depthBuffer: false, colorSpace, internalFormat: 'RGBA8' });  // not SRGB8: that encodes again
  out.isXRRenderTarget = true;
  const last = composer.passes[composer.passes.length - 1], render = last.render;
  last.renderToScreen = false;
  last.render = (renderer, input, _output, ...rest) => render.call(last, renderer, input, out, ...rest);
  return out;
}

/** The target of drawOffscreen -> `capCtx`. */
export function copyTarget(renderer, out, capCtx, W, H) {
  const img = capCtx.createImageData(W, H), row = W * 4, px = new Uint8Array(row * H);
  renderer.readRenderTargetPixels(out, 0, 0, W, H, px);  // bottom row first
  for (let y = 0; y < H; y++) img.data.set(px.subarray((H - 1 - y) * row, (H - y) * row), y * row);
  capCtx.putImageData(img, 0, 0);
}

/** SMAA on the display image in capCtx (W×H), in place. The SMAA lookup images load asynchronously: waited for. */
export async function applySMAAToCanvas(THREE, renderer, capCtx, W, H, cache) {
  const P = await pp();
  if (!cache.smaa || cache.smaa.W !== W || cache.smaa.H !== H) {
    try { cache.smaa?.dispose(); } catch (e) {}
    // pmndrs' EffectComposer constructor sets renderer.autoClear = false for good; everything else (N8AO's own beauty
    // render, later frames) relies on it, so keep the renderer's value
    const autoClear = renderer.autoClear;
    const composer = new P.EffectComposer(renderer, { frameBufferType: THREE.UnsignedByteType, multisampling: 0 });
    renderer.autoClear = autoClear;
    const tex = new THREE.DataTexture(new Uint8Array(W * H * 4), W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.flipY = false;
    const quad = new THREE.Scene();
    const mat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, depthTest: false, depthWrite: false });
    quad.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const fx = new P.SMAAEffect({ preset: P.SMAAPreset.ULTRA });
    composer.addPass(new P.RenderPass(quad, cam));
    composer.addPass(new P.EffectPass(cam, fx));
    // the bytes already are display values: pass them through
    const out = drawOffscreen(THREE, composer, W, H, THREE.LinearSRGBColorSpace);
    // the search / area textures come from data URLs through a LoadingManager
    const t0 = performance.now();
    while (!(fx.weightsMaterial?.uniforms?.searchTexture?.value && fx.weightsMaterial?.uniforms?.areaTexture?.value)
           && performance.now() - t0 < 5000) {
      await new Promise(r => setTimeout(r, 10));
    }
    cache.smaa = { W, H, composer, tex, out, dispose() { composer.dispose(); tex.dispose(); mat.dispose(); out.dispose(); } };
  }
  const { composer, tex, out } = cache.smaa;
  const img = capCtx.getImageData(0, 0, W, H);
  // canvas rows are top-down; GL textures bottom-up: flip while copying
  const src = img.data, dst = tex.image.data, row = W * 4;
  for (let y = 0; y < H; y++) dst.set(src.subarray((H - 1 - y) * row, (H - y) * row), y * row);
  tex.needsUpdate = true;
  const saved = { tm: renderer.toneMapping, rt: renderer.getRenderTarget() };
  try {
    renderer.toneMapping = THREE.NoToneMapping;
    composer.render(0);
    copyTarget(renderer, out, capCtx, W, H);
  } finally {
    renderer.toneMapping = saved.tm;
    renderer.setRenderTarget(saved.rt);
  }
}

// ------------------------------------------------------------------------------------------------ viewport preview
// quality colour mode -> three tone mapping (the offline curves in render_quality.js match three r187's, U5a)
const TONE = { none: 'NoToneMapping', neutral: 'NeutralToneMapping', agx: 'AgXToneMapping', aces: 'ACESFilmicToneMapping' };
const NO_EFFECTS = Object.freeze({ ao: null, lut: 'none', color: null, post: null, knee: 0, seed: 7 });
const TEX_KEYS = ['map', 'emissiveMap'];   // the colour textures render_quality.linearizeScene decodes as sRGB
const keep = (map, max, onDrop) => { while (map.size > max) { const [k, v] = map.entries().next().value; map.delete(k); onDrop(v); } };

/**
 * "成片预览" for a camera pane. Settings (saved with the scene as viewport_fx):
 *   {enabled, follow: true, ao, lut}
 * follow (0.8.7): show what the final render does — the quality from `qualitySource()` (app: the project's render_profile
 *   quality under the page's render settings): linear colours, exposure, colour tone map or the post chain, LUT,
 *   AO. Not previewed: SSAA, motion blur, depth of field, soft shadows, sky light, SMAA, path tracing (shown as raster).
 * follow false: the 0.8.5 manual preview — the editor's own colours plus the chosen AO and LUT.
 */
export class ViewportFx {
  constructor(THREE) {
    this.THREE = THREE;
    this.cache = {};
    this.rts = new Map();        // `${w}x${h}` -> HDR render target (one per pane size: panes of two sizes do not thrash)
    this.chains = new Map();     // post|size|seed -> viewport post chain
    this.lutKey = 'none';
    this.lutTex = null;
    this.ready = false;
    this._loading = null;
    this.qualitySource = null;   // () => quality object | null (set by the app)
    this.frameSource = null;     // () => [frame, fps]
    this.status = {};
    this._ev = new Map();
    this._n = 0;
  }

  /** Loads what the settings need (N8AO, render_quality, a LUT file); rejects with a readable error for a bad LUT file. */
  async prepare(settings) {
    if (!this.RQ) this.RQ = await import('./render_quality.js?v=0.9.1&r=3');
    this._effKey = null;
    const eff = this.effective(settings);
    if (eff.ao) await n8ao();
    if (eff.lut !== 'none') await ensureLut(eff.lut);
    this.ready = true;
  }

  /** What the pane shows for these settings (cached until the settings or the followed quality change). */
  effective(settings) {
    let raw = null;
    if (settings?.follow) { try { raw = this.qualitySource?.() || null; } catch (e) { raw = null; } }
    const key = settings?.follow ? `f|${!!this.RQ}|${JSON.stringify(raw)}` : `m|${JSON.stringify(settings?.ao)}|${settings?.lut}`;
    if (key === this._effKey) return this._eff;
    this._effKey = key;
    if (!settings?.follow) {
      this._eff = { ...NO_EFFECTS, ao: settings?.ao ? normalizeAO(settings.ao) : null, lut: settings?.lut || 'none' };
    } else {
      const Q = raw && this.RQ ? this.RQ.normalizeQuality(raw) : null;
      this._eff = !Q ? NO_EFFECTS : { ao: Q.ao || null, lut: Q.lut || 'none', color: Q.color, post: Q.post,
                                      knee: !Q.color && Q.highlight_rolloff ? Q.knee : 0, seed: Q.post_seed };
    }
    this._ev.clear();
    this.status = { follow: !!settings?.follow, color: this._eff.color?.mode || null, post: !!this._eff.post, lut: this._eff.lut, ao: !!this._eff.ao };
    // lazy loads; the editor draws on demand (0.9), so a load that lands asks for a frame (onLoaded)
    const landed = () => this.onLoaded?.();
    if (this._eff.ao) n8ao().then(landed, () => {});
    if (isFileLut(this._eff.lut)) {
      ensureLut(this._eff.lut).then(landed, (e) => { this.status.error = e.message; console.warn('[RT VP] 成片预览 LUT:', e.message); });
    }
    return this._eff;
  }

  _rt(w, h) {
    const THREE = this.THREE, k = `${w}x${h}`;
    let rt = this.rts.get(k);
    if (!rt) {
      rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4, depthBuffer: true });
      this.rts.set(k, rt);
      keep(this.rts, 4, (r) => r.dispose());
    }
    return rt;
  }

  /** The post chain for this pane (null while it is being built: the pane shows the scene without post meanwhile). */
  _chain(renderer, eff, rt, w, h) {
    const key = `${JSON.stringify(eff.post)}|${w}x${h}|${eff.seed}`;
    const c = this.chains.get(key);
    if (c) return c.chain || null;
    const entry = { chain: null };
    this.chains.set(key, entry);
    keep(this.chains, 4, (e) => e.chain?.dispose());
    import('./post_chain.js?v=0.9.0&r=5')
      .then((m) => { this._postMod = m; return m.buildViewportChain(this.THREE, renderer, eff.post, w, h, eff.seed, rt.texture); })
      .then((chain) => {
        if (this.chains.get(key) === entry) { entry.chain = chain; this.status.skipped = chain.skipped; } else chain.dispose();
      })
      .catch((e) => { this.status.error = 'post: ' + e.message; console.warn('[RT VP] 成片预览 post chain:', e); });
    return null;
  }

  /** Colour textures as sRGB-decoding clones for the pane render (same image, own GPU upload, made once), so the scene's
   *  own textures never change: other panes, captures and renders see them untouched. Returns restore(). */
  _srgbTextures(scene) {
    const THREE = this.THREE;
    if (!this._clones) this._clones = new WeakMap();
    const undo = [];
    const swap = (t, set) => {
      if (!t || !t.isTexture || t.colorSpace === THREE.SRGBColorSpace || t.isDataTexture || t.isVideoTexture) return;  // as linearizeScene (video: would re-clone every frame)
      let c = this._clones.get(t);
      if (!c || c.userData.rtSrcVersion !== t.version) {  // new, or the original was updated since
        if (c) { c.dispose(); this._cloneList.delete(c); }
        else t.addEventListener('dispose', () => { const d = this._clones?.get(t); d?.dispose(); this._cloneList?.delete(d); });
        c = t.clone();
        c.colorSpace = THREE.SRGBColorSpace;
        c.needsUpdate = true;
        c.userData.rtSrcVersion = t.version;
        this._clones.set(t, c);
        (this._cloneList ||= new Set()).add(c);
      }
      set(c);
      undo.push(() => set(t));
    };
    scene.traverse((o) => {
      const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
      for (const m of mats) {
        if (!m || m.isShaderMaterial || m.isRawShaderMaterial) continue;
        for (const k of TEX_KEYS) swap(m[k], (v) => { m[k] = v; });
        const u = m.userData?.rtTp?.flags?.color ? m.userData.rtTp.flags.uniforms.rtTpColor : null;
        if (u) swap(u.value, (v) => { u.value = v; });
      }
    });
    return () => { for (let i = undo.length - 1; i >= 0; i--) undo[i](); };
  }

  /** Auto exposure on the pane (render_quality.meterExposure on a 64×36 read-back): metered every 30 frames per camera. */
  _meter(renderer, rt, camKey) {
    const THREE = this.THREE;
    const hit = this._ev.get(camKey);
    if (hit && (this._n - hit.n) < 30) return hit.ev;
    if (!this._m) {
      const mat = new THREE.MeshBasicMaterial({ toneMapped: false, depthTest: false, depthWrite: false });
      const sc = new THREE.Scene();
      sc.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
      this._m = { rt: new THREE.WebGLRenderTarget(64, 36, { type: THREE.FloatType, depthBuffer: false }), mat, sc,
                  cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), px: new Float32Array(64 * 36 * 4), rgb: new Float32Array(64 * 36 * 3) };
    }
    const m = this._m;
    m.mat.map = rt.texture;
    renderer.setRenderTarget(m.rt);
    renderer.render(m.sc, m.cam);
    renderer.readRenderTargetPixels(m.rt, 0, 0, 64, 36, m.px);
    for (let i = 0, j = 0; i < m.px.length; i += 4, j += 3) { m.rgb[j] = m.px[i]; m.rgb[j + 1] = m.px[i + 1]; m.rgb[j + 2] = m.px[i + 2]; }
    const ev = this.RQ.meterExposure(m.rgb, 64 * 36);
    this._ev.set(camKey, { ev, n: this._n });
    return ev;
  }

  _quad() {
    if (this.quad) return this.quad;
    const THREE = this.THREE;
    const mat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, tLut: { value: null }, lutMode: { value: 0 }, lutSize: { value: 33 },
                  expo: { value: 1 }, knee: { value: 0 }, dMin: { value: new THREE.Vector3(0, 0, 0) }, dMax: { value: new THREE.Vector3(1, 1, 1) } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      // lutMode 0 none, 1 display LUT, 2 log LUT on the display image (re-linearised), 3 log LUT on scene-linear light
      // (it replaces the tone map, as in render_quality.writeOutput); knee > 0: highlight roll-off (no colour mode)
      fragmentShader: `
        precision highp sampler3D;
        uniform sampler2D tDiffuse; uniform sampler3D tLut; uniform int lutMode; uniform float lutSize, expo, knee;
        uniform vec3 dMin, dMax; varying vec2 vUv;
        vec3 s2l(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c)); }
        vec3 filmLog(vec3 c) { return clamp((log2(max(c, vec3(1e-6)) / 0.18) + 6.5) / 13.0, 0.0, 1.0); }
        vec3 lut(vec3 x) { vec3 u = clamp((x - dMin) / (dMax - dMin), 0.0, 1.0); return texture(tLut, u * (lutSize - 1.0) / lutSize + 0.5 / lutSize).rgb; }
        void main() {
          gl_FragColor = texture2D(tDiffuse, vUv);
          gl_FragColor.rgb *= expo;
          if (lutMode == 3) {
            gl_FragColor.rgb = lut(filmLog(gl_FragColor.rgb));
          } else {
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
            if (knee > 0.0) {
              vec3 x = max(gl_FragColor.rgb, 0.0), s = vec3(1.0 - knee);
              gl_FragColor.rgb = mix(x, knee + s * (1.0 - exp(-(x - knee) / s)), step(vec3(knee), x));
            }
            if (lutMode > 0) {
              vec3 x = clamp(gl_FragColor.rgb, 0.0, 1.0);
              gl_FragColor.rgb = lut(lutMode == 2 ? filmLog(s2l(x)) : x);
            }
          }
        }`,
      depthTest: false, depthWrite: false, toneMapped: true
    });
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
    this.quad = { scene, mat, cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
    return this.quad;
  }

  /** Render one camera pane with effects into the canvas rectangle (x, glY, w, h). Returns false to fall back.
   *  `hide`: editor objects outside the scene graph walk (shadow plane, gizmos, camera path) hidden like in a render. */
  renderPane(renderer, scene, camera, x, glY, w, h, settings, clearHex, hide = []) {
    if (!this.ready) return false;
    const THREE = this.THREE;
    this._n++;
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    const eff = this.effective(settings);
    const rt = this._rt(w, h);
    const lutObj = getFilmLut(eff.lut);           // null until a LUT file has loaded
    const lutKey = lutObj ? eff.lut : 'none';
    if (lutKey !== this.lutKey) {
      this.lutTex?.dispose();
      this.lutTex = lutObj ? lutTexture(THREE, lutObj) : null;
      this.lutSpace = lutObj?.space || null;
      this.lutDomain = lutObj?.domain || null;
      this.lutSize = lutObj?.size || 33;
      this.lutKey = lutKey;
    }
    // no editor overlays: the same set scene_io's Shots out render hides (helpers, grids, lines, gizmos)
    const hidden = [];
    const off = (o) => { if (o && o.visible) { o.visible = false; hidden.push(o); } };
    scene.traverse((o) => { if (o.isGridHelper || o.isLine || o.isLineSegments || o.isCameraHelper || o.isLightHelper) off(o); });
    for (const o of hide) off(o);
    const linear = !!eff.color;                   // the final render's linear workflow (render_quality.linearizeScene)
    const restoreColors = linear && this.RQ ? this.RQ.linearizeScene(THREE, scene, { textures: false }) : null;
    const restoreTex = linear ? this._srgbTextures(scene) : null;
    const savedScissor = renderer.getScissorTest();
    const saved = { tm: renderer.toneMapping, te: renderer.toneMappingExposure, cs: renderer.outputColorSpace };
    try {
      renderer.setScissorTest(false);
      const clear = new THREE.Color(clearHex);
      renderer.setClearColor(linear ? clear.convertSRGBToLinear() : clear, 1.0);
      const ao = eff.ao;
      if (ao) {
        // the AO pass is synchronous once created; created on the first call (falls back to a plain render meanwhile)
        const key = `${camera.uuid}|${w}x${h}|${camera.isOrthographicCamera ? 'o' : 'p'}|h`;
        const pass = this.cache.aoPasses?.get(key);
        if (!pass) {
          if (!this._loading) this._loading = getAOPass(scene, camera, w, h, ao, this.cache, { halfRes: true }).finally(() => { this._loading = null; this.onLoaded?.(); });
          renderer.setRenderTarget(rt);
          renderer.clear(true, true, false);
          renderer.render(scene, camera);
        } else {
          getAOPass(scene, camera, w, h, ao, this.cache, { halfRes: true });  // updates the configuration
          renderWithAO(renderer, pass, rt);
        }
      } else {
        renderer.setRenderTarget(rt);
        renderer.clear(true, true, false);
        renderer.render(scene, camera);
      }
    } finally {
      restoreTex?.();
      restoreColors?.();
      for (const o of hidden) o.visible = true;
    }

    // exposure: a number, or auto (metered); the post chain gets it on its input, the colour path in the quad
    let ev = 0;
    if (eff.color) ev = eff.color.exposure === 'auto' ? this._meter(renderer, rt, camera.uuid) : eff.color.exposure;
    this.status.ev = ev;
    const gain = Math.pow(2, ev);
    let src = rt.texture, expo = 1, lutMode = this.lutTex ? (this.lutSpace === 'log' ? 2 : 1) : 0;
    let tone = null, outCS = null;
    if (eff.post) {
      const chain = this._chain(renderer, eff, rt, w, h);
      if (chain) {
        const [frame, fps] = this.frameSource?.() || [0, 24];
        src = this._postMod.runViewportChain(chain, { frame: Math.floor(frame), t: frame / (fps || 24), gain });
      } else expo = gain;
      tone = 'NoToneMapping'; outCS = THREE.SRGBColorSpace;    // the chain owns the tone map
    } else if (eff.color) {
      expo = gain;
      if (lutMode === 2) { lutMode = 3; tone = 'NoToneMapping'; outCS = THREE.LinearSRGBColorSpace; }  // film LUT = the tone map
      else { tone = TONE[eff.color.mode] || 'NeutralToneMapping'; outCS = THREE.SRGBColorSpace; }
    }
    const q = this._quad();
    const U = q.mat.uniforms;
    U.tDiffuse.value = src;
    U.tLut.value = this.lutTex;
    U.lutMode.value = lutMode;
    U.lutSize.value = this.lutSize || 33;
    U.expo.value = expo;
    U.knee.value = eff.knee || 0;
    U.dMin.value.fromArray(this.lutDomain ? this.lutDomain[0] : [0, 0, 0]);
    U.dMax.value.fromArray(this.lutDomain ? this.lutDomain[1] : [1, 1, 1]);
    try {
      if (tone) { renderer.toneMapping = THREE[tone]; renderer.toneMappingExposure = 1; renderer.outputColorSpace = outCS; }
      renderer.setRenderTarget(null);
      renderer.setViewport(x, glY, w, h);
      renderer.setScissor(x, glY, w, h);
      renderer.setScissorTest(true);
      renderer.render(q.scene, q.cam);
    } finally {
      renderer.toneMapping = saved.tm; renderer.toneMappingExposure = saved.te; renderer.outputColorSpace = saved.cs;
      renderer.setScissorTest(savedScissor);
    }
    return true;
  }

  dispose() {
    disposeAOPasses(this.cache);
    for (const rt of this.rts.values()) rt.dispose();
    this.rts.clear();
    for (const e of this.chains.values()) e.chain?.dispose();
    this.chains.clear();
    for (const c of this._cloneList || []) c.dispose();
    this._cloneList = null;
    this._clones = null;
    this._m?.rt.dispose();
    this._m?.mat.dispose();
    this.lutTex?.dispose();
    this.quad?.mat.dispose();
  }
}
