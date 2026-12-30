import test from 'node:test';
import assert from 'node:assert/strict';
import { attemptTrajectoryReplay } from '../dist/trajectory.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('replay select uses exact label and value when labels are duplicated', async t => {
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  let performed;
  const host = {
    page: () => page, operation: () => ({ signal: new AbortController().signal, timeoutMs: 5000 }), assert: async () => undefined,
    async capture() {
      return { page, frames: new Map(), rawURL: 'http://localhost/x', changeKeys: {}, reread: async () => { throw new Error('unused'); }, refs: new Map(), dispose: async () => undefined, data: { id: 'c1', url: 'http://localhost/x', title: 't', elements: [{ id: 'e1', frame: 0, role: 'combobox', name: 'Time', tag: 'select', disabled: false, options: [{ index: 0, label: 'Morning', value: 'morning-a', selected: false, disabled: false }, { index: 1, label: 'Morning', value: 'morning-b', selected: false, disabled: false }] }], texts: [], records: [], truncated: false, truncatedElements: false, truncatedTexts: false, recordInventoryComplete: true, scroll: { y: 0, maxY: 0, height: 600 } } };
    },
    async perform(plan, cap) { performed = plan; return { status: 'executed', plan, url: cap.data.url }; },
  };
  const record = { version: 1, key: 'k', instruction: 'choose morning-b', startRoute: 'http://localhost/x', recordedAt: '2026-12-01T00:00:00Z', steps: [{ route: '', kind: 'select', options: [{ label: 'Morning', value: 'morning-b' }], locator: { frame: 0, role: 'combobox', name: 'Time', tag: 'select' } }] };
  const result = await attemptTrajectoryReplay(host, record, 'choose morning-b', { settleTimeoutMs: 50, until: async () => true });
  assert.equal(result.status, 'verified');
  assert.deepEqual(performed.action.optionIndices, [1]);
});
