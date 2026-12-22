import assert from 'node:assert/strict';
import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HistoryWriteIsolation, physicalHistoryDirectory } from './history-write-isolation.js';

async function message(child: ChildProcess, expected: string) {
  await new Promise<void>((resolve, reject) => {
    function exit(code: number | null) { cleanup(); reject(new Error('Holder exited early: ' + code)); }
    function received(value: unknown) { cleanup(); if (value === expected) resolve(); else reject(new Error(String(value))); }
    function cleanup() { child.off('exit', exit); child.off('message', received); }
    child.once('exit', exit).once('message', received);
  });
}

test('a late Git write remains isolated across route bail and Host exit until both proofs agree', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'history-isolation-'));
  let successor: HistoryWriteIsolation | undefined;
  const children: ChildProcess[] = [];
  t.after(async () => {
    successor?.close();
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (args: string[], input?: string) => execFileSync('git', ['-C', root, ...args], { input, encoding: 'utf8' }).trim();
  git(['init', '--quiet']);
  const object = git(['hash-object', '--stdin'], 'final\n');
  const alias = fs.mkdtempSync(path.join(os.tmpdir(), 'history-other-session-'));
  t.after(() => fs.rmSync(alias, { recursive: true, force: true }));
  fs.symlinkSync(root, path.join(alias, 'work'), 'junction');
  const target = physicalHistoryDirectory(path.join(alias, 'work'));
  const otherTarget = physicalHistoryDirectory(alias);
  const operation = randomUUID();
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const holder = fork(fileURLToPath(new URL('../test-support/history-write-holder.ts', import.meta.url)), [root, operation], {
    cwd, execArgv: ['--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  children.push(holder);
  await message(holder, 'claimed');
  const writer = spawn('git', ['-C', root, 'hash-object', '-w', '--stdin'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const finished = once(writer, 'exit');
  children.push(writer);
  const bailed = message(holder, 'bailed');
  holder.send('bail');
  await bailed;
  const replacement = new HistoryWriteIsolation(path.join(root, 'isolation.db'));
  try {
    assert.equal(replacement.pending(target), operation);
    assert.throws(() => replacement.claim('replacement', { resources: [target], executor: 'graph', baseline: 'old' }), /pending/);
  } finally { replacement.close(); }
  const exited = once(holder, 'exit');
  holder.send('exit');
  assert.equal((await exited)[0], 73);
  const reopened = new HistoryWriteIsolation(path.join(root, 'isolation.db'));
  successor = reopened;
  const claim = (resource: string) => reopened.claim(randomUUID(), { resources: [resource], executor: 'next', baseline: 'verified' });
  assert.equal(successor.pending(target), operation);
  claim(otherTarget);
  let checks = 0;
  const verify = {
    terminated: async () => writer.exitCode !== null,
    consistent: async () => {
      checks++;
      return fs.existsSync(path.join(root, 'projection')) && git(['cat-file', '-p', object]) === 'final';
    },
  };
  assert.equal(fs.existsSync(path.join(root, 'projection')), false);
  assert.equal(await successor.reconcile(operation, verify), false);
  assert.equal(checks, 0);
  assert.throws(() => claim(target), /pending/);
  writer.stdin.end('final\n');
  assert.equal((await finished)[0], 0);
  assert.equal(git(['cat-file', '-p', object]), 'final');
  assert.equal(await successor.reconcile(operation, verify), false);
  assert.throws(() => claim(target), /pending/);
  fs.writeFileSync(path.join(root, 'projection'), object);
  assert.equal(await successor.reconcile(operation, verify), true);
  assert.equal(checks, 2);
  claim(target);
  assert.notEqual(successor.pending(target), operation);
});

test('a conflict on the last physical target leaves the other targets available', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'history-targets-'));
  const ledger = new HistoryWriteIsolation(path.join(root, 'resources.db'));
  t.after(() => { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const target = { executor: 'native-source', baseline: 'turn-1' };
  ledger.claim('a', { ...target, resources: ['source'] });
  assert.throws(() => ledger.claim('b', { ...target, resources: ['child', 'source'] }), /pending/);
  assert.equal(ledger.pending('child'), undefined);
  assert.equal(ledger.pending('source'), 'a');
});

test('only one recovery owner verifies the claim before releasing its targets', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'history-verification-'));
  const file = path.join(root, 'resources.db');
  const first = new HistoryWriteIsolation(file);
  const second = new HistoryWriteIsolation(file);
  t.after(() => { second.close(); first.close(); fs.rmSync(root, { recursive: true, force: true }); });
  first.claim('old', { resources: ['target'], executor: 'writer', baseline: 'before' });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const verification = first.reconcile('old', {
    terminated: async () => { started.resolve(); await resume.promise; return true; },
    consistent: async () => true,
  });
  await started.promise;
  try {
    assert.equal(await second.reconcile('old', { terminated: async () => true, consistent: async () => true }), false);
    assert.equal(second.pending('target'), 'old');
    second.claim('other', { resources: ['other'], executor: 'other', baseline: 'independent' });
    const evidence: string[] = [];
    assert.equal(await second.reconcile('other', {
      terminated: async claim => { evidence.push('terminated:' + claim.execution); return true; },
      consistent: async claim => { evidence.push('consistent:' + claim.execution); return true; },
    }), true);
    assert.deepEqual(evidence, ['terminated:other', 'consistent:other']);
    assert.equal(second.pending('other'), undefined);
    assert.equal(first.pending('target'), 'old');
  } finally { resume.resolve(); }
  assert.equal(await verification, true);
  assert.equal(second.pending('target'), undefined);
});
