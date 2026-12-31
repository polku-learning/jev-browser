import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { normalizeEditableText } from '../dist/editable-text.js';
import { JevBrowser } from '../dist/index.js';
import { capture } from '../dist/observation.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

test('normalizeEditableText preserves meaningful ZWJ and ZWNJ in multilingual and emoji text', () => {
  assert.equal(normalizeEditableText('👩\u200D🔬'), '👩\u200D🔬');
  assert.equal(normalizeEditableText('می\u200Cروم'), 'می\u200Cروم');
  assert.equal(normalizeEditableText('Hello world'), 'Hello world');
  assert.equal(normalizeEditableText('\u200B'), '');
  assert.equal(normalizeEditableText('Alpha\u200BBeta'), 'Alpha\u200BBeta');
  assert.equal(normalizeEditableText('\u200B\n\n'), '');
});

test('native value assertion preserves embedded U+200B contenteditable text', async t => {
  const page = await browser.newPage();
  await page.setContent('<div id=zwsp role=textbox contenteditable>Alpha&#x200b;Beta</div><div id=plain role=textbox contenteditable>AlphaBeta</div>');
  const core = new JevBrowser({ page, engine: engine(() => '__none__') });
  t.after(async () => {
    await core.close();
    await page.close();
  });
  await core.native({ command: 'assert', target: '#zwsp', property: 'value', expected: 'Alpha\u200BBeta' });
  await core.native({ command: 'assert', target: '#plain', property: 'value', expected: 'AlphaBeta' });
  await assert.rejects(
    () => core.native({ command: 'assert', target: '#zwsp', property: 'value', expected: 'AlphaBeta' }, { timeoutMs: 1500 }),
    { code: 'ASSERTION_FAILED' },
  );
});

test('normalizeEditableText strips zero-width placeholders, normalizes NBSP/CRLF, and trims trailing empty block lines', () => {
  assert.equal(normalizeEditableText('\u200B\u200C\u200D\uFEFF'), '');
  assert.equal(normalizeEditableText('Hello\u00A0world\r\n\r\n'), 'Hello world');
  assert.equal(normalizeEditableText('Hello\n\n'), 'Hello');
  assert.equal(normalizeEditableText('Line 1\r\nLine 2\n \n'), 'Line 1\nLine 2');
  assert.equal(normalizeEditableText('Trailing space '), 'Trailing space ');
  assert.equal(normalizeEditableText(null), '');
});

