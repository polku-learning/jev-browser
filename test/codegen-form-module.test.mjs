import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { JevBrowser, exportPlaywrightCode, exportPlaywrightModule } from '../dist/index.js';
import { REPO_ROOT, verifyGeneratedPlaywrightFiles } from './codegen-test-support.mjs';
import { fixtureBrowser } from './helpers.mjs';

test('exported locators use the recorded accessible form for same-name controls', async t => {
  const browser = await fixtureBrowser();
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); await browser.close(); });
  page.setDefaultTimeout(700);
  const generatedFiles = [];
  const generatedRecords = [];
  const executeSteps = async (locator, kind) => {
    const record = {
      version: 1, key: 'form-scope', instruction: 'Edit second details', startRoute: 'about:blank',
      recordedAt: '2026-12-01T00:00:00Z',
      steps: [{ route: 'about:blank', kind, locator, ...(kind === 'fill' ? { valueKey: 'draft' } : {}) }],
    };
    generatedRecords.push(record);
    generatedFiles.push([String(generatedFiles.length), exportPlaywrightCode(record)]);
    const code = exportPlaywrightCode(record, { format: 'steps' });
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('page', 'values', stripTypeScriptTypes(code))(page, { draft: 'edited' });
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

  for (const removed of [false, true]) {
    await t.test(removed ? 'a missing shadow-owned control cannot retarget to another root' : 'native ownership is scoped to the form tree', async () => {
      await page.setContent('<div id="target-host"></div><div id="decoy-host"></div>');
      await page.evaluate(() => {
        for (const [host, name, id] of [
          ['#target-host', 'Target form', 'target-shadow'],
          ['#decoy-host', 'Other form', 'decoy-shadow'],
        ]) {
          const root = document.querySelector(host).attachShadow({ mode: 'open' });
          root.innerHTML = `<form aria-label="${name}" id="local-form"></form><button id="${id}" form="local-form" type="button" onclick="this.dataset.clicked='yes'">Save</button>`;
        }
      });
      const snapshot = await core.snapshot();
      const target = snapshot.elements.find(element => element.name === 'Save' && element.formName === 'Target form');
      assert.ok(target);
      const locator = { frame: target.frame, role: target.role, name: target.name, tag: target.tag, formName: target.formName };
      if (removed) {
        await page.locator('#target-shadow').evaluate(element => element.remove());
        await assert.rejects(executeSteps(locator, 'click'), /Timeout/);
      } else {
        await executeSteps(locator, 'click');
        assert.equal(await page.locator('#target-shadow').getAttribute('data-clicked'), 'yes');
      }
      assert.equal(await page.locator('#decoy-shadow').getAttribute('data-clicked'), null);
    });
  }

  await t.test('implicit ownership excludes controls in a descendant shadow tree and role-only decoys', async () => {
    await page.setContent(`<form aria-label="Target form"><div id="nested-host"></div>
      <a role="button" id="role-decoy" onclick="this.dataset.clicked='yes'">Save</a>
      <button type="button" id="implicit-owner" onclick="this.dataset.clicked='yes'">Save</button></form>`);
    await page.evaluate(() => {
      document.querySelector('#nested-host').attachShadow({ mode: 'open' }).innerHTML = `<button type="button" id="nested-decoy" onclick="this.dataset.clicked='yes'">Save</button>`;
    });
    const snapshot = await core.snapshot();
    const target = snapshot.elements.find(element => element.name === 'Save' && element.formName === 'Target form');
    assert.ok(target);
    await executeSteps({ frame: target.frame, role: target.role, name: target.name, tag: target.tag, formName: target.formName }, 'click');
    assert.equal(await page.locator('#implicit-owner').getAttribute('data-clicked'), 'yes');
    assert.equal(await page.locator('#nested-decoy').getAttribute('data-clicked'), null);
    assert.equal(await page.locator('#role-decoy').getAttribute('data-clicked'), null);
  });

  await t.test('title-only native form in a frame is not confused by an ARIA-named title decoy', async () => {
    await page.setContent('<iframe title="Details frame"></iframe>');
    const frame = page.frames()[1];
    assert.ok(frame);
    await frame.setContent(`
      <form title="Second native" id="2:details"></form>
      <form title="Second native" aria-label="Another owner">
        <button type="button" id="title-decoy" onclick="this.dataset.clicked='yes'">Save</button>
        <button type="button" form="2:details" id="title-owner" onclick="this.dataset.clicked='yes'">Save</button>
      </form>
    `);
    const snapshot = await core.snapshot();
    const target = snapshot.elements.find(element => element.formName === 'Second native' && element.frame > 0);
    assert.ok(target);
    await executeSteps({ frame: target.frame, role: target.role, name: target.name, tag: target.tag, formName: target.formName }, 'click');
    assert.equal(await frame.locator('#title-decoy').getAttribute('data-clicked'), null);
    assert.equal(await frame.locator('#title-owner').getAttribute('data-clicked'), 'yes');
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
  await t.test('strict composed steps and multi-record module retain one form scope owner', () => {
    const record = generatedRecords[1];
    assert.ok(record);
    const steps = exportPlaywrightCode(record, { format: 'steps', valuesVar: 'namedFormControls' });
    const wrapped = [
      "import { test } from '@playwright/test';",
      'test("typed form steps", async ({ page }) => {',
      "  const namedFormControls: Record<string, unknown> = { draft: 'edited' };",
      ...steps.trimEnd().split('\n').map(line => `  ${line}`),
      '});',
    ].join('\n');
    const multi = exportPlaywrightModule([
      { ...record, key: 'form-one', instruction: 'First form flow' },
      { ...record, key: 'form-two', instruction: 'Second form flow' },
    ]);
    assert.equal((multi.match(/async function namedFormControls\(/g) ?? []).length, 1);
    verifyGeneratedPlaywrightFiles(t, [
      ...generatedFiles,
      ['typed-form-steps', wrapped],
      ['multi-form-module', multi],
      ['helper-name-collision', exportPlaywrightCode(record, { valuesVar: 'namedFormControls' })],
    ]);
  });
});

test('context-only exports execute a unique locator and reject duplicates rather than skipping', async t => {
  const browser = await fixtureBrowser();
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); await browser.close(); });
  page.setDefaultTimeout(700);
  const run = async (selected) => {
    const locator = { frame: selected.frame, role: selected.role, name: selected.name, tag: selected.tag, context: selected.context };
    assert.ok(locator.context);
    assert.equal(selected.formName ?? '', '');
    assert.equal(selected.fieldName ?? '', '');
    const record = {
      version: 1, key: 'context-only', instruction: 'Edit profile', startRoute: 'about:blank',
      recordedAt: '2026-12-01T00:00:00Z', steps: [{ route: 'about:blank', kind: 'click', locator }],
    };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('page', stripTypeScriptTypes(exportPlaywrightCode(record, { format: 'steps' })))(page);
  };
  await t.test('unique ordinary context', async () => {
    await page.setContent('<section><h2>Account overview</h2><button id="unique" onclick="this.dataset.clicked=\'yes\'">Edit profile</button></section>');
    const selected = (await core.snapshot()).elements.find(element => element.name === 'Edit profile');
    assert.ok(selected);
    await run(selected);
    assert.equal(await page.locator('#unique').getAttribute('data-clicked'), 'yes');
  });
  await t.test('duplicate row context', async () => {
    await page.setContent(`<table><tr><td>Alpha</td><td><button onclick="this.dataset.clicked='yes'">Edit profile</button></td></tr>
      <tr><td>Beta</td><td><button onclick="this.dataset.clicked='yes'">Edit profile</button></td></tr></table>`);
    const selected = (await core.snapshot()).elements.find(element => element.name === 'Edit profile' && element.context.includes('Beta'));
    assert.ok(selected);
    await assert.rejects(run(selected), /strict mode violation/);
    assert.equal(await page.locator('[data-clicked]').count(), 0);
  });
});

