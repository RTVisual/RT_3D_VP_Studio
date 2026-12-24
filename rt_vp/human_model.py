"""RT 3D VP Studio — a person out of GNM's measurements (0.9.3), numpy only.

GNM (https://github.com/google/GNM, Apache-2.0) is a statistical model of real people: one net of points for body, head,
hands, eyes, teeth and tongue, and the directions in which people differ. This file turns a short specification into
such a person and into a sheet of measurements that every modelling backend reads: where the joints and the parts of the
face are, how wide and how round the body is at the chest, the waist, the wrist, and what is usual among people.

    p = Person(folder, {"group": "asian", "gender": "male", "height": 1.68, "build": -0.5, "seed": 3,
                        "measures": {"waist": 0.78, "nose_width": 0.036}})
    p.sheet()   -> dict (metres, Y up, front +Z, the person's left is +x, soles on y = 0)

Wanted measurements are solved for: of all people who have them, the one closest to the person drawn by the other values.
It runs where numpy is (Blender's Python, the sand3d environment), never in RTVP's own process.
"""
import json
import os

import numpy as np

GROUPS = {"middle_eastern": 0, "asian": 1, "white": 2, "black": 3}
GENDERS = {"female": 0, "male": 1}
EXPRESSIONS = ("surprise", "disgust", "suck", "compress_face", "stretch_face", "happy", "squint", "platysma", "blow", "funneler",
               "smile_wide", "corners_down", "pucker", "wink_left", "wink_right", "mouth_left", "mouth_right", "lips_roll_in", "snarl",
               "tongue_center")
KEYS = ("group", "gender", "seed", "variety", "height", "build", "measures", "expressions", "skin")
TORSO = ("hips", "spine_1", "spine_2", "spine_3", "neck", "left_shoulder", "right_shoulder", "left_thigh", "right_thigh")
# name: from joint, to joint, how far along, the parts it may cut, level (else square to the bone)
SECTIONS = {
    "neck": ("neck", "head", 0.45, ("neck", "head", "spine_3", "left_shoulder", "right_shoulder"), False),
    "chest": ("spine_3", "neck", 0.30, TORSO, True), "waist": ("spine_2", "spine_3", 0.15, TORSO, True),
    "hips": ("hips", "spine_1", 0.0, TORSO, True),
    "upper_arm": ("left_upper_arm", "left_lower_arm", 0.5, ("left_upper_arm", "left_lower_arm"), False),
    "forearm": ("left_lower_arm", "left_hand", 0.25, ("left_upper_arm", "left_lower_arm"), False),
    "wrist": ("left_lower_arm", "left_hand", 0.94, ("left_lower_arm", "left_hand"), False),
    "thigh": ("left_thigh", "left_calf", 0.35, ("left_thigh", "left_calf"), False),
    "calf": ("left_calf", "left_foot", 0.30, ("left_thigh", "left_calf"), False),
    "ankle": ("left_calf", "left_foot", 0.90, ("left_calf", "left_foot"), False)}
LENGTHS = {"shoulders": ("left_upper_arm", "right_upper_arm"), "upper_arm_length": ("left_upper_arm", "left_lower_arm"),
           "forearm_length": ("left_lower_arm", "left_hand"), "thigh_length": ("left_thigh", "left_calf"),
           "calf_length": ("left_calf", "left_foot"), "hand_length": ("left_hand", "left_hand_middle_4"),
           "torso_length": ("hips", "neck")}
# the 68 usual points of a face; right and left are the person's own
FACE = {"face_width": (1, 15), "jaw_width": (4, 12), "eye_distance": (39, 42), "eye_width": (42, 45), "brow_to_eye": (24, 44),
        "nose_length": (27, 33), "nose_width": (31, 35), "mouth_width": (48, 54), "upper_lip": (51, 62), "lower_lip": (66, 57),
        "philtrum": (33, 51), "chin": (57, 8), "face_height": (27, 8)}
