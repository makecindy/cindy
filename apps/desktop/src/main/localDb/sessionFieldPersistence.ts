import { assertModelChoiceCurrent, landedModelChoiceFields, sessionChoiceCommitPredicate, type SessionModelChoiceCommit } from './sessionModelChoice.js';
import { eq } from 'drizzle-orm';
import { isPluginEngineKind, normalizeDbAgentKind } from '../../shared/agentKindConversion';
import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import {
  readSessionContextWindowBudget,
  writeSessionContextWindowBudget,
} from '../maker-host/session-context-budget-store.js';
import { getDbClient } from './client/current';
import { persistableSessionEffort, projectSessionRuntimeFields, sessionPatchToRow } from './mapper';
import { sessions } from './schema';

type OwnerScope = ReturnType<typeof import('../device-link/broadcast-tap.js').captureDataOwnerBroadcastScope> | null;

export interface SessionFieldPersistencePorts {
  captureOwnerScope: () => OwnerScope;
  isOwnerScopeCurrent: (scope: OwnerScope) => boolean;
  broadcastSessionPatched: (sessionId: string, patch: Record<string, unknown>, ownerScope?: OwnerScope) => void;
  notifyLiveRoute?: (
    sessionId: string,
    route: { providerId?: string | null },
    isCurrent?: () => boolean,
  ) => void;
  applyContextWindowBudget: () => import('./ipc/sessions.js').RegisterSessionIpcOpts['applyContextWindowBudget'];
}


export const REMOTE_PERSIST_FIELDS = new Set([
  'model',
  'providerId',
  'effort',
  'permissionMode',
  'fastMode',
  'planModeEnabled',
  'extraDirs',
  'writableDirs',
  'contextWindowBudget',
]);

export interface PersistSessionFieldsOptions {
  allowEmptyEffort?: boolean;
  beforeDirectoryCommit?: () => void;
  assertCurrent?: () => void;
  assertDeliveryCurrent?: () => void;
  modelChoiceCommit?: SessionModelChoiceCommit;
}

