import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { compareAppUpdateVersions } from '../../../apps/desktop/src/main/updateVersionPolicy.ts';
import { DESKTOP_PACKAGE_INDEX, verifyDesktopPackageIndex, type DesktopPackageIndex } from '../../../apps/desktop/scripts/desktop-package-ci.mts';
import type { Build } from './handoff.ts';

export type PackageSource = Build & { repository: string; workflow: string; runId: string; artifactId: string; indexSha256: string; archiveSha256: string };
export function checkCandidatePair(pinned: { old: PackageSource; next: PackageSource }, observed: typeof pinned) {
  for (const build of [pinned.old, pinned.next]) {
    assert.ok(build.repository && build.workflow && /^\d+$/.test(build.runId) && /^\d+$/.test(build.artifactId));
    assert.match(build.commit, /^[a-f\d]{40}$/);
    assert.match(build.indexSha256, /^[a-f\d]{64}$/);
    assert.match(build.archiveSha256, /^[a-f\d]{64}$/);
    assert.ok(['release','beta','canary'].includes(build.channel) && ['global','cn'].includes(build.region));
  }
  assert.deepEqual(observed, pinned, 'candidate provenance changed');
  for (const key of ['region','target','channel','repository'] as const) assert.equal(pinned.next[key], pinned.old[key]);
  assert.equal(compareAppUpdateVersions(pinned.next.version, pinned.old.version), 'newer');
}

type Acquisition = Pick<PackageSource, 'repository' | 'workflow' | 'runId' | 'artifactId' | 'channel'>;
export async function verifyRetainedCandidate(output: string, temporary: string, pin: PackageSource, acquired: Acquisition) {
  for (const key of ['repository', 'workflow', 'runId', 'artifactId', 'channel'] as const) {
    assert.equal(acquired[key], pin[key], 'unexpected artifact source: ' + key);
  }
  const bytes = await readFile(path.join(output, DESKTOP_PACKAGE_INDEX));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), pin.indexSha256, 'unexpected package index');
  const index: DesktopPackageIndex = JSON.parse(bytes.toString('utf8'));
  const verified = await verifyDesktopPackageIndex(output, temporary, pin, index);
  assert.equal(verified.index.archive.sha256, pin.archiveSha256, 'unexpected package archive');
  assert.equal(verified.index.version, pin.version);
  assert.equal(verified.index.region, pin.region);
  return verified;
}

export async function serveRetainedMacUpdate(output: string, temporary: string, pin: PackageSource, acquired: Acquisition) {
  const { index } = await verifyRetainedCandidate(output, temporary, pin, acquired);
  assert.equal(index.platform, 'darwin');
  const zip = index.payloads.find(payload => payload.role === 'installer');
  assert.ok(zip && zip.name.endsWith('.zip'), 'macOS update needs the installer ZIP');
  return serveUpgradePayload(temporary, path.join(output, zip.name), pin, { size: zip.size, sha256: zip.sha256 });
}

export async function serveUpgradePayload(directory: string, payload: string, build: Build,
  pin: { sha256: string; size: number }, asset: 'hotfix' | 'installer' = 'hotfix') {
  const file = asset === 'hotfix' ? 'payload.zip' : 'cindy-update.deb';
  assert.match(build.target, /^(darwin|linux|win32)-(x64|arm64)$/);
  assert.ok(['release','canary','beta'].includes(build.channel));
  const temporary = await mkdtemp(path.join(directory, 'upgrade-'));
  const snapshot = path.join(temporary, file);
  const server = createServer();
  let manifests = 0, downloads = 0;
  const transfers = new Set<Promise<void>>();
  try {
    await copyFile(payload, snapshot);
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(snapshot)) digest.update(chunk);
    assert.ok(pin.size > 0 && (await stat(snapshot)).size === pin.size && digest.digest('hex') === pin.sha256, 'update payload differs from pin');
    const manifest = { app: { version: build.version, [asset]: { file, ...pin } } };
    const suffix = build.channel === 'release' ? '' : '-' + build.channel;
    server.on('request', (req, res) => {
      const route = req.url?.split('?')[0];
      if (req.method === 'GET' && route === '/manifest-' + build.target + suffix + '.json') {
        manifests++;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manifest));
      } else if (req.method === 'GET' && route === '/' + file) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': pin.size });
        const transfer = pipeline(createReadStream(snapshot), res).then(() => { downloads++; }, () => { res.destroy(); });
        transfers.add(transfer);
        void transfer.finally(() => transfers.delete(transfer));
      } else res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
      receipt: async () => {
        await Promise.all(transfers);
        return { manifests, downloads, sha256: pin.sha256, size: pin.size };
      },
      close: async () => {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
        await rm(temporary, { recursive: true });
      } };
  } catch (error) {
    server.close();
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}
