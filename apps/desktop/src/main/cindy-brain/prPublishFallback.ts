/**
 * prPublishFallback.ts — Turn-end fallback for missed `cindy-github` `pr_card(published: true)`.
 *
 * When a long desktop user turn runs `gh pr create` via a shell tool and succeeds
 * (emitting a new GitHub PR URL), but the model finishes the turn without calling
 * `cindy-github`'s `pr_card`, saved post-publication preferences (`auto_follow`)
 * would silently never run.
 *
 * This module observes tool events within a user turn and, on normal completion,
 * invokes `cindy-github` / `pr_card({ repo, pr, published: true })` ONLY for PRs
 * confirmed created by `gh pr create` in that same turn and not already handled by
 * `pr_card`. Ordinary PR links in chat or `gh pr view` / `gh pr list` never trigger it.
 *
 * Pure tracker + dependency-injected orchestrator; desktop wiring lives in
 * `cindy-brain/index.ts`.
 */

import { randomUUID } from 'node:crypto';
import { extractPrRefs, type PrRef } from '../git-context/prRefExtractor.js';
import type { MinimalAgentEvent } from './subscriptionGateway.js';

export const CINDY_GITHUB_GHOST_ID = 'cindy-github';
export const CINDY_GITHUB_PR_CARD_TOOL = 'pr_card';
const CINDY_GITHUB_CALL_TOOL = 'call_tool';
const CINDY_GITHUB_CREATE_PR_OP = 'create_pull_request';

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'powershell',
  'pwsh',
  'cmd',
  'exec',
  'exec_command',
  'shell',
  'run_command',
  'terminal',
]);
const POSIX_SHELL_WRAPPER_RE =
  /^\s*(?:"[^"\n]*\/(?:zsh|bash|sh)"|'[^'\n]*\/(?:zsh|bash|sh)'|(?:\S*\/)?(?:zsh|bash|sh))\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+(['"])([\s\S]*)\1\s*$/;
