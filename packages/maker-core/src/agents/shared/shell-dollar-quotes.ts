import { dollarQuoteEnd } from './shell-input-redirections.js';

export { dollarQuoteEnd } from './shell-input-redirections.js';

export type ShellQuoteOptions = { powerShellQuotes?: boolean };

type DollarQuoteReading = 'bash' | 'zsh' | 'literal';

const ESCAPED_APOSTROPHE_IN_DOLLAR_QUOTE = /\$'[^']*\\'/;

function rewriteDollarQuotes(command: string, reading: DollarQuoteReading, opts?: ShellQuoteOptions): string {
  if (!ESCAPED_APOSTROPHE_IN_DOLLAR_QUOTE.test(command)) return command;
  let out = '';
  let quote: "'" | '"' | null = null;
  let index = 0;
  while (index < command.length) {
    const char = command[index];
    let end = index + 1;
    if (quote !== "'" && char === '\\') {
      end = index + 2;
    } else if (opts?.powerShellQuotes && quote === '"' && char === '`') {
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

export function alternateDollarQuoteReadings(command: string, opts?: ShellQuoteOptions): string[] {
  const primary = normalizeDollarQuotes(command, opts);
  const readings = new Set([
    rewriteDollarQuotes(command, 'zsh', opts),
    rewriteDollarQuotes(command, 'literal', opts),
  ]);
  readings.delete(primary);
  readings.delete(command);
  return [...readings];
}
