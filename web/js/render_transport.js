/* RT 3D VP Studio v0.7.1 — Shots out render result transport
 * Blob outputs are sent as multipart binary parts (no base64, no giant JSON);
 * dataURL outputs (legacy / agent previews) still go as JSON. Shared by the live bridge and the headless runner.
 */
export async function submitShotsRenderResult(requestId, outputs, extra = {}) {
  const list = Array.isArray(outputs) ? outputs : [];
  const status = list.length > 0 ? 'ok' : 'fallback';
  const blobs = [];
  // Blobs are created inside the stage iframe: `instanceof Blob` is false across realms, so duck-type them.
  const isBlobLike = (x) => !!x && typeof x === 'object' && typeof x.size === 'number' && typeof x.arrayBuffer === 'function' && typeof x.type === 'string';
  const mapped = list.map(seq => (Array.isArray(seq) ? seq.map(item => {
    if (isBlobLike(item)) {
      blobs.push(item);
      return { $blob: blobs.length - 1 };
    }
    return item;
  }) : seq));
  const meta = {
    request_id: requestId,
    status,
    outputs: mapped,
    probe: list.probe || null,
    encodings: list.encodings || null,
    ...extra
  };
  if (blobs.length === 0) {
    return fetch('/rt_3d_vp/submit_shots_render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta)
    });
  }
  // one request body tops out around 2 GB in Chrome ("Failed to fetch"): long shots go up in ~256 MB parts first
  const post = async (m, from, to) => {
    const fd = new FormData();
    fd.append('meta', new Blob([JSON.stringify(m)], { type: 'application/json' }), 'meta.json');
    for (let i = from; i < to; i++) fd.append(`b${i}`, blobs[i], `b${i}.${blobs[i].type === 'image/jpeg' ? 'jpg' : 'png'}`);
    const res = await fetch('/rt_3d_vp/submit_shots_render', { method: 'POST', body: fd });
    if (!res.ok) throw new Error(`upload failed: HTTP ${res.status}`);
    return res;
  };
  const PART = 256 * 1024 * 1024;
  let from = 0, bytes = 0;
  for (let i = 0; i < blobs.length; i++) {
    bytes += blobs[i].size;
    if (bytes >= PART && i + 1 < blobs.length) {
      await post({ request_id: requestId, part: true }, from, i + 1);
      from = i + 1; bytes = 0;
    }
  }
  return post(meta, from, blobs.length);
}
