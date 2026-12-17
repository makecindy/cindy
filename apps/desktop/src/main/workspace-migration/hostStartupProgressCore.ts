import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_WORKSPACE_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import type { WorkspaceMigrationStartupProgress } from '../../shared/workspaceMigration.js';
import type { MigrationConfig } from '../localDb/hostMigrationProgress.js';

export interface WorkspaceMigrationScope {
  readonly owner: string;
  readonly generation: number;
  readonly realm: string | null;
}

export interface WorkspaceMigrationFrame {
  readonly seq: number;
  readonly progress: WorkspaceMigrationStartupProgress | null;
  readonly done: boolean;
  readonly unavailable?: boolean;
}

export type WorkspaceMigrationScopeCheck = (
  scope: WorkspaceMigrationScope,
  instanceId: string,
) => boolean | AbortSignal;

class UnsupportedWorkspaceMigrationProgress extends Error {}

const VALID_PHASES = new Set(['preparing', 'copying', 'verifying', 'switching', 'cleaning']);

export function validWorkspaceMigrationProgress(
  p: WorkspaceMigrationStartupProgress | null,
): p is WorkspaceMigrationStartupProgress | null {
  return (
    p === null
    || (p != null
      && typeof p.requestId === 'string'
      && p.requestId.length > 0
      && VALID_PHASES.has(p.phase)
      && Number.isFinite(p.progress)
      && p.progress >= 0
      && p.progress <= 100
      && [p.copiedBytes, p.totalBytes, p.currentIndex, p.totalCount, p.startedAt, p.updatedAt].every(
        n => Number.isSafeInteger(n) && n >= 0,
      )
      && p.currentIndex >= 1
      && p.currentIndex <= p.totalCount
      && p.updatedAt >= p.startedAt)
  );
}

export async function readHostWorkspaceMigration(
  config: MigrationConfig,
  signal: AbortSignal,
  current: WorkspaceMigrationScopeCheck,
  receive?: (frame: WorkspaceMigrationFrame) => void,
): Promise<WorkspaceMigrationStartupProgress | null> {
  const instance = () => config.instanceId ?? config.confirmedInstance?.();
  if (!receive) signal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  for (;;) {
    signal.throwIfAborted();
    const instanceId = instance();
    if (!instanceId) {
      if (!config.waitForAttachment) throw new UnsupportedWorkspaceMigrationProgress('Workspace migration attachment unavailable');
      try {
        await config.waitForAttachment(signal);
      } catch (error) {
        if ((error as Error)?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') {
          throw new UnsupportedWorkspaceMigrationProgress('Workspace migration attachment unavailable after timeout');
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
      const result = await readBoundWorkspaceMigration(
        config,
        instanceId,
        lifetime ? AbortSignal.any([signal, lifetime]) : signal,
        check,
        current,
        receive && (frame => {
          sawProgress ||= !!frame.progress;
          receive(frame);
        }),
      );
      if (!receive) check();
      return result;
    } catch (error) {
      if (signal.aborted || attached()) throw error;
      if (receive && !sawProgress) throw new Error('Workspace migration attachment lost before first progress');
      receive?.({ seq: 0, progress: null, done: false });
    }
  }
}

async function readBoundWorkspaceMigration(
  config: MigrationConfig,
  instanceId: string,
  signal: AbortSignal,
  checkAttachment: () => void,
  current: WorkspaceMigrationScopeCheck,
  receive?: (frame: WorkspaceMigrationFrame) => void,
): Promise<WorkspaceMigrationStartupProgress | null> {
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + config.token,
    'x-cindy-host-instance': instanceId,
    [route.challenge]: randomUUID(),
  };
  if (!config.instanceId) headers.connection = 'close';
  const request = (pathname: string, method: string) =>
    fetch(config.baseUrl + pathname, {
      signal: pathname === route.bind ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : signal,
      method,
      headers,
      redirect: 'error',
    });
  const bound = await request(route.bind, 'POST');
  try {
    checkAttachment();
  } catch (error) {
    await bound.body?.cancel();
    throw error;
  }
  if (bound.status === 204) {
    receive?.({ seq: 0, progress: null, done: true });
    return null;
  }
  if (bound.status === 404) {
    await bound.body?.cancel();
    throw new UnsupportedWorkspaceMigrationProgress('Host does not support workspace migration startup progress');
  }
  if (!bound.ok) {
    await bound.body?.cancel();
    throw new Error('Host refused workspace migration binding');
  }
  const binding = await bound.json() as {
    handle?: unknown;
    challenge?: unknown;
    owner?: unknown;
    realm?: unknown;
    generation?: unknown;
  };
  if (
    typeof binding.handle !== 'string'
    || typeof binding.owner !== 'string'
    || !binding.owner
    || (binding.realm !== null && typeof binding.realm !== 'string')
    || !Number.isSafeInteger(binding.generation)
  ) {
    throw new Error('Invalid workspace migration binding');
  }
  const scope: WorkspaceMigrationScope = {
    owner: binding.owner,
    realm: binding.realm as string | null,
    generation: binding.generation as number,
  };
  const check = () => {
    checkAttachment();
    if (binding.challenge !== headers[route.challenge] || !current(scope, instanceId)) {
      throw new Error('Workspace migration scope changed');
    }
  };
  check();
  headers[route.header] = binding.handle;
  const response = await request(route.path, receive ? 'GET' : 'POST');
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Workspace migration binding expired');
  }
  if (!receive) {
    const data = await response.json() as WorkspaceMigrationFrame;
    check();
    if (!validWorkspaceMigrationProgress(data.progress)) throw new Error('Invalid workspace migration progress');
    return data.progress;
  }
  const reader = response.body!.getReader();
  let done = false;
  let last = -1;
  const decode = createHostFrameDecoder(data => {
    check();
    const frame = data as unknown as WorkspaceMigrationFrame;
    if (typeof frame.done !== 'boolean') throw new Error('Invalid workspace migration frame');
    if (done || !Number.isSafeInteger(frame.seq) || frame.seq <= last) return;
    if (!validWorkspaceMigrationProgress(frame.progress)) return;
    last = frame.seq;
    receive(frame);
    done = frame.done;
  });
  try {
    check();
    while (!done) {
      const part = await reader.read();
      if (part.done) throw new Error('Workspace migration stream interrupted');
      decode(part.value);
    }
  } finally {
    await reader.cancel();
  }
  return null;
}

export async function observeHostWorkspaceMigration(
  config: MigrationConfig,
  signal: AbortSignal,
  current: WorkspaceMigrationScopeCheck,
  send: (frame: WorkspaceMigrationFrame) => void,
): Promise<void> {
  let seq = 0;
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await readHostWorkspaceMigration(config, signal, current, frame => {
        send({ ...frame, seq: ++seq });
      });
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (attempt >= 5 || error instanceof UnsupportedWorkspaceMigrationProgress) break;
      send({ progress: null, done: false, seq: ++seq });
      await delay(250 * attempt, undefined, { signal });
    }
  }
  if (!signal.aborted) send({ progress: null, done: false, unavailable: true, seq: ++seq });
}
