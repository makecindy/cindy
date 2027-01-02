import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs, { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { recordedCutoverScope, retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { stopRequestPath } from '../../../remote-daemon/src/credentials/recovery.js';
import { RemoteDaemonServer } from '../../../remote-daemon/src/edge/daemonServer.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../../../remote-daemon/src/upgrade/versionedStore.js';
import { assembleHostRemoteDesktop } from '../assembly/remote-desktop.js';
import { admitHostProfile } from './handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';
import type { WindowsCutoverPorts } from './windows-production-cutover.js';

type Meanwhile = (
  moment: 'before the databases are locked' | 'after the databases are locked',
  cutover: Cutover['cutover'],
) => Promise<void> | void;
type OpenOptions = { suppressPostCloseWitness?: boolean };
type Computer = {
  profile: string;
  openCindy(meanwhile?: Meanwhile, beforeQuit?: () => Promise<void>, options?: OpenOptions): Promise<void>;
  restart(): void;
};
type Cutover = NonNullable<Awaited<ReturnType<typeof openProductionCutover>>>;

const RESTART = { code: 'WRITER_RESTART_REQUIRED' };
const REFUSED = { code: 'HANDOVER_UNVERIFIED' };
const USER_FOLDERS = [
  'owners/a/dialogues/2026-12-01/site',
  'owners/a/bots/b/workspace/drafts',
  'owners/a/chat-workspaces/room',
  'owners/a/im-working-dir/chat',
  'owners/a/task-copies/projects/p',
  'owners/a/task-copies/project-p',
];
const CINDY_FILES = [
  'cindy-owner.db',
  'settings.json',
  'diagnostics/run-markers/run-4242.json',
  'owners/a/settings.json',
  'owners/a/bots/b/bot.json',
  'owners/a/bots/b/skills/s/SKILL.md',
  'owners/a/bots/b/workspace/.cindy/automations/schedules.json',
  'owners/a/bots/b/workspace/.agents/skills/s/SKILL.md',
  'owners/a/bots/b/workspace/.claude/settings.json',
  'cindy-versions/versions/v/version.json',
  'owners/a/dialogues/worktree-markers/m.json',
  'owners/a/ghost-install-state/state.json',
  'owners/a/task-copies/receipts/r.json',
];

async function openOldDesktop(profile: string) {
  const electron = 'data:text/javascript,export const app = {}, crashReporter = {};';
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === 'electron' ? { url: electron, format: 'module', shortCircuit: true } : next(specifier, context);
  } });
  try {
    const { RunMarkerStore } = await import('../../../desktop/src/main/startup-diagnostics.js');
    const run = new RunMarkerStore({ dir: join(profile, 'diagnostics', 'run-markers'), pid: 4343, version: '0.1.100' });
    run.begin();
    return () => run.markExited(0);
  } finally { hook.deregister(); }
}

function writeAt(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function newProfile(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cutover-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, BRAND_IDENTITY.userDataDirNameByRegion.global);
  const drizzle = join(root, 'drizzle');
  writeAt(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  for (const folder of USER_FOLDERS) writeAt(join(profile, folder, 'notes.md'), 'draft');
  for (const file of CINDY_FILES.slice(1)) writeAt(join(profile, file), '{}');
  const account = join(profile, 'cindy-owner.db');
  const db = new DatabaseSync(account);
  try {
    db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text)");
  } finally { db.close(); }
  prepareMigrationRuntimeManifest(account, drizzle, 0);
  return { profile, drizzle };
}

function whenRead(t: TestContext, file: string, then: () => void) {
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof lstat>) => {
    const stat = lstat(...args);
    if (args[0] === file) then();
    return stat;
  }) as typeof lstat);
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

