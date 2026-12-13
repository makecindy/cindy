import { beforeEach, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => new Map<string, string>());

vi.mock('node:fs', () => ({
  default: {
    readFileSync: (file: string) => {
      const content = files.get(file);
      if (content === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return content;
    },
    writeFileSync: (file: string, content: string) => { files.set(file, content); },
    renameSync: (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); },
    mkdirSync: vi.fn(),
    rmSync: (file: string) => { files.delete(file); },
  },
}));
vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'account-a',
  getActiveAppSession: () => ({ dataOwnerId: 'account-a' }),
  ownerScopedUserDataPath: (...parts: string[]) => parts.join('/'),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../plugin-oauth/identityStore.js', () => ({ oauthSecureStorageAvailable: () => true }));
vi.mock('../selfHostedRelayRouting.js', () => ({ setSelfHostedRelaySource: vi.fn() }));

import { invalidateRelayConfigCache, readRelayConfig, writeRelayConfig, type RelayDeployment } from '../selfHostedRelayConfig';

const CONFIG = 'device-link-relay/config.json';
const KEY = 'A'.repeat(43);

function deployment(index: number): RelayDeployment {
  return {
    sshHostId: `server-${index}`, address: `203.0.113.${index}`, baseUrl: `https://203.0.113.${index}`,
    relayId: `0000000${index}-0000-4000-8000-000000000000`, name: `Relay ${index}`, ownerPublicKey: KEY,
    relayVersion: '0.3.1', deployedAt: '2026-10-29T00:00:00.000Z', complete: true,
  };
}

const host = { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null };

beforeEach(() => {
  files.clear();
  invalidateRelayConfigCache();
});

it('reads a legacy single deployment and writes the list with a legacy copy older versions can read', () => {
  files.set(CONFIG, JSON.stringify({ version: 2, active: null, host, deployment: deployment(1) }));
  expect(readRelayConfig().deployments).toEqual([deployment(1)]);

  const second = deployment(2);
  writeRelayConfig({
    version: 2,
    host,
    active: { relayId: second.relayId, name: second.name, baseUrl: second.baseUrl, role: 'owner', origin: 'server', deviceId: 'device', ownerPublicKey: KEY },
    deployments: [deployment(1), second, { ...deployment(3), sshHostId: 'server-1' }],
  });
  const written = JSON.parse(files.get(CONFIG)!);
  expect(written.deployment).toEqual(second);
  invalidateRelayConfigCache();
  expect(readRelayConfig().deployments).toEqual([deployment(1), second]);
});

it('persists multiple Docker deployments with empty sshHostId and deduplicates by baseUrl', () => {
  const docker1: RelayDeployment = {
    ...deployment(4),
    sshHostId: '',
    kind: 'docker',
    address: 'relay-a.example.com',
    baseUrl: 'https://relay-a.example.com',
  };
  const docker2: RelayDeployment = {
    ...deployment(5),
    sshHostId: '',
    kind: 'docker',
    address: 'relay-b.example.com',
    baseUrl: 'https://relay-b.example.com',
  };
  const dupDocker1: RelayDeployment = {
    ...deployment(6),
    sshHostId: '',
    kind: 'docker',
    address: 'relay-a.example.com',
    baseUrl: 'https://relay-a.example.com',
  };
  writeRelayConfig({ version: 2, host, active: null, deployments: [deployment(1), docker1, docker2, dupDocker1] });
  invalidateRelayConfigCache();
  expect(readRelayConfig().deployments).toEqual([deployment(1), docker1, docker2]);
});
