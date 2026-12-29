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
