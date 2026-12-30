// Pure browser composed-tree inspection helpers bundled into JevDOM. Zero Node APIs.
import {
  inert,
  isAriaHidden,
  isVisuallyHidden,
  isVisuallyHiddenBox,
  normalizeText,
  parentAcrossShadow,
} from './dom-visibility.js';

const NON_CONTENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME']);
const READ_SKIP_TAGS = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE', ...NON_CONTENT_TAGS]);
const AUXILIARY_LANDMARK_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary']);
const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'TR', 'SECTION', 'ARTICLE', 'BR']);
const HEADING_TAG_RE = /^H[1-6]$/;
const TOP_HEADING_TAG_RE = /^H[1-3]$/;

export interface FrameContentResult {
  title: string;
  headings: string[];
  text: string;
}

export interface FrameActiveElement {
  tag: string;
  id: string;
  role: string;
  name: string;
}

export interface FrameDiagnosticsResult {
  readyState: string;
  forms: number;
  inputs: number;
  buttons: number;
  links: number;
  iframes: number;
  dialogs: number;
  modals: string[];
  headings: string[];
  hasFocus: boolean;
  activeElement: FrameActiveElement | null;
}

function isAuxiliaryLandmark(el: Element): boolean {
  if (READ_SKIP_TAGS.has(el.tagName)) return true;
  const role = el.getAttribute('role')?.trim().toLowerCase();
  return Boolean(role && AUXILIARY_LANDMARK_ROLES.has(role));
}

function isMainLandmark(el: Element): boolean {
  if (el.tagName === 'MAIN') return true;
  return el.getAttribute('role')?.trim().toLowerCase() === 'main';
}

function hasHiddenAttributeInAncestry(el: Element): boolean {
  let current: Element | null = el;
  while (current) {
    if (current.hasAttribute('hidden')) return true;
    current = parentAcrossShadow(current);
  }
  return false;
}

function isSubtreeHidden(el: Element, style: CSSStyleDeclaration): boolean {
  return (
    el.hasAttribute('hidden') ||
    el.hasAttribute('inert') ||
    el.getAttribute('aria-hidden') === 'true' ||
    isVisuallyHiddenBox(el, style)
  );
}

function isElementVisible(style: CSSStyleDeclaration): boolean {
  return style.visibility !== 'hidden' && style.visibility !== 'collapse';
}

function isHiddenInComposedAncestry(el: Element): boolean {
  return hasHiddenAttributeInAncestry(el) || inert(el) || isAriaHidden(el) || isVisuallyHidden(el);
}

function composedChildren(el: Element): Node[] {
  if (el instanceof HTMLSlotElement) {
    const assigned = el.assignedNodes({ flatten: true });
    return assigned.length > 0 ? assigned : Array.from(el.childNodes);
  }
  if (el.shadowRoot) {
    return Array.from(el.shadowRoot.childNodes);
  }
  return Array.from(el.childNodes);
}

/**
 * Select the primary reader root:
 * 1. First applicable visible `main` / `[role=main]` (not hidden, not inside auxiliary landmarks)
 * 2. Otherwise first applicable visible `article` outside auxiliary landmarks
 * 3. Otherwise `document.body ?? document.documentElement`
 */
function selectReadRoot(): Element | null {
  const startRoot = document.body ?? document.documentElement;
  if (!startRoot) return null;

  let mainCandidate: Element | null = null;
  let articleCandidate: Element | null = null;
  const visited = new Set<Element>();

  const visit = (el: Element): void => {
    if (mainCandidate || visited.has(el)) return;
    visited.add(el);
    if (el !== startRoot && isAuxiliaryLandmark(el)) return;
    const style = window.getComputedStyle(el);
    if (isSubtreeHidden(el, style)) return;
    if (isElementVisible(style)) {
      if (isMainLandmark(el)) {
        mainCandidate = el;
        return;
      }
      if (!articleCandidate && el.tagName === 'ARTICLE') {
        articleCandidate = el;
      }
    }
    for (const child of composedChildren(el)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        visit(child as Element);
        if (mainCandidate) return;
      }
    }
  };

  visit(startRoot);
  return mainCandidate ?? articleCandidate ?? startRoot;
}

/** Extract visible text from an element across open ShadowRoot and <slot> projections. */
function composedText(root: Node, skipTags: ReadonlySet<string> = NON_CONTENT_TAGS): string {
  const parts: string[] = [];
  const visited = new Set<Node>();
  const walk = (node: Node, parentVisible = true): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (node.nodeType === Node.TEXT_NODE) {
      if (!parentVisible) return;
      const text = normalizeText(node.textContent);
      if (text) parts.push(text);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (skipTags.has(el.tagName)) return;
    const style = window.getComputedStyle(el);
    if (isSubtreeHidden(el, style)) return;
    const selfVisible = isElementVisible(style);
    for (const child of composedChildren(el)) walk(child, selfVisible);
  };
  walk(root);
  return normalizeText(parts.join(' '));
}

