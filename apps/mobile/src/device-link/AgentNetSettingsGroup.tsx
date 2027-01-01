import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { MOBILE_VISUAL_MOCK_ENABLED, getOfficialAgentNetApiBaseUrl, getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import {
  getVisualMockAgentNetPreferences,
  setVisualMockAgentNetPreferences,
  subscribeVisualMockAgentNetPreferences,
} from '@/debug/visualMock';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { ActionInfoRow, SettingsGroup, SettingsSwitchRow } from '@/session/SettingsGroupRows';
import { getActiveSelfHostedRelay } from './selfHostedRelayRouting';
import { MobileAgentNetEngine } from './agentNetNative';
import { ensureMobileAgentNetIdentity } from './agentNetIdentity';
import { readMobileAgentNetDirectory, writeMobileAgentNetDirectory } from './agentNetDirectoryCache';
import { DEVICE_LINK_DEVICE_LIST_TIMEOUT_MS } from './networkWaitBudgets';
import { setMobileAgentNetPreferences, useMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from './agentNetPreferences';
import { mobileAgentNetEnableFailureCode, mobileAgentNetEnableFailureKey, mobileAgentNetRejoinFailureKey, prepareMobileAgentNetEnable,
  rejoinMobileDeviceForAgentNet, retryMobileAgentNetAfterRefusal } from './deviceRejoin';
import {
  isMobileAgentNetReenrollmentApprovalReason,
  useMobileAgentNetIdentityRefusalReason,
} from './agentNetRefusal';

const NOOP_UNSUBSCRIBE = () => undefined;
const IDLE_VISUAL_MOCK_AGENT_NET_PREFERENCES = { enabled: false, onlyEncrypted: false };

function subscribeIdleVisualMockAgentNetPreferences(): () => void {
  return NOOP_UNSUBSCRIBE;
}

function getIdleVisualMockAgentNetPreferences(): { enabled: boolean; onlyEncrypted: boolean } {
  return IDLE_VISUAL_MOCK_AGENT_NET_PREFERENCES;
}

export function AgentNetSettingsGroup({ deviceName }: { deviceName: string }) {
  const { t } = useTranslation(), auth = useAuth(), preferences = useMobileAgentNetPreferences();
  const refusedReason = useMobileAgentNetIdentityRefusalReason();
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const mock = useSyncExternalStore(
    MOBILE_VISUAL_MOCK_ENABLED ? subscribeVisualMockAgentNetPreferences : subscribeIdleVisualMockAgentNetPreferences,
    MOBILE_VISUAL_MOCK_ENABLED ? getVisualMockAgentNetPreferences : getIdleVisualMockAgentNetPreferences,
    MOBILE_VISUAL_MOCK_ENABLED ? getVisualMockAgentNetPreferences : getIdleVisualMockAgentNetPreferences,
  );
  const nativeAvailable = MobileAgentNetEngine.available();
  const route = getActiveSelfHostedRelay();
  const configured = route ? !!route.signing?.agentNet : !!getOfficialAgentNetApiBaseUrl();
  const value = MOBILE_VISUAL_MOCK_ENABLED ? { ...mock, ready: true } : preferences;
  const refused = !MOBILE_VISUAL_MOCK_ENABLED && !route && preferences.enabled && refusedReason !== null;
  const refusedMessageKey = isMobileAgentNetReenrollmentApprovalReason(refusedReason)
    ? 'relay.agentNet.refusedNeedsApproval'
    : 'relay.agentNet.refused';
  useEffect(() => {
    if (!MOBILE_VISUAL_MOCK_ENABLED) void waitForMobileAgentNetPreferences().catch(() => setMessage(t('relay.agentNet.failed')));
  }, [t]);
  async function change(patch: { enabled?: boolean; onlyEncrypted?: boolean }) {
    if (busy) return;
    if (MOBILE_VISUAL_MOCK_ENABLED) { setVisualMockAgentNetPreferences(patch); return; }
    const owner = getMobileAuthOwner();
    let stage: 'check' | 'listed' | 'identity' | 'directory' | 'rejoin' | 'preferences' = 'check';
    setBusy(true); setMessage(null);
    try {
      if (patch.enabled) {
        if (!nativeAvailable || !configured || !auth.deviceId) throw new Error('AGENT_NET_UNAVAILABLE');
        const options = { deviceId: auth.deviceId, deviceName, getAccessToken: auth.getAccessToken };
        await prepareMobileAgentNetEnable({
          identity: () => { stage = 'identity'; return ensureMobileAgentNetIdentity(options); },
          refreshDirectory: async identity => {
            stage = 'directory';
            await writeMobileAgentNetDirectory(identity, await identity.api.directory());
          },
          hasLocalDirectory: async identity => {
            stage = 'directory';
            return !!(await readMobileAgentNetDirectory(identity));
          },
          official: () => getActiveSelfHostedRelay() === null,
          listed: async () => {
            stage = 'listed';
            try {
              const list = await auth.apiFetch<{ devices: { deviceId: string }[] }>('/api/device-link/devices', {
                baseUrl: getOfficialDeviceLinkApiBaseUrl(), timeoutMs: DEVICE_LINK_DEVICE_LIST_TIMEOUT_MS, cache: 'no-store' });
              return list.devices.some(device => device.deviceId === options.deviceId);
            } catch { return null; }
          },
          rejoin: () => { stage = 'rejoin'; return rejoinMobileDeviceForAgentNet(); },
        });
      }
      stage = 'preferences';
      if (!isMobileAuthOwnerCurrent(owner)) throw new Error('AGENT_NET_OWNER_CHANGED');
      await setMobileAgentNetPreferences(patch);
    } catch (error) {
      if (isMobileAuthOwnerCurrent(owner)) {
        mobileDebugLog('warn', 'device-link', 'agent-net enable failed', {
          stage,
          code: mobileAgentNetEnableFailureCode(error),
        });
        setMessage(t(mobileAgentNetEnableFailureKey(error)));
      }
    } finally { setBusy(false); }
  }
  async function rejoin() {
    if (busy) return;
    const owner = getMobileAuthOwner();
    setBusy(true); setMessage(null);
    try {
      const { agentNet } = await retryMobileAgentNetAfterRefusal();
      if (!isMobileAuthOwnerCurrent(owner)) return;
      if (agentNet === 'requires-approval') setMessage(t('relay.agentNet.refusedRejoinRequiresRemoval'));
      else if (agentNet === 'unavailable') setMessage(t('deviceLink.rejoin.agentNetUnavailable'));
    } catch (error) { if (isMobileAuthOwnerCurrent(owner)) setMessage(t(mobileAgentNetRejoinFailureKey(error))); }
    finally { setBusy(false); }
  }
  const unavailable = MOBILE_VISUAL_MOCK_ENABLED ? null : !nativeAvailable
    ? t('relay.agentNet.updateRequired') : !configured ? t('relay.agentNet.notConfigured') : null;
  return <SettingsGroup title="Agent-Net" testID="settings.agentNet"
    footer={unavailable ?? t('relay.agentNet.hint')}
    messages={[
      !MOBILE_VISUAL_MOCK_ENABLED && !route && preferences.removed && !preferences.enabled
        ? { text: t('relay.agentNet.removedOff'), testID: 'settings.agentNet.removed' } : null,
      refused ? { text: t(refusedMessageKey), testID: 'settings.agentNet.refused' } : null,
      message ? { text: message, testID: 'settings.agentNet.message' } : null,
    ]}>
    <SettingsSwitchRow label={t('relay.agentNet.enabled')} accessibilityLabel={t('relay.agentNet.enabled')}
      testID="settings.agentNet.enabled" switchTestID="settings.agentNet.enabled.switch" value={value.enabled}
      disabled={busy || !value.ready || (!value.enabled && !!unavailable)}
      onValueChange={enabled => void change({ enabled })} />
    {refused ? <ActionInfoRow chevron={false} disabled={busy}
      label={busy ? t('relay.agentNet.rejoining') : t('relay.agentNet.rejoin')}
      accessibilityLabel={busy ? t('relay.agentNet.rejoining') : t('relay.agentNet.rejoin')}
      testID="settings.agentNet.rejoin" onPress={() => void rejoin()} /> : null}
    {value.enabled ? <SettingsSwitchRow label={t('relay.agentNet.onlyEncrypted')}
      accessibilityLabel={t('relay.agentNet.onlyEncrypted')} testID="settings.agentNet.onlyEncrypted" switchTestID="settings.agentNet.onlyEncrypted.switch"
      value={value.onlyEncrypted} disabled={busy || !value.ready}
      onValueChange={onlyEncrypted => void change({ onlyEncrypted })} /> : null}
  </SettingsGroup>;
}
