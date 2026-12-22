import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../../cindy-media/profileCachePaths';
import { writeProjectDocument } from '../projectDocumentCore';
import type { WorktreeMeta } from '../types';

let profile: string;
vi.mock('../../userDataPath', () => ({ getUserDataDir: () => profile }));

describe('snapshot document attachments', () => {
  let root: string;
  let meta: WorktreeMeta;
  let directory: string;
  const content = '## Status\n\n| task | done |\n| --- | --- |\n| build | yes |';
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'project-doc-')));
    profile = path.join(root, 'profile (local)');
    const baseRepo = path.join(root, 'project');
    meta = { baseRepo, path: path.join(baseRepo, '.cindy-worktrees', 'snapshot'), name: 'snapshot',
      branch: 'cindy/snapshot', sourceBranch: 'main', pendingCommit: 'a'.repeat(40), sessionId: 'ordinary-task',
      ownerStamp: { dataOwnerId: 'test-account' }, createdAt: new Date().toISOString() };
    await fs.mkdir(profile);
    await fs.mkdir(meta.path, { recursive: true });
    await fs.writeFile(path.join(meta.path, '.git'), 'gitdir: .cindy-pending-test\n');
    directory = chatAttachmentOwnerCacheRoot(profile, 'test-account');
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it.each(['docx', 'md', 'txt'])('creates a unique %s attachment outside both project and reservation', async format => {
    const write = () => writeProjectDocument(meta, { format, content, title: 'Report' }, () => {});
    const result = JSON.parse(await write());
    expect(fileURLToPath(result.url)).toBe(result.path);
    expect(result.markdown).toContain(result.url);
    expect(path.dirname(result.path)).toBe(directory);
    expect(path.extname(result.path)).toBe('.' + format);
    const data = await fs.readFile(result.path);
    if (format === 'docx') {
      const zip = await JSZip.loadAsync(data);
      expect(await zip.file('word/document.xml')!.async('text')).toContain('Status');
      expect(await zip.file('word/_rels/document.xml.rels')!.async('text')).not.toContain('TargetMode="External"');
    } else expect(data.toString()).toContain(content);
    expect(JSON.parse(await write()).path).not.toBe(result.path);
    expect(await fs.readdir(directory)).toHaveLength(2);
    expect(await fs.readdir(meta.baseRepo)).toEqual(['.cindy-worktrees']);
    expect(await fs.readdir(meta.path)).toEqual(['.git']);
  });

  it('rejects caller paths, external references and embedded resources before writing', async () => {
    for (const patch of [
      { outPath: 'named' }, { path: 'out' }, { format: 'pdf' }, { overwrite: true }, { content: '![x](./local)' },
      { content: '[here](file:///tmp/a)' }, { content: '<img src="a">' }, { content: 'https://example.com/' },
      { content: '[a]: ../file' }, { title: '![x](data:text/plain,data)' }, { content: 'x'.repeat(300000) },
    ]) await expect(writeProjectDocument(meta, { format: 'md', content, ...patch }, () => {})).rejects.toThrow();
    expect(await fs.readdir(profile)).toEqual([]);
  });

  it('rejects symlinked output roots and overlapping project directories', async () => {
    await fs.symlink(meta.path, chatAttachmentCacheRoot(profile), 'junction');
    await expect(writeProjectDocument(meta, { format: 'txt', content }, () => {})).rejects.toThrow();
    profile = meta.baseRepo;
    await expect(writeProjectDocument(meta, { format: 'txt', content }, () => {})).rejects.toThrow();
    expect(await fs.readdir(meta.path)).toEqual(['.git']);
  });

  it('removes staged or just-published output when the owner changes', async () => {
    let checks = 0;
    await expect(writeProjectDocument(meta, { format: 'md', content }, () => {
      if (++checks === 7) throw new Error('owner changed');
    })).rejects.toThrow('owner changed');
    expect(await fs.readdir(directory)).toEqual([]);
  });
});
