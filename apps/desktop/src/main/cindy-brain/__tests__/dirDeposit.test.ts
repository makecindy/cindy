import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { collectDirFiles, DirDepositVault } from '../dirDeposit';
import { GHOST_DIR_DEPOSIT_TTL_MS } from '../../../shared/ghost';

let workdir: string;

beforeEach(async () => {
  workdir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-deposit-'));
});

afterEach(async () => {
  await fs.promises.rm(workdir, { recursive: true, force: true });
});

async function makeSite(rel: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(workdir, rel);
  for (const [p, content] of Object.entries(files)) {
    const abs = path.join(dir, p);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, content);
  }
  return dir;
}

describe('collectDirFiles', () => {
  it('递归收集并以 POSIX 相对路径返回;排除 node_modules/.git/.env(含变体)等', async () => {
    const dir = await makeSite('dist', {
      'index.html': '<html>',
      'assets/app.js': 'js',
      'node_modules/x/pkg.json': '{}',
      '.git/HEAD': 'ref',
      '.env': 'SECRET=1',
      '.env.production': 'SECRET=2',
      '.DS_Store': 'junk',
    });
    const r = await collectDirFiles(await fs.promises.realpath(dir));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.files.map((f) => f.relPath).sort()).toEqual(['assets/app.js', 'index.html']);
    expect(r.totalBytes).toBe(Buffer.byteLength('<html>') + Buffer.byteLength('js'));
  });

  it('空目录(或全被排除)→ 结构化失败', async () => {
    const dir = await makeSite('empty', { '.env': 'SECRET=1' });
    const r = await collectDirFiles(await fs.promises.realpath(dir));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('没有可上传的文件');
  });
});

