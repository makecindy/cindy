import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  artifactDigest, encodeArtifactEnvelope, type ArtifactDescriptor, type ReviewArtifactScope,
} from '@cindy/maker-shared/review-artifact-transfer';
import { authorizeReviewExplicitArtifacts } from '../../../../desktop/src/main/reviewer/reviewArtifactAuthorization.js';
import { reviewTransferDirectory, sendConfirmedReviewArtifacts } from '../../../../desktop/src/main/reviewer/sendReviewArtifacts.js';
import { openReviewArtifactAssembly } from './artifactAssembly.js';
const Mi = 1024 ** 2;
const scope = { ownerId: 'test-owner', generation: 1, databaseId: 'db', sourceId: 'task', documentId: 'doc', operationId: 'op' };
const bytes = (object: object) => Buffer.from(JSON.stringify(object));
const item: ArtifactDescriptor = { kind: 'inline', label: '证据', category: 'text', mimeType: null, length: 2, digest: artifactDigest('YQ') };
const manifest = (items: ArtifactDescriptor[]) => bytes({ step: 'manifest', scope, items });
const chunk = (data = 'YQ', fields: object = {}) => bytes({ step: 'chunk', scope, index: 0, offset: 0, data, digest: artifactDigest(data), ...fields });
function open(items = [item], signal = new AbortController().signal, current = () => {}) {
  const wire = manifest(items);
  return openReviewArtifactAssembly(scope, current, signal, wire, artifactDigest(wire));
}

test('receiver independently enforces the count, inline character budgets and cumulative metadata at their exact limits', () => {
  const sized = (length: number) => ({ ...item, length });
  open(Array(20).fill(item));
  assert.throws(() => open(Array(21).fill(item)));
  open([sized(32 * Mi), sized(32 * Mi)]);
  assert.throws(() => open([sized(32 * Mi + 1)]));
  assert.throws(() => open([sized(32 * Mi), sized(32 * Mi), sized(1)]));
  const file = { ...item, kind: 'managed' as const, length: 64 * Mi };
  open([file, file]);
  assert.throws(() => open([{ ...file, length: file.length + 1 }]));
  assert.throws(() => open([file, file, { ...file, length: 1 }]));
  const meta = { ...item, category: null, label: '界'.repeat(256 * 1024 - 1), mimeType: 'x' };
  open([meta]);
  assert.throws(() => open([meta, { ...meta, label: '', mimeType: 'x' }]));
});

test('receiver measures the complete received UTF-8 envelope including escaped metadata', () => {
  const text = '界' + 'x'.repeat(Mi - bytes({ text: '界' }).length);
  assert.equal(encodeArtifactEnvelope({ text }).length, Mi);
  assert.throws(() => encodeArtifactEnvelope({ text: text + 'x' }));
  const small = manifest([{ ...item, label: '多字节"\\' }]);
  const exact = Buffer.concat([small, Buffer.alloc(Mi - small.length, 32)]);
  const receive = (wire: Buffer, digest = artifactDigest(wire)) => openReviewArtifactAssembly(scope, () => {}, new AbortController().signal, wire, digest);
  receive(exact);
  const tooLarge = Buffer.concat([exact, Buffer.from(' ')]);
  assert.ok(tooLarge.toString().length < Mi);
  assert.throws(() => receive(tooLarge));
  assert.throws(() => receive(small, artifactDigest(exact)));
});

test('receiver rejects changed repeats, digests, oversized managed blocks, gaps and truncated streams, then discards the assembly', () => {
  const repeat = open();
  repeat.append(scope, chunk());
  assert.throws(() => repeat.append(scope, chunk('Yg')));
  assert.throws(() => repeat.finish(scope));
  for (const frame of [chunk('YQ', { digest: item.digest.replace(/^./, 'z') }), chunk('YQ', { index: 1 }),
    chunk('YQ', { offset: 1 }), chunk('YQ', { scope: { ...scope, documentId: 'other' } })]) {
    const assembly = open();
    assert.throws(() => assembly.append(scope, frame));
    assert.throws(() => assembly.append(scope, chunk()));
  }
  const wrong = open();
  wrong.append(scope, chunk('Yg'));
  assert.throws(() => wrong.finish(scope));
  assert.throws(() => open().finish(scope));
  const raw = Buffer.alloc(256 * 1024 + 1, 255);
  const managed = open([{ ...item, kind: 'managed', length: raw.length, digest: artifactDigest(raw) }]);
  assert.throws(() => managed.append(scope, chunk(raw.toString('base64'), { digest: artifactDigest(raw) })));
});

