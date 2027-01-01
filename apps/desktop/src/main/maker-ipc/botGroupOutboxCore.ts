import { groupAttachmentLinks, retainGroupPublication } from './botGroupAttachmentUseCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { botGroupErrorVariant } from '@cindy/maker-shared/botGroupPresentation';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { onWebContentsEvent } from '../webContentsEventHubCore.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { CommitChatSendReceipt } from './chatSendJournal.js';
import type { BotGroupSendInput, BotGroupSendResult } from '../../shared/botGroupChat.js';
import {
  BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED, BOT_GROUP_OUTBOX_SEND_FAILED, isBotGroupOutboxSendPending, isExplicitBotGroupOutboxSubmission,
} from '../../shared/botGroupOutboxStorage.js';
import type {
  BotGroupOutboxChanged, BotGroupOutboxCommandRequest, BotGroupOutboxCommandResult,
  BotGroupOutboxEditSource, BotGroupOutboxExecution, BotGroupOutboxOwner, BotGroupOutboxStoredEntry,
} from '../../shared/botGroupOutboxStorage.js';

const identifier = z.string().min(1).max(200);
const ownerSchema = z.object({ dataOwnerId: identifier, generation: z.number().int().nonnegative() });
const mediaSchema = z.object({ url: z.string().optional(), annotationSourceUrl: z.string().optional() }).passthrough();
const entrySchema = z.object({ input: z.object({ groupId: identifier, clientId: identifier, text: z.string().max(8000),
  mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(identifier).max(200) }),
  conversationKind: z.literal('direct').optional(), division: z.boolean().optional(),
}).passthrough(), createdAt: z.number().finite(), status: z.enum(['sending', 'sent', 'failed']),
  retryAt: z.number().int().nonnegative().optional(),
  postRateLimited: z.literal(true).optional(),
  draft: z.string(), signature: z.string(), attachmentScope: z.string(), after: z.number().finite(),
  tracked: z.array(z.unknown()), attachments: z.array(z.unknown()).max(32),
  files: z.array(mediaSchema).max(32), prepared: z.array(mediaSchema).max(32).optional(),
}).passthrough();
const sourceSchema = z.object({ groupId: identifier, clientId: identifier, revision: z.number().int().positive() });
const executionSchema = z.object({ owner: ownerSchema, instanceId: identifier, groupId: identifier, clientId: identifier,
  entryRevision: z.number().int().positive(), claimToken: identifier });
const identitySchema = { groupId: identifier, clientId: identifier };
const revisionSchema = { ...identitySchema, entryRevision: z.number().int().positive() };
const commandSchema = z.intersection(z.object({ owner: ownerSchema }), z.discriminatedUnion('action', [
  z.object({ action: z.literal('snapshot'), known: z.object({ instanceId: identifier, revision: z.number().int().nonnegative() }).optional() }),
  z.object({ action: z.literal('enqueue'), entry: entrySchema, enqueueOperationId: identifier, editSource: sourceSchema.optional() }),
  z.object({ action: z.literal('claim'), ...identitySchema, entryRevision: z.number().int().positive().optional() }),
  z.object({ action: z.literal('prepared'), execution: executionSchema, prepared: z.array(mediaSchema).max(32), attachments: z.array(z.unknown()).max(32) }),
  z.object({ action: z.literal('fail'), execution: executionSchema, errorKey: z.string().max(200), retryable: z.boolean() }),
  z.object({ action: z.literal('retry'), ...revisionSchema }),
  z.object({ action: z.literal('edit'), ...revisionSchema, operationId: identifier }),
  z.object({ action: z.literal('remove'), ...revisionSchema }),
  z.object({ action: z.literal('release') }),
]));
const legacySchema = z.intersection(z.object({ owner: ownerSchema }), z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }), z.object({ action: z.literal('put'), entry: entrySchema }),
  z.object({ action: z.literal('remove'), ...identitySchema }),
]));
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const keyOf = (groupId: string, clientId: string) => JSON.stringify([groupId, clientId]);
const rowKey = (entry: BotGroupOutboxStoredEntry) => keyOf(entry.input.groupId, entry.input.clientId);
const queueKey = (entry: BotGroupOutboxStoredEntry) => JSON.stringify([entry.input.conversationKind ?? 'group', entry.input.groupId]);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))) : item);
}
function signature(entry: BotGroupOutboxStoredEntry): string {
  const files = entry.files as Array<Record<string, unknown>>;
  return canonical([{ ...entry.input, clientId: undefined }, files.map(file => [file.id, file.url ?? file.path, file.annotationStrokes ?? null])]);
}
function fail(reason: string): never { return throwIpcError('INVALID_PARAMS', `OUTBOX_${reason}`); }
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) return throwIpcError('INVALID_PARAMS', 'OUTBOX_INVALID_PARAMS');
  return result.data;
}
function storageFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  return throwIpcError('INTERNAL', 'OUTBOX_STORAGE_FAILED');
}
const permanent = new Set(['TOPIC_POST_FORBIDDEN', 'SLOWMODE_LIMITED', 'TOPIC_LOCKED', 'TOPIC_LOCK_FORBIDDEN', 'TOPIC_RENAME_FORBIDDEN', 'TOPIC_TITLE_REQUIRED', 'QUOTE_UNAVAILABLE', 'MENTION_UNAVAILABLE', 'ALL_BOTS_MENTION_DISABLED', 'ALL_HUMANS_MENTION_FORBIDDEN',
  'INVALID_PARAMS', 'INVALID_ATTACHMENT', 'ATTACHMENT_TOO_LARGE', 'NOT_FOUND', 'PERMISSION_DENIED']);
const sameOwner = (a: BotGroupOutboxOwner, b: BotGroupOutboxOwner) =>
  a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
const retryBlocked = (row: BotGroupOutboxStoredEntry) =>
  row.retryAt !== undefined && (row.status === 'failed' || row.retryAt > Date.now());

export type BotGroupOutboxSender = {
  isDestroyed(): boolean;
  on(event: string, listener: (...args: any[]) => void): void;
  removeListener(event: string, listener: (...args: any[]) => void): void;
};

