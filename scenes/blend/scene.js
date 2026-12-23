/* RT 3D VP Studio — a .blend scene converted by rt_blend.py (bundled scene module).
 *
 * params.file: the converted scene, a .glb below 3d_assets/scenes/blend/. It has meshes, materials, bones and object
 * animation; its scene extras (`rtvp`, written by rt_vp/blend_convert.py) hold per frame what glTF has no place for: lamps,
 * visibility, animated material values and scattered copies. Parts are grouped by the .blend's collections and keep Blender's
 * object names, so edits made in the studio (stored by part name) still fit after the .blend is imported again.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';

const LAMP = { SUN: THREE.DirectionalLight, POINT: THREE.PointLight, SPOT: THREE.SpotLight, AREA: THREE.RectAreaLight };
const SHADOWS = 6;        // lamps with a shadow map in real time: more would run out of texture units
const MAP = { SUN: 4096, SPOT: 2048, POINT: 1024 };  // a point lamp has six of them
const MERGE = 4e6;        // triangles of one scatter that are still merged into one mesh
const COPIES = 300;       // moving copies that are still separate meshes

/** A whole file, read piece by piece: browsers give at most 2 GB in one go. */
async function read(url) {
  const r = await fetch(url), size = +r.headers.get('content-length');
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  if (!size || r.headers.get('content-encoding')) return r.arrayBuffer();
  const all = new Uint8Array(size), from = r.body.getReader();
  for (let at = 0, c; !(c = await from.read()).done; at += c.value.length) all.set(c.value, at);
  return all.buffer;
}

/** The light inside a room (see rooms() in blend_convert.py) at a frame -> into the environment map: a mix of the pictures before and after. */
function shine(light, { frames, pics, metal }, frame) {
  const i = Math.max(0, frames.findLastIndex((f) => f <= frame)), j = Math.min(i + 1, frames.length - 1), a = pics[i], b = pics[j];
  const t = i === j ? 0 : Math.min(1, Math.max(0, (frame - frames[i]) / (frames[j] - frames[i])));
  if (light.a === a && light.b === b && light.t === t) return;
  Object.assign(light, { a, b, t, metal: metal[i] + (metal[j] - metal[i]) * t });
  const d = light.image.data;
  for (let p = 0, q = 0; p < a.length; q++) for (let c = 0; c < 3; c++, p++, q++) d[q] = a[p] + (b[p] - a[p]) * t;
  light.dispose();  // three.js keeps the filtered copy of a picture until then
  light.needsUpdate = true;
}

/** The geometry moved by a matrix; mirrored copies keep their outside outside. */
function placed(geometry, m) {
  const g = geometry.clone().applyMatrix4(m);
  if (m.determinant() < 0 && g.index) for (let i = 0, a = g.index.array; i < a.length; i += 3) [a[i], a[i + 1]] = [a[i + 1], a[i]];
  return g;
}

/** Colours as four floats: the studio's path tracer turns every other kind black or white when it joins the meshes. */
function rgba(a) {
  const v = new Float32Array(a.count * 4).fill(1);
  for (let i = 0; i < a.count; i++) for (let k = 0; k < 3; k++) v[i * 4 + k] = a.getComponent(i, k);
  return new THREE.BufferAttribute(v, 4);
}

/** How far light travels inside a body of glass, from its volume and surface: right for a pane, and what turns the picture
 *  behind a ball upside down. glTF files from Blender do not say, a flat sheet gives 0. */
function thickness(g) {
  const p = g.attributes.position, i = g.index, a = new THREE.Vector3(), b = a.clone(), c = a.clone();
  g.computeBoundingBox();
  const mid = g.boundingBox.getCenter(new THREE.Vector3());
  let volume = 0, area = 1e-12;
  for (let k = 0, n = (i || p).count; k < n; k += 3) {
    [a, b, c].forEach((v, q) => v.fromBufferAttribute(p, i ? i.getX(k + q) : k + q).sub(mid));
    b.sub(a); c.sub(a); b.cross(c);
    volume += a.dot(b) / 6; area += b.length() / 2;
  }
  volume = Math.abs(volume);
  return 2 * volume / area * (1 + 5 * (Math.cbrt(36 * Math.PI * volume * volume) / area) ** 4);
}

