"""RT 3D VP Studio kernel — per-shot output folders and a compare page (S3, 0.8.2). Both hosts.

One "shot" is one camera group of 🎬Shots out (a camera and its Shot Edit shots). Every output of that shot, from either
host, lands in one folder so the takes can be compared:

  <output>/rtvp/<project>/<camera>/
      shot.json        the camera's Shot Edit shots (range, prompt) and the project link at the last take
      takes.json       one entry per take: kind, folder, time, settings, project revision, frames / files
      compare.html     self-contained page (relative paths; opens from disk or through the studio)
      standalone/<time>_<quality>/   rtvp.py render / studio "渲染镜头" / MCP rt_render_shot
      comfy/<time>/                  🎬Shots out with "archive" on (one folder per camera group)
      (generations)                  listed in takes.json with paths into the content-addressed cache
                                     <output>/rtvp_gen/... (made from a take of this shot; nothing is copied)

<project> is the linked project file's name (meta.rtvp_project, S1), else the scene / workflow name.
"""
import html
import json
import os
import re
import threading
import time

ROOT = "rtvp"
KINDS = ("standalone", "comfy", "gen")
KIND_LABEL = {"standalone": "独立版出片", "comfy": "ComfyUI Shots out", "gen": "生成"}
_LOCK = threading.Lock()


def safe(s, n=80):
    s = re.sub(r"[^\w.\-]+", "_", str(s or ""), flags=re.UNICODE).strip("._")
    return s[:n] or "untitled"


def project_key(scene, fallback="scene"):
    meta = scene.get("meta") if isinstance(scene, dict) else None
    lk = meta.get("rtvp_project") if isinstance(meta, dict) else None
    if isinstance(lk, dict) and lk.get("file"):
        f = os.path.basename(str(lk["file"]))
        return safe(f[: -len(".rtvp.json")] if f.endswith(".rtvp.json") else f)
    return safe(fallback)


def project_link(scene):
    meta = scene.get("meta") if isinstance(scene, dict) else None
    lk = meta.get("rtvp_project") if isinstance(meta, dict) else None
    return dict(lk) if isinstance(lk, dict) else None


def shots_of_camera(stage, camera):
    shots = stage.get("all_camera_shots") or stage.get("camera_shots") or [] if isinstance(stage, dict) else []
    out = []
    for s in shots:
        if not isinstance(s, dict):
            continue
        cam = s.get("qualifiedCameraName") or s.get("cameraName")
        if camera in (None, "", "All Cameras", "All Cameras (连续合并多机位)") or cam == camera:
            out.append({"id": s.get("id"), "name": s.get("name"), "camera": cam, "start": s.get("start"),
                        "end": s.get("end"), "enabled": s.get("enabled", True),
                        "prompt": s.get("compiledCameraPrompt") or ""})
    return out


def shot_dir(output_dir, project, camera):
    cam = str(camera or "all_cameras")
    # "_edit" (rt_vp/batch.py) keeps its underscore so it can never collide with a camera's folder
    part = ("_" + safe(cam)) if cam.startswith("_") else safe(cam)
    return os.path.join(output_dir, ROOT, safe(project), part)


def new_take_dir(sdir, kind, tag=""):
    assert kind in KINDS, kind
    base = time.strftime("%Y%m%d_%H%M%S") + (f"_{safe(tag, 40)}" if tag else "")
    d = os.path.join(sdir, kind, base)
    i = 2
    while os.path.exists(d):
        d = os.path.join(sdir, kind, f"{base}_{i}")
        i += 1
    return d


def shot_dir_of(path):
    """A take folder (or a file in it) -> its shot folder, if it lives in an archive; else None."""
    p = os.path.abspath(path)
    parts = p.split(os.sep)
    for i in range(len(parts) - 1, 1, -1):
        if parts[i] in KINDS and i >= 3 and parts[i - 3] == ROOT:
            return os.sep.join(parts[:i])
    return None


def _rel(path, sdir):
    return os.path.relpath(path, sdir).replace(os.sep, "/")


