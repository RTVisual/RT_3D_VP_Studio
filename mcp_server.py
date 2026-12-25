#!/usr/bin/env python3
"""
RT 3D VP Studio (v0.9.4) - Standard MCP (Model Context Protocol) Server (stdio JSON-RPC 2.0)
Zero external dependencies required (runs with standard Python 3).
Register in Claude Code via:
  claude mcp add rt-3d-vp -- python3 /path/to/ComfyUI/custom_nodes/RT_3D_VP_Studio/mcp_server.py
"""
import os
import sys
import json
import base64
import urllib.request
import urllib.error
import urllib.parse

COMFY_URL = os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188").rstrip("/")
# M1b: the standalone studio (`rtvp.py serve`, port 8199) serves the same /rt_3d_vp API. Which host a call goes to:
# rt_vp/agent_route.py (studio first while one of its pages is open; COMFYUI_URL / RTVP_MCP_TARGET pin a host).
STANDALONE_URL = os.environ.get("RT_VP_STANDALONE_URL", "http://127.0.0.1:8199").rstrip("/")
_URL_PINNED = "COMFYUI_URL" in os.environ
# MCP clients abandon a tool call after ~60 s (Claude Code: "Request timed out"), and the result of a call that timed out
# is lost — including the job id of a render / generation that keeps running. Long tools therefore wait at most this
# long, then return {status: running, job_id}; the agent polls with rt_gen_job / rt_render_shot(job_id).
MAX_WAIT = max(1.0, min(float(os.environ.get("RTVP_MCP_MAX_WAIT", "45")), 50.0))


# 0.8.2: transport + host routing live in the kernel (rt_vp/agent_route.py), shared with rt_ctl.py: the studio wins
# when one of its pages is open, else ComfyUI first; job lookups and studio-only routes try the other host too.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rt_vp.agent_route import Router, not_404 as _not_404, job_found as _job_found  # noqa: E402

_ROUTER = Router(COMFY_URL, STANDALONE_URL, _URL_PINNED)

# 0.8.3: who is calling — RT Monitor messages are addressed per agent (claude / codex / antigravity), with separate read
# marks and online state. RTVP_AGENT wins; otherwise the MCP client's own name from `initialize`.
_AGENT = {"id": os.environ.get("RTVP_AGENT", "").strip().lower() or None}


def _agent_from_client(info):
    name = str((info or {}).get("name") or "").lower()
    for k in ("claude", "codex", "antigravity"):
        if k in name:
            return k
    return "claude"  # 0.8.9: any other client (e.g. Claude desktop's "local-agent-mode-…") is Claude, not a new monitor agent


def _agent():
    return _AGENT["id"] or "claude"


def _call_comfy(method, path, payload=None, timeout=40.0, find=None):
    return _ROUTER.call(method, path, payload, timeout, find=find)


# v0.7.1: ops are defined once in web/ops.schema.json (shared with the studio front-end and the docs)
_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
_SCHEMA_PATH = os.path.join(_PLUGIN_DIR, "web", "ops.schema.json")


def _load_ops_schema():
    try:
        with open(_SCHEMA_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"ops": {}, "common_params": {}}


OPS_SCHEMA = _load_ops_schema()
OP_SPECS = {}
for _name, _spec in (OPS_SCHEMA.get("ops") or {}).items():
    OP_SPECS[_name] = _spec
    for _al in _spec.get("aliases") or []:
        OP_SPECS[_al] = _spec
OP_ACTIONS = sorted(OP_SPECS.keys())
_COMMON = set((OPS_SCHEMA.get("common_params") or {}).keys()) | {"op", "type", "action", "timeout", "request_id", "queue_workflow"}
_PY_TYPES = {"array": list, "object": dict, "boolean": bool, "string": str}


def _is_num(x):
    try:
        float(x)
        return x.strip() != ""
    except Exception:
        return False


_BLEND_JOBS = {}  # job id -> (process, its log, the .blend)


def _import_blend(args):
    """rt_blend.py as a process of its own: it outlives this call, and this server."""
    import subprocess
    import tempfile
    import threading
    from rt_vp.platform_util import popen_detached
    job = str(args.get("job_id") or "")
    if not job:
        blend = os.path.abspath(os.path.expanduser(str(args.get("path") or "")))
        if not os.path.isfile(blend):
            return {"status": "error", "message": f"no such file: {blend}"}
        job = next((j for j, (p, _, b) in _BLEND_JOBS.items() if b == blend and p.poll() is None), "")  # two at once would write the same files
    if not job:
        cmd = [sys.executable, "-X", "utf8", os.path.join(_PLUGIN_DIR, "rt_blend.py"), blend,
               f"--port={urllib.parse.urlsplit(STANDALONE_URL).port or 80}"]
        cmd += [f"--{k}={args[k]}" for k in ("name", "blender") if args.get(k)]
        cmd += ["--force"] * bool(args.get("force")) + ["--no-open"] * (args.get("open") is False)
        fd, log = tempfile.mkstemp(prefix="rtvp_blend_", suffix=".log")
        with os.fdopen(fd, "wb") as f:
            p = popen_detached(cmd, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT)
        threading.Thread(target=p.wait, daemon=True).start()  # collect it when it ends, not when somebody asks: until then it looks alive to others
        job = f"blend_{p.pid}"
        _BLEND_JOBS[job] = (p, log, blend)
    if job not in _BLEND_JOBS:
        return {"status": "error", "message": f"unknown job {job}: finished and reported, or started by another session. Import the "
                                              "file again: what is already converted is not converted twice"}
    p, log, blend = _BLEND_JOBS[job]
    try:
        p.wait(MAX_WAIT)
    except subprocess.TimeoutExpired:
        pass
    code = p.poll()
    with open(log, encoding="utf-8", errors="replace") as f:
        lines = [x.removeprefix("[blend]").strip() for x in f if x.strip()]
    if code is None:
        return {"status": "running", "job_id": job, "log": lines[-3:], "message": "still importing: call rt_import_blend again with this job_id"}
    del _BLEND_JOBS[job]
    os.remove(log)
    project = next((x.split("：", 1)[1] for x in lines if x.startswith("项目：")), None)
    return {"status": "error" if code else "ok", "project": project, "log": lines[-40:]}


