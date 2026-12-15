import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checksumPin, readReleaseFile, verifyHostRelease, type ReleaseTarget } from './src/main/releaseHandoverCore';

export function managedHostBuild(raw: string | undefined) {
  if (!raw) return;
  const { root, publicKey, commit } = JSON.parse(raw);
  if (!path.isAbsolute(root) || fs.realpathSync.native(root) !== root ||
      !path.isAbsolute(publicKey) || fs.realpathSync.native(publicKey).startsWith(root + path.sep))
    throw new Error('Managed Host requires an independent release verification key');
  const pem = readReleaseFile(fs, publicKey, 4096).toString('ascii');
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected a public release key');
  const key = createPublicKey(pem);
  const sha256 = checksumPin(fs, root);
  const signature = readReleaseFile(fs, root + '.sig', 64);
  if (key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from('cindy-managed-host-v1\n' + sha256 + '\n'), key, signature))
    throw new Error('Invalid managed Host signature');
  return { root: root as string, pin: { sha256, commit, modules: process.versions.modules } };
}

export async function stageManagedHost(build: ReturnType<typeof managedHostBuild>, resources: string,
  target: ReleaseTarget, mainBundle: () => Buffer) {
  if (!build) return;
  const { root, pin } = build;
  const output = fs.realpathSync.native(resources);
  const destination = path.join(output, 'cindy-host');
  const metadata = readReleaseFile(fs, path.join(output, 'cindy-source.json'));
  if (JSON.parse(metadata.toString('utf8')).sourceCommit !== pin.commit ||
      !mainBundle().includes(pin.sha256) || destination.startsWith(root + path.sep) ||
      fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Unexpected managed Desktop build');
  await verifyHostRelease(fs, root, target, pin);
  await fs.promises.cp(root, destination, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  await verifyHostRelease(fs, destination, target, pin);
}
