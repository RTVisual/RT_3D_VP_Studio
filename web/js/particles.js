/* RT 3D VP Studio — particle effects with three.quarks (0.8.5). No side effects at import time
 * (ComfyUI imports every web/js/*.js into its own page).
 *
 * A scene object of type "particles" = {preset, rate, size, speed, color, wind, seed, prewarm, passes, light}. Presets:
 * fire, smoke, dust, sparks, embers, rain, snow, mist. The simulation is three.quarks (MIT; vendor_modules/), driven
 * deterministically: fixed sub-steps of 1/(8·fps) and a seeded random generator in place of Math.random while it
 * steps, so frame N always looks the same however you got there (scrubbing back re-simulates from the start; playing
 * and rendering forward just keep stepping). Motion-blur sub-frames land on the 1/8-frame grid.
 * Passes: always in the shader pass; in the mask pass only with passes.mask (flat mask colour, alpha-tested);
 * never in depth / normal / color (smoke has no single depth). The path tracer does not render particles.
 */

export const PARTICLE_PRESETS = Object.freeze({
  fire: { label: '火', blend: 'add', light: true },
  smoke: { label: '烟', blend: 'normal' },
  dust: { label: '尘', blend: 'normal' },
  sparks: { label: '火花', blend: 'add' },
  embers: { label: '余烬', blend: 'add' },
  rain: { label: '雨', blend: 'normal' },
  snow: { label: '雪', blend: 'normal' },
  mist: { label: '薄雾', blend: 'normal' },
});
export const PARTICLE_KEYS = Object.freeze(Object.keys(PARTICLE_PRESETS));

const SUB = 8;  // sub-steps per frame

const clampNum = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

/** Fill in defaults for the particle fields of an object (the rest of the object data is untouched). */
export function normalizeParticleParams(d = {}) {
  const preset = PARTICLE_KEYS.includes(d.preset) ? d.preset : 'smoke';
  const wind = Array.isArray(d.wind) ? d.wind.slice(0, 3).map(v => clampNum(v, -50, 50, 0)) : [0, 0, 0];
  while (wind.length < 3) wind.push(0);
  const passes = { shader: true, mask: !!(d.passes && d.passes.mask) };
  return {
    preset,
    rate: clampNum(d.rate, 0, 20, 1),
    size: clampNum(d.size, 0.05, 20, 1),
    speed: clampNum(d.speed, 0, 20, 1),
    particleColor: typeof d.particleColor === 'string' && /^#[0-9a-f]{6}$/i.test(d.particleColor) ? d.particleColor : null,
    wind,
    seed: Math.max(1, Math.round(clampNum(d.seed, 1, 1e9, 1))),
    prewarm: clampNum(d.prewarm, 0, 20, ['rain', 'snow', 'mist', 'smoke', 'fire', 'dust'].includes(preset) ? 3 : 0),
    area: clampNum(d.area, 0.1, 100, ['rain', 'snow'].includes(preset) ? 12 : (preset === 'mist' || preset === 'dust' ? 8 : 1)),
    light: d.light !== undefined ? !!d.light : !!PARTICLE_PRESETS[preset].light,
    passes
  };
}

function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  const f = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  f.state = () => a;
  f.setState = (s) => { a = s >>> 0; };
  return f;
}

