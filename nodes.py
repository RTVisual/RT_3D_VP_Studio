import os
import json
import math
import re
import struct
import zlib
import tempfile
import subprocess
import numpy as np


import base64
import io
import threading
import uuid
import time

# 0.8.1: the stage scene pipeline lives in the kernel (rt_vp/stage.py), shared with the standalone host
from .rt_vp.stage import (  # noqa: E402,F401  (re-exported: other modules and older imports use these names)
    _json_default_serializer, _json_safe_deepcopy, rt_unpack_scene_obj, normalize_rt_time_data,
    _rt_ply_world_aligned, SceneAssetImporter, SceneKeyframeStudioNode, StageBuilder,
)


# 0.8.1: the Shots out render protocol lives in the kernel (rt_vp/shots.py), shared with the standalone host
from .rt_vp.shots import (  # noqa: E402,F401  (re-exported)
    _PENDING_WEBGL_RENDER_EVENTS, _PENDING_WEBGL_RENDER_RESULTS, _PENDING_WEBGL_LOCK, _DATAURL_NP_CACHE,
    _DATAURL_NP_CACHE_MAX, _LAST_SHOT_SPECS, _RT_LAYER_MASK_PALETTE, _RT_DECODE_CACHE,
    receive_webgl_shots_render_payload, get_last_shot_specs, _rt_wait_for_render_result, _rt_norm_pass,
    _rt_pass_slot_span, _rt_scene_layers, _rt_resolve_layer, _rt_layer_mask, _rt_resolve_quality,
    _rt_request_pathtraces, _rt_decode_render_item, _rt_augment_camera_data, _rt_remember_shot_spec,
    parse_shots_config, stage_frame_info, apply_linked_slots, build_render_request,
)


def _rt_linked_output_slots(prompt, unique_id):
    """Set of this node's output slot indices referenced by any node in the prompt (None if unknown)."""
    if not isinstance(prompt, dict) or unique_id is None:
        return None
    uid = str(unique_id)
    slots = set()
    for nd in prompt.values():
        if not isinstance(nd, dict):
            continue
        for v in (nd.get("inputs") or {}).values():
            if isinstance(v, (list, tuple)) and len(v) == 2 and str(v[0]) == uid and isinstance(v[1], int):
                slots.add(int(v[1]))
    return slots


def _rt_render_shots(render_req, scene_dict):
    """Browser tab first (if one is connected), headless Chrome otherwise. Returns (result|None, errors).

    Path-traced requests go straight to headless Chrome: there they run on the discrete GPU (rt_vp/headless.py), and
    minutes of path tracing would otherwise freeze the editor tab. RT_VP_RENDER_BACKEND=browser still forces the tab."""
    backend = os.environ.get("RT_VP_RENDER_BACKEND", "auto").strip().lower()
    if backend == "auto" and _rt_request_pathtraces(render_req):
        backend = "headless"
    errors = []
    res = None
    try:
        from server import PromptServer
        inst = PromptServer.instance
    except Exception:
        inst = None
    # v0.7.4: RT Monitor windows connect to /ws as "rt-monitor-*" viewers — they never render, so don't wait on them
    n_clients = sum(1 for sid in (getattr(inst, "sockets", {}) or {}) if not str(sid).startswith("rt-monitor-")) if inst is not None else 0
    if backend in ("auto", "browser") and inst is not None and n_clients > 0:
        try:
            inst.send_sync("RT_SHOTS_OUT_RENDER_REQUEST", render_req)
            res = _rt_wait_for_render_result(render_req["request_id"], float(os.environ.get("RT_VP_BROWSER_TIMEOUT", 600)), expected_answers=n_clients)
        except Exception as e:
            errors.append(f"browser: {e}")
            res = None
        if not (isinstance(res, dict) and res.get("status") == "ok"):
            errors.append("browser: no stage rendered the request")
            res = None
    elif backend == "browser":
        errors.append("browser: no ComfyUI tab connected")
    if res is None and backend in ("auto", "headless") and inst is not None:
        try:
            from .rt_vp import headless as _headless
            hreq = dict(render_req)
            hreq["request_id"] = f"{render_req['request_id']}_h"
            res = _headless.render_headless(hreq, _json_safe_deepcopy(scene_dict), _rt_wait_for_render_result)
            if res is None:
                errors.append("headless: no result")
        except Exception as e:
            errors.append(f"headless: {e}")
            res = None
    return res, errors


def _rt_has_array_payload(obj, depth=0):
    """True if a (nested) container holds tensors / numpy arrays (AUDIO, IMAGE dicts, LATENT, ...)."""
    if depth > 4:
        return False
    if hasattr(obj, "detach") or isinstance(obj, np.ndarray):
        return True
    if isinstance(obj, dict):
        return any(_rt_has_array_payload(v, depth + 1) for v in obj.values())
    if isinstance(obj, (list, tuple)):
        return any(_rt_has_array_payload(v, depth + 1) for v in obj[:8])
    return False


def _rt_route_value(value):
    """v0.7.3: value routed by Select Case / PassThrough.
    Plain JSON-like dicts (SCENE_DATA, CAMERA_DATA, ...) get an independent copy so downstream edits never leak back;
    anything carrying tensors/arrays (AUDIO, VIDEO components, LATENT, ...) is passed through untouched.
    (The previous JSON round-trip turned an AUDIO waveform into a Python list of tens of millions of floats:
    ~20 s per run and the output was no longer a tensor.)"""
    if not isinstance(value, dict) or _rt_has_array_payload(value):
        return value
    try:
        import copy
        return copy.deepcopy(value)
    except Exception:
        return value


MODEL_3D_TYPES_STR = "FILE_3D,FILE_3D_GLB,FILE_3D_FBX,FILE_3D_OBJ,FILE_3D_STL,FILE_3D_USDZ,MODEL_3D,MESH,TRIMESH,GLB,FBX,OBJ,PLY,SPLAT,3D_MODEL,STRING"


class _FlexibleStageInType(str):
    def __ne__(self, other):
        if isinstance(other, str):
            for tok in other.split(","):
                if tok.strip().upper() in ("TIME_DATA", "CAMERA_DATA", "RT_CAMERA_CONTROL", "CAMERA_CONTROL"):
                    return True
        return False

    def __eq__(self, other):
        return not self.__ne__(other)


FLEX_STAGE_IN_TYPE = _FlexibleStageInType("SCENE_DATA," + MODEL_3D_TYPES_STR)
FLEX_MODEL_3D_TYPE = FLEX_STAGE_IN_TYPE


class _DynamicStageOptionalDict(dict):
    def __contains__(self, key):
        if super().__contains__(key):
            return True
        if isinstance(key, str):
            if key.startswith("stage_in") or key.startswith("scene_in") or key.startswith("model_3d_in"):
                return True
            if key.startswith("camera_control"):
                return True
        return False

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        if isinstance(key, str):
            if key.startswith("stage_in") or key.startswith("scene_in") or key.startswith("model_3d_in"):
                return (FLEX_STAGE_IN_TYPE, {"forceInput": True})
            if key.startswith("camera_control"):
                return ("RT_CAMERA_CONTROL", {"forceInput": True})
        raise KeyError(key)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        return default
from PIL import Image

try:
    import folder_paths
except ImportError:
    folder_paths = None


class CameraControlNode:
    """
    ComfyUI Node: 🎥Camera Control (RTCameraControl) — v0.2.9
    Features:
    - Row 1: Centered `target` button to pick a 3D target object in the connected 🏛️3D Stage panel.
    - Rows 2-3: Camera-specific `start` and `end` frame range.
    - Row 4: `value` dropdown (`cam_pos_x/y/z`, `cam_rot_x/y/z`, `cam_fov`, `cam_focus`) + `-` button + `override` checkbox,
      dynamically spawning matching input ports (connectable to 📈Curves `curve_values`) and numeric sliders.
    - Below `value`: `motion_script` dropdown (target-based motion algorithms) + `override` checkbox.
    - Bottom rows: `strength` and `speed` sliders.
    - Outputs `camera_control` (CAMERA_CONTROL) containing `start`, `end`, `target`, channel values/curves, and motion script parameters.
    """
    MOTION_SCRIPTS = [
        "reset (重置)",
        "dolly_in (推镜)",
        "dolly_out (拉镜)",
        "orbit (环绕)",
        "pan_left (左摇)",
        "pan_right (右摇)",
        "pedestal (升降)",
        "tilt_up (上仰)",
        "tilt_down (下俯)",
        "follow (跟随)",
        "hitchcock (希区柯克变焦)",
        "shake (手持晃动)",
        "handheld_breath (呼吸感手持)",
        "impact_shake (冲击震动)",
        "pov_head (第一人称视角)",
        "wide_to_closeup (全景推近景)",
        "medium_to_closeup (中景推近景)",
        "ots_left_to_right (过肩左移右)",
        "low_to_eye_orbit (低角度升至平视环绕)",
        "reset",
        "dolly_in",
        "dolly_out",
        "orbit",
        "pan_left",
        "pan_right",
        "pedestal",
        "tilt_up",
        "tilt_down",
        "follow",
        "hitchcock",
        "shake",
        "handheld_breath",
        "impact_shake",
        "pov_head",
        "wide_to_closeup",
        "medium_to_closeup",
        "ots_left_to_right",
        "low_to_eye_orbit",
    ]

    VALUE_CHANNELS = [
        "cam_pos_x",
        "cam_pos_y",
        "cam_pos_z",
        "cam_rot_x",
        "cam_rot_y",
        "cam_rot_z",
        "cam_fov",
        "Focus",
        "cam_focus",
    ]

    @classmethod
    def INPUT_TYPES(cls):
        opt = {
            "camera_solver": ("CAMERA_DATA", {"forceInput": True}),
            "value_override": ("BOOLEAN", {"default": False}),
            "motion_override": ("BOOLEAN", {"default": False}),
            "cc_config_json": ("STRING", {"default": "{}", "multiline": True}),
        }
        for ch in cls.VALUE_CHANNELS:
            opt[ch] = ("FLOAT", {"forceInput": True})
        return {
            "required": {
                "start": ("INT", {"default": 0, "min": 0, "max": 10000, "step": 1}),
                "end": ("INT", {"default": 120, "min": 1, "max": 10000, "step": 1}),
                "motion_script": (cls.MOTION_SCRIPTS, {"default": "reset (重置)"}),
                "strength": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 10.0, "step": 0.1}),
                "speed": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 10.0, "step": 0.1}),
            },
            "optional": opt,
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    RETURN_TYPES = ("RT_CAMERA_CONTROL", "CAMERA_DATA", "CAMERA_MATRICES")
    RETURN_NAMES = ("camera_control", "camera_data", "camera_matrices")
    FUNCTION = "control_camera"
    CATEGORY = "RT 3D VP Studio"

    @staticmethod
    def _parse_channel_to_list(val):
        if val is None:
            return None
        if hasattr(val, "detach") and hasattr(val, "cpu"):
            try:
                val = val.detach().cpu().numpy()
            except Exception:
                pass
        if isinstance(val, np.ndarray):
            return [float(x) for x in val.flatten()]
        if isinstance(val, (list, tuple)):
            res = []
            for item in val:
                try:
                    res.append(float(item))
                except (ValueError, TypeError):
                    pass
            return res if res else None
        if isinstance(val, (int, float)):
            return [float(val)]
        if isinstance(val, str):
            s = val.strip()
            if s.startswith("[") and s.endswith("]"):
                try:
                    parsed = json.loads(s)
                    if isinstance(parsed, list):
                        return [float(x) for x in parsed]
                except Exception:
                    pass
            pattern = re.findall(r"(\d+)\s*:\s*\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)", s)
            if pattern:
                kf_dict = {int(f): float(v) for f, v in pattern}
                max_f = max(kf_dict.keys())
                res = []
                sorted_frames = sorted(kf_dict.keys())
                for f in range(max_f + 1):
                    if f in kf_dict:
                        res.append(kf_dict[f])
                    else:
                        prev_f = max([k for k in sorted_frames if k <= f], default=sorted_frames[0])
                        next_f = min([k for k in sorted_frames if k >= f], default=sorted_frames[-1])
                        if prev_f == next_f:
                            res.append(kf_dict[prev_f])
                        else:
                            t = (f - prev_f) / float(next_f - prev_f)
                            interp = (1.0 - t) * kf_dict[prev_f] + t * kf_dict[next_f]
                            res.append(float(interp))
                return res
            if "," in s:
                try:
                    return [float(x.strip()) for x in s.split(",") if x.strip()]
                except Exception:
                    pass
            try:
                return [float(s)]
            except Exception:
                pass
        return None

    @staticmethod
    def _euler_xyz_to_rotation_matrix(rx_deg, ry_deg, rz_deg):
        rx, ry, rz = math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)
        cx, sx = math.cos(rx), math.sin(rx)
        cy, sy = math.cos(ry), math.sin(ry)
        cz, sz = math.cos(rz), math.sin(rz)

        Rx = np.array([[1.0, 0.0, 0.0],
                       [0.0, cx, -sx],
                       [0.0, sx, cx]], dtype=np.float32)

        Ry = np.array([[cy, 0.0, sy],
                       [0.0, 1.0, 0.0],
                       [-sy, 0.0, cy]], dtype=np.float32)

        Rz = np.array([[cz, -sz, 0.0],
                       [sz, cz, 0.0],
                       [0.0, 0.0, 1.0]], dtype=np.float32)

        return Rx @ Ry @ Rz

    def control_camera(
        self,
        start=0,
        end=120,
        motion_script="reset",
        strength=1.0,
        speed=1.0,
        cam_pos_x=None, cam_pos_y=None, cam_pos_z=None,
        cam_rot_x=None, cam_rot_y=None, cam_rot_z=None,
        cam_fov=None, cam_focus=None,
        cc_config_json="{}",
        **kwargs
    ):
        cfg = {}
        if isinstance(cc_config_json, str) and cc_config_json.strip():
            try:
                cfg = json.loads(cc_config_json)
            except Exception:
                cfg = {}

        start_f = max(0, int(cfg.get("start", start) if cfg.get("start") is not None else start))
        end_f = max(start_f + 1, int(cfg.get("end", end) if cfg.get("end") is not None else end))
        value_override = bool(cfg.get("value_override", kwargs.get("value_override", False)))
        motion_override = bool(cfg.get("motion_override", kwargs.get("motion_override", False)))
        motion_script_val = re.split(r"[\s(（]", str(cfg.get("motion_script", motion_script) or "reset").strip())[0] or "reset"
        strength_val = float(cfg.get("strength", strength) if cfg.get("strength") is not None else strength)
        speed_val = float(cfg.get("speed", speed) if cfg.get("speed") is not None else speed)

        target_info = cfg.get("target") if isinstance(cfg.get("target"), dict) else {}
        target_id = str(target_info.get("id", cfg.get("target_id", "")) or "")
        target_name = str(target_info.get("name", cfg.get("target_name", "Target")) or "Target")
        raw_tpos = target_info.get("pos", cfg.get("target_pos", [0.0, 1.22, 0.0]))
        if isinstance(raw_tpos, (list, tuple)) and len(raw_tpos) >= 3:
            target_pos = [float(raw_tpos[0]), float(raw_tpos[1]), float(raw_tpos[2])]
        else:
            target_pos = [0.0, 1.22, 0.0]

        spawned_items = cfg.get("spawned_items") if isinstance(cfg.get("spawned_items"), list) else []
        channel_sliders = {}
        active_channels = []
        for item in spawned_items:
            if isinstance(item, dict) and item.get("name"):
                ch_name = str(item["name"])
                if ch_name == "Focus":
                    ch_name = "cam_focus"
                active_channels.append(ch_name)
                try:
                    channel_sliders[ch_name] = float(item.get("value", 0.0))
                except Exception:
                    channel_sliders[ch_name] = 0.0

        focus_in = cam_focus if cam_focus is not None else kwargs.get("Focus", None)
        raw_inputs = {
            "cam_pos_x": cam_pos_x if cam_pos_x is not None else kwargs.get("cam_pos_x", None),
            "cam_pos_y": cam_pos_y if cam_pos_y is not None else kwargs.get("cam_pos_y", None),
            "cam_pos_z": cam_pos_z if cam_pos_z is not None else kwargs.get("cam_pos_z", None),
            "cam_rot_x": cam_rot_x if cam_rot_x is not None else kwargs.get("cam_rot_x", None),
            "cam_rot_y": cam_rot_y if cam_rot_y is not None else kwargs.get("cam_rot_y", None),
            "cam_rot_z": cam_rot_z if cam_rot_z is not None else kwargs.get("cam_rot_z", None),
            "cam_fov": cam_fov if cam_fov is not None else kwargs.get("cam_fov", None),
            "cam_focus": focus_in,
        }

        raw_channels = {}
        for ch_name, raw_v in raw_inputs.items():
            parsed_v = self._parse_channel_to_list(raw_v)
            if parsed_v is not None:
                raw_channels[ch_name] = parsed_v
                if ch_name not in active_channels:
                    active_channels.append(ch_name)
            elif ch_name in channel_sliders:
                raw_channels[ch_name] = [channel_sliders[ch_name]]
            else:
                raw_channels[ch_name] = None

        # Determine total sequence frames N (at least end_f + 1)
        lengths = [len(lst) for lst in raw_channels.values() if lst is not None]
        N = max([end_f + 1] + lengths) if lengths else max(1, end_f + 1)

        def align_channel(lst, default_val):
            if lst is None:
                return [default_val] * N
            L = len(lst)
            if L == 1:
                return [lst[0]] * N
            if L == N:
                return lst
            if L > N:
                return lst[:N]
            aligned = []
            ratio = (L - 1) / float(max(1, N - 1))
            for i in range(N):
                pos = i * ratio
                idx0 = int(pos)
                idx1 = min(L - 1, idx0 + 1)
                t = pos - idx0
                interp = (1.0 - t) * lst[idx0] + t * lst[idx1]
                aligned.append(float(interp))
            return aligned

        x_list = align_channel(raw_channels["cam_pos_x"], 0.0)
        y_list = align_channel(raw_channels["cam_pos_y"], 0.0 if not value_override else 1.25)
        z_list = align_channel(raw_channels["cam_pos_z"], 0.0 if not value_override else 3.8)
        rx_list = align_channel(raw_channels["cam_rot_x"], 0.0)
        ry_list = align_channel(raw_channels["cam_rot_y"], 0.0)
        rz_list = align_channel(raw_channels["cam_rot_z"], 0.0)
        fov_list = align_channel(raw_channels["cam_fov"], 50.0)
        focus_list = align_channel(raw_channels["cam_focus"], 3.8)

        camera_solver = kwargs.get("camera_solver", None)
        solver_motion = None
        if isinstance(camera_solver, dict):
            if isinstance(camera_solver.get("solver_deltas"), dict):
                solver_motion = _json_safe_deepcopy(camera_solver["solver_deltas"])
            elif isinstance(camera_solver.get("cam_pos_x"), list):
                sx = [float(v) for v in camera_solver.get("cam_pos_x", [0.0])]
                sy = [float(v) for v in camera_solver.get("cam_pos_y", [1.25])]
                sz = [float(v) for v in camera_solver.get("cam_pos_z", [3.8])]
                srx = [float(v) for v in camera_solver.get("cam_rot_x", [-5.2])]
                sry = [float(v) for v in camera_solver.get("cam_rot_y", [0.0])]
                srz = [float(v) for v in camera_solver.get("cam_rot_z", [0.0])]
                x0, y0, z0 = (sx[0] if sx else 0.0), (sy[0] if sy else 1.25), (sz[0] if sz else 3.8)
                rx0, ry0, rz0 = (srx[0] if srx else -5.2), (sry[0] if sry else 0.0), (srz[0] if srz else 0.0)
                solver_motion = {
                    "dx": [round(v - x0, 4) for v in sx],
                    "dy": [round(v - y0, 4) for v in sy],
                    "dz": [round(v - z0, 4) for v in sz],
                    "drx": [round(v - rx0, 3) for v in srx],
                    "dry": [round(v - ry0, 3) for v in sry],
                    "drz": [round(v - rz0, 3) for v in srz],
                }
        elif isinstance(cfg.get("solver_motion"), dict):
            solver_motion = _json_safe_deepcopy(cfg["solver_motion"])

        if isinstance(solver_motion, dict) and isinstance(solver_motion.get("dx"), list) and len(solver_motion["dx"]) > 0:
            s_dx = solver_motion.get("dx", [0.0])
            s_dy = solver_motion.get("dy", [0.0])
            s_dz = solver_motion.get("dz", [0.0])
            s_drx = solver_motion.get("drx", [0.0])
            s_dry = solver_motion.get("dry", [0.0])
            s_drz = solver_motion.get("drz", [0.0])
            def _sample_s(arr, u_val):
                if not arr: return 0.0
                pos = max(0.0, min(float(len(arr) - 1), u_val * float(len(arr) - 1)))
                i0 = int(math.floor(pos))
                i1 = min(len(arr) - 1, i0 + 1)
                fr = pos - i0
                return float(arr[i0]) * (1.0 - fr) + float(arr[i1]) * fr
            for f_idx in range(start_f, min(N, end_f + 1)):
                u_s = float(f_idx - start_f) / float(max(1, end_f - start_f))
                x_list[f_idx] += _sample_s(s_dx, u_s)
                y_list[f_idx] += _sample_s(s_dy, u_s)
                z_list[f_idx] += _sample_s(s_dz, u_s)
                rx_list[f_idx] += _sample_s(s_drx, u_s)
                ry_list[f_idx] += _sample_s(s_dry, u_s)
                rz_list[f_idx] += _sample_s(s_drz, u_s)

        c2w_matrices = np.zeros((N, 4, 4), dtype=np.float32)
        w2c_matrices = np.zeros((N, 4, 4), dtype=np.float32)

        for i in range(N):
            pos_vec = np.array([x_list[i], y_list[i], z_list[i]], dtype=np.float32)
            R = self._euler_xyz_to_rotation_matrix(rx_list[i], ry_list[i], rz_list[i])

            c2w = np.eye(4, dtype=np.float32)
            c2w[:3, :3] = R
            c2w[:3, 3] = pos_vec
            c2w_matrices[i] = c2w

            w2c = np.eye(4, dtype=np.float32)
            w2c[:3, :3] = R.T
            w2c[:3, 3] = -R.T @ pos_vec
            w2c_matrices[i] = w2c

        rt_matrices_np = c2w_matrices
        rt_matrices_list = [c2w_matrices[i].tolist() for i in range(N)]
        w2c_matrices_list = [w2c_matrices[i].tolist() for i in range(N)]

        camera_data = {
            "start": start_f,
            "end": end_f,
            "start_frame": start_f,
            "end_frame": end_f,
            "target": {
                "id": target_id,
                "name": target_name,
                "pos": target_pos,
            },
            "target_id": target_id,
            "target_name": target_name,
            "target_pos": target_pos,
            "value_override": value_override,
            "active_channels": active_channels,
            "channel_sliders": channel_sliders,
            "motion_script": motion_script_val,
            "motion_override": motion_override,
            "strength": strength_val,
            "speed": speed_val,
            "cam_pos_x": x_list if "cam_pos_x" in active_channels else None,
            "cam_pos_y": y_list if "cam_pos_y" in active_channels else None,
            "cam_pos_z": z_list if "cam_pos_z" in active_channels else None,
            "cam_rot_x": rx_list if "cam_rot_x" in active_channels else None,
            "cam_rot_y": ry_list if "cam_rot_y" in active_channels else None,
            "cam_rot_z": rz_list if "cam_rot_z" in active_channels else None,
            "cam_fov": fov_list if "cam_fov" in active_channels else None,
            "cam_focus": focus_list if "cam_focus" in active_channels else None,
            "position": [[x_list[i], y_list[i], z_list[i]] for i in range(N)],
            "rotation": [[rx_list[i], ry_list[i], rz_list[i]] for i in range(N)],
            "fov": fov_list,
            "focus": focus_list,
            "total_frames": N,
            "rt_matrices": rt_matrices_list,
            "camera_matrices": rt_matrices_list,
            "c2w": rt_matrices_list,
            "w2c": w2c_matrices_list,
            "poses": rt_matrices_list,
            "solver_motion": solver_motion,
        }

        camera_matrices_bundle = {
            "poses": rt_matrices_np,
            "c2w": rt_matrices_list,
            "w2c": w2c_matrices_list,
            "fov": fov_list,
            "focus": focus_list,
            "start": start_f,
            "end": end_f,
            "target": camera_data["target"],
            "total_frames": N,
        }

        return (camera_data, camera_matrices_bundle, rt_matrices_np)

