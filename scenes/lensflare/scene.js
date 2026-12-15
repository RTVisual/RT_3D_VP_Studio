// Portions adapted from three.js examples — Copyright © 2010-2026 three.js authors, MIT License (vendor_modules/three-r187.0/LICENSE).
// lensflare — built-in RTVP scene module (0.8.8): three.js' Lensflare addon (MIT, examples/jsm/objects) on a light,
// after the webgl_lensflares example. The flare sprites are drawn here (radial glow, ring, soft disc) instead of the
// example's textures (those are CC BY-NC-SA). WebGL: additive sprites (see init); WebGPU: LensflareMesh.js. Move the whole flare with
// the module record's transform / keyframes; the light sits at the module origin.
import * as THREE from 'three';

function sprite(kind, size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d'), r = size / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  if (kind === 'glow') {
    grad.addColorStop(0, 'rgba(255,255,255,1)'); grad.addColorStop(0.08, 'rgba(255,255,255,0.9)');
    grad.addColorStop(0.25, 'rgba(255,255,255,0.25)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
  } else if (kind === 'ring') {
    grad.addColorStop(0, 'rgba(255,255,255,0)'); grad.addColorStop(0.78, 'rgba(255,255,255,0)');
    grad.addColorStop(0.88, 'rgba(255,255,255,0.35)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
  } else {  // disc (ghost)
    grad.addColorStop(0, 'rgba(255,255,255,0.35)'); grad.addColorStop(0.85, 'rgba(255,255,255,0.18)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
  }
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export default {
  params: {
    color: '#ffe8c0',      // light / flare tint
    intensity: 1.5,        // point light intensity (0 = flare only)
    distance: 0,           // light range (0 = infinite)
    glow_size: 400,        // pixels
    ghosts: 4,             // ghost discs along the flare line
  },

  async init(ctx) {
    const p = ctx.params, root = ctx.root;
    const gpu = !!ctx.renderer?.isWebGPURenderer;
    const light = new THREE.PointLight(p.color, p.intensity, p.distance);
    light.name = 'light';
    const col = new THREE.Color(p.color);
    const glow = sprite('glow'), ring = sprite('ring'), disc = sprite('disc');
    const ghostSize = (i) => 40 + 60 * (Math.abs(Math.sin((i + 1) * 12.9898 + ctx.seed * 78.233) * 43758.5453) % 1);
    if (!gpu) {
      // WebGL: three's Lensflare.js copies framebuffer pixels into 8-bit textures, which fails on RTVP's float render
      // targets (a black square, no glow). Sprites instead: glow + ring at the light (depth-tested, so objects in front
      // cut them), ghosts along the light -> screen-centre line, hidden when a ray from the camera to the light is blocked.
      // Sizes are pixels at 1080 lines (scaled with the frame).
      const mat = (map, c, depthTest) => new THREE.SpriteMaterial({ map, color: c, blending: THREE.AdditiveBlending, transparent: true,
                                                                     depthWrite: false, depthTest, sizeAttenuation: false, fog: false });
      const core = [new THREE.Sprite(mat(glow, col, true)), new THREE.Sprite(mat(ring, col, true))];
      core[0].name = 'glow'; core[1].name = 'ring';
      core.forEach((s) => { s.frustumCulled = false; light.add(s); });  // the glow's onBeforeRender drives the ghosts
      const ghosts = new THREE.Group();
      ghosts.name = 'ghosts';
      const gs = [];
      for (let i = 0; i < p.ghosts; i++) {
        const s = new THREE.Sprite(mat(disc, col.clone().offsetHSL(0.05 * i, 0, 0), false));
        s.renderOrder = 999;
        s.frustumCulled = false;  // placed in the glow's onBeforeRender, after culling
        s.userData = { dist: 0.4 + i * 0.25, px: ghostSize(i) };
        gs.push(s); ghosts.add(s);
      }
      root.add(ghosts);
      const ray = new THREE.Raycaster(), lp = new THREE.Vector3(), v = new THREE.Vector3(), q = new THREE.Vector3();
      // runs for every render with that render's camera (pure function of the frame's scene + camera)
      core[0].onBeforeRender = (renderer, scene, camera) => {
        if (!camera.isPerspectiveCamera) return;
        const k = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / 1080 / (camera.zoom || 1);
        core[0].scale.setScalar(p.glow_size * k);
        core[1].scale.setScalar(p.glow_size * 0.5 * k);
        light.getWorldPosition(lp);
        const ndc = v.copy(lp).project(camera);
        let vis = ndc.z < 1 && Math.abs(ndc.x) < 1.3 && Math.abs(ndc.y) < 1.3 ? 1 : 0;
        if (vis) {
          camera.getWorldPosition(q);
          const d = q.distanceTo(lp);
          ray.set(q, lp.clone().sub(q).normalize());
          ray.far = d * 0.999;
          ray.camera = camera;
          const hit = ray.intersectObjects(scene.children, true).find((h) => h.object.isMesh && h.object.visible && !h.object.isSprite);
          if (hit) vis = 0;
          vis *= 1 - THREE.MathUtils.smoothstep(Math.max(Math.abs(ndc.x), Math.abs(ndc.y)), 0.8, 1.3);
        }
        const lx = ndc.x, ly = ndc.y;
        for (const s of gs) {
          s.visible = vis > 0;
          if (!vis) continue;
          const f = 1 - 2 * s.userData.dist;  // NDC along the line through the screen centre (three's Lensflare layout)
          q.set(lx * f, ly * f, 0.5).unproject(camera);
          camera.getWorldPosition(v);
          q.sub(v).normalize().multiplyScalar(10).add(v);  // 10 m in front of the camera; size is screen-fixed
          s.position.copy(ghosts.worldToLocal(q));
          s.scale.setScalar(s.userData.px * k);
          s.material.opacity = vis;
        }
      };
      root.add(light);
      return;
    }
    const { LensflareMesh: Lensflare, LensflareElement } = await import('three/addons/objects/LensflareMesh.js');
    const flare = new Lensflare();
    flare.name = 'flare';
    flare.addElement(new LensflareElement(glow, p.glow_size, 0, col));
    flare.addElement(new LensflareElement(ring, p.glow_size * 0.5, 0, col));
    for (let i = 0; i < p.ghosts; i++) {  // ghostSize is seeded by hand: init awaited above
      flare.addElement(new LensflareElement(disc, ghostSize(i), 0.4 + i * 0.25, col.clone().offsetHSL(0.05 * i, 0, 0)));
    }
    light.add(flare);
    root.add(light);
  },
};
