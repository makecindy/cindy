/**
 * 测试价值
 * - 生产入口与可观察结果：调用 readGithubTokenDetailed，验证 PR 状态与 GitHub 读取链路与插件网络/连接检测一致，统一按 本地 gh CLI → Cindy GitHub App → 备用插件 PAT 顺序解析并标记非敏感 source，且切账号时拒绝跨账号凭证泄漏。
 * - Bug／规则依据：本机残留过期备用 github_pat 时，旧插件优先顺序导致 PR 状态全量 403 而插件和连接检测仍走 gh CLI 正常；统一后普通用户仅登录 GitHub App 同样自动回落可用。
 * - 现有覆盖缺口：此前单测锁定的是与 networkSlot 相反的 PAT 优先顺序，且未覆盖 GitHub App 优先于备用 PAT 与非敏感 source 标注。
 * - 最小失败输入：同时存在本地 gh token 与旧备用 github_pat 时，必须返回 gh token；无 gh 且同时存在 GitHub App 与旧备用 PAT 时，必须返回 GitHub App token。
 * - tier：unit（纯内存 mock，无外部进程）。
 */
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
