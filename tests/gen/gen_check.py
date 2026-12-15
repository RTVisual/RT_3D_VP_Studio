#!/usr/bin/env python3
"""M3 generation layer checks (no GPU, no network, no API key needed; ComfyUI graph checks use a running ComfyUI's
/object_info when one is reachable, else they are skipped).

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/gen/gen_check.py [--comfy-url http://127.0.0.1:8188]

  task       normalize_task validation and defaults
  mock       t2i / i2i / flf2v crossfade / video from render frames; cache hit; force; provenance record
  gates      upload consent, budget, URL-only inputs, unsupported mode, inputs outside the data folders
  agnes      request / response shapes against a local fake Agnes server (image b64 + data-URI input; video submit + poll)
  comfyui    generated graphs vs the live server's /object_info: classes, required inputs, combo values, links
  http       /rt_3d_vp/gen/models|submit|job on a standalone server (gates + a mock job end to end)
  mcp        rt_list_gen_models / rt_generate / rt_gen_job through mcp_server.py (JSON-RPC over stdio)
  fal        (m4_checks.py) fake fal: storage upload, queue submit / status / result URLs, adapters
  budget     (m4_checks.py) ledger, daily / monthly limits, cache is free, failure accounting, read-only HTTP
"""
import argparse
import asyncio
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, PLUGIN)

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok), detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""), flush=True)


def png(path, color=(200, 80, 40), size=(64, 48)):
    from PIL import Image
    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.new("RGB", size, color).save(path)
    return path


def fake_render(d, frames=10, size=(96, 54), fps=24):
    os.makedirs(os.path.join(d, "shader"), exist_ok=True)
    for i in range(frames):
        png(os.path.join(d, "shader", f"{i:05d}.png"), (20 * i % 255, 100, 200 - 10 * i), size)
    with open(os.path.join(d, "render.json"), "w") as f:
        json.dump({"width": size[0], "height": size[1], "fps": fps, "shot": "CamT",
                   "prompt_en": "Medium shot of Box, slow push in.", "prompt_zh": "中景，Box，缓慢推近。"}, f)
    return d


def expect_gate(gen, code, fn):
    try:
        fn()
        return False, "no GateError"
    except gen.GateError as e:
        return e.code == code, f"{e.code}: {str(e)[:120]}"


# ------------------------------------------------------------------------------------------------------ sections
def t_task(gen):
    t = gen.normalize_task({"model": "mock:passthrough", "prompt": "a cat"})
    check("task: t2i defaults", t["kind"] == "image" and t["mode"] == "t2i" and t["width"] == 1024 and t["seed"] == 1)
    t = gen.normalize_task({"model": "mock:passthrough", "inputs": {"first_frame": "a.png", "last_frame": "b.png"}})
    check("task: flf2v inferred", t["kind"] == "video" and t["mode"] == "flf2v" and t["fps"] == 24 and t["seconds"] == 2.0)
    for bad, why in (({"model": "mock:passthrough"}, "t2i without prompt"),
                     ({"model": "mock:passthrough", "mode": "i2i", "prompt": "x"}, "i2i without image"),
                     ({"model": "mock:passthrough", "kind": "image", "mode": "flf2v"}, "mode/kind mismatch"),
                     ({"prompt": "x"}, "no model"),
                     ({"model": "m", "prompt": "x", "inputs": {"bogus": 1}}, "unknown input slot")):
        try:
            gen.normalize_task(bad)
            check(f"task: rejects {why}", False)
        except gen.TaskError:
            check(f"task: rejects {why}", True)


