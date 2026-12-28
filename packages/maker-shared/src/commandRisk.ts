import { normalizeDisplayCommand } from './commandDisplay.js';

interface ShellCommand {
  words: string[];
  piped: boolean;
}

interface ShellFrame extends ShellCommand {
  close: ')' | '`' | null;
  doubleQuoted: boolean;
  word: string | null;
  lastWords: string[];
}

interface ShellScript {
  commands: ShellCommand[];
  heredocs: string[];
  complete: boolean;
}

const MAX_LAUNCHER_DEPTH = 4;
const UNQUOTED_TEXT = /[^\s\\'"`$&|;()<>]+/y;
const DOUBLE_QUOTED_TEXT = /[^\\"`$]+/y;
const COMMAND_SEPARATOR = /\|\||&&|\|&|[&|;]/y;
const REDIRECTION = /[<>]+/y;
const HEREDOC_START = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s\\'"`;&|<>()]+))/y;

const ANSI_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
const EXPANSION = /[$`{}*?[]/;
const POSIX_SHELL = /^(?:ba|z|da|k)?sh(?:-[\w.]+)?$/;
const WINDOWS_SHELL = /^(?:pwsh|powershell|cmd)$/;
const LEADING_KEYWORD = /^(?:if|then|elif|else|while|until|do|!|\{|\})$/;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const GIT_OPTION_WITH_VALUE = /^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/;
const PREFIX_COMMANDS = new Map<string, { optionWithValue?: RegExp; operands?: number; lookupOption?: RegExp }>([
  ['builtin', {}],
  ['command', { lookupOption: /^-p*[vV]/ }],
  ['env', { optionWithValue: /^-[uCP]$/ }],
  ['exec', { optionWithValue: /^-a$/ }],
  ['nice', { optionWithValue: /^-n$/ }],
  ['nohup', {}],
  ['time', { optionWithValue: /^-[fo]$/ }],
  ['timeout', { optionWithValue: /^-[ks]$/, operands: 1 }],
  ['xargs', { optionWithValue: /^-[EIJLPRSadns]$/ }],
]);

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function printedOptions([name, ...args]: readonly string[]): string {
  if (name !== 'echo' && name !== 'printf') return '';
  return `{${args.filter((word) => word.startsWith('-') && !EXPANSION.test(word)).join()}}`;
}

function parseShellScript(text: string): ShellScript {
  const commands: ShellCommand[] = [];
  const heredocs: string[] = [];
  const awaitedHeredocs: { end: string; indented: boolean }[] = [];
  const openFrame = (close: ShellFrame['close'], piped = false): ShellFrame =>
    ({ close, piped, doubleQuoted: false, word: null, words: [], lastWords: [] });
  const frames = [openFrame(null)];
  let frame = frames[0]!;
  let heredocsClose = true;
  let index = 0;

  const append = (part: string) => { frame.word = (frame.word ?? '') + part; };
  const endWord = () => {
    if (frame.word !== null) frame.words.push(frame.word);
    frame.word = null;
  };
  const endCommand = (pipesOutput = false) => {
    endWord();
    if (!frame.words.length) {
      frame.piped ||= pipesOutput;
      return;
    }
    commands.push({ words: frame.words, piped: frame.piped });
    frame.lastWords = frame.words;
    frame.words = [];
    frame.piped = pipesOutput;
  };
  const enter = (close: ')' | '`', piped = false) => {
    frame = openFrame(close, piped);
    frames.push(frame);
  };
  const leave = () => {
    const { lastWords } = frames.pop()!;
    frame = frames[frames.length - 1]!;
    if (frame?.word) append(printedOptions(lastWords));
  };
  const readHeredocs = () => {
    for (const { end, indented } of awaitedHeredocs.splice(0)) {
      let lineStart = index;
      let closed = false;
      while (!closed && lineStart < text.length) {
        const newline = text.indexOf('\n', lineStart);
        const lineEnd = newline < 0 ? text.length : newline;
        const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
        closed = (indented ? line.replace(/^\t+/, '') : line) === end;
        if (closed) heredocs.push(text.slice(index, lineStart));
        lineStart = lineEnd + 1;
      }
      if (!closed) {
        heredocsClose = false;
        return;
      }
      index = lineStart;
    }
  };

  while (index < text.length) {
    const char = text[index]!;
    if (char === '\\') {
      const next = text[index + 1] ?? '';
      index += 2;
      if (next === '\n') continue;
      const keepsBackslash = frame.doubleQuoted ? !'$`"\\'.includes(next) : /\w/.test(next);
      append(keepsBackslash ? char + next : next);
    } else if (char === '$') {
      const substitutes = text[index + 1] === '(';
      append(char);
      index += substitutes ? 2 : 1;
      if (substitutes) enter(')');
    } else if (char === '`') {
      index += 1;
      if (frame.close === '`') {
        endCommand();
        leave();
      } else {
        append('$');
        enter('`');
      }
    } else if (char === '"') {
      append('');
      frame.doubleQuoted = !frame.doubleQuoted;
      index += 1;
    } else if (frame.doubleQuoted) {
      const part = matchAt(DOUBLE_QUOTED_TEXT, text, index)![0];
      append(part);
      index += part.length;
    } else if (char === "'") {
      const allowsEscapes = text[index - 1] === '$';
      let end = index + 1;
      while (end < text.length && text[end] !== "'") end += allowsEscapes && text[end] === '\\' ? 2 : 1;
      if (end >= text.length) return { commands, heredocs, complete: false };
      const quoted = text.slice(index + 1, end);
      append(allowsEscapes ? quoted.replace(/\\([^])/g, (_match, char: string) => ANSI_ESCAPES[char] ?? char) : quoted);
      index = end + 1;
    } else if (char === '\n') {
      endCommand();
      index += 1;
      readHeredocs();
    } else if (/\s/.test(char)) {
      endWord();
      index += 1;
    } else if (char === '(') {
      endCommand();
      index += 1;
      enter(')', frame.piped);
    } else if (char === ')') {
      endCommand();
      index += 1;
      if (frame.close === ')') leave();
    } else if (char === '<' || char === '>') {
      endWord();
      const heredoc = heredocsClose ? matchAt(HEREDOC_START, text, index) : null;
      if (heredoc) awaitedHeredocs.push({ end: heredoc[2] ?? heredoc[3] ?? heredoc[4]!, indented: heredoc[1] === '-' });
      index += (heredoc ?? matchAt(REDIRECTION, text, index)!)[0].length;
    } else if (char === '&' || char === '|' || char === ';') {
      const separator = matchAt(COMMAND_SEPARATOR, text, index)![0];
      endCommand(separator === '|' || separator === '|&');
      index += separator.length;
    } else if (char === '#' && frame.word === null) {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
    } else {
      const part = matchAt(UNQUOTED_TEXT, text, index)![0];
      if (part === '{' && frame.word === null) endCommand();
      else append(part);
      index += part.length;
    }
  }

  const complete = frames.length === 1 && !frame.doubleQuoted;
  while (frames.length) {
    endCommand();
    leave();
  }
  return { commands, heredocs, complete };
}

function splitAtSeparators(text: string, splitLines: boolean): ShellCommand[] {
  const parts = text.split(splitLines ? /(\|\||&&|\|&|[&|;\n])/ : /(\|\||&&|\|&|[&|;])/);
  return parts.flatMap((part, index) => {
    const words = index % 2 ? [] : part.split(/\s+/).filter(Boolean);
    return words.length ? [{ words, piped: parts[index - 1] === '|' || parts[index - 1] === '|&' }] : [];
  });
}

function commandName(word: string): string {
  const literal = word.slice(0, Math.max(word.search(EXPANSION), 0));
  const path = literal && !/[\\/]/.test(literal) ? literal : word;
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const expansion = name.search(EXPANSION);
  return (expansion < 0 ? name : name.slice(0, expansion)).toLowerCase().replace(/\.exe$/, '');
}

function skipOptions(words: readonly string[], start: number, optionWithValue?: RegExp): number {
  let index = start;
  while (words[index]?.startsWith('-')) index += optionWithValue?.test(words[index]!) ? 2 : 1;
  return index;
}

function withoutPrefixes(words: string[]): string[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (LEADING_KEYWORD.test(word) || ASSIGNMENT.test(word)) {
      index += 1;
      continue;
    }
    const prefix = PREFIX_COMMANDS.get(commandName(word));
    if (!prefix) break;
    const optionsStart = index + 1;
    index = skipOptions(words, optionsStart, prefix.optionWithValue);
    if (prefix.lookupOption && words.slice(optionsStart, index).some((option) => prefix.lookupOption!.test(option))) return [];
    index += prefix.operands ?? 0;
  }
  return words.slice(index);
}

