import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { inputAction, inspectCommitForm, matchesControl, readControl } from '../dist/bindings.js';
import { wireDecisionRequest } from '../dist/decision.js';
import { actionDescription, modelElement, modelFrame, modelTexts } from '../dist/actions.js';
import { buildRegionDecisionRequest } from '../dist/runner/prompts.js';
import { OpenAIDecisionEngine } from '../dist/openai-decision.js';
import { runCommitPreCheck } from '../dist/runner/commit.js';
import { diffStates } from '../dist/trace/diagnostics.js';
import { replayTrace } from '../dist/trace/runner.js';

const execFileAsync = promisify(execFile);

test('#277: owned model observations omit main-frame metadata before caller-safe wire serialization', () => {
  const element = { id: 'e0_0', frame: 0, role: 'button', name: 'Go', context: 'Toolbar' };
  const request = {
    state: {
      context: { frame: 0, label: 'first animation frame' },
      page: {
        elements: [modelElement(element)],
        texts: modelTexts([
          { id: 't0_0', frame: 0, role: 'paragraph', text: 'Main', context: 'Body' },
          { id: 't1_0', frame: 1, role: 'paragraph', text: 'Child', context: 'Iframe' },
        ]),
        records: [modelFrame({ id: 'record0_0', frame: 0, context: 'Row 1', textIds: ['t0_0'] })],
      },
    },
    questions: {
      q: {
        type: 'choice',
        criteria: {
          first: { frame: 0 },
          second: { frame: 1 },
          action: actionDescription({ kind: 'click', target: element }),
        },
      },
    },
  };

  const wired = wireDecisionRequest(request);
  assert.equal(wired.state.context.frame, 0);
  assert.equal(wired.questions.q.criteria.first.frame, 0);
  assert.equal(wired.questions.q.criteria.second.frame, 1);
  assert.equal('frame' in wired.state.page.elements[0], false);
  assert.equal('frame' in wired.state.page.texts[0], false);
  assert.equal(wired.state.page.texts[1].frame, 1);
  assert.equal('frame' in wired.state.page.records[0], false);
  assert.equal('frame' in wired.questions.q.criteria.action.target, false);
  // Original request is unmutated.
  assert.equal(element.frame, 0);
  assert.equal(JSON.stringify(wired), JSON.stringify(request));
  const regions = [{ id: 'r0', role: 'region', name: 'Main', context: 'Main', frame: 0 }, { id: 'r1', role: 'region', name: 'Child', context: 'Child', frame: 1 }];
  const regionRequest = buildRegionDecisionRequest('pick', 'act', regions);
  assert.equal(Object.hasOwn(regionRequest.state.regions[0], 'frame'), false);
  assert.equal(Object.hasOwn(regionRequest.questions.region.criteria.r0, 'frame'), false);
  assert.equal(regionRequest.questions.region.criteria.r1.frame, 1);
  assert.equal(regions[0].frame, 0);
});

test('#277: coincidentally DOM-shaped caller JSON and ordinary false/empty values stay exact', () => {
  const caller = { frame: 0, context: 'interview', role: 'teacher', id: 'candidate-1', disabled: false, selected: false, label: '', events: [] };
  const ordinary = { state: { context: caller, actions: { callerTask: 'preserve me' }, simple: { frame: 0 } }, questions: { q: { type: 'choice', criteria: { candidate: caller } } } };
  assert.deepEqual(wireDecisionRequest(ordinary), ordinary);
  const openai = new OpenAIDecisionEngine({ baseURL: 'http://127.0.0.1:9/', model: 'fixture' });
  assert.deepEqual(openai.prepareRequest(ordinary).request, ordinary);
  const effect = { type: 'choice', criteria: { advance: 'advance', commit: 'commit' } };
  const criteria = { a1: { name: 'First' }, a2: { name: 'Second' }, __none__: 'none' };
  const questions = { action: { type: 'choice', criteria }, effect_a1: effect, effect_a2: effect };
  const nonduplicate = openai.prepareRequest({ state: ordinary.state, questions }).request;
  assert.deepEqual(nonduplicate.state, ordinary.state);
  for (const actions of [
    { a1: criteria.a1 },
    { a1: criteria.a1, a2: criteria.a2 },
    { ...criteria },
    { a1: { ...criteria.a1, enabled: false } },
  ]) {
    const raw = { state: { ...ordinary.state, actions }, questions: { ...questions, effect_a2: { type: 'choice', instructions: 'Only classify the alternate', criteria: { yes: 'yes', no: 'no' } } } };
    assert.deepEqual(openai.prepareRequest(raw).request, raw, 'caller state and criteria are opaque, even when actions coincide with offered choices');
  }
  assert.equal(caller.frame, 0);
});

