import { and, asc, eq, isNull } from 'drizzle-orm';
import { messages } from '../localDb/schema.js';
import { messageToCamel } from '../localDb/mapper.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NavigateSessionTreeResult, SessionTreeSnapshot } from '@cindy/maker-core';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration } from '../ownerContext.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertSessionTreeOwner, navigateAndRehydrateSessionTree } from './sessionTreeNavigation.js';
import { assertSessionNotRestarting, isSendToSessionLockHeldByCurrentCall, withSendToSessionLock } from './sendToSessionLock.js';

export type HistoryCheck = () => void;
type Options = { summarize: boolean; customInstructions?: string };
export type HistoryRuntime<L> = {
  current(id: string): L | undefined;
  prepare(id: string, action: 'rewind' | 'pi-history', beforeResume: HistoryCheck): Promise<L | null>;
  release(id: string, original: L, check: HistoryCheck): Promise<void>;
};
export interface SessionTreePorts<L> {
  runtime: HistoryRuntime<L>;
  supportsTree(live: L): boolean;
  tree(live: L, beforeSend: HistoryCheck): Promise<SessionTreeSnapshot>;
  navigation?: {
    readonly finalDispatchGuard: true;
    admitsCommitFor(owner: CurrentDbClientSnapshot): boolean;
    send(live: L, entry: string, options: Options, beforeSend: HistoryCheck): Promise<NavigateSessionTreeResult>;
    clearTaskCaches(id: string): void;
    deleted(value: { sessionId: string; clientId: string; clientIds: string[] }): void;
    row(id: string, value: ReturnType<typeof messageToCamel>): void;
    patched(id: string, value: { clearedAt: null; contextTokens: number; contextWindow: number; updatedAt: string; _count: { messages: number } }): void;
  };
  assertSource(): void;
  assertWriter(committed?: boolean): void;
}

function requiredId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.length) throwIpcError('INVALID_PARAMS', label + ' required');
  return value;
}

function parseOptions(value: unknown): Options {
  if (value == null) return { summarize: false };
  if (typeof value !== 'object' || Array.isArray(value)) throwIpcError('INVALID_PARAMS', 'options must be an object');
  const { summarize, customInstructions } = value as Record<string, unknown>;
  if (summarize !== undefined && typeof summarize !== 'boolean') throwIpcError('INVALID_PARAMS', 'summarize must be boolean');
  if (customInstructions !== undefined && typeof customInstructions !== 'string') throwIpcError('INVALID_PARAMS', 'customInstructions must be string');
  return { summarize: summarize === true, ...(customInstructions !== undefined ? { customInstructions } : {}) };
}