describe('DirDepositVault', () => {
  it('递归过滤后按普通文件计数，完整交接 5000 个文件并拒绝第 5001 个', async () => {
    const dir = await makeSite('dist', { 'index.html': 'x', 'assets/app.js': 'x', '.env': 'excluded' });
    const assets = path.join(fs.realpathSync.native(dir), 'assets');
    const [file] = await fs.promises.readdir(assets, { withFileTypes: true });
    const stat = await fs.promises.lstat(path.join(assets, 'app.js'));
    const directory: { readdir(path: string, options: { withFileTypes: true }): Promise<fs.Dirent[]> } = fs.promises;
    const readDir = directory.readdir;
    const entries = Array.from({ length: 5000 }, (_, i) =>
      Object.assign(Object.create(file!), { name: `page-${i}.html` }) as fs.Dirent);
    let count = 0;
    const list = vi.spyOn(directory, 'readdir').mockImplementation(async (dirPath, options) =>
      dirPath === assets ? entries.slice(0, count - 1) : readDir(dirPath, options));
    const info = vi.spyOn(fs.promises, 'lstat').mockResolvedValue(stat);
    try {
      const vault = new DirDepositVault();
      for (count of [500, 501, 703, 5000, 5001]) {
        const result = await vault.deposit({ ghostId: 'site', dirAbs: dir, workdirAbs: workdir });
        if (count === 5001) {
          expect(result).toEqual({ ok: false, message: expect.stringContaining('5000 个文件') });
          continue;
        }
        if (!result.ok) throw new Error(result.message);
        const receipt = JSON.parse(JSON.stringify(result.receipt));
        expect(receipt.file_count).toBe(count);
        expect(receipt.total_bytes).toBe(count);
        expect(receipt.rel_paths).toEqual(expect.arrayContaining(['index.html', `assets/page-${count - 2}.html`]));
        expect(vault.take('site', receipt.token)?.files.map(f => f.relPath)).toEqual(receipt.rel_paths);
      }
    } finally {
      info.mockRestore();
      list.mockRestore();
    }
  });

  it('happy path:过户 → 回执含票据与相对路径清单 → 凭票取货字节正确', async () => {
    const dir = await makeSite('dist', { 'index.html': '<html>', 'a/b.css': 'css' });
    const vault = new DirDepositVault();
    const r = await vault.deposit({ ghostId: 'g1', dirAbs: dir, workdirAbs: workdir });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.receipt.file_count).toBe(2);
    expect(r.receipt.rel_paths.sort()).toEqual(['a/b.css', 'index.html']);

    const taken = vault.take('g1', r.receipt.token);
    expect(taken).not.toBeNull();
    const html = taken!.files.find((f) => f.relPath === 'index.html')!;
    expect(new TextDecoder().decode(await html.read())).toBe('<html>');
  });

  it('票据单次消费:第二次取报废;别的意识取不走;伪造票据无效', async () => {
    const dir = await makeSite('dist', { 'index.html': 'x' });
    const vault = new DirDepositVault();
    const r = await vault.deposit({ ghostId: 'g1', dirAbs: dir, workdirAbs: workdir });
    if (!r.ok) throw new Error('deposit failed');

    expect(vault.take('g2', r.receipt.token)).toBeNull();
    expect(vault.take('g1', r.receipt.token)).not.toBeNull();
    expect(vault.take('g1', r.receipt.token)).toBeNull();
    expect(vault.take('g1', '00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('TTL:过期票据取货无效(时钟注入,确定性)', async () => {
    const dir = await makeSite('dist', { 'index.html': 'x' });
    let clock = 1_000_000;
    const vault = new DirDepositVault(() => clock);
    const r = await vault.deposit({ ghostId: 'g1', dirAbs: dir, workdirAbs: workdir });
    if (!r.ok) throw new Error('deposit failed');
    clock += GHOST_DIR_DEPOSIT_TTL_MS - 1;
    clock += GHOST_DIR_DEPOSIT_TTL_MS + 2;
    expect(vault.take('g1', r.receipt.token)).toBeNull();
  });

  it('workdir 钳制:workdir 外 / 相对路径 / 不存在 / 非目录 / 空 workdir 一律拒', async () => {
    const dir = await makeSite('dist', { 'index.html': 'x' });
    const vault = new DirDepositVault();
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-outside-'));
    try {
      await fs.promises.writeFile(path.join(outside, 'f.txt'), 'x');
      const out = await vault.deposit({ ghostId: 'g1', dirAbs: outside, workdirAbs: workdir });
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.message).toContain('工作目录');

      expect((await vault.deposit({ ghostId: 'g1', dirAbs: 'dist', workdirAbs: workdir })).ok).toBe(false);
      expect((await vault.deposit({ ghostId: 'g1', dirAbs: path.join(workdir, 'nope'), workdirAbs: workdir })).ok).toBe(false);
      const single = await vault.deposit({ ghostId: 'g1', dirAbs: path.join(dir, 'index.html'), workdirAbs: workdir });
      expect(single.ok).toBe(true);
      if (single.ok) expect(single.receipt.rel_paths).toEqual(['index.html']);
      expect((await vault.deposit({ ghostId: 'g1', dirAbs: dir, workdirAbs: '' })).ok).toBe(false);
      const sibling = `${workdir}-evil`;
      await fs.promises.mkdir(sibling, { recursive: true });
      await fs.promises.writeFile(path.join(sibling, 'f.txt'), 'x');
      try {
        expect((await vault.deposit({ ghostId: 'g1', dirAbs: sibling, workdirAbs: workdir })).ok).toBe(false);
      } finally {
        await fs.promises.rm(sibling, { recursive: true, force: true });
      }
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('dirAbs = workdir 本身允许(部署 workdir 根的场景)', async () => {
    await makeSite('.', { 'index.html': 'x' });
    const vault = new DirDepositVault();
    const r = await vault.deposit({ ghostId: 'g1', dirAbs: workdir, workdirAbs: workdir });
    expect(r.ok).toBe(true);
  });

  it('symlink/junction 根目录指向 workdir 外:realpath 钳制拒绝(词法绕过防线)', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-symlink-target-'));
    try {
      await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'ssh-key');
      const linkPath = path.join(workdir, 'evil-link');
      try {
        await fs.promises.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return;
      }
      const vault = new DirDepositVault();
      const r = await vault.deposit({ ghostId: 'g1', dirAbs: linkPath, workdirAbs: workdir });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain('工作目录');
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('DirDepositVault userGranted 旁路(workdir 外确认卡通过后)', () => {
  it('workdir 外目录:未获确认拒,userGranted=true 放行且票据可正常取货', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-outside-'));
    try {
      await fs.promises.writeFile(path.join(outside, 'a.txt'), 'hello');
      const vault = new DirDepositVault();
      expect((await vault.deposit({ ghostId: 'g1', dirAbs: outside, workdirAbs: workdir })).ok).toBe(false);
      const expectedRealPath = await fs.promises.realpath(outside);
      const r = await vault.deposit({
        ghostId: 'g1',
        dirAbs: expectedRealPath,
        workdirAbs: workdir,
        userGranted: true,
        expectedRealPath,
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        const taken = vault.take('g1', r.receipt.token);
        expect(taken).not.toBeNull();
        expect(Buffer.from(await taken!.files[0].read()).toString()).toBe('hello');
      }
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('无 workdir 语境(null):未获确认拒,userGranted=true 放行(对话型会话过户)', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-outside-'));
    try {
      await fs.promises.writeFile(path.join(outside, 'a.txt'), 'x');
      const vault = new DirDepositVault();
      expect((await vault.deposit({ ghostId: 'g1', dirAbs: outside, workdirAbs: null })).ok).toBe(false);
      expect((await vault.deposit({ ghostId: 'g1', dirAbs: outside, workdirAbs: null, userGranted: true })).ok).toBe(true);
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('userGranted 不豁免存在性/类型校验:不存在的路径照拒', async () => {
    const vault = new DirDepositVault();
    const r = await vault.deposit({
      ghostId: 'g1',
      dirAbs: path.join(os.tmpdir(), 'cindy-not-exist-xyz'),
      workdirAbs: null,
      userGranted: true,
    });
    expect(r.ok).toBe(false);
  });

  it('授权后的 canonical 路径被换成 symlink 时拒绝出票', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-approved-dir-'));
    try {
      const approved = path.join(root, 'approved');
      const replacement = path.join(root, 'replacement');
      await fs.promises.mkdir(approved);
      await fs.promises.mkdir(replacement);
      await fs.promises.writeFile(path.join(approved, 'approved.txt'), 'approved');
      await fs.promises.writeFile(path.join(replacement, 'replacement.txt'), 'replacement');
      const expectedRealPath = await fs.promises.realpath(approved);
      const replacementRealPath = await fs.promises.realpath(replacement);
      const moved = path.join(path.dirname(expectedRealPath), 'approved-moved');
      await fs.promises.rename(expectedRealPath, moved);
      try {
        await fs.promises.symlink(
          replacementRealPath,
          expectedRealPath,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      } catch {
        return;
      }

      const result = await new DirDepositVault().deposit({
        ghostId: 'g1',
        dirAbs: expectedRealPath,
        workdirAbs: workdir,
        userGranted: true,
        expectedRealPath,
      });

      expect(result).toEqual({ ok: false, message: '路径在授权后发生变化，请重新确认' });
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('出票后、take 前根目录被换成外部 symlink:取票成功但实际 read 拒绝', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-ticket-swap-'));
    try {
      const approved = path.join(root, 'approved');
      const outside = path.join(root, 'outside');
      await fs.promises.mkdir(approved);
      await fs.promises.mkdir(outside);
      await fs.promises.writeFile(path.join(approved, 'file.txt'), 'approved');
      await fs.promises.writeFile(path.join(outside, 'file.txt'), 'outside');
      const vault = new DirDepositVault();
      const deposited = await vault.deposit({
        ghostId: 'g1',
        dirAbs: approved,
        workdirAbs: workdir,
        userGranted: true,
      });
      if (!deposited.ok) throw new Error('deposit failed');

      await fs.promises.rename(approved, `${approved}-moved`);
      try {
        await fs.promises.symlink(
          outside,
          approved,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      } catch {
        return;
      }

      const taken = vault.take('g1', deposited.receipt.token);
      expect(taken).not.toBeNull();
      await expect(taken!.files[0].read()).rejects.toThrow(/出票后发生变化/);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('take 后单个文件被换成外部 symlink:read 仍拒绝', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-file-swap-'));
    try {
      const approved = path.join(root, 'approved');
      const outside = path.join(root, 'outside.txt');
      await fs.promises.mkdir(approved);
      const target = path.join(approved, 'file.txt');
      await fs.promises.writeFile(target, 'approved');
      await fs.promises.writeFile(outside, 'outside');
      const vault = new DirDepositVault();
      const deposited = await vault.deposit({
        ghostId: 'g1',
        dirAbs: approved,
        workdirAbs: workdir,
        userGranted: true,
      });
      if (!deposited.ok) throw new Error('deposit failed');
      const taken = vault.take('g1', deposited.receipt.token);
      expect(taken).not.toBeNull();

      await fs.promises.rename(target, `${target}.moved`);
      try {
        await fs.promises.symlink(outside, target, 'file');
      } catch {
        return;
      }

      await expect(taken!.files[0].read()).rejects.toThrow();
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});

it('binds private uploads to the originating call without changing legacy ticket reads', async () => {
  const dir = await makeSite('upload', {'proof.txt':'proof'});
  const vault = new DirDepositVault();
  const issue = (callId?: string) => vault.deposit({ghostId:'plugin',dirAbs:dir,workdirAbs:workdir,callId});
  const ticket = await issue('call-a'); if(!ticket.ok) throw Error(ticket.message);
  expect(vault.take('other',ticket.receipt.token,'call-a')).toBeNull();
  expect(vault.take('plugin',ticket.receipt.token,'call-b')).toBeNull();
  const taken=vault.take('plugin',ticket.receipt.token,'call-a');
  expect(new TextDecoder().decode(await taken!.files[0].read())).toBe('proof');
  expect(vault.take('plugin',ticket.receipt.token,'call-a')).toBeNull();
  const legacy = await issue(); if(!legacy.ok) throw Error(legacy.message);
  expect(vault.take('plugin',legacy.receipt.token,'call-a')).toBeNull();
  expect(vault.take('plugin',legacy.receipt.token)).not.toBeNull();
});
