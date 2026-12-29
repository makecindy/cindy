import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.js';
import { createSetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import {
  claimSetupApplyWriter, createSetupApplyFence, type SetupWriterBinding, type SetupWriterLease,
} from '../../../desktop/src/main/setup-migration/setupApplyWriterCore.js';
import { createSetupWindowHandoff } from '../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';
import { setupMigrationStateStore } from '../agent/m10/deviceSetupMigration.js';
import { runSetupHostExecution, type SetupWriterRetire } from '../agent/wave4/setupHostExecutionCore.js';
import { captureProfileDirectory } from '../../../desktop/src/main/product-token-usage/revocationCore.js';

type Command =
  | { cmd: 'apply'; keys: string[]; pause?: boolean }
  | { cmd: 'go' }
  | { cmd: 'seal'; binding: SetupWriterBinding }
  | { cmd: 'withdraw'; offer: string }
  | { cmd: 'settled'; offer: string }
  | { cmd: 'preview' }
  | { cmd: 'recover'; owner: string; profile: string }
  | { cmd: 'claim'; binding: SetupWriterBinding; token: string }
  | { cmd: 'hold' }
  | { cmd: 'unhold' }
  | { cmd: 'retire' }
  | { cmd: 'release' }
  | { cmd: 'die'; at: 'after-seal' | 'after-claim' | 'in-release' | 'in-import' }
  | { cmd: 'confirm'; planId: string; key: string; binding: SetupWriterBinding }
  | { cmd: 'answer'; op: Record<string, unknown> }
  | { cmd: 'switch-window' }
  | { cmd: 'run'; planId: string; binding: SetupWriterBinding };

const [account, role] = process.argv.slice(2) as [string, 'desktop' | 'host'];
assert.ok(process.send && path.isAbsolute(account) && (role === 'desktop' || role === 'host'));
const send = (message: unknown) => new Promise<void>(resolve => process.send!(message, () => resolve()));
const log = (entry: unknown) => fs.appendFileSync(path.join(account, 'writes.log'), JSON.stringify({ role, entry }) + '\n');
const unused = (): never => assert.fail('Unexpected migration effect');
const store = setupMigrationStateStore(account);
const fence = createSetupApplyFence(() => account, () => ({ owner: 'owner-a', profile: 'profile-a' }));
let lease: SetupWriterLease | undefined;
let retained: SetupWriterRetire | undefined;
let held = false;
let dieAt: string | undefined;
let resume: (() => void) | undefined;
const admission = () => {
  if (held) throw Object.assign(new Error('Writes are held'), { code: 'HOST_HOLD' });
};
const writer = () => {
  if (role === 'desktop') return fence.assertWriter();
  return (lease ?? assert.fail('No handoff')).assertCurrent();
};
const die = (at: string) => {
  if (dieAt !== at) return;
  fs.writeFileSync(path.join(account, 'killed-at'), at);
  process.kill(process.pid, 'SIGKILL');
};
let pause = false;
const rename = fs.renameSync;
fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
  if (String(to) === path.join(account, 'setup-migration-writer.json')) die('in-release');
  return rename(from, to);
};

const skills = ['alpha', 'beta'].map(name => ({ name, version: '1', enabled: true, catalogScope: 'market' as const, origin: 'installed' as const }));
const localSkills = ['gamma', 'delta'].map(name => ({ name, version: null, enabled: true, catalogScope: null, origin: null }));
const installedFile = path.join(account, 'installed.json');
const installedList = (): { name: string; local: boolean }[] =>
  fs.existsSync(installedFile) ? JSON.parse(fs.readFileSync(installedFile, 'utf8')) : [];
async function findSkill(name: string) {
  const entry = installedList().find(item => item.name === name);
  return entry ? { absolutePath: path.join(account, name), version: entry.local ? null : '1',
    catalogScope: entry.local ? null : 'market' as const, enabled: true } : null;
}
const install = (name: string, local: boolean) => {
  log(name);
  fs.writeFileSync(installedFile, JSON.stringify([...installedList(), { name, local }]));
};
const makeService = (executionWriter: () => void) => createSetupMigrationService({
  platform: 'darwin', now: Date.now, ownerKey: () => 'owner-a', executionRoot: () => account, executionWriter,
  executionReclaim: role === 'desktop' ? () => fence.reclaimStranded() : undefined,
  targetGhosts: () => [], catalog: async () => new Map(), marketNames: async () => new Set(),
  localSkills: async () => new Map(installedList().map(entry => [entry.name, { enabled: true }])),
  providerIds: async () => new Set(), mcpIds: async () => new Set(),
  builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: async () => new Set(),
  access: () => ({ remoteControlEnabled: false, keepAwake: false }),
  looksNew: async () => true, legacyMigrated: () => false, checklistItemDone: () => false,
  listDevices: async () => [{ deviceId: 'peer', name: 'Other', platform: 'darwin', online: true, remoteControlEnabled: true,
    controlEnabled: true, isSelf: false, lastSeenAt: null }],
  async invokeRemote(_device, request) {
    if (request.action === 'caps') return { setupSnapshot: 1 };
    return snapshot({ skills });
  },
  settingsGroups: [],
  readState: () => store.readStrict(), writeState: unused,
  updateState: (edit, check, publishLocked) => store.updateAtomic(({ value }) => edit(value), {
    assertWritable: () => { admission(); executionWriter(); check(); }, preserveDefaults: true, publishLocked,
  }),
  source: {
    platform: 'darwin', now: Date.now, settingsGroups: [], readRendererPrefs: unused, readPlugins: unused,
    pluginSetupReady: unused, readMarketSources: unused, readSkills: unused, readMcpServers: unused,
    readProviders: unused, isUserProvider: unused, readBuiltinToolOverrides: unused, readAccess: unused,
    readHints: unused, readSshHosts: unused,
  },
  transfer: () => ({
    async transfer(request) {
      fs.appendFileSync(path.join(account, 'transfers.log'), JSON.stringify({ role, skills: request.skills ?? [] }) + '\n');
      return {
        secrets: null, ssh: null,
        skills: request.skills?.map(name => ({ name, outcome: 'approved' as const })) ?? null,
        async fetchSkillArchive(name) { return Buffer.from(name); },
      };
    },
    async importLocalSkill(name, archive, assertCurrent, guard) {
      assertCurrent();
      assert.ok(guard);
      assert.equal(archive.toString(), name);
      await guard.publishLocked(() => {
        admission();
        die('in-import');
        install(name, true);
      });
      return { absolutePath: path.join(account, name) };
    },
    createProvider: unused, createMcpServer: unused, hasBuiltinKey: unused,
    storeBuiltinKey: unused, pluginInstanceKey: unused, storePluginSecrets: unused, generateSshKey: unused, addSshHost: unused }),
  apply: {
    marketNames: unused, addMarketSource: unused, pluginDetail: unused, installPlugin: unused,
    findGhost: () => null, setPluginEnabled: unused, setSkillEnabled: unused, pluginSetupMissing: unused,
    findSkill,
    async installSkill(name, _scope, guard) {
      assert.ok(guard);
      if (pause) {
        await send({ at: 'in-apply' });
        await new Promise<void>(resolve => { resume = resolve; });
      }
      await guard.publishLocked(() => {
        admission();
        install(name, false);
      });
      return { absolutePath: path.join(account, name) };
    },
  },
});
const service = makeService(writer);
let handoff: ReturnType<typeof createSetupWindowHandoff> | undefined;
let windowOpen = true;
let windowSeq = 0;
const windowReplies = new Map<number, (reply: { ok: boolean; value?: unknown; code?: string }) => void>();

