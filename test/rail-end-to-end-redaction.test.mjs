import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { exportPlaywrightCode } from '../dist/codegen.js';
import { BrowserError, diagnostic, publicError } from '../dist/errors.js';
import { redactSecrets, redactString } from '../dist/redact.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randomAlphaNum(rng, minLen, maxLen) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

describe('End-to-end output redaction rails', () => {
  test('publicError, diagnostic, exportPlaywrightCode, and session-worker IPC redact all secret classes', async () => {
    const bearer = 'Bearer secret_bearer_token_987654321';
    const apiKey = 'sk-proj-abc123DEF456ghi789JKL012';
    const ghPat = 'ghp_1234567890abcdefghij1234567890';
    const tokHdr = 'Authorization: Token drf_tok_9876543210';

    const diag = diagnostic(new Error(`Request failed: ${bearer} ${apiKey} ${ghPat} ${tokHdr}`));
    for (const s of [bearer, apiKey, ghPat, 'drf_tok_9876543210']) assert.equal(diag?.includes(s), false);

    const err = new BrowserError('ACTION_FAILED', `Boom ${bearer} ${ghPat}`, { retryable: true });
    Object.assign(err, {
      partial: { status: 'stopped', reason: apiKey, steps: [] },
      semantic: { reason: tokHdr, confidence: 0.2 },
      details: { token: 'raw-tok', session_token: 'raw-sess', id_token: 'raw-id', auth_token: 'raw-auth', x_csrf_token: 'raw-csrf' },
    });
    const pub = publicError(err);
    assert.equal(pub.code, 'ACTION_FAILED');
    assert.equal(pub.retryable, true);
    const pubStr = JSON.stringify(pub);
    for (const s of [bearer, apiKey, ghPat, 'drf_tok_9876543210', 'raw-tok', 'raw-sess', 'raw-id', 'raw-auth', 'raw-csrf']) {
      assert.equal(pubStr.includes(s), false, `publicError leaked ${s}`);
    }

    const code = exportPlaywrightCode(
      {
        version: 1, key: 'k1', instruction: `Instr ${apiKey}`,
        startRoute: 'https://app.example.test/cb#access_token=frag_secret_123&id_token=id_secret_456&state=ok',
        recordedAt: '2026-01-01T00:00:00Z',
        steps: [
          { route: '/', kind: 'click', locator: { frame: 0, role: 'button', name: `Btn ${bearer}`, tag: 'button' } },
          { route: '/', kind: 'fill', valueKey: 'v', locator: { frame: 0, role: '', name: '', tag: 'input', fieldName: `field-${ghPat}` } },
          { route: '/', kind: 'select', option: { label: `Opt ${tokHdr}`, value: '1' }, locator: { frame: 0, role: 'combobox', name: 'Env', tag: 'select' } },
          { route: '/', kind: 'select', options: [{ label: `Multi ${apiKey}`, value: '2' }], locator: { frame: 0, role: 'combobox', name: 'Env2', tag: 'select' } },
        ],
      },
      { testName: `Test ${ghPat}` },
    );
    for (const s of [bearer, apiKey, ghPat, 'drf_tok_9876543210', 'frag_secret_123', 'id_secret_456']) {
      assert.equal(code.includes(s), false, `exportPlaywrightCode leaked ${s}`);
    }
    assert.ok(code.includes('state=ok'));

    const dir = mkdtempSync(path.join(tmpdir(), 'jev-worker-ipc-'));
    try {
      const ipcMsg = await new Promise((resolve, reject) => {
        const child = fork(path.resolve('dist/session-worker.js'), [], { stdio: 'ignore', env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' } });
        const timer = setTimeout(() => { child.kill(); reject(new Error('worker IPC timeout')); }, 15_000);
        child.once('message', msg => { clearTimeout(timer); resolve(msg); });
        child.once('error', e => { clearTimeout(timer); reject(e); });
        child.send({ name: 'sec-test', directory: dir, options: { browser: 'chromium', storageState: path.join(dir, `${apiKey}-${ghPat}.json`), storageStateTtlMs: 60_000 }, optionsHash: 'h', idleTimeoutMs: 5000, capabilities: [] });
      });
      const ipcStr = JSON.stringify(ipcMsg);
      assert.ok(ipcStr.includes('"code":"CONFIG"'), 'worker must emit IPC CONFIG error payload');
      assert.equal(ipcStr.includes(apiKey), false, 'session-worker IPC leaked apiKey');
      assert.equal(ipcStr.includes(ghPat), false, 'session-worker IPC leaked ghPat');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PBT: publicError and exportPlaywrightCode emit zero raw secrets and remain idempotent over 100 randomized payloads', () => {
    const rng = createRng(0x4f555450);
    const tokenKeys = ['token', 'session_token', 'idToken', 'auth_token', 'xCsrfToken'];
    for (let i = 0; i < 100; i += 1) {
      const bearerVal = randomAlphaNum(rng, 16, 28);
      const apiKey = `sk-live-${randomAlphaNum(rng, 20, 28)}`;
      const ghPat = `ghp_${randomAlphaNum(rng, 24, 32)}`;
      const fragVal = randomAlphaNum(rng, 14, 24);
      const tokHdrVal = randomAlphaNum(rng, 12, 24);
      const keyName = pick(rng, tokenKeys);
      const keySecret = `rawtok_${randomAlphaNum(rng, 12, 20)}`;

      const err = new BrowserError('ACTION_FAILED', `Failed with Bearer ${bearerVal} and Authorization: Token ${tokHdrVal}`);
      err.details = { [keyName]: keySecret, note: `key=${apiKey} pat=${ghPat}` };
      const pub = publicError(err);
      const pubJson = JSON.stringify(pub);
      assert.equal(pub.code, 'ACTION_FAILED');
      for (const leaked of [bearerVal, apiKey, ghPat, tokHdrVal, keySecret]) {
        assert.equal(pubJson.includes(leaked), false, `iteration ${i}: publicError leaked ${leaked}`);
      }
      assert.deepEqual(redactSecrets(pub), pub, `iteration ${i}: publicError must be idempotent`);

      const code = exportPlaywrightCode({
        version: 1,
        key: 'abcdef0123456789',
        instruction: `Login ${apiKey} and ${ghPat}`,
        startRoute: `https://app.example.test/cb#access_token=${fragVal}&state=ok`,
        recordedAt: '2026-12-01T00:00:00Z',
        steps: [
          { route: '/', kind: 'click', locator: { frame: 0, role: 'button', name: `Continue Bearer ${bearerVal}`, tag: 'button' } },
          { route: '/', kind: 'select', option: { label: `Authorization: Token ${tokHdrVal}`, value: '1' }, locator: { frame: 0, role: '', name: '', tag: 'select', fieldName: `field-${ghPat}` } },
        ],
      });
      for (const leaked of [bearerVal, apiKey, ghPat, fragVal, tokHdrVal]) {
        assert.equal(code.includes(leaked), false, `iteration ${i}: exportPlaywrightCode leaked ${leaked}`);
      }
      assert.equal(code.includes('state=ok'), true, `iteration ${i}: non-secret fragment param must be preserved`);
      assert.equal(redactString(code), code, `iteration ${i}: exportPlaywrightCode output must be idempotent`);
    }
  });

  test('PBT: redactString & redactSecrets cover Authorization: Token, URL fragments, and token-family keys over 150 randomized payloads', () => {
    const rng = createRng(0x52454442);
    const tokenKeys = [
      'token', 'session_token', 'sessionToken',
      'id_token', 'idToken', 'auth_token', 'authToken',
      'x_csrf_token', 'xCsrfToken', 'x-csrf-token',
    ];
    const fragKeys = ['access_token', 'id_token', 'refresh_token', 'token'];
    for (let i = 0; i < 150; i += 1) {
      const tokVal = randomAlphaNum(rng, 12, 32);
      const fragVal = randomAlphaNum(rng, 10, 24);
      const header = `${pick(rng, ['Authorization', 'authorization', 'Proxy-Authorization'])}: ${pick(rng, ['Token', 'token'])} ${tokVal}`;
      const fragUrl = `https://app.example.test/cb#${pick(rng, fragKeys)}=${fragVal}&state=ok`;
      const outHeader = redactString(header);
      const outUrl = redactString(fragUrl);
      assert.equal(outHeader.includes(tokVal), false, `iteration ${i}: header token leaked`);
      assert.equal(redactString(outHeader), outHeader);
      assert.equal(outUrl.includes(fragVal), false, `iteration ${i}: fragment token leaked`);
      assert.equal(outUrl.includes('state=ok'), true);
      assert.equal(redactString(outUrl), outUrl);

      const key = pick(rng, tokenKeys);
      const secret = `tok_${randomAlphaNum(rng, 16, 28)}`;
      const redacted = redactSecrets({ [key]: secret, benign: 'keep' });
      assert.equal(JSON.stringify(redacted).includes(secret), false, `iteration ${i}: key ${key} leaked`);
      assert.equal(redacted.benign, 'keep');
      assert.deepEqual(redactSecrets(redacted), redacted);
    }
  });
});
