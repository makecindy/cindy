import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createIpcError, isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { pluginMarketIpcError } from '../../../../desktop/src/main/plugin-market/ipcError.js';
import { readOnlyMarketSources } from '../../../../desktop/src/main/plugin-market/sources/index.js';
import { MarketSourceStore } from '../../../../desktop/src/main/plugin-market/sources/store.js';
import { marketPackageReads } from '../../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

export interface M7ReadSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
}

export type M7ReadCaller = Pick<HostIpcHandlerContext, 'owner' | 'signal' | 'registerReplyCheck' | 'assertCallerAuthorized'>;

export interface M7ReadScope {
  readonly check: () => void;
  readonly deliverable: () => void;
}

function admitted<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (isIpcError(error)) throw error;
    return throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
  }
}

export function captureM7Read(sources: M7ReadSources, caller: M7ReadCaller): M7ReadScope {
  caller.signal.throwIfAborted();
  caller.assertCallerAuthorized?.();
  const owner = caller.owner;
  const assertOwner = () => {
    const current = sources.readOwner();
    if (!current || !matchesHostIpcOwnerStamp(owner, current)) throwIpcError('OWNER_CHANGED', 'Active account changed');
  };
  assertOwner();
  const lease = admitted(() => captureSessionControlLease(sources.sessionControl));
  const generation = sources.holdGeneration();
  const deliverable = () => {
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized?.();
    assertOwner();
    admitted(lease);
  };
  const check = () => {
    deliverable();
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
  return { check, deliverable };
}

export interface MarketReadSources extends M7ReadSources {
  readonly marketDirectory?: () => string;
}

function marketFailure(error: unknown): never {
  throw pluginMarketIpcError(error) ?? createIpcError('INTERNAL', 'Plugin market operation failed');
}

export function bindMarketReadSources(sources: () => MarketReadSources) {
  return {
    'plugin-market:list-sources': async (_args: readonly unknown[], ctx: M7ReadCaller & Pick<HostIpcHandlerContext, 'callerDocument'>) => {
      const current = sources();
      if (!ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'Market document is unavailable');
      const scope = captureM7Read(current, ctx);
      const directory = (current.marketDirectory ?? (() => ownerScopedUserDataPath('plugin-market')))();
      scope.check();
      try {
        const manager = readOnlyMarketSources(directory, scope.check, root => marketPackageReads(root, scope.check),
          new MarketSourceStore(path.join(directory, 'sources.v1.json'), scope.check));
        const listed = await manager.listSources();
        scope.check();
        return listed;
      } catch (error) {
        scope.deliverable();
        return marketFailure(error);
      }
    },
  };
}
