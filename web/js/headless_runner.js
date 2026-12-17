/* RT 3D VP Studio v0.7.1 — headless Shots out renderer
 * Loaded only by index.html when opened with ?rt_headless=<job_id> (by the backend's headless Chrome).
 * No side effects at import time (ComfyUI also imports every web/*.js into the main page).
 */
import { submitShotsRenderResult } from './render_transport.js?v=0.8.7&r=3';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitForSceneAssets(app, timeoutMs = 90000) {
  const t0 = performance.now();
  // let loadSceneData kick off async model loads first
  await sleep(50);
  while (performance.now() - t0 < timeoutMs) {
    const pending = (app._pendingModelLoads?.size || 0) + (app._loadingUrls?.size || 0);
    if (pending === 0) break;
    await sleep(100);
  }
  // 0.8.3: the scene environment loads asynchronously too (sky / image / .hdr light): frame 0 must already have it
  if (app._environmentPending) {
    const left = Math.max(1000, timeoutMs - (performance.now() - t0));
    try { await Promise.race([app._environmentPending, sleep(left)]); } catch (e) {}
  }
  // 0.8.6: asset-library texture maps load asynchronously as well
  if (app.libraryTexturesReady) { try { await app.libraryTexturesReady(); } catch (e) {} }
  // two frames so skinned meshes / splats settle
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}

export async function runHeadlessJob(app, jobId) {
  // M2: heartbeat so the backend can tell "long high-quality render" from "stuck page" (rt_vp/headless.py)
  const beat = (state, extra = {}) => fetch('/rt_3d_vp/headless_heartbeat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ job: jobId, state, info: extra })
  }).catch(() => {});
  const report = (state, extra = {}) => {
    window.__rtHeadlessState = { state, ...extra };
    document.title = `RT_HEADLESS_${state.toUpperCase()}`;
    beat(state, extra);
  };
  const hb = setInterval(() => beat(window.__rtHeadlessState?.state || 'alive', window.__rtHeadlessProgress || {}), 1000);  // 1 s: also the studio's "正在渲染第 N 帧"
  report('loading');
  let job = null;
  try {
    const res = await fetch(`/rt_3d_vp/headless_job?id=${encodeURIComponent(jobId)}`);
    job = await res.json();
    if (!job || job.status !== 'ok' || !job.request) throw new Error(job?.message || 'job not found');
    const req = job.request;
    // 0.9: nothing of a headless job is shown: no viewport draws. The first one compiled every shader synchronously
    // (~370 ms on g1) while the models waited
    app.sceneManager.skipViewport = true;
    if (job.scene_dict && typeof job.scene_dict === 'object') {
      app.loadSceneData(job.scene_dict, false);
    }
    // the scene's shaders compile on the GPU process while the models download and parse (~70 ms off a g1 frame)
    { const sm = app.sceneManager; sm.renderer?.compileAsync?.(sm.scene, sm.orbitCamera)?.catch?.(() => {}); }
    app.isReadyForSync = true;
    if (req.width && req.height && typeof app.setResolution === 'function') {
      app.setResolution(parseInt(req.width, 10) || 1280, parseInt(req.height, 10) || 720);
    }
    const t0 = performance.now();
    await waitForSceneAssets(app);
    const assetWaitMs = Math.round(performance.now() - t0);
    // assets that failed to load (missing file, 404, parse error): the render proceeds without them
    const missingAssets = [...(app._failedModelLoads?.values?.() || [])];
    const stillPending = [...(app._pendingModelLoads?.keys?.() || []), ...(app._loadingUrls?.values?.() || [])];
    report('rendering');
    const outputs = await app.renderShotsOutPassesOffscreen(req);
    await submitShotsRenderResult(req.request_id, outputs, {
      renderer: 'headless', missing_assets: missingAssets, pending_assets: stillPending, asset_wait_ms: assetWaitMs,
      three: window.RT_VP_THREE_BUILD || ('r' + (window.THREE?.REVISION || '?')),
      // 0.8.2: which GPU the page rendered on (rtvp doctor --render)
      gl_renderer: (() => {
        try {
          const gl = app.sceneManager?.renderer?.getContext?.();
          const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
          return gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : null;
        } catch (_) { return null; }
      })()
    });
    report('done');
  } catch (err) {
    console.error('[RT 3D VP Studio] headless render failed:', err);
    // no WebGL on this page, or its context is gone: the server tries the next GL mode instead of giving up
    let glLost = true;
    try {
      glLost = !document.createElement('canvas').getContext('webgl2')
        || !!app.sceneManager?.renderer?.getContext?.()?.isContextLost?.();
    } catch (_) {}
    try {
      await fetch('/rt_3d_vp/submit_shots_render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: job?.request?.request_id || null, status: 'fallback', outputs: [], error: String(err?.message || err), gl_lost: glLost, renderer: 'headless' })
      });
    } catch (e) {}
    report('error', { message: String(err?.message || err) });
  } finally {
    clearInterval(hb);
  }
}
