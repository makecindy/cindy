import type {
  CompanionProfileConfigCapabilities,
  CompanionProfileConfigResult,
  CompanionProfileConfigSkill,
} from '../../shared/companionCloud.js';
import { createBotSkillFrontmatterReader } from '../maker-ipc/botSkillFrontmatter.js';
import { restoreCloudAvatar, type RestoredCloudAvatar } from './avatarRestore.js';
import { parseCompanionCapabilities } from './capabilities.js';
import { isCindyCompanion } from './merge.js';
import {
  COMPANION_CAPABILITIES_KEY,
  COMPANION_PROFILE_KEY,
  COMPANION_SKILL_PREFIX,
  isCompanionProfileSnapshot,
} from './uploader.js';

export interface CloudProfileSnapshotRow {
  key: string;
  value: unknown;
}

export interface CloudProfileSnapshotActor {
  id: string;
  externalId: string;
  name: string;
  avatar?: string | null;
}

function parseSkillMarkdown(slug: string, content: string, enabled: boolean): CompanionProfileConfigSkill | null {
  const normalized = content.replace(/\r\n/g, '\n');
  let name = slug;
  let description = '';
  let body = normalized.trim();
  if (normalized.startsWith('---\n')) {
    const lines = normalized.split('\n');
    let closing = -1;
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index]?.trim() === '---') {
        closing = index;
        break;
      }
    }
    if (closing > 0) {
      const reader = createBotSkillFrontmatterReader(4096);
      for (let index = 1; index < closing; index += 1) {
        reader.line(lines[index] ?? '');
      }
      const fields = reader.finish();
      const parsedName = (fields.get('name') ?? fields.get('displayName') ?? '').trim();
      const parsedDescription = (fields.get('description') ?? '').trim();
      if (parsedName) name = parsedName;
      if (parsedDescription) description = parsedDescription;
      body = lines.slice(closing + 1).join('\n').trim();
    }
  }
  if (!body) return null;
  return {
    slug,
    name: name.slice(0, 64),
    description: description.slice(0, 280),
    body: body.slice(0, 64 * 1024),
    enabled,
  };
}

function stripModelPreferences(
  parsed: ReturnType<typeof parseCompanionCapabilities>,
): CompanionProfileConfigCapabilities {
  if (!parsed) return {};
  const { modelChain: _chain, taskModel: _taskModel, ...portable } = parsed;
  return portable;
}

export async function buildCompanionProfileConfigSnapshot(input: {
  actor: CloudProfileSnapshotActor;
  rows: readonly CloudProfileSnapshotRow[];
  restoreAvatar?: (avatar: string | null) => Promise<RestoredCloudAvatar>;
}): Promise<CompanionProfileConfigResult> {
  const byKey = new Map(input.rows.map((row) => [row.key, row.value]));
  const rawProfile = byKey.get(COMPANION_PROFILE_KEY);
  const profile = isCompanionProfileSnapshot(rawProfile) ? rawProfile : null;
  if (!profile) {
    return { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' };
  }
  if (isCindyCompanion(input.actor.externalId, profile)) {
    return { ok: false, code: 'CINDY_IDENTITY_BLOCKED' };
  }
  const capabilities = stripModelPreferences(parseCompanionCapabilities(byKey.get(COMPANION_CAPABILITIES_KEY)));
  const skills: CompanionProfileConfigSkill[] = [];
  for (const row of input.rows) {
    if (!row.key.startsWith(COMPANION_SKILL_PREFIX)) continue;
    const slug = row.key.slice(COMPANION_SKILL_PREFIX.length);
    if (!slug || !row.value || typeof row.value !== 'object' || Array.isArray(row.value)) continue;
    const entry = row.value as Record<string, unknown>;
    if (typeof entry.content !== 'string' || !entry.content.trim()) continue;
    const parsed = parseSkillMarkdown(slug, entry.content, entry.enabled !== false);
    if (parsed) skills.push(parsed);
  }
  skills.sort((left, right) => left.slug.localeCompare(right.slug));
  const restore = input.restoreAvatar
    ?? ((avatar: string | null) => restoreCloudAvatar(avatar, undefined, { fallbackOnTransient: true }));
  let restoredAvatar: RestoredCloudAvatar | null = null;
  try {
    restoredAvatar = await restore(input.actor.avatar ?? null);
  } catch {
    restoredAvatar = null;
  }
  return {
    ok: true,
    snapshot: {
      name: profile.name.trim() || input.actor.name.trim() || 'Buddy',
      description: profile.description,
      identitySource: profile.soul,
      userContextSource: profile.user,
      ...(restoredAvatar && 'imageBase64' in restoredAvatar
        ? { avatarImageBase64: restoredAvatar.imageBase64 }
        : restoredAvatar && 'portable' in restoredAvatar
          ? { avatar: restoredAvatar.portable }
          : {}),
      skills,
      capabilities,
    },
  };
}
