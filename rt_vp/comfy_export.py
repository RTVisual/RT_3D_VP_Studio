"""M5: RT VP project / shot -> ordinary ComfyUI workflow (UI format) for manual refinement (docs/COMFY_ROUNDTRIP.md).

Two kinds of workflow:
  project   🏛️3D Stage (the scene) -> 🎬Shots out (shot + passes) -> Save Image per pass   ("open the project in ComfyUI")
  pipeline  the same render, then generation with the local models, all as visible nodes:
              i2i     first render frame -> Krea-2 Turbo img2img
              flf2v   first + last render frame -> Krea-2 Turbo img2img each -> MiniMax H3 first/last-frame video
              h3      first + last render frame -> MiniMax H3 directly
            (same graphs as rt_vp/gen/providers/comfyui.py, so the result matches `rtvp.py generate`)

The graph is first built in ComfyUI's API format (what the engine runs), then converted to the UI format with the
server's /object_info: widget order, `control_after_generate` companions and dynamic combos (SaveVideo format.codec)
are taken from the node definitions, never hard-coded per node. A small built-in spec table covers the project
workflow when no ComfyUI is reachable. Import back is `rtvp.py serve <workflow>` / ProjectStore.open (unchanged).
"""
import json
import os
import time
import urllib.parse
import urllib.request
import uuid

