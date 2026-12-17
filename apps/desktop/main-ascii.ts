import { parse, tokTypes } from 'acorn';
import MagicString from 'magic-string';
import type { Plugin } from 'vite';

const nonAscii = /[\x80-\uffff]/;

function escapeUnits(text: string): string {
  return text.replace(/[\x80-\uffff]/g, unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function asciiPattern(pattern: string, flags: string): string {
  const unicode = /[uv]/.test(flags);
  let result = '';
  let escaped = false;
  for (const char of pattern) {
    if (char.charCodeAt(0) >= 128) {
      result += unicode && char.length === 2
        ? '\\u{' + char.codePointAt(0)!.toString(16) + '}'
        : escapeUnits(char);
    } else if (!escaped && char === '\\') {
      escaped = true;
      continue;
    } else {
      result += escaped ? '\\' + char : char;
    }
    escaped = false;
  }
  return result;
}

export function mainAsciiPlugin(): Plugin {
  return {
    name: 'cindy-main-ascii',
    apply: 'build',
    renderChunk: {
      order: 'post',
      handler(code, chunk, output) {
        if (!nonAscii.test(code)) return null;
        const edited = new MagicString(code);
        const notices: string[] = [];
        parse(code, {
          ecmaVersion: 'latest',
          onToken(token) {
            if (token.type !== tokTypes.regexp) return;
            const end = code.lastIndexOf('/', token.end - 1);
            const pattern = code.slice(token.start + 1, end);
            if (!nonAscii.test(pattern)) return;
            const flags = code.slice(end + 1, token.end);
            const ascii = asciiPattern(pattern, flags);
            new RegExp(ascii, flags);
            edited.overwrite(token.start + 1, end, ascii);
          },
          onComment(_block, text, start, end) {
            if (!nonAscii.test(text)) return;
            const original = code.slice(start, end);
            notices.push(original);
            edited.overwrite(start, end, escapeUnits(original));
          },
        });
        if (notices.length) {
          this.emitFile({ type: 'asset', name: 'licenses.txt', source: notices.join('\n') });
        }
        const result = edited.toString();
        if (nonAscii.test(result)) this.error('Unexpected non-ASCII token in ' + chunk.fileName);
        return { code: result, map: output.sourcemap ? edited.generateMap({ hires: true }) : null };
      },
    },
  };
}
