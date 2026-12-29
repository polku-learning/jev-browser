import type { ElementHandle, Locator } from 'playwright-core';
import { withDomRuntime } from './dom-runtime.js';
import { BrowserError } from './errors.js';

type Target = Locator | ElementHandle<Element>;
type TimeOptions = { timeout: number; signal: AbortSignal };
type ClickOptions = Parameters<ElementHandle<Element>['click']>[0] & TimeOptions;

interface CheckableState {
  type: 'checkbox' | 'radio';
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
}

interface ResolvedHiddenCheckable {
  input: ElementHandle<Element>;
  label: ElementHandle<HTMLLabelElement>;
  dispose: () => Promise<void>;
}

const INTERACTIVE_DESCENDANT_SELECTOR = [
  'a[href]',
  'area[href]',
  'button',
  'details',
  'summary',
  'input',
  'select',
  'textarea',
  'audio[controls]',
  'video[controls]',
  '[role="link"]',
  '[role="button"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
].join(',');

/**
 * Resolves a visually hidden native checkbox or radio to its visible associated `<label>` handle.
 * Returns `null` for strictly visible controls, non-checkables, or unmatched/ambiguous locators so
 * callers fall through to direct Playwright execution.
 */
async function resolveHiddenCheckable(
  target: Target,
  time: TimeOptions,
): Promise<ResolvedHiddenCheckable | null> {
  time.signal.throwIfAborted();
  let ownedInput: ElementHandle<Element> | undefined;
  let input: ElementHandle<Element> | null;

  if ('count' in target) {
    const count = await target.count();
    if (count !== 1) return null;
    time.signal.throwIfAborted();
    ownedInput = (await target.elementHandle({ timeout: time.timeout })) ?? undefined;
    input = ownedInput ?? null;
  } else {
    input = target;
  }

  if (!input) return null;

  const disposeOwned = async () => {
    await ownedInput?.dispose().catch(() => undefined);
  };

  try {
    const frame = await input.ownerFrame();
    if (!frame || frame.isDetached()) {
      await disposeOwned();
      return null;
    }

    const labelJsHandle = await withDomRuntime(
      frame,
      dom => dom.evaluateHandle((runtime, el) => runtime.hiddenCheckableLabel(el), input),
      time.signal,
    );
    const label = labelJsHandle.asElement() as ElementHandle<HTMLLabelElement> | null;
    if (!label) {
      await labelJsHandle.dispose().catch(() => undefined);
      await disposeOwned();
      return null;
    }

    return {
      input,
      label,
      dispose: async () => {
        await label.dispose().catch(() => undefined);
        await disposeOwned();
      },
    };
  } catch (error) {
    await disposeOwned();
    throw error;
  }
}

/**
 * When a `<label>` contains nested interactive descendants (such as `<a href>`), computes a click
 * point inside the `<label>` that avoids every interactive descendant's client rects so clicking
 * toggles the associated checkable instead of activating the nested link or button.
 */
async function findSafeLabelClickPosition(
  label: ElementHandle<HTMLLabelElement>,
): Promise<{ x: number; y: number } | undefined> {
  return label.evaluate((el, interactiveSelector) => {
    const control = el.control;
    const descendants = Array.from(el.querySelectorAll('*'));
    const isInteractiveElement = (node: Element): boolean =>
      node !== control && (node.matches(interactiveSelector) || (node instanceof HTMLElement && node.isContentEditable));
    const interactive = descendants.filter(isInteractiveElement);
    if (interactive.length === 0) return undefined;

    const labelRect = el.getBoundingClientRect();
    if (labelRect.width <= 0 || labelRect.height <= 0) return undefined;

    const style = getComputedStyle(el);
    const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
    const borderTop = Number.parseFloat(style.borderTopWidth) || 0;

    const interactiveRects = interactive
      .flatMap(node => Array.from(node.getClientRects()))
      .filter(r => r.width > 0 && r.height > 0);

    const isInsideRect = (x: number, y: number, r: DOMRect) =>
      x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

    const toSafePosition = (px: number, py: number): { x: number; y: number } | undefined => {
      if (px < labelRect.left + 1 || px > labelRect.right - 1) return undefined;
      if (py < labelRect.top + 1 || py > labelRect.bottom - 1) return undefined;
      if (interactiveRects.some(r => isInsideRect(px, py, r))) return undefined;
      const x = px - (labelRect.left + borderLeft);
      const y = py - (labelRect.top + borderTop);
      if (x < 0 || y < 0) return undefined;
      return { x, y };
    };

    const isInsideInteractive = (node: Node): boolean => {
      let cur: Node | null = node.parentNode;
      while (cur && cur !== el) {
        if (cur instanceof Element && isInteractiveElement(cur)) return true;
        cur = cur.parentNode;
      }
      return false;
    };

    // 1. Prefer visible non-interactive text nodes inside the label.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent || !node.textContent.trim() || isInsideInteractive(node)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        const pos = toSafePosition(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (pos) return pos;
      }
    }

    // 2. Next prefer non-interactive child elements (e.g. custom checkbox indicator spans).
    for (const child of descendants) {
      if (child === control || isInteractiveElement(child) || isInsideInteractive(child)) continue;
      if (interactive.some(node => child.contains(node))) continue;
      for (const rect of Array.from(child.getClientRects())) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        const pos = toSafePosition(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (pos) return pos;
      }
    }

    // 3. Fallback: sample a grid across the label's own client rects.
    const steps = [0.1, 0.25, 0.5, 0.75, 0.9];
    for (const rect of Array.from(el.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      for (const ry of steps) {
        for (const rx of steps) {
          const pos = toSafePosition(rect.left + rect.width * rx, rect.top + rect.height * ry);
          if (pos) return pos;
        }
      }
    }

    return undefined;
  }, INTERACTIVE_DESCENDANT_SELECTOR);
}

