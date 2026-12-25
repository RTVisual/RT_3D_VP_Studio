"""Three.js scene JSON -> RT 3D VP Studio (kernel, both hosts; 0.8.3).

Reads what three.js itself writes:
  * `Object3D.toJSON()` / threejs.org/editor "Export Scene" / "Export Object"  (metadata.type == "Object")
  * the three.js editor project file `app.json` ("Publish", metadata.type == "App": scene + editor camera)

and turns it into the same ops an agent sends (rt_apply_stage_ops), so the editor stays the only place that builds a
stage:

  * every top-level object of the scene (mesh, group, skinned mesh, points ...) becomes one rtvp model object. Its
    subtree is written as a self-contained Three.js JSON file under input/3d_assets/threejs/<scene>/ (geometries,
    materials, textures and images it uses; external images are inlined) and loaded by the editor with
    THREE.ObjectLoader (web/js/model_loader.js, `.json` models). Its world transform becomes pos / rot / scale.
  * PerspectiveCamera -> rtvp camera (+ a Shot Edit shot); zoom is folded into the vertical fov.
  * Point / Spot / Directional / Ambient / Hemisphere lights -> rtvp lights, with intensities converted from
    three.js physical lighting (r155+) to the stage's legacy lighting (x PI, no inverse-square falloff).
  * Scene background colour and fog -> set_environment.
  * 0.8.8: equirectangular background / environment textures (images, or float data such as an RGBELoader HDR,
    written as Radiance .hdr) -> set_environment image / light_image with backgroundIntensity / environmentIntensity.
    The editor keeps it as the "custom" environment, so presets can be tried and the import's environment restored.

Not carried over (reported as warnings): editor scripts, RectAreaLight, orthographic cameras, cube-map or screen-space
backgrounds, background blur / rotation, lights or cameras nested inside a model (they are taken out and imported on
their own).
"""
import base64
import json
import math
import mimetypes
import os
import re
import struct
import urllib.parse

RESOURCE_KEYS = ("geometries", "materials", "textures", "images", "shapes", "skeletons", "animations")
LIGHT_TYPES = {"PointLight", "SpotLight", "DirectionalLight", "AmbientLight", "HemisphereLight", "RectAreaLight", "LightProbe"}
CAMERA_TYPES = {"PerspectiveCamera", "OrthographicCamera", "ArrayCamera", "StereoCamera", "CubeCamera"}
ASSET_SUBDIR = "3d_assets/threejs"


# ---------------------------------------------------------------------------------------------- detection
def is_threejs_json(data):
    """A Three.js object / scene JSON or a three.js editor app.json (not an rtvp project or ComfyUI workflow)."""
    if not isinstance(data, dict):
        return False
    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    t = str(meta.get("type") or "")
    if t == "App":
        return isinstance(data.get("scene"), dict)
    return t == "Object" and isinstance(data.get("object"), dict)


# ---------------------------------------------------------------------------------------------- 4x4 math (three.js
# column-major: element (row r, col c) = m[c * 4 + r])
IDENTITY = [1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0]


def mat_mul(a, b):
    out = [0.0] * 16
    for c in range(4):
        for r in range(4):
            out[c * 4 + r] = sum(a[k * 4 + r] * b[c * 4 + k] for k in range(4))
    return out


