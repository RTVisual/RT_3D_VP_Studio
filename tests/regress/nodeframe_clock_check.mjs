// 0.9.1 WebGPU offline renders: three's FRAME-type nodes (a RenderPipeline's scene PassNode) update once per
// NodeFrame.frameId, which only three's rAF loop advanced; frames rendered back to back reused the previous image.
// three_compat makes every stage frame (THREE.__rtFrames, app.js updateModelAnimations) advance frameId too.
// No browser needed:
//   node custom_nodes/RT_3D_VP_Studio/tests/regress/nodeframe_clock_check.mjs
import assert from 'node:assert/strict';
import * as THREE from '../../vendor_modules/three-r188dev/build/three.webgpu.js';
import { applyThreeCompat } from '../../web/js/three_compat.js';

const T = { ...THREE };  // writable, as vendor_loader.js builds it
const quiet = console.error;
console.error = () => {};  // other patches need a browser; only this one is checked here
const rep = applyThreeCompat(T, { physical: true, standard: true });
console.error = quiet;
assert.ok(rep.applied.includes('NodeFrame time / frameId = stage clock'), 'NodeFrame patch applied');

const f = new T.NodeFrame();
const a = f.frameId;
f.update();                       // three's own rAF step still counts
assert.equal(f.frameId, a + 1);
T.__rtFrames = (T.__rtFrames || 0) + 1;  // a stage frame without a rAF tick (offline render)
assert.equal(f.frameId, a + 2);
f.update();
assert.equal(f.frameId, a + 3);

// a FRAME node updates again on the next stage frame, not only on the next rAF tick
let runs = 0;
const node = new (class extends T.Node { constructor() { super(); this.updateBeforeType = T.NodeUpdateType.FRAME; } updateBefore() { runs++; } })();
f.updateBeforeNode(node);
f.updateBeforeNode(node);         // same frame: once
assert.equal(runs, 1);
T.__rtFrames++;
f.updateBeforeNode(node);
assert.equal(runs, 2);

console.log('nodeframe_clock_check: ok');
