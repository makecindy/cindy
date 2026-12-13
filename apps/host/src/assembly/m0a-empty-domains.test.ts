import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { HOST_IPC_ENTRIES, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import * as contracts from '../../../../packages/maker-shared/src/hostIpcDomains/index.js';
import * as windowAdapters from '../../../desktop/src/main/host-window-adapters/index.js';
import * as domains from './domains/index.js';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { wireAutomation } from './wiring/automation.js';
import { wireCore } from './wiring/core.js';
import { wireGroupChat } from './wiring/group-chat.js';
import { wireIm } from './wiring/im.js';
import { wirePlugins } from './wiring/plugins.js';
import { wireProfileModels } from './wiring/profile-models.js';
import { wireRemoteSsh } from './wiring/remote-ssh.js';
import { wireSessions } from './wiring/sessions.js';
import { wireWorktrees } from './wiring/worktrees.js';
import { wireAccountsCompanions } from './wiring/accounts-companions.js';
import { wireCatalogsCredentials } from './wiring/catalogs-credentials.js';
import { wireDevicesOrca } from './wiring/devices-orca.js';
import { wireImConnections } from './wiring/im-connections.js';
import { wirePluginOperations } from './wiring/plugin-operations.js';
import { wireSessionRecords } from './wiring/session-records.js';

type ParentProjection = { entries: unknown[]; manifest: unknown[]; sourceKeys: string[]; reads: string[] };
const snapshot = process.env.CINDY_TEST_PARENT_ASSEMBLY_SNAPSHOT;
const parent: ParentProjection | undefined = snapshot ? JSON.parse(readFileSync(snapshot, 'utf8')) : undefined;

const existing = ['im', 'modelsSsh', 'plugins', 'sessions', 'shared', 'worktreeAutomation'] as const;
const added = {
  accountsCompanions: wireAccountsCompanions, catalogsCredentials: wireCatalogsCredentials,
  devicesOrca: wireDevicesOrca, imConnections: wireImConnections,
  pluginOperations: wirePluginOperations, sessionRecords: wireSessionRecords,
};
const addedNames = Object.keys(added) as (keyof typeof added)[];
const active = addedNames.filter(name => Object.keys(contracts[name]).length > 0);

test('empty domains contribute no public entry, manifest family or window adapter', () => {
  if (parent) {
    assert.deepEqual(JSON.parse(JSON.stringify(HOST_IPC_ENTRIES)), parent.entries);
    const manifest = JSON.stringify(HOST_FAMILY_ASSEMBLY, (_key, value) => typeof value === 'function' ? String(value) : value);
    assert.deepEqual(JSON.parse(manifest), parent.manifest);
  }
  const names = [...existing, ...active];
  const entries = names.flatMap(name => (Object.values(contracts[name]) as (readonly HostIpcEntry[])[]).flat());
  assert.deepEqual(HOST_IPC_ENTRIES, entries.sort((a, b) => a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0));
  const assemblies = names.flatMap(name => [...domains[name]]);
  assert.deepEqual(HOST_FAMILY_ASSEMBLY, assemblies.sort((a, b) => a.family < b.family ? -1 : a.family > b.family ? 1 : 0));
  for (const name of ['accountsCompanions', 'imConnections', 'devicesOrca'] as const) {
    if (!active.includes(name)) assert.deepEqual(windowAdapters[name], []);
  }
});

test('assembling empty domains preserves source keys and performs no extra service reads', () => {
  type Ports = Parameters<typeof hostAssemblySources>[0];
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
  const wires = [wireGroupChat, wireSessions, wirePlugins, wireWorktrees, wireAutomation,
    wireRemoteSsh, wireIm, wireProfileModels, wireCore, ...active.map(name => added[name])];
  const expected = Object.assign({}, ...wires.map(wire => wire(ports)));
  const expectedReads = reads.splice(0);
  const sources = hostAssemblySources(ports);
  assert.deepEqual(Object.keys(sources), Object.keys(expected));
  assert.deepEqual(reads, expectedReads);
  if (parent) {
    assert.deepEqual(Object.keys(sources), parent.sourceKeys);
    assert.deepEqual(reads, parent.reads);
  }
});
