import { createHash } from 'node:crypto';
import { renameSync, symlinkSync, unlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { provisionDecoupledWorkspace } from '../../workspace-migration/service.js';
import * as directories from '../../utils/pinnedDirectory.js';
import { attachmentSummary, issueAttachmentRef, resolveAttachmentRefs } from '../teammateAttachmentRefs.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return { ...actual, createLogger: (scope: string) => ({ ...actual.createLogger(scope), warn }) };
});

const target = { sessionId: 'task', teammateId: 'bot', groupId: 'group', threadRootId: 'thread' };
const pdf = Buffer.from('%PDF-1.4');
const limit = 25 * 1024 * 1024;

describe('teammate PDF attachments', () => {
  let root: string;
  let workingDir: string;
  beforeAll(async () => {
    await fs.mkdir('_tmp', { recursive: true });
    root = await fs.realpath(await fs.mkdtemp('_tmp/attachment-'));
    workingDir = path.join(root, 'work');
    await fs.mkdir(workingDir);
  });
  afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

  const issue = (file: string) => issueAttachmentRef({ ...target, source: { kind: 'workspace', workingDir, path: file } });

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0 || !['x64', 'arm64'].includes(process.arch))(
    'issues and resolves a PDF below a searchable but unreadable ancestor',
    async () => {
      const ancestor = path.join(root, 'traverse-only');
      const workspace = path.join(ancestor, 'workspace');
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(path.join(workspace, 'report.pdf'), pdf);
      await fs.chmod(ancestor, 0o311);
      try {
        await expect(fs.readdir(ancestor)).rejects.toMatchObject({ code: 'EACCES' });
        const issued = await issueAttachmentRef({
          ...target, source: { kind: 'workspace', workingDir: workspace, path: 'report.pdf' },
        });
        if (!issued.ok) throw new Error(issued.errorCode);
        expect(await resolveAttachmentRefs({ ...target, refs: [issued.ref] })).toMatchObject({
          ok: true, files: [{ bytes: pdf }],
        });
      } finally {
        await fs.chmod(ancestor, 0o700);
      }
    },
  );

  it('logs only bounded diagnostics for repeated attachment failures', async () => {
    warn.mockClear();
    const fail = (code: string) => issueAttachmentRef({
      ...target, source: { kind: 'private', name: 'report.pdf', read: async () => {
        throw Object.assign(new Error('sensitive details'), { code, path: '/private/report.pdf' });
      } },
    });
    for (const code of ['EACCES', 'EACCES', 'sensitive details']) {
      expect(await fail(code)).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
    }
    expect(warn.mock.calls).toEqual([
      ['Attachment operation failed', { stage: 'issue', code: 'EACCES' }],
      ['Attachment operation failed', { stage: 'issue', code: 'UNKNOWN' }],
    ]);
  });

  it.each([false, true])('accepts only a recorded workspace link and target identity (linked profile: %s)', async linked => {
    const previous = getUserDataDir();
    const physicalOwner = path.join(root, 'owner-' + linked);
    const owner = linked ? path.join(root, 'linked-owner') : physicalOwner;
    const drive = path.join(root, 'custom-' + linked);
    await fs.mkdir(path.join(physicalOwner, 'bots', target.teammateId), { recursive: true });
    if (linked) await fs.symlink(physicalOwner, owner, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.mkdir(drive);
    try {
      configureUserDataDir(owner);
      const workspace = await provisionDecoupledWorkspace(owner, target.teammateId, drive);
      const physical = await fs.realpath(workspace);
      await fs.mkdir(path.join(physical, 'nested'));
      await fs.writeFile(path.join(physical, 'nested', 'report.pdf'), pdf);
      const issueReport = (teammateId = target.teammateId, file = 'nested/report.pdf') => issueAttachmentRef({
        ...target, teammateId, source: { kind: 'workspace', workingDir: workspace, path: file },
      });
      const receipt = await issueReport();
      if (!receipt.ok) throw new Error(receipt.errorCode);
      const resolve = () => resolveAttachmentRefs({ ...target, refs: [receipt.ref] });
      expect(await resolve()).toMatchObject({ ok: true, files: [{ bytes: pdf }] });
      expect(await issueReport('other')).toMatchObject({ ok: false });
      const physicalFile = path.join(physical, 'nested', 'report.pdf');
      expect(await issueReport(undefined, path.join(workspace, 'nested', 'report.pdf'))).toMatchObject({ ok: true });
      expect(await issueReport(undefined, physical + '-other/report.pdf')).toEqual({ ok: false, errorCode: 'OUTSIDE_WORKSPACE' });
      expect(await issueReport('other', physicalFile)).toMatchObject({ ok: false });
      const absolute = await issueReport(undefined, physicalFile);
      if (!absolute.ok) throw new Error(absolute.errorCode);
      const resolveAbsolute = () => resolveAttachmentRefs({ ...target, refs: [absolute.ref] });
      expect(await resolveAbsolute()).toMatchObject({ ok: true, files: [{ bytes: pdf }] });
      await fs.rename(physical, path.join(drive, 'previous'));
      await fs.mkdir(path.join(physical, 'nested'), { recursive: true });
      await fs.writeFile(path.join(physical, 'nested', 'report.pdf'), pdf);
      expect(await issueReport(undefined, physicalFile)).toMatchObject({ ok: false });
      expect(await resolveAbsolute()).toMatchObject({ ok: false });
      expect(await issueReport()).toMatchObject({ ok: false });
      expect(await resolve()).toMatchObject({ ok: false });
    } finally {
      configureUserDataDir(previous);
    }
  });

  it('rejects a different pinned workspace even when the recorded path is current again', async () => {
    const previous = getUserDataDir();
    const owner = path.join(root, 'pin-owner');
    const drive = path.join(root, 'pin-drive');
    const replacement = path.join(root, 'replacement');
    await fs.mkdir(path.join(owner, 'bots', target.teammateId), { recursive: true });
    await fs.mkdir(drive);
    const originalPin = directories.pinDirectory;
    const pin = vi.spyOn(directories, 'pinDirectory');
    try {
      configureUserDataDir(owner);
      const workspace = await provisionDecoupledWorkspace(owner, target.teammateId, drive);
      const physical = await fs.realpath(workspace);
      for (const directory of [physical, replacement]) {
        await fs.mkdir(path.join(directory, 'nested'), { recursive: true });
        await fs.writeFile(path.join(directory, 'nested', 'report.pdf'), pdf);
      }
      const issueReport = () => issueAttachmentRef({
        ...target, source: { kind: 'workspace', workingDir: workspace, path: 'nested/report.pdf' },
      });
      const receipt = await issueReport();
      if (!receipt.ok) throw new Error(receipt.errorCode);
      const resolve = () => resolveAttachmentRefs({ ...target, refs: [receipt.ref] });
      let substitutions = 0;
      pin.mockImplementation((base, directory, options) => {
        if (directory !== path.join(physical, 'nested')) return originalPin(base, directory, options);
        substitutions++;
        if (process.platform === 'win32') {
          return originalPin(replacement, path.join(replacement, 'nested'), options);
        }
        const saved = path.join(root, 'pin-saved');
        renameSync(physical, saved);
        try {
          renameSync(replacement, physical);
          try {
            return originalPin(base, directory, options);
          } finally {
            renameSync(physical, replacement);
          }
        } finally {
          renameSync(saved, physical);
        }
      });
      expect.soft(await issueReport()).toMatchObject({ ok: false });
      expect.soft(await resolve()).toMatchObject({ ok: false });
      expect(substitutions).toBe(2);
      pin.mockRestore();
      expect(await issueReport()).toMatchObject({ ok: true });
    } finally {
      pin.mockRestore();
      configureUserDataDir(previous);
    }
  });

  it('checks a stable linked workspace ancestor under platform pinning rules', async () => {
    const parent = path.join(root, 'real-parent');
    const alias = path.join(root, 'parent-alias');
    await fs.mkdir(path.join(parent, 'ws'), { recursive: true });
    await fs.writeFile(path.join(parent, 'ws', 'report.pdf'), pdf);
    await fs.symlink(parent, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const base of [parent, alias]) {
      const issued = await issueAttachmentRef({
        ...target, source: { kind: 'workspace', workingDir: path.join(base, 'ws'), path: 'report.pdf' },
      });
      if (process.platform === 'win32' && base === alias) {
        expect(issued).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
        continue;
      }
      if (!issued.ok) throw new Error(issued.errorCode);
      expect(await resolveAttachmentRefs({ ...target, refs: [issued.ref] })).toMatchObject({
        ok: true, files: [{ bytes: pdf }],
      });
    }
  });

  it('rejects a direct workspace symlink outside the managed layout', async () => {
    const alias = path.join(root, 'unmanaged-root');
    await fs.symlink(workingDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(workingDir, 'direct.pdf'), pdf);
    expect(await issueAttachmentRef({
      ...target, source: { kind: 'workspace', workingDir: alias, path: 'direct.pdf' },
    })).toEqual({ ok: false, errorCode: 'UNSAFE_FILE' });
  });

  it('rejects a workspace link without a migration record', async () => {
    const home = path.join(root, 'unmanaged', 'bots', target.teammateId);
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(workingDir, 'unmanaged.pdf'), pdf);
    const workspace = path.join(home, 'workspace');
    await fs.symlink(workingDir, workspace, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await issueAttachmentRef({
      ...target, source: { kind: 'workspace', workingDir: workspace, path: 'unmanaged.pdf' },
    })).toMatchObject({ ok: false });
  });

  it('rejects an unapproved linked ancestor and a new ordinary root with identical contents', async () => {
    const home = path.join(root, 'ordinary-home');
    const saved = path.join(root, 'ordinary-saved');
    const other = path.join(root, 'other-home');
    const workspace = path.join(home, 'workspace');
    for (const dir of [home, other]) {
      await fs.mkdir(path.join(dir, 'workspace', 'reports'), { recursive: true });
      await fs.writeFile(path.join(dir, 'workspace', 'reports', 'file.pdf'), pdf);
    }
    const create = () => issueAttachmentRef({
      ...target, source: { kind: 'workspace', workingDir: workspace, path: 'reports/file.pdf' },
    });
    const issued = await create();
    if (!issued.ok) throw new Error(issued.errorCode);
    const resolve = () => resolveAttachmentRefs({ ...target, refs: [issued.ref] });
    const original = directories.pinDirectory;
    const pin = vi.spyOn(directories, 'pinDirectory').mockImplementation((base, dir, options) => {
      if (base !== workspace) return original(base, dir, options);
      renameSync(home, saved);
      try {
        symlinkSync(other, home, process.platform === 'win32' ? 'junction' : 'dir');
        try { return original(base, dir, options); }
        finally { unlinkSync(home); }
      } finally { renameSync(saved, home); }
    });
    try {
      expect.soft(await create()).toMatchObject({ ok: false });
      expect.soft(await resolve()).toMatchObject({ ok: false });
      expect(pin).toHaveBeenCalledTimes(2);
    } finally { pin.mockRestore(); }
    expect(await resolve()).toMatchObject({ ok: true });
    await fs.rename(home, saved);
    await fs.rename(other, home);
    expect(await resolve()).toMatchObject({ ok: false });
  });

  it('pins the approved logical workspace on issue and resolve', async () => {
    const previous = getUserDataDir();
    const profile = path.join(root, 'profile');
    const logical = path.join(root, 'approved');
    const workspace = path.join(logical, 'tasks', 'work');
    const reports = path.join(workspace, 'reports');
    await fs.mkdir(path.join(profile, 'tasks', 'work', 'reports'), { recursive: true });
    await fs.symlink(profile, logical, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(reports, 'result.pdf'), pdf);
    try {
      configureUserDataDir(logical);
      const issueReport = () => issueAttachmentRef({
        ...target, source: { kind: 'workspace', workingDir: workspace, path: 'reports/result.pdf' },
      });
      const issued = await issueReport();
      if (!issued.ok) throw new Error(issued.errorCode);
      const resolve = () => resolveAttachmentRefs({ ...target, refs: [issued.ref] });
      expect(await resolve()).toMatchObject({ ok: true, files: [{ bytes: pdf }] });
      await fs.rename(logical, path.join(root, 'previous-link'));
      await fs.symlink(profile, logical, process.platform === 'win32' ? 'junction' : 'dir');
      expect(await resolve()).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
      expect(await issueReport()).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
    } finally {
      configureUserDataDir(previous);
    }
  });

  it('requires a fresh pinned parent for both issuance and resolution of nested files', async () => {
    const parent = path.join(workingDir, 'reports', 'weekly');
    await fs.mkdir(parent, { recursive: true });
    const file = path.join(parent, 'nested.pdf');
    await fs.writeFile(file, pdf);
    const issued = await issue(file);
    if (!issued.ok) throw new Error(issued.errorCode);
    const resolve = () => resolveAttachmentRefs({ ...target, refs: [issued.ref] });
    const pin = vi.spyOn(directories, 'pinDirectory').mockImplementation(() => { throw new Error('Directory unavailable'); });
    try {
      expect(await issue(file)).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
      expect(await resolve()).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
    } finally {
      pin.mockRestore();
    }
    expect(await resolve()).toMatchObject({ ok: true, files: [{ bytes: pdf }] });
  });

  it('reads only from the pinned directory and releases it on a missing leaf', async () => {
    const file = path.join(workingDir, 'pinned.pdf');
    await fs.writeFile(file, pdf);
    const empty = path.join(workingDir, 'empty');
    await fs.mkdir(empty);
    const close = vi.fn();
    const stat = await fs.stat(empty, { bigint: true });
    const pin = vi.spyOn(directories, 'pinDirectory').mockReturnValue({ path: empty, stat, close });
    try {
      expect(await issue(file)).toEqual({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      pin.mockRestore();
    }
  });

  it.each([false, true])('checks the resolved group for a named destination (thread: %s)', async thread => {
    const bound = { ...target, groupId: '00000000-0000-4000-8000-000000000001', threadRootId: thread ? 'root' : undefined };
    const issued = await issueAttachmentRef({
      ...bound, source: { kind: 'private', name: 'report.pdf', read: async () => pdf },
      lookup: async (sessionId, selector, message) => ({
        ...bound, sessionId, groupId: selector === 'Reports' ? bound.groupId : 'other',
        groupName: selector, isExternal: false, threadTitle: message ? 'Review' : undefined,
      }),
    });
    if (!issued.ok) throw new Error(issued.errorCode);
    const summarize = (group: string) => attachmentSummary(bound.sessionId, thread, {
      attachment_refs: [issued.ref], group_id: group, target_message_id: thread ? 'message' : undefined,
    });
    expect(await summarize('Reports')).toMatchObject({ ok: true, summary: { groupName: 'Reports' } });
    expect(await summarize('Elsewhere')).toEqual({ ok: false, errorCode: 'TARGET_MISMATCH' });
  });

  it('uses platform path rules for absolute workspace paths and rejects sibling prefixes', async () => {
    await fs.writeFile(path.join(workingDir, 'case.pdf'), pdf);
    const alternate = path.join(root, 'WORK', 'case.pdf');
    if (process.platform === 'win32') {
      const issued = await issue(alternate.replace(/^[A-Z]:/, drive => drive.toLowerCase()));
      if (!issued.ok) throw new Error(issued.errorCode);
      expect(await resolveAttachmentRefs({ ...target, refs: [issued.ref] })).toMatchObject({ ok: true, files: [{ bytes: pdf }] });
    } else {
      expect(await issue(alternate)).toEqual({ ok: false, errorCode: 'OUTSIDE_WORKSPACE' });
    }
    expect(await issue(path.join(root, 'work-other', 'case.pdf'))).toEqual({ ok: false, errorCode: 'OUTSIDE_WORKSPACE' });
  });

  it('pins a workspace PDF to the original bytes for ten minutes', async () => {
    const file = path.join(workingDir, 'report.pdf');
    await fs.writeFile(file, pdf);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const result = await issue('report.pdf');
      expect(result).toMatchObject({ ok: true, name: 'report.pdf', size: pdf.length,
        sha256: createHash('sha256').update(pdf).digest('hex'), expiresAt: Date.now() + 600_000 });
      if (!result.ok) throw new Error(result.errorCode);
      const resolve = () => resolveAttachmentRefs({ ...target, refs: [result.ref] });
      const original = await resolve();
      await fs.writeFile(file, '%PDF-1.5');
      expect(original).toMatchObject({ ok: true, files: [{ bytes: pdf }] });
      expect(await resolve()).toEqual({ ok: false, errorCode: 'FILE_CHANGED' });
      await fs.writeFile(file, 'falsepdf');
      expect(await resolve()).toEqual({ ok: false, errorCode: 'INVALID_PDF' });
      vi.setSystemTime(result.expiresAt + 1000);
      expect(await resolve()).toEqual({ ok: false, errorCode: 'ATTACHMENT_EXPIRED' });
    } finally { vi.useRealTimers(); }
  });

  it('distinguishes invalid headers, path traversal and symbolic link escapes', async () => {
    await fs.writeFile(path.join(workingDir, 'fake.pdf'), 'not pdf');
    await fs.writeFile(path.join(root, 'outside.pdf'), pdf);
    await fs.symlink(path.join(root, 'outside.pdf'), path.join(workingDir, 'link.pdf'));
    expect(await issue('fake.pdf')).toEqual({ ok: false, errorCode: 'INVALID_PDF' });
    expect(await issue('../outside.pdf')).toEqual({ ok: false, errorCode: 'OUTSIDE_WORKSPACE' });
    expect(await issue('link.pdf')).toEqual({ ok: false, errorCode: 'SYMLINK_OUTSIDE_WORKSPACE' });
  });

  it('checks every binding before reading private deliveries and refuses changed bytes', async () => {
    const read = vi.fn(async () => pdf);
    const result = await issueAttachmentRef({ ...target, source: { kind: 'private', name: 'private.pdf', read } });
    if (!result.ok) throw new Error(result.errorCode);
    for (const key of Object.keys(target)) {
      expect(await resolveAttachmentRefs({ ...target, [key]: 'other', refs: [result.ref] }))
        .toEqual({ ok: false, errorCode: 'TARGET_MISMATCH' });
    }
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce(Buffer.from('%PDF-1.3'));
    expect(await resolveAttachmentRefs({ ...target, refs: [result.ref] })).toEqual({ ok: false, errorCode: 'FILE_CHANGED' });
  });

  it('accepts exact count, file and batch limits and rejects one extra byte or file', async () => {
    const sized = async (name: string, size: number) => {
      const file = path.join(workingDir, name);
      await fs.writeFile(file, pdf);
      await fs.truncate(file, size);
      return issue(name);
    };
    const large = await sized('large.pdf', limit);
    const small = await sized('small.pdf', 9);
    const rest = await sized('rest.pdf', limit - 8);
    if (!large.ok || !small.ok || !rest.ok) throw new Error('boundary file refused');
    const resolve = (refs: string[]) => resolveAttachmentRefs({ ...target, refs });
    expect((await resolve(Array(10).fill(small.ref))).ok).toBe(true);
    expect(await resolve(Array(11).fill(small.ref))).toEqual({ ok: false, errorCode: 'INVALID_ATTACHMENT_COUNT' });
    expect(await sized('over.pdf', limit + 1)).toEqual({ ok: false, errorCode: 'FILE_TOO_LARGE' });
    expect((await resolve(Array(4).fill(large.ref))).ok).toBe(true);
    expect(await resolve([large.ref, large.ref, large.ref, rest.ref, small.ref]))
      .toEqual({ ok: false, errorCode: 'ATTACHMENTS_TOO_LARGE' });
  });
});
