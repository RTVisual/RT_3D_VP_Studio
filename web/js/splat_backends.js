// 0.8.9: Gaussian splats on both renderers through one interface. scene_manager.js keeps the objects and their params.
//   WebGL2 (WebGLRenderer): Spark 2.4: one SparkRenderer, one SplatMesh per object, sorted on a worker.
//   WebGPU (WebGPURenderer): Radix (pinned build): one SplatRenderer for every object, sorted on the GPU in the frame.
// The editor params are baked into each object's splats (bakeSplats). A data pass (depth / color / mask / normal) turns
// every splat into an opaque disc over its alpha >= PASS_ALPHA core, with a flat colour or its encoded view depth,
// computed on the GPU by a per-object modifier, so switching passes never re-uploads splats.

export const PASS_ALPHA = 0.35;  // data passes keep each splat's opaque core, as the 0.7.1 shader did
const PASS_STD = 3.0;            // disc extent in standard deviations during data passes
const SH_K = [0, 3, 8, 15];

/**
 * Editor params -> splats to draw. raw: { count, positions, scalesVec3, quats (xyzw), colors, opacities, shDegree, shDC,
 * shRest (per splat: K coefficients of R, then G, then B) }. Returns centers relative to `origin` (kept small for the
 * libraries' half-float centers) and SH interleaved per coefficient (r, g, b), as Spark and Radix take them.
 */
export function bakeSplats(raw, d) {
  const n = raw.count | 0;
  const c = d.autoCenter && Array.isArray(d.centerOffset) ? d.centerOffset.map(v => +v || 0) : [0, 0, 0];
  const crop = d.cropRadius > 0 ? d.cropRadius : Infinity;
  const cut = Math.max(0, d.alphaCutoff ?? 0.015), gOp = d.opacity ?? 1;
  const an = d.anisotropy ?? 1;
  // the old kernel exp(-0.55 r^2 s) is a Gaussian 1/sqrt(s) as wide
  const sMul = (d.splatScale ?? 1) / Math.sqrt(Math.max(0.05, d.kernelSharpness ?? 1));
  const br = d.brightness ?? 1, sat = d.saturation ?? 1;
  const deg = (raw.shDC && raw.shRest && raw.shDegree) ? Math.min(3, raw.shDegree | 0) : 0, K = SH_K[deg];
  const Kr = raw.shCoeffs || K;  // coefficients stored per channel (may exceed the degree drawn)
  const P = raw.positions, O = raw.opacities;
  const keep = new Uint32Array(n);
  let m = 0, ox = 0, oy = 0, oz = 0;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3] - c[0], y = P[i * 3 + 1] - c[1], z = P[i * 3 + 2] - c[2];
    if (x * x + y * y + z * z > crop * crop || O[i] * gOp < cut) continue;
    keep[m++] = i; ox += x; oy += y; oz += z;
  }
  const origin = m ? [ox / m, oy / m, oz / m] : [0, 0, 0];
  const out = {
    count: m, origin, shDegree: deg,
    centers: new Float32Array(m * 3), scales: new Float32Array(m * 3), quats: new Float32Array(m * 4),
    rgb: new Float32Array(m * 3), opacity: new Float32Array(m), sh: deg ? new Float32Array(m * K * 3) : null
  };
  const S = raw.scalesVec3, Q = raw.quats, C = raw.colors, R = raw.shRest;
  for (let j = 0; j < m; j++) {
    const i = keep[j], i3 = i * 3, j3 = j * 3;
    out.centers[j3] = P[i3] - c[0] - origin[0];
    out.centers[j3 + 1] = P[i3 + 1] - c[1] - origin[1];
    out.centers[j3 + 2] = P[i3 + 2] - c[2] - origin[2];
    const avg = (S[i3] + S[i3 + 1] + S[i3 + 2]) / 3;
    for (let k = 0; k < 3; k++) out.scales[j3 + k] = (avg + (S[i3 + k] - avg) * an) * sMul;
    let qx = Q[i * 4], qy = Q[i * 4 + 1], qz = Q[i * 4 + 2], qw = Q[i * 4 + 3];
    const ql = Math.hypot(qx, qy, qz, qw) || 1;
    out.quats.set([qx / ql, qy / ql, qz / ql, qw / ql], j * 4);
    let r = C[i3] * br, g = C[i3 + 1] * br, b = C[i3 + 2] * br;
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    out.rgb[j3] = Math.min(1, Math.max(0, l + (r - l) * sat));
    out.rgb[j3 + 1] = Math.min(1, Math.max(0, l + (g - l) * sat));
    out.rgb[j3 + 2] = Math.min(1, Math.max(0, l + (b - l) * sat));
    out.opacity[j] = Math.min(1, O[i] * gOp);
    if (deg) {
      const base = i * Kr * 3, ob = j * K * 3;
      for (let k = 0; k < K; k++) for (let ch = 0; ch < 3; ch++) out.sh[ob + k * 3 + ch] = R[base + ch * Kr + k] * br;
    }
  }
  return out;
}

