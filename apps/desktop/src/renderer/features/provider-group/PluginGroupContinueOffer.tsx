import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { acceptPluginGroupSwitchOffer, readPluginGroupSwitchOffer } from './sessionRebalancePrompt';

export function pluginGroupContinueErrorId(input: {
  pluginEngineTask: boolean;
  tailErrorId?: string;
  tailInterrupted: boolean;
  showTail: boolean;
  liveErrorId?: string | null;
  liveStopped: boolean;
}): string | undefined {
  if (!input.pluginEngineTask || !input.tailErrorId || input.tailInterrupted) return undefined;
  return input.showTail || (input.liveStopped && input.liveErrorId === input.tailErrorId)
    ? input.tailErrorId : undefined;
}

export function usePluginGroupContinueOffer({ sessionId, hostDeviceId, errorId, onContinue }: {
  sessionId?: string;
  hostDeviceId?: string;
  errorId?: string;
  onContinue(): Promise<void>;
}) {
  const { t } = useTranslation();
  const key = sessionId && errorId ? JSON.stringify([sessionId, hostDeviceId, errorId]) : null;
  const [offer, setOffer] = useState<{ key: string; value: NonNullable<Awaited<ReturnType<typeof readPluginGroupSwitchOffer>>> } | null>(null);
  useEffect(() => {
    let live = true;
    setOffer(null);
    if (sessionId && key) {
      void readPluginGroupSwitchOffer(sessionId, hostDeviceId).then(value => {
        if (live && value) setOffer({ key, value });
      });
    }
    return () => { live = false; };
  }, [sessionId, hostDeviceId, key]);
  if (!sessionId || !offer || offer.key !== key) return null;
  return {
    label: t('providerGroup.pluginSwitchContinue', { label: offer.value.label }),
    onSwitch: async (): Promise<boolean> => {
      try {
        const accepted = await acceptPluginGroupSwitchOffer(sessionId, offer.value.memberKey, hostDeviceId);
        setOffer(current => current?.key === key ? null : current);
        if (!accepted) {
          toast.error(t('providerGroup.pluginSwitchUnavailable'));
          return false;
        }
        await onContinue();
        return true;
      } catch {
        toast.error(t('providerGroup.pluginSwitchUnavailable'));
        return false;
      }
    },
  };
}