test('bare, plaintext-only, and true contenteditable controls never leak into snapshot.texts or decision requests and update changeKeys and record readOnly', async t => {
  const html = `
    <main>
      <table><tbody>
        <tr>
          <td>Row label</td>
          <td><div id="pt-cell" role="textbox" aria-label="Plaintext cell" contenteditable="plaintext-only">PT-TABLE-SECRET</div></td>
        </tr>
      </tbody></table>
      <div id="bare-wrapper">Note: <span id="bare-cell" role="textbox" aria-label="Bare note" contenteditable>BARE-SECRET</span></div>
      <ul>
        <li id="li-pt">Item label <div id="pt-li" role="textbox" aria-label="List scratch" contenteditable="plaintext-only">LI-PT-SECRET</div></li>
        <li id="li-ro">Static read-only item</li>
      </ul>
      <div id="ce-true" role="textbox" aria-label="Rich body" contenteditable="true"><p>CE-TRUE-SECRET</p></div>
      <button type="button">Submit</button>
    </main>
  `;
  const page = await browser.newPage();
  await page.setContent(html);
  const decisions = engine(() => '__none__');
  const core = new JevBrowser({ page, engine: decisions });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  const beforeSnap = await core.snapshot();
  await core.observe('Inspect controls').catch(() => {});

  const wire = JSON.stringify(decisions.requests);
  const snapJson = JSON.stringify(beforeSnap);
  for (const secret of ['PT-TABLE-SECRET', 'BARE-SECRET', 'LI-PT-SECRET', 'CE-TRUE-SECRET']) {
    assert.equal(snapJson.includes(secret), false, `${secret} leaked into snapshot`);
    assert.equal(wire.includes(secret), false, `${secret} leaked into decision request`);
  }

  // Record readOnly classification: rows/list-items with bare or plaintext-only editors are editable (readOnly: false).
  const rowRecord = beforeSnap.records.find(r => r.context.includes('Row label'));
  const liEditableRecord = beforeSnap.records.find(r => r.context.includes('Item label'));
  const liReadOnlyRecord = beforeSnap.records.find(r => r.context.includes('Static read-only item'));
  assert.ok(rowRecord, 'table row record should be observed');
  assert.equal(rowRecord.readOnly, false, 'table row with plaintext-only editor must have readOnly: false');
  assert.ok(liEditableRecord, 'editable list-item record should be observed');
  assert.equal(liEditableRecord.readOnly, false, 'list-item with plaintext-only editor must have readOnly: false');
  assert.ok(liReadOnlyRecord, 'static list-item record should be observed');
  assert.equal(liReadOnlyRecord.readOnly, true, 'static list-item without editable controls must remain readOnly: true');

  // Typing into bare and plaintext-only editors updates changeKeys.
  const beforeObs = await capture(page, { maxElements: 200, maxTexts: 200 });
  await page.locator('#bare-cell').click();
  await page.keyboard.type(' updated');
  const afterBareObs = await capture(page, { maxElements: 200, maxTexts: 200 });
  assert.notEqual(
    JSON.stringify(afterBareObs.changeKeys),
    JSON.stringify(beforeObs.changeKeys),
    'typing into bare contenteditable must update changeKeys',
  );

  await page.locator('#pt-cell').click();
  await page.keyboard.type(' more');
  const afterPtObs = await capture(page, { maxElements: 200, maxTexts: 200 });
  assert.notEqual(
    JSON.stringify(afterPtObs.changeKeys),
    JSON.stringify(afterBareObs.changeKeys),
    'typing into contenteditable="plaintext-only" must update changeKeys',
  );
});

