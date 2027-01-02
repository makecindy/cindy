import { writeFile } from 'node:fs/promises';
import type { OutputFile } from 'esbuild';
import { parse, tokTypes } from 'acorn';
import MagicString from 'magic-string';
import { asciiPattern } from '../../desktop/main-ascii.ts';

export const hostAsciiOptions = { charset: 'ascii', supported: { 'template-literal': false } } as const;

export const hostEntryOptions = {
  ...hostAsciiOptions,
  entryNames: 'host',
  chunkNames: 'host-part-[hash]',
  outExtension: { '.js': '.mjs' },
  format: 'esm',
  splitting: true,
  minifyWhitespace: true,
  lineLimit: 1024,
  write: false,
  banner: { js: 'import { createRequire as hostCreateRequire } from "node:module"; const require = hostCreateRequire(import.meta.url);' },
} as const;

export async function writeHostEntry(files: OutputFile[]) {
  for (const file of files) {
    const { code, notices } = asciiHostEntry(file.text);
    await writeFile(file.path, code);
    if (notices) await writeFile(file.path + '.licenses.txt', notices);
  }
}

const nonAscii = /[^\x00-\x7f]/;

export function asciiHostEntry(source: string) {
  if (!nonAscii.test(source)) return { code: source, notices: '' };
  const edited = new MagicString(source);
  const notices: string[] = [];
  parse(source, {
    ecmaVersion: 'latest', sourceType: 'module',
    onToken(token) {
      if (token.type !== tokTypes.regexp) return;
      const end = source.lastIndexOf('/', token.end - 1);
      const pattern = source.slice(token.start + 1, end);
      if (!nonAscii.test(pattern)) return;
      const flags = source.slice(end + 1, token.end);
      const ascii = asciiPattern(pattern, flags);
      new RegExp(ascii, flags);
      edited.overwrite(token.start + 1, end, ascii);
    },
    onComment(_block, text, start, end) {
      if (!nonAscii.test(text)) return;
      const original = source.slice(start, end);
      notices.push(original);
      edited.overwrite(start, end, original.replace(/[^\x00-\x7f]/g, unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')));
    },
  });
  const code = edited.toString();
  if (nonAscii.test(code)) throw new Error('Unexpected non-ASCII token in host.mjs');
  if (code.length >= source.length * 2) return { code: source, notices: '' };
  return { code, notices: notices.join('\n') };
}
