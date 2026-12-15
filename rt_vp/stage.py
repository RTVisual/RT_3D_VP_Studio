"""RT 3D VP Studio kernel — the 🏛️3D Stage scene pipeline, shared by both hosts.

`StageBuilder.build_stage` turns the editor scene (plus upstream stage_in / Camera Control inputs when running inside
ComfyUI) into the stage output that 🎬Shots out renders: studio work-lights stripped, Scene Layer visibility applied,
Camera Control packets embedded, all_* lists added. The ComfyUI node `RT3DStageNode` (nodes.py) and the standalone
renderer (render_request.prepare_stage_output) both call it, so they render the same scene.

Also here: scene (un)packing, JSON-safe copies, time-data normalisation and the 3D asset importer. Moved verbatim
from nodes.py (0.8.1); nodes.py re-exports the names. No ComfyUI dependency: `folder_paths` is used when present.
"""
import json
import math
import os
import re

import numpy as np

try:
    import folder_paths
except ImportError:
    folder_paths = None


def _json_default_serializer(obj):
    if hasattr(obj, "detach") and callable(obj.detach):
        return obj.detach().cpu().tolist()
    if hasattr(obj, "tolist") and callable(obj.tolist):
        return obj.tolist()
    if isinstance(obj, (np.floating, float)):
        return float(obj)
    if isinstance(obj, (np.integer, int)):
        return int(obj)
    if isinstance(obj, (set, tuple)):
        return list(obj)
    return str(obj)


def _json_safe_deepcopy(data):
    return json.loads(json.dumps(data, default=_json_default_serializer))


def rt_unpack_scene_obj(obj):
    """v0.7.1: expand the lossless compact "$rtpack" v2 scene format (see web/js/rt_3d_vp_studio.js).
    Plain (legacy) scene dicts are returned unchanged."""
    if not (isinstance(obj, dict) and obj.get("$rtpack") == 2 and isinstance(obj.get("scene"), dict)):
        return obj
    pool = obj.get("pool") or {}

    def expand(p):
        vals = p.get("v") or []
        frames = p["f"] if "f" in p else list(range(p.get("f0", 0), p.get("f0", 0) + len(vals)))
        interp = p.get("i")
        out = []
        for k, v in enumerate(vals):
            e = {"frame": frames[k], "value": v}
            if not p.get("ni"):
                e["interpolation"] = interp[k] if isinstance(interp, list) else interp
            out.append(e)
        return out

    def walk(o):
        if isinstance(o, list):
            return [walk(x) for x in o]
        if isinstance(o, dict):
            ref = o.get("$ref")
            if isinstance(ref, str) and ref in pool and len(o) == 1:
                return expand(pool[ref])
            return {k: walk(v) for k, v in o.items()}
        return o

    return walk(obj["scene"])


def _baked_from_stage_in(o):
    """S2 (0.8.2): baked by rt_vp/bake.py from a stage_in input."""
    b = o.get("baked") if isinstance(o, dict) else None
    return isinstance(b, dict) and b.get("from") == "stage_in"


def normalize_rt_time_data(raw_td=None, fallback_meta=None):
    """
    Normalizes `time date` (TIME_DATA) dictionary across RTTimeSet and RT3DStage.
    Guarantees consistent `start`, `end`, `start_frame`, `end_frame`, `total_frames`, `fps`, `width`, `height`.
    """
    src = raw_td if isinstance(raw_td, dict) else (fallback_meta if isinstance(fallback_meta, dict) else {})
    start_f = max(0, int(src.get("start", src.get("start_frame", 0))))
    raw_end = src.get("end", src.get("end_frame", src.get("total_frames", 120)))
    end_f = max(start_f + 1, int(raw_end if raw_end is not None else 120))
    fps_v = max(1, int(src.get("fps", 24)))
    res_obj = src.get("target_resolution") if isinstance(src.get("target_resolution"), dict) else {}
    width_v = max(64, int(src.get("width", res_obj.get("width", 1280))))
    height_v = max(64, int(src.get("height", res_obj.get("height", 720))))
    return {
        "start": start_f,
        "end": end_f,
        "start_frame": start_f,
        "end_frame": end_f,
        "total_frames": end_f,
        "fps": fps_v,
        "width": width_v,
        "height": height_v,
        "target_resolution": {"width": width_v, "height": height_v},
    }


def _rt_ply_world_aligned(path):
    """v0.7.1: PLYs written by 📹Camera Solver carry `comment rt_vp_world_aligned` -> no 3DGS flip / recentre."""
    try:
        with open(path, "rb") as f:
            head = f.read(1024)
        return b"comment rt_vp_world_aligned" in head
    except Exception:
        return False


def _project_asset_dirs():
    """0.9.0: the studio's current project folder's input/ and the shared 3d_assets (rt_vp/project_dir.py)."""
    try:
        from .server_core import project_asset_dirs
        return [d for p in project_asset_dirs() for d in (p, os.path.join(p, "3d_assets"))]
    except Exception:
        return []


