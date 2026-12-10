import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronRight, Clock, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { INDEFINITE_SNOOZE_UNTIL, taskSnoozeUntil, type TaskInboxState } from '@cindy/maker-shared/live-task-priority';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import * as sessionService from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { queueOfflineInboxSnooze } from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import {
  formatTaskSnoozeTime,
  parseTaskSnoozeTime,
  taskSnoozeOptions,
  toLocalDateTimeValue,
} from './taskSnoozeOptions';

export function useSessionSnooze(
  session: Session,
  opts?: { onSuccess?: (until: string | null) => void },
) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const onSuccessRef = useRef(opts?.onSuccess);
  onSuccessRef.current = opts?.onSuccess;
  const snooze = async (until: string | null) => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    const onSuccess = onSuccessRef.current;
    let releaseReceipt: (() => void) | undefined;
    try {
      const remoteDeviceId = session.deviceLinkDeviceId;
      if (
        remoteDeviceId &&
        !isSharedTaskPeer(remoteDeviceId) &&
        isRemoteSessionWriteBlocked(session)
      ) {
        const rawHostSession = remoteProjectsStore.getDeviceSessions(remoteDeviceId)
          .find((row) => row.id === session.id) ?? session;
        await queueOfflineInboxSnooze(remoteDeviceId, session.id, rawHostSession, until);
        onSuccess?.(until);
        return;
      }
      const target: sessionService.SessionStatusWriteTarget = remoteDeviceId
        ? { kind: 'device-link', deviceId: remoteDeviceId }
        : { kind: 'local' };
      const receipt = remoteDeviceId
        ? remoteProjectsStore.captureSnoozeReceipt(remoteDeviceId, session.id)
        : undefined;
      releaseReceipt = receipt?.release;
      const updated = await sessionService.patchMeta(session.id, { snoozedUntil: until }, target);
      if (updated.snoozedUntil !== until) throw new Error('UNSUPPORTED_CAPABILITY');
      receipt?.apply({
        ...(updated.status !== undefined ? { status: updated.status } : {}),
        ...(updated.status === 'archived' ? {
          archivedAt: updated.archivedAt ?? null,
          pinnedAt: updated.pinnedAt ?? null,
          summary: updated.summary ?? null,
        } : {}),
        snoozedUntil: updated.snoozedUntil,
        snoozedAt: updated.snoozedAt ?? null,
        userSendAt: updated.userSendAt,
      });
      onSuccess?.(until);
    } catch {
      toast.error(t('ccAgent.sidebar.inbox.snoozeFailed'));
    } finally {
      releaseReceipt?.();
      pending.current = false;
      setSaving(false);
    }
  };
  return { snooze, saving };
}

export type SnoozeAction = NonNullable<ReturnType<typeof useSessionSnooze>>;

function SnoozeOptions({
  session,
  snooze,
  onCustom,
}: {
  session: TaskInboxState;
  snooze: (until: string | null) => Promise<void>;
  onCustom: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [menuNow, setMenuNow] = useState(() => new Date());
  return (
    <>
      {taskSnoozeUntil(session) > Date.now() && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void snooze(null)}>
          {t('ccAgent.sidebar.inbox.wake')}
        </DropdownMenuItem>
      )}
      {taskSnoozeOptions(menuNow).map((option) => (
        <DropdownMenuItem
          key={option.id}
          className={cn(MENU_ITEM_CLASS, 'justify-between gap-4')}
          onSelect={() => {
            if (option.until.getTime() <= Date.now()) {
              setMenuNow(new Date());
              toast.error(t('ccAgent.sidebar.inbox.invalidTime'));
              return;
            }
            void snooze(option.until.toISOString());
          }}
        >
          <span>
            {option.hours
              ? t('ccAgent.sidebar.inbox.hours', { count: option.hours })
              : t(`ccAgent.sidebar.inbox.${option.id}`)}
          </span>
          <time
            dateTime={option.until.toISOString()}
            className="shrink-0 text-[var(--text-tertiary)] tabular-nums"
          >
            {formatTaskSnoozeTime(option, menuNow, i18n.language)}
          </time>
        </DropdownMenuItem>
      ))}
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void snooze(INDEFINITE_SNOOZE_UNTIL)}>
        {t('ccAgent.sidebar.inbox.indefinite')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onCustom}>
        {t('ccAgent.sidebar.inbox.custom')}
      </DropdownMenuItem>
    </>
  );
}

