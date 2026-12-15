#!/usr/bin/env python3
"""Regenerate the op parameter tables in AGENT_REFERENCE.md from web/ops.schema.json.

    python3 tools/gen_agent_reference.py          # rewrite the generated section in place
    python3 tools/gen_agent_reference.py --check  # exit 1 if the doc is out of date (CI)
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA = os.path.join(ROOT, "web", "ops.schema.json")
DOC = os.path.join(ROOT, "AGENT_REFERENCE.md")
BEGIN = "<!-- BEGIN GENERATED: ops.schema.json (tools/gen_agent_reference.py) -->"
END = "<!-- END GENERATED -->"


def render(schema):
    out = [BEGIN, "", f"## 附录 A：全部指令参数速查（自动生成，schema {schema.get('version', '')}）", ""]
    out.append("| 指令 | 别名 | 作用域 | 说明 |")
    out.append("|---|---|---|---|")
    for name, spec in schema["ops"].items():
        al = ", ".join(f"`{a}`" for a in spec.get("aliases", [])) or "—"
        out.append(f"| `{name}` | {al} | {spec.get('target', 'stage')} | {spec.get('desc', '')} |")
    out.append("")
    for name, spec in schema["ops"].items():
        params = spec.get("params") or {}
        out.append(f"### `{name}`" + (f"（别名：{', '.join(spec.get('aliases', []))}）" if spec.get("aliases") else ""))
        if not params:
            out.append("无参数。")
            out.append("")
            continue
        out.append("| 参数 | 类型 | 默认 | 说明 |")
        out.append("|---|---|---|---|")
        for k, p in params.items():
            t = p.get("type", "")
            if p.get("enum"):
                t += " ∈ " + " / ".join(map(str, p["enum"]))
            if p.get("required"):
                t += "（必填）"
            d = json.dumps(p["default"], ensure_ascii=False) if "default" in p else ""
            out.append(f"| `{k}` | {t} | {d} | {p.get('desc', '')} |")
        out.append("")
    out.append(END)
    return "\n".join(out)


def main():
    with open(SCHEMA, encoding="utf-8") as f:
        schema = json.load(f)
    with open(DOC, encoding="utf-8") as f:
        doc = f.read()
    block = render(schema)
    if BEGIN in doc and END in doc:
        new = doc[:doc.index(BEGIN)] + block + doc[doc.index(END) + len(END):]
    else:
        new = doc.rstrip() + "\n\n" + block + "\n"
    if "--check" in sys.argv:
        if new != doc:
            print("AGENT_REFERENCE.md is out of date — run tools/gen_agent_reference.py")
            sys.exit(1)
        print("AGENT_REFERENCE.md up to date")
        return
    with open(DOC, "w", encoding="utf-8") as f:
        f.write(new)
    print(f"wrote {DOC}")


if __name__ == "__main__":
    main()
