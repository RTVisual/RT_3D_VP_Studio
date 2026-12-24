"""Runs one program for build_model backend "blender" inside Blender and exports what it built as GLB (0.9.3).

The program is ordinary bpy code in an empty scene: metres, Z up, front toward -Y, a person's left is +x. It may define
build(); everything visible in the scene afterwards is exported. It finds
    bpy, bmesh, np, Vector, Matrix
    settle(o)               its modifiers (or curves, hair) become real points; -> the object
    part("Belt Buckle")     objects of a library model made with sand3d, bob, blender or human, where that model was built
    load("/path/x.fbx")     objects of a model file: .glb .gltf .obj .fbx .stl .ply .usd* .abc .blend
    spec                    the op's `spec`: sizes of the thing, spec["points"] in Blender's axes (None without one)
    use("cloth")            code kept for reuse: basics, cloth, people ship with RTVP (rt_library kind "code" lists all of it)
    remember(key, make)     make() -> {name: array}, kept on disk until something in the list `key` changes (a long simulation)
and with the op's `human` also
    human                   the person's measurements (human_sheet.Sheet) and these:
    human.body()            the body: one object with skeleton, skin and the expressions of the specification as shape keys
    human.person            the points themselves (human_model.Person: V, quads, weights, names, groups = GNM's regions; Y up). The colour
                            attribute "skin" of the body is paint: red = blood, green = lips, blue = shaved hair, stubble; its attribute
                            "point" is the number of each point in human.person.V
    human.rig               its armature, in the pose it was measured in (arms half down)
    human.wear(o)           clothes: `o` moves with the skin nearest to it. human.wear(o, bone="head"): stiff, with one bone.
                            soft=30 for loose clothes: a wider passage from what follows the arm to what follows the chest
                            -> the object (a new mesh if `o` was a curve, hair or text)
    human.cover(o, ...)     takes away the skin that is hidden under these clothes (it cannot poke through any more); also=mask
    human.pose({"left_upper_arm": (0, 40, 0)}, frame=None)    degrees around the person's own axes x (left), y (back), z (up);
                            on top of what the parent bone does; with a frame it is a key of an animation
    human.express({"happy": 0.6}, frame=None)
    human.hand("left")      three directions of the hand at rest: along the fingers, toward the thumb, out of the palm (fingers bend
                            that way: turn them around fingers x palm)
    texture_density = 1500  a line in the program: pixels per metre of the pictures baked from procedural materials
The result is one GLB: materials baked by the .blend importer's code, four bones per point, all movement as one clip.
"""
import hashlib
import json
import math
import os
import runpy
import sys
import time

import bpy  # first: as a Python module it brings bmesh and mathutils
import bmesh  # isort: skip
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import blend_convert as convert  # noqa: E402
import human_sheet  # noqa: E402
import program_tools  # noqa: E402

WARN = []


def up(P):
    """Stage axes (Y up, front +Z) -> Blender's"""
    P = np.asarray(P, "f8")
    return np.stack([P[..., 0], -P[..., 2], P[..., 1]], -1)


def rgb(c):
    c = np.array([int(c[i:i + 2], 16) for i in (1, 3, 5)]) / 255
    return tuple(np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4))


def plain(name, colour, rough, **more):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"].inputs
    b["Base Color"].default_value, b["Roughness"].default_value = (*colour, 1), rough
    for k, v in more.items():
        b[k].default_value = v
    return m


