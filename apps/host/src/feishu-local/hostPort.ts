import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createNodeFeishuLocalPort, FEISHU_LOCAL_MAX_ARCHIVE_CONTENT_BYTES } from '@cindy/mcps/feishu-local';
import type {
  FeishuLocalHostPort,
  FeishuLocalSetupInput,
  NodeFeishuLocalPortOptions,
} from '@cindy/mcps/feishu-local';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostBlobStore } from '../media-store.js';
import { createGhostAttachmentResolver } from '../../../desktop/src/main/mcp-integrations/ghostAttachmentResolveCore.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  createFeishuLocalHostSetupAdapter,
  type HostConfirmations,
  type SetupResult,
} from './setupAdapter.js';
import { assertManagedImageGrant } from '../../../desktop/src/main/feishu-local/mediaGrantCore.js';

interface HostPortOptions {
  profileDir: string;
  ownerId?: string;
  deviceId?(): string;
  confirmations?: HostConfirmations;
  current?(): boolean;
  ownerScope?(): string;
  t?(key: string): string;
  createStore?: typeof createCredentialStore;
  spawnFn?: NodeFeishuLocalPortOptions['spawnFn'];
  platform?: string;
  keyringApplication?: string;
}

interface BoundCredentialAdapter {
  read(): Promise<string | null>;
  write: NodeFeishuLocalPortOptions['credentials']['write'];
  assertCurrent(): void;
}

const CREDENTIAL_KEY = 'feishu_local_cli_profile_v1';
const FEISHU_NATIVE_CODEC_OUTPUT_BYTES = 4 * FEISHU_LOCAL_MAX_ARCHIVE_CONTENT_BYTES;

function setupUnavailable(): SetupResult {
  return { ok: false, reasonCode: 'SETUP_UNAVAILABLE', message: 'A native setup card is unavailable in this host.' };
}

export function createFeishuLocalHostPort(options: HostPortOptions): FeishuLocalHostPort {
  const credentialDir = ownerScopedPath(options.profileDir, options.ownerId ?? 'local', 'feishu-local-cli');
  const createStore = options.createStore ?? createCredentialStore;
  let storePromise: ReturnType<typeof createCredentialStore> | null = null;
  const getStore = () => {
    if (!storePromise) {
      const keyringApplication = (options.keyringApplication
        ?? process.env.CINDY_HOST_KEYRING_APPLICATION)?.trim() || undefined;
      const pending = createStore({
        userDataDir: credentialDir,
        identityUserDir: options.profileDir,
        nativeOutputLimitBytes: FEISHU_NATIVE_CODEC_OUTPUT_BYTES,
        ...(keyringApplication ? { keyringApplication } : {}),
      });
      storePromise = pending;
      pending.catch(() => {
        if (storePromise === pending) storePromise = null;
      });
    }
    return storePromise;
  };
  const resolveImageUrl = createGhostAttachmentResolver(hostBlobStore, createImageCacheStore(() => options.profileDir));
  const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? options.profileDir;

  function bindCredential(): BoundCredentialAdapter | null {
    if (!options.current?.() || !options.ownerScope) return null;
    let scope: string;
    try {
      scope = options.ownerScope();
    } catch {
      return null;
    }
    const assertCurrent = () => {
      if (!options.current?.()) throw new Error('OWNER_SCOPE_CHANGED');
      try {
        if (options.ownerScope?.() !== scope) throw new Error('OWNER_SCOPE_CHANGED');
      } catch {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
    };
    return {
      assertCurrent,
      async read(): Promise<string | null> {
        assertCurrent();
        const store = await getStore();
        assertCurrent();
        return store.read(CREDENTIAL_KEY);
      },
      async write(value, assertCanCommit): Promise<void> {
        assertCurrent();
        const store = await getStore();
        assertCurrent();
        assertCanCommit();
        store.write(CREDENTIAL_KEY, value);
        assertCurrent();
      },
    };
  }

  function bindOwnerOperation(): { ownerKey: string; assertCurrent(): void } | null {
    if (!options.current?.() || !options.ownerScope) return null;
    try {
      const scope = options.ownerScope();
      return {
        ownerKey: createHash('sha256').update(scope).digest('hex'),
        assertCurrent: () => {
          if (!options.current?.()) throw new Error('OWNER_SCOPE_CHANGED');
          if (options.ownerScope?.() !== scope) throw new Error('OWNER_SCOPE_CHANGED');
        },
      };
    } catch {
      return null;
    }
  }

  const credentials: NodeFeishuLocalPortOptions['credentials'] = {
    async read(): Promise<string | null> {
      return (await bindCredential()?.read()) ?? null;
    },
    async write(value, assertCanCommit): Promise<void> {
      const bound = bindCredential();
      if (!bound) throw new Error('OWNER_SCOPE_CHANGED');
      await bound.write(value, assertCanCommit);
    },
    bind: bindCredential,
  };

  let setupAdapter: ((input: FeishuLocalSetupInput) => Promise<SetupResult>) | undefined;
  const port = createNodeFeishuLocalPort({
    ...(options.platform ? { platform: options.platform } : {}),
    homeDir,
    profileDir: options.profileDir,
    deviceId: () => options.deviceId?.() ?? 'node-host',
    credentials,
    ownerBinding: bindOwnerOperation,
    managedBinaryPath: path.join(options.profileDir, 'managed-tools', 'lark-cli', 'current', process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'),
    ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    nodeLauncher: (entrypoint, argv, env, cwd) => (options.spawnFn ?? spawn)(process.execPath, [entrypoint, ...argv], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    }) as unknown as ReturnType<NonNullable<NodeFeishuLocalPortOptions['nodeLauncher']>>,
    resolveManagedImage: async (imageRef, operation) => {
      try {
        const resolved = resolveImageUrl(imageRef);
        if (!resolved?.absPath || !resolved.mimeType.startsWith('image/')) return null;
        await assertManagedImageGrant(resolved, operation);
        return { absPath: resolved.absPath, mimeType: resolved.mimeType };
      } catch {
        return null;
      }
    },
    requestSetup: async (input) => {
      if (!setupAdapter) return setupUnavailable();
      return setupAdapter(input);
    },
  });
  if (options.confirmations && options.current && options.ownerScope) {
    setupAdapter = createFeishuLocalHostSetupAdapter({
      port,
      confirmations: options.confirmations,
      current: options.current,
      ownerScope: options.ownerScope,
      t: options.t ?? (key => key),
    });
  }
  return port;
}
