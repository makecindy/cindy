import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { SETTINGS_NAVIGATE_CHANNEL } from '@cindy/maker-shared/settings-navigation';
import {
  AGENT_NET_SETTINGS_SECTION,
  AGENT_NET_SETTINGS_TAB,
  MAX_CACHED_DISMISSED_SCOPES,
  agentNetUpgradeStorageKey,
  buildAgentNetSettingsTarget,
  canConfirmMobileLegacyDeviceLink,
  canOpenAgentNetSettings,
  createAgentNetPromptDismissalStore,
  openRemoteAgentNetSettings,
  resolveAgentNetUpgradePromptMode,
  supportsAgentNetSwitch,
  supportsRemoteSettingsNavigation,
  type AgentNetPromptStorage,
  type AgentNetUpgradePeerInput,
} from '@/device-link/agentNetUpgradePrompt';

function makeMemoryStorage(): AgentNetPromptStorage & { dump(): Map<string, string> } {
  const data = new Map<string, string>();
  return {
    async getItem(key: string) {
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      data.set(key, value);
    },
    dump() {
      return data;
    },
  };
}

const baseLegacyDesktop: AgentNetUpgradePeerInput = {
  deviceId: 'mac-studio',
  online: true,
  isSelf: false,
  platform: 'darwin',
  appVersion: '0.1.140',
  remoteControlEnabled: true,
  usesLegacyTransport: true,
};

