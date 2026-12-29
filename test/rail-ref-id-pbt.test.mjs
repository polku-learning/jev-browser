import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { elementRef, isRefScope, refId } from '../dist/browser/shared.js';
import { formatCompactDiff, formatCompactFindResults, formatCompactSnapshot } from '../dist/compact.js';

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

describe('Deterministic refId normalization property-based rails (PBT)', () => {
  test('PBT: @-prefixed refs from compact snapshot, diff, and find round-trip through refId, elementRef, and isRefScope while malformed prefixes fail (100 cases)', () => {
    const rng = createRng(0x52454640);
    const hexChars = '0123456789abcdef';
    const roles = ['button', 'link', 'textbox', 'checkbox'];
    const randomHex = len => {
      let out = '';
      for (let j = 0; j < len; j += 1) out += hexChars[Math.floor(rng() * hexChars.length)];
      return out;
    };
    const makeEl = (id, frame, role, name, disabled = false) => ({
      id,
      frame,
      role,
      name,
      context: '',
      tag: 'button',
      inputType: '',
      disabled,
      readOnly: false,
      fillable: role === 'textbox',
    });

    for (let i = 0; i < 100; i += 1) {
      const hex = randomHex(8);
      const count = 2 + Math.floor(rng() * 5);
      const elements = Array.from({ length: count }, (_, idx) => {
        const frame = idx % 2;
        const id = `r${hex}_e${frame}_${idx}`;
        return makeEl(id, frame, pick(rng, roles), `Item ${randomAlphaNum(rng, 2, 8)}`, rng() < 0.3);
      });
      const snapshot = {
        id: `snap-${i}`,
        url: `https://app.example.test/refs/${i}`,
        title: `Refs ${i}`,
        truncated: false,
        truncatedElements: false,
        truncatedTexts: false,
        scroll: { y: 0, maxY: 0, height: 720 },
        elements,
        texts: [],
      };
      const addedEl = elements[0];
      const changedBefore = { ...elements[1], disabled: false };
      const changedAfter = { ...elements[1], disabled: true };
      const diff = {
        fromUrl: snapshot.url,
        toUrl: snapshot.url,
        fromTitle: snapshot.title,
        toTitle: snapshot.title,
        urlChanged: false,
        titleChanged: false,
        addedElements: [addedEl],
        removedElements: [],
        changedElements: [{ before: changedBefore, after: changedAfter }],
        addedTexts: [],
        removedTexts: [],
        summary: { addedElements: 1, removedElements: 0, changedElements: 1, addedTexts: 0, removedTexts: 0 },
      };
      const findRes = { url: snapshot.url, title: snapshot.title, total: elements.length, elements };

      const snapCompact = formatCompactSnapshot(snapshot).compact;
      const diffCompact = formatCompactDiff(diff).compact;
      const findCompact = formatCompactFindResults(findRes).compact;

      const emittedTokens = [
        ...snapCompact.split('\n').filter(line => line.startsWith('@')).map(line => line.split(' ')[0]),
        ...diffCompact.split('\n').filter(line => /^[+~] @/.test(line)).map(line => line.slice(2).split(' ')[0]),
        ...findCompact.split('\n').filter(line => line.startsWith('@')).map(line => line.split(' ')[0]),
      ];
      assert.equal(emittedTokens.length, count + 2 + count, `iteration ${i}: expected all compact refs to be extracted`);

      for (const token of emittedTokens) {
        const bare = refId(token);
        assert.equal(token, `@${bare}`, `iteration ${i}: compact token ${token} must normalize to bare id`);
        assert.equal(elementRef.test(bare), true, `iteration ${i}: refId(${token}) must satisfy elementRef`);
        assert.equal(isRefScope(token), true, `iteration ${i}: isRefScope(${token}) must be true`);
      }

      for (const el of elements) {
        assert.equal(refId(el.id), el.id);
        assert.equal(refId(`ref:${el.id}`), el.id);
        assert.equal(refId(`@${el.id}`), el.id);
        assert.equal(isRefScope(el.id), true);
        assert.equal(isRefScope(`ref:${el.id}`), true);
        assert.equal(isRefScope(`@${el.id}`), true);

        for (const malformed of [`@@${el.id}`, `@ref:${el.id}`, `ref:@${el.id}`, `ref:ref:${el.id}`]) {
          assert.equal(elementRef.test(refId(malformed)), false, `iteration ${i}: malformed ${malformed} must fail elementRef`);
          assert.equal(isRefScope(malformed), false, `iteration ${i}: malformed ${malformed} must fail isRefScope`);
        }
      }

      for (const selector of ['#submit', '.card > button', '@media', 'ref:', 'button[data-ref="r1a2b3c4_e0_0"]']) {
        assert.equal(elementRef.test(refId(selector)), false, `iteration ${i}: selector ${selector} must not match elementRef`);
        assert.equal(isRefScope(selector), false, `iteration ${i}: selector ${selector} must not match isRefScope`);
      }
    }
  });
});