test('#271: diffStates escapes dots, backslashes, and brackets so literal keys never collide with nested or array paths', () => {
  const dotDiffs = diffStates(
    { 'course.name': 'A', course: { name: 'B' } },
    { 'course.name': 'C', course: { name: 'D' } },
  );
  assert.deepEqual(dotDiffs.map(d => d.path).sort(), ['course.name', 'course\\.name']);

  const bracketDiffs = diffStates(
    { 'slots[0]': 'X', slots: ['Y'] },
    { 'slots[0]': 'X2', slots: ['Y2'] },
  );
  assert.deepEqual(bracketDiffs.map(d => d.path).sort(), ['slots[0]', 'slots\\[0\\]']);

  const simpleDiffs = diffStates({ user: { name: 'A' }, items: [{ id: 1 }] }, { user: { name: 'B' }, items: [{ id: 2 }] });
  assert.deepEqual(simpleDiffs.map(d => d.path), ['items[0].id', 'user.name']);
});

test('#271: the root marker is distinct from a literal dollar key and its descendants', () => {
  const paths = (expected, observed) => diffStates(expected, observed).map(d => d.path);
  assert.deepEqual(paths({ '$': { x: 1 }, x: 1 }, { '$': { x: 2 }, x: 2 }), ['\\$.x', 'x']);
  assert.deepEqual(paths(1, 2), ['$']);
  assert.deepEqual(paths({ '$': 1 }, { '$': 2 }), ['\\$']);
  assert.deepEqual(paths([1], [2]), ['$[0]']);
  assert.deepEqual(paths({ '$': [1] }, { '$': [2] }), ['\\$[0]']);
  assert.deepEqual(paths({ '$': 1, '\\$': 1 }, { '$': 2, '\\$': 2 }), ['\\$', '\\\\$']);
  assert.deepEqual(paths({ outer: { '$': { x: 1 } } }, { outer: { '$': { x: 2 } } }), ['outer.\\$.x']);
  assert.deepEqual(paths({ '$': 1 }, {}), ['\\$']);
  assert.deepEqual(paths({}, { '$': 1 }), ['\\$']);
});

test('#270: replayTrace throwOnFailure preserves cleanupCount and cleanupErrors alongside primary oracle failures', async () => {
  const fakeBrowser = { page: () => ({ url: () => 'https://example.test/' }) };
  const makeAdapter = ({ failOracle, failCleanup }) => ({
    browser: fakeBrowser,
    actions: { stepA: async () => {} },
    faults: {
      inject: async () => () => {
        if (failCleanup) throw new Error('restore fixture failed');
      },
    },
    observe: async ctx => ({ count: failOracle && ctx.phase === 'step' ? 99 : 1 }),
  });
  const trace = { init: { count: 1 }, steps: [{ action: 'stepA', kind: 'action', state: { count: 1 } }], fault: 'inject' };

  // Combined failure: return mode vs throwOnFailure parity.
  const returned = await replayTrace(trace, makeAdapter({ failOracle: true, failCleanup: true }), { throwOnFailure: false });
  assert.equal(returned.ok, false);
  assert.equal(returned.failure.phase, 'oracle');
  assert.equal(returned.cleanupCount, 1);
  assert.deepEqual(returned.cleanupErrors, ['restore fixture failed']);

  await assert.rejects(
    replayTrace(trace, makeAdapter({ failOracle: true, failCleanup: true }), { throwOnFailure: true }),
    err => {
      assert.equal(err.code, 'ASSERTION_FAILED');
      assert.match(err.message, /restore fixture failed/);
      assert.equal(err.details.failure.phase, 'oracle');
      assert.equal(err.details.cleanupCount, 1);
      assert.deepEqual(err.details.cleanupErrors, ['restore fixture failed']);
      return true;
    },
  );

  // Cleanup-only failure in throw mode.
  await assert.rejects(
    replayTrace(trace, makeAdapter({ failOracle: false, failCleanup: true }), { throwOnFailure: true }),
    err => {
      assert.equal(err.code, 'ACTION_FAILED');
      assert.equal(err.details.failure.phase, 'cleanup');
      assert.equal(err.details.cleanupCount, 1);
      assert.deepEqual(err.details.cleanupErrors, ['restore fixture failed']);
      return true;
    },
  );
});

