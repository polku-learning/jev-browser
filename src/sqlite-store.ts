import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DecisionCacheStore } from './cache-key.js';
import type { DecisionResult } from './decision.js';
import { redactSecrets } from './redact.js';
import { hardenFilePermissionsSync } from './secure-fs.js';
import type { TrajectoryRecord, TrajectoryStore } from './trajectory.js';

interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): unknown;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabase;
}

const SQLITE_EXT_RE = /\.(?:sqlite3?|db)$/i;
const WAL_BUSY_TIMEOUT_MS = 5000;

export const isSqlitePath = (filePath: string): boolean => SQLITE_EXT_RE.test(filePath.trim());

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { errcode?: unknown; code?: unknown; message?: unknown };
  if (typeof err.errcode === 'number') return (err.errcode & 0xff) === 5;
  return err.code === 'ERR_SQLITE_ERROR' && typeof err.message === 'string' && /database is locked/i.test(err.message);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

async function enableWalMode(db: SqliteDatabase, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 10;
  for (;;) {
    const remaining = Math.max(0, deadline - Date.now());
    db.exec(`PRAGMA busy_timeout = ${remaining};`);
    try {
      const row = db.prepare('PRAGMA journal_mode').get();
      if (String(row?.journal_mode ?? '').toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL;');
      }
      break;
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      const left = deadline - Date.now();
      if (left <= 0) throw error;
      await sleepMs(Math.min(left, delayMs));
      delayMs = Math.min(delayMs * 2, 100);
    }
  }
  db.exec(`PRAGMA busy_timeout = ${timeoutMs};`);
  db.exec('PRAGMA synchronous = NORMAL;');
}

