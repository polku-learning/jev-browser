import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCompactSnapshot } from '../dist/compact.js';

function makeSnapshot(texts) {
  return {
    url: 'https://example.test/page',
    title: 'Compact Test',
    truncated: false,
    truncatedElements: false,
    truncatedTexts: false,
    busy: false,
    elements: [],
    texts,
  };
}

test('formatCompactSnapshot preserves truncated=false when <=60 short visible text lines fit without clipping (#253)', () => {
  const texts = Array.from({ length: 60 }, (_, idx) => ({
    id: `t${idx}`,
    role: 'paragraph',
    text: `Line ${idx + 1}`,
  }));
  const out = formatCompactSnapshot(makeSnapshot(texts));

  assert.equal(out.truncated, false);
  assert.equal(out.truncatedTexts, false);
  assert.equal(out.omittedVisibleTexts, undefined);
  assert.equal(out.clippedTextCount, undefined);
  assert.ok(!out.compact.includes('truncatedTexts'));
  assert.ok(!out.compact.includes('omitted in compact view'));
  assert.ok(out.compact.includes('paragraph: Line 60'));
});

test('formatCompactSnapshot marks truncatedTexts and emits omission marker when >60 visible text lines are omitted (#253)', () => {
  const texts = Array.from({ length: 61 }, (_, idx) => ({
    id: `t${idx}`,
    role: 'paragraph',
    text: idx === 60 ? 'Final user instruction' : `Line ${idx + 1}`,
  }));
  const out = formatCompactSnapshot(makeSnapshot(texts));

  assert.equal(out.truncated, true);
  assert.equal(out.truncatedTexts, true);
  assert.equal(out.omittedVisibleTexts, 1);
  assert.equal(out.clippedTextCount, undefined);
  assert.ok(out.compact.split('\n')[0].includes('truncatedTexts'));
  assert.ok(out.compact.includes('+1 more visible text line omitted in compact view'));
  assert.ok(!out.compact.includes('Final user instruction'));
});

test('formatCompactSnapshot marks truncatedTexts and appends ellipsis when a visible text line exceeds 160 chars (#253)', () => {
  const longText = `${'x'.repeat(160)}Z`;
  const out = formatCompactSnapshot(makeSnapshot([{ id: 't0', role: 'paragraph', text: longText }]));

  assert.equal(out.truncated, true);
  assert.equal(out.truncatedTexts, true);
  assert.equal(out.omittedVisibleTexts, undefined);
  assert.equal(out.clippedTextCount, 1);
  assert.ok(out.compact.split('\n')[0].includes('truncatedTexts'));
  assert.ok(out.compact.includes(`paragraph: ${'x'.repeat(160)}...`));
});