export function SessionSnoozeCustomDialog({
  session,
  action: { snooze, saving },
  onDismiss,
}: {
  session: TaskInboxState;
  action: SnoozeAction;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const [customValue, setCustomValue] = useState(() => {
    const until = taskSnoozeUntil(session);
    const initial =
      Number.isFinite(until) && until > Date.now()
        ? new Date(until)
        : taskSnoozeOptions(new Date()).find((option) => option.id === 'tomorrow')!.until;
    return toLocalDateTimeValue(initial);
  });
  const [invalidCustom, setInvalidCustom] = useState(false);
  const customDate = parseTaskSnoozeTime(customValue, Date.now());
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      title={t('ccAgent.sidebar.inbox.snooze')}
      confirmText={t('ccAgent.sidebar.inbox.snooze')}
      confirmDisabled={!customDate || saving}
      onConfirm={() => {
        const selected = parseTaskSnoozeTime(customValue, Date.now());
        if (!selected) {
          setInvalidCustom(true);
          toast.error(t('ccAgent.sidebar.inbox.invalidTime'));
          return;
        }
        void snooze(selected.toISOString());
      }}
      content={
        <div
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <FormField
            label={t('ccAgent.sidebar.inbox.wakeAt')}
            hint={t('ccAgent.sidebar.inbox.timeZone', {
              zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            })}
            error={
              invalidCustom || !customDate ? t('ccAgent.sidebar.inbox.invalidTime') : undefined
            }
          >
            {(control) => (
              <Input
                {...control}
                type="datetime-local"
                value={customValue}
                min={toLocalDateTimeValue(new Date(Date.now() + 60_000))}
                max={toLocalDateTimeValue(new Date(Date.now() + 366 * 86_400_000))}
                onChange={(value) => {
                  setCustomValue(value);
                  setInvalidCustom(false);
                }}
              />
            )}
          </FormField>
        </div>
      }
    />
  );
}

