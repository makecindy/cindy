import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { managedHostBuild } from '../../apps/desktop/forge-managed-host.ts';
import { checksumPin, verifyHostRelease } from '../../apps/desktop/src/main/releaseHandoverCore.ts';
import { inventory } from '../macos-qualification/verify-candidate.mts';
import { publish, type Release } from './common.mts';

export const acceptanceNotice = '只供隔离验收，不得用于正式发布';
export const receipt = 'acceptance-only.json';
const key = 'acceptance-only.pem';
export type Receipt = Release & { inventorySha256: string; payloadSha256: string };

export async function checkManagedHost(root: string, release: Release, sha256: string) {
  const { arch, version, region, commit } = release, { modules } = process.versions;
  await verifyHostRelease(fs, root, { platform: 'darwin', arch, version, region }, { sha256, commit, modules });
}

function signOnce(message: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }), signature: sign(null, Buffer.from(message), privateKey) };
}

export async function endorseManagedHost(out: string, release: Release, payloadSha256: string) {
  const root = path.join(out, 'host'), inventorySha256 = checksumPin(fs, root);
  await checkManagedHost(root, release, inventorySha256);
  assert.equal((await inventory(root)).digest, payloadSha256, 'Host changed after verification');
  const { pem, signature } = signOnce('cindy-managed-host-v1\n' + inventorySha256 + '\n');
  await writeFile(root + '.sig', signature, { flag: 'wx' });
  await writeFile(path.join(out, key), pem, { flag: 'wx' });
  const build = managedHostBuild(JSON.stringify({ root, publicKey: path.join(out, key), commit: release.commit }));
  assert.equal(build?.pin.sha256, inventorySha256);
  const signatureSha256 = await publish(out, 'host.sig', null), publicKeySha256 = await publish(out, key, null);
  return publish(out, receipt, { purpose: 'isolated-acceptance-only', notice: acceptanceNotice, releaseAuthorized: false,
    ...release, platform: 'darwin', modules: process.versions.modules, inventorySha256, payloadSha256, signatureSha256, publicKeySha256 });
}