describe('agentNetUpgradePrompt', () => {
  it.each([
    ['0.1.132', false, false],
    ['0.1.133', true, false],
    ['0.1.136', true, false],
    ['0.1.137', true, true],
    ['v0.2.0-beta.1', true, true],
    ['invalid', false, false],
    [null, false, false],
  ] as const)('gates Agent-Net switch and remote settings navigation by semver %s', (version, canSwitch, canNav) => {
    expect(supportsAgentNetSwitch(version)).toBe(canSwitch);
    expect(supportsRemoteSettingsNavigation(version)).toBe(canNav);
  });

  it('requires active online Agent-Net with confirmed non-revoked directory', () => {
    expect(canConfirmMobileLegacyDeviceLink({
      status: 'online',
      agentNetActive: true,
      directoryPending: false,
      connectionIssue: null,
    })).toBe(true);
    expect(canConfirmMobileLegacyDeviceLink({
      status: 'online',
      agentNetActive: false,
      directoryPending: false,
      connectionIssue: null,
    })).toBe(false);
    expect(canConfirmMobileLegacyDeviceLink({
      status: 'online',
      agentNetActive: true,
      directoryPending: true,
      connectionIssue: null,
    })).toBe(false);
    expect(canConfirmMobileLegacyDeviceLink({
      status: 'online',
      agentNetActive: true,
      directoryPending: false,
      connectionIssue: { kind: 'agent-net-revoked' },
    })).toBe(false);
  });

  it.each([
    ['unconfirmed transport', baseLegacyDesktop, false, 'hidden', false],
    ['online legacy desktop >= 0.1.137', baseLegacyDesktop, true, 'enable', true],
    ['online legacy desktop 0.1.135 (no remote nav)', { ...baseLegacyDesktop, appVersion: '0.1.135' }, true, 'enable', false],
    ['online legacy desktop remote control off', { ...baseLegacyDesktop, remoteControlEnabled: false }, true, 'enable', false],
    ['older legacy desktop < 0.1.133', { ...baseLegacyDesktop, appVersion: '0.1.120' }, true, 'update', false],
    ['already on Agent-Net', { ...baseLegacyDesktop, usesLegacyTransport: false }, true, 'hidden', false],
    ['offline desktop', { ...baseLegacyDesktop, online: false }, true, 'hidden', false],
    ['self device', { ...baseLegacyDesktop, isSelf: true }, true, 'hidden', false],
    ['mobile platform', { ...baseLegacyDesktop, platform: 'ios' }, true, 'hidden', false],
    ['cloud device', { ...baseLegacyDesktop, deviceId: 'cloud-device-1' }, true, 'hidden', false],
    ['shared task peer', { ...baseLegacyDesktop, deviceId: sharedTaskHostPeer('task-1', 'mac-studio') }, true, 'hidden', false],
  ] as const)('resolves prompt mode and remote-open eligibility: %s', (_label, peer, confirmed, mode, canOpen) => {
    expect(resolveAgentNetUpgradePromptMode(peer, confirmed)).toBe(mode);
    expect(canOpenAgentNetSettings(peer, confirmed)).toBe(canOpen);
  });

  it('builds validated remoteControl.v2 settings target and validates desktop navigation replies', async () => {
    const target = buildAgentNetSettingsTarget('mac-studio');
    expect(target).toEqual({
      tab: AGENT_NET_SETTINGS_TAB,
      deviceId: 'mac-studio',
      section: AGENT_NET_SETTINGS_SECTION,
    });

    const invoke = vi.fn(async () => ({ ok: true, deviceId: 'mac-studio' }));
    await expect(openRemoteAgentNetSettings(invoke, 'mac-studio')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'mac-studio',
      SETTINGS_NAVIGATE_CHANNEL,
      [target],
      { noResultCache: true },
    );

    for (const invalidReply of [
      { ok: false },
      { ok: false, deviceId: 'mac-studio' },
      { ok: true },
      { ok: true, deviceId: 'other-mac' },
      null,
    ]) {
      const badInvoke = vi.fn(async () => invalidReply);
      await expect(openRemoteAgentNetSettings(badInvoke, 'mac-studio')).resolves.toBe(false);
    }
  });

  it('persists dismissals per account scope and caps stored entries at 64 devices', async () => {
    const storage = makeMemoryStorage();
    const store = createAgentNetPromptDismissalStore(storage);

    await store.load('global:acct-a');
    expect(store.isDismissed('global:acct-a', 'mac-1')).toBe(false);

    await store.dismiss('global:acct-a', 'mac-1');
    expect(store.isDismissed('global:acct-a', 'mac-1')).toBe(true);
    expect(store.isDismissed('global:acct-b', 'mac-1')).toBe(false);

    for (let i = 0; i < 70; i += 1) {
      await store.dismiss('global:acct-a', `dev-${i}`);
    }
    const raw = storage.dump().get(agentNetUpgradeStorageKey('global:acct-a')!);
    expect(raw).toBeTruthy();
    const saved = JSON.parse(raw!) as string[];
    expect(saved).toHaveLength(64);
    expect(saved[0]).toBe('dev-6');
    expect(saved[63]).toBe('dev-69');

    const reloaded = createAgentNetPromptDismissalStore(storage);
    await reloaded.load('global:acct-a');
    expect(reloaded.isDismissed('global:acct-a', 'dev-69')).toBe(true);
    expect(reloaded.isDismissed('global:acct-a', 'mac-1')).toBe(false);
  });

  it('waits for initial load before writing when dismissed mid-read and preserves both records after restart', async () => {
    const data = new Map<string, string>([
      [agentNetUpgradeStorageKey('global:acct-a')!, JSON.stringify(['mac-old'])],
    ]);
    let resolveInitialRead!: (value: string | null) => void;
    let firstRead = true;
    const setItem = vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    });
    const storage: AgentNetPromptStorage = {
      getItem(key: string) {
        if (firstRead) {
          firstRead = false;
          return new Promise<string | null>((resolve) => {
            resolveInitialRead = resolve;
          });
        }
        return Promise.resolve(data.get(key) ?? null);
      },
      setItem,
    };

    const store = createAgentNetPromptDismissalStore(storage);
    const loading = store.load('global:acct-a');
    const dismissing = store.dismiss('global:acct-a', 'mac-new');

    expect(store.isDismissed('global:acct-a', 'mac-new')).toBe(true);
    expect(setItem).not.toHaveBeenCalled();

    resolveInitialRead(data.get(agentNetUpgradeStorageKey('global:acct-a')!) ?? null);
    await Promise.all([loading, dismissing]);

    expect(setItem).toHaveBeenCalledTimes(1);

    const restarted = createAgentNetPromptDismissalStore(storage);
    await restarted.load('global:acct-a');
    expect(restarted.isDismissed('global:acct-a', 'mac-old')).toBe(true);
    expect(restarted.isDismissed('global:acct-a', 'mac-new')).toBe(true);
  });

  it('serializes concurrent dismiss writes for the same account', async () => {
    const data = new Map<string, string>();
    let markFirstWriteStarted!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWriteStarted = resolve;
    });
    let releaseFirstWrite!: () => void;
    let writeCount = 0;
    const storage: AgentNetPromptStorage = {
      async getItem(key: string) {
        return data.get(key) ?? null;
      },
      async setItem(key: string, value: string) {
        writeCount += 1;
        if (writeCount === 1) {
          markFirstWriteStarted();
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        data.set(key, value);
      },
    };

    const store = createAgentNetPromptDismissalStore(storage);
    await store.load('global:acct-a');

    const first = store.dismiss('global:acct-a', 'mac-1');
    await firstWriteStarted;
    const second = store.dismiss('global:acct-a', 'mac-2');
    expect(writeCount).toBe(1);

    releaseFirstWrite();
    await Promise.all([first, second]);
    expect(writeCount).toBe(2);

    const restarted = createAgentNetPromptDismissalStore(storage);
    await restarted.load('global:acct-a');
    expect(restarted.isDismissed('global:acct-a', 'mac-1')).toBe(true);
    expect(restarted.isDismissed('global:acct-a', 'mac-2')).toBe(true);
  });

  it('retains pending dismissal when initial read rejects and flushes merged records once load recovers', async () => {
    const key = agentNetUpgradeStorageKey('global:acct-a')!;
    const data = new Map<string, string>([[key, JSON.stringify(['mac-old'])]]);
    let rejectInitialRead!: (reason?: unknown) => void;
    let firstRead = true;
    const setItem = vi.fn(async (storageKey: string, value: string) => {
      data.set(storageKey, value);
    });
    const storage: AgentNetPromptStorage = {
      getItem(storageKey: string) {
        if (firstRead) {
          firstRead = false;
          return new Promise<string | null>((_resolve, reject) => {
            rejectInitialRead = reject;
          });
        }
        return Promise.resolve(data.get(storageKey) ?? null);
      },
      setItem,
    };

    const store = createAgentNetPromptDismissalStore(storage);
    const failedLoad = store.load('global:acct-a');
    const pendingDismiss = store.dismiss('global:acct-a', 'mac-new');

    expect(store.isDismissed('global:acct-a', 'mac-new')).toBe(true);
    rejectInitialRead(new Error('STORAGE_TEMP_ERROR'));
    await Promise.all([failedLoad, pendingDismiss]);

    expect(setItem).not.toHaveBeenCalled();
    expect(store.isDismissed('global:acct-a', 'mac-new')).toBe(true);

    await store.load('global:acct-a');
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(store.isDismissed('global:acct-a', 'mac-old')).toBe(true);
    expect(store.isDismissed('global:acct-a', 'mac-new')).toBe(true);

    const restarted = createAgentNetPromptDismissalStore(storage);
    await restarted.load('global:acct-a');
    expect(restarted.isDismissed('global:acct-a', 'mac-old')).toBe(true);
    expect(restarted.isDismissed('global:acct-a', 'mac-new')).toBe(true);
  });

  it('bounds cached account scopes and reloads evicted accounts from storage', async () => {
    const storage = makeMemoryStorage();
    const store = createAgentNetPromptDismissalStore(storage);
    const totalScopes = MAX_CACHED_DISMISSED_SCOPES + 2;

    for (let i = 0; i < totalScopes; i += 1) {
      await store.dismiss(`global:acct-${i}`, `dev-${i}`);
    }

    expect(store.isDismissed('global:acct-0', 'dev-0')).toBe(false);
    expect(store.isDismissed('global:acct-1', 'dev-1')).toBe(false);
    expect(store.isDismissed(`global:acct-${totalScopes - 1}`, `dev-${totalScopes - 1}`)).toBe(true);

    await store.load('global:acct-0');
    expect(store.isDismissed('global:acct-0', 'dev-0')).toBe(true);
  });
});
