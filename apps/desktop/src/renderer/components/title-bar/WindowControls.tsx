import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Minus, Square, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { Spinner } from '@/components/ui/spinner';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isResourceUsageWindow } from '@/lib/resourceUsageWindow';
import type {
  LinuxCloseBehavior,
  WindowsCloseBehavior,
} from '../../../shared/windowBehavior';

type DesktopCloseBehavior = LinuxCloseBehavior | WindowsCloseBehavior;

interface WindowControlsProps {
  iconClassName?: string;
  onMinimize?: () => void | Promise<void>;
  showMinimize?: boolean;
  onClose?: () => void | Promise<void>;
  closeLabel?: string;
  closeIcon?: ReactNode;
  closeHoverClassName?: string;
}

const DEFAULT_ICON_CLASS = 'text-titlebar-icon';

const WINDOWS_CLOSE_HOVER_CLASS = 'hover:bg-[#E81123] hover:text-white';

function WindowRestoreIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon="window-restore"
    >
      <rect width="13" height="13" x="3" y="8" rx="2" />
      <path d="M8 8V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-3" />
    </svg>
  );
}

function isHostServedWebClient(): boolean {
  return Boolean((window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__);
}

export function WindowControls({
  iconClassName = DEFAULT_ICON_CLASS,
  onMinimize,
  showMinimize = true,
  onClose,
  closeLabel,
  closeIcon,
  closeHoverClassName,
}: WindowControlsProps = {}) {
  const [showCloseDialog, setShowCloseDialog] = useState(false);
  const [showCloseBehaviorDialog, setShowCloseBehaviorDialog] = useState(false);
  const [savingCloseBehavior, setSavingCloseBehavior] = useState(false);
  const savingCloseBehaviorRef = useRef(false);
  const closeBehaviorDialogVisibleRef = useRef(false);
  const [closing, setClosing] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const closingRef = useRef(false);
  const closeOnceRef = useRef<DesktopCloseBehavior | undefined>(undefined);
  const { t } = useTranslation();

  useEffect(() => {
    if (isHostServedWebClient()) return;
    let cancelled = false;
    let receivedChange = false;
    const api = window.electronAPI;
    const unsub =
      typeof api?.onWindowMaximizedChange === 'function'
        ? api.onWindowMaximizedChange((maximized: boolean) => {
            receivedChange = true;
            setIsMaximized(maximized);
          })
        : undefined;
    if (typeof api?.getWindowMaximizedState === 'function') {
      void api
        .getWindowMaximizedState()
        .then((maximized) => {
          if (!cancelled && !receivedChange) setIsMaximized(Boolean(maximized));
        })
        .catch(() => {
        });
    }
    return () => {
      cancelled = true;
      if (typeof unsub === 'function') unsub();
    };
  }, []);

  useEffect(() => {
    if (
      onClose ||
      (window.electronAPI.platform !== 'win32' && window.electronAPI.platform !== 'linux') ||
      isSecondaryWindow() ||
      isSidebarWindow() ||
      isResourceUsageWindow()
    )
      return;
    const onCloseBehaviorRequested = (): void => {
      if (closeBehaviorDialogVisibleRef.current) {
        if (window.electronAPI.platform === 'win32') {
          window.electronAPI.windowBehavior.notifyWindowsCloseBehaviorPromptShown();
        } else {
          window.electronAPI.windowBehavior.notifyLinuxCloseBehaviorPromptShown();
        }
        return;
      }
      setShowCloseBehaviorDialog(true);
    };
    return window.electronAPI.platform === 'win32'
      ? window.electronAPI.windowBehavior.onWindowsCloseBehaviorRequested(onCloseBehaviorRequested)
      : window.electronAPI.windowBehavior.onLinuxCloseBehaviorRequested(onCloseBehaviorRequested);
  }, [onClose]);

  useEffect(() => {
    closeBehaviorDialogVisibleRef.current = showCloseBehaviorDialog;
    if (!showCloseBehaviorDialog) return;
    if (window.electronAPI.platform === 'win32') {
      window.electronAPI.windowBehavior.notifyWindowsCloseBehaviorPromptShown();
    } else if (window.electronAPI.platform === 'linux') {
      window.electronAPI.windowBehavior.notifyLinuxCloseBehaviorPromptShown();
    }
  }, [showCloseBehaviorDialog]);

  const controlBase = cn(
    'flex items-center justify-center',
    'h-7 w-7',
    iconClassName,
    'transition-colors',
  );

  const handleMinimizeClick = (): void => {
    if (onMinimize) {
      void onMinimize();
      return;
    }
    window.electronAPI.windowMinimize();
  };

  const beginClose = (): void => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    const once = closeOnceRef.current;
    closeOnceRef.current = undefined;
    if (once) window.electronAPI.windowClose(once);
    else window.electronAPI.windowClose();
  };

  const continueCloseWithBehavior = async (behavior: DesktopCloseBehavior, once = false): Promise<void> => {
    if (behavior === 'tray') {
      if (once) window.electronAPI.windowClose(behavior);
      else window.electronAPI.windowClose();
      return;
    }
    if (behavior === 'minimize') {
      window.electronAPI.windowMinimize();
      return;
    }

    let hasInFlight = false;
    try {
      hasInFlight = await window.electronAPI.anySessionInTurn();
    } catch {
      hasInFlight = false;
    }
    closeOnceRef.current = once ? behavior : undefined;
    if (hasInFlight) {
      setShowCloseDialog(true);
    } else {
      beginClose();
    }
  };

  const selectCloseBehavior = async (behavior: DesktopCloseBehavior): Promise<void> => {
    if (savingCloseBehaviorRef.current) return;
    savingCloseBehaviorRef.current = true;
    setSavingCloseBehavior(true);
    let saved = true;
    try {
      if (window.electronAPI.platform === 'linux') {
        await window.electronAPI.windowBehavior.setLinuxCloseBehavior(
          behavior === 'minimize' ? behavior : 'quit',
        );
      } else {
        await window.electronAPI.windowBehavior.setWindowsCloseBehavior(
          behavior === 'tray' ? behavior : 'quit',
        );
      }
    } catch (error) {
      saved = false;
      toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' })));
    } finally {
      setShowCloseBehaviorDialog(false);
      savingCloseBehaviorRef.current = false;
      setSavingCloseBehavior(false);
    }
    await continueCloseWithBehavior(behavior, !saved);
  };

  const handleCloseClick = async (): Promise<void> => {
    if (onClose) {
      await onClose();
      return;
    }
    if (
      isSecondaryWindow() ||
      isSidebarWindow() ||
      isResourceUsageWindow()
    ) {
      window.electronAPI.windowClose();
      return;
    }
    if (window.electronAPI.platform === 'win32') {
      let closeBehavior: WindowsCloseBehavior | null = null;
      try {
        closeBehavior = await window.electronAPI.windowBehavior.getWindowsCloseBehavior();
      } catch {
      }
      if (!closeBehavior) {
        setShowCloseBehaviorDialog(true);
        return;
      }
      await continueCloseWithBehavior(closeBehavior);
      return;
    }
    if (window.electronAPI.platform === 'linux') {
      let closeBehavior: LinuxCloseBehavior | null = null;
      try {
        closeBehavior = await window.electronAPI.windowBehavior.getLinuxCloseBehavior();
      } catch {
      }
      if (!closeBehavior) {
        setShowCloseBehaviorDialog(true);
        return;
      }
      await continueCloseWithBehavior(closeBehavior);
      return;
    }
    await continueCloseWithBehavior('quit');
  };

  const keepRunningBehavior: Exclude<DesktopCloseBehavior, 'quit'> =
    window.electronAPI.platform === 'linux' ? 'minimize' : 'tray';

  if (isHostServedWebClient()) return null;

  return (
    <>
      <div className="flex gap-0.5">
        {showMinimize && (
          <button
            className={cn(controlBase, 'hover:bg-titlebar-control-hover')}
            onClick={handleMinimizeClick}
            aria-label={t('titleBar.minimize')}
            data-tooltip-exempt="windows-system-control"
          >
            <Minus size={14} />
          </button>
        )}
        <button
          className={cn(controlBase, 'hover:bg-titlebar-control-hover')}
          onClick={() => window.electronAPI.windowMaximize()}
          aria-label={t(isMaximized ? 'titleBar.restore' : 'titleBar.maximize')}
          data-tooltip-exempt="windows-system-control"
        >
          {isMaximized ? <WindowRestoreIcon size={14} /> : <Square size={14} />}
        </button>
        {closing ? (
          <span
            role="button"
            aria-disabled="true"
            aria-label={t('titleBar.closing.title')}
            tabIndex={0}
            data-tooltip-exempt="windows-system-control"
            className="inline-flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <button
              className={cn(controlBase, WINDOWS_CLOSE_HOVER_CLASS)}
              aria-hidden="true"
              disabled
            >
              <X size={14} />
            </button>
          </span>
        ) : (
          <button
            className={cn(controlBase, closeHoverClassName ?? WINDOWS_CLOSE_HOVER_CLASS)}
            onClick={() => void handleCloseClick()}
            aria-label={closeLabel ?? t('titleBar.close')}
            title={closeLabel}
            data-tooltip-exempt="windows-system-control"
          >
            {closeIcon ?? <X size={14} />}
          </button>
        )}
      </div>
      <ConfirmDialog
        open={showCloseBehaviorDialog}
        onOpenChange={(next) => {
          if (savingCloseBehaviorRef.current && !next) return;
          setShowCloseBehaviorDialog(next);
        }}
        showCloseButton
        title={t('settings.windowBehavior.closePrompt.title')}
        description={t('settings.windowBehavior.closePrompt.message')}
        content={
          <p className="text-sm leading-6 text-[var(--confirm-desc)]">
            {t(
              window.electronAPI.platform === 'linux'
                ? 'settings.windowBehavior.closePrompt.linuxDetail'
                : 'settings.windowBehavior.closePrompt.detail',
            )}
          </p>
        }
        confirmText={t(`settings.windowBehavior.closeBehavior.${keepRunningBehavior}`)}
        cancelText={t('settings.windowBehavior.closeBehavior.quit')}
        autoFocusConfirm
        loading={savingCloseBehavior}
        onConfirm={() => void selectCloseBehavior(keepRunningBehavior)}
        onCancel={() => void selectCloseBehavior('quit')}
      />
      <ConfirmDialog
        open={showCloseDialog}
        onOpenChange={(next) => {
          if (closingRef.current && !next) return;
          if (!next) closeOnceRef.current = undefined;
          setShowCloseDialog(next);
        }}
        title={t('titleBar.closeConfirm.title')}
        description={t('titleBar.closeConfirm.description')}
        confirmText={t('titleBar.closeConfirm.confirm')}
        cancelText={t('titleBar.closeConfirm.cancel')}
        loading={closing}
        onConfirm={beginClose}
      />
      <ClosingOverlay visible={closing && !showCloseDialog} />
    </>
  );
}

function ClosingOverlay({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  if (!visible) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-modal flex select-none items-center justify-center"
      style={{ background: 'rgba(0, 0, 0, 0.2)' }}
      role="alertdialog"
      aria-live="polite"
      aria-label={t('titleBar.closing.title')}
    >
      <div
        className="flex items-center gap-2 rounded-full border border-[var(--border-default)] px-4 py-2 shadow-[shadow:var(--shadow-menu)]"
        style={{ background: 'var(--surface-elevated)' }}
      >
        <Spinner size={16} className="text-[var(--text-primary)]" />
        <span className="text-sm text-[var(--text-primary)]">{t('titleBar.closing.title')}</span>
      </div>
    </div>,
    document.body,
  );
}
