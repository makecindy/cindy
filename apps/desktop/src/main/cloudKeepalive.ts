import { execFile } from 'node:child_process';
import path from 'node:path';
import { recognizeLinuxUserInstallationAsync } from './linuxInstallation';

export interface CloudKeepaliveOptions {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  exePath: string;
  homeDir: string;
  uid: number;
  isUnattended: () => boolean;
  runInstaller?: (script: string, prefix: string) => Promise<void>;
}

function runBash(script: string, prefix: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('/bin/bash', [script, '--install', prefix], { timeout: 60_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function ensureCloudKeepalive(options: CloudKeepaliveOptions): Promise<boolean> {
  if (options.platform !== 'linux' || !options.isPackaged || !options.isUnattended()) return false;
  const installation = await recognizeLinuxUserInstallationAsync(options.exePath, options.homeDir, options.uid);
  if (!installation) return false;
  const script = path.join(installation.prefix, installation.current, 'resources', 'linux', 'cloud-keepalive.sh');
  await (options.runInstaller ?? runBash)(script, installation.prefix);
  return true;
}
