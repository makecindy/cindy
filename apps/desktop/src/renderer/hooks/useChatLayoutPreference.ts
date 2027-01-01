import { useSyncExternalStore } from 'react';

export type ChatLayoutMode = 'standard' | 'wide';
export type DraftInputPosition = 'center' | 'bottom';
export type SelectionMenuPlacement = 'auto' | 'below';

export const CHAT_WIDTH_PERCENT = { min: 50, max: 100, step: 5, defaultValue: 75 } as const;

const MODE_KEY = 'chat.layoutMode';
const WIDTH_KEY = 'chat.layoutWidthPercent';
const DRAFT_POSITION_KEY = 'chat.draftInputPosition';
const SELECTION_MENU_KEY = 'chat.selectionMenuPlacement';
const CHANGE_EVENT = 'cindy-chat-layout-changed';

let fallbackMode: string | null | undefined;
let fallbackWidth: string | null | undefined;
let fallbackPosition: string | null | undefined;
let fallbackPlacement: string | null | undefined;
let previewWidth: number | null = null;

function read(key: string, fallback: string | null | undefined): string | null {
  if (fallback !== undefined) return fallback;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): string | null | undefined {
  try {
    const storage = window.localStorage;
    if (storage.getItem(key) !== value) {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    }
    return undefined;
  } catch {
    return value;
  }
}

function subscribe(notify: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === MODE_KEY) fallbackMode = undefined;
    if (event.key === null || event.key === WIDTH_KEY) fallbackWidth = undefined;
    if (event.key === null || event.key === DRAFT_POSITION_KEY) fallbackPosition = undefined;
    if (event.key === null || event.key === SELECTION_MENU_KEY) fallbackPlacement = undefined;
    if (event.key === null || event.key === MODE_KEY || event.key === WIDTH_KEY ||
      event.key === DRAFT_POSITION_KEY || event.key === SELECTION_MENU_KEY) notify();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGE_EVENT, notify);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGE_EVENT, notify);
  };
}

function notifyChange(): void {
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

type WorkerReports = 'preview' | 'oneLine';
const REPORTS_KEY = 'appearance.workerReports';
const reportListeners = new Set<() => void>();
let fallbackReports: string | null | undefined;
let cachedReports: WorkerReports | undefined;

function getWorkerReports(): WorkerReports {
  cachedReports ??= read(REPORTS_KEY, fallbackReports) === 'oneLine' ? 'oneLine' : 'preview';
  return cachedReports;
}

function onReportsStorage(event: StorageEvent) {
  if (event.key !== null && event.key !== REPORTS_KEY) return;
  fallbackReports = undefined;
  cachedReports = undefined;
  reportListeners.forEach(notify => notify());
}

function subscribeReports(notify: () => void) {
  if (!reportListeners.size) {
    cachedReports = undefined;
    window.addEventListener('storage', onReportsStorage);
  }
  reportListeners.add(notify);
  return () => {
    reportListeners.delete(notify);
    if (!reportListeners.size) {
      window.removeEventListener('storage', onReportsStorage);
      cachedReports = undefined;
    }
  };
}

export function useWorkerReports(): WorkerReports {
  return useSyncExternalStore(subscribeReports, getWorkerReports);
}

export function setWorkerReports(value: WorkerReports) {
  fallbackReports = write(REPORTS_KEY, value === 'oneLine' ? value : null);
  cachedReports = value;
  reportListeners.forEach(notify => notify());
}

function getMode(): ChatLayoutMode {
  return read(MODE_KEY, fallbackMode) === 'wide' ? 'wide' : 'standard';
}

function getDraftInputPosition(): DraftInputPosition {
  return read(DRAFT_POSITION_KEY, fallbackPosition) === 'bottom' ? 'bottom' : 'center';
}

export function useDraftInputPosition(): DraftInputPosition {
  return useSyncExternalStore(subscribe, getDraftInputPosition);
}

function setDraftInputPosition(value: DraftInputPosition): void {
  fallbackPosition = write(DRAFT_POSITION_KEY, value === 'bottom' ? value : null);
  notifyChange();
}

function getSelectionMenuPlacement(): SelectionMenuPlacement {
  return read(SELECTION_MENU_KEY, fallbackPlacement) === 'below' ? 'below' : 'auto';
}

export function useSelectionMenuPlacement(): SelectionMenuPlacement {
  return useSyncExternalStore(subscribe, getSelectionMenuPlacement);
}

function setSelectionMenuPlacement(value: SelectionMenuPlacement): void {
  fallbackPlacement = write(SELECTION_MENU_KEY, value === 'below' ? value : null);
  notifyChange();
}

function isWidthPercent(value: number): boolean {
  const { min, max, step } = CHAT_WIDTH_PERCENT;
  return value >= min && value <= max && (value - min) % step === 0;
}

function getSavedWidth(): number {
  const value = Number(read(WIDTH_KEY, fallbackWidth));
  if (value >= 25 && value < CHAT_WIDTH_PERCENT.min && value % CHAT_WIDTH_PERCENT.step === 0) {
    return CHAT_WIDTH_PERCENT.min;
  }
  return isWidthPercent(value) ? value : CHAT_WIDTH_PERCENT.defaultValue;
}

function getWidth(): number {
  return previewWidth ?? getSavedWidth();
}

function getWideWidth(): number | null {
  return getMode() === 'wide' ? getWidth() : null;
}

export function useWideChatWidth(): number | null {
  return useSyncExternalStore(subscribe, getWideWidth);
}

function setMode(mode: ChatLayoutMode): void {
  fallbackMode = write(MODE_KEY, mode === 'wide' ? 'wide' : null);
  previewWidth = null;
  notifyChange();
}

function setWidth(value: number): void {
  if (!isWidthPercent(value)) return;
  fallbackWidth = write(WIDTH_KEY, value === CHAT_WIDTH_PERCENT.defaultValue ? null : String(value));
  previewWidth = null;
  notifyChange();
}

function preview(value: number | null): void {
  const next = value !== null && isWidthPercent(value) && value !== getSavedWidth() ? value : null;
  if (next === previewWidth) return;
  previewWidth = next;
  notifyChange();
}

export function useChatLayoutPreference() {
  const mode = useSyncExternalStore(subscribe, getMode);
  const width = useSyncExternalStore(subscribe, getWidth);
  const savedWidth = useSyncExternalStore(subscribe, getSavedWidth);
  const draftInputPosition = useDraftInputPosition();
  const selectionMenuPlacement = useSelectionMenuPlacement();
  return {
    mode, width, savedWidth, setMode, setWidth, preview,
    draftInputPosition, setDraftInputPosition, selectionMenuPlacement, setSelectionMenuPlacement,
  };
}

export const chatLayoutPreference = {
  read: () => ({ layoutMode: getMode(), widthPercent: getSavedWidth(), draftInputPosition: getDraftInputPosition(),
    selectionMenu: getSelectionMenuPlacement(), workerReports: getWorkerReports() }),
  setMode, setWidth, setDraftInputPosition, setSelectionMenuPlacement, setWorkerReports,
};
