import assert from 'node:assert/strict';
import test from 'node:test';
import { runDesignAudit } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

const valid1x1Png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('design_audit applies checkReducedMotion across viewport/colorScheme matrix and restores media state (#240)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent(`
    <style>
      @keyframes sway { from { transform: translateX(0); } to { transform: translateX(8px); } }
      body { margin: 0; background: #ffffff; color: #111111; }
      #moving { width: 120px; height: 48px; animation: sway 1s infinite; }
    </style>
    <main><div id="moving">Animated box</div></main>
  `);

  const standalone = await runDesignAudit(page, { checkReducedMotion: true });
  assert.equal(standalone.runs.length, 1);
  assert.equal(standalone.runs[0].summary.byKind.reduced_motion_ignored, 1);

  const initialReduced = await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const matrix = await runDesignAudit(page, {
    viewports: ['mobile', 'desktop'],
    colorSchemes: ['light', 'dark'],
    checkReducedMotion: true,
  });
  assert.equal(matrix.runs.length, 4);
  for (const run of matrix.runs) {
    assert.equal(run.summary.byKind.reduced_motion_ignored, 1, `expected reduced_motion_ignored in ${run.viewport.width}px/${run.colorScheme}`);
  }

  const reducedAfter = await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  assert.equal(reducedAfter, initialReduced, 'reducedMotion media emulation must be restored after matrix run');
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
});

test('design_audit detects broken images inside open Shadow DOM while passing valid shadow images (#256)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent('<main><div id="host"></div></main>');
  await page.evaluate(() => {
    const host = document.getElementById('host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<img id="shadow-broken" src="data:image/png;base64,invalid" width="40" height="40" alt="broken" />';
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const brokenRes = await runDesignAudit(page);
  assert.equal(brokenRes.passed, false);
  assert.equal(brokenRes.runs[0].summary.byKind.broken_image, 1);
  assert.ok(brokenRes.runs[0].issues.some(i => i.kind === 'broken_image' && i.selector === '#shadow-broken'));

  await page.setContent('<main><div id="host"></div></main>');
  await page.evaluate(src => {
    const host = document.getElementById('host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<img id="shadow-ok" src="${src}" width="40" height="40" alt="ok" />`;
  }, valid1x1Png);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const validRes = await runDesignAudit(page);
  assert.equal(validRes.passed, true);
  assert.equal(validRes.runs[0].summary.byKind.broken_image, undefined);
});

test('design_audit rejects viewport mutation on borrowed page with viewport=null without mutating it (#257)', async t => {
  const browser = await fixtureBrowser();
  const nullContext = await browser.newContext({ viewport: null });
  const nullPage = await nullContext.newPage();
  t.after(async () => {
    await nullContext.close();
    await browser.close();
  });

  await nullPage.setContent('<main><p style="color:#111;background:#fff">Hello world</p></main>');
  assert.equal(nullPage.viewportSize(), null);

  await assert.rejects(
    () => runDesignAudit(nullPage, { preset: 'mobile-one-hand' }),
    { code: 'INVALID_ARGUMENT' },
  );
  assert.equal(nullPage.viewportSize(), null, 'viewport must remain null after rejected preset');

  await assert.rejects(
    () => runDesignAudit(nullPage, { viewports: ['mobile'] }),
    { code: 'INVALID_ARGUMENT' },
  );
  assert.equal(nullPage.viewportSize(), null, 'viewport must remain null after rejected viewport matrix');

  // Non-viewport-mutating colorScheme audit still works on viewport=null page
  const schemeOnly = await runDesignAudit(nullPage, { colorSchemes: ['dark'] });
  assert.equal(schemeOnly.runs.length, 1);
  assert.equal(nullPage.viewportSize(), null);
});

test('design_audit detects vertically clipped text in overflow:hidden and overflow:clip cards without flagging normal wrapping (#263)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent(`
    <style>
      body { margin: 0; background: #ffffff; color: #111111; font: 16px/20px sans-serif; }
      #v-hidden { width: 150px; height: 20px; overflow: hidden; }
      #v-clip { width: 150px; height: 20px; overflow: clip; }
      #wrapped-ok { width: 150px; overflow: hidden; }
      #h-hidden { width: 100px; white-space: nowrap; overflow-x: hidden; }
    </style>
    <main>
      <p id="v-hidden">This card description wraps onto a second line that is hidden vertically.</p>
      <p id="v-clip">This card description wraps onto a second line that is clipped vertically.</p>
      <p id="wrapped-ok">This card description wraps onto a second line and remains completely visible.</p>
      <p id="h-hidden">This single line text overflows horizontally past one hundred pixels.</p>
    </main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const result = await runDesignAudit(page);
  const clipped = result.runs[0].issues.filter(i => i.kind === 'text_clipped');
  const selectors = new Set(clipped.map(i => i.selector));

  assert.ok(selectors.has('#v-hidden'), 'overflow:hidden fixed-height vertical clip must be reported');
  assert.ok(selectors.has('#v-clip'), 'overflow:clip fixed-height vertical clip must be reported');
  assert.ok(selectors.has('#h-hidden'), 'horizontal overflow:hidden clip must still be reported');
  assert.ok(!selectors.has('#wrapped-ok'), 'fully visible multi-line wrapped text must not be flagged');
});

test('design_audit includes standard ARIA switch/radio controls in touch-target and overlap checks (#267)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent(`
    <style>
      body { margin: 0; background: #ffffff; color: #111111; }
      .box { position: absolute; width: 24px; height: 24px; background: #111111; color: #ffffff; }
      #aria-switch { top: 20px; left: 20px; }
      #aria-radio { top: 20px; left: 30px; }
      #plain-div { top: 100px; left: 20px; }
    </style>
    <main>
      <div id="aria-switch" class="box" role="switch" aria-label="Daily reminders" aria-checked="false" tabindex="0"></div>
      <div id="aria-radio" class="box" role="radio" aria-label="Option A" aria-checked="false" tabindex="0"></div>
      <div id="plain-div" class="box" aria-label="Decorative badge"></div>
    </main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const result = await runDesignAudit(page);
  const smallTargets = new Set(result.runs[0].issues.filter(i => i.kind === 'small_touch_target').map(i => i.selector));
  const overlaps = result.runs[0].issues.filter(i => i.kind === 'element_overlap');

  assert.ok(smallTargets.has('#aria-switch'), '24x24 role=switch must be flagged as small_touch_target');
  assert.ok(smallTargets.has('#aria-radio'), '24x24 role=radio must be flagged as small_touch_target');
  assert.ok(!smallTargets.has('#plain-div'), 'non-interactive div with aria-label must not be flagged');
  assert.equal(overlaps.length, 1, 'overlapping role=switch and role=radio must trigger element_overlap');
  assert.equal(result.passed, false);
});
