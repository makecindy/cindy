/**
 * localCliDetectCore—— 本机 agent CLI 安装 / 登录态扫描的零 Electron 主体，Desktop 与 Host 共用。
 *
 * 纯函数 + 注入 fs 依赖(规则 14:handler body 可脱 Electron 单测)。
 * 只做存在性 stat(目录用 isDirectory、文件用 isFile,防同名文件顶替误报——
 * 见 memory: 存在性探测用 stat 而非 access),**绝不读取凭证内容**(规则 23)。
 * 任一条目探测失败按「未安装」处理(fail-quiet:检测建议是增强,不是功能依赖)。
 */

import { join } from 'node:path';

import {
  LOCAL_CLI_DETECT_MAP,
  type LocalCliDetection,
  type LocalCliId,
} from '../../shared/localCliDetect.js';

export interface LocalCliScanDeps {
  homeDir: string;
  /**
   * Codex CLI 主目录(`CODEX_HOME` 绝对路径,未设置时是 `~/.codex`)。codex 的配置
   * 目录与登录态文件都在这里,不一定是 home 下的 `.codex`(#8258)。
   */
  codexHomeDir: string;
  /** 路径存在且是目录。 */
  isDirectory(path: string): Promise<boolean>;
  /** 路径存在且是普通文件。 */
  isFile(path: string): Promise<boolean>;
  /**
   * Claude Code 是否已登录 claude.ai(内置 CLI 的 `auth status` 结果,Cindy 不读凭证)。
   * 生产 = hasClaudeNativeLogin();只返 boolean,不暴露凭证内容(规则 23)。
   */
  hasClaudeLogin(): boolean;
  /**
   * Cindy 用的凭证是否确实就是这份本机凭证(填 `LocalCliDetection.sharedWithCindy`)。
   * 只在该 CLI 已登录时被调用;判据按 CLI 分派,见 createLocalCliScanDeps。
   */
  isCredentialSharedWithCindy(cli: LocalCliId): boolean;
}

/**
 * 按映射表扫描全部条目。登录态探测分派:
 *   - `claude-oauth`:走跨平台 hasClaudeLogin()(覆盖 macOS Keychain 登录、且可能无
 *     ~/.claude 目录的用户);已登录必然算已安装(installed = 目录存在 || 已登录)。
 *   - `file`:目录存在时再 stat 凭证文件(installed=false 时 loggedIn 恒 false)。
 */
export async function scanLocalCliAuth(deps: LocalCliScanDeps): Promise<LocalCliDetection[]> {
  const results: LocalCliDetection[] = [];
  for (const entry of LOCAL_CLI_DETECT_MAP) {
    // codex 的基准目录是它自己的主目录(CODEX_HOME),不是 home 下的 `.codex`。
    const base = entry.homeBase === 'codex-home' ? deps.codexHomeDir : deps.homeDir;
    const configDir = join(base, ...entry.configDirSegments);
    const dirExists = await deps.isDirectory(configDir);
    let installed = dirExists;
    let loggedIn = false;
    if (entry.credentialProbe === 'claude-oauth') {
      loggedIn = deps.hasClaudeLogin();
      // Keychain 登录的 Mac 用户可能连 ~/.claude 目录都没有——登录了就算已安装。
      installed = dirExists || loggedIn;
    } else if (dirExists && entry.credentialFileSegments) {
      loggedIn = await deps.isFile(join(base, ...entry.credentialFileSegments));
    }
    // 未登录时不必探测共用性(也无从谈起);已登录才问「Cindy 用的是不是这一份」。
    const sharedWithCindy = loggedIn ? deps.isCredentialSharedWithCindy(entry.cli) : false;
    results.push({
      cli: entry.cli,
      providerId: entry.providerId,
      installed,
      loggedIn,
      sharedWithCindy,
    });
  }
  return results;
}
