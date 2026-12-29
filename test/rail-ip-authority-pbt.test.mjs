import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { policyDenies } from '../dist/redirect-guard.js';
import { evaluateSafetyPolicy } from '../dist/safety-policy.js';
import { evaluateOriginPolicy, isPrivateOrMetadataHost } from '../dist/url-policy.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randomAlphaNum(rng, minLen, maxLen) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

describe('Deterministic IP & authority normalization property-based rails (PBT)', () => {
  test('PBT: authority mutations (default ports, userinfo, trailing dots) combined with encoding/traversal never evade origin-anchored block rules (150 cases)', () => {
    const rng = createRng(0x41555448);
    const patternPolicy = {
      blockedUrlPatterns: ['https://example.com/admin/*', 'http://example.com/admin/*'],
    };
    const requestPolicy = {
      blockedRequests: [
        { method: 'POST', urlPattern: 'https://example.com/admin/*' },
        { method: 'POST', urlPattern: 'http://example.com/admin/*' },
      ],
    };
    const redirectPolicy = { allowedDomains: [], safetyPolicy: patternPolicy };

    for (let i = 0; i < 150; i += 1) {
      const isHttps = i % 2 === 0;
      const scheme = isHttps ? pick(rng, ['https', 'HTTPS', 'Https']) : pick(rng, ['http', 'HTTP', 'Http']);
      const port = pick(rng, ['', isHttps ? ':443' : ':80']);
      const user = randomAlphaNum(rng, 3, 8);
      const pass = randomAlphaNum(rng, 4, 8);
      const userinfo = pick(rng, ['', `${user}@`, `${user}:${pass}@`]);
      const host = `${pick(rng, ['example.com', 'EXAMPLE.COM', 'Example.Com'])}${pick(rng, ['', '.', '..'])}`;
      const slug = randomAlphaNum(rng, 2, 8);
      const pathVariant = pick(rng, [
        `/admin/${slug}`,
        `/%61dmin/${slug}`,
        `/%2561dmin/${slug}`,
        `/${randomAlphaNum(rng, 2, 5)}/../admin/${slug}`,
        `/admin//${slug}`,
        `/admin/./${slug}`,
      ]);
      const blockedUrl = `${scheme}://${userinfo}${host}${port}${pathVariant}`;
      assert.ok(evaluateSafetyPolicy(patternPolicy, { url: blockedUrl, method: 'GET' }), `iteration ${i}: blockedUrlPatterns must block ${blockedUrl}`);
      assert.ok(evaluateSafetyPolicy(requestPolicy, { url: blockedUrl, method: 'POST' }), `iteration ${i}: blockedRequests must block POST ${blockedUrl}`);
      assert.ok(policyDenies(redirectPolicy, { url: blockedUrl, method: 'GET', isNavigation: false }), `iteration ${i}: policyDenies must block ${blockedUrl}`);

      const safeUrl = `${scheme}://${userinfo}${host}${port}/public/${slug}`;
      assert.equal(evaluateSafetyPolicy(patternPolicy, { url: safeUrl, method: 'GET' }), undefined, `iteration ${i}: benign path must remain allowed: ${safeUrl}`);
    }
  });

  test('128-bit IP classifier blocks SIIT, NAT64, 6to4, Teredo, site-local, discard, RFC 2544, and malformed literals while allowing public IPs', () => {
    const specialHosts = [
      '[::ffff:0:127.0.0.1]',
      '[64:ff9b::127.0.0.1]',
      '[64:ff9b:1::127.0.0.1]',
      '[2002:7f00:1::]',
      '[2001:0:4136:e378:8000:63bf:80ff:fffe]',
      '[fec0::1]',
      '[100::1]',
      '198.18.0.1',
      '198.19.255.254',
    ];
    const safetyPolicy = { allowedOrigins: ['https://app.example'] };
    const redirectPolicy = { allowedDomains: ['https://app.example'] };
    for (const host of specialHosts) {
      const url = `http://${host}/probe`;
      assert.equal(isPrivateOrMetadataHost(host), true, `expected private/special host: ${host}`);
      assert.ok(evaluateOriginPolicy(url, ['https://app.example'], { isNavigation: false, label: 'allowedOrigins' }), `evaluateOriginPolicy must block ${url}`);
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, isNavigation: false }), `evaluateSafetyPolicy must block ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: false }), `policyDenies must block ${url}`);
    }
    for (const malformed of ['[::1', '[zzzz::1]', '1:2:3:4:5:6:7:8:9']) {
      assert.equal(isPrivateOrMetadataHost(malformed), true, `malformed IP must fail closed: ${malformed}`);
    }
    for (const publicHost of ['93.184.216.34', '198.17.255.255', '198.20.0.0', '[2606:4700:4700::1111]', '[2001:4860:4860::8888]']) {
      assert.equal(isPrivateOrMetadataHost(publicHost), false, `public IP must be allowed: ${publicHost}`);
      assert.equal(evaluateOriginPolicy(`https://${publicHost}/asset.js`, ['https://app.example'], { isNavigation: false, label: 'allowedOrigins' }), undefined);
    }
  });

  test('authority normalizer blocks default ports, userinfo, and trailing dots across blockedUrlPatterns, blockedRequests, and policyDenies', () => {
    const safetyPolicy = {
      blockedUrlPatterns: ['https://example.com/admin/*', 'http://example.com/internal/*'],
      blockedRequests: [
        { method: 'POST', urlPattern: 'https://example.com/admin/*' },
        { method: 'DELETE', urlPattern: 'http://example.com/internal/*' },
      ],
    };
    const redirectPolicy = { allowedDomains: [], safetyPolicy };
    const httpsMutations = [
      'https://example.com:443/admin/users',
      'https://user@example.com/admin/users',
      'https://user:pass@example.com/admin/users',
      'https://example.com./admin/users',
      'HTTPS://user:pass@EXAMPLE.COM.:443/admin/users',
      'https://user:pass@example.com.:443/%2561dmin/users',
      'https://user@example.com:443/a/../admin//users',
      'https://example.com.:443/a/%2f..%2fadmin/users',
    ];
    for (const url of httpsMutations) {
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, method: 'GET' }), `blockedUrlPatterns must block ${url}`);
      assert.ok(evaluateSafetyPolicy({ blockedRequests: safetyPolicy.blockedRequests }, { url, method: 'POST' }), `blockedRequests must block POST ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: false }), `policyDenies must block ${url}`);
    }
    for (const url of ['http://example.com:80/internal/status', 'http://user:pass@example.com.:80/x/../%69nternal/status']) {
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, method: 'GET' }), `blockedUrlPatterns must block ${url}`);
      assert.ok(evaluateSafetyPolicy({ blockedRequests: safetyPolicy.blockedRequests }, { url, method: 'DELETE' }), `blockedRequests must block DELETE ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'DELETE', isNavigation: false }), `policyDenies must block ${url}`);
    }
    assert.equal(evaluateSafetyPolicy(safetyPolicy, { url: 'https://example.com:443/public/ok', method: 'GET' }), undefined);
    assert.equal(evaluateSafetyPolicy({ blockedRequests: safetyPolicy.blockedRequests }, { url: 'https://example.com:443/admin/users', method: 'GET' }), undefined);
  });
});
