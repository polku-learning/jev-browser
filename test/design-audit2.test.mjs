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

test('design_audit does not invent a clip warning for mixed-axis overflow (#317)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  await page.setContent(`
    <style>body{margin:0;background:white;font:16px/20px sans-serif}
    .c{width:140px;height:20px;margin-left:60px;margin-bottom:50px;white-space:nowrap;overflow-clip-margin:20px}
    .c span{position:relative;left:-12px;background:red;color:red}</style>
    <div id="mixed" class="c" style="overflow-x:clip;overflow-y:visible"><span>Clipped?</span></div>
    <div id="dual" class="c" style="overflow:clip"><span>Clipped?</span></div>
  `);
  const dualHit = await page.evaluate(() => {
    const line = document.querySelector('#dual span');
    const rect = line.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + 2, rect.top + rect.height / 2);
    return hit === line || line.contains(hit);
  });
  const result = await runDesignAudit(page, { maxIssues: 100 });
  assert.deepEqual(
    result.runs[0].issues.filter(i => i.kind === 'text_clipped').map(i => i.selector),
    dualHit ? [] : ['#dual']
  );
});
