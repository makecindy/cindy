import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inventory } from './verify-candidate.mts';

export type Instance = { pid: number; started: string; instanceId: string };
type Job = { plist: string; argv: string[]; uid: number; instance: Instance | null; domain: string | null; launches: number; lastExit: number | null };
export type RecoveryPorts = {
  lookup(label: string): Promise<Job | null>;
  stop(expected: Instance): Promise<{ stopping: boolean }>;
  waitForExit(expected: Instance): Promise<void>;
  bootout(label: string): Promise<void>;
  resourcesReleased(): Promise<boolean>;
};
type Receipt = {
  run: string; label: string; uid: number; home: string; agents: string; bundle: string; bundleDigest: string;
  restart?: { domain: string; launches: number };
  plist: string; argv: string[]; dirs: string[]; bundleDirs: string[]; inode: string; plistDigest: string; instance: Instance | null;
};
const identity = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join(':');
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function directoryChain(dir: string): string[] {
  assert.equal(fs.realpathSync(dir), dir, 'Directory resolution changed');
  const result: string[] = [];
  for (let next = dir;; next = path.dirname(next)) {
    const stat = fs.lstatSync(next, { bigint: true });
    assert(stat.isDirectory());
    result.push(identity(stat));
    if (next === path.dirname(next)) return result;
  }
}

function syncDir(dir: string) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeFile(file: string, data: string) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function inspect(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    assert(stat.isFile() && stat.uid === BigInt(process.getuid!()));
    return { inode: identity(stat), plistDigest: digest(fs.readFileSync(fd)) };
  } finally { fs.closeSync(fd); }
}

function checkPrivate(dir: string) {
  directoryChain(dir);
  const stat = fs.statSync(dir);
  assert(stat.uid === process.getuid!() && (stat.mode & 0o077) === 0, 'Private controller directory required');
}

export async function withRegistration<T>(state: string, home: string, action: (session: {
  prepare(run: string, bundle: string, bundleDigest: string, xml: string): Promise<string>;
  expectRestart(instance: Instance, domain: string | null, launches: number): void;
  record(instance: Instance): void;
  recover(ports: RecoveryPorts): Promise<void>;
}) => Promise<T>) {
  checkPrivate(state);
  const uid = process.getuid!();
  const agents = path.join(home, 'Library', 'LaunchAgents');
  const dirs = () => [...directoryChain(state), ...directoryChain(agents)];
  const journal = new DatabaseSync(path.join(state, 'registration.sqlite'));
  try {
    journal.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY CHECK(id=1), receipt TEXT NOT NULL)');
    const lock = new DatabaseSync(path.join(state, 'controller.sqlite'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      function read() {
        const row = journal.prepare('SELECT receipt FROM pending WHERE id=1').get();
        if (!row) return null;
        const r = JSON.parse(String(row.receipt)) as Receipt;
        assert.match(r.run, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
        assert.equal(r.label, 'app.cindy.host.qualification.' + r.run);
        assert.equal(r.plist, path.join(agents, r.label + '.plist'));
        assert(r.uid === uid && home === r.home && agents === r.agents && fs.statSync(home).uid === uid);
        assert.deepEqual(r.dirs, dirs());
        assert.deepEqual(r.argv, [path.join(r.bundle, 'cindy-host'), 'serve']);
        return r;
      }
      const save = (r: Receipt) => journal.prepare('INSERT OR REPLACE INTO pending VALUES (1,?)').run(JSON.stringify(r));
      const staged = (run: string) => path.join(state, run + '.plist');
      async function confirmFiles(r: Receipt) {
        assert.deepEqual(directoryChain(r.bundle), r.bundleDirs, 'Package directory changed');
        assert.equal((await inventory(r.bundle)).digest, r.bundleDigest, 'Package changed');
        if (fs.lstatSync(r.plist, { throwIfNoEntry: false })) {
          assert.deepEqual(inspect(r.plist), { inode: r.inode, plistDigest: r.plistDigest }, 'Published file changed');
          return true;
        }
        return false;
      }
      return await action({
        async prepare(run, bundle, expected, xml) {
          assert(!read(), 'Recovery pending');
          assert.match(run, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
          const label = 'app.cindy.host.qualification.' + run;
          const plist = path.join(agents, label + '.plist');
          assert.equal(fs.statSync(home).uid, uid);
          assert.equal(fs.statSync(agents).uid, uid);
          assert(!fs.lstatSync(plist, { throwIfNoEntry: false }));
          assert.equal(fs.realpathSync(bundle), bundle);
          assert.equal((await inventory(bundle)).digest, expected);
          writeFile(staged(run), xml);
          syncDir(state);
          save({ run, label, home, agents, plist, bundle, uid, dirs: dirs(), bundleDirs: directoryChain(bundle), bundleDigest: expected,
            argv: [path.join(bundle, 'cindy-host'), 'serve'], instance: null, ...inspect(staged(run)) });
          syncDir(state);
          fs.linkSync(staged(run), plist);
          syncDir(agents);
          return plist;
        },
        expectRestart({ pid, started, instanceId }, domain, launches) {
          const r = read();
          assert(r && domain && Number.isSafeInteger(launches) && launches > 0);
          assert.deepEqual(r.instance, { pid, started, instanceId });
          save({ ...r, restart: { domain, launches } });
        },
        record({ pid, started, instanceId }) {
          const instance = { pid, started, instanceId };
          const r = read();
          assert(r && Number.isSafeInteger(instance.pid) && instance.pid > 1 && instance.started && instance.instanceId);
          save({ ...r, instance, restart: undefined });
        },
        async recover(ports) {
          const r = read();
          if (!r) return;
          async function job() {
            const present = await confirmFiles(r!);
            const current = await ports.lookup(r!.label);
            if (current) {
              assert(present && current.uid === uid && current.plist === r!.plist, 'Ambiguous job ownership');
              assert.deepEqual(current.argv, r!.argv);
            }
            return current;
          }
          const current = await job();
          if (current?.instance) {
            const previous = r.instance, next = current.instance;
            const requested = r.restart && previous && current.domain === r.restart.domain && current.lastExit === 42
              && current.launches === r.restart.launches + 1 && next.pid !== previous.pid
              && next.started !== previous.started && next.instanceId !== previous.instanceId;
            if (r.instance && !requested) assert.deepEqual(current.instance, r.instance, 'Process identity changed');
            save({ ...r, instance: current.instance, restart: requested ? undefined : r.restart });
            assert.equal((await ports.stop(current.instance)).stopping, true);
            await ports.waitForExit(current.instance);
          }
          const stopped = await job();
          assert(!stopped?.instance, 'Service still running');
          if (stopped) await ports.bootout(r.label);
          assert(!(await job()) && await ports.resourcesReleased(), 'Cleanup unconfirmed');
          if (await confirmFiles(r)) { fs.unlinkSync(r.plist); syncDir(agents); }
          const retained = staged(r.run);
          if (fs.lstatSync(retained, { throwIfNoEntry: false })) {
            assert.deepEqual(inspect(retained), { inode: r.inode, plistDigest: r.plistDigest });
            fs.unlinkSync(retained); syncDir(state);
          }
          journal.exec('DELETE FROM pending WHERE id=1');
        },
      });
    } finally { lock.close(); }
  } finally { journal.close(); }
}