// ------------------------------------------------------------------------------------------------ textures
const TEX = new Map();
/** Procedural sprites (no image files): soft dot, puffy smoke (seeded value noise), rain streak, snow flake. */
function spriteTexture(THREE, kind) {
  if (TEX.has(kind)) return TEX.get(kind);
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const img = g.createImageData(S, S);
  const rnd = mulberry32(kind.length * 7919 + 13);
  const grid = 8, noise = [];
  for (let i = 0; i < (grid + 1) * (grid + 1); i++) noise.push(rnd());
  const vn = (x, y) => {
    const gx = x * grid, gy = y * grid, ix = Math.min(grid - 1, Math.floor(gx)), iy = Math.min(grid - 1, Math.floor(gy));
    const fx = gx - ix, fy = gy - iy, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const n = (i, j) => noise[j * (grid + 1) + i];
    return (n(ix, iy) * (1 - u) + n(ix + 1, iy) * u) * (1 - v) + (n(ix, iy + 1) * (1 - u) + n(ix + 1, iy + 1) * u) * v;
  };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const nx = (x + 0.5) / S, ny = (y + 0.5) / S, dx = nx - 0.5, dy = ny - 0.5, r = Math.sqrt(dx * dx + dy * dy) * 2;
    let a;
    if (kind === 'streak') a = Math.max(0, 1 - Math.abs(dx) * 14) * Math.max(0, 1 - Math.abs(dy) * 2.1);
    else if (kind === 'puff') a = Math.max(0, 1 - r) ** 1.5 * (0.55 + 0.45 * vn(nx, ny)) * (0.7 + 0.3 * vn(nx * 0.5 + 0.3, ny * 0.5));
    else if (kind === 'flake') a = Math.max(0, 1 - r * 1.15) ** 0.8;
    else a = Math.max(0, 1 - r) ** 2;  // dot
    const o = (y * S + x) * 4;
    img.data[o] = img.data[o + 1] = img.data[o + 2] = 255;
    img.data[o + 3] = Math.round(Math.max(0, Math.min(1, a)) * 255);
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  TEX.set(kind, tex);
  return tex;
}

// ------------------------------------------------------------------------------------------------ presets
function hexToV4(Q, hex, a = 1) {
  const n = parseInt(hex.slice(1), 16);
  return new Q.Vector4(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, a);
}

