import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { listMobilePageFiles, readMobilePageChunk } from '../mobilePageAssets.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-mobile-plugin-assets-'));
  roots.push(dir);
  await fs.writeFile(path.join(dir, 'panel.html'), '<html>first</html>');
  return { dir } as InstalledGhost;
}
describe('mobile page package snapshot', () => {
  it('keeps unrelated engine files out of a self-contained mobile panel', async () => {
    const ghost = await fixture();
    const mobile = path.join(ghost.dir, 'mobile');
    await fs.mkdir(mobile);
    await fs.mkdir(path.join(ghost.dir, 'node'));
    await fs.writeFile(path.join(ghost.dir, 'node', 'engine.js'), 'void 0');
    await fs.writeFile(path.join(mobile, 'panel.html'), '<script src="panel.js"></script>');
    await fs.writeFile(path.join(mobile, 'panel.js'), 'void 0');

    const files = await listMobilePageFiles(ghost, 'mobile/panel.html');
    expect(files.map(file => file.path).sort()).toEqual(['mobile/panel.html', 'mobile/panel.js']);
  });

  it.each([
    ['relative', 'fetch("../shared/model.js")'],
    ['absolute', 'fetch("/shared/model.js")'],
    ['array', 'fetch(["", "shared", "model.js"].join("/"))'],
    ['concatenation', 'const base = "/"; fetch(base + "shared" + "/" + "model.js")'],
    ['template', 'const dir = "shared"; fetch(`/${dir}/model.js`)'],
  ])('keeps shared files readable without engine assets for %s paths', async (_kind, source) => {
    const ghost = await fixture();
    for (const dir of ['mobile', 'shared', 'node']) await fs.mkdir(path.join(ghost.dir, dir));
    await fs.writeFile(path.join(ghost.dir, 'mobile', 'panel.html'), '<script src="panel.js"></script>');
    await fs.writeFile(path.join(ghost.dir, 'mobile', 'panel.js'), source);
    await fs.writeFile(path.join(ghost.dir, 'shared', 'model.js'), 'void 0');
    await fs.writeFile(path.join(ghost.dir, 'node', 'engine.js'), 'void 1');

    const files = await listMobilePageFiles(ghost, 'mobile/panel.html');
    const shared = files.find(file => file.path === 'shared/model.js');
    expect(shared).toBeDefined();
    expect(files.map(file => file.path)).not.toContain('node/engine.js');
    const chunk = await readMobilePageChunk(ghost, shared!, 0);
    expect(Buffer.from(chunk.base64, 'base64').toString()).toBe('void 0');
  });

  it('keeps a legacy dependency referenced by a shared module', async () => {
    const ghost = await fixture();
    for (const dir of ['mobile', 'shared', 'lib']) await fs.mkdir(path.join(ghost.dir, dir));
    await fs.writeFile(path.join(ghost.dir, 'mobile', 'panel.html'), '<script src="../shared/model.js"></script>');
    await fs.writeFile(path.join(ghost.dir, 'shared', 'model.js'), 'const dir = "lib"; fetch(`/${dir}/data.json`)');
    await fs.writeFile(path.join(ghost.dir, 'lib', 'data.json'), '{}');

    const files = await listMobilePageFiles(ghost, 'mobile/panel.html');
    expect(files.map(file => file.path)).toContain('lib/data.json');
  });

  it('keeps a legacy static asset referenced with percent encoding', async () => {
    const ghost = await fixture();
    for (const dir of ['mobile', 'images']) await fs.mkdir(path.join(ghost.dir, dir));
    await fs.writeFile(path.join(ghost.dir, 'mobile', 'panel.html'), '<img src="/%69mages/logo.png">');
    await fs.writeFile(path.join(ghost.dir, 'images', 'logo.png'), 'png');

    const files = await listMobilePageFiles(ghost, 'mobile/panel.html');
    expect(files.map(file => file.path)).toContain('images/logo.png');
  });

  it('keeps shared assets readable from mobile and legacy entries without allowing traversal', async () => {
    const ghost = await fixture();
    await fs.mkdir(path.join(ghost.dir, 'mobile'));
    await fs.mkdir(path.join(ghost.dir, 'shared'));
    await fs.writeFile(path.join(ghost.dir, 'shared', 'model.js'), 'void 0');
    await fs.writeFile(path.join(ghost.dir, 'mobile', 'panel.html'), '<script src="../shared/model.js"></script>');

    for (const entry of ['mobile/panel.html', 'panel.html']) {
      const files = await listMobilePageFiles(ghost, entry);
      const shared = files.find(file => file.path === 'shared/model.js');
      expect(shared).toBeDefined();
      const chunk = await readMobilePageChunk(ghost, shared!, 0);
      expect(Buffer.from(chunk.base64, 'base64').toString()).toBe('void 0');
    }
    await expect(listMobilePageFiles(ghost, '../panel.html')).rejects.toThrow();
  });

  it('reads its original page and rejects a same-length edit between chunks', async () => {
    const ghost = await fixture();
    const [file] = await listMobilePageFiles(ghost, 'panel.html');
    const value = await readMobilePageChunk(ghost, file, 0);
    expect(Buffer.from(value.base64, 'base64').toString()).toBe('<html>first</html>');
    await fs.writeFile(path.join(ghost.dir, 'panel.html'), '<html>other</html>');
    await expect(readMobilePageChunk(ghost, file, 0)).rejects.toThrow('PLUGIN_ASSET_CHANGED');
  });
  it('does not follow a file replaced by an external link', async () => {
    const ghost = await fixture();
    const [file] = await listMobilePageFiles(ghost, 'panel.html');
    const outside = path.join(ghost.dir, 'outside.html');
    const entry = path.join(ghost.dir, 'panel.html');
    const stat = await fs.lstat(entry, { bigint: true });
    await fs.writeFile(outside, '<html>other</html>');
    await fs.unlink(entry);
    try {
      await fs.symlink(outside, entry);
    } catch (error) {
      if (process.platform !== 'win32' ||
        !['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const lstat = fs.lstat;
      stat.isSymbolicLink = () => true;
      vi.spyOn(fs, 'lstat').mockImplementation((...args) => args[0] === entry
        ? Promise.resolve(stat) as ReturnType<typeof fs.lstat>
        : lstat(...args));
    }
    const open = vi.spyOn(fs, 'open');
    await expect(readMobilePageChunk(ghost, file, 0)).rejects.toThrow(
      'plugin mobile page path segment is a link: panel.html',
    );
    expect(open).not.toHaveBeenCalled();
  });

  it('does not follow a parent directory replaced by an external link', async () => {
    const ghost = await fixture();
    const parent = path.join(ghost.dir, 'assets');
    await fs.mkdir(parent);
    await fs.writeFile(path.join(parent, 'page.html'), '<html>first</html>');
    const files = await listMobilePageFiles(ghost, 'assets/page.html');
    const file = files.find((candidate) => candidate.path === 'assets/page.html')!;
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-mobile-plugin-outside-'));
    roots.push(outside);
    await fs.writeFile(path.join(outside, 'page.html'), '<html>other</html>');
    await fs.rename(parent, path.join(ghost.dir, 'original-assets'));
    await fs.symlink(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
    const open = vi.spyOn(fs, 'open');
    await expect(readMobilePageChunk(ghost, file, 0)).rejects.toThrow(
      'plugin mobile page path segment is a link: assets/page.html',
    );
    expect(open).not.toHaveBeenCalled();
  });
});
