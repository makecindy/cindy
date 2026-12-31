import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useDeviceLinkConnectionIssue, useDeviceLinkStatus } from './deviceLinkStateStore';
import { useDeviceLinkActions } from './useDeviceLinkActions';
import {
  isMobileAgentNetActive,
  isMobileAgentNetDirectoryPending,
  mobileAgentNetShouldUseLegacyPeer,
  subscribeMobileAgentNetDirectory,
} from './agentNetRuntime';
import {
  canConfirmMobileLegacyDeviceLink,
  canOpenAgentNetSettings,
  mobileAgentNetPromptDismissals,
  openRemoteAgentNetSettings,
  resolveAgentNetUpgradePromptMode,
  type AgentNetUpgradePromptMode,
} from './agentNetUpgradePrompt';

export interface AgentNetUpgradePeerSource {
  deviceId: string;
  online: boolean;
  isSelf?: boolean;
  platform?: string | null;
  appVersion?: string | null;
  remoteControlEnabled?: boolean;
}

export interface AgentNetUpgradePromptState {
  mode: AgentNetUpgradePromptMode;
  canOpenSettings: boolean;
  dismissed: boolean;
  dismiss(): void;
  openSettings(): Promise<void>;
}

export function useAgentNetUpgradePrompt(
  peer: AgentNetUpgradePeerSource | null | undefined,
): AgentNetUpgradePromptState {
  const auth = useAuth();
  const { invoke } = useDeviceLinkActions();
  const status = useDeviceLinkStatus();
  const connectionIssue = useDeviceLinkConnectionIssue();
  const [, setTick] = useState(0);

  const scope = auth.isAuthenticated
    ? (getMobileAuthOwner().accountKey || auth.user?.id || '')
    : '';
  const deviceId = peer?.deviceId ?? '';

  useEffect(() => {
    const offDirectory = subscribeMobileAgentNetDirectory(() => setTick((n) => n + 1));
    const offDismissals = mobileAgentNetPromptDismissals.subscribe(() => setTick((n) => n + 1));
    return () => {
      offDirectory();
      offDismissals();
    };
  }, []);

  useEffect(() => {
    if (!scope) return;
    void mobileAgentNetPromptDismissals.load(scope);
  }, [scope]);

  const transportConfirmed = canConfirmMobileLegacyDeviceLink({
    status,
    agentNetActive: isMobileAgentNetActive(),
    directoryPending: isMobileAgentNetDirectoryPending(),
    connectionIssue,
  });

  const peerInput = peer
    ? {
        ...peer,
        usesLegacyTransport: transportConfirmed && mobileAgentNetShouldUseLegacyPeer(peer.deviceId),
      }
    : null;

  const mode = resolveAgentNetUpgradePromptMode(peerInput, transportConfirmed);
  const canOpenSettings = canOpenAgentNetSettings(peerInput, transportConfirmed);
  const dismissed = Boolean(scope && deviceId && mobileAgentNetPromptDismissals.isDismissed(scope, deviceId));

  const dismiss = useCallback(() => {
    if (!scope || !deviceId) return;
    void mobileAgentNetPromptDismissals.dismiss(scope, deviceId);
  }, [deviceId, scope]);

  const openSettings = useCallback(async () => {
    if (!deviceId) return;
    const sent = await openRemoteAgentNetSettings(invoke, deviceId);
    if (!sent) throw new Error('AGENT_NET_SETTINGS_TARGET_INVALID');
  }, [deviceId, invoke]);

  return {
    mode,
    canOpenSettings,
    dismissed,
    dismiss,
    openSettings,
  };
}