test('only the bound peer can append or cancel and an owner change before commit retires staged content', () => {
  let active = true;
  const assembly = open([item], undefined, () => assert.ok(active));
  for (const key of Object.keys(scope) as (keyof ReviewArtifactScope)[]) {
    const foreign = { ...scope, [key]: key === 'generation' ? 2 : 'foreign' };
    assert.throws(() => assembly.append(foreign, Buffer.alloc(0)));
    assert.throws(() => assembly.cancel(foreign));
    assert.throws(() => assembly.finish(foreign));
  }
  assembly.append(scope, chunk());
  active = false;
  assert.throws(() => assembly.finish(scope));
  active = true;
  assert.throws(() => assembly.finish(scope));
});

test('confirmed files and inline strings cross both endpoints, while cancellation of a concurrent transfer leaves no snapshots', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => root);
  const directory = await reviewTransferDirectory(root);
  const file = path.join(directory.path, 'owned.bin');
  const raw = Buffer.alloc(256 * 1024 + 1, 0xfe);
  await fs.writeFile(file, raw);
  const managedAttachment = { name: '附件', path: file, base64: 'YQ' };
  const attachments = [{ name: '原文', base64: 'YQ==', url: 'synthetic:unresolved' }, { name: '第二份', base64: 'YQ' }, managedAttachment];
  const grant = await authorizeReviewExplicitArtifacts({ workingDir: directory.path, attachments,
    resolvePath: async name => name === file ? { absPath: file, managed: true } : null, confirm: async () => true });
  const snapshotNames = async () => (await fs.readdir(os.tmpdir())).filter(name => name.startsWith('cindy-review-artifacts-v2-' + process.pid + '-'));
  const initial = await snapshotNames();
  let opened = 0;
  async function transfer(cancel: boolean, canRead = true, source: string | null = file) {
    const peer = { ...scope, operationId: cancel ? 'cancel' : 'keep' };
    const controller = new AbortController();
    const sizes: number[] = [];
    const result = await sendConfirmedReviewArtifacts({ scope: peer, directory, attachments, grant, signal: controller.signal,
      owner: { instanceId: 'fixture', processId: process.pid, liveness: { version: 1, port: 65534, token: 'review-fixture-only' } },
      assertCurrent: current => assert.deepEqual(current, peer),
      resolveGrantedPath: async (current, attachment) => {
        assert.equal(current.ownerId, scope.ownerId);
        if (!canRead) throw new Error('Source cannot read this attachment');
        assert.equal(attachment.path, file);
        return source;
      },
      open(current, wire, digest, signal) {
        opened++;
        const assembly = openReviewArtifactAssembly(current, () => {}, signal, wire, digest);
        return { ...assembly, append(caller, frame) {
          const payload = JSON.parse(Buffer.from(frame).toString());
          if (payload.index === 2) sizes.push(Buffer.from(payload.data, 'base64').length);
          assembly.append(caller, frame);
          assembly.append(caller, frame);
          if (cancel) {
            controller.abort();
            assert.throws(() => assembly.finish(caller));
          }
        } };
      } });
    assert.deepEqual(sizes, [256 * 1024, 1]);
    assert.deepEqual(result.slice(0, 2).map(row => row.content), ['YQ==', 'YQ']);
    assert.ok(Buffer.isBuffer(result[2].content) && result[2].content.equals(raw));
    assert.deepEqual(result.map(row => row.label), attachments.map(row => row.name));
  }
  await Promise.all([transfer(false), assert.rejects(transfer(true), { name: 'AbortError' })]);
  const successfulAdmissions = opened;
  await assert.rejects(transfer(false, true, null), /Invalid or expired/);
  for (const change of ['replace', 'link', 'rewrite']) {
    const original = fs.lstat.bind(fs);
    const probe = t.mock.method(fs, 'lstat', async (name: string, options?: { bigint: true }) => {
      if (options?.bigint && name.startsWith(root + path.sep) && name.endsWith('.bin')) {
        probe.mock.restore();
        if (change === 'rewrite') await fs.writeFile(name, Buffer.alloc(raw.length));
        else {
          await fs.unlink(name);
          if (change === 'link') await fs.symlink(file, name);
          else await fs.writeFile(name, raw);
        }
      }
      return original(name, options);
    });
    try { await assert.rejects(transfer(false), /Private review snapshot/); } finally { probe.mock.restore(); }
  }
  assert.equal(opened, successfulAdmissions);
  await assert.rejects(transfer(false, false), /Source cannot read/);
  managedAttachment.path = 'x'.repeat(256 * 1024);
  await assert.rejects(transfer(false), /Invalid or expired/);
  managedAttachment.path = file;
  attachments[0]!.base64 = 'YQ';
  await assert.rejects(transfer(false), /Inline review attachment changed/);
  attachments[0]!.base64 = 'YQ==';
  await fs.rename(root, root + '-prior');
  t.after(() => fs.rm(root + '-prior', { recursive: true, force: true }));
  await fs.mkdir(root);
  await assert.rejects(transfer(false), /Invalid or expired/);
  assert.deepEqual(await snapshotNames(), initial);
  assert.deepEqual(await fs.readdir(root), []);
});

