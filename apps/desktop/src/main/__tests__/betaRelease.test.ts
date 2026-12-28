import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENDPOINT_MANIFEST_BASE_URL } from '../../shared/endpoints';
import { stageBetaRelease, verifyBetaRelease } from '../betaRelease';

const { requestResponse, readBetaReleaseSchema } = vi.hoisted(() => ({
  requestResponse: vi.fn(),
  readBetaReleaseSchema: vi.fn(),
}));
vi.mock('../downloader/http', () => ({ requestResponse }));
vi.mock('../betaReleaseMetadata', () => ({ readBetaReleaseSchema }));
vi.mock('../logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));

describe('Beta recovery verified package', () => {
  let root: string;
  const key = `${process.platform}-${process.arch}`;
  const version = '0.1.184';
  const body = 'release archive';
  const data = { size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  const arch = process.platform === 'darwin' ? `-${process.arch}` : '';
  const debArch = process.arch === 'x64' ? 'amd64' : process.arch;
  const asset = process.platform === 'linux'
    ? { installer: { ...data, file: `app/${key}/cindy-${version}-${debArch}.deb` } }
    : { hotfix: { ...data, file: `hotfix/${key}/cindy-${version}${arch}-hotfix.zip` } };
  const file = process.platform === 'linux' ? 'installer.deb' : 'hotfix.zip';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-release-test-'));
    readBetaReleaseSchema.mockReset().mockResolvedValue(17);
    requestResponse.mockReset().mockImplementation(async (url: string) =>
      url.startsWith(`${ENDPOINT_MANIFEST_BASE_URL}/manifest-${key}.json?`)
        ? Response.json({ app: { version, ...asset } })
        : new Response(body),
    );
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('verifies the bytes before metadata extraction, reuses the verified cache and detects replacement', async () => {
    const release = await stageBetaRelease(root);
    expect(fs.readFileSync(release.file, 'utf8')).toBe(body);
    expect(await stageBetaRelease(root)).toEqual(release);
    expect(requestResponse).toHaveBeenCalledTimes(3);
    const assertUnchanged = await verifyBetaRelease(release);
    fs.renameSync(release.file, release.file + '.old');
    fs.writeFileSync(release.file, body);
    expect(assertUnchanged).toThrow('release_file_changed');
  });

  it('rejects a digest mismatch before parsing any package metadata', async () => {
    requestResponse.mockResolvedValueOnce(Response.json({ app: { version, ...asset } }))
      .mockResolvedValueOnce(new Response('x'.repeat(body.length)));
    await expect(stageBetaRelease(root)).rejects.toMatchObject({ code: 'CHECKSUM' });
    expect(readBetaReleaseSchema).not.toHaveBeenCalled();
  });

  it('recovers after interruption left a stale partial archive without a resume record', async () => {
    fs.mkdirSync(path.join(root, 'beta-release'));
    fs.writeFileSync(path.join(root, 'beta-release', file + '.part'), 'interrupted');
    await expect(stageBetaRelease(root)).resolves.toMatchObject({ version, schema: 17 });
  });
});
