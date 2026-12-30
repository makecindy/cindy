import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { fingerprint } from './files.js';
import { encodeEnvironment, decodeEnvironment, decodeEnvironmentDiscovery, projectEnvironmentDiscovery } from './environmentJson.js';
import { CompanionImportError, type ImportedMcpServer } from './types.js';

export interface CompanionEnvironment {
  version: 1;
  source?: import('./types.js').ImportSource;
  env: Record<string, string>;
  mcp: ImportedMcpServer[];
  credentials: Array<{ id: string; format: string; value: unknown }>;
  files?: Record<string, string>;
  fileExecutables?: Record<string, boolean>;
  memoryFiles?: Record<string, string>;
  skillFiles?: Record<string, Array<{ name: string; bytes: string; executable: boolean; interpreterLink?: string }>>;
  skillArchives?: Record<string, import('./types.js').ImportResourceRef>;
  documents?: Record<string, string>;
  contentRedactions?: Record<string, string>;
  sourceAutomations?: Array<{ entryId: string; kind: 'hermes' | 'openclaw' | 'grok-bot'; original: Record<string, unknown> }>;
  pendingImport?: { selection: import('@cindy/maker-shared/companion-import').CompanionImportSelection; snapshotJson: string };
  automations?: Record<string, { kind: 'hermes' | 'openclaw' | 'grok-bot'; original: Record<string, unknown>; sourceRoot: string; sourceWorkspace?: string; sourceId?: string;
    handover?: 'pending' | 'ready';
    issues?: string[]; deliveries?: import('./types.js').ImportedDelivery[];
  }>;
}

export interface CompanionSecretIo {
  isAvailable?(): boolean;
  has?(key: string): boolean;
  read(key: string, assertOwner?: () => void): string | null | Promise<string | null>;
  write(key: string, value: string, assertOwner?: () => void): boolean | Promise<boolean>;
  remove(key: string): boolean;
  removeResources?(botId: string, assertOwner: () => void): Promise<void>;
  writeResource?(key: string, id: string, chunks: AsyncIterable<string>, assertOwner: () => void): Promise<string>;
  readResource?(key: string, id: string, digest: string, assertOwner: () => void): AsyncIterable<string>;
}

export interface CompanionDiscoveryEnvironment {
  env: CompanionEnvironment['env'];
  mcp: CompanionEnvironment['mcp'];
  identity: string;
  pendingImport: boolean;
}

function bindingPath(userData: string, botId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(botId)) throw new CompanionImportError('INVALID_COMPANION');
  return path.join(userData, 'bots', botId, 'environment.json');
}
export const companionEnvironmentKey = (botId: string): string => `bot_environment_${fingerprint(botId)}`;
export const companionDiscoveryKey = (botId: string): string => `bot_environment_${fingerprint(['discovery', botId])}`;
function removalPath(userData: string, botId: string): string {
  bindingPath(userData, botId);
  return path.join(userData, 'companion-import-cleanups', `${botId}.json`);
}

