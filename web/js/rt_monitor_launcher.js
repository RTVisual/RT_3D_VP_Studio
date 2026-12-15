/* RT 3D VP Studio v0.7.5 — RT Monitor (审片监视器) launcher.
 * Every ComfyUI workflow has its own monitor: the window is bound to the workflow's graph id and shows only that
 * workflow's results, previews and review data (output/rt_review/<workflow>_<id8>/). A new workflow starts empty.
 * This module also reports the active workflow to the server so agents (and previews) know where things belong. */
import { app } from "../../../scripts/app.js";

const SIDE = 248, GAP = 8, HEAD = 34, TOOLS = 32, STRIP = 66, CHAT = 48, CHROME_W = 24, CHROME_H = 72;

/** {id, name, path} of the workflow open in this ComfyUI tab (id = graph id saved in the workflow JSON). */
export function rtCurrentWorkflow() {
    const wf = app.extensionManager?.workflow?.activeWorkflow;
    let id = app.graph?.id || wf?.activeState?.id || wf?.initialState?.id || null;
    if (id && typeof id !== "string") id = String(id);
    const path = wf?.path || null;
    let name = wf?.filename || (path ? path.split("/").pop() : null) || "Unsaved Workflow";
    name = String(name).replace(/\.json$/i, "");
    return id ? { id, name, path } : null;
}
window.rtCurrentWorkflow = rtCurrentWorkflow;

let lastReported = "";
async function reportActiveWorkflow(force = false) {
    const wf = rtCurrentWorkflow();
    if (!wf) return;
    const sig = `${wf.id}|${wf.name}`;
    if (!force && sig === lastReported) return;
    lastReported = sig;
    try {
        await fetch("/rt_3d_vp/review/active_workflow", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(wf),
        });
    } catch (e) {
        lastReported = "";
    }
}

function projectSize() {
    const nodes = app.graph?._nodes || [];
    const ts = nodes.find(n => n && (n.type === "RTTimeSet" || n.type === "TimeSet") && n.mode !== 4);
    const get = (name) => ts?.widgets?.find(w => w && w.name === name)?.value;
    const w = parseInt(get("width"), 10), h = parseInt(get("height"), 10);
    return (w > 0 && h > 0) ? { w, h } : null;
}

async function openRtMonitor() {
    const wf = rtCurrentWorkflow();
    await reportActiveWorkflow(true);
    let size = projectSize();
    if (!size) {
        try {
            const st = await (await fetch("/rt_3d_vp/live_state", { cache: "no-store" })).json();
            const m = st?.stage?.meta;
            if (m?.width && m?.height) size = { w: m.width, h: m.height };
        } catch (e) {}
    }
    size = size || { w: 1280, h: 720 };
    const aspect = size.w / size.h;
    const sw = window.screen?.availWidth || 1600, sh = window.screen?.availHeight || 900;
    let vw = Math.min(1100, Math.round(sw * 0.6) - SIDE);
    let vh = Math.round(vw / aspect);
    const fixedH = HEAD + TOOLS + STRIP + CHAT + GAP * 7 + CHROME_H;
    if (vh + fixedH > sh * 0.92) { vh = Math.round(sh * 0.92 - fixedH); vw = Math.round(vh * aspect); }
    vw = Math.max(320, vw); vh = Math.round(vw / aspect);
    const winW = vw + SIDE + GAP * 5 + CHROME_W;
    const winH = vh + fixedH;
    const left = Math.max(0, Math.round((sw - winW) / 2)), top = Math.max(0, Math.round((sh - winH) / 3));
    const q = new URLSearchParams({ w: size.w, h: size.h });
    if (wf) { q.set("wf", wf.id); q.set("name", wf.name); }
    const url = `/rt_3d_vp/monitor?${q.toString()}`;
    // one window per workflow: reopening focuses the existing one
    const winName = wf ? `rt_monitor_${wf.id.replace(/[^A-Za-z0-9_]/g, "_")}` : "rt_monitor";
    const win = window.open(url, winName, `popup=yes,width=${winW},height=${winH},left=${left},top=${top}`);
    if (win) {
        try { win.resizeTo(winW, winH); } catch (e) {}
        win.focus?.();
    } else {
        window.open(url, "_blank");
    }
}

app.registerExtension({
    name: "RT3DVPStudio.Monitor",
    commands: [{
        id: "RT3DVP.OpenMonitor",
        label: "打开 RT 监视器（当前工作流）",
        icon: "pi pi-desktop",
        function: openRtMonitor,
    }],
    menuCommands: [{ path: ["RT 3D VP"], commands: ["RT3DVP.OpenMonitor"] }],
    actionBarButtons: [{
        icon: "pi pi-desktop",
        label: "RT 监视器",
        tooltip: "打开当前工作流的 RT 监视器（每个工作流独立，按 Time Set 尺寸）",
        onClick: openRtMonitor,
    }],
    async setup() {
        reportActiveWorkflow(true);
        // switching workflow tabs / saving under a new name changes the active workflow
        setInterval(() => reportActiveWorkflow(false), 1500);
        window.addEventListener("focus", () => reportActiveWorkflow(true));
    },
});

window.rtOpenMonitor = openRtMonitor;
