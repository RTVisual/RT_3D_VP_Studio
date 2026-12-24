"""Local ComfyUI engine (docs/GENERATION.md): RT VP builds a hidden API-format graph, sends it to a ComfyUI server
(RTVP_COMFY_ENGINE_URL or options.comfy_url, default http://127.0.0.1:8188 — your normal ComfyUI, or a
headless one; COMFYUI_URL is NOT used here, it points MCP / rt_ctl at the RT server), waits and downloads the
result. Nothing leaves this machine; your existing weights, quantizations and attention kernels are reused.

Models (graphs follow the official ComfyUI templates, comfyui_workflow_templates 2026-11):
  comfyui:krea2-turbo        t2i / i2i   Krea-2 Turbo fp8, 8 steps, cfg 1, euler/simple (image_krea2_turbo_t2i)
  comfyui:minimax-h3-flf2v   t2v / i2v / flf2v   MiniMax H3 FL2VA (video_minimax_h3_i2v):
        variant "core"       minimax_h3_fl2va_pruned_int8_convrot + fl2v turbo 8-step LoRA, 6 steps (core nodes only)
        variant "quantfunc"  minimax_h3_fl2va_4step_quantfunc_int4_r128 via QuantFuncH3Loader, 6 steps (needs ComfyUI-QuantFunc)
        variant "auto"       quantfunc when its node and file exist, else core
Before queueing, the graph's node classes and model files are checked against /object_info, so a missing model is
reported by name instead of as a ComfyUI validation error.
"""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from .. import media
from ..models import ModelInfo, register

DEFAULT_URL = "http://127.0.0.1:8188"

KREA2 = register(ModelInfo(
    "comfyui:krea2-turbo", "comfyui", ("t2i", "i2i"), "local", "Krea-2 Turbo (local ComfyUI)",
    license="Krea 2 community license (open weights; commercial use above the license's size threshold needs a "
            "separate agreement)", commercial=None, cost=0.0, rev="krea2_turbo_fp8_scaled/8step",
    notes="8 steps. i2i: the RT VP render is encoded as the init latent (strength = denoise)."))
H3 = register(ModelInfo(
    "comfyui:minimax-h3-flf2v", "comfyui", ("t2v", "i2v", "flf2v"), "local", "MiniMax H3 FL2VA (local ComfyUI)",
    license="MiniMax H3 open-weights license (no distillation)", commercial=None, cost=0.0, rev="h3_fl2va/6step",
    regions="local use not permitted in the US, EU, UK and South Korea (license)",
    notes="First/last-frame video with audio, 24 fps. Lengths snap to 17k+5 frames as in the official template."))

KREA2_FILES = {"unet": "krea2_turbo_fp8_scaled.safetensors", "clip": "qwen3vl_4b_fp8_scaled.safetensors",
               "vae": "qwen_image_vae.safetensors"}
H3_FILES = {"unet": "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
            "lora": "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors",
            "quantfunc": "minimax_h3_fl2va_4step_quantfunc_int4_r128.safetensors",
            "clip": "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
            "vae": "minimax_h3_video_vae_int8_convrot.safetensors", "audio_vae": "minimax_h3_audio_vae_fp32.safetensors"}


class ComfyError(RuntimeError):
    pass


def _snap(v, m):
    return max(m, int(round(v / m)) * m)


def h3_length(seconds, fps):
    """Frame count as in the template: n = max(5, round(s * fps)); n += (5 - n % 17) % 17."""
    n = max(5, round(seconds * fps))
    return n + (5 - n % 17) % 17


