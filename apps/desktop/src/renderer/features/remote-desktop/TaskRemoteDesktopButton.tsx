import { deviceDisplayName } from '@/lib/deviceName';
import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Monitor, MonitorOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Tip } from '@/components/ui/tooltip';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useRemoteDesktopAvailability } from './useRemoteDesktopAvailability';

export function TaskRemoteDesktopButton({
  deviceId,
  sessionId,
  className,
}: {
  deviceId: string;
  sessionId?: string | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const name = deviceDisplayName(deviceId, undefined, devices ?? []);
  const availability = useRemoteDesktopAvailability(deviceId);
  const [opening, setOpening] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (availability.reason === 'remoteDesktop.shortcut.unsupported') return null;
  const busy = opening || availability.checking;
  const Icon = busy ? LoaderCircle : availability.available ? Monitor : MonitorOff;
  const label = busy
    ? t(opening ? 'remoteDesktop.shortcut.opening' : 'remoteDesktop.shortcut.checking')
    : availability.available
      ? t('remoteDesktop.shortcut.open')
      : t('remoteDesktop.shortcut.unavailable', {
          reason: t(availability.reason ?? 'remoteDesktop.shortcut.checkFailed'),
        });
  const reveal = () => {
    if (availability.retryable) availability.retry();
  };
  return (
    <Tip
      text={label}
      side="bottom"
      contentClassName="max-w-[min(320px,var(--radix-tooltip-content-available-width))] whitespace-normal"
    >
      <button
        type="button"
        aria-label={label}
        aria-disabled={busy}
        aria-busy={busy || undefined}
        className={cn(
          'pointer-events-auto flex h-7 w-7 shrink-0 items-center justify-center',
          'rounded-full',
          'text-titlebar-icon transition-colors hover:bg-titlebar-button-hover',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          'aria-disabled:hover:bg-transparent',
          !availability.available && !opening && 'opacity-50',
          busy && 'motion-safe:[&_svg]:animate-spin',
          className,
        )}
        style={WINDOW_NO_DRAG_STYLE}
        onMouseEnter={reveal}
        onFocus={reveal}
        onClick={() => {
          if (busy) return;
          if (!availability.available) {
            toast.info(label, { duration: 8000 });
            return;
          }
          setOpening(true);
          void window.electronAPI
            .openRemoteDesktop({
              deviceId,
              name,
              ...(sessionId ? { sessionId } : {}),
            })
            .catch((error: unknown) => {
              if (!mounted.current) return;
              availability.markUnavailable(error);
              toast.error(t('remoteDesktop.connectionError'));
            })
            .finally(() => {
              if (mounted.current) setOpening(false);
            });
        }}
      >
        <Icon size={15} aria-hidden />
      </button>
    </Tip>
  );
}
