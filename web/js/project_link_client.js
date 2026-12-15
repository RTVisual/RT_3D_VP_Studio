/* RT 3D VP Studio — project link for the ComfyUI 🏛️3D Stage node (S1, 0.8.2). Kernel API: rt_vp/project_link.py.
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 *
 * A linked node's scene carries meta.rtvp_project = {file, revision, dir}; the project file is the truth. dir (0.9.0) is
 * its folder: the studio's project folder it was made in (links without dir: <user>/rtvp_projects). The file and is shared with the standalone studio. One editor at a time:
 *   - the node edits (saves its scene into the file) only while it holds the project lock;
 *   - it takes a free lock on the first user edit; while the studio holds it, the node is read-only and follows the
 *     studio's saves; "接管编辑" takes the lock over;
 *   - the node keeps its scene widget as a cache (downstream nodes read it); at run time the kernel renders the file
 *     when the file is newer than the node's copy.
 * Native widgets (no custom drawing): `project` (link / new / unlink), `edit` (take over), `studio` (open in studio).
 */

const API = '/rt_3d_vp/project/link';
const NONE = '— 不关联项目 —';
const NEW = '+ 用当前场景新建项目…';
const BEAT_MS = 5000;
const TAB_ID = Math.random().toString(36).slice(2, 10);

async function jget(url) {
  const r = await fetch(url, { cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.message || r.statusText); e.code = j.code; e.data = j; throw e; }
  return j;
}
async function jpost(path, body) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.message || r.statusText); e.code = j.code; e.data = j; throw e; }
  return j;
}

export function linkOf(scene) {
  const lk = scene && scene.meta && scene.meta.rtvp_project;
  return lk && lk.file ? { file: String(lk.file), revision: parseInt(lk.revision, 10) || 0, dir: lk.dir || null } : null;
}

/**
 * host = {
 *   getScene(): current scene dict of the node,
 *   setScene(scene): replace the node's scene (widget cache + editor),
 *   toast(msg, isError), studioUrl: 'http://127.0.0.1:8199'
 * }
 */
