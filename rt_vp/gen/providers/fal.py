"""fal.ai backend (M4, docs/GENERATION.md): one key (FAL_KEY) for open-weight and closed image / video models.

Queue API (fal docs, 2026-11):
  POST https://queue.fal.run/<endpoint>          Authorization: Key $FAL_KEY      -> {request_id, status_url, response_url}
  GET  <status_url>                              status IN_QUEUE | IN_PROGRESS | COMPLETED (a failed request is also
                                                 COMPLETED: check `error`)
  GET  <response_url>                            model output ({"images": [{"url"}]} / {"video": {"url"}})
  status_url / response_url are used exactly as returned (they drop the endpoint sub-path, e.g. .../o3/standard/...).
Local input images are uploaded to fal storage first (what fal-client 1.0.3 does for its "fal" repository):
  POST https://rest.fal.ai/storage/upload/initiate?storage_type=gcs {file_name, content_type} -> {upload_url, file_url}
  PUT  <upload_url> <bytes>
  with X-Fal-Object-Lifecycle-Preference {"expiration_duration_seconds": 86400}: uploaded frames expire after a day.
fal bills only successful outputs (5xx and queue time are free); prices below are the model pages' list prices
(2026-11-22) and feed the budget gate — where a page showed two prices, the higher one is used.
Overrides for tests / proxies: FAL_QUEUE_URL, FAL_REST_URL.
"""
import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request

from .. import media
from ..models import ModelInfo, register
from ..task import is_url


class FalError(RuntimeError):
    def __init__(self, msg, maybe_billed=True, provider_ids=None):
        super().__init__(msg)
        self.maybe_billed = maybe_billed
        self.provider_ids = provider_ids or {}


def _queue_base():
    return (os.environ.get("FAL_QUEUE_URL") or "https://queue.fal.run").rstrip("/")


def _rest_base():
    return (os.environ.get("FAL_REST_URL") or "https://rest.fal.ai").rstrip("/")


def _snap(value, allowed):
    """Smallest allowed value >= value (else the largest)."""
    for a in sorted(allowed):
        if a >= value - 1e-6:
            return a
    return max(allowed)


def _res_tier(task, tiers):
    """Pick a resolution tier by the task's short side: tiers = [(max_short_side, name), ...] ascending."""
    short = min(task["width"], task["height"])
    for limit, name in tiers:
        if short <= limit:
            return name
    return tiers[-1][1]


def _aspect(task, choices, default):
    r = task["width"] / task["height"]
    named = {c: int(c.split(":")[0]) / int(c.split(":")[1]) for c in choices if ":" in c}
    if not named:
        return default
    best = min(named, key=lambda c: abs(named[c] - r))
    return best if abs(named[best] - r) < 0.08 else default


def _audio(task):
    return bool((task.get("options") or {}).get("audio", False))  # off by default: RT VP shots carry no sound design


# ---------------------------------------------------------------------------------------------- model adapters
# each: endpoint(task) -> fal endpoint id; build(task, urls) -> input JSON; cost(task) -> USD; output: "image" | "video"
class FalModel(ModelInfo):
    def __init__(self, id, label, modes, endpoint, build, cost, output, license, commercial=None, notes="", rev="1",
                 regions=None):
        super().__init__(id, "fal", modes, "paid", label, license=license, uploads=True, cost=cost, notes=notes,
                         rev=rev, commercial=commercial, regions=regions)
        self.endpoint, self.build, self.output = endpoint, build, output


def _flux_build(t, u):
    o = t.get("options") or {}
    body = {"prompt": t["prompt"], "seed": int(t["seed"]), "num_images": 1, "output_format": "png",
            "enable_safety_checker": True}
    if t["mode"] == "i2i":
        body.update(image_url=u["image"], strength=float(t["strength"]), num_inference_steps=int(o.get("steps", 40)))
    else:
        body.update(image_size={"width": int(t["width"]), "height": int(t["height"])},
                    num_inference_steps=int(o.get("steps", 28)), guidance_scale=float(o.get("guidance", 3.5)))
    return body


def _mp(t):
    return max(1.0, math.ceil(t["width"] * t["height"] / 1e6 * 10) / 10)


def _ltx_duration(t):
    return _snap(t["seconds"], (6, 8, 10))


def _ltx_build(t, u):
    body = {"prompt": t["prompt"] or "cinematic shot", "image_url": u["first_frame"], "duration": _ltx_duration(t),
            "resolution": "1080p", "aspect_ratio": _aspect(t, ("16:9", "9:16"), "auto"),
            "fps": 24 if t["fps"] <= 24 else (25 if t["fps"] <= 25 else (48 if t["fps"] <= 48 else 50)),
            "generate_audio": _audio(t)}
    if u.get("last_frame"):
        body["end_image_url"] = u["last_frame"]
    return body


