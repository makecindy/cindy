import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { sanitizeModelGroupSelection, type ModelGroupDeferredChoice, type ModelGroupSelection } from '../../shared/modelGroups.js';
import { sanitizeModelGroupDeferredChoice, sanitizeTaskEffortLevel, type AppliedModelGroupBinding } from '../model-groups/sessionBindings.js';
import { sanitizePendingManualModelChoice } from '../maker-ipc/pendingRemoteModelChoice.js';
import type { PendingAgentSwitchIntent } from '../maker-ipc/sessionAgentSwitchHandler.js';
import type { ScheduledBaselinePermissionMode } from '../../shared/scheduledModelBaseline.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { DbClient } from './client/DbClient.js';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';
import { sessions } from './schema.js';

export type SessionModelChoice = { userSelected?: true } & (
  | { kind: 'manual'; intent: PendingAgentSwitchIntent }
  | { kind: 'route'; selection: ModelGroupSelection; options: ModelGroupDeferredChoice }
  | { kind: 'applied'; binding: AppliedModelGroupBinding | null; codexSourceReselection?: StoredCodexSourceReselection }
);

export interface StoredCodexSourceReselection {
  dataOwnerId: string;
  model: string;
  accountId: string;
  accountProvider: string;
  nativeSessionId: string | null;
}

export interface StoredSessionModelChoice {
  raw: string;
  revision: string;
  choice: SessionModelChoice;
}

export interface SessionModelChoiceCommit {
  superseded?: true;
  expected: string;
  binding: AppliedModelGroupBinding | null;
  scheduledBaseline?: string | null;
  permissionMode?: ScheduledBaselinePermissionMode;
  codexSourceReselection?: StoredCodexSourceReselection;
}

function encode(choice: SessionModelChoice, revision: string = randomUUID()): string {
  return JSON.stringify({ schema: 1, revision, ...choice });
}

const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;

function parseCodexSourceReselection(value: unknown): StoredCodexSourceReselection | undefined {
  if (!value || typeof value !== 'object') return;
  const { dataOwnerId, model, accountId, accountProvider, nativeSessionId } = value as Record<string, unknown>;
  if (validId(dataOwnerId) && validId(model) && validId(accountId) && validId(accountProvider) && accountProvider !== 'openai'
    && (nativeSessionId === null || validId(nativeSessionId))) {
    return { dataOwnerId, model, accountId, accountProvider, nativeSessionId };
  }
}

export function parseSessionModelChoice(raw: string | null): StoredSessionModelChoice | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (data?.schema !== 1 || typeof data.revision !== 'string') return null;
    const { kind, revision } = data;
    const origin = data.userSelected === true ? { userSelected: true as const } : {};
    if (kind === 'manual') {
      const intent = sanitizePendingManualModelChoice(data.intent);
      return intent ? { raw, revision, choice: { ...origin, kind, intent } } : null;
    }
    if (kind === 'route') {
      const selection = sanitizeModelGroupSelection(data.selection);
      const options = sanitizeModelGroupDeferredChoice(data.options);
      return selection && options ? { raw, revision, choice: { ...origin, kind, selection, options } } : null;
    }
    if (kind === 'applied') {
      if (data.binding === null) {
        const codexSourceReselection = parseCodexSourceReselection(data.codexSourceReselection);
        return { raw, revision, choice: { ...origin, kind, binding: null, ...(codexSourceReselection ? { codexSourceReselection } : {}) } };
      }
      const selection = sanitizeModelGroupSelection(data.binding?.selection);
      const pickedKey = data.binding?.pickedKey;
      if (!selection || typeof pickedKey !== 'string' || !pickedKey) return null;
      const binding: AppliedModelGroupBinding = { selection, pickedKey };
      const options = data.binding.options;
      if (typeof options?.taskEffort === 'boolean') {
        const level = options.taskEffort && sanitizeTaskEffortLevel(options.taskEffortLevel);
        binding.options = { taskEffort: options.taskEffort, ...(level ? { taskEffortLevel: level } : {}) };
      }
      return { raw, revision, choice: { ...origin, kind, binding } };
    }
    return null;
  } catch {
    return null;
  }
}

function expectedChoiceClause(expected?: string | null) {
  return expected === null ? isNull(sessions.pendingModelChoice)
    : expected === undefined ? undefined : eq(sessions.pendingModelChoice, expected);
}

export function sessionChoicePredicate(sessionId: string, expected?: string | null) {
  return and(eq(sessions.id, sessionId), eq(sessions.status, 'active'), expectedChoiceClause(expected));
}

function stagedSessionChoicePredicate(sessionId: string, expected?: string | null) {
  return and(eq(sessions.id, sessionId), inArray(sessions.status, ['active', 'archived']), expectedChoiceClause(expected));
}

export function landedModelChoice(commit: SessionModelChoiceCommit): string {
  const current = parseSessionModelChoice(commit.expected);
  assertModelChoiceCurrent(current !== null && current.choice.kind !== 'applied');
  const reselection = parseCodexSourceReselection(commit.codexSourceReselection);
  if (commit.codexSourceReselection) {
    assertModelChoiceCurrent(commit.binding === null && current.choice.kind === 'manual'
      && current.choice.intent.reselectBuiltinCodexSource === true && reselection?.model === current.choice.intent.model);
  }
  return encode({
    kind: 'applied', binding: commit.binding,
    ...(current.choice.userSelected && !commit.superseded ? { userSelected: true as const } : {}),
    ...(reselection ? { codexSourceReselection: reselection } : {}),
  }, current.revision);
}

