import { canLinkFile } from './codexAuthTestFs.js';
import { configureOwnerContext } from '../../ownerContext.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const dirs: string[] = [];
const h = vi.hoisted(() => ({ userDataDir: '', dataOwnerId: null as string | null }));

vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => h.userDataDir, userDataPath: (...parts: string[]) => path.join(h.userDataDir, ...parts) }));
configureOwnerContext({
  read: () => ({ dataOwnerId: h.dataOwnerId, generation: 1, boundaryPending: false }),
  fallbackBaseDir: () => h.userDataDir,
});

vi.mock('electron', () => ({
  app: {
    getPath: () => h.userDataDir,
    getAppPath: () => h.userDataDir,
    isPackaged: true,
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('../managed-skills.js', () => ({
  listCindyManagedSkills: async () => [],
  cindyManagedSkillRoots: async () => [],
}));

vi.mock('@cindy/maker-core', () => ({}));

vi.mock('../../authBoundaryQuarantine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../authBoundaryQuarantine.js')>();
  return {
    ...actual,
    isGhostSkillProjectionBoundaryStableForOwner: (ownerId: string | null) =>
      ownerId === h.dataOwnerId,
  };
});

vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    getActiveAppSession: () => ({
      mode: h.dataOwnerId ? ('local' as const) : ('signed-out' as const),
      dataOwnerId: h.dataOwnerId,
      generation: 1,
    }),
    isAppSessionBoundaryPending: () => false,
  };
});

import { DesktopCodexAuthAdapter } from '../auth-adapters.js';

function fixture(): {
  codexHome: string;
  systemAuth: string;
  localAuth: string;
  bindingFile: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-binding-claim-'));
  dirs.push(root);
  h.userDataDir = path.join(root, 'user-data');
  fs.mkdirSync(h.userDataDir, { recursive: true });
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const systemAuth = path.join(home, '.codex', 'auth.json');
  fs.writeFileSync(
    systemAuth,
    JSON.stringify({
      account: { email: 'dev@example.test' },
      tokens: { access_token: 'system-token', account_id: 'acct-1' },
    }),
  );
  const codexHome = path.join(h.userDataDir, 'codex-home');
  return {
    codexHome,
    systemAuth,
    localAuth: path.join(codexHome, 'auth.json'),
    bindingFile: path.join(h.userDataDir, 'native-provider-auth.json'),
  };
}

function readBindingFile(bindingFile: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(bindingFile, 'utf8')) as Record<string, unknown>;
}

