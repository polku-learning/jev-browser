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

test('wait_for hidden selector does not falsely complete when two same-origin iframes synchronously swap visibility', async t => {
  const { page, core } = await setupBrowser(t);
  await page.setContent(`
    <iframe id="a" srcdoc='<p class="loading">Loading first</p>'></iframe>
    <iframe id="b" srcdoc='<p class="loading" hidden>Loading second</p>'></iframe>
  `);
  await page.frameLocator('#a').locator('.loading').waitFor({ state: 'attached' });
  await page.frameLocator('#b').locator('.loading').waitFor({ state: 'attached' });

  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT' });
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 500 })).status, 'complete');

  await page.evaluate(() => {
    const a = document.querySelector('#a').contentDocument.querySelector('.loading');
    const b = document.querySelector('#b').contentDocument.querySelector('.loading');
    window.count = 0;
    window.invariant = true;
    window.timer = setInterval(() => {
      if (a.hidden) {
        a.hidden = false;
        b.hidden = true;
      } else {
        b.hidden = false;
        a.hidden = true;
      }
      window.count++;
      window.invariant &&= (!a.hidden || !b.hidden)
        && (a.getBoundingClientRect().height > 0 || b.getBoundingClientRect().height > 0);
    }, 1);
  });

  let falseCompletes = 0;
  for (let i = 0; i < 40; i++) {
    try {
      await core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 190 });
      falseCompletes++;
    } catch (error) {
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.retryable, true);
    }
  }

  const positive = await core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 2000 });
  assert.equal(positive.status, 'complete');

  const stats = await page.evaluate(() => {
    clearInterval(window.timer);
    const a = document.querySelector('#a').contentDocument.querySelector('.loading');
    const b = document.querySelector('#b').contentDocument.querySelector('.loading');
    a.hidden = true;
    b.hidden = true;
    return { count: window.count, invariant: window.invariant };
  });

  assert.equal(falseCompletes, 0);
  assert.ok(stats.count > 0);
  assert.equal(stats.invariant, true);

  const afterStop = await core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 1000 });
  assert.equal(afterStop.status, 'complete');
  assert.equal(afterStop.reason, 'verified');
});

test('wait_for detached selector does not falsely complete when two same-origin iframes synchronously swap attachment', async t => {
  const { page, core } = await setupBrowser(t);
  await page.setContent(`
    <iframe id="a" srcdoc='<p class="loading">Loading first</p>'></iframe>
    <iframe id="b" srcdoc='<div id="host"></div>'></iframe>
  `);
  await page.frameLocator('#a').locator('.loading').waitFor({ state: 'attached' });
  await page.frameLocator('#b').locator('#host').waitFor({ state: 'attached' });

  await page.evaluate(() => {
    const docA = document.querySelector('#a').contentDocument;
    const docB = document.querySelector('#b').contentDocument;
    window.swapCount = 0;
    window.swapTimer = setInterval(() => {
      const inA = docA.querySelector('.loading');
      const inB = docB.querySelector('.loading');
      if (inA) {
        const next = docB.createElement('p');
        next.className = 'loading';
        next.textContent = 'Loading B';
        docB.body.appendChild(next);
        inA.remove();
      } else if (inB) {
        const next = docA.createElement('p');
        next.className = 'loading';
        next.textContent = 'Loading A';
        docA.body.appendChild(next);
        inB.remove();
      }
      window.swapCount++;
    }, 1);
  });

  let falseCompletes = 0;
  for (let i = 0; i < 20; i++) {
    try {
      await core.native({ command: 'wait_for', target: '.loading', state: 'detached' }, { timeoutMs: 150 });
      falseCompletes++;
    } catch (error) {
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.retryable, true);
    }
  }

  const swapCount = await page.evaluate(() => {
    clearInterval(window.swapTimer);
    document.querySelector('#a').contentDocument.querySelectorAll('.loading').forEach(el => el.remove());
    document.querySelector('#b').contentDocument.querySelectorAll('.loading').forEach(el => el.remove());
    return window.swapCount;
  });

  assert.equal(falseCompletes, 0);
  assert.ok(swapCount > 0);
  const afterDetach = await core.native({ command: 'wait_for', target: '.loading', state: 'detached' }, { timeoutMs: 500 });
  assert.equal(afterDetach.status, 'complete');
  assert.equal(afterDetach.reason, 'verified');
});

