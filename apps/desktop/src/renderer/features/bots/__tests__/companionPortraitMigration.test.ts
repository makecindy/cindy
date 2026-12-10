// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PortraitMatch } from '../../../../shared/companionPortraitFingerprint';

const MANAGED = `cindy-media://blobs/${'0f3c2a9b'.repeat(8)}.png`;
const OTHER_MANAGED = `cindy-media://blobs/${'ab'.repeat(32)}.png`;

function managedAvatar(seed: number): string {
  return `cindy-media://blobs/${seed.toString(16).padStart(64, '0')}.png`;
}

const legacyMatch: PortraitMatch = { index: 3, source: 'gallery-17', distance: 2, margin: 20 };
const animatedMatch: PortraitMatch = { index: 4, source: 'animated', distance: 1, margin: 30 };

const h = vi.hoisted(() => ({
  profiles: [] as Array<{ id: string; name: string; avatar: string }>,
  identify: vi.fn(),
  render: vi.fn(),
  save: vi.fn(),
  log: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => h.log }));
vi.mock('../botStore', () => ({
  useBotProfiles: () => h.profiles,
  getBotProfiles: () => h.profiles,
  chooseBotAvatar: (botId: string, imageBase64: string, expectedAvatar: string) => h.save(botId, imageBase64, expectedAvatar),
}));
vi.mock('../animated-avatar/companionPortraitIdentity', () => ({
  identifyCompanionPortrait: (artwork: string) => h.identify(artwork),
}));
vi.mock('../animated-avatar/companionPortraitArt', () => ({
  galleryPortrait: (index: number) => h.render(index),
}));

import {
  companionPortraitMigrationAttemptCountForTests,
  migrateLegacyCompanionPortrait,
  resetCompanionPortraitMigrationForTests,
  useCompanionPortraitMigration,
} from '../animated-avatar/companionPortraitMigration';

function deps(match: PortraitMatch | null, avatar: string = MANAGED) {
  return {
    identify: vi.fn<(artwork: string) => Promise<PortraitMatch | null>>(async () => match),
    render: vi.fn<(index: number) => Promise<string>>(async (index) => `data:image/png;base64,portrait-${index}`),
    save: vi.fn<(botId: string, imageBase64: string, expectedAvatar: string) => Promise<unknown>>(async () => undefined),
    readAvatar: vi.fn<(botId: string) => string | null>(() => avatar),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

beforeEach(() => {
  dataOwnerTesting.reset();
  resetCompanionPortraitMigrationForTests();
  h.profiles = [];
  h.identify.mockReset();
  h.render.mockReset();
  h.save.mockReset();
  for (const level of Object.values(h.log)) level.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('migrateLegacyCompanionPortrait', () => {
  it('re-saves a recognised legacy portrait with the animated artwork', async () => {
    const mocks = deps(legacyMatch);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(true);
    expect(mocks.identify).toHaveBeenCalledWith(MANAGED);
    expect(mocks.render).toHaveBeenCalledWith(3);
    expect(mocks.save).toHaveBeenCalledWith('bot-1', 'portrait-3', MANAGED);
  });

  it('returns false when the avatar fence rejects the write', async () => {
    const mocks = deps(legacyMatch);
    mocks.save.mockRejectedValueOnce(Object.assign(new Error('Buddy avatar changed during update'), { code: 'PRECONDITION_FAILED' }));
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.save).toHaveBeenCalledWith('bot-1', 'portrait-3', MANAGED);
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: write rejected', {
      botId: 'bot-1',
      error: 'Error: Buddy avatar changed during update',
    });
  });

  it('leaves animated artwork, unknown images, emoji and presets untouched', async () => {
    const animated = deps(animatedMatch);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, animated)).resolves.toBe(false);
    const unknown = deps(null);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, unknown)).resolves.toBe(false);
    const emoji = deps({ index: 3, source: 'gallery-26', distance: 1, margin: 20 });
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: '🐱' }, emoji)).resolves.toBe(false);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: 'cindy://avatar/preset/cindy' }, emoji)).resolves.toBe(false);
    for (const mocks of [animated, unknown, emoji]) expect(mocks.save).not.toHaveBeenCalled();
    expect(emoji.identify).not.toHaveBeenCalled();
  });

  it('abandons the write when the data owner changed during identification', async () => {
    setDataOwnerGeneration('account-a');
    const pending = deferred<PortraitMatch | null>();
    const mocks = deps(null);
    mocks.identify.mockReturnValueOnce(pending.promise);
    const run = migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks);
    setDataOwnerGeneration('account-b');
    pending.resolve(legacyMatch);
    await expect(run).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: data owner changed', { botId: 'bot-1' });
  });

  it('abandons the write when the data owner changed during rendering', async () => {
    setDataOwnerGeneration('account-a');
    const pending = deferred<string>();
    const mocks = deps(legacyMatch);
    mocks.render.mockReturnValueOnce(pending.promise);
    const run = migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks);
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1));
    setDataOwnerGeneration('account-b');
    pending.resolve('data:image/png;base64,portrait-3');
    await expect(run).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: data owner changed', { botId: 'bot-1' });
  });

  it('never rewrites artwork that is not a recognised legacy portrait source', async () => {
    const unknownSource = deps({ index: 5, source: 'gallery-99', distance: 2, margin: 20 });
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, unknownSource)).resolves.toBe(false);
    expect(unknownSource.render).not.toHaveBeenCalled();
    expect(unknownSource.save).not.toHaveBeenCalled();
  });

  it('abandons the write when the profile avatar changed before the write', async () => {
    const mocks = deps(legacyMatch, OTHER_MANAGED);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: avatar changed', { botId: 'bot-1' });
  });

  it('abandons the write when the profile left the roster before the write', async () => {
    const mocks = deps(legacyMatch);
    mocks.readAvatar.mockReturnValue(null);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: avatar changed', { botId: 'bot-1' });
  });
});

