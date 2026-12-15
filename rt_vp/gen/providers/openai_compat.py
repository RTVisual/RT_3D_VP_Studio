"""OpenAI-compatible hosted backends (docs/GENERATION.md).

Two dialects:
  agnes   Agnes AI (https://apihub.agnes-ai.com/v1). Key: AGNES_API_KEY (base: AGNES_BASE_URL).
          image  agnes-image-2.1-flash   POST /images/generations  {model, prompt, size: 1K|2K|3K|4K, ratio,
                                          extra_body: {response_format, image: [data URI | https URL]}}
          video  agnes-video-2.5         POST /videos {model, prompt, mode: text|keyframe, seconds: "4".."12",
                                          size: 720P|1080P, aspect_ratio, seed, n: 1, first_frame, last_frame}
                                          -> poll GET <host>/agnesapi?video_id=..&model_name=.. until completed, `url`
          Keyframe images must be PUBLIC URLs (the API has no upload endpoint) — local frames are refused with an
          explanation instead of being re-hosted somewhere.
          (agnes-video-v2.0 was retired on 2026-09-25.)
  openai  any OpenAI-images-compatible server: RTVP_COMPAT_BASE_URL, RTVP_COMPAT_API_KEY, RTVP_COMPAT_IMAGE_MODEL
          POST /images/generations {model, prompt, size: "WxH", n: 1, response_format: b64_json}  (t2i only)

Network access uses urllib only. Prices are list prices (USD) for the budget gate; check the provider's page.
"""
import base64
import json
import mimetypes
import os
import time
import urllib.error
import urllib.parse
import urllib.request

from ..models import ModelInfo, register
from ..task import is_url

AGNES_BASE = "https://apihub.agnes-ai.com/v1"
AGNES_IMAGE_PRICE = {"1K": 0.010, "2K": 0.018, "3K": 0.021, "4K": 0.024}
AGNES_VIDEO_PRICE = {"720P": 0.025, "1080P": 0.040}
AGNES_RATIOS = ("21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "2:3", "3:2")
AGNES_VIDEO_RATIOS = ("21:9", "16:9", "4:3", "1:1", "3:4", "9:16")


def _ratio(w, h, choices):
    r = w / h
    return min(choices, key=lambda s: abs(r - (int(s.split(":")[0]) / int(s.split(":")[1]))))


def _image_tier(w, h):
    m = max(w, h)
    return "1K" if m <= 1280 else ("2K" if m <= 2304 else ("3K" if m <= 3328 else "4K"))


def _video_size(task):
    return "1080P" if min(task["width"], task["height"]) > 720 else "720P"


def _video_seconds(task):
    return int(min(12, max(4, round(task["seconds"]))))


register(ModelInfo(
    "agnes:agnes-image-2.1-flash", "agnes", ("t2i", "i2i"), "free_hosted", "Agnes Image 2.1 Flash (hosted)",
    license="Agnes AI service terms (hosted; no weights)", uploads=True, commercial=None,
    cost=lambda t: AGNES_IMAGE_PRICE[_image_tier(t["width"], t["height"])], rev="2-fitted",
    notes="Trial: 'currently free' per Agnes docs (2026-11); the budget gate still uses the list price. "
          "Inputs are sent to Agnes as data URIs. Output size follows the tier + ratio (1K 16:9 = 1312x736, RGBA); "
          "image.png is fitted to the requested size, the original is kept as image_native.png."))
register(ModelInfo(
    "agnes:agnes-video-2.5", "agnes", ("t2v", "i2v", "flf2v"), "paid", "Agnes Video 2.5 (hosted)",
    license="Agnes AI service terms (hosted; no weights)", uploads=True, commercial=None,
    cost=lambda t: AGNES_VIDEO_PRICE[_video_size(t)] * _video_seconds(t),
    url_inputs_only=("first_frame", "last_frame"),
    notes="4-12 s, 720P/1080P; first/last frames must be public https URLs (no upload endpoint)."))
register(ModelInfo(
    "openai:image", "openai", ("t2i",), "paid", "OpenAI-compatible image endpoint (RTVP_COMPAT_*)",
    license="depends on the configured service", uploads=True, commercial=None,
    cost=lambda t: float(os.environ.get("RTVP_COMPAT_IMAGE_PRICE", "0.04")), rev="2-fitted",
    notes="Generic /images/generations. Set RTVP_COMPAT_BASE_URL, RTVP_COMPAT_API_KEY, RTVP_COMPAT_IMAGE_MODEL "
          "(and RTVP_COMPAT_IMAGE_PRICE for the budget gate)."))


class ApiError(RuntimeError):
    pass


def _http(method, url, key, body=None, timeout=360):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": "rtvp-gen/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:600]
        raise ApiError(f"{method} {urllib.parse.urlsplit(url).path}: HTTP {e.code}: {detail}")
    except urllib.error.URLError as e:
        raise ApiError(f"{method} {url}: {e.reason}")
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        raise ApiError(f"{method} {url}: not JSON: {raw[:200]!r}")


