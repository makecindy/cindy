import type { Schedule } from '@cindy/maker-scheduler';

import { followsDefaultModel } from '@/features/bots/botModelChainPatch';
import type { BotCapabilities, BotProfile } from '@/features/bots/botStore';
import type { BotHarness, BotModelRoute } from '../../../shared/botModelChain';
import { groupBotModelRoute, type GroupBotSettingsEntry } from '../../../shared/groupBotSettings';
import { findModelGroupRoute, type ModelGroupsConfig } from '../../../shared/modelGroups';
import { scheduledCompanionModelWarning } from '../../../shared/scheduledCompanionModel';

const COMPANION_SESSION_ROLES = new Set<string>(['canonical', 'group', 'channel', 'thread', 'routine']);

export const CLEAR_COMPANION_SCHEDULE_MODEL_OVERRIDE_PATCH = {
  modelAgentKind: null,
  model: null,
  providerId: null,
  effort: null,
  modelAgentDeviceId: null,
  fastMode: false,
} as const;

export interface BuddyScheduleModelOverrideWarning {
  scheduleId: string;
  scheduleName: string;
  buddyId: string;
  buddyName: string;
  clearable: boolean;
}

export function effectiveBuddyPrimaryHarness(
  capabilities: Pick<BotCapabilities, 'modelChainOverride' | 'modelChain' | 'harness'>,
  defaultChain: readonly BotModelRoute[],
): BotHarness | undefined {
  const follows = followsDefaultModel(capabilities);
  const primary = (follows ? defaultChain : capabilities.modelChain)[0];
  return primary?.harness ?? (follows ? undefined : capabilities.harness);
}

export interface ActiveCompanionSessionRef {
  id: string;
  groupId?: string;
}

export function activeCompanionSessions(
  bot: Pick<BotProfile, 'sessions' | 'canonicalSessionId'>,
): ActiveCompanionSessionRef[] {
  const byId = new Map<string, ActiveCompanionSessionRef>();
  const excluded = new Set<string>();
  for (const session of bot.sessions) {
    const inactive = session.status === 'archived' || session.status === 'deleted';
    const nonCompanionRole = session.role !== undefined
      ? !COMPANION_SESSION_ROLES.has(session.role)
      : session.kind === 'worker' || session.kind === 'history';
    if (inactive || nonCompanionRole) {
      excluded.add(session.id);
      continue;
    }
    byId.set(session.id, {
      id: session.id,
      ...(session.role === 'group' && session.groupId ? { groupId: session.groupId } : {}),
    });
  }
  if (bot.canonicalSessionId && !excluded.has(bot.canonicalSessionId) && !byId.has(bot.canonicalSessionId)) {
    byId.set(bot.canonicalSessionId, { id: bot.canonicalSessionId });
  }
  return [...byId.values()];
}

export function activeCompanionSessionIds(
  bot: Pick<BotProfile, 'sessions' | 'canonicalSessionId'>,
): Set<string> {
  return new Set(activeCompanionSessions(bot).map((session) => session.id));
}

export function collectReferencedAcpGroupIds(
  buddies: readonly BotProfile[],
  defaultChain: readonly BotModelRoute[],
  schedules: readonly Schedule[],
): string[] {
  const scheduledTargets = new Set<string>();
  for (const schedule of schedules) {
    if (schedule.targetSessionId && schedule.status !== 'expired' && schedule.source !== 'bot') {
      scheduledTargets.add(schedule.targetSessionId);
    }
  }
  if (scheduledTargets.size === 0) return [];
  const groupIds = new Set<string>();
  for (const buddy of buddies) {
    if (effectiveBuddyPrimaryHarness(buddy.capabilities, defaultChain) !== 'acp') continue;
    for (const session of activeCompanionSessions(buddy)) {
      if (session.groupId && scheduledTargets.has(session.id)) {
        groupIds.add(session.groupId);
      }
    }
  }
  return [...groupIds].sort();
}

export function collectAcpBuddyScheduleWarnings({
  buddies,
  defaultChain,
  schedules,
  modelGroupsConfig,
  modelGroupsLoaded,
  groupBotSettingsByGroup,
}: {
  buddies: readonly BotProfile[];
  defaultChain: readonly BotModelRoute[];
  schedules: readonly Schedule[];
  modelGroupsConfig: ModelGroupsConfig;
  modelGroupsLoaded: boolean;
  groupBotSettingsByGroup?: Readonly<Record<string, Readonly<Record<string, GroupBotSettingsEntry>>>>;
}): {
  defaultWarnings: BuddyScheduleModelOverrideWarning[];
  buddyWarnings: Map<string, BuddyScheduleModelOverrideWarning[]>;
} {
  const defaultWarnings: BuddyScheduleModelOverrideWarning[] = [];
  const buddyWarnings = new Map<string, BuddyScheduleModelOverrideWarning[]>();
  const sessionOwners = new Map<string, { buddy: BotProfile; followsDefault: boolean }>();

  for (const buddy of buddies) {
    if (effectiveBuddyPrimaryHarness(buddy.capabilities, defaultChain) !== 'acp') continue;
    const buddyFollowsDefault = followsDefaultModel(buddy.capabilities);
    for (const session of activeCompanionSessions(buddy)) {
      let followsDefault = buddyFollowsDefault;
      if (session.groupId && groupBotSettingsByGroup !== undefined) {
        const groupEntries = groupBotSettingsByGroup[session.groupId];
        if (!groupEntries) continue;
        const groupRoute = groupEntries[buddy.id]?.settings.modelRoute ?? null;
        if (groupRoute) {
          if (groupBotModelRoute(groupRoute).harness !== 'acp') continue;
          followsDefault = false;
        }
      }
      if (!sessionOwners.has(session.id)) {
        sessionOwners.set(session.id, { buddy, followsDefault });
      }
    }
  }

  if (sessionOwners.size === 0 || schedules.length === 0) {
    return { defaultWarnings, buddyWarnings };
  }

  for (const schedule of schedules) {
    if (!schedule.targetSessionId || schedule.status === 'expired' || schedule.source === 'bot') continue;
    const owner = sessionOwners.get(schedule.targetSessionId);
    if (!owner) continue;
    const groupId = schedule.modelGroup?.trim();
    const groupExists = groupId
      ? (modelGroupsLoaded
          ? findModelGroupRoute(modelGroupsConfig, { type: 'route', id: groupId }) !== null
          : !schedule.modelSelectionWarning)
      : false;
    const warning = scheduledCompanionModelWarning(
      { agentKind: 'acp', source: 'bot', status: 'active' },
      schedule,
      groupExists,
    );
    if (!warning) continue;
    const item: BuddyScheduleModelOverrideWarning = {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      buddyId: owner.buddy.id,
      buddyName: owner.buddy.name,
      clearable: schedule.source !== 'project',
    };
    if (owner.followsDefault) {
      defaultWarnings.push(item);
    } else {
      const list = buddyWarnings.get(owner.buddy.id);
      if (list) list.push(item);
      else buddyWarnings.set(owner.buddy.id, [item]);
    }
  }

  return { defaultWarnings, buddyWarnings };
}
