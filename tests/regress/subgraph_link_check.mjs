/* Nodes inside subgraphs keep their connections (web/js/rt_3d_vp_studio.js): the page looked every link up in the root
 * graph and cleared stage_in of a Shots out / stage_edit / 3D Stage in a subgraph, which then had no scene.
 * node tests/regress/subgraph_link_check.mjs */
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const src = readFileSync(new URL('../../web/js/rt_3d_vp_studio.js', import.meta.url), 'utf8');
const fn = (name) => src.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))[0];
const nodeOfLine = src.match(/^\s*const nodeOf = .*$/m)[0];
const app = {};
const { originNode, dropStaleLink, nodeOf } = new Function('app', `
  ${['getGraphLink', 'allGraphNodes', 'originNode', 'dropStaleLink'].map(fn).join('\n')}
  const nodeOf = (id, own = true) => { ${nodeOfLine} return nodeOf(id); };
  return { originNode, dropStaleLink, nodeOf };`)(app);

// ids repeat between graphs on purpose (node 1, link 1), as in ComfyUI
const graph = (nodes, links, outputs = []) => {
  const g = { _nodes: nodes, links: new Map(links.map(l => [l.id, l])), outputs, getNodeById: (id) => nodes.find(n => String(n.id) === String(id)) || null };
  for (const n of nodes) n.graph = g;
  return g;
};
const inp = (link) => ({ name: 'stage_in', link });

const deepShots = { id: 1, inputs: [inp(1)] };
const deep = graph([deepShots], [{ id: 1, origin_id: -10, origin_slot: 0 }]);
const deepHolder = { id: 9, subgraph: deep, inputs: [inp(1)] };
const innerStage = { id: 2, inputs: [] };
const inner = graph([deepHolder, innerStage], [{ id: 1, origin_id: -10, origin_slot: 0 }, { id: 3, origin_id: 2, origin_slot: 0 }], [{ linkIds: [3] }]);
const stage = { id: 1, inputs: [] };
const holder = { id: 5, subgraph: inner, inputs: [inp(1)] };
const rootShots = { id: 2, inputs: [inp(2)] };
const root = graph([stage, holder, rootShots], [{ id: 1, origin_id: 1, origin_slot: 1 }, { id: 2, origin_id: 5, origin_slot: 0 }]);
root.subgraphs = new Map([['a', inner], ['b', deep]]);
app.graph = root;

assert.equal(originNode(deepShots, deepShots.inputs[0]), stage, 'two subgraphs deep: the stage in the root graph');
assert.equal(originNode(rootShots, rootShots.inputs[0]), innerStage, 'fed by a stage inside a subgraph');
assert.equal(originNode(rootShots, inp(null)), null);

holder.inputs[0].link = null;  // the subgraph is unplugged outside: nothing feeds it, the link inside stays
assert.equal(originNode(deepShots, deepShots.inputs[0]), null);
dropStaleLink(deepShots, deepShots.inputs[0]);
assert.equal(deepShots.inputs[0].link, 1, 'link inside the subgraph kept');
const gone = { id: 7, graph: root, inputs: [inp(99)] };
dropStaleLink(gone, gone.inputs[0]);
assert.equal(gone.inputs[0].link, null, 'a link its graph no longer has is forgotten');

assert.equal(nodeOf('5:9:1'), deepShots, 'execution id of a node in nested subgraphs');
assert.equal(nodeOf('1'), stage);
assert.equal(nodeOf('5:77'), null);
assert.equal(nodeOf('None'), null);
assert.equal(nodeOf('1', false), null, 'another workflow is open');
console.log('ALL PASS');
