import fs from 'node:fs';
import path from 'node:path';

export interface HookBindingStore {
  findBySession?(sessionId: string, withGeneration?: boolean, batch?: boolean): Array<{ connectionId: string; externalKey: string; generation?: number }>;
  get(connectionId: string, externalKey: string): string | null;
  set(connectionId: string, externalKey: string, sessionId: string): void;
  remove(connectionId: string, externalKey: string): void;
}

interface BindingRow {
  sessionId: string;
  updatedAt: number;
}

type BindingFile = Record<string, Record<string, BindingRow>>;

let bindingWriteRevision = 0;

export function createHookBindingStore(deps: {
  filePath: string;
  log: { warn(msg: string): void };
}): HookBindingStore {
  const { filePath, log } = deps;

  function readAll(): BindingFile {
    try {
      if (!fs.existsSync(filePath)) return {};
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      return raw as BindingFile;
    } catch (err) {
      log.warn(`read hook-bindings failed: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }

  function writeAll(data: BindingFile): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmp, filePath);
    bindingWriteRevision++;
    batchIndex = undefined;
  }

  function namespaceFor(data: BindingFile, connectionId: string): Record<string, BindingRow> {
    const ns: unknown = data[connectionId];
    const fresh: Record<string, BindingRow> = Object.create(null) as Record<string, BindingRow>;
    if (ns && typeof ns === 'object' && !Array.isArray(ns)) {
      for (const [key, row] of Object.entries(ns as Record<string, BindingRow>)) {
        fresh[key] = row;
      }
    }
    data[connectionId] = fresh;
    return fresh;
  }

  type TargetRow = { connectionId: string; externalKey: string; generation: number };
  let batchIndex: Map<string, TargetRow[]> | undefined;
  let batchRevision = 0;
  let reverseIndex: { identity: string; targets: Map<string, TargetRow[]> } | undefined;
  return {
    findBySession(sessionId, withGeneration, batch) {
      if (batch && batchIndex && batchRevision === bindingWriteRevision) return (batchIndex.get(sessionId) ?? []).map(({ connectionId, externalKey, generation }) =>
        ({ connectionId, externalKey, ...(withGeneration ? { generation } : {}) }));
      if (batch) {
        batchRevision = bindingWriteRevision;
        batchIndex = new Map();
        queueMicrotask(() => { batchIndex = undefined; });
      }
      let stat;
      try { stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false }); }
      catch { log.warn('Could not read the hook binding index.'); return []; }
      if (!stat) return [];
      const identity = [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/');
      if (reverseIndex?.identity !== identity) {
        const targets = new Map<string, TargetRow[]>();
        for (const [connectionId, rows] of Object.entries(readAll())) {
          if (!rows || typeof rows !== 'object' || Array.isArray(rows)) continue;
          for (const [externalKey, row] of Object.entries(rows)) {
            if (typeof row?.sessionId !== 'string') continue;
            const matches = targets.get(row.sessionId) ?? [];
            matches.push({ connectionId, externalKey, generation: row.updatedAt });
            targets.set(row.sessionId, matches);
          }
        }
        reverseIndex = { identity, targets };
      }
      if (batch) batchIndex = reverseIndex.targets;
      return (reverseIndex.targets.get(sessionId) ?? []).map(({ connectionId, externalKey, generation }) =>
        ({ connectionId, externalKey, ...(withGeneration ? { generation } : {}) }));
    },
    get(connectionId, externalKey) {
      const ns: unknown = readAll()[connectionId];
      if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return null;
      const row = (ns as Record<string, BindingRow | undefined>)[externalKey];
      return typeof row?.sessionId === 'string' ? row.sessionId : null;
    },
    set(connectionId, externalKey, sessionId) {
      const data = readAll();
      namespaceFor(data, connectionId)[externalKey] = { sessionId, updatedAt: Date.now() };
      writeAll(data);
    },
    remove(connectionId, externalKey) {
      const data = readAll();
      const ns: unknown = data[connectionId];
      if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return;
      if (!Object.hasOwn(ns, externalKey)) return;
      delete (ns as Record<string, BindingRow>)[externalKey];
      writeAll(data);
    },
  };
}
