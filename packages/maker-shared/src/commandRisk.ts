import { normalizeDisplayCommand } from './commandDisplay.js';

interface ScanContext {
  depth: number;
  outputShown: boolean;
}

interface ShellCommand {
  words: string[];
  piped: boolean;
  firstRedirect: number;
  mayStoreOutput: boolean;
  pipesTo?: ShellCommand;
  feeds?: ShellCommand;
}

interface ShellFrame {
  close: ')' | '`' | null;
  literal: boolean;
  doubleQuoted: boolean;
  word: string | null;
  command: ShellCommand;
  lastWords: string[];
}

interface Heredoc {
  reader: ShellCommand;
  end: string;
  indented: boolean;
  expands: boolean;
  body: string;
}

interface ShellScript {
  commands: ShellCommand[];
  heredocs: Heredoc[];
  grouped: boolean;
  complete: boolean;
}

const MAX_LAUNCHER_DEPTH = 4;
const UNQUOTED_TEXT = /[^\s\\'"`$&|;()<>]+/y;
const DOUBLE_QUOTED_TEXT = /[^\\"`$]+/y;
const COMMAND_SEPARATOR = /\|\||&&|\|&|[&|;]/y;
const REDIRECTION = /[<>]+/y;
const DISCARDED_OUTPUT = /(?:>>?[ \t]*\/dev\/(?:null|stdout|stderr|tty)|[<>]+&(?:[12]|-))(?=[\s;&|()<>]|$)/y;
const HEREDOC_START = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s\\'"`;&|<>()]+))/y;

const REDIRECT_MARK = '\0';
const ANSI_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
const EXPANSION = /[$`{}*?[]/;
const POSIX_SHELL = /^(?:ba|z|da|k)?sh(?:-[\w.]+)?$/;
const WINDOWS_SHELL = /^(?:pwsh|powershell|cmd)$/;
const LEADING_KEYWORD = /^(?:if|then|elif|else|while|until|do|!|\{|\})$/;
const GROUPING_WORD = /^(?:if|then|elif|else|fi|while|until|for|select|do|done|case|esac|function|coproc|exec|alias|\{|\})$/;
const PRINTING_COMMAND = /^(?:(?:\/usr)?\/bin\/)?(?:cat|echo|grep|head|tail|wc|tr|cut|nl|jq)$/;
const HARMLESS_COMMAND = /^(?:cd|chmod|ls|mkdir|pwd|true)$/;
const REMOTE_RUNNER = /^(?:ssh|docker|podman|kubectl)$/;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const BASH_LONG_OPTION = /^--(?:login|noprofile|norc|posix|verbose)$/;
const BASH_SHORT_OPTIONS = /^[-+][abcefhklmnostuvxBCEHOPT]+$/;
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

function shellCommand(words: string[], piped = false, feeds?: ShellCommand): ShellCommand {
  return { words, piped, feeds, firstRedirect: Infinity, mayStoreOutput: false };
}

function printedOptions([name, ...args]: readonly string[]): string {
  if (name !== 'echo' && name !== 'printf') return '';
  return `{${args.filter((word) => word.startsWith('-') && !EXPANSION.test(word)).join()}}`;
}

function parseShellScript(text: string, literal = false): ShellScript {
  const commands: ShellCommand[] = [];
  const heredocs: Heredoc[] = [];
  const awaitedHeredocs: Heredoc[] = [];
  const openFrame = (close: ShellFrame['close'], piped = false, feeds?: ShellCommand): ShellFrame =>
    ({ close, literal: false, doubleQuoted: false, word: null, command: shellCommand([], piped, feeds), lastWords: [] });
  const frames = [{ ...openFrame(null), literal, doubleQuoted: literal }];
  let frame = frames[0]!;
  let grouped = false;
  let heredocsClose = true;
  let quotesClose = true;
  let index = 0;

  const append = (part: string) => { frame.word = (frame.word ?? '') + part; };
  const endWord = () => {
    if (frame.word !== null) frame.command.words.push(frame.word);
    frame.word = null;
  };
  const endCommand = (pipesOutput = false) => {
    endWord();
    const { command } = frame;
    if (!command.words.length) {
      command.piped ||= pipesOutput;
      return;
    }
    if (!frame.literal) commands.push(command);
    frame.lastWords = command.words;
    frame.command = shellCommand([], pipesOutput, command.feeds);
    if (pipesOutput) command.pipesTo = frame.command;
  };
  const enter = (close: ')' | '`', piped = false, feeds?: ShellCommand) => {
    frame = openFrame(close, piped, feeds);
    frames.push(frame);
  };
  const leave = () => {
    const { lastWords } = frames.pop()!;
    frame = frames[frames.length - 1]!;
    if (frame?.word) append(printedOptions(lastWords));
  };
  const readHeredocs = () => {
    for (const heredoc of awaitedHeredocs.splice(0)) {
      let lineStart = index;
      let closed = false;
      while (!closed && lineStart < text.length) {
        const newline = text.indexOf('\n', lineStart);
        const lineEnd = newline < 0 ? text.length : newline;
        const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
        closed = (heredoc.indented ? line.replace(/^\t+/, '') : line) === heredoc.end;
        if (closed) heredocs.push({ ...heredoc, body: text.slice(index, lineStart) });
        lineStart = lineEnd + 1;
      }
      if (!closed) {
        heredocsClose = false;
        return;
      }
      index = lineStart;
    }
  };
  const markRedirected = () => {
    endWord();
    frame.command.firstRedirect = Math.min(frame.command.firstRedirect, frame.command.words.length);
    frame.command.mayStoreOutput = true;
  };
  const readRedirection = () => {
    if (frame.word !== null && /^\d+$/.test(frame.word)) frame.word = null;
    endWord();
    const { command } = frame;
    const discarded = matchAt(DISCARDED_OUTPUT, text, index);
    const heredoc = heredocsClose ? matchAt(HEREDOC_START, text, index) : null;
    const redirection = discarded ?? heredoc ?? matchAt(REDIRECTION, text, index)!;
    if (heredoc) {
      const [, indent, single, double, escape, bare] = heredoc;
      awaitedHeredocs.push({ reader: command, end: single ?? double ?? bare!, indented: indent === '-', expands: escape === '', body: '' });
    } else if (!discarded) {
      command.firstRedirect = Math.min(command.firstRedirect, command.words.length);
      command.mayStoreOutput ||= redirection[0].includes('>');
    }
    index += redirection[0].length;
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
      frame.command.mayStoreOutput ||= text[index + 1] === '{';
      append(char);
      index += substitutes ? 2 : 1;
      if (substitutes) enter(')', false, frame.command);
    } else if (char === '`') {
      index += 1;
      if (frame.close === '`') {
        endCommand();
        leave();
      } else {
        append('$');
        enter('`', false, frame.command);
      }
    } else if (char === '"' && !frame.literal) {
      append('');
      frame.doubleQuoted = !frame.doubleQuoted;
      index += 1;
    } else if (frame.doubleQuoted) {
      const part = char === '"' ? char : matchAt(DOUBLE_QUOTED_TEXT, text, index)![0];
      append(part);
      index += part.length;
    } else if (char === "'") {
      const allowsEscapes = text[index - 1] === '$';
      let end = index + 1;
      while (end < text.length && text[end] !== "'") end += allowsEscapes && text[end] === '\\' ? 2 : 1;
      if (end >= text.length) {
        quotesClose = false;
        break;
      }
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
      grouped = true;
      enter(')', frame.command.piped);
    } else if (char === ')') {
      endCommand();
      index += 1;
      if (frame.close === ')') leave();
      else grouped = true;
    } else if (char === '<' || char === '>') {
      readRedirection();
    } else if (char === '&' || char === '|' || char === ';') {
      if (char === '&' && text[index + 1] === '>') markRedirected();
      const separator = matchAt(COMMAND_SEPARATOR, text, index)![0];
      endCommand(separator === '|' || separator === '|&');
      index += separator.length;
    } else if (char === '#' && frame.word === null) {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
    } else {
      const part = matchAt(UNQUOTED_TEXT, text, index)![0];
      if (part === '{' && frame.word === null) {
        grouped = true;
        endCommand();
      } else append(part);
      index += part.length;
    }
  }

  const complete = quotesClose && frames.length === 1 && (literal || !frame.doubleQuoted);
  while (frames.length) {
    endCommand();
    leave();
  }
  return { commands, heredocs, grouped, complete };
}

