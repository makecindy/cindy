import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { Schedule } from '@cindy/maker-scheduler';
import {
  evaluateCapabilityPolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import type { ScheduleGroupDeliveryTarget } from '@cindy/maker-shared/schedule-types';
import { isBotGroupNoReplyText, parseBotGroupThreadRouteKey, type BotGroupSummary } from '../../shared/botGroupChat.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readChannelToolScope } from '../im/shared/channelToolScope.js';
import { imText } from '../im/shared/imText.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, schedules, sessions } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';
import type { GroupChatAgentService } from '../maker-ipc/chatServerAgentTools.js';
import type { ScheduledGroupTurnContext } from '../maker-ipc/chatServerGroupAttachmentsCore.js';
import {
  advanceGroupGrantFingerprint,
  groupDeliveryFingerprint,
  groupDeliveryReasonOf,
  groupDeliverySummary,
  groupGrantForSchedule,
  readGroupRunDeliveries,
  readGroupScheduleGrant,
  saveGroupRunDelivery,
  writeGroupScheduleGrant,
  type CanonicalGroupDeliveryRoute,
  type GroupDeliveryReason,
  type GroupRunDelivery,
} from './cindyGroupDeliveryStore.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const log = createLogger('scheduled-cindy-group-delivery');

export type GroupServiceGetter = () => GroupChatAgentService | null | undefined;

export function projectCindyGroupDeliveryTargets(
  rooms: readonly BotGroupSummary[],
  service: GroupChatAgentService | null | undefined,
): ScheduleGroupDeliveryTarget[] {
  if (!service) return [];
  const targets: ScheduleGroupDeliveryTarget[] = [];
  for (const group of rooms) {
    if (group.archived || group.dissolvedAt || group.conversationKind === 'direct') continue;
    const assistantEnabled = group.supportsGroupAssistant !== false && group.assistantEnabled !== false &&
      (group.assistantEnabled === true || group.supportsGroupAssistant === true);
    const eligibleBuddies = (group.members ?? []).filter(member => member.actorKind === 'bot' && !member.assistant
      && member.status === 'active' && !!member.actorId && service.canPostAsGroupBuddy?.(member.actorId, member.botId))
      .map(member => ({ botId: member.botId, name: member.name }));
    if (assistantEnabled || eligibleBuddies.length) {
      targets.push({ id: group.id, name: group.name, assistantEnabled, eligibleBuddies });
    }
  }
  return targets;
}

export type CindyGroupPlanActor =
  | 'desktop'
  | {
      sessionId?: string;
      check(): boolean;
    };

export interface ResolvedScheduledGroupRoute extends CanonicalGroupDeliveryRoute {
  implicit: boolean;
  groupName?: string;
}

export interface CindyGroupDeliveryPreview {
  state: 'confirm' | 'authorized' | 'unavailable';
  name?: string;
  senderName?: string;
  sender?: 'assistant' | 'bot';
  reason?: GroupDeliveryReason;
  token?: string;
}

function currentAccount() {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || isAppSessionBoundaryPending()) throw new Error('GROUP_ACCOUNT_CHANGED');
  const check = () => {
    if (owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) {
      throw new Error('GROUP_ACCOUNT_CHANGED');
    }
  };
  return { db: owner.client.drizzle, check, snapshot: owner };
}

function confirmationToken(fingerprint: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['cindy-group-delivery', activeOwnerScopeKey(), fingerprint]))
    .digest('hex');
}

export function parseBotGroupRouteKey(routeKey: string | null | undefined): { groupId: string; threadRootId: string | null } | null {
  if (!routeKey) return null;
  const thread = parseBotGroupThreadRouteKey(routeKey);
  if (thread && UUID_RE.test(thread.groupId) && UUID_RE.test(thread.threadRootId)) return thread;
  const match = /^group:([^:]+)(?::access:(?:owner|tools|chat):[1-9][0-9]*(?::mask:[^:]+|:policy:(?:ro|auto|full))?)?$/.exec(routeKey);
  return match && UUID_RE.test(match[1]!) ? { groupId: match[1]!, threadRootId: null } : null;
}