export function createCompanionEnvironmentStore(io: CompanionSecretIo) {
  const queues = new Map<string, Promise<unknown>>();
  const writes = new Map<string, Set<Promise<void>>>();
  const discoveryQueue = new Map<string, Promise<unknown>>();
  const serializeDiscovery = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const task = (discoveryQueue.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
    discoveryQueue.set(key, task);
    try { return await task; } finally { if (discoveryQueue.get(key) === task) discoveryQueue.delete(key); }
  };
  const saveDiscovery = async (botId: string, revision: unknown, environment: CompanionDiscoveryEnvironment, assertOwner: () => void) => {
    const { text } = await encodeEnvironment({ version: 1, revision: revision ?? null, environment }, assertOwner);
    assertOwner();
    if (!await io.write(companionDiscoveryKey(botId), text, assertOwner) || await io.read(companionDiscoveryKey(botId), assertOwner) !== text)
      throw new CompanionImportError('CREDENTIAL_STORAGE_FAILED');
    assertOwner();
  };
  const store = {
    isAvailable: () => io.isAvailable?.() ?? true,
    async writeResource(botId: string, id: string, chunks: AsyncIterable<string>, assertOwner: () => void) {
      if (!io.writeResource) throw new CompanionImportError('CREDENTIAL_STORAGE_UNAVAILABLE');
      const key = companionEnvironmentKey(botId);
      const digest = await io.writeResource(key, id, chunks, assertOwner);
      return { key, id, digest };
    },
    async *readResource(ref: import('./types.js').ImportResourceRef, assertOwner: () => void) {
      if (!io.readResource) throw new CompanionImportError('CREDENTIAL_STORAGE_UNAVAILABLE');
      yield* io.readResource(ref.key, ref.id, ref.digest, assertOwner);
    },
    async write(userData: string, botId: string, value: CompanionEnvironment, assertOwner: () => void): Promise<void> {
      const key = `${userData}:${botId}`;
      const task = serializeDiscovery(key, async () => {
        const file = bindingPath(userData, botId);
        assertOwner();
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        assertOwner();
        const { text: encoded, revision } = await encodeEnvironment(value, assertOwner);
        assertOwner();
        if (!io.remove(companionDiscoveryKey(botId))) throw new CompanionImportError('CREDENTIAL_STORAGE_FAILED');
        if (!await io.write(companionEnvironmentKey(botId), encoded, assertOwner) || await io.read(companionEnvironmentKey(botId), assertOwner) !== encoded)
          throw new CompanionImportError('CREDENTIAL_STORAGE_FAILED');
        assertOwner();
        await saveDiscovery(botId, revision, projectEnvironmentDiscovery(value), assertOwner);
        const manifest = JSON.stringify({ version: 1, variables: Object.keys(value.env).map(name => fingerprint(name)), connections: value.mcp.map(server => fingerprint(server.name)), revision,
          importRequestId: value.pendingImport?.selection.requestId ?? null });
        atomicWriteFileSync(file, manifest);
      });
      const pending = writes.get(key) ?? new Set<Promise<void>>();
      pending.add(task); writes.set(key, pending);
      try { await task; } finally { pending.delete(task); if (!pending.size) writes.delete(key); }
    },
    async readDiscovery(userData: string, botId: string, assertOwner: () => void): Promise<CompanionDiscoveryEnvironment | undefined> {
      return serializeDiscovery(`${userData}:${botId}`, async () => {
        assertOwner();
        const binding = readAtomicFileSync(bindingPath(userData, botId), { repair: false });
        if (binding === null) return undefined;
        const revision: unknown = JSON.parse(binding).revision ?? null;
        let cached: string | null = null;
        try { cached = await io.read(companionDiscoveryKey(botId), assertOwner); }
        catch { assertOwner(); }
        assertOwner();
        if (cached !== null) {
          try {
            const data = await decodeEnvironment<{ version: number; revision: unknown; environment: CompanionDiscoveryEnvironment }>(cached, assertOwner);
            if (data.version === 1 && data.revision === revision && data.environment?.env && Array.isArray(data.environment.mcp)
              && /^[a-f0-9]{64}$/.test(data.environment.identity) && typeof data.environment.pendingImport === 'boolean') return data.environment;
          } catch { assertOwner(); }
        }
        const encoded = await io.read(companionEnvironmentKey(botId), assertOwner);
        assertOwner();
        if (encoded === null) throw new CompanionImportError('CREDENTIAL_STORAGE_UNAVAILABLE');
        let environment: CompanionDiscoveryEnvironment;
        try { environment = await decodeEnvironmentDiscovery(encoded, assertOwner); }
        catch { assertOwner(); throw new CompanionImportError('CREDENTIAL_STORAGE_INVALID'); }
        await saveDiscovery(botId, revision, environment, assertOwner);
        return environment;
      });
    },
    readImportRequestId(userData: string, botId: string, assertOwner: () => void): string | null | undefined {
      assertOwner();
      const text = readAtomicFileSync(bindingPath(userData, botId));
      if (text === null) return null;
      const id: unknown = JSON.parse(text).importRequestId;
      if (id !== undefined && id !== null && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(id)))
        throw new CompanionImportError('CREDENTIAL_STORAGE_INVALID');
      return id as string | null | undefined;
    },
    async read(userData: string, botId: string, assertOwner: () => void): Promise<CompanionEnvironment | undefined> {
      assertOwner();
      if (readAtomicFileSync(bindingPath(userData, botId)) === null) return undefined;
      assertOwner();
      const encoded = await io.read(companionEnvironmentKey(botId), assertOwner);
      assertOwner();
      if (encoded === null) throw new CompanionImportError('CREDENTIAL_STORAGE_UNAVAILABLE');
      let result: CompanionEnvironment;
      try { result = await decodeEnvironment<CompanionEnvironment>(encoded, assertOwner); }
      catch { assertOwner(); throw new CompanionImportError('CREDENTIAL_STORAGE_INVALID'); }
      if (result.version !== 1 || !result.env || !Array.isArray(result.mcp) || !Array.isArray(result.credentials))
        throw new CompanionImportError('CREDENTIAL_STORAGE_INVALID');
      assertOwner();
      return result;
    },
    remove(botId: string): void {
      if (!io.remove(companionDiscoveryKey(botId))) throw new CompanionImportError('CREDENTIAL_STORAGE_FAILED');
      if (!io.remove(companionEnvironmentKey(botId))) throw new CompanionImportError('CREDENTIAL_STORAGE_FAILED');
    },
    async stageRemoval(userData: string, botId: string, assertOwner: () => void): Promise<void> {
      assertOwner();
      const file = removalPath(userData, botId);
      const key = companionEnvironmentKey(botId);
      if (readAtomicFileSync(bindingPath(userData, botId)) === null && !(io.has ? io.has(key) : await io.read(key) !== null)
        && !(io.has ? io.has(companionDiscoveryKey(botId)) : await io.read(companionDiscoveryKey(botId)) !== null)) return;
      assertOwner();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      assertOwner();
      atomicWriteFileSync(file, JSON.stringify({ version: 1, botId }));
    },
    async finishRemoval(userData: string, botId: string, assertOwner: () => void): Promise<void> {
      assertOwner();
      const file = removalPath(userData, botId);
      try { if (readAtomicFileSync(file) === null) return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return; throw error; }
      const key = `${userData}:${botId}`;
      await queues.get(key)?.catch(() => {});
      await Promise.allSettled([...(writes.get(key) ?? [])]);
      await discoveryQueue.get(key)?.catch(() => {});
      assertOwner();
      await io.removeResources?.(botId, assertOwner);
      assertOwner();
      store.remove(botId);
      assertOwner();
      await fs.rm(`${bindingPath(userData, botId)}.bak`, { force: true });
      await fs.rm(bindingPath(userData, botId), { force: true });
      assertOwner();
      await fs.rm(`${file}.bak`, { force: true });
      await fs.rm(file, { force: true });
    },
    async recoverRemovals(userData: string, assertOwner: () => void, profileExists: (botId: string) => Promise<boolean>): Promise<void> {
      assertOwner();
      let names: string[];
      try { names = await fs.readdir(path.join(userData, 'companion-import-cleanups')); }
      catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error; }
      const ids = new Set(names.flatMap(name => /^([a-z0-9][a-z0-9_-]{0,127})\.json(?:\.bak)?$/.exec(name)?.[1] ?? []));
      for (const botId of ids) {
        assertOwner();
        try {
          const exists = await profileExists(botId);
          assertOwner();
          if (!exists) await store.finishRemoval(userData, botId, assertOwner);
        } catch { assertOwner(); }
      }
    },
    async update(userData: string, botId: string, assertOwner: () => void, mutate: (environment: CompanionEnvironment) => void): Promise<void> {
      const key = `${userData}:${botId}`;
      const task = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const environment = await store.read(userData, botId, assertOwner);
        if (!environment) throw new CompanionImportError('CREDENTIAL_STORAGE_UNAVAILABLE');
        mutate(environment); await store.write(userData, botId, environment, assertOwner);
      });
      queues.set(key, task);
      try { await task; } finally { if (queues.get(key) === task) queues.delete(key); }
    },
  };
  return store;
}
