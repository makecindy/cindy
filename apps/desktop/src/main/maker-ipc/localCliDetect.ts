/**
 * localCliDetect(main)—— 本机 agent CLI 扫描的 Desktop 依赖装配；扫描主体在 localCliDetectCore。
 *
 * 纯函数 + 注入 fs 依赖(规则 14:handler body 可脱 Electron 单测)。
 * 只做存在性 stat(目录用 isDirectory、文件用 isFile,防同名文件顶替误报——
 * 见 memory: 存在性探测用 stat 而非 access),**绝不读取凭证内容**(规则 23)。
 * 任一条目探测失败按「未安装」处理(fail-quiet:检测建议是增强,不是功能依赖)。
 */

import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';

import { codexHomeDir } from '../../shared/codexHome.js';
import { hasClaudeNativeLoginReadOnly } from '../maker-host/claude-native-auth.js';
import { getCodexHome } from '../maker-host/codex-home-path.js';
import { isLocalCliCredentialSharedWithCindy } from '../maker-host/localCliCredentialShare.js';
import type { LocalCliScanDeps } from './localCliDetectCore.js';

export { scanLocalCliAuth } from './localCliDetectCore.js';
export type { LocalCliScanDeps } from './localCliDetectCore.js';

/** 生产 deps:真实 home + fs.stat(异常一律 false)+ Claude 跨平台登录探测。 */
export function createLocalCliScanDeps(): LocalCliScanDeps {
  const home = homedir();
  const cliCodexHome = codexHomeDir(process.env, home);
  return {
    homeDir: home,
    codexHomeDir: cliCodexHome,
    isDirectory: async (path) => {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    },
    isFile: async (path) => {
      try {
        return (await stat(path)).isFile();
      } catch {
        return false;
      }
    },
    hasClaudeLogin: () => {
      try {
        return hasClaudeNativeLoginReadOnly();
      } catch {
        return false;
      }
    },
    // 判据与 Host 共用（localCliCredentialShare）：纯读，比对的是本次扫描到的 CLI 主目录。
    isCredentialSharedWithCindy: (cli) => {
      try {
        return isLocalCliCredentialSharedWithCindy(cli, { cindyCodexHome: getCodexHome(), cliCodexHome });
      } catch {
        return false;
      }
    },
  };
}