WIDGET_TYPES = {"INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "COMFY_DYNAMICCOMBO_V3"}

# minimal node specs for the project workflow when no ComfyUI is reachable (same shape as /object_info)
FALLBACK_SPECS = {
    "RTTimeSet": {"input": {"required": {
        "start": ["INT", {"default": 0, "min": 0, "max": 1200}], "end": ["INT", {"default": 120, "min": 1, "max": 1200}],
        "fps": ["INT", {"default": 24, "min": 1, "max": 120}], "width": ["INT", {"default": 1280, "min": 256, "max": 3840}],
        "height": ["INT", {"default": 720, "min": 256, "max": 2160}]}},
        "input_order": {"required": ["start", "end", "fps", "width", "height"]}, "output": ["TIME_DATA"], "output_name": ["time date"]},
    "RT3DStage": {"input": {"required": {}, "optional": {
        "time date": ["TIME_DATA", {"forceInput": True}],
        "stage_in": ["SCENE_DATA,FILE_3D,FILE_3D_GLB,FILE_3D_FBX,FILE_3D_OBJ,FILE_3D_STL,FILE_3D_USDZ,MODEL_3D,MESH,TRIMESH,GLB,FBX,OBJ,PLY,SPLAT,3D_MODEL,STRING", {"forceInput": True}],
        "camera_control": ["RT_CAMERA_CONTROL", {"forceInput": True}],
        "scene_json": ["STRING", {"default": "{}", "multiline": True}]}},
        "input_order": {"required": [], "optional": ["time date", "stage_in", "camera_control", "scene_json"]},
        "output": ["TIME_DATA", "SCENE_DATA", "AUDIO"], "output_name": ["time date", "stage_out", "audio_out"]},
    "RTShotsOut": {"input": {"required": {}, "optional": {"stage_in": ["SCENE_DATA", {"forceInput": True}],
                                                           "shots_config_json": ["STRING", {"default": "{}", "multiline": True}]}},
                   "input_order": {"required": [], "optional": ["stage_in", "shots_config_json"]},
                   "output": ["STRING", "CAMERA_DATA"] + ["IMAGE,MASK"] * 32, "output_name": ["shot_prompt", "camera_data"]},
    "SaveImage": {"input": {"required": {"images": ["IMAGE", {}], "filename_prefix": ["STRING", {"default": "ComfyUI"}]}},
                  "input_order": {"required": ["images", "filename_prefix"]}, "output": ["IMAGE"], "output_name": ["images"]},
    "PreviewImage": {"input": {"required": {"images": ["IMAGE", {}]}}, "input_order": {"required": ["images"]},
                     "output": ["IMAGE"], "output_name": ["images"]},
}
PASS_OUTPUT = {"shader": "shader", "color": "color", "depth": "depth", "normal": "normal", "mask": "mask", "pose": "pose"}


class ExportError(RuntimeError):
    pass


# ---------------------------------------------------------------------------------------------- object_info
def fetch_object_info(url, classes):
    """{class: spec} for the given classes from a ComfyUI server (missing classes are absent)."""
    out = {}
    for cls in sorted(set(classes)):
        try:
            with urllib.request.urlopen(f"{url.rstrip('/')}/object_info/{urllib.parse.quote(cls)}", timeout=20) as r:
                d = json.loads(r.read().decode("utf-8"))
            if d.get(cls):
                out[cls] = d[cls]
        except Exception:
            pass
    return out


def _spec_items(spec):
    """(name, input_spec, section) in the order the frontend creates them."""
    order = spec.get("input_order") or {}
    inp = spec.get("input") or {}
    for sect in ("required", "optional"):
        names = order.get(sect) or list((inp.get(sect) or {}).keys())
        for n in names:
            s = (inp.get(sect) or {}).get(n)
            if s is not None:
                yield n, s, sect


def _is_widget(s):
    t, opts = s[0], (s[1] if len(s) > 1 and isinstance(s[1], dict) else {})
    if opts.get("forceInput"):
        return False
    return isinstance(t, list) or t in WIDGET_TYPES


def _combo_default(s):
    t, opts = s[0], (s[1] if len(s) > 1 and isinstance(s[1], dict) else {})
    if "default" in opts:
        return opts["default"]
    if isinstance(t, list):
        return t[0] if t else None
    choices = opts.get("options") or []
    if choices:
        c = choices[0]
        return c.get("key") if isinstance(c, dict) else c
    return {"INT": 0, "FLOAT": 0.0, "STRING": "", "BOOLEAN": False}.get(t)


def _widget_values(name, s, api_inputs, prefix=""):
    """Widget value(s) for one input: value, + "fixed" for control_after_generate, + nested dynamic-combo widgets."""
    t, opts = s[0], (s[1] if len(s) > 1 and isinstance(s[1], dict) else {})
    key = prefix + name
    v = api_inputs.get(key, _combo_default(s))
    vals = [v]
    if t in ("INT", "FLOAT") and opts.get("control_after_generate"):
        vals.append("fixed")
    if t == "COMFY_DYNAMICCOMBO_V3":
        sel = next((o for o in opts.get("options") or [] if isinstance(o, dict) and o.get("key") == v), None)
        if sel:
            for sect in ("required", "optional"):
                for sub, ss in (sel.get("inputs", {}).get(sect) or {}).items():
                    if _is_widget(ss):
                        vals += _widget_values(sub, ss, api_inputs, prefix=key + ".")
    return vals


# ---------------------------------------------------------------------------------------------- API -> UI
def api_to_ui(api, specs, layout=None, groups=None, outputs_override=None, sizes=None, extra=None, properties=None):
    """Convert an API-format graph {id: {class_type, inputs}} to a UI-format workflow.
    layout: {api_id: [x, y]} (auto columns when missing); outputs_override: {api_id: [(name, type), ...]}."""
    missing = sorted({n["class_type"] for n in api.values() if n["class_type"] not in specs})
    if missing:
        raise ExportError(f"no node definition for: {', '.join(missing)} (is the custom node installed in that ComfyUI?)")
    ids = {k: i + 1 for i, k in enumerate(api)}
    layout = layout or auto_layout(api)
    nodes, links = [], []
    out_links = {}
    link_id = 0
    node_inputs = {}
    for k, n in api.items():
        spec = specs[n["class_type"]]
        inputs, wv = [], []
        for name, s, sect in _spec_items(spec):
            v = n["inputs"].get(name)
            is_link = isinstance(v, list) and len(v) == 2 and isinstance(v[0], str)
            if _is_widget(s) and not is_link:
                wv += _widget_values(name, s, n["inputs"])
                continue
            entry = {"name": name, "type": s[0] if isinstance(s[0], str) else "COMBO", "link": None}
            if _is_widget(s):
                entry["widget"] = {"name": name}
            if is_link:
                link_id += 1
                src, slot = v
                stype = _output_types(api[src], specs[api[src]["class_type"]], (outputs_override or {}).get(src))[slot][1]
                links.append([link_id, ids[src], slot, ids[k], len(inputs), stype])
                out_links.setdefault((src, slot), []).append(link_id)
                entry["link"] = link_id
                if entry["type"] in ("*", "") or "," in entry["type"]:
                    entry["type"] = stype if "," not in entry["type"] else entry["type"]
            elif sect == "required" and not _is_widget(s):
                pass  # required socket left open: ComfyUI will report it when queueing
            inputs.append(entry)
        node_inputs[k] = (inputs, wv)
    for order, (k, n) in enumerate(api.items()):
        spec = specs[n["class_type"]]
        inputs, wv = node_inputs[k]
        outs = [{"name": name, "type": typ, "links": out_links.get((k, i), []), "slot_index": i}
                for i, (name, typ) in enumerate(_output_types(n, spec, (outputs_override or {}).get(k)))]
        size = (sizes or {}).get(k) or [340, max(80, 46 + 26 * (len(wv) + max(len(inputs), len(outs))))]
        props = {"Node name for S&R": n["class_type"]}
        props.update((properties or {}).get(k) or {})
        node = {"id": ids[k], "type": n["class_type"], "pos": list(layout[k]), "size": size, "flags": {}, "order": order,
                "mode": 0, "inputs": inputs, "outputs": outs, "properties": props, "widgets_values": wv}
        if n.get("_meta", {}).get("title"):
            node["title"] = n["_meta"]["title"]
        nodes.append(node)
    wf = {"id": str(uuid.uuid4()), "revision": 0, "last_node_id": len(nodes), "last_link_id": link_id, "nodes": nodes,
          "links": links, "groups": [], "config": {}, "extra": {"ds": {"scale": 0.55, "offset": [80, 80]}}, "version": 0.4}
    for title, members, color in groups or []:
        boxes = [(n["pos"][0], n["pos"][1], n["size"][0], n["size"][1]) for n in nodes if n["id"] in {ids[m] for m in members if m in ids}]
        if boxes:
            x0 = min(b[0] for b in boxes) - 20
            y0 = min(b[1] for b in boxes) - 60
            x1 = max(b[0] + b[2] for b in boxes) + 20
            y1 = max(b[1] + b[3] for b in boxes) + 20
            wf["groups"].append({"id": len(wf["groups"]) + 1, "title": title, "bounding": [x0, y0, x1 - x0, y1 - y0],
                                 "color": color, "font_size": 24, "flags": {}})
    if extra:
        wf["extra"].update(extra)
    return wf


def _output_types(node, spec, override=None):
    if override:
        return override
    types = spec.get("output") or []
    names = spec.get("output_name") or types
    return [(names[i] if i < len(names) else types[i], types[i] if "," not in types[i] else types[i].split(",")[0])
            for i in range(len(types))]


def auto_layout(api, col_w=420, row_gap=40, sizes=None):
    """Columns by dependency depth, nodes stacked within a column."""
    depth = {}

    def d(k, seen=()):
        if k in depth:
            return depth[k]
        deps = [v[0] for v in api[k]["inputs"].values() if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str)]
        depth[k] = 1 + max((d(x, seen + (k,)) for x in deps if x not in seen), default=-1)
        return depth[k]

    for k in api:
        d(k)
    cols = {}
    for k in api:
        cols.setdefault(depth[k], []).append(k)
    pos, x = {}, 0
    for c in sorted(cols):
        y = 0
        width = col_w
        for k in cols[c]:
            w, h = (sizes or {}).get(k) or (340, 46 + 26 * (2 + len(api[k]["inputs"])))
            pos[k] = [x, y]
            y += h + row_gap
            width = max(width, w + 60)
        x += width
    return pos


