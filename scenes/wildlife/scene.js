// wildlife — built-in RTVP scene module (0.9.2): the animals of animaJS on the stage.
// animaJS is by maxliebscher, MIT (https://github.com/maxliebscher/animaJS); 63 of its insect models adapt geometry by
// xr843 (Insect World, MIT). None of it ships with RTVP: the library's code (item animajs:runtime) and the GLB pack
// of the chosen species (item animajs:<species>) are fetched on first use into input/3d_assets/scenes/wildlife/animajs/,
// at the release pinned in rt_vp/data/github_catalog.json, with their notices.
//
// animaJS moves its animals in code, as a function of time: the stage's clock goes in (ctx.t), so any frame can be
// shown or rendered in any order. Sizes are real (metres): a ladybird is 8 mm — move the camera close or raise `scale`.
// The module's own transform / keyframes move the patch of ground the animals live on (its local y = 0).
import * as THREE from 'three';

/** A file below this module's folder; one of the library's is downloaded on first use, licence logged. */
async function libraryFile(ctx, path, id) {
  const url = ctx.url(path);
  const probe = () => fetch(url, { headers: { Range: 'bytes=0-0' } });
  let r = await probe();
  if (!r.ok) {
    const f = await (await fetch('/rt_3d_vp/library/fetch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
    })).json();
    if (f.status !== 'ok') throw new Error(`素材库下载 ${id} 失败：${f.message || ''}`);
    r = await probe();
  }
  if (!r.ok) throw new Error('读不到文件 3d_assets/scenes/wildlife/' + path);
  return url;
}

function rng(seed) {  // init is async: the stage's seeded Math.random ends at the first await
  let a = (seed * 2654435761) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Waypoints [[x, z] | [x, y, z], ...] (module-local metres) -> (seconds, outVector2): a smooth route at `speed` m/s. */
function route(points, speed, closed) {
  const pts = points.map(q => new THREE.Vector3(q[0], 0, q.length > 2 ? q[2] : q[1]));
  const curve = new THREE.CatmullRomCurve3(pts, closed, 'centripetal');
  const len = curve.getLength(), v = new THREE.Vector3();
  return (seconds, out) => {
    let u = speed * seconds / len;
    u = closed ? u - Math.floor(u) : Math.min(1, Math.max(0, u));
    curve.getPointAt(u, v);
    return out.set(v.x, v.z);
  };
}

export default {
  params: {
    species: 'red-fox',  // an animaJS key: rt_library search kind "module" (ids animajs:<species>)
    activity: '',        // '' = the species' default; by kind: carnivores walk / stalk / trot / run / sit / sleep, horses and cattle walk / trot / gallop / graze, birds flight
    count: 1,
    spread: 2,           // metres: radius the animals' home spots are scattered over (count > 1)
    scale: 1,            // 1 = real size
    time_scale: 1,       // speed of the animation
    path: [],            // waypoints [[x, z], ...] in module-local metres: species that take a route follow it
    path_speed: 1,       // metres per second along `path`
    path_closed: true,
    perch_height: 0.4,   // metres above the ground: where perching / hovering species sit or feed
    shadows: true,
  },

  async init(ctx) {
    const p = ctx.params, key = String(p.species || '');
    await libraryFile(ctx, 'animajs/src/index.js', 'animajs:runtime');
    const A = await import(ctx.url('animajs/src/index.js'));
    const spec = A.animalSpecies[key];
    if (!spec) throw new Error(`animaJS 没有物种 "${key}"：rt_library 搜 kind module 看有哪些（id 是 animajs:<物种>）`);
    const near = await libraryFile(ctx, 'animajs/assets/' + A.animalPackFiles(spec.pack).near, 'animajs:' + key);
    const { loadAnimalWorld } = await import(ctx.url('animajs/src/loader.js'));
    const models = await loadAnimalWorld(near, null);
    const model = models.get(key);
    if (!model) throw new Error(`animaJS 的 ${spec.pack} 包里没有 ${key}`);
    const n = Math.max(1, Math.min(500, Math.round(Number(p.count) || 1)));
    const group = A.makeAnimalGroup(ctx.root, model, n);
    group.root.name = key;
    if (p.shadows) for (const part of group.parts) part.mesh.castShadow = !part.side;
    const rand = rng(ctx.seed);
    const path = Array.isArray(p.path) && p.path.length > 1 ? route(p.path, Number(p.path_speed) || 1, p.path_closed !== false) : null;
    const animals = [];
    for (let i = 0; i < n; i++) {
      // each animal lives on its own chart of the module's ground: its spot and heading, so a herd does not overlap
      const r = n > 1 ? Math.sqrt(rand()) * p.spread : 0, a = rand() * Math.PI * 2;
      const spot = { x: r * Math.cos(a), z: r * Math.sin(a), yaw: n > 1 && !path ? rand() * Math.PI * 2 : 0 };
      const ground = A.makeSurface(), home = A.makeFrame();
      const opts = { model, ground, water: ground, home, perch: () => home, flower: () => home, perchSurface: ground,
                     phase: n > 1 ? rand() * 6.283 : 0 };
      if (p.activity) opts.activity = p.activity;
      if (path) opts.path = path;
      animals.push({ spot, ground, home, opts, motion: null });
    }
    ctx.state = { A, models, group, animals, key };
    this.update(ctx);
  },

  update(ctx) {
    const S = ctx.state, p = ctx.params;
    if (!S) return;
    ctx.root.updateWorldMatrix(true, false);
    const m = ctx.root.matrixWorld, t = ctx.t * (Number(p.time_scale) || 1);
    S.group.reset();
    for (const a of S.animals) {
      const f = a.ground.frame;  // the chart follows the module's transform
      f.position.set(a.spot.x, 0, a.spot.z).applyMatrix4(m);
      f.up.set(0, 1, 0).transformDirection(m);
      f.forward.set(Math.cos(a.spot.yaw), 0, Math.sin(a.spot.yaw)).transformDirection(m);
      f.across.crossVectors(f.forward, f.up).normalize();
      a.home.position.copy(f.position).addScaledVector(f.up, Number(p.perch_height) || 0);
      a.home.up.copy(f.up); a.home.forward.copy(f.forward); a.home.across.copy(f.across);
      a.motion = a.motion || S.A.makeAnimalMotion(a.opts);  // made with the charts in place
      const pose = a.motion({ seconds: t });
      if (!pose) continue;
      if (p.scale !== 1) pose.scale = Number(p.scale) || 1;
      S.group.place(pose);
    }
    S.group.finish();
  },

  dispose(ctx) {
    const S = ctx.state;
    if (!S) return;
    try { S.group.dispose(); S.A.disposeAnimalLibrary(S.models); } catch { /* already gone */ }
    ctx.state = null;
  },
};
