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

test('design_audit catches nested clipped text and meaningful single-character labels without false positives (#290)', async t => {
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
      #nested-clipped { width: 140px; height: 20px; overflow: hidden; }
      #nested-clipped span { display: block; overflow: visible; }
      #nested-ok { width: 140px; height: 60px; overflow: hidden; }
      #nested-ok span { display: block; overflow: visible; }
      #clamped { width: 140px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; }
      #single-ja { font-size: 8px; color: #aaaaaa; }
      #pair-ja { font-size: 8px; color: #aaaaaa; }
      #decorative-dot { font-size: 8px; color: #aaaaaa; }
    </style>
    <main>
      <div id="nested-clipped"><span id="nested-clipped-child">This nested child text wraps to a second line that is clipped by its parent.</span></div>
      <div id="nested-ok"><span id="nested-ok-child">This nested child fits comfortably.</span></div>
      <div id="clamped"><span>Line clamped intentionally to one line with ellipsis behavior.</span></div>
      <span id="single-ja">次</span>
      <span id="pair-ja">次へ</span>
      <span id="decorative-dot">•</span>
    </main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const result = await runDesignAudit(page);
  const clipped = result.runs[0].issues.filter(i => i.kind === 'text_clipped').map(i => i.selector);
  const tiny = new Set(result.runs[0].issues.filter(i => i.kind === 'tiny_font').map(i => i.selector));
  const lowContrast = new Set(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector));

  assert.deepEqual(clipped.filter(s => s === '#nested-clipped' || s === '#nested-clipped-child'), ['#nested-clipped']);
  assert.ok(!clipped.includes('#nested-ok'));
  assert.ok(!clipped.includes('#clamped'));
  assert.ok(tiny.has('#single-ja'), 'single CJK character label must be checked for tiny_font');
  assert.ok(lowContrast.has('#single-ja'), 'single CJK character label must be checked for low_contrast');
  assert.ok(tiny.has('#pair-ja'));
  assert.ok(lowContrast.has('#pair-ja'));
  assert.ok(!tiny.has('#decorative-dot'), 'single decorative symbol should not trigger tiny_font');
  assert.ok(!lowContrast.has('#decorative-dot'), 'single decorative symbol should not trigger low_contrast');
});

test('design_audit alpha-composites foreground and ancestor background colors before WCAG contrast (#289)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent(`
    <style>
      body { margin: 0; background: #ffffff; font: 16px/20px sans-serif; }
      #opaque-ok { color: rgb(0, 0, 0); background: rgb(255, 255, 255); }
      #fg-40 { color: rgba(0, 0, 0, 0.4); background: rgb(255, 255, 255); }
      #fg-51 { color: rgba(0, 0, 0, 0.51); background: rgb(255, 255, 255); }
      .dark-parent { background: rgb(0, 0, 0); }
      #black-on-tint { color: rgb(0, 0, 0); background: rgba(255, 255, 255, 0.2); }
      #white-on-tint { color: rgb(255, 255, 255); background: rgba(255, 255, 255, 0.2); }
      #gradient-bg { color: rgb(255, 255, 255); background: linear-gradient(90deg, #000, #222); }
    </style>
    <main>
      <p id="opaque-ok">Opaque black on white</p>
      <p id="fg-40">Forty percent black on white</p>
      <p id="fg-51">Fifty-one percent black on white</p>
      <div class="dark-parent">
        <p id="black-on-tint">Black over 20% white on black</p>
        <p id="white-on-tint">White over 20% white on black</p>
      </div>
      <p id="gradient-bg">White on gradient</p>
    </main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const result = await runDesignAudit(page);
  const lowContrast = new Set(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector));

  assert.ok(!lowContrast.has('#opaque-ok'), 'opaque black on white must pass');
  assert.ok(lowContrast.has('#fg-40'), 'rgba(0,0,0,0.4) on white (~2.85:1) must fail');
  assert.ok(lowContrast.has('#fg-51'), 'rgba(0,0,0,0.51) on white (~4.12:1) must fail');
  assert.ok(lowContrast.has('#black-on-tint'), 'black on rgba(255,255,255,0.2) over black (~1.66:1) must fail');
  assert.ok(!lowContrast.has('#white-on-tint'), 'white on rgba(255,255,255,0.2) over black (~12.63:1) must pass');
  assert.ok(!lowContrast.has('#gradient-bg'), 'unresolvable gradient background must not falsely fail');
});