test('#276 & #246: formnovalidate draft submitter bypasses full-form validation and NBSP option labels match canonical identity', async () => {
  class MockButton {
    constructor(type, formNoValidate, form) {
      this.type = type;
      this.formNoValidate = formNoValidate;
      this.form = form;
      this.isConnected = true;
    }
    getAttribute() { return null; }
    closest() { return this.form; }
  }
  class MockInput {
    constructor({ value = '', valid = true, willValidate = true, form }) {
      this.value = value;
      this.validity = { valid };
      this.willValidate = willValidate;
      this.form = form;
      this.isConnected = true;
    }
    getAttribute() { return null; }
    closest() { return this.form; }
  }
  class MockSelect {
    constructor(options, selectedIndex, form) {
      this.options = options;
      this.selectedIndex = selectedIndex;
      this.multiple = false;
      this.validity = { valid: true };
      this.willValidate = true;
      this.form = form;
      this.isConnected = true;
    }
    getAttribute() { return null; }
    closest() { return this.form; }
  }
  const prevBtn = globalThis.HTMLButtonElement;
  const prevIn = globalThis.HTMLInputElement;
  const prevSel = globalThis.HTMLSelectElement;
  const prevTA = globalThis.HTMLTextAreaElement;
  const prevHTML = globalThis.HTMLElement;
  globalThis.HTMLButtonElement = MockButton;
  globalThis.HTMLInputElement = MockInput;
  globalThis.HTMLSelectElement = MockSelect;
  globalThis.HTMLTextAreaElement = class {};
  globalThis.HTMLElement = class {};

  try {
    const form = {
      noValidate: false,
      elements: [],
      closest: () => null,
      querySelectorAll: () => [],
    };
    const titleInput = new MockInput({ value: '', valid: false, willValidate: true, form });
    const noteInput = new MockInput({ value: 'Draft note', valid: true, willValidate: true, form });
    const disabledInvalid = new MockInput({ value: '', valid: false, willValidate: false, form });
    const planSelect = new MockSelect(
      [
        { index: 0, label: 'Basic', value: 'basic' },
        { index: 1, label: 'Gold\u00a0Plan', value: 'gold' },
      ],
      1,
      form,
    );
    const draftBtn = new MockButton('submit', true, form);
    const publishBtn = new MockButton('submit', false, form);
    form.elements = [titleInput, noteInput, disabledInvalid, planSelect, draftBtn, publishBtn];

    const frame = { id: 'main' };
    const makeRef = (node, info) => ({
      frame,
      info,
      signature: 'sig',
      handle: {
        evaluate: async (fn, payload) => {
          const unwrap = x => (x && x._node ? x._node : x);
          if (payload && typeof payload === 'object') {
            return fn(node, {
              ...payload,
              form: payload.form.map(unwrap),
              submitter: payload.submitter.map(unwrap),
              controls: payload.controls.map(unwrap),
              required: payload.required.map(unwrap),
            });
          }
          return fn(node);
        },
        _node: node,
      },
    });

    // #246: NBSP label in DOM matches normalized expected identity from inputAction
    const selectInfo = {
      id: 'e_plan', frame: 0, role: 'combobox', name: 'Plan', context: '', tag: 'select', inputType: '',
      disabled: false, readOnly: false, fillable: false, multiple: false,
      options: [
        { index: 0, label: 'Basic', value: 'basic', selected: false, disabled: false },
        { index: 1, label: 'Gold Plan', value: 'gold', selected: false, disabled: false },
      ],
    };
    const planRef = makeRef(planSelect, selectInfo);
    const planInput = { path: 'plan', label: 'Plan', value: 'gold', applied: true, ref: planRef };
    const expectedPlan = inputAction(planInput, selectInfo);
    assert.ok(expectedPlan);
    const observedPlan = await readControl(planRef);
    assert.equal(matchesControl(observedPlan, expectedPlan.expected), true);

    // #276: Draft submitter with formNoValidate succeeds; Publish submitter stops with missing-input.
    const noteInfo = {
      id: 'e_note', frame: 0, role: 'textbox', name: 'Note', context: '', tag: 'input', inputType: 'text',
      disabled: false, readOnly: false, fillable: true,
    };
    const titleInfo = {
      id: 'e_title', frame: 0, role: 'textbox', name: 'Title', context: '', tag: 'input', inputType: 'text',
      required: true, disabled: false, readOnly: false, fillable: true,
    };
    const draftInfo = { id: 'e_draft', frame: 0, role: 'button', name: 'Save draft', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false };
    const publishInfo = { id: 'e_pub', frame: 0, role: 'button', name: 'Publish', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false };

    const noteRef = makeRef(noteInput, noteInfo);
    const titleRef = makeRef(titleInput, titleInfo);
    const draftRef = makeRef(draftBtn, draftInfo);
    const publishRef = makeRef(publishBtn, publishInfo);

    const draftCheck = await inspectCommitForm({ form: draftRef, submitter: draftRef, bound: [noteRef], required: [titleRef] });
    assert.equal(draftCheck.noValidate, true);
    assert.equal(draftCheck.formValid, true);

    const publishCheck = await inspectCommitForm({ form: publishRef, submitter: publishRef, bound: [noteRef], required: [titleRef] });
    assert.equal(publishCheck.noValidate, false);
    assert.equal(publishCheck.formValid, false);

    // When required title is valid, disabledInvalid (willValidate: false) does not block publish.
    titleInput.validity.valid = true;
    const validWithDisabled = await inspectCommitForm({ form: publishRef, submitter: publishRef, bound: [noteRef] });
    assert.equal(validWithDisabled.formValid, true);
    titleInput.validity.valid = false;

    // runCommitPreCheck end-to-end: draft proceeds, publish stops missing-input.
    const refs = new Map([[noteInfo.id, noteRef], [titleInfo.id, titleRef], [draftInfo.id, draftRef], [publishInfo.id, publishRef]]);
    const observed = { data: { elements: [noteInfo, titleInfo, draftInfo, publishInfo] }, refs };
    const baseCtx = {
      instruction: 'Save draft',
      actions: new Map(),
      bindings: {},
      observed,
      inputs: [{ path: 'note', label: 'Note', value: 'Draft note', applied: true, ref: noteRef }],
      laterInputs: new Set(),
      stepsCount: () => 0,
      maxSteps: 10,
      decide: async () => { throw new Error('unexpected decide'); },
      capture: async () => observed,
      wait: async () => false,
      perform: async () => { throw new Error('unexpected perform'); },
      answerDialogs: async () => undefined,
      finish: (status, reason) => ({ status, reason }),
    };

    const draftOutcome = await runCommitPreCheck({
      ...baseCtx,
      action: { kind: 'click', target: draftInfo },
      authority: { valid: true, form: draftRef },
    });
    assert.equal(draftOutcome.kind, 'proceed');

    const publishOutcome = await runCommitPreCheck({
      ...baseCtx,
      action: { kind: 'click', target: publishInfo },
      authority: { valid: true, form: publishRef },
      decide: async () => ({ answers: { reuse_0: { choice: '__none__', confidence: 1 } } }),
    });
    assert.equal(publishOutcome.kind, 'finish');
    assert.deepEqual(publishOutcome.result, { status: 'stopped', reason: 'missing-input' });
  } finally {
    globalThis.HTMLButtonElement = prevBtn;
    globalThis.HTMLInputElement = prevIn;
    globalThis.HTMLSelectElement = prevSel;
    globalThis.HTMLTextAreaElement = prevTA;
    globalThis.HTMLElement = prevHTML;
  }
});