async function startAndQuit(
  profile: string,
  drizzle: string,
  live: Cutover,
  meanwhile: Meanwhile = () => {},
  beforeQuit = async () => {},
  options?: OpenOptions,
) {
  let checks = 0;
  try {
    const cutover = {
      ...live.cutover,
      ...(options?.suppressPostCloseWitness ? { rememberRestartWitness: undefined } : {}),
      async verifyRetirement(...args: Parameters<Cutover['cutover']['verifyRetirement']>) {
        if (++checks === 2) await meanwhile('after the databases are locked', live.cutover);
        const evidence = await live.cutover.verifyRetirement(...args);
        if (checks === 1) await meanwhile('before the databases are locked', live.cutover);
        return evidence;
      },
    };
    const occupancy = await admitHostProfile(profile, drizzle, cutover);
    try {
      await beforeQuit();
      await live.checkpoint();
      await live.finishClean(() => occupancy.release());
    } finally { occupancy.release(); }
  } finally { await live.release(); }
}

async function mac(t: TestContext): Promise<Computer> {
  const { profile, drizzle } = newProfile(t);
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  let boot: string | undefined;
  return {
    profile,
    restart() { boot = 'darwin:' + randomUUID(); },
    async openCindy(meanwhile, beforeQuit, options) {
      const startup = await captureCutoverStartup(profile, true);
      assert.ok(startup && !('linux' in startup));
      await startAndQuit(profile, drizzle, (await openProductionCutover(profile, {
        ...startup, boot: { ...startup.boot, boot: boot ?? startup.boot.boot }, quietSinceBoot: true,
      }, async () => {
        const lock = new AbortController();
        return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
      }, async () => new Map()))!, meanwhile, beforeQuit, options);
    },
  };
}

async function windows(t: TestContext): Promise<Computer> {
  const { profile, drizzle } = newProfile(t);
  const file = join(profile, 'handover-reboot.sqlite');
  const boot = { boot: 'win32:v2:' + randomUUID(), machine: 'a'.repeat(64) };
  const store = new DatabaseSync(file);
  try {
    store.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    const stat = lstatSync(file, { bigint: true });
    store.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)').run(randomBytes(24).toString('hex'), boot.boot,
      recordedCutoverScope(profile), [stat.ino, stat.birthtimeNs].join('/'), 'local-v1', 1);
  } finally { store.close(); }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let started = Date.now() - 60_000;
  const ports: WindowsCutoverPorts = {
    async boot() { return { ...boot }; },
    async acquire() {
      const lock = new AbortController();
      return { singletonPid: 77, signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
    },
    async inspect() { return { bootType: 0, started, singleton: '234567', writers: [] }; },
  };
  return {
    profile,
    restart() {
      t.mock.timers.setTime(Date.now() + 600_000);
      boot.boot = 'win32:v2:' + randomUUID();
      started = Date.now() - 1000;
    },
    async openCindy(meanwhile, beforeQuit, options) {
      const startup = await captureCutoverStartup(profile, true, { enabled: true, ports });
      await startAndQuit(profile, drizzle, (await openProductionCutover(profile, startup))!, meanwhile, beforeQuit, options);
    },
  };
}

async function takenOver(computer: Computer) {
  await assert.rejects(computer.openCindy(), RESTART);
  computer.restart();
  await computer.openCindy();
  return computer;
}

const SERVICE_FOLDER = 'remote-desktop-service';
type Service = Awaited<ReturnType<typeof installedService>>;

async function installedService(t: TestContext, profile: string) {
  const rootDir = join(profile, SERVICE_FOLDER);
  const store = new VersionedDaemonStore(rootDir);
  const service = {
    versions: join(rootDir, 'versions'),
    async receive(version: string, running: string) {
      const sourceDir = mkdtempSync(join(tmpdir(), 'service-release-'));
      t.after(() => rmSync(sourceDir, { recursive: true, force: true }));
      writeFileSync(join(sourceDir, 'daemon.mjs'), `// ${version}`);
      await store.stageVersion({ version, sourceDir, expectedSha256: await computeDirectorySha256(sourceDir), runningVersion: running });
    },
    async switchFrom(running: string) { await store.activateStagedVersion(running); },
    async run(version: string) {
      const server = new RemoteDaemonServer({ rootDir, version, port: 0,
        initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
        adapter: { platform: 'darwin', canControl: async () => false, listDisplays: async () => [] } });
      await server.start({ requireMedia: false });
      await server.close();
    },
  };
  await store.ensureLayout();
  await service.receive('0.1.1', '0.0.0');
  await service.switchFrom('0.0.0');
  await service.run('0.1.1');
  await service.receive('0.1.2', '0.1.1');
  return service;
}

