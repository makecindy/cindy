import type { BootIdentity } from '../../../desktop/src/main/unattendedHostCore.js';
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

type Codec = ReturnType<typeof bootCodec>;
let active: { profile: string; codec: Codec } | undefined;

export function unattendedCodec(profile: string) {
  if (!active) {
    const root = path.dirname(path.resolve(profile));
    if (path.basename(path.dirname(root)) === '.cindy-host-unattended' && path.basename(profile) === 'profile')
      throw new Error('Use cindy-host unattended for this profile.');
    return undefined;
  }
  if (path.resolve(profile) !== active.profile) throw new Error('Unattended Host profile mismatch');
  return active.codec;
}

function bootCodec(bytes: Buffer, scope: string) {
  if (bytes.length !== 32) throw new Error('Invalid service key');
  const key = createSecretKey(bytes);
  const aad = Buffer.from('cindy-host-unattended-v1/' + scope);
  return {
    encrypt(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(value: string) {
      const data = Buffer.from(value, 'base64');
      if (data.length < 28) throw new Error('Corrupt unattended credential');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(aad);
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

export interface LinuxCredentialFs {
  lstat: (target: string) => { isDirectory(): boolean; uid: number; mode: number };
  open: (target: string, flags: number) => number;
  fstat: (fd: number) => { isFile(): boolean; uid: number; mode: number; nlink: number; size: number };
  read: (fd: number) => Buffer;
  close: (fd: number) => void;
}

const defaultLinuxCredentialFs: LinuxCredentialFs = {
  lstat: target => lstatSync(target),
  open: (target, flags) => openSync(target, flags),
  fstat: fd => fstatSync(fd),
  read: fd => readFileSync(fd),
  close: fd => closeSync(fd),
};

export function readLinuxSystemCredential(
  id: BootIdentity,
  directory: string | undefined,
  fsOps: LinuxCredentialFs = defaultLinuxCredentialFs,
) {
  if (!directory || !/^\/run\/credentials\/[a-zA-Z0-9._:-]+\.service$/.test(directory))
    throw new Error('Use sudo ./bin/cindy-boot login or enable to start the system service.');
  for (const parent of ['/run', '/run/credentials']) {
    const parentStat = fsOps.lstat(parent);
    if (!parentStat.isDirectory() || parentStat.uid !== 0 || (parentStat.mode & 0o022))
      throw new Error('Unsafe system credential');
  }
  const dirStat = fsOps.lstat(directory);
  if (
    !dirStat.isDirectory()
    || (dirStat.uid !== 0 && dirStat.uid !== id.uid)
    || (dirStat.mode & 0o227)
  ) {
    throw new Error('Unsafe system credential');
  }
  const file = path.join(directory, 'cindy-host-' + id.region + '-' + id.uid + '-' + id.username + '.key');
  const fd = fsOps.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fsOps.fstat(fd);
    if (
      !st.isFile()
      || (st.uid !== 0 && st.uid !== id.uid)
      || (st.mode & 0o227)
      || st.nlink !== 1
      || st.size !== 32
    ) {
      throw new Error('Unsafe system credential');
    }
    return fsOps.read(fd);
  } finally { fsOps.close(fd); }
}

function osKey(id: BootIdentity) {
  if (id.platform === 'darwin') {
    const result = spawnSync(path.join(id.bin, 'cindy-boot'), ['read'], {
      timeout: 10_000, maxBuffer: 64, stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.status !== 0) throw new Error('Cannot access System keychain. Check the signed installation and run the prepare step.');
    return result.stdout;
  }
  const directory = process.env.CREDENTIALS_DIRECTORY;
  delete process.env.CREDENTIALS_DIRECTORY;
  return readLinuxSystemCredential(id, directory);
}

export function openBootVault(id: BootIdentity, readKey = osKey) {
  const key = readKey(id);
  try {
    return bootCodec(key, id.platform + '/' + id.uid + '/' + id.username + '/' + id.region);
  } finally { key.fill(0); }
}

export function verifyProfileKey(profile: string, codec: Codec, enroll: boolean) {
  const file = path.join(profile, '.service-key-check');
  const marker = 'cindy-host-unattended-v1';
  if (enroll && !readdirSync(profile).length)
    writeFileSync(file, codec.encrypt(marker), { mode: 0o600, flag: 'wx' });
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 256 || codec.decrypt(readFileSync(fd, 'utf8')) !== marker)
      throw new Error('Unattended Host key check failed.');
  } finally { closeSync(fd); }
}

export function activateBootVault(id: BootIdentity, enroll: boolean) {
  if (active) throw new Error('Unattended Host already configured');
  const codec = openBootVault(id);
  try { verifyProfileKey(id.profile, codec, enroll); }
  catch { throw new Error('Cannot verify the unattended profile. Restore its original system credential and profile.'); }
  active = { profile: id.profile, codec };
}
