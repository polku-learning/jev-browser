import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { formatMcpResult } from '../dist/mcp-format.js';

function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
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

describe('Deterministic MCP formatter property-based rails (PBT)', () => {
  test('PBT: formatMcpResult never leaks base64 image data into text/structuredContent, masks secrets, and honors structuredContent:false (150 cases)', () => {
    const rng = createRng(0x4d435046);
    for (let i = 0; i < 150; i += 1) {
      const secret = `sk-proj-${randomAlphaNum(rng, 20, 28)}`;
      const makeB64 = () => `BASE64IMG_${i}_${randomAlphaNum(rng, 24, 40)}==`;
      const mode = i % 5;

      if (mode === 0) {
        const b64 = makeB64();
        const unchanged = i % 10 === 0;
        const payload = unchanged
          ? { mimeType: 'image/png', unchanged: true, hash: `h${i}`, annotations: [{ index: 1, name: `Btn ${secret}` }] }
          : { mimeType: 'image/png', data: b64, hash: `h${i}`, path: `/tmp/s-${i}.png`, annotations: [{ index: 1, name: `Btn ${secret}` }] };
        const res = formatMcpResult('take_screenshot', payload, { redact: true, structuredContent: true });
        const textBlocks = res.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        const imgBlocks = res.content.filter(c => c.type === 'image');
        assert.equal(textBlocks.includes(b64), false, `iteration ${i}: base64 leaked into text`);
        assert.equal(JSON.stringify(res.structuredContent).includes(b64), false, `iteration ${i}: base64 leaked into structuredContent`);
        assert.equal(textBlocks.includes(secret), false, `iteration ${i}: secret leaked into text`);
        assert.equal(JSON.stringify(res.structuredContent).includes(secret), false, `iteration ${i}: secret leaked into structuredContent`);
        assert.equal(res.structuredContent.unchanged, unchanged);
        assert.equal(imgBlocks.length, unchanged ? 0 : 1);
        const stripped = formatMcpResult('take_screenshot', payload, { redact: true, structuredContent: false });
        assert.equal('structuredContent' in stripped, false);
      } else if (mode === 1) {
        const b1 = makeB64();
        const b2 = makeB64();
        const b3 = makeB64();
        const batch = {
          status: 'complete',
          total: 3,
          succeeded: 3,
          failed: 0,
          stoppedEarly: false,
          durationMs: 12,
          results: [
            { index: 0, command: 'screenshot', ok: true, result: { mimeType: 'image/png', data: b1 } },
            { index: 1, command: 'take_screenshot', ok: true, result: { mimeType: 'image/jpeg', data: b2, hash: `h${i}`, annotations: [{ index: 1, name: `Tok ${secret}` }] } },
            { index: 2, command: 'screen', ok: true, result: { observationId: `obs-${i}`, viewport: { width: 100, height: 100 }, navigated: false, frames: [{ mimeType: 'image/png', data: b3, capturedAt: '2026-01-01T00:00:00Z', elapsedMs: 5, path: '/tmp/f.png' }], action: { id: 'a1', kind: 'look', startedAt: '2026-01-01T00:00:00Z', durationMs: 5, outcome: 'observed' } } },
          ],
        };
        const res = formatMcpResult('batch_execute', batch, { redact: true, structuredContent: true });
        const text = res.content[0].text;
        const imgs = res.content.filter(c => c.type === 'image');
        assert.deepEqual(imgs.map(im => im.data), [b1, b2, b3]);
        for (const b of [b1, b2, b3]) {
          assert.equal(text.includes(b), false, `iteration ${i}: batch base64 leaked into text`);
          assert.equal(JSON.stringify(res.structuredContent).includes(b), false, `iteration ${i}: batch base64 leaked into structuredContent`);
        }
        assert.equal(text.includes(secret), false, `iteration ${i}: batch secret leaked into text`);
        assert.equal(res.structuredContent.results[0].result.imageIndex, 0);
        assert.equal(res.structuredContent.results[1].result.imageIndex, 1);
        assert.deepEqual(res.structuredContent.results[2].result.imageIndices, [2]);
        const noSc = formatMcpResult('batch_execute', batch, { redact: true, structuredContent: false });
        assert.equal('structuredContent' in noSc, false);
      } else if (mode === 2) {
        const cmd = pick(rng, ['snapshot', 'snapshot_diff', 'find_elements']);
        const compact = `# Title ${i}\n@e1 button "Save ${secret}"`;
        const res = formatMcpResult(cmd, { url: 'https://example.test', title: 'T', compact }, { redact: true, structuredContent: true });
        assert.equal(res.content[0].text.includes('\n'), true);
        assert.equal(res.content[0].text.includes('\\"'), false);
        assert.equal(res.content[0].text.includes(secret), false);
        assert.equal(JSON.stringify(res.structuredContent).includes(secret), false);
        assert.equal('structuredContent' in formatMcpResult(cmd, { url: 'https://example.test', title: 'T', compact }, { redact: true, structuredContent: false }), false);
      } else if (mode === 3) {
        const text = `# Heading ${i}\nLine with "quotes" and ${secret}`;
        const res = formatMcpResult('read', { url: 'https://example.test', title: 'T', headings: ['H'], text, length: text.length, truncated: false }, { redact: true, structuredContent: true });
        assert.equal(res.content[0].text.includes('\n'), true);
        assert.equal(res.content[0].text.includes('\\"'), false);
        assert.equal(res.content[0].text.includes(secret), false);
        assert.equal(res.structuredContent.text, res.content[0].text);
      } else {
        const b1 = makeB64();
        const screen = { observationId: `obs-${i}`, viewport: { width: 100, height: 100 }, navigated: false, frames: [{ mimeType: 'image/png', data: b1, capturedAt: '2026-01-01T00:00:00Z', elapsedMs: 1, path: '/tmp/x.png' }], action: { id: 'a1', kind: 'look', startedAt: '2026-01-01T00:00:00Z', durationMs: 1, outcome: 'observed' } };
        const res = formatMcpResult('screen', screen, { redact: true, structuredContent: true });
        assert.equal(res.content[0].text.includes(b1), false);
        assert.equal(JSON.stringify(res.structuredContent).includes(b1), false);
        assert.equal(res.content.filter(c => c.type === 'image').length, 1);
      }
    }
  });
});
