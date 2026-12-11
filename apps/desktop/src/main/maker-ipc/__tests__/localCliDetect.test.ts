import { describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { scanLocalCliAuth, type LocalCliScanDeps } from '../localCliDetect.js';

const HOME = join('/tmp', 'cli-detect-home');

function depsWith(
  dirs: string[],
  files: string[],
  claudeLogin = false,
  shared: (cli: string) => boolean = () => true,
  codexHome = join(HOME, '.codex'),
): LocalCliScanDeps {
  const dirSet = new Set(dirs.map((d) => join(HOME, d)));
  const fileSet = new Set(files.map((f) => join(HOME, f)));
  return {
    homeDir: HOME,
    codexHomeDir: codexHome,
    isDirectory: async (p) => dirSet.has(p),
    isFile: async (p) => fileSet.has(p),
    hasClaudeLogin: () => claudeLogin,
    isCredentialSharedWithCindy: (cli) => shared(cli),
  };
}

describe('scanLocalCliAuth', () => {
  it('都未安装未登录 → installed/loggedIn 全 false', async () => {
    const r = await scanLocalCliAuth(depsWith([], [], false));
    expect(r).toHaveLength(2);
    expect(r.every((d) => !d.installed && !d.loggedIn)).toBe(true);
  });

  it('claude 已登录(有目录)/ codex 仅安装未登录', async () => {
    const r = await scanLocalCliAuth(depsWith(['.claude', '.codex'], [], true));
    const claude = r.find((d) => d.cli === 'claude-cli');
    const codex = r.find((d) => d.cli === 'codex-cli');
    expect(claude).toMatchObject({ providerId: 'anthropic', installed: true, loggedIn: true });
    expect(codex).toMatchObject({ providerId: 'openai', installed: true, loggedIn: false });
  });

  it('claude 走 Keychain 登录但无 ~/.claude 目录 → 仍判已安装已登录(macOS 场景)', async () => {
    const r = await scanLocalCliAuth(depsWith([], [], true));
    const claude = r.find((d) => d.cli === 'claude-cli');
    expect(claude).toMatchObject({ installed: true, loggedIn: true });
  });

  it('claude 未登录(hasClaudeLogin=false)→ 即使有 ~/.claude 目录也 loggedIn=false', async () => {
    const r = await scanLocalCliAuth(depsWith(['.claude'], [], false));
    const claude = r.find((d) => d.cli === 'claude-cli');
    expect(claude).toMatchObject({ installed: true, loggedIn: false });
  });

  it('codex 未安装时不探测凭证文件(同名文件顶替不误报)', async () => {
    const r = await scanLocalCliAuth(depsWith([], [join('.codex', 'auth.json')], false));
    const codex = r.find((d) => d.cli === 'codex-cli');
    expect(codex).toMatchObject({ installed: false, loggedIn: false });
  });

  it('codex 已安装已登录', async () => {
    const r = await scanLocalCliAuth(depsWith(['.codex'], [join('.codex', 'auth.json')], false));
    const codex = r.find((d) => d.cli === 'codex-cli');
    expect(codex).toMatchObject({ installed: true, loggedIn: true });
  });

  it('codex 的探测跟随 CODEX_HOME 指定的主目录', async () => {
    const custom = join('/tmp', 'cli-detect-codex-home');
    const deps: LocalCliScanDeps = {
      homeDir: HOME,
      codexHomeDir: custom,
      isDirectory: async (p) => p === custom,
      isFile: async (p) => p === join(custom, 'auth.json'),
      hasClaudeLogin: () => false,
      isCredentialSharedWithCindy: () => true,
    };
    const codex = (await scanLocalCliAuth(deps)).find((d) => d.cli === 'codex-cli');
    expect(codex).toMatchObject({ installed: true, loggedIn: true });
  });

  it('文件探测抛错向上传播(生产 deps 在 stat 层吞错,handler 再降级空数组)', async () => {
    const deps: LocalCliScanDeps = {
      homeDir: HOME,
      codexHomeDir: join(HOME, '.codex'),
      isDirectory: async () => true,
      isFile: async () => {
        throw new Error('EACCES');
      },
      hasClaudeLogin: () => false,
      isCredentialSharedWithCindy: () => true,
    };
    await expect(scanLocalCliAuth(deps)).rejects.toThrow('EACCES');
  });

  it('未登录时不探测共用性,sharedWithCindy 恒 false', async () => {
    let asked = 0;
    const r = await scanLocalCliAuth(
      depsWith([], [], false, () => {
        asked += 1;
        return true;
      }),
    );
    expect(r.every((d) => d.sharedWithCindy === false)).toBe(true);
    expect(asked).toBe(0);
  });

  it('已登录但 Cindy 用的是另一份凭证 → sharedWithCindy=false', async () => {
    const r = await scanLocalCliAuth(
      depsWith(['.codex'], [join('.codex', 'auth.json')], false, (cli) => cli !== 'codex-cli'),
    );
    const codex = r.find((d) => d.cli === 'codex-cli');
    expect(codex).toMatchObject({ installed: true, loggedIn: true, sharedWithCindy: false });
  });

  it('deps 判定为「自己在 Cindy 里授权过」时不算继承', async () => {
    const r = await scanLocalCliAuth(depsWith(['.claude'], [], true, () => false));
    expect(r.find((d) => d.cli === 'claude-cli')).toMatchObject({
      loggedIn: true,
      sharedWithCindy: false,
    });
  });

  it('已登录且确为同一份凭证 → sharedWithCindy=true', async () => {
    const r = await scanLocalCliAuth(
      depsWith(['.codex'], [join('.codex', 'auth.json')], true, () => true),
    );
    expect(r.find((d) => d.cli === 'codex-cli')).toMatchObject({ sharedWithCindy: true });
    expect(r.find((d) => d.cli === 'claude-cli')).toMatchObject({ sharedWithCindy: true });
  });
});
