import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError, invalidParams, notFound } from '@cindy/device-link-sharing/errors';
import type { SharingState, SharingStorage, StoredDeviceShare } from '@cindy/device-link-sharing/repositories';
import { ID_PATTERN, type Delegation } from '@cindy/agent-net-protocol';
import type { SharingActor } from './sharing.js';

const invitationLifetime = 24 * 60 * 60 * 1000;
const invitationDigest = (token: string) => createHash('sha256').update(token).digest('hex');

function bound(state: SharingState, networkId: string) {
  const ids = new Set(state.bindings.filter(b => b.kind === 'device-share' && b.networkId === networkId).map(b => b.resourceId));
  return (state.deviceShares ?? []).filter(s => ids.has(s.shareId));
}

function owned(s: StoredDeviceShare, actor: SharingActor) {
  return s.ownerAccountId === actor.accountId && s.hostDeviceId === actor.deviceId;
}

function view({ shareId, hostDeviceId, deviceName, access }: StoredDeviceShare) {
  return { shareId, hostDeviceId, deviceName, ...(access.status === 'pending'
    ? { expiresAt: access.expiresAt }
    : { memberId: access.memberId, guestSubject: access.guestSubject, memberVersion: access.memberVersion }) };
}

function remove(state: SharingState, ids: Set<string>) {
  state.deviceShares = (state.deviceShares ?? []).filter(s => !ids.has(s.shareId));
  state.bindings = state.bindings.filter(b => b.kind !== 'device-share' || !ids.has(b.resourceId));
}

export function authorizedDeviceShare(state: SharingState, d: Pick<Delegation, 'networkId' | 'resourceId' | 'hostDeviceId' | 'scope' | 'guestDeviceId'>) {
  const row = bound(state, d.networkId).find(s => s.shareId === d.resourceId && s.hostDeviceId === d.hostDeviceId);
  const access = row?.access;
  return access?.status === 'joined' && access.memberId === d.scope?.memberId && access.memberVersion === d.scope.memberVersion
    && access.guestSubject === d.scope.guestSubject && access.deviceIds.includes(d.guestDeviceId);
}

export function deviceShareService(storage: SharingStorage, actor: SharingActor, now: () => number) {
  const rows = (state: SharingState) => bound(state, actor.networkId);
  return {
    create(name: string) {
      const deviceName = name.trim();
      if (!deviceName || deviceName.length > 128 || /[\u0000-\u001f\u007f]/u.test(deviceName)) throw invalidParams('Invalid device name');
      return storage.transaction(async state => {
        const at = now();
        const expired = rows(state).filter(s => s.access.status === 'pending' && s.access.expiresAt <= at);
        remove(state, new Set(expired.map(s => s.shareId)));
        if (rows(state).length >= 256) throw new AppError('DEVICE_SHARE_LIMIT', 429, 'Too many device shares');
        const invitation = randomBytes(32).toString('base64url');
        const row: StoredDeviceShare = {
          shareId: randomUUID(), ownerAccountId: actor.accountId, hostDeviceId: actor.deviceId, deviceName,
          access: { status: 'pending', digest: invitationDigest(invitation), expiresAt: at + invitationLifetime },
        };
        (state.deviceShares ??= []).push(row);
        state.bindings.push({ kind: 'device-share', resourceId: row.shareId, networkId: actor.networkId });
        return { ...view(row), invitation };
      });
    },
    list(received: boolean) {
      const at = now();
      return { shares: rows(storage.read()).filter(s => received
        ? s.access.status === 'joined' && s.access.guestSubject === actor.accountId
        : owned(s, actor) && (s.access.status === 'joined' || s.access.expiresAt > at)).map(view) };
    },
    join(token: string) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !ID_PATTERN.test(actor.accountId) || !ID_PATTERN.test(actor.deviceId)) throw notFound();
      const hash = invitationDigest(token);
      return storage.transaction(async state => {
        const row = rows(state).find(s => s.access.status === 'pending' && s.access.digest === hash);
        if (!row || row.access.status !== 'pending' || row.access.expiresAt <= now()
          || row.ownerAccountId === actor.accountId || row.hostDeviceId === actor.deviceId) throw notFound();
        row.access = { status: 'joined', memberId: randomUUID(), guestSubject: actor.accountId, memberVersion: 1, deviceIds: [actor.deviceId] };
        return view(row);
      });
    },
    revoke(shareId: string) {
      return storage.transaction(async state => {
        if (!rows(state).some(s => s.shareId === shareId && owned(s, actor))) throw notFound();
        remove(state, new Set([shareId]));
        return { removed: true };
      });
    },
    connect(shareId: string, memberId: string) {
      return storage.transaction(async state => {
        const row = rows(state).find(s => s.shareId === shareId);
        if (!row || row.hostDeviceId === actor.deviceId || row.access.status !== 'joined'
          || row.access.memberId !== memberId || row.access.guestSubject !== actor.accountId) throw notFound();
        const { deviceIds, memberVersion } = row.access;
        if (!deviceIds.includes(actor.deviceId)) {
          if (deviceIds.length >= 16) throw new AppError('DEVICE_SHARE_DEVICE_LIMIT', 429, 'Too many devices');
          deviceIds.push(actor.deviceId);
        }
        return { hostDeviceId: row.hostDeviceId, networkId: actor.networkId, version: memberVersion };
      });
    },
  };
}
