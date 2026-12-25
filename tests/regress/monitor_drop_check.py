"""Images dragged into the RT Monitor (rt_vp/image_drop.py, POST /rt_3d_vp/review/drop): real images only, links over
http / https to public addresses only, and the stored image is an item that can be annotated and sent.

    venv/bin/python custom_nodes/RT_3D_VP_Studio/tests/regress/monitor_drop_check.py
"""
import asyncio
import io
import os
import shutil
import sys
import tempfile

from aiohttp import ClientSession, web
from PIL import Image

PLUGIN = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, PLUGIN)
from rt_vp import image_drop, review  # noqa: E402

tmp = tempfile.mkdtemp(prefix="rtvp_drop_")


class Host:
    def output_dir(self):
        return os.path.join(tmp, "output")

    def input_dir(self):
        return os.path.join(tmp, "input")


def image(fmt, size=(32, 16)):
    b = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(b, fmt)
    return b.getvalue()


def refused(fn, *a):
    try:
        r = fn(*a)
        if asyncio.iscoroutine(r):
            r = asyncio.run(r)
    except image_drop.ImageError as e:
        return str(e)
    raise AssertionError(f"accepted: {a}")


# only what Pillow can open; browser formats are kept byte for byte, others become PNG
png = image("PNG")
assert image_drop.check(png) == (png, ".png") and image_drop.check(image("JPEG"))[1] == ".jpg"
data, ext = image_drop.check(image("BMP"))
assert ext == ".png" and Image.open(io.BytesIO(data)).size == (32, 16)
for bad in (b"hello", b"<svg xmlns='http://www.w3.org/2000/svg'/>", png[:len(png) // 2], b""):
    assert "不是图片" in refused(image_drop.check, bad)

os.makedirs(Host().output_dir(), exist_ok=True)
review.configure(Host())
wf = {"id": "droptest01", "name": "drop_test"}
review.set_active(wf)
hits = []


async def main():
    async def pic(request):
        hits.append(request.path)
        return web.Response(body=png, content_type="image/png")

    async def page(request):
        return web.Response(text="<html>", content_type="text/html")

    async def to_private(request):
        raise web.HTTPFound("http://10.0.0.1/a.png")
    app = web.Application()
    app.add_routes([web.get("/a.png", pic), web.get("/page", page), web.get("/go", to_private)])
    for method, path, handler in review.routes_table(os.path.join(PLUGIN, "web")):
        app.router.add_route(method, path, handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    base = f"http://127.0.0.1:{port}"

    async def link(url):
        try:
            return await image_drop.fetch(url)
        except image_drop.ImageError as e:
            return str(e)
    # this computer and private networks, however the address is written
    for h in ("127.0.0.1", "localhost", "127.1", "2130706433", "127。0。0。1", "１２７.0.0.1", "[::1]", "[::ffff:127.0.0.1]",
              "0.0.0.0", "10.0.0.1", "192.168.1.1", "169.254.169.254"):
        got = await link(f"http://{h}:{port}/a.png")
        assert isinstance(got, str), f"{h} was fetched"
    assert not hits, hits
    for u in ("file:///etc/passwd", "ftp://example.com/a.png", "javascript:alert(1)", "", "http://"):
        assert "http / https" in await link(u), u
    # the same fetch when this address counts as public: type, size and redirects
    real = image_drop._public
    image_drop._public = lambda ip: ip == "127.0.0.1" or real(ip)
    assert await link(base + "/a.png") == png
    assert "text/html" in await link(base + "/page")
    assert "内网" in await link(base + "/go")
    assert "HTTP 404" in await link(base + "/none.png")
    image_drop.MAX_BYTES, keep = 50, image_drop.MAX_BYTES
    assert "太大" in await link(base + "/a.png")
    image_drop.MAX_BYTES = keep

    async with ClientSession() as s:
        async def drop(**kw):
            async with s.post(base + "/rt_3d_vp/review/drop", **kw) as r:
                return r.status, await r.json()
        raw = {"Content-Type": "application/octet-stream"}
        st, a = await drop(data=png, headers=raw, params={"wf": wf["id"], "name": "../../参考 图.png"})
        assert st == 200, a
        st, b = await drop(json={"url": base + "/a.png"}, params={"wf": wf["id"]})
        assert st == 200, b
        st, e = await drop(data=b"not an image", headers=raw, params={"wf": wf["id"], "name": "a.txt"})
        assert st == 400 and "不是图片" in e["message"]
        async with s.get(base + "/rt_3d_vp/review/items", params={"wf": wf["id"]}) as r:
            items = (await r.json())["items"]
        assert [it["key"] for it in items] == [b["key"], a["key"]] and {it["kind"] for it in items} == {"drop"}
        assert items[1]["node_title"] == "参考 图.png" and items[1]["subfolder"].endswith("/dropped")
        # annotated and sent like any other image: the agent gets the file's path
        async with s.post(base + "/rt_3d_vp/review/submit", json={"workflow": wf, "action": "annotate", "item": items[1], "note": "像这样",
                                                                  "strokes": [{"mode": "pen", "points": [[0, 0], [1, 1]]}]}) as r:
            ev = (await r.json())["event"]
        assert os.path.isfile(ev["file_path"]) and ev["file_path"].startswith(os.path.join(tmp, "output"))
    await runner.cleanup()


try:
    asyncio.run(main())
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("ALL PASS")
