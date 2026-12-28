import { startsShellComment } from './shell-input-redirections.js';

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
  let inDrivePath = false;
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
        continue;
      }
    } else if (char === "'") {
      end = quotedSpanEnd(command, index, false);
    } else if (char === '"') {
      end = quotedSpanEnd(command, index, true);
      out += command.slice(index, end).replace(/\\([\s\S])/g, (pair, escaped: string) => (escaped === '\n' ? '' : pair));
      index = end;
      continue;
    } else if (char === '$' && next === '$') {
      end = index + 2;
    } else if (char === '$' && next === "'") {
      end = quotedSpanEnd(command, index + 1, true);
    } else if (startsShellComment(command, index)) {
      const newline = command.indexOf('\n', index);
      end = newline < 0 ? command.length : newline;
    } else if (drivePaths && startsShellComment(command, index, { powerShellQuotes: true })) {
      out += '\\';
    } else if (WORD_BOUNDARY.test(char)) {
      out += char;
      index = end;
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
  }
  return out;
}

export function posixBackslashReadings(command: string, opts: { drivePaths?: boolean } = {}): string[] {
  if (typeof command !== 'string' || !(opts.drivePaths ? /[\\#]/ : /\\/).test(command)) return [command];
  const reading = posixReading(command, opts.drivePaths === true);
  return reading === command ? [command] : [command, reading];
}
