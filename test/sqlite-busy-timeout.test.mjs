import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SqliteDecisionCache, SqliteTrajectoryStore } from '../dist/index.js';

test('concurrent cross-process SQLite opens succeed without SQLITE_BUSY', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-sqlite-race-'));
  let cache;
  let traj;
  t.after(async () => {
    await Promise.allSettled([cache?.close(), traj?.close()]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const dbPath = join(dir, 'concurrent.sqlite');
  const distIndex = new URL('../dist/index.js', import.meta.url).href;
  const script = `
    import { SqliteDecisionCache, SqliteTrajectoryStore } from ${JSON.stringify(distIndex)};
    const id = process.argv[1];
    const cache = new SqliteDecisionCache(${JSON.stringify(dbPath)});
    const traj = new SqliteTrajectoryStore(${JSON.stringify(dbPath)});
    try {
      await Promise.all([
        cache.set('k-' + id, { answers: { a: { choice: id, confidence: 0.9 } }, model: 'm' }),
        traj.set('t-' + id, { version: 1, key: 't-' + id, instruction: 'i-' + id, startRoute: 'http://localhost:<port>/', steps: [], recordedAt: '2026-12-01T00:00:00Z' }),
      ]);
      const [c, tr] = await Promise.all([cache.get('k-' + id), traj.get('t-' + id)]);
      if (c?.answers?.a?.choice !== id || tr?.instruction !== 'i-' + id) process.exit(2);
    } finally {
      await Promise.all([cache.close(), traj.close()]);
    }
  `;
  const workers = Array.from({ length: 6 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, String(i)], {
      env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ i, code, stderr }));
  }));
  const results = await Promise.all(workers);
  for (const r of results) {
    assert.equal(r.code, 0, `worker ${r.i} failed: ${r.stderr}`);
    assert.ok(!r.stderr.includes('SQLITE_BUSY'), `worker ${r.i} hit SQLITE_BUSY: ${r.stderr}`);
  }
  cache = new SqliteDecisionCache(dbPath);
  traj = new SqliteTrajectoryStore(dbPath);
  assert.equal(await cache.count(), 6);
  assert.equal(await traj.count(), 6);
});

test('transient SQLite init failure is not cached and leaves no open handle', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-sqlite-init-'));
  const { mkdirSync } = await import('node:fs');
  // Force an init failure by creating a directory at the DB file location itself.
  const dbPath = join(dir, 'blocked.sqlite');
  mkdirSync(dbPath, { recursive: true }); // DatabaseSync cannot open a directory as a DB file -> init fails

  const cache = new SqliteDecisionCache(dbPath);
  const traj = new SqliteTrajectoryStore(dbPath);
  t.after(async () => {
    await Promise.allSettled([cache.close(), traj.close()]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await assert.rejects(() => cache.set('k', { answers: { a: { choice: 'x', confidence: 1 } }, model: 'm' }));
  await assert.rejects(() => traj.set('t', { version: 1, key: 't', instruction: 'i', startRoute: 'http://localhost/', steps: [], recordedAt: '2026-12-01T00:00:00Z' }));

  // Repair the path: remove the blocking directory so the next attempt can create a real DB file.
  rmSync(dbPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

  await cache.set('k', { answers: { a: { choice: 'x', confidence: 1 } }, model: 'm' });
  await traj.set('t', { version: 1, key: 't', instruction: 'i', startRoute: 'http://localhost/', steps: [], recordedAt: '2026-12-01T00:00:00Z' });

  assert.deepEqual((await cache.get('k'))?.answers?.a?.choice, 'x');
  assert.equal((await traj.get('t'))?.instruction, 'i');
});

for (const Store of [SqliteDecisionCache, SqliteTrajectoryStore]) {
  test(`${Store.name} drains admitted operations before either concurrent close resolves`, async () => {
    const store = new Store(':memory:');
    let admittedSettled = false;
    let firstCloseSettled = false;
    const admitted = Promise.allSettled([store.count().then(value => {
      admittedSettled = true;
      return value;
    })]);
    const firstClose = store.close().then(() => { firstCloseSettled = true; });
    const lateOperation = assert.rejects(() => store.count(), /is closed/);
    const secondClose = store.close();
    await secondClose;
    const atClose = { admittedSettled, firstCloseSettled };
    const [result] = await admitted;
    await firstClose;
    await lateOperation;
    assert.deepEqual(atClose, { admittedSettled: true, firstCloseSettled: true });
    assert.deepEqual(result, { status: 'fulfilled', value: 0 });
    await assert.rejects(() => store.count(), /is closed/);
    await store.close();
  });
}

test('WAL mode transition recovers from immediate SQLITE_BUSY contention and fails finitely on sustained exclusive lock (#300)', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'jev-sqlite-wal-contention-'));
  const dbPath = join(dir, 'contended.sqlite');
  const cache = new SqliteDecisionCache(dbPath);
  const blocker = new DatabaseSync(dbPath);
  let holder = null;
  let lockedCache = null;
  let releaseTimer = null;
  t.after(async () => {
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer);
    }
    try { holder?.close(); } catch {}
    await lockedCache?.close().catch(() => undefined);
    try { blocker.close(); } catch {}
    await cache.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  blocker.exec('PRAGMA busy_timeout = 5000;');
  blocker.exec('BEGIN; CREATE TABLE seed(x INTEGER); INSERT INTO seed VALUES (1);');
  releaseTimer = setTimeout(() => {
    blocker.exec('COMMIT;');
  }, 150);

  await cache.set('after-contention', { answers: { a: { choice: 'ok', confidence: 1 } }, model: 'm' });
  assert.equal((await cache.get('after-contention'))?.answers?.a?.choice, 'ok');

  const lockedPath = join(dir, 'exclusive-locked.sqlite');
  lockedCache = new SqliteDecisionCache(lockedPath);
  holder = new DatabaseSync(lockedPath);
  holder.exec('BEGIN EXCLUSIVE; CREATE TABLE hold(x INTEGER);');
  const started = Date.now();
  await assert.rejects(
    () => lockedCache.set('blocked', { answers: { a: { choice: 'no', confidence: 1 } }, model: 'm' }),
    err => err?.code === 'ERR_SQLITE_ERROR' && (err.errcode & 0xff) === 5,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 4000 && elapsed < 10000, `expected bounded busy timeout wait, got ${elapsed}ms`);

  holder.exec('ROLLBACK;');
  holder.close();
  await lockedCache.set('after-unlock', { answers: { a: { choice: 'recovered', confidence: 1 } }, model: 'm' });
  assert.equal((await lockedCache.get('after-unlock'))?.answers?.a?.choice, 'recovered');
});
