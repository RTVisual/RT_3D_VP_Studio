"""Zero-cost mock backend: no model, instant, deterministic. Tests the pipeline itself (render -> task -> cache ->
outputs -> review / assembly) without a GPU, a network or an API key.

  image  t2i  a gradient whose colours come from the prompt + seed;  i2i  the input image (fitted to the size)
  video  the shot's own render frames when the task carries them (task.shot.render_dir/shader), else a crossfade
         first_frame -> last_frame (or a still / a gradient), seconds * fps frames, PNG sequence + MP4
"""
import hashlib
import os

from .. import media
from ..models import ModelInfo, register

MODEL = register(ModelInfo(
    "mock:passthrough", "mock", ("t2i", "i2i", "t2v", "i2v", "flf2v"), "mock", "Mock (render passthrough)",
    license="n/a (no model)", commercial=True, cost=0.0,
    notes="Returns the RT VP render (or the input frames) as the 'generated' result. For pipeline tests."))


def _gradient(task, size):
    import numpy as np
    from PIL import Image
    h = hashlib.sha256(f"{task.get('prompt')}|{task.get('seed')}".encode("utf-8")).digest()
    c0, c1 = np.array(list(h[0:3]), dtype=np.float64), np.array(list(h[3:6]), dtype=np.float64)
    w, ht = size
    t = np.linspace(0.0, 1.0, ht)[:, None]
    rows = (c0 * (1 - t) + c1 * t).astype(np.uint8)  # (ht, 3)
    return Image.fromarray(np.repeat(rows[:, None, :], w, axis=1), "RGB")


class MockProvider:
    name = "mock"

    def available(self, model, options=None):
        return True, "always available"

    def generate(self, task, model, out_dir, progress=lambda *a: None):
        from PIL import Image
        size = (task["width"], task["height"])
        inp = task.get("inputs") or {}
        if task["kind"] == "image":
            im = media.load_rgb(inp["image"], size) if task["mode"] == "i2i" else _gradient(task, size)
            im.save(os.path.join(out_dir, "image.png"))
            return {"outputs": [{"file": "image.png", "kind": "image", "width": size[0], "height": size[1]}],
                    "meta": {"source": "input image" if task["mode"] == "i2i" else "prompt gradient"}}
        n = max(1, round(task["seconds"] * task["fps"]))
        fdir = os.path.join(out_dir, "frames")
        os.makedirs(fdir, exist_ok=True)
        render_dir = ((task.get("shot") or {}).get("render_dir") or "")
        src_frames = media.list_frames(os.path.join(render_dir, "shader")) if render_dir else []
        if src_frames:
            source = f"render frames ({len(src_frames)})"
            for i in range(n):
                src = src_frames[min(len(src_frames) - 1, round(i * (len(src_frames) - 1) / max(1, n - 1)))]
                media.load_rgb(src, size).save(os.path.join(fdir, f"{i:05d}.png"))
        else:
            a = media.load_rgb(inp["first_frame"], size) if inp.get("first_frame") else _gradient(task, size)
            b = media.load_rgb(inp["last_frame"], size) if inp.get("last_frame") else a
            source = "crossfade first->last" if inp.get("last_frame") else ("still first frame" if inp.get("first_frame") else "prompt gradient")
            for i in range(n):
                Image.blend(a, b, i / max(1, n - 1)).save(os.path.join(fdir, f"{i:05d}.png"))
            progress(f"mock: {n} frames")
        outs = [{"file": "frames", "kind": "frames", "frames": n, "fps": task["fps"]}]
        mp4 = media.encode_mp4(fdir, os.path.join(out_dir, "video.mp4"), task["fps"])
        if mp4:
            outs.insert(0, {"file": "video.mp4", "kind": "video", "frames": n, "fps": task["fps"],
                            "width": size[0], "height": size[1]})
        return {"outputs": outs, "meta": {"source": source}}


PROVIDER = MockProvider()
