"""RT 3D VP Studio — numbers about a finished model file (GLB), for every build_model backend (0.9.3): what is wrong with it can be
read instead of looked for in pictures. Only numbers, no verdict: cloth is open on purpose, a wheel sits on its axle.

measure() -> {size, lowest, triangles, parts, and where there is something to say:
    open      {part: edges with a face on one side only}: a hole, or a sheet like cloth and hair
    flipped   {part: share of its surface whose shading looks the other way} or "inside out" for a closed part
    floating  {part: metres to the nearest other part}
    inside    {"A in B": share of A's points inside the closed part B}
    empty     {part: triangles without a surface}}
"""
import json
import struct
import zlib

import numpy as np

TYPES = {5120: "i1", 5121: "u1", 5122: "i2", 5123: "u2", 5125: "u4", 5126: "f4"}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read(path):
    """GLB -> (its JSON, its binary part)"""
    with open(path, "rb") as f:
        return unpack(f.read())


def unpack(raw):
    if raw[:4] != b"glTF":
        raise ValueError("not a GLB file")
    n = struct.unpack_from("<I", raw, 12)[0]
    return json.loads(raw[20:20 + n]), raw[28 + n:]


def write(path, j, blob):
    text = json.dumps(j, separators=(",", ":"), ensure_ascii=False).encode()
    text += b" " * (-len(text) % 4)
    blob += b"\0" * (-len(blob) % 4)
    if blob:
        j["buffers"][0]["byteLength"] = max(j["buffers"][0]["byteLength"], len(blob) - 3)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sIIII", b"glTF", 2, 20 + len(text) + (8 + len(blob) if blob else 0), len(text), 0x4E4F534A) + text)
        if blob:
            f.write(struct.pack("<II", len(blob), 0x004E4942) + blob)


def values(j, blob, i):
    a = j["accessors"][i]
    t, w = np.dtype("<" + TYPES[a["componentType"]]), WIDTH[a["type"]]
    if "bufferView" not in a:
        return np.zeros((a["count"], w))
    v = j["bufferViews"][a["bufferView"]]
    at, step = v.get("byteOffset", 0) + a.get("byteOffset", 0), v.get("byteStride") or t.itemsize * w
    out = np.ndarray((a["count"], w), t, blob, at, (step, t.itemsize))
    return out / np.iinfo(t).max if a.get("normalized") else out


def local(n):
    if "matrix" in n:
        return np.array(n["matrix"], "f8").reshape(4, 4).T
    x, y, z, w = n.get("rotation", (0, 0, 0, 1))
    M = np.eye(4)
    M[:3, :3] = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                          [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                          [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]) * np.array(n.get("scale", (1, 1, 1)))
    M[:3, 3] = n.get("translation", (0, 0, 0))
    return M


