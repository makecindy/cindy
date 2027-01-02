import { mkdirSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_PEER_MAX_BYTES } from '@cindy/device-link';
import { extractTurnFiles } from '@cindy/maker-shared/payload-summary';
import { capToolResultTextForPersist } from '../../../shared/toolResultPersistCap';
import { projectMobileToolResult } from '../../device-link/mobileToolProjection';
import { deliverFiles, deliveryReference } from '../deliverFilesCore';

describe('deliverFiles', () => {
  let root: string;
  let workingDir: string;
  const authorize = vi.fn(async () => ({ allowed: false as const, reason: 'denied' }));
  const context = () => ({ workingDir, isCurrent: () => true, authorize });

  beforeEach(async () => {
    authorize.mockClear();
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'delivery-')));
    workingDir = path.join(root, 'work');
    await fs.mkdir(workingDir);
  });

  afterEach(async () => {
    await fs.rm(root, { force: true, recursive: true });
  });

  it('preserves original names, titles and order across disk and phone projection', async () => {
    const files = ['概览 (1)', '设计 #2', '预算&清单', '摘要', '记录'].map(name => ({ path: name + '.pdf', title: name }));
    for (const file of files) await fs.writeFile(path.join(workingDir, file.path), 'pdf');
    const result = await deliverFiles([...files, { path: path.join(workingDir, files[0]!.path) }], context());
    expect(result.ok).toBe(true);
    expect(authorize).not.toHaveBeenCalled();
    const long = JSON.stringify({ ...result, extra: 'x'.repeat(16000) });
    for (const content of [JSON.stringify(result), capToolResultTextForPersist(long), projectMobileToolResult(long)]) {
      const refs = extractTurnFiles('mcp__cindy__deliver_files', String(content));
      expect(refs.map(f => ({ path: f.name, title: f.title }))).toEqual(files);
      expect(refs.every(f => f.size === 3 && f.delivery === 'explicit')).toBe(true);
    }
  });

  it('keeps original files above 100 MiB and the peer transfer limit in desktop and phone history', async () => {
    const files = [
      { path: 'cover.txt', size: 1 },
      { path: 'original.mp4', size: 210 * 1024 * 1024 },
      { path: 'archive.zip', size: FILE_PEER_MAX_BYTES + 1 },
    ];
    for (const file of files) {
      const target = path.join(workingDir, file.path);
      await fs.writeFile(target, 'a');
      await fs.truncate(target, file.size);
    }
    const result = await deliverFiles(files.map(({ path }) => ({ path })), context());
    expect(result).toMatchObject({
      ok: true,
      xdt_delivered_files: files.map(file => deliveryReference(path.join(workingDir, file.path), file.size)),
    });
    const text = JSON.stringify({ ...result, extra: 'x'.repeat(16000) });
    for (const content of [capToolResultTextForPersist(text), projectMobileToolResult(text)]) {
      const refs = extractTurnFiles('mcp__cindy__deliver_files', String(content));
      expect(refs.map(file => ({ path: file.name, size: file.size }))).toEqual(files);
    }
  });

  it('denies sensitive, empty, missing and special files without partial delivery', async () => {
    for (const file of ['one', '.env', 'zero']) await fs.writeFile(path.join(workingDir, file), file === 'zero' ? '' : 'a');
    await fs.symlink('.env', path.join(workingDir, 'report.pdf'));
    for (const name of ['.', '.env', 'report.pdf', 'zero', 'missing', '//server/a', '']) {
      expect(await deliverFiles([{ path: 'one' }, { path: name }], context())).toMatchObject({ ok: false });
    }
    expect((await deliverFiles([], context())).ok).toBe(false);
    expect((await deliverFiles(Array(21).fill({ path: 'one' }), context())).ok).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('reports all missing and empty files by position, then delivers the repaired batch in order', async () => {
    const files = ['说明.md', '预算.xlsx', '海报.png', '附件.pdf', '清单.txt'].map(name => ({ path: name }));
    const write = (name: string, data: string) => fs.writeFile(path.join(workingDir, name), data);
    await write('说明.md', 'ok');
    await write('海报.png', '');
    await write('清单.txt', 'ok');
    const result = await deliverFiles(files, context());
    expect(result).toEqual({
      ok: false, errorCode: 'DELIVERY_FAILED',
      message: '本批未交付。第 2、4 个文件未找到。第 3 个文件为空。请核对后整批重试。',
    });
    for (const name of ['预算.xlsx', '海报.png', '附件.pdf']) await write(name, 'ok');
    expect(await deliverFiles(files, context())).toMatchObject({
      ok: true, xdt_delivered_files: files.map(file => deliveryReference(path.join(workingDir, file.path), 2)),
    });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('finds later failures after an empty file without opening subsequent files', async () => {
    await fs.writeFile(path.join(workingDir, 'empty'), '');
    await fs.writeFile(path.join(workingDir, 'valid'), 'ok');
    const open = vi.spyOn(fs, 'open');
    try {
      const files = ['empty', 'valid', 'absent', 'empty'].map(name => ({ path: name }));
      expect(await deliverFiles(files, context())).toEqual({
        ok: false, errorCode: 'DELIVERY_FAILED',
        message: '本批未交付。第 3 个文件未找到。第 1、4 个文件为空。请核对后整批重试。',
      });
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  it('preserves the first error for a single fault or when diagnosis would cross a file boundary', async () => {
    const missing = { path: 'missing' };
    const first = await deliverFiles([missing], context());
    expect(first).toMatchObject({ ok: false, message: expect.stringContaining('第 1 个文件') });
    await fs.writeFile(path.join(workingDir, 'valid'), 'ok');
    await fs.writeFile(path.join(workingDir, 'empty'), '');
    await fs.link(path.join(workingDir, 'valid'), path.join(workingDir, 'hardlink'));
    await fs.mkdir(path.join(workingDir, 'folder'));
    expect(await deliverFiles([missing, { path: 'valid' }], context())).toEqual(first);
    for (const name of ['.env', '../outside', 'folder/out', 'folder', 'hardlink', path.join(root, 'private')]) {
      expect(await deliverFiles([missing, { path: 'empty' }, { path: name }], context())).toEqual(first);
    }
    expect(authorize).not.toHaveBeenCalled();
  });

  it('discards batch diagnostics when the session expires during inspection', async () => {
    const stat = vi.spyOn(fs, 'lstat');
    const last = path.join(workingDir, 'second');
    try {
      const result = await deliverFiles([{ path: 'first' }, { path: 'second' }], {
        ...context(), isCurrent: () => !stat.mock.calls.some(([name]) => name === last),
      });
      expect(result).toEqual({ ok: false, errorCode: 'DELIVERY_FAILED', message: '任务或权限已改变，请重试。' });
    } finally {
      stat.mockRestore();
    }
  });

  it('discards positions if the working directory is replaced during diagnosis', async () => {
    const first = { path: 'first' };
    const fallback = await deliverFiles([first], context());
    const stat = vi.spyOn(fs, 'lstat');
    let swapped = false;
    try {
      const result = await deliverFiles([first, { path: 'second' }], {
        ...context(),
        isCurrent: () => {
          if (!swapped && stat.mock.calls.some(([name]) => name === path.join(workingDir, first.path))) {
            renameSync(workingDir, path.join(root, 'previous'));
            mkdirSync(workingDir);
            swapped = true;
          }
          return true;
        },
      });
      expect(swapped).toBe(true);
      expect(result).toEqual(fallback);
    } finally {
      stat.mockRestore();
    }
  });

  it('keeps the first SSH failure without probing any remaining paths', async () => {
    const statRemote = vi.fn(async () => ({ type: 'file', size: 0 }));
    const result = await deliverFiles([{ path: 'one' }, { path: 'two' }], {
      ...context(), workingDir: '/remote', sessionId: 'session', remoteHostId: 'host', statRemote,
    });
    expect(result).toEqual({ ok: false, errorCode: 'DELIVERY_FAILED', message: '第 1 个文件为空或大小无效。' });
    expect(statRemote).toHaveBeenCalledTimes(1);
  });

  it('checks the canonical outside path and rechecks earlier grants after subsequent approvals', async () => {
    const first = path.join(root, 'first.pdf');
    await fs.writeFile(first, 'a');
    await fs.writeFile(path.join(root, 'second.pdf'), 'b');
    await fs.symlink(first, path.join(workingDir, 'link.pdf'));
    const files = [{ path: 'link.pdf' }, { path: '../second.pdf' }];
    expect((await deliverFiles(files, context())).ok).toBe(false);
    expect(authorize).toHaveBeenCalledWith(first);
    let current = true;
    const result = await deliverFiles(files, { ...context(), authorize: async target => {
      if (target !== first) current = false;
      return { allowed: true, isCurrent: () => current };
    } });
    expect(result.ok).toBe(false);
  });

  it.each(['removed', 'rewritten', 'replaced', 'linked'])('rejects a file %s while the next approval is pending', async change => {
    const first = path.join(workingDir, 'invite.md');
    const second = path.join(root, 'poster.md');
    await fs.writeFile(first, 'Thu');
    await fs.writeFile(second, 'Tue');
    const frozen = new Date('2025-01-01T00:00:00Z');
    await fs.utimes(first, frozen, frozen);
    const approve = vi.fn(async () => {
      if (change === 'removed') await fs.unlink(first);
      if (change === 'rewritten') await fs.writeFile(first, 'Tue');
      if (change === 'replaced') {
        const swap = path.join(workingDir, 'new.md');
        await fs.writeFile(swap, 'Tue');
        await fs.utimes(swap, frozen, frozen);
        await fs.rename(swap, first);
      }
      if (change === 'linked') await fs.link(first, path.join(root, 'shared.md'));
      return { allowed: true as const };
    });
    const files = [{ path: 'invite.md' }, { path: '../poster.md' }];
    const outcome = await deliverFiles(files, { ...context(), authorize: approve });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ ok: false, errorCode: 'DELIVERY_FAILED', message: expect.stringContaining('第 1 个文件') });
    expect(outcome).not.toHaveProperty('xdt_delivered_files');
  });

  it('keeps an unchanged batch in order without prompting twice and respects a revoked grant', async () => {
    const first = path.join(root, 'one.md');
    const second = path.join(root, 'two.md');
    await fs.writeFile(first, 'one');
    await fs.writeFile(second, 'two');
    const files = [{ path: '../one.md' }, { path: '../two.md' }];
    for (const revoke of [false, true]) {
      let valid = true;
      const approve = vi.fn(async (target: string) => {
        if (target === second && revoke) valid = false;
        return { allowed: true as const, isCurrent: () => valid };
      });
      const outcome = await deliverFiles(files, { ...context(), authorize: approve });
      expect(approve.mock.calls).toEqual([[first], [second]]);
      if (revoke) {
        expect(outcome.ok).toBe(false);
        expect(outcome).not.toHaveProperty('xdt_delivered_files');
      } else {
        expect(outcome).toMatchObject({ ok: true, xdt_delivered_files: [deliveryReference(first, 3), deliveryReference(second, 3)] });
      }
    }
  });

  it('accepts large SSH references but rejects invalid file sizes', async () => {
    const deliver = (size: number) => deliverFiles([{ path: 'archive.zip' }], {
      ...context(), workingDir: '/remote', sessionId: 'session', remoteHostId: 'host-1',
      statRemote: async () => ({ type: 'file', size }),
    });
    const size = 8 * 1024 ** 3;
    expect(await deliver(size)).toMatchObject({ ok: true, xdt_delivered_files: [{ size }] });
    for (const invalid of [0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await deliver(invalid)).toMatchObject({ ok: false, errorCode: 'DELIVERY_FAILED' });
    }
  });

  it('only consults the SSH task root, even if the same path exists locally', async () => {
    const statRemote = vi.fn(async () => ({ type: 'file', size: 55 }));
    const remote = { ...context(), workingDir: '/remote', sessionId: 'session', remoteHostId: 'host-1', statRemote };
    expect(await deliverFiles([{ path: 'a.pdf' }], remote)).toMatchObject({
      ok: true, xdt_delivered_files: [{ size: 55, url: deliveryReference('/remote/a.pdf', 55).url + '&sessionId=session&remoteHostId=host-1&workdir=%2Fremote' }],
    });
    expect(statRemote).toHaveBeenCalledWith('host-1', '/remote', 'a.pdf');
    for (const name of ['../a.pdf', '/tmp/a.pdf', '.ssh/config']) {
      expect((await deliverFiles([{ path: name }], remote)).ok).toBe(false);
    }
    expect(statRemote).toHaveBeenCalledTimes(1);
    expect((await deliverFiles([{ path: 'a.pdf' }], { ...remote, isCurrent: () => false })).ok).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });
});
