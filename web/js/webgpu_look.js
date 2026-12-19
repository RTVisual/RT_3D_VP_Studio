/* RT 3D VP Studio — final look on the WebGPU renderer (0.8.7). No side effects at import time.
 *
 * The WebGL quality path (render_quality.js: CPU accumulation, pmndrs post chain, N8AO, path tracing) cannot run on
 * three.js' WebGPURenderer. On WebGPU pages the beauty pass gets its look from three's own TSL RenderPipeline instead:
 * tone mapping (quality.color.mode), exposure (quality.color.exposure EV), bloom (quality.post.bloom), ambient occlusion
 * (quality.ao: three's GTAO, depth only) and the LUT (quality.lut: film_luts.js' table as a half-float 3D texture through
 * three's Lut3DNode, with the same input rules as the WebGL paths: a 'log' LUT takes exposed scene-linear light as Cineon
 * log and replaces the tone map; a 'display' LUT runs on the tone-mapped sRGB image; .cube DOMAIN is honoured).
 * Everything else in the quality object is reported in `skipped`, never silently dropped.
 *
 * Scene modules can put their page's own post chain in front of it (scene_modules.js `post`): each module's
 * post(ctx, { scenePass, color, depth, camera, renderer }) returns a vec4 node of the picture, or
 * { node, frame?(camera, renderer), colorTransform?: false }. `color` is the picture so far (linear HDR); `frame`
 * runs before every render (per-frame uniforms that need the render camera). colorTransform: false means the node is
 * the finished display image (its own tone map / grade / sRGB): quality.color and quality.post are then skipped.
 * The camera panes' "成片预览" on WebGPU pages is GpuViewportFx below: the same GpuLook, rendered at the pane's size.
 */

const TONE = { aces: 'ACESFilmicToneMapping', agx: 'AgXToneMapping', neutral: 'NeutralToneMapping', none: 'NoToneMapping' };
// knee / post_seed are settings of other features, not features; highlight_rolloff is the tone mapper's shoulder here
const HANDLED = new Set(['color', 'post', 'highlight_rolloff', 'knee', 'post_seed', 'ao', 'lut', 'warmup']);  // warmup: scene_io.js
const POST_HANDLED = new Set(['bloom']);

export class GpuLook {
  constructor(THREE, renderer) {
    this.THREE = THREE;
    this.renderer = renderer;
    this.key = null;
    this.ctxs = [];
    this.pipe = null;
    this.skipped = [];
  }