test('generated module discovers every trajectory when sanitized instruction titles collide', t => {
  const make = (key, instruction) => ({
    version: 1, key, instruction, startRoute: `http://localhost:3000/${key}`,
    recordedAt: '2026-12-30T00:00:00Z',
    steps: [{ kind: 'click', route: 'about:blank', locator: { frame: 0, role: 'button', name: 'Save', tag: 'button' } }],
  });
  const records = [
    make('first', 'Save changes'),
    make('second', 'Save changes'),
    make('reserved', 'Save changes (2)'),
    make('synthetic-a', 'Save with Bearer aaaabbbbccccdddd'),
    make('synthetic-b', 'Save with Bearer eeeeffffgggghhhh'),
  ];
  const code = exportPlaywrightModule(records);
  assert.doesNotMatch(code, /aaaabbbbccccdddd|eeeeffffgggghhhh/);
  const directory = mkdtempSync(join(REPO_ROOT, 'jev-codegen-discovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'module.spec.ts'), code, 'utf8');
  const config = join(directory, 'playwright.config.mjs');
  writeFileSync(config, "import { defineConfig } from '@playwright/test'; export default defineConfig({ testDir: '.' });", 'utf8');
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list', '--config', config], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Total: 5 tests in 1 file/);
  assert.match(exportPlaywrightCode(records[0]), /test\("Save changes",/);
  assert.match(exportPlaywrightModule([records[0], records[2]]), /test\("Save changes \(2\)",/);
});
