import { isIpcError } from '../../shared/ipc-errors.js';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { RewindCommitArgs } from '../localDb/client/tx/types.js';
import type { RewindHistoryState } from '../localDb/worker/opHandlers/tx.js';
import type { BoundHistoryRoot } from '../turn-change-set/workspaceHistoryWriteCore.js';

export interface RewindAuthority<S> {
  original: S;
  current(): S | undefined;
  clearBoundary(): number | null;
  assertWriter(): void;
  assertRecipient(): void;
  underway?(): void;
}

export interface RewindAnchor {
  sessionId: string;
  messageId: string;
  clientId: string;
  createdAt: number;
}

export interface RewindTarget {
  anchor: RewindAnchor;
  clear: number | null;
  requireLatestUser: boolean;
}

export interface NativeRewindPoint {
  sdkSessionId: string;
  uuid: string;
}

type RewindWrite = RewindCommitArgs & { nativeRewindPoint?: NativeRewindPoint };

interface PreparedWorkspace {
  commit(beforeDispatch: () => void, beforeCommit: () => void, compensated: () => void): Promise<string[]>;
}

export interface RewindEffects<S> {
  historyState(target: RewindTarget): RewindHistoryState;
  stop?(session: S, beforeStop: () => void): Promise<void>;
  restoreWorkspace?(beforeWrite: (revision?: string) => void): Promise<void | null | PreparedWorkspace>;
  unchangedWorkspace?(revision: string): Promise<boolean>;
  native?: {
    finalDispatchGuard: true;
    rejectUnconfirmed?(): never;
    discard?(): Promise<void>;
    send(session: S, beforeSend: () => void): Promise<Partial<Pick<RewindWrite, 'sdkSessionId' | 'nativeContextReset'
      | 'nativeForkAnchorSessionMap' | 'targetMessageUuid' | 'preserveMessageUuid' | 'nativeRewindPoint'>>>;
  };
  commit(args: RewindWrite, beforeCommit: () => void): Promise<string[]>;
  publish(ids: string[], beforeDelivery: () => void): Promise<void>;
}