type Sender = BotGroupOutboxSender;
interface Claim { sender: Sender; token: string; revision: number; owner: BotGroupOutboxOwner }
interface PendingIntent { action: 'edit' | 'remove'; revision: number; operationId?: string }
interface Settlement {
  entryRevision: number;
  result: BotGroupSendResult;
  resultUnknown: boolean;
  unsubmitted?: true;
  confirmed?: {
    execution: BotGroupOutboxExecution;
    pending: BotGroupOutboxStoredEntry;
    confirm?: CommitChatSendReceipt;
  };
}
interface AcceptedOperation { key: string; signatureHash: string; source?: BotGroupOutboxEditSource }
const acceptedOperation = (row: BotGroupOutboxStoredEntry): AcceptedOperation => ({
  key: rowKey(row), signatureHash: hash(row.businessSignature ?? ''), source: row.enqueueSource,
});
interface Account {
  ownerId: string; root: string; revision: number; loaded: boolean;
  holdGeneration: number | undefined;
  rows: Map<string, BotGroupOutboxStoredEntry>; claims: Map<string, Claim>;
  high: Map<string, number>; blocked: Set<string>; migrationFailed: Set<string>; protected: Set<string>;
  operations: Map<string, AcceptedOperation>; intents: Map<string, PendingIntent>;
  tombstones: Map<string, BotGroupOutboxStoredEntry>;
  inFlight: Map<string, number>; settlements: Map<string, Settlement>;
  journalReceipts: Map<string, string>;
}
const liveAccounts = new Set<WeakRef<Account>>();

function attachmentLists(row: BotGroupOutboxStoredEntry) {
  return [row.files, row.prepared, row.attachments, row.input.attachments];
}

export function* activeGroupOutboxLinks(root: string) {
  for (const ref of liveAccounts) {
    const account = ref.deref();
    if (!account) liveAccounts.delete(ref);
    else if (account.root === root) {
      for (const row of account.rows.values()) yield* groupAttachmentLinks(...attachmentLists(row));
    }
  }
}

export function* storedGroupOutboxLinks(filename: string, value: unknown) {
  if (value === null) return;
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success || filename !== hash(keyOf(parsed.data.input.groupId, parsed.data.input.clientId)) + '.json') {
    throw new Error('Invalid group outbox record');
  }
  yield* groupAttachmentLinks(...attachmentLists(parsed.data));
}

export interface StorageDependencies {
  currentOwner: () => BotGroupOutboxOwner;
  boundaryPending: () => boolean;
  holdGeneration?: () => number;
  assertWritable?: () => void;
  ownerRoot: () => string;
  retain: (entry: BotGroupOutboxStoredEntry, check: () => void) => Promise<() => Promise<void>>;
  release: (groupId: string, clientId: string) => void | Promise<void>;
  releaseReplaced?: (replacement: BotGroupOutboxStoredEntry) => Promise<void>;
  readReceipt?: (input: BotGroupOutboxStoredEntry['input'], assertCurrent: () => void) => string | undefined;
  publish?: (event: BotGroupOutboxChanged) => void;
  legacyPolicy?: 'adopt' | 'preserve';
}

export interface BotGroupOutboxSendAuthority {
  assertCurrent(): void;
  signal: AbortSignal;
  acknowledge(messageId: string, confirm: CommitChatSendReceipt): void;
}

