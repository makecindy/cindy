import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import type { createLiziMcpProviders } from '@cindy/mcps';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { isSharedGuestTurnActive } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks } from '../../../desktop/src/main/localDb/schema.js';
import { setTaskResponsibility } from '../../../desktop/src/main/maker-ipc/botTaskResponsibility.js';
import { captureAgentRequest } from '../../../desktop/src/main/maker-ipc/forwardedRequest.js';
import { readSessionSenderMessageAnchor } from '../../../desktop/src/main/maker-ipc/senderMessageAnchor.js';
import {
  assertTaskActionCurrent,
  captureTaskActionDeliveryGuard,
  copyLocalTaskActionDeliveryBaseline,
  readTaskActionDispatchReceipt,
  type TaskActionDeliveryGuard,
} from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { buildSessionCreatedBy } from '../../../desktop/src/shared/sessionOrigin.js';
import { remoteSessionCreationSchema } from '../../../desktop/src/shared/remoteSessionCreation.js';
import type { SessionHandoffSendParams } from '../../../desktop/src/main/maker-ipc/sessionHandoffCore.js';
import type { createHostGroupToolAuthority } from './group-execution-local.js';
import type { createHostSessionHandoff } from './session-handoff.js';

type Helper = NonNullable<Parameters<typeof createLiziMcpProviders>[0]['xdtHelper']>;
type Send = NonNullable<Helper['sendToSession']>;

