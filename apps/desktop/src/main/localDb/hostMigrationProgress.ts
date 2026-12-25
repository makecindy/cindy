import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import type { HostDelegationConfig } from '../host-delegation.js';
import type { MigrationFrame } from '../../shared/localDbMigration.js';

export type MigrationConfig = HostDelegationConfig & { confirmedInstance?: () => string | undefined; attachmentSignal?: () => AbortSignal;
  waitForAttachment?: (signal: AbortSignal) => Promise<unknown> };
export class UnsupportedStartupProgress extends Error {}

export interface StartupProgressRoute {
  readonly path: string;
  readonly bind: string;
  readonly header: string;
  readonly challenge: string;
}

export interface StartupProgressFrame<TProgress> {
  readonly seq: number;
  readonly progress: TProgress | null;
  readonly done: boolean;
  readonly unavailable?: boolean;
}

export interface MigrationScope { owner: string; generation: number; realm: string }
export type MigrationScopeCheck = (scope: MigrationScope, instanceId: string) => boolean | AbortSignal;

function validProgress(p: MigrationFrame['progress']) {
  return p === null || (p != null && ['backing-up', 'migrating', 'finalizing'].includes(p.phase)
    && Number.isFinite(p.progress) && p.progress >= 0 && p.progress <= 100
    && [p.copiedBytes, p.totalBytes, p.completedMigrations, p.totalMigrations, p.startedAt, p.updatedAt]
      .every(n => Number.isSafeInteger(n) && n >= 0)
    && p.totalMigrations >= 1 && p.completedMigrations <= p.totalMigrations);
}

export async function readHostStartupProgress<
  TScope extends { readonly owner: string; readonly generation: number; readonly realm: string | null },
  TProgress,
