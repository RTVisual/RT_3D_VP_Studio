"""A person's clothes patterns, hair, poses and hands: use("people"), needs the op's `human`.
BODY its points (Z up), J its joints, SKIN / is_on("left_hand", ...) masks over the points
shell()  a piece of clothing cut from the skin, `off` metres away from it, cut off by planes;  hull()  the widest outline at a height
on_skin() random places on the skin of the head;  hairs()  hair from such places
Pose     bones by directions in the world: set / turn / total, P joints, T turns, key(frame) writes it to the skeleton
grasp()  arm and hand around a handle through `at` along `axis` (little finger -> thumb);  in_hand()  a part held by a hand"""
import math

B = use("basics")
unit, new, normals, smooth01 = B.unit, B.new, B.normals, B.smooth01
p, rng = human.person, np.random.default_rng(7)
up = lambda P: np.stack([P[..., 0], -P[..., 2], P[..., 1]], -1)
BODY, BONES = up(p.V), {n: i for i, n in enumerate(p.names)}
J = {n: up(p.J)[i] for n, i in BONES.items()}
WHO = np.array(p.names)[p.weights.argmax(0)]
SKIN = p.skin
SIDES = (("left", 1), ("right", -1))
is_on = lambda *names: np.isin(WHO, [n for n in p.names if n.startswith(names)])


def hull(z, reach, on):
    """横断面的凸包，按方向给半径（180 个方向）"""
    q = BODY[on & (abs(BODY[:, 2] - z) < 0.02)][:, :2] - (0, human.at("hips")[1])
    a = np.arange(180) / 180 * 2 * math.pi
    D = np.stack([np.cos(a), np.sin(a)], 1)
    h = (q @ D.T).max(0) + reach
    c = np.cos(a[:, None] - a[None, :])
    return np.where(c > 0.2, h[None, :] / np.maximum(c, 0.2), 9).min(1)


def shell(name, on, off, cuts, mat, dense=1, even=10, neck=None):
    """皮肤上 `on` 的部分向外放 off（每点一个距离），用平面裁边：cuts = [(点, 去掉哪一侧的方向)]；neck = 领口的椭圆 (x, y, a, b)"""
    if neck:
        far = np.hypot((BODY[:, 0] - neck[0]) / neck[2], (BODY[:, 1] - neck[1]) / neck[3])
        chin = (BODY[:, 1] < neck[1] - 0.03) & (BODY[:, 2] > J["neck"][2] + 0.03)
        on = on & ((far > 1) | (BODY[:, 2] < J["neck"][2] - 0.12)) & ~chin
    Q = p.quads[on[p.quads].all(1)]
    E = np.concatenate([Q[:, [i, (i + 1) % 4]] for i in range(4)])
    E = np.concatenate([E, E[:, ::-1]])
    n, V = np.maximum(np.bincount(E[:, 0], minlength=len(BODY)), 1)[:, None], BODY.copy()
    for _ in range(even):  # 肌肉、肚脐不透到衣服上
        V = (V + np.stack([np.bincount(E[:, 0], V[E[:, 1], k], len(V)) for k in range(3)], 1) / n) / 2
    off = np.broadcast_to(off, len(V)).astype(float)
    for _ in range(even):
        off = (off + np.bincount(E[:, 0], off[E[:, 1]], len(V)) / n[:, 0]) / 2
    V = V + normals(V, Q) * off[:, None]
    if neck:  # 领口的点移到椭圆上，边就齐了
        edge = np.sort(np.concatenate([Q[:, [i, (i + 1) % 4]] for i in range(4)]), 1)
        edge, times = np.unique(edge, axis=0, return_counts=True)
        rim = np.unique(edge[times == 1])
        rim = rim[(BODY[rim, 2] > J["neck"][2] - 0.12) & (far[rim] < 1.6)]
        V[rim, :2] = np.array(neck[:2]) + (V[rim, :2] - neck[:2]) / np.hypot((V[rim, 0] - neck[0]) / neck[2], (V[rim, 1] - neck[1]) / neck[3])[:, None]
    used = np.unique(Q)
    at = np.full(len(V), -1)
    at[used] = np.arange(len(used))
    o = new(name, V[used], at[Q], mat)
    bm = bmesh.new()
    bm.from_mesh(o.data)
    for where, away in cuts:
        bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=Vector(where), plane_no=Vector(away), clear_outer=True)
    if dense:
        bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=dense, use_grid_fill=True, smooth=0.0)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    for f in bm.faces:
        f.smooth = True
    bm.to_mesh(o.data)
    bm.free()
    return o


