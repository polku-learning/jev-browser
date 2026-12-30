// Bundled once for evaluation in a frame. It contains no model-generated code.
import { computeAccessibleName, getRole } from 'dom-accessibility-api';
import { controlVisible, normalizeText as normalize, parentAcrossShadow, visible, visibleText, withinSemanticRoots } from './dom-visibility.js';
import { normalizeEditableText } from './editable-text.js';

const isEditable = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.isContentEditable;
const editableHost = (el: Element) => isEditable(el) && !(el.parentElement && isEditable(el.parentElement));
const hasEditableDescendant = (el: Element): boolean =>
  Array.from(el.querySelectorAll('[contenteditable]')).some(isEditable);
const PROGRESS_CONTROL_SELECTOR = 'input,textarea,select,button,a,[role="button"],[role="combobox"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="menuitemcheckbox"],[role="menuitemradio"]';
const CHECKABLE_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);
/** Displayed text of a context group without the text of form controls or editors inside it. */
const contextText = (el: Element | null | undefined): string => visibleText(el, { excludeValueHosts: true });
function context(el: Element): string {
  const definition = el.closest('dd');
  const term = definition?.previousElementSibling;
  if (term?.tagName === 'DT') return normalize(`${contextText(term)} ${contextText(definition)}`).slice(0, 500);
  const group = el.closest('tr,[role="row"],li,[role="listitem"]')
    ?? el.closest('fieldset,form,article,section,[role="dialog"]') ?? el.parentElement;
  return normalize(contextText(group)).slice(0, 500);
}
function composedContains(ancestor: Element, descendant: Element): boolean {
  let node: Node | null = descendant;
  while (node) {
    if (node === ancestor) return true;
    if (node instanceof ShadowRoot) node = node.host;
    else if (node instanceof Node && node.parentNode) {
      const parent: Node = node.parentNode;
      if (parent instanceof ShadowRoot) node = parent.host;
      else node = parent;
    } else node = null;
  }
  return false;
}
function composedContextText(el: Element): string {
  const parts: string[] = [];
  const visit = (node: Element) => {
    const text = contextText(node);
    if (text) parts.push(text);
    if (node.shadowRoot) for (const child of node.shadowRoot.children) visit(child as Element);
  };
  visit(el);
  return parts.join(' ');
}
function isFillable(el: Element): boolean {
  if (el instanceof HTMLTextAreaElement || editableHost(el)) return true;
  return el instanceof HTMLInputElement && !['button','checkbox','color','file','hidden','image','radio','range','reset','submit'].includes(el.type);
}
export function effectiveDisabled(el: Element): boolean {
  if (el.matches(':disabled')) return true;
  let node: Element | null = el;
  while (node) {
    const aria = node.getAttribute('aria-disabled');
    if (aria === 'true') return true;
    if (aria === 'false') return false;
    if (node.tagName === 'FIELDSET' && (node as HTMLFieldSetElement).disabled) {
      const firstLegend = node.querySelector(':scope > legend');
      if (!firstLegend || !firstLegend.contains(el)) return true;
    }
    node = parentAcrossShadow(node);
  }
  return false;
}
/** Preserve native and ARIA tri-state values instead of inventing a boolean. */
export function checkedState(el: Element): boolean | 'mixed' | undefined {
  if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type))
    return el.type === 'checkbox' && el.indeterminate ? 'mixed' : el.checked;
  const value = el.getAttribute('aria-checked');
  return value === 'mixed' ? 'mixed' : value === 'true' ? true : value === 'false' ? false : undefined;
}
export function describe(el: Element) {
  const input = el as HTMLInputElement;
  const role = getRole(el) ?? (editableHost(el) ? 'textbox' : '');
  const options = el instanceof HTMLSelectElement ? Array.from(el.options).map((o, index) => ({
    index,
    label: normalize(o.label), value: o.value, selected: o.selected,
    disabled: o.disabled || (o.parentElement instanceof HTMLOptGroupElement && o.parentElement.disabled),
  })) : undefined;
  const info = {
    role,
    name: normalize(computeAccessibleName(el)),
    context: context(el),
    tag: el.tagName.toLowerCase(),
    inputType: el instanceof HTMLInputElement ? input.type : '',
    fieldName: el.getAttribute('name') ?? '',
    popup: el.getAttribute('aria-haspopup') ?? undefined,
    ...(el.tagName === 'INPUT' && el.getAttribute('list') ? { list: el.getAttribute('list')! } : {}),
    controls: (el.getAttribute('aria-controls') ?? el.getAttribute('aria-owns') ?? '').split(/\s+/).filter(Boolean),
    expanded: el.getAttribute('aria-expanded') === 'true',
    ...(role === 'option' ? {listboxId:el.closest('[role="listbox"]')?.id} : {}),
    ...('form' in el && (el as HTMLInputElement).form ? {
      formId: `form${Array.from(document.forms).indexOf((el as HTMLInputElement).form!)}`,
      formName: computeAccessibleName((el as HTMLInputElement).form!),
    } : {}),
    required: el.matches('[required],[aria-required="true"]'),
    disabled: effectiveDisabled(el),
    readOnly: el.matches('[readonly],[aria-readonly="true"]'),
    fillable: isFillable(el),
    ...(CHECKABLE_ROLES.has(role) ? { checked: checkedState(el) } : {}),
    ...(isFillable(el)
      ? { filled: el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value.length > 0 : normalize(normalizeEditableText(el.textContent)).length > 0 } : {}),
    ...(options ? { options, multiple: (el as HTMLSelectElement).multiple } : {}),
  };
  // Exclude mutable input values and unrelated layout; include row identity and actual destinations.
  const signature = JSON.stringify([info.role, info.name, info.context, info.tag, info.inputType, info.fieldName, info.formName, info.controls, info.listboxId,
    el instanceof HTMLAnchorElement ? el.href : el.getAttribute('href'), el.getAttribute('formaction'), (el as HTMLButtonElement).form?.action,
    info.multiple, info.options?.map(o => [o.label, o.value, o.disabled, ...(info.multiple ? [o.selected] : [])]), info.disabled, info.readOnly, info.fillable]);
  return { info, signature, connected: el.isConnected, visible: controlVisible(el) };
}
const maxTextLength = 700;
/** Longer displayed text is kept as a shortened source rather than dropped; it never splits a surrogate pair. */
const shortened = (text: string) => text.length <= maxTextLength ? text : text.slice(0, /[\uD800-\uDBFF]/.test(text[maxTextLength - 1]!) ? maxTextLength - 1 : maxTextLength);
/** The same visible text eligibility drives observation and progress waits. */
function observedText(el: Element, role: string): string | undefined {
  if (['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','HEAD','META','TITLE','LINK','INPUT','TEXTAREA','SELECT','OPTION'].includes(el.tagName) || isEditable(el)) return;
  const hasOwnText = Array.from(el.childNodes).some(n => n.nodeType === Node.TEXT_NODE && normalize(n.textContent));
  const semanticText = ['heading','cell','rowheader','columnheader','definition','term','status','alert'].includes(role) || ['P','DD','DT','TD','TH','OUTPUT'].includes(el.tagName);
  if (!hasOwnText && !semanticText) return;
  const text = visibleText(el);
  if (text.trim() && !el.querySelector('input,textarea,select') && !hasEditableDescendant(el)) return text;
}

