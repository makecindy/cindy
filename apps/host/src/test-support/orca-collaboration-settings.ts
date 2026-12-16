import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_ORCA_COLLABORATION_SETTINGS } from '@cindy/maker-shared/orca-team';
import { HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.js';
import { makerCollaborationSettingsFamily as family } from '../assembly/maker-collaboration-settings.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from './assembly-context.mjs';

export async function checkImportedWorkerLimit(profileDir: string, ownerId: string,
  controller: { invoke(channel: string, ...args: unknown[]): Promise<{ ok: boolean; error?: { message: string }; result?: unknown }> },
  model: string, providerId: string) {
  const file = path.join(profileDir, 'collaboration-settings.json');
  const entry = HOST_IPC_FAMILIES[family.family][0];
  const ctx = testAssemblyContext({ profileDir });
  const owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let currentOwner = owner;
  const route = createHostIpcRoute({
    entries: [entry], instanceId: 'fixture', bindings: family.bind(ctx), readOwnerStamp: () => currentOwner,
    assertWritable() { assert.fail('a read must also work during hold'); },
    captureReplyScope: () => family.replyScope(),
  });
  const get = (requestOwner = owner) => route.handle({
    channel: entry.channel, caller: 'local-api:desktop', body: { owner: requestOwner, args: [] },
    headers: { [HOST_INSTANCE_HEADER]: 'fixture', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
  });
  const defaults = { ...DEFAULT_ORCA_COLLABORATION_SETTINGS };
  assert.deepEqual((await get()).body, { ok: true, result: { ...defaults, defaults, customizedKeys: [], isCustomized: false } });
  await promisify(execFile)(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
    file, JSON.stringify({ workerSoftLimit: 1, workerHardLimit: 1 })]);
  try {
    const expected = { ...defaults, workerSoftLimit: 1, workerHardLimit: 1, defaults,
      customizedKeys: ['workerSoftLimit', 'workerHardLimit'], isCustomized: true };
    const reply = await get();
    assert.deepEqual(reply.body, { ok: true, result: expected });
    assert.deepEqual((await controller.invoke(MAKER_INVOKE.COLLABORATION_SETTINGS_GET)).result, expected);
    const refused = await controller.invoke(MAKER_INVOKE.WORKER_CREATE, {
      leadSessionId: 'lead', agent: 'codex', model, providerId, role: 'reviewer', label: 'limited',
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error?.message ?? '', /hard limit 1 reached/i);
    await rm(file);
    await mkdir(file);
    const unreadable = await get();
    assert.equal(unreadable.status, 500);
    assert.equal(unreadable.body.error.code, 'INTERNAL');
    const blocked = await controller.invoke(MAKER_INVOKE.WORKER_CREATE, {
      leadSessionId: 'lead', agent: 'codex', model, providerId, role: 'reviewer', label: 'unreadable',
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error?.message ?? '', /EISDIR|directory/i);
    currentOwner = { dataOwnerId: 'other', ownerGeneration: 2 };
    assert.equal((await get()).status, 409);
    const mismatch = await get(currentOwner);
    assert.equal(mismatch.body.error.code, 'OWNER_CHANGED');
    assert.equal((await reply.prepareReply!())().status, 409);
  } finally {
    await rm(file, { recursive: true, force: true });
  }
}