test('inline limits and in-flight receipts retain their operation boundary', async t => {
  const path = await fs.mkdtemp(os.tmpdir() + '/review-inline-');
  t.after(() => fs.rm(path, { recursive: true, force: true }));
  const value = 'YQ=='.repeat(8 * Mi);
  const attachments = [{ name: 'a', base64: value }, { name: 'b', base64: value }];
  const grant = await authorizeReviewExplicitArtifacts({ workingDir: path, attachments, resolvePath: async () => null, confirm: async () => true });
  const controller = new AbortController();
  const input = { scope, grant, signal: controller.signal, attachments, directory: await reviewTransferDirectory(path),
    owner: { instanceId: 'inline', processId: process.pid }, assertCurrent() {},
    resolveGrantedPath: async (): Promise<string> => assert.fail(),
    open: (peer: ReviewArtifactScope, wire: Uint8Array, digest: string, signal: AbortSignal) => openReviewArtifactAssembly(peer, () => {}, signal, wire, digest) };
  const result = await sendConfirmedReviewArtifacts(input);
  assert.ok(result.length === 2 && result.every(row => row.content === value));
  attachments.push({ name: 'overflow', base64: 'A' });
  await assert.rejects(sendConfirmedReviewArtifacts(input), /Invalid or expired/);
  const small = [{ name: 'approved', base64: 'YQ' }];
  const approved = await authorizeReviewExplicitArtifacts({ workingDir: path, attachments: small, resolvePath: async () => null, confirm: async () => true });
  for (const step of ['open', 'append', 'finish', 'lost']) {
    const doc = new AbortController(), reached = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    let lifetime!: AbortSignal, assembly!: ReturnType<typeof openReviewArtifactAssembly>;
    const pause = async (at: string) => { if (step === at) { reached.resolve(); await held.promise; } };
    const result = sendConfirmedReviewArtifacts({ ...input, attachments: small, grant: approved, signal: doc.signal,
      async open(peer, wire, digest, signal) {
        lifetime = signal;
        assembly = input.open(peer, wire, digest, signal);
        if (step === 'lost') throw new Error('Lost admission receipt');
        await pause('open');
        return { async append(caller, frame) { assembly.append(caller, frame); await pause('append'); },
          async finish(caller) { await pause('finish'); return assembly.finish(caller); } };
      } });
    if (step === 'lost') await assert.rejects(result, /Lost admission receipt/);
    else {
      await reached.promise;
      doc.abort();
      const rejected = assert.rejects(result, { name: 'AbortError' });
      try { await Promise.race([rejected, new Promise<void>((_, reject) => setImmediate(() => reject(new Error('Receipt still pending'))))]); }
      finally { held.resolve(); }
    }
    assert.equal(getEventListeners(lifetime, 'abort').length, 0);
    assert.equal(getEventListeners(doc.signal, 'abort').length, 0);
    assert.throws(() => assembly.append(scope, chunk()));
  }
});

