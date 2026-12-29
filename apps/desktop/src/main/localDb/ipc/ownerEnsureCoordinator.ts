import { isSqliteCorruption } from '../client/sqliteCorruption.js';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush.js';
import type { GuestAdoptionOffer, GuestAdoptionRequest } from '../../../shared/guestAdoption.js';

export type OwnerEnsureResult =
  | { ready: true }
  | {
      ready: false;
      error: { code: string; message: string };
    }
  | { ready: false; guestAdoption: GuestAdoptionOffer };

export type OwnerEnsureBlock = Exclude<OwnerEnsureResult, { ready: true }>;

export interface OwnerEnsureRequest {
  guestAdoption?: GuestAdoptionRequest;
}

interface OwnerEnsureCoordinatorDeps {
  isOwnerCurrent(ownerId: string, recovery?: DataOwnerPushStamp): boolean;
  beforeEnsureReady?(
    ownerId: string,
    recovery?: DataOwnerPushStamp,
    request?: OwnerEnsureRequest,
  ): void | OwnerEnsureBlock | Promise<void | OwnerEnsureBlock>;
  ensureReady(ownerId: string, isCurrent: () => boolean): Promise<OwnerEnsureResult>;
  onReady?(ownerId: string): void | Promise<void>;
  onReadyError?(ownerId: string, error: unknown): void;
  getCorruptionError?(ownerId: string): Error | null;
  discardReadyOwner(ownerId: string): void | Promise<void>;
}

const staleResult = (): OwnerEnsureResult => ({
  ready: false,
  error: {
    code: 'DB_INIT_FAILED',
    message: 'local database owner changed while initialization was in progress',
  },
});

const readyHookFailureResult = (error: unknown): OwnerEnsureResult => ({
  ready: false,
  error: {
    code: 'DB_INIT_FAILED',
    message: `local database startup hook failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  },
});

export function createOwnerEnsureCoordinator(deps: OwnerEnsureCoordinatorDeps) {
  let tail: Promise<void> = Promise.resolve();

  return (
    ownerId: string,
    recovery?: DataOwnerPushStamp,
    request?: OwnerEnsureRequest,
  ): Promise<OwnerEnsureResult> => {
    const isCurrent = () => deps.isOwnerCurrent(ownerId, recovery);
    const operation = tail.then(async (): Promise<OwnerEnsureResult> => {
      if (!isCurrent()) return staleResult();

      const blocked = await deps.beforeEnsureReady?.(ownerId, recovery, request);
      if (!isCurrent()) return staleResult();
      if (blocked) return blocked;

      const result = await deps.ensureReady(ownerId, isCurrent);
      if (!isCurrent()) {
        await deps.discardReadyOwner(ownerId);
        return staleResult();
      }

      if (result.ready && deps.onReady) {
        try {
          await deps.onReady(ownerId);
        } catch (error) {
          deps.onReadyError?.(ownerId, error);
          const corruption = deps.getCorruptionError?.(ownerId)
            ?? (isSqliteCorruption(error) ? error : null);
          if (corruption) {
            return { ready: false, error: { code: 'DB_RUNTIME_CORRUPT', message: corruption instanceof Error ? corruption.message : String(corruption) } };
          }
          await deps.discardReadyOwner(ownerId);
          return readyHookFailureResult(error);
        }
      }
      if (!isCurrent()) {
        await deps.discardReadyOwner(ownerId);
        return staleResult();
      }

      return result;
    });
    tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  };
}
