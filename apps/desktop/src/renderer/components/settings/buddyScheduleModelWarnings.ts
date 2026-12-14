import type { Schedule } from '@cindy/maker-scheduler';

import { followsDefaultModel } from '@/features/bots/botModelChainPatch';
import type { BotCapabilities, BotProfile } from '@/features/bots/botStore';
import type { BotHarness, BotModelRoute } from '../../../shared/botModelChain';
import { findModelGroupRoute, type ModelGroupsConfig } from '../../../shared/modelGroups';
import { scheduledCompanionModelWarning } from '../../../shared/scheduledCompanionModel';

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

export function activeCompanionSessionIds(
  bot: Pick<BotProfile, 'sessions' | 'canonicalSessionId'>,
): Set<string> {
  const ids = new Set<string>();
  const excluded = new Set<string>();
  for (const session of bot.sessions) {
    const inactive = session.status === 'archived' || session.status === 'deleted';
    const nonCompanionRole = session.role !== undefined
      ? session.role === 'delegation' || session.role === 'history'
      : session.kind === 'worker' || session.kind === 'history';
    if (inactive || nonCompanionRole) {
      excluded.add(session.id);
      continue;
    }
    ids.add(session.id);
  }
  if (bot.canonicalSessionId && !excluded.has(bot.canonicalSessionId)) {
    ids.add(bot.canonicalSessionId);
  }
  return ids;
}

export function collectAcpBuddyScheduleWarnings({
  buddies,
  defaultChain,
  schedules,
  modelGroupsConfig,
  modelGroupsLoaded,
}: {
  buddies: readonly BotProfile[];
  defaultChain: readonly BotModelRoute[];
  schedules: readonly Schedule[];
  modelGroupsConfig: ModelGroupsConfig;
  modelGroupsLoaded: boolean;
}): {
  defaultWarnings: BuddyScheduleModelOverrideWarning[];
  buddyWarnings: Map<string, BuddyScheduleModelOverrideWarning[]>;
} {
  const defaultWarnings: BuddyScheduleModelOverrideWarning[] = [];
  const buddyWarnings = new Map<string, BuddyScheduleModelOverrideWarning[]>();
  const sessionOwners = new Map<string, { buddy: BotProfile; followsDefault: boolean }>();

  for (const buddy of buddies) {
    if (effectiveBuddyPrimaryHarness(buddy.capabilities, defaultChain) !== 'acp') continue;
    const followsDefault = followsDefaultModel(buddy.capabilities);
    for (const sessionId of activeCompanionSessionIds(buddy)) {
      if (!sessionOwners.has(sessionId)) {
        sessionOwners.set(sessionId, { buddy, followsDefault });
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
