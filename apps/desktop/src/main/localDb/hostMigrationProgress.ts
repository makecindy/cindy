import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import type { HostDelegationConfig } from '../host-delegation.js';
import type { MigrationFrame } from '../../shared/localDbMigration.js';

export interface MigrationScope { owner: string; generation: number; realm: string }

export async function readHostMigration(config: HostDelegationConfig, signal: AbortSignal,
  current: (scope: MigrationScope) => boolean, receive?: (frame: MigrationFrame) => void) {
  if (!config.instanceId) return null;
  const headers: Record<string, string> = { authorization: 'Bearer ' + config.token,
    'x-cindy-host-instance': config.instanceId, [route.challenge]: randomUUID() };
  const request = (path: string, method: string) => fetch(config.baseUrl + path, {
    signal: path === route.bind ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : signal,
    method, headers, redirect: 'error',
  });
  const bound = await request(route.bind, 'POST');
  if (bound.status === 204 || bound.status === 404) return null;
  if (!bound.ok) throw new Error('Host refused migration binding');
  const binding = await bound.json();
  if (typeof binding.handle !== 'string' || typeof binding.owner !== 'string' || !binding.owner
    || typeof binding.realm !== 'string' || !Number.isSafeInteger(binding.generation)) throw new Error('Invalid migration binding');
  const check = () => {
    signal.throwIfAborted();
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

export async function observeHostMigration(config: HostDelegationConfig, signal: AbortSignal,
  current: (scope: MigrationScope) => boolean, send: (frame: MigrationFrame) => void) {
  let seq = 0;
  let failures = 0;
  try {
    while (!signal.aborted) {
      try {
        await readHostMigration(config, signal, current, frame => {
          failures = 0;
          send({ ...frame, seq: ++seq });
        });
        if (!signal.aborted) send({ progress: null, done: true, seq: ++seq });
        return;
      } catch {
        if (signal.aborted || ++failures >= 5) break;
        send({ progress: null, done: false, seq: ++seq });
        await delay(250 * failures, undefined, { signal });
      }
    }
  } finally {
    if (!signal.aborted && failures >= 5) send({ progress: null, done: false, unavailable: true, seq: ++seq });
  }
}
