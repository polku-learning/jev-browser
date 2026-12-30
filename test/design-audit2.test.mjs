import assert from 'node:assert/strict';
import test from 'node:test';
import { runDesignAudit } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

test('design_audit flags every running animation entry in a multi-entry list (#323)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body{margin:0;background:white;color:#111}
      @keyframes move{from{transform:translateX(0)} to{transform:translateX(30px)}}
      @keyframes fade{from{opacity:1} to{opacity:.5}}
      .card{width:100px;height:40px}
      #single{animation:move 1s linear infinite}
      #multi{animation:none 0s linear,move 1s linear infinite}
      #two{animation:fade 1s linear infinite,move 1s linear infinite}
      #paused{animation:fade 1s linear infinite paused,move 1s linear infinite running}
    </style>
    <div id="single" class="card">Single</div>
    <div id="multi" class="card">Multiple</div>
    <div id="two" class="card">Two running</div>
    <div id="paused" class="card">Paused then running</div>
    <div id="static" class="card">Static</div>
  `);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const result = await runDesignAudit(page);
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'reduced_motion_ignored').map(i => i.selector), ['#single', '#multi', '#two', '#paused']);
  await page.emulateMedia({ reducedMotion: null });
});

test('design_audit flags fixed overlay occlusion inside an open ShadowRoot (#322)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:white;color:#111}
    #save{position:absolute;top:740px;left:20px;width:200px;height:60px}</style>
    <button id="save">Save</button><div id="host"></div>
    <script>
      const overlay=document.createElement('div');
      overlay.id='overlay'; overlay.textContent='Fixed information';
      overlay.style.cssText='position:fixed;bottom:0;left:0;right:0;height:120px;background:white;color:#111;z-index:999';
      document.getElementById('host').attachShadow({mode:'open'}).append(overlay);
    </script>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.equal(result.passed, false);
  assert.ok(result.runs[0].issues.some(i => i.kind === 'sticky_occlusion' && i.selector === '#save'));
});

test('design_audit accounts for ancestor group opacity in contrast (#320)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:white;color:#000;font:16px/20px sans-serif}
    .line{width:200px;height:30px}
    .wrapper{opacity:.2}</style>
    <div id="normal" class="line">MMMM Compare text</div>
    <div class="wrapper"><div id="opacity" class="line">MMMM Compare text</div></div>
    <div id="equiv" class="line" style="color:#ccc">MMMM Compare text</div>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector), ['#opacity', '#equiv']);
});

test('design_audit resolves opaque panel contrast over an ancestor gradient (#320)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body{margin:0;color:#111;background:white;font:16px/20px sans-serif}
      .under{background-image:linear-gradient(red,blue);width:220px;padding:10px}
      .panel,.control{background:white;color:#ccc;width:200px;height:44px}
    </style>
    <div class=under><p id=panel class=panel>Opaque panel text</p></div>
    <p id=control class=control>Identical visible text</p>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector), ['#panel', '#control']);
});

test('design_audit does not assign uncomposited contrast through painted blend groups (#320)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body{margin:0;background:white;font:20px/30px sans-serif}
      .backdrop{background-image:linear-gradient(#f00,#f00);width:280px}
      .panel{background:white;color:#0f0;margin:0;width:280px;height:40px}
      .blend{mix-blend-mode:multiply}
      .contents{display:contents}
    </style>
    <div class=backdrop><p class=panel id=normal>MMMMMMMM Normal</p></div>
    <div class=backdrop><p class="panel blend" id=self>MMMMMMMM Self blend</p></div>
    <div class=backdrop><div class=blend><p class=panel id=nested>MMMMMMMM Group blend</p></div></div>
    <div class=backdrop><div class="blend contents"><p class=panel id=contents>MMMMMMMM Contents only</p></div></div>
    <p class=panel id=literal style="background:#f00;color:black">MMMMMMMM Literal</p>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector), ['#normal', '#contents']);
});

test('design_audit keeps ordinary contrast for the root canvas with a blend declaration (#320)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>html{background:white}body{margin:0;background:white}
      .panel{background:#fff;color:#0f0;margin:0;width:280px;height:40px;font:bold 24px/40px monospace}</style>
    <p id=rootText class=panel>MMMMMMMM Root</p>
  `);
  const lowContrast = async () => (await runDesignAudit(page, { maxIssues: 100 })).runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector);
  assert.deepEqual(await lowContrast(), ['#rootText']);
  await page.evaluate(() => { document.documentElement.style.mixBlendMode = 'multiply'; });
  assert.deepEqual(await lowContrast(), ['#rootText']);
});

test('design_audit keeps backing gradient under outer group opacity inconclusive (#320)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body{margin:0;color:#111;background:white;font:16px/20px sans-serif}
      .under{background-image:linear-gradient(red,blue);width:220px;padding:10px}
      .wrap{opacity:.5}
      .panel,.control{background:white;color:#ccc;width:200px;height:44px}
    </style>
    <div class=under>
      <div class=wrap><p id=exposed class=panel>Panel through group</p></div>
      <p id=translucent style="background:rgba(255,255,255,.5);color:#ccc;width:200px;height:44px">Translucent panel</p>
    </div>
    <p id=control class=control>Identical visible text</p>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector), ['#control']);
});

test('design_audit ignores defects in an inert opacity-zero subtree (#319)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{background:white;color:#111}
    .group{position:absolute;top:10px;left:10px;opacity:0;pointer-events:none}
    .group button{width:22px;height:22px;position:absolute;left:0;top:0}</style>
    <button id="normal" style="width:80px;height:44px;margin-top:120px">OK</button>
    <div class="group" inert>
      <button id="one">1</button><button id="two">2</button>
    </div>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.equal(result.passed, true);
  assert.equal(result.runs[0].issues.length, 0);
});

