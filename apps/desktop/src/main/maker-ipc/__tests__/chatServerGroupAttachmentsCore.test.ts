import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../../shared/botGroupChat.js';
import * as schema from '../../localDb/schema.js';
import {
  GroupAttachmentError,
  prepareExplicitGroupAttachments,
  prepareScheduledGroupReply,
  summarizeDirectGroupAttachments,
} from '../chatServerGroupAttachmentsCore.js';
import { createChatReplyImagePreparer } from '../chatServerReplyImagesCore.js';

const dbState = vi.hoisted(() => ({ snapshot: null as null | { client: { drizzle: ReturnType<typeof drizzle<typeof schema>> } } }));

vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => dbState.snapshot,
  getDbClient: () => dbState.snapshot!.client,
}));

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
]);

let tmpDir: string;
let workDir: string;
let outsideDir: string;
let blobDir: string;
let sqlite: Database.Database;
let orm: ReturnType<typeof drizzle<typeof schema>>;

function makeBlobStore() {
  return {
    parseBlobUrl(url: string) {
      const match = /^(?:cindy-media|xdt-image):\/\/blobs\/([0-9a-f]{64})(\.[a-z0-9]+)$/i.exec(url);
      if (!match) return null;
      return { hash: match[1]!.toLowerCase(), ext: match[2]!.toLowerCase() };
    },
    resolveSafe(url: string) {
      const parsed = this.parseBlobUrl(url);
      if (!parsed) throw new Error('INVALID_BLOB_URL');
      const mimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.pdf': 'application/pdf',
        '.mp4': 'video/mp4',
      };
      return {
        absPath: path.join(blobDir, `${parsed.hash}${parsed.ext}`),
        mimeType: mimeMap[parsed.ext] ?? 'application/octet-stream',
        hash: parsed.hash,
      };
    },
    async readFile(url: string) {
      const resolved = this.resolveSafe(url);
      const buffer = await fs.readFile(resolved.absPath);
      return { buffer, mimeType: resolved.mimeType };
    },
  };
}

async function seedBlob(sessionId: string | null, bytes: Buffer, ext = '.png') {
  const hash = createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(blobDir, `${hash}${ext}`), bytes);
  if (sessionId) {
    sqlite
      .prepare('INSERT INTO media_refs (hash, ref_kind, ref_id, origin_kind, origin_id, origin_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(hash, 'session-attachment', sessionId, 'tool', 'gen', sessionId, Date.now());
  }
  return `cindy-media://blobs/${hash}${ext}`;
}

function insertSession(id: string, dir: string | null, remoteHostId: string | null = null) {
  sqlite
    .prepare('INSERT INTO sessions (id, working_dir, remote_host_id, status, cleared_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, dir, remoteHostId, 'active', null);
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-group-att-'));
  workDir = path.join(tmpDir, 'work');
  outsideDir = path.join(tmpDir, 'outside');
  blobDir = path.join(tmpDir, 'blobs');
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.mkdir(blobDir, { recursive: true });

  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_dir TEXT,
      remote_host_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      cleared_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE TABLE media_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      origin_kind TEXT,
      origin_id TEXT,
      origin_session_id TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  orm = drizzle(sqlite, { schema });
  dbState.snapshot = { client: { drizzle: orm } };
  insertSession('sess-1', workDir);
});

