import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { LoaderCircle, Monitor, MonitorOff, FolderPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SIDEBAR_RAIL_ICON_BUTTON_CLASS } from '@/components/sidebar/SidebarIconButton';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useRemoteDesktopAvailability } from '@/features/remote-desktop/useRemoteDesktopAvailability';

function RemoteDesktopShortcut({
  deviceId,
  name,
  revealRef,
}: {
  deviceId: string;
  name: string;
  revealRef: MutableRefObject<(() => void) | null>;
}) {
  const { t } = useTranslation();
  const availability = useRemoteDesktopAvailability(deviceId);
  // The shortcut is only visible while its row is hovered or focused, so an
  // interrupted check is repeated exactly when the user is about to read it.
  const { retryable, retry } = availability;
  useEffect(() => {
    revealRef.current = retryable ? retry : null;
    return () => {
      revealRef.current = null;
    };
  }, [revealRef, retryable, retry]);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    openingRef.current = false;
    setOpening(false);
    return () => {
      generation.current++;
    };
  }, [deviceId]);
  const busy = opening || availability.checking;
  const Icon = busy ? LoaderCircle : availability.available ? Monitor : MonitorOff;
  const label = busy
    ? t(opening ? 'remoteDesktop.shortcut.opening' : 'remoteDesktop.shortcut.checking')
    : availability.available
      ? t('remoteDesktop.shortcut.open')
      : t('remoteDesktop.shortcut.unavailable', {
          reason: t(availability.reason ?? 'remoteDesktop.shortcut.checkFailed'),
        });
  return (
    <div
      className={cn(
        'shrink-0 pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)] motion-reduce:transition-none',
        'group-hover/device-header:pointer-events-auto group-hover/device-header:opacity-100',
        'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
      )}
    >
      <Tip
        text={label}
        side="right"
        contentClassName="max-w-[min(320px,var(--radix-tooltip-content-available-width))] whitespace-normal"
      >
        <button
          type="button"
          data-device-header-action="true"
          aria-label={label}
          aria-disabled={busy}
          aria-busy={busy || undefined}
          className={cn(
            SIDEBAR_RAIL_ICON_BUTTON_CLASS,
            'h-6 w-6 aria-disabled:opacity-50 aria-disabled:hover:[--button-face-bg:transparent] aria-disabled:active:[--button-face-bg:transparent]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            !availability.available && 'opacity-50',
            busy && 'motion-safe:[&_svg]:animate-spin',
          )}
          onClick={(event) => {
            event.stopPropagation();
            if (busy || openingRef.current) return;
            if (!availability.available) {
              toast.info(label, { duration: 8000 });
              return;
            }
            const current = generation.current;
            openingRef.current = true;
            setOpening(true);
            void window.electronAPI
              .openRemoteDesktop({ deviceId, name })
              .catch((error: unknown) => {
                if (current !== generation.current) return;
                availability.markUnavailable(error);
                toast.error(t('remoteDesktop.connectionError'));
              })
              .finally(() => {
                if (current !== generation.current) return;
                openingRef.current = false;
                setOpening(false);
              });
          }}
        >
          <Icon size={14} aria-hidden />
        </button>
      </Tip>
    </div>
  );
}

export function DeviceSectionHeader({
  deviceId,
  name,
  children,
  onCreateProject,
  createProjectDisabled = false,
  sessionVariant = 'text',
  className,
}: {
  deviceId: string | null;
  name: string;
  children: ReactNode;
  onCreateProject?: () => void;
  createProjectDisabled?: boolean;
  sessionVariant?: 'text' | 'list';
  className?: string;
}) {
  const { t } = useTranslation();
  const revealRef = useRef<(() => void) | null>(null);
  const reveal = () => revealRef.current?.();
  const hasActions = Boolean(onCreateProject || deviceId);
  return (
    <div
      className={cn(
        'group/device-header relative flex min-w-0 items-center',
        className,
      )}
      onMouseEnter={reveal}
      onFocus={reveal}
    >
      {children}
      {hasActions && (
        <>
          {/* Hover/focus-only spacer keeps the button row full width at rest so
              the trailing status dot aligns with project, group, and task rows. */}
          <div
            aria-hidden
            className={cn(
              'invisible hidden h-6 shrink-0 items-center gap-1',
              'group-hover/device-header:flex group-has-[[data-device-header-action]:focus-visible]/device-header:flex [@media(hover:none)]:flex',
              sessionVariant === 'list' ? 'mr-2' : 'mr-1.5',
            )}
          >
            {onCreateProject && <span className="h-6 w-6 shrink-0" />}
            {deviceId && <span className="h-6 w-6 shrink-0" />}
          </div>
          <div
            className={cn(
              'pointer-events-none absolute top-0 flex h-6 items-center gap-1',
              sessionVariant === 'list' ? 'right-2' : 'right-1.5',
            )}
          >
            {onCreateProject && (
              <div className="shrink-0 pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)] motion-reduce:transition-none group-hover/device-header:pointer-events-auto group-hover/device-header:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                <Tip
                  text={t(
                    createProjectDisabled
                      ? 'ccAgent.sidebar.deviceGroup.offline'
                      : 'ccAgent.sidebar.newProject',
                  )}
                  side="right"
                >
                  <button
                    type="button"
                    data-device-header-action="true"
                    aria-label={t('ccAgent.sidebar.newProject')}
                    aria-disabled={createProjectDisabled}
                    className={cn(
                      SIDEBAR_RAIL_ICON_BUTTON_CLASS,
                      'h-6 w-6 aria-disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    )}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!createProjectDisabled) onCreateProject();
                    }}
                  >
                    <FolderPlus size={14} aria-hidden />
                  </button>
                </Tip>
              </div>
            )}
            {deviceId && (
              <RemoteDesktopShortcut deviceId={deviceId} name={name} revealRef={revealRef} />
            )}
          </div>
        </>
      )}
    </div>
  );
}