test('#247: CLI exits with status 1 for failed and partial batch_execute results while preserving 0/2/3 statuses', async t => {
  const sessionRoot = await mkdtemp(join(tmpdir(), 'jevb-cli-247-'));
  t.after(() => rm(sessionRoot, { recursive: true, force: true }));

  let nextEnvelope = { ok: true, result: { status: 'ok', succeeded: 1, failed: 0, results: [] } };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(nextEnvelope));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const { port } = server.address();

  const cwd = process.cwd();
  const namespace = createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 16);
  const dir = join(sessionRoot, `${namespace}-batch247`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  await writeFile(
    join(dir, 'session.json'),
    JSON.stringify({ name: 'batch247', cwd, pid: process.pid, port, token, createdAt: new Date().toISOString() }),
    { mode: 0o600 },
  );

  const runCli = async envelope => {
    nextEnvelope = envelope;
    try {
      await execFileAsync(
        process.execPath,
        [resolve('dist/cli.js'), '--session', 'batch247', 'call', 'batch_execute', '--args', JSON.stringify({ steps: [{ command: 'title' }] })],
        { cwd, env: { ...process.env, JEV_SESSION_DIR: sessionRoot } },
      );
      return 0;
    } catch (error) {
      return error.code;
    }
  };

  assert.equal(await runCli({ ok: true, result: { status: 'ok', succeeded: 1, failed: 0, results: [] } }), 0);
  assert.equal(await runCli({ ok: true, result: { status: 'failed', succeeded: 0, failed: 1, results: [] } }), 1);
  assert.equal(await runCli({ ok: true, result: { status: 'partial', succeeded: 1, failed: 1, results: [] } }), 1);
  assert.equal(await runCli({ ok: true, result: { status: 'stopped' } }), 2);
  assert.equal(await runCli({ ok: true, result: { status: 'healed' } }), 3);
  assert.equal(await runCli({ ok: false, error: { code: 'ASSERTION_FAILED', message: 'failed' } }), 1);
});
