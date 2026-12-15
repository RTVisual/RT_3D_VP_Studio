"""RT 3D VP Studio kernel — which host an agent call goes to (MCP server and rt_ctl.py share this). Stdlib only.

Two hosts serve the same /rt_3d_vp/* API: ComfyUI (default :8188) and the standalone studio (`rtvp.py serve`,
default :8199). Unpinned calls are routed as follows (0.8.2):

  1. the studio has a page open (editors_connected > 0)  -> studio first, ComfyUI as fallback
  2. otherwise                                           -> ComfyUI first, studio as fallback (the old behaviour)

Before, an agent working in the studio silently switched to ComfyUI's stage as soon as ComfyUI was started.
Pinning: COMFYUI_URL set explicitly (or rt_ctl --url) -> only that URL; RTVP_MCP_TARGET=studio|comfyui -> only that
host. `find(res)` returning False makes a call try the next host too: job lookups (a render / generation job lives
in the process that started it) and studio-only routes that ComfyUI answers with 404.
"""
import json
import os
import urllib.error
import urllib.request


def call_one(base, method, path, payload, timeout):
    """-> (result dict, connection_refused)"""
    url = f"{base}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return (json.loads(raw) if raw else {}), False
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode("utf-8")
            return (json.loads(body) if body.strip().startswith("{") else {"status": "error", "code": e.code, "message": body}), False
        except Exception:
            return {"status": "error", "code": e.code, "message": str(e)}, False
    except Exception as e:
        refused = isinstance(getattr(e, "reason", None), ConnectionRefusedError) or isinstance(e, ConnectionRefusedError)
        return {"status": "error", "message": f"RT 3D VP connection error ({url}): {e}"}, refused


class Router:
    def __init__(self, comfy_url=None, standalone_url=None, pinned=None, target=None):
        self.comfy_url = (comfy_url or os.environ.get("COMFYUI_URL") or "http://127.0.0.1:8188").rstrip("/")
        self.standalone_url = (standalone_url or os.environ.get("RT_VP_STANDALONE_URL") or "http://127.0.0.1:8199").rstrip("/")
        self.pinned = ("COMFYUI_URL" in os.environ) if pinned is None else bool(pinned)
        self.target = (os.environ.get("RTVP_MCP_TARGET", "") if target is None else target).strip().lower()

    def studio_has_editor(self):
        res, refused = call_one(self.standalone_url, "GET", "/rt_3d_vp/standalone/info", None, 0.6)
        return (not refused) and isinstance(res, dict) and res.get("status") == "ok" and int(res.get("editors_connected") or 0) > 0

    def order(self):
        if self.pinned or self.standalone_url == self.comfy_url or self.target in ("comfyui", "comfy"):
            return [("comfyui", self.comfy_url)]
        if self.target in ("studio", "standalone"):
            return [("standalone", self.standalone_url)]
        if self.studio_has_editor():
            return [("standalone", self.standalone_url), ("comfyui", self.comfy_url)]
        return [("comfyui", self.comfy_url), ("standalone", self.standalone_url)]

    def call(self, method, path, payload=None, timeout=40.0, find=None, tag=True):
        order = self.order()
        first, refused_all = None, True
        for i, (kind, url) in enumerate(order):
            res, refused = call_one(url, method, path, payload, timeout)
            if refused:
                first = first or res
                continue
            refused_all = False
            if find is not None and not find(res) and i + 1 < len(order):
                first = first or self._tag(res, kind, url, None, tag)
                continue
            why = "studio page open" if kind == "standalone" and i == 0 and len(order) > 1 else None
            return self._tag(res, kind, url, why, tag)
        if refused_all and isinstance(first, dict):
            first["message"] = first.get("message", "") + (
                f"; nothing answers on {' or '.join(u for _, u in order)} — start ComfyUI or `rtvp.py serve`")
        return first

    @staticmethod
    def _tag(res, kind, url, why, tag):
        if tag and isinstance(res, dict):
            res.setdefault("_host", f"{kind} ({url})" + (f" — {why}" if why else ""))
        return res


def not_404(res):
    return not (isinstance(res, dict) and res.get("code") == 404)


def job_found(res):
    return isinstance(res, dict) and res.get("status") not in ("error", None)
