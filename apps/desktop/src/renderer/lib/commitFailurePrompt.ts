import type { TFunction } from 'i18next';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import {
  clearComposerVoiceDictation,
  draftHasContent,
  flushDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';

const MAX_RAW_CHARS = 200_000;
const MAX_LINES = 80;
const MAX_CHARS = 6_000;
const MAX_LINE_CHARS = 240;
const TAIL_LINES = 15;
const OMITTED = '[…]';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const TERMINAL_LINK_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g');
const TERMINAL_STYLE_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g');

const NOISE_LINE_RES = [
  /^\s*[\u2800-\u28ff](?:\s|$)/u,
  /^\s*[✔✓√]\s/u,
  /^\s*\[(?:STARTED|COMPLETED|SKIPPED)\]/,
  /^\s*\d{1,3}%(?:\s|$|\|)/,
  /^\s*(?:progress|downloading|fetching|resolving|receiving|extracting|building|compiling)\b.*\b\d{1,3}%/i,
  /^\s*npm (?:notice|warn)\b/i,
  /^\(node:\d+\) .*Warning:/,
  /^\(Use `[^`]+ --trace-/,
  /^\s+at .*(?:node_modules[\\/]|node:internal)/,
];

const KEY_LINE_RE =
  /\b(?:error|fatal|failed|failure|failing|exception|cannot|denied|not found|timed out)\b|[✖✗✘×]|\bE\d{3,}\b/iu;

function limitRawOutput(raw: string): string {
  if (raw.length <= MAX_RAW_CHARS) return raw;
  const half = MAX_RAW_CHARS / 2;
  const head = raw.slice(0, half);
  const tail = raw.slice(-half);
  return `${head.slice(0, head.lastIndexOf('\n') + 1)}${OMITTED}${tail.slice(Math.max(0, tail.indexOf('\n')))}`;
}

function lastTerminalFrame(line: string): string {
  return line.split('\r').filter((frame) => frame.trim()).at(-1) ?? '';
}

function collapseRepeatedLines(lines: readonly string[]): string[] {
  return lines.filter((line, index) => index === 0 || line !== lines[index - 1]);
}

function pickRelevantLines(lines: readonly string[]): string {
  const all = lines.map((_, index) => index);
  const key = all.filter((index) => KEY_LINE_RE.test(lines[index]));
  const picked = new Set<number>();
  let chars = 0;
  for (const index of [
    ...all.slice(-TAIL_LINES),
    ...key,
    ...key.flatMap((line) => [line - 1, line + 1, line + 2]),
    ...all,
  ]) {
    if (index < 0 || index >= lines.length || picked.has(index)) continue;
    if (picked.size >= MAX_LINES || chars + lines[index].length > MAX_CHARS) break;
    picked.add(index);
    chars += lines[index].length + 1;
  }
  const output: string[] = [];
  let previous = -1;
  for (const index of [...picked].sort((left, right) => left - right)) {
    if (index > previous + 1) output.push(OMITTED);
    output.push(lines[index]);
    previous = index;
  }
  return output.join('\n');
}

export function condenseCommitFailureOutput(raw: string): string {
  const plain = limitRawOutput(raw)
    .replace(TERMINAL_LINK_RE, '')
    .replace(TERMINAL_STYLE_RE, '')
    .replace(/\r\n/g, '\n');
  const lines = redactSensitiveText(plain.split('\n').map(lastTerminalFrame).join('\n'))
    .split('\n')
    .map((line) => line.trimEnd());
  const useful = lines.filter((line) => !NOISE_LINE_RES.some((noise) => noise.test(line)));
  const kept = collapseRepeatedLines(useful.some(Boolean) ? useful : lines)
    .join('\n')
    .replace(/^\n+|\n+$/g, '')
    .split('\n')
    .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line));
  return pickRelevantLines(kept);
}

export function buildCommitFailurePrompt(
  t: TFunction,
  output: string,
  repoPath?: string | null,
): string {
  const condensed = condenseCommitFailureOutput(output);
  const longestFence = Math.max(2, ...[...condensed.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longestFence + 1);
  const repoLine = repoPath
    ? `\n${t('rightSidebar.review.commit.agentPromptRepo', { repoPath })}`
    : '';
  return `${t('rightSidebar.review.commit.agentPrompt')}${repoLine}\n\n${fence}text\n${condensed}\n${fence}`;
}

export function prefillCommitFailureDraft(
  t: TFunction,
  draftKey: string,
  output: string,
  repoPath?: string | null,
): void {
  flushDraft(draftKey);
  const existing = getDraft(draftKey);
  const added = plainTextToTiptapDoc(buildCommitFailurePrompt(t, output, repoPath));
  const keepExistingText = tiptapDocHasContent(existing?.text);
  if (!draftHasContent(existing)) clearComposerVoiceDictation(draftKey);
  saveDraft(draftKey, {
    ...existing,
    text: keepExistingText
      ? { ...added, content: [...(existing?.text?.content ?? []), ...(added.content ?? [])] }
      : added,
    attachments: existing?.attachments ?? [],
  });
}
