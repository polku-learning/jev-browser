import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';
import { JevBrowser, renderRunReportHtml, runPerfAudit } from '../dist/index.js';

// Run the actual browser evaluation with independent, deterministic platform timing records.
class FixturePage extends EventEmitter {
  constructor({ navigation, lcp, duringSample, failureDuringSample = false, supportedEntryTypes, unsupportedTypes = [] } = {}) {
    super();
    this.navigation = navigation;
    this.lcp = lcp;
    this.duringSample = duringSample;
    this.failureDuringSample = failureDuringSample;
    this.supportedEntryTypes = supportedEntryTypes;
    this.unsupportedTypes = new Set(unsupportedTypes);
    this.failed = false;
    this.ctx = new EventEmitter();
    this.ctx.pages = () => [this];
  }
  context() { return this.ctx; }
  url() { return 'https://example.test/'; }
  title() { return Promise.resolve('Fixture'); }
  isClosed() { return false; }
  fail() {
    const request = { method: () => 'GET', url: () => `${this.url()}result`, resourceType: () => 'fetch', failure: () => null };
    this.emit('request', request);
    this.emit('response', { request: () => request, status: () => 500 });
    this.emit('console', { type: () => 'error', text: () => 'Synthetic result error' });
    this.failed = true;
  }
  async evaluate(fn, arg) {
    let now = 0;
    let arrived = false;
    const page = this;
    const entries = {
      'largest-contentful-paint': page.lcp === undefined ? [] : [{ startTime: page.lcp, element: { id: 'early', tagName: 'H1' } }],
      'layout-shift': [],
      longtask: [],
    };
    const context = vm.createContext({
      document: { title: 'Fixture' }, location: { href: this.url(), origin: 'https://example.test' }, URL,
      performance: { now: () => now, getEntriesByType: type => type === 'navigation' && page.navigation ? [page.navigation] : [] },
      requestAnimationFrame: callback => queueMicrotask(() => {
        now += 16;
        if (page.failureDuringSample && !page.failed && now >= 32) page.fail();
        if (!arrived && page.duringSample && now >= page.duringSample.at) {
          arrived = true;
          for (const [type, added] of Object.entries(page.duringSample.entries)) entries[type].push(...added);
        }
        callback(now);
      }),
      PerformanceObserver: Object.assign(
        class {
          observe({ type }) {
            if (page.unsupportedTypes.has(type)) throw new Error('Unsupported observation');
            if (type === 'largest-contentful-paint' && page.lcp === undefined
              && !page.duringSample?.entries[type]) throw new Error('Unsupported observation');
            this.type = type;
          }
          takeRecords() { return entries[this.type]; }
          disconnect() {}
        },
        page.supportedEntryTypes !== undefined ? { supportedEntryTypes: page.supportedEntryTypes } : {},
      ),
    });
    return vm.runInContext(`(${fn.toString()})(${JSON.stringify(arg)})`, context);
  }
}

const nav = (ttfb, loadEventEnd = 1000) => ({ requestStart: 10, responseStart: ttfb + 10,
  startTime: 0, domContentLoadedEventEnd: 900, loadEventEnd, serverTiming: [] });
const budgets = { maxTtfbMs: 100, maxLcpMs: 1000 };
const measurement = (ttfb, lcp, load = 1000) => new FixturePage({ navigation: nav(ttfb, load), lcp });

