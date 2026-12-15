"""M4 checks (called from gen_check.py): fal backend against a local fake fal (storage upload, queue submit with an
endpoint sub-path, status / result via the returned URLs, image + video outputs) and the account budget ledger."""
import asyncio
import io
import json
import os
import threading
import urllib.request


class FakeFal:
    """Fake fal: rest (storage) + queue + CDN on one aiohttp server."""

    def __init__(self):
        from aiohttp import web
        self.seen = {"uploads": [], "submits": [], "status_paths": [], "result_paths": [], "lifecycle": []}
        self.fail_submit = False
        self.fail_result = False
        self.polls = {}
        app = web.Application(client_max_size=64 * 1024 * 1024)
        r = app.router
        r.add_post("/rest/storage/upload/initiate", self.initiate)
        r.add_put("/upload/{name}", self.put)
        r.add_get("/cdn/{name}", self.cdn)
        r.add_post("/queue/{path:.*}", self.submit)
        r.add_get("/queue/{owner}/{app}/requests/{rid}/status", self.status)
        r.add_get("/queue/{owner}/{app}/requests/{rid}", self.result)
        r.add_get("/out/{name}", self.out)
        self.files = {}
        self.loop = asyncio.new_event_loop()
        self.runner = web.AppRunner(app)
        self.loop.run_until_complete(self.runner.setup())
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        self.loop.run_until_complete(site.start())
        self.port = site._server.sockets[0].getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.loop.run_forever, daemon=True).start()

    def stop(self):
        self.loop.call_soon_threadsafe(self.loop.stop)

    async def initiate(self, request):
        from aiohttp import web
        self.seen["auth"] = request.headers.get("Authorization")
        self.seen["lifecycle"].append(request.headers.get("X-Fal-Object-Lifecycle-Preference"))
        b = await request.json()
        name = f"{len(self.files)}_{b['file_name']}"
        return web.json_response({"upload_url": f"{self.base}/upload/{name}", "file_url": f"{self.base}/cdn/{name}"})

    async def put(self, request):
        from aiohttp import web
        self.files[request.match_info["name"]] = await request.read()
        self.seen["uploads"].append((request.match_info["name"], request.headers.get("Content-Type")))
        return web.Response(status=200)

    async def cdn(self, request):
        from aiohttp import web
        return web.Response(body=self.files[request.match_info["name"]], content_type="image/png")

    async def submit(self, request):
        from aiohttp import web
        path = request.match_info["path"]
        body = await request.json()
        self.seen["submits"].append((path, body, request.headers.get("Authorization")))
        if self.fail_submit:
            return web.json_response({"detail": [{"loc": ["body", "prompt"], "msg": "bad"}]}, status=422)
        owner, app = path.split("/")[:2]
        rid = f"req{len(self.seen['submits'])}"
        base = f"{self.base}/queue/{owner}/{app}/requests/{rid}"  # no sub-path, like fal
        self.polls[rid] = (path, 0)
        return web.json_response({"request_id": rid, "status_url": base + "/status", "response_url": base,
                                  "cancel_url": base + "/cancel", "queue_position": 0})

    async def status(self, request):
        from aiohttp import web
        rid = request.match_info["rid"]
        self.seen["status_paths"].append(request.path)
        path, n = self.polls[rid]
        self.polls[rid] = (path, n + 1)
        if n < 1:
            return web.json_response({"status": "IN_QUEUE", "queue_position": 0})
        if self.fail_result:
            return web.json_response({"status": "COMPLETED", "error": "GPU exploded", "error_type": "internal"})
        return web.json_response({"status": "COMPLETED"})

    async def result(self, request):
        from aiohttp import web
        rid = request.match_info["rid"]
        self.seen["result_paths"].append(request.path)
        path, _ = self.polls[rid]
        if "flux" in path:
            from PIL import Image
            buf = io.BytesIO()
            Image.new("RGB", (512, 384), (9, 99, 199)).save(buf, "PNG")
            self.files["img.png"] = buf.getvalue()
            return web.json_response({"images": [{"url": f"{self.base}/out/img.png", "width": 512, "height": 384}], "seed": 5})
        self.files["v.mp4"] = b"\x00\x00\x00\x18ftypmp42fake"
        return web.json_response({"video": {"url": f"{self.base}/out/v.mp4"}, "seed": 11})

    async def out(self, request):
        from aiohttp import web
        return web.Response(body=self.files[request.match_info["name"]])


