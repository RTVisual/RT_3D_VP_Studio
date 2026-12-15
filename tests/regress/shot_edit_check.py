#!/usr/bin/env python3
"""Shot Edit 0.8.5 (one panel, one lane per camera): drives the real studio page in headless Chrome over CDP.

  1. loading a project does not add tracks; opening Shot Edit gives every camera exactly one main track
  2. a camera's main track never gets a second row: overlapping new shots are refused (UI and agent add_shot),
     non-overlapping ones join the main track as segments; shot names match per camera
  3. dragging a segment into its neighbour on the same track stops where they touch
  4. Mix: refused inside one track and across cameras, allowed between a camera's main track and its Imp Cam track
  5. Imp Cam: a new track on the target camera, the source untouched; "source changed" detection + re-bake
  6. the last main-track segment of a camera cannot be deleted
  8. one camera view plays the edit (overlap: selected, else upper track); several views keep their own; prev labels
  7. 0.8.5 layout: no per-camera tabs / group headers / film strip / toolbar + -, each lane is named after its camera,
     Imp Cam lanes are thin and half transparent; a drag updates the bar live even if the panel re-renders mid-drag

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/shot_edit_check.py
"""
import asyncio
import copy
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []
TOTAL = 96


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close()
    return p


def http(method, url, body=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def make_scene():
    scene = json.load(open(os.path.join(HERE, "golden", "g5_lights", "scene.json")))
    for k in ("end", "end_frame", "total_frames"):
        scene["meta"][k] = TOTAL
    for sh in scene.get("camera_shots") or []:
        sh["end"] = TOTAL
    cam = next(o for o in scene["objects"] if o.get("type") == "camera")
    for i, (cid, name, x) in enumerate((("camb", "CamB", 3.0), ("camc", "CamC", -3.0))):
        c = copy.deepcopy(cam)
        c["id"], c["name"] = cid, name
        c["pos"] = [x, 1.6, 5.0]
        for k in ("keyframes", "originalKeyframes", "keyframeTracks"):
            c.pop(k, None)
        scene["objects"].append(c)
        if isinstance(scene.get("cameras"), list):
            scene["cameras"].append(copy.deepcopy(c))
    return scene


async def main_async():
    import rtvp
    rtvp._load_plugin_package()
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import headless as hl
    tmp = tempfile.mkdtemp(prefix="rtvp_shotedit_")
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "input"), exist_ok=True)
    sp = os.path.join(tmp, "shotedit.json")
    json.dump(make_scene(), open(sp, "w"))
    port, cport = free_port(), free_port()
    S = f"http://127.0.0.1:{port}"
    procs = [subprocess.Popen([sys.executable, os.path.join(PLUGIN, "rtvp.py"), "--data-dir", data, "serve", sp, "--port", str(port)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    try:
        for _ in range(60):
            try:
                http("GET", S + "/rt_3d_vp/standalone/info", timeout=2)
                break
            except Exception:
                time.sleep(0.5)
        procs.append(subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                                       "--window-size=1600,1000", f"--user-data-dir={os.path.join(tmp, 'c')}",
                                       f"--remote-debugging-port={cport}"] + hl._gl_flags("gpu") + [S + "/studio"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=hl._gl_env("gpu")))
        for _ in range(60):
            if http("GET", S + "/rt_3d_vp/standalone/info")["editors_connected"]:
                break
            time.sleep(0.5)
        async with ClientSession() as sess:
            t = None
            for _ in range(50):
                async with sess.get(f"http://127.0.0.1:{cport}/json") as resp:
                    t = next((x for x in await resp.json() if x.get("type") == "page" and "/studio" in x.get("url", "")), None)
                if t:
                    break
                await asyncio.sleep(0.2)
            async with sess.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(sess, ws)
                task = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                ev = cdp.ev
                for _ in range(60):
                    ready = await ev("!!(app && sm && sm.getCameras && sm.getCameras().length === 3 && !app.isRestoringScene)")
                    if ready is True:
                        break
                    await asyncio.sleep(0.5)
                await asyncio.sleep(1.0)
                await ev("(w.__RT_HEADLESS__ = false, 1)")

                SUM = """(() => {
                  const rows = {};
                  for (const s of app.cameraShots) { if (!s) continue; const k = s.rowId || s.id; (rows[k] = rows[k] || []).push(s); }
                  const perCam = {};
                  for (const c of sm.getCameras()) {
                    const id = c.data.id;
                    const own = app.cameraShots.filter(s => s && s.cameraId === id && !s.isImportedCameraShot);
                    perCam[c.data.name] = { shots: own.length, mainRows: new Set(own.map(s => s.rowId || s.id)).size,
                      impRows: new Set(app.cameraShots.filter(s => s && s.cameraId === id && s.isImportedCameraShot).map(s => s.rowId || s.id)).size };
                  }
                  return { n: app.cameraShots.length, perCam };
                })()"""
                s0 = await ev(SUM)
                check("loading the project adds no tracks", s0["n"] == 1 and s0["perCam"]["CamB"]["shots"] == 0, json.dumps(s0))

                await ev("(app.curveEditor.activeEditorMode = 'shots', app.curveEditor.setCollapsed(false), app.openShotEditPanel(), 1)")
                await asyncio.sleep(0.3)
                s1 = await ev(SUM)
                one_each = all(v["mainRows"] == 1 for v in s1["perCam"].values())
                check("opening Shot Edit: every camera has one main track", one_each and s1["n"] == 3, json.dumps(s1))
                dom = await ev("""(() => { const d = document.getElementById('frame').contentDocument;
                  return { headers: d.querySelectorAll('.shot-cam-group-header').length, strip: !!d.getElementById('camera-shots-cut-strip'),
                    lanes: [...d.querySelectorAll('.shot-timeline-lane')].map(l => l.querySelector('.track-cam-name')?.textContent || ''),
                    tabs: [...d.querySelectorAll('.shot-edit-cam-tab, .shot-edit-default-tab')].map(t => t.textContent),
                    plusMinus: !!(d.getElementById('btn-camera-shot-add') || d.getElementById('btn-camera-shot-remove')),
                    camBtn: !!d.getElementById('btn-cam-open-shot-edit') }; })()""")
                check("one Shot Edit tab, one lane per camera named after it, no headers / strip / + -",
                      dom["lanes"] == ["GCam", "CamB", "CamC"] and dom["tabs"] == ["Shot Edit"] and dom["headers"] == 0 and not dom["strip"] and not dom["plusMinus"],
                      json.dumps(dom, ensure_ascii=False))
                again = await ev("(app.renderCameraShotsTracks(), app.cameraShots.length)")
                check("re-rendering does not add more tracks", again == 3, str(again))

                # 2. one main track per camera
                r = await ev("(() => { const s = app.addCameraShotTrack({ cameraId: 'gcam', start: 10, end: 30, silentRuleError: true }); return { created: !!s, err: app._lastShotRuleError }; })()")
                check("UI: an overlapping new shot on a camera with a main track is refused", not r["created"] and "重叠" in (r["err"] or ""), json.dumps(r, ensure_ascii=False))
                r = await ev("app.executeAgentLiveCommand({ ops: [{ action: 'add_shot', name: 'Late', camera: 'GCam', start: 20, end: 60 }] })")
                op = (r.get("applied_ops") or [{}])[0]
                check("agent add_shot overlapping the main track -> skipped with a reason", op.get("skipped") is True and op.get("reason"), json.dumps(op, ensure_ascii=False)[:200])
                r = await ev("app.executeAgentLiveCommand({ ops: [{ action: 'update_shot', name: 'Shot1', camera: 'GCam', start: 0, end: 48 },"
                             " { action: 'add_shot', name: 'Late', camera: 'GCam', start: 48, end: 96 }] })")
                ops = r.get("applied_ops") or []
                joined = await ev("(() => { const a = app.cameraShots.find(s => s.cameraId === 'gcam' && s.name === 'Shot1'); const b = app.cameraShots.find(s => s.name === 'Late');"
                                  " return { a: a && [a.start, a.end], b: b && [b.start, b.end], same: !!(a && b && (a.rowId || a.id) === (b.rowId || b.id)) }; })()")
                check("agent add_shot in a free range joins the camera's main track", joined["same"] and joined["b"] == [48, 96], json.dumps([joined, ops], ensure_ascii=False)[:300])
                names = await ev("(() => { const before = app.cameraShots.filter(s => s.name === 'Shot1').map(s => [s.cameraId, s.start, s.end]);"
                                 " return before; })()")
                r = await ev("app.executeAgentLiveCommand({ ops: [{ action: 'update_shot', name: 'Shot1', camera: 'CamB', start: 0, end: 40 }] })")
                after = await ev("app.cameraShots.filter(s => s.name === 'Shot1').map(s => [s.cameraId, s.start, s.end])")
                gc = [x for x in after if x[0] == "gcam"]
                cb = [x for x in after if x[0] == "camb"]
                check("update_shot by name only touches that camera's shot", gc == [["gcam", 0, 48]] and cb == [["camb", 0, 40]], json.dumps([names, after]))
                r = await ev("app.executeAgentLiveCommand({ ops: [{ action: 'update_shot', name: 'Late', camera: 'GCam', start: 30, end: 96 }] })")
                op = (r.get("applied_ops") or [{}])[0]
                late = await ev("(() => { const b = app.cameraShots.find(s => s.name === 'Late'); return [b.start, b.end]; })()")
                check("agent update_shot into the neighbour segment -> skipped, range kept", op.get("skipped") is True and late == [48, 96], json.dumps([op, late], ensure_ascii=False)[:240])
                s2 = await ev(SUM)
                check("still one main track per camera", all(v["mainRows"] == 1 for v in s2["perCam"].values()), json.dumps(s2))

                # 3. drag a segment into its neighbour: it stops where they touch
                drag = await ev("""(async () => {
                  const d = document.getElementById('frame').contentDocument;
                  app.renderCameraShotsTracks();
                  const late = app.cameraShots.find(s => s.name === 'Late');
                  const bar = d.querySelector(`.shot-track-bar[data-shot-id="${late.id}"]`);
                  const lane = bar.closest('.shot-timeline-lane');
                  const lr = lane.getBoundingClientRect(), br = bar.getBoundingClientRect();
                  const { timeSpan } = app.getShotsTimelineViewRange();
                  const pxPerFrame = lr.width / timeSpan;
                  const x0 = br.left + br.width * 0.6, y = br.top + br.height / 2;
                  const opts = (x) => ({ bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, isPrimary: true });
                  bar.dispatchEvent(new w.PointerEvent('pointerdown', opts(x0)));
                  for (const k of [5, 12, 20]) {
                    w.dispatchEvent(new w.PointerEvent('pointermove', opts(x0 - k * pxPerFrame)));
                    await new Promise(r => w.requestAnimationFrame(() => r()));
                  }
                  w.dispatchEvent(new w.PointerEvent('pointerup', opts(x0 - 20 * pxPerFrame)));
                  await new Promise(r => setTimeout(r, 50));
                  const a = app.cameraShots.find(s => s.cameraId === 'gcam' && s.name === 'Shot1');
                  const b = app.cameraShots.find(s => s.name === 'Late');
                  return { a: [a.start, a.end], b: [b.start, b.end], overlap: !!app.findShotRowOverlap(b.rowId || b.id), laneW: lr.width, timeSpan, pxPerFrame };
                })()""")
                check("dragging into the neighbour stops at the touching frame", drag.get("b") == [48, 96] and not drag.get("overlap"), json.dumps(drag))
                drag2 = await ev("""(async () => {
                  const d = document.getElementById('frame').contentDocument;
                  const late = app.cameraShots.find(s => s.name === 'Late');
                  const bar = d.querySelector(`.shot-track-bar[data-shot-id="${late.id}"]`);
                  const lane = bar.closest('.shot-timeline-lane');
                  const lr = lane.getBoundingClientRect(), br = bar.getBoundingClientRect();
                  const { timeSpan } = app.getShotsTimelineViewRange();
                  const pxPerFrame = lr.width / timeSpan;
                  const x0 = br.left + br.width * 0.6, y = br.top + br.height / 2;
                  const opts = (x) => ({ bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, isPrimary: true });
                  bar.dispatchEvent(new w.PointerEvent('pointerdown', opts(x0)));
                  w.dispatchEvent(new w.PointerEvent('pointermove', opts(x0 + 6 * pxPerFrame)));
                  await new Promise(r => w.requestAnimationFrame(() => r()));
                  w.dispatchEvent(new w.PointerEvent('pointerup', opts(x0 + 6 * pxPerFrame)));
                  await new Promise(r => setTimeout(r, 50));
                  return [late.start, late.end];
                })()""")
                check("dragging away from the neighbour moves freely", drag2 == [54, 102], json.dumps(drag2))
                await ev("(() => { const b = app.cameraShots.find(s => s.name === 'Late'); b.start = 48; b.end = 96; app.recomputeCameraShotBindingsForCamera('gcam'); app.renderCameraShotsTracks(); return 1; })()")

                # 4. Mix rules
                mix = await ev("""(() => {
                  const a = app.cameraShots.find(s => s.cameraId === 'gcam' && s.name === 'Shot1');
                  const b = app.cameraShots.find(s => s.name === 'Late');
                  const c = app.cameraShots.find(s => s.cameraId === 'camb' && !s.isImportedCameraShot);
                  return { sameTrack: app.checkShotMixRule(a, b), crossCam: app.checkShotMixRule(a, c) };
                })()""")
                check("Mix inside one track is refused", mix["sameTrack"]["ok"] is False, mix["sameTrack"].get("reason", "")[:60])
                check("Mix across cameras is refused", mix["crossCam"]["ok"] is False, mix["crossCam"].get("reason", "")[:60])
                r = await ev("""(() => {
                  const a = app.cameraShots.find(s => s.cameraId === 'gcam' && s.name === 'Shot1');
                  const c = app.cameraShots.find(s => s.cameraId === 'camb' && !s.isImportedCameraShot);
                  app.selectedCameraShotIds = [a.id, c.id]; app.selectedCameraShotId = c.id;
                  app.mixSelectedTwoShots();
                  return { a: (a.mixLinks || []).length, c: (c.mixLinks || []).length };
                })()""")
                check("mix button across cameras changes nothing", r == {"a": 0, "c": 0}, json.dumps(r))

                # 5. Imp Cam
                camc_before = await ev("JSON.stringify(app.cameraShots.filter(s => s.cameraId === 'camc').map(s => [s.id, s.start, s.end, s.rowId]))"
                                       " + JSON.stringify([...sm.sceneObjects.get('camc').data.pos])")
                self_imp = await ev("!!app.importBakedShotFromCamera('gcam', 'gcam')")
                check("Imp Cam into the same camera is refused", self_imp is False)
                imp = await ev("(() => { const s = app.importBakedShotFromCamera('camc', 'gcam', 'override'); return s ? { id: s.id, row: s.rowId, imp: s.isImportedCameraShot, sig: s.importedSourceSig, st: s.start, ed: s.end } : null; })()")
                s3 = await ev(SUM)
                camc_after = await ev("JSON.stringify(app.cameraShots.filter(s => s.cameraId === 'camc').map(s => [s.id, s.start, s.end, s.rowId]))"
                                      " + JSON.stringify([...sm.sceneObjects.get('camc').data.pos])")
                check("Imp Cam adds a track to the target camera", bool(imp) and imp["imp"] and s3["perCam"]["GCam"]["impRows"] == 1 and s3["perCam"]["GCam"]["mainRows"] == 1,
                      json.dumps([imp, s3["perCam"]["GCam"]]))
                check("Imp Cam leaves the source camera untouched", camc_before == camc_after)
                r = await ev(f"""(() => {{
                  const a = app.cameraShots.find(s => s.cameraId === 'gcam' && s.name === 'Shot1');
                  const imp = app.cameraShots.find(s => s.id === '{imp["id"] if imp else ''}');
                  return app.checkShotMixRule(a, imp);
                }})()""")
                check("Mix between a camera's main track and its Imp Cam track is allowed", r.get("ok") is True, json.dumps(r, ensure_ascii=False))
                fr = await ev(f"""(() => {{
                  const imp = app.cameraShots.find(s => s.id === '{imp["id"] if imp else ''}');
                  const st0 = app.isImportedRowSourceStale(imp);
                  app.engine.currentFrame = 70; app._impSigCache && app._impSigCache.clear();
                  const st1 = app.isImportedRowSourceStale(imp);
                  return [st0, st1];
                }})()""")
                check("freshly imported track is not 'source changed' (also after moving the playhead)", fr == [False, False], json.dumps(fr))
                imp_x10 = await ev(f"app.cameraShots.find(s => s.id === '{imp['id'] if imp else ''}').embeddedControlPackets[0].channels.cam_pos_x.values[10]")
                r = await ev("app.executeAgentLiveCommand({ ops: [{ action: 'update_camera', id: 'camc', pos: [-1.0, 2.4, 6.5] }] })")
                stale = await ev(f"(() => {{ app._impSigCache && app._impSigCache.clear(); const imp = app.cameraShots.find(s => s.id === '{imp['id'] if imp else ''}'); app.renderCameraShotsTracks();"
                                 " return { stale: app.isImportedRowSourceStale(imp), badge: document.getElementById('frame').contentDocument.querySelectorAll('.shot-imp-stale-badge').length }; })()")
                check("changing the source camera marks the Imp Cam track 'source changed'", stale["stale"] is True and stale["badge"] == 1, json.dumps(stale))
                rb = await ev(f"(() => {{ const imp = app.cameraShots.find(s => s.id === '{imp['id'] if imp else ''}'); const ok = app.rebakeImportedCameraRow(imp);"
                              " app._impSigCache && app._impSigCache.clear(); return { ok, stale: app.isImportedRowSourceStale(imp), x: imp.embeddedControlPackets[0].channels.cam_pos_x.values[10],"
                              " src: app.evaluateCameraStateForCameraAtFrame('camc', 10).pos[0], before: " + str(imp_x10) + " }; })()")
                check("re-bake follows the source again", rb["ok"] is True and rb["stale"] is False and abs(rb["x"] - rb["src"]) < 1e-3 and abs(rb["x"] - rb["before"]) > 1e-3,
                      json.dumps(rb))
                saved = await ev("(() => { const j = app.exportSceneJSON(); const d = typeof j === 'string' ? JSON.parse(j) : j;"
                                 " const s = (d.camera_shots || []).find(x => x.isImportedCameraShot); return s ? [!!s.importedSourceSig, s.importedSourceRange] : null; })()")
                check("the source fingerprint is saved with the project", bool(saved) and saved[0], json.dumps(saved))

                # 6. delete guard + edit strip
                r = await ev("(() => { const c = app.cameraShots.find(s => s.cameraId === 'camc'); app.removeCameraShotTrack(c.id); return app.cameraShots.filter(s => s.cameraId === 'camc').length; })()")
                check("the last main-track segment of a camera cannot be deleted", r == 1, str(r))
                imp_dom = await ev("""(() => { const d = document.getElementById('frame').contentDocument; app.renderCameraShotsTracks();
                  const lanes = [...d.querySelectorAll('.shot-timeline-lane')];
                  const il = d.querySelector('.shot-timeline-lane.shot-imp-lane'), ml = lanes[0];
                  return { n: lanes.length, impAfterMain: lanes.indexOf(il) === 1, opacity: il && w.getComputedStyle(il).opacity,
                    thin: il && il.getBoundingClientRect().height < ml.getBoundingClientRect().height * 0.7,
                    badge: il && il.querySelector('.imp-cam-badge')?.textContent }; })()""")
                check("Imp Cam lane: thin, half transparent, right under its camera's lane",
                      imp_dom["n"] == 4 and imp_dom["impAfterMain"] and imp_dom["opacity"] == "0.5" and imp_dom["thin"] and "CamC" in (imp_dom["badge"] or ""),
                      json.dumps(imp_dom, ensure_ascii=False))
                live = await ev("""(async () => {
                  const d = document.getElementById('frame').contentDocument;
                  const b = app.cameraShots.find(s => s.cameraId === 'camb' && !s.isImportedCameraShot);
                  b.start = 10; b.end = 40; app.recomputeCameraShotBindingsForCamera('camb'); app.renderCameraShotsTracks();
                  const bar = d.querySelector(`.shot-track-bar[data-shot-id="${b.id}"]`);
                  const lane = bar.closest('.shot-timeline-lane');
                  const lr = lane.getBoundingClientRect(), br = bar.getBoundingClientRect();
                  const { timeSpan } = app.getShotsTimelineViewRange();
                  const ppf = lr.width / timeSpan;
                  const x0 = br.left + br.width * 0.5, y = br.top + br.height / 2;
                  const opts = (x) => ({ bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, isPrimary: true });
                  const name = bar.querySelector('.track-cam-name');
                  (name || bar).dispatchEvent(new w.PointerEvent('pointerdown', opts(x0)));
                  app.renderCameraShotsTracks();           // a re-render while dragging must not detach the bar
                  const times = [];
                  let lefts = [];
                  for (let k = 1; k <= 30; k++) {
                    w.dispatchEvent(new w.PointerEvent('pointermove', opts(x0 + k * ppf)));
                    const t0 = performance.now();
                    await new Promise(r => w.requestAnimationFrame(() => r()));
                    times.push(performance.now() - t0);
                    const onPage = d.querySelector(`.shot-track-bar[data-shot-id="${b.id}"]`);
                    lefts.push(onPage === bar ? Math.round(onPage.getBoundingClientRect().left - lr.left) : -1);
                  }
                  w.dispatchEvent(new w.PointerEvent('pointerup', opts(x0 + 30 * ppf)));
                  await new Promise(r => setTimeout(r, 50));
                  const t0 = performance.now();
                  for (let k = 0; k < 20; k++) app.renderCameraShotsTracks();
                  const renderMs = (performance.now() - t0) / 20;
                  return { range: [b.start, b.end], monotonic: lefts.every((v, k) => v > 0 && (k === 0 || v >= lefts[k - 1])),
                           lefts: [lefts[0], lefts[29]], maxFrameMs: Math.max(...times), renderMs };
                })()""")
                check("dragging by the camera name moves the bar live (re-render mid-drag keeps it attached)",
                      live["range"] == [40, 70] and live["monotonic"], json.dumps(live))
                # 8. playback bar start / end inputs = the stage time range; an upstream time date wins
                tr = await ev("""(async () => {
                  const d = document.getElementById('frame').contentDocument;
                  const si = d.getElementById('timeline-start-input'), ei = d.getElementById('timeline-end-input');
                  si.value = '10'; si.dispatchEvent(new w.Event('change'));
                  ei.value = '300'; ei.dispatchEvent(new w.Event('change'));
                  const typed = [app.engine.startFrame, app.engine.totalFrames, d.getElementById('timeline-scrubber').max];
                  const ag = await app.executeAgentLiveCommand({ ops: [{ action: 'set_timeline', start_frame: 0, end_frame: 200 }] });
                  const agent = [app.engine.startFrame, app.engine.totalFrames, si.value, ei.value];
                  app.setTimeRangeLock(true);
                  const lk = await app.executeAgentLiveCommand({ ops: [{ action: 'set_timeline', start_frame: 5, end_frame: 50 }] });
                  ei.value = '80'; ei.dispatchEvent(new w.Event('change'));
                  const locked = [app.engine.startFrame, app.engine.totalFrames, si.disabled, !!(lk.applied_ops || [])[0]?.skipped_range];
                  app.setTotalFrames(96, 24, true, 0);  // the upstream time date itself
                  const upstream = [app.engine.startFrame, app.engine.totalFrames];
                  app.setTimeRangeLock(false);
                  const saved = (() => { const j = app.exportSceneJSON(); const x = typeof j === 'string' ? JSON.parse(j) : j; return [x.meta.start, x.meta.end]; })();
                  return { typed, agent, locked, upstream, unlocked: !si.disabled, saved };
                })()""")
                check("playback bar start/end inputs set the stage range (scrubber follows)", tr["typed"] == [10, 300, "300"], json.dumps(tr))
                check("agent set_timeline start_frame/end_frame sets the range and the inputs", tr["agent"] == [0, 200, "0", "200"], json.dumps(tr["agent"]))
                check("an upstream time date wins: inputs read-only, agent range skipped, host range applied",
                      tr["locked"] == [0, 200, True, True] and tr["upstream"] == [0, 96] and tr["unlocked"], json.dumps(tr))
                check("the stage range is saved in the scene meta", tr["saved"] == [0, 96], json.dumps(tr["saved"]))

                # 9. agent shots: easeIn/easeOut false -> no 1.00x Scale; eases only -> "E" badge, not "S"
                ez = await ev("""(async () => {
                  const d = document.getElementById('frame').contentDocument;
                  await app.executeAgentLiveCommand({ ops: [{ action: 'update_shot', name: 'Shot1', camera: 'CamC', start: 0, end: 40, easeIn: false, easeOut: false }] });
                  const c = app.cameraShots.find(s => s.cameraId === 'camc' && !s.isImportedCameraShot);
                  const plain = c.scaleConfig ? JSON.stringify(c.scaleConfig) : null;
                  app.renderCameraShotsTracks();
                  const badge0 = d.querySelector(`.shot-track-bar[data-shot-id="${c.id}"] .scale-badge`)?.textContent || '';
                  await app.executeAgentLiveCommand({ ops: [{ action: 'update_shot', name: 'Shot1', camera: 'CamC', easeIn: true }] });
                  app.renderCameraShotsTracks();
                  const badge1 = d.querySelector(`.shot-track-bar[data-shot-id="${c.id}"] .scale-badge`)?.textContent || '';
                  await app.executeAgentLiveCommand({ ops: [{ action: 'update_shot', name: 'Shot1', camera: 'CamC', easeIn: false, easeOut: false }] });
                  return { plain, badge0, badge1, after: c.scaleConfig ? 'kept' : 'removed' };
                })()""")
                check("agent easeIn/easeOut false: no Scale and no badge; eases only show 'E'; turning them off removes it",
                      ez["plain"] is None and ez["badge0"] == "" and ez["badge1"] == "E" and ez["after"] == "removed", json.dumps(ez))
                # 10. one camera view plays the Shot Edit edit; overlap -> selected track, else the upper track;
                #     several camera views keep their own cameras; prev labels show the real camera name
                cut = await ev("""(async () => {
                  const d = document.getElementById('frame').contentDocument;
                  for (const s of app.cameraShots) if (s.isImportedCameraShot) s.enabled = false;
                  await app.executeAgentLiveCommand({ ops: [
                    { action: 'update_shot', name: 'Shot1', camera: 'GCam', start: 0, end: 30 },
                    { action: 'update_shot', name: 'Late', camera: 'GCam', start: 60, end: 96 },
                    { action: 'update_shot', name: 'Shot1', camera: 'CamB', start: 20, end: 70, enabled: true },
                    { action: 'update_shot', name: 'Shot1', camera: 'CamC', start: 80, end: 96, enabled: true }] });
                  app.selectedCameraShotId = null; app.selectedCameraShotIds = [];
                  sm.viewportLayout = 'single'; sm.paneViews[0] = 'director'; sm.paneCameraIds[0] = 'camc';
                  const shown = (f) => { app.engine.setFrame(f); const p = sm.getPaneRects(800, 450).find(x => x.view === 'director'); return p && p.cameraId; };
                  const out = { f10: shown(10), f25: shown(25), f45: shown(45), f85: shown(85) };
                  const camB = app.cameraShots.find(s => s.cameraId === 'camb' && !s.isImportedCameraShot);
                  const camC = app.cameraShots.find(s => s.cameraId === 'camc' && !s.isImportedCameraShot);
                  app.selectedCameraShotIds = [camB.id]; app.selectedCameraShotId = camB.id;
                  out.f25sel = shown(25);
                  app.selectedCameraShotIds = [camC.id]; app.selectedCameraShotId = camC.id;
                  out.f85sel = shown(85);
                  sm.viewportLayout = 'split-h'; sm.paneViews = ['director', 'director', 'left', 'right']; sm.paneCameraIds = ['gcam', 'camb', null, null];
                  app.engine.setFrame(85);
                  out.multi = sm.getPaneRects(800, 450).filter(x => x.view === 'director').map(x => x.cameraId);
                  // prev on a shot named like an agent's "s01_..." -> labels show the camera name only
                  camB.name = 's01_wide';
                  app.selectedCameraShotIds = [camB.id]; app.selectedCameraShotId = camB.id;
                  app.engine.setFrame(90);
                  app.pushSelectedShotsToViewports();
                  await new Promise(r => setTimeout(r, 100));
                  out.prevFrame = app.engine.currentFrame;
                  out.prevShown = sm.getPaneRects(800, 450).find(x => x.view === 'director')?.cameraId;
                  app.updateCameraPaneAspectBorders(); app.syncViewportLayoutUI?.();
                  out.label = d.getElementById('pane1-aspect-label')?.textContent || '';
                  out.option = [...(d.getElementById('pane1-view-select')?.options || [])].map(o => o.textContent).join('|');
                  return out;
                })()""")
                check("one camera view follows the edit: the camera covering the frame; overlap -> the upper track",
                      [cut["f10"], cut["f25"], cut["f45"], cut["f85"]] == ["gcam", "gcam", "camb", "gcam"], json.dumps(cut))
                check("overlap -> the selected track's camera wins", cut["f25sel"] == "camb" and cut["f85sel"] == "camc", json.dumps(cut))
                check("two camera views keep their own cameras", cut["multi"] == ["gcam", "camb"], json.dumps(cut["multi"]))
                check("prev: playhead into the shot, its camera on screen, label / menu without the 's01_' shot prefix",
                      cut["prevFrame"] == 20 and cut["prevShown"] == "camb" and "s01" not in cut["label"] and "CamB" in cut["label"]
                      and "s01" not in cut["option"], json.dumps({k: cut[k] for k in ("prevFrame", "prevShown", "label", "option")}, ensure_ascii=False))
                tri = await ev("""(async () => {
                  const ids = ['gcam', 'camb', 'camc'].map(c => app.cameraShots.find(s => s.cameraId === c && !s.isImportedCameraShot).id);
                  app.selectedCameraShotIds = [ids[1], ids[0], ids[2]]; app.selectedCameraShotId = ids[2];
                  app.pushSelectedShotsToViewports();
                  await new Promise(r => setTimeout(r, 100));
                  const panes = sm.getPaneRects(1200, 600);
                  return { layout: sm.viewportLayout, n: panes.length, dirs: panes.filter(p => p.view === 'director').map(p => p.cameraId) };
                })()""")
                check("prev with 3 selected track bars -> 3-view layout, one camera view each (selection order)",
                      tri == {"layout": "tri", "n": 3, "dirs": ["camb", "gcam", "camc"]}, json.dumps(tri))
                lint = http("GET", S + "/rt_3d_vp/standalone/info")
                bad = [e for e in cdp.events if e["kind"] == "exception"]
                check("no page exceptions", not bad, json.dumps(bad[:3], ensure_ascii=False)[:400])
                task.cancel()
    finally:
        for p in procs[::-1]:
            p.terminate()
            try:
                p.wait(10)
            except Exception:
                p.kill()
        if not os.environ.get("RTVP_KEEP"):
            shutil.rmtree(tmp, ignore_errors=True)
    fails = RESULTS.count(False)
    print(("ALL PASS" if not fails else f"{fails} FAIL") + f" ({len(RESULTS)} checks)")
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main_async()))