/** Fixed read-only browser predicate used for local progress waits, never model-authored. */
let domMutationEpoch = 0;
let domObserverInstalled = false;
let lastProgressCheck: { previous: string; href: string; epoch: number; skips: number } | undefined;

function ensureMutationTracker(): void {
  if (domObserverInstalled || typeof MutationObserver === 'undefined' || !document.documentElement) return;
  domObserverInstalled = true;
  const bump = () => { domMutationEpoch++; };
  try {
    const mo = new MutationObserver(bump);
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener('input', bump, { capture: true, passive: true });
    document.addEventListener('change', bump, { capture: true, passive: true });
  } catch { /* ignore restricted documents */ }
}

export function progressChanged(previous?: string, scopedRoots?: Element[]): string | boolean {
  ensureMutationTracker();
  // O(1) fast-path: skip full 6000-node scan when no DOM/input mutations occurred since last identical check
  // (still perform a full safety rescan every 5th poll to catch JS-only property or shadow-DOM mutations).
  if (previous !== undefined && lastProgressCheck && lastProgressCheck.previous === previous && lastProgressCheck.href === location.href && lastProgressCheck.epoch === domMutationEpoch && lastProgressCheck.skips < 4 && (!scopedRoots || scopedRoots.every(r => r.isConnected))) {
    lastProgressCheck.skips++;
    return false;
  }
  // A scoped observation watches only its own roots; a replaced or removed root is itself a change.
  const roots: (Element | Document | ShadowRoot)[] = scopedRoots ? [...scopedRoots] : [document];
  const parts: unknown[] = [location.href, ...(scopedRoots ? [scopedRoots.map(root => root.isConnected)] : [])];
  const visited = new Set<Element>();
  let scanned = 0;
  for (const root of roots) for (const el of root instanceof Element ? [root, ...root.querySelectorAll('*')] : root.querySelectorAll('*')) {
    if (visited.has(el)) continue;
    visited.add(el);
    if (++scanned > 6000) break;
    if (el.shadowRoot) roots.push(el.shadowRoot);
    const isVisible = visible(el);
    const isControl = isVisible || controlVisible(el);
    if (!isControl) continue;
    const evidence = isVisible ? observedText(el,getRole(el) ?? '') : undefined;
    if (evidence !== undefined) parts.push(['evidence',shortened(evidence)]);
    if (el.matches(PROGRESS_CONTROL_SELECTOR) || isEditable(el))
      parts.push([el.tagName,el.getAttribute('name'),el.getAttribute('aria-label'),effectiveDisabled(el),checkedState(el),el instanceof HTMLAnchorElement?el.href:null,el instanceof HTMLSelectElement ? Array.from(el.options,o=>[o.value,o.label,o.disabled,o.selected]) : visibleText(el)]);
    else if (isVisible && el.matches('h1,h2,h3,[role="status"],[role="alert"],[aria-busy],article,tbody tr,[role="row"]'))
      parts.push([el.tagName,el.getAttribute('role'),el.getAttribute('aria-busy'),visibleText(el).slice(0,1000)]);
  }
  const key=JSON.stringify(parts);
  if (previous !== undefined) {
    if (key === previous) lastProgressCheck = { previous, href: location.href, epoch: domMutationEpoch, skips: 0 };
    else lastProgressCheck = undefined;
    return key !== previous;
  }
  return key;
}
const actionableRoles = new Set(['button','link','textbox','searchbox','checkbox','radio','switch','combobox','listbox','menuitem','menuitemcheckbox','menuitemradio','tab','option']);
export type SemanticTextKind = 'text' | 'href' | 'checked';
export function observe(options: { maxElements: number; maxTexts: number; maxHrefs?: number }, scopedRoots?: Element[], explicitRecords?: Element[], excludedRoots?: Element[]) {
  const nodes: Element[] = [];
  const elements: ReturnType<typeof describe>[] = [];
  const texts: { text: string; context: string; role: string; value?: boolean | 'mixed'; attribute?: string; truncated?: boolean }[] = [];
  const textNodes: Element[] = [];
  const textKinds: SemanticTextKind[] = [];
  // Link URLs have their own budget so they never crowd displayed text out of maxTexts.
  let truncatedElements = false, truncatedTexts = false, scanned = 0, displayed = 0, hrefs = 0;
  const maxHrefs = options.maxHrefs ?? options.maxTexts;
  const roots: (Element | Document | ShadowRoot)[] = scopedRoots ? [...scopedRoots] : [document];
  const visited = new Set<Element>();
  const singlePassChange = !excludedRoots?.length && (!scopedRoots || scopedRoots.length > 0);
  const changeParts: unknown[] = singlePassChange ? [location.href, ...(scopedRoots?.length ? [scopedRoots.map(root => root.isConnected)] : [])] : [];
  for (let r = 0; r < roots.length; r++) {
    const root = roots[r]!;
    const candidates = root instanceof Element ? [root, ...root.querySelectorAll('*')] : Array.from(root.querySelectorAll('*'));
    for (const el of candidates) {
      if (visited.has(el)) continue;
      // Caller-excluded subtrees, including shadow content under an excluded host, are never observed or recorded.
      if (excludedRoots?.length && withinSemanticRoots(el, excludedRoots)) continue;
      visited.add(el);
      if (++scanned > 6000) { truncatedElements = true; truncatedTexts = true; break; }
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','HEAD','META','TITLE','LINK'].includes(el.tagName)) continue;
      const isVisible = visible(el);
      const isControl = isVisible || controlVisible(el);
      if (!isControl) continue;
      const role = getRole(el) ?? '';
      if (actionableRoles.has(role) || isFillable(el)) {
        if (nodes.length >= options.maxElements) truncatedElements = true;
        else { nodes.push(el); elements.push(describe(el)); }
      }
      // Eligibility is shared with progress waits; retain original displayed text.
      const text = isVisible ? observedText(el,role) : undefined;
      if (singlePassChange) {
        if (text !== undefined) changeParts.push(['evidence', shortened(text)]);
        if (el.matches(PROGRESS_CONTROL_SELECTOR) || isEditable(el))
          changeParts.push([el.tagName,el.getAttribute('name'),el.getAttribute('aria-label'),effectiveDisabled(el),checkedState(el),el instanceof HTMLAnchorElement?el.href:null,el instanceof HTMLSelectElement ? Array.from(el.options,o=>[o.value,o.label,o.disabled,o.selected]) : visibleText(el)]);
        else if (isVisible && el.matches('h1,h2,h3,[role="status"],[role="alert"],[aria-busy],article,tbody tr,[role="row"]'))
          changeParts.push([el.tagName,el.getAttribute('role'),el.getAttribute('aria-busy'),visibleText(el).slice(0,1000)]);
      }
      if (text !== undefined) {
        if (displayed >= options.maxTexts) truncatedTexts = true;
        else { displayed++; textKinds.push('text'); textNodes.push(el); texts.push({ text: shortened(text), context: context(el), role, ...(text.length > maxTextLength ? { truncated: true } : {}) }); }
      }
      if (isVisible && el instanceof HTMLAnchorElement && el.hasAttribute('href')) {
        if (hrefs >= maxHrefs) truncatedTexts = true;
        else { hrefs++; textKinds.push('href'); textNodes.push(el); texts.push({ text: el.href, context: `${computeAccessibleName(el)} ${context(el)}`, role: 'link', attribute: 'href' }); }
      }
      if (CHECKABLE_ROLES.has(role)) {
        const d = describe(el);
        if (displayed >= options.maxTexts) truncatedTexts = true;
        else { displayed++; textKinds.push('checked'); textNodes.push(el); texts.push({ text: d.info.name, context: d.info.context, role, ...(d.info.checked !== undefined ? { value: d.info.checked } : {}) }); }
      }
    }
    if (scanned > 6000) break;
  }
  const recordNodes = (explicitRecords ?? [...visited].filter(el => el.matches('tbody tr,[role="row"],li,[role="listitem"],article'))).filter(el => visited.has(el) && visible(el));
  const records = recordNodes.map((el, index) => {
    const parent = recordNodes.findIndex(other => other !== el && composedContains(other, el) && !recordNodes.some(between => between !== other && between !== el && composedContains(other, between) && composedContains(between, el)));
    return { index, parent: parent < 0 ? undefined : parent, readOnly: !el.matches('form,input,textarea,select') && !isEditable(el) && !el.querySelector('input,textarea,select') && !hasEditableDescendant(el), context: normalize(composedContextText(el)).slice(0, 1000), texts: textNodes.flatMap((node, i) => el === node || composedContains(el, node) ? [i] : []) };
  });
  const qualifiesBusy = (el: Element): boolean =>
    el.getAttribute('aria-busy') === 'true' &&
    visible(el) &&
    !(excludedRoots?.length && withinSemanticRoots(el, excludedRoots)) &&
    (!scopedRoots?.length || withinSemanticRoots(el, scopedRoots) || scopedRoots.some(root => composedContains(el, root)));
  const hasVisibleBusy = (): boolean => {
    if (scopedRoots?.length) {
      for (const root of scopedRoots) {
        for (let node: Element | null = root; node; node = parentAcrossShadow(node)) {
          if (qualifiesBusy(node)) return true;
        }
      }
    }
    const roots: (Document | ShadowRoot | Element)[] = scopedRoots?.length ? [...new Set(scopedRoots)] : [document];
    const seen = new Set<Document | ShadowRoot | Element>();
    let scanned = 0;
    for (let index = 0; index < roots.length && scanned <= 20000; index++) {
      const root = roots[index]!;
      if (seen.has(root)) continue;
      seen.add(root);
      if (root instanceof Element) {
        if (qualifiesBusy(root)) return true;
        if (root.shadowRoot) roots.push(root.shadowRoot);
      }
      for (const el of root.querySelectorAll('[aria-busy="true"]')) {
        if (qualifiesBusy(el)) return true;
      }
      for (const el of root.querySelectorAll('*')) {
        if (++scanned > 20000) break;
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    return false;
  };
  const busy = hasVisibleBusy();
  return { nodes, textNodes, textKinds, elements, texts, records, recordInventoryComplete:scanned<=6000, truncatedElements, truncatedTexts, changeKey: singlePassChange ? JSON.stringify(changeParts) : String(progressChanged(undefined, scopedRoots?.length ? scopedRoots : undefined)), busy };
}

/** No global text search: options must belong to the popup declared by this control. */
export function matchingComboboxOptions(element: Element, wanted: string): Element[] {
  if (!element.isConnected) return [];
  const root = element.getRootNode() as Document | ShadowRoot;
  const ids = (element.getAttribute('aria-controls') ?? element.getAttribute('aria-owns') ?? '').split(/\s+/).filter(Boolean);
  const matches = new Set<Element>();
  for (const id of ids) {
    const popup = root.getElementById(id);
    if (!popup || popup.getAttribute('role') !== 'listbox' || !visible(popup)) continue;
    for (const option of popup.querySelectorAll('[role="option"]'))
      if (option.closest('[role="listbox"]') === popup && visible(option) && !effectiveDisabled(option) && normalize(computeAccessibleName(option)) === normalize(wanted)) matches.add(option);
  }
  return [...matches];
}

/** A bounded index of real semantic regions, not a guessed selector or a truncated action list. */
export function regionNodes(): Element[] {
  const roots:(Document|ShadowRoot)[]=[document],regions:Element[]=[];
  for(const root of roots){
    for(const node of root.querySelectorAll('*'))if(node.shadowRoot)roots.push(node.shadowRoot);
    for(const node of root.querySelectorAll('form,main,nav,section,article,dialog,[role="form"],[role="main"],[role="region"],[role="dialog"],[role="navigation"]'))
      if(visible(node))regions.push(node);
  }
  return regions;
}
export function regionDescription(element:Element){
  const d=describe(element);
  const heading=element.querySelector('h1,h2,h3,legend');
  return {...d,info:{...d.info,role:d.info.role||element.tagName.toLowerCase(),name:d.info.name||(heading&&visible(heading)?visibleText(heading):'')}};
}

/** Re-read only a selected semantic source. No selectors or code from the model. */
export function readSemanticText(el: Element, kind: SemanticTextKind) {
  if (!el.isConnected) return null;
  const role = getRole(el) ?? '';
  if (kind === 'checked') {
    if(!controlVisible(el)||!CHECKABLE_ROLES.has(role))return null;
    const d=describe(el);
    return {text:d.info.name,context:d.info.context,role,...(d.info.checked!==undefined?{value:d.info.checked}:{})};
  }
  if (!visible(el)) return null;
  if (kind === 'href') {
    if (!(el instanceof HTMLAnchorElement) || !el.hasAttribute('href')) return null;
    return {text:el.href,context:`${computeAccessibleName(el)} ${context(el)}`,role:'link',attribute:'href'};
  }
  const text=visibleText(el);
  if (!text.trim()) return null;
  return {text,context:context(el),role};
}

/** Read a caller-selected property without changing the element. */
export function readLocatorValue(el: Element, args: {property:string;attribute?:string;roots?:Element[]}) {
  const allowed=args.property==='checked'?controlVisible(el):visible(el);
  if (!el.isConnected || !allowed) return {error:'SEMANTIC_NO_MATCH'};
  if (args.roots && !withinSemanticRoots(el,args.roots))return {error:'SEMANTIC_NO_MATCH'};
  const role=getRole(el)??el.tagName.toLowerCase(),group=context(el);
  if(args.property==='text'){
    const text=visibleText(el);
    if(!text.trim())return {error:'SEMANTIC_NO_MATCH'};
    return {text,context:group,role};
  }
  if(args.property==='value'){
    if(isEditable(el)){
      const value=normalizeEditableText(el.innerText);
      return {text:value,value,context:group,role,attribute:'value'};
    }
    if(!(el instanceof HTMLInputElement||el instanceof HTMLTextAreaElement||el instanceof HTMLSelectElement)||el instanceof HTMLSelectElement&&el.multiple)return {error:'INVALID_ARGUMENT'};
    return {text:el.value,value:el.value,context:group,role,attribute:'value'};
  }
  if(args.property==='checked'){
    const checked=checkedState(el);if(checked===undefined)return {error:'INVALID_ARGUMENT'};
    return {text:String(checked),value:checked,context:group,role,attribute:'checked'};
  }
  if(args.property==='attribute'){
    const value=el.getAttribute(args.attribute!);if(value===null)return {error:'SEMANTIC_NO_MATCH'};
    return {text:value,value,context:group,role,attribute:args.attribute};
  }
  return {error:'INVALID_ARGUMENT'};
}

export { withinSemanticRoots } from './dom-visibility.js';

export {
  diagnoseFrame,
  readFrameContent,
  type FrameActiveElement,
  type FrameContentResult,
  type FrameDiagnosticsResult,
} from './dom-inspect.js';
export { hiddenCheckableLabels } from './dom-visibility.js';
