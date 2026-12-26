const VALUELESS_SHORT_OPTIONS = new Set('viwaIrEGFPnhHlLzocpWq0123456789');
const VALUE_SHORT_OPTIONS = new Set('ABCefm');
const ONLY_EXPANSIONS = /^(?:\$(?:\w+|[@*#?!$-]|\{[^}]*\}))+$/;

type ShortOptions = 'complete' | 'needs-value' | 'expanded-value' | 'unknown';

function readShortOptions(token: string): ShortOptions {
  for (let index = 1; index < token.length; index += 1) {
    const option = token.charAt(index);
    if (VALUE_SHORT_OPTIONS.has(option)) {
      const value = token.slice(index + 1);
      if (!value) return 'needs-value';
      return ONLY_EXPANSIONS.test(value) ? 'expanded-value' : 'complete';
    }
    if (!VALUELESS_SHORT_OPTIONS.has(option)) return 'unknown';
  }
  return 'complete';
}

export function gitGrepShortOptionsAreReadOnly(args: readonly string[]): boolean {
  const words = args
    .map((arg) => arg.replace(/\\\r?\n/g, ''))
    .filter((word, index) => word !== '' || args[index] === '')
    .map((word) => word.replace(/\\(.)/g, '$1'));
  let boundariesKnown = true;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === '--' && boundariesKnown) return true;
    if (!/^-[^-]/.test(word)) continue;
    const options = readShortOptions(word);
    if (options === 'unknown') return false;
    if (options === 'expanded-value') boundariesKnown = false;
    if (options !== 'needs-value') continue;
    if (ONLY_EXPANSIONS.test(words[index + 1] ?? '')) boundariesKnown = false;
    if (boundariesKnown) index += 1;
  }
  return true;
}
