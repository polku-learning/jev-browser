#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  runDomBundlePuritySelfChecks,
  runLayerBoundariesSelfChecks,
  runOptionalSdkIsolationSelfChecks,
  runScannerNegativeFixtures,
  runTraceIsolationSelfChecks,
  runWorkersBoundarySelfChecks,
} from './rails/arch-self-checks.mjs';
import {
  REDACTION_REQUIRED_CALLERS,
  checkCommandContracts,
  checkContentEditableSelectors,
  checkDomBundlePurity,
  checkDomRuntimeIsolation,
  checkLayerBoundaries,
  checkNodeEntrypointRuntimeWiring,
  checkOptionalSdkIsolation,
  checkPackageFilesPolicy,
  checkRedactionWiring,
  checkTraceIsolation,
  checkWorkersBoundary,
  findUndescribedSchemaProperties,
} from './rails/architecture-checks.mjs';
import {
  checkDocsAndCliParity,
  loadRepoDocsCliSnapshot,
  runDocsCliParitySelfChecks,
} from './rails/docs-cli-parity.mjs';
import {
  FORBIDDEN_BRAND_TOKEN,
  checkOssPurityEntries,
  checkRepoOssPurity,
} from './rails/oss-purity.mjs';
import {
  buildImportGraph,
  buildRepoImportGraph,
  findCycles,
  trackedFiles,
  transitiveClosure,
} from './rails/source-scanner.mjs';
import { checkSecretEncapsulation, runSecretEncapsulationSelfChecks } from './rails/secret-encapsulation.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const failures = [];
const check = async (name, fn) => {
  try {
    await fn();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const srcFiles = trackedFiles(REPO_ROOT, rel => /^src\/.*\.ts$/.test(rel) && !rel.endsWith('.d.ts'));
const graph = buildRepoImportGraph(REPO_ROOT, srcFiles);

function collectDtsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectDtsFiles(full, out);
    else if (entry.name.endsWith('.d.ts')) out.push(path.relative(REPO_ROOT, full).replaceAll('\\', '/'));
  }
  return out.sort();
}

await check('scanner-negative-fixtures', () => {
  runScannerNegativeFixtures();
});

await check('no-runtime-cycles', () => {
  assert.ok(srcFiles.length >= 50, `expected >= 50 src files, got ${srcFiles.length}`);
  assert.deepEqual(findCycles(graph.runtime), []);

  const synthetic = buildImportGraph(
    ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    file => {
      if (file === 'src/a.ts') return "import { b } from './b.js'; export const a = b;";
      if (file === 'src/b.ts') return "import { c } from './c.js'; export const b = c;";
      return "import { a } from './a.js'; export const c = a;";
    },
  );
  assert.equal(findCycles(synthetic.runtime).length, 1, 'mutation check: cycle detector must catch synthetic cycles');
});

await check('workers-boundary', () => {
  assert.deepEqual(checkWorkersBoundary(graph), []);
  runWorkersBoundarySelfChecks();
});

await check('dom-bundle-purity', () => {
  assert.deepEqual(checkDomBundlePurity(graph), []);
  runDomBundlePuritySelfChecks();
});

await check('dom-runtime-isolation', () => {
  const filesWithSources = srcFiles.map(file => [file, readFileSync(path.join(REPO_ROOT, file), 'utf8')]);
  assert.deepEqual(checkDomRuntimeIsolation(filesWithSources), []);

  const syntheticCases = [
    ['globalThis.__jevDomV1 write', ['src/observation.ts', 'const fn = () => { globalThis.__jevDomV1 = JevDOM; };']],
    ['globalThis[__jevDomV1] read', ['src/observation.ts', "const key = '__jevDomV1'; export const x = globalThis[key];"]],
    ['window.JevDOM assignment', ['src/dom-runtime.ts', 'export const s = "window.JevDOM = JevDOM;";']],
    ['globalThis[JevDOM] access', ['src/dom-runtime.ts', "export const s = \"globalThis['JevDOM']\";"]],
    ['Object.defineProperty global', ['src/dom-runtime.ts', "export const s = \"Object.defineProperty(globalThis, 'JevDOM', { value: JevDOM })\";"]],
  ];
  for (const [label, entry] of syntheticCases) {
    assert.ok(
      checkDomRuntimeIsolation([entry]).length > 0,
      `mutation check (${label}): dom-runtime-isolation must reject synthetic global JevDOM attachment`,
    );
  }
  assert.deepEqual(
    checkDomRuntimeIsolation([['src/dom-runtime.ts', 'const init = `${source()}\\nreturn Object.freeze(JevDOM);`;']]),
    [],
    'dom-runtime-isolation must allow function-scoped Object.freeze(JevDOM) handle return',
  );
});

