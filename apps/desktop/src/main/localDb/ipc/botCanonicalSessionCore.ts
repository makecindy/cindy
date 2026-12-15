import { and, eq, inArray, isNull } from 'drizzle-orm';
import { botInvitationProgress } from '../../../shared/botInvitation.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { missingBotModelError } from '../../../shared/ipc-errors.js';
import {
  assertBotCanonicalReplacementBeforeCommit,
  assertBotCanonicalReplacementPreSendSync,
  beginBotCanonicalReplacementInputFence,
  coordinateBotCanonicalReplacement,
  notifyBotCanonicalReplacementCommitted,
} from '../../maker-ipc/botCanonicalReplacementCoordinator.js';
import { privateBotWorkspace } from '../../maker-ipc/botWorkspaceRuntime.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import type { ScheduleReplyOrigins } from '../../scheduler-host/replyOrigin.js';
import { scheduleReplyOrigins as defaultScheduleReplyOrigins } from '../../scheduler-host/replyOriginStore.js';
import { resolveBusinessSessionId } from '../../sessionIds.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { getDbClient } from '../client/current.js';
import { isDbTransportOutcomeUnknown } from '../client/DbTransport.js';
import type { BotsReplaceCanonicalSessionResult } from '../client/tx/types.js';
import { sessionToCamel } from '../mapper.js';
import { botProfiles, botProfileVersions, botSessionLinks, schedules, sessions } from '../schema.js';
import { openSession } from '../sessionOpening.js';
import {
  buildBotCanonicalRotationHandoff,
  syncPostCanonicalRotationRuntime,
  type BotCanonicalRotatedRuntimeEvent,
  type BotCanonicalRotationHandoffMarker,
} from './botCanonicalRotationHandoff.js';
import { botSessionPayload, botSessionRouteFields } from './botSessionCore.js';

export interface CreateBotCanonicalSessionInput {
  botId: string;
  expectedCanonicalSessionId: string | null;
  expectedProfileVersion: number;
  recoverMissingOnly?: boolean;
  allowRotateActive?: boolean;
}

export type CreateBotCanonicalSessionResult = {
  created: boolean;
  canonicalSessionId: string;
  session: ReturnType<typeof sessionToCamel>;
  missingModel?: boolean;
};

export type CreateBotCanonicalSessionHostOptions = {
  allowMissingModel?: boolean;
};

type CanonicalLinkReconciliation = {
  status:
    | 'unchanged'
    | 'repaired-mirror'
    | 'migrated'
    | 'missing-pointer'
    | 'missing-session'
    | 'conflict';
  canonicalSessionId: string | null;
};

interface CanonicalPorts {
  captureOwner(): { client: ReturnType<typeof getDbClient>; userDataDir: string; assertCurrent(): void; assertWritable?: () => void };
  readPrimaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
  reconcileProfileFolder(botId: string, assertCurrent: () => void): Promise<{ from: number; to: number } | null>;
  closeSession(sessionId: string): Promise<unknown>;
  onChanged(botId: string): void;
  warn(message: string, fields: Record<string, unknown>): void;
  buildRotationHandoff?(input: {
    client: ReturnType<typeof getDbClient>;
    previousSessionId: string;
    nextSessionId: string;
    nextAgentKind: string;
  }): Promise<BotCanonicalRotationHandoffMarker | null>;
  onCanonicalRotated?(event: BotCanonicalRotatedRuntimeEvent): Promise<void> | void;
  scheduleReplyOrigins?: ScheduleReplyOrigins;
}

type CanonicalOwner = ReturnType<CanonicalPorts['captureOwner']>;