afterEach(async () => {
  dbState.snapshot = null;
  sqlite.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('chatServerGroupAttachmentsCore', () => {
  it('prepares local images, files, and session-authorized managed media with deduplication', async () => {
    const imgPath = path.join(workDir, 'chart.png');
    const pdfPath = path.join(workDir, 'report.pdf');
    await fs.writeFile(imgPath, PNG_BYTES);
    await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\nhello'));
    const blobUrl = await seedBlob('sess-1', PNG_BYTES, '.png');

    const prepared = await prepareExplicitGroupAttachments(
      {
        sessionId: 'sess-1',
        attachments: ['chart.png', pathToFileURL(imgPath).href, pdfPath, blobUrl, blobUrl],
      },
      { blobStore: makeBlobStore() },
    );

    expect(prepared.attachments).toHaveLength(3);
    expect(prepared.attachments.map(item => ({ name: item.name, category: item.category, mimeType: item.mimeType }))).toEqual([
      { name: 'chart.png', category: 'image', mimeType: 'image/png' },
      { name: 'report.pdf', category: 'file', mimeType: 'application/pdf' },
      { name: expect.stringMatching(/\.png$/), category: 'image', mimeType: 'image/png' },
    ]);
    expect(prepared.summary.files).toHaveLength(3);
    expect(prepared.summary.totalBytes).toBe(PNG_BYTES.length + 14 + PNG_BYTES.length);
    for (const item of prepared.attachments) {
      const bytes = await item.readBytes!();
      expect(bytes.length).toBe(item.size);
    }
  });

  it('rejects files outside workingDir, escaping symlinks, hard links, empty files, unsupported schemes, and unauthorized blobs', async () => {
    const secret = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(secret, 'top-secret');
    const escapeLink = path.join(workDir, 'escape.txt');
    await fs.symlink(secret, escapeLink);
    const normal = path.join(workDir, 'normal.txt');
    const hardLink = path.join(workDir, 'hard.txt');
    await fs.writeFile(normal, 'ok');
    await fs.link(normal, hardLink);
    const empty = path.join(workDir, 'empty.txt');
    await fs.writeFile(empty, '');
    const foreignBlob = await seedBlob('other-session', PNG_BYTES, '.png');
    const blobStore = makeBlobStore();

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: ['../outside/secret.txt'] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [escapeLink] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [hardLink] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [empty] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: ['https://example.com/a.png'] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'INVALID_ATTACHMENT' });

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [foreignBlob] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });

    await expect(
      prepareExplicitGroupAttachments(
        { sessionId: 'sess-1', attachments: Array.from({ length: BOT_GROUP_ATTACHMENTS_MAX + 1 }, (_, i) => `f${i}.txt`) },
        { blobStore },
      ),
    ).rejects.toMatchObject({ errorCode: 'INVALID_ATTACHMENT' });
  });

  it('rejects local paths on remote sessions while still permitting authorized managed blobs', async () => {
    insertSession('remote-sess', workDir, 'ssh-host-1');
    const localFile = path.join(workDir, 'doc.txt');
    await fs.writeFile(localFile, 'local');
    const blobUrl = await seedBlob('remote-sess', PNG_BYTES, '.png');
    const blobStore = makeBlobStore();

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'remote-sess', attachments: ['doc.txt'] }, { blobStore }),
    ).rejects.toBeInstanceOf(GroupAttachmentError);

    const prepared = await prepareExplicitGroupAttachments(
      { sessionId: 'remote-sess', attachments: [blobUrl] },
      { blobStore },
    );
    expect(prepared.attachments).toHaveLength(1);
    expect(prepared.attachments[0]?.category).toBe('image');
  });

  it('builds a trusted confirmation summary for internal groups and fails closed on external, unmarked, or disallowed inputs without reading files', async () => {
    const file = path.join(workDir, 'deck.pdf');
    await fs.writeFile(file, Buffer.from('%PDF-1.7\ncontent'));
    const blobStore = makeBlobStore();
    const readFileSpy = vi.spyOn(blobStore, 'readFile');
    const resolveSafeSpy = vi.spyOn(blobStore, 'resolveSafe');

    const okMain = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'group-uuid', attachments: ['deck.pdf'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({ groupId: 'group-uuid', groupName: '产品研发群', isExternal: false }),
      },
    );
    expect(okMain).toMatchObject({
      ok: true,
      summary: {
        groupName: '产品研发群',
        isExternal: false,
        files: [{ name: 'deck.pdf', size: 16 }],
        totalBytes: 16,
      },
      binding: {
        sessionId: 'sess-1',
        groupId: 'group-uuid',
        files: [{ name: 'deck.pdf', size: 16, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      },
    });

    const okThread = await summarizeDirectGroupAttachments(
      'sess-1',
      true,
      { group_id: 'group-uuid', target_message_id: 'msg-1', attachments: ['deck.pdf'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({
          groupId: 'group-uuid',
          groupName: '产品研发群',
          isExternal: false,
          threadRootId: 'root-1',
          threadTitle: 'Q4 财报复核',
        }),
      },
    );
    expect(okThread).toMatchObject({
      ok: true,
      summary: {
        groupName: '产品研发群',
        isExternal: false,
        threadTitle: 'Q4 财报复核',
        files: [{ name: 'deck.pdf', size: 16 }],
        totalBytes: 16,
      },
      binding: {
        sessionId: 'sess-1',
        groupId: 'group-uuid',
        threadRootId: 'root-1',
        files: [{ name: 'deck.pdf', size: 16, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      },
    });

    let scopeActive = true;
    const expiredScope = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'group-uuid', attachments: ['deck.pdf'] },
      {
        blobStore,
        assertCurrent: () => {
          if (!scopeActive) throw new Error('OWNER_SCOPE_CHANGED');
        },
        resolveGroupTarget: async () => {
          scopeActive = false;
          return { groupId: 'group-uuid', groupName: '产品研发群', isExternal: false };
        },
      },
    );
    expect(expiredScope).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });

    const externalDenied = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'ext-uuid', attachments: ['../outside/secret.txt'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({ groupName: '外部合作群', isExternal: true }),
      },
    );
    expect(externalDenied).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });

    const unmarkedDenied = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'unmarked-uuid', attachments: ['../outside/secret.txt'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({ groupName: '未标记群' }),
      },
    );
    expect(unmarkedDenied).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });

    const missingResolverDenied = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'group-uuid', attachments: ['deck.pdf'] },
      { blobStore },
    );
    expect(missingResolverDenied).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });

    const missingThreadTitleDenied = await summarizeDirectGroupAttachments(
      'sess-1',
      true,
      { group_id: 'group-uuid', target_message_id: 'msg-1', attachments: ['../outside/secret.txt'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({ groupName: '产品研发群', isExternal: false }),
      },
    );
    expect(missingThreadTitleDenied).toMatchObject({ ok: false, errorCode: 'TARGET_MISMATCH' });

    const readSpyOnExternalBlob = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'ext-uuid', attachments: ['cindy-media://blobs/' + 'a'.repeat(64) + '.png'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({ groupName: '外部合作群', isExternal: true }),
      },
    );
    expect(readSpyOnExternalBlob).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(resolveSafeSpy).not.toHaveBeenCalled();

    const denied = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'group-uuid', attachments: ['../outside/secret.txt'] },
      {
        blobStore,
        resolveGroupTarget: async () => ({ groupName: '产品研发群', isExternal: false }),
      },
    );
    expect(denied).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('collects scheduled turn-generated images, deliver_files outputs, and workspace links while deduplicating', async () => {
    const reportPath = path.join(workDir, 'daily.pdf');
    const linkedPath = path.join(workDir, 'notes.txt');
    const outsidePath = path.join(outsideDir, 'private.pdf');
    await fs.writeFile(reportPath, Buffer.from('%PDF-1.7\ndaily'));
    await fs.writeFile(linkedPath, 'notes');
    await fs.writeFile(outsidePath, Buffer.from('%PDF-1.7\nprivate'));

    const turnImgUrl = await seedBlob('sess-1', PNG_BYTES, '.png');
    const embeddedBytes = Buffer.concat([PNG_BYTES, Buffer.from([1, 2, 3, 4])]);
    const embeddedImgUrl = await seedBlob('sess-1', embeddedBytes, '.png');
    const subagentBytes = Buffer.concat([PNG_BYTES, Buffer.from([9, 9, 9])]);
    const subagentImgUrl = await seedBlob('sess-1', subagentBytes, '.png');

    sqlite
      .prepare('INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('u1', 'sess-1', 'turn-input-1', 'user', 'run report', null, null, 1000);
    sqlite
      .prepare('INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('tu1', 'sess-1', 'tu-1', 'tool_use', JSON.stringify({ toolName: 'mcp__cindy__deliver_files', input: {} }), 'call-deliver', null, 1000);
    sqlite
      .prepare('INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'tr1',
        'sess-1',
        'tr-1',
        'tool_result',
        JSON.stringify(JSON.stringify({ ok: true, xdt_delivered_files: [{ path: reportPath, url: `xdt-file://local/?path=${encodeURIComponent(reportPath)}` }] })),
        'call-deliver',
        null,
        1000,
      );
    sqlite
      .prepare('INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'tr2',
        'sess-1',
        'tr-2',
        'tool_result',
        JSON.stringify(JSON.stringify({ xdt_image_urls: [turnImgUrl, embeddedImgUrl] })),
        'call-img',
        null,
        1001,
      );
    sqlite
      .prepare('INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'tr3',
        'sess-1',
        'tr-3',
        'tool_result',
        JSON.stringify(JSON.stringify({ xdt_image_url: subagentImgUrl })),
        'call-sub',
        JSON.stringify({ parentToolUseId: 'subagent-root' }),
        1002,
      );

    const blobStore = makeBlobStore();
    const prepareReplyImages = createChatReplyImagePreparer({
      blobStore,
      db: () => dbState.snapshot!.client as unknown as ReturnType<typeof import('../../localDb/client/current.js').getDbClient>,
      materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
    });

    const prepared = await prepareScheduledGroupReply(
      {
        text: `日报完成 ![趋势图](${embeddedImgUrl}) 查看 [说明](notes.txt) 和 [外部](<${outsidePath}>)`,
        turn: { sessionId: 'sess-1', workingDir: workDir, inputClientId: 'turn-input-1', turnStartedAt: 999 },
        assertCurrent: () => {},
        endAt: 2000,
      },
      { blobStore, prepareReplyImages },
    );

    expect(prepared.omittedFiles).toBe(1);
    expect(prepared.unavailableFiles).toBe(0);
    expect(prepared.unavailableMedia).toBe(false);
    expect(prepared.attachments.map(item => ({ name: item.name, category: item.category }))).toEqual([
      { name: 'daily.pdf', category: 'file' },
      { name: path.basename(blobStore.resolveSafe(turnImgUrl).absPath), category: 'image' },
      { name: path.basename(blobStore.resolveSafe(embeddedImgUrl).absPath), category: 'image' },
      { name: 'notes.txt', category: 'file' },
    ]);
    expect(prepared.text).not.toContain(embeddedImgUrl);
  });

  it('bounds scheduled attachments to the completed turn and stops before subsequent user turns', async () => {
    const schedPdf = path.join(workDir, 'scheduled.pdf');
    const privatePdf = path.join(workDir, 'private-next.pdf');
    await fs.writeFile(schedPdf, Buffer.from('%PDF-1.7\nscheduled'));
    await fs.writeFile(privatePdf, Buffer.from('%PDF-1.7\nprivate'));

    const schedImg = await seedBlob('sess-1', Buffer.concat([PNG_BYTES, Buffer.from([10, 20])]), '.png');
    const resumedImg = await seedBlob('sess-1', Buffer.concat([PNG_BYTES, Buffer.from([11, 21])]), '.png');
    const privateImg = await seedBlob('sess-1', Buffer.concat([PNG_BYTES, Buffer.from([99, 88])]), '.png');
    const insertMsg = sqlite.prepare(
      'INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );

    insertMsg.run('u-sched', 'sess-1', 'sched-input', 'user', 'run scheduled job', null, null, 1000);
    insertMsg.run('tu-s1', 'sess-1', 'tu-s1', 'tool_use', JSON.stringify({ toolName: 'mcp__cindy__deliver_files', input: {} }), 'call-s1', null, 1100);
    insertMsg.run(
      'tr-s1',
      'sess-1',
      'tr-s1',
      'tool_result',
      JSON.stringify(JSON.stringify({ ok: true, xdt_delivered_files: [{ path: schedPdf, url: `xdt-file://local/?path=${encodeURIComponent(schedPdf)}` }] })),
      'call-s1',
      null,
      1100,
    );
    insertMsg.run(
      'tr-s2',
      'sess-1',
      'tr-s2',
      'tool_result',
      JSON.stringify(JSON.stringify({ xdt_image_url: schedImg })),
      'call-s2',
      null,
      1150,
    );
    insertMsg.run('u-cont', 'sess-1', 'cont-input', 'user', '继续', null, JSON.stringify({ autoResume: true }), 1200);
    insertMsg.run(
      'tr-s3',
      'sess-1',
      'tr-s3',
      'tool_result',
      JSON.stringify(JSON.stringify({ xdt_image_url: resumedImg })),
      'call-s3',
      null,
      1250,
    );
    insertMsg.run('u-priv', 'sess-1', 'priv-input', 'user', 'handle my private tax doc', null, null, 1300);
    insertMsg.run('tu-p1', 'sess-1', 'tu-p1', 'tool_use', JSON.stringify({ toolName: 'mcp__cindy__deliver_files', input: {} }), 'call-p1', null, 1300);
    insertMsg.run(
      'tr-p1',
      'sess-1',
      'tr-p1',
      'tool_result',
      JSON.stringify(JSON.stringify({ ok: true, xdt_delivered_files: [{ path: privatePdf, url: `xdt-file://local/?path=${encodeURIComponent(privatePdf)}` }] })),
      'call-p1',
      null,
      1300,
    );
    insertMsg.run(
      'tr-p2',
      'sess-1',
      'tr-p2',
      'tool_result',
      JSON.stringify(JSON.stringify({ xdt_image_url: privateImg })),
      'call-p2',
      null,
      1300,
    );

    const blobStore = makeBlobStore();
    const prepareReplyImages = createChatReplyImagePreparer({
      blobStore,
      db: () => dbState.snapshot!.client as unknown as ReturnType<typeof import('../../localDb/client/current.js').getDbClient>,
      materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
    });

    const boundedByNextUser = await prepareScheduledGroupReply(
      {
        text: '定时完成',
        turn: {
          sessionId: 'sess-1',
          workingDir: workDir,
          inputClientId: 'sched-input',
          turnStartedAt: 999,
          turnEndedAt: 1300,
        },
        assertCurrent: () => {},
      },
      { blobStore, prepareReplyImages },
    );

    expect(boundedByNextUser.attachments.map(item => item.name)).toEqual([
      path.basename(blobStore.resolveSafe(schedImg).absPath),
      'scheduled.pdf',
      path.basename(blobStore.resolveSafe(resumedImg).absPath),
    ]);

    const boundedByTurnEndedAt = await prepareScheduledGroupReply(
      {
        text: '定时完成',
        turn: {
          sessionId: 'sess-1',
          workingDir: workDir,
          inputClientId: 'sched-input',
          turnStartedAt: 999,
          turnEndedAt: 1180,
        },
        assertCurrent: () => {},
      },
      { blobStore, prepareReplyImages },
    );

    expect(boundedByTurnEndedAt.attachments.map(item => item.name)).toEqual([
      'scheduled.pdf',
      path.basename(blobStore.resolveSafe(schedImg).absPath),
    ]);
  });

  it('paginates tool results past 50 earlier rows when collecting scheduled images', async () => {
    const subagentImg = await seedBlob('sess-1', Buffer.concat([PNG_BYTES, Buffer.from([7, 7, 7])]), '.png');
    const finalImg = await seedBlob('sess-1', Buffer.concat([PNG_BYTES, Buffer.from([8, 8, 8])]), '.png');
    const insertMsg = sqlite.prepare(
      'INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );

    insertMsg.run('u-many', 'sess-1', 'many-input', 'user', 'generate after many tools', null, null, 2000);
    for (let i = 0; i < 60; i += 1) {
      insertMsg.run(
        `tr-plain-${i}`,
        'sess-1',
        `tr-plain-${i}`,
        'tool_result',
        JSON.stringify(JSON.stringify({ ok: true, output: `step ${i}` })),
        `call-plain-${i}`,
        null,
        2001 + i,
      );
    }
    for (let i = 0; i < 55; i += 1) {
      insertMsg.run(
        `tr-sub-${i}`,
        'sess-1',
        `tr-sub-${i}`,
        'tool_result',
        JSON.stringify(JSON.stringify({ xdt_image_url: subagentImg })),
        `call-sub-${i}`,
        JSON.stringify({ parentToolUseId: 'subagent-1' }),
        2100 + i,
      );
    }
    insertMsg.run(
      'tr-final',
      'sess-1',
      'tr-final',
      'tool_result',
      JSON.stringify(JSON.stringify({ xdt_image_url: finalImg })),
      'call-final',
      null,
      2300,
    );

    const blobStore = makeBlobStore();
    const prepareReplyImages = createChatReplyImagePreparer({
      blobStore,
      db: () => dbState.snapshot!.client as unknown as ReturnType<typeof import('../../localDb/client/current.js').getDbClient>,
      materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
    });

    const prepared = await prepareScheduledGroupReply(
      {
        text: '长链路定时任务完成',
        turn: {
          sessionId: 'sess-1',
          workingDir: workDir,
          inputClientId: 'many-input',
          turnStartedAt: 1999,
          turnEndedAt: 2400,
        },
        assertCurrent: () => {},
      },
      { blobStore, prepareReplyImages },
    );

    expect(prepared.unavailableMedia).toBe(false);
    expect(prepared.attachments.map(item => item.name)).toEqual([
      path.basename(blobStore.resolveSafe(finalImg).absPath),
    ]);
  });
});
