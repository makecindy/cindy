import { classifyMobileHomeNoDevice, deviceDisplayName, toDeviceListItems, withTransientRemoteRetry } from './protocol.generated';
import { deviceLocalizer, managementText } from './homeManagement';
import { openControllerLink } from './controllerLink';

function deviceNames(devices, locale) {
  const names = devices.map(device => '“' + device.name + '”');
  try {
    return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

export class HomeAccess {
  constructor() {
    this.computers = new Map();
    this.revoked = new Map();
    this.pendingDisabled = new Set();
  }

  replace(items, removed, suppressed) {
    const next = new Map();
    for (const { device } of items) {
      const { deviceId, name, online, remoteControlEnabled, lastSeenAt } = device;
      const snapshot = { deviceId, name, online, remoteControlEnabled, lastSeenAt };
      if (removed.has(deviceId) || (suppressed?.has(deviceId) && !this.revoked.has(deviceId))) {
        const previous = this.computers.get(deviceId);
        if (previous) snapshot.remoteControlEnabled = previous.remoteControlEnabled;
        else if (this.pendingDisabled.has(deviceId)) snapshot.remoteControlEnabled = false;
        else if (!this.revoked.has(deviceId)) continue;
      }
      next.set(deviceId, snapshot);
    }
    this.computers = next;
    for (const id of this.pendingDisabled) {
      if (next.has(id) || !suppressed?.has(id)) this.pendingDisabled.delete(id);
    }
    for (const id of this.revoked.keys()) if (!next.has(id)) this.revoked.delete(id);
  }

  deny(id, code) {
    const device = this.computers.get(id);
    this.pendingDisabled.delete(id);
    if (code === 'ACCESS_REVOKED') this.revoked.set(id, {});
    else {
      this.revoked.delete(id);
      if (code !== 'REMOTE_DISABLED') this.computers.delete(id);
      else if (device) device.remoteControlEnabled = false;
      else this.pendingDisabled.add(id);
    }
  }

  presence(snapshot) {
    const device = this.computers.get(snapshot.deviceId);
    if (!device) return false;
    const online = snapshot.online === true;
    const enabled = device.remoteControlEnabled && !(online && snapshot.remoteControlEnabled === false);
    if (device.online === online && device.remoteControlEnabled === enabled) return false;
    if (device.online && !online) device.lastSeenAt = new Date().toISOString();
    device.online = online;
    device.remoteControlEnabled = enabled;
    return true;
  }

  guide(locale = 'zh-CN') {
    const devices = [...this.computers.values()];
    const items = toDeviceListItems(devices, Date.now(), this.revoked, deviceLocalizer(locale));
    const unnamed = managementText(locale, 'unnamed');
    const context = classifyMobileHomeNoDevice(items.map(({ device, state, statusDetail }) => ({
      deviceId: device.deviceId, state, statusDetail,
      name: deviceDisplayName(device.deviceId, device.name, unnamed, devices),
    })));
    const reason = context.reason;
    const text = (key, values) => managementText(locale, 'remoteGuide.' + key, values);
    return {
      ...context, title: text(reason + '.title'), copy: text(reason + '.copy', { names: deviceNames(context.devices, locale) }),
      section: text('section' + reason[0].toUpperCase() + reason.slice(1)),
    };
  }

  async retry(app, targets, active) {
    const client = app.client;
    const current = () => active() && app.homeAccess === this && app.client === client && app.directoryReady && app.state.relay === 'online';
    const closeUnused = id => {
      if (current() && !app.home.peers.has(id) && client.isLinkReady?.(id)) client.closeLink(id, 'user');
    };
    const verified = new Map();
    const attempts = targets.map(deviceId => {
      const denial = this.revoked.get(deviceId);
      const valid = () => current() && denial && this.revoked.get(deviceId) === denial;
      return app.home.pool.run(async () => {
        if (!valid()) return;
        let accepted;
        try {
          await withTransientRemoteRetry(async () => {
            if (!valid()) return;
            if (!accepted || !client.isLinkReady?.(deviceId)) accepted = await openControllerLink(client, deviceId);
            await app.requestHost(client, deviceId, 'local-db:sessions:list', [1, 'active', { includePinned: true, fresh: true }], () => {
              if (!valid()) throw new Error('Stale access check');
            });
          }, { maxAttempts: 3, shouldRetry: valid });
          if (!valid()) return;
          verified.set(deviceId, accepted);
          this.revoked.delete(deviceId);
          app.suppressedPeers?.delete(deviceId);
        } catch (error) {
          if (!valid()) return;
          if (error.code === 'REMOTE_DISABLED') {
            this.deny(deviceId, error.code);
            app.suppressedPeers?.add(deviceId);
          } else if (error.code !== 'ACCESS_REVOKED') throw error;
        } finally {
          if (accepted && !verified.has(deviceId)) closeUnused(deviceId);
        }
      }, 'foreground');
    });
    const results = await Promise.allSettled(attempts);
    try {
      if (!current() || await app.devices(false) === false || !current()) return;
      const failure = results.find(result => result.status === 'rejected');
      if (failure && !verified.size && app.state.homeGuide?.reason === 'accessRevoked') throw failure.reason;
      await app.home.sync(false, false, verified);
    } finally {
      for (const deviceId of verified.keys()) closeUnused(deviceId);
    }
  }
}
