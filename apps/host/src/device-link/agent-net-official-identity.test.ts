import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createPrivateNetwork,
  generateIdentity,
  identityFromSeed,
  issueCertificate,
  publicBytes,
  verifyCertificate,
} from '@cindy/agent-net-relay';
import { createAgentNetNode, type AgentNetNodePorts } from '../../../desktop/src/main/device-link/agentNetNode.js';
import {
  parseRelaySecrets,
  RELAY_CONFIG_DIR,
  type RelaySecrets,
} from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createCredentialStore } from '../credentials/store.mjs';
import {
  createHostOfficialAgentNetIdentityStore,
  legacyHostAgentNetKey,
  officialAgentNetDirectoryCachePath,
  officialAgentNetSecretsPath,
  officialAgentNetSlot,
} from './agent-net-official-identity.js';

const { root, bootstrap } = createPrivateNetwork('Host official parity network', generateIdentity('parity-root'));
const OFFICIAL_BASE = 'https://agent-net.example.test';
const OWNER_A = 'owner-agent-net-a';
const OWNER_B = 'owner-agent-net-b';
const DEVICE_ID = 'a'.repeat(64);
const RETIRED_ID = 'b'.repeat(64);

function createFixtureCodec() {
  return {
    encrypt(value: string): string {
      return Buffer.from(`fixture-agent-net:${value}`, 'utf8').toString('base64');
    },
    decrypt(encoded: string): string {
      const raw = Buffer.from(encoded, 'base64').toString('utf8');
      if (!raw.startsWith('fixture-agent-net:')) throw new Error('Invalid ciphertext');
      return raw.slice('fixture-agent-net:'.length);
    },
  };
}

