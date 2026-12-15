"""Generation providers. Each module registers its models (rt_vp.gen.models.register) and exposes
`PROVIDER`, an object with

    available(model, options)  -> (ok: bool, reason: str)   cheap check: API key set, server reachable, nodes/files present
    generate(task, model, out_dir, progress) -> dict          writes result files into out_dir, returns
        {"outputs": [{"file": <name in out_dir>, "kind": "image"|"video"|"frames", ...}], "meta": {...}}

Providers never decide about uploads or money: the runner (rt_vp.gen.runner) has already checked consent and budget.
"""