export async function commitGuardedRewind<S>(input: {
  args: RewindCommitArgs;
  allowFileRestore: boolean;
  records: BoundHistoryRoot;
  record: string;
  authority: RewindAuthority<S>;
  effects: RewindEffects<S>;
}) {
  const { args, authority, effects, records, record } = input;
  const check = () => {
    authority.assertWriter();
    if (authority.current() !== authority.original || authority.clearBoundary() !== args.expectedClearedAt)
      throw new Error('Rewind session or clear boundary changed');
    records.check();
  };
  const publishReceiptIfCurrent = (value: unknown) => {
    try { check(); } catch { return; }
    records.publish(record, value, check);
  };
  check();
  if (!args.targetMessageId || !args.targetClientId || effects.native?.finalDispatchGuard !== true ||
      input.allowFileRestore && !effects.restoreWorkspace)
    throw new Error('Rewind final dispatch guard unavailable');
  const anchor: RewindAnchor = { sessionId: args.sessionId, messageId: args.targetMessageId,
    clientId: args.targetClientId, createdAt: args.targetCreatedAt };
  const target: RewindTarget = { anchor, clear: args.expectedClearedAt ?? null, requireLatestUser: args.requireLatestUser === true };
  const assertTarget = () => {
    check();
    const state = effects.historyState(target);
    if (state !== 'eligible') throw new Error('Rewind target is not eligible: ' + state);
    check();
  };
  const { discard } = effects.native;
  let dispatched = false;
  let restored = false;
  let restoring = false;
  let revision: string | undefined;
  const saved = records.read(record);
  if (saved) {
    const prior = JSON.parse(saved.toString('utf8'));
    if (!prior || prior.sessionId !== args.sessionId || !isDeepStrictEqual(prior.directory, records.identities()) ||
        !isRewindAnchor(prior.anchor) || !['pending', 'committed'].includes(prior.phase))
      throw new Error('Rewind receipt identity changed');
    const repeated = isDeepStrictEqual(prior.anchor, anchor) && (prior.clear ?? null) === target.clear;
    const priorState = effects.historyState({ anchor: prior.anchor, clear: prior.clear ?? null, requireLatestUser: false });
    check();
    const landed = priorState === 'anchor_absent';
    if (prior.phase === 'pending' && prior.restoring === true && prior.restored !== true &&
        !(prior.discardable === true || prior.dispatched === true && landed && !repeated)) {
      if (prior.dispatched) effects.native.rejectUnconfirmed?.();
      if (prior.dispatched || !repeated || priorState !== 'eligible' || typeof prior.revision !== 'string' ||
          !await effects.unchangedWorkspace?.(prior.revision))
        throw new Error('Rewind workspace restore requires reconciliation');
      check();
      if (!records.read(record)?.equals(saved)) throw new Error('Rewind receipt changed');
    }
    dispatched = !discard && prior.phase === 'pending' && priorState === 'eligible' && prior.dispatched === true;
    if (!discard && prior.phase === 'pending' && prior.dispatched === true && (repeated || dispatched))
      effects.native.rejectUnconfirmed?.();
    if (dispatched && !repeated)
      throw new Error('Rewind requires reconciliation');
    restored = repeated && prior.phase === 'pending' && priorState === 'eligible' && prior.restored === true;
    if (restored && effects.unchangedWorkspace) throw new Error('Rewind workspace restore requires reconciliation');
    if (prior.phase === 'pending' && landed && repeated) throw new Error('Rewind already committed');
    if (prior.phase === 'committed' && landed && repeated) {
      if (!Array.isArray(prior.ids) || !prior.ids.every((id: unknown) => typeof id === 'string'))
        throw new Error('Invalid rewind result');
      const assertDelivered = () => {
        authority.assertRecipient();
        if (effects.historyState({ anchor: prior.anchor, clear: prior.clear ?? null, requireLatestUser: false }) !== 'anchor_absent')
          throw new Error('Rewind receipt no longer matches history');
      };
      assertDelivered();
      if (prior.deliveryPending) {
        await effects.publish(prior.ids, assertDelivered);
        publishReceiptIfCurrent({ ...prior, deliveryPending: false });
      }
      assertDelivered();
      return prior.ids as string[];
    }
  }
  assertTarget();
  const intent = { operation: randomUUID(), sessionId: args.sessionId, anchor,
    clear: target.clear, directory: records.identities(), restore: input.allowFileRestore,
    ...(discard ? { discardable: true } : {}) };
  const pending = () => ({ ...intent, phase: 'pending', ...(dispatched ? { dispatched } : {}),
    ...(restoring ? { restoring, revision } : {}), ...(restored ? { restored } : {}) });
  records.publish(record, pending(), check);
  await effects.stop?.(authority.original, assertTarget);
  assertTarget();
  let workspace: PreparedWorkspace | null | void = undefined;
  if (input.allowFileRestore && !restored) {
    workspace = await effects.restoreWorkspace!(version => {
      assertTarget();
      if (restoring) return;
      restoring = true;
      revision = version;
      try { records.publish(record, pending(), assertTarget); }
      catch (error) { restoring = false; throw error; }
      authority.underway?.();
    });
    if (workspace === undefined) {
      restored = true;
      records.publish(record, pending(), check);
    }
  }
  assertTarget();
  let ids: string[];
  try {
    const beforeDispatch = () => {
      assertTarget();
      if (dispatched) return;
      dispatched = true;
      try { if (!discard) records.publish(record, pending(), assertTarget); }
      catch (error) { dispatched = false; throw error; }
      authority.underway?.();
    };
    if (workspace) {
      ids = await workspace.commit(beforeDispatch, check, () => {
        if (dispatched && !discard || !restoring) return;
        restoring = false;
        publishReceiptIfCurrent(pending());
      });
    } else {
      const native = await effects.native.send(authority.original, beforeDispatch);
      check();
      ids = await effects.commit({ ...args, ...native, requireHistoryWriter: true }, check);
    }
  } catch (error) {
    if (dispatched && discard) await discard();
    else if (dispatched) effects.native.rejectUnconfirmed?.();
    throw error;
  }
  const receipt = { ...intent, phase: 'committed', ids };
  try {
    publishReceiptIfCurrent({ ...receipt, deliveryPending: true });
  } finally {
    authority.assertRecipient();
    await effects.publish(ids, () => authority.assertRecipient());
  }
  publishReceiptIfCurrent({ ...receipt, deliveryPending: false });
  authority.assertRecipient();
  return ids;
}

function isRewindAnchor(value: unknown): value is RewindAnchor {
  if (!value || typeof value !== 'object') return false;
  const anchor = value as Record<string, unknown>;
  return Object.keys(anchor).length === 4 && typeof anchor.sessionId === 'string' && typeof anchor.messageId === 'string' &&
    typeof anchor.clientId === 'string' && typeof anchor.createdAt === 'number';
}

export async function retryStoppedRewind<T>(run: () => Promise<T>) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { return await run(); }
    catch (error) {
      if (!isIpcError(error) || error.code !== 'SESSION_RUNNING' || Date.now() >= deadline) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
  }
}
