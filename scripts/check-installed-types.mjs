import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const { devDependencies } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

function exec(directory, baseEnv, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: directory,
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Installed typecheck timed out: ${args.slice(1).join(' ')}\n${stdout.slice(-4000)}\n${stderr.slice(-4000)}`));
    }, 120_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function run(directory, baseEnv, args) {
  const result = await exec(directory, baseEnv, args);
  if (result.code !== 0) {
    throw new Error(`Installed typecheck failed (${result.code})\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

const DIAGNOSTIC_LINE_RE = /^(.+?)\(\d+,\d+\):\s+error TS\d+:/;

export async function isUpstreamPlaywrightDiagnostic(line, directory, playwrightCoreRoot) {
  const match = DIAGNOSTIC_LINE_RE.exec(line);
  if (!match) return false;
  const resolved = resolve(directory, match[1]);
  const canonical = await realpath(resolved).catch(() => resolved);
  const rel = relative(playwrightCoreRoot, canonical);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

async function runAllowingUpstreamPlaywright(directory, baseEnv, tsconfigFile) {
  const result = await exec(directory, baseEnv, [tscBin, '--project', tsconfigFile, '--pretty', 'false']);
  if (result.code === 0) return { ignoredPlaywrightDiagnostics: 0 };
  const combined = `${result.stdout}\n${result.stderr}`;
  const diagnostics = combined
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /error TS\d+:/.test(line));
  if (diagnostics.length === 0) {
    throw new Error(`Installed typecheck (${tsconfigFile}) failed (${result.code})\n${result.stdout}\n${result.stderr}`);
  }
  const playwrightCoreRoot = await realpath(join(directory, 'node_modules', 'playwright-core'));
  const disallowed = [];
  for (const line of diagnostics) {
    if (!(await isUpstreamPlaywrightDiagnostic(line, directory, playwrightCoreRoot))) {
      disallowed.push(line);
    }
  }
  if (disallowed.length > 0) {
    throw new Error(
      `Installed typecheck (${tsconfigFile}) reported diagnostics outside playwright-core:\n${disallowed.join('\n')}`,
    );
  }
  return { ignoredPlaywrightDiagnostics: diagnostics.length };
}

const CONSUMER_FIXTURE = `import type { Locator, Page } from 'playwright-core';
import {
  JevBrowser,
  JevDecisionEngine,
  OpenAIDecisionEngine,
  SystemOneScreenJudge,
  createDecisionEngine,
  type DecisionChoiceQuestion,
  type DecisionEngine,
  type DecisionFetch,
  type DecisionJson,
  type DecisionRequest,
  type DecisionResult,
  type DecisionState,
  type DecisionUsage,
  type JevOptions,
  type OpenAIDecisionOptions,
  type ScreenJudge,
  type ScreenJudgeOutput,
} from '@tontoko/jev-browser';
import { createMcpServer, type ToolProfile } from '@tontoko/jev-browser/mcp';
import { semanticMatchers, type SemanticMatcherOptions } from '@tontoko/jev-browser/playwright';
import {
  ActorSessionPool,
  createFaultScope,
  parseTrace,
  replayTrace,
  type FaultScope,
  type Trace,
  type TraceReplayResult,
} from '@tontoko/jev-browser/trace';
import {
  attachBrowserRunPage,
  launchBrowserRun,
  type BrowserRunOptions,
  type BrowserRunSession,
  type DecisionRequest as WorkerDecisionRequest,
  type DecisionResult as WorkerDecisionResult,
} from '@tontoko/jev-browser/workers';

type IsAny<T> = 0 extends 1 & T ? true : false;
type AssertNotAny<T> = IsAny<T> extends true ? never : true;

export const stateNotAny: AssertNotAny<DecisionRequest['state']> = true;
export const questionsNotAny: AssertNotAny<DecisionRequest['questions']> = true;
export const usageNotAny: AssertNotAny<NonNullable<DecisionResult['usage']>> = true;
export const fetchNotAny: AssertNotAny<NonNullable<JevOptions['fetch']>> = true;
export const workerStateNotAny: AssertNotAny<WorkerDecisionRequest['state']> = true;
export const workerUsageNotAny: AssertNotAny<NonNullable<WorkerDecisionResult['usage']>> = true;

const customFetch: DecisionFetch = async (input: string, init?: RequestInit): Promise<Response> =>
  globalThis.fetch(input, init);

const entry: DecisionState = { ok: true, items: [1, 'two', null] satisfies DecisionJson[] };
const question: DecisionChoiceQuestion = {
  type: 'choice',
  instructions: 'Pick one',
  criteria: { a: entry, b: 'fallback', c: null },
};
const request: DecisionRequest = { state: entry, questions: { action: question } };
const usage: DecisionUsage = { input_tokens: 12, output_tokens: 4 };
const result: DecisionResult = { answers: { action: { choice: 'a', confidence: 0.9 } }, usage };

const jevOptionsWithGlobalFetch: JevOptions = { provider: 'openai', baseURL: 'http://127.0.0.1:8080/v1', model: 'test', fetch: globalThis.fetch };
const jevOptionsWithCustomFetch: JevOptions = { provider: 'jev', apiKey: 'test', fetch: customFetch };
const openAiOptionsWithGlobalFetch: OpenAIDecisionOptions = { baseURL: 'http://127.0.0.1:8080/v1', model: 'test', fetch: globalThis.fetch };
const openAiOptionsWithCustomFetch: OpenAIDecisionOptions = { baseURL: 'http://127.0.0.1:8080/v1', model: 'test', fetch: customFetch };

export function exerciseEntrypoints(page: Page, locator: Locator, binding: unknown): {
  engineA: DecisionEngine;
  engineB: DecisionEngine;
  engineC: DecisionEngine;
  mcpProfile: ToolProfile;
  matcherOpts: SemanticMatcherOptions;
  workerOpts: BrowserRunOptions;
  workerSession: Promise<BrowserRunSession>;
  workerBrowser: JevBrowser;
  screenshotBytes: Promise<Uint8Array>;
  judge: ScreenJudge;
  judgeOut: Promise<ScreenJudgeOutput>;
  request: DecisionRequest;
  result: DecisionResult;
} {
  const engineA = createDecisionEngine(jevOptionsWithGlobalFetch);
  const engineB = new OpenAIDecisionEngine(openAiOptionsWithGlobalFetch);
  const engineC = new JevDecisionEngine(jevOptionsWithCustomFetch);
  void new OpenAIDecisionEngine(openAiOptionsWithCustomFetch);
  const browser = new JevBrowser({ page, engine: engineA });
  const screenshotBytes: Promise<Uint8Array> = browser.screenshot();
  const judge: ScreenJudge = new SystemOneScreenJudge({ baseURL: 'https://judge.example.test', model: 'test' });
  const judgeOut: Promise<ScreenJudgeOutput> = judge.judge({ images: [], state: {}, items: { ok: 'Is it ok?' } });
  const mcpProfile: ToolProfile = 'compact';
  void createMcpServer(browser, { toolProfile: mcpProfile });
  const matcherOpts: SemanticMatcherOptions = { property: 'text' };
  const matchers = semanticMatchers(browser);
  void matchers.toSemanticallyMatch(locator, 'Saved', matcherOpts);
  const workerOpts: BrowserRunOptions = { keepAlive: 60_000, engine: engineB };
  const workerSession = launchBrowserRun(binding, workerOpts);
  const workerBrowser = attachBrowserRunPage(page, { engine: engineC });
  const pool = new ActorSessionPool({ mode: 'single', browser });
  const faultScope: FaultScope = createFaultScope();
  const parsedTrace: Trace = parseTrace({ init: { ok: true }, steps: [] });
  const traceReplay: Promise<TraceReplayResult> = replayTrace(parsedTrace, { actorPool: pool, actions: {} });
  void faultScope;
  void traceReplay;
  return {
    engineA,
    engineB,
    engineC,
    mcpProfile,
    matcherOpts,
    workerOpts,
    workerSession,
    workerBrowser,
    screenshotBytes,
    judge,
    judgeOut,
    request,
    result,
  };
}
`;

const WORKERS_CONSUMER_FIXTURE = `import {
  JevBrowser,
  OpenAIDecisionEngine,
  attachBrowserRunPage,
  createDecisionEngine,
  launchBrowserRun,
  type BrowserRunOptions,
  type BrowserRunSession,
  type DecisionEngine,
  type DecisionRequest,
  type DecisionResult,
  type ScreenJudge,
  type ScreenJudgeInput,
  type ScreenJudgeResult,
} from '@tontoko/jev-browser/workers';

export function exerciseWorkersEntrypoint(binding: unknown, page: unknown, judge: ScreenJudge): {
  engine: DecisionEngine;
  session: Promise<BrowserRunSession>;
  browser: JevBrowser;
  screenshotBytes: Promise<Uint8Array>;
  sampleRequest: DecisionRequest;
  sampleResult: DecisionResult;
  judgeInput: ScreenJudgeInput;
  judgeResultType: ScreenJudgeResult | undefined;
} {
  const engine = createDecisionEngine({
    provider: 'openai',
    baseURL: 'https://api.example.test/v1',
    model: 'test',
    fetch: globalThis.fetch,
  });
  void new OpenAIDecisionEngine({
    baseURL: 'https://api.example.test/v1',
    model: 'test',
    fetch: globalThis.fetch,
  });
  const opts: BrowserRunOptions = { keepAlive: 60_000, engine };
  const session = launchBrowserRun(binding, opts);
  const browser = attachBrowserRunPage(page, { engine, judge });
  const screenshotBytes: Promise<Uint8Array> = browser.screenshot();
  const sampleRequest: DecisionRequest = {
    state: { ok: true },
    questions: { action: { type: 'choice', instructions: 'Pick one', criteria: { a: 'ok' } } },
  };
  const sampleResult: DecisionResult = { answers: { action: { choice: 'a', confidence: 1 } } };
  const judgeInput: ScreenJudgeInput = { images: [], state: {}, items: { ok: 'Is it ok?' } };
  return { engine, session, browser, screenshotBytes, sampleRequest, sampleResult, judgeInput, judgeResultType: undefined };
}
`;

async function assertDisposableLibReferences(distDir) {
  const checked = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
        const text = await readFile(full, 'utf8');
        if (/\bSymbol\.(?:asyncDispose|dispose)\b/.test(text)) {
          checked.push(full);
          assert.match(
            text,
            /^\/\/\/\s*<reference\s+lib=["']esnext\.disposable["'](?:\s+preserve=["']true["'])?\s*\/>/m,
            `${full} references Symbol.dispose/asyncDispose without an emitted esnext.disposable lib reference`,
          );
        }
      }
    }
  }
  await walk(distDir);
  assert.ok(checked.length >= 2, `Expected at least 2 .d.ts files with disposable symbols, found ${checked.length}`);
}

