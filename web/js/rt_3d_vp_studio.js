/* RT 3D VP Studio v0.7.1 */
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { submitShotsRenderResult } from "./render_transport.js";
import { stageStateEntry, liveStatePayload, postLiveState, liveCommandResultPayload, postLiveCommandResult, postLiveCommandError } from "./host_bridge.js";
import { PRESETS as RS_PRESETS, PRESET_KEYS as RS_PRESET_KEYS, settingsToQuality as rsToQuality,
    qualityToSettings as rsFromQuality, matchPreset as rsMatchPreset, LUT_LABELS as RS_LUT_LABELS,
    lutKeys as rsLutKeys, refreshUserLuts as rsRefreshUserLuts } from "./render_settings.js";
import { lutSpace as rsLutSpace } from "./film_luts.js";
import { attachProjectLink } from "./project_link_client.js";
import { RT_PACK_TAG, rtPackSceneJsonString, rtUnpackSceneJsonString, sanitizeSceneDictInPlace, sanitizeControlPacketLight } from "./scene_codec.js";

/**
 * ComfyUI Extension: Scene Keyframe Studio Embedded Viewport
 * Embeds the full 3D Keyframe Studio viewport directly inside the node panel,
 * with scene_json and target_frame completely hidden from view, perfectly fitting
 * and dynamically resizing with the node panel dimensions, with automatic aspect-ratio sync.
 */
// Universal helper to retrieve a link from app.graph regardless of whether links is a Map (@comfyorg/litegraph) or plain Object/Array
function getGraphLink(graph, linkId) {
    if (!graph || linkId == null) return null;
    if (typeof graph.getLink === "function") {
        try {
            const l = graph.getLink(linkId);
            if (l) return l;
        } catch (e) {}
    }
    if (graph._links) {
        if (typeof graph._links.get === "function") {
            const l = graph._links.get(linkId);
            if (l) return l;
        }
        if (graph._links[linkId]) return graph._links[linkId];
    }
    if (graph.links) {
        if (typeof graph.links.get === "function") {
            const l = graph.links.get(linkId);
            if (l) return l;
        }
        if (graph.links[linkId]) return graph.links[linkId];
    }
    return null;
}

window.__rtSceneCodec = { pack: rtPackSceneJsonString, unpack: rtUnpackSceneJsonString };

// v0.7.2: ComfyUI frontend >= 1.5x keeps widget values in a store keyed by (graph, node id, widget NAME).
// registerWidget() keeps the OLD stored value when a widget with the same name and type is added again,
// so nodes that rebuild their widgets (node.widgets = [] + addWidget) showed stale/default values
// (e.g. stage_edit "Scene" = All Layers after reopening although the config said Layer2).
// Assigning .value right after addWidget writes the intended value into the store (no callback fires).
function rtAddFreshWidget(node, type, name, value, callback, options) {
    const w = node.addWidget(type, name, value, callback, options);
    if (w && type !== "button") {
        try { if (w.value !== value) w.value = value; } catch (e) {}
    }
    return w;
}

function evaluateCurveMath(func, u, cycles, phaseDeg, bias, minVal, maxVal) {
    const angle = u * 2.0 * Math.PI * cycles + (phaseDeg * Math.PI / 180.0);
    const modU = (u * cycles + phaseDeg / 360.0) % 1.0;
    let norm = 0.5 + 0.5 * Math.sin(angle);
    if (func === "cos") norm = 0.5 + 0.5 * Math.cos(angle);
    else if (func === "tan") norm = 0.5 + 0.5 * Math.tanh(Math.tan(angle));
    else if (func === "linear" || func === "sawtooth") norm = modU;
    else if (func === "smoothstep") norm = modU * modU * (3.0 - 2.0 * modU);
    else if (func === "triangle") norm = modU < 0.5 ? 2.0 * modU : 2.0 * (1.0 - modU);
    else if (func === "square") norm = modU < 0.5 ? 1.0 : 0.0;
    else if (func === "bounce") norm = Math.abs(Math.sin(angle));
    else if (func === "ease_in_quad") norm = modU * modU;
    else if (func === "ease_out_quad") norm = 1.0 - Math.pow(1.0 - modU, 2);
    else if (func === "ease_in_out_cubic") norm = modU < 0.5 ? 4.0 * Math.pow(modU, 3) : 1.0 - Math.pow(-2.0 * modU + 2.0, 3) / 2.0;
    else if (func === "noise") {
        const nv = 0.5 * Math.sin(angle) + 0.25 * Math.sin(2.3 * angle + 1.2) + 0.15 * Math.sin(4.7 * angle + 2.8) + 0.1 * Math.sin(8.1 * angle + 0.5);
        norm = Math.max(0.0, Math.min(1.0, 0.5 + 0.5 * nv));
    }
    if (bias !== 1.0 && bias > 0) {
        norm = Math.pow(Math.max(0.0, Math.min(1.0, norm)), bias);
    }
    return minVal + norm * (maxVal - minVal);
}

// 0.8.5: the standalone studio's "打开 ComfyUI" exports its scene as 🏛️3D Stage -> 🎬Shots out into ComfyUI's workflow
// library and opens ComfyUI with ?rtvp_workflow=<path>: open a new blank workflow tab and load that graph into it.
async function rtOpenWorkflowFromUrl() {
    let path = null;
    try { path = new URL(window.location.href).searchParams.get("rtvp_workflow"); } catch (e) { return; }
    if (!path) return;
    try {
        const u = new URL(window.location.href);
        u.searchParams.delete("rtvp_workflow");
        window.history.replaceState(null, "", u.pathname + (u.search || "") + u.hash);
    } catch (e) {}
    try {
        const res = await api.fetchApi(`/userdata/${encodeURIComponent(path)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const wf = await res.json();
        const name = String(path).split("/").pop();
        let blank = false;
        try {
            await app.extensionManager?.command?.execute?.("Comfy.NewBlankWorkflow");
            blank = true;
        } catch (e) {}
        if (blank) await app.loadGraphData(wf, true, true);
        else await app.loadGraphData(wf, true, true, name);
        console.log(`[RT 3D VP] opened ${path} from the standalone studio`);
    } catch (e) {
        console.warn("[RT 3D VP] could not open the workflow from the standalone studio:", path, e);
    }
}

// 0.9.0: the RT editor iframes and the RT Monitor (same origin as ComfyUI) show the language in localStorage
// "rtvp_lang" (web/js/i18n.js; a write fires a storage event there, so they switch live). It comes from the standalone
// studio ("打开 ComfyUI" adds ?rtvp_lang=) and otherwise from ComfyUI's own Language setting (Comfy.Locale): that one is
// followed only when it changes, so a language brought from the studio is kept.
const RT_LANG_KEY = "rtvp_lang", RT_SEEN_KEY = "rtvp_comfy_locale";
const rtLangOf = (loc) => { loc = String(loc || "").toLowerCase(); return loc.startsWith("zh") ? "zh" : loc.startsWith("ja") ? "ja" : "en"; };
function rtStore(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
function rtLoad(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function rtComfyLang() {
    let loc = "";
    try { loc = app.extensionManager?.setting?.get?.("Comfy.Locale") || app.ui?.settings?.getSettingValue?.("Comfy.Locale") || ""; } catch (e) {}
    return loc ? rtLangOf(loc) : null;  // null: settings not loaded yet
}
function rtSyncComfyLocale() {
    const cur = rtComfyLang();
    if (!cur) return;
    const seen = rtLoad(RT_SEEN_KEY);
    if (seen === cur) return;
    rtStore(RT_SEEN_KEY, cur);
    if (seen !== null || !rtLoad(RT_LANG_KEY)) {
        if (rtLoad(RT_LANG_KEY) !== cur) rtStore(RT_LANG_KEY, cur);
    }
}
function rtTakeStudioLang() {
    let u;
    try { u = new URL(window.location.href); } catch (e) { return; }
    const lang = u.searchParams.get("rtvp_lang");
    if (!lang) return;
    u.searchParams.delete("rtvp_lang");
    try { window.history.replaceState(null, "", u.pathname + (u.search || "") + u.hash); } catch (e) {}
    if (!["en", "zh", "ja"].includes(lang)) return;
    rtStore(RT_LANG_KEY, lang);
    const cur = rtComfyLang();
    if (cur) rtStore(RT_SEEN_KEY, cur);  // not a ComfyUI language change: keep the studio's choice
}
rtTakeStudioLang();  // module load: before rtOpenWorkflowFromUrl rewrites the URL

app.registerExtension({
    name: "ComfyUI.RT3DVPStudio",
    async afterConfigureGraph() {
        if (!window.__rtvpOpenedFromUrl) {
            window.__rtvpOpenedFromUrl = true;
            setTimeout(() => rtOpenWorkflowFromUrl(), 300);
        }
    },
    async setup() {
        rtTakeStudioLang();
        rtSyncComfyLocale();
        setInterval(rtSyncComfyLocale, 2000);  // shortcut: polls the setting; use a settings change hook if ComfyUI offers a stable one
        // fallback when no graph-configured event comes (first start with an empty canvas)
        setTimeout(() => {
            if (!window.__rtvpOpenedFromUrl) {
                window.__rtvpOpenedFromUrl = true;
                rtOpenWorkflowFromUrl();
            }
        }, 2500);
        if (!window.__rtGlobalEscapeCancelInstalled) {
            window.__rtGlobalEscapeCancelInstalled = true;
            window.addEventListener("keydown", (e) => {
                if (e.key === "Escape") {
                    let cancelled = false;
                    const allNodes = app.graph?._nodes || [];
                    for (const n of allNodes) {
                        if (n && (n.type === "RTCameraControl" || n.type === "CameraControl") && n._ccState?._isPickingTarget) {
                            if (typeof n.onStageTargetPickCancelled === "function") {
                                n.onStageTargetPickCancelled();
                                cancelled = true;
                            }
                        }
                    }
                    const iframes = document.querySelectorAll('iframe[id^="keyframe-studio-iframe-"]');
                    iframes.forEach(ifr => {
                        try {
                            ifr.contentWindow?.postMessage({ type: "ESCAPE_CANCEL_ALL" }, "*");
                        } catch (err) {}
                    });
                    if (cancelled) {
                        e.preventDefault();
                        e.stopPropagation();
                    }
                }
            }, true);
            window.addEventListener("pointerdown", (e) => {
                if (e.target && e.target.closest && (e.target.closest(".rt-cc-target-btn") || e.target.closest("iframe[id^=\"keyframe-studio-iframe-\"]"))) {
                    return;
                }
                const allNodes = app.graph?._nodes || [];
                let anyPicking = false;
                for (const n of allNodes) {
                    if (n && (n.type === "RTCameraControl" || n.type === "CameraControl") && n._ccState?._isPickingTarget) {
                        if (typeof n.onStageTargetPickCancelled === "function") {
                            n.onStageTargetPickCancelled();
                            anyPicking = true;
                        }
                    }
                }
                if (anyPicking) {
                    const iframes = document.querySelectorAll('iframe[id^="keyframe-studio-iframe-"]');
                    iframes.forEach(ifr => {
                        try {
                            ifr.contentWindow?.postMessage({ type: "CANCEL_PICK_TARGET" }, "*");
                        } catch (err) {}
                    });
                }
            }, true);
        }
        // Ensure LiteGraph.isValidConnection strictly prevents RT_CAMERA_CONTROL / CAMERA_CONTROL from connecting to model_3d_in or wildcard '*'
        if (window.LiteGraph && !window.LiteGraph.__rtCameraControlTypeGuardInstalled) {
            window.LiteGraph.__rtCameraControlTypeGuardInstalled = true;
            const origIsValid = window.LiteGraph.isValidConnection;
            window.LiteGraph.isValidConnection = function (typeA, typeB) {
                if (window.__rtAllowInternalPortRebind) return true;
                const a = String(typeA || "").trim().toUpperCase();
                const b = String(typeB || "").trim().toUpperCase();
                if (a === "*" || b === "*") {
                    return true;
                }
                const isACamCtrl = (a === "RT_CAMERA_CONTROL" || a === "CAMERA_CONTROL");
                const isBCamCtrl = (b === "RT_CAMERA_CONTROL" || b === "CAMERA_CONTROL");
                if (isACamCtrl || isBCamCtrl) {
                    return isACamCtrl && isBCamCtrl;
                }
                if (a.includes("SCENE_DATA") && b.includes("SCENE_DATA")) {
                    return true;
                }
                // Allow SCENE_DATA and any 3D model output to connect to stage_in*, while blocking TIME_DATA / CAMERA_DATA / IMAGE / MASK
                if (b.includes("MODEL_3D") || b.includes("FILE_3D") || a.includes("FILE_3D") || (b.includes("SCENE_DATA") && !["TIME_DATA", "CAMERA_DATA", "CAMERA_MATRICES", "ACTING_DATA", "IMAGE", "MASK", "LATENT", "MODEL", "CLIP", "VAE", "CONDITIONING"].includes(a))) {
                    if (["TIME_DATA", "CAMERA_DATA", "CAMERA_MATRICES", "ACTING_DATA", "IMAGE", "MASK", "LATENT", "MODEL", "CLIP", "VAE", "CONDITIONING"].includes(a)) {
                        return false;
                    }
                    return true;
                }
                return origIsValid ? origIsValid.apply(this, arguments) : true;
            };
        }

        // Listen for backend RTShotsOut WebGL offscreen render requests so Shots out renders 100% via Three.js PBR WebGL Engine
        if (api && !window.__rtAudioCurveBridgeInstalled) {
            window.__rtAudioCurveBridgeInstalled = true;
            api.addEventListener("RT_AUDIO_CURVE_UPDATED", (ev) => {
                const detail = ev?.detail;
                if (!detail) return;
                const allNodes = app.graph?._nodes || [];
                for (const n of allNodes) {
                    if (!n || (n.type !== "RTAudioCurve" && n.type !== "AudioCurve")) continue;
                    if (!detail.node_id || String(n.id) === String(detail.node_id)) {
                        if (typeof n.onBackendAudioCurveUpdated === "function") {
                            n.onBackendAudioCurveUpdated(detail);
                        }
                    }
                }
            });
        }

        if (api && !window.__rtShotsOutWebGLBridgeInstalled) {
            window.__rtShotsOutWebGLBridgeInstalled = true;
            api.addEventListener("RT_SHOTS_OUT_RENDER_REQUEST", async (ev) => {
                const req = ev?.detail;
                if (!req || !req.request_id) return;
                let targetStudioApp = null;
                try {
                    const allNodes = app.graph?._nodes || [];
                    const findUpstreamStageApp = (startNode) => {
                        let cur = startNode;
                        const seen = new Set();
                        while (cur && !seen.has(cur.id)) {
                            seen.add(cur.id);
                            if (cur.mode === 2) return null;
                            if (cur.mode !== 4 && ["RT3DStage", "Spark3DStage"].includes(cur.type)) {
                                const ifr = cur._studioIframe || document.getElementById(`keyframe-studio-iframe-${cur.id}`);
                                const sApp = ifr?.contentWindow?.studioApp;
                                if (sApp && typeof sApp.renderShotsOutPassesOffscreen === "function") {
                                    return sApp;
                                }
                            }
                            if (cur.type === "PassThrough" || cur.type === "RTPassThrough") {
                                const ptInp = (cur.inputs || []).find(inp => inp && inp.link != null);
                                if (!ptInp) break;
                                const lk = getGraphLink(app.graph, ptInp.link);
                                cur = lk ? app.graph.getNodeById(lk.origin_id) : null;
                                continue;
                            }
                            if (cur.type === "SelectCase" || cur.type === "RTSelectCase") {
                                let selIdx = 0;
                                const idxInp = (cur.inputs || []).find(i => i && i.name === "index");
                                if (idxInp && idxInp.link != null) {
                                    const idxLk = getGraphLink(app.graph, idxInp.link);
                                    const idxOrigin = idxLk ? app.graph.getNodeById(idxLk.origin_id) : null;
                                    if (idxOrigin) {
                                        if (idxOrigin.properties && typeof idxOrigin.properties.activeIndex === "number" && idxOrigin.properties.activeIndex >= 0) {
                                            selIdx = idxOrigin.properties.activeIndex;
                                        } else {
                                            const wAct = idxOrigin.widgets?.find(w => w && (w.name === "active_index" || w.name === "value"));
                                            if (wAct && typeof wAct.value === "number" && wAct.value >= 0) selIdx = Math.floor(wAct.value);
                                        }
                                    }
                                } else {
                                    const scW = cur.widgets?.find(w => w && w.name === "select_case");
                                    if (scW && scW.value != null) {
                                        const pIdx = parseInt(String(scW.value).split(":")[0].trim(), 10);
                                        if (!isNaN(pIdx) && pIdx >= 0) selIdx = pIdx;
                                    }
                                }
                                const scInp = (cur.inputs || []).find(i => i && i.name === `input_${selIdx}` && i.link != null)
                                           || (cur.inputs || []).find(i => i && i.name && i.name.startsWith("input_") && i.link != null);
                                if (!scInp) break;
                                const lk = getGraphLink(app.graph, scInp.link);
                                cur = lk ? app.graph.getNodeById(lk.origin_id) : null;
                                continue;
                            }
                            const stInp = (cur.inputs || []).find(inp => inp && (inp.name === "stage_in" || inp.name.startsWith("stage_in_")) && inp.link != null);
                            if (!stInp) break;
                            const lk = getGraphLink(app.graph, stInp.link);
                            cur = lk ? app.graph.getNodeById(lk.origin_id) : null;
                        }
                        return null;
                    };

                    const shotsOutNodes = allNodes.filter(n => n && (n.type === "RTShotsOut" || n.type === "ShotsOut"));
                    shotsOutNodes.sort((a, b) => (String(a.id) === String(app.runningNodeId) ? -1 : (String(b.id) === String(app.runningNodeId) ? 1 : 0)));
                    let matchedSoNode = null;
                    for (const soNode of shotsOutNodes) {
                        const found = findUpstreamStageApp(soNode);
                        if (found) {
                            targetStudioApp = found;
                            matchedSoNode = soNode;
                            break;
                        }
                    }
                    if (matchedSoNode) {
                        if (matchedSoNode._shotsState && typeof matchedSoNode._shotsState.high_quality === "boolean") {
                            req.high_quality = matchedSoNode._shotsState.high_quality;
                            if (req.high_quality) {
                                req.render_width = req.width;
                                req.render_height = req.height;
                            } else {
                                const rw = Math.min(req.width || 640, 640);
                                req.render_width = rw;
                                req.render_height = Math.max(64, Math.round(rw * ((req.height || 360) / Math.max(1, req.width || 640))));
                            }
                        }
                        if (Array.isArray(matchedSoNode.outputs) && Array.isArray(req.groups)) {
                            const isOutSlotLinked = (sIdx) => {
                                const out = matchedSoNode.outputs[sIdx];
                                if (!out) return false;
                                if (Array.isArray(out.links) && out.links.length > 0) return true;
                                if (typeof out.link === "number" && out.link >= 0) return true;
                                return false;
                            };
                            let anySlotLinkedOnNode = false;
                            for (let s = 0; s < matchedSoNode.outputs.length; s++) {
                                if (isOutSlotLinked(s)) {
                                    anySlotLinkedOnNode = true;
                                    break;
                                }
                            }
                            if (anySlotLinkedOnNode) {
                                let slotCursor = 2;
                                for (let gIdx = 0; gIdx < req.groups.length; gIdx++) {
                                    const g = req.groups[gIdx];
                                    if (!g || typeof g !== "object") continue;
                                    g.frame_linked = isOutSlotLinked(slotCursor++);
                                    const pLen = Array.isArray(g.passes) ? g.passes.length : 1;
                                    const pSpans = Array.isArray(g.pass_slot_spans) ? g.pass_slot_spans : [];
                                    const pLinked = [];
                                    for (let pi = 0; pi < pLen; pi++) {
                                        let l = false;
                                        const span = Math.max(1, parseInt(pSpans[pi], 10) || 1);
                                        for (let k = 0; k < span; k++) l = isOutSlotLinked(slotCursor++) || l;
                                        pLinked.push(l);
                                    }
                                    g.pass_linked = pLinked;
                                }
                            }
                        }
                    }
                    if (!targetStudioApp) {
                        for (const n of allNodes) {
                            if (n && ["RT3DStage", "Spark3DStage"].includes(n.type)) {
                                const ifr = n._studioIframe || document.getElementById(`keyframe-studio-iframe-${n.id}`);
                                const sApp = ifr?.contentWindow?.studioApp;
                                if (sApp && typeof sApp.renderShotsOutPassesOffscreen === "function") {
                                    targetStudioApp = sApp;
                                    break;
                                }
                            }
                        }
                    }

                    if (targetStudioApp) {
                        const outputs = await targetStudioApp.renderShotsOutPassesOffscreen(req);
                        // v0.7.1: binary multipart transport + probe/encodings metadata
                        await submitShotsRenderResult(req.request_id, outputs, { renderer: "browser" });
                        return;
                    }
                } catch (err) {
                    console.warn("[RT 3D VP Studio] WebGL offscreen render fallback:", err);
                }
                try {
                    await fetch("/rt_3d_vp/submit_shots_render", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            request_id: req.request_id,
                            status: "fallback",
                            outputs: []
                        })
                    });
                } catch (e) {}
            });
        }

        // Hide search filter box in LiteGraph.ContextMenu so Curves `function` and other combo menus have no search box
        if (!document.getElementById("rt-hide-contextmenu-filter-css")) {
            const st = document.createElement("style");
            st.id = "rt-hide-contextmenu-filter-css";
            st.textContent = `
                .litecontextmenu .comfy-context-menu-filter {
                    display: none !important;
                }
            `;
            document.head.appendChild(st);
        }
        // v0.7.1: the Storage.prototype.setItem patch was removed — workflows are saved compactly ($rtpack) by onSerialize,
        // and legacy property copies (spark_scene_data) are migrated in onConfigure.

        try {

        if (api && !window.__rtClaudeLiveBridgeInstalled) {
            window.__rtClaudeLiveBridgeInstalled = true;

            const collectAllLiveStageNodes = (reqId = null, preferredNodeId = null) => {
                const allNodes = app.graph?._nodes || [];
                const stageNodesPayload = [];
                const shotsOutPayload = [];
                let activeId = preferredNodeId || window._activeSparkStudioNodeId || null;

                for (const n of allNodes) {
                    if (!n) continue;
                    if (["RT3DStage", "Spark3DStage"].includes(n.type)) {
                        const ifr = n._studioIframe || document.getElementById(`keyframe-studio-iframe-${n.id}`);
                        if (!activeId) activeId = String(n.id);
                        // shared with the standalone host (host_bridge.js); the node's saved scene when the editor is not up
                        stageNodesPayload.push(stageStateEntry(ifr?.contentWindow?.studioApp, {
                            nodeId: n.id, nodeType: n.type, title: n.title || "🏛️3D Stage",
                            fallbackSceneJson: n._savedSceneData || rtUnpackSceneJsonString(n.widgets?.find(w => w.name === "scene_json")?.value)
                        }));
                    } else if (["RTShotsOut", "ShotsOut"].includes(n.type)) {
                        shotsOutPayload.push({
                            node_id: String(n.id),
                            title: n.title || "🎬Shots out",
                            target_model: n._shotsState?.target_model || "wan2.1",
                            high_quality: !!n._shotsState?.high_quality,
                            available_cameras: n._shotsState?.available_cameras || [],
                            groups: n._shotsState?.groups || []
                        });
                    }
                }
                return liveStatePayload(reqId, activeId || null, stageNodesPayload, shotsOutPayload);
            };

            let _reportTimer = null;
            window.__rtScheduleLiveStateReport = (focusedNodeId = null) => {
                if (focusedNodeId != null) {
                    window._activeSparkStudioNodeId = focusedNodeId;
                }
                if (_reportTimer) clearTimeout(_reportTimer);
                _reportTimer = setTimeout(() => {
                    _reportTimer = null;
                    try {
                        postLiveState(collectAllLiveStageNodes(null, window._activeSparkStudioNodeId)).catch(() => {});
                    } catch (e) {}
                }, 300);
            };

            api.addEventListener("RT_LIVE_BRIDGE_REQUEST_STATE", async (ev) => {
                const req = ev?.detail || {};
                try {
                    await postLiveState(collectAllLiveStageNodes(req.request_id || null, req.node_id || null));
                } catch (e) {}
            });

            api.addEventListener("RT_LIVE_BRIDGE_COMMAND", async (ev) => {
                const req = ev?.detail;
                if (!req || !req.request_id) return;
                try {
                    const allNodes = app.graph?._nodes || [];
                    const stageNodes = allNodes.filter(n => n && ["RT3DStage", "Spark3DStage"].includes(n.type));
                    const targetIdStr = req.node_id ? String(req.node_id) : (window._activeSparkStudioNodeId ? String(window._activeSparkStudioNodeId) : null);
                    let targetNode = targetIdStr
                        ? stageNodes.find(n => String(n.id) === targetIdStr)
                        : stageNodes[0];
                    if (!targetNode && stageNodes.length > 0) {
                        targetNode = stageNodes[0];
                    }

                    const opsList = Array.isArray(req.ops) ? req.ops : [req];
                    const appliedExtraOps = [];

                    // 1. Execute any stage / camera / curve / shot / preview ops on targetNode's studioApp
                    let appExecResult = null;
                    if (targetNode) {
                        const ifr = targetNode._studioIframe || document.getElementById(`keyframe-studio-iframe-${targetNode.id}`);
                        const sApp = ifr?.contentWindow?.studioApp;
                        if (sApp && typeof sApp.executeAgentLiveCommand === "function") {
                            appExecResult = await sApp.executeAgentLiveCommand(req);
                            if (appExecResult && appExecResult.scene_dict) {
                                const jsonStr = JSON.stringify(appExecResult.scene_dict);
                                targetNode._savedSceneData = jsonStr;
                                const jsonWidget = targetNode.widgets?.find(w => w.name === "scene_json");
                                if (jsonWidget) jsonWidget.value = jsonStr;
                                for (const downNode of allNodes) {
                                    if (!downNode || downNode === targetNode) continue;
                                    if (typeof downNode.syncFromStageIn === "function") downNode.syncFromStageIn();
                                    if (typeof downNode.syncConnectedSceneInput === "function") downNode.syncConnectedSceneInput(true);
                                    if (typeof downNode.syncShotsFromStageIn === "function") downNode.syncShotsFromStageIn(true);
                                }
                            }
                        }
                    }

                    // 2. Check for configure_shots_out operations
                    for (const op of opsList) {
                        if (!op || typeof op !== "object") continue;
                        const act = String(op.action || op.op || "").trim().toLowerCase();
                        if (act === "configure_shots_out" || act === "set_shots_out") {
                            const soNodes = allNodes.filter(n => n && ["RTShotsOut", "ShotsOut"].includes(n.type));
                            for (const soNode of soNodes) {
                                if (!op.shots_out_node_id || String(soNode.id) === String(op.shots_out_node_id)) {
                                    if (typeof soNode.applyAgentShotsOutConfig === "function") {
                                        soNode.applyAgentShotsOutConfig(op);
                                        appliedExtraOps.push({ action: "configure_shots_out", node_id: String(soNode.id) });
                                    }
                                }
                            }
                        }
                    }

                    // 2b. [agent patch] Graph-level ops: add_graph_node / connect_graph_nodes / list_graph_nodes
                    {
                        window.__rtAgentGraphAliases = window.__rtAgentGraphAliases || {};
                        const aliases = window.__rtAgentGraphAliases;
                        const resolveGraphNode = (ref) => {
                            if (ref == null) return null;
                            const r = String(ref);
                            if (r === "stage" || r === "$stage") return targetNode || null;
                            if (aliases[r] != null) {
                                const n = app.graph?.getNodeById(aliases[r]);
                                if (n) return n;
                            }
                            const byId = app.graph?.getNodeById(isNaN(Number(r)) ? r : Number(r));
                            if (byId) return byId;
                            return (app.graph?._nodes || []).find(n => n && (n.title === r)) || null;
                        };
                        const slotIndex = (list, key) => {
                            if (!Array.isArray(list)) return -1;
                            if (typeof key === "number") return key < list.length ? key : -1;
                            return list.findIndex(it => it && (it.name === key || it.label === key || it.localized_name === key));
                        };
                        const setWidgets = (node, widgets) => {
                            if (!widgets || typeof widgets !== "object") return [];
                            const done = [];
                            for (const [k, v] of Object.entries(widgets)) {
                                const w = node.widgets?.find(x => x && x.name === k);
                                if (!w) continue;
                                w.value = v;
                                try { w.callback?.(v, app.canvas, node); } catch (e) {}
                                done.push(k);
                            }
                            return done;
                        };
                        for (const op of opsList) {
                            if (!op || typeof op !== "object") continue;
                            const act = String(op.action || op.op || "").trim().toLowerCase();
                            if (act === "add_graph_node") {
                                let gNode = op.alias ? resolveGraphNode(op.alias) : null;
                                const reused = !!gNode;
                                if (!gNode) {
                                    gNode = (window.LiteGraph || globalThis.LiteGraph)?.createNode(op.type || op.node_type);
                                    if (!gNode) { appliedExtraOps.push({ action: act, error: `unknown node type ${op.type}` }); continue; }
                                    if (op.title) gNode.title = String(op.title);
                                    app.graph.add(gNode);
                                }
                                if (Array.isArray(op.pos) && op.pos.length >= 2) gNode.pos = [Number(op.pos[0]) || 0, Number(op.pos[1]) || 0];
                                if (op.alias) aliases[String(op.alias)] = gNode.id;
                                const setW = setWidgets(gNode, op.widgets);
                                if (op.cc_config && typeof gNode._restoreCCFromWidgets === "function") {
                                    let cur = {};
                                    try { cur = JSON.parse(gNode.properties?.["cc_config_json"] || "{}"); } catch (e) {}
                                    const merged = { ...cur, ...op.cc_config };
                                    gNode._restoreCCFromWidgets({ properties: { cc_config_json: JSON.stringify(merged) } });
                                    try { gNode.onConnectionsChange?.(); } catch (e) {}
                                }
                                appliedExtraOps.push({ action: act, node_id: String(gNode.id), type: gNode.type, alias: op.alias || null, reused, widgets_set: setW,
                                    inputs: (gNode.inputs || []).map(i => i?.name), outputs: (gNode.outputs || []).map(o => o?.name) });
                            } else if (act === "connect_graph_nodes" || act === "connect_graph") {
                                const fromN = resolveGraphNode(op.from), toN = resolveGraphNode(op.to);
                                if (!fromN || !toN) { appliedExtraOps.push({ action: act, error: "node not found", from: op.from, to: op.to }); continue; }
                                const oIdx = slotIndex(fromN.outputs, op.from_output ?? 0);
                                let iIdx = slotIndex(toN.inputs, op.to_input);
                                if (iIdx === -1 && op.create_input && typeof toN.addInput === "function") {
                                    toN.addInput(String(op.to_input), op.input_type || fromN.outputs?.[oIdx]?.type || "*");
                                    iIdx = slotIndex(toN.inputs, op.to_input);
                                }
                                if (oIdx === -1 || iIdx === -1) {
                                    appliedExtraOps.push({ action: act, error: "slot not found", from_output: op.from_output, to_input: op.to_input,
                                        outputs: (fromN.outputs || []).map(o => o?.name), inputs: (toN.inputs || []).map(i => i?.name) });
                                    continue;
                                }
                                const link = fromN.connect(oIdx, toN, iIdx);
                                appliedExtraOps.push({ action: act, ok: !!link, from: String(fromN.id), to: String(toN.id), to_input: toN.inputs?.[iIdx]?.name });
                            } else if (act === "focus_node" || act === "show_node") {
                                // v0.7.6: show one node on its own in the ComfyUI canvas — 100% zoom, centred, selected
                                const ref = String(op.node ?? op.node_id ?? op.target ?? op.title ?? op.type ?? "").trim();
                                const all = app.graph?._nodes || [];
                                const norm = (t) => String(t || "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
                                let n = ref ? resolveGraphNode(ref) : (targetNode || null);
                                if (!n && ref) {
                                    const want = norm(ref);
                                    n = all.find(x => x && norm(x.title) === want) || all.find(x => x && norm(x.type) === want)
                                     || all.find(x => x && norm(x.title).includes(want)) || all.find(x => x && norm(x.type).includes(want)) || null;
                                }
                                if (!n) {
                                    appliedExtraOps.push({ action: act, skipped: true, reason: `node "${ref}" not found`,
                                        nodes: all.filter(Boolean).map(x => ({ id: String(x.id), type: x.type, title: x.title })) });
                                } else {
                                    const c = app.canvas;
                                    // default: 100% zoom; fit:true (opt-in) scales the node to fill the visible canvas
                                    const fit = !!op.fit;
                                    let zoom = Math.max(0.1, Math.min(4, parseFloat(op.zoom ?? 1) || 1));
                                    if (fit && n.size) {
                                        const el = c?.canvas;
                                        const vw = (el?.clientWidth || window.innerWidth) - 2 * 48 - 56;   // margins + left sidebar
                                        const vh = (el?.clientHeight || window.innerHeight) - 2 * 40 - 56; // margins + top menu
                                        const titleH = (window.LiteGraph || globalThis.LiteGraph)?.NODE_TITLE_HEIGHT || 30;
                                        zoom = Math.max(0.1, Math.min(4, Math.min(vw / Math.max(1, n.size[0]), vh / Math.max(1, n.size[1] + titleH))));
                                    }
                                    try {
                                        if (c?.ds) c.ds.scale = zoom;
                                        if (typeof c?.centerOnNode === "function") c.centerOnNode(n);
                                        if (typeof c?.selectNode === "function") c.selectNode(n, false);
                                        c?.setDirty?.(true, true);
                                    } catch (e) {}
                                    try { window.focus(); } catch (e) {}
                                    appliedExtraOps.push({ action: act, node_id: String(n.id), type: n.type, title: n.title, zoom: Math.round(zoom * 1000) / 1000, mode: fit ? "fit" : "zoom",
                                        size: Array.isArray(n.size) || n.size ? [Math.round(n.size[0]), Math.round(n.size[1])] : null });
                                }
                            } else if (act === "list_graph_nodes") {
                                const want = Array.isArray(op.types) ? op.types : null;
                                appliedExtraOps.push({ action: act, nodes: (app.graph?._nodes || []).filter(n => n && (!want || want.includes(n.type))).map(n => ({
                                    id: String(n.id), type: n.type, title: n.title,
                                    inputs: (n.inputs || []).map(i => ({ name: i?.name, link: i?.link ?? null })),
                                    outputs: (n.outputs || []).map(o => ({ name: o?.name, links: o?.links || [] })),
                                    widgets: Object.fromEntries((n.widgets || []).filter(w => w && w.name && typeof w.value !== "object" && String(w.value).length < 400).map(w => [w.name, w.value]))
                                })), aliases: { ...aliases } });
                            }
                        }
                        app.graph?.setDirtyCanvas?.(true, true);
                    }

                    // 3. Check if workflow queue execution was requested
                    let comfyQueueResult = null;
                    const wantsQueue = !!req.queue_workflow || opsList.some(op => {
                        const act = String(op?.action || op?.op || "").trim().toLowerCase();
                        return act === "queue_comfy_workflow" || act === "run_workflow" || act === "queue_prompt";
                    });
                    if (wantsQueue && typeof app.queuePrompt === "function") {
                        await new Promise(r => setTimeout(r, 80));
                        await app.queuePrompt(0, 1);
                        comfyQueueResult = { queued: true, timestamp: Date.now() };
                        appliedExtraOps.push({ action: "queue_comfy_workflow", queued: true });
                    }

                    await postLiveCommandResult(liveCommandResultPayload(req, appExecResult, {
                        nodeId: targetNode ? targetNode.id : null,
                        nodeType: targetNode ? targetNode.type : "RT3DStage",
                        title: targetNode ? (targetNode.title || "🏛️3D Stage") : "",
                        extraOps: appliedExtraOps,
                        comfyQueueResult,
                        // v0.7.5: previews are filed under this workflow's own RT Monitor folder
                        workflow: (typeof window.rtCurrentWorkflow === "function" ? window.rtCurrentWorkflow() : null)
                    }));
                } catch (err) {
                    try { await postLiveCommandError(req.request_id, err); } catch (e2) {}
                }
            });
        }

            api.addEventListener("rt_3d_vp_camera_solver_updated", (ev) => {
                const detail = ev?.detail;
                if (!detail || !app.graph?._nodes) return;
                const targetId = String(detail.node_id || "");
                let pcChanged = false;
                let deltasChanged = false;
                for (const n of app.graph._nodes) {
                    if (n && (n.type === "RTCameraSolver" || n.type === "VideoCameraSolver")) {
                        if (!targetId || String(n.id) === targetId) {
                            // v0.7.1: VGGT results — deltas drive Camera Control / Stage, point cloud feeds 3D Stage
                            n.properties = n.properties || {};
                            if (detail.vggt_deltas && typeof detail.vggt_deltas === "object") {
                                // v0.7.5: a cached (unchanged) solve must not re-sync the downstream Stage
                                deltasChanged = deltasChanged || JSON.stringify(n.properties.rt_vggt_deltas || null) !== JSON.stringify(detail.vggt_deltas);
                                n._vggtDeltas = detail.vggt_deltas;
                                n.properties.rt_vggt_deltas = detail.vggt_deltas;
                            }
                            if (detail.point_cloud_file !== undefined) {
                                pcChanged = pcChanged || n.properties.rt_point_cloud_file !== detail.point_cloud_file;
                                n._rtPointCloudFile = detail.point_cloud_file || null;
                                n.properties.rt_point_cloud_file = detail.point_cloud_file || null;
                            }
                            n.onBackendCameraSolverUpdated?.(detail);
                        }
                    }
                }
                if (pcChanged || deltasChanged) {
                    for (const st of app.graph._nodes) {
                        if (st && typeof st.syncConnectedSceneInput === "function") {
                            try { st.syncConnectedSceneInput(true); } catch (e) {}
                        }
                    }
                }
            });
        } catch (e) {}
    },
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        const evaluateUpstreamCurveInput = (originNode, totalFrames = 120) => {
            originNode = unwrapUpstreamStageNode(originNode) || originNode;
            if (!originNode) return null;
            const tfBase = totalFrames || 120;
            if (originNode.type === "RTAudioCurve" || originNode.type === "AudioCurve") {
                if (typeof originNode.getEvaluatedCurvePacket === "function") {
                    return originNode.getEvaluatedCurvePacket(tfBase);
                }
            }
            if (originNode.type === "RTCurves" || originNode.type === "Curves" || originNode.type === "SparkCurves" || originNode.type === "Curvrs") {
                const getWVal = (name, fallback) => {
                    const w = originNode.widgets?.find(item => item.name === name);
                    return w ? w.value : fallback;
                };
                const func = getWVal("function", "cos");
                const startFrame = parseInt(getWVal("start_frame", 0), 10);
                const endFrame = parseInt(getWVal("end_frame", 120), 10);
                const step = Math.max(1, parseInt(getWVal("step", 1), 10));
                const minVal = parseFloat(getWVal("min_value", -1.0));
                const maxVal = parseFloat(getWVal("max_value", 1.0));
                const cycles = parseFloat(getWVal("cycles", 1.0));
                const phase = parseFloat(getWVal("phase", 0.0));
                const bias = parseFloat(getWVal("bias", 1.0));
                const outsideBehavior = getWVal("outside_behavior", "clamp");
                const span = Math.max(1, endFrame - startFrame);
                const tf = Math.max(tfBase, endFrame);
                const values = [];
                const keyframes = [];
                for (let f = 0; f <= tf; f++) {
                    let u;
                    if (f >= startFrame && f <= endFrame) {
                        u = (f - startFrame) / span;
                    } else if (outsideBehavior === "constant_min") {
                        values.push(minVal);
                        continue;
                    } else if (outsideBehavior === "constant_zero") {
                        values.push(0.0);
                        continue;
                    } else if (outsideBehavior === "loop") {
                        u = ((f - startFrame) % span) / span;
                        if (u < 0) u += 1.0;
                    } else if (outsideBehavior === "pingpong") {
                        const period = 2 * span;
                        let rem = (f - startFrame) % period;
                        if (rem < 0) rem += period;
                        u = rem < span ? rem / span : (2 * span - rem) / span;
                    } else {
                        u = f < startFrame ? 0.0 : 1.0;
                    }
                    const val = parseFloat(evaluateCurveMath(func, u, cycles, phase, bias, minVal, maxVal).toFixed(4));
                    values.push(val);
                    if (f % step === 0 || f === startFrame || f === endFrame || f === tf) {
                        keyframes.push({ frame: f, value: val, interpolation: "smooth" });
                    }
                }
                return { type: "curve", values, keyframes, step, minVal, maxVal };
            }
            if (originNode.widgets && originNode.widgets.length > 0) {
                const val = originNode.widgets[0].value;
                if (typeof val === "number") {
                    return {
                        type: "constant",
                        values: new Array(tfBase + 1).fill(val),
                        keyframes: [
                            { frame: 0, value: val, interpolation: "smooth" },
                            { frame: tfBase, value: val, interpolation: "smooth" }
                        ],
                        step: 1
                    };
                }
                if (typeof val === "string") {
                    try {
                        const parsed = JSON.parse(val);
                        if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "number") {
                            return { type: "array", values: parsed, step: 1 };
                        }
                    } catch (e) {}
                }
            }
            return null;
        };

        const evaluateUpstreamCameraControlNodePacket = (controlNode, totalFrames = 120, upstreamObjects = null, portName = null, onHookCallback = null) => {
            if (!controlNode) return null;
            const state = controlNode._ccState || (() => {
                const rawCfg = controlNode.properties?.["cc_config_json"]
                            || controlNode.widgets?.find(w => w.name === "cc_config_json")?.value;
                if (rawCfg && typeof rawCfg === "string" && rawCfg.trim()) {
                    try { return JSON.parse(rawCfg); } catch (e) {}
                }
                return {};
            })();
            const getW = (name, fb) => {
                const w = controlNode.widgets?.find(item => item.name === name);
                return w && w.value !== undefined ? w.value : fb;
            };
            const startF = Math.max(0, parseInt(state.start !== undefined ? state.start : getW("start", 0), 10) || 0);
            const endF = Math.max(startF + 1, parseInt(state.end !== undefined ? state.end : getW("end", 120), 10) || 120);
            const valueOverride = !!state.value_override;
            const motionScript = String(state.motion_script || getW("motion_script", "reset") || "reset").split(/[\s(（]/)[0].trim() || "reset";
            const motionOverride = !!state.motion_override;
            const strength = parseFloat(state.strength !== undefined ? state.strength : getW("strength", 1.0)) || 1.0;
            const speed = parseFloat(state.speed !== undefined ? state.speed : getW("speed", 1.0)) || 1.0;
            const rawTarget = state.target || { id: "", name: "target", pos: [0, 1.22, 0] };
            const targetId = String(rawTarget.id || state.target_id || "").trim();
            const targetName = String(rawTarget.name || state.target_name || "target").trim();
            let targetPos = Array.isArray(rawTarget.pos) && rawTarget.pos.length >= 3
                ? [...rawTarget.pos]
                : (Array.isArray(state.target_pos) && state.target_pos.length >= 3 ? [...state.target_pos] : [0, 1.22, 0]);
            if ((targetId || (targetName && targetName !== "target")) && Array.isArray(upstreamObjects)) {
                const matchedObj = upstreamObjects.find(o => o && ((targetId && o.id === targetId) || (targetName && targetName !== "target" && o.name === targetName)));
                if (matchedObj && Array.isArray(matchedObj.pos) && matchedObj.pos.length >= 3) {
                    const isDefaultPos = Math.abs(targetPos[0]) < 1e-4 && Math.abs(targetPos[1] - 1.22) < 1e-3 && Math.abs(targetPos[2]) < 1e-4;
                    if (isDefaultPos) {
                        targetPos = [Number(matchedObj.pos[0]) || 0, Number(matchedObj.pos[1]) || 0, Number(matchedObj.pos[2]) || 0];
                    }
                }
            }
            if (onHookCallback && !controlNode.__keyframeHooked) {
                controlNode.__keyframeHooked = true;
                const origCCConnChange = controlNode.onConnectionsChange;
                controlNode.onConnectionsChange = function () {
                    if (origCCConnChange) origCCConnChange.apply(this, arguments);
                    setTimeout(onHookCallback, 40);
                };
            }
            const spawnedItems = Array.isArray(state.spawned_items) ? state.spawned_items : [];
            const channelsMap = (state.channels && typeof state.channels === "object") ? JSON.parse(JSON.stringify(state.channels)) : {};
            const allChannelNames = [
                "cam_pos_x", "cam_pos_y", "cam_pos_z",
                "cam_rot_x", "cam_rot_y", "cam_rot_z",
                "cam_fov", "cam_focus"
            ];
            for (const ch of allChannelNames) {
                const altName = (ch === "cam_focus") ? "Focus" : ch;
                const spawnedEntry = spawnedItems.find(it => it && (it.name === ch || it.name === altName));
                let subSlot = controlNode.findInputSlot ? controlNode.findInputSlot(ch) : -1;
                if (subSlot === -1 && altName !== ch && controlNode.findInputSlot) {
                    subSlot = controlNode.findInputSlot(altName);
                }
                let evalRes = null;
                if (subSlot !== -1 && controlNode.inputs && controlNode.inputs[subSlot] && controlNode.inputs[subSlot].link != null && app.graph) {
                    const subLink = getGraphLink(app.graph, controlNode.inputs[subSlot].link);
                    const upCurveNode = subLink ? app.graph.getNodeById(subLink.origin_id) : null;
                    if (upCurveNode) {
                        evalRes = evaluateUpstreamCurveInput(upCurveNode, totalFrames);
                        if (onHookCallback && !upCurveNode.__keyframeHooked) {
                            upCurveNode.__keyframeHooked = true;
                            upCurveNode.widgets?.forEach(w => {
                                const origCb = w.callback;
                                w.callback = function () {
                                    if (origCb) origCb.apply(this, arguments);
                                    setTimeout(onHookCallback, 40);
                                };
                            });
                        }
                    }
                }
                if (evalRes) {
                    channelsMap[ch] = {
                        ...evalRes,
                        sliderValue: spawnedEntry ? (parseFloat(spawnedEntry.value) || 0) : 0
                    };
                } else if (spawnedEntry) {
                    channelsMap[ch] = {
                        type: "slider",
                        sliderValue: parseFloat(spawnedEntry.value) || 0
                    };
                }
            }
            let solverMotion = null;
            if (Array.isArray(controlNode.inputs) && app.graph) {
                const solverInp = controlNode.inputs.find(inp => inp && inp.name === "camera_solver" && inp.link != null);
                if (solverInp) {
                    const sLink = getGraphLink(app.graph, solverInp.link);
                    const rawSNode = sLink ? app.graph.getNodeById(sLink.origin_id) : null;
                    const upSolverNode = unwrapUpstreamStageNode(rawSNode) || rawSNode;
                    if (upSolverNode) {
                        if (typeof upSolverNode.getEvaluatedSolverDeltas === "function") {
                            solverMotion = upSolverNode.getEvaluatedSolverDeltas();
                        }
                        if (onHookCallback && !upSolverNode.__keyframeHooked) {
                            upSolverNode.__keyframeHooked = true;
                            upSolverNode.widgets?.forEach(w => {
                                const origCb = w.callback;
                                w.callback = function () {
                                    if (origCb) origCb.apply(this, arguments);
                                    setTimeout(onHookCallback, 40);
                                };
                            });
                        }
                    }
                }
            }

            return {
                _portName: portName || null,
                node_id: controlNode.id,
                start: startF,
                end: endF,
                start_frame: startF,
                end_frame: endF,
                target: { id: targetId, name: targetName || "target", pos: targetPos },
                target_id: targetId,
                target_name: targetName || "target",
                target_pos: targetPos,
                value_override: valueOverride,
                motion_script: motionScript,
                motion_override: motionOverride,
                strength,
                speed,
                channels: channelsMap,
                solver_motion: solverMotion
            };
        };

        // Helper to unwrap PassThrough, SelectCase, and bypassed stage nodes to their active upstream source node
        const unwrapUpstreamStageNode = (startNode, visited = new Set()) => {
            let cur = startNode;
            const seen = new Set();
            while (cur && app.graph && !seen.has(cur.id)) {
                seen.add(cur.id);
                if (cur.mode === 2) return null; // Muted node
                if (cur.type === "PassThrough" || cur.type === "RTPassThrough") {
                    const inp0 = (cur.inputs || []).find(i => i && i.link != null);
                    if (!inp0) return null;
                    const lk = getGraphLink(app.graph, inp0.link);
                    cur = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    continue;
                }
                if (cur.type === "SelectCase" || cur.type === "RTSelectCase") {
                    let selIdx = 0;
                    const idxInp = (cur.inputs || []).find(i => i && i.name === "index");
                    if (idxInp && idxInp.link != null) {
                        const idxLk = getGraphLink(app.graph, idxInp.link);
                        const idxOrigin = idxLk ? app.graph.getNodeById(idxLk.origin_id) : null;
                        if (idxOrigin) {
                            if (idxOrigin.properties && typeof idxOrigin.properties.activeIndex === "number" && idxOrigin.properties.activeIndex >= 0) {
                                selIdx = idxOrigin.properties.activeIndex;
                            } else {
                                const wAct = idxOrigin.widgets?.find(w => w && (w.name === "active_index" || w.name === "value"));
                                if (wAct && typeof wAct.value === "number" && wAct.value >= 0) selIdx = Math.floor(wAct.value);
                            }
                        }
                    } else {
                        const scW = cur.widgets?.find(w => w && w.name === "select_case");
                        if (scW && scW.value != null) {
                            const pIdx = parseInt(String(scW.value).split(":")[0].trim(), 10);
                            if (!isNaN(pIdx) && pIdx >= 0) selIdx = pIdx;
                        }
                    }
                    const targetInp = (cur.inputs || []).find(i => i && i.name === `input_${selIdx}` && i.link != null)
                                   || (cur.inputs || []).find(i => i && i.name && i.name.startsWith("input_") && i.link != null);
                    if (!targetInp) return null;
                    const lk = getGraphLink(app.graph, targetInp.link);
                    cur = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    continue;
                }
                if (cur.mode === 4 && ["RT3DStage", "Spark3DStage", "RTStageEdit", "StageEdit"].includes(cur.type)) {
                    const stInp = (cur.inputs || []).find(i => i && (i.name === "stage_in" || i.name.startsWith("stage_in_")) && i.link != null);
                    if (!stInp) return null;
                    const lk = getGraphLink(app.graph, stInp.link);
                    cur = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    continue;
                }
                return cur;
            }
            return null;
        };

        // Helper to extract full upstream scene dictionary from RT3DStage or chained RTStageEdit (including via PassThrough / SelectCase)
        const resolveUpstreamStageSceneDict = (upNode, visited = new Set()) => {
            upNode = unwrapUpstreamStageNode(upNode, visited);
            if (!upNode || !app.graph || visited.has(upNode.id)) return null;
            visited.add(upNode.id);

            if (["RTStageEdit", "StageEdit"].includes(upNode.type) && typeof upNode.getFilteredStageSceneDict === "function") {
                return upNode.getFilteredStageSceneDict(visited);
            }

            if (["RT3DStage", "Spark3DStage"].includes(upNode.type)) {
                let upstreamScene = null;
                try {
                    const upIframe = upNode._studioIframe || document.getElementById(`keyframe-studio-iframe-${upNode.id}`);
                    const sApp = upIframe?.contentWindow?.studioApp;
                    if ((upNode._isSceneRestored || sApp?.isReadyForSync) && sApp && typeof sApp.exportSceneJSON === "function") {
                        const liveJson = sApp.exportSceneJSON({ forRuntimeStream: true });
                        if (liveJson && liveJson !== "{}") {
                            upstreamScene = sanitizeSceneDictInPlace(JSON.parse(liveJson));
                        }
                    }
                } catch (e) {}

                if (!upstreamScene) {
                    const rawUp = upNode._savedSceneData
                               || upNode.properties?.["spark_scene_data"]
                               || rtUnpackSceneJsonString(upNode.widgets?.find(w => w.name === "scene_json")?.value);
                    if (rawUp && rawUp !== "{}") {
                        try {
                            upstreamScene = sanitizeSceneDictInPlace(JSON.parse(rawUp));
                        } catch (e) {}
                    }
                }
                if (upstreamScene) {
                    delete upstreamScene.studio_lighting_enabled;
                    delete upstreamScene.studio_lighting_intensity;
                    if (Array.isArray(upNode.inputs) && Array.isArray(upstreamScene.camera_shots)) {
                        const upTotalF = upstreamScene.meta?.total_frames || 120;
                        const upCCMap = {};
                        for (const uInp of upNode.inputs) {
                            if (!uInp || uInp.link == null) continue;
                            if (uInp.name === "camera_control" || uInp.name.startsWith("camera_control_")) {
                                const uLk = getGraphLink(app.graph, uInp.link);
                                const ccNode = uLk ? app.graph.getNodeById(uLk.origin_id) : null;
                                if (ccNode) {
                                    const pkt = evaluateUpstreamCameraControlNodePacket(ccNode, upTotalF, upstreamScene.objects, uInp.name);
                                    if (pkt) {
                                        upCCMap[uInp.name] = pkt;
                                    }
                                }
                            }
                        }
                        for (const sh of upstreamScene.camera_shots) {
                            if (!sh || sh.isFromStageIn) continue;
                            if (Array.isArray(sh.appliedPorts) && sh.appliedPorts.length > 0) {
                                const prevPkts = Array.isArray(sh.embeddedControlPackets) ? sh.embeddedControlPackets : [];
                                const refreshed = sh.appliedPorts.map(pName => {
                                    const pkt = upCCMap[pName] || prevPkts.find(ep => ep && ep._portName === pName);
                                    if (!pkt) return null;
                                    const clone = JSON.parse(JSON.stringify(pkt));
                                    clone._portName = pName;
                                    const effSt = sh._fullSrcStart !== undefined ? sh._fullSrcStart : sh.start;
                                    const effEd = sh._fullSrcEnd !== undefined ? sh._fullSrcEnd : sh.end;
                                    if (effSt !== undefined) clone.start = effSt;
                                    if (effEd !== undefined) clone.end = effEd;
                                    return clone;
                                }).filter(Boolean);
                                if (refreshed.length > 0) {
                                    sh.embeddedControlPackets = refreshed;
                                }
                            }
                        }
                    }
                }
                return upstreamScene;
            }
            return null;
        };

        const propagateDownstreamFromNode = (sourceNode, visited = new Set(), seedBaselineOnly = false) => {
            if (!sourceNode || !app.graph || visited.has(sourceNode.id)) return;
            visited.add(sourceNode.id);
            const allNodes = app.graph._nodes || [];
            for (const downNode of allNodes) {
                if (!downNode || downNode === sourceNode) continue;
                const hasLink = Array.isArray(downNode.inputs) && downNode.inputs.some(inp => {
                    if (!inp || inp.link == null) return false;
                    const l = getGraphLink(app.graph, inp.link);
                    return l && l.origin_id === sourceNode.id;
                });
                if (hasLink) {
                    if (typeof downNode.updateSlotTypes === "function") {
                        downNode.updateSlotTypes();
                    }
                    if (typeof downNode.updateDynamicInputs === "function") {
                        downNode.updateDynamicInputs();
                    }
                    if (["PassThrough", "RTPassThrough", "SelectCase", "RTSelectCase", "GroupSwitch", "RTGroupSwitch"].includes(downNode.type)) {
                        propagateDownstreamFromNode(downNode, visited, seedBaselineOnly);
                    }
                    if (typeof downNode.syncFromStageIn === "function") {
                        downNode.syncFromStageIn(visited, true, true, seedBaselineOnly);
                    }
                    if (typeof downNode.syncConnectedSceneInput === "function") {
                        downNode.syncConnectedSceneInput(true, false, seedBaselineOnly);
                    }
                    if (typeof downNode.syncShotsFromStageIn === "function") {
                        downNode.syncShotsFromStageIn(true);
                    }
                }
            }
        };

        const syncAllGraphStageNodes = (seedBaselineOnly = false) => {
            if (!app.graph || !Array.isArray(app.graph._nodes)) return;
            const allNodes = app.graph._nodes;
            for (const n of allNodes) {
                if (n && ["RTStageEdit", "StageEdit"].includes(n.type) && typeof n.syncFromStageIn === "function") {
                    n.syncFromStageIn(new Set(), false, true, seedBaselineOnly);
                }
            }
            for (const n of allNodes) {
                if (n && ["RT3DStage", "Spark3DStage"].includes(n.type) && typeof n.syncConnectedSceneInput === "function") {
                    n.syncConnectedSceneInput(true, false, seedBaselineOnly);
                }
            }
            for (const n of allNodes) {
                if (n && ["RTShotsOut", "ShotsOut"].includes(n.type) && typeof n.syncShotsFromStageIn === "function") {
                    n.syncShotsFromStageIn(true);
                }
            }
        };

        const scheduleGraphStageSync = () => {
            setTimeout(syncAllGraphStageNodes, 25);
            setTimeout(syncAllGraphStageNodes, 120);
        };

        const broadcastCameraControlSyncToAllStudios = () => {
            const allNodes = app.graph?._nodes || [];
            for (const n of allNodes) {
                if (n && ["RT3DStage", "Spark3DStage"].includes(n.type) && typeof n.syncConnectedCameraInputs === "function") {
                    n.syncConnectedCameraInputs(false);
                    propagateDownstreamFromNode(n);
                }
            }
        };
        window.__rtBroadcastCameraControlSync = broadcastCameraControlSyncToAllStudios;
        if (["RT3DStage", "Spark3DStage"].includes(nodeData.name)) {
            const origOnConnectInput = nodeType.prototype.onConnectInput;
            nodeType.prototype.onConnectInput = function (targetSlot, outputType, outputSlot, originNode, originSlot) {
                if (this._isUpdatingDynamicPorts) return true;
                const inp = this.inputs ? this.inputs[targetSlot] : null;
                const inpName = inp?.name || "";
                const outTypeStr = String(outputType || "").toUpperCase();
                const isOriginCamCtrl = (outTypeStr === "RT_CAMERA_CONTROL" || outTypeStr === "CAMERA_CONTROL" || (originNode && (originNode.type === "RTCameraControl" || originNode.type === "CameraControl") && originSlot === 0));
                if (inpName === "stage_in" || inpName.startsWith("stage_in_") || inpName === "model_3d_in" || inpName.startsWith("model_3d_in_")) {
                    if (isOriginCamCtrl || ["TIME_DATA", "CAMERA_DATA", "CAMERA_MATRICES", "IMAGE", "MASK", "LATENT", "MODEL", "CLIP", "VAE", "CONDITIONING"].includes(outTypeStr)) {
                        return false;
                    }
                    return true;
                }
                if (isOriginCamCtrl && !(inpName === "camera_control" || inpName.startsWith("camera_control_"))) {
                    return false;
                }
                if (origOnConnectInput) {
                    return origOnConnectInput.apply(this, arguments);
                }
                return true;
            };
            // Hook onConfigure so existing workflows also have scene_json completely hidden!
            const origOnConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function (info) {
                if (origOnConfigure) {
                    origOnConfigure.apply(this, arguments);
                }
                if (this.inputs && Array.isArray(this.inputs)) {
                    for (const inp of this.inputs) {
                        if (!inp) continue;
                        if (inp.name === "scene" || inp.name === "scene_in") {
                            inp.name = "stage_in";
                            inp.type = "SCENE_DATA";
                        } else if (inp.name && inp.name.startsWith("scene_in_")) {
                            inp.name = inp.name.replace(/^scene_in_/, "stage_in_");
                            inp.type = "SCENE_DATA";
                        } else if (inp.name === "time date" || inp.name === "time_data") {
                            inp.name = "time date";
                            inp.label = "time date";
                            inp.type = "TIME_DATA";
                        }
                    }
                    const hasTd = this.inputs.some(inp => inp && inp.name === "time date");
                    if (!hasTd && typeof this.addInput === "function") {
                        this.addInput("time date", "TIME_DATA");
                    }

                }
                if (this.outputs && Array.isArray(this.outputs)) {
                    for (const outp of this.outputs) {
                        if (outp && (outp.name === "time date" || outp.name === "time_data")) {
                            outp.name = "time date";
                            outp.label = "time date";
                            outp.type = "TIME_DATA";
                        }
                    }
                    if ((this.type === "RT3DStage" || this.type === "Spark3DStage") && this.outputs.length >= 2) {
                        // Ensure "time date" is output slot 0 and "stage_out" is output slot 1, and remove legacy extra outputs
                        const tdOutIdx = this.outputs.findIndex(o => o && (o.name === "time date" || o.type === "TIME_DATA"));
                        if (tdOutIdx > 0) {
                            const [tdOut] = this.outputs.splice(tdOutIdx, 1);
                            this.outputs.unshift(tdOut);
                        }
                        while (this.outputs.length > 3 || (this.outputs.length === 3 && this.outputs[2]?.name !== "audio_out")) {
                            const remIdx = this.outputs.length - 1;
                            if (typeof this.disconnectOutput === "function") {
                                try { this.disconnectOutput(remIdx); } catch (e) {}
                            }
                            if (typeof this.removeOutput === "function") {
                                this.removeOutput(remIdx);
                            } else {
                                this.outputs.pop();
                            }
                        }
                        if (this.outputs[0]) {
                            this.outputs[0].name = "time date";
                            this.outputs[0].label = "time date";
                            this.outputs[0].type = "TIME_DATA";
                        }
                        if (this.outputs[1]) {
                            this.outputs[1].name = "stage_out";
                            this.outputs[1].label = "stage_out";
                            this.outputs[1].type = "SCENE_DATA";
                        }
                        // 0.8.7: slot 2 is audio_out (the stage's audio_tracks as AUDIO); nodes saved before it get it
                        if (this.outputs.length === 2 && typeof this.addOutput === "function") this.addOutput("audio_out", "AUDIO");
                    }
                }
                if (Array.isArray(this.widgets)) {
                    this.widgets = this.widgets.filter(w => !w || !["start", "end", "start_frame", "end_frame", "total_frames", "fps", "width", "height"].includes(w.name));
                }
                const hiddenWidgetNames = [
                    "scene_json",
                    "target_frame",
                    "rendered_video_path",
                    "rendered_frames_dir"
                ];
                this.widgets?.forEach(w => {
                    if (hiddenWidgetNames.includes(w.name)) {
                        w.type = "hidden";
                        w.hidden = true;
                        w.visible = false;
                        w.serialize = true;
                        w.computeSize = () => [0, -4];
                        w.draw = () => {};
                        w.outline = false;
                    }
                });
                if (Array.isArray(this.inputs)) {
                    for (let i = this.inputs.length - 1; i >= 0; i--) {
                        const inp = this.inputs[i];
                        if (inp && hiddenWidgetNames.includes(inp.name)) {
                            if (typeof this.removeInput === "function") {
                                this.removeInput(i);
                            } else {
                                this.inputs.splice(i, 1);
                            }
                        } else if (inp) {
                            delete inp.widget;
                        }
                    }
                }

                // Extract saved scene data with highest priority from workflow file
                let savedData = info?.properties?.["spark_scene_data"] 
                             || info?.properties?.["scene_json"]
                             || this.properties?.["spark_scene_data"]
                             || this.properties?.["scene_json"];

                if (!savedData && info?.widgets_values && this.widgets) {
                    const idx = this.widgets.findIndex(w => w.name === "scene_json");
                    if (idx !== -1 && info.widgets_values[idx]) {
                        savedData = info.widgets_values[idx];
                    }
                }
                if (!savedData) {
                    const jsonWidget = this.widgets?.find(w => w.name === "scene_json");
                    if (jsonWidget?.value && typeof jsonWidget.value === "string" && jsonWidget.value.trim() !== "" && jsonWidget.value.trim() !== "{}") {
                        savedData = jsonWidget.value;
                    }
                }

                if (savedData && typeof savedData === "string" && savedData.trim() !== "" && savedData.trim() !== "{}") {
                    try {
                        // v0.7.1: transparently expand compact "$rtpack" saves (no-op for legacy plain JSON)
                        savedData = rtUnpackSceneJsonString(savedData);
                        const parsed = JSON.parse(savedData);
                        sanitizeSceneDictInPlace(parsed);
                        savedData = JSON.stringify(parsed);
                        this._savedSceneData = savedData;
                        if (this.properties) {
                            delete this.properties["spark_scene_data"];
                            delete this.properties["scene_json"];
                        }
                        if (info?.properties) {
                            delete info.properties["spark_scene_data"];
                            delete info.properties["scene_json"];
                        }
                        const jsonIdx = this.widgets ? this.widgets.findIndex(w => w.name === "scene_json") : -1;
                        if (jsonIdx !== -1) {
                            this.widgets[jsonIdx].value = savedData;
                            if (info && Array.isArray(info.widgets_values) && jsonIdx < info.widgets_values.length) {
                                info.widgets_values[jsonIdx] = savedData;
                            }
                        }
                        const allObjs = Array.isArray(parsed?.objects) ? parsed.objects : [];
                        const allCams = Array.isArray(parsed?.cameras) ? [...parsed.cameras] : [];
                        const allCurves = Array.isArray(parsed?.path_curves) ? parsed.path_curves : [];
                        if (parsed?.camera) allCams.push(parsed.camera);
                        const hasSavedContent = !!(parsed && typeof parsed === "object" && (allObjs.length > 0 || allCams.length > 0 || allCurves.length > 0 || parsed.meta));
                        this._hasRestoredSavedScene = hasSavedContent;
                        this._hasRestoredNonCameraObjects = hasSavedContent || allObjs.some(
                            o => o && o.type !== "camera" && o.type !== "camera_ref" && o.type !== "grid" && o.id !== "grid_default" && o.type !== "null"
                        );
                        const hasCamInEntity = allObjs.some(o => o && (o.isFromCameraIn || String(o.id).startsWith("cam_in_") || o.id === "camera_in_director_cam")) ||
                                               allCams.some(c => c && (c.isFromCameraIn || String(c.id).startsWith("cam_in_") || c.id === "camera_in_director_cam"));
                        this._hasRestoredCameraInState = !!(parsed?.camera_in_deleted || hasCamInEntity || hasSavedContent);
                        if (this._hasRestoredCameraInState && this.inputs) {
                            const camInSlot = this.findInputSlot ? this.findInputSlot("camera_in") : -1;
                            if (camInSlot !== -1 && this.inputs[camInSlot]?.link != null) {
                                this._lastImportedCameraLinkId = this.inputs[camInSlot].link;
                            }
                        }
                        if (this._hasRestoredNonCameraObjects && Array.isArray(this.inputs)) {
                            const sLinks = [];
                            for (const inp of this.inputs) {
                                if (!inp || inp.link == null) continue;
                                if (inp.name === "stage_in" || inp.name.startsWith("stage_in_") || inp.name === "scene_in" || inp.name.startsWith("scene_in_") || inp.name === "scene") {
                                    sLinks.push(inp.link);
                                }
                            }
                            if (sLinks.length > 0) {
                                this._lastImportedSceneLinkId = sLinks.join(",");
                            }
                        }
                    } catch (e) {}
                }

                this._isSceneRestored = false;
                this._hasDeliveredInitScene = false;
                this._isConfiguringNode = true;

                // Deliver saved scene if studio iframe is already active
                const deliver = () => {
                    if (this._hasDeliveredInitScene || !this._isStudioReady) return;
                    const rawData = this._savedSceneData 
                                 || this.properties?.["spark_scene_data"] 
                                 || this.properties?.["scene_json"] 
                                 || rtUnpackSceneJsonString(this.widgets?.find(w => w.name === "scene_json")?.value);
                    let parsed = null;
                    if (rawData && typeof rawData === "string" && rawData.trim() !== "" && rawData.trim() !== "{}") {
                        try { parsed = JSON.parse(rawData); } catch(e) {}
                    }
                    if (this._studioIframe && this.id != null && this.id !== -1) {
                        this._studioIframe.id = `keyframe-studio-iframe-${this.id}`;
                    }
                    const iframe = this._studioIframe || document.getElementById(`keyframe-studio-iframe-${this.id}`);
                    if (iframe?.contentWindow) {
                        this._hasDeliveredInitScene = true;
                        iframe.contentWindow.postMessage({
                            type: "INIT_SCENE_DATA",
                            scene_dict: parsed
                        }, "*");
                    }
                };

                setTimeout(() => {
                    if (typeof this.ensureDynamicMultiInputs === "function") this.ensureDynamicMultiInputs();
                    this._isConfiguringNode = false;
                    deliver();
                }, 150);
            };

            // Hook onSerialize to ensure scene_json has the latest compact 3D studio state
            const origOnSerialize = nodeType.prototype.onSerialize;
            nodeType.prototype.onSerialize = function (info) {
                if (origOnSerialize) {
                    origOnSerialize.apply(this, arguments);
                }
                const iframe = this._studioIframe || document.getElementById(`keyframe-studio-iframe-${this.id}`);
                let sceneJson = null;
                try {
                    // v0.7.2: only trust the studio iframe AFTER it acknowledged the saved scene (SCENE_RESTORED_ACK).
                    // While the iframe is booting it holds an empty stage (grid only); ComfyUI serializes the graph on
                    // almost every mouse/key event, and exporting at that moment overwrote _savedSceneData with the
                    // empty stage, which was then delivered to the iframe -> the whole scene was lost after reopening.
                    const sApp = this._isSceneRestored ? iframe?.contentWindow?.studioApp : null;
                    // v0.7.1: ComfyUI serializes the whole graph on nearly every mouse/key event
                    // (change tracker + autosave). Reuse the last export while nothing changed in the studio.
                    if (sApp?.exportSceneJSONCached) {
                        sceneJson = sApp.exportSceneJSONCached();
                    } else if (sApp?.exportSceneJSON) {
                        sceneJson = sApp.exportSceneJSON();
                    }
                } catch (e) {}

                if (!sceneJson) {
                    sceneJson = this._savedSceneData 
                             || this.properties?.["spark_scene_data"] 
                             || rtUnpackSceneJsonString(this.widgets?.find(w => w.name === "scene_json")?.value);
                }

                if (sceneJson && typeof sceneJson === "string" && sceneJson.trim() !== "" && sceneJson.trim() !== "{}") {
                    const jsonIdx = this.widgets ? this.widgets.findIndex(w => w.name === "scene_json") : -1;
                    if (jsonIdx !== -1) {
                        this.widgets[jsonIdx].value = sceneJson;
                        if (info) {
                            if (!Array.isArray(info.widgets_values)) info.widgets_values = [];
                            // v0.7.1: store the scene ONCE, in compact lossless form.
                            if (this._rtPackCache?.src !== sceneJson) {
                                this._rtPackCache = { src: sceneJson, packed: rtPackSceneJsonString(sceneJson) };
                            }
                            info.widgets_values[jsonIdx] = this._rtPackCache.packed;
                            // New ComfyUI frontends also write widgets_values_named -> the scene was saved twice.
                            if (info.widgets_values_named && typeof info.widgets_values_named === "object") {
                                delete info.widgets_values_named["scene_json"];
                            }
                        }
                    }
                    this._savedSceneData = sceneJson;
                    if (this.properties) {
                        delete this.properties["spark_scene_data"];
                        delete this.properties["scene_json"];
                    }
                    if (info?.properties) {
                        delete info.properties["spark_scene_data"];
                        delete info.properties["scene_json"];
                    }
                }
            };


            // Global ComfyUI Undo / Redo integration for the active Spark_keyframe_3dstudio panel
            if (!window.__sparkStudioUndoRedoHooked) {
                window.__sparkStudioUndoRedoHooked = true;
                const getActiveStudioApp = () => {
                    const activeId = window._activeSparkStudioNodeId;
                    if (activeId != null) {
                        const ifr = document.getElementById(`keyframe-studio-iframe-${activeId}`);
                        if (ifr?.contentWindow?.studioApp) return ifr.contentWindow.studioApp;
                    }
                    const allIframes = document.querySelectorAll("iframe[id^='keyframe-studio-iframe-']");
                    for (const ifr of allIframes) {
                        if (ifr?.contentWindow?.studioApp) return ifr.contentWindow.studioApp;
                    }
                    return null;
                };

                // 1. Intercept Ctrl+Z / Cmd+Z / Ctrl+Y / Ctrl+Shift+Z on parent ComfyUI window
                window.addEventListener("keydown", (e) => {
                    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : "";
                    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) return;
                    const studioApp = getActiveStudioApp();
                    if (!studioApp) return;

                    const isStudioFocused = window._sparkStudioPointerInside || (document.activeElement && document.activeElement.id && document.activeElement.id.startsWith("keyframe-studio-iframe-"));
                    if (e.key === "Escape" && isStudioFocused && studioApp.cancelAllDropdownsAndPicks) {
                        if (studioApp.cancelAllDropdownsAndPicks()) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                        }
                        return;
                    }
                    if ((e.key === "Delete" || e.key === "Backspace") && isStudioFocused && studioApp.handleContextDelete) {
                        if (studioApp.handleContextDelete()) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                        }
                        return;
                    }

                    if (!(e.ctrlKey || e.metaKey)) return;
                    const k = (e.key || "").toLowerCase();
                    if ((k === "c" || k === "v") && isStudioFocused) {
                        if (k === "c" && studioApp.handleContextCopy && studioApp.handleContextCopy()) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            return;
                        }
                        if (k === "v" && studioApp.handleContextPaste && studioApp.handleContextPaste()) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            return;
                        }
                    }
                    if (k !== "z" && k !== "y") return;

                    const isRedo = (k === "y") || (k === "z" && e.shiftKey);
                    if (isRedo) {
                        if (studioApp.canRedo && studioApp.canRedo()) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            studioApp.redo();
                        }
                    } else {
                        if (studioApp.canUndo && studioApp.canUndo()) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            studioApp.undo();
                        }
                    }
                }, true);

                // 2. Intercept clicks on ComfyUI top-bar / menu Undo & Redo buttons
                window.addEventListener("click", (e) => {
                    const btn = e.target?.closest?.("button, [role='button'], .p-menuitem-link, .comfy-menu-btn");
                    if (!btn) return;
                    const label = ((btn.title || "") + " " + (btn.getAttribute("aria-label") || "") + " " + (btn.textContent || "")).toLowerCase();
                    const isUndoBtn = /\bundo\b|撤销/.test(label) && !/\bredo\b|重做/.test(label);
                    const isRedoBtn = /\bredo\b|重做/.test(label);
                    if (!isUndoBtn && !isRedoBtn) return;

                    const studioApp = getActiveStudioApp();
                    if (!studioApp) return;

                    if (isUndoBtn && studioApp.canUndo && studioApp.canUndo()) {
                        e.preventDefault();
                        e.stopPropagation();
                        e.stopImmediatePropagation();
                        studioApp.undo();
                    } else if (isRedoBtn && studioApp.canRedo && studioApp.canRedo()) {
                        e.preventDefault();
                        e.stopPropagation();
                        e.stopImmediatePropagation();
                        studioApp.redo();
                    }
                }, true);
            }

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) {
                    onNodeCreated.apply(this, arguments);
                }

                const node = this;

                // 1. Initial generous panel dimensions: 920px wide, 680px tall
                const defaultWidth = 920;
                const defaultHeight = 680;
                node.setSize([defaultWidth, defaultHeight]);

                // 2. Hide unwanted clutter widgets completely (zero space, 100% invisible)
                const hideClutterWidgets = (targetNode) => {
                    if (!targetNode?.widgets) return;
                    targetNode.widgets = targetNode.widgets.filter(w => !w || !["total_frames", "fps", "width", "height"].includes(w.name));
                    const hiddenWidgetNames = [
                        "scene_json",
                        "target_frame",
                        "rendered_video_path",
                        "rendered_frames_dir"
                    ];
                    hiddenWidgetNames.forEach(name => {
                        const w = targetNode.widgets.find(item => item.name === name);
                        if (w) {
                            w.type = "hidden";
                            w.hidden = true;
                            w.visible = false;
                            w.serialize = true;
                            w.computeSize = () => [0, -4];
                            w.draw = () => {};
                            w.outline = false;
                        }
                    });
                    if (Array.isArray(targetNode.inputs)) {
                        for (let i = targetNode.inputs.length - 1; i >= 0; i--) {
                            const inp = targetNode.inputs[i];
                            if (inp && hiddenWidgetNames.includes(inp.name)) {
                                if (typeof targetNode.removeInput === "function") {
                                    targetNode.removeInput(i);
                                } else {
                                    targetNode.inputs.splice(i, 1);
                                }
                            } else if (inp) {
                                delete inp.widget;
                            }
                        }
                    }
                };

                hideClutterWidgets(node);

                // S1 (0.8.2): link this stage to a project file shared with the standalone studio (project_link_client.js)
                try {
                    node._projLink = attachProjectLink(node, {
                        studioUrl: "http://127.0.0.1:8199",
                        getScene: () => {
                            const raw = node._savedSceneData || rtUnpackSceneJsonString(node.widgets?.find(w => w.name === "scene_json")?.value);
                            try { return raw && raw.trim().startsWith("{") ? JSON.parse(raw) : {}; } catch (e) { return {}; }
                        },
                        setScene: (scene) => {
                            const json = JSON.stringify(scene || {});
                            const w = node.widgets?.find(x => x.name === "scene_json");
                            if (w) w.value = json;
                            node._savedSceneData = json;
                            node._studioIframe?.contentWindow?.postMessage({ type: "INIT_SCENE_DATA", scene_dict: sanitizeSceneDictInPlace(JSON.parse(json)) }, "*");
                            setTimeout(() => { try { propagateDownstreamFromNode(node, new Set(), false); } catch (e) {} window.__rtScheduleLiveStateReport?.(node.id); }, 400);
                        },
                        onRevision: (file, revision) => {
                            node._studioIframe?.contentWindow?.postMessage({ type: "RTVP_PROJECT_REVISION", file, revision }, "*");
                        },
                        toast: (msg, isError) => {
                            const t = app.extensionManager?.toast;
                            if (t?.add) t.add({ severity: isError ? "warn" : "info", summary: "RT 3D VP", detail: msg, life: isError ? 8000 : 4000 });
                            else console[isError ? "warn" : "log"]("[RT 3D VP] " + msg);
                        },
                    });
                } catch (e) { console.warn("[RT 3D VP Studio] project link unavailable:", e); }

                // 3. Compute dynamic absolute URL for index.html with role & v0.1.4 cache buster
                const roleMode = "stage";
                const studioUrl = new URL(`../index.html?role=${roleMode}&v=0.9.0&r=3`, import.meta.url).href;

                // 4. Create outer container for embedded 3D Studio
                const container = document.createElement("div");
                container.className = "keyframe-studio-node-container";
                container.style.cssText = "width:calc(100% - 16px);height:530px;margin:4px auto;box-sizing:border-box;border-radius:8px;border:1px solid #2e3545;background:#0e1117;position:relative;overflow:hidden;display:flex;flex-direction:column;box-shadow:inset 0 0 25px rgba(0,0,0,0.7);pointer-events:auto;";

                // Event isolation: prevent ComfyUI canvas zooming/panning when interacting with 3D viewport
                const stopPropagation = (e) => {
                    window._activeSparkStudioNodeId = node.id;
                    e.stopPropagation();
                };
                container.addEventListener("mouseenter", () => { window._activeSparkStudioNodeId = node.id; window._sparkStudioPointerInside = true; });
                container.addEventListener("mouseleave", () => { window._sparkStudioPointerInside = false; });
                container.addEventListener("wheel", stopPropagation, { passive: false });
                container.addEventListener("pointerdown", stopPropagation);
                container.addEventListener("mousedown", stopPropagation);
                container.addEventListener("mousemove", stopPropagation);
                container.addEventListener("mouseup", stopPropagation);
                container.addEventListener("keydown", stopPropagation);
                container.addEventListener("keyup", stopPropagation);

                // 5. Create iframe embedding index.html
                const iframe = document.createElement("iframe");
                iframe.id = `keyframe-studio-iframe-${node.id}`;
                node._studioIframe = iframe;
                const origOnAdded = node.onAdded;
                node.onAdded = function () {
                    if (origOnAdded) origOnAdded.apply(this, arguments);
                    if (this._studioIframe && this.id != null && this.id !== -1) {
                        this._studioIframe.id = `keyframe-studio-iframe-${this.id}`;
                    }
                };
                iframe.src = studioUrl;
                iframe.style.cssText = "width:100%;height:100%;flex:1;border:none;display:block;background:transparent;pointer-events:auto;";

                // Fallback route handling
                iframe.onerror = () => {
                    iframe.src = `/extensions/RT_3D_VP_Studio/index.html?role=${roleMode}&v=0.9.0&r=3`;
                };

                // Handshake initialization is driven by STUDIO_READY -> INIT_SCENE_DATA -> SCENE_RESTORED_ACK

                // 5. Append iframe to container directly (Preset toolbar is natively integrated in index.html)
                container.appendChild(iframe);

                // 6. Add DOM Widget to node panel with locked viewport height (never stretches when input ports are added/removed!)
                node._lockedViewportHeight = 530;
                const getSlotsTopSpace = () => {
                    const inCount = Array.isArray(node.inputs) ? node.inputs.length : 4;
                    const outCount = Array.isArray(node.outputs) ? node.outputs.length : 5;
                    return Math.max(inCount, outCount) * 20 + 48;
                };

                const domWidget = node.addDOMWidget(
                    "keyframe_studio_viewport",
                    "iframe",
                    container,
                    {
                        setValue: (val) => {}
                    }
                );
                domWidget.serialize = false;

                // CRITICAL: Return the independent _lockedViewportHeight (NOT node.size[1] - topSpace!)
                // so LiteGraph's addInput/removeInput -> setSize(computeSize()) never compounds slot height onto the 3D viewport!
                domWidget.computeSize = function (width) {
                    const nodeW = node.size ? Math.max(560, node.size[0]) : defaultWidth;
                    return [nodeW - 20, node._lockedViewportHeight || 530];
                };

                // 7. Handle manual user resizing of the node panel (ignored during dynamic port add/remove)
                const updateWidgetSize = (size, isUserResize = false) => {
                    if (!size || size.length < 2) return;
                    const nodeW = Math.max(560, size[0]);
                    if (isUserResize && !node._isUpdatingDynamicPorts && !node._isConfiguringNode) {
                        const dynamicTop = getSlotsTopSpace();
                        const candidateH = Math.max(400, size[1] - dynamicTop);
                        // Only update _lockedViewportHeight if user actually dragged the height significantly
                        if (Math.abs(candidateH - (node._lockedViewportHeight || 530)) >= 4) {
                            node._lockedViewportHeight = candidateH;
                        }
                    }
                    const targetH = node._lockedViewportHeight || 530;
                    container.style.width = `${nodeW - 20}px`;
                    container.style.height = `${targetH}px`;
                    iframe.style.width = "100%";
                    iframe.style.height = "100%";
                };

                // Hook node onResize
                const origOnResize = node.onResize;
                node.onResize = function (size) {
                    if (origOnResize) {
                        origOnResize.apply(this, arguments);
                    }
                    if (node._isUpdatingDynamicPorts || node._isConfiguringNode) {
                        const nodeW = (size && size[0]) ? Math.max(560, size[0]) : defaultWidth;
                        container.style.width = `${nodeW - 20}px`;
                        container.style.height = `${node._lockedViewportHeight || 530}px`;
                        return;
                    }
                    updateWidgetSize(size, true);
                };

                // Trigger initial size adjustment after layout initialization
                setTimeout(() => {
                    updateWidgetSize(node.size, false);
                }, 150);

                const getStudioNodeIframe = (targetNode) => {
                    if (!targetNode) return null;
                    if (targetNode._studioIframe) {
                        if (targetNode.id != null && targetNode.id !== -1) {
                            targetNode._studioIframe.id = `keyframe-studio-iframe-${targetNode.id}`;
                        }
                        return targetNode._studioIframe;
                    }
                    if (targetNode.id != null) {
                        return document.getElementById(`keyframe-studio-iframe-${targetNode.id}`);
                    }
                    return null;
                };


                const evaluateCameraControlNodePacket = (controlNode, totalFrames, upstreamObjects = null, portName = null) =>
                    evaluateUpstreamCameraControlNodePacket(controlNode, totalFrames, upstreamObjects, portName, broadcastCameraControlSyncToAllStudios);

                const syncConnectedCameraInputs = () => {
                    if (!node.inputs || !app.graph) return;
                    const iframe = getStudioNodeIframe(node) || container.querySelector("iframe");
                    const timeSrc = resolveTimeAndResolutionSource();
                    let totalFrames = timeSrc.totalFrames;
                    if (!timeSrc.external) {
                        try { totalFrames = iframe?.contentWindow?.studioApp?.engine?.totalFrames || totalFrames; } catch (e) {}
                    }

                    const stageControlsMap = {};
                    const stageConnectedPorts = [];
                    if (Array.isArray(node.inputs)) {
                        for (const inp of node.inputs) {
                            if (!inp || inp.link == null) continue;
                            if (inp.name === "camera_control" || inp.name.startsWith("camera_control_")) {
                                const link = getGraphLink(app.graph, inp.link);
                                if (link) {
                                    const ccNode = app.graph.getNodeById(link.origin_id);
                                    if (ccNode) {
                                        const pkt = evaluateCameraControlNodePacket(ccNode, totalFrames);
                                        if (pkt) {
                                            stageControlsMap[inp.name] = pkt;
                                            stageConnectedPorts.push(inp.name);
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (iframe?.contentWindow) {
                        try {
                            iframe.contentWindow.postMessage({
                                type: "SYNC_STAGE_CAMERA_CONTROLS",
                                controls: stageControlsMap,
                                ports: stageConnectedPorts
                            }, "*");
                        } catch (e) {}
                    }
                };

                // Helper to extract 3D asset info ({ url, filename }) from an upstream 3D / Image-to-3D loader node
                const extractUpstream3DLoaderModel = (upstreamNode) => {
                    if (!upstreamNode) return null;
                    let modelFilePath = null;
                    let targetWidget = null;

                    // v0.7.1: 📹Camera Solver point_cloud output (path is known after the solver ran)
                    if (upstreamNode.type === "RTCameraSolver" || upstreamNode.type === "VideoCameraSolver") {
                        const pc = upstreamNode._rtPointCloudFile || upstreamNode.properties?.rt_point_cloud_file;
                        if (!pc) return null;
                        modelFilePath = String(pc);
                    }

                    if (!modelFilePath && upstreamNode.widgets) {
                        const candidateNames = [
                            "file", "model_file", "path", "model_path", "mesh_path",
                            "model", "upload_3d", "fbx_file", "3d_file", "filename",
                            "glb_path", "obj_path", "ply_path", "splat_path", "output_path"
                        ];
                        for (const name of candidateNames) {
                            const w = upstreamNode.widgets.find(item => item.name === name);
                            if (w && typeof w.value === "string" && w.value.trim()) {
                                modelFilePath = w.value.trim();
                                targetWidget = w;
                                break;
                            }
                        }

                        if (!modelFilePath) {
                            for (const w of upstreamNode.widgets) {
                                if (typeof w.value === "string") {
                                    const val = w.value.trim().toLowerCase();
                                    if (
                                        val.endsWith(".fbx") || val.endsWith(".obj") ||
                                        val.endsWith(".gltf") || val.endsWith(".glb") ||
                                        val.endsWith(".usd") || val.endsWith(".usda") ||
                                        val.endsWith(".ply") || val.endsWith(".splat")
                                    ) {
                                        modelFilePath = w.value.trim();
                                        targetWidget = w;
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    if (modelFilePath) {
                        let modelUrl;
                        if (modelFilePath.startsWith("http://") || modelFilePath.startsWith("https://") || modelFilePath.startsWith("blob:")) {
                            modelUrl = modelFilePath;
                        } else {
                            modelUrl = `/rt_3d_vp/serve_3d?file=${encodeURIComponent(modelFilePath)}`;
                        }

                        if (targetWidget && !upstreamNode.__sceneHooked) {
                            upstreamNode.__sceneHooked = true;
                            const origCb = targetWidget.callback;
                            targetWidget.callback = function () {
                                if (origCb) origCb.apply(this, arguments);
                                setTimeout(() => syncConnectedSceneInput(true), 60);
                            };
                        }
                        return { url: modelUrl, filename: modelFilePath };
                    }
                    return null;
                };

                // Dynamic multi-input port manager for 🏛️3D Stage (v0.5.8.8):
                // - Strips hidden internal widget slots (like scene_json) from node.inputs so Vue 2.0 never hides index 4 or shows scene_json.
                // - "time date" is ALWAYS first (slot 0) on both input and output ports.
                // - Dynamic groups in order: stage_in* -> model_3d_in* -> camera_control*
                // - Uses fresh addInput/removeInput instances from the first changed slot onward + official disconnectInput/connect rebinding
                //   so Vue 2.0 never caches stale slot tooltips or hijacks wires.
                const ensureDynamicMultiInputs = () => {
                    if (node.type !== "RT3DStage" && node.type !== "Spark3DStage") return;
                    if (!Array.isArray(node.inputs)) return;
                    if (node._isUpdatingDynamicPorts) return;
                    node._isUpdatingDynamicPorts = true;

                    try {
                        // 0. Strip any hidden internal widget slots (e.g. scene_json) from node.inputs immediately!
                        const hiddenSlotNames = ["scene_json", "target_frame", "rendered_video_path", "rendered_frames_dir"];
                        for (let i = node.inputs.length - 1; i >= 0; i--) {
                            const inp = node.inputs[i];
                            if (inp && hiddenSlotNames.includes(inp.name)) {
                                if (typeof node.removeInput === "function") {
                                    node.removeInput(i);
                                } else {
                                    node.inputs.splice(i, 1);
                                }
                            } else if (inp) {
                                delete inp.widget;
                            }
                        }

                        // 1. Ensure output slot 0 is "time date", slot 1 "stage_out", slot 2 "audio_out" (0.8.7)
                        if (Array.isArray(node.outputs) && node.outputs.length >= 2) {
                            const tdOutIdx = node.outputs.findIndex(o => o && (o.name === "time date" || o.type === "TIME_DATA"));
                            if (tdOutIdx > 0) {
                                const [tdOut] = node.outputs.splice(tdOutIdx, 1);
                                node.outputs.unshift(tdOut);
                            }
                            while (node.outputs.length > 3 || (node.outputs.length === 3 && node.outputs[2]?.name !== "audio_out")) {
                                const remIdx = node.outputs.length - 1;
                                if (typeof node.disconnectOutput === "function") {
                                    try { node.disconnectOutput(remIdx); } catch (e) {}
                                }
                                if (typeof node.removeOutput === "function") {
                                    node.removeOutput(remIdx);
                                } else {
                                    node.outputs.pop();
                                }
                            }
                            if (node.outputs[0]) {
                                node.outputs[0].name = "time date";
                                node.outputs[0].label = "time date";
                                node.outputs[0].localized_name = "time date";
                                node.outputs[0].type = "TIME_DATA";
                            }
                            if (node.outputs[1]) {
                                node.outputs[1].name = "stage_out";
                                node.outputs[1].label = "stage_out";
                                node.outputs[1].localized_name = "stage_out";
                                node.outputs[1].type = "SCENE_DATA";
                            }
                            // 0.8.7: slot 2 is audio_out (the stage's audio_tracks as AUDIO); nodes saved before it get it
                            if (node.outputs.length === 2 && typeof node.addOutput === "function") node.addOutput("audio_out", "AUDIO");
                        }

                        // 2. Migrate any legacy scene_in* input slot names to stage_in*
                        for (const inp of node.inputs) {
                            if (!inp) continue;
                            delete inp.widget;
                            if (inp.name === "scene" || inp.name === "scene_in") {
                                inp.name = "stage_in";
                                inp.label = "stage_in";
                                inp.localized_name = "stage_in";
                                inp.type = "SCENE_DATA";
                            } else if (inp.name && inp.name.startsWith("scene_in_")) {
                                inp.name = inp.name.replace(/^scene_in_/, "stage_in_");
                                inp.label = inp.name;
                                inp.localized_name = inp.name;
                                inp.type = "SCENE_DATA";
                            } else if (inp.name === "time date" || inp.name === "time_data") {
                                inp.name = "time date";
                                inp.label = "time date";
                                inp.localized_name = "time date";
                                inp.type = "TIME_DATA";
                            }
                        }

                        const getSlotNum = (name, prefix) => {
                            if (name === prefix) return 0;
                            const m = String(name || "").match(new RegExp("^" + prefix + "_(\\d+)$"));
                            return m ? parseInt(m[1], 10) : 0;
                        };
                        const formatSlotName = (prefix, num) => (num <= 0 ? prefix : `${prefix}_${num}`);

                        const STAGE_IN_SLOT_TYPE = "SCENE_DATA,FILE_3D,FILE_3D_GLB,FILE_3D_FBX,FILE_3D_OBJ,FILE_3D_STL,FILE_3D_USDZ,MODEL_3D,MESH,TRIMESH,GLB,FBX,OBJ,PLY,SPLAT,3D_MODEL,STRING";
                        const CAM_CTRL_SLOT_TYPE = "RT_CAMERA_CONTROL";

                        // Migrate any legacy connected model_3d_in* slots to stage_in* and remove disconnected model_3d_in* slots
                        let maxStageSlotNum = -1;
                        for (const inp of node.inputs) {
                            if (inp && (inp.name === "stage_in" || (inp.name && inp.name.startsWith("stage_in_")))) {
                                maxStageSlotNum = Math.max(maxStageSlotNum, getSlotNum(inp.name, "stage_in"));
                            }
                        }
                        for (let i = node.inputs.length - 1; i >= 0; i--) {
                            const inp = node.inputs[i];
                            if (!inp) continue;
                            const n = inp.name || "";
                            if (n === "model_3d_in" || n.startsWith("model_3d_in_")) {
                                if (inp.link != null) {
                                    maxStageSlotNum += 1;
                                    const migratedName = formatSlotName("stage_in", maxStageSlotNum);
                                    inp.name = migratedName;
                                    inp.label = migratedName;
                                    inp.localized_name = migratedName;
                                    inp.type = STAGE_IN_SLOT_TYPE;
                                } else {
                                    if (typeof node.removeInput === "function") {
                                        node.removeInput(i);
                                    } else {
                                        node.inputs.splice(i, 1);
                                    }
                                }
                            }
                        }

                        // 3. Snapshot all current slots and their active upstream connections (by port name)
                        const activeConnectionsByPort = new Map();
                        const currentStageNames = [];
                        const currentCamCtrlNames = [];
                        const otherSlotDefs = [];

                        for (let i = 0; i < node.inputs.length; i++) {
                            const inp = node.inputs[i];
                            if (!inp) continue;
                            const n = inp.name || "";
                            if (hiddenSlotNames.includes(n)) continue;
                            if (inp.link != null && app.graph) {
                                const lk = getGraphLink(app.graph, inp.link);
                                if (lk) {
                                    activeConnectionsByPort.set(n, {
                                        portName: n,
                                        originId: lk.origin_id,
                                        originSlot: lk.origin_slot,
                                        linkId: inp.link,
                                        oldSlotIndex: i
                                    });
                                }
                            }
                            if (n === "time date" || n === "time_data") {
                                // Handled as slot 0
                            } else if (n === "stage_in" || n.startsWith("stage_in_")) {
                                currentStageNames.push({ name: n, connected: inp.link != null });
                            } else if (n === "camera_control" || n.startsWith("camera_control_")) {
                                currentCamCtrlNames.push({ name: n, connected: inp.link != null });
                            } else {
                                otherSlotDefs.push({ name: n, type: inp.type || "*", connected: inp.link != null });
                            }
                        }

                        const computeDesiredGroupDefs = (entries, prefix, slotType) => {
                            const connected = entries.filter(e => e.connected);
                            const usedNums = new Set(connected.map(c => getSlotNum(c.name, prefix)));
                            let freeNum = 0;
                            while (usedNums.has(freeNum)) {
                                freeNum++;
                            }
                            const freeName = formatSlotName(prefix, freeNum);
                            const allNames = [...connected.map(c => c.name), freeName];
                            allNames.sort((a, b) => getSlotNum(a, prefix) - getSlotNum(b, prefix));
                            return allNames.map(name => ({ name, type: slotType }));
                        };

                        const desiredDefs = [
                            { name: "time date", type: "TIME_DATA" },
                            ...computeDesiredGroupDefs(currentStageNames, "stage_in", STAGE_IN_SLOT_TYPE),
                            ...computeDesiredGroupDefs(currentCamCtrlNames, "camera_control", CAM_CTRL_SLOT_TYPE),
                            ...otherSlotDefs.map(o => ({ name: o.name, type: o.type }))
                        ];

                        // Find the first slot index where current node.inputs differs from desiredDefs
                        let firstChangedIdx = 0;
                        while (
                            firstChangedIdx < node.inputs.length &&
                            firstChangedIdx < desiredDefs.length &&
                            node.inputs[firstChangedIdx] &&
                            node.inputs[firstChangedIdx].name === desiredDefs[firstChangedIdx].name
                        ) {
                            const slot = node.inputs[firstChangedIdx];
                            const def = desiredDefs[firstChangedIdx];
                            slot.type = def.type;
                            slot.label = def.name;
                            slot.localized_name = def.name;
                            delete slot.widget;
                            firstChangedIdx++;
                        }

                        if (firstChangedIdx === desiredDefs.length && node.inputs.length === desiredDefs.length) {
                            return;
                        }

                        const savedNodeW = (node.size && node.size[0]) ? Math.max(560, node.size[0]) : defaultWidth;
                        const savedVpH = node._lockedViewportHeight || 530;

                        // Step A: Disconnect all connected slots at index >= firstChangedIdx from tail down to firstChangedIdx
                        for (let idx = node.inputs.length - 1; idx >= firstChangedIdx; idx--) {
                            if (node.inputs[idx] && node.inputs[idx].link != null && typeof node.disconnectInput === "function") {
                                try {
                                    node.disconnectInput(idx);
                                } catch (e) {}
                            }
                        }

                        // Step B: Remove all slots at index >= firstChangedIdx from tail down to firstChangedIdx
                        for (let idx = node.inputs.length - 1; idx >= firstChangedIdx; idx--) {
                            if (typeof node.removeInput === "function") {
                                try {
                                    node.removeInput(idx);
                                } catch (e) {
                                    node.inputs.splice(idx, 1);
                                }
                            } else {
                                node.inputs.splice(idx, 1);
                            }
                        }

                        // Step C: Add fresh slot instances from firstChangedIdx to desiredDefs.length - 1
                        for (let i = firstChangedIdx; i < desiredDefs.length; i++) {
                            const def = desiredDefs[i];
                            const newSlot = node.addInput(def.name, def.type);
                            const slotObj = newSlot || node.inputs[i];
                            if (slotObj) {
                                slotObj.name = def.name;
                                slotObj.label = def.name;
                                slotObj.localized_name = def.name;
                                slotObj.type = def.type;
                                delete slotObj.widget;
                            }
                        }

                        // Step D: Reconnect all previously connected ports that now live at index >= firstChangedIdx
                        if (app.graph) {
                            for (let i = firstChangedIdx; i < desiredDefs.length; i++) {
                                const def = desiredDefs[i];
                                const conn = activeConnectionsByPort.get(def.name);
                                if (!conn) continue;
                                const originNode = app.graph.getNodeById(conn.originId);
                                const targetSlotObj = node.inputs[i];
                                if (originNode && targetSlotObj && typeof originNode.connect === "function") {
                                    const savedType = targetSlotObj.type;
                                    const originOutType = originNode.outputs && originNode.outputs[conn.originSlot]
                                        ? originNode.outputs[conn.originSlot].type
                                        : null;
                                    try {
                                        window.__rtAllowInternalPortRebind = true;
                                        // Match origin output type (or keep RT_CAMERA_CONTROL / "*") so both LiteGraph and our type guard accept rebinding
                                        if (savedType === "RT_CAMERA_CONTROL" || savedType === "CAMERA_CONTROL") {
                                            targetSlotObj.type = originOutType || "RT_CAMERA_CONTROL";
                                        } else {
                                            targetSlotObj.type = "*";
                                        }
                                        originNode.connect(conn.originSlot, node, i);
                                    } catch (e) {
                                    } finally {
                                        window.__rtAllowInternalPortRebind = false;
                                        targetSlotObj.type = savedType;
                                    }
                                }
                            }

                            for (let s = 0; s < node.inputs.length; s++) {
                                const lid = node.inputs[s]?.link;
                                if (lid != null) {
                                    const lk = getGraphLink(app.graph, lid);
                                    if (lk) lk.target_slot = s;
                                }
                            }
                            app.graph.setDirtyCanvas(true, true);
                        }
                        node._lockedViewportHeight = savedVpH;
                        container.style.width = `${savedNodeW - 20}px`;
                        container.style.height = `${savedVpH}px`;
                        if (node.size) {
                            node.size[0] = savedNodeW;
                            node.size[1] = savedVpH + getSlotsTopSpace();
                        }
                    } finally {
                        node._isUpdatingDynamicPorts = false;
                    }
                };

                ensureDynamicMultiInputs();

                // Multi-input snapshot sync & disconnect cleanup for stage_in* and model_3d_in* (plus Scene Layers & Camera Shots selective stage_out sync)
                const syncConnectedSceneInput = (isReconnectEvent = false, isModelOnlyChange = false, seedBaselineOnly = false) => {
                    if (!node.inputs || !app.graph) return;
                    const iframe = container.querySelector("iframe") || document.getElementById(`keyframe-studio-iframe-${node.id}`);
                    if (!iframe || !iframe.contentWindow) return;

                    const connectedModels = [];
                    const connectedPortDescriptors = [];

                    // 1. Collect all connected stage_in* links (validating against app.graph.links)
                    const stagePortEntries = [];
                    for (let i = 0; i < node.inputs.length; i++) {
                        const inp = node.inputs[i];
                        if (!inp || inp.link == null) continue;
                        if (inp.name === "stage_in" || inp.name.startsWith("stage_in_") || inp.name === "scene_in" || inp.name.startsWith("scene_in_") || inp.name === "scene") {
                            const lk = getGraphLink(app.graph, inp.link);
                            const upN = lk ? app.graph.getNodeById(lk.origin_id) : null;
                            if (!lk || !upN) {
                                inp.link = null;
                                continue;
                            }
                            stagePortEntries.push({ portName: inp.name, linkId: inp.link });
                        }
                    }

                    if (!isModelOnlyChange) {
                        const sceneLinks = stagePortEntries.map(e => e.linkId);
                        const sig = stagePortEntries.map(e => `${e.portName}:${e.linkId}`).join(",");
                        if (sceneLinks.length > 0) {
                            {
                                const mergedObjects = [];
                                const mergedCameras = [];
                                const mergedShots = [];
                                const mergedUpstreamOverrides = { deletedIds: [], modifiedObjects: {} };
                                const mergeIntoUpstreamOverrides = (upLedger, idRemap = null) => {
                                    if (!upLedger || typeof upLedger !== "object") return;
                                    const rawDel = Array.isArray(upLedger.deletedIds) ? upLedger.deletedIds : (Array.isArray(upLedger.deletedUpstreamIds) ? upLedger.deletedUpstreamIds : []);
                                    for (const did of rawDel) {
                                        if (did && !mergedUpstreamOverrides.deletedIds.includes(did)) {
                                            mergedUpstreamOverrides.deletedIds.push(did);
                                        }
                                    }
                                    const rawMods = (upLedger.modifiedObjects && typeof upLedger.modifiedObjects === "object")
                                        ? upLedger.modifiedObjects
                                        : ((upLedger.objects && typeof upLedger.objects === "object") ? upLedger.objects : {});
                                    for (const [oid, patch] of Object.entries(rawMods)) {
                                        if (!oid || !patch || typeof patch !== "object") continue;
                                        const applyKey = (k) => {
                                            const prev = mergedUpstreamOverrides.modifiedObjects[k] || {};
                                            const next = { ...prev, ...JSON.parse(JSON.stringify(patch)) };
                                            if (prev.childTransforms || patch.childTransforms) {
                                                next.childTransforms = { ...(prev.childTransforms || {}), ...(patch.childTransforms ? JSON.parse(JSON.stringify(patch.childTransforms)) : {}) };
                                            }
                                            if (prev.childColors || patch.childColors) {
                                                next.childColors = { ...(prev.childColors || {}), ...(patch.childColors ? JSON.parse(JSON.stringify(patch.childColors)) : {}) };
                                            }
                                            if (prev.childLights || patch.childLights) {
                                                next.childLights = { ...(prev.childLights || {}), ...(patch.childLights ? JSON.parse(JSON.stringify(patch.childLights)) : {}) };
                                            }
                                            if (Array.isArray(prev.deletedChildNames) || Array.isArray(patch.deletedChildNames)) {
                                                next.deletedChildNames = Array.from(new Set([...(prev.deletedChildNames || []), ...(patch.deletedChildNames || [])]));
                                            }
                                            mergedUpstreamOverrides.modifiedObjects[k] = next;
                                        };
                                        if (idRemap && idRemap.has(oid)) {
                                            const mappedId = idRemap.get(oid);
                                            applyKey(mappedId);
                                            if (!String(mappedId).startsWith("up_cam_")) {
                                                applyKey(oid);
                                            }
                                        } else if (!String(oid).startsWith("director_cam_")) {
                                            applyKey(oid);
                                        }
                                    }
                                };
                                const usedIds = new Set();
                                const stageDescriptors = [];
                                let anyUpstreamStudio = false;

                                for (let sIdx = 0; sIdx < stagePortEntries.length; sIdx++) {
                                    const { portName, linkId } = stagePortEntries[sIdx];
                                    const link = getGraphLink(app.graph, linkId);
                                    if (!link) continue;
                                    const rawUpstreamNode = app.graph.getNodeById(link.origin_id);
                                    const upstreamNode = unwrapUpstreamStageNode(rawUpstreamNode);
                                    if (!upstreamNode) continue;

                                    const portObjIds = [];
                                    const portNonCamObjIds = [];
                                    const portUpstreamLayers = [];
                                    if (["RT3DStage", "Spark3DStage", "RTStageEdit", "StageEdit"].includes(upstreamNode.type)) {
                                        let upstreamScene = null;
                                        const isFromStageEdit = ["RTStageEdit", "StageEdit"].includes(upstreamNode.type);
                                        if (isFromStageEdit && typeof upstreamNode.getFilteredStageSceneDict === "function") {
                                            upstreamScene = upstreamNode.getFilteredStageSceneDict();
                                            if (!upstreamScene || upstreamScene._isStageEditDisconnected) {
                                                continue;
                                            }
                                        } else {
                                            try {
                                                const upIframe = getStudioNodeIframe(upstreamNode);
                                                if ((upstreamNode._isSceneRestored || upIframe?.contentWindow?.studioApp?.isReadyForSync) && upIframe?.contentWindow?.studioApp?.exportSceneJSON) {
                                                    const liveJson = upIframe.contentWindow.studioApp.exportSceneJSON({ forRuntimeStream: true });
                                                    if (liveJson && liveJson !== "{}") {
                                                        upstreamScene = sanitizeSceneDictInPlace(JSON.parse(liveJson));
                                                    }
                                                }
                                            } catch (e) {}

                                            if (!upstreamScene) {
                                                const rawUp = upstreamNode._savedSceneData
                                                           || upstreamNode.properties?.["spark_scene_data"]
                                                           || rtUnpackSceneJsonString(upstreamNode.widgets?.find(w => w.name === "scene_json")?.value);
                                                if (rawUp && rawUp !== "{}") {
                                                    try {
                                                        upstreamScene = sanitizeSceneDictInPlace(JSON.parse(rawUp));
                                                    } catch (e) {}
                                                }
                                            }
                                        }

                                        if (upstreamScene) {
                                            anyUpstreamStudio = true;
                                            // Studio lighting is never transferred via stage_out / stage_in
                                            const upCCMap = {};
                                            const upTotalF = upstreamScene.meta?.total_frames || 120;
                                            if (!isFromStageEdit && Array.isArray(upstreamNode.inputs)) {
                                                for (const uInp of upstreamNode.inputs) {
                                                    if (!uInp || uInp.link == null) continue;
                                                    if (uInp.name === "camera_control" || uInp.name.startsWith("camera_control_")) {
                                                        const uLk = getGraphLink(app.graph, uInp.link);
                                                        const ccNode = uLk ? app.graph.getNodeById(uLk.origin_id) : null;
                                                        if (ccNode) {
                                                            const pkt = evaluateCameraControlNodePacket(ccNode, upTotalF, upstreamScene.objects, uInp.name);
                                                            if (pkt) upCCMap[uInp.name] = pkt;
                                                        }
                                                    }
                                                }
                                            }

                                            const allLayers = Array.isArray(upstreamScene.scene_layers) ? upstreamScene.scene_layers : [];
                                            const enabledLayers = isFromStageEdit ? allLayers : allLayers.filter(l => l && l.enabled !== false);
                                            const disabledLayers = isFromStageEdit ? [] : allLayers.filter(l => l && l.enabled === false);

                                            const allShots = Array.isArray(upstreamScene.camera_shots) ? upstreamScene.camera_shots : [];
                                            const enabledShots = isFromStageEdit ? allShots : allShots.filter(s => s && s.enabled !== false);
                                            const doesCamMatchShot = (camObj, shotObj) => {
                                                if (!camObj || !shotObj) return false;
                                                if (shotObj.rootObjectName && camObj.rootObjectName && shotObj.rootObjectName !== camObj.rootObjectName) {
                                                    return false;
                                                }
                                                if (shotObj.cameraId && camObj.id === shotObj.cameraId) return true;
                                                if (shotObj.qualifiedCameraName && camObj.qualifiedName && shotObj.qualifiedCameraName === camObj.qualifiedName) return true;
                                                if (shotObj.cameraName && camObj.name === shotObj.cameraName && (!shotObj.rootObjectName || shotObj.rootObjectName === camObj.rootObjectName)) return true;
                                                return false;
                                            };
                                            const pickedCamIds = new Set(enabledShots.map(s => s.cameraId).filter(Boolean));

                                            const enabledLayerObjIds = new Set();
                                            const disabledLayerObjIds = new Set();
                                            for (const ul of enabledLayers) {
                                                if (Array.isArray(ul.objectIds)) {
                                                    for (const oid of ul.objectIds) enabledLayerObjIds.add(oid);
                                                }
                                            }
                                            for (const ul of disabledLayers) {
                                                if (Array.isArray(ul.objectIds)) {
                                                    for (const oid of ul.objectIds) disabledLayerObjIds.add(oid);
                                                }
                                            }

                                            const allUpObjs = (Array.isArray(upstreamScene.objects) ? [...upstreamScene.objects] : [])
                                                .filter(x => !(x && (x.type === "camera" || x.type === "camera_ref") && x.isFbxImported));
                                            const upFbxCameras = [];
                                            if (Array.isArray(upstreamScene.cameras)) {
                                                const seenStandaloneCamIds = new Set(allUpObjs.filter(x => x && (x.type === "camera" || x.type === "camera_ref")).map(x => x.id));
                                                for (const c of upstreamScene.cameras) {
                                                    if (!c || !c.id) continue;
                                                    if (c.isFbxImported) {
                                                        upFbxCameras.push(c);
                                                    } else if (!isFromStageEdit && !seenStandaloneCamIds.has(c.id)) {
                                                        allUpObjs.push(c);
                                                        seenStandaloneCamIds.add(c.id);
                                                    }
                                                }
                                            }

                                            // Determine parent Null IDs required by picked cameras
                                            const neededNullIds = new Set();
                                            for (const o of allUpObjs) {
                                                if (o && (o.type === "camera" || o.type === "camera_ref") && pickedCamIds.has(o.id)) {
                                                    let pid = o.parentId;
                                                    while (pid) {
                                                        neededNullIds.add(pid);
                                                        const pObj = allUpObjs.find(x => x && x.id === pid);
                                                        pid = pObj?.parentId || null;
                                                    }
                                                }
                                            }

                                            const noSceneLayersChecked = !isFromStageEdit && (allLayers.length > 0 && enabledLayers.length === 0);
                                            const idRemap = new Map();

                                            for (const o of allUpObjs) {
                                                if (!o || o.type === "camera_trajectory_curve" || o.type === "trajectory_control_point" || o.type === "trajectory_tangent_handle") continue;
                                                if (o.id === "grid_default" || o.type === "grid") continue;

                                                const isCam = (o.type === "camera" || o.type === "camera_ref");
                                                const isNull = (o.type === "null");

                                                // When upstream is RTStageEdit (`isFromStageEdit`), `upstreamScene.objects` is ALREADY precisely filtered by `stage_edit`!
                                                if (!isFromStageEdit) {
                                                    if (noSceneLayersChecked) {
                                                        if (enabledShots.length > 0) {
                                                            if (!(isCam && pickedCamIds.has(o.id)) && !(isNull && neededNullIds.has(o.id))) {
                                                                continue;
                                                            }
                                                        } else {
                                                            continue;
                                                        }
                                                    } else {
                                                        if (isCam) {
                                                            const isPickedByShot = pickedCamIds.has(o.id);
                                                            const isExplicitInEnabledLayer = enabledLayerObjIds.has(o.id);
                                                            if (pickedCamIds.size > 0 && !isPickedByShot && !isExplicitInEnabledLayer) {
                                                                continue;
                                                            }
                                                            if (disabledLayerObjIds.has(o.id) && !isPickedByShot) {
                                                                continue;
                                                            }
                                                        } else if (isNull) {
                                                            if (disabledLayerObjIds.has(o.id) && !neededNullIds.has(o.id)) continue;
                                                        } else {
                                                            if (o.hiddenBySceneLayer || (disabledLayerObjIds.has(o.id) && !enabledLayerObjIds.has(o.id))) continue;
                                                            if (disabledLayers.length > 0 && enabledLayerObjIds.size > 0 && !enabledLayerObjIds.has(o.id) && !(o.parentId && enabledLayerObjIds.has(o.parentId))) {
                                                                continue;
                                                            }
                                                        }
                                                    }
                                                }

                                                const copy = JSON.parse(JSON.stringify(o));
                                                copy.ignoreEmbeddedCameras = false;
                                                copy.isFromSceneIn = true;
                                                copy.sourcePortName = portName;
                                                const origId = copy.id;
                                                if (isCam && !String(copy.id).startsWith("up_cam_")) {
                                                    copy.id = `up_cam_${portName}_${copy.id}`;
                                                }
                                                if (usedIds.has(copy.id)) {
                                                    copy.id = `${copy.id}_s${sIdx + 1}`;
                                                }
                                                if (copy.parentId && idRemap.has(copy.parentId)) {
                                                    copy.parentId = idRemap.get(copy.parentId);
                                                }
                                                if (isCam && copy.targetObjectId && idRemap.has(copy.targetObjectId)) {
                                                    copy.targetObjectId = idRemap.get(copy.targetObjectId);
                                                }
                                                idRemap.set(origId, copy.id);
                                                usedIds.add(copy.id);
                                                portObjIds.push(copy.id);
                                                if (!isCam) portNonCamObjIds.push(copy.id);
                                                mergedObjects.push(copy);
                                                if (isCam) mergedCameras.push(copy);
                                            }

                                            // Sync FBX embedded cameras via mergedCameras (qualified by rootObjectName) without duplicating them as standalone cameras unless their parent FBX model was excluded
                                            const keptPortModelIds = new Set(mergedObjects.map(mo => mo.id));
                                            for (const fbxCam of upFbxCameras) {
                                                const isPicked = pickedCamIds.has(fbxCam.id) || enabledShots.some(s => doesCamMatchShot(fbxCam, s));
                                                const remappedRootId = (fbxCam.rootObjectId && idRemap.get(fbxCam.rootObjectId)) || fbxCam.rootObjectId || null;
                                                const remappedParentId = (fbxCam.parentId && idRemap.get(fbxCam.parentId)) || fbxCam.parentId || null;
                                                const parentModelPresent = (remappedRootId && keptPortModelIds.has(remappedRootId)) || (remappedParentId && keptPortModelIds.has(remappedParentId));
                                                if (parentModelPresent) {
                                                    const fbxCamCopy = JSON.parse(JSON.stringify(fbxCam));
                                                    fbxCamCopy.isFbxImported = true;
                                                    fbxCamCopy.isFromSceneIn = true;
                                                    fbxCamCopy.sourcePortName = portName;
                                                    if (remappedRootId) fbxCamCopy.rootObjectId = remappedRootId;
                                                    if (remappedParentId) fbxCamCopy.parentId = remappedParentId;
                                                    mergedCameras.push(fbxCamCopy);
                                                } else if (isPicked) {
                                                    // Parent FBX model was filtered out by Scene Layers / stage_edit, but a Shot picked this camera: promote to standalone camera
                                                    const promCopy = JSON.parse(JSON.stringify(fbxCam));
                                                    promCopy.isFbxImported = false;
                                                    promCopy.parentId = null;
                                                    promCopy.isFromSceneIn = true;
                                                    promCopy.sourcePortName = portName;
                                                    const origId = promCopy.id;
                                                    if (!String(promCopy.id).startsWith("up_cam_")) {
                                                        promCopy.id = `up_cam_${portName}_${promCopy.id}`;
                                                    }
                                                    if (usedIds.has(promCopy.id)) {
                                                        promCopy.id = `${promCopy.id}_s${sIdx + 1}`;
                                                    }
                                                    idRemap.set(origId, promCopy.id);
                                                    usedIds.add(promCopy.id);
                                                    portObjIds.push(promCopy.id);
                                                    mergedObjects.push(promCopy);
                                                    mergedCameras.push(promCopy);
                                                }
                                            }

                                            // Build upstream Scene Layer descriptors preserving each selected track's exact name, color, and remapped objectIds
                                            const assignedInPortLayers = new Set();
                                            for (let lIdx = 0; lIdx < enabledLayers.length; lIdx++) {
                                                const ul = enabledLayers[lIdx];
                                                if (!ul) continue;
                                                const remappedIds = (Array.isArray(ul.objectIds) ? ul.objectIds : [])
                                                    .map(oid => idRemap.get(oid) || (usedIds.has(oid) ? oid : null))
                                                    .filter(Boolean);
                                                for (const rid of remappedIds) assignedInPortLayers.add(rid);
                                                portUpstreamLayers.push({
                                                    id: `layer_port_${portName}_${ul.id || ul.name || (lIdx + 1)}`,
                                                    upstreamLayerId: ul.id || null,
                                                    name: ul.name || `Layer${lIdx + 1}`,
                                                    color: ul.color || null,
                                                    enabled: true,
                                                    objectIds: remappedIds,
                                                    sourcePort: portName,
                                                    isFromStageIn: true
                                                });
                                            }
                                            // If any non-camera objects from this port were unassigned in upstream, attach them to the first upstream layer (or create a fallback layer if upstream had no layers)
                                            const unassignedNonCam = portNonCamObjIds.filter(oid => !assignedInPortLayers.has(oid));
                                            if (unassignedNonCam.length > 0) {
                                                if (portUpstreamLayers.length > 0) {
                                                    for (const uoid of unassignedNonCam) {
                                                        if (!portUpstreamLayers[0].objectIds.includes(uoid)) {
                                                            portUpstreamLayers[0].objectIds.push(uoid);
                                                        }
                                                    }
                                                } else if (!isFromStageEdit && !noSceneLayersChecked) {
                                                    portUpstreamLayers.push({
                                                        id: `layer_port_${portName}`,
                                                        upstreamLayerId: null,
                                                        name: "Layer1",
                                                        color: null,
                                                        enabled: true,
                                                        objectIds: unassignedNonCam,
                                                        sourcePort: portName,
                                                        isFromStageIn: true
                                                    });
                                                }
                                            }

                                            // Collect enabled Camera Shots with their embedded Camera Control packets
                                            for (const sh of enabledShots) {
                                                const shCopy = JSON.parse(JSON.stringify(sh));
                                                if (shCopy.cameraId && idRemap.has(shCopy.cameraId)) {
                                                    shCopy.cameraId = idRemap.get(shCopy.cameraId);
                                                }
                                                let embeddedPkts = Array.isArray(shCopy.embeddedControlPackets) ? [...shCopy.embeddedControlPackets] : [];
                                                if (!isFromStageEdit && Array.isArray(shCopy.appliedPorts) && shCopy.appliedPorts.length > 0 && Object.keys(upCCMap).length > 0) {
                                                    const refreshedPkts = [];
                                                    const effSt = shCopy._fullSrcStart !== undefined ? shCopy._fullSrcStart : shCopy.start;
                                                    const effEd = shCopy._fullSrcEnd !== undefined ? shCopy._fullSrcEnd : shCopy.end;
                                                    for (const pName of shCopy.appliedPorts) {
                                                        const srcPkt = upCCMap[pName] || embeddedPkts.find(ep => ep && ep._portName === pName);
                                                        if (srcPkt) {
                                                            const pktClone = JSON.parse(JSON.stringify(srcPkt));
                                                            pktClone._portName = pName;
                                                            if (effSt !== undefined) pktClone.start = effSt;
                                                            if (effEd !== undefined) pktClone.end = effEd;
                                                            refreshedPkts.push(pktClone);
                                                        }
                                                    }
                                                    if (refreshedPkts.length > 0) {
                                                        embeddedPkts = refreshedPkts;
                                                    }
                                                }
                                                for (const pkt of embeddedPkts) {
                                                    if (!pkt || typeof pkt !== "object") continue;
                                                    const rawTid = pkt.target?.id || pkt.target_id || "";
                                                    if (rawTid && idRemap.has(rawTid)) {
                                                        const mappedTid = idRemap.get(rawTid);
                                                        pkt.target_id = mappedTid;
                                                        if (pkt.target && typeof pkt.target === "object") {
                                                            pkt.target.id = mappedTid;
                                                        }
                                                    }
                                                }
                                                shCopy.embeddedControlPackets = embeddedPkts;
                                                shCopy.isFromStageIn = true;
                                                shCopy.sourcePortName = portName;
                                                mergedShots.push(shCopy);
                                            }
                                            mergeIntoUpstreamOverrides(
                                                upstreamScene.cumulative_overrides || upstreamScene.local_overrides || upstreamScene.upstream_overrides || null,
                                                idRemap
                                            );
                                        }
                                        const desc = {
                                            portName,
                                            type: "stage_in",
                                            objectIds: portObjIds,
                                            upstreamLayers: portUpstreamLayers
                                        };
                                        stageDescriptors.push(desc);
                                        connectedPortDescriptors.push(desc);
                                    } else {
                                        const mInfo = extractUpstream3DLoaderModel(upstreamNode);
                                        if (mInfo) {
                                            connectedModels.push({ ...mInfo, portName });
                                            const mDesc = {
                                                portName,
                                                type: "model_3d_in",
                                                filename: mInfo.filename || mInfo.url,
                                                objectIds: []
                                            };
                                            stageDescriptors.push(mDesc);
                                            connectedPortDescriptors.push(mDesc);
                                        } else {
                                            const mDesc = {
                                                portName,
                                                type: "model_3d_in",
                                                objectIds: []
                                            };
                                            stageDescriptors.push(mDesc);
                                            connectedPortDescriptors.push(mDesc);
                                        }
                                    }
                                }

                                node._lastStagePortDescriptors = stageDescriptors;
                                node._lastImportedSceneLinkId = sig;
                                const useSeedBaseline = !!(seedBaselineOnly || (node._hasRestoredSavedScene && !node._hasCompletedInitialUpstreamBaselineSeed));
                                if (anyUpstreamStudio) {
                                    if (node._hasRestoredSavedScene && !node._hasCompletedInitialUpstreamBaselineSeed) {
                                        node._hasCompletedInitialUpstreamBaselineSeed = true;
                                    }
                                    iframe.contentWindow.postMessage({
                                        type: useSeedBaseline ? "SEED_UPSTREAM_SCENE_BASELINE" : "IMPORT_SCENE_IN_SNAPSHOT",
                                        scene_dict: {
                                            objects: mergedObjects,
                                            cameras: mergedCameras,
                                            camera_shots: mergedShots,
                                            connected_ports: stageDescriptors,
                                            upstream_overrides: mergedUpstreamOverrides
                                        }
                                    }, "*");
                                } else if (!useSeedBaseline) {
                                    iframe.contentWindow.postMessage({
                                        type: "CLEAR_SCENE_IN_SNAPSHOT"
                                    }, "*");
                                }
                            }
                        } else if (!seedBaselineOnly) {
                            node._lastImportedSceneLinkId = null;
                            node._lastStagePortDescriptors = [];
                            iframe.contentWindow.postMessage({
                                type: "CLEAR_SCENE_IN_SNAPSHOT"
                            }, "*");
                        }
                    } else {
                        if (Array.isArray(node._lastStagePortDescriptors) && node._lastStagePortDescriptors.length > 0) {
                            connectedPortDescriptors.push(...node._lastStagePortDescriptors);
                        } else {
                            for (const sp of stagePortEntries) {
                                connectedPortDescriptors.push({
                                    portName: sp.portName,
                                    type: "stage_in",
                                    objectIds: []
                                });
                            }
                        }
                    }



                    iframe.contentWindow.postMessage({
                        type: "SYNC_EXTERNAL_MODEL_URLS",
                        models: connectedModels
                    }, "*");

                    iframe.contentWindow.postMessage({
                        type: "SYNC_STAGE_PORT_LAYERS",
                        connected_ports: connectedPortDescriptors
                    }, "*");
                };

                // Helper to resolve time & resolution settings from upstream `time set` node via `time date` port (or chained via `stage_in`)
                const resolveTimeAndResolutionSource = () => {
                    let sourceNode = node;
                    const visited = new Set();

                    while (sourceNode && sourceNode.inputs && app.graph && !visited.has(sourceNode.id)) {
                        visited.add(sourceNode.id);
                        const tdSlot = sourceNode.findInputSlot ? (sourceNode.findInputSlot("time date") !== -1 ? sourceNode.findInputSlot("time date") : sourceNode.findInputSlot("time_data")) : -1;
                        const stSlot = sourceNode.findInputSlot ? sourceNode.findInputSlot("stage_in") : -1;

                        let activeSlot = -1;
                        if (tdSlot !== -1 && sourceNode.inputs[tdSlot]?.link != null) {
                            activeSlot = tdSlot;
                        } else if (stSlot !== -1 && sourceNode.inputs[stSlot]?.link != null) {
                            activeSlot = stSlot;
                        }

                        if (activeSlot !== -1 && sourceNode.inputs[activeSlot]?.link != null) {
                            const link = getGraphLink(app.graph, sourceNode.inputs[activeSlot].link);
                            const rawUp = link ? app.graph.getNodeById(link.origin_id) : null;
                            const upNode = unwrapUpstreamStageNode(rawUp) || rawUp;
                            if (upNode) {
                                sourceNode = upNode;
                                if (!upNode.__rtTimeHookedFor) upNode.__rtTimeHookedFor = new Set();
                                if (!upNode.__rtTimeHookedFor.has(node.id)) {
                                    upNode.__rtTimeHookedFor.add(node.id);
                                    ["start", "end", "total_frames", "fps", "width", "height"].forEach(wName => {
                                        const uw = upNode.widgets?.find(item => item.name === wName);
                                        if (uw) {
                                            const origCb = uw.callback;
                                            uw.callback = function () {
                                                if (origCb) origCb.apply(this, arguments);
                                                syncTimeSettings();
                                                syncAspectRatio();
                                            };
                                        }
                                    });
                                }
                                continue;
                            }
                        }
                        break;
                    }

                    if (sourceNode && sourceNode !== node && sourceNode.widgets) {
                        const startW = sourceNode.widgets.find(item => item.name === "start" || item.name === "start_frame");
                        const endW = sourceNode.widgets.find(item => item.name === "end" || item.name === "end_frame" || item.name === "total_frames");
                        const fpsW = sourceNode.widgets.find(item => item.name === "fps");
                        const wW = sourceNode.widgets.find(item => item.name === "width");
                        const hW = sourceNode.widgets.find(item => item.name === "height");
                        if (startW || endW || fpsW || wW || hW) {
                            const sVal = startW ? Math.max(0, parseInt(startW.value, 10) || 0) : 0;
                            const eVal = endW ? Math.max(sVal + 1, parseInt(endW.value, 10) || 120) : 120;
                            return {
                                external: true,
                                startFrame: sVal,
                                endFrame: eVal,
                                totalFrames: eVal,
                                fps: fpsW ? parseInt(fpsW.value, 10) || 24 : 24,
                                width: wW ? parseInt(wW.value, 10) || 1280 : 1280,
                                height: hW ? parseInt(hW.value, 10) || 720 : 720
                            };
                        }
                    }

                    return {
                        external: false,
                        startFrame: 0,
                        endFrame: 120,
                        totalFrames: 120,
                        fps: 24,
                        width: 1280,
                        height: 720
                    };
                };

                const syncTimeSettings = () => {
                    const { external, startFrame, endFrame, totalFrames, fps } = resolveTimeAndResolutionSource();
                    // 0.8.5: only an upstream time date (or a chained stage_in) sets the range — and then it wins.
                    // Without one the stage keeps its own range (playback bar start/end, agent set_timeline).
                    if (!external) {
                        try {
                            iframe.contentWindow?.postMessage({ type: "UPDATE_TIME_SETTINGS", time_locked: false, unlock_only: true }, "*");
                        } catch (e) {}
                        try { iframe.contentWindow?.studioApp?.setTimeRangeLock?.(false); } catch (e) {}
                        return;
                    }
                    try {
                        iframe.contentWindow?.postMessage({
                            type: "UPDATE_TIME_SETTINGS",
                            start_frame: startFrame,
                            end_frame: endFrame,
                            total_frames: totalFrames,
                            fps: fps,
                            from_external_sync: true,
                            time_locked: true
                        }, "*");
                    } catch (e) {}

                    try {
                        if (iframe.contentWindow?.studioApp) {
                            iframe.contentWindow.studioApp.setTimeRangeLock?.(true);
                            iframe.contentWindow.studioApp.setTotalFrames(totalFrames, fps, true, startFrame);
                        }
                    } catch (e) {}
                };

                const syncAspectRatio = () => {
                    const { external, width, height } = resolveTimeAndResolutionSource();
                    if (!external) return;  // 0.8.5: without an upstream time date the scene keeps its own frame size
                    try {
                        iframe.contentWindow?.postMessage({
                            type: "UPDATE_ASPECT_RATIO",
                            width: width,
                            height: height
                        }, "*");
                    } catch (e) {}
                };

                const origOnConnectionsChange = node.onConnectionsChange;
                node.onConnectionsChange = function (type, index, connected, link_info) {
                    if (origOnConnectionsChange) origOnConnectionsChange.apply(this, arguments);
                    if (node._isUpdatingDynamicPorts) return;

                    // Ignore graph-building connection events fired while ComfyUI is still configuring the node
                    if (node._isConfiguringNode) {
                        setTimeout(() => ensureDynamicMultiInputs(), 0);
                        return;
                    }

                    // LiteGraph.OUTPUT === 2: An output port (e.g. stage_out) on THIS node was connected/disconnected.
                    if (type === 2) {
                        try {
                            const upIframe = getStudioNodeIframe(node);
                            // v0.7.2: never snapshot a studio that has not restored its saved scene yet
                            if (node._isSceneRestored && upIframe?.contentWindow?.studioApp?.exportSceneJSON) {
                                const latestJson = upIframe.contentWindow.studioApp.exportSceneJSON();
                                if (latestJson && latestJson !== "{}") {
                                    node._savedSceneData = latestJson;
                                    if (node.properties) {
                                        delete node.properties["spark_scene_data"];
                                        delete node.properties["scene_json"];
                                    }
                                    const jsonW = node.widgets?.find(w => w.name === "scene_json");
                                    if (jsonW) jsonW.value = latestJson;
                                }
                            }
                        } catch (e) {}
                        if (link_info && link_info.target_id != null && app.graph) {
                            const targetNode = app.graph.getNodeById(link_info.target_id);
                            if (targetNode) {
                                setTimeout(() => {
                                    if (typeof targetNode.syncFromStageIn === "function") targetNode.syncFromStageIn();
                                    if (typeof targetNode.syncConnectedSceneInput === "function") targetNode.syncConnectedSceneInput(true, false, false);
                                    if (typeof targetNode.syncShotsFromStageIn === "function") targetNode.syncShotsFromStageIn();
                                }, 20);
                            }
                        }
                        scheduleGraphStageSync();
                        return;
                    }

                    // LiteGraph.INPUT === 1: An input port on THIS node was connected or disconnected.
                    const changedInputName = (node.inputs && node.inputs[index]) ? (node.inputs[index].name || "") : "";
                    setTimeout(() => ensureDynamicMultiInputs(), 0);

                    const isStageInChange = !changedInputName || (changedInputName === "stage_in" || changedInputName.startsWith("stage_in_") || changedInputName === "scene_in" || changedInputName.startsWith("scene_in_") || changedInputName === "scene");
                    const isModelInChange = (changedInputName === "model_3d_in" || changedInputName.startsWith("model_3d_in_"));
                    const isCamInChange = (changedInputName === "camera_in" || changedInputName === "solved_camera_in");
                    const isCamCtrlChange = (changedInputName === "camera_control" || changedInputName.startsWith("camera_control_") || changedInputName === "camera_data");
                    const isTimeChange = (changedInputName === "time date" || changedInputName === "time_data" || isStageInChange);

                    if (isStageInChange) {
                        node._lastImportedSceneLinkId = null;
                        node._hasRestoredNonCameraObjects = false;
                        node._hasRestoredSavedScene = false;
                        node._hasCompletedInitialUpstreamBaselineSeed = false;
                    }
                    if (isCamInChange) {
                        node._lastImportedCameraLinkId = null;
                        node._hasRestoredCameraInState = false;
                    }

                    setTimeout(() => {
                        if (isTimeChange) {
                            syncTimeSettings();
                            syncAspectRatio();
                        }
                        if (isCamInChange || isCamCtrlChange) {
                            syncConnectedCameraInputs(isCamInChange && !!connected);
                        }
                        if (isStageInChange) {
                            syncConnectedSceneInput(true, false, false);
                        } else if (isModelInChange) {
                            syncConnectedSceneInput(false, true, false);
                        }
                        scheduleGraphStageSync();
                    }, 30);
                };

                node.syncConnectedCameraInputs = syncConnectedCameraInputs;
                node.syncConnectedSceneInput = syncConnectedSceneInput;
                node.ensureDynamicMultiInputs = ensureDynamicMultiInputs;
                node.syncTimeSettings = syncTimeSettings;
                node.syncAspectRatio = syncAspectRatio;

                iframe.addEventListener("load", () => {
                    setTimeout(syncAspectRatio, 250);
                    setTimeout(syncTimeSettings, 300);
                });

                // 9. Synchronize scene data from 3D Studio to node & handle scene requests
                const handleMessage = (e) => {
                    if (e.source === iframe.contentWindow) {
                        if (e.data?.type === "STUDIO_FOCUSED") {
                            window._activeSparkStudioNodeId = node.id;
                            window.__rtScheduleLiveStateReport?.(node.id);
                            return;
                        }
                        if (e.data?.type === "STUDIO_READY" || e.data?.type === "REQUEST_INITIAL_SCENE_DATA") {
                            node._isStudioReady = true;
                            node._hasDeliveredInitScene = true;
                            const rawData = node._savedSceneData 
                                         || node.properties?.["spark_scene_data"] 
                                         || node.properties?.["scene_json"] 
                                         || rtUnpackSceneJsonString(node.widgets?.find(w => w.name === "scene_json")?.value);
                            let parsed = null;
                            if (rawData && typeof rawData === "string" && rawData.trim() !== "" && rawData.trim() !== "{}") {
                                try {
                                    parsed = sanitizeSceneDictInPlace(JSON.parse(rawData));
                                } catch (err) {}
                            }
                            if (parsed) {
                                const allObjs = Array.isArray(parsed.objects) ? parsed.objects : [];
                                const allCams = Array.isArray(parsed.cameras) ? [...parsed.cameras] : [];
                                const allCurves = Array.isArray(parsed.path_curves) ? parsed.path_curves : [];
                                if (parsed.camera) allCams.push(parsed.camera);
                                const hasSavedContent = !!(allObjs.length > 0 || allCams.length > 0 || allCurves.length > 0 || parsed.meta);
                                node._hasRestoredSavedScene = hasSavedContent;
                                node._hasRestoredNonCameraObjects = hasSavedContent || allObjs.some(
                                    o => o && o.type !== "camera" && o.type !== "camera_ref" && o.type !== "grid" && o.id !== "grid_default" && o.type !== "null"
                                );
                                node._hasRestoredCameraInState = !!(
                                    parsed.camera_in_deleted ||
                                    hasSavedContent ||
                                    allObjs.some(o => o && (o.isFromCameraIn || String(o.id).startsWith("cam_in_") || o.id === "camera_in_director_cam")) ||
                                    allCams.some(c => c && (c.isFromCameraIn || String(c.id).startsWith("cam_in_") || c.id === "camera_in_director_cam"))
                                );
                                if (node._hasRestoredNonCameraObjects && Array.isArray(node.inputs)) {
                                    const sLinks = [];
                                    for (const inp of node.inputs) {
                                        if (!inp || inp.link == null) continue;
                                        if (inp.name === "stage_in" || inp.name.startsWith("stage_in_") || inp.name === "scene_in" || inp.name.startsWith("scene_in_") || inp.name === "scene") {
                                            sLinks.push(inp.link);
                                        }
                                    }
                                    if (sLinks.length > 0) {
                                        node._lastImportedSceneLinkId = sLinks.join(",");
                                    }
                                }
                            }
                            iframe.contentWindow?.postMessage({
                                type: "INIT_SCENE_DATA",
                                scene_dict: parsed
                            }, "*");
                            if (parsed) node._projLink?.onScene(parsed);
                        } else if (e.data?.type === "TARGET_PICKED") {
                            const allNodes = app.graph?._nodes || [];
                            for (const n of allNodes) {
                                if (n && (n.type === "RTCameraControl" || n.type === "CameraControl") && typeof n.onStageTargetPicked === "function") {
                                    if ((e.data.source_node_id != null && n.id === e.data.source_node_id) || (e.data.source_node_id == null && n._ccState?._isPickingTarget)) {
                                        n.onStageTargetPicked({
                                            id: e.data.id,
                                            name: e.data.name,
                                            pos: e.data.pos || [0, 1.22, 0]
                                        });
                                    }
                                }
                            }
                            return;
                        } else if (e.data?.type === "TARGET_PICK_CANCELLED") {
                            const allNodes = app.graph?._nodes || [];
                            for (const n of allNodes) {
                                if (n && (n.type === "RTCameraControl" || n.type === "CameraControl") && typeof n.onStageTargetPickCancelled === "function") {
                                    if (e.data.source_node_id == null || n.id === e.data.source_node_id) {
                                        n.onStageTargetPickCancelled();
                                    }
                                }
                            }
                            return;
                        } else if (e.data?.type === "SHOT_TRACK_RANGE_UPDATED") {
                            const appliedPorts = Array.isArray(e.data.appliedPorts) ? e.data.appliedPorts : [];
                            if (appliedPorts.length > 0 && Array.isArray(node.inputs) && app.graph?.links) {
                                for (const pName of appliedPorts) {
                                    const inp = node.inputs.find(it => it && it.name === pName);
                                    if (inp && inp.link != null) {
                                        const lk = getGraphLink(app.graph, inp.link);
                                        const ccNode = lk ? app.graph.getNodeById(lk.origin_id) : null;
                                        if (ccNode && typeof ccNode.setCameraRangeFromStage === "function") {
                                            ccNode.setCameraRangeFromStage(e.data.start, e.data.end);
                                        }
                                    }
                                }
                            }
                            return;
                        } else if (e.data?.type === "SCENE_RESTORED_ACK") {
                            node._isSceneRestored = true;
                            node._isConfiguringNode = false;
                            if (node.type === "RT3DStage" || node.type === "Spark3DStage") {
                                iframe.contentWindow?.postMessage({ type: "SET_WORKSPACE_ROLE_MODE", role: "stage" }, "*");
                            } else {
                                iframe.contentWindow?.postMessage({ type: "SET_WORKSPACE_ROLE_MODE", role: "director" }, "*");
                            }
                            setTimeout(() => {
                                if (node.syncConnectedCameraInputs) node.syncConnectedCameraInputs(false);
                                if (node.syncConnectedSceneInput) node.syncConnectedSceneInput(true, false, !!node._hasRestoredSavedScene);
                                propagateDownstreamFromNode(node, new Set(), true);
                                window.__rtScheduleLiveStateReport?.(node.id);
                            }, 50);
                        } else if (e.data?.type === "SCENE_KEYFRAME_UPDATE") {
                            // CRITICAL ANTI-CLOBBER PROTECTION:
                            // Never allow premature empty scene broadcast to overwrite loaded workflow!
                            if (!node._isSceneRestored && node._savedSceneData) {
                                return;
                            }
                            const jsonWidget = node.widgets?.find(w => w.name === "scene_json");
                            if (jsonWidget && e.data.json && jsonWidget.value !== e.data.json) {
                                jsonWidget.value = e.data.json;
                            }
                            if (e.data.json) {
                                if (node.properties) {
                                    delete node.properties["spark_scene_data"];
                                    delete node.properties["scene_json"];
                                }
                                node._savedSceneData = e.data.json;
                                // S1: a linked stage saves into its project while it holds the lock
                                node._projLink?.onUpdate(e.data.json, !!(e.data.is_user_edit || e.data.is_undo_redo));
                            }
                            window.__rtScheduleLiveStateReport?.(node.id);
                            // 仅当用户在当前会话中真正手动操作了上游面板 (is_user_edit) 或级联同步 (is_cascade_sync) 时，才向下游推送增量更新！
                            const shouldPropagateDownstream = !e.data.suppress_downstream_sync && !!(e.data.is_user_edit || e.data.is_cascade_sync || e.data.is_undo_redo);
                            if (shouldPropagateDownstream && (node.type === "RT3DStage" || node.type === "Spark3DStage")) {
                                const allNodes = app.graph?._nodes || [];
                                for (const downNode of allNodes) {
                                    if (!downNode || downNode === node) continue;
                                    const hasLinkFromUs = Array.isArray(downNode.inputs) && downNode.inputs.some(inp => {
                                        if (!inp || inp.link == null) return false;
                                        const l = getGraphLink(app.graph, inp.link);
                                        return l && l.origin_id === node.id;
                                    });
                                    if (hasLinkFromUs) {
                                        if (typeof downNode.syncFromStageIn === "function") {
                                            downNode.syncFromStageIn();
                                        }
                                        if (typeof downNode.syncConnectedSceneInput === "function") {
                                            downNode.syncConnectedSceneInput(true);
                                        }
                                        if (typeof downNode.syncShotsFromStageIn === "function") {
                                            downNode.syncShotsFromStageIn();
                                        }
                                    }
                                }
                            }
                        } else if (e.data?.type === "STUDIO_PLAYBACK_STATE") {
                            const allNodes = app.graph?._nodes || [];
                            const audioNodes = allNodes.filter(n => n && (n.type === "RTAudioCurve" || n.type === "AudioCurve"));
                            if (audioNodes.length > 0) {
                                const activePorts = Array.isArray(e.data.activeAudioControlPorts) ? e.data.activeAudioControlPorts : [];
                                const activePortSet = new Set(activePorts);
                                const eligibleAudioNodes = new Set();
                                if (e.data.isPlaying && e.data.audioSync && activePortSet.size > 0 && Array.isArray(node.inputs) && app.graph) {
                                    for (const inp of node.inputs) {
                                        if (!inp || inp.link == null || !activePortSet.has(inp.name)) continue;
                                        const lk = getGraphLink(app.graph, inp.link);
                                        const rawCC = lk ? app.graph.getNodeById(lk.origin_id) : null;
                                        const ccNode = unwrapUpstreamStageNode(rawCC) || rawCC;
                                        if (!ccNode || (ccNode.type !== "RTCameraControl" && ccNode.type !== "CameraControl")) continue;
                                        for (const ccInp of (ccNode.inputs || [])) {
                                            if (!ccInp || ccInp.link == null || ccInp.name === "camera_solver") continue;
                                            const cLk = getGraphLink(app.graph, ccInp.link);
                                            const rawUp = cLk ? app.graph.getNodeById(cLk.origin_id) : null;
                                            const aNode = unwrapUpstreamStageNode(rawUp) || rawUp;
                                            if (aNode && (aNode.type === "RTAudioCurve" || aNode.type === "AudioCurve")) {
                                                eligibleAudioNodes.add(aNode);
                                            }
                                        }
                                    }
                                }
                                const shouldPlayAudio = !!(e.data.isPlaying && e.data.audioSync && eligibleAudioNodes.size > 0);
                                const fps = Math.max(1, Number(e.data.fps) || 24);
                                const sFrame = Number(e.data.startFrame) || 0;
                                const cFrame = Number(e.data.currentFrame) || 0;
                                const offsetSec = Math.max(0, (cFrame - sFrame) / fps);
                                for (const aNode of audioNodes) {
                                    if (shouldPlayAudio && eligibleAudioNodes.has(aNode)) {
                                        const takingOverFromManual = (aNode._playbackSource !== "stage" || aNode._controlledByStageId !== node.id);
                                        if (takingOverFromManual || !aNode._isPlayingAudio || e.data.isLoopRestart || e.data.isSeek) {
                                            aNode.startStudioSyncedAudio?.(offsetSec, node.id);
                                        }
                                    } else {
                                        aNode.stopStudioSyncedAudio?.(node.id);
                                    }
                                }
                            }
                        }
                    }
                };
                window.addEventListener("message", handleMessage);

                // Cleanup on node remove
                const origOnRemoved = node.onRemoved;
                node.onRemoved = function () {
                    window.removeEventListener("message", handleMessage);
                    node._projLink?.onRemoved();
                    if (origOnRemoved) {
                        origOnRemoved.apply(this, arguments);
                    }
                    scheduleGraphStageSync();
                };
            };
        }


        if (nodeData.name === "RTTimeSet") {
            const normalizeTimeSetNode = (nodeInst, info = null) => {
                if (Array.isArray(nodeInst.outputs) && nodeInst.outputs[0]) {
                    nodeInst.outputs[0].name = "time date";
                    nodeInst.outputs[0].label = "time date";
                    nodeInst.outputs[0].type = "TIME_DATA";
                }
                if (Array.isArray(nodeInst.widgets)) {
                    nodeInst.widgets = nodeInst.widgets.filter(w => !w || w.name !== "total_frames");
                    if (info && Array.isArray(info.widgets_values) && info.widgets_values.length === 4) {
                        const [oldTf, oldFps, oldW, oldH] = info.widgets_values;
                        const setW = (n, v) => { const w = nodeInst.widgets.find(x => x && x.name === n); if (w) w.value = v; };
                        setW("start", 0);
                        setW("end", parseInt(oldTf, 10) || 120);
                        setW("fps", parseInt(oldFps, 10) || 24);
                        setW("width", parseInt(oldW, 10) || 1280);
                        setW("height", parseInt(oldH, 10) || 720);
                    }
                }
            };
            const origTimeSetConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function (info) {
                if (origTimeSetConfigure) origTimeSetConfigure.apply(this, arguments);
                normalizeTimeSetNode(this, info);
            };
            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                normalizeTimeSetNode(this, null);
                this.setSize([260, 175]);
                const broadcastTimeSetChange = () => {
                    const startW = this.widgets?.find(item => item.name === "start");
                    const endW = this.widgets?.find(item => item.name === "end");
                    if (startW && endW) {
                        const sVal = Math.max(0, parseInt(startW.value, 10) || 0);
                        if ((parseInt(endW.value, 10) || 0) <= sVal) endW.value = sVal + 1;
                    }
                    for (const n of (app.graph?._nodes || [])) {
                        if (n && ["RT3DStage", "Spark3DStage"].includes(n.type)) {
                            n.syncTimeSettings?.();
                            n.syncAspectRatio?.();
                        }
                    }
                };
                ["start", "end", "fps", "width", "height"].forEach(wName => {
                    const w = this.widgets?.find(item => item.name === wName);
                    if (w) {
                        const origCb = w.callback;
                        w.callback = function () {
                            if (origCb) origCb.apply(this, arguments);
                            setTimeout(broadcastTimeSetChange, 20);
                        };
                    }
                });
            };
        }

        if (nodeData.name === "RTCameraControl" || nodeData.name === "CameraControl") {
            const CHANNEL_META = {
                cam_pos_x: { label: "cam_pos_x", min: -50, max: 50, step: 0.1, precision: 2, def: 0.0 },
                cam_pos_y: { label: "cam_pos_y", min: -50, max: 50, step: 0.1, precision: 2, def: 0.0 },
                cam_pos_z: { label: "cam_pos_z", min: -50, max: 50, step: 0.1, precision: 2, def: 0.0 },
                cam_rot_x: { label: "cam_rot_x", min: -180, max: 180, step: 1.0, precision: 1, def: 0.0 },
                cam_rot_y: { label: "cam_rot_y", min: -180, max: 180, step: 1.0, precision: 1, def: 0.0 },
                cam_rot_z: { label: "cam_rot_z", min: -180, max: 180, step: 1.0, precision: 1, def: 0.0 },
                cam_fov:   { label: "cam_fov",   min: 10,   max: 120, step: 1.0, precision: 1, def: 50.0 },
                Focus:     { label: "Focus",     min: 0.3,  max: 100, step: 0.1, precision: 2, def: 3.8 },
                cam_focus: { label: "Focus",     min: 0.3,  max: 100, step: 0.1, precision: 2, def: 3.8 }
            };
            const VALUE_CHANNEL_OPTIONS = ["cam_pos_x", "cam_pos_y", "cam_pos_z", "cam_rot_x", "cam_rot_y", "cam_rot_z", "cam_fov", "Focus"];
            const MOTION_SCRIPT_MAP = {
                reset: "reset (重置)",
                dolly_in: "dolly_in (推镜)",
                dolly_out: "dolly_out (拉镜)",
                orbit: "orbit (环绕)",
                pan_left: "pan_left (左摇)",
                pan_right: "pan_right (右摇)",
                pedestal: "pedestal (升降)",
                tilt_up: "tilt_up (上仰)",
                tilt_down: "tilt_down (下俯)",
                follow: "follow (跟随)",
                hitchcock: "hitchcock (希区柯克变焦)",
                shake: "shake (手持晃动)",
                handheld_breath: "handheld_breath (呼吸感手持)",
                impact_shake: "impact_shake (冲击震动)",
                pov_head: "pov_head (第一人称视角)",
                wide_to_closeup: "wide_to_closeup (全景推近景)",
                medium_to_closeup: "medium_to_closeup (中景推近景)",
                ots_left_to_right: "ots_left_to_right (过肩左移右)",
                low_to_eye_orbit: "low_to_eye_orbit (低角度升至平视环绕)"
            };
            const MOTION_SCRIPT_LIST = Object.values(MOTION_SCRIPT_MAP);
            const toMotionScriptKey = (val) => String(val || "reset").split(/[\s(（]/)[0].trim() || "reset";
            const toMotionScriptDisplay = (val) => {
                const k = toMotionScriptKey(val);
                return MOTION_SCRIPT_MAP[k] || k;
            };

            const origCCConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function (info) {
                if (origCCConfigure) origCCConfigure.apply(this, arguments);
                this._restoreCCFromWidgets?.(info);
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                const node = this;
                if (Array.isArray(node.outputs) && node.outputs[0]) {
                    node.outputs[0].type = "RT_CAMERA_CONTROL";
                }

                node._ccState = {
                    target: { id: "", name: "target", pos: [0, 1.22, 0] },
                    start: 0,
                    end: 120,
                    value_override: false,
                    spawned_items: [],
                    motion_script: "reset",
                    motion_override: false,
                    strength: 1.0,
                    speed: 1.0,
                    _isPickingTarget: false
                };

                // 0px invisible anchor widget so we can align each spawned channel's input port dot to the leftmost edge of its row!
                const domAnchor = document.createElement("div");
                domAnchor.className = "rt-cc-vue-anchor";
                domAnchor.style.cssText = "width:0;height:0;overflow:hidden;pointer-events:none;position:absolute;";
                const anchorWidget = node.addDOMWidget ? node.addDOMWidget("cc_vue_anchor", "div", domAnchor, {
                    getValue: () => "",
                    setValue: () => {},
                    getMinHeight: () => 0,
                    getMaxHeight: () => 0
                }) : null;
                if (anchorWidget) {
                    anchorWidget.serialize = false;
                    if (anchorWidget.options) {
                        anchorWidget.options.getMinHeight = () => 0;
                        anchorWidget.options.getMaxHeight = () => 0;
                    }
                    anchorWidget.computeSize = () => [0, -4];
                    anchorWidget.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
                }

                const baseWidgets = {};
                if (Array.isArray(node.widgets)) {
                    for (const w of node.widgets) {
                        if (w && w.name) baseWidgets[w.name] = w;
                    }
                }
                const hideInternalWidget = (w) => {
                    if (!w) return;
                    w.type = "hidden";
                    w.hidden = true;
                    w.visible = false;
                    w.serialize = true;
                    w.computeSize = () => [0, -4];
                    w.draw = () => {};
                };
                hideInternalWidget(baseWidgets["cc_config_json"]);

                const findConnectedStageNodes = () => {
                    const stages = [];
                    if (!Array.isArray(node.outputs) || !app.graph) return stages;
                    for (const outp of node.outputs) {
                        if (!outp || !Array.isArray(outp.links)) continue;
                        for (const lid of outp.links) {
                            const lk = getGraphLink(app.graph, lid);
                            const targetNode = lk ? app.graph.getNodeById(lk.target_id) : null;
                            if (targetNode && ["RT3DStage", "Spark3DStage"].includes(targetNode.type) && !stages.includes(targetNode)) {
                                stages.push(targetNode);
                            }
                        }
                    }
                    return stages;
                };

                const syncStateToWidgetsAndStage = () => {
                    const serializedState = {
                        target: node._ccState.target,
                        start: node._ccState.start,
                        end: node._ccState.end,
                        value_override: !!node._ccState.value_override,
                        spawned_items: node._ccState.spawned_items,
                        motion_script: node._ccState.motion_script,
                        motion_override: !!node._ccState.motion_override,
                        strength: node._ccState.strength,
                        speed: node._ccState.speed,
                        solver_motion: (() => {
                            const sInp = Array.isArray(node.inputs) ? node.inputs.find(i => i && i.name === "camera_solver" && i.link != null) : null;
                            if (!sInp || !app.graph) return undefined;
                            const lk = getGraphLink(app.graph, sInp.link);
                            const upN = lk ? app.graph.getNodeById(lk.origin_id) : null;
                            return (upN && typeof upN.getEvaluatedSolverDeltas === "function") ? upN.getEvaluatedSolverDeltas() : undefined;
                        })()
                    };
                    const cfgStr = JSON.stringify(serializedState);
                    if (baseWidgets["cc_config_json"]) baseWidgets["cc_config_json"].value = cfgStr;
                    if (!node.properties) node.properties = {};
                    node.properties["cc_config_json"] = cfgStr;

                    for (const st of findConnectedStageNodes()) {
                        st.syncConnectedCameraInputs?.(false);
                        propagateDownstreamFromNode(st);
                    }
                    app.graph?.setDirtyCanvas(true, true);
                };

                const alignInputSlotsToChannelRows = () => {
                    if (!domAnchor || !domAnchor.isConnected) return;
                    let anchorRow = domAnchor.parentElement;
                    let widgetsContainer = domAnchor.parentElement;
                    while (widgetsContainer && widgetsContainer.parentElement && widgetsContainer.children.length < 4) {
                        anchorRow = widgetsContainer;
                        widgetsContainer = widgetsContainer.parentElement;
                    }
                    if (!widgetsContainer) return;
                    if (anchorRow && anchorRow !== widgetsContainer) {
                        anchorRow.style.cssText = "display:none !important;height:0px !important;min-height:0px !important;margin:0 !important;padding:0 !important;";
                    }

                    let nodeEl = widgetsContainer.parentElement;
                    while (nodeEl && nodeEl.parentElement && !(nodeEl.textContent || "").includes("camera_matrices")) {
                        nodeEl = nodeEl.parentElement;
                    }
                    if (!nodeEl) return;

                    if (!widgetsContainer.__rtCcWidgetsObs) {
                        widgetsContainer.__rtCcWidgetsObs = true;
                        const wObs = new MutationObserver(() => requestAnimationFrame(alignInputSlotsToChannelRows));
                        wObs.observe(widgetsContainer, { childList: true });
                    }
                    if (!nodeEl.__rtCcResizeObs && typeof ResizeObserver !== "undefined") {
                        nodeEl.__rtCcResizeObs = true;
                        const rObs = new ResizeObserver(() => requestAnimationFrame(alignInputSlotsToChannelRows));
                        rObs.observe(nodeEl);
                    }

                    const visibleWidgets = (node.widgets || []).filter(
                        w => w && w.type !== "hidden" && !w.hidden && w.name !== "cc_vue_anchor" && w.name !== "cc_config_json"
                    );
                    const visibleRowEls = Array.from(widgetsContainer.children).filter(
                        el => el && el !== anchorRow && !el.contains(domAnchor) && el.offsetHeight > 2
                    );

                    const spawnedRowMap = new Map();
                    if (visibleRowEls.length === visibleWidgets.length) {
                        for (let k = 0; k < visibleWidgets.length; k++) {
                            const w = visibleWidgets[k];
                            const rEl = visibleRowEls[k];
                            if (w._isSpawnedChannelWidget && w._channelName) {
                                rEl.style.setProperty("padding-left", "14px", "important");
                                rEl.style.setProperty("box-sizing", "border-box", "important");
                                spawnedRowMap.set(w._channelName, rEl);
                            } else {
                                rEl.style.removeProperty("padding-left");
                            }
                        }
                    } else {
                        for (const rEl of visibleRowEls) {
                            const txt = (rEl.textContent || "").trim();
                            const matchedCh = VALUE_CHANNEL_OPTIONS.find(ch => txt.startsWith(ch));
                            if (matchedCh) {
                                rEl.style.setProperty("padding-left", "14px", "important");
                                rEl.style.setProperty("box-sizing", "border-box", "important");
                                spawnedRowMap.set(matchedCh, rEl);
                            } else {
                                rEl.style.removeProperty("padding-left");
                            }
                        }
                    }

                    let outputsCol = null;
                    for (const el of nodeEl.querySelectorAll("*")) {
                        if (el.children.length === 0 && (el.textContent || "").trim() === "camera_matrices") {
                            let p = el.parentElement;
                            while (p && p !== nodeEl) {
                                const pTxt = p.textContent || "";
                                if (pTxt.includes("camera_control") && pTxt.includes("camera_data") && pTxt.includes("camera_matrices") && p.children.length >= 3) {
                                    outputsCol = p;
                                    break;
                                }
                                p = p.parentElement;
                            }
                            if (outputsCol) break;
                        }
                    }

                    const slotsRow = outputsCol ? outputsCol.parentElement : null;
                    const inputsCol = (slotsRow && slotsRow.firstElementChild && slotsRow.firstElementChild !== outputsCol)
                        ? slotsRow.firstElementChild
                        : null;

                    if (inputsCol) {
                        if (!inputsCol.__rtCcInObs) {
                            inputsCol.__rtCcInObs = true;
                            const inObs = new MutationObserver(() => requestAnimationFrame(alignInputSlotsToChannelRows));
                            inObs.observe(inputsCol, { childList: true });
                        }
                        inputsCol.style.maxHeight = "54px";
                        inputsCol.style.overflow = "visible";
                        inputsCol.style.pointerEvents = "none";
                        if (slotsRow) slotsRow.style.overflow = "visible";

                        const scale = (nodeEl.offsetWidth > 0) ? (nodeEl.getBoundingClientRect().width / nodeEl.offsetWidth) : 1.0;
                        const safeScale = (scale > 0.05 && scale < 10) ? scale : 1.0;
                        const nodeRect = nodeEl.getBoundingClientRect();

                        const slotEls = Array.from(inputsCol.children);
                        const spawnedList = node._ccState.spawned_items || [];
                        const hasSolverSlot = !!(node.inputs && node.inputs[0] && node.inputs[0].name === "camera_solver");
                        const baseSlotOffset = hasSolverSlot ? 1 : 0;
                        if (hasSolverSlot && slotEls[0]) {
                            slotEls[0].style.display = "";
                            slotEls[0].style.pointerEvents = "auto";
                            slotEls[0].style.position = "relative";
                            slotEls[0].style.transform = "none";
                            if (node.inputs[0]) delete node.inputs[0].pos;
                        }
                        for (let i = 0; i < spawnedList.length; i++) {
                            const chName = spawnedList[i].name;
                            const widgetRow = spawnedRowMap.get(chName);
                            const slotIdx = i + baseSlotOffset;
                            const slotEl = slotEls[slotIdx];
                            if (widgetRow && slotEl) {
                                slotEl.style.display = "";
                                slotEl.style.pointerEvents = "auto";
                                slotEl.style.transform = "none";
                                const slotRect = slotEl.getBoundingClientRect();
                                const wRect = widgetRow.getBoundingClientRect();
                                const slotCenterY = slotRect.top + slotRect.height * 0.5;
                                const wCenterY = wRect.top + wRect.height * 0.5;
                                const deltaY = (wCenterY - slotCenterY) / safeScale;

                                slotEl.style.position = "relative";
                                slotEl.style.zIndex = "30";
                                slotEl.style.transform = `translateY(${deltaY.toFixed(1)}px)`;

                                if (node.inputs && node.inputs[slotIdx]) {
                                    const relY = (wCenterY - nodeRect.top) / safeScale;
                                    node.inputs[slotIdx].pos = [8, Math.round(relY)];
                                }
                            }
                        }
                        for (let sIdx = spawnedList.length + baseSlotOffset; sIdx < slotEls.length; sIdx++) {
                            if (slotEls[sIdx]) slotEls[sIdx].style.display = "none";
                        }
                    }
                };

                const syncDynamicValueInputPorts = () => {
                    if (!Array.isArray(node.inputs)) node.inputs = [];
                    for (const item of node._ccState.spawned_items) {
                        if (item && item.name === "cam_focus") item.name = "Focus";
                    }
                    const desiredNames = node._ccState.spawned_items.map(it => it.name);
                    for (let i = node.inputs.length - 1; i >= 0; i--) {
                        const inp = node.inputs[i];
                        if (!inp) continue;
                        if (inp.name === "cam_focus") inp.name = "Focus";
                        if (inp.name === "cc_config_json" || inp.name === "value_override" || inp.name === "motion_override" || (CHANNEL_META[inp.name] && !desiredNames.includes(inp.name))) {
                            if (inp.link != null && typeof node.disconnectInput === "function") node.disconnectInput(i);
                            if (typeof node.removeInput === "function") node.removeInput(i);
                            else node.inputs.splice(i, 1);
                        }
                    }
                    // Ensure `camera_solver` (CAMERA_DATA) is always present at slot 0
                    let solverInpIdx = node.inputs.findIndex(it => it && it.name === "camera_solver");
                    if (solverInpIdx === -1 && typeof node.addInput === "function") {
                        node.addInput("camera_solver", "CAMERA_DATA");
                        solverInpIdx = node.inputs.findIndex(it => it && it.name === "camera_solver");
                    }
                    if (solverInpIdx > 0) {
                        const [sInp] = node.inputs.splice(solverInpIdx, 1);
                        node.inputs.unshift(sInp);
                        solverInpIdx = 0;
                    }
                    if (solverInpIdx === 0 && node.inputs[0]) {
                        node.inputs[0].name = "camera_solver";
                        node.inputs[0].type = "CAMERA_DATA";
                        node.inputs[0].label = "camera_solver";
                        node.inputs[0].localized_name = "camera_solver";
                        delete node.inputs[0].widget;
                        delete node.inputs[0].pos;
                    }
                    for (const chName of desiredNames) {
                        const meta = CHANNEL_META[chName] || { label: chName };
                        let inp = node.inputs.find(it => it && it.name === chName);
                        if (!inp && typeof node.addInput === "function") {
                            inp = node.addInput(chName, "FLOAT");
                        }
                        if (inp) {
                            inp.name = chName;
                            inp.type = "FLOAT";
                            inp.label = " ";
                            inp.localized_name = meta.label;
                            delete inp.widget;
                        }
                    }
                };

                const triggerTargetPick = () => {
                    const stages = findConnectedStageNodes();
                    if (node._ccState._isPickingTarget) {
                        node.onStageTargetPickCancelled();
                        for (const st of stages) {
                            const stIframe = st._studioIframe || document.getElementById(`keyframe-studio-iframe-${st.id}`);
                            stIframe?.contentWindow?.postMessage({ type: "CANCEL_PICK_TARGET" }, "*");
                        }
                        return;
                    }
                    if (stages.length === 0) {
                        node._ccState._isPickingTarget = false;
                        node._ccState.target = { id: "", name: "target", pos: [0, 1.22, 0] };
                        rebuildNativeWidgetList();
                        syncStateToWidgetsAndStage();
                        return;
                    }
                    const targetStage = stages[0];
                    try {
                        app.canvas?.centerOnNode(targetStage);
                        app.canvas?.selectNode(targetStage);
                    } catch (e) {}
                    node._ccState._isPickingTarget = true;
                    rebuildNativeWidgetList();
                    const stIframe = targetStage._studioIframe || document.getElementById(`keyframe-studio-iframe-${targetStage.id}`);
                    if (stIframe?.contentWindow) {
                        stIframe.contentWindow.postMessage({ type: "START_PICK_TARGET", source_node_id: node.id }, "*");
                        try { stIframe.contentWindow.focus(); } catch (err) {}
                    }
                };

                const wTarget = node.addWidget("button", "target", "target", triggerTargetPick);
                wTarget.serialize = false;

                const wStart = baseWidgets["start"] || node.addWidget("number", "start", 0, null, { min: 0, max: 10000, step: 10, precision: 0 });
                wStart.callback = (v) => {
                    const sVal = Math.max(0, Math.round(Number(v) || 0));
                    node._ccState.start = sVal;
                    wStart.value = sVal;
                    if (node._ccState.end <= sVal) {
                        node._ccState.end = sVal + 1;
                        wEnd.value = node._ccState.end;
                    }
                    syncStateToWidgetsAndStage();
                };

                const wEnd = baseWidgets["end"] || node.addWidget("number", "end", 120, null, { min: 1, max: 10000, step: 10, precision: 0 });
                wEnd.callback = (v) => {
                    const eVal = Math.max(node._ccState.start + 1, Math.round(Number(v) || 120));
                    node._ccState.end = eVal;
                    wEnd.value = eVal;
                    syncStateToWidgetsAndStage();
                };

                const addSpawnedChannel = (chosenLabel) => {
                    if (!chosenLabel || chosenLabel === "选择通道") return;
                    const chKey = (chosenLabel === "cam_focus") ? "Focus" : chosenLabel;
                    if (!CHANNEL_META[chKey]) return;
                    if (!node._ccState.spawned_items.some(it => it.name === chKey)) {
                        node._ccState.spawned_items.push({ name: chKey, value: CHANNEL_META[chKey].def });
                        rebuildNativeWidgetList();
                        syncStateToWidgetsAndStage();
                    }
                };

                const removeLatestSpawnedChannel = () => {
                    if (!Array.isArray(node._ccState.spawned_items) || node._ccState.spawned_items.length === 0) return;
                    const popped = node._ccState.spawned_items.pop();
                    if (popped && Array.isArray(node.inputs)) {
                        const sIdx = node.inputs.findIndex(inp => inp && inp.name === popped.name);
                        if (sIdx !== -1) {
                            if (node.inputs[sIdx].link != null && typeof node.disconnectInput === "function") node.disconnectInput(sIdx);
                            node.removeInput(sIdx);
                        }
                    }
                    rebuildNativeWidgetList();
                    syncStateToWidgetsAndStage();
                };

                const wValueCombo = node.addWidget("combo", "value", "选择通道", (chosenLabel) => {
                    wValueCombo.value = "选择通道";
                    addSpawnedChannel(chosenLabel);
                }, { values: ["选择通道", ...VALUE_CHANNEL_OPTIONS] });
                wValueCombo.serialize = false;

                const wRemoveChannelBtn = node.addWidget("button", "- Remove Channel", null, removeLatestSpawnedChannel);
                wRemoveChannelBtn.serialize = false;

                const wValueOverride = baseWidgets["value_override"] || node.addWidget("toggle", "value_override", false, null);
                wValueOverride.label = "value_override";
                wValueOverride.callback = (v) => {
                    node._ccState.value_override = !!v;
                    syncStateToWidgetsAndStage();
                };

                const wMotion = baseWidgets["motion_script"] || node.addWidget("combo", "motion_script", MOTION_SCRIPT_MAP.reset, null, { values: MOTION_SCRIPT_LIST });
                if (wMotion.options) wMotion.options.values = MOTION_SCRIPT_LIST;
                wMotion.callback = (v) => {
                    const key = toMotionScriptKey(v);
                    node._ccState.motion_script = key;
                    wMotion.value = toMotionScriptDisplay(key);
                    syncStateToWidgetsAndStage();
                };

                const wMotionOverride = baseWidgets["motion_override"] || node.addWidget("toggle", "motion_override", false, null);
                wMotionOverride.label = "motion_override";
                wMotionOverride.callback = (v) => {
                    node._ccState.motion_override = !!v;
                    syncStateToWidgetsAndStage();
                };

                const wStrength = baseWidgets["strength"] || node.addWidget("number", "strength", 1.0, null, { min: 0.1, max: 10.0, step: 1, precision: 1 });
                wStrength.callback = (v) => {
                    node._ccState.strength = parseFloat(Number(v).toFixed(2)) || 1.0;
                    syncStateToWidgetsAndStage();
                };

                const wSpeed = baseWidgets["speed"] || node.addWidget("number", "speed", 1.0, null, { min: 0.1, max: 10.0, step: 1, precision: 1 });
                wSpeed.callback = (v) => {
                    node._ccState.speed = parseFloat(Number(v).toFixed(2)) || 1.0;
                    syncStateToWidgetsAndStage();
                };

                const channelWidgetsCache = {};
                const getOrCreateChannelWidget = (item) => {
                    const chKey = (item.name === "cam_focus") ? "Focus" : item.name;
                    item.name = chKey;
                    const meta = CHANNEL_META[chKey];
                    if (!channelWidgetsCache[chKey]) {
                        const cw = node.addWidget("number", chKey, item.value, (v) => {
                            const numV = parseFloat(Number(v).toFixed(meta.precision)) || 0;
                            item.value = numV;
                            const found = node._ccState.spawned_items.find(x => x.name === chKey);
                            if (found) found.value = numV;
                            syncStateToWidgetsAndStage();
                        }, { min: meta.min, max: meta.max, step: meta.step * 10, precision: meta.precision });
                        cw.label = meta.label;
                        cw.serialize = false;
                        cw._isSpawnedChannelWidget = true;
                        cw._channelName = chKey;
                        channelWidgetsCache[chKey] = cw;
                    }
                    const w = channelWidgetsCache[chKey];
                    w.value = item.value;
                    w.label = meta.label;
                    w.type = "number";
                    w._isSpawnedChannelWidget = true;
                    w._channelName = chKey;
                    delete w.hidden;
                    return w;
                };

                const rebuildNativeWidgetList = () => {
                    syncDynamicValueInputPorts();
                    const spawnedWidgets = [];
                    for (const item of (node._ccState.spawned_items || [])) {
                        item.name = (item.name === "cam_focus") ? "Focus" : item.name;
                        if (item && CHANNEL_META[item.name]) spawnedWidgets.push(getOrCreateChannelWidget(item));
                    }
                    const tName = node._ccState.target?.name || "target";
                    wTarget.label = node._ccState._isPickingTarget
                        ? "target: 拾取中..."
                        : (tName !== "target" ? `target: ${tName}` : "target");
                    wTarget.name = wTarget.label;
                    wStart.value = node._ccState.start;
                    wEnd.value = node._ccState.end;
                    wValueCombo.value = "选择通道";
                    wValueOverride.value = !!node._ccState.value_override;
                    node._ccState.motion_script = toMotionScriptKey(node._ccState.motion_script);
                    if (wMotion.options) wMotion.options.values = MOTION_SCRIPT_LIST;
                    wMotion.value = toMotionScriptDisplay(node._ccState.motion_script);
                    wMotionOverride.value = !!node._ccState.motion_override;
                    wStrength.value = node._ccState.strength;
                    wSpeed.value = node._ccState.speed;

                    const nextWidgets = [
                        wTarget, wStart, wEnd, wValueCombo, wValueOverride,
                        ...(spawnedWidgets.length > 0 ? [...spawnedWidgets, wRemoveChannelBtn] : []),
                        wMotion, wMotionOverride, wStrength, wSpeed
                    ];
                    if (baseWidgets["cc_config_json"]) nextWidgets.push(baseWidgets["cc_config_json"]);
                    if (anchorWidget) nextWidgets.push(anchorWidget);

                    if (Array.isArray(node.widgets)) {
                        node.widgets.splice(0, node.widgets.length, ...nextWidgets);
                    } else {
                        node.widgets = nextWidgets;
                    }
                    const computed = node.computeSize ? node.computeSize() : [320, 320];
                    const curW = node.size ? Math.max(310, node.size[0]) : Math.max(310, computed[0]);
                    node.setSize([curW, Math.max(computed[1] + 12, 310 + spawnedWidgets.length * 30)]);
                    app.graph?.setDirtyCanvas(true, true);
                    requestAnimationFrame(alignInputSlotsToChannelRows);
                    setTimeout(alignInputSlotsToChannelRows, 35);
                    setTimeout(alignInputSlotsToChannelRows, 140);
                };

                node.onStageTargetPickCancelled = () => {
                    if (!node._ccState._isPickingTarget) return;
                    node._ccState._isPickingTarget = false;
                    node._ccState.target = { id: "", name: "target", pos: [0, 1.22, 0] };
                    rebuildNativeWidgetList();
                    syncStateToWidgetsAndStage();
                };

                node.onStageTargetPicked = (targetInfo) => {
                    if (!targetInfo) return;
                    node._ccState._isPickingTarget = false;
                    node._ccState.target = {
                        id: targetInfo.id || "",
                        name: targetInfo.name || "target",
                        pos: Array.isArray(targetInfo.pos) ? targetInfo.pos : [0, 1.22, 0]
                    };
                    rebuildNativeWidgetList();
                    syncStateToWidgetsAndStage();
                };

                node.setCameraRangeFromStage = (newStart, newEnd) => {
                    const s = Math.max(0, parseInt(newStart, 10) || 0);
                    const e = Math.max(s + 1, parseInt(newEnd, 10) || 120);
                    node._ccState.start = s;
                    node._ccState.end = e;
                    wStart.value = s;
                    wEnd.value = e;
                    syncStateToWidgetsAndStage();
                };

                node._restoreCCFromWidgets = (info) => {
                    if (Array.isArray(node.outputs) && node.outputs[0]) node.outputs[0].type = "RT_CAMERA_CONTROL";
                    const rawJson = info?.properties?.["cc_config_json"] || node.properties?.["cc_config_json"] || baseWidgets["cc_config_json"]?.value;
                    if (rawJson && typeof rawJson === "string" && rawJson.trim().startsWith("{")) {
                        try {
                            node._ccState = { ...node._ccState, ...JSON.parse(rawJson), _isPickingTarget: false };
                        } catch (e) {}
                    }
                    if (Array.isArray(node.inputs)) {
                        for (const inp of node.inputs) {
                            if (inp && inp.link != null && CHANNEL_META[inp.name]) {
                                const normName = (inp.name === "cam_focus") ? "Focus" : inp.name;
                                if (!node._ccState.spawned_items.some(it => it && (it.name === normName || it.name === inp.name))) {
                                    node._ccState.spawned_items.push({ name: normName, value: CHANNEL_META[normName].def });
                                }
                            }
                        }
                    }
                    rebuildNativeWidgetList();
                };

                const origCCOnConnChange = node.onConnectionsChange;
                node.onConnectionsChange = function () {
                    if (origCCOnConnChange) origCCOnConnChange.apply(this, arguments);
                    requestAnimationFrame(alignInputSlotsToChannelRows);
                    setTimeout(syncStateToWidgetsAndStage, 30);
                };

                const origCCOnResize = node.onResize;
                node.onResize = function () {
                    if (origCCOnResize) origCCOnResize.apply(this, arguments);
                    requestAnimationFrame(alignInputSlotsToChannelRows);
                };

                rebuildNativeWidgetList();
                syncStateToWidgetsAndStage();
            };
        }

        // Unified 2D Curve Coordinate View helper shared by 📈Curves (RTCurves) and Audio Curve (RTAudioCurve)
        // Uses a 0px invisible Vue card anchor + absolute edge-pinned canvas container so 4-directional resizing is 100% native and silky-smooth!
        const mount2DCurveCoordinateView = (node, { anchorName, defaultW, defaultH, minW, minH, fallbackTopPx, getPlotSpec }) => {
            node._initialSizeLocked = false;
            node.setSize([defaultW, defaultH]);

            const domAnchor = document.createElement("div");
            domAnchor.style.cssText = "width:0;height:0;overflow:hidden;pointer-events:none;position:absolute;";
            const anchorWidget = node.addDOMWidget ? node.addDOMWidget(anchorName, "div", domAnchor, {
                getValue: () => "",
                setValue: () => {},
                getMinHeight: () => 0,
                getMaxHeight: () => 0
            }) : null;
            if (anchorWidget) {
                anchorWidget.serialize = false;
                if (anchorWidget.options) {
                    anchorWidget.options.getMinHeight = () => 0;
                    anchorWidget.options.getMaxHeight = () => 0;
                }
                anchorWidget.computeSize = () => [0, -4];
                anchorWidget.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
            }

            const container = document.createElement("div");
            container.className = "curves-node-canvas-container";
            container.style.cssText = [
                "position: absolute", "left: 10px", "right: 10px", `top: ${fallbackTopPx}px`, "bottom: 38px",
                "box-sizing: border-box", "border-radius: 6px", "border: 1px solid #2d3748", "background: #0c0e14",
                "overflow: hidden", "box-shadow: inset 0 0 20px rgba(0, 0, 0, 0.7)", "pointer-events: none",
                "user-select: none", "z-index: 25"
            ].join(";");

            const canvas = document.createElement("canvas");
            canvas.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;display:block;pointer-events:none;";
            container.appendChild(canvas);

            const tooltip = document.createElement("div");
            tooltip.style.cssText = [
                "position: absolute", "top: 6px", "right: 8px", "padding: 2px 8px", "border-radius: 4px",
                "background: rgba(15, 23, 42, 0.92)", "border: 1px solid #00d2ff55", "color: #00d2ff",
                "font-size: 10px", "font-family: monospace", "pointer-events: none", "display: none"
            ].join(";");
            container.appendChild(tooltip);

            const hoverState = { active: false, x: 0, y: 0 };
            let mountedNodeEl = null;
            let nodeResizeObs = null;

            node.computeSize = function (out) {
                const w = node._initialSizeLocked ? minW : defaultW;
                const h = node._initialSizeLocked ? minH : defaultH;
                if (out && typeof out.length === "number") {
                    out[0] = w; out[1] = h;
                    return out;
                }
                return [w, h];
            };

            const ensureMountedInVueCard = () => {
                if (!domAnchor || !domAnchor.isConnected) return false;
                let anchorRow = domAnchor.parentElement;
                let widgetsContainer = domAnchor.parentElement;
                while (widgetsContainer && widgetsContainer.parentElement && widgetsContainer.children.length < 4) {
                    anchorRow = widgetsContainer;
                    widgetsContainer = widgetsContainer.parentElement;
                }
                if (anchorRow && anchorRow !== widgetsContainer) {
                    anchorRow.style.cssText = "display:none !important;height:0px !important;min-height:0px !important;margin:0 !important;padding:0 !important;";
                }
                let nodeEl = widgetsContainer ? widgetsContainer.parentElement : domAnchor.parentElement;
                while (nodeEl && nodeEl.parentElement) {
                    const txt = nodeEl.textContent || "";
                    if (txt.includes("RT_3D_VP_Studio") || nodeEl.classList?.contains("lg-node") || nodeEl.dataset?.nodeId != null) break;
                    nodeEl = nodeEl.parentElement;
                }
                if (!nodeEl || nodeEl === document.body) return false;
                if (getComputedStyle(nodeEl).position === "static") nodeEl.style.position = "relative";
                if (container.parentElement !== nodeEl) nodeEl.appendChild(container);
                if (mountedNodeEl !== nodeEl) {
                    mountedNodeEl = nodeEl;
                    nodeResizeObs?.disconnect();
                    if (typeof ResizeObserver !== "undefined") {
                        nodeResizeObs = new ResizeObserver(() => scheduleRender());
                        nodeResizeObs.observe(nodeEl);
                    }
                }
                const scale = (nodeEl.offsetWidth > 0) ? (nodeEl.getBoundingClientRect().width / nodeEl.offsetWidth) : 1.0;
                const safeScale = (scale > 0.05 && scale < 10) ? scale : 1.0;
                const nodeRect = nodeEl.getBoundingClientRect();
                let lastParamBottom = 0;
                if (widgetsContainer) {
                    for (const child of Array.from(widgetsContainer.children)) {
                        if (!child || child === anchorRow || child === container || child.contains(domAnchor)) continue;
                        const r = child.getBoundingClientRect();
                        if (r.height > 2) {
                            const relBot = (r.bottom - nodeRect.top) / safeScale;
                            if (relBot > lastParamBottom) lastParamBottom = relBot;
                        }
                    }
                }
                container.style.top = `${lastParamBottom > 80 ? Math.round(lastParamBottom + 8) : fallbackTopPx}px`;
                return true;
            };

            const render = () => {
                ensureMountedInVueCard();
                if (!container.isConnected) return;
                const cw = container.clientWidth || 320;
                const ch = container.clientHeight || 160;
                if (cw <= 4 || ch <= 4) return;
                const dpr = Math.min(window.devicePixelRatio || 1, 2);
                const w = Math.max(1, Math.round(cw * dpr));
                const h = Math.max(1, Math.round(ch * dpr));
                if (canvas.width !== w || canvas.height !== h) {
                    canvas.width = w; canvas.height = h;
                }
                const ctx = canvas.getContext("2d");
                ctx.save();
                ctx.scale(dpr, dpr);

                const marginL = 50, marginR = 16, marginT = 24, marginB = 26;
                const plotW = Math.max(10, cw - marginL - marginR);
                const plotH = Math.max(10, ch - marginT - marginB);
                const spec = getPlotSpec(plotW, plotH);
                const minVal = spec.minVal, maxVal = spec.maxVal;
                const valSpan = (maxVal - minVal) || 1.0;
                const valToY = (v) => marginT + plotH - ((v - minVal) / valSpan) * plotH;

                ctx.fillStyle = "#0c0e14";
                ctx.fillRect(0, 0, cw, ch);
                ctx.fillStyle = "#11141e";
                ctx.fillRect(marginL, marginT, plotW, plotH);

                ctx.font = "9px monospace";
                ctx.textAlign = "right";
                ctx.strokeStyle = "#1e2433";
                ctx.lineWidth = 1;
                ctx.beginPath();
                for (let i = 0; i <= 4; i++) {
                    const y = marginT + plotH - (i / 4) * plotH;
                    ctx.moveTo(marginL, y);
                    ctx.lineTo(marginL + plotW, y);
                }
                for (let i = 0; i <= 4; i++) {
                    const x = marginL + (i / 4) * plotW;
                    ctx.moveTo(x, marginT);
                    ctx.lineTo(x, marginT + plotH);
                }
                ctx.stroke();

                ctx.fillStyle = "#64748b";
                for (let i = 0; i <= 4; i++) {
                    const frac = i / 4;
                    const v = minVal + frac * valSpan;
                    ctx.fillText(v.toFixed(Math.abs(valSpan) < 5 ? 2 : 1), marginL - 6, marginT + plotH - frac * plotH + 3);
                }
                if (minVal < 0 && maxVal > 0) {
                    const zeroY = valToY(0);
                    ctx.strokeStyle = "#00d2ff33";
                    ctx.setLineDash([4, 4]);
                    ctx.beginPath();
                    ctx.moveTo(marginL, zeroY);
                    ctx.lineTo(marginL + plotW, zeroY);
                    ctx.stroke();
                    ctx.setLineDash([]);
                }

                ctx.textAlign = "center";
                for (let i = 0; i <= 4; i++) {
                    const frac = i / 4;
                    ctx.fillStyle = (i === 0 || i === 4) ? "#00d2ff" : "#64748b";
                    ctx.fillText(spec.formatXTick(frac), marginL + frac * plotW, marginT + plotH + 14);
                }

                ctx.strokeStyle = "#384561";
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(marginL, marginT);
                ctx.lineTo(marginL, marginT + plotH);
                ctx.lineTo(marginL + plotW, marginT + plotH);
                ctx.stroke();

                if (Array.isArray(spec.legendItems) && spec.legendItems.length > 0) {
                    let lx = marginL;
                    ctx.font = "9.5px monospace";
                    ctx.textAlign = "left";
                    for (const item of spec.legendItems) {
                        ctx.strokeStyle = item.color;
                        ctx.lineWidth = 2;
                        if (item.dashed) ctx.setLineDash([3, 2]);
                        else ctx.setLineDash([]);
                        ctx.beginPath();
                        ctx.moveTo(lx, marginT - 11);
                        ctx.lineTo(lx + 11, marginT - 11);
                        ctx.stroke();
                        ctx.setLineDash([]);
                        ctx.fillStyle = item.color;
                        ctx.fillText(item.label, lx + 13, marginT - 8);
                        lx += 16 + ctx.measureText(item.label).width + 6;
                    }
                } else {
                    ctx.fillStyle = "#94a3b8";
                    ctx.font = "10px sans-serif";
                    ctx.textAlign = "left";
                    ctx.fillText(spec.leftHeader || `纵坐标: [${minVal.toFixed(1)} ~ ${maxVal.toFixed(1)}]`, marginL, marginT - 8);
                }
                if (plotW > 180 && spec.rightHeader) {
                    ctx.fillStyle = "#94a3b8";
                    ctx.font = "10px sans-serif";
                    ctx.textAlign = "right";
                    ctx.fillText(spec.rightHeader, marginL + plotW, marginT - 8);
                }

                ctx.save();
                ctx.beginPath();
                ctx.rect(marginL, marginT, plotW, plotH);
                ctx.clip();

                if (Array.isArray(spec.multiSeries) && spec.multiSeries.length > 0) {
                    for (const sr of spec.multiSeries) {
                        const sPts = (sr.points || []).map(p => ({ x: marginL + p.u * plotW, y: valToY(p.val) }));
                        if (sPts.length === 0) continue;
                        ctx.beginPath();
                        ctx.strokeStyle = sr.color || "#00d2ff";
                        ctx.lineWidth = sr.lineWidth || 1.75;
                        if (sr.dashed) ctx.setLineDash([4, 3]);
                        else ctx.setLineDash([]);
                        sPts.forEach((pt, idx) => idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y));
                        ctx.stroke();
                        ctx.setLineDash([]);
                    }
                } else {
                    const pts = (spec.points || []).map(p => ({ x: marginL + p.u * plotW, y: valToY(p.val) }));
                    if (pts.length > 0) {
                        ctx.beginPath();
                        ctx.moveTo(pts[0].x, marginT + plotH);
                        for (const pt of pts) ctx.lineTo(pt.x, pt.y);
                        ctx.lineTo(pts[pts.length - 1].x, marginT + plotH);
                        ctx.closePath();
                        const grad = ctx.createLinearGradient(0, marginT, 0, marginT + plotH);
                        grad.addColorStop(0, spec.fillColorTop || "rgba(0, 210, 255, 0.22)");
                        grad.addColorStop(1, "rgba(0, 0, 0, 0.01)");
                        ctx.fillStyle = grad;
                        ctx.fill();

                        ctx.beginPath();
                        ctx.strokeStyle = spec.strokeColor || "#00d2ff";
                        ctx.lineWidth = 2.1;
                        pts.forEach((pt, idx) => idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y));
                        ctx.stroke();
                    }
                }

                if (Array.isArray(spec.dots) && spec.dots.length > 0) {
                    ctx.fillStyle = "#ffffff";
                    ctx.strokeStyle = spec.strokeColor || "#00d2ff";
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    for (const d of spec.dots) {
                        const kx = marginL + d.u * plotW, ky = valToY(d.val);
                        ctx.moveTo(kx + 3, ky);
                        ctx.arc(kx, ky, 3, 0, Math.PI * 2);
                    }
                    ctx.fill();
                    ctx.stroke();
                }

                if (typeof spec.playheadProgress === "number" && spec.playheadProgress >= 0) {
                    const px = marginL + Math.max(0, Math.min(1, spec.playheadProgress)) * plotW;
                    ctx.strokeStyle = "#10b981";
                    ctx.lineWidth = 2.0;
                    ctx.beginPath();
                    ctx.moveTo(px, marginT);
                    ctx.lineTo(px, marginT + plotH);
                    ctx.stroke();
                }
                ctx.restore();

                if (hoverState.active && hoverState.x >= marginL && hoverState.x <= marginL + plotW) {
                    const u = Math.max(0, Math.min(1, (hoverState.x - marginL) / plotW));
                    const hInfo = spec.evalHover(u);
                    if (hInfo) {
                        const hx = marginL + hInfo.u * plotW, hy = valToY(hInfo.val);
                        ctx.strokeStyle = "#facc15";
                        ctx.lineWidth = 1;
                        ctx.setLineDash([2, 2]);
                        ctx.beginPath();
                        ctx.moveTo(hx, marginT);
                        ctx.lineTo(hx, marginT + plotH);
                        ctx.stroke();
                        ctx.setLineDash([]);
                        ctx.fillStyle = "#facc15";
                        ctx.beginPath();
                        ctx.arc(hx, hy, 4.2, 0, Math.PI * 2);
                        ctx.fill();
                        tooltip.style.display = "block";
                        tooltip.textContent = hInfo.text;
                    }
                }
                ctx.restore();
            };

            let rafId = null;
            const scheduleRender = () => {
                if (rafId !== null) return;
                rafId = requestAnimationFrame(() => { rafId = null; render(); });
            };

            const onWindowPointerMove = (e) => {
                if (e.buttons !== 0 || !container.isConnected || node.flags?.collapsed) {
                    if (hoverState.active) {
                        hoverState.active = false;
                        tooltip.style.display = "none";
                        scheduleRender();
                    }
                    return;
                }
                const rect = container.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
                    hoverState.active = true;
                    hoverState.x = (e.clientX - rect.left) / ((rect.width / (container.clientWidth || rect.width || 1)) || 1);
                    hoverState.y = (e.clientY - rect.top) / ((rect.height / (container.clientHeight || rect.height || 1)) || 1);
                    scheduleRender();
                } else if (hoverState.active) {
                    hoverState.active = false;
                    tooltip.style.display = "none";
                    scheduleRender();
                }
            };
            window.addEventListener("pointermove", onWindowPointerMove, { passive: true });

            const resizeObs = (typeof ResizeObserver !== "undefined") ? new ResizeObserver(() => scheduleRender()) : null;
            resizeObs?.observe(container);

            const origOnResize = node.onResize;
            node.onResize = function (size) {
                node._initialSizeLocked = true;
                if (origOnResize) origOnResize.apply(this, arguments);
                if (size && typeof size.length === "number") {
                    size[0] = Math.max(minW, size[0]);
                    size[1] = Math.max(minH, size[1]);
                }
                if (node.size && typeof node.size.length === "number") {
                    node.size[0] = Math.max(minW, node.size[0]);
                    node.size[1] = Math.max(minH, node.size[1]);
                }
                scheduleRender();
            };

            return {
                render,
                scheduleRender,
                cleanup: () => {
                    window.removeEventListener("pointermove", onWindowPointerMove);
                    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
                    resizeObs?.disconnect();
                    nodeResizeObs?.disconnect();
                    if (container.parentElement) container.parentElement.removeChild(container);
                }
            };
        };

        if (nodeData.name === "RTCurves" || nodeData.name === "Curves") {
            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                const node = this;
                const getVal = (name, fb) => {
                    const w = node.widgets?.find(item => item && item.name === name);
                    return (w && w.value !== undefined) ? w.value : fb;
                };

                const view = mount2DCurveCoordinateView(node, {
                    anchorName: "curves_vue_anchor",
                    defaultW: 380,
                    defaultH: 680,
                    minW: 240,
                    minH: 540,
                    fallbackTopPx: 438,
                    getPlotSpec: (plotW) => {
                        const func = getVal("function", "sin");
                        const startFrame = parseInt(getVal("start_frame", 0), 10);
                        const endFrame = parseInt(getVal("end_frame", 120), 10);
                        const step = Math.max(1, parseInt(getVal("step", 1), 10));
                        const minVal = parseFloat(getVal("min_value", -1.0));
                        const maxVal = parseFloat(getVal("max_value", 1.0));
                        const cycles = parseFloat(getVal("cycles", 1.0));
                        const phase = parseFloat(getVal("phase", 0.0));
                        const bias = parseFloat(getVal("bias", 1.0));
                        const frameSpan = Math.max(1, endFrame - startFrame);
                        const resSteps = Math.min(240, Math.max(80, Math.round(plotW)));
                        const points = [];
                        for (let i = 0; i <= resSteps; i++) {
                            const u = i / resSteps;
                            points.push({ u, val: evaluateCurveMath(func, u, cycles, phase, bias, minVal, maxVal) });
                        }
                        const maxDots = Math.max(24, Math.floor(plotW / 5));
                        const dotStride = Math.max(step, Math.ceil((frameSpan / maxDots) / step) * step);
                        const dots = [];
                        for (let f = startFrame; f <= endFrame; f += dotStride) {
                            const u = (f - startFrame) / frameSpan;
                            dots.push({ u, val: evaluateCurveMath(func, u, cycles, phase, bias, minVal, maxVal) });
                        }
                        return {
                            minVal,
                            maxVal,
                            rightHeader: `横坐标: [${startFrame}F → ${endFrame}F] (Step: ${step})`,
                            formatXTick: (frac) => `${Math.round(startFrame + frac * frameSpan)}F`,
                            points,
                            dots,
                            strokeColor: "#00d2ff",
                            fillColorTop: "rgba(0, 210, 255, 0.22)",
                            evalHover: (uRaw) => {
                                const clampedF = Math.max(startFrame, Math.min(endFrame, Math.round(startFrame + uRaw * frameSpan)));
                                const u = (clampedF - startFrame) / frameSpan;
                                const val = evaluateCurveMath(func, u, cycles, phase, bias, minVal, maxVal);
                                return { u, val, text: `帧: ${clampedF} | 值: ${val.toFixed(3)}` };
                            }
                        };
                    }
                });

                node.widgets?.forEach(w => {
                    const origCallback = w.callback;
                    w.callback = function () {
                        if (origCallback) origCallback.apply(this, arguments);
                        view.scheduleRender();
                        broadcastCameraControlSyncToAllStudios();
                    };
                });

                const origOnConfigure = node.onConfigure;
                node.onConfigure = function (info) {
                    node._initialSizeLocked = true;
                    if (origOnConfigure) origOnConfigure.apply(this, arguments);
                    if (info && Array.isArray(info.size) && info.size.length >= 2 && info.size[1] < 540) {
                        node.setSize([Math.max(240, info.size[0]), 680]);
                    }
                    setTimeout(view.scheduleRender, 50);
                };

                const origOnRemoved = node.onRemoved;
                node.onRemoved = function () {
                    view.cleanup();
                    if (origOnRemoved) origOnRemoved.apply(this, arguments);
                };

                setTimeout(() => { node._initialSizeLocked = true; view.scheduleRender(); }, 60);
                setTimeout(view.scheduleRender, 200);
            };
        }

        // Shared Radix-2 in-place FFT for instant browser STFT HPSS audio separation
        const fftRadix2InPlace = (re, im, invert) => {
            const n = re.length;
            for (let i = 1, j = 0; i < n; i++) {
                let bit = n >> 1;
                for (; j & bit; bit >>= 1) j ^= bit;
                j ^= bit;
                if (i < j) {
                    const tr = re[i]; re[i] = re[j]; re[j] = tr;
                    const ti = im[i]; im[i] = im[j]; im[j] = ti;
                }
            }
            for (let len = 2; len <= n; len <<= 1) {
                const ang = (2.0 * Math.PI / len) * (invert ? 1.0 : -1.0);
                const wlenR = Math.cos(ang), wlenI = Math.sin(ang), half = len >> 1;
                for (let i = 0; i < n; i += len) {
                    let wR = 1.0, wI = 0.0;
                    for (let k = 0; k < half; k++) {
                        const uR = re[i + k], uI = im[i + k];
                        const vR = re[i + k + half] * wR - im[i + k + half] * wI;
                        const vI = re[i + k + half] * wI + im[i + k + half] * wR;
                        re[i + k] = uR + vR; im[i + k] = uI + vI;
                        re[i + k + half] = uR - vR; im[i + k + half] = uI - vI;
                        const nextWR = wR * wlenR - wI * wlenI;
                        wI = wR * wlenI + wI * wlenR; wR = nextWR;
                    }
                }
            }
            if (invert) {
                for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
            }
        };

        // Zero-phase Gaussian smoothing for Audio Curve (`smooth` in [0.0, 1.0])
        const applySmoothToCurve01 = (rawArr, smoothVal) => {
            if (!Array.isArray(rawArr) || rawArr.length === 0) return [0.0, 0.0];
            const s = Math.max(0.0, Math.min(1.0, parseFloat(smoothVal) || 0.0));
            const n = rawArr.length;
            if (s <= 1e-4 || n < 3) return rawArr.slice();
            const exactR = s * 18.0;
            const rHi = Math.max(1, Math.ceil(exactR));
            const sigma = Math.max(0.35, exactR * 0.45);
            const kernel = new Float32Array(2 * rHi + 1);
            let kSum = 0.0;
            for (let k = -rHi; k <= rHi; k++) {
                const w = Math.exp(-0.5 * (k / sigma) * (k / sigma));
                kernel[k + rHi] = w;
                kSum += w;
            }
            for (let k = 0; k < kernel.length; k++) kernel[k] /= kSum;
            const out = new Array(n);
            let cMin = Infinity, cMax = -Infinity;
            for (let i = 0; i < n; i++) {
                let acc = 0.0;
                for (let k = -rHi; k <= rHi; k++) {
                    const idx = Math.max(0, Math.min(n - 1, i + k));
                    acc += rawArr[idx] * kernel[k + rHi];
                }
                const v = exactR < 1.0 ? (rawArr[i] * (1.0 - exactR) + acc * exactR) : acc;
                out[i] = v;
                if (v < cMin) cMin = v;
                if (v > cMax) cMax = v;
            }
            if (cMax - cMin > 1e-6) {
                for (let i = 0; i < n; i++) out[i] = Math.max(0.0, Math.min(1.0, (out[i] - cMin) / (cMax - cMin)));
            }
            return out;
        };

        if (nodeData.name === "RTAudioCurve" || nodeData.name === "AudioCurve") {
            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                const node = this;

                if (Array.isArray(node.inputs)) {
                    const audioInp = node.inputs.find(i => i && (i.name === "Audio" || i.name === "audio"));
                    if (audioInp) { audioInp.name = "Audio"; audioInp.label = "Audio"; audioInp.type = "AUDIO"; }
                }
                if (Array.isArray(node.outputs)) {
                    if (node.outputs[0]) {
                        node.outputs[0].name = "curve"; node.outputs[0].label = "curve"; node.outputs[0].type = "FLOAT";
                    }
                    if (node.outputs[1]) {
                        node.outputs[1].name = "audio"; node.outputs[1].label = "audio"; node.outputs[1].type = "AUDIO";
                    } else if (node.addOutput) {
                        node.addOutput("audio", "AUDIO");
                    }
                }

                // Ensure `smooth` (0.0 - 1.0) native number widget exists right after `max`
                let wSmooth = node.widgets?.find(w => w && w.name === "smooth");
                if (!wSmooth) {
                    wSmooth = node.addWidget("number", "smooth", 0.0, null, { min: 0.0, max: 1.0, step: 0.5, precision: 2 });
                } else if (wSmooth.options) {
                    wSmooth.options.min = 0.0;
                    wSmooth.options.max = 1.0;
                    wSmooth.options.precision = 2;
                }

                node._rawNormCurve01 = null;
                node._normCurve01 = null;
                node._rawDecodedAudioBuffer = null;
                node._separatedAudioBuffer = null;
                node._backendWavUrl = null;
                node._backendSig = null;
                node._lastAudioSourceKey = null;
                node._isPlayingAudio = false;
                node._playbackSource = null; // "manual" | "stage" | null
                node._controlledByStageId = null;
                node._playStartTime = 0;
                node._playDuration = 0;
                node._activeAudioSource = null;
                node._activeHtmlAudio = null;
                node._playRafId = null;

                const getVal = (name, fb) => {
                    const w = node.widgets?.find(item => item && item.name === name);
                    return (w && w.value !== undefined) ? w.value : fb;
                };

                const getSharedAudioCtx = () => {
                    if (!window.__rtSharedAudioContext) {
                        const AC = window.AudioContext || window.webkitAudioContext;
                        if (AC) window.__rtSharedAudioContext = new AC();
                    }
                    if (window.__rtSharedAudioContext?.state === "suspended") {
                        window.__rtSharedAudioContext.resume().catch(() => {});
                    }
                    return window.__rtSharedAudioContext;
                };

                const PLAY_LABEL = "▶ 播放分离声音 (Play Audio)";
                const STOP_LABEL = "■ 停止播放 (Stop Audio)";
                const STAGE_SYNC_LABEL = "🔗 3D Stage 联动播放中 (Stage Synced)";
                const wPlayBtn = node.addWidget("button", PLAY_LABEL, null, () => {
                    // When associated 3D Stage playback is active, playback is controlled by 3D Stage
                    if (node._controlledByStageId != null && node._playbackSource === "stage") {
                        return;
                    }
                    startAudioPlayback({ source: "manual" });
                });
                wPlayBtn.serialize = false;

                const setPlayBtnState = (playing, source = node._playbackSource) => {
                    if (playing && source === "stage") {
                        wPlayBtn.name = STAGE_SYNC_LABEL;
                    } else {
                        wPlayBtn.name = playing ? STOP_LABEL : PLAY_LABEL;
                    }
                    wPlayBtn.label = wPlayBtn.name;
                    app.graph?.setDirtyCanvas(true, true);
                };

                // Comprehensive resolver for upstream LoadAudio / VHS_LoadAudio / audio preview nodes
                const resolveUpstreamLoadAudioFile = () => {
                    if (!Array.isArray(node.inputs) || !app.graph) return null;
                    const aInp = node.inputs.find(i => i && (i.name === "Audio" || i.name === "audio") && i.link != null);
                    if (!aInp) return null;
                    const lk = getGraphLink(app.graph, aInp.link);
                    const rawOrigin = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    const upNode = unwrapUpstreamStageNode(rawOrigin) || rawOrigin;
                    if (!upNode) return null;

                    let foundWidget = null;
                    let rawFilename = "";
                    let directAudioUrl = "";

                    const extractFilenameFromVal = (val) => {
                        if (!val) return "";
                        if (typeof val === "string") {
                            const s = val.trim();
                            if (!s || ["image", "audio", "video", "none", "choose file to upload"].includes(s.toLowerCase())) return "";
                            return s;
                        }
                        if (typeof val === "object") {
                            const fn = val.filename || val.name || val.file || val.path || "";
                            const sub = val.subfolder ? `${val.subfolder}/` : "";
                            const tp = val.type ? ` [${val.type}]` : "";
                            if (fn) return `${sub}${fn}${tp}`;
                        }
                        return "";
                    };

                    if (Array.isArray(upNode.widgets)) {
                        for (const wName of ["audio", "audio_file", "file", "filepath", "upload", "video", "audioUI"]) {
                            const w = upNode.widgets.find(it => it && it.name === wName);
                            if (w) {
                                const cand = extractFilenameFromVal(w.value);
                                if (cand) {
                                    foundWidget = w;
                                    rawFilename = cand;
                                    break;
                                }
                            }
                        }
                        if (!rawFilename) {
                            for (const w of upNode.widgets) {
                                if (!w || w.type === "button") continue;
                                const cand = extractFilenameFromVal(w.value);
                                if (cand && (/\.(wav|mp3|flac|ogg|m4a|aac|opus|mp4|webm|mov|mkv|wma|aiff)(\s*\[(input|output|temp)\])?$/i.test(cand) || w.type === "combo")) {
                                    foundWidget = w;
                                    rawFilename = cand;
                                    break;
                                }
                            }
                        }
                    }
                    if (!rawFilename && Array.isArray(upNode.widgets_values)) {
                        for (const wv of upNode.widgets_values) {
                            const cand = extractFilenameFromVal(wv);
                            if (cand && /\.(wav|mp3|flac|ogg|m4a|aac|opus|mp4|webm|mov|mkv|wma|aiff)(\s*\[(input|output|temp)\])?$/i.test(cand)) {
                                rawFilename = cand;
                                break;
                            }
                        }
                    }
                    if (!rawFilename && upNode.properties) {
                        for (const k of ["audio", "file", "audio_file", "filename"]) {
                            const cand = extractFilenameFromVal(upNode.properties[k]);
                            if (cand) { rawFilename = cand; break; }
                        }
                    }

                    // Also inspect DOM <audio> elements rendered inside ComfyUI Vue Nodes 2.0 for upNode
                    try {
                        const nodeDomCards = document.querySelectorAll(`[data-node-id="${upNode.id}"], .lg-node`);
                        for (const card of nodeDomCards) {
                            const isTargetCard = (card.dataset?.nodeId && String(card.dataset.nodeId) === String(upNode.id))
                                || (rawFilename && (card.textContent || "").includes(rawFilename.replace(/\s*\[.*?\]$/, "")));
                            if (!isTargetCard && nodeDomCards.length > 1) continue;
                            const audioEl = card.querySelector("audio");
                            const src = audioEl?.currentSrc || audioEl?.src || audioEl?.querySelector("source")?.src || "";
                            if (src) {
                                directAudioUrl = src;
                                if (!rawFilename) {
                                    try {
                                        const uObj = new URL(src, window.location.origin);
                                        const fnParam = uObj.searchParams.get("filename") || uObj.searchParams.get("file");
                                        const subParam = uObj.searchParams.get("subfolder");
                                        const typeParam = uObj.searchParams.get("type");
                                        if (fnParam) {
                                            rawFilename = `${subParam ? subParam + "/" : ""}${fnParam}${typeParam ? ` [${typeParam}]` : ""}`;
                                        } else {
                                            rawFilename = src;
                                        }
                                    } catch (e) {
                                        rawFilename = src;
                                    }
                                }
                                break;
                            }
                        }
                    } catch (e) {}

                    if (rawFilename || directAudioUrl) {
                        return {
                            node: upNode,
                            widget: foundWidget,
                            filename: rawFilename,
                            directUrl: directAudioUrl,
                            key: `${upNode.id}|${rawFilename}|${directAudioUrl}`
                        };
                    }
                    return null;
                };

                const buildFallbackCurve = (sepMode, durSec) => {
                    const numFrames = Math.max(2, Math.round(durSec * 24));
                    const arr = [];
                    for (let i = 0; i < numFrames; i++) {
                        const u = i / Math.max(1, numFrames - 1);
                        arr.push(sepMode === "drum"
                            ? Math.pow(Math.abs(Math.sin(u * Math.PI * durSec * 2.0)), 8)
                            : 0.5 + 0.5 * Math.sin(u * Math.PI * 2.0 * Math.max(1.0, durSec * 0.5)));
                    }
                    return arr;
                };

                const recomputeSmoothedCurveOnly = () => {
                    const sepMode = String(getVal("separate", "vigor")).toLowerCase();
                    const durSec = Math.max(0.1, parseFloat(getVal("length", 5.0)) || 5.0);
                    const smoothVal = Math.max(0.0, Math.min(1.0, parseFloat(getVal("smooth", 0.0)) || 0.0));
                    const rawArr = (Array.isArray(node._rawNormCurve01) && node._rawNormCurve01.length > 0)
                        ? node._rawNormCurve01
                        : buildFallbackCurve(sepMode, durSec);
                    node._normCurve01 = applySmoothToCurve01(rawArr, smoothVal);
                };

                // Client-side STFT Harmonic-Percussive Source Separation (HPSS) on decoded AudioBuffer
                const processAudioBufferSeparation = () => {
                    const sepMode = String(getVal("separate", "vigor")).toLowerCase();
                    const durSec = Math.max(0.1, parseFloat(getVal("length", 5.0)) || 5.0);
                    const startSec = Math.max(0.0, parseFloat(getVal("start", 0.0)) || 0.0);
                    const numFrames = Math.max(2, Math.round(durSec * 24));

                    const srcBuf = node._rawDecodedAudioBuffer;
                    if (!srcBuf) {
                        const curSig = `${sepMode}|${durSec.toFixed(2)}|${startSec.toFixed(2)}`;
                        if (node._backendSig !== curSig || !Array.isArray(node._rawNormCurve01) || node._rawNormCurve01.length === 0) {
                            node._rawNormCurve01 = buildFallbackCurve(sepMode, durSec);
                            node._separatedAudioBuffer = null;
                        }
                        recomputeSmoothedCurveOnly();
                        return;
                    }

                    const origSr = srcBuf.sampleRate || 44100;
                    const nCh = srcBuf.numberOfChannels || 1;
                    const totalLen = srcBuf.length;
                    const startSample = Math.max(0, Math.floor(startSec * origSr));
                    const segSamples = Math.max(1, Math.floor(durSec * origSr));

                    const monoOrig = new Float32Array(segSamples);
                    for (let ch = 0; ch < nCh; ch++) {
                        const chData = srcBuf.getChannelData(ch);
                        const copyEnd = Math.min(segSamples, Math.max(0, totalLen - startSample));
                        for (let i = 0; i < copyEnd; i++) {
                            monoOrig[i] += chData[startSample + i] / nCh;
                        }
                    }

                    const procSr = Math.min(16000, origSr);
                    const procLen = Math.max(64, Math.round(segSamples * (procSr / origSr)));
                    const segProc = new Float32Array(procLen);
                    if (procSr < origSr && segSamples > 1) {
                        const ratio = (segSamples - 1) / Math.max(1, procLen - 1);
                        for (let i = 0; i < procLen; i++) {
                            const pos = i * ratio;
                            const idx0 = Math.floor(pos), idx1 = Math.min(segSamples - 1, idx0 + 1);
                            segProc[i] = monoOrig[idx0] * (1.0 - (pos - idx0)) + monoOrig[idx1] * (pos - idx0);
                        }
                    } else {
                        segProc.set(monoOrig.subarray(0, procLen));
                    }

                    const nFft = 512, hop = 192, nBins = (nFft >> 1) + 1, padLen = nFft >> 1;
                    const paddedLen = procLen + nFft;
                    const padded = new Float32Array(paddedLen);
                    for (let i = 0; i < padLen; i++) {
                        padded[i] = segProc[Math.min(procLen - 1, padLen - i)];
                        padded[padLen + procLen + i] = segProc[Math.max(0, procLen - 2 - i)];
                    }
                    padded.set(segProc, padLen);

                    const win = new Float32Array(nFft);
                    for (let i = 0; i < nFft; i++) win[i] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * i) / (nFft - 1)));

                    const nStft = Math.max(1, Math.floor((paddedLen - nFft) / hop) + 1);
                    const stftRe = new Float32Array(nStft * nBins);
                    const stftIm = new Float32Array(nStft * nBins);
                    const mag = new Float32Array(nStft * nBins);
                    const bufRe = new Float32Array(nFft);
                    const bufIm = new Float32Array(nFft);

                    for (let t = 0; t < nStft; t++) {
                        const s0 = t * hop;
                        for (let i = 0; i < nFft; i++) {
                            bufRe[i] = (s0 + i < paddedLen ? padded[s0 + i] : 0.0) * win[i];
                            bufIm[i] = 0.0;
                        }
                        fftRadix2InPlace(bufRe, bufIm, false);
                        const rowOff = t * nBins;
                        for (let f = 0; f < nBins; f++) {
                            const r = bufRe[f], im = bufIm[f];
                            stftRe[rowOff + f] = r;
                            stftIm[rowOff + f] = im;
                            mag[rowOff + f] = Math.hypot(r, im);
                        }
                    }

                    const kt = Math.min(11, Math.max(3, ((nStft >> 1) << 1) - 1)), kf = 11;
                    const scratch = new Float32Array(25);
                    const medianOfScratch = (len) => {
                        for (let i = 1; i < len; i++) {
                            const v = scratch[i];
                            let j = i - 1;
                            while (j >= 0 && scratch[j] > v) { scratch[j + 1] = scratch[j]; j--; }
                            scratch[j + 1] = v;
                        }
                        return scratch[len >> 1];
                    };

                    const H = new Float32Array(nStft * nBins);
                    const P = new Float32Array(nStft * nBins);
                    const halfT = kt >> 1, halfF = kf >> 1;
                    for (let f = 0; f < nBins; f++) {
                        for (let t = 0; t < nStft; t++) {
                            for (let k = -halfT; k <= halfT; k++) {
                                scratch[k + halfT] = mag[Math.max(0, Math.min(nStft - 1, t + k)) * nBins + f];
                            }
                            H[t * nBins + f] = medianOfScratch(kt);
                        }
                    }
                    for (let t = 0; t < nStft; t++) {
                        const rowOff = t * nBins;
                        for (let f = 0; f < nBins; f++) {
                            for (let k = -halfF; k <= halfF; k++) {
                                scratch[k + halfF] = mag[rowOff + Math.max(0, Math.min(nBins - 1, f + k))];
                            }
                            P[rowOff + f] = medianOfScratch(kf);
                        }
                    }

                    const marginSq = 2.2 * 2.2;
                    const activeMask = new Float32Array(nStft * nBins);
                    const binHz = procSr / nFft;
                    if (sepMode === "drum") {
                        for (let idx = 0; idx < activeMask.length; idx++) {
                            const h2 = H[idx] * H[idx], p2 = P[idx] * P[idx];
                            activeMask[idx] = p2 / (p2 + marginSq * h2 + 1e-10);
                        }
                    } else {
                        for (let t = 0; t < nStft; t++) {
                            const rowOff = t * nBins;
                            for (let f = 0; f < nBins; f++) {
                                const idx = rowOff + f;
                                const subCut = 1.0 / (1.0 + Math.exp(-(f * binHz - 95.0) / 20.0));
                                const h2 = H[idx] * H[idx], p2 = P[idx] * P[idx];
                                activeMask[idx] = (h2 / (h2 + marginSq * p2 + 1e-10)) * subCut;
                            }
                        }
                    }

                    const outLen = (nStft - 1) * hop + nFft;
                    const yOut = new Float32Array(outLen);
                    const wSum = new Float32Array(outLen);
                    for (let t = 0; t < nStft; t++) {
                        const rowOff = t * nBins;
                        for (let f = 0; f < nBins; f++) {
                            const m = activeMask[rowOff + f];
                            bufRe[f] = stftRe[rowOff + f] * m;
                            bufIm[f] = stftIm[rowOff + f] * m;
                        }
                        for (let f = 1; f < nBins - 1; f++) {
                            bufRe[nFft - f] = bufRe[f];
                            bufIm[nFft - f] = -bufIm[f];
                        }
                        fftRadix2InPlace(bufRe, bufIm, true);
                        const s0 = t * hop;
                        for (let i = 0; i < nFft; i++) {
                            const w = win[i];
                            yOut[s0 + i] += bufRe[i] * w;
                            wSum[s0 + i] += w * w;
                        }
                    }
                    const sepProc = new Float32Array(procLen);
                    for (let i = 0; i < procLen; i++) {
                        const idx = padLen + i;
                        sepProc[i] = idx < outLen ? (yOut[idx] / Math.max(1e-6, wSum[idx])) : 0.0;
                    }

                    const normArr = new Array(numFrames).fill(0.0);
                    if (sepMode === "drum") {
                        const onsetEnv = new Float32Array(nStft);
                        for (let t = 1; t < nStft; t++) {
                            const curOff = t * nBins, prevOff = (t - 1) * nBins;
                            let fluxSum = 0.0;
                            for (let f = 1; f < nBins; f++) {
                                const freq = f * binHz;
                                if (freq < 30.0) continue;
                                const diff = Math.log1p(25.0 * mag[curOff + f] * activeMask[curOff + f]) - Math.log1p(25.0 * mag[prevOff + f] * activeMask[prevOff + f]);
                                if (diff > 0.0) fluxSum += diff * (freq <= 160.0 ? 1.5 : (freq <= 2200.0 ? 1.2 : 0.9));
                            }
                            onsetEnv[t] = fluxSum;
                        }
                        const kBase = Math.min(21, Math.max(3, ((nStft >> 2) << 1) - 1)), halfB = kBase >> 1;
                        const onsetClean = new Float32Array(nStft);
                        for (let t = 0; t < nStft; t++) {
                            for (let k = -halfB; k <= halfB; k++) scratch[k + halfB] = onsetEnv[Math.max(0, Math.min(nStft - 1, t + k))];
                            onsetClean[t] = Math.max(0.0, onsetEnv[t] - 0.85 * medianOfScratch(kBase));
                        }
                        const curveRaw = new Float32Array(numFrames);
                        for (let i = 0; i < numFrames; i++) {
                            const t0 = Math.min(nStft - 1, Math.max(0, Math.floor((i * nStft) / numFrames)));
                            const t1 = Math.min(nStft, Math.max(t0 + 1, Math.ceil(((i + 1) * nStft) / numFrames)));
                            let maxV = 0.0;
                            for (let t = t0; t < t1; t++) if (onsetClean[t] > maxV) maxV = onsetClean[t];
                            curveRaw[i] = maxV;
                        }
                        const sorted = Float32Array.from(curveRaw).sort();
                        const refMax = Math.max(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))] || 0.0, (sorted[sorted.length - 1] || 0.0) * 0.5, 1e-6);
                        let cMin = Infinity, cMax = -Infinity;
                        for (let i = 0; i < numFrames; i++) {
                            const v = Math.min(1.0, Math.max(0.0, curveRaw[i] / refMax));
                            normArr[i] = v;
                            if (v < cMin) cMin = v;
                            if (v > cMax) cMax = v;
                        }
                        if (cMax - cMin > 1e-6) {
                            for (let i = 0; i < numFrames; i++) normArr[i] = (normArr[i] - cMin) / (cMax - cMin);
                        }
                        for (let i = 0; i < procLen; i++) {
                            const fPos = (i / Math.max(1, procLen - 1)) * (numFrames - 1);
                            const f0 = Math.floor(fPos), f1 = Math.min(numFrames - 1, f0 + 1);
                            const env = normArr[f0] * (1.0 - (fPos - f0)) + normArr[f1] * (fPos - f0);
                            sepProc[i] *= (0.12 + 0.88 * Math.pow(Math.max(0.0, env), 0.55));
                        }
                    } else {
                        const loudnessStft = new Float32Array(nStft);
                        for (let t = 0; t < nStft; t++) {
                            const rowOff = t * nBins;
                            let pSum = 0.0;
                            for (let f = 1; f < nBins; f++) {
                                const freq = f * binHz;
                                const wHarm = (1.0 / (1.0 + Math.exp(-(freq - 110.0) / 30.0))) * (1.0 / (1.0 + Math.exp((freq - 4800.0) / 600.0)));
                                const hm = mag[rowOff + f] * activeMask[rowOff + f];
                                pSum += hm * hm * wHarm;
                            }
                            loudnessStft[t] = Math.pow(pSum + 1e-12, 0.3);
                        }
                        const curveRaw = new Float32Array(numFrames);
                        for (let i = 0; i < numFrames; i++) {
                            const pos = (i / Math.max(1, numFrames - 1)) * (nStft - 1);
                            const t0 = Math.floor(pos), t1 = Math.min(nStft - 1, t0 + 1);
                            curveRaw[i] = loudnessStft[t0] * (1.0 - (pos - t0)) + loudnessStft[t1] * (pos - t0);
                        }
                        let cMin = Infinity, cMax = -Infinity;
                        for (let i = 0; i < numFrames; i++) {
                            const v = 0.1 * curveRaw[Math.max(0, i - 2)] + 0.2 * curveRaw[Math.max(0, i - 1)] + 0.4 * curveRaw[i] + 0.2 * curveRaw[Math.min(numFrames - 1, i + 1)] + 0.1 * curveRaw[Math.min(numFrames - 1, i + 2)];
                            normArr[i] = v;
                            if (v < cMin) cMin = v;
                            if (v > cMax) cMax = v;
                        }
                        if (cMax - cMin > 1e-6) {
                            for (let i = 0; i < numFrames; i++) normArr[i] = (normArr[i] - cMin) / (cMax - cMin);
                        }
                    }

                    node._rawNormCurve01 = normArr;
                    recomputeSmoothedCurveOnly();

                    let peak = 0.0;
                    for (let i = 0; i < procLen; i++) if (Math.abs(sepProc[i]) > peak) peak = Math.abs(sepProc[i]);
                    if (peak > 1e-5) {
                        const gain = 0.92 / peak;
                        for (let i = 0; i < procLen; i++) sepProc[i] *= gain;
                    }
                    const actx = getSharedAudioCtx();
                    if (actx) {
                        const outBuf = actx.createBuffer(1, segSamples, origSr);
                        const outCh = outBuf.getChannelData(0);
                        if (procLen !== segSamples) {
                            const ratio = (procLen - 1) / Math.max(1, segSamples - 1);
                            for (let i = 0; i < segSamples; i++) {
                                const pos = i * ratio;
                                const idx0 = Math.floor(pos), idx1 = Math.min(procLen - 1, idx0 + 1);
                                outCh[i] = sepProc[idx0] * (1.0 - (pos - idx0)) + sepProc[idx1] * (pos - idx0);
                            }
                        } else {
                            outCh.set(sepProc);
                        }
                        node._separatedAudioBuffer = outBuf;
                    }
                };

                const syncUpstreamAudioSource = async (forceReload = false) => {
                    const info = resolveUpstreamLoadAudioFile();
                    if (!info || (!info.filename && !info.directUrl)) {
                        node._lastAudioSourceKey = null;
                        node._rawDecodedAudioBuffer = null;
                        processAudioBufferSeparation();
                        view.scheduleRender();
                        return;
                    }
                    if (info.widget && !info.widget.__rtAudioCurveHooked) {
                        info.widget.__rtAudioCurveHooked = true;
                        const origCb = info.widget.callback;
                        info.widget.callback = function () {
                            if (origCb) origCb.apply(this, arguments);
                            setTimeout(() => syncUpstreamAudioSource(true), 20);
                        };
                    }
                    if (!forceReload && node._lastAudioSourceKey === info.key && node._rawDecodedAudioBuffer) {
                        processAudioBufferSeparation();
                        view.scheduleRender();
                        broadcastCameraControlSyncToAllStudios();
                        return;
                    }
                    node._lastAudioSourceKey = info.key;
                    node._rawDecodedAudioBuffer = null;

                    const candidateUrls = [];
                    if (info.directUrl) candidateUrls.push(info.directUrl);
                    if (info.filename) {
                        let rawFn = info.filename.trim();
                        let folderType = "input";
                        const mTag = rawFn.match(/^(.*?)\s*\[(input|output|temp)\]\s*$/i);
                        if (mTag) {
                            rawFn = mTag[1].trim();
                            folderType = mTag[2].toLowerCase();
                        }
                        const normFn = rawFn.replace(/\\/g, "/");
                        let filename = normFn, subfolder = "";
                        const slashIdx = normFn.lastIndexOf("/");
                        if (slashIdx !== -1) {
                            subfolder = normFn.slice(0, slashIdx);
                            filename = normFn.slice(slashIdx + 1);
                        }
                        candidateUrls.push(
                            `/view?filename=${encodeURIComponent(filename)}&type=${folderType}${subfolder ? `&subfolder=${encodeURIComponent(subfolder)}` : ""}`,
                            `/api/view?filename=${encodeURIComponent(filename)}&type=${folderType}${subfolder ? `&subfolder=${encodeURIComponent(subfolder)}` : ""}`,
                            `/rt_3d_vp/serve_audio?file=${encodeURIComponent(info.filename)}`,
                            `/rt_3d_vp/serve_audio?file=${encodeURIComponent(rawFn)}`
                        );
                    }

                    const actx = getSharedAudioCtx();
                    for (const u of candidateUrls) {
                        try {
                            const resp = await fetch(u);
                            if (resp.ok) {
                                const arrBuf = await resp.arrayBuffer();
                                if (actx && arrBuf && arrBuf.byteLength > 64) {
                                    node._rawDecodedAudioBuffer = await actx.decodeAudioData(arrBuf.slice(0));
                                    if (node._rawDecodedAudioBuffer) break;
                                }
                            }
                        } catch (innerErr) {}
                    }

                    if (node._rawDecodedAudioBuffer) {
                        processAudioBufferSeparation();
                        view.scheduleRender();
                        broadcastCameraControlSyncToAllStudios();
                        return;
                    }

                    // Fallback to backend `/rt_3d_vp/separate_audio` if browser AudioContext could not fetch/decode directly
                    try {
                        const sepMode = String(getVal("separate", "vigor")).toLowerCase();
                        const durSec = Math.max(0.1, parseFloat(getVal("length", 5.0)) || 5.0);
                        const startSec = Math.max(0.0, parseFloat(getVal("start", 0.0)) || 0.0);
                        const minVal = parseFloat(getVal("min", 0.0)) || 0.0;
                        const maxVal = parseFloat(getVal("max", 1.0)) || 1.0;
                        const smoothVal = Math.max(0.0, Math.min(1.0, parseFloat(getVal("smooth", 0.0)) || 0.0));
                        const resp = await fetch("/rt_3d_vp/separate_audio", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                file: info.filename,
                                separate: sepMode,
                                length: durSec,
                                start: startSec,
                                min: minVal,
                                max: maxVal,
                                smooth: smoothVal,
                                node_id: node.id || "preview"
                            })
                        });
                        if (resp.ok) {
                            const data = await resp.json();
                            if (data.has_real_audio && Array.isArray(data.raw_norm_values) && data.raw_norm_values.length > 0) {
                                node._rawNormCurve01 = data.raw_norm_values;
                                recomputeSmoothedCurveOnly();
                                node._backendWavUrl = data.audio_url || data.audio_wav || null;
                                node._backendSig = `${sepMode}|${durSec.toFixed(2)}|${startSec.toFixed(2)}`;
                            }
                        }
                    } catch (e) {}

                    if (!Array.isArray(node._normCurve01) || node._normCurve01.length === 0) {
                        processAudioBufferSeparation();
                    }
                    view.scheduleRender();
                    broadcastCameraControlSyncToAllStudios();
                };

                const stopAudioPlayback = (keepStageLock = false) => {
                    node._isPlayingAudio = false;
                    if (!keepStageLock) {
                        node._playbackSource = null;
                        node._controlledByStageId = null;
                    }
                    if (node._playRafId) { cancelAnimationFrame(node._playRafId); node._playRafId = null; }
                    if (node._activeAudioSource) {
                        try { node._activeAudioSource.stop(); } catch (e) {}
                        try { node._activeAudioSource.disconnect(); } catch (e) {}
                        node._activeAudioSource = null;
                    }
                    if (node._activeHtmlAudio) {
                        try { node._activeHtmlAudio.pause(); node._activeHtmlAudio.currentTime = 0; } catch (e) {}
                        node._activeHtmlAudio = null;
                    }
                    setPlayBtnState(false, keepStageLock ? "stage" : null);
                    view.scheduleRender();
                };

                const startAudioPlayback = async (opts = {}) => {
                    const forcePlay = !!(opts && opts.forcePlay);
                    const playSource = opts?.source || "manual";
                    const stageId = opts?.stageId ?? null;
                    const reqOffsetSec = Math.max(0.0, Number(opts?.offsetSec) || 0.0);
                    const actx = getSharedAudioCtx();
                    if (!forcePlay && node._isPlayingAudio) {
                        stopAudioPlayback(false);
                        return;
                    }
                    await syncUpstreamAudioSource(false);
                    if (actx && actx.state === "suspended") {
                        try { await actx.resume(); } catch (e) {}
                    }
                    const durSec = Math.max(0.1, parseFloat(getVal("length", 5.0)) || 5.0);
                    const sepMode = String(getVal("separate", "vigor")).toLowerCase();

                    const runPlayheadLoop = () => {
                        const tick = () => {
                            if (!node._isPlayingAudio) return;
                            view.render();
                            node._playRafId = requestAnimationFrame(tick);
                        };
                        node._playRafId = requestAnimationFrame(tick);
                    };

                    if (actx && node._separatedAudioBuffer) {
                        stopAudioPlayback(playSource === "stage");
                        const bufDur = node._separatedAudioBuffer.duration || durSec;
                        const playOff = Math.min(Math.max(0.0, bufDur - 0.02), reqOffsetSec % Math.max(0.1, bufDur));
                        const srcNode = actx.createBufferSource();
                        srcNode.buffer = node._separatedAudioBuffer;
                        srcNode.connect(actx.destination);
                        node._activeAudioSource = srcNode;
                        node._isPlayingAudio = true;
                        node._playbackSource = playSource;
                        node._controlledByStageId = playSource === "stage" ? stageId : null;
                        node._playStartTime = actx.currentTime - playOff;
                        node._playDuration = bufDur;
                        setPlayBtnState(true, playSource);
                        srcNode.onended = () => {
                            if (node._activeAudioSource === srcNode && node._isPlayingAudio) {
                                stopAudioPlayback(node._playbackSource === "stage");
                            }
                        };
                        srcNode.start(0, playOff);
                        runPlayheadLoop();
                        return;
                    }

                    if (node._backendWavUrl) {
                        stopAudioPlayback(playSource === "stage");
                        const playOff = reqOffsetSec % Math.max(0.1, durSec);
                        const audioEl = new Audio(node._backendWavUrl);
                        try { audioEl.currentTime = playOff; } catch (e) {}
                        node._activeHtmlAudio = audioEl;
                        node._isPlayingAudio = true;
                        node._playbackSource = playSource;
                        node._controlledByStageId = playSource === "stage" ? stageId : null;
                        node._playStartTime = (performance.now() / 1000.0) - playOff;
                        node._playDuration = durSec;
                        setPlayBtnState(true, playSource);
                        audioEl.onended = () => {
                            if (node._activeHtmlAudio === audioEl && node._isPlayingAudio) {
                                stopAudioPlayback(node._playbackSource === "stage");
                            }
                        };
                        audioEl.play().catch(() => stopAudioPlayback(false));
                        runPlayheadLoop();
                        return;
                    }

                    if (actx) {
                        stopAudioPlayback(playSource === "stage");
                        const playOff = Math.min(Math.max(0.0, durSec - 0.02), reqOffsetSec % Math.max(0.1, durSec));
                        const sr = actx.sampleRate || 44100;
                        const segSamples = Math.max(1, Math.floor(durSec * sr));
                        const synthBuf = actx.createBuffer(1, segSamples, sr);
                        const chData = synthBuf.getChannelData(0);
                        const normArr = Array.isArray(node._normCurve01) && node._normCurve01.length > 0 ? node._normCurve01 : [0.5, 0.5];
                        const nF = normArr.length;
                        for (let i = 0; i < segSamples; i++) {
                            const fPos = (i / Math.max(1, segSamples - 1)) * (nF - 1);
                            const f0 = Math.floor(fPos), f1 = Math.min(nF - 1, f0 + 1);
                            const env = normArr[f0] * (1.0 - (fPos - f0)) + normArr[f1] * (fPos - f0);
                            chData[i] = Math.sin(2.0 * Math.PI * (sepMode === "drum" ? 95.0 : 261.6) * (i / sr)) * env * 0.6;
                        }
                        const srcNode = actx.createBufferSource();
                        srcNode.buffer = synthBuf;
                        srcNode.connect(actx.destination);
                        node._activeAudioSource = srcNode;
                        node._isPlayingAudio = true;
                        node._playbackSource = playSource;
                        node._controlledByStageId = playSource === "stage" ? stageId : null;
                        node._playStartTime = actx.currentTime - playOff;
                        node._playDuration = durSec;
                        setPlayBtnState(true, playSource);
                        srcNode.onended = () => {
                            if (node._activeAudioSource === srcNode && node._isPlayingAudio) {
                                stopAudioPlayback(node._playbackSource === "stage");
                            }
                        };
                        srcNode.start(0, playOff);
                        runPlayheadLoop();
                    }
                };

                node.startStudioSyncedAudio = (offsetSec = 0, stageId = "stage") => startAudioPlayback({
                    forcePlay: true,
                    source: "stage",
                    stageId,
                    offsetSec
                });
                node.stopStudioSyncedAudio = (stageId = null) => {
                    // Never interrupt standalone manual playback when 3D Stage is not the active controller
                    if (node._playbackSource === "stage" && (stageId == null || node._controlledByStageId == null || node._controlledByStageId === stageId)) {
                        stopAudioPlayback(false);
                    }
                };

                node.getEvaluatedCurvePacket = () => {
                    const minVal = parseFloat(getVal("min", 0.0));
                    const maxVal = parseFloat(getVal("max", 1.0));
                    const normArr = Array.isArray(node._normCurve01) && node._normCurve01.length > 0 ? node._normCurve01 : [0.0, 1.0];
                    const values = [], keyframes = [];
                    const count = Math.max(2, normArr.length);
                    for (let f = 0; f < count; f++) {
                        const v = parseFloat((minVal + normArr[f] * (maxVal - minVal)).toFixed(4));
                        values.push(v);
                        keyframes.push({ frame: f, value: v, interpolation: "smooth" });
                    }
                    return { type: "curve", values, keyframes, step: 1, minVal, maxVal };
                };

                node.onBackendAudioCurveUpdated = (detail) => {
                    if (Array.isArray(detail.raw_norm_values) && detail.raw_norm_values.length > 0) {
                        node._rawNormCurve01 = detail.raw_norm_values;
                        recomputeSmoothedCurveOnly();
                    } else if (Array.isArray(detail.norm_values) && detail.norm_values.length > 0) {
                        node._rawNormCurve01 = detail.norm_values;
                        node._normCurve01 = detail.norm_values;
                    }
                    if (detail.audio_url || detail.audio_wav) {
                        node._backendWavUrl = detail.audio_url || detail.audio_wav;
                        const sepMode = String(detail.separate || getVal("separate", "vigor")).toLowerCase();
                        const durSec = Math.max(0.1, parseFloat(detail.length ?? getVal("length", 5.0)) || 5.0);
                        const startSec = Math.max(0.0, parseFloat(detail.start ?? getVal("start", 0.0)) || 0.0);
                        node._backendSig = `${sepMode}|${durSec.toFixed(2)}|${startSec.toFixed(2)}`;
                    }
                    view.scheduleRender();
                    broadcastCameraControlSyncToAllStudios();
                };

                const view = mount2DCurveCoordinateView(node, {
                    anchorName: "audio_curve_vue_anchor",
                    defaultW: 360,
                    defaultH: 485,
                    minW: 240,
                    minH: 380,
                    fallbackTopPx: 284,
                    getPlotSpec: () => {
                        const sepMode = String(getVal("separate", "vigor")).toLowerCase();
                        const durSec = Math.max(0.1, parseFloat(getVal("length", 5.0)) || 5.0);
                        const startSec = Math.max(0.0, parseFloat(getVal("start", 0.0)) || 0.0);
                        const minVal = parseFloat(getVal("min", 0.0));
                        const maxVal = parseFloat(getVal("max", 1.0));
                        const normArr = Array.isArray(node._normCurve01) && node._normCurve01.length > 0 ? node._normCurve01 : [0.0, 0.0];
                        const points = normArr.map((v01, i) => ({
                            u: i / Math.max(1, normArr.length - 1),
                            val: minVal + v01 * (maxVal - minVal)
                        }));
                        let playheadProgress = -1;
                        if (node._isPlayingAudio) {
                            let elapsed = 0;
                            if (node._activeAudioSource && window.__rtSharedAudioContext) {
                                elapsed = window.__rtSharedAudioContext.currentTime - node._playStartTime;
                            } else if (node._activeHtmlAudio) {
                                elapsed = node._activeHtmlAudio.currentTime || 0;
                            }
                            playheadProgress = Math.max(0.0, Math.min(1.0, elapsed / Math.max(0.1, node._playDuration || durSec)));
                        }
                        return {
                            minVal,
                            maxVal,
                            rightHeader: `${sepMode === "drum" ? "节奏 (drum)" : "强度 (vigor)"}: [${startSec.toFixed(1)}s → ${(startSec + durSec).toFixed(1)}s]`,
                            formatXTick: (frac) => `${(startSec + frac * durSec).toFixed(1)}s`,
                            points,
                            dots: [],
                            strokeColor: sepMode === "drum" ? "#f59e0b" : "#00d2ff",
                            fillColorTop: sepMode === "drum" ? "rgba(245, 158, 11, 0.25)" : "rgba(0, 210, 255, 0.22)",
                            playheadProgress,
                            evalHover: (u) => {
                                const idx = Math.min(normArr.length - 1, Math.max(0, Math.round(u * (normArr.length - 1))));
                                const val = minVal + (normArr[idx] || 0) * (maxVal - minVal);
                                const hSec = startSec + u * durSec;
                                return { u, val, text: `${hSec.toFixed(2)}s (帧:${idx}) | 值:${val.toFixed(3)}` };
                            }
                        };
                    }
                });

                node.widgets?.forEach(w => {
                    if (w === wPlayBtn || w.name === "audio_curve_vue_anchor") return;
                    const origCallback = w.callback;
                    w.callback = function () {
                        if (origCallback) origCallback.apply(this, arguments);
                        if (w.name === "smooth" || w.name === "min" || w.name === "max") {
                            recomputeSmoothedCurveOnly();
                            view.scheduleRender();
                            broadcastCameraControlSyncToAllStudios();
                        } else {
                            processAudioBufferSeparation();
                            view.scheduleRender();
                            broadcastCameraControlSyncToAllStudios();
                        }
                    };
                });

                // Automatic watcher for upstream LoadAudio file uploads/changes (since ComfyUI's "choose file to upload" mutates widget.value asynchronously without firing onConnectionsChange)
                const upstreamWatchTimer = setInterval(() => {
                    if (!app.graph || !Array.isArray(app.graph._nodes) || !app.graph._nodes.includes(node)) return;
                    const info = resolveUpstreamLoadAudioFile();
                    const curKey = info ? info.key : null;
                    if (curKey !== node._lastAudioSourceKey) {
                        syncUpstreamAudioSource(true);
                    }
                }, 600);

                const origOnConnChange = node.onConnectionsChange;
                node.onConnectionsChange = function () {
                    if (origOnConnChange) origOnConnChange.apply(this, arguments);
                    setTimeout(() => syncUpstreamAudioSource(true), 30);
                };

                const origOnConfigure = node.onConfigure;
                node.onConfigure = function (info) {
                    node._initialSizeLocked = true;
                    if (origOnConfigure) origOnConfigure.apply(this, arguments);
                    if (Array.isArray(node.outputs)) {
                        if (node.outputs[0]) {
                            node.outputs[0].name = "curve"; node.outputs[0].label = "curve"; node.outputs[0].type = "FLOAT";
                        }
                        if (node.outputs[1]) {
                            node.outputs[1].name = "audio"; node.outputs[1].label = "audio"; node.outputs[1].type = "AUDIO";
                        } else if (node.addOutput) {
                            node.addOutput("audio", "AUDIO");
                        }
                    }
                    if (info && Array.isArray(info.size) && info.size.length >= 2 && info.size[1] < 380) {
                        node.setSize([Math.max(240, info.size[0]), 485]);
                    }
                    setTimeout(() => { syncUpstreamAudioSource(true); view.scheduleRender(); }, 50);
                };

                const origOnRemoved = node.onRemoved;
                node.onRemoved = function () {
                    clearInterval(upstreamWatchTimer);
                    stopAudioPlayback();
                    view.cleanup();
                    if (origOnRemoved) origOnRemoved.apply(this, arguments);
                };

                setTimeout(() => { node._initialSizeLocked = true; syncUpstreamAudioSource(true); view.scheduleRender(); }, 60);
                setTimeout(view.scheduleRender, 200);
            };
        }

        if (nodeData.name === "RTCameraSolver" || nodeData.name === "VideoCameraSolver") {
            const SOLVER_PARAM_TOOLTIPS = {
                base_fov: "广角参考视频建议设为 60 ~ 75（约 18–24mm 镜头），标准叙事镜头保持 45 ~ 50（约 35–50mm），特写长焦设为 25 ~ 35（约 85mm）",
                translation_scale: "当参考视频有明显的推轨（Dolly）或横移（Truck）但 3D 机位移动距离偏小时调大该值；仅校准推拉/平移与旋转之间的比例关系",
                rotation_scale: "当参考视频为固定机位大幅度甩镜/摇镜时调大该值（如 50 ~ 90）；若画面主体运动干扰导致旋转过大可调小至 15 ~ 25",
                smoothing_window: "设为 1 保留原始高频手持抖动感；设为 5 ~ 9 过滤光流噪点并获得丝滑的稳定器运镜；设为 15+ 适合大范围航拍慢速轨迹"
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                const node = this;

                const ensureNumWidget = (name, defVal, minV, maxV, stepV, prec = 1) => {
                    let w = node.widgets?.find(it => it && it.name === name);
                    if (!w) {
                        w = node.addWidget("number", name, defVal, null, { min: minV, max: maxV, step: stepV, precision: prec });
                    } else if (w.options) {
                        w.options.min = minV;
                        w.options.max = maxV;
                        w.options.precision = prec;
                    }
                    return w;
                };

                ensureNumWidget("strength", 1.0, 0.0, 10.0, 1, 2);
                ensureNumWidget("speed", 1.0, 0.1, 10.0, 1, 2);

                // Apply tooltips to base_fov, translation_scale, rotation_scale, smoothing_window
                if (Array.isArray(node.widgets)) {
                    for (const w of node.widgets) {
                        if (w && SOLVER_PARAM_TOOLTIPS[w.name]) {
                            w.tooltip = SOLVER_PARAM_TOOLTIPS[w.name];
                            if (w.options && typeof w.options === "object") {
                                w.options.tooltip = SOLVER_PARAM_TOOLTIPS[w.name];
                            }
                        }
                    }
                }

                const getVal = (name, fb) => {
                    const w = node.widgets?.find(it => it && it.name === name);
                    return (w && w.value !== undefined) ? w.value : fb;
                };

                node._backendRawUnitFlow = null;
                node._solverDeltas = null;

                // Build default or backend-driven unit flow and evaluate smoothed, scaled, speed-resampled 6DoF deltas
                const recomputeSolverTrajectory = () => {
                    const fps = Math.max(1, parseInt(getVal("fps", 24), 10) || 24);
                    const baseFov = parseFloat(getVal("base_fov", 50.0)) || 50.0;
                    const transScale = Math.max(0.1, parseFloat(getVal("translation_scale", 4.0)) || 4.0);
                    const rotScale = Math.max(1.0, parseFloat(getVal("rotation_scale", 35.0)) || 35.0);
                    const smoothWin = Math.max(1, parseInt(getVal("smoothing_window", 5), 10) || 5);
                    const rawStrength = parseFloat(getVal("strength", 1.0));
                    const strength = Math.max(0.0, isNaN(rawStrength) ? 1.0 : rawStrength);
                    const speed = Math.max(0.1, parseFloat(getVal("speed", 1.0)) || 1.0);

                    let unitDx, unitDy, unitDz, unitDrx, unitDry, unitDrz;
                    let nFrames = 120;

                    if (node._backendRawUnitFlow && Array.isArray(node._backendRawUnitFlow.ux) && node._backendRawUnitFlow.ux.length > 1) {
                        const bf = node._backendRawUnitFlow;
                        nFrames = bf.ux.length;
                        unitDx = bf.ux.map(v => v * transScale);
                        unitDy = bf.uy.map(v => v * transScale);
                        unitDz = bf.uz.map(v => v * transScale);
                        unitDrx = bf.urx.map(v => v * rotScale);
                        unitDry = bf.ury.map(v => v * rotScale);
                        unitDrz = bf.urz.map(v => v * rotScale);
                    } else {
                        // Characteristic preview camera motion profile when awaiting backend video execution
                        nFrames = 120;
                        unitDx = new Array(nFrames);
                        unitDy = new Array(nFrames);
                        unitDz = new Array(nFrames);
                        unitDrx = new Array(nFrames);
                        unitDry = new Array(nFrames);
                        unitDrz = new Array(nFrames);
                        for (let i = 0; i < nFrames; i++) {
                            const u = i / Math.max(1, nFrames - 1);
                            const s = u * u * (3 - 2 * u);
                            unitDx[i] = (0.18 * Math.sin(u * Math.PI * 2.0) + 0.03 * Math.sin(u * Math.PI * 9.0)) * (transScale / 4.0);
                            unitDy[i] = (0.08 * Math.sin(u * Math.PI * 3.0 - 0.4) + 0.02 * Math.cos(u * Math.PI * 11.0)) * (transScale / 4.0);
                            unitDz[i] = (-1.45 * s + 0.04 * Math.sin(u * Math.PI * 6.0)) * (transScale / 4.0);
                            unitDrx[i] = (3.2 * Math.sin(u * Math.PI * 2.5) + 0.6 * Math.sin(u * Math.PI * 10.0)) * (rotScale / 35.0);
                            unitDry[i] = (-8.5 * Math.sin(u * Math.PI * 1.8) + 0.8 * Math.cos(u * Math.PI * 8.0)) * (rotScale / 35.0);
                            unitDrz[i] = (1.6 * Math.sin(u * Math.PI * 3.5)) * (rotScale / 35.0);
                        }
                    }

                    const smooth1D = (seq, win) => {
                        if (win <= 1 || seq.length <= 2) return seq.slice();
                        const half = Math.floor(win / 2);
                        const out = new Array(seq.length);
                        for (let i = 0; i < seq.length; i++) {
                            let s = Math.max(0, i - half), e = Math.min(seq.length, i + half + 1), sum = 0;
                            for (let k = s; k < e; k++) sum += seq[k];
                            out[i] = sum / Math.max(1, e - s);
                        }
                        return out;
                    };

                    const smDx = smooth1D(unitDx, smoothWin);
                    const smDy = smooth1D(unitDy, smoothWin);
                    const smDz = smooth1D(unitDz, smoothWin);
                    const smDrx = smooth1D(unitDrx, smoothWin);
                    const smDry = smooth1D(unitDry, smoothWin);
                    const smDrz = smooth1D(unitDrz, smoothWin);

                    const resampleAndScale = (arr) => {
                        const n = arr.length;
                        if (n <= 1) return [0];
                        const b0 = arr[0] || 0;
                        const out = new Array(n);
                        for (let i = 0; i < n; i++) {
                            const pos = Math.min(n - 1, Math.max(0, i * speed));
                            const i0 = Math.floor(pos), i1 = Math.min(n - 1, i0 + 1);
                            const fr = pos - i0;
                            const val = ((arr[i0] - b0) * (1 - fr) + (arr[i1] - b0) * fr) * strength;
                            out[i] = parseFloat(val.toFixed(4));
                        }
                        return out;
                    };

                    node._solverDeltas = {
                        dx: resampleAndScale(smDx),
                        dy: resampleAndScale(smDy),
                        dz: resampleAndScale(smDz),
                        drx: resampleAndScale(smDrx),
                        dry: resampleAndScale(smDry),
                        drz: resampleAndScale(smDrz),
                        strength,
                        speed,
                        fps,
                        base_fov: baseFov,
                        n_frames: nFrames
                    };
                };

                recomputeSolverTrajectory();

                node.getEvaluatedSolverDeltas = () => {
                    // v0.7.1: with solver = vggt_3d the backend's real 3D solve wins over the in-browser FFT preview
                    const mode = String(node.widgets?.find(w => w && w.name === "solver")?.value || "");
                    const vd = node._vggtDeltas || node.properties?.rt_vggt_deltas;
                    if (mode.startsWith("vggt") && vd && Array.isArray(vd.dx) && vd.dx.length > 0) {
                        // plain copy: node.properties can be a reactive Proxy, which postMessage cannot clone
                        // (the Stage would silently never receive the Camera Control packet)
                        if (node._vggtDeltasPlainSrc !== vd) {
                            node._vggtDeltasPlain = JSON.parse(JSON.stringify(vd));
                            node._vggtDeltasPlainSrc = vd;
                        }
                        return node._vggtDeltasPlain;
                    }
                    if (!node._solverDeltas) recomputeSolverTrajectory();
                    return node._solverDeltas;
                };

                const SOLVER_BTN_IDLE = "Solver";
                const SOLVER_BTN_BUSY = "Solving...";

                const resolveUpstreamVideoInputInfo = () => {
                    if (!Array.isArray(node.inputs) || !app.graph) return null;
                    const imgInp = node.inputs.find(i => i && i.name === "images" && i.link != null);
                    if (!imgInp) return null;
                    const lk = getGraphLink(app.graph, imgInp.link);
                    const rawOrigin = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    const upNode = unwrapUpstreamStageNode(rawOrigin) || rawOrigin;
                    if (!upNode) return null;

                    const extractFn = (val) => {
                        if (!val) return "";
                        if (typeof val === "string") {
                            const s = val.trim();
                            if (!s || ["image", "video", "none", "choose file to upload"].includes(s.toLowerCase())) return "";
                            return s;
                        }
                        if (typeof val === "object") {
                            const fn = val.filename || val.name || val.file || val.path || "";
                            const sub = val.subfolder ? `${val.subfolder}/` : "";
                            const tp = val.type ? ` [${val.type}]` : "";
                            if (fn) return `${sub}${fn}${tp}`;
                        }
                        return "";
                    };

                    let filename = "";
                    const getUpW = (n) => upNode.widgets?.find(it => it && it.name === n)?.value;
                    if (Array.isArray(upNode.widgets)) {
                        for (const wName of ["video", "file", "video_path", "image", "directory", "upload"]) {
                            const cand = extractFn(getUpW(wName));
                            if (cand) { filename = cand; break; }
                        }
                        if (!filename) {
                            for (const w of upNode.widgets) {
                                if (!w || w.type === "button") continue;
                                const cand = extractFn(w.value);
                                if (cand && /\.(mp4|mov|webm|mkv|avi|gif|png|jpg|jpeg|webp)(\s*\[(input|output|temp)\])?$/i.test(cand)) {
                                    filename = cand;
                                    break;
                                }
                            }
                        }
                    }
                    return {
                        upNode,
                        filename,
                        frame_load_cap: parseInt(getUpW("frame_load_cap") || 0, 10) || 0,
                        skip_first_frames: parseInt(getUpW("skip_first_frames") || 0, 10) || 0,
                        select_every_nth: parseInt(getUpW("select_every_nth") || 1, 10) || 1
                    };
                };

                const triggerSolveCameraInput = async () => {
                    const upInfo = resolveUpstreamVideoInputInfo();
                    wSolverBtn.name = SOLVER_BTN_BUSY;
                    wSolverBtn.label = SOLVER_BTN_BUSY;
                    app.graph?.setDirtyCanvas(true, true);

                    let solvedDirectly = false;
                    try {
                        if (upInfo && upInfo.filename) {
                            const resp = await fetch("/rt_3d_vp/solve_video", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    file: upInfo.filename,
                                    fps: parseInt(getVal("fps", 24), 10) || 24,
                                    base_fov: parseFloat(getVal("base_fov", 50.0)) || 50.0,
                                    translation_scale: parseFloat(getVal("translation_scale", 4.0)) || 4.0,
                                    rotation_scale: parseFloat(getVal("rotation_scale", 35.0)) || 35.0,
                                    smoothing_window: parseInt(getVal("smoothing_window", 5), 10) || 5,
                                    strength: parseFloat(getVal("strength", 1.0)),
                                    speed: parseFloat(getVal("speed", 1.0)) || 1.0,
                                    frame_load_cap: upInfo.frame_load_cap,
                                    skip_first_frames: upInfo.skip_first_frames,
                                    select_every_nth: upInfo.select_every_nth,
                                    node_id: node.id || "preview"
                                })
                            });
                            if (resp.ok) {
                                const data = await resp.json();
                                if (data && data.status === "ok" && data.has_real_video && data.solver_deltas) {
                                    solvedDirectly = true;
                                    node.onBackendCameraSolverUpdated(data);
                                }
                            }
                        }

                        if (!solvedDirectly && upInfo && app.graphToPrompt) {
                            const p = await app.graphToPrompt();
                            if (p && p.output) {
                                const targetKey = String(node.id);
                                const subgraph = {};
                                const visit = (nid) => {
                                    const k = String(nid);
                                    if (subgraph[k] || !p.output[k]) return;
                                    subgraph[k] = p.output[k];
                                    const inps = p.output[k].inputs || {};
                                    for (const v of Object.values(inps)) {
                                        if (Array.isArray(v) && v.length >= 1 && (typeof v[0] === "string" || typeof v[0] === "number")) {
                                            visit(v[0]);
                                        }
                                    }
                                };
                                visit(targetKey);
                                if (Object.keys(subgraph).length > 0) {
                                    await api.fetchApi("/prompt", {
                                        method: "POST",
                                        headers: { "Content-Type": "application/json" },
                                        body: JSON.stringify({
                                            client_id: api.clientId,
                                            prompt: subgraph,
                                            extra_data: { extra_pnginfo: { workflow: p.workflow } }
                                        })
                                    });
                                }
                            }
                        }
                    } catch (err) {
                        console.warn("[RT3DVP] Camera Solver trigger error:", err);
                    } finally {
                        recomputeSolverTrajectory();
                        view.scheduleRender();
                        broadcastCameraControlSyncToAllStudios();
                        setTimeout(() => {
                            wSolverBtn.name = SOLVER_BTN_IDLE;
                            wSolverBtn.label = SOLVER_BTN_IDLE;
                            app.graph?.setDirtyCanvas(true, true);
                        }, 200);
                    }
                };

                const wSolverBtn = node.addWidget("button", SOLVER_BTN_IDLE, null, () => triggerSolveCameraInput());
                wSolverBtn.serialize = false;
                const ensureSolverBtnAtTop = () => {
                    if (!Array.isArray(node.widgets)) return;
                    const idx = node.widgets.indexOf(wSolverBtn);
                    if (idx > 0) {
                        node.widgets.splice(idx, 1);
                        node.widgets.unshift(wSolverBtn);
                    }
                };
                ensureSolverBtnAtTop();

                node.onBackendCameraSolverUpdated = (detail) => {
                    const sd = detail?.solver_deltas;
                    if (sd && Array.isArray(sd.raw_dx) && sd.raw_dx.length > 1) {
                        const tScale = Math.max(0.1, parseFloat(sd.translation_scale || getVal("translation_scale", 4.0)) || 4.0);
                        const rScale = Math.max(1.0, parseFloat(sd.rotation_scale || getVal("rotation_scale", 35.0)) || 35.0);
                        node._backendRawUnitFlow = {
                            ux: sd.raw_dx.map(v => (Number(v) || 0) / tScale),
                            uy: (sd.raw_dy || []).map(v => (Number(v) || 0) / tScale),
                            uz: (sd.raw_dz || []).map(v => (Number(v) || 0) / tScale),
                            urx: (sd.raw_drx || []).map(v => (Number(v) || 0) / rScale),
                            ury: (sd.raw_dry || []).map(v => (Number(v) || 0) / rScale),
                            urz: (sd.raw_drz || []).map(v => (Number(v) || 0) / rScale)
                        };
                    }
                    wSolverBtn.name = SOLVER_BTN_IDLE;
                    wSolverBtn.label = SOLVER_BTN_IDLE;
                    recomputeSolverTrajectory();
                    view.scheduleRender();
                    broadcastCameraControlSyncToAllStudios();
                };

                const view = mount2DCurveCoordinateView(node, {
                    anchorName: "camera_solver_vue_anchor",
                    defaultW: 360,
                    defaultH: 545,
                    minW: 260,
                    minH: 420,
                    fallbackTopPx: 335,
                    getPlotSpec: () => {
                        const sd = node.getEvaluatedSolverDeltas();
                        const n = Math.max(2, sd.dx?.length || 120);
                        const rotNormFactor = 0.08; // Map degrees onto meter coordinate visual scale (10° ≈ 0.8m)
                        let minV = -0.5, maxV = 0.5;
                        for (let i = 0; i < n; i++) {
                            const candidates = [
                                sd.dx[i] || 0, sd.dy[i] || 0, sd.dz[i] || 0,
                                (sd.drx[i] || 0) * rotNormFactor,
                                (sd.dry[i] || 0) * rotNormFactor,
                                (sd.drz[i] || 0) * rotNormFactor
                            ];
                            for (const c of candidates) {
                                if (c < minV) minV = c;
                                if (c > maxV) maxV = c;
                            }
                        }
                        const pad = Math.max(0.15, (maxV - minV) * 0.12);
                        minV -= pad;
                        maxV += pad;

                        const toPts = (arr, scale = 1.0) => arr.map((v, i) => ({
                            u: i / Math.max(1, n - 1),
                            val: (Number(v) || 0) * scale
                        }));

                        return {
                            minVal: minV,
                            maxVal: maxV,
                            legendItems: [
                                { label: "ΔX", color: "#ef4444", dashed: false },
                                { label: "ΔY", color: "#22c55e", dashed: false },
                                { label: "ΔZ", color: "#38bdf8", dashed: false },
                                { label: "Pitch", color: "#f59e0b", dashed: true },
                                { label: "Yaw", color: "#a855f7", dashed: true },
                                { label: "Roll", color: "#ec4899", dashed: true }
                            ],
                            rightHeader: `${n}F | 强度:${sd.strength.toFixed(1)}x 速度:${sd.speed.toFixed(1)}x`,
                            formatXTick: (frac) => `${Math.round(frac * (n - 1))}F`,
                            points: toPts(sd.dz, 1.0),
                            multiSeries: [
                                { label: "ΔX", color: "#ef4444", points: toPts(sd.dx, 1.0), lineWidth: 1.8 },
                                { label: "ΔY", color: "#22c55e", points: toPts(sd.dy, 1.0), lineWidth: 1.8 },
                                { label: "ΔZ", color: "#38bdf8", points: toPts(sd.dz, 1.0), lineWidth: 2.0 },
                                { label: "Pitch", color: "#f59e0b", points: toPts(sd.drx, rotNormFactor), dashed: true, lineWidth: 1.4 },
                                { label: "Yaw", color: "#a855f7", points: toPts(sd.dry, rotNormFactor), dashed: true, lineWidth: 1.4 },
                                { label: "Roll", color: "#ec4899", points: toPts(sd.drz, rotNormFactor), dashed: true, lineWidth: 1.4 }
                            ],
                            evalHover: (u) => {
                                const idx = Math.min(n - 1, Math.max(0, Math.round(u * (n - 1))));
                                const dx = (sd.dx[idx] || 0).toFixed(2);
                                const dy = (sd.dy[idx] || 0).toFixed(2);
                                const dz = (sd.dz[idx] || 0).toFixed(2);
                                const rx = (sd.drx[idx] || 0).toFixed(1);
                                const ry = (sd.dry[idx] || 0).toFixed(1);
                                const rz = (sd.drz[idx] || 0).toFixed(1);
                                return {
                                    u: idx / Math.max(1, n - 1),
                                    val: sd.dz[idx] || 0,
                                    text: `${idx}F | Pos:(${dx},${dy},${dz})m | Rot:(${rx}°,${ry}°,${rz}°)`
                                };
                            }
                        };
                    }
                });

                node.widgets?.forEach(w => {
                    if (!w || w === wSolverBtn || w.name === "camera_solver_vue_anchor") return;
                    const origCb = w.callback;
                    w.callback = function () {
                        if (origCb) origCb.apply(this, arguments);
                        recomputeSolverTrajectory();
                        view.scheduleRender();
                        broadcastCameraControlSyncToAllStudios();
                    };
                });

                const origOnConfigure = node.onConfigure;
                node.onConfigure = function (info) {
                    if (origOnConfigure) origOnConfigure.apply(this, arguments);
                    ensureSolverBtnAtTop();
                    if (info && Array.isArray(info.widgets_values)) {
                        const numWidgets = (node.widgets || []).filter(w => w && w !== wSolverBtn && w.name !== "camera_solver_vue_anchor");
                        const wv = info.widgets_values;
                        if (wv.length === numWidgets.length) {
                            numWidgets.forEach((w, i) => { if (typeof wv[i] === "number") w.value = wv[i]; });
                        } else if (wv.length > numWidgets.length && (wv[0] == null || typeof wv[0] === "string")) {
                            numWidgets.forEach((w, i) => { if (typeof wv[i + 1] === "number") w.value = wv[i + 1]; });
                        }
                    }
                    wSolverBtn.value = null;
                    wSolverBtn.name = SOLVER_BTN_IDLE;
                    wSolverBtn.label = SOLVER_BTN_IDLE;
                    recomputeSolverTrajectory();
                    setTimeout(view.scheduleRender, 50);
                };

                const origOnRemoved = node.onRemoved;
                node.onRemoved = function () {
                    view.cleanup();
                    if (origOnRemoved) origOnRemoved.apply(this, arguments);
                };

                setTimeout(() => { node._initialSizeLocked = true; view.scheduleRender(); }, 60);
                setTimeout(view.scheduleRender, 200);
            };
        }


        if (nodeData.name === "RTStageEdit" || nodeData.name === "StageEdit") {
            const ALL_LAYERS_OPT = "All Layers";
            const ALL_CAMERAS_OPT = "All Cameras";
            const ALL_SHOTS_OPT = ALL_CAMERAS_OPT;
            const stripParenLabel = (s) => String(s || "").replace(/\s*[（(][^）)]*[）)]/g, "").trim();

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                const node = this;

                node._editState = {
                    selected_layers: [ALL_LAYERS_OPT],
                    invert_layers: false,
                    available_layers: [],
                    selected_shots: [ALL_SHOTS_OPT],
                    invert_shots: false,
                    available_shots: [],
                    include_lights: true
                };

                const enforceStageEditPorts = () => {
                    if (!Array.isArray(node.inputs)) return;
                    for (let i = node.inputs.length - 1; i >= 0; i--) {
                        const inp = node.inputs[i];
                        if (!inp || inp.name !== "stage_in") {
                            if (typeof node.removeInput === "function") node.removeInput(i);
                            else node.inputs.splice(i, 1);
                        } else {
                            inp.type = "SCENE_DATA";
                            delete inp.widget;
                        }
                    }
                };
                enforceStageEditPorts();

                const normalizeStageEditState = () => {
                    const normLayer = (v) => (!v || v === "None (全不选)" || v === "None" || v === "All Layers (全选)" || v === "All Layers") ? ALL_LAYERS_OPT : stripParenLabel(v);
                    const normCam = (v) => (!v || v === "None (全不选)" || v === "None" || v === "All Shots (全选)" || v === "All Shots" || v === "All Cameras (全选)" || v === "All Cameras") ? ALL_CAMERAS_OPT : stripParenLabel(v);
                    if (!Array.isArray(node._editState.selected_layers) || node._editState.selected_layers.length === 0) {
                        node._editState.selected_layers = [normLayer(node._editState.selected_layer)];
                    } else {
                        node._editState.selected_layers = node._editState.selected_layers.map(normLayer);
                    }
                    if (Array.isArray(node._editState.selected_cameras) && node._editState.selected_cameras.length > 0 && (!Array.isArray(node._editState.selected_shots) || node._editState.selected_shots.length === 0)) {
                        node._editState.selected_shots = [...node._editState.selected_cameras];
                    }
                    if (!Array.isArray(node._editState.selected_shots) || node._editState.selected_shots.length === 0) {
                        node._editState.selected_shots = [normCam(node._editState.selected_camera || node._editState.selected_shot)];
                    } else {
                        node._editState.selected_shots = node._editState.selected_shots.map(normCam);
                    }
                    node._editState.selected_cameras = [...node._editState.selected_shots];
                };

                const persistStageEditConfig = () => {
                    normalizeStageEditState();
                    const cfgStr = JSON.stringify({
                        selected_layers: [...node._editState.selected_layers],
                        selected_layer: node._editState.selected_layers[0] || ALL_LAYERS_OPT,
                        invert_layers: !!node._editState.invert_layers,
                        available_layers: [...(node._editState.available_layers || [])],
                        selected_cameras: [...node._editState.selected_shots],
                        selected_camera: node._editState.selected_shots[0] || ALL_CAMERAS_OPT,
                        invert_cameras: !!node._editState.invert_shots,
                        available_cameras: [...(node._editState.available_shots || [])],
                        selected_shots: [...node._editState.selected_shots],
                        selected_shot: node._editState.selected_shots[0] || ALL_CAMERAS_OPT,
                        invert_shots: !!node._editState.invert_shots,
                        available_shots: [...(node._editState.available_shots || [])],
                        include_lights: node._editState.include_lights !== false
                    });
                    const cw = node.widgets?.find(w => w && w.name === "stage_edit_config_json");
                    if (cw) cw.value = cfgStr;
                    if (!node.properties) node.properties = {};
                    node.properties["stage_edit_config_json"] = cfgStr;
                    return cfgStr;
                };

                const makeEmptyFilteredScene = (isDisconnected = true) => ({
                    objects: [], all_objects: [], cameras: [], camera: null, active_camera_id: null,
                    scene_layers: [], all_scene_layers: [], camera_shots: [], all_camera_shots: [],
                    _filteredByStageEdit: true, _isStageEditDisconnected: !!isDisconnected
                });

                node.hasValidStageIn = (visited = new Set()) => {
                    if (!Array.isArray(node.inputs) || !app.graph || visited.has(node.id)) return false;
                    visited.add(node.id);
                    const stInp = node.inputs.find(inp => inp && inp.name === "stage_in");
                    if (!stInp || stInp.link == null) return false;
                    const lk = getGraphLink(app.graph, stInp.link);
                    const rawUpNode = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    if (!lk || !rawUpNode) { stInp.link = null; return false; }
                    const upNode = unwrapUpstreamStageNode(rawUpNode, visited);
                    if (!upNode) return false;
                    if (["RTStageEdit", "StageEdit"].includes(upNode.type) && typeof upNode.hasValidStageIn === "function") {
                        return upNode.hasValidStageIn(visited);
                    }
                    return ["RT3DStage", "Spark3DStage"].includes(upNode.type);
                };

                node.getFilteredStageSceneDict = (visited = new Set()) => {
                    if (!Array.isArray(node.inputs) || !app.graph) return makeEmptyFilteredScene(true);
                    const stInp = node.inputs.find(inp => inp && inp.name === "stage_in");
                    if (!stInp || stInp.link == null) return makeEmptyFilteredScene(true);
                    const lk = getGraphLink(app.graph, stInp.link);
                    const upNode = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    if (!lk || !upNode) { stInp.link = null; return makeEmptyFilteredScene(true); }
                    const rawScene = resolveUpstreamStageSceneDict(upNode, visited);
                    if (!rawScene || typeof rawScene !== "object" || rawScene._isStageEditDisconnected) {
                        return makeEmptyFilteredScene(true);
                    }
                    normalizeStageEditState();
                    persistStageEditConfig();
                    const outScene = JSON.parse(JSON.stringify(rawScene));
                    delete outScene.studio_lighting_enabled;
                    delete outScene.studio_lighting_intensity;

                    const allLayers = Array.isArray(outScene.all_scene_layers) ? outScene.all_scene_layers : (Array.isArray(outScene.scene_layers) ? outScene.scene_layers : []);
                    const allShots = Array.isArray(outScene.all_camera_shots) ? outScene.all_camera_shots : (Array.isArray(outScene.camera_shots) ? outScene.camera_shots : []);
                    const rawObjs = Array.isArray(outScene.all_objects) ? [...outScene.all_objects] : (Array.isArray(outScene.objects) ? [...outScene.objects] : []);
                    const allObjs = rawObjs.filter(x => !(x && (x.type === "camera" || x.type === "camera_ref") && x.isFbxImported));
                    const fbxEmbeddedCams = [];
                    if (Array.isArray(outScene.cameras)) {
                        const seenCamIds = new Set(allObjs.filter(x => x && (x.type === "camera" || x.type === "camera_ref")).map(x => x.id));
                        for (const c of outScene.cameras) {
                            if (!c || !c.id) continue;
                            if (c.isFbxImported) fbxEmbeddedCams.push(c);
                            else if (!seenCamIds.has(c.id)) { allObjs.push(c); seenCamIds.add(c.id); }
                        }
                    }

                    const selLayers = node._editState.selected_layers || [ALL_LAYERS_OPT];
                    const invL = !!node._editState.invert_layers;
                    const isAllL = selLayers.some(v => v === ALL_LAYERS_OPT || v === "All Layers");
                    const selLayerSet = new Set(selLayers);
                    const chosenLayers = (isAllL ? (invL ? [] : [...allLayers]) : (invL ? allLayers.filter(l => l && !selLayerSet.has(l.name) && !selLayerSet.has(l.id)) : allLayers.filter(l => l && (selLayerSet.has(l.name) || selLayerSet.has(l.id))))).map(l => ({
                        ...l, enabled: true, objectIds: Array.isArray(l.objectIds) ? [...l.objectIds] : []
                    }));
                    const includeUnassigned = isAllL ? !invL : false;

                    const selCams = node._editState.selected_shots || [ALL_CAMERAS_OPT];
                    const invS = !!node._editState.invert_shots;
                    const isAllS = selCams.some(v => v === ALL_CAMERAS_OPT || v === "All Cameras (全选)" || v === "All Shots (全选)" || v === "All Cameras" || v === "All Shots" || v === "ALL");
                    const allSceneCams = [...allObjs.filter(o => o && (o.type === "camera" || o.type === "camera_ref")), ...fbxEmbeddedCams];
                    const selCamSet = new Set(selCams);
                    const doesCamMatch = (camObj) => camObj && (selCamSet.has(camObj.name) || selCamSet.has(camObj.id) || (camObj.qualifiedName && selCamSet.has(camObj.qualifiedName)) || allShots.some(s => s && (selCamSet.has(s.name) || selCamSet.has(s.id)) && (s.cameraId === camObj.id || s.cameraName === camObj.name)));
                    const chosenCams = isAllS ? (invS ? [] : [...allSceneCams]) : (invS ? allSceneCams.filter(c => !doesCamMatch(c)) : allSceneCams.filter(c => doesCamMatch(c)));
                    const pickedCamIds = new Set(chosenCams.map(c => c?.id).filter(Boolean));
                    const pickedCamNames = new Set(chosenCams.map(c => c?.name).filter(Boolean));
                    const chosenShots = allShots.filter(s => s && s.enabled !== false && ((s.cameraId && pickedCamIds.has(s.cameraId)) || (!s.cameraId && s.cameraName && pickedCamNames.has(s.cameraName)))).map(s => ({ ...s, enabled: true, bakedIntoCameraBaseline: true }));

                    const chosenLayerObjIds = new Set();
                    chosenLayers.forEach(l => (l.objectIds || []).forEach(oid => chosenLayerObjIds.add(oid)));
                    const allAssignedObjIds = new Set();
                    allLayers.forEach(l => (l?.objectIds || []).forEach(oid => allAssignedObjIds.add(oid)));
                    const neededNullIds = new Set();
                    for (const o of allObjs) {
                        if (o && (o.type === "camera" || o.type === "camera_ref") && pickedCamIds.has(o.id)) {
                            let pid = o.parentId;
                            while (pid) { neededNullIds.add(pid); pid = allObjs.find(x => x && x.id === pid)?.parentId || null; }
                        }
                    }

                    const incLights = node._editState.include_lights !== false;
                    const filteredObjs = [];
                    for (const o of allObjs) {
                        if (!o || o.id === "grid_default" || ["grid", "camera_trajectory_curve", "trajectory_control_point", "trajectory_tangent_handle"].includes(o.type)) continue;
                        const isCam = (o.type === "camera" || o.type === "camera_ref");
                        const childIds = Array.isArray(o.childrenIds) ? o.childrenIds : [];
                        const inChosen = chosenLayerObjIds.has(o.id) || (o.parentId && chosenLayerObjIds.has(o.parentId)) || childIds.some(cid => chosenLayerObjIds.has(cid));
                        const isAssignedAnywhere = allAssignedObjIds.has(o.id) || (o.parentId && allAssignedObjIds.has(o.parentId)) || childIds.some(cid => allAssignedObjIds.has(cid));

                        if (isCam) {
                            if (pickedCamIds.has(o.id) || (allSceneCams.length === 0 && isAllS && !invS)) {
                                filteredObjs.push({ ...o, hiddenBySceneLayer: false, isFromSceneIn: true });
                            }
                        } else if (o.type === "null") {
                            if (neededNullIds.has(o.id) || inChosen) filteredObjs.push({ ...o });
                        } else if (o.type === "light") {
                            if (incLights && (inChosen || (includeUnassigned && !isAssignedAnywhere))) {
                                filteredObjs.push({ ...o, hiddenBySceneLayer: false });
                            }
                        } else if (inChosen || (includeUnassigned && !isAssignedAnywhere)) {
                            const oCopy = { ...o, hiddenBySceneLayer: false };
                            if (!incLights) oCopy.stripEmbeddedLights = true;
                            filteredObjs.push(oCopy);
                            for (const cl of chosenLayers) {
                                if (Array.isArray(cl.objectIds) && !cl.objectIds.includes(o.id) && childIds.some(cid => cl.objectIds.includes(cid))) {
                                    cl.objectIds.push(o.id);
                                }
                            }
                        }
                    }

                    const keptObjIdSet = new Set(filteredObjs.map(fo => fo.id));
                    chosenLayers.forEach(cl => { if (Array.isArray(cl.objectIds)) cl.objectIds = cl.objectIds.filter(oid => keptObjIdSet.has(oid)); });

                    const keptFbxCams = [];
                    for (const fc of fbxEmbeddedCams) {
                        const matchedByCam = pickedCamIds.has(fc.id) || chosenShots.some(s => s && (!s.rootObjectName || !fc.rootObjectName || s.rootObjectName === fc.rootObjectName) && ((s.qualifiedCameraName && fc.qualifiedName && s.qualifiedCameraName === fc.qualifiedName) || (s.cameraName && fc.name === s.cameraName)));
                        const parentKept = (fc.rootObjectId && keptObjIdSet.has(fc.rootObjectId)) || (fc.parentId && keptObjIdSet.has(fc.parentId));
                        if (parentKept && matchedByCam) {
                            keptFbxCams.push({ ...fc, isFbxImported: true, hiddenBySceneLayer: false, isFromSceneIn: true });
                        } else if (matchedByCam) {
                            filteredObjs.push({ ...fc, isFbxImported: false, parentId: null, hiddenBySceneLayer: false, isFromSceneIn: true });
                        }
                    }

                    outScene.all_scene_layers = chosenLayers;
                    outScene.all_camera_shots = chosenShots;
                    outScene.all_objects = filteredObjs;
                    outScene.scene_layers = chosenLayers;
                    outScene.camera_shots = chosenShots;
                    outScene.objects = filteredObjs;
                    outScene.cameras = [...filteredObjs.filter(o => o && (o.type === "camera" || o.type === "camera_ref")), ...keptFbxCams];
                    outScene.camera = outScene.cameras[0] || null;
                    outScene.active_camera_id = outScene.camera?.id || null;
                    outScene._filteredByStageEdit = true;
                    return outScene;
                };

                // 100% ComfyUI Native Widgets Builder for 🛠️stage_edit (following GroupSwitch native pattern)
                const rebuildStageEditWidgets = () => {
                    normalizeStageEditState();
                    node.widgets = [];

                    const cfgWidget = rtAddFreshWidget(node, "string", "stage_edit_config_json", persistStageEditConfig(), () => {}, { hidden: true });
                    cfgWidget.type = "hidden";
                    cfgWidget.hidden = true;
                    cfgWidget.visible = false;
                    cfgWidget.serialize = true;
                    cfgWidget.computeSize = () => [0, -4];
                    cfgWidget.draw = () => {};

                    const layerOptions = Array.from(new Set([ALL_LAYERS_OPT, ...(node._editState.available_layers || []), ...node._editState.selected_layers]));
                    node._editState.selected_layers.forEach((curVal, lIdx) => {
                        const label = lIdx === 0 ? "Scene" : `Scene ${lIdx + 1}`;
                        const wCombo = rtAddFreshWidget(node, "combo", label, curVal || ALL_LAYERS_OPT, (chosen) => {
                            node._editState.selected_layers[lIdx] = chosen || ALL_LAYERS_OPT;
                            persistStageEditConfig();
                            propagateDownstreamFromNode(node);
                        }, { values: layerOptions });
                        wCombo.serialize = false;
                    });

                    const wInvL = rtAddFreshWidget(node, "toggle", "invert_layers", !!node._editState.invert_layers, (v) => {
                        node._editState.invert_layers = !!v;
                        persistStageEditConfig();
                        propagateDownstreamFromNode(node);
                    });
                    wInvL.serialize = false;

                    const wAddL = rtAddFreshWidget(node, "button", "+ Add Scene", null, () => {
                        node.syncFromStageIn(new Set(), false, false);
                        const avail = node._editState.available_layers || [];
                        const used = new Set(node._editState.selected_layers);
                        node._editState.selected_layers.push(avail.find(x => !used.has(x)) || avail[0] || ALL_LAYERS_OPT);
                        persistStageEditConfig();
                        rebuildStageEditWidgets();
                        propagateDownstreamFromNode(node);
                    });
                    wAddL.serialize = false;

                    if (node._editState.selected_layers.length > 1) {
                        const wRemL = rtAddFreshWidget(node, "button", "- Remove Scene", null, () => {
                            if (node._editState.selected_layers.length <= 1) return;
                            node._editState.selected_layers.pop();
                            persistStageEditConfig();
                            rebuildStageEditWidgets();
                            propagateDownstreamFromNode(node);
                        });
                        wRemL.serialize = false;
                    }

                    const camOptions = Array.from(new Set([ALL_SHOTS_OPT, ...(node._editState.available_shots || []), ...node._editState.selected_shots]));
                    node._editState.selected_shots.forEach((curShotVal, sIdx) => {
                        const label = sIdx === 0 ? "Camera" : `Camera ${sIdx + 1}`;
                        const wCam = rtAddFreshWidget(node, "combo", label, curShotVal || ALL_SHOTS_OPT, (chosen) => {
                            node._editState.selected_shots[sIdx] = chosen || ALL_SHOTS_OPT;
                            persistStageEditConfig();
                            propagateDownstreamFromNode(node);
                        }, { values: camOptions });
                        wCam.serialize = false;
                    });

                    const wInvS = rtAddFreshWidget(node, "toggle", "invert_cameras", !!node._editState.invert_shots, (v) => {
                        node._editState.invert_shots = !!v;
                        persistStageEditConfig();
                        propagateDownstreamFromNode(node);
                    });
                    wInvS.serialize = false;

                    const wAddS = rtAddFreshWidget(node, "button", "+ Add Camera", null, () => {
                        node.syncFromStageIn(new Set(), false, false);
                        const avail = node._editState.available_shots || [];
                        const used = new Set(node._editState.selected_shots);
                        node._editState.selected_shots.push(avail.find(x => !used.has(x)) || avail[0] || ALL_SHOTS_OPT);
                        persistStageEditConfig();
                        rebuildStageEditWidgets();
                        propagateDownstreamFromNode(node);
                    });
                    wAddS.serialize = false;

                    if (node._editState.selected_shots.length > 1) {
                        const wRemS = rtAddFreshWidget(node, "button", "- Remove Camera", null, () => {
                            if (node._editState.selected_shots.length <= 1) return;
                            node._editState.selected_shots.pop();
                            persistStageEditConfig();
                            rebuildStageEditWidgets();
                            propagateDownstreamFromNode(node);
                        });
                        wRemS.serialize = false;
                    }

                    const wLights = rtAddFreshWidget(node, "toggle", "include_lights", node._editState.include_lights !== false, (v) => {
                        node._editState.include_lights = !!v;
                        persistStageEditConfig();
                        propagateDownstreamFromNode(node);
                    });
                    wLights.serialize = false;

                    const computed = node.computeSize ? node.computeSize() : [300, 260];
                    const curW = node.size ? Math.max(295, node.size[0]) : Math.max(295, computed[0]);
                    node.setSize([curW, Math.max(computed[1] + 10, 240)]);
                    app.graph?.setDirtyCanvas(true, true);
                };

                node.syncFromStageIn = (visited = new Set(), notifyDownstream = true, rerender = true, seedBaselineOnly = false) => {
                    if (!Array.isArray(node.inputs) || !app.graph) return;
                    const stInp = node.inputs.find(inp => inp && inp.name === "stage_in");
                    const lk = (stInp && stInp.link != null) ? getGraphLink(app.graph, stInp.link) : null;
                    const upNode = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    if (!stInp || stInp.link == null || !lk || !upNode) {
                        if (stInp && (!lk || !upNode)) stInp.link = null;
                        node._editState.available_layers = [];
                        node._editState.available_shots = [];
                        node._lastUpstreamOriginId = undefined;
                        persistStageEditConfig();
                        if (rerender) rebuildStageEditWidgets();
                        if (notifyDownstream) propagateDownstreamFromNode(node, visited, seedBaselineOnly);
                        return;
                    }
                    const upScene = resolveUpstreamStageSceneDict(upNode, new Set(visited));
                    if (!upScene || upScene._isStageEditDisconnected) {
                        node._editState.available_layers = [];
                        node._editState.available_shots = [];
                        persistStageEditConfig();
                        if (rerender) rebuildStageEditWidgets();
                        if (notifyDownstream) propagateDownstreamFromNode(node, visited, seedBaselineOnly);
                        return;
                    }
                    normalizeStageEditState();
                    const rawLayers = Array.isArray(upScene.all_scene_layers) ? upScene.all_scene_layers : (Array.isArray(upScene.scene_layers) ? upScene.scene_layers : []);
                    const rawCams = [
                        ...(Array.isArray(upScene.cameras) ? upScene.cameras : []),
                        ...((Array.isArray(upScene.all_objects) ? upScene.all_objects : (Array.isArray(upScene.objects) ? upScene.objects : [])).filter(o => o && (o.type === "camera" || o.type === "camera_ref")))
                    ];
                    const nextAvailLayers = rawLayers.map(l => l?.name).filter(Boolean);
                    const nextAvailCams = Array.from(new Set(rawCams.map(c => c?.name || c?.qualifiedName || c?.id).filter(Boolean)));
                    node._editState.available_layers = nextAvailLayers;
                    node._editState.available_cameras = nextAvailCams;
                    node._editState.available_shots = nextAvailCams;

                    const upOriginId = lk.origin_id;
                    const isDifferentUpstreamNode = (node._lastUpstreamOriginId !== undefined && node._lastUpstreamOriginId !== upOriginId);
                    node._lastUpstreamOriginId = upOriginId;
                    if (isDifferentUpstreamNode && nextAvailLayers.length > 0) {
                        const validLayers = [ALL_LAYERS_OPT, ...nextAvailLayers];
                        node._editState.selected_layers = node._editState.selected_layers.map(v => validLayers.includes(v) ? v : ALL_LAYERS_OPT);
                    }
                    if (isDifferentUpstreamNode && nextAvailCams.length > 0) {
                        const validShots = [ALL_SHOTS_OPT, ...nextAvailCams];
                        node._editState.selected_shots = node._editState.selected_shots.map(v => validShots.includes(v) ? v : ALL_SHOTS_OPT);
                    }
                    persistStageEditConfig();
                    if (rerender) rebuildStageEditWidgets();
                    if (notifyDownstream) propagateDownstreamFromNode(node, visited, seedBaselineOnly);
                };

                const origOnConnChange = node.onConnectionsChange;
                node.onConnectionsChange = function (type, index, connected, link_info) {
                    if (origOnConnChange) origOnConnChange.apply(this, arguments);
                    if (app.configuringGraph) return;
                    persistStageEditConfig();
                    if (link_info && link_info.target_id != null && app.graph) {
                        const targetNode = app.graph.getNodeById(link_info.target_id);
                        if (targetNode) {
                            setTimeout(() => {
                                targetNode.syncFromStageIn?.(new Set(), true, true);
                                targetNode.syncConnectedSceneInput?.(true, false, false);
                                targetNode.syncShotsFromStageIn?.(true);
                            }, 20);
                        }
                    }
                    setTimeout(() => node.syncFromStageIn(new Set(), true, true), 20);
                    scheduleGraphStageSync();
                };

                const origStageEditRemoved = node.onRemoved;
                node.onRemoved = function () {
                    if (origStageEditRemoved) origStageEditRemoved.apply(this, arguments);
                    scheduleGraphStageSync();
                };

                const origOnSerialize = node.onSerialize;
                node.onSerialize = function (info) {
                    if (origOnSerialize) origOnSerialize.apply(this, arguments);
                    const cfgStr = persistStageEditConfig();
                    if (info) {
                        if (!info.properties) info.properties = {};
                        info.properties["stage_edit_config_json"] = cfgStr;
                        const cwIdx = node.widgets ? node.widgets.findIndex(w => w && w.name === "stage_edit_config_json") : -1;
                        if (cwIdx !== -1 && Array.isArray(info.widgets_values)) info.widgets_values[cwIdx] = cfgStr;
                    }
                };

                const origOnConfigure = node.onConfigure;
                node.onConfigure = function (info) {
                    if (origOnConfigure) origOnConfigure.apply(this, arguments);
                    enforceStageEditPorts();
                    const cw = node.widgets?.find(w => w && w.name === "stage_edit_config_json");
                    const rawWidgetVal = Array.isArray(info?.widgets_values)
                        ? info.widgets_values.find(v => typeof v === "string" && v.trim().startsWith("{"))
                        : null;
                    const rawCfg = info?.properties?.["stage_edit_config_json"] || node.properties?.["stage_edit_config_json"] || rawWidgetVal || cw?.value;
                    if (rawCfg && typeof rawCfg === "string" && rawCfg.trim().startsWith("{")) {
                        try { node._editState = { ...node._editState, ...JSON.parse(rawCfg) }; } catch (e) {}
                    }
                    normalizeStageEditState();
                    persistStageEditConfig();
                    rebuildStageEditWidgets();
                    setTimeout(() => node.syncFromStageIn(new Set(), true, true, true), 80);
                };

                persistStageEditConfig();
                rebuildStageEditWidgets();
            };
        }

        if (nodeData.name === "RTShotsOut" || nodeData.name === "ShotsOut") {
            const PASS_OPTIONS = ["shader", "color", "graybox", "depth", "normal", "checker", "wireframe", "mask", "pose", "object mask"];
            // v0.7.4: `object mask` row -> extra `layer` row (Scene Layer picker + MASK port) and `tolerance` row
            const OBJECT_MASK_PASS = "object mask";
            const ALL_LAYERS_OPTION = "All objects";
            const normPassName = (v) => {
                const s = String(v || "").trim().toLowerCase().replace(/[_-]+/g, " ");
                if (s === "object mask" || s === "objectmask") return OBJECT_MASK_PASS;
                if (s === "skeleton") return "pose";
                if (s === "shaded") return "shader";
                return s || "shader";
            };
            const isObjMaskPass = (p) => normPassName(typeof p === "string" ? p : p?.pass) === OBJECT_MASK_PASS;
            const MODEL_VALUES = ["wan2.1", "minmax_h3", "seedance_kling", "ltx_hunyuan", "universal"];
            // Beauty-pass settings per camera group (web/js/render_settings.js): preset + four independent settings
            const Q_PRESET_LABEL = { draft: "draft (草稿)", high: "high (高)", cinema: "cinema (电影)", film: "film (胶片)", pathtrace: "pathtrace (路径追踪)", custom: "custom (自定义)" };
            const Q_METHOD_LABEL = { raster: "raster (光栅)", pathtrace: "pathtrace (路径追踪)" };
            const Q_COLOR_LABEL = { none: "none (原样)", neutral: "PBR Neutral", agx: "agx (胶片感)", aces: "aces" };
            // 0.8.5 film / look LUT (film_luts.js); "(Log)" = takes scene-linear light as log and replaces the tone map
            // 0.8.7: then the user's .cube / .3dl files under input/3d_assets, shown by their key ("file:luts/x.cube")
            const qLutLabels = () => Object.fromEntries(rsLutKeys().map(k => [k, k === "none" ? "none (无)" : k.startsWith("file:") ? k
                : `${RS_LUT_LABELS[k]}${rsLutSpace(k) === "log" ? " (Log)" : ""}`]));
            const Q_SSAA_VALUES = ["1x", "2x", "3x", "4x"];
            const Q_EV_STEPS = ["auto (自动)", "-3", "-2.5", "-2", "-1.5", "-1", "-0.5", "0", "+0.5", "+1", "+1.5", "+2", "+2.5", "+3"];
            const keyOf = (labels, v) => Object.keys(labels).find(k => labels[k] === v) || String(v || "").split(" ")[0];
            const evLabel = (ev) => ev === "auto" ? Q_EV_STEPS[0] : (ev > 0 ? `+${ev}` : String(ev));
            const ALL_CAMERAS_OPTION = "All Cameras";
            const normShotsCamName = (v) => {
                const s = String(v || "").replace(/\s*[（(][^）)]*[）)]/g, "").trim();
                if (!s || s === "All Cameras" || s === "All Shots") return ALL_CAMERAS_OPTION;
                return s;
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                const node = this;
                let rowIdSeq = 1;
                const nextRowId = () => `shots_row_${Date.now()}_${rowIdSeq++}`;

                node._shotsState = {
                    target_model: "wan2.1",
                    high_quality: false,
                    available_cameras: [],
                    available_shots: [],
                    groups: [{
                        camera: ALL_CAMERAS_OPTION,
                        shot: ALL_CAMERAS_OPTION,
                        output: true,
                        frame: 0,
                        frameRowId: "shots_grp_0_frame",
                        passes: [{ id: "shots_grp_0_pass_0", pass: "shader" }]
                    }]
                };

                // 0px invisible anchor widget so we can locate the Vue Nodes 2.0 card (`nodeEl`), `widgetsContainer`, and `outputsCol`
                // to align each `frame` and `pass` output port directly to the right of its native widget row!
                const domAnchor = document.createElement("div");
                domAnchor.className = "rt-shots-out-vue-anchor";
                domAnchor.style.cssText = "width:0;height:0;overflow:hidden;pointer-events:none;position:absolute;";

                const enforceSoleStageInInput = () => {
                    if (!Array.isArray(node.inputs)) return;
                    for (let i = node.inputs.length - 1; i >= 0; i--) {
                        const inp = node.inputs[i];
                        if (!inp || inp.name !== "stage_in") {
                            if (typeof node.removeInput === "function") node.removeInput(i);
                            else node.inputs.splice(i, 1);
                        } else {
                            inp.type = "SCENE_DATA";
                            delete inp.widget;
                        }
                    }
                };
                enforceSoleStageInInput();

                const alignOutputSlotsToRows = () => {
                    if (!domAnchor || !domAnchor.isConnected) return;
                    let anchorRow = domAnchor.parentElement;
                    let widgetsContainer = domAnchor.parentElement;
                    while (widgetsContainer && widgetsContainer.parentElement && widgetsContainer.children.length < 4) {
                        anchorRow = widgetsContainer;
                        widgetsContainer = widgetsContainer.parentElement;
                    }
                    if (!widgetsContainer) return;
                    if (anchorRow && anchorRow !== widgetsContainer) {
                        anchorRow.style.cssText = "display:none !important;height:0px !important;min-height:0px !important;margin:0 !important;padding:0 !important;";
                    }

                    let nodeEl = widgetsContainer.parentElement;
                    while (nodeEl && nodeEl.parentElement && !(nodeEl.textContent || "").includes("shot_prompt")) {
                        nodeEl = nodeEl.parentElement;
                    }
                    if (!nodeEl) return;

                    if (!widgetsContainer.__rtSoWidgetsObs) {
                        widgetsContainer.__rtSoWidgetsObs = true;
                        const wObs = new MutationObserver(() => requestAnimationFrame(alignOutputSlotsToRows));
                        wObs.observe(widgetsContainer, { childList: true });
                    }
                    if (!nodeEl.__rtSoResizeObs && typeof ResizeObserver !== "undefined") {
                        nodeEl.__rtSoResizeObs = true;
                        const rObs = new ResizeObserver(() => requestAnimationFrame(alignOutputSlotsToRows));
                        rObs.observe(nodeEl);
                    }

                    const visibleWidgets = (node.widgets || []).filter(
                        w => w && w.type !== "hidden" && !w.hidden && w.name !== "shots_out_vue_anchor" && w.name !== "shots_config_json"
                    );
                    const visibleRowEls = Array.from(widgetsContainer.children).filter(
                        el => el && el !== anchorRow && !el.contains(domAnchor) && el.offsetHeight > 2
                    );

                    const outputTargetRowEls = [];
                    if (visibleRowEls.length === visibleWidgets.length) {
                        for (let k = 0; k < visibleWidgets.length; k++) {
                            const rEl = visibleRowEls[k];
                            if (visibleWidgets[k]._hasRightOutputPort) {
                                rEl.style.setProperty("padding-right", "62px", "important");
                                rEl.style.setProperty("box-sizing", "border-box", "important");
                                outputTargetRowEls.push(rEl);
                            } else {
                                rEl.style.removeProperty("padding-right");
                            }
                        }
                    } else {
                        for (const rEl of visibleRowEls) {
                            const txt = (rEl.textContent || "").trim();
                            if (/^(frame|pass|layer)\b/i.test(txt)) {
                                rEl.style.setProperty("padding-right", "62px", "important");
                                rEl.style.setProperty("box-sizing", "border-box", "important");
                                outputTargetRowEls.push(rEl);
                            } else {
                                rEl.style.removeProperty("padding-right");
                            }
                        }
                    }

                    let outputsCol = null;
                    for (const el of nodeEl.querySelectorAll("*")) {
                        if (el.children.length === 0 && (el.textContent || "").trim() === "shot_prompt") {
                            let p = el.parentElement;
                            while (p && p !== nodeEl) {
                                const pTxt = p.textContent || "";
                                if (pTxt.includes("shot_prompt") && pTxt.includes("camera_data") && p.children.length >= 2) {
                                    outputsCol = p;
                                    break;
                                }
                                p = p.parentElement;
                            }
                            if (outputsCol) break;
                        }
                    }

                    const slotsRow = outputsCol ? outputsCol.parentElement : null;
                    if (outputsCol && slotsRow) {
                        if (!outputsCol.__rtSoObserverAttached) {
                            outputsCol.__rtSoObserverAttached = true;
                            const obs = new MutationObserver(() => requestAnimationFrame(alignOutputSlotsToRows));
                            obs.observe(outputsCol, { childList: true });
                        }
                        outputsCol.style.maxHeight = "46px";
                        outputsCol.style.overflow = "visible";
                        outputsCol.style.alignItems = "flex-end";
                        outputsCol.style.pointerEvents = "none";
                        slotsRow.style.maxHeight = "46px";
                        slotsRow.style.overflow = "visible";

                        const scale = (nodeEl.offsetWidth > 0) ? (nodeEl.getBoundingClientRect().width / nodeEl.offsetWidth) : 1.0;
                        const safeScale = (scale > 0.05 && scale < 10) ? scale : 1.0;
                        const nodeRect = nodeEl.getBoundingClientRect();
                        const nodeW = node.size ? node.size[0] : 290;

                        const slotEls = Array.from(outputsCol.children);
                        if (slotEls[0]) { slotEls[0].style.transform = "none"; slotEls[0].style.pointerEvents = "auto"; }
                        if (slotEls[1]) { slotEls[1].style.transform = "none"; slotEls[1].style.pointerEvents = "auto"; }

                        for (let i = 0; i < outputTargetRowEls.length; i++) {
                            const slotIdx = 2 + i;
                            const sEl = slotEls[slotIdx];
                            const rEl = outputTargetRowEls[i];
                            if (sEl && rEl) {
                                sEl.style.display = "";
                                sEl.style.width = "max-content";
                                sEl.style.maxWidth = "none";
                                sEl.style.whiteSpace = "nowrap";
                                sEl.style.marginLeft = "auto";
                                sEl.style.pointerEvents = "auto";
                                sEl.style.transform = "none";
                                for (const subEl of sEl.querySelectorAll("*")) {
                                    subEl.style.maxWidth = "none";
                                    subEl.style.overflow = "visible";
                                    subEl.style.textOverflow = "clip";
                                    subEl.style.whiteSpace = "nowrap";
                                }
                                const sRect = sEl.getBoundingClientRect();
                                const rRect = rEl.getBoundingClientRect();
                                const sCenterY = sRect.top + sRect.height * 0.5;
                                const rCenterY = rRect.top + rRect.height * 0.5;
                                const dy = (rCenterY - sCenterY) / safeScale;
                                sEl.style.position = "relative";
                                sEl.style.zIndex = "30";
                                sEl.style.transform = `translateY(${dy.toFixed(1)}px)`;
                                if (node.outputs && node.outputs[slotIdx]) {
                                    const relY = (rCenterY - nodeRect.top) / safeScale;
                                    node.outputs[slotIdx].pos = [nodeW - 10, Math.round(relY)];
                                }
                            }
                        }

                        for (let sIdx = 2 + outputTargetRowEls.length; sIdx < slotEls.length; sIdx++) {
                            if (slotEls[sIdx]) slotEls[sIdx].style.display = "none";
                        }
                    }
                };

                const syncOutputsAndConfig = (preserveExistingLinks = false) => {
                    if (node._isSyncingShotsOutputs) return node.properties?.["shots_config_json"] || "{}";
                    node._isSyncingShotsOutputs = true;
                    try {
                        enforceSoleStageInInput();
                        const flatImageItems = [];
                        const groupsArr = node._shotsState.groups || [];
                        for (let gIdx = 0; gIdx < groupsArr.length; gIdx++) {
                            const g = groupsArr[gIdx];
                            g.camera = normShotsCamName(g.camera || g.shot);
                            g.shot = g.camera;
                            if (!g.frameRowId) g.frameRowId = `shots_grp_${gIdx}_frame`;
                            g.frame = Math.max(0, parseInt(g.frame, 10) || 0);
                            flatImageItems.push({ id: g.frameRowId, kind: "frame", groupIdx: gIdx });
                            if (!Array.isArray(g.passes) || g.passes.length === 0) {
                                g.passes = [{ id: `shots_grp_${gIdx}_pass_0`, pass: "shader" }];
                            }
                            for (let pi = 0; pi < g.passes.length; pi++) {
                                let pObj = g.passes[pi];
                                if (typeof pObj === "string") pObj = { id: `shots_grp_${gIdx}_pass_${pi}`, pass: pObj };
                                else if (!pObj || typeof pObj !== "object") pObj = { id: `shots_grp_${gIdx}_pass_${pi}`, pass: "shader" };
                                else if (!pObj.id) pObj.id = `shots_grp_${gIdx}_pass_${pi}`;
                                pObj.pass = normPassName(pObj.pass);
                                g.passes[pi] = pObj;
                                flatImageItems.push({ id: pObj.id, kind: "pass", groupIdx: gIdx, passIdx: pi });
                                if (isObjMaskPass(pObj)) {
                                    if (pObj.tolerance === undefined || pObj.tolerance === null) pObj.tolerance = 6;
                                    flatImageItems.push({ id: `${pObj.id}__mask`, kind: "mask", groupIdx: gIdx, passIdx: pi });
                                }
                            }
                        }

                        const isOutSlotLinked = (sIdx) => {
                            const out = node.outputs?.[sIdx];
                            return !!(out && ((Array.isArray(out.links) && out.links.length > 0) || (typeof out.link === "number" && out.link >= 0)));
                        };
                        const anySlotLinked = Array.isArray(node.outputs) && node.outputs.some((_, s) => isOutSlotLinked(s));
                        let slotCursor = 2;

                        // Enforce mutual exclusion: at most 1 camera group can have `output: true`
                        let foundOutputTrue = false;
                        for (let gIdx = 0; gIdx < groupsArr.length; gIdx++) {
                            const g = groupsArr[gIdx];
                            if (g.output === undefined) {
                                g.output = (gIdx === 0 && !foundOutputTrue);
                            }
                            if (g.output) {
                                if (!foundOutputTrue) {
                                    foundOutputTrue = true;
                                } else {
                                    g.output = false;
                                }
                            }
                        }

                        const cleanGroups = groupsArr.map((g, gIdx) => {
                            const selCam = normShotsCamName(g.camera || g.shot);
                            const passesList = (g.passes || []).map(p => (typeof p === "string" ? p : (p.pass || "shader")));
                            const frameLinked = anySlotLinked ? isOutSlotLinked(slotCursor++) : true;
                            const passLinked = passesList.map((pn) => {
                                if (!anySlotLinked) return true;
                                let l = isOutSlotLinked(slotCursor++);
                                if (isObjMaskPass(pn)) l = isOutSlotLinked(slotCursor++) || l;
                                return l;
                            });
                            const passParams = (g.passes || []).map(p => (isObjMaskPass(p) && typeof p === "object")
                                ? { layer: p.layer || "", layer_name: p.layerName || "", tolerance: Math.max(0, Math.min(255, parseInt(p.tolerance, 10) || 0)) }
                                : null);
                            return {
                                camera: selCam,
                                shot: selCam,
                                output: !!g.output,
                                frame: Math.max(0, parseInt(g.frame, 10) || 0),
                                frameRowId: g.frameRowId || `shots_grp_${gIdx}_frame`,
                                passes: passesList,
                                pass_params: passParams,
                                passRowIds: (g.passes || []).map((p, pi) => (typeof p === "object" && p?.id ? p.id : `shots_grp_${gIdx}_pass_${pi}`)),
                                frame_linked: frameLinked,
                                pass_linked: passLinked,
                                ...(Object.prototype.hasOwnProperty.call(g, "quality") ? { quality: g.quality ?? null } : {})
                            };
                        });

                        const cfgStr = JSON.stringify({
                            target_model: node._shotsState.target_model || "wan2.1",
                            high_quality: !!node._shotsState.high_quality,
                            ...(node._shotsState.archive ? { archive: true } : {}),
                            frame: cleanGroups[0] ? cleanGroups[0].frame : 0,
                            available_cameras: node._shotsState.available_cameras || node._shotsState.available_shots || [],
                            available_shots: node._shotsState.available_shots || [],
                            ...(node._shotsState.quality ? { quality: node._shotsState.quality } : {}),
                            groups: cleanGroups
                        });
                        const cw = node.widgets?.find(w => w && w.name === "shots_config_json");
                        if (cw) cw.value = cfgStr;
                        if (!node.properties) node.properties = {};
                        node.properties["shots_config_json"] = cfgStr;

                        // Output port for `frame` row is named `"frame"`; output port for each `pass` row is named `"image"`!
                        const desiredOutputs = [
                            { name: "shot_prompt", label: "shot_prompt", type: "STRING", rowId: "__shot_prompt__" },
                            { name: "camera_data", label: "camera_data", type: "CAMERA_DATA", rowId: "__camera_data__" },
                            ...flatImageItems.map((item, idx) => {
                                if (item.kind === "mask") {
                                    return { name: `mask_${idx + 1}`, label: "mask", type: "MASK", rowId: item.id };
                                }
                                const isFrame = item.kind === "frame";
                                const portLabel = isFrame ? "frame" : "image";
                                const portName = isFrame
                                    ? (item.groupIdx === 0 ? "frame" : `frame_${item.groupIdx + 1}`)
                                    : (idx === 0 ? "image" : `image_${idx + 1}`);
                                return {
                                    name: portName,
                                    label: portLabel,
                                    type: "IMAGE",
                                    rowId: item.id
                                };
                            })
                        ];

                        if (Array.isArray(node.outputs)) {
                            if (preserveExistingLinks) {
                                for (let i = 0; i < desiredOutputs.length; i++) {
                                    const d = desiredOutputs[i];
                                    if (i < node.outputs.length && node.outputs[i]) {
                                        Object.assign(node.outputs[i], { name: d.name, label: d.label, localized_name: d.label, type: d.type, _rowId: d.rowId });
                                    } else if (typeof node.addOutput === "function") {
                                        const out = node.addOutput(d.name, d.type);
                                        if (out) Object.assign(out, { label: d.label, localized_name: d.label, _rowId: d.rowId });
                                    }
                                }
                                while (node.outputs.length > desiredOutputs.length) {
                                    const remIdx = node.outputs.length - 1;
                                    if (node.outputs[remIdx]?.links?.length > 0) break;
                                    if (typeof node.removeOutput === "function") node.removeOutput(remIdx);
                                    else node.outputs.pop();
                                }
                            } else {
                                const linksByRowId = new Map();
                                const prevRowIds = [];
                                for (let s = 0; s < node.outputs.length; s++) {
                                    const outSlot = node.outputs[s];
                                    if (!outSlot) continue;
                                    const rId = outSlot._rowId || desiredOutputs[s]?.rowId || null;
                                    prevRowIds.push(rId);
                                    if (rId && Array.isArray(outSlot.links) && outSlot.links.length > 0 && app.graph) {
                                        const targets = outSlot.links.map(lid => getGraphLink(app.graph, lid)).filter(Boolean).map(lk => ({ targetId: lk.target_id, targetSlot: lk.target_slot }));
                                        if (targets.length > 0) linksByRowId.set(rId, targets);
                                    }
                                }
                                const nextRowIds = desiredOutputs.map(d => d.rowId);
                                let firstDiff = 0;
                                while (firstDiff < prevRowIds.length && firstDiff < nextRowIds.length && prevRowIds[firstDiff] === nextRowIds[firstDiff]) firstDiff++;
                                for (let s = node.outputs.length - 1; s >= firstDiff; s--) {
                                    try { node.disconnectOutput?.(s); } catch (e) {}
                                }
                                while (node.outputs.length > desiredOutputs.length) {
                                    if (typeof node.removeOutput === "function") node.removeOutput(node.outputs.length - 1);
                                    else node.outputs.pop();
                                }
                                for (let i = 0; i < desiredOutputs.length; i++) {
                                    const d = desiredOutputs[i];
                                    if (i < node.outputs.length && node.outputs[i]) {
                                        Object.assign(node.outputs[i], { name: d.name, label: d.label, localized_name: d.label, type: d.type, _rowId: d.rowId });
                                    } else if (typeof node.addOutput === "function") {
                                        const out = node.addOutput(d.name, d.type);
                                        if (out) Object.assign(out, { label: d.label, localized_name: d.label, _rowId: d.rowId });
                                    }
                                }
                                if (app.graph && firstDiff < desiredOutputs.length) {
                                    for (let i = firstDiff; i < desiredOutputs.length; i++) {
                                        const targets = linksByRowId.get(desiredOutputs[i].rowId);
                                        if (targets && typeof node.connect === "function") {
                                            for (const t of targets) {
                                                const targetNode = app.graph.getNodeById(t.targetId);
                                                if (targetNode) {
                                                    try {
                                                        window.__rtAllowInternalPortRebind = true;
                                                        node.connect(i, targetNode, t.targetSlot);
                                                    } catch (e) {} finally {
                                                        window.__rtAllowInternalPortRebind = false;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        requestAnimationFrame(alignOutputSlotsToRows);
                        setTimeout(alignOutputSlotsToRows, 40);
                        return cfgStr;
                    } finally {
                        node._isSyncingShotsOutputs = false;
                    }
                };

                // 100% ComfyUI Native Widgets Builder for 🎬Shots out with right-aligned `frame` and `image` output ports
                const rebuildShotsOutWidgets = (preserveExistingLinks = false) => {
                    const cfgStr = syncOutputsAndConfig(preserveExistingLinks);
                    // The frontend creates a multiline DOM textarea for `shots_config_json` before we replace the widgets;
                    // dropping it from node.widgets alone leaves that textarea on the canvas (stale default config).
                    // onRemove() only takes effect once the node is in the graph, so it is repeated in onAdded.
                    for (const w of node.widgets || []) {
                        if (w && w.name === "shots_config_json" && (w.element || w.inputEl) && typeof w.onRemove === "function") {
                            (node._rtStaleDomWidgets = node._rtStaleDomWidgets || []).push(w);
                            try { w.onRemove(); } catch (e) {}
                        }
                    }
                    node.widgets = [];

                    const cfgWidget = rtAddFreshWidget(node, "string", "shots_config_json", cfgStr, () => {}, { hidden: true });
                    cfgWidget.type = "hidden";
                    cfgWidget.hidden = true;
                    cfgWidget.visible = false;
                    cfgWidget.serialize = true;
                    cfgWidget.computeSize = () => [0, -4];
                    cfgWidget.draw = () => {};

                    const wModel = rtAddFreshWidget(node, "combo", "model", node._shotsState.target_model || "wan2.1", (v) => {
                        node._shotsState.target_model = v || "wan2.1";
                        syncOutputsAndConfig(true);
                    }, { values: MODEL_VALUES });
                    wModel.serialize = false;

                    const wHQ = rtAddFreshWidget(node, "toggle", "high_quality", !!node._shotsState.high_quality, (v) => {
                        node._shotsState.high_quality = !!v;
                        syncOutputsAndConfig(true);
                    });
                    wHQ.serialize = false;

                    // S3 (0.8.2): also write every camera group's outputs into its shot folder (output/rtvp/<project>/<camera>/)
                    const wArch = rtAddFreshWidget(node, "toggle", "archive", !!node._shotsState.archive, (v) => {
                        node._shotsState.archive = !!v;
                        syncOutputsAndConfig(true);
                    }, { tooltip: "存到镜头文件夹：每个镜头组的输出另存一份 PNG 序列到 output/rtvp/<项目>/<相机>/comfy/，和独立版出片、生成结果放在一起，用 compare.html 对比" });
                    wArch.serialize = false;

                    const wAddGrp = rtAddFreshWidget(node, "button", "+ Add Camera Group", null, () => {
                        const avail = node._shotsState.available_cameras || node._shotsState.available_shots || [];
                        const nextCam = avail[node._shotsState.groups.length] || avail[0] || ALL_CAMERAS_OPTION;
                        const anyActiveOutput = node._shotsState.groups.some(g => g && g.output);
                        node._shotsState.groups.push({
                            camera: nextCam, shot: nextCam,
                            output: !anyActiveOutput,
                            frame: 0,
                            frameRowId: nextRowId(),
                            passes: [{ id: nextRowId(), pass: "shader" }]
                        });
                        rebuildShotsOutWidgets(false);
                    });
                    wAddGrp.serialize = false;

                    if ((node._shotsState.groups || []).length > 1) {
                        const wRemGrp = rtAddFreshWidget(node, "button", "- Remove Camera Group", null, () => {
                            if (node._shotsState.groups.length <= 1) return;
                            const removed = node._shotsState.groups.pop();
                            if (removed?.output && node._shotsState.groups.length > 0 && !node._shotsState.groups.some(g => g && g.output)) {
                                node._shotsState.groups[0].output = true;
                            }
                            rebuildShotsOutWidgets(false);
                        });
                        wRemGrp.serialize = false;
                    }

                    const availCams = (node._shotsState.available_cameras || node._shotsState.available_shots || []).map(normShotsCamName);
                    const groups = node._shotsState.groups || [];
                    const outputToggleWidgets = [];
                    groups.forEach((grp, gIdx) => {
                        const curCamVal = normShotsCamName(grp.camera || grp.shot);
                        grp.camera = curCamVal; grp.shot = curCamVal;
                        const camOpts = Array.from(new Set([ALL_CAMERAS_OPTION, ...availCams, curCamVal]));
                        const camLabel = groups.length === 1 ? "Camera" : `Camera ${gIdx + 1}`;
                        const wCam = rtAddFreshWidget(node, "combo", camLabel, curCamVal, (chosen) => {
                            grp.camera = normShotsCamName(chosen);
                            grp.shot = grp.camera;
                            syncOutputsAndConfig(true);
                        }, { values: camOpts });
                        wCam.serialize = false;

                        // Mutually exclusive `output` toggle directly below `Camera`: selects which camera group outputs `camera_data`
                        const outName = groups.length === 1 ? "output" : `output_${gIdx + 1}`;
                        const wOut = rtAddFreshWidget(node, "toggle", outName, !!grp.output, (v) => {
                            const nextVal = !!v;
                            if (nextVal) {
                                groups.forEach((otherG, oIdx) => {
                                    otherG.output = (oIdx === gIdx);
                                    if (outputToggleWidgets[oIdx]) {
                                        outputToggleWidgets[oIdx].value = otherG.output;
                                    }
                                });
                            } else {
                                grp.output = false;
                            }
                            syncOutputsAndConfig(true);
                            app.graph?.setDirtyCanvas(true, true);
                        });
                        wOut.label = "output";
                        wOut.serialize = false;
                        outputToggleWidgets.push(wOut);

                        // Beauty-pass settings of this camera: one-click preset + render / ssaa / effects / colour.
                        // Stored as grp.quality (the same quality object rtvp.py / rt_render_shot take); a group without
                        // its own `quality` shows and uses the node-wide one.
                        const sfx = groups.length === 1 ? "" : `_${gIdx + 1}`;
                        const hasOwnQ = Object.prototype.hasOwnProperty.call(grp, "quality");
                        const S = rsFromQuality(hasOwnQ ? grp.quality : node._shotsState.quality);
                        const commitQ = (next, rebuild) => {
                            grp.quality = rsToQuality(next, hasOwnQ ? grp.quality : node._shotsState.quality);
                            if (rebuild) setTimeout(() => rebuildShotsOutWidgets(true), 0);
                            else {
                                const wP = node.widgets?.find(w => w && w.name === `quality${sfx}`);
                                if (wP) wP.value = Q_PRESET_LABEL[rsMatchPreset(next)];
                                syncOutputsAndConfig(true);
                            }
                        };
                        const addQ = (type, name, value, cb, opts) => {
                            const w = rtAddFreshWidget(node, type, `${name}${sfx}`, value, cb, opts);
                            w.label = name;
                            w.serialize = false;
                            return w;
                        };
                        addQ("combo", "quality", Q_PRESET_LABEL[rsMatchPreset(S)], (v) => {
                            const k = keyOf(Q_PRESET_LABEL, v);
                            if (RS_PRESETS[k]) commitQ({ ...RS_PRESETS[k] }, true);
                        }, { values: [...RS_PRESET_KEYS, "custom"].map(k => Q_PRESET_LABEL[k]),
                             tooltip: "一键预设：填好下面的渲染方式、抗锯齿、效果和色彩；改动其中任意一项后显示为 custom。只作用于 shader（成片）通道" });
                        addQ("combo", "render", Q_METHOD_LABEL[S.method], (v) => {
                            commitQ({ ...S, method: keyOf(Q_METHOD_LABEL, v) }, true);
                        }, { values: Object.values(Q_METHOD_LABEL),
                             tooltip: "raster：和编辑器同一套渲染；pathtrace：全局光照、软阴影，不渲染线条和高斯泼溅，在独显上无头渲染（约 1–6 秒/帧）" });
                        if (S.method === "pathtrace") {
                            const wS = addQ("number", "samples", S.samples, (v) => {
                                S.samples = Math.max(16, Math.min(4096, Math.round(Number(v) || 256)));
                                wS.value = S.samples;
                                commitQ({ ...S }, false);
                            }, { min: 16, max: 4096, step: 160, precision: 0, tooltip: "每帧采样数：越多噪点越少（256 = 预设）" });
                        } else {
                            addQ("combo", "ssaa", `${S.ssaa}x`, (v) => {
                                S.ssaa = parseInt(v, 10) || 1;
                                commitQ({ ...S }, false);
                            }, { values: Q_SSAA_VALUES, tooltip: "超采样抗锯齿倍数（1x = 不做超采样）" });
                        }
                        addQ("toggle", "motion_blur", S.motion_blur, (v) => {
                            S.motion_blur = !!v;
                            commitQ({ ...S }, false);
                        }, { tooltip: "运动模糊：每帧 8 个子帧，180° 快门" });
                        addQ("toggle", "dof", S.dof, (v) => {
                            commitQ({ ...S, dof: !!v }, true);
                        }, { tooltip: "景深：对焦在相机目标或焦距上" });
                        if (S.dof) {
                            const wF = addQ("number", "f_stop", S.fstop, (v) => {
                                S.fstop = Math.max(0.7, Math.min(64, Math.round((Number(v) || 2.8) * 10) / 10));
                                wF.value = S.fstop;
                                commitQ({ ...S }, false);
                            }, { min: 0.7, max: 64, step: 1, precision: 1, tooltip: "光圈 f 值：越小景深越浅" });
                        }
                        addQ("toggle", "sky_light", S.sky, (v) => {
                            S.sky = !!v;
                            commitQ({ ...S }, false);
                        }, { tooltip: "天空光：为 PBR 材质加环境光（会改变明暗）" });
                        if (S.method !== "pathtrace") {
                            addQ("toggle", "ao", S.ao, (v) => { S.ao = !!v; commitQ({ ...S }, false); },
                                 { tooltip: "环境光遮蔽（N8AO）：墙角、缝隙、接地处变暗。只作用于 shader 通道" });
                            addQ("toggle", "soft_shadows", S.soft_shadows, (v) => { S.soft_shadows = !!v; commitQ({ ...S }, false); },
                                 { tooltip: "柔和阴影：每个采样移动投影光源，平均出真实半影（会增加采样数）" });
                            addQ("toggle", "smaa", S.smaa, (v) => { S.smaa = !!v; commitQ({ ...S }, false); },
                                 { tooltip: "SMAA 抗锯齿：比超采样便宜" });
                        }
                        const colorKeys = S.method === "pathtrace" ? ["neutral", "agx", "aces"] : ["none", "neutral", "agx", "aces"];
                        addQ("combo", "color", Q_COLOR_LABEL[S.color], (v) => {
                            commitQ({ ...S, color: keyOf(Q_COLOR_LABEL, v) }, true);
                        }, { values: colorKeys.map(k => Q_COLOR_LABEL[k]),
                             tooltip: "none：和编辑器一样的显示色彩；PBR Neutral（Khronos）/ agx / aces：线性光照 + 色调映射（路径追踪没有 none）" });
                        if (S.color !== "none") {
                            const evOpts = Q_EV_STEPS.includes(evLabel(S.exposure)) ? Q_EV_STEPS : [...Q_EV_STEPS, evLabel(S.exposure)];
                            addQ("combo", "exposure", evLabel(S.exposure), (v) => {
                                S.exposure = String(v).startsWith("auto") ? "auto" : (parseFloat(v) || 0);
                                commitQ({ ...S }, false);
                            }, { values: evOpts, tooltip: "曝光（EV）：auto = 每个镜头测一次光，范围 ±2 EV" });
                        }
                        const Q_LUT_LABEL = qLutLabels();
                        // shortcut: the file list is read once per node (files added later show after reloading the workflow)
                        if (!node._rtLutsListed) {
                            node._rtLutsListed = true;
                            const before = Object.keys(Q_LUT_LABEL).join("|");
                            rsRefreshUserLuts().then(() => { if (rsLutKeys().join("|") !== before) setTimeout(() => rebuildShotsOutWidgets(true), 0); });
                        }
                        const lutVals = Object.values(Q_LUT_LABEL);
                        const lutCur = Q_LUT_LABEL[S.lut || "none"] || (String(S.lut || "").startsWith("file:") ? S.lut : Q_LUT_LABEL.none);
                        if (!lutVals.includes(lutCur)) lutVals.push(lutCur);  // a file not listed (yet) stays selected
                        addQ("combo", "LUT", lutCur, (v) => {
                            commitQ({ ...S, lut: String(v).startsWith("file:") ? v : keyOf(Q_LUT_LABEL, v) }, false);
                        }, { values: lutVals,
                             tooltip: "胶片 / 风格 LUT（与独立版“渲染镜头”相同）：带 (Log) 的胶片和印片类从场景线性光转成 Cineon Log 输入，自带胶片曲线，代替色调映射；其余在 sRGB 显示空间、色调映射之后套用" });

                        // Native ComfyUI number widget (`frame`) with right-side `frame` output port
                        const frameLabel = groups.length === 1 ? "frame" : `frame ${gIdx + 1}`;
                        const wFrame = rtAddFreshWidget(node, "number", frameLabel, Math.max(0, parseInt(grp.frame, 10) || 0), (v) => {
                            grp.frame = Math.max(0, Math.round(Number(v) || 0));
                            wFrame.value = grp.frame;
                            syncOutputsAndConfig(true);
                        }, { min: 0, max: 10000, step: 10, precision: 0 });
                        wFrame.serialize = false;
                        wFrame._hasRightOutputPort = true;

                        (grp.passes || []).forEach((passEntry, pIdx) => {
                            if (passEntry.pass === "skeleton") passEntry.pass = "pose";
                            if (passEntry.pass === "shaded") passEntry.pass = "shader";
                            const passLabel = (groups.length === 1 && grp.passes.length === 1) ? "pass" : `pass ${gIdx + 1}-${pIdx + 1}`;
                            passEntry.pass = normPassName(passEntry.pass);
                            const wPass = rtAddFreshWidget(node, "combo", passLabel, passEntry.pass || "shader", (chosenPass) => {
                                const wasMask = isObjMaskPass(passEntry);
                                passEntry.pass = normPassName(chosenPass);
                                if (wasMask !== isObjMaskPass(passEntry)) {
                                    // the row gains/loses its `layer` + `tolerance` rows and the MASK port
                                    setTimeout(() => rebuildShotsOutWidgets(false), 0);
                                } else {
                                    syncOutputsAndConfig(true);
                                }
                            }, { values: PASS_OPTIONS });
                            wPass.serialize = false;
                            wPass._hasRightOutputPort = true;

                            if (isObjMaskPass(passEntry)) {
                                const layers = node._shotsState.available_layers || [];
                                const labelFor = (l) => {
                                    const dup = layers.filter(x => x.name === l.name).length > 1;
                                    return dup ? `${l.name} (${l.id})` : l.name;
                                };
                                const opts = [ALL_LAYERS_OPTION, ...layers.map(labelFor)];
                                let curLabel = ALL_LAYERS_OPTION;
                                if (passEntry.layer) {
                                    const hit = layers.find(l => l.id === passEntry.layer) || layers.find(l => l.name === passEntry.layerName);
                                    if (hit) {
                                        curLabel = labelFor(hit);
                                        passEntry.layer = hit.id;
                                        passEntry.layerName = hit.name;
                                    } else {
                                        // layer not (yet) known: keep the saved choice visible instead of silently resetting it
                                        curLabel = passEntry.layerName || passEntry.layer;
                                        opts.push(curLabel);
                                    }
                                }
                                const suffix = (groups.length === 1 && grp.passes.length === 1) ? "" : ` ${gIdx + 1}-${pIdx + 1}`;
                                const wLayer = rtAddFreshWidget(node, "combo", `layer${suffix}`, curLabel, (chosen) => {
                                    const hit = layers.find(l => labelFor(l) === chosen);
                                    if (hit) { passEntry.layer = hit.id; passEntry.layerName = hit.name; }
                                    else if (chosen === ALL_LAYERS_OPTION) { passEntry.layer = ""; passEntry.layerName = ""; }
                                    syncOutputsAndConfig(true);
                                }, { values: opts });
                                wLayer.serialize = false;
                                wLayer._hasRightOutputPort = true;

                                const wTol = rtAddFreshWidget(node, "number", `tolerance${suffix}`, Math.max(0, parseInt(passEntry.tolerance, 10) || 0), (v) => {
                                    passEntry.tolerance = Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
                                    wTol.value = passEntry.tolerance;
                                    syncOutputsAndConfig(true);
                                }, { min: 0, max: 255, step: 10, precision: 0, tooltip: "颜色容差（0-255）：越小越精确、边缘越硬；抗锯齿边缘取不全时调大" });
                                wTol.serialize = false;
                            }
                        });

                        const wAddPass = rtAddFreshWidget(node, "button", groups.length === 1 ? "+ Add Pass" : `+ Add Pass ${gIdx + 1}`, null, () => {
                            const usedPasses = new Set((grp.passes || []).map(x => (typeof x === "string" ? x : x.pass)));
                            const nextPass = PASS_OPTIONS.find(p => !usedPasses.has(p)) || "depth";
                            grp.passes.push({ id: nextRowId(), pass: nextPass });
                            rebuildShotsOutWidgets(false);
                        });
                        wAddPass.serialize = false;

                        if ((grp.passes || []).length > 1) {
                            const wRemPass = rtAddFreshWidget(node, "button", groups.length === 1 ? "- Remove Pass" : `- Remove Pass ${gIdx + 1}`, null, () => {
                                if (!Array.isArray(grp.passes) || grp.passes.length <= 1) return;
                                grp.passes.pop();
                                rebuildShotsOutWidgets(false);
                            });
                            wRemPass.serialize = false;
                        }
                    });

                    const anchorWidget = node.addDOMWidget ? node.addDOMWidget("shots_out_vue_anchor", "div", domAnchor, {
                        getValue: () => "",
                        setValue: () => {},
                        getMinHeight: () => 0,
                        getMaxHeight: () => 0
                    }) : null;
                    if (anchorWidget) {
                        anchorWidget.serialize = false;
                        if (anchorWidget.options) {
                            anchorWidget.options.getMinHeight = () => 0;
                            anchorWidget.options.getMaxHeight = () => 0;
                        }
                        anchorWidget.computeSize = () => [0, -4];
                        anchorWidget.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
                    }

                    const visibleCount = node.widgets.filter(w => w && w.type !== "hidden" && !w.hidden && w.name !== "shots_out_vue_anchor").length;
                    const curW = node.size ? Math.max(300, node.size[0]) : 310;
                    node.setSize([curW, 74 + visibleCount * 32]);
                    app.graph?.setDirtyCanvas(true, true);
                    requestAnimationFrame(alignOutputSlotsToRows);
                    setTimeout(alignOutputSlotsToRows, 50);
                    setTimeout(alignOutputSlotsToRows, 160);
                };

                node.syncShotsFromStageIn = (rerender = true) => {
                    if (!Array.isArray(node.inputs) || !app.graph) return;
                    const stInp = node.inputs.find(inp => inp && inp.name === "stage_in");
                    const lk = (stInp && stInp.link != null) ? getGraphLink(app.graph, stInp.link) : null;
                    const upNode = lk ? app.graph.getNodeById(lk.origin_id) : null;
                    if (!stInp || stInp.link == null || !lk || !upNode) {
                        if (stInp && (!lk || !upNode)) stInp.link = null;
                        node._shotsState.available_cameras = [];
                        node._shotsState.available_shots = [];
                        if (rerender) rebuildShotsOutWidgets(true);
                        return;
                    }
                    const upstreamScene = resolveUpstreamStageSceneDict(upNode);
                    if (!upstreamScene || upstreamScene._isStageEditDisconnected) {
                        if (upstreamScene?._isStageEditDisconnected) {
                            node._shotsState.available_cameras = [];
                            node._shotsState.available_shots = [];
                        }
                        if (rerender) rebuildShotsOutWidgets(true);
                        return;
                    }
                    const rawCams = [
                        ...(Array.isArray(upstreamScene.cameras) ? upstreamScene.cameras : []),
                        ...((Array.isArray(upstreamScene.objects) ? upstreamScene.objects : []).filter(o => o && (o.type === "camera" || o.type === "camera_ref")))
                    ];
                    if (rawCams.length === 0 && upstreamScene.camera && typeof upstreamScene.camera === "object") {
                        rawCams.push(upstreamScene.camera);
                    }
                    const camNames = [];
                    const seenCamNames = new Set();
                    for (const c of rawCams) {
                        if (!c || typeof c !== "object" || c.hiddenBySceneLayer) continue;
                        const cName = normShotsCamName(c.qualifiedName || c.name || c.id);
                        if (cName && !seenCamNames.has(cName)) { seenCamNames.add(cName); camNames.push(cName); }
                    }
                    const rawShots = Array.isArray(upstreamScene.camera_shots) ? upstreamScene.camera_shots : (Array.isArray(upstreamScene.all_camera_shots) ? upstreamScene.all_camera_shots : []);
                    for (const s of rawShots) {
                        const sCamName = normShotsCamName(s?.qualifiedCameraName || s?.cameraName);
                        if (sCamName && sCamName !== ALL_CAMERAS_OPTION && !seenCamNames.has(sCamName)) { seenCamNames.add(sCamName); camNames.push(sCamName); }
                    }
                    node._shotsState.available_cameras = camNames;
                    node._shotsState.available_shots = camNames;
                    const rawLayers = Array.isArray(upstreamScene.all_scene_layers) && upstreamScene.all_scene_layers.length > 0
                        ? upstreamScene.all_scene_layers
                        : (Array.isArray(upstreamScene.scene_layers) ? upstreamScene.scene_layers : []);
                    const seenLayerIds = new Set();
                    node._shotsState.available_layers = rawLayers
                        .filter(l => l && typeof l === "object" && (l.id || l.name))
                        .map(l => ({ id: String(l.id || l.name), name: String(l.name || l.id) }))
                        .filter(l => (seenLayerIds.has(l.id) ? false : (seenLayerIds.add(l.id), true)));

                    if (camNames.length > 0) {
                        const validOpts = [ALL_CAMERAS_OPTION, ...camNames];
                        (node._shotsState.groups || []).forEach((grp, gIdx) => {
                            const curSel = normShotsCamName(grp.camera || grp.shot);
                            if (!curSel || !validOpts.includes(curSel)) {
                                grp.camera = camNames[gIdx] || camNames[0];
                                grp.shot = grp.camera;
                            } else {
                                grp.camera = curSel;
                                grp.shot = curSel;
                            }
                        });
                    }
                    if (rerender) rebuildShotsOutWidgets(true);
                };

                node.applyAgentShotsOutConfig = (cfg = {}) => {
                    if (!cfg || typeof cfg !== "object") return;
                    node.syncShotsFromStageIn?.(false);
                    if (cfg.target_model) node._shotsState.target_model = String(cfg.target_model);
                    if (cfg.high_quality !== undefined) node._shotsState.high_quality = !!cfg.high_quality;
                    if (cfg.archive !== undefined) node._shotsState.archive = !!cfg.archive;
                    // beauty-pass settings: preset name or quality object -> the object the UI edits
                    const agentQ = (q) => (typeof q === "string" ? rsToQuality(rsFromQuality(q)) : (q || null));
                    // multi-group form: top-level `quality` is the node-wide default for groups without their own
                    if (cfg.quality !== undefined && Array.isArray(cfg.groups) && cfg.groups.length > 0) node._shotsState.quality = agentQ(cfg.quality);
                    if (Array.isArray(cfg.groups) && cfg.groups.length > 0) {
                        node._shotsState.groups = cfg.groups.map((g, gIdx) => {
                            const rawPasses = Array.isArray(g.passes) && g.passes.length > 0 ? g.passes : ["shader"];
                            return {
                                ...(g && Object.prototype.hasOwnProperty.call(g, "quality") ? { quality: agentQ(g.quality) } : {}),
                                camera: normShotsCamName(g.camera || g.shot || ALL_CAMERAS_OPTION),
                                shot: normShotsCamName(g.camera || g.shot || ALL_CAMERAS_OPTION),
                                output: g.output !== undefined ? !!g.output : (gIdx === 0),
                                frame: Math.max(0, parseInt(g.frame, 10) || 0),
                                frameRowId: `shots_grp_${gIdx}_frame`,
                                passes: rawPasses.map((p, pi) => {
                                    const prm = Array.isArray(g.pass_params) ? (g.pass_params[pi] || {}) : {};
                                    const o = (p && typeof p === "object") ? p : {};
                                    return {
                                        id: `shots_grp_${gIdx}_pass_${pi}`,
                                        pass: normPassName(typeof p === "string" ? p : (o.pass || "shader")),
                                        layer: String(o.layer ?? prm.layer ?? ""),
                                        layerName: String(o.layer_name ?? o.layerName ?? prm.layer_name ?? o.layer ?? prm.layer ?? ""),
                                        tolerance: (o.tolerance ?? prm.tolerance ?? 6)
                                    };
                                })
                            };
                        });
                    } else if (cfg.camera || cfg.passes || cfg.frame !== undefined || cfg.quality !== undefined) {
                        const g0 = node._shotsState.groups?.[0] || {
                            camera: ALL_CAMERAS_OPTION,
                            shot: ALL_CAMERAS_OPTION,
                            output: true,
                            frame: 0,
                            frameRowId: "shots_grp_0_frame",
                            passes: [{ id: "shots_grp_0_pass_0", pass: "shader" }]
                        };
                        if (cfg.camera || cfg.shot) {
                            g0.camera = normShotsCamName(cfg.camera || cfg.shot);
                            g0.shot = g0.camera;
                        }
                        if (cfg.frame !== undefined) {
                            g0.frame = Math.max(0, parseInt(cfg.frame, 10) || 0);
                        }
                        if (cfg.quality !== undefined) g0.quality = agentQ(cfg.quality);  // single-camera form: this camera
                        if (Array.isArray(cfg.passes) && cfg.passes.length > 0) {
                            g0.passes = cfg.passes.map((p, pi) => {
                                const o = (p && typeof p === "object") ? p : {};
                                return {
                                    id: `shots_grp_0_pass_${pi}`,
                                    pass: normPassName(typeof p === "string" ? p : (o.pass || "shader")),
                                    layer: String(o.layer ?? ""),
                                    layerName: String(o.layer_name ?? o.layerName ?? o.layer ?? ""),
                                    tolerance: (o.tolerance ?? 6)
                                };
                            });
                        }
                        g0.output = true;
                        node._shotsState.groups = [g0];
                    }
                    rebuildShotsOutWidgets(false);
                };

                const origOnConnChange = node.onConnectionsChange;
                node.onConnectionsChange = function (type) {
                    if (origOnConnChange) origOnConnChange.apply(this, arguments);
                    if (app.configuringGraph) return;
                    if (type === 2) {
                        requestAnimationFrame(alignOutputSlotsToRows);
                        return;
                    }
                    setTimeout(() => node.syncShotsFromStageIn(true), 30);
                };

                const origOnAdded = node.onAdded;
                node.onAdded = function () {
                    if (origOnAdded) origOnAdded.apply(this, arguments);
                    setTimeout(() => {
                        for (const w of node._rtStaleDomWidgets || []) { try { w.onRemove(); } catch (e) {} }
                    }, 0);
                };

                const origOnResize = node.onResize;
                node.onResize = function () {
                    if (origOnResize) origOnResize.apply(this, arguments);
                    requestAnimationFrame(alignOutputSlotsToRows);
                };

                const origOnSerialize = node.onSerialize;
                node.onSerialize = function (info) {
                    if (origOnSerialize) origOnSerialize.apply(this, arguments);
                    const cfgStr = syncOutputsAndConfig(true);
                    if (info) {
                        if (!info.properties) info.properties = {};
                        info.properties["shots_config_json"] = cfgStr;
                        const cwIdx = node.widgets ? node.widgets.findIndex(w => w && w.name === "shots_config_json") : -1;
                        if (cwIdx !== -1 && Array.isArray(info.widgets_values)) info.widgets_values[cwIdx] = cfgStr;
                    }
                };

                const origOnConfigure = node.onConfigure;
                node.onConfigure = function (info) {
                    if (origOnConfigure) origOnConfigure.apply(this, arguments);
                    enforceSoleStageInInput();
                    const cw = node.widgets?.find(w => w && w.name === "shots_config_json");
                    const rawWidgetVal = Array.isArray(info?.widgets_values)
                        ? info.widgets_values.find(v => typeof v === "string" && v.trim().startsWith("{"))
                        : null;
                    const rawCfg = info?.properties?.["shots_config_json"] || node.properties?.["shots_config_json"] || rawWidgetVal || cw?.value;
                    if (rawCfg && typeof rawCfg === "string" && rawCfg.trim().startsWith("{")) {
                        try {
                            const parsed = JSON.parse(rawCfg);
                            if (parsed.target_model) node._shotsState.target_model = parsed.target_model;
                            node._shotsState.high_quality = !!parsed.high_quality;
                            node._shotsState.archive = !!parsed.archive;
                            node._shotsState.quality = parsed.quality || null;
                            const legacyTopFrame = parsed.frame !== undefined ? (parseInt(parsed.frame, 10) || 0) : 0;
                            if (Array.isArray(parsed.available_cameras)) node._shotsState.available_cameras = parsed.available_cameras.map(normShotsCamName);
                            if (Array.isArray(parsed.available_shots)) {
                                node._shotsState.available_shots = parsed.available_shots.map(normShotsCamName);
                                if (!node._shotsState.available_cameras?.length) node._shotsState.available_cameras = node._shotsState.available_shots;
                            }
                            if (Array.isArray(parsed.groups) && parsed.groups.length > 0) {
                                const hasAnyOutputProp = parsed.groups.some(g => g && g.output !== undefined);
                                let assignedActiveOutput = false;
                                node._shotsState.groups = parsed.groups.map((g, gIdx) => {
                                    const restoredCam = normShotsCamName(g.camera || g.shot);
                                    const rawOut = hasAnyOutputProp ? !!g.output : (gIdx === 0);
                                    const effOut = rawOut && !assignedActiveOutput;
                                    if (effOut) assignedActiveOutput = true;
                                    return {
                                        ...(Object.prototype.hasOwnProperty.call(g, "quality") ? { quality: g.quality ?? null } : {}),
                                        camera: restoredCam,
                                        shot: restoredCam,
                                        output: effOut,
                                        frame: g.frame !== undefined ? (parseInt(g.frame, 10) || 0) : (gIdx === 0 ? legacyTopFrame : 0),
                                        frameRowId: g.frameRowId || `shots_grp_${gIdx}_frame`,
                                        passes: Array.isArray(g.passes) && g.passes.length > 0
                                            ? g.passes.map((p, pIdx) => {
                                                const prm = Array.isArray(g.pass_params) ? (g.pass_params[pIdx] || {}) : {};
                                                return {
                                                    id: (Array.isArray(g.passRowIds) && g.passRowIds[pIdx]) ? g.passRowIds[pIdx] : ((typeof p === "object" && p?.id) ? p.id : `shots_grp_${gIdx}_pass_${pIdx}`),
                                                    pass: normPassName(typeof p === "string" ? p : (p.pass || "shader")),
                                                    layer: String(prm.layer || ""),
                                                    layerName: String(prm.layer_name || ""),
                                                    tolerance: prm.tolerance ?? 6
                                                };
                                            })
                                            : [{ id: `shots_grp_${gIdx}_pass_0`, pass: "shader" }]
                                    };
                                });
                            }
                        } catch (e) {}
                    }
                    rebuildShotsOutWidgets(true);
                    setTimeout(() => node.syncShotsFromStageIn(true), 80);
                };

                rebuildShotsOutWidgets(true);
            };
        }

        if (nodeData.name === "GroupSwitch") {
            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);

                this.properties = this.properties || {};
                if (!this.properties.groups) {
                    this.properties.groups = ["Group1", "Group2", "Group3", "Group4", "Group5"];
                }
                if (this.properties.activeIndex === undefined) {
                    this.properties.activeIndex = -1;
                }

                this.rebuildWidgets();
            };

            const onConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function () {
                if (onConfigure) onConfigure.apply(this, arguments);
                this.rebuildWidgets();
            };

            nodeType.prototype.updateToggleStates = function () {
                const activeIdx = this.properties.activeIndex;
                if (!this.widgets) return;

                const activeIndexWidget = this.widgets.find(w => w.name === "active_index");
                if (activeIndexWidget) {
                    activeIndexWidget.value = activeIdx;
                }

                let toggleIdx = 0;
                for (const w of this.widgets) {
                    if (w.type === "toggle") {
                        w.value = (toggleIdx === activeIdx);
                        toggleIdx++;
                    }
                }
            };

            nodeType.prototype.rebuildWidgets = function () {
                this.widgets = [];

                const activeIndexWidget = rtAddFreshWidget(this, 
                    "number",
                    "active_index",
                    this.properties.activeIndex,
                    (v) => { this.properties.activeIndex = v; },
                    { hidden: true }
                );
                activeIndexWidget.value = this.properties.activeIndex;
                activeIndexWidget.type = "hidden";
                activeIndexWidget.computeSize = () => [0, -4];
                activeIndexWidget.draw = () => {};

                const groups = this.properties.groups || [];
                const node = this;

                groups.forEach((groupName, idx) => {
                    const rowNum = idx + 1;

                    rtAddFreshWidget(this, "string", `Group ${rowNum}`, groupName, (val) => {
                        node.properties.groups[idx] = val;
                        node.applyGroupBypass();
                    });

                    rtAddFreshWidget(this, "toggle", `Switch ${rowNum}`, false, function (val) {
                        if (val) {
                            node.properties.activeIndex = idx;
                        } else if (node.properties.activeIndex === idx) {
                            node.properties.activeIndex = -1;
                        }

                        node.updateToggleStates();
                        node.applyGroupBypass();
                        if (app.graph) app.graph.setDirtyCanvas(true, true);
                    });
                });

                rtAddFreshWidget(this, "button", "+ Add Group", null, () => {
                    const nextNum = node.properties.groups.length + 1;
                    node.properties.groups.push(`Group${nextNum}`);
                    node.rebuildWidgets();
                });

                rtAddFreshWidget(this, "button", "- Remove Group", null, () => {
                    const currentGroups = node.properties.groups || [];
                    if (currentGroups.length > 0) {
                        const lastIdx = currentGroups.length - 1;
                        const lastGroupName = (currentGroups[lastIdx] || "").trim();

                        if (node.properties.activeIndex === lastIdx || node.properties.activeIndex > lastIdx) {
                            node.properties.activeIndex = -1;
                        }

                        if (lastGroupName && app.graph && app.graph._groups) {
                            const targetGroup = app.graph._groups.find(g => (g.title || "").trim() === lastGroupName);
                            if (targetGroup) {
                                const [gx, gy] = targetGroup.pos;
                                const [gw, gh] = targetGroup.size;
                                (app.graph._nodes || []).forEach(n => {
                                    if (n.id !== node.id) {
                                        const [nx, ny] = n.pos;
                                        if (nx >= gx && nx <= gx + gw && ny >= gy && ny <= gy + gh) {
                                            n.mode = 4;
                                        }
                                    }
                                });
                            }
                        }

                        node.properties.groups.pop();
                        node.rebuildWidgets();
                        node.applyGroupBypass();
                    }
                });

                this.updateToggleStates();
                this.setSize(this.computeSize());
                if (app.graph) app.graph.setDirtyCanvas(true, true);
            };

            nodeType.prototype.applyGroupBypass = function () {
                if (!app.graph || !app.graph._groups) return;

                const activeIdx = this.properties.activeIndex;
                const groups = this.properties.groups || [];
                const allGraphGroups = app.graph._groups;

                groups.forEach((groupName, idx) => {
                    const name = (groupName || "").trim();
                    if (!name) return;

                    const targetGroup = allGraphGroups.find(g => (g.title || "").trim() === name);
                    if (!targetGroup) return;

                    const isActive = (idx === activeIdx);
                    const targetMode = isActive ? 0 : 4;

                    const [gx, gy] = targetGroup.pos;
                    const [gw, gh] = targetGroup.size;

                    (app.graph._nodes || []).forEach(n => {
                        if (n.id === this.id) return;

                        const [nx, ny] = n.pos;
                        if (nx >= gx && nx <= gx + gw && ny >= gy && ny <= gy + gh) {
                            n.mode = targetMode;
                        }
                    });
                });

                propagateDownstreamFromNode(this);
                scheduleGraphStageSync();
                app.graph.setDirtyCanvas(true, true);
            };
        }

        if (nodeData.name === "SelectCase") {
            const normalizeResolvedSlotType = (rawType, slotName = "") => {
                const s = String(rawType || "*").trim();
                if (!s || s === "*") return "*";
                if (s.toUpperCase().includes("SCENE_DATA") || slotName === "stage_out" || slotName === "stage_in" || String(slotName).startsWith("stage_in_")) {
                    return "SCENE_DATA";
                }
                return s;
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);

                const node = this;
                const hasDynamicInput = this.inputs && this.inputs.some(i => i && i.name && i.name.startsWith("input_"));
                if (!hasDynamicInput) {
                    this.addInput("input_0", "*");
                }

                const comboWidget = this.widgets ? this.widgets.find(w => w.name === "select_case") : null;
                if (comboWidget) {
                    const origCallback = comboWidget.callback;
                    comboWidget.callback = function () {
                        if (origCallback) origCallback.apply(this, arguments);
                        node.updateOutputTypeColor();
                        propagateDownstreamFromNode(node);
                        scheduleGraphStageSync();
                    };
                }

                this.updateDynamicInputs();
            };

            const onConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function () {
                if (onConfigure) onConfigure.apply(this, arguments);
                this.updateDynamicInputs();
            };

            nodeType.prototype.updateDynamicInputs = function () {
                if (!this.inputs) return;

                const dynamicInputs = this.inputs.filter(inp => inp && inp.name && inp.name.startsWith("input_"));
                if (dynamicInputs.length === 0) return;

                let lockedType = "*";
                for (const inp of dynamicInputs) {
                    if (inp.link != null && app.graph) {
                        const lk = getGraphLink(app.graph, inp.link);
                        if (lk) {
                            const origNode = app.graph.getNodeById(lk.origin_id);
                            const origOut = origNode?.outputs?.[lk.origin_slot];
                            const candType = normalizeResolvedSlotType(
                                (origOut && origOut.type && origOut.type !== "*") ? origOut.type : lk.type,
                                origOut?.name || ""
                            );
                            if (candType && candType !== "*") {
                                lockedType = candType;
                                lk.type = candType;
                                break;
                            }
                        }
                    }
                }

                const lastInput = dynamicInputs[dynamicInputs.length - 1];
                if (lastInput && lastInput.link != null) {
                    this.addInput(`input_${dynamicInputs.length}`, lockedType);
                } else {
                    while (
                        dynamicInputs.length > 1 &&
                        dynamicInputs[dynamicInputs.length - 1].link == null &&
                        dynamicInputs[dynamicInputs.length - 2].link == null
                    ) {
                        const targetInp = dynamicInputs[dynamicInputs.length - 1];
                        const idxInInputs = this.inputs.indexOf(targetInp);
                        if (idxInInputs !== -1) {
                            this.removeInput(idxInInputs);
                        }
                        dynamicInputs.pop();
                    }
                }

                const currentDynamicInputs = this.inputs.filter(inp => inp && inp.name && inp.name.startsWith("input_"));
                currentDynamicInputs.forEach((inp) => {
                    inp.type = lockedType;
                });

                const choices = currentDynamicInputs.map((inp, idx) => `${idx}: ${inp.name}`);
                const comboWidget = this.widgets ? this.widgets.find(w => w.name === "select_case") : null;

                if (comboWidget) {
                    comboWidget.options.values = choices;
                    if (!choices.includes(comboWidget.value)) {
                        comboWidget.value = choices[0] || "0: input_0";
                    }
                }

                this.updateOutputTypeColor();
                this.setSize(this.computeSize());
                if (app.graph) app.graph.setDirtyCanvas(true, true);
            };

            nodeType.prototype.updateOutputTypeColor = function () {
                if (!this.outputs || this.outputs.length === 0) return;

                let selectedType = "*";
                const dynamicInputs = this.inputs ? this.inputs.filter(inp => inp && inp.name && inp.name.startsWith("input_")) : [];
                for (const inp of dynamicInputs) {
                    if (inp.link != null && app.graph) {
                        const lk = getGraphLink(app.graph, inp.link);
                        if (lk) {
                            const origNode = app.graph.getNodeById(lk.origin_id);
                            const origOut = origNode?.outputs?.[lk.origin_slot];
                            const candType = normalizeResolvedSlotType(
                                (origOut && origOut.type && origOut.type !== "*") ? origOut.type : lk.type,
                                origOut?.name || ""
                            );
                            if (candType && candType !== "*") {
                                selectedType = candType;
                                break;
                            }
                        }
                    }
                }

                this.outputs[0].type = selectedType;
                if (app.graph) app.graph.setDirtyCanvas(true, true);
            };

            const onConnectionsChange = nodeType.prototype.onConnectionsChange;
            nodeType.prototype.onConnectionsChange = function (type, slotIndex, connected, link_info, slot) {
                if (onConnectionsChange) onConnectionsChange.apply(this, arguments);
                this.updateDynamicInputs();
                propagateDownstreamFromNode(this);
                scheduleGraphStageSync();
            };
        }

        if (nodeData.name === "PassThrough") {
            const normalizePassThroughType = (rawType, slotName = "") => {
                const s = String(rawType || "*").trim();
                if (!s || s === "*") return "*";
                if (s.toUpperCase().includes("SCENE_DATA") || slotName === "stage_out" || slotName === "stage_in" || String(slotName).startsWith("stage_in_")) {
                    return "SCENE_DATA";
                }
                return s;
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                if (onNodeCreated) onNodeCreated.apply(this, arguments);
                if (!this.inputs || this.inputs.length === 0) {
                    this.addInput("input", "*");
                }
                if (!this.outputs || this.outputs.length === 0) {
                    this.addOutput("output", "*");
                }
                this.updateSlotTypes();
            };

            nodeType.prototype.updateSlotTypes = function () {
                if (!this.inputs || !this.outputs) return;

                let detectedType = "*";

                // 1. Prefer reading the connected upstream output slot type (supporting SCENE_DATA / stage_out)
                const inputSlot = this.inputs[0];
                if (inputSlot && inputSlot.link != null && app.graph) {
                    const lk = getGraphLink(app.graph, inputSlot.link);
                    if (lk) {
                        const origNode = app.graph.getNodeById(lk.origin_id);
                        const origOut = origNode?.outputs?.[lk.origin_slot];
                        detectedType = normalizePassThroughType(
                            (origOut && origOut.type && origOut.type !== "*") ? origOut.type : (lk.type || "*"),
                            origOut?.name || ""
                        );
                        lk.type = detectedType;
                    }
                } else {
                    // 2. If input is unconnected, inspect the connected downstream target input slot type
                    const outputSlot = this.outputs[0];
                    if (outputSlot && Array.isArray(outputSlot.links) && outputSlot.links.length > 0 && app.graph) {
                        const firstLink = getGraphLink(app.graph, outputSlot.links[0]);
                        if (firstLink) {
                            const targetNode = app.graph.getNodeById(firstLink.target_id);
                            const targetInp = targetNode?.inputs?.[firstLink.target_slot];
                            detectedType = normalizePassThroughType(
                                (targetInp && targetInp.type && targetInp.type !== "*") ? targetInp.type : (firstLink.type || "*"),
                                targetInp?.name || ""
                            );
                            firstLink.type = detectedType;
                        }
                    }
                }

                if (this.inputs[0]) {
                    this.inputs[0].type = detectedType;
                }
                if (this.outputs[0]) {
                    this.outputs[0].type = detectedType;
                    if (Array.isArray(this.outputs[0].links) && app.graph) {
                        for (const lid of this.outputs[0].links) {
                            const outLk = getGraphLink(app.graph, lid);
                            if (outLk) outLk.type = detectedType;
                        }
                    }
                }

                if (app.graph) app.graph.setDirtyCanvas(true, true);
            };

            const onConnectionsChange = nodeType.prototype.onConnectionsChange;
            nodeType.prototype.onConnectionsChange = function (type, slotIndex, connected, link_info, slot) {
                if (onConnectionsChange) onConnectionsChange.apply(this, arguments);
                this.updateSlotTypes();
                propagateDownstreamFromNode(this);
                scheduleGraphStageSync();
            };

            const onConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function () {
                if (onConfigure) onConfigure.apply(this, arguments);
                this.updateSlotTypes();
                setTimeout(() => {
                    this.updateSlotTypes();
                    propagateDownstreamFromNode(this);
                }, 60);
            };
        }
    }
});
