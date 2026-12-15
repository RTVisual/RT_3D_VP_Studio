/* RT 3D VP Studio — UI language: English, 中文, 日本語 (0.9.0). No side effects at import time (ComfyUI also imports
 * every web/js/*.js into its own page).
 *
 * The UI is written in Chinese; that text is the key. web/i18n/<lang>.json maps it to English / Japanese
 * (tools/i18n_extract.py lists the keys and the missing ones). installI18n(window) translates the page as it is
 * shown — text, title / placeholder / aria-label / alt / label, document.title, alert / confirm / prompt — and keeps
 * translating what the page adds or changes later (MutationObserver). Lookup: the whole text, then a pattern
 * ("已保存 {0}"), then every known key inside the text, longest first (pieces of concatenated messages).
 *
 * The language is localStorage "rtvp_lang". The standalone studio writes it (default English); in ComfyUI the
 * extension (rt_3d_vp_studio.js) writes it from ComfyUI's Comfy.Locale. Other pages of the origin follow a change
 * through the storage event.
 */
export const LANGS = { en: 'English', zh: '中文', ja: '日本語' };
const STORE = 'rtvp_lang';
const ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'label'];
const HAN = /[㐀-鿿]/;
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE']);
const dicts = {};

export function getLang(fallback = 'zh') {
  try {
    const v = localStorage.getItem(STORE);
    if (LANGS[v]) return v;
  } catch (_) { /* storage blocked */ }
  return fallback;
}

export function storeLang(lang) {
  try { localStorage.setItem(STORE, lang); } catch (_) { /* storage blocked */ }
}

