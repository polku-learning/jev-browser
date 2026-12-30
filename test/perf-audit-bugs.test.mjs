import assert from 'node:assert/strict';
import test from 'node:test';
import { runPerfAudit } from '../dist/index.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

test('perf_audit counts all observed 5xx/4xx requests and console errors beyond the 30-item detail cap (#241)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent('<main><h1>Health</h1></main>');

  const failedWith500 = [
    { url: 'https://example.test/api/fail', method: 'GET', status: 500 },
    ...Array.from({ length: 30 }, (_, idx) => ({
      url: `https://example.test/missing-${idx}`,
      method: 'GET',
      status: 404,
    })),
  ];
  const manyConsoleErrors = Array.from({ length: 35 }, (_, idx) => `Console error ${idx}`);

  const failedAudit = await runPerfAudit(
    page,
    { sampleFpsMs: 100, budgets: { failOn5xx: true, failOnConsoleError: true } },
    undefined,
    { failedRequests: failedWith500, consoleErrors: manyConsoleErrors },
  );

  assert.equal(failedAudit.health.http5xxCount, 1);
  assert.equal(failedAudit.health.http4xxCount, 30);
  assert.equal(failedAudit.health.failedRequests.length, 30);
  assert.equal(failedAudit.health.consoleErrorCount, 35);
  assert.equal(failedAudit.health.consoleErrors.length, 30);
  assert.equal(failedAudit.passed, false);
  assert.ok(failedAudit.violations.some(v => v.includes('1 HTTP 5xx')));
  assert.ok(failedAudit.violations.some(v => v.includes('35 console error')));

  const only404Audit = await runPerfAudit(
    page,
    { sampleFpsMs: 100, budgets: { failOn5xx: true } },
    undefined,
    { failedRequests: failedWith500.slice(1), consoleErrors: [] },
  );
  assert.equal(only404Audit.health.http5xxCount, 0);
  assert.equal(only404Audit.health.http4xxCount, 30);
  assert.equal(only404Audit.passed, true);
});

test('perf_audit computes Core Web Vitals CLS max session window instead of lifetime sum (#242)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  const runWithShifts = async shifts => {
    await page.setContent('<main><h1>CLS</h1></main>');
    await page.evaluate(entries => {
      class MockPerformanceObserver {
        #type = '';
        observe(opts) {
          this.#type = opts.type;
        }
        takeRecords() {
          if (this.#type !== 'layout-shift') return [];
          return entries;
        }
        disconnect() {}
      }
      Object.defineProperty(window, 'PerformanceObserver', {
        value: MockPerformanceObserver,
        configurable: true,
        writable: true,
      });
    }, shifts);
    return runPerfAudit(page, { sampleFpsMs: 100 });
  };

  // Two shifts separated by 1600ms (> 1000ms gap) belong to separate windows => CLS 0.08, not 0.16
  const separated = await runWithShifts([
    { startTime: 200, value: 0.08, hadRecentInput: false },
    { startTime: 1800, value: 0.08, hadRecentInput: false },
    { startTime: 1900, value: 0.5, hadRecentInput: true },
  ]);
  assert.equal(separated.timing.cls, 0.08);

  // Two shifts separated by 700ms (< 1000ms gap) belong to same window => CLS 0.16
  const sameWindow = await runWithShifts([
    { startTime: 200, value: 0.08, hadRecentInput: false },
    { startTime: 900, value: 0.08, hadRecentInput: false },
  ]);
  assert.equal(sameWindow.timing.cls, 0.16);

  // Shifts every 900ms cap a session window at 5000ms span (6 shifts * 0.05 = 0.30, 7th starts a new window)
  const cappedWindow = await runWithShifts([
    { startTime: 0, value: 0.05, hadRecentInput: false },
    { startTime: 900, value: 0.05, hadRecentInput: false },
    { startTime: 1800, value: 0.05, hadRecentInput: false },
    { startTime: 2700, value: 0.05, hadRecentInput: false },
    { startTime: 3600, value: 0.05, hadRecentInput: false },
    { startTime: 4500, value: 0.05, hadRecentInput: false },
    { startTime: 5400, value: 0.05, hadRecentInput: false },
  ]);
  assert.equal(cappedWindow.timing.cls, 0.3);
});

