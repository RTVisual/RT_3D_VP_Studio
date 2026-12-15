"""RT 3D VP Studio v0.7.1 — adapter nodes on top of Shots out's camera_data.

These read the canonical camera track / probe data that Shots out puts into CAMERA_DATA and convert it into the
formats current video models consume. Shots out's own outputs (and therefore existing workflows) are unchanged.
"""
import json

import numpy as np

from . import camera_exporters as cx
from . import shot_spec as ss


def _c2w_gl_list(camera_data):
    mats = camera_data.get("extrinsics_c2w") if isinstance(camera_data, dict) else None
    if isinstance(mats, list) and mats:
        return [np.asarray(m, dtype=np.float64) for m in mats]
    traj = (camera_data or {}).get("trajectory") or []
    out = []
    for t in traj:
        M = np.eye(4)
        M[:3, :3] = cx.matrix_from_euler_yxz_deg(*t["rotation"])
        M[:3, 3] = t["position"]
        out.append(M)
    return out


def _fovs(camera_data):
    traj = (camera_data or {}).get("trajectory") or []
    if traj:
        return [float(t.get("fov", 50.0)) for t in traj]
    return [float((camera_data or {}).get("fov", 50.0))]


def _torch(x):
    try:
        import torch
        return torch.from_numpy(np.ascontiguousarray(x))
    except Exception:
        return x


class RTCameraExportNode:
    """CAMERA_DATA -> OpenCV / OpenGL matrices JSON, RealEstate10K txt, Plücker embedding."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "camera_data": ("CAMERA_DATA",),
                "format": (list(cx.EXPORT_FORMATS), {"default": "opencv_c2w_json"}),
                "relative_to_first": ("BOOLEAN", {"default": True}),
                "scale_normalize": (["none", "max", "first_step"], {"default": "none"}),
                "plucker_downsample": ("INT", {"default": 8, "min": 1, "max": 64}),
            }
        }

    RETURN_TYPES = ("STRING", "PLUCKER_EMBEDDING", "CAMERA_DATA")
    RETURN_NAMES = ("text", "plucker", "camera_data")
    FUNCTION = "export"
    CATEGORY = "RT 3D VP Studio"

    def export(self, camera_data, format="opencv_c2w_json", relative_to_first=True, scale_normalize="none", plucker_downsample=8):
        cd = camera_data if isinstance(camera_data, dict) else {}
        W, H, fps = int(cd.get("width", 1280)), int(cd.get("height", 720)), int(cd.get("fps", 24))
        c2w_gl = _c2w_gl_list(cd)
        if not c2w_gl:
            raise ValueError("camera_data has no camera track (connect 🎬Shots out → camera_data)")
        fovs = _fovs(cd)
        if format == "opengl_c2w_json":
            mats = cx.relative_to_first(c2w_gl) if relative_to_first else c2w_gl
            mats, scale = cx.normalize_translation_scale(mats, scale_normalize)
            c2w_cv = [cx.gl_to_cv(m) for m in mats]
        else:
            exp = cx.build_exports(c2w_gl, fovs, W, H, fps, relative=relative_to_first, scale_mode=scale_normalize)
            c2w_cv, scale = exp["c2w_cv"], exp["scale"]
            mats = c2w_cv
        K = cx.intrinsics(fovs[0], W, H)
        if format == "realestate10k_txt":
            text = cx.realestate10k_text(K, c2w_cv, W, H, fps)
        elif format == "opencv_w2c_json":
            text = json.dumps({"convention": "opencv_w2c", "K": K.tolist(), "width": W, "height": H, "fps": fps,
                               "scale": scale, "w2c": [np.linalg.inv(m).tolist() for m in c2w_cv]})
        elif format == "opengl_c2w_json":
            text = json.dumps({"convention": "opengl_c2w", "K": K.tolist(), "width": W, "height": H, "fps": fps,
                               "scale": scale, "c2w": [m.tolist() for m in mats]})
        else:
            text = json.dumps({"convention": "opencv_c2w", "K": K.tolist(), "width": W, "height": H, "fps": fps,
                               "scale": scale, "c2w": [m.tolist() for m in c2w_cv]})
        plucker = cx.plucker_embedding(K, c2w_cv, H, W, downsample=int(plucker_downsample))
        out_cd = dict(cd)
        out_cd["export"] = {"format": format, "relative_to_first": bool(relative_to_first), "scale_normalize": scale_normalize, "scale": scale}
        return (text, _torch(plucker), out_cd)


class RTShotSpecNode:
    """camera_data -> structured shot spec JSON, prompt, regional prompts, 2D tracks, OpenPose keypoints."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "camera_data": ("CAMERA_DATA",),
                "language": (["en", "zh"], {"default": "en"}),
            },
            "optional": {
                "prompt_prefix": ("STRING", {"default": "", "multiline": True}),
            },
        }

    RETURN_TYPES = ("STRING", "STRING", "STRING", "STRING", "POSE_KEYPOINT")
    RETURN_NAMES = ("shot_spec_json", "prompt", "regional_prompts_json", "tracks_json", "pose_keypoints")
    FUNCTION = "spec"
    CATEGORY = "RT 3D VP Studio"

    def spec(self, camera_data, language="en", prompt_prefix=""):
        cd = camera_data if isinstance(camera_data, dict) else {}
        spec = cd.get("shot_spec") or {}
        prompt = spec.get("prompt_zh" if language == "zh" else "prompt_en") or cd.get("shot_prompt") or ""
        if prompt_prefix and prompt_prefix.strip():
            prompt = prompt_prefix.strip() + (" " if language == "en" else "") + prompt
        tracks = cd.get("tracks_2d") or []
        tracks_json = json.dumps([t["points"] for t in tracks])
        return (
            json.dumps(spec, ensure_ascii=False, indent=2),
            prompt,
            json.dumps(spec.get("regional_prompts") or [], ensure_ascii=False),
            tracks_json,
            cd.get("openpose") or [],
        )


V07_NODE_CLASS_MAPPINGS = {
    "RTCameraExport": RTCameraExportNode,
    "RTShotSpec": RTShotSpecNode,
}
V07_NODE_DISPLAY_NAME_MAPPINGS = {
    "RTCameraExport": "🎞️Camera Export",
    "RTShotSpec": "📝Shot Spec",
}
