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

  it('denies sensitive, empty, missing, special and oversized files without partial delivery', async () => {
    for (const file of ['one', '.env', 'zero']) await fs.writeFile(path.join(workingDir, file), file === 'zero' ? '' : 'a');
    await fs.symlink('.env', path.join(workingDir, 'report.pdf'));
    for (const name of ['.', '.env', 'report.pdf', 'zero', 'missing', '//server/a', '']) {
      expect(await deliverFiles([{ path: 'one' }, { path: name }], context())).toMatchObject({ ok: false });
    }
    expect((await deliverFiles([], context())).ok).toBe(false);
    expect((await deliverFiles(Array(21).fill({ path: 'one' }), context())).ok).toBe(false);
    await fs.truncate(path.join(workingDir, 'one'), FILE_PEER_MAX_BYTES + 1);
    expect((await deliverFiles([{ path: 'one' }], context())).ok).toBe(false);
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
