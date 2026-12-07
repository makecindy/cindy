import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WINDOWS_UPDATER_RUNTIME_DIRECTORY } from './src/main/windowsUpdaterPrerequisites';

/**
 * Windows PE extensions that Smart App Control / WDAC verify on load.
 * Native Node addons (`.node`) are PE DLLs and are subject to the same
 * Code Integrity checks (Event 3077) as `.exe` and `.dll`.
 */
const SIGNABLE_PE_EXTENSIONS = new Set(['.exe', '.dll', '.node']);

/**
 * Top-level directories under `resources/` whose files must not be re-signed
 * after staging:
 * - `cindy-updater-runtime`: Microsoft-signed VC++ Runtime DLLs whose exact
 *   size and sha256 are verified at runtime against `manifest.json`
 *   (`validateBundledWindowsUpdaterRuntime`). Re-signing would break that
 *   digest check and replace Microsoft's signature.
 * - `remote-daemon`: Optional release bundle whose `release/` tree is sealed
 *   by a directory sha256 in `release-manifest.json` (`stageRemoteDaemonExtraResource`).
 */
const EXCLUDED_TOP_LEVEL_RESOURCE_DIRS = new Set([
  WINDOWS_UPDATER_RUNTIME_DIRECTORY.toLowerCase(),
  'remote-daemon',
]);

/**
 * Build-intermediate directories excluded defensively (parallel to macOS
 * `node-gyp` `obj.target` pruning in `forge.config.ts` and `forge-prune-runtime.ts`).
 */
const EXCLUDED_BUILD_DIR_NAMES = new Set(['obj', 'obj.target']);

function collectPeFilesInResources(dir: string, out: string[], depth: number): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const nameLower = entry.name.toLowerCase();
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth === 0 && EXCLUDED_TOP_LEVEL_RESOURCE_DIRS.has(nameLower)) continue;
      if (EXCLUDED_BUILD_DIR_NAMES.has(nameLower)) continue;
      collectPeFilesInResources(full, out, depth + 1);
    } else if (entry.isFile() && SIGNABLE_PE_EXTENSIONS.has(path.extname(nameLower))) {
      out.push(full);
    }
  }
}

/**
 * Collect all Windows PE binaries in a packaged output directory that must be
 * signed before NSIS installer creation and hotfix ZIP packaging:
 * - Main executable `<buildPath>/<executableName>.exe` (must exist)
 * - Every `.exe`, `.dll`, and `.node` recursively under `<buildPath>/resources`
 *   (covering `resources/app.asar.unpacked/**`, `resources/tools/**`,
 *   `resources/agent-net/**`, `resources/cindy-updater.exe`, etc.), minus
 *   integrity-pinned directories (`cindy-updater-runtime`, `remote-daemon`) and
 *   build intermediate directories (`obj`, `obj.target`).
 *
 * Electron's own root DLLs directly under `<buildPath>` (e.g. `d3dcompiler_47.dll`,
 * `dxil.dll`) are intentionally left untouched so Microsoft-signed DirectX/SDK
 * libraries retain their upstream signatures.
 */
export function collectPackagedWindowsPeFiles(
  buildPath: string,
  executableName: string,
): string[] {
  const mainExe = path.join(buildPath, `${executableName}.exe`);
  if (!fs.existsSync(mainExe)) {
    throw new Error(`[forge:postPackage] main Windows executable missing: ${mainExe}`);
  }

  const seen = new Set<string>();
  const targets: string[] = [];
  const addUnique = (filePath: string): void => {
    const resolved = path.resolve(filePath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(resolved);
  };

  addUnique(mainExe);

  const resourcesDir = path.join(buildPath, 'resources');
  const resourceFiles: string[] = [];
  collectPeFilesInResources(resourcesDir, resourceFiles, 0);
  resourceFiles.sort();
  for (const filePath of resourceFiles) {
    addUnique(filePath);
  }

  return targets;
}

/**
 * 用外部签名命令签单个 Windows PE 文件（.exe / .dll / .node）。命令模板来自
 * CINDY_WIN_SIGN_CMD 环境变量，其中的 `{file}` 占位符会被替换为目标文件的绝对路径
 * （发布方在自己的构建环境注入，例如接 signtool 或自建签名服务；仓库本身不绑定
 * 任何签名实现）。
 *
 * postPackage 的包内 PE 循环与 NSIS maker 的 customSign（installer + uninstaller）
 * 共用这一处，签名逻辑单点、不 fork。
 * 失败即抛（调用方 postPackage / customSign 会让整个 make 失败，避免发出漏签包）。
 */
export function signOneWindowsPeWithExternalCommand(
  filePath: string,
  commandTemplate: string,
  displayLabel?: string,
): void {
  if (!commandTemplate.includes('{file}')) {
    throw new Error('[forge:sign] CINDY_WIN_SIGN_CMD must contain a "{file}" placeholder');
  }
  const command = commandTemplate.replaceAll('{file}', `"${filePath}"`);
  console.log(`[forge:sign] signing ${displayLabel ?? path.basename(filePath)}...`);
  const r = spawnSync(command, { stdio: 'inherit', shell: true });
  if (r.error) throw new Error(`[forge:sign] sign command spawn failed: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`[forge:sign] sign command exited ${r.status} for ${filePath}`);
  }
}

export interface SignPackagedWindowsOptions {
  executableName: string;
  platform?: string;
  hostPlatform?: NodeJS.Platform;
  signCmd?: string;
  signFile?: (filePath: string, commandTemplate: string, displayLabel?: string) => void;
}

/**
 * 把 packaged 目录内的主程序与 resources 下所有第三方 PE 文件（.exe / .dll / .node，
 * 含 app.asar.unpacked 内的原生模块与动态库）用外部签名命令全部签一遍。
 *
 * 触发时机：electron-forge 的 postPackage（package 完、makers 跑前），所以
 * NSIS Setup.exe 拿到的、以及 package-desktop 从同一 packagedDir 打的热更 ZIP 拿到的，
 * 都是同一份已签名产物。
 *
 * 没有 CINDY_WIN_SIGN_CMD 时静默跳过，不影响本地 dev / 无签名环境的 packaging。
 */
export function signPackagedWindowsBinaries(
  buildPath: string,
  options: SignPackagedWindowsOptions,
): string[] {
  const hostPlatform = options.hostPlatform ?? process.platform;
  const targetPlatform = options.platform ?? hostPlatform;
  if (hostPlatform !== 'win32' || targetPlatform !== 'win32') return [];

  const signCmd = 'signCmd' in options ? options.signCmd : process.env.CINDY_WIN_SIGN_CMD;
  if (!signCmd) {
    console.log('[forge:postPackage] CINDY_WIN_SIGN_CMD not set — skipping Windows PE signing');
    return [];
  }

  const targets = collectPackagedWindowsPeFiles(buildPath, options.executableName);
  const signFile = options.signFile ?? signOneWindowsPeWithExternalCommand;
  for (const target of targets) {
    signFile(target, signCmd, path.relative(buildPath, target));
  }
  return targets;
}