const POWERSHELL_WRAPPER_RE =
  /^\s*(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[a-zA-Z]+\s+)*(?:-c|-command)\s+(['"])([\s\S]*)\1\s*$/i;
const GH_PR_CREATE_RE =
  /^\s*(?:(?:\(|\$\(\s*)*)(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"'`]+)\s+)*(?:env\s+)?(?:(?:(?:\/|[A-Za-z]:\\)[^\s"']+[\\/])?gh(?:\.exe)?)\s+pr\s+create(?:\s|$)/;
const GH_NON_PUBLISH_FLAG_RE = /(?:^|\s)(?:--help|-h|--dry-run)(?:\s|$)/;
const GH_REPO_FLAG_RE =
  /(?:^|\s)(?:-R|--repo)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'`]+))/;
const HEREDOC_START_RE = /^<<(-?)\s*(?:(['"])([^'"\n]+)\2|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/;

function prKey(owner: string, repo: string, prNumber: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`;
}

function repoKey(owner: string, repo: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function normalizeGithubRepoSpec(raw: string): string | null {
  const trimmed = raw.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/^github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) ? trimmed.toLowerCase() : null;
}

function unwrapShellCommand(raw: string): string {
  const posix = POSIX_SHELL_WRAPPER_RE.exec(raw);
  if (posix) {
    const [, quote, inner] = posix;
    return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner;
  }
  const ps = POWERSHELL_WRAPPER_RE.exec(raw);
  if (ps) {
    const [, quote, inner] = ps;
    return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner;
  }
  return raw;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

/**
 * Split a shell script into top-level executable command segments while ignoring
 * separators and text inside quotes, comments, and heredoc bodies.
 */
function extractExecutableSegments(script: string): string[] {
  const segments: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let activeHeredoc: PendingHeredoc | null = null;
  let current = '';
  let quote: "'" | '"' | null = null;
  let inComment = false;
  let i = 0;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  while (i < script.length) {
    if (activeHeredoc) {
      const nl = script.indexOf('\n', i);
      const lineEnd = nl === -1 ? script.length : nl;
      const rawLine = script.slice(i, lineEnd).replace(/\r$/, '');
      const candidate = activeHeredoc.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
      i = nl === -1 ? script.length : nl + 1;
      if (candidate === activeHeredoc.delimiter) {
        activeHeredoc = pendingHeredocs.shift() ?? null;
      }
      continue;
    }

    const ch = script[i];

    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        flush();
        if (pendingHeredocs.length > 0) {
          activeHeredoc = pendingHeredocs.shift() ?? null;
        }
      }
      i += 1;
      continue;
    }

    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < script.length) {
        current += ch + script[i + 1];
        i += 2;
        continue;
      }
      current += ch;
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }

    // Outside quotes
    if (ch === '\\' && i + 1 < script.length) {
      if (script[i + 1] === '\n') {
        i += 2;
        continue;
      }
      current += ch + script[i + 1];
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === '#' && (current.length === 0 || /\s$/.test(current))) {
      inComment = true;
      i += 1;
      continue;
    }

    // Detect heredoc operator `<<EOF` / `<<'EOF'` / `<<-"EOF"` (not `<<<` here-string).
    if (ch === '<' && script[i + 1] === '<' && script[i + 2] !== '<') {
      const m = HEREDOC_START_RE.exec(script.slice(i));
      if (m) {
        const delimiter = m[3] ?? m[4] ?? m[5] ?? '';
        if (delimiter) {
          pendingHeredocs.push({ delimiter, stripTabs: m[1] === '-' });
        }
        current += m[0];
        i += m[0].length;
        continue;
      }
    }

    if (ch === '\n' || ch === '\r') {
      flush();
      if (ch === '\r' && script[i + 1] === '\n') i += 2;
      else i += 1;
      if (pendingHeredocs.length > 0) {
        activeHeredoc = pendingHeredocs.shift() ?? null;
      }
      continue;
    }

    if (ch === ';') {
      flush();
      i += 1;
      continue;
    }

    if ((ch === '&' && script[i + 1] === '&') || (ch === '|' && script[i + 1] === '|')) {
      flush();
      i += 2;
      continue;
    }

    if (ch === '|') {
      flush();
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  // Unclosed quote or unterminated heredoc: treat conservatively by not flushing partial quoted tail.
  if (quote === null && !activeHeredoc) {
    flush();
  }
  return segments;
}

/**
 * Determine whether a shell command executes `gh pr create` (excluding `--help`,
 * `--dry-run`, and text inside quotes, comments, or heredoc bodies).
 */
function parseGhPrCreateCommand(command: string): { targetRepo: string | null } | null {
  if (!command || !command.includes('gh')) return null;
  const script = unwrapShellCommand(command);
  for (const segment of extractExecutableSegments(script)) {
    if (!segment.includes('gh')) continue;
    // Strip simple shell/PowerShell assignment like `PR_URL=$(gh pr create ...)` or `$url = gh pr create ...`
    const normalized = segment
      .replace(/^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=\$\(\s*/, '')
      .replace(/^\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, '');
    if (GH_PR_CREATE_RE.test(normalized) && !GH_NON_PUBLISH_FLAG_RE.test(normalized)) {
      const repoMatch = GH_REPO_FLAG_RE.exec(normalized);
      const rawRepo = repoMatch ? (repoMatch[1] ?? repoMatch[2] ?? repoMatch[3] ?? '') : '';
      return { targetRepo: rawRepo ? normalizeGithubRepoSpec(rawRepo) : null };
    }
  }
  return null;
}

export function isGhPrCreateCommand(command: string): boolean {
  return parseGhPrCreateCommand(command) !== null;
}

function extractShellCommand(input: unknown, fallbackToolName?: string): string | null {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (typeof rec.command === 'string') return rec.command;
  for (const key of ['cmd', 'CommandLine', 'commandLine', 'command_line'] as const) {
    if (typeof rec[key] === 'string' && rec[key].trim()) return rec[key] as string;
  }
  if (typeof fallbackToolName === 'string' && fallbackToolName.trim()) return fallbackToolName;
  return null;
}

function extractShellCommands(input: unknown, fallbackToolName?: string): string[] {
  const candidates: string[] = [];
  const primary = extractShellCommand(input, fallbackToolName);
  if (primary) candidates.push(primary);
  if (input && typeof input === 'object') {
    const actions = (input as Record<string, unknown>).commandActions;
    if (Array.isArray(actions)) {
      for (const action of actions) {
        if (!action || typeof action !== 'object') continue;
        const cmd = (action as Record<string, unknown>).command;
        if (typeof cmd === 'string' && cmd.trim() && !candidates.includes(cmd)) {
          candidates.push(cmd);
        }
      }
    }
  }
  return candidates;
}

function isShellToolName(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (SHELL_TOOL_NAMES.has(lower)) return true;
  const tail = lower.split(/[:.]/).pop() ?? '';
  return SHELL_TOOL_NAMES.has(tail);
}

/** Turn origins allowed to trigger PR publish fallback. */
export function isPrPublishFallbackTurnOrigin(kind: string | undefined): boolean {
  return kind === undefined || kind === 'user' || kind === 'orca' || kind === 'session';
}

interface TrackedCreateCall {
  kind: 'shell' | 'plugin-create-pr';
  targetRepo: string | null;
  pr: PrRef | null;
  settled: boolean;
  failed: boolean;
  settledFull: boolean;
}

interface TrackedPrCardCall {
  repo: string | null;
  pr: string | null;
  published: boolean;
  afterCreateCount: number;
  handledKeys: Set<string>;
  unhandledAutoFollow: boolean;
  succeeded: boolean;
  failed: boolean;
  settledFull: boolean;
}

interface TrackedHandoffCall {
  inputPrKeys: Set<string>;
  resultPrKeys: Set<string>;
  succeeded: boolean;
  failed: boolean;
  settledFull: boolean;
}

const GITHUB_PR_SHORTHAND_RE =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)\b/g;

function isGhostCallToolNames(toolName: string, mcpToolName?: string): boolean {
  const names = [toolName, mcpToolName].filter((name): name is string => !!name?.trim());
  return names.some((name) => name.trim().toLowerCase().endsWith('ghost_call'));
}

function parseGithubPluginCreatePrCall(
  toolName: string,
  input: unknown,
  mcpToolName?: string,
): { targetRepo: string | null } | null {
  if (!isGhostCallToolNames(toolName, mcpToolName)) return null;
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (rec.ghost_id !== CINDY_GITHUB_GHOST_ID || rec.tool !== CINDY_GITHUB_CALL_TOOL) return null;
  const callArgs = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : null;
  if (!callArgs || callArgs.name !== CINDY_GITHUB_CREATE_PR_OP) return null;
  const opArgs =
    callArgs.args && typeof callArgs.args === 'object'
      ? (callArgs.args as Record<string, unknown>)
      : null;
  const owner = typeof opArgs?.owner === 'string' ? opArgs.owner.trim() : '';
  const repo = typeof opArgs?.repo === 'string' ? opArgs.repo.trim() : '';
  return {
    targetRepo: owner && repo ? normalizeGithubRepoSpec(`${owner}/${repo}`) : null,
  };
}

function parseCreatedPrFromGhostPayload(text: string, targetRepo: string | null): PrRef | null {
  const parsed = parseJsonToolPayload(text);
  if (!parsed || parsed.ok !== true) return null;
  const result =
    parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? (parsed.result as Record<string, unknown>)
      : null;
  const data =
    result?.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? (result.data as Record<string, unknown>)
      : result;
  if (!data) return null;
  if (typeof data.html_url === 'string') {
    const ref = extractPrRefs(data.html_url).find((r) => !r.provider || r.provider === 'github');
    if (ref) return ref;
  }
  const num = typeof data.number === 'number' ? data.number : Number(data.number);
  if (targetRepo && Number.isSafeInteger(num) && num > 0) {
    const [owner, repo] = targetRepo.split('/');
    if (owner && repo) {
      return {
        owner,
        repo,
        prNumber: num,
        url: `https://github.com/${owner}/${repo}/pull/${num}`,
      };
    }
  }
  return null;
}

function parsePrCardCall(toolName: string, input: unknown, mcpToolName?: string): TrackedPrCardCall | null {
  if (!isGhostCallToolNames(toolName, mcpToolName)) return null;
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (rec.ghost_id !== CINDY_GITHUB_GHOST_ID || rec.tool !== CINDY_GITHUB_PR_CARD_TOOL) return null;
  const args = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : {};
  return {
    repo: typeof args.repo === 'string' && args.repo.trim() ? args.repo.trim() : null,
    pr: typeof args.pr === 'string' || typeof args.pr === 'number' ? String(args.pr).trim() : null,
    published: args.published === true,
    afterCreateCount: 0,
    handledKeys: new Set<string>(),
    unhandledAutoFollow: false,
    succeeded: false,
    failed: false,
    settledFull: false,
  };
}

function collectGithubPrKeysFromValue(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const ref of extractPrRefs(value)) {
      if (!ref.provider || ref.provider === 'github') {
        out.add(prKey(ref.owner, ref.repo, ref.prNumber));
      }
    }
    for (const match of value.matchAll(GITHUB_PR_SHORTHAND_RE)) {
      const prNumber = Number(match[3]);
      if (Number.isSafeInteger(prNumber) && prNumber > 0) {
        out.add(prKey(match[1], match[2].replace(/\.git$/i, ''), prNumber));
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectGithubPrKeysFromValue(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectGithubPrKeysFromValue(entry, out, depth + 1);
    }
  }
}

function parseFollowHandoffOrScheduleCall(toolName: string, input: unknown): TrackedHandoffCall | null {
  const lower = toolName.trim().toLowerCase();
  const tail = lower.split(/(?:__|[:.])/).pop() ?? '';
  let payload: unknown = null;
  if (tail === 'send_to_session' || tail === 'schedule_create') {
    payload = input;
  } else if (tail === 'call_tool' && input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    if (rec.name === 'send_to_session' || rec.name === 'schedule_create') {
      payload = rec.args ?? rec;
    }
  }
  if (payload === null) return null;
  const inputPrKeys = new Set<string>();
  collectGithubPrKeysFromValue(payload, inputPrKeys);
  return {
    inputPrKeys,
    resultPrKeys: new Set<string>(),
    succeeded: false,
    failed: false,
    settledFull: false,
  };
}

function extractToolResultInfo(event: MinimalAgentEvent): { ids: string[]; text: string; isError: boolean } | null {
  if (!event.data || typeof event.data !== 'object') return null;
  const data = event.data as Record<string, unknown>;
  const ids: string[] = [];
  if (typeof data.toolUseId === 'string' && data.toolUseId) ids.push(data.toolUseId);
  if (Array.isArray(data.toolUseIds)) {
    for (const id of data.toolUseIds) {
      if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
    }
  }
  if (ids.length === 0) return null;

  let text = '';
  if (typeof data.fullText === 'string') text = data.fullText;
  else if (typeof data.summary === 'string') text = data.summary;
  else if (typeof data.content === 'string') text = data.content;
  else if (data.content !== undefined) {
    try { text = JSON.stringify(data.content); } catch { text = ''; }
  }

  const isError = data.isError === true || text.trimStart().startsWith('<tool_use_error>');
  return { ids, text, isError };
}

function parseJsonToolPayload(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    if (Array.isArray(parsed)) {
      for (const block of parsed) {
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
          const inner = (block as { text?: unknown }).text;
          if (typeof inner === 'string') {
            const innerParsed = JSON.parse(inner.trim()) as unknown;
            if (innerParsed && typeof innerParsed === 'object' && !Array.isArray(innerParsed)) {
              return innerParsed as Record<string, unknown>;
            }
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function isGhostToolErrorPayload(text: string): boolean {
  const parsed = parseJsonToolPayload(text);
  return parsed?.ok === false;
}

/**
 * Returns true when a succeeding non-`published: true` `pr_card` receipt shows an open,
 * non-draft PR with `auto_follow: true` where neither card-managed follow-up, decoupling
 * handoff, existing ownership, nor a follow-up claim/todo was produced.
 */
function isUnhandledAutoFollowPrCardPayload(text: string): boolean {
  const parsed = parseJsonToolPayload(text);
  if (!parsed || parsed.ok !== true) return false;
  const result = parsed.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const rec = result as Record<string, unknown>;
  if (rec.stage !== 'open') return false;
  const pr = rec.pr && typeof rec.pr === 'object' && !Array.isArray(rec.pr)
    ? (rec.pr as Record<string, unknown>)
    : null;
  if (pr && (pr.draft === true || (typeof pr.state === 'string' && pr.state !== 'open'))) {
    return false;
  }
  const settings = rec.settings && typeof rec.settings === 'object' && !Array.isArray(rec.settings)
    ? (rec.settings as Record<string, unknown>)
    : null;
  if (settings?.auto_follow !== true) return false;
  if (typeof rec.follow_state === 'string' && rec.follow_state.length > 0) return false;
  if (rec.follow_handoff !== undefined && rec.follow_handoff !== null) return false;
  if (rec.disposition === 'existing_task') return false;
  if (rec.follow_claimed === true) return false;
  if (Array.isArray(rec.todo) && rec.todo.length > 0) return false;
  return true;
}

function parseRepoPrKey(repo: string | null, pr: string | null): string | null {
  if (pr) {
    const fromUrl = extractPrRefs(pr).find((ref) => !ref.provider || ref.provider === 'github');
    if (fromUrl) return prKey(fromUrl.owner, fromUrl.repo, fromUrl.prNumber);
  }
  if (repo && pr && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && /^\d+$/.test(pr)) {
    const [owner, name] = repo.split('/');
    const num = Number(pr);
    if (owner && name && Number.isSafeInteger(num) && num > 0) return prKey(owner, name, num);
  }
  return null;
}

/**
 * Per-session, per-turn tracker that records GitHub PRs created via `gh pr create`
 * and suppresses fallback whenever `cindy-github` `pr_card` already handled them.
 *
 * Authoritative `tool_result_full` outcomes always take precedence over summary
 * `tool_result` events regardless of arrival order (e.g. Codex emitting
 * `tool_result_full(isError: true)` followed by a plain `tool_result` summary).
 */
export class TurnPrPublishTracker {
  private readonly createCalls = new Map<string, TrackedCreateCall>();
  private readonly prCardCalls = new Map<string, TrackedPrCardCall>();
  private readonly handoffCalls = new Map<string, TrackedHandoffCall>();
  private readonly preExistingPrKeys = new Set<string>();
  private readonly postCreateAssistantTexts: string[] = [];

  beginTurn(): void {
    this.createCalls.clear();
    this.prCardCalls.clear();
    this.handoffCalls.clear();
    this.preExistingPrKeys.clear();
    this.postCreateAssistantTexts.length = 0;
  }

  private countCreatedPrs(): number {
    const keys = new Set<string>();
    let unresolvedSettled = 0;
    for (const call of this.createCalls.values()) {
      if (call.failed) continue;
      if (call.pr) {
        keys.add(prKey(call.pr.owner, call.pr.repo, call.pr.prNumber));
      } else if (call.settled) {
        unresolvedSettled += 1;
      }
    }
    return keys.size + unresolvedSettled;
  }

  private recordPreExistingPrRefs(text: string): void {
    for (const ref of extractPrRefs(text)) {
      if (!ref.provider || ref.provider === 'github') this.preExistingPrKeys.add(prKey(ref.owner, ref.repo, ref.prNumber));
    }
  }

  handleEvent(event: MinimalAgentEvent): void {
    if (event.type === 'tool_use') {
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data as { toolUseId?: unknown; toolName?: unknown; mcpToolName?: unknown; acpKind?: unknown; input?: unknown };
      const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : '';
      const toolName = typeof data.toolName === 'string' ? data.toolName : '';
      const mcpToolName = typeof data.mcpToolName === 'string' ? data.mcpToolName : undefined;
      const acpKind = typeof data.acpKind === 'string' ? data.acpKind.trim().toLowerCase() : '';
      if (!toolUseId || (!toolName && !mcpToolName)) return;

      if (isShellToolName(toolName) || acpKind === 'execute') {
        const commands = extractShellCommands(data.input, acpKind === 'execute' ? toolName : undefined);
        const parsed = commands.map((cmd) => parseGhPrCreateCommand(cmd)).find((res) => res !== null) ?? null;
        if (parsed) {
          const existing = this.createCalls.get(toolUseId);
          if (existing) {
            if (!existing.targetRepo && parsed.targetRepo) existing.targetRepo = parsed.targetRepo;
          } else {
            this.createCalls.set(toolUseId, {
              kind: 'shell',
              targetRepo: parsed.targetRepo,
              pr: null,
              settled: false,
              failed: false,
              settledFull: false,
            });
          }
        }
        return;
      }

      const pluginCreatePrCall = parseGithubPluginCreatePrCall(toolName, data.input, mcpToolName);
      if (pluginCreatePrCall) {
        const existing = this.createCalls.get(toolUseId);
        if (existing) {
          if (!existing.targetRepo && pluginCreatePrCall.targetRepo) {
            existing.targetRepo = pluginCreatePrCall.targetRepo;
          }
        } else {
          this.createCalls.set(toolUseId, {
            kind: 'plugin-create-pr',
            targetRepo: pluginCreatePrCall.targetRepo,
            pr: null,
            settled: false,
            failed: false,
            settledFull: false,
          });
        }
        return;
      }

      const prCardCall = parsePrCardCall(toolName, data.input, mcpToolName);
      if (prCardCall) {
        const existing = this.prCardCalls.get(toolUseId);
        if (existing) {
          if (!existing.repo && prCardCall.repo) existing.repo = prCardCall.repo;
          if (!existing.pr && prCardCall.pr) existing.pr = prCardCall.pr;
          if (prCardCall.published) existing.published = true;
        } else {
          prCardCall.afterCreateCount = this.countCreatedPrs();
          this.prCardCalls.set(toolUseId, prCardCall);
        }
        return;
      }

      const handoffCall = parseFollowHandoffOrScheduleCall(toolName, data.input);
      if (handoffCall) {
        this.handoffCalls.set(toolUseId, handoffCall);
      }
      return;
    }

    if (event.type === 'text') {
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data as { text?: unknown; isFinal?: unknown };
      if (typeof data.text !== 'string' || !data.text || data.isFinal === false) return;
      if (this.createCalls.size > 0) this.postCreateAssistantTexts.push(data.text);
      else this.recordPreExistingPrRefs(data.text);
      return;
    }

    if (event.type === 'done') {
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data as { result?: unknown };
      if (typeof data.result === 'string' && data.result && this.createCalls.size > 0) this.postCreateAssistantTexts.push(data.result);
      return;
    }

    if (event.type !== 'tool_result' && event.type !== 'tool_result_full') return;
    const isFull = event.type === 'tool_result_full';
    const info = extractToolResultInfo(event);
    if (!info) return;

    for (const id of info.ids) {
      const createCall = this.createCalls.get(id);
      if (createCall) {
        // Never let a follow-up summary overwrite an authoritative full result.
        if (!isFull && createCall.settledFull) continue;
        if (isFull) createCall.settledFull = true;
        createCall.settled = true;
        const failed =
          info.isError ||
          (createCall.kind === 'plugin-create-pr' && isGhostToolErrorPayload(info.text));
        if (failed) {
          createCall.failed = true;
          createCall.pr = null;
        } else if (!createCall.failed) {
          const fromPayload =
            createCall.kind === 'plugin-create-pr'
              ? parseCreatedPrFromGhostPayload(info.text, createCall.targetRepo)
              : null;
          if (fromPayload) {
            createCall.pr = fromPayload;
          } else {
            const githubRefs = extractPrRefs(info.text).filter(
              (ref) => !ref.provider || ref.provider === 'github',
            );
            if (githubRefs.length === 1) {
              createCall.pr = githubRefs[0];
            }
          }
        }
      }

      const prCardCall = this.prCardCalls.get(id);
      if (prCardCall) {
        // Never let a follow-up summary overwrite an authoritative full result.
        if (!isFull && prCardCall.settledFull) continue;
        if (isFull) prCardCall.settledFull = true;
        const failed = info.isError || isGhostToolErrorPayload(info.text);
        if (failed) {
          prCardCall.failed = true;
          prCardCall.succeeded = false;
          prCardCall.unhandledAutoFollow = false;
          prCardCall.handledKeys.clear();
        } else if (!prCardCall.failed) {
          prCardCall.succeeded = true;
          prCardCall.unhandledAutoFollow =
            !prCardCall.published && isUnhandledAutoFollowPrCardPayload(info.text);
          const argKey = parseRepoPrKey(prCardCall.repo, prCardCall.pr);
          if (argKey) prCardCall.handledKeys.add(argKey);
          for (const ref of extractPrRefs(info.text)) {
            if (!ref.provider || ref.provider === 'github') {
              prCardCall.handledKeys.add(prKey(ref.owner, ref.repo, ref.prNumber));
            }
          }
        }
      }

      const handoffCall = this.handoffCalls.get(id);
      if (handoffCall) {
        if (!isFull && handoffCall.settledFull) continue;
        if (isFull) handoffCall.settledFull = true;
        const failed = info.isError || isGhostToolErrorPayload(info.text);
        if (failed) {
          handoffCall.failed = true;
          handoffCall.succeeded = false;
          handoffCall.resultPrKeys.clear();
        } else if (!handoffCall.failed) {
          handoffCall.succeeded = true;
          collectGithubPrKeysFromValue(info.text, handoffCall.resultPrKeys);
        }
      }

      if (!info.isError && this.createCalls.size === 0) this.recordPreExistingPrRefs(info.text);
    }
  }

  /** Complete the current turn, reset state, and return PRs that still need a `pr_card(published: true)` handoff. */
  finishTurn(completed: boolean): PrRef[] {
    if (!completed) {
      this.beginTurn();
      return [];
    }

    const createdPrs = new Map<string, PrRef>();
    const unresolvedCreates: TrackedCreateCall[] = [];
    for (const call of this.createCalls.values()) {
      if (call.failed) continue;
      if (call.pr) {
        createdPrs.set(prKey(call.pr.owner, call.pr.repo, call.pr.prNumber), call.pr);
      } else if (call.settled) {
        unresolvedCreates.push(call);
      }
    }

    if (unresolvedCreates.length > 0 && this.postCreateAssistantTexts.length > 0) {
      const assistantPrs = new Map<string, PrRef>();
      for (const text of this.postCreateAssistantTexts) {
        for (const ref of extractPrRefs(text)) {
          if (ref.provider && ref.provider !== 'github') continue;
          const key = prKey(ref.owner, ref.repo, ref.prNumber);
          if (!this.preExistingPrKeys.has(key) && !createdPrs.has(key)) assistantPrs.set(key, ref);
        }
      }
      const remaining = [...assistantPrs.values()];
      for (const call of unresolvedCreates) {
        const matches = call.targetRepo ? remaining.filter((ref) => repoKey(ref.owner, ref.repo) === call.targetRepo) : remaining;
        if (matches.length === 1) {
          const matched = matches[0];
          createdPrs.set(prKey(matched.owner, matched.repo, matched.prNumber), matched);
          const idx = remaining.indexOf(matched);
          if (idx >= 0) remaining.splice(idx, 1);
        }
      }
    }

    const handedOffPrKeys = new Set<string>();
    for (const call of this.handoffCalls.values()) {
      if (!call.succeeded || call.failed) continue;
      for (const key of call.inputPrKeys) handedOffPrKeys.add(key);
      for (const key of call.resultPrKeys) handedOffPrKeys.add(key);
    }

    const handledKeys = new Set<string>();
    let opaquePrCardHandledAfterCreate = false;
    for (const call of this.prCardCalls.values()) {
      if (!call.succeeded || call.failed) continue;
      if (call.handledKeys.size > 0) {
        for (const key of call.handledKeys) {
          // A non-`published: true` pr_card that returned `auto_follow: true` without starting
          // follow-up or decoupling only counts as handled when that exact PR was handed off
          // to a dedicated session or schedule in the same turn.
          if (call.unhandledAutoFollow && !handedOffPrKeys.has(key)) continue;
          handledKeys.add(key);
        }
        continue;
      }
      if (!call.unhandledAutoFollow && (call.afterCreateCount > 0 || call.published)) {
        opaquePrCardHandledAfterCreate = true;
      }
    }

    const unhandled = opaquePrCardHandledAfterCreate
      ? []
      : [...createdPrs.values()].filter(
          (pr) => !handledKeys.has(prKey(pr.owner, pr.repo, pr.prNumber)),
        );
    this.beginTurn();
    return unhandled;
  }
}

export interface PrPublishFallbackTarget {
  instanceId: string;
  logicalGhostId: string;
  wantsSessionContext: boolean;
}

export interface PrPublishFallbackSessionSnapshot {
  workingDir: string | null;
  remoteHostId: string | null;
  workdirIsReadOnly: boolean;
  goalActive?: boolean;
}

export interface PrPublishFallbackDeps {
  isCurrent(): boolean;
  getSessionSnapshot(sessionId: string): Promise<PrPublishFallbackSessionSnapshot | null>;
  resolveGithubTarget(workingDir: string | null): Promise<PrPublishFallbackTarget | null>;
  buildSessionContext(
    sessionId: string,
    snapshot: PrPublishFallbackSessionSnapshot,
  ): Record<string, unknown>;
  registerCardCall(
    callId: string,
    target: PrPublishFallbackTarget,
    sessionId: string,
  ): void;
  finalizeCardCall(callId: string): boolean | void;
  anchorFallbackCard?(request: {
    sessionId: string;
    callId: string;
    target: PrPublishFallbackTarget;
    repo: string;
    prNumber: number;
    result: unknown;
  }): Promise<void> | void;
  callPrCard(request: {
    instanceId: string;
    callId: string;
    sessionId: string;
    args: Record<string, unknown>;
  }): Promise<{ ok: boolean; result?: unknown; errorCode?: string }>;
  createCallId?: () => string;
  log?: {
    info(msg: string, meta?: Record<string, unknown>): void;
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
}

/**
 * Invoke `cindy-github` `pr_card(published: true)` for PRs newly created via `gh pr create`
 * or `cindy-github` `create_pull_request` when the turn ended without calling `pr_card`.
 * Always fail-open and owner-fenced.
 */
export async function runPublishedPrCardFallback(
  deps: PrPublishFallbackDeps,
  sessionId: string,
  prs: readonly PrRef[],
): Promise<void> {
  if (prs.length === 0) return;
  try {
    if (!deps.isCurrent()) return;
    const snapshot = await deps.getSessionSnapshot(sessionId);
    if (!deps.isCurrent()) return;
    // Local desktop tasks only; remote SSH sessions do not bind local cindy-github schedules.
    if (!snapshot || snapshot.remoteHostId !== null) return;

    const target = await deps.resolveGithubTarget(snapshot.workingDir);
    if (!target || !deps.isCurrent()) return;

    const sessionContext = target.wantsSessionContext
      ? deps.buildSessionContext(sessionId, snapshot)
      : null;

    for (const pr of prs) {
      if (!deps.isCurrent()) return;
      const callId = deps.createCallId ? deps.createCallId() : randomUUID();
      const repo = `${pr.owner}/${pr.repo}`;
      const args: Record<string, unknown> = {
        repo,
        pr: String(pr.prNumber),
        published: true,
        ...(sessionContext ? { session_context: sessionContext } : {}),
      };
      deps.registerCardCall(callId, target, sessionId);
      let hasCard = false;
      let res: { ok: boolean; result?: unknown; errorCode?: string } | undefined;
      try {
        res = await deps.callPrCard({
          instanceId: target.instanceId,
          callId,
          sessionId,
          args,
        });
        const followState =
          res.ok && res.result && typeof res.result === 'object'
            ? (res.result as { follow_state?: unknown }).follow_state
            : undefined;
        deps.log?.info('pr publish turn-end fallback invoked cindy-github pr_card', {
          sessionId,
          repo,
          prNumber: pr.prNumber,
          ok: res.ok,
          ...(typeof followState === 'string' ? { followState } : {}),
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        });
      } finally {
        hasCard = deps.finalizeCardCall(callId) === true;
      }
      if (res?.ok && hasCard && deps.isCurrent() && deps.anchorFallbackCard) {
        await deps.anchorFallbackCard({
          sessionId,
          callId,
          target,
          repo,
          prNumber: pr.prNumber,
          result: res.result,
        });
      }
    }
  } catch (err) {
    deps.log?.warn('pr publish turn-end fallback failed (fail-open)', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
