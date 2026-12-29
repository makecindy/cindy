import path from 'node:path';
import { formatDirectoryGrants, FULL_ACCESS_DISABLED_GUIDANCE } from '../shared/directory-grants.js';

export const CINDY_PLUGIN_GATEWAY_MCP_SERVER = 'cindy';
export const CINDY_SCHEDULER_MCP_SERVER = 'cindy_scheduler';

const CINDY_SCHEDULER_TURN_GUIDANCE =
  'In Cindy, finish your turn instead of keeping a turn open with a built-in timer or sleep when waiting for replies from other tasks or the user (queued messages cannot be delivered until the turn ends, and callbacks wake this session automatically). Before finishing a turn, stop any leftover non-daemon background commands you no longer need so they do not keep the turn open. Use the `cindy_scheduler` MCP server for delayed or recurring checks.';

export interface PluginEngineBriefingSkill {
  name: string;
  aliases?: readonly string[];
  description?: string;
  path?: string;
  scope?: 'user' | 'repo';
  managed?: boolean;
  builtin?: boolean;
}

const SKILL_LIST_MAX_ITEMS = 120;
const SKILL_DESCRIPTION_MAX_CHARS = 600;
const SKILL_LIST_CHAR_BUDGET = 24_000;

const SKILL_LIST_INTRO = [
  'Cindy Skills available in this task. A Skill is a packaged set of instructions the user or Cindy set up for a kind of task.',
  'When a request matches a Skill, read its SKILL.md with your file tools before you start, and follow it.',
  'Read only the Skills that apply. Names prefixed `cindy-plugin-` come from installed Cindy plugins; their tools are reached through the plugin gateway.',
].join(' ');

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const BUILTIN_PLUGIN_ENGINE_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'boost',
  'browser',
  'clear',
  'cmd',
  'compact',
  'goal',
  'grill-me',
  'learn',
  'mr',
  'plan',
  'pr',
  'review',
  'schedule',
  'swarm',
  'teamwork',
]);

const HANDOFF_HEADERS = [
  '[Session handoff · internal context]',
  '[Session context rebuild · internal context]',
  '[Session fork · internal context]',
] as const;

const HANDOFF_HEADER_PREFIXES = [
  '<prior_task_context',
] as const;

const HANDOFF_TERMINATORS = [
  "== End of handoff note; the user's new message follows ==",
  "== End of rebuild note; the user's new message follows ==",
  "== End of fork note; the user's new message follows ==",
  '== 交接说明结束,以下是用户的新消息 ==',
  '== 上下文重建说明结束,以下是用户的新消息 ==',
] as const;

export const ACP_SAFE_PROMPT_TEXT_UTF8_BYTES = 176_000;

const ACP_HANDOFF_TRIM_NOTICE =
  '\n\n[... earlier handoff replay omitted to fit engine prompt limit; use get_chat_history / search_chat_history if needed ...]\n\n';
const ACP_HANDOFF_TRIM_HEAD_MAX_BYTES = 4_000;

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isCommandIdentChar(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 45 || code === 95 ;
}

function isBlockedBeforeSlash(code: number): boolean {
  return (
    isCommandIdentChar(code) ||
    code === 64 ||
    code === 46 ||
    code === 126 ||
    code === 60 ||
    code === 61 ||
    code === 58 ||
    code === 47 ||
    code === 92
  );
}

function isBlockedAfterCommand(code: number): boolean {
  return (
    isCommandIdentChar(code) ||
    code === 47 ||
    code === 92 ||
    code === 58
  );
}

function isWordOrDigit(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 95 ;
}

export function isLeadingSlashCommand(text: string): boolean {
  return /^\s*\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?(?:\s|$)/.test(text);
}

