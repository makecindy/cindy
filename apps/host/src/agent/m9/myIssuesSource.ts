import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createMyIssuesSnapshotFile, handleMyIssuesList } from '../../../../desktop/src/main/github-issue/myIssuesQueryCore.js';
import { createMyIssuesRuntimeDeps, type MyIssuesRequestAdmission, type MyIssuesRuntimePorts }
  from '../../../../desktop/src/main/github-issue/myIssuesRuntimeCore.js';
import { MyIssuesService } from '../../../../desktop/src/main/github-issue/myIssuesService.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { MyIssuesResult, MyIssuesSnapshot } from '../../../../desktop/src/shared/myIssues.js';
import { createIpcError, isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

const MY_ISSUES_SNAPSHOT_FILE = 'my-issues-snapshot.json';
const MY_ISSUES_CACHE_TTL_MS = 60_000;

type DeliveryLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { readonly assertDeliveryCurrent?: () => void };

export interface MyIssuesSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly runtime: MyIssuesRuntimePorts;
  readonly snapshotFile?: () => string;
  readonly cacheTtlMs?: number;
  readonly enhancementTimeoutMs?: number;
}

export type MyIssuesCaller = Pick<HostIpcHandlerContext,
  'owner' | 'signal' | 'registerReplyCheck' | 'assertCallerAuthorized' | 'callerDocument'>;

interface Scope {
  readonly check: () => void;
  readonly deliverable: () => void;
  readonly file: string;
}

function admitted<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (isIpcError(error)) throw error;
    return throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
  }
}

function captureScope(sources: MyIssuesSources, caller: MyIssuesCaller): Scope {
  caller.signal.throwIfAborted();
  caller.assertCallerAuthorized?.();
  const owner = caller.owner;
  const assertOwner = () => {
    const current = sources.readOwner();
    if (!current || !matchesHostIpcOwnerStamp(owner, current)) throwIpcError('OWNER_CHANGED', 'Active account changed');
  };
  assertOwner();
  const admission = sources.sessionControl;
  const lease: DeliveryLease | null | undefined = admission?.current();
  const writable = admitted(() => captureSessionControlLease(admission, lease));
  const generation = sources.holdGeneration();
  const delivery = () => {
    if (!admission || !lease || lease.profile !== admission.profile || lease !== admission.current()) {
      throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
    }
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  };
  const deliverable = () => {
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized?.();
    assertOwner();
    admitted(delivery);
  };
  const check = () => {
    deliverable();
    admitted(writable);
    if (sources.holdGeneration() !== generation) {
      throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    }
  };
  caller.registerReplyCheck?.(() => {
    try {
      deliverable();
      return true;
    } catch {
      return false;
    }
  });
  const file = (sources.snapshotFile ?? (() => ownerScopedUserDataPath(MY_ISSUES_SNAPSHOT_FILE)))();
  return { check, deliverable, file };
}

function failure(error: unknown): never {
  if (isIpcError(error) || (error instanceof Error && error.name === 'AbortError')) throw error;
  throw createIpcError('PRECONDITION_FAILED', 'My issues request was refused');
}

function openRequestGate(scope: Scope, signal: AbortSignal) {
  const controller = new AbortController();
  let refusal: unknown;
  const close = () => {
    signal.removeEventListener('abort', abort);
    controller.abort(createIpcError('PRECONDITION_FAILED', 'My issues request has finished'));
  };
  const abort = () => {
    refusal ??= signal.reason;
    close();
  };
  signal.addEventListener('abort', abort, { once: true });
  const admission: MyIssuesRequestAdmission = {
    signal: controller.signal,
    assertCurrent() {
      try {
        scope.check();
      } catch (error) {
        refusal ??= error;
        close();
        throw error;
      }
    },
  };
  if (signal.aborted) abort();
  return { admission, close, refusal: () => refusal };
}

export function createMyIssuesSource(sources: MyIssuesSources) {
  const ttlMs = sources.cacheTtlMs ?? MY_ISSUES_CACHE_TTL_MS;
  let cache: { scope: string; at: number; result: MyIssuesResult } | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const readScope = () => {
    const owner = sources.readOwner();
    return owner ? `${owner.dataOwnerId}:${owner.ownerGeneration}:${sources.holdGeneration()}` : 'none';
  };

  async function listMine(args: readonly unknown[], scope: Scope, signal: AbortSignal) {
    scope.check();
    const gate = openRequestGate(scope, signal);
    const cacheScope = readScope();
    const loaded: { snapshot: MyIssuesSnapshot | null; fresh: MyIssuesResult | null } = { snapshot: null, fresh: null };
    const service = new MyIssuesService({
      ...createMyIssuesRuntimeDeps(sources.runtime, gate.admission),
      readScope,
      writeSnapshot: snapshot => { loaded.snapshot = snapshot; },
      ...(sources.enhancementTimeoutMs === undefined ? {} : { enhancementTimeoutMs: sources.enhancementTimeoutMs }),
    });
    let response: Awaited<ReturnType<typeof handleMyIssuesList>>;
    try {
      response = await handleMyIssuesList(args[0], {
        list: async options => {
          if (!options.force && cache && cache.scope === cacheScope && Date.now() - cache.at < ttlMs) return cache.result;
          loaded.fresh = await service.list({ force: true });
          return loaded.fresh;
        },
      });
    } finally {
      gate.close();
    }
    const refusal = gate.refusal();
    try {
      if (refusal !== undefined) throw refusal;
      scope.check();
    } catch (error) {
      return failure(error);
    }
    const committed = loaded.snapshot;
    if (committed) {
      try {
        scope.check();
        await fs.mkdir(path.dirname(scope.file), { recursive: true });
        await createMyIssuesSnapshotFile(() => scope.file).write(committed, scope.check);
      } catch {
        try {
          scope.check();
        } catch (error) {
          return failure(error);
        }
      }
    }
    if (loaded.fresh) cache = { scope: cacheScope, at: Date.now(), result: loaded.fresh };
    scope.deliverable();
    return response;
  }

  return {
    'maker:issues:list-mine': async (args: readonly unknown[], ctx: MyIssuesCaller) => {
      if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'My issues are local only');
      if (!ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'My issues document is unavailable');
      const scope = captureScope(sources, ctx);
      const run = tail.then(() => listMine(args, scope, ctx.signal));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}
