export type ToastVariant = 'loading' | 'info' | 'success' | 'warning' | 'error';

export interface ToastSource {
  name: string;
  iconDataUrl?: string;
}

export interface ToastActionPoint { x: number; y: number }

export interface ToastAction {
  label: string;
  emphasis?: 'cta';
  onClick: (point?: ToastActionPoint) => void;
  disabled?: boolean;
  keepOpen?: boolean;
}

export interface ToastOptions {
  id?: string;
  placement?: 'top-right';
  pauseOnHover?: boolean;
  title?: string;
  icon?: 'star';
  dismissLabel?: string;
  celebrate?: boolean;
  celebrationOrigin?: ToastActionPoint;

  duration?: number;
  source?: ToastSource;
  action?: ToastAction;
  onClose?: () => void;
}

export interface ToastItem {
  placement?: 'top-right';
  pauseOnHover?: boolean;
  title?: string;
  icon?: 'star';
  dismissLabel?: string;
  celebrate?: boolean;
  celebrationOrigin?: ToastActionPoint;

  id: string;
  variant: ToastVariant;
  message: string;
  duration: number;
  source?: ToastSource;
  action?: ToastAction;
  onClose?: () => void;
  createdAt: number;
  exiting: boolean;
}

const DEFAULT_DURATION = 1200;
const DEFAULT_ALERT_DURATION = 8000;
const MAX_ACTIVE = 3;
const EXIT_ANIMATION_MS = 300;

let activeItems: ToastItem[] = [];
const queue: ToastItem[] = [];
const listeners = new Set<() => void>();

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const exitTimers = new Map<string, ReturnType<typeof setTimeout>>();

const expireAtMs = new Map<string, number>();

const pausedRemainingMs = new Map<string, number>();

function notify() {
  listeners.forEach((l) => l());
}

export function subscribeToastStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToastSnapshot(): ToastItem[] {
  return activeItems;
}

let idCounter = 0;
function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  idCounter += 1;
  return `toast-${Date.now()}-${idCounter}`;
}

function startTimer(id: string, duration: number) {
  if (duration <= 0) return;
  expireAtMs.set(id, Date.now() + duration);
  const handle = setTimeout(() => {
    beginExit(id);
  }, duration);
  timers.set(id, handle);
}

function clearItemTimer(id: string) {
  const handle = timers.get(id);
  if (handle) clearTimeout(handle);
  timers.delete(id);
  expireAtMs.delete(id);
  pausedRemainingMs.delete(id);
}

const MIN_RESUME_REMAINING_MS = 1000;

function pauseItemTimer(id: string) {
  const handle = timers.get(id);
  if (!handle) return;
  clearTimeout(handle);
  timers.delete(id);
  const expireAt = expireAtMs.get(id);
  if (expireAt === undefined) return;
  expireAtMs.delete(id);
  pausedRemainingMs.set(id, Math.max(expireAt - Date.now(), MIN_RESUME_REMAINING_MS));
}

function resumeItemTimer(id: string) {
  const remaining = pausedRemainingMs.get(id);
  if (remaining === undefined) return;
  pausedRemainingMs.delete(id);
  startTimer(id, remaining);
}

function admitFromQueue() {
  while (activeItems.length < MAX_ACTIVE && queue.length > 0) {
    const next = queue.shift()!;
    activeItems = [next, ...activeItems];
    startTimer(next.id, next.duration);
  }
}

function addItem(item: ToastItem) {
  if (activeItems.length < MAX_ACTIVE) {
    activeItems = [item, ...activeItems];
    startTimer(item.id, item.duration);
  } else {
    queue.push(item);
  }
  notify();
}

function clearExitTimer(id: string) {
  const handle = exitTimers.get(id);
  if (handle) clearTimeout(handle);
  exitTimers.delete(id);
}

function beginExit(id: string) {
  const idx = activeItems.findIndex((t) => t.id === id);
  if (idx === -1) {
    const qIdx = queue.findIndex((t) => t.id === id);
    if (qIdx !== -1) {
      const [removed] = queue.splice(qIdx, 1);
      removed.onClose?.();
      notify();
    }
    return;
  }
  const current = activeItems[idx];
  if (current.exiting) return;

  clearItemTimer(id);

  activeItems = [
    ...activeItems.slice(0, idx),
    { ...current, exiting: true },
    ...activeItems.slice(idx + 1),
  ];
  notify();

  clearExitTimer(id);
  exitTimers.set(
    id,
    setTimeout(() => {
      exitTimers.delete(id);
      finalizeRemove(id);
    }, EXIT_ANIMATION_MS),
  );
}

function finalizeRemove(id: string) {
  clearExitTimer(id);
  const idx = activeItems.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const removed = activeItems[idx];
  activeItems = [...activeItems.slice(0, idx), ...activeItems.slice(idx + 1)];
  removed.onClose?.();
  admitFromQueue();
  notify();
}