function buildSystem(THREE, Q, p) {
  const C = (v) => new Q.ConstantValue(v);
  const I = (a, b) => new Q.IntervalValue(a, b);
  const V4 = (r, g, b, a) => new Q.Vector4(r, g, b, a);
  const curve = (pts) => new Q.PiecewiseBezier([[new Q.Bezier(...pts), 0]]);
  const grad = (cols, alphas) => new Q.Gradient(cols.map(([c, t]) => [new Q.Vector3(c[0], c[1], c[2]), t]), alphas);
  const S = p.size, R = p.rate, SP = p.speed, A = p.area;
  const tint = p.particleColor ? hexToV4(Q, p.particleColor) : null;
  let cfg, tex, blending = THREE.NormalBlending, mode = Q.RenderMode.BillBoard, behaviors = [], extra = {};
  switch (p.preset) {
    case 'fire':
      tex = 'puff'; blending = THREE.AdditiveBlending;
      cfg = { duration: 1, startLife: I(0.45, 0.9), startSpeed: I(0.6 * SP, 1.3 * SP), startSize: I(0.25 * S, 0.5 * S),
              startColor: new Q.ConstantColor(tint || V4(0.9, 0.42, 0.12, 0.8)), emissionOverTime: C(45 * R),
              shape: new Q.ConeEmitter({ radius: 0.25 * S, angle: 0.12, thickness: 1 }) };
      behaviors = [new Q.SizeOverLife(curve([1, 0.85, 0.5, 0.1])),
                   new Q.ColorOverLife(grad([[[1, 0.9, 0.6], 0], [[1, 0.45, 0.1], 0.4], [[0.5, 0.12, 0.05], 1]], [[0, 0], [1, 0.1], [0.8, 0.6], [0, 1]])),
                   new Q.ApplyForce(new Q.Vector3(0, 1, 0), C(1.2 * SP))];
      break;
    case 'smoke':
      tex = 'puff';
      cfg = { duration: 2, startLife: I(3, 5), startSpeed: I(0.3 * SP, 0.7 * SP), startSize: I(0.6 * S, 1.1 * S),
              startColor: new Q.ConstantColor(tint || V4(0.22, 0.22, 0.23, 0.7)), emissionOverTime: C(9 * R),
              startRotation: I(0, Math.PI * 2), shape: new Q.ConeEmitter({ radius: 0.3 * S, angle: 0.25, thickness: 1 }) };
      behaviors = [new Q.SizeOverLife(curve([0.6, 1.2, 1.8, 2.5])),
                   new Q.ColorOverLife(grad([[[1, 1, 1], 0], [[1, 1, 1], 1]], [[0, 0], [0.55, 0.15], [0.35, 0.6], [0, 1]])),
                   new Q.RotationOverLife(I(-0.4, 0.4)), new Q.ApplyForce(new Q.Vector3(0, 1, 0), C(0.25 * SP))];
      break;
    case 'dust':
      tex = 'puff';
      cfg = { duration: 4, startLife: I(4, 7), startSpeed: I(0.05 * SP, 0.2 * SP), startSize: I(0.05 * S, 0.18 * S),
              startColor: new Q.ConstantColor(tint || V4(0.85, 0.78, 0.66, 1)), emissionOverTime: C(40 * R),
              shape: new Q.RectangleEmitter({ width: A, height: A, thickness: 1 }) };
      behaviors = [new Q.ColorOverLife(grad([[[1, 1, 1], 0], [[1, 1, 1], 1]], [[0, 0], [0.45, 0.25], [0.45, 0.75], [0, 1]])),
                   new Q.Noise(C(0.6), C(0.15 * SP))];
      extra.rotX = -Math.PI / 2;  // emit across the ground plane
      break;
    case 'sparks':
      tex = 'dot'; blending = THREE.AdditiveBlending; mode = Q.RenderMode.StretchedBillBoard;
      cfg = { duration: 1, startLife: I(0.4, 1.0), startSpeed: I(3 * SP, 7 * SP), startSize: I(0.03 * S, 0.06 * S),
              startColor: new Q.ConstantColor(tint || V4(1, 0.75, 0.35, 1)), emissionOverTime: C(80 * R),
              shape: new Q.ConeEmitter({ radius: 0.05, angle: 0.6, thickness: 1 }),
              rendererEmitterSettings: { speedFactor: 0.04, lengthFactor: 1 } };
      behaviors = [new Q.ApplyForce(new Q.Vector3(0, -1, 0), C(9.8)),
                   new Q.ColorOverLife(grad([[[1, 1, 0.8], 0], [[1, 0.3, 0.05], 1]], [[1, 0], [1, 0.6], [0, 1]]))];
      break;
    case 'embers':
      tex = 'dot'; blending = THREE.AdditiveBlending;
      cfg = { duration: 2, startLife: I(2, 4), startSpeed: I(0.3 * SP, 0.9 * SP), startSize: I(0.025 * S, 0.06 * S),
              startColor: new Q.ConstantColor(tint || V4(1, 0.5, 0.15, 1)), emissionOverTime: C(25 * R),
              shape: new Q.ConeEmitter({ radius: 0.4 * S, angle: 0.5, thickness: 1 }) };
      behaviors = [new Q.Noise(C(1.2), C(0.6 * SP)), new Q.ApplyForce(new Q.Vector3(0, 1, 0), C(0.35 * SP)),
                   new Q.ColorOverLife(grad([[[1, 0.8, 0.4], 0], [[0.8, 0.2, 0.05], 1]], [[0, 0], [1, 0.1], [0.9, 0.7], [0, 1]]))];
      break;
    case 'rain':
      tex = 'streak'; mode = Q.RenderMode.StretchedBillBoard;
      cfg = { duration: 1, startLife: C(1.4), startSpeed: C(9 * SP), startSize: C(0.025 * S),
              startColor: new Q.ConstantColor(tint || V4(0.75, 0.8, 0.9, 0.55)), emissionOverTime: C(600 * R),
              shape: new Q.RectangleEmitter({ width: A, height: A, thickness: 1, spread: 0 }),
              rendererEmitterSettings: { speedFactor: 0.05, lengthFactor: 1 } };
      extra.rotX = Math.PI / 2;  // rectangle faces down: rain falls
      break;
    case 'snow':
      tex = 'flake';
      cfg = { duration: 4, startLife: C(8), startSpeed: C(0.8 * SP), startSize: I(0.03 * S, 0.07 * S),
              startColor: new Q.ConstantColor(tint || V4(1, 1, 1, 0.9)), emissionOverTime: C(120 * R),
              shape: new Q.RectangleEmitter({ width: A, height: A, thickness: 1, spread: 0 }) };
      behaviors = [new Q.Noise(C(0.5), C(0.25 * SP))];
      extra.rotX = Math.PI / 2;
      break;
    case 'mist':
    default:
      tex = 'puff';
      cfg = { duration: 6, startLife: I(8, 12), startSpeed: I(0.02 * SP, 0.08 * SP), startSize: I(1.5 * S, 3 * S),
              startColor: new Q.ConstantColor(tint || V4(0.85, 0.88, 0.92, 1)), emissionOverTime: C(3 * R),
              startRotation: I(0, Math.PI * 2), shape: new Q.RectangleEmitter({ width: A, height: A, thickness: 1 }) };
      behaviors = [new Q.ColorOverLife(grad([[[1, 1, 1], 0], [[1, 1, 1], 1]], [[0, 0], [0.18, 0.3], [0.18, 0.7], [0, 1]])),
                   new Q.RotationOverLife(I(-0.05, 0.05))];
      extra.rotX = -Math.PI / 2;
  }
  if (p.wind.some(v => v)) {
    const w = new Q.Vector3(p.wind[0], p.wind[1], p.wind[2]);
    const m = w.length();
    behaviors.push(new Q.ApplyForce(w.normalize(), C(m)));
  }
  const material = new THREE.MeshBasicMaterial({ map: spriteTexture(THREE, tex), transparent: true, depthWrite: false,
                                                  blending, side: THREE.DoubleSide, toneMapped: false });
  const ps = new Q.ParticleSystem({ ...cfg, looping: true, prewarm: false, autoDestroy: false, worldSpace: true,
                                    renderMode: mode, material, behaviors });
  return { ps, extra };
}

