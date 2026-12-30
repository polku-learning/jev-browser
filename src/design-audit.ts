import type { Page } from 'playwright-core';
import { BrowserError } from './errors.js';
import { publicURL } from './observation.js';
import { applyPreviewCss } from './preview-css.js';

export { applyPreviewCss };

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
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
      return cls ? `${tag}.${cls}` : tag;
    };

    const reactComponentName = (el: Element): string | undefined => {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (!key) return undefined;
      let fiber = (el as unknown as Record<string, Record<string, unknown>>)[key];
      for (let hops = 0; fiber && hops < 12; hops++) {
        const type = fiber.type as { displayName?: string; name?: string } | string | undefined;
        if (type && typeof type !== 'string') {
          const name = type.displayName || type.name;
          if (name && !name.startsWith('_')) return name;
        }
        fiber = fiber.return as Record<string, unknown> | undefined;
      }
      return undefined;
    };

    const parseRgba = (color: string): [number, number, number, number] | null => {
      const rgb = color.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+%?))?\s*\)$/i);
      const srgb = color.match(/^color\(srgb\s+([^\s/]+)\s+([^\s/]+)\s+([^\s/]+)(?:\s*\/\s*([^\s/]+))?\s*\)$/i);
      const m = rgb ?? srgb;
      if (!m) return null;
      const scale = rgb ? 1 : 255;
      const r = Number(m[1]) * scale, g = Number(m[2]) * scale, b = Number(m[3]) * scale;
      const rawAlpha = m[4];
      const alpha = rawAlpha === undefined ? 1 : rawAlpha.endsWith('%') ? Number.parseFloat(rawAlpha) / 100 : Number(rawAlpha);
      // Only in-gamut solid sRGB is comparable by the existing luminance calculation.
      if (![r, g, b].every(value => Number.isFinite(value) && value >= 0 && value <= 255) || !Number.isFinite(alpha)) return null;
      return [r, g, b, Math.max(0, Math.min(1, alpha))];
    };

    const blendOver = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => {
      const a = Math.max(0, Math.min(1, fg[3]));
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
    };

    const resolveEffectiveBg = (el: Element): [number, number, number] | null => {
      const layers: Array<[number, number, number, number]> = [];
      let cur: Element | null = el;
      let base: [number, number, number] | null = null;
      while (cur) {
        const st = window.getComputedStyle(cur);
        if (st.backgroundImage && st.backgroundImage !== 'none') return null;
        const bg = parseRgba(st.backgroundColor);
        if (!bg) return null;
        if (bg[3] > 0) {
          if (bg[3] >= 0.999) { base = [bg[0], bg[1], bg[2]]; break; }
          layers.push(bg);
        }
        const root = cur.getRootNode();
        cur = cur.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      let acc: [number, number, number] = base ?? (scheme === 'dark' ? [18, 18, 18] : [255, 255, 255]);
      for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i]!, acc);
      return acc;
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

    const skipTags = new Set(['SCRIPT', 'STYLE', 'META', 'LINK', 'HEAD', 'TITLE', 'NOSCRIPT', 'BR', 'HR', 'SVG', 'PATH']);
    const directTextOf = (node: Element): string => Array.from(node.childNodes)
      .filter(n => n.nodeType === Node.TEXT_NODE)
      .map(n => (n.textContent || '').trim())
      .join(' ')
      .trim();
    const isMeaningfulText = (text: string): boolean => text.length >= 2 ? /\S/.test(text) : /[\p{L}\p{N}]/u.test(text);

    const clipFlags = (node: Element, st: CSSStyleDeclaration) => {
      const clipsX = st.overflowX === 'hidden' || st.overflowX === 'clip' || st.overflow === 'hidden' || st.overflow === 'clip';
      const clipsY = st.overflowY === 'hidden' || st.overflowY === 'clip' || st.overflow === 'hidden' || st.overflow === 'clip';
      const isLineClamped = Number.parseInt(st.getPropertyValue('-webkit-line-clamp') || st.getPropertyValue('line-clamp'), 10) > 0;
      return {
        isLineClamped,
        xClipped: clipsX && !isLineClamped && node.scrollWidth > node.clientWidth + 3 && node.clientWidth > 0,
        yClipped: clipsY && !isLineClamped && node.scrollHeight > node.clientHeight + 3 && node.clientHeight > 0,
      };
    };

    const clippedTextAxes = (container: Element, flags: ReturnType<typeof clipFlags>) => {
      const bounds = container.getBoundingClientRect();
      const scaleX = container instanceof HTMLElement && container.offsetWidth > 0 ? bounds.width / container.offsetWidth : 1;
      const scaleY = container instanceof HTMLElement && container.offsetHeight > 0 ? bounds.height / container.offsetHeight : 1;
      const left = bounds.left + container.clientLeft * scaleX;
      const top = bounds.top + container.clientTop * scaleY;
      const right = left + container.clientWidth * scaleX;
      const bottom = top + container.clientHeight * scaleY;
      const clipped = { x: false, y: false };
      const stack: Element[] = [container];
      const range = document.createRange();
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (skipTags.has(cur.tagName)) continue;
        const st = window.getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
        if (cur !== container) {
          // Nested clipping belongs to its own box; display:contents has no box of its own.
          const nested = clipFlags(cur, st);
          if (nested.xClipped || nested.yClipped || nested.isLineClamped) continue;
        }
        for (const child of Array.from(cur.childNodes)) {
          if (child.nodeType === Node.ELEMENT_NODE) stack.push(child as Element);
          else if (child.nodeType === Node.TEXT_NODE && isMeaningfulText((child.textContent ?? '').trim())) {
            range.selectNodeContents(child);
            for (const rect of Array.from(range.getClientRects())) {
              if (rect.width < 1 || rect.height < 1) continue;
              clipped.x ||= flags.xClipped && (rect.right > right + 3 || rect.left < left - 3);
              clipped.y ||= flags.yClipped && (rect.bottom > bottom + 3 || rect.top < top - 3);
            }
          }
        }
        if ((!flags.xClipped || clipped.x) && (!flags.yClipped || clipped.y)) break;
      }
      return clipped;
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
      if (skipTags.has(tag)) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;

      const sel = shortSelector(el);
      const comp = reactComponentName(el);
      const meta = comp ? { selector: sel, component: comp } : { selector: sel };

      if (docOverflow > 2 && rect.right > vw + 2 && rect.width > 10) {
        push({
          kind: 'horizontal_overflow', severity: 'error', ...meta,
          message: `Extends ${Math.round(rect.right - vw)}px past viewport right edge (${vw}px).`,
          styles: { display: style.display, width: style.width, overflowX: style.overflowX, position: style.position },
        });
      }

      if (tag === 'IMG') {
        const img = el as HTMLImageElement;
        if (img.complete && img.naturalWidth === 0) {
          push({
            kind: 'broken_image', severity: 'error', ...meta,
            message: `Image failed to load (naturalWidth=0, src=${(img.getAttribute('src') || '').slice(0, 80)}).`,
          });
        }
      }

      const flags = clipFlags(el, style);
      if (flags.xClipped || flags.yClipped) {
        const clipped = clippedTextAxes(el, flags);
        if (clipped.x) {
          push({
            kind: 'text_clipped', severity: 'warning', ...meta,
            message: `Text clipped horizontally (scrollWidth=${el.scrollWidth}px > clientWidth=${el.clientWidth}px).`,
            styles: { overflow: style.overflow, whiteSpace: style.whiteSpace, width: style.width, fontSize: style.fontSize },
          });
        } else if (clipped.y) {
          push({
            kind: 'text_clipped', severity: 'warning', ...meta,
            message: `Text clipped vertically (scrollHeight=${el.scrollHeight}px > clientHeight=${el.clientHeight}px).`,
            styles: { overflowY: style.overflowY, height: style.height, lineHeight: style.lineHeight, fontSize: style.fontSize },
          });
        }
      }

      if (isMeaningfulText(directTextOf(el))) {
        const fontSize = Number.parseFloat(style.fontSize || '16');
        if (Number.isFinite(fontSize) && fontSize > 0 && fontSize < 11) {
          push({
            kind: 'tiny_font', severity: 'warning', ...meta,
            message: `Font size ${fontSize}px is below readable floor (11px).`,
            styles: { fontSize: style.fontSize },
          });
        }
        const fgRaw = parseRgba(style.color);
        if (fgRaw && fgRaw[3] > 0) {
          const bg = resolveEffectiveBg(el);
          if (bg !== null) {
            const fg: [number, number, number] = fgRaw[3] < 0.999 ? blendOver(fgRaw, bg) : [fgRaw[0], fgRaw[1], fgRaw[2]];
            const ratio = contrastRatio(fg, bg);
            const isLarge = fontSize >= 24 || (Number(style.fontWeight) >= 700 && fontSize >= 18.667);
            const threshold = isLarge ? 3.0 : 4.5;
            if (ratio < threshold) {
              push({
                kind: 'low_contrast', severity: 'error', ...meta,
                message: `Contrast ratio ${ratio.toFixed(2)}:1 is below WCAG AA ${threshold}:1.`,
                styles: { color: style.color, backgroundColor: `rgb(${bg.map(v => Math.round(v)).join(',')})`, fontSize: style.fontSize },
              });
            }
          }
        }
      }

      const role = (el.getAttribute('role') ?? '').trim().toLowerCase();
      const isInteractive = ['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(tag) || (interactiveRoles.has(role) && el.getAttribute('aria-disabled') !== 'true');
      if (isInteractive) {
        interactiveRects.push({ el, sel, rect });
        if (isMobile && (rect.width < 44 || rect.height < 44)) {
          push({
            kind: 'small_touch_target', severity: 'warning', ...meta,
            message: `Touch target ${Math.round(rect.width)}x${Math.round(rect.height)}px is smaller than 44x44px.`,
            styles: { width: `${Math.round(rect.width)}px`, height: `${Math.round(rect.height)}px`, padding: style.padding },
          });
        }
      }
    }

    const stickyEls = allElements.filter(el => {
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0 && (st.position === 'fixed' || st.position === 'sticky');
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
              kind: 'sticky_occlusion', severity: 'error', selector: item.sel,
              message: `Interactive control is covered by sticky/fixed element ${shortSelector(occluder)} at viewport (${Math.round(cx)}, ${Math.round(cy)}).`,
              styles: { occluder: shortSelector(occluder), position: window.getComputedStyle(occluder).position },
            });
          }
        }
      }
    }

    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      for (const el of allElements) {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const animName = st.animationName;
        const durSec = Number.parseFloat(st.animationDuration || '0');
        if (animName && animName !== 'none' && st.animationPlayState === 'running' && durSec > 0.05) {
          push({
            kind: 'reduced_motion_ignored', severity: 'warning', selector: shortSelector(el),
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
            kind: 'element_overlap', severity: 'error', selector: a.sel,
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
      viewport: { width: vw, height: vh }, colorScheme: scheme, passed: errors === 0, score,
      summary: { errors, warnings, horizontalOverflowPx: docOverflow, byKind, scannedElements: allElements.length, totalIssues, issuesTruncated: totalIssues > issues.length },
      issues,
    };
  }, { scheme: colorScheme, limit: maxIssues });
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