# ---------------------------------------------------------------------------------------------- graphs (API format)
def krea2_graph(task, image_name=None, prefix="rtvp_engine/krea2", files=KREA2_FILES):
    o = task.get("options") or {}
    w, h = _snap(task["width"], 16), _snap(task["height"], 16)
    g = {
        "10": {"class_type": "UNETLoader", "inputs": {"unet_name": files["unet"], "weight_dtype": "default"}},
        "11": {"class_type": "CLIPLoader", "inputs": {"clip_name": files["clip"], "type": "krea2", "device": "default"}},
        "12": {"class_type": "VAELoader", "inputs": {"vae_name": files["vae"]}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"text": task["prompt"], "clip": ["11", 0]}},
        "13": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["6", 0]}},
        "3": {"class_type": "KSampler", "inputs": {
            "seed": int(task["seed"]), "steps": int(o.get("steps", 8)), "cfg": float(o.get("cfg", 1.0)),
            "sampler_name": o.get("sampler", "euler"), "scheduler": o.get("scheduler", "simple"),
            "denoise": float(task.get("strength", 1.0)) if task["mode"] == "i2i" else 1.0,
            "model": ["10", 0], "positive": ["6", 0], "negative": ["13", 0], "latent_image": ["5", 0]}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["12", 0]}},
        "9": {"class_type": "SaveImage", "inputs": {"filename_prefix": prefix, "images": ["8", 0]}},
    }
    if task["mode"] == "i2i":
        g["20"] = {"class_type": "LoadImage", "inputs": {"image": image_name}}
        g["5"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["20", 0], "vae": ["12", 0]}}
    else:
        g["5"] = {"class_type": "EmptyLatentImage", "inputs": {"width": w, "height": h, "batch_size": 1}}
    return g, (w, h)


def h3_graph(task, first_name=None, last_name=None, variant="core", prefix="rtvp_engine/h3", files=H3_FILES):
    o = task.get("options") or {}
    w, h = _snap(task["width"], 32), _snap(task["height"], 32)
    length = h3_length(task["seconds"], task["fps"])
    if variant == "quantfunc":
        model = {"class_type": "QuantFuncH3Loader", "inputs": {
            "transformer": files["quantfunc"], "model_config": "minimax-h3-fl2va",
            "attention_backend": o.get("attention_backend", "sage"), "sol_tau": 1.0, "step_cache": 0.0,
            "block_cache": 0.0, "quality_enhance": True, "audio_enhance": False, "pinned_memory": False}}
        g = {"2": model}
        model_ref = ["2", 0]
    else:
        g = {"6": {"class_type": "UNETLoader", "inputs": {"unet_name": files["unet"], "weight_dtype": "default"}},
             "121": {"class_type": "LoraLoaderModelOnly", "inputs": {
                 "model": ["6", 0], "lora_name": files["lora"], "strength_model": 1.0}}}
        model_ref = ["121", 0]
    i2v = {"clip": ["13", 0], "vae": ["11", 0], "prompt": task["prompt"], "width": w, "height": h, "length": length}
    if first_name:
        g["30"] = {"class_type": "LoadImage", "inputs": {"image": first_name}}
        i2v["first_frame"] = ["30", 0]
    if last_name:
        g["31"] = {"class_type": "LoadImage", "inputs": {"image": last_name}}
        i2v["last_frame"] = ["31", 0]
    g.update({
        "13": {"class_type": "CLIPLoader", "inputs": {"clip_name": files["clip"], "type": "minimax", "device": "default"}},
        "11": {"class_type": "VAELoader", "inputs": {"vae_name": files["vae"]}},
        "24": {"class_type": "VAELoader", "inputs": {"vae_name": files["audio_vae"]}},
        "104": {"class_type": "MiniMaxH3ImageToVideo", "inputs": i2v},
        "15": {"class_type": "RandomNoise", "inputs": {"noise_seed": int(task["seed"])}},
        "16": {"class_type": "BasicGuider", "inputs": {"model": model_ref, "conditioning": ["104", 0]}},
        "17": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": o.get("sampler", "res_multistep")}},
        "9": {"class_type": "BasicScheduler", "inputs": {"scheduler": "simple", "steps": int(o.get("steps", 6)),
                                                         "denoise": 1.0, "model": model_ref}},
        "14": {"class_type": "SamplerCustomAdvanced", "inputs": {
            "noise": ["15", 0], "guider": ["16", 0], "sampler": ["17", 0], "sigmas": ["9", 0], "latent_image": ["104", 1]}},
        "10": {"class_type": "VAEDecode", "inputs": {"samples": ["14", 0], "vae": ["11", 0]}},
        "23": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["14", 0], "vae": ["24", 0]}},
        "91": {"class_type": "CreateVideo", "inputs": {"images": ["10", 0], "fps": float(task["fps"]),
                                                       **({"audio": ["23", 0]} if o.get("audio", True) else {})}},
        "92": {"class_type": "SaveVideo", "inputs": {"video": ["91", 0], "filename_prefix": prefix,
                                                     "format": "auto", "codec": "auto"}},
    })
    if not o.get("audio", True):
        g.pop("23"), g.pop("24")
    return g, (w, h, length)


