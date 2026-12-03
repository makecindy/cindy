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
const HEREDOC_START_RE = /^<<(-?)\s*(?:(['"])([^'"\n]+)\2|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/;
const SHELL_REDIRECT_OPERATOR = /(?:<<<|<<-?|<>|<&|>>|>&|>\||[<>])/.source;
const SHELL_REDIRECT_OPERATOR_RE = new RegExp('^' + SHELL_REDIRECT_OPERATOR);
const POSIX_SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const MAX_SHELL_PARSE_DEPTH = 6;
const GH_NON_PUBLISH_FLAGS = new Set(['--help', '-h', '--dry-run']);
const GH_PR_CREATE_VALUE_FLAGS = new Set([
  '-a',
  '--assignee',
  '-B',
  '--base',
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-H',
  '--head',
  '-l',
  '--label',
  '-m',
  '--milestone',
  '-p',
  '--project',
  '--recover',
  '-R',
  '--repo',
  '-r',
  '--reviewer',
  '-T',
  '--template',
  '-t',
  '--title',
]);
const SHELL_ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_REDIRECT_TOKEN_RE = new RegExp('^(?:\\d*' + SHELL_REDIRECT_OPERATOR + '|&>>?)(.*)$');
const SHELL_CONTROL_KEYWORDS = new Set(['then', 'do', 'else', 'elif', '{', '!']);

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

interface ShellToken {
  raw: string;
  value: string;
  quoted: boolean;
}

function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;

  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i += 1;
    if (i >= segment.length) break;

    let raw = '';
    let value = '';
    let quoted = false;
    const isWindowsPath = /^[A-Za-z]:\\/.test(segment.slice(i));

    while (i < segment.length && !/\s/.test(segment[i])) {
      const ch = segment[i];
      if (ch === "'") {
        quoted = true;
        raw += ch;
        i += 1;
        while (i < segment.length && segment[i] !== "'") {
          raw += segment[i];
          value += segment[i];
          i += 1;
        }
        if (i < segment.length) {
          raw += "'";
          i += 1;
        }
        continue;
      }
      if (ch === '"') {
        quoted = true;
        raw += ch;
        i += 1;
        while (i < segment.length && segment[i] !== '"') {
          if (segment[i] === '\\' && i + 1 < segment.length) {
            const next = segment[i + 1];
            raw += '\\' + next;
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              value += next;
            } else if (next !== '\n') {
              value += '\\' + next;
            }
            i += 2;
            continue;
          }
          raw += segment[i];
          value += segment[i];
          i += 1;
        }
        if (i < segment.length) {
          raw += '"';
          i += 1;
        }
        continue;
      }
      if ((ch === '<' || ch === '>') && raw.length > 0 && !/^\d+$/.test(raw) && !SHELL_REDIRECT_TOKEN_RE.test(raw) && raw !== '&') {
        break;
      }
      if (ch === '\\' && !isWindowsPath && i + 1 < segment.length) {
        const next = segment[i + 1];
        raw += '\\' + next;
        if (next !== '\n') value += next;
        i += 2;
        continue;
      }
      raw += ch;
      value += ch;
      i += 1;
    }

    if (raw) tokens.push({ raw, value, quoted });
  }

  return tokens;
}

function stripShellRedirections(tokens: ShellToken[]): ShellToken[] {
  const out: ShellToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const match = SHELL_REDIRECT_TOKEN_RE.exec(tokens[i].raw);
    if (match) {
      if (!match[1]) i += 1;
      continue;
    }
    out.push(tokens[i]);
  }
  return out;
}

function skipShellPrefixTokens(tokens: ShellToken[]): number {
  let idx = 0;
  while (idx < tokens.length && !tokens[idx].quoted && SHELL_CONTROL_KEYWORDS.has(tokens[idx].raw)) {
    idx += 1;
  }
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (SHELL_ENV_ASSIGNMENT_RE.test(tok.raw)) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && (tok.value === 'command' || tok.value === 'exec')) {
      idx += 1;
      while (idx < tokens.length && !tokens[idx].quoted && /^-[a-zA-Z]+$/.test(tokens[idx].value)) {
        idx += 1;
      }
      if (idx < tokens.length && !tokens[idx].quoted && tokens[idx].value === '--') idx += 1;
      continue;
    }
    if (!tok.quoted && tok.value === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (SHELL_ENV_ASSIGNMENT_RE.test(arg.raw)) {
          idx += 1;
          continue;
        }
        if (!arg.quoted && (arg.value === '-u' || arg.value === '-C')) {
          idx += 2;
          continue;
        }
        if (!arg.quoted && /^-[i0v]+$/.test(arg.value)) {
          idx += 1;
          continue;
        }
        if (!arg.quoted && arg.value === '--') {
          idx += 1;
          break;
        }
        break;
      }
      continue;
    }
    break;
  }
  return idx;
}

function commandBasename(cmd: string): string {
  const normalized = cmd.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  return (slash === -1 ? normalized : normalized.slice(slash + 1)).toLowerCase();
}