# ---------------------------------------------------------------------------------------------- graphs
ALL_CAMERAS = "All Cameras"  # Shots out's "whole edit" option (every camera in scene order)


def _shot_info(scene, shot, allow_none=False):
    from .render_request import list_shots, prepare_stage_output, shot_range
    from .shots import EACH_CAMERA, is_each_camera
    stage = prepare_stage_output(scene)
    shots = [s for s in list_shots(stage) if s.get("enabled", True) and s.get("camera")]
    meta = scene.get("meta") or {}
    if not shots:
        if allow_none:  # no camera yet: the stage alone (scene + project link), Shots out added once there is a camera
            return None, [], 1, int(meta.get("width") or 1280), int(meta.get("height") or 720), int(meta.get("fps") or 24)
        raise ExportError("the scene has no Shot Edit shots")
    if shot in ("__all__", "all", ALL_CAMERAS):  # 0.8.5: the whole edit, as the studio's "时间线"
        st = min(int(s.get("start") or 0) for s in shots)
        ed = max(int(s.get("end") or 0) for s in shots)
        sel = {"camera": ALL_CAMERAS, "shot_name": ALL_CAMERAS, "start": st, "end": ed}
        return sel, [s["camera"] for s in shots], max(1, sum(max(1, int(s.get("end") or 0) - int(s.get("start") or 0)) for s in shots)), \
            int(meta.get("width") or 1280), int(meta.get("height") or 720), int(meta.get("fps") or 24)
    if shot == "__each__" or is_each_camera(shot):  # the studio's "每个镜头"; `frames`: the longest camera
        rng = [shot_range(stage, s["camera"]) for s in shots]
        st, ed = min(a for a, _ in rng), max(b for _, b in rng) + 1
        return {"camera": EACH_CAMERA, "shot_name": EACH_CAMERA, "start": st, "end": ed}, [s["camera"] for s in shots], \
            max(b - a + 1 for a, b in rng), int(meta.get("width") or 1280), int(meta.get("height") or 720), int(meta.get("fps") or 24)
    sel = next((s for s in shots if shot in (s["camera"], s.get("shot_name"))), None) if shot else shots[0]
    if not sel:
        raise ExportError(f"no shot {shot!r}; shots: {', '.join(s['camera'] for s in shots)}")
    frames = max(1, int(sel.get("end") or 0) - int(sel.get("start") or 0))
    return sel, [s["camera"] for s in shots], frames, int(meta.get("width") or 1280), int(meta.get("height") or 720), \
        int(meta.get("fps") or 24)