describe('useCompanionPortraitMigration', () => {
  it('attempts each profile and avatar pair only once across roster emissions', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.identify.mockResolvedValue(legacyMatch);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    h.profiles = [...h.profiles];
    view.rerender();
    await Promise.resolve();
    expect(h.identify).toHaveBeenCalledTimes(1);
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('does not retry a profile whose write was rejected by the avatar fence', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.identify.mockResolvedValue(legacyMatch);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockRejectedValue(Object.assign(new Error('Buddy avatar changed during update'), { code: 'PRECONDITION_FAILED' }));
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    h.profiles = [...h.profiles];
    view.rerender();
    await Promise.resolve();
    expect(h.identify).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('keeps migrating other profiles when one profile fails', async () => {
    h.profiles = [
      { id: 'bot-1', name: 'One', avatar: MANAGED },
      { id: 'bot-2', name: 'Two', avatar: OTHER_MANAGED },
    ];
    h.identify.mockImplementation(async (artwork: string) => {
      if (artwork === MANAGED) throw new Error('scan failed');
      return { index: 5, source: 'gallery-26', distance: 2, margin: 20 };
    });
    h.render.mockResolvedValue('data:image/png;base64,portrait-5');
    h.save.mockResolvedValue(null);
    renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(h.save).toHaveBeenCalledWith('bot-2', 'portrait-5', OTHER_MANAGED);
    expect(h.identify).toHaveBeenCalledTimes(2);
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration failed', { botId: 'bot-1', error: 'Error: scan failed' });
  });

  it('re-attempts every roster entry after the data owner switches', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.identify.mockResolvedValue(legacyMatch);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockResolvedValue(null);
    renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
    act(() => setDataOwnerGeneration('account-b'));
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(2));
    expect(h.identify).toHaveBeenCalledTimes(2);
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
  });

  it('keeps only migratable avatars in the attempt ledger', async () => {
    h.profiles = [
      { id: 'bot-1', name: 'One', avatar: '🐱' },
      { id: 'bot-2', name: 'Two', avatar: 'cindy://avatar/preset/cindy' },
      { id: 'bot-3', name: 'Three', avatar: MANAGED },
    ];
    h.identify.mockResolvedValue(null);
    renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.identify).toHaveBeenCalledTimes(1));
    expect(h.identify).toHaveBeenCalledWith(MANAGED);
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
  });

  it('bounds the attempt ledger and retries a record it had to evict', async () => {
    h.profiles = Array.from({ length: 129 }, (_, index) => ({
      id: `bot-${index}`,
      name: `Bot ${index}`,
      avatar: managedAvatar(index),
    }));
    h.identify.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.identify).toHaveBeenCalledTimes(129));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(128);
    h.profiles = [...h.profiles];
    view.rerender();
    await waitFor(() => expect(h.identify).toHaveBeenCalledTimes(130));
    expect(h.identify).toHaveBeenLastCalledWith(managedAvatar(0));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(128);
  });

  it('re-identifies the saved animated artwork when the avatar changes without a second write', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.identify.mockImplementation(async (artwork: string) => (artwork === OTHER_MANAGED ? animatedMatch : legacyMatch));
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockImplementation(async (botId: string) => {
      h.profiles = h.profiles.map((profile) => (profile.id === botId ? { ...profile, avatar: OTHER_MANAGED } : profile));
      return null;
    });
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(h.profiles[0].avatar).toBe(OTHER_MANAGED);
    view.rerender();
    await waitFor(() => expect(h.identify).toHaveBeenCalledTimes(2));
    expect(h.identify).toHaveBeenLastCalledWith(OTHER_MANAGED);
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
  });
});
