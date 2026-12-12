import type { BotCoreSkill, BotSkillDetail, BotSkillSaveInput, BotSkillSummary } from '../../shared/botSkill.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { BotSkillStoreError, patchCustomBotSkillSource } from './botSkillStore.js';
import { buildTeammateGuide, TEAMMATE_GUIDE_DESCRIPTION, TEAMMATE_GUIDE_NAME } from './teammateGuide.js';

export function readBotCoreSkill(): BotCoreSkill {
  return { name: TEAMMATE_GUIDE_NAME, description: TEAMMATE_GUIDE_DESCRIPTION, body: buildTeammateGuide() };
}

export function botSkillSettingsSummary({ slug, name, description, updatedAt, enabled }: BotSkillSummary): BotSkillSummary {
  return { slug, name, description, updatedAt, ...(enabled === false ? { enabled } : {}) };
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
