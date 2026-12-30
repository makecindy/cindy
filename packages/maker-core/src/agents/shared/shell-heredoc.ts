export interface HeredocSpec {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  unresolved?: boolean;
  endIndex: number;
}

export interface ConsumedHeredoc {
  body: string;
  terminated: boolean;
  nextIndex: number;
}

export interface PreprocessedShellHeredocs {
  command: string;
  hasHeredoc: boolean;
  unterminatedHeredoc: boolean;
  chunks: string[];
}

const MAX_HEREDOC_DEPTH = 6;

const HEREDOC_PURE_DATA_CONSUMERS: ReadonlySet<string> = new Set([
  'cat', 'tee', 'head', 'tail', 'wc', 'tr', 'cut', 'uniq',
  'base64', 'shasum', 'sha256sum', 'md5', 'md5sum',
]);

const SYSTEM_BIN_PREFIX = /^\/(?:usr\/)?bin\//;

const SHELL_REDEFINITION_RE =
  /(?:^|[ \t\r\n;|&({])(?:function[ \t]+[^ \t\r\n;|&()]+|[^ \t\r\n;|&()]+[ \t]*\([ \t]*\)|alias(?=[ \t]|$))/;

function isShellBlankOrNewline(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isWordStartDelimiter(ch: string): boolean {
  return isShellBlankOrNewline(ch) || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')';
}

function skipDollarSingleQuote(source: string, start: number): number {
  if (source[start] !== '$') return start;
  if (source[start + 1] === '$') return start + 2;
  if (source[start + 1] !== "'") return start;
  let cursor = start + 2;
  while (cursor < source.length && source[cursor] !== "'") {
    cursor += source[cursor] === '\\' ? 2 : 1;
  }
  return Math.min(cursor + 1, source.length);
}

function skipDollarQuotedOnLine(source: string, start: number): { end: number; closed: boolean } {
  const quote = source[start + 1];
  if (source[start] !== '$' || (quote !== "'" && quote !== '"')) return { end: start, closed: false };
  let cursor = start + 2;
  while (cursor < source.length && source[cursor] !== quote) {
    if (source[cursor] === '\n' || source[cursor] === '\r') return { end: cursor, closed: false };
    cursor += source[cursor] === '\\' && source[cursor + 1] !== '\n' && source[cursor + 1] !== '\r' ? 2 : 1;
  }
  if (cursor < source.length && source[cursor] === quote) {
    return { end: cursor + 1, closed: true };
  }
  return { end: cursor, closed: false };
}

function skipBalancedOnLine(
  source: string,
  start: number,
  open: '(' | '{',
  close: ')' | '}',
): { end: number; closed: boolean } {
  let cursor = start;
  let depth = 1;
  let quote: "'" | '"' | null = null;
  while (cursor < source.length && depth > 0) {
    const ch = source[cursor]!;
    if (ch === '\n' || ch === '\r') return { end: cursor, closed: false };
    if (ch === '\\' && quote !== "'" && cursor + 1 < source.length && source[cursor + 1] !== '\n' && source[cursor + 1] !== '\r') {
      cursor += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      cursor += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cursor += 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) depth -= 1;
    cursor += 1;
  }
  return { end: cursor, closed: depth === 0 };
}

function skipBacktickOnLine(source: string, start: number): { end: number; closed: boolean } {
  let cursor = start + 1;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (ch === '\n' || ch === '\r') return { end: cursor, closed: false };
    if (ch === '\\' && cursor + 1 < source.length && source[cursor + 1] !== '\n' && source[cursor + 1] !== '\r') {
      cursor += 2;
      continue;
    }
    if (ch === '`') return { end: cursor + 1, closed: true };
    cursor += 1;
  }
  return { end: cursor, closed: false };
}

export function parseHeredocOperator(source: string, index: number): HeredocSpec | null {
  if (source[index] !== '<' || source[index + 1] !== '<' || source[index + 2] === '<') return null;
  let cursor = index + 2;
  const stripTabs = source[cursor] === '-';
  if (stripTabs) cursor += 1;
  const spaceStart = cursor;
  while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) {
    cursor += 1;
  }
  const skippedSpace = cursor > spaceStart;
  let delimiter = '';
  let quoted = false;
  let unresolved = false;
  let sawToken = false;
  let delimQuote: "'" | '"' | null = null;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (delimQuote !== null) {
      if (delimQuote === '"' && ch === '\\' && cursor + 1 < source.length) {
        const next = source[cursor + 1]!;
        if (next === '\n') {
          cursor += 2;
          continue;
        }
        if (next === '\r' && source[cursor + 2] === '\n') {
          cursor += 3;
          continue;
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          delimiter += next;
        } else {
          delimiter += ch + next;
        }
        cursor += 2;
        continue;
      }
      if (ch === delimQuote) {
        delimQuote = null;
        cursor += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') return null;
      delimiter += ch;
      cursor += 1;
      continue;
    }
    if (!sawToken && skippedSpace && ch === '#') break;
    if (ch === '$' && (source[cursor + 1] === "'" || source[cursor + 1] === '"')) {
      quoted = true;
      unresolved = true;
      sawToken = true;
      const skipped = skipDollarQuotedOnLine(source, cursor);
      if (!skipped.closed) {
        return { delimiter: '', stripTabs, quoted: true, unresolved: true, endIndex: skipped.end - 1 };
      }
      cursor = skipped.end;
      continue;
    }
    if (ch === '$' && (source[cursor + 1] === '(' || source[cursor + 1] === '{')) {
      unresolved = true;
      sawToken = true;
      const open = source[cursor + 1] as '(' | '{';
      const close = open === '(' ? ')' : '}';
      const skipped = skipBalancedOnLine(source, cursor + 2, open, close);
      if (!skipped.closed) {
        return { delimiter: '', stripTabs, quoted, unresolved: true, endIndex: skipped.end - 1 };
      }
      cursor = skipped.end;
      continue;
    }
    if (ch === '`') {
      unresolved = true;
      sawToken = true;
      const skipped = skipBacktickOnLine(source, cursor);
      if (!skipped.closed) {
        return { delimiter: '', stripTabs, quoted, unresolved: true, endIndex: skipped.end - 1 };
      }
      cursor = skipped.end;
      continue;
    }
    if (ch === '\\' && cursor + 1 < source.length) {
      const next = source[cursor + 1]!;
      if (next === '\n') {
        cursor += 2;
        continue;
      }
      if (next === '\r' && source[cursor + 2] === '\n') {
        cursor += 3;
        continue;
      }
      quoted = true;
      sawToken = true;
      delimiter += next;
      cursor += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      sawToken = true;
      delimQuote = ch;
      cursor += 1;
      continue;
    }
    if (isShellBlankOrNewline(ch) || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '<' || ch === '>') {
      break;
    }
    sawToken = true;
    delimiter += ch;
    cursor += 1;
  }
  if (delimQuote !== null || !sawToken) return null;
  return {
    delimiter,
    stripTabs,
    quoted,
    ...(unresolved ? { unresolved: true } : {}),
    endIndex: cursor - 1,
  };
}

function hasUnescapedTrailingBackslash(line: string): boolean {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i -= 1) count += 1;
  return count % 2 === 1;
}

