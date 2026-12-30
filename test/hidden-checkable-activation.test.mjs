import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { JevBrowser, MemoryTrajectoryStore } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

const SIX_PATTERNS_HTML = `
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
    .row { display: block; margin: 10px 0; }
    .custom-label {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      padding: 4px 8px;
    }
    .box-wrap {
      position: relative;
      display: inline-block;
      width: 20px;
      height: 20px;
    }
    .overlay-input {
      position: absolute;
      inset: 0;
      opacity: 0;
      margin: 0;
    }
    .overlay-box {
      position: absolute;
      inset: 0;
      z-index: 5;
      background: #e5e7eb;
      border: 1px solid #374151;
    }
    .pe-none-input {
      position: absolute;
      opacity: 0;
      pointer-events: none;
    }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 9999;
      background: rgba(0, 0, 0, 0.5);
      display: none;
      align-items: center;
      justify-content: center;
      color: #fff;
    }
    .modal-backdrop.open { display: flex; }
  </style>
  <main>
    <h1>Styled Hidden Checkables</h1>
    <form id="styled-form">
      <div class="row">
        <input id="p1-sr-for" type="checkbox" class="sr-only">
        <label for="p1-sr-for" class="custom-label">Pattern 1 SR For</label>
      </div>
      <div class="row">
        <label class="custom-label">
          <input id="p2-sr-wrap" type="checkbox" class="sr-only">
          <span>Pattern 2 SR Wrapped</span>
        </label>
      </div>
      <div class="row">
        <input id="p3-sr-radio" type="radio" name="billing" value="pro" class="sr-only">
        <label for="p3-sr-radio" class="custom-label">Pattern 3 SR Radio</label>
      </div>
      <div class="row">
        <label class="custom-label">
          <input id="p4-opacity-pe" type="checkbox" class="pe-none-input">
          <span>Pattern 4 Opacity PE None</span>
        </label>
      </div>
      <div class="row">
        <label for="p5-opacity-z" class="custom-label">
          <span class="box-wrap">
            <input id="p5-opacity-z" type="checkbox" class="overlay-input">
            <span class="overlay-box"></span>
          </span>
          <span>Pattern 5 Opacity Z-Index</span>
        </label>
      </div>
      <div class="row">
        <input id="p6-sr-mixed" type="checkbox" class="sr-only">
        <label for="p6-sr-mixed" class="custom-label">Pattern 6 SR Mixed</label>
      </div>
      <div class="row">
        <span id="aria-only-label">Aria Only Hidden</span>
        <input id="p7-aria-only" type="checkbox" class="sr-only" aria-labelledby="aria-only-label">
      </div>
      <div class="row">
        <label for="terms-link-check" class="custom-label">
          <input id="terms-link-check" type="checkbox" class="sr-only">
          I agree to the <a href="#terms-navigated" id="terms-link">Terms of Service</a>
        </label>
      </div>
      <div class="row">
        <label for="editable-label-check" class="custom-label">
          <input id="editable-label-check" type="checkbox" class="sr-only">
          Note: <span id="editable-note" contenteditable="plaintext-only" style="display:inline-block;min-width:220px;padding:4px 8px;border:1px solid #9ca3af;">Editable plaintext note</span>
        </label>
      </div>
    </form>
    <div id="modal" class="modal-backdrop">Blocking Modal Overlay</div>
  </main>
  <script>
    document.getElementById('p6-sr-mixed').indeterminate = true;
  </script>
`;

