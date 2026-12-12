import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { SETTINGS_NAVIGATE_CHANNEL } from '@cindy/maker-shared/settings-navigation';
import {
  AGENT_NET_SETTINGS_SECTION,
  AGENT_NET_SETTINGS_TAB,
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

  it('builds validated remoteControl.v2 settings target and invokes SETTINGS_NAVIGATE_CHANNEL', async () => {
    const target = buildAgentNetSettingsTarget('mac-studio');
    expect(target).toEqual({
      tab: AGENT_NET_SETTINGS_TAB,
      deviceId: 'mac-studio',
      section: AGENT_NET_SETTINGS_SECTION,
    });

    const invoke = vi.fn(async () => ({ ok: true }));
    await expect(openRemoteAgentNetSettings(invoke, 'mac-studio')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'mac-studio',
      SETTINGS_NAVIGATE_CHANNEL,
      [target],
      { noResultCache: true },
    );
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
});
