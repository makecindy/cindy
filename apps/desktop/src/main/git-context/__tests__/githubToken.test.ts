import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  owner: 'owner-a',
  readGhostSecret: vi.fn(),
  readGithubAppToken: vi.fn<() => Promise<string | null>>(),
  readGhDetailed: vi.fn(),
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => mocks.owner,
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  readGhostSecret: mocks.readGhostSecret,
}));
vi.mock('../githubAppAuthorization.desktop.js', () => ({
  readGithubAppToken: mocks.readGithubAppToken,
}));
vi.mock('../ghCliTokenSource.js', () => ({
  getSharedGhCliTokenSource: () => ({
    readTokenDetailed: mocks.readGhDetailed,
  }),
}));

import { readGithubTokenDetailed } from '../githubToken.desktop.js';

describe('readGithubTokenDetailed (unified gh-cli -> GitHub App -> backup PAT precedence)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.owner = 'owner-a';
    mocks.readGhostSecret.mockReturnValue(null);
    mocks.readGithubAppToken.mockResolvedValue(null);
    mocks.readGhDetailed.mockResolvedValue({ ok: false, reason: 'gh-not-logged-in' });
  });

  it('prefers local gh CLI over GitHub App and backup plugin PAT', async () => {
    mocks.readGhostSecret.mockImplementation((id: string, key: string) =>
      id === '_root__cindy-github' && key === 'github_pat' ? 'ghp_stale_backup_pat' : null,
    );
    mocks.readGithubAppToken.mockResolvedValue('ghu_app_token');
    mocks.readGhDetailed.mockResolvedValue({ ok: true, token: 'gho_cli_token' });

    await expect(readGithubTokenDetailed()).resolves.toEqual({
      ok: true,
      token: 'gho_cli_token',
      source: 'gh-cli',
    });
    expect(mocks.readGithubAppToken).not.toHaveBeenCalled();
    expect(mocks.readGhostSecret).not.toHaveBeenCalled();
  });

  it('falls back to Cindy GitHub App over backup plugin PAT when local gh CLI is unavailable', async () => {
    mocks.readGhostSecret.mockImplementation((id: string, key: string) =>
      id === 'cindy-github' && key === 'github_pat' ? 'ghp_stale_backup_pat' : null,
    );
    mocks.readGithubAppToken.mockResolvedValue('ghu_app_token');

    await expect(readGithubTokenDetailed()).resolves.toEqual({
      ok: true,
      token: 'ghu_app_token',
      source: 'github-app',
    });
    expect(mocks.readGhostSecret).not.toHaveBeenCalled();
  });

  it('falls back to backup plugin PAT when neither local gh CLI nor GitHub App is available', async () => {
    mocks.readGhostSecret.mockImplementation((id: string, key: string) =>
      id === '_root__cindy-github' && key === 'github_pat' ? 'ghp_backup_pat' : null,
    );

    await expect(readGithubTokenDetailed()).resolves.toEqual({
      ok: true,
      token: 'ghp_backup_pat',
      source: 'plugin-pat',
    });
  });

  it('falls back to backup plugin PAT when GitHub App refresh transiently rejects', async () => {
    mocks.readGithubAppToken.mockRejectedValue(new Error('network timeout'));
    mocks.readGhostSecret.mockImplementation((id: string, key: string) =>
      id === 'cindy-github' && key === 'github_pat' ? 'ghp_backup_pat' : null,
    );

    await expect(readGithubTokenDetailed()).resolves.toEqual({
      ok: true,
      token: 'ghp_backup_pat',
      source: 'plugin-pat',
    });
  });

  it('preserves local gh unavailability reason when no fallback credential exists', async () => {
    mocks.readGhDetailed.mockResolvedValue({ ok: false, reason: 'gh-missing' });

    await expect(readGithubTokenDetailed()).resolves.toEqual({
      ok: false,
      reason: 'gh-missing',
    });
  });

  it('returns unauthenticated when account scope switches during async token lookup', async () => {
    mocks.readGithubAppToken.mockImplementation(async () => {
      mocks.owner = 'owner-b';
      return 'ghu_stale_owner';
    });

    await expect(readGithubTokenDetailed()).resolves.toEqual({
      ok: false,
      reason: 'gh-not-logged-in',
    });
  });
});
