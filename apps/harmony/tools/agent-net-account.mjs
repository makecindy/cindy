import { AgentNetMembership, AgentNetSocket, NativeTransport } from '@cindy/agent-net/portable';
import { RoutedDeviceLinkClient } from '../../../packages/device-link/src/routedClient';
import { DeviceLinkRegistrationRemovedError } from '../../../packages/device-link/src/client';
import { mergeAgentNetDeviceRow } from '../../../packages/device-link/src/deviceNameMerge';
import { clearMobileAgentNetIdentity, ensureMobileAgentNetIdentity, hasStoredMobileOfficialAgentNetIdentity } from '../../mobile/src/device-link/agentNetIdentity';
import { mobileAgentNetTransportProof, verifyMobileAgentNetModeProof } from '../../mobile/src/device-link/agentNetMode';
import { verifyMobileAgentNetCertificate, verifyMobileAgentNetDelegation } from '../../mobile/src/device-link/agentNetProtocol';
import { readMobileAgentNetDirectory, writeMobileAgentNetDirectory } from '../../mobile/src/device-link/agentNetDirectoryCache';
import { getMobileAuthOwner, useSharingPorts } from './agent-net-ports.mjs';

function deviceRow(view, self) {
  const { certificate, name, selfName, platform, app, appVersion, lastSeenAt, online, busy, remoteControlEnabled, remoteDesktopEnabled } = view;
  return {
    deviceId: certificate.deviceId, name, selfName, platform, app, appVersion,
    lastSeenAt: lastSeenAt ? new Date(lastSeenAt).toISOString() : null,
    online, busy: !!busy, remoteControlEnabled, remoteDesktopEnabled, isSelf: certificate.deviceId === self,
  };
}

function sameDirectory(previous, next) {
  return previous?.length === next.length && next.every((row, i) =>
    Object.keys(row).every(key => key === 'lastSeenAt' || previous[i][key] === row[key]));
}

async function waitForDirectory(work, timeoutMs) {
  let timer;
  try { await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]); }
  finally { clearTimeout(timer); }
}