test('requested performance budgets require observed timings; true measured zero remains valid (#294)', async () => {
  const within = await runPerfAudit(measurement(50, 500), { budgets });
  assert.equal(within.passed, true);
  const over = await runPerfAudit(measurement(500, 1500), { budgets });
  assert.equal(over.passed, false);
  assert.equal(over.violations.length, 2);
  const zero = await runPerfAudit(measurement(0, 500), { budgets });
  assert.equal(zero.timing.ttfbMs, 0);
  assert.equal(zero.passed, true);
  const unsupported = await runPerfAudit(measurement(50, undefined), { budgets });
  assert.equal(unsupported.timing.lcpMs, undefined);
  assert.equal(unsupported.passed, false);
  assert.match(unsupported.violations.join('\n'), /LCP.*(?:not observed|unavailable)/i);
  const absent = await runPerfAudit(new FixturePage(), { budgets, compareBaseline: true }, zero);
  assert.equal(absent.timing.ttfbMs, undefined);
  assert.equal(absent.timing.domContentLoadedMs, undefined);
  assert.equal(absent.timing.loadMs, undefined);
  assert.equal(absent.passed, false);
  assert.match(absent.violations.join('\n'), /TTFB.*(?:not observed|unavailable)/i);
  assert.match(absent.violations.join('\n'), /LCP.*(?:not observed|unavailable)/i);
  assert.equal(absent.diff.ttfbDeltaMs, undefined);
  assert.equal(absent.diff.loadDeltaMs, undefined);
  assert.equal(absent.diff.lcpDeltaMs, undefined);
  const unrequested = await runPerfAudit(new FixturePage(), {});
  assert.equal(unrequested.passed, true);
  assert.equal(unrequested.timing.ttfbMs, undefined);
  assert.equal(unrequested.health.http5xxCount, undefined);
  const healthRequired = await runPerfAudit(new FixturePage(), { budgets: { failOn5xx: true } });
  assert.equal(healthRequired.passed, false);
  assert.match(healthRequired.violations.join('\n'), /HTTP 5xx.*not observed/);
  const report = renderRunReportHtml({ status: 'complete', reason: 'verified', steps: [], perfAudit: absent });
  assert.match(report, /TTFB: unobserved/);
  assert.match(report, /LCP: unobserved/);
  assert.match(report, /5xx: unobserved/);
  assert.match(report, /Console Errors: unobserved/);
});

test('browser vitals report entries that arrive during the same FPS sample (#298)', async () => {
  const options = { sampleFpsMs: 700, budgets: { maxLcpMs: 174 } };
  const duringSample = { at: 432, entries: {
    'largest-contentful-paint': [{ startTime: 428, element: { id: 'late', tagName: 'H1' } }],
    'layout-shift': [{ startTime: 424, value: 0.2, hadRecentInput: false }, { startTime: 429, value: 0.5, hadRecentInput: true }],
    longtask: [{ startTime: 354, duration: 60 }],
  } };
  const stable = await runPerfAudit(new FixturePage({ lcp: 24 }), options);
  assert.equal(stable.timing.lcpMs, 24);
  assert.equal(stable.passed, true);

  for (const lcp of [24, undefined]) {
    const result = await runPerfAudit(new FixturePage({ lcp, duringSample }), options);
    assert.deepEqual({
      lcpMs: result.timing.lcpMs, lcpElement: result.timing.lcpElement,
      cls: result.timing.cls, longTaskCount: result.timing.longTaskCount,
      longTaskTotalMs: result.timing.longTaskTotalMs,
      passed: result.passed,
    }, { lcpMs: 428, lcpElement: '#late', cls: 0.2, longTaskCount: 1, longTaskTotalMs: 60, passed: false });
    assert.deepEqual(result.violations, ['LCP 428ms exceeded budget 174ms']);
  }
  const withoutElement = await runPerfAudit(new FixturePage({
    lcp: 24, duringSample: { at: 432, entries: { 'largest-contentful-paint': [{ startTime: 428 }] } },
  }), options);
  assert.equal(withoutElement.timing.lcpMs, 428);
  assert.equal(withoutElement.timing.lcpElement, undefined, 'do not attribute the latest LCP to an earlier candidate');
});

test('performance baseline verdict includes material changes in observed TTFB (#295)', async () => {
  const baseline = await runPerfAudit(measurement(50, 800));
  const same = await runPerfAudit(measurement(50, 800), { compareBaseline: true }, baseline);
  assert.equal(same.diff.verdict, 'unchanged');
  const slower = await runPerfAudit(measurement(500, 800), { compareBaseline: true }, baseline);
  assert.equal(slower.diff.ttfbDeltaMs, 450);
  assert.equal(slower.diff.verdict, 'regressed');
  const faster = await runPerfAudit(measurement(50, 800), { compareBaseline: true }, slower);
  assert.equal(faster.diff.verdict, 'improved');
  const lcpSlower = await runPerfAudit(measurement(50, 950), { compareBaseline: true }, baseline);
  assert.equal(lcpSlower.diff.verdict, 'regressed');
  const mixed = await runPerfAudit(measurement(50, 950), { compareBaseline: true }, slower);
  assert.equal(mixed.diff.verdict, 'mixed');
});

