"""RT 3D VP Studio — images dragged into the RT Monitor (rt_vp/review.py, POST /rt_3d_vp/review/drop).

  fetch(url)   the bytes behind an image link the page itself may not read (CORS): http / https, public addresses only
               (redirects included), an image content type, at most MAX_BYTES
  check(data)  -> (data, extension): opened with Pillow, so only real images get in; formats a browser may not show
               (BMP, TIFF, …) become PNG

Every message is shown to the user as it is (web/i18n translates it).
"""
import asyncio
import io
import ipaddress
import socket

MAX_BYTES = 64 * 1024 * 1024
TIMEOUT_S = 30
UA = "Mozilla/5.0 (compatible; rtvp-monitor)"
_EXT = {"PNG": ".png", "JPEG": ".jpg", "MPO": ".jpg", "WEBP": ".webp", "GIF": ".gif"}
_PRIVATE = "链接指向本机或内网地址，监视器不会去取。先把图片存成文件，再把文件拖进来。"
_FAILED = "链接打不开：连接失败或超时。先把图片存成文件，再把文件拖进来。"


class ImageError(ValueError):
    pass


def _public(ip):
    try:
        return ipaddress.ip_address(str(ip).split("%")[0]).is_global
    except ValueError:
        return False


async def read(stream):
    """The whole body, refused as soon as it is larger than MAX_BYTES."""
    buf = bytearray()
    async for chunk in stream.iter_chunked(1 << 16):
        buf += chunk
        if len(buf) > MAX_BYTES:
            raise ImageError(f"图片太大（超过 {MAX_BYTES >> 20} MB）")
    return bytes(buf)


async def fetch(url):
    # shortcut: connects directly, the system proxy is not used; add proxy support when a user behind one needs links
    import aiohttp
    import yarl
    from aiohttp.abc import AbstractResolver

    class PublicResolver(AbstractResolver):
        """aiohttp connects to exactly the addresses returned here, so a name cannot change its address in between."""
        async def resolve(self, host, port=0, family=socket.AF_INET):
            infos = await aiohttp.ThreadedResolver().resolve(host, port, family)
            if not all(_public(i["host"]) for i in infos):
                raise ImageError(_PRIVATE)
            return infos

        async def close(self):
            pass

    try:
        u = yarl.URL(str(url).strip())
        async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(resolver=PublicResolver()),
                                         timeout=aiohttp.ClientTimeout(total=TIMEOUT_S),
                                         headers={"User-Agent": UA, "Accept": "image/*"}) as s:
            for _ in range(6):
                host = u.raw_host or ""
                if u.scheme not in ("http", "https") or not host:
                    raise ImageError("只支持 http / https 开头的图片链接")
                # aiohttp takes these for an IP address and skips the resolver ("127.1" and "2130706433" too)
                if (":" in host or host.replace(".", "").isdigit()) and not _public(host):
                    raise ImageError(_PRIVATE)
                async with s.get(u, allow_redirects=False) as r:
                    if r.status in (301, 302, 303, 307, 308) and r.headers.get("Location"):
                        u = u.join(yarl.URL(r.headers["Location"]))
                        continue
                    if r.status != 200:
                        raise ImageError(f"链接打不开（HTTP {r.status}）。先把图片存成文件，再把文件拖进来。")
                    if not r.content_type.startswith("image/") and r.content_type != "application/octet-stream":
                        raise ImageError(f"这个链接打开的不是图片（{r.content_type}）。请拖图片本身，或图片文件的链接。")
                    return await read(r.content)
            raise ImageError(_FAILED)
    except ImageError:
        raise
    except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError) as e:
        raise ImageError(_FAILED) from e


def check(data):
    from PIL import Image, ImageOps
    try:
        im = Image.open(io.BytesIO(data))
        im.load()  # decodes it: a cut-off file fails here, not later in the monitor
        if im.format in _EXT:
            return data, _EXT[im.format]
        out = io.BytesIO()
        ImageOps.exif_transpose(im).convert("RGBA" if "A" in im.getbands() or "transparency" in im.info else "RGB").save(out, "PNG")
        return out.getvalue(), ".png"
    except Exception as e:
        raise ImageError("打不开：不是图片，或者图片已损坏。支持 PNG、JPG、WebP、GIF、BMP、TIFF、AVIF。") from e
