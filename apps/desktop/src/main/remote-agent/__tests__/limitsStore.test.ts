import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', owner: 'a', pending: false }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  ownerScopedUserDataPath: (name: string) => state.root + '/' + state.owner + '/' + name,
  isAppSessionBoundaryPending: () => state.pending,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {} }) }));
import { onRemoteAgentLimitsChanged, readRemoteAgentLimitsState, saveRemoteAgentLimits } from '../host/limitsStore';
import { withCrossProcessLock } from '../../device-link/crossProcessLock';
import {
  DEFAULT_REMOTE_AGENT_LIMITS,
  effectiveGuestHomeRetentionDays,
  isRemoteAgentLimits,
} from '../../../shared/remoteAgentLimits';

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-limit-store-'));
  state.owner = 'a'; state.pending = false;
});
afterEach(async () => { await fs.rm(state.root, { recursive: true, force: true }); });

describe('remote task limit overrides', () => {
  it('only persists supplied fields and preserves earlier explicit choices', async () => {
    await saveRemoteAgentLimits({ perDevice: 24 });
    expect(readRemoteAgentLimitsState()).toMatchObject({
      value: { perDevice: 24, total: 64 }, customizedKeys: ['perDevice'],
    });
    expect(JSON.parse(await fs.readFile(path.join(state.root, 'a', 'remote-agent-limits.json'), 'utf8'))).toEqual({ perDevice: 24 });
    await saveRemoteAgentLimits({ total: 80 });
    await saveRemoteAgentLimits({ perDevice: 16 });
    expect(readRemoteAgentLimitsState()).toMatchObject({
      value: { perDevice: 16, total: 80 }, customizedKeys: ['perDevice', 'total'],
    });
    await expect(saveRemoteAgentLimits({ total: 8 })).rejects.toThrow('INVALID_PARAMS');
    expect(readRemoteAgentLimitsState().value).toEqual({
      ...DEFAULT_REMOTE_AGENT_LIMITS,
      perDevice: 16,
      total: 80,
    });
  });

  it('validates concurrent partial updates against the value inside the write lock', async () => {
    await saveRemoteAgentLimits({ perDevice: 16, total: 64 });
    const results = await Promise.allSettled([
      saveRemoteAgentLimits({ perDevice: 60 }), saveRemoteAgentLimits({ total: 32 }),
    ]);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(isRemoteAgentLimits(readRemoteAgentLimitsState().value)).toBe(true);
  });
  it('keeps explicit defaults, isolates accounts, and resets by deleting overrides', async () => {
    expect(readRemoteAgentLimitsState().isCustomized).toBe(false);
    await saveRemoteAgentLimits({ perDevice: 16, total: 64 });
    expect(readRemoteAgentLimitsState().customizedKeys).toEqual(['perDevice', 'total']);
    await saveRemoteAgentLimits({ perDevice: 32, total: 128 });
    state.owner = 'b';
    expect(readRemoteAgentLimitsState().value).toEqual(DEFAULT_REMOTE_AGENT_LIMITS);
    state.owner = 'a';
    expect(readRemoteAgentLimitsState().value).toEqual({
      ...DEFAULT_REMOTE_AGENT_LIMITS,
      perDevice: 32,
      total: 128,
    });
    await saveRemoteAgentLimits(null);
    expect(readRemoteAgentLimitsState()).toMatchObject({ isCustomized: false, value: DEFAULT_REMOTE_AGENT_LIMITS });
  });
  it('reads idle reclaim minutes from files written before the setting existed and stores 0 as an explicit choice', async () => {
    await fs.mkdir(path.join(state.root, 'a'), { recursive: true });
    await fs.writeFile(path.join(state.root, 'a', 'remote-agent-limits.json'), JSON.stringify({ perDevice: 24 }));
    expect(readRemoteAgentLimitsState().value).toEqual({
      ...DEFAULT_REMOTE_AGENT_LIMITS,
      perDevice: 24,
    });
    await saveRemoteAgentLimits({ idleMinutes: 0 });
    expect(readRemoteAgentLimitsState()).toMatchObject({
      value: { ...DEFAULT_REMOTE_AGENT_LIMITS, perDevice: 24, idleMinutes: 0 },
      customizedKeys: ['perDevice', 'idleMinutes'],
    });
    expect(JSON.parse(await fs.readFile(path.join(state.root, 'a', 'remote-agent-limits.json'), 'utf8')))
      .toEqual({ perDevice: 24, idleMinutes: 0 });
  });

  it('defaults guest-home retention to disabled (-1), enforces positive days when enabled, and notifies listeners', async () => {
    const onChanged = vi.fn();
    const off = onRemoteAgentLimitsChanged(onChanged);
    try {
      expect(readRemoteAgentLimitsState().value).toMatchObject({
        guestHomeRetentionEnabled: false,
        guestHomeRetentionDays: -1,
      });
      expect(effectiveGuestHomeRetentionDays(readRemoteAgentLimitsState().value)).toBeNull();

      await expect(saveRemoteAgentLimits({ guestHomeRetentionEnabled: true })).rejects.toThrow('INVALID_PARAMS');
      expect(onChanged).not.toHaveBeenCalled();

      await saveRemoteAgentLimits({ guestHomeRetentionEnabled: true, guestHomeRetentionDays: 14 });
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(readRemoteAgentLimitsState()).toMatchObject({
        value: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 14 },
        customizedKeys: ['guestHomeRetentionEnabled', 'guestHomeRetentionDays'],
      });
      expect(effectiveGuestHomeRetentionDays(readRemoteAgentLimitsState().value)).toBe(14);

      await saveRemoteAgentLimits({ guestHomeRetentionEnabled: false, guestHomeRetentionDays: -1 });
      expect(onChanged).toHaveBeenCalledTimes(2);
      expect(effectiveGuestHomeRetentionDays(readRemoteAgentLimitsState().value)).toBeNull();
    } finally {
      off();
    }
  });

  it.each([
    { perDevice: 0, total: 64 }, { perDevice: 2, total: 1 },
    { perDevice: 1.5, total: 64 }, { perDevice: 16, total: 1001 },
    { perDevice: NaN, total: 64 }, { perDevice: 16, total: Infinity },
    { perDevice: 16, total: 64, idleMinutes: -1 }, { perDevice: 16, total: 64, idleMinutes: 1441 },
    { perDevice: 16, total: 64, idleMinutes: 2.5 },
    { perDevice: 16, total: 64, guestHomeRetentionEnabled: true, guestHomeRetentionDays: -1 },
    { perDevice: 16, total: 64, guestHomeRetentionEnabled: true, guestHomeRetentionDays: 0 },
    { perDevice: 16, total: 64, guestHomeRetentionEnabled: false, guestHomeRetentionDays: 0 },
    { perDevice: 16, total: 64, guestHomeRetentionEnabled: false, guestHomeRetentionDays: -2 },
    { perDevice: 16, total: 64, guestHomeRetentionEnabled: true, guestHomeRetentionDays: 3651 },
    { perDevice: 16, total: 64, guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7.5 },
  ])('rejects invalid settings %j', async value => {
    expect(isRemoteAgentLimits(value)).toBe(false);
    await expect(saveRemoteAgentLimits(value)).rejects.toThrow('INVALID_PARAMS');
    expect(readRemoteAgentLimitsState().isCustomized).toBe(false);
  });
  it.each([
    ['update', { perDevice: 4 }],
    ['reset', null],
  ] as const)('refuses a %s whose caller is revoked while it waits for the file lock', async (_kind, value) => {
    await saveRemoteAgentLimits({ perDevice: 24 });
    const file = state.root + '/a/remote-agent-limits.json';
    const before = await fs.readFile(file);
    const changed = vi.fn();
    const off = onRemoteAgentLimitsChanged(changed);
    const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const holder = withCrossProcessLock(file + '.lock', { label: 'test-limits', waitMs: 10_000 }, async () => {
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    let checks = 0, revoked = false;
    const refused = expect(saveRemoteAgentLimits(value, () => {
      checks++;
      if (revoked) throw new Error('caller revoked');
    })).rejects.toThrow('caller revoked');
    await vi.waitFor(() => expect(checks).toBeGreaterThanOrEqual(3));
    revoked = true;
    await refused;
    release.resolve();
    await holder;
    expect(await fs.readFile(file)).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
    off();
  });
  it('keeps the unchecked call unchanged when no caller check is supplied', async () => {
    await saveRemoteAgentLimits({ perDevice: 24 }, undefined);
    expect(readRemoteAgentLimitsState().value.perDevice).toBe(24);
    await saveRemoteAgentLimits(null);
    expect(readRemoteAgentLimitsState().isCustomized).toBe(false);
  });
  it('rejects writes during account teardown', async () => {
    state.pending = true;
    await expect(saveRemoteAgentLimits({ perDevice: 4, total: 8 })).rejects.toThrow('PRECONDITION_FAILED');
  });
});