export async function resolveScheduledCindyGroupRoute(
  schedule: Schedule,
  getService: GroupServiceGetter,
): Promise<ResolvedScheduledGroupRoute | null> {
  if (schedule.groupDelivery) {
    const gd = schedule.groupDelivery;
    return {
      groupId: gd.groupId,
      threadRootId: gd.threadRootId ?? null,
      sender: gd.sender,
      botId: gd.sender === 'bot' ? (gd.botId ?? null) : null,
      ...(gd.groupName ? { groupName: gd.groupName } : {}),
      implicit: false,
    };
  }
  const targetId = schedule.targetSessionId?.trim();
  if (!targetId) return null;

  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || isAppSessionBoundaryPending()) return null;
  const assertCurrent = () => {
    if (snapshot !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) {
      throw new Error('GROUP_ACCOUNT_CHANGED');
    }
  };
  const assistantBinding = await getService()?.resolveScheduledAssistantBinding(targetId).catch(() => undefined);
  assertCurrent();
  if (assistantBinding) {
    return {
      groupId: assistantBinding.groupId,
      threadRootId: assistantBinding.threadRootId ?? null,
      sender: 'assistant',
      botId: null,
      implicit: true,
    };
  }

  const [link] = await snapshot.client.drizzle
    .select({
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      routeKey: botSessionLinks.routeKey,
      botStatus: botProfiles.status,
      sessionStatus: sessions.status,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, targetId), isNull(botSessionLinks.archivedAt)))
    .limit(1);
  assertCurrent();
  if (!link || link.role !== 'group' || link.sessionStatus === 'deleted' || link.botStatus !== 'active') {
    return null;
  }
  const parsed = parseBotGroupRouteKey(link.routeKey);
  if (!parsed) return null;
  return {
    groupId: parsed.groupId,
    threadRootId: parsed.threadRootId,
    sender: 'bot',
    botId: link.botId,
    implicit: true,
  };
}

function toCanonicalRoute(route: ResolvedScheduledGroupRoute): CanonicalGroupDeliveryRoute {
  return {
    groupId: route.groupId,
    threadRootId: route.threadRootId,
    sender: route.sender,
    botId: route.botId,
  };
}

export async function cindyGroupDeliveryPreview(
  schedule: Schedule,
  getService: GroupServiceGetter,
): Promise<CindyGroupDeliveryPreview | null> {
  const account = currentAccount();
  const route = await resolveScheduledCindyGroupRoute(schedule, getService);
  account.check();
  if (!route) {
    const staleGrant = readGroupScheduleGrant(schedule.id);
    return staleGrant ? { state: 'unavailable', reason: 'GROUP_UNAVAILABLE' } : null;
  }
  const canonicalRoute = toCanonicalRoute(route);
  const grant = groupGrantForSchedule(schedule, canonicalRoute);
  const service = getService();
  if (!service) {
    return {
      state: 'unavailable',
      reason: 'CONNECTION',
      ...(route.groupName ? { name: route.groupName } : {}),
      sender: route.sender,
    };
  }
  const resolved = await service.resolveGroupActorTarget({
    groupId: route.groupId,
    ...(route.threadRootId ? { threadRootId: route.threadRootId } : {}),
    sender: route.sender,
    ...(route.botId ? { botId: route.botId } : {}),
  });
  account.check();
  if (!resolved.ok) {
    return {
      state: 'unavailable',
      reason: resolved.reason,
      ...(route.groupName ? { name: route.groupName } : {}),
      sender: route.sender,
    };
  }
  const fingerprint = groupDeliveryFingerprint(schedule, canonicalRoute);
  const displayName = resolved.groupName || route.groupName || imText('scheduler.groupDelivery.boundGroup', { name: schedule.name });
  return {
    state: grant?.fingerprint === fingerprint ? 'authorized' : 'confirm',
    name: displayName,
    senderName: resolved.actorName,
    sender: resolved.sender,
    token: confirmationToken(fingerprint),
  };
}

