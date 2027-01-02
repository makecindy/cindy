import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { AgentNetCredentialsRecoveryDialog } from './AgentNetCredentialsRecoveryDialog';
import type { RejoinGuidance } from './useRejoinGuidance';
import type { useRemoteConnectionV2 } from './useRemoteConnectionV2';

type RemoteConnectionV2 = ReturnType<typeof useRemoteConnectionV2>;

export type NetworkProtocolControlState = Pick<RemoteConnectionV2, 'enabled' | 'setEnabled' | 'changedBy' | 'removed'> &
  Partial<
    Pick<
      RemoteConnectionV2,
      | 'onlyEncrypted'
      | 'identityRefused'
      | 'identityRefusedReason'
      | 'localCredentialsUnreadable'
      | 'resetUnreadableCredentials'
    >
  >;

export interface NetworkProtocolNotice {
  kind: 'unreadable' | 'refused' | 'removed' | 'changed';
  text: string;
  detail: string | null;
  action: { label: string; busy: boolean; run: () => void } | null;
}

const k = 'settings.remoteControl.v2';

export function useNetworkProtocolNotice(
  v2: NetworkProtocolControlState,
  guidance?: RejoinGuidance,
): { notice: NetworkProtocolNotice | null; dialog: ReactNode } {
  const { t } = useTranslation();
  const [rejoining, setRejoining] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const refused = v2.enabled && v2.identityRefused === true;
  const untrustedEnrollment = refused && v2.identityRefusedReason === 'enrollment-untrusted';
  const unreadable = Boolean(v2.localCredentialsUnreadable)
    || (refused && v2.identityRefusedReason === 'identity-unreadable');

  const confirmReset = async () => {
    if (v2.resetUnreadableCredentials) {
      return v2.resetUnreadableCredentials();
    }
    const api = window.electronAPI?.selfHostedRelay;
    if (!api) return;
    const result = await api.command({ type: 'reset-unreadable-agent-net-credentials' });
    return result.credentialReset ?? 'reconnecting';
  };

  const showRejoinGuidance = () => {
    if (guidance) guidance.notify('error');
    else toast.error(t(`${k}.refusedRejoinRequiresRemoval`));
  };

  const rejoin = async () => {
    if (rejoining) return;
    const rejoinApi = window.electronAPI?.deviceLink?.rejoin;
    if (!rejoinApi) return;
    setRejoining(true);
    try {
      const { agentNet } = await rejoinApi();
      if (agentNet === 'rejoined') {
        toast.success(t('settings.devices.rejoin.done'));
      } else if (agentNet === 'requires-approval') {
        showRejoinGuidance();
      } else {
        toast.error(t(untrustedEnrollment ? 'settings.devices.rejoin.failed' : 'settings.devices.rejoin.doneWithoutAgentNet'));
      }
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (code === 'AGENT_NET_REJOIN_REQUIRES_APPROVAL') return showRejoinGuidance();
      toast.error(
        t(
          code === 'NOT_FOUND'
            ? 'settings.devices.rejoin.unsupported'
            : 'settings.devices.rejoin.failed',
        ),
      );
    } finally {
      setRejoining(false);
    }
  };

  const describe = (): NetworkProtocolNotice | null => {
    if (unreadable) {
      return {
        kind: 'unreadable',
        text: t(`${k}.unreadableCredentials.${v2.onlyEncrypted ? 'cardHintOnlyEncrypted' : 'cardHint'}`),
        detail: null,
        action: {
          label: t(`${k}.unreadableCredentials.cardAction`),
          busy: false,
          run: () => setRecoveryOpen(true),
        },
      };
    }
    if (refused) {
      const needsApproval = v2.identityRefusedReason === 'reenrollment-approval';
      const messageKey = needsApproval
        ? v2.onlyEncrypted ? `${k}.rejoinGuide.reason` : `${k}.refusedNeedsApproval`
        : `${k}.refused`;
      return {
        kind: 'refused',
        text: untrustedEnrollment
          ? t('statusDevices.self.issue.enrollment-untrusted.line')
          : t(messageKey),
        detail: needsApproval ? guidance?.message ?? t(`${k}.refusedRejoinRequiresRemoval`) : null,
        action: typeof window.electronAPI?.deviceLink?.rejoin === 'function'
          ? {
              label: t(rejoining ? `${k}.refusedRejoining` : `${k}.refusedRejoin`),
              busy: rejoining,
              run: () => void rejoin(),
            }
          : null,
      };
    }
    if (v2.removed && !v2.enabled) {
      return { kind: 'removed', text: t(`${k}.removedOff`), detail: null, action: null };
    }
    if (v2.changedBy && v2.changedBy.enabled === v2.enabled) {
      const text = t(`${k}.peerSwitch.changedBy.${v2.changedBy.enabled ? 'on' : 'off'}`, {
        name: v2.changedBy.deviceName,
        time: new Date(v2.changedBy.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      });
      return { kind: 'changed', text, detail: null, action: null };
    }
    return null;
  };

  return {
    notice: describe(),
    dialog: (
      <AgentNetCredentialsRecoveryDialog
        open={recoveryOpen}
        onOpenChange={setRecoveryOpen}
        onlyEncrypted={v2.onlyEncrypted === true}
        guidance={guidance}
        onConfirmReset={confirmReset}
      />
    ),
  };
}
