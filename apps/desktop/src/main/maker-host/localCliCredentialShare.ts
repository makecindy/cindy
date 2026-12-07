/**
 * `LocalCliDetection.sharedWithCindy`: is the credential Cindy uses for a provider the local
 * CLI's own login? One judgment for the Desktop and the Host scan (zero Electron).
 *
 * A pure read. The scan is display-only and may run while another process owns the profile,
 * so the binding is read without repair or lock (`repair: false`), the Codex
 * invalidation marker only by its presence, and credential files are only stat'ed, never read.
 * Anything that cannot be proven is false: "could not confirm" must never be shown as "already
 * using your local login".
 */
import fs from 'node:fs';
import path from 'node:path';

import type { LocalCliId } from '../../shared/localCliDetect.js';
import { inspectCodexAuthInvalidationMarkerPresence } from './codex-auth-invalidation.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSelfAuthorized } from './nativeProviderAuthBinding.js';

export function haveSameStableFileIdentity(
  left: { dev: bigint; ino: bigint },
  right: { dev: bigint; ino: bigint },
): boolean {
  // Windows file IDs are 64-bit. Number-valued Stats can round distinct IDs to
  // the same IEEE-754 value, while some filesystems report ino=0 when no stable
  // identity is available. Neither case is proof that two paths are hard links.
  return left.ino !== 0n && right.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
}

/**
 * Cindy's Codex login is the CLI's own file: the binding belongs to the current owner, Cindy's
 * codex-home holds no invalidation or disconnect marker, and Cindy's `auth.json` is the same
 * file (stable inode) as the one in the CLI home the scan reported. Reconcile links the two only
 * when both sides hold the same account, so "both are signed in" proves nothing.
 *
 * Any marker, readable or not, answers false. Reconcile treats a user disconnect as permanent
 * until the user signs in again, whatever the CLI login does later; a marker that cannot be read
 * proves nothing; and whether an ordinary invalidation still applies is decided by credential
 * digests, which a display read must not open. Corrupt markers are left for a write path.
 *
 * @param cindyCodexHome Cindy's own `codex-home` in this profile.
 * @param cliCodexHome The Codex CLI home that was scanned (`CODEX_HOME`, else `~/.codex`).
 */
export function isCodexLoginInheritedFromCli(cindyCodexHome: string, cliCodexHome: string): boolean {
  try {
    if (!isNativeProviderAuthBound('openai', { repair: false })) return false;
    if (inspectCodexAuthInvalidationMarkerPresence(cindyCodexHome) !== 'absent') return false;
    const localAuth = path.join(cindyCodexHome, 'auth.json');
    const cliAuth = path.join(cliCodexHome, 'auth.json');
    if (!fs.existsSync(localAuth) || !fs.existsSync(cliAuth)) return false;
    return haveSameStableFileIdentity(
      fs.statSync(localAuth, { bigint: true }),
      fs.statSync(cliAuth, { bigint: true }),
    );
  } catch {
    return false;
  }
}

/** Called only for a CLI the scan found signed in. */
export function isLocalCliCredentialSharedWithCindy(
  cli: LocalCliId,
  homes: { cindyCodexHome: string; cliCodexHome: string },
): boolean {
  try {
    const providerId = cli === 'claude-cli' ? 'anthropic' : 'openai';
    // 用户在 Cindy 里**亲自授权过**这家 → 不是继承,无论凭证此刻是否与本机共用。
    // 少了这道判据，「在 Cindy 里点过 Claude 授权」的用户下次进新建页会被告知
    // 「已沿用本机登录、无需额外授权」，而那次授权正是他自己刚做的
    // （PR #1076 review 第三轮）。共用存储只证明账号相同，证不出凭证的来路。
    if (isNativeProviderAuthSelfAuthorized(providerId, { repair: false })) return false;
    // claude:Cindy 用的就是内置 Claude Code CLI 自己的登录(CLI 默认凭证库,与终端里的
    // claude 同一份,见 claude-native-cli 顶注)。不存在「各自登录不同账号」这种分歧,
    // 所以排除掉自己授权的那种情况后,已登录即是继承。
    if (cli === 'claude-cli') return true;
    // codex:Cindy 有自己的 codex-home,只有账号一致时 reconcile 才建硬链 ——
    // 必须实证 inode 同一性,不能由「两边都登录了」推出来。
    return isCodexLoginInheritedFromCli(homes.cindyCodexHome, homes.cliCodexHome);
  } catch {
    return false;
  }
}
