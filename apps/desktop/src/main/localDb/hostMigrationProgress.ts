import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import type { HostDelegationConfig } from '../host-delegation.js';
import type { MigrationFrame } from '../../shared/localDbMigration.js';

export type MigrationConfig = HostDelegationConfig & { confirmedInstance?: () => string | undefined; attachmentSignal?: () => AbortSignal };
class UnsupportedMigrationProgress extends Error {}

export interface MigrationScope { owner: string; generation: number; realm: string }

export async function readHostMigration(config: MigrationConfig, signal: AbortSignal,
  current: (scope: MigrationScope) => boolean, receive?: (frame: MigrationFrame) => void) {
  const instance = () => config.instanceId ?? config.confirmedInstance?.();
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    const instanceId = instance();
    if (!instanceId) throw new Error('Host instance has not been confirmed');
    const lifetime = config.instanceId ? undefined : config.attachmentSignal?.();
    const attached = () => instance() === instanceId && (!lifetime || (!lifetime.aborted && lifetime === config.attachmentSignal?.()));
    const check = () => {
      signal.throwIfAborted();
      if (!attached()) throw new Error('Host attachment changed');
    };
    try {
      const result = await readBoundMigration(config, instanceId, lifetime ? AbortSignal.any([signal, lifetime]) : signal,
        check, current, receive);
      if (!receive) check();
      return result;
    } catch (error) {
      if (signal.aborted || attached()) throw error;
      if (receive || attempt >= 5) throw new Error('Host attachment changed');
    }
  }
}

async function readBoundMigration(config: MigrationConfig, instanceId: string, signal: AbortSignal,
  checkAttachment: () => void, current: (scope: MigrationScope) => boolean, receive?: (frame: MigrationFrame) => void) {
  const headers: Record<string, string> = { authorization: 'Bearer ' + config.token,
    'x-cindy-host-instance': instanceId, [route.challenge]: randomUUID() };
  if (!config.instanceId) headers.connection = 'close';
  const request = (path: string, method: string) => fetch(config.baseUrl + path, {
    signal: path === route.bind ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : signal,
    method, headers, redirect: 'error',
  });
  const bound = await request(route.bind, 'POST');
  try { checkAttachment(); } catch (error) { await bound.body?.cancel(); throw error; }
  if (bound.status === 204) {
    receive?.({ seq: 0, progress: null, done: true });
    return null;
  }
  if (bound.status === 404) {
    await bound.body?.cancel();
    throw new UnsupportedMigrationProgress('Host does not support startup progress');
  }
  if (!bound.ok) throw new Error('Host refused migration binding');
  const binding = await bound.json();
  if (typeof binding.handle !== 'string' || typeof binding.owner !== 'string' || !binding.owner
    || typeof binding.realm !== 'string' || !Number.isSafeInteger(binding.generation)) throw new Error('Invalid migration binding');
  const check = () => {
    checkAttachment();
    if (binding.challenge !== headers[route.challenge] || !current(binding)) throw new Error('Migration scope changed');
  };
  check();
  headers[route.header] = binding.handle;
  const response = await request(route.path, receive ? 'GET' : 'POST');
  if (!response.ok) { await response.body?.cancel(); throw new Error('Migration binding expired'); }
  if (!receive) {
    const data = await response.json() as MigrationFrame;
    check();
    return data.progress;
  }
  const reader = response.body!.getReader();
  let done = false;
  let last = -1;
  const decode = createHostFrameDecoder(data => {
    check();
    const frame = data as unknown as MigrationFrame;
    if (typeof frame.done !== 'boolean') throw new Error('Invalid migration frame');
    if (done || !Number.isSafeInteger(frame.seq) || frame.seq <= last) return;
    last = frame.seq;
    receive(frame);
    done = frame.done;
  });
  try {
    check();
    while (!done) {
      const part = await reader.read();
      if (part.done) throw new Error('Migration stream interrupted');
      decode(part.value);
    }
  } finally { await reader.cancel(); }
  return null;
}

export async function observeHostMigration(config: MigrationConfig, signal: AbortSignal,
  current: (scope: MigrationScope) => boolean, send: (frame: MigrationFrame) => void) {
  let seq = 0;
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await readHostMigration(config, signal, current, frame => send({ ...frame, seq: ++seq }));
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (attempt >= 5 || error instanceof UnsupportedMigrationProgress) break;
      send({ progress: null, done: false, seq: ++seq });
      await delay(250 * attempt, undefined, { signal });
    }
  }
  if (!signal.aborted) send({ progress: null, done: false, unavailable: true, seq: ++seq });
}
