import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { captureDbMigrationStartupReader, subscribeDbMigrationStartupProgress } from '../../../desktop/src/main/localDb/dbMigrationStartupState.js';
import { createWorkspaceStartupProgress } from '../agent/wave4/workspaceStartupProgressCore.js';

interface Scope { owner: string; realm: string | null; generation: number; ownerRoot?: string; userDataDir?: string }
interface Binding { challenge: string; response?: ServerResponse }

export function createMigrationProgress() {
  const workspace = createWorkspaceStartupProgress();
  let opener: { scope: { owner: string; realm: string; generation: number }; current: () => boolean } | undefined;
  const producer = new AsyncLocalStorage<object>();
  let read: ReturnType<typeof captureDbMigrationStartupReader> = () => null;
  let settled = false;
  let seq = 0;
  const waiting = new Set<() => void>();
  const wake = () => { for (const resume of [...waiting]) resume(); };
  const bindings = new Map<string, Binding>();
  let unsubscribe: (() => void) | undefined;
  const frame = (done: boolean) => ({ seq, done, progress: done ? null : read() });
  function publish(done: boolean) {
    seq++;
    for (const binding of bindings.values()) {
      binding.response?.write('data: ' + JSON.stringify(frame(done)) + '\n\n');
    }
  }
  function finishMigration(notify = true) {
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
  function finish(notify = true) {
    finishMigration(notify);
    workspace.finish(notify);
  }
  return {
    finish,
    async open<T>(scope: Scope, current: () => boolean, openDb: () => Promise<T>) {
      const workspaceScope = {
        ...scope,
        ownerRoot: scope.ownerRoot ?? (scope.userDataDir ? ownerScopedPath(scope.userDataDir, scope.owner) : undefined),
      };
      const runWorkspace = () => workspace.open(workspaceScope, current, openDb);
      if (scope.realm === null) {
        finishMigration();
        return runWorkspace();
      }
      finishMigration(false);
      const active = { scope: { owner: scope.owner, realm: scope.realm, generation: scope.generation }, current };
      opener = active;
      settled = false;
      wake();
      unsubscribe = subscribeDbMigrationStartupProgress(() => {
        if (producer.getStore() !== active) return;
        if (!current()) { finishMigration(); return; }
        read = captureDbMigrationStartupReader();
        publish(false);
      });
      try { return await producer.run(active, runWorkspace); }
      finally { if (opener === active) finishMigration(); }
    },
    get bindingCount() { return bindings.size; },
    get workspaceBindingCount() { return workspace.bindingCount; },
    async serve(req: IncomingMessage, res: ServerResponse, path: string, startupSettled: () => boolean) {
      if (workspace.matches(path, req.headers)) {
        return workspace.serve(req, res, path, startupSettled);
      }
      const reply = (status: number, body?: unknown) => {
        res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const challenge = req.headers[route.challenge];
      const handle = req.headers[route.header];
      if (typeof challenge !== 'string' || !/^[a-f0-9-]{36}$/.test(challenge)) return reply(403);
      if (opener && !opener.current()) finish();
      if (path === route.bind && req.method === 'POST' && handle === undefined) {
        if (!opener && !settled && !startupSettled()) {
          if (waiting.size >= 32) return reply(429);
          await new Promise<void>(resolve => {
            const resume = () => { waiting.delete(resume); res.off('close', resume); resolve(); };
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
        return reply(200, { handle: id, challenge, ...opener.scope });
      }
      const binding = typeof handle === 'string' ? bindings.get(handle) : undefined;
      if (!opener || !binding || binding.challenge !== challenge || path !== route.path) return reply(403);
      if (req.method === 'POST') return reply(200, frame(false));
      if (req.method !== 'GET' || binding.response) return reply(403);
      binding.response = res;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('data: ' + JSON.stringify(frame(false)) + '\n\n');
      res.once('close', () => bindings.delete(handle as string));
    },
  };
}
