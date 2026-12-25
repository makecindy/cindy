import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const context = vi.hoisted(() => ({ root: '', preferencesChanged: vi.fn() }));
const target = { channel: 'shared' as const, teamId: null, workspace: 'repo', label: 'repo' };

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...segments: string[]) => path.join(context.root, ...segments),
}));
vi.mock('../../hook-control/ipc.js', () => ({
  getHostHookPreferencesContext: () => ({
    fingerprint: 'test',
    targets: [target],
    preferencesChanged: context.preferencesChanged,
  }),
}));
vi.mock('../additionalModels.js', () => ({ captureSettingsModelGuard: () => () => {} }));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({ getModelVisibilityOverride: () => undefined }));
vi.mock('../catalog.js', () => ({
  readSettingsModelCatalog: async () => {
    const model = (id: string) => ({ id, name: id, efforts: ['low', 'high'], defaultEnabled: true });
    return {
      agents: ['codex', 'pi'],
      providers: [{
        id: 'provider-1', name: 'Provider', source: 'builtin', connected: true, suspended: false,
        models: { codex: [model('model-1'), model('model-2')], pi: [model('model-1')] },
      }],
      assertCurrent() {},
    };
  },
}));

import { nativeWorkspaceSettings } from '../additionalWorkspaces.js';
import { commitHostWorkspacePrefs } from '../../hook-control/workspacePrefsStore.js';
import { getWorkspaceProviderRoute, setWorkspaceProviderSource } from '../../hook-control/workspaceProviderSourceStore.js';

const fullRoute = {
  channel: 'shared', teamId: null, workspace: 'repo',
  providerId: 'provider-1', agentDeviceId: 'device-1', modelGroup: 'group-1',
};
const clearedRoute = { channel: 'shared', teamId: null, workspace: 'repo', providerId: 'provider-1' };
const readRoute = () => getWorkspaceProviderRoute('shared', null, 'repo');

function readEntry() {
  const state = nativeWorkspaceSettings.inspect();
  if (state.status !== 'ready') throw new Error('Workspace settings are not ready');
  return { revision: state.revision, entry: state.value.entries[0] };
}

async function edit(patch: Partial<ReturnType<typeof readEntry>['entry']>) {
  const { revision, entry } = readEntry();
  await nativeWorkspaceSettings.commit(
    { set: { entries: [{ ...entry, ...patch }] }, clear: [] },
    { expectedRevision: revision },
  );
  expect(readEntry().entry).toEqual({ ...entry, ...patch });
}

beforeEach(async () => {
  context.root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-settings-'));
  context.preferencesChanged.mockClear();
  await commitHostWorkspacePrefs([{
    channel: 'shared', teamId: null, workspace: 'repo',
    patch: { agentKind: 'codex', model: 'model-1', effort: 'low', permissionMode: 'plan' },
  }], {});
  setWorkspaceProviderSource('shared', null, 'repo', 'provider-1', 'device-1', 'group-1');
});
afterEach(() => fs.rmSync(context.root, { recursive: true, force: true }));

describe('workspace settings provider route', () => {
  it.each([
    ['permission mode', { permissionMode: 'auto' as const }],
    ['reasoning effort', { effort: 'high' as const }],
    ['permission mode and reasoning effort', { permissionMode: 'auto' as const, effort: null }],
  ])('keeps the target device and model group when only the %s changes', async (_name, patch) => {
    await edit(patch);
    expect(readRoute()).toEqual(fullRoute);
    expect(context.preferencesChanged).toHaveBeenCalledOnce();
  });

  it.each([
    ['model', { modelId: 'model-2' }],
    ['engine', { harness: 'pi' as const }],
    ['model alongside the permission mode', { modelId: 'model-2', permissionMode: 'auto' as const }],
  ])('clears the target device and model group when the %s changes', async (_name, patch) => {
    await edit(patch);
    expect(readRoute()).toEqual(clearedRoute);
  });

  it.each([
    ['a model', {}],
    ['only a permission mode', { agentKind: null, model: null, effort: null }],
  ])('clears the target device and model group when an entry with %s is removed', async (_name, patch) => {
    await commitHostWorkspacePrefs([{ channel: 'shared', teamId: null, workspace: 'repo', patch }], {});
    await nativeWorkspaceSettings.commit({ set: {}, clear: ['entries'] }, { expectedRevision: readEntry().revision });
    expect(readEntry().entry).toBeUndefined();
    expect(readRoute()).toEqual(clearedRoute);
  });

  it('keeps the target device and model group when a new entry only sets the permission mode', async () => {
    await nativeWorkspaceSettings.commit({ set: {}, clear: ['entries'] }, { expectedRevision: readEntry().revision });
    setWorkspaceProviderSource('shared', null, 'repo', 'provider-1', 'device-1', 'group-1');
    const state = await nativeWorkspaceSettings.read();
    if (state.status !== 'ready' || !('choices' in state)) throw new Error('Workspace settings are not ready');
    const { workspaceId } = state.choices.entries[0].value as { workspaceId: string };
    await nativeWorkspaceSettings.commit(
      { set: { entries: [{ workspaceId, harness: null, modelId: null, effort: null, permissionMode: 'plan' }] }, clear: [] },
      { expectedRevision: state.revision },
    );
    expect(readEntry().entry).toMatchObject({ workspaceId, permissionMode: 'plan' });
    expect(readRoute()).toEqual(fullRoute);
  });
});
