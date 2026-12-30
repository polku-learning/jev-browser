import { getNodeRuntime } from './browser/runtime-adapters.js';
import type * as DOM from './dom.js';
import { domSource } from './dom-source.js';
import { BrowserError } from './errors.js';
import type { Frame, JSHandle } from 'playwright-core';

export type DomRuntimeHandle = JSHandle<typeof DOM>;

interface CachedRuntime {
  handle: DomRuntimeHandle;
  url: string;
}

let bundle: string | undefined;
const runtimeCache = new WeakMap<Frame, CachedRuntime>();

const STALE_RUNTIME_ERROR_RE =
  /Execution context was destroyed|Execution context is not available|Cannot find context with specified id|Failed to find execution context with id|Unable to adopt element handle from a different document|JSHandle is disposed|Handle is disposed|belongs to different (?:frame|execution context)|Object with guid .* was not bound/i;

/**
 * A page function built from source text, with the arguments of the Function constructor (params..., body)
 * without compiling it here: Playwright sends `String(fn)` to the page, so only the page evaluates the text.
 * Cloudflare Workers forbid `new Function`.
 */
function pageFunction<R = unknown>(...parts: string[]): (...args: unknown[]) => R {
  const body = parts.pop() ?? '';
  const text = `function (${parts.join(', ')}) {\n${body}\n}`;
  const fn = () => {
    throw new Error('A page function only runs in the page.');
  };
  Object.defineProperty(fn, 'toString', { value: () => text });
  return fn;
}

function source(): string {
  if (bundle !== undefined) return bundle;
  const resolved = domSource ?? getNodeRuntime()?.readDomBundleFallback();
  if (resolved === undefined) {
    throw new BrowserError('CONFIG', 'DOM bundle source is unavailable. Run npm run build.');
  }
  bundle = resolved;
  return bundle;
}

function safeFrameUrl(frame: Frame): string {
  try {
    return frame.url();
  } catch {
    return '';
  }
}

function isStaleRuntimeError(error: unknown, frame: Frame): boolean {
  if (frame.isDetached()) return false;
  return error instanceof Error && STALE_RUNTIME_ERROR_RE.test(error.message);
}

async function invalidateDomRuntime(frame: Frame, staleHandle?: DomRuntimeHandle): Promise<void> {
  const cached = runtimeCache.get(frame);
  if (cached && (!staleHandle || cached.handle === staleHandle)) {
    runtimeCache.delete(frame);
    await cached.handle.dispose().catch(() => undefined);
  } else if (staleHandle) {
    await staleHandle.dispose().catch(() => undefined);
  }
}

async function getDomRuntime(frame: Frame): Promise<DomRuntimeHandle> {
  const currentUrl = safeFrameUrl(frame);
  const cached = runtimeCache.get(frame);
  if (cached) {
    if (cached.url === currentUrl) return cached.handle;
    runtimeCache.delete(frame);
    await cached.handle.dispose().catch(() => undefined);
  }
  // Evaluate JevDOM inside a function-scoped IIFE and return a frozen Playwright-owned JSHandle.
  // Never read or write any JevDOM property on globalThis, window, or document.
  const init = pageFunction<typeof DOM>(`${source()}\nreturn Object.freeze(JevDOM);`);
  const handle = await frame.evaluateHandle(init);
  if (!frame.isDetached()) {
    runtimeCache.set(frame, { handle, url: currentUrl });
  }
  return handle;
}

/**
 * Execute a read-only DOM observation callback with the frame's cached Playwright-owned JSHandle.
 * On stale/destroyed execution context or disposed handle, disposes the old handle, creates a fresh
 * handle for the current document, and retries once.
 */
export async function withDomRuntime<T>(
  frame: Frame,
  fn: (dom: DomRuntimeHandle) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const handle = await getDomRuntime(frame);
  try {
    return await fn(handle);
  } catch (error) {
    signal?.throwIfAborted();
    if (!isStaleRuntimeError(error, frame)) throw error;
    await invalidateDomRuntime(frame, handle);
    signal?.throwIfAborted();
    const fresh = await getDomRuntime(frame);
    return await fn(fresh);
  }
}
