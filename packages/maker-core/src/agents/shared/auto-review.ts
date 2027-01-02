import { lstatSync, realpathSync } from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import { gitGrepShortOptionsAreReadOnly } from './git-grep-options.js';

import { gitWriteNeedsConsent, repositoryRunningPrograms } from './git-execution-guard.js';
import {
  alternateDollarQuoteReadings,
  decodeShellQuotes,
  dollarQuoteEnd,
  normalizeDollarQuotes,
  type ShellQuoteOptions,
  undecodedShellText,
} from './shell-input-redirections.js';
import {
  isDotenvCredentialPath,
  isSensitiveCredentialPath,
  SENSITIVE_CREDENTIAL_GLOB_PATTERNS,
  SENSITIVE_CREDENTIAL_PATH_PATTERNS,
} from './sensitive-credential-paths.js';
import {
  argumentsBeforeInputs,
  expansionMayAddOptions,
  readonlyCommandArgumentsAreSafe,
  scanCurlGetOptions,
} from './readonly-command-options.js';
import { parseShellInputRedirections } from './shell-input-redirections.js';
import { posixBackslashReadings } from './shell-backslash-readings.js';
import { preprocessShellHeredocs } from './shell-heredoc.js';
import { isShellStartupFileName, shellStartupWriteNeedsConsent } from './shell-startup-guard.js';
import {
  isDiscardedWrite,
  timeOptionConsumesNext,
  wrapperRunsArgumentsDirectly,
  wrapperWrites,
} from './wrapper-write-options.js';

export { isSensitiveCredentialPath } from './sensitive-credential-paths.js';

export type ReviewVerdict = 'auto-approve' | 'prompt' | 'prompt-each-time';
export const MAX_AUTO_REVIEW_STATIC_TEXT_CHARS = 4_096;
export const MAX_AUTO_REVIEW_ACTION_TEXT_CHARS = 131_072;

export type LinkedRead = { path?: string; resolvedPath: string };

export type ReviewableAction =
  | {
      kind: 'read';
      path?: string;
      linkedReads?: readonly LinkedRead[];
      scope?: 'file' | 'tree';
      requireWorkspaceBoundary?: boolean;
    }
  | { kind: 'session-state' }
  | {
      kind: 'file-write';
      path: string | undefined;
      resolvedPath?: string | null;
      resolvedWritableRoots?: readonly string[] | null;
    }
  | {
      kind: 'exec';
      command: string;
      linkedReads?: readonly LinkedRead[];
      cwd?: string;
      cwdUnknown?: boolean;
      destructivePathResolution?: 'host' | 'unavailable';
    }
  | { kind: 'network'; target?: string; operation?: string; request?: string }
  | { kind: 'other'; description?: string; requireConsent?: boolean };

export function reviewAction(
  action: ReviewableAction,
  workspaceRoots: string[],
  opts?: { platform?: NodeJS.Platform; writableRoots?: readonly string[]; allowWorkspaceWrites?: boolean },
): ReviewVerdict {
  const aliasFirmlinks = (opts?.platform ?? process.platform) === 'darwin';
  switch (action.kind) {
    case 'read':
      if (action.linkedReads?.length) return 'prompt-each-time';
      if (action.path && isSensitiveCredentialPath(action.path)) return 'prompt-each-time';
      if (action.requireWorkspaceBoundary && action.path
        && !isInsideWorkspace(
          normalizeTarget(action.path, workspaceRoots),
          workspaceRoots,
          aliasFirmlinks,
        )) return 'prompt-each-time';
      if (action.scope === 'tree' && action.path
        && !isInsideWorkspace(normalizeTarget(action.path, workspaceRoots), workspaceRoots, aliasFirmlinks)) return 'prompt';
      return 'auto-approve';
    case 'session-state':
      return 'auto-approve';
    case 'file-write': {
      if (!action.path) return 'prompt';
      if (action.resolvedPath === null || action.resolvedWritableRoots === null) {
        return 'prompt-each-time';
      }
      const writeTargets = action.resolvedPath === undefined
        ? [action.path]
        : [action.path, action.resolvedPath];
      if (writeTargets.some((target) => isSensitiveCredentialPath(target))) {
        return 'prompt-each-time';
      }
      const normalizedWriteTargets = writeTargets.map((target) =>
        normalizeTarget(target, workspaceRoots));
      const gitEvidence = action.resolvedPath === undefined ? 'lexical' : 'host';
      if (normalizedWriteTargets.some((target) => gitWriteNeedsConsent(target, gitEvidence))) {
        return 'prompt-each-time';
      }
      const normalizedWriteTarget = normalizedWriteTargets[0]!;
      const normalizedResolvedTarget = normalizedWriteTargets[1];
      const writableRoots = resolveWritableRoots(workspaceRoots, opts?.writableRoots);
      const resolvedWritableRoots = action.resolvedWritableRoots === undefined
        ? writableRoots
        : [...action.resolvedWritableRoots];
      const primaryWorkspaceRoot = workspaceRoots[0];
      const lexicalTargetIsPrimary = Boolean(
        primaryWorkspaceRoot
        && isInsideWorkspace(normalizedWriteTarget, [primaryWorkspaceRoot], aliasFirmlinks)
      );
      const lexicalTargetIsWritable = isInsideWorkspace(
        normalizedWriteTarget,
        writableRoots,
        aliasFirmlinks,
      );
      const workspaceWriteVerdict = opts?.allowWorkspaceWrites === false ? 'prompt' : 'auto-approve';
      if (shellStartupWriteNeedsConsent(normalizedWriteTargets, {
        platform: opts?.platform ?? process.platform,
        evidence: action.resolvedPath === undefined ? 'lexical' : 'host',
        writableRoots: [...workspaceRoots.slice(0, 1), ...writableRoots, ...resolvedWritableRoots],
      })) return 'prompt-each-time';
      if (normalizedResolvedTarget !== undefined) {
        if (isProtectedSystemPath(canonicalPath(normalizedResolvedTarget, aliasFirmlinks))) {
          return 'prompt-each-time';
        }
        const resolvedTargetIsWritable = isInsideWorkspace(
          normalizedResolvedTarget,
          resolvedWritableRoots,
          aliasFirmlinks,
        );
        if ((lexicalTargetIsPrimary || lexicalTargetIsWritable) && !resolvedTargetIsWritable) {
          return 'prompt-each-time';
        }
        if (!lexicalTargetIsPrimary && !lexicalTargetIsWritable) return 'prompt';
        return workspaceWriteVerdict;
      }
      if (lexicalTargetIsPrimary) return workspaceWriteVerdict;
      if (isProtectedSystemPath(canonicalPath(normalizedWriteTarget, aliasFirmlinks))) return 'prompt-each-time';
      if (lexicalTargetIsWritable) return workspaceWriteVerdict;
      return 'prompt';
    }
    case 'exec': {
      if (action.linkedReads?.length) return 'prompt-each-time';
      const cwdUnknown = action.cwdUnknown === true || (action.cwd !== undefined && action.cwd.trim() === '');
      const writableRoots = resolveWritableRoots(workspaceRoots, opts?.writableRoots);
      const shellVerdict = classifyShellCommand(action.command, workspaceRoots, {
        cwd: cwdUnknown ? undefined : action.cwd,
        cwdUnknown,
        platform: opts?.platform,
        writableRoots,
        destructivePathResolution: action.destructivePathResolution === 'unavailable'
          ? 'unavailable'
          : (opts?.platform ?? process.platform) === process.platform
            ? 'host'
            : 'lexical',
      });
      if (cwdUnknown) return shellVerdict === 'auto-approve' ? 'prompt' : shellVerdict;
      if (action.cwd
        && !isInsideWorkspace(normalizeTarget(action.cwd, workspaceRoots), writableRoots, aliasFirmlinks)) {
        return shellVerdict === 'prompt-each-time' ? shellVerdict : 'prompt';
      }
      return shellVerdict;
    }
    case 'network':
      if (action.target && isInternalFetchTarget(action.target)) return 'prompt-each-time';
      return 'prompt';
    case 'other':
      return action.requireConsent ? 'prompt-each-time' : 'prompt';
    default:
      return 'prompt';
  }
}

const SAFE_READONLY_BINS: ReadonlySet<string> = new Set([
  'ls', 'pwd', 'echo', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'which',
  'type', 'date', 'whoami', 'hostname', 'uname', 'basename', 'dirname',
  'realpath', 'readlink', 'true', 'false', 'test', 'id', 'tty',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'tree', 'du', 'df', 'ps',
  'diff', 'cmp', 'sort', 'uniq', 'cut', 'tr', 'column', 'nl', 'tac',
  'jq', 'yq', 'base64', 'md5', 'md5sum', 'sha256sum', 'cksum',
]);

const DOTENV_FILE_READER_BINS: ReadonlySet<string> = new Set([
  'cat', 'head', 'tail', 'wc', 'stat', 'file', 'realpath', 'readlink',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'tree', 'du',
  'diff', 'cmp', 'sort', 'uniq', 'cut', 'tr', 'column', 'nl', 'tac',
  'jq', 'yq', 'base64', 'md5', 'md5sum', 'sha256sum', 'cksum', 'sed', 'date',
]);


const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'env', 'nohup', 'nice', 'ionice', 'stdbuf', 'timeout', 'time', 'command', 'builtin',
  'setsid', 'chrt', 'exec', 'watch', 'flock', 'taskset', 'prlimit', 'setarch',
  'unshare', 'nsenter', 'setpriv',
  'script', 'sg', 'unbuffer', 'busybox', 'arch', 'caffeinate',
]);

const SYSTEM_WRITE_PATH_PATTERNS: readonly RegExp[] = [
  /^\/(?:etc|proc|sys|dev|boot|root)(?:\/|$)/i,
  /^\/(?:bin|sbin|lib(?:32|64|exec)?)(?:\/|$)/i,
  /^\/usr\/(?!local(?:\/|$))(?:bin|sbin|lib(?:32|64|exec)?|share|include|libdata)(?:\/|$)/i,
  /^\/var\/(?:log|db|root)(?:\/|$)/i,
  /^\/(?:System|Library)(?:\/|$)/i,
  /^[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:[\\/]|$)/i,
  /^\/(?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:\/|$)/i,
];

function redirectionTargets(command: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s;&|()])(?:\d*|&|\*)>{1,2}\|?\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|<>()]+)/g;
  for (const m of command.matchAll(re)) {
    const t = m[1].replace(/['"]/g, '');
    if (t) out.push(t);
  }
  return out;
}

const UNPROVABLE_WRITE_TARGET = '\u0000unprovable-write-target';

function isArchiveExtraction(bin: string, args: readonly string[]): boolean {
  if (bin === 'unzip') {
    return !args.some((t) => /^-[a-zA-Z]*[ltvz]$/.test(t) && !t.startsWith('--'));
  }
  const oldStyle = tarOldStyleOptionWord(args);
  return (oldStyle?.includes('x') ?? false)
    || args.some((t) => t === '--extract' || t === '--get' || /^-[a-zA-Z]*x/.test(t));
}

function tarOldStyleOptionWord(args: readonly string[]): string | null {
  const first = args[0];
  if (!first || !/^[A-Za-z]+$/.test(first)) return null;
  return /[xctruAd]/.test(first) ? first : null;
}

function tarOldStyleValues(
  optionWord: string,
  operands: readonly string[],
  valueLetters: string,
  letter: string,
): string[] {
  const out: string[] = [];
  let oi = 0;
  for (const ch of optionWord) {
    if (!valueLetters.includes(ch)) continue;
    const value = operands[oi];
    oi += 1;
    if (ch === letter && value) out.push(value);
  }
  return out;
}

function shortClusterOption(
  token: string,
  next: string | undefined,
  valueLetters: string,
): { letter: string; value?: string; consumedNext: boolean } | null {
  if (!/^-[A-Za-z]/.test(token)) return null;
  const cluster = token.slice(1);
  for (let k = 0; k < cluster.length; k++) {
    const ch = cluster[k];
    if (!valueLetters.includes(ch)) continue;
    const attached = cluster.slice(k + 1);
    return attached.length > 0
      ? { letter: ch, value: attached, consumedNext: false }
      : { letter: ch, value: next, consumedNext: true };
  }
  return null;
}

const POWERSHELL_WRITE_CMDLETS: ReadonlyMap<
  string,
  { targets: 'first' | 'last' | 'all' | 'named'; sources?: boolean; pathIsSource?: boolean }
> =
  new Map([
    ['set-content', { targets: 'first' }],
    ['add-content', { targets: 'first' }],
    ['new-item', { targets: 'first' }],
    ['out-file', { targets: 'first' }],
    ['tee-object', { targets: 'first' }],
    ['export-csv', { targets: 'first' }],
    ['epcsv', { targets: 'first' }],
    ['export-clixml', { targets: 'first' }],
    ['export-alias', { targets: 'first' }],
    ['epal', { targets: 'first' }],
    ['export-console', { targets: 'first' }],
    ['export-startlayout', { targets: 'first' }],
    ['export-binarymilog', { targets: 'first' }],
    ['start-transcript', { targets: 'first' }],
    ['save-help', { targets: 'first' }],
    ['compress-archive', { targets: 'last', pathIsSource: true }],
    ['expand-archive', { targets: 'last', pathIsSource: true }],
    ['export-certificate', { targets: 'last', pathIsSource: true }],
    ['export-pfxcertificate', { targets: 'last', pathIsSource: true }],
    ['invoke-webrequest', { targets: 'named' }],
    ['iwr', { targets: 'named' }],
    ['invoke-restmethod', { targets: 'named' }],
    ['irm', { targets: 'named' }],
    ['clear-content', { targets: 'first' }],
    ['set-itemproperty', { targets: 'first' }],
    ['set-item', { targets: 'first' }],
    ['set-acl', { targets: 'first' }],
    ['set-authenticodesignature', { targets: 'first' }],
    ['ac', { targets: 'first' }],
    ['clc', { targets: 'first' }],
    ['ni', { targets: 'first' }],
    ['sc', { targets: 'first' }],
    ['si', { targets: 'first' }],
    ['sp', { targets: 'first' }],
    ['new-itemproperty', { targets: 'all' }],
    ['np', { targets: 'all' }],
    ['copy-itemproperty', { targets: 'all' }],
    ['cpp', { targets: 'all' }],
    ['move-itemproperty', { targets: 'all' }],
    ['mp', { targets: 'all' }],
    ['rename-itemproperty', { targets: 'all' }],
    ['rnp', { targets: 'all' }],
    ['copy-item', { targets: 'last', pathIsSource: true }],
    ['cpi', { targets: 'last', pathIsSource: true }],
    ['copy', { targets: 'last', pathIsSource: true }],
    ['move-item', { targets: 'last', sources: true, pathIsSource: true }],
    ['mi', { targets: 'last', sources: true, pathIsSource: true }],
    ['move', { targets: 'last', sources: true, pathIsSource: true }],
    ['rename-item', { targets: 'first', sources: true }],
    ['rni', { targets: 'first', sources: true }],
    ['ren', { targets: 'first', sources: true }],
    ['remove-item', { targets: 'all' }],
    ['ri', { targets: 'all' }],
    ['rd', { targets: 'all' }],
    ['remove-itemproperty', { targets: 'all' }],
    ['rp', { targets: 'all' }],
    ['clear-item', { targets: 'all' }],
    ['cli', { targets: 'all' }],
    ['clear-itemproperty', { targets: 'all' }],
    ['clp', { targets: 'all' }],
  ]);

const POWERSHELL_TARGET_PARAMS: readonly string[] = [
  '-path', '-literalpath', '-lp', '-pspath', '-destination', '-filepath', '-newname',
  '-destinationpath', '-outputdirectory',
  '-outfile',
];

const POWERSHELL_PATH_PARAMS: readonly string[] = ['-path', '-literalpath', '-lp', '-pspath'];

const POWERSHELL_LITERAL_PATH_PARAMS: readonly string[] = ['-literalpath', '-lp', '-pspath'];

const POWERSHELL_WILDCARD = /[*?[]/;

const GLOB_WRITE_TARGET_PREFIX = '\u0000glob:';

function markGlobWriteTarget(value: string): string {
  return POWERSHELL_WILDCARD.test(value) ? GLOB_WRITE_TARGET_PREFIX + value : value;
}

function stripGlobWriteMarker(target: string): string {
  return target.startsWith(GLOB_WRITE_TARGET_PREFIX)
    ? target.slice(GLOB_WRITE_TARGET_PREFIX.length)
    : target;
}

const WILDCARD_IN_DRIVE_QUALIFIER = /^[^\\/:]*[*?[][^\\/:]*:/;

const POWERSHELL_COMMON_VALUE_PARAMS: readonly string[] = [
  '-erroraction', '-ea', '-warningaction', '-wa', '-informationaction', '-ia', '-infa',
  '-progressaction', '-proga', '-errorvariable', '-ev', '-warningvariable', '-wv',
  '-informationvariable', '-iv', '-outvariable', '-ov', '-outbuffer', '-ob',
  '-pipelinevariable', '-pv',
];

const POWERSHELL_VALUE_PARAMS: readonly string[] = [
  ...POWERSHELL_COMMON_VALUE_PARAMS,
  '-encoding', '-value', '-itemtype', '-name', '-filter', '-include', '-exclude',
  '-width', '-delimiter', '-stream', '-credential', '-type', '-propertytype',
  '-fromsession', '-tosession', '-totalcount', '-tail',
  '-stackname',
  '-aclobject', '-securitydescriptor', '-centralaccesspolicy',
  '-includechain', '-hashalgorithm', '-timestampserver', '-sourcepathorextension', '-content',
  '-inputobject', '-cert', '-certificate', '-module', '-compressionlevel', '-password',
  '-usequotes', '-quotefields', '-usiculture', '-fullyqualifiedmodule',
  '-uri', '-method', '-headers', '-body', '-contenttype', '-useragent', '-timeoutsec',
  '-maximumredirection', '-maximumretrycount', '-retryintervalsec', '-proxy',
  '-proxycredential', '-sessionvariable', '-websession', '-form', '-infile',
  '-transferencoding', '-authentication', '-token', '-certificatethumbprint',
  '-statuscodevariable', '-responseheadersvariable', '-connectiontimeoutseconds',
  '-operationtimeoutseconds', '-httpversion',
];

const POWERSHELL_SWITCH_PARAMS: readonly string[] = [
  '-verbose', '-vb', '-debug', '-db', '-whatif', '-wi', '-confirm', '-cf',
  '-force', '-recurse', '-passthru', '-nonewline', '-noclobber', '-append', '-container',
  '-usetransaction', '-asbytestream', '-raw', '-wait', '-followsymlink', '-nooverwrite',
  '-notypeinformation', '-nonewwindow',
  '-usebasicparsing', '-usedefaultcredentials', '-skipcertificatecheck', '-skiphttperrorcheck',
  '-skipheadervalidation', '-allowunencryptedauthentication', '-noproxy', '-resume',
  '-preserveauthorizationonredirect', '-disablekeepalive', '-allowinsecureredirect',
];

const POWERSHELL_DYNAMIC_TARGET = /\$/;

function isPowerShellExpressionToken(token: string): boolean {
  if (!/^(?:@?\(|\[)/.test(token)) return false;
  const opens = (token.match(/[([]/g) ?? []).length;
  const closes = (token.match(/[)\]]/g) ?? []).length;
  return opens !== closes || token.includes('::') || /[)\]]$/.test(token);
}

const POWERSHELL_SPLAT_TOKEN = /^@[A-Za-z_{]/;

function powerShellWriteTargets(bin: string, args: string[]): string[] | null {
  const targets = powerShellWriteTargetOperands(bin, args);
  if (targets === null) return null;
  if (args.some((t) => isPowerShellExpressionToken(t) || POWERSHELL_SPLAT_TOKEN.test(t))) {
    return [UNPROVABLE_WRITE_TARGET];
  }
  return targets.map((t) => {
    return POWERSHELL_DYNAMIC_TARGET.test(stripGlobWriteMarker(t)) ? UNPROVABLE_WRITE_TARGET : t;
  });
}

interface PowerShellOperand { raw: string; literal: boolean }

type PowerShellParamRole =
  | { role: 'switch' }
  | { role: 'value' }
  | { role: 'target'; literal: boolean }
  | { role: 'source'; literal: boolean };

function powerShellParamRole(
  candidates: readonly string[],
  spec: { pathIsSource?: boolean },
): PowerShellParamRole | null {
  if (candidates.length === 0) return null;
  const roles = candidates.map((param): PowerShellParamRole => {
    if (POWERSHELL_SWITCH_PARAMS.includes(param)) return { role: 'switch' };
    const literal = POWERSHELL_LITERAL_PATH_PARAMS.includes(param);
    if (spec.pathIsSource === true && POWERSHELL_PATH_PARAMS.includes(param)) {
      return { role: 'source', literal };
    }
    return POWERSHELL_TARGET_PARAMS.includes(param) ? { role: 'target', literal } : { role: 'value' };
  });
  const first = roles[0];
  const literalOf = (r: PowerShellParamRole): boolean | undefined =>
    r.role === 'target' || r.role === 'source' ? r.literal : undefined;
  return roles.every((r) => r.role === first.role && literalOf(r) === literalOf(first))
    ? first
    : null;
}

function powerShellWriteTargetOperands(bin: string, args: string[]): string[] | null {
  const spec = POWERSHELL_WRITE_CMDLETS.get(bin);
  if (!spec) return null;
  const named: string[] = [];
  const operands: PowerShellOperand[] = [];
  const expand = (op: PowerShellOperand): string[] =>
    splitPowerShellPathList(op.raw).map((v) => (op.literal ? v : markGlobWriteTarget(v)));
  let operandOrderUnprovable = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('-')) {
      const name = token.split(/[:=]/)[0].toLowerCase();
      const attached = token.length > name.length;
      const known = [
        ...POWERSHELL_TARGET_PARAMS, ...POWERSHELL_VALUE_PARAMS, ...POWERSHELL_SWITCH_PARAMS,
      ];
      const candidates = known.includes(name)
        ? [name]
        : name.length >= 2 ? known.filter((p) => p.startsWith(name)) : [];
      const paramRole = powerShellParamRole(candidates, spec);
      if (paramRole === null) {
        if (attached) {
          named.push(...expand({ raw: token.slice(name.length + 1), literal: false }));
          continue;
        }
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('-')) operandOrderUnprovable = true;
        continue;
      }
      if (paramRole.role === 'switch') continue;
      const pathIsSourceHere = paramRole.role === 'source';
      const isTarget = paramRole.role === 'target';
      const literal = paramRole.role === 'value' ? false : paramRole.literal;
      if (attached) {
        const value = token.slice(name.length + 1);
        if (isTarget) named.push(...expand({ raw: value, literal }));
        else if (pathIsSourceHere) operands.push({ raw: value, literal });
        continue;
      }
      if (!isTarget && !pathIsSourceHere) {
        const value = args[i + 1];
        if (value !== undefined && !value.startsWith('-')) i++;
        continue;
      }
      const { value, last } = absorbPowerShellCommaList(args, i + 1);
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
        if (isTarget) named.push(UNPROVABLE_WRITE_TARGET);
        continue;
      }
      if (isTarget) named.push(...expand({ raw: value, literal }));
      else operands.push({ raw: value, literal });
      i = last;
      continue;
    }
    const { value, last } = absorbPowerShellCommaList(args, i);
    operands.push({ raw: value, literal: false });
    i = last;
  }
  if (named.length > 0) {
    return spec.sources || spec.targets === 'all'
      ? [...named, ...operands.flatMap(expand)]
      : named;
  }
  if (spec.targets === 'named') return operandOrderUnprovable ? [UNPROVABLE_WRITE_TARGET] : [];
  if (operands.length === 0) return [];
  if (spec.targets === 'all' || operandOrderUnprovable) return operands.flatMap(expand);
  if (spec.targets === 'first') return spec.sources ? operands.flatMap(expand) : expand(operands[0]);
  if (operands.length >= 2) {
    return spec.sources ? operands.flatMap(expand) : expand(operands[operands.length - 1]);
  }
  return spec.sources ? [...operands.flatMap(expand), '.'] : ['.'];
}

function splitPowerShellPathList(token: string): string[] {
  if (!token.includes(',')) return [token];
  const parts = token.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  return parts.length > 0 ? parts : [token];
}

function absorbPowerShellCommaList(args: string[], start: number): { value: string; last: number } {
  let value = args[start] ?? '';
  let last = start;
  while (last + 1 < args.length) {
    const next = args[last + 1];
    if (next.startsWith('-')) break;
    if (!value.endsWith(',') && !next.startsWith(',')) break;
    value += next;
    last += 1;
  }
  return { value, last };
}

function stripFileSystemQualifier(target: string): string {
  const m = /^(?:[\w.]+[\\/])*filesystem::/i.exec(target);
  return m ? target.slice(m[0].length) : target;
}

function powerShellOutFileTargets(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const attached = /^-outfile[:=](.+)$/i.exec(args[i]);
    if (attached) { out.push(attached[1]); continue; }
    if (!/^-outfile$/i.test(args[i])) continue;
    const value = args[i + 1];
    out.push(value !== undefined && !value.startsWith('-') ? value : UNPROVABLE_WRITE_TARGET);
    i++;
  }
  return out;
}

const POWERSHELL_DOTNET_STATIC_FILE_WRITES = new Set([
  'appendallbytes', 'appendallbytesasync', 'appendalllines', 'appendalllinesasync',
  'appendalltext', 'appendalltextasync', 'copy', 'create', 'createhardlink',
  'createsymboliclink', 'createtext', 'decrypt', 'delete', 'encrypt', 'move', 'open',
  'openhandle', 'openwrite', 'replace', 'setaccesscontrol', 'setattributes',
  'setcreationtime', 'setcreationtimeutc', 'setlastaccesstime', 'setlastaccesstimeutc',
  'setlastwritetime', 'setlastwritetimeutc', 'setunixfilemode', 'writeallbytes',
  'writeallbytesasync', 'writealllines', 'writealllinesasync', 'writealltext',
  'writealltextasync',
]);

const POWERSHELL_DOTNET_STATIC_DIRECTORY_WRITES = new Set([
  'createdirectory', 'createsymboliclink', 'createtempsubdirectory', 'delete', 'move',
  'setaccesscontrol', 'setcreationtime', 'setcreationtimeutc', 'setlastaccesstime',
  'setlastaccesstimeutc', 'setlastwritetime', 'setlastwritetimeutc',
]);

const POWERSHELL_DOTNET_FILEINFO_INSTANCE_WRITES = new Set([
  'appendtext', 'copyto', 'create', 'createassymboliclink', 'createtext', 'decrypt',
  'delete', 'encrypt', 'moveto', 'open', 'openwrite', 'replace', 'setaccesscontrol',
]);

const POWERSHELL_DOTNET_DIRECTORYINFO_INSTANCE_WRITES = new Set([
  'create', 'createassymboliclink', 'createsubdirectory', 'delete', 'moveto',
  'setaccesscontrol',
]);

const POWERSHELL_DOTNET_INSTANCE_WRITE_PROPERTIES = new Set([
  'attributes', 'creationtime', 'creationtimeutc', 'isreadonly', 'lastaccesstime',
  'lastaccesstimeutc', 'lastwritetime', 'lastwritetimeutc', 'unixfilemode',
]);

function closingPowerShellCallParen(text: string, opening: number): number | null {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = opening; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (quote === '"' && ch === '`' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return i;
  }
  return null;
}

function powerShellDotNetWriteTargets(segment: string): string[] {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote !== null) {
      if (quote === '"' && ch === '`' && i + 1 < segment.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && segment[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`' && i + 1 < segment.length) {
      i += 1;
      continue;
    }
    if (ch !== '[') continue;
    const expression = segment.slice(i);
    const call = /^\[(?:system\.)?io\.(file|directory)\]\s*::\s*([a-z][a-z0-9]*)\s*\(/i
      .exec(expression);
    if (call) {
      const methods = call[1].toLowerCase() === 'file'
        ? POWERSHELL_DOTNET_STATIC_FILE_WRITES
        : POWERSHELL_DOTNET_STATIC_DIRECTORY_WRITES;
      if (methods.has(call[2].toLowerCase())) return [UNPROVABLE_WRITE_TARGET];
      i += call[0].length - 1;
      continue;
    }

    const constructor = /^\[(?:system\.)?io\.(fileinfo|directoryinfo)\]\s*::\s*new\s*\(/i
      .exec(expression);
    if (!constructor) continue;
    const closing = closingPowerShellCallParen(segment, i + constructor[0].length - 1);
    if (closing === null) return [UNPROVABLE_WRITE_TARGET];
    const tail = segment.slice(closing + 1);
    const memberCall = /^\s*\)*\s*\.\s*([a-z][a-z0-9]*)\s*\(/i.exec(tail);
    const instanceMethods = constructor[1].toLowerCase() === 'fileinfo'
      ? POWERSHELL_DOTNET_FILEINFO_INSTANCE_WRITES
      : POWERSHELL_DOTNET_DIRECTORYINFO_INSTANCE_WRITES;
    if (memberCall && instanceMethods.has(memberCall[1].toLowerCase())) {
      return [UNPROVABLE_WRITE_TARGET];
    }
    const propertyWrite = /^\s*\)*\s*\.\s*([a-z][a-z0-9]*)\s*=/i.exec(tail);
    if (propertyWrite && POWERSHELL_DOTNET_INSTANCE_WRITE_PROPERTIES.has(
      propertyWrite[1].toLowerCase(),
    )) return [UNPROVABLE_WRITE_TARGET];
  }
  return [];
}

function argumentWriteTargets(tokens: string[]): string[] {
  const bin = executableName(tokens[0] ?? '');
  const args = tokens.slice(1);
  const operands = positionalOperands(args);
  const powerShell = powerShellWriteTargets(bin, args);
  if (powerShell) return powerShell;
  if (bin === 'tee' || bin === 'sponge') return operands;
  if (bin === 'cp' || bin === 'mv' || bin === 'install' || bin === 'rsync' || bin === 'ln') {
    if (bin === 'install' && args.some((t) => t === '--directory' || /^-[a-zA-Z]*d/.test(t))) {
      return operands;
    }
    if (bin !== 'rsync') {
      const valueLetters = bin === 'install' ? 'tSmog' : 'tS';
      for (let i = 0; i < args.length; i++) {
        const t = args[i];
        if (t === '--target-directory') {
          const dir = args[i + 1];
          return dir ? [dir] : [UNPROVABLE_WRITE_TARGET];
        }
        const attached = /^--target-directory=(.+)$/.exec(t);
        if (attached) return [attached[1]];
        const cluster = shortClusterOption(t, args[i + 1], valueLetters);
        if (!cluster) continue;
        if (cluster.consumedNext) i++;
        if (cluster.letter !== 't') continue;
        return cluster.value ? [cluster.value] : [UNPROVABLE_WRITE_TARGET];
      }
    }
    if (bin === 'mv') return operands;
    return operands.length >= 2 ? [operands[operands.length - 1]] : [];
  }
  if (/^(?:rm|unlink|shred|srm)$/.test(bin)) {
    const out: string[] = [];
    let optionsEnded = false;
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      if (!optionsEnded) {
        if (t === '--') { optionsEnded = true; continue; }
        if (bin === 'shred' && /^(?:-n|--iterations|-s|--size|--random-source)$/.test(t)) { i++; continue; }
        if (t.startsWith('-') && t !== '-') {
          const attached = powerShellLocationAttachedTarget(t);
          if (attached !== undefined) out.push(attached);
          continue;
        }
      }
      out.push(t);
    }
    return out;
  }
  if (bin === 'del' || bin === 'erase') {
    const out: string[] = [];
    for (const t of args) {
      if (/^\/[a-zA-Z](?::|$)/.test(t)) continue;
      const attached = powerShellLocationAttachedTarget(t);
      if (attached !== undefined) { out.push(attached); continue; }
      if (t.startsWith('-') && t !== '-') continue;
      out.push(t);
    }
    return out;
  }
  if (bin === 'dd') {
    return tokens.slice(1).flatMap((t) => {
      const m = /^of=(.+)$/i.exec(t);
      return m ? [m[1]] : [];
    });
  }
  if (bin === 'truncate') {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      if (t === '-s' || t === '--size' || t === '-r' || t === '--reference') { i++; continue; }
      if (t.startsWith('-')) continue;
      out.push(t);
    }
    return out;
  }
  if (bin === 'touch' || bin === 'mkdir' || bin === 'rmdir') {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      if (/^(?:-r|--reference|-d|--date|-t|-m|--mode)$/.test(t)) { i++; continue; }
      if (t.startsWith('-')) {
        const attached = powerShellLocationAttachedTarget(t);
        if (attached !== undefined) out.push(attached);
        continue;
      }
      out.push(t);
    }
    return out;
  }
  if (bin === 'sed' || bin === 'perl' || bin === 'ruby' || /^(?:gawk|awk)$/.test(bin)) {
    const inPlace = args.some((t) => /^-{1,2}i/.test(t) || /^-[a-zA-Z]*i/.test(t));
    if (!inPlace) return [];
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      if (/^(?:-e|--expression|-f|--file)$/.test(t)) { i++; continue; }
      if (t.startsWith('-')) continue;
      out.push(t);
    }
    return out;
  }
  if (bin === 'tar' || bin === 'unzip' || bin === 'curl' || bin === 'wget') {
    const out: string[] = [];
    if (bin === 'curl' || bin === 'wget') out.push(...powerShellOutFileTargets(args));
    const tarOldStyle = bin === 'tar' ? tarOldStyleOptionWord(args) : null;
    if (bin === 'tar' && (args.some((t) => t === '--absolute-names' || /^-[A-Za-z]*P/.test(t))
      || (tarOldStyle?.includes('P') ?? false))) {
      return [UNPROVABLE_WRITE_TARGET];
    }
    const never = /(?!)/;
    const longFlags = bin === 'tar' ? /^--directory$/
      : bin === 'unzip' ? never
        : bin === 'curl' ? /^(?:--output|--output-dir)$/
          : /^(?:--output-document|--directory-prefix)$/;
    const longAttached = bin === 'tar' ? /^--directory=(.+)$/
      : bin === 'unzip' ? never
        : bin === 'curl' ? /^(?:--output=|--output-dir=)(.+)$/
          : /^(?:--output-document=|--directory-prefix=)(.+)$/;
    const targetLetters = bin === 'tar' ? 'C' : bin === 'unzip' ? 'd' : bin === 'curl' ? 'o' : 'OPo';
    const valueLetters = bin === 'tar' ? 'CfTXbIKNLVgF'
      : bin === 'unzip' ? 'dOPx'
        : bin === 'curl' ? 'odFHuAebcCDEKTUwxyYzmMQ'
          : 'OPoitTwQARDeUBI';
    if (tarOldStyle) {
      out.push(...tarOldStyleValues(tarOldStyle, positionalOperands(args.slice(1)), valueLetters, 'C'));
    }
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      if (longFlags.test(t)) { const v = args[i + 1]; if (v) out.push(v); i++; continue; }
      const m = longAttached.exec(t);
      if (m) { out.push(m[1]); continue; }
      const cluster = shortClusterOption(t, args[i + 1], valueLetters);
      if (!cluster) continue;
      if (cluster.consumedNext) i++;
      if (targetLetters.includes(cluster.letter) && cluster.value) out.push(cluster.value);
    }
    if (out.length === 0) {
      const curlWritesCwd = bin === 'curl'
        && args.some((t) => /^--remote-name(?:-all)?$/.test(t)
          || (/^-[A-Za-z]/.test(t) && !t.startsWith('--') && t.slice(1).includes('O')));
      const wgetWritesCwd = bin === 'wget'
        && !args.some((t) => /^--output-document(?:=|$)/.test(t));
      if (curlWritesCwd || wgetWritesCwd) return ['.'];
    }
    if (out.length === 0 && (bin === 'tar' || bin === 'unzip') && isArchiveExtraction(bin, args)) {
      return ['.'];
    }
    return out;
  }
  if (/^(?:chmod|chown|chgrp|chflags|chattr|setfacl)$/.test(bin)) {
    const out: string[] = [];
    const specFromReference = args.some((t) => /^--reference(?:=|$)/.test(t));
    let needsSpec = bin !== 'setfacl' && !specFromReference;
    let optionsEnded = false;
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      if (!optionsEnded) {
        if (t === '--') { optionsEnded = true; continue; }
        if (/^(?:--reference|--from)$/.test(t)) { i++; continue; }
        if (bin === 'setfacl' && /^(?:-m|-x|-M|-X|--modify|--remove|--set|--restore)$/.test(t)) { i++; continue; }
        const isSpecWord = needsSpec && (
          (bin === 'chmod' && /^(?:[0-7]{1,4}|[-+=][rwxXstugo]+|[ugoa]*[-+=][rwxXstugo]*)$/.test(t))
          || (bin === 'chattr' && /^[-+=][a-zA-Z]+$/.test(t)));
        if (isSpecWord) { needsSpec = false; continue; }
        if (t.startsWith('-')) continue;
      }
      if (needsSpec) { needsSpec = false; continue; }
      out.push(t);
    }
    return out;
  }
  return [];
}

const SAFE_DEVICE_PATH = /^\/dev\/(?:null|zero|full|random|urandom|std(?:in|out|err)|tty|fd\/\d+)$/i;

const PROTECTED_PROVIDER_REGISTRY_ROOT =
  /^(?:HK(?:LM|CR|U|CC|PD)|HKEY_(?:LOCAL_MACHINE|CLASSES_ROOT|USERS|CURRENT_CONFIG|PERFORMANCE_DATA))(?::|[\\/]|$)/i;
const PROTECTED_CERT_STORE_ROOT = /^LocalMachine(?:\/|$)/i;

const POWERSHELL_PROVIDER_QUALIFIER = /^(?:[\w.]+[\\/])*(registry|certificate|filesystem)::/i;

function isProtectedProviderPath(target: string): boolean {
  if (typeof target !== 'string' || target.length === 0) return false;
  const raw = target.replace(/^['"]|['"]$/g, '');
  const qualifier = POWERSHELL_PROVIDER_QUALIFIER.exec(raw);
  const body = qualifier ? raw.slice(qualifier[0].length) : raw;
  const fwd = toForwardSlashes(body);
  if (PROTECTED_PROVIDER_REGISTRY_ROOT.test(body)) return true;
  const drive = /^Cert:\//i.exec(fwd);
  if (drive) return PROTECTED_CERT_STORE_ROOT.test(fwd.slice(drive[0].length));
  if (qualifier && qualifier[1].toLowerCase() === 'certificate') {
    return PROTECTED_CERT_STORE_ROOT.test(fwd);
  }
  return false;
}

export function isProtectedSystemPath(rawTarget: string): boolean {
  if (typeof rawTarget !== 'string' || rawTarget.length === 0) return false;
  if (isProtectedProviderPath(rawTarget)) return true;
  const qualifier = POWERSHELL_PROVIDER_QUALIFIER.exec(rawTarget.replace(/^['"]|['"]$/g, ''));
  const target = qualifier ? rawTarget.slice(qualifier[0].length) : rawTarget;
  if (target.length === 0) return false;
  if (SAFE_DEVICE_PATH.test(toForwardSlashes(target))) return false;
  const fwd = toForwardSlashes(target)
    .replace(/^\/+[?.]\/UNC\//i, '//')
    .replace(/^\/+[?.]\/(?=[A-Za-z]:)/, '');
  return SYSTEM_WRITE_PATH_PATTERNS.some((re) => re.test(fwd));
}

const RG_EXECUTABLE_OPTIONS = /(?:^|\s)--(?:pre|pager|hostname-bin)$/;

function stripDataLiterals(command: string): string {
  const QUOTED = String.raw`(?:"[^"]*"|'[^']*')`;
  const EXECUTABLE_INSIDE_QUOTES = /\$|`|<\(|>\(/;
  const maskUnlessCredential = (prefix: string, literal: string): string => (
    isSensitiveCredentialPath(literal) || EXECUTABLE_INSIDE_QUOTES.test(literal)
      ? `${prefix}${literal}`
      : `${prefix}DATA`
  );
  return command
    .replace(
      new RegExp(String.raw`(^|[\s;&|(])([A-Za-z_]\w*)=(${QUOTED})`, 'g'),
      (_m, sep: string, name: string, literal: string) => {
        const referenced = new RegExp(String.raw`\$\{?${name}\b`).test(command);
        if (referenced) return `${sep}${name}=${literal}`;
        if (ENV_EXECUTION_NAME.test(name)) return `${sep}${name}=${literal}`;
        return maskUnlessCredential(`${sep}${name}=`, literal);
      },
    )
    .replace(
      new RegExp(String.raw`(\s(?:-m|--message|--body|--title)(?:=|\s+))(${QUOTED})`, 'g'),
      (_m, prefix: string, literal: string) => maskUnlessCredential(prefix, literal),
    )
    .replace(
      new RegExp(String.raw`(\b(?:grep|egrep|fgrep|rg|ag)\b(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+)(${QUOTED})`, 'g'),
      (_m, prefix: string, literal: string) => (
        /(?:^|\s)(?:-[a-zA-Z]*f|--[\w-]*(?:file|from))$/.test(prefix.trimEnd())
          || RG_EXECUTABLE_OPTIONS.test(prefix.trimEnd())
          || EXECUTABLE_INSIDE_QUOTES.test(literal)
          ? `${prefix}${literal}`
          : `${prefix}DATA`
      ),
    );
}

type CommandScanPattern = Pick<RegExp, 'test'>;

function ghAuthShowsToken(command: string): boolean {
  const heads = /(?:^|[\s|&;(\/])gh\s+auth\s+[a-z][\w-]*/g;
  const boundary = /[|;&\n]/g;
  const flags = /[^|;&\n]*?\s(?:--show-token(?:$|[\s=|&;)])|-(?=[a-zA-Z]*t)[a-zA-Z]+(?:=[^\s|;&]*)?(?![\w-]))/y;
  let scannedUntil = -1;
  let head: RegExpExecArray | null;
  while ((head = heads.exec(command))) {
    const argsStart = heads.lastIndex;
    heads.lastIndex = head.index + 1;
    if (argsStart <= scannedUntil) continue;
    flags.lastIndex = argsStart;
    if (flags.test(command)) return true;
    boundary.lastIndex = argsStart;
    scannedUntil = boundary.exec(command)?.index ?? command.length;
  }
  return false;
}

const CREDENTIAL_ALWAYS_ASK_PATTERNS: readonly CommandScanPattern[] = [
  { test: ghAuthShowsToken },
  /(?:^|[\s|&;(\/])gh\s+auth\s+token\b/,
  ...SENSITIVE_CREDENTIAL_PATH_PATTERNS,
  /\bsecurity\s+(?:find|dump|export|add)-/,
  /\$\{?[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|APIKEY|_PAT)[A-Za-z0-9_]*\}?/i,
];

const ALWAYS_ASK_PATTERNS: readonly CommandScanPattern[] = [
  /\b(?:sudo|doas|runuser)\b/,
  ...CREDENTIAL_ALWAYS_ASK_PATTERNS,
  /(?:^|[\n|&;(]\s*|\b(?:sudo|doas|xargs|nohup|setsid|env|command|exec|time|timeout|nice|ionice|stdbuf|chrt|builtin|watch|flock)\s+(?:-\S+\s+)*)su\b(?![\w.-])/,
  /(?:^|[\n|&;(]\s*|\b(?:sudo|doas|xargs|nohup|setsid|env|command|exec|time|timeout|nice|ionice|stdbuf|chrt|builtin|watch|flock|unshare|nsenter|setpriv)\s+(?:-\S+\s+)*)chroot\b(?![\w.-])/,
  /\b(?:mkfs|fdisk|dd)\b/,
  /(?:^|\s)>\s*\/dev\/[sh]d/,
  /\b(?:shutdown|reboot|halt|poweroff)\b/,
  /\b(?:Restart|Stop|Suspend)-Computer\b/i,
  /:\s*\(\s*\)\s*\{.*\|.*&.*\}/,
  /\bchmod\b[^|;&]*\s(?:-R\s+)?[0-7]*7{2,3}\b/,
  /\bchmod\b[^|;&]*\s[ugoa]*[oa][ugoa]*[-+=][^\s]*w/,
];

const ENV_VARS_EXECUTING_THEIR_VALUE = 'LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_[A-Z_]+'
  + '|(?:[A-Z][A-Z0-9_]*)?PAGER|GIT_SSH(?:_COMMAND)?|GIT_PROXY_COMMAND|GIT_ALLOW_PROTOCOL'
  + '|GIT_PROTOCOL_FROM_USER|GIT_EXTERNAL_DIFF|GIT_CONFIG_(?:GLOBAL|SYSTEM|VALUE_\\d+)|BASH_ENV'
  + '|PROMPT_COMMAND|PS4|PERL5LIB|PYTHONPATH|PYTHONSTARTUP|PYTHONINSPECT|NODE_OPTIONS'
  + '|(?:[A-Z][A-Z0-9_]*)?EDITOR|VISUAL'
  + '|RUBYOPT|PATH';
const ENV_VARS_REDIRECTING_TOOL_SETTINGS = 'GIT_CONFIG_PARAMETERS|GIT_(?:COMMON_)?DIR|GIT_WORK_TREE|GIT_EXEC_PATH'
  + '|GIT_TEST_FSMONITOR|(?:GIT|SSH)_ASKPASS'
  + '|HOME|XDG_CONFIG_HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|(?:LOCAL)?APPDATA|(?:Local)?AppData'
  + '|RIPGREP_CONFIG_PATH|CURL_HOME|GH_CONFIG_DIR|DEVELOPER_DIR|SHELL|ZDOTDIR|GCONV_PATH'
  + '|LESS(?:OPEN|KEY(?:IN)?(?:_SYSTEM)?|KEY_CONTENT(?:_SYSTEM)?)?|MORE'
  + '|OPENSSL_(?:CONF(?:_INCLUDE)?|ENGINES|MODULES)'
  + '|MAGICK_(?:HOME|CONFIGURE_PATH|(?:CODER|FILTER)_MODULE_PATH)'
  + '|PYTHON(?:HOME|USERBASE|PYCACHEPREFIX|WARNINGS)'
  + '|TCL_LIBRARY|TCLLIBPATH|TCL\\d+_\\d+_TM_PATH|DOTDIR'
  + '|SSLKEYLOGFILE';
const ENV_VARS_WRITING_GIT_TRACE = 'GIT_TRACE2?(?:_[A-Z0-9_]+)?';
const NON_FILE_GIT_TRACE_VALUE = '(?:0|1|2|[tT][rR][uU][eE]|[fF][aA][lL][sS][eE])?(?:$|[\\s|&;)])';
const ENV_EXECUTION_ASSIGNMENT = new RegExp(
  `(?:^|[\\s|&;(])(?:(?:${ENV_VARS_EXECUTING_THEIR_VALUE}|${ENV_VARS_REDIRECTING_TOOL_SETTINGS})=|(?:${ENV_VARS_WRITING_GIT_TRACE})=(?!${NON_FILE_GIT_TRACE_VALUE}))`,
);
const ENV_EXECUTION_NAME = new RegExp(`^(?:${ENV_VARS_EXECUTING_THEIR_VALUE})$`);

const REVIEW_REQUIRED_PATTERNS: readonly RegExp[] = [
  /\brm\b[^|;&]*(?:\s-\w*[rRfF]|\s--(?:recursive|force|dir))/,
  /\bfind\b[^|;&]*\s-delete\b/,

  ENV_EXECUTION_ASSIGNMENT,
  /\bgit\b[^|;&]*\bpush\b[^|;&]*(?:--force\b|--force-with-lease\b|\s-f\b|\+)/,
  /\bgit\b[^|;&]*\breset\b[^|;&]*--hard/,
  /\bgit\b[^|;&]*\bclean\b[^|;&]*\s-\w*f/,
];

const COMMAND_SUBSTITUTION = /\$\(|`|[<>]\(/;

function stripExpansions(s: string): string {
  return s
    .replace(/\$\{[^}]*\}/g, '')
    .replace(/\$\d+/g, '');
}

const SUBSTITUTION_EXPANSION = /\$\{[^}]*[-+=:?/#%^,!*@][^}]*\}/;

const BRACE_EXPANSION = /\{[^}]*(?:,|\.\.)[^}]*\}/;

function substituteDefaults(s: string): string {
  return s.replace(/\$\{[A-Za-z0-9_]*:?[-+=]([^}]*)\}/g, '$1');
}

const OUTPUT_REDIRECTION = /(?<!-)>>?(?!&)/;

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse', 'describe',
  'blame', 'shortlog', 'tag', 'ls-files', 'cat-file', 'reflog',
  'whatchanged', 'grep', 'merge-base', 'rev-list', 'for-each-ref', 'show-ref',
  'name-rev', 'check-ignore', 'count-objects',
]);

function segmentHasSideEffectRedirectOrSubstitution(segment: string): boolean {
  const redirectScan = segment
    .replace(/'[^']*'|"[^"]*"/g, '')
    .replace(/(?:\d*|&)>{1,2}\s*\/dev\/(?:null|zero|full|random|urandom|tty)(?![\w/.-])/gi, '');
  return OUTPUT_REDIRECTION.test(redirectScan) || COMMAND_SUBSTITUTION.test(segment);
}

type TokenizedShellSegment = {
  tokens: string[];
  decoded?: Array<string | null>;
  unresolvedDecoded?: Array<string | null>;
};

function tokenizeWithDecoded(
  source: string,
  tokenizeOpts?: ShellQuoteOptions & { decodePosix?: boolean },
): TokenizedShellSegment {
  const segment = normalizeDollarQuotes(source, tokenizeOpts);
  const trackDecoded = tokenizeOpts?.decodePosix !== false
    && !tokenizeOpts?.powerShellQuotes
    && segment.includes('\\');
  const tokens: string[] = [];
  const decoded: Array<string | null> | undefined = trackDecoded ? [] : undefined;
  let unresolvedDecoded: Array<string | null> | undefined;
  let token = '';
  let decodedToken = '';
  let tokenStarted = false;
  let tokenExpands = false;
  let tokenSyntaxUnresolved = false;
  let endsWithDollar = false;
  let quote: "'" | '"' | null = null;
  let substitutionDepth = 0;
  const append = (text: string): void => {
    token += text;
    tokenStarted = true;
    endsWithDollar = text.endsWith('$');
  };
  const flush = (): void => {
    if (!tokenStarted) return;
    tokens.push(token);
    if (decoded) {
      if (!tokenExpands && !tokenSyntaxUnresolved) {
        decoded.push(decodedToken);
        unresolvedDecoded?.push(null);
      } else {
        decoded.push(null);
        if (tokenExpands && !tokenSyntaxUnresolved && decodedToken !== token) {
          if (!unresolvedDecoded) unresolvedDecoded = new Array<string | null>(tokens.length - 1).fill(null);
          unresolvedDecoded.push(decodedToken);
        } else {
          unresolvedDecoded?.push(null);
        }
      }
    }
    token = '';
    decodedToken = '';
    tokenStarted = false;
    tokenExpands = false;
    tokenSyntaxUnresolved = false;
    endsWithDollar = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    if (char === '\\' && quote !== "'" && i + 1 < segment.length) {
      const next = segment[i + 1];
      append(char + next);
      if (decoded) {
        if (substitutionDepth > 0) {
          tokenExpands = true;
          decodedToken += char + next;
        } else if (quote === '"') {
          if (next === '"' || next === '\\' || next === '$' || next === '`') decodedToken += next;
          else if (next !== '\n') decodedToken += char + next;
        } else if (next !== '\n') {
          decodedToken += next;
        }
      }
      i++;
      continue;
    }
    if (quote) {
      if (tokenizeOpts?.powerShellQuotes && quote === '"' && char === '`' && i + 1 < segment.length) {
        append(char + segment[i + 1]);
        i++;
        continue;
      }
      if (char === quote) quote = null;
      else {
        append(char);
        if (decoded) {
          if (quote === '"' && (char === '$' || char === '`')) tokenExpands = true;
          decodedToken += char;
        }
      }
      tokenStarted = true;
      continue;
    }
    if ((char === '$' || char === '<') && segment[i + 1] === '(') {
      append(`${char}(`);
      if (decoded) decodedToken += `${char}(`;
      tokenExpands = true;
      substitutionDepth += 1;
      i++;
      continue;
    }
    if (substitutionDepth > 0) {
      append(char);
      if (decoded) decodedToken += char;
      tokenExpands = true;
      if (char === '(') substitutionDepth += 1;
      else if (char === ')') substitutionDepth -= 1;
      continue;
    }
    if (char === "'" || char === '"') {
      if (char === "'" && endsWithDollar) {
        append(char);
        tokenSyntaxUnresolved = true;
      }
      quote = char;
      tokenStarted = true;
    } else if (/\s/.test(char)) {
      flush();
    } else {
      append(char);
      if (decoded) {
        if (char === '\\') tokenSyntaxUnresolved = true;
        else if (char === '$' || char === '`' || (char === '>' && segment[i + 1] === '(')) tokenExpands = true;
        decodedToken += char;
      }
    }
  }
  if (quote !== null || substitutionDepth > 0) tokenSyntaxUnresolved = true;
  flush();
  return decoded ? (unresolvedDecoded ? { tokens, decoded, unresolvedDecoded } : { tokens, decoded }) : { tokens };
}

function tokenize(source: string, tokenizeOpts?: ShellQuoteOptions): string[] {
  return tokenizeWithDecoded(source, { ...tokenizeOpts, decodePosix: false }).tokens;
}

function stripLeadingShellControlsWithDecoded(
  tokens: string[],
  initialDecoded?: ReadonlyArray<string | null>,
  initialUnresolvedDecoded?: ReadonlyArray<string | null>,
): TokenizedShellSegment {
  const out = [...tokens];
  const decoded = initialDecoded && initialDecoded.length === tokens.length ? [...initialDecoded] : undefined;
  const unresolvedDecoded = initialUnresolvedDecoded && initialUnresolvedDecoded.length === tokens.length
    ? [...initialUnresolvedDecoded]
    : undefined;
  const trimFirst = (arr: Array<string | null> | undefined, prefix: string, removed: number): void => {
    if (!arr) return;
    const item = arr[0];
    arr[0] = item !== null && item.startsWith(prefix) ? item.slice(removed) : null;
  };
  while (out.length > 0 && /^(?:\{|\(|!|then|do|else|elif|if|while|until)$/.test(out[0])) {
    out.shift();
    decoded?.shift();
    unresolvedDecoded?.shift();
  }
  if (out[0]) {
    const trimmed = out[0].replace(/^[({]+/, '');
    const removed = out[0].length - trimmed.length;
    if (removed > 0) {
      const prefix = out[0].slice(0, removed);
      trimFirst(decoded, prefix, removed);
      trimFirst(unresolvedDecoded, prefix, removed);
    }
    out[0] = trimmed;
  }
  while (out[0] === '') {
    out.shift();
    decoded?.shift();
    unresolvedDecoded?.shift();
  }
  return decoded
    ? (unresolvedDecoded ? { tokens: out, decoded, unresolvedDecoded } : { tokens: out, decoded })
    : { tokens: out };
}

function stripShellControlTokensWithDecoded(
  tokens: string[],
  initialDecoded?: ReadonlyArray<string | null>,
  initialUnresolvedDecoded?: ReadonlyArray<string | null>,
): TokenizedShellSegment {
  const { tokens: out, decoded: initialTrimmedDecoded, unresolvedDecoded: initialTrimmedUnresolved } =
    stripLeadingShellControlsWithDecoded(tokens, initialDecoded, initialUnresolvedDecoded);
  const decoded = initialTrimmedDecoded ? [...initialTrimmedDecoded] : undefined;
  const unresolvedDecoded = initialTrimmedUnresolved ? [...initialTrimmedUnresolved] : undefined;
  const trimLast = (arr: Array<string | null> | undefined, last: number, suffix: string, removed: number): void => {
    if (!arr) return;
    const item = arr[last];
    arr[last] = item !== null && item.endsWith(suffix) ? item.slice(0, -removed) : null;
  };
  const last = out.length - 1;
  if (last >= 0 && !/[$<]\(/.test(out[last]) && !out[last].includes('{')) {
    const trimmed = out[last].replace(/[)}]+$/, '');
    const removed = out[last].length - trimmed.length;
    if (removed > 0) {
      const suffix = out[last].slice(-removed);
      trimLast(decoded, last, suffix, removed);
      trimLast(unresolvedDecoded, last, suffix, removed);
    }
    out[last] = trimmed;
    if (out[last] === '') {
      out.pop();
      decoded?.pop();
      unresolvedDecoded?.pop();
    }
  }
  return decoded
    ? (unresolvedDecoded ? { tokens: out, decoded, unresolvedDecoded } : { tokens: out, decoded })
    : { tokens: out };
}

function hasUndecodedText(text: string): boolean {
  return text.includes(undecodedShellText());
}

function stripLeadingShellControls(tokens: string[]): string[] {
  return stripLeadingShellControlsWithDecoded(tokens).tokens;
}

function stripShellControlTokens(tokens: string[]): string[] {
  return stripShellControlTokensWithDecoded(tokens).tokens;
}

type WrapperShellText = { text: string; cwd?: string; cwdUnknown: boolean };

type UnwrappedCommand = {
  tokens: string[];
  decodedTokens?: ReadonlyArray<string | null>;
  unresolvedDecodedTokens?: ReadonlyArray<string | null>;
  shell: WrapperShellText | null;
  fallbackShell: WrapperShellText | null;
  isolatesCwd: boolean;
  cwd?: string;
  cwdUnknown: boolean;
  inspectionOnly: boolean;
  wrapperUnresolved: boolean;
  writes: WrapperWriteTarget[];
  writesUnresolved: boolean;
  wrapperExpands: boolean;
};

type WrapperWriteTarget = { target: string; cwd?: string; cwdUnknown: boolean };

const MAX_WRAPPER_UNWRAP_DEPTH = 16;

const EXPANDABLE_TEXT = /[$`*?[{]/;

function resolveCwdTarget(
  target: string | undefined,
  currentCwd: string | undefined,
  currentCwdUnknown = false,
): { cwd?: string; cwdUnknown: boolean } {
  if (!target || target === '-' || /[$`~{}*?[\]]/.test(target)) {
    return { cwdUnknown: true };
  }
  if (!isAbsolutePath(toForwardSlashes(target)) && (!currentCwd || currentCwdUnknown)) {
    return { cwdUnknown: true };
  }
  return {
    cwd: normalizeTarget(target, currentCwd ? [currentCwd] : []),
    cwdUnknown: false,
  };
}

function unwrapCommand(
  tokens: string[],
  initialCwd?: string,
  initialCwdUnknown = false,
  initialDecoded?: ReadonlyArray<string | null>,
  initialUnresolvedDecoded?: ReadonlyArray<string | null>,
  maxDepth = MAX_WRAPPER_UNWRAP_DEPTH,
): UnwrappedCommand {
  let { tokens: toks, decoded, unresolvedDecoded } = stripShellControlTokensWithDecoded(
    tokens,
    initialDecoded,
    initialUnresolvedDecoded,
  );
  let cwd = initialCwd;
  let cwdUnknown = initialCwdUnknown;
  let inspectionOnly = false;
  let shell: WrapperShellText | null = null;
  let fallbackShell: WrapperShellText | null = null;
  let isolatesCwd = false;
  const writes: WrapperWriteTarget[] = [];
  let writesUnresolved = false;
  const applyCwd = (target: string | undefined): void => {
    const next = resolveCwdTarget(target, cwd, cwdUnknown);
    cwd = next.cwd;
    cwdUnknown = next.cwdUnknown;
  };
  let wrapperExpands = false;
  const skipWrapperTokens = (count: number): void => {
    wrapperExpands ||= toks.slice(0, count).some((token) => EXPANDABLE_TEXT.test(token));
    toks = toks.slice(count);
    decoded = decoded?.slice(count);
    unresolvedDecoded = unresolvedDecoded?.slice(count);
  };
  let depth = 0;
  for (; depth < maxDepth && toks.length > 0; depth++) {
    let assignEnd = 0;
    while (assignEnd < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[assignEnd])) assignEnd++;
    if (depth === 0) {
      toks = toks.slice(assignEnd);
      decoded = decoded?.slice(assignEnd);
      unresolvedDecoded = unresolvedDecoded?.slice(assignEnd);
    } else {
      skipWrapperTokens(assignEnd);
    }
    if (toks.length === 0) break;
    const head = executableName(toks[0]);
    if (!COMMAND_WRAPPERS.has(head)) break;
    isolatesCwd ||= head === 'watch' || head === 'flock' || head === 'script' || head === 'sg';
    const ownWrites = wrapperWrites(head, toks.slice(1), decoded?.slice(1));
    if (ownWrites.shellText !== null && !(shell && shellTextNeedsReview(shell.text))) {
      shell = { text: ownWrites.shellText, cwd, cwdUnknown };
    }
    if (unresolvedDecoded && decoded) {
      const fallbackArgs = decoded.slice(1).map((item, idx) => item ?? unresolvedDecoded![idx + 1] ?? null);
      const fallbackWrites = wrapperWrites(head, toks.slice(1), fallbackArgs);
      if (fallbackWrites.shellText !== null && fallbackWrites.shellText !== ownWrites.shellText
        && !(fallbackShell && shellTextNeedsReview(fallbackShell.text))) {
        fallbackShell = { text: fallbackWrites.shellText, cwd, cwdUnknown };
      }
    }
    for (const target of ownWrites.targets) writes.push({ target, cwd, cwdUnknown });
    writesUnresolved ||= ownWrites.unresolved || !isSystemProgram(toks[0]);
    if (head === 'env') {
      let i = 1;
      let bail = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t === '-' || t === '-i' || t === '--ignore-environment' || t === '-0' || t === '--null' || t === '-v' || t === '--debug') { i++; continue; }
        if (t === '-u' || t === '--unset') { i += 2; continue; }
        if (t === '-C' || t === '--chdir') {
          applyCwd(toks[i + 1]);
          i += 2;
          continue;
        }
        const longChdir = /^--chdir=(.*)$/.exec(t);
        if (longChdir) { applyCwd(longChdir[1]); i++; continue; }
        const shortChdir = /^-C=?(.+)$/.exec(t);
        if (shortChdir) { applyCwd(shortChdir[1]); i++; continue; }
        if (/^--unset=/.test(t) || /^-u./.test(t)) { i++; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
        if (t.startsWith('-')) { bail = true; break; }
        break;
      }
      skipWrapperTokens(i);
      if (bail) break;
    } else if (head === 'command') {
      let i = 1;
      let bail = false;
      let inspectsCommand = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (/^-[pVv]+$/.test(t)) {
          if (/[Vv]/.test(t)) inspectsCommand = true;
          i++;
          continue;
        }
        if (t.startsWith('-')) { bail = true; break; }
        break;
      }
      skipWrapperTokens(i);
      if (bail) break;
      if (inspectsCommand) {
        toks = [];
        decoded = undefined;
        unresolvedDecoded = undefined;
        inspectionOnly = true;
        break;
      }
    } else if (head === 'exec') {
      let i = 1;
      let bail = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t === '-a') { i += 2; continue; }
        if (/^-a.+/.test(t) || /^-[cl]+$/.test(t)) { i++; continue; }
        if (t.startsWith('-')) { bail = true; break; }
        break;
      }
      skipWrapperTokens(i);
      if (bail) break;
    } else if (head === 'timeout' || head === 'time' || head === 'nice' || head === 'ionice' || head === 'chrt' || head === 'stdbuf') {
      let i = 1;
      while (i < toks.length) {
        const t = toks[i];
        if (head === 'timeout' && /^(?:-s|--signal|-k|--kill-after)$/.test(t)) { i += 2; continue; }
        if (head === 'stdbuf' && /^(?:-[ioe]|--input|--output|--error)$/.test(t)) { i += 2; continue; }
        if (head === 'time' && timeOptionConsumesNext(t)) { i += 2; continue; }
        if (head === 'ionice' && /^(?:-c|--class)$/.test(t)) { i += 2; continue; }
        if (t.startsWith('-') || /^\d*\.?\d+[smhd]?$/.test(t)) { i++; continue; }
        break;
      }
      skipWrapperTokens(i);
    } else if (head === 'watch') {
      let i = 1;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t === '-n' || t === '--interval' || t === '-q' || t === '--equexit') { i += 2; continue; }
        if (t.startsWith('-')) { i++; continue; }
        break;
      }
      skipWrapperTokens(i);
      if (toks.length === 1 && /\s/.test(toks[0])) {
        const inner = tokenizeWithDecoded(decoded?.[0] ?? toks[0]);
        toks = inner.tokens;
        decoded = inner.decoded;
        unresolvedDecoded = inner.unresolvedDecoded;
      }
    } else if (head === 'flock') {
      let i = 1 + (ownWrites.flockCommandOffset ?? 0);
      let shellForm = false;
      let consumedLockfile = ownWrites.flockCommandOffset !== undefined;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t === '-w' || t === '--timeout' || t === '-E' || t === '--conflict-exit-code') { i += 2; continue; }
        if (t === '-c' || t === '--command') { shellForm = true; i++; break; }
        if (t.startsWith('-')) { i++; continue; }
        if (!consumedLockfile) { consumedLockfile = true; i++; continue; }
        break;
      }
      skipWrapperTokens(i);
      if ((shellForm || toks.length === 1) && toks.length >= 1 && /\s/.test(toks[0])) {
        const inner = tokenizeWithDecoded(decoded?.[0] ?? toks[0]);
        toks = inner.tokens;
        decoded = inner.decoded;
        unresolvedDecoded = inner.unresolvedDecoded;
      }
    } else if (head === 'taskset') {
      if (toks.slice(1).some((t) => /^--pid$/.test(t) || /^-[a-z]*p[a-z]*$/i.test(t))) break;
      let i = 1;
      let cpuListGiven = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t === '-c' || t === '--cpu-list') { cpuListGiven = true; i += 2; continue; }
        if (/^--cpu-list=/.test(t) || /^-c.+/.test(t)) { cpuListGiven = true; i++; continue; }
        if (t.startsWith('-')) { i++; continue; }
        break;
      }
      if (!cpuListGiven && i < toks.length) i++;
      skipWrapperTokens(i);
    } else if (head === 'prlimit') {
      if (toks.slice(1).some((t) => /^(?:-p|--pid)$/.test(t) || /^--pid=/.test(t))) break;
      let i = 1;
      while (i < toks.length && toks[i].startsWith('-')) {
        if (/^(?:-o|--output)$/.test(toks[i])) { i += 2; continue; }
        i++;
      }
      skipWrapperTokens(i);
    } else if (head === 'setarch') {
      let i = 1;
      let archConsumed = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t.startsWith('-')) { i++; continue; }
        if (!archConsumed
          && /^(?:x86_64|i[3456]86|ia64|s390x?|ppc(?:64(?:le)?)?|arm(?:v[0-9]+l?)?|aarch64|mips\w*|sparc\w*|riscv\w*|uname26|linux(?:32|64))$/i.test(t)) {
          archConsumed = true; i++; continue;
        }
        break;
      }
      skipWrapperTokens(i);
    } else if (head === 'unshare' || head === 'nsenter' || head === 'setpriv') {
      const valued = head === 'unshare'
        ? /^(?:--setuid|--setgid|--propagation|--map-user|--map-group|--wd|--root|-S|-G|-w|-R)$/
        : head === 'nsenter'
          ? /^(?:--target|--wd|--root|--setuid|--setgid|-t|-w|-r|-S|-G)$/
          : /^(?:--reuid|--regid|--euid|--ruid|--egid|--rgid|--groups|--securebits|--pdeathsig|--selinux-label|--apparmor-profile|--ambient-caps|--inh-caps|--bounding-set|--rlimit)$/;
      let i = 1;
      let rootChanged = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (!t.startsWith('-')) break;
        if (/^(?:--root|-R|-r)(?:=|$)/.test(t)) rootChanged = true;
        const wd = /^(?:--wd|-w)=(.+)$/.exec(t);
        if (wd) { applyCwd(wd[1]); i++; continue; }
        const rootAttached = /^(?:--root|-R|-r)=(.+)$/.exec(t);
        if (rootAttached) { i++; continue; }
        if (valued.test(t)) {
          if (/^(?:--wd|-w)$/.test(t)) applyCwd(toks[i + 1]);
          i += 2;
          continue;
        }
        i++;
      }
      skipWrapperTokens(i);
      if (rootChanged) { cwd = undefined; cwdUnknown = true; }
    } else if (head === 'script') {
      let i = 1;
      let commandString: string | undefined;
      let fileConsumed = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') {
          i += ownWrites.scriptFileBeforeCommand ? 2 : 1;
          break;
        }
        if (t.startsWith('-')) {
          const attachedCmd = /^(?:--command=|-c)(.+)$/.exec(t);
          if (attachedCmd) { commandString = attachedCmd[1]; i++; continue; }
          if (/^(?:-c|--command)$/.test(t)) { commandString = toks[i + 1]; i += 2; continue; }
          if (/^(?:-T|--log-timing|-I|--log-in|-B|--log-io|-O|--log-out|-m|--logging-format|-F)$/.test(t)) {
            i += 2; continue;
          }
          i++;
          continue;
        }
        if (!fileConsumed) { fileConsumed = true; i++; continue; }
        break;
      }
      if (commandString !== undefined) {
        if (!commandString) break;
        skipWrapperTokens(i);
        const inner = tokenizeWithDecoded(ownWrites.shellText ?? commandString);
        toks = inner.tokens;
        decoded = inner.decoded;
        unresolvedDecoded = inner.unresolvedDecoded;
      } else {
        if (i >= toks.length) break;
        skipWrapperTokens(i);
      }
    } else if (head === 'sg') {
      let i = 1;
      let groupConsumed = false;
      let shellForm = false;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (t === '-c' || t === '--command') { shellForm = true; i++; break; }
        if (t.startsWith('-')) { i++; continue; }
        if (!groupConsumed) { groupConsumed = true; i++; continue; }
        break;
      }
      skipWrapperTokens(i);
      if (toks.length === 0) break;
      if ((shellForm || toks.length === 1) && /\s/.test(toks[0])) {
        const inner = tokenizeWithDecoded(decoded?.[0] ?? toks[0]);
        toks = inner.tokens;
        decoded = inner.decoded;
        unresolvedDecoded = inner.unresolvedDecoded;
      }
    } else if (head === 'arch' || head === 'caffeinate') {
      const valued = head === 'arch'
        ? /^(?:-arch|-e|-d|-l)$/
        : /^(?:-t|-w)$/;
      let i = 1;
      while (i < toks.length) {
        const t = toks[i];
        if (t === '--') { i++; break; }
        if (!t.startsWith('-')) break;
        if (valued.test(t)) { i += 2; continue; }
        i++;
      }
      if (i >= toks.length) break;
      skipWrapperTokens(i);
    } else if (head === 'setsid' || head === 'unbuffer') {
      let i = 1;
      while (i < toks.length) {
        if (toks[i] === '--') { i++; break; }
        if (toks[i].startsWith('-')) { i++; continue; }
        break;
      }
      skipWrapperTokens(i);
    } else {
      skipWrapperTokens(1);
    }
  }
  const wrapperUnresolved = depth >= MAX_WRAPPER_UNWRAP_DEPTH
    && toks.length > 0 && COMMAND_WRAPPERS.has(executableName(toks[0]));
  return {
    tokens: toks,
    decodedTokens: decoded,
    unresolvedDecodedTokens: unresolvedDecoded,
    shell,
    fallbackShell,
    cwd,
    cwdUnknown,
    isolatesCwd,
    inspectionOnly,
    wrapperUnresolved,
    writes,
    writesUnresolved,
    wrapperExpands,
  };
}

function assignsReviewedVariable(rawTokens: readonly string[], commandTokens: readonly string[]): boolean {
  return rawTokens
    .slice(0, Math.max(0, rawTokens.length - commandTokens.length))
    .some((token) => ENV_EXECUTION_ASSIGNMENT.test(token));
}

function shellTextNeedsReview(text: string): boolean {
  if (COMMAND_SUBSTITUTION.test(text) || text.includes("$'") || text.includes('\n')) return true;
  const unquoted = stripSafeOutputRedirections(withoutHereStrings(text)).replace(QUOTED_SHELL_SPAN, '');
  return /[;&|<>\n#"'\\]/.test(unquoted);
}

function isReadOnlyWrapperPipeline(
  shell: WrapperShellText,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): boolean {
  const { text, cwd, cwdUnknown } = shell;
  if (COMMAND_SUBSTITUTION.test(text) || text.includes("$'") || text.includes('\n')) return false;
  const unquoted = stripSafeOutputRedirections(withoutHereStrings(text)).replace(QUOTED_SHELL_SPAN, '');
  if (!unquoted.includes('|') || /[;&<>\n#"'\\(){}]|\|\|/.test(unquoted) || /^\s*\||\|\s*$/.test(unquoted)) {
    return false;
  }
  const split = splitExecutableSegmentsWithMeta(text);
  if (split.hasHeredoc || split.unterminatedHeredoc || split.segments.length < 2) return false;
  const initialCwd = opts.cwd ?? workspaceRoots[0];
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const cwdChanged = cwdUnknown
    || (cwd !== undefined && initialCwd !== undefined
      && canonicalPath(cwd, aliasFirmlinks) !== canonicalPath(initialCwd, aliasFirmlinks));
  const stageOpts: ShellReviewOptions = { ...opts, cwd, cwdUnknown };
  for (const [index, segment] of split.segments.entries()) {
    if (index < split.segments.length - 1 && segment.separatorAfter !== 'pipe') return false;
    const tokens = tokenize(segment.text);
    const first = tokens.find((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    if (!first || !isSystemProgram(first) || COMMAND_WRAPPERS.has(executableName(first))
      || directoryChangeTarget(tokens).changesDirectory) {
      return false;
    }
    if (executableName(first) === 'git' && cwdChanged) return false;
    if (classifyShellSegment(segment.text, workspaceRoots, stageOpts) !== 'auto-approve') return false;
  }
  return isReadOnlyShellInspectionCommand(text, workspaceRoots, stageOpts);
}

function shellPayloads(unwrapped: UnwrappedCommand): WrapperShellText[] {
  const { tokens, decodedTokens, unresolvedDecodedTokens, shell, fallbackShell, cwd, cwdUnknown } = unwrapped;
  const payloads: WrapperShellText[] = [];
  const explicit = shellCommandPayloadAt(tokens, decodedTokens);
  if (explicit) {
    const primary = explicit.decoded ?? explicit.raw;
    if (primary) payloads.push({ text: primary, cwd, cwdUnknown });
    if (explicit.decoded === null && unresolvedDecodedTokens) {
      const secondary = shellCommandPayloadAt(tokens, unresolvedDecodedTokens)?.decoded;
      if (secondary && secondary !== primary) payloads.push({ text: secondary, cwd, cwdUnknown });
    }
  }
  if (shell?.text) payloads.push(shell);
  if (fallbackShell?.text && fallbackShell.text !== shell?.text) payloads.push(fallbackShell);
  return payloads;
}

function unwrapWrappers(tokens: string[]): string[] {
  return unwrapCommand(tokens).tokens;
}

function baseName(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function executableName(token: string): string {
  return baseName(token).toLowerCase().replace(/\.exe$/, '');
}

const SYSTEM_BIN_PATH = /^\/(?:usr\/s?bin|s?bin)\//;
const TRUSTED_SYSTEM_BIN_PATH = /^\/(?:usr\/(?:local\/)?s?bin|opt\/homebrew\/bin|s?bin)\//;

function isSystemProgram(token: string, systemPath = SYSTEM_BIN_PATH): boolean {
  const program = token.replace(/\\/g, '');
  if (executableName(program) !== executableName(token)) return false;
  return !program.includes('/') || (systemPath.test(program) && !program.split('/').includes('..'));
}

type ShellSeparator = 'and' | 'or' | 'pipe' | 'sequence' | 'background' | 'end';
type ExecutableSegment = { text: string; fromPipe: boolean; separatorAfter: ShellSeparator };
type HeredocSplitMode = 'raw' | 'heredoc' | 'disabled';
type InternalShellReviewOptions = ShellReviewOptions & { heredocMode?: HeredocSplitMode };
type InternalCredentialCommandOptions = CredentialCommandOptions & { heredocMode?: HeredocSplitMode };
type InternalReadOnlyShellInspectionOptions = ReadOnlyShellInspectionOptions & { heredocMode?: HeredocSplitMode };
type SplitExecutableResult = {
  segments: ExecutableSegment[];
  hasHeredoc: boolean;
  unterminatedHeredoc: boolean;
  preprocessed: string;
  chunks: string[];
};

const VERDICT_SEVERITY: Record<ReviewVerdict, number> = {
  'auto-approve': 0,
  prompt: 1,
  'prompt-each-time': 2,
};

function stricterVerdict(a: ReviewVerdict, b: ReviewVerdict): ReviewVerdict {
  return VERDICT_SEVERITY[a] >= VERDICT_SEVERITY[b] ? a : b;
}

function heredocModesFor(
  command: string,
  activeMode?: HeredocSplitMode,
): readonly HeredocSplitMode[] {
  if (activeMode) return [activeMode];
  return command.includes('<<') ? ['raw', 'heredoc'] : ['raw'];
}

function nestedHeredocMode(
  outerHasHeredoc: boolean,
  innerCommand: string,
  activeMode: HeredocSplitMode,
): HeredocSplitMode | undefined {
  if (activeMode === 'raw' && !outerHasHeredoc && innerCommand.includes('<<')) {
    return undefined;
  }
  return activeMode;
}

function splitNormalizedSegments(
  source: string,
  splitOpts?: ShellQuoteOptions,
): ExecutableSegment[] {
  const command = normalizeDollarQuotes(source, splitOpts);
  const out: ExecutableSegment[] = [];
  let start = 0;
  let fromPipe = false;
  let singleQuoted = false;
  let doubleQuoted = false;
  let escaped = false;
  let substitutionDepth = 0;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && !singleQuoted) { escaped = true; continue; }
    if (splitOpts?.powerShellQuotes && doubleQuoted && char === '`' && i + 1 < command.length) {
      i++;
      continue;
    }
    if (char === "'" && !doubleQuoted) { singleQuoted = !singleQuoted; continue; }
    if (char === '"' && !singleQuoted) { doubleQuoted = !doubleQuoted; continue; }
    if (singleQuoted || doubleQuoted) continue;
    if (char === '#' && (i === 0 || /[\s;|&(]/.test(command[i - 1] ?? ''))) {
      const newline = command.indexOf('\n', i);
      if (newline === -1) break;
      i = newline - 1;
      continue;
    }
    if ((char === '$' || char === '<' || char === '>') && command[i + 1] === '(') {
      substitutionDepth += 1;
      i++;
      continue;
    }
    if (substitutionDepth > 0) {
      if (char === '(') substitutionDepth += 1;
      else if (char === ')') substitutionDepth -= 1;
      continue;
    }
    let separatorLength = 0;
    let nextFromPipe = false;
    let separatorAfter: ShellSeparator = 'sequence';
    if (char === '|') {
      separatorLength = command[i + 1] === '|' || command[i + 1] === '&' ? 2 : 1;
      nextFromPipe = command[i + 1] !== '|';
      separatorAfter = nextFromPipe ? 'pipe' : 'or';
    } else if (char === '&' && command[i - 1] !== '>' && command[i + 1] !== '>') {
      separatorLength = command[i + 1] === '&' ? 2 : 1;
      separatorAfter = command[i + 1] === '&' ? 'and' : 'background';
    } else if (char === ';' || char === '\n') {
      separatorLength = 1;
      separatorAfter = 'sequence';
    }
    if (separatorLength === 0) continue;
    const text = command.slice(start, i).trim();
    if (text) out.push({ text, fromPipe, separatorAfter });
    fromPipe = nextFromPipe;
    i += separatorLength - 1;
    start = i + 1;
  }
  const text = command.slice(start).trim();
  if (text) out.push({ text, fromPipe, separatorAfter: 'end' });
  return out;
}

function splitExecutableSegmentsWithMeta(
  source: string,
  splitOpts?: ShellQuoteOptions,
  heredocMode: HeredocSplitMode = 'raw',
): SplitExecutableResult {
  if (heredocMode !== 'heredoc' || !source.includes('<<')) {
    return {
      segments: splitNormalizedSegments(source, splitOpts),
      hasHeredoc: false,
      unterminatedHeredoc: false,
      preprocessed: source,
      chunks: [source],
    };
  }
  const heredocs = preprocessShellHeredocs(source, splitOpts);
  const segments: ExecutableSegment[] = [];
  for (const chunk of heredocs.chunks) {
    segments.push(...splitNormalizedSegments(chunk, splitOpts));
  }
  return {
    segments,
    hasHeredoc: heredocs.hasHeredoc,
    unterminatedHeredoc: heredocs.unterminatedHeredoc,
    preprocessed: heredocs.command,
    chunks: heredocs.chunks,
  };
}

function splitExecutableSegments(
  source: string,
  splitOpts?: ShellQuoteOptions,
  heredocMode: HeredocSplitMode = 'raw',
): ExecutableSegment[] {
  return splitExecutableSegmentsWithMeta(source, splitOpts, heredocMode).segments;
}

const SHELL_EXECUTORS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh',
]);

const PIPE_EXECUTORS: ReadonlySet<string> = new Set([
  ...SHELL_EXECUTORS,
  'node', 'nodejs', 'deno', 'bun',
  'ruby', 'perl', 'php', 'lua', 'luajit',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
  'r', 'rscript', 'tclsh', 'wish', 'julia', 'groovy', 'swift', 'osascript',
  'guile', 'racket', 'scheme', 'chezscheme', 'csi', 'gosh', 'mit-scheme',
  'clisp', 'sbcl', 'ecl', 'qjs', 'xargs', 'parallel',
  'iex', 'invoke-expression',
]);

function isPipeExecutor(bin: string): boolean {
  const normalized = executableName(bin);
  return PIPE_EXECUTORS.has(normalized)
    || /^(?:python|pypy|ruby|perl|php|lua)\d*(?:\.\d+)*$/.test(normalized)
    || /^(?:(?:g|m|n|go)?awk)\d*(?:\.\d+)*$/.test(normalized)
    || /^(?:guile|racket)(?:-\d+(?:\.\d+)*)?$/.test(normalized);
}

const AWK_SCRIPT_EXECUTES_COMMANDS =
  /\bsystem\s*\(|\bENVIRON\b|\bgetline\b|\bclose\s*\(|\|\s*["']|["']\s*\||\b(?:print|printf)\b[^;}\n]*\|/;

const INTERPRETER_VALUELESS_OPTIONS: readonly { match: RegExp; opts: ReadonlySet<string> }[] = [
  {
    match: /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh)$/,
    opts: new Set(['-x', '-e', '-u', '-v', '-n', '-l', '-i', '-s', '-h', '-p', '-r', '-a', '-f', '-m',
      '--login', '--posix', '--norc', '--noprofile', '--noediting', '--restricted', '--verbose', '--debug']),
  },
  {
    match: /^(?:python|pypy)\d*(?:\.\d+)*$/,
    opts: new Set(['-u', '-B', '-E', '-I', '-O', '-OO', '-S', '-s', '-v', '-b', '-bb', '-d', '-q',
      '-R', '-x', '-h', '-V', '--version', '--help']),
  },
  {
    match: /^(?:node|nodejs|bun|deno)$/,
    opts: new Set(['-i', '--interactive', '-v', '--version', '-h', '--help', '--no-warnings',
      '--trace-warnings', '--trace-uncaught', '--experimental-vm-modules', '--experimental-modules',
      '--experimental-strip-types', '--zero-fill-buffers', '--abort-on-uncaught-exception',
      '--preserve-symlinks', '--frozen-intrinsics', '--no-deprecation', '--throw-deprecation']),
  },
  { match: /^perl$/, opts: new Set(['-w', '-W', '-c', '-n', '-p', '-l', '-a', '-s', '-T', '-U', '-v']) },
  { match: /^ruby\d*(?:\.\d+)*$/, opts: new Set(['-w', '-W', '-c', '-n', '-p', '-l', '-a', '-s', '-v', '--verbose']) },
];

function analyzeInterpreterArgs(
  bin: string,
  args: readonly string[],
): {
  scriptOperands: string[];
  usesModuleSelector: boolean;
  usesInlineCode?: boolean;
  usesInteractive?: boolean;
} {
  const entry = INTERPRETER_VALUELESS_OPTIONS.find((e) => e.match.test(bin));
  const valueless = entry?.opts ?? new Set<string>();
  const supportsModuleStartup = /^(?:python|pypy)\d*(?:\.\d+)*$/.test(bin);
  const inlineCodeFlags = new Set(INTERPRETER_INLINE_CODE_FLAGS(bin).map((f) => f.toLowerCase()));
  const operands: string[] = [];
  let usesInteractive = false;
  let usesInlineCode = false;
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    if (!optionsEnded && token === '--') { optionsEnded = true; continue; }
    if (!optionsEnded && token.startsWith('-')) {
      if (/^(?:node|nodejs|bun|deno)$/.test(bin) && (token === '-i' || token === '--interactive')) {
        usesInteractive = true;
        continue;
      }
      if (supportsModuleStartup && (token === '-m' || token === '--module')) {
        return { scriptOperands: operands, usesModuleSelector: true, usesInteractive };
      }
      if (inlineCodeFlags.has(token.toLowerCase())) {
        usesInlineCode = true;
        i += 1;
        continue;
      }
      if (valueless.has(token) || token.includes('=')) continue;
      return { scriptOperands: [], usesModuleSelector: false, usesInlineCode, usesInteractive };
    }
    operands.push(token);
  }
  return { scriptOperands: operands, usesModuleSelector: false, usesInlineCode, usesInteractive };
}

const STRING_REPARSING_WRAPPER_OPTIONS = /^(?:-S|--split-string(?:=.*)?)$/;

function replacementFeedsInterpreterSource(
  argv: string[],
  matches: (token: string) => boolean,
): boolean {
  const inlineCode = interpreterInlineCodePayload(argv);
  if (inlineCode !== null && matches(inlineCode)) return true;
  const shellPayload = shellCommandPayload(argv);
  if (shellPayload !== null && matches(shellPayload)) return true;
  const bin = executableName(argv[0] ?? '');
  if (/^(?:python|pypy)\d*(?:\.\d+)*$/.test(bin)) {
    const moduleIndex = argv.findIndex((t) => t === '-m' || t === '--module');
    if (moduleIndex >= 0 && matches(argv[moduleIndex + 1] ?? '')) return true;
  }
  return false;
}
function xargsStdinFillsProgramSlot(tokens: string[]): boolean {
  const nested = xargsCommandTokens(tokens);
  if (nested === null || nested.length === 0) return false;
  const variants = [nested, unwrapWrappers(nested)];
  for (let i = 0; i < nested.length; i++) {
    if (isPipeExecutor(executableName(nested[i] ?? ''))) variants.push(nested.slice(i));
  }
  for (const argv of variants) {
    const last = argv[argv.length - 1] ?? '';
    if (STRING_REPARSING_WRAPPER_OPTIONS.test(last)) return true;
    const inlineCode = interpreterInlineCodePayload(argv);
    if (inlineCode === '') return true;
    const shellPayload = shellCommandPayload(argv);
    if (shellPayload === '') return true;
    if ((last === '-m' || last === '--module')
      && /^(?:python|pypy)\d*(?:\.\d+)*$/.test(executableName(argv[0] ?? ''))) return true;
  }
  return false;
}

const PARALLEL_REPLACEMENT = /\{=[^{}]*=\}|\{[^{}\s]*\}/;

function replacementDrivesProgramSlot(
  nested: string[],
  matches: (token: string) => boolean,
): boolean {
  const argvVariants = [nested, unwrapWrappers(nested)];
  for (let i = 0; i < nested.length; i++) {
    if (isPipeExecutor(executableName(nested[i] ?? ''))) argvVariants.push(nested.slice(i));
  }
  for (const argv of argvVariants) {
    if (argv.some((t, k) => STRING_REPARSING_WRAPPER_OPTIONS.test(t)
      && (matches(argv[k + 1] ?? '') || matches(t)))) return true;
    if (replacementFeedsInterpreterSource(argv, matches)) return true;
    const abin = executableName(argv[0] ?? '');
    const firstOperand = analyzeInterpreterArgs(abin, argv.slice(1)).scriptOperands[0];
    if (isPipeExecutor(abin) && firstOperand !== undefined && matches(firstOperand)) return true;
  }
  return [nested[0] ?? '', unwrapWrappers(nested)[0] ?? '']
    .some((t) => matches(t) || matches(executableName(t)));
}

function parallelReplacementDrivesCommand(tokens: string[]): boolean {
  const rest = tokens.slice(1);
  if (!rest.some((t) => PARALLEL_REPLACEMENT.test(t))) return false;
  const matches = (t: string) => PARALLEL_REPLACEMENT.test(t);
  const operands = positionalOperands(rest);
  if (operands.length > 0 && replacementDrivesProgramSlot(operands, matches)) return true;
  return replacementDrivesProgramSlot(rest, matches);
}

function xargsReplacementDrivesCommand(tokens: string[]): boolean {
  let placeholder: string | null = null;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t === '-I') placeholder = tokens[i + 1] ?? '{}';
    else if (/^-I./.test(t)) placeholder = t.slice(2);
    else if (t === '-J') placeholder = tokens[i + 1] ?? '';
    else if (/^-J./.test(t)) placeholder = t.slice(2);
    else if (t === '-i' || t === '--replace') placeholder = '{}';
    else if (/^-i./.test(t)) placeholder = t.slice(2);
    else if (t.startsWith('--replace=')) placeholder = t.slice('--replace='.length) || '{}';
    if (placeholder) break;
  }
  if (!placeholder) return false;
  const nested = xargsCommandTokens(tokens);
  if (nested === null) return false;
  return replacementDrivesProgramSlot(nested, (t) => t.includes(placeholder as string));
}

const PROGRAM_READS_STDIN = /\bstdin\b|\bSTDIN\b|<STDIN>|\/dev\/stdin|\b(?:read|open|createReadStream)\w*\s*\(\s*0\b|\bgets\b/;
const PROGRAM_EVALUATES_INPUT = /\b(?:eval|exec\w*|spawn\w*|system|popen|compile|instance_eval|class_eval|module_eval|assert)\s*\(|\b(?:new\s+)?Function\s*\(|\bvm\.runIn|\bchild_process\b|\bsubprocess\b|\beval\s+|\bsource\s+/;

function interpreterProgramConsumesStdin(tokens: string[]): boolean {
  const payload = interpreterInlineCodePayload(tokens) ?? shellSourceSelectorPayload(tokens);
  if (payload === null) return false;
  return PROGRAM_READS_STDIN.test(payload) && PROGRAM_EVALUATES_INPUT.test(payload);
}

function interpreterReadsProgramFromStdin(tokens: string[]): boolean {
  const bin = executableName(tokens[0] ?? '');
  if (!isPipeExecutor(bin)) return false;
  if (bin === 'xargs' || bin === 'parallel') {
    if (tokens.slice(1).some((t) => SHELL_EXECUTORS.has(executableName(t)))) return true;
    const candidates: string[][] = [];
    if (bin === 'xargs') {
      const parsed = xargsCommandTokens(tokens);
      if (parsed !== null && parsed.length > 0) candidates.push(parsed);
    } else {
      const rest = tokens.slice(1);
      rest.forEach((t, i) => { if (!t.startsWith('-')) candidates.push(rest.slice(i)); });
    }
    for (const nested of candidates) {
      const inner = unwrapWrappers(nested);
      if (inner.length === 0
        && COMMAND_WRAPPERS.has(executableName(nested[0] ?? ''))) return true;
      if (interpreterReadsProgramFromStdin(inner)) return true;
    }
    return bin === 'parallel' && positionalOperands(tokens.slice(1)).length === 0;
  }
  if (/^(?:(?:g|m|n|go)?awk)\d*(?:\.\d+)*$/.test(bin)) {
    return tokens.slice(1).some((t) => AWK_SCRIPT_EXECUTES_COMMANDS.test(t));
  }
  if (tokens.slice(1).some((t) => t === '-')) return true;
  if (SHELL_EXECUTORS.has(bin)
    && tokens.slice(1).some((t) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(t))) return true;
  if (interpreterProgramConsumesStdin(tokens)) return true;
  const shellPayload = shellSourceSelectorPayload(tokens);
  if (shellPayload !== null && shellPayload.trim() !== '-') return false;
  const { scriptOperands, usesModuleSelector, usesInlineCode, usesInteractive } =
    analyzeInterpreterArgs(bin, tokens.slice(1));
  if (usesInteractive) return true;
  if (usesModuleSelector) return false;
  if (usesInlineCode) return false;
  if (scriptOperands.filter((t) => t !== '-').length > 0) return false;
  return true;
}

const SHELL_VALUELESS_SHORT_FLAGS: ReadonlySet<string> = new Set(
  ['a', 'b', 'e', 'f', 'h', 'i', 'k', 'l', 'm', 'n', 'p', 'r', 's', 't', 'u', 'v', 'x',
    'B', 'C', 'D', 'E', 'H', 'P', 'T'],
);
const SHELL_VALUELESS_LONG_OPTIONS: ReadonlySet<string> = new Set([
  '--login', '--interactive', '--norc', '--noprofile', '--noediting', '--posix',
  '--restricted', '--verbose', '--debug', '--debugger', '--dump-strings',
  '--dump-po-strings', '--protected', '--pretty-print', '--no-rcs', '--no-globalrcs',
  '--help', '--version',
]);

function shellSourceSelectorPayload(tokens: string[]): string | null {
  if (!SHELL_EXECUTORS.has(executableName(tokens[0] ?? ''))) return null;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === '--') return null;
    if (token === '--command') return tokens[i + 1] ?? '';
    if (token.startsWith('--command=')) return token.slice('--command='.length);
    if (token.startsWith('--')) {
      if (token.includes('=') || SHELL_VALUELESS_LONG_OPTIONS.has(token)) continue;
      return null;
    }
    if (!/^[-+][A-Za-z]+$/.test(token)) return null;
    const chars = token.slice(1).split('');
    const cAt = chars.indexOf('c');
    if (cAt >= 0) {
      return chars.slice(0, cAt).every((ch) => SHELL_VALUELESS_SHORT_FLAGS.has(ch))
        ? tokens[i + 1] ?? '' : null;
    }
    if (chars.every((ch) => SHELL_VALUELESS_SHORT_FLAGS.has(ch))) continue;
    return null;
  }
  return null;
}

function shellCommandPayloadAt(
  tokens: string[],
  decodedTokens?: ReadonlyArray<string | null>,
): { raw: string; decoded: string | null } | null {
  if (!SHELL_EXECUTORS.has(executableName(tokens[0] ?? ''))) return null;
  const alignedDecoded = decodedTokens && decodedTokens.length === tokens.length ? decodedTokens : undefined;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--') return null;
    if (token === '--command') {
      return { raw: tokens[i + 1] ?? '', decoded: alignedDecoded?.[i + 1] ?? null };
    }
    if (token.startsWith('--command=')) {
      const decodedToken = alignedDecoded?.[i];
      return {
        raw: token.slice('--command='.length),
        decoded: decodedToken?.startsWith('--command=') ? decodedToken.slice('--command='.length) : null,
      };
    }
    if (/^-[^-]*c[^-]*$/.test(token)) {
      return { raw: tokens[i + 1] ?? '', decoded: alignedDecoded?.[i + 1] ?? null };
    }
  }
  return null;
}

function shellCommandPayload(
  tokens: string[],
  decodedTokens?: ReadonlyArray<string | null>,
): string | null {
  const found = shellCommandPayloadAt(tokens, decodedTokens);
  return found ? (found.decoded ?? found.raw) : null;
}

function INTERPRETER_INLINE_CODE_FLAGS(bin: string): string[] {
  return /^(?:python|pypy)\d*(?:\.\d+)*$/.test(bin) ? ['-c']
    : /^(?:node|nodejs|bun)$/.test(bin) ? ['-e', '--eval', '-p', '--print']
      : /^(?:ruby|lua|luajit)\d*(?:\.\d+)*$/.test(bin) ? ['-e']
        : bin === 'perl' ? ['-e', '-E']
          : bin === 'php' ? ['-r']
            : /^(?:pwsh|powershell)$/.test(bin) ? ['-c', '-command', '-e', '-encodedcommand']
              : /^(?:r|rscript|julia|groovy|swift|osascript)$/.test(bin) ? ['-e', '--eval']
                : [];
}

function interpreterInlineCodePayload(tokens: string[]): string | null {
  const bin = executableName(tokens[0] ?? '');
  if (bin === 'deno' && tokens[1]?.toLowerCase() === 'eval') return tokens[2] ?? '';
  const flags = INTERPRETER_INLINE_CODE_FLAGS(bin);
  for (let i = 1; i < tokens.length; i++) {
    const lower = (tokens[i] as string).toLowerCase();
    for (const flag of flags) {
      if (lower === flag.toLowerCase()) return tokens[i + 1] ?? '';
    }
  }
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i] as string;
    const lower = token.toLowerCase();
    for (const flag of flags) {
      const normalizedFlag = flag.toLowerCase();
      if (normalizedFlag.startsWith('--') && lower.startsWith(`${normalizedFlag}=`)) {
        return token.slice(flag.length + 1);
      }
      if (normalizedFlag.length === 2 && lower.startsWith(normalizedFlag) && token.length > 2) {
        return token.slice(flag.length);
      }
    }
  }
  return null;
}

const MAX_EXEC_REVIEW_DEPTH = 6;

function passesShellCommand(option: string): boolean {
  return option === '--command' || option.startsWith('--command=')
    || (option.startsWith('-') && option.includes('c') && !option.includes('-', 1));
}

function programName(token: string): string {
  let end = token.length;
  while (end > 0 && (token[end - 1] === '/' || token[end - 1] === '\\')) end -= 1;
  const start = Math.max(token.lastIndexOf('/', end - 1), token.lastIndexOf('\\', end - 1)) + 1;
  return executableName(token.slice(start, end));
}

function mentionsShellCommand(tokens: readonly string[]): boolean {
  let readsShellOptions = false;
  for (const token of tokens) {
    if (token === '--') readsShellOptions = false;
    else if (readsShellOptions && passesShellCommand(token)) return true;
    else if (SHELL_EXECUTORS.has(programName(token))) readsShellOptions = true;
  }
  return false;
}

function wrapperOperandsAreClear(tokens: readonly string[], command: readonly string[]): boolean {
  const skipped = tokens.slice(0, tokens.length - command.length);
  if (command.length === 0 || command[0].startsWith('-')
    || command.some((token, index) => token !== tokens[skipped.length + index])) return false;
  const names = skipped.map(programName);
  if (names.some((name, index) => /^(?:watch|script|sg)$/.test(name)
    || (/^(?:flock|taskset)$/.test(name) && skipped[index + 1]?.startsWith('-')))) return false;
  const wrapper = names.findLast((name) => COMMAND_WRAPPERS.has(name)) ?? '';
  return !/^-[^-=\d][^=\d]*$|^--[^=\d]+$/.test(skipped.at(-1) ?? '') || /^(?:env|command|exec)$/.test(wrapper);
}

const MAX_XARGS_PLACEHOLDERS = 8;

function xargsReplacementPlaceholders(command: readonly string[], optionsEnd: number): string[] | null {
  const placeholders = new Set<string>();
  const add = (value: string): boolean => {
    if (!value) return true;
    placeholders.add(value);
    return placeholders.size <= MAX_XARGS_PLACEHOLDERS;
  };
  for (let i = 1; i < optionsEnd; i += 1) {
    const token = command[i];
    if (token === '--') break;
    if (token === '-I') {
      if (!add(command[i + 1] ?? '{}')) return null;
      i += 1;
    } else if (/^-I./.test(token)) {
      if (!add(token.slice(2))) return null;
    } else if (token === '-J') {
      if (!add(command[i + 1] ?? '')) return null;
      i += 1;
    } else if (/^-J./.test(token)) {
      if (!add(token.slice(2))) return null;
    } else if (token === '-i' || token === '--replace') {
      if (!add('{}')) return null;
    } else if (/^-i./.test(token)) {
      if (!add(token.slice(2))) return null;
    } else if (token.startsWith('--replace=')) {
      if (!add(token.slice('--replace='.length) || '{}')) return null;
    }
  }
  return [...placeholders];
}

function xargsReplacementMayDriveNestedShell(command: string[], nested: string[]): boolean {
  const placeholders = xargsReplacementPlaceholders(command, command.length - nested.length);
  if (!placeholders) return true;
  if (placeholders.length === 0) return false;
  const matches = (token: string): boolean => placeholders.some((placeholder) => token.includes(placeholder));
  if (!nested.some(matches)) return false;
  const unwrapped = stripPrivilegeWrappers(unwrapCommand(nested).tokens);
  if (!wrapperOperandsAreClear(nested, unwrapped)) return true;
  const skipped = nested.slice(0, nested.length - unwrapped.length);
  if (skipped.some(matches) || matches(nested[0] ?? '') || matches(unwrapped[0] ?? '')) return true;
  const bin = programName(unwrapped[0] ?? '');
  return bin !== 'printf'
    && (!SAFE_READONLY_BINS.has(bin) || bin === 'find'
      || (bin === 'rg' && unwrapped.some((token) => token === '--pre' || token.startsWith('--pre='))));
}

function executedCommand(tokens: string[]): string[] | null {
  let current = stripShellControlTokens(tokens);
  for (let depth = 0; depth < MAX_WRAPPER_UNWRAP_DEPTH; depth += 1) {
    const command = stripPrivilegeWrappers(unwrapCommand(current).tokens);
    if (!wrapperOperandsAreClear(current, command)) return null;
    if (programName(command[0]) === 'xargs') {
      const nested = xargsCommandTokens(command);
      if (!nested?.length || xargsReplacementMayDriveNestedShell(command, nested)) return null;
      current = nested;
    } else if (command.length === current.length) {
      return command;
    } else {
      current = command;
    }
  }
  return null;
}

function runsNestedShell(tokens: string[], depth = 0): boolean {
  if (!mentionsShellCommand(tokens)) return false;
  if (depth >= MAX_EXEC_REVIEW_DEPTH) return true;
  const command = executedCommand(tokens);
  if (!command) return true;
  const program = programName(command[0]);
  if (program === 'find') {
    for (let i = 0; i < command.length; i += 1) {
      if (!FIND_EXEC_FLAG.test(command[i])) continue;
      let end = i + 1;
      while (end < command.length && !/^(?:\\?;|\+)$/.test(command[end])) end += 1;
      const argv = command.slice(i + 1, end);
      if (argv.length > 0 && (end >= command.length
        || argv.some((token) => FIND_EXEC_FLAG.test(token))
        || runsNestedShell(argv, depth + 1))) return true;
      i = end;
    }
    return false;
  }
  return program !== 'printf' && !SAFE_READONLY_BINS.has(program) && mentionsShellCommand(command);
}

function onlyPrintsOrReads(command: string, heredocMode: HeredocSplitMode = 'raw'): boolean {
  return !command.includes('#') && splitExecutableSegments(command, undefined, heredocMode).every(({ text, separatorAfter }) => {
    const program = tokenize(text)[0] ?? '';
    return (program === 'printf' || (SAFE_READONLY_BINS.has(program) && program !== 'find'))
      && separatorAfter !== 'pipe' && !segmentHasSideEffectRedirectOrSubstitution(text.replace(/\d+/g, '0'));
  });
}

const SHELL_READING_NEWLINE = '\u0000';

function restoreShellReadingNewlines(value: string): string {
  return value.replaceAll(SHELL_READING_NEWLINE, '\n');
}

function tokenizeSpans(segment: string): { value: string; start: number; end: number }[] {
  const tokens: { value: string; start: number; end: number }[] = [];
  let token = '';
  let tokenStart = -1;
  let tokenStarted = false;
  let endsWithDollar = false;
  let quote: "'" | '"' | null = null;
  let substitutionDepth = 0;
  const markStart = (index: number): void => {
    if (!tokenStarted) tokenStart = index;
    tokenStarted = true;
  };
  const append = (text: string, index: number): void => {
    markStart(index);
    token += text;
    endsWithDollar = text.endsWith('$');
  };
  const flush = (end: number): void => {
    if (!tokenStarted) return;
    tokens.push({ value: token, start: tokenStart, end });
    token = '';
    tokenStart = -1;
    tokenStarted = false;
    endsWithDollar = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    if (char === '\\' && quote !== "'" && i + 1 < segment.length) {
      append(char + segment[i + 1], i);
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else append(char, i);
      markStart(i);
      continue;
    }
    if ((char === '$' || char === '<') && segment[i + 1] === '(') {
      append(`${char}(`, i);
      substitutionDepth += 1;
      i++;
      continue;
    }
    if (substitutionDepth > 0) {
      append(char, i);
      if (char === '(') substitutionDepth += 1;
      else if (char === ')') substitutionDepth -= 1;
      continue;
    }
    if (char === "'" || char === '"') {
      if (char === "'" && endsWithDollar) append(char, i);
      quote = char;
      markStart(i);
    } else if (/\s/.test(char)) {
      flush(i);
    } else {
      append(char, i);
    }
  }
  flush(segment.length);
  return tokens;
}

function rewriteFindNestedShellActions(
  text: string,
  tokens: string[],
  command: string[],
  rewrite: (value: string) => string,
): string {
  if (normalizeDollarQuotes(text) !== text) return rewrite(text);
  const spanned = tokenizeSpans(text);
  const offset = spanned.length - command.length;
  if (offset < 0 || spanned.length !== tokens.length
    || command.some((token, index) => spanned[offset + index]?.value !== token)) {
    return rewrite(text);
  }
  let out = '';
  let cursor = 0;
  for (let i = 0; i < command.length; i += 1) {
    if (!FIND_EXEC_FLAG.test(command[i])) continue;
    let end = i + 1;
    while (end < command.length && !/^(?:\\?;|\+)$/.test(command[end])) end += 1;
    const terminated = end < command.length;
    const argv = command.slice(i + 1, end);
    const shouldRewrite = !terminated
      || argv.some((token) => FIND_EXEC_FLAG.test(token))
      || (argv.length > 0 && runsNestedShell(argv, 1));
    if (shouldRewrite && i + 1 < end) {
      const actionStart = spanned[offset + i + 1].start;
      const actionEnd = terminated ? spanned[offset + end - 1].end : text.length;
      out += text.slice(cursor, actionStart) + rewrite(text.slice(actionStart, actionEnd));
      cursor = actionEnd;
    }
    i = end;
  }
  return out + text.slice(cursor);
}

function readNestedShellText(command: string, heredocMode: HeredocSplitMode = 'raw'): string {
  const source = normalizeDollarQuotes(command);
  const spans = /\\[\s\S]|\$\$|\$?'[^']*'?|"(?:[^"\\]|\\[\s\S])*"?/g;
  const rewrite = (text: string): string => text.replace(spans, (span) => (span.startsWith('"')
    ? span.replace(/\\(?:\n|([$`"\\]))/g, (_escape, char?: string) => (char ? `"'${char}'"` : ''))
    : span));
  let out = '';
  let cursor = 0;
  for (const { text } of splitExecutableSegments(source, undefined, heredocMode)) {
    const start = source.indexOf(text, cursor);
    if (start < 0) continue;
    const tokens = tokenize(text);
    let rewritten = text;
    if (runsNestedShell(tokens)) {
      const target = executedCommand(tokens);
      rewritten = target && programName(target[0]) === 'find'
        ? rewriteFindNestedShellActions(text, tokens, target, rewrite)
        : rewrite(text);
    }
    out += source.slice(cursor, start) + rewritten;
    cursor = start + text.length;
  }
  return out + source.slice(cursor);
}

function shellQuoteReadings(
  command: string,
  budget: ExpansionBudget,
  opts?: ShellQuoteOptions,
  heredocMode: HeredocSplitMode = 'raw',
): string[] | null {
  if (/\\|\$['"]/.test(command)) budget.remaining -= command.length;
  if (budget.remaining < 0) return null;
  const readings = new Set(alternateDollarQuoteReadings(command, opts));
  const decoded = decodeShellQuotes(command);
  if (decoded !== command && onlyPrintsOrReads(command, heredocMode)) {
    readings.delete(decoded);
    readings.add(decodeShellQuotes(command, SHELL_READING_NEWLINE));
  } else if (decoded.includes('\\')) {
    readings.delete(decoded);
    readings.add(readNestedShellText(decoded, heredocMode));
  }
  readings.delete(command);
  for (const reading of readings) budget.remaining -= reading.length;
  return budget.remaining < 0 ? null : [...readings];
}

function commandRunsRemoteFetch(
  command: string,
  budget: ExpansionBudget,
  depth = 0,
  heredocMode: HeredocSplitMode = 'raw',
  seen: Map<string, number> = new Map(),
): boolean {
  if (depth >= MAX_EXEC_REVIEW_DEPTH) return true;
  const key = `${heredocMode}\0${command}`;
  if ((seen.get(key) ?? -1) >= depth) return false;
  seen.set(key, depth);
  const readings = shellQuoteReadings(command, budget, undefined, heredocMode);
  if (!readings || readings.some((reading) => commandRunsRemoteFetch(reading, budget, depth, heredocMode, seen))) return true;
  for (const { text } of splitExecutableSegments(command, undefined, heredocMode)) {
    const tokenized = tokenizeWithDecoded(text);
    const unwrapped = unwrapCommand(tokenized.tokens, undefined, false, tokenized.decoded, tokenized.unresolvedDecoded);
    const tokens = unwrapped.tokens;
    const bin = executableName(tokens[0] ?? '');
    if (bin === 'curl' || bin === 'wget') return true;
    if (shellPayloads(unwrapped).some((payload) => heredocModesFor(
      payload.text,
      nestedHeredocMode(command.includes('<<'), payload.text, heredocMode),
    ).some((mode) => commandRunsRemoteFetch(payload.text, budget, depth + 1, mode, seen)))) return true;
    if (bin === 'xargs') {
      const nested = xargsCommandTokens(tokens);
      if (nested === null) {
        if (tokens.slice(1).some((t) => { const e = executableName(t); return e === 'curl' || e === 'wget'; })) return true;
      } else if (nested.length > 0) {
        const nestedOffset = tokens.length - nested.length;
        const variants = decodedArgvVariants(
          nested,
          unwrapped.decodedTokens?.slice(nestedOffset),
          unwrapped.unresolvedDecodedTokens?.slice(nestedOffset),
        );
        if (variants.some((candidate) => commandRunsRemoteFetch(
          shellQuoteArgvForReview(candidate), budget, depth + 1, heredocMode, seen,
        ))) return true;
      }
    }
    if (bin === 'parallel') {
      const rest = tokens.slice(1);
      if (rest.some((t) => { const e = executableName(t); return e === 'curl' || e === 'wget'; })) return true;
      const shIdx = rest.findIndex((t) => SHELL_EXECUTORS.has(executableName(t)));
      if (shIdx >= 0) {
        const shOffset = 1 + shIdx;
        const variants = decodedArgvVariants(
          rest.slice(shIdx),
          unwrapped.decodedTokens?.slice(shOffset),
          unwrapped.unresolvedDecodedTokens?.slice(shOffset),
        );
        if (variants.some((candidate) => commandRunsRemoteFetch(
          shellQuoteArgvForReview(candidate), budget, depth + 1, heredocMode, seen,
        ))) return true;
      }
    }
  }
  return false;
}

function xargsCommandTokens(tokens: string[]): string[] | null {
  if (executableName(tokens[0] ?? '') !== 'xargs') return null;
  const longFlags = new Set([
    '--null', '--no-run-if-empty', '--verbose', '--interactive', '--exit',
    '--show-limits', '--open-tty', '--help', '--version',
    '--replace',
  ]);
  const longWithValue = /^(?:--arg-file|--delimiter|--eof|--max-lines|--max-args|--max-procs|--max-chars|--process-slot-var)$/;
  const longAttachedValue = /^(?:--arg-file|--delimiter|--eof|--replace|--max-lines|--max-args|--max-procs|--max-chars|--process-slot-var)=/;
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === '--') return tokens.slice(i + 1);
    if (longFlags.has(token)) { i++; continue; }
    if (longWithValue.test(token)) {
      if (i + 1 >= tokens.length) return [];
      i += 2;
      continue;
    }
    if (longAttachedValue.test(token)) { i++; continue; }
    if (/^-[0rtpxo]+$/.test(token)) { i++; continue; }
    if (/^-(?:a|d|E|I|L|n|P|s|J|R|S)$/.test(token)) {
      if (i + 1 >= tokens.length) return [];
      i += 2;
      continue;
    }
    if (/^-(?:a|d|E|I|L|n|P|s|J|R|S).+/.test(token)) { i++; continue; }
    if (/^-(?:e|i|l).*$/.test(token)) { i++; continue; }
    if (token.startsWith('-')) return null;
    return tokens.slice(i);
  }
  return [];
}

function serializeArgvForReview(tokens: string[]): string {
  return tokens.map((token) => JSON.stringify(token)).join(' ');
}

function substitutionRunsRemoteFetch(
  text: string,
  _kind: 'command' | 'process',
  budget: ExpansionBudget,
  depth = 0,
  heredocMode: HeredocSplitMode = 'raw',
): boolean {
  if (depth >= MAX_EXEC_REVIEW_DEPTH) return true;
  for (const body of substitutionBodies(text)) {
    if (commandRunsRemoteFetch(body, budget, 0, heredocMode)) return true;
    if (substitutionRunsRemoteFetch(body, _kind, budget, depth + 1, heredocMode)) return true;
  }
  return false;
}

function substitutionBodies(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const opensParen = (text[i] === '$' || text[i] === '<' || text[i] === '>') && text[i + 1] === '(';
    if (opensParen) {
      let depth = 1;
      let j = i + 2;
      let sq = false;
      let dq = false;
      let esc = false;
      for (; j < text.length && depth > 0; j++) {
        const c = text[j];
        if (esc) { esc = false; continue; }
        if (c === '\\' && !sq) { esc = true; continue; }
        if (c === "'" && !dq) { sq = !sq; continue; }
        if (c === '"' && !sq) { dq = !dq; continue; }
        if (sq || dq) continue;
        const dollarEnd = dollarQuoteEnd(text, j);
        if (dollarEnd > j) { j = dollarEnd - 1; continue; }
        if (c === '#' && (j === i + 2 || /[\s(){}<>;&|]/.test(text[j - 1]))) {
          while (j + 1 < text.length && text[j + 1] !== '\n') j++;
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      if (depth === 0) {
        const body = text.slice(i + 2, j - 1);
        const isArithmetic = text[i] === '$'
          && text[i + 2] === '('
          && body.startsWith('(')
          && body.endsWith(')')
          && !body.includes(';')
          && !body.includes('\n');
        out.push(isArithmetic ? `(${body})` : body);
        i = j - 1;
      }
      continue;
    }
    if (text[i] === '`') {
      let end = -1;
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '\\') { j++; continue; }
        if (text[j] === '`') { end = j; break; }
      }
      if (end > i) {
        out.push(text.slice(i + 1, end).replace(/\\`/g, '`'));
        i = end;
      }
    }
  }
  return out;
}

const POWERSHELL_DANGER_PATTERNS: readonly RegExp[] = [
  /\b(?:remove-item|rm|ri|rd|rmdir|del|erase)\b[\s\S]*?-(?:recurse|r|force|f)\b/i,
  /\b(?:format-volume|clear-disk|format-disk|remove-partition)\b/i,
  /\b(?:invoke-expression|iex)\b/i,
  /\b(?:invoke-webrequest|iwr|invoke-restmethod|irm)\b[\s\S]*\|\s*(?:iex|invoke-expression)\b/i,
];

function isPowerShellCommandPayloadFlag(name: string): boolean {
  return (name.length >= 2 && '-command'.startsWith(name))
    || name === '-commandwithargs'
    || name === '-cwa';
}

function powerShellNeedsConsent(tokens: string[]): boolean {
  if (!/^(?:pwsh|powershell)$/.test(executableName(tokens[0] ?? ''))) return false;
  let payload: string | null = null;
  for (let i = 1; i < tokens.length; i++) {
    const raw = tokens[i];
    const name = raw.split('=')[0].toLowerCase();
    if (name.length >= 2 && '-encodedcommand'.startsWith(name)) return true;
    if (isPowerShellCommandPayloadFlag(name)) {
      payload = raw.includes('=')
        ? [raw.slice(raw.indexOf('=') + 1), ...tokens.slice(i + 1)].join(' ')
        : tokens.slice(i + 1).join(' ');
      break;
    }
  }
  return payload !== null && POWERSHELL_DANGER_PATTERNS.some((re) => re.test(payload as string));
}

function highImpactExecutionNeedsConsent(
  command: string,
  budget: ExpansionBudget,
  depth = 0,
  heredocMode: HeredocSplitMode = 'raw',
  seen: Map<string, number> = new Map(),
): boolean {
  const key = `${heredocMode}\0${command}`;
  if ((seen.get(key) ?? -1) >= depth) return false;
  seen.set(key, depth);
  const readings = shellQuoteReadings(command, budget, undefined, heredocMode);
  if (!readings || readings.some((reading) => highImpactExecutionNeedsConsent(reading, budget, depth, heredocMode, seen))) return true;
  const split = splitExecutableSegmentsWithMeta(command, undefined, heredocMode);
  if (split.unterminatedHeredoc) return true;
  let pipeCarriesRemoteContent = false;
  for (const { text, fromPipe, separatorAfter } of split.segments) {
    const normalized = text.replace(/['"\\]/g, '');
    const unwrapped = unwrapCommand(tokenize(normalized));
    const tokens = unwrapped.tokens;
    if (unwrapped.wrapperUnresolved) return true;
    const bin = executableName(tokens[0] ?? '');
    const textTokenized = tokenizeWithDecoded(text);
    const rawUnwrapped = unwrapCommand(
      textTokenized.tokens,
      undefined,
      false,
      textTokenized.decoded,
      textTokenized.unresolvedDecoded,
    );
    const rawTokens = rawUnwrapped.tokens;
    const literalTokens = textTokenized.tokens;
    if (executableName(literalTokens[0] ?? '') === 'xargs'
      && (xargsReplacementDrivesCommand(literalTokens)
        || xargsStdinFillsProgramSlot(literalTokens))) return true;
    if (executableName(literalTokens[0] ?? '') === 'parallel'
      && parallelReplacementDrivesCommand(literalTokens)) return true;
    const rawBin = executableName(rawTokens[0] ?? '');
    if (fromPipe && !unwrapped.inspectionOnly) {
      if (interpreterReadsProgramFromStdin(tokens)
        || interpreterReadsProgramFromStdin(rawTokens)) return true;
      if (pipeCarriesRemoteContent
        && !isSafeReadonlyBin(bin, normalized, rawBin === bin ? rawTokens : tokens)) return true;
    }
    if (bin === 'eval' || rawBin === 'eval') return true;
    if (dumpsFullEnvironmentCommand(rawTokens)) return true;
    const subHeredocMode: HeredocSplitMode = split.hasHeredoc ? 'raw' : heredocMode;
    if (substitutionBodies(text).some(
      (body) => depth + 1 >= MAX_EXEC_REVIEW_DEPTH
        || highImpactExecutionNeedsConsent(body, budget, depth + 1, subHeredocMode, seen))) return true;
    if (powerShellNeedsConsent(rawTokens)) return true;
    if (rawUnwrapped.shell && text.includes(rawUnwrapped.shell.text)
      && matchesAnyVariant(ALWAYS_ASK_PATTERNS, deterministicScanVariants(rawUnwrapped.shell.text))) return true;
    if (shellPayloads(rawUnwrapped).some((payload) => heredocModesFor(
      payload.text,
      nestedHeredocMode(command.includes('<<'), payload.text, heredocMode),
    ).some((mode) => substitutionRunsRemoteFetch(payload.text, 'command', budget, 0, mode)
      || depth >= MAX_EXEC_REVIEW_DEPTH
      || highImpactExecutionNeedsConsent(payload.text, budget, depth + 1, mode, seen)))) return true;
    const cmdInner = cmdCommandPayload(rawTokens);
    if (cmdInner && (depth >= MAX_EXEC_REVIEW_DEPTH
      || highImpactExecutionNeedsConsent(cmdInner, budget, depth + 1, heredocMode, seen))) return true;
    const inlineCode = interpreterInlineCodePayload(rawTokens);
    if (inlineCode !== null && substitutionRunsRemoteFetch(inlineCode, 'command', budget, 0, heredocMode)) return true;
    if (executableName(rawTokens[0] ?? '') === 'xargs') {
      const nested = xargsCommandTokens(rawTokens);
      if (nested === null) {
        if (rawTokens.slice(1).some((token) => SHELL_EXECUTORS.has(executableName(token)))) return true;
      } else if (nested.length > 0) {
        const nestedOffset = rawTokens.length - nested.length;
        const variants = decodedArgvVariants(
          nested,
          rawUnwrapped.decodedTokens?.slice(nestedOffset),
          rawUnwrapped.unresolvedDecodedTokens?.slice(nestedOffset),
        );
        if (depth >= MAX_EXEC_REVIEW_DEPTH || variants.some((candidate) => highImpactExecutionNeedsConsent(
          shellQuoteArgvForReview(candidate), budget, depth + 1, heredocMode, seen,
        ))) {
          return true;
        }
      }
    }
    if ((bin === 'source' || bin === '.' || isPipeExecutor(bin))
      && (substitutionRunsRemoteFetch(text, 'process', budget, 0, heredocMode)
        || substitutionRunsRemoteFetch(text, 'command', budget, 0, heredocMode))) return true;
    const segmentFetchesRemoteContent = commandRunsRemoteFetch(text, budget, 0, heredocMode);
    pipeCarriesRemoteContent = separatorAfter === 'pipe'
      && (pipeCarriesRemoteContent || segmentFetchesRemoteContent);
  }
  return false;
}

type ShellReviewOptions = {
  cwd?: string;
  cwdUnknown?: boolean;
  platform?: NodeJS.Platform;
  writableRoots?: readonly string[];
  destructivePathResolution?: 'host' | 'unavailable' | 'lexical';
  startupFileWrites?: Map<string, boolean>;
  gitContentRead?: (read: GitRead) => boolean;
  gitConfigRead?: (read: GitRead) => boolean;
  budget?: ExpansionBudget;
};

type Budgeted<Options> = Options & { budget: ExpansionBudget };

export interface ReadOnlyShellInspectionOptions extends ShellReviewOptions {
  readonly allowReadOnlyGitFetch?: boolean;
  readonly readOnlyAttachmentPaths?: readonly string[];
}

export type GitRead = {
  sub: string;
  args: readonly string[];
  cwd?: string;
  usesInheritedGitRuntime?: boolean;
  metadataOnly?: boolean;
  priorSegmentsMayMutate?: boolean;
};

export type CredentialCommandOptions = ShellReviewOptions & {
  credentialTextTransform?: (text: string) => string;
  fileReadRequiresConsent?: (read: {
    operand: string;
    cwd?: string;
    priorSegmentsMayMutate: boolean;
  }) => boolean;
  sourceFileSelectors?: boolean;
  ripgrepConfigActive?: boolean;
  gitContentRead?: (read: GitRead) => boolean;
  gitConfigRead?: (read: GitRead) => boolean;
};

function resolveWritableRoots(
  workspaceRoots: readonly string[],
  explicit?: readonly string[],
): string[] {
  return [...(explicit ?? workspaceRoots.slice(0, 1))];
}

function positionalOperands(tokens: string[]): string[] {
  const out: string[] = [];
  let optionsEnded = false;
  for (const token of tokens) {
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith('-')) continue;
    out.push(token);
  }
  return out;
}

interface PowerShellOperandValueParams {
  scalar: readonly string[];
  list: readonly string[];
}

function operandsIncludingAttachedPowerShellPaths(
  args: string[],
  valueParams?: PowerShellOperandValueParams,
): string[] {
  const out: string[] = [];
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      const attached = powerShellLocationAttachedTarget(token);
      if (attached !== undefined) out.push(attached);
      if (valueParams !== undefined && attached === undefined) {
        const name = token.split(/[:=]/)[0].toLowerCase();
        const hasAttachedValue = token.length > name.length;
        const known = [...valueParams.scalar, ...valueParams.list];
        const candidates = known.includes(name)
          ? [name]
          : name.length >= 2
            ? known.filter((param) => param.startsWith(name))
            : [];
        const allList = candidates.length > 0
          && candidates.every((param) => valueParams.list.includes(param));
        const allScalar = candidates.length > 0
          && candidates.every((param) => valueParams.scalar.includes(param));
        if ((allList || allScalar) && !hasAttachedValue) {
          const value = args[i + 1];
          if (value !== undefined && !value.startsWith('-')) {
            if (allList) i = absorbPowerShellCommaList(args, i + 1).last;
            else i++;
          }
        }
      }
      continue;
    }
    out.push(token);
  }
  return out;
}

function charClassCanTraverse(target: string): boolean {
  for (const m of target.matchAll(/\[([^\]]*)\]/g)) {
    const body = m[1];
    if (/^[!^]/.test(body)) return true;
    if (body.includes('.') || body.includes('/')) return true;
    for (const rm of body.matchAll(/(.)-(.)/g)) {
      if (rm[1].charCodeAt(0) <= 0x2f && rm[2].charCodeAt(0) >= 0x2e) return true;
    }
  }
  return false;
}

function resolveDestructiveTargetPath(target: string): string | null {
  const absoluteTarget = nodePath.resolve(target);
  try {
    return normalizeSlashes(realpathSync(absoluteTarget));
  } catch {
    try {
      lstatSync(absoluteTarget);
      return null;
    } catch (lstatError) {
      const code = (lstatError as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    let ancestor = nodePath.dirname(absoluteTarget);
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        return normalizeSlashes(nodePath.join(
          realpathSync(ancestor),
          nodePath.relative(ancestor, absoluteTarget),
        ));
      } catch {
        try {
          lstatSync(ancestor);
          return null;
        } catch (lstatError) {
          const code = (lstatError as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
        }
        const parent = nodePath.dirname(ancestor);
        if (parent === ancestor) return null;
        ancestor = parent;
      }
    }
    return null;
  }
}

function destructiveTargetNeedsConsent(
  target: string,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): boolean {
  const writableRoots = resolveWritableRoots(workspaceRoots, opts.writableRoots);
  if (writableRoots.length === 0) return true;
  if (/[$`{}]/.test(target) || target.startsWith('~')) return true;
  if (charClassCanTraverse(target)) return true;
  if (opts.cwdUnknown && !isAbsolutePath(toForwardSlashes(target))) return true;
  const globIndex = target.search(/[*?[\]]/);
  const staticTarget = globIndex >= 0 ? (target.slice(0, globIndex) || '.') : target;
  const cwd = opts.cwd ?? workspaceRoots[0] ?? writableRoots[0];
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const candidates = [staticTarget];
  if (globIndex >= 0) {
    candidates.push(target.replace(/[[\]{}*?]/g, '') || '.');
  }
  return candidates.some((candidate) => {
    const normalizedTarget = normalizeTarget(candidate, [cwd]);
    const matchedRoot = writableRoots.find((root) =>
      isInsideWorkspace(normalizedTarget, [root], aliasFirmlinks));
    if (!matchedRoot) return true;
    const normalizedRoot = canonicalPath(matchedRoot, aliasFirmlinks);
    if (normalizedRoot === '/' || /^[A-Za-z]:\/$/.test(normalizedRoot)) return true;
    const lexicalTarget = canonicalPath(normalizedTarget, aliasFirmlinks);
    if (isProtectedSystemPath(lexicalTarget) || isSensitiveCredentialPath(lexicalTarget)) return true;
    if (opts.destructivePathResolution === 'unavailable') return true;
    if (opts.destructivePathResolution !== 'host') return lexicalTarget === normalizedRoot;

    const resolvedTarget = resolveDestructiveTargetPath(normalizedTarget);
    const resolvedRoot = resolveDestructiveTargetPath(matchedRoot);
    if (resolvedTarget === null || resolvedRoot === null) return true;
    const canonicalResolvedTarget = canonicalPath(resolvedTarget, aliasFirmlinks);
    const canonicalResolvedRoot = canonicalPath(resolvedRoot, aliasFirmlinks);
    if (
      isProtectedSystemPath(canonicalResolvedTarget)
      || isSensitiveCredentialPath(canonicalResolvedTarget)
    ) return true;
    if (!isInsideWorkspace(canonicalResolvedTarget, [canonicalResolvedRoot], aliasFirmlinks)) {
      return true;
    }
    return canonicalResolvedTarget === canonicalResolvedRoot;
  });
}

function startupFileWriteNeedsConsent(
  target: string,
  writableRoots: readonly string[],
  opts: ShellReviewOptions,
): boolean {
  const known = opts.startupFileWrites?.get(target);
  if (known !== undefined) return known;
  const evidence = opts.destructivePathResolution ?? 'lexical';
  const resolvedTarget = evidence === 'host' ? resolveDestructiveTargetPath(target) : null;
  const needsConsent = shellStartupWriteNeedsConsent(
    resolvedTarget === null ? [target] : [target, resolvedTarget],
    { platform: opts.platform ?? process.platform, evidence, writableRoots },
  );
  opts.startupFileWrites?.set(target, needsConsent);
  return needsConsent;
}

function writeTargetNeedsConsent(
  target: string,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): boolean {
  const reviewsOutsideWorkspace = opts.destructivePathResolution === 'host'
    || opts.destructivePathResolution === 'unavailable';
  if (/[$`{}]/.test(target) || target.startsWith('~')) return reviewsOutsideWorkspace;
  if (opts.cwdUnknown && !isAbsolutePath(toForwardSlashes(target))) return true;
  const writableRoots = resolveWritableRoots(workspaceRoots, opts.writableRoots);
  const cwd = opts.cwd ?? workspaceRoots[0] ?? writableRoots[0];
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const normalizedTarget = normalizeTarget(target, [cwd]);
  const lexicalTarget = canonicalPath(normalizedTarget, aliasFirmlinks);
  if (isProtectedSystemPath(lexicalTarget) || isSensitiveCredentialPath(lexicalTarget)) return true;
  const gitEvidence = opts.destructivePathResolution === 'host' ? 'host' : 'lexical';
  if (gitWriteNeedsConsent(lexicalTarget, gitEvidence)) return true;
  const matchedRoot = writableRoots.find((root) =>
    isInsideWorkspace(normalizedTarget, [root], aliasFirmlinks));
  if ((matchedRoot || reviewsOutsideWorkspace)
    && startupFileWriteNeedsConsent(normalizedTarget, writableRoots, opts)) return true;
  if (!matchedRoot) return false;
  if (opts.destructivePathResolution === 'unavailable') return true;
  if (opts.destructivePathResolution !== 'host') return false;

  const resolvedTarget = resolveDestructiveTargetPath(normalizedTarget);
  const resolvedRoot = resolveDestructiveTargetPath(matchedRoot);
  if (resolvedTarget === null || resolvedRoot === null) return true;
  const canonicalResolvedTarget = canonicalPath(resolvedTarget, aliasFirmlinks);
  const canonicalResolvedRoot = canonicalPath(resolvedRoot, aliasFirmlinks);
  if (
    isProtectedSystemPath(canonicalResolvedTarget)
    || isSensitiveCredentialPath(canonicalResolvedTarget)
    || gitWriteNeedsConsent(canonicalResolvedTarget, 'host')
  ) return true;
  return !isInsideWorkspace(
    canonicalResolvedTarget,
    [canonicalResolvedRoot],
    aliasFirmlinks,
  );
}

function findDeleteRoots(tokens: string[]): string[] {
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === '-D') { i += 2; continue; }
    if (/^-(?:[HLP]|O\d*)$/.test(token)) { i++; continue; }
    if (token === '--') { i++; break; }
    break;
  }
  const roots: string[] = [];
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith('-') || token === '!' || token === '(') break;
    roots.push(token);
  }
  return roots.length > 0 ? roots : ['.'];
}

function forcePushNeedsConsent(tokens: string[]): boolean {
  if (executableName(tokens[0] ?? '') !== 'git') return false;
  const pushIndex = tokens.indexOf('push');
  if (pushIndex < 0) return false;
  const args = tokens.slice(pushIndex + 1);
  const forced = args.some((token) =>
    /^(?:--force(?:-with-lease|-if-includes)?)(?:=|$)/.test(token)
    || /^-[^-]*f/.test(token)
    || token.startsWith('+'));
  if (!forced) return false;
  if (args.some((token) => /^(?:--all|--mirror|--tags)$/.test(token))) return true;
  const operands = positionalOperands(args);
  const refspecs = operands.length >= 2 ? operands.slice(1) : [];
  if (refspecs.length === 0) return true;
  return refspecs.some((refspec) => {
    const withoutForce = refspec.replace(/^\+/, '');
    const destination = (withoutForce.includes(':')
      ? withoutForce.slice(withoutForce.lastIndexOf(':') + 1)
      : withoutForce).replace(/^refs\/heads\//, '');
    if (!destination || /[$`*?[\]{}]/.test(destination)) return true;
    if (/^(?:HEAD|@|refs\/tags\/)/i.test(destination)) return true;
    return /^(?:main|master|trunk|develop(?:ment)?|prod(?:uction)?|staging|release(?:[/_-].*)?|hotfix(?:[/_-].*)?)$/i.test(destination);
  });
}

function destructiveRmTargets(tokens: string[]): string[] | null {
  if (executableName(tokens[0] ?? '') !== 'rm') return null;
  const args = tokens.slice(1);
  const destructive = args.some((token) =>
    /^-[^-]*[rRfF]/.test(token) || /^--(?:recursive|force|dir)(?:=|$)/.test(token));
  return destructive ? operandsIncludingAttachedPowerShellPaths(args) : null;
}

function dumpsFullEnvironmentCommand(tokens: string[]): boolean {
  const bin = executableName(tokens[0] ?? '');
  const args = tokens.slice(1);
  const operands = args.filter((a) => !a.startsWith('-'));
  if (bin === 'set') return args.length === 0;
  if (bin === 'export') return operands.length === 0;
  if (bin === 'declare' || bin === 'typeset') {
    return operands.length === 0;
  }
  return false;
}

function powerShellCommandPayload(tokens: string[]): string | null {
  if (!/^(?:pwsh|powershell)$/.test(executableName(tokens[0] ?? ''))) return null;
  for (let i = 1; i < tokens.length; i++) {
    const name = tokens[i].split('=')[0].toLowerCase();
    if (name.length >= 2 && '-encodedcommand'.startsWith(name)) return null;
    if (isPowerShellCommandPayloadFlag(name)) {
      return tokens[i].includes('=')
        ? [tokens[i].slice(tokens[i].indexOf('=') + 1), ...tokens.slice(i + 1)].join(' ')
        : tokens.slice(i + 1).join(' ');
    }
  }
  return null;
}

function cmdCommandPayload(tokens: string[]): string | null {
  if (executableName(tokens[0] ?? '') !== 'cmd') return null;
  for (let i = 1; i < tokens.length; i++) {
    if (/^\/\/?[ckr]$/i.test(tokens[i])) {
      return tokens.slice(i + 1).join(' ');
    }
  }
  return null;
}

function windowsDestructiveRmTargets(tokens: string[]): string[] | null {
  const bin = executableName(tokens[0] ?? '');
  if (bin !== 'rd' && bin !== 'rmdir' && bin !== 'del' && bin !== 'erase') return null;
  const args = tokens.slice(1);
  if (!args.some((token) => /^\/\/?s$/i.test(token))) return null;
  const targets = operandsIncludingAttachedPowerShellPaths(
    args.filter((token) => !/^\/\/?[a-zA-Z](?::|$)/.test(token)),
  );
  return targets.length > 0 ? targets : null;
}

const POWERSHELL_SET_LOCATION: ReadonlySet<string> = new Set(['set-location', 'sl', 'chdir']);

function powerShellLocationAttachedTarget(token: string): string | undefined {
  const name = token.split(/[:=]/)[0].toLowerCase();
  if (token.length === name.length) return undefined;
  const known = POWERSHELL_PATH_PARAMS;
  const matched = known.includes(name)
    ? [name]
    : name.length >= 2 ? known.filter((p) => p.startsWith(name)) : [];
  return matched.length === 1 ? token.slice(name.length + 1) : undefined;
}

type LocationOptionKind = 'target-next' | 'consumes-value' | 'standalone' | 'unprovable';

function powerShellLocationOptionKind(token: string, posixFlagsWin = false): LocationOptionKind {
  const name = token.split(/[:=]/)[0].toLowerCase();
  const attached = token.length > name.length;
  if (posixFlagsWin && name.length <= 2) return 'standalone';
  const known = [
    ...POWERSHELL_TARGET_PARAMS, ...POWERSHELL_VALUE_PARAMS, ...POWERSHELL_SWITCH_PARAMS,
  ];
  const candidates = known.includes(name)
    ? [name]
    : name.length >= 2 ? known.filter((p) => p.startsWith(name)) : [];
  if (candidates.length === 0) {
    return attached ? 'standalone' : 'unprovable';
  }
  if (candidates.every((p) => POWERSHELL_SWITCH_PARAMS.includes(p))) return 'standalone';
  if (attached) return 'standalone';
  const paths = candidates.filter((p) => POWERSHELL_PATH_PARAMS.includes(p));
  if (paths.length === candidates.length) return 'target-next';
  return paths.length > 0 ? 'unprovable' : 'consumes-value';
}

function directoryChangeTarget(tokens: string[]): { changesDirectory: boolean; target?: string } {
  const bin = executableName(tokens[0] ?? '');
  if (bin === 'source' || bin === '.' || bin === 'popd' || bin === 'pop-location') {
    return { changesDirectory: true };
  }
  const pushLike = bin === 'pushd' || bin === 'push-location';
  if (bin !== 'cd' && !pushLike && !POWERSHELL_SET_LOCATION.has(bin)) {
    return { changesDirectory: false };
  }
  if (bin === 'pushd' && tokens.slice(1).includes('-n')) return { changesDirectory: false };
  const posixFlagAliases = bin === 'cd' || bin === 'pushd';
  let optionsEnded = false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      const attached = powerShellLocationAttachedTarget(token);
      if (attached !== undefined) return { changesDirectory: true, target: attached };
      const kind = powerShellLocationOptionKind(token, posixFlagAliases);
      if (kind === 'unprovable') return { changesDirectory: true };
      if (kind === 'consumes-value') {
        const value = tokens[i + 1];
        if (value !== undefined && !value.startsWith('-')) i += 1;
        continue;
      }
      if (kind === 'standalone') continue;
      const value = tokens[i + 1];
      return value === undefined || value.startsWith('-')
        ? { changesDirectory: true }
        : { changesDirectory: true, target: value };
    }
    if (bin === 'pushd' && /^[+-]\d+$/.test(token)) {
      return { changesDirectory: true };
    }
    return { changesDirectory: true, target: token };
  }
  return { changesDirectory: true };
}

const FIND_EXEC_FLAG = /^-(?:exec|ok)(?:dir)?$/i;

function decodedArgvVariants(
  argv: string[],
  decodedArgv?: ReadonlyArray<string | null>,
  unresolvedDecodedArgv?: ReadonlyArray<string | null>,
): string[][] {
  if (!decodedArgv || decodedArgv.length !== argv.length) return [argv];
  const primary: string[] = [];
  let hasFallbackDiff = false;
  for (let i = 0; i < argv.length; i += 1) {
    const resolved = decodedArgv[i];
    if (resolved !== null) {
      primary.push(resolved);
    } else {
      primary.push(argv[i]!);
      const fallback = unresolvedDecodedArgv?.[i];
      if (fallback !== null && fallback !== undefined && fallback !== argv[i]) {
        hasFallbackDiff = true;
      }
    }
  }
  if (!hasFallbackDiff) return [primary];
  const secondary = argv.map((token, i) => decodedArgv[i] ?? unresolvedDecodedArgv?.[i] ?? token);
  return [primary, secondary];
}

function findExecCommands(
  tokens: string[],
  budget?: ExpansionBudget,
  decodedTokens?: ReadonlyArray<string | null>,
  unresolvedDecodedTokens?: ReadonlyArray<string | null>,
): {
  argv: string[];
  decodedArgv?: Array<string | null>;
  unresolvedDecodedArgv?: Array<string | null>;
  dirRelative: boolean;
  terminated: boolean;
}[] | null {
  const alignedDecoded = decodedTokens && decodedTokens.length === tokens.length ? decodedTokens : undefined;
  const alignedUnresolved = unresolvedDecodedTokens && unresolvedDecodedTokens.length === tokens.length
    ? unresolvedDecodedTokens
    : undefined;
  const out: {
    argv: string[];
    decodedArgv?: Array<string | null>;
    unresolvedDecodedArgv?: Array<string | null>;
    dirRelative: boolean;
    terminated: boolean;
  }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!FIND_EXEC_FLAG.test(tokens[i])) continue;
    let end = i + 1;
    while (
      end < tokens.length
      && !/^(?:\\?;|\+)$/.test(tokens[end])
      && alignedDecoded?.[end] !== ';'
      && alignedDecoded?.[end] !== '+'
    ) end++;
    const terminated = end < tokens.length;
    const starts = [i];
    for (let j = i + 1; j < end; j++) if (FIND_EXEC_FLAG.test(tokens[j])) starts.push(j);
    let suffixChars = 0;
    if (budget && starts.length > 1) {
      for (let j = i + 1; j < end; j++) suffixChars += tokens[j].length + 1;
    }
    let cursor = i + 1;
    for (const start of starts) {
      if (budget && starts.length > 1) {
        while (cursor <= start) {
          suffixChars -= tokens[cursor].length + 1;
          cursor += 1;
        }
        budget.remaining -= suffixChars;
        if (budget.remaining < 0) return null;
      }
      const argv = tokens.slice(start + 1, end);
      if (argv.length > 0) {
        out.push({
          argv,
          decodedArgv: alignedDecoded?.slice(start + 1, end),
          unresolvedDecodedArgv: alignedUnresolved?.slice(start + 1, end),
          dirRelative: /dir$/i.test(tokens[start]),
          terminated,
        });
      }
    }
    i = end;
  }
  return out;
}

function findHasDynamicRoots(tokens: string[]): boolean {
  return tokens.some((t) => /^--?files0?-from$/i.test(t) || /^--files-from$/i.test(t));
}

function execCommandRmTargets(
  argv: string[],
  depth: number,
  heredocMode: HeredocSplitMode = 'raw',
): string[] {
  const targets: string[] = [];
  const unwrapped = unwrapCommand(argv).tokens;
  const direct = destructiveRmTargets(unwrapped);
  if (direct) targets.push(...direct);
  const payload = shellCommandPayload(unwrapped);
  if (payload) targets.push(...(commandDestructiveRmTargets(payload, depth, heredocMode) ?? []));
  return targets;
}

function commandDestructiveRmTargets(
  command: string,
  depth = 0,
  heredocMode: HeredocSplitMode = 'raw',
): string[] | null {
  if (depth >= MAX_EXEC_REVIEW_DEPTH) return ['/'];
  let acc: string[] | null = null;
  for (const { text } of splitExecutableSegments(command, undefined, heredocMode)) {
    const tokenized = tokenizeWithDecoded(text);
    const unwrapped = unwrapCommand(tokenized.tokens, undefined, false, tokenized.decoded, tokenized.unresolvedDecoded);
    const tokens = unwrapped.tokens;
    const direct = destructiveRmTargets(tokens);
    if (direct) acc = [...(acc ?? []), ...direct];
    for (const payload of shellPayloads(unwrapped)) {
      const inner = commandDestructiveRmTargets(payload.text, depth + 1, heredocMode);
      if (inner) acc = [...(acc ?? []), ...inner];
    }
  }
  return acc;
}

function isMatchedPathPlaceholder(target: string): boolean {
  return target === '{}' || target === '{' || target === '}' || /^\$(?:\d+|[@*])$/.test(target);
}

const MATCHED_PATH_SENTINEL = '.cindy-matched-path';

const UNPROVABLE_MATCH_ROOT = '/etc/.cindy-unprovable-match';

function hasMatchedPathPlaceholder(argv: string[]): boolean {
  return argv.some((t) => isMatchedPathPlaceholder(t) || /\{\}|\$(?:\d+|[@*])/.test(t));
}

function substituteMatchedPath(token: string, sentinel: string): string {
  if (isMatchedPathPlaceholder(token)) return sentinel;
  return token.replace(/\{\}/g, sentinel).replace(/\$(?:\d+|[@*])/g, sentinel);
}

function shellQuoteArgvForReview(tokens: string[]): string {
  return tokens.map((t) => `'${t.replace(/'/g, "'\\''")}'`).join(' ');
}

function matchedPathSentinel(
  root: string,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): string | null {
  if (/[$`{}*?[\]]/.test(root) || root.startsWith('~')) return null;
  const base = opts.cwd ?? workspaceRoots[0];
  if (!isAbsolutePath(toForwardSlashes(root)) && (!base || opts.cwdUnknown)) return null;
  const resolved = trimTrailingSlashes(normalizeTarget(root, base ? [base] : []));
  return `${resolved}/${MATCHED_PATH_SENTINEL}`;
}

function copiedGitEntryTargets(tokens: string[]): string[] {
  const bin = executableName(tokens[0] ?? '');
  if (!/^(?:cp|ln|install|rsync)$/.test(bin)) return [];
  const destination = argumentWriteTargets(tokens)[0] ?? (bin === 'ln' ? '.' : undefined);
  if (destination === undefined) return [];
  return positionalOperands(tokens.slice(1))
    .map((source) => `${destination}/${baseName(source)}`)
    .filter((target) => gitWriteNeedsConsent(target, 'lexical'));
}

function systemWriteTargetsInSegment(
  segment: string,
  tokens: string[],
  workspaceRoots: string[],
  opts: ShellReviewOptions,
  scanPowerShellDotNet: boolean,
): boolean {
  const dynamicRedirectUnprovable = (opts.platform ?? process.platform) === 'win32';
  const targets = [
    ...redirectionTargets(segment).map((t) =>
      dynamicRedirectUnprovable && POWERSHELL_DYNAMIC_TARGET.test(t) ? UNPROVABLE_WRITE_TARGET : t),
    ...copiedStartupFileTargets(tokens, opts.platform ?? process.platform),
    ...(scanPowerShellDotNet ? powerShellDotNetWriteTargets(segment) : []),
    ...argumentWriteTargets(tokens),
    ...copiedGitEntryTargets(tokens),
  ];
  if (targets.length === 0) return false;
  if (targets.includes(UNPROVABLE_WRITE_TARGET)) return true;
  if (targets.some((t) => isProtectedProviderPath(stripGlobWriteMarker(t)))) return true;
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const base = opts.cwd ?? workspaceRoots[0];
  return targets.some((rawTarget) => {
    const isGlob = rawTarget.startsWith(GLOB_WRITE_TARGET_PREFIX);
    const t = stripFileSystemQualifier(isGlob
      ? rawTarget.slice(GLOB_WRITE_TARGET_PREFIX.length)
      : rawTarget);
    if (isGlob) {
      const pattern = t;
      if (WILDCARD_IN_DRIVE_QUALIFIER.test(pattern)) return true;
      const concrete = pattern.split(/([\\/])/)
        .map((part) => (POWERSHELL_WILDCARD.test(part) ? GLOB_COMPONENT_PLACEHOLDER : part))
        .join('');
      if (opts.cwdUnknown && !isAbsolutePath(toForwardSlashes(concrete))) return true;
      const resolved = canonicalPath(normalizeTarget(concrete, [base]), aliasFirmlinks);
      if (isProtectedProviderPath(resolved) || isProtectedSystemPath(resolved)) return true;
      if (!isInsideWorkspace(resolved, workspaceRoots, aliasFirmlinks)) return true;
      return writeTargetNeedsConsent(concrete, workspaceRoots, opts);
    }
    return [t, t.replace(/\\(.)/g, '$1'), t.replace(/`/g, '')].some((v) => {
      const forward = toForwardSlashes(v);
      if (opts.cwdUnknown && !isAbsolutePath(forward)) return true;
      return writeTargetNeedsConsent(v, workspaceRoots, opts);
    });
  });
}

function copiedStartupFileTargets(tokens: string[], platform: NodeJS.Platform): string[] {
  const bin = executableName(tokens[0] ?? '');
  if (!/^(?:cp|mv|ln|install|rsync)$/.test(bin)) return [];
  const destination = argumentWriteTargets(tokens).at(-1);
  const operands = positionalOperands(tokens.slice(1));
  const directory = bin === 'ln' && operands.length === 1 ? '.' : destination;
  if (directory === undefined || directory === UNPROVABLE_WRITE_TARGET) return [];
  return operands.map(baseName)
    .filter((name) => isShellStartupFileName(name, platform))
    .map((name) => `${directory}/${name}`);
}

const GLOB_COMPONENT_PLACEHOLDER = '\u0000globpart';

const POWERSHELL_PIPELINE_PASSTHROUGH: ReadonlySet<string> = new Set([
  'where-object', 'where', '?', 'sort-object', 'sort', 'select-object', 'select',
  'get-unique', 'gu', 'tee-object', 'tee',
]);

const POWERSHELL_PATH_ENUMERATORS: ReadonlySet<string> = new Set([
  'get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi', 'resolve-path', 'rvpa',
]);

const PATH_ENUMERATOR_COMMON_SCALARS = [
  ...POWERSHELL_COMMON_VALUE_PARAMS, '-credential',
];
const GET_CHILD_ITEM_VALUE_PARAMS: PowerShellOperandValueParams = {
  scalar: [...PATH_ENUMERATOR_COMMON_SCALARS, '-attributes', '-depth', '-filter'],
  list: ['-include', '-exclude'],
};
const GET_ITEM_VALUE_PARAMS: PowerShellOperandValueParams = {
  scalar: [...PATH_ENUMERATOR_COMMON_SCALARS, '-filter', '-stream'],
  list: ['-include', '-exclude'],
};
const RESOLVE_PATH_VALUE_PARAMS: PowerShellOperandValueParams = {
  scalar: [...PATH_ENUMERATOR_COMMON_SCALARS, '-relativebasepath'],
  list: [],
};

const POWERSHELL_PATH_ENUMERATOR_VALUE_PARAMS: ReadonlyMap<
  string,
  PowerShellOperandValueParams
> = new Map([
  ...['get-childitem', 'gci', 'dir', 'ls'].map((name) => [name, GET_CHILD_ITEM_VALUE_PARAMS] as const),
  ...['get-item', 'gi'].map((name) => [name, GET_ITEM_VALUE_PARAMS] as const),
  ...['resolve-path', 'rvpa'].map((name) => [name, RESOLVE_PATH_VALUE_PARAMS] as const),
]);

function matchesPowerShellParam(token: string, full: string): boolean {
  if (!token.startsWith('-')) return false;
  const name = token.slice(1).split(/[:=]/)[0].toLowerCase();
  return name.length > 0 && full.startsWith(name);
}

function pipelineStageReplacesSource(tokens: string[]): boolean {
  return tokens.slice(1).some((token) =>
    token.startsWith('@')
    || matchesPowerShellParam(token, 'inputobject')
    || matchesPowerShellParam(token, 'expandproperty'));
}

function enumeratorEmitsRelativeNames(tokens: string[]): boolean {
  return tokens.slice(1).some((token) => matchesPowerShellParam(token, 'name'));
}

function hasExplicitPathArgument(tokens: string[]): boolean {
  const spec = POWERSHELL_WRITE_CMDLETS.get(executableName(tokens[0] ?? ''));
  if (!spec) return false;
  const known = [
    ...POWERSHELL_TARGET_PARAMS, ...POWERSHELL_VALUE_PARAMS, ...POWERSHELL_SWITCH_PARAMS,
  ];
  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('-')) return true;
    const name = token.split(/[:=]/)[0].toLowerCase();
    const attached = token.length > name.length;
    const candidates = known.includes(name)
      ? [name]
      : name.length >= 2 ? known.filter((p) => p.startsWith(name)) : [];
    const paramRole = powerShellParamRole(candidates, spec);
    if (paramRole === null) continue;
    if (candidates.every((candidate) => POWERSHELL_ITEM_PARAMS.includes(candidate))) return true;
    if (paramRole.role !== 'switch' && !attached) {
      const value = args[i + 1];
      if (value !== undefined && !value.startsWith('-')) i++;
    }
  }
  return false;
}

const POWERSHELL_ITEM_PARAMS: readonly string[] = [
  '-path', '-literalpath', '-lp', '-pspath', '-filepath', '-outfile', '-outputdirectory',
];

function pipelineFedWriteTargetNeedsConsent(
  tokens: string[],
  upstreamOperands: readonly string[] | null,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): boolean {
  const spec = POWERSHELL_WRITE_CMDLETS.get(executableName(tokens[0] ?? ''));
  if (!spec) return false;
  if (spec.targets === 'last' && spec.sources !== true) return false;
  if (hasExplicitPathArgument(tokens)) return false;
  if (upstreamOperands === null) return true;
  const candidates = upstreamOperands.length > 0 ? upstreamOperands : ['.'];
  return candidates.some((raw) => {
    const t = stripFileSystemQualifier(raw);
    if (POWERSHELL_DYNAMIC_TARGET.test(t) || isPowerShellExpressionToken(t)
      || POWERSHELL_SPLAT_TOKEN.test(t)) return true;
    if (isProtectedProviderPath(t)) return true;
    const concrete = t.split(/([\\/])/)
      .map((part) => (POWERSHELL_WILDCARD.test(part) ? GLOB_COMPONENT_PLACEHOLDER : part))
      .join('');
    if (opts.cwdUnknown && !isAbsolutePath(toForwardSlashes(concrete))) return true;
    return writeTargetNeedsConsent(concrete, workspaceRoots, opts);
  });
}

const EXECUTABLE_SCRIPT_BLOCK = /(?:^|[\s;|&(])[&.]\s*\{|-scriptblock\s*[:=]?\s*\{/i;

function braceBlockPayloads(command: string): { payloads: string[]; unbalanced: boolean } {
  const payloads: string[] = [];
  let depth = 0;
  let start = -1;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote !== null) {
      if (quote === '"' && ch === '`' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`') {
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i + 1;
      depth += 1;
      continue;
    }
    if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) payloads.push(command.slice(start, i));
      continue;
    }
  }
  return { payloads, unbalanced: depth > 0 };
}

function scopedDestructionReadingNeedsConsent(
  command: string,
  workspaceRoots: string[],
  opts: Budgeted<InternalShellReviewOptions>,
  depth = 0,
  scanPowerShellDotNet = true,
  seen: Map<string, number> = new Map(),
): boolean {
  const powerShellQuotes = (opts.platform ?? process.platform) === 'win32';
  const heredocMode = opts.heredocMode ?? 'raw';
  const key = `${heredocMode}\0${opts.cwdUnknown ? '?' : (opts.cwd ?? '')}\0${scanPowerShellDotNet ? 1 : 0}\0${command}`;
  if ((seen.get(key) ?? -1) >= depth) return false;
  seen.set(key, depth);
  const readings = shellQuoteReadings(command, opts.budget, { powerShellQuotes }, heredocMode);
  if (!readings || readings.some((reading) =>
    scopedDestructionNeedsConsent(reading, workspaceRoots, opts, depth, scanPowerShellDotNet, seen))) return true;
  const split = splitExecutableSegmentsWithMeta(command, { powerShellQuotes }, heredocMode);
  if (split.unterminatedHeredoc) return true;
  for (const chunk of split.chunks) {
    const blocks = braceBlockPayloads(normalizeDollarQuotes(chunk, { powerShellQuotes }));
    if (blocks.payloads.length > 0 || blocks.unbalanced) {
      if ((blocks.unbalanced || depth >= MAX_EXEC_REVIEW_DEPTH)
        && EXECUTABLE_SCRIPT_BLOCK.test(chunk)) return true;
      if (depth < MAX_EXEC_REVIEW_DEPTH) {
        const blockOpts = split.hasHeredoc ? { ...opts, heredocMode: 'raw' as const } : opts;
        for (const inner of blocks.payloads) {
          if (inner.trim().length > 0
            && scopedDestructionNeedsConsent(
              inner, workspaceRoots, blockOpts, depth + 1, scanPowerShellDotNet, seen)) return true;
        }
      }
    }
  }
  let currentCwd: string | undefined = opts.cwd ?? workspaceRoots[0];
  let currentCwdUnknown = opts.cwdUnknown === true;
  let upstreamOperands: string[] | null = null;
  for (const { text: segment, fromPipe, separatorAfter } of split.segments) {
    const tokenized = tokenizeWithDecoded(segment, { powerShellQuotes });
    const unwrapped = unwrapCommand(
      tokenized.tokens,
      currentCwd,
      currentCwdUnknown,
      tokenized.decoded,
      tokenized.unresolvedDecoded,
    );
    const tokens = unwrapped.tokens;
    if (unwrapped.wrapperUnresolved) return true;
    const segmentOpts: Budgeted<ShellReviewOptions> = {
      ...opts,
      cwd: unwrapped.cwd,
      cwdUnknown: unwrapped.cwdUnknown,
    };
    const bin = executableName(tokens[0] ?? '');
    if (systemWriteTargetsInSegment(
      segment, tokens, workspaceRoots, segmentOpts, scanPowerShellDotNet)) return true;
    if (unwrapped.writes.some(({ target, cwd, cwdUnknown }) => systemWriteTargetsInSegment(
      '', ['tee', '--', target], workspaceRoots, { ...opts, cwd, cwdUnknown }, false))) return true;
    if (fromPipe
      && pipelineFedWriteTargetNeedsConsent(tokens, upstreamOperands, workspaceRoots, segmentOpts)) {
      return true;
    }
    const rmTargets = destructiveRmTargets(tokens);
    if (rmTargets?.some((target) =>
      destructiveTargetNeedsConsent(target, workspaceRoots, segmentOpts))) return true;
    const winRmTargets = windowsDestructiveRmTargets(tokens);
    if (winRmTargets?.some((target) =>
      destructiveTargetNeedsConsent(target, workspaceRoots, segmentOpts))) return true;
    if (shellPayloads(unwrapped).some(({ text, cwd, cwdUnknown }) => depth >= MAX_EXEC_REVIEW_DEPTH
      || scopedDestructionNeedsConsent(
        text,
        workspaceRoots,
        { ...opts, cwd, cwdUnknown, heredocMode: nestedHeredocMode(command.includes('<<'), text, heredocMode) },
        depth + 1,
        scanPowerShellDotNet,
        seen,
      ))) {
      return true;
    }
    const cmdPayload = cmdCommandPayload(tokens);
    if (cmdPayload && (depth >= MAX_EXEC_REVIEW_DEPTH || scopedDestructionNeedsConsent(
      cmdPayload, workspaceRoots, segmentOpts, depth + 1, scanPowerShellDotNet, seen))) {
      return true;
    }
    const psPayload = powerShellCommandPayload(tokens);
    if (psPayload && (depth >= MAX_EXEC_REVIEW_DEPTH || scopedDestructionNeedsConsent(
      psPayload, workspaceRoots, segmentOpts, depth + 1, scanPowerShellDotNet, seen))) {
      return true;
    }
    if (bin === 'find') {
      const findRoots = findDeleteRoots(tokens);
      const deletes = tokens.some((token) => token === '-delete');
      const dynamicRoots = findHasDynamicRoots(tokens);
      let execMatchedRm = false;
      const actions = findExecCommands(tokens, opts.budget, unwrapped.decodedTokens, unwrapped.unresolvedDecodedTokens);
      if (!actions) return true;
      for (const { argv, decodedArgv, unresolvedDecodedArgv, dirRelative } of actions) {
        const execScope = dirRelative ? { ...segmentOpts, cwdUnknown: true } : segmentOpts;
        for (const candidateArgv of decodedArgvVariants(argv, decodedArgv, unresolvedDecodedArgv)) {
          const rmTargetsInExec = execCommandRmTargets(candidateArgv, depth + 1, heredocMode);
          if (rmTargetsInExec.some((target) => !isMatchedPathPlaceholder(target)
            && destructiveTargetNeedsConsent(target, workspaceRoots, execScope))) return true;
          if (rmTargetsInExec.some(isMatchedPathPlaceholder)) execMatchedRm = true;
          const concreteRoots = hasMatchedPathPlaceholder(candidateArgv)
            ? (dynamicRoots ? [UNPROVABLE_MATCH_ROOT] : findRoots)
            : [null];
          for (const root of concreteRoots) {
            let innerArgv = candidateArgv;
            if (root !== null) {
              const sentinel = matchedPathSentinel(root, workspaceRoots, segmentOpts);
              if (sentinel === null) return true;
              innerArgv = candidateArgv.map((t) => substituteMatchedPath(t, sentinel));
            }
            if (depth >= MAX_EXEC_REVIEW_DEPTH || scopedDestructionNeedsConsent(
              shellQuoteArgvForReview(innerArgv), workspaceRoots, execScope, depth + 1,
              scanPowerShellDotNet, seen)) return true;
          }
        }
      }
      if (deletes || execMatchedRm) {
        if (dynamicRoots) return true;
        if (findRoots.some((target) =>
          destructiveTargetNeedsConsent(target, workspaceRoots, segmentOpts))) return true;
      }
    }
    const nestedRm = tokens.findIndex((token) => executableName(token) === 'rm');
    if ((bin === 'xargs' || bin === 'parallel') && nestedRm >= 0
      && destructiveRmTargets(tokens.slice(nestedRm)) !== null) return true;
    if (bin === 'xargs') {
      const nested = xargsCommandTokens(tokens);
      if (nested === null) {
        if (tokens.slice(1).some((token) => SHELL_EXECUTORS.has(executableName(token)))) return true;
      } else if (nested.length > 0) {
        const nestedOffset = tokens.length - nested.length;
        const variants = decodedArgvVariants(
          nested,
          unwrapped.decodedTokens?.slice(nestedOffset),
          unwrapped.unresolvedDecodedTokens?.slice(nestedOffset),
        );
        if (depth >= MAX_EXEC_REVIEW_DEPTH || variants.some((candidate) => scopedDestructionNeedsConsent(
          powerShellQuotes ? serializeArgvForReview(candidate) : shellQuoteArgvForReview(candidate),
          workspaceRoots,
          segmentOpts,
          depth + 1,
          scanPowerShellDotNet,
          seen,
        ))) {
          return true;
        }
      }
    }
    if (bin === 'parallel'
      && tokens.slice(1).some((token) => SHELL_EXECUTORS.has(executableName(token)))) return true;
    if (forcePushNeedsConsent(tokens)) return true;

    const replacesSource = pipelineStageReplacesSource(tokens);
    if (!POWERSHELL_PIPELINE_PASSTHROUGH.has(bin) || replacesSource) {
      if (!POWERSHELL_PATH_ENUMERATORS.has(bin) || replacesSource) {
        upstreamOperands = null;
      } else {
        const operands = operandsIncludingAttachedPowerShellPaths(
          tokens.slice(1),
          POWERSHELL_PATH_ENUMERATOR_VALUE_PARAMS.get(bin),
        );
        const emitted: string[] | null =
          operands.length > 0 ? operands : (fromPipe ? upstreamOperands : ['.']);
        upstreamOperands = enumeratorEmitsRelativeNames(tokens) && emitted !== null
          ? [...emitted, '.']
          : emitted;
      }
    }

    if (unwrapped.isolatesCwd) continue;
    const cwdChange = directoryChangeTarget(tokens);
    if (!cwdChange.changesDirectory || separatorAfter === 'pipe' || separatorAfter === 'background') {
      continue;
    }
    if (separatorAfter === 'or') {
      currentCwd = undefined;
      currentCwdUnknown = true;
      continue;
    }
    const nextCwd = resolveCwdTarget(
      cwdChange.target,
      unwrapped.cwd,
      unwrapped.cwdUnknown,
    );
    currentCwd = nextCwd.cwd;
    currentCwdUnknown = nextCwd.cwdUnknown;
  }
  return false;
}

function shellCommandReadings(
  command: string,
  platform: NodeJS.Platform | undefined,
  heredocMode: HeredocSplitMode = 'raw',
): string[] {
  return posixBackslashReadings(command, {
    drivePaths: (platform ?? process.platform) === 'win32',
    heredocs: heredocMode === 'heredoc',
  });
}

function scopedDestructionNeedsConsent(
  command: string,
  workspaceRoots: string[],
  opts: Budgeted<InternalShellReviewOptions>,
  depth = 0,
  scanPowerShellDotNet = true,
  seen: Map<string, number> = new Map(),
): boolean {
  for (const heredocMode of heredocModesFor(command, opts.heredocMode)) {
    const modeOpts = { ...opts, heredocMode };
    if (shellCommandReadings(command, opts.platform, heredocMode).some((reading) =>
      scopedDestructionReadingNeedsConsent(reading, workspaceRoots, modeOpts, depth, scanPowerShellDotNet, seen))) {
      return true;
    }
  }
  return false;
}

function isSafeReadonlyBin(bin: string, segment: string, tokens: string[]): boolean {
  if (!SAFE_READONLY_BINS.has(bin)) return false;
  if (bin === 'find' && /-(?:exec(?:dir)?|ok(?:dir)?|delete)\b|-f(?:print[f0]?|ls)\b/.test(segment)) return false;
  if ((bin === 'yq' || bin === 'jq')
    && /(?<!\.)\b(?:env|strenv|envsubst)\b|\$ENV\b/.test(segment)) return false;
  return readonlyCommandArgumentsAreSafe(bin, tokens.slice(1));
}

const SAFE_SED_SUBSTITUTE_DELIMITERS: ReadonlySet<string> = new Set(['/', '|', '#', '@', ':', ',', '~', '%']);

function isSafeReadonlySedSubstitution(script: string): boolean {
  if (/[\r\n]/.test(script)) return false;
  const addrMatch = /^(?:\d+(?:,(?:\d+|\$))?)?s/.exec(script);
  if (!addrMatch) return false;
  const delimIndex = addrMatch[0].length;
  const delim = script[delimIndex];
  if (!delim || !SAFE_SED_SUBSTITUTE_DELIMITERS.has(delim)) return false;
  let delimCount = 0;
  let escaped = false;
  let flagsStart = -1;
  for (let i = delimIndex + 1; i < script.length; i++) {
    const ch = script[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === delim) {
      delimCount += 1;
      if (delimCount === 2) {
        flagsStart = i + 1;
        break;
      }
    }
  }
  if (delimCount !== 2 || flagsStart < 0) return false;
  return /^[gipI0-9]*$/.test(script.slice(flagsStart));
}

function isSafeReadonlySed(tokens: string[]): boolean {
  let script: string | null = null;
  let optionsEnded = false;
  for (const t of tokens.slice(1)) {
    if (!optionsEnded && t === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && t.startsWith('-')) {
      if (!/^-[nEr]+$/.test(t)) return false;
      continue;
    }
    if (script === null) {
      script = t;
      continue;
    }
  }
  return script !== null && (
    /^\d+(?:,(?:\d+|\$))?p$/.test(script) || isSafeReadonlySedSubstitution(script)
  );
}

const AWK_SCRIPT_SIDE_EFFECT =
  /\\\r?\n|\b(?:print|printf)\b[\s\S]*[>|]|\b(?:PROCINFO|SYMTAB|FUNCTAB)\b|@|\/dev\/(?:tcp|udp|inet|fd|pid)\b/i;

function isSafeReadonlyAwk(bin: string, tokens: readonly string[]): boolean {
  if (!/^[gmn]?awk$/.test(bin)) return false;
  let script: string | null = null;
  let optionsEnded = false;
  const fileOperands: string[] = [];
  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (!optionsEnded && t === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && t.startsWith('-') && t !== '-') {
      if (t === '-F' || t === '-v' || t === '--field-separator' || t === '--assign') {
        if (i + 1 >= args.length) return false;
        i += 1;
        continue;
      }
      if (/^-(?:F|v).+/.test(t) || /^--(?:field-separator|assign)=/.test(t)) {
        continue;
      }
      if (t === '--posix' || t === '--traditional' || t === '--non-decimal-data') {
        continue;
      }
      return false;
    }
    if (script === null) {
      script = t;
      continue;
    }
    fileOperands.push(t);
  }
  if (!script) return false;
  if (AWK_SCRIPT_EXECUTES_COMMANDS.test(script) || AWK_SCRIPT_SIDE_EFFECT.test(script)) {
    return false;
  }
  return fileOperands.every((operand) =>
    !isSensitiveCredentialPath(operand) && !shellOperandCouldMatchDotenv(operand));
}

const SAFE_GH_READONLY_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pr', new Set(['view', 'list', 'diff', 'checks', 'status'])],
  ['issue', new Set(['view', 'list', 'status'])],
  ['run', new Set(['view', 'list'])],
  ['release', new Set(['view', 'list'])],
  ['repo', new Set(['view'])],
  ['workflow', new Set(['view', 'list'])],
  ['label', new Set(['list'])],
  ['gist', new Set(['view', 'list'])],
  ['search', new Set(['repos', 'issues', 'prs', 'code', 'commits'])],
  ['auth', new Set(['status'])],
]);

function isSafeReadonlyGh(tokens: string[]): boolean {
  const command = tokens[1];
  const sub = tokens[2];
  if (!command || command.startsWith('-') || !sub || sub.startsWith('-')) return false;
  const safeSubs = SAFE_GH_READONLY_SUBCOMMANDS.get(command.toLowerCase());
  if (!safeSubs || !safeSubs.has(sub.toLowerCase())) return false;
  return tokens.slice(3).every((t) => {
    if (/^--web(?:$|=)/.test(t)) return false;
    if (/^--show-token(?:$|=)/.test(t)) return false;
    if (/^-[a-zA-Z]*[wt]/.test(t)) return false;
    return true;
  });
}

function isFetchTargetToken(t: string): boolean {
  return (
    /^https?:\/\//i.test(t) ||
    /^[\w.-]+\.[a-z]{2,}(?:[:/].*)?$/i.test(t) ||
    /^localhost(?::\d+)?(?:[/?].*)?$/i.test(t) ||
    /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?].*)?$/.test(t)
  );
}

function parseNumericHostComponent(p: string): number | null {
  if (/^0[xX][0-9a-fA-F]+$/.test(p)) return parseInt(p.slice(2), 16);
  if (/^0[0-7]+$/.test(p)) return parseInt(p, 8);
  if (p === '0') return 0;
  if (/^[1-9]\d*$/.test(p)) return Number(p);
  return null;
}

const NUL_AND_REST = new RegExp(`${String.fromCharCode(0)}[\\s\\S]*$`);
const HOST_CONTROL_CHARS = new RegExp('[\\s\\u0000-\\u001f\\u007f]', 'g');

function isInternalFetchTarget(t: string): boolean {
  if (t.length > MAX_AUTO_REVIEW_STATIC_TEXT_CHARS) return true;
  const forms: string[] = [t];
  let cur = t;
  for (let round = 0; round < 3 && /%[0-9a-fA-F]{2}/.test(cur); round++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (decoded === cur) break;
    cur = decoded;
    forms.push(cur);
  }
  return forms.some(isInternalFetchHostForm);
}

function fetchHostOf(t: string): string {
  return t
    .replace(/^[a-z][\w+.-]*:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/^[^@]*@/, '')
    .replace(/:\d+$/, '')
    .replace(NUL_AND_REST, '')
    .replace(HOST_CONTROL_CHARS, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

function fetchHostIpv4Prefix(host: string): { a: number; b: number; unprovable?: boolean } | null {
  const NUMERIC = /^(?:0[xX][0-9a-fA-F]+|\d+)$/;
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((q) => NUMERIC.test(q))) {
    const p0 = parseNumericHostComponent(parts[0]);
    const p1 = parseNumericHostComponent(parts[1]);
    if (p0 === null || p1 === null) return { a: -1, b: -1, unprovable: true };
    return { a: p0, b: parts.length === 2 ? (p1 >>> 16) & 255 : p1 };
  }
  if (NUMERIC.test(host)) {
    const n = parseNumericHostComponent(host);
    if (n === null) return { a: -1, b: -1, unprovable: true };
    if (n >= 0 && n <= 0xffffffff) return { a: (n >>> 24) & 255, b: (n >>> 16) & 255 };
  }
  return null;
}

function isCloudMetadataFetchTarget(t: string): boolean {
  const forms: string[] = [t];
  let cur = t;
  for (let round = 0; round < 3 && /%[0-9a-fA-F]{2}/.test(cur); round++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(cur);
    } catch {
      return false;
    }
    if (decoded === cur) break;
    cur = decoded;
    forms.push(cur);
  }
  return forms.some((form) => {
    const host = fetchHostOf(form);
    if (host === 'metadata.google.internal' || host.endsWith('.internal')) return true;
    const ip = fetchHostIpv4Prefix(host);
    return ip !== null && ip.a === 169 && ip.b === 254;
  });
}

function isInternalFetchHostForm(t: string): boolean {
  const host = fetchHostOf(t);
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::1') return true;
  if (host === 'metadata.google.internal' || host.endsWith('.internal')) return true;
  if (host.startsWith('[')) return true;
  const ip = fetchHostIpv4Prefix(host);
  if (ip === null) return false;
  if (ip.unprovable) return true;
  const { a, b } = ip;
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isSafeFetch(bin: string, segment: string, tokens: string[]): boolean {
  if (bin !== 'curl') return false;
  const options = scanCurlGetOptions(tokens.slice(1));
  if (!options) return false;
  if (/%output\{/i.test(segment)) return false;
  const positional = tokens.slice(1).filter((t) => !t.startsWith('-'));
  if (positional.some((t) => /^[a-z][\w+.-]*:\/\//i.test(t) && !/^https?:\/\//i.test(t))) return false;
  if (positional.some((t) => /^https?:\/\/[^/?#]*@/i.test(t))) return false;
  if (positional.some((t) => t.includes('?'))) return false;
  const globOff = options.some(({ name }) => name === 'g' || name === 'globoff');
  if (!globOff && positional.some((t) => isFetchTargetToken(t) && /[{}[\]]/.test(t))) return false;
  const targets = positional.filter(isFetchTargetToken);
  if (targets.length === 0) return false;
  if (targets.some(isInternalFetchTarget)) return false;
  return true;
}

const SAFE_GIT_GLOBAL_FLAGS: ReadonlySet<string> = new Set([
  '--no-pager', '--no-replace-objects', '--bare',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs',
  '--icase-pathspecs', '--no-optional-locks',
]);

function isTrustedGitCwdPath(
  target: string | undefined,
  workspaceRoots: string[],
  cwd: string | undefined,
  cwdUnknown: boolean,
  platform: NodeJS.Platform | undefined,
): boolean {
  if (!target || /[$`~{}*?[\]]/.test(target) || cwdUnknown) return false;
  const forward = toForwardSlashes(target);
  if (!isAbsolutePath(forward) || forward.split('/').slice(1).some((part) => part === '' || part === '.' || part === '..')) return false;
  const base = cwd ?? workspaceRoots[0];
  if (!base) return false;
  const aliasFirmlinks = (platform ?? process.platform) === 'darwin';
  return canonicalPath(forward, aliasFirmlinks) === canonicalPath(base, aliasFirmlinks);
}

function parseGitInvocation(
  tokens: string[],
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): { sub?: string; args: string[] } | undefined {
  let index = 1;
  const allowConfigOverrides = opts.gitContentRead !== undefined || opts.gitConfigRead !== undefined;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      index++;
      break;
    }
    if (!token.startsWith('-')) {
      return { sub: token, args: tokens.slice(index + 1) };
    }
    if (token === '-C') {
      if (!isTrustedGitCwdPath(tokens[index + 1], workspaceRoots, opts.cwd, opts.cwdUnknown === true, opts.platform)) return undefined;
      index += 2;
      continue;
    }
    if (token === '-c' || token === '--config-env') {
      if (!allowConfigOverrides) return undefined;
      if (index + 1 >= tokens.length || tokens[index + 1] === '') return undefined;
      index += 2;
      continue;
    }
    if (/^-c.+/.test(token) || /^--config-env=.+/.test(token)) {
      if (!allowConfigOverrides) return undefined;
      index++;
      continue;
    }
    if (token === '--git-dir' || token === '--work-tree') return undefined;
    if (token === '--namespace') {
      if (index + 1 >= tokens.length || tokens[index + 1] === '') return undefined;
      index += 2;
      continue;
    }
    const attachedCwd = /^-C=?(.*)$/.exec(token);
    if (attachedCwd) {
      if (!isTrustedGitCwdPath(attachedCwd[1], workspaceRoots, opts.cwd, opts.cwdUnknown === true, opts.platform)) return undefined;
      index++;
      continue;
    }
    if (/^--(?:git-dir|work-tree)=/.test(token)) return undefined;
    if (/^--namespace=.+/.test(token)) {
      index++;
      continue;
    }
    if (SAFE_GIT_GLOBAL_FLAGS.has(token)) {
      index++;
      continue;
    }
    return undefined;
  }
  if (index >= tokens.length) return undefined;
  return { sub: tokens[index], args: tokens.slice(index + 1) };
}

const DANGEROUS_GIT_LONG_OPTS = [
  '--output', '--ext-diff', '--open-files-in-pager', '--filters', '--textconv',
  '--upload-pack', '--receive-pack', '--exec',
] as const;

const GIT_BRANCH_MUTATING_LONG_FLAGS: readonly string[] = [
  '--delete', '--delete-merged', '--move', '--copy', '--force', '--edit-description', '--create-reflog',
  '--set-upstream-to', '--unset-upstream', '--track', '--no-track', '--recurse-submodules',
];

const GIT_TAG_MUTATING_LONG_FLAGS: readonly string[] = [
  '--annotate', '--sign', '--local-user', '--force', '--delete', '--message',
  '--file', '--edit', '--cleanup', '--create-reflog', '--verify',
];

function gitHasDangerousOptions(tokens: readonly string[], segment: string): boolean {
  if (/(?:^|\s)-[oO](?:\b|\S)/.test(segment)) return true;
  for (const tok of tokens) {
    if (!tok.startsWith('--')) continue;
    const name = stripExpansions(tok.split('=')[0]!.replace(/['"\\]/g, ''));
    if (name.length >= 3 && DANGEROUS_GIT_LONG_OPTS.some((full) => full.startsWith(name))) return true;
  }
  return /(?:^|[\s'"=])(?:ext|fd)::/.test(segment);
}

function gitBranchOrTagIsReadOnly(sub: 'branch' | 'tag', args: readonly string[]): boolean {
  let explicitList = false;
  let optionsEnded = false;
  const positionals: string[] = [];
  const mutatingLongFlags = sub === 'branch' ? GIT_BRANCH_MUTATING_LONG_FLAGS : GIT_TAG_MUTATING_LONG_FLAGS;
  for (const token of args) {
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      if (token.startsWith('--')) {
        const name = token.split('=', 1)[0]!;
        const isListFlag = name === '--list';
        const isNoListFlag = name.length >= 6 && '--no-list'.startsWith(name);
        if ((isListFlag || isNoListFlag) && token.includes('=')) return false;
        if (isListFlag) {
          explicitList = true;
          continue;
        }
        if (isNoListFlag) {
          explicitList = false;
          continue;
        }
        if (name.length >= 4 && mutatingLongFlags.some((flag) => flag.startsWith(name))) {
          return false;
        }
        continue;
      }
      const letters = token.slice(1);
      if (sub === 'branch') {
        if (/[dDmMcCftul]/.test(letters)) return false;
      } else {
        if (/[asufdmFev]/.test(letters)) return false;
        if (letters.includes('l')) explicitList = true;
      }
      continue;
    }
    positionals.push(token);
  }
  return explicitList || positionals.length === 0;
}

const GIT_CONFIG_READ_FLAGS: ReadonlySet<string> = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);

const GIT_CONFIG_NEUTRAL_FLAGS: ReadonlySet<string> = new Set([
  '--local', '--global', '--system', '--worktree', '--show-origin', '--show-scope', '--null', '-z',
  '--name-only', '--includes', '--no-includes',
]);

function isReadOnlyGitConfigArgs(args: readonly string[]): boolean {
  let hasReadFlag = false;
  for (const token of args) {
    if (token === '--') return false;
    if (!token.startsWith('-')) continue;
    if (GIT_CONFIG_READ_FLAGS.has(token)) {
      hasReadFlag = true;
      continue;
    }
    if (!GIT_CONFIG_NEUTRAL_FLAGS.has(token)) return false;
  }
  return hasReadFlag;
}

function isReadOnlyGitSubcommand(sub: string, args: readonly string[], segment: string): boolean {
  if (!SAFE_GIT_SUBCOMMANDS.has(sub)) {
    return sub === 'config' && isReadOnlyGitConfigArgs(args);
  }
  if (sub === 'grep') return gitGrepShortOptionsAreReadOnly(args);
  if (sub === 'reflog') {
    const next = args.find((t) => !t.startsWith('-'));
    return !(next && /^(?:expire|delete|drop)$/.test(next));
  }
  if (sub === 'branch' || sub === 'tag') {
    return gitBranchOrTagIsReadOnly(sub, args);
  }
  if (sub === 'remote') {
    const next = args.find((t) => !t.startsWith('-'));
    if (next && /^(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)$/.test(next)) {
      return false;
    }
    if (next === 'show' && !args.includes('-n')) return false;
    return true;
  }
  return true;
}

const SAFE_GIT_FETCH_VALUELESS_FLAGS: ReadonlySet<string> = new Set([
  '-q', '--quiet', '-v', '--verbose', '-n', '--no-tags', '-t', '--tags', '--all',
  '--unshallow', '--dry-run', '--progress', '--no-progress',
  '--no-recurse-submodules', '--no-auto-gc', '--no-auto-maintenance',
  '--no-write-fetch-head', '-4', '--ipv4', '-6', '--ipv6',
]);

const SAFE_GIT_LS_REMOTE_FLAGS: ReadonlySet<string> = new Set([
  '--heads', '--branches', '--tags', '--refs', '-q', '--quiet', '--symref', '--get-url',
]);

function isSafeGitLsRemoteArgs(args: readonly string[]): boolean {
  let optionsEnded = false;
  for (const token of args) {
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      if (!SAFE_GIT_LS_REMOTE_FLAGS.has(token)) return false;
      continue;
    }
    if (!isSafeRemoteGitArg(token)) return false;
  }
  return true;
}

function isSafeRemoteGitArg(token: string): boolean {
  if (/[$`]/.test(token) || isSensitiveCredentialPath(token)) return false;
  if (/^[a-z][\w+.-]*:\/\//i.test(token)) {
    if (!/^https?:\/\//i.test(token)) return false;
    if (/^https?:\/\/[^/?#]*@/i.test(token)) return false;
    return !isInternalFetchTarget(token);
  }
  return true;
}

function isSafeReadOnlyGitFetch(args: readonly string[]): boolean {
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      if (SAFE_GIT_FETCH_VALUELESS_FLAGS.has(token) || /^-[qvnt46]+$/.test(token)) {
        continue;
      }
      if (token === '--depth' || token === '--jobs' || token === '-j') {
        const value = args[i + 1];
        if (!value || !/^\d+$/.test(value)) return false;
        i += 1;
        continue;
      }
      if (/^--(?:depth|jobs)=\d+$/.test(token) || /^-j\d+$/.test(token)) {
        continue;
      }
      return false;
    }
    if (!isSafeRemoteGitArg(token) || token.startsWith('+')) return false;
    if (!/^https?:\/\//i.test(token) && token.includes(':')) return false;
  }
  return true;
}

function parseReadOnlyGitInspection(tokens: readonly string[]): { sub: string; args: string[] } | null {
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-')) {
      return { sub: token, args: tokens.slice(index + 1) };
    }
    if (token === '-C') {
      const target = tokens[index + 1];
      if (!target || /[$`]/.test(target) || isSensitiveCredentialPath(target)) return null;
      index += 2;
      continue;
    }
    const attachedCwd = /^-C=?(.+)$/.exec(token);
    if (attachedCwd) {
      if (/[$`]/.test(attachedCwd[1]!) || isSensitiveCredentialPath(attachedCwd[1]!)) return null;
      index += 1;
      continue;
    }
    if (token === '--namespace') {
      if (!tokens[index + 1]) return null;
      index += 2;
      continue;
    }
    if (/^--namespace=.+/.test(token)) {
      index += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    return null;
  }
  if (index >= tokens.length) return null;
  return { sub: tokens[index]!, args: tokens.slice(index + 1) };
}

function isReadOnlyGitInspection(
  tokens: readonly string[],
  segment: string,
  allowReadOnlyGitFetch: boolean,
): boolean {
  if (gitHasDangerousOptions(tokens, segment)) return false;
  const invocation = parseReadOnlyGitInspection(tokens);
  if (!invocation) return false;
  if (invocation.sub === 'fetch') {
    return allowReadOnlyGitFetch && isSafeReadOnlyGitFetch(invocation.args);
  }
  if (invocation.sub === 'ls-remote') {
    return isSafeGitLsRemoteArgs(invocation.args);
  }
  return isReadOnlyGitSubcommand(invocation.sub, invocation.args, segment);
}

function classifyGit(
  tokens: string[],
  segment: string,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): ReviewVerdict {
  if (gitHasDangerousOptions(tokens, segment)) return 'prompt';
  const invocation = parseGitInvocation(tokens, workspaceRoots, opts);
  if (!invocation?.sub) return 'prompt';
  return isReadOnlyGitSubcommand(invocation.sub, invocation.args, segment) ? 'auto-approve' : 'prompt';
}

const RESCANNING_WRAPPERS: ReadonlySet<string> = new Set(['watch', 'flock', 'sg', 'script']);

const SHELL_WORDS = /(?:\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\S)+/g;
const COMMAND_OPTION_PREFIX = /^(?:--command=|-c)/;

function endsWithTokens(tokens: readonly string[], tail: readonly string[]): boolean {
  const offset = tokens.length - tail.length;
  return offset >= 0 && tail.every((token, index) => token === tokens[offset + index]);
}

const QUOTED_SHELL_SPAN = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;

function quotedShellText(word: string): string | undefined {
  const single = /^'([^']*)'$/.exec(word)?.[1];
  return single ?? /^"((?:[^"\\$`]|\\[\s\S])*)"$/.exec(word)?.[1]?.replace(/\\([$`"\\])/g, '$1');
}

function rescannedShellSegments(text: string): { segments: string[]; unterminatedHeredoc: boolean } | null {
  if (text.includes("$'")) return null;
  if (text.includes('\n')) {
    if (!text.includes('<<')) return null;
    const split = splitExecutableSegmentsWithMeta(text, undefined, 'heredoc');
    if (split.unterminatedHeredoc) return { segments: [], unterminatedHeredoc: true };
    if (!split.hasHeredoc) return null;
    if (split.preprocessed.replace(QUOTED_SHELL_SPAN, '').includes('#')) return null;
    const segments = splitNormalizedSegments(split.preprocessed).map((s) => s.text);
    return segments.some((part) => part.includes('\n')) ? null : { segments, unterminatedHeredoc: false };
  }
  if (text.replace(QUOTED_SHELL_SPAN, '').includes('#')) return null;
  const split = splitExecutableSegmentsWithMeta(text, undefined, 'heredoc');
  if (split.unterminatedHeredoc) return { segments: [], unterminatedHeredoc: true };
  return { segments: split.segments.map((s) => s.text), unterminatedHeredoc: false };
}

const LITERAL_TEXT = /\\[\s\S]|(?<!\$)'[^']*'|(?<!\$)"(?:[^"\\$`]|\\[\s\S])*"/g;

function expansionsAreInputs(segment: string, commandTokens: readonly string[]): boolean {
  const cleaned = stripSafeOutputRedirections(segment);
  const tokens = cleaned === segment ? commandTokens : unwrapCommand(tokenize(cleaned)).tokens;
  if (executableName(tokens[0] ?? '') !== executableName(commandTokens[0] ?? '')) return false;
  const words = cleaned.replace(/(?:\s+[)}]+)+\s*$/, '').match(SHELL_WORDS) ?? [];
  const start = words.length - tokens.length + 1;
  const count = argumentsBeforeInputs(executableName(tokens[0]!), tokens.slice(1));
  if (start < 1 || count === null) return false;
  const before = words.slice(0, start + count);
  return before.every((word) => !/[$`*?[{<>]/.test(word.replace(LITERAL_TEXT, '')))
    && before.slice(start).every((word, index) => tokenize(word)[0] === tokens[index + 1]);
}

function withoutLeadingAssignments(segment: string): string {
  if (!segment.includes('=')) return segment;
  const words = stripLeadingShellControls(segment.match(SHELL_WORDS) ?? []);
  const start = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  return start > 0 ? words.slice(start).join(' ') : segment;
}

function hereStringWordEnd(segment: string, start: number): number {
  if (start >= segment.length) return -1;
  if (segment[start] === '#' && /[ \t]/.test(segment[start - 1] ?? '')) return -1;
  let cursor = start;
  let quote: "'" | '"' | null = null;
  while (cursor < segment.length) {
    const char = segment[cursor]!;
    if (quote) {
      if (char === quote) {
        quote = null;
        cursor += 1;
        continue;
      }
      if (quote === '"' && char === '\\') {
        if (cursor + 1 >= segment.length) return -1;
        cursor += 2;
        continue;
      }
      if (quote === '"' && (char === '`' || (char === '$' && segment[cursor + 1] === '('))) {
        return -1;
      }
      cursor += 1;
      continue;
    }
    if (char === '\\') {
      if (cursor + 1 >= segment.length || segment[cursor + 1] === '\n') return -1;
      cursor += 2;
      continue;
    }
    if (char === '$' && segment[cursor + 1] === '$') {
      cursor += 2;
      continue;
    }
    if (char === '$' && segment[cursor + 1] === "'") {
      cursor += 2;
      while (cursor < segment.length && segment[cursor] !== "'") {
        cursor += segment[cursor] === '\\' ? 2 : 1;
      }
      if (cursor >= segment.length) return -1;
      cursor += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      cursor += 1;
      continue;
    }
    if (char === '`' || ((char === '$' || char === '<' || char === '>') && segment[cursor + 1] === '(')) {
      return -1;
    }
    if (/\s/.test(char) || /[;&|()<>]/.test(char)) break;
    cursor += 1;
  }
  return quote === null && cursor > start ? cursor : -1;
}

function withoutHereStrings(segment: string): string {
  if (!segment.includes('<<<')) return segment;
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < segment.length;) {
    const char = segment[index]!;
    if (quote) {
      if (quote === '"' && char === '\\' && index + 1 < segment.length) {
        out += segment.slice(index, index + 2);
        index += 2;
        continue;
      }
      out += char;
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '\\' && index + 1 < segment.length) {
      out += segment.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === '$' && segment[index + 1] === '$') {
      out += '$$';
      index += 2;
      continue;
    }
    if (char === '$' && segment[index + 1] === "'") {
      let end = index + 2;
      while (end < segment.length && segment[end] !== "'") {
        end += segment[end] === '\\' ? 2 : 1;
      }
      end = Math.min(end + 1, segment.length);
      out += segment.slice(index, end);
      index = end;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === '#' && (index === 0 || /[\s;&|()]/.test(segment[index - 1] ?? ''))) {
      const newline = segment.indexOf('\n', index);
      if (newline < 0) {
        out += segment.slice(index);
        break;
      }
      out += segment.slice(index, newline + 1);
      index = newline + 1;
      continue;
    }
    if (char === '<') {
      let opEnd = index;
      while (segment[opEnd] === '<') opEnd += 1;
      if (opEnd - index === 3) {
        let cursor = opEnd;
        while (cursor < segment.length && /[ \t]/.test(segment[cursor]!)) cursor += 1;
        const wordEnd = hereStringWordEnd(segment, cursor);
        if (wordEnd > cursor) {
          out += ' ';
          index = wordEnd;
          continue;
        }
      }
      out += segment.slice(index, opEnd);
      index = opEnd;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function argumentsMayGainOptions(segment: string, commandTokens: readonly string[]): boolean {
  const command = withoutLeadingAssignments(segment);
  return expansionMayAddOptions(executableName(commandTokens[0] ?? ''), withoutHereStrings(command))
    && !expansionsAreInputs(command, commandTokens);
}

type RescannedText =
  | { segments: readonly string[]; exact: true }
  | { text: string; exact: false; forcePrompt?: boolean };

function segmentInvokesRescanningWrapper(segment: string): boolean {
  let current = stripShellControlTokens(tokenize(segment));
  for (let depth = 0; depth < MAX_WRAPPER_UNWRAP_DEPTH; depth += 1) {
    const start = current.findIndex((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    const head = current[start] ?? '';
    const wrapper = executableName(head.replace(/\\/g, ''));
    if (RESCANNING_WRAPPERS.has(wrapper) || EXPANDABLE_TEXT.test(head)) return true;
    if (!COMMAND_WRAPPERS.has(wrapper)) return false;
    const next = unwrapCommand(current, undefined, false, undefined, undefined, 1);
    if (next.wrapperExpands || next.wrapperUnresolved) return true;
    current = next.tokens;
  }
  return true;
}

function textRescannedByShell(
  segment: string,
  rawTokens: readonly string[],
  commandTokens: readonly string[],
): RescannedText | null {
  let current = stripShellControlTokens([...rawTokens]);
  let texts = 0;
  let joinsArguments = false;
  for (let depth = 0; depth < MAX_WRAPPER_UNWRAP_DEPTH; depth += 1) {
    const start = current.findIndex((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    const wrapper = executableName(current[start] ?? '');
    if (!COMMAND_WRAPPERS.has(wrapper)) break;
    const args = current.slice(start + 1);
    current = unwrapCommand(current, undefined, false, undefined, undefined, 1).tokens;
    if (!endsWithTokens(args, current)) texts += 1;
    else joinsArguments ||= RESCANNING_WRAPPERS.has(wrapper) && !wrapperRunsArgumentsDirectly(wrapper, args, current);
  }
  if (texts === 0 && !joinsArguments) return null;
  const sources = (segment.replace(/[\s)}]+$/, '').match(SHELL_WORDS) ?? []).filter((word) => {
    const raw = (tokenize(word)[0] ?? '').replace(COMMAND_OPTION_PREFIX, '');
    if (endsWithTokens(tokenize(raw), commandTokens)) return true;
    const quoted = quotedShellText(word.replace(COMMAND_OPTION_PREFIX, ''));
    return quoted !== undefined && endsWithTokens(tokenize(quoted), commandTokens);
  });
  const text = sources.length === 1 && texts === 1 && !joinsArguments
    ? quotedShellText(sources[0]!.replace(COMMAND_OPTION_PREFIX, ''))
    : undefined;
  const parsed = text === undefined ? null : rescannedShellSegments(text);
  if (parsed?.unterminatedHeredoc) {
    return { text: commandTokens.join(' ').replace(/['"\\]/g, ''), exact: false, forcePrompt: true };
  }
  const wrapsLaterCommand = parsed !== null
    && parsed.segments.length > 1
    && parsed.segments.some(segmentInvokesRescanningWrapper);
  if (wrapsLaterCommand) {
    return { text: commandTokens.join(' ').replace(/['"\\]/g, ''), exact: false, forcePrompt: true };
  }
  return parsed !== null
    ? { segments: parsed.segments, exact: true }
    : { text: commandTokens.join(' ').replace(/['"\\]/g, ''), exact: false };
}

function classifyShellSegment(
  segment: string,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): ReviewVerdict {
  const tokenized = tokenizeWithDecoded(segment);
  const rawTokens = tokenized.tokens;
  const unwrapped = unwrapCommand(
    rawTokens,
    opts.cwd ?? workspaceRoots[0],
    opts.cwdUnknown === true,
    tokenized.decoded,
    tokenized.unresolvedDecoded,
  );
  const tokens = unwrapped.tokens;
  const initialCwd = opts.cwd ?? workspaceRoots[0];
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const wrapperChangedCwd = unwrapped.cwdUnknown
    || (unwrapped.cwd !== undefined && initialCwd !== undefined
      && canonicalPath(unwrapped.cwd, aliasFirmlinks) !== canonicalPath(initialCwd, aliasFirmlinks));
  const printenvArgs = executableName(tokens[0] ?? '') === 'printenv' ? tokens.slice(1) : [];
  let printenvHasVariable = false;
  let printenvOptionsEnded = false;
  for (const token of printenvArgs) {
    if (!printenvOptionsEnded && token === '--') {
      printenvOptionsEnded = true;
      continue;
    }
    if (printenvOptionsEnded || !token.startsWith('-')) {
      printenvHasVariable = true;
      break;
    }
  }
  const dumpsFullEnvironment =
    (tokens.length === 0 && rawTokens.some((token) => executableName(token) === 'env'))
    || (executableName(tokens[0] ?? '') === 'printenv' && !printenvHasVariable);
  if (dumpsFullEnvironment) return 'prompt-each-time';
  if (tokens.length === 0) return 'prompt';
  if (unwrapped.wrapperExpands || assignsReviewedVariable(rawTokens, tokens)) return 'prompt';
  if (unwrapped.writesUnresolved
    || unwrapped.writes.some(({ target }) => !isDiscardedWrite(target))) return 'prompt';
  const bin = executableName(tokens[0]);
  const deQuoted = stripExpansions(segment.replace(/['"\\]/g, ''));
  if (argumentsMayGainOptions(segment, tokens)) return 'prompt';
  const rescanned = textRescannedByShell(segment, rawTokens, tokens);
  if (rescanned?.exact
    ? rescanned.segments.some((part) =>
      argumentsMayGainOptions(part, unwrapCommand(tokenize(part)).tokens))
    : rescanned && (rescanned.forcePrompt || expansionMayAddOptions(bin, rescanned.text))) return 'prompt';
  if (segmentHasSideEffectRedirectOrSubstitution(segment)) return 'prompt';
  if (unwrapped.shell && shellTextNeedsReview(unwrapped.shell.text)
    && (!rescanned?.exact
      || !isReadOnlyWrapperPipeline(unwrapped.shell, workspaceRoots, opts))) return 'prompt';
  if (SUBSTITUTION_EXPANSION.test(segment)) return 'prompt';
  if (tokens.some((t, i) => (i === 0 || t.startsWith('-')) && (BRACE_EXPANSION.test(t) || t.includes("$'")))) return 'prompt';
  if (!isSystemProgram(tokens[0])) return 'prompt';
  if (bin === 'git') {
    if (wrapperChangedCwd) return 'prompt';
    return classifyGit(tokens, deQuoted, workspaceRoots, opts);
  }
  if (isSafeFetch(bin, deQuoted, tokens)) return 'auto-approve';
  if (isSafeReadonlyBin(bin, deQuoted, tokens)) return 'auto-approve';
  if (bin === 'sed' && isSafeReadonlySed(tokens)) return 'auto-approve';
  if (bin === 'gh' && isSafeReadonlyGh(tokens)) return 'auto-approve';
  return 'prompt';
}

export function commandExecutableNames(command: string): string[] {
  if (typeof command !== 'string' || command.trim().length === 0) return [];
  const names = new Set<string>();
  for (const heredocMode of heredocModesFor(command)) {
    for (const { text } of splitExecutableSegments(command, undefined, heredocMode)) {
      const tokens = unwrapWrappers(tokenize(text));
      const bin = executableName(tokens[0] ?? '');
      if (!bin || /^[A-Za-z_]\w*=/.test(bin)) continue;
      names.add(bin);
    }
  }
  return [...names];
}

const FIRST_DATA_ARGUMENT_BINS: ReadonlySet<string> = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'jq', 'yq', 'date',
]);

type ReaderOptionKind =
  | 'data'
  | 'data-file'
  | 'selector'
  | 'filter'
  | 'aux-file'
  | 'aux-file-list'
  | 'named-data'
  | 'named-file'
  | 'type-definition'
  | 'type-include'
  | 'type-exclude'
  | 'type-clear';
type ReaderLongOption = { name: string; kind: ReaderOptionKind };

const GREP_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--regexp', kind: 'data' },
  { name: '--file', kind: 'data-file' },
  { name: '--include', kind: 'selector' },
  { name: '--exclude', kind: 'filter' },
  { name: '--include-from', kind: 'aux-file' },
  { name: '--exclude-from', kind: 'aux-file' },
];
const RG_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--regexp', kind: 'data' },
  { name: '--file', kind: 'data-file' },
  { name: '--glob', kind: 'selector' },
  { name: '--iglob', kind: 'selector' },
  { name: '--ignore-file', kind: 'aux-file' },
  { name: '--type-add', kind: 'type-definition' },
  { name: '--type', kind: 'type-include' },
  { name: '--type-not', kind: 'type-exclude' },
  { name: '--type-clear', kind: 'type-clear' },
];
const SED_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--expression', kind: 'data' },
  { name: '--file', kind: 'data-file' },
];
const JQ_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--from-file', kind: 'data-file' },
  { name: '--arg', kind: 'named-data' },
  { name: '--argjson', kind: 'named-data' },
  { name: '--argfile', kind: 'named-file' },
  { name: '--slurpfile', kind: 'named-file' },
  { name: '--rawfile', kind: 'named-file' },
];
const DIFF_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--from-file', kind: 'data-file' },
  { name: '--to-file', kind: 'data-file' },
];
const FILE_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--files-from', kind: 'data-file' },
  { name: '--magic-file', kind: 'aux-file-list' },
];
const FILES0_FROM_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--files0-from', kind: 'data-file' },
];
const DU_LONG_OPTIONS: readonly ReaderLongOption[] = [
  ...FILES0_FROM_LONG_OPTIONS,
  { name: '--exclude', kind: 'filter' },
  { name: '--exclude-from', kind: 'aux-file' },
];
const SORT_LONG_OPTIONS: readonly ReaderLongOption[] = [
  ...FILES0_FROM_LONG_OPTIONS,
  { name: '--random-source', kind: 'aux-file' },
];
const DATE_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--file', kind: 'data-file' },
  { name: '--reference', kind: 'aux-file' },
];
const AG_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--file-search-regex', kind: 'selector' },
  { name: '--ignore', kind: 'filter' },
  { name: '--ignore-dir', kind: 'filter' },
  { name: '--path-to-ignore', kind: 'aux-file' },
];
const TREE_LONG_OPTIONS: readonly ReaderLongOption[] = [
  { name: '--infofile', kind: 'aux-file' },
];

function readerLongOptions(bin: string): readonly ReaderLongOption[] {
  if (bin === 'grep' || bin === 'egrep' || bin === 'fgrep') return GREP_LONG_OPTIONS;
  if (bin === 'rg') return RG_LONG_OPTIONS;
  if (bin === 'sed') return SED_LONG_OPTIONS;
  if (bin === 'jq' || bin === 'yq') return JQ_LONG_OPTIONS;
  if (bin === 'diff') return DIFF_LONG_OPTIONS;
  if (bin === 'file') return FILE_LONG_OPTIONS;
  if (bin === 'wc') return FILES0_FROM_LONG_OPTIONS;
  if (bin === 'du') return DU_LONG_OPTIONS;
  if (bin === 'sort') return SORT_LONG_OPTIONS;
  if (bin === 'date') return DATE_LONG_OPTIONS;
  if (bin === 'ag') return AG_LONG_OPTIONS;
  if (bin === 'tree') return TREE_LONG_OPTIONS;
  return [];
}

function resolveReaderLongOption(bin: string, name: string): ReaderOptionKind | null {
  const specs = readerLongOptions(bin);
  const exact = specs.find((spec) => spec.name === name);
  if (exact) return exact.kind;

  const candidates = specs.filter((spec) => spec.name.startsWith(name));
  const kinds = new Set(candidates.map((spec) => spec.kind));
  return kinds.size === 1 ? candidates[0]?.kind ?? null : null;
}

function readerShortOptionKind(
  bin: string,
  option: string,
  platform: NodeJS.Platform = process.platform,
): ReaderOptionKind | null {
  if (bin === 'grep' || bin === 'egrep' || bin === 'fgrep' || bin === 'sed') {
    if (option === 'e') return 'data';
    if (option === 'f') return 'data-file';
  }
  if (bin === 'rg') {
    if (option === 'e') return 'data';
    if (option === 'f') return 'data-file';
    if (option === 'g') return 'selector';
    if (option === 't') return 'type-include';
    if (option === 'T') return 'type-exclude';
  }
  if ((bin === 'jq' || bin === 'yq') && option === 'f') return 'data-file';
  if (bin === 'ag' && option === 'G') return 'selector';
  if (bin === 'file' && option === 'f') return 'data-file';
  if (bin === 'file' && (option === 'm' || option === 'M')) return 'aux-file-list';
  if (bin === 'file' && (option === 'e' || option === 'F' || option === 'P')) return 'data';
  if (bin === 'date' && option === 'f') return platform === 'darwin' ? 'data' : 'data-file';
  if (bin === 'date' && option === 'r') return platform === 'darwin' ? 'data' : 'aux-file';
  if (bin === 'date' && (option === 'd' || option === 'I' || option === 's'
      || option === 'v' || option === 'z')) return 'data';
  return null;
}

function selectorAlternativeCannotMatchDotenv(value: string): boolean {
  const basename = value.replace(/\\/g, '/').split('/').pop() ?? '';
  if (!/[*?\[]/.test(basename)) return !isDotenvCredentialPath(value);
  if (/^\[(?:!|\^)\.\]/.test(basename)) return true;
  const literalPrefix = basename.slice(0, basename.search(/[*?\[]/));
  const couldStartDotenv = '.env'.startsWith(literalPrefix) || literalPrefix.startsWith('.env.');
  return Boolean(literalPrefix) && !couldStartDotenv;
}

function expandBraceSequence(value: string): string[] | null {
  const match = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(value);
  if (!match) return null;
  const numeric = /^-?\d+$/.test(match[1]) && /^-?\d+$/.test(match[2]);
  const alphabetic = /^[A-Za-z]$/.test(match[1]) && /^[A-Za-z]$/.test(match[2]);
  if (!numeric && !alphabetic) return ['*'];
  const start = numeric ? Number(match[1]) : match[1].charCodeAt(0);
  const end = numeric ? Number(match[2]) : match[2].charCodeAt(0);
  const step = match[3] ? Math.abs(Number(match[3])) : 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(step) || step === 0) return ['*'];
  const count = Math.floor(Math.abs(end - start) / step) + 1;
  if (count > 64) return ['*'];
  const direction = start <= end ? 1 : -1;
  return Array.from({ length: count }, (_, index) => {
    const item = start + (index * step * direction);
    return numeric ? String(item) : String.fromCharCode(item);
  });
}

const BRACE_EXPANSION_MAX_DEPTH = 8;
const BRACE_EXPANSION_CANDIDATE_BUDGET = 4_096;

function* commaBraceAlternatives(value: string): Generator<string> {
  let start = 0;
  for (let index = 0; index <= value.length; index += 1) {
    if (index < value.length && value.charAt(index) !== ',') continue;
    yield value.slice(start, index);
    start = index + 1;
  }
}

function braceAlternatives(value: string): Iterable<string> | null {
  if (value.includes(',')) return commaBraceAlternatives(value);
  return expandBraceSequence(value);
}

function braceExpansionCouldMatch(value: string, predicate: (candidate: string) => boolean): boolean {
  let remainingCandidates = BRACE_EXPANSION_CANDIDATE_BUDGET;
  const visit = (candidate: string, depth: number): boolean => {
    if (remainingCandidates <= 0) return true;
    remainingCandidates -= 1;

    const match = /^(.*?)\{([^{}]+)\}(.*)$/.exec(candidate);
    if (!match) return predicate(candidate);
    if (depth >= BRACE_EXPANSION_MAX_DEPTH) return true;

    const alternatives = braceAlternatives(match[2]);
    if (!alternatives) return predicate(candidate);
    for (const alternative of alternatives) {
      if (visit(`${match[1]}${alternative}${match[3]}`, depth + 1)) return true;
    }
    return false;
  };
  return visit(value, 0);
}

function selectorCouldMatchDotenv(value: string): boolean {
  return !value.startsWith('!') && braceExpansionCouldMatch(
    value,
    (alternative) => !selectorAlternativeCannotMatchDotenv(alternative),
  );
}

const CREDENTIAL_SELECTOR_WORD_BOUNDARY = '\u0001';
const SHELL_CREDENTIAL_SELECTOR_GLOBS = [...new Set(
  SENSITIVE_CREDENTIAL_GLOB_PATTERNS.flatMap((pattern) => {
    const variants: string[] = [pattern];
    const directory = pattern.endsWith('/**') ? pattern.slice(0, -3) : undefined;
    if (directory) {
      variants.push(directory, directory + CREDENTIAL_SELECTOR_WORD_BOUNDARY + '**');
    } else if (pattern !== '**/.env' && pattern !== '**/.env.*' && !pattern.endsWith('*')) {
      variants.push(pattern + CREDENTIAL_SELECTOR_WORD_BOUNDARY + '**');
    }
    return variants.flatMap((variant) =>
      variant.startsWith('**/') ? [variant, variant.slice(3)] : [variant]);
  }),
)];

type ShellSelectorGlobLabel =
  | { kind: 'literal'; value: string }
  | { kind: 'class'; values: ReadonlySet<string>; negated: boolean }
  | { kind: 'non-slash' | 'non-word' | 'any' };

type ShellSelectorGlobToken =
  | { kind: 'literal'; value: string }
  | { kind: 'class'; label: ShellSelectorGlobLabel }
  | { kind: 'one' | 'star' | 'globstar' | 'nonword' };

function shellSelectorClassLabel(value: string): ShellSelectorGlobLabel | null {
  if (!value || value.includes('[:')) return null;
  let cursor = 0;
  const negated = value.startsWith('!') || value.startsWith('^');
  if (negated) cursor += 1;
  const values = new Set<string>();
  while (cursor < value.length) {
    const start = value.charCodeAt(cursor);
    if (value[cursor + 1] === '-' && cursor + 2 < value.length) {
      const end = value.charCodeAt(cursor + 2);
      if (end < start || end - start > 64) return null;
      for (let code = start; code <= end; code += 1) {
        values.add(String.fromCharCode(code).toLowerCase());
      }
      cursor += 3;
    } else {
      values.add(value[cursor].toLowerCase());
      cursor += 1;
    }
    if (values.size > 128) return null;
  }
  return values.size > 0 ? { kind: 'class', values, negated } : null;
}

const SHELL_SELECTOR_MAX_PATTERN_LENGTH = 4_096;

function shellSelectorGlobTokens(pattern: string): ShellSelectorGlobToken[] | null {
  if (pattern.length > SHELL_SELECTOR_MAX_PATTERN_LENGTH || /[{}()|+@]/.test(pattern)) return null;
  const normalized = pattern.replace(/\\/g, '/').toLowerCase();
  const tokens: ShellSelectorGlobToken[] = [];
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === CREDENTIAL_SELECTOR_WORD_BOUNDARY) {
      tokens.push({ kind: 'nonword' });
      continue;
    }
    if (char === '[') {
      const end = normalized.indexOf(']', index + 1);
      if (end < 0) return null;
      const label = shellSelectorClassLabel(normalized.slice(index + 1, end));
      if (!label) return null;
      tokens.push({ kind: 'class', label });
      index = end;
      continue;
    }
    if (char === ']') return null;
    if (char === '?') {
      tokens.push({ kind: 'one' });
      continue;
    }
    if (char === '*') {
      let end = index + 1;
      while (normalized[end] === '*') end += 1;
      tokens.push({ kind: end - index >= 2 ? 'globstar' : 'star' });
      index = end - 1;
      continue;
    }
    tokens.push({ kind: 'literal', value: char });
  }
  return tokens;
}

function shellSelectorGlobTransition(
  tokens: readonly ShellSelectorGlobToken[],
  index: number,
): { next: number; label: ShellSelectorGlobLabel } | null {
  const token = tokens[index];
  if (!token) return null;
  if (token.kind === 'literal') return { next: index + 1, label: token };
  if (token.kind === 'class') return { next: index + 1, label: token.label };
  if (token.kind === 'one') return { next: index + 1, label: { kind: 'non-slash' } };
  if (token.kind === 'nonword') return { next: index + 1, label: { kind: 'non-word' } };
  if (token.kind === 'star') return { next: index, label: { kind: 'non-slash' } };
  return { next: index, label: { kind: 'any' } };
}

function shellSelectorClassAllows(
  label: Extract<ShellSelectorGlobLabel, { kind: 'class' }>,
  value: string,
): boolean {
  if (value === '/') return false;
  return label.negated !== label.values.has(value);
}

function shellSelectorGlobLabelsOverlap(
  left: ShellSelectorGlobLabel,
  right: ShellSelectorGlobLabel,
): boolean {
  if (left.kind === 'any' || right.kind === 'any') return true;
  if (left.kind === 'literal' && right.kind === 'literal') return left.value === right.value;
  if (left.kind === 'literal') {
    if (right.kind === 'class') return shellSelectorClassAllows(right, left.value);
    if (right.kind === 'non-word') return !/[a-z0-9_]/i.test(left.value);
    return left.value !== '/';
  }
  if (right.kind === 'literal') return shellSelectorGlobLabelsOverlap(right, left);
  if (left.kind === 'class' && right.kind === 'class') {
    if (!left.negated && !right.negated) {
      return [...left.values].some((value) => shellSelectorClassAllows(right, value));
    }
    if (!left.negated) return [...left.values].some((value) => shellSelectorClassAllows(right, value));
    if (!right.negated) return [...right.values].some((value) => shellSelectorClassAllows(left, value));
    return true;
  }
  if (left.kind === 'class') {
    if (left.negated) return true;
    return [...left.values].some((value) => value !== '/'
      && (right.kind !== 'non-word' || !/[a-z0-9_]/i.test(value)));
  }
  if (right.kind === 'class') return shellSelectorGlobLabelsOverlap(right, left);
  return true;
}

function shellSelectorGlobsIntersect(leftPattern: string, rightPattern: string): boolean | null {
  const left = shellSelectorGlobTokens(leftPattern);
  const right = shellSelectorGlobTokens(rightPattern);
  if (!left || !right) return null;
  const pending: Array<[number, number]> = [[0, 0]];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const [leftIndex, rightIndex] = pending.pop()!;
    const key = `${leftIndex}:${rightIndex}`;
    if (visited.has(key)) continue;
    visited.add(key);
    if (leftIndex === left.length && rightIndex === right.length) return true;

    const leftToken = left[leftIndex];
    const rightToken = right[rightIndex];
    if (leftToken?.kind === 'star' || leftToken?.kind === 'globstar') {
      pending.push([leftIndex + 1, rightIndex]);
    }
    if (rightToken?.kind === 'star' || rightToken?.kind === 'globstar') {
      pending.push([leftIndex, rightIndex + 1]);
    }

    const leftTransition = shellSelectorGlobTransition(left, leftIndex);
    const rightTransition = shellSelectorGlobTransition(right, rightIndex);
    if (leftTransition && rightTransition
      && shellSelectorGlobLabelsOverlap(leftTransition.label, rightTransition.label)) {
      pending.push([leftTransition.next, rightTransition.next]);
    }
  }
  return false;
}

function selectorCouldMatchCredential(value: string): boolean {
  if (value.startsWith('!')) return false;
  return braceExpansionCouldMatch(value, (candidate) =>
    SHELL_CREDENTIAL_SELECTOR_GLOBS.some((credentialGlob) => {
      if (!candidate.includes('/') && credentialGlob.endsWith('/**')) return false;
      const sensitivePattern = candidate.includes('/')
        ? credentialGlob
        : credentialGlob.replace(/\\/g, '/').split('/').pop() ?? '';
      return shellSelectorGlobsIntersect(candidate, sensitivePattern) !== false;
    }));
}

function shellOperandCouldMatchDotenv(
  value: string,
  exactMatcher: (candidate: string) => boolean = isDotenvCredentialPath,
): boolean {
  if (exactMatcher(value)) return true;
  return braceExpansionCouldMatch(value, (alternative) => {
    const basename = alternative.replace(/\\/g, '/').split('/').pop() ?? '';
    return basename.startsWith('.') && !selectorAlternativeCannotMatchDotenv(alternative);
  });
}

const SOURCE_FILE_SELECTOR_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro',
  'py', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'm', 'mm',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'fs', 'php', 'lua', 'dart',
  'ex', 'exs', 'erl', 'hs', 'ml', 'clj', 'r', 'jl', 'zig', 'sol', 'proto', 'graphql', 'gql',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'md', 'mdx', 'rst', 'adoc',
]);

function selectorOnlyMatchesSourceFiles(value: string): boolean {
  return !braceExpansionCouldMatch(value, (alternative) => {
    const normalized = alternative.replace(/\\/g, '/');
    const slash = normalized.lastIndexOf('/');
    const match = /^(.*)\.([A-Za-z0-9]+)$/.exec(normalized.slice(slash + 1));
    if (!match || !SOURCE_FILE_SELECTOR_EXTENSIONS.has(match[2].toLowerCase())) return true;
    const literal = (normalized.slice(0, slash + 1) + match[1]).replace(/[*?[\]!]/g, '');
    return isSensitiveCredentialPath(literal) || isSensitiveCredentialPath(`${literal}/`);
  });
}

function shareSelectorCouldMatchCredential(value: string): boolean {
  return selectorCouldMatchCredential(value) && !selectorOnlyMatchesSourceFiles(value);
}

function readerOptionValueIsSensitive(
  kind: ReaderOptionKind,
  value: string | undefined,
  isSensitiveOperand: (value: string) => boolean,
  selectorCouldMatch: (value: string) => boolean = selectorCouldMatchCredential,
  fileReadRequiresConsent?: (value: string) => boolean,
): boolean {
  if (kind === 'selector') return selectorCouldMatch(value ?? '');
  if (!value || (kind !== 'data-file' && kind !== 'aux-file' && kind !== 'aux-file-list')) return false;
  const operands = kind === 'aux-file-list' ? value.split(/[:;]/) : [value];
  return operands.some((operand) => fileReadRequiresConsent
    ? fileReadRequiresConsent(operand)
    : isSensitiveOperand(operand) || selectorCouldMatchCredential(operand));
}

function readerArgumentsReadDotenv(
  bin: string,
  args: readonly string[],
  isSensitiveOperand: (value: string) => boolean = isDotenvCredentialPath,
  platform: NodeJS.Platform = process.platform,
  selectorCouldMatch: (value: string) => boolean = selectorCouldMatchCredential,
  fileReadRequiresConsent?: (value: string) => boolean,
  checkPositionalFiles = true,
): boolean {
  let dataArgumentProvided = !FIRST_DATA_ARGUMENT_BINS.has(bin);
  let optionsEnded = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }

    if (!optionsEnded && token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
      const kind = resolveReaderLongOption(bin, name);
      if (kind) {
        const attached = equalsIndex >= 0 ? token.slice(equalsIndex + 1) : undefined;
        if (kind === 'named-data' || kind === 'named-file') {
          const nameValue = attached ?? args[index + 1];
          const secondValue = attached === undefined ? args[index + 2] : args[index + 1];
          if (nameValue === undefined || secondValue === undefined) return true;
          if (kind === 'named-file'
            && readerOptionValueIsSensitive('data-file', secondValue, isSensitiveOperand,
              selectorCouldMatch, fileReadRequiresConsent)) return true;
          index += attached === undefined ? 2 : 1;
          continue;
        }
        const value = attached ?? args[index + 1];
        const isSensitive = readerOptionValueIsSensitive(kind, value, isSensitiveOperand,
          selectorCouldMatch, fileReadRequiresConsent);
        if (kind !== 'data' && isSensitive) return true;
        if (attached === undefined) index += 1;
        if (kind === 'data' || kind === 'data-file') dataArgumentProvided = true;
        continue;
      }
    }

    if (!optionsEnded && /^-[^-]/.test(token)) {
      let handled = false;
      for (let optionIndex = 1; optionIndex < token.length; optionIndex += 1) {
        const kind = readerShortOptionKind(bin, token.charAt(optionIndex), platform);
        if (!kind) continue;
        const attached = token.slice(optionIndex + 1) || undefined;
        const value = attached ?? args[index + 1];
        const isSensitive = readerOptionValueIsSensitive(kind, value, isSensitiveOperand,
          selectorCouldMatch, fileReadRequiresConsent);
        if (kind !== 'data' && isSensitive) return true;
        if (attached === undefined) index += 1;
        if (kind === 'data' || kind === 'data-file') dataArgumentProvided = true;
        handled = true;
        break;
      }
      if (handled) continue;
      if (token.startsWith('-')) continue;
    }

    if (!dataArgumentProvided) {
      dataArgumentProvided = true;
      continue;
    }
    if (fileReadRequiresConsent && checkPositionalFiles
      ? fileReadRequiresConsent(token)
      : shellOperandCouldMatchDotenv(token, isSensitiveOperand)) return true;
  }
  return false;
}

function unreadableReaderTextMayReadFile(
  bin: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  if (!DOTENV_FILE_READER_BINS.has(bin)) return true;
  return readerArgumentsReadDotenv(
    bin,
    args,
    hasUndecodedText,
    platform,
    () => false,
  );
}

function grepRecursesIntoPotentialDotenv(
  bin: string,
  args: readonly string[],
  selectorCouldMatch: (value: string) => boolean = selectorCouldMatchCredential,
): boolean {
  if (bin !== 'grep' && bin !== 'egrep' && bin !== 'fgrep') return false;

  const longOptionNames = [
    '--recursive', '--directories', ...GREP_LONG_OPTIONS.map((option) => option.name),
  ];
  let recursive = false;
  const includes: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') break;

    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
      const exact = longOptionNames.find((option) => option === name);
      const matches = exact ? [exact] : longOptionNames.filter((option) => option.startsWith(name));
      const canonical = matches.length === 1 ? matches[0] : null;
      if (!canonical) continue;

      if (canonical === '--recursive') {
        recursive = true;
        continue;
      }

      const attached = equalsIndex >= 0 ? token.slice(equalsIndex + 1) : undefined;
      const value = attached ?? args[index + 1];
      if (attached === undefined) index += 1;
      if (canonical === '--directories') {
        recursive = Boolean(value && 'recurse'.startsWith(value));
      }
      if (canonical === '--include' && value) includes.push(value);
      continue;
    }

    if (/^-[^-]/.test(token)) {
      for (let optionIndex = 1; optionIndex < token.length; optionIndex += 1) {
        const option = token.charAt(optionIndex);
        if (option === 'r' || option === 'R') {
          recursive = true;
          continue;
        }
        if (option === 'd') {
          const attached = token.slice(optionIndex + 1) || undefined;
          const value = attached ?? args[index + 1];
          if (attached === undefined) index += 1;
          recursive = Boolean(value && 'recurse'.startsWith(value));
          break;
        }
        if (readerShortOptionKind('grep', option)) {
          if (optionIndex === token.length - 1) index += 1;
          break;
        }
      }
    }
  }

  return recursive && (includes.length === 0 || includes.some(selectorCouldMatch));
}

type RgTypeDefinition = { globs: string[]; includes: string[] };

type ParsedRgTypeSpec = {
  name: string;
  glob?: string;
  includes?: string[];
};

function parseRgTypeSpec(value: string): ParsedRgTypeSpec | null {
  const separator = value.indexOf(':');
  if (separator <= 0 || separator === value.length - 1) return null;
  const name = value.slice(0, separator);
  if (!/^[\p{L}\p{N}]+$/u.test(name)) return null;
  const definition = value.slice(separator + 1);
  if (!definition.startsWith('include:')) return { name, glob: definition };
  const includes = definition.slice('include:'.length).split(',');
  return includes.length > 0 && includes.every((included) => /^[\p{L}\p{N}]+$/u.test(included))
    ? { name, includes }
    : null;
}

function rgCustomTypeCouldMatchCredential(
  name: string,
  definitions: ReadonlyMap<string, RgTypeDefinition>,
  selectorCouldMatch: (value: string) => boolean,
  visiting = new Set<string>(),
): boolean {
  if (visiting.has(name)) return true;
  const definition = definitions.get(name);
  if (!definition) return true;
  if (definition.globs.some(selectorCouldMatch)) return true;
  const nextVisiting = new Set(visiting).add(name);
  return definition.includes.some((included) =>
    rgCustomTypeCouldMatchCredential(included, definitions, selectorCouldMatch, nextVisiting));
}

type AgScopeOptionKind =
  | 'hidden'
  | 'recursive'
  | 'non-recursive'
  | 'value'
  | 'optional-value'
  | 'filename-only'
  | 'flag';

const AG_SCOPE_LONG_OPTIONS: ReadonlyArray<{ name: string; kind: AgScopeOptionKind }> = [
  { name: '--ackmate-dir-filter', kind: 'value' },
  { name: '--after', kind: 'optional-value' },
  { name: '--before', kind: 'optional-value' },
  { name: '--color-line-number', kind: 'value' },
  { name: '--color-match', kind: 'value' },
  { name: '--color-path', kind: 'value' },
  { name: '--context', kind: 'optional-value' },
  { name: '--depth', kind: 'value' },
  { name: '--filename-pattern', kind: 'filename-only' },
  { name: '--file-search-regex', kind: 'value' },
  { name: '--heading', kind: 'flag' },
  { name: '--help', kind: 'flag' },
  { name: '--hidden', kind: 'hidden' },
  { name: '--ignore', kind: 'value' },
  { name: '--ignore-case', kind: 'flag' },
  { name: '--ignore-dir', kind: 'value' },
  { name: '--max-count', kind: 'value' },
  { name: '--no-recurse', kind: 'non-recursive' },
  { name: '--norecurse', kind: 'non-recursive' },
  { name: '--pager', kind: 'value' },
  { name: '--path-to-ignore', kind: 'value' },
  { name: '--recurse', kind: 'recursive' },
  { name: '--unrestricted', kind: 'hidden' },
  { name: '--width', kind: 'value' },
  { name: '--workers', kind: 'value' },
];
const AG_VALUE_SHORT_OPTIONS: ReadonlySet<string> = new Set(['A', 'B', 'C', 'G', 'm', 'p', 'W']);

function agSearchesPotentialCredential(args: readonly string[]): boolean {
  let hidden = false;
  let recursive = true;
  let filenameOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') break;

    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
      const exact = AG_SCOPE_LONG_OPTIONS.find((option) => option.name === name);
      const matches = exact
        ? [exact]
        : AG_SCOPE_LONG_OPTIONS.filter((option) => option.name.startsWith(name));
      const option = matches.length === 1 ? matches[0] : null;
      if (!option) continue;
      if (option.kind === 'hidden') hidden = true;
      if (option.kind === 'recursive') recursive = true;
      if (option.kind === 'non-recursive') recursive = false;
      if (option.kind === 'filename-only') filenameOnly = true;
      if ((option.kind === 'value' || option.kind === 'filename-only') && equalsIndex < 0) index += 1;
      continue;
    }

    if (!/^-[^-]/.test(token)) continue;
    for (let optionIndex = 1; optionIndex < token.length; optionIndex += 1) {
      const option = token.charAt(optionIndex);
      if (option === 'u') hidden = true;
      if (option === 'n') recursive = false;
      if (option === 'r' || option === 'R') recursive = true;
      if (option === 'g') filenameOnly = true;
      if (option !== 'g' && !AG_VALUE_SHORT_OPTIONS.has(option)) continue;
      if (optionIndex === token.length - 1) index += 1;
      break;
    }
  }

  return hidden && recursive && !filenameOnly;
}

function searchFollowsSymlinks(bin: string, args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') break;
    if (bin === 'rg' && (token === '--follow' || /^-[^-]*L/.test(token))) return true;
    if (bin === 'ag' && (token === '--follow' || /^-[^-]*f/.test(token))) return true;
    if (bin === 'grep' || bin === 'egrep' || bin === 'fgrep') {
      if (/^-[^-]*R/.test(token)) return true;
      const name = token.split('=')[0];
      if (name.startsWith('--') && '--dereference-recursive'.startsWith(name)) return true;
    }
  }
  return false;
}

function ripgrepMayRunPreprocessor(args: readonly string[]): boolean {
  return args.some((token) => {
    const name = token.split('=', 1)[0];
    return name.length > 2 && '--pre'.startsWith(name);
  });
}

function rgSearchesPotentialDotenv(
  args: readonly string[],
  selectorCouldMatch: (value: string) => boolean = selectorCouldMatchCredential,
): boolean {
  let hidden = false;
  let unrestricted = 0;
  let typeParsingUnresolved = false;
  const globs: string[] = [];
  const definitions = new Map<string, RgTypeDefinition>();
  let allTypesIncluded = false;
  const typeSelections = new Map<string, boolean>();
  const applyTypeOption = (kind: ReaderOptionKind, value: string | undefined): void => {
    if (!value) {
      typeParsingUnresolved = true;
      return;
    }
    if (kind === 'type-include' || kind === 'type-exclude') {
      const included = kind === 'type-include';
      if (value === 'all') {
        allTypesIncluded = included;
        typeSelections.clear();
      } else if (!/^[\p{L}\p{N}]+$/u.test(value)) {
        typeParsingUnresolved = true;
      } else {
        typeSelections.set(value, included);
      }
      return;
    }
    if (kind === 'type-clear') {
      if (!/^[\p{L}\p{N}]+$/u.test(value)) typeParsingUnresolved = true;
      else definitions.set(value, { globs: [], includes: [] });
      return;
    }
    if (kind !== 'type-definition') return;
    const parsed = parseRgTypeSpec(value);
    if (!parsed) {
      typeParsingUnresolved = true;
      return;
    }
    const definition = definitions.get(parsed.name) ?? { globs: [], includes: [] };
    if (parsed.glob !== undefined) definition.globs.push(parsed.glob);
    if (parsed.includes !== undefined) definition.includes.push(...parsed.includes);
    definitions.set(parsed.name, definition);
  };

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') break;
    if (token === '--hidden') { hidden = true; continue; }
    if (token === '--no-hidden') { hidden = false; continue; }
    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
      const kind = resolveReaderLongOption('rg', name);
      if (!kind) continue;
      const attached = equalsIndex >= 0 ? token.slice(equalsIndex + 1) : undefined;
      const value = attached ?? args[index + 1];
      if (attached === undefined) index += 1;
      if (kind === 'selector' && value) globs.push(value);
      applyTypeOption(kind, value);
      continue;
    }
    if (!/^-[^-]/.test(token)) continue;
    for (let optionIndex = 1; optionIndex < token.length; optionIndex += 1) {
      const option = token.charAt(optionIndex);
      if (option === '.') { hidden = true; continue; }
      if (option === 'u') { unrestricted += 1; if (unrestricted >= 2) hidden = true; continue; }
      const kind = readerShortOptionKind('rg', option);
      if (!kind) continue;
      const attached = token.slice(optionIndex + 1) || undefined;
      const value = attached ?? args[index + 1];
      if (attached === undefined) index += 1;
      if (kind === 'selector' && value) globs.push(value);
      applyTypeOption(kind, value);
      break;
    }
  }

  if (typeParsingUnresolved) return true;
  const selectedCustomTypes = [...definitions.keys()].filter((name) =>
    typeSelections.get(name) ?? allTypesIncluded);
  if (selectedCustomTypes.some((name) =>
    rgCustomTypeCouldMatchCredential(name, definitions, selectorCouldMatch))) return true;

  const positive = globs.filter((glob) => !glob.startsWith('!'));
  const positiveCouldMatchCredential = positive.some(selectorCouldMatch);
  const positiveIsSafe = positive.length > 0 && !positiveCouldMatchCredential;
  return hidden && !positiveIsSafe;
}

function gitGrepExpandsSearchScope(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') return false;

    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
      if ('--untracked'.startsWith(name) || '--no-index'.startsWith(name)) return true;

      const kind = resolveReaderLongOption('grep', name);
      if (kind && equalsIndex < 0) index += 1;
      continue;
    }

    if (/^-[^-]/.test(token)) {
      for (let optionIndex = 1; optionIndex < token.length; optionIndex += 1) {
        const kind = readerShortOptionKind('grep', token.charAt(optionIndex));
        if (!kind) continue;
        if (optionIndex === token.length - 1) index += 1;
        break;
      }
    }
  }
  return false;
}

function isGitDotenvOperand(value: string): boolean {
  if (isDotenvCredentialPath(value)) return true;
  if (value.startsWith('-')) return false;

  const longPathspec = /^:\(([^)]*)\)(.+)$/.exec(value);
  if (longPathspec) {
    if (/(?:^|,)(?:exclude|!)(?:,|$)/.test(longPathspec[1])) return false;
    return selectorCouldMatchDotenv(longPathspec[2]);
  }
  if (value.startsWith(':/')) return selectorCouldMatchDotenv(value.slice(2));
  if (value.startsWith(':!') || value.startsWith(':^')) return false;

  const indexPath = /^:(?:[0-3]:)?(.+)$/.exec(value);
  return Boolean(indexPath && isDotenvCredentialPath(indexPath[1]));
}

function isGitRevisionDotenvOperand(value: string): boolean {
  if (value.startsWith('-')) return false;
  const revisionPathSeparator = value.indexOf(':');
  return revisionPathSeparator > 0
    && isDotenvCredentialPath(value.slice(revisionPathSeparator + 1));
}

function isGitExcludePathspec(value: string): boolean {
  const longPathspec = /^:\(([^)]*)\)(.*)$/.exec(value);
  if (longPathspec) return /(?:^|,)(?:exclude|!)(?:,|$)/.test(longPathspec[1]);
  return value.startsWith(':!') || value.startsWith(':^');
}

function gitBlameContentsReadDotenv(
  args: readonly string[],
  fileReadRequiresConsent: (value: string) => boolean = shellOperandCouldMatchDotenv,
): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') break;
    if (!token.startsWith('--')) continue;
    const equalsIndex = token.indexOf('=');
    const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
    const isContentsOption = name === '--contents'
      || (name.length >= '--cont'.length && '--contents'.startsWith(name));
    if (!isContentsOption) continue;
    const attached = equalsIndex >= 0 ? token.slice(equalsIndex + 1) : undefined;
    const value = attached ?? args[index + 1];
    if (value && fileReadRequiresConsent(value)) return true;
    if (attached === undefined) index += 1;
  }
  return false;
}

function gitLineRangeFile(value: string): string | null {
  let escaped = false;
  if (value.startsWith(':')) {
    for (let index = 1; index < value.length; index += 1) {
      const char = value.charAt(index);
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char === ':') return value.slice(index + 1);
    }
    return null;
  }

  let inRegex = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '/') { inRegex = !inRegex; continue; }
    if (char === ':' && !inRegex) return value.slice(index + 1);
  }
  return null;
}

function gitLineRangeReadsDotenv(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') break;
    let value: string | undefined;
    if (token === '-L') {
      value = args[index + 1];
      index += 1;
    } else if (token.startsWith('-L')) {
      value = token.slice(2);
    } else {
      continue;
    }
    if (!value) return true;
    const file = gitLineRangeFile(value);
    if (file === null || shellOperandCouldMatchDotenv(file, isGitDotenvOperand)) return true;
  }
  return false;
}

function gitArgumentsReadDotenv(args: readonly string[]): boolean {
  let pathspecOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') {
      pathspecOnly = true;
      continue;
    }
    if (!pathspecOnly && (token === '--format' || token === '--pretty')) {
      index += 1;
      continue;
    }
    if (isGitExcludePathspec(token)) continue;
    if (shellOperandCouldMatchDotenv(token, isGitDotenvOperand)) return true;
    if (!pathspecOnly && isGitRevisionDotenvOperand(token)) return true;
  }
  return false;
}

type GitGrepOutputMode = 'content' | 'files-only';

const GIT_GREP_OUTPUT_OPTIONS: readonly { name: string; mode: GitGrepOutputMode }[] = [
  { name: '--files-with-matches', mode: 'files-only' },
  { name: '--files-without-match', mode: 'files-only' },
  { name: '--name-only', mode: 'files-only' },
  { name: '--no-files-with-matches', mode: 'content' },
  { name: '--no-files-without-match', mode: 'content' },
  { name: '--no-name-only', mode: 'content' },
];

function resolveGitGrepOutputMode(name: string): GitGrepOutputMode | null {
  const exact = GIT_GREP_OUTPUT_OPTIONS.find((option) => option.name === name);
  if (exact) return exact.mode;
  const modes = new Set(
    GIT_GREP_OUTPUT_OPTIONS
      .filter((option) => option.name.startsWith(name))
      .map((option) => option.mode),
  );
  return modes.size === 1 ? [...modes][0] ?? null : null;
}

function gitGrepListsOnly(args: readonly string[]): boolean {
  let outputMode: GitGrepOutputMode = 'content';
  for (let tokenIndex = 0; tokenIndex < args.length; tokenIndex += 1) {
    const token = args[tokenIndex];
    if (token === '--') break;
    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const name = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
      const kind = resolveReaderLongOption('grep', name);
      if (kind === 'data' || kind === 'data-file') {
        if (equalsIndex < 0) tokenIndex += 1;
        continue;
      }
      outputMode = resolveGitGrepOutputMode(name) ?? outputMode;
      continue;
    }
    if (!/^-[^-]/.test(token)) continue;
    for (let optionIndex = 1; optionIndex < token.length; optionIndex += 1) {
      const option = token.charAt(optionIndex);
      if (option === 'e' || option === 'f') {
        if (optionIndex === token.length - 1) tokenIndex += 1;
        break;
      }
      if (option === 'l' || option === 'L') outputMode = 'files-only';
    }
  }
  return outputMode === 'files-only';
}

const GIT_METADATA_ONLY_FLAGS = [
  '--stat', '--shortstat', '--numstat', '--name-only', '--name-status', '--summary', '--check', '--raw',
] as const;

function gitPatchRequested(args: readonly string[]): boolean {
  return args.some((arg) =>
    /^(?:-p|--patch|-u|-U\d*|--unified(?:=.*)?|-W|-c|--cc|--function-context|--word-diff(?:=.*)?|--word-diff-regex(?:=.*)?|--color-words(?:=.*)?|--patch-with-stat|--patch-with-raw|--binary|--inter-hunk-context(?:=.*)?)$/.test(arg));
}

function gitMetadataOnlyRequested(args: readonly string[]): boolean {
  return args.some((arg) => GIT_METADATA_ONLY_FLAGS.includes(arg as typeof GIT_METADATA_ONLY_FLAGS[number]));
}

function isSafeGitObjectPath(value: string): boolean {
  if (value.startsWith(':(') || value.startsWith(':!') || value.startsWith(':^') || value.startsWith(':/')) return false;
  const indexPath = /^:(?:[0-3]:)?(.+)$/.exec(value);
  if (indexPath) return !isDotenvCredentialPath(indexPath[1]);
  const separator = value.indexOf(':');
  if (separator <= 0) return false;
  const revision = value.slice(0, separator);
  const objectPath = value.slice(separator + 1);
  return /^[A-Za-z0-9_./@{}~^+\-]+$/.test(revision)
    && Boolean(objectPath)
    && !isDotenvCredentialPath(objectPath);
}

function gitShowHasOnlySafeObjectPaths(args: readonly string[]): boolean {
  let sawObjectPath = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') return false;
    if (token === '--format' || token === '--pretty') {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (!isSafeGitObjectPath(token)) return false;
    sawObjectPath = true;
  }
  return sawObjectPath;
}

function gitCatFileReadsUnscopedContent(args: readonly string[]): boolean {
  if (args.includes('--batch-check') || args.some((arg) => arg.startsWith('--batch-check='))) return false;
  if (args.some((arg) => arg === '--batch' || arg.startsWith('--batch=') || arg === '--batch-command' || arg.startsWith('--batch-command='))) return true;

  let contentMode = args.includes('-p');
  let objectArgs = args.filter((arg) => !arg.startsWith('-'));
  if (objectArgs[0] === 'blob') {
    contentMode = true;
    objectArgs = objectArgs.slice(1);
  } else if (objectArgs[0] === 'tree' || objectArgs[0] === 'commit' || objectArgs[0] === 'tag') {
    return false;
  }
  return contentMode && !objectArgs.some(isSafeGitObjectPath);
}

const GIT_STATUS_LONG_OPTIONS = [
  '--verbose', '--short', '--branch', '--show-stash', '--ahead-behind', '--porcelain', '--long',
  '--null', '--untracked-files', '--ignored', '--ignore-submodules', '--column', '--renames',
  '--find-renames',
] as const;

function resolveGitStatusLongOption(name: string): typeof GIT_STATUS_LONG_OPTIONS[number] | null {
  const exact = GIT_STATUS_LONG_OPTIONS.find((option) => option === name);
  if (exact) return exact;
  const matches = GIT_STATUS_LONG_OPTIONS.filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] ?? null : null;
}

function gitStatusRequestsVerbose(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') break;
    if (/^-[^-]*v/.test(token)) return true;
    if (!token.startsWith('--') || token.includes('=') || token.startsWith('--no-')) continue;
    if (resolveGitStatusLongOption(token) === '--verbose') return true;
  }
  return false;
}

function gitContentReadWithoutPath(sub: string, args: readonly string[]): boolean {
  if (sub === 'grep') return !gitGrepListsOnly(args);
  if (sub === 'diff') return !gitMetadataOnlyRequested(args) || gitPatchRequested(args);
  if (sub === 'show') {
    if (gitShowHasOnlySafeObjectPaths(args)) return false;
    const patchSuppressed = args.includes('-s') || args.includes('--no-patch') || gitMetadataOnlyRequested(args);
    return !patchSuppressed || gitPatchRequested(args);
  }
  if (sub === 'log' || sub === 'whatchanged') return gitPatchRequested(args);
  if (sub === 'cat-file') return gitCatFileReadsUnscopedContent(args);
  if (sub === 'status') return gitStatusRequestsVerbose(args);
  return false;
}

function segmentWorkingDirs(
  segments: readonly ExecutableSegment[],
  workspaceRoots: string[],
  opts: ShellReviewOptions,
): Array<string | undefined> {
  let cwd: string | undefined = opts.cwd ?? workspaceRoots[0];
  let cwdUnknown = opts.cwdUnknown === true;
  return segments.map(({ text, separatorAfter }) => {
    const unwrapped = unwrapCommand(stripShellControlTokens(tokenize(text)), cwd, cwdUnknown);
    const here = unwrapped.cwdUnknown ? undefined : unwrapped.cwd;
    const change = unwrapped.isolatesCwd ? undefined : directoryChangeTarget(unwrapped.tokens);
    if (/[(){}]/.test(text) || (change?.changesDirectory && separatorAfter === 'or')) {
      cwd = undefined;
      cwdUnknown = true;
    } else if (change?.changesDirectory && separatorAfter !== 'pipe' && separatorAfter !== 'background') {
      const next = resolveCwdTarget(change.target, unwrapped.cwd, unwrapped.cwdUnknown);
      cwd = next.cwd;
      cwdUnknown = next.cwdUnknown;
    }
    return here;
  });
}

function gitInvocationCwd(tokens: readonly string[], cwd: string | undefined): string | undefined {
  for (let index = 1; index < tokens.length && cwd !== undefined; index += 1) {
    const token = tokens[index];
    if (token === '--' || !token.startsWith('-')) break;
    if (token === '--namespace') {
      index += 1;
      continue;
    }
    const attached = /^-C=?(.+)$/.exec(token);
    if (token !== '-C' && !attached) continue;
    const target = attached ? attached[1] : tokens[index + 1];
    if (!attached) index += 1;
    const next = resolveCwdTarget(target, cwd);
    cwd = next.cwdUnknown ? undefined : next.cwd;
  }
  return cwd;
}

const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix',
]);
const GIT_CONFIG_READS = /^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l|list|get)$/;
const GIT_CONFIG_WRITES: ReadonlySet<string> = new Set([
  '--unset', '--unset-all', '--add', '--replace-all', '--rename-section', '--remove-section', '-e', '--edit',
  'set', 'unset', 'rename-section', 'remove-section', 'edit',
]);

function gitPrintsConfig(sub: string, args: readonly string[]): boolean {
  if (sub === 'credential' || sub.startsWith('credential-')) return true;
  if (sub === 'var') return true;
  if (sub === 'remote') {
    const action = args.find((arg) => !arg.startsWith('-'));
    return action === 'get-url' || action === 'show'
      || (action === undefined && args.some((arg) => arg === '-v' || arg === '--verbose'));
  }
  if (sub !== 'config') return false;
  if (args.some((arg) => GIT_CONFIG_READS.test(arg))) return true;
  if (args.some((arg) => GIT_CONFIG_WRITES.has(arg))) return false;
  if (args.some((arg) => arg.startsWith('-') && arg !== '--')) return true;
  const positionals = args.filter((arg) => !arg.startsWith('-')).length;
  return positionals <= 1;
}

function gitConfigReadOf(
  tokens: string[],
  workspaceRoots: string[],
  opts: ShellReviewOptions,
  segmentCwd: string | undefined,
): GitRead | null {
  if (executableName(tokens[0] ?? '') !== 'git') return { sub: 'credential', args: tokens.slice(1), cwd: segmentCwd };
  const invocation = parseGitInvocation(tokens, workspaceRoots, opts);
  if (invocation?.sub) {
    return gitPrintsConfig(invocation.sub, invocation.args)
      ? {
        sub: invocation.sub,
        args: invocation.args,
        cwd: gitUsesConfigOverride(tokens) ? undefined : gitInvocationCwd(tokens, segmentCwd),
      }
      : null;
  }
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (GIT_GLOBAL_VALUE_OPTIONS.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    const args = tokens.slice(index + 1);
    return gitPrintsConfig(token, args) ? { sub: token, args } : null;
  }
  return null;
}

function gitUsesConfigOverride(tokens: readonly string[]): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--') break;
    if (token === '--bare') return true;
    if (token === '-c' || token.startsWith('-c') && !token.startsWith('-C')) return true;
    if (token === '--config-env' || token.startsWith('--config-env=')) return true;
  }
  return false;
}

function shellSegmentMutation(
  segments: readonly ExecutableSegment[],
  index: number,
  workspaceRoots: string[],
  opts: ShellReviewOptions,
  segmentCwds: readonly (string | undefined)[],
): { mayMutate: boolean; mayMutateFiles: boolean } {
  const segment = segments[index];
  const segmentCwd = segmentCwds[index];
  const segmentOpts: ShellReviewOptions = {
    ...opts,
    cwd: segmentCwd ?? opts.cwd,
    cwdUnknown: segmentCwd === undefined ? true : opts.cwdUnknown,
  };
  const tokens = stripShellControlTokens(tokenize(segment.text));
  const unwrapped = unwrapCommand(tokens, segmentOpts.cwd ?? workspaceRoots[0], segmentOpts.cwdUnknown === true);
  const resolvedDirectoryChange = !process.env.CDPATH
    && tokens[0] === 'cd' && tokens.length === 2 && !tokens[1].startsWith('-')
    && segment.separatorAfter === 'and' && segmentCwds[index + 1] !== undefined
    && !segmentHasSideEffectRedirectOrSubstitution(segment.text);
  const invocation = unwrapped.tokens[0] && executableName(unwrapped.tokens[0]) === 'git'
    ? parseGitInvocation(unwrapped.tokens, workspaceRoots, segmentOpts)
    : undefined;
  const mayMutate = invocation?.sub === 'status'
    || classifyShellSegment(segment.text, workspaceRoots, segmentOpts) !== 'auto-approve';
  return { mayMutate, mayMutateFiles: mayMutate && !resolvedDirectoryChange };
}

function inlinePayloadMentionsCredentialPath(payload: string): boolean {
  return payload
    .split(/[\s'"`(){};|&=,]+/)
    .some((candidate) => candidate.length > 0 && isSensitiveCredentialPath(candidate));
}

function shellReadingReadsDotenv(
  command: string,
  workspaceRoots: string[],
  opts: Budgeted<InternalCredentialCommandOptions>,
  depth = 0,
): boolean {
  if (depth >= MAX_EXEC_REVIEW_DEPTH) return true;
  const heredocMode = opts.heredocMode ?? 'raw';
  const readings = shellQuoteReadings(command, opts.budget, undefined, heredocMode);
  if (!readings) return true;
  const collectAll = opts.fileReadRequiresConsent !== undefined;
  let matched = false;
  for (const reading of readings) {
    if (shellCommandReadsDotenv(reading, workspaceRoots, opts, depth)) {
      if (!collectAll || opts.budget.remaining < 0) return true;
      matched = true;
    }
  }
  const credentialText = opts.credentialTextTransform ?? ((text: string) => text);
  const selectorMatcher = opts.sourceFileSelectors ? shareSelectorCouldMatchCredential : selectorCouldMatchCredential;
  const selectorCouldMatch = (value: string) => selectorMatcher(credentialText(value));
  const split = splitExecutableSegmentsWithMeta(command, undefined, heredocMode);
  if (split.unterminatedHeredoc) return true;
  const segments = split.segments;
  const segmentCwds = opts.gitContentRead || opts.gitConfigRead || opts.fileReadRequiresConsent
    ? segmentWorkingDirs(segments, workspaceRoots, opts) : [];
  const sharesGitCredentialChecks = opts.gitContentRead !== undefined || opts.gitConfigRead !== undefined;
  let previousMayMutate = false;
  let previousMayMutateFiles = false;
  for (const [segmentIndex, { text: segment }] of segments.entries()) {
    if (segmentIndex > 0 && (sharesGitCredentialChecks || opts.fileReadRequiresConsent)
      && (!previousMayMutate || (opts.fileReadRequiresConsent && !previousMayMutateFiles))) {
      const previous = shellSegmentMutation(segments, segmentIndex - 1, workspaceRoots, opts, segmentCwds);
      previousMayMutate ||= previous.mayMutate;
      previousMayMutateFiles ||= previous.mayMutateFiles;
    }
    const inputRedirections = parseShellInputRedirections(segment);
    if (inputRedirections.hasUnresolvedTarget) {
      if (!collectAll) return true;
      matched = true;
    }
    const inspectionCommand = inputRedirections.targets.length > 0
      ? parseShellInputRedirections(segment, true).command
      : inputRedirections.command;
    const tokenized = tokenizeWithDecoded(inspectionCommand);
    const rawTokens = tokenized.tokens;
    const unwrapped = unwrapCommand(
      rawTokens,
      opts.cwd ?? workspaceRoots[0],
      opts.cwdUnknown === true,
      tokenized.decoded,
      tokenized.unresolvedDecoded,
    );
    const tokens = unwrapped.tokens;
    const bin = executableName(tokens[0] ?? '');
    if (sharesGitCredentialChecks && tokens.some(hasUndecodedText) && bin !== 'echo' && bin !== 'printf'
      && unreadableReaderTextMayReadFile(bin, tokens.slice(1), opts.platform ?? process.platform)) return true;
    const configOverride = bin === 'git' && gitUsesConfigOverride(tokens);
    const priorMutation = sharesGitCredentialChecks || opts.fileReadRequiresConsent
      ? previousMayMutate
        || segmentHasSideEffectRedirectOrSubstitution(segment)
        || configOverride
      : false;
    const priorFileMutation = opts.fileReadRequiresConsent
      ? previousMayMutateFiles
        || segmentHasSideEffectRedirectOrSubstitution(segment)
        || rawTokens[0] !== tokens[0]
      : false;
    const fileReadRequiresConsent = opts.fileReadRequiresConsent
      ? (operand: string) => opts.fileReadRequiresConsent!({
        operand: restoreShellReadingNewlines(operand),
        cwd: depth === 0 ? segmentCwds[segmentIndex] : undefined,
        priorSegmentsMayMutate: priorFileMutation,
      }) : undefined;
    const readsCredentialInput = inputRedirections.targets.some((target) => fileReadRequiresConsent
      ? fileReadRequiresConsent(target)
      : shellOperandCouldMatchDotenv(credentialText(target)));
    if (fileReadRequiresConsent && readsCredentialInput) return true;

    if (sharesGitCredentialChecks && (bin === 'xargs' || bin === 'parallel')) return true;
    if (sharesGitCredentialChecks && executableName(rawTokens[0] ?? '') === 'env'
      && rawTokens.slice(1).some((token) => token === '-S' || token === '--split-string' || token.startsWith('--split-string='))) return true;

    const nestedCredentialPayloads = new Set<string>();
    const addNestedPayload = (payload: string | null | undefined): void => {
      if (typeof payload === 'string' && payload.trim().length > 0) nestedCredentialPayloads.add(payload);
    };
    addNestedPayload(shellCommandPayload(rawTokens, tokenized.decoded));
    addNestedPayload(interpreterInlineCodePayload(rawTokens));
    addNestedPayload(shellSourceSelectorPayload(rawTokens));
    for (const payload of shellPayloads(unwrapped)) {
      if (payload !== unwrapped.shell || shellTextNeedsReview(payload.text)) addNestedPayload(payload.text);
    }
    addNestedPayload(interpreterInlineCodePayload(tokens));
    addNestedPayload(shellSourceSelectorPayload(tokens));
    for (const body of substitutionBodies(segment)) addNestedPayload(body);
    if (executableName(rawTokens[0] ?? '') === 'eval') {
      for (const candidate of decodedArgvVariants(
        rawTokens.slice(1),
        tokenized.decoded?.slice(1),
        tokenized.unresolvedDecoded?.slice(1),
      )) {
        addNestedPayload(candidate.join(' '));
      }
    }
    if (executableName(rawTokens[0] ?? '') === 'awk'
      && AWK_SCRIPT_EXECUTES_COMMANDS.test(rawTokens.slice(1).join(' '))) {
      addNestedPayload(rawTokens.slice(1).join(' '));
    }
    if (executableName(rawTokens[0] ?? '') === 'find') {
      const actions = findExecCommands(rawTokens, opts.budget, tokenized.decoded, tokenized.unresolvedDecoded);
      if (!actions) return true;
      for (const { argv, decodedArgv, unresolvedDecodedArgv } of actions) {
        for (const candidate of decodedArgvVariants(argv, decodedArgv, unresolvedDecodedArgv)) {
          addNestedPayload(shellQuoteArgvForReview(candidate));
        }
      }
    } else if (bin === 'find') {
      const actions = findExecCommands(tokens, opts.budget, unwrapped.decodedTokens, unwrapped.unresolvedDecodedTokens);
      if (!actions) return true;
      for (const { argv, decodedArgv, unresolvedDecodedArgv } of actions) {
        for (const candidate of decodedArgvVariants(argv, decodedArgv, unresolvedDecodedArgv)) {
          addNestedPayload(shellQuoteArgvForReview(candidate));
        }
      }
    }
    const hasGitInvocationText = /\bgit(?:\.exe)?(?:-credential[\w-]*)?\b/i.test(segment);
    const hasNestedGitInvocation = [...nestedCredentialPayloads]
      .some((payload) => /\bgit(?:\.exe)?(?:-credential[\w-]*)?\b/i.test(payload));
    if (sharesGitCredentialChecks && hasGitInvocationText
      && executableName(rawTokens[0] ?? '') !== 'git'
      && (hasNestedGitInvocation || nestedCredentialPayloads.size > 0)) return true;

    if (sharesGitCredentialChecks || opts.fileReadRequiresConsent) {
      const nestedOpts = split.hasHeredoc ? { ...opts, heredocMode: 'raw' as const } : opts;
      const outerHasHeredoc = command.includes('<<');
      for (const payload of nestedCredentialPayloads) {
        if (inlinePayloadMentionsCredentialPath(opts.fileReadRequiresConsent ? payload : credentialText(payload))) {
          if (!collectAll) return true;
          matched = true;
        }
        const payloadOpts = split.hasHeredoc
          ? nestedOpts
          : { ...opts, heredocMode: nestedHeredocMode(outerHasHeredoc, payload, heredocMode) };
        if (shellCommandReadsCredentials(payload, workspaceRoots, payloadOpts, depth + 1)) {
          if (!collectAll || opts.budget.remaining < 0) return true;
          matched = true;
        }
      }
    } else if (unwrapped.shell || unwrapped.fallbackShell) {
      const outerHasHeredoc = command.includes('<<');
      for (const payload of [unwrapped.shell, unwrapped.fallbackShell]) {
        if (!payload?.text || (payload === unwrapped.shell && !shellTextNeedsReview(payload.text))) continue;
        if (payload === unwrapped.fallbackShell && payload.text === unwrapped.shell?.text) continue;
        const payloadOpts = {
          ...opts,
          heredocMode: nestedHeredocMode(outerHasHeredoc, payload.text, heredocMode),
        };
        if (shellCommandReadsDotenv(payload.text, workspaceRoots, payloadOpts, depth + 1)) return true;
      }
    }

    if (opts.gitConfigRead && (bin === 'git' || bin.startsWith('git-credential'))) {
      const read = gitConfigReadOf(tokens, workspaceRoots, opts, segmentCwds[segmentIndex]);
      if (read && !opts.gitConfigRead({
        ...read,
        priorSegmentsMayMutate: priorMutation,
        usesInheritedGitRuntime: rawTokens[0] === 'git',
      })) return true;
    }

    if (bin === 'git') {
      const invocation = parseGitInvocation(tokens, workspaceRoots, opts);
      if (!invocation?.sub || !SAFE_GIT_SUBCOMMANDS.has(invocation.sub)) {
        if (sharesGitCredentialChecks && !invocation?.sub
          && tokens.slice(1).some((arg) => /^(?:diff|show|log|whatchanged|grep|cat-file|status|blame)$/.test(arg))) return true;
        continue;
      }
      const credentialArgs = invocation.args.map(credentialText);
      if (readsCredentialInput) return true;
      if (invocation.sub === 'grep') {
        if (gitGrepExpandsSearchScope(invocation.args)) {
          if (!collectAll) return true;
          matched = true;
        }
        if (readerArgumentsReadDotenv('grep', fileReadRequiresConsent ? invocation.args : credentialArgs,
          (operand) => isGitDotenvOperand(credentialText(operand)), opts.platform ?? process.platform,
          selectorCouldMatch, fileReadRequiresConsent, false)) return true;
      } else if ((invocation.sub === 'blame' && gitBlameContentsReadDotenv(invocation.args,
        fileReadRequiresConsent ?? ((operand) => shellOperandCouldMatchDotenv(credentialText(operand)))))
        || ((invocation.sub === 'log' || invocation.sub === 'whatchanged' || invocation.sub === 'show')
          && gitLineRangeReadsDotenv(credentialArgs))
        || gitArgumentsReadDotenv(credentialArgs)) {
        if (!collectAll) return true;
        matched = true;
      }
      const probesShowObject = opts.gitContentRead !== undefined && invocation.sub === 'show'
        && !gitShowHasOnlySafeObjectPaths(invocation.args);
      const probesMergePatch = sharesGitCredentialChecks
        && /^(?:log|show|whatchanged)$/.test(invocation.sub)
        && invocation.args.some((arg, index, args) => {
          const name = arg.split('=')[0];
          if (!name.startsWith('--') || name.length <= 2) return false;
          if (['--remerge-diff', '--dd'].some((option) => option.startsWith(name))) return true;
          const mode = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[index + 1];
          return '--diff-merges'.startsWith(name) && mode !== 'off' && mode !== 'none';
        });
      const probesWhitespaceContent = sharesGitCredentialChecks
        && /^(?:diff|log|show|whatchanged)$/.test(invocation.sub)
        && invocation.args.includes('--check');
      const readsContent = gitContentReadWithoutPath(invocation.sub, invocation.args)
        || probesShowObject || probesMergePatch || probesWhitespaceContent;
      const probesRuntime = opts.gitContentRead !== undefined
        && /^(?:diff|show|log|whatchanged|grep|cat-file|status|blame|ls-files|check-ignore)$/.test(invocation.sub);
      const checksContent = readsContent || probesRuntime || (sharesGitCredentialChecks
        && /^(?:diff|show|log|whatchanged|grep|cat-file|status|blame)$/.test(invocation.sub));
      const canProbe = checksContent && classifyGit(tokens, segment, workspaceRoots, opts) === 'auto-approve';
      if (checksContent && sharesGitCredentialChecks && !canProbe) return true;
      if ((readsContent || probesRuntime) && canProbe && !opts.gitContentRead?.({
          sub: invocation.sub,
          args: invocation.args,
          cwd: configOverride ? undefined : gitInvocationCwd(tokens, segmentCwds[segmentIndex]),
          priorSegmentsMayMutate: priorMutation,
          usesInheritedGitRuntime: rawTokens[0] === 'git',
          ...(!readsContent ? { metadataOnly: true } : {}),
        })) return true;
      continue;
    }

    if (!DOTENV_FILE_READER_BINS.has(bin)) {
      if (fileReadRequiresConsent && credentialText(segment) !== segment) matched = true;
      continue;
    }
    if (readsCredentialInput) return true;
    const args = tokens.slice(1);
    if (opts.sourceFileSelectors && bin === 'rg' && ripgrepMayRunPreprocessor(args)) return true;
    if (opts.sourceFileSelectors && searchFollowsSymlinks(bin, args)) return true;
    if (opts.sourceFileSelectors && bin === 'rg'
      && (opts.ripgrepConfigActive || /\bRIPGREP_CONFIG_PATH\s*=/i.test(command))
      && args[0] !== '--no-config') return true;
    const readerArgs = opts.sourceFileSelectors && bin === 'rg' && args[0] === '--no-config'
      ? args.slice(1) : args;
    if (grepRecursesIntoPotentialDotenv(bin, args, selectorCouldMatch)
      || (bin === 'ag' && agSearchesPotentialCredential(args))
      || (bin === 'rg' && rgSearchesPotentialDotenv(args, selectorCouldMatch))) {
      if (!collectAll) return true;
      matched = true;
    }
    if (readerArgumentsReadDotenv(
      bin, readerArgs, (operand) => hasUndecodedText(operand) || isDotenvCredentialPath(operand),
      opts.platform ?? process.platform,
      selectorCouldMatch, fileReadRequiresConsent)) return true;
  }
  return matched;
}

function shellCommandReadsDotenv(
  command: string,
  workspaceRoots: string[],
  opts: Budgeted<InternalCredentialCommandOptions>,
  depth = 0,
): boolean {
  const modes = heredocModesFor(command, opts.heredocMode);
  const modeReadings = modes.map((heredocMode) => ({
    heredocMode,
    readings: opts.fileReadRequiresConsent
      ? shellCommandReadings(command, opts.platform, heredocMode)
      : posixBackslashReadings(command, { heredocs: heredocMode === 'heredoc' }),
  }));
  const totalReadings = modeReadings.reduce((sum, entry) => sum + entry.readings.length, 0);
  if (totalReadings === 1) {
    const only = modeReadings[0]!;
    return shellReadingReadsDotenv(only.readings[0]!, workspaceRoots, { ...opts, heredocMode: only.heredocMode }, depth);
  }
  const files = rememberChecks(opts.fileReadRequiresConsent);
  const gitContent = rememberChecks(opts.gitContentRead);
  const gitConfig = rememberChecks(opts.gitConfigRead);
  let matched = false;
  let seen = 0;
  for (const { heredocMode, readings } of modeReadings) {
    for (const reading of readings) {
      const checks = seen === 0 ? 'record' : 'reuse';
      seen += 1;
      if (shellReadingReadsDotenv(reading, workspaceRoots, {
        ...opts,
        heredocMode,
        fileReadRequiresConsent: files?.[checks],
        gitContentRead: gitContent?.[checks],
        gitConfigRead: gitConfig?.[checks],
      }, depth)) {
        if (!opts.fileReadRequiresConsent || opts.budget.remaining < 0) return true;
        matched = true;
      }
    }
  }
  return matched;
}

function rememberChecks<Read>(check: ((read: Read) => boolean) | undefined) {
  if (!check) return undefined;
  const known = new Map<string, boolean>();
  const record = (read: Read): boolean => {
    const result = check(read);
    known.set(JSON.stringify(read), result);
    return result;
  };
  return { record, reuse: (read: Read): boolean => known.get(JSON.stringify(read)) ?? record(read) };
}

function deterministicScanVariants(command: string): {
  deEscaped: string;
  quotesOnly: string;
  deGlobbed: string;
  deExpanded: string;
  deExpandedGlob: string;
  deSubstituted: string;
} {
  const scannable = stripDataLiterals(command);
  const deEscaped = scannable.replace(/['"\\]/g, '');
  const quotesOnly = scannable.replace(/['"]/g, '');
  const deGlobbed = deEscaped.replace(/[[\]{}*?]/g, '');
  const deExpanded = stripExpansions(deEscaped);
  const deExpandedGlob = deExpanded.replace(/[[\]{}*?]/g, '');
  const deSubstituted = substituteDefaults(deEscaped);
  return { deEscaped, quotesOnly, deGlobbed, deExpanded, deExpandedGlob, deSubstituted };
}

function fetchesCloudMetadata(quotesOnly: string, heredocMode?: HeredocSplitMode): boolean {
  for (const mode of heredocModesFor(quotesOnly, heredocMode)) {
    for (const { text } of splitExecutableSegments(quotesOnly, undefined, mode)) {
      const tokens = unwrapWrappers(tokenize(text));
      const bin = executableName(tokens[0] ?? '');
      if (bin !== 'curl' && bin !== 'wget') continue;
      if (tokens.slice(1).some((t) => isFetchTargetToken(t) && isCloudMetadataFetchTarget(t))) {
        return true;
      }
    }
  }
  return false;
}

function matchesAnyVariant(patterns: readonly CommandScanPattern[], variants: ReturnType<typeof deterministicScanVariants>): boolean {
  const texts = Object.values(variants);
  return patterns.some((re) => texts.some((text) => re.test(text)));
}

export function shellCommandReadsCredentials(
  command: string,
  workspaceRoots: string[],
  options: CredentialCommandOptions = {},
  depth = 0,
): boolean {
  if (typeof command !== 'string' || command.trim().length === 0) return false;
  const opts = withExpansionBudget(options as InternalCredentialCommandOptions, command);
  if (command.length > 256 * 1024) return true;
  if (shellCommandReadsDotenv(command, workspaceRoots, opts, depth)) return true;
  for (const heredocMode of heredocModesFor(command, opts.heredocMode)) {
    const readings = shellQuoteReadings(command, opts.budget, undefined, heredocMode);
    if (!readings || [command, ...readings].some((reading) => {
      const variants = deterministicScanVariants(opts.credentialTextTransform?.(reading) ?? reading);
      return matchesAnyVariant(CREDENTIAL_ALWAYS_ASK_PATTERNS, variants)
        || fetchesCloudMetadata(variants.quotesOnly, heredocMode);
    })) return true;
  }
  return false;
}

const SAFE_OUTPUT_REDIR_AT_START =
  /^(?:\d*|&)>{1,2}\s*(?:\/dev\/(?:null|zero|full|random|urandom|tty)(?![\w/.-])|&(?:\d+|-)(?![\w/.-]))/i;

function stripSafeOutputRedirections(segment: string): string {
  let out = '';
  let singleQuoted = false;
  let doubleQuoted = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !singleQuoted) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !doubleQuoted) {
      singleQuoted = !singleQuoted;
      out += ch;
      continue;
    }
    if (ch === '"' && !singleQuoted) {
      doubleQuoted = !doubleQuoted;
      out += ch;
      continue;
    }
    if (!singleQuoted && !doubleQuoted && (i === 0 || /[\s;|&(]/.test(segment[i - 1] ?? ''))) {
      const m = SAFE_OUTPUT_REDIR_AT_START.exec(segment.slice(i));
      if (m) {
        out += ' ';
        i += m[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

const FFPROBE_VALUELESS_FLAGS: ReadonlySet<string> = new Set([
  '-hide_banner', '-show_format', '-show_streams', '-show_frames', '-show_packets',
  '-show_chapters', '-show_programs', '-show_data', '-count_frames', '-count_packets',
  '-pretty', '-unit', '-prefix', '-byte_binary_prefix', '-sexagesimal', '-bitexact', '-nostdin',
]);

const FFPROBE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-v', '-loglevel', '-print_format', '-of', '-select_streams', '-show_entries',
  '-read_intervals', '-i', '-f', '-probesize', '-analyzeduration',
]);

function isReadOnlyAttachmentInspection(
  bin: string,
  tokens: readonly string[],
  workspaceRoots: string[],
  opts: ReadOnlyShellInspectionOptions,
): boolean {
  const rawAllowed = opts.readOnlyAttachmentPaths;
  if (!rawAllowed || rawAllowed.length === 0) return false;
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const allowedSet = new Set(rawAllowed.map((p) => canonicalPath(p, aliasFirmlinks)));
  const isExactAllowedAttachment = (raw: string): boolean => {
    if (!raw || /[$`*?[\]{}]/.test(raw) || isSensitiveCredentialPath(raw)) return false;
    const forward = toForwardSlashes(raw);
    if (!isAbsolutePath(forward)) return false;
    if (forward.split('/').includes('..')) return false;
    return allowedSet.has(canonicalPath(forward, aliasFirmlinks));
  };

  const args = tokens.slice(1);
  if (bin === 'ffprobe') {
    const inputs: string[] = [];
    let optionsEnded = false;
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!;
      if (!optionsEnded && t === '--') { optionsEnded = true; continue; }
      if (!optionsEnded && t.startsWith('-') && t !== '-') {
        if (FFPROBE_VALUELESS_FLAGS.has(t)) continue;
        if (FFPROBE_VALUE_FLAGS.has(t)) {
          const value = args[i + 1];
          if (value === undefined) return false;
          if (t === '-i') inputs.push(value);
          i += 1;
          continue;
        }
        return false;
      }
      inputs.push(t);
    }
    return inputs.length > 0 && inputs.every(isExactAllowedAttachment);
  }

  if (bin === 'sips') {
    let hasGetProperty = false;
    const files: string[] = [];
    let optionsEnded = false;
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!;
      if (!optionsEnded && t === '--') { optionsEnded = true; continue; }
      if (!optionsEnded && t.startsWith('-') && t !== '-') {
        if (t === '-g' || t === '--getProperty') {
          if (args[i + 1] === undefined) return false;
          hasGetProperty = true;
          i += 1;
          continue;
        }
        if (t === '-1' || t === '--oneLine') continue;
        return false;
      }
      files.push(t);
    }
    return hasGetProperty && files.length > 0 && files.every(isExactAllowedAttachment);
  }

  if (bin === 'mdls' || bin === 'identify' || bin === 'mediainfo' || bin === 'pdfinfo') {
    const files: string[] = [];
    let optionsEnded = false;
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!;
      if (!optionsEnded && t === '--') { optionsEnded = true; continue; }
      if (!optionsEnded && t.startsWith('-') && t !== '-') {
        if (bin === 'mdls') {
          if (t === '-name' || t === '-nullMarker') {
            if (args[i + 1] === undefined) return false;
            i += 1;
            continue;
          }
          if (t === '-raw') continue;
          return false;
        }
        if (bin === 'identify') {
          if (t === '-format') {
            if (args[i + 1] === undefined) return false;
            i += 1;
            continue;
          }
          if (t === '-verbose' || t === '-ping' || t === '-quiet') continue;
          return false;
        }
        if (bin === 'mediainfo') {
          if (t === '-f' || t === '--Full' || /^--(?:Output|Inform)=/.test(t)) continue;
          return false;
        }
        if (bin === 'pdfinfo') {
          if (t === '-f' || t === '-l' || t === '-enc') {
            if (args[i + 1] === undefined) return false;
            i += 1;
            continue;
          }
          if (t === '-meta' || t === '-box' || t === '-struct' || t === '-rawdates' || t === '-isodates') continue;
          return false;
        }
      }
      files.push(t);
    }
    return files.length > 0 && files.every(isExactAllowedAttachment);
  }

  return false;
}

function isReadOnlyShellReading(
  command: string,
  workspaceRoots: string[],
  opts: Budgeted<InternalReadOnlyShellInspectionOptions>,
): boolean {
  if (typeof command !== 'string') return false;
  if (command.length > MAX_AUTO_REVIEW_STATIC_TEXT_CHARS) return false;
  if (command.trim().length === 0) return false;
  const heredocMode = opts.heredocMode ?? 'raw';
  const readings = shellQuoteReadings(command, opts.budget, undefined, heredocMode);
  if (!readings || readings.some((reading) => hasUndecodedText(reading)
      || !isReadOnlyShellInspectionCommand(reading, workspaceRoots, opts))) return false;
  if (shellCommandReadsDotenv(command, workspaceRoots, opts)) return false;
  const variants = deterministicScanVariants(command);
  if ([command, stripExpansions(command), substituteDefaults(command)]
    .some((variant) => highImpactExecutionNeedsConsent(variant, opts.budget, 0, heredocMode))) return false;
  if (matchesAnyVariant(ALWAYS_ASK_PATTERNS, variants)) return false;
  if (fetchesCloudMetadata(variants.quotesOnly, heredocMode)) return false;
  if (scopedDestructionNeedsConsent(command, workspaceRoots, opts)) return false;
  const scopedVariants = [variants.quotesOnly, stripExpansions(variants.quotesOnly), substituteDefaults(variants.quotesOnly)];
  if ((opts.platform ?? process.platform) !== 'win32') {
    scopedVariants.push(variants.deEscaped, variants.deExpanded, variants.deSubstituted);
  }
  if (scopedVariants.some((variant) =>
    scopedDestructionNeedsConsent(variant, workspaceRoots, opts, 0, false))) return false;
  if (matchesAnyVariant(REVIEW_REQUIRED_PATTERNS, variants)) return false;

  const split = splitExecutableSegmentsWithMeta(command, undefined, heredocMode);
  if (split.hasHeredoc || split.unterminatedHeredoc) return false;
  const segments = split.segments;
  if (segments.length === 0) return false;
  let trackedCwd: string | undefined = opts.cwd ?? workspaceRoots[0];
  let trackedCwdUnknown = opts.cwdUnknown === true;
  for (const { text: seg, separatorAfter } of segments) {
    if (separatorAfter === 'background') return false;
    if (segmentHasSideEffectRedirectOrSubstitution(seg)) return false;
    if (SUBSTITUTION_EXPANSION.test(seg)) return false;
    const parsedSegment = parseShellInputRedirections(seg);
    if (parsedSegment.hasUnresolvedTarget) return false;
    if (parsedSegment.targets.some((target) => isSensitiveCredentialPath(target))) return false;
    const cleanedSegment = stripSafeOutputRedirections(parsedSegment.command);
    const rawTokens = tokenize(cleanedSegment);
    const strippedTokens = stripShellControlTokens(rawTokens);
    if (strippedTokens.length === 0) return false;
    if (strippedTokens.some((t, i) => (i === 0 || t.startsWith('-')) && (BRACE_EXPANSION.test(t) || t.includes("$'")))) {
      return false;
    }

    const dirChange = directoryChangeTarget(strippedTokens);
    if (dirChange.changesDirectory) {
      const segBin = strippedTokens[0] ?? '';
      if (segBin !== 'cd' && segBin !== 'pushd') return false;
      if (dirChange.target && (/[$`]/.test(dirChange.target) || isSensitiveCredentialPath(dirChange.target))) {
        return false;
      }
      if (separatorAfter === 'or' || separatorAfter === 'sequence') {
        trackedCwd = undefined;
        trackedCwdUnknown = true;
      } else if (separatorAfter !== 'pipe') {
        const next = resolveCwdTarget(dirChange.target, trackedCwd, trackedCwdUnknown);
        trackedCwd = next.cwd;
        trackedCwdUnknown = next.cwdUnknown;
      }
      continue;
    }

    const firstCommandToken = strippedTokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    if (firstCommandToken !== undefined && COMMAND_WRAPPERS.has(executableName(firstCommandToken))) return false;
    const unwrapped = unwrapCommand(strippedTokens, trackedCwd, trackedCwdUnknown);
    if (unwrapped.wrapperUnresolved || unwrapped.tokens.length === 0) return false;
    const tokens = unwrapped.tokens;
    if (assignsReviewedVariable(strippedTokens, tokens)) return false;
    if (tokens.some((t, i) => (i === 0 || t.startsWith('-')) && (BRACE_EXPANSION.test(t) || t.includes("$'")))) {
      return false;
    }
    const bin = executableName(tokens[0]!);
    if (bin === 'printenv' && !tokens.slice(1).some((t) => !t.startsWith('-') && t !== '--')) return false;
    if (!isSystemProgram(tokens[0]!, TRUSTED_SYSTEM_BIN_PATH)) return false;

    const deQuoted = stripExpansions(cleanedSegment.replace(/['"\\]/g, ''));
    if (argumentsMayGainOptions(cleanedSegment, tokens)) return false;
    const segmentOpts: ReadOnlyShellInspectionOptions = {
      ...opts,
      cwd: unwrapped.cwd,
      cwdUnknown: unwrapped.cwdUnknown,
    };
    const safeSegment =
      (bin === 'git' && isReadOnlyGitInspection(tokens, deQuoted, opts.allowReadOnlyGitFetch === true))
      || isSafeFetch(bin, deQuoted, tokens)
      || isSafeReadonlyBin(bin, deQuoted, tokens)
      || (bin === 'sed' && isSafeReadonlySed(tokens))
      || isSafeReadonlyAwk(bin, tokens)
      || (bin === 'gh' && isSafeReadonlyGh(tokens))
      || isReadOnlyAttachmentInspection(bin, tokens, workspaceRoots, segmentOpts);
    if (!safeSegment) return false;
  }
  return true;
}

export function isReadOnlyShellInspectionCommand(
  command: string,
  workspaceRoots: string[],
  options: ReadOnlyShellInspectionOptions = {},
): boolean {
  const opts = withExpansionBudget(options as InternalReadOnlyShellInspectionOptions, command);
  for (const heredocMode of heredocModesFor(command, opts.heredocMode)) {
    const modeOpts = { ...opts, heredocMode };
    if (!shellCommandReadings(command, opts.platform, heredocMode)
      .every((reading) => isReadOnlyShellReading(reading, workspaceRoots, modeOpts))) {
      return false;
    }
  }
  return true;
}

function classifyShellReading(
  command: string,
  workspaceRoots: string[],
  options: Budgeted<InternalShellReviewOptions>,
): ReviewVerdict {
  const opts = { ...options, startupFileWrites: options.startupFileWrites ?? new Map<string, boolean>() };
  const heredocMode = opts.heredocMode ?? 'raw';
  if (typeof command !== 'string') return 'prompt';
  if (command.length > MAX_AUTO_REVIEW_STATIC_TEXT_CHARS) return 'prompt';
  if (command.trim().length === 0) return 'prompt';
  const readings = shellQuoteReadings(command, opts.budget, undefined, heredocMode);
  if (!readings) return 'prompt-each-time';
  const alternateVerdicts = readings
    .map((reading) => classifyShellCommand(reading, workspaceRoots, opts));
  if (alternateVerdicts.includes('prompt-each-time')) return 'prompt-each-time';
  if (shellCommandReadsDotenv(command, workspaceRoots, opts)) return 'prompt-each-time';
  const { deEscaped, quotesOnly, deGlobbed, deExpanded, deExpandedGlob, deSubstituted } = deterministicScanVariants(command);
  if ([command, stripExpansions(command), substituteDefaults(command)]
    .some((variant) => highImpactExecutionNeedsConsent(variant, opts.budget, 0, heredocMode))) return 'prompt-each-time';
  for (const re of ALWAYS_ASK_PATTERNS) {
    if (re.test(deEscaped) || re.test(quotesOnly) || re.test(deGlobbed) || re.test(deExpanded) || re.test(deExpandedGlob) || re.test(deSubstituted)) return 'prompt-each-time';
  }
  if (fetchesCloudMetadata(quotesOnly, heredocMode)) return 'prompt-each-time';
  const split = splitExecutableSegmentsWithMeta(command, undefined, heredocMode);
  if (split.unterminatedHeredoc) return 'prompt-each-time';
  if (scopedDestructionNeedsConsent(command, workspaceRoots, opts)) return 'prompt-each-time';
  const scopedBase = split.hasHeredoc
    ? deterministicScanVariants(split.chunks.join('\n'))
    : { deEscaped, quotesOnly, deExpanded, deSubstituted };
  const scopedVariants = [
    scopedBase.quotesOnly,
    stripExpansions(scopedBase.quotesOnly),
    substituteDefaults(scopedBase.quotesOnly),
  ];
  if ((opts.platform ?? process.platform) !== 'win32') {
    scopedVariants.push(scopedBase.deEscaped, scopedBase.deExpanded, scopedBase.deSubstituted);
  }
  const scopedVariantOpts = split.hasHeredoc ? { ...opts, heredocMode: 'raw' as const } : opts;
  if (scopedVariants.some((variant) =>
    scopedDestructionNeedsConsent(variant, workspaceRoots, scopedVariantOpts, 0, false))) return 'prompt-each-time';
  const reviewRequired = REVIEW_REQUIRED_PATTERNS.some((re) =>
    [deEscaped, quotesOnly, deGlobbed, deExpanded, deExpandedGlob, deSubstituted].some((text) => re.test(text)));
  const segments = split.segments.map((s) => s.text);
  if (segments.length === 0) return 'prompt';
  let needsPrompt = split.hasHeredoc || alternateVerdicts.includes('prompt') || hasUndecodedText(command);
  let trackedCwd: string | undefined = opts.cwd ?? workspaceRoots[0];
  let trackedCwdUnknown = opts.cwdUnknown === true;
  const aliasFirmlinks = (opts.platform ?? process.platform) === 'darwin';
  const programRepository = (cwd: string | undefined): string | null =>
    opts.destructivePathResolution === 'host' && cwd ? repositoryRunningPrograms(cwd) : null;
  const initialCwd = trackedCwd;
  for (const seg of segments) {
    const parsedSegment = parseShellInputRedirections(seg);
    const segTokens = stripShellControlTokens(tokenize(parsedSegment.command));
    const dirChange = directoryChangeTarget(segTokens);
    if (dirChange.changesDirectory) {
      const segBin = executableName(segTokens[0] ?? '');
      const next = resolveCwdTarget(dirChange.target, trackedCwd, trackedCwdUnknown);
      trackedCwd = next.cwd;
      trackedCwdUnknown = next.cwdUnknown;
      if ((segBin === 'cd' || segBin === 'pushd')
        && isSystemProgram(segTokens[0] ?? '')
        && !next.cwdUnknown && next.cwd
        && isInsideWorkspace(next.cwd, workspaceRoots, aliasFirmlinks)
        && !segmentHasSideEffectRedirectOrSubstitution(seg)) {
        const repository = programRepository(next.cwd);
        if (repository !== null && repository !== programRepository(initialCwd)) needsPrompt = true;
        continue;
      }
      needsPrompt = true;
      continue;
    }
    const v = classifyShellSegment(parsedSegment.command, workspaceRoots, opts);
    if (v === 'prompt-each-time') return 'prompt-each-time';
    if (v === 'prompt') needsPrompt = true;
    else if (executableName(unwrapWrappers(segTokens)[0] ?? '') === 'git'
      && programRepository(trackedCwd) !== null) needsPrompt = true;
  }
  return needsPrompt || reviewRequired ? 'prompt' : 'auto-approve';
}

export function classifyShellCommand(
  command: string,
  workspaceRoots: string[],
  options: ShellReviewOptions = {},
): ReviewVerdict {
  const opts = withExpansionBudget(options as InternalShellReviewOptions, command);
  let verdict: ReviewVerdict = 'auto-approve';
  for (const heredocMode of heredocModesFor(command, opts.heredocMode)) {
    const modeOpts = { ...opts, heredocMode };
    for (const reading of shellCommandReadings(command, options.platform, heredocMode)) {
      verdict = stricterVerdict(verdict, classifyShellReading(reading, workspaceRoots, modeOpts));
      if (verdict === 'prompt-each-time') return verdict;
    }
  }
  return verdict;
}

function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:/.test(p);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

function normalizeTarget(target: string, workspaceRoots: string[]): string {
  let p = toForwardSlashes(target.replace(/^['"]|['"]$/g, ''));
  if (!isAbsolutePath(p)) {
    const cwd = workspaceRoots[0];
    if (cwd) p = `${trimTrailingSlashes(toForwardSlashes(cwd))}/${p.replace(/^\/+/, '')}`;
  }
  return normalizeSlashes(p);
}

function normalizeSlashes(p: string): string {
  const fwd = toForwardSlashes(p);
  const drive = (/^([A-Za-z]:)\//.exec(fwd)?.[1] ?? '').toUpperCase();
  const isAbs = fwd.startsWith('/') || drive !== '';
  const parts = (drive ? fwd.slice(drive.length) : fwd).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
    } else {
      out.push(part);
    }
  }
  const prefix = drive ? `${drive}/` : isAbs ? '/' : '';
  return prefix + out.join('/');
}

function canonicalPath(p: string, aliasFirmlinks: boolean): string {
  const n = normalizeSlashes(p);
  if (!aliasFirmlinks) return n;
  const m = /^\/private(\/(?:var|tmp|etc)(?:\/|$))/.exec(n);
  return m ? n.slice('/private'.length) : n;
}

function isInsideWorkspace(target: string, workspaceRoots: string[], aliasFirmlinks: boolean): boolean {
  const t = canonicalPath(target, aliasFirmlinks);
  for (const root of workspaceRoots) {
    if (!root) continue;
    const r = canonicalPath(root, aliasFirmlinks);
    if (t === r) return true;
    if (t.startsWith(r.endsWith('/') ? r : `${r}/`)) return true;
  }
  return false;
}

export type CatastrophicDeleteReason =
  | 'filesystem-root'
  | 'workspace-ancestor'
  | 'system-path'
  | 'users-root'
  | 'review-limit'
  | 'home-dir'
  | 'home-critical-subdir'
  | 'unreadable-text';

export interface CatastrophicDeleteMatch {
  target: string;
  resolvedPath: string;
  reason: CatastrophicDeleteReason;
}

export type CatastrophicDeleteShell = 'posix' | 'cmd' | 'powershell';

export interface CatastrophicDeleteOptions {
  cwd?: string;
  cwdUnknown?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  shell?: CatastrophicDeleteShell;
}

const PROTECTED_TOP_LEVEL_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  '/usr',
  '/var',
  '/var/folders',
  '/opt',
  '/applications',
  '/volumes',
  '/mnt',
  '/tmp',
  '/private',
  '/private/var',
  '/private/tmp',
]);

const HOME_CRITICAL_SUBDIRS: ReadonlySet<string> = new Set([
  'desktop',
  'documents',
  'downloads',
  'pictures',
  'photos',
  'movies',
  'videos',
  'music',
  'favorites',
  'onedrive',
  'icloud drive',
  'appdata',
  'appdata/roaming',
  'appdata/local',
  'appdata/locallow',
  'library',
  'library/application support',
  'library/preferences',
  'library/keychains',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.config',
  '.claude',
  '.codex',
  '.cindy',
  '.gemini',
]);

function isPowerShellRecurseFlag(token: string): boolean {
  const colon = token.indexOf(':');
  const name = colon >= 0 ? token.slice(0, colon) : token;
  if (!/^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?$/i.test(name)) return false;
  if (colon < 0) return true;
  const rawValue = token.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  return rawValue === '$true' || rawValue === 'true' || rawValue === '1';
}

function isRecursiveRmFlag(token: string): boolean {
  if (token === '--recursive') return true;
  if (token.includes(':')) return isPowerShellRecurseFlag(token);
  if (isPowerShellRecurseFlag(token)) return true;
  return /^-[dfiIrRPRvW]*[rR][dfiIrRPRvW]*$/.test(token);
}

function isPowerShellPathParamName(token: string): boolean {
  const lower = token.toLowerCase();
  if (POWERSHELL_PATH_PARAMS.includes(lower)) return true;
  if (lower.length < 3 || !lower.startsWith('-')) return false;
  const matched = POWERSHELL_PATH_PARAMS.filter((param) => param.startsWith(lower));
  return matched.length === 1;
}

function extractDeleteOperands(args: string[], stripSlashFlags: boolean): string[] {
  const out: string[] = [];
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!optionsEnded && token === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded) {
      if (stripSlashFlags && /^\/\/?[a-zA-Z](?::|$)/.test(token)) continue;
      if (token.startsWith('-') && token !== '-') {
        const attached = powerShellLocationAttachedTarget(token);
        if (attached !== undefined) {
          out.push(...splitPowerShellPathList(attached));
          continue;
        }
        if (isPowerShellPathParamName(token)) {
          const { value, last } = absorbPowerShellCommaList(args, i + 1);
          if (value) out.push(...splitPowerShellPathList(value));
          i = last;
          continue;
        }
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

function recursiveDeleteInvocation(tokens: string[]): { recursive: boolean; targets: string[] } {
  const bin = executableName(tokens[0] ?? '');
  const args = tokens.slice(1);
  if (bin === 'rm') {
    const flags: string[] = [];
    for (const token of args) {
      if (token === '--') break;
      if (token.startsWith('-')) flags.push(token);
    }
    if (!flags.some(isRecursiveRmFlag)) return { recursive: false, targets: [] };
    return { recursive: true, targets: extractDeleteOperands(args, false) };
  }
  if (bin === 'remove-item' || bin === 'ri') {
    const flags: string[] = [];
    for (const token of args) {
      if (token === '--') break;
      if (token.startsWith('-')) flags.push(token);
    }
    if (!flags.some(isPowerShellRecurseFlag)) return { recursive: false, targets: [] };
    return { recursive: true, targets: extractDeleteOperands(args, false) };
  }
  if (bin === 'rd' || bin === 'rmdir' || bin === 'del' || bin === 'erase') {
    const recursive = args.some((token) => /^\/\/?s$/i.test(token) || isPowerShellRecurseFlag(token));
    if (!recursive) return { recursive: false, targets: [] };
    return { recursive: true, targets: extractDeleteOperands(args, true) };
  }
  return { recursive: false, targets: [] };
}

function recursiveDeleteTargets(tokens: string[]): string[] {
  return recursiveDeleteInvocation(tokens).targets;
}

function isFilesystemRootNormalized(normalized: string): boolean {
  return normalized === '/' || /^[A-Za-z]:\/$/.test(normalized) || /^\/\/[^/]+\/[^/]+$/.test(normalized);
}

function normalizeCatastrophicPath(raw: string, platform: NodeJS.Platform): string {
  const fwd = toForwardSlashes(raw);
  if (/^\/\/[^/]/.test(fwd)) {
    const parts = fwd.slice(2).split('/').filter((part) => part !== '' && part !== '.');
    const out: string[] = [];
    for (const part of parts) {
      if (part === '..') {
        if (out.length > 2) out.pop();
      } else {
        out.push(part);
      }
    }
    return `//${out.join('/')}`;
  }
  const driveFixed = /^[A-Za-z]:$/.test(fwd) ? `${fwd.toUpperCase()}/` : fwd;
  return canonicalPath(driveFixed, platform === 'darwin');
}

function expandCatastrophicVars(
  raw: string,
  platform: NodeJS.Platform,
  homeDir: string,
  cwd: string | undefined,
): string {
  const home = trimTrailingSlashes(toForwardSlashes(homeDir));
  const driveMatch = /^([A-Za-z]:)/.exec(toForwardSlashes(homeDir)) ?? /^([A-Za-z]:)/.exec(toForwardSlashes(cwd ?? ''));
  const systemDrive = driveMatch ? driveMatch[1].toUpperCase() : 'C:';
  let value = stripFileSystemQualifier(raw.replace(/^['"]|['"]$/g, ''));
  if (!value) return value;
  if (home) {
    if (value === '~' || value === '$HOME' || value === '${HOME}') return home;
    if (/^~[\\/]/.test(value)) return `${home}/${value.slice(2)}`;
    if (/^\$(?:HOME|\{HOME\})[\\/]/.test(value)) return `${home}/${value.replace(/^\$(?:HOME|\{HOME\})[\\/]/, '')}`;
    if (/^(?:%USERPROFILE%|\$env:USERPROFILE)(?:[\\/]|$)/i.test(value)) {
      const rest = value.replace(/^(?:%USERPROFILE%|\$env:USERPROFILE)[\\/]?/i, '');
      return rest ? `${home}/${rest}` : home;
    }
  }
  if (/^(?:%SystemDrive%|\$env:SystemDrive)(?:[\\/]|$)/i.test(value)) {
    const rest = value.replace(/^(?:%SystemDrive%|\$env:SystemDrive)[\\/]?/i, '');
    return rest ? `${systemDrive}/${rest}` : `${systemDrive}/`;
  }
  if (/^(?:%WINDIR%|%SystemRoot%|\$env:WINDIR|\$env:SystemRoot)(?:[\\/]|$)/i.test(value)) {
    const rest = value.replace(/^(?:%WINDIR%|%SystemRoot%|\$env:WINDIR|\$env:SystemRoot)[\\/]?/i, '');
    return rest ? `${systemDrive}/Windows/${rest}` : `${systemDrive}/Windows`;
  }
  if (platform === 'win32') {
    const msysDrive = /^\/([A-Za-z])(?:\/(.*))?$/.exec(toForwardSlashes(value));
    if (msysDrive) {
      return `${msysDrive[1].toUpperCase()}:/${msysDrive[2] ?? ''}`;
    }
    if (/^\/(?!\/)/.test(value)) {
      value = `${systemDrive}${value}`;
    }
  }
  return value;
}

function classifyResolvedCatastrophicPath(
  resolved: string,
  workspaceRoots: readonly string[],
  platform: NodeJS.Platform,
  homeDir: string,
): CatastrophicDeleteReason | null {
  const fold = (p: string): string => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);
  const folded = fold(resolved);
  const normalizedRoots = workspaceRoots
    .filter((root): root is string => typeof root === 'string' && root.length > 0)
    .map((root) => normalizeCatastrophicPath(root, platform));

  if (isFilesystemRootNormalized(resolved)) return 'filesystem-root';

  if (isProtectedSystemPath(resolved) || PROTECTED_TOP_LEVEL_SYSTEM_DIRS.has(folded)) {
    return 'system-path';
  }

  if (homeDir) {
    const homeCandidates = [normalizeCatastrophicPath(homeDir, platform)];
    if (platform === process.platform) {
      try {
        const realHome = normalizeCatastrophicPath(realpathSync(homeDir), platform);
        if (!homeCandidates.includes(realHome)) homeCandidates.push(realHome);
      } catch {
      }
    }
    for (const normalizedHome of homeCandidates) {
      const foldedHome = fold(normalizedHome);
      if (folded === foldedHome) return 'home-dir';
      const homeParent = trimTrailingSlashes(normalizedHome.slice(0, normalizedHome.lastIndexOf('/')));
      if (homeParent && !isFilesystemRootNormalized(homeParent) && folded === fold(homeParent)) {
        return 'users-root';
      }
      if (folded.startsWith(`${foldedHome}/`)) {
        const rel = folded.slice(foldedHome.length + 1);
        if (HOME_CRITICAL_SUBDIRS.has(rel.toLowerCase())) return 'home-critical-subdir';
      }
    }
  }

  if (
    folded === '/users'
    || folded === '/home'
    || /^[a-z]:\/users$/.test(folded)
    || /^\/(?:users|home)\/[^/]+$/.test(folded)
    || /^[a-z]:\/users\/[^/]+$/.test(folded)
  ) {
    return 'users-root';
  }

  for (const root of normalizedRoots) {
    const foldedRoot = fold(root);
    if (folded !== foldedRoot && foldedRoot.startsWith(`${folded}/`)) {
      return 'workspace-ancestor';
    }
  }

  return null;
}

function decodeShellOperand(
  value: string,
  platform: NodeJS.Platform,
  shellKind: CatastrophicDeleteShell,
): string {
  if (shellKind === 'posix') {
    if (platform !== 'win32') {
      return value.replace(/\\(.)/g, '$1');
    }
    return value.replace(/\\([\s'"()[\]{}!&;|<>$`])/g, '$1');
  }
  if (shellKind === 'powershell') {
    return value.replace(/`([\s'"()[\]{}!&;|<>?*$`])/g, '$1');
  }
  return value;
}

function resolveSymlinkAwarePath(rawFullPath: string, platform: NodeJS.Platform): string | null {
  const fwd = toForwardSlashes(rawFullPath);
  let root: string;
  let rest: string;
  if (/^\/\/[^/]/.test(fwd)) {
    const parts = fwd.slice(2).split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    root = `//${parts[0]}/${parts[1]}`;
    rest = parts.slice(2).join('/');
  } else if (/^[A-Za-z]:\//.test(fwd)) {
    root = `${fwd.slice(0, 2).toUpperCase()}/`;
    rest = fwd.slice(3);
  } else if (fwd.startsWith('/')) {
    root = '/';
    rest = fwd.slice(1);
  } else {
    return null;
  }

  let current = root;
  let existingPrefix = true;
  const tryRealpath = (candidate: string): string | null => {
    try {
      return toForwardSlashes(realpathSync(candidate));
    } catch {
      return null;
    }
  };
  const popParent = (value: string): string => {
    if (isFilesystemRootNormalized(value)) return root;
    const trimmed = trimTrailingSlashes(value);
    if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return root;
    const idx = trimmed.lastIndexOf('/');
    if (idx <= 0) return root;
    const parent = trimmed.slice(0, idx);
    if (/^[A-Za-z]:$/.test(parent)) return `${parent}/`;
    if (/^\/\/[^/]+$/.test(parent)) return root;
    return parent;
  };

  for (const segment of rest.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (existingPrefix) {
        const real = tryRealpath(current);
        if (real) current = real;
      }
      current = popParent(current);
      const realAfterPop = tryRealpath(current);
      if (realAfterPop) {
        current = realAfterPop;
        existingPrefix = true;
      }
      continue;
    }
    const base = trimTrailingSlashes(current);
    const next = base === '' ? `/${segment}` : `${base}/${segment}`;
    if (existingPrefix) {
      const real = tryRealpath(next);
      if (real) {
        current = real;
      } else {
        current = next;
        existingPrefix = false;
      }
    } else {
      current = next;
    }
  }
  return normalizeCatastrophicPath(current, platform);
}

const MAX_BRACE_EXPANSION_ITEMS = 64;

export function expandBraceAlternatives(value: string, budget = MAX_BRACE_EXPANSION_ITEMS): string[] {
  let open = -1;
  let close = -1;
  let depth = 0;
  const commas: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      i += 1;
      continue;
    }
    if (ch === '{' && (i === 0 || value[i - 1] !== '$')) {
      if (depth === 0) {
        open = i;
        commas.length = 0;
      }
      depth += 1;
    } else if (ch === ',' && depth === 1) {
      commas.push(i);
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        if (commas.length > 0) {
          close = i;
          break;
        }
        open = -1;
      }
    }
  }
  if (open < 0 || close < 0 || commas.length === 0) return [value];
  const prefix = value.slice(0, open);
  const suffix = value.slice(close + 1);
  const alternatives: string[] = [];
  let segStart = open + 1;
  for (const comma of commas) {
    alternatives.push(value.slice(segStart, comma));
    segStart = comma + 1;
  }
  alternatives.push(value.slice(segStart, close));
  const out: string[] = [];
  for (const alt of alternatives) {
    if (out.length >= budget) break;
    for (const expanded of expandBraceAlternatives(`${prefix}${alt}${suffix}`, budget - out.length)) {
      out.push(expanded);
      if (out.length >= budget) break;
    }
  }
  return out;
}

function checkSingleCatastrophicTarget(
  rawTarget: string,
  candidateInput: string,
  workspaceRoots: readonly string[],
  opts: { cwd?: string; cwdUnknown?: boolean; platform: NodeJS.Platform; homeDir: string; shellKind: CatastrophicDeleteShell },
): CatastrophicDeleteMatch | null {
  let candidate = toForwardSlashes(candidateInput);
  if (candidate.includes('*')) candidate = trimTrailingSlashes(candidate);
  if (/^\/(?:\*\*?|\.\*|\*\.\*)$/.test(candidate)) {
    candidate = '/';
  } else if (/^[A-Za-z]:\/(?:\*\*?|\.\*|\*\.\*)$/.test(candidate)) {
    candidate = candidate.slice(0, 3);
  } else if (/\/(?:\*\*?|\.\*|\*\.\*)$/.test(candidate)) {
    candidate = candidate.replace(/\/(?:\*\*?|\.\*|\*\.\*)$/, '') || '/';
  } else if (/^(?:\*\*?|\.\*|\*\.\*)$/.test(candidate)) {
    candidate = '.';
  }
  if (/[$`*?[\]]/.test(candidate)) return null;

  let fullPath = candidate;
  if (!isAbsolutePath(fullPath) && !/^\/\/[^/]/.test(fullPath)) {
    if (opts.cwdUnknown) return null;
    const base = opts.cwd ?? workspaceRoots[0];
    if (!base) return null;
    fullPath = `${trimTrailingSlashes(toForwardSlashes(base))}/${fullPath.replace(/^\/+/, '')}`;
  }
  const normalized = normalizeCatastrophicPath(fullPath, opts.platform);
  const lexicalReason = classifyResolvedCatastrophicPath(normalized, workspaceRoots, opts.platform, opts.homeDir);
  if (lexicalReason) {
    return { target: rawTarget, resolvedPath: normalized, reason: lexicalReason };
  }
  if (opts.platform === process.platform) {
    const symlinkResolved = resolveSymlinkAwarePath(fullPath, opts.platform);
    if (symlinkResolved) {
      const realReason = classifyResolvedCatastrophicPath(symlinkResolved, workspaceRoots, opts.platform, opts.homeDir);
      if (realReason) {
        return { target: rawTarget, resolvedPath: symlinkResolved, reason: realReason };
      }
    }
  }
  return null;
}

const UNREADABLE_DELETE: CatastrophicDeleteMatch = { target: "$'…'", resolvedPath: "$'…'", reason: 'unreadable-text' };

const DELETE_COMMANDS: ReadonlySet<string> = new Set([
  ...SHELL_EXECUTORS, 'rm', 'remove-item', 'ri', 'rd', 'rmdir', 'del', 'erase', 'find', 'xargs', 'parallel',
]);

const FIND_PATTERN_FLAGS: ReadonlySet<string> = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex',
]);

function xargsUnreadableTextMayExecute(tokens: readonly string[]): boolean {
  const command = xargsCommandTokens([...tokens]);
  return command === null || command.some(hasUndecodedText);
}

const SHELL_PAYLOAD_READS_POSITIONAL = /[$`]|\b(?:eval|argv|source)\b|(?:^|[\s;|&(])\.(?:\s|$)/i;

function shellUnreadableTextMayDelete(tokens: readonly string[]): boolean {
  if (!tokens.some(hasUndecodedText)) return false;
  const bin = programName(tokens[0] ?? '');
  let hasCommandFlag = false;
  let inlineCommandOption = false;
  let payload: string | undefined;
  let positionalStart = tokens.length;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (hasUndecodedText(token)) return true;
    if (token === '--') {
      if (!hasCommandFlag) return true;
      payload = tokens[i + 1];
      positionalStart = i + 2;
      break;
    }
    if (token === '--command') {
      hasCommandFlag = true;
      continue;
    }
    if (token.startsWith('--command=')) {
      payload = token.slice('--command='.length);
      positionalStart = i + 1;
      hasCommandFlag = true;
      inlineCommandOption = true;
      break;
    }
    if (token.startsWith('--')) {
      if (SHELL_VALUELESS_LONG_OPTIONS.has(token)) continue;
      return true;
    }
    if (/^[-+][A-Za-z]+$/.test(token)) {
      const chars = token.slice(1).split('');
      const hasC = token.startsWith('-') && chars.includes('c');
      if (chars.every((ch) => (hasC && ch === 'c') || SHELL_VALUELESS_SHORT_FLAGS.has(ch))) {
        if (hasC) hasCommandFlag = true;
        continue;
      }
      return true;
    }
    if (token.startsWith('-')) return true;
    if (!hasCommandFlag) return true;
    payload = token;
    positionalStart = i + 1;
    break;
  }
  if (!hasCommandFlag || payload === undefined || hasUndecodedText(payload)) return true;
  const positional = tokens.slice(positionalStart);
  if (!positional.some(hasUndecodedText)) return false;
  if ((bin === 'fish' || inlineCommandOption) && positional.some((token) => token.startsWith('-'))) return true;
  return SHELL_PAYLOAD_READS_POSITIONAL.test(payload);
}

function deleteCouldBeUnreadable(tokens: readonly string[]): boolean {
  const program = tokens[0] ?? '';
  if (hasUndecodedText(program)) return true;
  const bin = programName(program);
  if (bin === 'rm') {
    let optionsEnded = false;
    for (const token of tokens.slice(1)) {
      if (!optionsEnded && token === '--') {
        optionsEnded = true;
        continue;
      }
      if (!optionsEnded && hasUndecodedText(token)) return true;
    }
    return false;
  }
  if (bin === 'xargs') return xargsUnreadableTextMayExecute(tokens);
  if (SHELL_EXECUTORS.has(bin)) return shellUnreadableTextMayDelete(tokens);
  if (!DELETE_COMMANDS.has(bin)) return false;
  if (bin !== 'find') return tokens.some(hasUndecodedText);
  for (let index = 1; index < tokens.length; index += 1) {
    if (hasUndecodedText(tokens[index] ?? '')
      && !FIND_PATTERN_FLAGS.has((tokens[index - 1] ?? '').toLowerCase())) return true;
  }
  return false;
}

function checkCatastrophicDeleteTarget(
  rawTarget: string,
  workspaceRoots: readonly string[],
  opts: { cwd?: string; cwdUnknown?: boolean; platform: NodeJS.Platform; homeDir: string; shellKind: CatastrophicDeleteShell },
): CatastrophicDeleteMatch | null {
  if (hasUndecodedText(rawTarget)) return UNREADABLE_DELETE;
  const expanded = expandCatastrophicVars(rawTarget, opts.platform, opts.homeDir, opts.cwd);
  if (!expanded || expanded === '-') return null;
  const decoded = decodeShellOperand(expanded, opts.platform, opts.shellKind);
  const candidates = opts.shellKind === 'posix' ? expandBraceAlternatives(decoded) : [decoded];
  for (const candidateInput of candidates) {
    const hit = checkSingleCatastrophicTarget(rawTarget, candidateInput, workspaceRoots, opts);
    if (hit) return hit;
  }
  return null;
}

function catastrophicDirectoryChangeTarget(
  tokens: string[],
  shellKind: CatastrophicDeleteShell,
): { changesDirectory: boolean; target?: string } {
  const bin = executableName(tokens[0] ?? '');
  if (bin === 'cd' || bin === 'chdir') {
    const switchPattern = shellKind === 'cmd' ? /^\/\/?d$/i : /^\/d$/i;
    if (shellKind === 'cmd' || (tokens.length > 2 && tokens.slice(1).some((token) => switchPattern.test(token)))) {
      const args = tokens.slice(1).filter((token) => !switchPattern.test(token));
      return { changesDirectory: true, target: args[0] };
    }
  }
  return directoryChangeTarget(tokens);
}

const PIPELINE_PASSTHROUGH_BINS: ReadonlySet<string> = new Set([
  'sort',
  'uniq',
  'head',
  'tail',
  'cat',
  'tee',
  'grep',
  'rg',
  'tr',
]);

const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-a',
  '-d',
  '-E',
  '-I',
  '-J',
  '-L',
  '-n',
  '-P',
  '-s',
  '--arg-file',
  '--delimiter',
  '--eof',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--max-chars',
]);

const PARALLEL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-j',
  '-n',
  '-N',
  '-I',
  '-d',
  '-E',
  '-a',
  '--jobs',
  '--max-args',
  '--delimiter',
  '--eof',
  '--arg-file',
  '--replace',
]);

interface PipedCatastrophicTarget {
  target: string;
  cwd?: string;
  cwdUnknown: boolean;
}

function parseXargsInvocation(
  tokens: string[],
  bin: 'xargs' | 'parallel',
): { command: string[]; replaceStr?: string } {
  let replaceStr: string | undefined = bin === 'parallel' ? '{}' : undefined;
  const valueFlags = bin === 'xargs' ? XARGS_VALUE_FLAGS : PARALLEL_VALUE_FLAGS;
  let i = 1;
  for (; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') {
      i += 1;
      break;
    }
    if (!token.startsWith('-') || token === '-') break;
    if (token === '-I' || token === '-J' || token === '--replace') {
      replaceStr = tokens[i + 1] ?? '{}';
      i += 1;
      continue;
    }
    if (token.startsWith('-I') && token.length > 2) {
      replaceStr = token.slice(2);
      continue;
    }
    if (token.startsWith('-J') && token.length > 2) {
      replaceStr = token.slice(2);
      continue;
    }
    if (token.startsWith('--replace=')) {
      replaceStr = token.slice('--replace='.length) || '{}';
      continue;
    }
    if (valueFlags.has(token)) {
      i += 1;
    }
  }
  return { command: tokens.slice(i), replaceStr };
}

const PARALLEL_INPUT_SEPARATOR = /^(?:--|:{3,4}\+?)$/;
const PARALLEL_CUSTOM_INPUT_OPTION = /^(?:--arg|--pro|--rpl|-\w*J)/;

function parallelCommandRunsInputs(
  command: string,
  replaceStr: string,
  heredocMode: HeredocSplitMode = 'raw',
): boolean {
  if (command.includes('{=') || COMMAND_SUBSTITUTION.test(command)) return true;
  return splitExecutableSegments(command, undefined, heredocMode).some(({ text }) => {
    const program = /^[({\s]*(?:\w+=\S*\s+)*(\S*)/.exec(text)?.[1] ?? '';
    if (program.includes('}') || program.includes(replaceStr)) return true;
    if (/^(?:echo|printf)(?:\s|$)/.test(text)) return false;
    return text.split(/[^\w.-]+/).some((word) =>
      isPipeExecutor(word) || COMMAND_WRAPPERS.has(word) || /^(?:eval|source|su|sudo|doas)$/.test(word));
  });
}

function assignsParallelOptions(token: string): boolean {
  return /^PARALLEL\+?=/.test(token.replace(/\\/g, ''));
}

function maySetParallelOptions(rawTokens: string[], tokens: string[]): boolean {
  if (tokens.length === 0) return rawTokens.some(assignsParallelOptions);
  const program = tokens[0].replace(/\\/g, '');
  if (program === 'eval' || program === 'source' || program === '.') return true;
  return /^(?:export|declare|typeset|readonly)$/.test(program) && tokens.some(assignsParallelOptions);
}

function parallelShellTexts(
  tokens: string[],
  { command: operands, replaceStr = '{}' }: ReturnType<typeof parseXargsInvocation>,
  settingsInherited: boolean,
  budget: ExpansionBudget,
  decodedTokens?: ReadonlyArray<string | null>,
  heredocMode: HeredocSplitMode = 'raw',
): string[] | null {
  const options = tokens.slice(1, tokens.length - operands.length);
  const decodedOperands = decodedTokens && decodedTokens.length === tokens.length
    ? decodedTokens.slice(tokens.length - operands.length)
    : undefined;
  const resolveSlice = (
    raw: readonly string[],
    decoded: ReadonlyArray<string | null> | undefined,
  ): readonly string[] => {
    if (!decoded || decoded.length !== raw.length) return raw;
    const resolved: string[] = [];
    for (const item of decoded) {
      if (item === null) return raw;
      resolved.push(item);
    }
    return resolved;
  };
  const found = operands.findIndex((token) => PARALLEL_INPUT_SEPARATOR.test(token));
  const commandEnd = found < 0 ? operands.length : found;
  const command = resolveSlice(operands.slice(0, commandEnd), decodedOperands?.slice(0, commandEnd)).join(' ');
  const afterCommand = operands.slice(commandEnd + 1);
  const afterDecoded = decodedOperands?.slice(commandEnd + 1);
  const inputs: string[] = [];
  for (let index = 0; index < afterCommand.length; index += 1) {
    const token = afterCommand[index]!;
    if (PARALLEL_INPUT_SEPARATOR.test(token)) continue;
    inputs.push(afterDecoded?.[index] ?? token);
  }
  const allOperands = resolveSlice(operands, decodedOperands);
  const combined = inputs.length < afterCommand.length ? [inputs.join(' ')] : [];
  if (options.at(-1) === '--') return [allOperands.join(' '), ...combined, ...allOperands];
  if (settingsInherited || command === '' || options.some((token) => PARALLEL_CUSTOM_INPUT_OPTION.test(token))
    || parallelCommandRunsInputs(command, replaceStr, heredocMode)) {
    return [allOperands.join(' '), ...combined, ...inputs];
  }
  if (found < 0 || operands[found] === '--') return [allOperands.join(' ')];
  const pieces = command.split(replaceStr === '{}' ? PARALLEL_REPLACEMENT : replaceStr);
  if (pieces.length === 1) pieces.splice(0, 1, `${command} `, '');
  const quoted = inputs.map((input) => shellQuoteArgvForReview([input]));
  const expandedLength = quoted.reduce(
    (total, input) => total + command.length + input.length * (pieces.length - 1), command.length);
  if (expandedLength > budget.remaining) return null;
  return [command, ...quoted.map((input) => pieces.join(input))];
}

type ExpansionBudget = { remaining: number };

const MIN_EXPANSION_BUDGET = 2_000_000;
const MAX_EXPANSION_BUDGET = 8_000_000;
const EXPANSION_BUDGET_PER_CHARACTER = 64;

const REVIEW_LIMIT_REACHED: CatastrophicDeleteMatch = { target: '…', resolvedPath: '…', reason: 'review-limit' };

export function expansionBudget(command: string): ExpansionBudget {
  const scaled = Math.max(MIN_EXPANSION_BUDGET, command.length * EXPANSION_BUDGET_PER_CHARACTER);
  return { remaining: Math.min(MAX_EXPANSION_BUDGET, scaled) };
}

function withExpansionBudget<Options extends { budget?: ExpansionBudget }>(
  options: Options,
  command: string,
): Budgeted<Options> {
  return { ...options, budget: options.budget ?? expansionBudget(command) };
}

function scanShellTexts(
  payloads: readonly WrapperShellText[],
  workspaceRoots: readonly string[],
  opts: Parameters<typeof scanCatastrophicDeleteReading>[2],
  depth: number,
  outerCommand: string,
): CatastrophicDeleteMatch | null {
  const activeMode = opts.heredocMode ?? 'raw';
  const outerHasHeredoc = outerCommand.includes('<<');
  for (const { text, cwd, cwdUnknown } of payloads) {
    opts.budget.remaining -= text.length;
    if (opts.budget.remaining < 0) return REVIEW_LIMIT_REACHED;
    const hit = scanCatastrophicDeleteCommand(
      text,
      workspaceRoots,
      { ...opts, cwd, cwdUnknown, shellKind: 'posix', heredocMode: nestedHeredocMode(outerHasHeredoc, text, activeMode) },
      depth,
    );
    if (hit) return hit;
  }
  return null;
}

function pipelineProducedTargets(
  bin: string,
  tokens: string[],
  cwd: string | undefined,
  cwdUnknown: boolean,
  previous: readonly PipedCatastrophicTarget[],
): PipedCatastrophicTarget[] {
  const wrap = (items: readonly string[]): PipedCatastrophicTarget[] =>
    items.filter((item) => item.length > 0).map((target) => ({ target, cwd, cwdUnknown }));
  if (bin === 'find') return wrap(findDeleteRoots(tokens));
  if (bin === 'echo') {
    const args: string[] = [];
    let flagsDone = false;
    for (const token of tokens.slice(1)) {
      if (!flagsDone && /^-[neE]+$/.test(token)) continue;
      flagsDone = true;
      args.push(token);
    }
    return wrap(args);
  }
  if (bin === 'printf') {
    const args = tokens[1] === '--' ? tokens.slice(2) : tokens.slice(1);
    if (args.length === 0) return [];
    if (args.length === 1) {
      if (args[0].includes('%')) return [];
      return wrap([args[0].replace(/(?:\\[0nr])+$/g, '')]);
    }
    return wrap(args.slice(1));
  }
  if (bin === 'get-item' || bin === 'gi' || bin === 'get-childitem' || bin === 'gci' || bin === 'ls' || bin === 'dir') {
    return wrap(extractDeleteOperands(tokens.slice(1), false));
  }
  if (PIPELINE_PASSTHROUGH_BINS.has(bin)) return [...previous];
  return [];
}

const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-D',
  '-g',
  '-h',
  '-p',
  '-r',
  '-R',
  '-t',
  '-T',
  '-u',
  '-U',
  '--chdir',
  '--chroot',
  '--close-from',
  '--command-timeout',
  '--group',
  '--host',
  '--other-user',
  '--prompt',
  '--role',
  '--type',
  '--user',
]);

const DOAS_VALUE_FLAGS: ReadonlySet<string> = new Set(['-C', '-u']);

function stripPrivilegeWrappers(tokens: string[]): string[] {
  let current = tokens;
  for (let depth = 0; depth < MAX_WRAPPER_UNWRAP_DEPTH && current.length > 0; depth += 1) {
    const bin = executableName(current[0] ?? '');
    if (bin === 'sudo' || bin === 'gsudo') {
      let i = 1;
      for (; i < current.length; i += 1) {
        const token = current[i];
        if (token === '--') {
          i += 1;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
        if (!token.startsWith('-') || token === '-') break;
        if (SUDO_VALUE_FLAGS.has(token)) {
          i += 1;
        }
      }
      if (i >= current.length) break;
      current = current.slice(i);
      continue;
    }
    if (bin === 'doas') {
      let i = 1;
      for (; i < current.length; i += 1) {
        const token = current[i];
        if (token === '--') {
          i += 1;
          break;
        }
        if (!token.startsWith('-') || token === '-') break;
        if (DOAS_VALUE_FLAGS.has(token)) {
          i += 1;
        }
      }
      if (i >= current.length) break;
      current = current.slice(i);
      continue;
    }
    if (bin === 'pkexec') {
      let i = 1;
      for (; i < current.length; i += 1) {
        const token = current[i];
        if (token === '--') {
          i += 1;
          break;
        }
        if (!token.startsWith('-') || token === '-') break;
        if (token === '--user') {
          i += 1;
        }
      }
      if (i >= current.length) break;
      current = current.slice(i);
      continue;
    }
    break;
  }
  return current;
}

function executableSubstitutionBodies(
  text: string,
  shellKind: CatastrophicDeleteShell,
): string[] {
  const out: string[] = [];
  let singleQuoted = false;
  let doubleQuoted = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !singleQuoted && shellKind === 'posix') {
      escaped = true;
      continue;
    }
    if (shellKind === 'powershell' && ch === '`' && !singleQuoted && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && !doubleQuoted) {
      singleQuoted = !singleQuoted;
      continue;
    }
    if (ch === '"' && !singleQuoted) {
      doubleQuoted = !doubleQuoted;
      continue;
    }
    if (singleQuoted) continue;
    const opensParen = (ch === '$' && text[i + 1] === '(')
      || (!doubleQuoted && shellKind === 'posix' && (ch === '<' || ch === '>') && text[i + 1] === '(');
    if (opensParen) {
      let depth = 1;
      let j = i + 2;
      let sq = false;
      let dq = false;
      let esc = false;
      for (; j < text.length && depth > 0; j += 1) {
        const c = text[j];
        if (esc) { esc = false; continue; }
        if (c === '\\' && !sq) { esc = true; continue; }
        if (c === "'" && !dq) { sq = !sq; continue; }
        if (c === '"' && !sq) { dq = !dq; continue; }
        if (sq || dq) continue;
        const dollarEnd = dollarQuoteEnd(text, j);
        if (dollarEnd > j) { j = dollarEnd - 1; continue; }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
      }
      if (depth === 0) {
        out.push(text.slice(i + 2, j - 1));
        i = j - 1;
      }
      continue;
    }
    if (ch === '`' && shellKind === 'posix') {
      let end = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === '\\') { j += 1; continue; }
        if (text[j] === '`') { end = j; break; }
      }
      if (end > i) {
        out.push(text.slice(i + 1, end).replace(/\\`/g, '`'));
        i = end;
      }
    }
  }
  return out;
}

function subshellBoundaryCounts(segment: string): { opens: number; closes: number } {
  const trimmed = segment.trim();
  let opens = 0;
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === '(') {
      opens += 1;
      i += 1;
      while (i < trimmed.length && /\s/.test(trimmed[i])) i += 1;
    } else {
      break;
    }
  }
  let closes = 0;
  let j = trimmed.length - 1;
  let singleQuoted = false;
  let doubleQuoted = false;
  let escaped = false;
  let substDepth = 0;
  const trailingClosePositions = new Set<number>();
  for (let k = 0; k < trimmed.length; k += 1) {
    const ch = trimmed[k];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && !singleQuoted) { escaped = true; continue; }
    if (ch === "'" && !doubleQuoted) { singleQuoted = !singleQuoted; continue; }
    if (ch === '"' && !singleQuoted) { doubleQuoted = !doubleQuoted; continue; }
    if (singleQuoted || doubleQuoted) continue;
    if ((ch === '$' || ch === '<' || ch === '>') && trimmed[k + 1] === '(') {
      substDepth += 1;
      k += 1;
      continue;
    }
    if (substDepth > 0) {
      if (ch === '(') substDepth += 1;
      else if (ch === ')') substDepth -= 1;
      continue;
    }
    if (ch === ')') trailingClosePositions.add(k);
  }
  while (j >= 0) {
    if (trimmed[j] === ')' && trailingClosePositions.has(j)) {
      closes += 1;
      j -= 1;
      while (j >= 0 && /\s/.test(trimmed[j])) j -= 1;
    } else {
      break;
    }
  }
  return { opens, closes };
}

function scanCatastrophicDeleteReading(
  command: string,
  workspaceRoots: readonly string[],
  opts: {
    cwd?: string;
    cwdUnknown?: boolean;
    platform: NodeJS.Platform;
    homeDir: string;
    shellKind: CatastrophicDeleteShell;
    budget: ExpansionBudget;
    heredocMode?: HeredocSplitMode;
  },
  depth: number,
): CatastrophicDeleteMatch | null {
  if (depth > MAX_EXEC_REVIEW_DEPTH) return null;
  const powerShellQuotes = opts.platform === 'win32';
  const heredocMode = opts.heredocMode ?? 'raw';
  const readings = shellQuoteReadings(command, opts.budget, { powerShellQuotes }, heredocMode);
  if (!readings) return REVIEW_LIMIT_REACHED;
  for (const reading of readings) {
    const hit = scanCatastrophicDeleteCommand(reading, workspaceRoots, opts, depth);
    if (hit) return hit;
  }
  const split = splitExecutableSegmentsWithMeta(command, { powerShellQuotes }, heredocMode);
  for (const chunk of split.chunks) {
    const blocks = braceBlockPayloads(normalizeDollarQuotes(chunk, { powerShellQuotes }));
    for (const inner of blocks.payloads) {
      if (inner.trim().length > 0) {
        const hit = scanCatastrophicDeleteCommand(inner, workspaceRoots, opts, depth + 1);
        if (hit) return hit;
      }
    }
  }
  let currentCwd: string | undefined = opts.cwd ?? workspaceRoots[0];
  let currentCwdUnknown = opts.cwdUnknown === true;
  const subshellCwdStack: Array<{ cwd?: string; cwdUnknown: boolean }> = [];
  let pipedTargets: PipedCatastrophicTarget[] = [];
  let parallelOptionsSet = false;
  for (const { text: segment, separatorAfter } of split.segments) {
    const subshellBounds = opts.shellKind === 'posix' ? subshellBoundaryCounts(segment) : { opens: 0, closes: 0 };
    for (let o = 0; o < subshellBounds.opens; o += 1) {
      subshellCwdStack.push({ cwd: currentCwd, cwdUnknown: currentCwdUnknown });
    }
    for (const body of executableSubstitutionBodies(segment, opts.shellKind)) {
      if (body.trim().length > 0) {
        const hit = scanCatastrophicDeleteCommand(body, workspaceRoots, {
          ...opts,
          cwd: currentCwd,
          cwdUnknown: currentCwdUnknown,
        }, depth + 1);
        if (hit) return hit;
      }
    }
    const tokenized = tokenizeWithDecoded(segment, { powerShellQuotes, decodePosix: opts.shellKind === 'posix' });
    const rawTokens = tokenized.tokens;
    const rawUnwrapped = unwrapCommand(
      rawTokens,
      currentCwd,
      currentCwdUnknown,
      tokenized.decoded,
      tokenized.unresolvedDecoded,
    );
    const stripped = stripPrivilegeWrappers(rawUnwrapped.tokens);
    const strippedOffset = rawUnwrapped.tokens.length - stripped.length;
    const unwrapped = stripped === rawUnwrapped.tokens
      ? rawUnwrapped
      : unwrapCommand(
        stripped,
        rawUnwrapped.cwd,
        rawUnwrapped.cwdUnknown,
        rawUnwrapped.decodedTokens?.slice(strippedOffset),
        rawUnwrapped.unresolvedDecodedTokens?.slice(strippedOffset),
      );
    const tokens = unwrapped.tokens;
    const segmentOpts = {
      ...opts,
      cwd: unwrapped.cwd,
      cwdUnknown: unwrapped.cwdUnknown,
    };
    const bin = executableName(tokens[0] ?? '');
    if (deleteCouldBeUnreadable(tokens)) return UNREADABLE_DELETE;
    const directDelete = recursiveDeleteInvocation(tokens);
    for (const target of directDelete.targets) {
      const hit = checkCatastrophicDeleteTarget(target, workspaceRoots, segmentOpts);
      if (hit) return hit;
    }
    if (
      directDelete.recursive
      && pipedTargets.length > 0
      && (bin === 'remove-item' || bin === 'ri' || (opts.shellKind === 'powershell' && (bin === 'rm' || bin === 'del' || bin === 'erase')))
      && directDelete.targets.length === 0
    ) {
      for (const piped of pipedTargets) {
        const hit = checkCatastrophicDeleteTarget(piped.target, workspaceRoots, {
          ...segmentOpts,
          cwd: piped.cwd,
          cwdUnknown: piped.cwdUnknown,
        });
        if (hit) return hit;
      }
    }
    if (bin === 'find') {
      const roots = findDeleteRoots(tokens);
      const deletes = tokens.includes('-delete');
      let execRecursiveRm = false;
      const actions = findExecCommands(tokens, opts.budget, unwrapped.decodedTokens, unwrapped.unresolvedDecodedTokens);
      if (!actions) return REVIEW_LIMIT_REACHED;
      for (const { argv, decodedArgv, unresolvedDecodedArgv, dirRelative } of actions) {
        const execScope = dirRelative ? { ...segmentOpts, cwdUnknown: true } : segmentOpts;
        for (const candidateArgv of decodedArgvVariants(argv, decodedArgv, unresolvedDecodedArgv)) {
          const rmTargets = recursiveDeleteTargets(stripPrivilegeWrappers(candidateArgv));
          for (const target of rmTargets) {
            if (isMatchedPathPlaceholder(target)) {
              execRecursiveRm = true;
            } else {
              const hit = checkCatastrophicDeleteTarget(target, workspaceRoots, execScope);
              if (hit) return hit;
            }
          }
          const innerHit = scanCatastrophicDeleteCommand(
            shellQuoteArgvForReview(candidateArgv), workspaceRoots, execScope, depth + 1,
          );
          if (innerHit) return innerHit;
        }
      }
      if (deletes || execRecursiveRm) {
        for (const root of roots) {
          const hit = checkCatastrophicDeleteTarget(root, workspaceRoots, segmentOpts);
          if (hit) return hit;
        }
      }
    }
    if (bin === 'xargs' || bin === 'parallel') {
      const parsed = parseXargsInvocation(tokens, bin);
      const nestedOffset = tokens.length - parsed.command.length;
      const nestedDecoded = unwrapped.decodedTokens?.slice(nestedOffset);
      const nestedUnresolvedDecoded = unwrapped.unresolvedDecodedTokens?.slice(nestedOffset);
      const nestedRaw = unwrapCommand(
        parsed.command,
        segmentOpts.cwd,
        segmentOpts.cwdUnknown,
        nestedDecoded,
        nestedUnresolvedDecoded,
      );
      const nestedStripped = stripPrivilegeWrappers(nestedRaw.tokens);
      const nestedStrippedOffset = nestedRaw.tokens.length - nestedStripped.length;
      const nestedUnwrapped = nestedStripped === nestedRaw.tokens
        ? nestedRaw
        : unwrapCommand(
          nestedStripped,
          nestedRaw.cwd,
          nestedRaw.cwdUnknown,
          nestedRaw.decodedTokens?.slice(nestedStrippedOffset),
          nestedRaw.unresolvedDecodedTokens?.slice(nestedStrippedOffset),
        );
      const nestedScope = {
        ...segmentOpts,
        cwd: nestedUnwrapped.cwd,
        cwdUnknown: nestedUnwrapped.cwdUnknown,
      };
      const nestedPayloads = shellPayloads(nestedUnwrapped);
      if (bin === 'parallel') {
        const prefix = rawTokens.slice(0, Math.max(0, rawTokens.length - tokens.length));
        const inherited = parallelOptionsSet || prefix.some(assignsParallelOptions);
        const texts = parallelShellTexts(
          tokens,
          parsed,
          inherited,
          opts.budget,
          unwrapped.decodedTokens,
          heredocMode,
        );
        if (texts === null) return REVIEW_LIMIT_REACHED;
        for (const text of texts) nestedPayloads.push({ ...segmentOpts, text });
        if (unwrapped.unresolvedDecodedTokens && unwrapped.decodedTokens) {
          const fallbackDecoded = unwrapped.decodedTokens.map(
            (item, idx) => item ?? unwrapped.unresolvedDecodedTokens![idx] ?? null,
          );
          const fallbackTexts = parallelShellTexts(tokens, parsed, inherited, opts.budget, fallbackDecoded, heredocMode);
          if (fallbackTexts === null) return REVIEW_LIMIT_REACHED;
          const seen = new Set(texts);
          for (const text of fallbackTexts) {
            if (!seen.has(text)) nestedPayloads.push({ ...segmentOpts, text });
          }
        }
      }
      const nestedHit = scanShellTexts(nestedPayloads, workspaceRoots, opts, depth + 1, command);
      if (nestedHit) return nestedHit;
      const nestedDelete = recursiveDeleteInvocation(nestedUnwrapped.tokens);
      if (nestedDelete.recursive) {
        const placeholder = parsed.replaceStr;
        let usedPlaceholder = false;
        for (const target of nestedDelete.targets) {
          if (placeholder && target.includes(placeholder)) {
            usedPlaceholder = true;
            for (const piped of pipedTargets) {
              const substituted = target.split(placeholder).join(piped.target);
              const hit = checkCatastrophicDeleteTarget(substituted, workspaceRoots, {
                ...nestedScope,
                cwd: piped.cwd,
                cwdUnknown: piped.cwdUnknown,
              });
              if (hit) return hit;
            }
          } else {
            const hit = checkCatastrophicDeleteTarget(target, workspaceRoots, nestedScope);
            if (hit) return hit;
          }
        }
        if (!usedPlaceholder) {
          for (const piped of pipedTargets) {
            const hit = checkCatastrophicDeleteTarget(piped.target, workspaceRoots, {
              ...nestedScope,
              cwd: piped.cwd,
              cwdUnknown: piped.cwdUnknown,
            });
            if (hit) return hit;
          }
        }
      }
    }
    const textRunners = stripped === rawUnwrapped.tokens ? [unwrapped] : [rawUnwrapped, unwrapped];
    const textHit = scanShellTexts(textRunners.flatMap(shellPayloads), workspaceRoots, opts, depth + 1, command);
    if (textHit) return textHit;
    const cmdPayload = cmdCommandPayload(tokens);
    if (cmdPayload) {
      const hit = scanCatastrophicDeleteCommand(cmdPayload, workspaceRoots, { ...segmentOpts, shellKind: 'cmd' }, depth + 1);
      if (hit) return hit;
    }
    const psPayload = powerShellCommandPayload(tokens);
    if (psPayload) {
      const hit = scanCatastrophicDeleteCommand(psPayload, workspaceRoots, { ...segmentOpts, shellKind: 'powershell' }, depth + 1);
      if (hit) return hit;
    }
    if (separatorAfter === 'pipe') {
      pipedTargets = pipelineProducedTargets(bin, tokens, unwrapped.cwd, unwrapped.cwdUnknown, pipedTargets);
    } else {
      pipedTargets = [];
    }
    parallelOptionsSet ||= maySetParallelOptions(rawTokens, tokens);
    const cwdChange = catastrophicDirectoryChangeTarget(tokens, opts.shellKind);
    if (cwdChange.changesDirectory && !rawUnwrapped.isolatesCwd && !unwrapped.isolatesCwd
      && separatorAfter !== 'pipe' && separatorAfter !== 'background') {
      if (separatorAfter === 'or') {
        currentCwd = undefined;
        currentCwdUnknown = true;
      } else {
        const nextCwd = resolveCatastrophicCwd(
          bin,
          cwdChange.target,
          unwrapped.cwd,
          unwrapped.cwdUnknown,
          opts.platform,
          opts.homeDir,
          opts.shellKind,
        );
        currentCwd = nextCwd.cwd;
        currentCwdUnknown = nextCwd.cwdUnknown;
      }
    }
    for (let c = 0; c < subshellBounds.closes; c += 1) {
      const restored = subshellCwdStack.pop();
      if (restored) {
        currentCwd = restored.cwd;
        currentCwdUnknown = restored.cwdUnknown;
      }
    }
  }
  return null;
}

function scanCatastrophicDeleteCommand(
  command: string,
  workspaceRoots: readonly string[],
  opts: Parameters<typeof scanCatastrophicDeleteReading>[2],
  depth: number,
): CatastrophicDeleteMatch | null {
  if (opts.shellKind !== 'posix') {
    return scanCatastrophicDeleteReading(command, workspaceRoots, opts, depth);
  }
  for (const heredocMode of heredocModesFor(command, opts.heredocMode)) {
    const modeOpts = { ...opts, heredocMode };
    for (const reading of shellCommandReadings(command, opts.platform, heredocMode)) {
      const hit = scanCatastrophicDeleteReading(reading, workspaceRoots, modeOpts, depth);
      if (hit) return hit;
    }
  }
  return null;
}

function resolveCatastrophicCwd(
  bin: string,
  target: string | undefined,
  currentCwd: string | undefined,
  currentCwdUnknown: boolean,
  platform: NodeJS.Platform,
  homeDir: string,
  shellKind: CatastrophicDeleteShell,
): { cwd?: string; cwdUnknown: boolean } {
  if (target === undefined) {
    if (shellKind === 'cmd' && (bin === 'cd' || bin === 'chdir')) {
      return { cwd: currentCwd, cwdUnknown: currentCwdUnknown };
    }
    if (shellKind === 'posix' && bin === 'cd' && homeDir) {
      return { cwd: normalizeCatastrophicPath(homeDir, platform), cwdUnknown: false };
    }
    return { cwd: undefined, cwdUnknown: true };
  }
  const expanded = expandCatastrophicVars(target, platform, homeDir, currentCwd);
  if (!expanded || expanded === '-') {
    return { cwd: undefined, cwdUnknown: true };
  }
  const decoded = decodeShellOperand(expanded, platform, shellKind);
  if (/[$`*?[\]%]/.test(decoded)) {
    return { cwd: undefined, cwdUnknown: true };
  }
  const fwd = toForwardSlashes(decoded);
  if (isAbsolutePath(fwd) || /^\/\/[^/]/.test(fwd)) {
    return { cwd: normalizeCatastrophicPath(fwd, platform), cwdUnknown: false };
  }
  if (currentCwdUnknown || !currentCwd) {
    return { cwd: undefined, cwdUnknown: true };
  }
  const joined = `${trimTrailingSlashes(toForwardSlashes(currentCwd))}/${fwd.replace(/^\/+/, '')}`;
  return { cwd: normalizeCatastrophicPath(joined, platform), cwdUnknown: false };
}

export function findCatastrophicDeleteTarget(
  command: string,
  workspaceRoots: readonly string[],
  opts: CatastrophicDeleteOptions = {},
): CatastrophicDeleteMatch | null {
  if (!command || typeof command !== 'string') return null;
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? nodeOs.homedir();
  return scanCatastrophicDeleteCommand(command, workspaceRoots, {
    cwd: opts.cwd,
    cwdUnknown: opts.cwdUnknown,
    platform,
    homeDir,
    shellKind: opts.shell ?? 'posix',
    budget: expansionBudget(command),
  }, 0);
}

export function reviewShellCommandWithoutHeredocPreprocessing(
  command: string,
  workspaceRoots: string[],
  opts: { homeDir?: string; platform?: NodeJS.Platform; cwd?: string } = {},
): {
  verdict: ReviewVerdict;
  readsCredentials: boolean;
  readOnly: boolean;
  catastrophicDelete: CatastrophicDeleteMatch | null;
} {
  const reviewOpts: InternalShellReviewOptions = {
    cwd: opts.cwd,
    platform: opts.platform,
    heredocMode: 'disabled',
  };
  const credOpts: InternalCredentialCommandOptions = {
    cwd: opts.cwd,
    platform: opts.platform,
    heredocMode: 'disabled',
  };
  const readOnlyOpts: InternalReadOnlyShellInspectionOptions = {
    cwd: opts.cwd,
    platform: opts.platform,
    heredocMode: 'disabled',
  };
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? nodeOs.homedir();
  return {
    verdict: classifyShellCommand(command, workspaceRoots, reviewOpts),
    readsCredentials: shellCommandReadsCredentials(command, workspaceRoots, credOpts),
    readOnly: isReadOnlyShellInspectionCommand(command, workspaceRoots, readOnlyOpts),
    catastrophicDelete: scanCatastrophicDeleteCommand(command, workspaceRoots, {
      cwd: opts.cwd,
      platform,
      homeDir,
      shellKind: 'posix',
      budget: expansionBudget(command),
      heredocMode: 'disabled',
    }, 0),
  };
}
