import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { LIVE_BLACK_CAT_AVATAR } from '../../shared/botAvatarValue.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions } from '../localDb/schema.js';
import { withCompanionRequestGuard, type CompanionApi } from './types.js';

const CLOUD_AVATAR_PRESET = /^cindy:\/\/avatar\/preset\/(?:cindy|dash|lizi)$/;

export async function readCompanionActorProfile(botId: string) {
  const [saved] = await getDbClient().drizzle.select({ profile: botProfiles, capabilitiesJson: botProfileVersions.capabilitiesJson })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)).limit(1);
  if (!saved) throw new Error('PROFILE_UNAVAILABLE');
  return { profile: saved.profile, keepCloudAvatar: JSON.parse(saved.capabilitiesJson).cloudAvatarFallback === true };
}

export async function publishCompanionActorProfile(input: {
  actor: { id: string; name: string; avatar?: string | null; avatarSource?: string | null };
  profile: { id: string; displayName: string; avatar: string | null };
  keepCloudAvatar: boolean;
  supportsLiveBlackCat?: boolean;
  assertCurrent(): void;
  settle?: () => Promise<void>;
  api: CompanionApi;
  readAvatar(url: string): Promise<{ buffer: Buffer; mimeType: string }>;
  uploadAvatar(image: { buffer: Buffer; mimeType: string }): Promise<string>;
}) {
  const { actor, profile } = input;
  const guard = async () => {
    await input.settle?.();
    input.assertCurrent();
  };
  const publish = async (avatar: string | null, avatarSource: string | null) => {
    await guard();
    if (actor.name === profile.displayName && (actor.avatar ?? null) === avatar && (actor.avatarSource ?? null) === avatarSource) return;
    const data = { name: profile.displayName, avatar, avatarSource };
    await withCompanionRequestGuard(input.assertCurrent, () => input.api(`/actors/${actor.id}/profile`, 'POST', data));
    Object.assign(actor, data);
  };
  let source = actor.avatarSource ?? null;
  let avatar = actor.avatar ?? null;
  const saved = profile.avatar;
  const publishBlackCat = input.supportsLiveBlackCat && saved === LIVE_BLACK_CAT_AVATAR;
  const isLocalPreset = saved?.toLowerCase().startsWith('cindy://') && !publishBlackCat && !CLOUD_AVATAR_PRESET.test(saved);
  if (!input.keepCloudAvatar && !isLocalPreset) {
    source = saved?.startsWith('cindy-media://') ? createHash('sha256').update(saved).digest('hex') : null;
    avatar = source && actor.avatarSource === source ? avatar : saved || null;
    if (source && actor.avatarSource !== source) {
      await guard();
      const media = await input.readAvatar(saved!);
      if (media.buffer.length > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(media.mimeType))
        throw new Error('INVALID_AVATAR');
      await guard();
      try {
        avatar = await input.uploadAvatar(media);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'AVATAR_UPLOAD_FAILED' || actor.name === profile.displayName) throw error;
        await guard();
        const { profile: latest } = await readCompanionActorProfile(profile.id);
        if (latest.status === 'active' && latest.displayName === profile.displayName) {
          await publish(actor.avatar ?? null, actor.avatarSource ?? null);
        }
        throw error;
      }
    }
  }
  await publish(avatar, source);
}