/** The transform of the drawn splats inside the object (applied to `inner`): flipY turns 3DGS captures (y down) up. */
function placeInner(inner, d, origin) {
  const flip = !!d.flipY;
  inner.rotation.set(flip ? Math.PI : 0, 0, 0);
  // R_flip * (stored + origin): rotate the origin like the splats
  inner.position.set(origin[0], flip ? -origin[1] : origin[1], flip ? -origin[2] : origin[2]);
  inner.updateMatrix();
}

/** sRGB bytes of a colour ('#rrggbb' or 0xrrggbb), unconverted (data passes write them as is). */
function hexBytes(hex) {
  if (typeof hex === 'string') hex = parseInt(hex.replace('#', ''), 16) || 0;
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}

/** Pass state shared by both backends: mode 0 beauty, 1 depth, 2 flat colour; per object: rec.splatDraw.flat (rgb). */
function passColor(mode, rec, colorFor) {
  if (mode === 'normal') return [0.5, 0.5, 1.0];
  if (mode === 'color' || mode === 'mask') {
    const hex = colorFor(rec, mode);
    return hexBytes(hex !== undefined && hex !== null ? hex : 0xffffff);
  }
  return [1, 1, 1];
}
const passMode = (mode) => mode === 'depth' ? 1 : (['color', 'mask', 'normal'].includes(mode) ? 2 : 0);

// ------------------------------------------------------------------------------------------------- Spark (WebGL2)
const SPARK_PASS_GLSL = (i, o) => `
  ${o.gsplat} = ${i.gsplat};
  if (${i.mode} > 0.5) {
    float op = ${i.gsplat}.rgba.a;
    ${o.gsplat}.scales *= op > ${PASS_ALPHA.toFixed(4)} ? sqrt(2.0 * log(op / ${PASS_ALPHA.toFixed(4)})) / ${PASS_STD.toFixed(2)} : 0.0;
    if (op <= ${PASS_ALPHA.toFixed(4)}) ${o.gsplat}.flags = 0u;
    vec3 rgb = ${i.flat};
    if (${i.mode} < 1.5) {
      float d = -(${i.mv} * vec4(${i.gsplat}.center, 1.0)).z;
      float normD;
      if (${i.dm} < 0.5) {
        normD = clamp(1.0 - (d - ${i.dn}) / max(0.5, ${i.df} - ${i.dn}) * 0.92, 0.05, 1.0);
      } else if (${i.dm} < 1.5) {
        float invN = 1.0 / max(${i.dn}, 1e-4);
        float invF = 1.0 / max(${i.df}, ${i.dn} + 1e-4);
        normD = clamp((1.0 / max(d, 1e-4) - invF) / max(invN - invF, 1e-6), 0.0, 1.0);
      } else {
        normD = clamp(d / max(${i.df}, 1e-4), 0.0, 1.0);
      }
      rgb = vec3(normD);
      if (${i.dp} > 0.5) {
        float q = floor(normD * 65535.0 + 0.5);
        float hi = floor(q / 256.0);
        rgb = vec3(hi / 255.0, (q - hi * 256.0) / 255.0, 1.0);
      }
    }
    ${o.gsplat}.rgba = vec4(rgb, 1.0);
  }`;