export function attachProjectLink(node, host) {
  const L = {
    file: null, dir: null, listDir: null, revision: 0, holding: false, lock: null, saveTimer: null, beatTimer: null, lastSavedJson: null,
    warnedAt: 0, busy: false,
    holder: `comfy:${TAB_ID}:${node.id}`,
  };
  node._rtProjectLink = L;
  const label = () => `ComfyUI 节点 #${node.id}`;
  const q = () => `file=${encodeURIComponent(L.file)}` + (L.dir ? `&dir=${encodeURIComponent(L.dir)}` : '');

  // ---------------------------------------------------------------- widgets
  const wProject = node.addWidget('combo', 'project', NONE, (v) => onPick(v), { values: [NONE, NEW] });
  wProject.serialize = false;
  const wEdit = node.addWidget('button', 'edit', null, () => takeover());
  wEdit.serialize = false;
  const wStudio = node.addWidget('button', '在独立工作室打开', null, () => openInStudio());
  wStudio.serialize = false;
  // keep these rows above the 3D viewport
  for (const w of [wStudio, wEdit, wProject]) {
    const i = node.widgets.indexOf(w);
    if (i > 0) { node.widgets.splice(i, 1); node.widgets.unshift(w); }
  }

  function refreshWidgets() {
    wProject.value = L.file || NONE;
    wEdit.label = !L.file ? '（未关联项目）'
      : L.holding ? `✎ 正在这里编辑 · ${L.file} · 第 ${L.revision} 版`
      : (L.lock && L.lock.alive) ? `只读：${L.lock.label || L.lock.host} 正在编辑 · 点此接管`
      : `✎ 在这里编辑（第 ${L.revision} 版）`;
    wEdit.name = wEdit.label;
    wStudio.disabled = !L.file;
    node.setDirtyCanvas?.(true, true);
  }

  async function refreshList() {
    try {
      const r = await jget(`${API}/list`);  // the studio's current project folder
      L.listDir = r.projects_dir || null;
      const files = (r.projects || []).map(p => p.file);
      if (L.file && !(files.includes(L.file) && L.dir === L.listDir)) files.unshift(L.file);
      wProject.options.values = [NONE, NEW, ...files];
    } catch (e) { /* plugin routes not up yet */ }
  }

  // ---------------------------------------------------------------- link / unlink / new
  async function onPick(v) {
    if (L.busy) return;
    if (v === NONE) { if (L.file) unlink(); return; }
    if (v === NEW) { wProject.value = L.file || NONE; return newProject(); }
    if (v === L.file) return;
    if (!confirm(`用项目 ${v} 的场景替换这个节点的场景？（节点当前的场景不会存进任何项目）`)) { refreshWidgets(); return; }
    L.busy = true;
    try {
      const r = await jget(`${API}/scene?file=${encodeURIComponent(v)}` + (L.listDir ? `&dir=${encodeURIComponent(L.listDir)}` : ''));
      setLinked(r.file, r.revision, r.dir);
      L.lastSavedJson = null;
      host.setScene(r.scene);
      host.toast(`已关联项目 ${r.file}（第 ${r.revision} 版）`);
    } catch (e) { host.toast('关联失败：' + e.message, true); }
    L.busy = false;
    refreshWidgets();
  }

  async function newProject() {
    await refreshList();
    const name = prompt(`新项目名称（存到 ${L.listDir || 'user/rtvp_projects'}）`, 'untitled');
    if (!name) { refreshWidgets(); return; }
    L.busy = true;
    try {
      const scene = host.getScene() || {};
      const r = await jpost('/create', { name, scene, dir: L.listDir, source: { created_by: 'comfyui', node_id: node.id } });
      setLinked(r.file, r.revision, r.dir);
      host.setScene(stampScene(scene, r.file, r.revision, r.dir));
      await acquire(false);
      await refreshList();
      host.toast(`已新建并关联项目 ${r.file}`);
    } catch (e) { host.toast('新建项目失败：' + e.message, true); }
    L.busy = false;
    refreshWidgets();
  }

  function unlink() {
    if (!confirm(`解除和项目 ${L.file} 的关联？节点保留当前场景，之后的修改不再写进项目。`)) { refreshWidgets(); return; }
    release();
    const scene = host.getScene() || {};
    if (scene.meta) delete scene.meta.rtvp_project;
    L.file = null; L.dir = null; L.revision = 0; L.holding = false; L.lock = null;
    stopBeat();
    host.setScene(scene);
    refreshWidgets();
  }

  function stampScene(scene, file, revision, dir) {
    scene.meta = scene.meta || {};
    scene.meta.rtvp_project = dir ? { file, revision, dir } : { file, revision };
    return scene;
  }

  function setLinked(file, revision, dir) {
    if (L.file && (L.file !== file || L.dir !== (dir || null))) release();
    L.file = file; L.dir = dir || null; L.revision = revision || 0; L.holding = false;
    startBeat();
  }

  async function openInStudio() {
    if (!L.file || L.busy) return;
    const url = `${host.studioUrl}/studio?project=${encodeURIComponent(L.file)}` + (L.dir ? `&dir=${encodeURIComponent(L.dir)}` : '');
    // open the tab inside the click (popup blockers), point it at the studio once the hand-over is done
    const w = window.open('about:blank', '_blank');
    L.busy = true;
    let baked = null;
    try {
      // S2 (0.8.2): save this node's latest scene, then bake what the graph adds (stage_in, upstream shots, external
      // models, Camera Control / Curves packets, time set) into the project file (rt_vp/bake.py), then hand over
      const someoneElse = L.lock && L.lock.alive && !L.holding;
      if (!someoneElse) {
        if (L.holding) { try { await save(JSON.stringify(host.getScene())); } catch (e) {} }
        const r = await jpost('/bake', { file: L.file, dir: L.dir, holder: L.holder, node_id: String(node.id), host: 'comfyui',
                                         label: label(), base_revision: L.revision });
        L.revision = r.revision;
        L.holding = true;
        baked = r;
      }
    } catch (e) {
      host.toast('烘焙到项目失败：' + e.message + '（仍然在独立工作室打开）', true);
    } finally { L.busy = false; }
    release();
    refreshWidgets();
    if (w) w.location.href = url;
    if (!w) host.toast(`请在浏览器打开 ${url}（独立工作室要先用 rtvp.py serve 启动）`, true);
    else host.toast((baked && baked.written ? `已把 ${baked.summary} 烘焙进 ${L.file}。` : '')
                    + `已在独立工作室打开 ${L.file}；这个节点会跟随那边的修改。没打开的话，先用 rtvp.py serve 启动工作室。`);
  }

  // ---------------------------------------------------------------- lock
  async function acquire(take) {
    if (!L.file) return false;
    try {
      const r = await jpost('/lock', { file: L.file, dir: L.dir, holder: L.holder, host: 'comfyui', label: label(), action: take ? 'takeover' : 'acquire' });
      L.lock = r.lock;
      const had = L.holding;
      L.holding = r.status === 'ok';
      if (had && !L.holding) host.toast(`${(r.lock && (r.lock.label || r.lock.host)) || '另一个编辑器'} 接管了项目 ${L.file}：这个节点变成只读，会跟随那边的修改`, true);
      if (L.holding && r.revision > L.revision) await follow(r.revision);  // someone saved after our copy
      return L.holding;
    } catch (e) {
      if (e.code === 'not_found') host.toast(`关联的项目 ${L.file} 不存在了`, true);
      else if (take) host.toast(`接管 ${L.file} 失败：${e.message}`, true);  // a click must never fail silently
      return false;
    } finally { refreshWidgets(); }
  }

  async function takeover() {
    if (!L.file || L.holding) return;
    if (L.lock && L.lock.alive && !confirm(`接管编辑？${L.lock.label || L.lock.host} 会变成只读，并跟随这里的修改。`)) return;
    await acquire(true);
    if (L.holding) host.toast(`现在在这个节点里编辑 ${L.file}`);
  }

  function release() {
    if (!L.file || !L.holding) return;
    try {
      fetch(API + '/lock', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
                             body: JSON.stringify({ file: L.file, dir: L.dir, holder: L.holder, action: 'release' }) });
    } catch (e) {}
    L.holding = false;
  }

  // ---------------------------------------------------------------- follow / save
  async function follow(rev) {
    try {
      const r = await jget(`${API}/scene?${q()}`);
      if (r.revision <= L.revision && rev === undefined) return;
      L.revision = r.revision;
      L.lastSavedJson = null;
      host.setScene(r.scene);
    } catch (e) {}
  }

  async function beat() {
    if (!L.file || L.busy) return;
    if (L.holding) { await acquire(false); return; }
    try {
      const r = await jget(`${API}/info?${q()}`);
      L.lock = r.lock;
      if (r.revision > L.revision) await follow();
    } catch (e) {}
    refreshWidgets();
  }
  function startBeat() { stopBeat(); L.beatTimer = setInterval(beat, BEAT_MS); setTimeout(beat, 300); }
  function stopBeat() { if (L.beatTimer) clearInterval(L.beatTimer); L.beatTimer = null; }

  async function save(json) {
    if (!L.file || !L.holding || json === L.lastSavedJson) return;
    let scene;
    try { scene = JSON.parse(json); } catch (e) { return; }
    try {
      const r = await jpost('/save', { file: L.file, dir: L.dir, holder: L.holder, base_revision: L.revision, scene });
      L.revision = r.revision;
      L.lastSavedJson = json;
      host.onRevision?.(r.file, r.revision);
    } catch (e) {
      if (e.code === 'not_holder') { L.holding = false; L.lock = e.data && e.data.lock; host.toast(`项目 ${L.file} 正在别处编辑，这里的修改没有存进项目`, true); }
      else if (e.code === 'conflict') { host.toast(`项目 ${L.file} 在别处有更新，已重新载入`, true); await follow(e.data && e.data.revision); }
      else host.toast('保存到项目失败：' + e.message, true);
    }
    refreshWidgets();
  }

  // ---------------------------------------------------------------- hooks called by the node
  const api = {
    /** the node restored / received a scene: pick up its link */
    onScene(scene) {
      const lk = linkOf(scene);
      if (!lk) return;
      if (lk.file !== L.file || (lk.dir || null) !== L.dir) setLinked(lk.file, lk.revision, lk.dir);
      else if (lk.revision > L.revision) L.revision = lk.revision;
      refreshWidgets();
    },
    /** SCENE_KEYFRAME_UPDATE from the editor */
    async onUpdate(json, isUserEdit) {
      if (!L.file) return;
      if (!L.holding && isUserEdit) {
        const free = !(L.lock && L.lock.alive);
        if (free && await acquire(false)) { /* first edit takes a free lock */ }
        else if (Date.now() - L.warnedAt > 15000) {
          L.warnedAt = Date.now();
          host.toast(`项目 ${L.file} 正由 ${(L.lock && (L.lock.label || L.lock.host)) || '别处'} 编辑：这里的修改不会存进项目。要在这里编辑，点节点上的“接管”。`, true);
        }
      }
      if (!L.holding) return;
      clearTimeout(L.saveTimer);
      L.saveTimer = setTimeout(() => save(json), 800);
    },
    onRemoved() { release(); stopBeat(); },
    refreshList,
    state: L,
  };
  window.addEventListener('beforeunload', () => release());
  refreshList();
  refreshWidgets();
  return api;
}