export async function reconcileBotCanonicalLink(
  botId: string,
  client: ReturnType<typeof getDbClient>,
  warn: CanonicalPorts['warn'],
  assertWritable?: () => void,
): Promise<CanonicalLinkReconciliation> {
  try {
    return await client.tx<CanonicalLinkReconciliation>('bots.reconcileCanonicalLink', {
      botId,
      now: Date.now(),
    }, undefined, assertWritable);
  } catch (error) {
    assertWritable?.();
    warn('canonical link reconciliation failed closed', { botId, error: String(error) });
    return { status: 'conflict', canonicalSessionId: null };
  }
}

function parseJson(value: string, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback;
  } catch {
    return fallback;
  }
}

async function listRotatableScheduleIds(
  client: ReturnType<typeof getDbClient>,
  sessionId: string,
): Promise<string[]> {
  try {
    const rows = await client.drizzle
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        and(
          eq(schedules.targetSessionId, sessionId),
          inArray(schedules.status, ['active', 'paused']),
        ),
      );
    return rows.map((row) => row.id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
}

async function listCanonicalHistorySessionIds(
  client: ReturnType<typeof getDbClient>,
  botId: string,
): Promise<ReadonlySet<string>> {
  try {
    const rows = await client.drizzle
      .select({ sessionId: botSessionLinks.sessionId })
      .from(botSessionLinks)
      .where(
        and(
          eq(botSessionLinks.botId, botId),
          eq(botSessionLinks.role, 'history'),
          isNull(botSessionLinks.routeKey),
        ),
      );
    return new Set(rows.map((row) => row.sessionId));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return new Set();
    throw error;
  }
}

async function hasLiveSession(
  client: ReturnType<typeof getDbClient>,
  sessionId: string,
): Promise<boolean> {
  const [row] = await client.drizzle
    .select({ status: sessions.status })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return Boolean(row && row.status !== 'deleted');
}

export function createBotCanonicalSessionCore(ports: CanonicalPorts) {
  const createBotCanonicalSessionUnlocked = async (
    input: CreateBotCanonicalSessionInput,
    owner: CanonicalOwner,
    beforeCommit?: () => Promise<void>,
    hostOptions?: CreateBotCanonicalSessionHostOptions,
    guardReplacement = true,
  ): Promise<CreateBotCanonicalSessionResult> => {
    if (typeof input.botId !== 'string') throwIpcError('INVALID_PARAMS', 'botId 必须是字符串');
    const botId = input.botId.trim();
    if (!botId) throwIpcError('INVALID_PARAMS', 'botId 不能为空');
    if (botId.length > 128) throwIpcError('INVALID_PARAMS', 'botId 超过长度上限 128');
    const expectedCanonicalSessionId = input.expectedCanonicalSessionId;
    if (!Number.isInteger(input.expectedProfileVersion) || input.expectedProfileVersion < 1) {
      throwIpcError('INVALID_PARAMS', 'expectedProfileVersion 必须是正整数');
    }
    if (input.recoverMissingOnly && input.allowRotateActive) {
      throwIpcError('INVALID_PARAMS', 'recoverMissingOnly 与 allowRotateActive 不能同时启用');
    }
    const expectedProfileVersion = input.expectedProfileVersion;
    owner.assertCurrent();
    const client = owner.client;
    const db = client.drizzle;
    const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
    if (profile.status !== 'active' && profile.status !== 'paused') {
      throwIpcError('PRECONDITION_FAILED', `Bot 当前状态为 ${profile.status}`);
    }
    owner.assertCurrent();
    const canonicalResolution = await reconcileBotCanonicalLink(botId, client, ports.warn, owner.assertWritable);
    const authoritativeCanonicalSessionId = canonicalResolution.canonicalSessionId;
    const recoverableCompatibilityMirror =
      input.recoverMissingOnly === true &&
      canonicalResolution.status === 'missing-session' &&
      profile.canonicalSessionId === expectedCanonicalSessionId;
    if (input.recoverMissingOnly) {
      if (
        !expectedCanonicalSessionId ||
        (authoritativeCanonicalSessionId !== expectedCanonicalSessionId &&
          !recoverableCompatibilityMirror)
      ) {
        throwIpcError('PRECONDITION_FAILED', 'Bot 主任务已变化，请刷新后重试');
      }
      const [existingCanonical] = await db
        .select({ id: sessions.id, status: sessions.status })
        .from(sessions)
        .where(eq(sessions.id, expectedCanonicalSessionId))
        .limit(1);
      if (existingCanonical && existingCanonical.status !== 'deleted') {
        throwIpcError('PRECONDITION_FAILED', 'Bot 主任务仍然存在，不能按丢失任务恢复');
      }
    }
    const [profileVersion] = await db
      .select()
      .from(botProfileVersions)
      .where(
        and(
          eq(botProfileVersions.botId, botId),
          eq(botProfileVersions.version, profile.currentVersion),
        ),
      )
      .limit(1);
    if (!profileVersion) throwIpcError('PRECONDITION_FAILED', 'Bot 当前 Profile 版本不存在');

    const now = Date.now();
    const sessionId = resolveBusinessSessionId(undefined);
    const config = parseJson(profileVersion.capabilitiesJson);
    const invitation = botInvitationProgress(config.invitation);
    if (invitation && invitation.stage !== 'ready' && invitation.stage !== 'welcome')
      throwIpcError('PRECONDITION_FAILED', '伙伴正在准备见面');
    const primaryRoute = await ports.readPrimaryRoute(config);
    const missingModel = !primaryRoute;
    if (missingModel && !hostOptions?.allowMissingModel) {
      throw missingBotModelError();
    }
    owner.assertCurrent();
    const workspace = await privateBotWorkspace(botId, readBotProjectMode(config), {
      ownerUserDataPath: () => owner.userDataDir, assertWritable: owner.assertWritable,
    });
    const routeFields = botSessionRouteFields(config, primaryRoute);
    let handoffMarker: BotCanonicalRotationHandoffMarker | null = null;
    if (input.allowRotateActive && expectedCanonicalSessionId) {
      const buildHandoffForRotation = ports.buildRotationHandoff ?? buildBotCanonicalRotationHandoff;
      try {
        handoffMarker = await buildHandoffForRotation({
          client,
          previousSessionId: expectedCanonicalSessionId,
          nextSessionId: sessionId,
          nextAgentKind: routeFields.agentKind,
        });
      } catch (error) {
        ports.warn('Skipped companion rotation carry-over handoff after read error', {
          botId,
          previousSessionId: expectedCanonicalSessionId,
          nextSessionId: sessionId,
          error: String(error),
        });
      }
      owner.assertCurrent();
    }
    const shouldGuardPrevious = guardReplacement && Boolean(expectedCanonicalSessionId && !recoverableCompatibilityMirror);
    const shouldRotateReplyOrigins = Boolean(
      input.allowRotateActive && expectedCanonicalSessionId && !recoverableCompatibilityMirror,
    );
    const replyOrigins = ports.scheduleReplyOrigins ?? defaultScheduleReplyOrigins;
    const preSend = shouldGuardPrevious
      ? () => {
          owner.assertWritable?.();
          assertBotCanonicalReplacementPreSendSync(expectedCanonicalSessionId!);
        }
      : owner.assertWritable;
    let releaseInputFence: () => void = () => {};
    let shouldInvalidateReplacedSession = false;
    try {
      const { value: result } = await openSession({ id: sessionId, now, source: 'bot', assertCurrent: owner.assertCurrent,
        assertWritable: owner.assertWritable,
        body: { title: profile.displayName, ...workspace, ...routeFields },
      }, async (insertRow, assertCurrent) => {
        await beforeCommit?.();
        assertCurrent();
        if (shouldGuardPrevious) {
          await assertBotCanonicalReplacementBeforeCommit(expectedCanonicalSessionId!);
          assertCurrent();
        } else if (expectedCanonicalSessionId && !recoverableCompatibilityMirror) {
          if (!(await hasLiveSession(client, expectedCanonicalSessionId))) {
            throwIpcError('PRECONDITION_FAILED', 'Bot 主任务已变化，请刷新后重试');
          }
          assertCurrent();
        }
        const rotatableScheduleIds = shouldRotateReplyOrigins
          ? await listRotatableScheduleIds(client, expectedCanonicalSessionId!)
          : [];
        const predecessorSessionIds =
          shouldRotateReplyOrigins && rotatableScheduleIds.length > 0
            ? await listCanonicalHistorySessionIds(client, botId)
            : undefined;
        const preparedReplyOrigins = shouldRotateReplyOrigins
          ? await replyOrigins.prepareRotation(
              rotatableScheduleIds,
              expectedCanonicalSessionId!,
              sessionId,
              assertCurrent,
              predecessorSessionIds,
            )
          : null;
        if (shouldGuardPrevious) {
          releaseInputFence = beginBotCanonicalReplacementInputFence(expectedCanonicalSessionId!);
        }
        let rotatedResult: BotsReplaceCanonicalSessionResult | null = null;
        let txOutcomeUnknown = false;
        try {
          if (shouldGuardPrevious) {
            await assertBotCanonicalReplacementBeforeCommit(expectedCanonicalSessionId!);
            assertCurrent();
          }
          const txResult = await client.tx<BotsReplaceCanonicalSessionResult>('bots.replaceCanonicalSession', {
            botId,
            expectedCanonicalSessionId: recoverableCompatibilityMirror ? null : expectedCanonicalSessionId,
            compatibilityMissingCanonicalSessionId: recoverableCompatibilityMirror ? expectedCanonicalSessionId : null,
            expectedProfileVersion,
            ...(input.allowRotateActive ? { allowRotateActive: true } : {}),
            ...(handoffMarker ? { handoffMarker } : {}),
            session: botSessionPayload(insertRow),
            now,
          }, undefined, preSend);
          rotatedResult = txResult;
          return txResult;
        } catch (error) {
          if (isDbTransportOutcomeUnknown(error)) {
            txOutcomeUnknown = true;
          }
          throw error;
        } finally {
          if (
            shouldGuardPrevious &&
            (txOutcomeUnknown ||
              (rotatedResult?.created &&
                rotatedResult.archivedCanonicalSessionId === expectedCanonicalSessionId))
          ) {
            shouldInvalidateReplacedSession = true;
          }
          if (preparedReplyOrigins && !txOutcomeUnknown) {
            if (
              rotatedResult?.created &&
              rotatedResult.archivedCanonicalSessionId === expectedCanonicalSessionId &&
              rotatedResult.canonicalSessionId === sessionId
            ) {
              await replyOrigins
                .commitRotation(
                  preparedReplyOrigins,
                  rotatedResult.retargetedScheduleIds ?? [],
                  expectedCanonicalSessionId!,
                  sessionId,
                  assertCurrent,
                )
                .catch((error) => {
                  ports.warn('Failed to commit schedule reply origins after canonical rotation', {
                    botId,
                    previousSessionId: expectedCanonicalSessionId,
                    nextSessionId: sessionId,
                    error: String(error),
                  });
                });
            } else {
              await replyOrigins.rollbackRotation(preparedReplyOrigins, assertCurrent).catch((error) => {
                ports.warn('Failed to roll back staged schedule reply origins after canonical rotation', {
                  botId,
                  previousSessionId: expectedCanonicalSessionId,
                  nextSessionId: sessionId,
                  error: String(error),
                });
              });
            }
          }
        }
      });
      const canonicalSessionId = result.canonicalSessionId;
      const archivedCanonicalSessionId = result.archivedCanonicalSessionId;
      const created = result.created;

      owner.assertCurrent();
      if (!canonicalSessionId) {
        throwIpcError('PRECONDITION_FAILED', 'Bot 主任务创建失败');
      }
      if (created && archivedCanonicalSessionId && input.allowRotateActive) {
        const syncRotated = ports.onCanonicalRotated ?? syncPostCanonicalRotationRuntime;
        await Promise.resolve(
          syncRotated({
            botId,
            previousSessionId: archivedCanonicalSessionId,
            nextSessionId: canonicalSessionId,
            retargetedScheduleIds: result.retargetedScheduleIds ?? [],
            retargetedImBindings: result.retargetedImBindings ?? 0,
            retargetedDelegations: result.retargetedDelegations ?? 0,
            assertCurrent: owner.assertCurrent,
            assertWritable: owner.assertWritable,
            warn: ports.warn,
          }),
        ).catch((error) => {
          ports.warn('Post-rotation runtime synchronization failed', {
            botId,
            previousSessionId: archivedCanonicalSessionId,
            nextSessionId: canonicalSessionId,
            error: String(error),
          });
        });
      }
      if (archivedCanonicalSessionId) {
        await ports.closeSession(archivedCanonicalSessionId)
          .catch(() => undefined);
      }
      const [canonical] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, canonicalSessionId))
        .limit(1);
      owner.assertCurrent();
      if (!canonical) throwIpcError('NOT_FOUND', 'Bot 主任务不存在');
      ports.onChanged(botId);
      return {
        created,
        canonicalSessionId,
        ...(missingModel ? { missingModel: true } : {}),
        session: sessionToCamel({
          ...canonical,
          messageCount: 0,
          latestMessageContent: null,
          latestMessageRole: null,
        }),
      };
    } finally {
      try {
        if (shouldInvalidateReplacedSession && expectedCanonicalSessionId) {
          try {
            owner.assertCurrent();
            notifyBotCanonicalReplacementCommitted(expectedCanonicalSessionId);
          } catch {
          }
        }
      } finally {
        releaseInputFence();
      }
    }
  };

  const createBotCanonicalSessionPrepared = async (
    input: CreateBotCanonicalSessionInput,
    owner: CanonicalOwner,
    beforeCommit?: () => Promise<void>,
    hostOptions?: CreateBotCanonicalSessionHostOptions,
  ) => {
    owner.assertCurrent();
    const reconciled = await reconcileBotCanonicalLink(input.botId, owner.client, ports.warn, owner.assertWritable);
    owner.assertCurrent();
    const previousSessionId = input.expectedCanonicalSessionId;
    if (!previousSessionId) return createBotCanonicalSessionUnlocked(input, owner, beforeCommit, hostOptions, false);
    const willAttemptReplacement =
      input.allowRotateActive === true ||
      input.recoverMissingOnly === true ||
      reconciled.canonicalSessionId !== previousSessionId ||
      !(await hasLiveSession(owner.client, previousSessionId));
    owner.assertCurrent();
    if (!willAttemptReplacement) {
      return createBotCanonicalSessionUnlocked(input, owner, beforeCommit, hostOptions, false);
    }
    return coordinateBotCanonicalReplacement(previousSessionId, () =>
      createBotCanonicalSessionUnlocked(input, owner, beforeCommit, hostOptions, true),
    );
  };

  return async (input: CreateBotCanonicalSessionInput, beforeCommit?: () => Promise<void>,
    hostOptions?: CreateBotCanonicalSessionHostOptions): Promise<CreateBotCanonicalSessionResult> => {
    const owner = ports.captureOwner();
    owner.assertCurrent();
    const derived = await ports.reconcileProfileFolder(input.botId, owner.assertCurrent);
    owner.assertCurrent();
    if (!derived) return createBotCanonicalSessionPrepared(input, owner, beforeCommit, hostOptions);
    ports.onChanged(input.botId);
    return createBotCanonicalSessionPrepared(input.expectedProfileVersion === derived.from
      ? { ...input, expectedProfileVersion: derived.to }
      : input, owner, beforeCommit, hostOptions);
  };
}