  /** Prepare for normalized quality Q (render_quality.normalizeQuality) and camera; cheap when nothing changed. */
  async ensure(Q, scene, camera, modules = []) {
    if (this.isReady(Q, camera, modules)) return;
    const key = this._keyOf(Q, camera, modules), ctxs = modules.map(e => e.ctx);
    this.dispose();
    this.key = key;
    this.ctxs = ctxs;
    const THREE = this.THREE;
    const q = Q || {};
    this.skipped = Object.keys(q).filter(k => q[k] && !HANDLED.has(k));
    const col = q.color || null;
    this.toneMapping = THREE[TONE[col?.mode || 'none']] ?? THREE.NoToneMapping;
    this.exposure = (col && typeof col.exposure === 'number') ? Math.pow(2, col.exposure) : 1;
    if (q.highlight_rolloff && this.toneMapping === THREE.NoToneMapping) this.skipped.push('highlight_rolloff (needs color.mode on WebGPU)');
    if (col && col.exposure === 'auto') this.skipped.push('color.exposure=auto (fixed 0 EV on WebGPU)');
    let post = q.post || {};
    for (const k of Object.keys(post)) if (post[k] && !POST_HANDLED.has(k)) this.skipped.push('post.' + k);
    const T = THREE.TSL;
    const scenePass = T.pass(scene, camera);
    let out = scenePass.getTextureNode('output');
    // AO darkens the lit scene: before the modules' posts, bloom and the tone map. N8AO's settings (render_fx.js)
    // mapped onto GTAO: same radius (m), fall-off and samples; intensity 2.5 (N8AO default) = GTAO scale 1
    if (q.ao) {
      const { ao } = await import('three/addons/tsl/display/GTAONode.js');
      const g = this.aoNode = ao(scenePass.getTextureNode('depth'), null, camera);
      g.radius.value = q.ao.radius; g.distanceFallOff.value = q.ao.falloff; g.samples.value = q.ao.samples;
      g.scale.value = q.ao.intensity / 2.5;
      out = T.vec4(out.rgb.mul(g.getTextureNode().r), out.a);
    }
    this.frames = [];
    let display = false;
    for (const e of modules) {
      const r = e.mod.post(e.ctx, { scenePass, color: out, depth: scenePass.getTextureNode('depth'), camera, renderer: this.renderer });
      const o = r?.isNode ? { node: r } : (r || {});
      if (!o.node) continue;
      out = o.node;
      if (o.frame) this.frames.push(o.frame);
      if (o.colorTransform === false) { display = e.id; break; }
    }
    this.own = display || null;
    if (display) {
      for (const k of ['color', 'post']) if (q[k]) this.skipped.push(`${k} (scene module ${display} makes its own output)`);
      this.toneMapping = THREE.NoToneMapping; this.exposure = 1; post = {};
    }
    if (post.bloom) {
      const { bloom } = await import('three/addons/tsl/display/BloomNode.js');
      const b = post.bloom;
      const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
      // 0.9.1: bloom of the exposed picture (threshold in exposed units, as in three's examples), divided back since the
      // exposure is applied after it: in physical units (sun in lux) a threshold on unexposed light blooms everything
      const ex = this.exposure;
      out = out.add(bloom(out.mul(ex), num(b.intensity, 1), num(b.radius, 0.4), num(b.threshold, 0.8)).div(ex));
    }
    let lutDone = false;
    if (q.lut) {
      const { getFilmLut, ensureLut, lutTexture } = await import('./film_luts.js?v=0.8.7&r=1');
      let lut = null;
      try { await ensureLut(q.lut); lut = getFilmLut(q.lut); } catch (e) { this.skipped.push(`lut (${e.message || e})`); }
      if (lut) {
        const { lut3D } = await import('three/addons/tsl/display/Lut3DNode.js');
        this.lutTex = lutTexture(THREE, lut, { half: true });
        const [lo, hi] = lut.domain || [[0, 0, 0], [1, 1, 1]];
        const dMin = T.vec3(...lo), dMax = T.vec3(...hi);
        const look = (c) => lut3D(T.vec4(T.clamp(c.sub(dMin).div(dMax.sub(dMin)), 0, 1), 1), T.texture3D(this.lutTex), lut.size, T.float(1)).rgb;
        const filmLog = (c) => T.clamp(T.log2(T.max(c, T.vec3(1e-6)).div(0.18)).add(6.5).div(13), 0, 1);  // film_luts LOG_STOPS
        const exposed = out.rgb.mul(this.exposure);
        let x;
        if (lut.space === 'log') {
          // a module's finished picture is display sRGB: back to linear light first (as the WebGL viewport does)
          x = filmLog(display ? T.sRGBTransferEOTF(T.clamp(out.rgb, 0, 1)) : exposed);
        } else {
          const mapped = this.toneMapping === THREE.NoToneMapping ? exposed : T.toneMapping(this.toneMapping, T.float(1), exposed);
          x = T.clamp(display ? out.rgb : T.sRGBTransferOETF(mapped), 0, 1);
        }
        out = T.vec4(look(x), 1);
        lutDone = true;  // the graph now ends in display sRGB
        this.toneMapping = THREE.NoToneMapping; this.exposure = 1;
      }
    }
    this.pipe = new THREE.RenderPipeline(this.renderer);
    this.pipe.outputNode = out;
    this.pipe.outputColorTransform = !display && !lutDone;
    this.camera = camera;
  }

  _keyOf(Q, camera, modules) {
    return JSON.stringify(Q || null) + '|' + camera.uuid + '|' + modules.map(e => e.id + JSON.stringify(e.ctx.params)).join(',');
  }

