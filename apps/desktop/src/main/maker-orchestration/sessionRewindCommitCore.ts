import { isIpcError } from '../../shared/ipc-errors.js';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { RewindCommitArgs } from '../localDb/client/tx/types.js';
import type { BoundHistoryRoot } from '../turn-change-set/workspaceHistoryWriteCore.js';

export interface RewindAuthority<S> {
  original: S;
  current(): S | undefined;
  clearBoundary(): number | null;
  assertWriter(): void;
  assertRecipient(): void;
}

export interface RewindEffects<S> {
  stop?(session: S, beforeStop: () => void): Promise<void>;
  restoreWorkspace?(beforeWrite: () => void): Promise<void>;
  native?: { finalDispatchGuard: true; send(session: S, beforeSend: () => void): Promise<Partial<Pick<RewindCommitArgs, 'sdkSessionId' | 'nativeContextReset' | 'nativeForkAnchorSessionMap'>>> };
  commit(args: RewindCommitArgs, beforeCommit: () => void): Promise<string[]>;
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
  const saved = records.read(record);
  if (saved) {
    const prior = JSON.parse(saved.toString('utf8'));
    if (!prior || prior.sessionId !== args.sessionId || !isDeepStrictEqual(prior.directory, records.identities()))
      throw new Error('Rewind receipt identity changed');
    if (prior.phase !== 'committed') throw new Error('Rewind requires reconciliation');
    if (prior.sessionId === args.sessionId && prior.target === args.targetMessageId &&
        prior.clear === args.expectedClearedAt) {
      if (!Array.isArray(prior.ids) || !prior.ids.every((id: unknown) => typeof id === 'string'))
        throw new Error('Invalid rewind result');
      authority.assertRecipient();
      if (prior.deliveryPending) {
        await effects.publish(prior.ids, () => authority.assertRecipient());
        publishReceiptIfCurrent({ ...prior, deliveryPending: false });
      }
      authority.assertRecipient();
      return prior.ids as string[];
    }
  }
  const intent = { operation: randomUUID(), sessionId: args.sessionId, target: args.targetMessageId,
    clear: args.expectedClearedAt, directory: records.identities(), restore: input.allowFileRestore };
  records.publish(record, { ...intent, phase: 'pending' }, check);
  await effects.stop?.(authority.original, check);
  check();
  if (input.allowFileRestore) await effects.restoreWorkspace!(check);
  check();
  const native = await effects.native.send(authority.original, check);
  check();
  const ids = await effects.commit({ ...args, ...native, requireHistoryWriter: true }, check);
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