# ---------------------------------------------------------------------------------------------- HTTP client
class ComfyClient:
    def __init__(self, url):
        self.url = url.rstrip("/")
        self._info = {}

    def _req(self, method, path, body=None, headers=None, timeout=60, raw=False):
        data = body if isinstance(body, (bytes, bytearray)) else (json.dumps(body).encode("utf-8") if body is not None else None)
        h = {"Content-Type": "application/json"} if body is not None and not isinstance(body, (bytes, bytearray)) else {}
        h.update(headers or {})
        req = urllib.request.Request(self.url + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                out = r.read()
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            raise ComfyError(f"ComfyUI {method} {path}: HTTP {e.code}: {_short_error(detail)}")
        except urllib.error.URLError as e:
            raise ComfyError(f"ComfyUI not reachable at {self.url} ({e.reason}); start ComfyUI or set RTVP_COMFY_ENGINE_URL")
        return out if raw else json.loads(out.decode("utf-8") or "{}")

    def object_info(self, cls):
        if cls not in self._info:
            try:
                self._info[cls] = self._req("GET", "/object_info/" + urllib.parse.quote(cls)).get(cls)
            except ComfyError as e:
                if "HTTP 404" in str(e):
                    self._info[cls] = None
                else:
                    raise
        return self._info[cls]

    def choices(self, cls, field):
        info = self.object_info(cls)
        if not info:
            return None
        spec = (info["input"].get("required") or {}).get(field) or (info["input"].get("optional") or {}).get(field)
        if not spec:
            return []
        if isinstance(spec[0], list):
            return spec[0]
        return (spec[1] or {}).get("options", []) if len(spec) > 1 and isinstance(spec[1], dict) else []

    def upload(self, path, name):
        boundary = "----rtvp" + uuid.uuid4().hex
        with open(path, "rb") as f:
            content = f.read()
        parts = []
        for k, v in (("subfolder", "rtvp_engine"), ("type", "input"), ("overwrite", "true")):
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\n'
                     f'Content-Type: image/png\r\n\r\n'.encode() + content + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode())
        res = self._req("POST", "/upload/image", b"".join(parts),
                        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}, timeout=120)
        return (res.get("subfolder") + "/" if res.get("subfolder") else "") + res["name"]

    def queue(self, graph, extra=None):
        res = self._req("POST", "/prompt", {"prompt": graph, "client_id": "rtvp-" + uuid.uuid4().hex[:8], **({"extra_data": extra} if extra else {})})
        if res.get("node_errors"):
            raise ComfyError(f"ComfyUI rejected the graph: {json.dumps(res['node_errors'], ensure_ascii=False)[:800]}")
        return res["prompt_id"]

    def wait(self, prompt_id, timeout, progress):
        t0, last = time.time(), None
        while time.time() - t0 < timeout:
            h = self._req("GET", f"/history/{prompt_id}", timeout=30)
            if prompt_id in h:
                entry = h[prompt_id]
                st = entry.get("status") or {}
                if st.get("status_str") == "error" or (st.get("completed") is False and st.get("messages")):
                    msgs = [m for m in st.get("messages") or [] if m and m[0] == "execution_error"]
                    detail = msgs[0][1] if msgs else st
                    raise ComfyError(f"ComfyUI execution failed: "
                                     f"{(detail.get('node_type'), detail.get('exception_message')) if isinstance(detail, dict) else detail}")
                if st.get("completed") or entry.get("outputs"):
                    return entry
            q = self._req("GET", "/queue", timeout=30)
            running = any(r[1] == prompt_id for r in q.get("queue_running") or [])
            pos = next((i for i, r in enumerate(q.get("queue_pending") or []) if r[1] == prompt_id), None)
            msg = "running" if running else (f"queued #{pos + 1}" if pos is not None else "waiting")
            if msg != last:
                progress(f"comfyui {prompt_id[:8]}: {msg}")
                last = msg
            time.sleep(1.0)
        raise ComfyError(f"ComfyUI prompt {prompt_id} did not finish within {timeout:.0f}s")

    def fetch(self, item, path):
        q = urllib.parse.urlencode({"filename": item["filename"], "subfolder": item.get("subfolder", ""),
                                    "type": item.get("type", "output")})
        with open(path, "wb") as f:
            f.write(self._req("GET", "/view?" + q, timeout=600, raw=True))
        return path


