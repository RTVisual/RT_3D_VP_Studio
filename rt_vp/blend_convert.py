"""RT 3D VP Studio — .blend import, the Blender side (run by ../rt_blend.py; needs bpy, not RTVP).

    <python with bpy> blend_convert.py <in.blend> <out folder>
    blender -b --factory-startup -P blend_convert.py -- <in.blend> <out folder>

Out folder: scene_<id>.glb (Blender's own glTF exporter), sky_<id>.hdr, view_<id>.cube (Blender's colour management as a
table), scene.json (cameras, shots, file names, notes for rt_blend.py) and bake/ (baked textures, reused while an object
and its material stay the same). glTF has no place for lamps as Blender means them, visibility, animated material values
and scatters: they travel per frame in the scene's extras (`rtvp`) and scenes/blend/scene.js plays them. The scene is
sampled first, as Blender evaluates it; everything after that only rewrites it into what glTF can hold. The .blend itself
is never written.

Exporter switches that lose data in Blender 4.5.17, so not used here: export_gpu_instances with animation (channels point
at missing nodes), export_hierarchy_full_collections (drops collection instances), export_pointer_animation (crashes).
"""
import glob
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time

import bpy
import bmesh  # after bpy, which brings it
import numpy as np
from mathutils import Euler, Matrix, Quaternion, Vector

C = Matrix(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1)))  # Blender z up -> stage y up
MAX_PX = 4096      # largest baked texture
TEXTURES = 4e9     # bytes all baked textures together may take on the graphics card
DENSE = 300_000    # polygons: above this no UV unwrapping, the vertices carry the colours
BUDGET = 400e6     # bytes the per-frame shapes of one object may take
NOTES, T0 = [], time.time()


def say(text):
    print(f"RTVP {time.time() - T0:6.1f}s {text}", flush=True)


def note(text):
    if text not in NOTES:
        NOTES.append(text)


def r5(v):
    return [round(float(x), 5) for x in v]


def texels(im):
    a = np.empty(len(im.pixels), np.float32)
    im.pixels.foreach_get(a)
    return a.reshape(-1, im.channels)


def named(path):
    """x.glb -> x_<id of its content>.glb: whoever has the old file cached loads the new one. -> file name"""
    h = hashlib.blake2b(digest_size=5)
    with open(path, "rb") as f:
        while part := f.read(1 << 24):
            h.update(part)
    a, b = os.path.splitext(path)
    os.replace(path, f"{a}_{h.hexdigest()}{b}")
    return os.path.basename(f"{a}_{h.hexdigest()}{b}")


def once(v):
    """What never changes is stored once."""
    return v[:1] if all(x == v[0] for x in v) else v


def dg():
    return bpy.context.evaluated_depsgraph_get()


def digest(*parts):
    h = hashlib.blake2b(digest_size=12)
    for p in parts:
        h.update(p if isinstance(p, (bytes, np.ndarray)) else repr(p).encode())
    return h.hexdigest()


# --------------------------------------------------------------------------------------------- 1 open, as rendered
def open_blend(path):
    # use_scripts=False: a downloaded file must not run its own Python
    bpy.ops.wm.open_mainfile(filepath=path, load_ui=False, use_scripts=False)
    s = bpy.context.scene
    if len(bpy.data.scenes) > 1:
        note(f"文件里有 {len(bpy.data.scenes)} 个场景，只导入保存时打开的：{s.name}")
    if bpy.data.version[:2] > bpy.app.version[:2]:
        note(f"文件由更新的 Blender {bpy.data.version[0]}.{bpy.data.version[1]} 保存，这里用 {bpy.app.version_string} 打开，新功能可能丢失")
    for lib in bpy.data.libraries:
        if not os.path.isfile(bpy.path.abspath(lib.filepath)):
            note(f"找不到链接的库文件：{lib.filepath}")
    for im in bpy.data.images:
        if im.source == "FILE" and im.users and not im.packed_file and im.filepath and not os.path.isfile(bpy.path.abspath(im.filepath, library=im.library)):
            note(f"找不到贴图：{im.filepath}")
        if im.source in ("SEQUENCE", "MOVIE") and im.users:
            note(f"视频/序列贴图只带入第一帧：{im.name}")
    for kind in ("collections", "objects", "meshes", "curves", "hair_curves", "metaballs", "lights", "cameras", "armatures", "materials",
                 "node_groups", "worlds", "images", "particles"):
        for b in [b for b in getattr(bpy.data, kind) if b.library]:
            b.make_local()
    # Blender evaluates for the viewport here: give the viewport the render's values
    cap = s.render.simplify_subdivision_render if s.render.use_simplify else 99
    s.render.use_simplify = False
    for c in bpy.data.collections:
        c.hide_viewport = c.hide_render

    def eyes(lc):
        lc.hide_viewport = False
        for ch in lc.children:
            eyes(ch)
    eyes(bpy.context.view_layer.layer_collection)
    for o in bpy.data.objects:
        o.hide_viewport = o.hide_render and not keyed(o, "hide_render")
        if o.name in bpy.context.view_layer.objects:
            o.hide_set(False)
        for m in o.modifiers:
            m.show_viewport = m.show_render
            if hasattr(m, "render_levels"):
                m.levels = min(m.render_levels, cap)
            if m.type == "SCREW":
                m.steps = m.render_steps
            if m.type == "OCEAN":
                m.viewport_resolution = m.resolution
            if m.type == "SUBSURF" and getattr(getattr(o, "cycles", None), "use_adaptive_subdivision", False):
                note(f"自适应细分按固定级别处理：{o.name}")
    for c in bpy.data.curves:
        c.resolution_u, c.resolution_v = c.render_resolution_u or c.resolution_u, c.render_resolution_v or c.resolution_v
    for m in bpy.data.metaballs:
        m.resolution = m.render_resolution
    for p in bpy.data.particles:
        p.display_percentage, p.child_percent, p.display_step = 100, p.rendered_child_count, p.render_step
    for t in bpy.data.node_groups:
        for n in [n for n in t.nodes if n.type == "IS_VIEWPORT"]:
            unplug(t, n.outputs[0], False)
    return s


def unplug(t, out, value):
    """A constant in place of an output socket."""
    for l in list(out.links):
        k = l.to_socket
        t.links.remove(l)
        if hasattr(k, "default_value"):
            k.default_value = [value] * 3 + [1] * (len(k.default_value) - 3) if hasattr(k.default_value, "__len__") else type(k.default_value)(value)


def channels(act):
    """What holds an action's curves: since Blender 4.4 its channel bags, before that the action (Blender 5 has no other way)."""
    return [b for l in act.layers for st in l.strips for b in st.channelbags] if getattr(act, "layers", None) else [act]


def curves_of(b):
    a = b.animation_data
    acts = {a.action, *(st.action for tr in a.nla_tracks for st in tr.strips)} - {None} if a else ()
    return [(at, c) for act in acts for at in channels(act) for c in at.fcurves]


def keyed(b, path):
    """Is this property of a datablock animated (keys or driver)?"""
    return any(path in c.data_path for _, c in curves_of(b)) or bool(b.animation_data) and any(path in d.data_path for d in b.animation_data.drivers)


def everything(s):
    """The scene's objects and those inside instanced collections."""
    out, todo = dict.fromkeys(s.objects), list(s.objects)
    while todo:
        o = todo.pop()
        for q in o.instance_collection.all_objects if o.instance_type == "COLLECTION" and o.instance_collection else ():
            if q not in out:
                out[q] = None
                todo.append(q)
    return list(out)


# --------------------------------------------------------------------------------------------- 2 sample every frame
def lamp(l, w):
    """One lamp at one frame -> [position, quaternion, colour, intensity, width, height] in the stage's units."""
    m = C @ w
    q, sc = m.to_quaternion(), w.to_scale()
    col = np.array(l.color[:]) * (np.array(l.temperature_color[:]) if getattr(l, "use_temperature", False) else 1)
    e, soft = l.energy * 2 ** getattr(l, "exposure", 0), 1
    if not getattr(l, "normalize", True):  # the power is meant per square metre of the lamp
        soft = math.pi * (math.tan(l.angle / 2) if l.type == "SUN" else 1 if l.type == "AREA" else l.shadow_soft_size) ** 2
    n = next((n for n in l.node_tree.nodes if n.type == "EMISSION" and n.outputs[0].is_linked), None) if l.use_nodes else None
    if n:
        col = col * np.array(n.inputs["Color"].default_value[:3])
        e *= n.inputs["Strength"].default_value
        if n.inputs["Color"].is_linked or n.inputs["Strength"].is_linked:
            note(f"灯光里的贴图/衰减节点未带入：{l.name}")
    a = b = 0
    if l.type == "AREA":
        a, b = l.size * sc[0], (l.size_y if l.shape in ("RECTANGLE", "ELLIPSE") else l.size) * sc[1]
        if l.shape in ("DISK", "ELLIPSE"):  # a rectangle of the same area
            a, b = a * math.sqrt(math.pi) / 2, b * math.sqrt(math.pi) / 2
        e /= math.pi * (max(a * b, 1e-9) if soft == 1 else 1)
    elif l.type != "SUN":
        e *= soft / (4 * math.pi)
    else:
        e *= soft
    return [r5(m.translation), r5((q.x, q.y, q.z, q.w)), r5(col), round(e, 5), round(a, 5), round(b, 5)]


def camera(o, s, last):
    """One camera at one frame -> position / rotation / fov as stage keys, plus focus distance and f-number."""
    w, d = o.matrix_world, o.data
    m, fr = C @ w, d.view_frame(scene=s)
    h, pos = max(v.y for v in fr) - min(v.y for v in fr), m.translation.copy()
    aim = sum(fr, Vector()) / 4
    if d.type != "ORTHO" and aim.xy.length > 1e-4:  # lens shift: the stage's cameras have none, so look where the picture's middle is
        m = m @ Vector((0, 0, -1)).rotation_difference(aim).to_matrix().to_4x4()
    fov = math.degrees(2 * math.atan(h / 2 / aim.length))
    if d.type == "ORTHO":  # the stage has perspective cameras only: far away with a very long lens is the same picture
        fov = 2.0
        pos += m.to_quaternion() @ Vector((aim.x, aim.y, h / 2 / math.tan(math.radians(1))))
    was = Euler([math.radians(a) for a in last["rotation"]], "ZXY") if last else None
    e, f = m.to_quaternion().to_matrix().to_euler("ZXY", *([was] if was else [])), d.dof  # no jump by a full turn between frames
    focus = abs((w.inverted() @ f.focus_object.matrix_world.translation).z) if f.focus_object else f.focus_distance
    return dict(position=r5(pos), rotation=r5(math.degrees(a) for a in e), fov=round(fov, 4), focus=round(focus, 4),
                fstop=round(12 / math.tan(math.radians(fov) / 2) * f.aperture_fstop / d.lens, 3))


THREE = {"Emission Strength": "emissiveIntensity", "Emission Color": "emissive", "Base Color": "color", "Roughness": "roughness",
         "Metallic": "metalness", "Alpha": "opacity", "Transmission Weight": "transmission"}  # what the player can change per frame
MATS, LIVE = {}, "rtvp_live"  # material -> {three.js property: one value per frame}


def animated(m):
    """The numbers and colours in a material's nodes that are animated and count for its look."""
    t, out = m.node_tree, ending(m)
    a = t.animation_data
    used = {n.name for k in ("Surface", "Displacement") for n, _, path in upstream(follow(out.inputs[k])).values() if not path} if a and out else ()
    for p in sorted({c.data_path for _, c in curves_of(t)} | {d.data_path for d in a.drivers}) if used else ():
        name = re.match(r'nodes\["(.*?)"\]', p)
        if name and name[1] in used:
            k = t.path_resolve(p.rpartition(".")[0])
            if is_socket(k) and k.type in ("VALUE", "RGBA") and (k.is_output or follow(k) is None):
                yield k
            else:
                note(f"会动的贴图坐标、渐变只带入第一帧：材质 {m.name}")


def strip(t, k, v):
    """An animated value becomes a picture with one frame per pixel: a single bake then gives every frame, and it can be traced like a texture."""
    n, a = t.nodes.new("ShaderNodeTexImage"), np.ones((len(v), 4), np.float32)
    a[:, :3] = v
    n.name, n.interpolation, n.extension = LIVE, "Closest", "EXTEND"
    n.image = bpy.data.images.new(LIVE, len(v), 1, alpha=False, float_buffer=True, is_data=True)
    n.image.pixels.foreach_set(a.ravel())
    for to in [l.to_socket for l in k.links] if k.is_output else [k]:
        t.links.new(n.outputs[0], to)


