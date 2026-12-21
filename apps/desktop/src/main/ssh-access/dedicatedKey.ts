import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseSshEd25519PublicKey } from '@cindy/device-link';
import type { OpenSshKeyPair } from '@cindy/maker-remote-ssh';
import { sshKeyFingerprint } from './sshAccessRecord.js';

export const DEDICATED_KEY_FILE = 'id_ed25519';

export interface DedicatedKey {
  privateKeyPath: string;
  publicKeyPath: string;
  publicKey: string;
  fingerprint: string;
}

const paths = (dir: string) => ({
  privateKeyPath: path.join(dir, DEDICATED_KEY_FILE),
  publicKeyPath: path.join(dir, `${DEDICATED_KEY_FILE}.pub`),
});

async function regularFile(file: string): Promise<boolean> {
  try {
    return (await fs.lstat(file)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function tighten(file: string, mode: number, check?: () => void): Promise<void> {
  if (process.platform === 'win32') return;
  const stat = await fs.stat(file);
  check?.();
  if ((stat.mode & 0o777 & ~mode) !== 0) await fs.chmod(file, mode);
}

export async function loadDedicatedKey(dir: string, check?: () => void): Promise<DedicatedKey | null> {
  const { privateKeyPath, publicKeyPath } = paths(dir);
  if (!(await regularFile(privateKeyPath)) || !(await regularFile(publicKeyPath))) return null;
  const parsed = parseSshEd25519PublicKey(await fs.readFile(publicKeyPath, 'utf8'));
  if (!parsed) return null;
  await tighten(dir, 0o700, check);
  await tighten(privateKeyPath, 0o600, check);
  return { privateKeyPath, publicKeyPath, publicKey: parsed.publicKey, fingerprint: sshKeyFingerprint(parsed.publicKey) };
}

async function stageFile(file: string, content: string, mode: number, check?: () => void): Promise<string> {
  const temp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    check?.();
    await fs.writeFile(temp, content, { flag: 'wx', mode });
    if (process.platform !== 'win32') await fs.chmod(temp, mode);
    check?.();
    return temp;
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
}

export async function createDedicatedKey(
  dir: string,
  generate: (comment: string) => Promise<OpenSshKeyPair>,
  comment: string,
  check?: () => void,
): Promise<DedicatedKey> {
  const { privateKeyPath, publicKeyPath } = paths(dir);
  check?.();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await tighten(dir, 0o700, check);
  const pair = await generate(comment);
  if (!parseSshEd25519PublicKey(pair.publicKey)) throw new Error('generated key is not a single ed25519 public key');
  check?.();
  const secret = await stageFile(privateKeyPath, pair.privateKey, 0o600, check);
  let stagedPublic: string | undefined;
  try {
    stagedPublic = await stageFile(publicKeyPath, `${pair.publicKey} ${comment}\n`, 0o644, check);
    const existing = await regularFile(publicKeyPath);
    const previous = stagedPublic + '.previous';
    check?.();
    if (existing) renameSync(publicKeyPath, previous);
    try {
      renameSync(secret, privateKeyPath);
    } catch (error) {
      if (existing) renameSync(previous, publicKeyPath);
      throw error;
    }
    renameSync(stagedPublic, publicKeyPath);
    if (existing) await fs.unlink(previous).catch(() => undefined);
  } finally {
    await fs.unlink(secret).catch(() => undefined);
    if (stagedPublic) await fs.unlink(stagedPublic).catch(() => undefined);
  }
  return { privateKeyPath, publicKeyPath, publicKey: pair.publicKey, fingerprint: sshKeyFingerprint(pair.publicKey) };
}
