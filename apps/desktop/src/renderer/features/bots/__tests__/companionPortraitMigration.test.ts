// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { LegacyPortraitSignatureMatch } from '../animated-avatar/companionPortraitIdentity';

const MANAGED = `cindy-media://blobs/${'0f3c2a9b'.repeat(8)}.png`;
const OTHER_MANAGED = `cindy-media://blobs/${'ab'.repeat(32)}.png`;

function managedAvatar(seed: number): string {
  return `cindy-media://blobs/${seed.toString(16).padStart(64, '0')}.png`;
}

const legacySignature: LegacyPortraitSignatureMatch = { index: 3, source: 'gallery-17' };

const h = vi.hoisted(() => ({
  profiles: [] as Array<{ id: string; name: string; avatar: string }>,
  verify: vi.fn(),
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
  identifyLegacyPortraitSignature: (artwork: string) => h.verify(artwork),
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

function deps(match: LegacyPortraitSignatureMatch | null, avatar: string = MANAGED) {
  return {
    verify: vi.fn<(artwork: string) => Promise<LegacyPortraitSignatureMatch | null>>(async () => match),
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

function stubHostClientMode(enabled: boolean): void {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: enabled ? { hostClientMode: true } : undefined });
}

beforeEach(() => {
  dataOwnerTesting.reset();
  resetCompanionPortraitMigrationForTests();
  h.profiles = [];
  h.verify.mockReset();
  h.render.mockReset();
  h.save.mockReset();
  for (const level of Object.values(h.log)) level.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  stubHostClientMode(false);
});

describe('migrateLegacyCompanionPortrait', () => {
  it('re-saves a portrait whose stored bytes carry a legacy signature', async () => {
    const mocks = deps(legacySignature);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(true);
    expect(mocks.verify).toHaveBeenCalledWith(MANAGED);
    expect(mocks.render).toHaveBeenCalledWith(3);
    expect(mocks.save).toHaveBeenCalledWith('bot-1', 'portrait-3', MANAGED);
  });

  it('returns false when the avatar fence rejects the write', async () => {
    const mocks = deps(legacySignature);
    mocks.save.mockRejectedValueOnce(Object.assign(new Error('Buddy avatar changed during update'), { code: 'PRECONDITION_FAILED' }));
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.save).toHaveBeenCalledWith('bot-1', 'portrait-3', MANAGED);
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: write rejected', {
      botId: 'bot-1',
      error: 'Error: Buddy avatar changed during update',
    });
  });

  it('leaves unrecognised artwork, emoji and presets untouched', async () => {
    const unknown = deps(null);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, unknown)).resolves.toBe(false);
    expect(unknown.verify).toHaveBeenCalledWith(MANAGED);
    const unmanaged = deps(legacySignature);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: '🐱' }, unmanaged)).resolves.toBe(false);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: 'cindy://avatar/preset/cindy' }, unmanaged)).resolves.toBe(false);
    expect(unmanaged.verify).not.toHaveBeenCalled();
    for (const mocks of [unknown, unmanaged]) expect(mocks.save).not.toHaveBeenCalled();
  });

  it('abandons the write when the data owner changed during verification', async () => {
    setDataOwnerGeneration('account-a');
    const pending = deferred<LegacyPortraitSignatureMatch | null>();
    const mocks = deps(null);
    mocks.verify.mockReturnValueOnce(pending.promise);
    const run = migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks);
    setDataOwnerGeneration('account-b');
    pending.resolve(legacySignature);
    await expect(run).resolves.toBe(false);
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: data owner changed', { botId: 'bot-1' });
  });

  it('abandons the write when the data owner changed during rendering', async () => {
    setDataOwnerGeneration('account-a');
    const pending = deferred<string>();
    const mocks = deps(legacySignature);
    mocks.render.mockReturnValueOnce(pending.promise);
    const run = migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks);
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1));
    setDataOwnerGeneration('account-b');
    pending.resolve('data:image/png;base64,portrait-3');
    await expect(run).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: data owner changed', { botId: 'bot-1' });
  });

  it('abandons the write when the profile avatar changed before the write', async () => {
    const mocks = deps(legacySignature, OTHER_MANAGED);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: avatar changed', { botId: 'bot-1' });
  });

  it('abandons the write when the profile left the roster before the write', async () => {
    const mocks = deps(legacySignature);
    mocks.readAvatar.mockReturnValue(null);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration abandoned: avatar changed', { botId: 'bot-1' });
  });

  it('never writes in host client mode', async () => {
    stubHostClientMode(true);
    const mocks = deps(legacySignature);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(false);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

describe('useCompanionPortraitMigration', () => {
  it('attempts each profile and avatar pair only once across roster emissions', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.verify.mockResolvedValue(legacySignature);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    h.profiles = [...h.profiles];
    view.rerender();
    await Promise.resolve();
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('does not retry a profile whose write was rejected by the avatar fence', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.verify.mockResolvedValue(legacySignature);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockRejectedValue(Object.assign(new Error('Buddy avatar changed during update'), { code: 'PRECONDITION_FAILED' }));
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    h.profiles = [...h.profiles];
    view.rerender();
    await Promise.resolve();
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('keeps migrating other profiles when one profile fails', async () => {
    h.profiles = [
      { id: 'bot-1', name: 'One', avatar: MANAGED },
      { id: 'bot-2', name: 'Two', avatar: OTHER_MANAGED },
    ];
    h.verify.mockImplementation(async (artwork: string) => {
      if (artwork === MANAGED) throw new Error('scan failed');
      return { index: 5, source: 'gallery-26' };
    });
    h.render.mockResolvedValue('data:image/png;base64,portrait-5');
    h.save.mockResolvedValue(null);
    renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(h.save).toHaveBeenCalledWith('bot-2', 'portrait-5', OTHER_MANAGED);
    expect(h.verify).toHaveBeenCalledTimes(2);
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.log.warn).toHaveBeenCalledWith('legacy portrait migration failed', { botId: 'bot-1', error: 'Error: scan failed' });
  });

  it('re-verifies the saved artwork when the avatar changes without a second write', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.verify.mockImplementation(async (artwork: string) => (artwork === OTHER_MANAGED ? null : legacySignature));
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockImplementation(async (botId: string) => {
      h.profiles = h.profiles.map((profile) => (profile.id === botId ? { ...profile, avatar: OTHER_MANAGED } : profile));
      return null;
    });
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(h.profiles[0].avatar).toBe(OTHER_MANAGED);
    view.rerender();
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(2));
    expect(h.verify).toHaveBeenLastCalledWith(OTHER_MANAGED);
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('verifies each of 256 distinct avatars once while the roster keeps being republished', async () => {
    h.profiles = Array.from({ length: 256 }, (_, index) => ({
      id: `bot-${index}`,
      name: `Bot ${index}`,
      avatar: managedAvatar(index),
    }));
    h.verify.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(256));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(256);
    for (let round = 0; round < 3; round++) {
      h.profiles = h.profiles.map((profile) => ({ ...profile }));
      view.rerender();
      await Promise.resolve();
    }
    expect(h.verify).toHaveBeenCalledTimes(256);
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(256);
  });

  it('prunes the attempt ledger down to the current roster', async () => {
    h.profiles = [
      { id: 'bot-1', name: 'One', avatar: MANAGED },
      { id: 'bot-2', name: 'Two', avatar: OTHER_MANAGED },
      { id: 'bot-3', name: 'Three', avatar: managedAvatar(3) },
    ];
    h.verify.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(3));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(3);
    h.profiles = h.profiles.slice(0, 2);
    view.rerender();
    await waitFor(() => expect(companionPortraitMigrationAttemptCountForTests()).toBe(2));
    h.profiles = [...h.profiles, { id: 'bot-3', name: 'Three', avatar: managedAvatar(3) }];
    view.rerender();
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(4));
    expect(h.verify).toHaveBeenLastCalledWith(managedAvatar(3));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(3);
  });

  it('drops the record of a profile whose avatar changed', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.verify.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(1));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: OTHER_MANAGED }];
    view.rerender();
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(2));
    expect(h.verify).toHaveBeenLastCalledWith(OTHER_MANAGED);
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
  });

  it('stops the old queue when the data owner switches mid-run', async () => {
    setDataOwnerGeneration('account-a');
    h.profiles = [
      { id: 'bot-1', name: 'One', avatar: MANAGED },
      { id: 'bot-2', name: 'Two', avatar: OTHER_MANAGED },
    ];
    const pending = deferred<LegacyPortraitSignatureMatch | null>();
    h.verify.mockReturnValueOnce(pending.promise).mockResolvedValue(null);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockResolvedValue(null);
    const view = renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(1));
    expect(h.verify).toHaveBeenCalledWith(MANAGED);
    act(() => {
      h.profiles = [];
      setDataOwnerGeneration('account-b');
    });
    view.rerender();
    pending.resolve(legacySignature);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.render).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('re-attempts the roster after the data owner switches', async () => {
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.verify.mockResolvedValue(legacySignature);
    h.render.mockResolvedValue('data:image/png;base64,portrait-3');
    h.save.mockResolvedValue(null);
    renderHook(() => useCompanionPortraitMigration());
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
    act(() => setDataOwnerGeneration('account-b'));
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(2));
    expect(h.verify).toHaveBeenCalledTimes(2);
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(1);
  });

  it('never reads, verifies or writes in host client mode', async () => {
    stubHostClientMode(true);
    h.profiles = [{ id: 'bot-1', name: 'One', avatar: MANAGED }];
    h.verify.mockResolvedValue(legacySignature);
    renderHook(() => useCompanionPortraitMigration());
    await act(async () => {
      await Promise.resolve();
    });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(companionPortraitMigrationAttemptCountForTests()).toBe(0);
  });
});
