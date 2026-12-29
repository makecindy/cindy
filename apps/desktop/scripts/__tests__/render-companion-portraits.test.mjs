import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertLegacyGallery,
  assertLegacySignatures,
  commitArtifacts,
  nodeArtifactFileSystem,
  parseCliArgs,
  resolveBrowserPath,
} from '../render-companion-portraits.mts';

const WINDOWS_ENV = {
  PROGRAMFILES: 'C:\\Program Files',
  'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\cindy\\AppData\\Local',
};
const WINDOWS_CHROME = path.win32.join(WINDOWS_ENV.PROGRAMFILES, 'Google\\Chrome\\Application\\chrome.exe');
const WINDOWS_EDGE = path.win32.join(WINDOWS_ENV['PROGRAMFILES(X86)'], 'Microsoft\\Edge\\Application\\msedge.exe');
const WINDOWS_USER_CHROME = path.win32.join(WINDOWS_ENV.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe');
const MACOS_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const workspaces = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function createWorkspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'portrait-artifacts-'));
  workspaces.push(root);
  await mkdir(path.join(root, 'out'), { recursive: true });
  return root;
}

function browserProbe(installed) {
  return (candidate) => installed.includes(candidate);
}

function fileSystemWith(overrides) {
  return { ...nodeArtifactFileSystem(), ...overrides };
}

function failingRead(readPathSuffix, code) {
  const real = nodeArtifactFileSystem();
  return fileSystemWith({
    readFile: async (target) => {
      if (target.endsWith(readPathSuffix)) throw Object.assign(new Error(`${code}: cannot read ${target}`), { code });
      return real.readFile(target);
    },
  });
}

describe('resolveBrowserPath', () => {
  it('lets PORTRAIT_BROWSER win over the bundled Chromium and system browsers', () => {
    const resolved = resolveBrowserPath({
      platform: 'win32',
      env: { ...WINDOWS_ENV, PORTRAIT_BROWSER: 'D:\\tools\\chrome.exe' },
      exists: () => true,
      bundledPath: () => 'C:\\bundled\\chromium.exe',
    });
    expect(resolved).toBe('D:\\tools\\chrome.exe');
  });

  it('rejects a PORTRAIT_BROWSER that does not exist instead of silently using another browser', () => {
    expect(() =>
      resolveBrowserPath({
        platform: 'darwin',
        env: { PORTRAIT_BROWSER: '/opt/missing/chrome' },
        exists: browserProbe([MACOS_CHROME]),
        bundledPath: () => null,
      }),
    ).toThrow(/PORTRAIT_BROWSER 指向的浏览器不存在：\/opt\/missing\/chrome/);
  });

  it('finds system Chrome and Edge under the Windows Program Files roots', () => {
    expect(
      resolveBrowserPath({ platform: 'win32', env: WINDOWS_ENV, exists: browserProbe([WINDOWS_CHROME]), bundledPath: () => null }),
    ).toBe(WINDOWS_CHROME);
    expect(
      resolveBrowserPath({ platform: 'win32', env: WINDOWS_ENV, exists: browserProbe([WINDOWS_EDGE]), bundledPath: () => null }),
    ).toBe(WINDOWS_EDGE);
  });

  it('finds a per-user Chrome install under LOCALAPPDATA', () => {
    expect(
      resolveBrowserPath({ platform: 'win32', env: WINDOWS_ENV, exists: browserProbe([WINDOWS_USER_CHROME]), bundledPath: () => null }),
    ).toBe(WINDOWS_USER_CHROME);
  });

  it('prefers google-chrome over chromium on Linux and falls back to chromium', () => {
    expect(
      resolveBrowserPath({
        platform: 'linux',
        env: {},
        exists: browserProbe(['/usr/bin/chromium', '/usr/bin/google-chrome']),
        bundledPath: () => null,
      }),
    ).toBe('/usr/bin/google-chrome');
    expect(
      resolveBrowserPath({ platform: 'linux', env: {}, exists: browserProbe(['/usr/bin/chromium']), bundledPath: () => null }),
    ).toBe('/usr/bin/chromium');
  });

  it('uses the bundled Playwright Chromium when it is installed', () => {
    const bundled = '/Users/cindy/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/chrome';
    expect(
      resolveBrowserPath({ platform: 'darwin', env: {}, exists: browserProbe([bundled, MACOS_CHROME]), bundledPath: () => bundled }),
    ).toBe(bundled);
  });

  it('falls back to the system browser when no bundled Chromium is available', () => {
    expect(
      resolveBrowserPath({ platform: 'darwin', env: {}, exists: browserProbe([MACOS_CHROME]), bundledPath: () => null }),
    ).toBe(MACOS_CHROME);
  });

  it('explains both configuration paths when no browser is found', () => {
    const resolve = () =>
      resolveBrowserPath({ platform: 'linux', env: {}, exists: () => false, bundledPath: () => '/missing/playwright-chromium' });
    expect(resolve).toThrow(/PORTRAIT_BROWSER/);
    expect(resolve).toThrow(/playwright-core install chromium/);
    expect(resolve).toThrow(/\/usr\/bin\/chromium/);
  });
});