def skin_material(name, colour):
    """Skin: blood under lips, cheeks, nose, ears and knuckles (painted on the points), blotches, pores."""
    m = plain(name, colour, 0.5)
    t = m.node_tree
    b, new = t.nodes["Principled BSDF"], t.nodes.new
    tint, where = new("ShaderNodeVertexColor"), new("ShaderNodeTexCoord")
    tint.layer_name = "skin"
    part = new("ShaderNodeSeparateColor")
    t.links.new(tint.outputs["Color"], part.inputs["Color"])

    def noise(scale, detail):
        n = new("ShaderNodeTexNoise")
        n.inputs["Scale"].default_value, n.inputs["Detail"].default_value = scale, detail
        t.links.new(where.outputs["Object"], n.inputs["Vector"])
        return n.outputs["Fac"] if "Fac" in n.outputs else n.outputs[0]

    def mix(a, colour, amount, how="MIX"):
        n = new("ShaderNodeMix")
        n.data_type, n.blend_type = "RGBA", how
        sock = {k: next(s for s in n.inputs if s.identifier == k) for k in ("Factor_Float", "A_Color", "B_Color")}
        t.links.new(a, sock["A_Color"]) if isinstance(a, bpy.types.NodeSocket) else setattr(sock["A_Color"], "default_value", (*a, 1))
        sock["B_Color"].default_value = (*colour, 1)
        t.links.new(amount, sock["Factor_Float"]) if isinstance(amount, bpy.types.NodeSocket) else setattr(sock["Factor_Float"], "default_value", amount)
        return next(s for s in n.outputs if s.identifier == "Result_Color")

    def times(a, k, add=0.0):
        n = new("ShaderNodeMath")
        n.operation, n.use_clamp = "MULTIPLY_ADD", True
        n.inputs[1].default_value, n.inputs[2].default_value = k, add
        t.links.new(a, n.inputs[0])
        return n.outputs[0]
    c = np.array(colour)
    q = mix(tuple(c), tuple(c * (0.80, 0.70, 0.62)), times(noise(14, 4), 1.6, -0.55))
    q = mix(q, tuple(c * (0.92, 0.58, 0.52)), times(part.outputs["Red"], 0.55))
    q = mix(q, tuple(c * (0.74, 0.40, 0.38)), times(part.outputs["Green"], 0.85))
    q = mix(q, tuple(c * (0.70, 0.60, 0.55)), times(noise(220, 2), 1.4, -0.75))
    q = mix(q, (0.020, 0.015, 0.013), times(part.outputs["Blue"], 0.85))
    t.links.new(q, b.inputs["Base Color"])
    t.links.new(times(noise(60, 3), 0.35, 0.33), b.inputs["Roughness"])
    bump, pores = new("ShaderNodeBump"), new("ShaderNodeTexVoronoi")
    pores.inputs["Scale"].default_value = 900
    t.links.new(where.outputs["Object"], pores.inputs["Vector"])
    bump.inputs["Strength"].default_value, bump.inputs["Distance"].default_value = 0.25, 0.0004
    t.links.new(pores.outputs["Distance"], bump.inputs["Height"])
    t.links.new(bump.outputs["Normal"], b.inputs["Normal"])
    return m


