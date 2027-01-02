import { withToolCallAuthority } from '../../../../../../packages/lizi-mcps/src/tool-call-authority.js';
import { createTaskActionAuthorizer, getConfirmationAttachments } from '../taskActionAuthorization.js';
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

function insertSession(
  id: string,
  dir: string | null,
  remoteHostId: string | null = null,
  clearedAt: number | null = null,
) {
  sqlite
    .prepare('INSERT INTO sessions (id, working_dir, remote_host_id, status, cleared_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, dir, remoteHostId, 'active', clearedAt);
}

function insertUserMessageWithFiles(params: {
  id: string;
  sessionId: string;
  files: Array<Record<string, unknown>>;
  createdAt?: number;
  rewindAt?: number | null;
  agentMeta?: string | null;
}) {
  sqlite
    .prepare(
      'INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      params.id,
      params.sessionId,
      `client-${params.id}`,
      'user',
      JSON.stringify({ text: '请把这个发到群里', images: [], files: params.files }),
      null,
      params.agentMeta ?? null,
      params.createdAt ?? 1000,
      params.rewindAt ?? null,
    );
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

  it('builds a trusted confirmation summary and fails closed for disallowed paths', async () => {
    const file = path.join(workDir, 'deck.pdf');
    await fs.writeFile(file, Buffer.from('%PDF-1.7\ncontent'));
    const blobStore = makeBlobStore();

    const ok = await summarizeDirectGroupAttachments(
      'sess-1',
      true,
      { group_id: 'group-uuid', target_message_id: 'msg-1', attachments: ['deck.pdf'] },
      { blobStore, resolveTarget: async () => ({ ok: true, groupName: '产品研发群', isExternal: false, threadTitle: '产品计划' }) },
    );
    expect(ok).toEqual({
      ok: true,
      summary: {
        groupName: '产品研发群',
        isExternal: false,
        threadTitle: '产品计划',
        files: [{ name: 'deck.pdf', size: 16 }],
        totalBytes: 16,
      },
    });

    const denied = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'group-uuid', attachments: ['../outside/secret.txt'] },
      { blobStore },
    );
    expect(denied).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it.each([false, true])('allows an external attachment with delegated scope %s', async delegated => {
    await fs.writeFile(path.join(workDir, 'deck.pdf'), '%PDF-1.7');
    const resolveTarget = vi.fn(async () => ({ ok: true as const, groupName: '合作群', isExternal: true }));
    const confirm = vi.fn(async (_id: string, _tool: string, input: unknown) => {
      expect(getConfirmationAttachments(input)).toMatchObject({ groupName: '合作群', isExternal: true });
      return true;
    });
    const authorize = createTaskActionAuthorizer({
      capture: async () => delegated ? { key: 'task', delegated, ownerInput: false, assertCurrent: async () => {} } : null,
      confirm,
      summarizeDirectGroupAttachments: (id, thread, args) =>
        summarizeDirectGroupAttachments(id, thread, args, { blobStore: makeBlobStore(), resolveTarget }),
    });
    const send = vi.fn(async () => 'sent');
    expect(await withToolCallAuthority(authorize, {
      sessionId: 'sess-1', server: 'cindy_helper', tool: 'send_group_message',
      args: { group_id: '合作群', attachments: ['deck.pdf'] },
    }, send)).toBe('sent');
    expect(resolveTarget).toHaveBeenCalledTimes(delegated ? 1 : 0);
    expect(confirm).toHaveBeenCalledTimes(delegated ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('warns for external or unknown destinations and never substitutes the message ID', async () => {
    await fs.writeFile(path.join(workDir, 'deck.pdf'), '%PDF-1.7');
    for (const target of [
      { ok: true, groupName: '合作群', isExternal: true },
      { ok: true, groupName: '合作群' },
      { ok: false, errorCode: 'SERVICE_ERROR', message: 'unavailable' },
    ] as const) {
      const result = await summarizeDirectGroupAttachments('sess-1', true,
        { group_id: '合作群', target_message_id: 'msg-1', attachments: ['deck.pdf'] },
        { blobStore: makeBlobStore(), resolveTarget: async () => target });
      expect(result).toMatchObject({ ok: true, summary: { groupName: '合作群', isExternal: true } });
      expect(result).not.toHaveProperty('summary.threadTitle');
    }
  });

  it.each(['GROUP_NOT_FOUND', 'GROUP_ARCHIVED', 'GROUP_DISSOLVED', 'TARGET_MESSAGE_UNAVAILABLE'])(
    'preserves %s from the group service', async errorCode => {
      await fs.writeFile(path.join(workDir, 'deck.pdf'), '%PDF-1.7');
      const result = await summarizeDirectGroupAttachments('sess-1', true,
        { target_message_id: 'msg-1', attachments: ['deck.pdf'] },
        { blobStore: makeBlobStore(), resolveTarget: async () => ({ ok: false, errorCode, message: 'missing' }) });
      expect(result).toMatchObject({ ok: false, errorCode });
    },
  );

  it('allows outside-workspace files from current session active user messages with original display name and exact digest', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7\nquarterly-report-body\n');
    const diskPath = path.join(outsideDir, 'raw-upload-01.pdf');
    await fs.writeFile(diskPath, pdfBytes);
    const realDiskPath = await fs.realpath(diskPath);
    insertUserMessageWithFiles({
      id: 'u-att-1',
      sessionId: 'sess-1',
      files: [{ path: diskPath, name: 'fallback-name.pdf', originalName: '季度汇总.pdf' }],
      createdAt: 1000,
    });
    const blobStore = makeBlobStore();

    const prepared = await prepareExplicitGroupAttachments(
      {
        sessionId: 'sess-1',
        attachments: [diskPath, pathToFileURL(diskPath).href, realDiskPath],
      },
      { blobStore },
    );

    expect(prepared.attachments).toHaveLength(1);
    expect(prepared.attachments[0]).toMatchObject({
      name: '季度汇总.pdf',
      category: 'file',
      mimeType: 'application/pdf',
      size: pdfBytes.length,
    });
    expect(prepared.summary).toEqual({
      files: [{ name: '季度汇总.pdf', size: pdfBytes.length }],
      totalBytes: pdfBytes.length,
    });
    const bytes = await prepared.attachments[0]!.readBytes!();
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      createHash('sha256').update(pdfBytes).digest('hex'),
    );

    const summary = await summarizeDirectGroupAttachments(
      'sess-1',
      false,
      { group_id: 'group-uuid', attachments: [diskPath] },
      { blobStore, resolveTarget: async () => ({ ok: true, groupName: '内部研发群', isExternal: false }) },
    );
    expect(summary).toEqual({
      ok: true,
      summary: {
        groupName: '内部研发群',
        isExternal: false,
        files: [{ name: '季度汇总.pdf', size: pdfBytes.length }],
        totalBytes: pdfBytes.length,
      },
    });
  });

  it('sanitizes unsafe display names and supports local sessions without workingDir for authorized user attachments', async () => {
    insertSession('no-workdir-sess', null);
    const pdfBytes = Buffer.from('%PDF-1.7\nno-workdir');
    const diskPath = path.join(outsideDir, 'disk-doc.pdf');
    const unrelatedPath = path.join(outsideDir, 'unrelated.pdf');
    await fs.writeFile(diskPath, pdfBytes);
    await fs.writeFile(unrelatedPath, Buffer.from('%PDF-1.7\nunrelated'));
    insertUserMessageWithFiles({
      id: 'u-nw-1',
      sessionId: 'no-workdir-sess',
      files: [{ path: diskPath, originalName: '../escape.pdf', name: 'safe-report.pdf' }],
      createdAt: 1000,
    });
    const blobStore = makeBlobStore();

    const prepared = await prepareExplicitGroupAttachments(
      { sessionId: 'no-workdir-sess', attachments: [diskPath] },
      { blobStore },
    );
    expect(prepared.attachments).toHaveLength(1);
    expect(prepared.attachments[0]?.name).toBe('safe-report.pdf');

    await expect(
      prepareExplicitGroupAttachments(
        { sessionId: 'no-workdir-sess', attachments: [unrelatedPath] },
        { blobStore },
      ),
    ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });

    await expect(
      prepareExplicitGroupAttachments(
        { sessionId: 'no-workdir-sess', attachments: ['relative.pdf'] },
        { blobStore },
      ),
    ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });
  });

  it('rejects other-session, rewound, pre-clear, excluded-meta, remote-session, and unrelated outside files without reading them', async () => {
    insertSession('other-sess', workDir);
    insertSession('cleared-sess', workDir, null, 2000);
    insertSession('remote-user-att', workDir, 'ssh-host-1');

    const otherPdf = path.join(outsideDir, 'other-session.pdf');
    const rewoundPdf = path.join(outsideDir, 'rewound.pdf');
    const preClearPdf = path.join(outsideDir, 'pre-clear.pdf');
    const boundaryClearPdf = path.join(outsideDir, 'boundary-clear.pdf');
    const postClearPdf = path.join(outsideDir, 'post-clear.pdf');
    const guestPdf = path.join(outsideDir, 'guest.pdf');
    const feishuGuestScopePdf = path.join(outsideDir, 'feishu-guest-scope.pdf');
    const peerInboxPdf = path.join(outsideDir, 'peer-inbox.pdf');
    const silentInputPdf = path.join(outsideDir, 'silent-input.pdf');
    const delegatedPdf = path.join(outsideDir, 'delegated.pdf');
    const pluginPdf = path.join(outsideDir, 'plugin.pdf');
    const malformedMetaPdf = path.join(outsideDir, 'malformed-meta.pdf');
    const unrelatedPdf = path.join(outsideDir, 'unrelated.pdf');
    const remotePdf = path.join(outsideDir, 'remote-local.pdf');

    for (const file of [
      otherPdf,
      rewoundPdf,
      preClearPdf,
      boundaryClearPdf,
      postClearPdf,
      guestPdf,
      feishuGuestScopePdf,
      peerInboxPdf,
      silentInputPdf,
      delegatedPdf,
      pluginPdf,
      malformedMetaPdf,
      unrelatedPdf,
      remotePdf,
    ]) {
      await fs.writeFile(file, Buffer.from('%PDF-1.7\nsecret'));
    }

    insertUserMessageWithFiles({
      id: 'u-other',
      sessionId: 'other-sess',
      files: [{ path: otherPdf, name: 'other-session.pdf' }],
    });
    insertUserMessageWithFiles({
      id: 'u-rewound',
      sessionId: 'sess-1',
      files: [{ path: rewoundPdf, name: 'rewound.pdf' }],
      rewindAt: 1500,
    });
    insertUserMessageWithFiles({
      id: 'u-guest',
      sessionId: 'sess-1',
      files: [{ path: guestPdf, name: 'guest.pdf' }],
      agentMeta: JSON.stringify({ channelGuestInput: true }),
    });
    insertUserMessageWithFiles({
      id: 'u-feishu-guest-scope',
      sessionId: 'sess-1',
      files: [{ path: feishuGuestScopePdf, name: 'feishu-guest-scope.pdf' }],
      agentMeta: JSON.stringify({ feishuGuestScope: 'mutating' }),
    });
    insertUserMessageWithFiles({
      id: 'u-peer-inbox',
      sessionId: 'sess-1',
      files: [{ path: peerInboxPdf, name: 'peer-inbox.pdf' }],
      agentMeta: JSON.stringify({ peerInbox: { messageId: 'peer-msg-1' } }),
    });
    insertUserMessageWithFiles({
      id: 'u-silent-input',
      sessionId: 'sess-1',
      files: [{ path: silentInputPdf, name: 'silent-input.pdf' }],
      agentMeta: JSON.stringify({ silentInput: true }),
    });
    insertUserMessageWithFiles({
      id: 'u-delegated',
      sessionId: 'sess-1',
      files: [{ path: delegatedPdf, name: 'delegated.pdf' }],
      agentMeta: JSON.stringify({ origin: { kind: 'session', senderSessionId: 'peer-1' } }),
    });
    insertUserMessageWithFiles({
      id: 'u-plugin',
      sessionId: 'sess-1',
      files: [{ path: pluginPdf, name: 'plugin.pdf' }],
      agentMeta: JSON.stringify({ sourcePlugin: { pluginId: 'plug-1' } }),
    });
    insertUserMessageWithFiles({
      id: 'u-malformed',
      sessionId: 'sess-1',
      files: [{ path: malformedMetaPdf, name: 'malformed-meta.pdf' }],
      agentMeta: '{broken-json',
    });
    insertUserMessageWithFiles({
      id: 'u-pre-clear',
      sessionId: 'cleared-sess',
      files: [{ path: preClearPdf, name: 'pre-clear.pdf' }],
      createdAt: 1999,
    });
    insertUserMessageWithFiles({
      id: 'u-boundary-clear',
      sessionId: 'cleared-sess',
      files: [{ path: boundaryClearPdf, name: 'boundary-clear.pdf' }],
      createdAt: 2000,
    });
    insertUserMessageWithFiles({
      id: 'u-post-clear',
      sessionId: 'cleared-sess',
      files: [{ path: postClearPdf, name: 'post-clear.pdf' }],
      createdAt: 2001,
    });
    insertUserMessageWithFiles({
      id: 'u-remote',
      sessionId: 'remote-user-att',
      files: [{ path: remotePdf, name: 'remote-local.pdf' }],
      createdAt: 1000,
    });

    const blobStore = makeBlobStore();
    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    try {
      for (const deniedPath of [
        otherPdf,
        rewoundPdf,
        guestPdf,
        feishuGuestScopePdf,
        peerInboxPdf,
        silentInputPdf,
        delegatedPdf,
        pluginPdf,
        malformedMetaPdf,
        unrelatedPdf,
      ]) {
        await expect(
          prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [deniedPath] }, { blobStore }),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      }

      for (const clearedPath of [preClearPdf, boundaryClearPdf]) {
        await expect(
          prepareExplicitGroupAttachments({ sessionId: 'cleared-sess', attachments: [clearedPath] }, { blobStore }),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      }

      await expect(
        prepareExplicitGroupAttachments({ sessionId: 'remote-user-att', attachments: [remotePdf] }, { blobStore }),
      ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });

      expect(openSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      readFileSpy.mockRestore();
    }

    const postClearPrepared = await prepareExplicitGroupAttachments(
      { sessionId: 'cleared-sess', attachments: [postClearPdf] },
      { blobStore },
    );
    expect(postClearPrepared.attachments).toHaveLength(1);
    expect(postClearPrepared.attachments[0]?.name).toBe('post-clear.pdf');
  });

  it('rejects session user attachments replaced by symlinks, hard links, or mutated/rewound before readBytes', async () => {
    const targetSecret = path.join(outsideDir, 'target-secret.pdf');
    const symlinkAtt = path.join(outsideDir, 'symlink-att.pdf');
    const hardlinkAtt = path.join(outsideDir, 'hardlink-att.pdf');
    const hardlinkTwin = path.join(outsideDir, 'hardlink-twin.pdf');
    const mutatedAtt = path.join(outsideDir, 'mutated-att.pdf');
    const swappedToSymlinkAtt = path.join(outsideDir, 'swapped-link-att.pdf');
    const rewoundLaterAtt = path.join(outsideDir, 'rewound-later-att.pdf');
    const hardlinkLaterAtt = path.join(outsideDir, 'hardlink-later-att.pdf');
    const hardlinkLaterTwin = path.join(outsideDir, 'hardlink-later-twin.pdf');

    await fs.writeFile(targetSecret, Buffer.from('%PDF-1.7\nsecret'));
    await fs.symlink(targetSecret, symlinkAtt);
    await fs.writeFile(hardlinkAtt, Buffer.from('%PDF-1.7\nhard'));
    await fs.link(hardlinkAtt, hardlinkTwin);
    await fs.writeFile(mutatedAtt, Buffer.from('%PDF-1.7\noriginal-content'));
    await fs.writeFile(swappedToSymlinkAtt, Buffer.from('%PDF-1.7\nbefore-swap'));
    await fs.writeFile(rewoundLaterAtt, Buffer.from('%PDF-1.7\nbefore-rewind'));
    await fs.writeFile(hardlinkLaterAtt, Buffer.from('%PDF-1.7\nbefore-hardlink'));

    insertUserMessageWithFiles({
      id: 'u-sec-1',
      sessionId: 'sess-1',
      files: [
        { path: symlinkAtt, name: 'symlink-att.pdf' },
        { path: hardlinkAtt, name: 'hardlink-att.pdf' },
        { path: mutatedAtt, name: 'mutated-att.pdf' },
        { path: swappedToSymlinkAtt, name: 'swapped-link-att.pdf' },
        { path: hardlinkLaterAtt, name: 'hardlink-later-att.pdf' },
      ],
      createdAt: 1000,
    });
    insertUserMessageWithFiles({
      id: 'u-sec-rewind',
      sessionId: 'sess-1',
      files: [{ path: rewoundLaterAtt, name: 'rewound-later-att.pdf' }],
      createdAt: 1001,
    });

    const blobStore = makeBlobStore();

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [symlinkAtt] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });

    await expect(
      prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [hardlinkAtt] }, { blobStore }),
    ).rejects.toMatchObject({ errorCode: 'ATTACHMENT_UNAVAILABLE' });

    const preparedMutated = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [mutatedAtt] },
      { blobStore },
    );
    await fs.writeFile(mutatedAtt, Buffer.from('%PDF-1.7\ntampered-content-xyz'));
    await expect(preparedMutated.attachments[0]!.readBytes!()).rejects.toMatchObject({
      message: 'ATTACHMENT_UNAVAILABLE',
    });

    const preparedSwapped = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [swappedToSymlinkAtt] },
      { blobStore },
    );
    await fs.unlink(swappedToSymlinkAtt);
    await fs.symlink(targetSecret, swappedToSymlinkAtt);
    await expect(preparedSwapped.attachments[0]!.readBytes!()).rejects.toMatchObject({
      message: 'ATTACHMENT_UNAVAILABLE',
    });

    const preparedHardlinkLater = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [hardlinkLaterAtt] },
      { blobStore },
    );
    await fs.link(hardlinkLaterAtt, hardlinkLaterTwin);
    await expect(preparedHardlinkLater.attachments[0]!.readBytes!()).rejects.toMatchObject({
      message: 'ATTACHMENT_UNAVAILABLE',
    });

    const preparedRewound = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [rewoundLaterAtt] },
      { blobStore },
    );
    sqlite.prepare('UPDATE messages SET rewind_at = 2000 WHERE id = ?').run('u-sec-rewind');
    await expect(preparedRewound.attachments[0]!.readBytes!()).rejects.toMatchObject({
      message: 'ATTACHMENT_UNAVAILABLE',
    });

    const inFlightAtt = path.join(outsideDir, 'in-flight-mutated.pdf');
    await fs.writeFile(inFlightAtt, Buffer.from('%PDF-1.7\nin-flight-body-initial'));
    insertUserMessageWithFiles({
      id: 'u-sec-inflight',
      sessionId: 'sess-1',
      files: [{ path: inFlightAtt, name: 'in-flight-mutated.pdf' }],
      createdAt: 1002,
    });
    const preparedInFlight = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [inFlightAtt] },
      { blobStore },
    );
    const realInFlight = await fs.realpath(inFlightAtt);
    const originalOpen = fs.open.bind(fs);
    let mutatedDuringRead = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (targetPath, flags, mode) => {
      const handle = await originalOpen(targetPath, flags, mode);
      if (String(targetPath) !== realInFlight || mutatedDuringRead) return handle;
      const originalRead = handle.read.bind(handle);
      let releaseRead!: () => void;
      const paused = new Promise<void>(resolve => { releaseRead = resolve; });
      let hitRead = false;
      handle.read = (async (...args: Parameters<typeof handle.read>) => {
        const result = await originalRead(...args);
        if (!hitRead) {
          hitRead = true;
          mutatedDuringRead = true;
          await fs.appendFile(inFlightAtt, '\nmutated-mid-read');
          releaseRead();
          await paused;
        }
        return result;
      }) as typeof handle.read;
      return handle;
    });
    try {
      await expect(preparedInFlight.attachments[0]!.readBytes!()).rejects.toMatchObject({
        message: 'ATTACHMENT_UNAVAILABLE',
      });
      expect(mutatedDuringRead).toBe(true);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('matches literal percent-encoded filenames by both bare path and file URL while preserving workspace symlink MIME behavior', async () => {
    const percentPdf = path.join(outsideDir, 'Q1%20Report.pdf');
    const percentBytes = Buffer.from('%PDF-1.7\npercent-literal');
    await fs.writeFile(percentPdf, percentBytes);
    insertUserMessageWithFiles({
      id: 'u-percent-1',
      sessionId: 'sess-1',
      files: [{ path: percentPdf, originalName: 'Q1%20Report.pdf', name: 'Q1%20Report.pdf' }],
      createdAt: 1000,
    });

    const targetWorkspacePdf = path.join(workDir, 'file.pdf');
    const extensionlessLink = path.join(workDir, 'report');
    await fs.writeFile(targetWorkspacePdf, Buffer.from('%PDF-1.7\nworkspace-target'));
    await fs.symlink(targetWorkspacePdf, extensionlessLink);

    const blobStore = makeBlobStore();
    const byBarePath = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [percentPdf] },
      { blobStore },
    );
    expect(byBarePath.attachments).toHaveLength(1);
    expect(byBarePath.attachments[0]).toMatchObject({
      name: 'Q1%20Report.pdf',
      mimeType: 'application/pdf',
      size: percentBytes.length,
    });
    expect(await byBarePath.attachments[0]!.readBytes!()).toEqual(percentBytes);

    const byFileUrl = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [pathToFileURL(percentPdf).href] },
      { blobStore },
    );
    expect(byFileUrl.attachments).toHaveLength(1);
    expect(byFileUrl.attachments[0]?.name).toBe('Q1%20Report.pdf');

    const workspacePrepared = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: ['report'] },
      { blobStore },
    );
    expect(workspacePrepared.attachments).toHaveLength(1);
    expect(workspacePrepared.attachments[0]).toMatchObject({
      name: 'report',
      category: 'file',
      mimeType: 'application/octet-stream',
    });

    insertSession('sess-percent-pages', workDir);
    const literalPdf = path.join(outsideDir, 'Page%20Doc.pdf');
    const decodedPdf = path.join(outsideDir, 'Page Doc.pdf');
    const warmCachePdf = path.join(outsideDir, 'warm-cache.pdf');
    const literalBytes = Buffer.from('%PDF-1.7\nliteral-A');
    const decodedBytes = Buffer.from('%PDF-1.7\ndecoded-B');
    const warmBytes = Buffer.from('%PDF-1.7\nwarm-C');
    await fs.writeFile(literalPdf, literalBytes);
    await fs.writeFile(decodedPdf, decodedBytes);
    await fs.writeFile(warmCachePdf, warmBytes);

    insertUserMessageWithFiles({
      id: 'u-pp-literal',
      sessionId: 'sess-percent-pages',
      files: [{ path: literalPdf, originalName: 'Page%20Doc.pdf', name: 'Page%20Doc.pdf' }],
      createdAt: 1000,
    });
    insertUserMessageWithFiles({
      id: 'u-pp-decoded',
      sessionId: 'sess-percent-pages',
      files: [{ path: decodedPdf, originalName: 'Page Doc.pdf', name: 'Page Doc.pdf' }],
      createdAt: 1001,
    });
    for (let i = 1; i <= 48; i += 1) {
      insertUserMessageWithFiles({
        id: `u-pp-filler-${i}`,
        sessionId: 'sess-percent-pages',
        files: [{ path: path.join(outsideDir, `filler-${i}.pdf`), name: `filler-${i}.pdf` }],
        createdAt: 1001 + i,
      });
    }
    insertUserMessageWithFiles({
      id: 'u-pp-warm',
      sessionId: 'sess-percent-pages',
      files: [{ path: warmCachePdf, originalName: 'warm-cache.pdf', name: 'warm-cache.pdf' }],
      createdAt: 1100,
    });

    const coldLiteral = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-percent-pages', attachments: [literalPdf] },
      { blobStore },
    );
    expect(coldLiteral.attachments).toHaveLength(1);
    expect(coldLiteral.attachments[0]?.name).toBe('Page%20Doc.pdf');
    expect(await coldLiteral.attachments[0]!.readBytes!()).toEqual(literalBytes);

    const warmThenLiteral = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-percent-pages', attachments: [warmCachePdf, literalPdf] },
      { blobStore },
    );
    expect(warmThenLiteral.attachments.map(item => item.name)).toEqual(['warm-cache.pdf', 'Page%20Doc.pdf']);
    expect(await warmThenLiteral.attachments[1]!.readBytes!()).toEqual(literalBytes);
  });

  it('finds earlier session attachments past 2000 plain-text messages with empty files arrays and 55 newer file messages', async () => {
    const olderPdf = path.join(outsideDir, 'older-report.pdf');
    const olderBytes = Buffer.from('%PDF-1.7\nolder');
    await fs.writeFile(olderPdf, olderBytes);
    insertUserMessageWithFiles({
      id: 'u-old-0',
      sessionId: 'sess-1',
      files: [{ path: olderPdf, originalName: '历史合同.pdf', name: 'older-report.pdf' }],
      createdAt: 1000,
    });
    const insertMsg = sqlite.prepare(
      'INSERT INTO messages (id, session_id, client_id, role, content, tool_use_id, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const seedMany = sqlite.transaction(() => {
      for (let i = 1; i <= 55; i += 1) {
        insertMsg.run(
          `u-newer-${i}`,
          'sess-1',
          `client-u-newer-${i}`,
          'user',
          JSON.stringify({
            text: 'newer attachment',
            images: [],
            files: [{ path: path.join(outsideDir, `other-${i}.pdf`), name: `other-${i}.pdf` }],
          }),
          null,
          null,
          1000 + i,
          null,
        );
      }
      const emptyFilesEnvelope = JSON.stringify({ text: 'plain chat turn', images: [], files: [] });
      for (let i = 1; i <= 2005; i += 1) {
        insertMsg.run(
          `u-plain-${i}`,
          'sess-1',
          `client-u-plain-${i}`,
          'user',
          emptyFilesEnvelope,
          null,
          null,
          2000 + i,
          null,
        );
      }
    });
    seedMany();

    const prepared = await prepareExplicitGroupAttachments(
      { sessionId: 'sess-1', attachments: [olderPdf] },
      { blobStore: makeBlobStore() },
    );
    expect(prepared.attachments).toHaveLength(1);
    expect(prepared.attachments[0]?.name).toBe('历史合同.pdf');
    expect(await prepared.attachments[0]!.readBytes!()).toEqual(olderBytes);
  });

  it('preserves trailing whitespace in recorded attachment paths without authorizing trimmed sibling files', async () => {
    const unattachedSibling = path.join(outsideDir, 'report.pdf');
    const trailingSpacePath = `${unattachedSibling} `;
    const unattachedBytes = Buffer.from('%PDF-1.7\nunattached-secret');
    const trailingSpaceBytes = Buffer.from('%PDF-1.7\nattached-trailing-space');
    await fs.writeFile(unattachedSibling, unattachedBytes);
    insertUserMessageWithFiles({
      id: 'u-trailing-1',
      sessionId: 'sess-1',
      files: [
        { path: '   ', name: 'blank.pdf' },
        { path: trailingSpacePath, originalName: 'report.pdf', name: 'report.pdf' },
      ],
      createdAt: 1000,
    });

    const blobStore = makeBlobStore();
    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    try {
      await expect(
        prepareExplicitGroupAttachments(
          { sessionId: 'sess-1', attachments: ['   '] },
          { blobStore },
        ),
      ).rejects.toMatchObject({ errorCode: 'INVALID_ATTACHMENT' });
      await expect(
        prepareExplicitGroupAttachments(
          { sessionId: 'sess-1', attachments: [unattachedSibling] },
          { blobStore },
        ),
      ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      expect(openSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      readFileSpy.mockRestore();
    }

    if (process.platform !== 'win32') {
      await fs.writeFile(trailingSpacePath, trailingSpaceBytes);
      const byBarePath = await prepareExplicitGroupAttachments(
        { sessionId: 'sess-1', attachments: [trailingSpacePath] },
        { blobStore },
      );
      expect(byBarePath.attachments).toHaveLength(1);
      expect(await byBarePath.attachments[0]!.readBytes!()).toEqual(trailingSpaceBytes);

      const byFileUrl = await prepareExplicitGroupAttachments(
        { sessionId: 'sess-1', attachments: [pathToFileURL(trailingSpacePath).href] },
        { blobStore },
      );
      expect(byFileUrl.attachments).toHaveLength(1);
      expect(await byFileUrl.attachments[0]!.readBytes!()).toEqual(trailingSpaceBytes);

      const onlyTrimmedAttached = path.join(outsideDir, 'clean.pdf');
      await fs.writeFile(onlyTrimmedAttached, Buffer.from('%PDF-1.7\nclean'));
      await fs.writeFile(`${onlyTrimmedAttached} `, Buffer.from('%PDF-1.7\nunattached-space'));
      insertUserMessageWithFiles({
        id: 'u-clean-1',
        sessionId: 'sess-1',
        files: [{ path: onlyTrimmedAttached, originalName: 'clean.pdf', name: 'clean.pdf' }],
        createdAt: 1001,
      });
      await expect(
        prepareExplicitGroupAttachments(
          { sessionId: 'sess-1', attachments: [`${onlyTrimmedAttached} `] },
          { blobStore },
        ),
      ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
    }
  });

  it('rejects recorded attachment paths containing dot segments so lexical resolution cannot authorize another file', async () => {
    const downloadsDir = path.join(outsideDir, 'downloads');
    const otherRoot = path.join(outsideDir, 'other-root');
    const otherSubdir = path.join(otherRoot, 'subdir');
    await fs.mkdir(downloadsDir, { recursive: true });
    await fs.mkdir(otherSubdir, { recursive: true });

    const unattachedInDownloads = path.join(downloadsDir, 'secret-report.pdf');
    const targetInOtherRoot = path.join(otherRoot, 'secret-report.pdf');
    await fs.writeFile(unattachedInDownloads, Buffer.from('%PDF-1.7\nunattached-downloads-secret'));
    await fs.writeFile(targetInOtherRoot, Buffer.from('%PDF-1.7\nother-root-target'));

    const linkPath = path.join(downloadsDir, 'link');
    if (process.platform !== 'win32') {
      await fs.symlink(otherSubdir, linkPath);
    }
    const dotSegmentRecordedPath = `${linkPath}${path.sep}..${path.sep}secret-report.pdf`;
    const curSegmentRecordedPath = `${downloadsDir}${path.sep}.${path.sep}secret-report.pdf`;
    const trailingSepRecordedPath = `${unattachedInDownloads}${path.sep}`;
    insertUserMessageWithFiles({
      id: 'u-dot-seg-1',
      sessionId: 'sess-1',
      files: [
        { path: dotSegmentRecordedPath, originalName: 'secret-report.pdf', name: 'secret-report.pdf' },
        { path: curSegmentRecordedPath, originalName: 'secret-report.pdf', name: 'secret-report.pdf' },
        { path: trailingSepRecordedPath, originalName: 'secret-report.pdf', name: 'secret-report.pdf' },
      ],
      createdAt: 1000,
    });

    const blobStore = makeBlobStore();
    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    try {
      for (const candidate of [unattachedInDownloads, dotSegmentRecordedPath, curSegmentRecordedPath]) {
        await expect(
          prepareExplicitGroupAttachments({ sessionId: 'sess-1', attachments: [candidate] }, { blobStore }),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      }
      expect(openSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      readFileSpy.mockRestore();
    }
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