let alertTextFormatter: ((message: string) => string) | null = null;

export function setToastAlertTextFormatter(formatter: ((message: string) => string) | null): void {
  alertTextFormatter = formatter;
}

function formatAlertText(message: string): string {
  if (!alertTextFormatter) return message;
  try {
    return alertTextFormatter(message) || message;
  } catch {
    return message;
  }
}

function findDuplicateAlert(variant: ToastVariant, message: string): ToastItem | undefined {
  const same = (item: ToastItem) =>
    !item.exiting &&
    item.variant === variant &&
    item.message === message &&
    !item.action &&
    !item.source &&
    !item.title &&
    !item.onClose;
  return activeItems.find(same) ?? queue.find(same);
}

function createItem(variant: ToastVariant, rawMessage: string, options?: ToastOptions): string {
  const alert = variant === 'error' || variant === 'warning';
  const message = alert ? formatAlertText(rawMessage) : rawMessage;
  if (alert && !options?.action && !options?.source && !options?.title && !options?.onClose) {
    const duplicate = findDuplicateAlert(variant, message);
    if (duplicate) {
      if (pausedRemainingMs.has(duplicate.id)) {
        pausedRemainingMs.set(duplicate.id, duplicate.duration);
      } else if (timers.has(duplicate.id) || expireAtMs.has(duplicate.id)) {
        clearItemTimer(duplicate.id);
        startTimer(duplicate.id, duplicate.duration);
      }
      return duplicate.id;
    }
  }
  const id = options?.id || generateId();
  const duration =
    options?.duration ??
    (variant === 'error' || variant === 'warning' ? DEFAULT_ALERT_DURATION : DEFAULT_DURATION);
  const item: ToastItem = {
    id,
    variant,
    message,
    duration,
    ...(options?.source ? { source: options.source } : {}),
    ...(options?.action ? { action: options.action } : {}),
    celebrate: options?.celebrate,
    celebrationOrigin: options?.celebrationOrigin,
    title: options?.title,
    placement: options?.placement,
    pauseOnHover: options?.pauseOnHover,
    icon: options?.icon,
    dismissLabel: options?.dismissLabel,
    onClose: options?.onClose,
    createdAt: Date.now(),
    exiting: false,
  };
  if (options?.id) {
    const activeIdx = activeItems.findIndex((existing) => existing.id === id);
    if (activeIdx !== -1) {
      const existing = activeItems[activeIdx];
      clearExitTimer(id);
      clearItemTimer(id);
      if (existing.exiting) {
        activeItems = [...activeItems.slice(0, activeIdx), item, ...activeItems.slice(activeIdx + 1)];
        existing.onClose?.();
      } else {
        activeItems = [...activeItems.slice(0, activeIdx), item, ...activeItems.slice(activeIdx + 1)];
      }
      startTimer(id, duration);
      notify();
      return id;
    }
    const queueIdx = queue.findIndex((existing) => existing.id === id);
    if (queueIdx !== -1) {
      queue[queueIdx] = item;
      notify();
      return id;
    }
  }
  addItem(item);
  return id;
}

export const toast = {
  loading(message: string, options?: ToastOptions): string {
    return createItem('loading', message, { duration: 0, ...options });
  },
  info(message: string, options?: ToastOptions): string {
    return createItem('info', message, options);
  },
  success(message: string, options?: ToastOptions): string {
    return createItem('success', message, options);
  },
  warning(message: string, options?: ToastOptions): string {
    return createItem('warning', message, options);
  },
  error(message: string, options?: ToastOptions): string {
    return createItem('error', message, options);
  },
  update(id: string, message: string, options?: Partial<ToastOptions> & { variant?: ToastVariant }): void {
    const idx = activeItems.findIndex((t) => t.id === id);
    if (idx === -1) {
      const qIdx = queue.findIndex((t) => t.id === id);
      if (qIdx !== -1) queue[qIdx] = { ...queue[qIdx], ...options, message };
      return;
    }
    activeItems = [
      ...activeItems.slice(0, idx),
      { ...activeItems[idx], ...options, message },
      ...activeItems.slice(idx + 1),
    ];
    if (options?.duration !== undefined) {
      clearItemTimer(id);
      startTimer(id, options.duration);
    }
    notify();
  },
  pauseAutoDismiss(id: string): void {
    pauseItemTimer(id);
  },
  resumeAutoDismiss(id: string): void {
    resumeItemTimer(id);
  },
  dismiss(id: string): void {
    beginExit(id);
  },
  dismissAll(): void {
    const pending = queue.splice(0, queue.length);
    pending.forEach((p) => p.onClose?.());
    const ids = activeItems.map((t) => t.id);
    ids.forEach((id) => beginExit(id));
    notify();
  },
};
