import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import type { HostDelegationConfig } from '../host-delegation.js';
import type { MigrationFrame } from '../../shared/localDbMigration.js';

export type MigrationConfig = HostDelegationConfig & { confirmedInstance?: () => string | undefined; attachmentSignal?: () => AbortSignal;
  waitForAttachment?: (signal: AbortSignal) => Promise<unknown> };
class UnsupportedMigrationProgress extends Error {}

export interface MigrationScope { owner: string; generation: number; realm: string }
export type MigrationScopeCheck = (scope: MigrationScope, instanceId: string) => boolean | AbortSignal;

function validProgress(p: MigrationFrame['progress']) {
  return p === null || (p != null && ['backing-up', 'migrating', 'finalizing'].includes(p.phase)
    && Number.isFinite(p.progress) && p.progress >= 0 && p.progress <= 100
    && [p.copiedBytes, p.totalBytes, p.completedMigrations, p.totalMigrations, p.startedAt, p.updatedAt]
      .every(n => Number.isSafeInteger(n) && n >= 0)
    && p.totalMigrations >= 1 && p.completedMigrations <= p.totalMigrations);
}

export async function readHostMigration(config: MigrationConfig, signal: AbortSignal,
  current: MigrationScopeCheck, receive?: (frame: MigrationFrame) => void) {
  const instance = () => config.instanceId ?? config.confirmedInstance?.();
  if (!receive) signal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  for (;;) {
    signal.throwIfAborted();
    const instanceId = instance();
    if (!instanceId) {
      if (!config.waitForAttachment) throw new UnsupportedMigrationProgress('Migration attachment unavailable');
      try { await config.waitForAttachment(signal); }
      catch (error) {
        if (signal.reason?.name === 'TimeoutError') throw new UnsupportedMigrationProgress('Migration attachment unavailable after timeout');
        throw error;
      }
      continue;
    }
    const lifetime = config.instanceId ? undefined : config.attachmentSignal?.();
    const attached = () => instance() === instanceId && (!lifetime || (!lifetime.aborted && lifetime === config.attachmentSignal?.()));
    const check = () => {
      signal.throwIfAborted();
      if (!attached()) throw new Error('Host attachment changed');
    };
    let sawProgress = false;
    try {
      const result = await readBoundMigration(config, instanceId, lifetime ? AbortSignal.any([signal, lifetime]) : signal,
        check, current, receive && (frame => { sawProgress ||= !!frame.progress; receive(frame); }));
      if (!receive) check();
      return result;
    } catch (error) {
      if (signal.aborted || attached()) throw error;
      if (receive && !sawProgress) throw new Error('Migration attachment lost before first progress');
      receive?.({ seq: 0, progress: null, done: false });
    }
  }
}

async function readBoundMigration(config: MigrationConfig, instanceId: string, signal: AbortSignal,
  checkAttachment: () => void, current: MigrationScopeCheck, receive?: (frame: MigrationFrame) => void) {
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
  if (!bound.ok) { await bound.body?.cancel(); throw new Error('Host refused migration binding'); }
  const binding = await bound.json();
  if (typeof binding.handle !== 'string' || typeof binding.owner !== 'string' || !binding.owner
    || typeof binding.realm !== 'string' || !Number.isSafeInteger(binding.generation)) throw new Error('Invalid migration binding');
  const check = () => {
    checkAttachment();
    if (binding.challenge !== headers[route.challenge] || !current(binding, instanceId)) throw new Error('Migration scope changed');
  };
  check();
  headers[route.header] = binding.handle;
  const response = await request(route.path, receive ? 'GET' : 'POST');
  if (!response.ok) { await response.body?.cancel(); throw new Error('Migration binding expired'); }
  if (!receive) {
    const data = await response.json() as MigrationFrame;
    check();
    if (!validProgress(data.progress)) throw new Error('Invalid migration progress');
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
    if (!validProgress(frame.progress)) return;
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
  current: MigrationScopeCheck, send: (frame: MigrationFrame) => void) {
  let seq = 0;
  let waiting = false;
  const release = () => {
    waiting = true;
    if (!signal.aborted) send({ progress: null, done: false, waiting, seq: ++seq });
  };
  let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(release, 5000);
  try {
    await observeFrames(config, signal, current, frame => {
      if (frame.progress || frame.done || frame.unavailable) {
        clearTimeout(deadline);
        deadline = undefined;
        waiting = false;
      } else deadline ??= setTimeout(release, 5000);
      send({ ...frame, waiting, seq: ++seq });
    });
  } finally { clearTimeout(deadline); }
}

async function observeFrames(config: MigrationConfig, signal: AbortSignal, current: MigrationScopeCheck,
  send: (frame: MigrationFrame) => void) {
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await readHostMigration(config, signal, current, send);
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (attempt >= 5 || error instanceof UnsupportedMigrationProgress) break;
      send({ progress: null, done: false, seq: 0 });
      await delay(250 * attempt, undefined, { signal });
    }
  }
  if (!signal.aborted) send({ progress: null, done: false, unavailable: true, seq: 0 });
}
