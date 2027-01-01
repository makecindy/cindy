const BARE_WORD_BOUNDARY_CHARS = /[=;|&<>(){}'"`,]/;
const QUOTED_WORD_BOUNDARY_CHARS = /[="`]/;

export function powerShellReviewCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  return startsWithPowerShellExecutable(trimmed)
    ? trimmed
    : `pwsh -Command ${quoteAsSingleShellToken(trimmed)}`;
}

function quoteAsSingleShellToken(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

function startsWithPowerShellExecutable(command: string): boolean {
  const withoutOperator = command.replace(/^(?:&{1,2}|\.(?=[\s'"]))\s*/, '');
  const target = leadingExecutableWord(withoutOperator);
  return target !== null && isPowerShellExecutable(target);
}

function leadingExecutableWord(text: string): string | null {
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    for (let i = 1; i < text.length; i++) {
      if (text[i] !== quote) continue;
      if (text[i + 1] === quote) { i++; continue; }
      const value = text.slice(1, i).replaceAll(quote + quote, quote);
      const endsWord = i + 1 === text.length || /\s/.test(text[i + 1]);
      return endsWord && !QUOTED_WORD_BOUNDARY_CHARS.test(value) ? value : null;
    }
    return null;
  }
  const word = /^\S+/.exec(text)?.[0];
  return word && !BARE_WORD_BOUNDARY_CHARS.test(word) ? word : null;
}

function isPowerShellExecutable(token: string): boolean {
  const base = token.split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.exe$/i, '').toLowerCase();
  return stem === 'pwsh' || stem === 'powershell';
}