def on_head():
    from mathutils.bvhtree import BVHTree
    Q = p.quads[(SKIN & is_on("head", "neck"))[p.quads].all(1)]
    return BVHTree.FromPolygons(BODY.tolist(), Q.tolist())


def on_skin(inside, count):
    """count 个随机的皮肤点，只取 inside(P) 为真的地方"""
    Q = p.quads[(SKIN & is_on("head", "neck"))[p.quads].all(1)]
    Q = Q[inside(BODY[Q].mean(1))]
    area = np.linalg.norm(np.cross(BODY[Q[:, 2]] - BODY[Q[:, 0]], BODY[Q[:, 3]] - BODY[Q[:, 1]]), axis=1)
    k, u, v = Q[rng.choice(len(Q), count, p=area / area.sum())], rng.random((count, 1)), rng.random((count, 1))
    return (BODY[k[:, 0]] * (1 - u) + BODY[k[:, 1]] * u) * (1 - v) + (BODY[k[:, 3]] * (1 - u) + BODY[k[:, 2]] * u) * v


def hairs(name, roots, flow, length, radius, hang, mat, wild=0.18, steps=6):
    """roots (n,3)、flow (n,3) 贴着皮肤的走向、每根的长度；hang：越长越往下垂"""
    tree, P = on_head(), []
    for r, f, l in zip(roots, flow, length):
        at, nrm, _, _ = tree.find_nearest(Vector(r))
        nrm = np.array(nrm)
        f = unit(f - nrm * (f @ nrm) + rng.normal(0, wild, 3))
        q, d = np.array(at) - nrm * 0.0004, unit(f + nrm * 0.45)
        for k in range(steps):
            P.append(q.copy())
            d = unit(d + np.array([0, 0, -hang]) / steps - nrm * 0.45 / steps)
            q = q + d * l / (steps - 1)
    P = np.array(P)
    h = bpy.data.hair_curves.new(name)
    h.add_curves([steps] * len(roots))
    h.position_data.foreach_set("vector", P.astype("f4").ravel())
    thin = np.tile(np.linspace(1, 0.25, steps), len(roots)) * radius
    h.attributes.new("radius", "FLOAT", "POINT").data.foreach_set("value", thin.astype("f4"))
    h.materials.append(mat)
    o = bpy.data.objects.new(name, h)
    bpy.context.scene.collection.objects.link(o)
    return o


class Pose:
    """按世界方向摆骨骼：T 每根骨头的总转动，P 关节位置"""
    def __init__(self):
        self.T, self.P, self.R = {}, {}, {n: np.eye(3) for n in p.names}
        self.set(p.names[0], np.eye(3))

    def set(self, n, R):
        self.R[n] = R
        for n in p.names[BONES[n]:]:  # 父在前，子在后
            k = p.parent[BONES[n]]
            T0, P0, J0 = (self.T[p.names[k]], self.P[p.names[k]], J[p.names[k]]) if k >= 0 else (np.eye(3), J[n], J[n])
            self.T[n], self.P[n] = T0 @ self.R[n], P0 + T0 @ (J[n] - J0)

    def turn(self, n, x=0, y=0, z=0):
        self.set(n, np.array(Matrix.Rotation(math.radians(z), 3, "Z") @ Matrix.Rotation(math.radians(y), 3, "Y") @ Matrix.Rotation(math.radians(x), 3, "X")))

    def total(self, n, T):
        self.set(n, self.T[p.names[p.parent[BONES[n]]]].T @ T)

    def key(self, frame=None):
        human.pose({n: [math.degrees(a) for a in Matrix(R).to_euler("XYZ")] for n, R in self.R.items()}, frame)


about = lambda axis, deg: np.array(Matrix.Rotation(math.radians(deg), 3, Vector(axis)))
frame3 = lambda a, b: np.stack([a, b, np.cross(a, b)], 1)
THUMB = ((0.655, 0.245, 0.715), (0.855, -0.23, 0.46), (0.89, -0.45, -0.065))  # 压在食指外侧，每节弯约 34 度，不进柄里


