/* RT 3D VP Studio — post chain for the beauty pass (0.8.3). No side effects at import time
 * (ComfyUI also imports every web/js/*.js into its own page).
 *
 * quality.post is a look's `post` block (FilmGrain / PrintTone shaders and the effect order: MIT, (c) 2026 Sarp Yildiz,
 * see THIRD_PARTY_NOTICES.md):
 *   { tone: AGX|ACES_FILMIC|NEUTRAL|REINHARD|...|NONE, saturation, hue, contrast, brightness,
 *     bloom: {threshold, smoothing, intensity, radius}, chromatic: px@1920, tiltShift: {focusArea, feather},
 *     print: {lift, knee, contrast, split}, dotScreen, scanline, pixelation, vignette: {offset, darkness},
 *     grain: {intensity, size, chroma, hold}, dof: {focus, range, bokeh} }
 * built with pmndrs postprocessing 6.39.6 (Zlib; vendor_modules/). The input is not a scene render but the linear float image that
 * render_quality.js accumulated (SSAA, motion blur, thin-lens DOF), so `dof` is done there (render_quality maps it)
 * and `outline` (needs the scene) is reported as not applied.
 * Data passes are never touched.
 * 0.8.7: buildViewportChain() / runViewportChain() run the same chain on a GPU texture for the viewport "成片预览".
 */

let PP = null;
const CHAINS = new Map();

async function lib() {
  if (!PP) PP = await import('postprocessing');
  return PP;
}

function makeKitEffects(THREE, P) {
  // FilmGrain (size, hold, chroma, response) — verbatim shader
  class FilmGrainEffect extends P.Effect {
    constructor({ intensity = 0.04, size = 1.4, chroma = 0, hold = 1, seed = 7 } = {}) {
      super('FilmGrainEffect', `
uniform float intensity, size, chroma, hold, seed, frame;
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vn(vec2 p) { vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h12(i), h12(i + vec2(1, 0)), u.x), mix(h12(i + vec2(0, 1)), h12(i + vec2(1, 1)), u.x), u.y); }
float g(vec2 px, float f, float ch) { vec2 o = vec2(h12(vec2(f + ch * 101.0, seed)), h12(vec2(seed + ch * 17.0, f + 7.0))) * 512.0;
  vec2 q = px / size; return (vn(q + o) + vn(q * 1.7 + o.yx + 31.0)) * 0.5 - 0.5; }
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  float L = dot(inputColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  float w = 0.35 + 0.65 * (1.0 - abs(L * 2.0 - 1.0));
  float f = floor(frame / max(hold, 1.0)); vec2 px = uv * resolution;
  float m = g(px, f, 0.0); vec3 n = mix(vec3(m), vec3(m, g(px, f, 1.0), g(px, f, 2.0)), chroma);
  outputColor = vec4(inputColor.rgb + n * intensity * w, inputColor.a);
}`, { uniforms: new Map([['intensity', new THREE.Uniform(intensity)], ['size', new THREE.Uniform(size)],
        ['chroma', new THREE.Uniform(chroma)], ['hold', new THREE.Uniform(hold)], ['seed', new THREE.Uniform(seed)],
        ['frame', new THREE.Uniform(0)]]) });
    }
  }
  // PrintTone (lifted blacks, soft shoulder, S-contrast, warm/cool split) — verbatim shader
  class PrintToneEffect extends P.Effect {
    constructor({ lift = 0.035, knee = 0.72, contrast = 0.12, split = 0.02 } = {}) {
      super('PrintToneEffect', `
uniform float lift, knee, contrast, split;
float curve(float x) {
  x = clamp(x, 0.0, 1.0);
  float y = x <= knee ? x : knee + (1.0 - knee) * (1.0 - exp(-(x - knee) / (1.0 - knee)));
  return lift + (1.0 - lift) * mix(y, y * y * (3.0 - 2.0 * y), contrast);
}
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 d = pow(max(inputColor.rgb, 0.0), vec3(1.0 / 2.2));
  vec3 c = vec3(curve(d.r), curve(d.g), curve(d.b));
  c = clamp(c + split * (c - 0.5) * vec3(1.0, 0.0, -1.0), 0.0, 1.0);
  outputColor = vec4(pow(c, vec3(2.2)), inputColor.a);
}`, { uniforms: new Map([['lift', new THREE.Uniform(lift)], ['knee', new THREE.Uniform(knee)],
        ['contrast', new THREE.Uniform(contrast)], ['split', new THREE.Uniform(split)]]) });
    }
  }
  return { FilmGrainEffect, PrintToneEffect };
}

