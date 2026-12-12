import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ root: '', payloads: [] as string[] }));
vi.mock('../../../localDb/agentInputQueueSnapshots.js', () => ({ loadAllQueueSnapshotPayloads: async () => holder.payloads }));

vi.mock('../../../appSessionState', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../appSessionState')>()),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(holder.root, ...parts),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  adoptStagedInboundFiles,
  imAttachmentsRoot,
  removeImSessionAttachmentDirs,
  resetInboundFileStagingForTests,
  sanitizeInboundFileName,
  STAGING_MAX_AGE_MS,
  stageInboundFile,
} from '../inboundFileStaging';

beforeEach(() => {
  holder.root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-inbound-files-'));
  resetInboundFileStagingForTests();
  holder.payloads = [];
});

afterEach(() => {
  fs.rmSync(holder.root, { recursive: true, force: true });
});

describe('inbound file staging', () => {
  it('stages under the owner-scoped im-attachments tree, never a legacy media dir', async () => {
    const staged = await stageInboundFile({
      integration: 'telegram',
      buffer: Buffer.from('pdf'),
      fileName: 'report.pdf',
    });
    expect(staged.absPath.startsWith(path.join(holder.root, 'im-attachments', 'telegram', 'staging'))).toBe(true);
    expect(staged.absPath.endsWith('-report.pdf')).toBe(true);
    expect(fs.readFileSync(staged.absPath, 'utf8')).toBe('pdf');
    await staged.discard();
    expect(fs.existsSync(staged.absPath)).toBe(false);
  });

  it('sanitizes untrusted platform file names', () => {
    expect(sanitizeInboundFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeInboundFileName('a<b>:c.pdf')).toBe('a_b__c.pdf');
    expect(sanitizeInboundFileName('...')).toBe('attachment');
    const longAscii = sanitizeInboundFileName(`${'x'.repeat(300)}.docx`);
    expect(Buffer.byteLength(longAscii)).toBeLessThanOrEqual(200);
    expect(longAscii.endsWith('.docx')).toBe(true);
  });

  it('truncates long CJK names by UTF-8 bytes so the staged file name stays under 255 bytes', async () => {
    const name = `${'报'.repeat(80)}.pdf`;
    const safe = sanitizeInboundFileName(name);
    expect(Buffer.byteLength(safe)).toBeLessThanOrEqual(200);
    expect(safe.endsWith('.pdf')).toBe(true);
    const staged = await stageInboundFile({ integration: 'telegram', buffer: Buffer.from('x'), fileName: name });
    expect(Buffer.byteLength(path.basename(staged.absPath))).toBeLessThanOrEqual(255);
  });

  it('moves staged files into the task directory in place and is idempotent', async () => {
    const staged = await stageInboundFile({ integration: 'feishu', buffer: Buffer.from('doc'), fileName: 'a.docx' });
    const outside = { kind: 'file' as const, absPath: '/blobs/x.mp4', originalName: 'x.mp4', mimeType: 'video/mp4' };
    const attachment = { kind: 'file' as const, absPath: staged.absPath, originalName: 'a.docx', mimeType: 'x' };

    await adoptStagedInboundFiles('session-1', [attachment, outside]);
    const expectedDir = path.join(holder.root, 'im-attachments', 'feishu', 'sessions', 'session-1');
    expect(path.dirname(attachment.absPath)).toBe(expectedDir);
    expect(fs.readFileSync(attachment.absPath, 'utf8')).toBe('doc');
    expect(fs.existsSync(staged.absPath)).toBe(false);
    expect(outside.absPath).toBe('/blobs/x.mp4');

    const adopted = attachment.absPath;
    await adoptStagedInboundFiles('session-1', [attachment]);
    expect(attachment.absPath).toBe(adopted);
  });

  it('copies a file already adopted by another task, leaving that task its own copy', async () => {
    const staged = await stageInboundFile({ integration: 'telegram', buffer: Buffer.from('doc'), fileName: 'a.pdf' });
    const attachment = { kind: 'file' as const, absPath: staged.absPath, originalName: 'a.pdf', mimeType: 'x' };
    await adoptStagedInboundFiles('task-a', [attachment]);
    const inA = attachment.absPath;

    await adoptStagedInboundFiles('task-b', [attachment]);
    expect(path.dirname(attachment.absPath)).toBe(
      path.join(holder.root, 'im-attachments', 'telegram', 'sessions', 'task-b'),
    );
    expect(path.basename(attachment.absPath).endsWith('-a.pdf')).toBe(true);
    expect(fs.readFileSync(inA, 'utf8')).toBe('doc');
    expect(fs.readFileSync(attachment.absPath, 'utf8')).toBe('doc');

    await removeImSessionAttachmentDirs('task-a');
    expect(fs.existsSync(attachment.absPath)).toBe(true);
  });

  it('refuses session ids that would escape the sessions root', async () => {
    const staged = await stageInboundFile({ integration: 'discord', buffer: Buffer.from('z'), fileName: 'z.zip' });
    const attachment = { kind: 'file' as const, absPath: staged.absPath, originalName: 'z.zip', mimeType: 'x' };
    await adoptStagedInboundFiles('../escape', [attachment]);
    expect(attachment.absPath).toBe(staged.absPath);
  });

  it('removes every channel directory of a deleted task, including WeChat', async () => {
    for (const channel of ['telegram', 'wechat']) {
      const dir = path.join(holder.root, 'im-attachments', channel, 'sessions', 'gone');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'f.pdf'), 'x');
    }
    const keep = path.join(holder.root, 'im-attachments', 'telegram', 'sessions', 'kept');
    fs.mkdirSync(keep, { recursive: true });

    await removeImSessionAttachmentDirs('gone');
    expect(fs.existsSync(path.join(holder.root, 'im-attachments', 'telegram', 'sessions', 'gone'))).toBe(false);
    expect(fs.existsSync(path.join(holder.root, 'im-attachments', 'wechat', 'sessions', 'gone'))).toBe(false);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('removes only under the root captured by the deleting account, not the current one', async () => {
    const accountA = imAttachmentsRoot();
    const dirA = path.join(accountA, 'telegram', 'sessions', 'same-id');
    fs.mkdirSync(dirA, { recursive: true });

    const previousRoot = holder.root;
    holder.root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-inbound-files-b-'));
    const dirB = path.join(imAttachmentsRoot(), 'telegram', 'sessions', 'same-id');
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirB, 'b.pdf'), 'b');

    await removeImSessionAttachmentDirs('same-id', accountA);
    expect(fs.existsSync(dirA)).toBe(false);
    expect(fs.readFileSync(path.join(dirB, 'b.pdf'), 'utf8')).toBe('b');

    fs.rmSync(holder.root, { recursive: true, force: true });
    holder.root = previousRoot;
  });

  it('keeps the authoritative staging file through retries and expires it only after inbox settlement', async () => {
    const staged = await stageInboundFile({ integration: 'telegram', buffer: Buffer.from('doc'), fileName: 'a.txt' });
    const attachment = { kind: 'file' as const, absPath: staged.absPath, originalName: 'a.txt', mimeType: 'text/plain' };
    holder.payloads = [JSON.stringify([{ type: 'task-inbox-ingress', value: JSON.stringify({ event: { attachments: [attachment] } }) }])];
    const attempt = { ...attachment };
    await adoptStagedInboundFiles('session-1', [attempt], true);
    expect(fs.readFileSync(attempt.absPath, 'utf8')).toBe('doc');
    expect(fs.readFileSync(staged.absPath, 'utf8')).toBe('doc');
    const repeated = { ...attachment };
    await adoptStagedInboundFiles('session-1', [repeated], true);
    expect(repeated.absPath).toBe(attempt.absPath);
    const obsolete = await stageInboundFile({ integration: 'telegram', buffer: Buffer.from('old'), fileName: 'old.txt' });
    const past = new Date(Date.now() - STAGING_MAX_AGE_MS - 1000);
    fs.utimesSync(staged.absPath, past, past);
    fs.utimesSync(obsolete.absPath, past, past);
    resetInboundFileStagingForTests();
    await stageInboundFile({ integration: 'telegram', buffer: Buffer.from('new'), fileName: 'new.txt' });
    await vi.waitFor(() => expect(fs.existsSync(obsolete.absPath)).toBe(false));
    expect(fs.existsSync(staged.absPath)).toBe(true);
    holder.payloads = [];
    resetInboundFileStagingForTests();
    await stageInboundFile({ integration: 'telegram', buffer: Buffer.from('next'), fileName: 'next.txt' });
    await vi.waitFor(() => expect(fs.existsSync(staged.absPath)).toBe(false));
    expect(fs.readFileSync(attempt.absPath, 'utf8')).toBe('doc');
  });

  it('sweeps unclaimed staging files past the age limit on the next stage', async () => {
    const old = await stageInboundFile({ integration: 'wecom', buffer: Buffer.from('old'), fileName: 'old.pdf' });
    const past = new Date(Date.now() - STAGING_MAX_AGE_MS - 60_000);
    fs.utimesSync(old.absPath, past, past);
    resetInboundFileStagingForTests();

    const fresh = await stageInboundFile({ integration: 'wecom', buffer: Buffer.from('new'), fileName: 'new.pdf' });
    await vi.waitFor(() => expect(fs.existsSync(old.absPath)).toBe(false));
    expect(fs.existsSync(fresh.absPath)).toBe(true);
  });
});
