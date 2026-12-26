import type { BotCoreSkill, BotSkillDetail, BotSkillListItem, BotSkillSaveInput, BotSkillSummary } from '../../shared/botSkill.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { BotSkillStoreError, patchCustomBotSkillSource } from './botSkillStore.js';
import { buildTeammateGuide, TEAMMATE_GUIDE_DESCRIPTION, TEAMMATE_GUIDE_NAME } from './teammateGuide.js';

export function readBotCoreSkill(): BotCoreSkill {
  return { name: TEAMMATE_GUIDE_NAME, description: TEAMMATE_GUIDE_DESCRIPTION, body: buildTeammateGuide() };
}

function botSkillSettingsSummary({ slug, name, description, updatedAt, enabled }: BotSkillSummary): BotSkillSummary {
  return { slug, name, description, updatedAt, ...(enabled === false ? { enabled } : {}) };
}

export function botSkillSettingsList(
  skills: BotSkillSummary[],
  unreadable?: ReadonlySet<string>,
  withSidecarFiles?: ReadonlySet<string>,
): BotSkillListItem[] {
  const toItem = (skill: BotSkillSummary): BotSkillListItem => ({
    ...botSkillSettingsSummary(skill),
    ...(withSidecarFiles?.has(skill.slug) ? { hasSidecarFiles: true as const } : {}),
  });
  if (!unreadable?.size) return skills.map(toItem);
  const items: BotSkillListItem[] = skills.filter(skill => !unreadable.has(skill.slug)).map(toItem);
  for (const slug of unreadable) items.push({ slug, name: slug, description: '', updatedAt: '', unreadable: true });
  return items;
}

export function botSkillSettingsDetail(skill: BotSkillDetail | null): BotSkillDetail | null {
  return skill && { ...botSkillSettingsSummary(skill), enabled: skill.enabled !== false, body: skill.body };
}

export function patchBotSkillForSettings(source: string, input: BotSkillSaveInput, updatedAt = new Date().toISOString()): string | null {
  try { return patchCustomBotSkillSource(source, { ...input, updatedAt }); }
  catch (error) {
    throwIpcError('PRECONDITION_FAILED', error instanceof BotSkillStoreError ? error.message : 'Skill could not be saved');
  }
}
