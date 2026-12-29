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
import { createProviderSettingsQueues } from '../ipc-bindings/provider-custom.js';
import { providerWriters, type WriterSource, wireProfileModels } from './wiring/profile-models.js';
import { wireRemoteSsh } from './wiring/remote-ssh.js';
import { wireSessions } from './wiring/sessions.js';
import { wireWorktrees } from './wiring/worktrees.js';

type ParentProjection = { entries: unknown[]; manifest: unknown[]; sourceKeys: string[]; reads: string[] };
const snapshot = process.env.CINDY_TEST_PARENT_ASSEMBLY_SNAPSHOT;
const parent: ParentProjection | undefined = snapshot ? JSON.parse(readFileSync(snapshot, 'utf8')) : undefined;

const originalDomains = new Set(['im', 'modelsSsh', 'plugins', 'sessions', 'shared', 'worktreeAutomation']);
const names = Object.keys(contracts).sort() as (keyof typeof contracts)[];
const slots = names.filter(name => !originalDomains.has(name));

test('empty domains contribute no public entry, manifest family or window adapter', () => {
  if (parent) {
    assert.equal(JSON.stringify(HOST_IPC_ENTRIES), JSON.stringify(parent.entries));
    const manifest = JSON.stringify(HOST_FAMILY_ASSEMBLY, (_key, value) => typeof value === 'function' ? String(value) : value);
    assert.equal(manifest, JSON.stringify(parent.manifest));
  }
  assert.deepEqual(Object.keys(domains).sort(), names);
  for (const name of slots) {
    const registered = Reflect.ownKeys(contracts[name]).sort();
    assert.deepEqual(domains[name].map(item => item.family).sort(), registered, name);
    for (const entries of Object.values(contracts[name]) as (readonly HostIpcEntry[])[]) {
      assert.ok(entries.length, name);
    }
  }
  const entries = names.flatMap(name => (Object.values(contracts[name]) as (readonly HostIpcEntry[])[]).flat());
  assert.deepEqual(HOST_IPC_ENTRIES, entries.sort((a, b) => a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0));
  const assemblies = names.flatMap(name => [...domains[name]]);
  assert.deepEqual(HOST_FAMILY_ASSEMBLY, assemblies.sort((a, b) => a.family < b.family ? -1 : a.family > b.family ? 1 : 0));
  for (const name of ['accountsCompanions', 'imConnections', 'devicesOrca'] as const) {
    if (!Object.keys(contracts[name]).length) assert.deepEqual(windowAdapters[name], []);
  }
});

test('assembling empty domains preserves source keys and performs no extra service reads', async () => {
  type Ports = Parameters<typeof hostAssemblySources>[0];
  const reads: PropertyKey[] = [];
  const makePorts = () => new Proxy({
    generatedImages: {}, interactionBroker: {}, inputQueue: {}, runtime: {},
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, taskWriteAdmission: {},
    profileHolds: {}, ownerBoundary: {}, hostLog: { warn() {} },
  }, {
    get(target, key, receiver) {
      reads.push(key);
      return Reflect.get(target, key, receiver);
    },
  }) as unknown as Ports;
  const ports = makePorts();
  const wires: ((ports: Ports) => object)[] = [
    wireGroupChat, wireSessions, wirePlugins, wireWorktrees, wireAutomation,
    wireRemoteSsh, wireIm, wireProfileModels, wireCore,
  ];
  for (const name of slots) {
    const file = name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
    const module = await import(new URL(`./wiring/${file}.ts`, import.meta.url).href);
    const wire = module['wire' + name[0].toUpperCase() + name.slice(1)];
    assert.equal(typeof wire, 'function', name);
    if (Object.keys(contracts[name]).length) {
      wires.push(wire);
    } else {
      assert.deepEqual(Reflect.ownKeys(wire(ports)), [], name);
      assert.deepEqual(reads, [], name);
    }
  }
  const expected = Object.assign({}, ...wires.map(wire => wire(ports)));
  const expectedReads = reads.splice(0);
  const cold = hostAssemblySources(makePorts());
  assert.deepEqual(Object.keys(cold), Object.keys(expected));
  assert.deepEqual(reads.splice(0), expectedReads);
  const sources = hostAssemblySources(ports);
  assert.equal(sources.providerCustom, expected.providerCustom);
  assert.notEqual(sources.providerCustom, cold.providerCustom);
  assert.deepEqual(Object.keys(sources), Object.keys(expected));
  assert.deepEqual(reads, expectedReads);
  if (parent) {
    assert.deepEqual(Object.keys(sources), parent.sourceKeys);
    assert.deepEqual(reads, parent.reads);
  }
});

test('provider writes share one admin until the settings source or queue changes', () => {
  const notified: string[] = [];
  const settings = (id: string) => ({
    providerSettingsQueues: createProviderSettingsQueues(),
    broadcastProviderChanged() { notified.push(id); },
    broadcastReferenceModelPricingChanged() {},
    withAvailabilityPolicyMutation: <T>(_: string, run: () => Promise<T>) => run(),
    stageClearRemoteProviderAccess: () => () => true,
  });
  const ports = { hostProviderSettings: settings('first') } as WriterSource & { hostProviderSettings: ReturnType<typeof settings> };
  const first = providerWriters(ports);
  assert.ok(first.admin);
  assert.equal(providerWriters(ports).admin, first.admin);
  ports.hostProviderSettings = settings('next');
  const second = providerWriters(ports);
  assert.notEqual(first.admin, second.admin);
  second.broadcastProviderChanged();
  assert.deepEqual(notified, ['next']);
  ports.hostProviderSettings.providerSettingsQueues = createProviderSettingsQueues();
  const third = providerWriters(ports);
  assert.notEqual(third.admin, second.admin);
  assert.equal(third.providerSettingsQueues, ports.hostProviderSettings.providerSettingsQueues);
  assert.equal(providerWriters(ports), third);
});