export async function confirmCindyGroupDelivery(
  schedule: Schedule,
  token: string,
  getService: GroupServiceGetter,
  assertWritable?: () => void,
): Promise<void> {
  const account = currentAccount();
  const route = await resolveScheduledCindyGroupRoute(schedule, getService);
  account.check();
  if (!route) throw new Error('GROUP_ROUTE_CHANGED');
  const service = getService();
  if (!service) throw new Error('CONNECTION');
  const resolved = await service.resolveGroupActorTarget({
    groupId: route.groupId,
    ...(route.threadRootId ? { threadRootId: route.threadRootId } : {}),
    sender: route.sender,
    ...(route.botId ? { botId: route.botId } : {}),
  });
  account.check();
  if (!resolved.ok) throw new Error(resolved.reason);
  const canonicalRoute = toCanonicalRoute(route);
  const fingerprint = groupDeliveryFingerprint(schedule, canonicalRoute);
  if (confirmationToken(fingerprint) !== token) throw new Error('GROUP_ROUTE_CHANGED');
  await writeGroupScheduleGrant(schedule.id, fingerprint, account.check, canonicalRoute, { assertWritable });
}

export async function authorizeSavedCindyGroupSchedule(
  schedule: Schedule,
  actor: CindyGroupPlanActor,
  getService: GroupServiceGetter,
  assertWritable?: () => void,
): Promise<'authorized' | 'confirm' | undefined> {
  if (!actor || (actor !== 'desktop' && !actor.check())) return schedule.groupDelivery ? 'confirm' : undefined;
  let groupTargetKnown = Boolean(schedule.groupDelivery);
  try {
    const account = currentAccount();
    const route = await resolveScheduledCindyGroupRoute(schedule, getService);
    account.check();
    if (!route) return;
    groupTargetKnown = true;
    if (actor !== 'desktop' && !actor.check()) return 'confirm';
    const canonicalRoute = toCanonicalRoute(route);
    const fingerprint = groupDeliveryFingerprint(schedule, canonicalRoute);
    await writeGroupScheduleGrant(
      schedule.id,
      fingerprint,
      () => {
        account.check();
        if (actor !== 'desktop' && !actor.check()) throw new Error('GROUP_ROUTE_CHANGED');
      },
      canonicalRoute,
      { assertWritable },
    );
    return 'authorized';
  } catch {
    log.warn('Scheduled Cindy group delivery could not be authorized; confirmation remains available in plan details.');
    return groupTargetKnown ? 'confirm' : undefined;
  }
}

export async function resolveActiveCompanionBotIdForSession(sessionId: string | undefined): Promise<string | undefined> {
  if (!sessionId) return undefined;
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || isAppSessionBoundaryPending()) return undefined;
  const [row] = await snapshot.client.drizzle
    .select({ botId: botSessionLinks.botId, botStatus: botProfiles.status })
    .from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, sessionId), isNull(botSessionLinks.archivedAt)))
    .limit(1);
  return row && row.botStatus === 'active' ? row.botId : undefined;
}

export interface CindyGroupOwnerCaptureDeps {
  getService: GroupServiceGetter;
  readLiveGroupSource?: (sessionId: string) => { groupId: string } | undefined;
  getInputState?: (sessionId: string) => { ownerInput: boolean; accountScoped?: boolean; key: string; boundary: unknown };
  getSessionInstanceId?: (sessionId: string) => string | undefined;
  isCurrent?: () => boolean;
}

