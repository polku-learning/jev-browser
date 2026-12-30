import assert from 'node:assert/strict';
import test from 'node:test';
import { JevBrowser } from '../dist/index.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

for (const navigation of ['reload', 'hash', 'query', 'edit']) {
  test(`readPage observes same-frame document ${navigation} without confusing document and route identity`, async t => {
    let revision = 1;
    const server = await httpServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.url === '/chapter') {
        res.end(`<main><h2>Chapter revision ${revision}</h2><script>
          const node = document.createTextNode('Chapter body ${revision}');
          Object.defineProperty(node, 'textContent', { get() {
            parent.__chapterReads.push(${revision});
            return 'Chapter body ${revision}';
          }});
          document.querySelector('main').appendChild(node);
        </script></main>`);
      } else if (req.url === '/trigger') {
        res.end('<main><h2>Later frame</h2></main>');
      } else {
        res.end('<title>Same path</title><script>window.__chapterReads=[];</script><main><iframe src="/chapter"></iframe><iframe src="/trigger"></iframe></main>');
      }
    });
    const browser = await fixtureBrowser();
    const context = await browser.newContext();
    const page = await context.newPage();
    const core = new JevBrowser({ page });
    t.after(async () => { await core.close(); await context.close(); await browser.close(); await server.close(); });
    await page.goto(server.url);
    const chapter = page.frames().find(frame => frame.url().endsWith('/chapter'));
    const trigger = page.frames().find(frame => frame.url().endsWith('/trigger'));
    assert.ok(chapter && trigger);
    const rawURL = chapter.url();
    const original = trigger.evaluateHandle.bind(trigger);
    let changed = false;
    let earlierReadCount = 0;
    trigger.evaluateHandle = async (...args) => {
      if (!changed) {
        changed = true;
        const earlierReads = await page.evaluate(() => window.__chapterReads);
        assert.ok(earlierReads.length > 0 && earlierReads.every(value => value === 1));
        earlierReadCount = earlierReads.length;
        if (navigation === 'reload') {
          revision = 2;
          await chapter.goto(rawURL, { waitUntil: 'domcontentloaded' });
          assert.equal(chapter.url(), rawURL);
          assert.match(await chapter.locator('h2').textContent(), /revision 2/);
        } else if (navigation === 'hash' || navigation === 'query') {
          const suffix = navigation === 'hash' ? '#section' : '?analytics=1';
          await chapter.evaluate(value => history.pushState({}, '', value), suffix);
          assert.equal(chapter.url(), `${rawURL}${suffix}`);
        } else {
          await chapter.locator('h2').evaluate(element => { element.textContent = 'Ordinary edit'; });
          assert.equal(chapter.url(), rawURL);
        }
        assert.ok(page.frames().includes(chapter), 'the Playwright frame object remains the same');
      }
      return original(...args);
    };
    const listeners = page.listenerCount('framenavigated');
    const result = await core.readPage({ timeoutMs: 3000 });
    assert.equal(page.listenerCount('framenavigated'), listeners);
    assert.equal(changed, true);
    assert.equal(result.url, server.url + '/');
    assert.match(result.text, /Later frame/);
    const reads = await page.evaluate(() => window.__chapterReads);
    if (navigation === 'reload') {
      assert.match(result.text, /Chapter revision 2/);
      assert.match(result.text, /Chapter body 2/);
      assert.doesNotMatch(result.text, /Chapter (?:revision|body) 1/);
      assert.ok(reads.includes(2));
    } else {
      assert.match(result.text, /Chapter revision 1/);
      assert.equal(reads.length, earlierReadCount, 'same-document changes do not force a reread');
    }
  });
}