def run(gen, check, png, fake_render, tmp):
    from rt3dvp.rt_vp.gen import budget
    fake = FakeFal()
    os.environ.update({"FAL_KEY": "fal-test", "FAL_QUEUE_URL": fake.base + "/queue", "FAL_REST_URL": fake.base + "/rest"})
    out = os.path.join(tmp, "m4_out")
    try:
        # ---------------------------------------------------------------- fal image (t2i, no upload needed)
        rec = gen.run({"model": "fal:flux-dev", "prompt": "a teal floor", "width": 1024, "height": 768}, out,
                      max_cost_usd=0.05, progress=lambda *a: None)
        path, body, auth = fake.seen["submits"][-1]
        check("fal image: submit + fields", path == "fal-ai/flux/dev" and auth == "Key fal-test"
              and body["image_size"] == {"width": 1024, "height": 768} and body["num_images"] == 1, json.dumps(body))
        from PIL import Image
        im = Image.open(os.path.join(rec["out_dir"], "image.png"))
        check("fal image: result via response_url, fitted", im.size == (1024, 768) and rec["provider_meta"]["request_id"] == "req1"
              and fake.seen["result_paths"][-1] == "/queue/fal-ai/flux/requests/req1", fake.seen["result_paths"][-1])
        # ---------------------------------------------------------------- fal video (flf2v, local frames -> storage)
        rd = fake_render(os.path.join(tmp, "m4_render"), frames=12, size=(1280, 720))
        t = gen.task_from_render(rd, "fal:kling-o3", mode="flf2v", prompt="orbit the box", seconds=4)
        g = None
        try:
            gen.run(t, out, max_cost_usd=1, progress=lambda *a: None)
        except gen.GateError as e:
            g = e.code
        check("fal video: local frames need consent", g == "upload_consent_required", str(g))
        rec = gen.run(t, out, allow_upload=True, max_cost_usd=1, progress=lambda *a: None)
        path, body, _ = fake.seen["submits"][-1]
        ups = fake.seen["uploads"][-2:]
        check("fal video: frames uploaded to storage (1-day expiry)", len(fake.seen["uploads"]) == 2 and ups[0][1] == "image/png"
              and json.loads(fake.seen["lifecycle"][-1]) == {"expiration_duration_seconds": 86400}
              and fake.seen["auth"] == "Key fal-test", str(ups))
        check("fal video: Kling body", path == "fal-ai/kling-video/o3/standard/image-to-video" and body["duration"] == "4"
              and body["image_url"].startswith(fake.base + "/cdn/") and body["end_image_url"].startswith(fake.base + "/cdn/")
              and body["generate_audio"] is False and "Camera:" in body["prompt"], json.dumps(body)[:200])
        check("fal video: status polled at owner/app (no sub-path)",
              all(p.startswith("/queue/fal-ai/kling-video/requests/") for p in fake.seen["status_paths"][-2:])
              and os.path.isfile(os.path.join(rec["out_dir"], "video.mp4")) and rec["estimated_cost_usd"] == round(0.084 * 4, 4),
              f"{fake.seen['status_paths'][-1]}, est {rec['estimated_cost_usd']}")
        # model adapters: durations / resolutions snap to what each endpoint accepts
        from rt3dvp.rt_vp.gen.providers import fal as F
        base = {"prompt": "p", "seed": 3, "fps": 24, "options": {}}
        u = {"first_frame": "https://x/a.png", "last_frame": "https://x/b.png"}
        ltx = F._ltx_build(dict(base, seconds=7, width=1920, height=1080), u)
        veo = F._veo_build(dict(base, seconds=5, width=1280, height=720), u)
        wan = F._wan_build(dict(base, seconds=2.5, width=640, height=480), u)
        sd = F._seed_build(dict(base, seconds=2, width=1280, height=720), u)
        h3 = F._h3_build(dict(base, seconds=3, width=1366, height=768), {})
        check("fal adapters: snapping", ltx["duration"] == 8 and ltx["fps"] == 24 and veo["duration"] == "6s"
              and veo["resolution"] == "720p" and wan["duration"] == 3 and wan["resolution"] == "480p"
              and wan["aspect_ratio"] == "4:3" and sd["duration"] == "4" and h3["duration"] == 5 and h3["resolution"] == "768P"
              and "image_url" not in h3,
              json.dumps([ltx["duration"], veo["duration"], wan["duration"], wan["aspect_ratio"], sd["duration"], h3["resolution"]]))
        # ---------------------------------------------------------------- budget ledger
        st = budget.status(out)
        spent_now = st["spent"]["today_usd"]
        check("budget: ledger records paid runs", abs(spent_now - (0.025 + 0.336)) < 1e-6 and len(st["recent"]) == 2
              and st["recent"][-1]["provider_ids"].get("request_id") == "req2", f"today ${spent_now}")
        budget.set_limits(out, daily=spent_now + 0.02)  # 1024x1024 = 1.1 MP (rounded up) -> $0.0275 > 0.02
        g = None
        try:
            gen.run({"model": "fal:flux-dev", "prompt": "another", "width": 1024, "height": 1024}, out, max_cost_usd=1,
                    progress=lambda *a: None)
        except gen.GateError as e:
            g = e
        check("budget: daily limit blocks before sending", g is not None and g.code == "budget_exceeded"
              and len(fake.seen["submits"]) == 2, str(g)[:120])
        n_submits = len(fake.seen["submits"])
        r2 = gen.run(t, out, progress=lambda *a: None)  # same paid task: cached -> no consent, no budget, no request
        check("budget: cached paid result is free (no gates, no request)", r2["cached"] and len(fake.seen["submits"]) == n_submits
              and abs(budget.spent(out)["today_usd"] - spent_now) < 1e-9)
        budget.set_limits(out, daily=0)
        fake.fail_submit = True
        try:
            gen.run({"model": "fal:flux-dev", "prompt": "bad", "width": 512, "height": 512}, out, max_cost_usd=1,
                    progress=lambda *a: None)
        except Exception:
            pass
        fake.fail_submit = False
        fake.fail_result = True
        try:
            gen.run({"model": "fal:flux-dev", "prompt": "boom", "width": 512, "height": 512}, out, max_cost_usd=1,
                    progress=lambda *a: None)
        except Exception:
            pass
        fake.fail_result = False
        rec_ = budget.status(out, recent=2)["recent"]
        check("budget: rejected submit not charged, failure after submit counted",
              rec_[0]["status"] == "error" and rec_[0]["charged_usd"] == 0.0 and rec_[1]["status"] == "error"
              and rec_[1]["charged_usd"] == 0.025, json.dumps([(r["status"], r["charged_usd"]) for r in rec_]))
        os.environ["RTVP_BUDGET_MONTHLY_USD"] = "0.01"
        g = None
        try:
            gen.plan({"model": "fal:flux-dev", "prompt": "x", "width": 512, "height": 512}, max_cost_usd=1, out_root=out)
        except gen.GateError as e:
            g = e.code
        check("budget: env monthly limit overrides", g == "budget_exceeded", str(g))
        os.environ.pop("RTVP_BUDGET_MONTHLY_USD")
        # concurrency: reservations are counted while in flight
        budget.set_limits(out, daily=budget.spent(out)["today_usd"] + 0.04)
        rid = budget.reserve(out, "fal:flux-dev", "k", 0.03)
        g = None
        try:
            budget.reserve(out, "fal:flux-dev", "k2", 0.03)
        except budget.BudgetExceeded:
            g = "blocked"
        budget.finalize(out, rid, "ok", 0.03)
        check("budget: in-flight reservations count against the limit", g == "blocked")
    finally:
        for k in ("FAL_KEY", "FAL_QUEUE_URL", "FAL_REST_URL", "RTVP_BUDGET_MONTHLY_USD"):
            os.environ.pop(k, None)
        fake.stop()


def http_budget(srv_base, check):
    st = json.loads(urllib.request.urlopen(srv_base + "/rt_3d_vp/gen/budget", timeout=30).read())
    check("http: budget read-only status", st["status"] == "ok" and "spent" in st and "limits" in st)
    req = urllib.request.Request(srv_base + "/rt_3d_vp/gen/budget", data=b'{"daily_usd": 999}', method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=30)
        ok = False
    except urllib.error.HTTPError as e:
        ok = e.code in (404, 405)
    check("http: budget cannot be changed over HTTP", ok)