def _download(url, path, timeout=600):
    req = urllib.request.Request(url, headers={"User-Agent": "rtvp-gen/1"})
    with urllib.request.urlopen(req, timeout=timeout) as r, open(path, "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    return path


def _data_uri(path):
    mime = mimetypes.guess_type(path)[0] or "image/png"
    with open(path, "rb") as f:
        return f"data:{mime};base64," + base64.b64encode(f.read()).decode("ascii")


def _save_image_item(item, path):
    if item.get("b64_json"):
        with open(path, "wb") as f:
            f.write(base64.b64decode(item["b64_json"]))
    elif item.get("url"):
        _download(item["url"], path)
    else:
        raise ApiError(f"response item has neither b64_json nor url: {list(item)}")


def _save_fitted(item, task, out_dir):
    """Hosted services pick their own pixel size (Agnes: size tier + aspect ratio, e.g. 1312x736 for 1K 16:9) and
    may return RGBA. Keep that file as image_native.<ext>; image.png is RGB at the task's size (scale to cover +
    centre crop), so it lines up with RT VP renders and other backends."""
    from PIL import Image
    from .. import media
    tmp = os.path.join(out_dir, "_native")
    _save_image_item(item, tmp)
    with Image.open(tmp) as im:
        fmt = (im.format or "PNG").lower()
        native = {"width": im.width, "height": im.height, "mode": im.mode}
        rgb = im.convert("RGBA") if im.mode in ("RGBA", "LA", "P") else im.convert("RGB")
        if rgb.mode == "RGBA":  # composite on black instead of dropping alpha (no fringes from premultiplied edges)
            bg = Image.new("RGB", rgb.size, (0, 0, 0))
            bg.paste(rgb, mask=rgb.split()[3])
            rgb = bg
        size = (task["width"], task["height"])
        fitted = media.fit_cover(rgb, size) if rgb.size != size else rgb
        fitted.save(os.path.join(out_dir, "image.png"))
    native_name = "image_native." + ("jpg" if fmt in ("jpeg", "jpg") else ("webp" if fmt == "webp" else "png"))
    os.replace(tmp, os.path.join(out_dir, native_name))
    outs = [{"file": "image.png", "kind": "image", "width": size[0], "height": size[1]},
            {"file": native_name, "kind": "image_native", **native}]
    note = None if (native["width"], native["height"]) == size and native["mode"] == "RGB" else \
        f"service returned {native['width']}x{native['height']} {native['mode']}; image.png is fitted to {size[0]}x{size[1]} RGB"
    return outs, note


class OpenAICompatProvider:
    def __init__(self, dialect):
        self.name = dialect

    def _cfg(self, options):
        o = options or {}
        if self.name == "agnes":
            return (o.get("base_url") or os.environ.get("AGNES_BASE_URL") or AGNES_BASE).rstrip("/"), os.environ.get("AGNES_API_KEY")
        return (o.get("base_url") or os.environ.get("RTVP_COMPAT_BASE_URL") or "").rstrip("/"), os.environ.get("RTVP_COMPAT_API_KEY")

    def available(self, model, options=None):
        base, key = self._cfg(options)
        env = "AGNES_API_KEY" if self.name == "agnes" else "RTVP_COMPAT_API_KEY"
        if not base:
            return False, "RTVP_COMPAT_BASE_URL not set"
        if not key:
            return False, f"{env} not set (register with the service yourself and export the key)"
        return True, f"{env} set, base {base}"

    def generate(self, task, model, out_dir, progress=lambda *a: None):
        base, key = self._cfg(task.get("options"))
        if not key:
            raise ApiError(self.available(model, task.get("options"))[1])
        if self.name == "openai":
            return self._openai_image(task, base, key, out_dir)
        if task["kind"] == "image":
            return self._agnes_image(task, model, base, key, out_dir)
        return self._agnes_video(task, model, base, key, out_dir, progress)

    # ------------------------------------------------------------------ dialects
    def _openai_image(self, task, base, key, out_dir):
        name = (task.get("options") or {}).get("remote_model") or os.environ.get("RTVP_COMPAT_IMAGE_MODEL") or "gpt-image-1"
        body = {"model": name, "prompt": task["prompt"], "size": f"{task['width']}x{task['height']}", "n": 1,
                "response_format": "b64_json"}
        res = _http("POST", base + "/images/generations", key, body)
        outs, note = _save_fitted((res.get("data") or [{}])[0], task, out_dir)
        return {"outputs": outs, "meta": {"remote_model": name, "request": _redact(body), "note": note}}

    def _agnes_image(self, task, model, base, key, out_dir):
        name = model.id.split(":", 1)[1]
        body = {"model": name, "prompt": task["prompt"], "size": _image_tier(task["width"], task["height"]),
                "ratio": _ratio(task["width"], task["height"], AGNES_RATIOS),
                "extra_body": {"response_format": "b64_json"}}
        imgs = []
        inp = task.get("inputs") or {}
        for v in ([inp["image"]] if inp.get("image") else []) + list(inp.get("references") or []):
            imgs.append(v if is_url(v) else _data_uri(v))
        if imgs:
            body["extra_body"]["image"] = imgs
        res = _http("POST", base + "/images/generations", key, body)
        item = (res.get("data") or [{}])[0]
        outs, note = _save_fitted(item, task, out_dir)
        return {"outputs": outs,
                "meta": {"remote_model": name, "revised_prompt": item.get("revised_prompt"), "request": _redact(body),
                         "note": note}}

    def _agnes_video(self, task, model, base, key, out_dir, progress):
        name = model.id.split(":", 1)[1]
        inp = task.get("inputs") or {}
        body = {"model": name, "prompt": task["prompt"] or "cinematic shot", "seconds": str(_video_seconds(task)),
                "size": _video_size(task), "aspect_ratio": _ratio(task["width"], task["height"], AGNES_VIDEO_RATIOS),
                "seed": int(task["seed"]) % (2 ** 31), "n": 1, "mode": "text"}
        if task["mode"] in ("i2v", "flf2v"):
            body["mode"] = "keyframe"
            for slot in ("first_frame", "last_frame"):
                if inp.get(slot):
                    if not is_url(inp[slot]):
                        raise ApiError(f"Agnes video needs inputs.{slot} as a public https URL (it has no upload endpoint); "
                                       f"got a local file. Host the frame yourself, or use comfyui:minimax-h3-flf2v locally.")
                    body[slot] = inp[slot]
        created = _http("POST", base + "/videos", key, body)
        vid = created.get("video_id") or created.get("id") or created.get("task_id")
        if not vid:
            raise ApiError(f"no video_id in response: {json.dumps(created)[:300]}")
        root = base[:-3] if base.endswith("/v1") else base
        poll = f"{root}/agnesapi?" + urllib.parse.urlencode({"video_id": vid, "model_name": name})
        deadline = time.time() + float((task.get("options") or {}).get("timeout", 1800))
        interval = float((task.get("options") or {}).get("poll_seconds", 2.0))
        st = created
        while True:
            status = str(st.get("status") or "").lower()
            if status == "completed":
                break
            if status == "failed":
                raise ApiError(f"Agnes video failed: {json.dumps(st.get('error') or st)[:400]}")
            if time.time() > deadline:
                raise ApiError(f"Agnes video {vid}: timed out (last status {status or '?'})")
            time.sleep(interval)
            st = _http("GET", poll, key, timeout=60)
            progress(f"agnes {vid}: {st.get('status')} {st.get('progress', '')}%")
        url = st.get("url") or (st.get("metadata") or {}).get("url")
        if not url:
            raise ApiError(f"Agnes video {vid} completed without url: {json.dumps(st)[:300]}")
        _download(url, os.path.join(out_dir, "video.mp4"))
        return {"outputs": [{"file": "video.mp4", "kind": "video", "seconds": int(body["seconds"])}],
                "meta": {"remote_model": name, "video_id": vid, "request": _redact(body),
                         "note": f"Agnes renders {body['seconds']} s at {body['size']} {body['aspect_ratio']}"
                                 f" (asked: {task['seconds']} s, {task['width']}x{task['height']})"}}


def _redact(body):
    """Request as stored in generation.json: data URIs shortened (they are the images themselves)."""
    def r(v):
        if isinstance(v, str) and v.startswith("data:"):
            return v[:40] + f"...<{len(v)} chars>"
        if isinstance(v, list):
            return [r(x) for x in v]
        if isinstance(v, dict):
            return {k: r(x) for k, x in v.items()}
        return v
    return r(body)


AGNES = OpenAICompatProvider("agnes")
OPENAI = OpenAICompatProvider("openai")
PROVIDERS = {"agnes": AGNES, "openai": OPENAI}