/** One scattered mesh -> its copies. A still scatter becomes one merged mesh (one draw; the studio's path tracer does not know
 *  instances), a moving one separate meshes, a huge one an InstancedMesh (real time only). -> function(frame) for moving ones */
function scatter(mesh, raw, counts) {
  const start = [0], most = Math.max(...counts), parent = mesh.parent;
  for (const n of counts) start.push(start[start.length - 1] + n);
  const at = (i, m) => { const r = raw.subarray(i * 12, i * 12 + 12); return m.set(...r, 0, 0, 0, 1); };
  const clamp = (k) => Math.min(Math.max(k, 0), counts.length - 1);
  const tris = (mesh.geometry.index || mesh.geometry.attributes.position).count / 3;
  if (counts.length === 1 && tris * most <= MERGE) {
    mesh.geometry = mergeGeometries(Array.from({ length: most }, (_, i) => placed(mesh.geometry, at(i, new THREE.Matrix4()))));
    return null;
  }
  parent.remove(mesh);
  const same = (o) => { o.name = mesh.name; o.castShadow = mesh.castShadow; o.receiveShadow = true; o.frustumCulled = false; parent.add(o); return o; };
  if (counts.length > 1 && most <= COPIES) {
    const copies = Array.from({ length: most }, () => { const o = same(new THREE.Mesh(mesh.geometry, mesh.material)); o.matrixAutoUpdate = false; return o; });
    return (f) => { const k = clamp(f); copies.forEach((o, i) => { o.visible = i < counts[k]; if (o.visible) { at(start[k] + i, o.matrix); o.matrixWorldNeedsUpdate = true; } }); };
  }
  const o = same(new THREE.InstancedMesh(mesh.geometry, mesh.material, most)), m = new THREE.Matrix4();
  const show = (f) => { const k = clamp(f); for (let i = 0; i < counts[k]; i++) o.setMatrixAt(i, at(start[k] + i, m)); o.count = counts[k]; o.instanceMatrix.needsUpdate = true; };
  show(0);
  return counts.length > 1 ? show : null;
}

