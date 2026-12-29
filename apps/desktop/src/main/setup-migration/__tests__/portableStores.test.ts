import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { configureUserDataDir } from '../../userDataPath.js';

const h = vi.hoisted(() => ({
  userDataDir: '',
  addRemoteSshHost: vi.fn(),
  ensureRemoteHostReady: vi.fn(),
  removeRemoteSshHost: vi.fn(),
  disconnect: vi.fn(async () => {}),
  hostKeySnapshot: vi.fn(async () => new Map()),
  hostKeySet: vi.fn(async () => {}),
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir },
}));
vi.mock('../../remote-ssh/index.js', () => ({
  addRemoteSshHost: h.addRemoteSshHost,
  ensureRemoteHostReady: h.ensureRemoteHostReady,
  removeRemoteSshHost: h.removeRemoteSshHost,
  getRemoteSshHostKeyStore: () => ({ readSnapshot: h.hostKeySnapshot, set: h.hostKeySet }),
  getRemoteSshPool: () => ({ disconnect: h.disconnect, list: () => [], get: () => undefined }),
  getRemoteSshPoolHydrated: async () => ({ list: () => [] }),
}));
vi.mock('../../remote-ssh/ssh-host-prefs-store.js', () => ({
  getSshHostDisplayName: (id: string) => id,
}));

const dirs: string[] = [];

function freshUserData(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-portable-stores-'));
  dirs.push(dir);
  h.userDataDir = dir;
  configureUserDataDir(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('portable store device-bound filters', () => {
  it('migrates the remote Worker model as the only customized collaboration setting to a fresh profile', async () => {
    freshUserData();
    const { writeCollaborationSetting, collaborationPortableSettings, readCollaborationSettings } =
      await import('../../maker-host/collaboration-settings-store.js');
    const remoteWorkerModel = { agent: 'claude-code', model: 'qwen/qwen3.7-max', effort: 'medium' } as const;
    writeCollaborationSetting('remoteWorkerModel', remoteWorkerModel);
    const values = collaborationPortableSettings.readCustomized();
    expect(values).toEqual({ remoteWorkerModel });

    const target = freshUserData();
    expect(collaborationPortableSettings.readCustomized()).toEqual({});
    expect(await collaborationPortableSettings.applyPatch(() => values)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(target, 'collaboration-settings.json'), 'utf8'))).toEqual(values);
    expect(readCollaborationSettings().remoteWorkerModel).toEqual(remoteWorkerModel);
  });

  it.each([null, 'bad', { agent: 'codex', model: '', effort: 'high' }])(
    'skips an invalid remote Worker model without creating a settings file: %j', async remoteWorkerModel => {
      const target = freshUserData();
      const { collaborationPortableSettings } = await import('../../maker-host/collaboration-settings-store.js');
      const { splitSettingsValues } = await import('../plan.js');
      expect(await collaborationPortableSettings.applyPatch(
        here => splitSettingsValues({ remoteWorkerModel }, here).apply,
      )).toBe(false);
      expect(fs.existsSync(path.join(target, 'collaboration-settings.json'))).toBe(false);
    },
  );

  it('keeps a custom remote Worker model when importing other collaboration settings', async () => {
    freshUserData();
    const { writeCollaborationSetting, collaborationPortableSettings, readCollaborationSettings } =
      await import('../../maker-host/collaboration-settings-store.js');
    const { splitSettingsValues } = await import('../plan.js');
    const remoteWorkerModel = { agent: 'codex', model: 'target-model', effort: 'high' } as const;
    writeCollaborationSetting('remoteWorkerModel', remoteWorkerModel);
    const incoming = {
      remoteWorkerModel: { agent: 'claude-code', model: 'source-model', effort: 'low' },
      workerIdleReleaseMinutes: 45,
    };
    expect(await collaborationPortableSettings.applyPatch((here) => {
      const { apply, kept } = splitSettingsValues(incoming, here);
      expect(kept).toEqual(['remoteWorkerModel']);
      return apply;
    })).toBe(true);
    expect(readCollaborationSettings()).toMatchObject({ remoteWorkerModel, workerIdleReleaseMinutes: 45 });
    expect(collaborationPortableSettings.readCustomized()).toEqual({ remoteWorkerModel, workerIdleReleaseMinutes: 45 });
  });

  it('merges a remote Worker model into a profile that only changed the idle release time', async () => {
    freshUserData();
    const { writeCollaborationSetting, collaborationPortableSettings } =
      await import('../../maker-host/collaboration-settings-store.js');
    const { splitSettingsValues } = await import('../plan.js');
    const remoteWorkerModel = { agent: 'codex', model: 'worker-model', effort: 'high' } as const;
    writeCollaborationSetting('workerIdleReleaseMinutes', 45);
    expect(await collaborationPortableSettings.applyPatch(
      (here) => splitSettingsValues({ remoteWorkerModel }, here).apply,
    )).toBe(true);
    expect(collaborationPortableSettings.readCustomized()).toEqual({ workerIdleReleaseMinutes: 45, remoteWorkerModel });
  });

  it('strips remote:* source ids from menubarPortableSettings while keeping local ids', async () => {
    freshUserData();
    const { writeMenubarSettings, menubarPortableSettings } = await import('../../menubar/settingsStore.js');
    writeMenubarSettings({
      enabled: false,
      order: ['anthropic', 'remote:dev-other:anthropic', 'codex'],
      hidden: ['remote:dev-other:codex'],
    });
    expect(menubarPortableSettings.readCustomized()).toEqual({
      enabled: false,
      order: ['anthropic', 'codex'],
    });
  });

  it('omits awayGuard, awayGuardAppearance, awayGuardCustomImage, and awayGuardDelaySeconds from windowBehaviorPortableSettings', async () => {
    freshUserData();
    const {
      writeAwayGuard,
      writeAwayGuardAppearance,
      writeAwayGuardCustomImage,
      writeAwayGuardDelay,
      writeSwallowActivationClick,
      windowBehaviorPortableSettings,
    } = await import('../../window-behavior-settings-store.js');
    writeSwallowActivationClick(true);
    writeAwayGuard(true);
    writeAwayGuardAppearance('black');
    writeAwayGuardCustomImage('cover.webp', 'custom');
    writeAwayGuardDelay(60);
    expect(windowBehaviorPortableSettings.readCustomized()).toEqual({
      swallowActivationClick: true,
    });
  });

  it('omits useRealProfile consent from browserBackendPortableSettings while copying kind', async () => {
    freshUserData();
    const {
      writeBrowserBackendKind,
      writeBrowserUseRealProfile,
      browserBackendPortableSettings,
    } = await import('../../browser-backend-settings-store.desktop.js');
    writeBrowserBackendKind('rsb-webview');
    writeBrowserUseRealProfile(true);
    expect(browserBackendPortableSettings.readCustomized()).toEqual({
      kind: 'rsb-webview',
    });
  });
});