  /** Built for exactly this quality, camera and module instances (a module reloaded with the same params is a new
   *  instance: the old one's nodes and frame callbacks read state its update() no longer drives). */
  isReady(Q, camera, modules = []) {
    const ctxs = modules.map(e => e.ctx);
    return !!this.pipe && this.key === this._keyOf(Q, camera, modules)
      && ctxs.length === this.ctxs.length && ctxs.every((c, i) => c === this.ctxs[i]);
  }

  /** Render the beauty image to the canvas (tone mapping + sRGB output applied by the pipeline). */
  render() {
    const R = this.renderer;
    const tm = R.toneMapping, ex = R.toneMappingExposure;
    R.toneMapping = this.toneMapping;
    R.toneMappingExposure = this.exposure;
    for (const f of this.frames) f(this.camera, R);
    try { this.pipe.render(); } finally { R.toneMapping = tm; R.toneMappingExposure = ex; }
  }

  dispose() {
    try { this.pipe?.dispose?.(); } catch (e) {}
    try { this.aoNode?.dispose?.(); } catch (e) {}
    this.lutTex?.dispose?.();
    this.pipe = this.aoNode = this.lutTex = null;
    this.key = null;
  }
}

/** "成片预览" in the camera panes of a WebGPU page: the render look (GpuLook) drawn into the pane, so the pane shows
 *  what Shots out renders. Same interface as render_fx.ViewportFx (the WebGL one): prepare(settings),
 *  renderPane(...) -> false = draw the plain view, status. follow: the final quality (qualitySource); follow off: the
 *  editor's look (colorSource: the project colour, as the plain WebGPU view) plus the manual ao / lut. The scene
 *  modules' post chains (modulesSource) run in both, as in the render; not when 成片预览 is off (settings.modules false). */
export class GpuViewportFx {
  constructor(THREE, renderer) {
    this.THREE = THREE;
    this.renderer = renderer;
    this.looks = new Map();      // camera uuid -> GpuLook (two camera panes do not rebuild each other's pipeline)
    this.qualitySource = null;   // () => quality object | null
    this.colorSource = null;     // () => project quality.color | null
    this.modulesSource = null;   // () => scene module posts (scene_modules.js)
    this.status = {};
    this.ready = false;
    this._building = null;
  }

  /** Loads render_quality; rejects with a readable error for a manual LUT file that cannot be read. */
  async prepare(settings) {
    if (!this.RQ) this.RQ = await import('./render_quality.js?v=0.9.1&r=1');
    if (!settings?.follow && settings?.lut && settings.lut !== 'none') {
      const { ensureLut } = await import('./film_luts.js?v=0.8.7&r=1');
      await ensureLut(settings.lut);
    }
    this.ready = true;
  }

  _quality(settings) {
    let raw = null;
    try {
      raw = settings?.follow ? this.qualitySource?.()
        : { color: this.colorSource?.() || undefined, ao: settings?.ao || false, lut: settings?.lut || 'none' };
    } catch (e) { raw = null; }
    return this.RQ.normalizeQuality(raw);
  }