export function captureHistoryAction<L>(ports: SessionTreePorts<L>, value: unknown, anchor?: string) {
  ports.assertSource();
  ports.assertWriter();
  const id = requiredId(value, 'sessionId');
  const owner = getCurrentDbClientSnapshot();
  assertSessionTreeOwner(owner);
  const generation = ownerGeneration();
  const checkOwner = (committed = false) => {
    ports.assertSource();
    ports.assertWriter(committed);
    assertSessionTreeOwner(owner);
    if (isOwnerBoundaryPending() || ownerGeneration() !== generation || activeDataOwnerId() !== owner.userId)
      throwIpcError('PERMISSION_DENIED', 'Task history account changed');
    assertSessionNotRestarting(id);
  };
  checkOwner();
  function read(clientId = anchor) {
    const state = owner!.client.withMemberDatabase?.(db => db.prepare(
      'SELECT s.cleared_at AS boundary, m.id AS message, m.created_at AS created FROM sessions s LEFT JOIN messages m ' +
      "ON m.session_id=s.id AND m.client_id=? AND m.role='user' AND m.rewind_at IS NULL AND (s.cleared_at IS NULL OR m.created_at>s.cleared_at) WHERE s.id=?",
    ).get(clientId ?? null, id) as { boundary: number | null; message: string | null; created: number | null } | undefined);
    if (!state || (clientId !== undefined && !state.message)) throwIpcError('PRECONDITION_FAILED', 'Task history target unavailable');
    return state;
  }
  const original = read();
  let ownsLock = () => false;
  let expected = ports.runtime.current(id);
  const checkState = (committed = false) => {
    checkOwner(committed);
    const state = read();
    if (state.boundary !== (committed ? null : original.boundary) || state.message !== original.message || state.created !== original.created)
      throwIpcError('PRECONDITION_FAILED', 'Task history boundary changed');
  };
  const check = (committed = false) => {
    checkState(committed);
    if (expected && ports.runtime.current(id) !== expected)
      throwIpcError('PRECONDITION_FAILED', 'Task history runtime changed');
  };
  return { id, owner, checkState, verifyAnchor(messageId: string, clientId: string, createdAt: number) {
    const state = read(clientId);
    if (state.message !== messageId || state.created !== createdAt) throwIpcError('PRECONDITION_FAILED', 'Preview anchor changed');
  }, async prepare(action: 'rewind' | 'pi-history') {
    check();
    const live = await ports.runtime.prepare(id, action, () => {
      check();
      if (!ownsLock()) throwIpcError('PRECONDITION_FAILED', 'Task history lock expired');
    });
    if (live && ports.runtime.current(id) !== live) throwIpcError('PRECONDITION_FAILED', 'Task history runtime replaced');
    check();
    expected = live ?? undefined;
    return live;
  }, lock<T>(work: () => Promise<T>) {
    return withSendToSessionLock(id, () => {
      check();
      if (ports.runtime.current(id) !== expected) throwIpcError('PRECONDITION_FAILED', 'Queued history runtime replaced');
      ownsLock = AsyncLocalStorage.bind(() => isSendToSessionLockHeldByCurrentCall(id));
      return work();
    });
  }, checkLocked(committed = false) {
    check(committed);
    if (!ownsLock()) throwIpcError('PRECONDITION_FAILED', 'Task history lock expired');
  } };
}

export function createSessionTreeActions<L>(ports: SessionTreePorts<L>) {
  return {
    get(sessionId: unknown) {
      const action = captureHistoryAction(ports, sessionId);
      return action.lock(async () => {
        const live = await action.prepare('pi-history');
        if (!live || !ports.supportsTree(live)) return null;
        const tree = await ports.tree(live, action.checkLocked);
        action.checkLocked();
        return tree;
      });
    },
    navigate(sessionId: unknown, entryId: unknown, options?: unknown) {
      const action = captureHistoryAction(ports, sessionId);
      const entry = requiredId(entryId, 'entryId');
      const parsed = parseOptions(options);
      const navigation = ports.navigation;
      if (navigation?.finalDispatchGuard !== true || !navigation.admitsCommitFor(action.owner)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded session tree navigation unavailable');
      return action.lock(async () => {
        const live = await action.prepare('pi-history');
        if (!live || !ports.supportsTree(live)) return null;
        const check = (committed = false, derivedWrite = false) => {
          action.checkLocked(committed);
          if (derivedWrite) ports.assertWriter();
          if (!navigation.admitsCommitFor(action.owner)) throwIpcError('PRECONDITION_FAILED', 'Tree writer changed');
        };
        const { result, hiddenClientIds, now } = await navigateAndRehydrateSessionTree(action.id, action.owner,
          () => navigation.send(live, entry, parsed, check), check);
        check(!result.cancelled);
        if (!result.cancelled) {
          navigation.clearTaskCaches(action.id);
          if (hiddenClientIds.length) {
            check(true);
            navigation.deleted({ sessionId: action.id, clientId: hiddenClientIds[0]!, clientIds: hiddenClientIds });
          }
          check(true);
          const rows = await action.owner.client.drizzle.select().from(messages)
            .where(and(eq(messages.sessionId, action.id), isNull(messages.rewindAt))).orderBy(asc(messages.createdAt));
          for (const row of rows) {
            check(true);
            navigation.row(action.id, messageToCamel(row));
          }
          check(true);
          navigation.patched(action.id, { clearedAt: null, contextTokens: result.contextTokens,
            contextWindow: result.contextWindow, updatedAt: new Date(now).toISOString(), _count: { messages: rows.length } });
        }
        check(!result.cancelled);
        return { tree: result.tree, draftText: result.draftText, cancelled: result.cancelled === true };
      });
    },
  };
}