def compose(pos, quat, scale):
    x, y, z, w = quat
    x2, y2, z2 = x + x, y + y, z + z
    xx, xy, xz = x * x2, x * y2, x * z2
    yy, yz, zz = y * y2, y * z2, z * z2
    wx, wy, wz = w * x2, w * y2, w * z2
    sx, sy, sz = scale
    return [(1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
            (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
            (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
            pos[0], pos[1], pos[2], 1]


def _euler_to_quat(rx, ry, rz, order="XYZ"):
    c1, c2, c3 = math.cos(rx / 2), math.cos(ry / 2), math.cos(rz / 2)
    s1, s2, s3 = math.sin(rx / 2), math.sin(ry / 2), math.sin(rz / 2)
    if order == "YXZ":
        return (s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3)
    # XYZ (three.js default)
    return (s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3)


def local_matrix(node):
    m = node.get("matrix")
    if isinstance(m, list) and len(m) == 16:
        return [float(v) for v in m]
    pos = node.get("position") or [0, 0, 0]
    scale = node.get("scale") or [1, 1, 1]
    if node.get("quaternion"):
        q = node["quaternion"]
    elif node.get("rotation"):
        r = node["rotation"]
        q = _euler_to_quat(float(r[0]), float(r[1]), float(r[2]), str(r[3]) if len(r) > 3 else "XYZ")
    else:
        q = (0, 0, 0, 1)
    return compose([float(v) for v in pos], [float(v) for v in q], [float(v) for v in scale])


def decompose(m, order="YXZ"):
    """-> pos, rot (degrees), scale, mirrored (negative determinant).

    order: the Euler order the stage applies `rot` in — YXZ for cameras, XYZ (three.js' default, which the editor keeps
    for loaded models) for model objects."""
    sx = math.sqrt(m[0] ** 2 + m[1] ** 2 + m[2] ** 2)
    sy = math.sqrt(m[4] ** 2 + m[5] ** 2 + m[6] ** 2)
    sz = math.sqrt(m[8] ** 2 + m[9] ** 2 + m[10] ** 2)
    det = (m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]))
    mirrored = det < 0
    if mirrored:
        sx = -sx
    isx, isy, isz = (1 / sx if sx else 0), (1 / sy if sy else 0), (1 / sz if sz else 0)
    m11, m21, m31 = m[0] * isx, m[1] * isx, m[2] * isx
    m12, m22, m32 = m[4] * isy, m[5] * isy, m[6] * isy
    m13, m23, m33 = m[8] * isz, m[9] * isz, m[10] * isz
    if order == "XYZ":
        y = math.asin(max(-1.0, min(1.0, m13)))
        if abs(m13) < 0.9999999:
            x, z = math.atan2(-m23, m33), math.atan2(-m12, m11)
        else:
            x, z = math.atan2(m32, m22), 0.0
    else:  # YXZ
        x = math.asin(-max(-1.0, min(1.0, m23)))
        if abs(m23) < 0.9999999:
            y, z = math.atan2(m13, m33), math.atan2(m21, m22)
        else:
            y, z = math.atan2(-m31, m11), 0.0
    r = lambda v: round(v, 6)
    return ([r(m[12]), r(m[13]), r(m[14])], [r(math.degrees(x)), r(math.degrees(y)), r(math.degrees(z))],
            [r(sx), r(sy), r(sz)], mirrored)


def _hex(c, default="#ffffff"):
    try:
        return "#%06x" % (int(c) & 0xFFFFFF)
    except Exception:
        return default


def _slug(s, default="obj"):
    s = re.sub(r"[^A-Za-z0-9_-]+", "_", str(s or "")).strip("_")[:40]
    return s or default


# ---------------------------------------------------------------------------------------------- resources
def _uuids_in(value, out, known):
    """Every resource uuid referenced anywhere in `value` (exporters do not all use RFC-4122 ids, so match the index)."""
    if isinstance(value, str):
        if value in known:
            out.add(value)
    elif isinstance(value, dict):
        for v in value.values():
            _uuids_in(v, out, known)
    elif isinstance(value, list):
        for v in value:
            _uuids_in(v, out, known)


def _inline_image(img, source_dir, warnings):
    """External image paths -> data URLs, so every written model file is self-contained."""
    def one(url):
        if not isinstance(url, str) or url.startswith("data:"):
            return url
        if re.match(r"^[a-z]+://", url, re.I):
            warnings.append(f"贴图 {url[:80]} 是网络地址，渲染时需要能访问它")
            return url
        p = urllib.parse.unquote(url)
        p = p if os.path.isabs(p) else os.path.join(source_dir or "", p)
        if not os.path.isfile(p):
            warnings.append(f"找不到贴图文件 {url}（相对于场景文件），这张贴图会缺失")
            return url
        mime = mimetypes.guess_type(p)[0] or "image/png"
        with open(p, "rb") as f:
            return f"data:{mime};base64," + base64.b64encode(f.read()).decode("ascii")
    out = dict(img)
    u = img.get("url")
    out["url"] = [one(x) for x in u] if isinstance(u, list) else one(u)
    return out


def _rgbe(w, h, data, ch, top_first=True):
    """Float RGB(A) rows -> flat Radiance .hdr bytes (top row first). HDRLoader data is top row first with flipY true;
    a DataTexture with flipY false holds GL order (bottom row first)."""
    out = bytearray(f"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y {h} +X {w}\n".encode("ascii"))
    for y in (range(h) if top_first else range(h - 1, -1, -1)):
        for x in range(w):
            i = (y * w + x) * ch
            r, g, b = (max(0.0, float(data[i + k])) for k in range(3))
            m = max(r, g, b)
            if m < 1e-32:
                out += b"\0\0\0\0"
                continue
            f, e = math.frexp(m)
            s = f * 256.0 / m
            out += bytes((min(255, int(r * s)), min(255, int(g * s)), min(255, int(b * s)), e + 128))
    return bytes(out)


def _env_texture(ctx, tex_uuid, role, write_file):
    """0.8.8: a scene background / environment texture -> file under the import folder (path) or None + warning."""
    tex = ctx.res.get(tex_uuid, (None, None))[1] if isinstance(tex_uuid, str) else None
    img = ctx.res.get(tex.get("image"), (None, None))[1] if tex else None
    label = "背景" if role == "background" else "环境"
    if not img:
        ctx.warnings.append(f"场景的{label}贴图在 JSON 里找不到（可能是渲染目标 / PMREM），没有导入")
        return None
    if tex.get("mapping") not in (303, 304):  # Equirectangular Reflection / Refraction
        ctx.warnings.append(f"场景的{label}贴图不是等距柱状（equirectangular）全景（mapping {tex.get('mapping')}，"
                            "立方体贴图或屏幕背景），没有导入；可用 set_environment 另设")
        return None
    u = img.get("url")
    if isinstance(u, dict) and isinstance(u.get("data"), list):  # float data texture (RGBELoader / HDRLoader)
        w, h, d = int(u.get("width") or 0), int(u.get("height") or 0), u["data"]
        if u.get("type") == "Uint16Array":  # HalfFloatType
            d = struct.unpack(f"<{len(d)}e", struct.pack(f"<{len(d)}H", *d))
        ch = len(d) // max(1, w * h)
        if ch not in (3, 4):
            ctx.warnings.append(f"场景的{label}贴图数据格式看不懂（{u.get('type')}，{ch} 通道），没有导入")
            return None
        return write_file(f"env_{role}.hdr", _rgbe(w, h, d, ch, tex.get("flipY", True) is not False))
    u = _inline_image({"url": u}, ctx.source_dir, ctx.warnings)["url"]
    m = re.match(r"^data:([\w/+.-]+);base64,(.*)$", u, re.S) if isinstance(u, str) else None
    if not m:
        ctx.warnings.append(f"场景的{label}贴图读不到（网络地址或缺文件），没有导入")
        return None
    ext = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}.get(m.group(1), ".png")
    return write_file(f"env_{role}{ext}", base64.b64decode(m.group(2)))


