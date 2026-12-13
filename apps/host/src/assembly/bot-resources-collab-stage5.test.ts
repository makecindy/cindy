import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildBotMemoryScopeKey, MakerMemoryManager, type Logger } from '@cindy/maker-core';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { createBotResourcesCollabBindings, type BotResourcesCollabPorts } from './bot-resources-collab-stage5.js';

test('runs the seven sealed commands with the original account, window and database', () => exerciseProfile(false));
test('supports relocated profiles for memory and read state while keeping settings strict', () => exerciseProfile(true));

async function exerciseProfile(linked: boolean) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'host-bot-resources-'));
  const root = path.join(temp, 'profile');
  if (linked) {
    const data = path.join(temp, 'data');
    await fs.mkdir(data);
    await fs.symlink(data, root, process.platform === 'win32' ? 'junction' : 'dir');
  }
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  let window: ReturnType<BotResourcesCollabPorts['trustedWindow']> = null;
  const pushes: Array<Parameters<BotResourcesCollabPorts['publish']>[0]> = [];
  const replies: Array<() => boolean> = [];
  const ownerRoot = ownerScopedPath(root, 'A');
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  await fs.mkdir(ownerRoot, { recursive: true });
  const db = new Database(path.join(ownerRoot, 'bots.sqlite'));
  const manager = new MakerMemoryManager({ basePath: ownerRoot, agents: {}, initialEnabled: true, logger,
    ownerScopeKey: () => owner.dataOwnerId, sqliteFactory: file => new Database(file) });
  const ctx = { caller: 'local' as const, owner: { ...owner }, signal: new AbortController().signal,
    registerReplyCheck: (fn: () => boolean) => { replies.push(fn); } };
  try {
    db.exec("create table bot_profiles(id text, status text, canonical_session_id text, current_version integer); create table bot_profile_versions(bot_id text, version integer, capabilities_json text); insert into bot_profiles values ('bot', 'active', null, 1)");
    setCurrentDbClient({ drizzle: drizzle(db) } as unknown as DbClient, 'A');
    const routes = createBotResourcesCollabBindings({ profileDir: root, readOwnerStamp: () => owner,
      profileHoldGeneration: () => 1, isOwnerBoundaryPending: () => false, assertWritable() {},
      makerMemory: () => manager, trustedWindow: () => window, refreshCompanionResources() {}, log: logger,
      publish: event => pushes.push(event) });
    const invoke = async (key: string, ...args: unknown[]) => routes[key]!(args, ctx);
    assert.equal(Object.keys(routes).length, 7);
    for (const key of Object.keys(routes)) await assert.rejects(invoke(key), /PERMISSION_DENIED/);
    window = 'other';
    const readOwner = { dataOwnerId: 'A', generation: 1 };
    await assert.rejects(invoke('maker:bot-read-state', { action: 'snapshot', owner: readOwner }), /PERMISSION_DENIED/);
    window = 'secondary';
    await invoke('maker:bot-read-state', { action: 'merge', owner: readOwner, positions: [{ identity: { kind: 'bot', id: 'bot' }, ackAt: 5 }] });
    assert.deepEqual(pushes.map(p => [p.type, p.channel, p.ownerStamp]), [['plugin_push','maker:bot-read-state:changed',ctx.owner]]);
    const store = await manager.getStore(buildBotMemoryScopeKey('bot'));
    await store.write({ type: 'user', name: 'subject', title: 'Before', description: 'Note', body: 'text' });
    const prefix = 'local-db:bots:memory:';
    const filename = 'user_subject.md';
    const rows = await invoke(prefix + 'list','bot') as Array<{ filename: string }>;
    assert.equal(rows[0]?.filename, filename);
    const { updatedAt } = await invoke(prefix + 'read','bot',filename) as { updatedAt: string };
    if (linked) {
      const snapshot = await invoke('maker:bot-read-state', { action: 'snapshot', owner: readOwner });
      assert.equal((snapshot as { positions: Array<{ ackAt: number }> }).positions[0]?.ackAt, 5);
      await assert.rejects(invoke('maker:collaboration-settings:reset'), /Resource root changed/);
      assert.ok(replies.every(check => check()));
      await fs.rename(root, path.join(temp, 'old'));
      await fs.mkdir(root);
      assert.ok(replies.every(check => !check()));
      return;
    }
    assert.equal((await invoke('maker:collaboration-settings:set', { key: 'workerIdleReleaseMinutes',value: 7 }) as { workerIdleReleaseMinutes: number }).workerIdleReleaseMinutes, 7);
    await invoke('maker:collaboration-settings:reset');
    const [memory, state, setting] = await Promise.all([
      invoke(prefix + 'update', { botId: 'bot', filename, expectedUpdatedAt: updatedAt, title: 'New', body: 'Revised' }),
      invoke('maker:bot-read-state', { action: 'merge', owner: readOwner, positions: [{ identity: { kind: 'bot', id: 'bot' }, ackAt: 8 }] }),
      invoke('maker:collaboration-settings:set', { key: 'workerIdleReleaseMinutes', value: 8 }),
    ]);
    const updated = memory as { body: string; updatedAt: string };
    assert.equal(updated.body, 'Revised');
    assert.equal((state as { positions: Array<{ ackAt: number }> }).positions[0]?.ackAt, 8);
    assert.equal((setting as { workerIdleReleaseMinutes: number }).workerIdleReleaseMinutes, 8);
    await invoke(prefix + 'delete',{ botId: 'bot', filename, expectedUpdatedAt: updated.updatedAt });
    assert.deepEqual(await invoke(prefix + 'list','bot'), []);
    assert.ok(replies.every(check => check()));
    owner.ownerGeneration++;
    assert.ok(replies.every(check => !check()));
    await assert.rejects(invoke(prefix + 'list','bot'), /OWNER_CHANGED/);
  } finally {
    clearCurrentDbClient();
    manager.dispose();
    db.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
}