MARKS = {"chin": 8, "nose_root": 27, "nose_tip": 30, "nose_base": 33, "mouth_right": 48, "mouth_left": 54, "lip_top": 51, "lip_bottom": 57,
         "right_eye_outer": 36, "right_eye_inner": 39, "left_eye_inner": 42, "left_eye_outer": 45, "right_brow": 19, "left_brow": 24,
         "right_temple": 0, "left_temple": 16}


def bone(n):
    """GNM's joint names -> names every humanoid tool understands (RTVP's pose pass reads left_leg as the lower leg)."""
    for a, b in (("arm", "upper_arm"), ("elbow", "lower_arm"), ("leg", "thigh"), ("knee", "calf")):
        if n in ("left_" + a, "right_" + a):
            return n.replace("_" + a, "_" + b)
    return n


def check(spec):
    """-> the specification with everything named, or ValueError saying what is wrong"""
    if not isinstance(spec, dict):
        raise ValueError('a person is a JSON object, e.g. {"group": "asian", "gender": "male", "height": 1.7}')
    bad = [k for k in spec if k not in KEYS]
    if bad:
        raise ValueError(f"unknown: {', '.join(map(str, bad))}; a person has {', '.join(KEYS)}")
    out = {"group": spec.get("group"), "gender": spec.get("gender"), "seed": int(spec.get("seed") or 0), "variety": 0.7, "height": None,
           "build": 0.0, "measures": {}, "expressions": list(spec.get("expressions") or []), "skin": spec.get("skin") or "#c99a7c"}
    for k, known in (("group", GROUPS), ("gender", GENDERS)):
        if out[k] is not None and out[k] not in known:
            raise ValueError(f"{k} is one of {', '.join(known)} (or left out: people in general)")
    for k, lo, hi in (("variety", 0, 2), ("height", 1.35, 2.4), ("build", -3, 4)):
        if spec.get(k) is not None:
            out[k] = float(spec[k])
            if not lo <= out[k] <= hi:
                raise ValueError(f"{k} {out[k]}: {lo} to {hi} (GNM knows adults only)")
    known = [*SECTIONS, "head", *LENGTHS, *FACE]
    for k, v in (spec.get("measures") or {}).items():
        if k not in known or not float(v) > 0:
            raise ValueError(f"measures.{k}: a length in metres for one of {', '.join(known)}")
        out["measures"][k] = float(v)
    for e in out["expressions"]:
        if e not in EXPRESSIONS + ("blink",):
            raise ValueError(f"expression {e}: one of blink, {', '.join(EXPRESSIONS)}")
    if not (isinstance(out["skin"], str) and len(out["skin"]) == 7 and out["skin"][0] == "#" and all(c in "0123456789abcdefABCDEF" for c in out["skin"][1:])):
        raise ValueError("skin is a colour like #c99a7c")
    return out


def _decode(file, *inputs):
    x = np.concatenate(inputs, axis=-1).astype("f4")
    with np.load(file, allow_pickle=False) as d:
        for i, a in enumerate(d["activations"]):
            x = x @ d[f"kernel_{i}"] + d[f"bias_{i}"]
            if a == "relu":
                x = np.maximum(x, 0)
    return x


def _same_points(b, h, folder):
    """Which point of the body model is which of the head model: they share how expressions move a point; the points nothing tells apart
    are found by walking the net from known ones. -1: no partner. Worked out once, then kept."""
    file = os.path.join(folder, "head_to_body.npy")
    if os.path.isfile(file):
        return np.load(file)
    key = lambda E: [r.tobytes() for r in E.transpose(1, 0, 2).reshape(E.shape[1], -1)]  # noqa: E731
    seen = {}
    for i, k in enumerate(key(b["expression_basis"])):
        seen.setdefault(k, []).append(i)
    m = np.array([seen[k][0] if len(seen.get(k, ())) == 1 else -1 for k in key(h["expression_basis"])])
    edge = {(q[i], q[(i + 1) % 4]): q for q in b["quads"].tolist() for i in range(4)}
    more, Q = True, h["quads"].tolist()
    while more:
        more = False
        for q in Q:
            k = [m[v] for v in q]
            i = next((i for i in range(4) if k[i] >= 0 and k[(i + 1) % 4] >= 0), None)
            other = edge.get((k[i], k[(i + 1) % 4])) if i is not None and min(k) < 0 else None
            if other:
                j = other.index(k[i])
                for s in range(4):
                    m[q[(i + s) % 4]] = other[(j + s) % 4]
                more = True
    part = f"{file[:-4]}.{os.getpid()}.npy"
    np.save(part, m)
    os.replace(part, file)
    return m


