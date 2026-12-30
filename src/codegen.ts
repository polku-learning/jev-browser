import { redactString } from './redact.js';
import type { SemanticLocatorSpec, TrajectoryRecord, TrajectoryStep } from './trajectory.js';

export interface PlaywrightCodegenOptions {
  /** 'test' emits a complete ${['@playwright', 'test'].join('/')} file; 'steps' emits only the async step statements (default 'test'). */
  format?: 'test' | 'steps';
  /** Optional test title override when format is 'test'. */
  testName?: string;
  /** Variable name for input values object (default 'values'). */
  valuesVar?: string;
}

const quote = (s: string) => JSON.stringify(s);

// Title-only native forms need not expose a Playwright form landmark. Exclude
// explicit ARIA names from that fallback so a different named owner cannot match.
// Native form association follows the actual tree: XPath axes stay within it,
// unlike CSS locators which can pierce unrelated open shadow roots.
const formScopeBody = [
  'const names = { name, exact: true };',
  "const roles = root.getByRole('form', names).or(root.getByRole('search', names));",
  "const titles = root.getByTitle(name, { exact: true }).and(root.locator('form:not([aria-label]):not([aria-labelledby])'));",
  "const form = roles.or(titles).and(root.locator('form'));",
  'const escapedId = await form.evaluate(element => {',
  '  const tree = element.getRootNode();',
  "  if (!(tree instanceof Document || tree instanceof ShadowRoot) || tree.getElementById(element.id) !== element) return '';",
  '  return CSS.escape(element.id);',
  '});',
  'const owner = escapedId ? form.and(root.locator(`[id=${escapedId}]`)) : form;',
  "const descendants = owner.locator('xpath=descendant::*[not(@form)]');",
  'if (!escapedId) return descendants;',
  "const explicit = owner.locator('xpath=descendant::*[@form] | following::*[@form] | preceding::*[@form] | ancestor::*[@form]');",
  'return descendants.or(explicit.and(root.locator(`[form=${escapedId}]`)));',
] as const;

function locatorExpression(spec: SemanticLocatorSpec, formHelperName: string, inlineHelpers: boolean): string {
  const framePrefix = spec.frame > 0 ? `page.frames()[${spec.frame}]!` : 'page';
  const tag = `${framePrefix}.locator(${quote(spec.tag)})`;
  let control = tag;
  if (spec.role && spec.name) {
    control = `${framePrefix}.getByRole(${quote(redactString(spec.role))}, { name: ${quote(redactString(spec.name))}, exact: true })`;
  } else if (spec.fieldName) {
    control = `${framePrefix}.locator(${quote(`${spec.tag}[name=${JSON.stringify(redactString(spec.fieldName))}]`)})`;
  } else if (spec.name) {
    control = `${framePrefix}.getByLabel(${quote(redactString(spec.name))}, { exact: true })`;
  }
  if (!spec.formName) return control;
  const args = `${framePrefix}, ${quote(redactString(spec.formName))}`;
  const scope = inlineHelpers
    ? `(async (root: typeof page | ReturnType<typeof page.frames>[number], name: string) => { ${formScopeBody.join(' ')} })(${args})`
    : `${formHelperName}(${args})`;
  const nativeControl = spec.name && (spec.role || !spec.fieldName) ? `${control}.and(${tag})` : control;
  return `${nativeControl}.and(await ${scope})`;
}

function renderFormScopeHelper(helperName: string): string[] {
  return [
    `async function ${helperName}(root: Page | Frame, name: string) {`,
    ...formScopeBody.map(line => `  ${line}`),
    '}',
    '',
  ];
}

