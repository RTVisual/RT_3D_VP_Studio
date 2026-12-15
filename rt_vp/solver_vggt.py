"""RT 3D VP Studio v0.7.1 — feed-forward 3D camera solve with VGGT (facebookresearch/vggt).

Install (optional):  pip install --no-deps git+https://github.com/facebookresearch/vggt.git
Weights:             ComfyUI/models/vggt/model.pt  (HuggingFace facebook/VGGT-1B, non-commercial licence;
                     facebook/VGGT-1B-Commercial for commercial use)

Output convention: Three.js world (Y up, metres). VGGT's world is the first camera (OpenCV); we rotate it so the
first camera is level and looks down -Z, then scale so the median scene depth of the first frame equals
`scene_scale_m`, and place the first camera at `origin`. Gravity is unknown to VGGT, so a tilted first frame
produces a tilted world — level it in the Stage if needed.
"""
import math
import os
import struct

import numpy as np

from .camera_exporters import GL_TO_CV, euler_yxz_deg_from_matrix

_MODEL = {"m": None, "path": None}
W_CV_TO_THREE = np.diag([1.0, -1.0, -1.0, 1.0])  # rotate the OpenCV world 180° about X -> Y up, first cam looks -Z


def available():
    try:
        import vggt  # noqa: F401
        return weights_path() is not None
    except Exception:
        return False


def weights_path():
    cands = []
    try:
        import folder_paths
        cands.append(os.path.join(folder_paths.models_dir, "vggt", "model.pt"))
    except Exception:
        pass
    env = os.environ.get("RT_VP_VGGT_WEIGHTS")
    if env:
        cands.insert(0, env)
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


def _load_model(device):
    import torch
    from vggt.models.vggt import VGGT
    path = weights_path()
    if path is None:
        raise RuntimeError("VGGT weights not found: put model.pt into ComfyUI/models/vggt/ (HuggingFace facebook/VGGT-1B)")
    if _MODEL["m"] is None or _MODEL["path"] != path:
        m = VGGT()
        sd = torch.load(path, map_location="cpu", weights_only=True)
        m.load_state_dict(sd)
        m.eval()
        _MODEL["m"], _MODEL["path"] = m, path
    return _MODEL["m"].to(device)


def _preprocess(frames_np, target_w=518):
    """[S,H,W,3] float 0..1 -> torch [S,3,h,518] with h a multiple of 14 (aspect preserved)."""
    import torch
    import torch.nn.functional as F
    t = torch.from_numpy(np.ascontiguousarray(frames_np[..., :3])).permute(0, 3, 1, 2).float()
    H, W = t.shape[-2:]
    h = max(14, int(round(H * target_w / W / 14.0)) * 14)
    return F.interpolate(t, size=(h, target_w), mode="bilinear", align_corners=False, antialias=True).clamp(0, 1)


def _interp_tracks(key_idx, key_pos, key_rot, key_fov, n):
    """Linear position / unwrapped-Euler rotation / FOV interpolation from solved keyframes to every frame."""
    key_rot = np.array(key_rot, dtype=np.float64)
    for j in range(3):
        key_rot[:, j] = np.degrees(np.unwrap(np.radians(key_rot[:, j])))
    frames = np.arange(n)
    pos = np.stack([np.interp(frames, key_idx, np.array(key_pos)[:, j]) for j in range(3)], 1)
    rot = np.stack([np.interp(frames, key_idx, key_rot[:, j]) for j in range(3)], 1)
    fov = np.interp(frames, key_idx, np.array(key_fov))
    return pos, rot, fov


SH_C0 = 0.28209479177387814