export function captureCindyGroupPlanOwner(
  context: { sessionId?: string; sessionInstanceId?: string },
  deps: CindyGroupOwnerCaptureDeps,
): ((plan: Schedule) => ReturnType<typeof authorizeSavedCindyGroupSchedule>) | undefined {
  const { sessionId, sessionInstanceId } = context;
  const isCurrent = deps.isCurrent ?? (() => true);
  if (!isCurrent() || !sessionId) return undefined;
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || isAppSessionBoundaryPending()) return undefined;

  const liveGroupSource = deps.readLiveGroupSource?.(sessionId);
  if (liveGroupSource) {
    const actor: CindyGroupPlanActor = {
      sessionId,
      check: () =>
        isCurrent() &&
        snapshot === getCurrentDbClientSnapshot() &&
        !isAppSessionBoundaryPending() &&
        deps.readLiveGroupSource?.(sessionId)?.groupId === liveGroupSource.groupId &&
        (!sessionInstanceId || deps.getSessionInstanceId?.(sessionId) === sessionInstanceId),
    };
    return (plan: Schedule) => authorizeSavedCindyGroupSchedule(plan, actor, deps.getService);
  }

  const resolvedInstanceId = sessionInstanceId ?? deps.getSessionInstanceId?.(sessionId);
  const readLiveScope = () =>
    readChannelToolScope({
      sessionId,
      sessionInstanceId: deps.getSessionInstanceId?.(sessionId) ?? resolvedInstanceId,
    });
  const initialScope = readLiveScope();
  const isChannelScopeCurrent = () => {
    const liveScope = readLiveScope();
    if (liveScope !== initialScope) return false;
    if (!initialScope) return true;
    if (!initialScope.requesterIsOwner) return false;
    if (initialScope.assertCurrent) {
      try {
        initialScope.assertCurrent();
      } catch {
        return false;
      }
    }
    return true;
  };
  const isSelfZoneInput = (state: { ownerInput: boolean; accountScoped?: boolean } | undefined) =>
    Boolean(
      state &&
        evaluateCapabilityPolicy(
          resolveHostExecutionSubject({
            accountScopeActive:
              initialScope !== null
                ? initialScope.requesterIsOwner === true
                : state.ownerInput || state.accountScoped === true,
            outlet: initialScope !== null ? 'im-owner' : state.ownerInput ? 'desktop' : 'companion',
            sessionId,
            channelNonOwner: initialScope !== null && !initialScope.requesterIsOwner,
            sharedTaskGuest: isSharedGuestTurnActive(sessionId),
          }),
          'taskActions',
        ).allowed,
    );
  const initialInput = deps.getInputState?.(sessionId);
  if (!isChannelScopeCurrent() || !isSelfZoneInput(initialInput)) return undefined;
  const initialBoundary = initialInput!.boundary;
  const initialKey = initialInput!.key;
  const actor: CindyGroupPlanActor = {
    sessionId,
    check: () => {
      if (!isCurrent() || snapshot !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) return false;
      if (sessionInstanceId && deps.getSessionInstanceId?.(sessionId) !== sessionInstanceId) return false;
      if (!isChannelScopeCurrent()) return false;
      const nowInput = deps.getInputState?.(sessionId);
      if (
        !isSelfZoneInput(nowInput) ||
        nowInput!.boundary !== initialBoundary ||
        nowInput!.key !== initialKey
      ) {
        return false;
      }
      return true;
    },
  };
  return (plan: Schedule) => authorizeSavedCindyGroupSchedule(plan, actor, deps.getService);
}

export async function scheduledCindyGroupTarget(
  schedule: Schedule,
  getService: GroupServiceGetter,
): Promise<ResolvedScheduledGroupRoute | null> {
  return resolveScheduledCindyGroupRoute(schedule, getService);
}

