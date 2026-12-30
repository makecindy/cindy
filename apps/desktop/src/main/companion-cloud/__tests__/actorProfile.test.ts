import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { LIVE_BLACK_CAT_AVATAR } from '../../../shared/botAvatarValue.js';
import { createAvatarWarning, publishCompanionActorProfile } from '../actorProfile.js';
import { fakeApi } from './fakes.js';

vi.mock('../../localDb/client/current.js', () => ({ getDbClient: vi.fn() }));

const previous = { avatar: 'https://cdn.example/old.png', avatarSource: 'previous' };
const uploaded = 'https://cdn.example/new.png';

function fixture(avatar: string | null = LIVE_BLACK_CAT_AVATAR) {
  const { api } = fakeApi(() => ({}));
  const readAvatar = vi.fn(async () => ({ buffer: Buffer.from('image'), mimeType: 'image/png' }));
  const uploadAvatar = vi.fn(async () => uploaded);
  const actor = { id: 'bot', name: 'Old', ...previous };
  const warn = vi.fn();
  const input = { warnAvatar: createAvatarWarning({ warn }), actor, profile: { displayName: 'New', avatar }, keepCloudAvatar: false,
    api, assertCurrent: vi.fn(), readAvatar, uploadAvatar };
  return { ...input, warn, publish: () => publishCompanionActorProfile(input) };
}

describe('companion actor profile publication', () => {
  it('uploads a live portrait once and reuses the public URL across renames', async () => {
    const f = fixture();
    await f.publish();
    const avatarSource = createHash('sha256').update(LIVE_BLACK_CAT_AVATAR).digest('hex');
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', avatar: uploaded, avatarSource });
    await f.publish();
    f.profile.displayName = 'Again';
    await f.publish();
    expect(f.api).toHaveBeenCalledTimes(2);
    expect(f.api).toHaveBeenLastCalledWith('/actors/bot/profile', 'POST', { name: 'Again', avatar: uploaded, avatarSource });
    expect(f.readAvatar).toHaveBeenCalledTimes(1);
    expect(f.uploadAvatar).toHaveBeenCalledTimes(1);
  });

  it.each(['🤖', 'https://cdn.example/avatar.png', null])('publishes %s directly without reading a file', async avatar => {
    const f = fixture(avatar);
    await f.publish();
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', avatar, avatarSource: null });
    expect(f.readAvatar).not.toHaveBeenCalled();
  });

  it.each([LIVE_BLACK_CAT_AVATAR, 'cindy://avatar/preset/cindy', 'cindy://avatar/live/unknown'])(
    'publishes only the rename when the runtime has no resource for %s', async avatar => {
      const f = fixture(avatar);
      f.readAvatar.mockRejectedValue(new Error('unavailable'));
      await f.publish();
      await f.publish();
      expect(f.api).toHaveBeenCalledTimes(1);
      expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', ...previous });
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

  it.each(['missing', 'invalid', 'failed', 'bad-url'])('publishes the rename and retries the avatar after %s', async failure => {
    const f = fixture('cindy-media://blobs/' + 'a'.repeat(64) + '.png');
    if (failure === 'missing') f.readAvatar.mockRejectedValueOnce(new Error('missing'));
    if (failure === 'invalid') f.readAvatar.mockResolvedValueOnce({ buffer: Buffer.alloc(0), mimeType: 'text/plain' });
    if (failure === 'failed') f.uploadAvatar.mockRejectedValueOnce(new Error('upload'));
    if (failure === 'bad-url') f.uploadAvatar.mockResolvedValueOnce('file:///private/photo.png');
    expect(await f.publish()).toMatchObject({ message: failure === 'missing' || failure === 'invalid' ? 'INVALID_AVATAR' : 'AVATAR_UPLOAD_FAILED' });
    expect(f.api).toHaveBeenCalledWith('/actors/bot/profile', 'POST', { name: 'New', ...previous });
    expect(await f.publish()).toBeUndefined();
    expect(f.actor.avatar).toBe(uploaded);
  });

  it('limits read diagnostics to a controlled stage and code, and suppresses repeats', async () => {
    const f = fixture();
    f.readAvatar.mockRejectedValue(Object.assign(new Error('/private/photo.png'), { code: 'EACCES' }));
    expect(await f.publish()).toBeUndefined();
    await f.publish();
    expect(f.warn.mock.calls).toEqual([['Companion avatar sync failed', { stage: 'read', code: 'AVATAR_READ_FAILED' }]]);
  });

  it('silently keeps the cloud avatar on optional file absence or cancellation', async () => {
    const f = fixture();
    f.readAvatar.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
    f.uploadAvatar.mockRejectedValueOnce(Object.assign(new Error(), { name: 'AbortError' }));
    expect(await f.publish()).toBeUndefined();
    expect(await f.publish()).toBeUndefined();
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.actor).toMatchObject({ name: 'New', ...previous });
  });

  it('does not publish a fallback after losing ownership during upload', async () => {
    const f = fixture();
    f.uploadAvatar.mockImplementationOnce(async () => {
      f.assertCurrent.mockImplementation(() => { throw new Error('OWNER_CHANGED'); });
      throw new Error('upload');
    });
    await expect(f.publish()).rejects.toThrow('OWNER_CHANGED');
    expect(f.api).not.toHaveBeenCalled();
    expect(f.warn).not.toHaveBeenCalled();
  });
});
