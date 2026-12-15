"""RT 3D VP Studio v0.7.1 — canonical camera track + pluggable exporters.

Canonical track (what the 3D Stage renders with):
    world: Three.js right-handed, Y-up, metres
    c2w_gl: 4x4 camera-to-world, OpenGL camera axes (x right, y up, looks down -z)
    fov: vertical field of view in degrees, square pixels, principal point at the image centre

Most camera-controlled video models (CameraCtrl, AC3D, RealEstate10K-trained DiTs, ...) expect the
OpenCV camera convention (x right, y DOWN, looks down +z). `gl_to_cv` converts between the two.
"""
import math

import numpy as np

GL_TO_CV = np.diag([1.0, -1.0, -1.0, 1.0])


def c2w_from_threejs_elements(elements):
    """Three.js Matrix4.elements is column-major -> 4x4 row-major numpy array."""
    return np.asarray(elements, dtype=np.float64).reshape(4, 4).T


def euler_yxz_deg_from_matrix(R):
    """Inverse of Ry @ Rx @ Rz (Three.js 'YXZ' order). Returns [x, y, z] in degrees."""
    R = np.asarray(R, dtype=np.float64)
    x = math.asin(max(-1.0, min(1.0, -R[1, 2])))
    if abs(R[1, 2]) < 0.9999999:
        y = math.atan2(R[0, 2], R[2, 2])
        z = math.atan2(R[1, 0], R[1, 1])
    else:  # gimbal lock
        y = math.atan2(-R[2, 0], R[0, 0])
        z = 0.0
    return [math.degrees(x), math.degrees(y), math.degrees(z)]


def matrix_from_euler_yxz_deg(rx, ry, rz):
    rx, ry, rz = math.radians(rx), math.radians(ry), math.radians(rz)
    cx, sx, cy, sy, cz, sz = math.cos(rx), math.sin(rx), math.cos(ry), math.sin(ry), math.cos(rz), math.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    return Ry @ Rx @ Rz


def gl_to_cv(c2w_gl):
    """OpenGL/Three.js camera-to-world -> OpenCV camera-to-world (same world frame)."""
    return np.asarray(c2w_gl, dtype=np.float64) @ GL_TO_CV


def intrinsics(fov_v_deg, width, height):
    fy = (height * 0.5) / math.tan(math.radians(max(1e-3, fov_v_deg)) * 0.5)
    fx = fy
    return np.array([[fx, 0.0, width * 0.5], [0.0, fy, height * 0.5], [0.0, 0.0, 1.0]], dtype=np.float64)


def focal_mm_full_frame(fov_v_deg, sensor_h_mm=24.0):
    return (sensor_h_mm * 0.5) / math.tan(math.radians(max(1e-3, fov_v_deg)) * 0.5)


def relative_to_first(c2w_list):
    """Express every pose relative to the first camera (first pose becomes identity)."""
    if not c2w_list:
        return []
    inv0 = np.linalg.inv(c2w_list[0])
    return [inv0 @ c for c in c2w_list]


def normalize_translation_scale(c2w_list, mode="max"):
    """Scale camera positions. mode: none | max (max |t| = 1) | first_step (|t1 - t0| = 1)."""
    if mode in (None, "", "none") or len(c2w_list) < 2:
        return [np.array(c, dtype=np.float64) for c in c2w_list], 1.0
    ts = np.stack([c[:3, 3] for c in c2w_list])
    if mode == "first_step":
        ref = float(np.linalg.norm(ts[1] - ts[0]))
    else:
        ref = float(np.max(np.linalg.norm(ts - ts[0], axis=1)))
    if ref < 1e-9:
        return [np.array(c, dtype=np.float64) for c in c2w_list], 1.0
    s = 1.0 / ref
    out = []
    for c in c2w_list:
        c2 = np.array(c, dtype=np.float64)
        c2[:3, 3] = ts[0] + (c2[:3, 3] - ts[0]) * s
        out.append(c2)
    return out, s


def plucker_embedding(K, c2w_cv_list, height, width, downsample=8):
    """CameraCtrl-style Plücker ray embedding: [F, 6, h, w] with channels (o x d, d), d normalised.
    K is given at full resolution; rays are sampled at pixel centres of the downsampled grid."""
    h = max(1, int(round(height / downsample)))
    w = max(1, int(round(width / downsample)))
    js, is_ = np.meshgrid(np.arange(h, dtype=np.float64), np.arange(w, dtype=np.float64), indexing="ij")
    u = (is_ + 0.5) * (width / w)
    v = (js + 0.5) * (height / h)
    Kinv = np.linalg.inv(K)
    pix = np.stack([u, v, np.ones_like(u)], axis=-1)  # h,w,3
    dirs_cam = pix @ Kinv.T
    out = np.zeros((len(c2w_cv_list), 6, h, w), dtype=np.float32)
    for f, c2w in enumerate(c2w_cv_list):
        R = c2w[:3, :3]
        o = c2w[:3, 3]
        d = dirs_cam @ R.T
        d = d / np.linalg.norm(d, axis=-1, keepdims=True)
        m = np.cross(np.broadcast_to(o, d.shape), d)
        out[f, :3] = np.moveaxis(m, -1, 0)
        out[f, 3:] = np.moveaxis(d, -1, 0)
    return out


def realestate10k_text(K, c2w_cv_list, width, height, fps, source="rt3dvp://shot"):
    """RealEstate10K camera file: first line = source URL, then per frame:
    timestamp_us fx fy cx cy 0 0 w2c[0,:] w2c[1,:] w2c[2,:]  (normalised intrinsics, OpenCV w2c 3x4 row-major)."""
    lines = [source]
    fx, fy, cx, cy = K[0, 0] / width, K[1, 1] / height, K[0, 2] / width, K[1, 2] / height
    for f, c2w in enumerate(c2w_cv_list):
        w2c = np.linalg.inv(c2w)[:3, :4]
        ts = int(round(f * 1e6 / max(1, fps)))
        vals = [ts, fx, fy, cx, cy, 0.0, 0.0] + [float(x) for x in w2c.reshape(-1)]
        lines.append(" ".join(str(vals[0]) if i == 0 else f"{v:.9g}" for i, v in enumerate(vals)))
    return "\n".join(lines) + "\n"


EXPORT_FORMATS = ("opencv_c2w_json", "opencv_w2c_json", "opengl_c2w_json", "realestate10k_txt", "plucker")


def build_exports(c2w_gl_list, fov_list, width, height, fps, relative=True, scale_mode="none"):
    """Returns dict with the canonical + converted matrices used by camera_data and the Camera Export node."""
    c2w_gl = [np.asarray(c, dtype=np.float64) for c in c2w_gl_list]
    c2w_cv = [gl_to_cv(c) for c in c2w_gl]
    if relative:
        c2w_cv = relative_to_first(c2w_cv)
    c2w_cv, scale = normalize_translation_scale(c2w_cv, scale_mode)
    K = intrinsics(float(fov_list[0]) if len(fov_list) else 50.0, width, height)
    return {"c2w_cv": c2w_cv, "K": K, "scale": scale}