async function clickResolvedLabel(
  label: ElementHandle<HTMLLabelElement>,
  options: ClickOptions,
): Promise<void> {
  const position = options.position ?? (await findSafeLabelClickPosition(label));
  await label.click(position ? { ...options, position } : options);
}

async function readCheckableState(input: ElementHandle<Element>): Promise<CheckableState | null> {
  return input.evaluate(el => {
    if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return null;
    return {
      type: el.type as 'checkbox' | 'radio',
      checked: el.checked,
      indeterminate: el.type === 'checkbox' && el.indeterminate,
      disabled: el.matches(':disabled'),
    };
  });
}

/**
 * Sets checked state on a checkbox or radio. Strictly visible inputs use Playwright's native
 * `setChecked`; visually hidden checkables with a visible associated `<label>` click that label
 * with standard Playwright hit-testing (never `force: true`) and verify the resulting state.
 */
export async function setCheckedOrActivateHiddenCheckable(
  target: Target,
  desired: boolean,
  time: TimeOptions,
): Promise<void> {
  const resolved = await resolveHiddenCheckable(target, time);
  if (!resolved) {
    await target.setChecked(desired, time);
    return;
  }

  try {
    const state = await readCheckableState(resolved.input);
    if (!state) {
      await target.setChecked(desired, time);
      return;
    }

    if (state.checked === desired && !state.indeterminate) return;

    if (state.type === 'radio' && !desired) {
      throw new BrowserError('INVALID_ARGUMENT', 'Cannot uncheck radio button. Radio buttons can only be checked.');
    }

    if (state.disabled) {
      await resolved.input.waitForElementState('enabled', { timeout: time.timeout });
      time.signal.throwIfAborted();
    }

    await clickResolvedLabel(resolved.label, time);
    time.signal.throwIfAborted();

    let after = await readCheckableState(resolved.input);
    if (
      state.indeterminate &&
      after &&
      !after.indeterminate &&
      after.checked !== desired
    ) {
      await clickResolvedLabel(resolved.label, time);
      time.signal.throwIfAborted();
      after = await readCheckableState(resolved.input);
    }

    if (!after || after.checked !== desired || after.indeterminate) {
      throw new Error(`Clicking the associated label did not set the ${state.type} to checked=${desired}.`);
    }
  } finally {
    await resolved.dispose();
  }
}

/**
 * Clicks an element. When the target is a visually hidden native checkbox or radio (including
 * indeterminate `'mixed'` checkboxes), clicks its visible associated `<label>` with standard
 * Playwright hit-testing and the caller's click options.
 */
export async function clickOrActivateHiddenCheckable(
  target: Target,
  options: ClickOptions,
): Promise<void> {
  const resolved = await resolveHiddenCheckable(target, { timeout: options.timeout, signal: options.signal });
  if (!resolved) {
    await target.click(options);
    return;
  }

  try {
    await clickResolvedLabel(resolved.label, options);
  } finally {
    await resolved.dispose();
  }
}