def shots_config(camera, cameras, passes, linked, quality=None):
    passes = list(passes)
    grp = {"camera": camera, "shot": camera, "output": True, "frame": 0, "frameRowId": "shots_grp_0_frame",
           "passes": passes, "pass_params": [None] * len(passes),
           "passRowIds": [f"shots_grp_0_pass_{i}" for i in range(len(passes))],
           "frame_linked": False, "pass_linked": [bool(x) for x in linked]}
    if quality:  # beauty-pass settings of this camera (preset name or quality object, web/js/render_settings.js)
        grp["quality"] = quality
    # S3: exported workflows write their Shots out outputs into the shot folder too (archive)
    return {"target_model": "minmax_h3", "high_quality": True, "archive": True, "frame": 0, "available_cameras": cameras,
            "available_shots": cameras, "groups": [grp]}


def _shots_outputs(passes):
    """Output ports exactly as the Shots out node's frontend builds them (frame row, then one `image` per pass)."""
    outs = [("shot_prompt", "STRING"), ("camera_data", "CAMERA_DATA"), ("frame", "IMAGE")]
    outs += [(f"image_{i + 2}", "IMAGE") for i in range(len(passes))]
    return outs


def build_project_api(scene, shot=None, passes=("shader",), prefix="rtvp", quality=None, save_nodes=True, allow_no_shot=False):
    """🏛️3D Stage -(stage_out -> stage_in)-> 🎬Shots out (+ a SaveImage per pass unless save_nodes=False).
    0.8.5: no ⏱️Time Set — the stage keeps the scene's own time range and frame size (an upstream time date, when the
    user connects one, still wins)."""
    sel, cams, frames, w, h, fps = _shot_info(scene, shot, allow_none=allow_no_shot)
    api = {
        "stage": {"class_type": "RT3DStage", "inputs": {"scene_json": json.dumps(scene, ensure_ascii=False)},
                  "_meta": {"title": "🏛️3D Stage"}},
    }
    if sel is None:
        return api, {"shot": {"camera": "stage"}, "frames": frames, "width": w, "height": h, "fps": fps, "passes": []}
    api.update({
        "shots": {"class_type": "RTShotsOut", "inputs": {"stage_in": ["stage", 1], "shots_config_json": json.dumps(
            shots_config(sel["camera"], cams, passes, [True] * len(passes), quality), ensure_ascii=False)}, "_meta": {"title": "🎬Shots out"}},
    })
    for i, p in enumerate(passes if save_nodes else ()):
        api[f"save_{p}"] = {"class_type": "SaveImage", "inputs": {"images": ["shots", 3 + i],
                                                                  "filename_prefix": f"{prefix}/{_safe(sel['camera'])}/{p}"}}
    return api, {"shot": sel, "frames": frames, "width": w, "height": h, "fps": fps, "passes": list(passes)}