def validate_ops(ops):
    """Static validation against the schema (same rules as the studio front-end). Returns list of issues."""
    issues = []
    if not isinstance(ops, list):
        return [{"error": "ops must be a list"}]
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            issues.append({"op_index": i, "error": "op must be an object"})
            continue
        action = str(op.get("action") or op.get("op") or "").strip().lower()
        spec = OP_SPECS.get(action)
        if not action:
            issues.append({"op_index": i, "error": 'missing "action"'})
            continue
        if spec is None:
            issues.append({"op_index": i, "action": action, "error": "unknown action", "known": OP_ACTIONS})
            continue
        params = spec.get("params") or {}
        unknown = [k for k in op if k not in params and k not in _COMMON]
        if unknown:
            issues.append({"op_index": i, "action": action, "unknown_params": unknown})
        for k, pd in params.items():
            if pd.get("required") and k not in op and not (k == "target" and (op.get("id") or op.get("name"))):
                issues.append({"op_index": i, "action": action, "missing_param": k})
            if k not in op or not pd.get("type"):
                continue
            v, t = op[k], pd["type"]

            def _ok(tt):
                if tt in ("number", "integer"):  # same rule as the studio front-end: numeric strings are parsed
                    return (isinstance(v, (int, float)) and not isinstance(v, bool)) or (isinstance(v, str) and _is_num(v))
                return isinstance(v, _PY_TYPES.get(tt, object))
            ok = any(_ok(tt) for tt in str(t).split("|"))  # "number|array" = either
            if not ok:
                issues.append({"op_index": i, "action": action, "param": k, "expected": t, "got": type(v).__name__})
            elif pd.get("enum") and v not in pd["enum"]:
                issues.append({"op_index": i, "action": action, "param": k, "expected_one_of": pd["enum"], "got": v})
    return issues


_NODE_ID_PROP = {"type": "string", "description": "Optional 🏛️3D Stage node id (default: focused Stage, else first Stage)"}

