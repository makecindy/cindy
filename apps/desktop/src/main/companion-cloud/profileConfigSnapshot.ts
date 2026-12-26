import type {
  CompanionProfileConfigCapabilities,
  CompanionProfileConfigResult,
  CompanionProfileConfigSkill,
} from '../../shared/companionCloud.js';
import { createBotSkillFrontmatterReader } from '../maker-ipc/botSkillFrontmatter.js';
import { restoreCloudAvatar, type RestoredCloudAvatar } from './avatarRestore.js';
import { parseCompanionCapabilities } from './capabilities.js';
import { isCindyCompanion } from './merge.js';
import { parseCompanionSkillFiles } from './skillFiles.js';
import {
  COMPANION_CAPABILITIES_KEY,
  COMPANION_PROFILE_KEY,
  COMPANION_SKILL_FILES_PREFIX,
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

function makeUnreadableSkill(slug: string, name: string, enabled = false): CompanionProfileConfigSkill {
  return {
    slug,
    name: name.slice(0, 64),
    description: '',
    body: '',
    enabled,
  };
}

function parseSkillMarkdown(slug: string, content: string, enabled: boolean): CompanionProfileConfigSkill {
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
      const parsedName = fields.get('displayName')?.trim() || fields.get('name')?.trim() || '';
      const parsedDescription = (fields.get('description') ?? '').trim();
      if (parsedName) name = parsedName;
      if (parsedDescription) description = parsedDescription;
      body = lines.slice(closing + 1).join('\n').trim();
    }
  }
  const normalizedName = name.slice(0, 64) || slug.slice(0, 64);
  if (!body) return makeUnreadableSkill(slug, normalizedName, enabled);
  return {
    slug,
    name: normalizedName,
    description: description.slice(0, 280),
    body: body.slice(0, 64 * 1024),
    enabled,
  };
}

function fallbackSkillLabel(entry: Record<string, unknown>, slug: string): string {
  const rawDisplayName = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
  const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
  return (rawDisplayName || rawName || slug).slice(0, 64);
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
  const byKey = new Map(input.rows.map((row) => [row.key, row]));
  const rawProfile = byKey.get(COMPANION_PROFILE_KEY)?.value;
  const profile = isCompanionProfileSnapshot(rawProfile) ? rawProfile : null;
  if (!profile) {
    return { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' };
  }
  if (isCindyCompanion(input.actor.externalId, profile)) {
    return { ok: false, code: 'CINDY_IDENTITY_BLOCKED' };
  }
  const capabilities = stripModelPreferences(parseCompanionCapabilities(byKey.get(COMPANION_CAPABILITIES_KEY)?.value));
  const skills: CompanionProfileConfigSkill[] = [];
  let hasSluglessUnreadable = false;
  for (const [key, row] of byKey) {
    if (!key.startsWith(COMPANION_SKILL_PREFIX)) continue;
    if (row.value === null) continue;
    const slug = key.slice(COMPANION_SKILL_PREFIX.length);
    const trimmedSlug = slug.trim();
    if (!trimmedSlug) {
      hasSluglessUnreadable = true;
      continue;
    }
    if (!row.value || typeof row.value !== 'object' || Array.isArray(row.value)) {
      skills.push(makeUnreadableSkill(slug, trimmedSlug));
      continue;
    }
    const entry = row.value as Record<string, unknown>;
    if (typeof entry.content !== 'string' || !entry.content.trim()) {
      skills.push(makeUnreadableSkill(slug, fallbackSkillLabel(entry, trimmedSlug), entry.enabled !== false));
      continue;
    }
    const parsedSkill = parseSkillMarkdown(slug, entry.content, entry.enabled !== false);
    const sidecarRow = byKey.get(`${COMPANION_SKILL_FILES_PREFIX}${slug}`);
    let hasSidecarFiles = false;
    if (sidecarRow !== undefined && sidecarRow.value !== null) {
      const parsedSidecars = parseCompanionSkillFiles(sidecarRow.value);
      hasSidecarFiles = parsedSidecars === null
        || parsedSidecars.files.length > 0
        || parsedSidecars.omitted.length > 0
        || parsedSidecars.truncated;
    }
    skills.push(hasSidecarFiles ? { ...parsedSkill, hasSidecarFiles: true } : parsedSkill);
  }
  if (hasSluglessUnreadable) {
    skills.push(makeUnreadableSkill('', ''));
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
