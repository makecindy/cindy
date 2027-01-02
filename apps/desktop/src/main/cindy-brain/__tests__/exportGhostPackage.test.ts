import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { atomicReplace } = vi.hoisted(() => ({
  atomicReplace: vi.fn<(source: string, destination: string) => Promise<void>>(),
}));
vi.mock('../../windowsAtomicRename.js', () => ({
  atomicReplaceWindowsDirectoryEntry: atomicReplace,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: (...args: Parameters<typeof actual.rename>) => fs.promises.rename(...args) };
});

import type { InstalledGhost } from '../../../shared/ghost';
import { exportGhostPackage, inspectInstalledGhostPackageContent, snapshotInstalledGhostPackage, sanitizeExportFileNamePart } from '../exportGhostPackage';
import { MAX_BASIC_ZIP_ENTRIES } from '../GhostManager';
import { signGhostPackage, verifyGhostZipSignatures } from '../ghostSignature';

const { privateKey: publisherKey } = crypto.generateKeyPairSync('ed25519');

const canSymlink = (() => {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-export-symlink-probe-'));
  try {
    const targetDir = path.join(probeDir, 'target-dir');
    const targetFile = path.join(targetDir, 'target.txt');
    fs.mkdirSync(targetDir);
    fs.writeFileSync(targetFile, 'probe');
    fs.symlinkSync(targetDir, path.join(probeDir, 'linked-dir'));
    fs.symlinkSync(targetFile, path.join(probeDir, 'linked-file'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
})();

let workDir: string;
let ghostDir: string;

const FILE_WRITE_BATCH_SIZE = 16;

beforeEach(async () => {
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-ghost-export-test-'));
  ghostDir = path.join(workDir, 'hello');
  await fs.promises.mkdir(path.join(ghostDir, 'locales'), { recursive: true });
  await fs.promises.writeFile(path.join(ghostDir, 'ghost.json'), JSON.stringify({
    schemaVersion: 2,
    id: 'hello',
    name: 'Hello 插件',
    version: '1.2.0',
    kind: 'chip',
    entry: 'main.js',
    slots: ['tool'],
    tools: [{ name: 'do_thing', description: '做点事' }],
  }));
  await fs.promises.writeFile(path.join(ghostDir, 'main.js'), 'console.log("hi")');
  await fs.promises.writeFile(path.join(ghostDir, 'locales', 'en.json'), '{}');
  await fs.promises.writeFile(path.join(ghostDir, '.disabled'), '');
  await fs.promises.writeFile(path.join(ghostDir, '.cindy-trust.json'), '{}');
  await fs.promises.writeFile(path.join(ghostDir, '.DS_Store'), '');
});

afterEach(async () => {
  await fs.promises.rm(workDir, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 5 : 0,
    retryDelay: 20,
  });
});

async function writeCacheFiles(count: number): Promise<void> {
  for (let start = 0; start < count; start += FILE_WRITE_BATCH_SIZE) {
    const batchSize = Math.min(FILE_WRITE_BATCH_SIZE, count - start);
    const results = await Promise.allSettled(
      Array.from({ length: batchSize }, (_, offset) =>
        fs.promises.writeFile(path.join(ghostDir, `cache-${start + offset}.dat`), 'x'),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}

function makeGhost(): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id: 'hello',
      name: 'Hello 插件',
      version: '1.2.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: '做点事' }],
    },
    dir: ghostDir,
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  };
}

async function writeStatement(paths: string[]): Promise<void> {
  const zip = new JSZip();
  for (const p of paths) {
    zip.file(p, await fs.promises.readFile(path.join(ghostDir, ...p.split('/'))));
  }
  const pkg = await zip.generateAsync({ type: 'nodebuffer' });
  const signed = await signGhostPackage(pkg, {
    publisherName: 'test',
    privateKey: publisherKey,
  });
  const signedZip = await JSZip.loadAsync(signed);
  const sigText = await signedZip.file('cindy-signatures.json')!.async('string');
  await fs.promises.writeFile(path.join(ghostDir, 'cindy-signatures.json'), sigText);
}

function makeDeps(overrides: Partial<Parameters<typeof exportGhostPackage>[1]> = {}) {
  return {
    listInstalled: () => [makeGhost()],
    showSaveDialog: vi.fn(async ({ defaultPath }: { defaultPath: string }) => ({
      canceled: false,
      filePath: path.join(workDir, path.basename(defaultPath)),
    })),
    getDownloadsDir: () => workDir,
    fileTypeLabel: 'Cindy Plugin',
    writeFile: (filePath: string, data: Buffer) => fs.promises.writeFile(filePath, data),
    inspectPackage: async () => true,
    ...overrides,
  };
}

describe('snapshotInstalledGhostPackage', () => {
  it.each([false, true])('keeps content identity stable without normalizing export ZIP metadata (signed=%s)', async signed => {
    await fs.promises.mkdir(path.join(ghostDir, 'templates', 'empty'), { recursive: true });
    await fs.promises.mkdir(path.join(ghostDir, 'another-empty'));
    if (signed) await writeStatement(['ghost.json', 'locales/en.json', 'main.js']);
    const realOpendir = fs.promises.opendir;
    let reverse = false;
    const spy = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (p: fs.PathLike) => {
      const entries: fs.Dirent[] = [];
      for await (const entry of await realOpendir(p)) entries.push(entry);
      if (reverse) entries.reverse();
      return { async *[Symbol.asyncIterator]() { yield* entries; } } as fs.Dir;
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const compression = vi.spyOn(JSZip.prototype, 'generateAsync');
    try {
      vi.setSystemTime(new Date('2026-10-28T00:00:00.000Z'));
      const content = await inspectInstalledGhostPackageContent('hello', makeDeps());
      expect(compression).not.toHaveBeenCalled();
      compression.mockRestore();
      const first = await snapshotInstalledGhostPackage('hello', makeDeps());
      reverse = true;
      vi.setSystemTime(new Date('2026-10-29T12:34:56.000Z'));
      const second = await snapshotInstalledGhostPackage('hello', makeDeps());
      if (first.status !== 'prepared' || second.status !== 'prepared') throw new Error('Expected package snapshots');
      expect(second.bytes).not.toEqual(first.bytes);
      expect(content).toMatchObject({ status: 'prepared', contentSha256: first.shareContentSha256 });
      expect(second.shareContentSha256).toBe(first.shareContentSha256);
      expect(second.contentSha256).toBe(first.contentSha256);
      const zip = await JSZip.loadAsync(second.bytes);
      expect(zip.files['main.js']?.date.getUTCFullYear()).toBe(2026);
      expect(zip.files['templates/empty/']?.dir).toBe(true);
      expect(await verifyGhostZipSignatures(zip, '', makeGhost().manifest)).toMatchObject({ ok: true });
      if (signed) expect(await zip.file('cindy-signatures.json')!.async('string'))
        .toBe(await fs.promises.readFile(path.join(ghostDir, 'cindy-signatures.json'), 'utf8'));
    } finally {
      compression.mockRestore();
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['source', 'icon', 'manifest', 'empty-directory'])('changes the uncompressed content identity for same-version %s changes', async change => {
    await fs.promises.writeFile(path.join(ghostDir, 'icon.png'), 'first');
    const first = await inspectInstalledGhostPackageContent('hello', makeDeps());
    if (first.status !== 'prepared') throw new Error('Expected content snapshot');
    await fs.promises.writeFile(path.join(ghostDir, '.cindy-trust.json'), '{"host":"changed"}');
    expect(await inspectInstalledGhostPackageContent('hello', makeDeps())).toMatchObject({ contentSha256: first.contentSha256 });
    if (change === 'empty-directory') await fs.promises.mkdir(path.join(ghostDir, 'empty'));
    else if (change === 'manifest') await fs.promises.appendFile(path.join(ghostDir, 'ghost.json'), '\n');
    else await fs.promises.writeFile(path.join(ghostDir, change === 'icon' ? 'icon.png' : 'main.js'), 'changed');
    const second = await inspectInstalledGhostPackageContent('hello', makeDeps());
    if (second.status !== 'prepared') throw new Error('Expected changed content snapshot');
    expect(second.contentSha256).not.toBe(first.contentSha256);
  });

  it.skipIf(process.platform === 'win32')('changes the uncompressed identity when archive permissions change', async () => {
    await fs.promises.chmod(path.join(ghostDir, 'main.js'), 0o644);
    const first = await inspectInstalledGhostPackageContent('hello', makeDeps());
    await fs.promises.chmod(path.join(ghostDir, 'main.js'), 0o755);
    const second = await inspectInstalledGhostPackageContent('hello', makeDeps());
    if (first.status !== 'prepared' || second.status !== 'prepared') throw new Error('Expected content snapshots');
    expect(second.contentSha256).not.toBe(first.contentSha256);
  });

  it('changes package bytes when same-version source content changes', async () => {
    const first = await snapshotInstalledGhostPackage('hello', makeDeps());
    await fs.promises.writeFile(path.join(ghostDir, 'main.js'), 'console.log("ho")');
    const second = await snapshotInstalledGhostPackage('hello', makeDeps());
    if (first.status !== 'prepared' || second.status !== 'prepared') throw new Error('Expected package snapshots');
    expect(second.bytes).not.toEqual(first.bytes);
    const zip = await JSZip.loadAsync(second.bytes);
    expect(await zip.file('main.js')!.async('string')).toBe('console.log("ho")');
  });

  it('pins bytes of the exact root instance without opening a picker or saving a file', async () => {
    const root = { ...makeGhost(), namespace: null, namespaceState: 'confirmed' as const };
    const otherDir = path.join(workDir, 'other-owner');
    await fs.promises.mkdir(otherDir);
    await fs.promises.writeFile(path.join(otherDir, 'ghost.json'), JSON.stringify(root.manifest));
    await fs.promises.writeFile(path.join(otherDir, 'main.js'), 'OTHER_OWNER');
    const deps = makeDeps({ listInstalled: () => [{ ...root, namespace: 'another-org', dir: otherDir }, root] });
    const result = await snapshotInstalledGhostPackage('hello', deps);
    expect(result.status).toBe('prepared');
    if (result.status !== 'prepared') throw new Error('Expected a package snapshot');
    await fs.promises.writeFile(path.join(ghostDir, 'main.js'), 'CHANGED_AFTER_PREPARING');
    const zip = await JSZip.loadAsync(result.bytes);
    expect(await zip.file('main.js')!.async('string')).toBe('console.log("hi")');
    expect(result.ghost.dir).toBe(ghostDir);
    expect(deps.showSaveDialog).not.toHaveBeenCalled();
    expect(Object.keys(zip.files)).not.toContain('.cindy-trust.json');
    expect(Object.keys(zip.files)).not.toContain('.disabled');
  });
});

describe('exportGhostPackage', () => {
  it.skipIf(process.platform === 'win32')(
    'round-trips installed Unix execute bits while stripping special bits',
    async () => {
      await fs.promises.chmod(path.join(ghostDir, 'main.js'), 0o4755);
      const result = await exportGhostPackage('hello', makeDeps());
      expect(result.status).toBe('saved');
      if (result.status !== 'saved') return;

      const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
      expect(Number(zip.files['main.js'].unixPermissions) & 0o7777).toBe(0o755);
    },
  );

  it('打包安装目录为可重新装入的 .cindy(跳过主机点文件)', async () => {
    const deps = makeDeps();
    const result = await exportGhostPackage('hello', deps);
    expect(result.status).toBe('saved');
    if (result.status !== 'saved') return;

    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
    const names = Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name)
      .sort();
    expect(names).toEqual(['ghost.json', 'locales/en.json', 'main.js']);
    const manifest = JSON.parse(await zip.files['ghost.json'].async('string')) as { id: string };
    expect(manifest.id).toBe('hello');
  });

  it('签名包:导出 statement 闭包,被覆盖的根部 .DS_Store 保留', async () => {
    await writeStatement(['.DS_Store', 'ghost.json', 'locales/en.json', 'main.js']);
    const result = await exportGhostPackage('hello', makeDeps());
    expect(result.status).toBe('saved');
    if (result.status !== 'saved') return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
    const names = Object.keys(zip.files);
    expect(names).toContain('.DS_Store');
    expect(names).toContain('cindy-signatures.json');
    expect(names).toContain('ghost.json');
    expect(names).not.toContain('.disabled');
    expect(names).not.toContain('.cindy-trust.json');

    await fs.promises.rm(path.join(ghostDir, 'cindy-signatures.json'));
    const unsignedResult = await exportGhostPackage('hello', makeDeps());
    expect(unsignedResult.status).toBe('saved');
    if (unsignedResult.status !== 'saved') return;
    const unsignedZip = await JSZip.loadAsync(await fs.promises.readFile(unsignedResult.savedPath));
    expect(Object.keys(unsignedZip.files)).not.toContain('.DS_Store');
  });

  it('签名包:statement 之外的杂散文件不进入导出包(任意深度 Finder 残渣)', async () => {
    await fs.promises.writeFile(path.join(ghostDir, 'locales', '.DS_Store'), '');
    await writeStatement(['ghost.json', 'locales/en.json', 'main.js']);
    const result = await exportGhostPackage('hello', makeDeps());
    expect(result.status).toBe('saved');
    if (result.status !== 'saved') return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
    const names = Object.keys(zip.files);
    expect(names).not.toContain('locales/.DS_Store');
    expect(names).not.toContain('.DS_Store');
    expect(names).toContain('locales/en.json');
  });

  it('签名包内容被篡改(哈希与 statement 不符):如实 read_failed', async () => {
    await writeStatement(['ghost.json', 'locales/en.json', 'main.js']);
    await fs.promises.writeFile(path.join(ghostDir, 'main.js'), 'tampered-content');
    const result = await exportGhostPackage('hello', makeDeps());
    expect(result).toEqual({ status: 'error', code: 'read_failed' });
  });

  it('产物未过装入校验:如实 verify_failed,不碰用户既有目标文件', async () => {
    const target = path.join(workDir, 'old-backup.cindy');
    await fs.promises.writeFile(target, 'old-bytes');
    const result = await exportGhostPackage('hello', makeDeps({
      showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: target })),
      inspectPackage: async () => false,
    }));
    expect(result).toEqual({ status: 'error', code: 'verify_failed' });
    await expect(fs.promises.readFile(target, 'utf8')).resolves.toBe('old-bytes');
    const leftovers = (await fs.promises.readdir(workDir)).filter((name) =>
      name.startsWith('.cindy-export-'),
    );
    expect(leftovers).toEqual([]);
  });

  it('用户选择覆盖既有文件且校验通过:目标被完整新包替换', async () => {
    const target = path.join(workDir, 'existing.cindy');
    await fs.promises.writeFile(target, 'old-bytes');
    const result = await exportGhostPackage('hello', makeDeps({
      showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: target })),
    }));
    expect(result).toEqual({ status: 'saved', savedPath: target });
    const zip = await JSZip.loadAsync(await fs.promises.readFile(target));
    expect(Object.keys(zip.files)).toContain('ghost.json');
  });

  it('目录内容超过装入侧条目上限:如实 too_large', async () => {
    await writeCacheFiles(MAX_BASIC_ZIP_ENTRIES + 1);
    const result = await exportGhostPackage('hello', makeDeps());
    expect(result).toEqual({ status: 'error', code: 'too_large' });
  });

  it('签名包读取期间目录被更新:哈希不符触发整体重读', async () => {
    await writeStatement(['ghost.json', 'locales/en.json', 'main.js']);
    const realOpen = fs.promises.open;
    let staleServed = false;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (p: any, flags: any) => {
      const fileHandle = await realOpen(p, flags);
      if (String(p).endsWith('main.js') && !staleServed) {
        const realHandleRead = fileHandle.read.bind(fileHandle);
        fileHandle.read = vi.fn(async (buffer: any, offset: any, length: any, position: any) => {
          if (!staleServed) {
            staleServed = true;
            const stale = Buffer.from('stale-bytes-12345');
            const copied = stale.copy(buffer, offset ?? 0, 0, Math.min(length ?? stale.length, stale.length));
            return { bytesRead: copied, buffer };
          }
          return realHandleRead(buffer, offset, length, position);
        }) as unknown as typeof fileHandle.read;
      }
      return fileHandle;
    });
    try {
      const result = await exportGhostPackage('hello', makeDeps());
      expect(result.status).toBe('saved');
      if (result.status !== 'saved') return;
      expect(staleServed).toBe(true);
      const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
      await expect(zip.files['main.js'].async('string')).resolves.toBe('console.log("hi")');
    } finally {
      spy.mockRestore();
    }
  });

  it('遍历期间目录被改写时整体重读,导出与最终状态一致的包', async () => {
    const realOpendir = fs.promises.opendir;
    const root = fs.statSync(ghostDir, { bigint: true });
    let rootReads = 0;
    const spy = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (p: any) => {
      const opened = fs.statSync(p, { bigint: true });
      if (opened.dev === root.dev && opened.ino === root.ino) {
        rootReads += 1;
        if (rootReads === 2) {
          await fs.promises.writeFile(
            path.join(ghostDir, 'main.js'),
            'console.log("version-2-content")',
          );
        }
      }
      return realOpendir(p) as any;
    });
    try {
      const result = await exportGhostPackage('hello', makeDeps());
      expect(result.status).toBe('saved');
      if (result.status !== 'saved') return;
      expect(rootReads).toBeGreaterThan(2);
      const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
      await expect(zip.files['main.js'].async('string')).resolves.toBe(
        'console.log("version-2-content")',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('嵌套点文件与 node_modules 属于包内容,未签名导出必须保留', async () => {
    await fs.promises.mkdir(path.join(ghostDir, 'node_modules', 'dep'), { recursive: true });
    await fs.promises.writeFile(path.join(ghostDir, 'node_modules', 'dep', 'index.js'), 'x');
    await fs.promises.mkdir(path.join(ghostDir, 'data'), { recursive: true });
    await fs.promises.writeFile(path.join(ghostDir, 'data', '.keep'), '');
    await fs.promises.writeFile(path.join(ghostDir, 'data', '.DS_Store'), '');

    const result = await exportGhostPackage('hello', makeDeps());
    expect(result.status).toBe('saved');
    if (result.status !== 'saved') return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
    const names = Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name)
      .sort();
    expect(names).toContain('node_modules/dep/index.js');
    expect(names).toContain('data/.keep');
    expect(names).toContain('data/.DS_Store');
    expect(names).not.toContain('.disabled');
    expect(names).not.toContain('.cindy-trust.json');
  });

  it('空目录作为显式条目保留(随包模板/输出目录,两条路径)', async () => {
    await fs.promises.mkdir(path.join(ghostDir, 'templates', 'empty'), { recursive: true });

    const unsigned = await exportGhostPackage('hello', makeDeps());
    expect(unsigned.status).toBe('saved');
    if (unsigned.status !== 'saved') return;
    const unsignedZip = await JSZip.loadAsync(await fs.promises.readFile(unsigned.savedPath));
    expect(unsignedZip.files['templates/empty/']?.dir).toBe(true);

    await writeStatement(['ghost.json', 'locales/en.json', 'main.js']);
    const signed = await exportGhostPackage('hello', makeDeps());
    expect(signed.status).toBe('saved');
    if (signed.status !== 'saved') return;
    const signedZip = await JSZip.loadAsync(await fs.promises.readFile(signed.savedPath));
    expect(signedZip.files['templates/empty/']?.dir).toBe(true);
  });

  it.skipIf(!canSymlink)('symlink 条目不跟随,不打进导出包', async () => {
    const outside = path.join(workDir, 'outside-secret');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.promises.symlink(outside, path.join(ghostDir, 'linked-dir'));
    await fs.promises.symlink(
      path.join(outside, 'secret.txt'),
      path.join(ghostDir, 'linked-file.js'),
    );

    const result = await exportGhostPackage('hello', makeDeps());
    expect(result.status).toBe('saved');
    if (result.status !== 'saved') return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
    const names = Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name);
    expect(names).not.toContain('linked-dir/secret.txt');
    expect(names).not.toContain('linked-file.js');
  });

  it('默认文件名携带插件名与版本号,落在下载目录', async () => {
    const showSaveDialog = vi.fn(async () => ({ canceled: true }));
    await exportGhostPackage('hello', makeDeps({ showSaveDialog }));
    expect(showSaveDialog).toHaveBeenCalledWith({
      defaultPath: path.join(workDir, 'Hello 插件-1.2.0.cindy'),
      filters: [{ name: 'Cindy Plugin', extensions: ['cindy'] }],
    });
  });

  it('未安装返回 not_installed;非法 id 返回 invalid_id', async () => {
    await expect(exportGhostPackage('missing', makeDeps())).resolves.toEqual({
      status: 'not_installed',
    });
    await expect(exportGhostPackage('../escape', makeDeps())).resolves.toEqual({
      status: 'invalid_id',
    });
    await expect(exportGhostPackage(42, makeDeps())).resolves.toEqual({
      status: 'invalid_id',
    });
  });

  it('导出前先把字节快照进内存:对话框期间目录被换掉也不混版本', async () => {
    let resolveDialog: ((value: { canceled: boolean; filePath?: string }) => void) | null = null;
    const showSaveDialog = vi.fn(
      () =>
        new Promise<{ canceled: boolean; filePath?: string }>((resolve) => {
          resolveDialog = resolve;
        }),
    );
    const pending = exportGhostPackage('hello', makeDeps({ showSaveDialog }));
    await vi.waitFor(() => expect(showSaveDialog).toHaveBeenCalled());
    await fs.promises.rm(ghostDir, { recursive: true, force: true });
    await fs.promises.mkdir(ghostDir, { recursive: true });
    await fs.promises.writeFile(path.join(ghostDir, 'ghost.json'), '{"id":"hello","version":"9.9.9"}');
    resolveDialog!({ canceled: false, filePath: path.join(workDir, 'out.cindy') });

    const result = await pending;
    expect(result.status).toBe('saved');
    if (result.status !== 'saved') return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.savedPath));
    const names = Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name)
      .sort();
    expect(names).toEqual(['ghost.json', 'locales/en.json', 'main.js']);
  });

  it('多字节名称组合后按 UTF-8 字节截断,不超 255 分量上限', async () => {
    const ghost = makeGhost();
    ghost.manifest = {
      ...ghost.manifest,
      name: '插'.repeat(64),
      version: '版'.repeat(32),
    };
    const showSaveDialog = vi.fn(
      async (_opts: { defaultPath: string }) => ({ canceled: true as const }),
    );
    await exportGhostPackage('hello', makeDeps({
      listInstalled: () => [ghost],
      showSaveDialog,
    }));
    const defaultPath = showSaveDialog.mock.calls[0]?.[0].defaultPath ?? '';
    const base = path.basename(defaultPath);
    expect(Buffer.byteLength(base, 'utf8')).toBeLessThanOrEqual(255);
    expect(base.endsWith('.cindy')).toBe(true);
  });

  it('版本号含路径分隔符时清洗后再拼默认文件名', async () => {
    const ghost = makeGhost();
    ghost.manifest = { ...ghost.manifest, version: '1/../../etc' };
    const showSaveDialog = vi.fn(
      async (_opts: { defaultPath: string }) => ({ canceled: true as const }),
    );
    await exportGhostPackage('hello', makeDeps({
      listInstalled: () => [ghost],
      showSaveDialog,
    }));
    const defaultPath = showSaveDialog.mock.calls[0]?.[0].defaultPath ?? '';
    expect(path.dirname(defaultPath)).toBe(workDir);
    expect(path.basename(defaultPath)).toBe('Hello 插件-1 .. .. etc.cindy');
  });

  it('取消保存返回 canceled,不写盘', async () => {
    const writeFile = vi.fn();
    const result = await exportGhostPackage('hello', makeDeps({
      showSaveDialog: vi.fn(async () => ({ canceled: true })),
      writeFile,
    }));
    expect(result).toEqual({ status: 'canceled' });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('写盘失败返回 write_failed', async () => {
    const result = await exportGhostPackage('hello', makeDeps({
      writeFile: () => Promise.reject(new Error('disk full')),
    }));
    expect(result).toEqual({ status: 'error', code: 'write_failed' });
  });

  it('用户选择覆盖既有文件时,写出完整新包内容', async () => {
    const target = path.join(workDir, 'existing.cindy');
    await fs.promises.writeFile(target, 'old-bytes');
    const result = await exportGhostPackage('hello', makeDeps({
      showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: target })),
    }));
    expect(result).toEqual({ status: 'saved', savedPath: target });
    const zip = await JSZip.loadAsync(await fs.promises.readFile(target));
    const names = Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name)
      .sort();
    expect(names).toEqual(['ghost.json', 'locales/en.json', 'main.js']);
  });

  it('安装目录不可读返回 read_failed', async () => {
    const ghost = makeGhost();
    ghost.dir = path.join(workDir, 'gone');
    const result = await exportGhostPackage('hello', makeDeps({
      listInstalled: () => [ghost],
    }));
    expect(result).toEqual({ status: 'error', code: 'read_failed' });
  });
});

