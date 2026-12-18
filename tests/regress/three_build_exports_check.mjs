// Every name an examples/jsm addon imports from 'three' / 'three/webgpu' / 'three/tsl' exists in the vendored build.
// A three.js dev commit can carry addons newer than its build/ (build/ is regenerated only by "Updated builds."
// commits): an addon then fails to load with "does not provide an export named ...".
// usage: node tests/regress/three_build_exports_check.mjs [vendor_modules/three-r188dev]
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2] || fileURLToPath(new URL('../../vendor_modules/three-r188dev', import.meta.url)));
const load = async (f) => new Set(Object.keys(await import(pathToFileURL(join(dir, 'build', f)))));
// 'three' is three.module.js on WebGL pages and three.webgpu.js on WebGPU ones (vendor_loader.js import map)
const builds = { three: new Set([...await load('three.module.js'), ...await load('three.webgpu.js')]), 'three/webgpu': await load('three.webgpu.js'), 'three/tsl': await load('three.tsl.js') };
const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith('.js') ? [join(d, n)] : []));
const missing = [];
let n = 0;
for (const f of walk(join(dir, 'examples/jsm'))) {
  for (const m of readFileSync(f, 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](three(?:\/webgpu|\/tsl)?)['"]/g)) {
    for (const name of m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
      n++;
      if (!builds[m[2]].has(name)) missing.push(`${f.slice(dir.length + 1)}: ${name} from '${m[2]}'`);
    }
  }
}
assert.ok(n > 1000, `only ${n} imports parsed`);
assert.deepEqual(missing, [], 'addons import names the build does not export');
console.log(`three_build_exports_check: ok (${n} imported names)`);
