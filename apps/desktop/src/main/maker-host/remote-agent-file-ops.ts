import { posix } from 'node:path';
import type { PiRemoteFileOps } from '@cindy/maker-core';
import type { RemoteHost } from '@cindy/maker-remote-ssh';

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const REMOTE_STAT_REASONS = new Map([
  ['EACCES', 'permission denied'],
  ['EPERM', 'operation not permitted'],
  ['ENOTDIR', 'a path component is not a directory'],
  ['ELOOP', 'too many symbolic links'],
  ['ENAMETOOLONG', 'file name too long'],
  ['EIO', 'file system input/output error'],
  ['ESTALE', 'stale file handle'],
  ['STAT_NOT_FOUND', 'stat is not available on the remote PATH'],
  ['STAT_PROBE_FAILED', 'neither GNU nor BSD stat options worked on the remote root'],
  ['STAT_UNKNOWN', 'unrecognized stat error'],
]);

// A path component can contain private data, including the final filename.
const REMOTE_STAT_TARGET_NAMES = new Set([
  'AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD', 'SKILL.md', '.git',
]);

/**
 * 远端 pi agentHome 文件操作原语(host 侧 SSH 实现)。
 *
 * 所有路径都是远端机器上的绝对路径。文件内容经 SSH stdin 管道写(cat > 原子写 +
 * chmod,内容绝不进命令行 —— 与 cc-manager bundle 上传同模式),stat 走 bash 脚本,
 * 删走 rm。pi 进程在远端读这些文件,host 侧必须把写/读/删落到远端机器。
 */