/** The effects the look `p` adds, in chain order. Returns {chain, skipped[]}.
 *  inputTex (viewport): read that texture instead of an uploaded float image, and keep the result in a buffer. */
async function buildChain(THREE, renderer, p, W, H, seed, inputTex = null) {
  const P = await lib();
  const { FilmGrainEffect, PrintToneEffect } = makeKitEffects(THREE, P);
  // pmndrs' EffectComposer constructor sets renderer.autoClear = false for good; everything else (N8AO's own beauty
  // render, later frames) relies on it, so keep the renderer's value
  const autoClear = renderer.autoClear;
  const composer = new P.EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 0 });
  renderer.autoClear = autoClear;
  if (inputTex) composer.autoRenderToScreen = false;
  const tex = inputTex || new THREE.DataTexture(new Float32Array(W * H * 4), W, H, THREE.RGBAFormat, THREE.FloatType);
  if (!inputTex) {
    tex.colorSpace = THREE.LinearSRGBColorSpace;
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
  }
  const quad = new THREE.Scene();
  const mat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, depthTest: false, depthWrite: false });
  quad.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  composer.addPass(new P.RenderPass(quad, cam));
  const passes = [], grains = [], skipped = [];
  let group = [];
  const flush = () => { if (group.length) { const ep = new P.EffectPass(cam, ...group); passes.push(ep); composer.addPass(ep); group = []; } };
  const add = (fx) => { if (fx.getAttributes() & P.EffectAttribute.CONVOLUTION) { flush(); group.push(fx); flush(); } else group.push(fx); };

  if (p.outline) skipped.push('outline (needs the scene; not applied)');
  if (p.bloom) add(new P.BloomEffect({ luminanceThreshold: p.bloom.threshold, luminanceSmoothing: p.bloom.smoothing,
    intensity: p.bloom.intensity, radius: p.bloom.radius, levels: 8, mipmapBlur: true }));
  if (p.chromatic) add(new P.ChromaticAberrationEffect({ offset: new THREE.Vector2(p.chromatic / 1920, p.chromatic / 1920),
    radialModulation: true, modulationOffset: 0.2 }));
  if (p.tiltShift) add(new P.TiltShiftEffect({ focusArea: p.tiltShift.focusArea, feather: p.tiltShift.feather }));
  if (p.tone !== 'NONE') {
    const mode = P.ToneMappingMode[p.tone || 'AGX'];
    if (mode === undefined) skipped.push(`tone ${p.tone} (unknown; AGX used)`);
    add(new P.ToneMappingEffect({ mode: mode === undefined ? P.ToneMappingMode.AGX : mode }));
  }
  if (p.hue || p.saturation) add(new P.HueSaturationEffect({ hue: p.hue || 0, saturation: p.saturation || 0 }));
  if (p.brightness || p.contrast) add(new P.BrightnessContrastEffect({ brightness: p.brightness || 0, contrast: p.contrast || 0 }));
  if (p.print) add(new PrintToneEffect(p.print));
  if (p.dotScreen) { const fx = new P.DotScreenEffect({ scale: p.dotScreen.scale, angle: p.dotScreen.angle, blendFunction: P.BlendFunction.OVERLAY });
    fx.blendMode.opacity.value = p.dotScreen.opacity ?? 0.3; add(fx); }
  if (p.scanline) { const fx = new P.ScanlineEffect({ density: p.scanline.density }); fx.blendMode.opacity.value = p.scanline.opacity; add(fx); }
  if (p.pixelation) add(new P.PixelationEffect(p.pixelation));
  if (p.vignette) add(new P.VignetteEffect({ offset: p.vignette.offset, darkness: p.vignette.darkness }));
  if (p.grain) { const g = new FilmGrainEffect({ seed, ...p.grain }); grains.push(g); add(g); }
  if (!passes.length && !group.length) add(new P.ToneMappingEffect({ mode: P.ToneMappingMode.LINEAR })); // a pass to output
  flush();
  if (inputTex) {  // composer.setSize() would resize the editor's canvas: size only the buffers and passes
    composer.inputBuffer.setSize(W, H);
    composer.outputBuffer.setSize(W, H);
    for (const pass of composer.passes) pass.setSize(W, H);
  } else composer.setSize(W, H, false);
  return { composer, tex, mat, passes, grains, skipped, W, H,
           dispose() { try { composer.dispose(); if (!inputTex) tex.dispose(); mat.dispose(); } catch (e) {} } };
}

