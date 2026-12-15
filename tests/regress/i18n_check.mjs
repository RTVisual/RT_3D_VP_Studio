// UI language (0.9.0): web/js/i18n.js translator + web/i18n/{en,ja}.json coverage.
//   node tests/regress/i18n_check.mjs        (also run: python3 tools/i18n_extract.py --missing)
import { readFileSync } from 'node:fs';
import { makeTranslator } from '../../web/js/i18n.js';

const load = (l) => JSON.parse(readFileSync(new URL(`../../web/i18n/${l}.json`, import.meta.url), 'utf8'));
let bad = 0;
const check = (name, got, want) => {
  const ok = got === want;
  if (!ok) bad++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`);
};
const en = makeTranslator(load('en'));
const ja = makeTranslator(load('ja'));
check('whole text', en('渲染镜头'), 'Render shot');
check('whitespace kept around a key', en('  保存 (Ctrl+S)  '), '  Save (Ctrl+S)  ');
check('pattern with an empty value, the most specific pattern wins',
  en('Shot1 [0F - 1350F] → 相机: Film（点击选中，Ctrl 多选；拖动移动，拖两端改起止帧）'),
  'Shot1 [0F - 1350F] → Camera: Film (click to select, Ctrl for multi-select; drag to move, drag the ends to change start/end frames)');
check('pieces of a joined label', en('光栅 1× · 原样色彩'), 'Raster 1× · As-is color');
check('lines translated one by one', en('渲染镜头\nAI导演提示词: 20mm lens'), 'Render shot\nAI director prompt: 20mm lens');
check('a one-character key only as a whole text', en('无'), 'None');
check('no Chinese: untouched', en('Shot1 42F'), 'Shot1 42F');
check('Japanese', ja('无'), 'なし');
const keys = (l) => Object.keys(load(l));
check('en and ja have the same keys', keys('en').filter((k) => !load('ja')[k]).length, 0);
const ph = (s) => (s.match(/\{\d+\}/g) || []).sort().join();
check('placeholders survive in every translation', ['en', 'ja'].flatMap((l) => Object.entries(load(l)).filter(([k, v]) => ph(k) !== ph(v))).length, 0);
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