def build_pipeline_api(scene, shot=None, gen="flf2v", prompt="", style=None, strength=0.4, seconds=None,
                       width=None, height=None, seed=1, variant="core", audio=True, prefix="rtvp", quality=None):
    """Render + local generation as one API graph (node ids are readable names)."""
    from .gen.providers import comfyui as C
    base, info = build_project_api(scene, shot, passes=("shader",), prefix=prefix, quality=quality)
    base.pop("save_shader")
    frames = info["frames"]
    shot_prompt = (info["shot"].get("prompt") or "").strip()
    text = (prompt or "").strip().rstrip(".")
    if style:
        text = f"{text}. {style.strip()}" if text else style.strip()
    if not text:
        raise ExportError("a content prompt is needed for generation (describe the whole picture)")
    W = width or info["width"]
    H = height or info["height"]
    api = dict(base)
    api["first"] = {"class_type": "ImageFromBatch", "inputs": {"image": ["shots", 3], "batch_index": 0, "length": 1},
                    "_meta": {"title": "first render frame"}}
    api["last"] = {"class_type": "ImageFromBatch", "inputs": {"image": ["shots", 3], "batch_index": frames - 1, "length": 1},
                   "_meta": {"title": "last render frame"}}
    keys = ["first"] if gen == "i2i" else ["first", "last"]
    members = {"render": ["stage", "shots", "first", "last"], "krea2": [], "h3": []}
    out = {"first": ["first", 0], "last": ["last", 0]}
    if gen in ("i2i", "flf2v"):
        kw, kh = C._snap(W, 16), C._snap(H, 16)
        api.update({
            "k_unet": {"class_type": "UNETLoader", "inputs": {"unet_name": C.KREA2_FILES["unet"], "weight_dtype": "default"}},
            "k_clip": {"class_type": "CLIPLoader", "inputs": {"clip_name": C.KREA2_FILES["clip"], "type": "krea2", "device": "default"}},
            "k_vae": {"class_type": "VAELoader", "inputs": {"vae_name": C.KREA2_FILES["vae"]}},
            "k_pos": {"class_type": "CLIPTextEncode", "inputs": {"text": text, "clip": ["k_clip", 0]}, "_meta": {"title": "Krea2 prompt"}},
            "k_neg": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["k_pos", 0]}},
        })
        members["krea2"] += ["k_unet", "k_clip", "k_vae", "k_pos", "k_neg"]
        for kf in keys:
            api[f"{kf}_scale"] = {"class_type": "ImageScale", "inputs": {"image": [kf, 0], "upscale_method": "lanczos",
                                                                         "width": kw, "height": kh, "crop": "center"}}
            api[f"{kf}_enc"] = {"class_type": "VAEEncode", "inputs": {"pixels": [f"{kf}_scale", 0], "vae": ["k_vae", 0]}}
            api[f"{kf}_ks"] = {"class_type": "KSampler", "inputs": {
                "seed": int(seed), "steps": 8, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple",
                "denoise": float(strength), "model": ["k_unet", 0], "positive": ["k_pos", 0], "negative": ["k_neg", 0],
                "latent_image": [f"{kf}_enc", 0]}, "_meta": {"title": f"Krea2 img2img ({kf} frame)"}}
            api[f"{kf}_dec"] = {"class_type": "VAEDecode", "inputs": {"samples": [f"{kf}_ks", 0], "vae": ["k_vae", 0]}}
            api[f"{kf}_save"] = {"class_type": "SaveImage", "inputs": {"images": [f"{kf}_dec", 0],
                                                                        "filename_prefix": f"{prefix}/{_safe(info['shot']['camera'])}/krea2_{kf}"}}
            members["krea2"] += [f"{kf}_scale", f"{kf}_enc", f"{kf}_ks", f"{kf}_dec", f"{kf}_save"]
            out[kf] = [f"{kf}_dec", 0]
    if gen in ("flf2v", "h3"):
        vw, vh = C._snap(W, 32), C._snap(H, 32)
        secs = float(seconds) if seconds else round(frames / info["fps"], 3)
        vtext = f"{text}. Camera: {shot_prompt.rstrip('.')}" if shot_prompt else text
        if variant == "quantfunc":
            api["h_model"] = {"class_type": "QuantFuncH3Loader", "inputs": {
                "transformer": C.H3_FILES["quantfunc"], "model_config": "minimax-h3-fl2va", "attention_backend": "sage",
                "sol_tau": 1.0, "step_cache": 0.0, "block_cache": 0.0, "quality_enhance": True, "audio_enhance": False,
                "pinned_memory": False}}
            model_ref = ["h_model", 0]
            members["h3"].append("h_model")
        else:
            api["h_unet"] = {"class_type": "UNETLoader", "inputs": {"unet_name": C.H3_FILES["unet"], "weight_dtype": "default"}}
            api["h_lora"] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["h_unet", 0], "lora_name": C.H3_FILES["lora"],
                                                                              "strength_model": 1.0}}
            model_ref = ["h_lora", 0]
            members["h3"] += ["h_unet", "h_lora"]
        for kf in ("first", "last"):
            api[f"h_{kf}"] = {"class_type": "ImageScale", "inputs": {"image": out[kf], "upscale_method": "lanczos",
                                                                     "width": vw, "height": vh, "crop": "center"}}
        api.update({
            "h_clip": {"class_type": "CLIPLoader", "inputs": {"clip_name": C.H3_FILES["clip"], "type": "minimax", "device": "default"}},
            "h_vae": {"class_type": "VAELoader", "inputs": {"vae_name": C.H3_FILES["vae"]}},
            "h_i2v": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {
                "clip": ["h_clip", 0], "vae": ["h_vae", 0], "prompt": vtext, "width": vw, "height": vh,
                "length": C.h3_length(secs, 24), "first_frame": ["h_first", 0], "last_frame": ["h_last", 0]},
                "_meta": {"title": "MiniMax H3 first/last frame"}},
            "h_noise": {"class_type": "RandomNoise", "inputs": {"noise_seed": int(seed)}},
            "h_guider": {"class_type": "BasicGuider", "inputs": {"model": model_ref, "conditioning": ["h_i2v", 0]}},
            "h_sampler": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "res_multistep"}},
            "h_sched": {"class_type": "BasicScheduler", "inputs": {"scheduler": "simple", "steps": 6, "denoise": 1.0, "model": model_ref}},
            "h_sca": {"class_type": "SamplerCustomAdvanced", "inputs": {
                "noise": ["h_noise", 0], "guider": ["h_guider", 0], "sampler": ["h_sampler", 0], "sigmas": ["h_sched", 0],
                "latent_image": ["h_i2v", 1]}},
            "h_dec": {"class_type": "VAEDecode", "inputs": {"samples": ["h_sca", 0], "vae": ["h_vae", 0]}},
            "h_video": {"class_type": "CreateVideo", "inputs": {"images": ["h_dec", 0], "fps": 24.0}},
            "h_save": {"class_type": "SaveVideo", "inputs": {"video": ["h_video", 0],
                                                             "filename_prefix": f"{prefix}/{_safe(info['shot']['camera'])}/h3",
                                                             "format": "auto", "format.codec": "auto", "codec": "auto"}},
        })
        members["h3"] += ["h_first", "h_last", "h_clip", "h_vae", "h_i2v", "h_noise", "h_guider", "h_sampler", "h_sched",
                          "h_sca", "h_dec", "h_video", "h_save"]
        if audio:
            api["h_avae"] = {"class_type": "VAELoader", "inputs": {"vae_name": C.H3_FILES["audio_vae"]}}
            api["h_audio"] = {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["h_sca", 0], "vae": ["h_avae", 0]}}
            api["h_video"]["inputs"]["audio"] = ["h_audio", 0]
            members["h3"] += ["h_avae", "h_audio"]
    if gen == "i2i":
        api.pop("last")
        members["render"].remove("last")
    info.update(gen=gen, prompt=text, members=members)
    return api, info