def t_mock(gen, tmp):
    out = os.path.join(tmp, "out")
    img = png(os.path.join(tmp, "in", "a.png"), (10, 200, 30), (80, 60))
    r1 = gen.run({"model": "mock:passthrough", "prompt": "sunset", "width": 64, "height": 32}, out, progress=lambda *a: None)
    from PIL import Image
    im = Image.open(os.path.join(r1["out_dir"], "image.png"))
    check("mock: t2i image", im.size == (64, 32) and r1["status"] == "ok" and not r1["cached"])
    r2 = gen.run({"model": "mock:passthrough", "prompt": "sunset", "width": 64, "height": 32}, out, progress=lambda *a: None)
    check("mock: cache hit", r2["cached"] and r2["out_dir"] == r1["out_dir"])
    r3 = gen.run({"model": "mock:passthrough", "prompt": "sunset", "width": 64, "height": 32}, out, force=True, progress=lambda *a: None)
    check("mock: force regenerates", not r3["cached"])
    r4 = gen.run({"model": "mock:passthrough", "prompt": "sunset", "width": 64, "height": 32, "seed": 2}, out, progress=lambda *a: None)
    check("mock: seed changes key", r4["out_dir"] != r1["out_dir"])
    ri = gen.run({"model": "mock:passthrough", "mode": "i2i", "inputs": {"image": img}, "width": 40, "height": 30}, out, progress=lambda *a: None)
    px = Image.open(os.path.join(ri["out_dir"], "image.png")).convert("RGB").getpixel((5, 5))
    rec = json.load(open(os.path.join(ri["out_dir"], "generation.json")))
    check("mock: i2i passthrough + provenance", px == (10, 200, 30) and rec["inputs"]["image"]["sha256"] and rec["model"]["id"] == "mock:passthrough"
          and os.path.isfile(os.path.join(ri["out_dir"], "task.json")))
    # same bytes in another file -> same cache entry (content hash, not path)
    img2 = os.path.join(tmp, "in2", "copy.png")
    os.makedirs(os.path.dirname(img2))
    shutil.copy(img, img2)
    rj = gen.run({"model": "mock:passthrough", "mode": "i2i", "inputs": {"image": img2}, "width": 40, "height": 30}, out, progress=lambda *a: None)
    check("mock: cache keyed by input bytes", rj["cached"] and rj["out_dir"] == ri["out_dir"])
    b = png(os.path.join(tmp, "in", "b.png"), (250, 250, 250), (80, 60))
    rv = gen.run({"model": "mock:passthrough", "inputs": {"first_frame": img, "last_frame": b}, "width": 32, "height": 24,
                  "seconds": 0.5, "fps": 10}, out, progress=lambda *a: None)
    fr = sorted(os.listdir(os.path.join(rv["out_dir"], "frames")))
    first = Image.open(os.path.join(rv["out_dir"], "frames", fr[0])).getpixel((1, 1))
    last = Image.open(os.path.join(rv["out_dir"], "frames", fr[-1])).getpixel((1, 1))
    check("mock: flf2v crossfade", len(fr) == 5 and first == (10, 200, 30) and last == (250, 250, 250)
          and any(o["kind"] == "video" for o in rv["outputs"]), f"{len(fr)} frames, mp4={'video.mp4' in os.listdir(rv['out_dir'])}")
    rd = fake_render(os.path.join(tmp, "render1"))
    t = gen.task_from_render(rd, "mock:passthrough", mode="flf2v", prompt="a red box")
    check("from_render: task", t["inputs"]["first_frame"].endswith("00000.png") and t["inputs"]["last_frame"].endswith("00009.png")
          and t["seconds"] == round(10 / 24, 3) and "Camera: Medium shot of Box" in t["prompt"], t["prompt"])
    t2 = gen.task_from_render(rd, "mock:passthrough", mode="i2i", frame=3)
    check("from_render: i2i uses shot prompt + frame", t2["inputs"]["image"].endswith("00003.png") and t2["prompt"].startswith("Medium shot"))
    rr = gen.run(gen.task_from_render(rd, "mock:passthrough", mode="t2v", prompt="x", seconds=1.0), out, progress=lambda *a: None)
    check("mock: video from render frames", rr["provider_meta"]["source"].startswith("render frames") and
          len(os.listdir(os.path.join(rr["out_dir"], "frames"))) == 24)


