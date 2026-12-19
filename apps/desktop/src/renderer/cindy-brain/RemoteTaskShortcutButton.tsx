import { useSyncExternalStore } from 'react';
import { Gamepad2, Globe, LoaderCircle, PanelsTopLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { dispatchRemoteTaskShortcut } from './ghostCardActions';
import type { RemoteTaskShortcut, useRemoteTaskShortcuts } from './useRemoteTaskShortcuts';

const icons = { gamepad: Gamepad2, globe: Globe, panel: PanelsTopLeft };

// A refresh can unmount the button while its action is still in flight, so the
// duplicate-click guard is kept per device and task, outside the component.
const sending = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const setSending = (key: string, value: boolean) => {
  if (value) sending.add(key);
  else sending.delete(key);
  listeners.forEach(listener => listener());
};

export function RemoteTaskShortcutButton({ shortcuts, className }: {
  shortcuts: NonNullable<ReturnType<typeof useRemoteTaskShortcuts>>;
  className?: string;
}) {
  const { t } = useTranslation();
  const { items, isCurrent, refresh } = shortcuts;
  const key = JSON.stringify([items[0].deviceId, items[0].sessionId]);
  const busy = useSyncExternalStore(subscribe, () => sending.has(key));
  const open = async (item: RemoteTaskShortcut) => {
    if (sending.has(key) || !isCurrent()) return;
    setSending(key, true);
    try {
      const result = await dispatchRemoteTaskShortcut(item, isCurrent);
      if (!result.ok && isCurrent()) {
        toast.error(t('chat.ghostCall.actionNotSent'));
        refresh();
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
      <DropdownMenuContent align="end" className="max-w-[min(320px,90vw)]">
        {items.map(item => {
          const ItemIcon = icons[item.icon];
          return (
            <DropdownMenuItem key={item.callId} onSelect={() => void open(item)} className="gap-2">
              <ItemIcon size={15} aria-hidden />
              <span className="truncate">{item.label}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
