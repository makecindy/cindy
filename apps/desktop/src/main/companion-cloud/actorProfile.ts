import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { BOT_AVATAR_MAX_BYTES, isCindyBotAvatarValue, isSingleBotAvatarGrapheme } from '../../shared/botAvatarValue.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions } from '../localDb/schema.js';
import type { CompanionApi } from './types.js';

export async function readCompanionActorProfile(botId: string) {
  const [saved] = await getDbClient().drizzle.select({ profile: botProfiles, capabilitiesJson: botProfileVersions.capabilitiesJson })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)).limit(1);
  if (!saved) throw new Error('PROFILE_UNAVAILABLE');
  return { profile: saved.profile, keepCloudAvatar: JSON.parse(saved.capabilitiesJson).cloudAvatarFallback === true };
}

function isWebAvatar(value: string | null): boolean {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password;
}

interface Publication {
  actor: { id: string; name: string; avatar?: string | null; avatarSource?: string | null };
  profile: { displayName: string; avatar: string | null };
  keepCloudAvatar: boolean;
  assertCurrent(): void;
  settle?: () => Promise<void>;
  api: CompanionApi;
  readAvatar(url: string): Promise<{ buffer: Buffer; mimeType: string } | null>;
  uploadAvatar(image: { buffer: Buffer; mimeType: string }): Promise<string>;
}

function portableAvatar(value: string | null) {
  return !value || isWebAvatar(value) || isSingleBotAvatarGrapheme(value);
}

async function resolveActorAvatar(input: Publication, guard: () => Promise<void>) {
  const { actor, profile } = input;
  const current = actor.avatar ?? null;
  const fallback = portableAvatar(current)
    ? { avatar: current, avatarSource: actor.avatarSource ?? null }
    : { avatar: null, avatarSource: null };
  if (input.keepCloudAvatar) return fallback;
  const saved = profile.avatar;
  if (!saved || portableAvatar(saved)) return { avatar: saved || null, avatarSource: null };
  if (!saved.startsWith('cindy-media://') && !isCindyBotAvatarValue(saved)) return fallback;
  const avatarSource = createHash('sha256').update(saved).digest('hex');
  if (actor.avatarSource === avatarSource && isWebAvatar(current)) return fallback;
  await guard();
  const media = await input.readAvatar(saved).catch(() => null);
  if (!media || !media.buffer.length || media.buffer.length > BOT_AVATAR_MAX_BYTES ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(media.mimeType)) return fallback;
  await guard();
  const avatar = await input.uploadAvatar(media).catch(() => null);
  return isWebAvatar(avatar) ? { avatar, avatarSource } : fallback;
}

export async function publishCompanionActorProfile(input: Publication) {
  const { actor, profile } = input;
  const guard = async () => {
    await input.settle?.();
    input.assertCurrent();
  };
  const { avatar, avatarSource: source } = await resolveActorAvatar(input, guard);
  await guard();
  if (actor.name === profile.displayName && (actor.avatar ?? null) === avatar && (actor.avatarSource ?? null) === source) return;
  await input.api(`/actors/${actor.id}/profile`, 'POST', { name: profile.displayName, avatar, avatarSource: source });
  Object.assign(actor, { name: profile.displayName, avatar, avatarSource: source });
}
