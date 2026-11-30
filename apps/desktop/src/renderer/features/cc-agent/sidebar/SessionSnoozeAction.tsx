import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Clock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { INDEFINITE_SNOOZE_UNTIL, taskSnoozeUntil, type TaskInboxState } from '@cindy/maker-shared/live-task-priority';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import * as sessionService from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { queueOfflineInboxSnooze } from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { markInboxDisposition, settleInboxDisposition } from './inboxClearCelebration';
import { sessionRowKey } from './sessionRowKey';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import {
  formatTaskSnoozeTime,
  parseTaskSnoozeTime,
  taskSnoozeOptions,
  toLocalDateTimeValue,
} from './taskSnoozeOptions';

export function useSessionSnooze(session: Session) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const snooze = async (until: string | null) => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    // Snoozing is the user's own way of clearing Pending; taking a task back (null) is not.
    const key = sessionRowKey(session);
    const attempt = until !== null ? markInboxDisposition(key) : null;
    let succeeded = false;
    try {
      const remoteDeviceId = session.deviceLinkDeviceId;
      if (
        remoteDeviceId &&
        !isSharedTaskPeer(remoteDeviceId) &&
        isRemoteSessionWriteBlocked(session)
      ) {
        const rawHostSession =
          remoteProjectsStore
            .getDeviceSessions(remoteDeviceId)
            .find((row) => row.id === session.id) ?? session;
        await queueOfflineInboxSnooze(remoteDeviceId, session.id, rawHostSession, until);
        succeeded = true;
        return;
      }
      const target: sessionService.SessionStatusWriteTarget = remoteDeviceId
        ? { kind: 'device-link', deviceId: remoteDeviceId }
        : { kind: 'local' };
      const updated = await sessionService.patchMeta(session.id, { snoozedUntil: until }, target);
      if (updated.snoozedUntil !== until) throw new Error('UNSUPPORTED_CAPABILITY');
      succeeded = true;
    } catch {
      toast.error(t('ccAgent.sidebar.inbox.snoozeFailed'));
    } finally {
      if (attempt) settleInboxDisposition(key, attempt, succeeded);
      pending.current = false;
      setSaving(false);
    }
  };
  // Pinned tasks snooze like any other; the patch carries only the snooze, so the pin stays.
  return { snooze, saving };
}

export type SnoozeAction = NonNullable<ReturnType<typeof useSessionSnooze>>;

function SnoozeOptions({
  session,
  snooze,
  onCustom,
}: {
  /** The snooze fields only: a task, or a teammate's main conversation. */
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
            // Save exactly the time shown when the menu opened.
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
}: {
  session: TaskInboxState;
  action: SnoozeAction;
  onCustom: () => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS} disabled={saving}>
        <span className="flex-1">{t('ccAgent.sidebar.inbox.snooze')}</span>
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

/** Inbox action in the existing row action slot; callers apply the row's write permissions. */
export function SessionSnoozeAction({
  session,
  action,
  isActive,
  onOpenChange,
}: {
  session: TaskInboxState;
  action: SnoozeAction;
  isActive: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { snooze, saving } = action;
  const [menuOpen, setMenuOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Keep the existing row action slot visible while either overlay owns focus.
  useEffect(() => onOpenChange(menuOpen || customOpen), [menuOpen, customOpen, onOpenChange]);
  return (
    <span
      className="contents"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Tip text={t('ccAgent.sidebar.inbox.snooze')}>
            <button
              ref={triggerRef}
              type="button"
              aria-label={t('ccAgent.sidebar.inbox.snooze')}
              disabled={saving}
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              className={cn(
                'shrink-0 size-5 flex items-center justify-center rounded-full focus:outline-none disabled:opacity-40',
                isActive
                  ? 'text-sidebar-item-active-foreground hover:text-sidebar-item-active-foreground hover:bg-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
                  : 'text-sidebar-action-icon hover:bg-sidebar-item-hover hover:text-foreground',
              )}
            >
              <Clock size={14} strokeWidth={2} />
            </button>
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
