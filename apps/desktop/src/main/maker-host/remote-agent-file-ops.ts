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

const REMOTE_STAT_TARGET_NAMES = new Set([
  'AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD', 'SKILL.md', '.git',
]);

const REMOTE_PERMISSION_WRITER_RE = /^[A-Za-z0-9:_-]{1,64}$/;

function expandRemoteHomeVar(varName: string, file: string): string {
  return `${varName}=${shellQuote(file)}\ncase "$${varName}" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${${varName}#\\\$HOME}" != "$${varName}" ] && ${varName}="\${H}\${${varName}#\\\$HOME}";; esac`;
}

function acquireRemoteFileLockLines(allowMissingParent: boolean): string[] {
  return [
    'LOCK="${P}.lock"',
    'TMP=""',
    'LOCKED=0',
    'cleanup() {',
    '  [ -n "$TMP" ] && rm -f "$TMP" 2>/dev/null || true',
    '  [ "$LOCKED" = 1 ] && rmdir "$LOCK" 2>/dev/null || true',
    '}',
    'trap cleanup EXIT INT TERM HUP',
    'ATTEMPTS=0',
    'while ! ERR=$(mkdir "$LOCK" 2>&1); do',
    '  if [ ! -d "$LOCK" ]; then',
    ...(allowMissingParent ? ['    if [ ! -e "$(dirname "$P")" ]; then printf \'SKIPPED\\n\'; exit 0; fi'] : []),
    '    if mkdir "$LOCK" 2>/dev/null; then',
    '      break',
    '    fi',
    '    if [ ! -d "$LOCK" ]; then',
    '      printf \'%s\\n\' "$ERR" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    '  ATTEMPTS=$((ATTEMPTS + 1))',
    '  if [ "$ATTEMPTS" -ge 100 ]; then',
    '    printf \'remote file lock timeout: %s\\n\' "$LOCK" >&2',
    '    exit 1',
    '  fi',
    '  sleep 0.05 2>/dev/null || sleep 1',
    'done',
    'LOCKED=1',
  ];
}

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
        `case "$REMOTE_PATH" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${REMOTE_PATH#\\\$HOME}" != "$REMOTE_PATH" ] && REMOTE_PATH="\${H}\${REMOTE_PATH#\\\$HOME}";; esac`,
        `mkdir -p "$(dirname "$REMOTE_PATH")"`,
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

    async writeFileAtomic(
      file: string,
      content: string,
      opts?: { mode?: number; expectedWriter?: string },
    ): Promise<boolean> {
      const expectedWriter = opts?.expectedWriter;
      if (expectedWriter !== undefined && !REMOTE_PERMISSION_WRITER_RE.test(expectedWriter)) {
        throw new Error('remote atomic write rejected invalid expectedWriter');
      }
      if (opts?.mode !== undefined && (!Number.isInteger(opts.mode) || opts.mode < 0 || opts.mode > 0o777)) {
        throw new Error('remote atomic write rejected invalid file mode');
      }
      const script = [
        expandRemoteHomeVar('P', file),
        'mkdir -p "$(dirname "$P")" || exit 1',
        ...acquireRemoteFileLockLines(false),
        ...(expectedWriter !== undefined
          ? [
              `EXPECTED=${shellQuote(expectedWriter)}`,
              'if [ -L "$P" ] || [ ! -f "$P" ]; then',
              '  cat >/dev/null',
              "  printf 'SKIPPED\\n'",
              '  exit 0',
              'fi',
              'if ! CUR=$(<"$P"); then',
              '  exit 1',
              'fi',
              'case "$CUR" in',
              `  *',"_writer":"'"$EXPECTED"'"}' | '{"_writer":"'"$EXPECTED"'"}') ;;`,
              '  *)',
              '    cat >/dev/null',
              "    printf 'SKIPPED\\n'",
              '    exit 0',
              '    ;;',
              'esac',
            ]
          : []),
        'TMP="${P}.tmp.$$.${RANDOM}"',
        '(umask 077 && cat > "$TMP") || exit 1',
        ...(opts?.mode !== undefined ? [`chmod ${opts.mode.toString(8)} "$TMP" || exit 1`] : []),
        'mv -f "$TMP" "$P" || exit 1',
        'TMP=""',
        "printf 'APPLIED\\n'",
      ].join('\n');
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        input: content,
        timeoutMs: 30_000,
        label: 'pi-remote-write-file-atomic',
      });
      if (result.exitCode !== 0) {
        const msg = result.stderr.trim().slice(0, 200);
        throw new Error(
          msg ? `remote write failed (exit ${result.exitCode}): ${msg}` : `remote write failed (exit ${result.exitCode})`,
        );
      }
      const status = result.stdout.trim();
      if (status === 'APPLIED') return true;
      if (status === 'SKIPPED') return false;
      throw new Error('remote atomic write returned an invalid response');
    },

    async rmFileIfWriterMatches(file: string, expectedWriter: string): Promise<boolean> {
      if (!REMOTE_PERMISSION_WRITER_RE.test(expectedWriter)) {
        throw new Error('remote conditional rm rejected invalid expectedWriter');
      }
      const script = [
        expandRemoteHomeVar('P', file),
        ...acquireRemoteFileLockLines(true),
        `EXPECTED=${shellQuote(expectedWriter)}`,
        'if [ -L "$P" ] || [ ! -f "$P" ]; then',
        "  printf 'SKIPPED\\n'",
        '  exit 0',
        'fi',
        'if ! CUR=$(<"$P"); then',
        '  exit 1',
        'fi',
        'case "$CUR" in',
        `  *',"_writer":"'"$EXPECTED"'"}' | '{"_writer":"'"$EXPECTED"'"}') ;;`,
        '  *)',
        "    printf 'SKIPPED\\n'",
        '    exit 0',
        '    ;;',
        'esac',
        'rm -f "$P" || exit 1',
        "printf 'REMOVED\\n'",
      ].join('\n');
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        timeoutMs: 15_000,
        label: 'pi-remote-rm-file-cas',
      });
      if (result.exitCode !== 0) {
        const msg = result.stderr.trim().slice(0, 200);
        throw new Error(
          msg ? `remote rm failed (exit ${result.exitCode}): ${msg}` : `remote rm failed (exit ${result.exitCode})`,
        );
      }
      const status = result.stdout.trim();
      if (status === 'REMOVED') return true;
      if (status === 'SKIPPED') return false;
      throw new Error('remote conditional rm returned an invalid response');
    },

    async stat(file: string): Promise<{ isFile: boolean } | null> {
      const kind = await inspectPath(file, 'stat');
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
      const script = `P=${shellQuote(fileOrDir)}; case "$P" in '$HOME'/*) H=$(printf '%s' "$HOME"); [ "\${P#\\\$HOME}" != "$P" ] && P="\${H}\${P#\\\$HOME}";; esac; rm${flag} "$P"`;
      const result = await exec(`bash -c ${shellQuote(script)}`, {
        timeoutMs: 10_000,
        label: 'pi-remote-rm',
      });
      if (result.exitCode !== 0) {
        const msg = result.stderr.trim().slice(0, 200);
        throw new Error(
          msg ? `remote rm failed (exit ${result.exitCode}): ${msg}` : `remote rm failed (exit ${result.exitCode})`,
        );
      }
    },

    async listDir(dir: string): Promise<string[]> {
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