export default {
  params: { file: '' },

  async init(ctx) {
    if (!ctx.params.file) throw new Error('file is empty: import a .blend with rt_blend.py, it fills this in');
    RectAreaLightUniformsLib.init();
    const g = await new GLTFLoader().parseAsync(await read(ctx.url(ctx.params.file)), ''), X = g.scene.userData.rtvp;
    const mix = new THREE.AnimationMixer(g.scene);
    for (const c of g.animations) mix.clipAction(c).play();  // bound to its nodes here, before they get Blender's names and move into groups
    const at = {}, mats = {}, groups = {}, all = [], held = [];
    const group = (name) => { if (!groups[name]) { groups[name] = new THREE.Group(); groups[name].name = name; ctx.root.add(groups[name]); } return groups[name]; };
    g.scene.traverse((o) => all.push(o));
    for (const o of all) {
      if (o.userData.b) { o.name = o.userData.b.replaceAll('/', '_'); at[o.userData.b] = o; }
      if (!o.isMesh) continue;
      const own = o.userData.b ? o : o.parent;  // several materials: the parts of one object
      const c = o.geometry.attributes.color, glass = o.material.transmission > 0, bright = own.userData.s === 0, unseen = own.userData.s === 2;
      if (c) o.geometry.setAttribute('color', rgba(c));
      if (glass || bright || unseen || X.rooms.some(Boolean)) o.material = o.material.clone();
      if (glass) o.material.thickness = thickness(o.geometry);
      if (bright) o.material.castShadow = false;                      // for the path tracer
      if (unseen) Object.assign(o.material, { colorWrite: false, depthWrite: false, transparent: true });  // only its shadow (real time)
      if (X.rooms.some(Boolean)) held.push([o.material, own.userData.b]);
      o.castShadow = !bright && !(o.material.transmission > 0.5);     // a shadow map would make every window opaque
      o.receiveShadow = true;
      o.frustumCulled = !(o.isSkinnedMesh || o.morphTargetInfluences);  // their bounds are those of the first frame
      (mats[o.material.userData.b] ||= new Set()).add(o.material);
    }
    for (const n in X.mats) if (X.mats[n].opacity) for (const m of mats[n] || []) m.transparent = true;
    for (const o of [...g.scene.children]) group(o.userData.c || '场景').add(o);
    const move = [];
    for (const [name, p] of Object.entries(X.places)) {
      const raw = new Float32Array(await g.parser.getDependency('bufferView', p.view)), meshes = [];
      at[name].traverse((o) => { if (o.isMesh) meshes.push(o); });
      for (const m of meshes) { const f = scatter(m, raw, p.counts); if (f) move.push(f); }
    }
    for (const r of X.rooms) if (r) {
      r.pics = await Promise.all(r.views.map(async (v) => Float32Array.from(new Uint16Array(await g.parser.getDependency('bufferView', v)), THREE.DataUtils.fromHalfFloat)));
    }
    const light = new THREE.DataTexture(new Float32Array(512 * 256 * 4).fill(1), 512, 256, THREE.RGBAFormat, THREE.FloatType, THREE.EquirectangularReflectionMapping);
    light.magFilter = light.minFilter = THREE.LinearFilter;
    const strong = [...X.lamps].sort((a, b) => (b.type === 'SUN') - (a.type === 'SUN') || b.keys[0][3] - a.keys[0][3]).filter((l) => l.shadow && l.type !== 'AREA');
    const lamps = X.lamps.map((l) => {
      const o = new LAMP[l.type]();
      o.name = l.name.replaceAll('/', '_');
      if (o.target) { o.add(o.target); o.target.position.set(0, 0, -1); }
      if (l.type !== 'AREA') {
        o.castShadow = strong.indexOf(l) >= 0 && strong.indexOf(l) < SHADOWS;
        o.shadow.mapSize.setScalar(MAP[l.type]);
        o.shadow.bias = -0.0004;
        o.shadow.normalBias = 0.02;
      }
      if (l.type === 'SPOT') { o.angle = l.angle; o.penumbra = l.blend; }
      if (l.type === 'SUN') {
        const c = o.shadow.camera;
        c.left = c.bottom = -X.radius; c.right = c.top = X.radius; c.far = 3.2 * X.radius;
        o.shadow.normalBias = Math.max(0.01, X.radius / 1500);
      }
      group('灯光').add(o);
      return [o, l.keys, l.type === 'SUN'];
    });
    ctx.state = { X, at, mats, lamps, mix, move, held, light, end: Math.min(...g.animations.map((c) => c.duration)) - 1e-4, mid: new THREE.Vector3(...X.centre) };
  },

  update(ctx) {
    const { X, at, mats, lamps, mix, move, held, light, end, mid } = ctx.state, k = Math.round(ctx.frame) - X.start;
    const of = (v) => v[Math.min(Math.max(k, 0), v.length - 1)];
    if (end > 0) mix.setTime(Math.min(Math.max(ctx.frame, X.start) / X.fps, end));
    for (const [o, keys, sun] of lamps) {
      const [p, q, c, i, w, h] = of(keys);
      o.position.fromArray(p); o.quaternion.fromArray(q); o.color.fromArray(c); o.intensity = i;
      if (sun) o.position.set(0, 0, 1.6 * X.radius).applyQuaternion(o.quaternion).add(mid);
      if (o.isRectAreaLight) { o.width = w; o.height = h; }
    }
    for (const n in X.vis) if (at[n]) at[n].visible = !!of(X.vis[n]);
    for (const n in X.mats) for (const v in X.mats[n]) for (const m of mats[n] || []) { const x = of(X.mats[n][v]); if (Array.isArray(x)) m[v].fromArray(x); else m[v] = x; }
    for (const f of move) f(k);
    const here = X.rooms[Math.max(0, X.cuts.findLastIndex((f) => f <= ctx.frame))];
    if (here) shine(light, here, ctx.frame);
    for (const [m, name] of held) {
      m.envMap = here && !here.outside.includes(name) ? light : null;  // null: the light of the sky
      m.envMapIntensity = (ctx.scene?.environmentIntensity ?? 1) * (m.metalness > 0.5 ? light.metal : 1);
    }
  },
};
