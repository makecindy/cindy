import { z } from 'zod';
import type { GroupBotSettings } from '../../shared/groupBotSettings.js';
import {
  groupBotGroupIdSchema,
  groupBotSettingsPatchSchema,
  listGroupBotSettingsForBot,
  saveGroupBotSettingsPatch,
} from '../maker-ipc/groupBotSettingsStore.js';
import { COMPANION_GROUP_SETTINGS_PREFIX, type CompanionPreferenceValue } from './uploader.js';

const portableSchema = groupBotSettingsPatchSchema.pick({
  systemPrompt: true,
  allowGuestMemory: true,
  whoCanAsk: true,
  trustedMemberIds: true,
  guestPermission: true,
  idleGuestLimitEnabled: true,
  idleGuestLimitMax: true,
}).strip();

export type PortableGroupBotSettings = Required<z.infer<typeof portableSchema>>;

export function portableGroupBotSettings(settings: GroupBotSettings): PortableGroupBotSettings {
  return {
    systemPrompt: settings.systemPrompt,
    allowGuestMemory: settings.allowGuestMemory,
    whoCanAsk: settings.whoCanAsk,
    trustedMemberIds: [...settings.trustedMemberIds],
    guestPermission: settings.guestPermission,
    idleGuestLimitEnabled: settings.idleGuestLimitEnabled,
    idleGuestLimitMax: settings.idleGuestLimitMax,
  };
}

export function readCompanionGroupSettingsValues(botId: string, ownerRoot?: string): CompanionPreferenceValue[] {
  return listGroupBotSettingsForBot(botId, ownerRoot).map(({ groupId, settings }) => ({
    key: `${COMPANION_GROUP_SETTINGS_PREFIX}${groupId}`,
    value: portableGroupBotSettings(settings),
  }));
}

export function applyCompanionGroupSettings(
  botId: string,
  rows: ReadonlyArray<{ groupId: string; value: unknown }>,
  assertCurrent: () => void,
  ownerRoot?: string,
): void {
  for (const { groupId, value } of rows) {
    if (value === null || !groupBotGroupIdSchema.safeParse(groupId).success) continue;
    const parsed = portableSchema.safeParse(value);
    if (!parsed.success) continue;
    assertCurrent();
    saveGroupBotSettingsPatch(groupId, botId, parsed.data, ownerRoot);
  }
}