def t_gates(gen, tmp):
    img = png(os.path.join(tmp, "g", "a.png"))
    ok, d = expect_gate(gen, "upload_consent_required", lambda: gen.plan(
        {"model": "agnes:agnes-image-2.1-flash", "mode": "i2i", "prompt": "x", "inputs": {"image": img}}))
    check("gate: hosted + local image needs consent", ok, d)
    ok, d = expect_gate(gen, "budget_required", lambda: gen.plan(
        {"model": "agnes:agnes-image-2.1-flash", "mode": "i2i", "prompt": "x", "inputs": {"image": img}}, allow_upload=True))
    check("gate: priced model needs budget", ok, d)
    t, m, k, h, cost = gen.plan({"model": "agnes:agnes-image-2.1-flash", "mode": "i2i", "prompt": "x", "inputs": {"image": img},
                                 "width": 1024, "height": 576}, allow_upload=True, max_cost_usd=0.05)
    check("gate: consent + budget passes", cost == 0.010, f"estimate ${cost}")
    ok, d = expect_gate(gen, "budget_required", lambda: gen.plan(
        {"model": "agnes:agnes-video-2.5", "prompt": "x", "seconds": 6, "width": 1920, "height": 1080}, max_cost_usd=0.1))
    check("gate: budget below estimate refused", ok, d)
    ok, d = expect_gate(gen, "url_input_required", lambda: gen.plan(
        {"model": "agnes:agnes-video-2.5", "prompt": "x", "inputs": {"first_frame": img}}, allow_upload=True, max_cost_usd=5))
    check("gate: Agnes keyframes must be URLs", ok, d)
    ok, d = expect_gate(gen, "unsupported_mode", lambda: gen.plan({"model": "comfyui:krea2-turbo", "prompt": "x", "seconds": 2}))
    check("gate: unsupported mode", ok, d)
    ok, d = expect_gate(gen, "input_outside_data", lambda: gen.plan(
        {"model": "mock:passthrough", "mode": "i2i", "inputs": {"image": img}}, input_roots=[os.path.join(tmp, "elsewhere")]))
    check("gate: input outside data folders", ok, d)
    ok, d = expect_gate(gen, "invalid_task", lambda: gen.plan({"model": "nope:x", "prompt": "x"}))
    check("gate: unknown model", ok, d)
    os.environ.pop("AGNES_API_KEY", None)
    ok, d = expect_gate(gen, "model_unavailable", lambda: gen.run(
        {"model": "agnes:agnes-image-2.1-flash", "prompt": "x", "width": 512, "height": 512}, os.path.join(tmp, "o"), max_cost_usd=1,
        progress=lambda *a: None))
    check("gate: no API key -> unavailable (nothing sent)", ok, d)


