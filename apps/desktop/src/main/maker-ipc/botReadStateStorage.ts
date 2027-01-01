import { captureBotResourceRoot } from './botReadStateCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { z } from 'zod';
import {
  botReadIdentityKey,
  effectiveBotReadAt,
  type BotReadIdentity,
  type BotReadOwner,
  type BotReadPosition,
  type BotReadStateChanged,
  type BotReadStateResult,
} from '../../shared/botReadStateStorage.js';
import { AtomicBackupUnrecoverableError, atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { createLogger } from '../logger.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('bot-read-state');
const MAX_RECORD_BYTES = 16 * 1024;
const PAGE_BYTES = 256 * 1024;
const identifier = z.string().min(1).max(200);
const timestamp = z.number().int().nonnegative().safe();
const identitySchema = z.union([
  z.object({ kind: z.enum(['bot', 'group', 'thread']), id: identifier }).strict(),
  z.object({ kind: z.literal('remote-bot'), deviceId: identifier, botId: identifier }).strict(),
]);
const positionSchema = z.object({
  identity: identitySchema,
  initialAt: timestamp.optional(),
  ackAt: timestamp.optional(),
  legacyFloor: timestamp.optional(),
}).strict().refine(value => value.initialAt !== undefined || value.ackAt !== undefined || value.legacyFloor !== undefined);
const recordSchema = z.object({ schemaVersion: z.literal(1), position: positionSchema }).strict();
const ownerSchema = z.object({ dataOwnerId: identifier, generation: timestamp }).strict();
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('snapshot'), owner: ownerSchema, cursor: z.string().max(1024).optional() }).strict(),
  z.object({ action: z.literal('merge'), owner: ownerSchema, positions: z.array(positionSchema).min(1).max(128) }).strict(),
]);
const cursorSchema = z.object({
  instanceId: z.string(), generation: timestamp, revision: timestamp, after: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const digest = (identity: BotReadIdentity) => createHash('sha256').update(botReadIdentityKey(identity)).digest('hex');
const yieldToMain = () => new Promise<void>(resolve => setImmediate(resolve));

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

function decodePosition(raw: string | null, name: string): BotReadPosition | null {
  if (raw === null) return null;
  if (Buffer.byteLength(raw, 'utf8') > MAX_RECORD_BYTES) throw new Error('record too large');
  const { position } = recordSchema.parse(JSON.parse(raw));
  if (digest(position.identity) !== name) throw new Error('identity mismatch');
  return position;
}

function readFailureReason(error: unknown): string {
  if (error instanceof SyntaxError) return describeErrorChain(error);
  if (error instanceof z.ZodError) return 'INVALID_SCHEMA';
  if (error instanceof AtomicBackupUnrecoverableError) return error.code;
  if (!(error instanceof Error)) return 'UNKNOWN';
  const { errno, message } = error as NodeJS.ErrnoException;
  if (typeof errno === 'number') return getSystemErrorMap().get(errno)?.[0] ?? 'UNKNOWN';
  if (message === 'record too large') return 'RECORD_TOO_LARGE';
  if (message === 'identity mismatch') return 'IDENTITY_MISMATCH';
  return 'UNKNOWN';
}

function directoryIdentity(root: string): string | undefined {
  const stat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}`;
}

interface Partition {
  identity: string | undefined;
  root: string;
  revision: number;
  records: Map<string, BotReadPosition | null>;
  names: Set<string> | null;
}

export interface BotReadStateStorageDependencies {
  currentOwner: () => { dataOwnerId: string | null; generation: number };
  boundaryPending: () => boolean;
  beforeWrite?: () => Promise<void>;
  ownerRoot: () => string;
  publish?: (event: BotReadStateChanged, identity: BotReadIdentity) => void;
}

export function createBotReadStateStorage(deps: BotReadStateStorageDependencies) {
  const instanceId = randomUUID();
  const partitions = new Map<string, Partition>();
  let retired = false;
  let chain: Promise<unknown> = Promise.resolve();

  function checkOwner(owner: BotReadOwner): void {
    const active = deps.currentOwner();
    if (deps.boundaryPending() || active.dataOwnerId !== owner.dataOwnerId || active.generation !== owner.generation) {
      throwIpcError('PRECONDITION_FAILED', 'BOT_READ_OWNER_CHANGED');
    }
  }

  function partitionFor(owner: BotReadOwner): Partition {
    checkOwner(owner);
    const root = deps.ownerRoot();
    const key = JSON.stringify([owner.dataOwnerId, owner.generation, root]);
    let partition = partitions.get(key);
    const identity = directoryIdentity(root);
    if (!partition || partition.identity !== identity) {
      partitions.clear();
      partition = { root, identity, revision: partition ? partition.revision + 1 : 0, records: new Map(), names: null };
      partitions.set(key, partition);
    }
    return partition;
  }

  function read(partition: Partition, name: string, guarded = false): BotReadPosition | null {
    if (partition.records.has(name)) return partition.records.get(name)!;
    let position: BotReadPosition | null;
    try {
      position = decodePosition(readAtomicFileSync(path.join(partition.root, `${name}.json`), { repair: !guarded }), name);
    } catch (error) {
      log.warn('read state record failed', 'code=' + readFailureReason(error));
      throwIpcError('INTERNAL', 'BOT_READ_STATE_READ_FAILED');
    }
    partition.records.set(name, position);
    return position;
  }

  function namesFor(partition: Partition): Set<string> {
    if (partition.names) return partition.names;
    let names: string[];
    try { names = readdirSync(partition.root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throwIpcError('INTERNAL', 'BOT_READ_STATE_READ_FAILED');
      names = [];
    }
    partition.names = new Set(names.filter(name => /^[a-f0-9]{64}\.json(?:\.bak)?$/.test(name))
      .map(name => name.replace(/\.json(?:\.bak)?$/, '')));
    for (const [name, value] of partition.records) if (value) partition.names.add(name);
    return partition.names;
  }

  async function merge(partition: Partition, owner: BotReadOwner, incoming: BotReadPosition, check: (name?: string) => void, guarded: boolean, deliver: (name: string) => void): Promise<BotReadPosition> {
    const name = digest(incoming.identity);
    deliver(name);
    const previous = read(partition, name, guarded);
    const next: BotReadPosition = { ...(previous ?? { identity: incoming.identity }) };
    if (incoming.initialAt !== undefined) next.initialAt = Math.min(previous?.initialAt ?? Infinity, incoming.initialAt);
    if (incoming.ackAt !== undefined) next.ackAt = Math.max(previous?.ackAt ?? 0, incoming.ackAt);
    if (incoming.legacyFloor !== undefined) next.legacyFloor = Math.max(previous?.legacyFloor ?? 0, incoming.legacyFloor);
    if (JSON.stringify(next) === JSON.stringify(previous)) return next;
    const raw = JSON.stringify({ schemaVersion: 1, position: next });
    if (Buffer.byteLength(raw, 'utf8') > MAX_RECORD_BYTES) throwIpcError('INVALID_PARAMS', 'BOT_READ_RECORD_TOO_LARGE');
    if (deps.beforeWrite) await deps.beforeWrite();
    check(name);
    try { atomicWriteFileSync(path.join(partition.root, `${name}.json`), raw); }
    catch { throwIpcError('INTERNAL', 'BOT_READ_STATE_WRITE_FAILED'); }
    partition.records.set(name, next);
    partition.names?.add(name);
    partition.revision += 1;
    partition.identity ??= directoryIdentity(partition.root);
    deliver(name);
    try { deps.publish?.({ owner: { ...owner }, instanceId, revision: partition.revision }, incoming.identity); }
    catch { }
    return next;
  }

  async function run(input: unknown, assertCurrent?: () => void, assertPath?: (target: string, file?: boolean) => void, assertDelivery?: () => void): Promise<BotReadStateResult> {
    assertCurrent?.();
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throwIpcError('INVALID_PARAMS', 'INVALID_BOT_READ_STATE_REQUEST');
    const request = parsed.data;
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > PAGE_BYTES) {
      throwIpcError('INVALID_PARAMS', 'BOT_READ_REQUEST_TOO_LARGE');
    }
    const { owner } = request;
    const partition = partitionFor(owner);
    if (assertCurrent && !assertPath) {
      let anchor = path.dirname(partition.root);
      if (path.basename(path.dirname(anchor)) === 'owners') anchor = path.dirname(path.dirname(anchor));
      while (!existsSync(anchor) && path.dirname(anchor) !== anchor) anchor = path.dirname(anchor);
      assertPath = captureBotResourceRoot(anchor);
    }
    const checkPath = (name?: string) => {
      assertPath?.(partition.root);
      if (name) {
        const file = path.join(partition.root, `${name}.json`);
        assertPath?.(file, true);
        assertPath?.(file + '.bak', true);
      }
    };
    const check = (name?: string) => { checkOwner(owner); assertCurrent?.(); checkPath(name); };
    check();
    const version = () => ({ owner: { ...owner }, instanceId, revision: partition.revision });
    if (request.action === 'merge') {
      const positions: BotReadPosition[] = [];
      const deliver = (name?: string) => { checkOwner(owner); assertDelivery?.(); checkPath(name); };
      for (const incoming of request.positions) {
        positions.push(await merge(partition, owner, incoming, check, !!assertCurrent, deliver));
        if (positions.length % 32 === 0 && positions.length < request.positions.length) { await yieldToMain(); deliver(); }
      }
      return { ...version(), positions };
    }
    let after = '';
    if (request.cursor !== undefined) {
      let cursor: z.infer<typeof cursorSchema>;
      try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8'))); }
      catch { throwIpcError('INVALID_PARAMS', 'INVALID_BOT_READ_CURSOR'); }
      if (cursor.instanceId !== instanceId || cursor.generation !== owner.generation || cursor.revision !== partition.revision) {
        throwIpcError('PRECONDITION_FAILED', 'BOT_READ_SNAPSHOT_STALE');
      }
      after = cursor.after;
    }
    const names = [...namesFor(partition)].sort().filter(name => name > after);
    const positions: BotReadPosition[] = [];
    let bytes = Buffer.byteLength(JSON.stringify({ ...version(), positions }), 'utf8') + 1024;
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index]!;
      check(name);
      const position = read(partition, name, !!assertCurrent);
      const size = position ? Buffer.byteLength(JSON.stringify(position), 'utf8') + 1 : 0;
      if (bytes + size > PAGE_BYTES) {
        return { ...version(), positions, nextCursor: Buffer.from(JSON.stringify({
          instanceId, generation: owner.generation, revision: partition.revision, after: names[index - 1]!,
        })).toString('base64url') };
      }
      if (position) { positions.push(position); bytes += size; }
      if ((index + 1) % 32 === 0) { await yieldToMain(); check(); }
    }
    checkOwner(owner);
    return { ...version(), positions };
  }

  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    if (retired) return Promise.reject(createIpcError('PRECONDITION_FAILED', 'BOT_READ_STORAGE_RETIRED'));
    const operation = chain.then(run);
    chain = operation.catch(() => undefined);
    return operation;
  }

  return {
    assertCurrentOwner: checkOwner,
    async retire(): Promise<void> {
      retired = true;
      await chain;
      partitions.clear();
    },
    readPosition(owner: BotReadOwner, identity: BotReadIdentity): Promise<number | undefined> {
      return enqueue(async () => {
        const partition = partitionFor(owner);
        const name = digest(identity);
        let position = partition.records.get(name);
        if (position === undefined) {
          const file = path.join(partition.root, `${name}.json`);
          const main = await readOptional(file);
          checkOwner(owner);
          const backup = main === null ? await readOptional(`${file}.bak`) : null;
          checkOwner(owner);
          position = decodePosition(main ?? backup, name);
          if (backup === null) partition.records.set(name, position);
        }
        return position ? effectiveBotReadAt(position) : undefined;
      });
    },
    access(input: unknown, assertCurrent?: () => void, assertPath?: (target: string, file?: boolean) => void, assertDelivery?: () => void): Promise<BotReadStateResult> {
      return enqueue(() => run(input, assertCurrent, assertPath, assertDelivery));
    },
  };
}