>(
  options: {
    readonly route: StartupProgressRoute;
    readonly allowNullRealm: boolean;
    readonly validProgress: (progress: TProgress | null) => boolean;
  },
  config: MigrationConfig,
  signal: AbortSignal,
  current: (scope: TScope, instanceId: string) => boolean | AbortSignal,
  receive?: (frame: StartupProgressFrame<TProgress>) => void,
): Promise<TProgress | null> {
  const instance = () => config.instanceId ?? config.confirmedInstance?.();
  if (!receive) signal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  for (;;) {
    signal.throwIfAborted();
    const instanceId = instance();
    if (!instanceId) {
      if (!config.waitForAttachment) throw new UnsupportedStartupProgress('Startup progress attachment unavailable');
      try { await config.waitForAttachment(signal); }
      catch (error) {
        if ((error as Error)?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') {
          throw new UnsupportedStartupProgress('Startup progress attachment unavailable after timeout');
        }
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
      const result = await readBoundStartupProgress(options, config, instanceId,
        lifetime ? AbortSignal.any([signal, lifetime]) : signal, check, current,
        receive && (frame => { sawProgress ||= !!frame.progress; receive(frame); }));
      if (!receive) check();
      return result;
    } catch (error) {
      if (signal.aborted || attached()) throw error;
      if (receive && !sawProgress) throw new Error('Startup progress attachment lost before first progress');
      receive?.({ seq: 0, progress: null, done: false });
    }
  }
}

async function readBoundStartupProgress<
  TScope extends { readonly owner: string; readonly generation: number; readonly realm: string | null },
  TProgress,
>(
  options: {
    readonly route: StartupProgressRoute;
    readonly allowNullRealm: boolean;
    readonly validProgress: (progress: TProgress | null) => boolean;
  },
  config: MigrationConfig,
  instanceId: string,
  signal: AbortSignal,
  checkAttachment: () => void,
  current: (scope: TScope, instanceId: string) => boolean | AbortSignal,
  receive?: (frame: StartupProgressFrame<TProgress>) => void,
): Promise<TProgress | null> {
  const target = options.route;
  const headers: Record<string, string> = { authorization: 'Bearer ' + config.token,
    'x-cindy-host-instance': instanceId, [target.challenge]: randomUUID() };
  if (!config.instanceId) headers.connection = 'close';
  const request = (pathname: string, method: string) => fetch(config.baseUrl + pathname, {
    signal: pathname === target.bind ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : signal,
    method, headers, redirect: 'error',
  });
  const bound = await request(target.bind, 'POST');
  try { checkAttachment(); } catch (error) { await bound.body?.cancel(); throw error; }
  if (bound.status === 204) {
    receive?.({ seq: 0, progress: null, done: true });
    return null;
  }
  if (bound.status === 404) {
    await bound.body?.cancel();
    throw new UnsupportedStartupProgress('Host does not support startup progress');
  }
  if (!bound.ok) { await bound.body?.cancel(); throw new Error('Host refused startup progress binding'); }
  const binding = await bound.json();
  const realmValid = typeof binding.realm === 'string' || (options.allowNullRealm && binding.realm === null);
  if (typeof binding.handle !== 'string' || typeof binding.owner !== 'string' || !binding.owner
    || !realmValid || !Number.isSafeInteger(binding.generation)) throw new Error('Invalid startup progress binding');
  const scope = { owner: binding.owner, realm: binding.realm, generation: binding.generation } as TScope;
  const check = () => {
    checkAttachment();
    if (binding.challenge !== headers[target.challenge] || !current(scope, instanceId)) throw new Error('Startup progress scope changed');
  };
  check();
  headers[target.header] = binding.handle;
  const response = await request(target.path, receive ? 'GET' : 'POST');
  if (!response.ok) { await response.body?.cancel(); throw new Error('Startup progress binding expired'); }
  if (!receive) {
    const data = await response.json() as StartupProgressFrame<TProgress>;
    check();
    if (!options.validProgress(data.progress)) throw new Error('Invalid startup progress');
    return data.progress;
  }
  const reader = response.body!.getReader();
  let done = false;
  let last = -1;
  const decode = createHostFrameDecoder(data => {
    check();
    const frame = data as unknown as StartupProgressFrame<TProgress>;
    if (typeof frame.done !== 'boolean') throw new Error('Invalid startup progress frame');
    if (done || !Number.isSafeInteger(frame.seq) || frame.seq <= last) return;
    if (!options.validProgress(frame.progress)) return;
    last = frame.seq;
    receive(frame);
    done = frame.done;
  });
  try {
    check();
    while (!done) {
      const part = await reader.read();
      if (part.done) throw new Error('Startup progress stream interrupted');
      decode(part.value);
    }
  } finally { await reader.cancel(); }
  return null;
}

export async function postBoundStartupAction<
  TScope extends { readonly owner: string; readonly generation: number; readonly realm: string | null },
>(
  options: { readonly route: StartupProgressRoute; readonly allowNullRealm: boolean },
  config: MigrationConfig,
  signal: AbortSignal,
  current: (scope: TScope, instanceId: string) => boolean,
  action: { readonly path: string; readonly body: (scope: TScope) => unknown },
): Promise<{ readonly status: number; readonly body: unknown } | null> {
  const instanceId = config.instanceId ?? config.confirmedInstance?.();
  if (!instanceId) throw new UnsupportedStartupProgress('Startup progress attachment unavailable');
  const target = options.route;
  const headers: Record<string, string> = { authorization: 'Bearer ' + config.token,
    'x-cindy-host-instance': instanceId, [target.challenge]: randomUUID() };
  if (!config.instanceId) headers.connection = 'close';
  const bound = await fetch(config.baseUrl + target.bind, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), method: 'POST', headers, redirect: 'error',
  });
  if (bound.status === 204) { await bound.body?.cancel(); return null; }
  if (bound.status === 404) {
    await bound.body?.cancel();
    throw new UnsupportedStartupProgress('Host does not support startup progress');
  }
  if (!bound.ok) { await bound.body?.cancel(); throw new Error('Host refused startup progress binding'); }
  const binding = await bound.json();
  const realmValid = typeof binding.realm === 'string' || (options.allowNullRealm && binding.realm === null);
  if (typeof binding.handle !== 'string' || typeof binding.owner !== 'string' || !binding.owner
    || !realmValid || !Number.isSafeInteger(binding.generation)) throw new Error('Invalid startup progress binding');
  const scope = { owner: binding.owner, realm: binding.realm, generation: binding.generation } as TScope;
  if (binding.challenge !== headers[target.challenge] || !current(scope, instanceId)) throw new Error('Startup progress scope changed');
  signal.throwIfAborted();
  const reply = await fetch(config.baseUrl + action.path, {
    signal, method: 'POST', redirect: 'error',
    headers: { ...headers, [target.header]: binding.handle, 'content-type': 'application/json' },
    body: JSON.stringify(action.body(scope)),
  });
  const body: unknown = await reply.json().catch(() => null);
  return { status: reply.status, body };
}

export async function observeHostStartupProgress<
  TScope extends { readonly owner: string; readonly generation: number; readonly realm: string | null },
  TProgress,
>(
  options: {
    readonly route: StartupProgressRoute;
    readonly allowNullRealm: boolean;
    readonly validProgress: (progress: TProgress | null) => boolean;
  },
  config: MigrationConfig,
  signal: AbortSignal,
  current: (scope: TScope, instanceId: string) => boolean | AbortSignal,
  send: (frame: StartupProgressFrame<TProgress>) => void,
): Promise<void> {
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await readHostStartupProgress(options, config, signal, current, send);
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (attempt >= 5 || error instanceof UnsupportedStartupProgress) break;
      send({ progress: null, done: false, seq: 0 });
      await delay(250 * attempt, undefined, { signal });
    }
  }
  if (!signal.aborted) send({ progress: null, done: false, unavailable: true, seq: 0 });
}

const DB_MIGRATION_OPTIONS = { route, allowNullRealm: false, validProgress } as const;

export function readHostMigration(config: MigrationConfig, signal: AbortSignal,
  current: MigrationScopeCheck, receive?: (frame: MigrationFrame) => void) {
  return readHostStartupProgress(DB_MIGRATION_OPTIONS, config, signal, current, receive);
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
    await observeHostStartupProgress(DB_MIGRATION_OPTIONS, config, signal, current, frame => {
      if (frame.progress || frame.done || frame.unavailable) {
        clearTimeout(deadline);
        deadline = undefined;
        waiting = false;
      } else deadline ??= setTimeout(release, 5000);
      send({ ...frame, waiting, seq: ++seq });
    });
  } finally { clearTimeout(deadline); }
}
