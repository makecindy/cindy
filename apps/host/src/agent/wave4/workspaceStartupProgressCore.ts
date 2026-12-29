import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HOST_WORKSPACE_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import {
  captureWorkspaceMigrationStartupReader,
  subscribeWorkspaceMigrationStartupProgress,
} from '../../../../desktop/src/main/workspace-migration/startupState.js';
import type { WorkspaceMigrationStartupProgress } from '../../../../desktop/src/shared/workspaceMigration.js';

export interface StartupProgressRoute {
  readonly path: string;
  readonly bind: string;
  readonly header: string;
  readonly challenge: string;
}

export interface WorkspaceStartupProgressScope {
  readonly owner: string;
  readonly realm: string | null;
  readonly generation: number;
  readonly ownerRoot?: string;
}

interface Binding {
  readonly challenge: string;
  response?: ServerResponse;
}

export type StartupJobCancelOutcome = 'cancelled' | 'not-cancellable' | 'not-running';

export interface StartupJobCancel<TScope> {
  readonly path: string;
  run(scope: TScope, jobId: string): StartupJobCancelOutcome;
}

const STARTUP_JOB_ID = /^[A-Za-z0-9-]{1,128}$/;

async function readCancelBody(req: IncomingMessage): Promise<{ jobId: string; owner: string; generation: number } | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1024) return null;
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { jobId, owner, generation } = body as Record<string, unknown>;
  if (Object.keys(body).sort().join(',') !== 'generation,jobId,owner') return null;
  if (typeof jobId !== 'string' || !STARTUP_JOB_ID.test(jobId)) return null;
  if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(generation)) return null;
  return { jobId, owner, generation: generation as number };
}

const VALID_PHASES = new Set(['preparing', 'copying', 'verifying', 'switching', 'cleaning']);

export function normalizeWorkspaceStartupProgress(
  progress: WorkspaceMigrationStartupProgress | null,
): WorkspaceMigrationStartupProgress | null {
  if (progress === null) return null;
  const { requestId, phase, progress: value, copiedBytes, totalBytes, currentIndex, totalCount, startedAt, updatedAt } = progress;
  if (
    typeof requestId !== 'string'
    || !requestId
    || !VALID_PHASES.has(phase)
    || !Number.isFinite(value)
    || value < 0
    || value > 100
    || currentIndex < 1
    || currentIndex > totalCount
    || updatedAt < startedAt
    || ![copiedBytes, totalBytes, currentIndex, totalCount, startedAt, updatedAt].every(n => Number.isSafeInteger(n) && n >= 0)
  ) {
    return null;
  }
  return { requestId, phase, progress: value, copiedBytes, totalBytes, currentIndex, totalCount, startedAt, updatedAt };
}

export function createStartupProgressChannel<
  TScope extends { readonly owner: string; readonly realm: string | null; readonly generation: number },
  TProgress,