/** 0.8.7 viewport: the chain for `post` reading `inputTex` (a linear HDR render target texture), W×H. */
export function buildViewportChain(THREE, renderer, post, W, H, seed, inputTex) {
  return buildChain(THREE, renderer, post, W, H, seed, inputTex);
}

/** Run a viewport chain: `gain` = exposure on the input, frame / t as in applyPostChain. Returns the texture holding
 *  the display-referred result (linear values, sRGB-encoded by whoever draws it). */
export function runViewportChain(chain, { frame = 0, t = 0, gain = 1 } = {}) {
  chain.mat.color.setScalar(gain);
  for (const ep of chain.passes) ep.fullscreenMaterial.time = t;
  for (const g of chain.grains) g.uniforms.get('frame').value = frame;
  chain.composer.render(0);
  // the RenderPass draws into inputBuffer, every EffectPass swaps: an odd count leaves the result in outputBuffer
  return (chain.passes.length % 2 ? chain.composer.outputBuffer : chain.composer.inputBuffer).texture;
}

/**
 * Run the chain on a linear float image (RGBA Float32, rows bottom-up like GL) and draw the display result into capCtx.
 * frame / t drive the grain and time-based effects (frame-locked, so renders repeat exactly).
 */
export async function applyPostChain(THREE, renderer, post, linearRGBA, W, H, capCtx, { frame = 0, t = 0, seed = 7 } = {}) {
  const key = JSON.stringify(post) + '|' + W + 'x' + H + '|' + seed;
  let chain = CHAINS.get(key);
  if (!chain) {
    for (const c of CHAINS.values()) c.dispose();
    CHAINS.clear();
    chain = await buildChain(THREE, renderer, post, W, H, seed);
    CHAINS.set(key, chain);
  }
  chain.tex.image.data.set(linearRGBA);
  chain.tex.needsUpdate = true;
  for (const ep of chain.passes) ep.fullscreenMaterial.time = t;
  for (const g of chain.grains) g.uniforms.get('frame').value = frame;

  const saved = { cs: renderer.outputColorSpace, tm: renderer.toneMapping, te: renderer.toneMappingExposure,
                  pr: renderer.getPixelRatio(), size: renderer.getSize(new THREE.Vector2()), rt: renderer.getRenderTarget(),
                  autoClear: renderer.autoClear };
  try {
    // the stage keeps a linear canvas (three_compat); the final pass encodes for display (sRGB)
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.setPixelRatio(1);
    renderer.setRenderTarget(null);
    chain.composer.setSize(W, H, false);
    chain.composer.render(0);
    capCtx.drawImage(renderer.domElement, 0, 0, W, H, 0, 0, W, H);
  } finally {
    renderer.outputColorSpace = saved.cs;
    renderer.toneMapping = saved.tm;
    renderer.toneMappingExposure = saved.te;
    renderer.setPixelRatio(saved.pr);
    renderer.setSize(saved.size.x, saved.size.y, false);
    renderer.setRenderTarget(saved.rt);
    renderer.autoClear = saved.autoClear;
  }
  return { skipped: chain.skipped };
}

export function disposePostChain() {
  for (const c of CHAINS.values()) c.dispose();
  CHAINS.clear();
}
