import { isInaccessible } from 'dom-accessibility-api';

const NON_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'TITLE', 'LINK']);
const VALUE_HOST_TAGS = new Set(['SELECT', 'DATALIST', 'OPTION', 'OPTGROUP', 'TEXTAREA', 'INPUT']);
const PRE_WHITE_SPACE = new Set(['pre', 'pre-wrap', 'break-spaces']);
const LENGTH_RE = /^(-?(?:\d+\.?\d*|\.\d+))(%|px)?$/i;

export const normalizeText = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();

const valueHost = (el: Element): boolean =>
  VALUE_HOST_TAGS.has(el.tagName) || (el instanceof HTMLElement && el.isContentEditable);

export function parentAcrossShadow(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

/** Membership in captured roots, including descendants inside their open shadow trees. */
export function withinSemanticRoots(el: Element, roots: Element[]): boolean {
  let node: Element | null = el;
  while (node) {
    if (roots.some(root => root === node || root.contains(node))) return true;
    const root = node.getRootNode();
    node = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

export function inert(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.hasAttribute('inert')) return true;
    cur = parentAcrossShadow(cur);
  }
  return false;
}

export function isAriaHidden(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.getAttribute('aria-hidden') === 'true') return true;
    cur = parentAcrossShadow(cur);
  }
  return false;
}

interface ParsedLength {
  value: number;
  unit: '%' | 'px';
}

function parseLength(token: string): ParsedLength | null {
  const match = LENGTH_RE.exec(token.trim());
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value)) return null;
  const unit = match[2]?.toLowerCase();
  if (unit === '%') return { value, unit: '%' };
  if (unit === 'px' || value === 0) return { value, unit: 'px' };
  return null;
}

function resolvePx(len: ParsedLength, basis: number): number {
  return len.unit === '%' ? (len.value / 100) * basis : len.value;
}

function pairCollapses(a: ParsedLength | null, b: ParsedLength | null, basis: number): boolean {
  if (!a || !b) return false;
  if (a.unit === '%' && b.unit === '%' && a.value + b.value >= 100) return true;
  return resolvePx(a, basis) + resolvePx(b, basis) >= basis;
}

function isZeroAreaRectArgs(raw: string, rect: DOMRect): boolean {
  const parts = raw.replace(/\bround\b[\s\S]*$/i, '').trim().split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 4) return false;
  const [top, right, bottom, left] = parts.map(part => (part.toLowerCase() === 'auto' ? null : parseLength(part)));
  if (top && bottom && resolvePx(bottom, rect.height) <= resolvePx(top, rect.height)) return true;
  if (left && right && resolvePx(right, rect.width) <= resolvePx(left, rect.width)) return true;
  return false;
}

function isZeroAreaClip(clip: string, position: string, rect: DOMRect): boolean {
  if (position !== 'absolute' && position !== 'fixed') return false;
  const match = /^rect\(\s*([^)]+)\s*\)$/i.exec(clip.trim());
  return match ? isZeroAreaRectArgs(match[1]!, rect) : false;
}