# ---------------------------------------------------------------------------------------------- conversion
class _Ctx:
    def __init__(self, doc, source_dir, warnings):
        self.res = {}
        for k in RESOURCE_KEYS:
            for r in doc.get(k) or []:
                if isinstance(r, dict) and r.get("uuid"):
                    self.res[r["uuid"]] = (k, r)
        self.source_dir = source_dir
        self.warnings = warnings
        self.world = {}   # uuid -> world matrix
        self.nodes = {}   # uuid -> node

    def index(self, node, parent_world):
        w = mat_mul(parent_world, local_matrix(node))
        if node.get("uuid"):
            self.world[node["uuid"]] = w
            self.nodes[node["uuid"]] = node
        for ch in node.get("children") or []:
            if isinstance(ch, dict):
                self.index(ch, w)

    def sub_document(self, node):
        """A self-contained Three.js JSON for one subtree (root at identity)."""
        need = set()
        _uuids_in(node, need, self.res)
        frontier = list(need)
        while frontier:
            u = frontier.pop()
            if u in self.res:
                more = set()
                _uuids_in(self.res[u][1], more, self.res)
                for m in more - need:
                    need.add(m)
                    frontier.append(m)
        doc = {"metadata": {"version": 4.6, "type": "Object", "generator": "RT 3D VP Studio threejs_import"}}
        for k in RESOURCE_KEYS:
            items = [r for u, (kk, r) in self.res.items() if kk == k and u in need]
            if k == "images":
                items = [_inline_image(r, self.source_dir, self.warnings) for r in items]
            if items:
                doc[k] = items
        root = dict(node)
        for k in ("matrix", "position", "quaternion", "rotation", "scale", "up"):
            root.pop(k, None)
        root["matrix"] = list(IDENTITY)
        doc["object"] = root
        return doc