test('design_audit attributes clipping to actual text fragments rather than unrelated decoration (#290)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body { margin: 0; background: white; color: #111; font: 16px/20px sans-serif; }
      .clip { width: 140px; height: 25px; overflow: hidden; }
      .running { display: block; }
    </style>
    <div id="direct" class="clip">These words are intentionally long enough to wrap into two lines.</div>
    <div id="decoration" class="clip">
      <span class="running">Short caption</span><div aria-hidden="true" style="height:80px;background:#ddd"></div>
    </div>
    <div id="contents" class="clip"><span style="display:contents"><span class="running">Long rendered nested text must wrap onto a lower line which is clipped.</span></span></div>
    <div id="fits" class="clip"><span class="running">Short caption</span></div>
    <div id="scaled" class="clip" style="border:4px solid #ddd;transform:scale(.5);transform-origin:top left">Long scaled text also wraps well beyond its clipped content box.</div>
  `);
  const boxes = await page.evaluate(() => Object.fromEntries(['direct','decoration','contents','fits','scaled'].map(id => {
    const owner = document.getElementById(id);
    const text = owner.querySelector('.running') ?? owner;
    const range = document.createRange();
    range.selectNodeContents(text);
    return [id, {
      boxBottom: owner.getBoundingClientRect().bottom,
      textBottom: range.getBoundingClientRect().bottom,
      scroll: owner.scrollHeight,
      client: owner.clientHeight,
    }];
  })));
  assert.ok(boxes.direct.textBottom > boxes.direct.boxBottom);
  assert.ok(boxes.decoration.scroll > boxes.decoration.client);
  assert.ok(boxes.decoration.textBottom <= boxes.decoration.boxBottom);
  assert.ok(boxes.contents.textBottom > boxes.contents.boxBottom);
  assert.ok(boxes.fits.textBottom <= boxes.fits.boxBottom);
  assert.ok(boxes.scaled.textBottom > boxes.scaled.boxBottom);
  const result = await runDesignAudit(page);
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'text_clipped').map(i => i.selector), ['#direct','#contents','#scaled']);
});

test('design_audit compares equivalent rgba and CSS Color 4 sRGB foregrounds and backgrounds (#289)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{background:white; color:black; font:16px sans-serif}</style>
    <p id="rgb" style="color:rgba(0,0,0,.4)">Equivalent solid foreground</p>
    <p id="srgb" style="color:color(srgb 0 0 0 / .4)">Equivalent solid foreground</p>
    <p id="rgb-bg" style="background:rgba(0,0,0,.4); color:white">Equivalent solid background</p>
    <p id="srgb-bg" style="background:color(srgb 0 0 0 / .4); color:white">Equivalent solid background</p>
    <p id="control" style="color:rgb(0,0,0)">Opaque black control</p>
    <p id="gradient" style="background:linear-gradient(white,black);color:rgba(0,0,0,.4)">Unknown gradient contrast</p>
  `);
  const result = await runDesignAudit(page);
  const issues = result.runs[0].issues.filter(i => i.kind === 'low_contrast');
  assert.deepEqual(issues.map(i => i.selector), ['#rgb','#srgb','#rgb-bg','#srgb-bg']);
  for (const issue of issues) assert.match(issue.message, /2\.85:1/);
});

