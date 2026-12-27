import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { BrowserError } from '../dist/errors.js';
import {
  diffStates,
  diffStatesWithMeta,
  formatTraceFailure,
  MAX_DIFF_ITEMS,
  replayTrace,
} from '../dist/trace.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomAlphaNum(rng, minLen, maxLen) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

describe('Deterministic trace oracle and state-diff property-based rails (PBT)', () => {
  test('PBT: replayTrace fails closed on omitted oracles, malformed verify/compareState returns, and aliased multi-actor browsers', async () => {
    const rng = createRng(0x4f524143);
    const stubBrowser = { isClosed: false, page: { isClosed: () => false, url: () => 'about:blank' } };
    const baseTrace = { init: { count: 0 }, steps: [{ action: 'noop', kind: 'action', state: { count: 0 } }] };

    // 1. Omitted oracles fail closed unless allowUnverified: true or requireOracle: false
    const omitted = await replayTrace(baseTrace, { browser: stubBrowser, actions: { noop: () => {} } });
    assert.equal(omitted.ok, false);
    assert.equal(omitted.failure.phase, 'oracle');
    assert.match(omitted.failure.message, /No deterministic oracle configured/);

    const explicitAllow = await replayTrace(
      baseTrace,
      { browser: stubBrowser, actions: { noop: () => {} } },
      { allowUnverified: true },
    );
    assert.equal(explicitAllow.ok, true);

    const explicitOptOut = await replayTrace(
      baseTrace,
      { browser: stubBrowser, actions: { noop: () => {} } },
      { requireOracle: false },
    );
    assert.equal(explicitOptOut.ok, true);

    const conflictingOpts = await replayTrace(
      baseTrace,
      { browser: stubBrowser, actions: { noop: () => {} } },
      { allowUnverified: true, requireOracle: true },
    );
    assert.equal(conflictingOpts.ok, false);
    assert.equal(conflictingOpts.failure.phase, 'oracle');

    // 2. Malformed verify verdicts fail closed in the oracle phase
    const badVerdicts = [
      false,
      true,
      null,
      0,
      1,
      'ok',
      'false',
      [],
      new Date(),
      {},
      { ok: 0 },
      { ok: 1 },
      { ok: 'false' },
      { ok: 'true' },
      { ok: null },
      { message: 'failed' },
      { ok: true, message: 42 },
      { ok: true, diffs: {} },
      { ok: false, diffs: [{ path: '', reason: 'mismatch' }] },
      { ok: false, diffs: [{ path: 'a', reason: 'bogus' }] },
    ];
    for (let i = 0; i < badVerdicts.length; i += 1) {
      const verdict = badVerdicts[i];
      const res = await replayTrace(baseTrace, {
        browser: stubBrowser,
        actions: { noop: () => {} },
        verify: () => verdict,
      });
      assert.equal(res.ok, false, `bad verify verdict #${i} must fail closed`);
      assert.equal(res.failure.phase, 'oracle', `bad verify verdict #${i} must fail in oracle phase`);
    }

    // Valid verify verdicts (undefined and { ok: true }) pass
    const undefinedPass = await replayTrace(baseTrace, {
      browser: stubBrowser,
      actions: { noop: () => {} },
      verify: () => undefined,
    });
    assert.equal(undefinedPass.ok, true);
    const truePass = await replayTrace(baseTrace, {
      browser: stubBrowser,
      actions: { noop: () => {} },
      verify: () => ({ ok: true }),
    });
    assert.equal(truePass.ok, true);

    // 3. Malformed compareState outputs fail closed in the oracle phase
    const badCompareResults = [
      {},
      null,
      undefined,
      false,
      0,
      'none',
      new Map(),
      [null],
      [{}],
      [{ path: 'x' }],
      [{ path: '', reason: 'mismatch' }],
      [{ path: 'x', reason: 'invalid' }],
    ];
    for (let i = 0; i < badCompareResults.length; i += 1) {
      const badDiffs = badCompareResults[i];
      const res = await replayTrace(baseTrace, {
        browser: stubBrowser,
        actions: { noop: () => {} },
        observe: () => ({ count: 0 }),
        compareState: () => badDiffs,
      });
      assert.equal(res.ok, false, `bad compareState result #${i} must fail closed`);
      assert.equal(res.failure.phase, 'oracle', `bad compareState result #${i} must fail in oracle phase`);
    }

    // 4. Multi-actor and named-actor traces reject silent aliasing onto single adapter.browser
    for (let i = 0; i < 40; i += 1) {
      const actorA = `alice_${randomAlphaNum(rng, 2, 5)}`;
      const actorB = `bob_${randomAlphaNum(rng, 2, 5)}`;
      const multiTrace = {
        init: { ok: true },
        steps: [
          { action: 'noop', kind: 'action', actor: actorA, state: { ok: true } },
          { action: 'noop', kind: 'action', actor: actorB, state: { ok: true } },
        ],
      };
      await assert.rejects(
        () =>
          replayTrace(multiTrace, {
            browser: stubBrowser,
            actions: { noop: () => {} },
            observe: () => ({ ok: true }),
          }),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
        `iteration ${i}: multi-actor trace with only adapter.browser must reject with INVALID_ARGUMENT`,
      );
    }
  });

  test('PBT: diffStates detects built-ins, traverses depth 32, formats -0/NaN/Infinity, and reports truncation past 50 diffs', async () => {
    const rng = createRng(0x44494646);

    // 1. Built-in objects and class instances never compare equal to {}
    class CustomBox {
      constructor(v) {
        this.v = v;
      }
    }
    const nonPlain = [new Date(1700000000000), new Map(), new Set(), /abc/i, new CustomBox(1)];
    for (const candidate of nonPlain) {
      const diffs = diffStates({}, candidate);
      assert.equal(diffs.length, 1, `diffStates({}, ${Object.prototype.toString.call(candidate)}) must report mismatch`);
      assert.equal(diffs[0]?.reason, 'mismatch');
      assert.equal(diffs[0]?.path, '$');
      const reverse = diffStates(candidate, {});
      assert.equal(reverse.length, 1);
      assert.equal(reverse[0]?.reason, 'mismatch');
    }

    // 2. Depth-32 plain JSON trees report exact leaf paths
    for (let depth = 17; depth <= 32; depth += 3) {
      const keys = Array.from({ length: depth }, (_, k) => `d${k}_${randomAlphaNum(rng, 2, 4)}`);
      let expected = 'expected-leaf';
      let observed = 'observed-leaf';
      for (let k = depth - 1; k >= 0; k -= 1) {
        expected = { [keys[k]]: expected };
        observed = { [keys[k]]: observed };
      }
      const diffs = diffStates(expected, observed);
      assert.equal(diffs.length, 1, `depth ${depth}: expected 1 leaf diff`);
      assert.equal(diffs[0]?.path, keys.join('.'), `depth ${depth}: exact leaf path must be preserved`);
      assert.equal(diffs[0]?.expected, 'expected-leaf');
      assert.equal(diffs[0]?.observed, 'observed-leaf');
    }

    // 3. -0, NaN, Infinity, -Infinity format unambiguously in formatTraceFailure
    const edgeCases = [
      { expected: 0, observed: -0, expText: 'expected=0', obsText: 'observed=-0' },
      { expected: 0, observed: Number.NaN, expText: 'expected=0', obsText: 'observed=NaN' },
      { expected: 1, observed: Number.POSITIVE_INFINITY, expText: 'expected=1', obsText: 'observed=Infinity' },
      { expected: 1, observed: Number.NEGATIVE_INFINITY, expText: 'expected=1', obsText: 'observed=-Infinity' },
    ];
    for (const edge of edgeCases) {
      const diffs = diffStates({ v: edge.expected }, { v: edge.observed });
      assert.equal(diffs.length, 1);
      const formatted = formatTraceFailure({
        phase: 'oracle',
        stepIndex: 0,
        message: 'edge value mismatch',
        expectedState: { v: edge.expected },
        observedState: { v: edge.observed },
        diffs,
        completedSteps: [],
      });
      assert.ok(formatted.includes(edge.expText), `formatted output missing ${edge.expText}: ${formatted}`);
      assert.ok(formatted.includes(edge.obsText), `formatted output missing ${edge.obsText}: ${formatted}`);
    }

    // 4. Truncation metadata and formatted note when > 50 diffs occur
    const expectedMany = {};
    const observedMany = {};
    for (let i = 0; i < 65; i += 1) {
      expectedMany[`k${String(i).padStart(2, '0')}`] = i;
      observedMany[`k${String(i).padStart(2, '0')}`] = i + 1000;
    }
    const meta = diffStatesWithMeta(expectedMany, observedMany);
    assert.equal(meta.diffs.length, MAX_DIFF_ITEMS);
    assert.equal(meta.truncated, true);
    assert.equal(meta.totalDiffs, 65);
    assert.equal(meta.omittedCount, 15);

    const replayTruncated = await replayTrace(
      { init: expectedMany, steps: [] },
      { actions: {}, observe: () => observedMany },
    );
    assert.equal(replayTruncated.ok, false);
    assert.equal(replayTruncated.failure.diffs.length, MAX_DIFF_ITEMS);
    assert.equal(replayTruncated.failure.diffsTruncated, true);
    assert.equal(replayTruncated.failure.omittedDiffCount, 15);
    assert.match(replayTruncated.formattedFailure, /15 more diffs truncated at limit 50/);
  });
});