test('sender rejects an assembled receipt when the Desktop operation expires without aborting', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-receipt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const attachments = [{ name: 'approved', base64: 'YQ' }];
  const grant = await authorizeReviewExplicitArtifacts({ workingDir: root, attachments, resolvePath: async () => null, confirm: async () => true });
  const assembled = Promise.withResolvers<void>(), releaseReceipt = Promise.withResolvers<void>();
  const signal = new AbortController().signal;
  let currentOperation = scope.operationId;
  const transfer = sendConfirmedReviewArtifacts({ scope, grant, attachments, signal, directory: await reviewTransferDirectory(root),
    owner: { instanceId: 'receipt', processId: process.pid },
    assertCurrent(peer) { assert.equal(peer.operationId, currentOperation, 'Desktop operation expired'); },
    resolveGrantedPath: async () => assert.fail(),
    open(peer, wire, digest, lifetime) {
      const assembly = openReviewArtifactAssembly(peer, () => {}, lifetime, wire, digest);
      return {
        append: assembly.append,
        async finish(caller) {
          const result = assembly.finish(caller);
          assembled.resolve();
          await releaseReceipt.promise;
          return result;
        },
      };
    } });
  const rejected = assert.rejects(transfer, /Desktop operation expired/);
  await Promise.race([assembled.promise, rejected]);
  currentOperation = 'next-operation';
  releaseReceipt.resolve();
  await rejected;
  assert.equal(signal.aborted, false);
});

for (const scenario of ['document switch', 'abort before stat succeeds', 'abort before stat fails', 'abort before chunk', 'abort before finish'] as const) {
  test(`directory check handles ${scenario} before material delivery`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-delivery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const attachments = [{ name: 'approved', base64: 'YQ' }];
    const grant = await authorizeReviewExplicitArtifacts({ workingDir: root, attachments, resolvePath: async () => null, confirm: async () => true });
    const directory = await reviewTransferDirectory(root);
    const controller = new AbortController();
    const statStarted = Promise.withResolvers<void>(), releaseStat = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    let documentId = scope.documentId, interceptStat = false, statCompleted = false;
    const statSettled = Promise.withResolvers<void>();
    let assembly!: ReturnType<typeof openReviewArtifactAssembly>;
    let lifetime!: AbortSignal;
    const originalStat = fs.stat;
    const mockStat = t.mock.method(fs, 'stat', async (...args: Parameters<typeof fs.stat>) => {
      if (!interceptStat) return originalStat(...args);
      statStarted.resolve();
      await releaseStat.promise;
      try {
        if (scenario === 'abort before stat fails' || scenario === 'abort before finish') throw Object.assign(new Error('stat failed'), { code: 'EIO' });
        const result = await originalStat(...args);
        statCompleted = true;
        return result;
      } finally {
        statSettled.resolve();
      }
    });
    syncBuiltinESMExports();
    t.after(() => { mockStat.mock.restore(); syncBuiltinESMExports(); });
    const transfer = sendConfirmedReviewArtifacts({ scope, grant, directory, attachments, signal: controller.signal,
      owner: { instanceId: 'delivery', processId: process.pid },
      assertCurrent(peer) {
        assert.equal(peer.documentId, documentId, 'Desktop document changed');
        if (statCompleted) checked.resolve();
      },
      resolveGrantedPath: async () => assert.fail(),
      open(peer, wire, digest, signal) {
        lifetime = signal;
        assembly = openReviewArtifactAssembly(peer, () => {}, signal, wire, digest);
        interceptStat = scenario === 'abort before chunk';
        return { append(caller, frame) {
          assembly.append(caller, frame);
          interceptStat = scenario === 'abort before finish';
        }, finish(caller) {
          const result = assembly.finish(caller);
          interceptStat = true;
          return result;
        } };
      } });
    const rejected = assert.rejects(transfer, scenario === 'document switch' ? /Desktop document changed/ : { name: 'AbortError' });
    try {
      await Promise.race([statStarted.promise, rejected]);
      if (scenario === 'document switch') {
        releaseStat.resolve();
        await checked.promise;
        documentId = 'next-document';
        assert.equal(controller.signal.aborted, false);
        await rejected;
      } else {
        controller.abort();
        await Promise.race([rejected, new Promise<void>((_, reject) => setImmediate(() => reject(new Error('Still waiting for stat'))))]);
        assert.equal(lifetime.aborted, true);
        assert.throws(() => assembly.append(scope, chunk()));
        releaseStat.resolve();
        await statSettled.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(getEventListeners(lifetime, 'abort').length, 0);
    } finally {
      releaseStat.resolve();
      await Promise.allSettled([transfer, rejected]);
    }
  });
}
