import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PluginMarketLedger, LEDGER_PENDING_FILE, type PluginMarketInstallationRecord } from '../../../desktop/src/main/plugin-market/ledger.ts';

const worker = fileURLToPath(new URL('../test-support/marketLedgerWriter.ts', import.meta.url));
function record(id: string, version: string): PluginMarketInstallationRecord {
  return { ghostId: id, pluginId: 'market-' + id, version, releaseId: 'release-' + version,
    updatedAt: '2026-01-01T00:00:00Z', sha256: 'a'.repeat(64), namespace: null,
    scope: 'public', source: 'market', organizationId: null, installed: true };
}
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-writers-'));
  const file = path.join(root, 'ledger.v1.json');
  const older = record('other', '1.0.0');
  const next = { ...older, version: '2.0.0', releaseId: 'release-2', rawManifestSha256: 'b'.repeat(64) };
  const removed = record('original', '1.0.0');
  const ledger = new PluginMarketLedger(file);
  ledger.upsertInstallation(removed);
  ledger.upsertInstallation(older);
  ledger.markRemovedRecord(older, 'owner');
  ledger.upsertInstallation(older);
  const siblings = { ...record('original', '3.0.0'), pluginId: 'org-install', scope: 'organization' as const,
    namespace: 'acme', organizationId: 'acme' };
  ledger.upsertInstallation(siblings);
  const children: Array<{ child: ChildProcessWithoutNullStreams; exited: Promise<unknown[]> }> = [];
  function start(action: 'remove' | 'install', barrier: string) {
    const child = spawn(process.execPath, [...process.execArgv, worker, file, action, barrier,
      JSON.stringify(action === 'remove' ? removed : next)], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = once(child, 'close');
    let errors = '';
    child.stderr.on('data', text => { errors += text; });
    const result = { child, exited, async event() {
      const line = await lines.next();
      assert.equal(line.done, false, errors);
      return line.value;
    } };
    children.push(result);
    return result;
  }
  t.after(async () => {
    for (const { child } of children) { child.stdin.end(); child.kill(); }
    await Promise.all(children.map(({ exited }) => exited));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function verify() {
    const current = new PluginMarketLedger(file);
    assert.deepEqual(current.installationForPlugin(next), next);
    assert.equal(current.installationForPlugin(removed)?.installed, false);
    assert.deepEqual(current.installationForPlugin(siblings), siblings);
    assert.deepEqual(current.read().defaultInstallOptOuts, { owner: [removed.pluginId] });
    assert.equal(fs.existsSync(path.join(root, LEDGER_PENDING_FILE)), false);
  }
  return { start, verify, next, removed, file, root };
}

for (const firstAction of ['remove', 'install'] as const) {
  test('market ledger serializes independent writers with ' + firstAction + ' first', { timeout: 30_000 }, async t => {
    const f = fixture(t);
    const first = f.start(firstAction, 'snapshot');
    assert.equal(await first.event(), 'paused');
    const second = f.start(firstAction === 'remove' ? 'install' : 'remove', 'contend');
    assert.equal(await second.event(), 'blocked');
    first.child.stdin.end('release');
    assert.equal(await first.event(), 'done');
    assert.equal(await second.event(), 'done');
    assert.equal((await first.exited)[0], 0);
    assert.equal((await second.exited)[0], 0);
    f.verify();
  });
}

test('a killed market writer leaves one readable snapshot for the next writer', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const first = f.start('install', 'publication');
  assert.equal(await first.event(), 'paused');
  first.child.kill('SIGKILL');
  first.child.stdin.end();
  await first.exited;
  const pending = path.join(f.root, LEDGER_PENDING_FILE);
  const bytes = fs.readFileSync(pending);
  const ledger = new PluginMarketLedger(f.file);
  assert.deepEqual(ledger.installationForLocalUninstall(f.next), f.next);
  assert.deepEqual(fs.readFileSync(pending), bytes);
  const second = f.start('remove', 'none');
  assert.equal(await second.event(), 'done');
  assert.equal((await second.exited)[0], 0);
  f.verify();
});