describe('verified export replacement', () => {
  const oldBytes = Buffer.from('existing backup');

  function saveTo(target: string, overrides: Partial<Parameters<typeof exportGhostPackage>[1]> = {}) {
    return makeDeps({
      showSaveDialog: async () => ({ canceled: false, filePath: target }),
      ...overrides,
    });
  }

  function inspectOn(platform: NodeJS.Platform) {
    return async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      return true;
    };
  }

  async function expectNoTemporaryExport() {
    const entries = await fs.promises.readdir(workDir);
    expect(entries.filter((name) => name.startsWith('.cindy-export-'))).toEqual([]);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    atomicReplace.mockReset();
  });

  it.each(['EPERM', 'EACCES', 'EEXIST'])('preserves an existing backup after %s outside Windows', async (code) => {
    const target = path.join(workDir, 'existing.cindy');
    await fs.promises.writeFile(target, oldBytes);
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error(code), { code }));
    const remove = vi.spyOn(fs.promises, 'rm');
    const result = await exportGhostPackage('hello', saveTo(target, { inspectPackage: inspectOn('darwin') }));

    expect(result).toEqual({ status: 'error', code: 'write_failed' });
    expect(remove.mock.calls.some(([candidate]) => candidate === target)).toBe(false);
    await expect(fs.promises.readFile(target)).resolves.toEqual(oldBytes);
    await expectNoTemporaryExport();
    expect(rename).toHaveBeenCalledTimes(1);
    expect(atomicReplace).not.toHaveBeenCalled();
  });

  it.each(['EEXIST', 'EPERM'])('publishes the verified package through Windows replacement after %s', async (code) => {
    const target = path.join(workDir, 'existing.cindy');
    await fs.promises.writeFile(target, oldBytes);
    const realRename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error(code), { code }));
    atomicReplace.mockImplementation(realRename);
    let verifiedBytes: Buffer | undefined;

    const result = await exportGhostPackage('hello', saveTo(target, {
      inspectPackage: async (filePath) => {
        verifiedBytes = await fs.promises.readFile(filePath);
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        return true;
      },
    }));
    expect(result).toEqual({ status: 'saved', savedPath: target });
    expect(atomicReplace).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('.cindy-export-'), target);
    await expect(fs.promises.readFile(target)).resolves.toEqual(verifiedBytes);
    const zip = await JSZip.loadAsync(await fs.promises.readFile(target));
    await expect(zip.file('main.js')?.async('string')).resolves.toBe('console.log("hi")');
    await expectNoTemporaryExport();
  });

  it.each([['EEXIST', 'EACCES'], ['EPERM', 'EBUSY']])(
    'preserves the existing backup when Windows replacement fails with %s then %s',
    async (renameCode, replaceCode) => {
      const target = path.join(workDir, 'existing.cindy');
      await fs.promises.writeFile(target, oldBytes);
      vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error(renameCode), { code: renameCode }));
      atomicReplace.mockRejectedValue(Object.assign(new Error(replaceCode), { code: replaceCode }));
      const remove = vi.spyOn(fs.promises, 'rm');

      await expect(exportGhostPackage('hello', saveTo(target, { inspectPackage: inspectOn('win32') }))).resolves.toEqual({ status: 'error', code: 'write_failed' });
      expect(remove.mock.calls.some(([candidate]) => candidate === target)).toBe(false);
      await expect(fs.promises.readFile(target)).resolves.toEqual(oldBytes);
      await expectNoTemporaryExport();
      expect(atomicReplace).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('.cindy-export-'), target);
    },
  );

  it.each([async () => false, async () => { throw new Error('inspection failed'); }])(
    'preserves the existing backup when inspection fails',
    async (inspectPackage) => {
      const target = path.join(workDir, 'existing.cindy');
      await fs.promises.writeFile(target, oldBytes);
      const rename = vi.spyOn(fs.promises, 'rename');

      await expect(exportGhostPackage('hello', saveTo(target, { inspectPackage }))).resolves.toEqual({
        status: 'error',
        code: 'verify_failed',
      });
      await expect(fs.promises.readFile(target)).resolves.toEqual(oldBytes);
      await expectNoTemporaryExport();
      expect(rename).not.toHaveBeenCalled();
    },
  );

  it('preserves an existing destination directory and its contents', async () => {
    const target = path.join(workDir, 'existing.cindy');
    await fs.promises.mkdir(target);
    const marker = path.join(target, 'keep');
    await fs.promises.writeFile(marker, oldBytes);
    const remove = vi.spyOn(fs.promises, 'rm');
    atomicReplace.mockRejectedValue(Object.assign(new Error('directory'), { code: 'EACCES' }));

    await expect(exportGhostPackage('hello', saveTo(target))).resolves.toEqual({ status: 'error', code: 'write_failed' });
    expect(remove.mock.calls.some(([candidate]) => candidate === target)).toBe(false);
    await expect(fs.promises.readFile(marker)).resolves.toEqual(oldBytes);
    await expectNoTemporaryExport();
  });

  it('reports a read-only parent without replacing the existing backup', async () => {
    const target = path.join(workDir, 'existing.cindy');
    await fs.promises.writeFile(target, oldBytes);
    const rename = vi.spyOn(fs.promises, 'rename');
    const writeFile = async () => { throw Object.assign(new Error('read-only parent'), { code: 'EROFS' }); };

    await expect(exportGhostPackage('hello', saveTo(target, { writeFile }))).resolves.toEqual({
      status: 'error',
      code: 'write_failed',
    });
    await expect(fs.promises.readFile(target)).resolves.toEqual(oldBytes);
    await expectNoTemporaryExport();
    expect(rename).not.toHaveBeenCalled();
  });
});