def t_agnes(gen, tmp):
    from aiohttp import web
    seen = {}
    png_bytes = io.BytesIO()
    from PIL import Image
    Image.new("RGBA", (41, 23), (200, 30, 30, 255)).save(png_bytes, "PNG")  # services pick their own size, may be RGBA
    polls = {"n": 0}

    async def images(request):
        seen["image_auth"] = request.headers.get("Authorization")
        seen["image"] = await request.json()
        return web.json_response({"created": 1, "data": [{"b64_json": base64.b64encode(png_bytes.getvalue()).decode(), "url": None,
                                                          "revised_prompt": "rp"}]})

    async def videos(request):
        seen["video"] = await request.json()
        return web.json_response({"id": "v1", "task_id": "t1", "video_id": "vid123", "object": "video", "status": "queued", "progress": 0})

    async def agnesapi(request):
        seen.setdefault("poll", []).append(dict(request.query))
        polls["n"] += 1
        if polls["n"] < 2:
            return web.json_response({"status": "in_progress", "progress": 40})
        return web.json_response({"status": "completed", "progress": 100, "url": f"http://127.0.0.1:{port}/files/out.mp4"})

    async def file(request):
        return web.Response(body=b"\x00\x00\x00\x18ftypmp42fake-mp4", content_type="video/mp4")

    app = web.Application()
    app.router.add_post("/v1/images/generations", images)
    app.router.add_post("/v1/videos", videos)
    app.router.add_get("/agnesapi", agnesapi)
    app.router.add_get("/files/out.mp4", file)
    loop = asyncio.new_event_loop()
    runner = web.AppRunner(app)
    loop.run_until_complete(runner.setup())
    site = web.TCPSite(runner, "127.0.0.1", 0)
    loop.run_until_complete(site.start())
    port = site._server.sockets[0].getsockname()[1]
    th = threading.Thread(target=loop.run_forever, daemon=True)
    th.start()
    os.environ["AGNES_BASE_URL"] = f"http://127.0.0.1:{port}/v1"
    os.environ["AGNES_API_KEY"] = "test-key"
    try:
        img = png(os.path.join(tmp, "ag", "in.png"))
        out = os.path.join(tmp, "ag_out")
        rec = gen.run({"model": "agnes:agnes-image-2.1-flash", "mode": "i2i", "prompt": "make it photoreal", "inputs": {"image": img},
                       "width": 1920, "height": 1080}, out, allow_upload=True, max_cost_usd=0.05, progress=lambda *a: None)
        b = seen["image"]
        check("agnes image: request shape", b["model"] == "agnes-image-2.1-flash" and b["size"] == "2K" and b["ratio"] == "16:9"
              and b["extra_body"]["response_format"] == "b64_json" and b["extra_body"]["image"][0].startswith("data:image/png;base64,")
              and "response_format" not in b and seen["image_auth"] == "Bearer test-key", json.dumps({k: v for k, v in b.items() if k != "extra_body"}))
        from PIL import Image as I
        fitted = I.open(os.path.join(rec["out_dir"], "image.png"))
        native = I.open(os.path.join(rec["out_dir"], "image_native.png"))
        check("agnes image: fitted to task size, native kept", fitted.size == (1920, 1080) and fitted.mode == "RGB"
              and fitted.getpixel((960, 540)) == (200, 30, 30) and native.size == (41, 23) and native.mode == "RGBA"
              and [o["kind"] for o in rec["outputs"]] == ["image", "image_native"] and "41x23 RGBA" in (rec["provider_meta"]["note"] or ""),
              rec["provider_meta"]["note"])
        check("agnes image: b64 saved + provenance", all(o.get("sha256") for o in rec["outputs"])
              and rec["uploaded_inputs"] and "data:image/png;base64," in json.dumps(rec["provider_meta"]["request"])
              and len(json.dumps(rec["provider_meta"]["request"])) < 600)
        rec = gen.run({"model": "agnes:agnes-video-2.5", "mode": "flf2v", "prompt": "orbit", "seconds": 6, "width": 1280, "height": 720,
                       "inputs": {"first_frame": "https://example.com/a.png", "last_frame": "https://example.com/b.png"},
                       "options": {"poll_seconds": 0.05}}, out, max_cost_usd=1.0, progress=lambda *a: None)
        v = seen["video"]
        check("agnes video: request shape", v["model"] == "agnes-video-2.5" and v["mode"] == "keyframe" and v["seconds"] == "6"
              and v["size"] == "720P" and v["aspect_ratio"] == "16:9" and v["first_frame"] == "https://example.com/a.png"
              and v["n"] == 1 and "width" not in v, json.dumps(v))
        check("agnes video: poll + download", seen["poll"][-1] == {"video_id": "vid123", "model_name": "agnes-video-2.5"}
              and os.path.getsize(os.path.join(rec["out_dir"], "video.mp4")) > 10 and rec["estimated_cost_usd"] == 0.15,
              f"{len(seen['poll'])} polls, cost {rec['estimated_cost_usd']}")
    finally:
        os.environ.pop("AGNES_BASE_URL", None)
        os.environ.pop("AGNES_API_KEY", None)
        loop.call_soon_threadsafe(loop.stop)


