import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeFeishuLocalPortOptions } from '@cindy/mcps/feishu-local';

const mocks = vi.hoisted(() => ({
  root: '',
  desktopNodeLauncher: vi.fn(),
  session: { mode: 'local', dataOwnerId: 'owner-a', generation: 1 } as {
    mode: 'signed-out' | 'local' | 'cloud';
    dataOwnerId: string | null;
    generation: number;
  },
  boundaryPending: false,
  storageBackend: vi.fn<() => string | undefined>(),
  portOptions: null as null | Pick<NodeFeishuLocalPortOptions, 'credentials' | 'nodeLauncher'>,
}));

mocks.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-feishu-local-credentials-'));

vi.mock('electron', () => ({
  app: { getPath: (kind: string) => kind === 'home' ? path.join(mocks.root, 'home') : mocks.root },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: mocks.storageBackend,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`, 'utf8'),
    decryptString: (value: Buffer) => {
      const raw = value.toString('utf8');
      if (raw === 'corrupt') throw new Error('cannot decrypt');
      return raw.replace(/^encrypted:/, '');
    },
  },
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ ...mocks.session }),
  activeOwnerScopeKey: () => `${mocks.session.dataOwnerId ?? 'none'}:${mocks.session.generation}`,
  isAppSessionBoundaryPending: () => mocks.boundaryPending,
  ownerScopedUserDataPath: (...parts: string[]) => {
    const owner = mocks.session.dataOwnerId;
    return owner
      ? path.join(mocks.root, 'owners', `key-${owner}`, ...parts)
      : path.join(mocks.root, 'no-owner', ...parts);
  },
}));

vi.mock('@cindy/mcps/feishu-local', () => ({
  createNodeFeishuLocalPort: (options: typeof mocks.portOptions) => {
    mocks.portOptions = options;
    return {} as never;
  },
}));

vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'device-fixture' }));
vi.mock('../../mcp-integrations/ghostAttachmentResolve.js', () => ({ resolveGhostAttachmentUrl: () => null }));
vi.mock('../mediaGrantCore.js', () => ({ assertManagedImageGrant: async () => {} }));
vi.mock('../../maker-ipc/botAuthorizationService.js', () => ({ getBotAuthorizationService: () => null }));
vi.mock('../utilityNodeLauncher.desktop.js', () => ({
  launchFeishuLocalNodeWithUtilityProcess: mocks.desktopNodeLauncher,
}));

import { getFeishuLocalDesktopPort } from '../desktopPort.js';

function credentialFile(owner: string): string {
  return path.join(mocks.root, 'owners', `key-${owner}`, 'feishu-local-cli', 'safe-storage', 'feishu_local_cli_profile_v1.enc');
}

const allowCommit = () => {};

beforeEach(() => {
  mocks.session = { mode: 'local', dataOwnerId: 'owner-a', generation: 1 };
  mocks.boundaryPending = false;
  mocks.storageBackend.mockReset().mockReturnValue('gnome_libsecret');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  fs.rmSync(mocks.root, { recursive: true, force: true });
});

describe('Feishu local CLI Desktop credentials', () => {
  it('injects the Desktop utilityProcess Node launcher for resolved Windows shims', () => {
    getFeishuLocalDesktopPort();
    expect(mocks.portOptions!.nodeLauncher).toBe(mocks.desktopNodeLauncher);
  });

  it.each(['basic_text', 'unknown', undefined])('rejects credential access on Linux backend %s', async (backend) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    const ownerId = `owner-storage-${backend ?? 'missing'}`;
    mocks.session.dataOwnerId = ownerId;
    getFeishuLocalDesktopPort();
    const credentials = mocks.portOptions!.credentials;
    const bound = credentials.bind!()!;
    await bound.write('fixture-preserved', allowCommit);
    const file = credentialFile(ownerId);
    const ciphertext = fs.readFileSync(file);

    mocks.storageBackend.mockReturnValue(backend);
    await expect(bound.read()).resolves.toBeNull();
    await expect(credentials.read()).resolves.toBeNull();
    await expect(bound.write('fixture-bound', allowCommit)).rejects.toThrow('safeStorage unavailable');
    await expect(credentials.write('fixture-unbound', allowCommit)).rejects.toThrow('safeStorage unavailable');
    expect(fs.readFileSync(file)).toEqual(ciphertext);
  });

  it('rechecks the Linux backend after asynchronous work and before using credentials', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    const ownerId = 'owner-storage-changed';
    mocks.session.dataOwnerId = ownerId;
    getFeishuLocalDesktopPort();
    const credentials = mocks.portOptions!.credentials;
    const file = credentialFile(ownerId);

    mocks.storageBackend.mockReturnValueOnce('gnome_libsecret').mockReturnValue('basic_text');
    await expect(credentials.write('fixture-rejected', allowCommit)).rejects.toThrow('safeStorage unavailable');
    expect(fs.existsSync(file)).toBe(false);

    mocks.storageBackend.mockReturnValue('gnome_libsecret');
    await credentials.write('fixture-stored', allowCommit);
    await expect(credentials.read()).resolves.toBe('fixture-stored');
    mocks.storageBackend.mockReturnValueOnce('gnome_libsecret').mockReturnValue('basic_text');
    await expect(credentials.read()).resolves.toBeNull();
  });

  it('preserves the saved login when setup is cancelled after writing the temporary ciphertext', async () => {
    const ownerId = 'owner-setup-cancelled';
    mocks.session.dataOwnerId = ownerId;
    getFeishuLocalDesktopPort();
    const bound = mocks.portOptions!.credentials.bind!()!;
    await bound.write('fixture-preserved', allowCommit);
    const file = credentialFile(ownerId);
    const saved = fs.readFileSync(file);
    const cancellation = new AbortController();
    const writeFile = fs.promises.writeFile;
    const writing = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      cancellation.abort();
    });
    try {
      await expect(bound.write('fixture-discarded', () => cancellation.signal.throwIfAborted()))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(fs.readFileSync(file)).toEqual(saved);
      expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    } finally {
      writing.mockRestore();
    }
  });

  it('binds ciphertext to the committed owner and drops stale queued writes', async () => {
    getFeishuLocalDesktopPort();
    const credentials = mocks.portOptions!.credentials;
    const boundA = credentials.bind!();
    expect(boundA).not.toBeNull();
    await boundA!.write('fixture-archive-A', allowCommit);

    const fileA = credentialFile('owner-a');
    expect(fs.existsSync(fileA)).toBe(true);
    expect(fs.existsSync(path.join(mocks.root, 'feishu-local-cli', 'safe-storage', 'feishu_local_cli_profile_v1.enc'))).toBe(false);
    expect(fs.readFileSync(fileA, 'utf8')).not.toContain('fixture-archive-A');
    expect(await credentials.read()).toBe('fixture-archive-A');

    mocks.session = { mode: 'local', dataOwnerId: 'owner-b', generation: 2 };
    const fileB = credentialFile('owner-b');
    expect(await credentials.read()).toBeNull();
    expect(fs.existsSync(fileB)).toBe(false);
    await expect(boundA!.write('fixture-stale-A', allowCommit)).rejects.toThrow();
    expect(fs.existsSync(fileB)).toBe(false);

    mocks.session = { mode: 'local', dataOwnerId: 'owner-a', generation: 3 };
    expect(await credentials.read()).toBe('fixture-archive-A');
    await expect(boundA!.write('fixture-stale-A', allowCommit)).rejects.toThrow();
    expect(await credentials.read()).toBe('fixture-archive-A');

    mocks.boundaryPending = true;
    expect(credentials.bind!()).toBeNull();
    expect(await credentials.read()).toBeNull();
    await expect(credentials.write('fixture-boundary', allowCommit)).rejects.toThrow();
    mocks.session = { mode: 'signed-out', dataOwnerId: null, generation: 4 };
    mocks.boundaryPending = false;
    expect(credentials.bind!()).toBeNull();
    expect(fs.existsSync(path.join(mocks.root, 'no-owner', 'feishu-local-cli', 'safe-storage', 'feishu_local_cli_profile_v1.enc'))).toBe(false);
  });
});
