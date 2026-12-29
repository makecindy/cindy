const IME_KEY_NAMES = new Set(['Process', 'Unidentified']);

const NAMED_CODE_KEYS: Record<string, string> = {
  Escape: 'Escape',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Space: ' ',
};

const SHIFTED_DIGIT_KEYS: Record<string, string> = {
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
};

const PLAIN_PUNCT_CODE_KEYS: Record<string, string> = {
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/',
};

const SHIFTED_PUNCT_CODE_KEYS: Record<string, string> = {
  Minus: '_',
  Equal: '+',
  BracketLeft: '{',
  BracketRight: '}',
  Backslash: '|',
  Semicolon: ':',
  Quote: '"',
  Backquote: '~',
  Comma: '<',
  Period: '>',
  Slash: '?',
};

function resolveKeyFromEventCode(code: string, shiftKey: boolean): string | null {
  if (!code) return null;
  if (/^Key[A-Z]$/.test(code)) {
    const letter = code.slice(3);
    return shiftKey ? letter : letter.toLowerCase();
  }
  if (/^Digit[0-9]$/.test(code)) {
    const digit = code.slice(5);
    return shiftKey ? SHIFTED_DIGIT_KEYS[digit] ?? digit : digit;
  }
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  if (code in NAMED_CODE_KEYS) return NAMED_CODE_KEYS[code];
  if (code in PLAIN_PUNCT_CODE_KEYS) {
    return shiftKey ? SHIFTED_PUNCT_CODE_KEYS[code] : PLAIN_PUNCT_CODE_KEYS[code];
  }
  return null;
}

export function isComposerVimImeKeyEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229 || IME_KEY_NAMES.has(event.key);
}

export function resolveComposerVimImeKey(event: KeyboardEvent): string | null {
  if (event.key && event.key.length === 1 && !IME_KEY_NAMES.has(event.key)) {
    return event.key;
  }
  return resolveKeyFromEventCode(event.code ?? '', event.shiftKey);
}
