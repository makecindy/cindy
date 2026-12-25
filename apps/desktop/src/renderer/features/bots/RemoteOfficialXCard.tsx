import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CompanionXAssignment } from '@/components/settings/CompanionXAssignment';
import { ImChannelSettingsCard } from '@/components/settings/ImChannelSettingsCard';
import { XUsageGuide } from '@/components/settings/XUsageGuide';
import { Spinner } from '@/components/ui/spinner';
import type { BotSettingsTarget } from './botSettingsTarget';
import type { BotProfile } from './botStore';

type XApi = NonNullable<BotSettingsTarget['channels']['x']>;
type XState = Awaited<ReturnType<XApi['get']>>;

export function RemoteOfficialXCard({ bot, api, deviceName, onReadFailed }: {
  bot: Pick<BotProfile, 'id' | 'name'>;
  api: XApi;
  deviceName: string;
  onReadFailed?: (failed: boolean) => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<XState | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    void api.get().then(setState, () => setFailed(true));
  }, [api]);
  useEffect(load, [load]);
  useEffect(() => onReadFailed?.(failed && !state), [onReadFailed, failed, state]);

  if (!state && !failed) {
    return (
      <div className="flex justify-center py-4 text-[var(--text-tertiary)]">
        <Spinner size={16} />
      </div>
    );
  }
  if (!state || !(state.available || state.visible)) return null;
  const ready = state.enabled && state.connected;
  const dotColor = ready ? 'var(--settings-badge-connected)' : 'var(--settings-badge-needs-config)';
  const labelColor = ready ? 'var(--settings-badge-connected-text)' : 'var(--text-tertiary)';
  return (
    <ImChannelSettingsCard
      id="companion-im-x"
      ariaLabel={t('settings.tina.prefs.providerX')}
      title={t('settings.tina.prefs.providerX')}
      description={t('settings.remoteControl.hook.x.description')}
      routeSummary={state.companionBotId === bot.id ? bot.name : null}
      status={
        <span
          role="status"
          className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium"
          style={{ color: labelColor }}
        >
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: dotColor }}
          />
          {t(ready ? 'settings.remoteControl.hook.status.connected' : 'settings.remoteControl.hook.status.disconnected')}
        </span>
      }
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
    >
      <div className="flex flex-col gap-2">
        <XUsageGuide companion={!!state.companionBotId} deviceName={deviceName || undefined} />
        <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
          <CompanionXAssignment
            companion={bot}
            companionBotId={state.companionBotId}
            assign={async (assign, expectedBotId) => {
              const next = await api.setCompanion(assign, expectedBotId);
              setState((current) => (current ? { ...current, companionBotId: next.companionBotId } : current));
            }}
            onFailed={load}
            unavailable={ready ? undefined : (
              <p className="text-12 leading-relaxed text-[var(--text-secondary)]">
                {t('bots.remoteSettings.finishOnHost', { device: deviceName })}
              </p>
            )}
          />
        </div>
      </div>
    </ImChannelSettingsCard>
  );
}