TOOLS = [
    {
        "name": "rt_inspect_stage",
        "description": ("Inspect the live RT 3D VP Studio stage (ComfyUI, or the standalone studio from `rtvp.py serve`). "
                        "Default detail=summary: counts by type, one compact row per object (id, type, pos, path / "
                        "keyframes / light only when set), cameras, path curves (without control points), Shot Edit "
                        "shots (prompt cut to 200 chars), scene layers. Narrow with query (substring of id or name) or "
                        "ids (full rows in `details`). detail=full returns everything incl. the colour-card map (can be "
                        "100+ KB on a real scene)."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "node_id": _NODE_ID_PROP,
                "detail": {"type": "string", "enum": ["summary", "full"], "default": "summary"},
                "query": {"type": "string", "description": "Only objects whose id or name contains this (case-insensitive)"},
                "ids": {"type": "array", "items": {"type": "string"}, "description": "Only these objects, with full rows in `details`"},
                "limit": {"type": "integer", "description": "Max object rows (default 300)"},
                "color_map": {"type": "boolean", "description": "Also return object id -> colour-pass hex (summary mode)"},
            },
        },
    },
    {
        "name": "rt_apply_stage_ops",
        "description": (
            "Run live 3D Stage ops in order (one undo step per batch). Actions: "
            "clear_scene|reset_scene, add_object|update_object|upsert_object, delete_object|remove_object, "
            "add_camera|update_camera|upsert_camera, add_curve|update_curve|upsert_curve, bind_curve, "
            "set_keyframes|add_keyframe, add_shot|update_shot|set_shots, clear_shots, set_studio_lighting, "
            "set_timeline, set_viewport, capture_preview, configure_shots_out, "
            "add_graph_node|connect_graph_nodes|list_graph_nodes, queue_comfy_workflow. "
            "Prefer upsert_* (idempotent). add_object never dedupes ids; update_object/update_camera silently skip if not found; "
            "update_shot/update_curve change only the fields you pass (others keep their values) and skip if not found. "
            "Rules: never touch grid_default; the floor is object_type plane (Grid: flat 5x5 m at the origin; set size, omit rot); character is Y-up (omit rot unless yaw needed); "
            "lights use look_at & default intensity 1.0; cameras prefer look_at/target. rot is in degrees. "
            "Ops missing from applied_ops were skipped (target not found). Full parameters: AGENT_REFERENCE.md."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ops": {
                    "type": "array",
                    "description": "List of operation objects executed sequentially in the live 3D viewport",
                    "items": {
                        "type": "object",
                        "properties": {
                            "action": {"type": "string", "enum": OP_ACTIONS},
                            "id": {"type": "string"},
                            "name": {"type": "string"},
                            "target": {"type": "string", "description": "Entity id/name (keyframes, light/camera aim target)"},
                            "object_type": {"type": "string"},
                            "pos": {"type": "array", "items": {"type": "number"}},
                            "rot": {"type": "array", "items": {"type": "number"}, "description": "Degrees, YXZ order"},
                            "scale": {"type": "array", "items": {"type": "number"}},
                            "look_at": {"type": "array", "items": {"type": "number"}},
                        },
                        "required": ["action"],
                        "additionalProperties": True,
                    },
                },
                "node_id": {
                    "type": "string",
                    "description": "Optional 🏛️3D Stage node id (default: focused Stage, else first Stage)",
                },
                "queue_workflow": {
                    "type": "boolean",
                    "description": "If true, automatically triggers ComfyUI Queue Prompt after applying the operations",
                },
                "detail": {"type": "string", "enum": ["summary", "full"], "default": "summary",
                           "description": "summary: applied ops + counts + full rows of the objects the ops touched; full: the whole stage"},
            },
            "required": ["ops"],
        },
    },
    {
        "name": "rt_list_assets",
        "description": ("What can be placed / applied (0.8.2): built-in blockout scenes and scale references (add_object "
                        "object_type=<key>), material presets (set_material / add_object material=<key>), environment "
                        "presets (set_environment preset=<key>), and the model / image files in input/3d_assets "
                        "(add_object modelFile=<file>, set_environment image=<file>)."),
        "inputSchema": {"type": "object", "properties": {"node_id": _NODE_ID_PROP}},
    },
    {
        "name": "rt_library",
        "description": ("0.8.6 shared asset library (input/3d_assets/library/rtvp, every project): search CC0 models (Poly Haven "
                        "realistic scans, Kenney / Quaternius stylized packs; local items and your build_model results first), "
                        "PBR materials (Poly Haven / ambientCG) and HDRIs (Poly Haven); fetch downloads one into its source folder; "
                        "list shows what is local. Queries are English nouns (\"pickup truck\", \"coffee mug\", \"wood floor\"). "
                        "Placing / applying is done with ops: place_asset (asset=<id>), set_material (texture=<id>), "
                        "set_environment (hdri=<id>); kinds code (reusable program pieces), workflow (ComfyUI) and any = candidates for a model side by side; whether to take one or make it with build_model is yours to decide (0.9.3). 0.8.8 also: three.js example models / "
                        "LUTs / example pages (threejs:...), sand3d example models and programs (sand3d:...), glsl-studies shaders "
                        "(glsl-studies:...). kind lut -> quality.lut = the fetched item's `lut`; kind program = sand3d source / guide "
                        "to read and adapt for build_model backend sand3d; kind shader / example = reference code. Results with "
                        "`restricted` (non-commercial / licence not stated) are never auto-picked: fetch them by id only after "
                        "telling the user the licence. 0.9.2 kind module: what add_scene_module can play, animajs:<species> "
                        "(animals for wildlife/scene.js, params.species = the part after the colon) and eteru:<name> (effect "
                        "documents for vfx/scene.js; each item's notes hold the ready call). The modules fetch these "
                        "themselves on first use; eteru:blocks is the reference for writing a params.doc. tsubunova:<id> "
                        "(TsubuNova effect projects, MIT; category recipes = finished effects): add_flipbook {project: <id>} "
                        "renders one into a flipbook with the user's own TsubuNova install (rt_doctor shows whether it is there)."),
        "inputSchema": {"type": "object", "properties": {
            "action": {"type": "string", "enum": ["search", "fetch", "list", "save"], "default": "search"},
            "query": {"type": "string"},
            "kind": {"type": "string", "enum": ["model", "material", "hdri", "lut", "program", "shader", "example", "module", "code", "workflow", "any"], "default": "model"},
            "name": {"type": "string", "description": "save (kind code: a .py / .js for use(); kind workflow: a ComfyUI workflow in API format)"},
            "file": {"type": "string", "description": "save: full path of the file to keep (or `text`)"},
            "text": {"type": "string"},
            "ext": {"type": "string", "description": "save, with text: .py (default) or .js"},
            "replace": {"type": "boolean", "description": "save: overwrite one of the same name"},
            "style": {"type": "string", "enum": ["any", "realistic", "stylized"], "default": "any"},
            "asset": {"type": "string", "description": "id from search, for fetch"},
            "source": {"type": "string", "description": "list: polyhaven | ambientcg | kenney | quaternius | code | threejs | sand3d | glsl-studies | animajs | eteru | tsubunova"},
            "limit": {"type": "integer", "default": 10},
        }},
    },
    {
        "name": "rt_import_threejs",
        "description": "Import a Three.js scene JSON into the open stage (0.8.3, both hosts): a threejs.org/editor export "
                       "(Export Scene / Export Object), Object3D.toJSON() output, or the three.js editor project app.json. "
                       "Each top-level object becomes one model object (its subtree saved under input/3d_assets/threejs/<name>/ "
                       "and loaded with THREE.ObjectLoader), perspective cameras become cameras with a Shot Edit shot, lights "
                       "become stage lights (physical intensities converted; legacy_lights=true for pre-r155 scenes), background "
                       "colour and fog go to set_environment. mode 'add' merges (re-import updates the same objects); 'replace' "
                       "clears the stage first — ask the user before using it. dry_run returns the planned ops without writing "
                       "or applying anything. GLB / FBX / OBJ files are single models: use add_object with modelFile instead.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "the .json file: absolute, or relative to ComfyUI/input"},
                "lighting": {"type": "string", "enum": ["physical", "legacy"],
                             "description": "physical (default for replace): the project renders with three.js' own light units, as the source; legacy: convert to the stage's lighting (default for add)"},
                "mode": {"type": "string", "enum": ["add", "replace"], "default": "add"},
                "name": {"type": "string", "description": "import name (folder + id prefix); default: file name"},
                "legacy_lights": {"type": "boolean", "default": False,
                                  "description": "the scene was made with three.js < r155 (legacy light units)"},
                "dry_run": {"type": "boolean", "default": False},
            },
            "required": ["path"],
        },
    },
    {
        "name": "rt_import_blend",
        "description": "Import a Blender scene (.blend) as a studio project (0.9.2, standalone studio): meshes, materials, armature and "
                       "object animation, cameras with their shots, lights, sky and colour management. The .blend is never written; "
                       "import it again after it changed: what was edited in the studio stays, the rest follows the .blend. Opens the "
                       "project in the studio (starts it if needed) unless the open project has unsaved changes. A first import of a "
                       "large scene takes minutes: on status running, call again with job_id. The log lists what was not carried "
                       "over (volumes, compositor, light linking, animated textures): pass that on to the user.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "the .blend file (absolute)"},
                "name": {"type": "string", "description": "project name; default: file name"},
                "blender": {"type": "string", "description": "a Blender program to convert with, for a file saved by a newer Blender than "
                                                             "the bundled 4.5 (the log says so), or when no bundled one is installed"},
                "force": {"type": "boolean", "default": False, "description": "convert even if nothing changed"},
                "open": {"type": "boolean", "default": True, "description": "false: write the project, leave the studio as it is"},
                "job_id": {"type": "string", "description": "Poll an import that returned status running (all other arguments are ignored)"},
            },
        },
    },
    {
        "name": "rt_studio_ui",
        "description": ("Open the standalone studio's page (http://127.0.0.1:8199/studio) in the user's own browser (0.8.2). "
                        "Use when the user asks to see / edit the stage themselves. With a headless studio (rtvp studio "
                        "--headless) the visible page takes over from the hidden editor (it saves first); when the user "
                        "closes it, the hidden editor comes back. Your tools keep working either way."),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "rt_doctor",
        "description": ("Environment check of this machine (0.8.2, `rtvp doctor`): Python deps, three.js vendor files, "
                        "data folder, Chrome / GPU, ffmpeg, API keys file (names only), generation models, ComfyUI (running, "
                        "plugin version), studio, MCP. Each check has status ok|warn|fail|info and a Chinese fix hint. "
                        "render=true also renders 2 frames headless and reports GPU vs software rendering. Use it first "
                        "when rendering, generation or the studio misbehaves."),
        "inputSchema": {"type": "object", "properties": {"render": {"type": "boolean", "default": False}}},
    },
    {
        "name": "rt_samples",
        "description": ("Sample projects (0.8.2): without key -> list {key, title, description, walkthrough, cameras}. "
                        "With key -> copy that sample into the projects folder as a new project (never overwrites) and "
                        "return its path; open=true also opens it in the standalone studio, which REPLACES the studio's "
                        "current project (ask the user / save first)."),
        "inputSchema": {"type": "object", "properties": {
            "key": {"type": "string"}, "name": {"type": "string", "description": "project name for the copy"},
            "open": {"type": "boolean", "default": False}}},
    },
    {
        "name": "rt_project",
        "description": (
            "Standalone studio only (:8199): manage studio projects (.rtvp.json). Actions: "
            "'status' returns current project metadata (name, path, dirty, read_only, has_scene, scene_objects; omits raw scene JSON); "
            "'list' lists saved projects in user/rtvp_projects; "
            "'new' creates a blank project (default name='untitled') without overwriting the previous project file "
            "(pass save_first=true to save the open project first; otherwise unsaved edits are discarded — ask the user first if dirty); "
            "'open' opens a saved project by name or path (supports save_first=true and optional node); "
            "'save' saves the current project (pass name or path to Save As). "
            "Prefer rt_project(action='new') when starting a new scene — never run reset_scene on an existing open project "
            "unless you intend to overwrite it."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["status", "list", "new", "open", "save"]},
                "name": {"type": "string", "description": "Project name (for new, open, or save as)"},
                "path": {"type": "string", "description": "Project .rtvp.json path (for open or save as)"},
                "save_first": {"type": "boolean", "default": False,
                               "description": "Save the currently open project before switching on new/open"},
                "node": {"type": "string", "description": "Optional stage node id when importing a workflow JSON via open"},
            },
            "required": ["action"],
        },
    },
    {
        "name": "rt_lint_stage",
        "description": ("Scene check-up of the live stage (rt_vp/scene_lint.py): duplicate object ids, missing path "
                        "curves / shot cameras / model files, shots outside the timeline or with duplicate names, no "
                        "scene lights while the studio light is off (-> dark), a shot prompt that describes camera "
                        "motion while the camera does not move, unbound curves, ComfyUI Camera Control packets. Returns "
                        "issues {level error|warn|info, code, message (Chinese), ids, hint} and counts. Run it before "
                        "rendering or generating, and after larger agent edits."),
        "inputSchema": {"type": "object", "properties": {"node_id": _NODE_ID_PROP}},
    },
    {
        "name": "rt_capture_preview",
        "description": "Render offscreen preview PNGs (shader, color, depth, normal, pose) at a specific frame from the live 3D Stage and save them to disk so you can view the PNG files to check framing and lighting.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "camera": {"type": "string", "default": "All Cameras (连续合并多机位)"},
                "frame": {"type": "integer", "default": 0},
                "passes": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["shader", "color", "depth", "normal", "pose"]},
                    "default": ["shader", "color", "depth"],
                },
                "width": {"type": "integer", "description": "Optional preview width (default: stage resolution)"},
                "height": {"type": "integer", "description": "Optional preview height (default: stage resolution)"},
                "quality": {"description": "0.8.3: shade the shader preview with a final quality (preset object as rt_render_shot's "
                                           "quality, e.g. {\"color\": \"agx\"} or a post chain {\"post\": {...}}); true = the project's "
                                           "render_profile quality, so the preview matches the render. Slower than a plain preview."},
                "node_id": _NODE_ID_PROP,
                "detail": {"type": "string", "enum": ["summary", "full"], "default": "summary",
                           "description": "summary: preview files + counts only; full: also the whole stage and colour map"},
                "inline": {"type": "boolean", "description": "0.8.2: attach the preview images to this reply. Default: "
                           "only when the RT Monitor is closed — with the monitor open the previews are shown there "
                           "(the user reviews in the monitor, not in the chat); pass true when you must see them yourself"},
            },
        },
    },
    {
        "name": "rt_configure_shots_out_and_queue",
        "description": "Configure the 🎬Shots out node (camera selection, reference frame, multi-pass outputs) and optionally trigger ComfyUI Queue Prompt to generate the video/images.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "camera": {"type": "string", "default": "All Cameras (连续合并多机位)",
                           "description": "A camera name, 'All Cameras' (one continuous sequence) or 'Each Camera' (one output per camera; the nodes behind run once per camera)"},
                "frame": {"type": "integer", "default": 0},
                "passes": {
                    "type": "array",
                    "items": {"type": "string"},
                    "default": ["shader", "color", "depth"],
                },
                "high_quality": {"type": "boolean", "default": True},
                "target_model": {"type": "string", "description": "Optional downstream profile, e.g. wan_camera_native, minmax_h3, ltx"},
                "groups": {
                    "type": "array",
                    "items": {"type": "object"},
                    "description": "Optional multi-group config [{camera, frame, passes, output, quality}] (overrides camera/frame/passes)",
                },
                "quality": {"description": "Beauty (shader) pass settings for the camera (single-camera form) or the default for groups "
                                           "without their own groups[].quality: preset draft|high|cinema|film|pathtrace or a quality "
                                           "object as rt_render_shot's (0.8.5: incl. lut, e.g. {\"ssaa\":2,\"lut\":\"kodak2383\"})"},
                "shots_out_node_id": {"type": "string", "description": "Optional Shots out node id (default: all Shots out nodes)"},
                "queue_workflow": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "rt_render_shot",
        "description": (
            "Standalone studio only (`rtvp.py serve`): render one Shot Edit shot of the open project to files — per-pass "
            "PNG sequences (shader/color/depth 16-bit/normal/mask/pose), MP4 previews, cameras.json (OpenCV/GL extrinsics + K) "
            "and shot_spec.json with zh/en shot prompts. Pixel-identical to ComfyUI's 🎬Shots out (same headless renderer, "
            "same 3D Stage output: Scene Layer visibility applied, studio light as set_studio_lighting has it). Returns out_dir, files, prompts and "
            "missing_assets. Long renders (path tracing, many frames) return {status: running, job_id} after `wait` "
            "seconds; call rt_render_shot again with only job_id to poll until status is ok. In ComfyUI use "
            "rt_configure_shots_out_and_queue instead. When testing or previewing, do NOT render the whole sequence first: "
            "render frames='first,mid,last', show them to the user, and only after they look right ask the user whether "
            "to render the full sequence / video."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {"type": "string", "description": "Poll a render that returned status running (all other arguments are ignored)"},
                "wait": {"type": "number", "description": "Seconds to wait before returning a running job (default and max 45: MCP calls time out at 60 s)"},
                "shot": {"type": "string", "description": "Camera name of the Shot Edit shot (default: first shot); 'all' = the whole edit (All Cameras, with an edit.json / edit.edl cut list) and then every camera on its own"},
                "passes": {"type": "array", "items": {"type": "string"}, "description": "Subset of shader,color,depth,normal,mask,pose (default: all)"},
                "width": {"type": "integer", "description": "Output width (default: scene width); height follows the aspect"},
                "editor_view": {"type": "boolean", "description": "Render the raw editor scene (studio work-lights, hidden layers) instead of the Shots out view"},
                "video": {"type": "boolean", "description": "Also encode MP4 previews (default true)"},
                "frames": {"description": (
                    "0.8.7: render only these timeline frames of the shot as stills (no MP4), files named by frame number: "
                    "'0,50,100', a list [0, 50, 100], or 'first,mid,last' (the shot's first, middle and last frame). "
                    "Testing / previewing: render 'first,mid,last' first, show them, and ask before rendering the whole "
                    "sequence or video. Not with shot='all'.")},
                "quality": {"description": (
                    "Beauty (shader) pass quality; data passes stay exact. Preset 'draft' (= Shots out), 'high' (3x SSAA), "
                    "'cinema' (2x SSAA + 8-sample 180-degree motion blur), 'film' (cinema + linear workflow + AgX tone map), or an "
                    "object {ssaa:1-4, motion_blur:{samples,shutter}, dof:{fstop, focus:'auto'|metres, samples}, "
                    "highlight_rolloff:bool, sky:{intensity}, color:{mode:'neutral'(Khronos PBR Neutral)|'agx'|'aces', exposure:'auto'|EV}, "
                    "lut:'portra400'|'portra160'|'velvia50'|'velvia100'|'kodachrome25'|'kodachrome64'|'vision3_250d'|'vision3_500t'|"
                    "'kodak2383'|'kodak2393'|'fuji3513'|'fuji3510'|'cinestill800t'|'teal_orange'|'dark_moody'|'warm_vintage'|"
                    "'bleach_bypass'|'pastel_film'|'black_white' (film/print stocks take scene-linear light as log and replace the tone map) "
                    "or 'file:<path under ComfyUI/input/3d_assets>' for the user's own .cube / .3dl (0.8.7; sRGB in and out, after the tone map), "
                    "ao:true|{radius,intensity,falloff,samples} (N8AO ambient occlusion; GTAO on WebGPU projects), soft_shadows:true|{softness 0-1, samples} "
                    "(accumulated soft shadows: shadow-casting lights jittered per sample), smaa:true (0.8.5; raster only), warmup:0-64 (0.9.1, WebGPU: renders of the same frame first so temporal effects such as TRAA settle), "
                    "pathtrace:{samples, bounces, denoise}}. `color` renders in linear light and tone-maps (neutral stays "
                    "closest to the editor's look). `pathtrace` (or preset 'pathtrace') path-traces the beauty pass: global "
                    "illumination and soft shadows, ~1-1.5 s per 960x540 frame at 256 samples on an RTX 4090; lines and "
                    "Gaussian splats are not path-traced.")},
            },
        },
    },
    {
        "name": "rt_stitch_film",
        "description": ("Stitch the newest generated video (source=gen, default) or render preview (source=standalone|comfy) "
                        "of every camera of a project's edit into one film.mp4, in the order of the edit's cuts (render the "
                        "edit first: rt_render_shot shot='all'). Clips are scaled / padded to one size and fps, with AAC "
                        "audio (silence where a clip has none). Without `project`: the studio's open project. Returns the "
                        "file, the clips used, cameras still missing a clip, and the edit's compare page."),
        "inputSchema": {"type": "object", "properties": {
            "project": {"type": "string", "description": "folder name under output/rtvp/ (default: the studio's open project)"},
            "source": {"type": "string", "enum": ["gen", "standalone", "comfy"], "default": "gen"}}},
    },
    {
        "name": "rt_list_gen_models",
        "description": (
            "List generation models (M3): id, tier (mock | local | free_hosted | paid), modes (t2i, i2i, t2v, i2v, flf2v), "
            "whether inputs are uploaded, license and regional restrictions; with check=true also availability (API key "
            "set, local ComfyUI nodes and model files present). Local models run on your ComfyUI; mock:passthrough is free "
            "and instant for pipeline tests."),
        "inputSchema": {"type": "object", "properties": {"check": {"type": "boolean", "description": "Also check availability (default true)"}}},
    },
    {
        "name": "rt_generate",
        "description": (
            "Generate an image or video from an RT VP shot (M3). Usually: rt_render_shot first, then pass its out_dir as "
            "from_render.render_dir. Modes: i2i (restyle a render frame; strength 0.3-0.45 keeps the layout), flf2v (video "
            "between the first and last render frames — restyle both with i2i first for a consistent look), i2v, t2i, t2v. "
            "SAFETY: hosted models (uploads_inputs) refuse to send local images unless allow_upload=true, and models with a "
            "cost need max_cost_usd >= the estimate and must fit the user's daily / monthly limits (budget_exceeded: "
            "tell the user, see rt_gen_budget). Those refusals come back as status needs_confirmation with the files / "
            "estimated cost — ASK THE USER before retrying with allow_upload or max_cost_usd; never set them on your own. "
            "Results are cached by content and recorded in generation.json (model, license, inputs). Returns a job; use "
            "rt_gen_job to poll when it is still running after `wait` seconds (local models need minutes on a cold start, "
            "video longer)."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "model": {"type": "string", "description": "e.g. comfyui:krea2-turbo, comfyui:minimax-h3-flf2v, mock:passthrough"},
                "mode": {"type": "string", "enum": ["t2i", "i2i", "t2v", "i2v", "flf2v"]},
                "render_dir": {"type": "string", "description": "out_dir of rt_render_shot (frames, size, fps and shot prompt come from it)"},
                "prompt": {"type": "string", "description": "Content prompt (default: measured shot description). For video the shot's camera description is appended."},
                "style": {"type": "string", "description": "Appended to the prompt"},
                "frame": {"type": "integer", "description": "Render frame for i2i (default 0)"},
                "seconds": {"type": "number", "description": "Video duration (default: the shot length)"},
                "strength": {"type": "number", "description": "i2i denoise 0-1 (default 0.4)"},
                "width": {"type": "integer"}, "height": {"type": "integer"}, "seed": {"type": "integer"},
                "inputs": {"type": "object", "description": "Explicit inputs instead of render frames: {image | first_frame | last_frame: path or https URL}"},
                "options": {"type": "object", "description": "Provider options, e.g. {variant: core|quantfunc, steps, comfy_url}"},
                "allow_upload": {"type": "boolean", "description": "User consent to send local images to a hosted model. Only after asking."},
                "max_cost_usd": {"type": "number", "description": "User-approved budget for a paid model. Only after asking."},
                "force": {"type": "boolean", "description": "Ignore the cache"},
                "wait": {"type": "number", "description": "Seconds to wait for the result before returning the running job (default and max 45: MCP calls time out at 60 s)"},
            },
            "required": ["model"],
        },
    },
    {
        "name": "rt_gen_budget",
        "description": ("Read-only spend status for paid generation: spent today / this month (list-price estimates unless "
                        "the provider reported the cost), the user's daily / monthly limits and remaining amount, recent paid "
                        "requests with provider ids. Agents cannot change limits; when rt_generate returns budget_exceeded, "
                        "tell the user (they can raise it with `rtvp.py budget --daily/--monthly`)."),
        "inputSchema": {"type": "object", "properties": {"recent": {"type": "integer", "description": "How many recent requests (default 10)"}}},
    },
    {
        "name": "rt_gen_job",
        "description": "Status of a generation job started by rt_generate: status running|ok|error, progress log, result files (out_dir, outputs) or the error.",
        "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"]},
    },
    {
        "name": "rt_open_in_comfyui",
        "description": (
            "Standalone studio only (M5): turn a shot of the open project into an ordinary ComfyUI workflow for manual "
            "refinement and put it into ComfyUI's workflow library (left sidebar > Workflows > rtvp/...). gen: 'none' "
            "(🏛️3D Stage + 🎬Shots out + Save Image; minimal=true: only 🏛️3D Stage -> 🎬Shots out), 'i2i' (+ Krea-2 img2img of the first frame), 'flf2v' (Krea-2 on the "
            "first and last frame + MiniMax H3 first/last-frame video), 'h3' (render frames straight into H3). Generation "
            "workflows need `prompt` (describe the whole picture) and a running ComfyUI. Returns the file path and the "
            "library path, and `open_url`: opening it makes ComfyUI open a new blank workflow tab and load the workflow "
            "(what the studio's 打开 ComfyUI button does). No ⏱️Time Set node: the stage keeps the project's own time range. "
            "Nothing is queued — the user opens and runs it in ComfyUI."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "shot": {"type": "string", "description": "Camera name of the Shot Edit shot (default: first); 'all' = the whole edit (Shots out 'All Cameras'), gen=none only"},
                "gen": {"type": "string", "enum": ["none", "i2i", "flf2v", "h3"]},
                "minimal": {"type": "boolean", "description": "gen=none: only 🏛️3D Stage -> 🎬Shots out, no Save Image nodes"},
                "passes": {"type": "array", "items": {"type": "string"}, "description": "Passes for gen=none (default shader)"},
                "prompt": {"type": "string"}, "style": {"type": "string"},
                "strength": {"type": "number", "description": "Krea-2 img2img denoise (default 0.4)"},
                "seconds": {"type": "number"}, "width": {"type": "integer"}, "height": {"type": "integer"},
                "send": {"type": "boolean", "description": "Put it into ComfyUI's workflow library (default true)"},
                "quality": {"description": "Beauty-pass settings for the exported Shots out camera (same values as rt_render_shot quality: preset name or object)"},
            },
        },
    },
    {
        "name": "rt_validate_ops",
        "description": "Dry-run: check ops against the RT ops schema (unknown actions/params, types, enums) without touching ComfyUI. Use before large batches.",
        "inputSchema": {"type": "object", "properties": {"ops": {"type": "array", "items": {"type": "object"}}}, "required": ["ops"]},
    },
    {
        "name": "rt_get_shot_spec",
        "description": "Get the structured shot spec measured by the last 🎬Shots out run (camera movement, framing, subject, lens, prompts, depth range, renderer). Run the workflow first.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "rt_monitor_status",
        "description": "Whether the workflow's RT Monitor window is open and which messages addressed to this agent are waiting (pending). Since 0.8.3 the monitor talks to several agents (Claude / Codex / Antigravity): this server answers as RTVP_AGENT, else as the MCP client's name. wait (0.8.3): block up to that many seconds (max ~42) until a message for this agent arrives or the monitor closes — the watch loop for agents whose shell cannot reach the server (Codex sandbox): call it again while reason is 'timeout'.",
        "inputSchema": {"type": "object", "properties": {"workflow": {"type": "string", "default": "active"},
                                                         "wait": {"type": "number", "description": "seconds to wait for a message (0 = just look)"}}},
    },
    {
        "name": "rt_get_review_feedback",
        "description": "Read what the user did in the RT Monitor window (http://127.0.0.1:8188/rt_3d_vp/monitor; only messages addressed to this agent plus silent ratings/tags, read marks are per agent): ratings, tags, keep/reject, written notes and drawn annotations on generated images/videos and 3D Stage previews. Each event has the source file path, ComfyUI node/prompt id, and (for annotations) annotation_path plus strokes (mode pen | camera_curve (smoothed camera path, dot = start) | select_region (circled object/area, see bbox_norm/center_norm) | motion_arrow (start_norm/end_norm/direction_2d)); points are normalised 0-1 over the image. Annotated/commented images are attached. By default returns unread events and marks them read. An item with kind 'drop' is an image the user dragged into the monitor (reference material, not a render).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "unread_only": {"type": "boolean", "default": True},
                "limit": {"type": "integer", "default": 20},
                "mark_read": {"type": "boolean", "default": True},
                "actions": {"type": "array", "items": {"type": "string"}, "description": "Optional filter: rate, tag, keep, reject, clear, note, annotate, save, feedback"},
                "attach_images": {"type": "integer", "default": 4, "description": "Max images to attach (0 = none)"},
                "workflow": {"type": "string", "default": "active", "description": "Which ComfyUI workflow's monitor: 'active' (the workflow open in ComfyUI), a workflow id or name, or 'all'. Each workflow has its own monitor and folder output/rt_review/<name>_<id8>/."},
            },
        },
    },
]


