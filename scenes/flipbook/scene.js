// flipbook — built-in RTVP scene module (0.9.2): a sprite-sheet effect on a card that faces the camera.
// Made for the flipbooks TsubuNova exports (https://github.com/HarukiExplorer/TsubuNova, MIT: Atlas.png + Atlas.json +
// Project.tsubunova.json), and plays any rows x columns sheet. Nothing of TsubuNova ships with RTVP.
//
//   file: 'moon_garden/Atlas.json'   below this module's folder (input/3d_assets/scenes/flipbook/). The JSON gives the
//                                    cells, the frame time and whether it loops; with Project.tsubunova.json next to
//                                    it the card also gets the effect's real size and height.
//   file: 'smoke.png', columns: 8, rows: 8, fps: 24   a plain sheet, read row by row from the top left
// The stage owns the clock: the cell shown is a function of ctx.t, so any frame, in any order, is the same.
// A flat picture rendered from one direction (the JSON's camera): it does not change when the stage camera moves around
// it. Works with the WebGL and the WebGPU renderer. Beauty only: not in the mask / depth / normal passes.
import * as THREE from 'three';

const json = async (url) => { const r = await fetch(url); return r.ok ? r.json() : null; };

export default {
  params: {
    file: '',
    columns: 0, rows: 0, frames: 0, fps: 0,   // a plain sheet (no Atlas.json); frames: 0 = columns * rows
    size: 0,          // height of the card in metres; 0 = the effect's own (Project.tsubunova.json), else 1
    start: 0,         // stage seconds at which it starts; hidden before
    speed: 1,
    loop: null,       // null = as the sheet says (Atlas.json "loop")
    hide_after: true, // a one-shot disappears after its last cell
    blend: 'normal',  // 'normal' | 'add'
    opacity: 1,
  },

  async init(ctx) {
    const p = ctx.params, file = String(p.file || '').replace(/^\/+/, '');
    if (!file) throw new Error('flipbook 模块需要 params.file：3d_assets/scenes/flipbook/ 下的 Atlas.json，或一张行列式的 PNG（再给 columns / rows / fps）');
    const dir = file.replace(/[^/]*$/, '');
    let m = null, project = null;
    if (/\.json$/i.test(file)) {
      m = await json(ctx.url(file));
      if (!m || !(Array.isArray(m.cells) ? m.cells.length : m.columns * m.rows)) throw new Error('读不到序列帧清单 3d_assets/scenes/flipbook/' + file + '（要有 cells，或 columns 和 rows）');
      project = await json(ctx.url(dir + 'Project.tsubunova.json')).catch(() => null);
    }
    const columns = Math.round(m?.columns || p.columns), rows = Math.round(m?.rows || p.rows);
    if (!(columns > 0 && rows > 0)) throw new Error('一张 PNG 序列帧要给 params.columns 和 params.rows');
    const map = await new THREE.TextureLoader().loadAsync(ctx.url(m ? dir + (m.image || 'Atlas.png') : file)).catch(() => {
      throw new Error('读不到序列帧图片 3d_assets/scenes/flipbook/' + (m ? dir + (m.image || 'Atlas.png') : file));
    });
    map.colorSpace = THREE.SRGBColorSpace;
    map.generateMipmaps = false;                  // cells bleed into each other in the small mip levels
    map.minFilter = map.magFilter = THREE.LinearFilter;
    // cells as [u0, v0, u1, v1] from the top left (Atlas.json "uv"), else the grid
    const count = Math.round(m?.frames || p.frames) || columns * rows;
    const cells = m?.cells?.length ? m.cells.map(c => c.uv)
      : Array.from({ length: count }, (_, i) => { const x = i % columns, y = Math.floor(i / columns); return [x / columns, y / rows, (x + 1) / columns, (y + 1) / rows]; });
    const W = map.image.width, H = map.image.height, [u0, v0, u1, v1] = cells[0];
    const aspect = ((u1 - u0) * W) / ((v1 - v0) * H) || 1;
    // TsubuNova: the cell shows `span` centimetres (at zoom 1) around the point `focus` centimetres above the origin;
    // a trimmed sheet keeps the centre and shows less
    const trim = m?.trim?.inset ? (v1 - v0) * H / (m.trim.originalTile - 2 * (m.padding || 0)) : 1;
    const own = project?.span > 0 ? project.span / 100 / (m?.camera?.zoom || 1) * trim : 0;
    const height = Number(p.size) > 0 ? Number(p.size) : (own || 1);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map, transparent: true, depthWrite: false, opacity: Number(p.opacity),
      blending: p.blend === 'add' ? THREE.AdditiveBlending : THREE.NormalBlending,
    }));
    sprite.name = 'card';
    sprite.userData.rtShaderOnly = true;           // beauty only (scene_manager.js), the group below keeps the timing
    sprite.scale.set(height * aspect, height, 1);
    sprite.position.y = own ? (Number(project.focus) || 0) / 100 * (height / own) : 0;
    const group = new THREE.Group();
    group.name = 'flipbook';
    group.add(sprite);
    ctx.root.add(group);
    ctx.state = { group, map, cells, spf: Number(m?.secondsPerFrame) || 1 / (Number(p.fps) || Number(m?.fps) || 24), loop: !!m?.loop, height };
    this.update(ctx);
  },

  update(ctx) {
    const s = ctx.state, p = ctx.params;
    if (!s) return;
    const n = s.cells.length, loop = p.loop === null || p.loop === undefined ? s.loop : !!p.loop;
    let i = Math.floor((ctx.t - p.start) * p.speed / s.spf + 1e-6);
    s.group.visible = i >= 0 && (loop || i < n || !p.hide_after);
    i = loop ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i));
    const [u0, v0, u1, v1] = s.cells[i];
    s.map.repeat.set(u1 - u0, v1 - v0);
    s.map.offset.set(u0, 1 - v1);                  // the texture's v runs upward
    s.frame = i;
  },

  dispose(ctx) {
    ctx.state?.map?.dispose();
    ctx.state = null;
  },
};
