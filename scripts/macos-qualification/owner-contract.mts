import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ownerRows } from './aqua-lifecycle.mts';

const [role, profile, url] = process.argv.slice(2);
const load = (file: string) => import(new URL('../../apps/' + file, import.meta.url).href);
let localOpens = 0;
if (role === 'client') {
  const req = createRequire(new URL('../../apps/desktop/package.json', import.meta.url));
  const name = req.resolve('better-sqlite3');
  const original = req(name);
  req.cache[name]!.exports = new Proxy(original, { construct() { localOpens++; throw Error('Local SQLite opened'); } });
}
const locks = await load('host/src/runtime-lock.ts');
const owner = 'qualification-owner';
const host = () => [locks.acquireHostServiceLease(profile), locks.acquireHostRuntimeLease(profile, owner)];
const file = fileURLToPath(import.meta.url);
const childArgs = (mode: string) => [...process.execArgv, file, mode, profile];
const { configureUserDataDir, configureAppDataDir } = await load('desktop/src/main/userDataPath.ts');
configureUserDataDir(profile); configureAppDataDir(profile);

async function open() {
  const { hostRuntimeLayout } = await load('host/src/runtime-layout.mjs');
  const { openOwnerDatabase } = await load('desktop/src/main/localDb/startupCore.ts');
  const { OwnerSessionStorage } = await load('desktop/src/main/localDb/sessionStorageAdapter.ts');
  const { createDbClientForHandle } = await load('desktop/src/main/localDb/client/createDbClientForHandle.ts');
  const { drizzleDir, sqliteVecPath } = hostRuntimeLayout();
  const h = await openOwnerDatabase({ userDataDir: profile, ownerId: owner, drizzleDir, sqliteVecExtPath: sqliteVecPath, isPackaged: false });
  const sessions = new OwnerSessionStorage({ db: () => createDbClientForHandle(h) });
  return { h, write: (id: string) => sessions.create({ id, title: id, agentKind: 'codex', model: 'fixture', workDir: profile }) };
}

if (role === 'contend' || role === 'takeover') {
  const leases = host();
  for (const l of leases) {
    if (role === 'contend') { assert.equal(l.held, false); assert.equal(l.reason, 'held-by-other-process'); }
    else assert.equal(l.held, true);
  }
  if (role === 'takeover') {
    const { h, write } = await open();
    try { await write('H2'); } finally { h.db.close(); leases.forEach(l => l.release()); }
  }
} else if (role === 'client') {
  const { setHostClientMode } = await load('desktop/src/main/host-client-mode.ts');
  const { ensureReady, getRawDb } = await load('desktop/src/main/localDb/index.ts');
  const { registerHostDelegatedIpc, createHostClient } = await load('desktop/src/main/host-delegation.ts');
  setHostClientMode(true);
  assert.deepEqual(await ensureReady(owner), { ready: true });
  assert.throws(getRawDb, /not ready/);
  const handlers = new Map();
  registerHostDelegatedIpc({ ipcMain: { handle: handlers.set.bind(handlers), removeHandler() {} },
    readOwner: () => ({ dataOwnerId: owner, ownerGeneration: 1 }), client: createHostClient({ baseUrl: url, token: 'synthetic', instanceId: 'fixture' }) });
  await handlers.get('local-db:sessions:create')({}, { id: 'client' });
  assert.equal(localOpens, 0);
} else {
  assert.equal(role, 'host');
  const leases = host();
  assert(leases.every(l => l.held));
  const { h, write } = await open();
  const rows = ownerRows(h.dbPath, 'H', 'H2');
  const { createHostProfileCoexistenceMonitor, createDesktopScanner } = await load('host/src/agent/profile-coexistence.ts');
  const { createHostWriteAdmission } = await load('host/src/agent/profile-hold.ts');
  const { createInputQueue } = await load('host/src/agent/input-queue.mjs');
  const input = createInputQueue({ getAgentGraph: () => null });
  const admission = createHostWriteAdmission(input.profileHoldReason, () => false);
  const dir = path.join(profile, '.dev-instances');
  fs.mkdirSync(dir, { recursive: true });
  const registration = path.join(dir, process.ppid + '.json');
  const arrive = () => fs.writeFileSync(registration, JSON.stringify({ schemaVersion: 1, pid: process.ppid, userDataDir: profile, state: 'ready', startedAtMs: Date.now() }));
  arrive();
  const monitor = createHostProfileCoexistenceMonitor({ scan: createDesktopScanner(profile), registryDir: profile, log: { warn() {} },
    input, isCurrent: () => true, message: 'desktop present', getPlugins: () => null, refreshPlugins() {}, setState() {}, onInputReleased() {} });
  const append = (id: string) => { admission.assertWritable(); return write(id); };
  try {
    await monitor.scanNow();
    assert.throws(() => append('early'), /desktop present/);
    fs.unlinkSync(registration); await monitor.scanNow(); await monitor.scanNow();
    await new Promise(resolve => setImmediate(resolve));
    await append('H');
    arrive(); await monitor.scanNow();
    assert.throws(() => append('late'), /desktop present/);
    ownerRows(h.dbPath, 'early', 'late')(0, 0);
    fs.unlinkSync(registration); await monitor.scanNow(); await monitor.scanNow();
    await new Promise(resolve => setImmediate(resolve));
    execFileSync(process.execPath, childArgs('contend'), { timeout: 30_000 });
    rows(1, 0);
    const { createHostServer } = await load('host/src/server.mjs');
    const control = await load('host/src/control.mjs');
    let onStop!: () => void;
    const stopped = new Promise<void>(resolve => { onStop = resolve; });
    const server = createHostServer({ token:'synthetic',instanceId:'fixture',createSession:({id}:{id:string})=>append(id),
      claimStop:()=>({status:'accepted',start:onStop,withdraw(){}}), readSessionOwnerStamp:()=>({dataOwnerId:owner,ownerGeneration:1}) });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    let unpublish;
    try {
      const addr = server.address(); assert(addr && typeof addr === 'object');
      fs.writeFileSync(path.join(profile,'host-api-token'),'synthetic');
      unpublish = control.publishHostEndpoint(profile,'http://127.0.0.1:'+addr.port,'fixture');
      await promisify(execFile)(process.execPath, [...childArgs('client'), 'http://127.0.0.1:' + addr.port], { timeout: 30_000 });
      ownerRows(h.dbPath, 'H', 'client')(1, 1);
      assert.equal((await control.requestHostStop(profile)).stopping,true);
      await stopped;
    } finally { unpublish?.(); await server.stopAccepting(); }
  } finally { monitor.stop(); h.db.close(); leases.forEach(l => l.release()); }
  execFileSync(process.execPath, childArgs('takeover'), { timeout: 30_000 });
  rows(1, 1);
}
