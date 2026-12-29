export interface ToolOutputText {
  text: string;
  complete: boolean;
}

const SKILL_FILE_RE = /SKILL\.md/i;
const ESCAPED_FRONTMATTER_NAME_RE = /\\n\s*name:/;
const TRUNCATED_OUTPUT_RE = new RegExp([
  String.raw`\d+ (?:tokens|chars) truncated`,
  String.raw`Warning: truncated output \(original token count`,
  String.raw`\[\d+ more lines in file\. Use offset=`,
  String.raw`\[Showing lines \d+-\d+ of \d+`,
  String.raw`\[tool result truncated:`,
].join('|'));
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0', '\n': '',
};

export function isTruncatedToolOutput(text: string): boolean {
  return TRUNCATED_OUTPUT_RE.test(text);
}

export function stringLiteralsInScript(source: string): string[] {
  const literals: string[] = [];
  let index = 0;
  while (index < source.length) {
    const quote = source[index];
    if (quote === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      const terminator = source[index + 1] === '/' ? '\n' : '*/';
      const end = source.indexOf(terminator, index + 2);
      if (end < 0) break;
      index = end + terminator.length;
      continue;
    }
    index += 1;
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    let value = '';
    while (index < source.length && source[index] !== quote) {
      if (source[index] !== '\\') {
        value += source[index];
        index += 1;
        continue;
      }
      const unicode = /^\\(?:u([0-9a-f]{4})|x([0-9a-f]{2}))/i.exec(source.slice(index, index + 6));
      const escaped = source[index + 1] ?? '';
      value += unicode
        ? String.fromCharCode(Number.parseInt(unicode[1] ?? unicode[2], 16))
        : SIMPLE_ESCAPES[escaped] ?? escaped;
      index += unicode?.[0].length ?? 2;
    }
    index += 1;
    literals.push(value);
  }
  return literals;
}

export function commandTextsFromToolInput(input: Record<string, unknown>): string[] {
  const command = input.command ?? input.cmd;
  if (typeof command === 'string') return [command];
  if (Array.isArray(command)) return command.filter((part): part is string => typeof part === 'string');
  const script = input.script;
  return typeof script === 'string' && SKILL_FILE_RE.test(script) ? stringLiteralsInScript(script) : [];
}

export function skillFilePathsInCommand(command: string): string[] {
  if (!SKILL_FILE_RE.test(command)) return [];
  const paths: string[] = [];
  for (const match of command.matchAll(/'([^']*SKILL\.md)'|"([^"]*SKILL\.md)"|([^\s;"']*SKILL\.md)/gi)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    if (raw) paths.push(raw.trim());
  }
  return paths;
}

export function codexToolOutputText(output: unknown): ToolOutputText {
  const blocks = (Array.isArray(output) ? output : [output]).map((block) => decodeSerializedText(blockText(block)));
  const text = blocks.map((block) => block.text).join('\n');
  return { text, complete: blocks.every((block) => block.complete) && !isTruncatedToolOutput(text) };
}

export function runningScriptCellId(text: string): string | null {
  return /^Script running with cell ID (\S+)/.exec(text)?.[1] ?? null;
}

function blockText(block: unknown): string {
  if (typeof block === 'string') return block;
  if (typeof block !== 'object' || block === null) return '';
  const text = (block as { text?: unknown }).text;
  return typeof text === 'string' ? text : '';
}

function decodeSerializedText(text: string): ToolOutputText {
  if (!ESCAPED_FRONTMATTER_NAME_RE.test(text)) return { text, complete: true };
  try {
    return { text: nestedStrings(JSON.parse(text)).join('\n'), complete: true };
  } catch {
    return {
      text: text.replace(/\\r?\\n|\\n/g, '\n').replace(/\\(["\\])/g, '$1').replace(/"---\n/g, '"\n---\n'),
      complete: false,
    };
  }
}

function nestedStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(nestedStrings);
}
