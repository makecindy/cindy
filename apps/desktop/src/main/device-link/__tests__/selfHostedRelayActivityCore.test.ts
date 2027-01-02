import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { readSelfHostedRelayActivity } from '../selfHostedRelayActivityCore.js';

let profileDir: string;

const VALID_ACTIVE = {
  relayId: '11111111-1111-4111-8111-111111111111',
  name: 'Office Relay',
  baseUrl: 'https://relay.example.com',
  role: 'member',
  origin: 'join',
  deviceId: 'device-1',
  ownerPublicKey: 'pk-1',
};

function writeRelayFile(ownerSegment: string | null, file: string, content: string): string {
  const dir = ownerSegment
    ? path.join(profileDir, 'owners', ownerSegment, 'device-link-relay')
    : path.join(profileDir, 'device-link-relay');
  mkdirSync(dir, { recursive: true });
  const full = path.join(dir, file);
  writeFileSync(full, content);
  return full;
}

beforeEach(() => {
  profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-self-hosted-relay-activity-'));
});

afterEach(() => {
  rmSync(profileDir, { recursive: true, force: true });
});

it('returns none when no relay config exists or when switched back to the official relay', () => {
  expect(readSelfHostedRelayActivity(profileDir)).toBe('none');
  writeRelayFile('owner-a', 'config.json', JSON.stringify({
    version: 2,
    active: null,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  }));
  writeRelayFile('owner-a', 'host-handover.json', JSON.stringify({ version: 1, phase: 'returned' }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('none');
});

it('returns active when an owner config has an active self-hosted relay or host enabled', () => {
  writeRelayFile('owner-a', 'config.json', JSON.stringify({
    version: 2,
    active: VALID_ACTIVE,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('active');

  rmSync(path.join(profileDir, 'owners'), { recursive: true, force: true });
  writeRelayFile('owner-b', 'config.json', JSON.stringify({
    version: 2,
    active: null,
    host: { enabled: true, port: 47820, listenAll: false, externalUrl: null, relayId: VALID_ACTIVE.relayId },
    deployments: [],
  }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('active');
});

it.each(['stopping', 'released', 'host-running'] as const)('returns active when host-handover.json is still in phase %s', phase => {
  writeRelayFile('owner-a', 'host-handover.json', JSON.stringify({ version: 1, phase }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('active');
});

it('returns unknown when relay config or handover file is corrupted, wrong version, or symlinked', () => {
  writeRelayFile('owner-a', 'config.json', '{not-json');
  expect(readSelfHostedRelayActivity(profileDir)).toBe('unknown');

  writeRelayFile('owner-a', 'config.json', JSON.stringify({ version: 1, active: null, host: { enabled: false } }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('unknown');

  writeRelayFile('owner-a', 'config.json', JSON.stringify({ version: 2, active: null, host: { enabled: false } }));
  writeRelayFile('owner-a', 'host-handover.json', JSON.stringify({ version: 1, phase: 'unexpected' }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('unknown');

  writeRelayFile('owner-a', 'host-handover.json', JSON.stringify({ version: 2, phase: 'returned' }));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('unknown');

  rmSync(path.join(profileDir, 'owners'), { recursive: true, force: true });
  const target = path.join(profileDir, 'target.json');
  writeFileSync(target, JSON.stringify({ version: 2, active: null, host: { enabled: false } }));
  const relayDir = path.join(profileDir, 'owners', 'owner-c', 'device-link-relay');
  mkdirSync(relayDir, { recursive: true });
  symlinkSync(target, path.join(relayDir, 'config.json'));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('unknown');

  rmSync(path.join(profileDir, 'owners'), { recursive: true, force: true });
  const externalOwner = path.join(profileDir, 'external-owner');
  mkdirSync(externalOwner, { recursive: true });
  mkdirSync(path.join(profileDir, 'owners'), { recursive: true });
  symlinkSync(externalOwner, path.join(profileDir, 'owners', 'linked-owner'));
  expect(readSelfHostedRelayActivity(profileDir)).toBe('unknown');
});
