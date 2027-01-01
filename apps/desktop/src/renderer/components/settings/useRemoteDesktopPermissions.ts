import { useCallback, useEffect, useRef, useState } from 'react';
import { desktopPermissionReady, type DesktopPermission } from '@cindy/device-link';
import { isWindowShown, startVisibleInterval } from '@/hooks/useWindowVisible';
import type { LocalDesktopPermissions } from '../../../shared/remoteDesktop';

export const DESKTOP_PERMISSIONS = ['screenRecording', 'accessibility'] as const;

const POLL_INTERVAL_MS = 1_500;

export function useRemoteDesktopPermissions({
  active = true,
  intervalMs = POLL_INTERVAL_MS,
}: { active?: boolean; intervalMs?: number } = {}) {
  const [status, setStatus] = useState<LocalDesktopPermissions | null>(null);
  const [pending, setPending] = useState<DesktopPermission | null>(null);
  const [opened, setOpened] = useState<DesktopPermission | null>(null);
  const [error, setError] = useState<'check' | 'action' | null>(null);
  const mounted = useRef(false);
  const reading = useRef(false);

  const refresh = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    try {
      const next = await window.electronAPI.remoteDesktop.permissions();
      if (mounted.current) {
        setStatus(next);
        setError((previous) =>
          previous === 'check' || DESKTOP_PERMISSIONS.every((key) => desktopPermissionReady(next[key]))
            ? null
            : previous,
        );
      }
    } catch {
      if (mounted.current) setError((previous) => (previous === 'action' ? previous : 'check'));
    } finally {
      reading.current = false;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const onFocus = () => {
      if (isWindowShown()) void refresh();
    };
    const stopPolling = startVisibleInterval(refresh, intervalMs, {
      immediate: true,
      triggerOnResume: true,
    });
    window.addEventListener('focus', onFocus);
    return () => {
      stopPolling();
      window.removeEventListener('focus', onFocus);
    };
  }, [active, intervalMs, refresh]);

  const open = useCallback(
    async (permission: DesktopPermission) => {
      if (pending) return;
      setPending(permission);
      setError(null);
      try {
        await window.electronAPI.remoteDesktop.openPermission(permission);
        if (mounted.current) {
          setOpened(permission);
          await refresh();
        }
      } catch {
        if (mounted.current) setError('action');
      } finally {
        if (mounted.current) setPending(null);
      }
    },
    [pending, refresh],
  );

  const revealApp = useCallback(async (filePath: string) => {
    setError(null);
    try {
      const result = await window.electronAPI.showItemInFolder({ filePath });
      if (!result.success) setError('action');
    } catch {
      setError('action');
    }
  }, []);

  const recheck = useCallback(() => {
    setError(null);
    void refresh();
  }, [refresh]);

  const missing = DESKTOP_PERMISSIONS.filter((key) => status && !desktopPermissionReady(status[key]));

  return {
    status,
    notRequired: status !== null && DESKTOP_PERMISSIONS.every((key) => status[key] === 'notRequired'),
    missing,
    pending,
    opened,
    error,
    open,
    revealApp,
    recheck,
  };
}

export type RemoteDesktopPermissionsController = ReturnType<typeof useRemoteDesktopPermissions>;