def t_comfy_graphs(comfy_url):
    from rt3dvp.rt_vp.gen.providers import comfyui as C
    cli = C.ComfyClient(comfy_url)
    try:
        cli._req("GET", "/system_stats", timeout=5)
    except Exception as e:
        check("comfyui graphs (skipped: no ComfyUI)", True, str(e)[:100])
        return
    base = {"seed": 7, "prompt": "p", "width": 640, "height": 360, "fps": 24, "seconds": 2.0, "options": {}}
    graphs = {
        "krea2 t2i": C.krea2_graph(dict(base, mode="t2i"))[0],
        "krea2 i2i": C.krea2_graph(dict(base, mode="i2i", strength=0.4), "rtvp_gen/x.png")[0],
        "h3 core flf2v": C.h3_graph(dict(base, mode="flf2v"), "rtvp_gen/a.png", "rtvp_gen/b.png", variant="core")[0],
        "h3 quantfunc t2v": C.h3_graph(dict(base, mode="t2v"), variant="quantfunc")[0],
        "h3 core i2v no audio": C.h3_graph(dict(base, mode="i2v", options={"audio": False}), "rtvp_gen/a.png", variant="core")[0],
    }
    if cli.object_info("QuantFuncH3Loader") is None:
        graphs.pop("h3 quantfunc t2v")
        check("comfyui graph: h3 quantfunc t2v (skipped: ComfyUI-QuantFunc not installed there)", True)
    for name, g in graphs.items():
        probs = []
        for nid, node in g.items():
            info = cli.object_info(node["class_type"])
            if info is None:
                probs.append(f"{nid}: unknown class {node['class_type']}")
                continue
            req = info["input"].get("required") or {}
            opt = info["input"].get("optional") or {}
            for k in req:
                if k not in node["inputs"]:
                    probs.append(f"{nid}.{k} missing")
            for k, v in node["inputs"].items():
                spec = req.get(k) or opt.get(k)
                if spec is None:
                    probs.append(f"{nid}.{k} not an input of {node['class_type']}")
                    continue
                if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str):
                    if v[0] not in g:
                        probs.append(f"{nid}.{k} -> missing node {v[0]}")
                    continue
                choices = spec[0] if isinstance(spec[0], list) else None
                if choices and k != "image" and v not in choices:
                    probs.append(f"{nid}.{k}={v!r} not in choices")
        check(f"comfyui graph: {name}", not probs, "; ".join(probs[:4]) or f"{len(g)} nodes valid on {comfy_url}")
    check("comfyui: H3 length rule", [C.h3_length(s, 24) for s in (0.1, 2.0, 5.0)] == [5, 56, 124])


