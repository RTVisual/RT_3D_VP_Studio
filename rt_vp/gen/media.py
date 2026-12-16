"""Small media helpers shared by providers (PIL + ffmpeg; no torch)."""
import os
import shutil
import subprocess


def load_rgb(path, size=None):
    from PIL import Image
    im = Image.open(path).convert("RGB")
    if size and tuple(im.size) != tuple(size):
        im = fit_cover(im, size)
    return im


def fit_cover(im, size):
    """Scale to cover `size` and centre-crop (keeps aspect, no letterbox)."""
    from PIL import Image
    w, h = size
    s = max(w / im.width, h / im.height)
    nw, nh = max(w, round(im.width * s)), max(h, round(im.height * s))
    im = im.resize((nw, nh), Image.LANCZOS)
    x, y = (nw - w) // 2, (nh - h) // 2
    return im.crop((x, y, x + w, y + h))


def list_frames(d):
    return sorted(os.path.join(d, f) for f in os.listdir(d) if f.lower().endswith(".png")) if os.path.isdir(d) else []


def encode_mp4(frames_dir, out_path, fps, crf=16):
    """PNG sequence 00000.png... -> H.264 MP4; returns the path or None when ffmpeg is missing / fails."""
    from ..platform_util import find_ffmpeg
    ff = find_ffmpeg()
    if not ff or not list_frames(frames_dir):
        return None
    cmd = [ff, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", os.path.join(frames_dir, "%05d.png"),
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", str(crf), "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", out_path]
    try:
        subprocess.run(cmd, check=True, timeout=600)
        return out_path
    except Exception:
        return None


def probe_video(path):
    """(frames, fps, width, height) of a video via ffprobe, or None."""
    from ..platform_util import find_ffprobe
    fp = find_ffprobe()
    if not fp:
        return None
    try:
        out = subprocess.run([fp, "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
                              "stream=nb_read_frames,r_frame_rate,width,height", "-of", "csv=p=0", path],
                             capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120).stdout.strip().split(",")
        w, h, rate, n = int(out[0]), int(out[1]), out[2], int(out[3])
        num, den = rate.split("/")
        return n, float(num) / float(den), w, h
    except Exception:
        return None
