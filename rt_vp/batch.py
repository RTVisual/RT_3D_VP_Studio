"""RT 3D VP Studio kernel — batch render and stitching (0.8.2). Both hosts' tools use it.

Shot Edit already plays the shots one after another, and 🎬Shots out "All Cameras (连续合并多机位)" renders that edit as
one continuous sequence. On top of it:

  render_all    one call renders the whole edit (All Cameras) into the `_edit` shot folder — with edit.json / edit.edl
                (cut list: camera, Shot Edit range, in / out in the edit) — and then every camera on its own into its
                own shot folder (rt_vp/shot_archive.py), so each shot can be generated from separately; `whole` / `each`
                turn either half off (studio 渲染镜头: 时间线 all camera / 每个镜头 each camera). `_edit/edit.json` is
                always the newest cut list, so stitching works after either
  stitch        clips -> one film.mp4 (ffmpeg): every clip scaled / padded to one size, one fps, AAC stereo audio
                (silence where a clip has none), then concatenated in edit order
  stitch_latest the newest generated video (or, with source=standalone, the newest render preview) of every camera of
                the edit, in cut order -> `_edit/<source>/<time>_film/film.mp4` + edit.json, listed on the edit's
                compare page
"""
import json
import os
import shutil
import subprocess
import tempfile

from . import shot_archive as sa

EDIT = "_edit"
ALL_CAMERAS = "All Cameras (连续合并多机位)"


# ---------------------------------------------------------------------------------------------- cut list
def cuts_from_cameras(cameras_json, stage):
    """cameras.json of an All Cameras render -> [{camera_id, camera, shot, src_start, src_end, edit_in, edit_out}]"""
    frames = cameras_json.get("frames") if isinstance(cameras_json, dict) else cameras_json
    names = {}
    for c in (stage.get("cameras") or []) + [o for o in stage.get("objects") or [] if o.get("type") in ("camera", "camera_ref")]:
        if isinstance(c, dict) and c.get("id"):
            names[c["id"]] = c.get("qualifiedName") or c.get("name") or c["id"]
    shots = [s for s in stage.get("all_camera_shots") or stage.get("camera_shots") or [] if isinstance(s, dict)]
    cuts = []
    for i, f in enumerate(frames or []):
        cid = f.get("camera_id")
        if cuts and cuts[-1]["camera_id"] == cid and f.get("frame") == cuts[-1]["src_end"]:
            cuts[-1]["src_end"] += 1
            cuts[-1]["edit_out"] = i + 1
            continue
        sh = next((s for s in shots if s.get("cameraId") == cid and (s.get("start") or 0) <= f.get("frame", 0) < (s.get("end") or 0)), None)
        cuts.append({"camera_id": cid, "camera": names.get(cid, cid), "shot": (sh or {}).get("name"),
                     "shot_id": (sh or {}).get("id"), "src_start": f.get("frame", 0), "src_end": f.get("frame", 0) + 1,
                     "edit_in": i, "edit_out": i + 1})
    return cuts


def _tc(frame, fps):
    fps = max(1, int(round(fps)))
    s, f = divmod(int(frame), fps)
    m, s = divmod(s, 60)
    h, m = divmod(m, 60)
    return f"{h:02d}:{m:02d}:{s:02d}:{f:02d}"