export async function checkInstalledTypes(npm, tarball, baseEnv) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'jev-types-consumer-')));
  try {
    await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    await run(directory, baseEnv, [
      npm,
      'install',
      '--omit=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      tarball,
      `playwright-core@${devDependencies['playwright-core']}`,
      `@types/node@${devDependencies['@types/node']}`,
    ]);
    await assert.rejects(
      access(join(directory, 'node_modules', '@typesafe-ai', 'sdk')),
      { code: 'ENOENT' },
      '@typesafe-ai/sdk must not be installed under --omit=optional',
    );
    await assertDisposableLibReferences(join(directory, 'node_modules', '@tontoko', 'jev-browser', 'dist'));
    const sharedCompilerOptions = {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: false,
      noEmit: true,
    };
    await writeFile(join(directory, 'consumer.ts'), CONSUMER_FIXTURE);
    await writeFile(join(directory, 'consumer-workers.ts'), WORKERS_CONSUMER_FIXTURE);

    await writeFile(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          ...sharedCompilerOptions,
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          types: ['node'],
        },
        include: ['consumer.ts'],
      }, null, 2),
    );
    await writeFile(
      join(directory, 'tsconfig.no-dom.json'),
      JSON.stringify({
        compilerOptions: {
          ...sharedCompilerOptions,
          lib: ['ES2022'],
          types: ['node'],
        },
        include: ['consumer.ts'],
      }, null, 2),
    );
    await writeFile(
      join(directory, 'tsconfig.workers.json'),
      JSON.stringify({
        compilerOptions: {
          ...sharedCompilerOptions,
          lib: ['ES2022', 'WebWorker'],
          types: [],
        },
        include: ['consumer-workers.ts'],
      }, null, 2),
    );
    await writeFile(
      join(directory, 'tsconfig.exact-optional.json'),
      JSON.stringify({
        compilerOptions: {
          ...sharedCompilerOptions,
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          types: ['node'],
          exactOptionalPropertyTypes: true,
        },
        include: ['consumer.ts'],
      }, null, 2),
    );

    await run(directory, baseEnv, [tscBin, '--project', 'tsconfig.json']);
    await runAllowingUpstreamPlaywright(directory, baseEnv, 'tsconfig.no-dom.json');
    await runAllowingUpstreamPlaywright(directory, baseEnv, 'tsconfig.workers.json');
    await run(directory, baseEnv, [tscBin, '--project', 'tsconfig.exact-optional.json']);

    const offlineEnv = { ...baseEnv, JEV_API_KEY: '', TYPESAFE_API_KEY: '' };
    const errorsModuleUrl = pathToFileURL(
      join(directory, 'node_modules', '@tontoko', 'jev-browser', 'dist', 'errors.js'),
    ).href;
    await run(directory, offlineEnv, [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import {
          BrowserError,
          JevDecisionEngine,
          TieredDecisionEngine,
          createDecisionEngine,
        } from '@tontoko/jev-browser';
        const { publicError } = await import(${JSON.stringify(errorsModuleUrl)});

        await assert.rejects(
          () => import('@typesafe-ai/sdk'),
          { code: 'ERR_MODULE_NOT_FOUND' },
          '@typesafe-ai/sdk must be absent at runtime under --omit=optional',
        );

        const request = {
          state: { screen: 'omit-optional-runtime' },
          questions: {
            action: {
              type: 'choice',
              instructions: 'Pick one',
              criteria: { a: 'Submit', __none__: 'No match' },
            },
          },
        };

        const jev = new JevDecisionEngine({ baseURL: 'http://127.0.0.1:8765' });
        let caught;
        try {
          await jev.decide(request);
          assert.fail('Expected JevDecisionEngine.decide() to reject without @typesafe-ai/sdk');
        } catch (error) {
          caught = error;
        }
        assert.ok(caught instanceof BrowserError);
        assert.equal(caught.code, 'CONFIG');
        assert.equal(caught.retryable, false);
        assert.match(caught.message, /@typesafe-ai\\/sdk/);
        assert.match(caught.message, /provider: "openai"/);

        const pub = publicError(caught);
        assert.equal(pub.code, 'CONFIG');
        assert.equal(pub.retryable, false);
        assert.equal(pub.message, caught.message);
        assert.equal('cause' in pub, false);

        let escalationCalls = 0;
        const tiered = new TieredDecisionEngine({
          primary: jev,
          escalation: {
            async decide() {
              escalationCalls++;
              return { answers: { action: { choice: 'a', confidence: 0.99 } }, model: 'esc' };
            },
          },
        });
        await assert.rejects(
          () => tiered.decide(request),
          error => error instanceof BrowserError && error.code === 'CONFIG' && error.retryable === false,
        );
        assert.equal(escalationCalls, 0);
        assert.equal(tiered.stats.escalatedOnError, 0);

        const openAi = createDecisionEngine({
          provider: 'openai',
          baseURL: 'http://127.0.0.1:8765/v1',
          model: 'offline-test',
          fetch: async () =>
            Response.json({
              model: 'offline-test',
              choices: [{ message: { content: JSON.stringify({ answers: { action: { choice: 'a', confidence: 0.95 } } }) } }],
              usage: { prompt_tokens: 5, completion_tokens: 2 },
            }),
        });
        const result = await openAi.decide(request);
        assert.equal(result.answers.action.choice, 'a');
        assert.equal(result.model, 'offline-test');
      `,
    ]);
    return {
      installedTypesOmitOptional: true,
      installedTypesNoDom: true,
      installedTypesWorkersNoNode: true,
      installedTypesExactOptional: true,
      installedRuntimeOmitOptional: true,
    };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  }
}