test('perf_audit reports effective throttle=none and warning when CDP mobile throttling fails (#259)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent('<main><h1>Throttle</h1></main>');

  // Successful unthrottled control
  const noneRes = await runPerfAudit(page, { sampleFpsMs: 100, throttle: 'none' });
  assert.equal(noneRes.throttle, 'none');
  assert.equal(noneRes.requestedThrottle, undefined);
  assert.equal(noneRes.throttleWarning, undefined);

  // Mobile throttling: Chromium supports CDP throttling; WebKit/Firefox report effective none with warning (#259).
  const mobileRes = await runPerfAudit(page, { sampleFpsMs: 100, throttle: 'mobile' });
  const browserName = browser.browserType().name();
  if (browserName === 'chromium') {
    assert.equal(mobileRes.throttle, 'mobile');
    assert.equal(mobileRes.requestedThrottle, undefined);
    assert.equal(mobileRes.throttleWarning, undefined);
  } else {
    assert.equal(mobileRes.throttle, 'none');
    assert.equal(mobileRes.requestedThrottle, 'mobile');
    assert.ok(mobileRes.throttleWarning && mobileRes.throttleWarning.includes('unthrottled'));
  }

  // Failed CDP setup (e.g. non-Chromium browser or unsupported CDP session)
  const pageWithBrokenCdp = new Proxy(page, {
    get(target, prop, receiver) {
      if (prop === 'context') {
        return () => ({
          newCDPSession: async () => {
            throw new Error('CDP session unsupported');
          },
        });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const fallbackRes = await runPerfAudit(pageWithBrokenCdp, { sampleFpsMs: 100, throttle: 'mobile' });
  assert.equal(fallbackRes.throttle, 'none');
  assert.equal(fallbackRes.requestedThrottle, 'mobile');
  assert.ok(fallbackRes.throttleWarning && fallbackRes.throttleWarning.includes('unthrottled'));
});

test('perf_audit preserves transferSize=0 for cached same-origin resources and distinguishes opaque cross-origin entries (#262)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  const mockResources = async entries => {
    await page.setContent('<main><h1>Resources</h1></main>');
    await page.evaluate(resList => {
      const orig = performance.getEntriesByType.bind(performance);
      performance.getEntriesByType = type => (type === 'resource' ? resList : orig(type));
    }, entries);
  };

  await mockResources([
    {
      name: 'https://app.example.test/cached.js',
      initiatorType: 'script',
      transferSize: 102700,
      encodedBodySize: 102400,
      decodedBodySize: 102400,
      duration: 24,
    },
  ]);
  const cold = await runPerfAudit(page, { sampleFpsMs: 100 });
  assert.equal(cold.resources.totalTransferBytes, 102700);
  assert.equal(cold.resources.totalEncodedBodyBytes, 102400);
  assert.equal(cold.resources.cachedCount, 0);
  assert.equal(cold.resources.opaqueCount, 0);

  await mockResources([
    {
      name: 'https://app.example.test/cached.js',
      initiatorType: 'script',
      transferSize: 0,
      encodedBodySize: 102400,
      decodedBodySize: 102400,
      duration: 2,
    },
    {
      name: 'https://cdn.other.test/opaque.js',
      initiatorType: 'script',
      transferSize: 0,
      encodedBodySize: 0,
      decodedBodySize: 0,
      duration: 8,
    },
  ]);
  const warm = await runPerfAudit(page, { sampleFpsMs: 100, compareBaseline: true }, cold);
  assert.equal(warm.resources.totalTransferBytes, 0);
  assert.equal(warm.resources.totalEncodedBodyBytes, 102400);
  assert.equal(warm.resources.cachedCount, 1);
  assert.equal(warm.resources.opaqueCount, 1);
  assert.equal(warm.resources.byType.script.bytes, 0);
  assert.equal(warm.resources.byType.script.encodedBytes, 102400);
  assert.equal(warm.diff?.transferDeltaKB, -100.3);
  assert.ok(warm.diff?.verdict === 'improved' || warm.diff?.verdict === 'mixed', `expected improved/mixed verdict, got ${warm.diff?.verdict}`);
});


test('perf_audit rejects a larger real contentful paint that arrives during sampling (#298)', async t => {
  const fixture = await httpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><style>body{margin:0}h1{margin:0}#early{font-size:40px}#late{font-size:96px;line-height:1.1}</style><h1 id="early">Early heading</h1><main></main>');
  });
  t.after(() => fixture.close());
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });

  await page.goto(fixture.url);
  if (!await page.evaluate(() => PerformanceObserver.supportedEntryTypes.includes('largest-contentful-paint'))) {
    t.skip('Browser does not expose LCP');
    return;
  }

  const readLatest = () => {
    const observer = new PerformanceObserver(() => {});
    observer.observe({ type: 'largest-contentful-paint', buffered: true });
    const entry = observer.takeRecords().at(-1);
    observer.disconnect();
    return entry ? { time: entry.startTime, size: entry.size, id: entry.element?.id } : null;
  };
  await page.waitForFunction(readLatest);
  const early = await page.evaluate(readLatest);
  assert.equal(early.id, 'early');
  const budget = Math.ceil(early.time) + 150;
  const stable = await runPerfAudit(page, { sampleFpsMs: 100, budgets: { maxLcpMs: budget } });
  assert.equal(stable.timing.lcpMs, Math.round(early.time));
  assert.equal(stable.passed, true);

  const scheduledAt = await page.evaluate(() => {
    setTimeout(() => {
      const heading = document.createElement('h1');
      heading.id = 'late';
      heading.textContent = 'A considerably larger heading rendered later in the sample';
      document.querySelector('main').append(heading);
    }, 300);
    return performance.now();
  });
  const audit = await runPerfAudit(page, { sampleFpsMs: 1200, budgets: { maxLcpMs: budget } });
  const late = await page.evaluate(readLatest);
  assert.equal(late.id, 'late');
  assert.ok(late.size > early.size);
  assert.ok(late.time > budget && late.time >= scheduledAt + 250);
  assert.ok(late.time < scheduledAt + 1200, 'the later paint must actually occur inside the sample');
  assert.equal(audit.timing.lcpMs, Math.round(late.time));
  assert.equal(audit.timing.lcpElement, '#late');
  assert.equal(audit.passed, false);
  assert.ok(audit.violations.some(v => v.startsWith('LCP ') && v.includes('exceeded budget')));
});

test('perfAudit aligns CLS and Long Tasks presence with browser supportedEntryTypes (#301)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  t.after(async () => {
    await context.close();
    await browser.close();
  });

  await page.setContent('<main><h1>Stable page</h1><p>No layout shifts.</p></main>');
  const supported = await page.evaluate(() => ({
    cls: PerformanceObserver.supportedEntryTypes.includes('layout-shift'),
    longtask: PerformanceObserver.supportedEntryTypes.includes('longtask'),
  }));
  const audit = await runPerfAudit(page, { sampleFpsMs: 100 });
  if (supported.cls) {
    assert.equal(typeof audit.timing.cls, 'number');
    assert.ok(audit.timing.cls >= 0);
  } else {
    assert.equal(audit.timing.cls, undefined);
  }
  if (supported.longtask) {
    assert.equal(typeof audit.timing.longTaskCount, 'number');
    assert.equal(typeof audit.timing.longTaskTotalMs, 'number');
  } else {
    assert.equal(audit.timing.longTaskCount, undefined);
    assert.equal(audit.timing.longTaskTotalMs, undefined);
  }
});