class Human(human_sheet.Sheet):
    def __init__(self, job):
        super().__init__(job["sheet"])
        self.job, self._body, self.rig = job, None, None
        self._make_rig()

    @property
    def person(self):
        if not hasattr(self, "_person"):
            import human_model
            self._person = human_model.Person(self.job["data"], self.job["person"])
        return self._person

    def _make_rig(self):
        p, a = self.person, bpy.data.armatures.new("Skeleton")
        self.rig = r = bpy.data.objects.new(self.job.get("rig_name") or "Skeleton", a)
        bpy.context.scene.collection.objects.link(r)
        bpy.context.view_layer.objects.active = r
        J, kids = up(p.J), {}
        for i, k in enumerate(p.parent):
            kids.setdefault(k, []).append(i)
        bpy.ops.object.mode_set(mode="EDIT")
        for i, n in enumerate(p.names):
            e = a.edit_bones.new(n)
            e.head = J[i]
            own = [k for k in kids.get(i, []) if not p.names[k].endswith("_eye")]
            mid = [k for k in own if "middle" in p.names[k]] or [k for k in own if p.names[k].startswith(("spine", "neck", "head"))] or own
            if mid:
                tail = J[mid].mean(0)
            elif n.endswith("_eye"):
                tail = J[i] + (0, -0.03, 0)
            elif n == "head":
                tail = J[i] + (0, 0, 0.12)
            else:  # the last bone of a finger, of the foot: on in the direction of the one before
                tail = J[i] + (J[i] - J[p.parent[i]]) * 0.6
            e.tail = tail if np.linalg.norm(tail - J[i]) > 2e-3 else J[i] + (0, 0, 0.02)
            if p.parent[i] >= 0:
                e.parent = a.edit_bones[p.names[p.parent[i]]]
        bpy.ops.object.mode_set(mode="OBJECT")

    def body(self):
        if self._body:
            return self._body
        p = self.person
        at = {k: p.groups[k] > 0.5 for k in p.groups}
        some = lambda k, how: how(at[k][p.quads], axis=1)  # noqa: E731
        keep = ~some("eye_exteriors", np.any)  # the clear front of the eye: glass in front of the iris is trouble for real-time renderers
        kind = np.zeros(len(p.quads), int)
        for i, k, how in ((1, "eye_interiors", np.all), (2, "irises", np.all), (3, "pupils", np.all), (4, "teeth", np.all), (5, "gums", np.all),
                          (5, "tongue", np.all), (5, "mouth_sock", np.all)):
            kind[some(k, how)] = i
        head = np.isin(np.array(p.names)[p.weights.argmax(0)], ("head", "neck"))
        kind[(kind == 0) & head[p.quads].all(1)] = 6
        Q, uv = p.quads[keep], p.uv[keep]
        used = np.unique(Q)
        new = np.full(len(p.V), -1)
        new[used] = np.arange(len(used))
        V = up(p.V[used])
        me = bpy.data.meshes.new("Body")
        me.from_pydata(V.tolist(), [], new[Q].tolist())
        me.uv_layers.new(name="UVMap").data.foreach_set("uv", uv.astype("f4").ravel())
        skin = rgb(p.spec["skin"])
        for m in (skin_material("Skin", skin), plain("Eye White", (0.80, 0.76, 0.72), 0.15), plain("Iris", (0.075, 0.032, 0.014), 0.12),
                  plain("Pupil", (0.004, 0.004, 0.004), 0.08), plain("Teeth", (0.72, 0.66, 0.54), 0.25), plain("Mouth", (0.36, 0.09, 0.08), 0.35),
                  skin_material("Skin Head", skin)):
            me.materials.append(m)
        me.polygons.foreach_set("material_index", kind[keep].astype("i4"))
        me.polygons.foreach_set("use_smooth", np.ones(len(Q), bool))
        for m in ("Skin", "Skin Head"):  # each gets pictures of its own: the face as sharp as it can be
            convert.MATS[m] = {"own": 1}
        red = 0.9 * (at["left_cheek_region"] | at["right_cheek_region"]) + 0.8 * at["nose_region"] + 1.0 * at["ears"] + 0.25 * at["chin_region"] \
            + 0.4 * (at["left_orbital_region"] | at["right_orbital_region"])
        for i, n in enumerate(p.names):  # knuckles, elbows, knees, heels: near these joints
            if n[-2:] in ("_1", "_2", "_3") and "hand" in n or n.endswith(("lower_arm", "calf", "foot")):
                r = 0.012 if "hand_" in n else 0.05
                red = np.maximum(red, 0.7 * np.exp(-(np.linalg.norm(p.V - p.J[i], axis=1) / r) ** 2))
        lip = 1.0 * (at["upper_lip"] | at["lower_lip"])
        E = np.concatenate([p.quads[:, [i, (i + 1) % 4]] for i in range(4)])
        E = np.concatenate([E, E[:, ::-1]])
        count = np.maximum(np.bincount(E[:, 0], minlength=len(p.V)), 1)
        soft = lambda x, n: x if n == 0 else soft((x + np.bincount(E[:, 0], x[E[:, 1]], len(p.V)) / count) / 2, n - 1)  # noqa: E731
        paint = np.stack([soft(red, 24), soft(lip, 2), np.zeros(len(p.V)), np.ones(len(p.V))], 1)[used]
        me.color_attributes.new("skin", "FLOAT_COLOR", "POINT").data.foreach_set("color", paint.astype("f4").ravel())
        me.attributes.new("point", "INT", "POINT").data.foreach_set("value", used.astype("i4"))
        o = self._body = bpy.data.objects.new("Body", me)
        bpy.context.scene.collection.objects.link(o)
        self._bind(o, p.weights[:, used].T)
        if p.expressions:
            o.shape_key_add(name="Basis")
            for n, d in p.expressions.items():
                k = o.shape_key_add(name=n)
                k.data.foreach_set("co", (V + up(d[used])).astype("f4").ravel())
                k.value = 0  # Blender 5 starts a new one at 1
        return o

    def _bind(self, o, W):
        """Weights (points x bones, the four largest count) and the skeleton."""
        W = W.copy()
        small = np.sort(W, 1)[:, -4][:, None]
        W[W < np.maximum(small, 1e-3)] = 0
        W /= np.maximum(W.sum(1, keepdims=True), 1e-9)
        o.vertex_groups.clear()
        for i, n in enumerate(self.person.names):
            v = np.nonzero(W[:, i])[0]
            if len(v):
                g = o.vertex_groups.new(name=n)
                for k, w in zip(v.tolist(), W[v, i].tolist()):
                    g.add((k,), w, "REPLACE")
        o.modifiers.new("Skeleton", "ARMATURE").object = self.rig
        o.parent = self.rig

    def _surface(self):
        if not hasattr(self, "_tree"):
            p = self.person
            Q = p.quads[p.skin[p.quads].all(1)]
            self._faces, self._tree = Q, BVHTree.FromPolygons(up(p.V).tolist(), Q.tolist())
        return self._faces, self._tree

    def wear(self, o, bone=None, soft=6):
        o = settle(o)
        P = np.array([o.matrix_world @ v.co for v in o.data.vertices])
        p = self.person
        o.data.transform(o.matrix_world)
        o.matrix_world = Matrix()
        if bone:
            W = np.zeros((len(P), len(p.names)))
            W[:, p.names.index(bone)] = 1
        else:
            Q, tree = self._surface()
            V, W, inside = up(p.V), np.zeros((len(P), len(p.names))), 0
            for i, x in enumerate(P):
                at, n, f, d = tree.find_nearest(x)
                w = 1 / (np.linalg.norm(V[Q[f]] - np.array(at), axis=1) + 1e-4)
                W[i] = p.weights[:, Q[f]] @ (w / w.sum())
                inside += (Vector(x) - at).dot(n) < -0.002
            E = np.array([e.vertices[:] for e in o.data.edges])
            if len(E):  # neighbours move alike, or cloth tears where two limbs meet
                E = np.concatenate([E, E[:, ::-1]])
                count = np.maximum(np.bincount(E[:, 0], minlength=len(P)), 1)[:, None]
                for _ in range(soft):
                    S = np.stack([np.bincount(E[:, 0], W[E[:, 1], k], len(P)) for k in range(W.shape[1])], 1)
                    W = (W + S / count) / 2
            if inside > 0.02 * len(P):
                WARN.append(f"{o.name}: {100 * inside / len(P):.0f} % of its points lie inside the body")
        self._bind(o, W)
        return o

    def cover(self, *clothes, reach=0.12, also=None):
        """Skin with cloth straight in front of it, or close under it (it pokes through), goes away; a border of two rows of points stays.
        also: True for every point of human.person.V that these clothes hide for certain, whatever is in front of it."""
        b, hidden = self.body(), None
        for o in clothes:
            tree = BVHTree.FromPolygons([o.matrix_world @ v.co for v in o.data.vertices], [q.vertices[:] for q in o.data.polygons])
            hit = np.array([tree.ray_cast(v.co - v.normal * 0.002, v.normal, reach)[0] is not None
                            or tree.ray_cast(v.co, -v.normal, 0.015)[0] is not None for v in b.data.vertices])
            hidden = hit if hidden is None else hidden | hit
        E = np.array([e.vertices[:] for e in b.data.edges])
        for _ in range(2):
            hidden[E[~hidden[E].all(1)].ravel()] = False
        if also is not None:
            at = np.empty(len(b.data.vertices), "i4")
            b.data.attributes["point"].data.foreach_get("value", at)
            hidden |= np.asarray(also)[at]
        bm = bmesh.new()
        bm.from_mesh(b.data)
        bm.verts.ensure_lookup_table()
        bmesh.ops.delete(bm, geom=[bm.verts[i] for i in np.nonzero(hidden)[0]], context="VERTS")
        bm.to_mesh(b.data)
        bm.free()
        return int(hidden.sum())

    def pose(self, bones, frame=None):
        for n, (x, y, z) in bones.items():
            if n not in self.rig.pose.bones:
                raise KeyError(f"human.pose: no bone '{n}'; there are {', '.join(self.rig.pose.bones.keys())}")
            b = self.rig.pose.bones[n]
            rest = b.bone.matrix_local.to_3x3()
            turn = Matrix.Rotation(math.radians(z), 3, "Z") @ Matrix.Rotation(math.radians(y), 3, "Y") @ Matrix.Rotation(math.radians(x), 3, "X")
            b.rotation_mode = "QUATERNION"
            q = (rest.inverted() @ turn @ rest).to_quaternion()
            if b.rotation_quaternion.dot(q) < 0:
                q.negate()
            b.rotation_quaternion = q
            if frame is not None:
                b.keyframe_insert("rotation_quaternion", frame=frame)

    def hand(self, side):
        J = dict(zip(self.person.names, up(self.person.J)))
        f = J[f"{side}_hand_middle_1"] - J[f"{side}_hand"]
        f = f / np.linalg.norm(f)
        w = J[f"{side}_hand_index_1"] - J[f"{side}_hand_pinky_1"]
        w = w - f * (f @ w)
        w = w / np.linalg.norm(w)
        return f, w, np.cross(f, w) * (1 if side == "left" else -1)

    def express(self, values, frame=None):
        keys = self.body().data.shape_keys
        for n, v in values.items():
            if not keys or n not in keys.key_blocks:
                raise KeyError(f"human.express: '{n}' is not among the expressions of the specification")
            keys.key_blocks[n].value = v
            if frame is not None:
                keys.key_blocks[n].keyframe_insert("value", frame=frame)


