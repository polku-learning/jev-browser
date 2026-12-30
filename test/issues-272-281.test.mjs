import test from 'node:test';
import assert from 'node:assert';
import { normalizedCacheKey, CachedDecisionEngine } from '../dist/cache-key.js';
import { decideFrontier, emptyDecisionUsage } from '../dist/frontier.js';

test('cache distinguishes explicit instruction dates', () => {
  const a = { state: {}, questions: { pick: { type: 'choice', instructions: 'Choose the lesson on 2026-12-28', criteria: { a: '2026-12-28', b: '2026-12-29' } } } };
  const b = { state: {}, questions: { pick: { type: 'choice', instructions: 'Choose the lesson on 2026-12-29', criteria: { a: '2026-12-28', b: '2026-12-29' } } } };
  assert.notEqual(normalizedCacheKey(a), normalizedCacheKey(b));
  const volatileA = { state: { at: '2026-12-28T10:00:00Z' }, questions: { pick: { type: 'choice', instructions: 'Choose the lesson', criteria: { a: 'x', b: 'y' } } } };
  const volatileB = { state: { at: '2026-12-29T10:00:00Z' }, questions: { pick: { type: 'choice', instructions: 'Choose the lesson', criteria: { a: 'x', b: 'y' } } } };
  assert.equal(normalizedCacheKey(volatileA), normalizedCacheKey(volatileB));
});

test('cached engine does not reuse a result for a different explicit date instruction', async () => {
  let calls = 0;
  const inner = { decide: async (request) => { calls++; const choice = request.questions.pick.instructions.includes('2026-12-28') ? 'a' : 'b'; return { answers: { pick: { choice, confidence: 0.9 } } }; } };
  const cached = new CachedDecisionEngine(inner);
  const a = { state: {}, questions: { pick: { type: 'choice', instructions: 'Choose the lesson on 2026-12-28', criteria: { a: '2026-12-28', b: '2026-12-29' } } } };
  const b = { state: {}, questions: { pick: { type: 'choice', instructions: 'Choose the lesson on 2026-12-29', criteria: { a: '2026-12-28', b: '2026-12-29' } } } };
  assert.equal((await cached.decide(a)).answers.pick.choice, 'a');
  assert.equal((await cached.decide(b)).answers.pick.choice, 'b');
  assert.equal(calls, 2);
});

test('frontier tracks reported and unreported usage separately', async () => {
  const engine = { decide: async () => ({ answers: { q: { choice: 'x', confidence: 0.9 } }, usage: { input_tokens: 100, output_tokens: 20 } }) };
  const usage = emptyDecisionUsage();
  const result = await decideFrontier(engine, { state: {}, questions: { q: { type: 'choice', criteria: { x: 'x' } } } }, { signal: new AbortController().signal, usage });
  assert.equal(usage.inputTokens, 100);
  assert.equal(usage.outputTokens, 20);
  assert.equal(usage.reportedRequests, 1);
  assert.equal(usage.unreportedRequests, 0);
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 20 });
  const unreportedUsage = emptyDecisionUsage();
  const unreported = await decideFrontier({ decide: async () => ({ answers: { q: { choice: 'x', confidence: 0.9 } } }) }, { state: {}, questions: { q: { type: 'choice', criteria: { x: 'x' } } } }, { signal: new AbortController().signal, usage: unreportedUsage });
  assert.equal(unreportedUsage.inputTokens, 0);
  assert.equal(unreportedUsage.reportedRequests, 0);
  assert.equal(unreportedUsage.unreportedRequests, 1);
  assert.equal(unreported.usage, undefined);
});
