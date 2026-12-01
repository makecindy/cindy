import { activeOwnerScopeKey } from '../appSessionState.js';

/**
 * An explicit model-picker / set-model source selection, keyed by task.
 * Used to recognize a reselection of the same source id after the bound
 * account was taken out of that source (#14460). Entries are owner-scoped
 * and dropped when the owner changes.
 */
const selections = new Map<string, { owner: string; providerId: string }>();

export function noteExplicitSubscriptionSourceSelection(sessionId: string, providerId: string): void {
  const id = sessionId.trim();
  const source = providerId.trim();
  if (!id || !source) return;
  selections.set(id, { owner: activeOwnerScopeKey(), providerId: source });
}

export function readExplicitSubscriptionSourceSelection(sessionId: string): string | undefined {
  const entry = selections.get(sessionId);
  if (!entry) return;
  if (entry.owner !== activeOwnerScopeKey()) {
    selections.delete(sessionId);
    return;
  }
  return entry.providerId;
}

export function clearExplicitSubscriptionSourceSelection(sessionId: string): void {
  selections.delete(sessionId);
}

/** Restore the note captured before a set-model attempt, or drop it when none existed. */
export function restoreExplicitSubscriptionSourceSelection(
  sessionId: string,
  providerId: string | undefined,
): void {
  if (providerId) noteExplicitSubscriptionSourceSelection(sessionId, providerId);
  else clearExplicitSubscriptionSourceSelection(sessionId);
}

