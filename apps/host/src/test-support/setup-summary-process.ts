import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.js';
import { createSetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import { setupMigrationStateStore } from '../agent/m10/deviceSetupMigration.js';

export type SetupSummaryMode = 'normal' | 'kill-before-summary' | 'kill-after-summary' | 'kill-after-item'
  | 'revoke-at-summary' | 'hold-at-summary' | 'pause-at-summary';

const [account, mode] = process.argv.slice(2) as [string, SetupSummaryMode];
assert.ok(process.send && path.isAbsolute(account));
const send = (message: unknown) => new Promise<void>(resolve => process.send!(message, () => resolve()));
const installedFile = path.join(account, 'installed.json');
const installs = path.join(account, 'installs.log');
const installed = (): string[] => fs.existsSync(installedFile) ? JSON.parse(fs.readFileSync(installedFile, 'utf8')) : [];
const store = setupMigrationStateStore(account);
let owner = 'owner-a';
let held = false;
const unused = (): never => assert.fail('Unexpected migration effect');
const die = (at: string) => {
  fs.writeFileSync(path.join(account, 'killed-at'), at);
  process.kill(process.pid, 'SIGKILL');
};

const service = createSetupMigrationService({
  platform: 'darwin', now: Date.now, ownerKey: () => owner, executionRoot: () => account,
  targetGhosts: () => [], catalog: async () => new Map(), marketNames: async () => new Set(),
  localSkills: async () => new Map(installed().map(name => [name, { enabled: true }])),
  providerIds: async () => new Set(), mcpIds: async () => new Set(),
  builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: unused,
  access: () => ({ remoteControlEnabled: false, keepAwake: false }),
  looksNew: async () => true, legacyMigrated: () => false, checklistItemDone: () => false,
  listDevices: async () => [{ deviceId: 'peer', name: 'Other', platform: 'darwin', online: true, remoteControlEnabled: true,
    controlEnabled: true, isSelf: false, lastSeenAt: null }],
  async invokeRemote(_device, request) {
    if (request.action === 'caps') return { setupSnapshot: 1 };
    return snapshot({ skills: ['alpha', 'beta'].map(name => ({ name, version: '1', enabled: true, catalogScope: 'market' as const,
      origin: 'installed' as const })) });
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
        if (mode === 'kill-before-summary') die('before-summary');
        commit();
        if (mode === 'kill-after-summary') die('after-summary');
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
    transfer: unused, createProvider: unused, createMcpServer: unused, hasBuiltinKey: unused, storeBuiltinKey: unused,
    pluginInstanceKey: unused, storePluginSecrets: unused, generateSshKey: unused, addSshHost: unused,
  }),
  apply: {
    marketNames: unused, addMarketSource: unused, pluginDetail: unused, installPlugin: unused,
    findGhost: () => null, setPluginEnabled: unused, setSkillEnabled: unused, pluginSetupMissing: unused,
    async findSkill(name) {
      return installed().includes(name)
        ? { absolutePath: path.join(account, name), version: '1', catalogScope: 'market', enabled: true } : null;
    },
    async installSkill(name, _scope, writer) {
      assert.ok(writer);
      await writer.publishLocked(() => {
        fs.appendFileSync(installs, name + '\n');
        fs.writeFileSync(installedFile, JSON.stringify([...installed(), name]));
      });
      if (mode === 'kill-after-item' && name === 'beta') die('after-item');
      return { absolutePath: path.join(account, name) };
    },
  },
});

try {
  const plan = await service.preview('peer', 1);
  const keys = plan.skills.map(item => item.key);
  const answer = await service.apply({ planId: plan.planId, keys, approvedPluginKeys: [] }, 1, unused, () => {});
  await send({ ok: true, results: answer.results.map(item => [item.key, item.outcome]) });
} catch (error) {
  await send({ ok: false, code: (error as { code?: string }).code ?? String(error) });
}
process.exit(0);
