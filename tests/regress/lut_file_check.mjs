// 0.8.7 user LUT files (web/js/film_luts.js): key validation and the .cube / .3dl parsers. No browser needed.
//   node custom_nodes/RT_3D_VP_Studio/tests/regress/lut_file_check.mjs
import assert from 'node:assert/strict';
import { normalizeLutKey, isFileLut, lutSpace, lutLabel, parseLutText, sampleLut } from '../../web/js/film_luts.js';

// keys
assert.equal(normalizeLutKey('file:luts/My Look.cube'), 'file:luts/My Look.cube');
assert.equal(normalizeLutKey('FILE: 3d_assets\\luts\\a.3DL'), 'file:luts/a.3DL');
for (const bad of ['file:../x.cube', 'file:luts/../../x.cube', 'file:/etc/x.cube', 'file:luts/x.png', 'file:']) {
  assert.equal(normalizeLutKey(bad), 'none', bad);
}
assert.equal(normalizeLutKey('Kodak 2383'), 'kodak2383');
assert.ok(isFileLut('file:a.cube') && !isFileLut('kodak2383'));
assert.equal(lutSpace('file:a.cube'), 'display');
assert.equal(lutLabel('file:luts/My Look.cube'), 'My Look.cube');

// .cube: an inverting 2³ LUT (r fastest), with a comment, a title and blank lines
const corners = [];
for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) corners.push([1 - r, 1 - g, 1 - b]);
const cube = `# test\nTITLE "invert"\nLUT_3D_SIZE 2\n\n${corners.map((c) => c.join(' ')).join('\n')}\n`;
const inv = { space: 'display', ...parseLutText(cube, 'invert.cube') };
assert.equal(inv.size, 2);
assert.equal(inv.domain, undefined);
const near = (a, b) => a.every((x, i) => Math.abs(x - b[i]) < 1e-6);
assert.ok(near(sampleLut(inv, 0.25, 0.5, 0.9), [0.75, 0.5, 0.1]));

// DOMAIN_MAX 2: input 1.0 lands half way
const dom = { space: 'display', ...parseLutText(cube.replace('LUT_3D_SIZE 2', 'LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2'), 'd.cube') };
assert.ok(near(sampleLut(dom, 1, 1, 1), [0.5, 0.5, 0.5]));

// .3dl: the same inverting LUT, 10-bit, b fastest
const rows = [];
for (let r = 0; r < 2; r++) for (let g = 0; g < 2; g++) for (let b = 0; b < 2; b++) rows.push([1 - r, 1 - g, 1 - b].map((x) => x * 1023).join(' '));
const l3 = { space: 'display', ...parseLutText(`3DMESH\nMesh 1 10\n0 1023\n${rows.join('\n')}\n`, 'invert.3dl') };
assert.equal(l3.size, 2);
assert.ok(Array.from(l3.table).every((x, i) => Math.abs(x - inv.table[i]) < 1e-6), 'the .3dl and .cube tables match');

// errors
assert.throws(() => parseLutText('LUT_1D_SIZE 4\n0 0 0', 'a.cube'), /1D/);
assert.throws(() => parseLutText('LUT_3D_SIZE 2\n0 0 0', 'a.cube'), /needs 8 rows/);
assert.throws(() => parseLutText('0 0 0', 'a.3dl'), /grid line/);

console.log('ALL PASS (lut_file_check)');