// ------------------------------------------------------------------------------------------------ manager
export class ParticleManager {
  constructor(app) {
    this.app = app;
    this.systems = new Map();  // object id -> entry
    this.batch = null;
    this.Q = null;
    this.pending = new Set();
    this.mode = 'shaded';
  }

  get THREE() { return this.app.THREE || window.THREE; }

  lib() {
    if (!this._lib) {
      this._lib = import('three.quarks').then((Q) => {
        this.Q = Q;
        this.batch = new Q.BatchedRenderer();
        this.batch.name = 'RTParticles';
        this.batch.userData.rtParticles = true;
        this.app.sceneManager.scene.add(this.batch);
        return Q;
      });
      this._lib.catch(() => { this._lib = null; });
    }
    return this._lib;
  }

  /** Build (or rebuild after a parameter change) the system of a particles object record. */
  ensure(rec) {
    const job = this._ensure(rec).catch((e) => {
      console.warn('[RT 3D VP] particles:', e);
      this.errors = [...(this.errors || []).slice(-9), `${rec?.data?.name || rec?.data?.id}: ${e?.message || e}`];
    }).finally(() => this.pending.delete(job));
    this.pending.add(job);
    return job;
  }

  async _ensure(rec) {
    const Q = await this.lib();
    const THREE = this.THREE;
    const id = rec.data.id;
    const p = normalizeParticleParams(rec.data);
    Object.assign(rec.data, { preset: p.preset, rate: p.rate, size: p.size, speed: p.speed, wind: p.wind, seed: p.seed,
                              prewarm: p.prewarm, area: p.area, light: p.light, passes: p.passes,
                              ...(p.particleColor ? { particleColor: p.particleColor } : {}) });
    this.remove(id);
    const { ps, extra } = buildSystem(THREE, Q, p);
    ps.emitter.name = 'RTParticleEmitter';
    // (no rtShaderOnly tag: quarks skips systems whose emitter is hidden; pass visibility is applyPassMode's job)
    if (extra.rotX) ps.emitter.rotation.x = extra.rotX;
    rec.mesh.add(ps.emitter);
    this.batch.addSystem(ps);
    let light = null;
    if (p.light) {
      light = new THREE.PointLight(p.particleColor || 0xff8a3a, 0.9 * p.rate ** 0.5, 4 * p.size, 2);
      light.position.set(0, 0.5 * p.size, 0);
      light.userData.rtParticleLight = true;
      rec.mesh.add(light);
    }
    const entry = { id, rec, ps, p, light, rng: mulberry32(p.seed), simT: null, mask: null };
    this.systems.set(id, entry);
    this.reset(entry);
    this.setFrame(this.app.engine?.currentFrame || 0);
  }

