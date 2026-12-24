// 0.9.3: which three.js build a page gets for the names a project, a URL or RT_VP_THREE can carry (web/js/vendor_loader.js).
// "r188dev" is what projects made before 0.9.3 say: they must get the r188 release, not fall back to the default.
// usage: node tests/regress/three_version_names_check.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const root = new URL('../../', import.meta.url);
const code = readFileSync(new URL('web/js/vendor_loader.js', root), 'utf8');

/** The build folder in the import map the loader writes for ?three=<name>. */
function buildFor(name) {
  let map = null;
  const window = { location: { search: name ? '?three=' + name : '', pathname: '/studio.html' } };
  const document = {
    currentScript: { after(e) { map = e; } }, querySelector: () => null, createElement: () => ({ setAttribute() {} }),
  };
  runInNewContext(code, { window, self: window, document, URLSearchParams, console: { warn() {}, log() {}, error() {} }, Promise });
  return JSON.parse(map.textContent).imports.three.match(/^\/rt_3d_vp\/vendor\/(.+)\/build\//)[1];
}

const want = { '': 'three-r187.0', r187: 'three-r187.0', r186: 'three-r186.1', nonsense: 'three-r187.0' };
for (const n of ['r188', '188', 'r188.0', '0.188.0', 'three-r188', 'r188dev', '188dev']) want[n] = 'three-r188.0';
for (const [name, dir] of Object.entries(want)) {
  assert.equal(buildFor(name), dir, `three=${name}`);
  assert.ok(existsSync(new URL(`vendor_modules/${dir}/MANIFEST.json`, root)), `${dir} has a MANIFEST`);
}

// a project that still says r188dev is at home on an r188.0 page: the editor must not restart itself for it
const [method] = readFileSync(new URL('web/js/app.js', root), 'utf8').match(/^  renderProfilePageWant\(p\) \{[\s\S]*?^  \}/m);
const editor = runInNewContext(`({${method}})`);
editor.renderProfilePage = () => ({ lighting: 'legacy', renderer: 'webgl', three: 'r188.0' });
for (const three of ['r188', 'r188dev']) assert.equal(editor.renderProfilePageWant({ three }), null, `${three} on an r188.0 page`);
assert.equal(editor.renderProfilePageWant({ three: 'r187' }).three, 'r187');
console.log(`three_version_names_check: ok (${Object.keys(want).length} names)`);
