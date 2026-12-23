import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SNAPSHOT_RETENTION_MS } from '@cindy/device-link';
import { probeInboxAttachments } from './taskCopyPeerAttachmentCore.ts';

function inboxPart(body: Buffer) {
  return { ticket: randomUUID(), sha256: createHash('sha256').update(body).digest('hex'), size: body.length };
}

async function writeInboxEntry(
  inboxRoot: string,
  peer: string,
  part: ReturnType<typeof inboxPart>,
  body: Buffer,
  createdAt: number,
  complete = true,
) {
  const filePath = path.join(inboxRoot, part.ticket);
  await fs.writeFile(filePath, body);
  await fs.writeFile(`${filePath}.json`, JSON.stringify({ ...part, peer, complete, createdAt }));
}

test('probing peer attachment parts deletes expired matches and keeps fresh or foreign entries', async t => {
  const inboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-probe-inbox-'));
  t.after(() => fs.rm(inboxRoot, { recursive: true, force: true }));
  const now = Date.now();
  const expired = inboxPart(Buffer.from('expired'));
  const fresh = inboxPart(Buffer.from('fresh'));
  const foreign = inboxPart(Buffer.from('foreign'));
  const incomplete = inboxPart(Buffer.from('incomplete'));
  await writeInboxEntry(inboxRoot, 'peer-a', expired, Buffer.from('expired'), now - SNAPSHOT_RETENTION_MS);
  await writeInboxEntry(inboxRoot, 'peer-a', fresh, Buffer.from('fresh'), now - SNAPSHOT_RETENTION_MS + 1);
  await writeInboxEntry(inboxRoot, 'peer-b', foreign, Buffer.from('foreign'), now - SNAPSHOT_RETENTION_MS);
  await writeInboxEntry(inboxRoot, 'peer-a', incomplete, Buffer.from('incomplete'), now - SNAPSHOT_RETENTION_MS, false);
  const result = await probeInboxAttachments({
    inboxRoot, peer: 'peer-a', parts: [expired, fresh, foreign, incomplete], now, assertDelivery: () => {},
  });
  assert.deepEqual(result.present, [fresh.ticket]);
  assert.deepEqual((await fs.readdir(inboxRoot)).sort(), [
    fresh.ticket,
    `${fresh.ticket}.json`,
    foreign.ticket,
    `${foreign.ticket}.json`,
    incomplete.ticket,
    `${incomplete.ticket}.json`,
  ].sort());
});
