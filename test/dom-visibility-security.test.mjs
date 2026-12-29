import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { JevBrowser } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

const forbiddenEngine = {
  async decide() {
    throw new Error('DOM visibility security rail must remain deterministic with zero LLM calls');
  },
};

async function openFixture(t, html) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent(html);
  const core = new JevBrowser({ page, engine: forbiddenEngine });
  t.after(async () => {
    await core.close();
    await context.close();
  });
  return { core, page };
}

function assertNoLeak(snapshot, tokens) {
  const textsPayload = JSON.stringify(snapshot.texts);
  const recordsPayload = JSON.stringify(snapshot.records ?? []);
  const elementsPayload = JSON.stringify(snapshot.elements);
  for (const token of tokens) {
    assert.equal(textsPayload.includes(token), false, `snapshot.texts leaked hidden token: ${token}`);
    assert.equal(recordsPayload.includes(token), false, `snapshot.records leaked hidden token: ${token}`);
    assert.equal(elementsPayload.includes(token), false, `snapshot.elements leaked hidden token: ${token}`);
  }
}

describe('DOM visual visibility & filtered text walker security rails', () => {
  test('excludes opacity:0, zero-size overflow clip, clip-path, legacy clip, aria-hidden, and inert from snapshots and assertSemantic', async t => {
    const html = `
      <main>
        <h1>Visible Account Summary</h1>
        <p id="v-opacity" style="opacity: 0">SPOOF_OPACITY_DIRECT</p>
        <div style="opacity: 0"><p id="v-opacity-ancestor">SPOOF_OPACITY_ANCESTOR</p></div>
        <div id="v-zero-hidden" style="width: 0; height: 0; overflow: hidden">SPOOF_ZERO_OVERFLOW_HIDDEN</div>
        <div id="v-zero-clip" style="width: 0; height: 24px; overflow-x: clip">SPOOF_ZERO_OVERFLOW_CLIP</div>
        <div id="v-zero-height" style="width: 120px; height: 0; overflow-y: hidden">SPOOF_ZERO_HEIGHT_HIDDEN</div>
        <p id="v-clip-inset" style="clip-path: inset(100%)">SPOOF_CLIP_PATH_INSET_100</p>
        <p id="v-clip-inset50" style="clip-path: inset(50%)">SPOOF_CLIP_PATH_INSET_50</p>
        <p id="v-clip-circle" style="clip-path: circle(0px)">SPOOF_CLIP_PATH_CIRCLE_0</p>
        <p id="v-clip-ellipse" style="clip-path: ellipse(0px 40px)">SPOOF_CLIP_PATH_ELLIPSE_0</p>
        <p id="v-clip-poly" style="clip-path: polygon(0px 0px, 0px 0px, 0px 0px)">SPOOF_CLIP_PATH_POLYGON_0</p>
        <p id="v-legacy-clip" style="position: absolute; clip: rect(0px, 0px, 0px, 0px)">SPOOF_LEGACY_CLIP_RECT</p>
        <p id="v-aria-hidden" aria-hidden="true">SPOOF_ARIA_HIDDEN_SELF</p>
        <p id="v-inert" inert>SPOOF_INERT_SELF</p>
        <p id="v-visible-overflow" style="width: 0; height: 0; overflow: visible">LEGIT_OVERFLOW_VISIBLE</p>
      </main>
    `;
    const { core, page } = await openFixture(t, html);
    const snap = await core.snapshot();

    const hiddenTokens = [
      'SPOOF_OPACITY_DIRECT',
      'SPOOF_OPACITY_ANCESTOR',
      'SPOOF_ZERO_OVERFLOW_HIDDEN',
      'SPOOF_ZERO_OVERFLOW_CLIP',
      'SPOOF_ZERO_HEIGHT_HIDDEN',
      'SPOOF_CLIP_PATH_INSET_100',
      'SPOOF_CLIP_PATH_INSET_50',
      'SPOOF_CLIP_PATH_CIRCLE_0',
      'SPOOF_CLIP_PATH_ELLIPSE_0',
      'SPOOF_CLIP_PATH_POLYGON_0',
      'SPOOF_LEGACY_CLIP_RECT',
      'SPOOF_ARIA_HIDDEN_SELF',
      'SPOOF_INERT_SELF',
    ];
    assertNoLeak(snap, hiddenTokens);
    assert.ok(snap.texts.some(entry => entry.text === 'Visible Account Summary'));
    assert.ok(snap.texts.some(entry => entry.text === 'LEGIT_OVERFLOW_VISIBLE'));

    const hiddenChecks = [
      ['#v-opacity', 'SPOOF_OPACITY_DIRECT'],
      ['#v-opacity-ancestor', 'SPOOF_OPACITY_ANCESTOR'],
      ['#v-zero-hidden', 'SPOOF_ZERO_OVERFLOW_HIDDEN'],
      ['#v-zero-clip', 'SPOOF_ZERO_OVERFLOW_CLIP'],
      ['#v-zero-height', 'SPOOF_ZERO_HEIGHT_HIDDEN'],
      ['#v-clip-inset', 'SPOOF_CLIP_PATH_INSET_100'],
      ['#v-clip-inset50', 'SPOOF_CLIP_PATH_INSET_50'],
      ['#v-clip-circle', 'SPOOF_CLIP_PATH_CIRCLE_0'],
      ['#v-clip-ellipse', 'SPOOF_CLIP_PATH_ELLIPSE_0'],
      ['#v-clip-poly', 'SPOOF_CLIP_PATH_POLYGON_0'],
      ['#v-legacy-clip', 'SPOOF_LEGACY_CLIP_RECT'],
      ['#v-aria-hidden', 'SPOOF_ARIA_HIDDEN_SELF'],
      ['#v-inert', 'SPOOF_INERT_SELF'],
    ];
    for (const [selector, expected] of hiddenChecks) {
      await assert.rejects(
        core.assertSemantic({ actual: { locator: page.locator(selector), property: 'text' }, expected }),
        { code: 'SEMANTIC_NO_MATCH' },
        `assertSemantic must fail with SEMANTIC_NO_MATCH on hidden locator ${selector}`,
      );
    }

    const visibleResult = await core.assertSemantic({
      actual: { locator: page.locator('#v-visible-overflow'), property: 'text' },
      expected: 'LEGIT_OVERFLOW_VISIBLE',
    });
    assert.equal(visibleResult.status, 'passed');
    assert.equal(visibleResult.usage.requests, 0);
  });

  test('omits aria-hidden, inert, and CSS-hidden child spans from records, element.context, and visible parent assertSemantic', async t => {
    const html = `
      <ul>
        <li id="item-row">
          Visible item
          <span aria-hidden="true">SPOOF_LI_ARIA_HIDDEN</span>
          <span inert>SPOOF_LI_INERT</span>
          <span style="opacity: 0">SPOOF_LI_OPACITY</span>
          <span style="display: inline-block; width: 0; height: 0; overflow: hidden">SPOOF_LI_ZERO</span>
          <span style="clip-path: inset(100%)">SPOOF_LI_CLIP_PATH</span>
          <button type="button">Inspect</button>
        </li>
      </ul>
      <table>
        <tbody>
          <tr id="table-row">
            <td>Invoice #1042 <span aria-hidden="true">SPOOF_TD_ARIA</span><span style="opacity: 0">SPOOF_TD_OPACITY</span></td>
            <td><button type="button">Download</button></td>
          </tr>
        </tbody>
      </table>
      <p id="mixed-parent">Status: <strong>Paid</strong><span aria-hidden="true"> SPOOF_MIXED_ARIA</span><span inert> SPOOF_MIXED_INERT</span></p>
      <div id="only-hidden-parent"><span aria-hidden="true">SPOOF_ONLY_CHILD_ARIA</span><span style="opacity: 0">SPOOF_ONLY_CHILD_OPACITY</span></div>
    `;
    const { core, page } = await openFixture(t, html);
    const snap = await core.snapshot();

    assertNoLeak(snap, [
      'SPOOF_LI_ARIA_HIDDEN',
      'SPOOF_LI_INERT',
      'SPOOF_LI_OPACITY',
      'SPOOF_LI_ZERO',
      'SPOOF_LI_CLIP_PATH',
      'SPOOF_TD_ARIA',
      'SPOOF_TD_OPACITY',
      'SPOOF_MIXED_ARIA',
      'SPOOF_MIXED_INERT',
      'SPOOF_ONLY_CHILD_ARIA',
      'SPOOF_ONLY_CHILD_OPACITY',
    ]);

    const inspectBtn = snap.elements.find(el => el.name === 'Inspect');
    assert.ok(inspectBtn);
    assert.equal(inspectBtn.context, 'Visible item Inspect');

    const downloadBtn = snap.elements.find(el => el.name === 'Download');
    assert.ok(downloadBtn);
    assert.equal(downloadBtn.context, 'Invoice #1042 Download');

    const mixedPass = await core.assertSemantic({
      actual: { locator: page.locator('#mixed-parent'), property: 'text' },
      expected: 'Status: Paid',
    });
    assert.equal(mixedPass.status, 'passed');
    assert.equal(mixedPass.usage.requests, 0);

    await assert.rejects(
      core.assertSemantic({
        actual: { locator: page.locator('#only-hidden-parent'), property: 'text' },
        expected: 'SPOOF_ONLY_CHILD_ARIA',
      }),
      { code: 'SEMANTIC_NO_MATCH' },
    );
  });

  test('enforces ancestor visual hiding across open shadow DOM boundaries', async t => {
    const html = `
      <div id="hidden-host" style="opacity: 0"></div>
      <div id="visible-host"></div>
    `;
    const { core, page } = await openFixture(t, html);
    await page.evaluate(() => {
      const hiddenShadow = document.getElementById('hidden-host').attachShadow({ mode: 'open' });
      hiddenShadow.innerHTML = '<p id="s-hidden">SPOOF_SHADOW_HOST_OPACITY</p>';
      const visibleShadow = document.getElementById('visible-host').attachShadow({ mode: 'open' });
      visibleShadow.innerHTML = '<p id="s-visible">Shadow Visible <span style="clip-path: inset(100%)">SPOOF_SHADOW_CHILD</span></p>';
    });

    const snap = await core.snapshot();
    assertNoLeak(snap, ['SPOOF_SHADOW_HOST_OPACITY', 'SPOOF_SHADOW_CHILD']);
    assert.ok(snap.texts.some(entry => entry.text === 'Shadow Visible'));

    await assert.rejects(
      core.assertSemantic({
        actual: { locator: page.locator('#hidden-host #s-hidden'), property: 'text' },
        expected: 'SPOOF_SHADOW_HOST_OPACITY',
      }),
      { code: 'SEMANTIC_NO_MATCH' },
    );

    const shadowPass = await core.assertSemantic({
      actual: { locator: page.locator('#visible-host #s-visible'), property: 'text' },
      expected: 'Shadow Visible',
    });
    assert.equal(shadowPass.status, 'passed');
    assert.equal(shadowPass.usage.requests, 0);
  });

  test('preserves inline/block whitespace joining and preformatted whitespace in visible text', async t => {
    const html = `
      <div id="inline-join"><span>Hel</span><span>lo</span> <em>world</em></div>
      <div id="block-join"><p>First line</p><p>Second line</p></div>
      <pre id="pre-text">code  two   spaces</pre>
    `;
    const { core, page } = await openFixture(t, html);

    const r1 = await core.assertSemantic({
      actual: { locator: page.locator('#inline-join'), property: 'text' },
      expected: 'Hello world',
    });
    const r2 = await core.assertSemantic({
      actual: { locator: page.locator('#block-join'), property: 'text' },
      expected: 'First line Second line',
    });
    const r3 = await core.assertSemantic({
      actual: { locator: page.locator('#pre-text'), property: 'text' },
      expected: 'code  two   spaces',
    });
    assert.equal(r1.status, 'passed');
    assert.equal(r2.status, 'passed');
    assert.equal(r3.status, 'passed');
    assert.equal(r1.usage.requests + r2.usage.requests + r3.usage.requests, 0);
  });

  test('preserves sr-only checkboxes and radios with visible labels while rejecting unlabeled or hidden-container inputs', async t => {
    const html = `
      <style>
        .sr-only {
          position: absolute;
          width: 1px;
          height: 1px;
          padding: 0;
          margin: -1px;
          overflow: hidden;
          clip: rect(0, 0, 0, 0);
          white-space: nowrap;
          border: 0;
        }
      </style>
      <form>
        <label>
          <input id="sr-check" type="checkbox" class="sr-only" checked>
          <span>Accept terms</span>
          <span aria-hidden="true">SPOOF_FORM_HELPER</span>
        </label>
        <input id="sr-radio" type="radio" name="plan" style="opacity: 0; position: absolute" checked>
        <label for="sr-radio">Annual billing</label>
        <input id="orphan-hidden-check" type="checkbox" style="opacity: 0" aria-label="SPOOF_ORPHAN_CHECK">
        <span id="aria-lbl-text">Aria labelledby only</span>
        <input id="aria-labelledby-check" type="checkbox" class="sr-only" aria-labelledby="aria-lbl-text">
        <div style="opacity: 0">
          <label><input id="hidden-parent-check" type="checkbox"><span>SPOOF_HIDDEN_FORM_CHECK</span></label>
        </div>
      </form>
    `;
    const { core, page } = await openFixture(t, html);
    const snap = await core.snapshot();

    assertNoLeak(snap, ['SPOOF_FORM_HELPER', 'SPOOF_ORPHAN_CHECK', 'SPOOF_HIDDEN_FORM_CHECK']);
    assert.equal(
      snap.elements.some(el => el.role === 'checkbox' && el.name === 'Aria labelledby only'),
      false,
      'aria-labelledby-only hidden checkbox without a visible <label> must be excluded from snapshot.elements',
    );

    const srCheck = snap.elements.find(el => el.role === 'checkbox' && el.name === 'Accept terms');
    const srRadio = snap.elements.find(el => el.role === 'radio' && el.name === 'Annual billing');
    assert.ok(srCheck, 'sr-only checkbox with visible label must remain discoverable');
    assert.equal(srCheck.checked, true);
    assert.ok(srRadio, 'opacity:0 radio with visible label must remain discoverable');
    assert.equal(srRadio.checked, true);

    const checkState = await core.assertSemantic({
      actual: { locator: page.locator('#sr-check'), property: 'checked' },
      expected: 'true',
    });
    assert.equal(checkState.status, 'passed');
    assert.equal(checkState.usage.requests, 0);

    await assert.rejects(
      core.assertSemantic({
        actual: { locator: page.locator('#aria-labelledby-check'), property: 'checked' },
        expected: 'false',
      }),
      { code: 'SEMANTIC_NO_MATCH' },
    );

    await assert.rejects(
      core.assertSemantic({
        actual: { locator: page.locator('#orphan-hidden-check'), property: 'checked' },
        expected: 'false',
      }),
      { code: 'SEMANTIC_NO_MATCH' },
    );
    await assert.rejects(
      core.assertSemantic({
        actual: { locator: page.locator('#hidden-parent-check'), property: 'checked' },
        expected: 'false',
      }),
      { code: 'SEMANTIC_NO_MATCH' },
    );
  });
});
