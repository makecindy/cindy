import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CompanionXAssignment } from '@/components/settings/CompanionXAssignment';
import { XUsageGuide } from '@/components/settings/XUsageGuide';
import { Spinner } from '@/components/ui/spinner';
import type { BotSettingsTarget } from './botSettingsTarget';
import type { BotProfile } from './botStore';

type XApi = NonNullable<BotSettingsTarget['channels']['x']>;
type XState = Awaited<ReturnType<XApi['get']>>;

export function RemoteOfficialXCard({ bot, api, deviceName }: { bot: Pick<BotProfile, 'id' | 'name'>; api: XApi; deviceName: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<XState | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    void api.get().then(setState, () => setFailed(true));
  }, [api]);
  useEffect(load, [load]);

  if (!state && !failed) {
    return (
      <div className="flex justify-center py-4 text-[var(--text-tertiary)]">
        <Spinner size={16} />
      </div>
    );
  }
  if (!state || !(state.available || state.visible)) return null;
  const ready = state.enabled && state.connected;
  return (
    <section
      className="flex flex-col gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
      aria-label={t('settings.tina.prefs.providerX')}
    >
      <p className="text-14 text-[var(--text-primary)]">{t('settings.tina.prefs.providerX')}</p>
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
    </section>
  );
}