const SERVICE_CHANGES: ReadonlyArray<[string, (service: Service) => Promise<void>, (service: Service) => Promise<void>]> = [
  ['switches to the version it was holding back', async () => {}, service => service.switchFrom('0.1.1')],
  ['removes the version it no longer needs', async service => {
    await service.switchFrom('0.1.1');
    await service.run('0.1.2');
    await service.receive('0.1.3', '0.1.2');
    await service.switchFrom('0.1.2');
  }, async service => {
    assert.equal(fs.existsSync(join(service.versions, '0.1.1')), true);
    await service.run('0.1.3');
    assert.equal(fs.existsSync(join(service.versions, '0.1.1')), false);
  }],
  ['is still being copied', async service => writeAt(join(service.versions, '.staging-1', 'daemon.mjs'), 'first half'),
    async service => {
      writeFileSync(join(service.versions, '.staging-1', 'daemon.mjs'), 'first half, second half');
      writeFileSync(join(service.versions, '.staging-1', 'core.wasm'), 'another file');
    }],
];

for (const [name, start, skip] of [
  ['Mac', mac, process.platform !== 'darwin'],
  ['Windows', windows, process.platform === 'linux'],
] as const) {
  test(`${name}: after takeover, the user's own files may change between two starts`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    for (const folder of USER_FOLDERS) {
      writeFileSync(join(computer.profile, folder, 'notes.md'), 'edited while Cindy was closed');
      symlinkSync(join(computer.profile, 'gone'), join(computer.profile, folder, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      if (process.platform !== 'win32') execFileSync('mkfifo', [join(computer.profile, folder, 'pipe')]);
    }
    writeFileSync(join(computer.profile, 'owners/a/bots/b/workspace/AGENTS.md'), 'edited by the user');
    for (const folder of ['owners', 'owners/a/bots/b', 'owners/a/bots/b/workspace', 'cindy-versions/versions', 'cindy-versions/versions/v'])
      writeFileSync(join(computer.profile, folder, '.DS_Store'), 'Finder');
    await computer.openCindy();
    computer.restart();
    writeAt(join(computer.profile, 'owners/a/dialogues/2026-12-02/site/notes.md'), 'written before the first start of the day');
    await computer.openCindy();
  });

  for (const [change, before, whileClosed] of SERVICE_CHANGES) {
    test(`${name}: after takeover, a remote desktop service that ${change} while Cindy is closed needs no restart`, { skip }, async t => {
      const computer = await start(t);
      const service = await installedService(t, computer.profile);
      await before(service);
      await takenOver(computer);
      await whileClosed(service);
      await computer.openCindy();
      await service.run('0.1.2');
      writeFileSync(join(computer.profile, 'settings.json'), '{"changed":"together with the service"}');
      await assert.rejects(computer.openCindy(), RESTART);
      computer.restart();
      await service.run('0.1.2');
      await computer.openCindy();
    });
  }

  test(`${name}: after takeover, a service folder that is a link or a file is refused, and one elsewhere still counts`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    const folder = join(computer.profile, SERVICE_FOLDER);
    symlinkSync(join(computer.profile, 'owners'), folder, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(computer.openCindy(), REFUSED, 'link');
    rmSync(folder, { recursive: true });
    writeFileSync(folder, '');
    await assert.rejects(computer.openCindy(), REFUSED, 'file');
    rmSync(folder);
    computer.restart();
    await computer.openCindy();
    for (const other of [join('owners/a', SERVICE_FOLDER), 'remote-daemon']) {
      writeAt(join(computer.profile, other, 'state', 'note.json'), '{}');
      await assert.rejects(computer.openCindy(), RESTART, other);
      computer.restart();
      await computer.openCindy();
    }
  });

  test(`${name}: before takeover, a remote desktop service that updates itself still asks for another restart`, { skip }, async t => {
    const computer = await start(t);
    const service = await installedService(t, computer.profile);
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    await service.switchFrom('0.1.1');
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    await computer.openCindy();
  });

  test(`${name}: after takeover, a write to anything Cindy keeps still asks for a restart`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    for (const file of CINDY_FILES) {
      if (file.endsWith('.db')) {
        const db = new DatabaseSync(join(computer.profile, file));
        try { db.exec("INSERT INTO messages VALUES('from an old desktop')"); } finally { db.close(); }
      } else writeFileSync(join(computer.profile, file), '{"changed":true}');
      await assert.rejects(computer.openCindy(), RESTART, file);
      computer.restart();
      await computer.openCindy();
    }
  });

  test(`${name}: after takeover, opening an old desktop is noticed even if it only touched the user's files`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    const quit = await openOldDesktop(computer.profile);
    writeFileSync(join(computer.profile, USER_FOLDERS[0]!, 'notes.md'), 'written by an old desktop');
    quit();
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    await computer.openCindy();
  });

  test(`${name}: after takeover, a write during the start itself is noticed`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    for (const name of ['settings.json', 'owners/a/settings.json']) {
      const file = join(computer.profile, name);
      for (const moment of ['right after it was read', 'before the databases are locked', 'after the databases are locked']) {
        let written = false;
        const write = () => {
          assert.equal(written, false);
          written = true;
          writeFileSync(file, JSON.stringify({ moment }));
        };
        const stop = whenRead(t, file, () => { if (moment === 'right after it was read' && !written) write(); });
        try { await assert.rejects(computer.openCindy(now => { if (now === moment) write(); }), RESTART, moment); }
        finally { stop(); }
        assert.equal(written, true, moment);
        await assert.rejects(computer.openCindy(), RESTART, moment);
        computer.restart();
        await computer.openCindy();
      }
    }
  });

  test(`${name}: after takeover, a start reads the profile twice and a quit reads it once`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    let reads = 0;
    const stop = whenRead(t, join(computer.profile, 'owners/a/settings.json'), () => { reads++; });
    try {
      for (const restarted of [false, true]) {
        if (restarted) computer.restart();
        reads = 0;
        const readsBefore: number[] = [];
        await computer.openCindy(() => { readsBefore.push(reads); });
        assert.deepEqual([...readsBefore, reads], [1, 1, 3]);
      }
    } finally { stop(); }
  });

  test(`${name}: after takeover, quitting while a stop chosen in the remote desktop menu is being saved needs no restart`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    const { profile } = computer;
    const settings = join(profile, 'device-link-settings.json');
    const store = createDeviceLinkSettingsStore({
      getUserDataDir: () => profile, preserveUnreadable: true, getRemoteControlAccount: () => null,
      withAvailabilityPolicyMutation: async (_scope, run) => run(),
    });
    await computer.openCindy(undefined, async () => {
      writeAt(settings, JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }));
      writeAt(stopRequestPath(join(profile, 'remote-desktop-service')), 'stopped');
      const desktop = assembleHostRemoteDesktop({
        instanceId: randomUUID(), profileDir: profile, appDataDir: dirname(profile), region: 'global', adopted: true, unattended: false,
        held: false, settled: true, signedIn: null, leaving: null, platformClient: null,
        release: { packaged: true, version: '1.0.0', root: join(dirname(profile), 'app', 'resources', 'host') },
        request: async () => assert.fail(), fetch: async () => assert.fail(), activityChanged() {}, permissionsNeeded() {},
      })!;
      const saving = Promise.withResolvers<void>();
      desktop.bind({
        settings: () => store.readDeviceLinkSettings(), identityRefused: () => false, edgeConfig: async () => null,
        agentNetClient: () => null, connect() {},
        async turnOff() {
          saving.resolve();
          await fs.promises.readdir(profile);
          await store.writeDeviceLinkSetting('remoteDesktopEnabled', false);
        },
      });
      await saving.promise;
      await desktop.close(5_000);
      assert.equal(store.readDeviceLinkSettings().remoteDesktopEnabled, false);
    });
    await computer.openCindy();
    assert.equal(store.readDeviceLinkSettings().remoteDesktopEnabled, false);
  });

  test(`${name}: after takeover, an unknown entry elsewhere blocks the start until it is removed`, { skip }, async t => {
    const computer = await takenOver(await start(t));
    for (const name of ['my-notes', '.DS_Store']) {
      const link = join(computer.profile, name);
      symlinkSync(join(computer.profile, 'owners'), link, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(computer.openCindy(), REFUSED, name);
      computer.restart();
      await assert.rejects(computer.openCindy(), REFUSED, name);
      rmSync(link, { recursive: true });
      computer.restart();
      await computer.openCindy();
    }
  });

  test(`${name}: before takeover, a change to the user's files still asks for another restart`, { skip }, async t => {
    const computer = await start(t);
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    writeFileSync(join(computer.profile, USER_FOLDERS[0]!, 'notes.md'), 'edited before the first Host start');
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    await computer.openCindy();
  });

  test(`${name}: before takeover, a write during the first check stops the start before anything is handed over`, { skip }, async t => {
    const computer = await start(t);
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    const file = join(computer.profile, 'settings.json');
    let written = false;
    const stop = whenRead(t, file, () => {
      if (written) return;
      written = true;
      writeFileSync(file, '{"written":"while the profile was checked"}');
    });
    try { await assert.rejects(computer.openCindy(), RESTART); } finally { stop(); }
    assert.equal(written, true);
    assert.equal(isHostProfileAdopted(computer.profile), false);
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    await computer.openCindy();
  });

  test(`${name}: a takeover that was interrupted still checks the user's files`, { skip }, async t => {
    const computer = await start(t);
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    const busy = new Database(join(computer.profile, 'cindy-owner.db'));
    try {
      busy.exec('BEGIN IMMEDIATE');
      await assert.rejects(computer.openCindy(), { code: 'WRITER_STILL_RUNNING' });
    } finally { busy.close(); }
    assert.equal(isHostProfileAdopted(computer.profile), true);
    for (const edit of ['edited while the takeover was interrupted', 'edited again after the restart']) {
      writeFileSync(join(computer.profile, USER_FOLDERS[0]!, 'notes.md'), edit);
      await assert.rejects(computer.openCindy(), RESTART, edit);
      computer.restart();
    }
    await computer.openCindy();
  });

  test(`${name}: before takeover, single-link .DS_Store files are skipped during first takeover`, { skip }, async t => {
    const computer = await start(t);
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    for (const folder of ['owners', 'owners/a/bots/b', 'cindy-versions/versions', 'cindy-versions/versions/v'])
      writeFileSync(join(computer.profile, folder, '.DS_Store'), 'Finder before boot 2');
    await computer.openCindy(moment => {
      if (moment === 'before the databases are locked') writeFileSync(join(computer.profile, 'owners/a/.DS_Store'), 'Finder pass 1');
      if (moment === 'after the databases are locked') writeFileSync(join(computer.profile, 'owners/a/bots/.DS_Store'), 'Finder pass 2');
    });
    assert.equal(isHostProfileAdopted(computer.profile), true);
  });

  test(`${name}: before takeover, symlink and hard-linked .DS_Store still block takeover`, { skip }, async t => {
    const guarded = await start(t);
    const link = join(guarded.profile, 'owners', '.DS_Store');
    symlinkSync(join(guarded.profile, 'settings.json'), link);
    await assert.rejects(guarded.openCindy(), REFUSED, 'symlink .DS_Store');
    rmSync(link);

    await assert.rejects(guarded.openCindy(), RESTART);
    guarded.restart();
    linkSync(join(guarded.profile, 'settings.json'), link);
    await assert.rejects(guarded.openCindy(), { ...RESTART, reason: 'fingerprint-changed' }, 'hard-linked .DS_Store');
    rmSync(link);

    const customHardLink = join(guarded.profile, 'cindy-versions/versions/v', '.DS_Store');
    linkSync(join(guarded.profile, 'settings.json'), customHardLink);
    await assert.rejects(guarded.openCindy(), REFUSED, 'hard-linked .DS_Store inside cindy-versions');
    rmSync(customHardLink);
  });

  test(`${name}: first takeover Pass-2 failure closes WAL locks before recording witness so one reboot completes takeover`, { skip }, async t => {
    const computer = await start(t);
    const db = new DatabaseSync(join(computer.profile, 'cindy-owner.db'));
    try {
      db.exec("PRAGMA journal_mode=WAL; INSERT INTO messages VALUES('wal-seed');");
    } finally { db.close(); }
    await assert.rejects(computer.openCindy(), { ...RESTART, reason: 'witness-missing-or-same-boot' });
    computer.restart();
    let sawWalShm = false;
    await assert.rejects(computer.openCindy(moment => {
      if (moment === 'after the databases are locked') {
        sawWalShm = Boolean(lstatSync(join(computer.profile, 'cindy-owner.db-shm'), { throwIfNoEntry: false }));
        writeFileSync(join(computer.profile, 'settings.json'), '{"changed":"during-pass-2"}');
      }
    }), { ...RESTART, reason: 'recheck-fingerprint' });
    assert.equal(sawWalShm, true, 'WAL -shm exists while fenceDatabases holds the lock');
    assert.equal(isHostProfileAdopted(computer.profile), true);
    assert.equal(lstatSync(join(computer.profile, 'cindy-owner.db-shm'), { throwIfNoEntry: false }), undefined,
      'WAL -shm is closed before the post-close witness is recorded');
    computer.restart();
    await computer.openCindy();
  });

  test(`${name}: recording a witness before closing WAL database locks forces an extra reboot on the next boot`, { skip }, async t => {
    const computer = await start(t);
    const db = new DatabaseSync(join(computer.profile, 'cindy-owner.db'));
    try {
      db.exec("PRAGMA journal_mode=WAL; INSERT INTO messages VALUES('wal-seed');");
    } finally { db.close(); }
    await assert.rejects(computer.openCindy(), RESTART);
    computer.restart();
    let recordedBeforeClose = false;
    await assert.rejects(computer.openCindy(async (moment, cutover) => {
      if (moment === 'after the databases are locked') {
        writeFileSync(join(computer.profile, 'settings.json'), '{"changed":"before-lock-close"}');
        assert.ok(lstatSync(join(computer.profile, 'cindy-owner.db-shm'), { throwIfNoEntry: false }),
          'WAL -shm must still exist while database locks are open');
        await cutover.rememberRestartWitness!(false);
        recordedBeforeClose = true;
      }
    }, undefined, { suppressPostCloseWitness: true }), { ...RESTART, reason: 'recheck-fingerprint' });
    assert.equal(recordedBeforeClose, true);
    assert.equal(lstatSync(join(computer.profile, 'cindy-owner.db-shm'), { throwIfNoEntry: false }), undefined);
    computer.restart();
    await assert.rejects(computer.openCindy(), { ...RESTART, reason: 'fingerprint-changed' },
      'pre-close witness hashed transient -shm and forces an extra reboot');
    computer.restart();
    await computer.openCindy();
  });

  if (name === 'Mac') {
    test('Mac: Pass-2 WRITER_RESTART_REQUIRED after clean shutdown clears clean_exit alongside updating reboot witness', { skip }, async t => {
      const computer = await takenOver(await start(t));
      const receiptPath = join(computer.profile, 'handover-reboot.sqlite');
      const beforeDb = new DatabaseSync(receiptPath, { readOnly: true });
      try {
        assert.equal((beforeDb.prepare('SELECT count(*) AS count FROM clean_exit').get() as { count: number }).count, 1);
      } finally { beforeDb.close(); }

      await assert.rejects(computer.openCindy(moment => {
        if (moment === 'after the databases are locked') {
          writeFileSync(join(computer.profile, 'settings.json'), '{"changed":"during-clean-restart-pass-2"}');
        }
      }), { ...RESTART, reason: 'recheck-fingerprint' });

      const afterDb = new DatabaseSync(receiptPath, { readOnly: true });
      try {
        assert.equal((afterDb.prepare('SELECT count(*) AS count FROM clean_exit').get() as { count: number }).count, 0);
        assert.ok(afterDb.prepare('SELECT boot FROM reboot WHERE id=1').get());
      } finally { afterDb.close(); }
    });
  }
}