def _write_ply(path, pts, cols, sigma):
    """A standard 3DGS PLY (degree-0 SH, logit opacity, log scales, wxyz rotation), so every splat reader (Spark,
    SuperSplat, gsplat tools) draws the cloud the same way. `comment rt_vp_world_aligned`: already in Stage world
    coordinates (no 3DGS flip / recentre). sigma: per-point Gaussian size in metres."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    n = len(pts)
    names = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2",
             "rot_0", "rot_1", "rot_2", "rot_3"]
    header = ("ply\nformat binary_little_endian 1.0\ncomment rt_vp_world_aligned\nelement vertex %d\n" % n
              + "".join(f"property float {k}\n" for k in names) + "end_header\n").encode("ascii")
    rec = np.zeros(n, dtype=[(k, "<f4") for k in names])
    rec["x"], rec["y"], rec["z"] = pts[:, 0], pts[:, 1], pts[:, 2]
    dc = (np.clip(cols, 0.0, 1.0) - 0.5) / SH_C0
    rec["f_dc_0"], rec["f_dc_1"], rec["f_dc_2"] = dc[:, 0], dc[:, 1], dc[:, 2]
    rec["opacity"] = np.log(0.85 / 0.15)  # logit(0.85), the loader's default for plain point clouds
    ls = np.log(np.clip(sigma, 1e-4, 10.0))
    rec["scale_0"], rec["scale_1"], rec["scale_2"] = ls, ls, ls
    rec["rot_0"] = 1.0
    with open(path, "wb") as f:
        f.write(header)
        f.write(rec.tobytes())


def solve(frames_np, fps=24, max_frames=48, scene_scale_m=4.0, origin=(0.0, 1.25, 3.8),
          export_point_cloud=True, ply_path=None, max_points=200000, log=print):
    """frames_np: [F,H,W,3] float 0..1. Returns dict with per-frame pos/rot(deg, YXZ)/fov and diagnostics."""
    import torch
    n = int(frames_np.shape[0])
    if n < 2:
        raise ValueError("VGGT solver needs at least 2 frames")
    key_idx = np.unique(np.round(np.linspace(0, n - 1, min(n, max(2, int(max_frames))))).astype(int))
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if (device == "cuda" and torch.cuda.get_device_capability()[0] >= 8) else torch.float16
    imgs = _preprocess(frames_np[key_idx]).to(device)
    model = _load_model(device)
    from vggt.utils.pose_enc import pose_encoding_to_extri_intri
    try:
        with torch.no_grad():
            with torch.autocast(device_type="cuda", dtype=dtype, enabled=(device == "cuda")):
                pred = model(imgs)
            extr, intr = pose_encoding_to_extri_intri(pred["pose_enc"], imgs.shape[-2:])
        extr = extr[0].float().cpu().numpy()            # [S,3,4] OpenCV w2c, first ~ identity
        intr = intr[0].float().cpu().numpy()            # [S,3,3]
        depth = pred["depth"][0, ..., 0].float().cpu().numpy()       # [S,h,w]
        dconf = pred["depth_conf"][0].float().cpu().numpy()
        wpts = pred["world_points"][0].float().cpu().numpy()          # [S,h,w,3] in VGGT world (OpenCV)
        wconf = pred["world_points_conf"][0].float().cpu().numpy()
    finally:
        try:
            _MODEL["m"].to("cpu")
            if device == "cuda":
                torch.cuda.empty_cache()
        except Exception:
            pass
    h = imgs.shape[-2]
    d0 = depth[0][dconf[0] >= np.quantile(dconf[0], 0.5)]
    median_depth = float(np.median(d0)) if d0.size else 1.0
    s = float(scene_scale_m) / max(1e-6, median_depth)
    T0 = np.eye(4)
    T0[:3, 3] = np.asarray(origin, dtype=np.float64)
    key_pos, key_rot, key_fov = [], [], []
    for k in range(len(key_idx)):
        w2c = np.eye(4)
        w2c[:3, :4] = extr[k]
        c2w_cv = np.linalg.inv(w2c)
        c2w_cv[:3, 3] *= s
        c2w_three = T0 @ W_CV_TO_THREE @ c2w_cv @ GL_TO_CV
        key_pos.append(c2w_three[:3, 3].tolist())
        key_rot.append(euler_yxz_deg_from_matrix(c2w_three[:3, :3]))
        fy = float(intr[k][1, 1])
        key_fov.append(math.degrees(2.0 * math.atan((h * 0.5) / max(1e-6, fy))))
    pos, rot, fov = _interp_tracks(key_idx, key_pos, key_rot, key_fov, n)
    out = {
        "positions": pos.tolist(), "rotations": rot.tolist(), "fovs": fov.tolist(),
        "key_frames": key_idx.tolist(), "scale_factor": s, "median_depth_model_units": median_depth,
        "fov_mean": float(np.mean(key_fov)), "point_cloud": None,
    }
    if export_point_cloud and ply_path:
        pts = wpts.reshape(-1, 3)
        conf = wconf.reshape(-1)
        cols = imgs.permute(0, 2, 3, 1).float().cpu().numpy().reshape(-1, 3)
        # each point's pixel footprint at its depth (metres): neighbouring splats just touch
        foot = (np.abs(depth) * s / np.maximum(intr[:, 1, 1], 1e-6)[:, None, None]).reshape(-1)
        keep = conf >= np.quantile(conf, 0.5)
        pts, cols, foot = pts[keep], cols[keep], foot[keep]
        if len(pts) > max_points:
            sel = np.random.default_rng(0).choice(len(pts), max_points, replace=False)
            pts, cols, foot = pts[sel], cols[sel], foot[sel]
            foot = foot * np.sqrt(int(keep.sum()) / max_points)  # thinned: wider splats close the gaps
        hom = np.concatenate([pts * s, np.ones((len(pts), 1))], 1)
        pts_three = (T0 @ W_CV_TO_THREE @ hom.T).T[:, :3]
        _write_ply(ply_path, pts_three.astype(np.float32), cols, (0.6 * foot).astype(np.float32))
        out["point_cloud"] = {"path": ply_path, "points": int(len(pts_three))}
    return out