def settle(o):
    """Text, curves, hair and modifiers become plain meshes (the skeleton stays a modifier). -> the object, a new one for curves"""
    if o.type == "MESH" and not [m for m in o.modifiers if m.type != "ARMATURE"]:
        return o
    if o.type == "MESH" and o.data.shape_keys:
        WARN.append(f"{o.name}: it has shape keys, so its other modifiers are left out")
        for m in [m for m in o.modifiers if m.type != "ARMATURE"]:
            o.modifiers.remove(m)
        return o
    rigs = [m for m in o.modifiers if m.type == "ARMATURE"]
    for m in rigs:
        m.show_viewport = False
    bpy.context.view_layer.update()
    mats = [s.material for s in o.material_slots]
    if o.type == "CURVES":  # one ring per point: smoothed as they come, a head of hair is millions of triangles
        o.data.set_types(type="POLY")
    me = convert.tubes(o, 0 if o.data.attributes.get("radius") else 0.0004) if o.type == "CURVES" else convert.as_mesh(o)
    if o.type == "CURVES":
        for m in mats:
            me.materials.append(m)
    if o.type == "MESH":
        o.data = me
        for m in [m for m in o.modifiers if m not in rigs]:
            o.modifiers.remove(m)
        for m in rigs:
            m.show_viewport = True
        return o
    name, at, up_, places = o.name, o.matrix_world.copy(), o.parent, list(o.users_collection)
    bpy.data.objects.remove(o)
    q = bpy.data.objects.new(name, me)
    for c in places:
        c.objects.link(q)
    q.parent = up_
    q.matrix_world = at
    return q


