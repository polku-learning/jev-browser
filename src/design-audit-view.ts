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

export function evaluateDesignAudit({ scheme, limit }: { scheme: string; limit: number }): DesignAuditSnapshot {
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
    if (![r, g, b].every(value => Number.isFinite(value) && value >= 0 && value <= 255) || !Number.isFinite(alpha)) return null;
    return [r, g, b, Math.max(0, Math.min(1, alpha))];
  };

  const over = (src: [number, number, number, number], dst: [number, number, number, number]): [number, number, number, number] => {
    const sa = Math.max(0, Math.min(1, src[3]));
    const da = Math.max(0, Math.min(1, dst[3]));
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return [0, 0, 0, 0];
    return [
      (src[0] * sa + dst[0] * da * (1 - sa)) / outA,
      (src[1] * sa + dst[1] * da * (1 - sa)) / outA,
      (src[2] * sa + dst[2] * da * (1 - sa)) / outA,
      outA,
    ];
  };

  const composedParent = (el: Element): Element | null => {
    const root = el.getRootNode();
    return el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  };

  const resolveCompositedText = (el: Element, fgRaw: [number, number, number, number]): { fg: [number, number, number]; bg: [number, number, number] } | null => {
    let bgBuf: [number, number, number, number] = [0, 0, 0, 0];
    let fgBuf: [number, number, number, number] = fgRaw;
    let cur: Element | null = el;
    while (cur) {
      const st = window.getComputedStyle(cur);
      let bg: [number, number, number, number] = [0, 0, 0, 0];
      // Non-normal blend groups can depend on the backdrop even with fully opaque paint.
      if (st.display !== 'contents' && st.mixBlendMode && st.mixBlendMode !== 'normal') return null;
      // An opaque pair hides this backing layer, but still participates in ancestor group opacity below.
      if (st.display !== 'contents' && (bgBuf[3] < 1 || fgBuf[3] < 1)) {
        if (st.backgroundImage && st.backgroundImage !== 'none') return null;
        const parsed = parseRgba(st.backgroundColor);
        if (!parsed) return null;
        bg = parsed;
      }
      const opacityRaw = Number(st.opacity);
      const opacity = Number.isFinite(opacityRaw) ? Math.max(0, Math.min(1, opacityRaw)) : 1;
      if (cur === el) {
        bgBuf = bg;
        fgBuf = over(fgRaw, bg);
      } else {
        bgBuf = over(bgBuf, bg);
        fgBuf = over(fgBuf, bg);
      }
      bgBuf = [bgBuf[0], bgBuf[1], bgBuf[2], bgBuf[3] * opacity];
      fgBuf = [fgBuf[0], fgBuf[1], fgBuf[2], fgBuf[3] * opacity];
      cur = composedParent(cur);
    }
    const base: [number, number, number, number] = scheme === 'dark' ? [18, 18, 18, 1] : [255, 255, 255, 1];
    const bgFinal = over(bgBuf, base);
    const fgFinal = over(fgBuf, base);
    return {
      fg: [fgFinal[0], fgFinal[1], fgFinal[2]],
      bg: [bgFinal[0], bgFinal[1], bgFinal[2]],
    };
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
  const isMeaningfulText = (text: string): boolean => text.length >= 2 ? /\S/.test(text) : /[\p{L}\p{N}]/u.test(text);

  const composedChildren = (el: Element): Node[] => {
    if (el instanceof HTMLSlotElement) {
      const assigned = el.assignedNodes({ flatten: true });
      if (assigned.length > 0) return assigned;
    }
    return Array.from((el.shadowRoot ?? el).childNodes);
  };

  type ClipBox = {
    el: Element;
    left: number;
    top: number;
    right: number;
    bottom: number;
    clipX: boolean;
    clipY: boolean;
    warnX: boolean;
    warnY: boolean;
    probeX: boolean;
    probeY: boolean;
  };
  const clipsText = (overflow: string) => overflow === 'hidden' || overflow === 'clip';
  const clipBoxOf = (el: Element, st: CSSStyleDeclaration): ClipBox | null => {
    const x = clipsText(st.overflowX) || st.overflowX === 'auto' || st.overflowX === 'scroll';
    const y = clipsText(st.overflowY) || st.overflowY === 'auto' || st.overflowY === 'scroll';
    const clipX = x && el.clientWidth > 0, clipY = y && el.clientHeight > 0;
    if ((!clipX && !clipY) || st.display === 'contents') return null;
    const bounds = el.getBoundingClientRect();
    const scaleX = el instanceof HTMLElement && el.offsetWidth > 0 ? bounds.width / el.offsetWidth : 1;
    const scaleY = el instanceof HTMLElement && el.offsetHeight > 0 ? bounds.height / el.offsetHeight : 1;
    let left = bounds.left + el.clientLeft * scaleX, top = bounds.top + el.clientTop * scaleY;
    let right = left + el.clientWidth * scaleX, bottom = top + el.clientHeight * scaleY;
    if (st.overflowX === 'clip' && st.overflowY === 'clip') {
      const parts = st.getPropertyValue('overflow-clip-margin').trim().split(/\s+/);
      const border = parts.includes('border-box'), content = parts.includes('content-box');
      const margin = Number.parseFloat(parts.find(part => part.endsWith('px')) ?? '0');
      const outset = Number.isFinite(margin) && margin >= 0 ? margin : 0;
      const padding = (value: string) => Number.parseFloat(value) || 0;
      left = (border ? bounds.left : left + (content ? padding(st.paddingLeft) * scaleX : 0)) - outset * scaleX;
      right = (border ? bounds.right : right - (content ? padding(st.paddingRight) * scaleX : 0)) + outset * scaleX;
      top = (border ? bounds.top : top + (content ? padding(st.paddingTop) * scaleY : 0)) - outset * scaleY;
      bottom = (border ? bounds.bottom : bottom - (content ? padding(st.paddingBottom) * scaleY : 0)) + outset * scaleY;
    }
    const clamped = Number.parseInt(st.getPropertyValue('-webkit-line-clamp') || st.getPropertyValue('line-clamp'), 10) > 0;
    const mixedX = st.overflowX === 'clip' && st.overflowY === 'visible';
    const mixedY = st.overflowY === 'clip' && st.overflowX === 'visible';
    const mixed = mixedX || mixedY;
    return {
      el, left, top, right, bottom, clipX, clipY,
      warnX: !mixed && clipX && clipsText(st.overflowX) && !clamped,
      warnY: !mixed && clipY && clipsText(st.overflowY) && !clamped,
      probeX: mixedX && clipX && clipsText(st.overflowX) && !clamped,
      probeY: mixedY && clipY && clipsText(st.overflowY) && !clamped,
    };
  };

  const isComposedAncestor = (ancestor: Element, el: Element) => {
    for (let cur: Element | null = el; cur; cur = composedParent(cur)) {
      if (cur === ancestor) return true;
    }
    return false;
  };

  const mixedOverflowObserved = (el: Element, x: number, y: number): boolean => {
    const hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    if (isComposedAncestor(el, hit)) return false;
    return isComposedAncestor(hit, el);
  };

  const observeText = () => {
    const rendered = new Set<Element>();
    const clipped = new Map<Element, { x: boolean; y: boolean }>();
    const stack: Array<{ el: Element; ancestors: readonly ClipBox[] }> = [{ el: document.documentElement, ancestors: [] }];
    const range = document.createRange();
    while (stack.length > 0) {
      const { el, ancestors } = stack.pop()!;
      if (skipTags.has(el.tagName)) continue;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || Number(st.opacity) === 0) continue;

      const positioned = st.display !== 'contents' && (st.position === 'absolute' || st.position === 'fixed');
      const containingBlock = positioned && el instanceof HTMLElement ? el.offsetParent : null;
      const inherited = positioned
        ? ancestors.filter(clip => containingBlock !== null && isComposedAncestor(clip.el, containingBlock))
        : ancestors;
      const box = clipBoxOf(el, st);
      const clips = box ? [box, ...inherited] : inherited;
      const children = composedChildren(el);
      for (const child of children) {
        if (child.nodeType === Node.ELEMENT_NODE) stack.push({ el: child as Element, ancestors: clips });
      }
      if (st.visibility !== 'visible') continue;
      const texts = children.filter(child => child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim() !== '');
      if (!isMeaningfulText(texts.map(child => child.textContent ?? '').join(' ').trim())) continue;
      for (const child of texts) {
        range.selectNodeContents(child);
        for (const rect of Array.from(range.getClientRects())) {
          if (rect.width < 1 || rect.height < 1) continue;
          rendered.add(el);
          let { left, right, top, bottom } = rect;
          for (const clip of clips) {
            let x = clip.warnX && (left < clip.left - 3 || right > clip.right + 3);
            let y = clip.warnY && (top < clip.top - 3 || bottom > clip.bottom + 3);
            if (!x && clip.probeX && st.pointerEvents !== 'none' && (left < clip.left - 3 || right > clip.right + 3)) {
              const px = left < clip.left - 3
                ? left + Math.min(2, (clip.left - left) / 2)
                : right - Math.min(2, (right - clip.right) / 2);
              x = mixedOverflowObserved(el, px, (top + bottom) / 2);
            }
            if (!y && clip.probeY && st.pointerEvents !== 'none' && (top < clip.top - 3 || bottom > clip.bottom + 3)) {
              const py = top < clip.top - 3
                ? top + Math.min(2, (clip.top - top) / 2)
                : bottom - Math.min(2, (bottom - clip.bottom) / 2);
              y = mixedOverflowObserved(el, (left + right) / 2, py);
            }
            if (x || y) {
              const prev = clipped.get(clip.el);
              clipped.set(clip.el, { x: x || Boolean(prev?.x), y: y || Boolean(prev?.y) });
            }
            if (clip.clipX) { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
            if (clip.clipY) { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
            if (right <= left || bottom <= top) break;
          }
        }
      }
    }
    return { rendered, clipped };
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
  const text = observeText();
  const interactiveRoles = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option']);
  const interactiveRects: Array<{ el: Element; sel: string; rect: DOMRect }> = [];

  const isInertHidden = (el: Element): boolean => {
    let inert = false;
    for (let cur: Element | null = el; cur; cur = composedParent(cur)) {
      const st = window.getComputedStyle(cur);
      if (cur.hasAttribute('inert')) inert = true;
      if (inert && Number(st.opacity) === 0) return true;
    }
    return false;
  };
  for (const el of allElements) {
    const tag = el.tagName;
    if (skipTags.has(tag)) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0 || isInertHidden(el)) continue;
    const rect = el.getBoundingClientRect();
    const hasBox = rect.width >= 1 && rect.height >= 1;
    if (!hasBox && !text.rendered.has(el)) continue;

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

    const clipped = text.clipped.get(el);
    if (clipped?.x) {
      push({
        kind: 'text_clipped', severity: 'warning', ...meta,
        message: 'Text clipped horizontally (rendered text extends beyond the clipping box).',
        styles: { overflow: style.overflow, whiteSpace: style.whiteSpace, width: style.width, fontSize: style.fontSize },
      });
    } else if (clipped?.y) {
      push({
        kind: 'text_clipped', severity: 'warning', ...meta,
        message: 'Text clipped vertically (rendered text extends beyond the clipping box).',
        styles: { overflowY: style.overflowY, height: style.height, lineHeight: style.lineHeight, fontSize: style.fontSize },
      });
    }

    if (text.rendered.has(el)) {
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
        const colors = resolveCompositedText(el, fgRaw);
        if (colors !== null) {
          const { fg, bg } = colors;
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
    if (isInteractive && hasBox) {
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
  const hitChain = (x: number, y: number): Element[] => {
    const chain: Element[] = [];
    let root: Document | ShadowRoot = document;
    for (let hops = 0; hops < 16; hops++) {
      const hit: Element | null = root.elementFromPoint(x, y);
      if (!hit) break;
      chain.push(hit);
      if (hit.shadowRoot) root = hit.shadowRoot;
      else break;
    }
    return chain;
  };
  if (stickyEls.length) {
    for (const item of interactiveRects) {
      if (stickyEls.some(s => s !== item.el && (s.contains(item.el) || isComposedAncestor(s, item.el)))) continue;
      const cx = item.rect.left + item.rect.width / 2;
      const cy = item.rect.top + item.rect.height / 2;
      if (cx < 0 || cy < 0 || cx > vw || cy > vh) continue;
      const chain = hitChain(cx, cy);
      if (chain.length && chain.some(hit => hit !== item.el && !isComposedAncestor(item.el, hit))) {
        const occluder = stickyEls.find(s => s !== item.el && !isComposedAncestor(item.el, s) && chain.some(hit => hit === s || isComposedAncestor(s, hit)));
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
      const names = st.animationName.split(',').map(v => v.trim());
      const durations = st.animationDuration.split(',').map(v => Number.parseFloat(v.trim()));
      const states = st.animationPlayState.split(',').map(v => v.trim());
      const running = names.some((name, i) => {
        if (!name || name === 'none') return false;
        const duration = durations[i % durations.length] ?? 0;
        const state = states[i % states.length];
        return state === 'running' && duration > 0.05;
      });
      if (running) {
        push({
          kind: 'reduced_motion_ignored', severity: 'warning', selector: shortSelector(el),
          message: `CSS animation "${st.animationName}" (${st.animationDuration}) still runs under prefers-reduced-motion: reduce.`,
          styles: { animationName: st.animationName, animationDuration: st.animationDuration, animationIterationCount: st.animationIterationCount },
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
}
