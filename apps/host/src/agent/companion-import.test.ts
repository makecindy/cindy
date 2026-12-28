import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { HOST_PACKAGE_NODE_WORKERS } from '../../scripts/host-package-inputs.js';
import type { CompanionImportPorts } from '../../../desktop/src/main/bot-import/companionImportPorts.js';
import { desktopUploadLimit } from '../assembly/appearanceUpload.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostCompanionImportPorts, type HostCompanionImportSources } from './companion-import.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));

test('OpenClaw automations are read from its own database without changing it', { timeout: 60_000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'cindy-host-openclaw-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const database = path.join(root, 'openclaw.sqlite');
  const db = new Database(database);
  db.exec('CREATE TABLE cron_jobs (store_key TEXT, agent_id TEXT, owner_agent_id TEXT, sort_order INTEGER, job_json TEXT, state_json TEXT)');
  const insert = db.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?,?)');
  insert.run('store', 'main', null, 1, JSON.stringify({ id: 'mine', enabled: true }), '{}');
  insert.run('store', 'other', null, 2, JSON.stringify({ id: 'other' }), '{}');
  db.close();
  const before = fs.readFileSync(database);

  const ports = createHostCompanionImportPorts({} as HostCompanionImportSources, {
    environment: {} as CompanionImportPorts['environment'],
    captureOwner: () => assert.fail('reading another app needs no write access'),
    readBot: () => assert.fail('reading another app needs no companion'),
  });
  const read = (file: string) => ports.readCronDatabase({ database: file, storeKey: 'store', agentId: 'main', defaultAgent: true });
  assert.deepEqual(await read(database), [{ id: 'mine', enabled: true, state: {} }]);
  assert.deepEqual(fs.readFileSync(database), before);
  await assert.rejects(read(path.join(root, 'missing.sqlite')), /SOURCE_DATABASE/);
});

test('an installed Host ships the program that reads OpenClaw automations', { timeout: 60_000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'cindy-host-openclaw-layout-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const outfile = path.join(root, 'bin', 'runtime-layout.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../runtime-layout.mjs', import.meta.url))], outfile, platform: 'node', format: 'esm', bundle: true,
    define: { __CINDY_HOST_RELEASE__: JSON.stringify({
      platform: process.platform, arch: process.arch, modules: process.versions.modules, version: '1.0.0',
    }) },
  });
  const { hostRuntimeLayout: installed } = await import(pathToFileURL(outfile).href) as { hostRuntimeLayout: typeof hostRuntimeLayout };
  const worker = installed().openclawCronWorker;
  assert.equal(path.dirname(worker), path.join(root, 'bin'));
  assert.deepEqual(HOST_PACKAGE_NODE_WORKERS.filter(([, name]) => name === path.basename(worker)).map(([entry]) => path.join(repo, entry)),
    [hostRuntimeLayout().openclawCronWorker]);
});

const chatBot = { format: 'telegram', value: { token: '123456:fixture-telegram-token-000000000', ownerUserId: '424242' } };
function chatImport(connections: { open: boolean }, failing: 'find' | 'assertAddable' | 'add', failure: () => Error) {
  const reach = (step: string) => {
    if (step === failing) throw failure();
    if (!connections.open) throw new Error('IM_RETIRED');
  };
  return createHostCompanionImportPorts({
    importedImBot: () => ({
      find() { reach('find'); return null; },
      async assertAddable() { await null; reach('assertAddable'); },
      async add() { await null; reach('add'); },
    }),
  } as unknown as HostCompanionImportSources, {
    environment: {} as CompanionImportPorts['environment'],
    captureOwner: () => ({ client: {} as never, assertCurrent() {} }),
    readBot: () => assert.fail('connecting a chat bot needs no companion'),
  }).im;
}
const check = async (im: ReturnType<typeof chatImport>) => {
  const target = await im.target('fixture-companion', chatBot);
  return typeof target === 'string' ? target : target.preflight();
};
const connect = async (im: ReturnType<typeof chatImport>) => im.connect('fixture-companion', chatBot);

for (const [moment, step, run] of [
  ['before it is looked up', 'find', connect],
  ['while it is being checked', 'assertAddable', check],
  ['while it is connecting', 'add', connect],
] as const) {
  test(`a chat bot is left to be connected later when chat connections close ${moment}`, async () => {
    const connections = { open: true };
    const im = chatImport(connections, step, () => { connections.open = false; return new Error('IM_RETIRED'); });
    await assert.rejects(run(im), { code: 'IMPORT_IM_UNAVAILABLE' });
  });
}

test('a chat bot that is refused while chat connections are open says why', async () => {
  const open = { open: true };
  assert.equal(await check(chatImport(open, 'assertAddable', () => new Error('TOKEN_IN_USE: another companion'))), 'IMPORT_IM_BOT_IN_USE');
  assert.equal(await connect(chatImport(open, 'add', () => new Error('CONNECT_FAILED: conflict'))), 'IMPORT_IM_BOT_GATEWAY_RUNNING');
  assert.equal(await connect(chatImport(open, 'add', () => new Error('offline'))), 'IMPORT_IM_BOT_CONNECT_FAILED');
});

test('only the desktop may send a large pasted export or portrait', () => {
  const [text, start] = ['companion-import:import-grok-bot-text', 'companion-import:start'].map(channel => hostIpcPath(channel));
  assert.ok(desktopUploadLimit(text!, () => true)! > 2 * 16 * 1024 * 1024);
  assert.ok(desktopUploadLimit(start!, () => true)! > 3 * 1024 * 1024);
  assert.equal(desktopUploadLimit(text!, () => false), undefined);
  assert.equal(desktopUploadLimit(hostIpcPath('companion-import:preview'), () => true), undefined);
});