await check('contenteditable-selectors', () => {
  const filesWithSources = srcFiles.map(file => [file, readFileSync(path.join(REPO_ROOT, file), 'utf8')]);
  assert.deepEqual(checkContentEditableSelectors(filesWithSources), []);

  const syntheticCases = [
    ['double-quoted true', ['src/dom.ts', 'el.querySelector(\'input,[contenteditable="true"]\');']],
    ['single-quoted true', ['src/dom.ts', "el.matches(\"[contenteditable='true']\");"]],
    ['unquoted true', ['src/dom.ts', "el.matches('[contenteditable=true]');"]],
    ['plaintext-only', ['src/dom.ts', 'el.matches(\'[contenteditable="plaintext-only"]\');']],
  ];
  for (const [label, entry] of syntheticCases) {
    assert.ok(
      checkContentEditableSelectors([entry]).length > 0,
      `mutation check (${label}): contenteditable-selectors must reject hardcoded contenteditable value selectors`,
    );
  }
  assert.deepEqual(
    checkContentEditableSelectors([
      ['src/dom.ts', "const isEditable = (el: Element) => el instanceof HTMLElement && el.isContentEditable; el.querySelectorAll('[contenteditable]');"],
    ]),
    [],
    'contenteditable-selectors must allow isContentEditable and bare [contenteditable] pre-filter',
  );
});

await check('layer-boundaries', () => {
  assert.deepEqual(checkLayerBoundaries(graph), []);
  runLayerBoundariesSelfChecks();
});

await check('trace-isolation', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[section] ?? {};
    for (const name of Object.keys(deps)) {
      assert.equal(/(?:^|\/)statewalk$/.test(name), false, `package.json ${section} must not depend on ${name}`);
    }
  }

  const findStatewalkImports = importMap => {
    const hits = [];
    for (const [file, deps] of importMap.entries()) {
      for (const dep of deps) {
        if (/^statewalk(?:\/|$)|\/statewalk(?:\/|$)/.test(dep)) hits.push(`${file} -> ${dep}`);
      }
    }
    return hits;
  };
  assert.deepEqual(findStatewalkImports(graph.all), [], 'src/ must have zero imports from statewalk');

  const synthetic = buildImportGraph(
    ['src/trace.ts'],
    () => "import { explore } from 'statewalk'; export const x = explore;",
  );
  assert.equal(findStatewalkImports(synthetic.all).length, 1, 'mutation check: must catch statewalk imports');

  for (const isolated of ['src/index.ts', 'src/workers.ts', 'src/dom.ts']) {
    const closure = transitiveClosure(graph.all, isolated);
    const traceRefs = [...closure].filter(dep => dep === 'src/trace.ts' || dep.startsWith('src/trace/'));
    assert.deepEqual(traceRefs, [], `${isolated} must remain isolated from src/trace*`);
  }

  assert.deepEqual(checkTraceIsolation(graph), []);
  runTraceIsolationSelfChecks();
});

await check('node-entrypoint-runtime-wiring', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(checkNodeEntrypointRuntimeWiring(graph, pkg.exports), []);

  const missingRuntime = buildImportGraph(
    ['src/trace.ts', 'src/replay/actor-pool.ts', 'src/browser.ts'],
    file => {
      if (file === 'src/trace.ts') return "export { ActorSessionPool } from './replay/actor-pool.js';";
      if (file === 'src/replay/actor-pool.ts') return "import { JevBrowser } from '../browser.js'; export const ActorSessionPool = JevBrowser;";
      return 'export class JevBrowser {}';
    },
  );
  assert.ok(
    checkNodeEntrypointRuntimeWiring(missingRuntime, { './trace': { import: './dist/trace.js' } }).length > 0,
    'mutation check: node-entrypoint-runtime-wiring must reject non-Workers export reaching src/browser.ts without src/browser/node-runtime.ts',
  );

  const workersExempt = buildImportGraph(['src/workers.ts', 'src/browser.ts'], file =>
    file === 'src/workers.ts' ? "import { JevBrowser } from './browser.js'; export const w = JevBrowser;" : 'export class JevBrowser {}',
  );
  assert.deepEqual(
    checkNodeEntrypointRuntimeWiring(workersExempt, { './workers': { import: './dist/workers.js' } }),
    [],
    'node-entrypoint-runtime-wiring must exempt ./workers',
  );

  const typeOnlySubpath = buildImportGraph(['src/mcp.ts', 'src/browser.ts'], file =>
    file === 'src/mcp.ts'
      ? "import type { JevBrowser } from './browser.js'; export type B = JevBrowser;"
      : 'export class JevBrowser {}',
  );
  assert.deepEqual(
    checkNodeEntrypointRuntimeWiring(typeOnlySubpath, { './mcp': { import: './dist/mcp.js' } }),
    [],
    'node-entrypoint-runtime-wiring must allow borrowed-core subpaths with type-only browser imports',
  );
});

