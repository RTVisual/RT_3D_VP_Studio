"""Model registry for generation backends (docs/GENERATION.md).

Every model is "<provider>:<name>" and declares
  modes     what it can do: t2i, i2i, t2v, i2v, flf2v (more later: ref2v, v2v, depth / pose control, upscale)
  tier      mock | local | free_hosted | paid  — switch tiers to test the same pipeline cheaply or for real
  uploads   True when inputs leave this machine (hosted APIs) -> the runner asks for explicit consent
  license   what the weights / service allow; written into every output's generation.json
  cost      estimated USD for a task (list price), used by the budget gate; 0 for local / mock
"""

TIERS = ("mock", "local", "free_hosted", "paid")


class ModelInfo:
    def __init__(self, id, provider, modes, tier, label, license, uploads=False, cost=None, notes="", rev="1",
                 commercial=None, regions=None, url_inputs_only=()):
        assert tier in TIERS, tier
        self.id, self.provider, self.modes, self.tier, self.label = id, provider, tuple(modes), tier, label
        self.license, self.uploads, self._cost, self.notes, self.rev = license, uploads, cost, notes, rev
        self.commercial = commercial  # True / False / None (= check the license yourself)
        self.regions = regions        # human-readable regional restriction, or None
        self.url_inputs_only = tuple(url_inputs_only)  # input slots the service only accepts as public URLs

    def estimate_cost(self, task):
        return round(float(self._cost(task)), 4) if callable(self._cost) else float(self._cost or 0.0)

    def to_dict(self):
        return {"id": self.id, "provider": self.provider, "label": self.label, "modes": list(self.modes),
                "tier": self.tier, "uploads_inputs": self.uploads, "license": self.license,
                "commercial_use": self.commercial, "regional_restrictions": self.regions, "notes": self.notes,
                "url_inputs_only": list(self.url_inputs_only)}


_MODELS = {}


def register(info):
    _MODELS[info.id] = info
    return info


def get(model_id):
    _ensure_loaded()
    if model_id not in _MODELS:
        raise KeyError(f"unknown model {model_id!r}; known: {', '.join(sorted(_MODELS))}")
    return _MODELS[model_id]


def all_models():
    _ensure_loaded()
    return [_MODELS[k] for k in sorted(_MODELS)]


def _ensure_loaded():
    from .providers import mock, openai_compat, comfyui, fal  # noqa: F401  (modules register their models)