class SceneAssetImporter:
    """
    Comprehensive 3D Asset Importer supporting Binary/ASCII FBX, OBJ, glTF/GLB, USD/USDA,
    and upstream ComfyUI 3D loaders and SCENE_DATA structures.
    Extracts full 3D scene graphs (meshes, geometries, lights, cameras).
    """
    @staticmethod
    def resolve_filepath(path_str):
        if not isinstance(path_str, str) or not path_str.strip():
            return None
        p = re.sub(r"\s*\[(input|output|temp)\]\s*$", "", path_str.strip(), flags=re.IGNORECASE).strip()
        if os.path.exists(p) and os.path.isfile(p):
            return os.path.abspath(p)

        if folder_paths:
            try:
                ann = folder_paths.get_annotated_filepath(p)
                if ann and os.path.isfile(ann):
                    return os.path.abspath(ann)
            except Exception:
                pass
            try:
                for get_dir in (folder_paths.get_input_directory, folder_paths.get_output_directory, folder_paths.get_temp_directory):
                    d = get_dir()
                    cand = os.path.join(d, p)
                    if os.path.isfile(cand):
                        return os.path.abspath(cand)
                    cand_base = os.path.join(d, os.path.basename(p))
                    if os.path.isfile(cand_base):
                        return os.path.abspath(cand_base)
                    for sub_d in ("3d", "audio", "clipspace"):
                        cand_sub = os.path.join(d, sub_d, os.path.basename(p))
                        if os.path.isfile(cand_sub):
                            return os.path.abspath(cand_sub)
            except Exception:
                pass

        plugin_dir = os.path.dirname(os.path.abspath(__file__))
        search_dirs = [
            os.path.join(plugin_dir, "web", "assets"),
            os.path.join(plugin_dir, "web"),
            plugin_dir,
            os.getcwd(),
            os.path.join(os.getcwd(), "input"),
            os.path.join(os.getcwd(), "input", "3d_assets"),
            *_project_asset_dirs(),
            os.path.join(os.getcwd(), "models"),
            os.path.join(os.getcwd(), "output"),
            os.path.join(os.getcwd(), "temp"),
        ]
        parent = os.path.dirname(os.getcwd())
        if parent and os.path.exists(parent):
            search_dirs.extend([
                os.path.join(parent, "input"),
                os.path.join(parent, "models"),
            ])

        for d in search_dirs:
            if not os.path.exists(d):
                continue
            candidate = os.path.join(d, p)
            if os.path.exists(candidate) and os.path.isfile(candidate):
                return os.path.abspath(candidate)
            candidate_base = os.path.join(d, os.path.basename(p))
            if os.path.exists(candidate_base) and os.path.isfile(candidate_base):
                return os.path.abspath(candidate_base)
        return None

    @staticmethod
    def load_any(source, scene_dict, total_frames=120, fps=30):
        if source is None:
            return []

        # Handle list or tuple of assets
        if isinstance(source, (list, tuple)):
            entities = []
            for item in source:
                sub = SceneAssetImporter.load_any(item, scene_dict, total_frames, fps)
                if sub:
                    entities.extend(sub)
            return entities

        # 1. If source is a dictionary (upstream SCENE_DATA or dict from 3D loader node)
        if isinstance(source, dict):
            # Check for path keys
            for path_key in ("filepath", "file_path", "path", "model_path", "mesh_path", "file", "filename", "model", "url"):
                if path_key in source and isinstance(source[path_key], str):
                    resolved = SceneAssetImporter.resolve_filepath(source[path_key])
                    if resolved:
                        return SceneAssetImporter.load_any(resolved, scene_dict, total_frames, fps)

            # Check if dict directly has vertices and faces
            if "vertices" in source and "faces" in source:
                verts = source["vertices"]
                faces = source["faces"]
                if hasattr(verts, "tolist"): verts = verts.tolist()
                if hasattr(faces, "tolist"): faces = faces.tolist()
                name = source.get("name", "Imported_Mesh")
                return [{
                    "id": f"imported_mesh_{abs(hash(str(source))) % 100000}",
                    "name": name,
                    "type": "custom_mesh",
                    "color": source.get("color", "#38bdf8"),
                    "pos": source.get("pos", [0, 0, 0]),
                    "rot": source.get("rot", [0, 0, 0]),
                    "scale": source.get("scale", [1, 1, 1]),
                    "geometry": {"vertices": verts, "faces": faces},
                    "keyframes": source.get("keyframes", {})
                }]

            return SceneAssetImporter.merge_scene_data(source, scene_dict)

        # 2. If source is an object (e.g. Trimesh or custom class instance)
        for attr in ("filepath", "file_path", "path", "filename", "model_path"):
            if hasattr(source, attr):
                val = getattr(source, attr)
                if isinstance(val, str):
                    resolved = SceneAssetImporter.resolve_filepath(val)
                    if resolved:
                        return SceneAssetImporter.load_any(resolved, scene_dict, total_frames, fps)

        # Support ComfyUI Image-to-3D MESH / KiuiMesh / Trimesh objects (.v/.f or .vertices/.faces)
        verts_attr = getattr(source, "vertices", None)
        if verts_attr is None:
            verts_attr = getattr(source, "v", None)
        faces_attr = getattr(source, "faces", None)
        if faces_attr is None:
            faces_attr = getattr(source, "f", None)

        if verts_attr is not None and faces_attr is not None:
            try:
                out_dir = os.path.join(os.getcwd(), "input", "3d_assets")
                os.makedirs(out_dir, exist_ok=True)
                mesh_name = getattr(source, "name", None) or "ImageTo3D_Mesh"
                safe_name = re.sub(r"[^a-zA-Z0-9_\-]", "_", str(mesh_name))
                # If object has trimesh .export(), export as .glb to preserve vertex colors/materials
                if hasattr(source, "export") and callable(source.export):
                    glb_filename = f"{safe_name}_{abs(hash(str(id(source)))) % 100000}.glb"
                    glb_path = os.path.join(out_dir, glb_filename)
                    source.export(glb_path)
                    if os.path.isfile(glb_path):
                        return SceneAssetImporter.load_any(glb_path, scene_dict, total_frames, fps)

                # Convert torch.Tensor / numpy array to OBJ file in input/3d_assets for fast Three.js loading
                v_np = verts_attr.detach().cpu().numpy() if hasattr(verts_attr, "detach") else np.asarray(verts_attr, dtype=np.float32)
                f_np = faces_attr.detach().cpu().numpy() if hasattr(faces_attr, "detach") else np.asarray(faces_attr, dtype=np.int32)
                if v_np.ndim == 3:
                    v_np = v_np[0]
                if f_np.ndim == 3:
                    f_np = f_np[0]

                vc_attr = getattr(source, "vc", getattr(source, "vertex_colors", None))
                vc_np = None
                if vc_attr is not None:
                    try:
                        vc_np = vc_attr.detach().cpu().numpy() if hasattr(vc_attr, "detach") else np.asarray(vc_attr, dtype=np.float32)
                        if vc_np.ndim == 3:
                            vc_np = vc_np[0]
                        if vc_np.max() > 1.0:
                            vc_np = vc_np / 255.0
                    except Exception:
                        vc_np = None

                obj_filename = f"{safe_name}_{abs(hash(v_np.tobytes()[:256])) % 100000}.obj"
                obj_path = os.path.join(out_dir, obj_filename)
                with open(obj_path, "w", encoding="utf-8") as objf:
                    objf.write(f"# Spark_keyframe_3dstudio Image-to-3D Export\no {safe_name}\n")
                    if vc_np is not None and len(vc_np) == len(v_np):
                        for idx_v in range(len(v_np)):
                            vx, vy, vz = float(v_np[idx_v][0]), float(v_np[idx_v][1]), float(v_np[idx_v][2])
                            cr, cg, cb = float(vc_np[idx_v][0]), float(vc_np[idx_v][1]), float(vc_np[idx_v][2])
                            objf.write(f"v {vx:.5f} {vy:.5f} {vz:.5f} {cr:.4f} {cg:.4f} {cb:.4f}\n")
                    else:
                        for idx_v in range(len(v_np)):
                            vx, vy, vz = float(v_np[idx_v][0]), float(v_np[idx_v][1]), float(v_np[idx_v][2])
                            objf.write(f"v {vx:.5f} {vy:.5f} {vz:.5f}\n")
                    for idx_f in range(len(f_np)):
                        i0, i1, i2 = int(f_np[idx_f][0]) + 1, int(f_np[idx_f][1]) + 1, int(f_np[idx_f][2]) + 1
                        objf.write(f"f {i0} {i1} {i2}\n")

                rel_path = os.path.join("3d_assets", obj_filename)
                serve_url = f"/rt_3d_vp/serve_3d?file={rel_path}"
                return [{
                    "id": f"img23d_{abs(hash(obj_filename)) % 100000}",
                    "name": safe_name,
                    "type": "group",
                    "modelFile": rel_path,
                    "modelUrl": serve_url,
                    "fileName": obj_filename,
                    "pos": [0, 0, 0],
                    "rot": [0, 0, 0],
                    "scale": [1, 1, 1],
                    "isExternalConnected": True,
                    "keyframes": {}
                }]
            except Exception as e:
                print(f"[SceneAssetImporter] Warning converting Image-to-3D MESH: {e}")



        # 3. If source is a string (file path or inline JSON)
        if isinstance(source, str):
            path_str = source.strip()
            if path_str.startswith("{") and path_str.endswith("}"):
                try:
                    d = json.loads(path_str)
                    return SceneAssetImporter.load_any(d, scene_dict, total_frames, fps)
                except Exception:
                    pass

            resolved_path = SceneAssetImporter.resolve_filepath(path_str)
            if not resolved_path:
                print(f"[SceneAssetImporter] Warning: Could not resolve 3D file path: {source}")
                return []

            ext = os.path.splitext(resolved_path)[1].lower()
            if ext in (".ply", ".splat"):
                return SceneAssetImporter.load_gaussian_splat(resolved_path)
            elif ext in (".fbx", ".obj", ".gltf", ".glb", ".usd", ".usda", ".usdc", ".usdz"):
                fname = os.path.basename(resolved_path)
                base_name = os.path.splitext(fname)[0]
                return [{
                    "id": f"ext_model_{abs(hash(resolved_path)) % 100000}",
                    "name": base_name,
                    "type": "group",
                    "modelFile": resolved_path,
                    "modelUrl": f"/rt_3d_vp/serve_3d?file={fname}",
                    "fileName": fname,
                    "pos": [0, 0, 0],
                    "rot": [0, 0, 0],
                    "scale": [1, 1, 1],
                    "isExternalConnected": True,
                    "keyframes": {}
                }]
            else:
                print(f"[SceneAssetImporter] Unsupported 3D file format: {ext}")
                return []

        return []

    @staticmethod
    def load_gaussian_splat(file_path):
        base_name = os.path.splitext(os.path.basename(file_path))[0]
        fname = os.path.basename(file_path)
        serve_url = f"/rt_3d_vp/serve_3d?file={fname}"
        return [{
            "id": f"gsplat_{abs(hash(file_path)) % 100000}",
            "name": f"3DGS_{base_name}",
            "type": "gaussian_splat",
            "modelFile": file_path,
            "modelUrl": serve_url,
            "fileName": fname,
            "splatMode": "scene",
            "splatScale": 1.0,
            "opacity": 1.0,
            "flipY": not _rt_ply_world_aligned(file_path),
            "autoCenter": not _rt_ply_world_aligned(file_path),
            "pos": [0, 0, 0],
            "rot": [0, 0, 0] if _rt_ply_world_aligned(file_path) else [180, 0, 0],
            "scale": [1, 1, 1],
            "keyframes": {}
        }]

    @staticmethod
    def merge_scene_data(upstream_scene, scene_dict):
        entities = []
        if not isinstance(upstream_scene, dict):
            return entities

        upstream_objs = list(upstream_scene.get("objects", []))
        existing_cam_ids = {o.get("id") for o in upstream_objs if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref")}
        for cam in upstream_scene.get("cameras", []):
            if isinstance(cam, dict) and cam.get("id") and cam.get("id") not in existing_cam_ids:
                upstream_objs.append(cam)
                existing_cam_ids.add(cam.get("id"))

        for obj in upstream_objs:
            if not isinstance(obj, dict):
                continue
            if obj.get("type") in ("grid", "camera_trajectory_curve", "trajectory_control_point", "trajectory_tangent_handle") or obj.get("id") == "grid_default":
                continue

            new_obj = _json_safe_deepcopy(obj)
            new_obj["ignoreEmbeddedCameras"] = False
            new_obj["isFromSceneIn"] = True
            entities.append(new_obj)
        return entities


class SceneKeyframeStudioNode:
    """
    ComfyUI Node: Scene Keyframe Studio
    Replaces real-time WASD control with traditional 3D Keyframe Animation & Timeline.
    Fully compatible with arturitu/ComfyUI-scene-camera-action STAGE_DATA and ACTING_DATA.
    """
    
    def _import_external_scene(self, scene_input, scene_dict, total_frames, fps):
        """
        Shares/merges upstream SCENE_DATA (scene_in) across multiple Spark_keyframe_3dstudio panels,
        or imports external 3D / Image-to-3D / 3DGS assets (model_3d_in) into scene_dict.
        """
        # If upstream is a full SCENE_DATA dictionary from another Spark_keyframe_3dstudio panel:
        # One-time snapshot of non-camera objects only (strictly excludes cameras and never overwrites downstream cameras!)
        if isinstance(scene_input, dict) and ("objects" in scene_input or "active_camera_id" in scene_input):
            # Studio lighting (工作室照明) is local to each 3D Stage viewport and never inherited from stage_in
            if "model_file" in scene_input and "model_file" not in scene_dict:
                scene_dict["model_file"] = scene_input["model_file"]
            scene_dict.pop("asset_library", None)

            local_ov = scene_dict.get("local_overrides") if isinstance(scene_dict.get("local_overrides"), dict) else {}
            deleted_ids = set(local_ov.get("deletedIds") or local_ov.get("deletedUpstreamIds") or [])
            local_mods = local_ov.get("modifiedObjects") if isinstance(local_ov.get("modifiedObjects"), dict) else (local_ov.get("objects") if isinstance(local_ov.get("objects"), dict) else {})

            def _merge_entity_with_local_patch(base_ent, patch_dict):
                if not isinstance(patch_dict, dict) or not patch_dict:
                    return base_ent
                merged = _json_safe_deepcopy(base_ent)
                for pk, pv in patch_dict.items():
                    if pk in ("childTransforms", "childColors", "childLights") and isinstance(pv, dict):
                        cur_map = dict(merged.get(pk) or {}) if isinstance(merged.get(pk), dict) else {}
                        for ck, cv in pv.items():
                            if pk == "childLights" and isinstance(cur_map.get(ck), dict) and isinstance(cv, dict):
                                cur_map[ck] = {**cur_map[ck], **_json_safe_deepcopy(cv)}
                            else:
                                cur_map[ck] = _json_safe_deepcopy(cv)
                        merged[pk] = cur_map
                    elif pk == "deletedChildNames" and isinstance(pv, list):
                        cur_del = list(merged.get("deletedChildNames") or [])
                        for dn in pv:
                            if dn not in cur_del:
                                cur_del.append(dn)
                        merged["deletedChildNames"] = cur_del
                    else:
                        merged[pk] = _json_safe_deepcopy(pv)
                return merged

            imported_entities = SceneAssetImporter.merge_scene_data(scene_input, scene_dict)
            if deleted_ids and isinstance(scene_dict.get("objects"), list):
                scene_dict["objects"] = [o for o in scene_dict["objects"] if not (isinstance(o, dict) and o.get("id") in deleted_ids)]
            detached_cams = set(local_ov.get("detachedUpstreamCameraIds") or [])
            existing_objs_list = scene_dict.setdefault("objects", [])
            existing_map = {o.get("id"): idx for idx, o in enumerate(existing_objs_list) if isinstance(o, dict)}
            up_cam_suffix_map = {}
            for idx, o in enumerate(existing_objs_list):
                if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref"):
                    oid_str = str(o.get("id") or "")
                    if oid_str.startswith("up_cam_"):
                        stripped_oid = re.sub(r"^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_", "", oid_str)
                        up_cam_suffix_map[stripped_oid] = (oid_str, idx)

            for ent in imported_entities:
                eid = ent.get("id")
                if not eid or eid in deleted_ids:
                    continue
                is_cam_ent = ent.get("type") in ("camera", "camera_ref")
                target_eid = eid
                target_idx = existing_map.get(eid)
                if is_cam_ent:
                    stripped_e = re.sub(r"^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_", "", str(eid))
                    if eid in detached_cams or stripped_e in detached_cams or ent.get("name") in detached_cams:
                        continue
                    if stripped_e in up_cam_suffix_map:
                        target_eid, target_idx = up_cam_suffix_map[stripped_e]
                    elif not str(eid).startswith("up_cam_") and target_idx is not None:
                        ex_candidate = existing_objs_list[target_idx]
                        # S2 (0.8.2): a camera baked from this stage_in is the same camera, not a local one
                        if isinstance(ex_candidate, dict) and not ex_candidate.get("isFromSceneIn") and not _baked_from_stage_in(ex_candidate):
                            target_eid = f"up_cam_stage_in_{eid}"
                            target_idx = existing_map.get(target_eid)
                ent_copy = _json_safe_deepcopy(ent)
                ent_copy["id"] = target_eid
                patch_for_eid = (local_mods.get(target_eid) or local_mods.get(eid)) if isinstance(local_mods, dict) else None
                merged_ent = _merge_entity_with_local_patch(ent_copy, patch_for_eid)
                merged_ent["id"] = target_eid
                if target_idx is None:
                    existing_objs_list.append(merged_ent)
                    existing_map[target_eid] = len(existing_objs_list) - 1
                else:
                    ex_obj = existing_objs_list[target_idx]
                    # S2 (0.8.2): upstream wins over its baked copy while the input is connected (no doubles)
                    if isinstance(ex_obj, dict) and (ex_obj.get("isFromSceneIn") or str(target_eid).startswith("up_cam_")
                                                     or _baked_from_stage_in(ex_obj)):
                        existing_objs_list[target_idx] = merged_ent
            return

        target_path = None
        if isinstance(scene_input, str):
            target_path = scene_input
        elif isinstance(scene_input, dict):
            for k in ("filepath", "file_path", "path", "model_path", "mesh_path", "file", "filename", "model", "url", "glb_path", "obj_path", "ply_path", "splat_path", "source"):
                if k in scene_input and isinstance(scene_input[k], str):
                    target_path = scene_input[k]
                    break
        else:
            for attr in ("filepath", "file_path", "path", "file", "filename", "source", "model_path", "glb_path", "obj_path", "ply_path"):
                if hasattr(scene_input, attr):
                    attr_val = getattr(scene_input, attr)
                    if isinstance(attr_val, str) and attr_val.strip():
                        target_path = attr_val
                        break
            if not target_path and hasattr(scene_input, "get_source") and callable(scene_input.get_source):
                try:
                    src_v = scene_input.get_source()
                    if isinstance(src_v, str) and src_v.strip():
                        target_path = src_v
                except Exception:
                    pass
            if not target_path:
                s_repr = str(scene_input).strip()
                if any(s_repr.lower().endswith(ext) for ext in (".fbx", ".glb", ".gltf", ".obj", ".usd", ".usda", ".usdz", ".ply", ".splat")):
                    target_path = s_repr

        if target_path:
            resolved = SceneAssetImporter.resolve_filepath(target_path)
            if resolved:
                ext = os.path.splitext(resolved)[1].lower()
                fname = os.path.basename(resolved)
                # Copy into input/3d_assets if outside input directory so frontend /rt_3d_vp/serve_3d can always serve it
                out_dir = os.path.join(os.getcwd(), "input", "3d_assets")
                os.makedirs(out_dir, exist_ok=True)
                dest_path = os.path.join(out_dir, fname)
                if os.path.abspath(resolved) != os.path.abspath(dest_path) and not os.path.exists(dest_path):
                    try:
                        import shutil
                        shutil.copy2(resolved, dest_path)
                    except Exception:
                        pass
                rel_serve = f"/rt_3d_vp/serve_3d?file=3d_assets/{fname}"
                if ext in (".fbx", ".glb", ".gltf", ".obj", ".usd", ".usda", ".ply", ".splat"):
                    scene_dict["model_file"] = resolved
                    base_n = os.path.splitext(fname)[0]
                    safe_base = re.sub(r'[^a-zA-Z0-9_\-]', '_', base_n or 'scene')
                    ent_type = "gaussian_splat" if ext in (".ply", ".splat") else "group"
                    obj_id = f"gsplat_{safe_base}" if ent_type == "gaussian_splat" else f"group_{safe_base}"
                    existing_objs = [o for o in scene_dict.get("objects", []) if isinstance(o, dict)]
                    existing_ids = {o.get("id") for o in existing_objs}
                    already_has_file = any(
                        os.path.basename(str(o.get("fileName") or o.get("modelFile") or "")) == fname
                        or (o.get("isFbxImported") and str(o.get("name") or "") == base_n)
                        for o in existing_objs
                    )
                    if obj_id not in existing_ids and not already_has_file:
                        scene_dict.setdefault("objects", []).append({
                            "id": obj_id,
                            "name": f"3DGS_{base_n}" if ent_type == "gaussian_splat" else base_n,
                            "type": ent_type,
                            "modelFile": f"3d_assets/{fname}",
                            "modelUrl": rel_serve,
                            "fileName": fname,
                            "pos": [0, 0, 0],
                            "rot": [180, 0, 0] if (ent_type == "gaussian_splat" and not _rt_ply_world_aligned(resolved)) else [0, 0, 0],
                            **({"flipY": False, "autoCenter": False} if (ext == ".ply" and _rt_ply_world_aligned(resolved)) else {}),
                            "scale": [1, 1, 1],
                            "isExternalConnected": True,
                            "keyframes": {}
                        })
                    return

        imported_entities = SceneAssetImporter.load_any(scene_input, scene_dict, total_frames, fps)
        if not imported_entities:
            return

        existing_ids = {o.get("id") for o in scene_dict.get("objects", []) if isinstance(o, dict)}
        for ent in imported_entities:
            if ent.get("id") not in existing_ids:
                scene_dict.setdefault("objects", []).append(ent)
                existing_ids.add(ent.get("id"))

    def _compile_camera_prompt_and_preflight(self, traj_list, default_p, default_r, default_f, n_frames, fps, target_profile, scene_dict):
        if not traj_list:
            traj_list = [{"frame": 0, "position": default_p, "rotation": default_r, "fov": default_f}]
        p0 = traj_list[0].get("position", default_p)
        p1 = traj_list[-1].get("position", default_p)
        r0 = traj_list[0].get("rotation", default_r)
        r1 = traj_list[-1].get("rotation", default_r)
        fov0 = float(traj_list[0].get("fov", default_f))
        fov1 = float(traj_list[-1].get("fov", default_f))

        # Local camera axes at start frame (YXZ Euler)
        rx0, ry0 = math.radians(float(r0[0])), math.radians(float(r0[1]))
        forward = np.array([-math.sin(ry0) * math.cos(rx0), math.sin(rx0), -math.cos(ry0) * math.cos(rx0)], dtype=np.float32)
        right = np.array([math.cos(ry0), 0.0, -math.sin(ry0)], dtype=np.float32)
        up = np.array([0.0, 1.0, 0.0], dtype=np.float32)
        disp = np.array([float(p1[0]) - float(p0[0]), float(p1[1]) - float(p0[1]), float(p1[2]) - float(p0[2])], dtype=np.float32)

        dolly_m = float(np.dot(disp, forward))
        truck_m = float(np.dot(disp, right))
        pedestal_m = float(np.dot(disp, up))
        d_pitch = float(r1[0]) - float(r0[0])
        d_yaw = float(r1[1]) - float(r0[1])
        d_fov = fov1 - fov0

        max_rot_step = 0.0
        max_pos_step = 0.0
        max_roll_abs = 0.0
        min_cam_y = float(p0[1])
        for i, item in enumerate(traj_list):
            pos_i = item.get("position", default_p)
            rot_i = item.get("rotation", default_r)
            min_cam_y = min(min_cam_y, float(pos_i[1]))
            max_roll_abs = max(max_roll_abs, abs(float(rot_i[2])))
            if i > 0:
                prev_p = traj_list[i - 1].get("position", default_p)
                prev_r = traj_list[i - 1].get("rotation", default_r)
                dp = math.sqrt(sum((float(pos_i[k]) - float(prev_p[k])) ** 2 for k in range(3)))
                dr = math.sqrt(sum((float(rot_i[k]) - float(prev_r[k])) ** 2 for k in range(3)))
                max_pos_step = max(max_pos_step, dp)
                max_rot_step = max(max_rot_step, dr)

        tags = []
        h3_cmds = []
        if dolly_m > 0.6:
            tags.append(f"Dolly In ({dolly_m:.1f}m)")
            h3_cmds.append("Push in")
        elif dolly_m < -0.6:
            tags.append(f"Dolly Out ({abs(dolly_m):.1f}m)")
            h3_cmds.append("Pull out")
        if truck_m > 0.6:
            tags.append(f"Truck Right ({truck_m:.1f}m)")
            h3_cmds.append("Truck right")
        elif truck_m < -0.6:
            tags.append(f"Truck Left ({abs(truck_m):.1f}m)")
            h3_cmds.append("Truck left")
        if pedestal_m > 0.5:
            tags.append(f"Crane Up ({pedestal_m:.1f}m)")
            h3_cmds.append("Pedestal up")
        elif pedestal_m < -0.5:
            tags.append(f"Crane Down ({abs(pedestal_m):.1f}m)")
            h3_cmds.append("Pedestal down")
        if d_yaw < -6.0:
            tags.append(f"Pan Right ({abs(d_yaw):.0f} deg)")
            h3_cmds.append("Pan right")
        elif d_yaw > 6.0:
            tags.append(f"Pan Left ({d_yaw:.0f} deg)")
            h3_cmds.append("Pan left")
        if d_pitch > 5.0:
            tags.append(f"Tilt Up ({d_pitch:.0f} deg)")
            h3_cmds.append("Tilt up")
        elif d_pitch < -5.0:
            tags.append(f"Tilt Down ({abs(d_pitch):.0f} deg)")
            h3_cmds.append("Tilt down")
        if abs(d_fov) > 4.0:
            tags.append("Zoom In" if d_fov < 0 else "Zoom Out")
            h3_cmds.append("Zoom in" if d_fov < 0 else "Zoom out")
        if max_roll_abs > 5.0:
            tags.append(f"Dutch Angle ({max_roll_abs:.0f} deg)")
        if not tags:
            tags.append("Static Camera Shot")
            h3_cmds.append("Static shot")

        focal_mm = int(round(36.0 / (2.0 * math.tan(math.radians(max(10.0, min(120.0, fov0)) * 0.5)))))
        lens_desc = f"{focal_mm}mm cinematic lens"
        if target_profile in ("minmax_h3", "h3_native"):
            cmd_prefix = f"[{', '.join(h3_cmds[:3])}] "
            prompt = f"{cmd_prefix}Cinematic camera movement (MinMax H3): {', '.join(tags)}, {lens_desc}, smooth professional motion."
        else:
            prompt = f"Cinematic camera movement ({target_profile}): {', '.join(tags)}, {lens_desc}, smooth professional motion."

        warnings = []
        rot_limit = 5.0 if target_profile in ("minmax_h3", "h3_native") else 5.5
        if max_rot_step > rot_limit:
            warnings.append(f"High angular velocity ({max_rot_step:.1f} deg/frame > {rot_limit} deg/frame).")
        if max_pos_step > 0.85:
            warnings.append(f"High linear speed ({max_pos_step:.2f} m/frame).")
        if min_cam_y < 0.0:
            warnings.append(f"Camera dips below ground plane (min Y = {min_cam_y:.2f}m).")
        if target_profile in ("minmax_h3", "h3_native") and len(h3_cmds) > 3:
            warnings.append(f"MinMax H3 recommends <= 3 simultaneous camera axes (detected {len(h3_cmds)}: {', '.join(h3_cmds)}).")
        if target_profile in ("wan_camera_native", "wan_move_native", "wanvideo_ati") and ((n_frames - 1) % 4 != 0):
            warnings.append(f"Profile {target_profile} recommends 4k+1 frames (e.g. 49, 81, 121), got {n_frames}.")

        report = {
            "status": "healthy" if not warnings else "warning",
            "profile": target_profile,
            "total_frames": n_frames,
            "fps": fps,
            "max_rot_deg_per_frame": round(max_rot_step, 2),
            "max_pos_m_per_frame": round(max_pos_step, 3),
            "max_roll_deg": round(max_roll_abs, 1),
            "min_camera_y": round(min_cam_y, 2),
            "warnings": warnings
        }
        return prompt, report


    def _evaluate_easing_factor(self, u, mode="smooth"):
        u = max(0.0, min(1.0, float(u)))
        if mode == "linear":
            return u
        if mode == "ease_in":
            return u * u
        if mode == "ease_out":
            return 1.0 - (1.0 - u) * (1.0 - u)
        if mode == "ease_in_out":
            return 2.0 * u * u if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 2) / 2.0
        return u * u * (3.0 - 2.0 * u)

    def _interpolate_property(self, keyframe_list, current_frame, default):
        """Standard linear / smooth (Catmull-Rom Hermite) keyframe interpolation helper"""
        if not keyframe_list:
            return default
        
        sorted_keys = sorted(keyframe_list, key=lambda k: k["frame"])
        if current_frame <= sorted_keys[0]["frame"]:
            return sorted_keys[0]["value"]
        if current_frame >= sorted_keys[-1]["frame"]:
            return sorted_keys[-1]["value"]

        for i in range(len(sorted_keys) - 1):
            k1 = sorted_keys[i]
            k2 = sorted_keys[i + 1]
            if k1["frame"] <= current_frame <= k2["frame"]:
                f_span = k2["frame"] - k1["frame"]
                if f_span == 0:
                    return k1["value"]
                u = (current_frame - k1["frame"]) / float(f_span)
                interp = k1.get("interpolation", "smooth")

                if interp in ("step", "hold"):
                    return k1["value"]
                elif interp not in ("smooth", "bezier"):
                    w = self._evaluate_easing_factor(u, interp)
                    v1 = np.array(k1["value"], dtype=float)
                    v2 = np.array(k2["value"], dtype=float)
                    res = v1 + w * (v2 - v1)
                    return res.tolist() if isinstance(k1["value"], (list, tuple)) else float(res)

                # Smooth Catmull-Rom cubic Hermite spline
                v1 = np.array(k1["value"], dtype=float)
                v2 = np.array(k2["value"], dtype=float)

                if i > 0:
                    v_prev = np.array(sorted_keys[i - 1]["value"], dtype=float)
                    f_prev = sorted_keys[i - 1]["frame"]
                    s1 = (v2 - v_prev) / float(k2["frame"] - f_prev)
                else:
                    s1 = (v2 - v1) / float(f_span)

                if i + 2 < len(sorted_keys):
                    v_next = np.array(sorted_keys[i + 2]["value"], dtype=float)
                    f_next = sorted_keys[i + 2]["frame"]
                    s2 = (v_next - v1) / float(f_next - k1["frame"])
                else:
                    s2 = (v2 - v1) / float(f_span)

                u2 = u * u
                u3 = u2 * u
                h00 = 2.0 * u3 - 3.0 * u2 + 1.0
                h10 = (u3 - 2.0 * u2 + u) * float(f_span)
                h01 = -2.0 * u3 + 3.0 * u2
                h11 = (u3 - u2) * float(f_span)

                val = h00 * v1 + h10 * s1 + h01 * v2 + h11 * s2
                return val.tolist()
                
        return default


