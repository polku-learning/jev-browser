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
  labels: ElementHandle<HTMLLabelElement>[];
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

    const labelList = await withDomRuntime(
      frame,
      dom => dom.evaluateHandle((runtime, el) => runtime.hiddenCheckableLabels(el), input),
      time.signal,
    );
    const labels: ElementHandle<HTMLLabelElement>[] = [];
    try {
      for (const handle of (await labelList.getProperties()).values()) {
        const label = handle.asElement() as ElementHandle<HTMLLabelElement> | null;
        if (label) labels.push(label);
        else await handle.dispose().catch(() => undefined);
      }
    } finally {
      await labelList.dispose().catch(() => undefined);
    }
    if (labels.length === 0) {
      await disposeOwned();
      return null;
    }

    return {
      input,
      labels,
      dispose: async () => {
        await Promise.allSettled(labels.map(label => label.dispose()));
        await disposeOwned();
      },
    };
  } catch (error) {
    await disposeOwned();
    throw error;
  }
}

async function findSafeLabelClickPosition(
  label: ElementHandle<HTMLLabelElement>,
): Promise<{ x: number; y: number } | null | undefined> {
  return label.evaluate((el, interactiveSelector) => {
    const control = el.control;
    const descendants = Array.from(el.querySelectorAll('*'));
    const isInteractiveElement = (node: Element): boolean =>
      node !== control && (node.matches(interactiveSelector) || (node instanceof HTMLElement && node.isContentEditable));
    const interactive = descendants.filter(isInteractiveElement);
    if (interactive.length === 0) return undefined;

    const labelRect = el.getBoundingClientRect();
    if (labelRect.width <= 0 || labelRect.height <= 0) return null;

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

    for (const child of descendants) {
      if (child === control || isInteractiveElement(child) || isInsideInteractive(child)) continue;
      if (interactive.some(node => child.contains(node))) continue;
      for (const rect of Array.from(child.getClientRects())) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        const pos = toSafePosition(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (pos) return pos;
      }
    }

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

    return null;
  }, INTERACTIVE_DESCENDANT_SELECTOR);
}

async function clickResolvedLabel(
  labels: ElementHandle<HTMLLabelElement>[],
  options: ClickOptions,
): Promise<void> {
  for (const label of labels) {
    options.signal.throwIfAborted();
    const position = options.position ?? (await findSafeLabelClickPosition(label));
    if (position === null) continue;
    await label.click(position ? { ...options, position } : options);
    return;
  }
  throw new BrowserError('INVALID_ARGUMENT', 'The associated label has no safe clickable area outside its interactive content.');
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

async function setCheckedVisibleCheckable(target: Target, desired: boolean, time: TimeOptions): Promise<void> {
  const owned = 'count' in target ? await (target as Locator).elementHandle({ timeout: time.timeout }) : null;
  const handle = owned ?? (target as ElementHandle<Element>);
  try {
    let state = handle ? await readCheckableState(handle).catch(() => null) : null;
    if (!state) {
      await target.setChecked(desired, time);
      return;
    }
    if (state.indeterminate) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await target.click(time);
        time.signal.throwIfAborted();
        state = await readCheckableState(handle).catch(() => null);
        if (state && !state.indeterminate && state.checked === desired) return;
      }
      throw new Error(`Clicking did not resolve the indeterminate checkbox to checked=${desired}.`);
    }
    await target.setChecked(desired, time);
    state = await readCheckableState(handle).catch(() => null);
    if (!state || state.checked !== desired || state.indeterminate) throw new Error(`Setting checked did not produce checked=${desired} without indeterminate.`);
  } finally {
    await owned?.dispose().catch(() => undefined);
  }
}

export async function setCheckedOrActivateHiddenCheckable(
  target: Target,
  desired: boolean,
  time: TimeOptions,
): Promise<void> {
  const resolved = await resolveHiddenCheckable(target, time);
  if (!resolved) {
    await setCheckedVisibleCheckable(target, desired, time);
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

    await clickResolvedLabel(resolved.labels, time);
    time.signal.throwIfAborted();

    let after = await readCheckableState(resolved.input);
    if (
      state.indeterminate &&
      after &&
      !after.indeterminate &&
      after.checked !== desired
    ) {
      await clickResolvedLabel(resolved.labels, time);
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
    const state = await readCheckableState(resolved.input);
    if (state?.disabled) {
      await resolved.input.waitForElementState('enabled', { timeout: options.timeout });
      options.signal.throwIfAborted();
    }
    await clickResolvedLabel(resolved.labels, options);
  } finally {
    await resolved.dispose();
  }
}
