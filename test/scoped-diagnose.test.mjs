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

test('scoped diagnose counts passive visible dialogs, exact roots, and separates page-wide facts', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/child') {
      res.end('<!doctype html><html><body><section class="editor"><h2>Child editor heading</h2><form aria-label="Child form"><input aria-label="Child name"><button type="button">Child save</button></form></section></body></html>');
      return;
    }
    res.end(`<!doctype html><html><body>
      <section id="editor" class="editor"><h2>Editor heading</h2><form aria-label="Editor form"><input id="name" aria-label="Editor name"><button type="button">Editor save</button><a href="/help">Editor help</a></form>
        <div id="dialog" class="editor" role="dialog" aria-label="Editor dialog"><p>Editor confirmation</p><button type="button">Editor confirm</button></div>
        <div role="dialog" aria-label="Hidden dialog" hidden>Hidden</div>
      </section>
      <section><h2>Outside heading</h2><form aria-label="Outside form"><input id="outside" aria-label="Outside name"><button type="button">Outside save</button></form><div role="dialog" aria-label="Outside dialog"><p>Outside confirmation</p><button type="button">Outside confirm</button></div></section>
      <section id="empty"></section><iframe src="/child" width="400" height="180"></iframe>
      </body></html>`);
  });
  t.after(() => server.close());
  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  await core.native({ command: 'wait_for', text: 'Child editor heading' }, { timeoutMs: 5000 });
  await page.locator('#name').focus();

  const editor = await core.diagnose({ scope: '#editor' });
  assert.equal(editor.truncated, false);
  assert.equal(editor.counts.forms, 1);
  assert.equal(editor.counts.inputs, 1);
  assert.equal(editor.counts.buttons, 2);
  assert.equal(editor.counts.links, 1);
  assert.equal(editor.counts.dialogs, 1);
  assert.deepEqual(editor.modals, ['Editor dialog']);
  assert.deepEqual(editor.headings, ['Editor heading']);
  assert.equal(editor.activeElement?.id, 'name');
  assert.equal(editor.counts.frames, 1);
  assert.equal(editor.pageWide.counts.frames, 2);
  assert.equal(editor.pageWide.counts.forms, 3);
  assert.equal(editor.pageWide.counts.dialogs, 2);
  assert.deepEqual(editor.pageWide.modals, ['Editor dialog', 'Outside dialog']);

  const dialog = await core.diagnose({ scope: '#dialog' });
  assert.equal(dialog.counts.dialogs, 1);
  assert.deepEqual(dialog.modals, ['Editor dialog']);
  assert.equal(dialog.activeElement, null);
  const shared = await core.diagnose({ scope: '.editor' });
  assert.equal(shared.counts.frames, 2);
  assert.equal(shared.counts.forms, 2);
  assert.equal(shared.counts.dialogs, 1);
  assert.deepEqual(shared.modals, ['Editor dialog']);
  assert.equal(shared.counts.buttons, 3);
  assert.ok(shared.headings.includes('Child editor heading'));
  await page.frameLocator('iframe').getByLabel('Child name').focus();
  const focusedChild = await core.diagnose({ scope: '.editor' });
  assert.equal(focusedChild.activeElement?.name, 'Child name');

  await page.locator('#outside').focus();
  const empty = await core.diagnose({ scope: '#empty' });
  assert.equal(empty.counts.forms, 0);
  assert.equal(empty.counts.dialogs, 0);
  assert.deepEqual(empty.modals, []);
  assert.equal(empty.activeElement, null);
  assert.equal(empty.pageWide.activeElement?.id, 'outside');
});