def grasp(q, side, at, axis, out, elbow, curl=(62, 88, 48), spread=0.024):
    """手握住一根过 `at`、方向 axis（小指 -> 拇指）的柄；out：手指根大致朝哪；elbow：肘往哪边"""
    f, w, n = human.hand(side)
    w1 = unit(axis)
    f1 = unit(np.asarray(out, float) - w1 * (w1 @ out))
    hand = frame3(f1, w1) @ frame3(f, w).T
    knuckles = (J[f"{side}_hand_index_1"] + J[f"{side}_hand_pinky_1"]) / 2 - J[f"{side}_hand"]
    wrist = np.asarray(at) - hand @ (knuckles - f * 0.006 + n * spread)
    A, B, C = J[f"{side}_upper_arm"], J[f"{side}_lower_arm"], J[f"{side}_hand"]
    S, a, b = q.P[f"{side}_upper_arm"], np.linalg.norm(B - A), np.linalg.norm(C - B)
    d = np.linalg.norm(wrist - S)
    if d > (a + b) * 0.995:
        print(f"{side} hand: {100 * (d - a - b):.1f} cm out of reach")
    D, d = unit(wrist - S), min(d, (a + b) * 0.995)
    x = (a * a - b * b + d * d) / (2 * d)
    pole = np.asarray(elbow, float)
    E = S + D * x + unit(pole - D * (D @ pole)) * math.sqrt(max(a * a - x * x, 0))
    u0, v0, u1, v1 = unit(B - A), unit(C - B), unit(E - S), unit(wrist - E)
    m0, m1 = unit(np.cross(u0, v0)), unit(np.cross(u1, v1))
    q.total(f"{side}_upper_arm", frame3(u1, m1) @ frame3(u0, m0).T)
    low = frame3(v1, m1) @ frame3(v0, m0).T
    r = Matrix(low.T @ hand).to_quaternion()  # 手腕相对前臂的扭转，六成给前臂
    twist = 2 * math.atan2(np.dot((r.x, r.y, r.z), v0), r.w)
    twist = (twist + math.pi) % (2 * math.pi) - math.pi
    q.total(f"{side}_lower_arm", low @ about(v0, math.degrees(twist) * 0.6))
    q.total(f"{side}_hand", hand)
    k = np.cross(f, n)
    for i, finger in enumerate(("index", "middle", "ring", "pinky")):
        d = J[f"{side}_hand_{finger}_2"] - J[f"{side}_hand_{finger}_1"]
        together = about(n, 0.8 * math.degrees(math.atan2(np.cross(d, f) @ n, d @ f)))  # 张开的手指先并拢
        for j in range(3):
            q.set(f"{side}_hand_{finger}_{j + 1}", about(k, curl[j]) @ (together if j == 0 else np.eye(3)))
    before = np.eye(3)  # 拇指从另一边绕过柄，压在手指上：(手指方向, 小指 -> 拇指, 手心方向)
    for j, (a1, a2, a3) in enumerate(THUMB):
        bone = unit(J[f"{side}_hand_thumb_{j + 2}"] - J[f"{side}_hand_thumb_{j + 1}"])
        to = unit(f * a1 + w * a2 + n * a3)
        turn = np.array(Vector(bone).rotation_difference(Vector(to)).to_matrix())
        q.set(f"{side}_hand_thumb_{j + 1}", before.T @ turn)
        before = turn


def in_hand(o, q, side, at, z, y):
    """零件（原点在 at，z 沿柄，y 是另一个方向）换算到骨骼初始姿势，绑在手上"""
    z = unit(z)
    y = unit(np.asarray(y) - z * (z @ y))
    B = np.stack([np.cross(y, z), y, z], 1)
    T, P = q.T[f"{side}_hand"], q.P[f"{side}_hand"]
    V = np.array([o.matrix_world @ v.co for v in o.data.vertices])
    V = (V @ B.T + at - P) @ T + J[f"{side}_hand"]
    o.matrix_world = Matrix()
    o.data.vertices.foreach_set("co", V.ravel())
    o.data.update()
    human.wear(o, bone=f"{side}_hand")
