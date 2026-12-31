import type { Frame, Page } from 'playwright-core';
import { BrowserError } from './errors.js';

const detachedFrameError = /Frame (?:was|has been) detached|Execution context was destroyed/;
const cssCombinatorPattern = /[\s>+~]/;
const cssFunctionalPseudoPattern = /:(?:has|is|where|not|matches|host|host-context|slotted)\(/i;

function attachedFrames(page: Page): Frame[] {
  return page.frames().filter(frame => !frame.isDetached());
}

export async function frameHasVisibleText(frame: Frame, text: string): Promise<boolean> {
  if (frame.isDetached()) return false;
  try {
    for (const match of await frame.getByText(text, { exact: false }).all()) {
      if (await match.isVisible()) return true;
    }
    return false;
  } catch (error) {
    if (frame.isDetached() || (error instanceof Error && detachedFrameError.test(error.message))) return false;
    throw error;
  }
}

export async function frameMatchesTarget(frame: Frame, selector: string, state: 'attached' | 'detached' | 'visible' | 'hidden'): Promise<boolean> {
  if (frame.isDetached()) return false;
  try {
    const locator = frame.locator(selector);
    if (state === 'attached' || state === 'detached') return (await locator.count()) > 0;
    return await locator.evaluateAll(elements => {
      const textVisible = (node: Node): boolean => {
        const range = node.ownerDocument?.createRange();
        if (!range) return false;
        range.selectNode(node);
        const rect = range.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const elementVisible = (element: Element): boolean => {
        if (!element.isConnected) return false;
        const style = getComputedStyle(element);
        if (style.display === 'contents') {
          for (const child of Array.from(element.childNodes)) {
            if (child.nodeType === Node.ELEMENT_NODE && elementVisible(child as Element)) return true;
            if (child.nodeType === Node.TEXT_NODE && textVisible(child)) return true;
          }
          return false;
        }
        if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false;
        if (style.visibility !== 'visible') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return elements.some(elementVisible);
    });
  } catch (error) {
    if (frame.isDetached() || (error instanceof Error && detachedFrameError.test(error.message))) return false;
    throw error;
  }
}

type CrossFrameProbe =
  | { kind: 'present' }
  | { kind: 'unsupported-selector' }
  | { kind: 'checked'; visitedFrames: number; inaccessibleFrames: number; hasShadowRoot: boolean };

export async function pageTargetAbsent(page: Page, selector: string, state: 'hidden' | 'detached'): Promise<boolean> {
  const framesBefore = attachedFrames(page);
  if (framesBefore.length === 0) return true;
  if (framesBefore.length === 1) {
    const matched = await frameMatchesTarget(framesBefore[0]!, selector, state);
    if (matched) return false;
    return attachedFrames(page).length === 1;
  }

  const mainFrame = page.mainFrame();
  if (mainFrame.isDetached()) return false;

  const cssSelector = selector.startsWith('css=') && !selector.includes('>>') ? selector.slice(4) : selector;
  const mayDivergeAcrossShadow = cssCombinatorPattern.test(cssSelector.trim()) || cssFunctionalPseudoPattern.test(cssSelector) || cssSelector.includes('\\') || cssSelector.includes('/*');

  let probe: CrossFrameProbe;
  try {
    probe = await mainFrame.evaluate(({ targetSelector, targetState }) => {
      const textVisible = (node: Node): boolean => {
        const range = node.ownerDocument?.createRange();
        if (!range) return false;
        range.selectNode(node);
        const rect = range.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const elementVisible = (element: Element): boolean => {
        if (!element.isConnected) return false;
        const view = element.ownerDocument?.defaultView;
        if (!view) return false;
        const style = view.getComputedStyle(element);
        if (style.display === 'contents') {
          for (const child of Array.from(element.childNodes)) {
            if (child.nodeType === Node.ELEMENT_NODE && elementVisible(child as Element)) return true;
            if (child.nodeType === Node.TEXT_NODE && textVisible(child)) return true;
          }
          return false;
        }
        if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false;
        if (style.visibility !== 'visible') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const docs: Document[] = [document];
      const seenDocs = new Set<Document>([document]);
      let inaccessibleFrames = 0;
      let hasShadowRoot = false;
      let visitedFrames = 0;

      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i]!;
        visitedFrames++;
        const roots: (Document | ShadowRoot)[] = [doc];
        for (let r = 0; r < roots.length; r++) {
          const root = roots[r]!;
          let matches: NodeListOf<Element>;
          try {
            matches = root.querySelectorAll(targetSelector);
          } catch {
            return { kind: 'unsupported-selector' as const };
          }
          for (const el of Array.from(matches)) {
            if (targetState === 'detached' || elementVisible(el)) {
              return { kind: 'present' as const };
            }
          }
          for (const el of Array.from(root.querySelectorAll('*'))) {
            if (el.shadowRoot) {
              hasShadowRoot = true;
              roots.push(el.shadowRoot);
            }
            const tag = el.tagName.toUpperCase();
            if (tag === 'IFRAME' || tag === 'FRAME') {
              let childDoc: Document | null = null;
              try {
                childDoc = (el as HTMLIFrameElement | HTMLFrameElement).contentDocument;
              } catch {
                inaccessibleFrames++;
                continue;
              }
              if (!childDoc) {
                inaccessibleFrames++;
                continue;
              }
              if (!seenDocs.has(childDoc)) {
                seenDocs.add(childDoc);
                docs.push(childDoc);
              }
            }
          }
        }
      }

      return {
        kind: 'checked' as const,
        visitedFrames,
        inaccessibleFrames,
        hasShadowRoot,
      };
    }, { targetSelector: cssSelector, targetState: state });
  } catch (error) {
    if (mainFrame.isDetached() || (error instanceof Error && detachedFrameError.test(error.message))) return false;
    throw error;
  }

  if (probe.kind === 'present') return false;

  const framesAfter = attachedFrames(page);
  const selectorUnsupported = probe.kind === 'unsupported-selector' || (probe.hasShadowRoot && mayDivergeAcrossShadow);
  if (
    !selectorUnsupported
    && probe.kind === 'checked'
    && probe.inaccessibleFrames === 0
    && probe.visitedFrames === framesAfter.length
    && framesAfter.length === framesBefore.length
  ) {
    return true;
  }

  if (!selectorUnsupported && probe.kind === 'checked' && probe.inaccessibleFrames === 0 && framesAfter.length !== framesBefore.length) {
    return false;
  }

  for (const frame of framesAfter) {
    if (await frameMatchesTarget(frame, selector, state)) return false;
  }

  if (selectorUnsupported) {
    throw new BrowserError(
      'OBSERVATION_LIMIT',
      'Cannot coherently verify simultaneous absence across multiple frames for this selector. Use a standard CSS selector or specify an explicit frame index.',
    );
  }

  throw new BrowserError(
    'OBSERVATION_LIMIT',
    'Cannot coherently verify simultaneous absence across cross-origin or inaccessible frames. Specify an explicit frame index to wait within a single frame.',
  );
}
