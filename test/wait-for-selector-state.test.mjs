import test from 'node:test';
import assert from 'node:assert/strict';
import { JevBrowser } from '../dist/index.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

async function setupBrowser(t) {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });
  return { page, core };
}

test('wait_for selector state checks every match rather than only the first DOM match', async t => {
  const { page, core } = await setupBrowser(t);
  await page.setContent('<div class="loading" hidden>One loading</div><div class="loading">Another loading</div>');
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 500 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'hidden', frame: 0 }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'visible', frame: 0 }, { timeoutMs: 500 })).status, 'complete');
  await page.evaluate(() => document.querySelectorAll('.loading').forEach(el => { el.hidden = true; }));
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 500 })).status, 'complete');
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'hidden', frame: 0 }, { timeoutMs: 500 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  await page.setContent('<div id="ready">Ready</div>');
  assert.equal((await core.native({ command: 'wait_for', target: '#ready', state: 'visible' }, { timeoutMs: 500 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '#ready', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  await page.evaluate(() => { document.querySelector('#ready').hidden = true; });
  assert.equal((await core.native({ command: 'wait_for', target: '#ready', state: 'hidden', frame: 0 }, { timeoutMs: 500 })).status, 'complete');
});

test('wait_for selector state checks every match across attached frames', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/child') {
      res.end('<!doctype html><html><body><div class="loading" hidden>Child hidden loading</div><div class="loading">Child loading</div></body></html>');
      return;
    }
    res.end('<!doctype html><html><body><div class="loading" hidden>Main loading</div><iframe src="/child"></iframe></body></html>');
  });
  t.after(() => server.close());
  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  await core.native({ command: 'wait_for', text: 'Child loading' }, { timeoutMs: 3000 });
  const child = page.frames().find(frame => frame.url().endsWith('/child'));
  assert.ok(child);
  const childIndex = page.frames().indexOf(child);
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 1000 })).status, 'complete');
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'visible', frame: childIndex }, { timeoutMs: 1000 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'visible', frame: 0 }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  await child.evaluate(() => { document.querySelectorAll('.loading').forEach(el => { el.hidden = true; }); });
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 1000 })).status, 'complete');
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'hidden', frame: childIndex }, { timeoutMs: 1000 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
});

test('wait_for hidden selector does not falsely complete while matching rows reorder via requestAnimationFrame', async t => {
  const { page, core } = await setupBrowser(t);
  await page.setContent(`
    <main id="rows"><p class="loading" hidden>Hidden</p><p class="loading">Visible</p></main>
    <script>
      window.swaps = 0; window.invariant = true; window.run = true;
      function update() {
        if (!window.run) return;
        rows.append(rows.firstElementChild);
        window.swaps++;
        window.invariant &&= Array.from(rows.children)
          .filter(el => !el.hidden && el.getBoundingClientRect().height > 0).length === 1;
        requestAnimationFrame(update);
      }
      requestAnimationFrame(update);
    </script>
  `);
  let falseCompletes = 0;
  for (let i = 0; i < 24; i++) {
    try {
      await core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 190 });
      falseCompletes++;
    } catch (error) {
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.retryable, true);
    }
  }
  await page.evaluate(() => { window.run = false; });
  const result = await page.evaluate(() => ({ swaps: window.swaps, invariant: window.invariant }));
  assert.equal(falseCompletes, 0);
  assert.ok(result.swaps > 0);
  assert.equal(result.invariant, true);
});

test('wait_for hidden selector does not falsely complete while matching rows reorder via timer', async t => {
  const { page, core } = await setupBrowser(t);
  await page.setContent(`
    <main id="rows"><p class="loading" hidden>Hidden</p><p class="loading">Visible</p></main>
    <script>
      window.swaps = 0; window.invariant = true; window.run = true;
      function update() {
        if (!window.run) return;
        rows.append(rows.firstElementChild);
        window.swaps++;
        window.invariant &&= Array.from(rows.children)
          .filter(el => !el.hidden && el.getBoundingClientRect().height > 0).length === 1;
      }
      setInterval(update, 1);
    </script>
  `);
  let falseCompletes = 0;
  for (let i = 0; i < 24; i++) {
    try {
      await core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 190 });
      falseCompletes++;
    } catch (error) {
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.retryable, true);
    }
  }
  await page.evaluate(() => { window.run = false; });
  const result = await page.evaluate(() => ({ swaps: window.swaps, invariant: window.invariant }));
  assert.equal(falseCompletes, 0);
  assert.ok(result.swaps > 0);
  assert.equal(result.invariant, true);
});
