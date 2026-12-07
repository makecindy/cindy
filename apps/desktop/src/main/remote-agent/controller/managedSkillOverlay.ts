import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import yaml from 'js-yaml';

import { isShareCredentialPath } from '../credentials';
import { guestInstructionAsset } from '../host/guestIsolation';
import { listManagedSkillFiles } from '../managedSkillDigest';
import { REMOTE_AGENT_SYNC_FILE_BYTES } from '../wire';

export interface ManagedSkillOverlay {
  agentDir: string;
  aliasDirs?: readonly string[];
  rootDir?: string;
  localDir: string;
  projectDir?: string;
  projectRootDir?: string;
  managed?: boolean;
  files?: readonly string[];
  syncedMeta?: { name: string; entryFile: string };
  skipCredentials?: boolean;
}

export interface ShadowedPersonalOverlay {
  agentDir: string;
  redirectProjectDir?: string;
  preserveExistingRedirect?: boolean;
}

export type ManagedSkillOverlayRequest =
  | { method: 'fs/getMetadata' | 'fs/canonicalize'; uri: string; path: string; linkTarget?: string }
  | { method: 'fs/walk'; uri: string; path: string; options: WalkOptions; overlays: ManagedSkillOverlay[] };

export type PathProbeStatus = 'present' | 'absent' | 'unknown';
export type PathProbe = (localPath: string) => PathProbeStatus;
export type ProjectDirProbeResult =
  | { status: 'present'; actualDir: string }
  | { status: 'absent' }
  | { status: 'unknown' };

export function probeLocalPathSync(localPath: string): PathProbeStatus {
  try {
    fs.lstatSync(localPath);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown';
  }
}

export interface ApplyManagedSkillOverlayOptions {
  onPersonalShadowed?(shadowed: ShadowedPersonalOverlay[]): void;
  onPersonalRestored?(agentDirs: string[]): void;
  probePath?: PathProbe;
  readDir?: (dir: string) => string[];
}

export interface ResolvedLiveCodexSkill {
  name: string;
  path: string;
  defaultPrompt?: string;
}

export interface ResolveLiveCodexSkillResult {
  skill: ResolvedLiveCodexSkill | null;
  complete: boolean;
}

export interface ResolveLiveCodexSkillOptions {
  guest?: boolean;
  signal?: AbortSignal;
  authorizeRead?(localPath: string): boolean;
  onPersonalShadowed?(shadowed: ShadowedPersonalOverlay[]): void;
  onPersonalRestored?(agentDirs: string[]): void;
  probePath?: PathProbe;
  readDir?: (dir: string) => string[];
}

interface WalkOptions {
  maxDepth: number;
  maxEntries: number;
  pruneHiddenDirectories: boolean;
}

const NOT_FOUND = -32004;
const MAX_LIVE_SKILL_DEPTH = 6;
const MAX_LIVE_SKILL_DIRS = 256;
const MAX_LIVE_SKILL_STATS = 512;
const MAX_LIVE_SKILL_READS = 128;
const MAX_LIVE_OVERLAY_READS = 128;
const MAX_SKILL_METADATA_BYTES = REMOTE_AGENT_SYNC_FILE_BYTES;
const LIVE_PROJECT_SKILL_ROOTS = ['.agents/skills', '.codex/skills'] as const;

function toUriPath(agentPath: string): string {
  const slashed = agentPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(slashed) ? `/${slashed}` : slashed;
}

function uriPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    const url = new URL(uri);
    if (url.host) return null;
    return decodeURIComponent(url.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function toUri(pathname: string): string {
  const url = new URL('file:///');
  url.pathname = pathname.replace(/%/g, '%25');
  return url.href;
}

function isWindowsUriPath(pathname: string): boolean {
  return /^\/[A-Za-z]:(?:\/|$)/.test(pathname);
}

function normalizeUriPathForCompare(pathname: string): string {
  return isWindowsUriPath(pathname) ? pathname.toLowerCase() : pathname;
}

function sameUriPath(left: string, right: string): boolean {
  return normalizeUriPathForCompare(left) === normalizeUriPathForCompare(right);
}

function isStrictlyInside(target: string, dir: string): boolean {
  return normalizeUriPathForCompare(target).startsWith(`${normalizeUriPathForCompare(dir)}/`);
}

function overlayRootUriPath(overlay: ManagedSkillOverlay): string {
  if (overlay.rootDir) return toUriPath(overlay.rootDir);
  const dir = toUriPath(overlay.agentDir);
  return dir.slice(0, dir.lastIndexOf('/'));
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function collectAllStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllStrings(item, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const entryValue of Object.values(value as Record<string, unknown>)) {
    collectAllStrings(entryValue, out);
  }
}

function findOverlayDirMentionIndex(raw: string, dirUriPath: string): number {
  const caseInsensitive = isWindowsUriPath(dirUriPath);
  if (raw.startsWith('file://')) {
    const parsed = uriPath(raw);
    return parsed !== null && (sameUriPath(parsed, dirUriPath) || isStrictlyInside(parsed, dirUriPath)) ? 0 : -1;
  }
  const needle = dirUriPath.replace(/^\/([A-Za-z]:)/, '$1');
  const normalized = raw.replace(/\\/g, '/');
  const haystack = caseInsensitive ? normalized.toLowerCase() : normalized;
  const target = caseInsensitive ? needle.toLowerCase() : needle;
  let fromIndex = 0;
  for (;;) {
    const index = haystack.indexOf(target, fromIndex);
    if (index < 0) return -1;
    const before = index > 0 ? normalized[index - 1] : undefined;
    const after = normalized[index + target.length];
    const beforeOk = before === undefined || !/[A-Za-z0-9._/-]/.test(before);
    const afterOk = after === undefined || !/[A-Za-z0-9._-]/.test(after);
    if (beforeOk && afterOk) return index;
    fromIndex = index + 1;
  }
}

function stringMentionsOverlayDir(raw: string, dirUriPath: string): boolean {
  return findOverlayDirMentionIndex(raw, dirUriPath) >= 0;
}

const SHELL_WRAPPER_PREFIX = /^(?:\s*(?:sudo\s+|env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*|(?:[^\s"'`]*[\\/])?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-(?:c|command)\s+|(?:[^\s"'`]*[\\/])?cmd(?:\.exe)?\s+\/c\s+|(?:[^\s"'`]*[\\/])?(?:ba|z|da|k)?sh\s+-[A-Za-z]*c\s+))+/i;
const MUTATING_SHELL_VERBS = /^["']?(?:mkdir|md|touch|rm|rmdir|del|erase|mv|move|tee|install|chmod|chown|ln|mklink|new-item|ni|set-content|add-content|ac|out-file|remove-item|ri|rename-item|rni|move-item|mi|clear-content|clc)\b/i;
const COPY_SHELL_VERBS = /^["']?(?:cp|copy|copy-item|cpi|xcopy|robocopy)\b/i;
const PS_NON_DEST_COLON_PARAMS = new Set([
  'path', 'literalpath', 'lp', 'filter', 'include', 'exclude', 'credential',
  'fromsession', 'tosession', 'confirm', 'whatif', 'force', 'recurse',
  'container', 'passthru', 'verbose', 'debug', 'erroraction', 'ea',
  'warningaction', 'wa', 'informationaction', 'ia',
]);

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

function findCopyDestinationArgIndices(verb: string, rawTokens: readonly string[]): Set<number> {
  const isRobocopy = verb === 'robocopy';
  const isXcopy = verb === 'xcopy';
  const namedDestIndices: number[] = [];
  const fallbackIndices: number[] = [];
  const positionalIndices: number[] = [];
  let hasExplicitSource = false;
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = stripWrappingQuotes(rawTokens[index]);
    if (/^--target-directory=.+$/i.test(token)) {
      namedDestIndices.push(index);
      continue;
    }
    if (/^(?:-des[a-z]*|-t|--target-directory)$/i.test(token)) {
      if (index + 1 < rawTokens.length) {
        namedDestIndices.push(index + 1);
        index += 1;
      }
      continue;
    }
    if (/^(?:-path|-literalpath|-lp)$/i.test(token)) {
      hasExplicitSource = true;
      if (index + 1 < rawTokens.length) index += 1;
      continue;
    }
    if (/^(?:-filter|-include|-exclude|-credential|-fromsession|-tosession|-s|--suffix|--backup|-erroraction|-ea|-warningaction|-wa)$/i.test(token)) {
      if (index + 1 < rawTokens.length) index += 1;
      continue;
    }
    const psColon = /^-([A-Za-z][A-Za-z0-9]*):(.*)$/.exec(token);
    if (psColon) {
      const paramName = psColon[1].toLowerCase();
      const attachedVal = psColon[2];
      if (paramName === 'path' || paramName === 'literalpath' || paramName === 'lp') {
        hasExplicitSource = true;
      } else if (/^des[a-z]*$/.test(paramName)) {
        if (attachedVal) namedDestIndices.push(index);
        else if (index + 1 < rawTokens.length) {
          namedDestIndices.push(index + 1);
          index += 1;
        }
      } else if (!PS_NON_DEST_COLON_PARAMS.has(paramName)) {
        if (attachedVal) fallbackIndices.push(index);
        else if (index + 1 < rawTokens.length) {
          fallbackIndices.push(index + 1);
          index += 1;
        }
      }
      continue;
    }
    if (isRobocopy && /^\/[^/]/.test(token)) {
      if (/^\/(?:xd|xf)$/i.test(token) && index + 1 < rawTokens.length) index += 1;
      continue;
    }
    if (token.startsWith('-') || /^\/[A-Za-z?-]{1,2}$/.test(token)) continue;
    positionalIndices.push(index);
  }
  const result = new Set<number>([...namedDestIndices, ...fallbackIndices]);
  if (!namedDestIndices.length) {
    if (isRobocopy || isXcopy) {
      if (positionalIndices.length >= 2) result.add(positionalIndices[1]);
    } else if (hasExplicitSource ? positionalIndices.length >= 1 : positionalIndices.length >= 2) {
      result.add(positionalIndices[positionalIndices.length - 1]);
    }
  }
  return result;
}

interface CommandTokenSpan {
  start: number;
  end: number;
  text: string;
}

function tokenizeCommandSpans(text: string, baseOffset: number): CommandTokenSpan[] {
  const spans: CommandTokenSpan[] = [];
  const pattern = /(?:\\[^\r\n]|`[^\r\n]|[^\s"'\\`]|"(?:\\[\s\S]|`[\s\S]|[^"\\`])*"|'[^']*')+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    spans.push({ start: baseOffset + match.index, end: baseOffset + match.index + match[0].length, text: match[0] });
  }
  return spans;
}

function splitShellCommandSegments(raw: string): Array<{ text: string; isSeparator: boolean }> {
  const result: Array<{ text: string; isSeparator: boolean }> = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  const pushText = (end: number) => {
    if (end > start) result.push({ text: raw.slice(start, end), isSeparator: false });
  };
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if ((ch === '\\' || ch === '`') && index + 1 < raw.length) {
        index += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if ((ch === '\\' || ch === '`') && index + 1 < raw.length) {
      if (raw[index + 1] === '\r' && raw[index + 2] === '\n') index += 2;
      else index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\r' && raw[index + 1] === '\n') {
      pushText(index);
      result.push({ text: '\r\n', isSeparator: true });
      index += 1;
      start = index + 1;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      pushText(index);
      result.push({ text: ch, isSeparator: true });
      start = index + 1;
      continue;
    }
    if ((ch === '&' && raw[index + 1] === '&') || (ch === '|' && raw[index + 1] === '|')) {
      pushText(index);
      result.push({ text: raw.slice(index, index + 2), isSeparator: true });
      index += 1;
      start = index + 1;
      continue;
    }
    if (ch === '|') {
      pushText(index);
      result.push({ text: '|', isSeparator: true });
      start = index + 1;
    }
  }
  pushText(raw.length);
  return result;
}

function findUnquotedRedirectionRange(
  segment: string,
  options: { allowStarPrefix: boolean },
): { opStart: number; opEnd: number } | null {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if ((ch === '\\' || ch === '`') && index + 1 < segment.length) index += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if ((ch === '\\' || ch === '`') && index + 1 < segment.length) {
      if (segment[index + 1] === '\r' && segment[index + 2] === '\n') index += 2;
      else index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '>') {
      const opEnd = segment[index + 1] === '>' ? index + 2 : index + 1;
      if (options.allowStarPrefix) {
        let candidate = index;
        const prev = candidate > 0 ? segment[candidate - 1] : '';
        if (prev === '*' || (prev >= '1' && prev <= '6')) candidate -= 1;
        if (candidate === 0 || /[\s;|&]/.test(segment[candidate - 1])) {
          return { opStart: candidate, opEnd };
        }
        index = opEnd - 1;
        continue;
      }
      let candidate = index;
      const prev = candidate > 0 ? segment[candidate - 1] : '';
      if (prev === '&') {
        candidate -= 1;
      } else {
        while (candidate > 0 && /[0-9]/.test(segment[candidate - 1])) candidate -= 1;
      }
      const opStart = candidate === 0 || /[\s;|&]/.test(segment[candidate - 1]) ? candidate : index;
      return { opStart, opEnd };
    }
  }
  return null;
}

const POWERSHELL_SEGMENT_HINT = /^\s*(?:(?:[^\s"'`]*[\\/])?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b|(?:copy-item|new-item|set-content|add-content|out-file|remove-item|rename-item|move-item|clear-content)\b)/i;

function mapDirectArgValue(part: string, mapPath: (value: string) => string): string {
  const mapped = mapPath(part);
  if (mapped !== part) return mapped;
  const attached = /^(--?[A-Za-z][A-Za-z0-9-]*[=:])(.+)$/.exec(part);
  if (attached) return attached[1] + mapPath(attached[2]);
  return part;
}

function overlayAliasFroms(overlay: ManagedSkillOverlay): string[] {
  return [overlay.agentDir, ...(overlay.aliasDirs ?? [])];
}

function absentOverlaysMentionedIn(
  text: string,
  absentPersonal: readonly ManagedSkillOverlay[],
): ManagedSkillOverlay[] {
  const matched: ManagedSkillOverlay[] = [];
  for (const overlay of absentPersonal) {
    const candidateDirs = overlayAliasFroms(overlay).map(toUriPath);
    if (candidateDirs.some((dir) => findOverlayDirMentionIndex(text, dir) >= 0)) matched.push(overlay);
  }
  return matched;
}

function excludeFromSetForOverlays(overlays: readonly ManagedSkillOverlay[]): Set<string> {
  const out = new Set<string>();
  for (const overlay of overlays) {
    for (const dir of overlayAliasFroms(overlay)) out.add(dir);
  }
  return out;
}

export function mapShellCommandForAbsentPersonalOverlays(
  rawCommand: string,
  absentPersonal: readonly ManagedSkillOverlay[],
  mapRead: (text: string) => string,
  mapWithout: (text: string, excludeFrom: ReadonlySet<string>) => string,
  options?: { isPowerShell?: boolean },
): string {
  if (!absentPersonal.length || !rawCommand) return mapRead(rawCommand);
  const mapSingleCommandPart = (part: string): string => {
    if (!part) return part;
    const prefixMatch = SHELL_WRAPPER_PREFIX.exec(part);
    const bodyStart = prefixMatch ? prefixMatch[0].length : 0;
    const body = part.slice(bodyStart);
    const leadingWs = /^\s*/.exec(body)?.[0].length ?? 0;
    const trimmedStart = bodyStart + leadingWs;
    const trimmed = part.slice(trimmedStart);

    if (MUTATING_SHELL_VERBS.test(trimmed)) {
      const mentioned = absentOverlaysMentionedIn(part, absentPersonal);
      return mentioned.length ? mapWithout(part, excludeFromSetForOverlays(mentioned)) : mapRead(part);
    }

    const copyVerbMatch = COPY_SHELL_VERBS.exec(trimmed);
    if (copyVerbMatch) {
      const verb = copyVerbMatch[0].replace(/^["']/, '').toLowerCase();
      const argsStart = trimmedStart + copyVerbMatch[0].length;
      const argSpans = tokenizeCommandSpans(part.slice(argsStart), argsStart);
      const destIndices = findCopyDestinationArgIndices(verb, argSpans.map((span) => span.text));
      const destOverrides = new Map<number, Set<string>>();
      for (const idx of destIndices) {
        const span = argSpans[idx];
        if (!span) continue;
        const mentioned = absentOverlaysMentionedIn(span.text, absentPersonal);
        if (mentioned.length) destOverrides.set(idx, excludeFromSetForOverlays(mentioned));
      }
      if (!destOverrides.size) return mapRead(part);
      let cursor = 0;
      let out = '';
      for (let idx = 0; idx < argSpans.length; idx += 1) {
        const exclude = destOverrides.get(idx);
        if (!exclude) continue;
        const span = argSpans[idx];
        if (span.start > cursor) out += mapRead(part.slice(cursor, span.start));
        out += mapWithout(part.slice(span.start, span.end), exclude);
        cursor = span.end;
      }
      if (cursor < part.length) out += mapRead(part.slice(cursor));
      return out;
    }

    return mapRead(part);
  };
  const parts = splitShellCommandSegments(rawCommand);
  return parts.map(({ text: part, isSeparator }) => {
    if (isSeparator || !part) return part;
    const allowStarPrefix = options?.isPowerShell === true || POWERSHELL_SEGMENT_HINT.test(part);
    const redir = findUnquotedRedirectionRange(part, { allowStarPrefix });
    if (redir) {
      const left = part.slice(0, redir.opStart);
      const op = part.slice(redir.opStart, redir.opEnd);
      const right = part.slice(redir.opEnd);
      const mappedLeft = mapSingleCommandPart(left);
      const mentionedRight = absentOverlaysMentionedIn(right, absentPersonal);
      const mappedRight = mentionedRight.length
        ? mapWithout(right, excludeFromSetForOverlays(mentionedRight))
        : mapRead(right);
      return mappedLeft + op + mappedRight;
    }
    return mapSingleCommandPart(part);
  }).join('');
}

export function mapArgvForAbsentPersonalOverlays(
  argv: readonly unknown[],
  absentPersonal: readonly ManagedSkillOverlay[],
  mapArg: (value: string) => string,
  mapArgWithout: (value: string, excludeFrom: ReadonlySet<string>) => string,
  mapShellRead: (text: string) => string,
  mapShellWithout: (text: string, excludeFrom: ReadonlySet<string>) => string,
): unknown[] {
  if (!argv.length) return [];
  const first = typeof argv[0] === 'string' ? argv[0] : '';
  const baseVerb = path.basename(first).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  const isPowerShell = baseVerb === 'powershell' || baseVerb === 'pwsh';

  if (MUTATING_SHELL_VERBS.test(baseVerb)) {
    return argv.map((part, index) => {
      if (typeof part !== 'string') return part;
      if (index === 0) return mapArg(part);
      const mentioned = absentPersonal.length ? absentOverlaysMentionedIn(part, absentPersonal) : [];
      return mentioned.length
        ? mapDirectArgValue(part, (value) => mapArgWithout(value, excludeFromSetForOverlays(mentioned)))
        : mapDirectArgValue(part, mapArg);
    });
  }

  if (COPY_SHELL_VERBS.test(baseVerb)) {
    const rawArgs = argv.slice(1).map((item) => (typeof item === 'string' ? item : ''));
    const destIndices = absentPersonal.length ? findCopyDestinationArgIndices(baseVerb, rawArgs) : new Set<number>();
    return argv.map((part, index) => {
      if (typeof part !== 'string') return part;
      if (index === 0) return mapArg(part);
      if (destIndices.has(index - 1)) {
        const mentioned = absentOverlaysMentionedIn(part, absentPersonal);
        if (mentioned.length) {
          return mapDirectArgValue(part, (value) => mapArgWithout(value, excludeFromSetForOverlays(mentioned)));
        }
      }
      return mapDirectArgValue(part, mapArg);
    });
  }

  return argv.map((part, index) => {
    if (typeof part !== 'string') return part;
    if (index === 0) return mapArg(part);
    return absentPersonal.length
      ? mapShellCommandForAbsentPersonalOverlays(part, absentPersonal, mapShellRead, mapShellWithout, { isPowerShell })
      : mapShellRead(part);
  });
}

function probeShadowingProjectDir(
  overlay: ManagedSkillOverlay,
  pathProbe: PathProbe = probeLocalPathSync,
  readDir: (dir: string) => string[] = fs.readdirSync,
): ProjectDirProbeResult {
  if (!overlay.projectDir) return { status: 'absent' };
  const direct = pathProbe(overlay.projectDir);
  if (direct === 'present') return { status: 'present', actualDir: overlay.projectDir };
  if (direct === 'unknown') return { status: 'unknown' };
  if (!isWindowsUriPath(toUriPath(overlay.agentDir)) || !overlay.projectRootDir) return { status: 'absent' };
  const rel = path.relative(overlay.projectRootDir, overlay.projectDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { status: 'absent' };
  let current = overlay.projectRootDir;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    let entries: string[];
    try {
      entries = readDir(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? { status: 'absent' } : { status: 'unknown' };
    }
    const matched = entries.find((name) => name.toLowerCase() === segment.toLowerCase());
    if (!matched) return { status: 'absent' };
    current = path.join(current, matched);
  }
  const finalStatus = pathProbe(current);
  if (finalStatus === 'present') return { status: 'present', actualDir: current };
  return finalStatus === 'unknown' ? { status: 'unknown' } : { status: 'absent' };
}

function buildShadowedEntry(overlay: ManagedSkillOverlay, actualProjectDir: string | null): ShadowedPersonalOverlay {
  return actualProjectDir && overlay.projectDir && actualProjectDir !== overlay.projectDir
    ? { agentDir: overlay.agentDir, redirectProjectDir: actualProjectDir }
    : { agentDir: overlay.agentDir };
}

export function findPersonalOverlayTransitions(
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
  pathProbe: PathProbe = probeLocalPathSync,
  readDir: (dir: string) => string[] = fs.readdirSync,
): { shadowed: ShadowedPersonalOverlay[]; restored: string[] } {
  const personal = overlays.filter((overlay) => overlay.managed === false && overlay.projectDir);
  if (!personal.length) return { shadowed: [], restored: [] };
  const strings: string[] = [];
  collectAllStrings(params, strings);
  if (!strings.length) return { shadowed: [], restored: [] };
  const shadowed: ShadowedPersonalOverlay[] = [];
  const restored: string[] = [];
  for (const overlay of personal) {
    const candidateDirs = [overlay.agentDir, ...(overlay.aliasDirs ?? [])].map(toUriPath);
    const mentioned = strings.some((text) => candidateDirs.some((dir) => stringMentionsOverlayDir(text, dir)));
    if (!mentioned) continue;
    const probe = probeShadowingProjectDir(overlay, pathProbe, readDir);
    if (probe.status === 'present') shadowed.push(buildShadowedEntry(overlay, probe.actualDir));
    else if (probe.status === 'absent') restored.push(overlay.agentDir);
  }
  return { shadowed, restored };
}

export function findShadowedPersonalOverlayDirs(
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
  pathExists: (localPath: string) => boolean,
): ShadowedPersonalOverlay[] {
  return findPersonalOverlayTransitions(params, overlays, (localPath) => pathExists(localPath) ? 'present' : 'absent').shadowed;
}

export function managedSkillOverlayRequest(
  method: unknown,
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
): ManagedSkillOverlayRequest | null {
  if (!overlays.length || (method !== 'fs/getMetadata' && method !== 'fs/canonicalize' && method !== 'fs/walk')) return null;
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  const uri = record.path;
  if (typeof uri !== 'string') return null;
  const target = uriPath(uri);
  if (!target) return null;
  const below = overlays.filter((overlay) => {
    const dir = toUriPath(overlay.agentDir);
    const root = overlayRootUriPath(overlay);
    return sameUriPath(root, target) || (isStrictlyInside(target, root) && isStrictlyInside(dir, target));
  });
  if (!below.length) return null;
  if (method !== 'fs/walk') {
    const suffix = '/.agents/skills';
    const linkTarget = method === 'fs/canonicalize' && record.sandbox == null && target.toLowerCase().endsWith(suffix)
      ? target.slice(0, -suffix.length) + '/.claude/skills'
      : undefined;
    return { method, uri, path: target, linkTarget };
  }
  const options = record.options && typeof record.options === 'object' ? record.options as Record<string, unknown> : {};
  return {
    method,
    uri,
    path: target,
    overlays: below,
    options: {
      maxDepth: nonNegativeInteger(options.maxDepth, Number.MAX_SAFE_INTEGER),
      maxEntries: nonNegativeInteger(options.maxEntries, Number.MAX_SAFE_INTEGER),
      pruneHiddenDirectories: options.pruneHiddenDirectories === true,
    },
  };
}

function walkReaches(relative: string[], options: WalkOptions): boolean {
  if (relative.length - 1 > options.maxDepth) return false;
  return !options.pruneHiddenDirectories || relative.slice(0, -1).every((part) => !part.startsWith('.'));
}

async function resolveOverlayFiles(overlay: ManagedSkillOverlay): Promise<readonly string[] | null> {
  if (overlay.files !== undefined) {
    const hasSkillEntry = overlay.managed === false
      ? overlay.files.some((file) => /(?:^|\/)SKILL\.md$/i.test(file))
      : overlay.files.includes('SKILL.md');
    return hasSkillEntry ? overlay.files : null;
  }
  const rawFiles = await listManagedSkillFiles(overlay.localDir);
  if (!rawFiles) return null;
  const files = overlay.skipCredentials
    ? (await Promise.all(rawFiles.map(async (file) => {
        if (isShareCredentialPath(file.local)) return null;
        try {
          if (isShareCredentialPath(await fsp.realpath(file.local))) return null;
        } catch {
          return null;
        }
        return file;
      }))).filter((file): file is NonNullable<typeof file> => file !== null)
    : rawFiles;
  const hasSkillEntry = overlay.managed === false
    ? files.some((file) => /(?:^|\/)SKILL\.md$/i.test(file.relative))
    : files.some((file) => file.relative === 'SKILL.md');
  if (!hasSkillEntry) return null;
  return files.map((file) => file.relative);
}

async function overlayWalkEntries(
  request: Extract<ManagedSkillOverlayRequest, { method: 'fs/walk' }>,
  overlays: readonly ManagedSkillOverlay[],
  nativeKeys: ReadonlySet<string>,
  remainingBudget: number,
): Promise<{ entries: Array<{ path: string; kind: 'directory' | 'file' }>; truncated: boolean }> {
  const entries: Array<{ path: string; kind: 'directory' | 'file' }> = [];
  const seen = new Set<string>();
  const add = (pathname: string, kind: 'directory' | 'file'): boolean => {
    const key = normalizeUriPathForCompare(pathname);
    if (seen.has(key) || nativeKeys.has(key)) return true;
    const relative = pathname.slice(request.path.length + 1).split('/');
    if (!walkReaches(relative, request.options)) return true;
    if (entries.length >= remainingBudget) return false;
    seen.add(key);
    entries.push({ path: pathname, kind });
    return true;
  };
  for (const overlay of overlays) {
    const files = await resolveOverlayFiles(overlay);
    if (!files) continue;
    const dir = toUriPath(overlay.agentDir);
    const relativeDir = dir.slice(request.path.length + 1);
    const dirSegments = relativeDir ? relativeDir.split('/') : [];
    for (let index = 1; index <= dirSegments.length; index += 1) {
      if (!add(`${request.path}/${dirSegments.slice(0, index).join('/')}`, 'directory')) {
        return { entries, truncated: true };
      }
    }
    for (const file of files) {
      const segments = file.split('/');
      for (let index = 1; index < segments.length; index += 1) {
        if (!add(`${dir}/${segments.slice(0, index).join('/')}`, 'directory')) {
          return { entries, truncated: true };
        }
      }
      if (!add(`${dir}/${file}`, 'file')) {
        return { entries, truncated: true };
      }
    }
  }
  return { entries, truncated: false };
}

export async function applyManagedSkillOverlay(
  request: ManagedSkillOverlayRequest,
  reply: Record<string, unknown>,
  options?: ApplyManagedSkillOverlayOptions,
): Promise<Record<string, unknown>> {
  const error = reply.error && typeof reply.error === 'object' ? reply.error as Record<string, unknown> : null;
  if (error && error.code !== NOT_FOUND) return reply;
  const rest = { ...reply };
  delete rest.error;
  if (request.method !== 'fs/walk') {
    if (!error) {
      const result = reply.result as { path?: unknown } | undefined;
      return request.linkTarget && typeof result?.path === 'string'
        && (() => { const resolved = uriPath(result.path); return resolved !== null && sameUriPath(resolved, request.linkTarget); })()
        ? { ...reply, result: { ...result, path: request.uri } }
        : reply;
    }
    return {
      ...rest,
      result: request.method === 'fs/getMetadata'
        ? { isDirectory: true, isFile: false, isSymlink: false, size: 0, createdAtMs: 0, modifiedAtMs: 0 }
        : { path: request.uri },
    };
  }
  const result = !error && reply.result && typeof reply.result === 'object' ? reply.result as Record<string, unknown> : null;
  if (!error && !result) return reply;
  const entryPath = (entry: unknown): string | null => {
    const value = entry && typeof entry === 'object' ? (entry as { path?: unknown }).path : undefined;
    return typeof value === 'string' ? uriPath(value) : null;
  };
  const managedOverlayDirs = request.overlays
    .filter((overlay) => overlay.managed !== false)
    .map((overlay) => toUriPath(overlay.agentDir));
  const native = (Array.isArray(result?.entries) ? result.entries as unknown[] : []).filter((entry) => {
    const pathname = entryPath(entry);
    return !pathname || !managedOverlayDirs.some((dir) => sameUriPath(pathname, dir) || isStrictlyInside(pathname, dir));
  });
  const nativePathList = native.map(entryPath).filter((pathname): pathname is string => pathname !== null);
  const nativeKeys = new Set(nativePathList.map(normalizeUriPathForCompare));
  const effectiveOverlays: ManagedSkillOverlay[] = [];
  const shadowedPersonal: ShadowedPersonalOverlay[] = [];
  const restoredPersonal: string[] = [];
  for (const overlay of request.overlays) {
    if (overlay.managed !== false) {
      effectiveOverlays.push(overlay);
      continue;
    }
    const dir = toUriPath(overlay.agentDir);
    const inNative = nativePathList.some((pathname) => sameUriPath(pathname, dir) || isStrictlyInside(pathname, dir));
    const probe = probeShadowingProjectDir(overlay, options?.probePath, options?.readDir);
    if (inNative || probe.status === 'present') {
      shadowedPersonal.push(
        probe.status === 'present'
          ? buildShadowedEntry(overlay, probe.actualDir)
          : { agentDir: overlay.agentDir, preserveExistingRedirect: true },
      );
    } else if (probe.status === 'absent') {
      effectiveOverlays.push(overlay);
      restoredPersonal.push(overlay.agentDir);
    }
  }
  if (shadowedPersonal.length) options?.onPersonalShadowed?.(shadowedPersonal);
  if (restoredPersonal.length) options?.onPersonalRestored?.(restoredPersonal);
  if (native.length > request.options.maxEntries) {
    return {
      ...rest,
      result: {
        ...(result ?? {}),
        entries: native.slice(0, request.options.maxEntries),
        errors: Array.isArray(result?.errors) ? result.errors : [],
        truncated: true,
      },
    };
  }
  const overlayResult = await overlayWalkEntries(
    request,
    effectiveOverlays,
    nativeKeys,
    request.options.maxEntries - native.length,
  );
  const added = overlayResult.entries.map((entry) => ({ path: toUri(entry.path), kind: entry.kind }));
  const entries = [...native, ...added];
  const truncated = result?.truncated === true || overlayResult.truncated;
  return { ...rest, result: { ...(result ?? {}), entries, errors: Array.isArray(result?.errors) ? result.errors : [], truncated } };
}

function isTooBroadLiveDir(realDir: string): boolean {
  if (path.dirname(realDir) === realDir) return true;
  const resolvedHome = path.resolve(os.homedir());
  const relative = path.relative(realDir, resolvedHome);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function directSkillEntryName(dir: string): Promise<string | null> {
  for (const name of ['SKILL.md', 'skill.md']) {
    try {
      if ((await fsp.stat(path.join(dir, name))).isFile()) return name;
    } catch {
    }
  }
  return null;
}

function joinAgentPath(base: string, ...segments: string[]): string {
  const trimmed = base.replace(/[\\/]+$/, '');
  const sep = /^[A-Za-z]:|^\\\\/.test(trimmed) && trimmed.includes('\\') ? '\\' : '/';
  return [trimmed, ...segments.flatMap((part) => part.split(/[\\/]+/).filter(Boolean))].join(sep);
}

function parseSkillNameFromMarkdown(text: string, fallbackDirName: string): string {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (match) {
    try {
      const parsed = yaml.load(match[1]);
      if (parsed && typeof parsed === 'object' && typeof (parsed as { name?: unknown }).name === 'string') {
        const trimmed = (parsed as { name: string }).name.trim();
        if (trimmed) return trimmed;
      }
    } catch {
    }
  }
  return fallbackDirName;
}

function parseDefaultPromptFromYaml(rawYaml: string): string | undefined {
  try {
    const parsed = yaml.load(rawYaml);
    const iface = parsed && typeof parsed === 'object' ? (parsed as { interface?: unknown }).interface : undefined;
    if (iface && typeof iface === 'object') {
      const prompt = (iface as { default_prompt?: unknown; defaultPrompt?: unknown }).default_prompt
        ?? (iface as { default_prompt?: unknown; defaultPrompt?: unknown }).defaultPrompt;
      if (typeof prompt === 'string' && prompt.trim()) return prompt.trim();
    }
  } catch {
  }
  return undefined;
}

export function parseSyncedSkillMeta(
  entryFile: string,
  skillMdUtf8: string,
  fallbackDirName: string,
): { name: string; entryFile: string } {
  const name = parseSkillNameFromMarkdown(skillMdUtf8, fallbackDirName);
  return { name, entryFile };
}

async function readAuthorizedSkillFile(
  file: string,
  options: { guest: boolean; authorizeRead?: (localPath: string) => boolean },
): Promise<Buffer | null> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size > MAX_SKILL_METADATA_BYTES) return null;
    const realFile = await fsp.realpath(file);
    if (isTooBroadLiveDir(path.dirname(realFile))) return null;
    if (options.guest && (isShareCredentialPath(file) || isShareCredentialPath(realFile))) return null;
    if (options.authorizeRead && (!options.authorizeRead(file) || !options.authorizeRead(realFile))) return null;
    const data = await fsp.readFile(realFile);
    return data.length <= MAX_SKILL_METADATA_BYTES ? data : null;
  } catch {
    return null;
  }
}

type MatchDirOutcome =
  | { kind: 'matched'; skill: ResolvedLiveCodexSkill }
  | { kind: 'blocked' }
  | { kind: 'miss' };

async function matchLiveSkillDir(
  requestedName: string,
  localDir: string,
  entryName: string,
  agentSkillDir: string,
  options: { guest: boolean; authorizeRead?: (localPath: string) => boolean; signal?: AbortSignal },
): Promise<MatchDirOutcome> {
  if (options.signal?.aborted) return { kind: 'miss' };
  const entryFile = path.join(localDir, entryName);
  const raw = await readAuthorizedSkillFile(entryFile, options);
  if (!raw || options.signal?.aborted) return { kind: 'miss' };
  if (options.guest && guestInstructionAsset({ path: entryName, data: raw.toString('base64') }).length === 0) {
    const blockedName = parseSkillNameFromMarkdown(raw.toString('utf8'), path.basename(localDir));
    return blockedName.toLowerCase() === requestedName.toLowerCase() ? { kind: 'blocked' } : { kind: 'miss' };
  }
  const skillName = parseSkillNameFromMarkdown(raw.toString('utf8'), path.basename(localDir));
  if (skillName.toLowerCase() !== requestedName.toLowerCase()) return { kind: 'miss' };

  const policyFile = path.join(localDir, 'agents', 'openai.yaml');
  let hasPolicy = false;
  try {
    await fsp.lstat(policyFile);
    hasPolicy = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return { kind: 'blocked' };
  }
  let defaultPrompt: string | undefined;
  if (hasPolicy) {
    const policyRaw = await readAuthorizedSkillFile(policyFile, options);
    if (!policyRaw || options.signal?.aborted) return { kind: 'blocked' };
    defaultPrompt = parseDefaultPromptFromYaml(policyRaw.toString('utf8'));
  }
  return {
    kind: 'matched',
    skill: {
      name: skillName,
      path: joinAgentPath(agentSkillDir, entryName),
      ...(defaultPrompt ? { defaultPrompt } : {}),
    },
  };
}

export async function resolveLiveCodexSkill(
  name: string,
  workingDir: string,
  shadowDir: string,
  overlays: readonly ManagedSkillOverlay[],
  options?: ResolveLiveCodexSkillOptions,
): Promise<ResolveLiveCodexSkillResult> {
  const requested = name.trim();
  const signal = options?.signal;
  if (!requested) return { skill: null, complete: true };
  if (signal?.aborted) return { skill: null, complete: false };
  const readOptions = { guest: options?.guest === true, authorizeRead: options?.authorizeRead, signal };
  const managedOverlayDirs = overlays
    .filter((overlay) => overlay.managed !== false)
    .map((overlay) => toUriPath(overlay.agentDir));
  const shadowUriBase = toUriPath(shadowDir);
  const personalOverlayRelMap = overlays
    .filter((overlay) => overlay.managed === false)
    .map((overlay) => {
      const dirUri = toUriPath(overlay.agentDir);
      const relativeDir = dirUri.toLowerCase().startsWith(`${shadowUriBase.toLowerCase()}/`)
        ? dirUri.slice(shadowUriBase.length + 1)
        : '';
      return { overlay, relLower: relativeDir.toLowerCase() };
    });

  const shadowedMap = new Map<string, ShadowedPersonalOverlay>();
  const recordProjectCollision = (relativeDir: string, actualLocalDir: string) => {
    const projLower = relativeDir.toLowerCase();
    for (const item of personalOverlayRelMap) {
      if (!item.relLower) continue;
      if (item.relLower === projLower || projLower.startsWith(`${item.relLower}/`) || item.relLower.startsWith(`${projLower}/`)) {
        if (item.relLower === projLower) {
          shadowedMap.set(item.overlay.agentDir, buildShadowedEntry(item.overlay, actualLocalDir));
        } else {
          const probe = probeShadowingProjectDir(item.overlay, options?.probePath, options?.readDir);
          shadowedMap.set(
            item.overlay.agentDir,
            probe.status === 'present'
              ? buildShadowedEntry(item.overlay, probe.actualDir)
              : { agentDir: item.overlay.agentDir, preserveExistingRedirect: true },
          );
        }
      }
    }
  };
  const flushShadowed = () => {
    if (shadowedMap.size) options?.onPersonalShadowed?.([...shadowedMap.values()]);
  };

  let dirsVisited = 0;
  let statsUsed = 0;
  let projectReadsUsed = 0;
  let projectExhausted = false;

  const scanAndMatchProjectRoot = async (
    rootRelative: string,
    localDir: string,
    within: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<MatchDirOutcome> => {
    if (signal?.aborted) return { kind: 'miss' };
    if (depth > MAX_LIVE_SKILL_DEPTH) return { kind: 'miss' };
    if (dirsVisited >= MAX_LIVE_SKILL_DIRS) {
      projectExhausted = true;
      return { kind: 'miss' };
    }
    dirsVisited += 1;
    let realDir: string;
    try {
      realDir = await fsp.realpath(localDir);
    } catch {
      return { kind: 'miss' };
    }
    if (signal?.aborted || ancestors.has(realDir) || isTooBroadLiveDir(realDir)) return { kind: 'miss' };
    const inside = new Set(ancestors).add(realDir);
    if (within) {
      const entryName = await directSkillEntryName(localDir);
      if (entryName) {
        const relativeDir = `${rootRelative}/${within}`;
        recordProjectCollision(relativeDir, localDir);
        const agentDir = joinAgentPath(shadowDir, relativeDir);
        const uri = toUriPath(agentDir);
        if (!managedOverlayDirs.some((dir) => sameUriPath(uri, dir) || isStrictlyInside(uri, dir))) {
          if (projectReadsUsed >= MAX_LIVE_SKILL_READS) {
            projectExhausted = true;
            return { kind: 'miss' };
          }
          projectReadsUsed += 1;
          return matchLiveSkillDir(requested, localDir, entryName, agentDir, readOptions);
        }
        return { kind: 'miss' };
      }
    }
    let items: fs.Dirent[];
    try {
      items = await fsp.readdir(localDir, { withFileTypes: true });
    } catch {
      return { kind: 'miss' };
    }
    for (const item of items) {
      if (signal?.aborted) return { kind: 'miss' };
      if (dirsVisited >= MAX_LIVE_SKILL_DIRS || statsUsed >= MAX_LIVE_SKILL_STATS) {
        projectExhausted = true;
        return { kind: 'miss' };
      }
      if (item.name === '.git' || item.name === 'node_modules' || item.name.startsWith('.')) continue;
      const childLocal = path.join(localDir, item.name);
      statsUsed += 1;
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(childLocal);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      const outcome = await scanAndMatchProjectRoot(
        rootRelative,
        childLocal,
        within ? `${within}/${item.name}` : item.name,
        depth + 1,
        inside,
      );
      if (outcome.kind !== 'miss') return outcome;
    }
    return { kind: 'miss' };
  };

  for (const rootRelative of LIVE_PROJECT_SKILL_ROOTS) {
    if (signal?.aborted) return { skill: null, complete: false };
    const outcome = await scanAndMatchProjectRoot(
      rootRelative,
      path.join(workingDir, ...rootRelative.split('/')),
      '',
      0,
      new Set(),
    );
    if (outcome.kind === 'matched') {
      flushShadowed();
      return { skill: outcome.skill, complete: !projectExhausted };
    }
    if (outcome.kind === 'blocked') {
      flushShadowed();
      return { skill: null, complete: !projectExhausted };
    }
  }

  const activePersonal: ManagedSkillOverlay[] = [];
  const restoredPersonal: string[] = [];
  for (const item of personalOverlayRelMap) {
    if (signal?.aborted) return { skill: null, complete: false };
    if (shadowedMap.has(item.overlay.agentDir)) continue;
    const probe = probeShadowingProjectDir(item.overlay, options?.probePath, options?.readDir);
    if (probe.status === 'present') {
      shadowedMap.set(item.overlay.agentDir, buildShadowedEntry(item.overlay, probe.actualDir));
    } else if (probe.status === 'absent') {
      activePersonal.push(item.overlay);
      restoredPersonal.push(item.overlay.agentDir);
    }
  }
  flushShadowed();
  if (restoredPersonal.length) options?.onPersonalRestored?.(restoredPersonal);

  let overlayReadsUsed = 0;
  let overlayExhausted = false;
  for (const overlay of activePersonal) {
    if (signal?.aborted) return { skill: null, complete: false };
    if (overlayReadsUsed >= MAX_LIVE_OVERLAY_READS) {
      overlayExhausted = true;
      break;
    }
    const entryFile = overlay.files
      ? overlay.files.find((file) => /^skill\.md$/i.test(file))
      : await directSkillEntryName(overlay.localDir);
    if (!entryFile) continue;
    const entryLocal = path.join(overlay.localDir, entryFile);
    if (!readOptions.guest && readOptions.authorizeRead && !readOptions.authorizeRead(entryLocal)) {
      if (overlay.syncedMeta && overlay.syncedMeta.name.toLowerCase() === requested.toLowerCase()) {
        return {
          skill: {
            name: overlay.syncedMeta.name,
            path: joinAgentPath(overlay.agentDir, overlay.syncedMeta.entryFile),
          },
          complete: !projectExhausted,
        };
      }
      continue;
    }
    overlayReadsUsed += 1;
    const outcome = await matchLiveSkillDir(requested, overlay.localDir, entryFile, overlay.agentDir, readOptions);
    if (outcome.kind === 'matched') return { skill: outcome.skill, complete: !projectExhausted };
    if (outcome.kind === 'blocked') return { skill: null, complete: !projectExhausted };
  }

  for (const overlay of overlays) {
    if (overlay.managed === false) continue;
    if (signal?.aborted) return { skill: null, complete: false };
    if (overlayReadsUsed >= MAX_LIVE_OVERLAY_READS) {
      overlayExhausted = true;
      break;
    }
    overlayReadsUsed += 1;
    const outcome = await matchLiveSkillDir(requested, overlay.localDir, 'SKILL.md', overlay.agentDir, readOptions);
    if (outcome.kind === 'matched') return { skill: outcome.skill, complete: !projectExhausted };
    if (outcome.kind === 'blocked') return { skill: null, complete: !projectExhausted };
  }

  return { skill: null, complete: !signal?.aborted && !projectExhausted && !overlayExhausted };
}
