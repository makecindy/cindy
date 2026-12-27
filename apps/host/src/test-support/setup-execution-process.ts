import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.js';
import { createSetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import { setupMigrationStateStore } from '../agent/m10/deviceSetupMigration.js';
import { SETUP_KILL_POINTS, type SetupExecutionCatalog, type SetupExecutionMode } from './setup-execution-points.js';

const [account, mode, catalog = 'market', selection] = process.argv.slice(2) as
  [string, SetupExecutionMode, SetupExecutionCatalog?, string?];
assert.ok(process.send && path.isAbsolute(account));
const send = (message: unknown) => new Promise<void>(resolve => process.send!(message, () => resolve()));
const file = (name: string) => path.join(account, name);
const list = (name: string): string[] => fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : [];
const add = (name: string, entry: string) => fs.writeFileSync(file(name), JSON.stringify([...list(name), entry]));
const log = (name: string, entry: unknown) => fs.appendFileSync(file(name), JSON.stringify(entry) + '\n');
const installed = () => list('installed.json');
const local = catalog === 'local';
const store = setupMigrationStateStore(account);
let owner = 'owner-a';
let held = false;
const unused = (): never => assert.fail('Unexpected migration effect');
const die = (at: string) => {
  if (SETUP_KILL_POINTS[mode] !== at) return;
  fs.writeFileSync(file('killed-at'), at);
  process.kill(process.pid, 'SIGKILL');
};
const skills = local ? ['alpha', 'beta'].map(name => ({ name, version: null, enabled: true, catalogScope: null, origin: null }))
  : ['alpha', 'beta'].map(name => ({ name, version: '1', enabled: true, catalogScope: 'market' as const, origin: 'installed' as const }));
const sshHosts = local ? ['h1', 'h2'].map(id => ({ id, displayName: id, hostname: id + '.test', port: 22, user: 'dev', hostKey: null })) : [];
const found = (name: string) => installed().includes(name)
  ? { absolutePath: file(name), version: local ? null : '1', catalogScope: local ? null : 'market' as const, enabled: true } : null;

const service = createSetupMigrationService({
  platform: 'darwin', now: Date.now, ownerKey: () => owner, executionRoot: () => account,
  targetGhosts: () => [], catalog: async () => new Map(), marketNames: async () => new Set(),
  localSkills: async () => new Map(installed().map(name => [name, { enabled: true }])),
  providerIds: async () => new Set(), mcpIds: async () => new Set(),
  builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: async () => new Set(list('ssh.json')),
  access: () => ({ remoteControlEnabled: false, keepAwake: false }),
  looksNew: async () => true, legacyMigrated: () => false, checklistItemDone: () => false,
  listDevices: async () => [{ deviceId: 'peer', name: 'Other', platform: 'darwin', online: true, remoteControlEnabled: true,
    controlEnabled: true, isSelf: false, lastSeenAt: null }],
  async invokeRemote(_device, request) {
    if (request.action === 'caps') return { setupSnapshot: 1 };
    return snapshot({ skills, sshHosts, transfer: local ? 2 : 0 });
  },
  settingsGroups: [],
  readState: () => store.readStrict(), writeState: unused,
  updateState: (edit, check, publishLocked) => store.updateAtomic(({ value }) => edit(value), {
    assertWritable: () => {
      if (held) throw Object.assign(new Error('Writes are held'), { code: 'HOST_HOLD' });
      check();
    }, preserveDefaults: true,
    publishLocked: publishLocked && (async commit => {
      if (mode === 'pause-at-summary') {
        const go = once(process, 'message');
        await send({ at: 'summary' });
        await go;
      }
      if (mode === 'revoke-at-summary') owner = 'owner-b';
      await publishLocked(() => {
        if (mode === 'hold-at-summary') held = true;
        die('before-summary');
        commit();
        die('after-summary');
      });
    }),
  }),
  source: {
    platform: 'darwin', now: Date.now, settingsGroups: [], readRendererPrefs: unused, readPlugins: unused,
    pluginSetupReady: unused, readMarketSources: unused, readSkills: unused, readMcpServers: unused,
    readProviders: unused, isUserProvider: unused, readBuiltinToolOverrides: unused, readAccess: unused,
    readHints: unused, readSshHosts: unused,
  },
  transfer: () => ({
    async transfer(request) {
      log('transfers.log', { skills: request.skills ?? [], ssh: request.ssh?.hosts ?? [] });
      die('in-transfer');
      if (mode === 'fail-transfer') throw Object.assign(new Error('SETUP_TRANSFER_DECLINED'), { code: 'SETUP_TRANSFER_DECLINED' });
      return {
        secrets: null,
        ssh: request.ssh?.hosts.map(host => ({ host, outcome: 'added' as const })) ?? null,
        skills: request.skills?.map(name => ({ name, outcome: 'approved' as const })) ?? null,
        async fetchSkillArchive(name) {
          die('after-transfer');
          if (name === 'beta') die('before-second');
          return Buffer.from(name);
        },
      };
    },
    async importLocalSkill(name, archive, assertCurrent, writer) {
      assertCurrent();
      assert.ok(writer);
      assert.equal(archive.toString(), name);
      await writer.publishLocked(() => {
        log('installs.log', name);
        add('installed.json', name);
      });
      if (name === 'beta') die('after-item');
      return { absolutePath: file(name) };
    },
    async generateSshKey() {
      log('ssh-keys.log', list('ssh.json').length);
      return { privateKeyPath: file('id_setup'), publicKey: 'ssh-ed25519 synthetic' };
    },
    async addSshHost(host) {
      log('ssh-hosts.log', host.id);
      add('ssh.json', host.id);
      return { outcome: 'done' as const };
    },
    createProvider: unused, createMcpServer: unused, hasBuiltinKey: unused, storeBuiltinKey: unused,
    pluginInstanceKey: unused, storePluginSecrets: unused,
  }),
  apply: {
    marketNames: unused, addMarketSource: unused, pluginDetail: unused, installPlugin: unused,
    findGhost: () => null, setPluginEnabled: unused, setSkillEnabled: unused, pluginSetupMissing: unused,
    findSkill: async name => {
      if (mode === 'revoke-at-lookup' && name === 'beta') owner = 'owner-b';
      if (mode === 'appear-at-lookup' && name === 'beta' && !installed().includes(name)) add('installed.json', name);
      return found(name);
    },
    async installSkill(name, _scope, writer) {
      assert.ok(writer);
      await writer.publishLocked(() => {
        log('installs.log', name);
        add('installed.json', name);
      });
      if (name === 'beta') die('after-item');
      return { absolutePath: file(name) };
    },
  },
});

try {
  const plan = await service.preview('peer', 1);
  const offered = new Set([...plan.skills, ...plan.sshHosts].filter(item => item.state === 'ready').map(item => item.key));
  const keys = selection ? selection.split(',').filter(key => !local || offered.has(key)) : plan.skills.map(item => item.key);
  const answer = await service.apply({ planId: plan.planId, keys, approvedPluginKeys: [] }, 1, unused, () => {});
  await send({ ok: true, results: answer.results.map(item => [item.key, item.outcome, item.code ?? null]) });
} catch (error) {
  await send({ ok: false, code: (error as { code?: string }).code ?? String(error) });
}
process.exit(0);