async function openWalDatabase(filePath: string): Promise<SqliteDatabase> {
  if (filePath !== ':memory:') mkdirSync(dirname(filePath), { recursive: true });
  const sqlite = await import('node:sqlite') as unknown as NodeSqliteModule;
  const db = new sqlite.DatabaseSync(filePath);
  try {
    db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS};`);
    if (filePath !== ':memory:') {
      await enableWalMode(db, WAL_BUSY_TIMEOUT_MS);
      hardenFilePermissionsSync(filePath);
    }
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

class SqliteStoreLifecycle<H extends { db: SqliteDatabase }> {
  private handlePromise?: Promise<H>;
  private closing?: Promise<void>;
  private readonly operations = new Set<Promise<unknown>>();

  constructor(
    private readonly name: string,
    private readonly filePath: string,
    private readonly prepare: (db: SqliteDatabase) => H,
  ) {}

  private handle(): Promise<H> {
    if (!this.handlePromise) {
      const pending = openWalDatabase(this.filePath).then(db => {
        try { return this.prepare(db); } catch (error) {
          try { db.close(); } catch {}
          throw error;
        }
      });
      const wrapped = pending.catch(error => {
        if (this.handlePromise === wrapped) this.handlePromise = undefined;
        throw error;
      });
      this.handlePromise = wrapped;
    }
    return this.handlePromise;
  }

  run<R>(operation: (handle: H) => R): Promise<R> {
    if (this.closing) return Promise.reject(new Error(`${this.name} is closed.`));
    const result = this.handle().then(operation);
    this.operations.add(result);
    const settled = () => { this.operations.delete(result); };
    void result.then(settled, settled);
    return result;
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await Promise.allSettled(this.operations);
      const handle = await this.handlePromise?.catch(() => undefined);
      this.handlePromise = undefined;
      handle?.db.close();
    })();
    return this.closing;
  }
}

interface DecisionCacheHandle {
  db: SqliteDatabase;
  getStmt: SqliteStatement;
  setStmt: SqliteStatement;
  countStmt: SqliteStatement;
  pruneStmt: SqliteStatement;
}

interface TrajectoryStoreHandle {
  db: SqliteDatabase;
  getStmt: SqliteStatement;
  setStmt: SqliteStatement;
  listStmt: SqliteStatement;
  deleteStmt: SqliteStatement;
  countStmt: SqliteStatement;
  pruneStmt: SqliteStatement;
}

export class SqliteDecisionCache implements DecisionCacheStore {
  private readonly lifecycle: SqliteStoreLifecycle<DecisionCacheHandle>;
  private sidecarsHardened: boolean;

  constructor(private readonly filePath: string) {
    this.sidecarsHardened = filePath === ':memory:';
    this.lifecycle = new SqliteStoreLifecycle('SqliteDecisionCache', filePath, db => {
      db.exec(
        'CREATE TABLE IF NOT EXISTS decision_cache (cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);' +
        'CREATE INDEX IF NOT EXISTS idx_decision_cache_updated_at ON decision_cache(updated_at);',
      );
      return {
        db,
        getStmt: db.prepare('SELECT payload FROM decision_cache WHERE cache_key = ?'),
        setStmt: db.prepare('INSERT OR REPLACE INTO decision_cache (cache_key, payload, updated_at) VALUES (?, ?, ?)'),
        countStmt: db.prepare('SELECT COUNT(*) AS n FROM decision_cache'),
        pruneStmt: db.prepare('DELETE FROM decision_cache WHERE updated_at < ?'),
      };
    });
  }

  get(key: string): Promise<DecisionResult | undefined> {
    return this.lifecycle.run(({ getStmt }) => {
      const row = getStmt.get(key);
      if (!row || typeof row.payload !== 'string') return undefined;
      try { return JSON.parse(row.payload) as DecisionResult; } catch { return undefined; }
    });
  }

  set(key: string, result: DecisionResult): Promise<void> {
    return this.lifecycle.run(({ setStmt }) => {
      setStmt.run(key, JSON.stringify(redactSecrets(result)), Date.now());
      if (!this.sidecarsHardened) {
        this.sidecarsHardened = true;
        hardenFilePermissionsSync(this.filePath);
      }
    });
  }

  count(): Promise<number> {
    return this.lifecycle.run(({ countStmt }) => {
      const row = countStmt.get();
      return typeof row?.n === 'number' ? row.n : 0;
    });
  }

  prune(maxAgeMs: number): Promise<number> {
    return this.lifecycle.run(({ pruneStmt }) => {
      const cutoff = Date.now() - Math.max(0, maxAgeMs);
      const res = pruneStmt.run(cutoff) as { changes?: number };
      return typeof res?.changes === 'number' ? res.changes : 0;
    });
  }

  close(): Promise<void> {
    return this.lifecycle.close();
  }
}

export class SqliteTrajectoryStore implements TrajectoryStore {
  private readonly lifecycle: SqliteStoreLifecycle<TrajectoryStoreHandle>;
  private sidecarsHardened: boolean;

  constructor(private readonly filePath: string) {
    this.sidecarsHardened = filePath === ':memory:';
    this.lifecycle = new SqliteStoreLifecycle('SqliteTrajectoryStore', filePath, db => {
      db.exec(
        'CREATE TABLE IF NOT EXISTS trajectories (traj_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);' +
        'CREATE INDEX IF NOT EXISTS idx_trajectories_updated_at ON trajectories(updated_at);',
      );
      return {
        db,
        getStmt: db.prepare('SELECT payload FROM trajectories WHERE traj_key = ?'),
        setStmt: db.prepare('INSERT OR REPLACE INTO trajectories (traj_key, payload, updated_at) VALUES (?, ?, ?)'),
        listStmt: db.prepare('SELECT payload FROM trajectories ORDER BY updated_at DESC'),
        deleteStmt: db.prepare('DELETE FROM trajectories WHERE traj_key = ?'),
        countStmt: db.prepare('SELECT COUNT(*) AS n FROM trajectories'),
        pruneStmt: db.prepare('DELETE FROM trajectories WHERE updated_at < ?'),
      };
    });
  }

  get(key: string): Promise<TrajectoryRecord | undefined> {
    return this.lifecycle.run(({ getStmt }) => {
      const row = getStmt.get(key);
      if (!row || typeof row.payload !== 'string') return undefined;
      try { return JSON.parse(row.payload) as TrajectoryRecord; } catch { return undefined; }
    });
  }

  set(key: string, record: TrajectoryRecord): Promise<void> {
    return this.lifecycle.run(({ setStmt }) => {
      setStmt.run(key, JSON.stringify(redactSecrets(record)), Date.now());
      if (!this.sidecarsHardened) {
        this.sidecarsHardened = true;
        hardenFilePermissionsSync(this.filePath);
      }
    });
  }

  list(): Promise<TrajectoryRecord[]> {
    return this.lifecycle.run(({ listStmt }) => {
      const rows = listStmt.all();
      const out: TrajectoryRecord[] = [];
      for (const row of rows) {
        if (typeof row.payload !== 'string') continue;
        try { out.push(JSON.parse(row.payload) as TrajectoryRecord); } catch {}
      }
      return out;
    });
  }

  delete(key: string): Promise<void> {
    return this.lifecycle.run(({ deleteStmt }) => { deleteStmt.run(key); });
  }

  count(): Promise<number> {
    return this.lifecycle.run(({ countStmt }) => {
      const row = countStmt.get();
      return typeof row?.n === 'number' ? row.n : 0;
    });
  }

  prune(maxAgeMs: number): Promise<number> {
    return this.lifecycle.run(({ pruneStmt }) => {
      const cutoff = Date.now() - Math.max(0, maxAgeMs);
      const res = pruneStmt.run(cutoff) as { changes?: number };
      return typeof res?.changes === 'number' ? res.changes : 0;
    });
  }

  close(): Promise<void> {
    return this.lifecycle.close();
  }
}
