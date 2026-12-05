/**
 * What a plugin engine is told about Cindy before the first message of a new conversation.
 *
 * Plugin engines get no Cindy system prompt (docs/plans/acp-plugin-bridge.md), so without this
 * they cannot know which plugins and Skills the user installed: the built-in engines learn the
 * plugin roster from their system prompt and the Skills from their native Skill loading. The
 * user chose (2026-11-24) to send these two capability lists, not the Cindy system prompt.
 * On 2026-11-27 the user also approved the shared Orca discovery note for eligible new local
 * ordinary tasks with cindy_orca, in place of (not alongside) role-specific instructions.
 */

/** The Cindy MCP server that carries the installed-plugin gateway (ghost_list / ghost_info / ghost_call). */
export const CINDY_PLUGIN_GATEWAY_MCP_SERVER = 'cindy';
/** The Cindy MCP server that owns timers and recurring schedules outside the active turn. */
export const CINDY_SCHEDULER_MCP_SERVER = 'cindy_scheduler';

const CINDY_SCHEDULER_TURN_GUIDANCE =
  'In Cindy, finish your turn instead of keeping a turn open with a built-in timer or sleep when waiting for replies from other tasks or the user (queued messages cannot be delivered until the turn ends, and callbacks wake this session automatically). Use the `cindy_scheduler` MCP server for delayed or recurring checks.';

/** A Skill the task can use, as the host discovered it for the built-in Pi engine. */
export interface PluginEngineBriefingSkill {
  name: string;
  description?: string;
  /** The Skill's SKILL.md on the computer the agent runs on. */
  path?: string;
  /** Found in the task's project (`repo`) or for every task (`user`); only the `/` menu reads it. */
  scope?: 'user' | 'repo';
  /** True for Cindy-managed and approved plugin Skills so they rank first and are evicted last under budget. */
  managed?: boolean;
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

const HANDOFF_TERMINATORS = [
  "== End of handoff note; the user's new message follows ==",
  "== End of rebuild note; the user's new message follows ==",
  "== End of fork note; the user's new message follows ==",
  '== 交接说明结束,以下是用户的新消息 ==',
  '== 上下文重建说明结束,以下是用户的新消息 ==',
] as const;

/**
 * Safe UTF-8 byte ceiling for the combined text blocks of a single ACP `session/prompt` turn.
 * Antigravity (`agy acp`) hard-truncates `<USER_REQUEST>` at 192,000 UTF-8 bytes, slicing off
 * the tail where the user's actual message sits after briefing + handoff. Keeping text blocks
 * within 176,000 bytes leaves headroom for ACP framing/metadata so user requests survive intact.
 */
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
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 45 /* '-' */ || code === 95 /* '_' */;
}

function isBlockedBeforeSlash(code: number): boolean {
  // Reject URLs, closing XML tags, scoped packages, CLI flags, ratios and file paths.
  return (
    isCommandIdentChar(code) ||
    code === 64 /* '@' */ ||
    code === 46 /* '.' */ ||
    code === 126 /* '~' */ ||
    code === 60 /* '<' */ ||
    code === 61 /* '=' */ ||
    code === 58 /* ':' */ ||
    code === 47 /* '/' */ ||
    code === 92 /* '\\' */
  );
}

function isBlockedAfterCommand(code: number): boolean {
  return (
    isCommandIdentChar(code) ||
    code === 47 /* '/' */ ||
    code === 92 /* '\\' */ ||
    code === 58 /* ':' */
  );
}

function isWordOrDigit(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 95 /* '_' */;
}

/**
 * True when the user's text begins with a standalone `/command` (and not a multi-segment path
 * such as `/tmp/build.log`), so host briefings and wire notes do not displace it from index 0.
 */
export function isLeadingSlashCommand(text: string): boolean {
  return /^\s*\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?(?:\s|$)/.test(text);
}

/** Collects lowercase Skill names and post-`:` short names that an ACP harness may match as `/name`. */
export function collectPluginEngineSkillNames(skills: readonly PluginEngineBriefingSkill[]): string[] {
  const names = new Set<string>();
  for (const skill of skills) {
    const name = oneLine(skill.name).replace(/^\/+/, '').toLowerCase();
    if (!name) continue;
    names.add(name);
    const colon = name.indexOf(':');
    if (colon > 0 && colon < name.length - 1) names.add(name.slice(colon + 1));
  }
  return [...names];
}

