"""Cloth for people: use("cloth"). The way that works: cut the pieces around the resting body (people.shell), wear them, drape() them in the
pose they will be seen in, work on them there (piping, iron), unpose() them again; human.cover() last.
drape(clothes, solid, pose): clothes {object: (pins, grow, own)}: pins(points) -> 0..1 what is held, grow = wider than cut, own = also hits
    itself; solid: objects it falls on; pose(frame) sets the keys of the pose at that frame. A few thousand points a piece are enough (about
    20 s), subdivide later. Kept until something of this changes. -> the bones' matrices for unpose()
wear loose clothes with soft=30: fewer torn places under the arms"""
import math
import time


def woven(name, a, b, rough=0.85, dust=0.25, weave=1.0, low=0.18, high=0.88):
    """手织布：两种颜色的经纬、粗细不匀的线、洗旧的斑、下摆和前身的石粉"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    t = m.node_tree
    s, N, L = t.nodes["Principled BSDF"].inputs, t.nodes.new, t.links.new
    where = N("ShaderNodeTexCoord").outputs["Object"]

    def noise(scale, detail=3, stretch=(1, 1, 1)):
        k, n = N("ShaderNodeMapping"), N("ShaderNodeTexNoise")
        k.inputs["Scale"].default_value = stretch
        n.inputs["Scale"].default_value, n.inputs["Detail"].default_value = scale, detail
        L(where, k.inputs["Vector"]), L(k.outputs[0], n.inputs["Vector"])
        return n.outputs[0]

    def ramp(x, lo, hi):
        r = N("ShaderNodeMapRange")
        r.inputs["From Min"].default_value, r.inputs["From Max"].default_value = lo, hi
        L(x, r.inputs["Value"])
        return r.outputs[0]

    def times(x, k):
        n = N("ShaderNodeMath")
        n.operation = "MULTIPLY"
        n.inputs[1].default_value = k
        L(x, n.inputs[0])
        return n.outputs[0]

    def mix(x, y, f):
        n = N("ShaderNodeMix")
        n.data_type = "RGBA"
        i = {q.identifier: q for q in n.inputs}
        for sock, v in ((i["A_Color"], x), (i["B_Color"], y)):
            if isinstance(v, tuple):
                sock.default_value = (*v, 1)
            else:
                L(v, sock)
        L(f, i["Factor_Float"])
        return next(q for q in n.outputs if q.identifier == "Result_Color")
    c = mix(a, b, ramp(noise(9, 5), 0.35, 0.68))
    thread = noise(260, 2, (1, 1, 0.12))
    cross = noise(260, 2, (0.12, 0.12, 1))
    c = mix(c, tuple(x * 0.62 for x in a), times(ramp(thread, 0.45, 0.75), 0.55 * weave))
    c = mix(c, tuple(min(1, x * 1.5 + 0.02) for x in b), times(ramp(cross, 0.5, 0.8), 0.40 * weave))
    xyz = N("ShaderNodeSeparateXYZ")
    L(where, xyz.inputs[0])
    low, spots = ramp(xyz.outputs["Z"], high, low), ramp(noise(22, 6), 0.42, 0.75)
    both = N("ShaderNodeMath")
    both.operation = "MULTIPLY_ADD"
    L(low, both.inputs[0]), L(spots, both.inputs[1])
    L(times(spots, 0.35), both.inputs[2])
    c = mix(c, (0.40, 0.37, 0.32), times(both.outputs[0], dust))
    L(c, s["Base Color"])
    s["Roughness"].default_value = rough
    bump, add = N("ShaderNodeBump"), N("ShaderNodeMath")
    L(thread, add.inputs[0]), L(cross, add.inputs[1]), L(add.outputs[0], bump.inputs["Height"])
    bump.inputs["Strength"].default_value, bump.inputs["Distance"].default_value = 0.35 * weave, 0.0008
    L(bump.outputs[0], s["Normal"])
    return m


def piping(o, which, half, thick):
    """领口、袖口的包边：沿布的边缘一圈，权重跟布走。袖口调用两次，一次一只"""
    bm = bmesh.new()
    bm.from_mesh(o.data)
    dl, loops, left = bm.verts.layers.deform.verify(), [], {e for e in bm.edges if e.is_boundary}
    while left:
        e = left.pop()
        ring = [e.verts[0], e.verts[1]]
        while True:
            e = next((k for k in ring[-1].link_edges if k in left), None)
            if e is None:
                break
            left.discard(e)
            ring.append(e.other_vert(ring[-1]))
        loops.append(ring[:-1] if ring[0] is ring[-1] else ring)
    mid = lambda r: sum((v.co for v in r), Vector()) / len(r)
    if which == "Collar":
        ring = max(loops, key=lambda r: mid(r).z if abs(mid(r).x) < 0.05 else -1)
    else:
        done = o.get("cuffs", 0)
        ring = max(loops, key=lambda r: mid(r).x * (1 if done == 0 else -1))
        o["cuffs"] = done + 1
    n, P = len(ring), np.array([v.co for v in ring])
    U = np.array([sum((f.normal for f in v.link_faces), Vector()).normalized() for v in ring])
    for _ in range(12):
        P = (np.roll(P, 1, 0) + 2 * P + np.roll(P, -1, 0)) / 4
        U = (np.roll(U, 1, 0) + 2 * U + np.roll(U, -1, 0)) / 4
    U /= np.linalg.norm(U, axis=1, keepdims=True)
    along = np.cross(np.roll(P, -1, 0) - np.roll(P, 1, 0), U)
    along /= np.linalg.norm(along, axis=1, keepdims=True)
    rows = []
    for i, v in enumerate(ring):
        row = []
        for j in range(10):
            b = 2 * math.pi * j / 10
            q = bm.verts.new(P[i] + U[i] * (0.0006 + thick * math.cos(b)) + along[i] * half * math.sin(b))
            for g, w in v[dl].items():
                q[dl][g] = w
            row.append(q)
        rows.append(row)
    new_faces = [bm.faces.new((rows[i][j], rows[(i + 1) % n][j], rows[(i + 1) % n][(j + 1) % 10], rows[i][(j + 1) % 10])) for i in range(n) for j in range(10)]
    for f in new_faces:
        f.smooth = True
    bmesh.ops.recalc_face_normals(bm, faces=new_faces)
    bm.to_mesh(o.data)
    bm.free()


def drape(clothes, solid, pose, last=66, there=36):
    """身体从初始姿势走到干活的姿势，布料跟着落下来。之后布料停在摆好的姿势里，由 unpose 还原"""
    s = bpy.context.scene
    human.pose({n: (0, 0, 0) for n in human.person.names}, 1)
    pose(there)
    s.frame_start, s.frame_end = 1, last
    s.frame_set(there)
    points = lambda o: np.array([v.co for v in o.data.vertices])  # noqa: E731
    key = [last, there, *[np.array(b.matrix) for b in human.rig.pose.bones], *[points(o) for o in solid]]
    for o, (pins, grow, own) in clothes.items():
        key += [o.name, points(o), np.asarray(pins(points(o)), float), grow, own]

    def fall():
        for body in solid:
            body.modifiers.new("Collision", "COLLISION")
            body.collision.thickness_outer, body.collision.cloth_friction = 0.004, 12
        for o, (pins, grow, own) in clothes.items():
            g = o.vertex_groups.new(name="pin")
            V = np.array([v.co for v in o.data.vertices])
            for k, w in enumerate(pins(V)):
                if w > 0:
                    g.add((k,), float(w), "REPLACE")
            m = o.modifiers.new("Cloth", "CLOTH")
            k = m.settings
            k.quality, k.mass, k.air_damping = 5, 0.25, 1.5
            k.tension_stiffness = k.compression_stiffness = 14
            k.shear_stiffness, k.bending_stiffness = 5, 0.35
            k.tension_damping = k.compression_damping = 6
            k.vertex_group_mass, k.shrink_min = "pin", -grow
            m.collision_settings.distance_min, m.collision_settings.collision_quality = 0.004, 2
            m.collision_settings.use_self_collision, m.collision_settings.self_distance_min = own, 0.003
            m.point_cache.frame_start, m.point_cache.frame_end = 1, last
        t0 = time.time()
        for f in range(1, last + 1):
            s.frame_set(f)
        print("cloth:", {o.name: len(o.data.vertices) for o in clothes}, f"{time.time() - t0:.0f} s")
        dg = bpy.context.evaluated_depsgraph_get()
        out = {"bone " + b.name: np.array(b.matrix @ b.bone.matrix_local.inverted()) for b in human.rig.evaluated_get(dg).pose.bones}
        from mathutils.bvhtree import BVHTree
        d = solid[0].evaluated_get(dg)
        e, group = d.to_mesh(), {g.index: g.name for g in solid[0].vertex_groups}
        limb = lambda v, names: max(("left", "", "right"), key=lambda s: sum(g.weight for g in v.groups if (names[g.group].split("_")[0] if "arm" in names[g.group] or "hand" in names[g.group] else "") == s))
        part_of, points = [limb(v, group) for v in e.vertices], [v.co.copy() for v in e.vertices]
        skin = {s: BVHTree.FromPolygons(points, [q.vertices[:] for q in e.polygons if any(part_of[i] == s for i in q.vertices)]) for s in ("left", "", "right")}
        for o in clothes:
            e = o.evaluated_get(dg).to_mesh()
            V = np.array([v.co for v in e.vertices])
            E = np.array([k.vertices[:] for k in e.edges])
            E = np.concatenate([E, E[:, ::-1]])
            names = {g.index: g.name if g.name != "pin" else "" for g in o.vertex_groups}
            own = [limb(v, names) for v in o.data.vertices]  # 袖子只看胳膊，衣身只看躯干：不会被推到另一侧
            count, fixed = np.maximum(np.bincount(E[:, 0], minlength=len(V)), 1)[:, None], 0
            for turn in range(5):  # 夹在胳膊和身体之间、被挤进皮肤的布：推回皮肤外面，再抹平
                bad = np.zeros(len(V))
                for i, x in enumerate(V):
                    at, n, _, _ = skin[own[i]].find_nearest(x)
                    gap = (Vector(x) - at).dot(n)
                    if -0.05 < gap < 0.0035:
                        V[i], bad[i] = at + n * 0.005, 1
                fixed = max(fixed, int(bad.sum()))
                if turn == 4:
                    break
                near = np.minimum(bad + np.bincount(E[:, 0], bad[E[:, 1]], len(V)), 1)[:, None]
                V = V + near * 0.5 * (np.stack([np.bincount(E[:, 0], V[E[:, 1], k], len(V)) for k in range(3)], 1) / count - V)
            print(o.name, "points pushed out of the body:", fixed)
            out[o.name] = V
        for body in solid:
            body.modifiers.remove(body.modifiers["Collision"])
        for o in clothes:
            o.modifiers.remove(o.modifiers["Cloth"])
            o.vertex_groups.remove(o.vertex_groups["pin"])
        return out
    got = remember(key, fall)
    for o in clothes:
        o.data.vertices.foreach_set("co", got[o.name].ravel())
        o.data.update()
    M = {k[5:]: v for k, v in got.items() if k.startswith("bone ")}
    human.rig.animation_data_clear()
    s.frame_end = 1
    return M


def iron(o):
    """叠得太紧的褶子（点的法线背对着面，画面上是浅色碎点）抚平"""
    b = bmesh.new()
    b.from_mesh(o.data)
    for _ in range(12):
        b.normal_update()
        bad = {v for f in b.faces for v in f.verts if v.normal.dot(f.normal) < 0.15}
        if not bad:
            break
        bad |= {e.other_vert(v) for v in bad for e in v.link_edges}
        bmesh.ops.smooth_vert(b, verts=[v for v in bad if not v.is_boundary], factor=0.5, use_axis_x=True, use_axis_y=True, use_axis_z=True)
    b.to_mesh(o.data)
    b.free()
    o.data.update()


def unpose(o, M):
    """从摆好的姿势还原到骨骼的初始姿势；法线也一起还原（初始姿势里的布是扭着的，按它算出的法线不对）"""
    n = len(o.data.vertices)
    V, N, A = np.empty(n * 3), np.empty(n * 3), np.zeros((n, 4, 4))
    o.data.vertices.foreach_get("co", V)
    o.data.vertex_normals.foreach_get("vector", N)
    names = {g.index: g.name for g in o.vertex_groups}
    for v in o.data.vertices:
        for g in sorted(((g.weight, g.group) for g in v.groups), reverse=True)[4:]:  # GLB 每个点只存四根骨骼
            o.vertex_groups[g[1]].remove([v.index])
        A[v.index] = sum(M[names[g.group]] * g.weight for g in v.groups) / sum(g.weight for g in v.groups)
    V = np.linalg.solve(A, np.c_[V.reshape(-1, 3), np.ones(n)][..., None])[:, :3, 0]
    N = np.linalg.solve(A[:, :3, :3], N.reshape(-1, 3)[..., None])[..., 0]
    o.data.vertices.foreach_set("co", V.ravel())
    o.data.update()
    o.data.normals_split_custom_set_from_vertices((N / np.linalg.norm(N, axis=1, keepdims=True)).tolist())