def _hull(P):
    """Indices of the outline of points in a plane, counter-clockwise."""
    o = np.lexsort((P[:, 1], P[:, 0])).tolist()
    turn = lambda a, b, c: (P[b, 0] - P[a, 0]) * (P[c, 1] - P[a, 1]) - (P[b, 1] - P[a, 1]) * (P[c, 0] - P[a, 0])  # noqa: E731
    out = []
    for run in (o, o[::-1]):
        half = []
        for i in run:
            while len(half) > 1 and turn(half[-2], half[-1], i) <= 0:
                half.pop()
            half.append(i)
        out += half[:-1]
    return out


class Person:
    def __init__(p, folder, spec):
        p.spec = s = check(spec)
        b, h = (np.load(os.path.join(folder, f), allow_pickle=False) for f in ("gnm_body.npz", "gnm_head.npz"))
        p.T, p.quads, p.uv = b["template_vertex_positions"].astype("f8"), b["quads"], b["quad_uvs"]
        p.names, p.parent = [bone(str(x)) for x in b["joint_names"]], b["joint_parent_indices"].tolist()
        p.weights = b["skinning_weights"]
        p.groups = {str(n): g for n, g in zip(b["vertex_group_names"], b["vertex_groups"])}
        p.skin = p.groups["skin_exterior"] > 0.5
        kinds, idn = {}, [str(x) for x in b["identity_names"]]
        for i, n in enumerate(idn):
            kinds.setdefault(n.split("_")[0], []).append(i)
        BV, BJ, mix = b["vertex_identity_basis"], b["joint_identity_basis"], b["skeletal_pca_mapping"]
        # how people differ, each direction one standard deviation long: 61 of the skeleton, 100 of the body, 8 of the hands, 100 of the face
        sk, rest = kinds["skel"], kinds["body"] + kinds["hand"] + kinds["face"]
        p.B = np.concatenate([np.tensordot(mix, BV[sk], 1), BV[rest]]).astype("f4")
        p.BJ = np.concatenate([np.tensordot(mix, BJ[sk], 1), BJ[rest]]).astype("f4")
        body, face = slice(61, 161), slice(169, 269)
        own = np.array(p.names)[p.weights.argmax(0)]
        E = np.unique(np.sort(np.concatenate([p.quads[:, [i, (i + 1) % 4]] for i in range(4)]), 1), axis=0)
        E = E[p.skin[E].all(1)]
        p.edges = {k: E[np.isin(own[E], v[3]).all(1)] for k, v in SECTIONS.items()}
        p.edges["head"] = E[np.isin(own[E], ("head", "neck")).all(1)]

        rng = np.random.default_rng(s["seed"])
        q = np.zeros(len(p.B))
        q[:61] = rng.normal(size=61) * 0.5 * s["variety"]
        q[body] = rng.normal(size=100) * 0.5 * s["variety"]
        q[61:63] = 0  # the first two are stoutness, and what mostly separates men (-) from women (+): seen in pictures of both
        q[62] = {"male": -1.1, "female": 1.1}.get(s["gender"], 0)
        p.more, p.moreJ = p._face(b, h, folder, rng, q, face)
        p.q = q
        p._stand()
        if s["build"]:  # stouter or slimmer the way people are: along the change of the waist, in standard deviations
            g = p._row(p._girth("waist"))
            g[:61] = g[161:] = 0
            p.q = p.q + s["build"] * g / np.linalg.norm(g)
            p._stand()
        want = {**s["measures"], **({"height": s["height"]} if s["height"] else {})}
        for _ in range(8 if want else 0):
            J = np.array([p._row(p.measure(k)) for k in want])
            r = np.array([v - p.measure(k)[0] for k, v in want.items()])
            if np.abs(r).max() < 5e-5:
                break
            p.q = p.q + J.T @ np.linalg.solve(J @ J.T + 1e-9 * np.eye(len(want)), r)
            p._stand()
        p.missed = {k: round(p.measure(k)[0], 4) for k, v in want.items() if abs(p.measure(k)[0] - v) > 0.002}
        low = p.V[:, 1].min()
        p.V[:, 1] -= low
        p.J[:, 1] -= low
        p.expressions = {e: p._expression(b, folder, e) for e in s["expressions"]}

    def _stand(p):
        p.V = p.T + p.more + np.tensordot(p.q, p.B, 1)
        p.J = p.J0 + p.moreJ + np.tensordot(p.q, p.BJ, 1)

    def _face(p, b, h, folder, rng, q, face):
        """A face of the wanted group from the head model, carried over to the body model: its own directions as far as they go,
        and what is left over (1 mm on average) as a shift of the points, fading out down the neck."""
        s, H, p.J0 = p.spec, h["template_vertex_positions"].astype("f8"), b["template_joint_positions"].astype("f8")
        some = lambda v, n: np.eye(n)[v] if v is not None else np.full(n, 1 / n)  # noqa: E731
        label = np.concatenate([some(GENDERS.get(s["gender"]), 2), some(GROUPS.get(s["group"]), 4)])
        file, HB = os.path.join(folder, "identity_decoder_model.npz"), h["vertex_identity_basis"]
        z = _decode(file, rng.normal(size=64) * s["variety"], label)
        m = p.map = _same_points(b, h, folder)
        with open(os.path.join(folder, "head_sparse_68.txt"), encoding="utf-8") as f:
            R = np.array([[float(x) for x in ln.split()] for ln in f if ln.strip()])
        at, part = R[:, ::2].astype(int), R[:, 1::2]
        # what is usual in this group: the same distances on 400 of its faces
        Z = _decode(file, np.random.default_rng(1).normal(size=(400, 64)), np.tile(label, (400, 1)))
        L = np.einsum("lk,lkc->lc", part, H[at]) + np.einsum("lk,nlkc->nlc", part, np.tensordot(Z, HB[:, at], 1))
        p.usual_face = {k: np.linalg.norm(L[:, i] - L[:, j], axis=1) for k, (i, j) in FACE.items()}
        have = np.nonzero(m >= 0)[0]
        near = lambda v: m[v] if m[v] >= 0 else m[have[np.linalg.norm(H[have] - H[v], axis=1).argmin()]]  # noqa: E731
        p.marks = [([near(v) for v in a], w) for a, w in zip(at, part)]
        d = np.tensordot(z, HB, 1)
        g = {str(n): x > 0.5 for n, x in zip(h["vertex_group_names"], h["vertex_groups"])}
        use = (m >= 0) & g["skin_exterior"] & (H[:, 1] > 0.19)
        P, w = H[use] - H[use].mean(0), np.repeat(np.where(g["hockey_mask"][use], 1.0, 0.4), 3)
        move = np.stack([np.tile(np.eye(3)[k], (len(P), 1)).ravel() for k in range(3)] + [np.cross(np.eye(3)[k], P).ravel() for k in range(3)], 1)
        A = np.c_[p.B[face][:, m[use]].reshape(100, -1).T, move] * w[:, None]
        x = np.linalg.solve(A.T @ A + np.diag(np.r_[np.full(100, len(P) * 1e-8), np.zeros(6)]), A.T @ (d[use].ravel() * w))
        q[face] = x[:100]
        Q = H - H[use].mean(0)
        left = d - (x[100:103] + np.cross(np.tile(x[103:106], (len(Q), 1)), Q))
        left[have] -= np.tensordot(q[face], p.B[face][:, m[have]], 1)
        t = np.clip((H[:, 1] - 0.15) / 0.06, 0, 1)
        left *= (t * t * (3 - 2 * t))[:, None]
        out, J = np.zeros_like(p.T), np.zeros_like(p.J0)
        out[m[have]] = left[have]
        lost = np.setdiff1d(np.nonzero(p.groups["head"] > 0.5)[0], m[have])
        for v in lost:  # points without a partner follow the nearest one that has
            out[v] = out[m[have[np.linalg.norm(p.T[m[have]] - p.T[v], axis=1).argmin()]]]
        for e in ("left_eye", "right_eye"):
            J[p.names.index(e)] = out[p.groups[e] > 0.5].mean(0)
        return out, J

    def _expression(p, b, folder, name):
        n = [str(x) for x in b["expression_names"]]
        one = lambda e: _decode(os.path.join(folder, "expression_decoder_model.npz"), np.zeros(p._latent(folder)), np.eye(20)[EXPRESSIONS.index(e)])  # noqa: E731
        if name == "blink":  # both winks, only what the eyes do
            z = sum(one(f"wink_{k}") * [x.startswith(f"{k}_eye") for x in n] for k in ("left", "right"))
        else:
            z = one(name)
        return np.tensordot(z, b["expression_basis"], 1)

    @staticmethod
    def _latent(folder):
        with np.load(os.path.join(folder, "expression_decoder_model.npz"), allow_pickle=False) as d:
            return int(d["latent_dim"])

    # ------------------------------------------------------------------ measuring: value, and how it changes with every point and joint
    def _row(p, m):
        _, v, cv, j, cj = m
        return (np.einsum("kc,qkc->q", cv, p.B[:, v]) if len(v) else 0) + (np.einsum("kc,qkc->q", cj, p.BJ[:, j]) if len(j) else 0)

    def cut(p, name):
        """The body cut across at a named place -> edges and where on them, outline points in order, middle, direction."""
        if name == "head":  # above the brows and the ears
            c, n = (p.mark(19) + p.mark(24)) / 2 + (0, 0.015, 0), np.array((0.0, 1, 0))
        else:
            a, b, f, _, level = SECTIONS[name]
            a, b = p.J[p.names.index(a)], p.J[p.names.index(b)]
            c, n = a + f * (b - a), np.array((0.0, 1, 0)) if level else (b - a) / np.linalg.norm(b - a)
        E = p.edges[name]
        d = (p.V[E] - c) @ n
        k = np.nonzero(d[:, 0] * d[:, 1] < 0)[0]
        E, t = E[k], d[k, 0] / (d[k, 0] - d[k, 1])
        P = p.V[E[:, 0]] * (1 - t)[:, None] + p.V[E[:, 1]] * t[:, None]
        u = np.cross(n, (0, 0, 1.0))
        u /= np.linalg.norm(u)
        o = _hull(np.c_[P @ u, P @ np.cross(n, u)])
        return E[o], t[o], P[o], c, n

    def _girth(p, name):
        E, t, P, _, _ = p.cut(name)
        a, b = P - np.roll(P, 1, 0), P - np.roll(P, -1, 0)
        la, lb = np.linalg.norm(a, axis=1), np.linalg.norm(b, axis=1)
        g = a / la[:, None] + b / lb[:, None]
        return la.sum(), E.T.ravel(), np.concatenate([g * (1 - t)[:, None], g * t[:, None]]), [], None

    def mark(p, i):
        v, w = p.marks[i]
        return w @ p.V[v]

    def measure(p, name):
        if name == "height":
            v = np.array([np.where(p.skin, p.V[:, 1], -9).argmax(), p.V[:, 1].argmin()])
            return p.V[v[0], 1] - p.V[v[1], 1], v, np.array(((0, 1.0, 0), (0, -1.0, 0))), [], None
        if name in LENGTHS:
            j = [p.names.index(k) for k in LENGTHS[name]]
            d = p.J[j[0]] - p.J[j[1]]
            n = np.linalg.norm(d)
            return n, [], None, j, np.array((d / n, -d / n))
        if name in FACE:
            (a, wa), (b, wb) = (p.marks[i] for i in FACE[name])
            d = wa @ p.V[a] - wb @ p.V[b]
            n = np.linalg.norm(d)
            return n, np.r_[a, b], np.concatenate([np.outer(wa, d / n), -np.outer(wb, d / n)]), [], None
        return p._girth(name)

    def sheet(p):
        r = lambda x: [round(float(v), 4) for v in x]  # noqa: E731
        out = dict(spec=p.spec, units="metres, Y up, front +Z, the person's left is +x, soles on y = 0", joints={n: r(j) for n, j in zip(p.names, p.J)},
                   landmarks={**{k: r(p.mark(i)) for k, i in MARKS.items()}, "head_top": r(p.V[np.where(p.skin, p.V[:, 1], -9).argmax()]),
                              "left_ear": r(p.V[(p.groups["ears"] > 0.5) & (p.V[:, 0] > 0)].mean(0)),
                              "right_ear": r(p.V[(p.groups["ears"] > 0.5) & (p.V[:, 0] < 0)].mean(0))}, sections={}, measures={}, unusual=[])
        for k in ("head", *SECTIONS):
            _, _, P, c, n = p.cut(k)
            mid = (P.max(0) + P.min(0)) / 2
            s = np.linalg.norm(np.roll(P, -1, 0) - P, axis=1)
            along = np.r_[0, np.cumsum(s)]
            ring = np.stack([np.interp(np.arange(48) / 48 * along[-1], along, np.r_[P[:, i], P[:1, i]]) for i in range(3)], 1)
            u = np.cross(n, (0, 0, 1.0))
            u /= np.linalg.norm(u)
            out["sections"][k] = dict(center=r(mid), direction=r(n), width=round(float(np.ptp(P @ u)), 4), depth=round(float(np.ptp(P @ np.cross(n, u))), 4),
                                      girth=round(float(s.sum()), 4), outline=[r(x) for x in ring])
        V, J = p.V, p.J  # the middle of the usual range of a body: the same gender, nothing else special
        mean = np.zeros(len(p.q))
        mean[62] = p.q[62] if p.spec["gender"] else 0
        now = {k: p.measure(k) for k in ("height", "head", *SECTIONS, *LENGTHS, *FACE)}
        p.V, p.J = p.T + np.tensordot(mean, p.B, 1), p.J0 + np.tensordot(mean, p.BJ, 1)
        for k, m in now.items():
            if k in FACE:
                mid, sd = p.usual_face[k].mean(), p.usual_face[k].std()
            else:
                a = p.measure(k)
                mid, sd = a[0], np.linalg.norm(p._row(a))
            out["measures"][k] = dict(value=round(float(m[0]), 4), usual=[round(float(mid - 2 * sd), 4), round(float(mid + 2 * sd), 4)])
            if abs(m[0] - mid) > 3 * sd:
                out["unusual"].append(k)
        p.V, p.J = V, J
        if p.missed:
            out["missed"] = p.missed
        return out


if __name__ == "__main__":  # human_model.py <data folder> <specification.json> <sheet.json>
    import sys
    data, wanted, to = sys.argv[-3:]  # the last three: Blender has arguments of its own before them
    with open(wanted, encoding="utf-8") as f:
        person = Person(data, json.load(f))
    with open(to, "w", encoding="utf-8") as f:
        json.dump(person.sheet(), f, ensure_ascii=False)
