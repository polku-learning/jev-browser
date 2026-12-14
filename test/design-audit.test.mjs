import assert from 'node:assert/strict';
import test from 'node:test';
import { runDesignAudit } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

const warningSpans = count =>
  Array.from({ length: count }, (_, index) => `<span id="tiny-${index}" style="font-size:9px;color:#111111;background:#ffffff;display:inline-block">w${index}</span>`).join('');

const brokenImageMarkup = '<img id="broken-tail" src="data:image/png;base64,invalid" width="40" height="40" alt="broken" />';

test('runDesignAudit separates full-DOM error judgment from maxIssues sample cap regardless of DOM order', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent(`
    <style>body { margin: 0; background: #ffffff; }</style>
    <main>${warningSpans(35)}${brokenImageMarkup}</main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const warningsFirst = await runDesignAudit(page, { maxIssues: 30 });

  await page.setContent(`
    <style>body { margin: 0; background: #ffffff; }</style>
    <main>${brokenImageMarkup}${warningSpans(35)}</main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const errorFirst = await runDesignAudit(page, { maxIssues: 30 });

  assert.equal(warningsFirst.passed, false);
  assert.equal(errorFirst.passed, false);
  assert.equal(warningsFirst.totalErrors, 1);
  assert.equal(errorFirst.totalErrors, 1);
  assert.equal(warningsFirst.totalWarnings, 35);
  assert.equal(errorFirst.totalWarnings, 35);
  assert.deepEqual(warningsFirst.runs[0].summary.byKind, errorFirst.runs[0].summary.byKind);
  assert.equal(warningsFirst.runs[0].summary.byKind.broken_image, 1);
  assert.equal(warningsFirst.runs[0].summary.byKind.tiny_font, 35);
  assert.equal(warningsFirst.runs[0].issues.length, 30);
  assert.equal(warningsFirst.runs[0].summary.totalIssues, 36);
  assert.equal(warningsFirst.runs[0].summary.issuesTruncated, true);
  assert.ok(warningsFirst.runs[0].issues.some(issue => issue.kind === 'broken_image'));
});

test('runDesignAudit scans beyond 800 DOM elements without silently truncating tail errors', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  const filler = Array.from({ length: 850 }, (_, index) => `<div id="f-${index}" style="width:1px;height:1px"></div>`).join('');
  await page.setContent(`
    <style>body { margin: 0; background: #ffffff; }</style>
    <main>${filler}${brokenImageMarkup}</main>
  `);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const result = await runDesignAudit(page, { maxIssues: 30 });
  assert.equal(result.passed, false);
  assert.equal(result.totalErrors, 1);
  assert.ok(result.runs[0].summary.scannedElements >= 851);
  assert.equal(result.runs[0].summary.byKind.broken_image, 1);
  assert.ok(result.runs[0].issues.some(issue => issue.selector === '#broken-tail'));
});

test('mobile-one-hand preset keeps scrolled sticky occlusion errors even after 35 warnings and respects maxIssues', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent(`
    <style>
      body { margin: 0; height: 1400px; background: #ffffff; }
      #sticky-bar { position: fixed; bottom: 0; left: 0; right: 0; height: 80px; background: #111; color: #fff; z-index: 99; }
      #covered-after-scroll { position: absolute; top: 1020px; left: 20px; width: 140px; height: 48px; background: #111; color: #fff; z-index: 1; }
    </style>
    <main>
      ${warningSpans(35)}
      <button id="covered-after-scroll">Submit</button>
      <div id="sticky-bar">Sticky Bar</div>
    </main>
  `);

  const result = await runDesignAudit(page, { preset: 'mobile-one-hand', maxIssues: 30 });
  assert.equal(result.passed, false);
  assert.ok(result.totalErrors >= 1);
  assert.ok((result.runs[0].summary.byKind.sticky_occlusion ?? 0) >= 1);
  assert.ok(result.runs[0].issues.length <= 30);
  assert.ok(result.runs[0].issues.some(issue => issue.kind === 'sticky_occlusion'));
  assert.equal(result.runs[0].summary.issuesTruncated, true);
});
