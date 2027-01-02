import type { AgentEvent, Maker, PermissionMode, Session } from '@cindy/maker-core';
import { matchSupportedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { eq } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import type { Logger } from '../logger.js';
import { forgetCredentialGrants } from '../remote-agent/executor/credentialGrants.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { withBotPermissionChange } from './botPermissionDispatch.js';
import { invalidateSessionPermissionRecoveries, withSessionPermissionChange } from './sessionPermissionChange.js';
import { isSessionPermissionMode } from './sessionPermissionModes.js';
import type { BatchPermissionGuard } from './sessionBatchPermissionCore.js';

type BroadcastSessionPatched = (sessionId: string, patch: Record<string, unknown>) => void;
type MarkRemoteSettingPersistedInsideHandler = typeof import('../device-link/dispatch.desktop.js').markRemoteSettingPersistedInsideHandler;
type PersistSessionFields = typeof import('../localDb/ipc/sessions.js').persistSessionFields;

export async function commitSessionPermissionModeWith(
  ports: {
    maker: Pick<Maker, 'getSession'>;
    assertPermissionSettingsEditable: (sessionId: string) => Promise<void>;
    broadcastSessionPatched: BroadcastSessionPatched;
    syncBotLinkedLanePermissions: (canonicalSessionId: string) => Promise<void>;
    onBotPermissionChanged: (botId: string) => void;
    markRemoteSettingPersistedInsideHandler: MarkRemoteSettingPersistedInsideHandler;
    log: Logger;
  },
  sessionId: string,
  mode: string,
  remote = false,
  beforeMutation?: () => Promise<void>,
  reportUnsupportedPiPermissionMode = false,
  batch?: BatchPermissionGuard,
) {
  const {
    maker, assertPermissionSettingsEditable, broadcastSessionPatched, syncBotLinkedLanePermissions,
    onBotPermissionChanged, markRemoteSettingPersistedInsideHandler, log,
  } = ports;
  const snapshot = getCurrentDbClientSnapshot();
  const assertOwnerCurrent = () => {
    if (!snapshot || snapshot !== getCurrentDbClientSnapshot()) {
      throwIpcError('PRECONDITION_FAILED', 'Account changed during permission update');
    }
  };
  const commit = async () => {
    await beforeMutation?.();
    assertOwnerCurrent();
    await assertPermissionSettingsEditable(sessionId);
    await beforeMutation?.();
    assertOwnerCurrent();
    const [row] = await snapshot!.client.drizzle.select({
      agentKind: sessions.agentKind,
      permissionMode: sessions.permissionMode,
      scheduledModelBaseline: sessions.scheduledModelBaseline,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    assertOwnerCurrent();
    if (!row) throwIpcError('NOT_FOUND', 'session not found');
    const savedBaseline = parseScheduledModelBaseline(row.scheduledModelBaseline);
    const crossPluginTemp = !!savedBaseline && !savedBaseline.pendingBotProfileVersion
      && (row.agentKind === 'acp') !== (savedBaseline.agentKind === 'acp');
    await beforeMutation?.();
    assertOwnerCurrent();
    const changed = (crossPluginTemp ? savedBaseline.permissionMode : row.permissionMode) !== mode;
    const sess = maker.getSession(sessionId);
    const assertBatchCurrent = () => {
      batch?.assertIdle();
      if (batch && (maker.getSession(sessionId) !== sess || row.permissionMode !== batch.expected.permissionMode ||
          row.agentKind !== batch.expected.agentKind || row.scheduledModelBaseline ||
          (sess && sess.permissionModeState.mode !== batch.expected.permissionMode))) {
        throwIpcError('PRECONDITION_FAILED', 'Task configuration changed');
      }
    };
    if (batch) assertBatchCurrent();
    if (reportUnsupportedPiPermissionMode && !crossPluginTemp && sess?.agentKind === 'pi'
        && sess.getStatus() === 'active' && !sess.hasStartedClosing() && isSessionPermissionMode(mode)
        && matchSupportedPermissionMode(mode, sess.capabilities.permissionModes.map(option => option.id)) === null) {
      throwIpcError('UNSUPPORTED_CAPABILITY', `The live Pi session does not support permission mode '${mode}'.`);
    }
    if (changed) invalidateSessionPermissionRecoveries(sessionId);
    let runtimeChanged = false;
    let changedBotId: string | undefined;
    try {
      if (sess && !crossPluginTemp) {
        if (batch) await sess.setPermissionMode(mode as PermissionMode, assertBatchCurrent);
        else await sess.setPermissionMode(mode as PermissionMode);
        runtimeChanged = true;
      }
      await beforeMutation?.();
      assertOwnerCurrent();
      batch?.assertIdle();
      const saved = batch
        ? await snapshot!.client.tx('bots.persistSessionPermission', { sessionId, mode, expected: batch.expected }, undefined, batch.assertIdle)
        : await snapshot!.client.tx('bots.persistSessionPermission', { sessionId, mode });
      if (!saved.updated) throwIpcError('NOT_FOUND', 'session not found');
      changedBotId = saved.changedBotId;
      assertOwnerCurrent();
    } catch (error) {
      if (runtimeChanged && sess && snapshot === getCurrentDbClientSnapshot()) {
        await sess.setPermissionMode(row.permissionMode as PermissionMode).catch((rollbackError) => {
          log.warn('permission runtime rollback failed', {sessionId, error: String(rollbackError)});
        });
      }
      throw error;
    }
    if (changed) forgetCredentialGrants(sessionId);
    broadcastSessionPatched(sessionId, { permissionMode: mode });
    if (changedBotId) onBotPermissionChanged(changedBotId);
    await syncBotLinkedLanePermissions(sessionId);
    if (remote) {
      const result = {};
      markRemoteSettingPersistedInsideHandler(result);
      return result;
    }
    return true;
  };
  return withBotPermissionChange(sessionId, () => withSessionPermissionChange(sessionId,
    batch ? () => batch.run(commit) : commit));
}

export function createSetSessionPermissionMode(ports: {
  commitSessionPermissionMode: (sessionId: string, mode: string, remote?: boolean) => Promise<unknown>;
}) {
  const { commitSessionPermissionMode } = ports;
  return async (sessionId: unknown, mode: unknown) => {
    if (typeof sessionId !== 'string' || typeof mode !== 'string') {
      throwIpcError('INVALID_PARAMS', 'sessionId + mode required');
    }
    if (!isSessionPermissionMode(mode)) {
      throwIpcError('INVALID_PARAMS', 'invalid permission mode');
    }
    return commitSessionPermissionMode(sessionId, mode, isDeviceLinkInvoke());
  };
}

export function createSetSessionPlanMode(ports: {
  maker: Pick<Maker, 'getSession'>;
  assertPermissionSettingsEditable: (sessionId: string) => Promise<void>;
  persistSessionFields: PersistSessionFields;
  markRemoteSettingPersistedInsideHandler: MarkRemoteSettingPersistedInsideHandler;
  log: Logger;
}) {
  const { maker, assertPermissionSettingsEditable, persistSessionFields, markRemoteSettingPersistedInsideHandler, log } = ports;
  return async (sessionId: unknown, enabled: unknown) => {
    if (typeof sessionId !== 'string' || typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
    }
    const snapshot = getCurrentDbClientSnapshot();
    const remote = isDeviceLinkInvoke();
    const assertOwnerCurrent = () => {
      if (!snapshot || snapshot !== getCurrentDbClientSnapshot())
        throwIpcError('PRECONDITION_FAILED', 'Account changed during Plan update');
    };
    return withSessionPermissionChange(sessionId, async () => {
      assertOwnerCurrent();
      await assertPermissionSettingsEditable(sessionId);
      assertOwnerCurrent();
      const [row] = await snapshot!.client.drizzle.select({planModeEnabled: sessions.planModeEnabled})
        .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      assertOwnerCurrent();
      if (!row) throwIpcError('NOT_FOUND', 'session not found');
      const changed = !!row.planModeEnabled !== enabled;
      const sess = maker.getSession(sessionId);
      if (changed) invalidateSessionPermissionRecoveries(sessionId);
      try {
        if (sess) await sess.setPlanMode(enabled);
        assertOwnerCurrent();
        if (maker.getSession(sessionId) !== sess) throwIpcError('PRECONDITION_FAILED', 'Session changed during Plan update');
        await persistSessionFields(sessionId, {planModeEnabled: enabled});
        assertOwnerCurrent();
      } catch (error) {
        if (sess && snapshot === getCurrentDbClientSnapshot() && maker.getSession(sessionId) === sess) {
          await sess.setPlanMode(!!row.planModeEnabled).catch((rollbackError) => {
            log.warn('Plan runtime rollback failed', {sessionId, error: String(rollbackError)});
          });
        }
        throw error;
      }
      if (changed) forgetCredentialGrants(sessionId);
      if (remote) {
        const result = {};
        markRemoteSettingPersistedInsideHandler(result);
        return result;
      }
    });
  };
}

export function persistAgentPlanModeChangeWith(
  ports: {
    ownerDb: ReturnType<typeof getCurrentDbClientSnapshot>;
    sessionBindings: { getSession(sessionId: string): unknown };
    persistSessionFields: PersistSessionFields;
    log: Logger;
  },
  session: Pick<Session, 'id' | 'getPlanMode'>,
  event: AgentEvent,
): void {
  const { ownerDb, sessionBindings, persistSessionFields, log } = ports;
  const enabled = (event.data as { enabled?: unknown })?.enabled;
  if (typeof enabled === 'boolean') {
    void withSessionPermissionChange(session.id, async () => {
      if (!ownerDb || ownerDb !== getCurrentDbClientSnapshot()
        || sessionBindings.getSession(session.id) !== session
        || session.getPlanMode() !== enabled) return;
      await persistSessionFields(session.id, {planModeEnabled: enabled});
    }).catch((error) => log.warn('persist plan_mode_changed failed', {sessionId: session.id, error: String(error)}));
  }
}