  renderPane(renderer, scene, camera, x, y, w, h, settings, clearHex, hide = []) {  // y from the top (WebGPURenderer)
    if (!this.ready) return false;
    const THREE = this.THREE, R = renderer;
    const Q = this._quality(settings);
    // also with follow off: without them the manual ao / lut sat on a picture the project never renders.
    // settings.modules false: 成片预览 is off (scene_manager), the pane shows the scene without the modules' post()
    const mods = settings?.modules === false ? [] : this.modulesSource?.() || [];
    let look = this.looks.get(camera.uuid);
    if (!look) {
      look = new GpuLook(THREE, R);
      this.looks.set(camera.uuid, look);
      if (this.looks.size > 4) { const [k, old] = this.looks.entries().next().value; old.dispose(); this.looks.delete(k); }
    }
    // a set-up that failed (e.g. a scene module's post() throws) is not retried every frame: only once the quality, the
    // camera or a module instance changes; its error stays in the status (set_viewport fx_status)
    const key = look._keyOf(Q, camera, mods), ctxs = mods.map(e => e.ctx);
    const failed = this._failed && this._failed.key === key && this._failed.ctxs.length === ctxs.length
      && this._failed.ctxs.every((c, i) => c === ctxs[i]) ? this._failed : null;
    this.status = { follow: !!settings?.follow, modules: mods.length, color: Q?.color?.mode || null, post: !!Q?.post, lut: Q?.lut || 'none', ao: !!Q?.ao,
                    ev: typeof Q?.color?.exposure === 'number' ? Q.color.exposure : 0, skipped: look.skipped, own: look.own || null, renderer: 'webgpu',
                    ...(failed ? { error: failed.error } : {}) };
    if (!look.isReady(Q, camera, mods)) {
      // the pipeline is built async (addon imports, LUT file): the plain view meanwhile; a frame is asked for when it lands
      if (!this._building && !failed) {
        this._building = look.ensure(Q, scene, camera, mods)
          .then(() => { this._failed = null; })
          .catch((e) => { this._failed = { key, ctxs, error: e.message || String(e) }; console.warn('[RT VP] 成片预览 (WebGPU):', e); })
          .finally(() => { this._building = null; this.onLoaded?.(); });
      }
      return false;
    }
    const pr = R.getPixelRatio();
    const pw = Math.max(1, Math.round(w * pr)), ph = Math.max(1, Math.round(h * pr));
    const rt = this.rt || (this.rt = new THREE.RenderTarget(pw, ph));
    if (rt.width !== pw || rt.height !== ph) rt.setSize(pw, ph);
    // no editor overlays: the set scene_io's Shots out render hides (helpers, grids, lines, gizmos)
    const hidden = [];
    const off = (o) => { if (o && o.visible) { o.visible = false; hidden.push(o); } };
    scene.traverse((o) => { if (o.isGridHelper || o.isLine || o.isLineSegments || o.isCameraHelper || o.isLightHelper) off(o); });
    for (const o of hide) off(o);
    const vp = R.getViewport(new THREE.Vector4()), sc = R.getScissor(new THREE.Vector4()), st = R.getScissorTest();
    const prevRT = R.getRenderTarget();
    // shortcut: three's passes (scene pass, GTAO, bloom) take their size from renderer.getDrawingBufferSize() with no
    // per-pipeline size, so the pane's size is lent to them for this render. Upgrade if three gets a per-pipeline size.
    R.getDrawingBufferSize = (t) => t.set(pw, ph);
    try {
      R.setClearColor(clearHex, 1.0);
      R.setOutputRenderTarget(rt);
      R.setRenderTarget(null);
      R.setViewport(0, 0, pw / pr, ph / pr);
      R.setScissorTest(false);
      look.render();
    } finally {
      delete R.getDrawingBufferSize;
      R.setOutputRenderTarget(null);
      R.setRenderTarget(prevRT);
      for (const o of hidden) o.visible = true;
    }
    // the target holds the finished display image: copied into the pane as is
    if (!this.blit) {
      const T = THREE.TSL, m = new THREE.NodeMaterial();
      m.fragmentNode = T.vec4(T.texture(rt.texture).rgb, 1);
      this.blit = new THREE.QuadMesh(m);
    }
    const tm = R.toneMapping, ocs = R.outputColorSpace, ac = R.autoClear;
    try {
      R.toneMapping = THREE.NoToneMapping;
      R.outputColorSpace = THREE.LinearSRGBColorSpace;
      // no tone map + linear output draws straight to the canvas, and a WebGPU clear ignores the scissor: autoClear
      // would wipe the panes drawn before this one (0.9.1: the top view black in tri / quad). The copy covers the pane
      R.autoClear = false;
      R.setViewport(x, y, w, h);
      R.setScissor(x, y, w, h);
      R.setScissorTest(true);
      this.blit.render(R);
    } finally {
      R.toneMapping = tm; R.outputColorSpace = ocs; R.autoClear = ac;
      R.setViewport(vp); R.setScissor(sc); R.setScissorTest(st);
    }
    return true;
  }

  dispose() {
    for (const l of this.looks.values()) l.dispose();
    this.looks.clear();
    this.rt?.dispose();
    this.blit?.material.dispose();
    this.rt = this.blit = null;
  }
}
