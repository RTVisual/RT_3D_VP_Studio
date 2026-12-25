/* RT 3D VP Studio — standalone host page logic (M1b). Loaded only by web/studio.html.
 * No side effects at import time (ComfyUI also imports every web/js/*.js into its own page).
 *
 * Plays the role rt_3d_vp_studio.js plays inside ComfyUI for one 3D Stage:
 *   - feeds the editor iframe its scene (INIT_SCENE_DATA) and keeps the project file in sync (SCENE_KEYFRAME_UPDATE)
 *   - receives the live-bridge events over /rt_3d_vp/standalone/ws (same names ComfyUI pushes) and answers them with
 *     the same /rt_3d_vp/live_* endpoints, so rt_ctl.py and the MCP tools work unchanged
 */
import { PRESETS, normalizeSettings, settingsToQuality, matchPreset, describeSettings, LUT_KEYS, LUT_LABELS, lutLabel, refreshUserLuts } from './render_settings.js?v=0.8.6&r=1';
import { lutSpace, LUT_SPACE_LABELS } from './film_luts.js?v=0.8.7&r=1';
import { stageStateEntry, liveStatePayload, postLiveState, liveCommandResultPayload, postLiveCommandResult, postLiveCommandError } from './host_bridge.js?v=0.8.6&r=1';

const NODE_ID = 'standalone';
// ComfyUI-graph-only actions: answered as skipped (no node graph outside ComfyUI)
const GRAPH_ONLY = new Set(['configure_shots_out', 'set_shots_out', 'queue_comfy_workflow', 'run_workflow', 'queue_prompt',
  'add_graph_node', 'connect_graph_nodes', 'connect_graph', 'focus_node', 'show_node', 'list_graph_nodes']);

const $ = (id) => document.getElementById(id);
const postJSON = (url, body) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {})
}).then(async (r) => {
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  if (!r.ok) { const err = new Error((j && j.message) || t || r.statusText); err.code = j && j.code; err.data = j; err.status = r.status; throw err; }
  return j;
});

