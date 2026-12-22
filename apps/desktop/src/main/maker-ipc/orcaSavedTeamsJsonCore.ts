import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { parseOrcaSavedTeamsSnapshot } from '@cindy/maker-shared/orca-saved-teams';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { renameAtomicFile } from '../remote-agent/host/atomicJsonFile.js';
import { createOrcaSavedTeamsService, emptyOrcaSavedTeamsSnapshot, type OrcaSavedTeamsService } from './orcaSavedTeamsCore.js';

const FILE_NAME = 'orca-saved-teams.json';
const FORMAT_VERSION = 1;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const tails = new Map<string, Promise<void>>();

function inOrder<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const run = (tails.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

async function readIfPresent(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function atomicReplace(file: string, bytes: string | Buffer, assertWritable: () => void): Promise<void> {
  assertWritable();
  const staged = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await fs.open(staged, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameAtomicFile(staged, file, assertWritable);
  } finally {
    await fs.rm(staged, { force: true }).catch(() => undefined);
  }
}

export function createOrcaSavedTeamsJsonRepository<Snapshot extends { revision: number }>(options: {
  profileDir: string;
  ownerId: string;
  emptySnapshot(): Snapshot;
  parseSnapshot(raw: unknown): Snapshot;
  assertWritable(): void;
}) {
  if (!options.ownerId.trim()) throw new Error('Saved teams require an active owner');
  const profileDir = path.resolve(options.profileDir);
  const ownerId = options.ownerId;
  const forOwner = async <T>(work: (file: string) => Promise<T>): Promise<T> => {
    const file = ownerScopedPath(await fs.realpath(profileDir), ownerId, FILE_NAME);
    return inOrder(file, () => work(file));
  };

  function decode(bytes: Uint8Array): Snapshot {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== 2 || !('version' in value) || value.version !== FORMAT_VERSION
      || !('snapshot' in value)) {
      throw new Error('Invalid saved teams file format');
    }
    const snapshot = options.parseSnapshot(value.snapshot);
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new Error('Invalid saved teams revision');
    }
    return snapshot;
  }

  async function load(file: string) {
    const bytes = await readIfPresent(file);
    if (bytes !== undefined) return { bytes, snapshot: decode(bytes) };
    if (await readIfPresent(`${file}.bak`) !== undefined) {
      throw new Error('Saved teams file is missing but a backup exists');
    }
    return { bytes, snapshot: options.emptySnapshot() };
  }

  return {
    read: () => forOwner(async file => (await load(file)).snapshot),
    transact: <Result>(mutate: (current: Snapshot) => { next?: Snapshot; result: Result }, assertRequest?: () => void): Promise<Result> =>
      forOwner(async file => {
        const assertWritable = () => {
          options.assertWritable();
          assertRequest?.();
        };
        assertWritable();
        const { bytes, snapshot } = await load(file);
        assertWritable();
        const revision = snapshot.revision;
        const { next, result } = mutate(snapshot);
        if (next === undefined) return result;
        const body = JSON.stringify({ version: FORMAT_VERSION, snapshot: next }, null, 2) + '\n';
        if (decode(Buffer.from(body)).revision !== revision + 1) {
          throw new Error('Saved teams write must advance the revision by one');
        }
        assertWritable();
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        if (bytes !== undefined) await atomicReplace(`${file}.bak`, bytes, assertWritable);
        await atomicReplace(file, body, assertWritable);
        return result;
      }),
  };
}

export function createOrcaSavedTeamsJsonService(options: {
  profileDir: string;
  owner(): HostIpcOwnerStamp;
  canImport: boolean;
  onChange?(revision: number, owner: HostIpcOwnerStamp): void;
}): () => OrcaSavedTeamsService | undefined {
  let active: { owner: HostIpcOwnerStamp; service: OrcaSavedTeamsService } | undefined;
  return () => {
    const owner = options.owner();
    if (!owner.dataOwnerId) {
      active = undefined;
      return;
    }
    if (active && matchesHostIpcOwnerStamp(active.owner, owner)) return active.service;
    const current = () => matchesHostIpcOwnerStamp(owner, options.owner());
    const repository = createOrcaSavedTeamsJsonRepository({
      profileDir: options.profileDir, ownerId: owner.dataOwnerId,
      emptySnapshot: emptyOrcaSavedTeamsSnapshot, parseSnapshot: parseOrcaSavedTeamsSnapshot,
      assertWritable() {
        if (!current()) throw new Error('Saved teams owner changed');
      },
    });
    const service = createOrcaSavedTeamsService({
      repository, current, canImport: options.canImport, onChange: revision => options.onChange?.(revision, owner),
    });
    active = { owner, service };
    return service;
  };
}
