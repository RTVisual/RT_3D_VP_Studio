__version__ = "0.9.0"
"""
RT 3D VP Studio (v0.9.0)
Real-Time 3D Virtual Production, Stage Blocking & Camera Directing Suite for ComfyUI.
Design Philosophy: ComfyUI Native Controls UI, single-node multi-camera, selective scene/shot output, multi-node group muting, and chaining on demand.
Nodes:
- 🏛️3D Stage (RT3DStage)
- ⏱️time set (RTTimeSet)
- 🎥Camera Control (RTCameraControl)
- 📈Curves (RTCurves)
- Audio Curve (RTAudioCurve)
- 🛠️stage_edit (RTStageEdit)
- 🎬Shots out (RTShotsOut)
- 📹Camera Solver (RTCameraSolver)
- Group Switch / Select Case / Pass Through
"""

import os
import threading

# 0.8.1: one kernel, two thin hosts. The standalone host (rtvp.py, RT_VP_STANDALONE=1) imports only the kernel
# (rt_vp/); the ComfyUI node classes below are registered only when ComfyUI loads this package.
# 0.8.2: imported as the `rt3dvp` package (pip-installed `rtvp` command) = standalone too; ComfyUI loads this folder
# under its own module name, so that never matches.
_STANDALONE = os.environ.get("RT_VP_STANDALONE") == "1" or __name__ == "rt3dvp"
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
if not _STANDALONE:
    from .nodes import (
        RTTimeSetNode,
        RT3DStageNode,
        RTStageEditNode,
        RTShotsOutNode,
        CameraControlNode,
        CurvesGeneratorNode,
        AudioCurveNode,
        VideoCameraSolverNode,
        GroupSwitchNode,
        SelectCaseNode,
        PassThroughNode,
    )

    NODE_CLASS_MAPPINGS.update({
        "RTTimeSet": RTTimeSetNode,
        "RT3DStage": RT3DStageNode,
        "RTStageEdit": RTStageEditNode,
        "RTShotsOut": RTShotsOutNode,
        "RTCameraControl": CameraControlNode,
        "RTCurves": CurvesGeneratorNode,
        "RTAudioCurve": AudioCurveNode,
        "RTCameraSolver": VideoCameraSolverNode,
        "GroupSwitch": GroupSwitchNode,
        "SelectCase": SelectCaseNode,
        "PassThrough": PassThroughNode,
    })

    NODE_DISPLAY_NAME_MAPPINGS.update({
        "RTTimeSet": "⏱️time set",
        "RT3DStage": "🏛️3D Stage",
        "RTStageEdit": "🛠️stage_edit",
        "RTShotsOut": "🎬Shots out",
        "RTCameraControl": "🎥Camera Control",
        "RTCurves": "📈Curves",
        "RTAudioCurve": "Audio Curve",
        "RTCameraSolver": "📹Camera Solver",
        "GroupSwitch": "Group Switch",
        "SelectCase": "Select Case",
        "PassThrough": "Pass Through",
    })

    # v0.7.1 adapter nodes (camera export formats, object masks, structured shot spec)
    from .rt_vp.nodes_v07 import V07_NODE_CLASS_MAPPINGS, V07_NODE_DISPLAY_NAME_MAPPINGS
    NODE_CLASS_MAPPINGS.update(V07_NODE_CLASS_MAPPINGS)
    NODE_DISPLAY_NAME_MAPPINGS.update(V07_NODE_DISPLAY_NAME_MAPPINGS)

WEB_DIRECTORY = "./web"

# M1: every /rt_3d_vp/* handler lives in rt_vp/server_core.py and is shared with the standalone server
# (rt_vp/standalone.py). Here we only mount it on ComfyUI's PromptServer. RT_VP_STANDALONE=1 skips this so the
# standalone process never imports ComfyUI's `server` module.
if not _STANDALONE:
    try:
        import server
        from .rt_vp import server_core as _core

        _host = _core.ComfyHost(os.path.join(os.path.dirname(os.path.abspath(__file__)), "web"))
        # 0.8.2: API keys for hosted generation (rt_vp/keys.py); variables already exported by run scripts win
        try:
            from .rt_vp import keys as _rt_keys
            _krep = _rt_keys.load_keys_file()
            if _krep["loaded"] or "refused" in str(_krep["error"]):
                print(f"[RT 3D VP Studio] {_rt_keys.describe(_krep)}")
        except Exception as _keys_err:
            print(f"[RT 3D VP Studio] keys file not loaded: {_keys_err}")
        web_path = _host.web_path
        routes = server.PromptServer.instance.routes

        _serve_endpoint = _core.build_static_handler(_host)
        for prefix in _core.STATIC_PREFIXES:
            routes.get(f"{prefix}/{{filename:.*}}")(_serve_endpoint)

        _RT_ROUTE_TABLE = _core.build_route_table(_host)
        # RT Monitor (审片监视器): its routes are in the kernel table since 0.8.2; here only its folders
        try:
            from .rt_vp import review as _rt_review
            _rt_review.configure(_host)
        except Exception as _review_err:
            print(f"[RT 3D VP Studio] RT Monitor not configured: {_review_err}")
        for _m, _path, _handler in _RT_ROUTE_TABLE:
            (routes.get if _m == "GET" else routes.post)(_path)(_handler)

        # Also bind directly to PromptServer.instance.app.router in case ComfyUI already locked routes table
        try:
            app_router = getattr(getattr(server.PromptServer.instance, "app", None), "router", None)
            if app_router is not None:
                existing_paths = set()
                for r in app_router.routes():
                    info = r.get_info() if hasattr(r, "get_info") else {}
                    p = info.get("path") or info.get("formatter")
                    if p:
                        existing_paths.add(f"{r.method}:{p}")
                for m, path_str, handler in _RT_ROUTE_TABLE:
                    if f"{m}:{path_str}" not in existing_paths:
                        (app_router.add_get if m == "GET" else app_router.add_post)(path_str, handler)
        except Exception as router_err:
            print(f"[RT 3D VP Studio] Router fallback note: {router_err}")

        def _bg_ensure_vendor():
            # three.js ES-module builds (vendor_modules/): sha256 check; files that are missing or modified are restored
            # from the pinned npm tarball (network only in that case)
            try:
                from .download_vendor import ensure_three_modules_quiet
                ensure_three_modules_quiet()
            except Exception:
                pass
        threading.Thread(target=_bg_ensure_vendor, daemon=True).start()
    except Exception as init_err:
        import traceback
        print(f"[RT 3D VP Studio] Route registration warning: {init_err}")
        traceback.print_exc()

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
