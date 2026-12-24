import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';

export const CloudRemoteDesktopContext = createContext(true);

export function CloudDesktopFallback({
  deviceId,
  name,
  label,
  description,
  disabled = false,
  canOpenRemoteDesktop,
}: {
  deviceId: string;
  name: string;
  label?: string;
  description?: ReactNode;
  disabled?: boolean;
  canOpenRemoteDesktop?: boolean;
}) {
  const { t } = useTranslation();
  const contextAllowsRemoteDesktop = useContext(CloudRemoteDesktopContext);
  const showOpenRemoteDesktop = canOpenRemoteDesktop ?? contextAllowsRemoteDesktop;
  const [opening, setOpening] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  return (
    <section className="flex flex-col gap-2">
      {label && (
        <h3 className="text-13 font-medium text-[var(--settings-section-title)]">{label}</h3>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-12 leading-[1.6] text-[var(--settings-section-desc)]">
          {description ?? t('bots.remoteSettings.finishOnHost', { device: name })}
        </p>
        {showOpenRemoteDesktop && (
          <Button
            variant="secondary"
            size="md"
            loading={opening}
            disabled={opening || disabled}
            onClick={() => {
              setOpening(true);
              void window.electronAPI
                .openRemoteDesktop({ deviceId, name })
                .catch(() => toast.error(t('remoteDesktop.connectionError')))
                .finally(() => {
                  if (mounted.current) setOpening(false);
                });
            }}
          >
            <ExternalLink size={14} />
            {t('cloudSettings.openInCloudDesktop')}
          </Button>
        )}
      </div>
    </section>
  );
}