class SparkBackend {
  constructor(sm, lib) {
    this.sm = sm;
    this.lib = lib;
    const spark = this.spark = new lib.SparkRenderer({ renderer: sm.renderer, accumExtSplats: false });
    // splats write their colours as stored (sRGB), like the 0.7.1 shader: no linearizing into linear targets
    const before = spark.onBeforeRender;
    spark.onBeforeRender = function (...a) { before.apply(this, a); this.uniforms.encodeLinear.value = false; };
    spark.raycast = () => {};
    spark.name = 'RT_SparkRenderer';
    spark.userData.rtSplatRenderer = true;
    sm.scene.add(spark);
    this.look = { falloff: spark.falloff, maxStdDev: spark.maxStdDev, blurAmount: spark.blurAmount, preBlurAmount: spark.preBlurAmount };
    this._mv = new sm.THREE.Matrix4();
    const D = lib.dyno;
    this.u = { mode: D.dynoFloat(0), dn: D.dynoFloat(0.8), df: D.dynoFloat(32), dm: D.dynoFloat(0), dp: D.dynoFloat(0) };
    this.mode = 0;
  }

  build(rec, b) {
    const { PackedSplats, SplatMesh, utils, dyno: D } = this.lib;
    const THREE = this.sm.THREE;
    const n = b.count;
    const cap = Math.ceil(Math.max(1, n) / 2048) * 2048;  // PackedSplats drops splats past the last full 2048-row
    const arr = new Uint32Array(cap * 4);
    for (let i = 0; i < n; i++) {
      const i3 = i * 3, i4 = i * 4;
      utils.setPackedSplat(arr, i, b.centers[i3], b.centers[i3 + 1], b.centers[i3 + 2],
        b.scales[i3], b.scales[i3 + 1], b.scales[i3 + 2],
        b.quats[i4], b.quats[i4 + 1], b.quats[i4 + 2], b.quats[i4 + 3],
        b.opacity[i], b.rgb[i3], b.rgb[i3 + 1], b.rgb[i3 + 2]);
    }
    const extra = {};
    if (b.shDegree) {
      const K = SH_K[b.shDegree];
      const bands = [[1, 3, 2, 'sh1', utils.encodeSh1Rgb], [2, 5, 4, 'sh2', utils.encodeSh2Rgb], [3, 7, 4, 'sh3', utils.encodeSh3Rgb]];
      let first = 0;
      for (const [band, nc, words, key, enc] of bands) {
        if (band > b.shDegree) break;
        const a = extra[key] = new Uint32Array(cap * words);
        const tmp = new Float32Array(nc * 3);
        for (let i = 0; i < n; i++) {
          tmp.set(b.sh.subarray(i * K * 3 + first * 3, i * K * 3 + (first + nc) * 3));
          enc(a, i, tmp);
        }
        first += nc;
      }
    }
    const packedSplats = new PackedSplats({ packedArray: arr, numSplats: n, extra });
    let draw = rec.splatDraw;
    if (!draw) {
      draw = rec.splatDraw = { flat: D.dynoVec3(new THREE.Vector3(1, 1, 1)), mv: D.dynoMat4(new THREE.Matrix4()) };
      const u = this.u;
      draw.modifier = D.dynoBlock({ gsplat: D.Gsplat }, { gsplat: D.Gsplat }, ({ gsplat }) => {
        const pass = D.dyno({
          inTypes: { gsplat: D.Gsplat, mode: 'float', flat: 'vec3', mv: 'mat4', dn: 'float', df: 'float', dm: 'float', dp: 'float' },
          outTypes: { gsplat: D.Gsplat },
          statements: ({ inputs, outputs }) => D.unindentLines(SPARK_PASS_GLSL(inputs, outputs))
        });
        return { gsplat: pass.apply({ gsplat, mode: u.mode, flat: draw.flat, mv: draw.mv, dn: u.dn, df: u.df, dm: u.dm, dp: u.dp }).gsplat };
      });
    }
    if (draw.mesh) this._dispose(draw);
    const mesh = draw.mesh = new SplatMesh({ packedSplats, objectModifier: draw.modifier, raycastable: false });
    mesh.raycast = () => {};
    mesh.name = 'RT_Splats';
    mesh.matrixAutoUpdate = false;
    placeInner(mesh, rec.data, b.origin);
    rec.pointsMesh.add(mesh);
    draw.inner = mesh;
    return mesh.initialized;
  }

