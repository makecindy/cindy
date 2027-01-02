import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const context = vi.hoisted(() => ({
  root: '',
  notify: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../logger.js', () => ({ createLogger: () => context.log }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...segments: string[]) => path.join(context.root, ...segments),
}));
vi.mock('../../hook-control/ipc.js', () => ({
  getHostHookPreferencesContext: () => ({
    fingerprint: 'account',
    targets: ['kept', 'changed'].map((workspace) => ({
      channel: 'shared',
      teamId: null,
      workspace,
      label: workspace,
    })),
  }),
  notifyHostWorkspaceProviderSourcesChanged: context.notify,
}));
vi.mock('../additionalModels.js', () => ({ captureSettingsModelGuard: () => () => {} }));
vi.mock('../catalog.js', () => ({
  readSettingsModelCatalog: async () => ({
    providers: [{ id: 'provider-new', name: 'New', connected: true }],
    agents: [],
    assertCurrent: () => {},
  }),
}));

import { nativeWorkspaceProviderSettings } from '../additionalWorkspaceProviders.js';

const file = () => path.join(context.root, 'hook-workspace-provider-source.json');
const row = (channel: 'shared' | 'slack', workspace: string, proof: string) => ({
  channel,
  teamId: null,
  workspace,
  providerId: 'provider-old',
  agentDeviceId: `device-${workspace}`,
  modelGroup: `group-${workspace}`,
  adoptionProof: proof.repeat(64),
});

describe('nativeWorkspaceProviderSettings.commit', () => {
  beforeEach(() => {
    context.root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-providers-'));
    vi.clearAllMocks();
  });
  afterEach(() => {
    fs.rmSync(context.root, { recursive: true, force: true });
  });

  it('clears the old route only on the row whose provider changed', async () => {
    const kept = row('shared', 'kept', 'a');
    const changed = row('shared', 'changed', 'b');
    const otherChannel = row('slack', 'changed', 'c');
    fs.writeFileSync(file(), JSON.stringify({ entries: [kept, changed, otherChannel] }));
    const before = nativeWorkspaceProviderSettings.inspect();
    if (before.status !== 'ready') throw new Error('fixture');
    const [keptValue, changedValue] = before.value.entries;

    const result = await nativeWorkspaceProviderSettings.commit(
      { set: { entries: [keptValue, { ...changedValue, providerId: 'provider-new' }] }, clear: [] },
      { expectedRevision: before.revision },
    );

    expect(result).toMatchObject({ status: 'ready', applicationFailed: false });
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as { entries: unknown[] };
    expect(saved.entries).toHaveLength(3);
    expect(saved.entries).toEqual(expect.arrayContaining([
      kept,
      otherChannel,
      { channel: 'shared', teamId: null, workspace: 'changed', providerId: 'provider-new' },
    ]));
    expect(context.notify).toHaveBeenCalledWith(['changed']);
  });
});
