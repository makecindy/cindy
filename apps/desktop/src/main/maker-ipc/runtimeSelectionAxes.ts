import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { EFFORT_VALUES } from '@cindy/model-providers';

export function isSupportedRuntimeEffort(value: unknown): value is Effort {
  return typeof value === 'string' && (EFFORT_VALUES as readonly string[]).includes(value);
}

export function resolveRetainedRuntimeEffort(input: {
  targetModelHasFixedEffort: boolean;
  requestedEffort: Effort | null | undefined;
  liveEffort: Effort | null;
  previousEffort: Effort | null | undefined;
}): Effort | null {
  if (input.requestedEffort === null) return null;
  if (input.liveEffort !== null) return input.liveEffort;
  if (input.targetModelHasFixedEffort) return null;
  return input.previousEffort ?? null;
}

interface RuntimeSelectionAxesSession {
  agentKind: EngineKind;
  setEffort: (effort: Effort) => Promise<void>;
  setFastMode: (enabled: boolean | 'ultrafast') => Promise<void>;
}

export interface ApplyRuntimeSelectionAxesWithRecoveryInput {
  session: RuntimeSelectionAxesSession;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
  applyEffort?: boolean;
  applyFastMode?: boolean;
  assertCanCommit?: () => void;
  commitControlStores: () => void;
  restoreControlStores: () => void;
  terminateSession: () => Promise<void>;
  recoverLiveProfileAfterTerminationFailure?: () => void | Promise<void>;
}

export interface CommitRuntimeAxisAfterPersistenceInput {
  persist: () => Promise<void>;
  commit: (() => void) | (() => Promise<void>);
  assertCanCommit?: () => void;
  recoverAfterPersistenceFailure?: () => Promise<void>;
}

export async function commitRuntimeAxisAfterPersistence(
  input: CommitRuntimeAxisAfterPersistenceInput,
): Promise<void> {
  try {
    await input.persist();
  } catch (persistenceError) {
    input.assertCanCommit?.();
    if (input.recoverAfterPersistenceFailure) {
      try {
        await input.recoverAfterPersistenceFailure();
      } catch (recoveryError) {
        throw new AggregateError(
          [persistenceError, recoveryError],
          'runtime axis persistence and session recovery both failed',
        );
      }
    }
    throw persistenceError;
  }
  input.assertCanCommit?.();
  await input.commit();
}

export async function applyRuntimeSelectionAxesWithRecovery(
  input: ApplyRuntimeSelectionAxesWithRecoveryInput,
): Promise<void> {
  const applyEffort = input.applyEffort !== false;
  const applyFastMode = input.applyFastMode !== false;
  if (applyEffort && input.effort === null) {
    try {
      await input.terminateSession();
    } catch (terminationError) {
      input.assertCanCommit?.();
      input.restoreControlStores();
      await input.recoverLiveProfileAfterTerminationFailure?.();
      throw terminationError;
    }
    input.assertCanCommit?.();
    input.commitControlStores();
    return;
  }
  try {
    if (applyEffort) {
      await input.session.setEffort(input.effort as Effort);
      input.assertCanCommit?.();
    }
    if (applyFastMode && (input.session.agentKind === 'codex' || input.session.agentKind === 'pi')) {
      await input.session.setFastMode(input.fastMode);
      input.assertCanCommit?.();
    }
  } catch (axisError) {
    input.assertCanCommit?.();
    input.restoreControlStores();
    try {
      await input.terminateSession();
    } catch (terminationError) {
      input.assertCanCommit?.();
      await input.recoverLiveProfileAfterTerminationFailure?.();
      throw new AggregateError(
        [axisError, terminationError],
        'runtime selection axis update and session recovery both failed',
      );
    }
    throw axisError;
  }
  input.assertCanCommit?.();
  input.commitControlStores();
}
