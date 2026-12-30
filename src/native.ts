import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Frame, Locator, Page, Route } from 'playwright-core';
import { BrowserError } from './errors.js';
import { clickOrActivateHiddenCheckable, setCheckedOrActivateHiddenCheckable } from './checkable-activation.js';
import { normalizeEditableText } from './editable-text.js';
import { publicURL } from './observation.js';
import { BrowserEvents } from './browser-events.js';
import type { ParsedNativeCommand } from './native-schemas.js';
import type { OperationContext } from './types.js';
const expired = Symbol('expired');

async function poll(read: () => Promise<unknown>, expected: unknown, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const race = new AbortController();
    try {
      if (attempt) { const interval = [100, 250, 500][attempt - 1] ?? 1000; if (performance.now() + interval >= deadline) return false; await delay(interval, undefined, { signal }); }
      const actual = await Promise.race([read(), delay(Math.max(0, deadline - performance.now()), expired, { signal: AbortSignal.any([signal, race.signal]) })]);
      if (actual === expired) return false;
      if (Object.is(actual, expected)) return true;
    } catch (error) {
      signal.throwIfAborted(); if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
    } finally { race.abort(); }
  }
}
const detachedFrameError = /Frame (?:was|has been) detached|Execution context was destroyed/;

function attachedFrames(page: Page): Frame[] {
  return page.frames().filter(frame => !frame.isDetached());
}

async function waitForCondition(
  check: () => Promise<boolean>,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new BrowserError('TIMEOUT', 'The wait condition was not met before the timeout.', {
        retryable: true,
        cause: new Error('wait_for timeout exceeded'),
      });
    }
    const race = new AbortController();
    let matched: boolean | typeof expired;
    try {
      matched = await Promise.race([
        check(),
        delay(remaining, expired, { signal: AbortSignal.any([signal, race.signal]) }),
      ]);
    } finally {
      race.abort();
    }
    if (matched === true) return;
    if (matched === expired) {
      throw new BrowserError('TIMEOUT', 'The wait condition was not met before the timeout.', {
        retryable: true,
        cause: new Error('wait_for timeout exceeded'),
      });
    }
    const left = deadline - performance.now();
    if (left <= 0) {
      throw new BrowserError('TIMEOUT', 'The wait condition was not met before the timeout.', {
        retryable: true,
        cause: new Error('wait_for timeout exceeded'),
      });
    }
    const interval = [50, 100, 150][attempt] ?? 250;
    await delay(Math.min(interval, left), undefined, { signal });
  }
}

async function frameHasVisibleText(frame: Frame, text: string): Promise<boolean> {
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

async function frameMatchesTarget(frame: Frame, selector: string, state: 'attached' | 'detached' | 'visible' | 'hidden'): Promise<boolean> {
  if (frame.isDetached()) return false;
  try {
    const locator = frame.locator(selector);
    const count = await locator.count();
    if (state === 'attached' || state === 'detached') return count > 0;
    if (count === 0) return false;
    return await locator.first().isVisible();
  } catch (error) {
    if (frame.isDetached() || (error instanceof Error && detachedFrameError.test(error.message))) return false;
    throw error;
  }
}

const TEMPORAL_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);

export function normalizeTemporalInput(inputType: string, raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  if (inputType === 'date') {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
    if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  } else if (inputType === 'time') {
    const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text);
    if (m) {
      const hh = m[1]!.padStart(2, '0');
      const mm = m[2]!.padStart(2, '0');
      const ss = m[3] !== undefined && Number(m[3]) !== 0 ? `:${m[3].padStart(2, '0')}` : '';
      return `${hh}:${mm}${ss}`;
    }
  } else if (inputType === 'datetime-local') {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text);
    if (m) {
      const ss = m[6] !== undefined && Number(m[6]) !== 0 ? `:${m[6].padStart(2, '0')}` : '';
      return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}T${m[4]!.padStart(2, '0')}:${m[5]!.padStart(2, '0')}${ss}`;
    }
  } else if (inputType === 'month') {
    const m = /^(\d{4})[-/.](\d{1,2})$/.exec(text);
    if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}`;
  }
  return raw;
}

