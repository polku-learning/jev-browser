import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { actionCandidates } from '../dist/actions.js';
import { inputAction } from '../dist/bindings.js';
import { JevBrowser } from '../dist/browser.js';
import { NativeBrowser } from '../dist/native.js';
import { parseNative } from '../dist/native-schemas.js';

/** Minimal synthetic DOM environment to execute the real bundled JevDOM in Node. */
function createDomSandbox() {
  class FakeNode {
    constructor(nodeType, textContent = '') {
      this.nodeType = nodeType;
      this.ELEMENT_NODE = 1;
      this.TEXT_NODE = 3;
      this.textContent = textContent;
      this.nodeValue = textContent;
      this.parentElement = null;
      this.parentNode = null;
      this.childNodes = [];
      this.isConnected = true;
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tagName, attrs = {}, children = []) {
      super(1, '');
      this.tagName = tagName.toUpperCase();
      this.localName = tagName.toLowerCase();
      this.id = attrs.id ?? '';
      this._attrs = new Map(Object.entries(attrs));
      this.children = [];
      this.shadowRoot = null;
      this.isContentEditable = false;
      for (const child of children) this.append(child);
    }
    append(child) {
      const node = typeof child === 'string' ? new FakeNode(3, child) : child;
      node.parentNode = this;
      node.parentElement = this;
      this.childNodes.push(node);
      if (node instanceof FakeElement) this.children.push(node);
      return this;
    }
    getAttribute(name) {
      return this._attrs.has(name) ? String(this._attrs.get(name)) : null;
    }
    getAttributeNode(name) {
      return this._attrs.has(name) ? { value: String(this._attrs.get(name)) } : null;
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    getClientRects() {
      return [{ width: 100, height: 20 }];
    }
    getBoundingClientRect() {
      return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 };
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const s = part.trim();
        if (s === ':disabled') return this.hasAttribute('disabled');
        if (s === '[required]') return this.hasAttribute('required');
        if (s === '[readonly]') return this.hasAttribute('readonly');
        const attrEq = /^\[([\w-]+)="?([^"\]]+)"?\]$/.exec(s);
        if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
        const tagOnly = /^[a-z0-9]+$/i.exec(s);
        if (tagOnly) return this.tagName === tagOnly[0].toUpperCase();
        return false;
      });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (selector === '*' || child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  class FakeHTMLElement extends FakeElement {}
  class FakeHTMLSlotElement extends FakeHTMLElement {}
  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLTextAreaElement extends FakeHTMLElement {}
  class FakeHTMLSelectElement extends FakeHTMLElement {}
  class FakeHTMLOptGroupElement extends FakeHTMLElement {}
  class FakeHTMLAnchorElement extends FakeHTMLElement {}
  class FakeShadowRoot extends FakeNode {}

  const el = (tag, attrs = {}, children = []) => new FakeHTMLElement(tag, attrs, children);
  return {
    el,
    async load(bodyChildren, title = 'Test') {
      const bundle = await readFile(resolve('dist/dom.bundle.cjs'), 'utf8');
      const body = el('body', {}, bodyChildren);
      const docEl = el('html', {}, [body]);
      const doc = {
        defaultView: null,
        title,
        body,
        documentElement: docEl,
        readyState: 'complete',
        forms: [],
        activeElement: body,
        hasFocus: () => true,
        querySelector: sel => docEl.querySelector(sel),
        querySelectorAll: sel => docEl.querySelectorAll(sel),
        getElementById: id => docEl.querySelectorAll('*').find(n => n.id === id) ?? null,
      };
      const win = {
        document: doc,
        location: { href: 'https://example.test/' },
        getComputedStyle: () => ({
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          width: '100px',
          height: '20px',
          overflow: 'visible',
          overflowX: 'visible',
          overflowY: 'visible',
          position: 'static',
          clip: 'auto',
          clipPath: 'none',
          whiteSpace: 'normal',
          content: 'none',
          getPropertyValue: prop => (prop === 'content' ? 'none' : ''),
        }),
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
        Element: FakeElement,
        HTMLElement: FakeHTMLElement,
        HTMLSlotElement: FakeHTMLSlotElement,
        HTMLInputElement: FakeHTMLInputElement,
        HTMLTextAreaElement: FakeHTMLTextAreaElement,
        HTMLSelectElement: FakeHTMLSelectElement,
        HTMLOptGroupElement: FakeHTMLOptGroupElement,
        HTMLAnchorElement: FakeHTMLAnchorElement,
        ShadowRoot: FakeShadowRoot,
      };
      doc.defaultView = win;
      const setOwner = n => { n.ownerDocument = doc; for (const c of n.childNodes) setOwner(c); };
      setOwner(docEl);
      const ctx = vm.createContext({ ...win, window: win, globalThis: win });
      vm.runInContext(bundle, ctx);
      return { JevDOM: ctx.JevDOM, doc, body };
    },
  };
}

