/* RT 3D VP Studio — code-model parts kit (0.8.6). No side effects at import time, no 'three' import: THREE is passed in,
 * so the same kit runs in the build_model worker (codemodel_worker.js) and on the page (world generators, worldgen.js).
 *
 * Units are metres, Y is up, every part is created centred on its own origin; kit.at() places it. Materials are RT
 * material presets (materials.js MATERIAL_PRESETS: car_paint, chrome, rubber, clear_glass, glass, plastic, wood, fabric,
 * ceramic, brushed_metal, painted_metal, leather, concrete, rock, sand, emissive, water ...) plus a colour; the preset
 * name stays on material.userData.rtMat so the editor can re-apply library textures later.
 *
 *   kit.group(name)                               kit.at(obj, x, y, z, {rx, ry, rz (deg), s | sx, sy, sz})
 *   kit.box(w, h, d, {bevel, mat, color})          kit.cyl(rTop, rBottom, h, {seg, open, mat, color})
 *   kit.sphere(r, {ws, hs, mat, color})            kit.cone(r, h, {seg})     kit.capsule(r, len)
 *   kit.torus(R, r, {arc (deg), seg, tube})        kit.plane(w, d)  (horizontal)
 *   kit.lathe([[r, y], ...], {seg})                kit.extrude([[x, y], ...], depth, {bevel, holes: [[[x, y]...]], curveSeg})
 *   kit.tube([[x, y, z], ...], r, {seg, radial, closed})
 *   kit.wheel(radius, width, {tire, rim, spokes})  kit.rock(size, {seed, detail, rough, flat})
 *   kit.tree({height, seed, kind: 'broadleaf'|'pine'|'bush', trunk, leaves})
 *   kit.array(obj, n, [dx, dy, dz])                kit.mirrorX(obj)          kit.rand(seed) -> () => [0, 1)
 *   kit.mat(preset | {roughness, metalness, ...}, color)
 */
import { MATERIAL_PRESETS } from './materials.js';

export function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** seeded 3D value noise (smooth, deterministic) */
export function makeNoise3(seed) {
  const rnd = mulberry32(seed);
  const P = new Uint8Array(512);
  const perm = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
  for (let i = 0; i < 512; i++) P[i] = perm[i & 255];
  const V = new Float32Array(256); for (let i = 0; i < 256; i++) V[i] = rnd() * 2 - 1;
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const lerp = (a, b, t) => a + (b - a) * t;
  const h = (x, y, z) => V[P[P[P[x & 255] + (y & 255)] + (z & 255)]];
  const n = (x, y, z) => {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const xf = x - xi, yf = y - yi, zf = z - zi, u = fade(xf), v = fade(yf), w = fade(zf);
    return lerp(lerp(lerp(h(xi, yi, zi), h(xi + 1, yi, zi), u), lerp(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), u), v),
                lerp(lerp(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), u), lerp(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), u), v), w);
  };
  n.fbm = (x, y, z, oct = 4, lac = 2, gain = 0.5) => {
    let s = 0, a = 1, f = 1, norm = 0;
    for (let o = 0; o < oct; o++) { s += a * n(x * f, y * f, z * f); norm += a; a *= gain; f *= lac; }
    return s / norm;
  };
  return n;
}

const PHYS_KEYS = { clearcoat: 'clearcoat', clearcoat_roughness: 'clearcoatRoughness', sheen: 'sheen', sheen_roughness: 'sheenRoughness',
                    transmission: 'transmission', ior: 'ior', thickness: 'thickness', iridescence: 'iridescence' };