  place(rec, origin) { if (rec.splatDraw?.inner) placeInner(rec.splatDraw.inner, rec.data, origin); }

  _dispose(draw) {
    draw.mesh.removeFromParent();
    try { draw.mesh.dispose(); } catch (e) {}
    draw.mesh = draw.inner = null;
  }

  remove(rec) { if (rec.splatDraw?.mesh) this._dispose(rec.splatDraw); }

  setPass(mode, recs, colorFor) {
    const pm = passMode(mode), s = this.spark;
    this.mode = pm;
    this.u.mode.value = pm;
    Object.assign(s, pm ? { falloff: 0, maxStdDev: PASS_STD, blurAmount: 0, preBlurAmount: 0 } : this.look);
    for (const rec of recs) {
      const draw = rec.splatDraw;
      if (!draw?.mesh) continue;
      const [r, g, b] = passColor(mode, rec, colorFor);
      const key = `${pm}:${r}:${g}:${b}`;
      if (draw.passKey === key) continue;  // updateVersion re-runs the modifier over every splat
      draw.passKey = key;
      draw.flat.value.set(r, g, b);
      draw.mesh.updateVersion();
    }
  }

  sync(camera, recs) {
    const du = this.sm._ensureSharedDepthUniforms();
    this.u.dn.value = du.uDepthNear.value; this.u.df.value = du.uDepthFar.value;
    this.u.dm.value = du.uDepthMode.value; this.u.dp.value = du.uDepthPack.value;
    if (this.mode !== 1 || !camera) return;
    camera.updateMatrixWorld(true);
    for (const rec of recs) {
      const draw = rec.splatDraw;
      if (!draw?.mesh) continue;
      draw.mesh.updateMatrixWorld(true);
      const mv = this._mv.multiplyMatrices(camera.matrixWorldInverse, draw.mesh.matrixWorld);
      if (draw.mv.value.equals(mv)) continue;
      draw.mv.value.copy(mv);
      draw.mesh.updateVersion();
    }
  }

  async prepare(camera) {
    if (!camera) return;
    // update() returns early while a sort (started by a render) runs, so wait for that one, then sort for `camera`
    const s = this.spark, idle = async () => {
      for (let i = 0; i < 1000 && (s.sorting || s.sortTimeoutId !== undefined); i++) await new Promise(r => setTimeout(r, 4));
    };
    await idle();
    await s.update({ scene: this.sm.scene, camera });
    await idle();
  }
}

