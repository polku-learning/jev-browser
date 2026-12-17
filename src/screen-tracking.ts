import type { Frame, Page, Request } from 'playwright-core';

export interface Tracking {
  page: Page;
  generation: number;
  navigations: Set<Request>;
  waiters: Set<() => void>;
  pendingPopups: Set<Promise<void>>;
  confirmedPopups: WeakSet<Page>;
  inputActive: boolean;
  detached: boolean;
  interrupt?: AbortController;
  popup?: Page;
  fileChooser?: boolean;
  crashed?: boolean;
  detach: () => void;
}

const isBlankUrl = (url: string): boolean => url === '' || url === 'about:blank';

export function trackPage(page: Page): Tracking {
  const context = page.context();
  const tracking: Tracking = {
    page,
    generation: 0,
    navigations: new Set(),
    waiters: new Set(),
    pendingPopups: new Set(),
    confirmedPopups: new WeakSet(),
    inputActive: false,
    detached: false,
    detach: () => {
      tracking.detached = true;
      context.off('page', onContextPage);
      page.off('framenavigated', onNavigation);
      page.off('request', onRequest);
      page.off('requestfinished', onRequestFinished);
      page.off('requestfailed', onRequestFailed);
      page.off('popup', onPopup);
      page.off('filechooser', onFileChooser);
      page.off('crash', onCrash);
      page.off('download', onDownload);
    },
  };
  const wake = () => {
    for (const waiter of tracking.waiters) waiter();
  };
  const recordPopup = (popup: Page) => {
    if (tracking.detached || popup.isClosed()) return;
    tracking.popup = popup;
    tracking.interrupt?.abort();
  };
  // Subframe content can change like any other page content; only a main-frame navigation replaces the observed document.
  // A history update that keeps the URL, with no navigation request pending, leaves the same document at the same address:
  // frameworks call history.replaceState with the current URL, e.g. on scroll. A reload keeps the URL but has a request.
  let url = page.mainFrame().url();
  const onNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    const previous = url;
    url = frame.url();
    if (url === previous && !tracking.navigations.size) return;
    tracking.generation++;
    tracking.navigations.clear();
    tracking.interrupt?.abort();
    wake();
  };
  const settled = (request: Request | null) => {
    if (request && tracking.navigations.delete(request)) wake();
  };
  const onRequest = (request: Request) => {
    settled(request.redirectedFrom());
    try {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) tracking.navigations.add(request);
    } catch {
      /* A subframe navigation request can precede its Frame. */
    }
  };
  // A finished response is not yet a committed document: some engines report the body before the commit.
  // It stays pending until framenavigated, a redirect, a download or failure, unless its status never commits.
  const onRequestFinished = (request: Request) => {
    if (tracking.navigations.has(request)) {
      void request.response().then(
        response => {
          if (!response || [204, 205].includes(response.status())) settled(request);
        },
        () => settled(request),
      );
    }
  };
  const onRequestFailed = (request: Request) => settled(request);
  const onDownload = () => {
    tracking.navigations.clear();
    wake();
  };
  const onContextPage = (candidate: Page) => {
    if (tracking.detached || candidate === page || candidate.isClosed()) return;
    const duringInput = tracking.inputActive;
    const check = candidate
      .opener()
      .then(
        opener => {
          if (tracking.detached || candidate.isClosed()) return;
          if (opener === page || (opener === null && duringInput)) recordPopup(candidate);
        },
        () => undefined,
      )
      .finally(() => {
        tracking.pendingPopups.delete(check);
      });
    tracking.pendingPopups.add(check);
  };
  const onPopup = (popup: Page) => {
    tracking.confirmedPopups.add(popup);
    recordPopup(popup);
  };
  const onFileChooser = () => {
    if (tracking.detached) return;
    tracking.fileChooser = true;
    tracking.interrupt?.abort();
  };
  const onCrash = () => {
    tracking.crashed = true;
  };
  context.on('page', onContextPage);
  page.on('framenavigated', onNavigation);
  page.on('request', onRequest);
  page.on('requestfinished', onRequestFinished);
  page.on('requestfailed', onRequestFailed);
  page.on('popup', onPopup);
  page.on('filechooser', onFileChooser);
  page.on('crash', onCrash);
  page.on('download', onDownload);
  return tracking;
}

export async function waitForPendingPopups(tracking: Tracking | undefined, signal?: AbortSignal): Promise<void> {
  if (!tracking || !tracking.pendingPopups.size) return;
  while (tracking.pendingPopups.size) {
    signal?.throwIfAborted();
    const pending = Promise.all([...tracking.pendingPopups]);
    if (!signal) {
      await pending;
      continue;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
}

export async function waitForPopupNavigation(opener: Page, popup: Page, signal: AbortSignal): Promise<void> {
  if (popup.isClosed() || !isBlankUrl(popup.url())) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      popup.off('framenavigated', onNav);
      popup.off('close', onDone);
      opener.off('popup', onPopup);
      signal.removeEventListener('abort', onAbort);
    };
    const onDone = () => {
      finish();
      resolve();
    };
    const onNav = (frame: Frame) => {
      if (frame === popup.mainFrame() && !isBlankUrl(frame.url())) onDone();
    };
    const onPopup = (candidate: Page) => {
      if (candidate === popup) onDone();
    };
    const onAbort = () => {
      finish();
      reject(signal.reason);
    };
    popup.on('framenavigated', onNav);
    popup.on('close', onDone);
    opener.on('popup', onPopup);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (popup.isClosed() || !isBlankUrl(popup.url())) onDone();
  });
}