function isAllowedDialogueWorkspaceNormalization(previous: Schedule, next: Schedule): boolean {
  return (
    previous.workspaceKind !== 'dialogue' &&
    next.workspaceKind === 'dialogue' &&
    !next.targetSessionId &&
    !previous.useWorktree &&
    !next.useWorktree &&
    !(previous.workingDir ?? '').trim() &&
    !(next.workingDir ?? '').trim() &&
    (previous.executionMode ?? 'agent') !== 'script' &&
    (next.executionMode ?? 'agent') !== 'script'
  );
}

export async function beginScheduledCindyGroupDelivery(
  schedule: Schedule,
  runId: string,
  signal: AbortSignal,
  load: () => Promise<Schedule | null>,
  getService: GroupServiceGetter,
  assertLauncher?: () => void,
) {
  const snapshot = getCurrentDbClientSnapshot();
  const owner = () => {
    if (!snapshot || snapshot !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) {
      throw new Error('GROUP_ACCOUNT_CHANGED');
    }
    assertLauncher?.();
  };
  let route: ResolvedScheduledGroupRoute | null = null;
  let prepareError: unknown;
  try {
    owner();
    route = await resolveScheduledCindyGroupRoute(schedule, getService);
  } catch (err) {
    prepareError = err;
  }
  const canonicalRoute = route ? toCanonicalRoute(route) : undefined;
  const grant = canonicalRoute && snapshot ? groupGrantForSchedule(schedule, canonicalRoute) : undefined;
  let expectedFingerprint = canonicalRoute ? groupDeliveryFingerprint(schedule, canonicalRoute) : undefined;
  const approved = Boolean(grant && expectedFingerprint && grant.fingerprint === expectedFingerprint);
  let persistedTarget = schedule.targetSessionId;
  const report: GroupRunDelivery = snapshot ? { ...readGroupRunDeliveries()(runId) } : {};

  async function record() {
    try {
      await saveGroupRunDelivery(runId, report, owner);
    } catch {
      log.warn('Could not record the scheduled Cindy group delivery outcome.');
    }
  }

  function assertConsentCurrent(): void {
    owner();
    const currentGrant = readGroupScheduleGrant(schedule.id);
    if (signal.aborted || !grant || !currentGrant || currentGrant.generation !== grant.generation
      || currentGrant.fingerprint !== expectedFingerprint) {
      throw new Error('GROUP_SCHEDULE_NEEDS_CONFIRMATION');
    }
  }

  async function checkRoute(): Promise<ResolvedScheduledGroupRoute> {
    if (prepareError) throw prepareError;
    owner();
    if (signal.aborted) throw new Error('GROUP_ROUTE_CHANGED');
    if (!route || !canonicalRoute) throw new Error('GROUP_ROUTE_CHANGED');
    if (!approved || !grant) {
      throw new Error('GROUP_SCHEDULE_NEEDS_CONFIRMATION');
    }
    const [currentRow] = await snapshot!.client.drizzle
      .select({
        revision: schedules.scheduleRevision,
        updatedAt: schedules.updatedAt,
        target: schedules.targetSessionId,
        status: schedules.status,
      })
      .from(schedules)
      .where(eq(schedules.id, schedule.id))
      .limit(1);
    owner();
    if (signal.aborted || !currentRow || (currentRow.status === 'paused' && schedule.status !== 'paused')) {
      throw new Error('GROUP_ROUTE_CHANGED');
    }
    if (
      currentRow.revision !== schedule.scheduleRevision ||
      currentRow.updatedAt !== schedule.updatedAt ||
      (currentRow.target ?? undefined) !== persistedTarget || route.implicit
    ) {
      const latest = await load();
      owner();
      if (!latest) throw new Error('GROUP_ROUTE_CHANGED');
      const latestRoute = await resolveScheduledCindyGroupRoute(latest, getService);
      owner();
      if (!latestRoute || groupDeliveryFingerprint(latest, toCanonicalRoute(latestRoute)) !== expectedFingerprint) {
        throw new Error('GROUP_SCHEDULE_NEEDS_CONFIRMATION');
      }
    }
    return route;
  }

  return {
    targetRoute: route,
    async advanceHostScheduleUpdate(previous: Schedule, next: Schedule): Promise<void> {
      if (
        !approved ||
        !grant ||
        !canonicalRoute ||
        !expectedFingerprint ||
        !previous.groupDelivery ||
        previous.id !== schedule.id ||
        next.id !== schedule.id
      ) {
        return;
      }
      const changesPersistentTarget =
        Boolean(previous.persistentSession) && previous.targetSessionId !== next.targetSessionId;
      const normalizesDialogueWorkspace = isAllowedDialogueWorkspaceNormalization(previous, next);
      if (!changesPersistentTarget && !normalizesDialogueWorkspace) return;
      if (groupDeliveryFingerprint(previous, canonicalRoute) !== expectedFingerprint) return;
      const reverted: Schedule = {
        ...next,
        ...(changesPersistentTarget ? { targetSessionId: previous.targetSessionId } : {}),
        ...(normalizesDialogueWorkspace ? { workspaceKind: previous.workspaceKind } : {}),
      };
      if (groupDeliveryFingerprint(reverted, canonicalRoute) !== expectedFingerprint) return;
      const fingerprint = groupDeliveryFingerprint(next, canonicalRoute);
      if (await advanceGroupGrantFingerprint(schedule.id, { ...grant, fingerprint: expectedFingerprint }, fingerprint, owner)) {
        expectedFingerprint = fingerprint;
        persistedTarget = next.targetSessionId;
      }
    },
    async finish(
      text: string,
      silent = false,
      turn?: ScheduledGroupTurnContext,
    ): Promise<string | { needsConfirmation: true } | undefined> {
      if (!route && !prepareError) return undefined;
      if (silent || isBotGroupNoReplyText(text)) {
        report.text = 'SILENT';
        await record();
        return undefined;
      }
      if (!text.trim()) {
        if (prepareError && !report.text) report.text = groupDeliveryReasonOf(prepareError);
        else if (!approved && !report.text) report.text = 'CONFIRM';
        if (report.text) await record();
        return undefined;
      }
      if (report.text !== 'sent' && report.text !== 'UNKNOWN') {
        try {
          const verifiedRoute = await checkRoute();
          assertConsentCurrent();
          const service = getService();
          if (!service) throw new Error('CONNECTION');
          const resolved = await service.resolveGroupActorTarget({
            groupId: verifiedRoute.groupId,
            ...(verifiedRoute.threadRootId ? { threadRootId: verifiedRoute.threadRootId } : {}),
            sender: verifiedRoute.sender,
            ...(verifiedRoute.botId ? { botId: verifiedRoute.botId } : {}),
          });
          owner();
          if (signal.aborted) throw new Error('GROUP_ROUTE_CHANGED');
          if (!resolved.ok) throw new Error(resolved.reason);
          await saveGroupRunDelivery(runId, { ...report, text: 'UNKNOWN' }, owner);
          await service.postScheduledGroupMessage({
            groupId: resolved.groupId,
            ...(resolved.threadRootId ? { threadRootId: resolved.threadRootId } : {}),
            actorId: resolved.actorId,
            ...(resolved.botId ? { botId: resolved.botId } : {}),
            text,
            operationId: 'schedule-group:' + runId,
            ...(turn ? { turn } : {}),
            beforeWrite: async () => { await checkRoute(); },
            assertWriteCurrent: assertConsentCurrent,
          });
          report.text = 'sent';
        } catch (err) {
          report.text = groupDeliveryReasonOf(err);
        }
      }
      if (!report.text) return undefined;
      await record();
      if (report.text === 'CONFIRM' && snapshot && snapshot === getCurrentDbClientSnapshot() && !isAppSessionBoundaryPending()) {
        return { needsConfirmation: true };
      }
      if (approved && report.text !== 'sent') return groupDeliverySummary(report);
      return undefined;
    },
  };
}