test('perfAudit includes the actual telemetry observed before and during its sampling window (#296)', async () => {
  for (const when of ['none', 'before', 'during']) {
    const page = new FixturePage({ navigation: nav(20), lcp: 100, failureDuringSample: when === 'during' });
    const browser = new JevBrowser({ page });
    try {
      if (when === 'before') page.fail();
      const result = await browser.perfAudit({ sampleFpsMs: 100, budgets: { failOn5xx: true, failOnConsoleError: true } });
      const net = await browser.native({ command: 'network_requests' });
      const messages = await browser.native({ command: 'console_messages', level: 'error' });
      const count = when === 'none' ? 0 : 1;
      assert.equal(net.requests.filter(r => r.status === 500).length, count, when);
      assert.equal(messages.messages.length, count, when);
      assert.equal(result.health.http5xxCount, count, when);
      assert.equal(result.health.consoleErrorCount, count, when);
      assert.equal(result.passed, count === 0, when);
    } finally { await browser.close(); }
  }
});

test('perfAudit distinguishes unavailable telemetry from zero and only gates requested health constraints', async () => {
  for (const denied of [['network_requests'], ['console_messages'], ['network_requests', 'console_messages']]) {
    const seen = [];
    const browser = new JevBrowser({ page: measurement(50, 500), allowCommand: command => {
      seen.push(command.command);
      return !denied.includes(command.command);
    } });
    try {
      const budgets = { failOn5xx: denied.includes('network_requests'), failOnConsoleError: denied.includes('console_messages') };
      const required = await browser.perfAudit({ budgets });
      assert.equal(required.passed, false, denied.join(','));
      assert.equal(required.health.http5xxCount, budgets.failOn5xx ? undefined : 0);
      assert.equal(required.health.consoleErrorCount, budgets.failOnConsoleError ? undefined : 0);
      if (budgets.failOn5xx) assert.match(required.violations.join('\n'), /HTTP 5xx.*not observed/);
      if (budgets.failOnConsoleError) assert.match(required.violations.join('\n'), /Console error.*not observed/);
      assert.ok(denied.every(command => seen.includes(command)));
      const defaultBudget = await browser.perfAudit();
      assert.equal(defaultBudget.passed, !budgets.failOn5xx);
      const metricsOnly = await browser.perfAudit({ budgets: { failOn5xx: false, failOnConsoleError: false } });
      assert.equal(metricsOnly.passed, true, denied.join(','));
      assert.equal(metricsOnly.timing.ttfbMs, 50);
      assert.equal(metricsOnly.timing.lcpMs, 500);
      assert.equal(metricsOnly.health.http5xxCount, budgets.failOn5xx ? undefined : 0);
      assert.equal(metricsOnly.health.consoleErrorCount, budgets.failOnConsoleError ? undefined : 0);
    } finally { await browser.close(); }
  }
});

test('standalone perfAudit preserves supplied health counts and detail caps', async () => {
  const supplied = { failedRequests: [{ url: 'https://example.test/fail', status: 500 },
    ...Array.from({ length: 30 }, (_, i) => ({ url: `https://example.test/${i}`, status: 404 }))],
    consoleErrors: Array.from({ length: 35 }, (_, i) => `Error ${i}`) };
  const result = await runPerfAudit(measurement(50, 500), { budgets: { failOn5xx: true, failOnConsoleError: true } }, undefined, supplied);
  assert.equal(result.passed, false);
  assert.equal(result.health.http5xxCount, 1);
  assert.equal(result.health.http4xxCount, 30);
  assert.equal(result.health.failedRequests.length, 30);
  assert.equal(result.health.consoleErrorCount, 35);
  assert.equal(result.health.consoleErrors.length, 30);
});