/**
 * Determine whether a command segment invokes a POSIX shell that executes
 * commands from stdin (so an attached stdin heredoc like `bash -euo pipefail <<'BASH'`
 * should be recursively parsed as executable script, unlike `cat <<'EOF'`,
 * `bash -n <<'EOF'`, `bash -c ... <<'EOF'`, or `bash script.sh <<'EOF'`).
 */
function isShellStdinHeredocSegment(segment: string): boolean {
  const tokens = stripShellRedirections(tokenizeShellSegment(segment));
  const start = skipShellPrefixTokens(tokens);
  if (start >= tokens.length) return false;
  if (!POSIX_SHELL_BASENAMES.has(commandBasename(tokens[start].value))) return false;

  let forceStdin = false;
  let endOfOptions = false;
  for (let i = start + 1; i < tokens.length; i += 1) {
    const arg = tokens[i].value;
    if (!endOfOptions) {
      if (arg === '--' || arg === '-') {
        endOfOptions = true;
        continue;
      }
      if (
        arg === '--help' ||
        arg === '--version' ||
        arg === '--noexec' ||
        arg === '--dump-strings' ||
        arg === '--dump-po-strings'
      ) {
        return false;
      }
      if (arg === '--rcfile' || arg === '--init-file') {
        i += 1;
        continue;
      }
      if (arg.startsWith('--')) continue;
      if (/^[-+][a-zA-Z]+$/.test(arg)) {
        const flags = arg.slice(1);
        if (arg[0] === '-') {
          if (flags.includes('c') || flags.includes('n') || flags.includes('D')) return false;
          if (flags.includes('s')) forceStdin = true;
        }
        if (flags.endsWith('o') || flags.endsWith('O')) {
          if (arg[0] === '-' && tokens[i + 1]?.value === 'noexec') return false;
          i += 1;
        }
        continue;
      }
    }
    if (forceStdin || arg === '/dev/stdin') return true;
    return false;
  }
  return true;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quotedDelimiter: boolean;
  executable: boolean;
  lines: string[];
}

/**
 * Split a shell script into executable command segments while ignoring inert
 * quotes, comments, and data heredoc bodies, and recursively descending into
 * executable shell stdin heredocs (`bash -euo pipefail <<'BASH'`) and command
 * substitutions (`$(...)` / `"$(...)"`).
 */
