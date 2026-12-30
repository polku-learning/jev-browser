import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureBrowser } from './helpers.mjs';
import { continuationFixture, goal, values } from './continuation-fixture.mjs';

let browser;
before(async () => { browser = await fixtureBrowser(); });
after(async () => { await browser?.close(); });
const fullValues = { email: values.email, membershipCode: values.membershipCode };
const network = (url, status = 200) => ({ method: 'POST', url, status });
const matches = result => result.matchedNetwork?.map(({ method, url, status }) => [method, new URL(url).pathname, status]);
const submissions = app => app.submissions.map(entry => entry.stage);

for (const allStages of [false, true]) test(`continuation network: ${allStages ? 'multiple staged observations' : 'final observation only'} match uninterrupted execution`, async t => {
  const final = network('/save/membership');
  const expectations = allStages ? [network('/save/account'), final] : [final];
  const options = { expectNetwork: expectations, maxSteps: 12 };
  const normal = await continuationFixture(t, browser, { count: 2 });
  const uninterrupted = await normal.core.run(goal, { ...options, values: fullValues });
  assert.equal(uninterrupted.status, 'complete');
  const paused = await continuationFixture(t, browser, { count: 2 });
  const listeners = [paused.page.listenerCount('response'), paused.page.listenerCount('console')];
  const first = await paused.core.run(goal, { ...options, values: { email: values.email } });
  assert.deepEqual([paused.page.listenerCount('response'), paused.page.listenerCount('console')], listeners);
  assert.equal(first.reason, 'missing-input');
  assert.ok(first.continuation?.id);
  assert.deepEqual(submissions(paused), ['account']);
  const expected = allStages ? [['POST','/save/account',200], ['POST','/save/membership',200]] : [['POST','/save/membership',200]];
  assert.deepEqual(matches(first), allStages ? [expected[0]] : undefined);
  // Publicly returned observations and the caller's original option object are not the paused operation's owner.
  if (allStages) first.matchedNetwork[0].status = 418;
  final.status = 418;
  const resumed = await paused.core.resume(first.continuation.id, { values: { membershipCode: values.membershipCode } });
  assert.equal(resumed.status, 'complete', JSON.stringify(resumed));
  assert.deepEqual(matches(uninterrupted), expected);
  assert.deepEqual(matches(resumed), expected);
  assert.deepEqual([paused.page.listenerCount('response'), paused.page.listenerCount('console')], listeners);
  assert.deepEqual(submissions(normal), ['account','membership']);
  assert.deepEqual(submissions(paused), ['account','membership']);
  assert.equal(await paused.page.locator('#final').innerText(), 'Ready');
});

test('continuation network: wrong final status cannot verify a completed DOM write', async t => {
  const app = await continuationFixture(t, browser, { count: 2 });
  const first = await app.core.run(goal, { values: { email: values.email }, expectNetwork: [network('/save/account'), network('/save/membership',201)], maxSteps: 12 });
  assert.ok(first.continuation?.id);
  const resumed = await app.core.resume(first.continuation.id, { values: { membershipCode: values.membershipCode } });
  assert.notEqual(resumed.status,'complete');
  assert.deepEqual(matches(resumed), [['POST','/save/account',200]]);
  assert.deepEqual(submissions(app), ['account','membership']);
  assert.equal(await app.page.locator('#final').innerText(),'Ready');
});

for (const accepted of [true,false]) test(`continuation network: original caller predicate and post checks ${accepted ? 'verify' : 'reject'} resumed final screen`, async t => {
  let judgments = 0;
  const judge = { async judge(input) {
    judgments++;
    assert.match(input.state.page.text,/Ready/);
    assert.ok(input.images.length > 0);
    return { probabilities: { ready: accepted ? 1 : 0 }, model: 'local-test-judge' };
  } };
  const app = await continuationFixture(t,browser,{count:2,coreOptions:{judge}});
  const postAudit = [{ actual: { locator: app.page.locator('#final') }, expected: 'Ready' }];
  const postJudge = { items: { ready: 'Final status is ready' }, requireAllPass: true };
  const first = await app.core.run(goal, {
    values:{email:values.email}, expectNetwork:network('/save/membership'), maxSteps:12,
    until: async page => await page.locator('#final').innerText() === 'Ready', postAudit, postJudge,
  });
  assert.ok(first.continuation?.id);
  assert.equal(judgments,0);
  postAudit[0].expected = 'Wrong';
  postJudge.requireAllPass = false;
  const resume = () => app.core.resume(first.continuation.id,{values:{membershipCode:values.membershipCode}});
  if (accepted) {
    const result = await resume();
    assert.equal(result.status,'complete');
    assert.equal(result.audit?.[0]?.status,'passed');
    assert.equal(result.judge?.passed,true);
    assert.deepEqual(matches(result),[['POST','/save/membership',200]]);
  } else {
    await assert.rejects(resume,{code:'ASSERTION_FAILED'});
    await assert.rejects(resume,{code:'CONTINUATION_NOT_FOUND'});
  }
  assert.equal(judgments,1);
  assert.deepEqual(submissions(app),['account','membership']);
});

test('continuation network: a matched response cannot override a false original caller predicate', async t => {
  const app = await continuationFixture(t,browser,{count:2});
  let predicateCalls = 0;
  const first = await app.core.run(goal, {
    values:{email:values.email}, expectNetwork:network('/save/membership'), maxSteps:12,
    until: () => { predicateCalls++; return false; },
  });
  assert.ok(first.continuation?.id);
  const resumed = await app.core.resume(first.continuation.id,{values:{membershipCode:values.membershipCode}});
  assert.notEqual(resumed.status,'complete');
  assert.ok(predicateCalls > 0);
  assert.deepEqual(matches(resumed),[['POST','/save/membership',200]]);
  assert.deepEqual(submissions(app),['account','membership']);
});
