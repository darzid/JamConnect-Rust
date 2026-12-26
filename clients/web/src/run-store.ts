import { sanitizeJamSessionRun, type JamSessionRun } from './automation.ts';

export const RUN_STORE_DB_NAME = 'jamconnect-runs-v1';
export const RUN_STORE_OBJECT_STORE = 'runs';
export const RUN_STORE_SESSION_INDEX = 'bySessionId';
export const RUN_STORE_DB_VERSION = 1;

export interface RunStoreOptions {
  /** Force in-memory storage (useful for unit tests without IndexedDB). */
  forceMemory?: boolean;
  dbName?: string;
}

/**
 * Asynchronous IndexedDB store for heavy `JamSessionRun` automation event streams,
 * keeping `localStorage` small and fast while avoiding main-thread audio stalls.
 * Transparently falls back to an in-memory `Map` when IndexedDB is unavailable.
 */
export class RunStore {
  private _dbName: string;
  private _forceMemory: boolean;
  private _memory = new Map<string, JamSessionRun>();
  private _dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(options?: RunStoreOptions) {
    this._dbName = options?.dbName ?? RUN_STORE_DB_NAME;
    this._forceMemory = Boolean(options?.forceMemory);
  }

  private _hasIndexedDb(): boolean {
    if (this._forceMemory) return false;
    try {
      return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined';
    } catch {
      return false;
    }
  }

  private _openDb(): Promise<IDBDatabase | null> {
    if (!this._hasIndexedDb()) return Promise.resolve(null);
    if (this._dbPromise) return this._dbPromise;

    this._dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = globalThis.indexedDB.open(this._dbName, RUN_STORE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(RUN_STORE_OBJECT_STORE)) {
            const store = db.createObjectStore(RUN_STORE_OBJECT_STORE, { keyPath: 'runId' });
            store.createIndex(RUN_STORE_SESSION_INDEX, 'sessionId', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this._dbPromise;
  }

  async saveRun(run: JamSessionRun): Promise<JamSessionRun> {
    const sanitized = sanitizeJamSessionRun(run);
    if (!sanitized) {
      throw new Error('Invalid JamSessionRun record');
    }
    this._memory.set(sanitized.runId, sanitized);

    const db = await this._openDb();
    if (!db) return sanitized;

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RUN_STORE_OBJECT_STORE, 'readwrite');
      tx.objectStore(RUN_STORE_OBJECT_STORE).put(sanitized);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save run in IndexedDB'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB run save aborted'));
    });
    return sanitized;
  }

  async getRun(runId: string): Promise<JamSessionRun | null> {
    if (!runId) return null;
    const db = await this._openDb();
    if (!db) {
      return this._memory.get(runId) ?? null;
    }

    return new Promise<JamSessionRun | null>((resolve) => {
      const tx = db.transaction(RUN_STORE_OBJECT_STORE, 'readonly');
      const req = tx.objectStore(RUN_STORE_OBJECT_STORE).get(runId);
      req.onsuccess = () => {
        const sanitized = req.result ? sanitizeJamSessionRun(req.result) : null;
        if (sanitized) this._memory.set(sanitized.runId, sanitized);
        resolve(sanitized ?? this._memory.get(runId) ?? null);
      };
      req.onerror = () => resolve(this._memory.get(runId) ?? null);
    });
  }

  async listRunsForSession(sessionId: string): Promise<JamSessionRun[]> {
    if (!sessionId) return [];
    const db = await this._openDb();
    if (!db) {
      return Array.from(this._memory.values())
        .filter((r) => r.sessionId === sessionId)
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    }

    return new Promise<JamSessionRun[]>((resolve) => {
      const tx = db.transaction(RUN_STORE_OBJECT_STORE, 'readonly');
      const idx = tx.objectStore(RUN_STORE_OBJECT_STORE).index(RUN_STORE_SESSION_INDEX);
      const req = idx.getAll(sessionId);
      req.onsuccess = () => {
        const list: JamSessionRun[] = [];
        for (const item of Array.isArray(req.result) ? req.result : []) {
          const sanitized = sanitizeJamSessionRun(item);
          if (sanitized) {
            this._memory.set(sanitized.runId, sanitized);
            list.push(sanitized);
          }
        }
        list.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
        resolve(list);
      };
      req.onerror = () => {
        resolve(
          Array.from(this._memory.values())
            .filter((r) => r.sessionId === sessionId)
            .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)),
        );
      };
    });
  }

  async deleteRun(runId: string): Promise<boolean> {
    if (!runId) return false;
    const existedMem = this._memory.delete(runId);
    const db = await this._openDb();
    if (!db) return existedMem;

    await new Promise<void>((resolve) => {
      const tx = db.transaction(RUN_STORE_OBJECT_STORE, 'readwrite');
      tx.objectStore(RUN_STORE_OBJECT_STORE).delete(runId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    return true;
  }

  async deleteRunsForSession(sessionId: string): Promise<number> {
    const runs = await this.listRunsForSession(sessionId);
    for (const run of runs) {
      await this.deleteRun(run.runId);
    }
    return runs.length;
  }

  async exportRunsForSessions(sessionIds: ReadonlyArray<string>): Promise<JamSessionRun[]> {
    const all: JamSessionRun[] = [];
    for (const sessionId of sessionIds) {
      const runs = await this.listRunsForSession(sessionId);
      all.push(...runs);
    }
    return all;
  }

  async importRuns(rawRuns: ReadonlyArray<unknown>): Promise<{ imported: JamSessionRun[]; skipped: number }> {
    const imported: JamSessionRun[] = [];
    let skipped = 0;
    for (const raw of rawRuns) {
      const sanitized = sanitizeJamSessionRun(raw);
      if (!sanitized) {
        skipped += 1;
        continue;
      }
      await this.saveRun(sanitized);
      imported.push(sanitized);
    }
    return { imported, skipped };
  }
}
