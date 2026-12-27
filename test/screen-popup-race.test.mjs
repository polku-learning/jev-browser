import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JevBrowser } from '../dist/index.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

let browser, server;
before(async () => {
  browser = await fixtureBrowser();
  server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/slow-popup') {
      setTimeout(() => {
        res.end('<title>PRIVATE_POPUP_TITLE</title><h1>PRIVATE_POPUP_BODY</h1><p>Loaded</p>');
      }, 80);
      return;
    }
    res.end('<p>Visible page</p><title>PRIVATE_HOME_TITLE</title>');
  });
});
after(async () => {
  await server?.close();
  await browser?.close();
});

async function fixture(t, options = {}) {
  const context = await browser.newContext({ viewport: { width: 420, height: 320 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.setContent(
    '<style>button{position:absolute;left:20px;top:80px;width:150px;height:40px}input{position:absolute;left:20px;top:20px;width:180px;height:32px}</style>' +
    '<input aria-label="PRIVATE_INPUT"><button>Open</button>',
  );
  const core = new JevBrowser({ page, ...options });
  t.after(async () => {
    await core.close();
    await context.close();
  });
  return { core, page, context };
}

/** Delays page.on('popup') relative to context.on('page'), reproducing WebKit's late popup event on every engine. */
function delayPopupEvent(page, delayMs = 250) {
  const on = page.on.bind(page);
  page.on = (event, listener) => on(
    event,
    event === 'popup' ? popup => setTimeout(() => listener(popup), delayMs) : listener,
  );
}

for (const screenOnly of [false, true]) {
  test(`delayed page.on('popup') still rejects immediately with SCREEN_POPUP_UNSUPPORTED (${screenOnly ? 'screenOnly' : 'default'})`, async t => {
    const { core, page, context } = await fixture(t, { screenOnly });
    delayPopupEvent(page, 250);
    await page.locator('button').evaluate((btn, url) => {
      btn.setAttribute('onclick', `window.open(${JSON.stringify(url)})`);
    }, `${server.url}/slow-popup`);
    const seen = await core.screen({ action: 'look' });
    // Delay the first post-click screenshot slightly so slow-popup arrives during execute(),
    // while page.on('popup') is still delayed well past capture().
    const origScreenshot = page.screenshot.bind(page);
    let slowed = false;
    page.screenshot = async (...args) => {
      if (!slowed) {
        slowed = true;
        await new Promise(resolve => setTimeout(resolve, 140));
      }
      return origScreenshot(...args);
    };
    await assert.rejects(
      core.screen({ action: 'click', x: 70, y: 100, observationId: seen.observationId }),
      error => {
        assert.equal(error.code, 'SCREEN_POPUP_UNSUPPORTED');
        assert.equal(error.message.includes('PRIVATE_'), false);
        return true;
      },
    );
    if (screenOnly) {
      assert.equal(context.pages().length, 1);
      const next = await core.screen({ action: 'look' });
      assert.equal(next.frames.length, 1);
      assert.equal(core.page, page);
    } else {
      assert.equal(context.pages().length, 2);
    }
  });
}

test('screenFollowPopups waits for initial navigation from about:blank when a popup is detected early via context.on("page")', async t => {
  const { core, page, context } = await fixture(t, { screenOnly: true, screenFollowPopups: true });
  delayPopupEvent(page, 300);
  // Open about:blank first so context.on('page') fires at about:blank, then navigate the popup asynchronously.
  await page.locator('button').evaluate((btn, url) => {
    btn.setAttribute('onclick', `const w = window.open('about:blank'); setTimeout(() => { if (w) w.location.href = ${JSON.stringify(url)}; }, 60);`);
  }, `${server.url}/slow-popup`);
  const seen = await core.screen({ action: 'look' });
  const opened = await core.screen({ action: 'click', x: 70, y: 100, observationId: seen.observationId });
  assert.equal(opened.pageSwitched, 'popup');
  assert.notEqual(core.page, page);
  assert.equal(context.pages().length, 2);
  assert.equal(core.page.url(), `${server.url}/slow-popup`);
  assert.equal(JSON.stringify(opened).includes('PRIVATE_'), false);
});

test('external context.newPage() between screen operations does not trigger SCREEN_POPUP_UNSUPPORTED', async t => {
  const { core, page, context } = await fixture(t, { screenOnly: true });
  let seen = await core.screen({ action: 'look' });
  const unrelated = await context.newPage();
  await unrelated.setContent('<p>External tab</p>');
  seen = await core.screen({ action: 'click', x: 60, y: 35, observationId: seen.observationId });
  assert.equal(seen.action.outcome, 'executed');
  assert.equal(core.page, page);
  assert.equal(unrelated.isClosed(), false);
  assert.equal(context.pages().length, 2);
});

test('a popup that closes before candidate.opener() resolves does not hang or cause an unhandled rejection', async t => {
  const { core, context } = await fixture(t, { screenOnly: true });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  let seen = await core.screen({ action: 'look' });
  // Trigger a context page whose opener() rejects after the tab closes.
  const popup = await context.newPage();
  const origOpener = popup.opener.bind(popup);
  popup.opener = async () => {
    await new Promise(resolve => setTimeout(resolve, 25));
    await origOpener().catch(() => null);
    throw new Error('Target page, context or browser has been closed');
  };
  context.emit('page', popup);
  await popup.close();

  seen = await core.screen({ action: 'look' });
  assert.equal(seen.action.outcome, 'observed');
  assert.equal(unhandled.length, 0);
});

test('a popup or file chooser arriving during capture interrupts capture and reports the tool limitation', async t => {
  await t.test('popup during capture', async t => {
    const { core, page } = await fixture(t, { screenOnly: true });
    delayPopupEvent(page, 400);
    const origScreenshot = page.screenshot.bind(page);
    let triggered = false;
    page.screenshot = async (...args) => {
      if (!triggered) {
        triggered = true;
        void page.evaluate(url => { setTimeout(() => window.open(url), 10); }, `${server.url}/slow-popup`);
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return origScreenshot(...args);
    };
    await assert.rejects(
      core.screen({ action: 'look' }),
      error => {
        assert.equal(error.code, 'SCREEN_POPUP_UNSUPPORTED');
        assert.equal(error.message.includes('PRIVATE_'), false);
        return true;
      },
    );
  });

  await t.test('file chooser during capture', async t => {
    const { core, page } = await fixture(t);
    await page.setContent('<input type="file" hidden aria-label="PRIVATE_FILE">');
    const origScreenshot = page.screenshot.bind(page);
    let triggered = false;
    page.screenshot = async (...args) => {
      if (!triggered) {
        triggered = true;
        setTimeout(() => page.emit('filechooser', {}), 10);
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return origScreenshot(...args);
    };
    await assert.rejects(
      core.screen({ action: 'look' }),
      error => {
        assert.equal(error.code, 'SCREEN_FILE_CHOOSER_UNSUPPORTED');
        assert.equal(error.message.includes('PRIVATE_'), false);
        return true;
      },
    );
  });
});
