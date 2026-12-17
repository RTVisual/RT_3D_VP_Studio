/* RT 3D VP Studio — rendered pixels -> PNG / JPEG off the main thread (0.9.1).
 * The module is its own worker script. ComfyUI imports every web/*.js into its page: nothing happens there at import.
 */
const canvases = {};

function canvas2d(name, w, h) {
  let c = canvases[name];
  if (!c || c.canvas.width !== w || c.canvas.height !== h) {
    const el = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement('canvas'), { width: w, height: h });
    c = canvases[name] = el.getContext('2d', { willReadFrequently: true });
  }
  return c;
}

/** `buf`: RGBA bytes, rW×rH (`flip`: bottom row first, as WebGL reads them) -> W×H image Blob. */
async function encodeFrame({ buf, rW, rH, W, H, flip, smooth, mime }) {
  const px = new Uint8ClampedArray(buf);
  let img;
  if (flip) {
    img = new ImageData(rW, rH);
    const row = rW * 4;
    for (let y = 0; y < rH; y++) img.data.set(px.subarray((rH - 1 - y) * row, (rH - y) * row), y * row);
  } else img = new ImageData(px, rW, rH);
  const out = canvas2d('out', W, H);
  if (rW === W && rH === H) out.putImageData(img, 0, 0);
  else {
    const full = canvas2d('full', rW, rH);
    full.putImageData(img, 0, 0);
    out.imageSmoothingEnabled = !!smooth;
    if (smooth) out.imageSmoothingQuality = 'high';
    out.clearRect(0, 0, W, H);
    out.drawImage(full.canvas, 0, 0, rW, rH, 0, 0, W, H);
  }
  const c = out.canvas;
  return c.convertToBlob ? c.convertToBlob({ type: mime, quality: 0.9 }) : new Promise(r => c.toBlob(r, mime, 0.9));
}

const dataUrl = (blob) => new Promise((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(r.result);
  r.onerror = () => fail(r.error);
  r.readAsDataURL(blob);
});

/** encode(job) -> Promise<Blob | data URL>. `job.buf` is handed over (unusable afterwards). Workers start as images
 *  arrive; where they can't (old browser, content policy) the page encodes, one image after the other. */
export function createFrameEncoder() {
  const size = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
  const workers = [], waiting = new Map();
  let seq = 0, usable = null, inPage = Promise.resolve();
  const failAll = (message) => { for (const [, fail] of waiting.values()) fail(new Error(message)); waiting.clear(); };
  const start = () => {
    const w = new Worker(import.meta.url, { type: 'module' });
    w.onmessage = ({ data }) => {
      const [ok, fail] = waiting.get(data.id) || [];
      waiting.delete(data.id);
      if (data.error) fail?.(new Error(data.error)); else ok?.(data.blob);
    };
    w.onerror = (e) => failAll(`frame encoder: ${e.message || 'worker failed'}`);
    workers.push(w);
    return w;
  };
  const post = (w, job, id) => new Promise((ok, fail) => {
    waiting.set(id, [ok, fail]);
    w.postMessage({ id, job }, job ? [job.buf] : []);
  });
  const firstWorker = async () => {
    try { await post(start(), null, 'hello'); return true; } catch (e) { return false; }
  };
  return {
    async encode(job) {
      usable = usable || firstWorker();
      let blob;
      if (await usable) {
        const id = seq++;
        blob = await post(workers[id % size] || start(), job, id);
      } else {
        const done = inPage.then(() => encodeFrame(job));
        inPage = done.catch(() => {});
        blob = await done;
      }
      return job.dataUrl ? dataUrl(blob) : blob;
    },
    close() {
      for (const w of workers) w.terminate();
      failAll('render stopped');
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async ({ data: { id, job } }) => {
    try {
      self.postMessage({ id, blob: job && await encodeFrame(job) });
    } catch (e) {
      self.postMessage({ id, error: String(e?.message || e) });
    }
  };
}