function isValidTemporalValue(inputType: string, value: string): boolean {
  if (value === '') return true;
  if (inputType === 'date') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) return false;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
  }
  if (inputType === 'time') {
    const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
    return !!m && Number(m[1]) <= 23 && Number(m[2]) <= 59 && (m[3] === undefined || Number(m[3]) <= 59);
  }
  if (inputType === 'datetime-local') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
    if (!m) return false;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) && Number(m[4]) <= 23 && Number(m[5]) <= 59 && (m[6] === undefined || Number(m[6]) <= 59);
  }
  if (inputType === 'month') {
    const m = /^(\d{4})-(\d{2})$/.exec(value);
    return !!m && Number(m[2]) >= 1 && Number(m[2]) <= 12;
  }
  if (inputType === 'week') {
    const m = /^(\d{4})-W(\d{2})$/.exec(value);
    return !!m && Number(m[2]) >= 1 && Number(m[2]) <= 53;
  }
  return true;
}

async function fillRobust(target: Locator | ElementHandle<Element>, rawText: string, time: { timeout: number; signal: AbortSignal }): Promise<void> {
  const readMeta = (el: Element) => {
    if (el instanceof HTMLInputElement) return { tag: 'input' as const, type: el.type.toLowerCase(), value: el.value, maxLength: el.maxLength };
    if (el instanceof HTMLTextAreaElement) return { tag: 'textarea' as const, type: '', value: el.value, maxLength: el.maxLength };
    if (el instanceof HTMLElement && el.isContentEditable) return { tag: 'contenteditable' as const, type: '', value: el.innerText };
    return { tag: 'other' as const, type: '', value: '' };
  };
  const meta = await ('count' in target ? (target as Locator).evaluate(readMeta) : (target as ElementHandle<Element>).evaluate(readMeta))
    .catch(() => ({ tag: 'other' as const, type: '', value: '' }));

  const value = meta.tag === 'input' && TEMPORAL_INPUT_TYPES.has(meta.type) ? normalizeTemporalInput(meta.type, rawText) : rawText;
  if (meta.tag === 'input' && TEMPORAL_INPUT_TYPES.has(meta.type) && !isValidTemporalValue(meta.type, value)) throw new BrowserError('INVALID_ARGUMENT', `Invalid ${meta.type} value: ${value}`);
  await target.fill(value, time);

  if (meta.tag === 'input' || meta.tag === 'textarea') {
    const readVal = (el: Element) => (el as HTMLInputElement | HTMLTextAreaElement).value;
    const after = await ('count' in target ? (target as Locator).evaluate(readVal) : (target as ElementHandle<Element>).evaluate(readVal)).catch(() => value);
    if (after !== value && typeof meta.maxLength === 'number' && meta.maxLength >= 0 && value.length > meta.maxLength) {
      throw new BrowserError('INVALID_ARGUMENT', 'The native maxlength constraint prevented the requested value from being entered.');
    }
    if (after !== value) {
      const forceSet = (el: Element, next: string) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, next);
        else (el as HTMLInputElement).value = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if ('count' in target) await (target as Locator).evaluate(forceSet, value);
      else await (target as ElementHandle<Element>).evaluate(forceSet, value);
    }
  } else if (meta.tag === 'contenteditable') {
    const readEditable = (el: Element) => (el as HTMLElement).innerText;
    const evalTarget = <R>(fn: (el: Element, arg: string) => R, arg: string) =>
      'count' in target ? (target as Locator).evaluate(fn, arg) : (target as ElementHandle<Element>).evaluate(fn, arg);
    const after = await ('count' in target ? (target as Locator).evaluate(readEditable) : (target as ElementHandle<Element>).evaluate(readEditable)).catch(() => value);
    if (normalizeEditableText(after) !== normalizeEditableText(value)) {
      const replaceEditable = (el: Element, next: string) => {
        const host = el as HTMLElement;
        const doc = host.ownerDocument;
        const win = doc.defaultView;
        host.focus();
        const sel = win?.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(host);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        doc.execCommand?.('delete', false);
        if (next) doc.execCommand?.('insertText', false, next);
        return host.innerText;
      };
      const afterExec = await evalTarget(replaceEditable, value).catch(() => after);
      if (normalizeEditableText(afterExec) !== normalizeEditableText(value)) {
        const forceEditable = (el: Element, next: string) => {
          const host = el as HTMLElement;
          host.focus();
          host.textContent = next;
          const event = typeof InputEvent === 'function'
            ? new InputEvent('input', { bubbles: true, inputType: next ? 'insertText' : 'deleteContentBackward', data: next || null })
            : new Event('input', { bubbles: true });
          host.dispatchEvent(event);
        };
        await evalTarget(forceEditable, value);
      }
    }
  }
}