export function startStandaloneStudio(iframe) {
  const st = { ready: false, project: null, latestJson: null, saveTimer: null, reportTimer: null, ws: null, wsDelay: 500, rendering: false };
  // 0.8.2 headless studio: this page is the hidden background editor (studio?bg=1, started by the server)
  const BG = new URLSearchParams(location.search).get('bg') === '1';
  if (BG) { const as = $('autosave'); if (as) as.checked = true; }
  const studio = () => iframe.contentWindow?.studioApp || null;

  const toast = (msg, err = false, ms = 3200) => {
    const t = $('toast'); t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = ''; }, ms);
  };
  const setDirty = (d) => { st.dirty = !!d; $('dirty').style.visibility = d ? 'visible' : 'hidden'; };
  // the editor page of a first start (studio.html): a blank project goes back to it, whatever renderer / three build /
  // lighting the last project restarted the editor with (app.js reloadPageForRenderProfile)
  const HOME = iframe.src;
  const setProjectLabel = () => {
    const p = st.project || {};
    $('proj').textContent = p.name || 'untitled';
    $('proj').title = p.path || '尚未保存为文件';
    document.title = `${p.name || 'untitled'} — RT 3D VP Studio`;
  };

  // ------------------------------------------------------------------ project lock (S1, rt_vp/project_link.py)
  // The project file is shared with ComfyUI's 3D Stage node; one side edits at a time. While ComfyUI holds the lock the
  // studio is read-only and follows ComfyUI's saves; "接管编辑" takes the lock back.
  const LOCKED_CODES = new Set(['read_only', 'not_holder']);
  function showLock(readOnly, lock) {
    st.readOnly = !!readOnly;
    const b = $('lockBanner');
    if (!readOnly) { b.style.display = 'none'; return; }
    const who = (lock && (lock.label || lock.host)) || '另一个编辑器';
    $('lockText').textContent = `${who} 正在编辑这个项目：这里只读，并会自动跟随那边保存的修改。`;
    b.style.display = '';
  }
  async function takeover() {
    if (!confirm('接管编辑？ComfyUI 那边会变成只读，并跟随这里的修改。')) return;
    try { const r = await postJSON('/rt_3d_vp/standalone/project/takeover', {}); showLock(r.read_only, r.lock); await loadProjectIntoEditor(); toast('已接管编辑'); }
    catch (e) { toast('接管失败：' + e.message, true); }
  }

  // ------------------------------------------------------------------ project
  async function loadProjectIntoEditor() {
    if (st.reloading) return;  // a fresh editor is starting; it loads the project on STUDIO_READY
    const r = await fetch('/rt_3d_vp/standalone/project', { cache: 'no-store' }).then(x => x.json());
    // 0.8.2: the background editor (headless studio) is handing over its last edits: load once it is done
    if (r.handoff_pending && !BG) { setTimeout(() => loadProjectIntoEditor().catch(() => {}), 400); return; }
    st.project = r;
    showLock(r.read_only, r.lock);
    setProjectLabel();
    setDirty(!!r.dirty);
    const scene = r.scene && typeof r.scene === 'object' ? r.scene : {};
    // A new / empty project has no scene ({}), which the editor ignores (it keeps what it shows). When the editor is
    // showing something, or is not the page of a first start, start it again there: the blank default scene.
    if (Object.keys(scene).length === 0 && (st.editorHasScene || iframe.contentWindow?.location.href !== HOME)) {
      st.reloading = true; st.ready = false; st.editorHasScene = false; st.latestJson = null;
      iframe.contentWindow?.location.replace(HOME);
      return;
    }
    if (Object.keys(scene).length > 0) st.editorHasScene = true;
    iframe.contentWindow?.postMessage({ type: 'INIT_SCENE_DATA', scene_dict: scene }, '*');
    const meta = scene.meta || {};
    if (meta.width && meta.height) iframe.contentWindow?.postMessage({ type: 'UPDATE_ASPECT_RATIO', width: meta.width, height: meta.height }, '*');
    // S2 (0.8.2): ComfyUI graph content (stage_in, upstream shots, external models) was baked into plain data
    if (r.baked && r.baked.at !== st.lastBakeAt) {
      st.lastBakeAt = r.baked.at;
      toast(`从 ComfyUI 带过来的 ${r.baked.summary} 已转成普通数据，可以直接渲染；回到 ComfyUI 时，上游还连着的部分以上游为准。`, false, 7000);
    }
  }

  function scheduleSceneSync(json) {
    st.latestJson = json;
    setDirty(true);
    clearTimeout(st.saveTimer);
    st.saveTimer = setTimeout(syncScene, 800);
  }

  async function syncScene() {
    if (!st.latestJson) return;
    const autosave = $('autosave').checked;
    try {
      const r = await postJSON('/rt_3d_vp/standalone/project/scene', { scene: st.latestJson, autosave });
      st.latestJson = null;
      setDirty(!!r.dirty);
    } catch (e) {
      if (LOCKED_CODES.has(e.code)) { st.latestJson = null; showLock(true, e.data && e.data.lock); return; }
      if (e.code === 'conflict') { toast('项目文件已被别处修改，正在重新载入', true, 5000); st.latestJson = null; await loadProjectIntoEditor(); return; }
      toast('同步场景失败：' + e.message, true);
    }
  }

  async function save(asName = null) {
    clearTimeout(st.saveTimer);
    const sApp = studio();
    const scene = sApp?.exportSceneJSON ? sApp.exportSceneJSON() : st.latestJson;
    let name = asName;
    if (!name && !(st.project && st.project.path)) {
      name = prompt('项目名称', (st.project && st.project.name) || 'untitled');
      if (!name) return false;
    }
    try {
      const r = await postJSON('/rt_3d_vp/standalone/project/save', { scene, ...(name ? { name } : {}) });
      st.latestJson = null;
      st.project = { ...(st.project || {}), name: r.name, path: r.path };
      setProjectLabel(); setDirty(false);
      toast('已保存：' + r.path);
      return true;
    } catch (e) { toast('保存失败：' + e.message, true); return false; }
  }

  // The one rule for leaving the current project (新建 / 打开 / 示例 / 项目文件夹): nothing unsaved, go; otherwise ask
  // 保存 / 不保存 / 取消. -> true when the caller may go on. "Unsaved" is the server's answer (setDirty) after the
  // editor's last edit has reached it.
  async function leaveProject() {
    clearTimeout(st.saveTimer);
    const sApp = studio();
    if (st.ready && sApp?._notifyTimeout) st.latestJson = sApp.exportSceneJSON();  // an edit inside notifyChange's 200 ms wait
    await syncScene();
    if (!st.dirty || st.readOnly) return true;
    const dlg = $('unsavedDlg');
    $('unsavedText').textContent = `“${(st.project && st.project.name) || 'untitled'}”有未保存的修改。`;
    dlg.returnValue = '';  // Esc closes it with the value it had
    const choice = await new Promise((done) => { dlg.addEventListener('close', () => done(dlg.returnValue), { once: true }); dlg.showModal(); });
    return choice === 'save' ? save() : choice === 'discard';
  }

  // 0.9.0 "project": project folders (rt_vp/project_dir.py) — input / output / previews of one production
  async function pdGo(path) {
    const r = await fetch('/rt_3d_vp/standalone/fs/list' + (path ? '?path=' + encodeURIComponent(path) : ''), { cache: 'no-store' }).then(x => x.json());
    if (r.status !== 'ok') { toast(r.message || '打不开这个文件夹', true); return; }
    st.pd = r;
    $('pdPath').value = r.path;
    $('pdHint').textContent = r.is_project ? '这是 rtvp 项目文件夹：点 select 打开它。' : 'new / select 都会在这个文件夹里新建上面名称的项目文件夹。';
    const roots = $('pdRoots'); roots.innerHTML = '';
    for (const [label, p] of [['~', r.home], ...r.roots.map(x => [x, x])]) {
      const b = document.createElement('button'); b.textContent = label; b.title = p; b.onclick = () => pdGo(p); roots.appendChild(b);
    }
    const list = $('pdList'); list.innerHTML = '';
    if (r.parent) {
      const up = document.createElement('div'); up.innerHTML = '<span>..</span><small>上一级</small>';
      up.onclick = () => pdGo(r.parent); list.appendChild(up);
    }
    for (const d of r.dirs) {
      const el = document.createElement('div');
      el.innerHTML = '<span></span><small></small>';
      el.firstChild.textContent = '📁 ' + d.name;
      el.lastChild.textContent = d.project ? 'rtvp 项目' : '';
      el.onclick = () => pdGo(d.path);
      list.appendChild(el);
    }
  }
  // the page files are read fresh, the server's routes only after a restart
  const OLD_SERVER = '工作室服务器还是旧版本：关掉 rtvp studio 再重新启动后才能用项目文件夹。';
  async function pdPick() {
    try {
      const r = await postJSON('/rt_3d_vp/standalone/fs/pick', { path: $('pdPath').value });
      if (!r.path) return;  // cancelled
      await pdGo(r.path);
      // a folder picked in the OS dialog is the choice itself: apply it (not just browse to it)
      if (st.pd && st.pd.is_project) await pdApply('select');
      else if (confirm(`“${r.path}”还不是 rtvp 项目文件夹。\n\n确定：把它设为项目文件夹（在里面建 input / output / previews）\n取消：只跳到这个文件夹`)) await pdApply('here');
    } catch (e) { toast(e.status === 404 ? OLD_SERVER : '系统文件夹选择器打不开：' + e.message, true, 8000); }
  }
  async function pdApply(action) {
    if (!await leaveProject()) return;
    try {
      const r = await postJSON('/rt_3d_vp/standalone/project_dir', { action, path: $('pdPath').value, name: $('pdName').value.trim() || 'untitled' });
      $('popProj').classList.remove('show');
      await loadProjectIntoEditor();
      toast('项目文件夹：' + r.project_dir + (r.assets_linked ? '' : '（没能链接共享的 3d_assets，这个项目改用自己的 input/3d_assets）'), !r.assets_linked, 6000);
    } catch (e) { toast(e.status === 404 ? OLD_SERVER : '项目文件夹失败：' + e.message, true, 8000); }
  }
  function openProj() {
    const pop = $('popProj');
    if (pop.classList.contains('show')) { pop.classList.remove('show'); return; }
    $('popOpen').classList.remove('show'); $('popRender').classList.remove('show');
    $('pdCur').title = '当前：' + ((st.project && st.project.projects_dir) || '');
    pop.classList.add('show');
    pdGo('').catch(e => toast(e.message, true));  // starts next to the current project folder every time
  }

  async function openPicked() {
    if (!await leaveProject()) return;
    try {
      const r = await postJSON('/rt_3d_vp/standalone/project/pick_open', {});
      if (!r.path) return;  // cancelled
      $('popOpen').classList.remove('show');
      await loadProjectIntoEditor();
      toast('已打开：' + r.path, false, 5000);
    } catch (e) { toast(e.status === 404 ? OLD_SERVER : '打开失败：' + e.message, true, 8000); }
  }

  async function openList() {
    const pop = $('popOpen');
    if (pop.classList.contains('show')) { pop.classList.remove('show'); return; }
    $('popRender').classList.remove('show'); $('popProj').classList.remove('show');
    $('popenDir').textContent = (st.project && st.project.projects_dir) || '';
    const r = await fetch('/rt_3d_vp/standalone/projects', { cache: 'no-store' }).then(x => x.json());
    const list = $('plist'); list.innerHTML = '';
    if (!r.projects?.length) list.innerHTML = '<small>还没有项目。可以从下面的示例开始。</small>';
    for (const p of r.projects || []) {
      const d = document.createElement('div');
      d.innerHTML = `<span></span><small>${new Date(p.mtime * 1000).toLocaleString()}</small>`;
      d.firstChild.textContent = p.name;
      d.onclick = async () => {
        pop.classList.remove('show');
        if (!await leaveProject()) return;
        try { await postJSON('/rt_3d_vp/standalone/project/open', { path: p.path }); await loadProjectIntoEditor(); toast('已打开：' + p.name); }
        catch (e) { toast('打开失败：' + e.message, true); }
      };
      list.appendChild(d);
    }
    // 0.8.2: sample projects (rt_vp/samples.py) — a click copies one into the projects folder and opens the copy
    try {
      const sr = await fetch('/rt_3d_vp/samples', { cache: 'no-store' }).then(x => x.json());
      if (sr.samples?.length) {
        const h = document.createElement('small');
        h.className = 'plist-head';
        h.style.cssText = 'display:block;margin:8px 0 2px;opacity:.75;';
        h.textContent = '示例（复制一份成为新项目）';
        list.appendChild(h);
        for (const smp of sr.samples) {
          const d = document.createElement('div');
          d.innerHTML = '<span></span><small></small>';
          d.firstChild.textContent = smp.title;
          d.lastChild.textContent = `${smp.cameras.length} 个镜头 · ${smp.frames} 帧`;
          d.title = [smp.description, ...(smp.walkthrough || []).map((t, i) => `${i + 1}. ${t}`)].join('\n');
          d.onclick = async () => {
            pop.classList.remove('show');
            if (!await leaveProject()) return;
            try {
              const c = await postJSON('/rt_3d_vp/samples/copy', { key: smp.key });
              await postJSON('/rt_3d_vp/standalone/project/open', { path: c.path }); await loadProjectIntoEditor();
              toast(`已从示例新建：${c.name}。${(smp.walkthrough || [])[0] || ''}`);
            } catch (e) { toast('打开示例失败：' + e.message, true); }
          };
          list.appendChild(d);
        }
      }
    } catch (_) { /* older server without samples */ }
    pop.classList.add('show');
  }

  // ------------------------------------------------------------------ agent bridge
  const stageTitle = () => (st.project && st.project.name) || 'standalone';
  function collectState(requestId = null) {
    return liveStatePayload(requestId, NODE_ID, [stageStateEntry(studio(), { nodeId: NODE_ID, title: stageTitle() })]);
  }

  function scheduleStateReport() {
    clearTimeout(st.reportTimer);
    st.reportTimer = setTimeout(() => { postLiveState(collectState()).catch(() => {}); }, 400);
  }

  async function handleCommand(req) {
    if (!req || !req.request_id) return;
    try {
      const sApp = studio();
      if (!sApp || typeof sApp.executeAgentLiveCommand !== 'function') throw new Error('editor not ready');
      const opsList = Array.isArray(req.ops) ? req.ops : [req];
      const res = await sApp.executeAgentLiveCommand(req);
      const extra = [];
      for (const op of opsList) {
        const act = String(op?.action || op?.op || '').trim().toLowerCase();
        if (GRAPH_ONLY.has(act)) {
          extra.push({ action: act, skipped: true, reason: 'standalone studio has no ComfyUI graph — render with POST /rt_3d_vp/standalone/render (rt_ctl.py render)' });
        }
      }
      if (req.queue_workflow) extra.push({ action: 'queue_comfy_workflow', skipped: true, reason: 'no ComfyUI in standalone mode' });
      if (res?.scene_dict) scheduleSceneSync(JSON.stringify(res.scene_dict));
      await postLiveCommandResult(liveCommandResultPayload(req, res, { nodeId: NODE_ID, title: stageTitle(), extraOps: extra }));
    } catch (err) {
      postLiveCommandError(req.request_id, err).catch(() => {});
    }
  }

  function setAgent(state) {
    const dot = $('agentDot'), txt = $('agentTxt');
    dot.className = 'dot ' + (state === 'on' ? 'on' : state === 'off' ? 'off' : '');
    txt.textContent = state === 'on' ? 'Agent 通道已连接' : state === 'off' ? 'Agent 通道断开，重连中…' : '连接中…';
  }

  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/rt_3d_vp/standalone/ws${BG ? '?role=bg' : ''}`);
    st.ws = ws;
    ws.onopen = () => { st.wsDelay = 500; setAgent('on'); if (st.ready) scheduleStateReport(); };
    ws.onclose = () => { setAgent('off'); setTimeout(connectWS, st.wsDelay); st.wsDelay = Math.min(8000, st.wsDelay * 2); };
    ws.onmessage = async (m) => {
      let msg = null; try { msg = JSON.parse(m.data); } catch (e) { return; }
      const d = msg?.data || {};
      if (msg.type === 'RT_LIVE_BRIDGE_REQUEST_STATE') {
        postLiveState(collectState(d.request_id || null)).catch(() => {});
      } else if (msg.type === 'RT_LIVE_BRIDGE_COMMAND') {
        await handleCommand(d);
      } else if (!BG && (msg.type === 'RT_STANDALONE_EDITORS' || msg.type === 'RT_STANDALONE_HELLO') && (d.count || d.editors) > 1) {
        toast(`已有 ${(d.count || d.editors) - 1} 个其他工作室页面打开：它们会同时响应 Agent 指令并互相覆盖自动保存，请只保留一个。`, true, 9000);
      } else if (msg.type === 'RT_STANDALONE_LOCK') {
        showLock(d.read_only, d.lock);
        if (!d.read_only) toast('已回到可编辑状态', false, 3000);
      } else if (msg.type === 'RT_STANDALONE_FLUSH') {
        // send the editor's scene now: a studio page takes over from this background editor (0.8.2), or a save waits
        // for it (0.8.8, d.id). Taken from the editor itself (once the project is in it): the last edit may not have
        // reached st.latestJson yet. A save gets an answer even with nothing to send, so it does not wait out its timeout.
        clearTimeout(st.saveTimer);
        const sApp = studio();
        const scene = (st.ready && sApp?.exportSceneJSON ? sApp.exportSceneJSON() : null) || st.latestJson;
        st.latestJson = null;
        if (scene || d.id) {
          postJSON('/rt_3d_vp/standalone/project/scene', { scene, autosave: !d.id && $('autosave').checked, ...(d.id ? { flush: d.id } : {}) })
            .then((r) => setDirty(!!r.dirty)).catch(() => {});
        }
      } else if (msg.type === 'RT_STANDALONE_PROJECT_LOADED') {
        loadProjectIntoEditor().catch(() => {});
      }
    };
  }

  // ------------------------------------------------------------------ ComfyUI engine (rt_vp/comfy_launcher.py)
  // Local models and workflow refinement run in the user's own ComfyUI; the studio starts it on demand.
  const comfy = { state: null, timer: null };
  function showComfy(s) {
    comfy.state = s;
    const dot = $('comfyDot'), txt = $('comfyTxt'), b = $('bComfy');
    dot.className = 'dot ' + (s.state === 'running' ? 'on' : s.state === 'starting' ? 'warn' : 'off');
    txt.textContent = s.state === 'running' ? 'ComfyUI 运行中' : s.state === 'starting' ? 'ComfyUI 启动中…' : 'ComfyUI 未运行';
    $('comfyChip').title = `${s.url}` + (s.log ? `\n日志：${s.log}` : '') + (s.exit_code != null ? `\n上次启动失败，退出码 ${s.exit_code}` : '');
    b.style.display = '';
    b.disabled = false;
    // 0.8.5: running -> "打开 ComfyUI" (new tab with this scene as 3D Stage -> Shots out); a ComfyUI started from here
    // also gets a small "停止" button
    $('bComfyStop').style.display = (s.state === 'running' && s.launched_here) ? '' : 'none';
    if (s.state === 'running') {
      b.textContent = '打开 ComfyUI'; b.dataset.act = 'open';
      b.title = '在 ComfyUI 里新建一个空白工作流，载入当前场景：🏛️3D Stage → 🎬Shots out（镜头、通道和渲染设置同“渲染镜头”）';
    }
    else if (s.state === 'starting') { b.textContent = '启动中…'; b.disabled = true; b.dataset.act = ''; }
    else if (s.can_launch) { b.textContent = '启动 ComfyUI'; b.dataset.act = 'launch'; }
    else { b.style.display = 'none'; }
  }
  async function pollComfy() {
    clearTimeout(comfy.timer);
    try { showComfy(await fetch('/rt_3d_vp/standalone/comfy/status', { cache: 'no-store' }).then(r => r.json())); } catch (e) {}
    comfy.timer = setTimeout(pollComfy, comfy.state?.state === 'starting' ? 3000 : 15000);
  }
  // "打开 ComfyUI": export the scene as 🏛️3D Stage -> 🎬Shots out (shot, passes and render settings from the 渲染镜头
  // panel) into ComfyUI's workflow library, then open ComfyUI with ?rtvp_workflow=… — the plugin there opens a new blank
  // workflow tab and loads it (rt_3d_vp_studio.js rtOpenWorkflowFromUrl).
  async function openInComfy() {
    const base = comfy.state.url.replace(/\/$/, '');
    const win = window.open('about:blank', '_blank');  // opened inside the click, so no popup blocker
    let target = base + '/';
    try {
      await syncScene();
      const shot = $('rShot').value || '__all__';
      const passes = [...document.querySelectorAll('#rPasses input:checked')].map(i => i.value);
      const quality = settingsToQuality(readRenderSettings());
      const res = await fetch('/rt_3d_vp/standalone/comfy_export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shot, gen: 'none', passes: passes.length ? passes : ['shader'], ...(quality ? { quality } : {}),
                               minimal: true, send: true, comfy_url: base }),
      });
      const r = await res.json();
      if (r.status !== 'ok') throw new Error(r.message || res.statusText);
      if (r.sent && r.sent.path) {
        target = `${base}/?rtvp_workflow=${encodeURIComponent(r.sent.path)}`;
        toast(r.nodes === 1 ? '已在 ComfyUI 新建工作流：只有 3D Stage（场景里还没有相机；加相机后再发送会带上 Shots out）'
          : `已在 ComfyUI 新建工作流：3D Stage → Shots out（${{ 'All Cameras': '时间线 all camera', 'Each Camera': '每个镜头 each camera' }[r.shot] || r.shot}）`, false, 6000);
      } else {
        toast('场景没能送进 ComfyUI：' + (r.send_error || '未知原因') + '，只打开了 ComfyUI', true, 7000);
      }
    } catch (e) {
      toast('导出场景失败（只打开 ComfyUI）：' + e.message, true, 7000);
    }
    // 0.9.0: ComfyUI's RT editor and monitor take over this studio's language (rt_3d_vp_studio.js rtSyncComfyLocale)
    let lang = 'en';
    try { lang = localStorage.getItem('rtvp_lang') || 'en'; } catch (e) {}
    target += (target.includes('?') ? '&' : '?') + 'rtvp_lang=' + encodeURIComponent(lang);
    if (win) win.location.href = target; else window.open(target, '_blank');
  }
  async function comfyAction(forceAct) {
    const act = forceAct || $('bComfy').dataset.act;
    if (act === 'open') { await openInComfy(); return; }
    if (act === 'stop' && !confirm('停止从这里启动的 ComfyUI？正在运行的生成任务会中断。')) return;
    $('bComfy').disabled = true;
    try {
      const r = await postJSON('/rt_3d_vp/standalone/comfy/' + (act === 'stop' ? 'stop' : 'launch'), {});
      showComfy(r);
      if (act === 'launch') toast('正在启动 ComfyUI（首次约 1 分钟）：' + (r.command || ''), false, 6000);
    } catch (e) { toast('ComfyUI：' + e.message, true, 8000); }
    pollComfy();
  }

  // ------------------------------------------------------------------ render settings (web/js/render_settings.js)
  // Four independent settings (render method, anti-aliasing, effects, colour); a preset only fills them in.
  function readRenderSettings() {
    const ev = $('rExposure').value.trim();
    return normalizeSettings({
      method: $('rMethod').value, samples: $('rSamples').value, ssaa: $('rSsaa').value,
      motion_blur: $('rMb').checked, dof: $('rDof').checked, fstop: $('rFstop').value, sky: $('rSky').checked,
      ao: $('rAo').checked, soft_shadows: $('rSoftShadows').checked, smaa: $('rSmaa').checked,
      color: $('rColor').value, exposure: ev === '' ? 'auto' : ev, lut: $('rLut').value
    });
  }
  function writeRenderSettings(s) {
    const S = normalizeSettings(s);
    $('rMethod').value = S.method; $('rSamples').value = S.samples; $('rSsaa').value = String(S.ssaa);
    $('rMb').checked = S.motion_blur; $('rDof').checked = S.dof; $('rFstop').value = S.fstop; $('rSky').checked = S.sky;
    $('rAo').checked = S.ao; $('rSoftShadows').checked = S.soft_shadows; $('rSmaa').checked = S.smaa;
    $('rColor').value = S.color; $('rExposure').value = S.exposure === 'auto' ? '' : S.exposure;
    $('rLut').value = S.lut;
    refreshRenderSettings();
  }
  function refreshRenderSettings() {
    const pt = $('rMethod').value === 'pathtrace';
    document.querySelectorAll('#popRender .rRaster').forEach(el => { el.style.display = pt ? 'none' : ''; });
    document.querySelectorAll('#popRender .rPathtrace').forEach(el => { el.style.display = pt ? '' : 'none'; });
    for (const id of ['rAo', 'rSoftShadows', 'rSmaa']) { $(id).disabled = pt; if (pt) $(id).checked = false; }
    // path tracing works in linear light: it has no display-referred "as in the editor" colour
    const none = $('rColor').querySelector('option[value="none"]');
    none.disabled = pt;
    if (pt && $('rColor').value === 'none') $('rColor').value = 'agx';
    $('rFstopBox').style.opacity = $('rDof').checked ? '1' : '.35';
    $('rFstop').disabled = !$('rDof').checked;
    // a WebGPU project renders only colour, exposure, LUT, AO and bloom (webgpu_look.js): the rest is greyed out here and
    // keeps its value for the WebGL projects
    const gpu = !!studio()?.sceneManager?.renderer?.isWebGPURenderer;
    for (const id of ['rSsaa', 'rMb', 'rDof', 'rSky']) $(id).disabled = gpu;
    if (gpu) for (const id of ['rFstop', 'rSoftShadows', 'rSmaa']) $(id).disabled = true;
    for (const id of ['rMethod', 'rPreset']) $(id).querySelector('option[value="pathtrace"]').disabled = gpu;
    $('rExposure').disabled = $('rColor').value === 'none';
    const sp = lutSpace($('rLut').value);
    $('rLutSpace').textContent = sp ? (sp === 'log' ? 'Log 输入' : 'sRGB') : '';
    $('rLutSpace').title = sp ? LUT_SPACE_LABELS[sp] : '';
    const S = readRenderSettings();
    $('rPreset').value = matchPreset(S);
    $('rSummary').textContent = describeSettings(S) + (settingsToQuality(S) ? '' : '（与 ComfyUI Shots out 草稿逐像素一致）')
      + (gpu ? '。WebGPU 项目：变灰的选项不生效' : '');
  }
  function initRenderSettings() {
    const lutSel = $('rLut');
    if (lutSel && !lutSel.options.length) {
      for (const k of LUT_KEYS) {
        const o = document.createElement('option');
        o.value = k; o.textContent = LUT_LABELS[k] + (lutSpace(k) === 'log' ? '（Log）' : '');
        lutSel.appendChild(o);
      }
    }
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('rtvp.renderSettings') || 'null'); } catch (e) {}
    writeRenderSettings(saved || PRESETS.draft);
    // 0.8.7: the editor's "成片预览" follows these settings (app.finalQuality: render_profile quality under them)
    window.rtvpHostQuality = () => settingsToQuality(readRenderSettings());
    // 0.8.7: the user's .cube / .3dl files under input/3d_assets, after the built-in looks
    refreshUserLuts().then((keys) => {
      for (const k of keys) {
        if ([...lutSel.options].some(o => o.value === k)) continue;
        const o = document.createElement('option');
        o.value = k; o.textContent = `${lutLabel(k)}（文件）`; o.title = 'input/3d_assets/' + k.slice(5);
        lutSel.appendChild(o);
      }
      if (saved?.lut && keys.includes(saved.lut)) { lutSel.value = saved.lut; refreshRenderSettings(); }
    });
    $('rPreset').onchange = () => { if (PRESETS[$('rPreset').value]) writeRenderSettings(PRESETS[$('rPreset').value]); remember(); };
    for (const id of ['rMethod', 'rSamples', 'rSsaa', 'rMb', 'rDof', 'rFstop', 'rSky', 'rColor', 'rExposure', 'rLut', 'rAo', 'rSoftShadows', 'rSmaa']) {
      $(id).addEventListener('change', () => { refreshRenderSettings(); remember(); });
    }
    function remember() {
      try { localStorage.setItem('rtvp.renderSettings', JSON.stringify(readRenderSettings())); } catch (e) {}
      studio()?.sceneManager?.requestRender?.();  // 成片预览 follows these settings and the editor draws on demand
    }
  }

  // ------------------------------------------------------------------ scene check-up (rt_vp/scene_lint.py)
  const LINT_STYLE = { error: ['错误', 'var(--accent-red)'], warn: ['警告', 'var(--accent-orange)'], info: ['提示', 'var(--text-muted)'] };
  async function runLint() {
    await syncScene();
    const r = await fetch('/rt_3d_vp/scene/lint', { cache: 'no-store' }).then(x => x.json()).catch(e => ({ status: 'error', message: e.message }));
    const c = r.counts || {};
    const sum = r.issues ? `错误 ${c.error || 0} · 警告 ${c.warn || 0} · 提示 ${c.info || 0}` : (r.message || '没有结果');
    $('lintSum').textContent = r.issues && !r.issues.length ? '没有发现问题。' : sum;
    $('lintList').innerHTML = '';
    for (const i of r.issues || []) {
      const [lab, col] = LINT_STYLE[i.level] || [i.level, 'inherit'];
      const d = document.createElement('div');
      d.style.cssText = 'padding:6px 0;border-top:1px solid var(--border-color);font-size:13px';
      d.innerHTML = `<span style="color:${col};font-weight:600">${lab}</span> `;
      d.appendChild(document.createTextNode(i.message));
      if (i.hint) { const h = document.createElement('div'); h.style.cssText = 'color:var(--text-muted);font-size:12px'; h.textContent = '→ ' + i.hint; d.appendChild(h); }
      $('lintList').appendChild(d);
    }
    $('rLint').textContent = r.issues ? (r.issues.length ? `场景体检：${sum}（点开看详情）` : '场景体检：没有发现问题') : '';
    $('rLint').style.color = c.error ? 'var(--accent-red)' : c.warn ? 'var(--accent-orange)' : 'var(--text-secondary)';
    return r;
  }
  async function openLint() {
    const pop = $('popLint');
    if (pop.classList.contains('show')) { pop.classList.remove('show'); return; }
    for (const id of ['popOpen', 'popRender']) $(id).classList.remove('show');
    pop.classList.add('show');
    $('lintSum').textContent = '检查中…';
    await runLint();
  }

  // ------------------------------------------------------------------ render
  const MANY = ['__all__', '__each__'];  // "时间线" (one output for the whole edit) / "每个镜头" (one per camera)
  async function openRender() {
    const pop = $('popRender');
    if (pop.classList.contains('show')) { pop.classList.remove('show'); return; }
    $('popOpen').classList.remove('show'); $('popProj').classList.remove('show');
    await syncScene();
    const r = await fetch('/rt_3d_vp/standalone/shots', { cache: 'no-store' }).then(x => x.json()).catch(() => ({ shots: [] }));
    const sel = $('rShot');
    const prevShot = sel.value;  // reopening the panel keeps the chosen shot (it used to fall back to the first)
    sel.innerHTML = '';
    for (const s of r.shots || []) {
      if (!s.camera) continue;
      const o = document.createElement('option');
      o.value = s.camera; o.textContent = `${s.camera}  (${s.start ?? 0}–${s.end ?? ''})${s.enabled === false ? ' · 已停用' : ''}`;
      o.dataset.start = s.start ?? 0; o.dataset.end = s.end ?? '';
      sel.appendChild(o);
    }
    if (!sel.options.length) { const o = document.createElement('option'); o.textContent = '场景里还没有 Shot Edit 镜头'; o.value = ''; sel.appendChild(o); }
    else {
      for (const [value, text, title] of [
        ['__all__', '时间线 all camera', '按时间线上的镜头排列，全部接成一个输出'],
        ['__each__', '每个镜头 each camera', '每个镜头各自输出一个，不接成整片'],
      ]) { const o = document.createElement('option'); o.value = value; o.textContent = text; o.title = title; sel.appendChild(o); }
    }
    if (prevShot && [...sel.options].some(o => o.value === prevShot)) sel.value = prevShot;
    if (!st.rendering) $('rGo').disabled = !sel.value;  // while rendering it is the stop button
    syncFrameMode(true);
    refreshRenderSettings();  // the open project's renderer decides which options apply
    pop.classList.add('show');
    runLint();  // one-line summary above "开始渲染"
  }

  // 0.8.7 single frames: "整段 / 单帧" next to the shot; 单帧 renders only the listed timeline frames (stills, no MP4)
  function syncFrameMode(prefill) {
    const opt = $('rShot').selectedOptions[0];
    const all = MANY.includes($('rShot').value);
    $('rFrameMode').querySelector('option[value="frames"]').disabled = all;  // these are whole sequences
    if (all) $('rFrameMode').value = 'seq';
    const single = $('rFrameMode').value === 'frames';
    $('rFramesRow').style.display = single ? '' : 'none';
    const a = parseInt(opt?.dataset.start, 10), b = parseInt(opt?.dataset.end, 10) - 1;  // shot end is exclusive
    if (Number.isFinite(a) && Number.isFinite(b)) {
      $('rFrames').placeholder = `${a}–${b}，如 ${a},${Math.floor((a + b) / 2)},${b}`;
      if (prefill && single && !$('rFrames').value.trim()) $('rFrames').value = `${a},${Math.floor((a + b) / 2)},${b}`;
    }
  }

  // long renders (path tracing, all shots) outlive one request: start with `wait`, then poll the job
  async function renderJob(body, range = '') {
    let r = await postJSON('/rt_3d_vp/standalone/render', { ...body, wait: 1 });
    while (r && r.status === 'running') {
      const fr = r.frame != null ? `正在渲染第 ${r.frame} 帧${range}，` : '';
      $('renderResult').textContent = `渲染中…${fr}已用 ${Math.round(r.elapsed_s || 0)} 秒`;
      await new Promise(res => setTimeout(res, 1000));
      r = await fetch('/rt_3d_vp/standalone/render_job?id=' + encodeURIComponent(r.job_id), { cache: 'no-store' }).then(x => x.json());
    }
    if (r && (r.status === 'error' || r.status === 'cancelled')) throw new Error(r.message || '渲染失败');
    return r;
  }

  // "停止渲染": the server closes the headless page; the polling loop above then ends with status cancelled
  async function stopRender() {
    st.stopRequested = true;
    $('rGo').disabled = true; $('rGo').textContent = '正在停止…';
    try { await postJSON('/rt_3d_vp/standalone/render_cancel', {}); } catch (e) { toast('停止渲染失败：' + e.message, true); }
  }

  async function runRender() {
    const shot = $('rShot').value;
    if (!shot || st.rendering) return;
    const passes = [...document.querySelectorAll('#rPasses input:checked')].map(i => i.value);
    const width = parseInt($('rWidth').value, 10) || undefined;
    const quality = settingsToQuality(readRenderSettings());  // null = draft (identical to Shots out)
    const frames = $('rFrameMode').value === 'frames' ? $('rFrames').value.trim() : '';
    if ($('rFrameMode').value === 'frames' && !frames) { toast('单帧：先写帧号，如 0,50,100', true); return; }
    st.rendering = true; st.stopRequested = false;
    $('rGo').textContent = '停止渲染'; $('rGo').disabled = false;
    $('renderResult').textContent = '渲染中…（无头 Chrome，与 ComfyUI Shots out 同一套渲染代码）';
    try {
      await syncScene();
      if (st.stopRequested) throw new Error('已停止');  // stopped before the render started
      const opt = $('rShot').selectedOptions[0];
      const a = parseInt(opt?.dataset.start, 10), b = parseInt(opt?.dataset.end, 10) - 1;  // shot end is exclusive
      const range = frames ? `（单帧 ${frames}）` : (Number.isFinite(a) && Number.isFinite(b) ? `（${a}–${b}）` : '');
      const r = await renderJob({ shot, ...(shot === '__all__' ? { each: false } : {}), passes, width, ...(quality ? { quality } : {}), ...(frames ? { frames } : {}) }, range);
      const miss = (r.missing_assets?.length ? `\n⚠ 缺失素材：${r.missing_assets.join(', ')}` : '')
        + (r.camera_warnings?.length ? `\n⚠ 相机：${r.camera_warnings.map(w => w.message).join('；')}` : '');
      $('renderResult').textContent = `完成：${r.width}×${r.height}，${Object.keys(r.passes || {}).length} 个通道${r.frames ? `，单帧 ${r.frames.join(', ')}` : ''}，${r.render_seconds}s\n${r.out_dir}${r.prompt_zh ? '\n' + r.prompt_zh : ''}${miss}`;
      $('renderResult').style.whiteSpace = 'pre-wrap';
      if (shot === '__all__') $('renderResult').textContent += `\n时间线上 ${r.batch.cuts.length} 个镜头接成了一个（edit.json / edit.edl）`;
      if (shot === '__each__') {
        $('renderResult').textContent = `完成：${r.width}×${r.height}，每个镜头各输出了一个（共 ${r.batch.shots.length} 个），${r.render_seconds}s\n`
          + r.batch.shots.map(x => `${x.camera} → ${x.out_dir}`).join('\n') + miss;
      }
      $('renderResult').textContent += '\n结果已发送到 RT 监视器';
      toast('渲染完成，结果已发送到 RT 监视器', false, 6000);
    } catch (e) {
      if (st.stopRequested) { $('renderResult').textContent = '已停止渲染'; toast('已停止渲染', false, 3000); }
      else { $('renderResult').textContent = '渲染失败：' + e.message; toast('渲染失败：' + e.message, true); }
    } finally {
      st.rendering = false; st.stopRequested = false;
      $('rGo').textContent = '开始渲染'; $('rGo').disabled = !$('rShot').value;
    }
  }

  // ------------------------------------------------------------------ open in ComfyUI (M5)
  async function sendToComfy() {
    const shot = $('rShot').value;
    if (!shot) return;
    const gen = $('cGen').value;
    const prompt = $('cPrompt').value.trim();
    if (gen !== 'none' && !prompt) { toast('生成工作流需要提示词', true); return; }
    const passes = gen === 'none' ? [...document.querySelectorAll('#rPasses input:checked')].map(i => i.value) : ['shader'];
    const quality = settingsToQuality(readRenderSettings());  // the exported Shots out camera gets the same settings
    $('cGo').disabled = true;
    $('comfyResult').textContent = '导出中…';
    try {
      await syncScene();
      const res = await fetch('/rt_3d_vp/standalone/comfy_export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shot, gen, passes, ...(prompt ? { prompt } : {}), ...(quality ? { quality } : {}), send: true }),
      });
      const r = await res.json();
      if (r.status !== 'ok') throw new Error(r.message || res.statusText);
      $('comfyResult').textContent = (r.sent
        ? `已放进 ComfyUI 工作流列表：${r.sent.path}\n在 ComfyUI 左侧“工作流”中打开即可（${r.nodes} 个节点）。`
        : `已导出文件（${r.nodes} 个节点）：${r.file}\n${r.send_error || ''}`);
      toast(r.sent ? '已发送到 ComfyUI：' + r.sent.path : '已导出：' + r.file, !r.sent, 6000);
    } catch (e) {
      $('comfyResult').textContent = '导出失败：' + e.message;
      toast('导出失败：' + e.message, true);
    } finally {
      $('cGo').disabled = false;
    }
  }

  // ------------------------------------------------------------------ RT monitor
  // A new tab of this browser. Claude's built-in browser (UA "Claude/…") turns every new-window request into a
  // navigation of this tab, which would unload the studio: there the monitor opens as a layer over the studio.
  function openMonitor() {
    if (!/\bClaude\//.test(navigator.userAgent)) { window.open('/rt_3d_vp/monitor', '_blank'); return; }
    let ov = $('monitorLayer');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'monitorLayer';
      ov.style.cssText = 'position:fixed;inset:0;z-index:1000;background:#06080d;display:flex;flex-direction:column';
      ov.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:4px 10px;border-bottom:1px solid var(--border-color)">'
        + '<span style="color:var(--text-secondary);font-size:13px">RT 监视器</span><span style="flex:1"></span>'
        + '<button id="monitorClose" title="回到工作室（监视器仍可再次打开）">返回工作室</button></div>'
        + '<iframe src="/rt_3d_vp/monitor" style="flex:1;border:0;width:100%"></iframe>';
      document.body.appendChild(ov);
      $('monitorClose').onclick = () => { ov.style.display = 'none'; };
    }
    ov.style.display = 'flex';
  }

  // ------------------------------------------------------------------ wiring
  window.addEventListener('message', (e) => {
    if (e.source !== iframe.contentWindow) return;
    const t = e.data?.type;
    if (t === 'STUDIO_READY') {
      // a (re)started editor: what the last one handed over is saved before the project goes back in (the editor
      // restarts itself for a project's render profile, app.js reloadPageForRenderProfile)
      st.reloading = false; st.ready = false;
      clearTimeout(st.saveTimer);
      syncScene().then(loadProjectIntoEditor).catch(err => toast('载入项目失败：' + err.message, true));
    } else if (t === 'SCENE_RESTORED_ACK') {
      st.ready = true;
      scheduleStateReport();
    } else if (t === 'SCENE_KEYFRAME_UPDATE' && st.ready && typeof e.data.json === 'string') {
      st.editorHasScene = true;
      scheduleSceneSync(e.data.json);
      scheduleStateReport();
    }
  });

  $('bSave').onclick = () => save();
  $('bSaveAs').onclick = () => { const n = prompt('另存为（项目名称）', (st.project && st.project.name) || 'untitled'); if (n) save(n); };
  $('bNew').onclick = async () => {
    if (!await leaveProject()) return;
    await postJSON('/rt_3d_vp/standalone/project/new', { name: 'untitled' }); await loadProjectIntoEditor();
  };
  $('bOpen').onclick = openList;
  $('bProject').onclick = openProj;
  $('openPick').onclick = openPicked;
  $('pdPick').onclick = pdPick;
  $('pdPath').onkeydown = (e) => { if (e.key === 'Enter') pdGo($('pdPath').value); };
  $('pdNew').onclick = () => pdApply('new');
  $('pdSelect').onclick = () => pdApply('select');
  $('bRender').onclick = openRender;
  $('bMonitor').onclick = openMonitor;
  initRenderSettings();
  $('bComfy').onclick = () => comfyAction();
  $('bComfyStop').onclick = () => comfyAction('stop');
  $('bLint').onclick = openLint;
  $('lintAgain').onclick = runLint;
  $('rLint').onclick = () => { $('popRender').classList.remove('show'); openLint(); };
  $('bTakeover').onclick = takeover;
  pollComfy();
  // front-end libraries fetched at the first start (download_vendor.py): say so on the page when that failed
  (async function checkVendor(n = 0) {
    const v = await fetch('/rt_3d_vp/standalone/info', { cache: 'no-store' }).then(r => r.json()).then(r => r.vendor).catch(() => null);
    if (v && v.state !== 'done' && n < 60) { setTimeout(() => checkVendor(n + 1), 3000); return; }
    if (v?.failed?.length) toast(`前端依赖不完整（${v.failed.join(', ')}）：成片预览、AO、LUT、粒子和高斯泼溅不可用。在插件文件夹运行 python download_vendor.py`
      + (v.net?.length ? `；连不上 npm 时先设置环境变量 ${v.hint}` : ''), true, 20000);
  })();
  $('rGo').onclick = () => (st.rendering ? stopRender() : runRender());
  $('cGo').onclick = sendToComfy;
  $('rShot').onchange = () => { if (!st.rendering) $('rGo').disabled = !$('rShot').value; $('rFrames').value = ''; syncFrameMode(true); };
  $('rFrameMode').onchange = () => syncFrameMode(true);
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
    // Esc closes an open panel (project / 打开 / 渲染…); 新建 / 保存 use the browser's own dialogs, which Esc cancels
    const open = e.key === 'Escape' && document.querySelectorAll('.pop.show');
    if (open && open.length) { e.preventDefault(); e.stopPropagation(); open.forEach(p => p.classList.remove('show')); }
  };
  window.addEventListener('keydown', onKey);
  iframe.addEventListener('load', () => { try { iframe.contentWindow.addEventListener('keydown', onKey); } catch (e) {} });
  window.addEventListener('beforeunload', (e) => { if (st.dirty && !$('autosave').checked) { e.preventDefault(); e.returnValue = ''; } });

  setDirty(false);
  connectWS();
  // S1: /studio?project=<file>.rtvp.json (from a ComfyUI 3D Stage node's "在独立工作室打开") opens that project
  const wantProject = new URLSearchParams(location.search).get('project');
  if (wantProject) {
    const name = wantProject.replace(/\.rtvp\.json$/, '');
    const wantDir = new URLSearchParams(location.search).get('dir');  // 0.9.0: the node's link folder
    postJSON('/rt_3d_vp/standalone/project/open', { name, ...(wantDir ? { dir: wantDir } : {}) })
      .then(() => { toast('已打开项目 ' + wantProject); history.replaceState(null, '', location.pathname); })
      .catch((e) => toast('打不开项目 ' + wantProject + '：' + e.message, true, 8000));
  }
}
