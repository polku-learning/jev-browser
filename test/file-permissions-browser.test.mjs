import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JevBrowser } from '../dist/index.js';

const IS_WIN = process.platform === 'win32';

async function startDownloadFixtureServer() {
  const server = createServer((req, res) => {
    if (req.url === '/file.txt') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': 'attachment; filename="report.txt"',
      });
      res.end('confidential-artifact-body');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><a id="dl" href="/file.txt">Download report</a></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('NativeBrowser downloads and trace harden output files to 0o600 inside a pre-existing 0o755 output directory', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jev-browser-perms-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const outDir = path.join(dir, 'existing-artifacts');
  mkdirSync(outDir);
  if (!IS_WIN) chmodSync(outDir, 0o755);

  const server = await startDownloadFixtureServer();
  t.after(() => server.close());

  const core = await JevBrowser.launch({ outputDir: outDir });
  t.after(() => core.close());

  await core.native({ command: 'trace', action: 'start' });
  await core.native({ command: 'navigate', url: server.url });

  const downloadPromise = core.page.waitForEvent('download');
  await core.page.click('#dl');
  await downloadPromise;

  const savedDownload = await core.native({ command: 'downloads', action: 'save', index: 0, filename: 'saved.txt' });
  assert.equal(typeof savedDownload.path, 'string');
  assert.equal(readFileSync(savedDownload.path, 'utf8'), 'confidential-artifact-body');

  const savedTrace = await core.native({ command: 'trace', action: 'stop', filename: 'session.zip' });
  assert.equal(typeof savedTrace.path, 'string');
  assert.ok(statSync(savedTrace.path).size > 0, 'trace archive must be non-empty');

  if (!IS_WIN) {
    assert.equal(statSync(savedDownload.path).mode & 0o777, 0o600, 'downloaded file must have 0o600 permissions');
    assert.equal(statSync(savedTrace.path).mode & 0o777, 0o600, 'trace archive must have 0o600 permissions');
    assert.equal(statSync(outDir).mode & 0o777, 0o755, 'pre-existing outputDir permissions must remain 0o755');
  }
});
