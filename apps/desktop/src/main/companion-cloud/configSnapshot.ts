import type {
  CompanionConfigCapabilitiesSnapshot,
  CompanionConfigSkillSnapshot,
  CompanionConfigSnapshotResult,
} from '../../shared/companionCloud.js';
import { normalizeBotSkillSlug, parseBotSkillFile } from '../maker-ipc/botSkillStore.js';
import { restoreCloudAvatar, type RestoredCloudAvatar } from './avatarRestore.js';
import { parseCompanionCapabilities } from './capabilities.js';
import { isCindyCompanion } from './merge.js';
import { readCompanionRowsWithVersions, type CompanionStore } from './store.js';
import type { CompanionApi } from './types.js';
import {
  COMPANION_CAPABILITIES_KEY,
  COMPANION_PROFILE_KEY,
  COMPANION_SKILL_PREFIX,
  isCompanionProfileSnapshot,
} from './uploader.js';

const MAX_PERSONAL_SKILLS = 50;
const MAX_SKILL_BODY_BYTES = 64 * 1024;

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function portableCapabilities(raw: unknown): CompanionConfigCapabilitiesSnapshot {
  const parsed = parseCompanionCapabilities(raw);
  if (!parsed) return {};
  const { modelChain: _modelChain, taskModel: _taskModel, ...rest } = parsed;
  return rest;
}

function extractPersonalSkills(rows: ReadonlyArray<{ key: string; value: unknown }>): CompanionConfigSkillSnapshot[] {
  const skills: CompanionConfigSkillSnapshot[] = [];
  for (const row of rows) {
    if (!row.key.startsWith(COMPANION_SKILL_PREFIX)) continue;
    if (skills.length >= MAX_PERSONAL_SKILLS) break;
    const slug = normalizeBotSkillSlug(row.key.slice(COMPANION_SKILL_PREFIX.length));
    if (!slug) continue;
    const payload = recordOf(row.value);
    if (!payload || typeof payload.content !== 'string') continue;
    const parsed = parseBotSkillFile(payload.content);
    const body = parsed.body.trim();
    if (!body || Buffer.byteLength(body, 'utf8') > MAX_SKILL_BODY_BYTES) continue;
    skills.push({
      slug,
      name: (parsed.name.trim() || slug).slice(0, 64),
      description: (parsed.description.trim() || parsed.name.trim() || slug).slice(0, 280),
      body,
      enabled: payload.enabled !== false,
    });
  }
  return skills;
}

export async function readCompanionConfigSnapshot(input: {
  api: CompanionApi;
  store?: CompanionStore;
  actor: { id: string; externalId: string; name: string; avatar?: string | null };
  botId: string;
  signal?: AbortSignal;
  restoreAvatar?: (avatar: string | null, signal?: AbortSignal) => Promise<RestoredCloudAvatar>;
}): Promise<CompanionConfigSnapshotResult> {
  const { rows } = await readCompanionRowsWithVersions(input.api, input.store, input.actor.id);
  const prefs = new Map(rows.map((row) => [row.key, row]));
  const profileValue = prefs.get(COMPANION_PROFILE_KEY)?.value;
  if (!isCompanionProfileSnapshot(profileValue)) {
    return { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' };
  }
  const profileRecord = recordOf(profileValue);
  const templateId = typeof profileRecord?.templateId === 'string' ? profileRecord.templateId : null;
  if (templateId === 'cindy' || isCindyCompanion(input.botId, templateId)) {
    return { ok: false, code: 'CINDY_NOT_ALLOWED' };
  }
  const capabilities = portableCapabilities(prefs.get(COMPANION_CAPABILITIES_KEY)?.value);
  const personalSkills = extractPersonalSkills(rows);
  const restore = input.restoreAvatar ?? ((avatar, signal) => restoreCloudAvatar(avatar, signal, { fallbackOnTransient: true }));
  const avatarResult = await restore(input.actor.avatar ?? null, input.signal);
  const gender = typeof capabilities.gender === 'string'
    ? capabilities.gender
    : typeof profileRecord?.gender === 'string' && profileRecord.gender.length <= 16
      ? profileRecord.gender
      : undefined;
  const avatarColor = typeof profileRecord?.avatarColor === 'string' && profileRecord.avatarColor.length <= 32
    ? profileRecord.avatarColor
    : undefined;
  return {
    ok: true,
    snapshot: {
      name: profileValue.name.trim() || input.actor.name.trim() || 'Buddy',
      description: profileValue.description,
      identitySource: profileValue.soul,
      userContextSource: profileValue.user,
      ...('imageBase64' in avatarResult ? { avatarImageBase64: avatarResult.imageBase64 } : { avatar: avatarResult.portable }),
      ...(avatarColor ? { avatarColor } : {}),
      ...(gender ? { gender } : {}),
      capabilities,
      personalSkills,
    },
  };
}