function isZeroAreaClipPath(clipPath: string, rect: DOMRect): boolean {
  const trimmed = clipPath.trim();
  if (!trimmed || trimmed === 'none') return false;

  const insetMatch = /^inset\(\s*([^)]+)\s*\)/i.exec(trimmed);
  if (insetMatch) {
    const tokens = insetMatch[1]!.replace(/\bround\b[\s\S]*$/i, '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 1 || tokens.length > 4) return false;
    const lengths = tokens.map(parseLength);
    const top = lengths[0]!;
    const right = lengths[1] ?? top;
    const bottom = lengths[2] ?? top;
    const left = lengths[3] ?? right;
    return pairCollapses(top, bottom, rect.height) || pairCollapses(left, right, rect.width);
  }

  const circleMatch = /^circle\(\s*([^)]+)\s*\)/i.exec(trimmed);
  if (circleMatch) {
    const radiusToken = circleMatch[1]!.trim().split(/\s+/)[0] ?? '';
    const radius = parseLength(radiusToken);
    return radius !== null && radius.value <= 0;
  }

  const ellipseMatch = /^ellipse\(\s*([^)]+)\s*\)/i.exec(trimmed);
  if (ellipseMatch) {
    const tokens = ellipseMatch[1]!.replace(/\bat\b[\s\S]*$/i, '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 2) return false;
    const rx = parseLength(tokens[0]!);
    const ry = parseLength(tokens[1]!);
    return (rx !== null && rx.value <= 0) || (ry !== null && ry.value <= 0);
  }

  const polygonMatch = /^polygon\(\s*([^)]+)\s*\)/i.exec(trimmed);
  if (polygonMatch) {
    const rawParts = polygonMatch[1]!.split(',').map(part => part.trim()).filter(Boolean);
    if (rawParts.length > 0 && /^(?:nonzero|evenodd)$/i.test(rawParts[0]!)) rawParts.shift();
    if (rawParts.length < 3) return true;
    const points: [number, number][] = [];
    for (const part of rawParts) {
      const coords = part.split(/\s+/);
      if (coords.length < 2) return false;
      const x = parseLength(coords[0]!);
      const y = parseLength(coords[1]!);
      if (!x || !y) return false;
      points.push([resolvePx(x, rect.width), resolvePx(y, rect.height)]);
    }
    let twiceArea = 0;
    for (let i = 0; i < points.length; i++) {
      const [x1, y1] = points[i]!;
      const [x2, y2] = points[(i + 1) % points.length]!;
      twiceArea += x1 * y2 - x2 * y1;
    }
    return Math.abs(twiceArea) <= 1e-6;
  }

  const xywhMatch = /^xywh\(\s*([^)]+)\s*\)/i.exec(trimmed);
  if (xywhMatch) {
    const tokens = xywhMatch[1]!.replace(/\bround\b[\s\S]*$/i, '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 4) return false;
    const w = parseLength(tokens[2]!);
    const h = parseLength(tokens[3]!);
    return (w !== null && w.value <= 0) || (h !== null && h.value <= 0);
  }

  const rectMatch = /^rect\(\s*([^)]+)\s*\)/i.exec(trimmed);
  if (rectMatch) return isZeroAreaRectArgs(rectMatch[1]!, rect);

  const pathMatch = /^path\(\s*(?:(?:nonzero|evenodd)\s*,\s*)?(["'])(.*?)\1\s*\)/i.exec(trimmed);
  if (pathMatch) return pathMatch[2]!.trim().length === 0;

  return false;
}

export function isVisuallyHiddenBox(el: Element, style: CSSStyleDeclaration): boolean {
  if (style.display === 'none') return true;
  const opacity = Number.parseFloat(style.opacity);
  if (Number.isFinite(opacity) && opacity <= 0) return true;
  if (style.display === 'contents') return false;

  const rect = el.getBoundingClientRect();
  if (style.display !== 'inline') {
    const clipX = style.overflowX === 'hidden' || style.overflowX === 'clip' || style.overflow === 'hidden' || style.overflow === 'clip';
    const clipY = style.overflowY === 'hidden' || style.overflowY === 'clip' || style.overflow === 'hidden' || style.overflow === 'clip';
    if ((rect.width <= 0 && clipX) || (rect.height <= 0 && clipY)) return true;
  }

  const clipPath = style.clipPath && style.clipPath !== 'none' ? style.clipPath : style.getPropertyValue('-webkit-clip-path');
  if (isZeroAreaClipPath(clipPath, rect)) return true;
  if (isZeroAreaClip(style.clip, style.position, rect)) return true;
  return false;
}

function isVisuallyHiddenTree(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (isVisuallyHiddenBox(cur, getComputedStyle(cur))) return true;
    cur = parentAcrossShadow(cur);
  }
  return false;
}

export function isVisuallyHidden(el: Element): boolean {
  const style = getComputedStyle(el);
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
  return isVisuallyHiddenTree(el);
}

export function visible(el: Element): boolean {
  return !inert(el) && !isInaccessible(el) && el.getClientRects().length > 0 && !isVisuallyHidden(el);
}

export function hiddenCheckableLabels(el: Element): HTMLLabelElement[] {
  if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return [];
  if (inert(el) || isInaccessible(el) || el.getClientRects().length === 0) return [];
  if (visible(el)) return [];
  const parent = parentAcrossShadow(el);
  if (parent && isVisuallyHidden(parent)) return [];
  if (!el.labels) return [];
  return Array.from(el.labels).filter(label =>
    label instanceof HTMLLabelElement && label.control === el && visible(label) && getComputedStyle(label).pointerEvents !== 'none',
  );
}

function isLabeledHiddenCheckable(el: Element): boolean {
  return hiddenCheckableLabels(el).length > 0;
}

export function controlVisible(el: Element): boolean {
  return visible(el) || isLabeledHiddenCheckable(el);
}

function walkVisibleText(el: Element, style: CSSStyleDeclaration, excludeValueHosts: boolean): string {
  const ownTextVisible = style.visibility !== 'hidden' && style.visibility !== 'collapse';
  const preserveWs = PRE_WHITE_SPACE.has(style.whiteSpace);
  const parts: string[] = [];

  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!ownTextVisible) continue;
      const raw = node.textContent ?? '';
      parts.push(preserveWs ? raw : raw.replace(/\s+/g, ' '));
      continue;
    }
    if (!(node instanceof Element)) continue;
    if (node.tagName === 'BR') {
      if (ownTextVisible) parts.push(preserveWs ? '\n' : ' ');
      continue;
    }
    if (NON_TEXT_TAGS.has(node.tagName)) continue;
    if (excludeValueHosts && valueHost(node)) continue;
    if (node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') continue;
    const childStyle = getComputedStyle(node);
    if (isVisuallyHiddenBox(node, childStyle)) continue;
    const text = walkVisibleText(node, childStyle, excludeValueHosts);
    if (!text) continue;
    const isInline = childStyle.display.startsWith('inline') || childStyle.display === 'contents';
    parts.push(isInline ? text : ` ${text} `);
  }
  return parts.join('');
}

export function visibleText(el: Element | null | undefined, options?: { excludeValueHosts?: boolean }): string {
  if (!el || NON_TEXT_TAGS.has(el.tagName)) return '';
  const excludeValueHosts = options?.excludeValueHosts === true;
  if (excludeValueHosts && valueHost(el)) return '';
  if (inert(el) || isAriaHidden(el) || isVisuallyHiddenTree(el)) return '';
  const style = getComputedStyle(el);
  const raw = walkVisibleText(el, style, excludeValueHosts);
  return PRE_WHITE_SPACE.has(style.whiteSpace) ? raw : normalizeText(raw);
}
