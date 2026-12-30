import type { Page } from 'playwright-core';
import { publicURL } from './observation.js';

export interface PerfBudgets {
  maxTtfbMs?: number;
  maxLcpMs?: number;
  maxServerTimingMs?: number;
  failOn5xx?: boolean;
  failOnConsoleError?: boolean;
}

export interface ServerTimingMetric {
  name: string;
  durationMs: number;
  description?: string;
  source: 'document' | 'resource';
  url?: string;
}

export interface PerfAuditOptions {
  sampleFpsMs?: number;
  throttle?: 'none' | 'mobile';
  compareBaseline?: boolean;
  budgets?: PerfBudgets;
}

type FailedRequest = { url: string; method?: string; status?: number; failure?: string };
type PerfRuntimeHealth = { consoleErrors?: string[]; failedRequests?: FailedRequest[] };
type NetworkHealth = { http4xxCount: number; http5xxCount: number; failedRequests: FailedRequest[] }
  | { http4xxCount?: never; http5xxCount?: never; failedRequests?: never };
type ConsoleHealth = { consoleErrorCount: number; consoleErrors: string[] }
  | { consoleErrorCount?: never; consoleErrors?: never };

export interface PerfAuditResult {
  url: string;
  title: string;
  throttle: 'none' | 'mobile';
  requestedThrottle?: 'none' | 'mobile';
  throttleWarning?: string;
  timing: {
    ttfbMs?: number;
    domContentLoadedMs?: number;
    loadMs?: number;
    fcpMs?: number;
    lcpMs?: number;
    lcpElement?: string;
    cls: number;
    longTaskCount: number;
    longTaskTotalMs: number;
  };
  animation: {
    fps: number;
    p95FrameMs: number;
    droppedFrames: number;
  };
  resources: {
    totalCount: number;
    totalTransferBytes: number;
    totalEncodedBodyBytes: number;
    cachedCount: number;
    opaqueCount: number;
    byType: Record<string, { count: number; bytes: number; encodedBytes: number }>;
    largest: Array<{ name: string; type: string; bytes: number; encodedBytes: number; durationMs: number }>;
  };
  memory?: {
    usedJSHeapMB: number;
    totalJSHeapMB: number;
  };
  serverTiming: ServerTimingMetric[];
  serverTimingSummary: Record<string, { count: number; totalMs: number; maxMs: number }>;
  /** Each group is omitted if its source was not observed, rather than reported as zero. */
  health: NetworkHealth & ConsoleHealth;
  passed: boolean;
  violations: string[];
  diff?: {
    verdict: 'improved' | 'regressed' | 'mixed' | 'unchanged';
    ttfbDeltaMs?: number;
    loadDeltaMs?: number;
    lcpDeltaMs?: number;
    clsDelta: number;
    fpsDelta: number;
    transferDeltaKB: number;
  };
}

/**
 * Measures Core Web Vitals, rAF FPS/jank, asset transfer breakdown, JS Heap,
 * optional CDP mobile CPU throttling, and relative delta against the previous baseline.
 */
