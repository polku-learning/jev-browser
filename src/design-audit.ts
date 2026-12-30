import type { Page } from 'playwright-core';
import { BrowserError } from './errors.js';
import { publicURL } from './observation.js';
import { applyPreviewCss } from './preview-css.js';
import { evaluateDesignAudit } from './design-audit-view.js';
import type { DesignAuditSnapshot, DesignIssue } from './design-audit-view.js';

export type { DesignIssue, DesignAuditSnapshot } from './design-audit-view.js';

export { applyPreviewCss };

export type ViewportPreset = 'mobile' | 'tablet' | 'desktop';
export type ColorSchemePreset = 'light' | 'dark';

const VIEWPORT_SIZES: Record<ViewportPreset, { width: number; height: number }> = {
  mobile: { width: 375, height: 812 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};

export interface DesignAuditResult {
  url: string;
  title: string;
  passed: boolean;
  score: number;
  totalErrors: number;
  totalWarnings: number;
  runs: DesignAuditSnapshot[];
}

export function isLargeScaleText(fontSizePx: number, fontWeight: number): boolean {
  return fontSizePx >= 24 || (fontWeight >= 700 && fontSizePx >= 18.667);
}

export interface DesignAuditOptions {
  preset?: 'mobile-one-hand';
  viewports?: readonly ViewportPreset[];
  colorSchemes?: readonly ColorSchemePreset[];
  checkReducedMotion?: boolean;
  maxIssues?: number;
}

async function auditCurrentView(page: Page, colorScheme: string, maxIssues: number): Promise<DesignAuditSnapshot> {
  return page.evaluate(evaluateDesignAudit, { scheme: colorScheme, limit: maxIssues });
}

export async function runDesignAudit(page: Page, options: DesignAuditOptions = {}): Promise<DesignAuditResult> {
  const maxIssues = Math.min(Math.max(options.maxIssues ?? 30, 1), 100);
  const viewports = options.viewports?.length ? [...options.viewports] : undefined;
  const colorSchemes = options.colorSchemes?.length ? [...options.colorSchemes] : undefined;
  const runs: DesignAuditSnapshot[] = [];

  const willMutateViewport = options.preset === 'mobile-one-hand' || Boolean(viewports?.length);
  if (willMutateViewport && page.viewportSize() === null) {
    throw new BrowserError('INVALID_ARGUMENT', 'Cannot mutate viewport for design audit on a page with viewport=null because Playwright cannot restore viewport=null.');
  }

  if (options.preset === 'mobile-one-hand') {
    const origViewport = page.viewportSize();
    const origScrollY = await page.evaluate(() => window.scrollY).catch(() => 0);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const scheme = await page.evaluate(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      runs.push(await auditCurrentView(page, scheme, maxIssues));
      const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
      if (maxScroll > 120) {
        await page.evaluate(y => window.scrollTo(0, y), Math.min(240, maxScroll));
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const scrolledRun = await auditCurrentView(page, scheme, maxIssues);
        const primary = runs[0]!;
        const seen = new Set(primary.issues.map(i => `${i.kind}:${i.selector}`));
        const addedErrors: DesignIssue[] = [];
        for (const issue of scrolledRun.issues) {
          if (issue.kind === 'sticky_occlusion' && !seen.has(`${issue.kind}:${issue.selector}`)) {
            seen.add(`${issue.kind}:${issue.selector}`);
            addedErrors.push(issue);
          }
        }
        const extraUnseenSticky = Math.max(0, (scrolledRun.summary.byKind.sticky_occlusion ?? 0) - (primary.summary.byKind.sticky_occlusion ?? 0) - addedErrors.length);
        const totalAdded = addedErrors.length + extraUnseenSticky;
        if (totalAdded > 0) {
          primary.summary.errors += totalAdded;
          primary.summary.totalIssues += totalAdded;
          primary.summary.byKind.sticky_occlusion = (primary.summary.byKind.sticky_occlusion ?? 0) + totalAdded;
          primary.passed = false;
          primary.score = Math.max(0, 100 - primary.summary.errors * 15 - primary.summary.warnings * 5);
          const mergedErrors = [...primary.issues.filter(i => i.severity === 'error'), ...addedErrors];
          const existingWarnings = primary.issues.filter(i => i.severity !== 'error');
          primary.issues = mergedErrors.length >= maxIssues
            ? mergedErrors.slice(0, maxIssues)
            : [...mergedErrors, ...existingWarnings.slice(0, maxIssues - mergedErrors.length)];
          primary.summary.issuesTruncated = primary.summary.totalIssues > primary.issues.length;
        }
      }
    } finally {
      await page.evaluate(y => window.scrollTo(0, y), origScrollY).catch(() => undefined);
      if (origViewport) await page.setViewportSize(origViewport).catch(() => undefined);
      await page.emulateMedia({ reducedMotion: null }).catch(() => undefined);
    }
  } else if (!viewports && !colorSchemes) {
    if (options.checkReducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
      const scheme = await page.evaluate(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      runs.push(await auditCurrentView(page, scheme, maxIssues));
    } finally {
      if (options.checkReducedMotion) await page.emulateMedia({ reducedMotion: null }).catch(() => undefined);
    }
  } else {
    const origViewport = page.viewportSize();
    const vpList = viewports ?? [undefined];
    const csList = colorSchemes ?? [undefined];
    try {
      if (options.checkReducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const vp of vpList) {
        if (vp) await page.setViewportSize(VIEWPORT_SIZES[vp]);
        for (const cs of csList) {
          if (cs) await page.emulateMedia({ colorScheme: cs, ...(options.checkReducedMotion ? { reducedMotion: 'reduce' } : {}) });
          await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
          const activeScheme = cs ?? (await page.evaluate(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
          runs.push(await auditCurrentView(page, activeScheme, maxIssues));
        }
      }
    } finally {
      if (origViewport) await page.setViewportSize(origViewport).catch(() => undefined);
      if (colorSchemes || options.checkReducedMotion) {
        await page.emulateMedia({ ...(colorSchemes ? { colorScheme: null } : {}), ...(options.checkReducedMotion ? { reducedMotion: null } : {}) }).catch(() => undefined);
      }
    }
  }

  const totalErrors = runs.reduce((s, r) => s + r.summary.errors, 0);
  const totalWarnings = runs.reduce((s, r) => s + r.summary.warnings, 0);
  const score = runs.length ? Math.round(runs.reduce((s, r) => s + r.score, 0) / runs.length) : 100;
  return { url: publicURL(page.url()), title: await page.title(), passed: totalErrors === 0, score, totalErrors, totalWarnings, runs };
}
