import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { connectTestMaintenanceGate, disconnectTestMaintenanceGate } from './maintenanceGateFixture';
import { createModelGroupsChannel, type ModelGroupsChannelDeps } from '../modelGroupsChannel';
import { CLOUD_MODEL_GROUPS_MAX_BYTES } from '../../../shared/cloudModelGroups';

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 5 };
const ROUTE = { id: 'r1', name: 'Fast', strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'a', model: 'gpt' }] };

function setup(overrides: Partial<ModelGroupsChannelDeps> = {}) {
  let snapshot = { revision: 'rev-1', config: { routes: [ROUTE] } };
  let isOwner = true;
  const save = vi.fn<ModelGroupsChannelDeps['save']>(async (update) => {
    snapshot = { revision: 'rev-2', config: { routes: (update.routes as typeof snapshot.config.routes) ?? [] } };
    return snapshot;
  });
  const changed = vi.fn();
  const channel = createModelGroupsChannel({
    isInstanceOwner: () => isOwner,
    owner: () => OWNER,
    read: async () => snapshot,
    save,
    changed,
    ...overrides,
  });
  return {
    channel,
    save,
    changed,
    notOwner() {
      isOwner = false;
    },
  };
}

const saveRequest = (update: Record<string, unknown>, revision = 'rev-1', ownerGeneration = 5) =>
  ({ op: 'save', ownerGeneration, revision, update });

describe('cloud smart routing channel', () => {
  it('reads the full smart routing config with its revision and supported operations', async () => {
    const { channel } = setup();
    await expect(channel.handle('mac', { op: 'read' })).resolves.toEqual({
      status: 'ready',
      ownerGeneration: 5,
      revision: 'rev-1',
      config: { routes: [ROUTE] },
      supportedOps: ['read', 'save'],
    });
  });

  it('reports an unreadable file instead of an empty config', async () => {
    const { channel } = setup({ read: async () => null });
    await expect(channel.handle('mac', { op: 'read' })).resolves.toEqual({
      status: 'unreadable',
      ownerGeneration: 5,
      supportedOps: ['read', 'save'],
    });
  });

  it('saves against the expected revision, announces the change and returns the new state', async () => {
    const { channel, save, changed } = setup();
    await expect(channel.handle('mac', saveRequest({ routes: [] }))).resolves.toMatchObject({
      status: 'ready',
      revision: 'rev-2',
      config: { routes: [] },
    });
    expect(save).toHaveBeenCalledWith(
      { routes: [] },
      expect.objectContaining({ expectedRevision: 'rev-1', assertCurrent: expect.any(Function) }),
    );
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('maps a stale revision to REVISION_CONFLICT without announcing a change', async () => {
    for (const error of [
      Object.assign(new Error('Settings conflict'), { code: 'CONFLICT' }),
      new Error('[REVISION_CONFLICT] smart routing changed; reload before saving'),
    ]) {
      const { channel, changed } = setup({ save: async () => { throw error; } });
      await expect(channel.handle('mac', saveRequest({ routes: [] }, 'old'))).rejects.toThrow('[REVISION_CONFLICT]');
      expect(changed).not.toHaveBeenCalled();
    }
  });

  it('refuses another owner generation, an owner switch during the save and non-owners', async () => {
    const { channel, save, notOwner } = setup();
    await expect(channel.handle('mac', saveRequest({ routes: [] }, 'rev-1', 4))).rejects.toThrow('[OWNER_CHANGED]');
    expect(save).not.toHaveBeenCalled();
    notOwner();
    await expect(channel.handle('mac', { op: 'read' })).rejects.toThrow('[PERMISSION_DENIED]');

    let switched = false;
    const racing = setup({
      owner: () => (switched ? { ...OWNER, ownerGeneration: 6 } : OWNER),
      save: async (_update, options) => {
        switched = true;
        options.assertCurrent();
        return { revision: 'rev-2', config: { routes: [] } };
      },
    });
    await expect(racing.channel.handle('mac', saveRequest({ routes: [] }))).rejects.toThrow('[OWNER_CHANGED]');
    expect(racing.changed).not.toHaveBeenCalled();
  });

  it('rejects malformed and oversized changes without writing', async () => {
    const { channel, save } = setup();
    for (const request of [
      { op: 'delete' },
      { op: 'read', extra: 1 },
      { op: 'save', ownerGeneration: 5, revision: 'rev-1' },
      saveRequest({ routes: [{ ...ROUTE, name: 'x'.repeat(CLOUD_MODEL_GROUPS_MAX_BYTES) }] }),
    ])
      await expect(channel.handle('mac', request)).rejects.toThrow('[INVALID_PARAMS]');
    expect(save).not.toHaveBeenCalled();
  });

  it('passes typed store errors through and hides other storage failures', async () => {
    const typed = setup({ save: async () => { throw new Error('[INVALID_PARAMS] invalid source route edits'); } });
    await expect(typed.channel.handle('mac', saveRequest({ sourceRouteEdits: 'x' }))).rejects.toThrow(
      /^\[INVALID_PARAMS\] invalid source route edits$/,
    );
    const raw = setup({ save: async () => { throw new Error('EACCES: /Users/someone/model-groups.json'); } });
    await expect(raw.channel.handle('mac', saveRequest({ routes: [] }))).rejects.toThrow(
      /^\[PRECONDITION_FAILED\] smart routing was not saved$/,
    );
  });

  it('keeps a started save in flight and refuses new saves once maintenance has begun', async () => {
    const gate = connectTestMaintenanceGate();
    onTestFinished(disconnectTestMaintenanceGate);
    let persist!: () => void;
    const { channel } = setup({
      save: vi.fn(() => new Promise<{ revision: string; config: { routes: [] } }>((resolve) => {
        persist = () => resolve({ revision: 'rev-2', config: { routes: [] } });
      })),
    });
    const saving = channel.handle('mac', saveRequest({ routes: [] }));
    await vi.waitFor(() => expect(gate.inFlight).toBe(1));
    gate.preparing = true;
    await expect(channel.handle('mac', saveRequest({ routes: [] }))).rejects.toThrow('[CLOUD_MAINTENANCE_RETRY]');
    persist();
    await expect(saving).resolves.toMatchObject({ revision: 'rev-2' });
    expect(gate.inFlight).toBe(0);
  });
});
