import type { Page } from 'playwright-core';

/**
 * Injects or clears temporary live CSS patches without rebuilding or reloading the page,
 * enabling a 50ms hypothesize -> preview_css -> design_audit verification loop.
 */
export async function applyPreviewCss(
  page: Page,
  request: { action: 'apply' | 'clear'; css?: string; id?: string },
): Promise<{ status: 'applied' | 'cleared'; id: string; activeCount: number }> {
  const id = request.id?.trim() || 'default';
  return page.evaluate(({ action, css, patchId }) => {
    const attr = 'data-jev-preview-css';
    const selector = `style[${attr}="${patchId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
    if (action === 'clear') {
      if (patchId === 'all') {
        document.querySelectorAll(`style[${attr}]`).forEach(el => el.remove());
      } else {
        document.querySelector(selector)?.remove();
      }
      return { status: 'cleared' as const, id: patchId, activeCount: document.querySelectorAll(`style[${attr}]`).length };
    }
    let style = document.querySelector<HTMLStyleElement>(selector);
    if (!style) {
      style = document.createElement('style');
      style.setAttribute(attr, patchId);
      document.head.appendChild(style);
    }
    style.textContent = css ?? '';
    return { status: 'applied' as const, id: patchId, activeCount: document.querySelectorAll(`style[${attr}]`).length };
  }, { action: request.action, css: request.css, patchId: id });
}
