import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { JevBrowser, MemoryTrajectoryStore } from '../dist/index.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
before(async () => { browser = await fixtureBrowser(); });
after(async () => { await browser.close(); });

function makeStudentBookingDecider() {
  return engine((_q, r, id) => {
    if (id.startsWith('bind_')) return r.state.page.elements.find(e => e.name === 'Student name')?.id ?? '__none__';
    if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
    return id === 'action' ? c => c?.kind === 'click' : '__none__';
  });
}

async function startApiBookingServer(t) {
  const server = createServer((req, res) => {
    if (req.url === '/book' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, student: parsed.student }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <form id="booking-form">
        <label for="student">Student name</label>
        <input id="student" name="student" type="text">
        <button id="submit" type="submit">Book</button>
      </form>
      <p id="out"></p>
      <script>
        document.getElementById('booking-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const student = document.getElementById('student').value;
          const r = await fetch('/book', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ student }) });
          const data = await r.json();
          document.getElementById('out').textContent = 'OK:' + data.student;
        });
      </script>
    </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/`;
}

function spyDescribeCalls(page) {
  const counter = { calls: 0 };
  const frame = page.mainFrame();
  const origEvaluateHandle = frame.evaluateHandle.bind(frame);
  frame.evaluateHandle = async (...args) => {
    const handle = await origEvaluateHandle(...args);
    const origEval = handle.evaluate.bind(handle);
    handle.evaluate = async (fn, arg) => {
      if (typeof fn === 'function' && fn.toString().includes('.describe(')) {
        counter.calls += 1;
      }
      return origEval(fn, arg);
    };
    return handle;
  };
  return counter;
}

test('trajectory replay calls JevDOM.describe once per action without allowCommand and twice with allowCommand', async t => {
  const url = await startApiBookingServer(t);
  const decider = makeStudentBookingDecider();

  for (const scope of [undefined, 'form']) {
    const store = new MemoryTrajectoryStore();
    const coldPage = await browser.newPage();
    const coreCold = new JevBrowser({ page: coldPage, engine: decider });
    t.after(async () => { await coreCold.close(); await coldPage.close(); });
    await coldPage.goto(url);
    const cold = await coreCold.run('Fill the student name and submit.', {
      values: { student: 'Alice' },
      scope,
      trajectory: store,
      until: async p => (await p.locator('#out').textContent()) === 'OK:Alice',
      settleTimeoutMs: 500,
      timeoutMs: 8000,
    });
    assert.equal(cold.status, 'complete');

    // Warm replay without allowCommand: 1 JevDOM.describe per replayed action.
    const noHookPage = await browser.newPage();
    const coreNoHook = new JevBrowser({ page: noHookPage, engine: decider });
    t.after(async () => { await coreNoHook.close(); await noHookPage.close(); });
    const noHookCounter = spyDescribeCalls(noHookPage);
    await noHookPage.goto(url);
    const warmNoHook = await coreNoHook.run('Fill the student name and submit.', {
      values: { student: 'Bob' },
      scope,
      trajectory: store,
      until: async p => (await p.locator('#out').textContent()) === 'OK:Bob',
      settleTimeoutMs: 500,
      timeoutMs: 8000,
    });
    assert.equal(warmNoHook.replay?.hit, true);
    assert.equal(noHookCounter.calls, warmNoHook.steps.length, `scope=${String(scope)} without allowCommand should describe once per action`);

    // Warm replay with allowCommand: 2 JevDOM.describe per replayed action (pre + post TOCTOU check).
    const withHookPage = await browser.newPage();
    const coreWithHook = new JevBrowser({ page: withHookPage, engine: decider, allowCommand: async () => true });
    t.after(async () => { await coreWithHook.close(); await withHookPage.close(); });
    const withHookCounter = spyDescribeCalls(withHookPage);
    await withHookPage.goto(url);
    const warmWithHook = await coreWithHook.run('Fill the student name and submit.', {
      values: { student: 'Carol' },
      scope,
      trajectory: store,
      until: async p => (await p.locator('#out').textContent()) === 'OK:Carol',
      settleTimeoutMs: 500,
      timeoutMs: 8000,
    });
    assert.equal(warmWithHook.replay?.hit, true);
    assert.equal(withHookCounter.calls, warmWithHook.steps.length * 2, `scope=${String(scope)} with allowCommand should describe twice per action`);
  }
});
