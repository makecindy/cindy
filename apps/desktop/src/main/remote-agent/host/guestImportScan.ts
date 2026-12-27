import vm from 'node:vm';

import { Lexer, type Token } from 'marked';

export interface ImportScanBudget {
  remainingMs: number;
}

export const createImportScanBudget = (): ImportScanBudget => ({ remainingMs: 2000 });

type IsExternal = (target: string) => boolean;

interface ImportHit {
  firstLine: number;
  lastLine: number;
  raws: Set<string>;
}

const MAX_FILE_SCAN_MS = 500;
const MAX_PASSES = 4;
const POSSIBLE_EXTERNAL_IMPORT = /@(?:[/~]|[A-Za-z]:)|\.\./;
const FRONTMATTER = /^\uFEFF?---\s*\n[\s\S]*?---\s*\n?/;
const LINE_BREAK = /(\r\n|\r|\n)/;

function externalImportsIn(text: string, isExternal: IsExternal): string[] {
  return [...text.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)]
    .map((match) => match[1])
    .filter((raw) => {
      const target = raw.split('#', 1)[0].replaceAll('\\ ', ' ');
      return /^(?:\.\/|~\/|\/|[A-Za-z0-9._-])/.test(target) && isExternal(target);
    });
}

function readableText(token: Token): string {
  if (token.type === 'text') return token.text;
  if (token.type !== 'html' || !token.raw.trimStart().startsWith('<!--')) return '';
  return token.raw.replace(/<!--[\s\S]*?-->/g, '');
}

function collectImports(token: Token, isExternal: IsExternal, raws: Set<string>): void {
  if (token.type === 'code' || token.type === 'codespan' || token.type === 'image') return;
  for (const raw of externalImportsIn(readableText(token), isExternal)) raws.add(raw);
  if (token.type === 'html') return;
  const children: Token[] = [...('tokens' in token && token.tokens ? token.tokens : []), ...('items' in token && token.items ? token.items : [])];
  for (const child of children) collectImports(child, isExternal, raws);
}

const countLineBreaks = (text: string) => text.split(LINE_BREAK).length >> 1;

function findImports(text: string, isExternal: IsExternal): ImportHit[] {
  const bodyStart = FRONTMATTER.exec(text)?.[0].length ?? 0;
  return [...new Set([0, bodyStart])].flatMap((start) => {
    const hits: ImportHit[] = [];
    let line = countLineBreaks(text.slice(0, start));
    for (const token of new Lexer({ gfm: false }).lex(text.slice(start))) {
      const firstLine = line;
      line += countLineBreaks(token.raw);
      const raws = new Set<string>();
      collectImports(token, isExternal, raws);
      if (raws.size) hits.push({ firstLine, lastLine: token.raw.endsWith('\n') ? line - 1 : line, raws });
    }
    return hits;
  });
}

function rewriteImports(text: string, hits: readonly ImportHit[], keepReadable: boolean): string {
  const parts = text.split(LINE_BREAK);
  for (const { firstLine, lastLine, raws } of hits) {
    for (let index = firstLine * 2; index <= lastLine * 2; index += 2) {
      for (const raw of raws) {
        parts[index] = parts[index]?.replaceAll(`@${raw}`, (match, offset: number, line: string) => (
          keepReadable && /[^\s`]/.test(line[offset - 1] ?? '') ? `\`${match}\`` : `@ ${raw}`
        ));
      }
    }
  }
  return parts.join('');
}

function withinBudget<T>(budget: ImportScanBudget, run: () => T): T {
  const timeout = Math.floor(Math.min(budget.remainingMs, MAX_FILE_SCAN_MS));
  const startedAt = performance.now();
  try {
    return vm.runInNewContext('run()', { run }, { timeout }) as T;
  } finally {
    budget.remainingMs -= performance.now() - startedAt;
  }
}

const breakEveryImport = (text: string) => text.replace(/(?<![A-Za-z0-9])@(?=\S)/g, '@ ');

export function confineMarkdownImports(text: string, isExternal: IsExternal, budget: ImportScanBudget): string {
  if (!POSSIBLE_EXTERNAL_IMPORT.test(text) || !text.includes('@')) return text;
  try {
    return withinBudget(budget, () => {
      let current = text;
      for (let pass = 0; pass < MAX_PASSES; pass += 1) {
        const hits = findImports(current, isExternal);
        if (!hits.length) return current;
        current = rewriteImports(current, hits, pass === 0);
      }
      return breakEveryImport(current);
    });
  } catch {
    return breakEveryImport(text);
  }
}