async function apply(keys: string[]) {
  const run = async () => {
    const plan = await service.preview('peer', 1);
    const progress: string[] = [];
    const answer = await service.apply({ planId: plan.planId, keys, approvedPluginKeys: [] }, 1, unused,
      item => progress.push(item.phase));
    return { results: answer.results.map(item => [item.key, item.outcome, item.code ?? null]), progress };
  };
  return role === 'desktop' ? fence.admit(run) : run();
}

async function handle(command: Command): Promise<unknown> {
  switch (command.cmd) {
    case 'apply':
      pause = !!command.pause;
      return apply(command.keys);
    case 'go':
      resume?.();
      return null;
    case 'seal': {
      const handoff = await fence.seal(command.binding, () => {});
      die('after-seal');
      return handoff;
    }
    case 'withdraw':
      return fence.withdraw(command.offer, () => {});
    case 'preview':
      return (await service.preview('peer', 1)).planId;
    case 'settled':
      fence.settled(command.offer);
      return null;
    case 'recover':
      return fence.recover(command, () => {});
    case 'claim':
      lease = await claimSetupApplyWriter(account, command.binding, command.token, admission);
      die('after-claim');
      return lease.epoch;
    case 'hold':
      held = true;
      return null;
    case 'unhold':
      held = false;
      return null;
    case 'retire':
      return (retained ?? assert.fail('Nothing retained'))(admission, () => store.readStrict().lastRun?.applyReceipt ?? null);
    case 'release':
      return (lease ?? assert.fail('No handoff')).release();
    case 'die':
      dieAt = command.at;
      return null;
    case 'confirm':
      windowOpen = true;
      handoff = createSetupWindowHandoff({
        fence, binding: command.binding,
        request: { planId: command.planId, deviceId: 'peer', name: 'Other', keys: [command.key], approvedPlugins: [], transferKeys: [], continues: false,
          snapshot: snapshot({ skills: localSkills, transfer: 2 }) },
        deferToDesktop: () => assert.fail('A local Skill is never deferred'),
        current: () => { if (!windowOpen) throw Object.assign(new Error('Window closed'), { code: 'SETUP_PLAN_EXPIRED' }); },
        sameRoot(root, profile) {
          if (root !== account || profile !== captureProfileDirectory(account).identity) {
            throw Object.assign(new Error('Other profile'), { code: 'PRECONDITION_FAILED' });
          }
        },
        progress: item => fs.appendFileSync(path.join(account, 'progress.log'), JSON.stringify(item) + '\n'),
      });
      return null;
    case 'answer':
      return (handoff ?? assert.fail('No original window')).answer(command.op);
    case 'switch-window':
      windowOpen = false;
      return null;
    case 'run':
      return runSetupHostExecution({
        root: account, profile: captureProfileDirectory(account).identity, binding: command.binding,
        planId: command.planId, senderId: 1, admission,
        retain(retire) { retained = retire; },
        service: makeService, findSkill,
        window: op => new Promise((resolve, reject) => {
          const seq = ++windowSeq;
          windowReplies.set(seq, reply => reply.ok ? resolve(reply.value as Record<string, unknown>)
            : reject(Object.assign(new Error(reply.code), { code: reply.code })));
          void send({ window: { seq, op } });
        }),
      }).then(answer => answer.results.map(item => [item.key, item.outcome, item.code ?? null]));
  }
}

process.on('message', (raw: { id: number; command: Command; windowReply?: { seq: number; ok: boolean; value?: unknown; code?: string } }) => {
  if (raw.windowReply) return windowReplies.get(raw.windowReply.seq)?.(raw.windowReply);
  handle(raw.command).then(
    value => send({ id: raw.id, ok: true, value: value ?? null }),
    error => send({ id: raw.id, ok: false, code: (error as { code?: string }).code ?? String(error) }),
  );
});
void send({ ready: true });