def _h3_duration(t):
    return int(min(15, max(5, math.ceil(t["seconds"]))))


H3_RES = [(480, "480P"), (768, "768P"), (1440, "2K"), (99999, "4K")]
H3_PRICE = {"480P": 0.05, "768P": 0.06, "2K": 0.13, "4K": 0.16}


def _h3_build(t, u):
    body = {"prompt": t["prompt"] or "cinematic shot", "duration": _h3_duration(t), "resolution": _res_tier(t, H3_RES),
            "seed": int(t["seed"])}
    if u.get("first_frame"):
        body["image_url"] = u["first_frame"]
    if u.get("last_frame"):
        body["end_image_url"] = u["last_frame"]
    return body


WAN_RES = [(480, "480p"), (720, "720p"), (99999, "1080p")]
WAN_PRICE = {"480p": 0.05, "720p": 0.10, "1080p": 0.20}


def _wan_duration(t):
    return int(min(30, max(2, math.ceil(t["seconds"]))))


def _wan_build(t, u):
    body = {"prompt": t["prompt"] or "cinematic shot", "start_image_url": u["first_frame"],
            "resolution": _res_tier(t, WAN_RES), "aspect_ratio": _aspect(t, ("16:9", "4:3", "1:1", "3:4", "9:16"), "adaptive"),
            "duration": _wan_duration(t), "audio": _audio(t), "seed": int(t["seed"])}
    if u.get("last_frame"):
        body["end_image_url"] = u["last_frame"]
    return body


def _kling_duration(t):
    return int(min(15, max(3, math.ceil(t["seconds"]))))


def _kling_build(t, u):
    body = {"prompt": t["prompt"] or "cinematic shot", "image_url": u["first_frame"], "duration": str(_kling_duration(t)),
            "generate_audio": _audio(t)}
    if u.get("last_frame"):
        body["end_image_url"] = u["last_frame"]
    return body


def _veo_duration(t):
    return _snap(t["seconds"], (4, 6, 8))


def _veo_build(t, u):
    return {"prompt": t["prompt"] or "cinematic shot", "first_frame_url": u["first_frame"], "last_frame_url": u["last_frame"],
            "aspect_ratio": _aspect(t, ("16:9", "9:16"), "auto"), "duration": f"{_veo_duration(t)}s",
            "resolution": "720p" if min(t["width"], t["height"]) <= 720 else "1080p", "generate_audio": _audio(t),
            "seed": int(t["seed"])}


def _seed_duration(t):
    return int(min(15, max(4, math.ceil(t["seconds"]))))


def _seed_res(t):
    return "480p" if min(t["width"], t["height"]) <= 480 else ("720p" if min(t["width"], t["height"]) <= 720 else "1080p")


def _seed_build(t, u):
    body = {"prompt": t["prompt"] or "cinematic shot", "image_url": u["first_frame"], "resolution": _seed_res(t),
            "duration": str(_seed_duration(t)), "aspect_ratio": _aspect(t, ("21:9", "16:9", "4:3", "1:1", "3:4", "9:16"), "auto"),
            "generate_audio": _audio(t)}
    if u.get("last_frame"):
        body["end_image_url"] = u["last_frame"]
    return body