# ---------------------------------------------------------------------------------------------- entry points
def export_workflow(scene, shot=None, gen="none", comfy_url=None, passes=("shader",), name="rtvp", **kw):
    """Returns (ui_workflow, api_graph, info). `gen`: none | i2i | flf2v | h3."""
    if gen == "none":
        api, info = build_project_api(scene, shot, passes=passes, prefix=f"rtvp/{_safe(name)}", quality=kw.get("quality"),
                                      save_nodes=not kw.get("minimal"), allow_no_shot=bool(kw.get("minimal")))
        info["members"] = {"render": list(api)}
    else:
        if kw.get("variant", "auto") == "auto":
            kw["variant"] = "core"
            if comfy_url:
                qf = fetch_object_info(comfy_url, ["QuantFuncH3Loader"]).get("QuantFuncH3Loader")
                from .gen.providers import comfyui as C
                choices = (qf or {}).get("input", {}).get("required", {}).get("transformer", [[]])[0] if qf else []
                if isinstance(choices, list) and C.H3_FILES["quantfunc"] in choices:
                    kw["variant"] = "quantfunc"
        api, info = build_pipeline_api(scene, shot, gen=gen, prefix=f"rtvp/{_safe(name)}", **kw)
    classes = {n["class_type"] for n in api.values()}
    specs = fetch_object_info(comfy_url, classes) if comfy_url else {}
    for cls in classes:
        if cls not in specs and cls in FALLBACK_SPECS:
            specs[cls] = FALLBACK_SPECS[cls]
    passes_used = info.get("passes") if gen == "none" else ["shader"]
    sizes = {"stage": [980, 820], "shots": [400, 520]}
    layout = auto_layout(api, sizes=sizes)
    groups = [(t, info["members"].get(k, []), c) for k, t, c in (
        ("render", "RT VP 渲染（镜头 " + info["shot"]["camera"] + "）" if "shots" in api else "RT VP 场景（还没有相机）", "#3f789e"),
        ("krea2", "Krea-2 Turbo 关键帧（图生图）", "#8A8"), ("h3", "MiniMax H3 首尾帧视频", "#a1309b"))]
    has_shots = "shots" in api
    wf = api_to_ui(api, specs, layout=layout, groups=groups, sizes=sizes,
                   outputs_override={"shots": _shots_outputs(passes_used)} if has_shots else {},
                   properties={"shots": {"shots_config_json": api["shots"]["inputs"]["shots_config_json"]}} if has_shots else {},
                   extra={"rtvp": {"exported_at": time.strftime("%Y-%m-%d %H:%M:%S"), "gen": gen,
                                   "shot": info["shot"]["camera"], "frames": info["frames"], "schema": "rtvp-comfy-export/1"}})
    return wf, api, info


