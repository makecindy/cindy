import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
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
  const directory = await reviewTransferDirectory(root);
  const file = path.join(directory.path, 'owned.bin');
  const raw = Buffer.alloc(256 * 1024 + 1, 0xfe);
  await fs.writeFile(file, raw);
  const attachments = [{ name: '原文', base64: 'YQ==' }, { name: '第二份', base64: 'YQ' }, { name: '附件', path: file }];
  const grant = await authorizeReviewExplicitArtifacts({ workingDir: directory.path, attachments,
    resolvePath: async name => name === file ? { absPath: file, managed: true } : null, confirm: async () => true });
  const snapshotNames = async () => (await fs.readdir(os.tmpdir())).filter(name => name.startsWith('cindy-review-artifacts-v2-' + process.pid + '-'));
  const initial = await snapshotNames();
  async function transfer(cancel: boolean, canRead = true) {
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
        return file;
      },
      open(current, wire, digest, signal) {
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
    assert.deepEqual(result.map(row => row.content), ['YQ==', 'YQ', raw]);
    assert.deepEqual(result.map(row => row.label), attachments.map(row => row.name));
  }
  await Promise.all([transfer(false), assert.rejects(transfer(true), { name: 'AbortError' })]);
  await assert.rejects(transfer(false, false), /Source cannot read/);
  attachments[2]!.path = 'x'.repeat(256 * 1024);
  await assert.rejects(transfer(false), /Invalid or expired/);
  attachments[2]!.path = file;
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

test('two maximum inline attachments retain every original character through transfer and assembly', async t => {
  const path = await fs.mkdtemp(os.tmpdir() + '/review-inline-');
  t.after(() => fs.rm(path, { recursive: true, force: true }));
  const value = 'YQ=='.repeat(8 * Mi);
  const attachments = [{ name: 'a', base64: value }, { name: 'b', base64: value }];
  const grant = await authorizeReviewExplicitArtifacts({ workingDir: path, attachments, resolvePath: async () => null, confirm: async () => true });
  const signal = new AbortController().signal;
  const input = { scope, grant, signal, attachments, directory: await reviewTransferDirectory(path),
    owner: { instanceId: 'inline', processId: process.pid }, assertCurrent() {},
    resolveGrantedPath: async (): Promise<string> => assert.fail(),
    open: (peer: ReviewArtifactScope, wire: Uint8Array, digest: string) => openReviewArtifactAssembly(peer, () => {}, signal, wire, digest) };
  const result = await sendConfirmedReviewArtifacts(input);
  assert.ok(result.length === 2 && result.every(row => row.content === value));
  attachments.push({ name: 'overflow', base64: 'A' });
  await assert.rejects(sendConfirmedReviewArtifacts(input), /Invalid or expired/);
});