def _short_error(detail):
    try:
        d = json.loads(detail)
        e = d.get("error") or {}
        ne = d.get("node_errors") or {}
        parts = [e.get("message", "")] + [f"{k}:{v.get('class_type')}: " + "; ".join(x.get("details", x.get("message", ""))
                                                                                   for x in v.get("errors", []))
                                          for k, v in ne.items()]
        return " | ".join(p for p in parts if p)[:800]
    except Exception:
        return detail[:500]


def _output_items(entry):
    for node_out in (entry.get("outputs") or {}).values():
        for key, val in node_out.items():
            if isinstance(val, list):
                for it in val:
                    if isinstance(it, dict) and it.get("filename"):
                        yield key, it


# ---------------------------------------------------------------------------------------------- provider
class ComfyProvider:
    name = "comfyui"

    def _client(self, options):
        return ComfyClient((options or {}).get("comfy_url") or os.environ.get("RTVP_COMFY_ENGINE_URL") or DEFAULT_URL)

    def _check(self, cli, model, options):
        """Missing node classes / model files for this model ([] = ready). Also picks the H3 variant."""
        missing = []

        def need(cls, field=None, value=None):
            info = cli.object_info(cls)
            if info is None:
                missing.append(f"node {cls}")
            elif field and value not in (cli.choices(cls, field) or []):
                missing.append(f"{cls}.{field} = {value}")

        if model is KREA2:
            for cls in ("UNETLoader", "CLIPLoader", "VAELoader", "KSampler", "ConditioningZeroOut", "SaveImage", "VAEEncode"):
                need(cls)
            need("UNETLoader", "unet_name", KREA2_FILES["unet"])
            need("CLIPLoader", "clip_name", KREA2_FILES["clip"])
            need("VAELoader", "vae_name", KREA2_FILES["vae"])
            return missing, None
        variant = (options or {}).get("variant", "auto")
        if variant == "auto":
            qf = cli.object_info("QuantFuncH3Loader")
            variant = "quantfunc" if qf and H3_FILES["quantfunc"] in (cli.choices("QuantFuncH3Loader", "transformer") or []) else "core"
        for cls in ("MiniMaxH3ImageToVideo", "CLIPLoader", "VAELoader", "VAEDecodeAudio", "SamplerCustomAdvanced",
                    "BasicGuider", "BasicScheduler", "KSamplerSelect", "RandomNoise", "CreateVideo", "SaveVideo"):
            need(cls)
        if variant == "quantfunc":
            need("QuantFuncH3Loader", "transformer", H3_FILES["quantfunc"])
        else:
            need("UNETLoader", "unet_name", H3_FILES["unet"])
            need("LoraLoaderModelOnly", "lora_name", H3_FILES["lora"])
        need("CLIPLoader", "clip_name", H3_FILES["clip"])
        need("VAELoader", "vae_name", H3_FILES["vae"])
        need("VAELoader", "vae_name", H3_FILES["audio_vae"])
        return missing, variant

    def available(self, model, options=None):
        cli = self._client(options)
        try:
            missing, variant = self._check(cli, model, options)
        except ComfyError as e:
            return False, str(e)
        if missing:
            return False, f"{cli.url}: missing {', '.join(missing)}"
        return True, f"{cli.url}" + (f" (variant {variant})" if variant else "")

    def generate(self, task, model, out_dir, progress=lambda *a: None):
        o = task.get("options") or {}
        cli = self._client(o)
        missing, variant = self._check(cli, model, o)
        if missing:
            raise ComfyError(f"{cli.url} cannot run {model.id}: missing {', '.join(missing)}")
        tag = uuid.uuid4().hex[:10]
        inp = task.get("inputs") or {}
        staged = os.path.join(out_dir, "_inputs")
        os.makedirs(staged, exist_ok=True)

        def stage(slot, size):
            # fitted to the generation size here, so every backend sees the same pixels (recorded in generation.json)
            p = os.path.join(staged, f"{slot}.png")
            media.load_rgb(inp[slot], size).save(p)
            return cli.upload(p, f"{tag}_{slot}.png")

        if model is KREA2:
            size = (_snap(task["width"], 16), _snap(task["height"], 16))
            img = stage("image", size) if task["mode"] == "i2i" else None
            graph, dims = krea2_graph(task, img, prefix=f"rtvp_engine/{tag}")
        else:
            size = (_snap(task["width"], 32), _snap(task["height"], 32))
            first = stage("first_frame", size) if inp.get("first_frame") else None
            last = stage("last_frame", size) if inp.get("last_frame") else None
            graph, dims = h3_graph(task, first, last, variant=variant, prefix=f"rtvp_engine/{tag}")
        with open(os.path.join(out_dir, "comfy_graph.json"), "w", encoding="utf-8") as f:
            json.dump(graph, f, ensure_ascii=False, indent=1)
        t0 = time.time()
        pid = cli.queue(graph)
        progress(f"comfyui: queued {pid[:8]} ({model.id}{', ' + variant if variant else ''})")
        entry = cli.wait(pid, float(o.get("timeout", 3600)), progress)
        outs = []
        for key, it in _output_items(entry):
            ext = os.path.splitext(it["filename"])[1].lower()
            kind = "video" if ext in (".mp4", ".webm", ".mov", ".mkv") else "image"
            name = ("video" if kind == "video" else "image") + (f"_{len(outs)}" if outs else "") + ext
            cli.fetch(it, os.path.join(out_dir, name))
            rec = {"file": name, "kind": kind, "comfy_file": f"{it.get('subfolder', '')}/{it['filename']}".lstrip("/")}
            if kind == "video":
                pv = media.probe_video(os.path.join(out_dir, name))
                if pv:
                    rec.update({"frames": pv[0], "fps": round(pv[1], 3), "width": pv[2], "height": pv[3]})
            outs.append(rec)
        if not outs:
            raise ComfyError(f"ComfyUI prompt {pid} finished without image/video outputs")
        meta = {"comfy_url": cli.url, "prompt_id": pid, "variant": variant, "queue_to_done_s": round(time.time() - t0, 1),
                "graph": "comfy_graph.json"}
        if model is H3:
            meta.update({"size": list(dims[:2]), "frames": dims[2],
                         "note": f"H3 length snaps to 17k+5: {dims[2]} frames at {task['fps']} fps"})
        else:
            meta["size"] = list(dims)
        return {"outputs": outs, "meta": meta}


PROVIDER = ComfyProvider()