await check('redaction-wiring', () => {
  assert.equal(REDACTION_REQUIRED_CALLERS.length, 13, 'REDACTION_REQUIRED_CALLERS must cover all 13 output/persistence modules');
  assert.deepEqual(checkRedactionWiring(graph), []);

  for (const caller of REDACTION_REQUIRED_CALLERS) {
    const missingImport = buildImportGraph([caller, 'src/redact.ts'], file =>
      file === caller ? 'export const run = () => 1;' : 'export const redactString = (s: string) => s;',
    );
    assert.ok(
      checkRedactionWiring(missingImport, [caller]).length > 0,
      `mutation check: redaction-wiring must fail when ${caller} omits src/redact.ts`,
    );
  }

  const stdioWithoutRedact = {
    ...graph,
    runtime: new Map(
      [...graph.runtime.entries()].map(([file, deps]) => [
        file,
        file === 'src/stdio.ts' ? deps.filter(dep => dep !== 'src/redact.ts') : deps,
      ]),
    ),
  };
  assert.ok(
    checkRedactionWiring(stdioWithoutRedact).some(v => v.includes('src/stdio.ts')),
    'mutation check: redaction-wiring must fail when src/stdio.ts omits src/redact.ts',
  );

  const impureLeaf = buildImportGraph(['src/cli.ts', 'src/redact.ts'], file =>
    file === 'src/cli.ts'
      ? "import { redactString } from './redact.js'; export const r = redactString;"
      : "import { readFileSync } from 'node:fs'; export const redactString = (s: string) => String(readFileSync) + s;",
  );
  assert.ok(
    checkRedactionWiring(impureLeaf, ['src/cli.ts']).length > 0,
    'mutation check: redaction-wiring must fail when src/redact.ts imports a Node builtin',
  );
});

await check('secret-encapsulation', () => {
  const filesWithSources = srcFiles.map(file => [file, readFileSync(path.join(REPO_ROOT, file), 'utf8')]);
  assert.deepEqual(checkSecretEncapsulation(filesWithSources), []);
  runSecretEncapsulationSelfChecks();
});

await check('oss-purity', () => {
  const result = checkRepoOssPurity(REPO_ROOT);
  assert.ok(result.fileCount > 0, 'oss-purity must scan tracked repository files');
  assert.deepEqual(result.violations, []);

  const badFilename = checkOssPurityEntries([
    { file: `test/${FORBIDDEN_BRAND_TOKEN}-production.test.mjs`, content: 'export const ok = true;\n' },
  ]);
  assert.equal(badFilename.length, 1, 'mutation check: oss-purity must catch forbidden filenames');

  const badContent = checkOssPurityEntries([
    { file: 'test/sample.test.mjs', content: `const url = 'https://app.${FORBIDDEN_BRAND_TOKEN}.dev/login';\n` },
  ]);
  assert.equal(badContent.length, 1, 'mutation check: oss-purity must catch forbidden file contents');

  const allowedRepoUrl = checkOssPurityEntries([
    { file: 'package.json', content: `{"url":"https://github.com/${FORBIDDEN_BRAND_TOKEN}-learning/jev-browser.git"}\n` },
  ]);
  assert.deepEqual(allowedRepoUrl, [], 'oss-purity must allow canonical GitHub repository URL in package.json');

  const forbiddenInPackageJson = checkOssPurityEntries([
    { file: 'package.json', content: `{"homepage":"https://app.${FORBIDDEN_BRAND_TOKEN}.dev"}\n` },
  ]);
  assert.equal(forbiddenInPackageJson.length, 1, 'mutation check: oss-purity must still catch forbidden domains in package.json');
});

await check('optional-sdk-isolation', () => {
  const dtsFiles = collectDtsFiles(path.join(REPO_ROOT, 'dist'));
  assert.ok(dtsFiles.length >= 80, `expected >= 80 emitted dist/**/*.d.ts files, got ${dtsFiles.length}`);
  const dtsGraph = buildRepoImportGraph(REPO_ROOT, dtsFiles);
  assert.deepEqual(checkOptionalSdkIsolation(graph, dtsGraph), []);
  runOptionalSdkIsolationSelfChecks();
});