/** Deterministic scripted engine: answers every choice question in request.questions. */
function scriptedEngine(matcher) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async decide(request) {
      calls += 1;
      const answers = {};
      for (const [key, question] of Object.entries(request.questions)) {
        let choice;
        if (key === 'action') {
          choice = matcher(question.criteria, request.state, calls, key);
        } else if (key.startsWith('effect_') && Object.hasOwn(question.criteria, 'advance')) {
          choice = 'advance';
        } else if (Object.hasOwn(question.criteria, 'continue')) {
          choice = 'continue';
        } else if (Object.hasOwn(question.criteria, '__none__')) {
          choice = '__none__';
        } else {
          choice = Object.keys(question.criteria)[0];
        }
        assert.ok(choice, `scripted engine found no matching choice for ${key} on call ${calls}`);
        answers[key] = { choice, confidence: 1 };
      }
      return {
        answers,
        usage: { requests: 1, inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}

function findChoiceByName(criteria, name, preferredKind) {
  for (const [id, desc] of Object.entries(criteria)) {
    if (typeof desc !== 'object' || desc === null || !desc.target) continue;
    if (desc.target.name !== name) continue;
    if (preferredKind && desc.kind !== preferredKind) continue;
    return id;
  }
  return undefined;
}

async function openFixture(t, engine) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent(SIX_PATTERNS_HTML);
  const core = new JevBrowser({ page, engine, timeoutMs: 2500 });
  t.after(async () => {
    await core.close();
    await context.close();
  });
  return { core, page };
}

describe('Hidden checkable visible-label activation', () => {
  test('native check, click, and fill_form toggle all 6 <label>-backed hidden checkables and enforce radio/idempotency rules', async t => {
    const engine = {
      async decide() {
        throw new Error('native commands must not invoke decision engine');
      },
    };
    const { core, page } = await openFixture(t, engine);

    // 1-5: native('check') with CSS locators
    for (const selector of ['#p1-sr-for', '#p2-sr-wrap', '#p3-sr-radio', '#p4-opacity-pe', '#p5-opacity-z']) {
      await core.native({ command: 'check', target: selector, checked: true });
      assert.equal(await page.locator(selector).isChecked(), true, `${selector} must be checked after native check`);
    }

    // Idempotency: checking an already-checked hidden checkbox/radio is a no-op
    await core.native({ command: 'check', target: '#p1-sr-for', checked: true });
    assert.equal(await page.locator('#p1-sr-for').isChecked(), true);

    // Unchecking a hidden checkbox works; unchecking a checked hidden radio rejects
    await core.native({ command: 'check', target: '#p1-sr-for', checked: false });
    assert.equal(await page.locator('#p1-sr-for').isChecked(), false);
    await assert.rejects(
      core.native({ command: 'check', target: '#p3-sr-radio', checked: false }),
      { code: 'INVALID_ARGUMENT' },
    );

    // 6: indeterminate hidden checkbox via native('click')
    assert.equal(await page.locator('#p6-sr-mixed').evaluate(el => el.indeterminate), true);
    await core.native({ command: 'click', target: '#p6-sr-mixed' });
    const mixedAfterClick = await page.locator('#p6-sr-mixed').evaluate(el => ({
      checked: el.checked,
      indeterminate: el.indeterminate,
    }));
    assert.equal(mixedAfterClick.indeterminate, false);
    assert.equal(mixedAfterClick.checked, true);

    // Reset checkboxes and exercise native('fill_form') across multiple hidden controls
    await page.evaluate(() => {
      for (const id of ['p1-sr-for', 'p2-sr-wrap', 'p4-opacity-pe', 'p5-opacity-z', 'p6-sr-mixed']) {
        const el = document.getElementById(id);
        el.checked = false;
        el.indeterminate = false;
      }
      document.getElementById('p3-sr-radio').checked = false;
    });

    await core.native({
      command: 'fill_form',
      fields: [
        { target: '#p1-sr-for', type: 'checkbox', value: true },
        { target: '#p2-sr-wrap', type: 'checkbox', value: true },
        { target: '#p3-sr-radio', type: 'radio', value: true },
        { target: '#p4-opacity-pe', type: 'checkbox', value: true },
        { target: '#p5-opacity-z', type: 'checkbox', value: true },
        { target: '#p6-sr-mixed', type: 'checkbox', value: true },
      ],
    });

    for (const selector of ['#p1-sr-for', '#p2-sr-wrap', '#p3-sr-radio', '#p4-opacity-pe', '#p5-opacity-z', '#p6-sr-mixed']) {
      assert.equal(await page.locator(selector).isChecked(), true, `${selector} must be checked after fill_form`);
    }
  });

  test('act, run, and trajectory replay toggle all 6 <label>-backed hidden checkables and exclude aria-labelledby-only input', async t => {
    const targetNames = [
      { name: 'Pattern 1 SR For', selector: '#p1-sr-for', kind: 'check' },
      { name: 'Pattern 2 SR Wrapped', selector: '#p2-sr-wrap', kind: 'check' },
      { name: 'Pattern 3 SR Radio', selector: '#p3-sr-radio', kind: 'check' },
      { name: 'Pattern 4 Opacity PE None', selector: '#p4-opacity-pe', kind: 'check' },
      { name: 'Pattern 5 Opacity Z-Index', selector: '#p5-opacity-z', kind: 'check' },
      { name: 'Pattern 6 SR Mixed', selector: '#p6-sr-mixed', kind: 'click' },
    ];
    let currentTarget = targetNames[0];
    const engine = scriptedEngine((criteria, state) => {
      if ((state.goal ?? state.task) === 'Enable Pattern 1 and Pattern 2') {
        const c1 = findChoiceByName(criteria, 'Pattern 1 SR For', 'check');
        if (c1) return c1;
        const c2 = findChoiceByName(criteria, 'Pattern 2 SR Wrapped', 'check');
        if (c2) return c2;
        return '__done__';
      }
      return findChoiceByName(criteria, currentTarget.name, currentTarget.kind);
    });

    const { core, page } = await openFixture(t, engine);

    // aria-labelledby-only hidden input is excluded from snapshot.elements and assertSemantic
    const snap = await core.snapshot();
    assert.equal(
      snap.elements.some(el => el.name === 'Aria Only Hidden'),
      false,
      'aria-labelledby-only hidden input must not appear in snapshot.elements',
    );
    await assert.rejects(
      core.assertSemantic({ actual: { locator: page.locator('#p7-aria-only'), property: 'checked' }, expected: 'false' }),
      { code: 'SEMANTIC_NO_MATCH' },
    );

    // act across all 6 patterns (including click on indeterminate 'mixed' checkbox)
    for (const item of targetNames) {
      currentTarget = item;
      const result = await core.act(`Activate ${item.name}`);
      assert.equal(result.status, 'executed');
      assert.equal(await page.locator(item.selector).isChecked(), true, `${item.name} must be checked after act`);
      if (item.selector === '#p6-sr-mixed') {
        assert.equal(await page.locator(item.selector).evaluate(el => el.indeterminate), false);
      }
    }

    // Reset Pattern 1 and Pattern 2, then exercise run()
    await page.evaluate(() => {
      document.getElementById('p1-sr-for').checked = false;
      document.getElementById('p2-sr-wrap').checked = false;
    });
    const runResult = await core.run('Enable Pattern 1 and Pattern 2', {
      maxSteps: 4,
      until: async p =>
        (await p.locator('#p1-sr-for').isChecked()) && (await p.locator('#p2-sr-wrap').isChecked()),
    });
    assert.equal(runResult.status, 'complete');
    assert.equal(await page.locator('#p1-sr-for').isChecked(), true);
    assert.equal(await page.locator('#p2-sr-wrap').isChecked(), true);

    // Trajectory record + zero-LLM replay on hidden checkable
    const store = new MemoryTrajectoryStore();
    await page.evaluate(() => {
      document.getElementById('p1-sr-for').checked = false;
    });
    currentTarget = targetNames[0];
    const callsBeforeRecord = engine.calls;
    const recorded = await core.act('Check Pattern 1 SR For', { trajectory: { store, record: true } });
    assert.equal(recorded.status, 'executed');
    assert.equal(await page.locator('#p1-sr-for').isChecked(), true);
    assert.equal(engine.calls, callsBeforeRecord + 1);

    await page.evaluate(() => {
      document.getElementById('p1-sr-for').checked = false;
    });
    const callsBeforeReplay = engine.calls;
    const replayed = await core.act('Check Pattern 1 SR For', { trajectory: { store, record: true } });
    assert.equal(replayed.status, 'executed');
    assert.equal(await page.locator('#p1-sr-for').isChecked(), true);
    assert.equal(engine.calls, callsBeforeReplay, 'trajectory replay must toggle hidden checkable with zero engine calls');
  });

  test('nested <a href> inside <label> toggles hidden checkbox without navigating', async t => {
    const engine = scriptedEngine(criteria => findChoiceByName(criteria, 'I agree to the Terms of Service', 'check'));
    const { core, page } = await openFixture(t, engine);

    // Via native('check')
    await core.native({ command: 'check', target: '#terms-link-check', checked: true });
    assert.equal(await page.locator('#terms-link-check').isChecked(), true);
    assert.equal(await page.evaluate(() => location.hash), '', 'native check must not trigger nested link navigation');

    // Uncheck via native('check') and re-check via act()
    await core.native({ command: 'check', target: '#terms-link-check', checked: false });
    assert.equal(await page.locator('#terms-link-check').isChecked(), false);
    assert.equal(await page.evaluate(() => location.hash), '');

    const actResult = await core.act('Check I agree to the Terms of Service');
    assert.equal(actResult.status, 'executed');
    assert.equal(await page.locator('#terms-link-check').isChecked(), true);
    assert.equal(await page.evaluate(() => location.hash), '', 'act check must not trigger nested link navigation');

    // Nested contenteditable="plaintext-only" inside <label> must also be avoided so clicking toggles the checkbox
    await core.native({ command: 'check', target: '#editable-label-check', checked: true });
    assert.equal(await page.locator('#editable-label-check').isChecked(), true);
    assert.notEqual(
      await page.evaluate(() => document.activeElement?.id ?? ''),
      'editable-note',
      'native check must avoid clicking the nested contenteditable="plaintext-only" span',
    );
  });

  test('help-only labels do not navigate and a later clickable label is used', async t => {
    const { core, page } = await openFixture(t, scriptedEngine(() => '__none__'));
    await page.evaluate(() => {
      document.querySelector('main').insertAdjacentHTML('beforeend', `
        <input id="help-only-check" type="checkbox" class="sr-only">
        <label for="help-only-check" style="display:block;width:240px;height:32px;padding:0">
          <a href="#help-only" style="display:block;width:240px;height:32px">Help</a>
        </label>
        <input id="second-label-check" type="checkbox" class="sr-only">
        <label for="second-label-check" style="pointer-events:none">Explanation</label>
        <label for="second-label-check" class="custom-label">Toggle</label>
      `);
    });

    await assert.rejects(
      core.native({ command: 'check', target: '#help-only-check', checked: true }, { timeoutMs: 500 }),
      { code: 'INVALID_ARGUMENT' },
    );
    assert.equal(await page.locator('#help-only-check').isChecked(), false);
    assert.equal(await page.evaluate(() => location.hash), '', 'help-only label must not activate its link');

    await core.native({ command: 'check', target: '#second-label-check', checked: true }, { timeoutMs: 1000 });
    assert.equal(await page.locator('#second-label-check').isChecked(), true);

    await page.evaluate(() => {
      document.querySelector('main').insertAdjacentHTML('beforeend', `
        <input id="disabled-check" type="checkbox" class="sr-only" disabled>
        <label for="disabled-check" class="custom-label">Unavailable</label>
        <input id="enabled-check" type="checkbox" class="sr-only">
        <label for="enabled-check" class="custom-label">Available</label>
      `);
    });
    await assert.rejects(
      core.native({ command: 'click', target: '#disabled-check' }, { timeoutMs: 300 }),
      { code: 'TIMEOUT' },
    );
    assert.equal(await page.locator('#disabled-check').isDisabled(), true);
    assert.equal(await page.locator('#disabled-check').isChecked(), false);
    await page.locator('#disabled-check').evaluate(input => { input.disabled = false; });
    await core.native({ command: 'click', target: '#disabled-check' }, { timeoutMs: 1000 });
    assert.equal(await page.locator('#disabled-check').isChecked(), true);
    await core.native({ command: 'click', target: '#enabled-check' }, { timeoutMs: 1000 });
    assert.equal(await page.locator('#enabled-check').isChecked(), true);
  });

  test('a later safe label activates a hidden checkable when the first label contains only a link', async t => {
    const engine = scriptedEngine(criteria => findChoiceByName(criteria, 'Multi-label activation', 'check'));
    const { core, page } = await openFixture(t, engine);
    await page.evaluate(() => {
      document.querySelector('main').insertAdjacentHTML('beforeend', `
        <input id="multi-label-check" type="checkbox" class="sr-only" aria-label="Multi-label activation">
        <label for="multi-label-check" style="display:block;width:240px;height:32px;padding:0">
          <a href="#incorrect-help" style="display:block;width:240px;height:32px">Help</a>
        </label>
        <label for="multi-label-check" class="custom-label">Toggle</label>
      `);
    });
    const target = page.locator('#multi-label-check');
    await core.native({ command: 'check', target: '#multi-label-check', checked: true });
    assert.equal(await target.isChecked(), true);
    await core.native({ command: 'click', target: '#multi-label-check' });
    assert.equal(await target.isChecked(), false);
    await core.native({ command: 'fill_form', fields: [{ target: '#multi-label-check', type: 'checkbox', value: true }] });
    assert.equal(await target.isChecked(), true);
    await core.native({ command: 'check', target: '#multi-label-check', checked: false });
    const act = await core.act('Check Multi-label activation');
    assert.equal(act.status, 'executed');
    assert.equal(await target.isChecked(), true);
    assert.equal(await page.evaluate(() => location.hash), '', 'no operation may follow the unrelated help link');
  });

  test('modal covering visible <label> still fails with TARGET_OBSCURED across native and act', async t => {
    const engine = scriptedEngine(criteria => findChoiceByName(criteria, 'Pattern 1 SR For', 'check'));
    const { core, page } = await openFixture(t, engine);

    await page.evaluate(() => {
      document.getElementById('modal').classList.add('open');
    });

    await assert.rejects(
      core.native({ command: 'check', target: '#p1-sr-for', checked: true }, { timeoutMs: 800 }),
      { code: 'TARGET_OBSCURED' },
    );
    await assert.rejects(
      core.native({ command: 'click', target: '#p1-sr-for' }, { timeoutMs: 800 }),
      { code: 'TARGET_OBSCURED' },
    );
    await assert.rejects(
      core.native(
        { command: 'fill_form', fields: [{ target: '#p1-sr-for', type: 'checkbox', value: true }] },
        { timeoutMs: 800 },
      ),
      { code: 'TARGET_OBSCURED' },
    );
    await assert.rejects(
      core.act('Check Pattern 1 SR For', { timeoutMs: 1200 }),
      { code: 'TARGET_OBSCURED' },
    );
    assert.equal(await page.locator('#p1-sr-for').isChecked(), false, 'obscured hidden checkbox must remain unchecked');
  });
});