export async function runPerfAudit(
  page: Page,
  options: PerfAuditOptions = {},
  previous?: PerfAuditResult,
  runtimeHealth?: PerfRuntimeHealth | (() => Promise<PerfRuntimeHealth>),
): Promise<PerfAuditResult> {
  const sampleFpsMs = Math.min(Math.max(options.sampleFpsMs ?? 400, 100), 2000);
  const requestedThrottle = options.throttle ?? 'none';
  let appliedThrottle: 'none' | 'mobile' = 'none';
  let throttleWarning: string | undefined;

  let cdp: Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>> | undefined;
  if (requestedThrottle === 'mobile') {
    try {
      cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      appliedThrottle = 'mobile';
    } catch {
      if (cdp) {
        await cdp.detach().catch(() => undefined);
        cdp = undefined;
      }
      throttleWarning = 'CDP CPU throttling unavailable; measured unthrottled.';
    }
  }

  try {
    const measured = await page.evaluate(async (fpsMs) => {
      // Sample rAF FPS & dropped frames (> 33.4ms = missed 30fps+ frame, > 20ms = jank at 60fps)
      const deltas: number[] = [];
      let last = performance.now();
      const end = last + fpsMs;
      await new Promise<void>(resolve => {
        const tick = (now: number) => {
          deltas.push(now - last);
          last = now;
          if (now >= end) { resolve(); return; }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const sorted = [...deltas].sort((a, b) => a - b);
      const mean = deltas.length ? deltas.reduce((s, v) => s + v, 0) / deltas.length : 0;
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? mean;
      const droppedFrames = deltas.filter(d => d > 24).length;

      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const paints = performance.getEntriesByType('paint');
      const fcp = paints.find(p => p.name === 'first-contentful-paint');

      // Collect browser timings and buffered vitals at the end of the sample,
      // including entries that arrived while rAF was being measured.
      let lcpMs: number | undefined;
      let lcpElement: string | undefined;
      const layoutShifts: Array<{ startTime: number; value: number }> = [];
      let longTaskCount = 0;
      let longTaskTotalMs = 0;
      const collectBuffered = (type: string, cb: (entry: PerformanceEntry) => void) => {
        try {
          const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) cb(e); });
          obs.observe({ type, buffered: true });
          const taken = obs.takeRecords();
          for (const e of taken) cb(e);
          obs.disconnect();
        } catch { /* entry type unsupported */ }
      };
      collectBuffered('largest-contentful-paint', (e) => {
        const entry = e as PerformanceEntry & { element?: Element };
        lcpMs = Math.round(entry.startTime);
        lcpElement = entry.element
          ? (entry.element.id ? `#${entry.element.id}` : entry.element.tagName.toLowerCase())
          : undefined;
      });
      collectBuffered('layout-shift', (e) => {
        const entry = e as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
        if (!entry.hadRecentInput && typeof entry.value === 'number' && entry.value > 0) {
          layoutShifts.push({ startTime: entry.startTime, value: entry.value });
        }
      });
      collectBuffered('longtask', (e) => {
        longTaskCount++;
        longTaskTotalMs += e.duration;
      });

      // Core Web Vitals CLS: max session window (gap < 1000ms, total window span < 5000ms)
      layoutShifts.sort((a, b) => a.startTime - b.startTime);
      let cls = 0;
      let sessionValue = 0;
      let sessionStart = 0;
      let prevStart = 0;
      for (const shift of layoutShifts) {
        if (sessionValue > 0 && shift.startTime - prevStart < 1000 && shift.startTime - sessionStart < 5000) {
          sessionValue += shift.value;
        } else {
          sessionValue = shift.value;
          sessionStart = shift.startTime;
        }
        prevStart = shift.startTime;
        if (sessionValue > cls) cls = sessionValue;
      }

      // Resource breakdown (preserve 0 transferSize for cached same-origin assets; separate opaque cross-origin entries)
      const resEntries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const byType: Record<string, { count: number; bytes: number; encodedBytes: number }> = {};
      let totalTransferBytes = 0;
      let totalEncodedBodyBytes = 0;
      let cachedCount = 0;
      let opaqueCount = 0;
      const largestRaw: Array<{ name: string; type: string; bytes: number; encodedBytes: number; durationMs: number }> = [];
      for (const r of resEntries) {
        const bytes = typeof r.transferSize === 'number' && Number.isFinite(r.transferSize) && r.transferSize >= 0 ? r.transferSize : 0;
        const encodedBytes = typeof r.encodedBodySize === 'number' && Number.isFinite(r.encodedBodySize) && r.encodedBodySize >= 0 ? r.encodedBodySize : 0;
        const decodedBytes = typeof r.decodedBodySize === 'number' && Number.isFinite(r.decodedBodySize) && r.decodedBodySize >= 0 ? r.decodedBodySize : 0;
        let isCrossOrigin = false;
        try {
          isCrossOrigin = new URL(r.name, location.href).origin !== location.origin;
        } catch { /* ignore invalid URLs */ }
        if (bytes === 0 && encodedBytes > 0) {
          cachedCount++;
        } else if (bytes === 0 && encodedBytes === 0 && decodedBytes === 0 && isCrossOrigin) {
          opaqueCount++;
        }
        const type = r.initiatorType || 'other';
        totalTransferBytes += bytes;
        totalEncodedBodyBytes += encodedBytes;
        const bucket = byType[type] ?? (byType[type] = { count: 0, bytes: 0, encodedBytes: 0 });
        bucket.count++;
        bucket.bytes += bytes;
        bucket.encodedBytes += encodedBytes;
        largestRaw.push({
          name: r.name.slice(0, 120),
          type,
          bytes,
          encodedBytes,
          durationMs: Math.round(r.duration),
        });
      }
      largestRaw.sort((a, b) => b.bytes - a.bytes || b.encodedBytes - a.encodedBytes);

      // Collect Server-Timing from document navigation & resource responses
      const serverTiming: ServerTimingMetric[] = [];
      const pushST = (entries: readonly PerformanceServerTiming[] | undefined, source: 'document' | 'resource', url?: string) => {
        if (!entries) return;
        for (const st of entries) {
          serverTiming.push({
            name: st.name,
            durationMs: Math.round(st.duration * 100) / 100,
            ...(st.description ? { description: st.description } : {}),
            source,
            ...(url ? { url: url.slice(0, 120) } : {}),
          });
        }
      };
      pushST((nav as unknown as { serverTiming?: PerformanceServerTiming[] } | undefined)?.serverTiming, 'document');
      for (const r of resEntries) {
        pushST((r as unknown as { serverTiming?: PerformanceServerTiming[] }).serverTiming, 'resource', r.name);
      }
      const serverTimingSummary: Record<string, { count: number; totalMs: number; maxMs: number }> = {};
      for (const st of serverTiming) {
        const b = serverTimingSummary[st.name] ?? (serverTimingSummary[st.name] = { count: 0, totalMs: 0, maxMs: 0 });
        b.count++;
        b.totalMs = Math.round((b.totalMs + st.durationMs) * 100) / 100;
        b.maxMs = Math.max(b.maxMs, st.durationMs);
      }

      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
      return {
        title: document.title,
        timing: {
          // An absent navigation entry or an event not yet recorded is not a zero-duration measurement.
          ...(nav && nav.responseStart > 0 ? { ttfbMs: Math.round(Math.max(0, nav.responseStart - nav.requestStart)) } : {}),
          ...(nav && nav.domContentLoadedEventEnd > 0 ? { domContentLoadedMs: Math.round(Math.max(0, nav.domContentLoadedEventEnd - nav.startTime)) } : {}),
          ...(nav && nav.loadEventEnd > 0 ? { loadMs: Math.round(Math.max(0, nav.loadEventEnd - nav.startTime)) } : {}),
          ...(fcp ? { fcpMs: Math.round(fcp.startTime) } : {}),
          ...(lcpMs !== undefined ? { lcpMs } : {}),
          ...(lcpElement ? { lcpElement } : {}),
          cls: Math.round(cls * 10000) / 10000,
          longTaskCount,
          longTaskTotalMs: Math.round(longTaskTotalMs),
        },
        animation: {
          fps: mean > 0 ? Math.round((1000 / mean) * 10) / 10 : 0,
          p95FrameMs: Math.round(p95 * 100) / 100,
          droppedFrames,
        },
        resources: {
          totalCount: resEntries.length,
          totalTransferBytes,
          totalEncodedBodyBytes,
          cachedCount,
          opaqueCount,
          byType,
          largest: largestRaw.slice(0, 10),
        },
        ...(mem ? {
          memory: {
            usedJSHeapMB: Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 100) / 100,
            totalJSHeapMB: Math.round((mem.totalJSHeapSize / (1024 * 1024)) * 100) / 100,
          },
        } : {}),
        serverTiming: serverTiming.slice(0, 50),
        serverTimingSummary,
      };
    }, sampleFpsMs);

    // The SDK supplies the live telemetry reader so it observes errors through the end of this sample.
    const telemetry = typeof runtimeHealth === 'function' ? await runtimeHealth() : runtimeHealth;
    const failed = telemetry?.failedRequests;
    const errors = telemetry?.consoleErrors;
    const network: NetworkHealth = failed === undefined ? {} : {
      http4xxCount: failed.filter(r => typeof r.status === 'number' && r.status >= 400 && r.status < 500).length,
      http5xxCount: failed.filter(r => typeof r.status === 'number' && r.status >= 500).length,
      failedRequests: failed.slice(-30),
    };
    const consoleHealth: ConsoleHealth = errors === undefined ? {} : {
      consoleErrorCount: errors.length, consoleErrors: errors.slice(-30),
    };
    const violations: string[] = [];
    const budgets = options.budgets;
    for (const [name, value, max] of [
      ['TTFB', measured.timing.ttfbMs, budgets?.maxTtfbMs],
      ['LCP', measured.timing.lcpMs, budgets?.maxLcpMs],
    ] as const) {
      if (max === undefined) continue;
      if (value === undefined) violations.push(`${name} not observed; cannot verify budget ${max}ms`);
      else if (value > max) violations.push(`${name} ${value}ms exceeded budget ${max}ms`);
    }
    if (budgets?.maxServerTimingMs !== undefined) {
      for (const [name, s] of Object.entries(measured.serverTimingSummary)) {
        if (s.maxMs > budgets.maxServerTimingMs) {
          violations.push(`Server-Timing "${name}" ${s.maxMs}ms exceeded budget ${budgets.maxServerTimingMs}ms`);
        }
      }
    }
    // SDK/collector audits retain the default 5xx gate; standalone measurements without a
    // network source require it only when explicitly requested.
    if (budgets?.failOn5xx ?? (typeof runtimeHealth === 'function' || failed !== undefined)) {
      if (network.http5xxCount === undefined) violations.push('HTTP 5xx not observed; cannot verify health budget');
      else if (network.http5xxCount > 0) violations.push(`Detected ${network.http5xxCount} HTTP 5xx response(s)`);
    }
    if (budgets?.failOnConsoleError) {
      if (consoleHealth.consoleErrorCount === undefined) violations.push('Console errors not observed; cannot verify health budget');
      else if (consoleHealth.consoleErrorCount > 0) violations.push(`Detected ${consoleHealth.consoleErrorCount} console error(s)`);
    }

    const result: PerfAuditResult = {
      url: publicURL(page.url()),
      throttle: appliedThrottle,
      ...(throttleWarning ? { requestedThrottle, throttleWarning } : {}),
      ...measured,
      health: { ...network, ...consoleHealth },
      passed: violations.length === 0,
      violations,
    };

    if (options.compareBaseline && previous) {
      const delta = (now: number | undefined, before: number | undefined) =>
        now !== undefined && before !== undefined ? now - before : undefined;
      const ttfbDeltaMs = delta(result.timing.ttfbMs, previous.timing.ttfbMs);
      const loadDeltaMs = delta(result.timing.loadMs, previous.timing.loadMs);
      const lcpDeltaMs = delta(result.timing.lcpMs, previous.timing.lcpMs);
      const clsDelta = Math.round((result.timing.cls - previous.timing.cls) * 10000) / 10000;
      const fpsDelta = Math.round((result.animation.fps - previous.animation.fps) * 10) / 10;
      const transferDeltaKB = Math.round(((result.resources.totalTransferBytes - previous.resources.totalTransferBytes) / 1024) * 10) / 10;

      const timingDeltas = [ttfbDeltaMs, loadDeltaMs, lcpDeltaMs];
      const better = timingDeltas.some(d => d !== undefined && d < -50) || fpsDelta > 5 || transferDeltaKB < -20 || clsDelta < -0.02;
      const worse = timingDeltas.some(d => d !== undefined && d > 50) || fpsDelta < -5 || transferDeltaKB > 20 || clsDelta > 0.02;
      const verdict = better && worse ? 'mixed' : better ? 'improved' : worse ? 'regressed' : 'unchanged';
      result.diff = {
        verdict,
        ...(ttfbDeltaMs !== undefined ? { ttfbDeltaMs } : {}),
        ...(loadDeltaMs !== undefined ? { loadDeltaMs } : {}),
        ...(lcpDeltaMs !== undefined ? { lcpDeltaMs } : {}),
        clsDelta,
        fpsDelta,
        transferDeltaKB,
      };
    }

    return result;
  } finally {
    if (cdp) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  }
}
