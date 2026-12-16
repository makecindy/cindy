import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export interface ProjectOperationResource {
  readonly identity: string;
  assertCurrent(): void;
  pathFor(logicalPath: string): string;
  close(): void;
}

const operation = new AsyncLocalStorage<{ check(): void; resource: ProjectOperationResource }>();

export function assertProjectWrite() {
  operation.getStore()?.check();
}

export function projectOperationPath(logicalPath: string, compensation = false) {
  const active = operation.getStore();
  if (!active) return logicalPath;
  if (compensation) active.resource.assertCurrent();
  else active.check();
  return active.resource.pathFor(logicalPath);
}

export function projectHasResource() { return operation.getStore() !== undefined; }

export function createProjectOperationLease(ports: {
  lockRoot: string;
  capture(): () => void;
  pin(directory: string): ProjectOperationResource;
}) {
  let retired = false;
  const pending = new Set<Promise<unknown>>();
  function run<T>(directory: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (retired) return Promise.reject(new Error('Operation owner retired'));
    const admit = ports.capture();
    const resource = ports.pin(directory);
    const check = () => {
      if (retired) throw new Error('Operation owner retired');
      signal?.throwIfAborted();
      admit();
      resource.assertCurrent();
    };
    const execute = async () => {
      try {
        check();
        const key = createHash('sha256').update(resource.identity).digest('hex');
        return await withCrossProcessLock(path.join(ports.lockRoot, key + '.lock'),
          { label: 'project-operation', beforeAttempt: check }, async lock => {
            if (!lock.held) throw new Error('Project operation busy');
            check();
            signal?.throwIfAborted();
            return operation.run({ resource, check }, work);
          });
      } finally { resource.close(); }
    };
    const result = execute();
    pending.add(result);
    void result.then(() => pending.delete(result), () => pending.delete(result));
    return result;
  }
  return {
    run,
    async drain() {
      retired = true;
      await Promise.allSettled([...pending]);
    },
  };
}
