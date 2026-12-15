// Portions adapted from three.js examples — Copyright © 2010-2026 three.js authors, MIT License (vendor_modules/three-r187.0/LICENSE).
// clouds — built-in RTVP scene module (0.8.8): a ray-marched cloud volume after three.js' webgl_volume_cloud example
// (MIT): a seeded 3D Perlin density texture in a unit box, scaled by params.size. WebGL pages only (GLSL3 raw shader).
// The jitter is seeded by the stage frame, so frame N always looks the same. `drift` scrolls the density with time.
import * as THREE from 'three';
import { ImprovedNoise } from 'three/addons/math/ImprovedNoise.js';

const VERT = /* glsl */`
in vec3 position;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
out vec3 vOrigin;
out vec3 vDirection;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  // the camera in box space from the matrix this draw uses (a stage render may not refresh camera.matrixWorld)
  vOrigin = vec3(inverse(modelViewMatrix) * vec4(0.0, 0.0, 0.0, 1.0));
  vDirection = position - vOrigin;
  gl_Position = projectionMatrix * mvPosition;
}`;

const FRAG = /* glsl */`
precision highp float;
precision highp sampler3D;
in vec3 vOrigin;
in vec3 vDirection;
out vec4 color;
uniform vec3 base;
uniform sampler3D map;
uniform float threshold, range, opacity, steps, frame;
uniform vec3 offset;
uint wang_hash(uint seed) {
  seed = (seed ^ 61u) ^ (seed >> 16u); seed *= 9u; seed = seed ^ (seed >> 4u); seed *= 0x27d4eb2du; seed = seed ^ (seed >> 15u);
  return seed;
}
float randomFloat(inout uint seed) { return float(wang_hash(seed)) / 4294967296.; }
vec2 hitBox(vec3 orig, vec3 dir) {
  vec3 inv_dir = 1.0 / dir;
  vec3 tmin_tmp = (vec3(-0.5) - orig) * inv_dir, tmax_tmp = (vec3(0.5) - orig) * inv_dir;
  vec3 tmin = min(tmin_tmp, tmax_tmp), tmax = max(tmin_tmp, tmax_tmp);
  return vec2(max(tmin.x, max(tmin.y, tmin.z)), min(tmax.x, min(tmax.y, tmax.z)));
}
// q: box-local (-0.5..0.5); the round falloff stays in the box while the noise scrolls by offset
float density(vec3 q) { float f = max(0.0, 1.0 - length(q)); return texture(map, q + 0.5 + offset).r * f * f; }
float shading(vec3 q) { float s = 0.01; return density(q + vec3(-s)) - density(q + vec3(s)); }
void main() {
  vec3 rayDir = normalize(vDirection);
  vec2 bounds = hitBox(vOrigin, rayDir);
  if (bounds.x > bounds.y) discard;
  bounds.x = max(bounds.x, 0.0);
  float stepSize = (bounds.y - bounds.x) / steps;
  uint seed = uint(gl_FragCoord.x) * 1973u + uint(gl_FragCoord.y) * 9277u + uint(frame) * 26699u;
  vec3 size = vec3(textureSize(map, 0));
  vec3 p = vOrigin + bounds.x * rayDir + rayDir * (randomFloat(seed) * 2.0 - 1.0) * (1.0 / size);
  vec4 ac = vec4(base, 0.0);
  for (float i = 0.0; i < steps; i += 1.0) {
    float d = smoothstep(threshold - range, threshold + range, density(p)) * opacity;
    float col = shading(p) * 3.0 + ((p.x + p.y) * 0.25) + 0.2;
    ac.rgb += (1.0 - ac.a) * d * col;
    ac.a += (1.0 - ac.a) * d;
    if (ac.a >= 0.95) break;
    p += rayDir * stepSize;
  }
  color = ac;
  if (color.a == 0.0) discard;
}`;

export default {
  params: {
    size: [40, 12, 40],    // box (m)
    color: '#798aa0',
    threshold: 0.25, opacity: 0.25, range: 0.1, steps: 100,
    noise_scale: 0.05,     // larger = smaller puffs
    // shortcut: the noise does not tile, so drift shows a seam after ~0.5 / drift seconds; make it periodic if long drifts are needed
    drift: [0, 0, 0],      // density scroll per second (texture units), e.g. [0.002, 0, 0]
    resolution: 96,        // density texture edge (96³ ≈ 0.9 MB; 128 is the example's)
  },

  init(ctx) {
    if (ctx.renderer?.isWebGPURenderer) throw new Error('clouds is a WebGL module (GLSL3); use render_profile.renderer = "webgl"');
    const p = ctx.params, n = Math.max(16, Math.min(160, Math.round(p.resolution)));
    const data = new Uint8Array(n * n * n);
    const perlin = new ImprovedNoise();
    const s = p.noise_scale * 128 / n, o = (ctx.seed % 997) * 13.37;  // seed shifts the noise field
    let i = 0;
    for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      data[i++] = 128 + 127 * perlin.noise(x * s / 1.5 + o, y * s, z * s / 1.5);
    }
    const tex = new THREE.Data3DTexture(data, n, n, n);
    tex.format = THREE.RedFormat;
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    const mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        base: { value: new THREE.Color(p.color) }, map: { value: tex },
        threshold: { value: p.threshold }, opacity: { value: p.opacity }, range: { value: p.range }, steps: { value: p.steps },
        frame: { value: 0 }, offset: { value: new THREE.Vector3() },
      },
      vertexShader: VERT, fragmentShader: FRAG, side: THREE.BackSide, transparent: true, depthWrite: false,
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    mesh.name = 'clouds';
    mesh.scale.fromArray(p.size);
    mesh.frustumCulled = false;
    ctx.root.add(mesh);
    ctx.state = { u: mat.uniforms };
  },

  update(ctx) {
    const u = ctx.state.u, d = ctx.params.drift;
    u.frame.value = ctx.frame;
    u.offset.value.set(d[0] * ctx.t, d[1] * ctx.t, d[2] * ctx.t);
  },
};