function writeStableProjectionOwner(ownerId: string | null): void {
  const markerDir = h.userDataDir;
  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(
    path.join(markerDir, 'ghost-skill-projection-boundary.json'),
    JSON.stringify({
      version: 1,
      phase: 'stable',
      ownerId,
      transitionId: 'test-transition',
      updatedAt: Date.now(),
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  h.dataOwnerId = null;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('codex OAuth binding auto-claim on reconcile', () => {
  it('binds the detected system CLI credential only after establishing a shared file link', async () => {
    const { bindingFile, systemAuth, localAuth } = fixture();
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');
    const adapter = new DesktopCodexAuthAdapter();

    if (!canLinkFile) {
      const bytes = fs.readFileSync(systemAuth);
      await expect(adapter.getState()).resolves.toMatchObject({ authenticated: false });
      await expect(adapter.getAccessToken()).resolves.toBeNull();
      expect(fs.existsSync(localAuth)).toBe(false);
      expect(fs.existsSync(bindingFile)).toBe(false);
      expect(fs.readFileSync(systemAuth)).toEqual(bytes);
      expect(fs.statSync(systemAuth).nlink).toBe(1);
      return;
    }

    await expect(adapter.getState()).resolves.toMatchObject({
      authenticated: true,
      authSource: 'oauth',
      identity: 'dev@example.test',
    });
    expect(readBindingFile(bindingFile)).toMatchObject({ openai: 'owner-a' });
    expect(readBindingFile(bindingFile)).toMatchObject({
      sources: { openai: 'native-harness-inherited' },
    });
    await expect(adapter.getAccessToken()).resolves.toBe('system-token');
  });

  it.skipIf(!canLinkFile)('repairs a claim that the one-shot migration consumed before the reconcile hardlink existed', async () => {
    const { bindingFile } = fixture();
    fs.writeFileSync(bindingFile, JSON.stringify({ legacyClaimOwner: 'owner-a' }));
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.getState()).resolves.toMatchObject({
      authenticated: true,
      authSource: 'oauth',
    });
    expect(readBindingFile(bindingFile)).toMatchObject({
      openai: 'owner-a',
      legacyClaimOwner: 'owner-a',
    });
  });

  it.skipIf(!canLinkFile)('keeps another owner fail-closed and stops reporting the unbound OAuth as connected', async () => {
    const { bindingFile } = fixture();
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ openai: 'owner-a', legacyClaimOwner: 'owner-a' }),
    );
    h.dataOwnerId = 'owner-b';
    writeStableProjectionOwner('owner-b');
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.getState()).resolves.toEqual({
      authenticated: false,
      errorReason: 'oauth_not_bound',
    });
    await expect(adapter.getAccessToken()).resolves.toBeNull();
    expect(readBindingFile(bindingFile)).toMatchObject({ openai: 'owner-a' });
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toEqual({
      authenticated: false,
      errorReason: 'oauth_not_bound',
    });
  });

  it('does not claim while a durable user disconnect suppresses the local credential', async () => {
    const { codexHome, systemAuth, localAuth, bindingFile } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.copyFileSync(systemAuth, localAuth);
    const { CODEX_USER_DISCONNECT_REASON, writeInvalidatedSystemCodexAuthMarker } =
      await import('../codex-auth-invalidation.js');
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.getState()).resolves.toMatchObject({ authenticated: false });
    expect(fs.existsSync(bindingFile)).toBe(false);
  });

  it.skipIf(!canLinkFile)('drops the claim when the app session switches owners during an in-flight reconcile', async () => {
    const { bindingFile } = fixture();
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');
    const adapter = new DesktopCodexAuthAdapter();

    const statePromise = adapter.getState();
    h.dataOwnerId = 'owner-b';
    await expect(statePromise).resolves.toEqual({
      authenticated: false,
      errorReason: 'oauth_not_bound',
    });
    expect(fs.existsSync(bindingFile)).toBe(false);
  });

  it.skipIf(!canLinkFile)('runs the model-discovery follow-up exactly once when the claim succeeds', async () => {
    const { bindingFile } = fixture();
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');
    const adapter = new DesktopCodexAuthAdapter();
    const claimed = vi.fn();
    adapter.setOnOAuthBindingClaimed(claimed);

    await expect(adapter.getState()).resolves.toMatchObject({ authenticated: true });
    expect(readBindingFile(bindingFile)).toMatchObject({ openai: 'owner-a' });
    expect(claimed).toHaveBeenCalledOnce();

    await adapter.getState();
    expect(claimed).toHaveBeenCalledOnce();
  });

  it('does not run the follow-up when there was nothing to claim', async () => {
    const { bindingFile } = fixture();
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ openai: 'owner-a', legacyClaimOwner: 'owner-a' }),
    );
    h.dataOwnerId = 'owner-b';
    writeStableProjectionOwner('owner-b');
    const adapter = new DesktopCodexAuthAdapter();
    const claimed = vi.fn();
    adapter.setOnOAuthBindingClaimed(claimed);

    await expect(adapter.getState()).resolves.toMatchObject({ authenticated: false });
    expect(claimed).not.toHaveBeenCalled();
  });

  it.skipIf(!canLinkFile)('keeps the claim successful when the follow-up throws or rejects', async () => {
    const { bindingFile } = fixture();
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');

    const throwing = new DesktopCodexAuthAdapter();
    throwing.setOnOAuthBindingClaimed(() => {
      throw new Error('backfill exploded');
    });
    await expect(throwing.getState()).resolves.toMatchObject({ authenticated: true });
    expect(readBindingFile(bindingFile)).toMatchObject({ openai: 'owner-a' });

    fs.rmSync(bindingFile, { force: true });
    const rejecting = new DesktopCodexAuthAdapter();
    rejecting.setOnOAuthBindingClaimed(async () => {
      throw new Error('backfill rejected');
    });
    await expect(rejecting.getState()).resolves.toMatchObject({ authenticated: true });
    expect(readBindingFile(bindingFile)).toMatchObject({ openai: 'owner-a' });
  });

  it.skipIf(!canLinkFile)('keeps pre-session behavior without writing any binding when no owner is committed', async () => {
    const { bindingFile } = fixture();
    writeStableProjectionOwner(null);
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.getState()).resolves.toMatchObject({
      authenticated: true,
      authSource: 'oauth',
    });
    expect(fs.existsSync(bindingFile)).toBe(false);
  });
});

describe('codex shared auth link unavailable 的报错归因', () => {
  it('连不上已登录的系统凭证时报可执行的原因,而不是通用未登录', async () => {
    const { systemAuth, localAuth } = fixture();
    h.dataOwnerId = 'owner-a';
    writeStableProjectionOwner('owner-a');
    vi.spyOn(fs.promises, 'symlink').mockRejectedValue(
      Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
    );
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.getState()).resolves.toEqual({
      authenticated: false,
      errorReason: 'codex_shared_auth_link_unavailable',
    });
    expect(fs.existsSync(systemAuth)).toBe(true);
    expect(fs.existsSync(localAuth)).toBe(false);
  });
});
