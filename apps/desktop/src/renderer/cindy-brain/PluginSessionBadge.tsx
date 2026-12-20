import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useMinuteClock } from '@/hooks/useMinuteClock';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import type { Session } from '@/lib/ccAgent.types';
import type { PluginUiEntry } from './PluginUiContributions';
import { usePluginUiControlStates } from './pluginUiControls';

type Sources = {
  entries: readonly PluginUiEntry[];
  observe(element: Element, changed: (visible: boolean) => void): () => void;
};
const BadgeContext = createContext<(Sources & { enabled: boolean; toggle(): void }) | null>(null);
export const useSessionBadgeSetting = () => useContext(BadgeContext);

export function SessionBadgeProvider({ children, entries, observe }: Sources & { children: ReactNode }) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const key = owner.dataOwnerId && entries.length ? sidebarOwnerStorageKey('sidebar.pluginSessionBadges', owner.dataOwnerId) : null;
  const [preference, setPreference] = useState<{ owner: typeof owner; enabled: boolean }>();
  useEffect(() => {
    if (!key) {
      setPreference(undefined);
      return;
    }
    const read = () => {
      try { setPreference({ owner, enabled: localStorage.getItem(key) !== 'false' }); }
      catch { setPreference({ owner, enabled: true }); }
    };
    read();
    const sync = (event: StorageEvent) => { if (!event.key || event.key === key) read(); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key, owner]);
  const value = useMemo(() => {
    if (!key || preference?.owner !== owner) return null;
    const { enabled } = preference;
    return { entries, observe, enabled, toggle() {
      setPreference({ owner, enabled: !enabled });
      try { localStorage.setItem(key, String(!enabled)); } catch { }
    } };
  }, [entries, key, observe, owner, preference]);
  return <BadgeContext.Provider value={value}>{children}</BadgeContext.Provider>;
}

const colors = {
  neutral: 'text-sidebar-action-icon',
  success: 'text-[var(--status-success)]',
  warning: 'text-[var(--warning-fg)]',
  danger: 'text-[var(--error-fg)]',
};

export function PluginSessionBadge({ session, className }: {
  session: Pick<Session, 'id' | 'deviceLinkDeviceId' | 'remoteHostId'>;
  className: string;
}) {
  const sources = useSessionBadgeSetting();
  if (!sources?.enabled || session.deviceLinkDeviceId || session.remoteHostId || getStickySessionDeviceId(session.id)) return null;
  return <BadgeSlot {...sources} sessionId={session.id} className={className} />;
}

function BadgeSlot({ entries, observe, sessionId, className }: Sources & { sessionId: string; className: string }) {
  const { t } = useTranslation();
  const slot = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (slot.current) return observe(slot.current, setActive);
  }, [observe]);
  const interests = useMemo(() => entries.map(({ instanceId, contribution }) =>
    ({ instanceId, id: contribution.id, sessionId })), [entries, sessionId]);
  const states = usePluginUiControlStates(interests, active);
  const [, refresh] = useState(0);
  const now = Date.now();
  const index = states.findIndex((state, i) => state && (state.visible ?? entries[i].contribution.visible) !== false &&
    (!state.expiresAt || state.expiresAt > now) && (state.value?.trim() || state.expiresAt));
  const state = states[index];
  const expires = state?.expiresAt;
  useMinuteClock(!!expires);
  const remaining = expires ? expires - now : 0;
  const finalMinute = remaining > 0 && remaining <= 60_000;
  const nextChange = expires && expires - (remaining > 300_000 ? 300_000 : finalMinute ? 0 : 60_000);
  const boundary = nextChange && nextChange - now <= 60_000 ? nextChange : undefined;
  useEffect(() => {
    if (!boundary) return;
    const timer = setTimeout(() => refresh(n => n + 1), Math.max(0, boundary - Date.now()));
    return () => clearTimeout(timer);
  }, [boundary]);
  const tone = state?.tone ?? (finalMinute ? 'danger' : remaining > 0 && remaining <= 300_000 ? 'warning' : 'neutral');
  const label = state && (state.value?.trim() || t('ccAgent.sidebar.taskInfo.badgeMinutes', { count: Math.ceil(remaining / 60_000) }));
  const source = entries[index];
  const tip = source && `${source.ghost.manifest.name} · ${state?.title?.trim() || source.contribution.title}`;
  return <span className={`relative h-0 [container-type:inline-size] min-w-0 flex-1 ${className}`}>
    <span ref={slot} className="absolute inset-x-0 top-1/2 hidden h-4 -translate-y-1/2 items-center justify-end [@container(min-width:56px)]:flex">
      {tip && <Tip text={tip}>
        <span data-session-badge={tone} aria-label={`${tip} · ${label}`}
          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-sidebar-item-hover px-1.5 text-11 font-medium leading-4 tabular-nums text-sidebar-foreground">
          <span className={`size-1.5 shrink-0 rounded-full bg-current ${colors[tone]}`} />
          <bdi className="truncate">{label}</bdi>
        </span>
      </Tip>}
    </span>
  </span>;
}