export function makeKit(THREE) {
  const matCache = new Map();
  const deg = Math.PI / 180;

  function mat(spec = 'plastic', color = null) {
    const key = JSON.stringify([spec, color]);
    if (matCache.has(key)) return matCache.get(key);
    const p = typeof spec === 'string' ? (MATERIAL_PRESETS[spec] || MATERIAL_PRESETS.plastic) : (spec || {});
    const phys = Object.keys(PHYS_KEYS).some(k => p[k]);
    const m = phys ? new THREE.MeshPhysicalMaterial() : new THREE.MeshStandardMaterial();
    m.color.set(color || p.color || (spec === 'chrome' ? '#d8dde3' : spec === 'rubber' ? '#1c1c1e' : '#b8bcc4'));
    m.roughness = p.roughness ?? 0.5;
    m.metalness = p.metalness ?? 0;
    if (p.emissive) { m.emissive.copy(p.emissive === 'self' ? m.color : new THREE.Color(p.emissive)); m.emissiveIntensity = p.emissive_intensity ?? 1; }
    if (p.opacity !== undefined && p.opacity < 1) { m.transparent = true; m.opacity = p.opacity; m.depthWrite = false; }
    if (phys) for (const [k, prop] of Object.entries(PHYS_KEYS)) if (p[k] !== undefined) m[prop] = p[k];
    m.userData.rtMat = typeof spec === 'string' ? spec : 'custom';
    m.name = typeof spec === 'string' ? spec : 'custom';
    matCache.set(key, m);
    return m;
  }

  function mesh(geo, o = {}) {
    const m = new THREE.Mesh(geo, o.material || mat(o.mat || 'plastic', o.color || null));
    m.castShadow = true; m.receiveShadow = true;
    if (o.name) m.name = o.name;
    return m;
  }

  function at(obj, x = 0, y = 0, z = 0, o = {}) {
    obj.position.set(x, y, z);
    obj.rotation.set((o.rx || 0) * deg, (o.ry || 0) * deg, (o.rz || 0) * deg);
    if (o.s !== undefined) obj.scale.setScalar(o.s);
    if (o.sx !== undefined || o.sy !== undefined || o.sz !== undefined) obj.scale.set(o.sx ?? 1, o.sy ?? 1, o.sz ?? 1);
    return obj;
  }

  function roundedRectShape(w, h, r) {
    const s = new THREE.Shape();
    const x = -w / 2, y = -h / 2;
    r = Math.min(r, w / 2 - 1e-4, h / 2 - 1e-4);
    s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
    s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
    s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
    return s;
  }

  function box(w, h, d, o = {}) {
    const b = Math.max(0, Math.min(o.bevel || 0, w / 2.2, h / 2.2, d / 2.2));
    let geo;
    if (b > 1e-4) {
      geo = new THREE.ExtrudeGeometry(roundedRectShape(w - 2 * b, h - 2 * b, b * 0.6), {
        depth: Math.max(1e-4, d - 2 * b), bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: o.bevelSeg || 3, curveSegments: 6 });
      geo.translate(0, 0, -(d - 2 * b) / 2);
      geo.computeVertexNormals();
    } else {
      geo = new THREE.BoxGeometry(w, h, d);
    }
    return mesh(geo, o);
  }

  const cyl = (rt, rb, h, o = {}) => mesh(new THREE.CylinderGeometry(rt, rb, h, o.seg || 32, 1, !!o.open), o);
  const sphere = (r, o = {}) => mesh(new THREE.SphereGeometry(r, o.ws || 32, o.hs || 16), o);
  const cone = (r, h, o = {}) => mesh(new THREE.ConeGeometry(r, h, o.seg || 32), o);
  const capsule = (r, len, o = {}) => mesh(new THREE.CapsuleGeometry(r, len, 6, o.seg || 24), o);
  const torus = (R, r, o = {}) => mesh(new THREE.TorusGeometry(R, r, o.tube || 16, o.seg || 48, (o.arc ?? 360) * deg), o);
  function plane(w, d, o = {}) { const g = new THREE.PlaneGeometry(w, d, o.ws || 1, o.ds || 1); g.rotateX(-Math.PI / 2); return mesh(g, o); }
  function lathe(profile, o = {}) {
    const pts = profile.map(([r, y]) => new THREE.Vector2(Math.max(0, r), y));
    const g = new THREE.LatheGeometry(pts, o.seg || 48); g.computeVertexNormals();
    const m = mesh(g, o); m.material.side = THREE.DoubleSide; return m;
  }
  function extrude(points, depth, o = {}) {
    const s = new THREE.Shape(points.map(([x, y]) => new THREE.Vector2(x, y)));
    for (const hole of o.holes || []) s.holes.push(new THREE.Path(hole.map(([x, y]) => new THREE.Vector2(x, y))));
    const b = o.bevel || 0;
    const g = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: b > 0, bevelThickness: b, bevelSize: b, bevelSegments: 3, curveSegments: o.curveSeg || 12 });
    g.translate(0, 0, -depth / 2); g.computeVertexNormals();
    return mesh(g, o);
  }
  function tube(points, r, o = {}) {
    const curve = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)), !!o.closed, 'catmullrom', 0.5);
    return mesh(new THREE.TubeGeometry(curve, o.seg || 64, r, o.radial || 12, !!o.closed), o);
  }
  function group(name = 'Model') { const g = new THREE.Group(); g.name = name; return g; }
  function array(obj, n, step = [1, 0, 0]) {
    const g = group(obj.name ? obj.name + '_array' : 'array');
    for (let i = 0; i < n; i++) { const c = i === 0 ? obj : obj.clone(); c.position.set(obj.position.x + step[0] * i, obj.position.y + step[1] * i, obj.position.z + step[2] * i); g.add(c); }
    return g;
  }
  function mirrorX(obj) { const c = obj.clone(); c.position.x = -obj.position.x; c.scale.x = -obj.scale.x; c.rotation.y = -obj.rotation.y; c.rotation.z = -obj.rotation.z; return c; }

  function wheel(radius, width, o = {}) {
    const g = group('Wheel');
    const tire = torus(radius - width * 0.28, width * 0.42, { mat: o.tire || 'rubber', seg: 40, tube: 14 });
    tire.scale.set(1, 1, width / (width * 0.84)); g.add(tire);
    const rim = cyl(radius * 0.62, radius * 0.62, width * 0.7, { mat: o.rim || 'chrome', seg: 32 }); rim.rotation.x = Math.PI / 2; g.add(rim);
    const hub = cyl(radius * 0.18, radius * 0.18, width * 0.8, { mat: o.rim || 'chrome', seg: 16 }); hub.rotation.x = Math.PI / 2; g.add(hub);
    const n = o.spokes ?? 5;
    for (let i = 0; i < n; i++) {
      const sp = box(radius * 0.5, radius * 0.09, width * 0.12, { mat: o.rim || 'chrome' });
      const a = (i / n) * Math.PI * 2; sp.position.set(Math.cos(a) * radius * 0.33, Math.sin(a) * radius * 0.33, width * 0.32); sp.rotation.z = a; g.add(sp);
    }
    g.rotation.y = Math.PI / 2;  // axle along X: wheels roll along Z
    const w = group('Wheel'); w.add(g); return w;
  }

  function rock(size = 1, o = {}) {
    const seed = o.seed ?? 1, noise = makeNoise3(seed), rnd = mulberry32(seed * 7 + 3);
    const g = new THREE.IcosahedronGeometry(size / 2, o.detail ?? 4);
    const p = g.attributes.position, v = new THREE.Vector3();
    const sx = 0.8 + rnd() * 0.5, sz = 0.8 + rnd() * 0.5, sy = (1 - (o.flat ?? 0.3)) * (0.75 + rnd() * 0.4);
    const rough = o.rough ?? 0.35;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      const n = v.clone().normalize();
      const d = 1 + rough * noise.fbm(n.x * 1.6 + seed, n.y * 1.6, n.z * 1.6, 5) + 0.12 * Math.max(0, noise(n.x * 6, n.y * 6, n.z * 6 + seed));
      v.multiplyScalar(d); v.x *= sx; v.y *= sy; v.z *= sz;
      if (v.y < -size * 0.25 * sy) v.y = -size * 0.25 * sy + (v.y + size * 0.25 * sy) * 0.15;  // flattened, sits on the ground
      p.setXYZ(i, v.x, v.y, v.z);
    }
    g.computeVertexNormals();
    g.computeBoundingBox(); g.translate(0, -g.boundingBox.min.y, 0);
    const m = mesh(g, { mat: o.mat || 'rock', color: o.color || '#7d7a73' });
    m.name = 'Rock'; return m;
  }

  function tree(o = {}) {
    const seed = o.seed ?? 1, rnd = mulberry32(seed * 13 + 5), h = o.height || 6, kind = o.kind || 'broadleaf';
    const g = group(kind === 'pine' ? 'PineTree' : kind === 'bush' ? 'Bush' : 'Tree');
    const leafMat = { mat: 'fabric', color: o.leaves || (kind === 'pine' ? '#2f5a34' : '#4f7a35') };
    const barkMat = { mat: 'wood', color: o.trunk || '#5b4332' };
    if (kind === 'bush') {
      for (let i = 0; i < 5; i++) {
        const b = rock(h * (0.55 + rnd() * 0.3), { seed: seed * 10 + i, rough: 0.5, flat: 0.15, mat: 'fabric', color: leafMat.color, detail: 3 });
        b.position.set((rnd() - 0.5) * h * 0.6, 0, (rnd() - 0.5) * h * 0.6); g.add(b);
      }
      return g;
    }
    const tr = h * (kind === 'pine' ? 0.035 : 0.045);
    const trunkH = kind === 'pine' ? h * 0.95 : h * 0.55;
    const pts = [];
    for (let i = 0; i <= 6; i++) { const t = i / 6; pts.push([(rnd() - 0.5) * tr * 2 * t, t * trunkH, (rnd() - 0.5) * tr * 2 * t]); }
    const trunk = tube(pts, tr, { ...barkMat, seg: 12, radial: 8 });
    const tp = trunk.geometry.attributes.position;  // taper
    for (let i = 0; i < tp.count; i++) {
      const y = tp.getY(i) / trunkH, k = 1 - 0.6 * y;
      const cx = (pts[Math.min(6, Math.round(y * 6))] || [0, 0, 0])[0], cz = (pts[Math.min(6, Math.round(y * 6))] || [0, 0, 0])[2];
      tp.setX(i, cx + (tp.getX(i) - cx) * k); tp.setZ(i, cz + (tp.getZ(i) - cz) * k);
    }
    trunk.geometry.computeVertexNormals(); g.add(trunk);
    if (kind === 'pine') {
      const layers = 5 + Math.floor(rnd() * 3);
      for (let i = 0; i < layers; i++) {
        const t = i / layers, r = h * 0.26 * (1 - t * 0.8), y = h * (0.25 + t * 0.68);
        const c = cone(r, h * 0.28, { ...leafMat, seg: 14 }); c.position.set(0, y, 0); c.rotation.y = rnd() * 6; g.add(c);
      }
    } else {
      const blobs = 5 + Math.floor(rnd() * 4), cr = h * 0.27;
      for (let i = 0; i < blobs; i++) {
        const a = rnd() * Math.PI * 2, d = rnd() * cr * 0.7;
        const b = rock(cr * (1.1 + rnd() * 0.6), { seed: seed * 31 + i, rough: 0.45, flat: 0, mat: 'fabric', color: leafMat.color, detail: 3 });
        b.position.set(Math.cos(a) * d, trunkH * 0.85 + rnd() * cr * 0.9 - cr * 0.3, Math.sin(a) * d); g.add(b);
      }
    }
    return g;
  }

  return { THREE, mat, mesh, at, group, box, cyl, sphere, cone, capsule, torus, plane, lathe, extrude, tube, array, mirrorX,
           wheel, rock, tree, rand: mulberry32, noise: makeNoise3 };
}

