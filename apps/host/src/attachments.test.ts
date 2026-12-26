import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { createHostAttachments } from './attachments.js';

async function orphanedAttachmentFixture(
  t: TestContext,
  options: { deferred?: boolean } = {},
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-attachments-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const uid = process.getuid?.();
  const sharedRoot = path.join(tempDir, uid === undefined ? 'cindy-attachments' : `cindy-attachments-${uid}`);
  await fs.mkdir(sharedRoot, { recursive: true });

  const failure = Object.assign(new Error('temporary directory unavailable'), { code: 'EIO' });
  const scans = { count: 0 };
  let releaseScan: (() => void) | undefined;
  let markScanStarted: (() => void) | undefined;
  const scanStarted = new Promise<void>(resolve => {
    markScanStarted = resolve;
  });
  const scanGate = options.deferred
    ? new Promise<void>(resolve => {
        releaseScan = resolve;
      })
    : Promise.resolve();

  const readdir = fs.readdir as (...args: unknown[]) => Promise<unknown>;
  t.mock.method(fs, 'readdir', async (...args: unknown[]) => {
    if (args[0] === sharedRoot) {
      scans.count += 1;
      markScanStarted?.();
      await scanGate;
      throw failure;
    }
    return readdir(...args);
  });

  const owner = { client: {}, userId: 'synthetic-a', clientEpoch: 1 } as CurrentDbClientSnapshot;
  const attachments = createHostAttachments({ getOwner: () => owner, assertCurrent() {}, getTempDir: () => tempDir });
  return { attachments, scans, scanStarted, releaseScan };
}

test('allows the first and subsequent messages to proceed without retrying when orphan cleanup fails', async t => {
  const { attachments, scans } = await orphanedAttachmentFixture(t);

  assert.equal(await attachments.prepareUserMessage('session-a', 'first'), 'first');
  assert.equal(await attachments.prepareUserMessage('session-b', 'second'), 'second');
  assert.equal(scans.count, 1);
});

test('waits for in-flight orphan cleanup and runs it only once for concurrent messages', async t => {
  const { attachments, scans, scanStarted, releaseScan } = await orphanedAttachmentFixture(t, { deferred: true });

  let settled = false;
  const first = attachments.prepareUserMessage('session-a', 'first').finally(() => {
    settled = true;
  });
  const second = attachments.prepareUserMessage('session-b', 'second');

  await scanStarted;
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(scans.count, 1);

  releaseScan!();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.equal(scans.count, 1);
});
