import type {
  ComposerDraftChangedEvent,
  ComposerDraftGetResult,
  ComposerDraftListResult,
  ComposerDraftMutateResult,
} from '@cindy/device-link';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createComposerDraftStore,
  type ComposerDraftMutationContext,
} from '../../../desktop/src/main/maker-host/composerDraftsCore.js';
import { isOwnerBoundaryPending, ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';

const listeners = new Set<(event: ComposerDraftChangedEvent) => void>();

const store = createComposerDraftStore({
  resolveOwnerScope: activeOwnerScopeKey,
  resolveFilePath: () => ownerScopedPath('composer-drafts.json'),
  isBoundaryPending: isOwnerBoundaryPending,
  log: createLogger('host-composer-drafts'),
  onChanged: (event) => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
      }
    }
  },
});

export function subscribeHostComposerDraftChanges(
  listener: (event: ComposerDraftChangedEvent) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHostComposerDraft(sessionKey: unknown): Promise<ComposerDraftGetResult> {
  return store.get(sessionKey);
}

export function listHostComposerDrafts(): Promise<ComposerDraftListResult> {
  return store.list();
}

export function mutateHostComposerDraft(
  mutation: unknown,
  context: ComposerDraftMutationContext,
): Promise<ComposerDraftMutateResult> {
  return store.mutate(mutation, context);
}

export function clearHostComposerDraftForLifecycle(
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
): Promise<ComposerDraftMutateResult | null> {
  return store.clearForLifecycle(sessionKey, reason, opts);
}

export function getHostProtectedDraftMediaUrlsSync(): string[] {
  return store.getAllProtectedMediaUrlsSync();
}

export function resetHostComposerDraftsCacheForTest(): void {
  store.resetCache();
}
