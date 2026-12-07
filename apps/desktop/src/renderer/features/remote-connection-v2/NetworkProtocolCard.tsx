/**
 * NetworkProtocolCard —— 「Agent 网络」协议切换卡片（设置页与主界面设备状态弹窗共用）。
 * ---------------------------------------------------------------------------
 * 用两段切换（Agent-Net / Device Link）取代旧的实验性开关，并在标题旁提供 (i) 浮层，
 * 简明说明两种协议在端到端加密、直连优化与拓扑能力上的区别。
 */

import { useState } from 'react';
import { CircleAlert, Info, Link2, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import { extractIpcError } from '@/utils/ipcError';

import type { useRemoteConnectionV2 } from './useRemoteConnectionV2';

type NetworkProtocolValue = 'agent-net' | 'device-link';
type NetworkProtocolControlState = Pick<
  ReturnType<typeof useRemoteConnectionV2>,
  'enabled' | 'setEnabled' | 'changedBy' | 'removed'
> &
  Partial<
    Pick<
      ReturnType<typeof useRemoteConnectionV2>,
      'identityRefused' | 'identityRefusedReason'
    >
  >;

function ProtocolInfoButton() {
  const { t } = useTranslation();
  const title = t('settings.remoteControl.v2.protocolInfo.title');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] data-[state=open]:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          aria-label={title}
          title={title}
          onClick={(e) => e.stopPropagation()}
        >
          <Info size={13} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-3.5 text-12 leading-[1.5]">
        <div className="mb-2.5 font-medium text-[var(--text-primary)]">{title}</div>
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <ShieldCheck size={13} className="shrink-0 text-[var(--status-success)]" aria-hidden />
              <span>{t('settings.remoteControl.v2.protocol.agentNet')}</span>
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-normal text-[var(--text-secondary)]">
                {t('settings.remoteControl.v2.protocolInfo.defaultTag')}
              </span>
            </div>
            <p className="text-[var(--text-secondary)]">
              {t('settings.remoteControl.v2.protocolInfo.agentNet')}
            </p>
          </div>
          <div className="h-px bg-[var(--border-default)]" />
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Link2 size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span>{t('settings.remoteControl.v2.protocol.deviceLink')}</span>
            </div>
            <p className="text-[var(--text-secondary)]">
              {t('settings.remoteControl.v2.protocolInfo.deviceLink')}
            </p>
          </div>
          <p className="border-t border-[var(--border-default)] pt-2 text-11 text-[var(--text-tertiary)]">
            {t('settings.remoteControl.v2.protocolInfo.interopNote')}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function NetworkProtocolCard({
  v2,
  id,
  settingId,
}: {
  v2: NetworkProtocolControlState;
  id?: string;
  settingId?: string;
}) {
  const { t } = useTranslation();
  const [rejoining, setRejoining] = useState(false);
  const value: NetworkProtocolValue = v2.enabled ? 'agent-net' : 'device-link';
  const showIdentityRefused = v2.enabled && v2.identityRefused === true;

  const handleRejoinAgentNet = async () => {
    if (rejoining) return;
    const rejoinApi = window.electronAPI?.deviceLink?.rejoin;
    if (!rejoinApi) return;
    setRejoining(true);
    try {
      const { agentNet } = await rejoinApi();
      if (agentNet === 'rejoined') {
        toast.success(t('settings.devices.rejoin.done'));
      } else if (agentNet === 'requires-approval') {
        toast.error(t('settings.remoteControl.v2.refusedRejoinRequiresRemoval'));
      } else {
        toast.error(t('settings.devices.rejoin.doneWithoutAgentNet'));
      }
    } catch (error) {
      const code = extractIpcError(error)?.code;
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

  const hint =
    showIdentityRefused ? (
      <>
        {t(remoteControlSettings.v2.descriptionKey)}
        {/* 官方 Agent-Net 拒绝了本机身份：开关保持开启，写明原因并提供「重新加入 Agent-Net」入口 */}
        <span className="mt-1.5 flex items-start gap-1.5 text-[var(--error-fg)]">
          <CircleAlert size={13} className="mt-[2px] shrink-0" aria-hidden />
          <span className="min-w-0 leading-[1.5]">
            {t(
              v2.identityRefusedReason === 'reenrollment-approval'
                ? 'settings.remoteControl.v2.refusedNeedsApproval'
                : 'settings.remoteControl.v2.refused',
            )}
          </span>
        </span>
        {typeof window.electronAPI?.deviceLink?.rejoin === 'function' ? (
          <span className="mt-2 block">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              disabled={rejoining}
              onClick={() => void handleRejoinAgentNet()}
            >
              {t(
                rejoining
                  ? 'settings.remoteControl.v2.refusedRejoining'
                  : 'settings.remoteControl.v2.refusedRejoin',
              )}
            </Button>
          </span>
        ) : null}
      </>
    ) : v2.removed && !v2.enabled ? (
      <>
        {t(remoteControlSettings.v2.descriptionKey)}
        {/* 被移除过而自动切回 Device Link：切回 Agent-Net 即可重新加入 */}
        <span className="mt-1 block text-[var(--text-secondary)]">
          {t('settings.remoteControl.v2.removedOff')}
        </span>
      </>
    ) : v2.changedBy && v2.changedBy.enabled === v2.enabled ? (
      <>
        {t(remoteControlSettings.v2.descriptionKey)}
        {/* 别的设备远程切换了这台电脑的协议时，写明是谁、几点 */}
        <span className="mt-1 block text-[var(--text-secondary)]">
          {t(
            v2.changedBy.enabled
              ? 'settings.remoteControl.v2.peerSwitch.changedBy.on'
              : 'settings.remoteControl.v2.peerSwitch.changedBy.off',
            {
              name: v2.changedBy.deviceName,
              time: new Date(v2.changedBy.at).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              }),
            },
          )}
        </span>
      </>
    ) : (
      t(remoteControlSettings.v2.descriptionKey)
    );

  return (
    <SettingsSection title={t(remoteControlSettings.v2.sectionKey)} headingLevel={3}>
      <SettingsCard id={id}>
        <SettingsRow
          wrap
          title={
            <span className="inline-flex items-center gap-1.5">
              <span>{t(remoteControlSettings.v2.titleKey)}</span>
              <ProtocolInfoButton />
            </span>
          }
          hint={hint}
          trailing={
            <SegmentedControl<NetworkProtocolValue>
              data-setting-id={settingId}
              value={value}
              onValueChange={(next) => v2.setEnabled(next === 'agent-net')}
              aria-label={t(remoteControlSettings.v2.titleKey)}
              density="md"
              options={[
                {
                  value: 'agent-net',
                  label: t('settings.remoteControl.v2.protocol.agentNet'),
                },
                {
                  value: 'device-link',
                  label: t('settings.remoteControl.v2.protocol.deviceLink'),
                },
              ]}
            />
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}