test('perfAudit omits unsupported CLS and Long Tasks, keeps supported zero, and avoids false baseline improvement (#301)', async () => {
  const unsupportedSilent = await runPerfAudit(
    new FixturePage({ navigation: nav(50), lcp: 400, supportedEntryTypes: ['largest-contentful-paint'] }),
    { sampleFpsMs: 100 },
  );
  assert.equal(unsupportedSilent.passed, true);
  assert.equal(unsupportedSilent.timing.cls, undefined);
  assert.equal(unsupportedSilent.timing.longTaskCount, undefined);
  assert.equal(unsupportedSilent.timing.longTaskTotalMs, undefined);
  assert.equal('cls' in unsupportedSilent.timing, false);
  assert.equal('longTaskCount' in unsupportedSilent.timing, false);
  assert.equal('longTaskTotalMs' in unsupportedSilent.timing, false);

  const unsupportedThrow = await runPerfAudit(
    new FixturePage({ navigation: nav(50), lcp: 400, unsupportedTypes: ['layout-shift', 'longtask'] }),
    { sampleFpsMs: 100 },
  );
  assert.equal(unsupportedThrow.passed, true);
  assert.equal(unsupportedThrow.timing.cls, undefined);
  assert.equal(unsupportedThrow.timing.longTaskCount, undefined);
  assert.equal(unsupportedThrow.timing.longTaskTotalMs, undefined);

  const supportedEmpty = await runPerfAudit(
    new FixturePage({ navigation: nav(50), lcp: 400, supportedEntryTypes: ['largest-contentful-paint', 'layout-shift', 'longtask'] }),
    { sampleFpsMs: 100 },
  );
  assert.equal(supportedEmpty.timing.cls, 0);
  assert.equal(supportedEmpty.timing.longTaskCount, 0);
  assert.equal(supportedEmpty.timing.longTaskTotalMs, 0);

  const observedPositive = await runPerfAudit(
    new FixturePage({
      navigation: nav(50),
      lcp: 400,
      supportedEntryTypes: ['largest-contentful-paint', 'layout-shift', 'longtask'],
      duringSample: {
        at: 32,
        entries: {
          'layout-shift': [{ startTime: 32, value: 0.15, hadRecentInput: false }],
          longtask: [{ startTime: 32, duration: 75 }],
        },
      },
    }),
    { sampleFpsMs: 100 },
  );
  assert.equal(observedPositive.timing.cls, 0.15);
  assert.equal(observedPositive.timing.longTaskCount, 1);
  assert.equal(observedPositive.timing.longTaskTotalMs, 75);

  const prevObservedCurUnsupported = await runPerfAudit(
    new FixturePage({ navigation: nav(50), lcp: 400, supportedEntryTypes: ['largest-contentful-paint'] }),
    { sampleFpsMs: 100, compareBaseline: true },
    observedPositive,
  );
  assert.equal(prevObservedCurUnsupported.diff.clsDelta, undefined);
  assert.equal('clsDelta' in prevObservedCurUnsupported.diff, false);
  assert.equal(prevObservedCurUnsupported.diff.verdict, 'unchanged');

  const prevUnsupportedCurObserved = await runPerfAudit(
    new FixturePage({
      navigation: nav(50),
      lcp: 400,
      supportedEntryTypes: ['largest-contentful-paint', 'layout-shift', 'longtask'],
      duringSample: { at: 32, entries: { 'layout-shift': [{ startTime: 32, value: 0.15, hadRecentInput: false }] } },
    }),
    { sampleFpsMs: 100, compareBaseline: true },
    unsupportedSilent,
  );
  assert.equal(prevUnsupportedCurObserved.diff.clsDelta, undefined);
  assert.equal(prevUnsupportedCurObserved.diff.verdict, 'unchanged');

  const genuineImprovement = await runPerfAudit(
    new FixturePage({ navigation: nav(50), lcp: 400, supportedEntryTypes: ['largest-contentful-paint', 'layout-shift', 'longtask'] }),
    { sampleFpsMs: 100, compareBaseline: true },
    observedPositive,
  );
  assert.equal(genuineImprovement.diff.clsDelta, -0.15);
  assert.equal(genuineImprovement.diff.verdict, 'improved');
});
