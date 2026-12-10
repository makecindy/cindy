import { app, safeStorage } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createNodeFeishuLocalPort } from '@cindy/mcps/feishu-local';
import type { FeishuLocalHostPort, NodeFeishuLocalPortOptions } from '@cindy/mcps/feishu-local';
import { getDesktopShellNvmBin } from '../agentToolPath.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { resolveGhostAttachmentUrl } from '../mcp-integrations/ghostAttachmentResolve.js';
import { getBotAuthorizationService } from '../maker-ipc/botAuthorizationService.js';
import { oauthSecureStorageAvailable } from '../plugin-oauth/identityStore.js';
import { launchFeishuLocalNodeWithUtilityProcess } from './utilityNodeLauncher.desktop.js';
import { assertManagedImageGrant } from './mediaGrantCore.js';

let singleton: FeishuLocalHostPort | null = null;
const CREDENTIAL_KEY = 'feishu_local_cli_profile_v1';

interface CredentialBinding {
  file: string;
  assertCurrent(): void;
}

interface BoundCredentialAdapter {
  read(): Promise<string | null>;
  write: NodeFeishuLocalPortOptions['credentials']['write'];
  assertCurrent(): void;
}

function assertSecureCredentialStorage(): void {
  const platform = process.platform;
  if (!oauthSecureStorageAvailable({
    platform,
    available: safeStorage.isEncryptionAvailable(),
    backend: platform === 'linux' ? safeStorage.getSelectedStorageBackend?.() : undefined,
  })) {
    throw new Error('safeStorage unavailable');
  }
}

function credentialBinding(): CredentialBinding | null {
  try {
    if (!getActiveAppSession().dataOwnerId || isAppSessionBoundaryPending()) return null;
    const scope = activeOwnerScopeKey();
    return {
      file: ownerScopedUserDataPath('feishu-local-cli', 'safe-storage', `${CREDENTIAL_KEY}.enc`),
      assertCurrent: () => {
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) {
          throw new Error('Credential owner scope changed');
        }
      },
    };
  } catch {
    return null;
  }
}

function bindCredential(): BoundCredentialAdapter | null {
  const binding = credentialBinding();
  if (!binding) return null;
  const { file, assertCurrent } = binding;
  return {
    assertCurrent,
    async read(): Promise<string | null> {
      try {
        assertCurrent();
        assertSecureCredentialStorage();
        const encoded = await fs.readFile(file, 'utf8');
        assertCurrent();
        assertSecureCredentialStorage();
        return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
      } catch {
        return null;
      }
    },
    async write(value, assertCanCommit): Promise<void> {
      const assertWritable = () => {
        assertCurrent();
        assertSecureCredentialStorage();
        assertCanCommit();
      };
      assertWritable();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      assertWritable();
      const temporary = `${file}.tmp-${randomUUID()}`;
      try {
        await fs.writeFile(temporary, safeStorage.encryptString(value).toString('base64'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        assertWritable();
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    },
  };
}

async function readCredential(): Promise<string | null> {
  return (await bindCredential()?.read()) ?? null;
}

async function writeCredential(value: string, assertCanCommit: () => void): Promise<void> {
  const bound = bindCredential();
  if (!bound) throw new Error('safeStorage unavailable');
  await bound.write(value, assertCanCommit);
}

function bindOwnerOperation(): { ownerKey: string; assertCurrent(): void } | null {
  const binding = credentialBinding();
  if (!binding) return null;
  try {
    const scope = activeOwnerScopeKey();
    return {
      ownerKey: createHash('sha256').update(scope).digest('hex'),
      assertCurrent: binding.assertCurrent,
    };
  } catch {
    return null;
  }
}

export function getFeishuLocalDesktopPort(): FeishuLocalHostPort {
  if (singleton) return singleton;
  const profileDir = app.getPath('userData');
  singleton = createNodeFeishuLocalPort({
    homeDir: app.getPath('home'),
    profileDir,
    deviceId: () => getSelfDeviceId() ?? 'desktop-local',
    credentials: { read: readCredential, write: writeCredential, bind: bindCredential },
    ownerBinding: bindOwnerOperation,
    managedBinaryPath: path.join(profileDir, 'managed-tools', 'lark-cli', 'current', process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'),
    shellNvmBin: getDesktopShellNvmBin(),
    nodeLauncher: launchFeishuLocalNodeWithUtilityProcess,
    resolveManagedImage: async (imageRef, operation) => {
      try {
        const resolved = resolveGhostAttachmentUrl(imageRef);
        if (!resolved?.absPath || !resolved.mimeType.startsWith('image/')) return null;
        await assertManagedImageGrant(resolved, operation);
        return { absPath: resolved.absPath, mimeType: resolved.mimeType };
      } catch {
        return null;
      }
    },
    requestSetup: async ({ sessionId, reauthorize }) => {
      const service = getBotAuthorizationService();
      if (!service || !sessionId) {
        return { ok: false, reasonCode: 'SETUP_UNAVAILABLE', message: 'A native setup card is unavailable for this task.' };
      }
      try {
        const result = await service.request(sessionId, {
          kind: 'host-capability',
          id: 'feishu-local-cli',
          reauthorize: reauthorize === true,
        });
        if (result.ok && result.status === 'already-connected') return { ok: true };
        return {
          ok: false,
          reasonCode: 'SETUP_REQUIRED',
          message: 'Authorization card sent. Complete it in Cindy; no device code or token is exposed in chat.',
        };
      } catch {
        return { ok: false, reasonCode: 'SETUP_UNAVAILABLE', message: 'A native setup card is unavailable for this task.' };
      }
    },
  });
  return singleton;
}