def _with_node_id(payload, args):
    if args.get("node_id"):
        payload["node_id"] = str(args["node_id"])
    return payload


def _compact_project_res(res):
    if isinstance(res, dict) and "scene" in res:
        sc = res.pop("scene")
        if isinstance(sc, dict):
            res["has_scene"] = bool(sc)
            res["scene_objects"] = len(sc.get("objects") or [])
    return res


def handle_request(msg):
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        if not _AGENT["id"]:
            _AGENT["id"] = _agent_from_client(params.get("clientInfo"))
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "rt-3d-vp-studio", "version": "0.9.4"},
            },
        }
    if method == "notifications/initialized":
        return None
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        if name == "rt_inspect_stage":
            qp = {"detail": args.get("detail") or "summary"}
            for k in ("node_id", "query", "limit"):
                if args.get(k) not in (None, ""):
                    qp[k] = str(args[k])
            if args.get("ids"):
                qp["ids"] = ",".join(str(i) for i in args["ids"])
            if args.get("color_map"):
                qp["color_map"] = "1"
            res = _call_comfy("GET", "/rt_3d_vp/live_state?" + urllib.parse.urlencode(qp))
        elif name == "rt_apply_stage_ops":
            issues = validate_ops(args.get("ops") or [])
            res = _call_comfy("POST", "/rt_3d_vp/live_command", payload=_with_node_id({
                "ops": args.get("ops") or [],
                "queue_workflow": bool(args.get("queue_workflow", False)),
                "detail": args.get("detail") or "summary",
            }, args))
            if issues and isinstance(res, dict):
                res["schema_issues"] = issues
        elif name == "rt_capture_preview":
            cap = {
                "action": "capture_preview",
                "camera": args.get("camera", "All Cameras (连续合并多机位)"),
                "frame": int(args.get("frame", 0)),
                "passes": args.get("passes") or ["shader", "color", "depth"],
                "detail": args.get("detail") or "summary",
            }
            for k in ("width", "height"):
                if args.get(k):
                    cap[k] = int(args[k])
            if args.get("quality") not in (None, False):
                cap["quality"] = args["quality"]  # 0.8.3: same colour pipeline as the final render (true = project's)
            res = _call_comfy("POST", "/rt_3d_vp/live_command", payload=_with_node_id(cap, args))
        elif name == "rt_list_assets":
            live = _call_comfy("POST", "/rt_3d_vp/live_command", payload=_with_node_id({"ops": [{"action": "list_assets"}],
                                                                                        "detail": "summary"}, args))
            ap = ((live or {}).get("applied_ops") or [{}])[0] if isinstance(live, dict) else {}
            files = _call_comfy("GET", "/rt_3d_vp/assets/files")
            res = {"status": "ok", "blockouts": ap.get("blockouts") or [], "materials": ap.get("materials") or [],
                   "environments": ["studio", "day", "dusk", "overcast", "night"],
                   "files": (files or {}).get("files") or [], "files_folder": (files or {}).get("folder"),
                   **({"_host": live.get("_host")} if isinstance(live, dict) and live.get("_host") else {})}
            if not ap.get("blockouts") and isinstance(live, dict) and live.get("status") != "ok":
                res["editor"] = live.get("message") or live.get("status")
        elif name == "rt_import_threejs":
            body = {k: args[k] for k in ("path", "mode", "name", "legacy_lights", "dry_run", "lighting") if k in args}
            body["timeout"] = max(5.0, MAX_WAIT - 5.0)
            body["include_ops"] = bool(args.get("dry_run"))
            res = _call_comfy("POST", "/rt_3d_vp/import/threejs", payload=body, timeout=MAX_WAIT + 10.0)
        elif name == "rt_import_blend":
            res = _import_blend(args)
        elif name == "rt_studio_ui":
            res = _call_comfy("POST", "/rt_3d_vp/standalone/open_ui", payload={}, find=_not_404)
            if isinstance(res, dict) and res.get("code") == 404:
                res = {"status": "error", "message": "the standalone studio is not running: start it with `rtvp studio` "
                                                     "(or `rtvp studio --headless` for no UI)"}
        elif name == "rt_doctor":
            import subprocess
            cmd = [sys.executable, "-X", "utf8", os.path.join(os.path.dirname(os.path.abspath(__file__)), "rtvp.py"), "doctor", "--json"]
            if args.get("render"):
                cmd.append("--render")
            try:
                p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=MAX_WAIT)
                res = json.loads(p.stdout)
            except Exception as e:
                res = {"status": "error", "message": f"rtvp doctor failed: {e}"}
        elif name == "rt_library":
            import urllib.parse as _up
            act = args.get("action") or "search"
            if act == "fetch":
                res = _call_comfy("POST", "/rt_3d_vp/library/fetch", payload={"asset": args.get("asset") or "", "query": args.get("query")},
                                  timeout=MAX_WAIT, find=_not_404)
            elif act == "save":
                res = _call_comfy("POST", "/rt_3d_vp/library/keep", payload={k: args[k] for k in ("kind", "name", "file", "text", "ext", "replace") if k in args}, find=_not_404)
            elif act == "list":
                q = {k: args[k] for k in ("kind", "source") if args.get(k)}
                res = _call_comfy("GET", "/rt_3d_vp/library/list" + ("?" + _up.urlencode(q) if q else ""), find=_not_404)
                if isinstance(res, dict) and isinstance(res.get("items"), list):
                    res["items"] = [{k: it.get(k) for k in ("id", "kind", "name", "source", "file", "license", "dims_m", "category", "restricted", "lut", "notes", "offers") if it.get(k) is not None}
                                    for it in res["items"][:200]]
            else:
                q = {"q": args.get("query") or "", "kind": args.get("kind") or "model", "style": args.get("style") or "any",
                     "limit": int(args.get("limit") or 10)}
                res = _call_comfy("GET", "/rt_3d_vp/library/search?" + _up.urlencode(q), timeout=60.0, find=_not_404)
        elif name == "rt_samples":
            if not args.get("key"):
                res = _call_comfy("GET", "/rt_3d_vp/samples", find=_not_404)
            else:
                res = _call_comfy("POST", "/rt_3d_vp/samples/copy", payload={"key": args["key"], "name": args.get("name")},
                                  find=_not_404)
                if isinstance(res, dict) and res.get("status") == "ok" and args.get("open"):
                    op = _call_comfy("POST", "/rt_3d_vp/standalone/project/open", payload={"path": res["path"]}, find=_not_404)
                    res["opened"] = isinstance(op, dict) and op.get("status") == "ok"
                    if not res["opened"]:
                        res["open_error"] = (op or {}).get("message") if isinstance(op, dict) else str(op)
        elif name == "rt_project":
            act = str(args.get("action") or "status").strip().lower()
            saved_prev = None
            res = None
            if act in ("new", "open") and args.get("save_first"):
                sv = _call_comfy("POST", "/rt_3d_vp/standalone/project/save", payload={}, find=_not_404)
                if not (isinstance(sv, dict) and sv.get("status") == "ok"):
                    res = sv
                else:
                    saved_prev = {"name": sv.get("name"), "path": sv.get("path")}
            if res is None:
                if act == "status":
                    res = _compact_project_res(_call_comfy("GET", "/rt_3d_vp/standalone/project", find=_not_404))
                elif act == "list":
                    res = _call_comfy("GET", "/rt_3d_vp/standalone/projects", find=_not_404)
                elif act == "new":
                    res = _compact_project_res(_call_comfy(
                        "POST", "/rt_3d_vp/standalone/project/new",
                        payload={"name": args.get("name") or "untitled"}, find=_not_404))
                elif act == "open":
                    if not args.get("name") and not args.get("path"):
                        res = {"status": "error", "message": "rt_project(action='open') requires 'name' or 'path'"}
                    else:
                        payload = {k: args[k] for k in ("name", "path", "node") if args.get(k)}
                        res = _compact_project_res(_call_comfy(
                            "POST", "/rt_3d_vp/standalone/project/open", payload=payload, find=_not_404))
                elif act == "save":
                    payload = {k: args[k] for k in ("name", "path") if args.get(k)}
                    res = _call_comfy("POST", "/rt_3d_vp/standalone/project/save", payload=payload, find=_not_404)
                else:
                    res = {"status": "error", "message": f"Unknown rt_project action: {act}"}
            if saved_prev and isinstance(res, dict) and res.get("status") == "ok":
                res["saved_previous"] = saved_prev
            if isinstance(res, dict) and res.get("code") == 404:
                res = {"status": "error",
                       "message": "rt_project needs the standalone studio (`rtvp.py serve`); in ComfyUI scenes live inside the workflow."}
        elif name == "rt_lint_stage":
            q = f"?node_id={urllib.parse.quote(str(args['node_id']))}" if args.get("node_id") else ""
            res = _call_comfy("GET", f"/rt_3d_vp/scene/lint{q}")
        elif name == "rt_stitch_film":
            body = {"source": args.get("source") or "gen"}
            if args.get("project"):
                body["project"] = args["project"]
                res = _call_comfy("POST", "/rt_3d_vp/archive/stitch", payload=body, timeout=600.0)
            else:
                res = _call_comfy("POST", "/rt_3d_vp/standalone/archive/stitch", payload=body, timeout=600.0, find=_not_404)
        elif name == "rt_validate_ops":
            issues = validate_ops(args.get("ops") or [])
            res = {"status": "ok" if not issues else "issues", "issues": issues, "op_count": len(args.get("ops") or [])}
        elif name == "rt_render_shot":
            if args.get("job_id"):
                res = _call_comfy("GET", "/rt_3d_vp/standalone/render_job?" + urllib.parse.urlencode({"id": str(args["job_id"])}),
                                  find=_job_found)
            else:
                body = {k: args[k] for k in ("shot", "passes", "width", "editor_view", "video", "quality", "frames") if k in args}
                body["wait"] = min(float(args.get("wait", MAX_WAIT)), MAX_WAIT)
                res = _call_comfy("POST", "/rt_3d_vp/standalone/render", payload=body, timeout=body["wait"] + 10.0, find=_not_404)
            if isinstance(res, dict) and res.get("code") == 404 and not args.get("job_id"):
                res = {"status": "error", "message": "rt_render_shot needs the standalone studio (`rtvp.py serve`); "
                                                     "in ComfyUI use rt_configure_shots_out_and_queue."}
        elif name == "rt_list_gen_models":
            res = _call_comfy("GET", "/rt_3d_vp/gen/models?check=" + ("1" if args.get("check", True) else "0"), timeout=120.0)
        elif name == "rt_generate":
            body = {k: args[k] for k in ("allow_upload", "max_cost_usd", "force") if k in args}
            body["wait"] = min(float(args.get("wait", MAX_WAIT)), MAX_WAIT)
            if args.get("render_dir"):
                body["from_render"] = {k: args[k] for k in ("model", "mode", "prompt", "style", "frame", "seconds", "strength",
                                                            "width", "height", "seed", "options") if k in args}
                body["from_render"]["render_dir"] = args["render_dir"]
            else:
                body["task"] = {k: args[k] for k in ("model", "mode", "prompt", "seconds", "strength", "width", "height",
                                                     "seed", "options", "inputs") if k in args}
                if args.get("style"):
                    body["task"]["prompt"] = (body["task"].get("prompt", "") + ". " + args["style"]).lstrip(". ")
            res = _call_comfy("POST", "/rt_3d_vp/gen/submit", payload=body, timeout=body["wait"] + 10.0)
        elif name == "rt_gen_budget":
            res = _call_comfy("GET", "/rt_3d_vp/gen/budget?" + urllib.parse.urlencode({"recent": int(args.get("recent", 10))}))
        elif name == "rt_gen_job":
            res = _call_comfy("GET", "/rt_3d_vp/gen/job?" + urllib.parse.urlencode({"id": str(args.get("job_id", ""))}),
                              find=_job_found)
        elif name == "rt_open_in_comfyui":
            body = {k: args[k] for k in ("shot", "gen", "passes", "prompt", "style", "strength", "seconds", "width", "height", "send",
                                         "quality", "minimal") if k in args}
            if str(body.get("shot", "")).lower() == "all":
                body["shot"] = "__all__"
            res = _call_comfy("POST", "/rt_3d_vp/standalone/comfy_export", payload=body, timeout=120.0, find=_not_404)
            if isinstance(res, dict) and res.get("code") == 404:
                res = {"status": "error", "message": "rt_open_in_comfyui needs the standalone studio (`rtvp.py serve`); "
                                                     "in ComfyUI the stage already is a workflow."}
        elif name == "rt_get_shot_spec":
            res = _call_comfy("GET", "/rt_3d_vp/last_shot_spec")
        elif name == "rt_monitor_status":
            import time as _t
            q = urllib.parse.urlencode({"wf": str(args.get("workflow") or "active"), "agent": _agent()})
            wait = max(0.0, min(float(args.get("wait") or 0), MAX_WAIT - 3.0))
            t0, was_open = _t.time(), None
            while True:
                res = _call_comfy("GET", "/rt_3d_vp/review/pending?" + q, timeout=10.0)
                if not isinstance(res, dict) or res.get("status") != "ok" or not wait:
                    break
                is_open = bool(res.get("monitor_open"))
                if res.get("pending"):
                    res["reason"] = "feedback"
                    break
                if was_open and not is_open:
                    res["reason"] = "monitor_closed"
                    break
                was_open = is_open if was_open is None else (was_open or is_open)
                if _t.time() - t0 >= wait:
                    res["reason"] = "timeout" if is_open else "monitor_not_open"
                    break
                _t.sleep(2.0)
        elif name == "rt_get_review_feedback":
            q = {"unread": "1" if args.get("unread_only", True) else "0", "limit": str(int(args.get("limit", 20))),
                 "wf": str(args.get("workflow") or "active"), "agent": _agent()}
            if args.get("actions"):
                q["actions"] = ",".join(str(a) for a in args["actions"])
            res = _call_comfy("GET", "/rt_3d_vp/review/feedback?" + urllib.parse.urlencode(q))
            ids = [e.get("id") for e in (res.get("events") or [])] if isinstance(res, dict) else []
            if ids and args.get("mark_read", True):
                ack = _call_comfy("POST", "/rt_3d_vp/review/ack", payload={"ids": ids, "wf": "all", "agent": _agent()})
                res["marked_read"] = ack.get("marked_read") if isinstance(ack, dict) else None
        elif name == "rt_configure_shots_out_and_queue":
            so = {
                "action": "configure_shots_out",
                "camera": args.get("camera", "All Cameras (连续合并多机位)"),
                "frame": int(args.get("frame", 0)),
                "passes": args.get("passes") or ["shader", "color", "depth"],
                "high_quality": bool(args.get("high_quality", True)),
                "queue_workflow": bool(args.get("queue_workflow", False)),
            }
            for k in ("target_model", "groups", "shots_out_node_id", "quality"):
                if args.get(k):
                    so[k] = args[k]
            res = _call_comfy("POST", "/rt_3d_vp/live_command", payload=_with_node_id(so, args))
        else:
            res = {"status": "error", "message": f"Unknown tool: {name}"}

        # 0.8.2: with the RT Monitor open, previews are reviewed there, not in the chat
        skip_preview_imgs = False
        if name == "rt_capture_preview" and isinstance(res, dict) and res.get("preview_files") and args.get("inline") is not True:
            mon = _call_comfy("GET", "/rt_3d_vp/review/pending?" + urllib.parse.urlencode({"wf": "active", "agent": _agent()}), timeout=5.0)
            if isinstance(mon, dict) and mon.get("monitor_open"):
                skip_preview_imgs = True
                res["shown_in_monitor"] = True
                res["note"] = "previews are in the RT Monitor (not attached here); pass inline=true to see them yourself"
        # 0.8.2: compact JSON — indent=2 put every coordinate on its own line and doubled a stage summary
        content_blocks = [{"type": "text", "text": json.dumps(res, ensure_ascii=False)}]
        # Attach native MCP image blocks (Base64 PNG) so the agent can see previews and review annotations
        img_paths = []
        if isinstance(res, dict):
            if isinstance(res.get("preview_files"), dict) and not skip_preview_imgs:
                for p_key, p_path in res["preview_files"].items():
                    if isinstance(p_path, str) and os.path.isfile(p_path):
                        img_paths.append((p_key, p_path))
            if name == "rt_get_review_feedback":
                # newest first: annotated PNG if any, else the reviewed image when it carries a note
                for ev in reversed(res.get("events") or []):
                    p = ev.get("annotation_path") or (ev.get("file_path") if ev.get("note") else None)
                    if isinstance(p, str) and os.path.isfile(p) and p.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
                        img_paths.append((f"review {ev.get('id')} {ev.get('action')}", p))
        max_imgs = max(0, int(args.get("attach_images", 4))) if name == "rt_get_review_feedback" else 4
        for label, fpath in img_paths[:max_imgs]:
            try:
                with open(fpath, "rb") as img_f:
                    b64_data = base64.b64encode(img_f.read()).decode("ascii")
                content_blocks.append({"type": "text", "text": f"[Image: {label}] ({fpath})"})
                mime = "image/jpeg" if fpath.lower().endswith((".jpg", ".jpeg")) else ("image/webp" if fpath.lower().endswith(".webp") else "image/png")
                content_blocks.append({"type": "image", "data": b64_data, "mimeType": mime})
            except Exception:
                pass
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": content_blocks
            },
        }
    if req_id is not None:
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    return None


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
            resp = handle_request(msg)
            if resp is not None:
                sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
                sys.stdout.flush()
        except Exception as e:
            err = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(e)}}
            sys.stdout.write(json.dumps(err, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    from rt_vp.platform_util import utf8_stdio
    utf8_stdio()
    main()
