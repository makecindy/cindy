import type { HostClient } from '../host-delegation.js';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';

export type LocalAction = 'enter-local' | 'exit-local';
export type LocalSource = DataOwnerPushStamp & { mode: 'cloud' | 'signed-out' | 'local' };
export interface LocalWindow {
  readonly id: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export function localModeChanged(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Local mode transition changed');
}

export function verifyLocalTarget(value: unknown, action: LocalAction, generation: number) {
  const changed = localModeChanged;
  if (!isDataOwnerPushStamp(value)) changed();
  const state = value as DataOwnerPushStamp & Record<string, unknown>;
  const local = action === 'enter-local';
  const owner = local ? LOCAL_PROFILE_DATA_OWNER_ID : null;
  if (state.mode !== (local ? 'local' : 'signed-out') || state.owner !== owner || state.dataOwnerId !== owner ||
      state.ownerGeneration !== generation + 1 || !Number.isSafeInteger(state.ownerGeneration) ||
      state.hostUnavailable || state.isAuthenticated !== false || state.authenticated !== false ||
      state.user !== null || state.canEnterApp !== local) changed();
  return state;
}

export interface LocalModeRequestPorts {
  client: HostClient;
  current(): LocalSource;
  authorize(document: LocalWindow, instance: string, action: LocalAction, source: LocalSource): Promise<{
    id: string;
    instance: string;
    document: string;
    assertCommitted(): Promise<void>;
  }>;
}

export async function runLocalModeRequest(
  ports: LocalModeRequestPorts, document: LocalWindow, action: LocalAction,
  execute: (client: HostClient, action: LocalAction, ticket: LocalWindow) => Promise<unknown>,
) {
  const { client } = ports;
  const instance = client.instanceId;
  const id = document.id;
  const signal = document.signal;
  if (!instance || !id || (action !== 'enter-local' && action !== 'exit-local')) localModeChanged();
  function check() {
    signal.throwIfAborted();
    document.assertCurrent();
    if (document.id !== id || document.signal !== signal || client !== ports.client || client.instanceId !== instance) localModeChanged();
  }
  check();
  const source = { ...ports.current() };
  if ((source.mode === 'local') !== (action === 'exit-local')) localModeChanged();
  const ticket = await ports.authorize(document, instance, action, { ...source });
  check();
  function matches(stamp: LocalSource, expected: LocalSource) {
    return stamp.mode === expected.mode && stamp.dataOwnerId === expected.dataOwnerId &&
      stamp.ownerGeneration === expected.ownerGeneration;
  }
  if (ticket.instance !== instance || ticket.document !== id || !/^[a-zA-Z0-9-]{1,128}$/.test(ticket.id) ||
      !matches(ports.current(), source)) localModeChanged();
  let state: unknown;
  try {
    state = await execute(client, action, { id: ticket.id, signal, assertCurrent: check });
  } catch (error) {
    check();
    if (isIpcError(error) && error.code !== 'RESULT_UNKNOWN' && error.code !== 'CONNECTION_FAILED') throw error;
    try {
      state = await client.request('/api/auth/state', null, signal);
      check();
      await ticket.assertCommitted();
    } catch {
      check();
      throw createIpcError('RESULT_UNKNOWN', 'Local mode result could not be confirmed');
    }
  }
  check();
  const result = verifyLocalTarget(state, action, source.ownerGeneration);
  const now = ports.current();
  if (!matches(now, source) && !matches(now, {
    mode: action === 'enter-local' ? 'local' : 'signed-out',
    dataOwnerId: result.dataOwnerId, ownerGeneration: result.ownerGeneration,
  })) localModeChanged();
  return result;
}
