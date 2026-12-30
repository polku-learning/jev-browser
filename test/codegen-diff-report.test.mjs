import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  JevBrowser,
  SqliteTrajectoryStore,
  exportPlaywrightCode,
  exportPlaywrightModule,
  diffSnapshots,
  renderRunReportHtml,
  writeRunReport,
  matchSemanticElement,
} from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

import { REPO_ROOT, verifyGeneratedPlaywrightFiles } from './codegen-test-support.mjs';

test('exportPlaywrightCode ejects strict, Biome-clean Playwright code across fill, select, pointer, and static cases', t => {
  const base = {
    version: 1,
    key: 'abcdef0123456789',
    instruction: 'Create lesson booking',
    startRoute: 'http://127.0.0.1:<port>/lessons/new',
    recordedAt: '2026-12-01T00:00:00Z',
  };

  const mixedFillAndStaticSelect = exportPlaywrightCode({
    ...base,
    steps: [
      { route: base.startRoute, kind: 'fill', valueKey: '/lesson/date', locator: { frame: 0, role: 'textbox', name: 'Lesson date', tag: 'input', inputType: 'date', fieldName: 'date' } },
      { route: base.startRoute, kind: 'select', option: { label: 'Pro annual', value: 'pro' }, locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select', fieldName: 'plan' } },
      { route: base.startRoute, kind: 'click', locator: { frame: 0, role: 'button', name: 'Save booking', tag: 'button' } },
    ],
  });
  assert.match(mixedFillAndStaticSelect, /import \{ test \} from '@playwright\/test';/);
  assert.match(mixedFillAndStaticSelect, /const values: Record<string, unknown> = \{\};/);
  assert.match(mixedFillAndStaticSelect, /getByRole\("textbox", \{ name: "Lesson date", exact: true \}\)\.fill\(readValue\(values, \["lesson","date"\]\)\)/);
  assert.match(mixedFillAndStaticSelect, /getByRole\("combobox", \{ name: "Plan", exact: true \}\)\.selectOption\(\{ label: "Pro annual" \}\)/);
  assert.match(mixedFillAndStaticSelect, /getByRole\("button", \{ name: "Save booking", exact: true \}\)\.click\(\)/);

  const selectOnlyFlat = exportPlaywrightCode({
    ...base,
    instruction: 'Choose plan (flat)',
    steps: [
      { route: base.startRoute, kind: 'select', valueKey: 'plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select', fieldName: 'plan' } },
    ],
  });
  assert.match(selectOnlyFlat, /const values: Record<string, unknown> = \{\};/);
  assert.doesNotMatch(selectOnlyFlat, /function readValue\(/);
  assert.match(selectOnlyFlat, /selectOption\(String\(values\["plan"\] \?\? ''\)\)/);

  const selectOnlyPointer = exportPlaywrightCode({
    ...base,
    instruction: 'Choose plan (pointer)',
    steps: [
      { route: base.startRoute, kind: 'select', valueKey: '/account/plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select', fieldName: 'plan' } },
    ],
  });
  assert.match(selectOnlyPointer, /const values: Record<string, unknown> = \{\};/);
  assert.match(selectOnlyPointer, /function readValue\(/);
  assert.match(selectOnlyPointer, /selectOption\(readValue\(values, \["account","plan"\]\)\)/);

  const escapedPointerAndFlatFill = exportPlaywrightCode({
    ...base,
    instruction: 'Fill escaped pointer and flat keys',
    steps: [
      { route: base.startRoute, kind: 'fill', valueKey: 'customer-email', locator: { frame: 0, role: 'textbox', name: 'Email', tag: 'input' } },
      { route: base.startRoute, kind: 'fill', valueKey: '/a~1b/c~0d/e~01f/first-name/0', locator: { frame: 0, role: 'textbox', name: 'Code', tag: 'input' } },
    ],
  });
  assert.match(escapedPointerAndFlatFill, /readValue\(values, \["a\/b","c~d","e~1f","first-name","0"\]\)/);

  const staticSelectOnly = exportPlaywrightCode({
    ...base,
    instruction: 'Static select options',
    steps: [
      { route: base.startRoute, kind: 'select', option: { label: 'Pro', value: 'pro' }, locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } },
      { route: base.startRoute, kind: 'select', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], locator: { frame: 0, role: 'listbox', name: 'Tags', tag: 'select' } },
    ],
  });
  assert.doesNotMatch(staticSelectOnly, /const values:/);
  assert.doesNotMatch(staticSelectOnly, /function readValue\(/);

  const missingLocatorParameterized = exportPlaywrightCode({
    ...base,
    instruction: 'Missing locator parameterized steps',
    steps: [
      { route: base.startRoute, kind: 'fill', valueKey: '/user/name' },
      { route: base.startRoute, kind: 'select', valueKey: 'plan' },
    ],
  });
  assert.doesNotMatch(missingLocatorParameterized, /const values:/);
  assert.doesNotMatch(missingLocatorParameterized, /function readValue\(/);
  assert.match(missingLocatorParameterized, /\/\/ Skipped fill step without locator/);
  assert.match(missingLocatorParameterized, /\/\/ Skipped select step without locator/);

  const customValuesVar = exportPlaywrightCode(
    {
      ...base,
      instruction: 'Custom valuesVar collision check',
      steps: [
        { route: base.startRoute, kind: 'select', valueKey: '/nested/plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } },
      ],
    },
    { valuesVar: 'readValue' },
  );
  assert.match(customValuesVar, /function readInputValue\(/);
  assert.match(customValuesVar, /const readValue: Record<string, unknown> = \{\};/);
  assert.match(customValuesVar, /selectOption\(readInputValue\(readValue, \["nested","plan"\]\)\)/);

  const stepsOnly = exportPlaywrightCode(
    {
      ...base,
      steps: [
        { route: base.startRoute, kind: 'fill', valueKey: '/lesson/date', locator: { frame: 0, role: 'textbox', name: 'Lesson date', tag: 'input' } },
        { route: base.startRoute, kind: 'select', valueKey: 'plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } },
      ],
    },
    { format: 'steps', valuesVar: 'inputs' },
  );
  assert.doesNotMatch(stepsOnly, /import \{ test \}/);
  assert.doesNotMatch(stepsOnly, /const inputs:/);
  assert.doesNotMatch(stepsOnly, /\breadValue\(/);
  assert.match(stepsOnly, /selectOption\(String\(inputs\["plan"\] \?\? ''\)\)/);

  const wrappedSteps = [
    "import { test } from '@playwright/test';",
    '',
    'test("steps format self-contained", async ({ page }) => {',
    '  const inputs: Record<string, unknown> = { lesson: { date: "2026-12-30" }, plan: "pro" };',
    ...stepsOnly.trimEnd().split('\n').map(line => `  ${line}`),
    '});',
    '',
  ].join('\n');

  const multiPointerModule = exportPlaywrightModule([
    {
      ...base,
      key: 'ptr-key-111111111111',
      instruction: 'First pointer flow',
      steps: [
        { route: base.startRoute, kind: 'fill', valueKey: '/lesson/date', locator: { frame: 0, role: 'textbox', name: 'Lesson date', tag: 'input' } },
      ],
    },
    {
      ...base,
      key: 'ptr-key-222222222222',
      instruction: 'Second pointer flow',
      steps: [
        { route: base.startRoute, kind: 'select', valueKey: '/account/plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } },
      ],
    },
  ]);
  assert.equal((multiPointerModule.match(/import \{ test \} from '@playwright\/test';/g) ?? []).length, 1);
  assert.equal((multiPointerModule.match(/function readValue\(/g) ?? []).length, 1);

  verifyGeneratedPlaywrightFiles(t, [
    ['mixed-fill-static-select', mixedFillAndStaticSelect],
    ['select-only-flat', selectOnlyFlat],
    ['select-only-pointer', selectOnlyPointer],
    ['escaped-pointer-flat-fill', escapedPointerAndFlatFill],
    ['static-select-only', staticSelectOnly],
    ['missing-locator-parameterized', missingLocatorParameterized],
    ['custom-values-var', customValuesVar],
    ['steps-format-nested-and-flat', wrappedSteps],
    ['multi-pointer-module', multiPointerModule],
  ]);

  const stepsRuntimeDir = mkdtempSync(join(tmpdir(), 'jev-steps-rt-'));
  t.after(() => rmSync(stepsRuntimeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const stepsRuntimeScript = join(stepsRuntimeDir, 'check-steps.ts');
  const protoSteps = exportPlaywrightCode(
    {
      ...base,
      steps: [
        { route: base.startRoute, kind: 'fill', valueKey: '/lesson/date', locator: { frame: 0, role: 'textbox', name: 'Lesson date', tag: 'input' } },
        { route: base.startRoute, kind: 'fill', valueKey: '/toString', locator: { frame: 0, role: 'textbox', name: 'Proto', tag: 'input' } },
        { route: base.startRoute, kind: 'select', valueKey: 'plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } },
      ],
    },
    { format: 'steps', valuesVar: 'inputs' },
  );
  writeFileSync(
    stepsRuntimeScript,
    [
      "import assert from 'node:assert/strict';",
      'const calls: Array<{ op: string; name: string; value: string }> = [];',
      'const page = {',
      '  getByRole(_role: string, opts: { name: string }) {',
      '    return {',
      '      fill: async (value: string) => { calls.push({ op: "fill", name: opts.name, value }); },',
      '      selectOption: async (value: string) => { calls.push({ op: "selectOption", name: opts.name, value }); },',
      '    };',
      '  },',
      '};',
      'const inputs: Record<string, unknown> = { lesson: { date: "2026-12-30" }, plan: "pro" };',
      'async function run() {',
      ...protoSteps.trimEnd().split('\n').map(line => `  ${line}`),
      '}',
      'await run();',
      'assert.deepEqual(calls, [',
      '  { op: "fill", name: "Lesson date", value: "2026-12-30" },',
      '  { op: "fill", name: "Proto", value: "" },',
      '  { op: "selectOption", name: "Plan", value: "pro" },',
      ']);',
    ].join('\n'),
    'utf8',
  );
  execFileSync(process.execPath, [stepsRuntimeScript], { encoding: 'utf8' });

  // Verify emitted pointer helper runtime behavior without null dereferences or prototype leaks.
  const helperMatch = escapedPointerAndFlatFill.match(/function readValue\([\s\S]*?\n\}/);
  assert.ok(helperMatch, 'Expected emitted readValue helper');
  const helperDir = mkdtempSync(join(tmpdir(), 'jev-helper-'));
  t.after(() => rmSync(helperDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const helperScript = join(helperDir, 'check-helper.ts');
  writeFileSync(
    helperScript,
    [
      "import assert from 'node:assert/strict';",
      helperMatch[0],
      "const data: Record<string, unknown> = { 'a/b': { 'c~d': { 'e~1f': { 'first-name': ['ok'] } } }, nul: null };",
      "assert.equal(readValue(data, ['a/b', 'c~d', 'e~1f', 'first-name', '0']), 'ok');",
      "assert.equal(readValue(data, ['nul', 'missing']), '');",
      "assert.equal(readValue(data, ['missing', 'deep']), '');",
      "assert.equal(readValue(data, ['toString']), '');",
    ].join('\n'),
    'utf8',
  );
  execFileSync(process.execPath, [helperScript], { encoding: 'utf8' });
});

test('CLI `export-playwright` exports a single SQLite trajectory key cleanly and compiles strictly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-export-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const dbPath = join(dir, 'trajectories.sqlite');
  const store = new SqliteTrajectoryStore(dbPath);
  const selectRecord = {
    version: 1,
    key: 'select-key-0001',
    instruction: 'Select billing tier',
    startRoute: 'http://127.0.0.1:<port>/billing',
    recordedAt: '2026-12-01T00:00:00Z',
    steps: [
      { route: 'http://127.0.0.1:<port>/billing', kind: 'select', valueKey: '/billing/tier', locator: { frame: 0, role: 'combobox', name: 'Tier', tag: 'select' } },
    ],
  };
  const fillRecord = {
    version: 1,
    key: 'fill-key-0002',
    instruction: 'Fill coupon code',
    startRoute: 'http://127.0.0.1:<port>/billing',
    recordedAt: '2026-12-01T00:00:01Z',
    steps: [
      { route: 'http://127.0.0.1:<port>/billing', kind: 'fill', valueKey: 'coupon', locator: { frame: 0, role: 'textbox', name: 'Coupon', tag: 'input' } },
    ],
  };
  try {
    await store.set(selectRecord.key, selectRecord);
    await store.set(fillRecord.key, fillRecord);
  } finally {
    await store.close();
  }

  const out = execFileSync(process.execPath, ['dist/cli.js', 'export-playwright', dbPath, selectRecord.key], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(out, /Select billing tier/);
  assert.doesNotMatch(out, /Fill coupon code/);

  const allOut = execFileSync(process.execPath, ['dist/cli.js', 'export-playwright', dbPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(allOut, /Select billing tier/);
  assert.match(allOut, /Fill coupon code/);
  assert.equal((allOut.match(/import \{ test \} from '@playwright\/test';/g) ?? []).length, 1);
  assert.equal((allOut.match(/function readValue\(/g) ?? []).length, 1);

  verifyGeneratedPlaywrightFiles(t, [
    ['cli-sqlite-single-key', out],
    ['cli-sqlite-all-keys', allOut],
  ]);

  const missing = spawnSync(process.execPath, ['dist/cli.js', 'export-playwright', dbPath, 'missing-key'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /NO_MATCH/);

  // Guard against reintroducing duplicate store.get(wantedKey) lookups in src/cli.ts.
  const cliSource = readFileSync(resolve(REPO_ROOT, 'src', 'cli.ts'), 'utf8');
  const getCalls = cliSource.match(/store\.get\(wantedKey\)/g) ?? [];
  assert.equal(getCalls.length, 1, 'CLI export-playwright must call store.get(wantedKey) only once');
});

test('diffSnapshots and browser.snapshotDiff return only added/changed/removed elements and texts', async t => {
  const browser = await fixtureBrowser();
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); await browser.close(); });

  await page.setContent('<button id="a">Start</button><p id="msg">Idle</p>');
  const d1 = await core.snapshotDiff();
  assert.equal(d1.summary.addedElements, 1);

  await page.evaluate(() => {
    document.getElementById('msg').textContent = 'Running';
    const b = document.createElement('button');
    b.textContent = 'Cancel';
    document.body.appendChild(b);
  });
  const d2 = await core.snapshotDiff();
  assert.equal(d2.summary.addedElements, 1);
  assert.equal(d2.addedElements[0].name, 'Cancel');
  assert.equal(d2.addedTexts.some(x => x.text === 'Running'), true);
  assert.equal(d2.removedTexts.some(x => x.text === 'Idle'), true);

  // Pure function check
  const snapA = { id: '1', url: 'https://a', title: 'A', elements: [], texts: [], truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 } };
  const snapB = { ...snapA, id: '2', url: 'https://b' };
  assert.equal(diffSnapshots(snapA, snapB).urlChanged, true);
});

test('diffSnapshots counts duplicated texts and suppresses removals from truncated observations', () => {
  const mk = (texts, truncatedTexts = false) => ({ id: '1', url: 'https://a', title: 'A', elements: [], texts, truncated: truncatedTexts, truncatedElements: false, truncatedTexts, scroll: { y: 0, maxY: 0, height: 600 } });
  const t = { frame: 0, role: 'paragraph', text: 'Ready' };
  assert.equal(diffSnapshots(mk([t]), mk([{ ...t, id: 'x' }, { ...t, id: 'y' }])).summary.addedTexts, 1);
  assert.equal(diffSnapshots(mk([{ ...t, id: 'x' }, { ...t, id: 'y' }]), mk([t])).summary.removedTexts, 1);
  assert.equal(diffSnapshots(mk([t]), mk([t])).summary.addedTexts, 0);
  const el = { id: 'e', frame: 0, role: 'button', name: 'B', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false };
  const prev = { id: '1', url: 'https://a', title: 'A', elements: [{ ...el, id: 'a', name: 'A' }, { ...el, id: 'b', name: 'B' }], texts: [], truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 } };
  const limited = { ...prev, id: '2', elements: [{ ...el, id: 'a', name: 'A' }], truncated: true, truncatedElements: true, truncatedTexts: false };
  const limitedDiff = diffSnapshots(prev, limited);
  assert.equal(limitedDiff.removedElements.length, 0);
  assert.equal(limitedDiff.incompleteComparison, true);
  const complete = { ...prev, id: '3', elements: [{ ...el, id: 'a', name: 'A' }] };
  assert.equal(diffSnapshots(prev, complete).removedElements.length, 1);
  assert.equal(diffSnapshots(prev, complete).incompleteComparison, false);
});

test('exportPlaywrightCode keeps a parameterized select when a recorded observation also exists', () => {
  const base = { version: 1, key: 'abcdef0123456789', instruction: 'Choose plan', startRoute: 'http://127.0.0.1:<port>/plan', recordedAt: '2026-12-01T00:00:00Z' };
  const exported = exportPlaywrightCode({ ...base, steps: [{ route: base.startRoute, kind: 'select', valueKey: '/choice', options: [{ label: 'A', value: 'a' }], locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } }] });
  assert.match(exported, /selectOption\(readValue\(values, \["choice"\]\)\)/);
  assert.doesNotMatch(exported, /selectOption\(\[\{"label":"A"\}\]\)/);
});

test('matchSemanticElement tolerates dynamic numeric counters in button labels when unique', () => {
  const snap = {
    id: '1', url: 'https://example.com', title: 'Cart',
    elements: [
      { id: 'e0_0', frame: 0, role: 'button', name: 'Save (7 items)', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false },
      { id: 'e0_1', frame: 0, role: 'button', name: 'Cancel', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false },
    ],
    texts: [], truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 },
  };
  const matched = matchSemanticElement(snap, { frame: 0, role: 'button', name: 'Save (3 items)', tag: 'button' });
  assert.equal(matched?.id, 'e0_0');
});

test('renderRunReportHtml and writeRunReport generate escaped self-contained HTML reports', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const outPath = join(dir, 'report.html');

  const fakeResult = {
    status: 'complete',
    reason: 'verified',
    steps: [{
      status: 'executed',
      url: 'https://example.com/booking',
      plan: { id: 'p1', snapshotId: 's1', confidence: 0.96, decision: { model: 'trajectory-replay' }, action: { kind: 'click', target: { id: 'e0', frame: 0, role: 'button', name: 'Save <script>alert(1)</script>', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false } } },
    }],
    usage: { requests: 0, questions: 0, serialDecisionDepth: 0, inputTokens: 0, outputTokens: 0, providerMs: 0 },
    replay: { hit: true, replayedSteps: 1, repairedSteps: 0, fallbackSteps: 0, key: 'abc' },
    timings: { totalMs: 42, observationMs: 0, providerMs: 0, actionMs: 42, waitMs: 0, replayMs: 42 },
  };
  const meta = { instruction: 'Save booking', generatedAt: '2026-12-01T00:00:00Z' };
  const html = renderRunReportHtml(fakeResult, meta);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'HTML report must escape untrusted text');
  assert.match(html, /Zero-LLM Replay/);
  writeRunReport(fakeResult, outPath, meta);
  assert.equal(readFileSync(outPath, 'utf8'), html);

  const parseHex = hex => {
    const clean = hex.trim().replace(/^#/, '');
    const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
    assert.match(full, /^[0-9a-fA-F]{6}$/, `Unexpected hex color: ${hex}`);
    return [0, 2, 4].map(i => Number.parseInt(full.slice(i, i + 2), 16) / 255);
  };
  const relativeLuminance = hex => {
    const [r, g, b] = parseHex(hex).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatio = (fg, bg) => {
    const l1 = relativeLuminance(fg);
    const l2 = relativeLuminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const statusCases = [
    { label: 'complete', result: { ...fakeResult, status: 'complete', replay: undefined } },
    { label: 'healed-status', result: { ...fakeResult, status: 'healed', replay: undefined } },
    { label: 'healed-verdict', result: { ...fakeResult, status: 'complete', replay: { ...fakeResult.replay, verdict: 'healed' } } },
    { label: 'unverified', result: { ...fakeResult, status: 'unverified', replay: undefined } },
    { label: 'failed', result: { ...fakeResult, status: 'failed', replay: undefined } },
    { label: 'stopped', result: { ...fakeResult, status: 'stopped', replay: undefined } },
  ];
  for (const { label, result } of statusCases) {
    const reportHtml = renderRunReportHtml(result, meta);
    const badgeRule = reportHtml.match(/\.badge\s*\{[^}]*\}/);
    assert.ok(badgeRule, `${label}: expected .badge CSS rule`);
    const fgMatch = badgeRule[0].match(/color:\s*(#[0-9a-fA-F]{3,6})/);
    const bgMatch = badgeRule[0].match(/background:\s*(#[0-9a-fA-F]{3,6})/);
    assert.ok(fgMatch && bgMatch, `${label}: expected hex color and background on .badge`);
    const ratio = contrastRatio(fgMatch[1], bgMatch[1]);
    assert.ok(ratio >= 4.5, `${label}: badge contrast ${ratio.toFixed(3)}:1 (${fgMatch[1]} on ${bgMatch[1]}) must be >= 4.5:1`);
  }
});

test('CLI `skills get` prints the bundled SKILL.md directly from the package', () => {
  const out = execFileSync(process.execPath, ['dist/cli.js', 'skills', 'get'], { encoding: 'utf8' });
  assert.match(out, /# Jev Browser/);
  assert.match(out, /Fast CI & Hybrid 4-Tier Workflow/);
});

test('run report distinguishes known-empty input and checkpoint inventories from missing observations', () => {
  const result = {
    status: 'complete', reason: 'verified', steps: [],
    verification: { source: 'caller', basis: 'condition', readback: [], unobserved: [] },
  };
  const meta = { generatedAt: '2026-12-30T00:00:00Z' };
  const missing = renderRunReportHtml(result, meta);
  const empty = renderRunReportHtml({ ...result, inputs: [], checkpoints: [] }, meta);
  const present = renderRunReportHtml({
    ...result,
    inputs: [{ path: '/name', applied: true, readback: false }],
    checkpoints: [{ id: 'checked', effectId: 'effect', verification: result.verification, inputPaths: ['/name'] }],
  }, meta);
  assert.match(missing, /Inputs: unavailable\./);
  assert.match(missing, /Checkpoints: not provided\./);
  assert.match(empty, /Inputs: none\./);
  assert.match(empty, /Checkpoints: none recorded\./);
  assert.doesNotMatch(empty, /Inputs: unavailable\./);
  assert.match(present, /<code>\/name<\/code><\/td><td>yes<\/td><td>unobserved/);
  assert.match(present, /Checkpoints \(1\)/);
  assert.notEqual(missing, empty);
});
