/**
 * 模型把「后台提示的样子」编成回复的兜底。
 *
 * 已在 Claude Code + Opus 5.5 上见过：新对话首轮、没有 thinking、没有工具调用、
 * 两三秒就 end_turn，整条正文是 `<system-reminder>…</system-reminder>`、
 * 「Bypass permissions mode is active…」「Plugin xxx provides skills (cindy-plugin-…」
 * 这类宿主提示的样子，而本轮输入里根本没有这些文字。它们不是给用户的回答。
 *
 * 只认「从行首开始、不在代码块里」的四种提示块：
 *  - `<system-reminder>` … `</system-reminder>`
 *  - 以 `Bypass permissions mode is active. Tool approval prompts are disabled` 开头的一行
 *  - 以 `Auto mode still active (see full instructions` 开头的一行
 *  - 以 `Plugin <id> provides skills (cindy-plugin-` 开头的一行
 *
 * 单行提示只认实际出现过的提示原句开头，不认「Auto mode is active」这类普通说法；
 * 句子中间提到、行内代码或代码块里引用这些文字都不算。
 */

const REMINDER_OPEN = '<system-reminder>';
const REMINDER_CLOSE = '</system-reminder>';
const LINE_MARKER_PREFIXES = [
  'Bypass permissions mode is active. Tool approval prompts are disabled',
  'Auto mode still active (see full instructions',
];
const PLUGIN_LINE_HEAD = 'Plugin ';
const PLUGIN_LINE_TAIL = ' provides skills (cindy-plugin-';
const PLUGIN_LINE = /^Plugin \S+ provides skills \(cindy-plugin-/;
const NEEDLES = [REMINDER_OPEN, ...LINE_MARKER_PREFIXES, PLUGIN_LINE_TAIL];

/** 流式时最多为一个未闭合的 `<system-reminder>` / 一行候选提示扣住多少字符。 */
const MAX_HELD_REMINDER = 4000;
const MAX_HELD_LINE = 400;
/**
 * 去掉开头提示块后，剩余部分里提示块占非空白字符的比例达到它，整条视为假提示
 * （例：一小段编造的「规则」后面跟着插件提示和 `<system-reminder>`）。
 */
const WHOLE_ECHO_RATIO = 0.75;

type MarkerMatch = { kind: 'complete'; end: number } | { kind: 'partial' } | null;

function isLineMarker(line: string): boolean {
  return LINE_MARKER_PREFIXES.some((prefix) => line.startsWith(prefix)) || PLUGIN_LINE.test(line);
}

function couldBecomeLineMarker(line: string): boolean {
  if (line.length > MAX_HELD_LINE) return false;
  if (isLineMarker(line)) return true;
  if (LINE_MARKER_PREFIXES.some((prefix) => prefix.startsWith(line))) return true;
  if (PLUGIN_LINE_HEAD.startsWith(line)) return true;
  if (!line.startsWith(PLUGIN_LINE_HEAD)) return false;
  const rest = line.slice(PLUGIN_LINE_HEAD.length);
  const space = rest.search(/\s/);
  if (space === -1) return true; // 插件 id 还没写完
  if (space === 0) return false;
  return PLUGIN_LINE_TAIL.startsWith(rest.slice(space));
}

/**
 * 判断 `index` 处（调用方保证是行首）是不是一个提示块。`final` 表示文本已完整：
 * 文本结尾算作行尾，未闭合的 `<system-reminder>` 不算提示块；流式时它们是 partial。
 */
function matchMarkerAt(text: string, index: number, final: boolean): MarkerMatch {
  const rest = text.length - index;
  if (text.startsWith(REMINDER_OPEN, index)) {
    const close = text.indexOf(REMINDER_CLOSE, index + REMINDER_OPEN.length);
    if (close !== -1) return { kind: 'complete', end: close + REMINDER_CLOSE.length };
    return !final && rest <= MAX_HELD_REMINDER ? { kind: 'partial' } : null;
  }
  if (!final && rest < REMINDER_OPEN.length && REMINDER_OPEN.startsWith(text.slice(index))) {
    return { kind: 'partial' };
  }
  const lineEnd = text.indexOf('\n', index);
  const line = lineEnd === -1 ? text.slice(index) : text.slice(index, lineEnd);
  if (lineEnd !== -1 || final) {
    return isLineMarker(line) ? { kind: 'complete', end: lineEnd === -1 ? text.length : lineEnd } : null;
  }
  return couldBecomeLineMarker(line) ? { kind: 'partial' } : null;
}

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && (text[i] ?? '').trim() === '') i += 1;
  return i;
}

