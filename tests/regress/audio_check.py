#!/usr/bin/env python3
"""Stage audio (0.8.7): audio_tracks (set_audio) -> 🏛️3D Stage audio_out.

  mix      stage_audio: a track lands at its stage frame, the output is the stage's frame range, a track that began
           before the range is cut, no tracks = silence of the stage's length
  set      set_audio in a studio: the saved project keeps audio_tracks, the file is under input/
  play     the editor plays the track with the timeline: play starts it at the frame shown, a seek restarts it
           there, pause stops it (web/js/audio_tracks.js)
  node     ComfyUI's RT3DStage node (with ComfyUI's folder_paths): three outputs, audio_out = the track

    /usr/bin/python3.12 custom_nodes/RT_3D_VP_Studio/tests/regress/audio_check.py   (venv site-packages on PYTHONPATH)
"""
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
COMFY = os.path.abspath(os.path.join(PLUGIN, "..", ".."))
sys.path.insert(0, PLUGIN)
sys.path.insert(0, HERE)
RESULTS = []
SR = 48000

def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def write_tone(path, seconds, sr=SR):
    t = np.arange(int(seconds * sr)) / sr
    pcm = (np.sin(2 * np.pi * 440 * t) * 0.5 * 32767).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def loud(a):
    return float(np.abs(a).max()) if a.size else 0.0


async def studio_session(data, fn):
    """A standalone studio on `data` driven over CDP by a headless Chrome; fn(cdp, base_url, project)."""
    from aiohttp import ClientSession
    from u2_editor_check import CDP
    from rt3dvp.rt_vp import standalone as sa
    from rt3dvp.rt_vp.project import ProjectStore
    from rt3dvp.rt_vp import headless as hl
    host = sa.StandaloneHost(data_root=data)
    project = ProjectStore(host.projects_dir())
    project.new("audio_check")
    project.save()
    srv = sa.StandaloneServer(host, project=project).start()
    port = sa._free_port()
    profile = tempfile.mkdtemp(prefix="rtvp_audio_chrome_")
    proc = subprocess.Popen([hl.find_chrome(), "--headless=new", "--no-first-run", "--disable-extensions", "--mute-audio",
                             "--window-size=1600,900", f"--user-data-dir={profile}", f"--remote-debugging-port={port}"]
                            + hl._gl_flags("gpu") + [srv.base_url + "/studio"], stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, env=hl._gl_env("gpu"))
    try:
        async with ClientSession() as http:
            target = None
            for _ in range(150):
                try:
                    async with http.get(f"http://127.0.0.1:{port}/json") as r:
                        target = next((t for t in await r.json() if t.get("type") == "page" and "/studio" in t.get("url", "")), None)
                    if target:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            async with http.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                cdp = CDP(http, ws)
                rt = asyncio.create_task(cdp.reader())
                await cdp.send("Runtime.enable")
                await fn(cdp, srv.base_url, project)
                rt.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        srv.stop()
        shutil.rmtree(profile, ignore_errors=True)


async def ready(cdp, n=120):
    for _ in range(n):
        if await cdp.ev("!!(app && app.isReadyForSync)") is True:
            return True
        await asyncio.sleep(0.5)
    return False