function stripLeadingTabs(line: string, stripTabs: boolean): string {
  if (!stripTabs) return line;
  let start = 0;
  while (start < line.length && line[start] === '\t') start += 1;
  return line.slice(start);
}

export function consumeHeredocLines(
  source: string,
  bodyStart: number,
  delimiter: string,
  stripTabs: boolean,
  quoted = true,
): ConsumedHeredoc {
  let cursor = bodyStart;
  while (cursor < source.length) {
    const logicalStart = cursor;
    let logicalLine = '';
    let nl = -1;
    let isFirstPhysicalLine = true;
    while (cursor < source.length) {
      nl = source.indexOf('\n', cursor);
      const lineEnd = nl >= 0 ? nl : source.length;
      let line = source.slice(cursor, lineEnd);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!isFirstPhysicalLine && stripLeadingTabs(line, stripTabs) === delimiter) {
        return {
          body: source.slice(bodyStart),
          terminated: false,
          nextIndex: source.length - 1,
        };
      }
      if (isFirstPhysicalLine) {
        line = stripLeadingTabs(line, stripTabs);
        isFirstPhysicalLine = false;
      }
      if (!quoted && nl >= 0 && hasUnescapedTrailingBackslash(line)) {
        logicalLine += line.slice(0, -1);
        cursor = nl + 1;
        continue;
      }
      logicalLine += line;
      break;
    }
    if (logicalLine === delimiter) {
      return {
        body: source.slice(bodyStart, logicalStart),
        terminated: true,
        nextIndex: nl >= 0 ? nl : source.length - 1,
      };
    }
    if (nl < 0) break;
    cursor = nl + 1;
  }
  return {
    body: source.slice(bodyStart),
    terminated: false,
    nextIndex: source.length - 1,
  };
}

