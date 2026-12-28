export type ParsedShellInputRedirections = {
  command: string;
  targets: string[];
  targetPrefixes: string[];
  targetMayExpand: boolean[];
  hasUnresolvedTarget: boolean;
};

export function dollarQuoteEnd(command: string, start: number): number {
  if (command[start] !== '$') return start;
  if (command[start + 1] === '$') return start + 2;
  if (command[start + 1] !== "'") return start;
  let cursor = start + 2;
  while (cursor < command.length && command[cursor] !== "'") cursor += command[cursor] === '\\' ? 2 : 1;
  return Math.min(cursor + 1, command.length);
}

export type ShellQuoteOptions = { powerShellQuotes?: boolean };

type DollarQuoteReading = 'bash' | 'zsh' | 'literal';

function rewriteDollarQuotes(command: string, reading: DollarQuoteReading, opts?: ShellQuoteOptions): string {
  if (!/\$'[^']*\\'/.test(command)) return command;
  let out = '';
  let quote: "'" | '"' | null = null;
  let index = 0;
  while (index < command.length) {
    const char = command[index];
    let end = index + 1;
    if (quote !== "'" && char === '\\') {
      end = index + 2;
    } else if (opts?.powerShellQuotes && quote === '"' && char.charCodeAt(0) === 96) {
      end = index + 2;
    } else if (quote !== null && char === quote) {
      quote = null;
    } else if (quote === null && (char === "'" || char === '"')) {
      quote = char;
    } else if (quote === null && char === '#' && (index === 0 || /[\s;|&(]/.test(command[index - 1]))) {
      const newline = command.indexOf('\n', index);
      end = newline < 0 ? command.length : newline;
    } else if (reading === 'literal') {
      if (quote !== "'" && char === '$' && command[end] === "'") out += '\\';
    } else if (quote === null && char === '$' && (reading === 'bash' || command[end] === "'")) {
      end = Math.max(end, dollarQuoteEnd(command, index));
      if (command[index + 1] === "'") {
        out += command.slice(index, end)
          .replace(/\\([\s\S])/g, (escape, escaped: string) => (escaped === "'" ? '\\x27' : escape));
        index = end;
        continue;
      }
    }
    out += command.slice(index, end);
    index = end;
  }
  return out;
}

export function normalizeDollarQuotes(command: string, opts?: ShellQuoteOptions): string {
  return rewriteDollarQuotes(command, 'bash', opts);
}

export function undecodedShellText(): string {
  return '$CINDY_UNDECODED_TEXT';
}

function decodeShellQuotes(command: string): string {
  const escapes = new Map([
    ['n', '\n'], ['t', '\t'], ['r', '\r'], ['a', '\x07'], ['b', '\b'], ['e', '\x1b'], ['E', '\x1b'], ['f', '\f'],
    ['v', '\v'], ['\\', '\\'], ["'", "'"], ['x27', "'"], ['"', '"'], ['?', '?'],
  ]);
  const wrap = (text: string, quote: string): string => quote + text + quote;
  const mentionsShell = /sh/i.test(command.replace(/['"\\]/g, ''));
  const spans = /\\[\s\S]|\$\$|'[^']*'?|(\$?)"((?:[^"\\]|\\[\s\S])*)"?|\$'((?:[^'\\]|\\[\s\S])*)'?|(?<![^\s;|&(])#[^\n]*/g;
  return command.replace(spans, (span, dollar?: string, double?: string, ansi?: string) => {
    if (ansi !== undefined) {
      let readable = true;
      const text = ansi.replace(/\\(x27|[\s\S])/g, (_escape, name: string) => {
        const value = escapes.get(name);
        readable &&= value !== undefined;
        return value ?? '';
      });
      if (!readable) return wrap(undecodedShellText(), '"');
      return text.split("'").map((part) => wrap(part, "'")).join(wrap("'", '"'));
    }
    if (double === undefined) return span;
    const text = span.slice(dollar?.length ?? 0);
    if (!mentionsShell) return text;
    return text.replace(/\\([\s\S])/g, (escape, char: string) => {
      if (char === '\n') return '';
      return char === '$' || char === '"' || char === '\\' || char.charCodeAt(0) === 96 ? wrap(wrap(char, "'"), '"') : escape;
    });
  });
}

export function alternateDollarQuoteReadings(command: string, opts?: ShellQuoteOptions): string[] {
  const primary = normalizeDollarQuotes(command, opts);
  const readings = new Set([
    rewriteDollarQuotes(command, 'zsh', opts),
    rewriteDollarQuotes(command, 'literal', opts),
    decodeShellQuotes(command),
  ]);
  readings.delete(primary);
  readings.delete(command);
  return [...readings];
}

export function readShellRedirectionTarget(
  command: string,
  start: number,
): { target: string; end: number; unresolved: boolean; mayExpand: boolean } {
  let target = '';
  let quote: "'" | '"' | null = null;
  let unresolved = false;
  let mayExpand = false;
  let cursor = start;
  while (cursor < command.length) {
    const char = command[cursor];
    if (quote) {
      if (char === quote) {
        quote = null;
        cursor += 1;
        continue;
      }
      if (char === '\\' && quote === '"' && cursor + 1 < command.length) {
        const escaped = command[cursor + 1];
        if (escaped !== '\n') {
          if (escaped === '$' || escaped.charCodeAt(0) === 96 || escaped === '"' || escaped === '\\') {
            target += escaped;
          } else {
            target += '\\' + escaped;
          }
        }
        cursor += 2;
        continue;
      }
      if (quote === '"' && (char === '$' || char.charCodeAt(0) === 96)) unresolved = true;
      target += char;
      cursor += 1;
      continue;
    }
    if (char === '$' || char.charCodeAt(0) === 96) unresolved = true;
    const dollarEnd = dollarQuoteEnd(command, cursor);
    if (dollarEnd > cursor) {
      target += command.slice(cursor, dollarEnd);
      cursor = dollarEnd;
      continue;
    }
    if (char === '*' || char === '?' || char === '[' || char === '{'
      || (char === '~' && target.length === 0)) mayExpand = true;
    if (char === "'" || char === '"') {
      quote = char;
      cursor += 1;
      continue;
    }
    if (char === '\\' && cursor + 1 < command.length) {
      if (command[cursor + 1] !== '\n') target += command[cursor + 1];
      cursor += 2;
      continue;
    }
    if (/\s/.test(char) || /[;&|()<>]/.test(char)) break;
    target += char;
    cursor += 1;
  }
  return { target, end: cursor, unresolved, mayExpand };
}

export function parseShellInputRedirections(
  command: string,
  stripReadWriteTargets = false,
): ParsedShellInputRedirections {
  const targets: string[] = [];
  const targetPrefixes: string[] = [];
  const targetMayExpand: boolean[] = [];
  let stripped = '';
  let quote: "'" | '"' | null = null;
  let hasUnresolvedTarget = false;

  for (let index = 0; index < command.length;) {
    const char = command[index];
    if (quote) {
      if (char === '\\' && quote === '"' && index + 1 < command.length) {
        if (command[index + 1] !== '\n') stripped += char + command[index + 1];
        index += 2;
        continue;
      }
      stripped += char;
      if (char === quote) quote = null;
      index += 1;
      continue;
    }

    const dollarEnd = dollarQuoteEnd(command, index);
    if (dollarEnd > index) {
      stripped += command.slice(index, dollarEnd);
      index = dollarEnd;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      if (command[index + 1] !== '\n') stripped += char + command[index + 1];
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      stripped += char;
      index += 1;
      continue;
    }
    if (char === '#' && (index === 0 || /[\s;&|()]/.test(command[index - 1] ?? ''))) {
      const newline = command.indexOf('\n', index);
      if (newline < 0) break;
      stripped += '\n';
      index = newline + 1;
      continue;
    }
    if (char !== '<') {
      stripped += char;
      index += 1;
      continue;
    }

    const next = command[index + 1];
    if (next === '<') {
      let end = index + 2;
      while (command[end] === '<') end += 1;
      stripped += command.slice(index, end);
      index = end;
      continue;
    }
    if (next === '>') {
      let cursor = index + 2;
      while (/\s/.test(command[cursor] ?? '')) cursor += 1;
      const parsedTarget = readShellRedirectionTarget(command, cursor);
      if (!parsedTarget.target || parsedTarget.unresolved) {
        hasUnresolvedTarget = true;
      } else {
        targets.push(parsedTarget.target);
        targetPrefixes.push(stripped);
        targetMayExpand.push(parsedTarget.mayExpand);
      }
      if (stripReadWriteTargets && parsedTarget.target && !parsedTarget.unresolved) {
        stripped = stripped.replace(/(^|[\s;&|(){}])\d+$/, '$1') + ' ';
      } else {
        stripped += command.slice(index, parsedTarget.end);
      }
      index = parsedTarget.end;
      continue;
    }
    if (next === '&' || next === '(') {
      stripped += char + next;
      index += 2;
      continue;
    }

    let cursor = index + 1;
    while (/\s/.test(command[cursor] ?? '')) cursor += 1;
    const parsedTarget = readShellRedirectionTarget(command, cursor);
    if (!parsedTarget.target || parsedTarget.unresolved) {
      hasUnresolvedTarget = true;
      stripped += command.slice(index, parsedTarget.end);
    } else {
      targets.push(parsedTarget.target);
      targetPrefixes.push(stripped);
      targetMayExpand.push(parsedTarget.mayExpand);
      stripped += ' ';
    }
    index = parsedTarget.end;
  }

  return { command: stripped, targets, targetPrefixes, targetMayExpand, hasUnresolvedTarget };
}

export function shellInputRedirectionParserSource(): string {
  const embedded = {
    readShellRedirectionTarget,
    parseShellInputRedirections,
    dollarQuoteEnd,
    rewriteDollarQuotes,
    normalizeDollarQuotes,
    undecodedShellText,
    decodeShellQuotes,
    alternateDollarQuoteReadings,
  };
  const entries = Object.entries(embedded);
  if (entries.some(([, helper]) => !helper.name)) {
    throw new Error('Shell input redirection parser names are unavailable');
  }
  return [
    ...entries.map(([, helper]) => helper.toString()),
    ...entries.filter(([name, helper]) => helper.name !== name)
      .map(([name, helper]) => `const ${name} = ${helper.name};`),
  ].join('\n');
}
