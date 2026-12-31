import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { LIVE_BLACK_CAT_AVATAR } from '../../../shared/botAvatarValue.js';
import { createAvatarWarning, publishCompanionActorProfile } from '../actorProfile.js';
import { fakeApi } from './fakes.js';

vi.mock('../../localDb/client/current.js', () => {
  const query = {
    select: () => query, from: () => query, innerJoin: () => query, where: () => query,
    limit: () => [{ profile: { displayName: 'New', status: 'active' }, capabilitiesJson: '{}' }],
  };
  return { getDbClient: () => ({ drizzle: query }) };
});

const managed = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';

const previous = { avatar: 'https://cdn.example/old.png', avatarSource: 'previous' };
const uploaded = 'https://cdn.example/new.png';

function fixture(avatar: string | null = managed) {
  const { api } = fakeApi(() => ({}));
  const readAvatar = vi.fn(async () => ({ buffer: Buffer.from('image'), mimeType: 'image/png' }));
  const uploadAvatar = vi.fn(async () => uploaded);
  const actor = { id: 'bot', name: 'Old', ...previous };
  const warn = vi.fn();
  const input = { warnAvatar: createAvatarWarning({ warn }), actor, profile: { id: 'bot', displayName: 'New', avatar }, keepCloudAvatar: false,
    api, assertCurrent: vi.fn(), readAvatar, uploadAvatar };
  return { ...input, warn, publish: () => publishCompanionActorProfile(input) };
}

describe('companion actor profile publication', () => {
  it('uploads a managed portrait once and reuses the public URL across renames', async () => {
    const f = fixture();
    await f.publish();
    const avatarSource = createHash('sha256').update(managed).digest('hex');
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', avatar: uploaded, avatarSource });
    await f.publish();
    f.profile.displayName = 'Again';
    await f.publish();
    expect(f.api).toHaveBeenCalledTimes(2);
    expect(f.api).toHaveBeenLastCalledWith('/actors/bot/profile', 'POST', { name: 'Again', avatar: uploaded, avatarSource });
    expect(f.readAvatar).toHaveBeenCalledTimes(1);
    expect(f.uploadAvatar).toHaveBeenCalledTimes(1);
  });

  it('uses a static portrait only until live support is advertised', async () => {
    const f = fixture(LIVE_BLACK_CAT_AVATAR);
    const readLivePortrait = vi.fn(async () => Buffer.from('image'));
    const input = { ...f, readLivePortrait };
    await publishCompanionActorProfile(input);
    expect(f.actor.avatar).toBe(uploaded);
    await publishCompanionActorProfile(input);
    await publishCompanionActorProfile({ ...input, supportsLiveBlackCat: true });
    expect(f.actor.avatar).toBe(LIVE_BLACK_CAT_AVATAR);
    expect(readLivePortrait).toHaveBeenCalledTimes(1);
    expect(f.uploadAvatar).toHaveBeenCalledTimes(1);
  });

  it.each(['ENOENT', 'ABORT_ERR'])('keeps the cloud avatar silently on optional portrait %s', async code => {
    const f = fixture(LIVE_BLACK_CAT_AVATAR);
    const readLivePortrait = vi.fn().mockRejectedValue(Object.assign(new Error(), { code }));
    await publishCompanionActorProfile({ ...f, readLivePortrait });
    expect(f.actor).toMatchObject({ name: 'New', ...previous });
    expect(f.warn).not.toHaveBeenCalled();
  });

  it.each(['cindy://avatar/preset/cindy', '🤖', 'https://cdn.example/avatar.png', null])('publishes %s directly without reading a file', async avatar => {
    const f = fixture(avatar);
    await f.publish();
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', avatar, avatarSource: null });
    expect(f.readAvatar).not.toHaveBeenCalled();
  });

  it.each([LIVE_BLACK_CAT_AVATAR, 'cindy://avatar/live/unknown'])(
    'publishes only the rename when the runtime has no resource for %s', async avatar => {
      const f = fixture(avatar);

      await f.publish();
      await f.publish();
      expect(f.api).toHaveBeenCalledTimes(1);
      expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', ...previous });
      expect(f.readAvatar).not.toHaveBeenCalled();
      expect(f.uploadAvatar).not.toHaveBeenCalled();
    },
  );

  it.each(['file:///private/photo.png', 'custom://avatar', 'data:image/png,test'])('keeps %s local', async avatar => {
    const f = fixture(avatar);
    await f.publish();
    await f.publish();
    expect(f.api).toHaveBeenCalledTimes(1);
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', ...previous });
    expect(f.readAvatar).not.toHaveBeenCalled();
  });

  it.each(['failed', 'bad-url'])('publishes the rename and retries the avatar after upload %s', async failure => {
    const f = fixture();
    if (failure === 'failed') f.uploadAvatar.mockRejectedValueOnce(new Error('AVATAR_UPLOAD_FAILED'));
    if (failure === 'bad-url') f.uploadAvatar.mockResolvedValueOnce('file:///private/photo.png');
    await expect(f.publish()).rejects.toMatchObject({ message: 'AVATAR_UPLOAD_FAILED' });
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', ...previous });
    expect(await f.publish()).toBeUndefined();
    expect(f.actor.avatar).toBe(uploaded);
  });

  it.each(['missing', 'invalid'])('propagates managed avatar %s without publishing a fallback rename', async failure => {
    const f = fixture();
    if (failure === 'missing') f.readAvatar.mockRejectedValueOnce(new Error('missing'));
    if (failure === 'invalid') f.readAvatar.mockResolvedValueOnce({ buffer: Buffer.alloc(0), mimeType: 'text/plain' });
    await expect(f.publish()).rejects.toMatchObject({ message: 'INVALID_AVATAR' });
    expect(f.api).not.toHaveBeenCalled();
    expect(await f.publish()).toBeUndefined();
    expect(f.actor).toMatchObject({ name: 'New', avatar: uploaded });
  });

  it('limits read diagnostics to a controlled stage and code, and suppresses repeats', async () => {
    const f = fixture();
    f.readAvatar.mockRejectedValue(Object.assign(new Error('/private/photo.png'), { code: 'EACCES' }));
    await expect(f.publish()).rejects.toThrow('INVALID_AVATAR');
    await expect(f.publish()).rejects.toThrow('INVALID_AVATAR');
    expect(f.api).not.toHaveBeenCalled();
    expect(f.warn.mock.calls).toEqual([['Companion avatar sync failed', { stage: 'read', code: 'AVATAR_READ_FAILED' }]]);
  });

  it('does not publish a stale rename after an upload failure', async () => {
    const f = fixture();
    f.profile.displayName = 'Stale';
    f.uploadAvatar.mockRejectedValueOnce(new Error('AVATAR_UPLOAD_FAILED'));
    await expect(f.publish()).rejects.toThrow('AVATAR_UPLOAD_FAILED');
    expect(f.api).not.toHaveBeenCalled();
  });

  it('does not publish a fallback after losing ownership during upload', async () => {
    const f = fixture();
    f.uploadAvatar.mockImplementationOnce(async () => {
      f.assertCurrent.mockImplementation(() => { throw new Error('OWNER_CHANGED'); });
      throw new Error('AVATAR_UPLOAD_FAILED');
    });
    await expect(f.publish()).rejects.toThrow('OWNER_CHANGED');
    expect(f.api).not.toHaveBeenCalled();
    expect(f.warn).not.toHaveBeenCalled();
  });
});