function findClosingBacktick(source: string, openIndex: number): number {
  for (let i = openIndex + 1; i < source.length; i += 1) {
    if (source[i] === '\\') {
      i += 1;
      continue;
    }
    if (source[i] === '`') return i;
  }
  return -1;
}

interface ParenFrame {
  quote: "'" | '"' | null;
  atWordStart: boolean;
  inArithmetic: boolean;
  closeChar: ')' | '}';
  inDoubleQuotes: boolean;
}

export function findMatchingCommandSubClose(source: string, openParenIndex: number): number {
  const inArithmetic = source[openParenIndex + 1] === '(';
  const frames: ParenFrame[] = [{
    quote: null,
    atWordStart: true,
    inArithmetic,
    closeChar: ')',
    inDoubleQuotes: false,
  }];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean; quoted: boolean }> = [];
  for (let i = openParenIndex + 1; i < source.length; i += 1) {
    const frame = frames[frames.length - 1]!;
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '\\' && frame.quote !== "'") {
      if (next === '\r' && source[i + 2] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      frame.atWordStart = false;
      continue;
    }
    if (frame.quote === "'") {
      if (ch === "'") {
        frame.quote = null;
        frame.atWordStart = false;
      }
      continue;
    }
    if (frame.quote === '"') {
      if (ch === '"') {
        frame.quote = null;
        frame.atWordStart = false;
      } else if (ch === '$' && next === '$') {
        i += 1;
      } else if (ch === '$' && next === '(') {
        frames.push({
          quote: null,
          atWordStart: true,
          inArithmetic: source[i + 2] === '(',
          closeChar: ')',
          inDoubleQuotes: false,
        });
        i += 1;
      } else if (ch === '$' && next === '{') {
        frames.push({
          quote: null,
          atWordStart: false,
          inArithmetic: false,
          closeChar: '}',
          inDoubleQuotes: true,
        });
        i += 1;
      } else if (ch === '`') {
        const btEnd = findClosingBacktick(source, i);
        if (btEnd < 0) return -1;
        i = btEnd;
      }
      continue;
    }
    if (ch === '$' && next === '$') {
      i += 1;
      frame.atWordStart = false;
      continue;
    }
    if (!frame.inDoubleQuotes && ch === '$' && next === "'") {
      const end = skipDollarSingleQuote(source, i);
      i = end - 1;
      frame.atWordStart = false;
      continue;
    }
    if (ch === '$' && next === '{') {
      frames.push({
        quote: null,
        atWordStart: false,
        inArithmetic: false,
        closeChar: '}',
        inDoubleQuotes: frame.inDoubleQuotes,
      });
      i += 1;
      continue;
    }
    if (ch === '$' && next === '(') {
      frames.push({
        quote: null,
        atWordStart: true,
        inArithmetic: source[i + 2] === '(',
        closeChar: ')',
        inDoubleQuotes: false,
      });
      i += 1;
      continue;
    }
    if (frame.closeChar === ')' && ch === '#' && frame.atWordStart) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i += 1;
      continue;
    }
    if (frame.closeChar === ')' && ch === '<' && next === '<' && source[i + 2] === '<') {
      let end = i + 2;
      while (source[end + 1] === '<') end += 1;
      i = end;
      frame.atWordStart = false;
      continue;
    }
    if (frame.closeChar === ')' && !frame.inArithmetic && ch === '<' && next === '<' && source[i + 2] !== '<') {
      const spec = parseHeredocOperator(source, i);
      if (spec) {
        if (spec.unresolved) return -1;
        pendingHeredocs.push({ delimiter: spec.delimiter, stripTabs: spec.stripTabs, quoted: spec.quoted });
        i = spec.endIndex;
        frame.atWordStart = false;
        continue;
      }
    }
    if (ch === '\n' && pendingHeredocs.length > 0) {
      if (frame.closeChar !== ')') return -1;
      let bodyCursor = i + 1;
      for (const hd of pendingHeredocs) {
        const consumed = consumeHeredocLines(source, bodyCursor, hd.delimiter, hd.stripTabs, hd.quoted);
        if (!consumed.terminated) return -1;
        i = consumed.nextIndex;
        bodyCursor = consumed.nextIndex + 1;
      }
      pendingHeredocs.length = 0;
      frame.atWordStart = true;
      continue;
    }
    if (ch === '"' || (ch === "'" && !frame.inDoubleQuotes)) {
      frame.quote = ch;
      frame.atWordStart = false;
      continue;
    }
    if (ch === '`') {
      const btEnd = findClosingBacktick(source, i);
      if (btEnd < 0) return -1;
      i = btEnd;
      frame.atWordStart = false;
      continue;
    }
    if (frame.closeChar === ')' && !frame.inArithmetic && frame.atWordStart && ch === 'c' && source.startsWith('case', i)) {
      const after = source[i + 4];
      if (after === undefined || isWordStartDelimiter(after)) return -1;
    }
    if (frame.closeChar === ')' && ch === '(') {
      frames.push({
        quote: null,
        atWordStart: true,
        inArithmetic: frame.inArithmetic || (frame.atWordStart && next === '('),
        closeChar: ')',
        inDoubleQuotes: false,
      });
      continue;
    }
    if (ch === frame.closeChar) {
      frames.pop();
      if (frames.length === 0) return i;
      frames[frames.length - 1]!.atWordStart = frame.closeChar === ')';
      continue;
    }
    frame.atWordStart = isWordStartDelimiter(ch);
  }
  return -1;
}