def write_edit_files(take_dir, cuts, fps, title="RTVP EDIT"):
    """edit.json + a CMX3600 EDL (one video event per cut; reel = camera) for editors."""
    with open(os.path.join(take_dir, "edit.json"), "w", encoding="utf-8") as f:
        json.dump({"schema": "rtvp-edit/1", "fps": fps, "cuts": cuts}, f, ensure_ascii=False, indent=1)
    lines = [f"TITLE: {title}", "FCM: NON-DROP FRAME", ""]
    for n, c in enumerate(cuts, 1):
        reel = sa.safe(c["camera"], 8).upper()
        lines.append(f"{n:03d}  {reel:<8} V     C        {_tc(c['src_start'], fps)} {_tc(c['src_end'], fps)} "
                     f"{_tc(c['edit_in'], fps)} {_tc(c['edit_out'], fps)}")
        lines.append(f"* FROM CLIP NAME: {c['camera']}" + (f" / {c['shot']}" if c.get("shot") else ""))
    with open(os.path.join(take_dir, "edit.edl"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


# ---------------------------------------------------------------------------------------------- batch render
def render_all(server, scene, name="scene", passes=None, width=None, quality=None, log=print, each=True, whole=True):
    """Render the edit (All Cameras) and then every camera of it. `server`: StandaloneServer (render_to_files).
    -> {"edit": manifest | None, "cuts": [...], "shots": [manifest, ...]}"""
    from .render_request import prepare_stage_output
    from .shots import camera_names
    project = sa.project_key(scene, name)
    edit_dir = sa.shot_dir(server.host.output_dir(), project, EDIT)
    stage = prepare_stage_output(scene)

    def cameras_json(man):
        with open(os.path.join(man["out_dir"], "cameras.json"), encoding="utf-8") as f:
            return json.load(f)["frames"]

    def render_each(cams):
        out = []
        for cam in cams:
            log(f"[rtvp] batch: camera {cam}")
            out.append(server.render_to_files(scene, shot=cam, passes=passes, width=width, quality=quality, name=name, log=log))
        return out

    def write_cuts(folder, man, cuts):
        fps = man.get("fps") or (scene.get("meta") or {}).get("fps") or 24
        write_edit_files(folder, cuts, fps, title=f"{project} EDIT")

    if not whole:
        shots = render_each(camera_names(stage))
        if not shots:
            raise ValueError("场景里没有相机，没有镜头可以渲染")
        # the edit plays the cameras one after another, so their frames in a row are the edit's frames
        cuts = cuts_from_cameras([f for m in shots for f in cameras_json(m)], stage)
        os.makedirs(edit_dir, exist_ok=True)
        write_cuts(edit_dir, shots[0], cuts)
        return {"edit": None, "cuts": cuts, "shots": shots}
    qtag = quality if isinstance(quality, str) else ("custom" if quality else "draft")
    out = sa.new_take_dir(edit_dir, "standalone", qtag)
    log(f"[rtvp] batch: the whole edit (All Cameras) -> {out}")
    man = server.render_to_files(scene, shot=ALL_CAMERAS, passes=passes, width=width, quality=quality, out=out,
                                 name=name, log=log, archive=False)
    cuts = cuts_from_cameras(cameras_json(man), stage)
    write_cuts(out, man, cuts)
    write_cuts(edit_dir, man, cuts)
    sa.add_take(edit_dir, "standalone", out, info={"summary": f"全片 · {len(cuts)} 个镜头 · {qtag}", "cuts": len(cuts),
                                                   "renderer": man.get("renderer")},
                shots=sa.shots_of_camera(stage, None), link=sa.project_link(scene))
    man["archive"] = {"shot_dir": edit_dir, "compare_url": sa.compare_url(server.host.output_dir(), edit_dir)}
    return {"edit": man, "cuts": cuts, "shots": render_each(dict.fromkeys(c["camera"] for c in cuts)) if each else []}


# ---------------------------------------------------------------------------------------------- stitching
def _probe(path):
    try:
        from .platform_util import find_ffprobe
        r = subprocess.run([find_ffprobe() or "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate:format=duration",
                            "-of", "json", path], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        d = json.loads(r.stdout or "{}")
    except Exception:
        return {}
    v = next((s for s in d.get("streams", []) if s.get("codec_type") == "video"), {})
    num, _, den = str(v.get("r_frame_rate") or "24/1").partition("/")
    return {"w": v.get("width"), "h": v.get("height"), "fps": float(num) / float(den or 1) if float(den or 1) else 24.0,
            "audio": any(s.get("codec_type") == "audio" for s in d.get("streams", [])),
            "duration": float((d.get("format") or {}).get("duration") or 0)}


def stitch(clips, out_path, width=None, height=None, fps=None, log=print):
    """Concatenate video clips (in order) into one MP4. Size / fps default to the first clip's."""
    from .platform_util import find_ffmpeg, find_ffprobe
    ff = find_ffmpeg()
    if not ff or not find_ffprobe():
        raise RuntimeError("ffmpeg / ffprobe not found")
    if not clips:
        raise ValueError("no clips to stitch")
    infos = [_probe(c) for c in clips]
    w = int(width or infos[0].get("w") or 1280)
    h = int(height or infos[0].get("h") or 720)
    w, h = w - w % 2, h - h % 2
    r = fps or round(infos[0].get("fps") or 24, 3)
    tmp = tempfile.mkdtemp(prefix="rtvp_stitch_")
    try:
        parts = []
        for i, (c, inf) in enumerate(zip(clips, infos)):
            p = os.path.join(tmp, f"{i:03d}.mp4")
            cmd = [ff, "-y", "-loglevel", "error", "-i", c]
            if not inf.get("audio"):
                cmd += ["-f", "lavfi", "-t", f"{max(inf.get('duration') or 0.04, 0.04):.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
            cmd += ["-vf", f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={r},setsar=1",
                    "-map", "0:v:0", "-map", "0:a:0" if inf.get("audio") else "1:a:0",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-c:a", "aac", "-ar", "48000", "-ac", "2",
                    "-shortest", p]
            rr = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
            if rr.returncode != 0:
                raise RuntimeError(f"ffmpeg failed on {os.path.basename(c)}: {rr.stderr.strip()[:300]}")
            parts.append(p)
        lst = os.path.join(tmp, "list.txt")
        with open(lst, "w", encoding="utf-8") as f:
            f.writelines(f"file '{p}'\n" for p in parts)
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        rr = subprocess.run([ff, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy",
                             "-movflags", "+faststart", out_path], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
        if rr.returncode != 0:
            raise RuntimeError(f"ffmpeg concat failed: {rr.stderr.strip()[:300]}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    log(f"[rtvp] stitched {len(clips)} clips -> {out_path}")
    return {"file": out_path, "width": w, "height": h, "fps": r, "duration": _probe(out_path).get("duration")}


def _latest_edit_cuts(edit_dir):
    # `_edit/edit.json` first; projects rendered before it existed have the cut list in their edit takes only
    for t in [{"kind": "standalone", "dir": "."}] + sa.list_takes(edit_dir)[::-1]:
        if t.get("kind") == "standalone" and t.get("dir"):
            p = os.path.join(edit_dir, t["dir"], "edit.json")
            if os.path.isfile(p):
                with open(p, encoding="utf-8") as f:
                    d = json.load(f)
                if d.get("schema") == "rtvp-edit/1" and d.get("cuts"):  # not a stitched film's clip list
                    return d["cuts"]
    return []


def latest_clip(shot_dir, source="gen"):
    """Newest video of a shot folder: a generation (source=gen) or a render preview MP4 (source=standalone|comfy)."""
    for t in reversed(sa.list_takes(shot_dir)):
        if source == "gen" and t.get("kind") == "gen" and (t.get("files") or {}).get("video"):
            return os.path.normpath(os.path.join(shot_dir, t["files"]["video"])), t
        if source != "gen" and t.get("kind") == source and (t.get("videos") or {}).get("shader"):
            return os.path.normpath(os.path.join(shot_dir, t["videos"]["shader"])), t
    return None, None


def stitch_latest(output_dir, project, source="gen", log=print):
    """The newest `source` clip of every camera, in the order of the latest edit's cuts -> the `_edit` shot folder."""
    project = sa.safe(project)
    edit_dir = sa.shot_dir(output_dir, project, EDIT)
    cuts = _latest_edit_cuts(edit_dir)
    if not cuts:
        raise ValueError("no edit yet: render all shots first (rtvp render --all, or 渲染镜头 -> 时间线 all camera)")
    clips, used, missing = [], [], []
    for cam in dict.fromkeys(c["camera"] for c in cuts):
        clip, take = latest_clip(sa.shot_dir(output_dir, project, cam), source)
        if clip and os.path.isfile(clip):
            clips.append(clip)
            used.append({"camera": cam, "clip": clip, "take_time": take.get("time"), "summary": take.get("summary")})
        else:
            missing.append(cam)
    if not clips:
        raise ValueError(f"no {source} video in any shot of {project} (missing: {', '.join(missing)})")
    tdir = sa.new_take_dir(edit_dir, "gen" if source == "gen" else "standalone", "film")
    res = stitch(clips, os.path.join(tdir, "film.mp4"), log=log)
    with open(os.path.join(tdir, "edit.json"), "w", encoding="utf-8") as f:
        json.dump({"schema": "rtvp-film/1", "source": source, "clips": used, "missing": missing, **res}, f, ensure_ascii=False, indent=1)
    entry = sa.add_take(edit_dir, "gen" if source == "gen" else "standalone", tdir,
                        info={"summary": f"成片 · {len(used)} 个镜头" + (f" · 缺 {len(missing)} 个" if missing else ""),
                              "clips": [u["camera"] for u in used], **({"missing": missing} if missing else {})})
    return {**res, "take_dir": tdir, "clips": used, "missing": missing, "entry": entry,
            "compare_url": sa.compare_url(output_dir, edit_dir)}
