import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { sanitizeModelGroupSelection, type ModelGroupDeferredChoice, type ModelGroupSelection } from '../../shared/modelGroups.js';
import { sanitizeModelGroupDeferredChoice, sanitizeTaskEffortLevel, type AppliedModelGroupBinding } from '../model-groups/sessionBindings.js';
import { sanitizePendingRemoteModelChoice } from '../maker-ipc/pendingRemoteModelChoice.js';
import type { PendingAgentSwitchIntent } from '../maker-ipc/sessionAgentSwitchHandler.js';
import type { ScheduledBaselinePermissionMode } from '../../shared/scheduledModelBaseline.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { DbClient } from './client/DbClient.js';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';
import { sessions } from './schema.js';

export type SessionModelChoice =
  | { kind: 'manual'; intent: PendingAgentSwitchIntent }
  | { kind: 'route'; selection: ModelGroupSelection; options: ModelGroupDeferredChoice }
  | { kind: 'applied'; binding: AppliedModelGroupBinding | null };

export interface StoredSessionModelChoice {
  raw: string;
  revision: string;
  choice: SessionModelChoice;
}

export interface SessionModelChoiceCommit {
  expected: string;
  binding: AppliedModelGroupBinding | null;
  scheduledBaseline?: string | null;
  permissionMode?: ScheduledBaselinePermissionMode;
}

function encode(choice: SessionModelChoice, revision: string = randomUUID()): string {
  return JSON.stringify({ schema: 1, revision, ...choice });
}

export function parseSessionModelChoice(raw: string | null): StoredSessionModelChoice | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (data?.schema !== 1 || typeof data.revision !== 'string') return null;
    const { kind, revision } = data;
    if (kind === 'manual') {
      const intent = sanitizePendingRemoteModelChoice(data.intent);
      return intent ? { raw, revision, choice: { kind, intent } } : null;
    }
    if (kind === 'route') {
      const selection = sanitizeModelGroupSelection(data.selection);
      const options = sanitizeModelGroupDeferredChoice(data.options);
      return selection && options ? { raw, revision, choice: { kind, selection, options } } : null;
    }
    if (kind === 'applied') {
      if (data.binding === null) return { raw, revision, choice: { kind, binding: null } };
      const selection = sanitizeModelGroupSelection(data.binding?.selection);
      const pickedKey = data.binding?.pickedKey;
      if (!selection || typeof pickedKey !== 'string' || !pickedKey) return null;
      const binding: AppliedModelGroupBinding = { selection, pickedKey };
      const options = data.binding.options;
      if (typeof options?.taskEffort === 'boolean') {
        const level = options.taskEffort && sanitizeTaskEffortLevel(options.taskEffortLevel);
        binding.options = { taskEffort: options.taskEffort, ...(level ? { taskEffortLevel: level } : {}) };
      }
      return { raw, revision, choice: { kind, binding } };
    }
    return null;
  } catch {
    return null;
  }
}

export function sessionChoicePredicate(sessionId: string, expected?: string | null) {
  return and(
    eq(sessions.id, sessionId),
    eq(sessions.status, 'active'),
    expected === null ? isNull(sessions.pendingModelChoice)
      : expected === undefined ? undefined : eq(sessions.pendingModelChoice, expected),
  );
}

// This value and its matching predicate go into the same UPDATE as the runtime route.
export function landedModelChoice(commit: SessionModelChoiceCommit): string {
  const current = parseSessionModelChoice(commit.expected);
  assertModelChoiceCurrent(current !== null && current.choice.kind !== 'applied');
  return encode({ kind: 'applied', binding: commit.binding }, current.revision);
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
): Promise<void> {
  const record = await store.read(sessionId);
  if (record?.choice.kind !== 'applied') return;
  applyBinding(record.choice.binding);
  await store.clear(sessionId, record.raw);
}

export function createSessionModelChoiceStore(db: () => Pick<DbClient, 'drizzle'>) {
  return {
    async read(sessionId: string): Promise<StoredSessionModelChoice | null> {
      const [row] = await db().drizzle.select({ raw: sessions.pendingModelChoice }).from(sessions)
        .where(sessionChoicePredicate(sessionId)).limit(1);
      return parseSessionModelChoice(row?.raw ?? null);
    },
    async write(sessionId: string, choice: SessionModelChoice, expected?: string) {
      const intent = choice.kind === 'manual' ? sanitizePendingRemoteModelChoice(choice.intent) : undefined;
      if (choice.kind === 'manual' && !intent) throwIpcError('INVALID_PARAMS', 'Invalid pending model choice');
      const raw = encode(intent ? { kind: 'manual', intent } : choice);
      invalidateSessionGetFlight(sessionId);
      let result: { changes: number };
      try {
        result = await db().drizzle.update(sessions).set({ pendingModelChoice: raw })
          .where(sessionChoicePredicate(sessionId, expected)).run();
      } finally {
        invalidateSessionGetFlight(sessionId);
      }
      assertModelChoiceCurrent(result.changes === 1);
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
      assertModelChoiceCurrent(result.changes === 1);
    },
    async clear(sessionId: string, expected: string): Promise<boolean> {
      invalidateSessionGetFlight(sessionId);
      let result: { changes: number };
      try {
        result = await db().drizzle.update(sessions).set({ pendingModelChoice: null })
          .where(sessionChoicePredicate(sessionId, expected)).run();
      } finally {
        invalidateSessionGetFlight(sessionId);
      }
      return result.changes === 1;
    },
  };
}