function buildDesktopRelaySecrets(options: {
  slot: string;
  subject: string;
  deviceId: string;
  seedContext?: string;
  lifetimeMs?: number;
}): { secrets: RelaySecrets; signingKey: string; transportKey: string } {
  const seed = randomBytes(32).toString('base64url');
  const keys = identityFromSeed(options.seedContext ?? options.slot, seed, options.deviceId);
  const certificate = issueCertificate(root, {
    networkId: `account:${options.subject}`,
    subject: options.subject,
    identity: keys,
    role: 'member',
    lifetimeMs: options.lifetimeMs ?? 7 * 24 * 60 * 60_000,
  });
  return {
    signingKey: keys.signingKey,
    transportKey: keys.transportKey,
    secrets: {
      credential: 'agent-net-only',
      seed,
      agentNet: {
        version: 2,
        certificate,
        rootPublicKey: bootstrap.rootPublicKey,
        signingPrivateKey: String(keys.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
        transportPrivateKey: String(keys.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
      },
    },
  };
}

async function createNodeFixture(options: {
  profileDir: string;
  realm?: 'cn' | 'global';
  subject?: () => string;
  deviceId?: () => string;
  retiredDeviceIds?: () => readonly string[];
  writable?: () => boolean;
}) {
  const codec = createFixtureCodec();
  const store = await createCredentialStore({ userDataDir: options.profileDir, codec });
  const realm = options.realm ?? 'cn';
  const subjectFn = options.subject ?? (() => OWNER_A);
  const deviceIdFn = options.deviceId ?? (() => DEVICE_ID);
  let enrollments = 0;

  const identityStore = createHostOfficialAgentNetIdentityStore({
    profileDir: () => options.profileDir,
    realm: () => realm,
    credentials: async () => store,
    retiredDeviceIds: options.retiredDeviceIds ?? (() => []),
    assertWritable: () => {
      if (options.writable && !options.writable()) throw new Error('AGENT_NET_OWNER_CHANGED');
    },
  });

  const ports: AgentNetNodePorts = {
    base: () => OFFICIAL_BASE,
    subject: subjectFn,
    deviceId: deviceIdFn,
    deviceName: () => 'Host Parity Test',
    enabled: () => true,
    current: () => true,
    readSecret: async (key) => store.read(key),
    writeSecret: async (key, value) => { store.write(key, value); },
    identityStore,
    enroll: async (_base, body) => {
      enrollments += 1;
      const request = body as { deviceId: string; signingKey: string; transportKey: string };
      return {
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(root, {
          networkId: `account:${subjectFn()}`,
          subject: subjectFn(),
          identity: request,
          role: 'member',
          lifetimeMs: 7 * 24 * 60 * 60_000,
        }),
      };
    },
    fetch: async () => { throw new Error('NO_NETWORK'); },
    createWebSocket: async () => { throw new Error('NO_WS'); },
    workerFile: () => null,
    coreModule: async () => { throw new Error('NO_CORE'); },
    directoryCacheFile: () => officialAgentNetDirectoryCachePath(options.profileDir, subjectFn(), realm, OFFICIAL_BASE),
    log: { info() {}, warn() {} },
  };

  return {
    codec,
    store,
    identityStore,
    node: createAgentNetNode(ports),
    getEnrollments: () => enrollments,
  };
}

test('Host reuses Desktop official Agent-Net vault file without re-enrolling and aligns directory cache path', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-an-official-reuse-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const fixture = await createNodeFixture({ profileDir, realm: 'cn' });
  const slot = officialAgentNetSlot('cn', OFFICIAL_BASE);
  const officialFile = officialAgentNetSecretsPath(profileDir, OWNER_A, 'cn', OFFICIAL_BASE);
  assert.equal(officialFile, ownerScopedPath(profileDir, OWNER_A, RELAY_CONFIG_DIR, 'secrets', `${slot}.enc`));
  assert.equal(
    officialAgentNetDirectoryCachePath(profileDir, OWNER_A, 'cn', OFFICIAL_BASE),
    ownerScopedPath(profileDir, OWNER_A, RELAY_CONFIG_DIR, 'agent-net', slot, 'directory.json'),
  );

  const built = buildDesktopRelaySecrets({ slot, subject: OWNER_A, deviceId: DEVICE_ID });
  fs.mkdirSync(path.dirname(officialFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(officialFile, fixture.codec.encrypt(JSON.stringify(built.secrets)), { mode: 0o600 });

  const member = await fixture.node.member();
  assert.equal(fixture.getEnrollments(), 0);
  assert.equal(member.certificate.deviceId, DEVICE_ID);
  assert.equal(member.certificate.signature, built.secrets.agentNet!.certificate.signature);
  assert.equal(member.identity.signingKey, built.signingKey);
  assert.equal(member.identity.transportKey, built.transportKey);

  const exported = await fixture.node.exportEnrolledIdentity(false);
  assert.ok(exported);
  assert.equal(exported.certificate.signature, built.secrets.agentNet!.certificate.signature);
  assert.equal(exported.signingPrivateKey, built.secrets.agentNet!.signingPrivateKey);
  assert.equal(exported.transportPrivateKey, built.secrets.agentNet!.transportPrivateKey);
});

test('corrupt Desktop official Agent-Net file fails closed without overwriting or falling back to legacy Host identity', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-an-official-corrupt-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const fixture = await createNodeFixture({ profileDir, realm: 'cn' });
  const officialFile = officialAgentNetSecretsPath(profileDir, OWNER_A, 'cn', OFFICIAL_BASE);
  fs.mkdirSync(path.dirname(officialFile), { recursive: true, mode: 0o700 });
  const corruptedCiphertext = Buffer.from('corrupt-bytes-not-fixture', 'utf8').toString('base64');
  fs.writeFileSync(officialFile, corruptedCiphertext, { mode: 0o600 });

  const legacyKey = legacyHostAgentNetKey(OFFICIAL_BASE, OWNER_A);
  const legacySeed = randomBytes(32).toString('base64url');
  const legacyKeys = identityFromSeed(legacyKey, legacySeed, DEVICE_ID);
  fixture.store.write(legacyKey, JSON.stringify({
    version: 1,
    seed: legacySeed,
    agentNet: {
      certificate: issueCertificate(root, {
        networkId: `account:${OWNER_A}`,
        subject: OWNER_A,
        identity: legacyKeys,
        role: 'member',
      }),
      rootPublicKey: bootstrap.rootPublicKey,
      signingPrivateKey: String(legacyKeys.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
      transportPrivateKey: String(legacyKeys.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    },
  }));

  await assert.rejects(() => fixture.node.member(), /AGENT_NET_IDENTITY_UNREADABLE/);
  assert.equal(fixture.getEnrollments(), 0);
  assert.equal(fs.readFileSync(officialFile, 'utf8'), corruptedCiphertext);

  const malformedOfficial = fixture.codec.encrypt(JSON.stringify({
    credential: 'agent-net-only',
    seed: 'valid-seed-value',
    agentNet: { version: 2 },
  }));
  fs.writeFileSync(officialFile, malformedOfficial, { mode: 0o600 });
  await assert.rejects(() => fixture.node.member(), /AGENT_NET_IDENTITY_UNREADABLE/);
  assert.equal(fixture.getEnrollments(), 0);
  assert.equal(fs.readFileSync(officialFile, 'utf8'), malformedOfficial);
});

test('Host falls back read-only to legacy safe-storage identity when official Desktop file is absent and preserves legacy file', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-an-legacy-fallback-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const fixture = await createNodeFixture({ profileDir, realm: 'cn' });
  const officialFile = officialAgentNetSecretsPath(profileDir, OWNER_A, 'cn', OFFICIAL_BASE);
  assert.equal(fs.existsSync(officialFile), false);

  const legacyKey = legacyHostAgentNetKey(OFFICIAL_BASE, OWNER_A);
  const legacyFile = path.join(profileDir, 'safe-storage', `${legacyKey}.enc`);
  const legacySeed = randomBytes(32).toString('base64url');
  const legacyKeys = identityFromSeed(legacyKey, legacySeed, DEVICE_ID);
  const legacyCert = issueCertificate(root, {
    networkId: `account:${OWNER_A}`,
    subject: OWNER_A,
    identity: legacyKeys,
    role: 'member',
  });
  fixture.store.write(legacyKey, JSON.stringify({
    version: 1,
    seed: legacySeed,
    agentNet: {
      certificate: legacyCert,
      rootPublicKey: bootstrap.rootPublicKey,
      signingPrivateKey: String(legacyKeys.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
      transportPrivateKey: String(legacyKeys.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    },
  }));
  assert.equal(fs.existsSync(legacyFile), true);

  const member = await fixture.node.member();
  assert.equal(fixture.getEnrollments(), 0);
  assert.equal(member.certificate.signature, legacyCert.signature);
  assert.equal(member.identity.signingKey, legacyKeys.signingKey);
  assert.equal(fs.existsSync(legacyFile), true);
  assert.equal(fs.existsSync(officialFile), false);
});

test('when Desktop official file is absent and legacy Host enrollment belongs to an older host deviceId, Host preserves legacy file and enrolls official vault for adopted deviceId', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-an-legacy-mismatch-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const fixture = await createNodeFixture({ profileDir, realm: 'cn' });
  const officialFile = officialAgentNetSecretsPath(profileDir, OWNER_A, 'cn', OFFICIAL_BASE);
  const legacyKey = legacyHostAgentNetKey(OFFICIAL_BASE, OWNER_A);
  const legacyFile = path.join(profileDir, 'safe-storage', `${legacyKey}.enc`);
  const oldHostDeviceId = 'old-host-device-uuid-1234';
  const legacySeed = randomBytes(32).toString('base64url');
  const legacyKeys = identityFromSeed(legacyKey, legacySeed, oldHostDeviceId);
  fixture.store.write(legacyKey, JSON.stringify({
    version: 1,
    seed: legacySeed,
    agentNet: {
      certificate: issueCertificate(root, {
        networkId: `account:${OWNER_A}`,
        subject: OWNER_A,
        identity: legacyKeys,
        role: 'member',
      }),
      rootPublicKey: bootstrap.rootPublicKey,
      signingPrivateKey: String(legacyKeys.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
      transportPrivateKey: String(legacyKeys.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    },
  }));
  const legacyBefore = fs.readFileSync(legacyFile, 'utf8');

  const member = await fixture.node.member();
  assert.equal(fixture.getEnrollments(), 1);
  assert.equal(member.certificate.deviceId, DEVICE_ID);
  assert.equal(fs.existsSync(officialFile), true);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyBefore);

  const parsed = parseRelaySecrets(fixture.codec.decrypt(fs.readFileSync(officialFile, 'utf8')));
  assert.ok(parsed?.agentNet);
  assert.equal(parsed.agentNet.version, 2);
  assert.equal(parsed.agentNet.certificate.deviceId, DEVICE_ID);
  assert.equal(parsed.agentNet.certificate.signature, member.certificate.signature);
});

test('Host creates official Desktop RelaySecrets v2 format when neither file exists so Desktop accepts it on rollback', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-an-official-create-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const fixture = await createNodeFixture({ profileDir, realm: 'global' });
  const slot = officialAgentNetSlot('global', OFFICIAL_BASE);
  const officialFile = officialAgentNetSecretsPath(profileDir, OWNER_A, 'global', OFFICIAL_BASE);
  assert.equal(fs.existsSync(officialFile), false);

  const member = await fixture.node.member();
  assert.equal(fixture.getEnrollments(), 1);
  assert.equal(fs.existsSync(officialFile), true);

  const decrypted = fixture.codec.decrypt(fs.readFileSync(officialFile, 'utf8'));
  const parsed = parseRelaySecrets(decrypted);
  assert.ok(parsed, 'Desktop parseRelaySecrets must accept Host-written official vault');
  assert.equal(parsed.credential, 'agent-net-only');
  assert.ok(parsed.agentNet);
  assert.equal(parsed.agentNet.version, 2);

  const signingPrivateKey = createPrivateKey(parsed.agentNet.signingPrivateKey);
  const transportPrivateKey = createPrivateKey(parsed.agentNet.transportPrivateKey);
  const cert = parsed.agentNet.certificate;
  assert.equal(signingPrivateKey.asymmetricKeyType, 'ed25519');
  assert.equal(transportPrivateKey.asymmetricKeyType, 'x25519');
  assert.equal(verifyCertificate(parsed.agentNet.rootPublicKey, cert, cert.issuedAt), true);
  assert.equal(cert.networkId.startsWith('account:'), true);
  assert.equal(cert.subject, OWNER_A);
  assert.equal(cert.deviceId, DEVICE_ID);
  assert.equal(cert.signingKey, publicBytes(signingPrivateKey));
  assert.equal(cert.transportKey, publicBytes(transportPrivateKey));
  assert.equal(cert.signature, member.certificate.signature);

  const expectedKeys = identityFromSeed(slot, parsed.seed, DEVICE_ID);
  assert.equal(cert.signingKey, expectedKeys.signingKey);
  assert.equal(cert.transportKey, expectedKeys.transportKey);
});

test('Agent-Net official identity isolates accounts, respects retiredDeviceIds, and refuses writes when held', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-an-official-guards-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  let writable = false;
  const heldFixture = await createNodeFixture({ profileDir, realm: 'cn', writable: () => writable });
  const officialFileA = officialAgentNetSecretsPath(profileDir, OWNER_A, 'cn', OFFICIAL_BASE);
  await assert.rejects(() => heldFixture.node.member(), /AGENT_NET_OWNER_CHANGED/);
  assert.equal(fs.existsSync(officialFileA), false);

  writable = true;
  let currentSubject = OWNER_A;
  const multiOwner = await createNodeFixture({
    profileDir,
    realm: 'cn',
    subject: () => currentSubject,
    retiredDeviceIds: () => [RETIRED_ID],
  });
  const slot = officialAgentNetSlot('cn', OFFICIAL_BASE);
  const retiredBuilt = buildDesktopRelaySecrets({ slot, subject: OWNER_A, deviceId: RETIRED_ID });
  fs.mkdirSync(path.dirname(officialFileA), { recursive: true, mode: 0o700 });
  fs.writeFileSync(officialFileA, multiOwner.codec.encrypt(JSON.stringify(retiredBuilt.secrets)), { mode: 0o600 });

  const memberA = await multiOwner.node.member();
  assert.equal(multiOwner.getEnrollments(), 1);
  assert.equal(memberA.certificate.deviceId, DEVICE_ID);
  const replacementKeys = identityFromSeed(`${slot}/replacement/${DEVICE_ID}`, retiredBuilt.secrets.seed, DEVICE_ID);
  assert.equal(memberA.identity.signingKey, replacementKeys.signingKey);

  currentSubject = OWNER_B;
  const officialFileB = officialAgentNetSecretsPath(profileDir, OWNER_B, 'cn', OFFICIAL_BASE);
  assert.notEqual(officialFileA, officialFileB);
  const memberB = await multiOwner.node.member();
  assert.equal(memberB.certificate.subject, OWNER_B);
  assert.equal(memberB.certificate.deviceId, DEVICE_ID);
  assert.equal(fs.existsSync(officialFileB), true);
  assert.notEqual(memberB.identity.signingKey, memberA.identity.signingKey);
});
