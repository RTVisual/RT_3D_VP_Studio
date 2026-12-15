// 0.8.7 project quality under a request quality (web/js/render_quality.js mergeQuality): the one merge every render
// path uses (in-page, headless, viewport preview). No browser needed.
//   node custom_nodes/RT_3D_VP_Studio/tests/regress/merge_quality_check.mjs
import assert from 'node:assert/strict';
import { mergeQuality, normalizeQuality } from '../../web/js/render_quality.js';

const P = { color: { mode: 'agx', exposure: -8.9 }, post: { bloom: { intensity: 0.07 } } };

// a request colour with exposure auto / missing keeps the project's EV (physical-unit scenes: auto would be white)
assert.deepEqual(mergeQuality(P, { color: { mode: 'agx', exposure: 'auto' } }).color, { mode: 'agx', exposure: -8.9 });
assert.deepEqual(mergeQuality(P, { color: { mode: 'aces' } }).color, { mode: 'aces', exposure: -8.9 });
// an explicit EV wins
assert.deepEqual(mergeQuality(P, { color: { mode: 'aces', exposure: 1 } }).color, { mode: 'aces', exposure: 1 });
// the film preset on such a project renders at the project's EV
const film = { ssaa: 2, motion_blur: { samples: 8, shutter: 0.5 }, color: { mode: 'agx', exposure: 'auto' } };
assert.equal(normalizeQuality(mergeQuality(P, film)).color.exposure, -8.9);
// cinema (no colour) keeps the project's colour and post chain
assert.deepEqual(mergeQuality(P, { ssaa: 2, highlight_rolloff: true }), { ...P, ssaa: 2, highlight_rolloff: true });
// post: false drops the project's chain; quality: false = none; nothing asked = the project's quality
assert.equal(mergeQuality(P, { post: false }).post, undefined);
assert.equal(mergeQuality(P, false), false);
assert.equal(normalizeQuality(mergeQuality(P, false)), null);
assert.deepEqual(mergeQuality(P, null), P);
assert.deepEqual(mergeQuality(P, undefined), P);
// no project quality: the request as given
assert.equal(mergeQuality(null, undefined), null);
assert.deepEqual(mergeQuality({}, film), film);
// a project with auto exposure leaves the request's colour alone
assert.deepEqual(mergeQuality({ color: { mode: 'agx', exposure: 'auto' } }, { color: { mode: 'neutral' } }).color, { mode: 'neutral' });
// the inputs are not changed
assert.deepEqual(P, { color: { mode: 'agx', exposure: -8.9 }, post: { bloom: { intensity: 0.07 } } });

console.log('merge_quality_check: ok');
