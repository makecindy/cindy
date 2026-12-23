import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readBranchSyncStatus, syncBranch } from './branchSync';
import { GitExecError } from './gitExec';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate';
import {
  BRANCH_SYNC_ERROR_PREFIX,
  type BranchSyncRequest,
  type BranchSyncFailureReason,
  type BranchSyncResult,
  type BranchSyncReply,
} from '../../shared/worktreeBranchSync';

export function parseBranchSyncRequest(input: unknown): BranchSyncRequest {
  const body = requireObject(input);
  const baseRepo = requireString(body.baseRepo, 'baseRepo');
  const branch = requireString(body.branch, 'branch');
  if (
    !path.isAbsolute(baseRepo) ||
    baseRepo.length > 32768 ||
    baseRepo.includes('\0') ||
    branch.length > 1024 ||
      /[\x00-\x20~^:?*\\\[]/.test(branch) ||
    branch.startsWith('-') ||
    branch.includes('..')
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid repository or branch');
  }
  const strategy = body.strategy;
  if (strategy !== undefined && strategy !== 'ff-only' && strategy !== 'rebase') {
    throwIpcError('INVALID_PARAMS', 'Invalid branch sync strategy');
  }
  return { baseRepo, branch, ...(strategy ? { strategy } : {}) };
}

export function branchSyncFailureMessage(error: unknown): string {
  let reason: BranchSyncFailureReason = 'git';
  if (error instanceof GitExecError) {
    if (error.timedOut) reason = 'timeout';
    else if (/auth|credential|permission denied|could not read Username/i.test(error.stderr))
      reason = 'auth';
    else if (/could not resolve|unable to access|connect|network/i.test(error.stderr))
      reason = 'network';
    else if (/couldn.t find remote ref/i.test(error.stderr)) reason = 'missing';
    else if (/lock|expected/i.test(error.stderr)) reason = 'busy';
  }
  if (error instanceof Error && error.message === 'A branch update is already running')
    reason = 'busy';
  if (error instanceof Error && error.message === 'The checked-out branch changed; retry')
    reason = 'changed';
  return BRANCH_SYNC_ERROR_PREFIX + reason;
}

export function createBranchSyncHandlers<Event>(deps: {
  assertTrustedAppRendererEvent(event: Event): void;
  isDeviceLinkInvoke(): boolean;
  getCallerScope(): string | null;
  resultReady?(operationId: string, outcome: Promise<unknown>): Promise<void> | undefined;
}) {
  type Outcome = { result: BranchSyncResult } | { error: unknown };
  const operations = new Map<
    string,
    {
      scope: string;
      req: BranchSyncRequest;
      outcome: Promise<Outcome>;
    }
  >();
  const statusReads = new Map<string, ReturnType<typeof readBranchSyncStatus>>();
  let activeOperations = 0;
  const completed = new Map<string, ReturnType<typeof setTimeout>>();
  function forgetCompleted(id: string) {
    clearTimeout(completed.get(id));
    completed.delete(id);
    operations.delete(id);
  }

  async function wait(operationId: string): Promise<BranchSyncReply> {
    const result = operations.get(operationId)!.outcome;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 10_000);
    });
    try {
      const outcome = await Promise.race([result, pending]);
      if (!outcome) return { pending: true, operationId };
      if ('error' in outcome) throw outcome.error;
      return outcome.result;
    } finally {
      clearTimeout(timer);
    }
  }
  async function update(req: BranchSyncRequest) {
    statusReads.clear();
    try {
      return await syncBranch(req);
    } finally {
      statusReads.clear();
    }
  }

  function request(event: Event, input: unknown): BranchSyncRequest {
    if (!deps.isDeviceLinkInvoke()) deps.assertTrustedAppRendererEvent(event);
    return parseBranchSyncRequest(input);
  }
  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throwIpcError('INTERNAL', branchSyncFailureMessage(error));
    }
  }

  return {
    status: (event: Event, input: unknown) => {
      const req = request(event, input);
      const scope = deps.getCallerScope();
      if (!scope) return run(() => readBranchSyncStatus(req));
      const key = JSON.stringify([scope, req.baseRepo, req.branch, req.strategy]);
      const running = statusReads.get(key);
      if (running) return running;
      const pending = run(() => readBranchSyncStatus(req)).finally(() => {
        if (statusReads.get(key) === pending) statusReads.delete(key);
      });
      statusReads.set(key, pending);
      return pending;
    },
    sync: (event: Event, input: unknown) => {
      const req = request(event, input);
      const body = requireObject(input);
      if (body.waitForResult !== undefined && typeof body.waitForResult !== 'boolean')
        throwIpcError('INVALID_PARAMS', 'Invalid branch sync wait mode');
      if (
        body.operationId !== undefined &&
        (body.waitForResult !== true ||
          typeof body.operationId !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(body.operationId))
      )
        throwIpcError('INVALID_PARAMS', 'Invalid branch sync operation');
      if (body.waitForResult !== true) return run(() => update(req));
      const scope = deps.getCallerScope();
      if (!scope) throwIpcError('INTERNAL', BRANCH_SYNC_ERROR_PREFIX + 'changed');
      let operationId = body.operationId as string | undefined;
      if (operationId) {
        const operation = operations.get(operationId);
        if (
          !operation ||
          operation.scope !== scope ||
          operation.req.baseRepo !== req.baseRepo ||
          operation.req.branch !== req.branch ||
          operation.req.strategy !== req.strategy
        )
          throwIpcError('INTERNAL', BRANCH_SYNC_ERROR_PREFIX + 'changed');
      } else {
        if (activeOperations >= 64) throwIpcError('INTERNAL', BRANCH_SYNC_ERROR_PREFIX + 'busy');
        activeOperations += 1;
        operationId = randomUUID();
        const id = operationId;
        const outcome: Promise<Outcome> = Promise.resolve()
          .then(() => run(() => update(req)))
          .then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          );
        const ready = deps.resultReady?.(id, outcome);
        const deliverable: Promise<Outcome> = ready
          ? Promise.all([outcome, ready]).then(([settled]) => settled, (error: unknown) => ({ error }))
          : outcome;
        operations.set(id, { scope, req, outcome: deliverable });
        void deliverable.then(() => {
          activeOperations -= 1;
          const timer = setTimeout(() => forgetCompleted(id), 5 * 60_000);
          timer.unref?.();
          completed.set(id, timer);
          if (completed.size > 64) forgetCompleted(completed.keys().next().value!);
        });
      }
      return wait(operationId);
    },
  };
}