function decodePointerSegments(pointer: string): string[] {
  return pointer
    .slice(1)
    .split('/')
    .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function stepValueKey(step: TrajectoryStep): string | undefined {
  if (!step.locator || !step.valueKey) return undefined;
  if (step.kind === 'fill' || step.kind === 'select') return step.valueKey;
  return undefined;
}

function inlinePointerExpression(valuesVar: string, segments: readonly string[]): string {
  return `((root: unknown): string => { let current: unknown = root; for (const segment of ${JSON.stringify(segments)}) { if (typeof current !== 'object' || current === null || !Object.hasOwn(current, segment)) return ''; current = Reflect.get(current, segment); } return current === undefined || current === null ? '' : String(current); })(${valuesVar})`;
}

function valueExpression(
  valueKey: string | undefined,
  valuesVar: string,
  helperName: string,
  inlinePointer: boolean,
): string {
  if (!valueKey) return quote('');
  if (valueKey.startsWith('/')) {
    const segments = decodePointerSegments(valueKey);
    if (inlinePointer) {
      return inlinePointerExpression(valuesVar, segments);
    }
    return `${helperName}(${valuesVar}, ${JSON.stringify(segments)})`;
  }
  return `String(${valuesVar}[${quote(valueKey)}] ?? '')`;
}

function renderPointerHelper(helperName: string): string[] {
  return [
    `function ${helperName}(root: Record<string, unknown>, path: readonly string[]): string {`,
    '  let current: unknown = root;',
    '  for (const segment of path) {',
    "    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, segment)) {",
    "      return '';",
    '    }',
    '    current = Reflect.get(current, segment);',
    '  }',
    "  return current === undefined || current === null ? '' : String(current);",
    '}',
    '',
  ];
}

function stepToLine(
  step: TrajectoryStep,
  valuesVar: string,
  helperName: string,
  inlinePointer: boolean,
  formHelperName: string,
): string {
  if (step.kind === 'scroll') {
    const dy = step.direction === 'up' ? -600 : 600;
    return `await page.mouse.wheel(0, ${dy});`;
  }
  if (!step.locator) return `${'/'.repeat(2)} Skipped ${step.kind} step without locator`;
  const loc = locatorExpression(step.locator, formHelperName, inlinePointer);
  switch (step.kind) {
    case 'click': return `await ${loc}.click();`;
    case 'hover': return `await ${loc}.hover();`;
    case 'check': return `await ${loc}.check();`;
    case 'uncheck': return `await ${loc}.uncheck();`;
    case 'fill': return `await ${loc}.fill(${valueExpression(stepValueKey(step), valuesVar, helperName, inlinePointer)});`;
    case 'press': return `await ${loc}.press(${quote(redactString(step.key ?? 'Enter'))});`;
    case 'select': {
      if (stepValueKey(step)) {
        return `await ${loc}.selectOption(${valueExpression(stepValueKey(step), valuesVar, helperName, inlinePointer)});`;
      }
      if (step.options?.length) {
        return `await ${loc}.selectOption(${JSON.stringify(step.options.map(o => ({ label: redactString(o.label) })))});`;
      }
      if (step.option) {
        return `await ${loc}.selectOption({ label: ${quote(redactString(step.option.label))} });`;
      }
      return `await ${loc}.selectOption(${valueExpression(stepValueKey(step), valuesVar, helperName, inlinePointer)});`;
    }
    case 'deselect': return `await ${loc}.selectOption([]);`;
    default: return `${'/'.repeat(2)} Unsupported step kind: ${step.kind}`;
  }
}

/**
 * Ejects a recorded semantic TrajectoryRecord into clean, human-readable Playwright Test code
 * using resilient role/name/fieldName locators.
 */
function renderTestBlock(
  record: TrajectoryRecord,
  valuesVar: string,
  helperName: string,
  formHelperName: string,
  testName: string,
): string[] {
  const commentPrefix = '/'.repeat(2);
  const lines = record.steps.map(step => stepToLine(step, valuesVar, helperName, false, formHelperName));
  const valueKeys = record.steps.map(stepValueKey).filter((key): key is string => key !== undefined);
  const usesValues = valueKeys.length > 0;
  const usesPage = lines.some(line => !line.startsWith(commentPrefix));
  const body = lines.map(l => `  ${l}`).join('\n');
  return [
    `${commentPrefix} Ejected from jev-browser trajectory (${record.key.slice(0, 12)})`,
    `${commentPrefix} Start route: ${redactString(record.startRoute)}`,
    `test(${quote(testName)}, async (${usesPage ? '{ page }' : ''}) => {`,
    ...(usesValues ? [`  const ${valuesVar}: Record<string, unknown> = {}; ${commentPrefix} Supply your test inputs here`] : []),
    body,
    '});',
  ];
}

function namedRecords(records: readonly TrajectoryRecord[], testNameOverride?: string) {
  const named = records.map(record => ({
    record,
    title: redactString(records.length === 1 ? testNameOverride ?? record.instruction : record.instruction),
  }));
  const reserved = new Set(named.map(({ title }) => title));
  const used = new Set<string>();
  const suffixes = new Map<string, number>();
  return named.map(({ record, title }) => {
    if (!used.has(title)) {
      used.add(title);
      return { record, title };
    }
    let suffix = suffixes.get(title) ?? 2;
    let distinct = `${title} (${suffix})`;
    while (reserved.has(distinct) || used.has(distinct)) {
      suffix++;
      distinct = `${title} (${suffix})`;
    }
    suffixes.set(title, suffix + 1);
    used.add(distinct);
    return { record, title: distinct };
  });
}

export function exportPlaywrightModule(
  records: readonly TrajectoryRecord[],
  options: PlaywrightCodegenOptions = {},
): string {
  if (records.length === 0) return '';
  const format = options.format ?? 'test';
  const valuesVar = options.valuesVar ?? 'values';
  const helperName = valuesVar === 'readValue' ? 'readInputValue' : 'readValue';
  const formHelperName = valuesVar === 'namedFormControls' ? 'formControlScope' : 'namedFormControls';
  const usesFormScope = records.some(record => record.steps.some(step => step.locator?.formName && step.kind !== 'scroll' && step.kind !== 'dialog'));

  if (format === 'steps') {
    const lines = records.flatMap(record =>
      record.steps.map(step => stepToLine(step, valuesVar, helperName, true, formHelperName)),
    );
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  const usesPointerValues = records.some(record =>
    record.steps
      .map(stepValueKey)
      .some((key): key is string => key !== undefined && key.startsWith('/')),
  );
  const blocks = namedRecords(records, options.testName).map(({ record, title }) =>
    renderTestBlock(
      record,
      valuesVar,
      helperName,
      formHelperName,
      title,
    ).join('\n'),
  );
  const header = [
    `import { test${usesFormScope ? ', type Page, type Frame' : ''} } from '${['@playwright', 'test'].join('/')}';`,
    '',
    ...(usesPointerValues ? renderPointerHelper(helperName) : []),
    ...(usesFormScope ? renderFormScopeHelper(formHelperName) : []),
    blocks.join('\n\n'),
    '',
  ];
  return header.join('\n');
}

export function exportPlaywrightCode(record: TrajectoryRecord, options: PlaywrightCodegenOptions = {}): string {
  return exportPlaywrightModule([record], options);
}
