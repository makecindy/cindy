import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { managedHostBuild } from '../../apps/desktop/forge-managed-host.ts';
import { checksumPin, coldStartVerifier, verifyHostRelease } from '../../apps/desktop/src/main/releaseHandoverCore.ts';
import { inventory } from '../macos-qualification/verify-candidate.mts';
import { publish, type Release } from './common.mts';

export const acceptance = { receipt: 'acceptance-only.json', key: 'acceptance-only.pem',
  purpose: 'isolated-acceptance-only', notice: '只供隔离验收，不得用于正式发布' };
export const formal = { receipt: 'release-signing.json', key: 'release-signing.pem',
  purpose: 'release-signing', notice: '签好不等于可以发布，还要核对 inventorySha256 并通过启动检查' };
export const issued = (signed: string) => fs.existsSync(path.join(signed, formal.receipt)) ? formal : acceptance;
export type Receipt = Release & { purpose: string; inventorySha256: string; payloadSha256: string };

export async function checkManagedHost(root: string, release: Release, sha256: string) {
  const { arch, version, region, commit } = release, { modules } = process.versions;
  await verifyHostRelease(fs, root, { platform: 'darwin', arch, version, region }, { sha256, commit, modules });
}

const layout = (root: string) => new Map(fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(item => {
  const file = path.join(item.parentPath, item.name);
  const kind = item.isSymbolicLink() ? 'link' : (item.isDirectory() ? 'dir ' : 'file ') + (fs.lstatSync(file).mode & 0o111);
  return [path.relative(root, file), kind] as const;
}));

export async function checkEmbeddedHost(desktop: string, host: string, release: Release, sha256: string) {
  const app = fs.realpathSync.native(desktop), resources = path.join(app, 'Contents/Resources');
  const { arch, version, region, commit } = release;
  const verify = coldStartVerifier(fs, { sha256, commit, modules: process.versions.modules }, { platform: 'darwin', arch, version, region,
    resources, executable: path.join(app, 'Contents/MacOS/Cindy'), packaged: true, custom: false, reset: false, api: false, unused: false });
  assert(verify);
  (await verify())();
  const signed = layout(host), embedded = layout(path.join(resources, 'cindy-host'));
  for (const name of new Set([...signed.keys(), ...embedded.keys()])) {
    if (embedded.has(name) || !signed.get(name)?.startsWith('file'))
      assert.equal(embedded.get(name), signed.get(name), 'Embedded Host differs: ' + name);
  }
}

function signOnce(message: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }), signature: sign(null, Buffer.from(message), privateKey) };
}

export async function endorseManagedHost(out: string, release: Release, payloadSha256: string, { receipt, key, purpose, notice }: typeof acceptance) {
  const root = path.join(out, 'host'), inventorySha256 = checksumPin(fs, root);
  await checkManagedHost(root, release, inventorySha256);
  assert.equal((await inventory(root)).digest, payloadSha256, 'Host changed after verification');
  const { pem, signature } = signOnce('cindy-managed-host-v1\n' + inventorySha256 + '\n');
  await writeFile(root + '.sig', signature, { flag: 'wx' });
  await writeFile(path.join(out, key), pem, { flag: 'wx' });
  const build = managedHostBuild(JSON.stringify({ root, publicKey: path.join(out, key), commit: release.commit, sha256: inventorySha256 }));
  assert.equal(build?.pin.sha256, inventorySha256);
  const signatureSha256 = await publish(out, 'host.sig', null), publicKeySha256 = await publish(out, key, null);
  return publish(out, receipt, { purpose, notice, releaseAuthorized: false,
    ...release, platform: 'darwin', modules: process.versions.modules, inventorySha256, payloadSha256, signatureSha256, publicKeySha256 });
}
