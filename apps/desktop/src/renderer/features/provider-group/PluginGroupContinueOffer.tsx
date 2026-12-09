import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { acceptPluginGroupSwitchOffer, readPluginGroupSwitchOffer } from './sessionRebalancePrompt';

export function PluginGroupContinueOffer({ sessionId, hostDeviceId, errorId, onContinue }: {
  sessionId: string;
  hostDeviceId?: string;
  errorId: string;
  onContinue(): Promise<void>;
}) {
  const { t } = useTranslation();
  const [offer, setOffer] = useState<Awaited<ReturnType<typeof readPluginGroupSwitchOffer>>>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setOffer(null);
    void readPluginGroupSwitchOffer(sessionId, hostDeviceId).then(result => { if (live) setOffer(result); });
    return () => { live = false; };
  }, [sessionId, hostDeviceId, errorId]);
  if (!offer) return null;
  return (
    <div className="flex min-w-0 items-center justify-end py-1">
      <Button
        variant="secondary"
        size="xs"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            if (!await acceptPluginGroupSwitchOffer(sessionId, offer.memberKey, hostDeviceId)) {
              setOffer(null);
              toast.error(t('providerGroup.pluginSwitchUnavailable'));
              return;
            }
            setOffer(null);
            await onContinue();
          } catch {
            toast.error(t('providerGroup.pluginSwitchUnavailable'));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t('providerGroup.pluginSwitchContinue', { label: offer.label })}
      </Button>
    </div>
  );
}
