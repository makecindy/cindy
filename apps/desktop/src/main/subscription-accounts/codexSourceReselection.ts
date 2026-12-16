import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createSessionModelChoiceStore, type StoredCodexSourceReselection } from '../localDb/sessionModelChoice.js';
import { createLogger } from '../logger.js';
import { accountProviderId } from './placement.js';
import { readAccountBinding, readPool } from './store.js';

interface CodexSourceReselection extends Omit<StoredCodexSourceReselection, 'dataOwnerId'> {
  owner: string;
  prepared: boolean;
  persisted?: { raw: string; db: CurrentDbClientSnapshot };
}

const log = createLogger('codex-source-reselection');
let ownerScope: string | undefined;
const choices = new Map<string, CodexSourceReselection>();

function ownerCurrent(owner: string, db?: CurrentDbClientSnapshot): boolean {
  return !isAppSessionBoundaryPending() && owner === activeOwnerScopeKey()
    && (!db || db === getCurrentDbClientSnapshot());
}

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

export function codexSourceReselectionReceipt(choice: CodexSourceReselection): StoredCodexSourceReselection | undefined {
  const dataOwnerId = getActiveAppSession().dataOwnerId;
  if (!dataOwnerId) return;
  const { model, accountId, accountProvider, nativeSessionId } = choice;
  return { dataOwnerId, model, accountId, accountProvider, nativeSessionId };
}

function matchesMovedAccount(sessionId: string, choice: CodexSourceReselection): boolean {
  if (!ownerCurrent(choice.owner, choice.persisted?.db)) return false;
  const account = movedAccount(sessionId, choice.nativeSessionId);
  return account?.accountId === choice.accountId && account.accountProvider === choice.accountProvider;
}

export function recordCodexSourceReselection(sessionId: string, choice: CodexSourceReselection, raw?: string): boolean {
  if (raw) {
    const db = getCurrentDbClientSnapshot();
    if (!db) return false;
    choice.persisted = { raw, db };
  }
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

export async function restoreCodexSourceReselection(sessionId: string, model: string, nativeSessionId: string | null) {
  const cached = currentChoices().get(sessionId);
  const current = cached && readCodexSourceReselection(sessionId);
  if (current && !current.persisted) return current;
  if (!cached && !movedAccount(sessionId, nativeSessionId)) return;
  const db = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  if (!db || !ownerCurrent(owner, db)) return;
  const store = createSessionModelChoiceStore(() => db.client);
  const stored = await store.read(sessionId);
  if (!ownerCurrent(owner, db) || current !== readCodexSourceReselection(sessionId))
    throw new Error('The task subscription account changed');
  const receipt = stored?.choice.kind === 'applied' ? stored.choice.codexSourceReselection : undefined;
  if (!stored || !receipt || receipt.dataOwnerId !== getActiveAppSession().dataOwnerId) {
    if (current) clearCodexSourceReselection(sessionId, current);
    return;
  }
  if (receipt.model !== model) return;
  if (current && stored.raw === current.persisted?.raw) return current;
  const { accountId, accountProvider, nativeSessionId: oldThreadId } = receipt;
  const choice: CodexSourceReselection = {
    owner, model: receipt.model, accountId, accountProvider, nativeSessionId: oldThreadId,
    prepared: false, persisted: { raw: stored.raw, db },
  };
  if (!recordCodexSourceReselection(sessionId, choice)) {
    if (current) clearCodexSourceReselection(sessionId, current);
    await finishCodexSourceReselection(sessionId, choice);
    return;
  }
  return choice;
}

export async function assertCodexSourceReselectionCurrent(sessionId: string, choice: CodexSourceReselection): Promise<void> {
  const record = choice.persisted;
  if (!record) return;
  if (!ownerCurrent(choice.owner, record.db)) throw new Error('The task subscription account changed');
  const saved = await createSessionModelChoiceStore(() => record.db.client).read(sessionId);
  if (saved?.raw !== record.raw || readCodexSourceReselection(sessionId) !== choice)
    throw new Error('The task subscription account changed');
}

export async function finishCodexSourceReselection(sessionId: string, choice: CodexSourceReselection): Promise<void> {
  clearCodexSourceReselection(sessionId, choice);
  const record = choice.persisted;
  if (!record || !ownerCurrent(choice.owner, record.db)) return;
  try {
    await createSessionModelChoiceStore(() => record.db.client).clear(sessionId, record.raw);
  } catch {
    log.warn('Codex source reselection could not be cleared', { code: 'CODEX_RESELECTION_CLEAR_FAILED' });
  }
}
