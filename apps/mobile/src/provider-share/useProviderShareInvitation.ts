import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
} from '@cindy/device-link';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { deviceDisplayName } from '@/device-link/deviceName';
import { toDeviceListItems } from '@/device-link/devices';
import { refreshProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import { getProviderShareLinkIntentSequence } from '@/device-link/providerShareLinkIntent';
import { revokedDevicesStore, useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { classifyShareManagementError } from './providerShareManagement';

type Computer = { deviceId: string; name: string };
type View =
  | { kind: 'loading' | 'offline' | 'failed' | 'update' | 'invalid' | 'self' | 'uncertain' }
  | { kind: 'choose'; computers: Computer[] }
  | { kind: 'preview' | 'accepting'; owner: string; provider: string; computer: Computer }
  | { kind: 'pending'; code: string }
  | { kind: 'approved' | 'member'; computer: Computer };

function recordFailure(stage: 'devices' | 'preview' | 'accept' | 'catalog', error: unknown) {
  const code = classifyShareManagementError(error);
  if (code !== 'needs-update' && !(error instanceof Error && error.name === 'AbortError')) {
    mobileDebugLog('warn', 'device-link', 'provider share invitation failed', { stage, code });
  }
  return code;
}

export function useProviderShareInvitation(link: string, sequence: number, relay: number) {
  const { readDeviceList, invoke } = useDeviceLinkActions();
  const revoked = useRevokedDevices();
  const [owner] = useState(getMobileAuthOwner);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [round, setRound] = useState(0);
  const [selection, setSelection] = useState<Computer>();
  const accepting = useRef(false);
  const active = useRef(false);

  const current = useCallback(() => active.current && isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === relay && getProviderShareLinkIntentSequence() === sequence,
  [owner, relay, sequence]);

  const request = useCallback(async (computer: Computer, operation: 'preview' | 'accept', valid: () => boolean) => {
    const { deviceId } = computer;
    const allowed = revokedDevicesStore.captureRevocationCheck();
    const preSend = () => {
      if (!valid() || !allowed(deviceId)) throw new Error('SHARE_DEVICE_CHANGED');
    };
    try {
      preSend();
      const reply = await invoke<Record<string, unknown>>(deviceId, PROVIDER_GROUP_REMOTE_CHANNEL,
        [{ action: 'receive-share', operation, link }], { preSend, noResultCache: true });
      if (!valid()) return;
      preSend();
      if (reply.status === 'member' || (operation === 'accept' && reply.status === 'approved')) {
        setView({ kind: reply.status, computer });
        void refreshProviderShareCatalogs(deviceId, () => invoke(
          deviceId, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
          [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }], { preSend },
        ), { force: true }).catch(error => {
          if (valid() && allowed(deviceId)) recordFailure('catalog', error);
        });
      } else if (operation === 'preview' && reply.status === 'preview'
        && typeof reply.owner === 'string' && reply.owner.trim()
        && typeof reply.provider === 'string' && reply.provider.trim()) {
        setView({ kind: 'preview', owner: reply.owner, provider: reply.provider, computer });
      } else if (operation === 'accept' && reply.status === 'pending'
        && typeof reply.pairingCode === 'string' && /^\d{4}$/.test(reply.pairingCode)) {
        setView({ kind: 'pending', code: reply.pairingCode });
      } else if (reply.status === 'self' || reply.status === 'invalid' || reply.status === 'expired'
        || reply.status === 'rejected' || reply.status === 'withdrawn') {
        setView({ kind: reply.status === 'self' ? 'self' : 'invalid' });
      } else {
        setView({ kind: operation === 'accept' ? 'uncertain' : 'failed' });
      }
    } catch (error) {
      if (!valid()) return;
      const code = allowed(deviceId) ? recordFailure(operation, error) : 'offline';
      setView({ kind: operation === 'accept' ? 'uncertain' : code === 'needs-update' ? 'update'
        : code === 'offline' ? 'offline' : 'failed' });
    }
  }, [invoke, link]);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (accepting.current) return;
    let cancelled = false;
    const valid = () => !cancelled && current();
    setView({ kind: 'loading' });
    if (selection) {
      if (revoked.has(selection.deviceId)) setView({ kind: 'offline' });
      else void request(selection, 'preview', valid);
    } else {
      void readDeviceList({ fresh: true }).then(({ devices }) => {
        if (!valid()) return;
        const computers = toDeviceListItems(devices, Date.now(), revoked)
          .filter(item => item.canOpen)
          .map(({ device }) => ({ deviceId: device.deviceId, name: deviceDisplayName(device.deviceId, device.name, devices) }));
        if (computers.length === 1) setSelection(computers[0]);
        else setView(computers.length ? { kind: 'choose', computers } : { kind: 'offline' });
      }).catch(error => {
        if (!valid()) return;
        recordFailure('devices', error);
        setView({ kind: 'failed' });
      });
    }
    return () => { cancelled = true; };
  }, [current, readDeviceList, request, revoked, round, selection]);

  function accept() {
    if (view.kind !== 'preview' || accepting.current || !current()) return;
    accepting.current = true;
    setView({ ...view, kind: 'accepting' });
    void request(view.computer, 'accept', current);
  }

  function retry() {
    setSelection(undefined);
    setRound(value => value + 1);
  }

  return { view, select: setSelection, accept, retry };
}
