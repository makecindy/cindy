import { useSyncExternalStore } from 'react';
import { Gamepad2, Globe, LoaderCircle, PanelsTopLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { ghostCardPendingNotice, isGhostCardPendingLocking } from '@cindy/maker-shared/ghost-card-action';
import { dispatchGhostCardAction, dispatchRemoteTaskShortcut } from './ghostCardActions';
import { getGhostCardPending, subscribeGhostCards } from './ghostCardStore';
import type { LocalTaskShortcut, RemoteTaskShortcut, TaskShortcuts } from './taskShortcuts';

const icons = { gamepad: Gamepad2, globe: Globe, panel: PanelsTopLeft };

const sendingShortcuts = new Set<string>();
const listeners = new Set<() => void>();
const subscribeShortcutLocks = (listener: () => void) => {
  listeners.add(listener);
  const unsubscribeCards = subscribeGhostCards(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeCards();
  };
};
const setSending = (key: string, value: boolean) => {
  if (value) sendingShortcuts.add(key);
  else sendingShortcuts.delete(key);
  listeners.forEach(listener => listener());
};

const sendShortcut = (item: LocalTaskShortcut | RemoteTaskShortcut, isCurrent: () => boolean): Promise<{ ok: boolean; pending?: true }> =>
  item.deviceId === null
    ? dispatchGhostCardAction(item.callId, item.actionId, { recoverPending: true })
    : dispatchRemoteTaskShortcut(item, isCurrent);

const deliveryKey = (item: LocalTaskShortcut | RemoteTaskShortcut) => item.deviceId === null
  ? JSON.stringify([item.deviceId, item.sessionId, item.callId])
  : JSON.stringify([item.deviceId, item.sessionId]);

const isShortcutLocked = (item: LocalTaskShortcut | RemoteTaskShortcut) =>
  sendingShortcuts.has(deliveryKey(item)) ||
  (item.deviceId === null && isGhostCardPendingLocking(getGhostCardPending(item.callId)));

function watchLocalShortcut(
  item: LocalTaskShortcut,
  signal: AbortSignal,
  showNotice: (notice: NonNullable<ReturnType<typeof ghostCardPendingNotice>>) => void,
) {
  const previousClickId = getGhostCardPending(item.callId)?.clickId;
  let clickId: string | undefined;
  let notice: ReturnType<typeof ghostCardPendingNotice> = null;
  let delivered = false;
  const unsubscribe = subscribeGhostCards(push => {
    if (!clickId) {
      const start = push?.callId === item.callId ? push.pending : null;
      if (!start || start.clickId === previousClickId || start.actionId !== item.actionId || !isGhostCardPendingLocking(start)) return;
      clickId = start.clickId;
    }
    const pending = getGhostCardPending(item.callId);
    if (pending?.clickId !== clickId) return stop();
    notice = ghostCardPendingNotice(pending);
    if (!notice) return;
    stop();
    if (delivered) showNotice(notice);
  });
  const stop = () => {
    unsubscribe();
    signal.removeEventListener('abort', stop);
  };
  signal.addEventListener('abort', stop, { once: true });
  return (result: { ok: boolean; pending?: true }): boolean => {
    if (signal.aborted) return false;
    delivered = result.ok;
    if (!delivered || !clickId) stop();
    if (!notice || result.pending) return false;
    showNotice(notice);
    return true;
  };
}

export function TaskShortcutButton({ shortcuts, className }: {
  shortcuts: TaskShortcuts;
  className?: string;
}) {
  const { t } = useTranslation();
  const { items, isCurrent, localScopeSignal, refresh } = shortcuts;
  const encodedLocks = useSyncExternalStore(subscribeShortcutLocks, () => JSON.stringify(items.map(isShortcutLocked)));
  const locks = JSON.parse(encodedLocks) as boolean[];
  const busy = locks.every(Boolean);
  const open = async (item: LocalTaskShortcut | RemoteTaskShortcut) => {
    if (!isCurrent() || isShortcutLocked(item)) return;
    const key = deliveryKey(item);
    const signal = localScopeSignal?.();
    const finish = item.deviceId === null && signal ? watchLocalShortcut(item, signal, notice => {
      if (!isCurrent()) return;
      toast.error(notice.kind === 'rejected'
        ? notice.note ?? t('chat.ghostCall.actionRejected')
        : t('chat.ghostCall.actionUnconfirmed'));
    }) : null;
    setSending(key, true);
    try {
      const result = await sendShortcut(item, isCurrent);
      const reported = finish?.(result);
      if (!reported && !result.ok && !result.pending && isCurrent()) {
        toast.error(t('chat.ghostCall.actionNotSent'));
        refresh?.();
      }
    } finally {
      setSending(key, false);
    }
  };
  const single = items.length === 1;
  const label = single ? items[0].label : t('settings.ghosts.detail.moreActions');
  const Icon = busy ? LoaderCircle : icons[items.find(item => item.icon === 'gamepad')?.icon ?? items[0].icon];
  const button = (
    <button
      type="button"
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={busy}
      className={cn(
        'pointer-events-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
        'text-titlebar-icon transition-colors hover:bg-titlebar-button-hover',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        busy && 'motion-safe:[&_svg]:animate-spin',
        className,
      )}
      style={WINDOW_NO_DRAG_STYLE}
      onClick={single ? () => void open(items[0]) : undefined}
    >
      <Icon size={15} aria-hidden />
    </button>
  );
  if (single) return <Tip text={label} side="bottom">{button}</Tip>;
  return (
    <DropdownMenu>
      <Tip text={label} side="bottom">
        <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent
        align="end"
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[min(320px,90vw)] overflow-x-hidden overflow-y-auto"
      >
        {items.map((item, index) => {
          const ItemIcon = icons[item.icon];
          return (
            <DropdownMenuItem key={item.callId} disabled={locks[index]} onSelect={() => void open(item)} className="gap-2">
              <ItemIcon size={15} aria-hidden />
              <span className="truncate">{item.label}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
