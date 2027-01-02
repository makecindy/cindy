import {
  consumeHeredocLines,
  findMatchingCommandSubClose,
  findMatchingLegacyArithmeticClose,
  MATCH_DEPTH_EXCEEDED,
  parseHeredocOperator,
  rewriteUnquotedHeredocSubstitutions,
  type HeredocSpec,
} from './shell-heredoc.js';

const KEEPS_ESCAPE = /[\s'"`$\\;|&<>(){}[\]*?~#!^]/;
const WORD_BOUNDARY = /[\s;|&<>()]/;
const DRIVE_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?=[\\/])/y;
const MAX_HEREDOC_BACKSLASH_DEPTH = 6;

function quotedSpanEnd(command: string, open: number, escapes: boolean): number {
  const quote = command[open];
  let index = open + 1;
  while (index < command.length && command[index] !== quote) {
    index += escapes && command[index] === '\\' ? 2 : 1;
  }
  return Math.min(index + 1, command.length);
}

function posixReading(
  command: string,
  drivePaths: boolean,
  heredocs: boolean,
  depth = 0,
): string {
  const handleHeredocs = heredocs && depth < MAX_HEREDOC_BACKSLASH_DEPTH && command.includes('<<');
  let out = '';
  let index = 0;
  let wordStart = true;
  let inDrivePath = false;
  let arithmeticDepth = 0;
  const pendingHeredocs: HeredocSpec[] = [];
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
    } else if (handleHeredocs && char === '$' && next === '(' && command[index + 2] === '(') {
      const close = findMatchingCommandSubClose(command, index + 1);
      if (close === MATCH_DEPTH_EXCEEDED) return out + command.slice(index);
      end = close > index + 1 ? close + 1 : index + 3;
    } else if (handleHeredocs && char === '$' && next === '[') {
      const close = findMatchingLegacyArithmeticClose(command, index + 1);
      if (close === MATCH_DEPTH_EXCEEDED) return out + command.slice(index);
      end = close > index + 1 ? close + 1 : index + 2;
    } else if (handleHeredocs && wordStart && char === '(' && next === '(') {
      arithmeticDepth += 1;
      end = index + 2;
    } else if (handleHeredocs && arithmeticDepth > 0 && char === ')' && next === ')') {
      arithmeticDepth -= 1;
      out += '))';
      index += 2;
      wordStart = true;
      inDrivePath = false;
      continue;
    } else if (char === '#' && wordStart) {
      const newline = command.indexOf('\n', index);
      end = newline < 0 ? command.length : newline;
    } else if (handleHeredocs && char === '<' && next === '<' && command[index + 2] === '<') {
      let runEnd = index + 3;
      while (command[runEnd] === '<') runEnd += 1;
      end = runEnd;
    } else if (handleHeredocs && arithmeticDepth === 0 && char === '<' && next === '<' && command[index + 2] !== '<') {
      const spec = parseHeredocOperator(command, index);
      if (spec) {
        pendingHeredocs.push(spec);
        end = spec.endIndex + 1;
      }
    } else if (handleHeredocs && char === '\n' && pendingHeredocs.length > 0) {
      out += '\n';
      let bodyCursor = index + 1;
      for (const hd of pendingHeredocs) {
        if (hd.unresolved) {
          out += command.slice(bodyCursor).split('\n').map((line) => posixReading(line, drivePaths, false)).join('\n');
          bodyCursor = command.length;
          break;
        }
        const consumed = consumeHeredocLines(command, bodyCursor, hd.delimiter, hd.stripTabs, hd.quoted);
        if (!consumed.terminated) {
          out += command.slice(bodyCursor).split('\n').map((line) => posixReading(line, drivePaths, false)).join('\n');
          bodyCursor = command.length;
          break;
        }
        const body = hd.quoted
          ? posixReading(consumed.body, drivePaths, true, depth + 1)
          : posixReading(
            rewriteUnquotedHeredocSubstitutions(consumed.body, (sub) => posixReading(sub, drivePaths, true, depth + 1)),
            drivePaths,
            true,
            depth + 1,
          );
        out += body;
        out += command.slice(bodyCursor + consumed.body.length, consumed.nextIndex + 1);
        bodyCursor = consumed.nextIndex + 1;
      }
      pendingHeredocs.length = 0;
      index = bodyCursor;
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

export function posixBackslashReadings(
  command: string,
  opts: { drivePaths?: boolean; heredocs?: boolean } = {},
): string[] {
  if (typeof command !== 'string' || !command.includes('\\')) return [command];
  const reading = posixReading(command, opts.drivePaths === true, opts.heredocs === true);
  return reading === command ? [command] : [command, reading];
}
