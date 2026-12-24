/* RT 3D VP Studio — build_model worker (0.8.6). Runs agent-written model code away from the page: no DOM, no project
 * state, a time limit (the page terminates the worker), network APIs removed before the code runs. ComfyUI imports
 * every web/js/*.js into its own page, so nothing happens unless this file really is a worker.
 *
 * message in : {threeUrl, code, name, seed, human: a person's measurements or null, spec: a thing's sizes or null, kept: {name: code} for use() (0.9.3), parts: {library id: Object3D JSON} for kit.part (0.9.1, loaded by the page)}
 * message out: {ok, json (Object3D.toJSON of the ground-centred model), stats} | {ok: false, error}
 */
const IS_WORKER = typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope;

if (IS_WORKER) {
  self.onmessage = async (ev) => {
    const { threeUrl, code, name, seed, parts, human, spec, kept } = ev.data || {};
    try {
      const THREE = await import(threeUrl);
      try { THREE.ColorManagement.enabled = false; } catch (e) { /* the stage stores colours unconverted */ }
      const { makeKit, groundCenter, modelStats, mulberry32, flattenByMaterial } = await import('./codemodel_kit.js?v=0.9.3&r=2');
      const kit = makeKit(THREE);
      // 0.9.1 a library model (kit or sand3d build, or any library model) as a part: a fresh copy each call
      const loaded = new Map();
      kit.part = (id) => {
        if (!loaded.has(id)) {
          if (!parts || !parts[id]) throw new Error(`kit.part('${id}'): not loaded; write the id as a quoted literal, e.g. kit.part('code:gear')`);
          loaded.set(id, new THREE.ObjectLoader().parse(parts[id]));
        }
        return loaded.get(id).clone();
      };
      // deterministic Math.random inside the build; no network from the model code
      Math.random = mulberry32(Number(seed) || 1);
      for (const k of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'indexedDB', 'caches']) {
        try { self[k] = undefined; } catch (e) { /* read-only */ }
      }
      const src = String(code || '');
      const body = /\breturn\b/.test(src) ? src : `return (${src});`;
      // eslint-disable-next-line no-new-func
      const use = (n) => {  // code kept for reuse: a function body that returns what it offers
        if (!kept?.[n]) throw new Error(`use('${n}'): write the name as a quoted literal`);
        return new Function('THREE', 'kit', 'human', 'spec', 'use', '"use strict";\n' + kept[n])(THREE, kit, human || null, spec || null, use);
      };
      // eslint-disable-next-line no-new-func
      let out = new Function('THREE', 'kit', 'human', 'spec', 'use', '"use strict";\n' + body)(THREE, kit, human || null, spec || null, use);
      if (typeof out === 'function') out = out({ THREE, kit, human: human || null, spec: spec || null, use });
      if (out && typeof out.then === 'function') out = await out;
      if (Array.isArray(out)) { const g = new THREE.Group(); out.forEach(o => o && g.add(o)); out = g; }
      if (!out || !out.isObject3D) throw new Error('the model code must return a THREE.Object3D (e.g. a kit.group)');
      let meshCount = 0;
      out.traverse((o) => { if (o.isMesh) { meshCount++; o.castShadow = true; o.receiveShadow = true; } });
      if (!meshCount) throw new Error('the model has no meshes');
      const root = flattenByMaterial(THREE, groundCenter(THREE, out, name || out.name || 'Model'), name || out.name || 'Model');
      const stats = modelStats(THREE, root);
      self.postMessage({ ok: true, json: root.toJSON(), stats });
    } catch (e) {
      self.postMessage({ ok: false, error: String((e && e.stack) || e).split('\n').slice(0, 4).join('\n') });
    }
  };
}