def _strip_extracted(node, extracted, warnings, inside_model):
    """Copy of `node` without lights / cameras (collected into `extracted` with their uuid)."""
    out = dict(node)
    kids = []
    for ch in node.get("children") or []:
        if not isinstance(ch, dict):
            continue
        t = ch.get("type")
        if t in LIGHT_TYPES or t in CAMERA_TYPES:
            extracted.append(ch)
            if inside_model:
                warnings.append(f"“{node.get('name') or node.get('type')}” 里的{('灯光' if t in LIGHT_TYPES else '相机')}"
                                f" “{ch.get('name') or t}” 单独导入（不再跟随这个物体移动）")
            continue
        kids.append(_strip_extracted(ch, extracted, warnings, inside_model))
    if "children" in out:
        out["children"] = kids
    return out


def _has_renderable(node):
    if node.get("geometry") or node.get("type") in ("Sprite", "LOD"):
        return True
    return any(_has_renderable(ch) for ch in node.get("children") or [] if isinstance(ch, dict))


def _light_op(node, ctx, center, legacy_lights, oid, physical=False):
    """physical: the project renders with three.js' own light units (render_profile lighting=physical): intensities,
    decay and hemisphere lights are kept as they are. Otherwise they are converted to the stage's legacy lighting."""
    t = node.get("type")
    w = ctx.world.get(node.get("uuid"), local_matrix(node))
    pos, _, _, _ = decompose(w)
    name = node.get("name") or t
    raw = float(node.get("intensity", 1.0))
    op = {"action": "upsert_object", "id": oid, "name": name, "pos": pos, "color": _hex(node.get("color"))}
    if t == "RectAreaLight":
        ctx.warnings.append(f"面光源 “{name}”（RectAreaLight）没有对应类型，已跳过")
        return None
    if t == "LightProbe":
        return None
    target = None
    if t in ("SpotLight", "DirectionalLight"):
        tw = ctx.world.get(node.get("target")) if isinstance(node.get("target"), str) else None
        target = [tw[12], tw[13], tw[14]] if tw else [0.0, 0.0, 0.0]
        op["look_at"] = [round(v, 6) for v in target]
    if physical and t == "HemisphereLight":
        op["object_type"] = "light_hemisphere"
        op["groundColor"] = _hex(node.get("groundColor", 0x444444))
        conv = raw
    elif t in ("AmbientLight", "HemisphereLight"):
        op["object_type"] = "light_ambient"
        if t == "HemisphereLight":
            a, b = int(node.get("color", 0xFFFFFF)), int(node.get("groundColor", 0x444444))
            mix = lambda s: ((a >> s & 255) + (b >> s & 255)) // 2
            op["color"] = "#%02x%02x%02x" % (mix(16), mix(8), mix(0))
        conv = raw if (legacy_lights or physical) else raw / math.pi
    elif t == "DirectionalLight":
        op["object_type"] = "light_sun"
        conv = raw if (legacy_lights or physical) else raw / math.pi
    else:
        op["object_type"] = "light_spot" if t == "SpotLight" else "light_point"
        decay = float(node.get("decay", 2.0))
        dist = float(node.get("distance", 0.0) or 0.0)
        ref = target if target is not None else center
        d = max(1.0, math.dist(pos, ref)) if ref is not None else 1.0
        # three.js physical lights fall off as 1/d^decay; the stage's legacy lights do not (distance 0) -> keep the
        # brightness the light had at its subject
        conv = raw if (legacy_lights or physical) else raw / (math.pi * (d ** decay if dist == 0 else 1.0))
        if physical and abs(decay - 2.0) > 1e-6:
            op["decay"] = decay
        # the stage stores a point light's distance 0 as 25 m (a falloff window) when the project is reopened, so
        # "no cutoff" is written as a far cutoff instead
        op["distance"] = round(dist, 4) if dist > 0 else 1000.0
        if t == "SpotLight":
            op["angle"] = round(float(node.get("angle", math.pi / 3)), 6)
            op["penumbra"] = round(float(node.get("penumbra", 0.0)), 4)
    op["intensity"] = round(conv, 4)
    op["castShadow"] = bool(node.get("castShadow", False))  # toJSON writes it only when true
    sh = node.get("shadow") if isinstance(node.get("shadow"), dict) else None
    if op["castShadow"]:
        # three.js' own defaults unless the scene changed them (toJSON writes only non-default shadow fields); the
        # stage's defaults (a 120 m sun shadow box) would blur and band a scene built at its own scale
        cam = (sh or {}).get("camera") or {}
        co = (cam.get("object") or cam) if isinstance(cam, dict) else {}
        shadow = {"bias": float((sh or {}).get("bias", 0)), "normalBias": float((sh or {}).get("normalBias", 0)),
                  "radius": float((sh or {}).get("radius", 1)), "mapSize": (sh or {}).get("mapSize") or [512, 512]}
        if t == "DirectionalLight":
            shadow["camera"] = {k: float(co.get(k, d)) for k, d in (("left", -5), ("right", 5), ("top", 5), ("bottom", -5),
                                                                       ("near", 0.5), ("far", 500))}
        elif co:
            shadow["camera"] = {k: float(co[k]) for k in ("near", "far", "fov") if k in co}
        op["shadow"] = shadow
    return op