export function readFrameContent(): FrameContentResult {
  const headings: string[] = [];
  const headingRoot = document.body ?? document.documentElement;
  if (headingRoot) {
    const visitedHeadings = new Set<Node>();
    const walkHeadings = (node: Node): void => {
      if (headings.length >= 20 || visitedHeadings.has(node)) return;
      visitedHeadings.add(node);
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      if (NON_CONTENT_TAGS.has(el.tagName)) return;
      const style = window.getComputedStyle(el);
      if (isSubtreeHidden(el, style)) return;
      if (isElementVisible(style) && TOP_HEADING_TAG_RE.test(el.tagName)) {
        const headingText = composedText(el);
        if (headingText) headings.push(headingText);
        return;
      }
      for (const child of composedChildren(el)) walkHeadings(child);
    };
    walkHeadings(headingRoot);
  }

  const root = selectReadRoot();
  const parts: string[] = [];
  if (root) {
    const visited = new Set<Node>();
    const walk = (node: Node, parentVisible = true): void => {
      if (visited.has(node)) return;
      visited.add(node);
      if (node.nodeType === Node.TEXT_NODE) {
        if (!parentVisible) return;
        const text = normalizeText(node.textContent);
        if (text) parts.push(text);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      if (el !== root && isAuxiliaryLandmark(el)) return;
      const style = window.getComputedStyle(el);
      if (isSubtreeHidden(el, style)) return;
      const selfVisible = isElementVisible(style);
      if (selfVisible && HEADING_TAG_RE.test(el.tagName)) {
        const level = Number(el.tagName[1]);
        const headingText = composedText(el);
        if (headingText) parts.push(`\n${'#'.repeat(level)} ${headingText}\n`);
        return;
      }
      for (const child of composedChildren(el)) walk(child, selfVisible);
      if (selfVisible && BLOCK_TAGS.has(el.tagName)) parts.push('\n');
    };
    walk(root);
  }

  const text = parts
    .join(' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return {
    title: document.title || '',
    headings,
    text,
  };
}

export function diagnoseFrame(): FrameDiagnosticsResult {
  let forms = 0;
  let inputs = 0;
  let buttons = 0;
  let links = 0;
  let iframes = 0;
  let dialogs = 0;
  const modals: string[] = [];
  const headings: string[] = [];
  const visited = new Set<Element>();

  const walkElements = (node: ParentNode): void => {
    for (const child of Array.from(node.children)) {
      if (visited.has(child)) continue;
      visited.add(child);
      if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.tagName === 'NOSCRIPT' || child.tagName === 'TEMPLATE') {
        continue;
      }
      if (child.tagName === 'FORM') forms++;
      if (child.matches('input, textarea, select')) inputs++;
      if (child.matches('button, [role=button], input[type=submit], input[type=button]')) buttons++;
      if (child.matches('a[href]')) links++;
      if (child.tagName === 'IFRAME') iframes++;
      if (
        child.matches('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]') &&
        !isHiddenInComposedAncestry(child)
      ) {
        dialogs++;
        if (modals.length < 5) {
          const label = normalizeText(child.getAttribute('aria-label') || composedText(child) || child.textContent).slice(0, 140);
          if (label) modals.push(label);
        }
      }
      if (headings.length < 10 && TOP_HEADING_TAG_RE.test(child.tagName) && !isHiddenInComposedAncestry(child)) {
        const headingText = composedText(child);
        if (headingText) headings.push(headingText);
      }
      if (child.shadowRoot) walkElements(child.shadowRoot);
      walkElements(child);
    }
  };

  if (document.documentElement) walkElements(document.documentElement);

  let ae: Element | null = document.activeElement;
  while (ae?.shadowRoot?.activeElement) {
    ae = ae.shadowRoot.activeElement;
  }
  const activeElement: FrameActiveElement | null =
    ae && ae !== document.body && ae !== document.documentElement
      ? {
          tag: ae.tagName.toLowerCase(),
          id: ae.id || '',
          role: ae.getAttribute('role') || '',
          name: (ae.getAttribute('aria-label') || (ae as HTMLInputElement).name || '').slice(0, 80),
        }
      : null;

  return {
    readyState: document.readyState,
    forms,
    inputs,
    buttons,
    links,
    iframes,
    dialogs,
    modals,
    headings,
    hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : false,
    activeElement,
  };
}
