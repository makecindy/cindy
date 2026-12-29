import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MACOS_SYSTEM_PKILL_PATH = '/usr/bin/pkill';
export const MACOS_PKILL_GUARD_EXIT_CODE = 2;
export const MACOS_PKILL_GUARD_ERROR_MESSAGE =
  "pkill: blocked by macOS BSD pkill guard: option-like argument found after the first pattern. On macOS BSD pkill, arguments after the first pattern are parsed as additional OR-ed regex patterns, not options. Move options before the pattern (for example: pkill -n -f <pattern>). Only place '--' before the first pattern if you intentionally want to match a literal '-' regex pattern (arguments after '--' are still OR-ed regex patterns, not options).";

const MACOS_SIGNAL_NAMES = new Set([
  'HUP',
  'INT',
  'QUIT',
  'ILL',
  'TRAP',
  'ABRT',
  'EMT',
  'FPE',
  'KILL',
  'BUS',
  'SEGV',
  'SYS',
  'PIPE',
  'ALRM',
  'TERM',
  'URG',
  'STOP',
  'TSTP',
  'CONT',
  'CHLD',
  'TTIN',
  'TTOU',
  'IO',
  'XCPU',
  'XFSZ',
  'VTALRM',
  'PROF',
  'WINCH',
  'INFO',
  'USR1',
  'USR2',
]);

const MACOS_PKILL_FLAG_OPTIONS = new Set([
  'D',
  'I',
  'L',
  'a',
  'f',
  'i',
  'l',
  'n',
  'o',
  'q',
  'v',
  'x',
]);

const MACOS_PKILL_VALUE_OPTIONS = new Set([
  'F',
  'G',
  'P',
  'U',
  'c',
  'd',
  'g',
  't',
  'u',
]);

export type MacOsPkillInspectionResult =
  | { kind: 'allow' }
  | { kind: 'block'; firstPattern: string; trailingOption: string };

export interface ResolvePkillOptions {
  excludeDirs?: readonly string[];
  isExecutable?: (filePath: string) => boolean;
  sameFile?: (left: string, right: string) => boolean;
}

export interface ResolveSystemPkillOptions extends ResolvePkillOptions {
  systemPkillPath?: string;
}

export interface MacOsPkillGuardMaterialized {
  rootDir: string;
  guardDir: string;
  pkillPath: string;
  zdotDir: string;
  bashEnvPath: string;
}