def parts(j, blob):
    """[(name, points, triangles, normals or None)] as they stand at rest, in metres"""
    out = []

    def go(i, M):
        n = j["nodes"][i]
        M = M @ local(n)
        if "mesh" in n:
            P, T, N, at = [], [], [], 0
            for p in j["meshes"][n["mesh"]]["primitives"]:
                if p.get("mode", 4) != 4 or "KHR_draco_mesh_compression" in p.get("extensions", {}):
                    continue
                v = np.asarray(values(j, blob, p["attributes"]["POSITION"]), "f8")
                t = values(j, blob, p["indices"]).astype("i8").reshape(-1, 3) if "indices" in p else np.arange(len(v) // 3 * 3).reshape(-1, 3)
                P.append(v)
                T.append(t + at)
                N.append(np.asarray(values(j, blob, p["attributes"]["NORMAL"]), "f8") if "NORMAL" in p["attributes"] else None)
                at += len(v)
            if P:
                P = np.concatenate(P) @ M[:3, :3].T + M[:3, 3]
                N = None if any(x is None for x in N) else np.concatenate(N) @ np.linalg.inv(M[:3, :3])
                T = np.concatenate(T)
                out.append((n.get("name") or j["meshes"][n["mesh"]].get("name") or f"part {len(out)}", P, T if np.linalg.det(M[:3, :3]) > 0 else T[:, ::-1], N))
        for c in n.get("children", []):
            go(c, M)
    for i in j["scenes"][j.get("scene", 0)].get("nodes", []):
        go(i, np.eye(4))
    return out


def box(j, blob):
    P = [p for _, p, _, _ in parts(j, blob)]
    if not P:
        raise ValueError("the file has no triangles (point clouds and Gaussian splats go on the stage with add_object, not as a model)")
    return np.min([p.min(0) for p in P], 0), np.max([p.max(0) for p in P], 0)


def _inside(A, P, T):
    """share of the points A inside the closed surface P, T: rays upward, counted crossings"""
    a, b, c = P[T[:, 0]], P[T[:, 1]], P[T[:, 2]]
    n, left, right = 0, np.minimum(np.minimum(a[:, 0], b[:, 0]), c[:, 0]), np.maximum(np.maximum(a[:, 0], b[:, 0]), c[:, 0])
    for p in A + np.array([1.3e-6, 0, 2.1e-6]):
        near = (left <= p[0]) & (right >= p[0])
        u, v, w = a[near], b[near], c[near]
        side = lambda s, t: (t[:, 0] - s[:, 0]) * (p[2] - s[:, 2]) - (t[:, 2] - s[:, 2]) * (p[0] - s[:, 0])  # noqa: E731, B023
        x, y, z = side(v, w), side(w, u), side(u, v)
        hit = ((x > 0) & (y > 0) & (z > 0)) | ((x < 0) & (y < 0) & (z < 0))
        if hit.any():
            x, y, z = x[hit], y[hit], z[hit]
            n += int(((u[hit, 1] * x + v[hit, 1] * y + w[hit, 1] * z) / (x + y + z) > p[1]).sum() % 2)
    return n / len(A)


def measure(j, blob):
    all_ = parts(j, blob)
    lo, hi = box(j, blob)
    out = {"size": [round(float(x), 3) for x in hi - lo], "lowest": round(float(lo[1]), 3), "triangles": int(sum(len(t) for _, _, t, _ in all_)), "parts": len(all_)}
    if j.get("skins"):
        out["pose"] = "rest"  # measured before the bones move anything
    open_, flipped, empty, closed, boxes = {}, {}, {}, {}, {}
    for name, P, T, N in all_:
        while name in boxes:
            name += "'"
        boxes[name] = (P.min(0), P.max(0), P)
        key = np.round((P - lo) / max(float((hi - lo).max()), 1e-9) * 2e5).astype("i8")  # points at the same place are one point
        key = key @ np.array([1, 1 << 20, 1 << 40])
        W = np.unique(key, return_inverse=True)[1].reshape(-1)[T]
        F = np.cross(P[T[:, 1]] - P[T[:, 0]], P[T[:, 2]] - P[T[:, 0]])
        area = np.linalg.norm(F, axis=1) / 2
        flat = (W[:, 0] == W[:, 1]) | (W[:, 1] == W[:, 2]) | (W[:, 2] == W[:, 0])
        if flat.any():
            empty[name] = int(flat.sum())
        E = np.sort(np.concatenate([W[~flat][:, [0, 1]], W[~flat][:, [1, 2]], W[~flat][:, [2, 0]]]), 1)
        one = int((np.unique(E, axis=0, return_counts=True)[1] == 1).sum())
        if one:
            open_[name] = one
        elif len(T):
            closed[name] = (P, T)
            if float((P[T[:, 0]] * F).sum()) - float((lo * F.sum(0)).sum()) < 0:
                flipped[name] = "inside out"
        if N is not None and name not in flipped and area.sum():
            bad = float(area[(F * N[T].sum(1)).sum(1) < 0].sum() / area.sum())
            if bad > 0.002:
                flipped[name] = round(bad, 3)
    floating, inside = {}, {}
    gap = lambda a, b: float(np.linalg.norm(np.maximum(0, np.maximum(a[0] - b[1], b[0] - a[1]))))  # noqa: E731
    if 1 < len(boxes) <= 200:
        for n, b in boxes.items():
            d = min(gap(b, c) for m, c in boxes.items() if m != n)
            if d > max(0.002, 0.005 * float((hi - lo).max())):
                floating[n] = round(d, 3)
    pairs = [(n, m) for m in closed if len(closed[m][1]) <= 60000 for n in boxes if n != m and gap(boxes[n], boxes[m]) == 0]
    for n, m in pairs[:60]:
        P = boxes[n][2]
        P = P[np.linspace(0, len(P) - 1, min(len(P), 80)).astype(int)]
        share = _inside(P, *closed[m])
        if share >= 0.02:
            inside[f"{n} in {m}"] = round(share, 2)
    for k, v in (("open", open_), ("flipped", flipped), ("floating", floating), ("inside", inside), ("empty", empty)):
        if v:
            some = sorted(v.items(), key=lambda x: -(x[1] if isinstance(x[1], (int, float)) else 1e9))
            out[k] = dict(some[:12], **({"...": f"{len(some) - 12} more"} if len(some) > 12 else {}))
    return out


def png(rgb):
    """one pixel"""
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))  # noqa: E731
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"\0" + bytes(rgb))) + chunk(b"IEND", b"")


def plain_colours(j, blob):
    """Colours without a picture become pictures of one pixel: the stage takes glTF's linear colour factors for sRGB (too dark). -> blob"""
    for m in j.get("materials", []):
        p = m.setdefault("pbrMetallicRoughness", {})
        c = p.get("baseColorFactor", [1, 1, 1, 1])
        if "baseColorTexture" in p or min(c[:3]) >= 1 or "KHR_materials_pbrSpecularGlossiness" in m.get("extensions", {}):
            continue
        s = np.clip(np.array(c[:3], "f8"), 0, 1)
        s = np.where(s <= 0.0031308, s * 12.92, 1.055 * s ** (1 / 2.4) - 0.055)
        data = png(np.round(s * 255).astype("u1").tolist())
        blob += b"\0" * (-len(blob) % 4)
        j.setdefault("bufferViews", []).append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data)})
        blob += data
        j["buffers"][0]["byteLength"] = len(blob)
        j.setdefault("images", []).append({"bufferView": len(j["bufferViews"]) - 1, "mimeType": "image/png"})
        j.setdefault("textures", []).append({"source": len(j["images"]) - 1})
        p["baseColorTexture"] = {"index": len(j["textures"]) - 1}
        p["baseColorFactor"] = [1, 1, 1, c[3] if len(c) > 3 else 1]
    return blob