test('design_audit ignores nested inert opacity-zero subtree regardless of ancestor order (#319)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;color:#111;background:white}
    .zero{opacity:0;position:absolute;left:10px;top:10px}
    .zero button{width:22px;height:22px;position:absolute;left:0;top:0}
    #normal{position:absolute;left:100px;top:100px;width:80px;height:44px}</style>
    <section inert><div class=zero><button id=one>1</button><button id=two>2</button></div></section>
    <button id=normal>OK</button>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.equal(result.passed, true);
  assert.equal(result.runs[0].issues.length, 0);
});

test('design_audit reports mixed-axis clipping only when actual paint is clipped (#317)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:#fff;color:#111;font:16px/20px sans-serif}
    .c{width:140px;height:20px;margin-left:60px;margin-bottom:50px;white-space:nowrap;overflow-clip-margin:20px}
    .c span{position:relative;left:-12px;background:white;color:#111}</style>
    <div id="mixed" class="c" style="overflow-x:clip;overflow-y:visible"><span>Clipped?</span></div>
    <div id="dual" class="c" style="overflow:clip"><span>Clipped?</span></div>
  `);
  const hits = await page.evaluate(() => {
    const hit = id => {
      const line = document.querySelector('#' + id + ' span');
      const rect = line.getBoundingClientRect();
      const found = document.elementFromPoint(rect.left + 2, rect.top + rect.height / 2);
      return found === line || line.contains(found);
    };
    return { mixed: hit('mixed'), dual: hit('dual') };
  });
  const result = await runDesignAudit(page, { maxIssues: 100 });
  const expected = [];
  if (!hits.mixed) expected.push('#mixed');
  if (!hits.dual) expected.push('#dual');
  assert.deepEqual(
    result.runs[0].issues.filter(i => i.kind === 'text_clipped').map(i => i.selector),
    expected
  );
});

test('design_audit observes mixed-axis clipping consistently through an open ShadowRoot (#317)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:white;color:#111;font:16px/20px sans-serif}
    #host{display:block;position:relative;left:60px;width:140px;height:40px}
    .c{width:140px;height:20px;margin-left:60px;white-space:nowrap;overflow-clip-margin:20px;overflow-x:clip;overflow-y:visible}
    .c span{position:relative;left:-12px;background:white;color:#111}</style>
    <div id=host></div><div id=light class=c><span>Clipped?</span></div>
    <script>host.attachShadow({mode:'open'}).innerHTML='<style>.c{width:140px;height:20px;white-space:nowrap;overflow-clip-margin:20px;overflow-x:clip;overflow-y:visible}.c span{position:relative;left:-12px;background:white;color:#111}</style><div id=shadowclip class=c><span id=shadowtext>Clipped?</span></div>'</script>
  `);
  const facts = await page.evaluate(() => {
    const composedHit = (x, y) => {
      let root = document;
      for (let hops = 0; hops < 16; hops++) {
        const hit = root.elementFromPoint(x, y);
        if (!hit) return null;
        if (hit.shadowRoot) { root = hit.shadowRoot; continue; }
        return hit;
      }
      return null;
    };
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const hit = composedHit(rect.left + 2, rect.top + rect.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    return {
      light: visible(document.querySelector('#light span')),
      shadow: visible(document.getElementById('host').shadowRoot.getElementById('shadowtext')),
    };
  });
  const result = await runDesignAudit(page, { maxIssues: 100 });
  const expected = [];
  if (!facts.light) expected.push('#light');
  if (!facts.shadow) expected.push('#shadowclip');
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'text_clipped').map(i => i.selector).sort(), expected.sort());
});

test('design_audit repeats shorter animation lists across animation names (#323)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>@keyframes shift{from{transform:translateX(0px)}to{transform:translateX(60px)}}
    .card{width:100px;height:44px}
    #repeat{animation-name:none,shift;animation-duration:2s;animation-play-state:running;animation-iteration-count:infinite;animation-timing-function:linear}
    #explicit{animation-name:none,shift;animation-duration:0s,2s;animation-play-state:paused,running;animation-iteration-count:1,infinite;animation-timing-function:linear}</style>
    <div id=repeat class=card>Repeat list</div><div id=explicit class=card>Explicit list</div>
  `);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const result = await runDesignAudit(page);
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'reduced_motion_ignored').map(i => i.selector), ['#repeat', '#explicit']);
  await page.emulateMedia({ reducedMotion: null });
});

test('design_audit composites group opacity over both background and text (#320)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:white;color:#111;font:16px/20px sans-serif}
    .group{width:200px;height:40px;background:black;opacity:.5;color:white;font:20px/30px sans-serif}
    .normal{width:200px;height:40px;background:black;color:white;font:20px/30px sans-serif}</style>
    <div class=group id=group><span id=group-text>MMMM</span></div>
    <div class=normal id=opaque>MMMM</div>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector), ['#group-text']);
});

test('design_audit keeps visible text warnings inside inert pointer-events-none ancestors (#319)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <body style="background:white">
    <p id=inert inert style="pointer-events:none;color:#ccc;font-size:8px">Visible but noninteractive text</p>
    <p id=plain style="color:#ccc;font-size:8px">Plain equivalent</p>
    </body>
  `);
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'tiny_font').map(i => i.selector), ['#inert', '#plain']);
  assert.deepEqual(result.runs[0].issues.filter(i => i.kind === 'low_contrast').map(i => i.selector), ['#inert', '#plain']);
});