export function createHostGroupTaskTool(ports: {
  activeInput(sessionId: string): string | undefined;
  isActiveInputAccountScoped?(sessionId: string): boolean;
  provenance(sessionId: string): Parameters<typeof captureAgentRequest>[2];
  isTaskCardOpener(sessionId: string, targetSessionId: string): boolean;
  noteTaskReturn(taskId: string, openerTaskId: string, inputClientId?: string | null): void;
  handoff(): ReturnType<typeof createHostSessionHandoff> | null;
  authority: ReturnType<typeof createHostGroupToolAuthority>;
  deviceId(): string | null;
  readSource(sessionId: string): Promise<{ title: string; projectDir?: string | null; workingDir?: string | null;
    workspaceKind?: string | null; permissionMode?: string | null; agentKind?: string | null; model?: string | null } | null | undefined>;
  authorizeOrdinarySessionSend?(targetSessionId: string, callerSessionId?: string): Promise<{ allowed: true } | { allowed: false; errorCode: 'NOT_AUTHORIZED'; message: string }>;
}): Send {
  return async ({
    dispatcherSessionId,
    device,
    targetSessionId: target,
    message,
    delivery: requestedDelivery,
    silent,
    idempotencyKey: _idempotencyKey,
    signal,
    onLocalSessionAllocationChanged,
    filePaths: _filePaths,
    expiresAtMs: _expiresAtMs,
    ...options
  }) => {
    if (signal?.aborted) {
      return { ok: false, errorCode: 'REQUEST_CANCELLED', message: 'Task creation cancelled by caller.' } as const;
    }
    const unavailable = { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Group task handoff is unavailable.' } as const;
    if (!dispatcherSessionId) return unavailable;
    if (device && device !== 'local' && device !== ports.deviceId()) {
      if (target) return unavailable;
      return { ok: false, errorCode: 'REMOTE_UNSUPPORTED',
        message: '当前宿主尚不支持作为发起端在其它电脑上创建任务。任务没有创建，重连或升级目标电脑均无效。' } as const;
    }
    const input = ports.activeInput(dispatcherSessionId);
    const handoff = ports.handoff();
    if (!handoff || target === dispatcherSessionId) return unavailable;
    if (target && ports.authorizeOrdinarySessionSend) {
      const auth = await ports.authorizeOrdinarySessionSend(target, dispatcherSessionId);
      if (!auth.allowed) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: auth.message } as const;
      }
    }
    const returningResult = !input && Boolean(target && ports.isTaskCardOpener(dispatcherSessionId, target));
    const taskAction = captureTaskActionDeliveryGuard();
    const privateCallerCurrent = () => ports.isActiveInputAccountScoped?.(dispatcherSessionId) === true &&
      !isSessionSharedTaskActive(dispatcherSessionId) && !isSharedGuestTurnActive(dispatcherSessionId);
    const privateTopic = !input && !returningResult && target && taskAction && privateCallerCurrent()
      ? await handoff.capturePrivateTopicDelivery(dispatcherSessionId, target).catch(() => null) : null;
    if (!input && !returningResult && !privateTopic) return unavailable;
    const dispatchReceipt = readTaskActionDispatchReceipt(target, dispatcherSessionId);
    const proof = input ? await ports.authority.authorizeOwnerAction(dispatcherSessionId, input).catch(() => null) : null;
    if (input && !proof) return unavailable;
    const assertGroupCurrent = () => {
      if (!proof) return;
      if (ports.activeInput(dispatcherSessionId) !== input) throw ports.authority.deny();
      proof.assertCurrent();
    };
    let lastVerified = Date.now();
    const guard: TaskActionDeliveryGuard = async () => {
      assertGroupCurrent();
      await taskAction?.();
      if (proof && Date.now() - lastVerified >= 2_000) { await proof.refresh(); lastVerified = Date.now(); }
      assertGroupCurrent();
    };
    if (!proof && taskAction) copyLocalTaskActionDeliveryBaseline(guard, taskAction);
    const source = await ports.readSource(dispatcherSessionId);
    if (!source) return { ok: false, errorCode: 'NOT_FOUND', message: 'The group task is no longer available.' };
    if (returningResult || privateTopic) await assertTaskActionCurrent();
    await guard();
    const id = target ?? randomUUID();
    const provenance = ports.provenance(dispatcherSessionId);
    const dbDrizzle = getCurrentDbClientSnapshot()?.client.drizzle;
    const [forwarded, senderMessageClientId, [senderBotRow]] = await Promise.all([
      captureAgentRequest(dispatcherSessionId, message, provenance, async () => [], !returningResult, false, id),
      readSessionSenderMessageAnchor(dbDrizzle, dispatcherSessionId, {
        candidateClientIds: [input, provenance?.clientId],
      }),
      dbDrizzle
        ? dbDrizzle
          .select({ botId: botSessionLinks.botId, botName: botProfiles.displayName })
          .from(botSessionLinks)
          .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
          .where(and(
            eq(botSessionLinks.sessionId, dispatcherSessionId),
            isNull(botSessionLinks.archivedAt),
            inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
            ne(botProfiles.status, 'deleting'),
          ))
          .limit(1)
          .catch(() => [])
        : Promise.resolve([]),
    ]);
    const senderBotId = senderBotRow?.botId ?? undefined;
    const senderBotName = senderBotId ? (senderBotRow?.botName || senderBotId) : undefined;
    const ownerScope = !target && senderBotId && !isAppSessionBoundaryPending() ? activeOwnerScopeKey() : null;
    const ownerRoot = ownerScope ? ownerScopedUserDataPath() : null;
    let created: Extract<Awaited<ReturnType<typeof handoff.create>>, { ok: true }> | undefined;
    if (!target) {
      const agent = source.agentKind === 'cc' ? 'claude-code' : source.agentKind;
      const storedAgent = agent === 'claude-code' || agent === 'codex' || agent === 'pi' ? agent : undefined;
      const parsed = remoteSessionCreationSchema.safeParse({
        ...options, title: options.title?.trim() || normalizeAutoTitle(message),
        ...(options.agentKind === undefined && storedAgent ? { agentKind: storedAgent } : {}),
        ...(options.model === undefined && (!options.agentKind || options.agentKind === storedAgent) && source.model ? { model: source.model } : {}),
        projectDir: options.projectDir !== undefined ? options.projectDir : source.projectDir ?? null,
        permissionMode: permissionModeOrAsk(source.permissionMode),
      });
      if (!parsed.success) return { ok: false, errorCode: 'INVALID_ARGS', message: 'Invalid group task target.' };
      if (signal?.aborted) {
        return { ok: false, errorCode: 'REQUEST_CANCELLED', message: 'Task creation cancelled by caller.' } as const;
      }
      const result = await handoff.create(id, parsed.data, guard, {
        createdBySession: buildSessionCreatedBy({
          sessionId: dispatcherSessionId,
          title: source.title,
          botId: senderBotId,
          botName: senderBotName,
          groupId: senderBotId ? undefined : proof?.sourceGroup?.groupId,
          groupName: proof?.sourceGroup?.name,
          messageClientId: senderMessageClientId,
        }) ?? undefined,
        ...(signal ? { signal } : {}),
        ...(onLocalSessionAllocationChanged ? { onLocalSessionAllocationChanged } : {}),
      });
      if (!result.ok) {
        const errorCode =
          result.errorCode === 'DELIVERY_UNKNOWN' ||
          result.errorCode === 'WORKTREE_UNAVAILABLE' ||
          result.errorCode === 'REQUEST_CANCELLED'
            ? result.errorCode
            : 'INVALID_ARGS';
        return {
          ok: false,
          errorCode,
          message: result.message,
          ...(result.errorCode === 'DELIVERY_UNKNOWN' ? { recoverySessionId: id } : {}),
        };
      }
      created = result;
      if (senderBotId && ownerScope && ownerRoot) {
        const assertScopeCurrent = () => {
          if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) throw new Error('OWNER_SCOPE_CHANGED');
        };
        await setTaskResponsibility(ownerRoot, senderBotId, id, true, assertScopeCurrent, { created: true }).catch(() => undefined);
      }
    }
    try {
      const delivery: SessionHandoffSendParams = {
        targetSessionId: id, ...forwarded, clientId: randomUUID(),
        ...(created ? { handoffFirstInput: true as const } : {}),
        ...(target && requestedDelivery === 'steer' ? { delivery: 'steer' as const } : {}),
        origin: { kind: 'session', senderSessionId: dispatcherSessionId, senderSessionTitle: source.title, displayText: message,
          ...(senderMessageClientId ? { senderMessageClientId } : {}),
          ...(proof?.sourceGroup ? { sourceGroup: proof.sourceGroup } : {}),
          ...(dispatchReceipt ? { dispatchReceipt } : {}) },
        taskActionDeliveryGuard: guard, resumeWithStoredPermissionMode: true,
        ...(silent === true
          ? {
              silent: true,
              ...(!target
                ? {
                    quietArchiveOnSilentComplete: {
                      startedAtMs: Date.now(),
                      createdForSilentDispatch: true,
                    },
                  }
                : {}),
            }
          : {}),
      };
      const opening = created;
      if (privateTopic) {
        await assertTaskActionCurrent();
        if (!privateCallerCurrent()) return unavailable;
      }
      const result = opening && input
        ? await handoff.sendFirstGroupTaskInput(delivery, () =>
          ports.authority.reportTaskCreated(dispatcherSessionId, input, {
            taskId: id,
            title: opening.targetTitle ?? normalizeAutoTitle(message),
            deviceId: null,
            ...(silent === true ? { silent: true } : {}),
          }))
        : privateTopic ? await handoff.sendPrivateTopic(delivery, privateTopic) : await handoff.send(delivery);
      if (result.ok && returningResult && target) {
        ports.noteTaskReturn(dispatcherSessionId, target, provenance?.clientId ?? senderMessageClientId ?? null);
      }
      if (result.ok && !opening && !returningResult && input && target) {
        const [buddyLink] = dbDrizzle
          ? await dbDrizzle
            .select({ botId: botSessionLinks.botId })
            .from(botSessionLinks)
            .where(and(
              eq(botSessionLinks.sessionId, id),
              isNull(botSessionLinks.archivedAt),
              inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
            ))
            .limit(1)
            .catch(() => [])
          : [];
        if (!buddyLink) {
          ports.authority.reportTaskCreated(dispatcherSessionId, input, {
            taskId: id,
            title: result.targetTitle || options.title?.trim() || normalizeAutoTitle(message),
            deviceId: null,
            resumed: true,
            ...(silent === true ? { silent: true } : {}),
          });
        }
      }
      if (result.ok && created && input) {
        return { ...created, wakeKind: created.worktreeStatus === 'provisioning' ? 'provisioning' : 'created',
          targetLastUserSendAt: result.targetLastUserSendAt };
      }
      if (result.ok && ['claude-code', 'codex', 'pi', 'acp'].includes(result.agentKind))
        return { ...result, targetSessionId: id, agentKind: result.agentKind as 'claude-code' | 'codex' | 'pi' | 'acp' };
      return { ok: false, errorCode: !result.ok && (result.errorCode === 'DELIVERY_UNKNOWN' || result.errorCode === 'PERMISSION_DENIED')
        ? result.errorCode
        : created ? 'CREATED_NOT_DELIVERED' : 'NOT_FOUND',
        message: result.ok ? 'The target task engine is unavailable.' : result.message, ...(created ? { recoverySessionId: id } : {}) };
    } catch {
      return { ok: false, errorCode: 'DELIVERY_UNKNOWN', recoverySessionId: id,
        message: 'Delivery could not be confirmed. Check the target history and queue before trying again.' };
    }
  };
}
