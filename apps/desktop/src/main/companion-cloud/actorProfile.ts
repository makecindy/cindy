import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions } from '../localDb/schema.js';
import type { CompanionApi } from './types.js';

export async function readCompanionActorProfile(botId: string) {
  // Use one SQLite snapshot so a fallback avatar written by restoration never
  // replaces the real one on the server.
  const [saved] = await getDbClient().drizzle.select({ profile: botProfiles, capabilitiesJson: botProfileVersions.capabilitiesJson })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)).limit(1);
  if (!saved) throw new Error('PROFILE_UNAVAILABLE');
  return { profile: saved.profile, keepCloudAvatar: JSON.parse(saved.capabilitiesJson).cloudAvatarFallback === true };
}

export async function publishCompanionActorProfile(input: {
  actor: { id: string; name: string; avatar?: string | null; avatarSource?: string | null };
  profile: { displayName: string; avatar: string | null };
  keepCloudAvatar: boolean;
  assertCurrent(): void;
  api: CompanionApi;
  readAvatar(url: string): Promise<{ buffer: Buffer; mimeType: string }>;
  uploadAvatar(image: { buffer: Buffer; mimeType: string }): Promise<string>;
}) {
  const { actor, profile } = input;
  input.assertCurrent();
  let source = actor.avatarSource ?? null;
  let avatar = actor.avatar ?? null;
  if (!input.keepCloudAvatar) {
    const saved = profile.avatar;
    source = saved?.startsWith('cindy-media://') ? createHash('sha256').update(saved).digest('hex') : null;
    avatar = source && actor.avatarSource === source ? avatar : saved || null;
    if (source && actor.avatarSource !== source) {
      const media = await input.readAvatar(saved!);
      input.assertCurrent();
      if (media.buffer.length > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(media.mimeType))
        throw new Error('INVALID_AVATAR');
      input.assertCurrent();
      avatar = await input.uploadAvatar(media);
    }
  }
  input.assertCurrent();
  if (actor.name === profile.displayName && (actor.avatar ?? null) === avatar && (actor.avatarSource ?? null) === source) return;
  await input.api(`/actors/${actor.id}/profile`, 'POST', { name: profile.displayName, avatar, avatarSource: source }, undefined, { assertCurrent: input.assertCurrent });
  input.assertCurrent();
  Object.assign(actor, { name: profile.displayName, avatar, avatarSource: source });
}