/** Bake every mesh's transform into its geometry and merge meshes that share a material: a flat object (root + one mesh
 * per material, identity transforms). The stage's model loader keeps only the top level's transform, and fewer meshes
 * draw faster. Instanced meshes are kept as they are. Attributes kept: position, normal, uv, color (when every part has it). */
export function flattenByMaterial(THREE, obj, name) {
  obj.updateMatrixWorld(true);
  const by = new Map(), keep = [];
  obj.traverse((o) => {
    if (o.isInstancedMesh) { keep.push(o); return; }
    if (!o.isMesh || !o.geometry) return;
    const k = o.material.uuid;
    if (!by.has(k)) by.set(k, { mat: o.material, parts: [] });
    let g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    if (o.matrixWorld.determinant() < 0) {  // mirrored part: flip the winding back
      const p = g.attributes.position;
      for (const a of Object.values(g.attributes)) {
        const s = a.itemSize, arr = a.array;
        for (let i = 0; i < p.count; i += 3) for (let c = 0; c < s; c++) { const t = arr[(i + 1) * s + c]; arr[(i + 1) * s + c] = arr[(i + 2) * s + c]; arr[(i + 2) * s + c] = t; }
      }
    }
    by.get(k).parts.push(g);
  });
  const root = new THREE.Group();
  root.name = name || obj.name || 'Model';
  for (const { mat, parts } of by.values()) {
    const names = ['position', 'normal', 'uv', 'color'].filter(n => parts.every(g => g.attributes[n]));
    const merged = new THREE.BufferGeometry();
    for (const n of names) {
      const size = parts[0].attributes[n].itemSize, total = parts.reduce((s, g) => s + g.attributes[n].count, 0);
      const arr = new Float32Array(total * size); let off = 0;
      for (const g of parts) { const a = g.attributes[n]; for (let i = 0; i < a.count; i++) for (let c = 0; c < size; c++) arr[off++] = a.getComponent ? a.getComponent(i, c) : a.array[i * size + c]; }
      merged.setAttribute(n, new THREE.BufferAttribute(arr, size));
    }
    if (!merged.attributes.normal) merged.computeVertexNormals();
    merged.computeBoundingBox(); merged.computeBoundingSphere();
    const m = new THREE.Mesh(merged, mat);
    m.name = mat.name || 'part'; m.castShadow = true; m.receiveShadow = true;
    root.add(m);
  }
  for (const im of keep) { im.updateMatrixWorld(true); const c = im.clone(); c.matrix.copy(im.matrixWorld); c.matrix.decompose(c.position, c.quaternion, c.scale); root.add(c); }
  return root;
}

/** Wrap an object so its origin is the bottom centre of its bounds (models stand on the ground, rotate about their centre). */
export function groundCenter(THREE, obj, name) {
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  const root = new THREE.Group();
  root.name = name || obj.name || 'Model';
  if (!box.isEmpty()) {
    const c = box.getCenter(new THREE.Vector3());
    obj.position.x -= c.x; obj.position.z -= c.z; obj.position.y -= box.min.y;
  }
  root.add(obj);
  root.updateMatrixWorld(true);
  return root;
}

export function modelStats(THREE, obj) {
  let tris = 0, meshes = 0;
  obj.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    meshes++;
    const g = o.geometry, n = g.index ? g.index.count : (g.attributes.position?.count || 0);
    tris += Math.round(n / 3) * (o.isInstancedMesh ? o.count : 1);
  });
  const s = new THREE.Box3().setFromObject(obj).getSize(new THREE.Vector3());
  return { triangles: tris, meshes, size: [s.x, s.y, s.z].map(v => Math.round(v * 1000) / 1000) };
}