test('a new request accepts a rebuilt profile while earlier receipts remain bound to the old directory', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rebuilt-bot-profile-'));
  const profile = path.join(temp, 'profile');
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  const receipts: Array<() => boolean> = [];
  const ctx = { owner, caller: 'local' as const, signal: new AbortController().signal,
    registerReplyCheck: (check: () => boolean) => { receipts.push(check); } };
  try {
    await fs.mkdir(profile);
    const routes = createBotResourcesCollabBindings({ profileDir: profile, readOwnerStamp: () => owner,
      isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 1, assertWritable() {}, trustedWindow: () => 'main',
      makerMemory: () => null, refreshCompanionResources() {}, publish() {}, log: { info() {}, warn() {} } });
    const readOwner = { dataOwnerId: 'A', generation: 1 };
    await routes['maker:bot-read-state']!([{ action: 'merge', owner: readOwner,
      positions: [{ identity: { kind: 'bot', id: 'id' }, ackAt: 17 }] }], ctx);
    await routes['maker:collaboration-settings:set']!([{ key: 'workerHardLimit', value: 12 }], ctx);
    await fs.rename(profile, path.join(temp,'old'));
    await fs.mkdir(profile);
    assert.ok(receipts.every(check => !check()));
    const snapshot = await routes['maker:bot-read-state']!([{ action: 'snapshot', owner: readOwner }], ctx);
    assert.deepEqual((snapshot as { positions: unknown[] }).positions, []);
    const result = await routes['maker:collaboration-settings:set']!([{ key: 'workerIdleReleaseMinutes', value: 7 }], ctx);
    assert.equal((result as { workerIdleReleaseMinutes: number }).workerIdleReleaseMinutes, 7);
  } finally { await fs.rm(temp,{ recursive: true, force: true }); }
});

test('an owner-authorized committed receipt survives a new hold and expires on account transition', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-committed-receipt-'));
  let hold = 0;
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  const receipts: Array<() => boolean> = [];
  try {
    const routes = createBotResourcesCollabBindings({ profileDir, readOwnerStamp: () => owner,
      isOwnerBoundaryPending: () => false, profileHoldGeneration: () => hold, assertWritable() {},
      trustedWindow: () => 'main', makerMemory: () => null, refreshCompanionResources() {},
      publish: () => { hold++; }, log: { info() {}, warn() {} } });
    const ctx = { owner: { ...owner }, caller: 'local' as const, signal: new AbortController().signal,
      registerReplyCheck: (check: () => boolean) => { receipts.push(check); } };
    const result = await routes['maker:bot-read-state']!([{ action: 'merge', owner: { dataOwnerId: 'A', generation: 1 },
      positions: [{ identity: { kind: 'bot', id: '1' }, ackAt: 18 }] }], ctx);
    assert.equal((result as { revision: number }).revision, 1);
    assert.equal(hold, 1);
    assert.equal(receipts[0]!(), true);
    owner.ownerGeneration++;
    assert.equal(receipts[0]!(), false);
  } finally { await fs.rm(profileDir, { recursive: true, force: true }); }
});

test('a batched merge keeps settled positions across a new hold and admits only further writes', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-batched-receipt-'));
  let hold = 0;
  let renewAt = 0;
  let published = 0;
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  try {
    const routes = createBotResourcesCollabBindings({ profileDir, readOwnerStamp: () => owner,
      isOwnerBoundaryPending: () => false, profileHoldGeneration: () => hold, assertWritable() {},
      trustedWindow: () => 'main', makerMemory: () => null, refreshCompanionResources() {},
      publish: () => { published++; if (published === renewAt) hold++; }, log: { info() {}, warn() {} } });
    const ctx = () => ({ owner: { ...owner }, caller: 'local' as const, signal: new AbortController().signal });
    const merge = async (ids: number[], ackAt: number) => routes['maker:bot-read-state']!([{ action: 'merge',
      owner: { dataOwnerId: 'A', generation: 1 }, positions: ids.map(id => ({ identity: { kind: 'bot', id: String(id) }, ackAt })) }], ctx());
    const all = Array.from({ length: 40 }, (_, id) => id);
    await merge(all.slice(32), 5);
    published = 0;
    renewAt = 32;
    const settled = await merge(all, 5) as { positions: Array<{ ackAt: number }> };
    assert.equal(settled.positions.length, 40);
    assert.equal(hold, 1);
    published = 0;
    await assert.rejects(merge(all, 6), /Profile ownership changed/);
    assert.equal(published, 32);
    const snapshot = await routes['maker:bot-read-state']!([{ action: 'snapshot', owner: { dataOwnerId: 'A', generation: 1 } }], ctx()) as
      { positions: Array<{ identity: { id: string }; ackAt: number }> };
    const acks = new Map(snapshot.positions.map(position => [Number(position.identity.id), position.ackAt]));
    assert.deepEqual(all.map(id => acks.get(id)), all.map(id => id < 32 ? 6 : 5));
  } finally { await fs.rm(profileDir, { recursive: true, force: true }); }
});