  remove(id) {
    const e = this.systems.get(id);
    if (!e) return;
    try { this.batch?.deleteSystem(e.ps); } catch (err) {}
    e.ps.emitter.parent?.remove(e.ps.emitter);
    try { e.ps.dispose(); } catch (err) {}
    if (e.light) e.light.parent?.remove(e.light);
    if (e.mask) e.mask.dispose();
    this.systems.delete(id);
  }

  async ready() {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  reset(e) {
    try { e.ps.restart(); } catch (err) {}
    e.rng = mulberry32(e.p.seed);
    e.simT = -e.p.prewarm;
  }

  /** Bring every system to `frame` (fractional allowed): forward by stepping, backward by re-simulating. */
  setFrame(frame) {
    if (!this.systems.size) return;
    const fps = this.app.engine?.fps || 24;
    const h = 1 / (fps * SUB);
    const tTarget = Math.round(Number(frame) * SUB) * h;  // on the 1/8-frame grid
    const realRandom = Math.random;
    let stepped = false;
    try {
      for (const e of this.systems.values()) {
        if (e.simT === null || tTarget < e.simT - 1e-9) this.reset(e);
        if (tTarget - e.simT < h / 2) continue;
        Math.random = e.rng;
        const rec = e.rec, data = rec.data, mesh = rec.mesh;
        const animated = data.keyframes && Object.keys(data.keyframes).length && this.app.engine;
        while (e.simT < tTarget - h / 2) {
          if (animated) {  // the emitter follows its own animation while simulating
            const st = this.app.engine.evaluateObject(data, (e.simT + h) * fps);
            if (st?.position) mesh.position.set(st.position[0], st.position[1], st.position[2]);
            mesh.updateMatrixWorld(true);
          }
          e.ps.update(h);
          e.simT += h;
          stepped = true;
        }
        Math.random = realRandom;
        if (e.light) {  // deterministic flicker
          const t = tTarget;
          e.light.intensity = 0.9 * e.p.rate ** 0.5 * (0.82 + 0.1 * Math.sin(t * 17.3 + e.p.seed) + 0.08 * Math.sin(t * 31.7 + e.p.seed * 2.1));
        }
      }
    } finally {
      Math.random = realRandom;
    }
    if (stepped) for (const b of this.batch.batches) b.update();
  }

  /** Pass visibility: shader = as authored; mask = only systems with passes.mask, flat mask colour; else hidden. */
  applyPassMode(mode) {
    if (!this.batch) return;
    this.mode = mode;
    const sm = this.app.sceneManager;
    const shaded = (mode === 'shaded' || mode === 'wireframe');
    this.batch.visible = shaded || mode === 'mask';
    for (const e of this.systems.values()) {
      if (e.light) e.light.visible = shaded;
      const idx = this.batch.systemToBatchIndex?.get(e.ps);
      const b = idx !== undefined ? this.batch.batches[idx] : null;
      if (!b) continue;
      if (!b.userData.rtOrigMaterial) b.userData.rtOrigMaterial = b.material;
      if (mode === 'mask') {
        b.visible = !!e.p.passes.mask;
        if (b.visible) {
          const hex = sm.resolveSemanticLayerMaskColor ? sm.resolveSemanticLayerMaskColor(e.rec, null) : '#ffffff';
          if (!e.mask || e.maskHex !== hex || e.maskSrc !== b.userData.rtOrigMaterial) {
            e.mask?.dispose();
            const src = b.userData.rtOrigMaterial;
            const m = src.clone();
            m.uniforms = { ...src.uniforms, rtMaskColor: { value: new this.THREE.Color(hex) } };
            m.fragmentShader = src.fragmentShader.replace(/\}\s*$/,
              '  if (gl_FragColor.a < 0.12) discard;\n  gl_FragColor = vec4(rtMaskColor, 1.0);\n}').replace('void main() {', 'uniform vec3 rtMaskColor;\nvoid main() {');
            m.transparent = false; m.depthWrite = true; m.blending = this.THREE.NoBlending; m.toneMapped = false;
            m.needsUpdate = true;
            e.mask = m; e.maskHex = hex; e.maskSrc = src;
          }
          b.material = e.mask;
        }
      } else {
        b.visible = shaded;
        b.material = b.userData.rtOrigMaterial;
      }
    }
  }

  hasSystems() { return this.systems.size > 0; }
}