MODELS = [
    FalModel("fal:flux-dev", "FLUX.1 [dev] on fal", ("t2i", "i2i"),
             lambda t: "fal-ai/flux/dev/image-to-image" if t["mode"] == "i2i" else "fal-ai/flux/dev",
             _flux_build, lambda t: 0.025 * _mp(t), "image",
             license="FLUX.1 [dev] weights: non-commercial license; using outputs commercially via fal follows fal's terms — check",
             notes="$0.025 per megapixel (i2i price assumed the same). Open weights."),
    FalModel("fal:ltx-2.3", "LTX-2.3 image-to-video on fal (open weights)", ("i2v", "flf2v"),
             lambda t: "fal-ai/ltx-2.3/image-to-video", _ltx_build, lambda t: 0.08 * _ltx_duration(t), "video",
             license="LTX-2.3 (Lightricks), open weights — fal page says Apache-2.0; verify on the model card",
             notes="6/8/10 s at 1080p; $0.06-0.08/s (page shows both; gate uses 0.08). end_image_url = last frame."),
    FalModel("fal:minimax-h3", "MiniMax H3 on fal (hosted open weights)", ("t2v", "i2v", "flf2v"),
             lambda t: "minimax/h3/image-to-video", _h3_build,
             lambda t: H3_PRICE[_res_tier(t, H3_RES)] * _h3_duration(t), "video",
             license="MiniMax H3 open-weights license (hosted by fal)",
             notes="5-15 s, 480P/768P/2K/4K, $0.05-0.16/s. Same family as the local comfyui:minimax-h3-flf2v."),
    FalModel("fal:wan-3.0", "Wan 3.0 image-to-video on fal (API-only)", ("i2v", "flf2v"),
             lambda t: "alibaba/wan-3.0/image-to-video", _wan_build,
             lambda t: WAN_PRICE[_res_tier(t, WAN_RES)] * _wan_duration(t), "video",
             license="Alibaba Wan 3.0 service terms (no weights)", notes="2-30 s, 480p/720p/1080p, $0.05/0.10/0.20 per s."),
    FalModel("fal:kling-o3", "Kling O3 standard image-to-video on fal", ("i2v", "flf2v"),
             lambda t: "fal-ai/kling-video/o3/standard/image-to-video", _kling_build,
             lambda t: (0.112 if _audio(t) else 0.084) * _kling_duration(t), "video",
             license="Kling service terms (closed)", notes="3-15 s, $0.084/s (audio on $0.112/s)."),
    FalModel("fal:veo3.1-flf", "Veo 3.1 first-last-frame on fal", ("flf2v",),
             lambda t: "fal-ai/veo3.1/first-last-frame-to-video", _veo_build,
             lambda t: (0.40 if _audio(t) else 0.20) * _veo_duration(t), "video",
             license="Google Veo service terms (closed)", notes="4/6/8 s, 720p/1080p, $0.20/s (audio on $0.40/s)."),
    FalModel("fal:seedance-2.0", "Seedance 2.0 image-to-video on fal", ("i2v", "flf2v"),
             lambda t: "bytedance/seedance-2.0/image-to-video", _seed_build,
             lambda t: {"480p": 0.3034, "720p": 0.3034, "1080p": 0.682}[_seed_res(t)] * _seed_duration(t), "video",
             license="ByteDance Seedance service terms (closed)",
             notes="4-15 s; $0.3034/s up to 720p, $0.682/s 1080p (gate uses the higher listed 720p price)."),
]
for _m in MODELS:
    register(_m)


# ---------------------------------------------------------------------------------------------- HTTP
def _req(method, url, key=None, body=None, headers=None, timeout=120, raw=False):
    data = body if isinstance(body, (bytes, bytearray)) else (json.dumps(body).encode("utf-8") if body is not None else None)
    h = {"User-Agent": "rtvp-gen/1", "Accept": "application/json"}
    if key:
        h["Authorization"] = f"Key {key}"
    if body is not None and not isinstance(body, (bytes, bytearray)):
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        out = r.read()
    return out if raw else json.loads(out.decode("utf-8") or "{}")


def _http_detail(e):
    try:
        return e.read().decode("utf-8", "replace")[:600]
    except Exception:
        return ""


def upload(path, key):
    """Local file -> fal storage URL (expires after 1 day)."""
    name = os.path.basename(path)
    ctype = "image/png" if name.lower().endswith(".png") else ("image/jpeg" if name.lower().endswith((".jpg", ".jpeg")) else "application/octet-stream")
    life = json.dumps({"expiration_duration_seconds": 86400})
    init = _req("POST", _rest_base() + "/storage/upload/initiate?storage_type=gcs", key,
                {"file_name": name, "content_type": ctype}, headers={"X-Fal-Object-Lifecycle-Preference": life})
    with open(path, "rb") as f:
        data = f.read()
    put = urllib.request.Request(init["upload_url"], data=data, method="PUT", headers={"Content-Type": ctype})
    with urllib.request.urlopen(put, timeout=300):
        pass
    return init["file_url"]