def main():
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp.stage import stage_audio
    work = tempfile.mkdtemp(prefix="rtvp_audio_")
    try:
        # ---- mix
        tone = os.path.join(work, "tone.wav")
        write_tone(tone, 1.0)
        td = {"start": 0, "end": 48, "fps": 24}
        a = stage_audio({"time_data": td, "audio_tracks": [{"file": tone, "start": 24}]})
        w = a["waveform"].numpy()[0]
        check("mix: shape (1, 2, stage length) at 48 kHz", a["sample_rate"] == SR and w.shape == (2, 2 * SR), str(w.shape))
        check("mix: silent before the track's frame, tone from it", loud(w[:, :SR - 10]) < 1e-4 and loud(w[:, SR + 10:]) > 0.4,
              f"{loud(w[:, :SR - 10]):.4f} / {loud(w[:, SR + 10:]):.3f}")
        a = stage_audio({"time_data": {"start": 12, "end": 48, "fps": 24}, "audio_tracks": [{"file": tone, "start": 0}]})
        w = a["waveform"].numpy()[0]
        check("mix: range starting inside the track cuts its head", w.shape[1] == int(1.5 * SR)
              and loud(w[:, :SR // 2 - 10]) > 0.4 and loud(w[:, SR // 2 + 10:]) < 1e-4)
        a = stage_audio({"time_data": td, "audio_tracks": [{"file": os.path.join(work, "missing.wav")}]}, log=lambda m: None)
        check("mix: no / missing tracks = silence of the stage's length", a["waveform"].shape == (1, 2, 2 * SR)
              and loud(a["waveform"].numpy()) == 0)

        # ---- set_audio in a studio, saved project keeps audio_tracks
        from u2_editor_check import post
        data = os.path.join(work, "data")
        os.makedirs(os.path.join(data, "input", "audio"), exist_ok=True)
        # 4 s of silence with the tone at 0.5–1.5 s, stereo
        t = np.arange(4 * SR) / SR
        mono = np.where((t >= 0.5) & (t < 1.5), np.sin(2 * np.pi * 440 * t) * 0.5, 0.0)
        with wave.open(os.path.join(data, "input", "audio", "tone.wav"), "wb") as wf:
            wf.setnchannels(2), wf.setsampwidth(2), wf.setframerate(SR)
            wf.writeframes((np.repeat(mono[:, None], 2, 1) * 32767).astype(np.int16).tobytes())
        state = {}

        async def flow(cdp, base, project):
            from u2_editor_check import JS_PREFIX
            loop = asyncio.get_running_loop()
            await ready(cdp)
            await asyncio.sleep(1.0)
            state["set"] = await loop.run_in_executor(None, lambda: post(base, "/rt_3d_vp/live_command", {
                "action": "set_audio", "tracks": [{"name": "tone", "file": "audio/tone.wav", "start": 0}]}))
            await asyncio.sleep(4.0)
            await ready(cdp)
            await asyncio.sleep(2.0)
            await loop.run_in_executor(None, lambda: post(base, "/rt_3d_vp/standalone/project/save", {"name": "audio_check"}))

            async def gesture(js):  # a click: browsers start audio only from a user gesture
                await cdp.send("Runtime.evaluate", {"expression": "(async () => { " + JS_PREFIX + js + " })()",
                                                    "awaitPromise": True, "userGesture": True})
            probe = "({playing: app.engine.isPlaying, fps: app.engine.fps, ctx: app._trackAudio?.ctx?.state, " \
                    "sources: app._trackAudio?.sources.length || 0, started: app._trackAudio?.started || []})"
            await gesture("app.engine.setFrame(0); app.togglePlayback();")
            await asyncio.sleep(1.5)
            state["play"] = await cdp.ev(probe)
            await gesture("app.engine.setFrame(48); app.notifyParentPlaybackState(true, 48, false, true);")
            await asyncio.sleep(1.0)
            state["seek"] = await cdp.ev(probe)
            await gesture("app.togglePlayback();")
            await asyncio.sleep(0.5)
            state["pause"] = await cdp.ev(probe)

        asyncio.run(studio_session(data, flow))
        check("set: set_audio applied", (state.get("set") or {}).get("status") in ("ok", "success"),
              json.dumps(state.get("set"), ensure_ascii=False)[:300])
        proj = json.load(open(os.path.join(data, "user", "rtvp_projects", "audio_check.rtvp.json"), encoding="utf-8"))
        scene = proj.get("scene", proj)
        tracks = scene.get("audio_tracks") or []
        rel = tracks[0]["file"] if tracks else ""
        check("set: saved project has the audio track from frame 0, file under input/",
              len(tracks) == 1 and tracks[0].get("start") == 0 and os.path.isfile(os.path.join(data, "input", *rel.split("/"))),
              json.dumps(tracks, ensure_ascii=False))

        pl, sk, pa = state.get("play") or {}, state.get("seek") or {}, state.get("pause") or {}
        check("play: the track starts with the timeline (context running, one source, from ~frame 0)",
              pl.get("playing") and pl.get("ctx") == "running" and pl.get("sources") == 1
              and (pl.get("started") or [{}])[0].get("offset", 9) < 0.5, json.dumps(pl))
        want = 48 / float(sk.get("fps") or 24)
        check("play: a seek restarts it at the new frame", sk.get("sources") == 1
              and abs((sk.get("started") or [{}])[0].get("offset", -9) - want) < 0.5, f"{json.dumps(sk)} want ~{want:.2f}s")
        check("play: pause stops it", not pa.get("playing") and pa.get("sources") == 0, json.dumps(pa))

        # ---- ComfyUI node: RT3DStage with folder_paths resolving input/
        sys.path.insert(0, COMFY)
        import folder_paths
        folder_paths.set_input_directory(os.path.join(data, "input"))
        import rt3dvp.rt_vp.stage as st
        st.folder_paths = folder_paths
        from rt3dvp.nodes import RT3DStageNode
        out = RT3DStageNode().build_stage(scene_json=json.dumps(scene), unique_id="audio_check")
        au = out[2] if len(out) == 3 else {}
        n = int(round((scene["meta"]["end_frame"] - scene["meta"]["start_frame"]) / scene["meta"]["fps"] * SR))
        w = au["waveform"].numpy()[0] if au else np.zeros((2, 0))
        check("node: RT3DStage returns (time date, stage_out, audio_out)", RT3DStageNode.RETURN_NAMES[2] == "audio_out" and len(out) == 3)
        check("node: audio_out = the track over the stage range (tone at 0.5 s)",
              w.shape == (2, n) and loud(w[:, :SR // 2 - 100]) < 1e-3 and loud(w[:, SR // 2 + 100:SR]) > 0.3,
              f"shape {w.shape} want (2, {n})")
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} passed")
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
