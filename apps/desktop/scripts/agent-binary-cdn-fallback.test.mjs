import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { downloadDirDistFromCdn } from '../../../scripts/agent-binary-cdn-fallback.mjs';
import { downloadToFileWithTimeout, fetchJsonWithTimeout } from '../../../tools/shared/fetch-with-timeout.mjs';
import { sha256Hex } from '../../../tools/shared/verify-sha256.mjs';

vi.mock('../../../tools/shared/fetch-with-timeout.mjs', () => ({
  fetchJsonWithTimeout: vi.fn(),
  downloadToFileWithTimeout: vi.fn(),
  createDownloadProgressLogger: () => ({ finish() {} }),
}));

it.each([
  ['pi', 'pi', { file: 'canary.tar.gz' }],
  ['codex', 'codexPackage', { file: 'canary.tar.gz', sha256: 'invalid' }],
  ['pi', 'pi', { file: '', sha256: sha256Hex('archive fixture') }],
])('installs the stable %s directory package when the same-version Canary entry is unverifiable (%s, %j)', async (kind, field, canaryEntry) => {
  const base = 'https://cdn.example.test';
  const version = '1.2.3';
  const platformKey = 'linux-x64';
  const file = 'stable.tar.gz';
  const archive = Buffer.from('archive fixture');
  const sha256 = sha256Hex(archive);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-dir-fallback-'));
  const destDir = path.join(root, kind);
  vi.stubEnv('XDT_CDN_BASE_URL', base);
  fetchJsonWithTimeout.mockReset()
    .mockResolvedValueOnce({ [field]: { version, ...canaryEntry } })
    .mockResolvedValueOnce({ [field]: { version, file, sha256: `sha256:${sha256.toUpperCase()}` } });
  downloadToFileWithTimeout.mockReset().mockImplementation(async (url, archivePath) => {
    expect(url).toBe(`${base}/${file}`);
    fs.writeFileSync(archivePath, archive);
  });

  try {
    const result = await downloadDirDistFromCdn({
      kind, version, platformKey, destDir,
      unpack: ({ archivePath, destDir: stagingDir }) => {
        fs.mkdirSync(stagingDir);
        fs.copyFileSync(archivePath, path.join(stagingDir, 'runtime'));
      },
      validate: (dir) => fs.existsSync(path.join(dir, 'runtime')),
    });

    expect(fetchJsonWithTimeout.mock.calls.map(([url]) => url)).toEqual([
      `${base}/manifest-${platformKey}-canary.json?t=${version}`,
      `${base}/manifest-${platformKey}.json?t=${version}`,
    ]);
    expect(result).toEqual({ url: `${base}/${file}`, sha256 });
    expect(fs.readFileSync(path.join(destDir, 'runtime'))).toEqual(archive);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
