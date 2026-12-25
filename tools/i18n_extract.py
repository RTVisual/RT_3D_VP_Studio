#!/usr/bin/env python3
"""Collect the UI's Chinese strings for the language menu (web/js/i18n.js).

  python3 tools/i18n_extract.py            # keys that web/i18n/en.json / ja.json do not translate yet (exit 1 if any)
  python3 tools/i18n_extract.py --dump F   # every key, sorted, as a JSON list in F (to hand out for translation)

A key is a Chinese string as the UI shows it, whitespace collapsed. Template literals become patterns: `已保存 ${p}`
-> "已保存 {0}". HTML inside a string is split into its text runs (each one a DOM text node) and its title / placeholder
values. The translator (i18n.js) matches a whole text first, then a pattern, then replaces every known key inside the
text (longest first), so the pieces of a concatenated message ('已导入 ' + n + ' 个物体') translate too.
"""
import glob
import html.parser
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CJK = re.compile(r"[぀-ヿ㐀-鿿！-～　-〿]")
HAN = re.compile(r"[㐀-鿿]")
NAME = re.compile(r"^[A-Za-z][A-Za-z0-9]*(_[A-Za-z0-9]+)*_[㐀-鿿]\S*$")
# what the standalone studio shows: its pages, the editor, and server messages that reach the UI
WEB = ["web/studio.html", "web/index.html", "web/monitor.html"] + [
    p for p in sorted(glob.glob("web/js/*.js"))
    if os.path.basename(p) not in ("rt_3d_vp_studio.js", "rt_monitor_launcher.js", "headless_runner.js", "i18n.js")]
PY = ["rt_vp/" + f for f in ("standalone.py", "scene_lint.py", "render_request.py", "project_dir.py", "project.py",
                             "review.py", "image_drop.py", "bake.py", "batch.py", "platform_util.py", "headless.py", "project_link.py")]
ATTRS = ("title", "placeholder", "aria-label", "alt", "label", "value", "data-tip")


def norm(s):
    return re.sub(r"\s+", " ", s).strip()


def add(out, s):
    s = norm(s)
    if NAME.match(s):  # an object name in sample scene data (Rock_West_西侧岩石), not UI text
        return
    if HAN.search(s) and len(s) <= 400:
        out.add(s)


def add_text(out, s):
    """A string that may hold HTML: its text runs and attribute values."""
    if "<" in s and ">" in s:
        for m in re.finditer(r'\b(?:%s)\s*=\s*"([^"]*)"' % "|".join(ATTRS), s):
            add(out, m.group(1))
        for part in re.split(r"<[^>]*>", s):
            add(out, part.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">"))
    else:
        add(out, s)


def js_strings(src):
    """String literals of JS source (comments skipped). Template literals: ${...} -> {0}, {1}, ..."""
    i, n, res = 0, len(src), []
    while i < n:
        c = src[i]
        if src.startswith("//", i):
            i = src.find("\n", i)
            i = n if i < 0 else i
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            i = n if j < 0 else j + 2
        elif c in "'\"":
            j, buf = i + 1, []
            while j < n and src[j] != c and src[j] != "\n":
                if src[j] == "\\" and j + 1 < n:
                    buf.append({"n": "\n", "t": " "}.get(src[j + 1], src[j + 1])); j += 2
                else:
                    buf.append(src[j]); j += 1
            res.append("".join(buf))
            i = j + 1
        elif c == "`":
            j, buf, k = i + 1, [], 0
            while j < n and src[j] != "`":
                if src[j] == "\\" and j + 1 < n:
                    buf.append({"n": "\n", "t": " "}.get(src[j + 1], src[j + 1])); j += 2
                elif src.startswith("${", j):
                    depth, j = 1, j + 2
                    start = j
                    while j < n and depth:
                        depth += {"{": 1, "}": -1}.get(src[j], 0)
                        j += 1
                    inner = src[start:j - 1]
                    res.extend(js_strings(inner))   # strings nested in the expression
                    buf.append("{%d}" % k); k += 1
                else:
                    buf.append(src[j]); j += 1
            res.append("".join(buf))
            i = j + 1
        else:
            i += 1
    return res


class _HTML(html.parser.HTMLParser):
    def __init__(self, out):
        super().__init__(convert_charrefs=True)
        self.out, self.script, self.style = out, False, False

    def handle_starttag(self, tag, attrs):
        self.script = tag == "script"
        self.style = tag == "style"
        for k, v in attrs:
            if k in ATTRS and v:
                add(self.out, v)

    def handle_endtag(self, tag):
        self.script = self.style = False

    def handle_data(self, data):
        if self.script:
            for s in js_strings(data):
                add_text(self.out, s)
        elif not self.style:
            add(self.out, data)


def py_strings(src):
    res = []
    for m in re.finditer(r"""[rbfuRBFU]{0,2}("([^"\\\n]|\\.)*"|'([^'\\\n]|\\.)*')""", src):
        lit = m.group(1)[1:-1]
        if m.group(0)[:1] in "fF":
            k = [0]

            def ph(_):
                k[0] += 1
                return "{%d}" % (k[0] - 1)
            lit = re.sub(r"\{[^{}]*\}", ph, lit)
        res.append(lit.replace("\\n", "\n"))
    return res


def collect():
    out = set()
    for p in WEB:
        src = open(os.path.join(ROOT, p), encoding="utf-8").read()
        if p.endswith(".html"):
            _HTML(out).feed(src)
        else:
            for s in js_strings(src):
                add_text(out, s)
    for p in PY:
        src = open(os.path.join(ROOT, p), encoding="utf-8").read()
        src = "\n".join(l for l in src.splitlines() if not l.lstrip().startswith("#"))
        for s in py_strings(src):
            for line in s.split("\n"):
                add_text(out, line)
    return sorted(out)


def main():
    keys = collect()
    if "--dump" in sys.argv:
        with open(sys.argv[sys.argv.index("--dump") + 1], "w", encoding="utf-8") as f:
            json.dump(keys, f, ensure_ascii=False, indent=0)
        print(f"{len(keys)} keys, {sum(len(k) for k in keys)} characters")
        return
    bad = 0
    for lang in ("en", "ja"):
        p = os.path.join(ROOT, "web", "i18n", lang + ".json")
        have = json.load(open(p, encoding="utf-8")) if os.path.isfile(p) else {}
        miss = [k for k in keys if k not in have]
        bad += len(miss)
        print(f"{lang}: {len(keys) - len(miss)}/{len(keys)} translated")
        for k in miss[:40]:
            print("   ", k)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
