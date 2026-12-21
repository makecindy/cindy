import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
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
  | { kind: 'pending'; code: string; computer: Computer; requestId: string; deadline: number }
  | { kind: 'approved' | 'member'; computer: Computer };

const SHARE_APPROVAL_CHECK_MS = 5_000;
const SHARE_APPROVAL_GRACE_MS = 60_000;

function recordFailure(stage: 'devices' | 'preview' | 'accept' | 'catalog' | 'status', error: unknown) {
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

  const refreshCatalog = useCallback((deviceId: string, preSend: () => void, valid: () => boolean) => {
    void refreshProviderShareCatalogs(deviceId, () => invoke(
      deviceId, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
      [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }], { preSend },
    ), { force: true }).catch(error => {
      if (valid()) recordFailure('catalog', error);
    });
  }, [invoke]);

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
        refreshCatalog(deviceId, preSend, () => valid() && allowed(deviceId));
      } else if (operation === 'preview' && reply.status === 'preview'
        && typeof reply.owner === 'string' && reply.owner.trim()
        && typeof reply.provider === 'string' && reply.provider.trim()) {
        setView({ kind: 'preview', owner: reply.owner, provider: reply.provider, computer });
      } else if (operation === 'accept' && reply.status === 'pending'
        && typeof reply.pairingCode === 'string' && /^\d{4}$/.test(reply.pairingCode)) {
        const expiresAt = typeof reply.expiresAt === 'string' ? Date.parse(reply.expiresAt) : NaN;
        if (typeof reply.requestId === 'string' && reply.requestId.length > 0 && reply.requestId.length <= 128
          && Number.isFinite(expiresAt)) {
          setView({
            kind: 'pending', code: reply.pairingCode, computer, requestId: reply.requestId,
            deadline: expiresAt + SHARE_APPROVAL_GRACE_MS,
          });
        } else {
          setView({ kind: 'uncertain' });
        }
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
  }, [invoke, link, refreshCatalog]);

  const pendingDeviceRevoked = view.kind === 'pending' && revoked.has(view.computer.deviceId);
  useEffect(() => {
    if (view.kind !== 'pending') return;
    if (pendingDeviceRevoked) {
      setView({ kind: 'uncertain' });
      return;
    }
    const { computer, deadline, requestId } = view;
    const { deviceId } = computer;
    const allowed = revokedDevicesStore.captureRevocationCheck();
    let watching = true;
    let timer: ReturnType<typeof setTimeout>;
    let delayed = false;
    const valid = () => watching && current() && allowed(deviceId);
    const canReadResult = () => {
      if (!watching || !current()) return false;
      if (allowed(deviceId)) return true;
      setView({ kind: 'uncertain' });
      return false;
    };
    const preSend = () => {
      if (!valid()) throw new Error('SHARE_DEVICE_CHANGED');
    };
    function schedule(delay = SHARE_APPROVAL_CHECK_MS) {
      timer = setTimeout(() => { void readStatus(); }, Math.max(0, Math.min(delay, deadline - Date.now())));
    }
    async function readStatus() {
      if (!watching || !current()) return;
      if (!allowed(deviceId) || Date.now() >= deadline) {
        setView({ kind: 'uncertain' });
        return;
      }
      if (AppState.currentState !== 'active') {
        schedule();
        return;
      }
      try {
        const reply = await invoke<Record<string, unknown>>(deviceId, PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'receive-share', operation: 'status', requestId }], { preSend, noResultCache: true });
        if (!canReadResult()) return;
        delayed = false;
        if (reply.status === 'pending') schedule();
        else if (reply.status === 'approved') {
          setView({ kind: 'approved', computer });
          refreshCatalog(deviceId, () => {
            if (!current() || !allowed(deviceId)) throw new Error('SHARE_DEVICE_CHANGED');
          }, () => current() && allowed(deviceId));
        } else if (reply.status === 'rejected' || reply.status === 'withdrawn' || reply.status === 'expired') {
          setView({ kind: 'invalid' });
        } else {
          setView({ kind: 'uncertain' });
        }
      } catch (error) {
        if (!canReadResult()) return;
        if (!delayed) recordFailure('status', error);
        delayed = true;
        schedule(3 * SHARE_APPROVAL_CHECK_MS);
      }
    }
    schedule();
    return () => { watching = false; clearTimeout(timer); };
  }, [current, invoke, pendingDeviceRevoked, refreshCatalog, view]);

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