def load(path):
    """a model file -> its objects"""
    ext, old, ops = os.path.splitext(path)[1].lower(), set(bpy.data.objects), bpy.ops
    if ext == ".blend":
        with bpy.data.libraries.load(path) as (there, here):
            here.objects = there.objects
        for o in here.objects:
            if o and o.type not in ("LIGHT", "CAMERA"):
                bpy.context.scene.collection.objects.link(o)
    else:
        how = {".glb": ops.import_scene.gltf, ".gltf": ops.import_scene.gltf, ".obj": ops.wm.obj_import, ".fbx": ops.import_scene.fbx, ".stl": ops.wm.stl_import,
               ".ply": ops.wm.ply_import, ".abc": ops.wm.alembic_import, **{e: ops.wm.usd_import for e in (".usd", ".usda", ".usdc", ".usdz")}}
        if ext not in how:
            raise ValueError(f"load: {ext} is not a model format Blender reads here ({' '.join(how)} .blend)")
        how[ext](filepath=path)
    return [o for o in bpy.data.objects if o not in old]


def memory(folder):
    def remember(key, make):
        h = hashlib.sha1(make.__code__.co_code)
        for x in key:
            a = np.asarray(x)
            h.update(str(a.shape).encode() + (repr(x).encode() if a.dtype.kind in "OU" else a.tobytes()))
        file = os.path.join(folder, h.hexdigest()[:20] + ".npz")
        if not os.path.isfile(file):
            os.makedirs(folder, exist_ok=True)
            np.savez(file, **make())
            for old in sorted((os.path.join(folder, f) for f in os.listdir(folder)), key=os.path.getmtime)[:-6]:
                os.remove(old)
        with np.load(file) as f:
            return {k: f[k] for k in f.files}
    return remember


