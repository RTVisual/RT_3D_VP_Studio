// Portions adapted from three.js examples — Copyright © 2010-2026 three.js authors, MIT License (vendor_modules/three-r187.0/LICENSE).
// ocean — built-in RTVP scene module (0.8.8): three.js' Water + Sky addons (MIT, examples/jsm/objects) as a stage
// object, after the webgl_shaders_ocean / webgpu_ocean examples. WebGL page: Water.js + Sky.js; WebGPU page
// (render_profile.renderer = "webgpu"): WaterMesh.js + SkyMesh.js. The wave normal map is generated here (sum of
// whole-period sines, so it tiles) instead of the example's texture file. update() is a pure function of ctx.t.
import * as THREE from 'three';

function waterNormals(size = 256, seed = 1) {
  // height = sum of sines with integer frequencies over the tile -> seamless; normal from the analytic gradient
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const waves = Array.from({ length: 24 }, (_, i) => {
    const f = 1 + Math.floor(rnd() * (2 + i)), a = rnd() * Math.PI * 2;
    return { kx: Math.round(Math.cos(a) * f), ky: Math.round(Math.sin(a) * f) || 1, amp: 1 / (1 + f), ph: rnd() * Math.PI * 2 };
  });
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let dx = 0, dy = 0;
    for (const w of waves) {
      const c = Math.cos(2 * Math.PI * (w.kx * x + w.ky * y) / size + w.ph) * w.amp;
      dx += c * w.kx; dy += c * w.ky;
    }
    const n = new THREE.Vector3(-dx * 0.08, -dy * 0.08, 1).normalize();
    const i = (y * size + x) * 4;
    data[i] = (n.x * 0.5 + 0.5) * 255; data[i + 1] = (n.y * 0.5 + 0.5) * 255; data[i + 2] = (n.z * 0.5 + 0.5) * 255; data[i + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, size, size);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;  // DataTexture defaults to Nearest: blocky ripples near the camera
  tex.needsUpdate = true;
  return tex;
}

// The Preetham sky and the sun glint are HDR; three's example tone-maps them (ACES, exposure 0.5). A page in RTVP's
// legacy lighting profile has no tone mapping, so the module compresses those two materials itself (tonemap "auto").
function toneMapInShader(material, exposure) {
  material.onBeforeCompile = (sh) => {
    sh.uniforms.rtExposure = { value: exposure };
    sh.fragmentShader = sh.fragmentShader
      .replace('void main', `uniform float rtExposure;
vec3 rtAces(vec3 x) { x *= rtExposure; return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main`)
      .replace('#include <tonemapping_fragment>', 'gl_FragColor.rgb = rtAces(gl_FragColor.rgb);\n#include <tonemapping_fragment>');
  };
  material.needsUpdate = true;
}

export default {
  params: {
    size: 2000,            // water plane edge (m)
    water_color: '#001e0f',
    sun_color: '#ffffff',
    distortion: 3.7,       // wave distortion of the reflection
    wave_scale: 1,         // larger = finer ripples (Water.js samples its normals at world xz * size); ~8-15 for a camera near the water
    speed: 1,              // wave time scale
    sun_elevation: 4,      // degrees above the horizon
    sun_azimuth: 180,      // degrees
    sun_intensity: 2.5,
    sky: true,             // procedural Preetham sky dome
    tonemap: 'auto',       // auto: compress sky / glint in the module on legacy-profile pages | on | off (project tone-maps)
    exposure: 0.5,         // for that compression (the three.js example's toneMappingExposure)
    turbidity: 10, rayleigh: 2, mie: 0.005, mie_g: 0.8,
  },

  async init(ctx) {
    const p = ctx.params, root = ctx.root;
    const gpu = !!ctx.renderer?.isWebGPURenderer;
    const S = ctx.state = { gpu };
    const sunDir = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - p.sun_elevation), THREE.MathUtils.degToRad(p.sun_azimuth));
    const normals = waterNormals(512, ctx.seed);
    const geo = new THREE.PlaneGeometry(p.size, p.size);
    const tone = p.tonemap === 'on' || (p.tonemap === 'auto' && !gpu && (window.RT_VP_LIGHTING_PROFILE || 'legacy') === 'legacy');
    let water;
    if (gpu) {
      const { WaterMesh } = await import('three/addons/objects/WaterMesh.js');
      water = new WaterMesh(geo, { waterNormals: normals, sunDirection: sunDir, sunColor: p.sun_color, waterColor: p.water_color,
                                   distortionScale: p.distortion, size: p.wave_scale });
    } else {
      const { Water } = await import('three/addons/objects/Water.js');
      water = new Water(geo, { textureWidth: 512, textureHeight: 512, waterNormals: normals, sunDirection: sunDir,
                               sunColor: p.sun_color, waterColor: p.water_color, distortionScale: p.distortion, fog: false });
      water.material.uniforms.size.value = p.wave_scale;
      S.uniforms = water.material.uniforms;
      if (tone) toneMapInShader(water.material, p.exposure);
    }
    water.name = 'water';
    water.rotation.x = -Math.PI / 2;
    root.add(water);

    if (p.sky) {
      let sky;
      if (gpu) {
        const { SkyMesh } = await import('three/addons/objects/SkyMesh.js');
        sky = new SkyMesh();
        sky.turbidity.value = p.turbidity; sky.rayleigh.value = p.rayleigh; sky.mieCoefficient.value = p.mie; sky.mieDirectionalG.value = p.mie_g;
        sky.sunPosition.value.copy(sunDir);
      } else {
        const { Sky } = await import('three/addons/objects/Sky.js');
        sky = new Sky();
        const u = sky.material.uniforms;
        u.turbidity.value = p.turbidity; u.rayleigh.value = p.rayleigh; u.mieCoefficient.value = p.mie; u.mieDirectionalG.value = p.mie_g;
        u.sunPosition.value.copy(sunDir);
        if (tone) toneMapInShader(sky.material, p.exposure);
      }
      sky.name = 'sky';
      sky.scale.setScalar(Math.max(4000, p.size * 2));
      root.add(sky);
    }
    const sun = new THREE.DirectionalLight(p.sun_color, p.sun_intensity);
    sun.name = 'sun';
    sun.position.copy(sunDir).multiplyScalar(100);
    root.add(sun, sun.target);
  },

  update(ctx) {
    // WebGPU: WaterMesh animates with TSL `time`, which is the stage clock on RTVP pages
    if (ctx.state.uniforms) ctx.state.uniforms.time.value = ctx.t * ctx.params.speed;
  },
};