/** 从文本开头连续吃掉空白和提示块。`pending` 表示流式时结尾还可能是提示块的一部分。 */
function scanLeadingEcho(text: string, final: boolean): { end: number; markers: number; pending: boolean } {
  let i = 0;
  let markers = 0;
  for (;;) {
    i = skipWhitespace(text, i);
    if (i === text.length) return { end: i, markers, pending: !final };
    const match = matchMarkerAt(text, i, final);
    if (match?.kind === 'complete') {
      i = match.end;
      markers += 1;
      continue;
    }
    return { end: i, markers, pending: match?.kind === 'partial' };
  }
}

function countNonWhitespace(text: string): number {
  let count = 0;
  for (const ch of text) if (ch.trim() !== '') count += 1;
  return count;
}

/** 整条文本里，代码块之外、行首开始的提示块共占多少非空白字符。 */
function countEchoChars(text: string): number {
  let echoChars = 0;
  let inFence = false;
  let i = 0;
  while (i < text.length) {
    const lineEnd = text.indexOf('\n', i);
    const next = lineEnd === -1 ? text.length : lineEnd + 1;
    const line = text.slice(i, lineEnd === -1 ? text.length : lineEnd).trimStart();
    if (line.startsWith('```') || line.startsWith('~~~')) {
      inFence = !inFence;
      i = next;
      continue;
    }
    if (!inFence) {
      const match = matchMarkerAt(text, i, true);
      if (match?.kind === 'complete') {
        echoChars += countNonWhitespace(text.slice(i, match.end));
        const after = text.indexOf('\n', match.end);
        i = after === -1 ? text.length : after + 1;
        continue;
      }
    }
    i = next;
  }
  return echoChars;
}

function mayContainEcho(text: string): boolean {
  return NEEDLES.some((needle) => text.includes(needle));
}

/**
 * 去掉完整回复里的假提示：
 *  - 开头连续的提示块一律去掉（流式扣留与这里同一口径）；
 *  - 剩下的部分为空，或其中的提示块占非空白字符 ≥ 75% → 返回 ''，整条视为假提示；
 *  - 其余情况返回剩下的部分（正文之间出现的提示块可能是正常讨论，不动）。
 */
export function stripHarnessReminderEcho(text: string): string {
  if (!mayContainEcho(text)) return text;
  const leading = scanLeadingEcho(text, true);
  const rest = leading.markers > 0 ? text.slice(leading.end) : text;
  if (leading.markers > 0 && rest.length === 0) return '';
  const total = countNonWhitespace(rest);
  if (total > 0 && countEchoChars(rest) / total >= WHOLE_ECHO_RATIO) return '';
  return rest;
}

export interface HarnessReminderEchoHold {
  echoPending?: string;
  echoSettled?: boolean;
  /** 本块开头的提示块已在流式时扣下丢掉（放出去的文字里没有它们）。 */
  echoDropped?: boolean;
}

/**
 * 流式 delta 的扣留：一个 text block 开头还可能是提示块时先扣住，确认是提示块就丢掉，
 * 确认不是就原样放行；开头一旦出现正常内容，本块后续 delta 不再检查。
 * 返回本次可以继续往下传的文本（可能为 ''）。`hold` 每个 text block 一份。
 */
export function holdHarnessReminderEchoDelta(hold: HarnessReminderEchoHold, delta: string): string {
  if (hold.echoSettled) return delta;
  const combined = (hold.echoPending ?? '') + delta;
  const leading = scanLeadingEcho(combined, false);
  if (leading.pending) {
    hold.echoPending = combined;
    return '';
  }
  hold.echoSettled = true;
  hold.echoPending = '';
  if (leading.markers > 0) hold.echoDropped = true;
  return leading.markers > 0 ? combined.slice(leading.end) : combined;
}
