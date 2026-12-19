import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { connectTestMaintenanceGate, disconnectTestMaintenanceGate } from './maintenanceGateFixture';
import { cloudPersonalizationRequestSchema, cloudPersonalizationStateSchema } from '../../../shared/cloudPersonalization';
import {
  createPersonalizationChannel,
  type PersonalizationChannelDeps,
} from '../personalizationChannel';

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 5 };
const ready = (userPrompt: string, revision: string) =>
  ({
    status: 'ready',
    ownerStamp: OWNER,
    revision,
    initialized: true,
    isCustomized: userPrompt !== '',
    customizedKeys: userPrompt ? ['userPrompt'] : [],
    defaults: { userPrompt: '' },
    value: { userPrompt },
  }) as unknown as ReturnType<PersonalizationChannelDeps['inspect']>;

function setup(overrides: Partial<PersonalizationChannelDeps> = {}) {
  let current = ready('hello', 'rev-1');
  let isOwner = true;
  const commit = vi.fn<PersonalizationChannelDeps['commit']>(async (mutation) => {
    const next = 'set' in mutation && mutation.set?.userPrompt !== undefined ? mutation.set.userPrompt : '';
    current = ready(String(next), 'rev-2');
  });
  const channel = createPersonalizationChannel({
    isInstanceOwner: () => isOwner,
    owner: () => OWNER,
    inspect: () => current,
    commit,
    ...overrides,
  });
  return {
    channel: { ...channel, handle: (controller: string, raw: unknown, assertCurrent: () => void = () => {}) => channel.handle(controller, raw, assertCurrent) },
    commit,
    notOwner() {
      isOwner = false;
    },
  };
}

describe('cloud personalization channel', () => {
  it('requires the caller authorization guard', async () => {
    const channel = createPersonalizationChannel({ isInstanceOwner: () => true, owner: () => OWNER,
      inspect: async () => ready('private', 'rev-1'), commit: vi.fn() });
    await expect(channel.handle('mac', { op: 'read' })).rejects.toThrow('[ACCESS_REVOKED]');
  });
  it('accepts a long legacy prompt in reads while preserving the editing limit', async () => {
    const legacy = 'x'.repeat(9000);
    const { channel } = setup({ inspect: () => ready(legacy, 'rev-1') });
    const response = await channel.handle('mac', { op: 'read' });
    expect(cloudPersonalizationStateSchema.parse(response)).toMatchObject({ status: 'ready', userPrompt: legacy });
    expect(cloudPersonalizationRequestSchema.safeParse({ op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: legacy }).success).toBe(false);
  });
  it('reads the full prompt with its revision', async () => {
    const { channel } = setup();
    await expect(channel.handle('mac', { op: 'read' })).resolves.toEqual({
      status: 'ready',
      ownerGeneration: 5,
      revision: 'rev-1',
      userPrompt: 'hello',
      customized: true,
    });
  });

  it('saves against the expected revision and returns the new state', async () => {
    const { channel, commit } = setup();
    await expect(
      channel.handle('mac', { op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: 'new' }),
    ).resolves.toMatchObject({ status: 'ready', revision: 'rev-2', userPrompt: 'new' });
    expect(commit).toHaveBeenCalledWith(
      { set: { userPrompt: 'new' } },
      expect.objectContaining({ expectedRevision: 'rev-1', assertCurrent: expect.any(Function) }),
      undefined,
    );
  });

  it('captures the device identity and durable authorization epoch for the authority process', async () => {
    const { channel, commit } = setup({ deviceAccessEpoch: () => 'epoch-at-ingress' });
    await channel.handle('mac', { op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: 'new' },
      Object.assign(() => {}, { deviceAccessEpoch: 'epoch-at-ingress' }));
    expect(commit.mock.calls[0][2]).toEqual({ controller: 'mac', epoch: 'epoch-at-ingress' });
  });

  it('resets to the default by clearing the field', async () => {
    const { channel, commit } = setup();
    await expect(
      channel.handle('mac', { op: 'reset', ownerGeneration: 5, revision: 'rev-1' }),
    ).resolves.toMatchObject({ userPrompt: '', customized: false });
    expect(commit.mock.calls[0][0]).toEqual({ clear: ['userPrompt'] });
  });

  it('keeps a started save in flight and refuses new saves once maintenance has begun', async () => {
    const gate = connectTestMaintenanceGate();
    onTestFinished(disconnectTestMaintenanceGate);
    let persist!: () => void;
    const { channel } = setup({ commit: vi.fn(() => new Promise<void>((resolve) => { persist = resolve; })) });
    const saving = channel.handle('mac', { op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: 'new' });
    await vi.waitFor(() => expect(gate.inFlight).toBe(1));
    gate.preparing = true;
    await expect(channel.handle('mac', { op: 'reset', ownerGeneration: 5, revision: 'rev-1' })).rejects.toThrow('[CLOUD_MAINTENANCE_RETRY]');
    expect(gate.inFlight).toBe(1);
    persist();
    await saving;
    expect(gate.inFlight).toBe(0);
    await expect(channel.handle('mac', { op: 'read' })).resolves.toMatchObject({ status: 'ready' });
  });

  it('maps a stale revision to REVISION_CONFLICT', async () => {
    const { channel } = setup({
      commit: async () => {
        throw Object.assign(new Error('conflict'), { code: 'CONFLICT' });
      },
    });
    await expect(
      channel.handle('mac', { op: 'save', ownerGeneration: 5, revision: 'old', userPrompt: 'x' }),
    ).rejects.toThrow('[REVISION_CONFLICT]');
  });

  it('rejects a save when access is revoked and regranted while the commit waits', async () => {
    let generation = 1;
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let persisted = false;
    const { channel } = setup({
      commit: async (_mutation, options) => {
        entered();
        await resume;
        options.assertCurrent?.();
        persisted = true;
      },
    });
    const captured = generation;
    const save = channel.handle('mac', { op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: 'new' }, () => {
      if (generation !== captured) throw new Error('[ACCESS_REVOKED] remote control access revoked');
    });
    await waiting;
    generation += 2;
    release();
    await expect(save).rejects.toThrow('[ACCESS_REVOKED]');
    expect(persisted).toBe(false);
  });

  it('refuses another owner generation and non-owners', async () => {
    const { channel, commit, notOwner } = setup();
    await expect(
      channel.handle('mac', { op: 'save', ownerGeneration: 4, revision: 'rev-1', userPrompt: 'x' }),
    ).rejects.toThrow('[OWNER_CHANGED]');
    notOwner();
    await expect(channel.handle('mac', { op: 'read' })).rejects.toThrow('[PERMISSION_DENIED]');
    expect(commit).not.toHaveBeenCalled();
  });

  it('rejects over-long prompts and unknown operations without writing', async () => {
    const { channel, commit } = setup();
    for (const request of [
      { op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: 'x'.repeat(8001) },
      { op: 'delete' },
      { op: 'read', extra: 1 },
    ])
      await expect(channel.handle('mac', request)).rejects.toThrow('[INVALID_PARAMS]');
    expect(commit).not.toHaveBeenCalled();
  });

  it('hides storage failures behind PRECONDITION_FAILED', async () => {
    const { channel } = setup({
      commit: async () => {
        throw new Error('PREFERENCE_CONFIRMATION_TIMEOUT');
      },
    });
    await expect(
      channel.handle('mac', { op: 'save', ownerGeneration: 5, revision: 'rev-1', userPrompt: 'x' }),
    ).rejects.toThrow(/^\[PRECONDITION_FAILED\] the instructions were not saved$/);
  });
});