test('design_audit observes composed text and the real clipping edge even without scroll overflow (#290)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;color:#111;background:white;font:16px/20px sans-serif}.clip{width:140px;height:25px;overflow:hidden}</style>
    <div id="shadow-host" class="clip"></div>
    <div id="slot-host" class="clip">
      <span slot="active" id="slotted" style="display:block">This slotted label is too long to fit the clipping owner and wraps.</span>
      <span slot="unused" id="unassigned" style="font-size:8px;color:#aaa">Unassigned</span>
    </div>
    <p>Visible inline <span id="contents-text" style="display:contents;background:black;color:#aaa;font-size:8px">次</span> text</p>
    <div id="negative-left" class="clip" style="white-space:nowrap;width:160px"><span id="negtext" style="position:relative;left:-30px">Ordinary label</span></div>
    <div id="float-parent" class="clip"><span id="floater" style="position:fixed;left:260px;top:180px">Visible fixed callout</span></div>
    <div id="scroll" style="width:140px;height:25px;overflow:auto"><span id="scroll-text" style="display:block;margin-top:65px;font-size:8px;color:#aaa">Reachable scrolling label</span></div>
    <div id="outer-clip" style="width:140px;height:8px;overflow:hidden"><div id="inner-clip" style="width:60px;height:20px;overflow:hidden;white-space:nowrap">Nested horizontal overflow</div></div>
    <div id="clamp-parent" style="width:140px;height:20px;overflow:hidden"><div id="intentional-clamp" style="width:140px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical">An intentional one-line clamp clips the later lines of this long text without creating a second warning.</div></div>
  `);
  const facts = await page.evaluate(() => {
    const shadowHost = document.getElementById('shadow-host');
    const root = shadowHost.attachShadow({ mode: 'open' });
    root.innerHTML = '<span style="display:block">Ordinary long shadow contents text which must wrap into multiple lines.</span>';
    document.getElementById('slot-host').attachShadow({ mode: 'open' }).innerHTML = '<slot name="active"></slot>';
    const measure = (owner, text) => {
      const range = document.createRange();
      range.selectNodeContents(text);
      const box = owner.getBoundingClientRect(), r = range.getBoundingClientRect();
      return {
        ownerBottom: box.bottom, ownerLeft: box.left, textBottom: r.bottom, textLeft: r.left,
        textHeight: r.height, boxHeight: box.height, textWidth: r.width,
        scrollHeight: owner.scrollHeight, clientHeight: owner.clientHeight,
        scrollWidth: owner.scrollWidth, clientWidth: owner.clientWidth,
      };
    };
    const contents = document.getElementById('contents-text');
    const negative = document.getElementById('negative-left');
    const floater = document.getElementById('floater');
    const floated = floater.getBoundingClientRect();
    return {
      shadow: measure(shadowHost, root.querySelector('span')),
      slot: measure(document.getElementById('slot-host'), document.getElementById('slotted')),
      unassigned: measure(document.getElementById('slot-host'), document.getElementById('unassigned')),
      contents: measure(contents, contents),
      negative: measure(negative, document.getElementById('negtext')),
      visibleFloater: document.elementFromPoint(floated.left + floated.width / 2, floated.top + floated.height / 2) === floater,
      inner: measure(document.getElementById('inner-clip'), document.getElementById('inner-clip')),
      outer: measure(document.getElementById('outer-clip'), document.getElementById('inner-clip')),
    };
  });
  assert.ok(facts.shadow.textBottom > facts.shadow.ownerBottom);
  assert.ok(facts.slot.textBottom > facts.slot.ownerBottom);
  assert.equal(facts.unassigned.textWidth, 0);
  assert.equal(facts.contents.boxHeight, 0);
  assert.ok(facts.contents.textWidth > 0 && facts.contents.textHeight > 0);
  assert.ok(facts.negative.textLeft < facts.negative.ownerLeft - 3);
  assert.equal(facts.negative.scrollWidth, facts.negative.clientWidth);
  assert.equal(facts.visibleFloater, true);
  assert.ok(facts.inner.scrollWidth > facts.inner.clientWidth);
  assert.ok(facts.outer.textBottom > facts.outer.ownerBottom + 3);
  const result = await runDesignAudit(page);
  const warnings = result.runs[0].issues;
  assert.deepEqual({
    clipped: warnings.filter(i => i.kind === 'text_clipped').map(i => [i.selector, i.message.includes('horizontally') ? 'x' : 'y']),
    tiny: warnings.filter(i => i.kind === 'tiny_font').map(i => i.selector),
    contrast: warnings.filter(i => i.kind === 'low_contrast').map(i => i.selector),
  }, {
    clipped: [['#shadow-host','y'],['#slot-host','y'],['#negative-left','x'],['#outer-clip','y'],['#inner-clip','x']],
    tiny: ['#contents-text','#scroll-text'],
    contrast: ['#contents-text','#scroll-text'],
  });
});

test('design_audit uses the actual overflow clip margin and origin, not the scrollport (#290)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 700 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:white;color:#111;font:16px/20px sans-serif}
    .case{width:140px;height:20px;margin-bottom:75px;overflow:clip}</style>
    <div id="allowed-margin" class="case" style="overflow-clip-margin:20px"><span>First line<br><span class="last">Second line</span></span></div>
    <div id="beyond-margin" class="case" style="overflow-clip-margin:20px"><span>First line<br>Second line<br><span class="last">Third line</span></span></div>
    <div id="hidden-margin" class="case" style="overflow:hidden;overflow-clip-margin:20px"><span>First line<br><span class="last">Second line</span></span></div>
    <div id="border-origin" class="case" style="border-bottom:20px solid #ddd;overflow-clip-margin:border-box"><span>First line<br><span class="last">Second line</span></span></div>
    <div id="content-origin" class="case" style="padding-bottom:20px;overflow-clip-margin:content-box"><span>First line<br><span class="last">Second line</span></span></div>
    <div id="allowed-left" class="case" style="overflow:clip;overflow-clip-margin:20px;margin-left:60px;white-space:nowrap"><span class="last" style="position:relative;left:-12px">Outside client edge</span></div>
  `);
  const facts = await page.evaluate(() => Object.fromEntries(['allowed-margin','beyond-margin','hidden-margin','border-origin','content-origin','allowed-left'].map(id => {
    const owner = document.getElementById(id), line = owner.querySelector('.last');
    const box = owner.getBoundingClientRect(), text = line.getBoundingClientRect();
    const hit = document.elementFromPoint(id === 'allowed-left' ? text.left + 2 : text.left + text.width / 2, text.top + text.height / 2);
    const st = getComputedStyle(owner);
    return [id, {
      margin: st.getPropertyValue('overflow-clip-margin'),
      textBottom: text.bottom, clientBottom: box.top + owner.clientTop + owner.clientHeight,
      textLeft: text.left, clientLeft: box.left + owner.clientLeft,
      hit: hit === line || line.contains(hit),
    }];
  })));
  assert.ok(facts['allowed-margin'].textBottom > facts['allowed-margin'].clientBottom + 3);
  assert.ok(facts['beyond-margin'].textBottom > facts['beyond-margin'].clientBottom + 20);
  assert.equal(facts['beyond-margin'].hit, false);
  assert.equal(facts['hidden-margin'].hit, false);
  // Older engines may not implement all computed values. The actual visible line is the oracle.
  assert.equal(facts['allowed-margin'].hit, facts['allowed-margin'].margin.includes('20px'));
  assert.equal(facts['border-origin'].hit, facts['border-origin'].margin.includes('border-box'));
  assert.equal(facts['content-origin'].hit, !facts['content-origin'].margin.includes('content-box'));
  assert.ok(facts['allowed-left'].textLeft < facts['allowed-left'].clientLeft - 3);
  assert.equal(facts['allowed-left'].hit, facts['allowed-left'].margin.includes('20px'));
  const result = await runDesignAudit(page);
  const expected = Object.entries(facts).filter(([, fact]) => !fact.hit).map(([id]) => '#' + id);
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'text_clipped').map(i => i.selector), expected);
});
