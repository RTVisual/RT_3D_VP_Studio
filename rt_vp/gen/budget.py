"""Account-level spend ledger and limits for paid generation (M4, docs/GENERATION.md §3).

Ledger: <output>/rtvp_gen/ledger.jsonl, append-only, one JSON object per line:
  {"event": "reserve", "id", "t", "model", "key", "estimate_usd"}            written before a paid request is sent
  {"event": "final",   "id", "t", "status": ok|error, "charged_usd", ...}     written when it ends
Spend in a period = per id: the final charged_usd, or the reserved estimate while no final exists (in flight, or a
crash — counted conservatively). Estimates are list prices; providers that bill differently are reconciled by hand
with the provider ids kept in generation.json / the ledger.

Limits (USD, 0 / missing = no limit): <output>/rtvp_gen/budget.json {"daily_usd", "monthly_usd"}, overridden by
RTVP_BUDGET_DAILY_USD / RTVP_BUDGET_MONTHLY_USD. Only the user changes them (CLI `rtvp.py budget --daily/--monthly`);
the HTTP / MCP side can read them but not raise them.
"""
import contextlib
import json
import os
import time
import uuid

try:
    import fcntl
except ImportError:  # Windows: in-process lock only
    fcntl = None


def _dir(out_root):
    d = os.path.join(out_root, "rtvp_gen")
    os.makedirs(d, exist_ok=True)
    return d


@contextlib.contextmanager
def _locked(path):
    with open(path + ".lock", "a") as lf:
        if fcntl:
            fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if fcntl:
                fcntl.flock(lf, fcntl.LOCK_UN)


def limits(out_root):
    p = os.path.join(_dir(out_root), "budget.json")
    cfg = {}
    if os.path.isfile(p):
        try:
            cfg = json.load(open(p, encoding="utf-8"))
        except Exception:
            cfg = {}
    out = {}
    for k, env in (("daily_usd", "RTVP_BUDGET_DAILY_USD"), ("monthly_usd", "RTVP_BUDGET_MONTHLY_USD")):
        v = os.environ.get(env, cfg.get(k))
        try:
            v = float(v) if v not in (None, "") else 0.0
        except ValueError:
            v = 0.0
        out[k] = v if v > 0 else 0.0
        out[k + "_source"] = "env" if os.environ.get(env) else ("budget.json" if cfg.get(k) else None)
    return out


def set_limits(out_root, daily=None, monthly=None):
    p = os.path.join(_dir(out_root), "budget.json")
    cfg = json.load(open(p, encoding="utf-8")) if os.path.isfile(p) else {}
    if daily is not None:
        cfg["daily_usd"] = max(0.0, float(daily))
    if monthly is not None:
        cfg["monthly_usd"] = max(0.0, float(monthly))
    with open(p, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=1)
    return limits(out_root)


def _ledger(out_root):
    return os.path.join(_dir(out_root), "ledger.jsonl")


def _read(path):
    rows = []
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    rows.append(json.loads(line))
                except Exception:
                    pass
    return rows


def _entries(rows):
    """id -> merged entry (reserve + final)."""
    out = {}
    for r in rows:
        e = out.setdefault(r.get("id"), {})
        e.update(r)
        if r.get("event") == "reserve":
            e["reserved_t"] = r.get("t")
    return out


def _amount(e):
    return float(e["charged_usd"]) if e.get("event") == "final" else float(e.get("estimate_usd") or 0)


def spent(out_root, now=None):
    now = now or time.time()
    lt = time.localtime(now)
    day, month = time.strftime("%Y-%m-%d", lt), time.strftime("%Y-%m", lt)
    d = m = 0.0
    for e in _entries(_read(_ledger(out_root))).values():
        t = time.localtime(e.get("reserved_t") or e.get("t") or 0)
        a = _amount(e)
        if time.strftime("%Y-%m", t) == month:
            m += a
            if time.strftime("%Y-%m-%d", t) == day:
                d += a
    return {"today_usd": round(d, 4), "month_usd": round(m, 4), "day": day, "month": month}


def status(out_root, recent=10):
    rows = _read(_ledger(out_root))
    ents = sorted(_entries(rows).values(), key=lambda e: e.get("reserved_t") or 0)
    lim = limits(out_root)
    sp = spent(out_root)
    return {"limits": lim, "spent": sp,
            "remaining": {"today_usd": round(lim["daily_usd"] - sp["today_usd"], 4) if lim["daily_usd"] else None,
                          "month_usd": round(lim["monthly_usd"] - sp["month_usd"], 4) if lim["monthly_usd"] else None},
            "recent": [{k: e.get(k) for k in ("id", "model", "status", "estimate_usd", "charged_usd", "provider_ids", "key")}
                       | {"time": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(e.get("reserved_t") or 0)),
                          "in_flight": e.get("event") != "final"}
                       for e in ents[-recent:]],
            "ledger": _ledger(out_root)}


class BudgetExceeded(Exception):
    def __init__(self, message, **details):
        super().__init__(message)
        self.details = details


def check(out_root, estimate):
    lim = limits(out_root)
    sp = spent(out_root)
    for per, lk, sk, label in (("day", "daily_usd", "today_usd", "今日"), ("month", "monthly_usd", "month_usd", "本月")):
        if lim[lk] and sp[sk] + estimate > lim[lk] + 1e-9:
            raise BudgetExceeded(
                f"{label}预算不足：已用 ${sp[sk]:.3f} + 本次预估 ${estimate:.3f} > 上限 ${lim[lk]:.2f}"
                f"（只有用户能调整：rtvp.py budget --{'daily' if per == 'day' else 'monthly'} <美元>）",
                period=per, limit_usd=lim[lk], spent_usd=sp[sk], estimated_cost_usd=estimate)
    return lim, sp


def reserve(out_root, model_id, key, estimate):
    """Check the limits and record the reservation atomically. Returns the ledger id."""
    path = _ledger(out_root)
    with _locked(path):
        check(out_root, estimate)
        rid = uuid.uuid4().hex[:12]
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps({"event": "reserve", "id": rid, "t": time.time(), "model": model_id, "key": key,
                                "estimate_usd": round(float(estimate), 4)}) + "\n")
    return rid


def finalize(out_root, rid, status_, charged_usd, provider_ids=None, note=None):
    path = _ledger(out_root)
    with _locked(path):
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps({"event": "final", "id": rid, "t": time.time(), "status": status_,
                                "charged_usd": round(float(charged_usd), 4), "provider_ids": provider_ids or {},
                                "note": note}, ensure_ascii=False) + "\n")