function joinUnquotedBodyContinuations(body: string): string {
  if (!body.includes('\\\n') && !body.includes('\\\r\n')) return body;
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\') {
      const next = body[i + 1];
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && body[i + 2] === '\n') {
        i += 2;
        continue;
      }
      out += ch + (next ?? '');
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function rewriteUnquotedHeredocSubstitutions(
  body: string,
  transform: (inner: string) => string,
): string {
  const normalized = joinUnquotedBodyContinuations(body);
  let out = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const next = normalized[i + 1];
    if (ch === '\\') {
      out += ch + (next ?? '');
      i += 1;
      continue;
    }
    if (ch === '$' && next === '(') {
      const end = findMatchingCommandSubClose(normalized, i + 1);
      if (end > i + 1) {
        out += `$(${transform(normalized.slice(i + 2, end))})`;
        i = end;
        continue;
      }
      out += `$(${transform(normalized.slice(i + 2))})`;
      break;
    }
    if (ch === '`') {
      const end = findClosingBacktick(normalized, i);
      if (end > i) {
        out += `\`${transform(normalized.slice(i + 1, end))}\``;
        i = end;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function extractHeredocSubstitutions(body: string): string[] {
  const normalized = joinUnquotedBodyContinuations(body);
  const subs: string[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const next = normalized[i + 1];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && next === '(') {
      const end = findMatchingCommandSubClose(normalized, i + 1);
      if (end > i + 1) {
        const inner = normalized.slice(i + 2, end);
        if (inner.trim().length > 0) subs.push(inner);
        i = end;
      } else {
        const rest = normalized.slice(i + 2);
        if (rest.trim().length > 0) subs.push(rest);
        break;
      }
      continue;
    }
    if (ch === '`') {
      const end = findClosingBacktick(normalized, i);
      if (end > i) {
        const inner = normalized.slice(i + 1, end).replace(/\\([`$\\])/g, '$1');
        if (inner.trim().length > 0) subs.push(inner);
        i = end;
      } else {
        const rest = normalized.slice(i + 1).replace(/\\([`$\\])/g, '$1');
        if (rest.trim().length > 0) subs.push(rest);
        break;
      }
    }
  }
  return subs;
}

function isPureDataConsumerHead(token: string): boolean {
  if (/['"\\$`(){}[\]*?~!]/.test(token)) return false;
  if (token.includes('/')) {
    if (!SYSTEM_BIN_PREFIX.test(token) || token.split('/').includes('..')) return false;
  }
  const base = token.slice(token.lastIndexOf('/') + 1).toLowerCase();
  return HEREDOC_PURE_DATA_CONSUMERS.has(base);
}

function stripTrailingLineComment(text: string): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '#' && (i === 0 || isWordStartDelimiter(text[i - 1]!))) {
      return text.slice(0, i);
    }
  }
  return text;
}

function stageIsPureDataConsumer(stage: string): boolean {
  const cleanedStage = stripTrailingLineComment(stage).trim();
  if (!cleanedStage) return false;
  const tokens = cleanedStage.match(
    /(?:\d*|&)?(?:<<<|<<-?|>>?|<>|<)(?:&\d+|&-)?|(?:'[^']*'|"[^"]*"|\\.|[^ \t\r\n<>])+/g,
  );
  if (!tokens) return false;
  let skipNextRedirTarget = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i]!;
    if (skipNextRedirTarget) {
      skipNextRedirTarget = false;
      continue;
    }
    if (/^(?:\d*|&)?(?:<<<|<<-?|>>?|<>|<)(?:&\d+|&-)?$/.test(raw)) {
      if (!/(?:&\d+|&-)$/.test(raw)) skipNextRedirTarget = true;
      continue;
    }
    if (/^[A-Za-z_]\w*=/.test(raw)) continue;
    return isPureDataConsumerHead(raw);
  }
  return false;
}

