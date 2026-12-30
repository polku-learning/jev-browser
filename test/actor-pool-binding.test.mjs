import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ActorSessionPool, BrowserError, JevBrowser } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

test('ActorSessionPool enforces fixed Page binding on tabs select/new/close while allowing decoy close (#287)', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  const decoyD = await context.newPage();
  await pageA.setContent('<title>Tab A</title><p>A</p>');
  await pageB.setContent('<title>Tab B</title><p>B</p>');
  await decoyD.setContent('<title>Decoy D</title><p>D</p>');

  const pool = new ActorSessionPool({
    mode: 'fixed',
    actors: { qa: pageA },
    defaultActorId: 'qa',
  });
  t.after(() => pool.close());

  const session = await pool.acquire('qa');
  assert.equal(session.page, pageA);
  assert.equal(session.browser.page, pageA);

  const listed = await session.browser.native({ command: 'tabs', action: 'list' });
  const decoyIdx = listed.tabs.find(tab => tab.title === 'Decoy D')?.index;
  assert.equal(typeof decoyIdx, 'number');
  await session.browser.native({ command: 'tabs', action: 'close', index: decoyIdx });
  assert.equal(decoyD.isClosed(), true);
  assert.equal((await pool.acquire('qa')).page, pageA);
  assert.equal(session.browser.page, pageA);

  const afterDecoy = await session.browser.native({ command: 'tabs', action: 'list' });
  const idxA = afterDecoy.tabs.find(tab => tab.title === 'Tab A')?.index;
  const idxB = afterDecoy.tabs.find(tab => tab.title === 'Tab B')?.index;
  assert.equal(typeof idxA, 'number');
  assert.equal(typeof idxB, 'number');

  await assert.rejects(
    () => session.browser.native({ command: 'tabs', action: 'select', index: idxB }),
    err => err instanceof BrowserError && err.code === 'CONFIG',
  );
  assert.equal(session.browser.page, pageA);
  assert.equal((await pool.acquire('qa')).page, pageA);

  const selectSame = await session.browser.native({ command: 'tabs', action: 'select', index: idxA });
  assert.equal(selectSame.tabs.find(tab => tab.selected)?.title, 'Tab A');

  const countBeforeNew = context.pages().length;
  await assert.rejects(
    () => session.browser.native({ command: 'tabs', action: 'new' }),
    err => err instanceof BrowserError && err.code === 'CONFIG',
  );
  assert.equal(context.pages().length, countBeforeNew);
  assert.equal(session.browser.page, pageA);

  await assert.rejects(
    () => session.browser.native({ command: 'tabs', action: 'close' }),
    err => err instanceof BrowserError && err.code === 'CONFIG',
  );
  await assert.rejects(
    () => session.browser.native({ command: 'tabs', action: 'close', index: idxA }),
    err => err instanceof BrowserError && err.code === 'CONFIG',
  );
  assert.equal(pageA.isClosed(), false);
  assert.equal((await pool.acquire('qa')).page, pageA);
  assert.equal(session.browser.page, pageA);
});

test('borrowed JevBrowser enforces fixed Page binding while registered and unbinds on pool.close (#287)', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  await pageA.setContent('<title>Borrowed A</title>');
  await pageB.setContent('<title>Borrowed B</title>');

  const borrowed = new JevBrowser({ page: pageA });
  t.after(() => borrowed.close());

  const pool = new ActorSessionPool({ mode: 'single', browser: borrowed, defaultActorId: 'qa' });
  const listed = await borrowed.native({ command: 'tabs', action: 'list' });
  const idxB = listed.tabs.find(tab => tab.title === 'Borrowed B')?.index;
  assert.equal(typeof idxB, 'number');

  await assert.rejects(
    () => borrowed.native({ command: 'tabs', action: 'select', index: idxB }),
    err => err instanceof BrowserError && err.code === 'CONFIG',
  );
  assert.equal(borrowed.page, pageA);

  await pool.close();

  await borrowed.native({ command: 'tabs', action: 'select', index: idxB });
  assert.equal(borrowed.page, pageB);
});
