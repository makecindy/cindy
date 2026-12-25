import { DEVICE_LINK_PUSH } from '../../desktop/src/shared/deviceLinkIpc.js';

interface CloudHostState {
  runtime: { state: string; storage: string; owner: string | null };
  databaseOwner?: string | null;
  sessionOwner: string | null;
  accountOwner?: string | null;
  realm: string | null;
  deviceId: string | null;
  link: { state(): { enabled: boolean; status: string }; getSelfDeviceId(): string | null } | null;
  token: string | null;
}

type Realm = 'cn' | 'global';

export function createCloudGuestBinding(
  read: () => CloudHostState | null,
  confirm: (realm: Realm, access: () => string | null, signal: AbortSignal) => void,
) {
  let identity: { realm: Realm; owner: string; deviceId: string; controller: AbortController } | null = null;
  let online = false;

  function ready(state = read()) {
    if (!state) return null;
    const { runtime, databaseOwner, sessionOwner, accountOwner, realm, deviceId, link, token } = state;
    if (runtime.state !== 'ready' || runtime.storage !== 'ready' || !runtime.owner ||
      runtime.owner !== databaseOwner || runtime.owner !== sessionOwner || runtime.owner !== accountOwner ||
      (realm !== 'cn' && realm !== 'global') || !token || !deviceId || link?.getSelfDeviceId() !== deviceId) return null;
    const { status, enabled } = link.state();
    return enabled && status === 'online' ? { realm, token, owner: runtime.owner, deviceId } as const : null;
  }

  function check(statusChange = false) {
    const state = read();
    if (identity && (state?.accountOwner !== identity.owner || state.realm !== identity.realm || state.deviceId !== identity.deviceId)) {
      identity.controller.abort();
      identity = null;
    }
    const current = ready(state);
    if (!current) {
      online = false;
      return;
    }
    const { realm, owner, deviceId } = current;
    if (!identity) {
      identity = { realm, owner, deviceId, controller: new AbortController() };
    } else if (statusChange && online) return;
    online = true;
    const { signal } = identity.controller;
    confirm(realm, () => {
      if (signal.aborted) return null;
      const next = ready();
      return next?.realm === realm && next.owner === owner && next.deviceId === deviceId ? next.token : null;
    }, signal);
  }

  function onEvent(event: { type?: string; channel?: string }) {
    if (event.type === 'auth_changed') check();
    if (event.type === 'plugin_push' && event.channel === DEVICE_LINK_PUSH.STATUS_CHANGED) check(true);
  }

  return { check, onEvent };
}