export function createRemoteAgentFileOps(remoteHost: RemoteHost, assertCurrent?: () => void): PiRemoteFileOps {
  const exec = async (...args: Parameters<RemoteHost['exec']>) => {
    assertCurrent?.();
    const result = await remoteHost.exec(...args);
    assertCurrent?.();
    return result;
  };
  async function readBounded(file: string, maxBytes: number, fromEnd: boolean): Promise<string> {
    const boundedBytes = Math.max(1, Math.min(Math.trunc(maxBytes), 4_194_304));
    const script = `P=${shellQuote(file)}; case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\$HOME}" != "$P" ] && P="\${H}\${P#\\$HOME}";; esac; [ -f "$P" ] || exit 44; ${fromEnd ? 'tail' : 'head'} -c ${boundedBytes} "$P"`;
    const result = await exec(`bash -c ${shellQuote(script)}`, {
      timeoutMs: 10_000,
      label: 'agent-remote-read-file',
    });
    if (result.exitCode !== 0) {
      throw new Error(`remote read failed (exit ${result.exitCode})`);
    }
    return result.stdout;
  }

  async function inspectPath(file: string, operation: 'stat' | 'lstat') {
    // First launch cannot assume Node is installed, and shell -f/-e can't
    // distinguish a missing path from one that can't be searched.
    const follow = operation === 'stat' ? '-L ' : '';
    const script = `
P=${shellQuote(file)}
case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\\$HOME}" != "$P" ] && P="\${H}\${P#\\\$HOME}";; esac
fail() { printf '%s' "$1" >&2; exit 1; }
command -v stat >/dev/null 2>&1 || fail STAT_NOT_FOUND
if LC_ALL=C stat ${follow}-c '%F' -- / >/dev/null 2>&1; then
  set -- -c '%F'
else
  set -- -f '%HT'
fi
if RESULT=$(LC_ALL=C stat ${follow}"$@" -- "$P" 2>&1); then
  case "$RESULT" in
    'regular file'|'regular empty file'|'Regular File') printf 'FILE\\n' ;;
    'symbolic link'|'Symbolic Link') printf 'SYMLINK\\n' ;;
    *) printf 'OTHER\\n' ;;
  esac
else
  case "$RESULT" in
    *': No such file or directory') printf 'MISSING\\n' ;;
    *': Permission denied') fail EACCES ;;
    *': Operation not permitted') fail EPERM ;;
    *': Not a directory') fail ENOTDIR ;;
    *': Too many levels of symbolic links') fail ELOOP ;;
    *': File name too long') fail ENAMETOOLONG ;;
    *': Input/output error') fail EIO ;;
    *': Stale file handle'|*': Stale NFS file handle') fail ESTALE ;;
    *)
      LC_ALL=C stat ${follow}"$@" -- / >/dev/null 2>&1 || fail STAT_PROBE_FAILED
      fail STAT_UNKNOWN
      ;;
  esac
fi
`;
    const result = await exec(`bash -c ${shellQuote(script)}`, {
      timeoutMs: 10_000,
      label: `pi-remote-${operation}`,
    });
    if (result.exitCode !== 0) {
      // The remote host may write arbitrary text to stderr. Only expose the
      // diagnostics we explicitly recognize, along with a safe target name.
      const code = result.stderr.trim();
      const reason = REMOTE_STAT_REASONS.get(code);
      const name = posix.basename(file);
      const target = REMOTE_STAT_TARGET_NAMES.has(name) ? name : 'a remote path';
      const detail = reason ? `: ${code} (${reason})` : '';
      throw new Error(`remote ${operation} failed (exit ${result.exitCode})${detail} while checking ${target}`);
    }
    const kind = result.stdout.trim();
    if (kind === 'FILE' || kind === 'OTHER' || kind === 'SYMLINK' || kind === 'MISSING') return kind;
    throw new Error(`remote ${operation} returned an invalid response`);
  }

  return {
    async mkdirp(dir: string): Promise<void> {
      // 轮 22 CRITICAL:远端 agentHome 是字面 $HOME/... —— 必须用**远端** HOME
      // 展开。bash 双引号只展开一次参数(值里的 $HOME 不再递归展开), 且
      // ${P/#$HOME/$HOME} 右侧在单引号内不展开 —— 本地 JS 插值会把 Windows
      // 本地 HOME 拼进去(建出 /c/Users/... 字面目录), 字面 \$HOME 又得不到
      // 远端值。
      // 轮 43 P1(codex-connector):eval "P=$P" 对路径内 shell 语法(如 $(...)/反引号)
      // 无防护, 会执行命令替换。改用 H=\$(printf ...) 取远端 HOME + 参数替换
      // ${P#\$HOME} 剥离前缀(无 eval, 无注入风险)。
      const script = `P=${shellQuote(dir)}; case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\\$HOME}" != "$P" ] && P="\${H}\${P#\\\$HOME}";; esac; mkdir -p "$P"`;
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        timeoutMs: 15_000,
        label: 'pi-remote-mkdirp',
      });
      if (result.exitCode !== 0) {
        throw new Error(`remote mkdir failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`);
      }
    },

    async writeFile(file: string, content: string, mode?: number): Promise<void> {
      const script = [
        `REMOTE_PATH=${shellQuote(file)}`,
        // 轮 43 P1(codex-connector):eval 换 H=$(printf) + 参数替换, 无注入风险。
        `case "$REMOTE_PATH" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${REMOTE_PATH#\\\$HOME}" != "$REMOTE_PATH" ] && REMOTE_PATH="\${H}\${REMOTE_PATH#\\\$HOME}";; esac`,
        `mkdir -p "$(dirname "$REMOTE_PATH")"`,
        // 原子写:内容只经 stdin 进入,不进 argv(ps / ssh audit log / 错误消息都看不到)。
        // (umask 077 && cat >) 而非 cat > + chmod:后者在 chmod 执行前文件已按
        // 默认 umask(常见 022)创建,同机其他用户存在短暂读取窗口(R5 安全审计 H-1)。
        // umask 077 让文件从创建那一刻起就是 600。
        `(umask 077 && cat > "$REMOTE_PATH")`,
        mode !== undefined ? `chmod ${mode.toString(8)} "$REMOTE_PATH"` : '',
      ].join('\n');
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        input: content,
        timeoutMs: 30_000,
        label: 'pi-remote-write-file',
      });
      if (result.exitCode !== 0) {
        throw new Error(`remote write failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`);
      }
    },

    async stat(file: string): Promise<{ isFile: boolean } | null> {
      const kind = await inspectPath(file, 'stat');
      // BSD stat -L falls back to lstat when the link target is missing.
      if (kind === 'MISSING' || kind === 'SYMLINK') return null;
      return { isFile: kind === 'FILE' };
    },

    async lstat(file: string): Promise<{ isSymbolicLink: boolean } | null> {
      const kind = await inspectPath(file, 'lstat');
      if (kind === 'MISSING') return null;
      return { isSymbolicLink: kind === 'SYMLINK' };
    },

    readFile: (file, maxBytes = 1_048_576) => readBounded(file, maxBytes, false),
    readFileTail: (file, maxBytes) => readBounded(file, maxBytes, true),

    async sha256File(file: string): Promise<string> {
      const script = [
        `P=${shellQuote(file)}`,
        `case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\$HOME}" != "$P" ] && P="\${H}\${P#\\$HOME}";; esac`,
        `[ -f "$P" ] || exit 44`,
        `if command -v sha256sum >/dev/null 2>&1; then sha256sum "$P" | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$P" | awk '{print $1}'; elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$P" | awk '{print $NF}'; else exit 45; fi`,
      ].join('\n');
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        timeoutMs: 30_000,
        label: 'agent-remote-sha256-file',
      });
      const digest = result.stdout.trim().split(/\r?\n/).pop()?.toLowerCase() ?? '';
      if (result.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new Error(`remote sha256 failed (exit ${result.exitCode})`);
      }
      return digest;
    },

    async rm(fileOrDir: string, opts?: { recursive?: boolean }): Promise<void> {
      const flag = opts?.recursive === true ? ' -rf' : ' -f';
      // 轮 43 P1(codex-connector):eval 换 H=$(printf) + 参数替换, 无注入风险。
      const script = `P=${shellQuote(fileOrDir)}; case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\\$HOME}" != "$P" ] && P="\${H}\${P#\\\$HOME}";; esac; rm${flag} "$P"`;
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        timeoutMs: 10_000,
        label: 'pi-remote-rm',
      });
      if (result.exitCode !== 0) {
        // rm -f 对不存在路径不报错;这里只对真正异常(权限等)抛。
        const msg = result.stderr.trim().slice(0, 200);
        if (msg) throw new Error(`remote rm failed (exit ${result.exitCode}): ${msg}`);
      }
    },

    async listDir(dir: string): Promise<string[]> {
      // 轮 43 P1(codex-connector):eval 换 H=$(printf) + 参数替换, 无注入风险。
      const script = `P=${shellQuote(dir)}; case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\\$HOME}" != "$P" ] && P="\${H}\${P#\\\$HOME}";; esac; ls -1 "$P" 2>/dev/null || true`;
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        timeoutMs: 10_000,
        label: 'pi-remote-listdir',
      });
      if (result.exitCode !== 0) return [];
      return result.stdout
        .trim()
        .split(/\r?\n/)
        .filter((s) => s.length > 0 && s !== '.');
    },
  };
}
