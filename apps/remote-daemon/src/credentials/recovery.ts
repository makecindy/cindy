import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBundledNativePath } from '../paths.js';
import type { RevocableEdgeCredentialStore } from '../edge/edgeManager.js';
import type { RemoteDaemonSettings } from '../protocol.js';

type StoredEdge = Parameters<RevocableEdgeCredentialStore['write']>[0];

export interface RecoveryGrant {
  id: string;
  scope: string;
  installDir: string;
  serviceName: string;
}

export function grantPath(root: string): string {
  return path.join(root, 'state', 'grant.json');
}

export function stopRequestPath(root: string): string {
  return path.join(root, 'state', 'stop-requested');
}

export function turnMarkerPath(root: string, baseUrl: string, subject: string, deviceId: string): string {
  const owner = createHash('sha256').update(JSON.stringify([baseUrl, subject, deviceId])).digest('hex');
  return path.join(root, 'state', 'turn-' + owner);
}

export function turnAuthorizationId(id: string, peers: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([id, [...peers].sort()])).digest('hex');
}

export function readGrant(root: string): RecoveryGrant | null {
  try {
    const grant = JSON.parse(fs.readFileSync(grantPath(root), 'utf8'));
    if (typeof grant.id === 'string' && /^[0-9a-f-]{36}$/.test(grant.id) &&
        typeof grant.scope === 'string' && /^[0-9a-f]{64}$/.test(grant.scope) &&
        path.isAbsolute(grant.installDir) && ['cindy', 'cindycn'].includes(grant.serviceName)) return grant;
  } catch {}
  return null;
}

export function removedScopePath(root: string, scope: string): string {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('INVALID_RECOVERY_SCOPE');
  return path.join(root, 'state', 'removed-' + scope);
}

export function markDeviceRemoved(root: string, grant: RecoveryGrant): void {
  if (readGrant(root)?.id !== grant.id) return;
  try {
    fs.writeFileSync(removedScopePath(root, grant.scope), grant.id, { mode: 0o600 });
  } finally {
    forgetGrant(root, grant);
  }
}

export function forgetGrant(root: string, grant: RecoveryGrant): void {
  if (readGrant(root)?.id === grant.id) fs.rmSync(grantPath(root), { force: true });
  fs.rmSync(path.join(root, 'state', 'recovery-' + grant.id), { force: true });
}

export function readGrantedSettings(root: string, grant: RecoveryGrant): RemoteDaemonSettings | null {
  try {
    const profile = path.dirname(root);
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(profile, file), 'utf8'));
    if (readGrant(root)?.id !== grant.id || fs.existsSync(stopRequestPath(root)) || fs.existsSync(removedScopePath(root, grant.scope)) ||
        read('app-session.json').activeMode !== 'cloud') return null;
    const settings = read('device-link-settings.json');
    const revoked = settings.revokedControllers ?? [];
    if (settings.remoteControlEnabled !== true || settings.remoteDesktopEnabled !== true ||
        !Array.isArray(revoked) || revoked.some(id => typeof id !== 'string' || !id)) return null;
    return { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: revoked };
  } catch {
    return null;
  }
}

function run(file: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 8000 });
    let result = '';
    const fail = () => reject(new Error('RECOVERY_KEY_UNAVAILABLE'));
    child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', data => {
      result += data;
      if (result.length > 4096) child.kill();
    });
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.once('close', code => code === 0 ? resolve(result.trim()) : fail());
    if (input !== undefined) child.stdin.end(input);
  });
}

async function systemKey(root: string, create: boolean): Promise<Buffer> {
  const id = createHash('sha256').update(root).digest('hex');
  let raw: string;
  if (process.platform === 'darwin') {
    const binary = resolveBundledNativePath('cindy-recovery-key');
    if (!binary) throw new Error('RECOVERY_KEY_UNAVAILABLE');
    raw = await run(binary, [id, create ? 'create' : 'read']);
  } else if (process.platform === 'win32') {
    const file = path.join(root, 'state', 'recovery.dpapi');
    const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const invoke = (operation: 'Protect' | 'Unprotect', input: string) => run(shell, [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
      '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' + operation +
      "([Convert]::FromBase64String([Console]::In.ReadToEnd()),$null,'CurrentUser'))",
    ], input);
    if (create && !fs.existsSync(file)) {
      const protectedKey = await invoke('Protect', randomBytes(32).toString('base64'));
      fs.writeFileSync(file, protectedKey, { flag: 'wx', mode: 0o600 });
    }
    raw = await invoke('Unprotect', fs.readFileSync(file, 'utf8'));
  } else {
    const args = ['application', 'cindy-remote-desktop', 'profile', id];
    const tool = '/usr/bin/secret-tool';
    raw = await run(tool, ['lookup', ...args], '').catch(() => '');
    if (!raw && create) {
      raw = randomBytes(32).toString('base64');
      await run(tool, ['store', '--label=Cindy Remote Desktop', ...args], raw);
    }
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('RECOVERY_KEY_UNAVAILABLE');
  return key;
}

export function createRecoveryStore(root: string, grant: RecoveryGrant,
  key = systemKey): RevocableEdgeCredentialStore {
  const file = path.join(root, 'state', 'recovery-' + grant.id);
  const aad = Buffer.from(JSON.stringify([grant.id, grant.scope, grant.installDir, grant.serviceName]));
  return {
    async read() {
      if (!fs.existsSync(file) || !readGrantedSettings(root, grant)) return null;
      const secret = await key(root, false);
      const bytes = fs.readFileSync(file);
      const cipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12));
      cipher.setAAD(aad);
      cipher.setAuthTag(bytes.subarray(12, 28));
      const config: StoredEdge = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
      const settings = readGrantedSettings(root, grant);
      if (!settings || !['agent-net', 'self-hosted-relay'].includes(config.mode)) return null;
      if (config.mode === 'agent-net' && config.desktopTurn) {
        const marker = turnMarkerPath(root, config.desktopTurn.baseUrl, config.certificate.subject, config.certificate.deviceId);
        let binding: string | undefined;
        try {
          binding = fs.readFileSync(marker, 'utf8');
        } catch {}
        if (binding !== turnAuthorizationId(grant.id, settings.revokedControllers)) delete config.desktopTurn;
      }
      return config;
    },
    async write(config) {
      if (!readGrantedSettings(root, grant)) throw new Error('RECOVERY_GRANT_REVOKED');
      const secret = await key(root, true);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, iv);
      cipher.setAAD(aad);
      const data = Buffer.concat([cipher.update(JSON.stringify(config)), cipher.final()]);
      if (!readGrantedSettings(root, grant)) throw new Error('RECOVERY_GRANT_REVOKED');
      const tmp = file + '.' + randomUUID();
      try {
        fs.writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), data]), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },
    async clear() {
      fs.rmSync(file, { force: true });
    },
  };
}
