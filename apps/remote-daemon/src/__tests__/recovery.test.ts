import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createRecoveryStore, forgetGrant, grantPath, readGrantedSettings } from '../credentials/recovery.js';

it('binds encrypted recovery to one grant, current device permissions and the cloud session', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-grant-'));
  const root = path.join(profile, 'service');
  const grant = { id: randomUUID(), scope: 'a'.repeat(64), installDir: profile, serviceName: 'cindy' };
  const settings = path.join(profile, 'device-link-settings.json');
  const session = path.join(profile, 'app-session.json');
  const key = randomBytes(32);
  const store = () => createRecoveryStore(root, grant, async () => key);
  try {
    fs.mkdirSync(path.dirname(grantPath(root)), { recursive: true });
    fs.writeFileSync(grantPath(root), JSON.stringify(grant));
    fs.writeFileSync(session, JSON.stringify({ activeMode: 'cloud' }));
    const config = { mode: 'self-hosted-relay' as const, credential: 'private-test-credential',
      baseUrl: 'https://relay.invalid', wsUrl: 'wss://relay.invalid/api/device-link/ws',
      relayId: 'test', deviceName: 'host', deviceId: 'host', ownerPublicKey: 'test' };
    await expect(store().write(config)).rejects.toThrow('REVOKED');
    const allowed = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
    fs.writeFileSync(settings, JSON.stringify(allowed));
    await store().write(config);
    const file = path.join(root, 'state', 'recovery-' + grant.id);
    expect(fs.readFileSync(file).includes(config.credential)).toBe(false);
    expect(await store().read()).toEqual(config);
    fs.writeFileSync(settings, JSON.stringify({ ...allowed, revokedControllers: ['old-phone'] }));
    expect(readGrantedSettings(root, grant)?.revokedControllers).toEqual(['old-phone']);
    fs.writeFileSync(settings, JSON.stringify({ ...allowed, remoteDesktopEnabled: false }));
    expect(await store().read()).toBeNull();
    fs.writeFileSync(settings, JSON.stringify(allowed));
    fs.writeFileSync(session, JSON.stringify({ activeMode: 'signed-out' }));
    expect(await store().read()).toBeNull();
    fs.writeFileSync(session, JSON.stringify({ activeMode: 'cloud' }));
    fs.appendFileSync(file, 'tampered');
    await expect(store().read()).rejects.toThrow();
    forgetGrant(root, grant);
    expect(fs.existsSync(file)).toBe(false);
    await expect(store().write(config)).rejects.toThrow('REVOKED');
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
