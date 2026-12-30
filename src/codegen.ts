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

function locatorExpression(spec: SemanticLocatorSpec): string {
  const framePrefix = spec.frame > 0 ? `page.frames()[${spec.frame}]!` : 'page';
  const scopePrefix = spec.formName
    ? `${framePrefix}.locator('form', { hasText: ${quote(redactString(spec.formName))} })`
    : framePrefix;
  if (spec.role && spec.name) {
    return `${scopePrefix}.getByRole(${quote(redactString(spec.role))}, { name: ${quote(redactString(spec.name))}, exact: true })`;
  }
  if (spec.fieldName) {
    return `${framePrefix}.locator(${quote(`${spec.tag}[name=${JSON.stringify(redactString(spec.fieldName))}]`)})`;
  }
  if (spec.name) {
    return `${framePrefix}.getByLabel(${quote(redactString(spec.name))}, { exact: true })`;
  }
  return `${framePrefix}.locator(${quote(spec.tag)})`;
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
): string {
  if (step.locator?.context && !step.locator.formName && !step.locator.fieldName) {
    return `${'/'.repeat(2)} Ambiguous locator skipped: ${step.kind} ${step.locator.role} "${redactString(step.locator.name)}" is only disambiguated by recorded context "${redactString(step.locator.context)}"`;
  }
  if (step.kind === 'scroll') {
    const dy = step.direction === 'up' ? -600 : 600;
    return `await page.mouse.wheel(0, ${dy});`;
  }
  if (!step.locator) return `${'/'.repeat(2)} Skipped ${step.kind} step without locator`;
  const loc = locatorExpression(step.locator);
  switch (step.kind) {
    case 'click': return `await ${loc}.click();`;
    case 'hover': return `await ${loc}.hover();`;
    case 'check': return `await ${loc}.check();`;
    case 'uncheck': return `await ${loc}.uncheck();`;
    case 'fill': return `await ${loc}.fill(${valueExpression(stepValueKey(step), valuesVar, helperName, inlinePointer)});`;
    case 'press': return `await ${loc}.press(${quote(redactString(step.key ?? 'Enter'))});`;
    case 'select': {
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
  testNameOverride?: string,
): string[] {
  const commentPrefix = '/'.repeat(2);
  const lines = record.steps.map(step => stepToLine(step, valuesVar, helperName, false));
  const testName = redactString(testNameOverride ?? record.instruction);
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

export function exportPlaywrightModule(
  records: readonly TrajectoryRecord[],
  options: PlaywrightCodegenOptions = {},
): string {
  if (records.length === 0) return '';
  const format = options.format ?? 'test';
  const valuesVar = options.valuesVar ?? 'values';
  const helperName = valuesVar === 'readValue' ? 'readInputValue' : 'readValue';

  if (format === 'steps') {
    const lines = records.flatMap(record =>
      record.steps.map(step => stepToLine(step, valuesVar, helperName, true)),
    );
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  const usesPointerValues = records.some(record =>
    record.steps
      .map(stepValueKey)
      .some((key): key is string => key !== undefined && key.startsWith('/')),
  );
  const blocks = records.map((record, index) =>
    renderTestBlock(
      record,
      valuesVar,
      helperName,
      records.length === 1 && index === 0 ? options.testName : undefined,
    ).join('\n'),
  );
  const header = [
    `import { test } from '${['@playwright', 'test'].join('/')}';`,
    '',
    ...(usesPointerValues ? renderPointerHelper(helperName) : []),
    blocks.join('\n\n'),
    '',
  ];
  return header.join('\n');
}

export function exportPlaywrightCode(record: TrajectoryRecord, options: PlaywrightCodegenOptions = {}): string {
  return exportPlaywrightModule([record], options);
}