def posture(human, frames):
    """Joints that bend the way no joint does, at a few frames -> warnings"""
    s, J, found = bpy.context.scene, dict(zip(human.person.names, up(human.person.J))), {}
    one = lambda v: v / np.linalg.norm(v)  # noqa: E731
    bend = lambda a, b, axis: math.degrees(math.atan2(np.cross(a, b) @ axis, a @ b))  # noqa: E731
    for f in frames:
        s.frame_set(f)
        bones = human.rig.evaluated_get(bpy.context.evaluated_depsgraph_get()).pose.bones
        P = {b.name: np.array(b.head) for b in bones}
        T = {b.name: np.array((b.matrix @ b.bone.matrix_local.inverted()).to_3x3()) for b in bones}
        for side in ("left", "right"):
            for a, b, c, to, what in (("upper_arm", "lower_arm", "hand", (0, -1, 0), "elbow"), ("thigh", "calf", "foot", (0, 1, 0), "knee")):
                a, b, c = (f"{side}_{x}" for x in (a, b, c))
                u = one(J[b] - J[a])
                axis = one(np.cross(u, to))
                angle = bend(u, one(T[a].T @ (P[c] - P[b])), axis)
                if angle < -20:
                    found[f"{side} {what}"] = min(found.get(f"{side} {what}", 0), angle)
            along, _, palm = human.hand(side)
            axis = np.cross(along, palm)
            for g in ("index", "middle", "ring", "pinky"):
                n = [f"{side}_hand"] + [f"{side}_hand_{g}_{i}" for i in (1, 2, 3, 4)]
                for k in (1, 2, 3):
                    a, b = (one(T[n[0]].T @ (P[n[i + 1]] - P[n[i]])) for i in (k - 1, k))
                    r0, r1 = one(J[n[k]] - J[n[k - 1]]), one(J[n[k + 1]] - J[n[k]])
                    angle = bend(a, b, axis) - bend(r0, r1, axis)
                    if angle < -25:
                        found[f"{side} {g} finger"] = min(found.get(f"{side} {g} finger", 0), angle)
    return [f"{k} bends {-v:.0f} degrees the wrong way" for k, v in found.items()]


def part_loader(folder):
    def part(name):
        slug = "".join(c if c.isascii() and c.isalnum() else "_" for c in str(name).removeprefix("code:").lower())
        while "__" in slug:
            slug = slug.replace("__", "_")
        file = os.path.join(folder, slug.strip("_")[:60], "model.glb")
        if not os.path.isfile(file):
            raise FileNotFoundError(f'part("{name}"): no such library model built with sand3d, bob, blender or human (kit models are not files Blender reads)')
        old = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=file)
        got = [o for o in bpy.data.objects if o not in old]
        out = []
        for o in got:
            if o.type == "MESH":
                if not any(m.type == "ARMATURE" for m in o.modifiers):  # origin = the model's own, so that location and rotation place it
                    w = o.matrix_world.copy()
                    o.data = o.data.copy() if o.data.users > 1 else o.data
                    o.data.transform(w)
                    o.parent, o.matrix_world = None, Matrix()
                out.append(o)
        for o in got:
            if o.type == "EMPTY" and not o.children:
                bpy.data.objects.remove(o)
        return out
    return part


