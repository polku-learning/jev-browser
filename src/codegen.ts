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

function locatorExpression(spec: SemanticLocatorSpec, formHelperName: string): string {
  const framePrefix = spec.frame > 0 ? `page.frames()[${spec.frame}]!` : 'page';
  let control = `${framePrefix}.locator(${quote(spec.tag)})`;
  if (spec.role && spec.name) {
    control = `${framePrefix}.getByRole(${quote(redactString(spec.role))}, { name: ${quote(redactString(spec.name))}, exact: true })`;
  } else if (spec.fieldName) {
    control = `${framePrefix}.locator(${quote(`${spec.tag}[name=${JSON.stringify(redactString(spec.fieldName))}]`)})`;
  } else if (spec.name) {
    control = `${framePrefix}.getByLabel(${quote(redactString(spec.name))}, { exact: true })`;
  }
  return spec.formName
    ? `${control}.and(await ${formHelperName}(${framePrefix}, ${quote(redactString(spec.formName))}))`
    : control;
}

function renderFormScopeHelper(helperName: string, typed: boolean): string[] {
  return [
    `async function ${helperName}(root${typed ? ': Page | Frame' : ''}, name${typed ? ': string' : ''}) {`,
    '  const names = { name, exact: true };',
    "  const form = root.getByRole('form', names).or(root.getByRole('search', names)).and(root.locator('form'));",
    '  const escapedId = await form.evaluate(element => CSS.escape(element.id));',
    "  const descendants = form.locator(':scope :not([form])');",
    '  return escapedId ? descendants.or(root.locator(`[form=${escapedId}]`)) : descendants;',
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
  if (step.kind === 'fill') return step.valueKey;
  if (step.kind === 'select' && !step.options?.length && !step.option) return step.valueKey;
  return undefined;
}

function valueExpression(valueKey: string | undefined, valuesVar: string, helperName: string): string {
  if (!valueKey) return quote('');
  if (valueKey.startsWith('/')) {
    return `${helperName}(${valuesVar}, ${JSON.stringify(decodePointerSegments(valueKey))})`;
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

function stepToLine(step: TrajectoryStep, valuesVar: string, helperName: string, formHelperName: string): string {
  if (step.locator?.context && !step.locator.formName && !step.locator.fieldName) {
    return `// Ambiguous locator skipped: ${step.kind} ${step.locator.role} "${redactString(step.locator.name)}" is only disambiguated by recorded context "${redactString(step.locator.context)}"`;
  }
  if (step.kind === 'scroll') {
    const dy = step.direction === 'up' ? -600 : 600;
    return `await page.mouse.wheel(0, ${dy});`;
  }
  if (!step.locator) return `// Skipped ${step.kind} step without locator`;
  const loc = locatorExpression(step.locator, formHelperName);
  switch (step.kind) {
    case 'click': return `await ${loc}.click();`;
    case 'hover': return `await ${loc}.hover();`;
    case 'check': return `await ${loc}.check();`;
    case 'uncheck': return `await ${loc}.uncheck();`;
    case 'fill': return `await ${loc}.fill(${valueExpression(stepValueKey(step), valuesVar, helperName)});`;
    case 'press': return `await ${loc}.press(${quote(redactString(step.key ?? 'Enter'))});`;
    case 'select': {
      if (step.options?.length) {
        return `await ${loc}.selectOption(${JSON.stringify(step.options.map(o => ({ label: redactString(o.label) })))});`;
      }
      if (step.option) {
        return `await ${loc}.selectOption({ label: ${quote(redactString(step.option.label))} });`;
      }
      return `await ${loc}.selectOption(${valueExpression(stepValueKey(step), valuesVar, helperName)});`;
    }
    case 'deselect': return `await ${loc}.selectOption([]);`;
    default: return `// Unsupported step kind: ${step.kind}`;
  }
}

/**
 * Ejects a recorded semantic TrajectoryRecord into clean, human-readable Playwright Test code
 * using resilient role/name/fieldName locators.
 */
export function exportPlaywrightCode(record: TrajectoryRecord, options: PlaywrightCodegenOptions = {}): string {
  const format = options.format ?? 'test';
  const valuesVar = options.valuesVar ?? 'values';
  const helperName = valuesVar === 'readValue' ? 'readInputValue' : 'readValue';
  const formHelperName = valuesVar === 'namedFormControls' ? 'formControlScope' : 'namedFormControls';
  const usesFormScope = record.steps.some(step => step.locator?.formName && step.kind !== 'scroll' && step.kind !== 'dialog');
  const lines = record.steps.map(step => stepToLine(step, valuesVar, helperName, formHelperName));

  if (format === 'steps') {
    return [...(usesFormScope ? renderFormScopeHelper(formHelperName, false) : []), ...lines].join('\n') + (lines.length ? '\n' : '');
  }

  const testName = redactString(options.testName ?? record.instruction);
  const valueKeys = record.steps.map(stepValueKey).filter((key): key is string => key !== undefined);
  const usesValues = valueKeys.length > 0;
  const usesPointerValues = valueKeys.some(key => key.startsWith('/'));
  const usesPage = lines.some(line => !line.startsWith('//'));
  const body = lines.map(l => `  ${l}`).join('\n');
  const header = [
    `import { test${usesFormScope ? ', type Page, type Frame' : ''} } from '${['@playwright', 'test'].join('/')}';`,
    '',
    ...(usesPointerValues ? renderPointerHelper(helperName) : []),
    ...(usesFormScope ? renderFormScopeHelper(formHelperName, true) : []),
    `// Ejected from jev-browser trajectory (${record.key.slice(0, 12)})`,
    `// Start route: ${redactString(record.startRoute)}`,
    `test(${quote(testName)}, async (${usesPage ? '{ page }' : ''}) => {`,
    ...(usesValues ? [`  const ${valuesVar}: Record<string, unknown> = {}; // Supply your test inputs here`] : []),
    body,
    '});',
    '',
  ];
  return header.join('\n');
}
