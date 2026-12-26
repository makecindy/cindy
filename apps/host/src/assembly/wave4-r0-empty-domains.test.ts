import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import * as contracts from '../../../../packages/maker-shared/src/hostIpcDomains/index.js';
import * as domains from './domains/index.js';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { wireAccountsCompanions } from './wiring/accounts-companions.js';
import { wireCatalogsCredentials } from './wiring/catalogs-credentials.js';
import { wireDevicesOrca } from './wiring/devices-orca.js';
import { wireImConnections } from './wiring/im-connections.js';
import { wirePluginOperations } from './wiring/plugin-operations.js';
import { wireSessionRecords } from './wiring/session-records.js';
import { wireWave4AccountSafety } from './wiring/wave4-account-safety.js';
import { wireWave4BotRecords } from './wiring/wave4-bot-records.js';
import { wireWave4CloudWindows } from './wiring/wave4-cloud-windows.js';
import { wireWave4Credentials } from './wiring/wave4-credentials.js';
import { wireWave4DeviceOps } from './wiring/wave4-device-ops.js';
import { wireWave4DeviceTraffic } from './wiring/wave4-device-traffic.js';
import { wireWave4GroupRooms } from './wiring/wave4-group-rooms.js';
import { wireWave4ImPairing } from './wiring/wave4-im-pairing.js';
import { wireWave4ImRegional } from './wiring/wave4-im-regional.js';
import { wireWave4ImSettings } from './wiring/wave4-im-settings.js';
import { wireWave4Maintenance } from './wiring/wave4-maintenance.js';
import { wireWave4Market } from './wiring/wave4-market.js';
import { wireWave4Media } from './wiring/wave4-media.js';
import { wireWave4ModelProviders } from './wiring/wave4-model-providers.js';
import { wireWave4PluginInteraction } from './wiring/wave4-plugin-interaction.js';
import { wireWave4PluginLifecycle } from './wiring/wave4-plugin-lifecycle.js';
import { wireWave4SessionRecords } from './wiring/wave4-session-records.js';
import { wireWave4SessionTools } from './wiring/wave4-session-tools.js';
import { wireWave4Ssh } from './wiring/wave4-ssh.js';
import { wireWave4WorkerLifecycle } from './wiring/wave4-worker-lifecycle.js';

const slots = {
  accountsCompanions: wireAccountsCompanions, catalogsCredentials: wireCatalogsCredentials,
  devicesOrca: wireDevicesOrca, imConnections: wireImConnections,
  pluginOperations: wirePluginOperations, sessionRecords: wireSessionRecords,
  wave4AccountSafety: wireWave4AccountSafety,
  wave4BotRecords: wireWave4BotRecords,
  wave4CloudWindows: wireWave4CloudWindows,
  wave4Credentials: wireWave4Credentials,
  wave4DeviceOps: wireWave4DeviceOps,
  wave4DeviceTraffic: wireWave4DeviceTraffic,
  wave4GroupRooms: wireWave4GroupRooms,
  wave4ImPairing: wireWave4ImPairing,
  wave4ImRegional: wireWave4ImRegional,
  wave4ImSettings: wireWave4ImSettings,
  wave4Maintenance: wireWave4Maintenance,
  wave4Market: wireWave4Market,
  wave4Media: wireWave4Media,
  wave4ModelProviders: wireWave4ModelProviders,
  wave4PluginInteraction: wireWave4PluginInteraction,
  wave4PluginLifecycle: wireWave4PluginLifecycle,
  wave4SessionRecords: wireWave4SessionRecords,
  wave4SessionTools: wireWave4SessionTools,
  wave4Ssh: wireWave4Ssh,
  wave4WorkerLifecycle: wireWave4WorkerLifecycle,
};

type Ports = Parameters<typeof hostAssemblySources>[0];
const parentSnapshot = process.env.CINDY_TEST_WAVE4_PARENT_SNAPSHOT ?? process.env.CINDY_TEST_PARENT_ASSEMBLY_SNAPSHOT;

test('M0-a and Wave 4 slots without contracts supply no handlers, sources or service reads', () => {
  const names = Object.keys(slots) as (keyof typeof slots)[];
  const wave4 = names.filter(name => name.startsWith('wave4'));
  assert.equal(wave4.length, 20);
  for (const index of [contracts, domains]) {
    assert.deepEqual(Object.keys(index).filter(key => key.startsWith('wave4')).sort(), wave4);
  }
  const unreadable = new Proxy({}, {
    get(_target, key) { assert.fail(`Empty slot read service ${String(key)}`); },
  }) as Ports;
  for (const name of names) {
    const families: Readonly<Record<string, readonly HostIpcEntry[]>> = contracts[name];
    const handlers: readonly { family: string }[] = domains[name];
    assert.deepEqual(handlers.map(handler => handler.family).sort(), Object.keys(families).sort(), name);
    if (handlers.length) {
      for (const handler of handlers) assert.ok(families[handler.family].length, name);
      continue;
    }
    assert.deepEqual(Reflect.ownKeys(families), [], name);
    assert.deepEqual(Reflect.ownKeys(slots[name](unreadable)), [], name);
  }
});

function snapshotFiles() {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const files: Record<string, string> = {};
  const record = (file: string) => {
    files[file] = createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex');
  };
  for (const dir of ['packages/maker-shared/src/__tests__/fingerprints', 'apps/host/src/assembly/expectations', 'docs/host/debt-shards']) {
    const entries = readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true });
    const paths = entries.filter(entry => entry.isFile()).map(entry =>
      path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
    for (const file of paths.sort()) record(file);
  }
  record('docs/host/channel-coverage.md');
  record('docs/host/channel-debt-baseline.json');
  return files;
}

test('public channels and families stay ordered and match the parent assembly and shard snapshot', () => {
  const entries = HOST_IPC_ENTRIES;
  const families = Object.keys(HOST_IPC_FAMILIES);
  const manifest = HOST_FAMILY_ASSEMBLY;
  const expectedEntries = Object.values(contracts).flatMap(domain =>
    (Object.values(domain) as (readonly HostIpcEntry[])[]).flat());
  const expectedManifest = Object.values(domains).flat();
  assert.deepEqual(entries, expectedEntries.sort((a, b) => a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0));
  assert.deepEqual(manifest, expectedManifest.sort((a, b) => a.family < b.family ? -1 : a.family > b.family ? 1 : 0));
  const channels = entries.map(entry => entry.channel);
  const assembled = manifest.map(entry => entry.family);
  for (const keys of [channels, families, assembled]) assert.deepEqual(keys, [...new Set(keys)].sort());
  if (!parentSnapshot) return;

  const reads: PropertyKey[] = [];
  const ports = new Proxy({
    generatedImages: {}, interactionBroker: {}, inputQueue: {}, runtime: {},
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, taskWriteAdmission: {},
    profileHolds: {}, ownerBoundary: {}, hostLog: { warn() {} },
  }, {
    get(target, key, receiver) {
      reads.push(key);
      return Reflect.get(target, key, receiver);
    },
  }) as unknown as Ports;
  const sourceKeys = Object.keys(hostAssemblySources(ports));
  const parent = readFileSync(parentSnapshot, 'utf8');
  const extended = process.env.CINDY_TEST_WAVE4_PARENT_SNAPSHOT || 'files' in JSON.parse(parent);
  const projection = extended
    ? { entries, families, manifest, sourceKeys, reads, files: snapshotFiles() }
    : { entries, manifest, sourceKeys, reads };
  const encoded = JSON.stringify(projection, (_key, value) => typeof value === 'function' ? String(value) : value);
  assert.equal(encoded, parent);
});