>(options: {
  readonly route: StartupProgressRoute;
  readonly subscribe: (listener: () => void) => () => void;
  readonly captureReader: (scope: TScope) => () => TProgress | null;
  readonly normalize?: (value: TProgress | null) => TProgress | null;
  readonly cancel?: StartupJobCancel<TScope>;
}) {
  let opener: { scope: TScope; current: () => boolean } | undefined;
  const producer = new AsyncLocalStorage<object>();
  let read: () => TProgress | null = () => null;
  let settled = false;
  let seq = 0;
  const waiting = new Set<() => void>();
  const wake = () => {
    for (const resume of [...waiting]) resume();
  };
  const bindings = new Map<string, Binding>();
  let unsubscribe: (() => void) | undefined;

  const frame = (done: boolean) => ({
    seq,
    done,
    progress: done ? null : (options.normalize ? options.normalize(read()) : read()),
  });

  function publish(done: boolean) {
    seq++;
    for (const binding of bindings.values()) {
      binding.response?.write('data: ' + JSON.stringify(frame(done)) + '\n\n');
    }
  }

  function finish(notify = true) {
    settled = true;
    unsubscribe?.();
    unsubscribe = undefined;
    if (opener?.current()) publish(true);
    opener = undefined;
    read = () => null;
    for (const binding of bindings.values()) binding.response?.end();
    bindings.clear();
    if (notify) wake();
  }

  return {
    finish,
    matches(pathname: string, headers: IncomingMessage['headers']) {
      return pathname === options.route.path || pathname === options.route.bind
        || (options.cancel !== undefined && pathname === options.cancel.path) || headers[options.route.header] !== undefined;
    },
    async open<T>(scope: TScope, current: () => boolean, run: () => Promise<T>): Promise<T> {
      finish(false);
      const active = { scope, current };
      opener = active;
      settled = false;
      wake();
      unsubscribe = options.subscribe(() => {
        if (producer.getStore() !== active) return;
        if (!current()) {
          finish();
          return;
        }
        read = options.captureReader(scope);
        publish(false);
      });
      try {
        return await producer.run(active, run);
      } finally {
        if (opener === active) finish();
      }
    },
    get bindingCount() {
      return bindings.size;
    },
    async serve(req: IncomingMessage, res: ServerResponse, pathname: string, startupSettled: () => boolean) {
      const reply = (status: number, body?: unknown) => {
        res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      const challenge = req.headers[options.route.challenge];
      const handle = req.headers[options.route.header];
      if (typeof challenge !== 'string' || !/^[a-f0-9-]{36}$/.test(challenge)) return reply(403);
      if (opener && !opener.current()) finish();
      if (pathname === options.route.bind && req.method === 'POST' && handle === undefined) {
        if (!opener && !settled && !startupSettled()) {
          if (waiting.size >= 32) return reply(429);
          await new Promise<void>(resolve => {
            const resume = () => {
              waiting.delete(resume);
              res.off('close', resume);
              resolve();
            };
            waiting.add(resume);
            res.once('close', resume);
          });
        }
        if (res.destroyed) return;
        if (!opener || !opener.current()) return reply(204);
        if (bindings.size >= 32) {
          const abandoned = [...bindings].find(([, binding]) => !binding.response);
          if (!abandoned) return reply(429);
          bindings.delete(abandoned[0]);
        }
        const id = randomUUID();
        bindings.set(id, { challenge });
        return reply(200, {
          handle: id,
          challenge,
          owner: opener.scope.owner,
          realm: opener.scope.realm,
          generation: opener.scope.generation,
        });
      }
      const binding = typeof handle === 'string' ? bindings.get(handle) : undefined;
      const cancel = options.cancel !== undefined && pathname === options.cancel.path ? options.cancel : undefined;
      if (!opener || !binding || binding.challenge !== challenge || (pathname !== options.route.path && !cancel)) return reply(403);
      if (cancel) {
        if (req.method !== 'POST') return reply(403);
        const active = opener;
        const body = await readCancelBody(req);
        if (res.destroyed) return;
        if (opener !== active || !active.current()) return reply(403);
        if (!body || body.owner !== active.scope.owner || body.generation !== active.scope.generation) return reply(403);
        const outcome = cancel.run(active.scope, body.jobId);
        if (outcome === 'not-running') return reply(409, { error: 'PRECONDITION_FAILED' });
        if (outcome === 'cancelled') {
          read = options.captureReader(active.scope);
          publish(false);
        }
        return reply(200, { cancelled: outcome === 'cancelled' });
      }
      if (req.method === 'POST') return reply(200, frame(false));
      if (req.method !== 'GET' || binding.response) return reply(403);
      binding.response = res;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('data: ' + JSON.stringify(frame(false)) + '\n\n');
      res.once('close', () => bindings.delete(handle as string));
    },
  };
}

export function createWorkspaceStartupProgress() {
  return createStartupProgressChannel<WorkspaceStartupProgressScope, WorkspaceMigrationStartupProgress>({
    route,
    subscribe: listener => subscribeWorkspaceMigrationStartupProgress(() => listener()),
    captureReader: scope => captureWorkspaceMigrationStartupReader(scope.ownerRoot),
    normalize: normalizeWorkspaceStartupProgress,
  });
}
