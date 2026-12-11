import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withRegistration, type Instance, type RecoveryPorts } from './aqua-registration.mts';
import { inventory } from './verify-candidate.mts';
import { recoveryJob } from './aqua-controller.mts';

const instance: Instance = { pid: 4321, started: 'synthetic-start', instanceId: 'synthetic-instance' };
function fixture(root: string) {
  const home = path.join(root, 'login');
  const agents = path.join(home, 'Library/LaunchAgents');
  const state = path.join(root, 'controller');
  const bundle = path.join(root, 'copy');
  const job = path.join(root, 'synthetic-job');
  const ports: RecoveryPorts = {
    async lookup() { return fs.existsSync(job) ? JSON.parse(fs.readFileSync(job, 'utf8')) : null; },
    async stop(expected) {
      const current = await this.lookup('');
      assert(current);
      assert.deepEqual(expected, current.instance);
      fs.writeFileSync(job, JSON.stringify({ ...current, instance: null }));
      return { stopping: true };
    },
    async waitForExit() { assert.equal((await this.lookup(''))?.instance, null); },
    async bootout() { fs.unlinkSync(job); },
    async resourcesReleased() { return !fs.existsSync(job); },
  };
  return { home, agents, state, bundle, job, ports };
}

const [mode, root, run] = process.argv.slice(2);
if (mode === 'crash-bootstrap' || mode === 'crash-bootout' || mode === 'crash-restart' || mode === 'crash-during-stop') {
  const f = fixture(root);
  await withRegistration(f.state, f.home, async journal => {
    const plist = await journal.prepare(run, f.bundle, (await inventory(f.bundle)).digest, '<synthetic/>');
    fs.writeFileSync(f.job, JSON.stringify({ plist, argv: [path.join(f.bundle, 'cindy-host'), 'serve'], uid: process.getuid!(), instance }));
    if (mode === 'crash-bootstrap') process.kill(process.pid, 'SIGKILL');
    journal.record(instance);
    if (mode === 'crash-restart' || mode === 'crash-during-stop') {
      journal.expectRestart(instance, 'login', 1);
      const replacement = { pid: 4322, started: 'second-start', instanceId: 'second-instance' };
      const restart = async (): Promise<never> => {
        fs.writeFileSync(f.job, JSON.stringify({ ...await f.ports.lookup(''), domain: 'login', launches: 2, lastExit: 42, instance: replacement }));
        process.kill(process.pid, 'SIGKILL');
        throw new Error('Controller survived');
      };
      if (mode === 'crash-during-stop') await journal.recover({ ...f.ports, stop: restart });
      await restart();
    }
    await journal.recover({ ...f.ports, bootout: async () => { process.kill(process.pid, 'SIGKILL'); } });
  });
} else {
  test('controller recovery preserves an unrelated job and resumes both interrupted cleanup stages', async t => {
    for (const [fault, replacement] of [
      ['crash-restart', 'none'], ['crash-during-stop', 'none'], ['crash-restart', 'extra-launch'],
      ['crash-restart', 'wrong-domain'], ['crash-restart', 'wrong-exit'],
      ['crash-bootstrap', 'none'], ['crash-bootout', 'none'], ['crash-bootstrap', 'logged-out'], ['crash-bootstrap', 'plist'],
      ['crash-bootstrap', 'package'], ['crash-bootout', 'pid'], ['crash-bootstrap', 'stop'],
    ]) {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-aqua-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const f = fixture(root);
      for (const dir of [f.agents, f.state, f.bundle]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const run = randomUUID();
      const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), fault, root, run],
        { timeout: 20_000, encoding: 'utf8' });
      assert.equal(result.signal, 'SIGKILL', result.stderr);
      const plist = path.join(f.agents, 'app.cindy.host.qualification.' + run + '.plist');
      const other = path.join(f.agents, 'app.cindy.host.plist');
      fs.writeFileSync(other, 'existing-service');
      if (replacement === 'extra-launch') fs.writeFileSync(f.job, JSON.stringify({ ...await f.ports.lookup(''), launches: 3 }));
      if (replacement === 'wrong-domain') fs.writeFileSync(f.job, JSON.stringify({ ...await f.ports.lookup(''), domain: 'other' }));
      if (replacement === 'wrong-exit') fs.writeFileSync(f.job, JSON.stringify({ ...await f.ports.lookup(''), lastExit: 1 }));
      if (replacement === 'plist') {
        fs.unlinkSync(plist);
        fs.writeFileSync(plist, '<replacement/>');
      } else if (replacement === 'package') fs.writeFileSync(path.join(f.bundle, 'changed'), 'changed');
      else if (replacement === 'pid') {
        fs.writeFileSync(f.job, JSON.stringify({ ...await f.ports.lookup(''), instance: { ...instance, started: 'new' } }));
      } else if (replacement === 'stop') f.ports.stop = async () => ({ stopping: false });
      const before = fs.readFileSync(f.job);
      if (replacement === 'logged-out') {
        fs.unlinkSync(f.job);
        f.ports.lookup = async () => recoveryJob({ domain: null, loaded: false, pid: NaN, host: null, launches: NaN,
          lastExit: null, endpointPresent: false, ownerLocked: false, processCount: 0, plist, argv: [] }, process.getuid!());
        f.ports.stop = async () => assert.fail('Cannot stop an absent job');
        f.ports.bootout = async () => assert.fail('Cannot boot out an absent domain');
      }
      const recover = () => withRegistration(f.state, f.home, j => j.recover(f.ports));
      if (replacement === 'none' || replacement === 'logged-out') {
        await recover();
        await recover();
        assert(!fs.existsSync(plist) && !fs.existsSync(f.job));
      } else {
        await assert.rejects(recover);
        assert.deepEqual(fs.readFileSync(f.job), before);
        assert(fs.existsSync(plist));
        await assert.rejects(withRegistration(f.state, f.home, j => j.prepare(randomUUID(), f.bundle, '', '')), /Recovery pending/);
      }
      assert.equal(fs.readFileSync(other, 'utf8'), 'existing-service');
    }
  });
}
