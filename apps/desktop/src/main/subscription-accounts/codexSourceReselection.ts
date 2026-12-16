import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { accountProviderId } from './placement.js';
import { readAccountBinding, readPool } from './store.js';

interface CodexSourceReselection {
  owner: string;
  model: string;
  accountId: string;
  accountProvider: string;
  nativeSessionId: string | null;
  prepared: boolean;
}

let ownerScope: string | undefined;
const choices = new Map<string, CodexSourceReselection>();

function currentChoices() {
  const owner = activeOwnerScopeKey();
  if (owner !== ownerScope) {
    choices.clear();
    ownerScope = owner;
  }
  return choices;
}

function movedAccount(sessionId: string, nativeSessionId: string | null) {
  const task = readAccountBinding(`task:${sessionId}`, 'openai');
  const native = nativeSessionId ? readAccountBinding(`native:${nativeSessionId}`, 'openai') : undefined;
  const binding = task ?? native;
  if (!binding || (binding.via ?? 'openai') !== 'openai' || (task && native && task.accountId !== native.accountId)) return;
  const pool = readPool('openai');
  if (!pool?.accounts.some(account => account.id === binding.accountId)) return;
  const destination = accountProviderId('openai', binding.accountId);
  if (destination !== 'openai') return { accountId: binding.accountId, accountProvider: destination };
}

export function captureCodexSourceReselection(sessionId: string, model: string, nativeSessionId: string | null) {
  if (isAppSessionBoundaryPending()) return;
  const moved = movedAccount(sessionId, nativeSessionId);
  if (!moved) return;
  const previous = readCodexSourceReselection(sessionId);
  return {
    ...moved, owner: activeOwnerScopeKey(), model,
    nativeSessionId: nativeSessionId ?? previous?.nativeSessionId ?? null,
    prepared: !nativeSessionId && previous?.prepared === true,
  } satisfies CodexSourceReselection;
}

function matchesMovedAccount(sessionId: string, choice: CodexSourceReselection): boolean {
  if (isAppSessionBoundaryPending() || choice.owner !== activeOwnerScopeKey()) return false;
  const account = movedAccount(sessionId, choice.nativeSessionId);
  return account?.accountId === choice.accountId && account.accountProvider === choice.accountProvider;
}

export function recordCodexSourceReselection(sessionId: string, choice: CodexSourceReselection): boolean {
  if (!matchesMovedAccount(sessionId, choice)) return false;
  currentChoices().set(sessionId, choice);
  return true;
}

export function readCodexSourceReselection(sessionId: string): CodexSourceReselection | undefined {
  if (!choices.has(sessionId)) return;
  const scoped = currentChoices();
  const choice = scoped.get(sessionId);
  if (!choice) return;
  if (matchesMovedAccount(sessionId, choice)) return choice;
  scoped.delete(sessionId);
}

export function clearCodexSourceReselection(sessionId: string, choice?: CodexSourceReselection): void {
  if (!choices.has(sessionId)) return;
  const scoped = currentChoices();
  if (choice === undefined || scoped.get(sessionId) === choice) scoped.delete(sessionId);
}