export interface ApplyMacOsPkillGuardEnvOptions {
  mode: 'path-only' | 'login-shell';
  platform?: NodeJS.Platform;
  loginShell?: string;
  systemPkillPath?: string;
  guard?: MacOsPkillGuardMaterialized | null;
  isExecutable?: (filePath: string) => boolean;
  sameFile?: (left: string, right: string) => boolean;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultSameFile(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    const leftStat = fs.statSync(left, { bigint: true });
    const rightStat = fs.statSync(right, { bigint: true });
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function resolveDefaultLoginShell(env: Record<string, string | undefined>): string {
  try {
    const shell = os.userInfo().shell;
    if (shell) return shell;
  } catch {
  }
  return env.SHELL ?? '';
}

function classifyLoginShell(loginShell: string): 'zsh' | 'bash' | 'other' {
  if (!loginShell) return 'other';
  const base = path.posix.basename(loginShell);
  if (base === 'zsh') return 'zsh';
  if (base === 'bash') return 'bash';
  return 'other';
}

export function isMacOsPkillSignalArg(arg: string): boolean {
  if (!arg.startsWith('-')) return false;
  const raw = arg.slice(1);
  if (raw === '') return true;
  if (/^[ \t\n\v\f\r]*[+-]?[0-9]+$/.test(raw)) return true;
  const normalized = raw.toUpperCase();
  const stripped = normalized.startsWith('SIG') ? normalized.slice(3) : normalized;
  return MACOS_SIGNAL_NAMES.has(stripped);
}

export function inspectMacOsPkillArgs(args: readonly string[]): MacOsPkillInspectionResult {
  let index = 0;
  if (args.length > 0 && isMacOsPkillSignalArg(args[0]!)) {
    index = 1;
  }

  while (index < args.length) {
    const token = args[index]!;
    if (token === '--') return { kind: 'allow' };
    if (token === '-' || !token.startsWith('-')) break;

    for (let charIndex = 1; charIndex < token.length; charIndex += 1) {
      const ch = token[charIndex]!;
      if (MACOS_PKILL_FLAG_OPTIONS.has(ch)) continue;
      if (MACOS_PKILL_VALUE_OPTIONS.has(ch)) {
        if (charIndex === token.length - 1 && index + 1 < args.length) {
          index += 1;
        }
        break;
      }
      return { kind: 'allow' };
    }
    index += 1;
  }

  if (index >= args.length) return { kind: 'allow' };
  const firstPattern = args[index]!;
  for (let rest = index + 1; rest < args.length; rest += 1) {
    const operand = args[rest]!;
    if (operand.startsWith('-') && operand.length >= 2) {
      return {
        kind: 'block',
        firstPattern,
        trailingOption: operand,
      };
    }
  }
  return { kind: 'allow' };
}

export function resolvePkillInPath(
  pathValue: string | undefined,
  options: ResolvePkillOptions = {},
): string | null {
  if (!pathValue) return null;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const sameFile = options.sameFile ?? defaultSameFile;
  const excluded = (options.excludeDirs ?? []).filter(Boolean);
  const segments = pathValue.split(':');

  for (const rawDir of segments) {
    const dir = rawDir.length > 0 ? rawDir : '.';
    if (excluded.some((skip) => sameFile(dir, skip))) continue;
    const candidate = dir === '.' ? './pkill' : path.posix.join(dir, 'pkill');
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function resolvesToSystemMacOsPkill(
  pathValue: string | undefined,
  options: ResolveSystemPkillOptions = {},
): boolean {
  const systemPkillPath = options.systemPkillPath ?? MACOS_SYSTEM_PKILL_PATH;
  const sameFile = options.sameFile ?? defaultSameFile;
  const resolved = resolvePkillInPath(pathValue, options);
  return resolved !== null && sameFile(resolved, systemPkillPath);
}

export function buildMacOsPkillGuardScript(options: {
  guardDir: string;
  systemPkillPath?: string;
}): string {
  const guardDirQuoted = shellQuote(options.guardDir);
  const systemPkillQuoted = shellQuote(options.systemPkillPath ?? MACOS_SYSTEM_PKILL_PATH);
  const errorMessageQuoted = shellQuote(MACOS_PKILL_GUARD_ERROR_MESSAGE);

  return [
    '#!/bin/sh',
    `_cpg_self_dir=${guardDirQuoted}`,
    `_cpg_sys=${systemPkillQuoted}`,
    `_cpg_err=${errorMessageQuoted}`,
    '_cpg_path="${PATH-}"',
    '_cpg_real=""',
    'if [ -n "$_cpg_path" ]; then',
    '  _cpg_scan="$_cpg_path:"',
    '  while [ -n "$_cpg_scan" ]; do',
    '    _cpg_dir="${_cpg_scan%%:*}"',
    '    _cpg_scan="${_cpg_scan#*:}"',
    '    [ -n "$_cpg_dir" ] || _cpg_dir="."',
    '    if [ "$_cpg_dir" = "$_cpg_self_dir" ] || [ "$_cpg_dir" -ef "$_cpg_self_dir" ]; then',
    '      continue',
    '    fi',
    '    _cpg_cand="$_cpg_dir/pkill"',
    '    if [ -f "$_cpg_cand" ] && [ -x "$_cpg_cand" ] && ! [ "$_cpg_cand" -ef "$0" ]; then',
    '      _cpg_real="$_cpg_cand"',
    '      break',
    '    fi',
    '  done',
    'fi',
    'if [ -z "$_cpg_real" ]; then',
    '  printf "pkill: command not found\\n" >&2',
    '  exit 127',
    'fi',
    'if ! [ "$_cpg_real" = "$_cpg_sys" ] && ! [ "$_cpg_real" -ef "$_cpg_sys" ]; then',
    '  exec "$_cpg_real" "$@"',
    'fi',
    '_cpg_is_signal() {',
    '  case "$1" in',
    '    -)',
    '      return 0',
    '      ;;',
    '    -?*)',
    '      _cpg_raw="${1#-}"',
    '      _cpg_ws="$_cpg_raw"',
    '      while :; do',
    '        case "$_cpg_ws" in',
    '          [[:space:]]*) _cpg_ws="${_cpg_ws#?}" ;;',
    '          *) break ;;',
    '        esac',
    '      done',
    '      case "$_cpg_ws" in',
    '        [+-]*) _cpg_ws="${_cpg_ws#?}" ;;',
    '      esac',
    '      case "$_cpg_ws" in',
    '        [0123456789]*)',
    '          case "$_cpg_ws" in',
    '            *[!0123456789]*) ;;',
    '            *) return 0 ;;',
    '          esac',
    '          ;;',
    '      esac',
    '      _cpg_sig="$_cpg_raw"',
    '      case "$_cpg_sig" in',
    '        [Ss][Ii][Gg]*) _cpg_sig="${_cpg_sig#???}" ;;',
    '      esac',
    '      case "$_cpg_sig" in',
    '        [Hh][Uu][Pp]|[Ii][Nn][Tt]|[Qq][Uu][Ii][Tt]|[Ii][Ll][Ll]|[Tt][Rr][Aa][Pp]|[Aa][Bb][Rr][Tt]|[Ee][Mm][Tt]|[Ff][Pp][Ee]|[Kk][Ii][Ll][Ll]|[Bb][Uu][Ss]|[Ss][Ee][Gg][Vv]|[Ss][Yy][Ss]|[Pp][Ii][Pp][Ee]|[Aa][Ll][Rr][Mm]|[Tt][Ee][Rr][Mm]|[Uu][Rr][Gg]|[Ss][Tt][Oo][Pp]|[Tt][Ss][Tt][Pp]|[Cc][Oo][Nn][Tt]|[Cc][Hh][Ll][Dd]|[Tt][Tt][Ii][Nn]|[Tt][Tt][Oo][Uu]|[Ii][Oo]|[Xx][Cc][Pp][Uu]|[Xx][Ff][Ss][Zz]|[Vv][Tt][Aa][Ll][Rr][Mm]|[Pp][Rr][Oo][Ff]|[Ww][Ii][Nn][Cc][Hh]|[Ii][Nn][Ff][Oo]|[Uu][Ss][Rr][12])',
    '          return 0',
    '          ;;',
    '      esac',
    '      ;;',
    '  esac',
    '  return 1',
    '}',
    '_cpg_check_args() {',
    '  if [ $# -gt 0 ] && _cpg_is_signal "$1"; then',
    '    shift',
    '  fi',
    '  while [ $# -gt 0 ]; do',
    '    _cpg_tok="$1"',
    '    case "$_cpg_tok" in',
    '      --)',
    '        return 0',
    '        ;;',
    '      -)',
    '        break',
    '        ;;',
    '      -?*)',
    '        shift',
    '        _cpg_rest="${_cpg_tok#-}"',
    '        while [ -n "$_cpg_rest" ]; do',
    '          _cpg_next="${_cpg_rest#?}"',
    '          _cpg_ch="${_cpg_rest%"$_cpg_next"}"',
    '          _cpg_rest="$_cpg_next"',
    '          case "$_cpg_ch" in',
    '            D|I|L|a|f|i|l|n|o|q|v|x)',
    '              ;;',
    '            F|G|P|U|c|d|g|t|u)',
    '              if [ -z "$_cpg_rest" ] && [ $# -gt 0 ]; then',
    '                shift',
    '              fi',
    '              _cpg_rest=""',
    '              break',
    '              ;;',
    '            *)',
    '              return 0',
    '              ;;',
    '          esac',
    '        done',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  done',
    '  if [ $# -eq 0 ]; then',
    '    return 0',
    '  fi',
    '  shift',
    '  while [ $# -gt 0 ]; do',
    '    case "$1" in',
    '      -?*)',
    '        printf "%s\\n" "$_cpg_err" >&2',
    '        return 2',
    '        ;;',
    '    esac',
    '    shift',
    '  done',
    '  return 0',
    '}',
    'if ! _cpg_check_args "$@"; then',
    `  exit ${MACOS_PKILL_GUARD_EXIT_CODE}`,
    'fi',
    'exec "$_cpg_real" "$@"',
    '',
  ].join('\n');
}

function buildPrependGuardSnippet(
  guardDirQuoted: string,
  systemPkillQuoted: string,
  shellKind: 'zsh' | 'bash',
): string[] {
  const pathWritableCondition = shellKind === 'zsh'
    ? [
        '_cpg_path_writable=1',
        'if [ -n "${PATH+x}" ] && [[ "${(t)PATH}" == *readonly* ]]; then _cpg_path_writable=0; fi',
        'if [ -n "${path+x}" ] && [[ "${(t)path}" == *readonly* ]]; then _cpg_path_writable=0; fi',
      ]
    : [
        '_cpg_path_writable=1',
        '_cpg_path_decl="$(declare -p PATH 2>/dev/null || true)"',
        'case "$_cpg_path_decl" in',
        '  "declare -"*)',
        '    _cpg_path_flags="${_cpg_path_decl#declare -}"',
        '    _cpg_path_flags="${_cpg_path_flags%% *}"',
        '    case "$_cpg_path_flags" in',
        '      *r*) _cpg_path_writable=0 ;;',
        '    esac',
        '    unset _cpg_path_flags',
        '    ;;',
        'esac',
        'unset _cpg_path_decl',
      ];

  return [
    `_cpg_guard=${guardDirQuoted}`,
    `_cpg_sys=${systemPkillQuoted}`,
    '_cpg_path="${PATH-}"',
    '_cpg_real=""',
    'if [ -n "$_cpg_path" ]; then',
    '  _cpg_scan="$_cpg_path:"',
    '  while [ -n "$_cpg_scan" ]; do',
    '    _cpg_dir="${_cpg_scan%%:*}"',
    '    _cpg_scan="${_cpg_scan#*:}"',
    '    [ -n "$_cpg_dir" ] || _cpg_dir="."',
    '    if [ -f "$_cpg_dir/pkill" ] && [ -x "$_cpg_dir/pkill" ]; then',
    '      _cpg_real="$_cpg_dir/pkill"',
    '      break',
    '    fi',
    '  done',
    'fi',
    ...pathWritableCondition,
    'if [ "$_cpg_path_writable" -eq 1 ] && [ -n "$_cpg_real" ] && { [ "$_cpg_real" = "$_cpg_sys" ] || [ "$_cpg_real" -ef "$_cpg_sys" ]; }; then',
    '  export PATH="$_cpg_guard:${PATH-}"',
    'fi',
    'unset _cpg_guard _cpg_sys _cpg_path _cpg_real _cpg_scan _cpg_dir _cpg_path_writable',
  ];
}

export function buildMacOsZdotFiles(options: {
  guardDir: string;
  zdotDir: string;
  systemPkillPath?: string;
}): { zshenv: string; zprofile: string; zshrc: string; zlogin: string } {
  const guardDirQuoted = shellQuote(options.guardDir);
  const zdotDirQuoted = shellQuote(options.zdotDir);
  const systemPkillQuoted = shellQuote(options.systemPkillPath ?? MACOS_SYSTEM_PKILL_PATH);

  const fallbackRestoreZdot = [
    `if [ "\${ZDOTDIR-}" = ${zdotDirQuoted} ]; then`,
    '  if [ -n "${CINDY_ORIG_ZDOTDIR+x}" ]; then',
    '    export ZDOTDIR="$CINDY_ORIG_ZDOTDIR"',
    '  else',
    '    unset ZDOTDIR',
    '  fi',
    'fi',
    'unset CINDY_ORIG_ZDOTDIR',
  ];

  const zshenv = [
    '_cpg_orig_dir=""',
    'if [ -n "${CINDY_ORIG_ZDOTDIR+x}" ]; then',
    '  _cpg_orig_dir="$CINDY_ORIG_ZDOTDIR"',
    `  if [ "\${ZDOTDIR-}" = ${zdotDirQuoted} ]; then`,
    '    export ZDOTDIR="$CINDY_ORIG_ZDOTDIR"',
    '  fi',
    'else',
    '  _cpg_orig_dir="${HOME-}"',
    `  if [ "\${ZDOTDIR-}" = ${zdotDirQuoted} ]; then`,
    '    unset ZDOTDIR',
    '  fi',
    'fi',
    'unset CINDY_ORIG_ZDOTDIR',
    'if [ -n "$_cpg_orig_dir" ] && [ -r "$_cpg_orig_dir/.zshenv" ]; then',
    '  . "$_cpg_orig_dir/.zshenv"',
    'fi',
    'unset _cpg_orig_dir',
    'if [[ -o login && -o rcs ]]; then',
    '  if [ -n "${ZDOTDIR+x}" ]; then',
    '    _cpg_zdot_type="${(t)ZDOTDIR}"',
    '    if [[ "$_cpg_zdot_type" != *readonly* && -n "$ZDOTDIR" ]]; then',
    '      _cpg_next_zdot_val="$ZDOTDIR"',
    '      if [[ "$_cpg_zdot_type" == *export* ]]; then',
    '        _cpg_next_zdot_mode="export"',
    '      else',
    '        _cpg_next_zdot_mode="local"',
    '      fi',
    '      unset ZDOTDIR',
    `      ZDOTDIR=${zdotDirQuoted}`,
    '    fi',
    '    unset _cpg_zdot_type',
    '  else',
    '    _cpg_next_zdot_mode="unset"',
    '    _cpg_next_zdot_val=""',
    `    ZDOTDIR=${zdotDirQuoted}`,
    '  fi',
    'fi',
    '',
  ].join('\n');

  const zprofile = [
    'if [ -n "${_cpg_next_zdot_mode+x}" ]; then',
    '  if [ "$_cpg_next_zdot_mode" = "export" ]; then',
    '    export ZDOTDIR="$_cpg_next_zdot_val"',
    '  elif [ "$_cpg_next_zdot_mode" = "local" ]; then',
    '    ZDOTDIR="$_cpg_next_zdot_val"',
    '  else',
    '    unset ZDOTDIR',
    '  fi',
    '  unset _cpg_next_zdot_mode _cpg_next_zdot_val',
    'else',
    ...fallbackRestoreZdot.map((line) => `  ${line}`),
    'fi',
    '_cpg_orig_dir="${ZDOTDIR:-${HOME-}}"',
    'if [ -n "$_cpg_orig_dir" ] && [ -r "$_cpg_orig_dir/.zprofile" ]; then',
    '  . "$_cpg_orig_dir/.zprofile"',
    'fi',
    'unset _cpg_orig_dir',
    ...buildPrependGuardSnippet(guardDirQuoted, systemPkillQuoted, 'zsh'),
    '',
  ].join('\n');

  const zshrc = [
    ...fallbackRestoreZdot,
    '_cpg_orig_dir="${ZDOTDIR:-${HOME-}}"',
    'if [ -n "$_cpg_orig_dir" ] && [ -r "$_cpg_orig_dir/.zshrc" ]; then',
    '  . "$_cpg_orig_dir/.zshrc"',
    'fi',
    'unset _cpg_orig_dir',
    '',
  ].join('\n');

  const zlogin = [
    ...fallbackRestoreZdot,
    '_cpg_orig_dir="${ZDOTDIR:-${HOME-}}"',
    'if [ -n "$_cpg_orig_dir" ] && [ -r "$_cpg_orig_dir/.zlogin" ]; then',
    '  . "$_cpg_orig_dir/.zlogin"',
    'fi',
    'unset _cpg_orig_dir',
    '',
  ].join('\n');

  return { zshenv, zprofile, zshrc, zlogin };
}

export function buildMacOsBashEnvScript(options: {
  guardDir: string;
  bashEnvPath: string;
  systemPkillPath?: string;
}): string {
  const guardDirQuoted = shellQuote(options.guardDir);
  const bashEnvQuoted = shellQuote(options.bashEnvPath);
  const systemPkillQuoted = shellQuote(options.systemPkillPath ?? MACOS_SYSTEM_PKILL_PATH);

  return [
    `if [ "\${BASH_ENV-}" = ${bashEnvQuoted} ]; then`,
    '  unset BASH_ENV',
    'fi',
    ...buildPrependGuardSnippet(guardDirQuoted, systemPkillQuoted, 'bash'),
    '',
  ].join('\n');
}

function isMaterializedAlive(guard: MacOsPkillGuardMaterialized): boolean {
  return defaultIsExecutable(guard.pkillPath)
    && fs.existsSync(path.join(guard.zdotDir, '.zprofile'))
    && fs.existsSync(guard.bashEnvPath);
}

export function materializeMacOsPkillGuard(options: {
  tmpRoot?: string;
  systemPkillPath?: string;
} = {}): MacOsPkillGuardMaterialized {
  const tmpBase = options.tmpRoot ?? os.tmpdir();
  const created = fs.mkdtempSync(path.join(tmpBase, 'cindy-pkill-guard-'));
  const rootDir = fs.realpathSync(created);
  const guardDir = path.join(rootDir, 'bin');
  const pkillPath = path.join(guardDir, 'pkill');
  const zdotDir = path.join(rootDir, 'zdot');
  const bashEnvPath = path.join(rootDir, 'bash-env.sh');
  const systemPkillPath = options.systemPkillPath ?? MACOS_SYSTEM_PKILL_PATH;

  try {
    fs.chmodSync(rootDir, 0o700);
    fs.mkdirSync(guardDir, { mode: 0o700 });
    fs.mkdirSync(zdotDir, { mode: 0o700 });

    fs.writeFileSync(
      pkillPath,
      buildMacOsPkillGuardScript({ guardDir, systemPkillPath }),
      { mode: 0o700 },
    );

    const zdotFiles = buildMacOsZdotFiles({ guardDir, zdotDir, systemPkillPath });
    fs.writeFileSync(path.join(zdotDir, '.zshenv'), zdotFiles.zshenv, { mode: 0o600 });
    fs.writeFileSync(path.join(zdotDir, '.zprofile'), zdotFiles.zprofile, { mode: 0o600 });
    fs.writeFileSync(path.join(zdotDir, '.zshrc'), zdotFiles.zshrc, { mode: 0o600 });
    fs.writeFileSync(path.join(zdotDir, '.zlogin'), zdotFiles.zlogin, { mode: 0o600 });

    fs.writeFileSync(
      bashEnvPath,
      buildMacOsBashEnvScript({ guardDir, bashEnvPath, systemPkillPath }),
      { mode: 0o600 },
    );
  } catch (error) {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
    }
    throw error;
  }

  return { rootDir, guardDir, pkillPath, zdotDir, bashEnvPath };
}

let cachedGuard: MacOsPkillGuardMaterialized | null = null;
let exitCleanupRegistered = false;

function onProcessExitCleanup(): void {
  exitCleanupRegistered = false;
  const dir = cachedGuard?.rootDir;
  cachedGuard = null;
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}

export function disposeMacOsPkillGuard(): void {
  if (exitCleanupRegistered) {
    process.removeListener('exit', onProcessExitCleanup);
    exitCleanupRegistered = false;
  }
  const dir = cachedGuard?.rootDir;
  cachedGuard = null;
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}

export function ensureMacOsPkillGuard(): MacOsPkillGuardMaterialized | null {
  if (process.platform !== 'darwin') return null;
  if (cachedGuard && isMaterializedAlive(cachedGuard)) return cachedGuard;
  try {
    cachedGuard = materializeMacOsPkillGuard();
    if (!exitCleanupRegistered) {
      exitCleanupRegistered = true;
      process.once('exit', onProcessExitCleanup);
    }
    return cachedGuard;
  } catch {
    return null;
  }
}

function prependPathDir(env: Record<string, string | undefined>, dir: string): void {
  const current = env.PATH ?? '';
  const entries = current ? current.split(':') : [];
  if (entries[0] === dir) return;
  env.PATH = current ? `${dir}:${current}` : dir;
}

export function applyMacOsPkillGuardEnv(
  env: Record<string, string | undefined>,
  options: ApplyMacOsPkillGuardEnvOptions,
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return false;

  const guard = options.guard !== undefined ? options.guard : ensureMacOsPkillGuard();
  if (!guard) return false;

  const systemPkillPath = options.systemPkillPath ?? MACOS_SYSTEM_PKILL_PATH;
  const resolvesToSystem = resolvesToSystemMacOsPkill(env.PATH, {
    excludeDirs: [guard.guardDir],
    systemPkillPath,
    isExecutable: options.isExecutable,
    sameFile: options.sameFile,
  });
  if (!resolvesToSystem) return false;

  prependPathDir(env, guard.guardDir);

  if (options.mode === 'login-shell') {
    const targetShell = classifyLoginShell(options.loginShell ?? resolveDefaultLoginShell(env));
    if (targetShell === 'zsh') {
      if (env.ZDOTDIR !== '') {
        if (env.ZDOTDIR !== undefined && env.ZDOTDIR !== guard.zdotDir) {
          env.CINDY_ORIG_ZDOTDIR = env.ZDOTDIR;
        } else if (env.ZDOTDIR === undefined) {
          delete env.CINDY_ORIG_ZDOTDIR;
        }
        env.ZDOTDIR = guard.zdotDir;
      }
    } else if (targetShell === 'bash') {
      if (env.BASH_ENV === undefined) {
        env.BASH_ENV = guard.bashEnvPath;
      }
    }
  }

  return true;
}
