/* RT 3D VP Studio — three.js r186/r187 compatibility profile: the r128 look (docs/THREEJS_UPGRADE.md, U1, U4).
 * No side effects at import time (ComfyUI also imports every web/js/*.js into its own page).
 *
 * Applied by vendor_loader.js to the writable THREE object it builds from the r186 ES modules, so the editor —
 * written for r128 — renders the same images:
 *   1. Colour management off + linear output: hex colours are used as-is and render targets get no sRGB encode
 *      (r128 semantics; otherwise every color/mask/normal pixel changes).
 *   2. Legacy lights: the shader multiplied irradiance by PI (ambient, hemisphere, directional, point, spot) —
 *      intensities are scaled ×PI for the duration of each render() and restored after, so the app keeps reading
 *      and saving r128 units; the punctual falloff function is replaced by the r128 one (exact, incl. distance > 0);
 *      PointLight / SpotLight default decay back to 1.
 *   3. Box3.expandByObject: geometry-level boxes for skinned meshes (r128). r151+ uses a per-object box that is
 *      computed once and cached, i.e. frozen at whatever pose it was first measured in.
 *   4. Removed APIs: PCFSoftShadowMap -> PCFShadowMap (r182), the `skinning` material parameter (r129).
 * Every patch is checked; failures are listed in THREE.__rtCompat.problems and logged — never silently skipped.
 *
 * 0.8.3 — physical lighting profile (`opts.physical`, page parameter `lighting=physical`, chosen per project by its
 * render_profile): 2a, 2a', 2b and the ×PI scaling of 2c are left out, i.e. lights behave exactly as in three.js
 * r155+ (inverse-square falloff, decay 2, current energy terms, intensities in physical units) — what modern three.js
 * scenes are lit with. Everything that keeps the data passes exact (1, 1b, 3, 4 and the
 * linear output) stays; the beauty pass gets the colour workflow from render_quality.js (linearize + tone map).
 */

const LEGACY_DISTANCE_ATTENUATION = `float getDistanceAttenuation( const in float lightDistance, const in float cutoffDistance, const in float decayExponent ) {
	// RT 3D VP compat: r128 (legacy lights) falloff — none when distance == 0, linear window to the power of decay otherwise
	if ( cutoffDistance > 0.0 && decayExponent > 0.0 ) {
		return pow( saturate( - lightDistance / cutoffDistance + 1.0 ), decayExponent );
	}
	return 1.0;
}`;