class StageBuilder(SceneKeyframeStudioNode):
    """🏛️3D Stage scene pipeline (the body of RT3DStageNode.build_stage)."""

    def build_stage(self, scene_json="{}", stage_in=None, scene_in=None, model_3d_in=None, camera_control=None, **kwargs):
        raw_stage_inputs = []
        if stage_in is not None:
            raw_stage_inputs.append(stage_in)
        if scene_in is not None:
            raw_stage_inputs.append(scene_in)
        for k in sorted(kwargs.keys()):
            if (k.startswith("stage_in") or k.startswith("scene_in")) and kwargs[k] is not None:
                raw_stage_inputs.append(kwargs[k])

        model_inputs = []
        if model_3d_in is not None:
            model_inputs.append(model_3d_in)
        for k in sorted(kwargs.keys()):
            if k.startswith("model_3d_in") and kwargs[k] is not None:
                model_inputs.append(kwargs[k])

        # Partition raw_stage_inputs into SCENE_DATA stage dicts vs 3D model inputs so stage_in seamlessly accepts both!
        scene_inputs = []
        for s_item in raw_stage_inputs:
            if isinstance(s_item, dict) and any(k in s_item for k in ("objects", "cameras", "camera_shots", "scene_layers")):
                scene_inputs.append(s_item)
            elif s_item is not None:
                model_inputs.append(s_item)

        camera_control_map = {}
        if camera_control is not None:
            camera_control_map["camera_control"] = camera_control
        for k in sorted(kwargs.keys()):
            if k.startswith("camera_control") and kwargs[k] is not None:
                camera_control_map[k] = kwargs[k]

        for legacy_k in ("start", "end", "start_frame", "end_frame", "total_frames", "fps", "width", "height"):
            kwargs.pop(legacy_k, None)

        upstream_time_data = kwargs.pop("time date", None) or kwargs.pop("time_data", None)
        if not isinstance(upstream_time_data, dict):
            for s_in in scene_inputs:
                if isinstance(s_in, dict) and isinstance(s_in.get("time_data") or s_in.get("meta"), dict):
                    upstream_time_data = s_in.get("time_data") or s_in.get("meta")
                    break

        scene_dict = {}
        parsed_meta = {}
        if scene_json and scene_json.strip() != "{}":
            try:
                scene_dict = rt_unpack_scene_obj(json.loads(scene_json))
                parsed_meta = scene_dict.get("meta", {})
            except Exception:
                pass
        # S1 (0.8.2): a scene linked to a project renders the project file when the file is newer than the node's copy
        if isinstance(scene_dict, dict) and isinstance(scene_dict.get("meta"), dict) and scene_dict["meta"].get("rtvp_project"):
            try:
                from . import project_link
                newer, note = project_link.newest_scene(scene_dict, project_link.current_projects_dir())
                if note:
                    print(f"[RT 3D VP Studio] 3D Stage: {note}")
                if newer is not scene_dict:
                    scene_dict = newer
                    parsed_meta = scene_dict.get("meta", {})
            except Exception as _link_err:
                print(f"[RT 3D VP Studio] 3D Stage: project link check failed: {_link_err}")

        time_data = normalize_rt_time_data(upstream_time_data, parsed_meta)
        total_frames = time_data["end"]
        fps = time_data["fps"]

        # Merge upstream stage_in* (SCENE_DATA) or purge residual isFromSceneIn objects when disconnected
        if scene_inputs:
            local_ov_stage = scene_dict.get("local_overrides") if isinstance(scene_dict.get("local_overrides"), dict) else {}
            del_up_shots = set(local_ov_stage.get("deletedUpstreamShotIds") or [])
            detach_up_cams = set(local_ov_stage.get("detachedUpstreamCameraIds") or [])
            synced_up_shots_all = []
            for s_in in scene_inputs:
                self._import_external_scene(s_in, scene_dict, total_frames, fps)
                if isinstance(s_in, dict):
                    if not scene_dict.get("cameras") and isinstance(s_in.get("cameras"), list):
                        scene_dict["cameras"] = _json_safe_deepcopy(s_in["cameras"])
                    if not scene_dict.get("scene_layers") and isinstance(s_in.get("scene_layers"), list):
                        scene_dict["scene_layers"] = _json_safe_deepcopy(s_in["scene_layers"])
                    up_shots_in = s_in.get("camera_shots") if isinstance(s_in.get("camera_shots"), list) else []
                    cur_objs = scene_dict.get("objects") if isinstance(scene_dict.get("objects"), list) else []
                    for idx_us, us in enumerate(up_shots_in):
                        if not isinstance(us, dict) or us.get("enabled") is False:
                            continue
                        raw_sid = str(us.get("id") or f"shot_{idx_us + 1}")
                        up_sid = raw_sid if raw_sid.startswith("up_shot_") else f"up_shot_{raw_sid}"
                        raw_rowid = str(us.get("rowId") or raw_sid)
                        up_rowid = raw_rowid if raw_rowid.startswith("up_shot_") else f"up_shot_{raw_rowid}"
                        if raw_sid in del_up_shots or up_sid in del_up_shots or raw_rowid in del_up_shots or up_rowid in del_up_shots:
                            continue
                        raw_cid = str(us.get("cameraId") or "")
                        stripped_cid = re.sub(r"^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_", "", raw_cid)
                        if raw_cid in detach_up_cams or stripped_cid in detach_up_cams or (us.get("cameraName") and us.get("cameraName") in detach_up_cams):
                            continue
                        resolved_cid = raw_cid
                        for o_c in cur_objs:
                            if not isinstance(o_c, dict) or o_c.get("type") not in ("camera", "camera_ref"):
                                continue
                            oc_id = str(o_c.get("id") or "")
                            oc_stripped = re.sub(r"^up_cam_(?:stage_in(?:_\d+)?|scene_in(?:_\d+)?|[^_]+)_", "", oc_id)
                            if oc_id == raw_cid or (stripped_cid and oc_stripped == stripped_cid and oc_id.startswith("up_cam_")):
                                resolved_cid = oc_id
                                break
                        us_copy = _json_safe_deepcopy(us)
                        us_copy["id"] = up_sid
                        us_copy["rowId"] = up_rowid
                        us_copy["cameraId"] = resolved_cid or us.get("cameraId")
                        us_copy["isFromStageIn"] = True
                        us_copy["enabled"] = True
                        synced_up_shots_all.append(us_copy)
            if synced_up_shots_all:
                existing_shots = scene_dict.get("camera_shots") if isinstance(scene_dict.get("camera_shots"), list) else []
                synced_ids = {s.get("id") for s in synced_up_shots_all}
                # S2 (0.8.2): a shot baked from stage_in is replaced by the live upstream shot of the same id
                local_only_shots = [s for s in existing_shots if isinstance(s, dict) and not s.get("isFromStageIn")
                                    and not (_baked_from_stage_in(s) and s.get("id") in synced_ids)]
                scene_dict["camera_shots"] = synced_up_shots_all + local_only_shots
            elif not scene_dict.get("camera_shots"):
                for s_in in scene_inputs:
                    if isinstance(s_in, dict) and isinstance(s_in.get("camera_shots"), list):
                        scene_dict["camera_shots"] = _json_safe_deepcopy(s_in["camera_shots"])
                        break
        else:
            if isinstance(scene_dict.get("objects"), list):
                scene_dict["objects"] = [o for o in scene_dict["objects"] if not (isinstance(o, dict) and o.get("isFromSceneIn"))]
            if isinstance(scene_dict.get("cameras"), list):
                scene_dict["cameras"] = [c for c in scene_dict["cameras"] if not (isinstance(c, dict) and c.get("isFromSceneIn"))]

        # Merge external 3D models connected directly to stage_in* (or legacy model_3d_in*)
        if model_inputs:
            for m_in in model_inputs:
                self._import_external_scene(m_in, scene_dict, total_frames, fps)
        else:
            if isinstance(scene_dict.get("objects"), list):
                scene_dict["objects"] = [o for o in scene_dict["objects"] if not (isinstance(o, dict) and o.get("isExternalConnected") and not o.get("isFromSceneIn"))]

        # Strip studio lighting (工作室照明) completely from stage_out
        scene_out = _json_safe_deepcopy(scene_dict) if isinstance(scene_dict, dict) else {}
        scene_out.pop("studio_lighting_enabled", None)
        scene_out.pop("studio_lighting_intensity", None)

        raw_layers = scene_out.get("scene_layers") or []
        raw_shots = scene_out.get("camera_shots") or []
        all_layers = [dict(l) for l in raw_layers if isinstance(l, dict)] if isinstance(raw_layers, list) else []
        enabled_layers = [l for l in all_layers if l.get("enabled") is not False]
        disabled_layers = [l for l in all_layers if l.get("enabled") is False]

        all_shots_prepared = []
        enabled_shots = []
        for s in (raw_shots if isinstance(raw_shots, list) else []):
            if not isinstance(s, dict):
                continue
            s_copy = dict(s)
            if s_copy.get("isFromStageIn") or s_copy.get("isImportedCameraShot") or (not s_copy.get("appliedPorts") and s_copy.get("embeddedControlPackets")):
                pkts = list(s_copy.get("embeddedControlPackets") or [])
            else:
                pkts = []
                existing_by_port = {
                    p.get("_portName"): p
                    for p in (s_copy.get("embeddedControlPackets") or [])
                    if isinstance(p, dict) and p.get("_portName")
                }
                for p_name in (s_copy.get("appliedPorts") or []):
                    if p_name in camera_control_map and isinstance(camera_control_map[p_name], dict):
                        cc_pkt = {
                            k: v for k, v in camera_control_map[p_name].items()
                            if k not in ("poses", "rt_matrices", "camera_matrices", "c2w", "w2c")
                        }
                        cc_pkt = _json_safe_deepcopy(cc_pkt)
                        cc_pkt["_portName"] = p_name
                        eff_st = s_copy.get("_fullSrcStart", s_copy.get("start"))
                        eff_ed = s_copy.get("_fullSrcEnd", s_copy.get("end"))
                        if eff_st is not None:
                            cc_pkt["start"] = eff_st
                        if eff_ed is not None:
                            cc_pkt["end"] = eff_ed
                        pkts.append(cc_pkt)
                    elif p_name in existing_by_port:
                        pkts.append(existing_by_port[p_name])
            s_copy["embeddedControlPackets"] = pkts
            all_shots_prepared.append(s_copy)
            if s_copy.get("enabled") is not False:
                enabled_shots.append(s_copy)

        all_objs = [dict(o) for o in (scene_out.get("objects") or []) if isinstance(o, dict)]
        existing_cam_ids = {o.get("id") for o in all_objs if o.get("type") in ("camera", "camera_ref")}
        for c in (scene_out.get("cameras") or []):
            if isinstance(c, dict) and c.get("id") and c.get("id") not in existing_cam_ids:
                all_objs.append(dict(c))
                existing_cam_ids.add(c.get("id"))

        # Preserve full unfiltered lists in stage_out so downstream `stage_edit` and `Shots out`
        # can select ANY Scene Layer or Camera Shot even if hidden in upstream 3D Stage viewport!
        scene_out["all_objects"] = _json_safe_deepcopy(all_objs)
        scene_out["all_scene_layers"] = _json_safe_deepcopy(all_layers)
        scene_out["all_camera_shots"] = _json_safe_deepcopy(all_shots_prepared)

        picked_cam_ids = {s.get("cameraId") for s in enabled_shots if s.get("cameraId")}
        enabled_obj_ids = {oid for l in enabled_layers for oid in (l.get("objectIds") or [])}
        disabled_obj_ids = {oid for l in disabled_layers for oid in (l.get("objectIds") or [])}

        needed_null_ids = set()
        for o in all_objs:
            if o.get("type") in ("camera", "camera_ref") and o.get("id") in picked_cam_ids:
                pid = o.get("parentId")
                while pid:
                    needed_null_ids.add(pid)
                    parent_o = next((x for x in all_objs if x.get("id") == pid), None)
                    pid = parent_o.get("parentId") if parent_o else None

        no_layers_checked = (len(all_layers) > 0 and len(enabled_layers) == 0)
        filtered_objs = []
        for o in all_objs:
            oid = o.get("id")
            otype = o.get("type")
            is_cam = otype in ("camera", "camera_ref")
            is_null = (otype == "null")

            if no_layers_checked:
                if len(enabled_shots) > 0:
                    if (is_cam and oid in picked_cam_ids) or (is_null and oid in needed_null_ids):
                        filtered_objs.append(o)
                continue
            else:
                if is_cam:
                    if len(all_shots_prepared) > 0 and (oid not in picked_cam_ids) and (oid not in enabled_obj_ids):
                        continue
                    if oid in disabled_obj_ids and oid not in picked_cam_ids:
                        continue
                elif is_null:
                    if oid in disabled_obj_ids and oid not in needed_null_ids:
                        continue
                else:
                    if o.get("hiddenBySceneLayer") is True or (oid in disabled_obj_ids and oid not in enabled_obj_ids):
                        continue
                    if len(disabled_layers) > 0 and len(enabled_obj_ids) > 0 and (oid not in enabled_obj_ids) and (o.get("parentId") not in enabled_obj_ids):
                        continue
                filtered_objs.append(o)

        scene_out["objects"] = filtered_objs
        scene_out["cameras"] = [o for o in filtered_objs if isinstance(o, dict) and o.get("type") in ("camera", "camera_ref")]
        scene_out["scene_layers"] = enabled_layers
        scene_out["camera_shots"] = enabled_shots
        scene_out["camera_controls_connected"] = list(camera_control_map.keys())
        scene_out["time_data"] = time_data
        scene_out["meta"] = time_data
        if isinstance(parsed_meta, dict) and isinstance(parsed_meta.get("rtvp_project"), dict):
            # S1/S3 (0.8.2): downstream (Shots out archive, exports) keeps knowing which project this stage belongs to
            scene_out["meta"] = {**time_data, "rtvp_project": dict(parsed_meta["rtvp_project"])}

        return (time_data, scene_out)