def send_to_comfy(wf, comfy_url, rel_name):
    """Save into ComfyUI's workflow library (user/<user>/workflows/<rel_name>) via its userdata API."""
    path = "workflows/" + rel_name.strip("/")
    url = f"{comfy_url.rstrip('/')}/api/userdata/{urllib.parse.quote(path, safe='')}?overwrite=true&full_info=true"
    req = urllib.request.Request(url, data=json.dumps(wf, ensure_ascii=False).encode("utf-8"), method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        body = r.read().decode("utf-8")
    return {"path": path, "response": json.loads(body) if body.strip().startswith("{") else body}


def _safe(s):
    import re
    return re.sub(r"[^\w.-]+", "_", str(s or "shot"), flags=re.UNICODE).strip("_") or "shot"


def engine_url():
    return (os.environ.get("RTVP_COMFY_ENGINE_URL") or "http://127.0.0.1:8188").rstrip("/")


def comfy_reachable(url, timeout=3):
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/system_stats", timeout=timeout):
            return True
    except Exception:
        return False


def export_to_files(scene, out_dir, name="rtvp", shot=None, gen="none", passes=("shader",), send=False, comfy_url=None,
                    **gen_kw):
    """Export, write <out_dir>/<name>_<shot>_<gen>.json, optionally save it into ComfyUI's workflow library.
    Node definitions come from the ComfyUI at `comfy_url` (default RTVP_COMFY_ENGINE_URL / :8188); without one only the
    project workflow (gen=none) can be exported."""
    url = (comfy_url or engine_url()).rstrip("/")
    up = comfy_reachable(url)
    if gen != "none" and not up:
        raise ExportError(f"exporting a generation workflow needs a running ComfyUI for its node definitions ({url})")
    wf, api, info = export_workflow(scene, shot=shot, gen=gen, comfy_url=url if up else None, passes=passes, name=name,
                                    **gen_kw)
    base = f"{_safe(name)}_{_safe(info['shot']['camera'])}_{gen}"
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, base + ".json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(wf, f, ensure_ascii=False, indent=1)
    with open(os.path.join(out_dir, base + ".api.json"), "w", encoding="utf-8") as f:
        json.dump(api, f, ensure_ascii=False, indent=1)
    res = {"status": "ok", "file": path, "api_file": os.path.join(out_dir, base + ".api.json"), "nodes": len(wf["nodes"]),
           "shot": info["shot"]["camera"], "frames": info["frames"], "gen": gen, "comfy_url": url,
           "node_definitions": "comfyui" if up else "built-in (ComfyUI not reachable)", "sent": None}
    if send:
        if not up:
            res["send_error"] = f"ComfyUI not reachable at {url}; the workflow file was written, load it with ComfyUI's Open"
        else:
            try:
                res["sent"] = send_to_comfy(wf, url, f"rtvp/{base}.json")
            except Exception as e:
                res["send_error"] = f"{type(e).__name__}: {e}"
    return res
