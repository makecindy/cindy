import { validateAdditionalSettingsOverrides } from '../../../shared/settingsEditableCatalog.js';
import { validateOptionalSettingsFields } from '../../maker-host/settings-inspection.js';
import { inspectSettingsJson } from '../../maker-host/inspect-settings-json.js';
import path from 'node:path';

import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';
import {
  TELEGRAM_DEFAULT_BEHAVIOR,
  type TelegramBehaviorConfig,
} from '@cindy/im';

const log = desktopMakerLogger.child('telegram-behavior-store');

const EMOJI_LEVELS = new Set(['off', 'minimal', 'expressive']);
const GROUP_QUOTE_MODES = new Set(['off', 'first', 'all']);
const DM_QUOTE_MODES = new Set(['off', 'first']);

function normalize(raw: unknown): TelegramBehaviorConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    emojiReactions: EMOJI_LEVELS.has(String(r.emojiReactions))
      ? (r.emojiReactions as TelegramBehaviorConfig['emojiReactions'])
      : TELEGRAM_DEFAULT_BEHAVIOR.emojiReactions,
    replyQuoteGroup: GROUP_QUOTE_MODES.has(String(r.replyQuoteGroup))
      ? (r.replyQuoteGroup as TelegramBehaviorConfig['replyQuoteGroup'])
      : TELEGRAM_DEFAULT_BEHAVIOR.replyQuoteGroup,
    replyQuoteDm: DM_QUOTE_MODES.has(String(r.replyQuoteDm))
      ? (r.replyQuoteDm as TelegramBehaviorConfig['replyQuoteDm'])
      : TELEGRAM_DEFAULT_BEHAVIOR.replyQuoteDm,
    ...(isRecordOfActivation(r.groupActivation)
      ? { groupActivation: r.groupActivation }
      : {}),
  };
}

function isRecordOfActivation(
  raw: unknown,
): raw is Record<string, 'mention' | 'always'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return Object.entries(raw as Record<string, unknown>).every(
    ([chatId, mode]) => /^-?\d+$/.test(chatId) && (mode === 'mention' || mode === 'always'),
  );
}

export function setTelegramGroupActivation(
  chatId: string,
  mode: 'mention' | 'always',
): TelegramBehaviorConfig {
  const current = file.read().groupActivation ?? {};
  const next = { ...current };
  if (mode === 'mention') delete next[chatId];
  else next[chatId] = mode;
  file.writePatch({ groupActivation: next });
  return file.read();
}

const file = createOverrideSettingsFile<TelegramBehaviorConfig>({
  validateOverrides: raw => {
    validateAdditionalSettingsOverrides('telegramBehavior', raw);
    if (raw.groupActivation !== undefined && !isRecordOfActivation(raw.groupActivation)) throw new Error('Invalid group activation');
  },
  filePath: () => ownerScopedImUserDataPath('telegram-bot-behavior.json'),
  defaults: TELEGRAM_DEFAULT_BEHAVIOR,
  normalize,
  log,
  label: 'telegram-bot-behavior',
});

export interface TelegramPersonaConfig {
  botName: string;
  soul: string;
}

const PERSONA_DEFAULTS: TelegramPersonaConfig = { botName: '', soul: '' };
const BOT_NAME_MAX = 64;
const SOUL_MAX = 4000;

function normalizePersona(raw: unknown): TelegramPersonaConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    botName: typeof r.botName === 'string' ? r.botName.slice(0, BOT_NAME_MAX) : '',
    soul: typeof r.soul === 'string' ? r.soul.slice(0, SOUL_MAX) : '',
  };
}

const personaFile = createOverrideSettingsFile<TelegramPersonaConfig>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('telegramPersona', raw),
  filePath: () => ownerScopedImUserDataPath('telegram-bot-persona.json'),
  defaults: PERSONA_DEFAULTS,
  normalize: normalizePersona,
  log,
  label: 'telegram-bot-persona',
});

export function inspectTelegramPersona(root: string) {
  return inspectSettingsJson(path.join(root, 'telegram-bot-persona.json'), raw => {
    validateOptionalSettingsFields(raw, { botName: value => typeof value === 'string', soul: value => typeof value === 'string' });
    return normalizePersona(raw);
  });
}

export function inspectTelegramBehavior(root: string) {
  return inspectSettingsJson(path.join(root, 'telegram-bot-behavior.json'), raw => {
    validateOptionalSettingsFields(raw, { emojiReactions: value => typeof value === 'string' && EMOJI_LEVELS.has(value), replyQuoteGroup: value => typeof value === 'string' && GROUP_QUOTE_MODES.has(value), replyQuoteDm: value => typeof value === 'string' && DM_QUOTE_MODES.has(value), groupActivation: isRecordOfActivation });
    return normalize(raw);
  });
}

export function readTelegramPersona(): TelegramPersonaConfig {
  return personaFile.read();
}

export function patchTelegramPersona(
  patch: Partial<TelegramPersonaConfig>,
): TelegramPersonaConfig {
  const next: Partial<TelegramPersonaConfig> = {};
  if (typeof patch.botName === 'string') next.botName = patch.botName.trim().slice(0, BOT_NAME_MAX);
  if (typeof patch.soul === 'string') next.soul = patch.soul.slice(0, SOUL_MAX);
  personaFile.writePatch(next);
  return personaFile.read();
}

export function readTelegramBehavior(): TelegramBehaviorConfig {
  return file.read();
}

export function patchTelegramBehavior(
  patch: Partial<TelegramBehaviorConfig>,
): TelegramBehaviorConfig {
  file.writePatch(normalizePatch(patch));
  return file.read();
}

function normalizePatch(
  patch: Partial<TelegramBehaviorConfig>,
): Partial<TelegramBehaviorConfig> {
  const next: Partial<TelegramBehaviorConfig> = {};
  if (patch.emojiReactions && EMOJI_LEVELS.has(patch.emojiReactions)) {
    next.emojiReactions = patch.emojiReactions;
  }
  if (patch.replyQuoteGroup && GROUP_QUOTE_MODES.has(patch.replyQuoteGroup)) {
    next.replyQuoteGroup = patch.replyQuoteGroup;
  }
  if (patch.replyQuoteDm && DM_QUOTE_MODES.has(patch.replyQuoteDm)) {
    next.replyQuoteDm = patch.replyQuoteDm;
  }
  if (isRecordOfActivation(patch.groupActivation)) {
    next.groupActivation = patch.groupActivation;
  }
  return next;
}

export function getTelegramBehaviorSettingsStore() { return file; }
export function getTelegramPersonaSettingsStore() { return personaFile; }