describe('sanitizeExportFileNamePart', () => {
  it('剥掉文件系统非法字符与首尾点,折叠空白', () => {
    expect(sanitizeExportFileNamePart('my <plugin>: "v2"?')).toBe('my plugin v2');
    expect(sanitizeExportFileNamePart('  多空  白  ')).toBe('多空 白');
    expect(sanitizeExportFileNamePart('..hidden')).toBe('hidden');
  });

  it('全非法字符时回落为空(调用方用 id 兜底)', () => {
    expect(sanitizeExportFileNamePart('<>:"/\\|?*')).toBe('');
  });

  it('剥掉 Windows 禁止的尾随点/空格', () => {
    expect(sanitizeExportFileNamePart('plugin. ')).toBe('plugin');
    expect(sanitizeExportFileNamePart('v1.0.')).toBe('v1.0');
  });

  it('Windows 保留设备名加前缀避让', () => {
    expect(sanitizeExportFileNamePart('aux')).toBe('_aux');
    expect(sanitizeExportFileNamePart('CON')).toBe('_CON');
    expect(sanitizeExportFileNamePart('com1')).toBe('_com1');
    expect(sanitizeExportFileNamePart('auxiliary')).toBe('auxiliary');
  });

  it('带扩展名的 Windows 保留设备名同样避让(按词干判断)', () => {
    expect(sanitizeExportFileNamePart('CON.txt')).toBe('_CON.txt');
    expect(sanitizeExportFileNamePart('nul.backup')).toBe('_nul.backup');
    expect(sanitizeExportFileNamePart('console.log')).toBe('console.log');
  });
});
