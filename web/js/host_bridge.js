/* RT 3D VP Studio — agent live-bridge glue shared by both hosts (0.8.1).
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 *
 * The 3D editor (web/index.html, `studioApp`) is the same in both hosts and executes agent ops itself
 * (executeAgentLiveCommand). A host only reports the editor's state and the command results to the server
 * (/rt_3d_vp/live_report_state, /rt_3d_vp/live_command_result). These helpers build exactly one payload shape for
 * the ComfyUI host (rt_3d_vp_studio.js: several stages + Shots out nodes + graph ops) and the standalone host
 * (standalone_host.js: one stage, no graph), so rt_ctl.py and the MCP tools see the same thing everywhere.
 */

const postJSON = (url, body) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

/** One stage entry of a live-state report. `fallbackSceneJson`: the saved scene string when the editor is not up. */
export function stageStateEntry(sApp, { nodeId, nodeType = 'RT3DStage', title = '🏛️3D Stage', fallbackSceneJson = null } = {}) {
  let sceneDict = null;
  let colorMap = {};
  if (sApp && typeof sApp.exportSceneJSON === 'function') {
    try { sceneDict = JSON.parse(sApp.exportSceneJSON()); } catch (e) {}
    if (typeof sApp.getAgentColorPassMap === 'function') {
      try { colorMap = sApp.getAgentColorPassMap() || {}; } catch (e) {}
    }
  }
  if (!sceneDict && typeof fallbackSceneJson === 'string' && fallbackSceneJson.startsWith('{')) {
    try { sceneDict = JSON.parse(fallbackSceneJson); } catch (e) {}
  }
  return { node_id: String(nodeId), node_type: nodeType, title, role: 'stage', scene_dict: sceneDict || {}, color_pass_map: colorMap };
}

/** Full live-state report. */
export function liveStatePayload(requestId, activeNodeId, stageEntries, shotsOutEntries = []) {
  return {
    request_id: requestId ?? null,
    active_node_id: activeNodeId != null ? String(activeNodeId) : null,
    nodes: stageEntries,
    shots_out_nodes: shotsOutEntries
  };
}

export function postLiveState(payload) {
  return postJSON('/rt_3d_vp/live_report_state', payload);
}

/** Result of one agent command: the editor's own result plus host-side extras (graph ops, queueing, skips). */
export function liveCommandResultPayload(req, editorResult, { nodeId = null, nodeType = 'RT3DStage', title = '', extraOps = [],
  comfyQueueResult = null, workflow = null } = {}) {
  const r = editorResult || {};
  return {
    request_id: req.request_id,
    status: 'ok',
    node_id: nodeId != null ? String(nodeId) : null,
    node_type: nodeType,
    title,
    role: 'stage',
    applied_ops: [...(r.applied_ops || []), ...extraOps],
    warnings: r.warnings || [],
    scene_dict: r.scene_dict || null,
    color_pass_map: r.color_pass_map || {},
    frame: r.frame ?? 0,
    previews: r.previews || null,
    comfy_queue_result: comfyQueueResult,
    workflow
  };
}

export function postLiveCommandResult(payload) {
  return postJSON('/rt_3d_vp/live_command_result', payload);
}

export function postLiveCommandError(requestId, err) {
  return postJSON('/rt_3d_vp/live_command_result', { request_id: requestId, status: 'error', message: String(err?.message || err) });
}
