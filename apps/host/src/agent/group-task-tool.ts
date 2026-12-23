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
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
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
  handoff(): ReturnType<typeof createHostSessionHandoff> | null;
  authority: ReturnType<typeof createHostGroupToolAuthority>;
  deviceId(): string | null;
  readSource(sessionId: string): Promise<{ title: string; projectDir?: string | null; workingDir?: string | null;
    workspaceKind?: string | null; permissionMode?: string | null; agentKind?: string | null; model?: string | null;
    providerId?: string | null } | null | undefined>;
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
    if (!dispatcherSessionId || (device && device !== 'local' && device !== ports.deviceId())) return unavailable;
    const input = ports.activeInput(dispatcherSessionId);
    const handoff = ports.handoff();
    if (!handoff || target === dispatcherSessionId) return unavailable;
    const entryClientId = ports.provenance(dispatcherSessionId)?.clientId;
    const returningResult = !input && Boolean(target && ports.isTaskCardOpener(dispatcherSessionId, target));
    const taskAction = captureTaskActionDeliveryGuard();
    const privateCallerCurrent = () => ports.isActiveInputAccountScoped?.(dispatcherSessionId) === true &&
      !isSessionSharedTaskActive(dispatcherSessionId) && !isSharedGuestTurnActive(dispatcherSessionId);
    const privateTopic = !input && !returningResult && target && taskAction && privateCallerCurrent()
      ? await handoff.capturePrivateTopicDelivery(dispatcherSessionId, target).catch(() => null) : null;
    const accountLocal = !input && !returningResult && !privateTopic && privateCallerCurrent();
    if (!input && !returningResult && !privateTopic && !accountLocal) {
      if (isSessionSharedTaskActive(dispatcherSessionId) || isSharedGuestTurnActive(dispatcherSessionId) || ports.isActiveInputAccountScoped?.(dispatcherSessionId) === false) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task handoff requires an account-scoped task.' } as const;
      }
      return unavailable;
    }
    const dispatchReceipt = readTaskActionDispatchReceipt(target, dispatcherSessionId);
    const proof = input ? await ports.authority.authorizeOwnerAction(dispatcherSessionId, input).catch(() => null) : null;
    if (input && !proof) return unavailable;
    const entryOwnerScope = accountLocal && !proof && !taskAction ? activeOwnerScopeKey() : null;
    const entryDb = accountLocal && !proof && !taskAction ? getCurrentDbClientSnapshot() : null;
    const assertGroupCurrent = () => {
      if (!proof) return;
      if (ports.activeInput(dispatcherSessionId) !== input) throw ports.authority.deny();
      proof.assertCurrent();
    };
    const assertOrdinaryDeliveryCurrent = () => {
      if (!accountLocal || proof || taskAction) return;
      if (
        isAppSessionBoundaryPending()
        || !entryOwnerScope
        || activeOwnerScopeKey() !== entryOwnerScope
        || !entryDb
        || getCurrentDbClientSnapshot() !== entryDb
        || isSessionSharedTaskActive(dispatcherSessionId)
        || isSharedGuestTurnActive(dispatcherSessionId)
      ) {
        throw ports.authority.deny();
      }
    };
    const assertOrdinaryCallerCurrent = () => {
      if (!accountLocal || proof || taskAction) return;
      assertOrdinaryDeliveryCurrent();
      if (
        !privateCallerCurrent()
        || (entryClientId !== undefined && ports.provenance(dispatcherSessionId)?.clientId !== entryClientId)
      ) {
        throw ports.authority.deny();
      }
    };
    let lastVerified = Date.now();
    const guard: TaskActionDeliveryGuard = async () => {
      assertGroupCurrent();
      assertOrdinaryCallerCurrent();
      await taskAction?.();
      if (proof && Date.now() - lastVerified >= 2_000) { await proof.refresh(); lastVerified = Date.now(); }
      assertGroupCurrent();
      assertOrdinaryCallerCurrent();
    };
    const deliveryGuard: TaskActionDeliveryGuard = !proof && !taskAction && accountLocal
      ? async () => {
          assertOrdinaryDeliveryCurrent();
        }
      : guard;
    if (!proof && taskAction) copyLocalTaskActionDeliveryBaseline(guard, taskAction);
    const source = await ports.readSource(dispatcherSessionId);
    if (!source) return { ok: false, errorCode: 'NOT_FOUND', message: 'The group task is no longer available.' };
    if (taskAction && (returningResult || privateTopic || accountLocal)) await assertTaskActionCurrent();
    try {
      await guard();
    } catch {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task handoff requires an account-scoped task.' } as const;
    }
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
      const storedAgent = agent === 'claude-code' || agent === 'codex' || agent === 'pi' || agent === 'acp' ? agent : undefined;
      const hasModelGroup = options.modelGroup !== undefined;
      const requestedProviderId = options.providerId;
      const requestedIsPluginEngine = typeof requestedProviderId === 'string' && pluginEngineKeyFromProviderId(requestedProviderId) !== null;
      const effectiveAgent = hasModelGroup ? undefined : (options.agentKind ?? (requestedIsPluginEngine ? 'acp' : storedAgent));
      const isAcpTarget = effectiveAgent === 'acp';
      const useLocalBuiltinProvider = !hasModelGroup && requestedProviderId !== undefined && !isAcpTarget;
      const { providerId: _ignoredProviderId, ...optionsWithoutProvider } = options;
      const inheritedAcpProviderId =
        !hasModelGroup && isAcpTarget && requestedProviderId === undefined && storedAgent === 'acp' && source.providerId
          ? source.providerId
          : undefined;
      const effectiveAcpProviderId = requestedProviderId ?? inheritedAcpProviderId;
      const inheritedModel =
        !hasModelGroup && options.model === undefined && source.model && (
          isAcpTarget
            ? (storedAgent === 'acp' && (!effectiveAcpProviderId || effectiveAcpProviderId === source.providerId))
            : (!options.agentKind || options.agentKind === storedAgent)
        )
          ? source.model
          : undefined;
      const parsed = remoteSessionCreationSchema.safeParse({
        ...(useLocalBuiltinProvider ? optionsWithoutProvider : options),
        title: options.title?.trim() || normalizeAutoTitle(message),
        ...(!hasModelGroup && options.agentKind === undefined && effectiveAgent ? { agentKind: effectiveAgent } : {}),
        ...(inheritedAcpProviderId ? { providerId: inheritedAcpProviderId } : {}),
        ...(inheritedModel ? { model: inheritedModel } : {}),
        projectDir: options.projectDir !== undefined ? options.projectDir : source.projectDir ?? null,
        permissionMode: permissionModeOrAsk(source.permissionMode),
      });
      if (!parsed.success) return { ok: false, errorCode: 'INVALID_ARGS', message: 'Invalid group task target.' };
      if (signal?.aborted) {
        return { ok: false, errorCode: 'REQUEST_CANCELLED', message: 'Task creation cancelled by caller.' } as const;
      }
      const createOpts = {
        createdBySession: buildSessionCreatedBy({
          sessionId: dispatcherSessionId,
          title: source.title,
          botId: senderBotId,
          botName: senderBotName,
          groupId: senderBotId ? undefined : proof?.sourceGroup?.groupId,
          groupName: senderBotId ? undefined : proof?.sourceGroup?.name,
          messageClientId: senderMessageClientId,
        }) ?? undefined,
        ...(signal ? { signal } : {}),
        ...(onLocalSessionAllocationChanged ? { onLocalSessionAllocationChanged } : {}),
      };
      const result = useLocalBuiltinProvider
        ? await handoff.createOnLocalProvider(id, parsed.data, requestedProviderId, guard, createOpts)
        : await handoff.create(id, parsed.data, guard, createOpts);
      if (!result.ok) {
        const errorCode =
          result.errorCode === 'DELIVERY_UNKNOWN' ||
          result.errorCode === 'WORKTREE_UNAVAILABLE' ||
          result.errorCode === 'REQUEST_CANCELLED' ||
          result.errorCode === 'PROVIDER_ROUTE_UNAVAILABLE' ||
          result.errorCode === 'BUDGET_MODEL_REQUIRES_API_MODE' ||
          result.errorCode === 'UNSUPPORTED_CAPABILITY' ||
          result.errorCode === 'PERMISSION_DENIED'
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
        taskActionDeliveryGuard: deliveryGuard, resumeWithStoredPermissionMode: true,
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
      if (privateTopic || accountLocal) {
        if (taskAction) await assertTaskActionCurrent();
        try {
          assertOrdinaryCallerCurrent();
        } catch {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task handoff requires an account-scoped task.' } as const;
        }
        if (!privateCallerCurrent()) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task handoff requires an account-scoped task.' } as const;
        }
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
      if (result.ok && created) {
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
