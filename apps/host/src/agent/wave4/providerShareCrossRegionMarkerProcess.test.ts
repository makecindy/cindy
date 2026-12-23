import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createCrossRegionMarkerStore, nodeCrossRegionMarkerFs,
} from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { crossRegionParityShare } from '../../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { createHostCrossRegionReceived } from './providerShareCrossRegionHostCore.ts';

const A = 'a'.repeat(64);

for (const stage of ['half-written', 'before-rename'] as const) {
  test(`a writer killed ${stage} leaves the previous marker file intact and a restarted Host reads and extends it`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cross-region-process-'));
    const children: ChildProcess[] = [];
    t.after(() => { for (const child of children) child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
    const file = path.join(dir, 'remote-agent', 'provider-share-regions.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = JSON.stringify({ version: 1, accounts: { [A]: ['global'] }, emptyAccounts: {}, keep: 1 });
    fs.writeFileSync(file, original);
    const child = fork(fileURLToPath(new URL('../../test-support/cross-region-marker-writer.ts', import.meta.url)), [file, stage, A, 'cn'], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      execArgv: ['--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    const [message] = await once(child, 'message');
    assert.equal(message, 'mid-write');
    assert.equal(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')).length, 1);
    child.kill('SIGKILL');
    await once(child, 'exit');
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    const store = createCrossRegionMarkerStore({ file: () => file, fs: nodeCrossRegionMarkerFs, preserve: true });
    assert.deepEqual(store.read(A), { present: ['global'], confirmedEmpty: [] });
    let changed = 0;
    const restarted = createHostCrossRegionReceived({
      account: () => A, epoch: () => 'after-restart', peerRegion: () => 'cn',
      readPeerList: async () => ({ shares: [crossRegionParityShare('c1', 'cn')], credentialPresent: true }),
      markerFile: () => file, changed: () => { changed++; },
    });
    await restarted.refresh('cn');
    assert.equal(changed, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, accounts: { [A]: ['global', 'cn'] }, emptyAccounts: {}, keep: 1 });
    assert.deepEqual(restarted.markerState(), { present: ['global', 'cn'], confirmedEmpty: [] });
    assert.equal(restarted.hasUnconfirmedReceivedList(), false);
  });
}

test('an unreadable marker file survives a Host restart untouched, and the list is still served', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cross-region-process-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'remote-agent', 'provider-share-regions.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"version":1,"accounts":{"' + A.slice(0, 10));
  for (const run of [1, 2]) {
    const warnings: string[] = [];
    const host = createHostCrossRegionReceived({
      account: () => A, epoch: () => 'run-' + run, peerRegion: () => 'cn',
      readPeerList: async () => ({ shares: [], credentialPresent: false }),
      markerFile: () => file, changed: () => {}, log: { warn: message => { warnings.push(message); } },
    });
    await host.refresh('cn');
    assert.equal(host.absenceConfirmed('cn', 'anything'), true);
    assert.equal(host.markerState(), null);
    assert.deepEqual(warnings, ['cross-region marker write failed']);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"accounts":{"' + A.slice(0, 10));
  }
});