async function readNativeValue(target: Locator | ElementHandle<Element>): Promise<string> {
  const probeElement = (el: Element) =>
    el instanceof HTMLSelectElement && el.multiple
      ? { kind: 'multi-select' as const, text: '' }
      : el instanceof HTMLElement && el.isContentEditable
        ? { kind: 'editable' as const, text: el.innerText }
        : { kind: 'other' as const, text: '' };
  const probe = await ('count' in target ? (target as Locator).evaluate(probeElement) : (target as ElementHandle<Element>).evaluate(probeElement));
  if (probe.kind === 'multi-select') {
    throw new BrowserError('INVALID_ARGUMENT', 'Native value assertion does not support <select multiple> because select.value only reflects the first selected option. Assert option:checked count or individual option checked states instead.');
  }
  if (probe.kind === 'editable') return normalizeEditableText(probe.text);
  return target.inputValue();
}

async function isDirectFileChooserTarget(target: Locator | ElementHandle<Element>): Promise<boolean> {
  if ('count' in target) {
    return (target as Locator).evaluateAll(elements => {
      if (elements.length !== 1) return false;
      const el = elements[0]!;
      const control = el instanceof HTMLLabelElement ? el.control : (el.closest('label')?.control ?? el);
      return el.isConnected
        && control instanceof HTMLInputElement
        && control.type.toLowerCase() === 'file'
        && control.isConnected
        && !control.matches(':disabled');
    }).catch(() => false);
  }
  return (target as ElementHandle<Element>).evaluate(el => {
    const control = el instanceof HTMLLabelElement ? el.control : (el.closest('label')?.control ?? el);
    return el.isConnected
      && control instanceof HTMLInputElement
      && control.type.toLowerCase() === 'file'
      && control.isConnected
      && !control.matches(':disabled');
  }).catch(() => false);
}

