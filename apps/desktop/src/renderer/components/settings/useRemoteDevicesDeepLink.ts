import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { REMOTE_CLOUD_INSTANCES_SECTION } from '@/features/cloud-settings/cloudInstancesLink';

const DEVICES_SECTION_PARAMS = ['devices', 'remoteControl.devices', REMOTE_CLOUD_INSTANCES_SECTION];

export function isDevicesSection(search: string): boolean {
  return DEVICES_SECTION_PARAMS.includes(new URLSearchParams(search).get('section') ?? '');
}

function restoresDevicesOpen(search: string): boolean {
  return new URLSearchParams(search).get('devices') === 'open';
}

export function focusDeviceParam(search: string): string | null {
  if (!isDevicesSection(search)) return null;
  return new URLSearchParams(search).get('device')?.trim() || null;
}

export interface RemoteDevicesDeepLink {
  devicesOpen: boolean;
  toggleDevices: () => void;
  focusDeviceId: string | null;
  focusRequestKey: string | null;
}

export function useRemoteDevicesDeepLink(): RemoteDevicesDeepLink {
  const { entry, activation } = useSettingsSearchNavigation();
  const location = useLocation();
  const navigate = useNavigate();

  const [devicesOpen, setDevicesOpen] = useState(
    () => isDevicesSection(location.search) || restoresDevicesOpen(location.search),
  );

  useEffect(() => {
    if (isDevicesSection(location.search)) setDevicesOpen(true);
  }, [location.search]);

  const focusDeviceId = devicesOpen ? focusDeviceParam(location.search) : null;
  const focusRequestKey = focusDeviceId ? `${focusDeviceId}:${location.key}` : null;

  useLayoutEffect(() => {
    if (entry?.targetId === 'settings-search-target-remote-devices') setDevicesOpen(true);
  }, [entry, activation]);

  const collapseRequestedRef = useRef(false);
  const toggleDevices = useCallback(() => {
    setDevicesOpen((previous) => {
      collapseRequestedRef.current = previous;
      return !previous;
    });
  }, []);

  useEffect(() => {
    if (devicesOpen || !collapseRequestedRef.current) return;
    collapseRequestedRef.current = false;

    const next = new URLSearchParams(location.search);
    if (!DEVICES_SECTION_PARAMS.includes(next.get('section') ?? '') && !next.has('devices')) return;
    next.delete('section');
    next.delete('devices');
    next.delete('device');
    const search = next.toString();
    navigate(
      {
        pathname: location.pathname,
        search: search ? `?${search}` : '',
      },
      { replace: true },
    );
  }, [devicesOpen, location.pathname, location.search, navigate]);

  return { devicesOpen, toggleDevices, focusDeviceId, focusRequestKey };
}