def t_http_and_mcp(gen, tmp):
    from rt3dvp.rt_vp import standalone as sa
    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "output"), exist_ok=True)
    host = sa.StandaloneHost(data_root=data)
    srv = sa.StandaloneServer(host).start()

    def post(path, body):
        req = urllib.request.Request(srv.base_url + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
        return json.loads(urllib.request.urlopen(req, timeout=120).read())

    def get(path):
        return json.loads(urllib.request.urlopen(srv.base_url + path, timeout=60).read())

    try:
        import m4_checks
        m4_checks.http_budget(srv.base_url, check)
        ms = get("/rt_3d_vp/gen/models")["models"]
        check("http: models", any(m["id"] == "mock:passthrough" for m in ms) and all("available" not in m for m in ms))
        rd = fake_render(os.path.join(host.output_dir(), "rtvp_renders", "fake"))
        r = post("/rt_3d_vp/gen/submit", {"from_render": {"render_dir": rd, "model": "mock:passthrough", "mode": "flf2v"}, "wait": 60})
        files = (r.get("result") or {}).get("files") or []
        check("http: mock flf2v job", r["status"] == "ok" and any(f.endswith("video.mp4") for f in files)
              and files[0].startswith(os.path.join(data, "output", "rtvp_gen")), json.dumps(r)[:200])
        j = get("/rt_3d_vp/gen/job?id=" + r["id"])
        check("http: job lookup", j["status"] == "ok" and j["result"]["out_dir"] == r["result"]["out_dir"])
        r = post("/rt_3d_vp/gen/submit", {"from_render": {"render_dir": rd, "model": "agnes:agnes-image-2.1-flash", "mode": "i2i"}})
        check("http: hosted model -> needs_confirmation (nothing sent)", r.get("status") == "needs_confirmation"
              and r.get("code") == "upload_consent_required" and r.get("files"), r.get("message", "")[:100])
        outside = fake_render(os.path.join(tmp, "outside_render"))
        r = post("/rt_3d_vp/gen/submit", {"from_render": {"render_dir": outside, "model": "mock:passthrough"}})
        check("http: render_dir outside data refused", r.get("code") == "input_outside_data", r.get("message", "")[:100])
        r = post("/rt_3d_vp/gen/submit", {"task": {"model": "mock:passthrough", "mode": "i2i", "prompt": "x",
                                                   "inputs": {"image": "/etc/hostname"}}})
        check("http: task input outside data refused", r.get("code") == "input_outside_data", r.get("message", "")[:100])
        # standalone render with `wait`: returns a job that outlives the request (MCP calls time out at 60 s)
        sc = json.load(open(os.path.join(PLUGIN, "tests", "regress", "golden", "g5_lights", "scene.json")))
        for sh in sc.get("camera_shots") or []:
            sh["end"] = 3
        for k in ("end", "end_frame", "total_frames"):
            sc["meta"][k] = 3
        r = post("/rt_3d_vp/standalone/render", {"scene": sc, "passes": ["shader"], "width": 160, "video": False, "wait": 0})
        check("http: render with wait=0 -> running + job_id", r.get("status") == "running" and r.get("job_id"), json.dumps(r)[:160])
        t0 = time.time()
        while r.get("status") == "running" and time.time() - t0 < 300:
            time.sleep(1)
            r = get("/rt_3d_vp/standalone/render_job?id=" + r["job_id"])
        check("http: render job polled to ok", r.get("status") == "ok" and os.path.isdir(r.get("out_dir", "")), json.dumps(r)[:160])
        # MCP over stdio, pinned to this standalone server
        env = dict(os.environ, COMFYUI_URL=srv.base_url)
        msgs = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "rt_list_gen_models", "arguments": {"check": False}}},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "rt_generate", "arguments": {
                    "model": "mock:passthrough", "mode": "i2i", "render_dir": rd, "frame": 2, "wait": 60}}},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/list"},
                {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "rt_render_shot", "arguments": {"job_id": "nope"}}}]
        p = subprocess.run([sys.executable, os.path.join(PLUGIN, "mcp_server.py")], input="\n".join(json.dumps(m) for m in msgs) + "\n",
                           capture_output=True, text=True, env=env, timeout=180)
        replies = {}
        for line in p.stdout.splitlines():
            try:
                d = json.loads(line)
                replies[d.get("id")] = d
            except Exception:
                pass
        txt = lambda i: json.loads(replies[i]["result"]["content"][0]["text"]) if i in replies else {}
        check("mcp: rt_list_gen_models", any(m["id"] == "comfyui:minimax-h3-flf2v" for m in txt(1).get("models", [])))
        g = txt(2)
        check("mcp: rt_generate (mock i2i from render)", g.get("status") == "ok" and g["result"]["files"][0].endswith("image.png"),
              json.dumps(g)[:200])
        names = [t["name"] for t in replies.get(3, {}).get("result", {}).get("tools", [])]
        check("mcp: tools listed", all(n in names for n in ("rt_list_gen_models", "rt_generate", "rt_gen_job", "rt_gen_budget")))
        check("mcp: rt_render_shot polls by job_id", txt(4).get("status") == "error" and "job" in txt(4).get("message", ""),
              json.dumps(txt(4))[:120])
        import importlib.util
        spec = importlib.util.spec_from_file_location("rtvp_mcp_server", os.path.join(PLUGIN, "mcp_server.py"))
        ms_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ms_mod)
        check("mcp: long tools wait < 60 s client timeout", ms_mod.MAX_WAIT <= 50, str(ms_mod.MAX_WAIT))
    finally:
        srv.stop()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--comfy-url", default=os.environ.get("RTVP_COMFY_ENGINE_URL", "http://127.0.0.1:8188"))
    a = ap.parse_args()
    import rtvp
    rtvp._load_plugin_package()
    from rt3dvp.rt_vp import gen
    sys.path.insert(0, HERE)
    for k in ("RTVP_MAX_COST_USD", "AGNES_API_KEY", "AGNES_BASE_URL", "FAL_KEY", "RTVP_BUDGET_DAILY_USD", "RTVP_BUDGET_MONTHLY_USD"):
        os.environ.pop(k, None)
    tmp = tempfile.mkdtemp(prefix="rtvp_gen_check_")
    try:
        t_task(gen)
        t_mock(gen, tmp)
        t_gates(gen, tmp)
        t_agnes(gen, tmp)
        t_comfy_graphs(a.comfy_url)
        import m4_checks
        m4_checks.run(gen, check, png, fake_render, tmp)
        t_http_and_mcp(gen, tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fails = [r for r in RESULTS if not r[1]]
    print(f"\n{'ALL PASS' if not fails else f'{len(fails)} FAIL'} ({len(RESULTS)} checks)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