def main(job, out):
    t0 = time.time()
    with open(job, encoding="utf-8") as f:
        job = json.load(f)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    s.render.fps, s.frame_start, s.frame_end = 24, 1, 1
    human = Human(job) if job.get("sheet") else None
    names = {}
    if job.get("program"):
        known = dict(bpy=bpy, bmesh=bmesh, np=np, Vector=Vector, Matrix=Matrix, human=human, settle=settle, part=part_loader(job["parts"]), load=load,
                     spec=job.get("spec"), remember=memory(os.path.join(job["cache"], "kept")))
        known["use"] = program_tools.user(job.get("code") or [], known)
        names = runpy.run_path(job["program"], init_globals=known)
        if callable(names.get("build")):
            names["build"]()
    else:
        human.body()
    s = bpy.context.scene
    s.frame_set(s.frame_start)
    for o in list(s.objects):
        if o.hide_render or o.type in ("LIGHT", "CAMERA"):
            bpy.data.objects.remove(o)
        elif o.type in ("MESH", "CURVE", "SURFACE", "FONT", "META", "CURVES"):
            settle(o)
    objs = [o for o in s.objects if o.type == "MESH" and len(o.data.polygons)]
    if not objs:
        raise SystemExit("the program left nothing visible in the scene")
    for o in objs:
        if not any(o.data.materials):
            o.data.materials.clear()
            o.data.materials.append(plain("Clay", (0.6, 0.57, 0.53), 0.7))
    moving = bool(bpy.data.actions) and s.frame_end > s.frame_start
    if human and any(m.type == "ARMATURE" and m.object == human.rig for o in objs for m in o.modifiers):
        WARN.extend(posture(human, sorted({int(f) for f in np.linspace(s.frame_start, s.frame_end, 7)})))
        s.frame_set(s.frame_start)

    class Seen:  # what materials() wants to know about the scene
        F = list(range(s.frame_start, s.frame_end + 1))
        density = {o.name: float(names.get("texture_density", 1500)) for o in objs}
    os.makedirs(job["cache"], exist_ok=True)
    convert.helpers = lambda: 0  # a helper would run the whole program again
    oven = convert.Oven(job["cache"])
    pose = {o: o.data.pose_position for o in s.objects if o.type == "ARMATURE"}
    for o in pose:  # normals and places are those of the body at rest
        o.data.pose_position = "REST"
    convert.materials(s, objs, Seen, oven)
    for o in objs:  # plain colours become pictures later (model_checks.plain_colours)
        if not o.data.uv_layers:
            o.data.uv_layers.new(name="UVMap")
    for o, k in pose.items():
        o.data.pose_position = k
    bpy.data.scenes.remove(oven.s)
    bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", use_active_scene=True, use_renderable=True, export_apply=False, export_cameras=False,
                              export_lights=False, export_skins=True, export_morph=True, export_morph_normal=False, export_animations=moving,
                              export_animation_mode="SCENE", export_anim_scene_split_object=False, export_rest_position_armature=False, export_image_format="AUTO", export_influence_nb=4,
                              export_vertex_color="MATERIAL", export_all_vertex_colors=False)
    size = lambda o: (np.array([o.matrix_world @ v.co for v in o.data.vertices]))  # noqa: E731
    boxes = {}
    for o in objs:
        P = size(o)
        boxes[o.name] = dict(triangles=sum(len(q.vertices) - 2 for q in o.data.polygons), min=[round(float(x), 3) for x in P.min(0)], max=[round(float(x), 3) for x in P.max(0)])
    keys = {k.name for o in objs if o.data.shape_keys for k in o.data.shape_keys.key_blocks[1:]}
    with open(out + ".json", "w", encoding="utf-8") as f:
        json.dump(dict(parts=boxes, bones=sum(len(o.data.bones) for o in pose), expressions=sorted(keys), frames=[s.frame_start, s.frame_end] if moving else None,
                       megabytes=round(os.path.getsize(out) / 1e6, 1), blender=bpy.app.version_string, seconds=round(time.time() - t0, 1),
                       **({"warnings": WARN + convert.NOTES} if WARN + convert.NOTES else {})), f, ensure_ascii=False)


if __name__ == "__main__":
    main(*sys.argv[-2:])