test('wait_for page-level negative wait surfaces OBSERVATION_LIMIT when cross-origin iframes prevent coherent verification', async t => {
  const childServer = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body><p class="loading">Cross-origin loading</p></body></html>');
  });
  t.after(() => childServer.close());

  const hostServer = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><p class="loading" hidden>Host hidden</p><iframe src="${childServer.url}"></iframe></body></html>`);
  });
  t.after(() => hostServer.close());

  const { page, core } = await setupBrowser(t);
  await core.goto(hostServer.url);
  await core.native({ command: 'wait_for', text: 'Cross-origin loading' }, { timeoutMs: 3000 });

  const childFrame = page.frames().find(frame => frame.url().startsWith(childServer.url));
  assert.ok(childFrame);
  const childIndex = page.frames().indexOf(childFrame);

  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'visible' }, { timeoutMs: 500 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });

  await childFrame.evaluate(() => {
    document.querySelectorAll('.loading').forEach(el => { el.hidden = true; });
  });

  await assert.rejects(
    core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 500 }),
    error => error.code === 'OBSERVATION_LIMIT' && error.retryable === false && /frame/i.test(error.message),
  );

  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'hidden', frame: 0 }, { timeoutMs: 500 })).status, 'complete');
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'hidden', frame: childIndex }, { timeoutMs: 500 })).status, 'complete');
});

test('wait_for page-level negative wait fails closed for relational and functional pseudo-classes across open shadow roots', async t => {
  const { page, core } = await setupBrowser(t);
  await page.setContent('<main><div id="host"></div><iframe id="spare" srcdoc="<p>Elsewhere</p>"></iframe></main>');
  await page.frameLocator('#spare').locator('p').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<span class="loading">Loading</span>';
  });

  const counts = await page.evaluate(() => ({
    native: document.querySelectorAll('#host:has(.loading)').length,
  }));
  assert.equal(counts.native, 0);
  assert.equal(await page.locator('#host:has(.loading)').count(), 1);

  assert.equal((await core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'visible' }, { timeoutMs: 500 })).status, 'complete');
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'detached' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'detached', frame: 0 }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'hidden', frame: 0 }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '.loading', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:is(:has(.loading))', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:where(:has(.loading))', state: 'detached' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:h\\000061s(.loading)', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:h\\000061s(.loading)', state: 'detached' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:/**/has(.loading)', state: 'hidden' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });
  await assert.rejects(core.native({ command: 'wait_for', target: '#host:/**/has(.loading)', state: 'detached' }, { timeoutMs: 200 }), { code: 'TIMEOUT', retryable: true });

  await page.evaluate(() => {
    document.querySelector('#host').shadowRoot.innerHTML = '';
  });

  await assert.rejects(
    core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'detached' }, { timeoutMs: 500 }),
    error => error.code === 'OBSERVATION_LIMIT' && error.retryable === false && /frame/i.test(error.message),
  );
  await assert.rejects(
    core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'hidden' }, { timeoutMs: 500 }),
    error => error.code === 'OBSERVATION_LIMIT' && error.retryable === false && /frame/i.test(error.message),
  );
  await assert.rejects(
    core.native({ command: 'wait_for', target: '#missing:not(.absent)', state: 'detached' }, { timeoutMs: 500 }),
    error => error.code === 'OBSERVATION_LIMIT' && error.retryable === false && /frame/i.test(error.message),
  );
  await assert.rejects(
    core.native({ command: 'wait_for', target: '#host:h\\000061s(.loading)', state: 'hidden' }, { timeoutMs: 500 }),
    error => error.code === 'OBSERVATION_LIMIT' && error.retryable === false && /frame/i.test(error.message),
  );
  await assert.rejects(
    core.native({ command: 'wait_for', target: '#host:/**/has(.loading)', state: 'detached' }, { timeoutMs: 500 }),
    error => error.code === 'OBSERVATION_LIMIT' && error.retryable === false && /frame/i.test(error.message),
  );
  assert.equal((await core.native({ command: 'wait_for', target: '#host:has(.loading)', state: 'detached', frame: 0 }, { timeoutMs: 500 })).status, 'complete');
  assert.equal((await core.native({ command: 'wait_for', target: '.loading', state: 'detached' }, { timeoutMs: 500 })).status, 'complete');
});
