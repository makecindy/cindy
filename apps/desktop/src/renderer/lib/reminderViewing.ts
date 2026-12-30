import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import type { ReminderSession } from './strongReminder';

export const REMINDER_VIEWING_STORAGE_KEY = 'notifications.reminderViewing';

export interface ReminderViewing {
  windowId: string;
  session: ReminderSession | null;
  kind: string | null;
}

const windowId = crypto.randomUUID();
const viewedHere = new Map<symbol, { session: ReminderSession; kind: string }>();
const listeners = new Set<(viewing: ReminderViewing | null) => void>();
let viewedElsewhere: ReminderViewing | null = null;
let lastPublished = '';

function publish(): void {
  const current = [...viewedHere.values()].at(-1);
  const message = JSON.stringify({
    windowId,
    session: current?.session ?? null,
    kind: current?.kind ?? null,
  } satisfies ReminderViewing);
  if (message === lastPublished) return;
  lastPublished = message;
  try {
    localStorage.setItem(REMINDER_VIEWING_STORAGE_KEY, message);
    localStorage.removeItem(REMINDER_VIEWING_STORAGE_KEY);
  } catch {
  }
}

function setViewedElsewhere(next: ReminderViewing | null): void {
  if (viewedElsewhere === next) return;
  viewedElsewhere = next;
  for (const listener of listeners) listener(next);
}

function receive(message: string): void {
  let viewing: ReminderViewing;
  try {
    viewing = JSON.parse(message) as ReminderViewing;
  } catch {
    return;
  }
  if (viewing.session) setViewedElsewhere(viewing);
  else if (viewedElsewhere?.windowId === viewing.windowId) setViewedElsewhere(null);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === REMINDER_VIEWING_STORAGE_KEY && event.newValue) receive(event.newValue);
  });
  window.addEventListener('focus', () => setViewedElsewhere(null));
}

export function announceViewing(token: symbol, session: ReminderSession, kind: string): void {
  viewedHere.set(token, { session, kind });
  publish();
}

export function stopViewing(token: symbol): void {
  if (viewedHere.delete(token)) publish();
}

export function subscribeViewedElsewhere(
  listener: (viewing: ReminderViewing | null) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isViewedElsewhere(session: ReminderSession): boolean {
  const viewed = viewedElsewhere?.session;
  return viewed != null && sessionRowKey(viewed) === sessionRowKey(session);
}

export function isBeingViewed(session: ReminderSession): boolean {
  if (isViewedElsewhere(session)) return true;
  const row = sessionRowKey(session);
  return [...viewedHere.values()].some((viewed) => sessionRowKey(viewed.session) === row);
}