class CurvesGeneratorNode:
    """
    ComfyUI Node: Curves (Mathematical Function Generator)
    Generates procedural mathematical curves (sin, cos, tan, linear, smoothstep, bounce, etc.)
    with customizable start/end frame boundaries, step sampling intervals, amplitude min/max,
    cycle frequency, phase shift, and outside behaviors.
    Outputs float value arrays, FizzNodes-compatible schedule strings, and structured keyframe dictionaries.
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "function": ([
                    "sin",
                    "cos",
                    "tan",
                    "linear",
                    "smoothstep",
                    "triangle",
                    "sawtooth",
                    "square",
                    "bounce",
                    "ease_in_quad",
                    "ease_out_quad",
                    "ease_in_out_cubic",
                    "noise"
                ], {"default": "sin"}),
                "start_frame": ("INT", {"default": 0, "min": 0, "max": 10000, "step": 1}),
                "end_frame": ("INT", {"default": 120, "min": 1, "max": 10000, "step": 1}),
                "total_frames": ("INT", {"default": 120, "min": 1, "max": 10000, "step": 1}),
                "step": ("INT", {"default": 1, "min": 1, "max": 120, "step": 1}),
                "min_value": ("FLOAT", {"default": -1.0, "min": -100000.0, "max": 100000.0, "step": 0.1}),
                "max_value": ("FLOAT", {"default": 1.0, "min": -100000.0, "max": 100000.0, "step": 0.1}),
            },
            "optional": {
                "cycles": ("FLOAT", {"default": 1.0, "min": 0.01, "max": 100.0, "step": 0.1}),
                "phase": ("FLOAT", {"default": 0.0, "min": -360.0, "max": 360.0, "step": 5.0}),
                "bias": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 10.0, "step": 0.1}),
                "outside_behavior": ([
                    "clamp",
                    "loop",
                    "pingpong",
                    "constant_min",
                    "constant_zero"
                ], {"default": "clamp"}),
            }
        }

    RETURN_TYPES = ("FLOAT", "STRING", "*", "FLOAT", "FLOAT")
    RETURN_NAMES = ("curve_values", "schedule_string", "curve_dict", "start_val", "end_val")
    FUNCTION = "generate"
    CATEGORY = "RT 3D VP Studio"

    def generate(self, function, start_frame, end_frame, total_frames, step, min_value, max_value,
                 cycles=1.0, phase=0.0, bias=1.0, outside_behavior="clamp"):
        actual_total = max(1, max(total_frames, end_frame + 1))
        span = max(1, end_frame - start_frame)
        step = max(1, step)

        values = []
        sampled_keyframes = []

        for f in range(actual_total):
            if start_frame <= f <= end_frame:
                u = (f - start_frame) / float(span)
            else:
                if outside_behavior == "constant_min":
                    values.append(float(min_value))
                    continue
                elif outside_behavior == "constant_zero":
                    values.append(0.0)
                    continue
                elif outside_behavior == "loop":
                    u = ((f - start_frame) % span) / float(span)
                elif outside_behavior == "pingpong":
                    period = 2 * span
                    rem = (f - start_frame) % period
                    u = rem / float(span) if rem < span else (2 * span - rem) / float(span)
                else:  # clamp
                    u = 0.0 if f < start_frame else 1.0

            phase_rad = math.radians(phase)
            angle = u * 2.0 * math.pi * cycles + phase_rad

            if function == "sin":
                norm_val = 0.5 + 0.5 * math.sin(angle)
            elif function == "cos":
                norm_val = 0.5 + 0.5 * math.cos(angle)
            elif function == "tan":
                # Clamped tangent for graceful transition without numerical explosion
                t_val = math.tan(angle)
                norm_val = 0.5 + 0.5 * math.tanh(t_val)
            elif function == "linear":
                norm_val = (u * cycles + phase / 360.0) % 1.0
            elif function == "smoothstep":
                s_u = (u * cycles + phase / 360.0) % 1.0
                norm_val = s_u * s_u * (3.0 - 2.0 * s_u)
            elif function == "triangle":
                tri_u = (u * cycles + phase / 360.0) % 1.0
                norm_val = 2.0 * tri_u if tri_u < 0.5 else 2.0 * (1.0 - tri_u)
            elif function == "sawtooth":
                norm_val = (u * cycles + phase / 360.0) % 1.0
            elif function == "square":
                sq_u = (u * cycles + phase / 360.0) % 1.0
                norm_val = 1.0 if sq_u < 0.5 else 0.0
            elif function == "bounce":
                norm_val = abs(math.sin(angle))
            elif function == "ease_in_quad":
                e_u = (u * cycles + phase / 360.0) % 1.0
                norm_val = e_u ** 2
            elif function == "ease_out_quad":
                e_u = (u * cycles + phase / 360.0) % 1.0
                norm_val = 1.0 - (1.0 - e_u) ** 2
            elif function == "ease_in_out_cubic":
                e_u = (u * cycles + phase / 360.0) % 1.0
                norm_val = 4.0 * (e_u ** 3) if e_u < 0.5 else 1.0 - ((-2.0 * e_u + 2.0) ** 3) / 2.0
            elif function == "noise":
                n_val = (0.5 * math.sin(angle) +
                         0.25 * math.sin(2.3 * angle + 1.2) +
                         0.15 * math.sin(4.7 * angle + 2.8) +
                         0.1 * math.sin(8.1 * angle + 0.5))
                norm_val = max(0.0, min(1.0, 0.5 + 0.5 * n_val))
            else:
                norm_val = 0.5 + 0.5 * math.sin(angle)

            if bias != 1.0 and bias > 0:
                norm_val = max(0.0, min(1.0, norm_val)) ** bias

            val = min_value + norm_val * (max_value - min_value)
            values.append(float(val))

            if f % step == 0 or f == start_frame or f == end_frame or f == actual_total - 1:
                sampled_keyframes.append({
                    "frame": f,
                    "value": round(float(val), 4),
                    "interpolation": "smooth"
                })

        # Remove duplicate frame indices if any
        seen_frames = set()
        clean_keyframes = []
        for k in sorted(sampled_keyframes, key=lambda x: x["frame"]):
            if k["frame"] not in seen_frames:
                seen_frames.add(k["frame"])
                clean_keyframes.append(k)

        # Standard schedule string format: "0:(0.000), 10:(1.500), 20:(0.000)"
        schedule_string = ", ".join([f"{k['frame']}:({k['value']:.4f})" for k in clean_keyframes])

        curve_dict = {
            "function": function,
            "start_frame": start_frame,
            "end_frame": end_frame,
            "step": step,
            "min_value": min_value,
            "max_value": max_value,
            "keyframes": clean_keyframes,
            "values": values
        }

        start_val = values[start_frame] if start_frame < len(values) else values[0]
        end_val = values[min(end_frame, len(values) - 1)] if end_frame < len(values) else values[-1]

        return (values, schedule_string, curve_dict, float(start_val), float(end_val))


class RTTimeSetNode:
    """
    RT 3D VP Studio — ⏱️time set (RTTimeSet)
    Dedicated timeline & resolution configuration node outputting `time date` (TIME_DATA)
    with `start` (开始帧), `end` (结束帧), `fps`, `width`, `height` for 🏛️3D Stage and 🎬Camera Director.
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "start": ("INT", {"default": 0, "min": 0, "max": 1200, "step": 1}),
                "end": ("INT", {"default": 120, "min": 1, "max": 1200, "step": 1}),
                "fps": ("INT", {"default": 24, "min": 1, "max": 120, "step": 1}),
                "width": ("INT", {"default": 1280, "min": 256, "max": 3840, "step": 64}),
                "height": ("INT", {"default": 720, "min": 256, "max": 2160, "step": 64}),
            }
        }

    RETURN_TYPES = ("TIME_DATA",)
    RETURN_NAMES = ("time date",)
    FUNCTION = "get_time_data"
    CATEGORY = "RT 3D VP Studio"

    def get_time_data(self, start=0, end=120, fps=24, width=1280, height=720, **kwargs):
        time_data = normalize_rt_time_data({
            "start": start,
            "end": end,
            "fps": fps,
            "width": width,
            "height": height,
        })
        return (time_data,)


class RT3DStageNode(StageBuilder):
    """
    RT 3D VP Studio — 🏛️3D Stage (RT3DStage) — v0.5.5
    Pure 3D stage & multi-camera blocking node:
    - Outputs `time date` (TIME_DATA), `stage_out` (SCENE_DATA) and (0.8.7) `audio_out` (AUDIO: the stage's audio tracks).
    - Studio lighting (工作室照明) is strictly local to the viewport and never exported in `stage_out`.
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": _DynamicStageOptionalDict({
                "time date": ("TIME_DATA", {"forceInput": True}),
                "stage_in": (FLEX_STAGE_IN_TYPE, {"forceInput": True}),
                "camera_control": ("RT_CAMERA_CONTROL", {"forceInput": True}),
                "scene_json": ("STRING", {"default": "{}", "multiline": True}),
            }),
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    RETURN_TYPES = ("TIME_DATA", "SCENE_DATA", "AUDIO")
    RETURN_NAMES = ("time date", "stage_out", "audio_out")
    OUTPUT_NODE = True
    FUNCTION = "build_stage"
    CATEGORY = "RT 3D VP Studio"

    def build_stage(self, scene_json="{}", **kwargs):
        unique_id = kwargs.pop("unique_id", None)
        time_data, stage_out = super().build_stage(scene_json=scene_json, **kwargs)
        # S2 (0.8.2): the last executed stage_out of this node, for "bake into the project" (rt_vp/bake.py)
        try:
            from .rt_vp import bake as _rt_bake
            _rt_bake.remember(unique_id, stage_out)
        except Exception as _bake_err:
            print(f"[RT 3D VP Studio] 3D Stage: could not keep the stage for baking: {_bake_err}")
        # 0.8.7: audio_out = the stage's audio_tracks over its frame range (rt_vp/stage.py stage_audio)
        from .rt_vp.stage import stage_audio
        return (time_data, stage_out, stage_audio(stage_out))


class RTStageEditNode:
    """
    RT 3D VP Studio — 🛠️stage_edit (RTStageEdit) — v0.5.5
    Flexible Scene Layers & Camera Shots selector/router between `stage_out` and downstream `stage_in`:
    - Input port: `stage_in` (SCENE_DATA)
    - Output port: `stage_out` (SCENE_DATA)
    - `Scene` dropdown: All upstream Scene Layers + `All Layers (全选)` + `None (全不选)`, with `invert_layers` (反选) support.
    - `Shots` dropdown: All upstream Camera Shots + `All Shots (全选)` + `None (全不选)`, with `invert_shots` (反选) support.
    - Works regardless of whether the layer or shot is currently checked/visible in the upstream 3D Stage viewport.
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "stage_in": ("SCENE_DATA", {"forceInput": True}),
                "stage_edit_config_json": ("STRING", {"default": "{}", "multiline": True}),
            }
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    RETURN_TYPES = ("SCENE_DATA",)
    RETURN_NAMES = ("stage_out",)
    FUNCTION = "edit_stage"
    CATEGORY = "RT 3D VP Studio"

    def edit_stage(self, stage_in=None, stage_edit_config_json="{}", **kwargs):
        cfg = {}
        if stage_edit_config_json and isinstance(stage_edit_config_json, str) and stage_edit_config_json.strip().startswith("{"):
            try:
                cfg = json.loads(stage_edit_config_json)
            except Exception:
                pass

        raw_sel_layers = cfg.get("selected_layers")
        if not isinstance(raw_sel_layers, list) or len(raw_sel_layers) == 0:
            raw_sel_layers = [cfg.get("selected_layer") or "All Layers (全选)"]
        sel_layers = [str(x) for x in raw_sel_layers if x]
        inv_layers = bool(cfg.get("invert_layers", False))

        raw_sel_shots = cfg.get("selected_cameras") or cfg.get("selected_shots")
        if not isinstance(raw_sel_shots, list) or len(raw_sel_shots) == 0:
            raw_sel_shots = [cfg.get("selected_camera") or cfg.get("selected_shot") or "All Cameras (全选)"]
        sel_shots = [str(x) for x in raw_sel_shots if x]
        inv_shots = bool(cfg.get("invert_cameras", cfg.get("invert_shots", False)))
        inc_lights = bool(cfg.get("include_lights", True))

        src = stage_in if isinstance(stage_in, dict) else {}
        out_scene = _json_safe_deepcopy(src)
        out_scene.pop("studio_lighting_enabled", None)
        out_scene.pop("studio_lighting_intensity", None)

        all_layers = [dict(l) for l in (out_scene.get("all_scene_layers") or out_scene.get("scene_layers") or []) if isinstance(l, dict)]
        all_shots = [dict(s) for s in (out_scene.get("all_camera_shots") or out_scene.get("camera_shots") or []) if isinstance(s, dict)]
        raw_objs = [dict(o) for o in (out_scene.get("all_objects") or out_scene.get("objects") or []) if isinstance(o, dict)]
        all_objs = [o for o in raw_objs if not (o.get("type") in ("camera", "camera_ref") and o.get("isFbxImported"))]
        fbx_embedded_cams = []

        existing_cam_ids = {o.get("id") for o in all_objs if o.get("type") in ("camera", "camera_ref")}
        for c in (out_scene.get("cameras") or []):
            if not isinstance(c, dict) or not c.get("id"):
                continue
            if c.get("isFbxImported"):
                fbx_embedded_cams.append(dict(c))
            elif c.get("id") not in existing_cam_ids:
                all_objs.append(dict(c))
                existing_cam_ids.add(c.get("id"))

        # 1. Resolve selected Scene Layers (supports multi-row selection + invert_layers)
        is_all_layers = any(x in ("All Layers (全选)", "All Layers", "ALL") for x in sel_layers)
        if is_all_layers:
            chosen_layers = [] if inv_layers else list(all_layers)
            include_unassigned_objs = not inv_layers
        else:
            sel_layer_set = set(sel_layers)
            if inv_layers:
                chosen_layers = [l for l in all_layers if l.get("name") not in sel_layer_set and l.get("id") not in sel_layer_set]
            else:
                chosen_layers = [l for l in all_layers if l.get("name") in sel_layer_set or l.get("id") in sel_layer_set]
            include_unassigned_objs = False

        for l in chosen_layers:
            l["enabled"] = True

        # 2. Resolve selected Cameras (supports multi-row Camera selection + invert_cameras + legacy Shot names)
        is_all_shots = any(x in ("All Cameras (全选)", "All Shots (全选)", "All Cameras", "All Shots", "ALL") for x in sel_shots)
        all_scene_cams = [o for o in all_objs if o.get("type") in ("camera", "camera_ref")] + list(fbx_embedded_cams)
        sel_cam_set = set(sel_shots)

        def _cam_matches_sel(cam_d):
            if not isinstance(cam_d, dict):
                return False
            if cam_d.get("name") in sel_cam_set or cam_d.get("id") in sel_cam_set or (cam_d.get("qualifiedName") and cam_d.get("qualifiedName") in sel_cam_set):
                return True
            return any(
                (s.get("name") in sel_cam_set or s.get("id") in sel_cam_set)
                and (s.get("cameraId") == cam_d.get("id") or s.get("cameraName") == cam_d.get("name"))
                for s in all_shots
            )

        if is_all_shots:
            chosen_cams = [] if inv_shots else list(all_scene_cams)
        else:
            if inv_shots:
                chosen_cams = [c for c in all_scene_cams if not _cam_matches_sel(c)]
            else:
                chosen_cams = [c for c in all_scene_cams if _cam_matches_sel(c)]

        picked_cam_ids = {c.get("id") for c in chosen_cams if c.get("id")}
        picked_cam_names = {c.get("name") for c in chosen_cams if c.get("name")}
        chosen_shots = [
            dict(s, enabled=True, bakedIntoCameraBaseline=True)
            for s in all_shots
            if s.get("enabled") is not False and (
                (s.get("cameraId") and s.get("cameraId") in picked_cam_ids)
                or (not s.get("cameraId") and s.get("cameraName") in picked_cam_names)
            )
        ]

        chosen_layer_obj_ids = {oid for l in chosen_layers for oid in (l.get("objectIds") or [])}
        all_assigned_obj_ids = {oid for l in all_layers for oid in (l.get("objectIds") or [])}

        needed_null_ids = set()
        for o in all_objs:
            if o.get("type") in ("camera", "camera_ref") and o.get("id") in picked_cam_ids:
                pid = o.get("parentId")
                while pid:
                    needed_null_ids.add(pid)
                    parent_o = next((x for x in all_objs if x.get("id") == pid), None)
                    pid = parent_o.get("parentId") if parent_o else None

        filtered_objs = []
        for o in all_objs:
            oid = o.get("id")
            otype = o.get("type")
            if otype in ("grid", "camera_trajectory_curve", "trajectory_control_point", "trajectory_tangent_handle") or oid == "grid_default":
                continue
            is_cam = otype in ("camera", "camera_ref")
            is_null = (otype == "null")
            is_light = (otype == "light")

            child_ids = o.get("childrenIds") if isinstance(o.get("childrenIds"), list) else []
            in_chosen = (
                (oid in chosen_layer_obj_ids)
                or (o.get("parentId") in chosen_layer_obj_ids)
                or any(cid in chosen_layer_obj_ids for cid in child_ids)
            )
            is_assigned_anywhere = (
                (oid in all_assigned_obj_ids)
                or (o.get("parentId") in all_assigned_obj_ids)
                or any(cid in all_assigned_obj_ids for cid in child_ids)
            )

            if is_cam:
                if oid in picked_cam_ids or (len(all_scene_cams) == 0 and is_all_shots and not inv_shots):
                    o_clean = dict(o)
                    o_clean["hiddenBySceneLayer"] = False
                    o_clean["isFromSceneIn"] = True
                    filtered_objs.append(o_clean)
            elif is_null:
                if oid in needed_null_ids or in_chosen:
                    filtered_objs.append(dict(o))
            elif is_light:
                if inc_lights and (in_chosen or (include_unassigned_objs and not is_assigned_anywhere)):
                    o_clean = dict(o)
                    o_clean["hiddenBySceneLayer"] = False
                    filtered_objs.append(o_clean)
            else:
                if in_chosen or (include_unassigned_objs and not is_assigned_anywhere):
                    o_clean = dict(o)
                    o_clean["hiddenBySceneLayer"] = False
                    o_clean["stripEmbeddedLights"] = not inc_lights
                    filtered_objs.append(o_clean)
                    for cl in chosen_layers:
                        c_oids = cl.get("objectIds")
                        if isinstance(c_oids, list) and oid not in c_oids:
                            if any(cid in c_oids for cid in child_ids):
                                c_oids.append(oid)

        kept_obj_id_set = {fo.get("id") for fo in filtered_objs if fo.get("id")}
        for cl in chosen_layers:
            if isinstance(cl.get("objectIds"), list):
                cl["objectIds"] = [x for x in cl["objectIds"] if x in kept_obj_id_set]

        def _fbx_cam_matches_chosen_shot(cam_dict):
            if cam_dict.get("id") in picked_cam_ids:
                return True
            for s in chosen_shots:
                if s.get("rootObjectName") and cam_dict.get("rootObjectName") and s.get("rootObjectName") != cam_dict.get("rootObjectName"):
                    continue
                if s.get("qualifiedCameraName") and cam_dict.get("qualifiedName") and s.get("qualifiedCameraName") == cam_dict.get("qualifiedName"):
                    return True
                if s.get("cameraName") and cam_dict.get("name") == s.get("cameraName") and (not s.get("rootObjectName") or s.get("rootObjectName") == cam_dict.get("rootObjectName")):
                    return True
            return False

        kept_fbx_cams = []
        for fc in fbx_embedded_cams:
            matched_shot = _fbx_cam_matches_chosen_shot(fc)
            parent_kept = (fc.get("rootObjectId") in kept_obj_id_set) or (fc.get("parentId") in kept_obj_id_set)
            if parent_kept:
                if matched_shot or (fc.get("id") in chosen_layer_obj_ids) or (len(all_shots) == 0 and is_all_shots and not inv_shots):
                    fc_clean = dict(fc)
                    fc_clean["isFbxImported"] = True
                    fc_clean["hiddenBySceneLayer"] = False
                    kept_fbx_cams.append(fc_clean)
            elif matched_shot:
                fc_prom = dict(fc)
                fc_prom["isFbxImported"] = False
                fc_prom["parentId"] = None
                fc_prom["hiddenBySceneLayer"] = False
                filtered_objs.append(fc_prom)

        out_scene["objects"] = filtered_objs
        out_scene["all_objects"] = filtered_objs
        out_scene["cameras"] = [o for o in filtered_objs if o.get("type") in ("camera", "camera_ref")] + kept_fbx_cams
        out_scene["camera"] = out_scene["cameras"][0] if out_scene["cameras"] else None
        out_scene["active_camera_id"] = out_scene["camera"]["id"] if out_scene["camera"] else None
        out_scene["scene_layers"] = chosen_layers
        out_scene["all_scene_layers"] = chosen_layers
        out_scene["camera_shots"] = chosen_shots
        out_scene["all_camera_shots"] = chosen_shots
        out_scene["_filteredByStageEdit"] = True
        return (out_scene,)