function splitAtSeparators(text: string, splitLines: boolean): ShellCommand[] {
  const parts = text.split(splitLines ? /(\|\||&&|\|&|[&|;\n])/ : /(\|\||&&|\|&|[&|;])/);
  return parts.flatMap((part, index) => {
    const pieces = index % 2 ? [] : part.split(/\s+/).filter(Boolean);
    const command = shellCommand(pieces.filter((word) => word !== REDIRECT_MARK), parts[index - 1] === '|' || parts[index - 1] === '|&');
    const mark = pieces.findIndex((word, position) => word === REDIRECT_MARK && position > 0);
    if (mark > 0) command.firstRedirect = mark - (/^\d+$/.test(pieces[mark - 1]!) ? 1 : 0) - (pieces[0] === REDIRECT_MARK ? 1 : 0);
    return command.words.length ? [command] : [];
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

function commandsRunByFind(args: readonly string[], redirected: boolean): ShellCommand[] {
  const commands: ShellCommand[] = [];
  for (const word of args) {
    if (/^-(?:exec|ok)(?:dir)?$/.test(word)) commands.push({ ...shellCommand([]), firstRedirect: redirected ? 0 : Infinity });
    else commands[commands.length - 1]?.words.push(word);
  }
  return commands;
}

function onlyChecksSyntax({ words, firstRedirect }: ShellCommand): boolean {
  const start = words.length - withoutPrefixes(words).length;
  const head = words[start];
  if (head === undefined || EXPANSION.test(head) || !/^bash(?:-[\w.]+)?$/.test(commandName(head))) return false;
  if (words.slice(0, start).some((word) => commandName(word) === 'xargs')) return false;
  let checksOnly = false;
  let index = start + 1;
  for (; index < words.length; index += 1) {
    const option = words[index]!;
    if (index >= firstRedirect || /^[$`{*?[]/.test(option)) return false;
    if (option === '-' || option === '--' || !/^[-+]/.test(option)) break;
    if (BASH_LONG_OPTION.test(option)) continue;
    if (!BASH_SHORT_OPTIONS.test(option)) return false;
    const enables = option.startsWith('-');
    for (const letter of option.slice(1)) {
      if (letter === 'n') checksOnly = enables;
      if (letter !== 'o' && letter !== 'O') continue;
      index += 1;
      const value = words[index];
      if (value === undefined || index >= firstRedirect || !/^[a-z_-]+$/.test(value)) return false;
      if (letter === 'o' && value === 'noexec') checksOnly = enables;
    }
  }
  return checksOnly && (index < words.length || firstRedirect > words.length);
}

function launchedScript(name: string, args: readonly string[]): string | null {
  const option = POSIX_SHELL.test(name) ? /^-[A-Za-z]*c[A-Za-z]*$/ : WINDOWS_SHELL.test(name) ? /^(?:-c(?:ommand)?|\/[ck])$/i : null;
  let index = option ? args.findIndex((word) => option.test(word)) : -1;
  if (index < 0) return null;
  index += 1;
  const isOption = (word = '') => /^[-+]/.test(word);
  const precedesOption = (position: number) => /^[$`{]/.test(args[position] ?? '') && isOption(args[position + 1]);
  while (POSIX_SHELL.test(name) && (isOption(args[index]) || precedesOption(index))) {
    index += /^[-+][A-Za-z]*[oO]$/.test(args[index]!) ? 2 : 1;
  }
  return args.slice(index).join(' ');
}

function isHighRiskInvocation(name: string, args: readonly string[], redirected: boolean, context: ScanContext): boolean {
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
      return hasHighRiskCommand(commandsRunByFind(args, redirected), { ...context, outputShown: false });
  }
  if (name.startsWith('mkfs.')) return true;
  const script = launchedScript(name, args);
  return script !== null && isHighRiskScript(script, { ...context, depth: context.depth + 1 });
}

function hasHighRiskCommand(commands: readonly ShellCommand[], context: ScanContext): boolean {
  let fetched = false;
  return commands.some((command) => {
    const [head, ...args] = withoutPrefixes(command.words);
    if (!head) return false;
    const name = commandName(head);
    fetched ||= name === 'curl' || name === 'wget';
    if (onlyChecksSyntax(command)) return false;
    if (command.piped && fetched && POSIX_SHELL.test(name)) return true;
    const outputShown = context.outputShown && !command.pipesTo && !command.feeds && !command.mayStoreOutput;
    return isHighRiskInvocation(name, args, command.firstRedirect < Infinity, { ...context, outputShown });
  });
}

function isHighRiskIgnoringQuotes(text: string, splitLines: boolean, depth: number): boolean {
  const spaced = text.replace(/[()]|\\(?!\w)/g, ' ').replace(/[`<>]+/g, ` ${REDIRECT_MARK} `);
  return [' ', ''].some((quote) => hasHighRiskCommand(splitAtSeparators(spaced.replace(/["']/g, quote), splitLines), { depth, outputShown: false }));
}

function runsShell({ words }: ShellCommand): boolean {
  const [head] = withoutPrefixes(words);
  return head !== undefined && POSIX_SHELL.test(commandName(head));
}

function runsRemoteShell({ words }: ShellCommand): boolean {
  const [head, ...args] = withoutPrefixes(words);
  if (!head || !REMOTE_RUNNER.test(commandName(head))) return false;
  const remoteWords = args.join(' ').split(/[\s;&|()]+/);
  const start = remoteWords.findIndex((word) => POSIX_SHELL.test(commandName(word)));
  return start >= 0 && !onlyChecksSyntax(shellCommand(remoteWords.slice(start)));
}

function printsOnly({ words, mayStoreOutput }: ShellCommand): boolean {
  return !mayStoreOutput && PRINTING_COMMAND.test(withoutPrefixes(words)[0] ?? '');
}

function submitsText({ words, mayStoreOutput }: ShellCommand): boolean {
  const [head, subcommand] = withoutPrefixes(words);
  return !mayStoreOutput && ((head === 'git' && subcommand === 'commit') || (head === 'gh' && (subcommand === 'pr' || subcommand === 'issue')));
}

function onlyWritesFiles(command: ShellCommand): boolean {
  const [head = ''] = withoutPrefixes(command.words);
  return PRINTING_COMMAND.test(head) || HARMLESS_COMMAND.test(head) || onlyChecksSyntax(command);
}

function runsHeredocInput({ commands, heredocs, complete }: ShellScript, outputShown: boolean): (heredoc: Heredoc) => boolean {
  if (!heredocs.length) return () => false;
  const startsShell = commands.some(runsShell) && !(outputShown && commands.every(onlyWritesFiles));
  const showsText = new Set<ShellCommand>();
  const reachesRemoteShell = new Set<ShellCommand>();
  for (const command of [...commands].reverse()) {
    const { pipesTo, feeds } = command;
    if (runsRemoteShell(command) || (pipesTo && reachesRemoteShell.has(pipesTo))) reachesRemoteShell.add(command);
    if (complete && onlyChecksSyntax(command)) showsText.add(command);
    else if (outputShown && (printsOnly(command) || submitsText(command))
      && (!pipesTo || showsText.has(pipesTo)) && (!feeds || showsText.has(feeds))) showsText.add(command);
  }
  return ({ reader }) => reachesRemoteShell.has(reader) || (startsShell && !showsText.has(reader));
}

function isHighRiskHeredoc({ body, expands }: Heredoc, runsAsInput: boolean, depth: number): boolean {
  const context = { depth: depth + 1, outputShown: false };
  return (expands && isHighRiskScript(body, context, true)) || (runsAsInput && isHighRiskScript(body, context));
}

function isHighRiskScript(text: string, { depth, outputShown }: ScanContext, literal = false): boolean {
  if (depth > MAX_LAUNCHER_DEPTH) return true;
  const script = parseShellScript(text, literal);
  const { commands, heredocs, grouped, complete } = script;
  const showsOutput = outputShown && complete && !grouped && !commands.some(({ words }) => GROUPING_WORD.test(words[0]!));
  if (hasHighRiskCommand(commands, { depth, outputShown: showsOutput })) return true;
  if (!literal && !complete && isHighRiskIgnoringQuotes(text, true, depth)) return true;
  const runsAsInput = runsHeredocInput(script, showsOutput);
  return heredocs.some((heredoc) => isHighRiskHeredoc(heredoc, runsAsInput(heredoc), depth));
}

export function isHighRiskShellCommand(command: string): boolean {
  let text: string | null = command;
  for (let layer = 0; text !== null && layer <= MAX_LAUNCHER_DEPTH; layer += 1) {
    if (isHighRiskScript(text, { depth: 0, outputShown: true }) || isHighRiskIgnoringQuotes(text, false, 0)) return true;
    text = normalizeDisplayCommand(text);
  }
  return false;
}