function parseExecutableSegments(
  script: string,
  startIndex = 0,
  stopOnCloseParen = false,
  depth = 0,
): { segments: string[]; nextIndex: number; closed: boolean } {
  const segments: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  const parenStack: Array<'subshell' | 'other'> = [];
  let stdinHeredoc: PendingHeredoc | null = null;
  let activeHeredoc: PendingHeredoc | null = null;
  let heredocLinePrefix = '';
  let current = '';
  let quote: "'" | '"' | null = null;
  let inComment = false;
  let i = startIndex;

  const flush = () => {
    const trimmed = current.trim();
    current = '';
    if (stdinHeredoc && depth < MAX_SHELL_PARSE_DEPTH && isShellStdinHeredocSegment(trimmed)) {
      stdinHeredoc.executable = true;
    }
    stdinHeredoc = null;
    if (trimmed) {
      if (depth < MAX_SHELL_PARSE_DEPTH) {
        const unwrapped = unwrapShellCommand(trimmed);
        if (unwrapped !== trimmed) {
          segments.push(...parseExecutableSegments(unwrapped, 0, false, depth + 1).segments);
          return;
        }
      }
      segments.push(trimmed);
    }
  };

  while (i < script.length) {
    if (activeHeredoc) {
      const nl = script.indexOf('\n', i);
      const lineEnd = nl === -1 ? script.length : nl;
      const rawLine = heredocLinePrefix + script.slice(i, lineEnd).replace(/\r$/, '');
      i = nl === -1 ? script.length : nl + 1;
      if (!activeHeredoc.quotedDelimiter && nl !== -1 && /(?:^|[^\\])(?:\\\\)*\\$/.test(rawLine)) {
        heredocLinePrefix = rawLine.slice(0, -1);
        continue;
      }
      heredocLinePrefix = '';
      const candidate = activeHeredoc.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
      if (candidate === activeHeredoc.delimiter) {
        if (activeHeredoc.executable && depth < MAX_SHELL_PARSE_DEPTH) {
          const body = activeHeredoc.lines.join('\n');
          const innerScript = activeHeredoc.quotedDelimiter ? body : body.replace(/\\([\\$`])/g, '$1');
          segments.push(...parseExecutableSegments(innerScript, 0, false, depth + 1).segments);
        }
        activeHeredoc = pendingHeredocs.shift() ?? null;
      } else if (activeHeredoc.executable) {
        activeHeredoc.lines.push(candidate);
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
      if (ch === '$' && script[i + 1] === '(' && depth < MAX_SHELL_PARSE_DEPTH) {
        const sub = parseExecutableSegments(script, i + 2, true, depth + 1);
        i = sub.nextIndex;
        if (!sub.closed) {
          return { segments, nextIndex: i, closed: false };
        }
        segments.push(...sub.segments);
        current += '$(...)';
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
      if (script[i + 1] === '\r' && script[i + 2] === '\n') {
        i += 3;
        continue;
      }
      current += ch + script[i + 1];
      i += 2;
      continue;
    }

    if (ch === '$' && script[i + 1] === '(' && depth < MAX_SHELL_PARSE_DEPTH) {
      const sub = parseExecutableSegments(script, i + 2, true, depth + 1);
      i = sub.nextIndex;
      if (!sub.closed) {
        return { segments, nextIndex: i, closed: false };
      }
      segments.push(...sub.segments);
      current += '$(...)';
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

    if (ch === '(') {
      const trimmed = current.trim();
      if (trimmed === '' || trimmed === '!') {
        current = '';
        parenStack.push('subshell');
      } else {
        parenStack.push('other');
        current += ch;
      }
      i += 1;
      continue;
    }

    if (ch === ')') {
      if (parenStack.length === 0) {
        if (stopOnCloseParen) {
          flush();
          return { segments, nextIndex: i + 1, closed: true };
        }
        flush();
        i += 1;
        continue;
      }
      const kind = parenStack.pop();
      if (kind === 'subshell') {
        flush();
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (ch === '<' || ch === '>') {
      const redirect = script.slice(i);
      const [operator] = SHELL_REDIRECT_OPERATOR_RE.exec(redirect)!;
      const fdMatch = /(?:^|\s)(\d+)$/.exec(current);
      const isStdin = fdMatch ? Number(fdMatch[1]) === 0 : ch === '<';
      if (isStdin) stdinHeredoc = null;
      if (operator === '<<' || operator === '<<-') {
        const match = HEREDOC_START_RE.exec(redirect);
        if (match) {
          const pending: PendingHeredoc = {
            delimiter: match[3] ?? match[4] ?? match[5],
            stripTabs: match[1] === '-',
            quotedDelimiter: match[5] === undefined,
            executable: false,
            lines: [],
          };
          pendingHeredocs.push(pending);
          if (isStdin) stdinHeredoc = pending;
          current += match[0];
          i += match[0].length;
          continue;
        }
      }
      current += operator;
      i += operator.length;
      continue;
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

  if (stopOnCloseParen) {
    return { segments, nextIndex: i, closed: false };
  }

  // Unclosed quote or unterminated heredoc: treat conservatively by not flushing partial quoted tail.
  if (quote === null && !activeHeredoc) {
    flush();
  }
  return { segments, nextIndex: i, closed: true };
}

function extractExecutableSegments(script: string): string[] {
  return parseExecutableSegments(script).segments;
}

function parseGhPrCreateSegment(segment: string): { targetRepo: string | null } | null {
  if (!segment.includes('gh')) return null;
  // Strip simple PowerShell assignment like `$pr = gh pr create --fill`
  const cleaned = segment.replace(/^\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, '');
  const tokens = stripShellRedirections(tokenizeShellSegment(cleaned));
  const start = skipShellPrefixTokens(tokens);
  if (start + 2 >= tokens.length) return null;

  const bin = commandBasename(tokens[start].value);
  if (bin !== 'gh' && bin !== 'gh.exe') return null;
  if (tokens[start + 1].value !== 'pr' || tokens[start + 2].value !== 'create') return null;

  let targetRepo: string | null = null;
  let endOfOptions = false;
  for (let i = start + 3; i < tokens.length; i += 1) {
    const arg = tokens[i].value;
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions) {
      if (GH_NON_PUBLISH_FLAGS.has(arg)) return null;
      if (arg === '-R' || arg === '--repo') {
        if (i + 1 < tokens.length) {
          targetRepo = normalizeGithubRepoSpec(tokens[i + 1].value);
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('--repo=')) {
        targetRepo = normalizeGithubRepoSpec(arg.slice('--repo='.length));
        continue;
      }
      if (arg.startsWith('-R=')) {
        targetRepo = normalizeGithubRepoSpec(arg.slice('-R='.length));
        continue;
      }
      if (arg.startsWith('-R') && arg.length > 2) {
        targetRepo = normalizeGithubRepoSpec(arg.slice(2));
        continue;
      }
      if (GH_PR_CREATE_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
    }
  }
  return { targetRepo };
}

/**
 * Determine whether a shell command executes `gh pr create` (excluding `--help`,
 * `--dry-run`, and inert text inside quotes, comments, or data heredoc bodies).
 */
function parseGhPrCreateCommand(command: string): { targetRepo: string | null } | null {
  if (!command || !command.includes('gh')) return null;
  const script = unwrapShellCommand(command);
  for (const segment of extractExecutableSegments(script)) {
    const parsed = parseGhPrCreateSegment(segment);
    if (parsed) return parsed;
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
