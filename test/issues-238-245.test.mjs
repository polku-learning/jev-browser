import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { JevBrowser } from '../dist/index.js';
import { extractStructured } from '../dist/structured.js';
import { fixtureBrowser, engine } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('#245: visible mixed checkbox resolves to unchecked and assert checked:false fails while mixed', async t => {
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: engine(() => '__none__') });
  t.after(async () => { await core.close(); await page.close(); });
  await page.setContent('<input id="c" type="checkbox">');
  await page.locator('#c').evaluate(el => { el.checked = false; el.indeterminate = true; });
  await assert.rejects(() => core.native({ command: 'assert', target: '#c', property: 'checked', expected: false }), /ASSERTION_FAILED|did not match/);
  await core.native({ command: 'check', target: '#c', checked: false });
  assert.equal(await page.locator('#c').evaluate(el => el.indeterminate), false);
  assert.equal(await page.locator('#c').evaluate(el => el.checked), false);
  await page.locator('#c').evaluate(el => { el.checked = true; el.indeterminate = true; });
  await core.native({ command: 'check', target: '#c', checked: true });
  assert.equal(await page.locator('#c').evaluate(el => el.indeterminate), false);
  assert.equal(await page.locator('#c').evaluate(el => el.checked), true);
});

test('#244: date fill emits no empty change and invalid date preserves previous value', async t => {
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: engine(() => '__none__') });
  t.after(async () => { await core.close(); await page.close(); });
  await page.setContent('<input id="d" type="date" value="2026-01-01"><script>window.ev=[];document.getElementById("d").addEventListener("change",e=>window.ev.push(e.target.value));</script>');
  await core.native({ command: 'type', target: '#d', text: '2026-02-01' });
  assert.deepEqual(await page.evaluate(() => window.ev), ['2026-02-01']);
  await page.setContent('<input id="d" type="date" value="2026-01-01">');
  await assert.rejects(() => core.native({ command: 'type', target: '#d', text: '2026-02-30' }));
  assert.equal(await page.locator('#d').inputValue(), '2026-01-01');
});

test('#238: native drag triggers dragover and drops into target', async t => {
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: engine(() => '__none__') });
  t.after(async () => { await core.close(); await page.close(); });
  await page.setContent('<div id="src" draggable="true">Card</div><div id="drop" style="height:60px;border:1px solid">Drop</div><script>window.over=0;document.getElementById("drop").addEventListener("dragover",e=>{e.preventDefault();window.over++;});document.getElementById("drop").addEventListener("drop",e=>{e.preventDefault();document.getElementById("drop").textContent="DROPPED";});</script>');
  await core.native({ command: 'drag', startTarget: '#src', endTarget: '#drop' });
  assert.ok((await page.evaluate(() => window.over)) >= 1);
  assert.equal(await page.locator('#drop').textContent(), 'DROPPED');
});

test('#243: ambiguous localized numbers are not claimed as US numbers', async () => {
  const snapshot = { id: 's', url: 'https://example.invalid/', title: 'Invoice', elements: [], texts: [{ id: 'a', frame: 0, text: '1.234', context: 'Count 1.234', role: 'text' }, { id: 'b', frame: 0, text: '12,34', context: 'Total 12,34', role: 'text' }], records: [], truncatedTexts: false, truncatedElements: false, truncated: false, scroll: { y: 0, maxY: 0, height: 720 } };
  const provider = { async decide(request) { return { answers: Object.fromEntries(Object.entries(request.questions).map(([id, q]) => [id, { choice: '__none__', confidence: 0.9 }])) }; } };
  await assert.rejects(() => extractStructured(snapshot, 'Read the count', z.object({ count: z.number() }), () => provider, new AbortController().signal, 250), /EXTRACTION_MISSING|No observed source/);
  const usSnapshot = { ...snapshot, texts: [{ id: 'a', frame: 0, text: '1,234.56', context: 'Total 1,234.56', role: 'text' }] };
  const usProvider = { async decide(request) { return { answers: Object.fromEntries(Object.entries(request.questions).map(([id, q]) => [id, { choice: Object.keys(q.criteria).find(k => k !== '__none__') ?? '__none__', confidence: 0.9 }])) }; } };
  const result = await extractStructured(usSnapshot, 'Read the total', z.object({ total: z.number() }), () => usProvider, new AbortController().signal, 250);
  assert.equal(result.data.total, 1234.56);
});
