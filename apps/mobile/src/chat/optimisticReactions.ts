/**
 * Mobile binding of the shared optimistic reaction store (`@cindy/maker-shared/optimistic-reactions`):
 * intents belong to the signed-in account generation, and message rows subscribe per message.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { createOptimisticReactionStore, type ReactableMessage, type ReactionCallbacks, type ReactionRequest } from '@cindy/maker-shared/optimistic-reactions';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createRecentGroupReactions } from '@cindy/maker-shared/recent-group-reactions';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

const store = createOptimisticReactionStore({ current: getMobileAuthOwner, isCurrent: isMobileAuthOwnerCurrent });

const recent = createRecentGroupReactions(AsyncStorage);

export function useQuickGroupReactions() {
  const { accountKey } = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  useEffect(() => { void recent.load(accountKey); }, [accountKey]);
  return useSyncExternalStore(recent.subscribe, () => recent.choices(accountKey));
}

/** Shows `present` for the current actor at once and saves it; taps on the same emoji are sent in order. */
export function toggleReaction(request: ReactionRequest, groupId: string, messageId: string, emoji: string, present: boolean, callbacks: ReactionCallbacks) {
  const added = present ? recent.addition(getMobileAuthOwner().accountKey, emoji) : undefined;
  store.toggle(request, groupId, messageId, emoji, present, {
    ...callbacks,
    onAccepted() {
      void added?.();
      callbacks.onAccepted?.();
    },
  });
}

/** The message with this actor's pending reactions applied; server copies that agree end them. */
export function useOptimisticReactions<T extends ReactableMessage>(groupId: string | undefined, message: T): T {
  const version = useSyncExternalStore(store.subscribe, () => (groupId ? store.version(groupId, message.id) : 0));
  useEffect(() => { if (groupId) store.reconcile(groupId, message); }, [groupId, message, version]);
  return useMemo(() => store.apply(groupId, message), [groupId, message, version]);
}

/** Test-only: forget every pending reaction. */
export function resetOptimisticReactionsForTest() { store.reset(); }
