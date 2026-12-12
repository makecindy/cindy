import { useEffect, useSyncExternalStore } from 'react';
import { useDeviceLinkDeviceListAuthoritative, useDeviceLinkDeviceListRequestState } from './useDeviceLinkDeviceList';

export const FIRST_CONNECTION_WINDOW_MS = 30_000;
const SLEPT_THROUGH_MS = 5_000;

type LinkStatus = 'stopped' | 'connecting' | 'online';
let started = false;
let linkStatus: LinkStatus | null = null;
let statusRevision = 0;
let windowOpen = true;
let windowTimer: ReturnType<typeof setTimeout> | null = null;
let windowToken = 0;
const subs = new Set<() => void>();
const notify = () => subs.forEach(fn => fn());

function openWindow(durationMs: number): void {
  if (windowTimer !== null) clearTimeout(windowTimer);
  windowOpen = true;
  const token = ++windowToken;
  const openedAt = Date.now();
  windowTimer = setTimeout(() => {
    if (token !== windowToken) return;
    windowTimer = null;
    if (linkStatus !== 'online' && Date.now() - openedAt > Math.max(0, durationMs) + SLEPT_THROUGH_MS) {
      openWindow(FIRST_CONNECTION_WINDOW_MS);
      return;
    }
    closeWindow();
  }, Math.max(0, durationMs));
}

function closeWindow(): void {
  if (windowTimer !== null) clearTimeout(windowTimer);
  windowTimer = null;
  windowToken += 1;
  if (!windowOpen) return;
  windowOpen = false;
  notify();
}

openWindow(FIRST_CONNECTION_WINDOW_MS - performance.now());

function setLinkStatus(next: LinkStatus): void {
  const dropped = linkStatus === 'online' && next !== 'online';
  linkStatus = next;
  if (dropped) openWindow(FIRST_CONNECTION_WINDOW_MS);
  notify();
}

export function startDeviceLinkFirstConnectionWatch(): void {
  if (started) return;
  const api = typeof window === 'undefined' ? undefined : window.electronAPI?.deviceLink;
  if (!api?.onStatusChanged || !api.getState) return;
  started = true;
  api.onStatusChanged((state) => {
    statusRevision += 1;
    setLinkStatus(state.status);
  });
  const revision = statusRevision;
  void api.getState().then((state) => {
    if (revision === statusRevision) setLinkStatus(state.linkStatus);
  }, () => { });
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  startDeviceLinkFirstConnectionWatch();
  return () => { subs.delete(fn); };
}

export function useDeviceLinkFirstConnectionPending(): boolean {
  const open = useSyncExternalStore(subscribe, () => windowOpen);
  const status = useSyncExternalStore(subscribe, () => linkStatus);
  const directory = useDeviceLinkDeviceListRequestState();
  const fresh = useDeviceLinkDeviceListAuthoritative();
  const settled = status === 'online' && directory.status === 'ready' && fresh;
  useEffect(() => { if (open && settled) closeWindow(); }, [open, settled]);
  return open && !settled;
}
