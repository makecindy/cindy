import { hostname } from 'node:os';
import { generateNewKey } from '../remote-ssh/ssh-keys.js';

export function setupSshKeyComment(host = hostname()): string {
  return `cindy-setup@${host.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 100) || 'computer'}`;
}

export async function generateSetupSshKey(check?: () => void, directory?: string,
  generate: typeof generateNewKey = generateNewKey): Promise<{ privateKeyPath: string; publicKey: string }> {
  check?.();
  const key = await generate({ name: 'cindy', comment: setupSshKeyComment() }, check, directory);
  check?.();
  return { privateKeyPath: key.privateKeyPath, publicKey: key.pubkeyContent };
}