class Sample:
    """What the .blend shows over time, read from Blender's own evaluation before anything is rewritten."""

    def __init__(self, s):
        self.F = F = list(range(s.frame_start, s.frame_end + 1))
        cams = [o for o in s.objects if o.type == "CAMERA"]
        self.cams, self.lamps, self.lamp_data = {o.name: [] for o in cams}, {}, {}
        self.vis, self.shown, self.moved, self.motion, self.density = {}, set(), set(), False, {}
        self.places, self.proto = {}, {}  # scatters: key -> {frame: matrices}, key -> mesh
        marks = sorted((m for m in s.timeline_markers if m.camera and m.frame <= F[-1]), key=lambda m: m.frame)
        s.camera = s.camera or (cams[0] if cams else None)
        self.shots = [[m.name, m.frame, m.camera.name] for m in marks] or ([[s.camera.name, F[0], s.camera.name]] if s.camera else [])
        blink = [o for o in everything(s) if o.type not in ("CAMERA", "LIGHT") and keyed(o, "hide_render")]
        live = [(m.node_tree, k, []) for m in bpy.data.materials if m.use_nodes for k in animated(m)]
        look = {F[round(k * (len(F) - 1) / 11)] for k in range(12)} | {m[1] for m in self.shots}
        s.frame_set(F[0])

        def changed(_, g):  # Blender lists what it re-evaluated only while it says so
            self.moved.update(u.id.original for u in g.updates if u.is_updated_geometry and isinstance(u.id, bpy.types.Object))
            self.motion = self.motion or any(u.is_updated_transform and isinstance(u.id, bpy.types.Object) and u.id.type != "CAMERA" for u in g.updates)
        bpy.app.handlers.frame_change_post.append(changed)
        for f in F:
            s.frame_set(f)
            g = dg()
            for o in cams:
                self.cams[o.name].append(camera(o, s, self.cams[o.name][-1] if self.cams[o.name] else None))
            for o in blink:
                self.vis.setdefault(o.name, []).append(0 if o.hide_render else 1)
            for _, k, v in live:
                x = k.default_value
                v.append(tuple(x)[:3] if hasattr(x, "__len__") else (x, x, x))
            self.instances(g, f, self.eye(s, f) if f in look and self.shots else None)
        bpy.app.handlers.frame_change_post.remove(changed)
        s.frame_set(F[0])
        self.vis = {n: v for n, v in self.vis.items() if len(set(v)) > 1}
        for t, k, v in live:
            if any(x != v[0] for x in v):
                strip(t, k, v)
        for t in [t for t in bpy.data.node_groups if t.bl_idname == "ShaderNodeTree" and t.users and curves_of(t)]:
            note(f"节点组里的动画只带入第一帧：{t.name}")
            t.animation_data_clear()
        for m in bpy.data.materials:
            if m.use_nodes:
                m.node_tree.animation_data_clear()  # playing the frames again (morphs, export) would write over what the next steps set
        for n, d in self.places.items():  # a scatter that stands still is kept once
            if len(d) == len(F) and all(len(a) == len(d[F[0]]) and np.allclose(a, d[F[0]], atol=1e-5) for a in d.values()):
                self.places[n] = {F[0]: d[F[0]]}
        if s.world and (curves_of(s.world) or s.world.node_tree and curves_of(s.world.node_tree)):
            note("天空的动画只带入第一帧")
        if F[0] < 0:
            note("RTVP 的时间轴从 0 开始，负数帧看不到")
        for o in everything(s):
            ll = getattr(o, "light_linking", None)
            if ll and (ll.receiver_collection or ll.blocker_collection):
                note(f"灯光链接未带入，这盏灯会照到所有物体：{o.name}")
        for o in cams:
            if o.data.type == "PANO":
                note(f"全景相机按普通透视处理：{o.name}")
            if abs(o.data.shift_x) + abs(o.data.shift_y) > 1e-4:
                note(f"RTVP 相机没有镜头移轴（shift），改用转动镜头近似，透视略有不同：{o.name}")
        for o in blink:  # from here on everything stands in the open
            for act, c in curves_of(o):
                if "hide_render" in c.data_path:
                    act.fcurves.remove(c)
            o.driver_remove("hide_render")

    def eye(self, s, f):
        """Position of the camera that shows this frame, and picture pixels per metre at one metre from it."""
        d = self.cams[([q[2] for q in self.shots if q[1] <= f] or [self.shots[0][2]])[-1]][-1]
        return C.inverted() @ Vector(d["position"]), s.render.resolution_y * s.render.resolution_percentage / 200 / math.tan(math.radians(d["fov"]) / 2)

    def instances(self, g, f, eye):
        """Blender's own list of what it draws in this frame."""
        lit, found = {}, {}
        for i in g.object_instances:
            o, w = i.object, i.matrix_world
            key, h = o.name, i.parent.original if i.is_instance else None
            if o.type == "LIGHT":
                n = key if not h else f"{h.name}_{key}_{'_'.join(str(p) for p in i.persistent_id if 0 < p < 2147483647)}"
                lit[n] = lamp(o.data, w)
                self.lamp_data[n] = o.data.original
                continue
            self.shown.add(h.name if h else key)
            if h:
                self.shown.add(key)
            if not i.show_self or o.type in ("CAMERA", "EMPTY", "ARMATURE"):
                continue
            if h and o.type == "MESH" and h.instance_type != "COLLECTION" and not (h.type != "MESH" and w == h.matrix_world):
                # not for the exporter's own collection instances, nor a curve or text showing its own surface this way
                key = (h.name, o.name, o.data.name, len(o.data.vertices), len(o.data.polygons))
                if key not in self.proto:
                    self.proto[key] = bpy.data.meshes.new_from_object(o)
                found.setdefault(key, []).append(np.array(C @ h.matrix_world.inverted_safe() @ w @ C.inverted(), np.float32)[:3])
            if eye:
                b = [Vector(c) for c in o.bound_box]
                mid, rad = w @ ((b[0] + b[6]) / 2), (b[6] - b[0]).length / 2 * max(w.to_scale())
                d = (mid - eye[0]).length - rad
                if d < rad and o.type == "MESH" and len(o.data.vertices):  # close to the camera or around it: ask the vertices
                    v = o.data.vertices
                    p = np.array([w @ v[q].co for q in range(0, len(v), len(v) // 2000 + 1)])
                    d = float(np.linalg.norm(p - np.array(eye[0]), axis=1).min())
                self.density[key] = max(self.density.get(key, 0), eye[1] / max(d, rad / 50, 1e-3))
        for n in lit:
            self.lamps.setdefault(n, {})[f] = lit[n]
        for n in found:
            self.places.setdefault(n, {})[f] = np.array(found[n])


# --------------------------------------------------------------------------------------------- 3 everything becomes a mesh
SHAPING = {"SUBSURF", "MULTIRES", "MIRROR", "SOLIDIFY", "BEVEL", "TRIANGULATE", "EDGE_SPLIT", "WELD", "ARRAY", "DECIMATE", "WEIGHTED_NORMAL",
           "NORMAL_EDIT", "UV_PROJECT", "UV_WARP", "VERTEX_WEIGHT_EDIT", "VERTEX_WEIGHT_MIX", "VERTEX_WEIGHT_PROXIMITY", "MASK"}


def bones(o):
    """The armature modifier of an object that glTF can play itself: plain linear blending, nothing else that moves."""
    a = [m for m in o.modifiers if m.show_viewport and m.type == "ARMATURE" and m.object]
    ok = len(a) == 1 and not a[0].use_deform_preserve_volume and not o.data.shape_keys and all(b.bbone_segments < 2 for b in a[0].object.data.bones)
    return a[0] if ok and all(m.type in SHAPING or m == a[0] or m.name.startswith("Smooth by Angle") for m in o.modifiers if m.show_viewport) else None


def as_mesh(o):
    m = bpy.data.meshes.new_from_object(o.evaluated_get(dg()), preserve_all_data_layers=True, depsgraph=dg())
    for k in range(min(len(m.materials), len(o.material_slots))):
        m.materials[k] = o.material_slots[k].material
    return m


def points(o):
    e = o.evaluated_get(dg())
    m = e.to_mesh()
    a = np.empty(len(m.vertices) * 3, np.float32)
    m.vertices.foreach_get("co", a)
    e.to_mesh_clear()
    return a


def tubes(o, radius):
    """Hair curves -> thin three-sided tubes, by Blender's own nodes."""
    g = bpy.data.node_groups.new("rtvp_hair", "GeometryNodeTree")
    g.interface.new_socket("G", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    src, ring, mesh, rad, out = [g.nodes.new(q) for q in ("GeometryNodeObjectInfo", "GeometryNodeCurvePrimitiveCircle", "GeometryNodeCurveToMesh",
                                                          "GeometryNodeInputRadius", "NodeGroupOutput")]
    src.inputs["Object"].default_value, ring.inputs["Resolution"].default_value, ring.inputs["Radius"].default_value = o, 3, 1.0
    curve = src.outputs["Geometry"]
    if radius:
        sr = g.nodes.new("GeometryNodeSetCurveRadius")
        sr.inputs["Radius"].default_value = radius
        g.links.new(curve, sr.inputs["Curve"])
        curve = sr.outputs[0]
    for a, b in ((curve, mesh.inputs["Curve"]), (ring.outputs["Curve"], mesh.inputs["Profile Curve"]), (rad.outputs[0], mesh.inputs["Scale"]),
                 (mesh.outputs[0], out.inputs[0])):
        g.links.new(a, b)
    h = bpy.data.objects.new("rtvp_hair", bpy.data.meshes.new("rtvp_hair"))
    bpy.context.scene.collection.objects.link(h)
    h.modifiers.new("h", "NODES").node_group = g
    m = bpy.data.meshes.new_from_object(h.evaluated_get(dg()))
    bpy.data.objects.remove(h)
    m.materials.clear()
    return m


def keys(o, frames, shapes):
    """One shape key per sampled frame, blended linearly from one to the next."""
    o.shape_key_add(name="Basis")
    for n in range(1, len(frames)):
        k = o.shape_key_add(name=str(frames[n]))
        k.data.foreach_set("co", shapes[n])
        for g, v in zip(frames[n - 1:n + 2], (0.0, 1.0, 0.0)):
            k.value = v
            k.keyframe_insert("value", frame=g)
    for _, c in curves_of(o.data.shape_keys):
        for q in c.keyframe_points:
            q.interpolation = "LINEAR"


def hollow(o):
    """Nothing to draw any more, but still what its children hang on."""
    o.modifiers.clear()
    if o.type in ("MESH", "META"):
        o.data = (bpy.data.meshes if o.type == "MESH" else bpy.data.metaballs).new("rtvp_axis")
    elif o.type in ("CURVE", "SURFACE", "FONT"):
        o.data = bpy.data.curves.new("rtvp_axis", o.type)
        if o.type == "FONT":
            o.data.body = ""  # a new text says "Text"


def solidify(s, sam):
    """Every object that is drawn -> mesh objects with their modifiers applied; what changes shape gets its frames."""
    F = sam.F

    def child(o, name, mesh):  # a new object standing exactly where o stands, in its collections
        q = bpy.data.objects.new(name, mesh)
        for c in o.users_collection:
            c.objects.link(q)
        q.parent, q.visible_shadow, q.visible_camera = o, o.visible_shadow, o.visible_camera
        sam.density[q.name] = sam.density.get(o.name, 0)
        if o.name in sam.vis:
            sam.vis[q.name] = sam.vis[o.name]
        return q
    draws, objs = ("MESH", "CURVE", "SURFACE", "FONT", "META", "CURVES", "VOLUME", "POINTCLOUD", "GPENCIL", "GREASEPENCIL"), []
    for o in everything(s):
        o.hide_render = o.type in draws and o.name not in sam.shown
        if o.type not in draws or o.hide_render:
            continue
        for sl in o.material_slots:
            if sl.link == "OBJECT":
                m = sl.material
                if o.data.users > 1:
                    o.data = o.data.copy()
                sl.link = "DATA"
                sl.material = m
        surf = [sl.material for sl in o.material_slots if sl.material and sl.material.use_nodes]
        if o.type == "VOLUME" or surf and all(volume_only(m) for m in surf):
            note(f"体积雾/体积光未带入，需在 RTVP 里用雾效重做：{o.name}")
            o.hide_render = True
        elif o.type in ("GPENCIL", "GREASEPENCIL", "POINTCLOUD"):
            note(f"蜡笔/点云未带入：{o.name}")
            o.hide_render = True
        elif o.is_holdout or o.is_shadow_catcher or not o.visible_camera and not o.visible_shadow:
            note(f"镜头里看不见、只用于反光或合成的物体未带入：{o.name}")
            o.hide_render = True
        else:
            if not o.visible_camera:
                note(f"镜头里看不见、只挡光的物体在实时渲染里照样投影，路径追踪里没有它：{o.name}")
            objs.append(o)
    # hiding an object hides what hangs on it in three.js, not in Blender: there its surface has to be a child of its own
    split = {o for o in objs if o.type != "MESH" or o.name in sam.vis and o.children}
    out = []
    for o in objs:  # hair first: it needs the original objects
        for ps in o.particle_systems if o.type == "MESH" else ():
            if ps.settings.type == "HAIR" and ps.settings.render_type == "PATH":
                was = set(bpy.data.objects)
                with bpy.context.temp_override(object=o, active_object=o, selected_objects=[o], selected_editable_objects=[o]):
                    bpy.ops.curves.convert_from_particle_system()
                for h in set(bpy.data.objects) - was:
                    q = child(o, f"{o.name}_{ps.name}", tubes(h, ps.settings.root_radius * ps.settings.radius_scale / 2))
                    q.data.materials.append(o.material_slots[min(ps.settings.material, len(o.material_slots)) - 1].material if o.material_slots else None)
                    out.append(q)
                    bpy.data.objects.remove(h)
        if o.type == "CURVES":
            q = child(o, o.name + "_网格", tubes(o, 0 if o.data.attributes.get("radius") else 0.005))
            for sl in o.material_slots:
                q.data.materials.append(sl.material)
            out.append(q)
    todo = []
    for o in objs:
        if o not in split and (bones(o) or not [m for m in o.modifiers if m.show_viewport] and (o.data.shape_keys or o not in sam.moved)):
            out.append(o)  # as it is: the exporter knows meshes, bones and shape keys
        elif o.type != "CURVES":
            todo.append(o)
    move = [o for o in todo if o in sam.moved]
    first, shapes = {o: as_mesh(o) for o in todo}, {o: [] for o in move}
    for f in F if move else ():
        s.frame_set(f)
        for o in move:
            shapes[o].append(points(o))
    grow = [o for o in move if any(len(a) != len(shapes[o][0]) for a in shapes[o])]
    each = {}
    for o in list(grow):
        if sum(map(len, shapes[o])) * 8 > BUDGET:
            note(f"点数随时间变化且太大，只带入第一帧：{o.name}")
            grow.remove(o)
            shapes.pop(o)
    for f in F if grow else ():  # the number of points changes: one mesh per frame, shown in turn
        s.frame_set(f)
        for o in grow:
            each.setdefault(o, []).append(as_mesh(o))
    s.frame_set(F[0])
    for o in todo:
        a, v = shapes.get(o), sam.vis.get(o.name)
        o.modifiers.clear()
        if o in split:  # the old object stays as the axis with its animation and children
            q = child(o, o.name + "_网格", first[o])
            hollow(o)
        else:
            q = o
            if q.data.shape_keys:
                q.data = q.data.copy()
                q.shape_key_clear()
            q.data = first[o]
        if o in each:
            q.data = bpy.data.meshes.new("rtvp_axis")
            for n, m in enumerate(each[o]):
                p = child(o, f"{o.name}@{F[n]}", m)
                sam.vis[p.name] = [int(j == n and (not v or v[j])) for j in range(len(F))]
                out.append(p)
            say(f"{o.name}：点数随时间变化，{len(F)} 帧各一个网格")
            continue
        out.append(q)
        if a and not all(np.allclose(x, a[0], atol=1e-6) for x in a):
            step = math.ceil(len(a[0]) * 8 * len(a) / BUDGET)
            pick = sorted({*range(0, len(F), step), len(F) - 1})
            if step > 1:
                note(f"形变数据很大，每 {step} 帧取一次：{o.name}")
            keys(q, [F[p] for p in pick], [a[p] for p in pick])
            say(f"{o.name}：{len(pick)} 帧形变")
    for n, (key, m) in enumerate(sam.proto.items()):  # one object per scattered mesh; the module puts it in its places
        q = child(bpy.data.objects[key[0]], f"{key[0]}_散布{n + 1}", m)
        q["places"], sam.density[q.name] = n, sam.density.get(key, 0)
        out.append(q)
        frames = [len(v) for v in sam.places[key].values()]
        if max(frames) > 300 if len(frames) > 1 else sum(len(p.vertices) - 2 for p in m.polygons) * frames[0] > 4e6:  # limits of scene.js
            note(f"散布数量很大，只在实时渲染里显示，路径追踪里看不到：{key[0]}（{max(frames)} 份）")
    for o in split:
        sam.vis.pop(o.name, None)
    same = {}
    for o in out:  # equal meshes become one
        if not o.data.shape_keys and not o.modifiers and o.data.users == 1:
            o.data = same.setdefault(digest(*mesh_bytes(o.data), [m and m.name for m in o.data.materials]), o.data)
    for o in out:  # a rig that is hidden in renders still moves what it holds
        for m in o.modifiers:
            if m.type == "ARMATURE" and m.object:
                m.object.hide_render = False
    for o in everything(s):  # inside instanced collections the exporter does not look at hide_render
        if o.hide_render and o.type in draws:
            if o.children:
                hollow(o)
            else:
                for c in o.users_collection:
                    c.objects.unlink(o)
    return out


FIELDS = {"FLOAT": ("value", 1, "f4"), "INT": ("value", 1, "i4"), "BOOLEAN": ("value", 1, "?"), "FLOAT_VECTOR": ("vector", 3, "f4"),
          "FLOAT2": ("vector", 2, "f4"), "FLOAT_COLOR": ("color", 4, "f4"), "BYTE_COLOR": ("color", 4, "f4"), "INT16_2D": ("value", 2, "i4")}


def get(seq, name, n, t):
    a = np.empty(len(seq) * n, t)
    seq.foreach_get(name, a)
    return a


def mesh_bytes(m):
    """Everything that decides what a mesh looks like, for comparing and for the bake cache."""
    yield get(m.loops, "vertex_index", 1, "i4")
    yield get(m.polygons, "loop_start", 1, "i4")
    for a in m.attributes:
        if a.data_type in FIELDS and not a.name.startswith("."):
            yield a.name.encode()
            yield get(a.data, *FIELDS[a.data_type])


# --------------------------------------------------------------------------------------------- 4 any shader -> one Principled BSDF
BLACK = (0.0, 0.0, 0.0, 1.0)
MATTE = {"Metallic": 0.0, "Transmission Weight": 0.0, "Emission Color": BLACK}
LIFTED = {}


def is_socket(v):
    return isinstance(v, bpy.types.NodeSocket)


def follow(k):
    """The output socket that really feeds an input socket (reroutes and muted nodes skipped), or None."""
    while k is not None and k.is_linked and not k.links[0].is_muted:
        q = k.links[0].from_socket
        if q.node.type == "REROUTE":
            k = q.node.inputs[0]
        elif q.node.mute:
            k = next((x.from_socket for x in q.node.internal_links if x.to_socket == q), None)
        else:
            return q
    return None


def source(k):
    """What an input socket gets: the output socket that feeds it, or its value."""
    q, v = follow(k), getattr(k, "default_value", None)
    return q if q is not None else tuple(v) if hasattr(v, "__len__") else v


def put(t, k, v):
    """Socket or value -> input socket."""
    if is_socket(v):
        t.links.new(v, k)
    elif hasattr(k.default_value, "__len__"):
        n = len(k.default_value)
        k.default_value = ((tuple(v) if hasattr(v, "__len__") else (v,) * 3) + (1.0,) * n)[:n]
    else:
        k.default_value = sum(v[:3]) / 3 if hasattr(v, "__len__") else v


def inputs(b):
    return [k for k in b.inputs if not k.is_unavailable and k.name != "Weight"]


def by_id(sockets, identifier):
    return next((k for k in sockets if k.identifier == identifier), None)


def ending(m):
    return m.node_tree.get_output_node("CYCLES") if m and m.use_nodes else None


def principled(m):
    out = ending(m)
    q = follow(out.inputs["Surface"]) if out else None
    return q.node if q is not None and q.node.type == "BSDF_PRINCIPLED" else None


def volume_only(m):
    out = ending(m)
    return bool(out) and follow(out.inputs["Surface"]) is None and follow(out.inputs["Volume"]) is not None


def upstream(q, path=(), seen=None):
    """Every {key: (node, output socket, groups around it)} that decides an output socket; stops at image textures."""
    seen = {} if seen is None else seen
    if q is None:
        return seen
    n = q.node
    key = (tuple(g.as_pointer() for g in path), n.as_pointer(), q.identifier)
    if n.type == "GROUP_INPUT":
        return upstream(follow(by_id(path[-1].inputs, q.identifier)), path[:-1], seen) if path else seen
    if key not in seen:
        seen[key] = (n, q, path)
        if n.type == "GROUP" and n.node_tree:
            end = next((e for e in n.node_tree.nodes if e.type == "GROUP_OUTPUT" and e.is_active_output), None)
            if end:
                upstream(follow(by_id(end.inputs, q.identifier)), path + (n,), seen)
        elif n.type != "TEX_IMAGE":
            for k in n.inputs:
                upstream(follow(k), path, seen)
    return seen


def uniform(k):
    """Is this input the same all over a surface: arithmetic on numbers, no texture?"""
    return all(n.type in PURE or n.name.startswith(LIVE) for n, _, _ in upstream(follow(k)).values())


def times(t, c, s):
    if not is_socket(c) and not is_socket(s):
        return tuple(x * s for x in c[:3]) + (1.0,)
    if not is_socket(s) and s == 1:
        return c
    n = t.nodes.new("ShaderNodeVectorMath")
    n.operation = "SCALE"
    put(t, n.inputs[0], c)
    put(t, n.inputs["Scale"], s)
    return n.outputs[0]


def lerp(t, f, x, y):
    if not is_socket(x) and not is_socket(y):
        if x == y:
            return x
        if not is_socket(f):
            return tuple(a + (b - a) * f for a, b in zip(x, y)) if hasattr(x, "__len__") else x + (y - x) * f
    col = any(hasattr(v, "__len__") or is_socket(v) and v.type != "VALUE" for v in (x, y))
    n = t.nodes.new("ShaderNodeMix")
    n.data_type = "RGBA" if col else "FLOAT"
    a, b, out = (6, 7, 2) if col else (2, 3, 0)
    for i, v in ((0, f), (a, x), (b, y)):
        put(t, n.inputs[i], v)
    return n.outputs[out]


def mixed(t, f, a, b):
    if not is_socket(f) and not 0 < f < 1:
        return b if f >= 1 else a
    if is_socket(f) and any(n.type in ("FRESNEL", "LAYER_WEIGHT") for n, _, _ in upstream(f).values()):
        for x, y in ((a, b), (b, a)):  # Fresnel between a matte and a glossy shader: the old way to write a varnished surface
            if x.get("Metallic") == 0.0 and x.get("Transmission Weight") == 0.0 and y.get("Metallic") == 1.0:
                return {**x, "Roughness": y["Roughness"], "Specular IOR Level": 0.5}
    out = {}
    for k in {**a, **b}:
        x, y = (c.get(k, 1.0 if k == "Alpha" else None) for c in (a, b))
        out[k] = y if x is None else x if y is None or k in ("Normal", "Coat Normal", "Tangent") else lerp(t, f, x, y)
    return out


def shade(t, q):
    """A shader output -> {Principled input: value or socket}; an input that is missing there has no say in a mix."""
    if q is None:
        return {}
    n, T = q.node, q.node.type

    def v(name):
        return source(n.inputs[name])

    def sub(i):
        return shade(t, follow(n.inputs[i]))
    bump = {"Normal": follow(n.inputs["Normal"])} if "Normal" in n.inputs and follow(n.inputs["Normal"]) is not None else {}
    if T == "BSDF_PRINCIPLED":
        c = {k.name: source(k) for k in inputs(n) if k.name not in ("Normal", "Coat Normal", "Tangent") or follow(k) is not None}
        c["Emission Color"] = times(t, c["Emission Color"], c.pop("Emission Strength"))
        return c
    if T == "MIX_SHADER":
        return mixed(t, v(0), sub(1), sub(2))
    if T == "ADD_SHADER":
        a, b = sub(0), sub(1)
        for x, y in ((a, b), (b, a)):  # light on top of a surface
            if y.get("Base Color") == BLACK and "Roughness" not in y:
                if "Base Color" in x:
                    return {**x, "Emission Color": lerp(t, 0.5, times(t, x["Emission Color"], 2.0), times(t, y["Emission Color"], 2.0))}
                return {**y, "Alpha": 0.5}  # shortcut: added light on a transparent sheet is drawn half transparent, glTF has no additive blending
        return mixed(t, 0.5, a, b)
    if T == "GROUP" and n.node_tree:
        g, key = n.node_tree, (n.node_tree.name, q.identifier)
        if key not in LIFTED:  # the shader sits inside a group: lead its inputs out as extra outputs of the group
            end, d = next(e for e in g.nodes if e.type == "GROUP_OUTPUT" and e.is_active_output), {}
            for k, x in shade(g, follow(by_id(end.inputs, q.identifier))).items():
                if is_socket(x) and x.node.type == "GROUP_INPUT":
                    d[k] = ("in", x.identifier)
                elif is_socket(x):
                    kind = {"VALUE": "NodeSocketFloat", "VECTOR": "NodeSocketVector"}.get(x.type, "NodeSocketColor")
                    s = g.interface.new_socket("rtvp " + k, in_out="OUTPUT", socket_type=kind)
                    g.links.new(x, by_id(end.inputs, s.identifier))
                    d[k] = ("out", s.identifier)
                else:
                    d[k] = ("is", x)
            LIFTED[key] = d
        c = {k: source(by_id(n.inputs, i)) if w == "in" else by_id(n.outputs, i) if w == "out" else i for k, (w, i) in LIFTED[key].items()}
        return {k: x for k, x in c.items() if k not in ("Normal", "Coat Normal", "Tangent") or is_socket(x)}
    if T in ("BSDF_DIFFUSE", "BSDF_TRANSLUCENT", "SUBSURFACE_SCATTERING", "BSDF_TOON", "BSDF_SHEEN", "BSDF_VELVET"):
        return {**MATTE, "Base Color": v("Color"), "Roughness": 1.0, "Specular IOR Level": 0.0, **bump}
    if T in ("BSDF_GLOSSY", "BSDF_ANISOTROPIC", "BSDF_METALLIC"):
        return {**MATTE, "Metallic": 1.0, "Base Color": v("Color" if "Color" in n.inputs else "Base Color"), "Roughness": v("Roughness"), **bump}
    if T in ("BSDF_GLASS", "BSDF_REFRACTION"):
        return {**MATTE, "Transmission Weight": 1.0, "Base Color": v("Color"), "Roughness": v("Roughness"), "IOR": v("IOR"), **bump}
    if T in ("BSDF_HAIR", "BSDF_HAIR_PRINCIPLED"):
        return {**MATTE, "Base Color": v("Color"), "Roughness": v("Roughness") if "Roughness" in n.inputs else 0.5}
    if T in ("BSDF_TRANSPARENT", "HOLDOUT"):
        return {"Alpha": 0.0}
    if T in ("EMISSION", "BACKGROUND"):
        return {"Base Color": BLACK, "Metallic": 0.0, "Transmission Weight": 0.0, "Specular IOR Level": 0.0, "Emission Color": times(t, v("Color"), v("Strength"))}
    note(f"不认识的着色器 {T}，按灰色处理")
    return {**MATTE, "Base Color": (0.5, 0.5, 0.5, 1.0), "Roughness": 0.5}


def normalise(m):
    """Every node material ends in one Principled BSDF; view tricks are folded to what the camera sees. -> its Principled"""
    t, out = m.node_tree, ending(m)
    if not out:
        return None
    for tree in [t, *{n.node_tree for n, _, _ in upstream(follow(out.inputs["Surface"])).values() if n.type == "GROUP" and n.node_tree}]:
        for n in [n for n in tree.nodes if n.type == "LIGHT_PATH"]:
            for k in n.outputs:
                unplug(tree, k, 1.0 if k.name == "Is Camera Ray" else 0.0)
    if follow(out.inputs["Volume"]) is not None:
        note(f"材质里的体积部分未带入：{m.name}")
    if m.displacement_method != "BUMP" and follow(out.inputs["Displacement"]) is not None:
        note(f"真实置换按凹凸处理：{m.name}")
        m.displacement_method = "BUMP"
    b = principled(m)
    if not b:
        q = follow(out.inputs["Surface"])
        c = {"Base Color": BLACK, "Emission Strength": 1.0, **shade(t, q)}
        if q is not None and q.node.type == "EMISSION":  # its strength may be animated on its own
            c["Emission Color"], c["Emission Strength"] = source(q.node.inputs["Color"]), source(q.node.inputs["Strength"])
        b = t.nodes.new("ShaderNodeBsdfPrincipled")
        for k, v in c.items():
            put(t, b.inputs[k], v)
        t.links.new(b.outputs[0], out.inputs["Surface"])
    if not uniform(b.inputs["Emission Strength"]):
        put(t, b.inputs["Emission Color"], times(t, source(b.inputs["Emission Color"]), source(b.inputs["Emission Strength"])))
        for l in list(b.inputs["Emission Strength"].links):
            t.links.remove(l)
        b.inputs["Emission Strength"].default_value = 1.0
    b["rtvp_main"] = 1
    if b.inputs["Subsurface Weight"].default_value > 0 or follow(b.inputs["Subsurface Weight"]) is not None:
        note(f"次表面散射按普通漫反射处理：{m.name}")
    return b


def brighten(m, b, f):
    """More emission: in the material and in its animation."""
    b.inputs["Emission Strength"].default_value *= f
    if "emissiveIntensity" in MATS.get(m.name, ()):
        MATS[m.name]["emissiveIntensity"] = [round(x * f, 5) for x in MATS[m.name]["emissiveIntensity"]]


def brightness(m):
    """glTF wants emission colours up to 1 and the rest as strength; an animated colour carries its strength itself."""
    b, live = principled(m), MATS.get(m.name, {})
    c, s = b.inputs["Emission Color"], b.inputs["Emission Strength"]
    if "emissive" in live and "emissiveIntensity" not in live:
        live["emissive"], live["emissiveIntensity"] = [r5(x * s.default_value for x in v) for v in live["emissive"]], [1.0]
    elif follow(c) is None and max(c.default_value[:3]) > 1:
        top = max(c.default_value[:3])
        c.default_value = [x / top for x in c.default_value[:3]] + [1]
        brighten(m, b, top)


# --------------------------------------------------------------------------------------------- 5 what nodes compute -> pictures
PURE = {"VALUE", "RGB", "MATH", "VECT_MATH", "MIX", "MIX_RGB", "VALTORGB", "CURVE_RGB", "CURVE_FLOAT", "CURVE_VEC", "HUE_SAT", "BRIGHTCONTRAST", "GAMMA",
        "INVERT", "SEPARATE_COLOR", "COMBINE_COLOR", "SEPRGB", "COMBRGB", "SEPHSV", "COMBHSV", "SEPXYZ", "COMBXYZ", "MAP_RANGE", "CLAMP", "RGBTOBW",
        "BLACKBODY", "WAVELENGTH", "GROUP", "NORMAL_MAP", "BUMP", "DISPLACEMENT", "FRESNEL", "LAYER_WEIGHT"}  # nodes that do not ask where they are
PICTURED = ("Roughness", "Metallic", "Alpha", "Transmission Weight", "Coat Weight", "Coat Roughness", "Specular IOR Level", "Sheen Roughness")
COLOURED = ("Base Color", "Emission Color", "Specular Tint", "Sheen Tint")


def plain_uv(n):
    """Does this image texture lie on the mesh's UVs the way glTF can say it?"""
    k = n.inputs["Vector"]
    if not k.is_linked:
        return True
    q = follow(k)
    while q is not None and q.node.type == "MAPPING":
        m = q.node
        if any(follow(i) is not None for i in list(m.inputs)[1:]) or max(abs(x) for x in m.inputs["Rotation"].default_value[:2]) > 1e-6:
            return False
        q = follow(m.inputs[0])
    return q is not None and (q.node.type == "UVMAP" and not q.node.from_instancer or q.node.type == "TEX_COORD" and q.name == "UV")


def still_image(n):
    return n.image and not n.name.startswith(LIVE) and n.projection == "FLAT" and n.extension != "CLIP" and n.image.source in ("FILE", "GENERATED")


def native(k):
    """Can the exporter carry this linked input as it is: an image on plain UVs, a colour attribute?"""
    q, name = follow(k), k.name
    if q is None:
        return False
    if name in ("Normal", "Coat Normal"):
        n = q.node
        if n.type != "NORMAL_MAP" or n.space != "TANGENT" or follow(n.inputs["Strength"]) is not None:
            return False
        q = follow(n.inputs["Color"])
    elif name == "Base Color" and q.node.type == "VERTEX_COLOR":
        return True
    elif name not in COLOURED and q is not None and q.node.type == "SEPARATE_COLOR" and q.node.mode == "RGB":
        q = follow(q.node.inputs[0])
    if q is None or q.node.type != "TEX_IMAGE" or not still_image(q.node) or not plain_uv(q.node):
        return False
    if q.name == "Alpha":
        return name == "Alpha"
    cs = q.node.image.colorspace_settings
    return cs.name == "sRGB" if name in COLOURED else cs.is_data


def card_job(nodes):
    """Image textures in one UV space plus arithmetic can be baked once, in that space, at the images' own size. -> (image nodes, vector source)"""
    im = [n for n, _, path in nodes if n.type == "TEX_IMAGE"]
    if any(n.type not in PURE and n.type != "TEX_IMAGE" for n, _, _ in nodes) or not all(still_image(n) and plain_uv(n) for n in im):
        return None
    ways = {follow(n.inputs["Vector"]) for n in im}
    if len(ways) > 1 or ways and ways != {None} and any(path for n, _, path in nodes if n.type == "TEX_IMAGE"):
        return None
    return im, next(iter(ways), None)


def plain(v):
    """A property's value as something that prints the same in every session."""
    if isinstance(v, bpy.types.NodeTree):
        return dump(v)
    if isinstance(v, bpy.types.Image):
        f = bpy.path.abspath(v.filepath)
        return (v.name, tuple(v.size), v.colorspace_settings.name, v.alpha_mode, digest(v.packed_file.data) if v.packed_file else
                (os.path.getsize(f), os.stat(f).st_mtime_ns) if os.path.isfile(f) else digest(texels(v)))
    if isinstance(v, bpy.types.Object):
        return v.name, [r5(x) for x in v.matrix_world]
    if isinstance(v, bpy.types.ColorRamp):
        return v.color_mode, v.interpolation, v.hue_interpolation, [(round(e.position, 6), r5(e.color)) for e in v.elements]
    if isinstance(v, bpy.types.CurveMapping):
        return v.use_clip, v.extend, [[(r5(p.location), p.handle_type) for p in c.points] for c in v.curves]
    if isinstance(v, bpy.types.bpy_struct):
        return getattr(v, "name", None)
    return r5(v) if hasattr(v, "__len__") and not isinstance(v, (str, set)) and all(isinstance(x, (int, float)) for x in v) else repr(v)


def dump(t):
    """Everything that decides what a node tree computes."""
    skip = {"name", "label", "location", "location_absolute", "width", "height", "dimensions", "select", "show_options", "show_preview", "show_texture",
            "hide", "color", "use_custom_color", "parent", "color_tag", "is_active_output", "warning_propagation"}
    return [(n.name, n.type, [(p.identifier, plain(getattr(n, p.identifier))) for p in n.bl_rna.properties
                              if p.identifier not in skip and not p.identifier.startswith("bl_") and p.type != "COLLECTION"],
             [plain(k.default_value) for k in [*n.inputs, *n.outputs] if hasattr(k, "default_value")]) for n in t.nodes] + sorted(
        (l.from_node.name, l.from_socket.identifier, l.to_node.name, l.to_socket.identifier, l.is_muted) for l in t.links)


def places_matter(m):
    """Does the look of this material depend on where or which object it is on?"""
    b, out = principled(m), ending(m)
    seen = {}
    for k in [*inputs(b), out.inputs["Displacement"]]:
        upstream(follow(k), (), seen)
    return any(n.type in ("OBJECT_INFO", "VECT_TRANSFORM", "CAMERA") or n.type == "ATTRIBUTE" and n.attribute_type != "GEOMETRY" or
               n.type == "NEW_GEOMETRY" and q.name in ("Position", "Normal", "True Normal", "Incoming", "Tangent") or
               n.type == "TEX_COORD" and (n.object or q.name in ("Camera", "Window", "Reflection")) for n, q, _ in seen.values())


def srgb(a):
    return np.where(a <= 0.0031308, a * 12.92, 1.055 * np.maximum(a, 1e-9) ** (1 / 2.4) - 0.055)


def graphics_card():
    """Switch Cycles to the graphics card's fastest interface. -> is there one?"""
    try:
        p = bpy.context.preferences.addons["cycles"].preferences
    except KeyError:
        return False
    for kind in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
        try:
            p.compute_device_type = kind
            p.get_devices()
        except (TypeError, RuntimeError):  # not in this build of Blender
            continue
        for d in p.devices:
            d.use = d.type == kind
        if any(d.use for d in p.devices):
            return True
    return False


class Oven:
    """Bakes in an otherwise empty scene: only the object at hand, no lights. Heavy parts on the graphics card if there is one, the others on the
    processor: every bake on the card costs almost half a second before it starts."""

    def __init__(self, folder):
        self.known, self.card_ready = {}, False if os.environ.get("RTVP_BAKE_CLAIMS") else graphics_card()
        self.dir, self.used, self.most, self.coarse = os.path.join(folder, "bake"), set(), MAX_PX, []
        os.makedirs(self.dir, exist_ok=True)
        s = self.s = bpy.data.scenes.new("rtvp_bake")
        s.render.engine, s.cycles.device, s.cycles.samples, s.cycles.use_denoising, s.cycles.use_adaptive_sampling = "CYCLES", "CPU", 4, False, False
        me = bpy.data.meshes.new("rtvp_card")
        me.from_pydata([(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [], [(0, 1, 2, 3)])
        me.materials.append(None)
        me.uv_layers.new(name="rtvp").data.foreach_set("uv", (0, 0, 1, 0, 1, 1, 0, 1))
        self.card = bpy.data.objects.new("rtvp_card", me)
        self.hand = bpy.data.objects.new("rtvp_unwrap", me)
        self.blank = bpy.data.materials.new("rtvp_blank")

    def run(self, o, kind, px, vertices=False):
        try:
            self.bake(o, kind, px, vertices)
        except RuntimeError as e:  # the card is full or its driver fails
            if self.s.cycles.device == "CPU":
                raise
            say(f"显卡烘焙失败，改用处理器：{str(e).strip()[:120]}")
            self.s.cycles.device, self.card_ready = "CPU", False
            self.bake(o, kind, px, vertices)

    def bake(self, o, kind, px, vertices):
        s = self.s
        s.collection.objects.link(o)
        try:
            with bpy.context.temp_override(scene=s, view_layer=s.view_layers[0], active_object=o, object=o, selected_objects=[o], selected_editable_objects=[o]):
                bpy.ops.object.bake(type=kind, margin=max(2, px // 128), margin_type="EXTEND", target="VERTEX_COLORS" if vertices else "IMAGE_TEXTURES",
                                    normal_space="OBJECT" if vertices else "TANGENT", save_mode="INTERNAL", use_clear=True, use_selected_to_active=False)
        finally:
            s.collection.objects.unlink(o)

    def shot(self, o, mats, values, w, h):
        """Bake one picture: `values` per material (shown as light), or None for the surface normal. -> rgba floats, linear"""
        im = bpy.data.images.new("rtvp_shot", w, h, alpha=True, float_buffer=True, is_data=True)
        for m, v in zip(mats, values or [None] * len(mats)):
            t = m.node_tree
            n = t.nodes.get("rtvp_target") or t.nodes.new("ShaderNodeTexImage")
            n.name, n.image, t.nodes.active = "rtvp_target", im, n
            glow(m, v)
        self.run(o, "EMIT" if values else "NORMAL", max(w, h))
        a = texels(im)
        bpy.data.images.remove(im)
        return a

    def save(self, a, w, h, name, data):
        """rgba floats -> an 8-bit PNG in bake/ (named .bake: the studio lists every .png as an asset), empty texels get the mean colour."""
        a = a.copy()
        hole = a[:, 3] < 0.5
        a[hole, :3] = a[~hole, :3].mean(0) if (~hole).any() else 0
        a[:, :3], a[:, 3] = np.clip(a[:, :3] if data else srgb(np.maximum(a[:, :3], 0)), 0, 1), 1
        im = bpy.data.images.new("rtvp_save", w, h, alpha=False, is_data=data)
        im.pixels.foreach_set(a.ravel())
        im.filepath_raw, im.file_format = os.path.join(self.dir, f"part{os.getpid()}"), "PNG"
        im.save()
        bpy.data.images.remove(im)
        os.replace(os.path.join(self.dir, f"part{os.getpid()}"), os.path.join(self.dir, name))  # stopped halfway, nothing broken stays in the cache
        self.used.add(name)
        return name

    def load(self, name, data):
        im = bpy.data.images.load(os.path.join(self.dir, name), check_existing=True)
        im.colorspace_settings.name = "Non-Color" if data else "sRGB"
        self.used.add(name)
        return im


def glow(m, v):
    """The material shows this value as light (None: its own surface again)."""
    t, out = m.node_tree, ending(m)
    b = next(n for n in t.nodes if n.type == "BSDF_PRINCIPLED" and n.get("rtvp_main"))
    if v is None:
        t.links.new(b.outputs[0], out.inputs["Surface"])
        return
    e = t.nodes.get("rtvp_glow") or t.nodes.new("ShaderNodeEmission")
    e.name = "rtvp_glow"
    for l in list(e.inputs["Color"].links):
        t.links.remove(l)
    if isinstance(v, list):  # three numbers in one picture
        c = t.nodes.new("ShaderNodeCombineColor")
        for k, x in zip(c.inputs, v):
            put(t, k, x)
        v = c.outputs[0]
    put(t, e.inputs["Color"], v)
    t.links.new(e.outputs[0], out.inputs["Surface"])


def even(a, tol=1.5 / 255):
    """One colour all over? -> its mean, else None"""
    a = a[a[:, 3] > 0.5, :3] if a.shape[1] == 4 else a
    return a.mean(0) if not len(a) or np.ptp(a, 0).max() < tol * max(1.0, float(np.abs(a).max())) else None


def picture(t, b, name, im, vector, uv):
    """Hang an image on an input of the Principled BSDF."""
    n = t.nodes.new("ShaderNodeTexImage")
    n.image = im
    if vector is not None:
        t.links.new(vector, n.inputs["Vector"])
    elif uv:
        u = t.nodes.new("ShaderNodeUVMap")
        u.uv_map = uv
        t.links.new(u.outputs[0], n.inputs["Vector"])
    if name == "Normal":
        k = t.nodes.new("ShaderNodeNormalMap")
        k.uv_map = uv
        t.links.new(n.outputs[0], k.inputs["Color"])
        t.links.new(k.outputs[0], b.inputs["Normal"])
    else:
        t.links.new(n.outputs[0], b.inputs[name])
    return n


def on_card(oven, m, k, nodes, job, metres):
    """Bake one input in the images' own UV space (or down to one value); tiling, resolution and sharing stay."""
    ims, vector = job
    name, t, b = k.name, m.node_tree, principled(m)
    w, h = (min(8192, max(n.image.size[i] for n in ims)) if ims else 2 for i in (0, 1))
    normal, data = name == "Normal", name not in COLOURED
    chain = vector
    while chain is not None and chain.node.type == "MAPPING":
        chain = follow(chain.node.inputs[0])
    uv = chain.node.uv_map if chain is not None and chain.node.type == "UVMAP" else ""
    file = f"{digest(dump(t), name, w, h, round(metres, 3) if normal else 0)}_{'normal' if normal else 'map'}.bake"
    if ims and os.path.isfile(os.path.join(oven.dir, file)) and name != "Emission Color":
        im = oven.load(file, data)
    else:
        q, me = m.copy(), oven.card.data
        for n, _, path in nodes:
            if n.type == "TEX_IMAGE" and not path:
                for l in list(q.node_tree.nodes[n.name].inputs["Vector"].links):
                    q.node_tree.links.remove(l)
        while me.uv_layers:
            me.uv_layers.remove(me.uv_layers[0])
        for layer in ["rtvp"] + sorted({n.uv_map for n, _, _ in nodes if n.type == "NORMAL_MAP" and n.uv_map}):
            me.uv_layers.new(name=layer).data.foreach_set("uv", (0, 0, 1, 0, 1, 1, 0, 1))
        me.uv_layers.active_index, me.uv_layers[0].active_render = 0, True
        me.vertices.foreach_set("co", (0, 0, 0, metres, 0, 0, metres, metres, 0, 0, metres, 0))
        me.update()
        me.materials[0] = q
        a = oven.shot(oven.card, [q], None if normal else [source(principled(q).inputs[name])], w, h)
        me.materials[0] = None
        bpy.data.materials.remove(q)
        flat = even(a)
        for l in list(k.links):
            t.links.remove(l)
        if flat is not None:
            if normal:
                return
            put(t, k, tuple(float(x) for x in flat) + (1.0,) if not data else float(flat.mean()))
            return
        if name == "Emission Color":
            top = max(1.0, float(a[:, :3].max()))
            a[:, :3] /= top
            brighten(m, b, top)
        im = oven.load(oven.save(a, w, h, file, data), data)
    picture(t, b, name, im, vector, uv)
    say(f"材质 {m.name}：{name} 烘成 {w}×{h}")


def moving(oven, m, b, n):
    """What is animated in the nodes: its n frames for inputs that are the same all over the surface, the first frame for the others."""
    t, me, live = m.node_tree, oven.card.data, {}
    for k in inputs(b):
        here = {q.name: q for q, _, _ in upstream(follow(k)).values() if q.name.startswith(LIVE)}
        live.update(here)
        if here and k.name in THREE and uniform(k):
            q = m.copy()
            me.materials[0] = q
            a = oven.shot(oven.card, [q], [source(principled(q).inputs[k.name])], n, 1)[:, :3]
            me.materials[0] = None
            bpy.data.materials.remove(q)
            v = [r5(x) for x in a] if k.name in COLOURED else [round(float(x), 5) for x in a.mean(1)]
            MATS.setdefault(m.name, {})[THREE[k.name]] = v
            for l in list(k.links):
                t.links.remove(l)
            put(t, k, 1.0 if k.name == "Emission Strength" else tuple(v[0]) if k.name in COLOURED else v[0])
        elif here:
            note(f"贴图、程序纹理里的动画只带入第一帧：材质 {m.name}")
    for q in live.values():
        a = texels(q.image)
        a[:] = a[0]
        q.image.pixels.foreach_set(a.ravel())


def groups_of(X, k=6, tol=0.03):
    """Few kinds of (roughness, metal, ...) for many faces: farthest-point start, then k-means. -> label per face, centres"""
    some = X[np.random.default_rng(0).choice(len(X), min(len(X), 50000), replace=False)]
    cen = some.mean(0)[None]
    while len(cen) < k + 1:
        d = ((some[:, None] - cen[None]) ** 2).sum(2).min(1)
        if d.max() < tol * tol:
            break
        cen = np.vstack([cen, some[d.argmax()]])
    cen = cen[1:] if len(cen) > 1 else cen
    near = lambda Y: np.concatenate([((Y[i:i + 200000, None] - cen[None]) ** 2).sum(2).argmin(1) for i in range(0, len(Y), 200000)])  # noqa: E731
    for _ in range(12):
        lab = near(some)
        cen = np.array([some[lab == j].mean(0) if (lab == j).any() else cen[j] for j in range(len(cen))])
    return near(X), cen


def unwrap(oven, me, face, px):
    """A UV layer of its own for the baked faces."""
    if len(me.uv_layers) > 7:
        me.uv_layers.remove(me.uv_layers[-1])
    me.uv_layers.active = me.uv_layers.get("RTVP") or me.uv_layers.new(name="RTVP", do_init=False)
    s, vl, u = bpy.context.scene, bpy.context.view_layer, oven.hand
    u.data = me
    s.collection.objects.link(u)
    for q in vl.objects:
        if q.select_get():
            q.select_set(False)
    vl.objects.active = u
    u.select_set(True)
    s.tool_settings.mesh_select_mode = (False, False, True)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.reveal(select=False)
    bpy.ops.mesh.select_all(action="SELECT" if face.all() else "DESELECT")
    if not face.all():
        bm = bmesh.from_edit_mesh(me)
        for f, y in zip(bm.faces, face):
            f.select_set(bool(y))
        bmesh.update_edit_mesh(me)
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=3 / px, area_weight=0.0)
    bpy.ops.object.mode_set(mode="OBJECT")
    s.collection.objects.unlink(u)
    u.data = oven.card.data


def extent(o, slots, density):
    """-> faces with these materials, texture size that is as sharp as the picture where the camera comes closest, colours per vertex instead?"""
    me = o.data
    face = np.isin(get(me.polygons, "material_index", 1, "i4"), slots)
    n, grown = int(face.sum()), abs(o.matrix_world.to_3x3().determinant()) ** (2 / 3)
    side = math.sqrt(float(get(me.polygons, "area", 1, "f4")[face].sum()) * grown) * density / 0.75  # islands fill about 3/4
    return face, side if density else 1024, n > DENSE or n > 20000 and n > side * side * 0.28 > 0


def fits(side, most):
    return int(min(most, max(64, 2 ** math.ceil(math.log2(max(side, 1))))))


def price(n, px, vertices):
    """About how many seconds a part takes on the processor, on the graphics card (measured: 32 threads, RTX 4090): only decides who bakes what."""
    return (n * 13.5e-6, 0.9 + n * 4.2e-6) if vertices else (px * px * 7.5e-7 + n * 5e-5, 0.9 + px * px * 5.6e-7 + n * 1.2e-5)


def helpers():
    """How many more Blenders fit: each needs about the memory this one has now, and some to work with."""
    try:
        with open("/proc/meminfo") as f:
            free = next(int(x.split()[1]) * 1024 for x in f if x.startswith("MemAvailable"))
        with open("/proc/self/statm") as f:
            mine = int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, StopIteration):
        return 1  # shortcut: only Linux is asked for its memory, elsewhere one helper is assumed to fit
    return min(2, (os.cpu_count() or 1) // 8, int(free * 0.6 / (mine * 1.5)))


def ahead(oven, jobs):
    """Fill the cache with every part before the parts are used. When there is much to do, more Blenders help: this one starts with the parts
    that gain most from the graphics card (without a card: the heaviest), the helpers, always on the processor, from the other end, until they meet.
    What a helper leaves undone, on_object bakes later."""
    room, parent = os.environ.get("RTVP_BAKE_CLAIMS"), os.getppid()

    def work(room, order):
        mine = 0
        for i in order:
            if os.getppid() != parent:  # whoever started this one is gone: the import was stopped
                break
            try:
                os.close(os.open(os.path.join(room, str(i)), os.O_CREAT | os.O_EXCL))
            except FileExistsError:
                continue
            except FileNotFoundError:
                break
            on_object(oven, *jobs[i], only=True)
            mine += 1
        return mine
    if room:
        with open(os.path.join(room, "order"), encoding="utf-8") as f:
            work(room, json.load(f)[::-1])
        sys.stdout.flush()
        os._exit(0)  # nothing else to do here, and no scene to tidy up
    cost = {}
    for i, j in enumerate(jobs):
        key, face, _, px, vertices = recipe(oven, *j)
        if not os.path.isfile(os.path.join(oven.dir, key + ".npz")):
            cost[i] = price(int(face.sum()), px, vertices)
    if sum(c for c, _ in cost.values()) < 30:  # a helper needs about ten seconds before it can start
        return
    count = helpers()
    order = sorted(cost, key=lambda i: cost[i][0] / (cost[i][1] if oven.card_ready else 1), reverse=True)
    cmd = [bpy.app.binary_path, *sys.argv[1:]] if bpy.app.binary_path else sys.orig_argv
    with tempfile.TemporaryDirectory(prefix="rtvp_bake_") as room:
        with open(os.path.join(room, "order"), "w", encoding="utf-8") as f:
            json.dump(order, f)
        others = [subprocess.Popen(cmd, env={**os.environ, "RTVP_BAKE_CLAIMS": room}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL) for _ in range(count)]
        try:
            mine = work(room, order)
            for p in others:
                p.wait(600)
        except subprocess.TimeoutExpired:
            pass
        finally:
            for p in others:
                if p.poll() is None:
                    p.kill()
                    p.wait()
    say(f"烘焙完成：{'显卡' if oven.card_ready else '处理器'} {mine} 个，同时处理器帮手 {len(order) - mine} 个")


def recipe(oven, o, slots, density):
    """-> cache key, faces, texture size it should have and gets, colours per vertex instead?"""
    face, side, vertices = extent(o, slots, density)
    px, at = fits(side, oven.most), (o.name, tuple(slots))
    if at not in oven.known:
        olds = [o.data.materials[k] for k in slots]
        oven.known[at] = digest(*mesh_bytes(o.data), [dump(m.node_tree) for m in olds], list(slots), 0 if vertices else px, 3,
                                [r5(x) for x in o.matrix_world] if any(places_matter(m) for m in olds) else 0)
    return oven.known[at], face, side, px, vertices


def on_object(oven, o, slots, density, only=False):
    """Everything these material slots compute from the object itself -> one set of pictures, or colours of the vertices on dense meshes.
    only: bake them into the cache, change nothing."""
    me = o.data
    olds = [me.materials[k] for k in slots]
    B = [principled(m) for m in olds]
    index = get(me.polygons, "material_index", 1, "i4")
    face, side, vertices = extent(o, slots, density)
    n = int(face.sum())
    if not n:
        return
    alone = [k for k in slots if MATS.get(me.materials[k].name)] if len(slots) > 1 and not vertices else []
    if alone:  # an animated material keeps its own values, it cannot share pictures with others
        for part in [[k] for k in alone] + [[k for k in slots if k not in alone]]:
            if part and not only:  # each of these changes what the next one is known by
                on_object(oven, o, part, density)
        return
    key, face, side, px, vertices = recipe(oven, o, slots, density)
    if not only and not vertices and side > px * 1.5:
        oven.coarse.append(o.name)

    def vary(name):
        v = [source(b.inputs[name]) for b in B]
        return any(is_socket(x) for x in v) or len({repr(x) for x in v}) > 1
    colours, numbers = [k for k in COLOURED if vary(k)], [k for k in PICTURED if vary(k)]
    if vary("Emission Strength") and "Emission Color" not in colours:
        colours.append("Emission Color")
    bumpy = any(follow(b.inputs["Normal"]) is not None or follow(ending(m).inputs["Displacement"]) is not None for b, m in zip(B, olds))
    file = os.path.join(oven.dir, key + ".npz")
    if not os.path.isfile(file):
        oven.s.cycles.device = "GPU" if oven.card_ready and np.diff(price(n, px, vertices)) < 0 else "CPU"
        R, info = {}, dict(pics={}, flat={}, glow=1.0)
        tmp = [m.copy() for m in olds]
        mods = [m for m in o.modifiers if m.show_render]
        keep = list(me.materials)
        for m in mods:
            m.show_render = m.show_viewport = False
        for k in range(len(me.materials)):
            me.materials[k] = tmp[slots.index(k)] if k in slots else oven.blank
        P = [principled(q) for q in tmp]
        light = [times(q.node_tree, source(p.inputs["Emission Color"]), source(p.inputs["Emission Strength"])) for q, p in zip(tmp, P)]
        work = [([c], [light[i] if c == "Emission Color" else source(p.inputs[c]) for i, p in enumerate(P)]) for c in colours]
        chunk = [[None, "Roughness", "Metallic"]] if {"Roughness", "Metallic"} & set(numbers) else []  # the order glTF wants
        rest = [k for k in numbers if k not in ("Roughness", "Metallic")]
        chunk += [(rest[i:i + 3] + [None] * 3)[:3] for i in range(0, len(rest), 3)]
        work += [(c, [[source(p.inputs[k]) if k else 1.0 for k in c] for p in P]) for c in chunk]
        try:
            if vertices:
                at = me.color_attributes.new("RTVP", "FLOAT_COLOR", "CORNER" if len(me.materials) > 1 else "POINT")
                me.color_attributes.active_color = at
            else:
                unwrap(oven, me, face, px)
                R["uv"] = get(me.uv_layers["RTVP"].data, "uv", 2, "f4").reshape(-1, 2)
            for names, values in work + ([(["Normal"], None)] if bumpy else []):
                if vertices:
                    for q, v in zip(tmp, values or [None] * len(tmp)):
                        glow(q, v)
                    oven.run(o, "EMIT" if values else "NORMAL", 0, True)
                    a = get(me.color_attributes["RTVP"].data, "color", 4, "f4").reshape(-1, 4)
                    R["+".join(k or "" for k in names)] = a[:, :3].astype("f2" if names[0] != "Normal" else "f4")
                    continue
                a = oven.shot(o, tmp, values, px, px)
                flat = even(a)
                if flat is not None and names != ["Normal"]:
                    for k, x in zip(names, flat if len(names) > 1 else [flat]):
                        if k:
                            info["flat"][k] = [float(y) for y in x] if hasattr(x, "__len__") else float(x)
                elif flat is None:
                    if names == ["Emission Color"]:
                        info["glow"] = max(1.0, float(a[:, :3].max()))
                        a[:, :3] /= info["glow"]
                    info["pics"]["+".join(k or "" for k in names)] = oven.save(a, px, px, f"{key}_{len(info['pics'])}.bake", names[0] not in COLOURED)
        finally:
            for k, m in enumerate(keep):
                me.materials[k] = m
            for m in mods:
                m.show_render = m.show_viewport = True
            for m in tmp:
                bpy.data.materials.remove(m)
        if vertices:
            me.color_attributes.remove(me.color_attributes["RTVP"])
        part = os.path.join(oven.dir, f"part{os.getpid()}.npz")
        np.savez(part, info=json.dumps(info), **R)
        os.replace(part, file)
        say(f"{o.name}：{len(slots)} 个材质、{n} 面 → {'顶点色' if vertices else f'{px}×{px} 贴图'}")
    oven.used.add(key + ".npz")
    if only:
        return
    R = np.load(file)
    info = json.loads(str(R["info"]))
    # materials that differ only in what is baked now become one
    fixed = [k.name for k in inputs(B[0]) if k.name not in (*colours, *numbers, "Normal", "Emission Strength") and follow(k) is None]
    kinds, new, baked = {}, index.copy(), {THREE.get(k) for k in colours + numbers}
    for i, k in enumerate(slots):
        kinds.setdefault(repr([(c, plain(source(B[i].inputs[c]))) for c in fixed] + [MATS.get(olds[i].name)]), []).append(k)

    def fresh(k, name):
        """A clean material with the unbaked values of an old one."""
        old = olds[slots.index(k)]
        m = bpy.data.materials.new(f"{old.name}·{name}")
        m.use_nodes, m.use_backface_culling = True, old.use_backface_culling
        b = principled(m)
        for c in fixed:
            put(m.node_tree, b.inputs[c], source(principled(old).inputs[c]))
        MATS[m.name] = {v: a for v, a in MATS.get(old.name, {}).items() if v not in baked}
        put(m.node_tree, b.inputs["Emission Strength"], 1.0 if "Emission Color" in colours else source(principled(old).inputs["Emission Strength"]))
        brighten(m, b, info["glow"])
        for c, x in info["flat"].items():
            put(m.node_tree, b.inputs[c], x)
        me.materials.append(m)
        return m, m.node_tree, b, len(me.materials) - 1
    if vertices:
        start = get(me.polygons, "loop_start", 1, "i4")
        corner = get(me.loops, "vertex_index", 1, "i4")
        point = len(me.materials) == 1
        feats = [(c, i, R[key][:, i]) for key in R.files for i, c in enumerate(key.split("+")) if "+" in key and c]
        if "Emission Color" in R.files:
            feats += [("Emission Color", i, R["Emission Color"][:, i]) for i in range(3)]
        lab, cen = np.zeros(len(index), int), np.zeros((1, 0))
        if feats:
            X = np.stack([np.add.reduceat((x[corner] if point else x).astype("f4"), start) / np.diff(np.append(start, len(corner))) for _, _, x in feats], 1)
            lab, cen = groups_of(X[face] / max(1.0, float(np.abs(X[face]).max())))
            cen, full = cen * max(1.0, float(np.abs(X[face]).max())), np.zeros(len(index), int)
            full[face] = lab
            lab = full
        if "Base Color" in R.files:
            a = np.ones((len(R["Base Color"]), 4), "f4")
            a[:, :3] = np.maximum(R["Base Color"], 0)
            if not point:
                a[~np.repeat(face, np.diff(np.append(start, len(corner))))] = 1
            me.color_attributes.new("RTVP", "BYTE_COLOR", "POINT" if point else "CORNER").data.foreach_set("color", a.ravel())
        for ks in kinds.values():
            for j in range(len(cen)):
                hit = np.isin(index, ks) & (lab == j)
                if hit.any():
                    m, t, b, at = fresh(ks[0], f"{o.name}{j + 1 if len(cen) > 1 else ''}")
                    glows = [0.0, 0.0, 0.0]
                    for (c, i, _), x in zip(feats, cen[j]):
                        if c == "Emission Color":
                            glows[i] = max(0.0, float(x))
                        else:
                            put(t, b.inputs[c], float(np.clip(x, 0, 1)))
                    if "Emission Color" in R.files:
                        top = max(glows + [1e-6])
                        put(t, b.inputs["Emission Color"], [x / top for x in glows] + [1.0])
                        b.inputs["Emission Strength"].default_value = top
                    if "Base Color" in R.files:
                        v = t.nodes.new("ShaderNodeVertexColor")
                        v.layer_name = "RTVP"
                        t.links.new(v.outputs[0], b.inputs["Base Color"])
                    new[hit] = at
        if "Normal" in R.files:
            a = R["Normal"] * 2 - 1
            if not point:
                p = np.zeros((len(me.vertices), 3), "f4")
                np.add.at(p, corner, a)
                a = p
            me.polygons.foreach_set("use_smooth", np.ones(len(index), bool))
            me.normals_split_custom_set_from_vertices(a / np.maximum(np.linalg.norm(a, axis=1, keepdims=True), 1e-9))
    else:
        layer = me.uv_layers.get("RTVP") or me.uv_layers.new(name="RTVP", do_init=False)
        uv, mine = get(layer.data, "uv", 2, "f4").reshape(-1, 2), np.repeat(face, get(me.polygons, "loop_total", 1, "i4"))
        uv[mine] = R["uv"][mine]
        layer.data.foreach_set("uv", uv.ravel())
        for ks in kinds.values():
            m, t, b, at = fresh(ks[0], o.name)
            for names, pic in info["pics"].items():
                names = names.split("+")
                im = oven.load(pic, names[0] not in COLOURED)
                if len(names) == 1:
                    picture(t, b, names[0], im, None, "RTVP")
                else:
                    im = picture(t, b, next(k for k in names if k), im, None, "RTVP")
                    sep = t.nodes.new("ShaderNodeSeparateColor")
                    t.links.new(im.outputs[0], sep.inputs[0])
                    for i, k in enumerate(names):
                        if k:
                            t.links.new(sep.outputs[i], b.inputs[k])
            new[np.isin(index, ks)] = at
    me.polygons.foreach_set("material_index", new)
    me.update()


def materials(s, objs, sam, oven):
    """Leaves only what glTF can say in every material that is drawn."""
    users = {}
    for o in objs:
        for m in o.data.materials:
            if m and m.use_nodes:
                users.setdefault(m, []).append(o)
    here = {}
    for m, by in users.items():
        b = normalise(m)
        if not b:
            continue
        moving(oven, m, b, len(sam.F))
        bump = follow(ending(m).inputs["Displacement"])
        for k in inputs(b):
            q = follow(k)
            if k.name == "Normal" and bump is not None:
                q = bump
            if q is None or k.name in ("Tangent", "Coat Normal") or native(k) and (k.name != "Normal" or bump is None):
                continue
            nodes = list(upstream(q).values()) + (list(upstream(follow(k)).values()) if k.name == "Normal" and bump is not None else [])
            job = card_job(nodes)
            if job and (k.name in PICTURED + COLOURED + ("Normal",) or not job[0]):
                metres = 1.0
                if k.name == "Normal":  # how many metres one UV square covers decides how steep a bump is
                    me = by[0].data
                    if me.uv_layers and len(me.polygons):
                        uv = get(me.uv_layers.active.data, "uv", 2, "f4").reshape(-1, 2)
                        i, c = get(me.polygons, "loop_start", 1, "i4"), get(me.polygons, "loop_total", 1, "i4")
                        x, y = uv[:, 0], uv[:, 1]
                        nxt = np.arange(len(uv)) + 1
                        nxt[i + c - 1] = i
                        au = np.abs(np.add.reduceat(x * y[nxt] - x[nxt] * y, i)).sum() / 2
                        grown = abs(by[0].matrix_world.to_3x3().determinant()) ** (2 / 3)
                        metres = math.sqrt(float(get(me.polygons, "area", 1, "f4").sum()) * grown / max(au, 1e-9))
                on_card(oven, m, k, nodes, job, metres)
                if k.name == "Normal" and bump is not None:
                    for l in list(ending(m).inputs["Displacement"].links):
                        m.node_tree.links.remove(l)
            else:
                here.setdefault(m, []).append(k.name)
    done, jobs = set(), []
    for o in objs:
        slots = [k for k, m in enumerate(o.data.materials) if m in here]
        if not slots:
            continue
        if any(places_matter(o.data.materials[k]) for k in slots) and o.data.users > 1:
            o.data = o.data.copy()
        if o.data in done:
            continue
        done.add(o.data)
        jobs.append((o, slots, max(sam.density.get(q.name, 0) for q in objs if q.data == o.data)))
    sides = [side for _, side, vertices in (extent(*j) for j in jobs) if not vertices]
    while oven.most > 512 and sum(fits(x, oven.most) ** 2 for x in sides) * 16 > TEXTURES:  # 3 pictures x 4 bytes x 4/3 for the smaller copies
        oven.most = oven.most * 3 // 4
    if jobs:
        say(f"{len(jobs)} 个物体的材质需要烘焙，贴图最大 {oven.most} 像素（没变过的直接用上次的）")
        ahead(oven, jobs)
    for j in jobs:
        on_object(oven, *j)
    if oven.coarse:
        note(f"离镜头很近或面积很大，烘焙贴图（最大 {oven.most}）比画面粗：{'、'.join(oven.coarse[:4])}{f' 等 {len(oven.coarse)} 个' * (len(oven.coarse) > 4)}")
    for me in {o.data for o in objs}:  # UV layers and materials nobody uses any more only cost memory
        idx = get(me.polygons, "material_index", 1, "i4")
        live = [me.materials[k] for k in sorted(set(idx.tolist())) if k < len(me.materials)]
        names = set()
        for m in live:
            for n in m.node_tree.nodes if m and m.use_nodes else ():
                if n.type in ("UVMAP", "NORMAL_MAP"):
                    names.add(n.uv_map or "*")
                elif n.type == "TEX_IMAGE" and (follow(n.inputs["Vector"]) is None or follow(n.inputs["Vector"]).node.type != "UVMAP"):
                    names.add("*")
        main = next((u.name for u in me.uv_layers if u.active_render and u.name != "RTVP"), None)
        for u in [u.name for u in me.uv_layers if u.name not in names and not ("*" in names and u.name == main)]:
            me.uv_layers.remove(me.uv_layers[u])
        if main and main in me.uv_layers:
            me.uv_layers[main].active_render = True
    for m in {m for o in objs for m in o.data.materials if m and m.use_nodes and principled(m)}:
        brightness(m)
        cutout(m)
    for f in set(os.listdir(oven.dir)) - oven.used:
        os.remove(os.path.join(oven.dir, f))


def cutout(m):
    """Leaves, fences, lattices: a picture that is either there or not is cut out instead of blended (no sorting errors in the viewport)."""
    k = principled(m).inputs["Alpha"]
    q = follow(k)
    n = q.node if q is not None else None
    if not n or n.type != "TEX_IMAGE" or not n.image or not n.image.has_data and not n.image.size[0]:
        return
    a = texels(n.image)[:, 3 if q.name == "Alpha" and n.image.channels == 4 else 0]
    if ((a > 0.1) & (a < 0.9)).mean() < 0.12:
        c = m.node_tree.nodes.new("ShaderNodeMath")
        c.operation = "GREATER_THAN"
        c.inputs[1].default_value = 0.5
        m.node_tree.links.new(q, c.inputs[0])
        m.node_tree.links.new(c.outputs[0], k)


def clear(m):
    """Share of the light that goes through a material."""
    b = principled(m)
    q = follow(b.inputs["Alpha"]) if b else None
    if q is not None and q.node.type == "MATH":  # cutout()
        q = follow(q.node.inputs[0])
    if q is None:
        solid = b.inputs["Alpha"].default_value if b else 1
    else:
        n, part = q.node, {"Green": 1, "Blue": 2, "Alpha": 3}.get(q.name, 0)
        n = follow(n.inputs[0]).node if n.type == "SEPARATE_COLOR" else n
        solid = float(texels(n.image)[:, min(part, n.image.channels - 1)].mean()) if n.type == "TEX_IMAGE" and n.image else 1
    return max(1 - solid, b.inputs["Transmission Weight"].default_value if b else 0)


def indoors(s, sam, bright):
    """The shots inside something, found with rays from three frames of each through the picture and on to the sky.
    -> per shot None or {cam, outside: objects that stand in the open, frames, points: where to look around, ways: see as_lit()}"""
    rng, F, lets, res = np.random.default_rng(0), sam.F, {}, []
    ball = [Vector(v).normalized() for v in rng.normal(size=(4096, 3))]

    def walk(g, p, d, f, eye):
        """-> share of the light along this ray that comes from the sky, first solid thing on the way: (point, normal, object)"""
        light, first = 1.0, None
        for _ in range(8):
            hit, q, n, i, o, _ = s.ray_cast(g, p, d)
            if not hit:
                return light, first
            v = sam.vis.get(o.name)
            if (o.visible_camera if eye else o.visible_shadow) and not (v and not v[f - F[0]]):
                m = o.data.materials[o.data.polygons[i].material_index] if o.type == "MESH" and i >= 0 and o.data.materials else None
                c = lets[m] if m in lets else lets.setdefault(m, clear(m))
                first = first or c < 0.5 and (q, n if n.dot(d) < 0 else -n, o.name) or None
                light *= c
                if light < 0.02:
                    break
            p = q + d * (1e-4 + 2e-5 * q.length)
        return 0.0, first

    def shine(d):
        """How bright the sky is that way (panorama() looks along +x, its first row is straight down)."""
        return bright[int((math.asin(max(-1, min(1, d.z))) / math.pi + 0.5) * 31.99), int((math.atan2(-d.y, d.x) / math.tau + 0.5) * 63.99)]
    for k, (_, start, name) in enumerate(sam.shots):
        b = min(max(sam.shots[k + 1][1] - 1 if k + 1 < len(sam.shots) else F[-1], F[0]), F[-1])
        a, cam, met = min(max(start, F[0]), b), bpy.data.objects[name], []
        for f in sorted({a, (a + b) // 2, b}):
            s.frame_set(f)
            g, w, fr, flat = dg(), cam.matrix_world.copy(), cam.data.view_frame(scene=s), cam.data.type == "ORTHO"
            for x, y in np.ndindex(32, 18):
                p = w @ fr[2].lerp(fr[1], (x + 0.5) / 32).lerp(fr[3].lerp(fr[0], (x + 0.5) / 32), (y + 0.5) / 18)
                d = w.to_3x3() @ Vector((0, 0, -1)) if flat else p - w.translation
                _, at = walk(g, p if flat else w.translation, d.normalized(), f, True)
                if at:
                    q = at[0] + at[1] * (1e-4 + 2e-5 * at[0].length)
                    rays = [(at[1] + ball[r]).normalized() for r in rng.integers(4096, size=8)]
                    met.append((at[2], sum(walk(g, q, v, f, False)[0] * shine(v) for v in rays), f, (at[0] - w.translation).length, sum(map(shine, rays))))
        # share of the sky's light that gets there: in rooms < 0.03, in the open > 0.24. Few rays say little: 5 average hits more for each
        few, light = 5 * np.mean([(m[1], m[4]) for m in met] or [(0, 0)], 0), {}
        for m in met:
            light[m[0]] = light.get(m[0], few) + (m[1], m[4])
        outside = sorted(n for n, (v, most) in light.items() if v > 0.15 * most + 1e-9)
        if all(np.mean([m[0] in outside for m in met if m[2] == f]) > 0.5 for f in {m[2] for m in met}):
            res.append(None)
            continue
        far, path = np.mean([m[3] for m in met]), np.array([x["position"] for x in sam.cams[name][a - F[0]:b - F[0] + 1]])
        change = sam.motion or sam.moved or sam.vis or MATS or np.ptp(path, 0).max() > far / 10 or any(  # look around several times
            any(x != v[0] for x in v) for v in ([d.get(q) for q in range(a, b + 1)] for d in sam.lamps.values()))
        n, rs = min(8, max(1, 40 // len(sam.shots)), 1 + math.ceil((b - a) * s.render.fps_base / s.render.fps / 2)) if change else 1, s.render
        r = dict(cam=cam, outside=outside, frames=[round(a + (b - a) * t / (n - 1)) for t in range(n)] if n > 1 else [f], points=[], ways=[])
        h = 4 * max(2, round(16 * rs.resolution_y * rs.pixel_aspect_y / (rs.resolution_x * rs.pixel_aspect_x)))
        x, y = np.meshgrid((np.arange(64) + 0.5) / 64, (np.arange(h) + 0.5) / h)
        for f in r["frames"]:
            s.frame_set(f)
            w, fr = cam.matrix_world, np.array(cam.data.view_frame(scene=s))
            d = w.to_3x3() @ Vector((0, 0, -1))
            hit, q, *_ = s.ray_cast(dg(), w.translation, d)
            r["points"].append(w.translation + d * min(far / 2, (q - w.translation).length * 0.7 if hit else far))
            v = np.outer(1 - x, fr[2]) + np.outer(x, fr[1]) + np.outer(y, fr[3] - fr[2])
            v = (v * (0, 0, 1) if cam.data.type == "ORTHO" else v) @ np.array(w.to_3x3()).T
            r["ways"].append(v / np.linalg.norm(v, axis=1, keepdims=True))
        res.append(r)
    s.frame_set(F[0])
    return res


PASSES = {"Normal": "normal", "DiffDir": "diffuse_direct", "DiffInd": "diffuse_indirect", "DiffCol": "diffuse_color", "GlossDir": "glossy_direct",
          "GlossInd": "glossy_indirect", "GlossCol": "glossy_color", "IndexOB": "object_index"}


def as_lit(b, cam, ways, a):
    """Picture a of the surroundings, taken at one place, made as bright as the light is on what the camera sees (without this 0.5 to 3 x off),
    and how much stronger it has to be on metal. The camera's own view, small, tells it; lamps count only once they have bounced, the player
    has them too. ways: the direction each of its pixels looks"""
    if not hasattr(b, "node_tree"):  # shortcut: Blender 5 has another compositor, there the light stays as taken
        return a, 1.0
    r, lamps, got = b.render, [o for o in b.collection.objects if o.type == "LIGHT" and not o.hide_render], []
    if not b.node_tree:
        for n in PASSES.values():
            setattr(b.view_layers[0], "use_pass_" + n, True)
        b.use_nodes = True
        t = b.node_tree
        t.nodes.clear()
        rl, fo = t.nodes.new("CompositorNodeRLayers"), t.nodes.new("CompositorNodeOutputFile")
        rl.scene, fo.base_path, fo.format.file_format, fo.format.color_depth = b, bpy.app.tempdir, "OPEN_EXR", "32"
        fo.file_slots.clear()
        for n in PASSES:
            fo.file_slots.new(n)
            t.links.new(rl.outputs[n], fo.inputs[n])
    r.resolution_x, r.resolution_y, r.use_compositing = 64, len(ways) // 64, True
    b.camera, b.cycles.samples, b.cycles.use_denoising = cam, 128, False
    for bounces in (0, 12):  # what comes straight from the sky and from things that glow; then all light
        for o in lamps:
            o.hide_render = not bounces
        b.cycles.max_bounces = bounces
        bpy.ops.render.render(scene=b.name)
        got.append({})
        for n in PASSES:
            path = glob.glob(os.path.join(glob.escape(bpy.app.tempdir), n + "*.exr"))[0]
            im = bpy.data.images.load(path)
            got[-1][n] = texels(im)[:, :3]
            bpy.data.images.remove(im)
            os.remove(path)
    r.use_compositing = False
    straight, p = got
    la, lo = np.meshgrid((np.arange(32) + 0.5) / 32 * math.pi - math.pi / 2, (np.arange(64) + 0.5) / 64 * math.tau - math.pi, indexing="ij")
    to, size = np.stack([np.cos(la) * np.cos(lo), -np.cos(la) * np.sin(lo), np.sin(la)], -1).reshape(-1, 3), np.cos(la).ravel() * math.pi / 32 * math.tau / 64
    light, normal = a.reshape(32, 8, 64, 8, 3).mean((1, 3)).reshape(-1, 3), p["Normal"]
    flat = np.clip(normal @ to.T, 0, None) * size / math.pi
    lobe = np.clip((ways - 2 * (ways * normal).sum(1, keepdims=True) * normal) @ to.T, 0, None) ** 16 * size
    lobe /= np.maximum(lobe.sum(1, keepdims=True), 1e-9)

    def blocks(x):  # 4 x 4 pixels as one: less noise
        return (x.mean(1, keepdims=True) * (p["IndexOB"][:, :1] < 0.5)).reshape(-1, 4, 16, 4).mean((1, 3)).ravel()
    gain = []
    for k, says in ("Diff", flat @ light), ("Gloss", lobe @ light):
        col, real = blocks(p[k + "Col"]), blocks(p[k + "Col"] * (p[k + "Ind"] + straight[k + "Dir"]))
        says = blocks(p[k + "Col"] * says)
        few = 0.01 * (real + says).mean() + 1e-9
        # mean of the logarithms: a few places next to a lamp must not decide. Nothing of that kind to be seen: 1
        gain.append(float(np.exp((col * np.log((real + few) / (says + few))).sum() / (col.sum() + 0.01 * len(col)))))
    return a * gain[0], gain[1] / gain[0]


def rooms(s, sam, sun, bright):
    """In real time the light of the sky goes through walls and nothing bounces. So for shots inside something: pictures of all that is around
    a point in the middle of what the camera sees, taken by Cycles; the player lights the scene with them instead of the sky (the path tracer
    does without). -> per shot None or {outside, frames, pics: rows x columns x rgb, metal: their strength on metal}"""
    res = indoors(s, sam, bright)
    if not any(res):
        return res
    say(f"{sum(map(bool, res))} 个室内镜头：用 Cycles 取 {sum(len(r['frames']) for r in res if r)} 个时刻的室内光（很大的场景每个约十几秒）")
    b = bpy.data.scenes.new("rtvp_rooms")
    for o in bpy.context.view_layer.objects:
        if o.visible_get():
            b.collection.objects.link(o)
    if sun:  # the sky's own sun is a lamp in the studio
        l = bpy.data.objects.new("rtvp_sun", bpy.data.lights.new("rtvp_sun", "SUN"))
        l.rotation_mode, l.data.color, l.data.energy = "QUATERNION", sun[2], sun[3]
        l.rotation_quaternion = (C.inverted() @ Quaternion((sun[1][3], *sun[1][:3])).to_matrix().to_4x4()).to_quaternion()
        b.collection.objects.link(l)
    b.render.use_persistent_data, b.render.use_simplify, b.cycles.texture_limit_render = True, True, "128"
    live = [(principled(bpy.data.materials[m]).inputs[k], v[THREE[k]]) for m, v in MATS.items() if m in bpy.data.materials for k in THREE if THREE[k] in v]
    rest = [tuple(k.default_value) if hasattr(k.default_value, "__len__") else k.default_value for k, _ in live]
    for r in filter(None, res):
        r["pics"], r["metal"] = [], []
        for o in b.collection.objects:
            o.pass_index = int(o.name in r["outside"])
        for f, at, ways in zip(r["frames"], r["points"], r["ways"]):
            for k, v in live:
                x = v[f - sam.F[0]]
                k.default_value = (*x, 1) if hasattr(x, "__len__") else x
            for n, v in sam.vis.items():
                bpy.data.objects[n].hide_render = not v[f - sam.F[0]]
            s.frame_current = f  # the render command takes the frame of the scene on screen, not of the one it renders
            a, metal = as_lit(b, r["cam"], ways, panorama(b, s.world, os.path.join(bpy.app.tempdir, "rtvp_room.hdr"), 512, at))
            r["pics"].append(a)
            r["metal"].append(round(metal, 4))
    for n in sam.vis:
        bpy.data.objects[n].hide_render = False
    for (k, _), x in zip(live, rest):
        k.default_value = x
    b.render.use_persistent_data = False  # frees it: gigabytes in big scenes
    bpy.data.scenes.remove(b)
    s.frame_set(sam.F[0])
    return res


# --------------------------------------------------------------------------------------------- 6 sky and files
def panorama(b, world, path, w, at=None):
    """The world alone, or all that is around a point, as an equirectangular .hdr, turned the way three.js reads it. -> rgb rows, bottom first"""
    cam = bpy.data.objects.new("rtvp_sky", bpy.data.cameras.new("rtvp_sky"))
    b.collection.objects.link(cam)
    b.world, b.camera, b.render.engine, b.cycles.device = world, cam, "CYCLES", "CPU"
    b.cycles.samples, b.cycles.use_denoising, b.cycles.use_adaptive_sampling, b.cycles.pixel_filter_type = 64 if at else 4, bool(at), False, "BOX"
    cam.data.type, cam.data.panorama_type, cam.data.clip_start = "PANO", "EQUIRECTANGULAR", 1e-3
    cam.location, cam.rotation_euler = at or (0, 0, 0), (math.pi / 2, 0, -math.pi / 2)
    r = b.render
    r.resolution_x, r.resolution_y, r.resolution_percentage, r.filepath, r.image_settings.file_format = w, w // 2, 100, path, "HDR"
    bpy.ops.render.render(write_still=True, scene=b.name)
    bpy.data.objects.remove(cam)
    im = bpy.data.images.load(path)
    a = texels(im)
    bpy.data.images.remove(im)
    return a.reshape(w // 2, w, -1)[:, :, :3]


def sky(s, out):
    """The world as pictures: what the camera sees and, where that differs, what lights the scene. The disc of a sky texture's sun
    becomes a lamp, a picture of it would throw no sharp shadow. -> {image, light_image}, sun lamp key or None, brightness: 32 x 64"""
    files = {k: os.path.join(out, k + ".hdr") for k in ("sky", "sky_light")}
    if not s.world:
        return {}, None, np.zeros((32, 64))
    b = bpy.data.scenes.new("rtvp_sky")
    end = s.world.node_tree.get_output_node("CYCLES") if s.world.use_nodes else None
    nodes = [n for n, _, _ in upstream(follow(end.inputs["Surface"])).values()] if end else []
    if end and follow(end.inputs["Volume"]) is not None:
        note("世界体积（全局雾）未带入，需在 RTVP 里用雾效重做")
    big = [n.image.size[0] for n in nodes if n.type == "TEX_ENVIRONMENT" and n.image]
    w = min(8192, max([2048, *big])) if any(n.type not in PURE and n.type not in ("BACKGROUND", "LIGHT_PATH") for n in nodes) else 64
    suns, key = [n for n in nodes if n.type == "TEX_SKY" and n.sky_type == "NISHITA" and n.sun_disc], None
    if suns:
        w = 4096
        a = panorama(b, s.world, files["sky"], w)
        for n in suns:
            n.sun_disc = False
        light = panorama(b, s.world, files["sky"], w)
        a = np.maximum(a - light, 0)
        lat, lon = (np.arange(w // 2) + 0.5) / (w // 2) * math.pi - math.pi / 2, (np.arange(w) + 0.5) / w * 2 * math.pi - math.pi
        a = a * (np.cos(lat) * (2 * math.pi / w) ** 2)[:, None, None]
        e, m = a.sum((0, 1)), a.sum(2)
        d = Vector(((m * np.cos(lat)[:, None] * np.cos(lon)).sum(), (m * np.sin(lat)[:, None]).sum(), (m * np.cos(lat)[:, None] * np.sin(lon)).sum()))
        if e.max() > 1e-3:
            key = [[0, 0, 0], r5((lambda q: (q.x, q.y, q.z, q.w))(d.to_track_quat("Z", "Y"))), r5(e / e.max()), round(float(e.max()), 5), 0, 0]
    else:
        light = panorama(b, s.world, files["sky"], w)
    env = {"image": named(files["sky"])}
    if any(n.type == "LIGHT_PATH" for n in nodes):
        for tree in {n.id_data for n in nodes if n.type == "LIGHT_PATH"}:
            for n in [n for n in tree.nodes if n.type == "LIGHT_PATH"]:
                for k in n.outputs:
                    unplug(tree, k, 1.0 if k.name in ("Is Diffuse Ray", "Is Glossy Ray", "Is Reflection Ray") else 0.0)
        light = panorama(b, s.world, files["sky_light"], w)
        env["light_image"] = named(files["sky_light"])
    bpy.data.scenes.remove(b)
    return env, key, light[::len(light) // 32, ::light.shape[1] // 64].mean(2)[:32, :64]


def un_agx(d):
    """Display colours of the studio's AgX (toneMap in web/js/render_quality.js) -> the scene light they come from."""
    to2020 = np.array([[0.6274, 0.3293, 0.0433], [0.0691, 0.9195, 0.0113], [0.0164, 0.0880, 0.8956]])
    to709 = np.array([[1.6605, -0.5876, -0.0728], [-0.1246, 1.1329, -0.0083], [-0.0182, -0.1006, 1.1187]])
    inset = np.array([[0.856627153315983, 0.0951212405381588, 0.0482516061458583], [0.137318972929847, 0.761241990602591, 0.101439036467562],
                      [0.11189821299995, 0.0767994186031903, 0.811302368396859]])
    outset = np.array([[1.1271005818144368, -0.11060664309660323, -0.016493938717834573], [-0.1413297634984383, 1.157823702216272, -0.016493938717834257],
                       [-0.14132976349843826, -0.11060664309660294, 1.2519364065950405]])
    x = np.linspace(0, 1, 20001)
    y = 15.5 * x ** 6 - 40.14 * x ** 5 + 31.96 * x ** 4 - 6.868 * x ** 3 + 0.4298 * x ** 2 + 0.1191 * x - 0.00232
    c = np.where(d <= 0.04045, d / 12.92, ((d + 0.055) / 1.055) ** 2.4) @ np.linalg.inv(to709).T
    c = np.interp(np.maximum(c, 0) ** (1 / 2.2) @ np.linalg.inv(outset).T, np.maximum.accumulate(y), x)
    return 2 ** (c * 16.499999 - 12.47393) @ np.linalg.inv(inset @ to2020).T


def as_shown(s, x):
    """Scene light (n x 3) -> display colours, through the scene's own colour management."""
    a = np.ones((-(-len(x) // 512) * 512, 4), np.float32)
    a[:len(x), :3] = x
    im = bpy.data.images.new("rtvp_view", 512, len(a) // 512, alpha=False, float_buffer=True)
    im.colorspace_settings.name = "Linear Rec.709"
    im.pixels.foreach_set(a.ravel())
    f, path = s.render.image_settings, os.path.join(bpy.app.tempdir, "rtvp_view.png")
    if hasattr(f, "media_type"):  # Blender 5
        f.media_type = "IMAGE"
    f.file_format, f.color_mode, f.color_depth = "PNG", "RGB", "16"
    im.save_render(path, scene=s)
    bpy.data.images.remove(im)
    im = bpy.data.images.load(path)
    im.colorspace_settings.name = "Non-Color"
    a = texels(im)[:len(x), :3]
    bpy.data.images.remove(im)
    os.remove(path)
    return a


def colours(s, out, n=65):
    """Blender's colour management for the studio: one of its own modes where that is the same, else its AgX and a table on top that turns
    AgX's colours into Blender's: any view transform, look, gamma, curves; on average within 0.3 of 255."""
    v = s.view_settings
    s.display_settings.display_device = "sRGB"
    mode = {"Standard": "none", "Khronos PBR Neutral": "neutral"}.get(v.view_transform)
    if mode and v.look in ("None", "") and abs(v.gamma - 1) < 1e-4 and not v.use_curve_mapping and not getattr(v, "use_white_balance", False):
        return {"mode": mode}
    ev, v.exposure, g = v.exposure, 0, np.linspace(0, 1, n)  # the exposure stays a number in the project
    b, gr, rd = np.meshgrid(g, g, g, indexing="ij")
    path = os.path.join(out, "view.cube")
    np.savetxt(path, as_shown(s, un_agx(np.stack([rd, gr, b], -1).reshape(-1, 3))), "%.4f", comments="",
               header=f"# Blender {v.view_transform} / {v.look}, on top of the studio's AgX\nLUT_3D_SIZE {n}", encoding="utf-8")
    v.exposure = ev
    return {"mode": "agx", "lut": named(path)}


def write_glb(s, objs, sam, sun, inside, path):
    F = sam.F
    known = set(objs)  # collections used several times stand where their instances are, not where they were built
    box = np.array([i.matrix_world @ Vector(c) for i in dg().object_instances if i.object.original in known and
                    (not i.is_instance or i.parent.original.instance_type == "COLLECTION") for c in i.object.bound_box] or [(0, 0, 0)])
    mid, rad = (box.min(0) + box.max(0)) / 2, float(np.linalg.norm(box.max(0) - box.min(0))) / 2
    if sam.shots:  # shadows of the sun: as far as the shots look, not to the end of a landscape
        look = [(C.inverted() @ Vector(sam.cams[n][min(max(f - F[0], 0), len(F) - 1)]["position"]), bpy.data.objects[n]) for _, f, n in sam.shots]
        s.frame_set(sam.shots[0][1])
        eye, ahead = look[0][0], look[0][1].matrix_world.to_3x3() @ Vector((0, 0, -1))
        dist = np.linalg.norm(box - np.array(eye), axis=1)
        reach = max(5.0, float(np.percentile(dist, 60)) * 1.5)
        if reach < rad:
            mid, rad = np.array(eye + ahead * reach * 0.7), reach
        s.frame_set(F[0])
    lamps = []
    for n, d in sam.lamps.items():
        l, off = sam.lamp_data[n], list(next(iter(d.values())))
        off[3] = 0
        lamps.append(dict(name=n, type=l.type, keys=once([d.get(f, off) for f in F]), shadow=l.use_shadow,
                          **(dict(angle=l.spot_size / 2, blend=l.spot_blend) if l.type == "SPOT" else {})))
    if sun:
        lamps.append(dict(name="天空里的太阳", type="SUN", keys=[sun], shadow=True))
    X = dict(start=F[0], fps=s.render.fps / s.render.fps_base, centre=r5(C @ Vector(mid)), radius=round(rad, 3), lamps=lamps, vis=sam.vis,
             mats={m: v for m, v in MATS.items() if v}, places={}, cuts=[q[1] for q in sam.shots])
    for c in s.collection.children:
        for o in c.all_objects:
            if not o.parent and "c" not in o:
                o["c"] = c.name.replace("/", "_")
    for o in objs:
        if not o.visible_shadow or not o.visible_camera:
            o["s"] = 0 if o.visible_camera else 2  # throws no shadow, is only a shadow
    for b in (*everything(s), *bpy.data.materials):
        b["b"] = b.name
    try:
        bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", use_active_scene=True, use_renderable=True, export_apply=True,
                                  export_extras=True, export_cameras=False, export_lights=False, export_animation_mode="SCENE",
                                  export_image_format="AUTO", export_vertex_color="MATERIAL", export_all_vertex_colors=False,
                                  export_active_vertex_color_when_no_material=False)
    except RuntimeError as e:
        if "struct.error" in str(e):  # the lengths in a GLB are 32-bit numbers
            raise RuntimeError("场景超过 GLB 格式的 4 GB 上限：在 Blender 里降低细分，或删掉镜头看不到的高模") from None
        raise
    # the extras go in afterwards, with the places of scattered things as raw float32 (3 x 4 matrices, row by row)
    os.replace(path, path + ".part")
    with open(path + ".part", "rb") as f:
        n = int.from_bytes(f.read(20)[12:16], "little")
        j = json.loads(f.read(n))
        size = int.from_bytes(f.read(8)[:4], "little")
        more = b""
        views = j.setdefault("bufferViews", [])
        for x in j.get("nodes", []):
            k = x.get("extras", {}).get("places")
            if k is not None:
                d = sam.places[list(sam.proto)[k]]
                frames = [d.get(q) for q in (F if len(d) > 1 else [F[0]])]
                raw = np.concatenate([a for a in frames if a is not None]).astype("<f4").tobytes()
                views.append(dict(buffer=0, byteOffset=size + len(more), byteLength=len(raw)))
                X["places"][x["extras"]["b"]] = dict(view=len(views) - 1, counts=[0 if a is None else len(a) for a in frames])
                more += raw
        X["rooms"] = [r and dict(outside=r["outside"], frames=r["frames"], metal=r["metal"], views=[]) for r in inside]
        for x, r in zip(X["rooms"], inside):
            for a in r["pics"] if r else ():
                raw = np.minimum(a, 6e4).astype("<f2").tobytes()
                x["views"].append(len(views))
                views.append(dict(buffer=0, byteOffset=size + len(more), byteLength=len(raw)))
                more += raw
        bad = [c for a in j.get("animations", []) for c in a["channels"] if c["target"].get("node", 0) >= len(j["nodes"])]
        assert not bad, "an animation points at a node that does not exist"
        j["scenes"][j.get("scene", 0)]["extras"] = {"rtvp": X}
        if j.get("buffers"):
            j["buffers"][0]["byteLength"] = size + len(more)
        J = json.dumps(j, ensure_ascii=False, separators=(",", ":")).encode()
        J += b" " * (-len(J) % 4)
        word = lambda v: v.to_bytes(4, "little")  # noqa: E731
        with open(path, "wb") as g:
            g.write(b"glTF" + word(2) + word(28 + len(J) + size + len(more)) + word(len(J)) + b"JSON" + J + word(size + len(more)) + b"BIN\0")
            while True:
                part = f.read(1 << 24)
                if not part:
                    break
                g.write(part)
            g.write(more)
    os.remove(path + ".part")
    size = os.path.getsize(path)
    faces = [sum(j["accessors"][p.get("indices", p["attributes"]["POSITION"])]["count"] // 3 for p in m["primitives"]) for m in j.get("meshes", [])]
    faces = sum(faces[x["mesh"]] * max(X["places"].get(x.get("extras", {}).get("b"), {}).get("counts", [1])) for x in j.get("nodes", []) if "mesh" in x)
    if faces > 2e7 or len(j.get("images", [])) > 300:  # measured with Chrome on a 24 GB card: 1.3 GB per block of data, all pictures are one block
        note(f"场景太大，RTVP 的路径追踪装不下（{faces / 1e4:.0f} 万个三角形、{len(j.get('images', []))} 张贴图；上限约 2000 万和 300），请用实时渲染")
    if size > 3e9:
        note(f"GLB 有 {size / 1e9:.1f} GB，接近 4 GB 的格式上限：在 Blender 里降低细分或隐藏远处的高模")
    roots = {j["nodes"][k].get("extras", {}).get("c", "场景") for k in j["scenes"][j.get("scene", 0)].get("nodes", [])}
    return named(path), [c.name.replace("/", "_") for c in s.collection.children if c.name.replace("/", "_") in roots] + ["场景"] * ("场景" in roots), dict(
        nodes=len(j.get("nodes", [])), meshes=len(j.get("meshes", [])), materials=len(j.get("materials", [])), images=len(j.get("images", [])),
        bytes=size, lamps=len(lamps), scattered=sum(max(p["counts"]) for p in X["places"].values()), radius=X["radius"])


def main(src, out):
    os.makedirs(out, exist_ok=True)
    s = open_blend(src)
    say(f"已打开：{len(s.objects)} 个物体，第 {s.frame_start}–{s.frame_end} 帧")
    sam = Sample(s)
    say("已逐帧采样")
    objs = solidify(s, sam)
    say(f"{len(objs)} 个网格物体")
    oven = Oven(out)
    materials(s, objs, sam, oven)
    bpy.data.scenes.remove(oven.s)
    say("材质完成")
    env, sun, bright = sky(s, out)
    tone = colours(s, out)
    say("天空和色彩完成")
    after = s.use_nodes and (getattr(s, "node_tree", None) or getattr(s, "compositing_node_group", None))  # Blender 4 / 5
    if after and any(n.type not in ("R_LAYERS", "COMPOSITE", "VIEWER", "REROUTE", "FRAME", "GROUP_INPUT", "GROUP_OUTPUT") for n in after.nodes):
        note("合成节点（后期）未带入")
    r = s.render
    tone["exposure"] = round(s.view_settings.exposure + math.log2(max(s.cycles.film_exposure, 1e-6) if r.engine == "CYCLES" else 1), 4)
    inside = rooms(s, sam, sun, bright)
    glb, groups, stats = write_glb(s, objs, sam, sun, inside, os.path.join(out, "scene.glb"))
    cams = {}
    for n, k in sam.cams.items():
        d = bpy.data.objects[n].data
        cams[n] = dict(near=d.clip_start, far=d.clip_end + (1e4 if d.type == "ORTHO" else 0), dof=d.dof.use_dof, keys=k)
    deps = {os.path.realpath(bpy.path.abspath(b.filepath)) for b in (*bpy.data.libraries, *bpy.data.images, *bpy.data.cache_files)
            if b.filepath and not getattr(b, "packed_file", None)}
    deps = sorted({os.path.realpath(src)} | {d for d in deps if os.path.isfile(d) and not d.startswith(os.path.realpath(out))})
    scale = r.resolution_percentage
    with open(os.path.join(out, "scene.json"), "w", encoding="utf-8") as f:
        json.dump(dict(glb=glb, env=env, tone=tone, cams=cams, shots=sam.shots, active=s.camera.name if s.camera else None, groups=groups, start=sam.F[0],
                       end=sam.F[-1], fps=r.fps / r.fps_base, size=[r.resolution_x * scale // 100, r.resolution_y * scale // 100],
                       shutter=r.motion_blur_shutter if r.use_motion_blur else 0, deps=deps, stats=stats, notes=NOTES), f, ensure_ascii=False)
    say(f"完成：{stats}")


if __name__ == "__main__":
    main(*(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:])[:2])