test('#285: readFrameContent scopes headings to selectReadRoot and excludes 20 auxiliary headings while diagnoseFrame keeps full-page headings', async () => {
  const dom = createDomSandbox();
  const auxHeadings = Array.from({ length: 20 }, (_, i) => dom.el('h2', {}, [`Sidebar Item ${i + 1}`]));
  const aside = dom.el('aside', {}, auxHeadings);
  const main = dom.el('main', {}, [
    dom.el('h1', {}, ['Schedule']),
    dom.el('p', {}, ['Main schedule details']),
    dom.el('nav', {}, [dom.el('h2', {}, ['In-Main Nav Heading'])]),
  ]);
  const { JevDOM } = await dom.load([aside, main], 'Schedule Page');

  const content = JevDOM.readFrameContent();
  assert.deepEqual([...content.headings], ['Schedule']);
  assert.match(content.text, /# Schedule/);
  assert.match(content.text, /Main schedule details/);
  assert.doesNotMatch(content.text, /Sidebar Item|In-Main Nav Heading/);

  const diag = JevDOM.diagnoseFrame();
  assert.equal(diag.headings.length, 10);
  assert.equal(diag.headings[0], 'Sidebar Item 1');
});

test('#281: native schemas and runtime reject simultaneous target and ref across element commands and drag endpoints', async () => {
  assert.equal(parseNative({ command: 'click', ref: 'r1_e0_0' }).ref, 'r1_e0_0');
  assert.equal(parseNative({ command: 'click', target: '#student-b' }).target, '#student-b');

  for (const cmd of [
    { command: 'click', ref: 'r1_e0_0', target: '#student-b' },
    { command: 'hover', ref: 'r1_e0_0', target: '#student-b' },
    { command: 'type', ref: 'r1_e0_0', target: '#student-b', text: 'hi' },
    { command: 'check', ref: 'r1_e0_0', target: '#student-b', checked: true },
    { command: 'select_option', ref: 'r1_e0_0', target: '#student-b', values: ['a'] },
    { command: 'press_key', ref: 'r1_e0_0', target: '#student-b', key: 'Enter' },
    { command: 'file_upload', ref: 'r1_e0_0', target: '#student-b', paths: ['a.txt'] },
    { command: 'take_screenshot', ref: 'r1_e0_0', target: '#student-b' },
    { command: 'assert', ref: 'r1_e0_0', target: '#student-b', property: 'visible' },
    { command: 'fill_form', fields: [{ ref: 'r1_e0_0', target: '#student-b', type: 'textbox', value: 'x' }] },
    { command: 'drag', startRef: 'r1_e0_0', startTarget: '#a', endTarget: '#b' },
    { command: 'drag', startTarget: '#a', endRef: 'r1_e0_1', endTarget: '#b' },
  ]) {
    assert.throws(() => parseNative(cmd), err => err.code === 'INVALID_ARGUMENT', `Expected INVALID_ARGUMENT for ${cmd.command}`);
  }

  assert.equal(parseNative({ command: 'drag', startRef: 'r1_e0_0', endTarget: '#b' }).startRef, 'r1_e0_0');

  // Runtime guard in BrowserEvents.target() also rejects simultaneous target+ref if called directly.
  const fakeContext = { on() {}, off() {}, pages: () => [] };
  const fakePage = { on() {}, off() {}, isClosed: () => false, context: () => fakeContext };
  const nb = new NativeBrowser(
    { page: () => fakePage, resolve: async () => { throw new Error('should not resolve'); }, validateURL: async u => u, select: async () => {} },
    {},
  );
  await assert.rejects(
    nb.execute({ command: 'click', ref: 'r1_e0_0', target: '#student-b' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 }),
    err => err.code === 'INVALID_ARGUMENT' && /not both/i.test(err.message),
  );
});

test('#269: menuitemcheckbox and menuitemradio preserve checked state in DOM observe/readSemanticText, actionCandidates, and inputAction', async () => {
  const dom = createDomSandbox();
  const cbOn = dom.el('button', { role: 'menuitemcheckbox', 'aria-checked': 'true', 'aria-label': 'Show gridlines' }, ['Show gridlines']);
  const cbOff = dom.el('button', { role: 'menuitemcheckbox', 'aria-checked': 'false', 'aria-label': 'Snap to grid' }, ['Snap to grid']);
  const cbMixed = dom.el('button', { role: 'menuitemcheckbox', 'aria-checked': 'mixed', 'aria-label': 'Mixed layers' }, ['Mixed layers']);
  const radioOn = dom.el('button', { role: 'menuitemradio', 'aria-checked': 'true', 'aria-label': 'Theme Light' }, ['Theme Light']);
  const radioOff = dom.el('button', { role: 'menuitemradio', 'aria-checked': 'false', 'aria-label': 'Theme Dark' }, ['Theme Dark']);
  const { JevDOM } = await dom.load([dom.el('div', { role: 'menu' }, [cbOn, cbOff, cbMixed, radioOn, radioOff])]);

  const obs = JevDOM.observe({ maxElements: 50, maxTexts: 50 });
  const byName = Object.fromEntries(obs.elements.map(e => [e.info.name, e.info]));
  assert.equal(byName['Show gridlines'].checked, true);
  assert.equal(byName['Snap to grid'].checked, false);
  assert.equal(byName['Mixed layers'].checked, 'mixed');
  assert.equal(byName['Theme Light'].checked, true);
  assert.equal(byName['Theme Dark'].checked, false);

  const checkedTexts = obs.texts.filter((_, i) => obs.textKinds[i] === 'checked');
  assert.equal(checkedTexts.find(t => t.text === 'Show gridlines')?.value, true);
  assert.equal(checkedTexts.find(t => t.text === 'Theme Dark')?.value, false);
  assert.equal(JevDOM.readSemanticText(cbOn, 'checked')?.value, true);
  assert.equal(JevDOM.readSemanticText(radioOff, 'checked')?.value, false);

  const snapshot = {
    id: 's1', url: 'https://example.test', title: 'Menu',
    elements: obs.elements.map((e, i) => ({ ...e.info, id: `r1_e0_${i}`, frame: 0 })),
    texts: [], truncated: false, truncatedElements: false, truncatedTexts: false,
    scroll: { y: 0, maxY: 0, height: 600 },
  };
  const candidates = [...actionCandidates(snapshot, {}, 50).values()];
  assert.equal(candidates.find(c => c.target?.name === 'Show gridlines')?.kind, 'uncheck');
  assert.equal(candidates.find(c => c.target?.name === 'Snap to grid')?.kind, 'check');
  assert.equal(candidates.find(c => c.target?.name === 'Mixed layers')?.kind, 'click');
  assert.equal(candidates.find(c => c.target?.name === 'Theme Light'), undefined);
  assert.equal(candidates.find(c => c.target?.name === 'Theme Dark')?.kind, 'check');

  const radioInfo = snapshot.elements.find(e => e.name === 'Theme Light');
  const cbInfo = snapshot.elements.find(e => e.name === 'Show gridlines');
  assert.equal(inputAction({ path: 'theme', label: 'Theme', value: false, applied: false }, radioInfo), undefined);
  assert.equal(inputAction({ path: 'theme', label: 'Theme', value: true, applied: false }, radioInfo)?.action.kind, 'check');
  assert.equal(inputAction({ path: 'grid', label: 'Grid', value: false, applied: false }, cbInfo)?.action.kind, 'uncheck');
});

test('#266: native assert property:value rejects <select multiple> and preserves single <select> exact value', async () => {
  class MockSelectElement {
    constructor(multiple, value) {
      this.multiple = multiple;
      this.value = value;
    }
  }
  const prevSelect = globalThis.HTMLSelectElement;
  const prevHTML = globalThis.HTMLElement;
  globalThis.HTMLSelectElement = MockSelectElement;
  globalThis.HTMLElement = class {};
  try {
    const fakeContext = { on() {}, off() {}, pages: () => [] };
    const fakePage = { on() {}, off() {}, isClosed: () => false, context: () => fakeContext };
    const makeHandle = sel => ({
      evaluate: async fn => fn(sel),
      inputValue: async () => sel.value,
    });
    const multiHandle = makeHandle(new MockSelectElement(true, 'math'));
    const singleHandle = makeHandle(new MockSelectElement(false, 'math'));
    const nb = new NativeBrowser(
      {
        page: () => fakePage,
        resolve: async target => (target === '#multi' ? multiHandle : singleHandle),
        validateURL: async u => u,
        select: async () => {},
      },
      {},
    );
    await assert.rejects(
      nb.execute({ command: 'assert', target: '#multi', property: 'value', expected: 'math' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 }),
      err => err.code === 'INVALID_ARGUMENT' && /select multiple/i.test(err.message),
    );
    const single = await nb.execute(
      { command: 'assert', target: '#single', property: 'value', expected: 'math' },
      { signal: AbortSignal.timeout(5000), timeoutMs: 5000 },
    );
    assert.equal(single.status, 'complete');
  } finally {
    globalThis.HTMLSelectElement = prevSelect;
    globalThis.HTMLElement = prevHTML;
  }
});

test('#265: SDK browser.native take_screenshot honors annotate and ifChanged options via takeScreenshot', async () => {
  const pngBytes = Buffer.from('fake-png-bytes');
  const fakePage = {
    url: () => 'https://example.test/',
    title: async () => 'Shot',
    isClosed: () => false,
    on() {}, off() {},
    frames: () => [],
    context: () => ({ on() {}, off() {}, pages: () => [fakePage], tracing: { stop: async () => {} } }),
    screenshot: async () => pngBytes,
    evaluate: async () => ({ width: 800, height: 600, scrollX: 0, scrollY: 0 }),
  };
  const core = new JevBrowser({ page: fakePage });
  const first = await core.native({ command: 'take_screenshot', ifChanged: true });
  assert.equal(first.unchanged, undefined);
  assert.equal(typeof first.hash, 'string');
  assert.equal(first.data, pngBytes.toString('base64'));

  const second = await core.native({ command: 'take_screenshot', ifChanged: true });
  assert.equal(second.unchanged, true);
  assert.equal(second.hash, first.hash);
  assert.equal(second.data, undefined);
  await core.close();
});


test('#268: native datalist text input exposes list and is filled as free text, not a custom combobox', async () => {
  const dom = createDomSandbox();
  const input = dom.el('input', { name: 'city', list: 'cities', required: '', 'aria-label': 'City', type: 'text' });
  const { JevDOM } = await dom.load([dom.el('form', {}, [input, dom.el('datalist', { id: 'cities' }, [dom.el('option', { value: 'Tokyo' }), dom.el('option', { value: 'Osaka' })])])]);
  const info = JevDOM.describe(input).info;
  assert.equal(info.list, 'cities');
  assert.equal(info.fieldName, 'city');
  const action = inputAction({ path: 'city', label: 'City', value: 'Kanazawa', applied: false }, { ...info, id: 'r1_e0_0', frame: 0, role: 'combobox', tag: 'input', fillable: true });
  assert.equal(action?.action.kind, 'fill');
  assert.equal(action?.value, 'Kanazawa');
});