async function loadDict(lang) {
  if (lang === 'zh') return null;
  if (!dicts[lang]) {
    dicts[lang] = fetch(new URL(`../i18n/${lang}.json?v=0.9.0`, import.meta.url))
      .then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then(makeTranslator);
  }
  return dicts[lang];
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function makeTranslator(dict) {
  const patterns = [];
  const plain = [];
  for (const k of Object.keys(dict)) {
    if (/\{\d+\}/.test(k)) {
      const order = [];
      const re = esc(k).replace(/\\\{(\d+)\\\}/g, (_, n) => { order.push(n); return '([\\s\\S]*?)'; });   // a value may be empty
      patterns.push({ re: new RegExp('^' + re + '$'), order, val: dict[k], fixed: k.replace(/\{\d+\}/g, '').length });
    } else if (k.length > 1) plain.push(k);   // one-character keys (中, 帧) only as a whole text
  }
  plain.sort((a, b) => b.length - a.length);
  patterns.sort((a, b) => b.fixed - a.fixed);   // the most specific pattern first ({0} → 相机: {1} after the full shot title)
  const any = plain.length ? new RegExp(plain.map(esc).join('|'), 'g') : null;
  const cache = new Map();
  const glue = (prev, val, next) => {   // keep words apart when a translation lands next to Latin text
    let v = val;
    if (prev && /[A-Za-z0-9)]$/.test(prev) && /^[A-Za-z0-9(]/.test(v)) v = ' ' + v;
    if (next && /[A-Za-z0-9]$/.test(v) && /^[A-Za-z0-9(]/.test(next)) v += ' ';
    return v;
  };
  const core = (s) => {
    if (Object.prototype.hasOwnProperty.call(dict, s)) return dict[s];
    for (const p of patterns) {
      const m = p.re.exec(s);
      if (m) {
        let v = p.val;
        p.order.forEach((n, i) => { v = v.split('{' + n + '}').join(tr(m[i + 1])); });
        return v;
      }
    }
    if (!any) return s;
    return s.replace(any, (hit, off, all) => glue(all.slice(0, off), dict[hit], all.slice(off + hit.length)));
  };
  function tr(s) {
    if (!s || !HAN.test(s)) return s;
    if (s.includes('\n')) return s.split('\n').map(tr).join('\n');   // messages joined line by line
    let out = cache.get(s);
    if (out === undefined) {
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
      out = m[1] + core(m[2].replace(/\s+/g, ' ')) + m[3];
      if (cache.size > 20000) cache.clear();
      cache.set(s, out);
    }
    return out;
  }
  return tr;
}

/** One string in `lang` (tests, and code that draws text itself). */
export async function translate(text, lang = getLang()) {
  const tr = await loadDict(lang);
  return tr ? tr(text) : text;
}

/** Translate `win`'s document now and from then on; follow the stored language. Returns {set(lang)}. */
export async function installI18n(win = window, { fallback = 'zh' } = {}) {
  if (win.__rtvpI18n) return win.__rtvpI18n;
  const doc = win.document;
  const seen = new WeakMap();   // node -> {orig, out, gen} for text; element -> {attr: {orig, out, gen}}
  let tr = null;
  let lang = 'zh';
  let gen = 0;                  // bumped on every language change: records of an older one are redone
  // the text the page meant: ours if the node still shows what we wrote (or its original), else the page's new text
  const source = (rec, cur) => (rec && (cur === rec.out || cur === rec.orig) ? rec.orig : cur);

  const skip = (el) => {
    for (let e = el; e; e = e.parentElement) {
      if (SKIP.has(e.tagName) || e.isContentEditable || e.dataset?.i18n === 'no') return true;
    }
    return false;
  };
  const text = (node) => {
    const rec = seen.get(node);
    const cur = node.data;
    if (rec && rec.gen === gen && cur === rec.out) return;   // our own write (or unchanged)
    const orig = source(rec, cur);
    if (!HAN.test(orig) && !rec) return;
    if (skip(node.parentElement)) return;
    const out = tr ? tr(orig) : orig;
    seen.set(node, { orig, out, gen });
    if (out !== cur) node.data = out;
  };
  const attrs = (el) => {
    // a textarea's typed text is the user's, its placeholder / title are UI
    if (el.isContentEditable || el.dataset?.i18n === 'no' || (el.parentElement && skip(el.parentElement))) return;
    let rec = seen.get(el);
    for (const a of ATTRS) {
      const cur = el.getAttribute(a);
      if (cur == null) continue;
      const r = rec?.[a];
      if (r && r.gen === gen && cur === r.out) continue;
      if (!HAN.test(cur) && !r) continue;
      const orig = source(r, cur);
      const out = tr ? tr(orig) : orig;
      rec = rec || {};
      rec[a] = { orig, out, gen };
      seen.set(el, rec);
      if (out !== cur) el.setAttribute(a, out);
    }
  };
  const walk = (root) => {
    if (root.nodeType === 3) return text(root);
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) attrs(root);
    const it = doc.createTreeWalker(root, 5 /* SHOW_ELEMENT | SHOW_TEXT */);
    for (let n = it.nextNode(); n; n = it.nextNode()) {
      if (n.nodeType === 3) text(n); else attrs(n);
    }
  };
  let titleRec = null;
  const title = () => {
    const cur = doc.title;
    if (titleRec && titleRec.gen === gen && cur === titleRec.out) return;
    const orig = source(titleRec, cur);
    titleRec = { orig, out: tr ? tr(orig) : orig, gen };
    if (titleRec.out !== cur) doc.title = titleRec.out;
  };

  for (const f of ['alert', 'confirm', 'prompt']) {
    const orig = win[f];
    win[f] = function (msg, ...rest) { return orig.call(win, tr && msg != null ? tr(String(msg)) : msg, ...rest); };
  }
  new win.MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'characterData') text(m.target);
      else if (m.type === 'attributes') attrs(m.target);
      else m.addedNodes.forEach(walk);
    }
    title();
  }).observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });

  async function set(next) {
    const want = LANGS[next] ? next : 'zh';
    const t = await loadDict(want);
    lang = want; tr = t; gen++;
    doc.documentElement.lang = lang === 'zh' ? 'zh-CN' : lang;
    walk(doc.body || doc.documentElement);
    title();
  }
  win.addEventListener('storage', (e) => { if (e.key === STORE) set(getLang(fallback)); });
  win.__rtvpI18n = { set, get lang() { return lang; } };
  await set(getLang(fallback));
  return win.__rtvpI18n;
}
