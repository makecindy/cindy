import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createLlamaCppService } from '../../../desktop/src/main/local-model-runtime/llamaCppService.js';
import { createWindowsLlamaRecovery } from '../../../desktop/src/main/local-model-runtime/windowsLlamaRecovery.js';
import { visitWindowsListener, type VisitWindowsListener } from '../../../desktop/src/main/local-model-runtime/windowsLlamaListener.js';

const saved = { pid: 123, created: '134012345678901234' };
const owner = { version: 1, port: 1, token: 'fixture-only' };
const record = { identity: owner, windowsListener: saved };
const signal = new AbortController().signal;

async function bind(server = createServer(), port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) };
}

for (const scenario of ['legacy', 'live owner', 'owner port reused', 'different pid', 'pid reused', 'access denied', 'initial hold', 'hold', 'match'] as const) {
  test('a contested listener is reclaimed only with confirmed ownership: ' + scenario, async () => {
    let probes = 0, visits = 0, terminations = 0;
    const visit: VisitWindowsListener = async (port, pid, _signal, authorize) => {
      assert.equal(port, 2345);
      assert.equal(pid, saved.pid);
      visits++;
      if (scenario === 'access denied') throw new Error('PORT_CONFLICT');
      const actual = { pid: scenario === 'different pid' ? 456 : pid,
        created: scenario === 'pid reused' ? '134012345678901235' : saved.created };
      await authorize!(actual);
      terminations++;
      return actual;
    };
    const windows = createWindowsLlamaRecovery(visit, async () => {
      probes++;
      return scenario !== 'live owner' && !(scenario === 'owner port reused' && probes === 2);
    });
    const operation = windows.reclaim(2345, scenario === 'legacy' ? { identity: owner } : record, signal, () => {
      if (scenario === 'initial hold' || (scenario === 'hold' && visits)) throw Error('HELD');
    });
    if (scenario === 'match') await operation;
    else await assert.rejects(operation, scenario.endsWith('hold') ? /HELD/ : /PORT_CONFLICT/);
    assert.equal(terminations, scenario === 'match' ? 1 : 0);
    if (scenario === 'legacy' || scenario === 'live owner' || scenario === 'initial hold') assert.equal(visits, 0);
  });
}

test('a real loopback owner socket prevents inspection even when the record otherwise matches', async t => {
  const ownerEndpoint = await bind(createServer(socket => socket.end()));
  t.after(ownerEndpoint.close);
  const windows = createWindowsLlamaRecovery(async () => { throw Error('unexpected inspection'); });
  await assert.rejects(windows.reclaim(2345, { ...record, identity: { ...owner, port: ownerEndpoint.port } }, signal, () => {}), /PORT_CONFLICT/);
});

test('Host startup recovers under the startup lock and persists the identity of the replacement', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'llama-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'llamacpp-runtime');
  await mkdir(root);
  const bin = path.join(root, 'fixture');
  await writeFile(bin, '#!' + process.execPath + "\nrequire('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1')\n", { mode: 0o700 });
  await writeFile(path.join(root, 'current.json'), JSON.stringify({ binary: 'fixture', version: 'fixture' }));
  const occupied = await bind();
  t.after(() => occupied.close().catch(() => {}));
  const proof = await bind();
  await proof.close();
  const oldRecord = { ...record, identity: { ...owner, port: proof.port } };
  await writeFile(path.join(root, 'server-owner.json'), JSON.stringify(oldRecord));
  let kills = 0;
  let capturedPid: number | undefined;
  const windows = createWindowsLlamaRecovery(async (port, pid, _signal, authorize) => {
    assert.equal(port, occupied.port);
    assert.ok((await readdir(root)).includes('server-start.lock'));
    if (authorize) {
      await authorize(saved);
      await occupied.close();
      kills++;
    } else {
      const initial = JSON.parse(await readFile(path.join(root, 'server-owner.json'), 'utf8'));
      assert.notDeepEqual(initial.identity, oldRecord.identity);
      assert.equal(initial.windowsListener, undefined);
      capturedPid = pid;
    }
    return { pid, created: saved.created };
  });
  const service = createLlamaCppService(dir, undefined, undefined, occupied.port, windows);
  t.after(() => service.dispose());
  await service.start();
  assert.equal(kills, 1);
  const written = JSON.parse(await readFile(path.join(root, 'server-owner.json'), 'utf8'));
  assert.ok(written.windowsListener.pid > 0);
  assert.equal(written.windowsListener.pid, capturedPid);
  assert.equal(written.windowsListener.created, saved.created);
  assert.equal(written.identity.version, 1);
});

async function windowsChild(t: TestContext, port = 0) {
  const source = "const s=require('node:net').createServer(c=>c.end());s.listen(Number(process.argv[1]),'127.0.0.1',()=>process.send(s.address().port));process.on('message',()=>s.close(()=>process.send('closed')))";
  const child = spawn(process.execPath, ['-e', source, String(port)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exit; });
  const [boundPort] = await once(child, 'message');
  return { child, port: Number(boundPort), pid: child.pid!, exit };
}

test('Windows checks the OS listener twice on the same handle when the port moves', { skip: process.platform !== 'win32', timeout: 55_000 }, async t => {
  const first = await windowsChild(t);
  const windows = createWindowsLlamaRecovery();
  const identity = await windows.capture(first.port, first.pid, signal);
  assert.ok(identity);
  const closedOwner = await bind();
  await closedOwner.close();
  const proof = { ...owner, port: closedOwner.port };
  await assert.rejects(windows.reclaim(first.port, { identity: proof, windowsListener: { ...identity, created: '1' } }, signal, () => {}), /PORT_CONFLICT/);
  let second: Awaited<ReturnType<typeof windowsChild>> | undefined;
  await assert.rejects(visitWindowsListener(first.port, first.pid, signal, async () => {
    const closed = once(first.child, 'message');
    first.child.send('close');
    await closed;
    second = await windowsChild(t, first.port);
  }), /PORT_CONFLICT/);
  assert.ok(second);
  assert.equal(first.child.exitCode, null);
  const replacement = await windows.capture(second.port, second.pid, signal);
  assert.ok(replacement);
  await windows.reclaim(second.port, { identity: proof, windowsListener: replacement }, signal, () => {});
  await second.exit;
  assert.equal(first.child.exitCode, null);
});