def _camera_op(node, ctx, oid, make_active, name=None):
    t = node.get("type")
    name = name or node.get("name") or "Camera"
    if t != "PerspectiveCamera":
        ctx.warnings.append(f"相机 “{name}”（{t}）不是透视相机，已跳过")
        return None
    w = ctx.world.get(node.get("uuid"), local_matrix(node))
    pos, rot, _, _ = decompose(w)
    fov = float(node.get("fov", 50))
    zoom = float(node.get("zoom", 1) or 1)
    if zoom != 1:
        fov = math.degrees(2 * math.atan(math.tan(math.radians(fov) / 2) / zoom))
    op = {"action": "upsert_camera", "id": oid, "name": name, "pos": pos, "rot": rot, "fov": round(fov, 4),
          "aimMode": "free", "create_shot": True, "make_active": bool(make_active)}
    if node.get("far"):
        op["far"] = float(node["far"])
    return op


def convert(source, input_dir, name=None, mode="add", legacy_lights=False, source_dir=None, write=True, lighting=None,
            app_camera_name=None, profile=True):
    """Three.js JSON (path, JSON text or parsed dict) -> {status, ops, files, folder, summary, warnings, ids}.

    mode "replace" starts with clear_scene; "add" merges into the open stage (re-importing the same file updates the
    objects it created, all ops are upserts). write=False is a dry run (no files).
    lighting (0.8.3): "physical" keeps three.js' light units and sets the project's render_profile to physical lighting
    (exactly how three.js lit the scene); "legacy" converts intensities to the stage's legacy lighting. Default:
    physical for mode "replace" (a new project), legacy for "add" (the open project keeps its lighting).
    """
    warnings = []
    if isinstance(source, str) and not source.lstrip().startswith("{"):
        source_dir = source_dir or os.path.dirname(os.path.abspath(source))
        name = name or os.path.basename(source).split(".")[0]
        with open(source, encoding="utf-8") as f:
            data = json.load(f)
    elif isinstance(source, str):
        data = json.loads(source)
    else:
        data = source
    if not is_threejs_json(data):
        return {"status": "error", "message": "不是 Three.js 场景 JSON（需要 Object3D.toJSON() 或 three.js 编辑器导出的文件，"
                                              "metadata.type 为 Object 或 App）"}
    lighting = (lighting or ("physical" if mode == "replace" else "legacy")).lower()
    physical = lighting == "physical"
    meta = data.get("metadata") or {}
    editor_cam_doc = None
    if meta.get("type") == "App":
        if data.get("scripts") and any(data["scripts"].values()):
            warnings.append("three.js 编辑器里的脚本（scripts）不会导入")
        editor_cam_doc = data.get("camera") if isinstance(data.get("camera"), dict) else None
        name = name or (data.get("project") or {}).get("title") or "app"
        data = data["scene"]
    name = _slug(name or (data.get("object") or {}).get("name") or "scene", "scene")
    ctx = _Ctx(data, source_dir, warnings)
    root = data["object"]
    ctx.index(root, IDENTITY)

    is_scene = root.get("type") == "Scene"
    tops = [ch for ch in (root.get("children") or []) if isinstance(ch, dict)] if is_scene else [root]
    root_world = ctx.world.get(root.get("uuid"), IDENTITY) if is_scene else IDENTITY

    models, extracted = [], []
    for ch in tops:
        t = ch.get("type")
        if t in LIGHT_TYPES or t in CAMERA_TYPES:
            extracted.append(ch)
            continue
        stripped = _strip_extracted(ch, extracted, warnings, inside_model=True)
        if not _has_renderable(stripped):
            continue
        models.append(stripped)

    ops = []
    if mode == "replace":
        ops.append({"action": "clear_scene", "keep_cameras": False})
        ops.append({"action": "set_studio_lighting", "enabled": False})  # the imported scene's own light only
    if physical and profile:
        # three.js' own defaults: physical lights, sRGB output, no tone mapping (the renderer is not in the JSON)
        ops.append({"action": "set_render_profile", "lighting": "physical",
                    "quality": {"color": {"mode": "none", "exposure": 0}}, "source": {"format": "threejs-json", "name": name}})
    folder_rel = f"{ASSET_SUBDIR}/{name}"
    folder = os.path.join(input_dir, *folder_rel.split("/"))
    files = []

    def write_file(fname, data):
        if write:
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, fname), "wb") as f:
                f.write(data)
        files.append(f"{folder_rel}/{fname}")
        return f"{folder_rel}/{fname}"

    if is_scene:
        env = {}
        bg, envmap = root.get("background"), root.get("environment")
        if isinstance(bg, (int, float)):
            env.update({"background": "color", "color": _hex(bg)})
        elif bg is not None:
            img = _env_texture(ctx, bg, "background", write_file)
            if img:
                # a background alone does not light anything in three.js
                env.update({"background": "image", "image": img, "lighting": 0,
                            "background_intensity": float(root.get("backgroundIntensity", 1))})
                if root.get("backgroundBlurriness"):
                    warnings.append("背景模糊（backgroundBlurriness）没有对应设置，背景按清晰显示")
        if envmap is not None:
            ei = float(root.get("environmentIntensity", 1))
            if envmap == bg and env.get("image"):
                env["lighting"] = ei
            else:
                img = _env_texture(ctx, envmap, "environment", write_file)
                if img:
                    env.update({"light_image": img, "lighting": ei})
        if any(abs(v) > 1e-6 for k in ("backgroundRotation", "environmentRotation")
               for v in (root.get(k) or [])[:3] if isinstance(v, (int, float))):
            warnings.append("背景 / 环境贴图的旋转（backgroundRotation / environmentRotation）没有导入")
        fog = root.get("fog")
        if isinstance(fog, dict):
            if fog.get("type") == "FogExp2":
                env["fog"] = {"mode": "exp2", "color": _hex(fog.get("color")), "density": float(fog.get("density", 0.00025))}
            else:
                env["fog"] = {"mode": "linear", "color": _hex(fog.get("color")), "near": float(fog.get("near", 1)),
                              "far": float(fog.get("far", 1000))}
        if env:
            ops.append({"action": "set_environment", **env})

    used_ids, centers, ids, model_files = set(), [], {}, {}

    def uid(base):
        u, i = base, 2
        while u in used_ids:
            u, i = f"{base}_{i}", i + 1
        used_ids.add(u)
        return u

    def auto_name(node, i):
        """Unnamed objects (common in code-built scenes): the geometry type, e.g. TorusKnotGeometry_4."""
        g = node.get("geometry")
        if isinstance(g, str) and g in ctx.res:
            return f"{ctx.res[g][1].get('type') or node.get('type', 'Object')}_{i}"
        return f"{node.get('type', 'Object')}_{i}"

    for i, node in enumerate(models, 1):
        oname = node.get("name") or auto_name(node, i)
        w = mat_mul(root_world, local_matrix(node)) if is_scene else local_matrix(node)
        pos, rot, scale, mirrored = decompose(w, order="XYZ")
        centers.append(pos)
        if mirrored:
            warnings.append(f"“{oname}” 是镜像缩放（负缩放），已按 X 轴镜像处理，请检查朝向")
        fname = f"{i:02d}_{_slug(oname)}.json"
        rel = f"{folder_rel}/{fname}"
        if write:
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, fname), "w", encoding="utf-8") as f:
                json.dump(ctx.sub_document(node), f, ensure_ascii=False, separators=(",", ":"))
        files.append(rel)
        model_files[node.get("uuid")] = rel
        ud = node.get("userData") if isinstance(node.get("userData"), dict) else {}
        oid = uid(f"{name}_{_slug(oname)}")
        ids[node.get("uuid")] = oid
        ops.append({"action": "upsert_object", "id": oid, "name": oname, "modelFile": rel,
                    "fileName": fname, "pos": pos, "rot": rot, "scale": scale, "normalize_units": False,
                    "prompt": str(ud.get("prompt") or ud.get("description") or oname)})

    center = [sum(c[k] for c in centers) / len(centers) for k in range(3)] if centers else [0.0, 0.0, 0.0]
    n_lights = n_cams = 0
    cam_ops = []
    if editor_cam_doc and isinstance(editor_cam_doc.get("object"), dict):
        ectx = _Ctx(editor_cam_doc, source_dir, warnings)
        ectx.index(editor_cam_doc["object"], IDENTITY)
        cname = app_camera_name or "EditorCamera"
        op = _camera_op(editor_cam_doc["object"], ectx, uid(f"{name}_{_slug(cname)}"), True, name=cname)
        if op:
            cam_ops.append(op)
            ids[editor_cam_doc["object"].get("uuid")] = op["id"]
    for node in extracted:
        t = node.get("type")
        if t in LIGHT_TYPES:
            if not node.get("name"):
                node = {**node, "name": t}
            op = _light_op(node, ctx, center, legacy_lights, uid(f"{name}_{_slug(node.get('name') or t)}"), physical)
            if op:
                ops.append(op)
                ids[node.get("uuid")] = op["id"]
                n_lights += 1
        else:
            op = _camera_op(node, ctx, uid(f"{name}_{_slug(node.get('name') or 'cam')}"), not cam_ops)
            if op:
                cam_ops.append(op)
                ids[node.get("uuid")] = op["id"]
    ops += cam_ops
    n_cams = len(cam_ops)
    if physical:
        warnings.append("项目切换为物理光照（three.js r155+ 的灯光单位和平方反比衰减），灯光强度原样保留")
    elif not legacy_lights and n_lights:
        warnings.append("灯光强度已从 three.js 物理光照（r155+）换算到舞台的旧式光照；点光 / 聚光按到主体的距离折算，"
                        "要和原场景一致请用 lighting=physical（新项目默认就是），原场景若是 r155 以前的旧光照用 legacy_lights=true")
    if not n_cams:
        warnings.append("场景里没有透视相机：请用 add_camera 加一台再出片")
    return {"status": "ok", "name": name, "folder": folder_rel, "files": files, "ops": ops, "warnings": warnings, "ids": ids,
            "model_files": model_files, "summary": {"models": len(models), "lights": n_lights, "cameras": n_cams, "mode": mode, "lighting": lighting}}
