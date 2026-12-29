import { parse, postprocess, preprocess } from 'micromark';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';
import { isGfmTableBodyLine, isGfmTableStart } from '../telegram/markdown.js';

const extensions = [gfmAutolinkLiteral(), cjkFriendlyExtension()];

export function markdownToBlueBubblesText(markdown: string): string {
  const source = markdown.replace(/^\uFEFF/, '');
  const events = postprocess(parse({ extensions }).document().write(preprocess()(source, undefined, true)));
  const parts: string[] = [];
  const omittedLines = new Set<number>();
  const code = new Set<number>();
  const possibleTableMarkers = new Set<number>();
  let collapsedLines = 0;
  let resourceEnd = 0;
  let cursor = 0;
  for (const [kind, token] of events) {
    if (kind !== 'enter') continue;
    const start = token.start.offset;
    const end = token.end.offset;
    if (start < resourceEnd) {
      if (token.type === 'resourceDestinationString') {
        parts.push(source.slice(start, end));
        if (/\S/.test(source.charAt(resourceEnd))) parts.push(' ');
      }
      continue;
    }
    if (start < cursor) continue;
    const replace = (text = '') => {
      parts.push(source.slice(cursor, start), text);
      cursor = end;
    };
    switch (token.type) {
      case 'codeFencedFence':
      case 'setextHeadingLine':
        omittedLines.add(token.start.line - 1 - collapsedLines);
        replace();
        break;
      case 'codeFlowValue':
        code.add(token.start.line - 1 - collapsedLines);
        break;
      case 'atxHeadingSequence':
        replace();
        if (source[cursor] === ' ') cursor++;
        break;
      case 'blockQuotePrefix':
      case 'strongSequence':
      case 'emphasisSequence':
      case 'codeTextSequence':
      case 'labelMarker':
      case 'labelImageMarker':
      case 'autolinkMarker':
        replace();
        break;
      case 'codeTextData':
        replace(source.slice(start, end).replaceAll('|', '\\|'));
        break;
      case 'escapeMarker':
        if (source[end] !== '|') replace();
        break;
      case 'listItemMarker':
        if (!/[-+*]/.test(source[start]!)) break;
        if (/^[ \t]*\|/.test(source.slice(end))) {
          possibleTableMarkers.add(token.start.line - 1 - collapsedLines);
        } else replace('•');
        break;
      case 'resource':
        collapsedLines += token.end.line - token.start.line;
        resourceEnd = end;
        replace(' ');
        break;
    }
  }
  parts.push(source.slice(cursor));
  const lines = parts.join('').split(/\r?\n/);
  const result: string[] = [];
  let table = false;
  for (let i = 0; i < lines.length; i++) {
    if (omittedLines.has(i)) {
      table = false;
      continue;
    }
    const line = lines[i]!;
    if (code.has(i)) {
      table = false;
      result.push(line);
      continue;
    }
    const header: boolean = !table && isGfmTableStart(lines, i);
    table = header || (table && isGfmTableBodyLine(line));
    const row = table
      ? line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim()).join(' · ')
      : possibleTableMarkers.has(i) ? line.replace(/[-+*](?=[ \t]*\|)/, '•') : line;
    result.push(row.replace(/\\\|/g, '|'));
    if (header) i++;
  }
  return result.join('\n');
}
