/* RT 3D VP Studio v0.7.1 — scene codec & sanitizers (pure functions, no side effects)
 * Split out of rt_3d_vp_studio.js. Lossless "$rtpack" v2 save format + legacy sanitizers. */
/** Camera Control value channels of a packet: slider values, or curves / arrays with their values. */
export function cleanControlChannels(cc) {
    const cleanChannels = {};
    const rawChannels = (cc.channels && typeof cc.channels === "object") ? cc.channels : {};
    const chNames = ["cam_pos_x", "cam_pos_y", "cam_pos_z", "cam_rot_x", "cam_rot_y", "cam_rot_z", "cam_fov", "cam_focus", "Focus"];
    for (const chName of chNames) {
        const chVal = rawChannels[chName] || cc[chName];
        if (!chVal || typeof chVal !== "object") continue;
        const normKey = (chName === "Focus") ? "cam_focus" : chName;
        const chType = chVal.type || "slider";
        const entry = { type: chType };
        if (typeof chVal.sliderValue === "number") {
            entry.sliderValue = chVal.sliderValue;
        }
        if ((chType === "curve" || chType === "array") && Array.isArray(chVal.values)) {
            entry.values = chVal.values;
        } else if (entry.sliderValue === undefined && Array.isArray(chVal.values) && chVal.values.length > 0) {
            entry.sliderValue = parseFloat(chVal.values[0]) || 0;
        }
        cleanChannels[normKey] = entry;
    }
    if (Object.keys(cleanChannels).length === 0 && Array.isArray(cc.spawned_items)) {
        for (const it of cc.spawned_items) {
            if (!it || !it.name) continue;
            const normKey = (it.name === "Focus") ? "cam_focus" : it.name;
            cleanChannels[normKey] = {
                type: "slider",
                sliderValue: Number(it.value !== undefined ? it.value : 0) || 0
            };
        }
    }
    return cleanChannels;
}

/** Rebuilds `cameras` / `camera` from the camera objects (saved scenes keep each camera once). */
export function mergeObjectCameras(sceneDict) {
    if (Array.isArray(sceneDict.objects)) {
        const objCams = sceneDict.objects.filter(o => o && (o.type === "camera" || o.type === "camera_ref"));
        const existingCams = Array.isArray(sceneDict.cameras) ? sceneDict.cameras : [];
        const mergedCams = [...objCams];
        const seenIds = new Set(objCams.map(c => c.id));
        for (const ec of existingCams) {
            if (ec && ec.id && !seenIds.has(ec.id)) {
                mergedCams.push(ec);
                seenIds.add(ec.id);
            }
        }
        if (mergedCams.length > 0) {
            sceneDict.cameras = mergedCams;
        }
        if (!sceneDict.camera && sceneDict.cameras && sceneDict.cameras.length > 0) {
            const actId = sceneDict.active_camera_id;
            sceneDict.camera = (actId && sceneDict.cameras.find(c => c && c.id === actId)) || sceneDict.cameras[0];
        }
    }
}

export function sanitizeControlPacketLight(cc, portName = null, shotStart = undefined, shotEnd = undefined) {
    if (!cc || typeof cc !== "object") return null;
    const cleanChannels = cleanControlChannels(cc);
    return {
        _portName: portName || cc._portName || null,
        node_id: cc.node_id !== undefined ? cc.node_id : null,
        start: shotStart !== undefined ? shotStart : (cc.start !== undefined ? cc.start : 0),
        end: shotEnd !== undefined ? shotEnd : (cc.end !== undefined ? cc.end : 120),
        target: cc.target ? {
            id: cc.target.id || "",
            name: cc.target.name || "target",
            pos: Array.isArray(cc.target.pos) ? [...cc.target.pos] : [0, 1.22, 0]
        } : { id: cc.target_id || "", name: cc.target_name || "target", pos: Array.isArray(cc.target_pos) ? [...cc.target_pos] : [0, 1.22, 0] },
        target_id: cc.target_id || cc.target?.id || "",
        target_name: cc.target_name || cc.target?.name || "target",
        target_pos: Array.isArray(cc.target_pos) ? [...cc.target_pos] : (Array.isArray(cc.target?.pos) ? [...cc.target.pos] : [0, 1.22, 0]),
        value_override: !!cc.value_override,
        motion_script: cc.motion_script || "reset",
        motion_override: !!cc.motion_override,
        strength: cc.strength !== undefined ? parseFloat(cc.strength) : 1.0,
        speed: cc.speed !== undefined ? parseFloat(cc.speed) : 1.0,
        channels: cleanChannels,
        solver_motion: (cc.solver_motion && typeof cc.solver_motion === "object")
            ? JSON.parse(JSON.stringify(cc.solver_motion))
            : undefined
    };
}

