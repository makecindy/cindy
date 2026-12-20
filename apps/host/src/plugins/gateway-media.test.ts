import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Session } from '@cindy/maker-core';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostBlobStore } from '../media-store.js';
import { createHostPluginGateway } from './gateway.js';

const ownerId = 'fixture-owner';
const sessionId = 'task-fixture';
const sessionInstanceId = 'task-instance';
const cases = [
  { filename: 'final.mp4', buffer: Buffer.from('000000106674797069736f6d00000000', 'hex'), key: 'xdt_video_urls', action: 'import_media' },
  { filename: 'track.mp3', buffer: Buffer.from('fffb9064', 'hex'), key: 'xdt_audio_urls', action: 'import_media' },
  { filename: 'voice.webm', buffer: Buffer.from('1a45dfa3874282847765626d18538067ff1654ae6b8dae8b8381028686415f4f505553', 'hex'), key: 'xdt_audio_urls', action: 'import_media' },
  { filename: 'clip.webm', buffer: Buffer.from('1a45dfa3874282847765626d18538067ff1654ae6b92ae8b8381028686415f4f505553ae83838101', 'hex'), key: 'xdt_video_urls', action: 'import_media' },
  { filename: 'image.png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'), key: 'xdt_image_urls', action: 'import_image' },
] as const;

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-media-')));
  const workingDir = path.join(root, 'work');
  await fs.mkdir(workingDir);
  configureHostOwner({ userDataDir: root, ownerId });
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE media_blobs (
      hash TEXT PRIMARY KEY, ext TEXT NOT NULL, mime_type TEXT NOT NULL, bytes INTEGER NOT NULL,
      is_cache INTEGER NOT NULL, created_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL
    );
    CREATE TABLE media_refs (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL REFERENCES media_blobs(hash) ON DELETE CASCADE,
      ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, origin_session_id TEXT, origin_kind TEXT,
      origin_id TEXT, label TEXT, created_at INTEGER NOT NULL
    );
  `);
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, ownerId);
  let hold = false;
  const session = {
    instanceId: sessionInstanceId,
    workDir: workingDir,
    remoteHostId: null,
    stablePermissionModeState: { mode: 'ask', generation: 1 },
    stablePlanModeState: { enabled: false, generation: 1 },
  } as unknown as Session;
  const requested: unknown[] = [];
  const fileConfirmation = new GhostGrantConfirmBridge({
    broadcast(_channel, payload) {
      const envelope = payload as { sessionId: string; request: { requestId: string } };
      if (!envelope.request?.requestId) return;
      requested.push(payload);
      fileConfirmation.resolve(envelope.request.requestId, { confirmed: false });
    },
  });
  type Options = Parameters<typeof createHostPluginGateway>[0];
  const notUsed = () => assert.fail('Unexpected plugin or card invocation');
  const gateway = createHostPluginGateway({
    runtime: {
      assertCurrent() {},
      current: () => true,
      manager: { list: () => [] },
      authorization: { i18n: { t: (key: string) => key } },
    } as unknown as Options['runtime'],
    profileDir: root,
    ownerId,
    version: 'fixture',
    credentials: { encrypt: notUsed, decrypt: notUsed, read: () => null },
    getSession: id => id === sessionId ? session : undefined,
    restoreSession: notUsed,
    requestHostPermission: notUsed,
    fileConfirmation,
    pluginDevices: {
      getLocalDeviceId: () => 'fixture-device', deviceLabel: id => id,
      captureCaller: notUsed, captureTarget: notUsed, invoke: notUsed, withAccountAccess: notUsed,
    },
    cards: { writeMessage: notUsed, publishMessage: notUsed, request: notUsed, send: notUsed },
    isProfileHeld: () => hold,
    assertWritable() { if (hold) throw new Error('Profile held'); },
  });
  const { instance } = gateway.provider.toClaudeSdkConfig({
    agentKind: 'claude-code', workingDir, sessionId, sessionInstanceId,
  }) as { instance: McpServer };
  const client = new Client({ name: 'host-media-test', version: '1' });
  t.after(async () => {
    try {
      await client.close();
      await instance.close();
      await gateway.close();
    } finally {
      clearCurrentDbClient(dbClient);
      configureHostOwner({ userDataDir: root, ownerId: null });
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    root, workingDir, requested,
    async run(action: string, source: string) {
      const result = await client.callTool({ name: 'media', arguments: { action, path: source } });
      assert.ok(Array.isArray(result.content) && result.content[0]?.type === 'text');
      return JSON.parse(result.content[0].text);
    },
    refs: () => db.prepare('SELECT hash, ref_kind, ref_id, origin_session_id, origin_kind FROM media_refs ORDER BY hash').all(),
    blobs: () => db.prepare('SELECT COUNT(*) AS count FROM media_blobs').get(),
    hold: () => { hold = true; },
  };
}

test('Node Host tools keep local audio, video and image imports readable and task-owned', async t => {
  const f = await fixture(t);
  const expectedRefs = [];
  for (const { filename, buffer, key, action } of cases) {
    const source = path.join(f.workingDir, filename);
    await fs.writeFile(source, buffer);
    const result = await f.run(action, filename);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.url, /^cindy-media:\/\/blobs\//);
    assert.deepEqual(result[key], [result.url]);
    const repeat = await f.run(action, filename);
    assert.equal(repeat.url, result.url);
    await fs.unlink(source);
    const { absPath } = hostBlobStore.resolveSafe(result.url);
    assert.deepEqual(await fs.readFile(absPath), buffer);
    if (filename.endsWith('.webm')) {
      const opened = await hostBlobStore.openBlobFile(result.url);
      try {
        assert.equal(opened.mimeType, key === 'xdt_audio_urls' ? 'audio/webm' : 'video/webm');
        assert.deepEqual(await opened.file.readFile(), buffer);
      } finally {
        await opened.file.close();
      }
    }
    expectedRefs.push({
      hash: createHash('sha256').update(buffer).digest('hex'), ref_kind: 'session-attachment', ref_id: sessionId,
      origin_session_id: sessionId, origin_kind: 'tool',
    });
  }
  assert.deepEqual(f.refs(), expectedRefs.sort((a, b) => a.hash.localeCompare(b.hash)));
  assert.deepEqual(f.blobs(), { count: cases.length });
  assert.deepEqual(f.requested, []);
});

test('Node Host does not import without the outside-workdir grant or while the profile is held', async t => {
  const f = await fixture(t);
  const { filename, buffer } = cases[0];
  const outside = path.join(f.root, filename);
  await fs.writeFile(outside, buffer);
  assert.equal((await f.run('import_media', outside)).errorCode, 'PERMISSION_DENIED');
  assert.equal(f.requested.length, 1);
  assert.deepEqual(f.refs(), []);
  assert.deepEqual(f.blobs(), { count: 0 });

  await fs.writeFile(path.join(f.workingDir, filename), buffer);
  f.hold();
  assert.equal((await f.run('import_media', filename)).errorCode, 'PERMISSION_DENIED');
  assert.equal(f.requested.length, 1);
  assert.deepEqual(f.refs(), []);
  assert.deepEqual(f.blobs(), { count: 0 });
});