describe('parseCliArgs', () => {
  it('defaults to writing files', () => {
    expect(parseCliArgs([])).toEqual({ dryRun: false, help: false });
  });

  it('enables the dry run from --dry-run', () => {
    expect(parseCliArgs(['--dry-run'])).toEqual({ dryRun: true, help: false });
  });

  it('answers --help without generating', () => {
    expect(parseCliArgs(['--help'])).toEqual({ dryRun: false, help: true });
  });

  it('rejects unknown arguments such as a misspelled --dryrun', () => {
    expect(() => parseCliArgs(['--dryrun'])).toThrow(/未知参数：--dryrun/);
  });
});

describe('assertLegacyGallery', () => {
  it('accepts the two historical galleries', () => {
    expect(() => assertLegacyGallery({ source: 'gallery-26', columns: 5, count: 26, width: 1570, height: 1570 })).not.toThrow();
    expect(() => assertLegacyGallery({ source: 'gallery-17', columns: 4, count: 17, width: 1254, height: 1254 })).not.toThrow();
  });

  it('names the source when the portraits do not fill a square grid', () => {
    expect(() => assertLegacyGallery({ source: 'gallery-26', columns: 4, count: 26, width: 1256, height: 1256 })).toThrow(
      /gallery-26: 26 个形象按 4 列切分需要 7 行/,
    );
  });

  it('names the source when the portrait count is outside the animated set', () => {
    expect(() => assertLegacyGallery({ source: 'gallery-1', columns: 1, count: 1, width: 314, height: 314 })).toThrow(/gallery-1: 历史图集应含 2〜26 个形象/);
    expect(() => assertLegacyGallery({ source: 'gallery-99', columns: 10, count: 27, width: 3140, height: 3140 })).toThrow(/历史图集应含 2〜26 个形象/);
  });

  it('names the source when the gallery cannot hold the grid', () => {
    expect(() => assertLegacyGallery({ source: 'gallery-26', columns: 5, count: 26, width: 4, height: 1570 })).toThrow(
      /gallery-26: 4x1570 放不下 5x5 个单元/,
    );
  });
});

function signatureFixture({ doubleCutLength = 42, doubleCut = [], pickerMissing = false, corruptSheetInput = false } = {}) {
  const entries = [];
  const signatures = new Map();
  const sheetSizes = new Map([
    ['gallery-26', { width: 1570, height: 1570 }],
    ['gallery-17', { width: 1254, height: 1254 }],
    ['animated-v1', { width: 1570, height: 1570 }],
  ]);
  let serial = 0;
  for (const [source, indices] of [
    ['gallery-26', Array.from({ length: 26 }, (_, i) => i)],
    ['gallery-17', Array.from({ length: 17 }, (_, i) => i)],
    ['animated-v1', [0, 3]],
  ]) {
    const sheet = sheetSizes.get(source);
    for (const legacyIndex of indices) {
      serial += 1;
      const records = [];
      if (!(pickerMissing && source === 'gallery-17' && legacyIndex === 0)) {
        const width = legacyIndex === 0 ? 256 : corruptSheetInput && source === 'gallery-26' ? 313 : sheet.width;
        const height = legacyIndex === 0 ? 256 : corruptSheetInput && source === 'gallery-26' ? 313 : sheet.height;
        records.push({
          signature: `picker-${serial}`,
          origin: 'picker',
          inputWidth: width,
          inputHeight: height,
          inputSource: legacyIndex === 0 ? 'cindy' : 'sheet',
        });
      }
      signatures.set(`${source}#${legacyIndex}`, records);
      entries.push({
        index: legacyIndex % 26,
        source,
        fingerprint: '',
        detail: '',
        signatures: records.map((record) => ({ signature: record.signature, origin: record.origin })),
      });
    }
  }
  return {
    entries,
    report: {
      signatures,
      sheetSizes,
      doubleCut: doubleCut.length > 0 ? doubleCut : Array.from({ length: doubleCutLength }, (_, index) => `nested-${index}`),
    },
  };
}