export function applyThreeCompat(T, opts = {}) {
  const physical = !!opts.physical;
  // 0.8.7 standard profile: stock three.js colour pipeline (colour management on, sRGB output, physical lights) — only
  // the editor fixes 3 and 4 below are applied; data passes pick their own output colour space (scene_io / scene_manager)
  const standard = !!opts.standard;
  const report = { profile: standard ? 'standard' : (physical ? 'r128-compat+physical-lights' : 'r128-compat'), physical, standard,
                   applied: [], problems: [] };
  const ok = (what) => report.applied.push(what);
  const fail = (what) => { report.problems.push(what); console.error('[RT 3D VP Studio] three compat: ' + what); };

  // 1. colour management
  if (!standard) try {
    T.ColorManagement.enabled = false;
    ok('ColorManagement.enabled=false');
  } catch (e) { fail('ColorManagement: ' + e.message); }

  // 1b. Color.getHex truncates like r128 (r186 rounds): colour-pass ids / color_map hex otherwise move by 1
  if (!standard) try {
    T.Color.prototype.getHex = function () {
      return (this.r * 255) << 16 ^ (this.g * 255) << 8 ^ (this.b * 255) << 0;
    };
    ok('Color.getHex r128 truncation');
  } catch (e) { fail('Color.getHex: ' + e.message); }

  // 2a. punctual light falloff = r128
  if (!physical) try {
    const chunk = T.ShaderChunk.lights_pars_begin;
    const re = /float getDistanceAttenuation\(\s*const in float lightDistance,\s*const in float cutoffDistance,\s*const in float decayExponent\s*\)\s*\{[\s\S]*?\n\}/;
    if (typeof chunk === 'string' && re.test(chunk)) {
      T.ShaderChunk.lights_pars_begin = chunk.replace(re, LEGACY_DISTANCE_ATTENUATION);
      ok('legacy getDistanceAttenuation');
    } else {
      fail('getDistanceAttenuation not found in ShaderChunk.lights_pars_begin');
    }
  } catch (e) { fail('ShaderChunk patch: ' + e.message); }

  // 2a'. direct lighting of MeshStandard/Physical as in r128: r186 scales the direct diffuse term by (1 - Fresnel)
  //      and the direct specular term by a multi-scattering compensation; r128 did neither (~4 % brighter diffuse).
  if (!physical) try {
    const key = 'lights_physical_pars_fragment';
    let chunk = T.ShaderChunk[key];
    // r186: "... * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - F );"
    // r187: "... * diffuseBRDF * ( 1.0 - F );" (diffuseBRDF = Lambert unless USE_DIFFUSE_ROUGHNESS / EON)
    const DIFF = /reflectedLight\.directDiffuse \+= irradiance \* (BRDF_Lambert\( material\.diffuseContribution \)|diffuseBRDF) \* \( 1\.0 - F \);/;
    const SPEC = 'reflectedLight.directSpecular += irradiance * specularBRDF * material.multiScatteringCompensation;';
    const nDiff = typeof chunk === 'string' ? (chunk.match(new RegExp(DIFF.source, 'g')) || []).length : 0;
    if (nDiff === 1 && chunk.split(SPEC).length === 2) {
      chunk = chunk.replace(DIFF, (m, brdf) => 'reflectedLight.directDiffuse += irradiance * ' + brdf + '; // RT compat: r128 (no 1-F)');
      chunk = chunk.replace(SPEC, 'reflectedLight.directSpecular += irradiance * specularBRDF; // RT compat: r128 (no multi-scattering compensation)');
      T.ShaderChunk[key] = chunk;
      ok('r128 direct diffuse/specular energy terms');
    } else {
      fail('RE_Direct_Physical energy terms not found in ShaderChunk.' + key);
    }
  } catch (e) { fail('physical lighting patch: ' + e.message); }

  // 2b. decay defaults (r147 changed PointLight / SpotLight default decay 1 -> 2)
  if (!physical) try {
    const BasePoint = T.PointLight;
    const BaseSpot = T.SpotLight;
    T.PointLight = class PointLight extends BasePoint {
      constructor(color, intensity, distance, decay = 1) { super(color, intensity, distance, decay); }
    };
    T.SpotLight = class SpotLight extends BaseSpot {
      constructor(color, intensity, distance, angle, penumbra, decay = 1) { super(color, intensity, distance, angle, penumbra, decay); }
    };
    ok('PointLight/SpotLight default decay=1');
  } catch (e) { fail('light classes: ' + e.message); }

  // 2c. renderer: linear output, legacy ×PI light scaling around every render()
  if (!standard) try {
    const Base = T.WebGLRenderer;
    T.WebGLRenderer = class WebGLRenderer extends Base {
      constructor(params) {
        super(params);
        this.outputColorSpace = T.LinearSRGBColorSpace;
        const baseRender = this.render; // assigned per instance by three.js, so wrap the instance property
        let depth = 0;  // a render nested in another one (planar reflection) already sees the scaled lights
        this.render = (scene, camera) => {
          const scaled = [];
          if (!physical && depth === 0 && scene && typeof scene.traverse === 'function') {
            scene.traverse((o) => {
              if (o.isLight && !o.isLightProbe && typeof o.intensity === 'number') {
                scaled.push(o, o.intensity);
                o.intensity = o.intensity * Math.PI;
              }
            });
          }
          depth++;
          try {
            return baseRender.call(this, scene, camera);
          } finally {
            depth--;
            for (let i = 0; i < scaled.length; i += 2) scaled[i].intensity = scaled[i + 1];
          }
        };
      }
    };
    ok(physical ? 'WebGLRenderer: LinearSRGB output, physical light units' : 'WebGLRenderer: LinearSRGB output, legacy ×PI lights');
  } catch (e) { fail('renderer: ' + e.message); }

  // 3. bounding boxes as in r128
  try {
    const box = new T.Box3();
    const origExpand = T.Box3.prototype.expandByObject;
    T.Box3.prototype.expandByObject = function (object, precise = false) {
      if (precise) return origExpand.call(this, object, precise);
      object.updateWorldMatrix(false, false);
      const geometry = object.geometry;
      if (geometry !== undefined) {
        if (geometry.boundingBox === null) geometry.computeBoundingBox();
        box.copy(geometry.boundingBox);
        box.applyMatrix4(object.matrixWorld);
        this.union(box);
      }
      const children = object.children;
      for (let i = 0, l = children.length; i < l; i++) this.expandByObject(children[i], false);
      return this;
    };
    ok('Box3.expandByObject r128');
  } catch (e) { fail('Box3: ' + e.message); }

  // 3b. FBX Z-up: r184+ rotates Z-up files to Y-up at the root, r128 did not (patched loader: FBXLoader.rtvp.js)
  try {
    if (T.FBXLoader) {
      T.FBXLoader.rtvpAutoZUp = false;
      ok('FBXLoader auto Z-up off (r128)');
    } else {
      fail('FBXLoader missing');
    }
  } catch (e) { fail('FBX Z-up: ' + e.message); }

  // 3c. glTF material extensions r128 did not know (KHR_materials_specular, ior, sheen, volume, ...) change how a model
  //     looks (MeshPhysicalMaterial instead of MeshStandardMaterial). Disabled in this profile; loading-only extensions
  //     r128 lacked (AVIF, meshopt, GPU instancing) stay on — those files simply did not load in r128.
  try {
    const R186_ONLY_LOOK = new Set(['KHR_materials_dispersion', 'KHR_materials_ior', 'KHR_materials_sheen',
      'KHR_materials_specular', 'KHR_materials_iridescence', 'KHR_materials_anisotropy', 'KHR_materials_volume',
      'KHR_materials_emissive_strength', 'EXT_materials_bump']);
    const BaseGLTF = T.GLTFLoader;
    if (BaseGLTF) {
      T.GLTFLoader = class GLTFLoader extends BaseGLTF {
        register(callback) {  // also used by the base constructor for the built-in plugins
          return super.register((parser) => {
            const plugin = callback(parser);
            return (plugin && R186_ONLY_LOOK.has(plugin.name)) ? { name: '__rt_compat_disabled_' + plugin.name } : plugin;
          });
        }
      };
      ok('GLTFLoader: r186-only material extensions off');
    } else {
      fail('GLTFLoader missing');
    }
  } catch (e) { fail('GLTFLoader extensions: ' + e.message); }

  // 4. removed APIs
  try {
    T.PCFSoftShadowMap = T.PCFShadowMap;
    ok('PCFSoftShadowMap -> PCFShadowMap');
  } catch (e) { fail('shadow type: ' + e.message); }
  try {
    const origSetValues = T.Material.prototype.setValues;
    T.Material.prototype.setValues = function (values) {
      if (values && Object.prototype.hasOwnProperty.call(values, 'skinning')) {
        values = Object.assign({}, values);
        delete values.skinning;
      }
      return origSetValues.call(this, values);
    };
    ok("Material 'skinning' parameter ignored");
  } catch (e) { fail('Material.setValues: ' + e.message); }

  // 5. (0.8.7, WebGPU) TSL `time` / `deltaTime` follow the stage clock (T.__rtClock = {t, dt}, set for every frame the
  //    stage shows or renders) instead of performance.now(): node-material animation is frame-exact in offline renders.
  //    Accessors, not an update() patch: three only calls NodeFrame.update() from its rAF loop, which an offline render
  //    outruns, while the time uniform reads frame.time on every render.
  if (T.NodeFrame && T.NodeFrame.prototype && typeof T.NodeFrame.prototype.update === 'function') try {
    const clockProp = (key, pick) => Object.defineProperty(T.NodeFrame.prototype, key, {
      configurable: true,
      get() { const c = T.__rtClock; return c ? pick(c) : this['_rt_' + key]; },
      set(v) { this['_rt_' + key] = v; },
    });
    clockProp('time', c => c.t);
    clockProp('deltaTime', c => c.dt);
    // frameId too: FRAME-type nodes (a RenderPipeline's scene PassNode) update once per frameId, which only the rAF loop
    // advanced, so offline frames rendered back to back reused the previous image. Each stage frame adds one
    // (T.__rtFrames, app.js updateModelAnimations); the setter keeps three's own frameId++ working.
    Object.defineProperty(T.NodeFrame.prototype, 'frameId', {
      configurable: true,
      get() { return (this._rt_frameId || 0) + (T.__rtFrames || 0); },
      set(v) { this._rt_frameId = v - (T.__rtFrames || 0); },
    });
    ok('NodeFrame time / frameId = stage clock');
  } catch (e) { fail('NodeFrame: ' + e.message); }

  // 6. (0.8.8, WebGL) height fog: the fog amount is scaled by the fragment's world height — 1 at or below `base`,
  //    linear to `top_amount` at `top` (environment fog.height). rtFogHeight = (base, top, top_amount, on); one shared
  //    plain object (uniform cloning copies three.js vectors but keeps plain objects by reference), so every material
  //    sees the value environment.js writes (ShaderLib.standard.uniforms.rtFogHeight.value). No uniform = 0 = off.
  if (T.ShaderChunk && T.ShaderLib && typeof T.ShaderChunk.fog_fragment === 'string') try {
    const C = T.ShaderChunk;
    const MIX = 'gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );';
    const shaped = [C.fog_pars_vertex, C.fog_vertex, C.fog_pars_fragment].every(s => typeof s === 'string' && s.trimEnd().endsWith('#endif'))
      && C.fog_fragment.split(MIX).length === 2 && C.fog_vertex.includes('mvPosition');
    if (shaped) {
      const tail = (s, add) => s.trimEnd().replace(/#endif$/, add + '\n#endif');
      C.fog_pars_vertex = tail(C.fog_pars_vertex, '\tvarying float vRtFogY;');
      // world y of the vertex: mvPosition = R * world + t, cameraPosition = -R^T t  ->  world.y = cam.y + R[:,1] . mv
      C.fog_vertex = tail(C.fog_vertex, '\tvRtFogY = cameraPosition.y + dot( viewMatrix[ 1 ].xyz, mvPosition.xyz );');
      C.fog_pars_fragment = tail(C.fog_pars_fragment, '\tvarying float vRtFogY;\n\tuniform vec4 rtFogHeight;');
      C.fog_fragment = C.fog_fragment.replace(MIX, 'if ( rtFogHeight.w > 0.5 ) fogFactor *= mix( 1.0, rtFogHeight.z, '
        + 'clamp( ( vRtFogY - rtFogHeight.x ) / max( rtFogHeight.y - rtFogHeight.x, 1e-4 ), 0.0, 1.0 ) );\n\t' + MIX);
      const shared = { x: 0, y: 0, z: 0, w: 0 };
      if (T.UniformsLib?.fog) T.UniformsLib.fog.rtFogHeight = { value: shared };
      for (const k in T.ShaderLib) { const u = T.ShaderLib[k]?.uniforms; if (u && u.fogColor) u.rtFogHeight = { value: shared }; }
      ok('height fog (rtFogHeight)');
    } else {
      fail('fog chunks not as expected (height fog)');
    }
  } catch (e) { fail('height fog: ' + e.message); }

  // 7. (0.9.1, WebGPU) three's ClusteredLighting addon replaces its light grid storage when a render needs a bigger grid
  //    than any before (a larger render target) and destroys the old one, but BundleGroups recorded earlier keep
  //    replaying draws bound to it: WebGPU then rejects the pass, so that picture and every later one is black. The grid
  //    is fitted here, right before the render, and the scene's bundles are recorded again when the storage changed.
  if (T.WebGPURenderer && T.BundleGroup) try {
    const render = T.WebGPURenderer.prototype.render;
    T.WebGPURenderer.prototype.render = function (scene, camera) {
      const active = this.lighting?._activeRenders;  // only ClusteredLighting has it; a render nested in itself has its own grid
      const node = active && scene && !active.get(scene) ? this.lighting.getNode(scene) : null;
      if (node?.isClusteredLightsNode && node.updateSize) {
        const before = node._lightIndexes?.value;
        node.updateSize();
        if (before && node._lightIndexes.value !== before) scene.traverse(o => { if (o.isBundleGroup) o.needsUpdate = true; });
      }
      return render.call(this, scene, camera);
    };
    ok('ClusteredLighting grid growth records BundleGroups again');
  } catch (e) { fail('ClusteredLighting: ' + e.message); }

  T.__rtCompat = report;
  return report;
}
