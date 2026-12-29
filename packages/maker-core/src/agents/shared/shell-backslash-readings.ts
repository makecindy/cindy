import {
  consumeHeredocLines,
  findMatchingCommandSubClose,
  heredocPipelineConsumesDataOnly,
  parseHeredocOperator,
  rewriteUnquotedHeredocSubstitutions,
  type HeredocSpec,
} from './shell-heredoc.js';

const KEEPS_ESCAPE = /[\s'"`$\\;|&<>(){}[\]*?~#!^]/;
const WORD_BOUNDARY = /[\s;|&<>()]/;
const DRIVE_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?=[\\/])/y;

function quotedSpanEnd(command: string, open: number, escapes: boolean): number {
  const quote = command[open];
  let index = open + 1;
  while (index < command.length && command[index] !== quote) {
    index += escapes && command[index] === '\\' ? 2 : 1;
  }
  return Math.min(index + 1, command.length);
}

function posixReading(command: string, drivePaths: boolean): string {
  let out = '';
  let index = 0;
  let wordStart = true;
  let inDrivePath = false;
  let arithmeticDepth = 0;
  let lineStartInOut = 0;
  const pendingHeredocs: Array<HeredocSpec & { lineOffset: number }> = [];
  while (index < command.length) {
    const char = command[index]!;
    const next = command[index + 1];
    let end = index + 1;
    if (char === '\\' && next !== undefined) {
      end = index + 2;
      if (next === '\n') {
        index = end;
        continue;
      }
      if (!KEEPS_ESCAPE.test(next)) {
        out += (inDrivePath ? '/' : '') + next;
        index = end;
        wordStart = false;
        continue;
      }
    } else if (char === "'") {
      end = quotedSpanEnd(command, index, false);
    } else if (char === '"') {
      end = quotedSpanEnd(command, index, true);
      out += command.slice(index, end).replace(/\\([\s\S])/g, (pair, escaped: string) => (escaped === '\n' ? '' : pair));
      index = end;
      wordStart = false;
      continue;
    } else if (char === '$' && next === '$') {
      end = index + 2;
    } else if (char === '$' && next === "'") {
      end = quotedSpanEnd(command, index + 1, true);
    } else if (char === '$' && next === '(' && command[index + 2] === '(') {
      const close = findMatchingCommandSubClose(command, index + 1);
      end = close > index + 1 ? close + 1 : index + 3;
    } else if (wordStart && char === '(' && next === '(') {
      arithmeticDepth += 1;
      end = index + 2;
    } else if (arithmeticDepth > 0 && char === ')' && next === ')') {
      arithmeticDepth -= 1;
      out += '))';
      index += 2;
      wordStart = true;
      inDrivePath = false;
      continue;
    } else if (char === '#' && wordStart) {
      const newline = command.indexOf('\n', index);
      end = newline < 0 ? command.length : newline;
    } else if (char === '<' && next === '<' && command[index + 2] === '<') {
      let runEnd = index + 3;
      while (command[runEnd] === '<') runEnd += 1;
      end = runEnd;
    } else if (arithmeticDepth === 0 && char === '<' && next === '<' && command[index + 2] !== '<') {
      const spec = parseHeredocOperator(command, index);
      if (spec) {
        pendingHeredocs.push({ ...spec, lineOffset: out.length - lineStartInOut });
        end = spec.endIndex + 1;
      }
    } else if (char === '\n' && pendingHeredocs.length > 0) {
      const precedingOuter = out.slice(0, lineStartInOut);
      const headerLine = out.slice(lineStartInOut);
      out += '\n';
      let bodyCursor = index + 1;
      for (const hd of pendingHeredocs) {
        if (hd.unresolved) {
          out += command.slice(bodyCursor).split('\n').map((line) => posixReading(line, drivePaths)).join('\n');
          bodyCursor = command.length;
          break;
        }
        const consumed = consumeHeredocLines(command, bodyCursor, hd.delimiter, hd.stripTabs, hd.quoted);
        if (!consumed.terminated) {
          out += command.slice(bodyCursor).split('\n').map((line) => posixReading(line, drivePaths)).join('\n');
          bodyCursor = command.length;
          break;
        }
        if (!heredocPipelineConsumesDataOnly(headerLine, hd.lineOffset, precedingOuter)) {
          out += posixReading(consumed.body, drivePaths);
          out += command.slice(bodyCursor + consumed.body.length, consumed.nextIndex + 1);
        } else if (!hd.quoted) {
          out += rewriteUnquotedHeredocSubstitutions(consumed.body, (sub) => posixReading(sub, drivePaths));
          out += command.slice(bodyCursor + consumed.body.length, consumed.nextIndex + 1);
        } else {
          out += command.slice(bodyCursor, consumed.nextIndex + 1);
        }
        bodyCursor = consumed.nextIndex + 1;
      }
      pendingHeredocs.length = 0;
      index = bodyCursor;
      lineStartInOut = out.length;
      wordStart = true;
      inDrivePath = false;
      continue;
    } else if (char === '\n') {
      out += '\n';
      index = end;
      lineStartInOut = out.length;
      wordStart = true;
      inDrivePath = false;
      continue;
    } else if (WORD_BOUNDARY.test(char)) {
      out += char;
      index = end;
      wordStart = true;
      inDrivePath = false;
      continue;
    } else if (drivePaths && !inDrivePath) {
      DRIVE_PATH.lastIndex = index;
      if (DRIVE_PATH.test(command)) {
        inDrivePath = true;
        end = index + 2;
      }
    }
    out += command.slice(index, end);
    index = end;
    wordStart = false;
  }
  return out;
}

export function posixBackslashReadings(command: string, opts: { drivePaths?: boolean } = {}): string[] {
  if (typeof command !== 'string' || !command.includes('\\')) return [command];
  const reading = posixReading(command, opts.drivePaths === true);
  return reading === command ? [command] : [command, reading];
}
