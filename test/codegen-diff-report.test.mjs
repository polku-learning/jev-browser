import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JevBrowser,
  SqliteTrajectoryStore,
  exportPlaywrightCode,
  diffSnapshots,
  renderRunReportHtml,
  writeRunReport,
  matchSemanticElement,
} from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSC_BIN = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const BIOME_BIN = join(REPO_ROOT, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');

function verifyGeneratedPlaywrightFiles(t, cases) {
  const cacheRoot = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const tscDir = mkdtempSync(join(cacheRoot, 'jev-codegen-'));
  const biomeDir = mkdtempSync(join(tmpdir(), 'jev-codegen-biome-'));
  t.after(() => {
    rmSync(tscDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    rmSync(biomeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  });

  const repoBiome = JSON.parse(readFileSync(join(REPO_ROOT, 'biome.json'), 'utf8'));
  writeFileSync(
    join(biomeDir, 'biome.json'),
    JSON.stringify({
      ...repoBiome,
      vcs: { enabled: false },
      files: { includes: ['**/*.spec.ts'] },
      overrides: [],
    }),
    'utf8',
  );

  const tscFiles = [];
  const biomeFiles = [];
  for (const [name, code] of cases) {
    assert.doesNotMatch(code, /\bRecord<[^>\n]*\bany\b/, `${name}: must not emit Record<..., any>`);
    assert.doesNotMatch(code, /:\s*[^=\n]*\bany\b/, `${name}: must not emit explicit any`);
    const tscFile = join(tscDir, `${name}.spec.ts`);
    const biomeFile = join(biomeDir, `${name}.spec.ts`);
    writeFileSync(tscFile, code, 'utf8');
    writeFileSync(biomeFile, code, 'utf8');
    tscFiles.push(tscFile);
    biomeFiles.push(biomeFile);
  }

  const biome = spawnSync(
    process.execPath,
    [BIOME_BIN, 'lint', '--error-on-warnings', '--config-path', biomeDir, ...biomeFiles],
    { cwd: biomeDir, encoding: 'utf8' },
  );
  assert.equal(biome.status, 0, `biome lint failed:\n${biome.stdout}\n${biome.stderr}`);

  execFileSync(
    process.execPath,
    [TSC_BIN, '--ignoreConfig', '--noEmit', '--strict', '--noUncheckedIndexedAccess', '--skipLibCheck', ...tscFiles],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
}

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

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
        { route: base.startRoute, kind: 'select', valueKey: 'plan', locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select' } },
      ],
    },
    { format: 'steps', valuesVar: 'inputs' },
  );
  assert.doesNotMatch(stepsOnly, /import \{ test \}/);
  assert.doesNotMatch(stepsOnly, /const inputs:/);
  assert.match(stepsOnly, /selectOption\(String\(inputs\["plan"\] \?\? ''\)\)/);

  verifyGeneratedPlaywrightFiles(t, [
    ['mixed-fill-static-select', mixedFillAndStaticSelect],
    ['select-only-flat', selectOnlyFlat],
    ['select-only-pointer', selectOnlyPointer],
    ['escaped-pointer-flat-fill', escapedPointerAndFlatFill],
    ['static-select-only', staticSelectOnly],
    ['missing-locator-parameterized', missingLocatorParameterized],
    ['custom-values-var', customValuesVar],
  ]);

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

test('exported locators use the recorded accessible form for same-name controls', async t => {
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); });
  page.setDefaultTimeout(700);
  const generatedFiles = [];
  const executeSteps = async (locator, kind) => {
    const record = {
      version: 1, key: 'form-scope', instruction: 'Edit second details', startRoute: 'about:blank',
      recordedAt: '2026-12-01T00:00:00Z',
      steps: [{ route: 'about:blank', kind, locator, ...(kind === 'fill' ? { valueKey: 'draft' } : {}) }],
    };
    generatedFiles.push([String(generatedFiles.length), exportPlaywrightCode(record)]);
    const code = exportPlaywrightCode(record, { format: 'steps' });
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('page', 'values', code)(page, { draft: 'edited' });
  };

  const cases = [
    { key: 'role', controls: i => `<button type="button" id="target-${i}" onclick="this.dataset.clicked='yes'">Save</button>`, kind: 'click', expected: 'yes' },
    { key: 'field', controls: i => `<input type="password" name="draft" id="target-${i}" value="original">`, kind: 'fill', expected: 'edited' },
    { key: 'label', controls: i => `<label for="target-${i}">Draft</label><input type="password" id="target-${i}" value="original">`, kind: 'fill', expected: 'edited' },
    { key: 'tag', controls: i => `<input type="password" id="target-${i}" value="original">`, kind: 'fill', expected: 'edited' },
  ];
  for (const row of cases) {
    await t.test(row.key, async () => {
      await page.setContent(`
        <h2 id="second-heading">Second details</h2>
        <form aria-label="First details">${row.controls(1)}</form>
        <form aria-labelledby="second-heading">${row.controls(2)}</form>
      `);
      const snapshot = await core.snapshot();
      const target = snapshot.elements.find(element => element.formName === 'Second details');
      assert.ok(target, 'the actual recorded owner must be the second accessible form');
      const locator = { frame: target.frame, role: target.role, name: target.name, tag: target.tag,
        ...(target.fieldName ? { fieldName: target.fieldName } : {}), formName: target.formName };
      await executeSteps(locator, row.kind);
      if (row.kind === 'click') {
        assert.equal(await page.locator('#target-1').getAttribute('data-clicked'), null);
        assert.equal(await page.locator('#target-2').getAttribute('data-clicked'), row.expected);
      } else {
        assert.equal(await page.locator('#target-1').inputValue(), 'original');
        assert.equal(await page.locator('#target-2').inputValue(), row.expected);
      }
    });
  }

  await t.test('visible text decoy is not the accessible form owner', async () => {
    await page.setContent(`
      <form aria-label="First details"><p>Second details</p><button type="button" id="decoy" onclick="this.dataset.clicked='yes'">Save</button></form>
      <form aria-label="Second details"><button type="button" id="correct" onclick="this.dataset.clicked='yes'">Save</button></form>
    `);
    const snapshot = await core.snapshot();
    const target = snapshot.elements.find(element => element.formName === 'Second details');
    assert.ok(target);
    await executeSteps({ frame: target.frame, role: target.role, name: target.name, tag: target.tag, formName: target.formName }, 'click');
    assert.equal(await page.locator('#decoy').getAttribute('data-clicked'), null);
    assert.equal(await page.locator('#correct').getAttribute('data-clicked'), 'yes');
  });

  await t.test('a named search form remains a native form owner', async () => {
    await page.setContent(`
      <form role="search" aria-label="First search"><button type="button" id="search-1" onclick="this.dataset.clicked='yes'">Go</button></form>
      <form role="search" aria-label="Second search"><button type="button" id="search-2" onclick="this.dataset.clicked='yes'">Go</button></form>
    `);
    const snapshot = await core.snapshot();
    const target = snapshot.elements.find(element => element.formName === 'Second search');
    assert.ok(target);
    await executeSteps({ frame: target.frame, role: target.role, name: target.name, tag: target.tag, formName: target.formName }, 'click');
    assert.equal(await page.locator('#search-1').getAttribute('data-clicked'), null);
    assert.equal(await page.locator('#search-2').getAttribute('data-clicked'), 'yes');
  });

  await t.test('native association outside the form excludes a differently owned descendant', async () => {
    await page.setContent(`
      <form id="first" aria-label="First details"></form>
      <form id="second:details" aria-label="Second details">
        <button type="button" form="first" id="wrong-descendant" onclick="this.dataset.clicked='yes'">Save</button>
      </form>
      <button type="button" form="second:details" id="owned-outside" onclick="this.dataset.clicked='yes'">Save</button>
    `);
    const snapshot = await core.snapshot();
    const target = snapshot.elements.find(element => element.formName === 'Second details');
    assert.ok(target);
    await executeSteps({ frame: target.frame, role: target.role, name: target.name, tag: target.tag, formName: target.formName }, 'click');
    assert.equal(await page.locator('#wrong-descendant').getAttribute('data-clicked'), null);
    assert.equal(await page.locator('#owned-outside').getAttribute('data-clicked'), 'yes');
  });

  await t.test('duplicate exact accessible form is not silently resolved', async () => {
    await page.setContent(`
      <form aria-label="Second details"><button type="button" onclick="this.dataset.clicked='yes'">Save</button></form>
      <form aria-label="Second details"><button type="button" onclick="this.dataset.clicked='yes'">Save</button></form>
    `);
    await assert.rejects(
      executeSteps({ frame: 0, role: 'button', name: 'Save', tag: 'button', formName: 'Second details' }, 'click'),
      /strict mode violation/,
    );
    assert.equal(await page.locator('[data-clicked]').count(), 0);
  });
  verifyGeneratedPlaywrightFiles(t, generatedFiles);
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
  verifyGeneratedPlaywrightFiles(t, [['cli-sqlite-single-key', out]]);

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
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); });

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
});

test('CLI `skills get` prints the bundled SKILL.md directly from the package', () => {
  const out = execFileSync(process.execPath, ['dist/cli.js', 'skills', 'get'], { encoding: 'utf8' });
  assert.match(out, /# Jev Browser/);
  assert.match(out, /Fast CI & Hybrid 4-Tier Workflow/);
});
