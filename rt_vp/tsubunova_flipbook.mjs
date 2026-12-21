// Run by rt_vp/tsubunova_render.py with the user's own TsubuNova (https://github.com/HarukiExplorer/TsubuNova, MIT):
//   node tsubunova_flipbook.mjs <TsubuNova folder> <project.tsubunova.json> <output folder> '<options JSON>'
// Renders the project as a flipbook with TsubuNova's lib/flipbook.mjs (its CPU renderer: no browser, no GPU) and writes
// Atlas.png, Atlas.json, Project.tsubunova.json and README.txt. Prints one JSON line: {ok, version, manifest} or
// {ok: false, error}. Nothing of TsubuNova is in this file.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, project, out, options] = process.argv.slice(2);
const from = (p) => import(pathToFileURL(join(root, p)).href);
try {
  const { flipbookFiles } = await from('lib/flipbook.mjs');
  const { parseProject } = await from('web/project.mjs');
  const { version } = await from('lib/version.mjs').catch(() => ({}));
  const { data, manifest } = await flipbookFiles(parseProject(readFileSync(project, 'utf8')), JSON.parse(options || '{}'));
  mkdirSync(out, { recursive: true });
  for (const [name, body] of data) if (!/[\\/]/.test(name)) writeFileSync(join(out, name), body);
  const { cells, ...head } = manifest;
  console.log(JSON.stringify({ ok: true, version: version || null, manifest: head }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }));
  process.exitCode = 1;
}