export function collectPluginEngineSkillNames(skills: readonly PluginEngineBriefingSkill[]): string[] {
  const names = new Set<string>();
  for (const skill of skills) {
    for (const raw of [skill.name, ...(skill.aliases ?? [])]) {
      const name = oneLine(raw).replace(/^\/+/, '').toLowerCase();
      if (!name) continue;
      names.add(name);
      const colon = name.indexOf(':');
      if (colon > 0 && colon < name.length - 1) names.add(name.slice(colon + 1));
    }
  }
  return [...names];
}

export function defusePluginEngineSlashMentions(
  text: string,
  extraCommands?: Iterable<string>,
): string {
  if (!text.includes('/')) return text;
  let known = BUILTIN_PLUGIN_ENGINE_SLASH_COMMANDS;
  if (extraCommands) {
    const merged = new Set(BUILTIN_PLUGIN_ENGINE_SLASH_COMMANDS);
    for (const raw of extraCommands) {
      const normalized = raw.trim().replace(/^\/+/, '').toLowerCase();
      if (!normalized) continue;
      merged.add(normalized);
      const colon = normalized.indexOf(':');
      if (colon > 0 && colon < normalized.length - 1) {
        merged.add(normalized.slice(colon + 1));
      }
    }
    known = merged;
  }

  let out = '';
  let lastCopied = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) !== 47 ) continue;
    if (i > 0 && isBlockedBeforeSlash(text.charCodeAt(i - 1))) continue;
    const start = i + 1;
    if (start >= text.length || !isAsciiAlpha(text.charCodeAt(start))) continue;

    let cursor = start + 1;
    while (cursor < text.length && isCommandIdentChar(text.charCodeAt(cursor))) cursor += 1;

    let hasNamespace = false;
    if (
      cursor < text.length &&
      text.charCodeAt(cursor) === 58 &&
      cursor + 1 < text.length &&
      isAsciiAlpha(text.charCodeAt(cursor + 1))
    ) {
      hasNamespace = true;
      cursor += 2;
      while (cursor < text.length && isCommandIdentChar(text.charCodeAt(cursor))) cursor += 1;
    }

    if (cursor < text.length) {
      const next = text.charCodeAt(cursor);
      if (isBlockedAfterCommand(next)) continue;
      if (next === 46 && cursor + 1 < text.length && isWordOrDigit(text.charCodeAt(cursor + 1))) {
        continue;
      }
    }

    const token = text.slice(start, cursor);
    if (!hasNamespace && !known.has(token.toLowerCase())) continue;

    out += text.slice(lastCopied, i) + token;
    lastCopied = cursor;
    i = cursor - 1;
  }

  return lastCopied === 0 ? text : out + text.slice(lastCopied);
}

export function defusePluginEngineHandoffPrefix(
  text: string,
  extraCommands?: Iterable<string>,
): string {
  let bestIdx = -1;
  let bestEnd = -1;
  for (const marker of HANDOFF_TERMINATORS) {
    const idx = text.indexOf(marker);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
      bestIdx = idx;
      bestEnd = idx + marker.length;
    }
  }
  if (bestEnd < 0) return text;
  const prefix = text.slice(0, bestEnd);
  const defused = defusePluginEngineSlashMentions(prefix, extraCommands);
  return defused === prefix ? text : defused + text.slice(bestEnd);
}

export type PluginEngineWireMessage =
  | string
  | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };

export function defusePluginEngineWireEnvelope(
  outgoing: PluginEngineWireMessage,
  userMessage: PluginEngineWireMessage,
  extraCommands?: Iterable<string>,
): PluginEngineWireMessage {
  if (outgoing === userMessage) return outgoing;
  const defuseSurroundingUserText = (full: string, userText: string): string => {
    if (full.length === userText.length) return full;
    if (full.endsWith(userText)) {
      const prefix = full.slice(0, full.length - userText.length);
      const defused = defusePluginEngineSlashMentions(prefix, extraCommands);
      return defused === prefix ? full : defused + userText;
    }
    if (full.startsWith(userText)) {
      const suffix = full.slice(userText.length);
      const defused = defusePluginEngineSlashMentions(suffix, extraCommands);
      return defused === suffix ? full : userText + defused;
    }
    return full;
  };
  if (typeof outgoing === 'string') {
    return typeof userMessage === 'string' ? defuseSurroundingUserText(outgoing, userMessage) : outgoing;
  }
  const userContent = typeof userMessage === 'string' ? userMessage : userMessage.content;
  if (typeof outgoing.content === 'string') {
    if (typeof userContent !== 'string') return outgoing;
    const next = defuseSurroundingUserText(outgoing.content, userContent);
    return next === outgoing.content ? outgoing : { ...outgoing, content: next };
  }
  if (Array.isArray(userContent)) {
    const userBlocks = new Set<unknown>(userContent);
    let changed = false;
    const content = outgoing.content.map((block) => {
      if (userBlocks.has(block) || block.type !== 'text' || typeof block.text !== 'string') return block;
      const text = defusePluginEngineSlashMentions(block.text, extraCommands);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    return changed ? { ...outgoing, content } : outgoing;
  }
  let userTailPreserved = false;
  let changed = false;
  const content = [...outgoing.content];
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const block = content[i]!;
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    if (!userTailPreserved && (block.text.endsWith(userContent) || block.text.startsWith(userContent))) {
      userTailPreserved = true;
      const text = defuseSurroundingUserText(block.text, userContent);
      if (text !== block.text) {
        content[i] = { ...block, text };
        changed = true;
      }
      continue;
    }
    const text = defusePluginEngineSlashMentions(block.text, extraCommands);
    if (text !== block.text) {
      content[i] = { ...block, text };
      changed = true;
    }
  }
  return changed ? { ...outgoing, content } : outgoing;
}

function skillListPriority(skill: PluginEngineBriefingSkill): number {
  if (skill.managed) return 0;
  if (skill.scope === 'repo') return 1;
  return 2;
}

function normalizeBriefingSkillPathKey(rawPath: string): string {
  const trimmed = rawPath.trim();
  const hadBackslash = trimmed.includes('\\');
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  const slashes = trimmed.replace(/\\/g, '/');
  let normalized = path.posix.normalize(isUnc ? slashes.slice(2) : slashes);
  if (isUnc) normalized = `//${normalized.replace(/^\/+/, '')}`;
  while (normalized.length > 1 && normalized.endsWith('/') && !(isUnc && normalized === '//')) {
    normalized = normalized.slice(0, -1);
  }
  if (path.posix.basename(normalized).toLowerCase() === 'skill.md') {
    normalized = path.posix.dirname(normalized);
  }
  if (/^[A-Za-z]:$/.test(normalized)) normalized = `${normalized}/`;
  const isWindowsPath = /^[A-Za-z]:(?:\/|$)/.test(normalized) || (isUnc && hadBackslash);
  return isWindowsPath ? normalized.toLowerCase() : normalized;
}

function formatSkillListTruncationNotice(omittedCount: number): string {
  const noun = omittedCount === 1 ? 'Skill' : 'Skills';
  return `... (${omittedCount} more ${noun} omitted due to list limit; Cindy-managed and current-project Skills are shown first.)`;
}

export interface PluginEngineSkillListRender {
  text: string;
  builtinBytes: number;
}

export function renderPluginEngineSkillList(skills: readonly PluginEngineBriefingSkill[]): PluginEngineSkillListRender {
  const skillNames = collectPluginEngineSkillNames(skills);
  const seen = new Set<string>();
  const lines: Array<{ text: string; builtin: boolean; bytes: number }> = [];
  const ordered = [...skills].sort((a, b) => {
    const priorityDiff = skillListPriority(a) - skillListPriority(b);
    if (priorityDiff !== 0) return priorityDiff;
    return a.name.localeCompare(b.name);
  });
  let totalUnique = 0;
  for (const skill of ordered) {
    const name = oneLine(skill.name);
    const file = skill.path?.trim();
    if (!name || !file) continue;
    const key = normalizeBriefingSkillPathKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    totalUnique += 1;
    if (lines.length >= SKILL_LIST_MAX_ITEMS) continue;
    const rawDescription = skill.description
      ? defusePluginEngineSlashMentions(oneLine(skill.description), skillNames)
      : '';
    const description = rawDescription
      ? defusePluginEngineSlashMentions(rawDescription.slice(0, SKILL_DESCRIPTION_MAX_CHARS), skillNames)
      : '';
    const line = `- ${name}${description ? `: ${description}` : ''} (${JSON.stringify(file)})`;
    lines.push({ text: line, builtin: skill.builtin === true, bytes: Buffer.byteLength(line, 'utf8') + 1 });
  }
  const render = (): string => {
    const omitted = totalUnique - lines.length;
    const body = omitted > 0 ? [...lines.map((line) => line.text), formatSkillListTruncationNotice(omitted)] : lines.map((line) => line.text);
    return ['<cindy-skills>', SKILL_LIST_INTRO, ...body, '</cindy-skills>'].join('\n');
  };
  while (lines.length > 0 && render().length > SKILL_LIST_CHAR_BUDGET) lines.pop();
  return {
    text: lines.length > 0 ? render() : '',
    builtinBytes: lines.reduce((sum, line) => sum + (line.builtin ? line.bytes : 0), 0),
  };
}

export function formatPluginEngineSkillList(skills: readonly PluginEngineBriefingSkill[]): string {
  return renderPluginEngineSkillList(skills).text;
}

export interface PluginEngineCapabilityBriefingInput {
  pluginRoster: string;
  skills: readonly PluginEngineBriefingSkill[];
}

export interface PluginEngineDirectoryGrantFormatOptions {
  bypassPermissions?: boolean;
}

export function formatPluginEngineDirectoryGrants(
  readOnlyDirs: readonly string[],
  writableDirs: readonly string[],
  libraryRoot?: string | null,
  options?: PluginEngineDirectoryGrantFormatOptions,
): string {
  return formatDirectoryGrants(
    readOnlyDirs.map((dir) => dir.trim()),
    writableDirs.map((dir) => dir.trim()),
    libraryRoot,
    options?.bypassPermissions,
  );
}

export function formatPluginEngineDirectoryGrantsUpdate(
  readOnlyDirs: readonly string[],
  writableDirs: readonly string[],
  libraryRoot?: string | null,
  options?: PluginEngineDirectoryGrantFormatOptions,
): string {
  const bypassPermissions = options?.bypassPermissions === true;
  const formatted = formatPluginEngineDirectoryGrants(readOnlyDirs, writableDirs, libraryRoot, options);
  if (!formatted) {
    return [
      '<cindy-directory-grants-update>',
      'Updated task permissions and directory grants replace all earlier declarations.',
      FULL_ACCESS_DISABLED_GUIDANCE,
      'No extra reference directories or extra writable directories are currently authorized; stay within the task working directory.',
      '</cindy-directory-grants-update>',
    ].join('\n');
  }
  const dedupReadOnly = readOnlyDirs.some((dir) => dir.trim().length > 0);
  const dedupWritable = writableDirs.some((dir) => dir.trim().length > 0);
  const notes: string[] = [
    '<cindy-directory-grants-update>',
    'Updated task permissions and directory grants replace all earlier declarations.',
    ...(bypassPermissions ? [] : [FULL_ACCESS_DISABLED_GUIDANCE]),
    ...(dedupReadOnly ? [] : ['No extra reference directories are currently authorized.']),
    ...(bypassPermissions || dedupWritable
      ? []
      : ['No extra writable directories are currently authorized; do not write outside the task working directory.']),
    '</cindy-directory-grants-update>',
  ];
  return `${notes.join('\n')}\n${formatted}`;
}

const COMPACTION_BRIEFING_HEADER =
  '[Context restored after compaction: durable Cindy memory index, installed plugin roster, and Skills still apply to this session.]';

export function formatPluginEngineCompactionBriefing(body: string): string {
  const trimmed = body.trim();
  return trimmed ? `${COMPACTION_BRIEFING_HEADER}\n\n${trimmed}` : '';
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const end = mid > 0 && mid < text.length && isHighSurrogate(text.charCodeAt(mid - 1)) ? mid - 1 : mid;
    if (Buffer.byteLength(text.slice(0, end), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && lo < text.length && isHighSurrogate(text.charCodeAt(lo - 1))) {
    lo -= 1;
  }
  return text.slice(0, lo);
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const start = mid > 0 && mid < text.length && isLowSurrogate(text.charCodeAt(mid)) ? mid + 1 : mid;
    if (Buffer.byteLength(text.slice(start), 'utf8') <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  let start = lo;
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  const nl = text.indexOf('\n', start);
  if (nl >= start && nl - start < 256 && nl + 1 < text.length) {
    start = nl + 1;
  }
  return text.slice(start);
}

function findStandaloneLineIndex(text: string, line: string): number {
  let from = 0;
  while (from <= text.length - line.length) {
    const idx = text.indexOf(line, from);
    if (idx < 0) return -1;
    const startOk = idx === 0 || text.charCodeAt(idx - 1) === 10 ;
    const afterIdx = idx + line.length;
    const endOk = afterIdx === text.length || text.charCodeAt(afterIdx) === 10 ;
    if (startOk && endOk) return idx;
    from = idx + 1;
  }
  return -1;
}

function findStandaloneLinePrefixIndex(text: string, prefix: string): number {
  let from = 0;
  while (from <= text.length - prefix.length) {
    const idx = text.indexOf(prefix, from);
    if (idx < 0) return -1;
    const startOk = idx === 0 || text.charCodeAt(idx - 1) === 10;
    if (startOk) return idx;
    from = idx + 1;
  }
  return -1;
}

function findHandoffBodySpan(text: string): { headerIdx: number; terminatorIdx: number } | null {
  let terminatorIdx = -1;
  for (const marker of HANDOFF_TERMINATORS) {
    const idx = findStandaloneLineIndex(text, marker);
    if (idx >= 0 && (terminatorIdx < 0 || idx < terminatorIdx)) {
      terminatorIdx = idx;
    }
  }
  if (terminatorIdx < 0) return null;
  let headerIdx = -1;
  for (const header of HANDOFF_HEADERS) {
    const idx = findStandaloneLineIndex(text, header);
    if (idx >= 0 && idx < terminatorIdx && (headerIdx < 0 || idx < headerIdx)) {
      headerIdx = idx;
    }
  }
  for (const prefix of HANDOFF_HEADER_PREFIXES) {
    const idx = findStandaloneLinePrefixIndex(text, prefix);
    if (idx >= 0 && idx < terminatorIdx && (headerIdx < 0 || idx < headerIdx)) {
      headerIdx = idx;
    }
  }
  if (headerIdx < 0) return null;
  return { headerIdx, terminatorIdx };
}

export function fitAcpPromptBlocksToUtf8Budget<T extends { type: string; text?: string }>(
  blocks: readonly T[],
  maxUtf8Bytes = ACP_SAFE_PROMPT_TEXT_UTF8_BYTES,
): { blocks: T[]; trimmed: boolean; beforeBytes: number; afterBytes: number } {
  const beforeBytes = blocks.reduce(
    (sum, block) => sum + (block.type === 'text' && typeof block.text === 'string'
      ? Buffer.byteLength(block.text, 'utf8')
      : 0),
    0,
  );
  if (beforeBytes <= maxUtf8Bytes) {
    return { blocks: blocks as T[], trimmed: false, beforeBytes, afterBytes: beforeBytes };
  }
  let targetIndex = -1;
  let targetSpan: { headerIdx: number; terminatorIdx: number } | null = null;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    const span = findHandoffBodySpan(block.text);
    if (span) {
      targetIndex = i;
      targetSpan = span;
      break;
    }
  }
  if (targetIndex < 0 || !targetSpan) {
    return { blocks: blocks as T[], trimmed: false, beforeBytes, afterBytes: beforeBytes };
  }

  const targetBlock = blocks[targetIndex]!;
  const originalText = targetBlock.text!;
  const lead = originalText.slice(0, targetSpan.headerIdx);
  const handoffBody = originalText.slice(targetSpan.headerIdx, targetSpan.terminatorIdx);
  const tail = originalText.slice(targetSpan.terminatorIdx);

  const bodyBytes = Buffer.byteLength(handoffBody, 'utf8');
  const excessBytes = beforeBytes - maxUtf8Bytes;
  const allowedBodyBytes = Math.max(0, bodyBytes - excessBytes);
  const noticeBytes = Buffer.byteLength(ACP_HANDOFF_TRIM_NOTICE, 'utf8');

  let trimmedBody: string;
  if (allowedBodyBytes <= 0) {
    trimmedBody = '';
  } else if (allowedBodyBytes <= noticeBytes + 64) {
    trimmedBody = sliceUtf8Prefix(handoffBody, allowedBodyBytes);
  } else {
    const usable = allowedBodyBytes - noticeBytes;
    const headBudget = Math.min(Math.floor(usable * 0.25), ACP_HANDOFF_TRIM_HEAD_MAX_BYTES);
    const tailBudget = Math.max(0, usable - headBudget);
    trimmedBody =
      sliceUtf8Prefix(handoffBody, headBudget) +
      ACP_HANDOFF_TRIM_NOTICE +
      sliceUtf8Suffix(handoffBody, tailBudget);
  }

  const nextText = `${lead}${trimmedBody}${tail}`;
  const nextBlocks = [...blocks] as T[];
  nextBlocks[targetIndex] = { ...targetBlock, text: nextText };
  const afterBytes = beforeBytes - bodyBytes + Buffer.byteLength(trimmedBody, 'utf8');
  return { blocks: nextBlocks, trimmed: true, beforeBytes, afterBytes };
}

export interface PluginEngineCapabilityBriefingRender {
  text: string;
  ghostRoster: string;
  skills: string;
  builtinDevSkillsBytes: number;
  schedulerHint: string;
}

export function renderPluginEngineCapabilityBriefingWithFootprint(
  input: PluginEngineCapabilityBriefingInput,
  acceptedMcpServers: readonly string[],
): PluginEngineCapabilityBriefingRender {
  const skillNames = collectPluginEngineSkillNames(input.skills);
  const ghostRoster = acceptedMcpServers.includes(CINDY_PLUGIN_GATEWAY_MCP_SERVER)
    ? defusePluginEngineSlashMentions(input.pluginRoster.trim(), skillNames)
    : '';
  const skills = renderPluginEngineSkillList(input.skills);
  const schedulerHint = acceptedMcpServers.includes(CINDY_SCHEDULER_MCP_SERVER)
    ? CINDY_SCHEDULER_TURN_GUIDANCE
    : '';
  return {
    text: [ghostRoster, skills.text, schedulerHint].filter(Boolean).join('\n\n'),
    ghostRoster,
    skills: skills.text,
    builtinDevSkillsBytes: skills.builtinBytes,
    schedulerHint,
  };
}

export function pluginEngineCapabilityBriefingParts(
  input: PluginEngineCapabilityBriefingInput,
  acceptedMcpServers: readonly string[],
): ReadonlyArray<readonly [string, string]> {
  const rendered = renderPluginEngineCapabilityBriefingWithFootprint(input, acceptedMcpServers);
  return [
    ['plugins', rendered.ghostRoster],
    ['skills', rendered.skills],
    ['delivery', rendered.schedulerHint],
  ];
}

export function renderPluginEngineCapabilityBriefing(
  input: PluginEngineCapabilityBriefingInput,
  acceptedMcpServers: readonly string[],
): string {
  return renderPluginEngineCapabilityBriefingWithFootprint(input, acceptedMcpServers).text;
}