def build_stage(scene, **inputs):
    """Convenience: editor scene dict -> (time_data, stage_out), as ComfyUI's 🏛️3D Stage node computes it."""
    return StageBuilder().build_stage(scene_json=json.dumps(scene), **inputs)


def _decode_audio(path, sample_rate):
    """Any audio file ffmpeg reads -> float32 (2, n) at sample_rate (PyAV, as ComfyUI's own Load Audio). Levels are
    kept: mono goes to both channels as is (ffmpeg's stereo upmix would lower it 3 dB)."""
    import av
    chunks = []
    with av.open(path) as f:
        rs = av.AudioResampler(format="fltp", rate=sample_rate)  # the file's own channel layout
        for fr in f.decode(audio=0):
            chunks += [o.to_ndarray() for o in rs.resample(fr)]
        chunks += [o.to_ndarray() for o in rs.resample(None)]
    if not chunks:
        return np.zeros((2, 0), np.float32)
    a = np.concatenate(chunks, axis=1).astype(np.float32)
    # shortcut: more than two channels keeps the first two (front L/R), no downmix; upgrade if surround sources appear
    return np.repeat(a, 2, axis=0) if a.shape[0] == 1 else a[:2]


def stage_audio(stage_out, sample_rate=48000, log=print):
    """0.8.7: the stage's audio_tracks (set_audio) mixed over its frame range [start, end) -> ComfyUI AUDIO
    {waveform (1, 2, n), sample_rate}. A track starts at its stage frame; no tracks = silence of the stage's length."""
    import torch
    td = normalize_rt_time_data((stage_out or {}).get("time_data") or (stage_out or {}).get("meta"))
    f0, fps = td["start"], float(td["fps"])
    mix = np.zeros((2, max(1, round((td["end"] - f0) / fps * sample_rate))), np.float32)
    for t in (stage_out or {}).get("audio_tracks") or []:
        path = SceneAssetImporter.resolve_filepath((t or {}).get("file"))
        if not path:
            log(f"[RT 3D VP Studio] audio_out: file not found, track skipped: {(t or {}).get('file')}")
            continue
        wav = _decode_audio(path, sample_rate)
        off = round((int(t.get("start") or 0) - f0) / fps * sample_rate)  # negative: the track began before the range
        src, dst = max(0, -off), max(0, off)
        k = min(wav.shape[1] - src, mix.shape[1] - dst)
        if k > 0:
            mix[:, dst:dst + k] += wav[:, src:src + k]
    return {"waveform": torch.from_numpy(mix).unsqueeze(0), "sample_rate": sample_rate}