export function createAgentNetAccount(official, readLegacy, changed) {
  let ports, release, socket, opening, renewal, currentRead, directory, watchLegacy;
  let attempt = 0, closed = false;
  const current = () => !closed && ports?.current() && ports.owner === getMobileAuthOwner();
  const guard = () => { if (!current()) throw Error('AGENT_NET_OWNER_CHANGED'); };
  const readDevices = () => {
    guard();
    if (!currentRead) {
      const started = Date.now();
      currentRead = readLegacy().then(result => {
        guard();
        if (!Array.isArray(result?.devices)) throw Error('INVALID_DEVICE_DIRECTORY');
        membership.noteDeviceList(result.devices.map(row => row.deviceId), started);
        return result;
      }).finally(() => { currentRead = undefined; });
    }
    return currentRead;
  };
  const membership = new AgentNetMembership({
    active: () => current() && !!socket,
    readDeviceLinkDeviceIds: async () => (await readDevices()).devices.map(row => row.deviceId),
    apply(rule) {
      if (!current()) return;
      socket?.restrictPeers(rule);
      if (socket && rule.allowed && !rule.allowed.includes(ports.id)) {
        ports.refused = true;
        socket.close(4410);
      }
      if (socket && directory) changed();
    },
  });
  const known = new Set();
  const remember = devices => {
    for (const { certificate } of devices) known.add(certificate.deviceId);
  };
  const legacy = {
    ...official,
    transportCapabilities: () => socket ? ['agent-net-node-v2'] : [],
    transportAttestation: mobileAgentNetTransportProof,
    verifyTransportAttestation(peer, requestId, proof) {
      if (!current()) return false;
      if (!known.has(peer)) return true;
      const certificate = socket?.certificateFor(peer);
      return !!certificate && verifyMobileAgentNetModeProof(certificate, ports.id, requestId, proof);
    },
  };
  async function open(serial) {
    const check = () => {
      guard();
      if (serial !== attempt) throw Error('AGENT_NET_OWNER_CHANGED');
    };
    check();
    if (ports.refused) throw new DeviceLinkRegistrationRemovedError();
    const enrollment = { deviceId: ports.id, deviceName: official.getHello().deviceName, getAccessToken: official.getToken };
    const registered = await hasStoredMobileOfficialAgentNetIdentity();
    check();
    if (!registered) {
      await membership.refresh();
      check();
      if (membership.lists(ports.id) !== true) throw Error('AGENT_NET_DEVICE_REGISTRATION_PENDING');
    } else if (!membership.hasDeviceList()) {
      await waitForDirectory(membership.prime(), 1000);
      check();
      if (membership.lists(ports.id) === false) throw new DeviceLinkRegistrationRemovedError();
    }
    let identity;
    try {
      identity = await ensureMobileAgentNetIdentity(enrollment);
    } catch (error) {
      check();
      if (['DEVICE_REVOKED','DEVICE_REENROLLMENT_REQUIRES_APPROVAL'].includes(error.code)) {
        ports.refused = true;
        throw new DeviceLinkRegistrationRemovedError();
      }
      throw error;
    }
    check();
    const cached = await readMobileAgentNetDirectory(identity).catch(() => null);
    check();
    if (membership.lists(ports.id) === false) throw new DeviceLinkRegistrationRemovedError();
    const initial = cached?.devices ?? [];
    remember(initial);
    const next = await AgentNetSocket.openWithBindings({
      client: identity.api, assertCurrent: check, userId: ports.owner.accountId, verifyUpgradeRefusal: true,
      cachedDirectory: initial.length ? initial : [{ certificate: identity.api.certificate, name: '', online: false, remoteControlEnabled: false, capabilities: [] }],
      directoryExpiresAt: cached?.expiresAt, peerRule: membership.rule(),
      bindings: {
        verifyCertificate: verifyMobileAgentNetCertificate, verifyDelegation: verifyMobileAgentNetDelegation,
        createTransport: async options => NativeTransport.create(await identity.newTransportEngine(check, true), options),
      },
      onDirectory(devices) {
        check();
        remember(devices);
        const previous = directory;
        directory = devices.map(view => deviceRow(view, ports.id));
        void writeMobileAgentNetDirectory(identity, devices).catch(() => {});
        if (socket) {
          membership.noteDirectory(directory);
          if (sameDirectory(previous, directory)) return;
          const available = new Set(directory.filter(row => row.online && row.remoteControlEnabled).map(row => row.deviceId));
          const lost = (previous ?? []).filter(row => row.online && row.remoteControlEnabled && !available.has(row.deviceId)
            && client.connectionFor(row.deviceId) === client);
          changed(lost.map(row => row.deviceId));
        }
      },
      onPeerReplaced(id) {
        if (current() && serial === attempt && client.connectionFor(id) === client) changed([id]);
      },
      onIdentityRefused() {
        if (current() && serial === attempt) ports.refused = true;
        return false;
      },
      onRelayClosed() {
        if (!current() || serial !== attempt) return;
        directory = undefined;
        changed();
      },
    });
    try {
      check();
      if (membership.lists(ports.id) === false || ports.refused) throw new DeviceLinkRegistrationRemovedError();
      next.restrictPeers(membership.rule());
    } catch (error) { next.close(); throw error; }
    socket = next;
    membership.noteDirectory(directory ?? []);
    const schedule = retry => {
      const delay = Math.min(6 * 3600000, Math.max(60000, identity.api.certificate.expiresAt - Date.now() - 86400000));
      renewal = setTimeout(async () => {
        if (!current() || socket !== next) return;
        try {
          const updated = await ensureMobileAgentNetIdentity(enrollment);
          check();
          if (socket !== next) return;
          if (updated !== identity) { identity = updated; await next.replaceClient(updated.api); }
          if (socket === next) schedule(false);
        } catch {
          if (current() && socket === next) schedule(true);
        }
      }, retry ? 60000 : delay);
    };
    schedule(false);
    next.once('close', () => {
      if (socket !== next) return;
      clearTimeout(renewal);
      socket = directory = undefined;
    });
    return next;
  }
  const probeLegacy = peer => !!socket?.knowsPeer(peer) && !socket.supports(peer);
  const client = new RoutedDeviceLinkClient({
    ...official,
    getToken: async () => current() ? 'agent-net-local-native' : null,
    reliablePeerTransport: () => true,
    createWebSocket() {
      const work = opening = open(++attempt);
      return work.finally(() => { if (opening === work) opening = undefined; });
    },
  }, {
    active: current, useLegacyConnection: () => true, options: official,
  }, {
    active: current, options: legacy,
    useForPeer: peer => !known.has(peer),
    probeForPeer: probeLegacy,
    primaryCapability: 'agent-net-node-v2',
    prefersPrimary: payload => payload?.transportAttestation?.enabled === true,
  });
  const needsLegacyProbe = id => client.connectionFor(id) === client && probeLegacy(id);
  return {
    client, needsLegacyProbe,
    knowsPeer: id => known.has(id),
    bind(next) {
      ports = next;
      release = useSharingPorts(ports);
    },
    onStatusChange(listener) {
      let last;
      const online = new Set();
      return client.onScopedConnectionStatus((connection, status) => {
        if (!current() || (connection !== client && connection !== client.legacyConnection())) return;
        if (connection !== client && !watchLegacy) {
          watchLegacy = connection.onPresenceChanged(({ deviceId, online }) => {
            if (current() && online && needsLegacyProbe(deviceId)) changed();
          });
        }
        const lost = status !== 'online' && online.delete(connection);
        if (status === 'online') online.add(connection);
        const next = online.size ? 'online' : status;
        if (next !== last) { last = next; listener(next); }
        else if (next === 'online' && (status === 'online' || lost)) changed([], lost ? connection : undefined);
      });
    },
    async directory(refreshNetwork = true) {
      guard();
      const read = readDevices();
      const refresh = async () => {
        if (opening) await waitForDirectory(opening, 1200);
        else if (refreshNetwork && socket?.relayConnected()) await socket.refreshDirectory();
      };
      const [legacyResult, encrypted] = await Promise.allSettled([read, refresh()]);
      guard();
      const active = socket?.relayConnected() && !ports.refused;
      if (legacyResult.status === 'rejected') {
        const error = legacyResult.reason;
        const status = error.httpStatus;
        if (!active || !directory || (status && status !== 429 && status < 500) || error.message === 'INVALID_DEVICE_DIRECTORY') throw error;
      }
      if (encrypted.status === 'rejected' && active) {
        const error = encrypted.reason;
        if (error.message === 'UNTRUSTED_DIRECTORY' || error.status === 401 || error.status === 403) throw error;
      }
      const result = legacyResult.status === 'fulfilled' ? legacyResult.value : { devices: [] };
      const devices = new Map(result.devices.map(row => [row.deviceId, row]));
      if (active) for (const row of directory ?? []) {
        if (membership.lists(row.deviceId) === false) continue;
        devices.set(row.deviceId, mergeAgentNetDeviceRow(devices.get(row.deviceId), row).device);
      }
      return { ...result, devices: [...devices.values()], legacyUnavailable: legacyResult.status === 'rejected',
        partial: !active || !directory || encrypted.status === 'rejected' || legacyResult.status === 'rejected' };
    },
    resume(routeChanged = false) {
      if (!current()) return;
      if (routeChanged) socket?.replaceRelayConnection();
      else socket?.networkChanged({ resetWebRtcBackoff: false });
      if (!socket && !opening && !ports.refused) client.connectNow('foreground');
    },
    close() {
      closed = true;
      attempt++;
      clearTimeout(renewal);
      watchLegacy?.();
      membership.reset();
      socket?.close();
      if (ports && getMobileAuthOwner() === ports.owner) void clearMobileAgentNetIdentity();
      release?.();
    },
  };
}
