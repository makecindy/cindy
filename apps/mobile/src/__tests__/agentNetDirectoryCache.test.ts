import { beforeEach, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/agent-net-protocol';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '../../../../packages/agent-net-relay/src/index.js';

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => stored.get(key) ?? null,
  setItem: async (key: string, value: string) => { stored.set(key, value); },
} }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => ({ accountKey: 'account-key', accountId: 'account' }) }));

const local = generateIdentity('phone'), computers = [generateIdentity('computer-a'), generateIdentity('computer-b')];
const { root, bootstrap } = createPrivateNetwork('Roster cache', local);
const devices: DeviceView[] = computers.map(identity => ({
  certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member' }),
  name: identity.deviceId, online: true, remoteControlEnabled: true, capabilities: [],
}));
const identityWith = (seed: string) => ({
  seed, signer: { assertCurrent() {} },
  api: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local },
}) as never;
const SEED = Buffer.alloc(32, 7).toString('base64url');

async function started() {
  const { ed25519 } = await import('@noble/curves/ed25519');
  const verify = vi.spyOn(ed25519, 'verify');
  const cache = await import('@/device-link/agentNetDirectoryCache');
  const protocol = await import('@/device-link/agentNetProtocol');
  return { cache, protocol, verify };
}

beforeEach(() => { stored.clear(); vi.restoreAllMocks(); });

it('reads an intact roster back without verifying its certificates again', async () => {
  // reset-modules: 「验过的签名」只记在进程内存里；写入发生在上一次运行
  vi.resetModules();
  const writer = await started();
  await writer.cache.writeMobileAgentNetDirectory(identityWith(SEED), devices);
  expect(writer.verify).toHaveBeenCalledTimes(devices.length);

  // reset-modules: 被测行为就是 App 重启后的第一次读取，此时「验过的签名」为空
  vi.resetModules();
  const { cache, protocol, verify } = await started();
  const read = await cache.readMobileAgentNetDirectory(identityWith(SEED));
  expect(read?.devices).toEqual(devices);
  for (const view of devices) expect(protocol.verifyMobileAgentNetCertificate(bootstrap.rootPublicKey, view.certificate, view.certificate.issuedAt)).toBe(true);
  expect(verify).not.toHaveBeenCalled();
});

it.each([
  ['a changed certificate', (raw: string) => raw.replace(devices[0].certificate.transportKey, computers[1].transportKey)],
  ['a record written with another key', (raw: string) => raw],
] as const)('reads nothing from %s and does not take its certificates for verified', async (name, change) => {
  // reset-modules: 「验过的签名」只记在进程内存里；写入发生在上一次运行
  vi.resetModules();
  const writer = await started();
  await writer.cache.writeMobileAgentNetDirectory(identityWith(name === 'a record written with another key' ? Buffer.alloc(32, 9).toString('base64url') : SEED), devices);
  const [slot, raw] = [...stored.entries()][0];
  stored.set(slot, change(raw));

  // reset-modules: 被测行为就是 App 重启后的第一次读取，此时「验过的签名」为空
  vi.resetModules();
  const { cache, protocol, verify } = await started();
  expect(await cache.readMobileAgentNetDirectory(identityWith(SEED))).toBeNull();
  expect(verify).not.toHaveBeenCalled();
  const first = (JSON.parse(stored.get(slot)!) as { devices: DeviceView[] }).devices[0].certificate;
  expect(protocol.verifyMobileAgentNetCertificate(bootstrap.rootPublicKey, first, first.issuedAt)).toBe(name !== 'a changed certificate');
  expect(verify).toHaveBeenCalledOnce();
});