// ---------------------------------------------------------------------------
// v0.7.1 Lossless compact scene codec ("$rtpack": 2)
// Dense keyframe lists [{frame,value,interpolation}, ...] are stored column-wise
// ({$kf, f0/n | f, v, i}) and identical lists are de-duplicated into a pool.
// Only the *saved workflow* uses this format; widget.value in memory and the
// prompt sent to Python stay plain JSON (Python can also decode it as fallback).
// ---------------------------------------------------------------------------
export const RT_PACK_TAG = "$rtpack";
export function rtIsDenseKfList(a) {
    if (!Array.isArray(a) || a.length < 4) return false;
    let hasInterp = null;
    for (const x of a) {
        if (!x || typeof x !== "object" || Array.isArray(x)) return false;
        let n = 0;
        for (const k in x) {
            if (k !== "frame" && k !== "value" && k !== "interpolation") return false;
            if (x[k] === undefined) return false;
            n++;
        }
        if (!("frame" in x) || !("value" in x) || typeof x.frame !== "number") return false;
        const h = "interpolation" in x;
        if (hasInterp === null) hasInterp = h; else if (hasInterp !== h) return false;
        if (n !== (h ? 3 : 2)) return false;
    }
    return true;
}
export function rtPackSceneJsonString(sceneStr) {
    if (typeof sceneStr !== "string" || sceneStr.length < 2048 || sceneStr.indexOf('"frame"') === -1) return sceneStr;
    let src;
    try { src = JSON.parse(sceneStr); } catch (e) { return sceneStr; }
    if (!src || typeof src !== "object" || src[RT_PACK_TAG]) return sceneStr;
    const pool = {};
    const poolIndex = new Map();
    let collision = false;
    const walk = (o) => {
        if (Array.isArray(o)) {
            if (rtIsDenseKfList(o)) {
                const p = { $kf: 1 };
                const fr = o.map(x => x.frame);
                let consecutive = Number.isInteger(fr[0]);
                for (let i = 1; consecutive && i < fr.length; i++) consecutive = fr[i] === fr[0] + i;
                if (consecutive) { p.f0 = fr[0]; p.n = fr.length; } else { p.f = fr; }
                p.v = o.map(x => x.value);
                if ("interpolation" in o[0]) {
                    const it = o.map(x => x.interpolation);
                    p.i = it.every(v => v === it[0]) ? it[0] : it;
                } else {
                    p.ni = 1;
                }
                const key = JSON.stringify(p);
                let ref = poolIndex.get(key);
                if (!ref) {
                    ref = "k" + poolIndex.size;
                    poolIndex.set(key, ref);
                    pool[ref] = p;
                }
                return { $ref: ref };
            }
            return o.map(walk);
        }
        if (o && typeof o === "object") {
            if ("$ref" in o || "$kf" in o) collision = true;
            const out = {};
            for (const k in o) out[k] = walk(o[k]);
            return out;
        }
        return o;
    };
    const packed = walk(src);
    if (collision || poolIndex.size === 0) return sceneStr;
    return JSON.stringify({ [RT_PACK_TAG]: 2, pool, scene: packed });
}
export function rtUnpackSceneJsonString(str) {
    if (typeof str !== "string" || str.indexOf(RT_PACK_TAG) === -1) return str;
    let wrap;
    try { wrap = JSON.parse(str); } catch (e) { return str; }
    if (!wrap || wrap[RT_PACK_TAG] !== 2 || !wrap.scene) return str;
    const pool = wrap.pool || {};
    const expand = (p) => {
        const n = p.v.length;
        const out = new Array(n);
        for (let k = 0; k < n; k++) {
            const e = { frame: p.f ? p.f[k] : p.f0 + k, value: p.v[k] };
            if (!p.ni) e.interpolation = Array.isArray(p.i) ? p.i[k] : p.i;
            out[k] = e;
        }
        return out;
    };
    const walk = (o) => {
        if (Array.isArray(o)) return o.map(walk);
        if (o && typeof o === "object") {
            if (typeof o.$ref === "string" && pool[o.$ref] && Object.keys(o).length === 1) return expand(pool[o.$ref]);
            const out = {};
            for (const k in o) out[k] = walk(o[k]);
            return out;
        }
        return o;
    };
    return JSON.stringify(walk(wrap.scene));
}

export function sanitizeSceneDictInPlace(sceneDict) {
    if (!sceneDict || typeof sceneDict !== "object") return sceneDict;
    const stripCamTransient = (c) => {
        if (!c || typeof c !== "object") return;
        delete c.denseCurves;
        delete c.dense_curves;
        delete c.trajectory;
        delete c.appliedCameraControls;
        delete c.controlData;
        if (c.modelFile || c.modelUrl || c.fileName || c.isFbxImported) {
            c.isFbxImported = true;
            if (c.type === "actor" && !c.actorType) {
                c.type = "group";
            }
        }
        if ((c.type === "camera" || c.type === "camera_ref") && !c.isFromCameraIn) {
            if (c.originalKeyframes) {
                c.keyframes = JSON.parse(JSON.stringify(c.originalKeyframes));
            } else if (!c.isFbxImported) {
                c.keyframes = {};
            }
        }
    };
    if (Array.isArray(sceneDict.objects)) sceneDict.objects.forEach(stripCamTransient);
    if (Array.isArray(sceneDict.cameras)) sceneDict.cameras.forEach(stripCamTransient);
    if (sceneDict.camera) stripCamTransient(sceneDict.camera);
    mergeObjectCameras(sceneDict);
    if (Array.isArray(sceneDict.camera_shots)) {
        for (const s of sceneDict.camera_shots) {
            if (!s || typeof s !== "object") continue;
            if (Array.isArray(s.embeddedControlPackets) && s.embeddedControlPackets.length > 0) {
                const deduped = [];
                const seen = new Set();
                for (const pkt of s.embeddedControlPackets) {
                    const cleanPkt = sanitizeControlPacketLight(pkt, pkt?._portName, s._fullSrcStart ?? s.start, s._fullSrcEnd ?? s.end);
                    if (!cleanPkt) continue;
                    const key = `${cleanPkt._portName || ""}|${cleanPkt.node_id ?? ""}|${cleanPkt.motion_script}|${cleanPkt.start}|${cleanPkt.end}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    deduped.push(cleanPkt);
                }
                s.embeddedControlPackets = deduped;
            }
        }
    }
    return sceneDict;
}

