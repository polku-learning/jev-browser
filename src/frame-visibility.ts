import type { Frame } from 'playwright-core';

const detachedFrameError = /Frame (?:was|has been) detached|Execution context was destroyed/;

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