function pipelineBoundsAt(line: string, targetOffset: number): { start: number; end: number } {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let groupDepth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '{' || ch === '(') { groupDepth += 1; continue; }
    if ((ch === '}' || ch === ')') && groupDepth > 0) { groupDepth -= 1; continue; }
    if (groupDepth > 0) continue;
    const isListBoundary = ch === ';'
      || (ch === '|' && line[i + 1] === '|')
      || (ch === '&' && line[i - 1] !== '|' && line[i - 1] !== '>' && line[i - 1] !== '<' && line[i + 1] !== '>');
    if (!isListBoundary) continue;
    const sepLen = (ch === '|' && line[i + 1] === '|') || (ch === '&' && line[i + 1] === '&') ? 2 : 1;
    if (targetOffset < i) return { start, end: i };
    i += sepLen - 1;
    start = i + 1;
  }
  return { start, end: line.length };
}

export function heredocPipelineConsumesDataOnly(
  headerLine: string,
  offset: number,
  precedingOuter = '',
): boolean {
  const bounds = pipelineBoundsAt(headerLine, offset);
  if (SHELL_REDEFINITION_RE.test(precedingOuter + headerLine.slice(0, bounds.start))) return false;
  const pipeline = headerLine.slice(bounds.start, bounds.end);
  const stages: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < pipeline.length; i += 1) {
    const ch = pipeline[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '{' || ch === '}' || ch === '(' || ch === ')') return false;
    if (ch === '|') {
      stages.push(pipeline.slice(start, i));
      if (pipeline[i + 1] === '&') i += 1;
      start = i + 1;
    }
  }
  stages.push(pipeline.slice(start));
  return stages.length > 0 && stages.every(stageIsPureDataConsumer);
}