let commandCount = 0;
await check('contract-wiring', async () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const importPath = typeof target === 'string' ? target : target.import;
    const typesPath = typeof target === 'string' ? undefined : target.types;
    assert.ok(existsSync(path.join(REPO_ROOT, importPath)), `missing dist export for ${subpath}: ${importPath}`);
    if (typesPath) {
      assert.ok(existsSync(path.join(REPO_ROOT, typesPath)), `missing dist types for ${subpath}: ${typesPath}`);
    }
  }
  for (const [binName, binPath] of Object.entries(pkg.bin)) {
    assert.ok(existsSync(path.join(REPO_ROOT, binPath)), `missing bin target for ${binName}: ${binPath}`);
  }

  const { commandSchemas, commandDescriptions } = await import('../dist/commands.js');
  commandCount = Object.keys(commandSchemas).length;
  assert.deepEqual(checkCommandContracts(commandSchemas, commandDescriptions), []);

  const dummySchema = { safeParse: () => ({ success: true }) };
  assert.ok(
    checkCommandContracts({ a: dummySchema, b: dummySchema }, { a: 'Real description.' }).length > 0,
    'mutation check: contract-wiring must fail when a command description is missing',
  );
  assert.ok(
    checkCommandContracts(
      { hover: dummySchema },
      { hover: 'Execute native Playwright hover on the selected browser session. No model call.' },
    ).length > 0,
    'mutation check: contract-wiring must fail on fallback descriptions',
  );
});

await check('mcp-schema-descriptions', async () => {
  const [{ Client, InMemoryTransport }, { createMcpServer }] = await Promise.all([
    import('@modelcontextprotocol/client'),
    import('../dist/mcp.js'),
  ]);
  const server = createMcpServer(
    async () => {
      throw new Error('Unexpected browser startup during schema check');
    },
    { toolProfile: 'full', vision: true },
  );
  const client = new Client({ name: 'check-architecture', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    const { tools } = await client.listTools();
    assert.equal(tools.length, commandCount, `expected ${commandCount} MCP tools with vision: true, got ${tools.length}`);
    const undescribed = tools.flatMap(tool => findUndescribedSchemaProperties(tool.name, tool.inputSchema));
    assert.deepEqual(undescribed, [], `undescribed MCP schema properties: ${undescribed.join(', ')}`);
  } finally {
    await client.close();
    await server.close();
  }

  const syntheticSchema = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        description: 'Outer list.',
        items: {
          type: 'object',
          properties: {
            ok: { type: 'string', description: 'Described.' },
            missing: { type: 'string' },
          },
        },
      },
      extra: {
        type: 'object',
        description: 'Map of entries.',
        additionalProperties: {
          anyOf: [
            { type: 'string' },
            { type: 'object', properties: { nested: { type: 'boolean' } } },
          ],
        },
      },
    },
  };
  assert.deepEqual(
    findUndescribedSchemaProperties('browser_synthetic', syntheticSchema),
    ['browser_synthetic.items[].missing', 'browser_synthetic.extra.*.anyOf[1].nested'],
    'mutation check: recursive schema checker must catch undescribed nested properties',
  );
});

await check('package-files-policy', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(checkPackageFilesPolicy(pkg.files), []);

  const invalidCases = [
    ['wholesale docs', ['dist', 'docs']],
    ['wholesale docs slash', ['dist', 'docs/']],
    ['recursive docs glob', ['dist', 'docs/**']],
    ['internal plans dir', ['dist', 'docs/*.md', 'docs/plans/']],
    ['internal superpowers file', ['dist', 'docs/*.md', 'docs/superpowers/specs/design.md']],
    ['internal releases dir', ['dist', 'docs/*.md', 'docs/releases/0.18.3.md']],
    ['missing public docs', ['dist', 'README.md']],
  ];
  for (const [label, mutatedFiles] of invalidCases) {
    assert.ok(
      checkPackageFilesPolicy(mutatedFiles).length > 0,
      `mutation check (${label}): package-files-policy must reject mutated package.json#files`,
    );
  }
});

await check('docs-cli-parity', async () => {
  const { capabilityNames } = await import('../dist/capabilities.js');
  const snapshot = loadRepoDocsCliSnapshot(REPO_ROOT, capabilityNames);
  assert.ok(snapshot.browserMethods.length >= 25, `expected >= 25 public JevBrowser methods, got ${snapshot.browserMethods.length}`);
  assert.ok(snapshot.cliSubcommands.includes('skills get'), 'CLI subcommand extractor must detect skills get');
  assert.ok(snapshot.cliSubcommands.includes('export-playwright'), 'CLI subcommand extractor must detect export-playwright');
  assert.deepEqual(checkDocsAndCliParity(snapshot), []);
  runDocsCliParitySelfChecks(snapshot);
});

if (failures.length > 0) {
  console.error('Architecture guardrail checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log(
  `check:arch passed (${srcFiles.length} src modules, ${commandCount} commands, AST scanner, cycles, boundaries, secrets & contracts verified with mutation self-checks).`,
);