def _frames(d):
    try:
        return sorted(f for f in os.listdir(d) if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp")))
    except OSError:
        return []


def describe_render_take(take_dir, sdir):
    """Passes, frames and videos of a render folder (standalone render or archived Shots out)."""
    passes = {}
    for p in sorted(os.listdir(take_dir)) if os.path.isdir(take_dir) else []:
        d = os.path.join(take_dir, p)
        if os.path.isdir(d):
            fr = _frames(d)
            if fr:
                passes[p] = {"dir": _rel(d, sdir), "frames": fr}
    videos = {os.path.splitext(f)[0]: _rel(os.path.join(take_dir, f), sdir)
              for f in sorted(os.listdir(take_dir)) if f.lower().endswith(".mp4")} if os.path.isdir(take_dir) else {}
    return passes, videos


def _load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _dump(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def add_take(sdir, kind, take_dir=None, info=None, shots=None, link=None, files=None):
    """Record a take in takes.json, refresh shot.json and compare.html. `take_dir`: the take folder (render takes);
    `files`: {"image": path, "video": path, ...} for single-file takes (generations). Returns the entry."""
    os.makedirs(sdir, exist_ok=True)
    entry = {"kind": kind, "time": time.strftime("%Y-%m-%d %H:%M:%S"), **(info or {})}
    if link:
        entry["project_revision"] = link.get("revision")
    if take_dir:
        entry["dir"] = _rel(take_dir, sdir)
        passes, videos = describe_render_take(take_dir, sdir)
        entry["passes"], entry["videos"] = passes, videos
        entry["frames"] = max((len(v["frames"]) for v in passes.values()), default=0)
    if files:
        entry["files"] = {k: _rel(v, sdir) for k, v in files.items() if v and os.path.exists(v)}
    with _LOCK:
        takes = _load(os.path.join(sdir, "takes.json"), [])
        takes.append(entry)
        _dump(os.path.join(sdir, "takes.json"), takes)
        sj = _load(os.path.join(sdir, "shot.json"), {})
        if shots is not None:
            sj["shots"] = shots
        if link:
            sj["project_link"] = link
        sj["camera"] = os.path.basename(sdir)
        sj["project"] = os.path.basename(os.path.dirname(sdir))
        sj["updated"] = entry["time"]
        _dump(os.path.join(sdir, "shot.json"), sj)
        write_compare_page(sdir)
    return entry


def list_takes(sdir):
    return _load(os.path.join(sdir, "takes.json"), [])


def list_shots(output_dir, project=None):
    """Archive overview: [{project, camera, dir, takes, last}]"""
    root = os.path.join(output_dir, ROOT)
    out = []
    for p in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        if project and p != safe(project):
            continue
        for c in sorted(os.listdir(os.path.join(root, p))):
            d = os.path.join(root, p, c)
            if os.path.isfile(os.path.join(d, "takes.json")):
                t = list_takes(d)
                out.append({"project": p, "camera": c, "dir": d, "takes": len(t), "last": t[-1]["time"] if t else None})
    return out


# ---------------------------------------------------------------------------------------------- compare page
_PAGE = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>__TITLE__</title>
<style>
:root{--bg:#0e1117;--card:#171b24;--line:#2e3545;--txt:#f0f4f8;--sub:#9ba5b7;--mut:#626d82;--acc:#00d2ff;--acc2:#ff9f1c}
@media (prefers-color-scheme: light){:root:not([data-theme="dark"]){--bg:#f6f7f9;--card:#fff;--line:#d8dde6;--txt:#141821;--sub:#4b5566;--mut:#7c8696;--acc:#0077b6;--acc2:#c2410c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.5 system-ui,"Noto Sans CJK SC",sans-serif}
header{padding:16px;border-bottom:1px solid var(--line)}h1{margin:0;font-size:18px}.sub{color:var(--sub);font-size:13px}
main{padding:16px;display:grid;gap:16px}section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px}
h2{margin:0 0 10px;font-size:15px}.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0}
select,input,button{font:inherit;color:var(--txt);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:4px 8px}
.stage{position:relative;width:100%;max-width:1280px;margin:8px auto 0;background:#000;border-radius:6px;overflow:hidden}
.stage img{display:block;width:100%;height:auto}.stage img.over{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
.bar{position:absolute;top:0;bottom:0;width:2px;background:var(--acc);pointer-events:none}
.side{display:grid;grid-template-columns:1fr 1fr;gap:8px}.side img,.side video{width:100%;display:block;border-radius:6px;background:#000}
.lab{font-size:12px;color:var(--sub);margin-top:4px}.takes{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
.take{border:1px solid var(--line);border-radius:8px;padding:8px}.take img,.take video{width:100%;border-radius:4px;background:#000;display:block}
.badge{display:inline-block;font-size:11px;padding:1px 6px;border-radius:9px;border:1px solid var(--acc);color:var(--acc)}
.badge.comfy{border-color:var(--acc2);color:var(--acc2)}.badge.gen{border-color:#a78bfa;color:#a78bfa}
.kv{font-size:12px;color:var(--sub);word-break:break-all}.empty{color:var(--mut)}
</style></head><body>
<header><h1>__TITLE__</h1><div class="sub" id="shotinfo"></div></header>
<main>
<section><h2>对比</h2>
<div class="row"><label>A</label><select id="a"></select><label>B</label><select id="b"></select>
<label>通道</label><select id="pass"></select><label>方式</label><select id="mode"><option value="wipe">滑块</option><option value="side">并排</option></select></div>
<div class="row"><label>帧</label><input id="frame" type="range" min="0" value="0" style="flex:1;min-width:200px"><span id="fl" class="kv"></span></div>
<div id="view"></div></section>
<section><h2>全部版本</h2><div class="takes" id="takes"></div></section>
</main>
<script>
const DATA = __DATA__;
const $ = (id) => document.getElementById(id);
const KL = {standalone:'独立版', comfy:'ComfyUI', gen:'生成'};
const takes = DATA.takes.map((t, i) => ({...t, i}));
const label = (t) => `${t.i + 1}. ${KL[t.kind] || t.kind} · ${t.time}${t.summary ? ' · ' + t.summary : ''}`;
$('shotinfo').textContent = (DATA.shots || []).map(s => `${s.name || s.id}：${s.start}–${s.end}${s.prompt ? ' · ' + s.prompt.slice(0, 120) : ''}`).join('　') || '';
function frameList(t, pass) { if (t.passes && t.passes[pass]) return t.passes[pass].frames.map(f => t.passes[pass].dir + '/' + f); if (t.files && t.files.image) return [t.files.image]; return []; }
function seqTakes() { return takes.filter(t => (t.passes && Object.keys(t.passes).length) || (t.files && t.files.image)); }
function fill() {
  const seq = seqTakes();
  for (const id of ['a', 'b']) { $(id).innerHTML = seq.map(t => `<option value="${t.i}">${label(t)}</option>`).join(''); }
  if (seq.length > 1) $('b').value = seq[seq.length - 1].i, $('a').value = seq[Math.max(0, seq.length - 2)].i;
  const passes = new Set(); seq.forEach(t => Object.keys(t.passes || {}).forEach(p => passes.add(p)));
  const pl = [...passes]; pl.sort((x, y) => (x === 'shader' ? -1 : y === 'shader' ? 1 : x < y ? -1 : 1));
  $('pass').innerHTML = (pl.length ? pl : ['shader']).map(p => `<option>${p}</option>`).join('');
}
function draw() {
  const ta = takes[+$('a').value], tb = takes[+$('b').value], pass = $('pass').value;
  if (!ta || !tb) { $('view').innerHTML = '<p class="empty">至少要有一个带图像的版本。</p>'; return; }
  const fa = frameList(ta, pass), fb = frameList(tb, pass);
  const n = Math.max(1, Math.max(fa.length, fb.length)); $('frame').max = n - 1;
  const k = Math.min(+$('frame').value, n - 1);
  const pick = (f) => f.length ? f[Math.min(k, f.length - 1)] : '';
  $('fl').textContent = `${k + 1} / ${n}`;
  const A = pick(fa), B = pick(fb);
  if ($('mode').value === 'side') {
    $('view').innerHTML = `<div class="side"><div><img src="${A}"><div class="lab">A：${label(ta)}</div></div><div><img src="${B}"><div class="lab">B：${label(tb)}</div></div></div>`;
  } else {
    $('view').innerHTML = `<div class="stage" id="st"><img src="${B}"><img class="over" id="ai" src="${A}" style="clip-path:inset(0 50% 0 0)"><div class="bar" id="br" style="left:50%"></div></div><div class="lab">左：A ${label(ta)}　右：B ${label(tb)}（在画面上移动鼠标比较）</div>`;
    const st = $('st');
    const move = (x) => { const r = st.getBoundingClientRect(); const p = Math.max(0, Math.min(1, (x - r.left) / r.width)) * 100; $('ai').style.clipPath = `inset(0 ${100 - p}% 0 0)`; $('br').style.left = p + '%'; };
    st.addEventListener('pointermove', (e) => { if (e.buttons || e.pointerType === 'mouse') move(e.clientX); });
  }
}
function cards() {
  $('takes').innerHTML = takes.slice().reverse().map(t => {
    const fr = frameList(t, 'shader'); const vid = (t.files && t.files.video) || (t.videos && (t.videos.shader || Object.values(t.videos)[0]));
    const media = vid ? `<video src="${vid}" controls preload="metadata"></video>` : (fr.length ? `<img src="${fr[0]}" loading="lazy">` : '<div class="empty">（没有预览）</div>');
    const kv = Object.entries(t).filter(([k]) => ['summary','model','renderer','size','frames','project_revision','note'].includes(k)).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
    return `<div class="take"><span class="badge ${t.kind}">${KL[t.kind] || t.kind}</span> <span class="kv">${t.time}</span>${media}<div class="kv">${kv}</div><div class="kv">${t.dir || Object.values(t.files || {})[0] || ''}</div></div>`;
  }).join('') || '<p class="empty">还没有版本。</p>';
}
fill(); cards(); draw();
for (const id of ['a', 'b', 'pass', 'mode', 'frame']) $(id).addEventListener('input', draw);
</script></body></html>
"""


def write_compare_page(sdir):
    shot = _load(os.path.join(sdir, "shot.json"), {})
    data = {"shots": shot.get("shots") or [], "takes": list_takes(sdir)}
    title = f"{os.path.basename(os.path.dirname(sdir))} / {os.path.basename(sdir)} — 镜头对比"
    page = _PAGE.replace("__TITLE__", html.escape(title)).replace(
        "__DATA__", json.dumps(data, ensure_ascii=False).replace("</", "<\\/"))
    with open(os.path.join(sdir, "compare.html"), "w", encoding="utf-8") as f:
        f.write(page)
    return os.path.join(sdir, "compare.html")


# ---------------------------------------------------------------------------------------------- HTTP (both hosts)
SERVED = (ROOT, "rtvp_gen")  # output subfolders the file route may serve (read-only)


def compare_url(output_dir, sdir):
    return "/rt_3d_vp/output/" + os.path.relpath(os.path.join(sdir, "compare.html"), output_dir).replace(os.sep, "/")


def routes(host):
    """GET /rt_3d_vp/archive/shots[?project=], /rt_3d_vp/archive/takes?project=&camera=, and
    /rt_3d_vp/output/<path> — files under <output>/rtvp and <output>/rtvp_gen only (compare pages and their images)."""
    from aiohttp import web

    async def _shots(request):
        out = host.output_dir()
        items = list_shots(out, request.query.get("project") or None)
        for it in items:
            it["compare_url"] = compare_url(out, it["dir"])
        return web.json_response({"status": "ok", "shots": items})

    async def _takes(request):
        out = host.output_dir()
        sdir = shot_dir(out, request.query.get("project") or "", request.query.get("camera") or "")
        if not os.path.isfile(os.path.join(sdir, "takes.json")):
            return web.json_response({"status": "ok", "takes": [], "shot_dir": sdir})
        takes = list_takes(sdir)
        for t in takes:
            if t.get("dir"):
                t["abs_dir"] = os.path.join(sdir, t["dir"])
        return web.json_response({"status": "ok", "shot_dir": sdir, "takes": takes, "compare_url": compare_url(out, sdir),
                                  "shot": _load(os.path.join(sdir, "shot.json"), {})})

    async def _file(request):
        out = os.path.abspath(host.output_dir())
        rel = request.match_info.get("path", "")
        p = os.path.normpath(os.path.join(out, rel))
        top = os.path.relpath(p, out).split(os.sep)[0]
        if os.path.commonpath([out, p]) != out or top not in SERVED or not os.path.isfile(p):
            return web.Response(status=404, text="not found")
        return web.FileResponse(p, headers={"Cache-Control": "no-cache"})

    async def _stitch(request):
        import asyncio
        from . import batch
        if request.content_type != "application/json":
            return web.Response(status=415, text="application/json required")
        d = await request.json()
        if not isinstance(d, dict) or not d.get("project"):
            return web.json_response({"status": "error", "message": "project required"}, status=400)
        try:
            res = await asyncio.get_running_loop().run_in_executor(
                None, lambda: batch.stitch_latest(host.output_dir(), d["project"], d.get("source") or "gen"))
        except (ValueError, RuntimeError) as e:
            return web.json_response({"status": "error", "message": str(e)}, status=400)
        res.pop("entry", None)
        return web.json_response({"status": "ok", **res})

    return [("POST", "/rt_3d_vp/archive/stitch", _stitch),
            ("GET", "/rt_3d_vp/archive/shots", _shots),
            ("GET", "/rt_3d_vp/archive/takes", _takes),
            ("GET", "/rt_3d_vp/output/{path:.*}", _file)]


# ---------------------------------------------------------------------------------------------- ComfyUI Shots out
def archive_shots_out(output_dir, scene, render_groups, seqs, info=None, log=print):
    """Write the decoded Shots out sequences into each camera group's shot folder (comfy/<time>/<pass>/NNNNN.png) and
    record the takes. `seqs`: {sequence index: [HxWx3 float arrays]}; sequences are laid out per group as
    [frame row, pass 1, pass 2, ...] (rt_vp/shots.py build_render_request). Returns [shot dirs]."""
    import numpy as np
    from PIL import Image
    project = project_key(scene, (info or {}).get("workflow") or "comfyui")
    link = project_link(scene)
    done, cursor = [], 0
    for g in render_groups:
        passes = list(g.get("passes") or ["shader"])
        frame_seq, pass_seqs = cursor, list(range(cursor + 1, cursor + 1 + len(passes)))
        cursor += 1 + len(passes)
        cam = g.get("camera") or g.get("shot") or "All Cameras"
        written = {}
        sdir = shot_dir(output_dir, project, cam)
        tdir = None
        for p_name, si in zip(passes, pass_seqs):
            frames = seqs.get(si)
            if not frames or p_name in written:
                continue
            if tdir is None:
                tdir = new_take_dir(sdir, "comfy", (g.get("quality_tag") or ""))
            d = os.path.join(tdir, safe(p_name))
            os.makedirs(d, exist_ok=True)
            for k, arr in enumerate(frames):
                a = np.asarray(arr)
                if a.ndim == 2:
                    a = np.stack([a] * 3, -1)
                img = (np.clip(a[..., :3], 0, 1) * 255.0 + 0.5).astype(np.uint8)
                Image.fromarray(img).save(os.path.join(d, f"{k:05d}.png"))
            written[p_name] = len(frames)
        if tdir is None:
            continue
        q = g.get("quality")
        summary = g.get("quality_tag") or ("custom" if isinstance(q, dict) else (q or "draft"))
        add_take(sdir, "comfy", tdir, info={"summary": summary, "renderer": "comfyui", **(info or {}),
                                            **({"quality": q} if q else {})},
                 shots=shots_of_camera(scene, cam), link=link)
        log(f"[RT 3D VP Studio] Shots out archived {cam}: {', '.join(f'{k} x{v}' for k, v in written.items())} -> {tdir}")
        done.append(sdir)
    return done