function optionMayExpand(word: string): boolean {
  return word.startsWith('-') && EXPANSION.test(word.startsWith('--') ? word.split('=', 1)[0]! : word);
}

function expandsToRecursiveOption(word: string): boolean {
  return EXPANSION.test(word) && /(?:[{,]|\$\{\w+:?[-=+])-[a-z]*r/i.test(word);
}

function deletesRecursively(word: string): boolean {
  const option = word.replaceAll('\\', '');
  return (/^-[dfiIPRrvWx]+$/.test(option) && /r/i.test(option)) || /^-(?:rec|-r)/i.test(option)
    || optionMayExpand(option) || expandsToRecursiveOption(option);
}

function changesRecursively(word: string): boolean {
  const option = word.replaceAll('\\', '');
  return option === '-r' || /^-[A-Za-z]*R/.test(option) || option.startsWith('--rec')
    || optionMayExpand(option);
}

function isHighRiskGit(args: readonly string[]): boolean {
  const index = skipOptions(args, 0, GIT_OPTION_WITH_VALUE);
  const subcommand = args[index]?.toLowerCase() ?? '';
  return /^push\b/.test(subcommand)
    || (/^reset\b/.test(subcommand) && args.slice(index).some((word) => /^--hard\b/i.test(word) || optionMayExpand(word)));
}

function commandsRunByFind(args: readonly string[]): ShellCommand[] {
  const commands: ShellCommand[] = [];
  for (const word of args) {
    if (/^-(?:exec|ok)(?:dir)?$/.test(word)) commands.push({ words: [], piped: false });
    else commands[commands.length - 1]?.words.push(word);
  }
  return commands;
}

function launchedScript(name: string, args: readonly string[]): string | null {
  const option = POSIX_SHELL.test(name) ? /^-[A-Za-z]*c[A-Za-z]*$/ : WINDOWS_SHELL.test(name) ? /^(?:-c(?:ommand)?|\/[ck])$/i : null;
  const index = option ? args.findIndex((word) => option.test(word)) : -1;
  return index < 0 ? null : args.slice(index + 1).join(' ');
}

function isHighRiskInvocation(name: string, args: readonly string[], depth: number): boolean {
  switch (name) {
    case 'sudo':
    case 'sudoedit':
    case 'pkill':
    case 'killall':
    case 'mkfs':
      return true;
    case 'rm':
      return args.some(deletesRecursively);
    case 'chmod':
    case 'chown':
      return args.some(changesRecursively);
    case 'dd':
      return args.some((word) => /^[io]f=/i.test(word));
    case 'git':
      return isHighRiskGit(args);
    case 'find':
      return hasHighRiskCommand(commandsRunByFind(args), depth);
  }
  if (name.startsWith('mkfs.')) return true;
  const script = launchedScript(name, args);
  return script !== null && isHighRiskScript(script, depth + 1);
}

function hasHighRiskCommand(commands: readonly ShellCommand[], depth: number): boolean {
  let fetched = false;
  return commands.some(({ words, piped }) => {
    const [head, ...args] = withoutPrefixes(words);
    if (!head) return false;
    const name = commandName(head);
    fetched ||= name === 'curl' || name === 'wget';
    return (piped && fetched && POSIX_SHELL.test(name)) || isHighRiskInvocation(name, args, depth);
  });
}

function isHighRiskIgnoringQuotes(text: string, splitLines: boolean, depth: number): boolean {
  const spaced = text.replace(/[`()<>]|\\(?!\w)/g, ' ');
  return [' ', ''].some((quote) => hasHighRiskCommand(splitAtSeparators(spaced.replace(/["']/g, quote), splitLines), depth));
}

function runsShell({ words }: ShellCommand): boolean {
  const [head] = withoutPrefixes(words);
  return head !== undefined && POSIX_SHELL.test(commandName(head));
}

function isHighRiskScript(text: string, depth: number): boolean {
  if (depth > MAX_LAUNCHER_DEPTH) return true;
  const { commands, heredocs, complete } = parseShellScript(text);
  return hasHighRiskCommand(commands, depth)
    || (!complete && isHighRiskIgnoringQuotes(text, true, depth))
    || (heredocs.length > 0 && commands.some(runsShell) && heredocs.some((script) => isHighRiskScript(script, depth + 1)));
}

export function isHighRiskShellCommand(command: string): boolean {
  let text: string | null = command;
  for (let layer = 0; text !== null && layer <= MAX_LAUNCHER_DEPTH; layer += 1) {
    if (isHighRiskScript(text, 0) || isHighRiskIgnoringQuotes(text, false, 0)) return true;
    text = normalizeDisplayCommand(text);
  }
  return false;
}