// ------------------------------------------------------------------------------------------------- Radix (WebGPU)
class RadixBackend {
  constructor(sm, lib, T) {
    this.sm = sm;
    this.lib = lib;
    this.T = T;
    const sr = this.sr = new lib.SplatRenderer({ renderer: sm.renderer });
    sr.name = 'RT_SplatRenderer';
    sr.userData.rtSplatRenderer = true;
    sm.scene.add(sr);
    this.look = { falloff: sr.params.falloff, maxStdDev: sr.params.maxStdDev };
    this.objectLook = { blurAmount: sr.objectParams.blurAmount, preBlurAmount: sr.objectParams.preBlurAmount };
    const du = sm._ensureSharedDepthUniforms();
    const ref = (o) => T.reference('value', 'float', o);
    this.uMode = T.uniform(0);
    this.uFlat = T.uniform(new sm.THREE.Vector3(1, 1, 1));
    const near = ref(du.uDepthNear), far = ref(du.uDepthFar), dMode = ref(du.uDepthMode), dPack = ref(du.uDepthPack);
    // the same encodings as the mesh depth pass (scene_manager._getSharedPassMaterial)
    this.passModifier = (s, ctx) => {
      const out = s.toVar();
      T.If(this.uMode.greaterThan(0.5), () => {
        const op = s.get('opacity');
        const core = T.sqrt(T.max(T.log(op.div(PASS_ALPHA)).mul(2.0), 0.0)).div(PASS_STD);
        out.get('scales').assign(s.get('scales').mul(core));
        out.get('opacity').assign(T.select(op.greaterThan(PASS_ALPHA), 1.0, 0.0));
        const d = ctx.objectToHead.mul(T.vec4(s.get('center'), 1.0)).z.negate();
        const ramp = T.clamp(T.float(1).sub(d.sub(near).div(T.max(far.sub(near), 0.5)).mul(0.92)), 0.05, 1.0);
        const invN = T.float(1).div(T.max(near, 1e-4)), invF = T.float(1).div(T.max(far, near.add(1e-4)));
        const inverse = T.clamp(T.float(1).div(T.max(d, 1e-4)).sub(invF).div(T.max(invN.sub(invF), 1e-6)), 0.0, 1.0);
        const metric = T.clamp(d.div(T.max(far, 1e-4)), 0.0, 1.0);
        const normD = T.select(dMode.lessThan(0.5), ramp, T.select(dMode.lessThan(1.5), inverse, metric));
        const q = T.floor(normD.mul(65535.0).add(0.5)), hi = T.floor(q.div(256.0));
        const depthRgb = T.select(dPack.greaterThan(0.5), T.vec3(hi.div(255.0), q.sub(hi.mul(256.0)).div(255.0), 1.0), T.vec3(normD));
        out.get('rgb').assign(T.select(this.uMode.lessThan(1.5), depthRgb, this.uFlat));
      });
      return out;
    };
    this.gens = new Map();
    this.collectionKey = '';
  }

  _generator(deg) {
    if (!this.gens.has(deg)) {
      const base = this.lib.SplatGenerator.fromSplats({
        layout: 'extSplats', modifiers: [this.passModifier], sh: deg ? { codec: 'ext', degree: deg } : undefined
      });
      this.gens.set(deg, {
        generateSplat: base.generateSplat,
        bind: (data, ctx) => { base.bind(data, ctx); this.uFlat.value.fromArray(data.flat); }
      });
    }
    return this.gens.get(deg);
  }