export function createBotGroupOutboxStorage(deps: StorageDependencies) {
  const instanceId = randomUUID();
  const accounts = new Map<string, Account>();
  const enabled = new WeakSet<Sender>();
  const watching = new WeakSet<Sender>();
  const preserveLegacy = deps.legacyPolicy === 'preserve';
  const requiresSubmit = (row: BotGroupOutboxStoredEntry) => preserveLegacy && !isExplicitBotGroupOutboxSubmission(row);
  const awaitingReceipt = (row: BotGroupOutboxStoredEntry) => row.deliveryPending === true
    && row.status !== 'sent' && !row.editHold && !requiresSubmit(row);
  const waitsForSend = (row: BotGroupOutboxStoredEntry) =>
    isBotGroupOutboxSendPending(row) && (!preserveLegacy || row.status === 'sending') && !requiresSubmit(row)
    && !awaitingReceipt(row);
  let chain = Promise.resolve<unknown>(undefined);
  let lastOwner: BotGroupOutboxOwner | undefined;
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = chain.then(operation);
    chain = pending.catch(() => undefined);
    return pending;
  };
  const check = (owner: BotGroupOutboxOwner) => {
    const now = deps.currentOwner();
    if (deps.boundaryPending() || !owner.dataOwnerId || now.dataOwnerId !== owner.dataOwnerId || now.generation !== owner.generation) {
      if (preserveLegacy) throwIpcError('OWNER_CHANGED', 'The outbox account changed');
      fail('OWNER_CHANGED');
    }
  };
  const captureWrite = (owner: BotGroupOutboxOwner, signal?: AbortSignal) => {
    const generation = deps.holdGeneration?.();
    return () => {
      check(owner);
      signal?.throwIfAborted();
      deps.assertWritable?.();
      if (generation !== deps.holdGeneration?.()) throwIpcError('PRECONDITION_FAILED', 'OUTBOX_HOLD_CHANGED');
    };
  };
  const filename = (state: Account, key: string) => path.join(state.root, `${hash(key)}.json`);
  const publish = (state: Account) => {
    state.revision += 1;
    const owner = deps.currentOwner();
    if (!deps.boundaryPending() && owner.dataOwnerId === state.ownerId) {
      try { deps.publish?.({ owner: { ...owner }, instanceId, revision: state.revision }); } catch { }
    }
  };
  function encode(entry: BotGroupOutboxStoredEntry): string {
    const raw = JSON.stringify(entry);
    if (Buffer.byteLength(raw) > 8 * 1024 * 1024) fail('TOO_LARGE');
    return raw;
  }
  function writeRow(state: Account, entry: BotGroupOutboxStoredEntry, raw: string, assertCurrent: () => void) {
    assertCurrent();
    const key = rowKey(entry);
    mkdirSync(state.root, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filename(state, key), raw);
    state.rows.set(key, entry);
    state.journalReceipts.delete(key);
    if (entry.coordinated) state.protected.add(key);
    if (entry.enqueueOperationId) state.operations.set(entry.enqueueOperationId, acceptedOperation(entry));
    publish(state);
  }
  async function save(state: Account, entry: BotGroupOutboxStoredEntry, assertCurrent: () => void) {
    const raw = encode(entry);
    assertCurrent();
    const rollback = await deps.retain(entry, assertCurrent);
    try { writeRow(state, entry, raw, assertCurrent); }
    catch (error) { await rollback().catch(() => undefined); throw error; }
  }
  async function erase(state: Account, key: string, assertCurrent: () => void) {
    assertCurrent();
    const row = state.rows.get(key);
    if (!row) return;
    mkdirSync(state.root, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filename(state, key), 'null');
    state.rows.delete(key); state.claims.delete(key); state.intents.delete(key);
    state.journalReceipts.delete(key);
    state.tombstones.set(key, row);
    state.protected.add(key); publish(state);
    await cleanupTombstone(state, key, row.input, assertCurrent);
  }
  async function cleanupTombstone(state: Account, key: string, input: { groupId: string; clientId: string }, assertCurrent: () => void) {
    assertCurrent();
    const file = filename(state, key);
    let marker = readAtomicFileSync(file, { repair: false });
    if (marker === 'null') {
      const release = deps.release(input.groupId, input.clientId);
      if (release) await release;
      assertCurrent();
      marker = readAtomicFileSync(file, { repair: false });
      if (marker === 'null') {
        rmSync(`${file}.bak`, { force: true });
        rmSync(file, { force: true });
      }
    }
    state.tombstones.delete(key);
    return marker === null || marker === 'null';
  }
  async function cleanupReplacedRefs(state: Account, row: BotGroupOutboxStoredEntry, assertCurrent: () => void) {
    if (!row.mediaCleanupPending || !deps.releaseReplaced) return;
    assertCurrent();
    await deps.releaseReplaced(row);
    await save(state, { ...row, mediaCleanupPending: undefined }, assertCurrent);
  }
  async function finishTransfers(state: Account, assertCurrent: () => void) {
    for (const row of [...state.rows.values()]) {
      const source = row.editSource;
      if (!source || requiresSubmit(row)) continue;
      const key = keyOf(source.groupId, source.clientId);
      const old = state.rows.get(key);
      if (old && (!old.editHold || old.editHold.revision !== source.revision)) {
        state.blocked.add(queueKey(row)); continue;
      }
      state.protected.add(key); state.claims.delete(key);
      try {
        if (old) await erase(state, key, assertCurrent);
        else if (!await cleanupTombstone(state, key, source, assertCurrent)) {
          state.loaded = false;
          state.blocked.add(queueKey(row));
          publish(state);
          continue;
        }
        const cleaned = { ...row }; delete cleaned.editSource;
        await save(state, cleaned, assertCurrent);
      } catch { assertCurrent(); }
    }
  }
  function finishSettlement(state: Account, key: string): void {
    state.settlements.delete(key); state.inFlight.delete(key); state.claims.delete(key);
  }
  function observeOwner(): void {
    const current = deps.currentOwner();
    if (lastOwner && sameOwner(lastOwner, current)) return;
    for (const previous of accounts.values()) {
      if (lastOwner?.dataOwnerId !== current.dataOwnerId) { previous.claims.clear(); previous.intents.clear(); }
      if (!preserveLegacy) continue;
      let discarded = false;
      for (const [key, settlement] of previous.settlements) {
        if (settlement.confirmed && !sameOwner(settlement.confirmed.execution.owner, current)) {
          finishSettlement(previous, key);
          discarded = true;
        }
      }
      if (discarded) publish(previous);
    }
    lastOwner = { ...current };
  }
  function journalReceipt(row: BotGroupOutboxStoredEntry, assertCurrent: () => void): string | undefined {
    try { return deps.readReceipt?.(row.input, assertCurrent); }
    catch { assertCurrent(); return undefined; }
  }
  async function account(owner: BotGroupOutboxOwner, assertOwner: () => void): Promise<Account> {
    const holdGeneration = deps.holdGeneration?.();
    const assertCurrent = () => {
      assertOwner();
      if (holdGeneration !== deps.holdGeneration?.()) throwIpcError('PRECONDITION_FAILED', 'OUTBOX_HOLD_CHANGED');
    };
    assertCurrent(); observeOwner();
    let state = accounts.get(owner.dataOwnerId!);
    if (!state || state.root !== deps.ownerRoot()) {
      state = { ownerId: owner.dataOwnerId!, root: deps.ownerRoot(), revision: 0, loaded: false, holdGeneration,
        rows: new Map(), claims: new Map(), high: new Map(), blocked: new Set(), migrationFailed: new Set(), protected: new Set(),
        operations: new Map(), intents: new Map(), tombstones: new Map(), inFlight: new Map(), settlements: new Map(), journalReceipts: new Map() };
      accounts.set(owner.dataOwnerId!, state);
      for (const ref of liveAccounts) if (!ref.deref()) liveAccounts.delete(ref);
      liveAccounts.add(new WeakRef(state));
    }
    const holdChanged = state.holdGeneration !== holdGeneration;
    if (holdChanged) {
      state.loaded = false;
      state.claims.clear(); state.intents.clear();
      state.inFlight.clear(); state.settlements.clear();
    }
    if (state.loaded) return state;
    state.rows.clear(); state.high.clear(); state.blocked.clear(); state.migrationFailed.clear(); state.operations.clear();
    state.journalReceipts.clear();
    let names: string[];
    try { names = await readdir(state.root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; names = []; }
    assertCurrent();
    const files = [...new Set(names.filter(name => /^[a-f0-9]{64}\.json(?:\.bak)?$/.test(name)).map(name => name.replace(/\.bak$/, '')))].sort();
    for (let i = 0; i < files.length; i++) {
      if (i > 0 && i % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      assertCurrent();
      const raw = readAtomicFileSync(path.join(state.root, files[i]!), { repair: !preserveLegacy });
      try {
        if (!raw || Buffer.byteLength(raw) > 8 * 1024 * 1024) continue;
        const value: unknown = JSON.parse(raw);
        if (value === null) continue;
        const parsed = entrySchema.safeParse(value);
        if (!parsed.success) {
          const identity = z.object({ input: z.object({ groupId: identifier, conversationKind: z.literal('direct').optional() }) }).safeParse(value);
          if (identity.success) state.blocked.add(JSON.stringify([identity.data.input.conversationKind ?? 'group', identity.data.input.groupId]));
          continue;
        }
        const row = parsed.data as BotGroupOutboxStoredEntry;
        if (`${hash(rowKey(row))}.json` !== files[i]) continue;
        if (row.prepared !== undefined) delete row.unsubmitted;
        const normalized = requiresSubmit(row) && (!Number.isSafeInteger(row.entryRevision) || row.entryRevision! <= 0)
          ? { ...row, entryRevision: row.editHold?.revision ?? 1 } : row;
        const key = rowKey(normalized);
        state.rows.set(key, normalized);
        if (normalized.coordinated) state.protected.add(key);
        if (normalized.enqueueOperationId && !requiresSubmit(normalized)) state.operations.set(normalized.enqueueOperationId, acceptedOperation(normalized));
      } catch { }
    }
    if (!preserveLegacy) await finishTransfers(state, assertCurrent);
    const ordinals = new Map<string, Set<number>>();
    for (const row of state.rows.values()) {
      if (requiresSubmit(row)) {
        const ordinal = row.queueOrdinal;
        if (Number.isSafeInteger(ordinal) && ordinal! > 0) {
          const queue = queueKey(row);
          state.high.set(queue, Math.max(state.high.get(queue) ?? 0, ordinal!));
        }
        continue;
      }
      if (awaitingReceipt(row)) {
        const receipt = journalReceipt(row, assertCurrent);
        if (receipt) state.journalReceipts.set(rowKey(row), receipt);
      }
      const queue = queueKey(row);
      if (row.coordinated && (!Number.isSafeInteger(row.entryRevision) || row.entryRevision! <= 0)) state.blocked.add(queue);
      if (row.queueOrdinal === undefined) continue;
      const ordinal = row.queueOrdinal;
      const seen = ordinals.get(queue) ?? new Set<number>(); ordinals.set(queue, seen);
      if (!Number.isSafeInteger(ordinal) || ordinal <= 0 || seen.has(ordinal)) state.blocked.add(queue);
      else { seen.add(ordinal); state.high.set(queue, Math.max(state.high.get(queue) ?? 0, ordinal)); }
    }
    if (!preserveLegacy) {
      const legacy = [...state.rows.values()].filter(row => row.queueOrdinal === undefined)
        .sort((a, b) => a.createdAt - b.createdAt || hash(rowKey(a)).localeCompare(hash(rowKey(b))));
      for (const row of legacy) {
        const queue = queueKey(row);
        if (state.blocked.has(queue) || state.migrationFailed.has(queue)) continue;
        const ordinal = (state.high.get(queue) ?? 0) + 1;
        if (!Number.isSafeInteger(ordinal)) { state.blocked.add(queue); continue; }
        try { await save(state, { ...row, queueOrdinal: ordinal }, assertCurrent); state.high.set(queue, ordinal); }
        catch { assertCurrent(); state.migrationFailed.add(queue); }
      }
    }
    assertCurrent();
    state.holdGeneration = holdGeneration;
    state.loaded = true;
    if (holdChanged) publish(state);
    return state;
  }
  const sourceConsumed = (state: Account, key: string) => [...state.rows.values()].some(row => row.editSource && keyOf(row.editSource.groupId, row.editSource.clientId) === key);
  const sent = (row: BotGroupOutboxStoredEntry, messageId: string): BotGroupOutboxStoredEntry => ({
    ...row, status: 'sent', messageId, baseline: undefined, retryAt: undefined, errorKey: undefined,
    postRateLimited: undefined, deliveryPending: undefined,
  });
  function confirmedReceipt(state: Account, row: BotGroupOutboxStoredEntry) {
    const settlement = state.settlements.get(rowKey(row));
    if (!settlement?.confirmed || !settlement.result.ok) return;
    const { pending, confirm } = settlement.confirmed;
    if (pending === row || canonical(pending) === canonical(row)) {
      return { messageId: settlement.result.messageId, confirm };
    }
  }
  function project(state: Account, row: BotGroupOutboxStoredEntry): BotGroupOutboxStoredEntry {
    if (!awaitingReceipt(row)) return row;
    const key = rowKey(row);
    const receipt = confirmedReceipt(state, row)?.messageId ?? state.journalReceipts.get(key);
    if (receipt) return sent(row, receipt);
    return state.inFlight.has(key) ? row
      : { ...row, status: 'failed', retryable: true, errorKey: BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED };
  }
  const visible = (state: Account) => [...state.rows.values()].filter(row => !sourceConsumed(state, rowKey(row)))
    .sort((a, b) => (a.queueOrdinal ?? 0) - (b.queueOrdinal ?? 0)).map(row => clone(project(state, row)));
  function result(state: Account, owner: BotGroupOutboxOwner, row?: BotGroupOutboxStoredEntry, execution?: BotGroupOutboxExecution): BotGroupOutboxCommandResult {
    return { ok: true, owner: { ...owner }, instanceId, revision: state.revision, entries: visible(state),
      ...(deps.legacyPolicy === 'preserve' ? { legacyNeedsExplicitSubmit: true } : {}),
      removed: [...state.protected].filter(key => !state.rows.has(key) || sourceConsumed(state, key))
        .map(key => { const [groupId, clientId] = JSON.parse(key) as [string, string]; return { groupId, clientId }; }),
      ...(row ? { entry: clone(row) } : {}), ...(execution ? { execution: clone(execution) } : {}) };
  }
  function releaseSender(sender: Sender) {
    for (const state of accounts.values()) {
      let changed = false;
      for (const [key, claim] of state.claims) if (claim.sender === sender && !state.inFlight.has(key)) {
        state.claims.delete(key); changed = true;
      }
      if (changed) publish(state);
    }
  }
  function watch(sender: Sender) {
    if (watching.has(sender)) return;
    watching.add(sender);
    const release = () => releaseSender(sender);
    const navigate = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => { if (mainFrame) release(); };
    onWebContentsEvent(sender, 'destroyed', release);
    onWebContentsEvent(sender, 'render-process-gone', release);
    onWebContentsEvent(sender, 'did-navigate', release);
    onWebContentsEvent(sender, 'did-start-navigation', navigate);
  }
  function validate(state: Account, sender: Sender, execution: BotGroupOutboxExecution) {
    const key = keyOf(execution.groupId, execution.clientId);
    const row = state.rows.get(key); const claim = state.claims.get(key);
    if ((row && requiresSubmit(row)) || sender.isDestroyed() || execution.instanceId !== instanceId || execution.owner.dataOwnerId !== state.ownerId
      || !claim || claim.sender !== sender || claim.token !== execution.claimToken
      || claim.revision !== execution.entryRevision || row?.entryRevision !== execution.entryRevision
      || canonical(claim.owner) !== canonical(execution.owner) || row.editHold || state.intents.has(key) || sourceConsumed(state, key)) fail('STALE_EXECUTION');
    return row;
  }
  const executionOf = (row: BotGroupOutboxStoredEntry, claim: Claim): BotGroupOutboxExecution => ({
    owner: { ...claim.owner }, instanceId, groupId: row.input.groupId, clientId: row.input.clientId,
    entryRevision: row.entryRevision!, claimToken: claim.token,
  });
  const rowAt = (state: Account, id: { groupId: string; clientId: string; entryRevision: number }) => {
    const key = keyOf(id.groupId, id.clientId); const row = state.rows.get(key);
    if (!row || row.entryRevision !== id.entryRevision || sourceConsumed(state, key)) fail('STALE_ENTRY');
    return row;
  };
  function recoverConfirmed(state: Account, assertCurrent: () => void): void {
    for (const [key, pending] of state.rows) {
      if (!awaitingReceipt(pending)) continue;
      const confirmed = confirmedReceipt(state, pending);
      if (state.inFlight.has(key) && !confirmed) continue;
      const receipt = confirmed?.messageId ?? journalReceipt(pending, assertCurrent);
      if (!receipt) continue;
      try {
        assertCurrent();
        const raw = readAtomicFileSync(filename(state, key), { repair: false });
        if (raw === null || canonical(JSON.parse(raw)) !== canonical(pending)) {
          state.settlements.delete(key);
          state.loaded = false;
          publish(state);
          fail('STALE_ENTRY');
        }
        const next = sent(pending, receipt);
        const contents = encode(next);
        if (confirmed?.confirm && !confirmed.confirm(receipt, assertCurrent)) {
          finishSettlement(state, key);
          publish(state);
          continue;
        }
        writeRow(state, next, contents, assertCurrent);
        state.settlements.delete(key);
      } finally {
        state.inFlight.delete(key);
        state.claims.delete(key);
      }
    }
  }
  async function recoverReceipts(): Promise<void> {
    const owner = { ...deps.currentOwner() };
    const assertCurrent = captureWrite(owner);
    return serial(async () => {
      const state = await account(owner, assertCurrent);
      recoverConfirmed(state, assertCurrent);
    });
  }
  async function flush(state: Account, assertCurrent: () => void) {
    recoverConfirmed(state, assertCurrent);
    for (const queue of [...state.migrationFailed]) {
      const missing = [...state.rows.values()].filter(row => queueKey(row) === queue && row.queueOrdinal === undefined)
        .sort((a, b) => a.createdAt - b.createdAt || hash(rowKey(a)).localeCompare(hash(rowKey(b))));
      let complete = true;
      for (const row of missing) {
        const ordinal = (state.high.get(queue) ?? 0) + 1;
        if (!Number.isSafeInteger(ordinal)) { state.blocked.add(queue); complete = false; break; }
        try { await save(state, { ...row, queueOrdinal: ordinal }, assertCurrent); state.high.set(queue, ordinal); }
        catch { assertCurrent(); complete = false; break; }
      }
      if (complete) state.migrationFailed.delete(queue);
    }
    for (const [key, row] of [...state.tombstones]) {
      try { await cleanupTombstone(state, key, row.input, assertCurrent); } catch { assertCurrent(); }
    }
    for (const [key, row] of state.rows) {
      if (state.inFlight.has(key)) continue;
      try { await cleanupReplacedRefs(state, row, assertCurrent); } catch { assertCurrent(); }
    }
    await finishTransfers(state, assertCurrent);
    for (const [key, intent] of [...state.intents]) {
      const row = state.rows.get(key);
      if (!row || row.entryRevision !== intent.revision) { state.intents.delete(key); continue; }
      try {
        if (intent.action === 'remove') await erase(state, key, assertCurrent);
        else {
          await save(state, { ...row, status: 'failed', retryable: false, entryRevision: intent.revision + 1,
            editHold: { operationId: intent.operationId!, revision: intent.revision + 1 } }, assertCurrent);
          state.claims.delete(key); state.intents.delete(key);
        }
      } catch { assertCurrent(); }
    }
    for (const [key, settlement] of [...state.settlements]) {
      const row = state.rows.get(key);
      if (!row || row.entryRevision !== settlement.entryRevision) continue;
      const { result } = settlement;
      if (preserveLegacy && result.ok) continue;
      let settled: BotGroupOutboxStoredEntry;
      const rateLimitRetryAt = result.ok || result.errorCode === 'AUTH_REQUIRED' || result.errorCode === 'SLOWMODE_LIMITED' ? undefined : result.retryAt;
      if (result.ok) {
        settled = { ...row, status: 'sent', messageId: result.messageId, baseline: undefined, retryAt: undefined, postRateLimited: undefined };
      } else if (rateLimitRetryAt !== undefined && (row.retryAt === undefined || result.postRateLimited && !row.postRateLimited)) {
        settled = { ...row, status: 'sending', retryAt: rateLimitRetryAt, postRateLimited: result.postRateLimited,
          baseline: undefined, errorKey: undefined };
      } else {
        settled = { ...row, status: 'failed', retryable: !permanent.has(result.errorCode),
          retryAt: rateLimitRetryAt,
          postRateLimited: rateLimitRetryAt !== undefined ? (result.postRateLimited ?? row.postRateLimited) : undefined,
          quote: result.errorCode === 'QUOTE_UNAVAILABLE' ? null : row.quote,
          errorKey: settlement.resultUnknown ? BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED
            : result.errorCode === 'INVALID_PARAMS' && (row.prepared as unknown[] | undefined)?.length
            ? 'bots.groupChat.composer.attachmentsFailed'
            : botGroupErrorVariant(result.errorCode)
              ? `bots.groupChat.errors.${botGroupErrorVariant(result.errorCode)}` : BOT_GROUP_OUTBOX_SEND_FAILED,
          baseline: undefined };
      }
      try {
        await save(state, { ...settled, deliveryPending: undefined,
          unsubmitted: rateLimitRetryAt !== undefined ? settlement.unsubmitted : undefined }, assertCurrent);
        finishSettlement(state, key);
      } catch { assertCurrent(); }
    }
  }
  async function command(sender: Sender, input: unknown, signal?: AbortSignal): Promise<BotGroupOutboxCommandResult> {
    const request = parse(commandSchema, input) as BotGroupOutboxCommandRequest;
    const owner = request.owner;
    const readOnly = preserveLegacy && request.action === 'snapshot';
    const assertWrite = captureWrite(owner, signal);
    const assertCurrent = () => {
      if (readOnly) { check(owner); signal?.throwIfAborted(); }
      else assertWrite();
      if (sender.isDestroyed()) fail('WINDOW_GONE');
    };
    const release = request.action === 'enqueue' || request.action === 'prepared'
      ? retainGroupPublication(owner.dataOwnerId!, request.action === 'enqueue'
        ? attachmentLists(request.entry) : [request.prepared, request.attachments])
      : undefined;
    return serial<BotGroupOutboxCommandResult>(async () => {
      assertCurrent();
      if (!readOnly) { enabled.add(sender); watch(sender); }
      const state = await account(owner, assertCurrent);
      if (!readOnly && (!preserveLegacy || request.action !== 'release')) await flush(state, assertCurrent);
      assertCurrent();
      if (!preserveLegacy) for (const row of [...state.rows.values()]) {
        if (row.coordinated) continue;
        const queue = queueKey(row);
        if (state.blocked.has(queue) || state.migrationFailed.has(queue)) continue;
        const ordinal = row.queueOrdinal ?? (state.high.get(queue) ?? 0) + 1;
        if (!Number.isSafeInteger(ordinal) || ordinal <= 0) { state.blocked.add(queue); continue; }
        await save(state, { ...row, coordinated: true, entryRevision: row.editHold?.revision ?? 1, queueOrdinal: ordinal }, assertCurrent);
        state.high.set(queue, Math.max(state.high.get(queue) ?? 0, ordinal));
      }
      if (request.action === 'snapshot') {
        if (request.known?.instanceId === instanceId && request.known.revision === state.revision) {
          return { ok: true, owner: { ...owner }, instanceId, revision: state.revision, entries: [], unchanged: true };
        }
        return result(state, owner);
      }
      if (request.action === 'release') { releaseSender(sender); return result(state, owner); }
      if (request.action === 'enqueue') {
        const original = parse(entrySchema, request.entry) as BotGroupOutboxStoredEntry;
        if (original.input.attachments !== undefined) fail('INVALID_ORIGINAL_INPUT');
        const key = rowKey(original); const businessSignature = signature(original);
        const previous = state.operations.get(request.enqueueOperationId);
        if (previous) {
          if (previous.key !== key || previous.signatureHash !== hash(businessSignature)
            || canonical(previous.source) !== canonical(request.editSource)) fail('OPERATION_CONFLICT');
          return { ...result(state, owner, state.rows.get(key)), accepted: true };
        }
        let source: BotGroupOutboxStoredEntry | undefined;
        if (request.editSource) {
          const sourceKey = keyOf(request.editSource.groupId, request.editSource.clientId);
          source = state.rows.get(sourceKey);
          if (!source?.editHold || source.editHold.revision !== request.editSource.revision
            || sourceConsumed(state, sourceKey) || state.intents.has(sourceKey)) fail('SOURCE_CONSUMED');
          if (source.input.groupId !== original.input.groupId || queueKey(source) !== queueKey(original)) fail('SOURCE_CONFLICT');
          if (source.editSource) fail('TRANSFER_PENDING');
          if ((key === sourceKey) !== (signature(source) === businessSignature)) fail('CLIENT_ID_CONFLICT');
        }
        const existing = state.rows.get(key);
        const legacyResubmit = existing && requiresSubmit(existing) && !source;
        if (legacyResubmit && (existing.editHold || existing.status === 'sent' || state.intents.has(key)
          || signature(existing) !== businessSignature)) fail('STALE_ENTRY');
        if (state.rows.has(key) && !legacyResubmit && (!source || rowKey(source) !== key)) fail('ENTRY_EXISTS');
        if (state.protected.has(key) && !source && !legacyResubmit) fail('RETIRED_ENTRY');
        const queue = queueKey(original);
        if (state.blocked.has(queue) || state.migrationFailed.has(queue)) fail('QUEUE_INVALID');
        const ordinal = (state.high.get(queue) ?? 0) + 1;
        if (!Number.isSafeInteger(ordinal)) fail('QUEUE_INVALID');
        state.high.set(queue, ordinal);
        const row: BotGroupOutboxStoredEntry = { ...original, coordinated: true, entryRevision: (source?.entryRevision ?? existing?.entryRevision ?? 0) + 1,
          queueOrdinal: ordinal, status: 'sending', retryable: true, enqueueOperationId: request.enqueueOperationId,
          retryAt: source && rowKey(source) === key ? source.retryAt : undefined,
          postRateLimited: source && rowKey(source) === key ? source.postRateLimited : undefined,
          mediaCleanupPending: deps.releaseReplaced && (legacyResubmit || source && rowKey(source) === key) ? true : undefined,
          businessSignature, enqueueSource: request.editSource, editSource: source && rowKey(source) !== key ? request.editSource : undefined };
        const prior = source && rowKey(source) === key ? source : existing;
        row.unsubmitted = prior ? prior.unsubmitted : true;
        for (const field of ['editHold', 'prepared', 'messageId', 'errorKey', 'receiptTick', 'baseline', 'deliveryPending']) delete row[field];
        await save(state, row, assertCurrent);
        state.claims.delete(key);
        if (source) state.claims.delete(rowKey(source));
        try { await cleanupReplacedRefs(state, row, assertCurrent); } catch { }
        if (row.editSource) await finishTransfers(state, assertCurrent);
        return { ...result(state, owner, state.rows.get(key)), accepted: true };
      }
      if (request.action === 'claim') {
        const key = keyOf(request.groupId, request.clientId); let row = state.rows.get(key);
        if (request.entryRevision !== undefined && request.entryRevision !== row?.entryRevision) fail('STALE_ENTRY');
        if (row && requiresSubmit(row)) throwIpcError('PRECONDITION_FAILED', 'OUTBOX_LEGACY_EXPLICIT_SUBMIT');
        if (!row || row.editHold || !waitsForSend(row) || row.retryable === false || retryBlocked(row) || state.intents.has(key)
          || state.inFlight.has(key) || sourceConsumed(state, key)) fail('NOT_CLAIMABLE');
        if (state.blocked.has(queueKey(row)) || state.migrationFailed.has(queueKey(row))) fail('QUEUE_INVALID');
        let claim = state.claims.get(key);
        if (claim && claim.sender !== sender) fail('ALREADY_CLAIMED');
        if (!row.coordinated) {
          row = { ...row, coordinated: true, entryRevision: 1 };
          await save(state, row, assertCurrent);
        }
        if (!claim) {
          claim = { sender, token: randomUUID(), revision: row.entryRevision!, owner: { ...owner } };
          state.claims.set(key, claim); publish(state);
        } else claim.owner = { ...owner };
        return result(state, owner, row, executionOf(row, claim));
      }
      if (request.action === 'prepared' || request.action === 'fail') {
        const row = validate(state, sender, request.execution); const key = rowKey(row);
        if (state.inFlight.has(key) || row.status === 'sent') fail('BUSY');
        if (request.action === 'prepared') {
          if (row.prepared && canonical(row.prepared) !== canonical(request.prepared)) fail('PREPARED_CONFLICT');
          await save(state, { ...row, prepared: clone(request.prepared), attachments: clone(request.attachments) }, assertCurrent);
        } else {
          const expiredEditCooldown = request.retryable && row.postRateLimited && row.retryAt !== undefined
            && row.retryAt <= Date.now() && row.prepared === undefined && (row.files as unknown[]).length > 0
            && row.enqueueSource?.groupId === row.input.groupId && row.enqueueSource.clientId === row.input.clientId;
          await save(state, { ...row, status: 'failed', errorKey: request.errorKey, retryable: request.retryable,
            ...(expiredEditCooldown ? { retryAt: undefined, postRateLimited: undefined } : {}) }, assertCurrent);
          if (preserveLegacy) state.claims.delete(key);
        }
        return result(state, owner, state.rows.get(key), request.execution);
      }
      const existing = state.rows.get(keyOf(request.groupId, request.clientId));
      if (request.action === 'remove' && state.protected.has(keyOf(request.groupId, request.clientId)) && !existing) return result(state, owner);
      if (request.action === 'edit' && existing?.editHold?.operationId === request.operationId
        && (request.entryRevision === existing.editHold.revision || request.entryRevision + 1 === existing.editHold.revision)) {
        return result(state, owner, existing);
      }
      const row = rowAt(state, request); const key = rowKey(row);
      if (request.action === 'retry') {
        if (requiresSubmit(row)) throwIpcError('PRECONDITION_FAILED', 'OUTBOX_LEGACY_EXPLICIT_SUBMIT');
        if (project(state, row).status !== 'failed' || row.retryable === false || row.editHold || state.intents.has(key)) fail('NOT_RETRYABLE');
        await save(state, { ...row, entryRevision: request.entryRevision + 1,
          status: 'sending', errorKey: undefined, deliveryPending: undefined }, assertCurrent);
        state.claims.delete(key);
        return result(state, owner, state.rows.get(key));
      }
      if (request.action === 'edit' && row.editHold) {
        if (row.editHold.operationId !== request.operationId) fail('EDIT_CONFLICT');
        return result(state, owner, row);
      }
      if (row.editSource) fail('TRANSFER_PENDING');
      if (state.inFlight.has(key) || row.status === 'sent' && request.action === 'edit') fail('BUSY');
      state.intents.set(key, { action: request.action, revision: row.entryRevision!,
        ...(request.action === 'edit' ? { operationId: request.operationId } : {}) });
      state.claims.delete(key);
      try {
        if (request.action === 'remove') await erase(state, key, assertCurrent);
        else {
          await save(state, { ...row, status: 'failed', retryable: false, entryRevision: row.entryRevision! + 1,
            editHold: { operationId: request.operationId, revision: row.entryRevision! + 1 } }, assertCurrent);
          state.intents.delete(key);
        }
      } catch (error) {
        if (preserveLegacy) {
          try { assertCurrent(); } catch { state.intents.delete(key); }
        }
        throw error;
      }
      return result(state, owner, state.rows.get(key));
    }).finally(release).catch(storageFailure);
  }
  async function send(sender: Sender, input: unknown, executionInput: unknown,
    service: ((input: BotGroupSendInput) => Promise<BotGroupSendResult>)
      | { send(input: BotGroupSendInput, authority: BotGroupOutboxSendAuthority): Promise<BotGroupSendResult> },
    signal = new AbortController().signal, deliverySignal = signal): Promise<BotGroupSendResult> {
    const owner = { ...deps.currentOwner() };
    const assertAdmissionWrite = captureWrite(owner, signal);
    const assertDeliveryWrite = captureWrite(owner, deliverySignal);
    const assertAdmission = () => {
      assertAdmissionWrite();
      if (preserveLegacy && sender.isDestroyed()) fail('WINDOW_GONE');
    };
    const assertCurrent = deliverySignal === signal ? assertAdmission : assertDeliveryWrite;
    const admitted = await serial(async () => {
      const state = await account(owner, assertAdmission);
      if (executionInput === undefined || executionInput === null) {
        const id = z.object(identitySchema).safeParse(input);
        if (enabled.has(sender) || id.success && state.protected.has(keyOf(id.data.groupId, id.data.clientId))) fail('EXECUTION_REQUIRED');
        return { legacy: true as const, owner: { ...owner } };
      }
      const execution = parse(executionSchema, executionInput) as BotGroupOutboxExecution;
      if (execution.owner.generation !== owner.generation) fail('OWNER_CHANGED');
      await flush(state, assertAdmission);
      const row = validate(state, sender, execution); const key = rowKey(row); const queue = queueKey(row);
      if (state.blocked.has(queue) || state.migrationFailed.has(queue)) fail('QUEUE_INVALID');
      if (state.inFlight.has(key) || !waitsForSend(row) || row.retryable === false || retryBlocked(row)) fail('BUSY');
      const head = [...state.rows.values()].filter(candidate => queueKey(candidate) === queue && waitsForSend(candidate)
        && !candidate.editHold && !sourceConsumed(state, rowKey(candidate)))
        .sort((a, b) => a.queueOrdinal! - b.queueOrdinal!)[0];
      if (head !== row || [...state.inFlight.keys()].some(id => {
        const other = state.rows.get(id); return other && queueKey(other) === queue;
      })) fail('WAITING_FOR_HEAD');
      const files = (row.prepared ?? []) as Array<Record<string, unknown>>;
      if ((row.files as unknown[]).length && !row.prepared) fail('NOT_PREPARED');
      const attachments = files.map(file => ({ ...Object.fromEntries(['id', 'name', 'path', 'ext', 'size', 'category', 'mimeType']
        .filter(field => file[field] !== undefined).map(field => [field, file[field]])),
        ...(file.url ? { url: file.url } : {}),
        ...(file.originalName ?? file.name ? { originalName: file.originalName ?? file.name } : {}),
        ...(file.annotated || file.baseAnnotated ? { annotated: true } : {}) }));
      const savedInput = { ...row.input, ...(attachments.length ? { attachments } : {}) } as unknown as BotGroupSendInput;
      if (canonical(input) !== canonical(savedInput)) fail('INPUT_CONFLICT');
      const pending = { ...row, status: 'sending' as const, deliveryPending: preserveLegacy ? true as const : undefined,
        unsubmitted: undefined };
      await save(state, pending, assertAdmission);
      state.inFlight.set(key, row.entryRevision!);
      return { legacy: false as const, state, key, revision: row.entryRevision!, savedInput, execution, pending,
        unsubmitted: row.unsubmitted,
        holdGeneration: state.holdGeneration };
    }).catch(storageFailure);
    let acknowledged: { messageId: string; confirm: CommitChatSendReceipt } | undefined;
    const authority: BotGroupOutboxSendAuthority = {
      assertCurrent, signal: deliverySignal,
      acknowledge(messageId, confirm) {
        acknowledged = { messageId, confirm };
        try { confirm(messageId, assertCurrent); } catch { }
      },
    };
    const deliver = (saved: BotGroupSendInput) => typeof service === 'function' ? service(saved) : service.send(saved, authority);
    if (admitted.legacy) { assertAdmission(); return deliver(input as BotGroupSendInput); }
    let outcome: BotGroupSendResult;
    let failure: { error: unknown } | undefined;
    let resultUnknown = false;
    try {
      assertCurrent();
      outcome = await deliver(admitted.savedInput);
    }
    catch (error) {
      if (preserveLegacy && (isIpcError(error) || deliverySignal.aborted)) failure = { error };
      resultUnknown = isIpcError(error) && error.code === 'RESULT_UNKNOWN';
      outcome = { ok: false, errorCode: 'INTERNAL', message: 'Send result unavailable' };
    }
    if (acknowledged) {
      outcome = { ok: true, messageId: acknowledged.messageId };
      failure = undefined;
    }
    await serial(async () => {
      const { state, key, revision, execution, pending, unsubmitted, holdGeneration } = admitted;
      if (holdGeneration !== deps.holdGeneration?.()) return;
      const current = deps.currentOwner();
      observeOwner();
      if (preserveLegacy && !sameOwner(execution.owner, current)) { finishSettlement(state, key); return; }
      const confirmed = preserveLegacy && outcome.ok ? { execution, pending, confirm: acknowledged?.confirm } : undefined;
      state.settlements.set(key, { entryRevision: revision, result: outcome, resultUnknown, unsubmitted, confirmed });
      if (!deps.boundaryPending() && current.dataOwnerId === state.ownerId) {
        const assertSettlement = captureWrite(current);
        try { await flush(state, assertSettlement); } catch { }
      }
      if (confirmed) {
        if (state.settlements.has(key)) publish(state);
        else if (state.rows.get(key) === pending) throwIpcError('RESULT_UNKNOWN', 'OUTBOX_RECEIPT_UNCONFIRMED');
      }
    }).catch(storageFailure);
    if (failure) throw failure.error;
    return outcome;
  }
  async function access(input: unknown, signal?: AbortSignal): Promise<BotGroupOutboxStoredEntry[]> {
    const request = parse(legacySchema, input);
    const assertCurrent = preserveLegacy && request.action === 'list'
      ? () => { check(request.owner); signal?.throwIfAborted(); }
      : captureWrite(request.owner, signal);
    const release = request.action === 'put' ? retainGroupPublication(request.owner.dataOwnerId!, attachmentLists(request.entry)) : undefined;
    return serial(async () => {
      const state = await account(request.owner, assertCurrent);
      assertCurrent();
      if (request.action === 'list') return visible(state);
      const id = request.action === 'put' ? request.entry.input : request;
      const key = keyOf(id.groupId, id.clientId);
      if (state.protected.has(key)) fail('EXECUTION_REQUIRED');
      if (request.action === 'put') {
        const row = { ...request.entry } as BotGroupOutboxStoredEntry;
        for (const field of ['coordinated', 'entryRevision', 'queueOrdinal', 'editHold', 'editSource', 'enqueueSource', 'enqueueOperationId', 'businessSignature', 'retryAt', 'postRateLimited', 'mediaCleanupPending', 'deliveryPending', 'unsubmitted']) delete row[field];
        await save(state, row, assertCurrent);
      } else await erase(state, key, assertCurrent);
      return [];
    }).finally(release).catch(storageFailure);
  }
  return { command, send, access, recoverReceipts, releaseSender, observeOwner, instanceId };
}


export interface BotGroupOutboxMediaPorts {
  hasRef(args: { hash: string; refKind: string; refId: string }): Promise<boolean>;
  pinBlob(hash: string): Promise<unknown>;
  addRef(args: { hash: string; refKind: string; refId: string; originKind: string }): Promise<string>;
  removeRefById(id: string): Promise<unknown>;
  parseBlobUrl?(url: string): { hash: string; ext: string } | null;
}

export async function retainBotGroupOutboxMedia(
  entry: BotGroupOutboxStoredEntry,
  check: () => void,
  ports: BotGroupOutboxMediaPorts,
): Promise<() => Promise<void>> {
  const refId = `outbox:${hash(rowKey(entry))}`;
  const added: string[] = [];
  const rollback = async () => {
    await Promise.all(added.map(id => ports.removeRefById(id).catch(() => undefined)));
  };
  try {
    const files = [...entry.files as Array<{ url?: string; annotationSourceUrl?: string }>,
      ...(entry.prepared as Array<{ url?: string; annotationSourceUrl?: string }> | undefined ?? [])];
    for (const url of new Set(files.flatMap(file => [file.url, file.annotationSourceUrl]))) {
      const blob = url && ports.parseBlobUrl?.(url);
      if (!blob) continue;
      const blobHash = blob.hash;
      check();
      const retained = await ports.hasRef({ hash: blobHash, refKind: 'bot-group-attachment', refId });
      check();
      if (!retained) {
        await ports.pinBlob(blobHash); check();
        added.push(await ports.addRef({ hash: blobHash, refKind: 'bot-group-attachment', refId, originKind: 'user' }));
      }
    }
    check();
    return rollback;
  } catch (error) {
    await rollback();
    throw error;
  }
}
