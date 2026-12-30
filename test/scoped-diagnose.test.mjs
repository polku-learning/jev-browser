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

test('diagnose respects captured exclusions in scoped and whole-page observations', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><main><section id="editor"><h2>Editor heading<span class="noise">Noise fragment</span></h2>
      <form><button type="button">Keep</button></form>
      <div class="noise"><h2>Noise heading</h2><form><input id="noise-name"><button type="button">Noise</button></form><div role="dialog" aria-label="Noise dialog"><p>Excluded</p></div></div>
      <div id="shadow"></div>
      </section><aside><h2>Outside</h2></aside></main>
      <script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<h3>Shadow heading</h3><form><input id="shadow-name" aria-label="Shadow name"><button type="button">Shadow save</button></form>';</script>`);
  });
  t.after(() => server.close());
  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  await page.locator('#noise-name').focus();

  const scoped = await core.diagnose({ scope: '#editor', exclude: ['.noise'] });
  assert.equal(scoped.counts.forms, 2);
  assert.equal(scoped.counts.buttons, 2);
  assert.equal(scoped.counts.inputs, 1);
  assert.equal(scoped.counts.dialogs, 0);
  assert.deepEqual(scoped.headings, ['Editor heading', 'Shadow heading']);
  assert.deepEqual(scoped.modals, []);
  assert.equal(scoped.activeElement, null);
  assert.equal(scoped.pageWide.activeElement?.id, 'noise-name');
  assert.equal(scoped.pageWide.counts.forms, 3);
  assert.equal(scoped.pageWide.counts.dialogs, 1);
  assert.deepEqual(scoped.pageWide.modals, ['Noise dialog']);

  const filtered = await core.diagnose({ exclude: ['.noise', '#shadow'] });
  assert.equal(filtered.counts.forms, 1);
  assert.equal(filtered.counts.buttons, 1);
  assert.equal(filtered.counts.dialogs, 0);
  assert.deepEqual(filtered.headings, ['Editor heading', 'Outside']);
  assert.deepEqual(filtered.modals, []);
  assert.equal(filtered.activeElement, null);
  assert.equal(filtered.pageWide.counts.forms, 3);

  const whollyExcluded = await core.diagnose({ scope: '#editor', exclude: ['#editor'] });
  assert.equal(whollyExcluded.counts.forms, 0);
  assert.deepEqual(whollyExcluded.headings, []);
  assert.deepEqual(whollyExcluded.modals, []);
  assert.equal(whollyExcluded.pageWide.counts.forms, 3);
});

test('diagnose rejects a replaced observation document even when the URL and selectors are unchanged', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><main><section id="editor"><h2>Editor heading</h2><form><button type="button">Keep</button></form><p class="noise">Noise</p></section></main>');
  });
  t.after(() => server.close());
  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  const snapshot = core.snapshot.bind(core);
  core.snapshot = async options => {
    const snap = await snapshot(options);
    await page.reload();
    return snap;
  };
  await assert.rejects(core.diagnose({ scope: '#editor' }), { code: 'STALE_SNAPSHOT', retryable: true });
  await assert.rejects(core.diagnose({ exclude: ['.noise'] }), { code: 'STALE_SNAPSHOT', retryable: true });

  core.snapshot = async options => {
    const snap = await snapshot(options);
    await page.locator('#editor').evaluate(el => { el.outerHTML = '<section id="editor"><h2>New editor heading</h2></section>'; });
    return snap;
  };
  await assert.rejects(core.diagnose({ scope: '#editor' }), { code: 'STALE_SNAPSHOT', retryable: true });
});

test('unfiltered diagnose cannot mix snapshot counts from an old document with new structure at the same URL', async t => {
  let nextDocument = false;
  const server = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(nextDocument
      ? '<!doctype html><main><h2>New</h2><form><button>One</button></form><form><button>Two</button></form></main>'
      : '<!doctype html><main><h2>Old</h2><form><button>Old</button></form></main>');
  });
  t.after(() => server.close());
  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  const ordinary = await core.diagnose();
  assert.equal(ordinary.counts.elements, 1);
  assert.equal(ordinary.counts.forms, 1);
  assert.deepEqual(ordinary.headings, ['Old']);
  assert.equal(ordinary.pageWide, undefined);

  const snapshot = core.snapshot.bind(core);
  core.snapshot = async options => {
    const snap = await snapshot(options);
    nextDocument = true;
    await page.reload();
    return snap;
  };
  await assert.rejects(core.diagnose(), { code: 'STALE_SNAPSHOT', retryable: true });

  core.snapshot = snapshot;
  const current = await core.diagnose();
  assert.equal(current.counts.elements, 2);
  assert.equal(current.counts.forms, 2);
  assert.deepEqual(current.headings, ['New']);
  assert.equal(current.pageWide, undefined);
});

test('a new scoped diagnosis after ordinary same-URL reload adopts only fresh document handles', async t => {
  let revision = 1;
  const server = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><main id="editor"><h2>Editor revision ${revision}</h2><form><button>Keep</button></form><div class="noise"><h2>Noise revision ${revision}</h2><form><button>Noise</button></form></div></main>`);
  });
  t.after(() => server.close());
  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  const options = { scope: '#editor', exclude: ['.noise'] };
  for (const version of [1, 2, 3]) {
    revision = version;
    if (version !== 1) await page.reload();
    const result = await core.diagnose(options);
    assert.deepEqual(result.headings, [`Editor revision ${version}`]);
    assert.equal(result.counts.forms, 1);
    assert.equal(result.pageWide.counts.forms, 2);
    assert.deepEqual(result.pageWide.headings, [`Editor revision ${version}`, `Noise revision ${version}`]);
  }
});