export function SessionSnoozeSubmenu({
  session,
  action: { snooze, saving },
  onCustom,
  shortcut,
}: {
  session: TaskInboxState;
  action: SnoozeAction;
  onCustom: () => void;
  shortcut?: string;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS} disabled={saving}>
        <span className="flex-1">{t('ccAgent.sidebar.inbox.snooze')}</span>
        {shortcut && <DropdownMenuShortcut aria-hidden>{shortcut}</DropdownMenuShortcut>}
        <ChevronRight size={14} aria-hidden />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        sideOffset={4}
        collisionPadding={12}
        className="w-64 max-w-[calc(100vw-24px)]"
      >
        <SnoozeOptions session={session} snooze={snooze} onCustom={onCustom} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function SessionSnoozePickerDialog({
  session,
  action: { snooze, saving },
  onCustom,
  onDismiss,
}: {
  session: TaskInboxState;
  action: SnoozeAction;
  onCustom: () => void;
  onDismiss: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [menuNow] = useState(() => new Date());
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const firstOptionRef = useRef<HTMLButtonElement>(null);
  const openingCustomRef = useRef(false);

  const items = useMemo(() => {
    const list: Array<{
      id: string;
      label: string;
      time?: string;
      run: () => void;
    }> = [];
    if (taskSnoozeUntil(session) > Date.now()) {
      list.push({
        id: 'wake',
        label: t('ccAgent.sidebar.inbox.wake'),
        run: () => {
          onDismiss();
          void snooze(null);
        },
      });
    }
    for (const option of taskSnoozeOptions(menuNow)) {
      list.push({
        id: option.id,
        label: option.hours
          ? t('ccAgent.sidebar.inbox.hours', { count: option.hours })
          : t(`ccAgent.sidebar.inbox.${option.id}`),
        time: formatTaskSnoozeTime(option, menuNow, i18n.language),
        run: () => {
          if (option.until.getTime() <= Date.now()) {
            toast.error(t('ccAgent.sidebar.inbox.invalidTime'));
            return;
          }
          onDismiss();
          void snooze(option.until.toISOString());
        },
      });
    }
    list.push({
      id: 'indefinite',
      label: t('ccAgent.sidebar.inbox.indefinite'),
      run: () => {
        onDismiss();
        void snooze(INDEFINITE_SNOOZE_UNTIL);
      },
    });
    list.push({
      id: 'custom',
      label: t('ccAgent.sidebar.inbox.custom'),
      run: () => {
        openingCustomRef.current = true;
        onDismiss();
        onCustom();
      },
    });
    return list;
  }, [i18n.language, menuNow, onCustom, onDismiss, session, snooze, t]);

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onDismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-x-4 top-[16vh] z-modal mx-auto flex max-h-[80vh] max-w-[340px] flex-col overflow-hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            previousFocusRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            if (!saving && firstOptionRef.current) {
              event.preventDefault();
              firstOptionRef.current.focus();
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!openingCustomRef.current && document.activeElement === document.body) {
              previousFocusRef.current?.focus();
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.stopPropagation();
            if (event.nativeEvent.isComposing || saving) return;
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const options = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-snooze-option]'),
            );
            const currentIndex = options.findIndex((option) => option === event.target);
            const direction = event.key === 'ArrowDown' ? 1 : -1;
            const nextIndex = currentIndex < 0
              ? (direction === 1 ? 0 : options.length - 1)
              : (currentIndex + direction + options.length) % options.length;
            event.preventDefault();
            options[nextIndex]?.focus();
          }}
        >
          <div className="flex items-center justify-between border-b border-[var(--cmd-palette-border)] px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-13 font-medium text-[var(--cmd-palette-item-text)]">
              <Clock size={14} className="text-[var(--cmd-palette-item-meta)]" aria-hidden />
              <Dialog.Title className="text-[var(--confirm-title)]">{t('ccAgent.sidebar.inbox.snooze')}</Dialog.Title>
            </div>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 px-0"
              aria-label={t('common.dismiss')}
              onClick={onDismiss}
            >
              <X size={14} aria-hidden />
            </Button>
          </div>
          <div className="flex min-h-0 flex-col overflow-y-auto p-1.5">
            {items.map((entry, index) => (
              <button
                key={entry.id}
                type="button"
                ref={index === 0 ? firstOptionRef : undefined}
                data-snooze-option
                disabled={saving}
                onClick={entry.run}
                className={cn(
                  'flex w-full items-center justify-between gap-4 rounded-lg px-2.5 py-2 text-left text-13 transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  entry.id === 'custom' && 'mt-1 border-t border-[var(--cmd-palette-border)] pt-2.5',
                  'text-[var(--cmd-palette-item-text)] hover:bg-[var(--cmd-palette-item-hover)] focus-visible:bg-[var(--cmd-palette-item-hover)]',
                )}
              >
                <span>{entry.label}</span>
                {entry.time && (
                  <span className="shrink-0 text-12 tabular-nums text-[var(--cmd-palette-item-meta)]">
                    {entry.time}
                  </span>
                )}
              </button>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function SessionSnoozeAction({
  session,
  action,
  isActive,
  onOpenChange,
  variant = 'icon',
  buttonTestId,
  buttonClassName,
  labelClassName,
}: {
  session: TaskInboxState;
  action: SnoozeAction;
  isActive: boolean;
  onOpenChange: (open: boolean) => void;
  variant?: 'icon' | 'button';
  buttonTestId?: string;
  buttonClassName?: string;
  labelClassName?: string;
}) {
  const { t } = useTranslation();
  const { snooze, saving } = action;
  const [menuOpen, setMenuOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => onOpenChange(menuOpen || customOpen), [menuOpen, customOpen, onOpenChange]);
  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      data-testid={buttonTestId}
      aria-label={t('ccAgent.sidebar.inbox.snooze')}
      disabled={saving}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        variant === 'button'
          ? 'inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]'
          : 'shrink-0 size-5 flex items-center justify-center rounded-full focus:outline-none disabled:opacity-40',
        variant === 'icon' &&
          (isActive
            ? 'text-sidebar-item-active-foreground hover:text-sidebar-item-active-foreground hover:bg-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
            : 'text-sidebar-action-icon hover:bg-sidebar-item-hover hover:text-foreground'),
        buttonClassName,
      )}
    >
      <Clock size={variant === 'button' ? 13 : 14} strokeWidth={2} aria-hidden />
      {variant === 'button' ? (
        <span className={cn('whitespace-nowrap', labelClassName)}>{t('ccAgent.sidebar.inbox.snooze')}</span>
      ) : null}
    </button>
  );
  return (
    <span
      className="contents"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Tip text={t('ccAgent.sidebar.inbox.snooze')}>
            {triggerButton}
          </Tip>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className="w-64 max-w-[calc(100vw-24px)]"
          align="end"
          collisionPadding={12}
          onCloseAutoFocus={(event) => {
            if (customOpen) event.preventDefault();
          }}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <SnoozeOptions session={session} snooze={snooze} onCustom={() => setCustomOpen(true)} />
        </DropdownMenuContent>
      </DropdownMenu>
      {customOpen && (
        <SessionSnoozeCustomDialog
          action={action}
          session={session}
          onDismiss={() => {
            setCustomOpen(false);
            triggerRef.current?.focus();
          }}
        />
      )}
    </span>
  );
}