describe('addAndCheckSetupSshHost rollback', () => {
  const host = {
    id: 'build',
    displayName: 'Build',
    hostname: '10.0.0.12',
    port: 22,
    user: 'ci',
    hostKey: null,
  };

  it('keeps a pin found in the latest local trust snapshot during import', async () => {
    const { addAndCheckSetupSshHost } = await import('../../remote-ssh/setupMigrationSsh.js');
    h.hostKeySnapshot.mockResolvedValueOnce(new Map([['10.0.0.12:22', 'SHA256:local']]));
    await expect(addAndCheckSetupSshHost({ ...host, hostKey: 'SHA256:incoming' }, '/tmp/key')).resolves.toEqual({ outcome: 'done' });
    expect(h.hostKeySet).not.toHaveBeenCalled();
  });

  it('removes the newly added alias when connectivity verification fails so checklist stays pending', async () => {
    const { addAndCheckSetupSshHost } = await import('../../remote-ssh/setupMigrationSsh.js');
    h.addRemoteSshHost.mockResolvedValueOnce({ host: {} });
    h.ensureRemoteHostReady.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'SSH_CONNECT_FAILED' }));
    h.removeRemoteSshHost.mockResolvedValueOnce(undefined);

    const outcome = await addAndCheckSetupSshHost(host, '/tmp/key');
    expect(outcome).toEqual({ outcome: 'failed', code: 'SSH_CONNECT_FAILED' });
    expect(h.removeRemoteSshHost).toHaveBeenCalledWith({ id: 'build' });
  });

  it('flags addedUnverified when rollback cannot remove the failed alias', async () => {
    const { addAndCheckSetupSshHost } = await import('../../remote-ssh/setupMigrationSsh.js');
    h.addRemoteSshHost.mockResolvedValueOnce({ host: {} });
    h.ensureRemoteHostReady.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'SSH_CONNECT_FAILED' }));
    h.removeRemoteSshHost.mockRejectedValueOnce(new Error('lock busy'));

    const outcome = await addAndCheckSetupSshHost(host, '/tmp/key');
    expect(outcome).toEqual({ outcome: 'failed', code: 'SSH_CONNECT_FAILED', addedUnverified: true });
  });
});