export async function persistSessionFieldsWith(
  ports: SessionFieldPersistencePorts,
  sessionId: string,
  patch: Record<string, unknown>,
  options?: PersistSessionFieldsOptions,
): Promise<void> {
  if (options?.beforeDirectoryCommit && (options.modelChoiceCommit ||
      Object.keys(patch).some(key => key !== 'extraDirs' && key !== 'writableDirs'))) {
    throw new Error('Expected only a directory grant update');
  }
  const { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched } = ports;
  const registeredSessionIpcOpts = { get applyContextWindowBudget() { return ports.applyContextWindowBudget(); } };
  const ownerScope = captureOwnerScope();
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) {
    if (REMOTE_PERSIST_FIELDS.has(k)) clean[k] = patch[k];
  }
  if (Object.prototype.hasOwnProperty.call(clean, 'effort')) {
    const persistableEffort = options?.allowEmptyEffort && clean.effort === ''
      ? ''
      : persistableSessionEffort(clean.effort);
    if (persistableEffort === undefined) delete clean.effort;
    else clean.effort = persistableEffort;
  }
  if (Object.prototype.hasOwnProperty.call(clean, 'contextWindowBudget')) {
    const normalized = normalizeContextWindowBudget(clean.contextWindowBudget);
    if (normalized === null && clean.contextWindowBudget !== null) {
      console.warn('[sessions] dropping invalid mirrored context window budget', {
        sessionId,
        value: clean.contextWindowBudget,
      });
      delete clean.contextWindowBudget;
    } else {
      clean.contextWindowBudget = normalized;
    }
  }
  if (Object.keys(clean).length === 0) return;
  const client = getDbClient();
  const db = client.drizzle;
  const hasBudgetChange = clean.contextWindowBudget !== undefined;
  const previousContextWindowBudget: number | null = hasBudgetChange
    ? readSessionContextWindowBudget(sessionId)
    : null;
  const rowPatch = { ...clean };
  delete rowPatch.contextWindowBudget;
  const setObj = sessionPatchToRow(rowPatch as Parameters<typeof sessionPatchToRow>[0], {
    bumpUpdatedAt: false,
    allowEmptyEffort: options?.allowEmptyEffort,
  });
  const commit = options?.modelChoiceCommit;
  if (commit) Object.assign(setObj, landedModelChoiceFields(commit));
  const sqlCommitted = Object.keys(setObj).length > 0;
  if (sqlCommitted) {
    const update = db.update(sessions).set(setObj)
      .where(commit ? sessionChoiceCommitPredicate(sessionId, commit) : eq(sessions.id, sessionId));
    if (options?.beforeDirectoryCommit || options?.assertCurrent) {
      const { sql, params } = update.toSQL();
      const result = await client.exec(sql, params, () => {
        options.assertCurrent?.();
        options.beforeDirectoryCommit?.();
      });
      if (commit) assertModelChoiceCurrent(result.changes === 1);
    } else if (commit) assertModelChoiceCurrent((await update.run()).changes === 1);
    else await update;
  } else if (!hasBudgetChange) {
    return;
  }
  const assertDelivery = () => (options?.assertDeliveryCurrent ?? options?.assertCurrent)?.();
  if (sqlCommitted) assertDelivery();
  else options?.assertCurrent?.();
  const budgetOnlyPatch = Object.keys(rowPatch).length === 0;
  const budgetScopeCurrent = isOwnerScopeCurrent(ownerScope);
  let budgetWritten = false;
  let nextContextWindowBudget: number | null = null;
  if (hasBudgetChange && budgetScopeCurrent) {
    try {
      options?.assertCurrent?.();
      nextContextWindowBudget = writeSessionContextWindowBudget(
        sessionId, (clean.contextWindowBudget as number | null) ?? null,
      );
      budgetWritten = true;
    } catch (error) {
      if (budgetOnlyPatch) throw error;
      assertDelivery();
      console.warn('[sessions] write context window budget failed; other fields already saved', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      delete clean.contextWindowBudget;
    }
  }
  let runtimeProjection = {};
  if (['model', 'providerId', 'effort', 'fastMode'].some((key) => key in clean)) {
    const [row] = await db.select({
      id: sessions.id, agentKind: sessions.agentKind, model: sessions.model,
      agentDeviceId: sessions.agentDeviceId,
      providerId: sessions.providerId, effort: sessions.effort, fastMode: sessions.fastMode,
      scheduledModelBaseline: sessions.scheduledModelBaseline,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (row?.scheduledModelBaseline) {
      runtimeProjection = projectSessionRuntimeFields({
        ...row,
        agentKind: (isPluginEngineKind(row.agentKind) ? row.agentKind : normalizeDbAgentKind(row.agentKind)) as Parameters<typeof projectSessionRuntimeFields>[0]['agentKind'],
      });
    }
  }
  assertDelivery();
  if (isOwnerScopeCurrent(ownerScope)) {
    if (Object.prototype.hasOwnProperty.call(clean, 'providerId')) {
      ports.notifyLiveRoute?.(
        sessionId,
        { providerId: (clean.providerId as string | null | undefined) ?? null },
        () => isOwnerScopeCurrent(ownerScope),
      );
    }
    broadcastSessionPatched(sessionId, {
      ...clean,
      ...(commit?.permissionMode !== undefined ? { permissionMode: commit.permissionMode } : {}),
      ...runtimeProjection,
    }, ownerScope);
  }
  if (budgetWritten && budgetScopeCurrent && isOwnerScopeCurrent(ownerScope)
    && registeredSessionIpcOpts.applyContextWindowBudget) {
    try {
      await registeredSessionIpcOpts.applyContextWindowBudget(sessionId, {
        previous: previousContextWindowBudget,
        next: nextContextWindowBudget,
      });
    } catch (error) {
      console.warn('[sessions] remote context window budget apply failed; takes effect on next start', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