class VideoCameraSolverNode:
    """
    RT 3D VP Studio — 📹Camera Solver (RTCameraSolver)
    Analyzes a batch of reference video frames (IMAGE tensor [B, H, W, C]) using 4-quadrant
    phase correlation optical flow to estimate Pan (Yaw), Tilt (Pitch), Roll, and Dolly/Zoom
    camera trajectory, outputting a standard CAMERA_DATA object ready for 🏛️3D Stage.
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "fps": ("INT", {"default": 24, "min": 1, "max": 120, "step": 1}),
                "base_fov": ("FLOAT", {
                    "default": 50.0, "min": 15.0, "max": 110.0, "step": 1.0,
                    "tooltip": "广角参考视频建议设为 60 ~ 75（约 18–24mm 镜头），标准叙事镜头保持 45 ~ 50（约 35–50mm），特写长焦设为 25 ~ 35（约 85mm）"
                }),
                "translation_scale": ("FLOAT", {
                    "default": 4.0, "min": 0.1, "max": 50.0, "step": 0.5,
                    "tooltip": "当参考视频有明显的推轨（Dolly）或横移（Truck）但 3D 机位移动距离偏小时调大该值；仅校准推拉/平移与旋转之间的比例关系"
                }),
                "rotation_scale": ("FLOAT", {
                    "default": 35.0, "min": 1.0, "max": 180.0, "step": 1.0,
                    "tooltip": "当参考视频为固定机位大幅度甩镜/摇镜时调大该值（如 50 ~ 90）；若画面主体运动干扰导致旋转过大可调小至 15 ~ 25"
                }),
                "smoothing_window": ("INT", {
                    "default": 5, "min": 1, "max": 31, "step": 2,
                    "tooltip": "设为 1 保留原始高频手持抖动感；设为 5 ~ 9 过滤光流噪点并获得丝滑的稳定器运镜；设为 15+ 适合大范围航拍慢速轨迹"
                }),
                "strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 10.0, "step": 0.1}),
                "speed": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 10.0, "step": 0.1}),
            },
            "optional": {
                "solver": (["fast_phase_correlation", "vggt_3d"], {
                    "default": "fast_phase_correlation",
                    "tooltip": "fast_phase_correlation：2D 相位相关快速估计（无依赖）；vggt_3d：VGGT 前馈 3D 重建，真实 6DoF 位姿 + FOV + 场景点云（需安装 vggt 与 models/vggt/model.pt）"
                }),
                "vggt_max_frames": ("INT", {"default": 48, "min": 2, "max": 200, "tooltip": "VGGT 实际解算的关键帧数（均匀抽取），其余帧插值；4090 上 48 帧约需 6–8GB 显存"}),
                "scene_scale_m": ("FLOAT", {"default": 4.0, "min": 0.1, "max": 500.0, "step": 0.1, "tooltip": "把首帧画面的中位深度定为多少米（VGGT 无绝对尺度）"}),
                "export_point_cloud": ("BOOLEAN", {"default": True, "tooltip": "导出场景点云 PLY 到 input/3d_assets/，可作为 3D Stage 参考模型"}),
                "reuse_cached_result": ("BOOLEAN", {"default": True, "tooltip": "视频内容和所有参数都没变时，直接复用上次的解算结果（含点云文件），不再重新解算；关闭则每次都重新解算"}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    # v0.7.1: 4th output = point cloud path (relative to ComfyUI/input) -> connect to 🏛️3D Stage stage_in
    RETURN_TYPES = ("CAMERA_DATA", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("solved_camera_out", "camera_prompt", "motion_analysis_json", "point_cloud")
    FUNCTION = "solve_video_camera_cached"
    _SOLVER_CACHE_VERSION = 1

    @staticmethod
    def _solver_cache_dir():
        try:
            import folder_paths
            base = folder_paths.get_output_directory()
        except Exception:
            base = os.path.join(os.getcwd(), "output")
        d = os.path.join(base, "rt_cache", "camera_solver")
        os.makedirs(d, exist_ok=True)
        return d

    @classmethod
    def _solver_cache_key(cls, images, params):
        """Fingerprint of the input video (sub-sampled pixels + exact shape) and every solver parameter."""
        import hashlib
        h = hashlib.blake2b(digest_size=16)
        h.update(f"v{cls._SOLVER_CACHE_VERSION}|{json.dumps(params, sort_keys=True)}".encode("utf-8"))
        shape = tuple(getattr(images, "shape", ()))
        h.update(str(shape).encode("utf-8"))
        try:
            if hasattr(images, "detach"):
                small = images[:, ::6, ::6, :3].detach().float().cpu().numpy()
            else:
                small = np.asarray(images, dtype=np.float32)[:, ::6, ::6, :3]
            h.update((small * 255.0).round().clip(0, 255).astype(np.uint8).tobytes())
        except Exception:
            return None
        return h.hexdigest()

    def solve_video_camera_cached(self, images, fps=24, base_fov=50.0, translation_scale=4.0, rotation_scale=35.0, smoothing_window=5,
                                  strength=1.0, speed=1.0, unique_id=None, solver="fast_phase_correlation", vggt_max_frames=48,
                                  scene_scale_m=4.0, export_point_cloud=True, reuse_cached_result=True):
        """v0.7.5: reuse the last solve when the video and all parameters are unchanged (no new solve, same PLY file)."""
        params = {"fps": int(fps), "base_fov": float(base_fov), "translation_scale": float(translation_scale),
                  "rotation_scale": float(rotation_scale), "smoothing_window": int(smoothing_window), "strength": float(strength),
                  "speed": float(speed), "solver": str(solver), "vggt_max_frames": int(vggt_max_frames),
                  "scene_scale_m": float(scene_scale_m), "export_point_cloud": bool(export_point_cloud)}
        key = self._solver_cache_key(images, params) if reuse_cached_result else None
        path = os.path.join(self._solver_cache_dir(), f"{key}.json") if key else None
        if path and os.path.isfile(path):
            try:
                with open(path, encoding="utf-8") as f:
                    cached = json.load(f)
                result = list(cached["result"])
                pc = result[3] if len(result) > 3 else None
                pc_ok = True
                if pc:
                    try:
                        import folder_paths
                        pc_ok = os.path.isfile(os.path.join(folder_paths.get_input_directory(), pc))
                    except Exception:
                        pc_ok = True
                if pc_ok:
                    print(f"[RT 3D VP Studio] Camera Solver: unchanged video + parameters -> reusing cached result {key[:10]} (no re-solve)", flush=True)
                    solved = result[0] if isinstance(result[0], dict) else {}
                    if solved.get("solver_deltas"):
                        try:
                            import server
                            if getattr(server.PromptServer, "instance", None):
                                server.PromptServer.instance.send_sync("rt_3d_vp_camera_solver_updated", {
                                    "node_id": str(unique_id) if unique_id is not None else "",
                                    "vggt_deltas": solved["solver_deltas"] if solved.get("solver") == "vggt_3d" else None,
                                    "point_cloud_file": pc, "cached": True,
                                })
                        except Exception:
                            pass
                    ui = cached.get("ui") or {"text": ["Camera Solver"]}
                    ui = {**ui, "text": [f"{t}（复用缓存，未重新解算）" for t in (ui.get("text") or ["Camera Solver"])]}
                    return {"ui": ui, "result": tuple(result)}
                print(f"[RT 3D VP Studio] Camera Solver: cached point cloud {pc} is missing -> solving again", flush=True)
            except Exception as e:
                print(f"[RT 3D VP Studio] Camera Solver: cache read failed ({e}) -> solving again", flush=True)
        out = self.solve_video_camera(images, fps=fps, base_fov=base_fov, translation_scale=translation_scale, rotation_scale=rotation_scale,
                                      smoothing_window=smoothing_window, strength=strength, speed=speed, unique_id=unique_id, solver=solver,
                                      vggt_max_frames=vggt_max_frames, scene_scale_m=scene_scale_m, export_point_cloud=export_point_cloud)
        if path:
            try:
                ui, result = (out.get("ui"), out.get("result")) if isinstance(out, dict) else (None, out)

                def _plain(o):
                    if isinstance(o, (np.floating, np.integer)):
                        return o.item()
                    if isinstance(o, np.ndarray):
                        return o.tolist()
                    raise TypeError(type(o).__name__)
                tmp = path + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump({"key": key, "params": params, "time": time.strftime("%Y-%m-%d %H:%M:%S"), "ui": ui, "result": list(result)},
                              f, ensure_ascii=False, default=_plain)
                os.replace(tmp, path)
            except Exception as e:
                print(f"[RT 3D VP Studio] Camera Solver: result not cached ({e})", flush=True)
        return out
    OUTPUT_NODE = True
    CATEGORY = "RT 3D VP Studio"

    def _solve_vggt(self, images, fps=24, max_frames=48, scene_scale_m=4.0, export_point_cloud=True, strength=1.0, unique_id=None):
        """v0.7.1: real 3D camera solve (VGGT). Same CAMERA_DATA layout as the fast solver."""
        from .rt_vp import solver_vggt
        frames_np = images.cpu().numpy() if hasattr(images, "cpu") else np.asarray(images)
        ply_path = None
        if export_point_cloud:
            try:
                import folder_paths
                in_dir = folder_paths.get_input_directory()
            except Exception:
                in_dir = os.path.join(os.getcwd(), "input")
            ply_path = os.path.join(in_dir, "3d_assets", f"rt_solver_{unique_id or 'cam'}_{uuid.uuid4().hex[:6]}.ply")
        res = solver_vggt.solve(frames_np, fps=fps, max_frames=max_frames, scene_scale_m=scene_scale_m,
                                export_point_cloud=bool(export_point_cloud), ply_path=ply_path)
        pos = np.asarray(res["positions"])
        rot = np.asarray(res["rotations"])
        fovs = np.asarray(res["fovs"])
        st = float(strength)
        pos = pos[0] + (pos - pos[0]) * st
        rot = rot[0] + (rot - rot[0]) * st
        n_frames = len(pos)
        traj_list, pos_kfs, rot_kfs, fov_kfs = [], [], [], []
        step_kf = max(1, n_frames // 24)
        for f in range(n_frames):
            p_f = [round(float(v), 4) for v in pos[f]]
            r_f = [round(float(v), 3) for v in rot[f]]
            fv = round(float(fovs[f]), 3)
            traj_list.append({"frame": f, "position": p_f, "rotation": r_f, "fov": fv})
            if f == 0 or f == n_frames - 1 or f % step_kf == 0:
                pos_kfs.append({"frame": f, "value": p_f, "interpolation": "smooth"})
                rot_kfs.append({"frame": f, "value": r_f, "interpolation": "smooth"})
                fov_kfs.append({"frame": f, "value": fv, "interpolation": "smooth"})
        helper_node = SceneKeyframeStudioNode()
        prompt, report = helper_node._compile_camera_prompt_and_preflight(
            traj_list, traj_list[0]["position"], traj_list[0]["rotation"], float(fovs[0]), n_frames, fps, "minmax_h3", {}
        )
        point_cloud = None
        if export_point_cloud:
            pc_path = (res.get("point_cloud") or {}).get("path")
            if not pc_path or not os.path.isfile(pc_path) or os.path.getsize(pc_path) < 200:
                raise RuntimeError(f"[RT 3D VP Studio] VGGT point cloud was not written (expected {ply_path}). Check write permission of the ComfyUI input folder.")
            rel = os.path.join("3d_assets", os.path.basename(pc_path)).replace("\\", "/")
            point_cloud = {"file": rel, "abs_path": os.path.abspath(pc_path), "url": f"/rt_3d_vp/serve_3d?file={rel}",
                           "points": res["point_cloud"]["points"], "bytes": os.path.getsize(pc_path)}
            print(f"[RT 3D VP Studio] Camera Solver point cloud saved: {os.path.abspath(pc_path)} ({point_cloud['points']} points)", flush=True)
        kf = {"position": pos_kfs, "rotation": rot_kfs, "fov": fov_kfs}
        solved = {
            "id": "solved_video_cam", "name": "Solved Video Camera (VGGT)", "type": "camera", "is_active": True,
            "rotationOrder": "YXZ", "fov": float(fovs[0]), "pos": traj_list[0]["position"], "rot": traj_list[0]["rotation"],
            "keyframes": kf, "composedKeyframes": kf, "originalKeyframes": kf, "trajectory": traj_list,
            "position": [t["position"] for t in traj_list], "rotation": [t["rotation"] for t in traj_list],
            "cam_pos_x": [t["position"][0] for t in traj_list], "cam_pos_y": [t["position"][1] for t in traj_list],
            "cam_pos_z": [t["position"][2] for t in traj_list], "cam_rot_x": [t["rotation"][0] for t in traj_list],
            "cam_rot_y": [t["rotation"][1] for t in traj_list], "cam_rot_z": [t["rotation"][2] for t in traj_list],
            "cam_fov": [t["fov"] for t in traj_list], "total_frames": n_frames, "fps": fps,
            "camera_prompt": prompt, "preflight_report": report,
            "solver": "vggt_3d", "solver_info": {k: res[k] for k in ("key_frames", "scale_factor", "median_depth_model_units", "fov_mean")},
            "reference_point_cloud": point_cloud,
        }
        # v0.7.1: per-frame deltas from frame 0, same layout the 🎥Camera Control consumes (backend + Stage frontend)
        p0, r0 = pos[0], rot[0]
        solved["solver_deltas"] = {
            "dx": [round(float(v[0] - p0[0]), 4) for v in pos], "dy": [round(float(v[1] - p0[1]), 4) for v in pos],
            "dz": [round(float(v[2] - p0[2]), 4) for v in pos], "drx": [round(float(v[0] - r0[0]), 3) for v in rot],
            "dry": [round(float(v[1] - r0[1]), 3) for v in rot], "drz": [round(float(v[2] - r0[2]), 3) for v in rot],
            "strength": 1.0, "speed": 1.0, "fps": int(fps), "base_fov": float(fovs[0]), "n_frames": int(n_frames),
            "fov": [round(float(v), 3) for v in fovs], "source": "vggt_3d",
            "first_pose": {"pos": [float(x) for x in p0], "rot": [float(x) for x in r0], "fov": float(fovs[0])},
        }
        try:
            import server
            if getattr(server.PromptServer, "instance", None):
                server.PromptServer.instance.send_sync("rt_3d_vp_camera_solver_updated", {
                    "node_id": str(unique_id) if unique_id is not None else "",
                    "vggt_deltas": solved["solver_deltas"],
                    "point_cloud_file": point_cloud["file"] if point_cloud else None,
                })
        except Exception:
            pass
        analysis = {
            "solver": "vggt_3d", "frames_analyzed": n_frames, "keyframes_solved": len(res["key_frames"]), "fps": fps,
            "estimated_fov_deg": round(res["fov_mean"], 2),
            "net_displacement_m": [round(float(pos[-1][i] - pos[0][i]), 3) for i in range(3)],
            "net_rotation_deg": [round(float(rot[-1][i] - rot[0][i]), 2) for i in range(3)],
            "path_length_m": round(float(np.sum(np.linalg.norm(np.diff(pos, axis=0), axis=1))), 3),
            "reference_point_cloud": point_cloud, "camera_prompt": prompt, "preflight": report,
        }
        return {
            "ui": {"text": [f"VGGT: {len(res['key_frames'])} keyframes, FOV {res['fov_mean']:.1f}°" + (f", point cloud → {point_cloud['file']}" if point_cloud else "")]},
            "result": (solved, prompt, json.dumps(analysis, ensure_ascii=False, indent=2), point_cloud["file"] if point_cloud else None),
        }

    @classmethod
    def solve_from_file_or_params(cls, filename="", fps=24, base_fov=50.0, translation_scale=4.0, rotation_scale=35.0, smoothing_window=5, strength=1.0, speed=1.0, frame_load_cap=0, skip_first_frames=0, select_every_nth=1, node_id="preview"):
        import subprocess
        resolved = SceneAssetImporter.resolve_filepath(filename) if filename else None
        frames_np = None
        if resolved and os.path.isfile(resolved):
            try:
                cmd = [
                    "ffmpeg", "-v", "error", "-i", resolved,
                    "-vf", "scale=128:128,format=rgb24",
                    "-f", "rawvideo", "-pix_fmt", "rgb24", "-"
                ]
                proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
                frame_bytes = 128 * 128 * 3
                if proc.returncode == 0 and len(proc.stdout) >= frame_bytes:
                    n_total = len(proc.stdout) // frame_bytes
                    raw = np.frombuffer(proc.stdout[: n_total * frame_bytes], dtype=np.uint8).reshape((n_total, 128, 128, 3))
                    skip_n = max(0, int(skip_first_frames or 0))
                    step_n = max(1, int(select_every_nth or 1))
                    cap_n = max(0, int(frame_load_cap or 0))
                    sliced = raw[skip_n::step_n]
                    if cap_n > 0:
                        sliced = sliced[:cap_n]
                    if len(sliced) > 0:
                        frames_np = sliced.astype(np.float32) / 255.0
            except Exception:
                pass
            if frames_np is None:
                try:
                    from PIL import ImageSequence
                    with Image.open(resolved) as im:
                        seq = []
                        for page in ImageSequence.Iterator(im):
                            rgb = page.convert("RGB").resize((128, 128), Image.Resampling.NEAREST)
                            seq.append(np.asarray(rgb, dtype=np.float32) / 255.0)
                        if seq:
                            frames_np = np.stack(seq, axis=0)
                except Exception:
                    pass
        if frames_np is None or len(frames_np) < 2:
            return {"status": "no_direct_file", "has_real_video": False, "node_id": str(node_id)}
        inst = cls()
        solved_cam, cam_prompt, analysis_json, *_ = inst.solve_video_camera(
            images=frames_np,
            fps=int(fps or 24),
            base_fov=float(base_fov or 50.0),
            translation_scale=float(translation_scale or 4.0),
            rotation_scale=float(rotation_scale or 35.0),
            smoothing_window=int(smoothing_window or 5),
            strength=float(strength if strength is not None else 1.0),
            speed=float(speed if speed is not None else 1.0),
            unique_id=str(node_id),
        )
        return {
            "status": "ok",
            "has_real_video": True,
            "node_id": str(node_id),
            "solver_deltas": solved_cam.get("solver_deltas"),
            "camera_prompt": cam_prompt,
        }

    def solve_video_camera(self, images, fps=24, base_fov=50.0, translation_scale=4.0, rotation_scale=35.0, smoothing_window=5, strength=1.0, speed=1.0, unique_id=None,
                           solver="fast_phase_correlation", vggt_max_frames=48, scene_scale_m=4.0, export_point_cloud=True):
        if str(solver).startswith("vggt"):
            return self._solve_vggt(images, fps=fps, max_frames=vggt_max_frames, scene_scale_m=scene_scale_m,
                                    export_point_cloud=export_point_cloud, strength=strength, unique_id=unique_id)
        if hasattr(images, "detach") and hasattr(images, "cpu"):
            arr = images.detach().cpu().numpy()
        else:
            arr = np.asarray(images, dtype=np.float32)

        if arr.ndim == 3:
            arr = np.expand_dims(arr, axis=0)
        n_frames, H, W, C = arr.shape

        target_h, target_w = 128, 128
        gray_frames = []
        for i in range(n_frames):
            frame_rgb = (arr[i, :, :, :3] * 255.0).clip(0, 255).astype(np.uint8)
            pil_g = Image.fromarray(frame_rgb).convert("L").resize((target_w, target_h), Image.Resampling.NEAREST)
            gray_frames.append(np.asarray(pil_g, dtype=np.float32) / 255.0)

        def _phase_corr_shift(im0, im1):
            w_han = np.outer(np.hanning(im0.shape[0]), np.hanning(im0.shape[1]))
            f0 = np.fft.fft2((im0 - np.mean(im0)) * w_han)
            f1 = np.fft.fft2((im1 - np.mean(im1)) * w_han)
            cross = f0 * np.conj(f1)
            denom = np.abs(cross)
            denom[denom < 1e-8] = 1e-8
            corr = np.fft.ifft2(cross / denom).real
            corr = np.fft.fftshift(corr)
            py, px = np.unravel_index(np.argmax(corr), corr.shape)
            dy = float(py - corr.shape[0] // 2) / float(im0.shape[0])
            dx = float(px - corr.shape[1] // 2) / float(im0.shape[1])
            return dx, dy

        pos_x, pos_y, pos_z = [0.0], [1.25], [3.8]
        rot_x, rot_y, rot_z = [-5.2], [0.0], [0.0]

        mh, mw = target_h // 2, target_w // 2
        for i in range(1, n_frames):
            g0, g1 = gray_frames[i - 1], gray_frames[i]
            dx, dy = _phase_corr_shift(g0, g1)
            dx_tl, dy_tl = _phase_corr_shift(g0[:mh, :mw], g1[:mh, :mw])
            dx_tr, dy_tr = _phase_corr_shift(g0[:mh, mw:], g1[:mh, mw:])
            dx_bl, dy_bl = _phase_corr_shift(g0[mh:, :mw], g1[mh:, :mw])
            dx_br, dy_br = _phase_corr_shift(g0[mh:, mw:], g1[mh:, mw:])

            div_x = (dx_tr - dx_tl) + (dx_br - dx_bl)
            div_y = (dy_bl - dy_tl) + (dy_br - dy_tr)
            div = 0.25 * (div_x + div_y)
            curl = 0.25 * ((dy_tr - dy_tl) - (dx_bl - dx_tl))

            pos_x.append(pos_x[-1] - dx * translation_scale)
            pos_y.append(max(0.1, pos_y[-1] + dy * translation_scale * 0.6))
            pos_z.append(pos_z[-1] - div * translation_scale * 2.5)

            rot_y.append(rot_y[-1] + dx * rotation_scale)
            rot_x.append(rot_x[-1] + dy * rotation_scale * 0.7)
            rot_z.append(rot_z[-1] + curl * rotation_scale * 0.5)

        def _smooth_1d(seq, win):
            if win <= 1 or len(seq) <= 2:
                return seq
            half = win // 2
            out = []
            for idx in range(len(seq)):
                s = max(0, idx - half)
                e = min(len(seq), idx + half + 1)
                out.append(float(np.mean(seq[s:e])))
            return out

        win = max(1, int(smoothing_window))
        pos_x = _smooth_1d(pos_x, win)
        pos_y = _smooth_1d(pos_y, win)
        pos_z = _smooth_1d(pos_z, win)
        rot_x = _smooth_1d(rot_x, win)
        rot_y = _smooth_1d(rot_y, win)
        rot_z = _smooth_1d(rot_z, win)

        # Apply speed resampling and strength scaling relative to frame 0 baseline
        str_val = max(0.0, float(strength))
        spd_val = max(0.1, float(speed))
        raw_dx = [pos_x[i] - pos_x[0] for i in range(n_frames)]
        raw_dy = [pos_y[i] - pos_y[0] for i in range(n_frames)]
        raw_dz = [pos_z[i] - pos_z[0] for i in range(n_frames)]
        raw_drx = [rot_x[i] - rot_x[0] for i in range(n_frames)]
        raw_dry = [rot_y[i] - rot_y[0] for i in range(n_frames)]
        raw_drz = [rot_z[i] - rot_z[0] for i in range(n_frames)]

        def _resample_speed_and_strength(delta_arr):
            if len(delta_arr) <= 1:
                return [0.0] * n_frames
            out_arr = []
            max_idx = float(len(delta_arr) - 1)
            for idx in range(n_frames):
                src_pos = min(max_idx, max(0.0, float(idx) * spd_val))
                i0 = int(math.floor(src_pos))
                i1 = min(len(delta_arr) - 1, i0 + 1)
                fr = src_pos - i0
                val = (delta_arr[i0] * (1.0 - fr) + delta_arr[i1] * fr) * str_val
                out_arr.append(round(float(val), 4))
            return out_arr

        solver_dx = _resample_speed_and_strength(raw_dx)
        solver_dy = _resample_speed_and_strength(raw_dy)
        solver_dz = _resample_speed_and_strength(raw_dz)
        solver_drx = _resample_speed_and_strength(raw_drx)
        solver_dry = _resample_speed_and_strength(raw_dry)
        solver_drz = _resample_speed_and_strength(raw_drz)

        pos_x = [round(0.0 + solver_dx[i], 4) for i in range(n_frames)]
        pos_y = [round(max(0.1, 1.25 + solver_dy[i]), 4) for i in range(n_frames)]
        pos_z = [round(3.8 + solver_dz[i], 4) for i in range(n_frames)]
        rot_x = [round(-5.2 + solver_drx[i], 3) for i in range(n_frames)]
        rot_y = [round(0.0 + solver_dry[i], 3) for i in range(n_frames)]
        rot_z = [round(0.0 + solver_drz[i], 3) for i in range(n_frames)]
        fov_list = [float(base_fov)] * n_frames

        traj_list = []
        pos_kfs, rot_kfs, fov_kfs = [], [], []
        step_kf = max(1, n_frames // 16)
        for f in range(n_frames):
            p_f = [round(pos_x[f], 4), round(pos_y[f], 4), round(pos_z[f], 4)]
            r_f = [round(rot_x[f], 3), round(rot_y[f], 3), round(rot_z[f], 3)]
            traj_list.append({"frame": f, "position": p_f, "rotation": r_f, "fov": float(base_fov)})
            if f == 0 or f == n_frames - 1 or f % step_kf == 0:
                pos_kfs.append({"frame": f, "value": p_f, "interpolation": "smooth"})
                rot_kfs.append({"frame": f, "value": r_f, "interpolation": "smooth"})
                fov_kfs.append({"frame": f, "value": float(base_fov), "interpolation": "smooth"})

        helper_node = SceneKeyframeStudioNode()
        prompt, report = helper_node._compile_camera_prompt_and_preflight(
            traj_list, [pos_x[0], pos_y[0], pos_z[0]], [rot_x[0], rot_y[0], rot_z[0]],
            float(base_fov), n_frames, fps, "minmax_h3", {}
        )

        solved_camera_data = {
            "id": "solved_video_cam",
            "name": "Solved Video Camera",
            "type": "camera",
            "is_active": True,
            "rotationOrder": "YXZ",
            "fov": float(base_fov),
            "pos": [pos_x[0], pos_y[0], pos_z[0]],
            "rot": [rot_x[0], rot_y[0], rot_z[0]],
            "keyframes": {"position": pos_kfs, "rotation": rot_kfs, "fov": fov_kfs},
            "composedKeyframes": {"position": pos_kfs, "rotation": rot_kfs, "fov": fov_kfs},
            "originalKeyframes": {"position": pos_kfs, "rotation": rot_kfs, "fov": fov_kfs},
            "trajectory": traj_list,
            "position": [[pos_x[i], pos_y[i], pos_z[i]] for i in range(n_frames)],
            "rotation": [[rot_x[i], rot_y[i], rot_z[i]] for i in range(n_frames)],
            "cam_pos_x": pos_x,
            "cam_pos_y": pos_y,
            "cam_pos_z": pos_z,
            "cam_rot_x": rot_x,
            "cam_rot_y": rot_y,
            "cam_rot_z": rot_z,
            "cam_fov": fov_list,
            "total_frames": n_frames,
            "fps": fps,
            "camera_prompt": prompt,
            "preflight_report": report,
            "solver_deltas": {
                "dx": solver_dx,
                "dy": solver_dy,
                "dz": solver_dz,
                "drx": solver_drx,
                "dry": solver_dry,
                "drz": solver_drz,
                "raw_dx": [round(v, 4) for v in raw_dx],
                "raw_dy": [round(v, 4) for v in raw_dy],
                "raw_dz": [round(v, 4) for v in raw_dz],
                "raw_drx": [round(v, 3) for v in raw_drx],
                "raw_dry": [round(v, 3) for v in raw_dry],
                "raw_drz": [round(v, 3) for v in raw_drz],
                "strength": str_val,
                "speed": spd_val,
                "translation_scale": float(translation_scale),
                "rotation_scale": float(rotation_scale),
                "smoothing_window": int(win),
                "fps": int(fps),
                "n_frames": int(n_frames),
            }
        }

        try:
            import server
            if hasattr(server, "PromptServer") and getattr(server.PromptServer, "instance", None):
                server.PromptServer.instance.send_sync("rt_3d_vp_camera_solver_updated", {
                    "node_id": str(unique_id) if unique_id is not None else "",
                    "solver_deltas": solved_camera_data["solver_deltas"],
                })
        except Exception:
            pass

        analysis = {
            "frames_analyzed": n_frames,
            "fps": fps,
            "strength": str_val,
            "speed": spd_val,
            "net_displacement_m": [round(pos_x[-1] - pos_x[0], 3), round(pos_y[-1] - pos_y[0], 3), round(pos_z[-1] - pos_z[0], 3)],
            "net_rotation_deg": [round(rot_x[-1] - rot_x[0], 2), round(rot_y[-1] - rot_y[0], 2), round(rot_z[-1] - rot_z[0], 2)],
            "camera_prompt": prompt,
            "preflight": report
        }
        return (solved_camera_data, prompt, json.dumps(analysis, ensure_ascii=False, indent=2), None)


class RTShotsOutNode:
    """
    RT 3D VP Studio — 🎬Shots out (RTShotsOut) — v0.5.5
    Connects to `stage_out` via `stage_in` (sole input port):
    - Top `+` / `-` buttons: Add or remove `Shots` groups (minimum 1 group).
    - Each `Shots` group has:
      1. Upper dropdown: `All Shots (连续合并多镜头)` + all `Camera Shots` track names from `stage_in`.
      2. Lower pass dropdown row(s): `shader`, `color`, `depth`, `normal`, `pose` with right-side `+` / `-` buttons
         to add/remove pass rows for that shot, and rightmost `image` output port per pass row.
    - `model` dropdown: Selects target video model (`wan2.1`, `minmax_h3`, `seedance_kling`, `ltx_hunyuan`, `universal`)
      for model-specific `shot_prompt` and physical `camera_data` output.
    - `frame` number input: Outputs the specified single frame on `frame_image`.
    """
    MAX_IMAGE_OUTPUTS = 32

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "stage_in": ("SCENE_DATA", {"forceInput": True}),
                "shots_config_json": ("STRING", {"default": "{}", "multiline": True}),
            },
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID", "extra_pnginfo": "EXTRA_PNGINFO"},
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    # v0.7.4: image slots are "IMAGE,MASK" so an `object mask` row's layer port can feed MASK inputs
    # (the frontend sets each port's concrete type; backend validation accepts the overlap).
    RETURN_TYPES = ("STRING", "CAMERA_DATA") + ("IMAGE,MASK",) * MAX_IMAGE_OUTPUTS
    RETURN_NAMES = ("shot_prompt", "camera_data", "image") + tuple(f"image_{i}" for i in range(2, MAX_IMAGE_OUTPUTS + 1))
    FUNCTION = "export_shot"
    CATEGORY = "RT 3D VP Studio"

    @staticmethod
    def _euler_yxz_to_mat(rx_deg, ry_deg, rz_deg):
        rx, ry, rz = math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)
        cx, sx = math.cos(rx), math.sin(rx)
        cy, sy = math.cos(ry), math.sin(ry)
        cz, sz = math.cos(rz), math.sin(rz)
        Rx = np.array([[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]], dtype=np.float32)
        Ry = np.array([[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]], dtype=np.float32)
        Rz = np.array([[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]], dtype=np.float32)
        return Ry @ Rx @ Rz


    @classmethod
    def _evaluate_camera_at_frame(cls, cam_obj, shot, f, total_frames, helper_node, scene_objects=None):
        off_x = 0.0
        off_y = 0.0
        dutch = 0.0
        if isinstance(cam_obj, dict):
            eff_cam = dict(cam_obj)
            shot_ov = shot.get("cameraOverrides") if isinstance(shot, dict) else None
            if isinstance(shot_ov, dict) and shot_ov:
                for k_ov, v_ov in shot_ov.items():
                    if v_ov is not None:
                        eff_cam[k_ov] = _json_safe_deepcopy(v_ov)
                ov_kfs = shot_ov.get("originalKeyframes") or shot_ov.get("keyframes")
                if isinstance(ov_kfs, dict) and any((isinstance(v, list) and len(v) > 0) or (k == "_customChannels" and v) for k, v in ov_kfs.items()):
                    base_kfs = dict(eff_cam.get("originalKeyframes") or {})
                    base_kfs.update(_json_safe_deepcopy(ov_kfs))
                    eff_cam["originalKeyframes"] = base_kfs
            cam_obj = eff_cam
            bsp = cam_obj.get("baseStagingPose") if isinstance(cam_obj.get("baseStagingPose"), dict) else (
                cam_obj.get("basePose") if isinstance(cam_obj.get("basePose"), dict) else {}
            )
            raw_pos = list(bsp.get("pos") or cam_obj.get("pos") or [0.0, 1.25, 3.8])
            raw_rot = list(bsp.get("rot") or cam_obj.get("rot") or [-5.2, 0.0, 0.0])
            default_fov = float(cam_obj.get("userFov") or bsp.get("fov") or cam_obj.get("fov") or 50.0)
            off_x = float(cam_obj.get("framingOffsetX") or 0.0)
            off_y = float(cam_obj.get("framingOffsetY") or 0.0)
            dutch = float(cam_obj.get("dutchAngle") or 0.0)
            sb = cam_obj.get("shotBlockOffset")
            default_pos = list(raw_pos)
            if isinstance(sb, dict) and isinstance(sb.get("localPos"), (list, tuple)) and len(sb["localPos"]) >= 3:
                R_raw = cls._euler_yxz_to_mat(float(raw_rot[0]), float(raw_rot[1]), float(raw_rot[2]))
                v_r, v_u, v_f = R_raw[:, 0], R_raw[:, 1], -R_raw[:, 2]
                lp = sb["localPos"]
                delta_sb = v_r * float(lp[0]) + v_u * float(lp[1]) + v_f * float(lp[2])
                default_pos = [float(raw_pos[0] + delta_sb[0]), float(raw_pos[1] + delta_sb[1]), float(raw_pos[2] + delta_sb[2])]
            default_rot = [float(raw_rot[0] + off_y), float(raw_rot[1] - off_x), float(raw_rot[2] + dutch)]
        else:
            default_pos = [0.0, 1.25, 3.8]
            default_rot = [-5.2, 0.0, 0.0]
            default_fov = 50.0

        def _resolve_target_pos(tid, tname, fallback_pos):
            tid_s = str(tid or "").strip()
            tname_s = str(tname or "").strip()
            if isinstance(scene_objects, list) and (tid_s or (tname_s and tname_s != "target")):
                for o_ent in scene_objects:
                    if not isinstance(o_ent, dict):
                        continue
                    oid_e = str(o_ent.get("id") or "")
                    oname_e = str(o_ent.get("name") or "")
                    if (tid_s and (oid_e == tid_s or oid_e.endswith("_" + tid_s))) or (tname_s and tname_s != "target" and oname_e == tname_s):
                        o_kfs = o_ent.get("keyframes") if isinstance(o_ent.get("keyframes"), dict) else {}
                        o_def_pos = list(o_ent.get("pos") or [0.0, 0.0, 0.0])
                        if len(o_def_pos) >= 3:
                            interp_p = list(helper_node._interpolate_property(o_kfs.get("position", []), f, default=o_def_pos[:3]))
                            return [float(interp_p[0]), float(interp_p[1]), float(interp_p[2])]
            if isinstance(fallback_pos, (list, tuple)) and len(fallback_pos) >= 3:
                return [float(fallback_pos[0]), float(fallback_pos[1]), float(fallback_pos[2])]
            return None

        def _resolve_priority_target(pkt_dict=None):
            if isinstance(pkt_dict, dict):
                p_tid = str(pkt_dict.get("target_id") or (pkt_dict.get("target") or {}).get("id") or "").strip()
                p_tname = str(pkt_dict.get("target_name") or (pkt_dict.get("target") or {}).get("name") or "").strip()
                if p_tid or (p_tname and p_tname != "target"):
                    p_fb = pkt_dict.get("target_pos") or (pkt_dict.get("target") or {}).get("pos")
                    res = _resolve_target_pos(p_tid, p_tname, p_fb)
                    if res is not None:
                        return res
            if isinstance(cam_obj, dict):
                c_tid = str(cam_obj.get("targetObjectId") or "").strip()
                c_tname = str(cam_obj.get("targetObjectName") or "").strip()
                if c_tid or (c_tname and c_tname != "target"):
                    res = _resolve_target_pos(c_tid, c_tname, cam_obj.get("targetObjectPos"))
                    if res is not None:
                        return res
            return [0.0, 1.22, 0.0]

        # Strictly use originalKeyframes (camera's own keyframes without any baked Camera Shot control packets)
        # so multiple Shot tracks bound to the same camera stay 100% independent and never stack!
        if isinstance(cam_obj, dict) and isinstance(cam_obj.get("originalKeyframes"), dict):
            kfs = cam_obj["originalKeyframes"]
        elif isinstance(cam_obj, dict) and cam_obj.get("isFromCameraIn") and isinstance(cam_obj.get("keyframes"), dict):
            kfs = cam_obj["keyframes"]
        else:
            kfs = {}
        pos = list(helper_node._interpolate_property(kfs.get("position", []), f, default=default_pos))
        rot = list(helper_node._interpolate_property(kfs.get("rotation", []), f, default=default_rot))
        fov = float(helper_node._interpolate_property(kfs.get("fov", []), f, default=default_fov))

        target_look_scripts = {"orbit", "pedestal", "follow", "hitchcock", "wide_to_closeup", "medium_to_closeup", "ots_left_to_right", "low_to_eye_orbit", "pov_head"}
        cc_already_looked_at_target = False
        active_cc_with_target = None

        packets = (shot.get("embeddedControlPackets") or []) if isinstance(shot, dict) else []
        for pkt in packets:
            if not isinstance(pkt, dict):
                continue
            s_f = int(shot.get("_fullSrcStart", pkt.get("start", shot.get("start", 0))))
            e_f = max(s_f + 1, int(shot.get("_fullSrcEnd", pkt.get("end", shot.get("end", total_frames)))))
            if f < s_f or f > e_f:
                continue
            p_tid_chk = str(pkt.get("target_id") or (pkt.get("target") or {}).get("id") or "").strip()
            p_tname_chk = str(pkt.get("target_name") or (pkt.get("target") or {}).get("name") or "").strip()
            if p_tid_chk or (p_tname_chk and p_tname_chk != "target"):
                active_cc_with_target = pkt
            m_script = re.split(r"[\s(（]", str(pkt.get("motion_script", "reset") or "reset").strip())[0] or "reset"
            if m_script and m_script != "reset":
                if m_script in target_look_scripts:
                    cc_already_looked_at_target = True
                m_ov = bool(pkt.get("motion_override", False))
                strength = float(pkt.get("strength", 1.0))
                speed = float(pkt.get("speed", 1.0))
                t_pos = _resolve_priority_target(pkt)
                dur = max(1, e_f - s_f)
                t_norm = max(0.0, min(1.0, float(f - s_f) / float(dur)))
                p_smooth = t_norm * t_norm * (3.0 - 2.0 * t_norm)
                ts_ratio = (dur / 120.0) * speed

                R_base = cls._euler_yxz_to_mat(default_rot[0], default_rot[1], default_rot[2])
                v_fwd = -R_base[:, 2]
                v_right = R_base[:, 0]
                p_base = np.array(default_pos, dtype=np.float32)
                m_pos = p_base.copy()
                m_rot = list(default_rot)
                m_fov = default_fov

                if m_script == "dolly_in":
                    m_pos = p_base + v_fwd * (2.5 * strength * ts_ratio * p_smooth)
                elif m_script == "dolly_out":
                    m_pos = p_base - v_fwd * (2.8 * strength * ts_ratio * p_smooth)
                elif m_script == "orbit":
                    vx, vz = default_pos[0] - t_pos[0], default_pos[2] - t_pos[2]
                    rad = max(0.8, math.hypot(vx, vz)) * strength
                    ang0 = math.atan2(vx, vz)
                    ang = ang0 + 2.0 * math.pi * ts_ratio * p_smooth
                    m_pos = np.array([t_pos[0] + rad * math.sin(ang), default_pos[1], t_pos[2] + rad * math.cos(ang)], dtype=np.float32)
                    dx, dy, dz = t_pos[0] - m_pos[0], t_pos[1] - m_pos[1], t_pos[2] - m_pos[2]
                    m_rot = [math.degrees(math.atan2(dy, max(1e-4, math.hypot(dx, dz)))), math.degrees(math.atan2(-dx, -dz)), default_rot[2]]
                elif m_script == "pan_left":
                    m_rot[1] = default_rot[1] + 30.0 * strength * ts_ratio * p_smooth
                elif m_script == "pan_right":
                    m_rot[1] = default_rot[1] - 30.0 * strength * ts_ratio * p_smooth
                elif m_script == "tilt_up":
                    m_rot[0] = default_rot[0] + 20.0 * strength * ts_ratio * p_smooth
                elif m_script == "tilt_down":
                    m_rot[0] = default_rot[0] - 20.0 * strength * ts_ratio * p_smooth
                elif m_script == "pedestal":
                    m_pos[1] = default_pos[1] + 1.6 * strength * ts_ratio * p_smooth
                elif m_script == "follow":
                    m_pos = p_base + v_fwd * (2.4 * strength * ts_ratio * p_smooth) + v_right * (0.8 * strength * math.sin(math.pi * p_smooth))
                elif m_script in ("wide_to_closeup", "medium_to_closeup"):
                    t_arr = np.array(t_pos, dtype=np.float32)
                    dir_vec = p_base - t_arr
                    dir_norm = float(np.linalg.norm(dir_vec))
                    dir_unit = (dir_vec / dir_norm) if dir_norm > 1e-4 else np.array([0.0, 0.0, 1.0], dtype=np.float32)
                    close_d = max(1.05, 1.45 / max(0.4, strength)) if m_script == "wide_to_closeup" else max(0.95, 1.25 / max(0.4, strength))
                    head_f = np.array([t_pos[0], t_pos[1] + (0.14 if m_script == "wide_to_closeup" else 0.16), t_pos[2]], dtype=np.float32)
                    p_goal = np.array([head_f[0] + dir_unit[0] * close_d, head_f[1] + 0.05, head_f[2] + dir_unit[2] * close_d], dtype=np.float32)
                    m_pos = p_base + (p_goal - p_base) * p_smooth
                    dx, dy, dz = head_f[0] - p_goal[0], head_f[1] - p_goal[1], head_f[2] - p_goal[2]
                    pitch_g = math.degrees(math.atan2(dy, max(1e-4, math.hypot(dx, dz))))
                    yaw_g = math.degrees(math.atan2(-dx, -dz))
                    m_rot = [default_rot[0] + (pitch_g - default_rot[0]) * p_smooth, default_rot[1] + (yaw_g - default_rot[1]) * p_smooth, default_rot[2]]
                    fov_ratio = 0.58 if m_script == "wide_to_closeup" else 0.68
                    fov_goal = max(20.0, min(40.0, default_fov * fov_ratio))
                    m_fov = default_fov + (fov_goal - default_fov) * p_smooth
                elif m_script == "ots_left_to_right":
                    lat_shift = 1.35 * strength * p_smooth
                    arc_back = -0.28 * strength * math.sin(math.pi * p_smooth)
                    m_pos = p_base + v_right * lat_shift + v_fwd * arc_back
                    dx0, dy0, dz0 = t_pos[0] - default_pos[0], t_pos[1] - default_pos[1], t_pos[2] - default_pos[2]
                    dx1, dy1, dz1 = t_pos[0] - m_pos[0], t_pos[1] - m_pos[1], t_pos[2] - m_pos[2]
                    p0_l = math.degrees(math.atan2(dy0, max(1e-4, math.hypot(dx0, dz0))))
                    y0_l = math.degrees(math.atan2(-dx0, -dz0))
                    p1_l = math.degrees(math.atan2(dy1, max(1e-4, math.hypot(dx1, dz1))))
                    y1_l = math.degrees(math.atan2(-dx1, -dz1))
                    m_rot = [default_rot[0] + (p1_l - p0_l), default_rot[1] + (y1_l - y0_l), default_rot[2]]
                elif m_script == "low_to_eye_orbit":
                    vx, vz = default_pos[0] - t_pos[0], default_pos[2] - t_pos[2]
                    rad = max(0.9, math.hypot(vx, vz))
                    ang0 = math.atan2(vx, vz)
                    ang = ang0 + (math.pi * 0.5) * strength * max(0.5, ts_ratio) * p_smooth
                    low_y = max(0.12, default_pos[1] - 0.55 * strength * (1.0 - p_smooth))
                    eye_y = max(0.3, t_pos[1] + 0.08)
                    py = low_y * (1.0 - p_smooth) + eye_y * p_smooth
                    m_pos = np.array([t_pos[0] + rad * math.sin(ang), py, t_pos[2] + rad * math.cos(ang)], dtype=np.float32)
                    dx, dy, dz = t_pos[0] - m_pos[0], t_pos[1] - m_pos[1], t_pos[2] - m_pos[2]
                    m_rot = [math.degrees(math.atan2(dy, max(1e-4, math.hypot(dx, dz)))), math.degrees(math.atan2(-dx, -dz)), default_rot[2]]

                if default_pos[1] >= 0.05 and m_pos[1] < 0.05:
                    m_pos[1] = 0.05

                if m_ov:
                    pos, rot, fov = m_pos.tolist(), m_rot, m_fov
                else:
                    pos = [pos[i] + (m_pos[i] - default_pos[i]) for i in range(3)]
                    rot = [rot[i] + (m_rot[i] - default_rot[i]) for i in range(3)]
                    fov = fov + (m_fov - default_fov)
                if default_pos[1] >= 0.05 and pos[1] < 0.05:
                    pos[1] = 0.05

            sm = pkt.get("solver_motion")
            if isinstance(sm, dict) and isinstance(sm.get("dx"), list) and len(sm["dx"]) > 0:
                u_sm = max(0.0, min(1.0, (f - s_f) / max(1.0, float(e_f - s_f))))
                def _smp_sm(arr):
                    if not arr: return 0.0
                    pos_idx = u_sm * float(len(arr) - 1)
                    i0 = int(math.floor(pos_idx))
                    i1 = min(len(arr) - 1, i0 + 1)
                    fr = pos_idx - i0
                    return float(arr[i0]) * (1.0 - fr) + float(arr[i1]) * fr
                pos[0] += _smp_sm(sm.get("dx"))
                pos[1] += _smp_sm(sm.get("dy"))
                pos[2] += _smp_sm(sm.get("dz"))
                rot[0] += _smp_sm(sm.get("drx"))
                rot[1] += _smp_sm(sm.get("dry"))
                rot[2] += _smp_sm(sm.get("drz"))

            v_ov = bool(pkt.get("value_override", False))
            channels = pkt.get("channels") or {}
            spawned_items = pkt.get("spawned_items") if isinstance(pkt.get("spawned_items"), list) else []
            def _ch_val(ch_name):
                ch_d = channels.get(ch_name) or pkt.get(ch_name)
                if ch_d is None and spawned_items:
                    alt_n = "Focus" if ch_name == "cam_focus" else ch_name
                    for sp_it in spawned_items:
                        if isinstance(sp_it, dict) and sp_it.get("name") in (ch_name, alt_n):
                            if isinstance(sp_it.get("value"), (int, float)):
                                return float(sp_it["value"])
                arr_v = None
                if isinstance(ch_d, dict):
                    if isinstance(ch_d.get("values"), list) and len(ch_d["values"]) > 0:
                        arr_v = ch_d["values"]
                    elif isinstance(ch_d.get("sliderValue"), (int, float)):
                        return float(ch_d["sliderValue"])
                elif isinstance(ch_d, list) and len(ch_d) > 0:
                    arr_v = ch_d
                elif isinstance(ch_d, (int, float)):
                    return float(ch_d)
                if arr_v is not None:
                    clamped_f = max(0.0, min(float(len(arr_v) - 1), float(f)))
                    i0 = int(math.floor(clamped_f))
                    i1 = min(len(arr_v) - 1, i0 + 1)
                    frac = clamped_f - i0
                    return float(arr_v[i0]) + (float(arr_v[i1]) - float(arr_v[i0])) * frac
                return None

            for idx_axis, ch_n in enumerate(("cam_pos_x", "cam_pos_y", "cam_pos_z")):
                v_c = _ch_val(ch_n)
                if v_c is not None:
                    pos[idx_axis] = v_c if v_ov else (pos[idx_axis] + v_c)
            for idx_axis, ch_n in enumerate(("cam_rot_x", "cam_rot_y", "cam_rot_z")):
                v_c = _ch_val(ch_n)
                if v_c is not None:
                    rot[idx_axis] = v_c if v_ov else (rot[idx_axis] + v_c)
            v_fov = _ch_val("cam_fov")
            if v_fov is not None:
                fov = max(10.0, min(120.0, v_fov if v_ov else (fov + v_fov)))

        if isinstance(cam_obj, dict) and cam_obj.get("aimMode") == "look_at" and not cc_already_looked_at_target:
            aim_t_pos = _resolve_priority_target(active_cc_with_target)
            vx_a = float(aim_t_pos[0]) - float(pos[0])
            vy_a = float(aim_t_pos[1]) - float(pos[1])
            vz_a = float(aim_t_pos[2]) - float(pos[2])
            d_xz_a = max(1e-4, math.hypot(vx_a, vz_a))
            rot[0] = math.degrees(math.atan2(vy_a, d_xz_a)) + off_y
            rot[1] = math.degrees(math.atan2(-vx_a, -vz_a)) - off_x
            rot[2] = dutch

        return pos, rot, fov


    @classmethod
    def _build_physical_camera_data_and_prompt(cls, traj_list, cam_obj, shot_label, shot_start, shot_end, fps, width, height, target_model, prepared_entities, helper_node, scene_dict):
        default_p = traj_list[0]["position"] if traj_list else [0.0, 1.25, 3.8]
        default_r = traj_list[0]["rotation"] if traj_list else [-5.2, 0.0, 0.0]
        default_f = traj_list[0]["fov"] if traj_list else 50.0
        end_p = traj_list[-1]["position"] if traj_list else default_p
        end_r = traj_list[-1]["rotation"] if traj_list else default_r
        end_f = traj_list[-1]["fov"] if traj_list else default_f

        dx = end_p[0] - default_p[0]
        dy = end_p[1] - default_p[1]
        dz = end_p[2] - default_p[2]
        drx = end_r[0] - default_r[0]
        dry = end_r[1] - default_r[1]
        dfov = end_f - default_f

        focal_mm = round(12.0 / max(1e-4, math.tan(math.radians(default_f * 0.5))), 1)
        dur_s = round(max(1, len(traj_list)) / float(max(1, fps)), 2)
        cam_name = cam_obj.get("name", "Camera") if isinstance(cam_obj, dict) else "Camera"
        entity_names = [pe["obj"].get("name", pe["type"]) for pe in prepared_entities[:6]]
        subj_en = f"Subject: {', '.join(entity_names)}." if entity_names else ""

        # Detect primary motion tags for model-specific prompt compilation
        R0 = cls._euler_yxz_to_mat(default_r[0], default_r[1], default_r[2])
        v_fwd = -R0[:, 2]
        v_right = R0[:, 0]
        disp_vec = np.array([dx, dy, dz], dtype=np.float32)
        fwd_amt = float(np.dot(disp_vec, v_fwd))
        right_amt = float(np.dot(disp_vec, v_right))
        up_amt = float(dy)

        h3_tags = []
        wan_phrases = []
        if fwd_amt > 0.35:
            h3_tags.append("[Push in]")
            wan_phrases.append(f"camera smoothly dollies in ({fwd_amt:.1f}m forward)")
        elif fwd_amt < -0.35:
            h3_tags.append("[Pull out]")
            wan_phrases.append(f"camera pulls back ({abs(fwd_amt):.1f}m backward)")
        if right_amt > 0.35:
            h3_tags.append("[Truck right]")
            wan_phrases.append(f"camera trucks right ({right_amt:.1f}m)")
        elif right_amt < -0.35:
            h3_tags.append("[Truck left]")
            wan_phrases.append(f"camera trucks left ({abs(right_amt):.1f}m)")
        if up_amt > 0.25:
            h3_tags.append("[Pedestal up]")
            wan_phrases.append(f"camera cranes up (+{up_amt:.1f}m)")
        elif up_amt < -0.25:
            h3_tags.append("[Pedestal down]")
            wan_phrases.append(f"camera cranes down ({up_amt:.1f}m)")
        if dry > 4.0:
            h3_tags.append("[Pan left]")
            wan_phrases.append(f"camera pans left ({dry:.1f} deg)")
        elif dry < -4.0:
            h3_tags.append("[Pan right]")
            wan_phrases.append(f"camera pans right ({abs(dry):.1f} deg)")
        if drx > 4.0:
            h3_tags.append("[Tilt up]")
            wan_phrases.append(f"camera tilts up ({drx:.1f} deg)")
        elif drx < -4.0:
            h3_tags.append("[Tilt down]")
            wan_phrases.append(f"camera tilts down ({abs(drx):.1f} deg)")
        if abs(dfov) > 3.0:
            h3_tags.append("[Zoom in]" if dfov < 0 else "[Zoom out]")
            wan_phrases.append(f"focal length zooms ({default_f:.0f} deg to {end_f:.0f} deg FOV)")

        if not h3_tags:
            h3_tags.append("[Static shot]")
            wan_phrases.append("locked-off static camera composition")

        base_prompt, _ = helper_node._compile_camera_prompt_and_preflight(
            traj_list, default_p, default_r, default_f, len(traj_list), fps, "external_reference_video", scene_dict
        )

        m_key = str(target_model or "wan2.1").lower()
        if "minmax" in m_key or "h3" in m_key or "hailuo" in m_key:
            shot_prompt = f"{' '.join(h3_tags)} {focal_mm}mm cinematic lens ({default_f:.0f}° FOV), {dur_s}s shot. {subj_en} {base_prompt}".strip()
        elif "wan" in m_key:
            shot_prompt = f"Cinematic camera movement ({focal_mm}mm lens, {dur_s}s): {', '.join(wan_phrases)}. {subj_en} {base_prompt}".strip()
        elif "seedance" in m_key or "kling" in m_key:
            shot_scale = "Close-up shot" if focal_mm >= 65 else ("Medium shot" if focal_mm >= 32 else "Wide angle shot")
            shot_prompt = f"{shot_scale} ({focal_mm}mm), {', '.join(wan_phrases)} over {dur_s}s. {subj_en} {base_prompt}".strip()
        elif "ltx" in m_key or "hunyuan" in m_key:
            shot_prompt = (
                f"[{shot_label}: {shot_start}F-{shot_end}F, {fps}fps] Physical camera trajectory from "
                f"pos({default_p[0]:.2f}, {default_p[1]:.2f}, {default_p[2]:.2f}) to ({end_p[0]:.2f}, {end_p[1]:.2f}, {end_p[2]:.2f}), "
                f"{focal_mm}mm lens: {', '.join(wan_phrases)}. {subj_en}"
            ).strip()
        else:
            shot_prompt = f"[{shot_label}: {shot_start}F-{shot_end}F ({dur_s}s), Camera: {cam_name} ({focal_mm}mm lens)] {subj_en} {base_prompt}".strip()

        raw_shots_pool = scene_dict.get("all_camera_shots") or scene_dict.get("camera_shots") or []
        matched_compiled = []
        cam_id_match = cam_obj.get("id") if isinstance(cam_obj, dict) else None
        cam_name_match = cam_obj.get("name") if isinstance(cam_obj, dict) else None
        is_all_label = shot_label in ("All Cameras (连续合并多机位)", "All Shots (连续合并多镜头)", "All Cameras", "All Shots", "ALL")
        if isinstance(raw_shots_pool, list):
            for rs in raw_shots_pool:
                if isinstance(rs, dict) and rs.get("enabled") is not False and rs.get("compiledCameraPrompt"):
                    belongs_to_cam = (
                        is_all_label
                        or rs.get("name") == shot_label
                        or rs.get("id") == shot_label
                        or rs.get("cameraName") == shot_label
                        or rs.get("cameraId") == shot_label
                        or (cam_id_match and rs.get("cameraId") == cam_id_match)
                        or (cam_name_match and rs.get("cameraName") == cam_name_match)
                    )
                    if belongs_to_cam:
                        cp = str(rs["compiledCameraPrompt"]).strip()
                        if cp and cp not in matched_compiled:
                            matched_compiled.append(cp)
        if matched_compiled:
            shot_prompt = f"{shot_prompt} | Director Shot Edit: {' + '.join(matched_compiled)}".strip()

        # Build physical 4x4 extrinsics (c2w & w2c) and 3x3 intrinsics for Video DiT models (Wan2.1 Camera / CameraCtrl / MotionCtrl)
        extrinsics_c2w = []
        extrinsics_w2c = []
        for item in traj_list:
            p_f = item["position"]
            r_f = item["rotation"]
            R_c = cls._euler_yxz_to_mat(r_f[0], r_f[1], r_f[2])
            c2w = np.eye(4, dtype=np.float32)
            c2w[:3, :3] = R_c
            c2w[:3, 3] = np.array(p_f, dtype=np.float32)
            w2c = np.eye(4, dtype=np.float32)
            w2c[:3, :3] = R_c.T
            w2c[:3, 3] = -(R_c.T @ np.array(p_f, dtype=np.float32))
            extrinsics_c2w.append(c2w.tolist())
            extrinsics_w2c.append(w2c.tolist())

        fy_px = (height * 0.5) / max(1e-4, math.tan(math.radians(max(10.0, min(120.0, default_f)) * 0.5)))
        fx_px = fy_px
        cx_px, cy_px = width * 0.5, height * 0.5
        K_mat = [
            [float(fx_px), 0.0, float(cx_px)],
            [0.0, float(fy_px), float(cy_px)],
            [0.0, 0.0, 1.0]
        ]

        camera_data = {
            "id": cam_obj.get("id", "shot_cam") if isinstance(cam_obj, dict) else "shot_cam",
            "name": cam_name,
            "type": "camera",
            "target_model": target_model,
            "shot_name": shot_label,
            "start_frame": shot_start,
            "end_frame": shot_end,
            "frame_count": len(traj_list),
            "total_frames": len(traj_list),
            "fps": fps,
            "width": width,
            "height": height,
            "fov": float(default_f),
            "focalLengthMm": float(focal_mm),
            "pos": list(default_p),
            "rot": list(default_r),
            "trajectory": traj_list,
            "extrinsics": extrinsics_w2c,
            "extrinsics_w2c": extrinsics_w2c,
            "extrinsics_c2w": extrinsics_c2w,
            "intrinsics": K_mat,
            "intrinsics_normalized": [float(fx_px / max(1, width)), float(fy_px / max(1, height)), 0.5, 0.5],
            "cam_pos_x": [float(t["position"][0]) for t in traj_list],
            "cam_pos_y": [float(t["position"][1]) for t in traj_list],
            "cam_pos_z": [float(t["position"][2]) for t in traj_list],
            "cam_rot_x": [float(t["rotation"][0]) for t in traj_list],
            "cam_rot_y": [float(t["rotation"][1]) for t in traj_list],
            "cam_rot_z": [float(t["rotation"][2]) for t in traj_list],
            "cam_fov": [float(t["fov"]) for t in traj_list],
            "shot_prompt": shot_prompt,
        }
        return shot_prompt, camera_data

    def export_shot(self, stage_in=None, shots_config_json="{}", **kwargs):
        cfg = {}
        if shots_config_json and isinstance(shots_config_json, str) and shots_config_json.strip().startswith("{"):
            try:
                cfg = json.loads(shots_config_json)
            except Exception:
                pass

        target_model = cfg.get("target_model") or "wan2.1"
        high_quality = bool(cfg.get("high_quality", False))
        # Camera groups (`groups`: [{"camera": "Camera1", "frame": 0, "passes": ["shader", ...], "quality": ...}, ...])
        groups = parse_shots_config(cfg, kwargs)

        scene_dict = stage_in if isinstance(stage_in, dict) else {}
        meta = scene_dict.get("meta") or scene_dict.get("time_data") or {}
        total_frames, fps, width, height = stage_frame_info(scene_dict)

        all_shots = scene_dict.get("all_camera_shots") or scene_dict.get("camera_shots") or []
        all_shots = [s for s in all_shots if isinstance(s, dict)] if isinstance(all_shots, list) else []

        all_objs = scene_dict.get("objects") if isinstance(scene_dict.get("objects"), list) else []
        raw_objs = all_objs
        all_cams = scene_dict.get("cameras") if isinstance(scene_dict.get("cameras"), list) else []

        def _find_cam_obj(shot_or_cid):
            cid = shot_or_cid.get("cameraId") if isinstance(shot_or_cid, dict) else shot_or_cid
            req_root = shot_or_cid.get("rootObjectName") if isinstance(shot_or_cid, dict) else None
            req_name = shot_or_cid.get("cameraName") if isinstance(shot_or_cid, dict) else None
            req_qual = shot_or_cid.get("qualifiedCameraName") if isinstance(shot_or_cid, dict) else None
            cam_pool = [c for c in all_cams if isinstance(c, dict)] + [
                o for o in all_objs if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref")
            ]
            def _root_ok(cam_d):
                if not req_root:
                    return True
                c_root = cam_d.get("rootObjectName")
                return (not c_root) or (c_root == req_root)

            if cid:
                c = next((x for x in cam_pool if x.get("id") == cid and _root_ok(x)), None)
                if c is not None:
                    return c
            if req_qual:
                c = next((x for x in cam_pool if x.get("qualifiedName") == req_qual and _root_ok(x)), None)
                if c is not None:
                    return c
            if req_name:
                c = next((x for x in cam_pool if x.get("name") == req_name and _root_ok(x)), None)
                if c is not None:
                    return c
            if cid:
                c = next((x for x in cam_pool if x.get("id") == cid), None)
                if c is not None:
                    return c
            if isinstance(scene_dict.get("camera"), dict):
                return scene_dict["camera"]
            return cam_pool[0] if cam_pool else None

        cam_pool_all = []
        seen_cam_keys = set()
        for c_item in ([c for c in all_cams if isinstance(c, dict)] + [o for o in all_objs if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref")]):
            c_key = c_item.get("id") or c_item.get("name")
            if c_key and c_key not in seen_cam_keys:
                seen_cam_keys.add(c_key)
                cam_pool_all.append(c_item)

        def _get_enabled_shots_for_cam(cam_d):
            if not isinstance(cam_d, dict):
                return []
            cid = cam_d.get("id")
            cname = cam_d.get("name")
            cqual = cam_d.get("qualifiedName")
            matched = []
            for s in all_shots:
                if not isinstance(s, dict) or s.get("enabled") is False:
                    continue
                if (cid and s.get("cameraId") == cid) or (cqual and s.get("qualifiedCameraName") == cqual) or (cname and s.get("cameraName") == cname and (not s.get("cameraId") or s.get("cameraId") == cid)):
                    matched.append(s)
            return matched

        def _build_cam_plan(cam_d, custom_shots=None, label_override=None):
            c_shots = list(custom_shots) if isinstance(custom_shots, list) else _get_enabled_shots_for_cam(cam_d)
            if c_shots:
                st_f = max(0, min(int(s.get("start", 0)) for s in c_shots))
                ed_f = min(total_frames, max(st_f + 1, max(int(s.get("end", total_frames)) for s in c_shots)))
            else:
                st_f = int(meta.get("start", 0))
                ed_f = total_frames
            c_id = cam_d.get("id") if isinstance(cam_d, dict) else (scene_dict.get("active_camera_id") or "director_cam_1")
            c_name = (cam_d.get("name") if isinstance(cam_d, dict) else None) or label_override or c_id
            return {
                "id": c_id,
                "cameraId": c_id,
                "cameraName": c_name,
                "name": label_override or c_name,
                "cam_obj": cam_d,
                "shots": c_shots,
                "start": st_f,
                "end": ed_f,
            }

        def _resolve_camera_plans(sel_str):
            is_all = (not sel_str) or sel_str in ("All Cameras (连续合并多机位)", "All Shots (连续合并多镜头)", "All Cameras", "All Shots", "ALL")
            if is_all:
                if cam_pool_all:
                    cams_with_shots = [c for c in cam_pool_all if len(_get_enabled_shots_for_cam(c)) > 0]
                    chosen_cams = cams_with_shots if cams_with_shots else cam_pool_all
                    return [_build_cam_plan(c) for c in chosen_cams]
                enabled_s = [s for s in all_shots if s.get("enabled") is not False]
                return [_build_cam_plan(_find_cam_obj(enabled_s[0] if enabled_s else None), enabled_s, sel_str or "All Cameras")]
            # 1. Match camera in cam_pool_all by name, id, or qualifiedName ("root.cam" == legacy FBX "root:cam")
            _nq = lambda v: str(v or "").replace(":", ".")
            for c_item in cam_pool_all:
                if c_item.get("name") == sel_str or c_item.get("id") == sel_str or (
                        c_item.get("qualifiedName") and _nq(c_item.get("qualifiedName")) == _nq(sel_str)):
                    return [_build_cam_plan(c_item, label_override=sel_str)]
            # 1b. Shot Edit rows map a qualified camera name to its cameraId (needed when the camera's parent model is
            #     hidden by a Scene Layer and the camera's own record lost the "root." prefix)
            for s in all_shots:
                if s.get("cameraId") and ((s.get("qualifiedCameraName") and _nq(s.get("qualifiedCameraName")) == _nq(sel_str))
                                          or s.get("cameraName") == sel_str):
                    c_item = next((c for c in cam_pool_all if c.get("id") == s.get("cameraId")), None) or _find_cam_obj(s)
                    if c_item:
                        return [_build_cam_plan(c_item, label_override=sel_str)]
            # 2. Backward compatibility if a legacy Shot name/id was passed
            for s in all_shots:
                if s.get("name") == sel_str or s.get("id") == sel_str or s.get("rowId") == sel_str:
                    target_row = s.get("rowId") or s.get("id")
                    row_segs = [
                        x for x in all_shots
                        if (x.get("rowId") or x.get("id")) == target_row or (s.get("name") and x.get("name") == s.get("name"))
                    ]
                    row_segs.sort(key=lambda x: int(x.get("start", 0)))
                    cam_o = _find_cam_obj(s)
                    return [_build_cam_plan(cam_o, row_segs if row_segs else [s], label_override=sel_str)]
            if cam_pool_all:
                print(f"[RT 3D VP Studio] Shots out: camera {sel_str!r} not found; using {cam_pool_all[0].get('name') or cam_pool_all[0].get('id')!r} instead")
                return [_build_cam_plan(cam_pool_all[0], label_override=sel_str)]
            enabled_s = [s for s in all_shots if s.get("enabled") is not False]
            return [_build_cam_plan(_find_cam_obj(None), enabled_s, label_override=sel_str or "Camera1")]

        helper_node = SceneKeyframeStudioNode()
        prepared_entities = [
            {"obj": o, "type": o.get("type", "mesh")}
            for o in all_objs
            if isinstance(o, dict)
            and o.get("type") not in ("camera", "camera_ref", "light", "null", "grid", "camera_trajectory_curve", "trajectory_control_point", "trajectory_tangent_handle")
            and o.get("hiddenBySceneLayer") is not True
        ]

        def _map_shot_scaled_frame(shot_dict, raw_f):
            if not isinstance(shot_dict, dict):
                return float(raw_f)
            s_st = float(shot_dict.get("start", 0))
            s_ed = max(s_st, float(shot_dict.get("end", total_frames)))
            new_dur = max(1.0, s_ed - s_st)
            sc = shot_dict.get("scaleConfig")
            if not isinstance(sc, dict) or not sc.get("enabled"):
                if shot_dict.get("_segSrcStart") is not None:
                    seg_s0 = float(shot_dict["_segSrcStart"])
                    if shot_dict.get("_segSrcEnd") is not None:
                        seg_span = max(0.0, float(shot_dict["_segSrcEnd"]) - seg_s0)
                        bar_span = max(0.0, s_ed - s_st)
                        if abs(seg_span - bar_span) < 1e-4 or bar_span <= 0.0:
                            return seg_s0 + (float(raw_f) - s_st)
                        return seg_s0 + ((float(raw_f) - s_st) / bar_span) * seg_span
                    return seg_s0 + (float(raw_f) - s_st)
                return float(raw_f)
            orig_dur = max(1.0, float(sc.get("origDuration") or (float(sc.get("srcEnd", s_ed)) - float(sc.get("srcStart", s_st))) or new_dur))
            src_st = float(sc.get("srcStart", sc.get("origStart", s_st)))
            if raw_f <= s_st:
                return src_st
            if raw_f >= s_ed:
                return src_st + orig_dur
            t = float(raw_f) - s_st
            if t <= 0.0:
                return src_st
            if t >= new_dur:
                return src_st + orig_dur

            ease_in_on = bool(sc["easeInEnabled"]) if "easeInEnabled" in sc else False
            ease_out_on = bool(sc["easeOutEnabled"]) if "easeOutEnabled" in sc else False
            if not ease_in_on and not ease_out_on:
                return src_st + (t / new_dur) * orig_dur

            p_in = max(0.0, min(0.49, float(sc.get("easeInEndPct", 0)) / 100.0)) if ease_in_on else 0.0
            p_out_start = max(p_in + 0.02, min(1.0, float(sc.get("easeOutStartPct", 90)) / 100.0)) if ease_out_on else 1.0
            p_out = max(0.0, 1.0 - p_out_start) if ease_out_on else 0.0

            t_in = p_in * new_dur
            t_out = p_out * new_dur
            half_ramp = 0.5 * (t_in + t_out)
            denom = max(0.01, new_dur - half_ramp)
            v_mid = max(0.01, (orig_dur - half_ramp) / denom)

            if t <= t_in and t_in > 1e-4:
                s_val = t + 0.5 * ((v_mid - 1.0) / t_in) * t * t
            elif t <= new_dur - t_out:
                s_in = t_in * 0.5 * (1.0 + v_mid)
                s_val = s_in + (t - t_in) * v_mid
            else:
                s_in = t_in * 0.5 * (1.0 + v_mid)
                s_mid = max(0.0, new_dur - t_in - t_out) * v_mid
                w = t - (new_dur - t_out)
                s_val = s_in + s_mid + w * v_mid + (0.5 * ((1.0 - v_mid) / t_out) * w * w if t_out > 1e-4 else 0.0)

            return src_st + max(0.0, min(orig_dur, s_val))

        def _evaluate_camera_plan_at_frame(c_plan, f_idx):
            cam_o = c_plan.get("cam_obj") if isinstance(c_plan, dict) else None
            if cam_o is None:
                cam_o = _find_cam_obj(c_plan)
            c_shots = (c_plan.get("shots") if isinstance(c_plan, dict) else None) or []
            c_shots = [s for s in c_shots if isinstance(s, dict) and s.get("enabled") is not False]
            if not c_shots:
                c_pos, c_rot, c_fov = self._evaluate_camera_at_frame(cam_o, None, f_idx, total_frames, helper_node, all_objs)
                return c_pos, c_rot, c_fov, cam_o

            # Group segments by track row (rowId || id) so Blade segments on the same row act as one track row
            rows_map = {}
            for s in c_shots:
                r_key = s.get("rowId") or s.get("id") or id(s)
                rows_map.setdefault(r_key, []).append(s)
            for segs in rows_map.values():
                segs.sort(key=lambda x: int(x.get("start", 0)))

            active_segs = []
            for segs in rows_map.values():
                for idx_s, s_item in enumerate(segs):
                    st_i = int(s_item.get("start", 0))
                    ed_i = max(st_i, int(s_item.get("end", total_frames)))
                    next_st = int(segs[idx_s + 1].get("start", 0)) if (idx_s + 1 < len(segs)) else None
                    in_span = (st_i <= f_idx <= ed_i) if (idx_s == len(segs) - 1 or (next_st is not None and next_st > ed_i)) else (st_i <= f_idx < ed_i)
                    if in_span:
                        active_segs.append(s_item)
                        break

            if not active_segs:
                nearest_s = min(
                    c_shots,
                    key=lambda s: (int(s.get("start", 0)) - f_idx) if f_idx < int(s.get("start", 0)) else ((f_idx - int(s.get("end", total_frames))) if f_idx > int(s.get("end", total_frames)) else 0)
                )
                mapped_f = _map_shot_scaled_frame(nearest_s, f_idx)
                c_pos, c_rot, c_fov = self._evaluate_camera_at_frame(cam_o, nearest_s, mapped_f, total_frames, helper_node, all_objs)
                return c_pos, c_rot, c_fov, cam_o

            # Evaluate baseline Layer 1 camera state at primary segment's scaled frame (without Shot Control packets)
            primary_seg = active_segs[0]
            base_mapped_f = _map_shot_scaled_frame(primary_seg, f_idx)
            base_pos, base_rot, base_fov = self._evaluate_camera_at_frame(cam_o, None, base_mapped_f, total_frames, helper_node, all_objs)

            px, py, pz = float(base_pos[0]), float(base_pos[1]), float(base_pos[2])
            rx, ry, rz = float(base_rot[0]), float(base_rot[1]), float(base_rot[2])
            fov_val = float(base_fov)

            active_ids = {s.get("id") for s in active_segs if s.get("id")}
            for s_act in active_segs:
                w_eff = 1.0
                mix_links = s_act.get("mixLinks") if isinstance(s_act.get("mixLinks"), list) else []
                partner_ids = {m.get("partnerId") for m in mix_links if isinstance(m, dict) and m.get("partnerId")}
                group_ids = {m.get("groupId") for m in mix_links if isinstance(m, dict) and m.get("groupId")}
                if s_act.get("mixPartnerId"):
                    partner_ids.add(s_act.get("mixPartnerId"))
                if s_act.get("mixGroupId"):
                    group_ids.add(s_act.get("mixGroupId"))
                if partner_ids or group_ids:
                    partner = next((
                        p for p in active_segs
                        if p is not s_act and ((p.get("id") in partner_ids) or (p.get("mixGroupId") and p.get("mixGroupId") in group_ids))
                    ), None)
                    if partner is not None:
                        st_self = int(s_act.get("start", 0))
                        ed_self = int(s_act.get("end", total_frames))
                        st_part = int(partner.get("start", 0))
                        ed_part = int(partner.get("end", total_frames))
                        idx_self = c_shots.index(s_act) if s_act in c_shots else 0
                        idx_part = c_shots.index(partner) if partner in c_shots else 0
                        is_self_earlier = (st_self < st_part) or (st_self == st_part and (ed_self < ed_part or (ed_self == ed_part and idx_self < idx_part)))
                        ov_start = max(st_self, st_part)
                        ov_end = min(ed_self, ed_part)
                        if ov_end > ov_start and ov_start <= f_idx <= ov_end:
                            t_val = max(0.0, min(1.0, float(f_idx - ov_start) / float(max(1, ov_end - ov_start))))
                            w_in = t_val * t_val * (3.0 - 2.0 * t_val)
                            w_eff = (1.0 - w_in) if is_self_earlier else w_in

                s_mapped_f = _map_shot_scaled_frame(s_act, f_idx)
                s_pos, s_rot, s_fov = self._evaluate_camera_at_frame(cam_o, s_act, s_mapped_f, total_frames, helper_node, all_objs)
                is_override_seg = bool(
                    (s_act.get("isImportedCameraShot") and s_act.get("importMode") != "delta")
                    or any(isinstance(p, dict) and p.get("value_override") for p in (s_act.get("embeddedControlPackets") or []))
                )
                if is_override_seg and w_eff >= 0.9999:
                    px, py, pz = float(s_pos[0]), float(s_pos[1]), float(s_pos[2])
                    rx, ry, rz = float(s_rot[0]), float(s_rot[1]), float(s_rot[2])
                    fov_val = float(s_fov)
                else:
                    px += (float(s_pos[0]) - float(base_pos[0])) * w_eff
                    py += (float(s_pos[1]) - float(base_pos[1])) * w_eff
                    pz += (float(s_pos[2]) - float(base_pos[2])) * w_eff

                    def _short_deg_diff(a_d, b_d):
                        return ((float(b_d) - float(a_d) + 180.0) % 360.0) - 180.0

                    rx += _short_deg_diff(base_rot[0], s_rot[0]) * w_eff
                    ry += _short_deg_diff(base_rot[1], s_rot[1]) * w_eff
                    rz += _short_deg_diff(base_rot[2], s_rot[2]) * w_eff
                    fov_val += (float(s_fov) - float(base_fov)) * w_eff

            fov_val = max(10.0, min(120.0, fov_val))
            return [px, py, pz], [rx, ry, rz], fov_val, cam_o

        def _to_tensor(seq_list):
            if len(seq_list) > 1 and all(x is seq_list[0] for x in seq_list):
                try:
                    import torch
                    t0 = torch.from_numpy(seq_list[0]).unsqueeze(0)
                    return t0.expand(len(seq_list), -1, -1, -1).contiguous()
                except Exception:
                    pass
            batch_np = np.stack(seq_list, axis=0).astype(np.float32)
            try:
                import torch
                return torch.from_numpy(batch_np)
            except Exception:
                return batch_np

        def _decode_dataurl_cached(d_url):
            cache_key = (width, height, high_quality, len(d_url), hash(d_url))
            cached = _DATAURL_NP_CACHE.get(cache_key)
            if cached is not None:
                return cached
            b64_str = d_url.split(",", 1)[1]
            raw_bytes = base64.b64decode(b64_str)
            pil_im = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
            if pil_im.size != (width, height):
                resample_mode = Image.Resampling.LANCZOS if high_quality else Image.Resampling.BILINEAR
                pil_im = pil_im.resize((width, height), resample_mode)
            arr_np = np.asarray(pil_im, dtype=np.float32) / 255.0
            if len(_DATAURL_NP_CACHE) >= _DATAURL_NP_CACHE_MAX:
                try:
                    _DATAURL_NP_CACHE.pop(next(iter(_DATAURL_NP_CACHE)))
                except Exception:
                    _DATAURL_NP_CACHE.clear()
            _DATAURL_NP_CACHE[cache_key] = arr_np
            return arr_np

        # For each Camera group:
        # 1. Output 1 single-frame IMAGE tensor (`[1, H, W, 3]`) for that group's `frame` row (aligned to the `frame` row immediately under `Camera` dropdown)
        # 2. Output 1 sequence IMAGE tensor (`[F, H, W, 3]`) for each pass row in `grp["passes"]`
        image_output_tensors = []
        primary_traj = []
        primary_cam_obj = None
        active_out_group = next((g for g in groups if g.get("output")), None)
        primary_shot_label = (active_out_group.get("camera") or active_out_group.get("shot")) if active_out_group else None
        primary_start = 0
        primary_end = total_frames

        # Compute physical camera_data & shot_prompt for the group with `output` switch enabled
        if active_out_group is not None and primary_shot_label:
            primary_plans_to_run = _resolve_camera_plans(primary_shot_label)
            for c_plan in primary_plans_to_run:
                s_start = max(0, int(c_plan.get("start", 0)))
                s_end = max(s_start + 1, int(c_plan.get("end", total_frames)))
                for f in range(s_start, s_end):
                    c_pos, c_rot, c_fov, cam_o = _evaluate_camera_plan_at_frame(c_plan, f)
                    if primary_cam_obj is None:
                        primary_cam_obj = cam_o
                    primary_traj.append({"frame": f, "position": c_pos, "rotation": c_rot, "fov": c_fov})
            if primary_traj:
                primary_start = primary_traj[0]["frame"]
                primary_end = primary_traj[-1]["frame"] + 1

        any_image_port_linked = any(
            g.get("frame_linked", True) or any(g.get("pass_linked", [True]))
            for g in groups
        )

        # v0.7.1 render + probe. Which outputs are actually connected (computed from the prompt -> works headless /
        # via API too). Request building is shared with the standalone renderer (rt_vp/shots.py).
        apply_linked_slots(groups, _rt_linked_output_slots(kwargs.get("prompt"), kwargs.get("unique_id")))
        render_req, _rinfo = build_render_request(
            scene_dict, groups, width=width, height=height, total_frames=total_frames, fps=fps,
            high_quality=high_quality, quality=cfg.get("quality"))
        seq_pass_names = _rinfo["seq_pass_names"]
        out_group_idx = _rinfo["out_group_idx"]
        needs_layer_masks = _rinfo["needs_layer_masks"]
        w_res, render_errors = _rt_render_shots(render_req, scene_dict)
        if w_res is None and render_errors:
            print("[RT 3D VP Studio] Shots out render fallback:", "; ".join(render_errors))

        encodings = (w_res or {}).get("encodings") or {}
        for _cw in encodings.get("camera_warnings") or []:
            print(f"[RT 3D VP Studio] Shots out (stage): {(_cw or {}).get('message')}")
        depth_enc = encodings.get("depth") or "gray_legacy"
        webgl_rendered_ok = False
        if isinstance(w_res, dict) and w_res.get("status") == "ok" and isinstance(w_res.get("outputs"), list) and len(w_res["outputs"]) > 0:
            decoded_tensors = []
            archive_seqs = {}  # S3: decoded frames per sequence for the shot folder (cfg "archive")
            all_seqs = {}      # 0.8.9: every sequence, for the RT Monitor push below
            skip_placeholder_tensor = None
            for seq_i, seq_items in enumerate(w_res["outputs"]):
                if not isinstance(seq_items, list) or len(seq_items) == 0:
                    decoded_tensors = []
                    break
                if len(seq_items) == 1 and seq_items[0] == "__SKIP__":
                    if skip_placeholder_tensor is None:
                        skip_placeholder_tensor = _to_tensor([np.zeros((height, width, 3), dtype=np.float32)])
                    decoded_tensors.append(skip_placeholder_tensor)
                    continue
                pass_name = seq_pass_names[seq_i] if seq_i < len(seq_pass_names) else "shader"
                seq_np = []
                for item in seq_items:
                    arr_np = _rt_decode_render_item(item, pass_name, depth_enc, width, height, high_quality)
                    if arr_np is not None:
                        seq_np.append(arr_np)
                if not seq_np:
                    decoded_tensors = []
                    break
                decoded_tensors.append(_to_tensor(seq_np))
                all_seqs[seq_i] = seq_np
                if cfg.get("archive"):
                    archive_seqs[seq_i] = seq_np
            if decoded_tensors:
                image_output_tensors = decoded_tensors
                webgl_rendered_ok = True
                if cfg.get("archive") and archive_seqs:
                    # S3 (0.8.2): every camera group's outputs also land in its shot folder (rt_vp/shot_archive.py)
                    try:
                        import folder_paths as _fp
                        from .rt_vp import shot_archive as _sa
                        _sa.archive_shots_out(_fp.get_output_directory(), scene_dict, render_req.get("groups") or [],
                                              archive_seqs, info={"size": [width, height]})
                    except Exception as _arch_err:
                        print(f"[RT 3D VP Studio] Shots out archive failed: {_arch_err}")
                # 0.8.9: each camera group's first pass goes to this workflow's RT Monitor (MP4, or a PNG for one frame)
                try:
                    from .rt_vp import review as _review
                    _wf = ((kwargs.get("extra_pnginfo") or {}).get("workflow") or {}) if isinstance(kwargs.get("extra_pnginfo"), dict) else {}
                    _cur = 0
                    for _g in render_req.get("groups") or []:
                        _np = len(_g.get("passes") or ["shader"])
                        _seq = all_seqs.get(_cur + 1)
                        _cur += 1 + _np
                        if _seq:
                            _cam = _g.get("camera") or _g.get("shot") or "All Cameras"
                            _pass = (_g.get("passes") or ["shader"])[0]
                            _review.push_frames(_seq, fps, f"{_cam} · Shots out · {_pass}", camera=_cam,
                                                workflow={"id": _wf.get("id")} if _wf.get("id") else None)
                except Exception as _push_err:
                    print(f"[RT 3D VP Studio] Shots out -> RT 监视器 failed: {_push_err}")

        if not webgl_rendered_ok:
            image_output_tensors = []
            blank_frame = np.zeros((height, width, 3), dtype=np.float32)
            for grp in groups:
                cam_sel = grp.get("camera") or grp.get("shot")
                req_passes = grp.get("passes") or ["shader"]
                plans_to_run = _resolve_camera_plans(cam_sel)
                total_seq_frames = sum(
                    max(1, int(c_plan.get("end", total_frames)) - max(0, int(c_plan.get("start", 0))))
                    for c_plan in plans_to_run
                )
                total_seq_frames = max(1, total_seq_frames)
                image_output_tensors.append(_to_tensor([blank_frame]))
                seq_tensor = _to_tensor([blank_frame] * total_seq_frames)
                for _ in req_passes:
                    image_output_tensors.append(seq_tensor)

        # v0.7.1: the stage is the single evaluator — use the exact matrices it rendered with when available
        probe = (w_res or {}).get("probe") if isinstance(w_res, dict) else None
        camera_source = "python_fallback"
        if isinstance(probe, dict) and probe.get("frames"):
            from .rt_vp.camera_exporters import c2w_from_threejs_elements, euler_yxz_deg_from_matrix
            probe_traj = []
            for fr in probe["frames"]:
                M = c2w_from_threejs_elements(fr["c2w_gl"])
                probe_traj.append({
                    "frame": int(fr["frame"]),
                    "position": [float(v) for v in M[:3, 3]],
                    "rotation": euler_yxz_deg_from_matrix(M[:3, :3]),
                    "fov": float(fr.get("fov", 50.0)),
                })
            if probe_traj:
                primary_traj = probe_traj
                primary_start = probe_traj[0]["frame"]
                primary_end = probe_traj[-1]["frame"] + 1
                camera_source = "stage_probe"

        if active_out_group is not None and primary_traj:
            shot_prompt, camera_data = self._build_physical_camera_data_and_prompt(
                primary_traj, primary_cam_obj, primary_shot_label,
                primary_start, primary_end, fps, width, height,
                target_model, prepared_entities, helper_node, scene_dict
            )
            depth_ranges = encodings.get("depth_ranges") or []
            depth_range = depth_ranges[out_group_idx] if (out_group_idx is not None and out_group_idx < len(depth_ranges)) else None
            _rt_augment_camera_data(
                camera_data, probe if camera_source == "stage_probe" else None, primary_traj, width, height, fps,
                depth_range=depth_range, depth_encoding=depth_enc, camera_source=camera_source,
                renderer=(w_res or {}).get("renderer") if isinstance(w_res, dict) else None,
                shot_label=primary_shot_label,
                target_id=(primary_cam_obj or {}).get("targetObjectId") if isinstance(primary_cam_obj, dict) else None,
            )
            _rt_remember_shot_spec(kwargs.get("unique_id"), camera_data)
        else:
            shot_prompt, camera_data = "", {}

        # v0.7.4: expand render outputs (frame + one per pass) into node slots (object_mask = image + MASK)
        if needs_layer_masks:
            import torch as _torch
            n_layers = len(_rt_scene_layers(scene_dict))
            if n_layers > len(_RT_LAYER_MASK_PALETTE):
                print(f"[RT 3D VP Studio] object mask: {n_layers} Scene Layers but only {len(_RT_LAYER_MASK_PALETTE)} mask colours -> layers {len(_RT_LAYER_MASK_PALETTE) + 1}+ share colours with earlier layers")

            # the stage reports the colour it painted each layer with (by id) -> robust to Stage Edit filtering
            stage_layer_colors = [c for c in (encodings.get("layer_mask_colors") or []) if isinstance(c, dict)]

            def _mask_for(t, prm):
                ref = str(prm.get("layer") or "").strip()
                rgb = None
                if ref and ref.lower() not in ("all", "all objects", "all layers"):
                    hit = next((c for c in stage_layer_colors if str(c.get("id")) == ref), None) or \
                          next((c for c in stage_layer_colors if str(c.get("name")) == ref or str(c.get("name")) == str(prm.get("layer_name") or "")), None)
                    if hit and isinstance(hit.get("color"), str) and len(hit["color"].lstrip("#")) == 6:
                        hx = hit["color"].lstrip("#")
                        rgb = (int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16))
                idx, layer_name = _rt_resolve_layer(scene_dict, prm.get("layer"))
                if rgb is None and idx == -1:
                    print(f"[RT 3D VP Studio] object mask: Scene Layer '{layer_name}' not found -> empty mask")
                if t is None or t.dim() != 4:
                    return _torch.zeros((1, height, width), dtype=_torch.float32)
                return _rt_layer_mask(t, idx, prm.get("tolerance", 6), rgb=rgb)

            expanded = []
            cursor = 0
            for g in groups:
                g_passes = g.get("passes") or ["shader"]
                g_params = g.get("pass_params") or [{} for _ in g_passes]
                frame_t = image_output_tensors[cursor] if cursor < len(image_output_tensors) else None
                cursor += 1
                # the frame row shows the first pass; if that is an object mask, show that mask's frame
                if g_passes[0] == "object_mask" and frame_t is not None:
                    frame_t = _mask_for(frame_t, g_params[0] or {}).unsqueeze(-1).repeat(1, 1, 1, 3)
                expanded.append(frame_t)
                for pi_, p in enumerate(g_passes):
                    t = image_output_tensors[cursor] if cursor < len(image_output_tensors) else None
                    cursor += 1
                    if p != "object_mask":
                        expanded.append(t)
                        continue
                    m = _mask_for(t, (g_params[pi_] if pi_ < len(g_params) else None) or {})
                    expanded.append(m.unsqueeze(-1).repeat(1, 1, 1, 3))
                    expanded.append(m)
            fb = next((t for t in expanded if t is not None), None)
            image_output_tensors = [t if t is not None else fb for t in expanded]

        fallback_tensor = image_output_tensors[0]
        padded_image_outputs = []
        for i in range(self.MAX_IMAGE_OUTPUTS):
            if i < len(image_output_tensors):
                padded_image_outputs.append(image_output_tensors[i])
            else:
                padded_image_outputs.append(fallback_tensor)

        return (shot_prompt, camera_data, *padded_image_outputs)


class _AnyType(str):
    """Wildcard type compatible with any ComfyUI data type including SCENE_DATA (stage_out)."""
    def __ne__(self, __value: object) -> bool:
        return False

    def __eq__(self, __value: object) -> bool:
        return True


ANY_TYPE = _AnyType("*")


class _DynamicSelectCaseOptionalDict(dict):
    """Allows SelectCase to accept dynamic input_0, input_1, input_2, ... ports of any type (including SCENE_DATA)."""
    def __contains__(self, key):
        if super().__contains__(key):
            return True
        if isinstance(key, str) and key.startswith("input_"):
            return True
        return False

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        if isinstance(key, str) and key.startswith("input_"):
            return (ANY_TYPE, {})
        raise KeyError(key)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        return default


class GroupSwitchNode:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "active_index": ("INT", {"default": -1, "min": -1, "max": 999, "step": 1}),
            }
        }

    RETURN_TYPES = ("INT",)
    RETURN_NAMES = ("active_index",)
    FUNCTION = "switch"
    CATEGORY = "RT 3D VP Studio"

    def switch(self, active_index=-1, **kwargs):
        return (int(active_index),)


class SelectCaseNode:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "select_case": (["0: input_0"],),
            },
            "optional": _DynamicSelectCaseOptionalDict({
                "index": ("INT", {"forceInput": True}),
                "input_0": (ANY_TYPE, {}),
            })
        }

    RETURN_TYPES = (ANY_TYPE, "INT")
    RETURN_NAMES = ("value", "index")
    FUNCTION = "select"
    CATEGORY = "RT 3D VP Studio"

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def select(self, select_case="0: input_0", index=None, **kwargs):
        if index is not None and isinstance(index, int) and index >= 0:
            selected_index = index
        else:
            try:
                selected_index = int(str(select_case).split(":")[0].strip())
            except Exception:
                selected_index = 0

        key = f"input_{selected_index}"
        selected_value = kwargs.get(key, None)
        if selected_value is None:
            for k, v in kwargs.items():
                if k.startswith("input_") and v is not None:
                    selected_value = v
                    break
        return (_rt_route_value(selected_value), selected_index)


class PassThroughNode:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "input": (ANY_TYPE, {"forceInput": True}),
            }
        }

    RETURN_TYPES = (ANY_TYPE,)
    RETURN_NAMES = ("output",)
    FUNCTION = "passthrough"
    CATEGORY = "RT 3D VP Studio"

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def passthrough(self, input=None, **kwargs):
        if input is None and "stage_in" in kwargs:
            input = kwargs["stage_in"]
        return (_rt_route_value(input),)


class AudioCurveNode:
    """
    ComfyUI Node: Audio Curve (RTAudioCurve)
    Slices input Audio from `start` for `length` seconds, separates either:
    - `vigor` (vocal/harmonic sound intensity envelope)
    - `drum`  (percussive rhythm & transient onset envelope)
    applies optional `smooth` (0.0 - 1.0) zero-phase smoothing, converts the envelope into a FLOAT curve array,
    scales it to `[min, max]`, and provides separated audio playback via the Play button.
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "separate": (["vigor", "drum"], {"default": "vigor"}),
                "length": ("FLOAT", {"default": 5.0, "min": 0.1, "max": 600.0, "step": 0.1}),
                "start": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 3600.0, "step": 0.1}),
                "min": ("FLOAT", {"default": 0.0, "min": -100000.0, "max": 100000.0, "step": 0.1}),
                "max": ("FLOAT", {"default": 1.0, "min": -100000.0, "max": 100000.0, "step": 0.1}),
                "smooth": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.05}),
            },
            "optional": {
                "Audio": ("AUDIO", {"forceInput": True}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            }
        }

    RETURN_TYPES = ("FLOAT", "AUDIO")
    RETURN_NAMES = ("curve", "audio")
    FUNCTION = "generate"
    CATEGORY = "RT 3D VP Studio"

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    @staticmethod
    def _apply_curve_smoothing(curve_01, smooth_val):
        s = max(0.0, min(1.0, float(smooth_val or 0.0)))
        arr = np.asarray(curve_01, dtype=np.float32).copy()
        n = len(arr)
        if s <= 1e-4 or n < 3:
            return arr
        # Continuous effective radius from 0.0 to 18.0 frames (at 24fps, up to ~0.75s window)
        exact_r = s * 18.0
        r_hi = max(1, int(math.ceil(exact_r)))
        sigma = max(0.35, exact_r * 0.45)
        x = np.arange(-r_hi, r_hi + 1, dtype=np.float32)
        kernel = np.exp(-0.5 * (x / sigma) ** 2).astype(np.float32)
        kernel /= np.sum(kernel)
        padded = np.pad(arr, (r_hi, r_hi), mode="edge")
        smoothed = np.convolve(padded, kernel, mode="valid").astype(np.float32)
        if exact_r < 1.0:
            smoothed = arr * (1.0 - exact_r) + smoothed * exact_r
        c_min, c_max = float(np.min(smoothed)), float(np.max(smoothed))
        if c_max - c_min > 1e-6:
            smoothed = (smoothed - c_min) / (c_max - c_min)
        return np.clip(smoothed, 0.0, 1.0)

    @staticmethod
    def _encode_wav_bytes_and_temp_url(samples_np, sample_rate, node_id="preview"):
        import wave
        s_clamped = np.clip(samples_np, -1.0, 1.0)
        pcm16 = (s_clamped * 32767.0).astype(np.int16)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(int(sample_rate))
            wf.writeframes(pcm16.tobytes())
        raw_bytes = buf.getvalue()
        b64 = base64.b64encode(raw_bytes).decode("ascii")
        data_url = f"data:audio/wav;base64,{b64}"
        view_url = data_url
        try:
            temp_dir = folder_paths.get_temp_directory() if (folder_paths and hasattr(folder_paths, "get_temp_directory")) else os.path.join(os.getcwd(), "temp")
            os.makedirs(temp_dir, exist_ok=True)
            safe_id = re.sub(r"[^a-zA-Z0-9_\-]", "_", str(node_id or "preview"))
            wav_fn = f"rt_audio_curve_{safe_id}.wav"
            with open(os.path.join(temp_dir, wav_fn), "wb") as f_out:
                f_out.write(raw_bytes)
            view_url = f"/view?filename={wav_fn}&type=temp"
        except Exception:
            pass
        return data_url, view_url

    @classmethod
    def _load_audio_file_mono(cls, filename):
        resolved = SceneAssetImporter.resolve_filepath(filename)
        if not resolved or not os.path.isfile(resolved):
            return None, 44100
        # 1. Try PyAV (`av` - ComfyUI built-in audio/video decoder supporting MP3, FLAC, WAV, OGG, M4A, AAC, MP4)
        try:
            import av
            with av.open(resolved) as container:
                if len(container.streams.audio) > 0:
                    stream = container.streams.audio[0]
                    sr = int(stream.rate or stream.codec_context.sample_rate or 44100)
                    chunks = []
                    for frame in container.decode(stream):
                        arr = frame.to_ndarray()
                        if arr.ndim == 2:
                            # Planar [C, N] or packed [N, C]
                            if arr.shape[0] <= 8 and arr.shape[0] < arr.shape[1]:
                                arr = arr.astype(np.float32).mean(axis=0)
                            else:
                                arr = arr.astype(np.float32).mean(axis=1)
                        else:
                            arr = arr.astype(np.float32).flatten()
                        chunks.append(arr)
                    if chunks:
                        mono = np.concatenate(chunks)
                        max_abs = float(np.max(np.abs(mono))) if len(mono) > 0 else 0.0
                        if max_abs > 2.0:
                            mono = mono / (32768.0 if max_abs <= 32768.0 else max_abs)
                        return mono.astype(np.float32), sr
        except Exception:
            pass
        # 2. Try torchaudio
        try:
            import torchaudio
            waveform, sr = torchaudio.load(resolved)
            mono = waveform.mean(dim=0).detach().cpu().numpy().astype(np.float32)
            if len(mono) > 0:
                return mono, int(sr)
        except Exception:
            pass
        # 3. Try soundfile
        try:
            import soundfile as sf
            data, sr = sf.read(resolved, dtype="float32", always_2d=True)
            if len(data) > 0:
                return data.mean(axis=1).astype(np.float32), int(sr)
        except Exception:
            pass
        # 4. Try scipy.io.wavfile
        try:
            from scipy.io import wavfile
            sr, data = wavfile.read(resolved)
            arr = np.asarray(data, dtype=np.float32)
            if data.dtype == np.int16:
                arr /= 32768.0
            elif data.dtype == np.int32:
                arr /= 2147483648.0
            elif data.dtype == np.uint8:
                arr = (arr - 128.0) / 128.0
            if arr.ndim == 2:
                arr = arr.mean(axis=1)
            if len(arr) > 0:
                return arr.astype(np.float32), int(sr)
        except Exception:
            pass
        # 5. Try standard wave module (8-bit, 16-bit, 24-bit, 32-bit PCM)
        try:
            import wave
            with wave.open(resolved, "rb") as wf:
                sr = wf.getframerate() or 44100
                n_ch = max(1, wf.getnchannels())
                sw = wf.getsampwidth()
                raw = wf.readframes(wf.getnframes())
                if sw == 2:
                    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                elif sw == 3:
                    b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
                    val24 = (b[:, 0].astype(np.int32) | (b[:, 1].astype(np.int32) << 8) | (b[:, 2].astype(np.int32) << 16))
                    val24 = np.where(val24 & 0x800000, val24 - 0x1000000, val24)
                    arr = val24.astype(np.float32) / 8388608.0
                elif sw == 4:
                    arr = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
                else:
                    arr = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
                if n_ch > 1:
                    arr = arr[: (len(arr) // n_ch) * n_ch].reshape(-1, n_ch).mean(axis=1)
                if len(arr) > 0:
                    return arr.astype(np.float32), int(sr)
        except Exception:
            pass
        # 6. Try ffmpeg subprocess pipe
        try:
            proc = subprocess.run(
                ["ffmpeg", "-v", "error", "-i", resolved, "-f", "f32le", "-ac", "1", "-ar", "22050", "-"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
            )
            if proc.returncode == 0 and len(proc.stdout) >= 4:
                arr = np.frombuffer(proc.stdout, dtype=np.float32).copy()
                if len(arr) > 0:
                    return arr, 22050
        except Exception:
            pass
        return None, 44100

    @classmethod
    def separate_from_file_or_params(cls, filename="", separate="vigor", length=5.0, start=0.0, out_min=0.0, out_max=1.0, smooth=0.0, node_id="preview"):
        mono, sr = cls._load_audio_file_mono(filename) if filename else (None, 44100)
        has_real_audio = bool(mono is not None and len(mono) > 0)
        Audio = {"waveform": mono, "sample_rate": sr} if has_real_audio else None
        inst = cls()
        inst._last_broadcast_payload = None
        scaled_vals = inst.generate(separate=separate, length=length, start=start, min=out_min, max=out_max, smooth=smooth, Audio=Audio, unique_id=node_id)[0]
        if inst._last_broadcast_payload:
            return {"status": "ok", "has_real_audio": True, **inst._last_broadcast_payload}
        span = (out_max - out_min) if abs(out_max - out_min) > 1e-8 else 1.0
        norm_vals = [round((v - out_min) / span, 4) for v in scaled_vals]
        return {
            "status": "ok",
            "has_real_audio": False,
            "node_id": str(node_id),
            "separate": str(separate or "vigor").lower(),
            "length": float(length),
            "start": float(start),
            "min": float(out_min),
            "max": float(out_max),
            "smooth": float(smooth),
            "values": scaled_vals,
            "raw_norm_values": norm_vals,
            "norm_values": norm_vals,
            "audio_wav": "",
            "audio_url": "",
        }

    def generate(self, separate="vigor", length=5.0, start=0.0, min=0.0, max=1.0, smooth=0.0, Audio=None, unique_id=None, **kwargs):
        import builtins
        dur_sec = builtins.max(0.1, float(length or 5.0))
        start_sec = builtins.max(0.0, float(start or 0.0))
        out_min = float(min if min is not None else 0.0)
        out_max = float(max if max is not None else 1.0)
        smooth_val = builtins.max(0.0, builtins.min(1.0, float(smooth if smooth is not None else 0.0)))
        sep_mode = str(separate or "vigor").strip().lower()

        fps_target = 24
        num_frames = builtins.max(2, int(round(dur_sec * fps_target)))

        if Audio is None and "audio" in kwargs:
            Audio = kwargs["audio"]

        mono = None
        sr = 44100
        if isinstance(Audio, dict) and "waveform" in Audio:
            wf = Audio["waveform"]
            sr = int(Audio.get("sample_rate") or 44100)
            if hasattr(wf, "detach") and hasattr(wf, "cpu"):
                wf_np = wf.detach().cpu().numpy().astype(np.float32)
            else:
                wf_np = np.asarray(wf, dtype=np.float32)
            if wf_np.ndim == 3:
                wf_np = wf_np[0]
            if wf_np.ndim == 2:
                mono = np.mean(wf_np, axis=0) if wf_np.shape[0] <= 8 else np.mean(wf_np, axis=1)
            else:
                mono = wf_np.flatten()

        if mono is None or len(mono) == 0:
            raw_01 = np.zeros(num_frames, dtype=np.float32)
            for i in range(num_frames):
                u = i / float(builtins.max(1, num_frames - 1))
                if sep_mode == "drum":
                    raw_01[i] = abs(math.sin(u * math.pi * dur_sec * 2.0)) ** 6
                else:
                    raw_01[i] = 0.5 + 0.5 * math.sin(u * math.pi * 2.0 * builtins.max(1.0, dur_sec * 0.5))
            curve_01 = self._apply_curve_smoothing(raw_01, smooth_val)
            values = [round(float(out_min + float(v01) * (out_max - out_min)), 4) for v01 in curve_01]
            dummy_samples = builtins.max(1, int(round(dur_sec * 44100)))
            dummy_wave = np.zeros((1, dummy_samples), dtype=np.float32)
            try:
                import torch
                dummy_tensor = torch.from_numpy(dummy_wave).unsqueeze(0)
            except Exception:
                dummy_tensor = dummy_wave
            return (values, {"waveform": dummy_tensor, "sample_rate": 44100})

        sr = builtins.max(8000, sr)
        start_idx = builtins.max(0, int(round(start_sec * sr)))
        seg_len = builtins.max(1, int(round(dur_sec * sr)))
        if start_idx >= len(mono):
            seg = np.zeros(seg_len, dtype=np.float32)
        else:
            raw_slice = mono[start_idx : start_idx + seg_len]
            if len(raw_slice) < seg_len:
                seg = np.pad(raw_slice, (0, seg_len - len(raw_slice)), mode="constant")
            else:
                seg = raw_slice.astype(np.float32, copy=True)

        from numpy.lib.stride_tricks import sliding_window_view

        sr_proc = builtins.min(22050, sr)
        if sr_proc < sr and seg_len > 1:
            proc_len = builtins.max(64, int(round(seg_len * (sr_proc / float(sr)))))
            x_old = np.linspace(0.0, 1.0, seg_len, dtype=np.float32)
            x_new = np.linspace(0.0, 1.0, proc_len, dtype=np.float32)
            seg_proc = np.interp(x_new, x_old, seg).astype(np.float32)
        else:
            sr_proc = sr
            proc_len = seg_len
            seg_proc = seg

        n_fft = 512
        hop_stft = 128
        win = np.hanning(n_fft).astype(np.float32)
        pad_len = n_fft // 2
        padded = np.pad(seg_proc, (pad_len, pad_len), mode="reflect")
        if len(padded) < n_fft:
            padded = np.pad(padded, (0, n_fft - len(padded)), mode="constant")
        frames = sliding_window_view(padded, n_fft)[::hop_stft] * win
        stft = np.fft.rfft(frames, axis=1)
        mag = np.abs(stft).astype(np.float32)
        freqs = np.fft.rfftfreq(n_fft, d=1.0 / float(sr_proc)).astype(np.float32)
        n_stft_frames = mag.shape[0]

        kt = builtins.min(15, builtins.max(3, (n_stft_frames // 2) * 2 + 1))
        kf = 15
        pad_t = np.pad(mag, ((kt // 2, kt // 2), (0, 0)), mode="edge")
        H = np.partition(sliding_window_view(pad_t, kt, axis=0), kt // 2, axis=-1)[..., kt // 2]

        pad_f = np.pad(mag, ((0, 0), (kf // 2, kf // 2)), mode="edge")
        P = np.partition(sliding_window_view(pad_f, kf, axis=1), kf // 2, axis=-1)[..., kf // 2]

        margin = 2.2
        H2 = H * H
        P2 = P * P
        mask_drum = P2 / (P2 + (margin * H) ** 2 + 1e-10)
        mask_vigor = H2 / (H2 + (margin * P) ** 2 + 1e-10)

        def _istft_overlap_add(stft_masked, target_len):
            time_frames = np.fft.irfft(stft_masked, n=n_fft, axis=1).astype(np.float32) * win
            out_len = (n_stft_frames - 1) * hop_stft + n_fft
            y_out = np.zeros(out_len, dtype=np.float32)
            w_sum = np.zeros(out_len, dtype=np.float32)
            win_sq = win * win
            for idx_f in range(n_stft_frames):
                s0 = idx_f * hop_stft
                y_out[s0 : s0 + n_fft] += time_frames[idx_f]
                w_sum[s0 : s0 + n_fft] += win_sq
            y_out = y_out / np.maximum(w_sum, 1e-6)
            y_trimmed = y_out[pad_len : pad_len + target_len]
            if len(y_trimmed) < target_len:
                y_trimmed = np.pad(y_trimmed, (0, target_len - len(y_trimmed)), mode="constant")
            return y_trimmed

        if sep_mode == "drum":
            perc_mag = mag * mask_drum
            perc_wave_proc = _istft_overlap_add(stft * mask_drum, proc_len)
            log_p = np.log1p(25.0 * perc_mag)
            diff_p = np.zeros_like(log_p)
            if n_stft_frames > 1:
                diff_p[1:] = np.maximum(0.0, log_p[1:] - log_p[:-1])

            w_freq = np.ones_like(freqs)
            w_freq[(freqs >= 35.0) & (freqs <= 160.0)] = 1.5
            w_freq[(freqs > 160.0) & (freqs <= 2200.0)] = 1.2
            w_freq[(freqs > 2200.0) & (freqs <= 9000.0)] = 0.9
            w_freq[freqs < 30.0] = 0.0

            onset_env = np.sum(diff_p * w_freq[None, :], axis=1)
            k_base = builtins.min(25, builtins.max(3, (n_stft_frames // 3) * 2 + 1))
            pad_b = np.pad(onset_env, (k_base // 2, k_base // 2), mode="edge")
            local_base = np.partition(sliding_window_view(pad_b, k_base), k_base // 2, axis=-1)[..., k_base // 2]
            onset_clean = np.maximum(0.0, onset_env - 0.85 * local_base)

            curve_raw = np.zeros(num_frames, dtype=np.float32)
            for i in range(num_frames):
                t0_f = int(np.floor(i * n_stft_frames / float(num_frames)))
                t1_f = builtins.max(t0_f + 1, int(np.ceil((i + 1) * n_stft_frames / float(num_frames))))
                t0_f = builtins.min(n_stft_frames - 1, builtins.max(0, t0_f))
                t1_f = builtins.min(n_stft_frames, builtins.max(t0_f + 1, t1_f))
                curve_raw[i] = float(np.max(onset_clean[t0_f:t1_f]))

            p98 = float(np.percentile(curve_raw, 98)) if len(curve_raw) > 1 else float(np.max(curve_raw))
            ref_max = builtins.max(p98, float(np.max(curve_raw)) * 0.5, 1e-6)
            raw_curve_01 = np.clip(curve_raw / ref_max, 0.0, 1.0)
            c_min, c_max = float(np.min(raw_curve_01)), float(np.max(raw_curve_01))
            if c_max - c_min > 1e-6:
                raw_curve_01 = (raw_curve_01 - c_min) / (c_max - c_min)

            gate_stft = np.interp(
                np.linspace(0, num_frames - 1, proc_len, dtype=np.float32),
                np.arange(num_frames, dtype=np.float32),
                np.power(raw_curve_01, 0.55)
            ).astype(np.float32)
            separated_proc = perc_wave_proc * (0.12 + 0.88 * gate_stft)
        else:
            sub_cut = 1.0 / (1.0 + np.exp(-(freqs - 95.0) / 20.0))
            eff_mask_vigor = mask_vigor * sub_cut[None, :]
            harm_mag = mag * eff_mask_vigor
            separated_proc = _istft_overlap_add(stft * eff_mask_vigor, proc_len)

            w_harm = (1.0 / (1.0 + np.exp(-(freqs - 110.0) / 30.0))) * (1.0 / (1.0 + np.exp((freqs - 4800.0) / 600.0)))
            harm_power = np.sum((harm_mag ** 2) * w_harm[None, :], axis=1)
            loudness_stft = np.power(harm_power + 1e-12, 0.3).astype(np.float32)

            curve_raw = np.interp(
                np.linspace(0.0, 1.0, num_frames, dtype=np.float32),
                np.linspace(0.0, 1.0, n_stft_frames, dtype=np.float32),
                loudness_stft
            ).astype(np.float32)
            if num_frames >= 5:
                kernel = np.array([0.1, 0.2, 0.4, 0.2, 0.1], dtype=np.float32)
                curve_base = np.convolve(np.pad(curve_raw, (2, 2), mode="edge"), kernel, mode="valid")
            elif num_frames >= 3:
                kernel = np.array([0.25, 0.5, 0.25], dtype=np.float32)
                curve_base = np.convolve(np.pad(curve_raw, (1, 1), mode="edge"), kernel, mode="valid")
            else:
                curve_base = curve_raw

            c_min, c_max = float(np.min(curve_base)), float(np.max(curve_base))
            if c_max - c_min > 1e-6:
                raw_curve_01 = (curve_base - c_min) / (c_max - c_min)
            else:
                raw_curve_01 = np.zeros_like(curve_base)

        # Apply user `smooth` (0.0 - 1.0) parameter to separated curve
        curve_01 = self._apply_curve_smoothing(raw_curve_01, smooth_val)

        if proc_len != seg_len:
            separated_audio = np.interp(
                np.linspace(0.0, 1.0, seg_len, dtype=np.float32),
                np.linspace(0.0, 1.0, proc_len, dtype=np.float32),
                separated_proc
            ).astype(np.float32)
        else:
            separated_audio = separated_proc

        peak = float(np.max(np.abs(separated_audio))) if len(separated_audio) > 0 else 0.0
        if peak > 1e-5:
            separated_audio = (separated_audio / peak) * 0.92

        scaled_vals = [round(float(out_min + float(v01) * (out_max - out_min)), 4) for v01 in curve_01]

        prev_sr = builtins.min(22050, sr)
        if prev_sr < sr and len(separated_audio) > 1:
            new_len = builtins.max(1, int(round(len(separated_audio) * (prev_sr / float(sr)))))
            x_old = np.linspace(0.0, 1.0, len(separated_audio))
            x_new = np.linspace(0.0, 1.0, new_len)
            prev_audio = np.interp(x_new, x_old, separated_audio).astype(np.float32)
        else:
            prev_audio = separated_audio
        wav_b64, view_url = self._encode_wav_bytes_and_temp_url(prev_audio, prev_sr, unique_id or "preview")
        payload = {
            "node_id": str(unique_id) if unique_id is not None else "",
            "separate": sep_mode,
            "length": dur_sec,
            "start": start_sec,
            "min": out_min,
            "max": out_max,
            "smooth": smooth_val,
            "values": scaled_vals,
            "raw_norm_values": [round(float(x), 4) for x in raw_curve_01],
            "norm_values": [round(float(x), 4) for x in curve_01],
            "audio_wav": wav_b64,
            "audio_url": view_url,
        }
        self._last_broadcast_payload = payload
        try:
            from server import PromptServer
            if PromptServer.instance is not None:
                PromptServer.instance.send_sync("RT_AUDIO_CURVE_UPDATED", payload)
        except Exception:
            pass

        out_mono_2d = np.expand_dims(separated_audio, axis=0)
        try:
            import torch
            audio_tensor = torch.from_numpy(out_mono_2d).unsqueeze(0)
        except Exception:
            audio_tensor = out_mono_2d
        out_audio_dict = {
            "waveform": audio_tensor,
            "sample_rate": int(sr)
        }
        return (scaled_vals, out_audio_dict)


__all__ = [
    "RTTimeSetNode",
    "RT3DStageNode",
    "RTStageEditNode",
    "RTShotsOutNode",
    "CameraControlNode",
    "CurvesGeneratorNode",
    "AudioCurveNode",
    "VideoCameraSolverNode",
    "GroupSwitchNode",
    "SelectCaseNode",
    "PassThroughNode",
]