describe('assertLegacySignatures', () => {
  it('accepts a report that covers every cell of all historical galleries', () => {
    const { entries, report } = signatureFixture();
    expect(report.doubleCut).toHaveLength(42);
    expect(() => assertLegacySignatures(entries, report)).not.toThrow();
  });

  it('rejects a report that skips cells of the double cut sweep', () => {
    const { entries, report } = signatureFixture({ doubleCutLength: 2 });
    expect(() => assertLegacySignatures(entries, report)).toThrow(/逐格二次裁切自检缺失：应覆盖 42 格，实际 2 格/);
  });

  it('rejects a nested cut signature that reached the writable table', () => {
    const { entries, report } = signatureFixture();
    entries[0].signatures = [{ signature: report.doubleCut[41], origin: 'picker' }];
    expect(() => assertLegacySignatures(entries, report)).toThrow(/单元图二次裁切的签名 nested-41 不得进入指纹表/);
  });

  it('rejects a legacy entry without a picker signature', () => {
    const { entries, report } = signatureFixture({ pickerMissing: true });
    expect(() => assertLegacySignatures(entries, report)).toThrow(/gallery-17#0: 缺少旧选择器导出签名/);
  });

  it('rejects a sheet signature whose input is not the whole historical sheet', () => {
    const { entries, report } = signatureFixture({ corruptSheetInput: true });
    expect(() => assertLegacySignatures(entries, report)).toThrow(/签名输入 313x313 不是整张历史图集 1570x1570/);
  });
});

describe('commitArtifacts', () => {
  it('writes nothing on a dry run', async () => {
    const root = await createWorkspace();
    const target = path.join(root, 'out', 'gallery.png');
    await writeFile(target, 'original');
    await commitArtifacts(root, [{ path: 'out/gallery.png', contents: Buffer.from('rendered') }], { dryRun: true });
    expect(await readFile(target, 'utf8')).toBe('original');
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });

  it('replaces every target once the whole set is staged', async () => {
    const root = await createWorkspace();
    await writeFile(path.join(root, 'out', 'gallery.png'), 'old gallery');
    await writeFile(path.join(root, 'out', 'preset.png'), 'old preset');
    await commitArtifacts(
      root,
      [
        { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
        { path: 'out/preset.png', contents: Buffer.from('new preset') },
      ],
      { dryRun: false },
    );
    expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('new gallery');
    expect(await readFile(path.join(root, 'out', 'preset.png'), 'utf8')).toBe('new preset');
    expect((await readdir(path.join(root, 'out'))).sort()).toEqual(['gallery.png', 'preset.png']);
  });

  it('leaves every target untouched when staging the set fails', async () => {
    const root = await createWorkspace();
    const target = path.join(root, 'out', 'gallery.png');
    await writeFile(target, 'old gallery');
    await expect(
      commitArtifacts(
        root,
        [
          { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
          { path: 'out/missing/preset.png', contents: Buffer.from('new preset') },
        ],
        { dryRun: false },
      ),
    ).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('old gallery');
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });

  it('restores already replaced targets when committing fails midway', async () => {
    const root = await createWorkspace();
    await writeFile(path.join(root, 'out', 'gallery.png'), 'old gallery');
    const real = nodeArtifactFileSystem();
    const fileSystem = fileSystemWith({
      rename: async (from, to) => {
        if (to.endsWith('fingerprints.json')) throw Object.assign(new Error('EPERM: rename blocked'), { code: 'EPERM' });
        return real.rename(from, to);
      },
    });
    await expect(
      commitArtifacts(
        root,
        [
          { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
          { path: 'out/fingerprints.json', contents: Buffer.from('{}') },
        ],
        { dryRun: false, fileSystem },
      ),
    ).rejects.toThrow(/EPERM/);
    expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('old gallery');
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });

  it.each(['EACCES', 'EISDIR', 'EPERM', 'EBUSY'])(
    'stops before writing anything when an existing output read fails with %s',
    async (code) => {
      const root = await createWorkspace();
      await writeFile(path.join(root, 'out', 'gallery.png'), 'old gallery');
      await expect(
        commitArtifacts(
          root,
          [
            { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
            { path: 'out/preset.png', contents: Buffer.from('new preset') },
          ],
          { dryRun: false, fileSystem: failingRead('gallery.png', code) },
        ),
      ).rejects.toThrow(new RegExp(`gallery\\.png.*${code}`));
      expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('old gallery');
      expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
    },
  );

  it('replaces an existing target with one rename when nothing contends it', async () => {
    const root = await createWorkspace();
    await writeFile(path.join(root, 'out', 'gallery.png'), 'old gallery');
    const real = nodeArtifactFileSystem();
    const renames = [];
    const fileSystem = fileSystemWith({
      rename: async (from, to) => {
        renames.push(to);
        return real.rename(from, to);
      },
    });
    await commitArtifacts(root, [{ path: 'out/gallery.png', contents: Buffer.from('new gallery') }], {
      dryRun: false,
      fileSystem,
    });
    expect(renames).toHaveLength(1);
    expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('new gallery');
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });

  it('retries a briefly contended rename until the target can be replaced', async () => {
    const root = await createWorkspace();
    await writeFile(path.join(root, 'out', 'gallery.png'), 'old gallery');
    const real = nodeArtifactFileSystem();
    let attempts = 0;
    const fileSystem = fileSystemWith({
      rename: async (from, to) => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error('EPERM: target is busy'), { code: 'EPERM' });
        return real.rename(from, to);
      },
    });
    await commitArtifacts(root, [{ path: 'out/gallery.png', contents: Buffer.from('new gallery') }], {
      dryRun: false,
      fileSystem,
    });
    expect(attempts).toBe(3);
    expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('new gallery');
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });

  it('rolls back when the contention never clears', async () => {
    const root = await createWorkspace();
    await writeFile(path.join(root, 'out', 'gallery.png'), 'old gallery');
    const real = nodeArtifactFileSystem();
    let attempts = 0;
    const fileSystem = fileSystemWith({
      rename: async (from, to) => {
        attempts += 1;
        if (to.endsWith('fingerprints.json')) throw Object.assign(new Error('EBUSY: rename blocked'), { code: 'EBUSY' });
        return real.rename(from, to);
      },
    });
    await expect(
      commitArtifacts(
        root,
        [
          { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
          { path: 'out/fingerprints.json', contents: Buffer.from('{}') },
        ],
        { dryRun: false, fileSystem },
      ),
    ).rejects.toThrow(/EBUSY/);
    expect(attempts).toBe(5);
    expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('old gallery');
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });

  it('restores replaced artifacts even when staging cleanup fails', async () => {
    const root = await createWorkspace();
    const originalGallery = Buffer.from([7, 0, 255, 3, 12]);
    await writeFile(path.join(root, 'out', 'gallery.png'), originalGallery);
    const real = nodeArtifactFileSystem();
    const fileSystem = fileSystemWith({
      rename: async (from, to) => {
        if (to.endsWith('fingerprints.json')) throw Object.assign(new Error('EPERM: rename blocked'), { code: 'EPERM' });
        return real.rename(from, to);
      },
      remove: async () => {
        throw Object.assign(new Error('EBUSY: staged file is locked'), { code: 'EBUSY' });
      },
    });
    const failure = await commitArtifacts(
      root,
      [
        { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
        { path: 'out/fingerprints.json', contents: Buffer.from('{}') },
      ],
      { dryRun: false, fileSystem },
    ).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/EPERM/);
    expect(failure.message).toMatch(/EBUSY/);
    expect(await readFile(path.join(root, 'out', 'gallery.png'))).toEqual(originalGallery);
  });

  it('treats ENOENT as the only absent snapshot', async () => {
    const root = await createWorkspace();
    await commitArtifacts(root, [{ path: 'out/gallery.png', contents: Buffer.from('new gallery') }], {
      dryRun: false,
      fileSystem: failingRead('gallery.png', 'ENOENT'),
    });
    expect(await readFile(path.join(root, 'out', 'gallery.png'), 'utf8')).toBe('new gallery');
  });

  it('removes outputs that were absent and restores the rest byte for byte when a rename fails midway', async () => {
    const root = await createWorkspace();
    const originalGallery = Buffer.from([0, 255, 1, 254, 66, 0, 128]);
    await writeFile(path.join(root, 'out', 'gallery.png'), originalGallery);
    const real = nodeArtifactFileSystem();
    const fileSystem = fileSystemWith({
      rename: async (from, to) => {
        if (to.endsWith('fingerprints.json')) throw Object.assign(new Error('EPERM: rename blocked'), { code: 'EPERM' });
        return real.rename(from, to);
      },
    });
    await expect(
      commitArtifacts(
        root,
        [
          { path: 'out/preset.png', contents: Buffer.from('new preset') },
          { path: 'out/gallery.png', contents: Buffer.from('new gallery') },
          { path: 'out/fingerprints.json', contents: Buffer.from('{}') },
        ],
        { dryRun: false, fileSystem },
      ),
    ).rejects.toThrow(/EPERM/);
    expect(await readFile(path.join(root, 'out', 'gallery.png'))).toEqual(originalGallery);
    await expect(readFile(path.join(root, 'out', 'preset.png'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(path.join(root, 'out'))).toEqual(['gallery.png']);
  });
});