/**
 * Strips the leading `/` from standalone `/command` mentions inside host-assembled non-user text.
 *
 * Some ACP harnesses (for example Antigravity `agy acp`) scan the full `session/prompt` text for
 * `/command` tokens and activate slash-command workflows even when the token came from Cindy's
 * capability briefing, handoff replay or wire notes rather than the user's own message.
 */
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
    if (text.charCodeAt(i) !== 47 /* '/' */) continue;
    if (i > 0 && isBlockedBeforeSlash(text.charCodeAt(i - 1))) continue;
    const start = i + 1;
    if (start >= text.length || !isAsciiAlpha(text.charCodeAt(start))) continue;

    let cursor = start + 1;
    while (cursor < text.length && isCommandIdentChar(text.charCodeAt(cursor))) cursor += 1;

    let hasNamespace = false;
    if (
      cursor < text.length &&
      text.charCodeAt(cursor) === 58 /* ':' */ &&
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
      if (next === 46 /* '.' */ && cursor + 1 < text.length && isWordOrDigit(text.charCodeAt(cursor + 1))) {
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

/**
 * Defuses `/command` mentions inside a host handoff/rebuild prefix while leaving the user's
 * trailing message after the handoff terminator untouched.
 */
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

/**
 * Defuses `/command` mentions in host wire notes added around `userMessage` while preserving
 * `userMessage` itself byte-for-byte.
 */
export function defusePluginEngineWireEnvelope(
  outgoing: PluginEngineWireMessage,
  userMessage: PluginEngineWireMessage,
  extraCommands?: Iterable<string>,
): PluginEngineWireMessage {
  if (outgoing === userMessage) return outgoing;
  const defuseBeforeTail = (full: string, tail: string): string => {
    if (!full.endsWith(tail) || full.length === tail.length) return full;
    const prefix = full.slice(0, full.length - tail.length);
    const defused = defusePluginEngineSlashMentions(prefix, extraCommands);
    return defused === prefix ? full : defused + tail;
  };
  if (typeof outgoing === 'string') {
    return typeof userMessage === 'string' ? defuseBeforeTail(outgoing, userMessage) : outgoing;
  }
  const userContent = typeof userMessage === 'string' ? userMessage : userMessage.content;
  if (typeof outgoing.content === 'string') {
    if (typeof userContent !== 'string') return outgoing;
    const next = defuseBeforeTail(outgoing.content, userContent);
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
    if (!userTailPreserved && block.text.endsWith(userContent)) {
      userTailPreserved = true;
      const text = defuseBeforeTail(block.text, userContent);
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

/** The Skill list as one text block; empty when there is no Skill with a readable file. */
export function formatPluginEngineSkillList(skills: readonly PluginEngineBriefingSkill[]): string {
  const skillNames = collectPluginEngineSkillNames(skills);
  const seen = new Set<string>();
  const lines: string[] = [];
  // Keep Cindy-managed and plugin Skills ahead of general scanned folders so they appear first and
  // are never evicted ahead of third-party folders when the list hits item or character caps.
  const ordered = [...skills].sort((a, b) => {
    const priorityDiff = Number(Boolean(b.managed)) - Number(Boolean(a.managed));
    if (priorityDiff !== 0) return priorityDiff;
    return a.name.localeCompare(b.name);
  });
  for (const skill of ordered) {
    const name = oneLine(skill.name);
    const file = skill.path?.trim();
    if (!name || !file || seen.has(file)) continue;
    seen.add(file);
    const rawDescription = skill.description
      ? defusePluginEngineSlashMentions(oneLine(skill.description), skillNames)
      : '';
    const description = rawDescription
      ? defusePluginEngineSlashMentions(rawDescription.slice(0, SKILL_DESCRIPTION_MAX_CHARS), skillNames)
      : '';
    lines.push(`- ${name}${description ? `: ${description}` : ''} (${JSON.stringify(file)})`);
    if (lines.length >= SKILL_LIST_MAX_ITEMS) break;
  }
  const render = (): string => ['<cindy-skills>', SKILL_LIST_INTRO, ...lines, '</cindy-skills>'].join('\n');
  while (lines.length > 0 && render().length > SKILL_LIST_CHAR_BUDGET) lines.pop();
  return lines.length > 0 ? render() : '';
}

export interface PluginEngineCapabilityBriefingInput {
  /** The host's installed-plugin roster, the same text the built-in engines get. */
  pluginRoster: string;
  skills: readonly PluginEngineBriefingSkill[];
}

export interface PluginEngineDirectoryGrantFormatOptions {
  /**
   * True when the session is in full-access (`bypassPermissions`) mode and the
   * runtime permission gate allows writes outside `cwd` and `writableDirs`.
   */
  bypassPermissions?: boolean;
}

/**
 * Formats extra reference and writable directory grants for a plugin engine
 * briefing, matching the built-in Pi directory tags and keeping the host-owned
 * plugin library root out of the general reference list.
 */
export function formatPluginEngineDirectoryGrants(
  readOnlyDirs: readonly string[],
  writableDirs: readonly string[],
  libraryRoot?: string | null,
  options?: PluginEngineDirectoryGrantFormatOptions,
): string {
  const bypassPermissions = options?.bypassPermissions === true;
  const sections: string[] = [];
  const dedupReadOnly = [...new Set(readOnlyDirs.map((dir) => dir.trim()).filter(Boolean))];
  if (dedupReadOnly.length > 0) {
    const userDirs = typeof libraryRoot === 'string'
      ? dedupReadOnly.filter((dir) => dir !== libraryRoot)
      : dedupReadOnly;
    sections.push(
      '<cindy-extra-reference-directories>',
      'This task can read extra references as read-only. If a plugin library root is authorized as a host-owned extraDir, resolve the latest library:assets/<2>/<hash>/blob.<ext> relative key against that root; do not cache roots across directory changes. Do not modify them.',
      ...userDirs.map((dir) => `- ${dir}`),
      '</cindy-extra-reference-directories>',
    );
  }
  const dedupWritable = [...new Set(writableDirs.map((dir) => dir.trim()).filter(Boolean))];
  if (dedupWritable.length > 0) {
    sections.push(
      '<cindy-extra-writable-directories>',
      bypassPermissions
        ? 'The user also listed additional writable locations for this task. Full access is enabled, so writes outside the task working directory are not restricted to this list; do not write the plugin library root.'
        : 'The user explicitly allowed additional writable locations for this task. Stay inside those grants; do not write the plugin library root.',
      ...dedupWritable.map((dir) => `- ${dir}`),
      '</cindy-extra-writable-directories>',
    );
  }
  return sections.join('\n');
}

/**
 * Formats a mid-session directory grant update (including explicit revocations
 * and transitions into/out of full access) prepended to the next prompt after
 * `setExtraDirs`, `setWritableDirs`, or `setPermissionMode`.
 */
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
      'Updated task directory grants (replaces earlier extra reference and extra writable directory grants).',
      bypassPermissions
        ? 'No extra reference directories are currently listed. Full access is enabled, so writes outside the task working directory are allowed.'
        : 'No extra reference directories or extra writable directories are currently authorized; stay within the task working directory.',
      '</cindy-directory-grants-update>',
    ].join('\n');
  }
  const dedupReadOnly = readOnlyDirs.some((dir) => dir.trim().length > 0);
  const dedupWritable = writableDirs.some((dir) => dir.trim().length > 0);
  const notes: string[] = [
    '<cindy-directory-grants-update>',
    'Updated task directory grants (replaces earlier extra reference and extra writable directory grants).',
    ...(dedupReadOnly ? [] : ['No extra reference directories are currently authorized.']),
    ...(bypassPermissions
      ? ['Full access is enabled; writes outside the task working directory are not restricted to extra writable directory grants.']
      : dedupWritable
        ? []
        : ['No extra writable directories are currently authorized; do not write outside the task working directory.']),
    '</cindy-directory-grants-update>',
  ];
  return `${notes.join('\n')}\n${formatted}`;
}

const COMPACTION_BRIEFING_HEADER =
  '[Context restored after compaction: durable Cindy memory index, installed plugin roster, and Skills still apply to this session.]';

/**
 * Wraps the durable capability/memory briefing re-injected after context compaction so the model
 * recognizes it as restored session instructions rather than a repeated user request.
 */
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
    const startOk = idx === 0 || text.charCodeAt(idx - 1) === 10 /* '\n' */;
    const afterIdx = idx + line.length;
    const endOk = afterIdx === text.length || text.charCodeAt(afterIdx) === 10 /* '\n' */;
    if (startOk && endOk) return idx;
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
  if (headerIdx < 0) return null;
  return { headerIdx, terminatorIdx };
}

/**
 * Ensures an ACP `session/prompt` block list stays within `maxUtf8Bytes` by trimming only the
 * middle of a host-injected handoff replay (between the handoff header and terminator). The user's
 * trailing message and any subsequent blocks are preserved byte-for-byte.
 */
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

/**
 * The capability part of the briefing, given the MCP servers the agent actually accepted. The
 * roster only helps through the plugin gateway, so it is left out when the agent did not take
 * that server (no HTTP MCP, or the bridge was unavailable).
 */
export function renderPluginEngineCapabilityBriefing(
  input: PluginEngineCapabilityBriefingInput,
  acceptedMcpServers: readonly string[],
): string {
  const skillNames = collectPluginEngineSkillNames(input.skills);
  return [
    acceptedMcpServers.includes(CINDY_PLUGIN_GATEWAY_MCP_SERVER)
      ? defusePluginEngineSlashMentions(input.pluginRoster.trim(), skillNames)
      : '',
    formatPluginEngineSkillList(input.skills),
    acceptedMcpServers.includes(CINDY_SCHEDULER_MCP_SERVER)
      ? CINDY_SCHEDULER_TURN_GUIDANCE
      : '',
  ].filter(Boolean).join('\n\n');
}