export class NativeBrowser extends BrowserEvents {
  async executeResolved(c: ParsedNativeCommand, target: Locator | ElementHandle<Element>, op: OperationContext): Promise<Record<string, unknown>> {
    const time = { timeout: op.timeoutMs, signal: op.signal }; op.signal.throwIfAborted();
    return this.action(async () => {
      switch (c.command) {
        case 'click': {
          const direct = (!c.button || c.button === 'left') && await isDirectFileChooserTarget(target);
          await clickOrActivateHiddenCheckable(target, { ...time, button: c.button, clickCount: c.doubleClick ? 2 : 1, modifiers: c.modifiers });
          this.noteChooserTrigger(direct);
          break;
        }
        case 'hover': await target.hover(time); break;
        case 'type': if (c.slowly) { await target.fill('',time); await target.type(c.text,{...time,delay:30}); } else await fillRobust(target,c.text,time); if(c.submit)await target.press('Enter',time); break;
        case 'press_key': {
          const direct = await isDirectFileChooserTarget(target);
          await target.press(c.key,time);
          this.noteChooserTrigger(direct);
          break;
        }
        case 'check': await setCheckedOrActivateHiddenCheckable(target,c.checked,time); break;
        case 'select_option': await target.selectOption(c.indices ? c.indices.map(index=>({index})) : c.by==='label' ? c.values!.map(label=>({label})) : c.by==='value' ? c.values!.map(value=>({value})) : c.values!,time); break;
        default: throw new BrowserError('INVALID_ARGUMENT','This command is not an element primitive.');
      }
    });
  }
  async execute(c: ParsedNativeCommand, op: OperationContext): Promise<Record<string, unknown>> {
    const page = this.host.page(), time = { timeout: op.timeoutMs, signal: op.signal };
    op.signal.throwIfAborted();
    switch (c.command) {
      case 'navigate': { const url = await this.host.validateURL(c.url); await page.goto(url, { ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) }; }
      case 'navigate_back': await page.goBack({ ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) };
      case 'navigate_forward': await page.goForward({ ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) };
      case 'reload': await page.reload({ ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) };
      case 'click': case 'hover': case 'type': case 'check': case 'select_option':
        return this.executeResolved(c,await this.target(c),op);
      case 'press_key': return c.target || c.ref ? this.executeResolved(c,await this.target(c),op) : this.action(async () => { await page.keyboard.press(c.key); this.noteChooserTrigger(false); });
      case 'fill_form': {
        await Promise.all(c.fields.map(async field => {
          const target = await this.target(field);
          if ('count' in target && await target.count() !== 1) throw new BrowserError('INVALID_ARGUMENT', 'Every form field must resolve to exactly one observed element before filling.');
        }));
        const applied: string[] = [];
        return this.action(async () => {
          for (const field of c.fields) {
            op.signal.throwIfAborted();
            let target: Locator | ElementHandle<Element>;
            try {
              target = await this.target(field);
              if ('count' in target && await target.count() !== 1) throw new BrowserError('INVALID_ARGUMENT', 'Every form field must resolve to exactly one observed element before filling.');
            } catch (error) {
              if (applied.length) throw new BrowserError('STALE_TARGET', `Partially applied fill_form: ${applied.length} of ${c.fields.length} fields filled before the next field became stale. Observe again before retrying.`, { cause: error instanceof Error ? error : undefined });
              throw error;
            }
            if (field.type === 'checkbox' || field.type === 'radio') { if (typeof field.value !== 'boolean') throw new BrowserError('INVALID_ARGUMENT', 'Checkbox/radio values must be boolean.'); await setCheckedOrActivateHiddenCheckable(target, field.value, time); }
            else if (field.type === 'combobox') { if (typeof field.value === 'boolean') throw new BrowserError('INVALID_ARGUMENT', 'Combobox values must be strings.'); await target.selectOption(field.value, time); }
            else { if (typeof field.value !== 'string') throw new BrowserError('INVALID_ARGUMENT', 'Text values must be strings.'); await fillRobust(target, field.value, time); }
            applied.push(field.ref ?? field.target ?? 'field');
          }
        });
      }
      case 'drag': {
        const a = await this.target({ target: c.startTarget, ref: c.startRef, frame: c.frame });
        const b = await this.target({ target: c.endTarget, ref: c.endRef, frame: c.frame });
        return this.action(async () => {
          await a.hover(time);
          await page.mouse.down();
          try {
            await b.hover(time);
            const box = 'count' in b ? await (b as Locator).boundingBox().catch(() => null) : await (b as ElementHandle<Element>).evaluate(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }).catch(() => null);
            if (box && box.width > 0 && box.height > 0) {
              await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
              await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2);
              await b.hover(time);
            }
          } finally { await page.mouse.up(); }
        });
      }
      case 'wait_for': {
        const deadline = performance.now() + op.timeoutMs;
        const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
        if (c.time !== undefined) await delay(c.time * 1000, undefined, { signal: op.signal });
        if (c.frame !== undefined) {
          const frame = page.frames()[c.frame];
          if (!frame || frame.isDetached()) throw new BrowserError('INVALID_ARGUMENT', 'Frame index is not present.');
          if (c.text !== undefined) {
            const text = c.text;
            await waitForCondition(() => frameHasVisibleText(frame, text), deadline, op.signal);
          }
          if (c.textGone !== undefined) {
            const textGone = c.textGone;
            await waitForCondition(async () => !(await frameHasVisibleText(frame, textGone)), deadline, op.signal);
          }
          if (c.target !== undefined) await frame.locator(c.target).waitFor({ timeout: remaining(), signal: op.signal, state: c.state ?? 'visible' });
          return { status: 'complete', reason: 'verified' };
        }
        if (c.text !== undefined) {
          const text = c.text;
          await waitForCondition(async () => {
            for (const frame of attachedFrames(page)) {
              if (await frameHasVisibleText(frame, text)) return true;
            }
            return false;
          }, deadline, op.signal);
        }
        if (c.textGone !== undefined) {
          const textGone = c.textGone;
          await waitForCondition(async () => {
            for (const frame of attachedFrames(page)) {
              if (await frameHasVisibleText(frame, textGone)) return false;
            }
            return true;
          }, deadline, op.signal);
        }
        if (c.target !== undefined) {
          const selector = c.target;
          const state = c.state ?? 'visible';
          const wantPresent = state === 'visible' || state === 'attached';
          await waitForCondition(async () => {
            for (const frame of attachedFrames(page)) {
              const matched = await frameMatchesTarget(frame, selector, state);
              if (wantPresent && matched) return true;
              if (!wantPresent && matched) return false;
            }
            return !wantPresent;
          }, deadline, op.signal);
        }
        return { status: 'complete', reason: 'verified' };
      }
      case 'tabs': {
        const pages = this.context.pages();
        if (c.action === 'new') { this.host.assertCanSwitchPage?.(); const url = c.url !== undefined ? await this.host.validateURL(c.url) : undefined; const created = await this.context.newPage(); await this.host.select(created); if (url !== undefined) await created.goto(url, { ...time, waitUntil: 'domcontentloaded' }); }
        if (c.action === 'select') { const selected = pages[c.index!]; if (!selected) throw new BrowserError('INVALID_ARGUMENT', 'Tab index is not present.'); if (selected !== page) this.host.assertCanSwitchPage?.(selected); await this.host.select(selected); }
        if (c.action === 'close') { const selected = c.index === undefined ? page : pages[c.index]; if (!selected) throw new BrowserError('INVALID_ARGUMENT', 'Tab index is not present.'); if (selected === page) { this.host.assertCanSwitchPage?.(); const replacement = pages.find(p => p !== selected) ?? await this.context.newPage(); await this.host.select(replacement); } await selected.close(); }
        return { tabs: await Promise.all(this.context.pages().map(async (p, index) => ({ index, pageId: this.pageId(p), selected: p === this.host.page(), url: publicURL(p.url()), title: await p.title() }))) };
      }
      case 'frames': return { frames: await Promise.all(page.frames().map(async (f, index) => ({ index, name: f.name(), url: publicURL(f.url()), title: await f.title() }))) };
      case 'handle_dialog': return this.handleDialog(c.accept, c.promptText);
      case 'file_upload': {
        const paths = await Promise.all(c.paths.map(p => this.files.input(p)));
        if (c.target || c.ref) await (await this.target(c)).setInputFiles(paths, time);
        else await this.takeChooser().setFiles(paths, time);
        return { status: 'executed', count: paths.length };
      }
      case 'downloads': {
        const selected = this.scoped(this.downloads), describe = ({ id, pageId, navigation, download: d }: typeof selected[number]) => ({ id, pageId, navigation, filename: d.suggestedFilename(), url: publicURL(d.url()) });
        if (c.action === 'list') return { downloads: c.allTabs ? this.downloads.map(describe) : selected.map((d, index) => ({ index, ...describe(d) })) };
        const d = (c.id !== undefined ? this.downloads.find(entry => entry.id === c.id) : selected[c.index!])?.download; if (!d) throw new BrowserError('INVALID_ARGUMENT', 'Download id or index is not present.');
        if (c.action === 'cancel') { await d.cancel(); return { status: 'cancelled' }; }
        const path = await this.files.outputPath(c.filename ?? `${randomUUID()}.download`); await d.saveAs(path); return { path };
      }
      case 'take_screenshot': {
        const target = c.target || c.ref ? await this.target(c) : page;
        const data = await target.screenshot({ ...time, type: c.type, ...(c.type === 'jpeg' && c.quality !== undefined ? { quality: c.quality } : {}), ...(target === page ? { fullPage: c.fullPage } : {}) });
        const path = c.filename ? await this.files.write(data, c.filename, c.type) : undefined;
        return { mimeType: c.type === 'jpeg' ? 'image/jpeg' : 'image/png', data: data.toString('base64'), ...(path ? { path } : {}) };
      }
      case 'pdf': { const data = await page.pdf({ format: c.format, printBackground: c.printBackground }); return { path: await this.files.write(data, c.filename, 'pdf') }; }
      case 'resize': await page.setViewportSize({ width: c.width, height: c.height }); return { width: c.width, height: c.height };
      case 'console_messages': { const levels = c.level === 'error' ? ['error'] : c.level === 'warning' ? ['error', 'warning', 'warn'] : undefined; return { messages: this.scoped(this.messages, c.allTabs, c.clear).filter(m => !levels || levels.includes(m.type)) }; }
      case 'network_requests': return { requests: this.scoped(this.requests, c.allTabs, c.clear) };
      case 'evaluate': {
        if (!this.config.allowEvaluate) throw new BrowserError('CAPABILITY_DISABLED', 'Page evaluation requires allowEvaluate / --caps evaluate.');
        const value = await page.evaluate(`(${c.function})(${JSON.stringify(c.arg ?? null)})`);
        return { value: value ?? null };
      }
      case 'init_script': {
        if (!this.config.allowEvaluate) throw new BrowserError('CAPABILITY_DISABLED', 'Init scripts require allowEvaluate / --caps evaluate.');
        await this.context.addInitScript({ content: c.script }); return { status: 'installed' };
      }
      case 'storage': {
        const value = await page.evaluate(({ area, action, name, value }) => {
          const storage = area === 'local' ? localStorage : sessionStorage;
          if (action === 'get') return storage.getItem(name!);
          if (action === 'set') storage.setItem(name!, value!);
          if (action === 'delete') storage.removeItem(name!);
          if (action === 'clear') storage.clear();
          if (action === 'list') return Object.fromEntries(Array.from({ length: storage.length }, (_, i) => { const key = storage.key(i)!; return [key, storage.getItem(key)]; }));
          return null;
        }, c);
        return { value };
      }
      case 'cookies': {
        if (c.action === 'add') await this.context.addCookies(c.cookies!);
        if (c.action === 'clear') await this.context.clearCookies();
        return c.action === 'list' ? { cookies: await this.context.cookies(c.urls) } : { status: 'executed' };
      }
      case 'storage_state': return { path: await this.files.write(JSON.stringify(await this.context.storageState()), c.filename, 'json') };
      case 'trace': {
        if (c.action === 'start') { await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false }); this.traceStarted = true; return { status: 'recording' }; }
        if (!this.traceStarted) throw new BrowserError('NO_TRACE', 'This session did not start a trace.');
        const path = await this.files.outputPath(c.filename ?? `${randomUUID()}.zip`); await this.context.tracing.stop({ path }); this.traceStarted = false; return { path };
      }
      case 'route': {
        const previous = this.routes.get(c.pattern); if (previous) { await this.context.unroute(c.pattern, previous); this.routes.delete(c.pattern); }
        if (c.action !== 'remove') { const handler = async (r: Route) => { if (c.action === 'abort') await r.abort(); else await r.fulfill({ status: c.status ?? 200, contentType: c.contentType, body: c.body ?? '' }); }; await this.context.route(c.pattern, handler); this.routes.set(c.pattern, handler); }
        return { status: c.action === 'remove' ? 'removed' : 'installed' };
      }
      case 'mouse': {
        if (c.action === 'move') await page.mouse.move(c.x!, c.y!);
        if (c.action === 'click') return this.action(async () => {
          const direct = (!c.button || c.button === 'left') && await page.evaluate(({ x, y }) => {
            const el = document.elementFromPoint(x, y);
            if (!el) return false;
            const control = el instanceof HTMLLabelElement ? el.control : (el.closest('label')?.control ?? el);
            return el.isConnected
              && control instanceof HTMLInputElement
              && control.type.toLowerCase() === 'file'
              && control.isConnected
              && !control.matches(':disabled');
          }, { x: c.x!, y: c.y! }).catch(() => false);
          await page.mouse.click(c.x!, c.y!, { button: c.button });
          this.noteChooserTrigger(direct);
        });
        if (c.action === 'down') await page.mouse.down({ button: c.button });
        if (c.action === 'up') await page.mouse.up({ button: c.button });
        if (c.action === 'wheel') await page.mouse.wheel(c.deltaX ?? 0, c.deltaY ?? 0);
        return { status: 'executed' };
      }
      case 'assert': {
        const t = c.target || c.ref ? await this.target(c) : undefined;
        const actual = async () => {
          op.signal.throwIfAborted();
          switch (c.property) {
            case 'url': return page.url(); case 'title': return page.title();
            case 'visible': return t!.isVisible(); case 'hidden': return !(await t!.isVisible());
            case 'enabled': return t!.isEnabled(); case 'checked': return ('count' in t! ? (t as Locator).evaluate(el => el instanceof HTMLInputElement && el.type === 'checkbox' && el.indeterminate ? 'mixed' : el instanceof HTMLInputElement ? el.checked : undefined) : (t as ElementHandle<Element>).evaluate(el => el instanceof HTMLInputElement && el.type === 'checkbox' && el.indeterminate ? 'mixed' : el instanceof HTMLInputElement ? el.checked : undefined));
            case 'text': return t!.textContent(); case 'value': return readNativeValue(t!);
            case 'count': return 'count' in t! ? (t as Locator).count() : (await (t as ElementHandle<Element>).evaluate(e => e.isConnected)) ? 1 : 0;
          }
        };
        if (!await poll(actual, c.expected ?? true, Math.min(op.timeoutMs, 5000), op.signal)) throw new BrowserError('ASSERTION_FAILED', `Native ${c.property} assertion did not match the expected value.`);
        return { status: 'complete', reason: 'verified' };
      }
    }
  }
}