export function preprocessShellHeredocs(
  source: string,
  opts?: { powerShellQuotes?: boolean; depth?: number },
): PreprocessedShellHeredocs {
  if (!source.includes('<<')) {
    return { command: source, hasHeredoc: false, unterminatedHeredoc: false, chunks: [source] };
  }
  const depth = opts?.depth ?? 0;
  if (depth >= MAX_HEREDOC_DEPTH) {
    return { command: source, hasHeredoc: true, unterminatedHeredoc: true, chunks: [source] };
  }
  let out = '';
  let quote: "'" | '"' | null = null;
  let atWordStart = true;
  let arithmeticDepth = 0;
  let lineStartInOut = 0;
  let chunkStartInOut = 0;
  let hasHeredoc = false;
  let unterminatedHeredoc = false;
  const chunks: string[] = [];
  const pendingHeredocs: Array<HeredocSpec & { lineOffset: number; outStart: number; outEnd: number }> = [];
  const flushOutChunk = (): void => {
    if (chunkStartInOut < out.length) {
      chunks.push(out.slice(chunkStartInOut));
      chunkStartInOut = out.length;
    }
  };
  const appendInlineSubshell = (target: string[], innerChunks: string[]): void => {
    const nonEmpty = innerChunks.filter((chunk) => chunk.trim().length > 0);
    if (nonEmpty.length > 0) {
      target.push('(', ...nonEmpty, ')');
    }
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== "'" && ch === '\\') {
      if (next === '\r' && source[i + 2] === '\n') {
        out += '\\\r\n';
        i += 2;
        continue;
      }
      out += ch + (next ?? '');
      i += 1;
      if (next !== '\n') atWordStart = false;
      continue;
    }
    if (quote === "'") {
      out += ch;
      if (ch === "'") {
        quote = null;
        atWordStart = false;
      }
      continue;
    }
    if (quote === '"') {
      if (opts?.powerShellQuotes && ch === '`' && i + 1 < source.length) {
        out += ch + source[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '$' && next === '(') {
        const end = findMatchingCommandSubClose(source, i + 1);
        if (end > i + 1) {
          const innerSource = source.slice(i + 2, end);
          if (innerSource.includes('<<')) {
            const inner = preprocessShellHeredocs(innerSource, { ...opts, depth: depth + 1 });
            hasHeredoc ||= inner.hasHeredoc;
            unterminatedHeredoc ||= inner.unterminatedHeredoc;
            out += `$(${inner.command})`;
            if (inner.chunks.length > 1) {
              flushOutChunk();
              appendInlineSubshell(chunks, inner.chunks);
            }
          } else {
            out += source.slice(i, end + 1);
          }
          i = end;
          continue;
        }
      }
      if (ch === '`') {
        const end = findClosingBacktick(source, i);
        if (end > i) {
          out += source.slice(i, end + 1);
          i = end;
          continue;
        }
      }
      out += ch;
      if (ch === '"') {
        quote = null;
        atWordStart = false;
      }
      continue;
    }
    if (ch === '$' && next === '$') {
      out += '$$';
      i += 1;
      atWordStart = false;
      continue;
    }
    if (ch === '$' && next === "'") {
      const end = skipDollarSingleQuote(source, i);
      out += source.slice(i, end);
      i = end - 1;
      atWordStart = false;
      continue;
    }
    if (ch === '#' && atWordStart) {
      const nl = source.indexOf('\n', i);
      if (nl < 0) {
        out += source.slice(i);
        break;
      }
      out += source.slice(i, nl);
      i = nl - 1;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const end = findMatchingCommandSubClose(source, i + 1);
      if (end > i + 1) {
        const innerSource = source.slice(i + 2, end);
        const isArithmetic = ch === '$' && source[i + 2] === '(';
        if (!isArithmetic && innerSource.includes('<<')) {
          const inner = preprocessShellHeredocs(innerSource, { ...opts, depth: depth + 1 });
          hasHeredoc ||= inner.hasHeredoc;
          unterminatedHeredoc ||= inner.unterminatedHeredoc;
          out += `${ch}(${inner.command})`;
          if (inner.chunks.length > 1) {
            flushOutChunk();
            appendInlineSubshell(chunks, inner.chunks);
          }
        } else {
          out += source.slice(i, end + 1);
        }
        i = end;
        atWordStart = false;
        continue;
      }
    }
    if (atWordStart && ch === '(' && next === '(') {
      arithmeticDepth += 1;
      out += '((';
      i += 1;
      atWordStart = false;
      continue;
    }
    if (arithmeticDepth > 0 && ch === ')' && next === ')') {
      arithmeticDepth -= 1;
      out += '))';
      i += 1;
      atWordStart = true;
      continue;
    }
    if (ch === '`') {
      const end = findClosingBacktick(source, i);
      if (end > i) {
        out += source.slice(i, end + 1);
        i = end;
        atWordStart = false;
        continue;
      }
    }
    if (ch === '<' && next === '<' && source[i + 2] === '<') {
      let end = i + 2;
      while (source[end + 1] === '<') end += 1;
      out += source.slice(i, end + 1);
      i = end;
      atWordStart = false;
      continue;
    }
    if (arithmeticDepth === 0 && ch === '<' && next === '<' && source[i + 2] !== '<') {
      const spec = parseHeredocOperator(source, i);
      if (spec) {
        hasHeredoc = true;
        let outStart = out.length;
        let fdStart = out.length;
        while (fdStart > lineStartInOut && /[0-9]/.test(out[fdStart - 1]!)) fdStart -= 1;
        if (fdStart < out.length && (fdStart === lineStartInOut || isWordStartDelimiter(out[fdStart - 1]!))) {
          outStart = fdStart;
        }
        const lineOffset = out.length - lineStartInOut;
        out += source.slice(i, spec.endIndex + 1);
        const outEnd = out.length;
        pendingHeredocs.push({ ...spec, lineOffset, outStart, outEnd });
        i = spec.endIndex;
        atWordStart = false;
        continue;
      }
    }
    if (ch === '\n') {
      const precedingOuter = out.slice(0, lineStartInOut);
      const headerLine = out.slice(lineStartInOut);
      out += '\n';
      atWordStart = true;
      if (pendingHeredocs.length > 0) {
        let bodyCursor = i + 1;
        const blankSpans: Array<{ start: number; end: number }> = [];
        const appended: string[] = [];
        const inlineChunks: string[] = [];
        for (const hd of pendingHeredocs) {
          const consumed = hd.unresolved
            ? { body: source.slice(bodyCursor), terminated: false, nextIndex: source.length - 1 }
            : consumeHeredocLines(source, bodyCursor, hd.delimiter, hd.stripTabs, hd.quoted);
          i = consumed.nextIndex;
          bodyCursor = consumed.nextIndex + 1;
          if (!consumed.terminated) {
            unterminatedHeredoc = true;
            if (consumed.body.length > 0) {
              if (!hd.quoted || hd.unresolved) {
                for (const sub of extractHeredocSubstitutions(consumed.body)) {
                  const inner = preprocessShellHeredocs(sub, { ...opts, depth: depth + 1 });
                  if (inner.chunks.length > 1) {
                    appendInlineSubshell(inlineChunks, inner.chunks);
                  } else {
                    appended.push(`( ${inner.command}\n)\n`);
                  }
                }
              }
              for (const line of consumed.body.split(/\r?\n/)) {
                if (line.trim().length > 0) inlineChunks.push(line);
              }
            }
            continue;
          }
          blankSpans.push({ start: hd.outStart, end: hd.outEnd });
          if (!heredocPipelineConsumesDataOnly(headerLine, hd.lineOffset, precedingOuter)) {
            const bodyForInspection = hd.quoted ? consumed.body : joinUnquotedBodyContinuations(consumed.body);
            const inner = preprocessShellHeredocs(bodyForInspection, { ...opts, depth: depth + 1 });
            unterminatedHeredoc ||= inner.unterminatedHeredoc;
            appendInlineSubshell(inlineChunks, inner.chunks);
          } else if (!hd.quoted) {
            for (const sub of extractHeredocSubstitutions(consumed.body)) {
              const inner = preprocessShellHeredocs(sub, { ...opts, depth: depth + 1 });
              unterminatedHeredoc ||= inner.unterminatedHeredoc;
              if (inner.chunks.length > 1) {
                appendInlineSubshell(inlineChunks, inner.chunks);
              } else {
                appended.push(`( ${inner.command}\n)\n`);
              }
            }
          }
        }
        for (let s = blankSpans.length - 1; s >= 0; s -= 1) {
          const span = blankSpans[s]!;
          out = `${out.slice(0, span.start)} ${out.slice(span.end)}`;
        }
        if (appended.length > 0) out += appended.join('');
        if (inlineChunks.length > 0) {
          flushOutChunk();
          chunks.push(...inlineChunks);
        }
        pendingHeredocs.length = 0;
      }
      lineStartInOut = out.length;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      atWordStart = false;
      continue;
    }
    out += ch;
    atWordStart = isWordStartDelimiter(ch);
  }
  if (pendingHeredocs.length > 0) unterminatedHeredoc = true;
  flushOutChunk();
  return { command: out, hasHeredoc, unterminatedHeredoc, chunks };
}
