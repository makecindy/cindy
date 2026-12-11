import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { bindHistoryDirectory } from '../maker-orchestration/sessionBranchCreationCore.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';

const log = desktopMakerLogger.child('session-context-budget');

const MIN_BUDGET_TOKENS = 1_000;
const MAX_BUDGET_TOKENS = 100_000_000;
const MAX_ENTRIES = 16_384;

export interface SessionContextBudgetPrefs {
  budgets: Record<string, number>;
}

const DEFAULTS: SessionContextBudgetPrefs = { budgets: {} };

function clampBudget(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_BUDGET_TOKENS) return null;
  return Math.min(MAX_BUDGET_TOKENS, rounded);
}

function sanitizeBudgets(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    let kept = 0;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!key) continue;
      const budget = clampBudget(value);
      if (budget === null) continue;
      if (kept >= MAX_ENTRIES) {
        log.warn('session context budget prefs truncated at hard cap on read', { cap: MAX_ENTRIES });
        break;
      }
      out[key] = budget;
      kept += 1;
    }
  }
  return out;
}

function normalize(raw: unknown): SessionContextBudgetPrefs {
  if (!raw || typeof raw !== 'object') return { budgets: {} };
  return { budgets: sanitizeBudgets((raw as { budgets?: unknown }).budgets) };
}

const createStore = (filePath: () => string) => createOverrideSettingsFile<SessionContextBudgetPrefs>({
  filePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'session-context-budget',
  maxBytes: 1_048_576,
  preserveUnreadableFile: true,
});

const store = createStore(() => ownerScopedUserDataPath('session-context-budget-prefs.json'));

function readPrefs(): SessionContextBudgetPrefs {
  store.invalidateIfChanged();
  return store.read();
}

export function readSessionContextWindowBudget(sessionId: string): number | null {
  if (!sessionId) return null;
  return readPrefs().budgets[sessionId] ?? null;
}

export function isSessionContextWindowBudgetCustomized(sessionId: string): boolean {
  if (!sessionId) return false;
  return sessionId in readPrefs().budgets;
}

export function writeSessionContextWindowBudget(sessionId: string, tokens: number | null): number | null {
  if (!sessionId) throw new Error('invalid session id');
  const next = tokens === null ? null : clampBudget(tokens);
  if (tokens !== null && next === null) throw new Error('invalid context window budget');
  store.invalidateIfChanged();
  const budgets = { ...store.read().budgets };
  if (next === null) delete budgets[sessionId];
  else budgets[sessionId] = next;
  if (Object.keys(budgets).length > MAX_ENTRIES) throw new Error('session context budget capacity exceeded');
  store.writePatch({ budgets });
  return next;
}

export function pruneSessionContextWindowBudget(sessionId: string): boolean {
  if (!sessionId) return false;
  store.invalidateIfChanged();
  const budgets = store.read().budgets;
  if (!(sessionId in budgets)) return false;
  const next = { ...budgets };
  delete next[sessionId];
  store.writePatch({ budgets: next });
  return true;
}

export function copySessionContextWindowBudget(
  sourceSessionId: string,
  targetSessionId: string,
): number | null {
  const budget = readSessionContextWindowBudget(sourceSessionId);
  if (budget === null) return null;
  return writeSessionContextWindowBudget(targetSessionId, budget);
}

export async function inheritForkBudget(source: string, child: string, assertCurrent: () => void) {
  assertCurrent();
  const file = ownerScopedUserDataPath('session-context-budget-prefs.json');
  const before = store.inspect();
  if (before.status !== 'ready') throw new Error('Session context budget is unreadable');
  if (before.value.budgets[source] === undefined) return null;
  const checkRoot = bindHistoryDirectory(dirname(file));
  const check = () => {
    assertCurrent();
    checkRoot();
    if (ownerScopedUserDataPath('session-context-budget-prefs.json') !== file) throw new Error('Budget owner changed');
  };
  let copied: number | undefined;
  const result = await store.commitAtomic(current => {
    const value = current.value.budgets[source];
    if (value === undefined) return {};
    if (Object.hasOwn(current.value.budgets, child)) throw new Error('Child already has a context budget');
    if (Object.keys(current.value.budgets).length >= MAX_ENTRIES) throw new Error('Session context budget capacity exceeded');
    copied = value;
    return { set: { budgets: { ...current.value.budgets, [child]: value } } };
  }, { expectedRevision: before.revision, assertWritable: check });
  if (copied === undefined) return null;
  check();
  const identity = lstatSync(file, { bigint: true });
  return async () => {
    check();
    await store.commitAtomic(current => {
      const stat = lstatSync(file, { bigint: true });
      if (stat.ino !== identity.ino || stat.dev !== identity.dev || stat.ctimeNs !== identity.ctimeNs
        || current.value.budgets[child] !== copied) return {};
      const budgets = { ...current.value.budgets };
      delete budgets[child];
      return { set: { budgets } };
    }, { expectedRevision: result.revision, assertWritable: check });
  };
}