  build(rec, b) {
    const { ArrayData, Splats, Sh, GpuArrays, SplatCollection } = this.lib;
    const n = b.count;
    const draw = rec.splatDraw || (rec.splatDraw = { flat: [1, 1, 1] });
    if (!draw.inner) {
      draw.inner = new this.sm.THREE.Object3D();
      draw.inner.name = 'RT_Splats';
      draw.inner.matrixAutoUpdate = false;
      rec.pointsMesh.add(draw.inner);
    }
    placeInner(draw.inner, rec.data, b.origin);
    draw.object = null;  // leaves the collection; Radix calls its release (freeing the old arrays) once nothing draws it
    if (n > 0) {
      const data = new ArrayData({ bundles: { extSplats: Splats.EXT }, count: n });
      const bundle = data.bundles.extSplats, s = Splats.makeSplat();
      for (let i = 0; i < n; i++) {
        const i3 = i * 3, i4 = i * 4;
        s.center.x = b.centers[i3]; s.center.y = b.centers[i3 + 1]; s.center.z = b.centers[i3 + 2];
        s.scales.x = b.scales[i3]; s.scales.y = b.scales[i3 + 1]; s.scales.z = b.scales[i3 + 2];
        s.quaternion.x = b.quats[i4]; s.quaternion.y = b.quats[i4 + 1]; s.quaternion.z = b.quats[i4 + 2]; s.quaternion.w = b.quats[i4 + 3];
        s.rgb.r = b.rgb[i3]; s.rgb.g = b.rgb[i3 + 1]; s.rgb.b = b.rgb[i3 + 2];
        s.opacity = b.opacity[i];
        Splats.store(bundle, i, s);
      }
      if (b.shDegree) {
        Sh.add(data, 'ext', b.shDegree);
        const enc = Sh.encoder(data), K = SH_K[b.shDegree] * 3;
        for (let i = 0; i < n; i++) enc(i, b.sh.subarray(i * K, (i + 1) * K));
      }
      const arrays = GpuArrays.fromData(this.sm.renderer, data);
      draw.object = SplatCollection.object({
        generator: this._generator(b.shDegree), data: { splats: arrays, flat: draw.flat }, count: n,
        matrixWorld: draw.inner.matrixWorld, release: () => arrays.dispose()
      });
    }
    this.collectionKey = '';  // rebuilt at the next sync
    return Promise.resolve();
  }

  place(rec, origin) { if (rec.splatDraw?.inner) placeInner(rec.splatDraw.inner, rec.data, origin); }

  remove(rec) {
    const draw = rec.splatDraw;
    if (!draw) return;
    draw.object = null;
    draw.inner?.removeFromParent();
    draw.inner = null;
    this.collectionKey = '';
  }

  setPass(mode, recs, colorFor) {
    const pm = passMode(mode), sr = this.sr;
    this.uMode.value = pm;
    Object.assign(sr.params, pm ? { falloff: 0, maxStdDev: PASS_STD } : this.look);
    Object.assign(sr.objectParams, pm ? { blurAmount: 0, preBlurAmount: 0 } : this.objectLook);
    for (const rec of recs) {
      const draw = rec.splatDraw;
      if (draw) { const c = passColor(mode, rec, colorFor); draw.flat[0] = c[0]; draw.flat[1] = c[1]; draw.flat[2] = c[2]; }
    }
  }

  sync(camera, recs) {
    const live = [];
    for (const rec of recs) {
      const obj = rec.splatDraw?.object;
      if (!obj) continue;
      let shown = true;
      for (let o = rec.splatDraw.inner; o && shown; o = o.parent) shown = o.visible;
      obj.params = shown ? {} : { minPixelRadius: 1e9 };  // hidden: every splat culled, the collection stays
      live.push(obj);
    }
    const key = live.map(o => o.count).join(',') + '|' + live.length;
    if (key !== this.collectionKey || live.some((o, i) => this._live?.[i] !== o)) {
      this.sr.collection = new this.lib.SplatCollection(live);
      this.collectionKey = key;
      this._live = live;
    }
  }

  async prepare(camera) {
    if (!camera || this.sr.sortMode !== 'cpu' || !this._live?.length) return;
    // WebGL2 fallback of the WebGPU renderer: the order comes from a worker; sort for this camera before drawing
    const view = this.sr.viewFor(camera);
    view.apply(await view.sort(camera));
  }
}

/** The backend of a scene manager's renderer, loading its library on first use. */
export async function createSplatBackend(sm) {
  if (sm.renderer?.isWebGPURenderer) {
    await sm.rendererReady;
    const [lib, T] = await Promise.all([import('@sparkjsdev/radix'), import('three/tsl')]);
    return new RadixBackend(sm, lib, T);
  }
  return new SparkBackend(sm, await import('@sparkjsdev/spark'));
}
