import type { Page } from 'playwright-core';
import { BrowserError } from './errors.js';
import { publicURL } from './observation.js';

export type ViewportPreset = 'mobile' | 'tablet' | 'desktop';
export type ColorSchemePreset = 'light' | 'dark';

const VIEWPORT_SIZES: Record<ViewportPreset, { width: number; height: number }> = {
  mobile: { width: 375, height: 812 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};

export interface DesignIssue {
  kind: 'horizontal_overflow' | 'text_clipped' | 'element_overlap' | 'low_contrast' | 'small_touch_target' | 'broken_image' | 'tiny_font' | 'sticky_occlusion' | 'reduced_motion_ignored';
  severity: 'error' | 'warning';
  selector: string;
  component?: string;
  message: string;
  styles?: Record<string, string>;
}

export interface DesignAuditSnapshot {
  viewport: { width: number; height: number };
  colorScheme: string;
  passed: boolean;
  score: number;
  summary: {
    errors: number;
    warnings: number;
    horizontalOverflowPx: number;
    byKind: Record<string, number>;
    scannedElements: number;
    totalIssues: number;
    issuesTruncated: boolean;
  };
  issues: DesignIssue[];
}

export interface DesignAuditResult {
  url: string;
  title: string;
  passed: boolean;
  score: number;
  totalErrors: number;
  totalWarnings: number;
  runs: DesignAuditSnapshot[];
}

/**
 * WCAG 2.2 large-scale text: 18pt (24px) regular, or 14pt (~18.67px) bold.
 * 18px regular and 14px bold are ordinary text and still require the 4.5:1 ratio.
 */
export function isLargeScaleText(fontSizePx: number, fontWeight: number): boolean {
  if (fontSizePx >= 24) return true;
  return fontWeight >= 700 && fontSizePx >= 18.667;
}

export interface DesignAuditOptions {
  preset?: 'mobile-one-hand';
  viewports?: readonly ViewportPreset[];
  colorSchemes?: readonly ColorSchemePreset[];
  checkReducedMotion?: boolean;
  maxIssues?: number;
}

async function auditCurrentView(page: Page, colorScheme: string, maxIssues: number): Promise<DesignAuditSnapshot> {
  return page.evaluate(({ scheme, limit }) => {
    const byKind: Record<string, number> = {};
    let errors = 0;
    let warnings = 0;
    let totalIssues = 0;
    const errorSamples: DesignIssue[] = [];
    const warningSamples: DesignIssue[] = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isMobile = vw <= 480;

    const shortSelector = (el: Element): string => {
      if (el.id) return `#${el.id}`;
      const tag = el.tagName.toLowerCase();
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.')
        : '';
      return cls ? `${tag}.${cls}` : tag;
    };

    const reactComponentName = (el: Element): string | undefined => {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (!key) return undefined;
      let fiber = (el as unknown as Record<string, Record<string, unknown>>)[key];
      let hops = 0;
      while (fiber && hops < 12) {
        const type = fiber.type as { displayName?: string; name?: string } | string | undefined;
        if (type && typeof type !== 'string') {
          const name = type.displayName || type.name;
          if (name && !name.startsWith('_')) return name;
        }
        fiber = fiber.return as Record<string, unknown> | undefined;
        hops++;
      }
      return undefined;
    };

    const parseRgba = (color: string): [number, number, number, number] | null => {
      const m = color.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };

    const effectiveBg = (el: Element): [number, number, number] => {
      let cur: Element | null = el;
      while (cur) {
        const bg = parseRgba(window.getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] > 0.1) return [bg[0], bg[1], bg[2]];
        const root = cur.getRootNode();
        cur = cur.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      return scheme === 'dark' ? [18, 18, 18] : [255, 255, 255];
    };

    const relLuminance = (r: number, g: number, b: number) => {
      const ch = [r, g, b].map(v => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
    };

    const contrastRatio = (fg: [number, number, number], bg: [number, number, number]) => {
      const l1 = relLuminance(fg[0], fg[1], fg[2]);
      const l2 = relLuminance(bg[0], bg[1], bg[2]);
      const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
      return (hi + 0.05) / (lo + 0.05);
    };

    const push = (issue: DesignIssue) => {
      totalIssues++;
      byKind[issue.kind] = (byKind[issue.kind] ?? 0) + 1;
      if (issue.severity === 'error') {
        errors++;
        if (errorSamples.length < limit) errorSamples.push(issue);
      } else {
        warnings++;
        if (warningSamples.length < limit) warningSamples.push(issue);
      }
    };

    const docOverflow = Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth));
    const allElements: Element[] = [];
    const collectOpen = (root: Document | ShadowRoot) => {
      for (const el of Array.from(root.querySelectorAll('*'))) {
        allElements.push(el);
        if (el.shadowRoot) collectOpen(el.shadowRoot);
      }
    };
    collectOpen(document);
    const interactiveRoles = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option']);
    const interactiveRects: Array<{ el: Element; sel: string; rect: DOMRect }> = [];

    for (const el of allElements) {
      const tag = el.tagName;
      if (['SCRIPT', 'STYLE', 'META', 'LINK', 'HEAD', 'TITLE', 'NOSCRIPT', 'BR', 'HR', 'SVG', 'PATH'].includes(tag)) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;

      const sel = shortSelector(el);
      const comp = reactComponentName(el);

      // 1. Horizontal overflow culprit
      if (docOverflow > 2 && rect.right > vw + 2 && rect.width > 10) {
        push({
          kind: 'horizontal_overflow',
          severity: 'error',
          selector: sel,
          ...(comp ? { component: comp } : {}),
          message: `Extends ${Math.round(rect.right - vw)}px past viewport right edge (${vw}px).`,
          styles: { display: style.display, width: style.width, overflowX: style.overflowX, position: style.position },
        });
      }

      // 2. Broken images
      if (tag === 'IMG') {
        const img = el as HTMLImageElement;
        if (img.complete && img.naturalWidth === 0) {
          push({
            kind: 'broken_image',
            severity: 'error',
            selector: sel,
            ...(comp ? { component: comp } : {}),
            message: `Image failed to load (naturalWidth=0, src=${(img.getAttribute('src') || '').slice(0, 80)}).`,
          });
        }
      }

      // 3. Text clipping inside overflow:hidden/clip containers
      const directText = Array.from(el.childNodes)
        .filter(n => n.nodeType === Node.TEXT_NODE)
        .map(n => (n.textContent || '').trim())
        .join(' ')
        .trim();

      if (directText.length >= 2) {
        const clipsX = style.overflowX === 'hidden' || style.overflowX === 'clip' || style.overflow === 'hidden' || style.overflow === 'clip';
        const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip' || style.overflow === 'hidden' || style.overflow === 'clip';
        const isLineClamped = style.display === '-webkit-box' && Number.parseInt(style.getPropertyValue('-webkit-line-clamp'), 10) > 0;
        if (clipsX && el.scrollWidth > el.clientWidth + 3 && el.clientWidth > 0) {
          push({
            kind: 'text_clipped',
            severity: 'warning',
            selector: sel,
            ...(comp ? { component: comp } : {}),
            message: `Text clipped horizontally (scrollWidth=${el.scrollWidth}px > clientWidth=${el.clientWidth}px).`,
            styles: { overflow: style.overflow, whiteSpace: style.whiteSpace, width: style.width, fontSize: style.fontSize },
          });
        } else if (clipsY && !isLineClamped && el.scrollHeight > el.clientHeight + 3 && el.clientHeight > 0) {
          push({
            kind: 'text_clipped',
            severity: 'warning',
            selector: sel,
            ...(comp ? { component: comp } : {}),
            message: `Text clipped vertically (scrollHeight=${el.scrollHeight}px > clientHeight=${el.clientHeight}px).`,
            styles: { overflowY: style.overflowY, height: style.height, lineHeight: style.lineHeight, fontSize: style.fontSize },
          });
        }

        // 4. Tiny font check
        const fontSize = Number.parseFloat(style.fontSize || '16');
        if (Number.isFinite(fontSize) && fontSize > 0 && fontSize < 11) {
          push({
            kind: 'tiny_font',
            severity: 'warning',
            selector: sel,
            ...(comp ? { component: comp } : {}),
            message: `Font size ${fontSize}px is below readable floor (11px).`,
            styles: { fontSize: style.fontSize },
          });
        }

        // 5. WCAG AA Contrast check
        const fg = parseRgba(style.color);
        if (fg && fg[3] > 0.5) {
          const bg = effectiveBg(el);
          const ratio = contrastRatio([fg[0], fg[1], fg[2]], bg);
          const fontWeightNum = Number(style.fontWeight);
          const isBold = fontWeightNum >= 700;
          const isLarge = fontSize >= 24 || (isBold && fontSize >= 18.667);
          const threshold = isLarge ? 3.0 : 4.5;
          if (ratio < threshold) {
            push({
              kind: 'low_contrast',
              severity: 'error',
              selector: sel,
              ...(comp ? { component: comp } : {}),
              message: `Contrast ratio ${ratio.toFixed(2)}:1 is below WCAG AA ${threshold}:1.`,
              styles: { color: style.color, backgroundColor: `rgb(${bg.join(',')})`, fontSize: style.fontSize },
            });
          }
        }
      }

      // 6. Interactive controls: touch target & overlap tracking
      const role = (el.getAttribute('role') ?? '').trim().toLowerCase();
      const isInteractive = ['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(tag) || (interactiveRoles.has(role) && el.getAttribute('aria-disabled') !== 'true');
      if (isInteractive) {
        interactiveRects.push({ el, sel, rect });
        if (isMobile && (rect.width < 44 || rect.height < 44)) {
          push({
            kind: 'small_touch_target',
            severity: 'warning',
            selector: sel,
            ...(comp ? { component: comp } : {}),
            message: `Touch target ${Math.round(rect.width)}x${Math.round(rect.height)}px is smaller than 44x44px.`,
            styles: { width: `${Math.round(rect.width)}px`, height: `${Math.round(rect.height)}px`, padding: style.padding },
          });
        }
      }
    }

    // 6b. Sticky/fixed occlusion check (sticky bar covering interactive button/input center)
    const stickyEls = allElements.filter(el => {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      return st.position === "fixed" || st.position === "sticky";
    });
    if (stickyEls.length) {
      for (const item of interactiveRects) {
        if (stickyEls.some(s => s !== item.el && s.contains(item.el))) continue;
        const cx = item.rect.left + item.rect.width / 2;
        const cy = item.rect.top + item.rect.height / 2;
        if (cx < 0 || cy < 0 || cx > vw || cy > vh) continue;
        const topEl = document.elementFromPoint(cx, cy);
        if (topEl && topEl !== item.el && !item.el.contains(topEl)) {
          const occluder = stickyEls.find(s => s !== item.el && !item.el.contains(s) && (s === topEl || s.contains(topEl)));
          if (occluder) {
            push({
              kind: "sticky_occlusion",
              severity: "error",
              selector: item.sel,
              message: `Interactive control is covered by sticky/fixed element ${shortSelector(occluder)} at viewport (${Math.round(cx)}, ${Math.round(cy)}).`,
              styles: { occluder: shortSelector(occluder), position: window.getComputedStyle(occluder).position },
            });
          }
        }
      }
    }

    // 6c. Reduced-motion check when prefers-reduced-motion: reduce is active
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      for (const el of allElements) {
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const animName = st.animationName;
        const durSec = Number.parseFloat(st.animationDuration || "0");
        if (animName && animName !== "none" && st.animationPlayState === "running" && durSec > 0.05) {
          push({
            kind: "reduced_motion_ignored",
            severity: "warning",
            selector: shortSelector(el),
            message: `CSS animation "${animName}" (${st.animationDuration}) still runs under prefers-reduced-motion: reduce.`,
            styles: { animationName: animName, animationDuration: st.animationDuration, animationIterationCount: st.animationIterationCount },
          });
        }
      }
    }

    for (let i = 0; i < interactiveRects.length; i++) {
      for (let j = i + 1; j < interactiveRects.length; j++) {
        const a = interactiveRects[i]!;
        const b = interactiveRects[j]!;
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ix = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const iy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (ix > 4 && iy > 4) {
          push({
            kind: 'element_overlap',
            severity: 'error',
            selector: a.sel,
            message: `Interactive element overlaps with ${b.sel} by ${Math.round(ix)}x${Math.round(iy)}px.`,
          });
        }
      }
    }

    const issues = errorSamples.length >= limit
      ? errorSamples.slice(0, limit)
      : [...errorSamples, ...warningSamples.slice(0, limit - errorSamples.length)];
    const score = Math.max(0, 100 - errors * 15 - warnings * 5);
    return {
      viewport: { width: vw, height: vh },
      colorScheme: scheme,
      passed: errors === 0,
      score,
      summary: {
        errors,
        warnings,
        horizontalOverflowPx: docOverflow,
        byKind,
        scannedElements: allElements.length,
        totalIssues,
        issuesTruncated: totalIssues > issues.length,
      },
      issues,
    };
  }, { scheme: colorScheme, limit: maxIssues });
}