export function landedModelChoiceFields(commit: SessionModelChoiceCommit) {
  return {
    pendingModelChoice: landedModelChoice(commit),
    scheduledModelBaseline: null,
    ...(commit.permissionMode !== undefined ? { permissionMode: commit.permissionMode } : {}),
  };
}

export function sessionChoiceCommitPredicate(sessionId: string, commit: SessionModelChoiceCommit) {
  return and(sessionChoicePredicate(sessionId, commit.expected),
    commit.scheduledBaseline === undefined ? undefined : commit.scheduledBaseline === null
      ? isNull(sessions.scheduledModelBaseline) : eq(sessions.scheduledModelBaseline, commit.scheduledBaseline));
}

export function assertModelChoiceCurrent(updated: boolean): asserts updated {
  if (!updated) throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed; retry with the latest selection');
}

export async function finalizeAppliedSessionModelChoice(
  store: Pick<ReturnType<typeof createSessionModelChoiceStore>, 'read' | 'clear'>,
  sessionId: string,
  applyBinding: (binding: SessionModelChoiceCommit['binding']) => void,
  knownChoice?: StoredSessionModelChoice,
  onUserChoice?: (sessionId: string, expected: string, reselection?: StoredCodexSourceReselection) => Promise<void>,
): Promise<void> {
  const record = await store.read(sessionId);
  if (knownChoice) assertModelChoiceCurrent(record?.raw === knownChoice.raw);
  if (record?.choice.kind !== 'applied') return;
  applyBinding(record.choice.binding);
  if (record.choice.userSelected && onUserChoice) {
    await onUserChoice(sessionId, record.raw, record.choice.codexSourceReselection);
  }
  if (record.choice.codexSourceReselection) return;
  assertModelChoiceCurrent(await store.clear(sessionId, record.raw));
}

export function createSessionModelChoiceStore(db: () => Pick<DbClient, 'drizzle'>) {
  const assertUpdated = async (sessionId: string, updated: boolean, landing: boolean) => {
    if (updated) return;
    const [row] = await db().drizzle.select({ status: sessions.status }).from(sessions)
      .where(eq(sessions.id, sessionId)).limit(1);
    if (!row || row.status === 'deleted') throwIpcError('NOT_FOUND', 'Task not found');
    if (landing && row.status === 'archived') {
      throwIpcError('PRECONDITION_FAILED', 'Restore the archived task before applying its model choice');
    }
    assertModelChoiceCurrent(false);
  };
  const replaceChoice = async (
    client: Pick<DbClient, 'drizzle'>, sessionId: string, expected: string | null | undefined, next: string | null,
  ) => {
    invalidateSessionGetFlight(sessionId);
    try {
      const result = await client.drizzle.update(sessions).set({ pendingModelChoice: next })
        .where(stagedSessionChoicePredicate(sessionId, expected)).run();
      return result.changes === 1;
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
  };
  return {
    async read(sessionId: string): Promise<StoredSessionModelChoice | null> {
      const [row] = await db().drizzle.select({ raw: sessions.pendingModelChoice }).from(sessions)
        .where(stagedSessionChoicePredicate(sessionId)).limit(1);
      return parseSessionModelChoice(row?.raw ?? null);
    },
    async write(sessionId: string, choice: SessionModelChoice, expected?: string | null) {
      const intent = choice.kind === 'manual' ? sanitizePendingManualModelChoice(choice.intent) : undefined;
      if (choice.kind === 'manual' && !intent) throwIpcError('INVALID_PARAMS', 'Invalid pending model choice');
      const blocked = intent?.blockedLocalInputClientId && choice.kind === 'manual'
        && expected && choice.intent.persistedModelChoice === expected ? parseSessionModelChoice(expected) : null;
      const raw = encode(intent ? { kind: 'manual', intent, ...(choice.userSelected ? { userSelected: true as const } : {}) } : choice,
        blocked?.choice.kind === 'manual' ? blocked.revision : undefined);
      await assertUpdated(sessionId, await replaceChoice(db(), sessionId, expected, raw), false);
      return raw;
    },
    async commit(sessionId: string, commit: SessionModelChoiceCommit) {
      invalidateSessionGetFlight(sessionId);
      let result: { changes: number };
      try {
        result = await db().drizzle.update(sessions).set(landedModelChoiceFields(commit))
          .where(sessionChoiceCommitPredicate(sessionId, commit)).run();
      } finally {
        invalidateSessionGetFlight(sessionId);
      }
      await assertUpdated(sessionId, result.changes === 1, true);
    },
    async clear(sessionId: string, expected: string, publish?: () => boolean): Promise<boolean> {
      const client = db();
      if (!await replaceChoice(client, sessionId, expected, null)) return false;
      if (!publish) return true;
      let published = false;
      try {
        published = publish();
        return published;
      } finally {
        if (!published) await replaceChoice(client, sessionId, null, expected);
      }
    },
  };
}
