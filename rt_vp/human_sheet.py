"""RT 3D VP Studio — the measurements of a person (human_model.py) as modelling programs see them (0.9.3). No imports: it
runs in RTVP, in the sand3d environment and in Blender.

sand3d and Blender programs get a `Sheet` named `human`, in their own axes (metres, Z up, front -Y, the person's left +x):
    human.joint("left_hand")  human.landmark("chin")  human.measure("height")
    human.at("waist")  human.width("waist")  human.depth("waist")  human.girth("waist")
    human.outline("waist", gap=0.01)   -> 48 points around the body, 1 cm off the skin: a belt, a collar, the rim of a helmet
Bob scripts get the same numbers as names (bob_lines), kit code the sheet itself (Y up, front +Z) as `human`.
"""


def z_up(p):
    return (p[0], -p[2], p[1])


class Sheet:
    def __init__(self, data):
        self.data = data

    def _get(self, kind, name):
        try:
            return self.data[kind][name]
        except KeyError:
            raise KeyError(f"human: no {kind[:-1]} '{name}'; there are {', '.join(self.data[kind])}") from None

    def joint(self, name): return z_up(self._get("joints", name))
    def landmark(self, name): return z_up(self._get("landmarks", name))
    def measure(self, name): return self._get("measures", name)["value"]
    def at(self, name): return z_up(self._get("sections", name)["center"])
    def direction(self, name): return z_up(self._get("sections", name)["direction"])
    def width(self, name): return self._get("sections", name)["width"]
    def depth(self, name): return self._get("sections", name)["depth"]
    def girth(self, name): return self._get("sections", name)["girth"]

    def outline(self, name, gap=0.0):
        """Closed loop around the body (the first point is not repeated), `gap` metres off the skin."""
        P, n = [z_up(p) for p in self._get("sections", name)["outline"]], self.direction(name)
        mid = [sum(p[i] for p in P) / len(P) for i in range(3)]
        out = []
        for i, p in enumerate(P):
            a, b = P[i - 2], P[(i + 2) % len(P)]  # square to the line between the neighbours, away from the middle
            t = [b[k] - a[k] for k in range(3)]
            o = [t[1] * n[2] - t[2] * n[1], t[2] * n[0] - t[0] * n[2], t[0] * n[1] - t[1] * n[0]]
            size = sum(x * x for x in o) ** 0.5 or 1.0
            s = gap / size * (1 if sum(o[k] * (p[k] - mid[k]) for k in range(3)) > 0 else -1)
            out.append(tuple(p[k] + o[k] * s for k in range(3)))
        return out


def bob_lines(data):
    """The sheet as Bob names: h_left_hand, h_chin (points), h_waist_at, h_waist_w, h_waist_d, h_waist_ring, h_height ..."""
    s, one = Sheet(data), lambda p: "(" + ",".join(f"{x:.4f}" for x in p) + ")"
    out = [f"h_{k} = {one(s.joint(k))}" for k in data["joints"]] + [f"h_{k} = {one(s.landmark(k))}" for k in data["landmarks"]]
    out += [f"h_{k} = {s.measure(k):.4f}" for k in data["measures"] if k not in data["sections"]]
    for k in data["sections"]:
        out += [f"h_{k}_at = {one(s.at(k))}", f"h_{k}_w = {s.width(k):.4f}", f"h_{k}_d = {s.depth(k):.4f}", f"h_{k}_g = {s.girth(k):.4f}",
                f"h_{k}_ring = [{','.join(map(one, s.outline(k)))}]"]
    return out
