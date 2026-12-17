import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { launchBrowser } from '../dist/browser/node-launch.js';
import { unavailableFileAccess } from '../dist/browser/runtime-adapters.js';
import { parseCLI } from '../dist/cli-options.js';
import { FileAccess } from '../dist/paths.js';
import { checkStorageStateFreshness } from '../dist/safety-policy.js';
import { hardenFilePermissionsSync, writeSecureFileSync } from '../dist/secure-fs.js';
import { SqliteDecisionCache, SqliteTrajectoryStore } from '../dist/sqlite-store.js';

const IS_WIN = process.platform === 'win32';

function makeTempDir(prefix = 'jev-perm-rail-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

describe('File permission, storageState TTL, and symlink hardening rails', () => {
  test('parseCLI normalizes contextOptions.storageState into options.storageState with proper precedence', () => {
    const dir = makeTempDir();
    try {
      const ctxOnlyFile = path.join(dir, 'ctx-only.json');
      writeFileSync(
        ctxOnlyFile,
        JSON.stringify({ contextOptions: { storageState: 'nested-state.json', locale: 'en-US' } }),
      );
      const fromContext = parseCLI(['snapshot', '--options-file', ctxOnlyFile, '--storage-state-ttl-ms', '60000']).options;
      assert.equal(fromContext.storageState, 'nested-state.json');
      assert.equal(fromContext.storageStateTtlMs, 60_000);
      assert.deepEqual(fromContext.contextOptions, { locale: 'en-US' });

      const topWinsFile = path.join(dir, 'top-wins.json');
      writeFileSync(
        topWinsFile,
        JSON.stringify({
          storageState: 'top-state.json',
          contextOptions: { storageState: 'nested-state.json' },
        }),
      );
      assert.equal(parseCLI(['snapshot', '--options-file', topWinsFile]).options.storageState, 'top-state.json');
      assert.equal(
        parseCLI(['snapshot', '--options-file', topWinsFile, '--storage-state', 'flag-state.json']).options.storageState,
        'flag-state.json',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('checkStorageStateFreshness rejects directories and launchBrowser enforces TTL for top-level and contextOptions.storageState', async () => {
    const dir = makeTempDir();
    try {
      const staleFile = path.join(dir, 'stale-state.json');
      writeFileSync(staleFile, JSON.stringify({ cookies: [], origins: [] }));
      const oldTime = new Date(Date.now() - 120_000);
      utimesSync(staleFile, oldTime, oldTime);

      const subDir = path.join(dir, 'state-dir');
      mkdirSync(subDir);
      const dirCheck = checkStorageStateFreshness(subDir, 60_000);
      assert.equal(dirCheck.exists, false);
      assert.equal(dirCheck.fresh, false);

      const missingFile = path.join(dir, 'missing-state.json');
      const neverCreateCore = async () => {
        throw new Error('createCore must not run when storageState TTL fails');
      };

      for (const opts of [
        { storageState: staleFile, storageStateTtlMs: 60_000 },
        { contextOptions: { storageState: staleFile }, storageStateTtlMs: 60_000 },
        { storageState: missingFile, storageStateTtlMs: 60_000 },
        { contextOptions: { storageState: missingFile }, storageStateTtlMs: 60_000 },
        { storageState: subDir, storageStateTtlMs: 60_000 },
        { contextOptions: { storageState: subDir }, storageStateTtlMs: 60_000 },
      ]) {
        await assert.rejects(() => launchBrowser(opts, neverCreateCore), { code: 'CONFIG' });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('checkStorageStateFreshness and launchBrowser reject symlink storageState pointing to a fresh file', { skip: IS_WIN }, async () => {
    const dir = makeTempDir();
    try {
      const freshTarget = path.join(dir, 'real-fresh.json');
      writeFileSync(freshTarget, JSON.stringify({ cookies: [], origins: [] }));
      const linkPath = path.join(dir, 'link-state.json');
      symlinkSync(freshTarget, linkPath);

      const freshCheck = checkStorageStateFreshness(freshTarget, 60_000);
      assert.equal(freshCheck.exists, true);
      assert.equal(freshCheck.fresh, true);

      const linkCheck = checkStorageStateFreshness(linkPath, 60_000);
      assert.equal(linkCheck.exists, false);
      assert.equal(linkCheck.fresh, false);

      const neverCreateCore = async () => {
        throw new Error('createCore must not run for symlink storageState');
      };
      await assert.rejects(
        () => launchBrowser({ storageState: linkPath, storageStateTtlMs: 60_000 }, neverCreateCore),
        { code: 'CONFIG' },
      );
      await assert.rejects(
        () => launchBrowser({ contextOptions: { storageState: linkPath }, storageStateTtlMs: 60_000 }, neverCreateCore),
        { code: 'CONFIG' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('FileAccess.finalize hardens regular files to 0o600 without mutating existing 0o755 outputDir and rejects outside/non-file paths', async () => {
    const dir = makeTempDir();
    try {
      const outDir = path.join(dir, 'existing-out');
      mkdirSync(outDir);
      if (!IS_WIN) chmodSync(outDir, 0o755);

      const files = new FileAccess([], outDir);
      const target = await files.outputPath('artifact.zip');
      writeFileSync(target, 'trace-bytes');
      if (!IS_WIN) chmodSync(target, 0o644);

      await files.finalize(target);
      if (!IS_WIN) {
        assert.equal(statSync(target).mode & 0o777, 0o600, 'finalized artifact must be 0o600');
        assert.equal(statSync(outDir).mode & 0o777, 0o755, 'pre-existing outputDir mode must not be mutated');
      }

      const outsideFile = path.join(dir, 'outside.txt');
      writeFileSync(outsideFile, 'outside');
      await assert.rejects(() => files.finalize(outsideFile), { code: 'FILE_ACCESS_DENIED' });

      const subDir = path.join(outDir, 'nested-dir');
      mkdirSync(subDir);
      await assert.rejects(() => files.finalize(subDir), { code: 'FILE_ACCESS_DENIED' });
      await assert.rejects(() => files.finalize(outDir), { code: 'FILE_ACCESS_DENIED' });
      await assert.rejects(() => files.finalize(path.join(outDir, 'does-not-exist.zip')), {
        code: 'FILE_ACCESS_DENIED',
      });

      const unavailable = unavailableFileAccess();
      await assert.rejects(() => unavailable.finalize(target), { code: 'FILE_ACCESS_DENIED' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('FileAccess.finalize rejects symlink targets without modifying the target file mode', { skip: IS_WIN }, async () => {
    const dir = makeTempDir();
    try {
      const outDir = path.join(dir, 'out');
      mkdirSync(outDir, { mode: 0o755 });
      const victim = path.join(dir, 'victim.txt');
      writeFileSync(victim, 'do-not-chmod');
      chmodSync(victim, 0o644);

      const linkInOut = path.join(outDir, 'swapped.zip');
      symlinkSync(victim, linkInOut);

      const files = new FileAccess([], outDir);
      await assert.rejects(() => files.finalize(linkInOut), { code: 'FILE_ACCESS_DENIED' });
      assert.equal(statSync(victim).mode & 0o777, 0o644, 'symlink target permissions must remain unchanged');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('hardenFilePermissionsSync skips symlinks for db, -wal, and -shm without modifying target mode', { skip: IS_WIN }, () => {
    const dir = makeTempDir();
    try {
      const dbVictim = path.join(dir, 'victim-db.txt');
      const walVictim = path.join(dir, 'victim-wal.txt');
      const shmVictim = path.join(dir, 'victim-shm.txt');
      for (const victim of [dbVictim, walVictim, shmVictim]) {
        writeFileSync(victim, 'sensitive');
        chmodSync(victim, 0o644);
      }

      const dbLink = path.join(dir, 'cache.sqlite');
      symlinkSync(dbVictim, dbLink);
      symlinkSync(walVictim, `${dbLink}-wal`);
      symlinkSync(shmVictim, `${dbLink}-shm`);

      hardenFilePermissionsSync(dbLink);

      for (const victim of [dbVictim, walVictim, shmVictim]) {
        assert.equal(
          statSync(victim).mode & 0o777,
          0o644,
          `hardenFilePermissionsSync must not follow symlink to ${path.basename(victim)}`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('writeSecureFileSync and SQLite stores create missing parent directories with 0o700 and files with 0o600', async () => {
    const dir = makeTempDir();
    try {
      const secureParent = path.join(dir, 'secure-nested', 'leaf');
      const secureFile = path.join(secureParent, 'data.json');
      writeSecureFileSync(secureFile, '{"ok":true}');
      if (!IS_WIN) {
        assert.equal(statSync(secureParent).mode & 0o777, 0o700, 'writeSecureFileSync parent dir must be 0o700');
        assert.equal(statSync(secureFile).mode & 0o777, 0o600, 'writeSecureFileSync file must be 0o600');
      }

      const cacheParent = path.join(dir, 'cache-nested');
      const cachePath = path.join(cacheParent, 'decisions.sqlite');
      const cache = new SqliteDecisionCache(cachePath);

      const trajParent = path.join(dir, 'traj-nested');
      const trajPath = path.join(trajParent, 'trajectories.sqlite');
      const traj = new SqliteTrajectoryStore(trajPath);
      try {
        await cache.set('k1', { model: 'test-model', answers: { q: { choice: 'a', confidence: 1 } } });
        await traj.set('t1', {
          version: 1,
          key: 't1',
          instruction: 'test',
          startRoute: 'https://example.test/',
          steps: [],
          recordedAt: '2026-01-01T00:00:00.000Z',
        });

        if (!IS_WIN) {
          assert.equal(statSync(cacheParent).mode & 0o777, 0o700, 'SqliteDecisionCache parent dir must be 0o700');
          assert.equal(statSync(trajParent).mode & 0o777, 0o700, 'SqliteTrajectoryStore parent dir must be 0o700');
          for (const dbPath of [cachePath, trajPath]) {
            assert.equal(statSync(dbPath).mode & 0o777, 0o600, `${path.basename(dbPath)} must be 0o600`);
            for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
              if (existsSync(sidecar)) {
                assert.equal(statSync(sidecar).mode & 0o777, 0o600, `${path.basename(sidecar)} must be 0o600`);
              }
            }
          }
        }
      } finally {
        await cache.close();
        await traj.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SqliteDecisionCache and SqliteTrajectoryStore refuse pre-placed symlink database and sidecar targets', { skip: IS_WIN }, async () => {
    const dir = makeTempDir();
    try {
      const victim = path.join(dir, 'victim.txt');
      writeFileSync(victim, 'untouched');
      chmodSync(victim, 0o644);

      const cacheLink = path.join(dir, 'cache-link.sqlite');
      symlinkSync(victim, cacheLink);
      const cache = new SqliteDecisionCache(cacheLink);
      try {
        await assert.rejects(() => cache.get('k1'), { code: 'FILE_ACCESS_DENIED' });
      } finally {
        await cache.close();
      }

      const trajPath = path.join(dir, 'traj-sidecar.sqlite');
      symlinkSync(victim, `${trajPath}-wal`);
      const traj = new SqliteTrajectoryStore(trajPath);
      try {
        await assert.rejects(() => traj.count(), { code: 'FILE_ACCESS_DENIED' });
      } finally {
        await traj.close();
      }

      assert.equal(statSync(victim).mode & 0o777, 0o644, 'victim mode must remain untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