/**
 * Runs a deterministic design/layout audit across current or multiple viewports & color schemes.
 * Restores original viewport and color scheme automatically when matrix checks finish.
 */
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
      // Also check mid-scroll sticky occlusion if the page is scrollable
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
        const extraUnseenSticky = Math.max(
          0,
          (scrolledRun.summary.byKind.sticky_occlusion ?? 0) - (primary.summary.byKind.sticky_occlusion ?? 0) - addedErrors.length,
        );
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
  return {
    url: publicURL(page.url()),
    title: await page.title(),
    passed: totalErrors === 0,
    score,
    totalErrors,
    totalWarnings,
    runs,
  };
}

/**
 * Injects or clears temporary live CSS patches without rebuilding or reloading the page,
 * enabling a 50ms hypothesize -> preview_css -> design_audit verification loop.
 */
export async function applyPreviewCss(
  page: Page,
  request: { action: 'apply' | 'clear'; css?: string; id?: string },
): Promise<{ status: 'applied' | 'cleared'; id: string; activeCount: number }> {
  const id = (request.id?.trim() || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return page.evaluate(({ action, css, patchId }) => {
    const attr = 'data-jev-preview-css';
    if (action === 'clear') {
      if (patchId === 'all') {
        document.querySelectorAll(`style[${attr}]`).forEach(el => el.remove());
      } else {
        document.querySelector(`style[${attr}="${patchId}"]`)?.remove();
      }
      return { status: 'cleared' as const, id: patchId, activeCount: document.querySelectorAll(`style[${attr}]`).length };
    }
    let style = document.querySelector<HTMLStyleElement>(`style[${attr}="${patchId}"]`);
    if (!style) {
      style = document.createElement('style');
      style.setAttribute(attr, patchId);
      document.head.appendChild(style);
    }
    style.textContent = css ?? '';
    return { status: 'applied' as const, id: patchId, activeCount: document.querySelectorAll(`style[${attr}]`).length };
  }, { action: request.action, css: request.css, patchId: id });
}