test('zero-width placeholders report filled: false and run() verifies block-structured <p><br></p> rich text and deduplicates quoted fills', async t => {
  const html = `
    <form aria-label="Composer">
      <div id="placeholder-ed" role="textbox" aria-label="Placeholder editor" contenteditable="true"><p>&#x200B;</p></div>
      <div id="rich-ed" role="textbox" aria-label="Message body" contenteditable="true"><p><br></p></div>
      <button type="button" id="save-btn">Save</button>
      <output id="status"></output>
    </form>
    <script>
      const ed = document.getElementById('rich-ed');
      ed.addEventListener('input', () => {
        const text = ed.textContent.replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
        // Simulate ProseMirror/Quill maintaining a trailing empty block <p><br></p>
        ed.innerHTML = text ? '<p>' + text + '</p><p><br></p>' : '<p><br></p>';
      });
      document.getElementById('save-btn').addEventListener('click', () => {
        document.getElementById('status').textContent = 'Saved: ' + ed.innerText.trim();
      });
    </script>
  `;
  const page = await browser.newPage();
  await page.setContent(html);

  const decisions = engine((question, request, name) => {
    if (name.startsWith('bind_')) {
      const elements = request.state?.page?.elements ?? [];
      const body = elements.find(el => el.name === 'Message body');
      return body ? body.id : '__none__';
    }
    if (name === 'action') {
      const candidates = Object.entries(question.criteria);
      const save = candidates.find(([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === 'Save');
      return save ? save[0] : '__done__';
    }
    if (name.startsWith('effect_')) return 'commit';
    return '__none__';
  });

  const core = new JevBrowser({ page, engine: decisions });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  // Zero-width placeholder must report filled: false.
  const snap = await core.snapshot();
  const placeholderEl = snap.elements.find(el => el.name === 'Placeholder editor');
  assert.ok(placeholderEl, 'placeholder editor should be observed');
  assert.equal(placeholderEl.filled, false, 'zero-width placeholder must report filled: false');

  // run() fills block-structured <p><br></p> editor without value-mismatch.
  const result = await core.run('Fill the message body and save', {
    values: { body: 'Hello rich text' },
    until: async () => (await page.locator('#status').textContent()) === 'Saved: Hello rich text',
  });
  assert.equal(result.status, 'complete', `expected run() to complete, got ${result.status} (${result.reason})`);
  assert.equal(result.reason, 'verified');

  // Quoted-fill deduplication: once Message body holds "Hello rich text" (with trailing <p><br></p>),
  // offering a quoted fill for "Hello rich text" must be deduplicated out of action candidates.
  const dedupDecisions = engine((_q, _r, name) => (name === 'action' ? '__done__' : 'advance'));
  const dedupCore = new JevBrowser({ page, engine: dedupDecisions });
  t.after(async () => {
    await dedupCore.close();
  });
  await dedupCore.run('Fill Message body with "Hello rich text"', { maxSteps: 1 });
  const offeredActions = Object.values(dedupDecisions.requests[0]?.questions?.action?.criteria ?? {});
  const duplicateFill = offeredActions.find(
    c => c && typeof c === 'object' && c.kind === 'fill' && c.target?.name === 'Message body',
  );
  assert.equal(duplicateFill, undefined, 'quoted fill matching normalized contenteditable value must be deduplicated');
});

test('fillRobust recovers on a controlled rich-text fixture and value assertions work on contenteditable controls', async t => {
  const html = `
    <main>
      <div id="controlled" role="textbox" aria-label="Controlled editor" contenteditable="true"><p>Initial</p></div>
      <div id="bare-val" role="textbox" aria-label="Bare value" contenteditable>Bare text</div>
      <div id="pt-val" role="textbox" aria-label="Plaintext value" contenteditable="plaintext-only">Plain&#x00A0;text</div>
      <div id="rich-val" role="textbox" aria-label="Rich value" contenteditable="true"><p>Hello</p><p><br></p></div>
      <div id="plain-div">Not editable</div>
    </main>
    <script>
      // Controlled editor that ignores the first direct fill attempt (e.g. resets DOM on first input)
      // and accepts subsequent insertText/input events cleanly.
      const controlled = document.getElementById('controlled');
      let attempts = 0;
      controlled.addEventListener('input', () => {
        attempts++;
        if (attempts === 1) {
          controlled.innerHTML = '<p>Initial</p>';
        }
      });
    </script>
  `;
  const page = await browser.newPage();
  await page.setContent(html);
  const core = new JevBrowser({ page, engine: engine(() => '__none__') });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  // fillRobust via native 'type' recovers when the controlled editor resets on direct fill().
  await core.native({ command: 'type', target: '#controlled', text: 'Recovered value' });
  assert.equal(normalizeEditableText(await page.locator('#controlled').innerText()), 'Recovered value');

  // Native assert with property: 'value' passes on all contenteditable variants.
  await core.native({ command: 'assert', target: '#controlled', property: 'value', expected: 'Recovered value' });
  await core.native({ command: 'assert', target: '#bare-val', property: 'value', expected: 'Bare text' });
  await core.native({ command: 'assert', target: '#pt-val', property: 'value', expected: 'Plain text' });
  await core.native({ command: 'assert', target: '#rich-val', property: 'value', expected: 'Hello' });

  // assertSemantic with property: 'value' passes on all contenteditable variants.
  for (const [selector, expected] of [
    ['#controlled', 'Recovered value'],
    ['#bare-val', 'Bare text'],
    ['#pt-val', 'Plain text'],
    ['#rich-val', 'Hello'],
  ]) {
    const res = await core.assertSemantic({
      actual: { locator: page.locator(selector), property: 'value' },
      expected,
    });
    assert.equal(res.status, 'passed', `assertSemantic value should pass for ${selector}`);
    assert.equal(res.evidence.value, expected);
  }

  // Non-editable div still rejects property: 'value' with INVALID_ARGUMENT in assertSemantic.
  await assert.rejects(
    core.assertSemantic({
      actual: { locator: page.locator('#plain-div'), property: 'value' },
      expected: 'Not editable',
    }),
    error => error?.code === 'INVALID_ARGUMENT',
    'non-editable div must still reject property: value with INVALID_ARGUMENT',
  );
});