class FalProvider:
    name = "fal"

    def available(self, model, options=None):
        if not os.environ.get("FAL_KEY"):
            return False, "FAL_KEY not set (create a key at fal.ai/dashboard/keys and export it yourself)"
        return True, f"FAL_KEY set, queue {_queue_base()}"

    def generate(self, task, model, out_dir, progress=lambda *a: None):
        key = os.environ.get("FAL_KEY")
        if not key:
            raise FalError(self.available(model)[1], maybe_billed=False)
        o = task.get("options") or {}
        inp = task.get("inputs") or {}
        staged = os.path.join(out_dir, "_inputs")
        os.makedirs(staged, exist_ok=True)
        urls = {}
        try:
            for slot in ("image", "first_frame", "last_frame"):
                v = inp.get(slot)
                if not v:
                    continue
                if is_url(v):
                    urls[slot] = v
                    continue
                p = os.path.join(staged, f"{slot}.png")  # fitted to the task size, like the other backends
                media.load_rgb(v, (task["width"], task["height"])).save(p)
                urls[slot] = upload(p, key)
                progress(f"fal: uploaded {slot}")
        except urllib.error.HTTPError as e:
            raise FalError(f"fal storage upload failed: HTTP {e.code}: {_http_detail(e)}", maybe_billed=False)
        except urllib.error.URLError as e:
            raise FalError(f"fal storage not reachable: {e.reason}", maybe_billed=False)
        endpoint = model.endpoint(task)
        body = model.build(task, urls)
        try:
            sub = _req("POST", f"{_queue_base()}/{endpoint}", key, body)
        except urllib.error.HTTPError as e:
            raise FalError(f"fal submit {endpoint}: HTTP {e.code}: {_http_detail(e)}", maybe_billed=False)
        except urllib.error.URLError as e:
            raise FalError(f"fal not reachable: {e.reason}", maybe_billed=False)
        rid = sub.get("request_id")
        ids = {"request_id": rid, "endpoint": endpoint}
        if not rid or not sub.get("status_url") or not sub.get("response_url"):
            raise FalError(f"fal submit {endpoint}: unexpected response {json.dumps(sub)[:300]}", maybe_billed=False)
        progress(f"fal: queued {endpoint} {rid}")
        deadline = time.time() + float(o.get("timeout", 3600))
        interval = float(o.get("poll_seconds", 3.0))
        last = None
        while True:
            try:
                st = _req("GET", sub["status_url"], key, timeout=60)
            except (urllib.error.HTTPError, urllib.error.URLError) as e:
                st = {"status": f"poll error {getattr(e, 'code', getattr(e, 'reason', ''))}"}
            s = st.get("status")
            if s != last:
                progress(f"fal {rid[:8]}: {s}" + (f" (#{st['queue_position']})" if st.get("queue_position") is not None else ""))
                last = s
            if s == "COMPLETED":
                if st.get("error"):
                    raise FalError(f"fal {endpoint} failed: {st.get('error_type') or ''} {st['error']}", provider_ids=ids)
                break
            if time.time() > deadline:
                raise FalError(f"fal {endpoint} {rid}: no result within {o.get('timeout', 3600)}s (last status {s})",
                               provider_ids=ids)
            time.sleep(interval)
        try:
            res = _req("GET", sub["response_url"], key, timeout=120)
        except urllib.error.HTTPError as e:
            raise FalError(f"fal result {rid}: HTTP {e.code}: {_http_detail(e)}", provider_ids=ids)
        if res.get("detail") and not (res.get("images") or res.get("video")):
            raise FalError(f"fal {endpoint} failed: {json.dumps(res['detail'])[:400]}", provider_ids=ids)
        meta = dict(ids, request=_redact(body), endpoint_output_keys=sorted(res))
        if model.output == "image":
            item = (res.get("images") or [{}])[0]
            if not item.get("url"):
                raise FalError(f"fal {endpoint}: no image url in {json.dumps(res)[:300]}", provider_ids=ids)
            from .openai_compat import _save_fitted  # same handling as other hosted images (fit + keep native)
            outs, note = _save_fitted({"url": item["url"]}, task, out_dir)
            meta["note"] = note
            return {"outputs": outs, "meta": meta}
        vid = (res.get("video") or {}).get("url")
        if not vid:
            raise FalError(f"fal {endpoint}: no video url in {json.dumps(res)[:300]}", provider_ids=ids)
        path = os.path.join(out_dir, "video.mp4")
        with urllib.request.urlopen(urllib.request.Request(vid, headers={"User-Agent": "rtvp-gen/1"}), timeout=600) as r, \
                open(path, "wb") as f:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        rec = {"file": "video.mp4", "kind": "video"}
        pv = media.probe_video(path)
        if pv:
            rec.update({"frames": pv[0], "fps": round(pv[1], 3), "width": pv[2], "height": pv[3]})
        if res.get("seed") is not None:
            meta["seed"] = res["seed"]
        meta["note"] = (f"requested {task['seconds']} s {task['width']}x{task['height']}; "
                        f"sent {json.dumps({k: body[k] for k in ('duration', 'resolution', 'aspect_ratio') if k in body})}")
        return {"outputs": [rec], "meta": meta}


def _redact(body):
    return {k: (v if not (isinstance(v, str) and v.startswith("data:")) else v[:40] + "...") for k, v in body.items()}


PROVIDER = FalProvider()
