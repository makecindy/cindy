import { normalizeDisplayCommand } from './commandDisplay.js';

interface ScanContext {
  depth: number;
  outputShown: boolean;
  flattened?: boolean;
}

interface ShellCommand {
  words: string[];
  piped: boolean;
  firstRedirect: number;
  optionsEnded?: boolean;
  mayStoreOutput: boolean;
  stdinRedirected?: boolean;
  dupsStdin?: boolean;
  fdAliases?: Map<number, Set<number | null>>;
  pipesTo?: ShellCommand;
  outputProcs?: ShellCommand[];
  outputProcArgs?: ShellCommand[];
  feeds?: ShellCommand;
}

type CommandNode = ShellCommand | CommandNode[];
type OutOrigin = 'orig1' | 'orig2' | 'other' | 'unknown';

interface ShellFrame {
  close: ')' | '`' | null;
  literal: boolean;
  doubleQuoted: boolean;
  word: string | null;
  command: ShellCommand;
  lastWords: string[];
  redirectTarget?: boolean;
  hereStringTarget?: boolean;
  hereStringFd?: number | null;
  stdinTarget?: 'file' | 'dup';
  stdinDupFd?: number | null;
  outputRedirectFd?: number | null;
  outputRedirectOp?: string;
  outputRedirectBoth?: boolean;
  outputRedirectExplicitFd?: boolean;
  fdOut?: Map<number, OutOrigin>;
  fdProcs?: Map<number, ShellCommand | number>;
  allOutProcs?: ShellCommand[];
  atCommandStart: boolean;
  canAssign: boolean;
  inDeclaration: boolean;
  afterFor: boolean;
  afterTime: boolean;
  caseWordIndex?: number;
  caseDepth: number;
  patternStart?: number;
  patternDepth: number;
  condStart?: number;
  condDepth: number;
  condPrevWord?: string;
  condNextExec?: boolean;
  arrayStart?: number;
  arrayDepth: number;
  arrayWord?: string;
  arraySubscript?: boolean;
  arithStart?: number;
  arithDepth: number;
  arithCommands?: CommandNode[];
  arithPlaceholder?: string;
  arithWords?: string[];
  procCommands?: CommandNode[];
  deferredCommands?: CommandNode[];
  groupOut?: ShellCommand;
  braceOutputs: ShellCommand[];
  lastGroupOut?: ShellCommand;
  subStart?: number;
}

interface Heredoc {
  reader: ShellCommand;
  fd: number | null;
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
  fallbackText: string;
  fallbackSnippets: string[];
  condExprs: string[];
  arithExprs: string[];
  uncertainEscape: boolean;
  uncertainExpansions: number[];
}

const MAX_LAUNCHER_DEPTH = 4;
const UNQUOTED_TEXT = /[^\s\\'"`$&|;()<>]+/y;
const ARRAY_TEXT = /[^\s\\'"`$&|;()<>\[\]]+/y;
const DOUBLE_QUOTED_TEXT = /[^\\"`$]+/y;
const COMMAND_SEPARATOR = /\|\||&&|\|&|[&|;]/y;
const REDIRECTION = /[<>]+&?/y;
const DISCARDED_OUTPUT = /(?:>>?[ \t]*\/dev\/(?:null|stdout|stderr|tty)|[<>]+&(?:[12]|-))(?=[\s;&|()<>]|$)/y;
const COND_ARITH_OP = /^-(?:eq|ne|lt|le|gt|ge)$/;

const UNKNOWN_OPTION = '\0option';
const REDIRECT_MARK = '\0';
const STDIN_REDIRECT_MARK = '\0<';
const PRINTED_OPEN = '${\0';
const PRINTED_CLOSE = '\0}';
const ANSI_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
};
const ECHO_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\',
};
const ANSI_ESCAPE = /\\(x[\da-fA-F]{1,2}|[0-7]{1,3}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|c\\\\|c[^]|[^])/g;
const EXPANSION = /[$`{}*?[]/;
const POSIX_SHELL = /^(?:ba|z|da|k)?sh(?:-[\w.]+)?$/;
const WINDOWS_SHELL = /^(?:pwsh|powershell|cmd)$/;
const LEADING_KEYWORD = /^(?:if|then|elif|else|while|until|do|!|\{|\})$/;
const GROUPING_WORD = /^(?:if|then|elif|else|fi|while|until|for|select|do|done|case|esac|function|coproc|exec|alias|\{|\})$/;
const PRINTING_COMMAND = /^(?:(?:\/usr)?\/bin\/)?(?:cat|echo|grep|head|tail|wc|tr|cut|nl|jq)$/;
const HARMLESS_COMMAND = /^(?:cd|chmod|ls|mkdir|pwd|true)$/;
const REMOTE_RUNNER = /^(?:ssh|docker|podman|kubectl)$/;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const ARRAY_ASSIGN = /^[A-Za-z_]\w*\+?=$/;
const ARRAY_ASSIGN_BUILTIN = /^(?:declare|local|typeset|readonly|export)$/;
const ARITH_ASSIGN_BUILTIN = /^(?:declare|typeset|local)$/;
const SUBSCRIPT_ASSIGN = /^([A-Za-z_]\w*)\[([\s\S]+)\]\+?=([\s\S]*)$/;
const SUBSCRIPT_VAR = /^([A-Za-z_]\w*)\[([\s\S]+)\]$/;
const VAR_ASSIGN = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/;
const BASH_LONG_OPTION = /^--(?:login|noprofile|norc|posix|verbose)$/;
const BASH_SHORT_OPTIONS = /^[-+][abcefhklmnostuvxBCEHOPT]+$/;
const GIT_OPTION_WITH_VALUE = /^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/;
const SSH_OPTION_WITH_VALUE = /^-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]$/;
const CONTAINER_GLOBAL_OPTION_WITH_VALUE = /^(?:-[Hl]|--(?:config|context|host|log-level|tlscacert|tlscert|tlskey|connection|identity|root|runroot|url))$/;
const CONTAINER_EXEC_OPTION_WITH_VALUE = /^(?:-[euw]|--(?:detach-keys|env|env-file|user|workdir|preserve-fds))$/;
const CONTAINER_RUN_OPTION_WITH_VALUE = /^(?:-[aehlmnpuvw]|--(?:add-host|annotation|attach|blkio-weight|cap-add|cap-drop|cgroup-parent|cgroupns|cidfile|cpu-period|cpu-quota|cpu-rt-period|cpu-rt-runtime|cpu-shares|cpus|cpuset-cpus|cpuset-mems|detach-keys|device|dns|dns-option|dns-search|domainname|entrypoint|env|env-file|expose|gpus|group-add|health-cmd|health-interval|health-retries|health-start-period|health-timeout|hostname|ip|ip6|ipc|isolation|kernel-memory|label|label-file|link|log-driver|log-opt|mac-address|memory|memory-reservation|memory-swap|memory-swappiness|mount|name|network|network-alias|pid|pids-limit|platform|publish|pull|restart|runtime|security-opt|shm-size|stop-signal|stop-timeout|storage-opt|sysctl|tmpfs|ulimit|user|userns|uts|volume|volume-driver|volumes-from|workdir))$/;
const KUBECTL_OPTION_WITH_VALUE = /^(?:-[cfknos]|--(?:as|as-group|as-uid|cache-dir|certificate-authority|client-certificate|client-key|cluster|container|context|filename|kubeconfig|namespace|output|pod-running-timeout|request-timeout|server|tls-server-name|token|user))$/;
const MAX_PRINTF_PADDING = 4;
const CURL_NO_VALUE_OPTION = /^(?:-[46fikLqsSv]+|--(?:disable|fail|include|insecure|ipv4|ipv6|location|show-error|silent|verbose))$/;
const CURL_SHORT_PROBE = /^-[46fikLqsSv]*[VhM][46fikLqsSvVhM]*$/;
const WGET_NO_VALUE_OPTION = /^(?:-[dqv]+|-nv|--(?:debug|no-verbose|quiet|verbose))$/;
const WGET_SHORT_PROBE = /^-[dqv]*[Vh][dqvVh]*$/;
const WGET_OPTION_WITH_VALUE = /^(?:-[dqv]*[aeioPtTUw]|--(?:append-output|bind-address|body-data|body-file|ca-certificate|ca-directory|certificate|config|default-page|directory-prefix|domains|exclude-domains|execute|header|http-password|http-user|input-file|level|limit-rate|load-cookies|max-redirect|method|output-file|password|post-data|post-file|private-key|proxy-password|proxy-user|quota|referer|reject|save-cookies|timeout|tries|user|user-agent|wait|waitretry))$/;
const FD_PATH = /^\/(?:dev|proc\/(?:self|\d+))\/fd\/(\d+)$/;
const STDIN_IGNORING_COMMAND = /^(?:echo|printf|true|false|pwd|cd|ls|mkdir|rmdir|touch|sleep|date|uname|whoami|id|hostname|basename|dirname|realpath|test|\[)$/;
const PREFIX_COMMANDS = new Map<string, { optionWithValue?: RegExp; operands?: number; lookupOption?: RegExp }>([
  ['builtin', {}],
  ['command', { lookupOption: /^-p*[vV][pvV]*$/ }],
  ['env', { optionWithValue: /^(?:-[i0v]*[uCPa]|--(?:unset|chdir|argv0))$/ }],
  ['exec', { optionWithValue: /^-[cl]*a$/ }],
  ['nice', { optionWithValue: /^(?:-n|--adjustment)$/ }],
  ['nohup', {}],
  ['time', { optionWithValue: /^(?:-[ahlpqtvV]*[fo]|--(?:format|output))$/ }],
  ['timeout', { optionWithValue: /^(?:-[fpv]*[ks]|--(?:kill-after|signal))$/, operands: 1 }],
  ['xargs', { optionWithValue: /^(?:-[0oprtx]*[EIJLPRSadns]|--(?:arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var))$/ }],
]);

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function shellCommand(words: string[], piped = false, feeds?: ShellCommand): ShellCommand {
  return { words, piped, feeds, firstRedirect: Infinity, mayStoreOutput: false };
}

function addFdAlias(command: ShellCommand, targetFd: number | null, sourceFd: number | null): void {
  if (targetFd === null) return;
  const aliases = command.fdAliases ??= new Map();
  let set = aliases.get(targetFd);
  if (!set) {
    set = new Set();
    aliases.set(targetFd, set);
  }
  set.add(sourceFd);
}

function echoOutput(args: readonly string[]): string | null {
  let start = 0;
  let interpretEscapes = false;
  while (start < args.length && /^-[neE]+$/.test(args[start]!)) {
    for (const flag of args[start]!.slice(1)) {
      if (flag === 'e') interpretEscapes = true;
      else if (flag === 'E') interpretEscapes = false;
    }
    start += 1;
  }
  if (start >= args.length) return null;
  const output = args.slice(start).join(' ');
  return interpretEscapes ? decodeBackslashEscapes(output, 'echo').text : output;
}

function encodePrintedOutput(text: string, quoted = false): string {
  if (!text) return '{\0\0}';
  if (text.includes('\0') || EXPANSION.test(text)) return '';
  return `{\0${quoted ? text : text.split(/[ \t\n]+/).join('\0')}\0}`;
}

function printedOptions([name, ...args]: readonly string[], quoted = false): string {
  if (name !== 'echo' && args.includes('-')) return UNKNOWN_OPTION;
  if (name === 'echo') {
    if (args.some((word) => EXPANSION.test(word))) return '';
    return encodePrintedOutput(echoOutput(args) ?? '', quoted);
  }
  if (name === 'printf') {
    if (args.some((word) => EXPANSION.test(word))) return '';
    let start = 0;
    if (args[0] === '--') start = 1;
    else if (args[0]?.startsWith('-v')) return '{\0\0}';
    const format = args[start];
    if (format === undefined) return '{\0\0}';
    const { rendered, uncertain } = formatPrintf(format, args.slice(start + 1));
    if (uncertain) return '';
    return encodePrintedOutput(rendered, quoted);
  }
  return '';
}

function decodeAnsiQuote(quoted: string): string | null {
  let uncertain = false;
  let truncated = false;
  const decoded = quoted.replace(ANSI_ESCAPE, (raw, escape: string) => {
    if (truncated) return '';
    const simple = ANSI_ESCAPES[escape];
    if (simple !== undefined) return simple;
    const kind = escape[0]!;
    if (escape.length === 1 && !/[0-7]/.test(kind)) {
      uncertain ||= /[xuUc]/.test(kind);
      return raw;
    }
    let value: number;
    if (kind === 'c') value = escape[1] === '?' ? 127 : escape.charCodeAt(1) & 31;
    else if (/[0-7]/.test(kind)) value = Number.parseInt(escape, 8) & 255;
    else value = Number.parseInt(escape.slice(1), 16);
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
      uncertain = true;
      return raw;
    }
    truncated = value === 0;
    return String.fromCodePoint(value);
  });
  return uncertain ? null : decoded.split('\0', 1)[0]!;
}

function parseHeredocStart(
  text: string,
  start: number,
): { end: string; indented: boolean; expands: boolean; nextIndex: number } | null {
  if (!text.startsWith('<<', start) || text[start + 2] === '<') return null;
  let index = start + 2;
  const indented = text[index] === '-';
  if (indented) index += 1;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1;
  const wordStart = index;
  let end = '';
  let quoted = false;
  while (index < text.length) {
    const char = text[index]!;
    if (/[\s;&|<>()]/.test(char)) break;
    if (char === '$' && text[index + 1] === "'") {
      const startPos = index + 2;
      let close = startPos;
      while (close < text.length && text[close] !== "'") close += text[close] === '\\' ? 2 : 1;
      if (close >= text.length) return null;
      const decoded = decodeAnsiQuote(text.slice(startPos, close));
      if (decoded === null) return null;
      end += decoded;
      quoted = true;
      index = close + 1;
    } else if (char === '$' && text[index + 1] === '"') {
      index += 1;
    } else if (char === "'") {
      const close = text.indexOf("'", index + 1);
      if (close < 0) return null;
      end += text.slice(index + 1, close);
      quoted = true;
      index = close + 1;
    } else if (char === '"') {
      quoted = true;
      index += 1;
      let closed = false;
      while (index < text.length) {
        const inner = text[index]!;
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (inner === '\\' && index + 1 < text.length) {
          const next = text[index + 1]!;
          if (next === '\n') {
            index += 2;
            continue;
          }
          if (next === '"' || next === '\\') {
            end += next;
            index += 2;
            continue;
          }
        }
        end += inner;
        index += 1;
      }
      if (!closed) return null;
    } else if (char === '\\') {
      if (index + 1 >= text.length) return null;
      const next = text[index + 1]!;
      index += 2;
      if (next === '\n') continue;
      quoted = true;
      end += next;
    } else {
      end += char;
      index += 1;
    }
  }
  if (index === wordStart) return null;
  return { end, indented, expands: !quoted, nextIndex: index };
}

function visitCommandNodes(root: readonly CommandNode[], visit: (command: ShellCommand) => void): void {
  const stack: { list: readonly CommandNode[]; pos: number }[] = [{ list: root, pos: 0 }];
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    if (top.pos >= top.list.length) {
      stack.pop();
      continue;
    }
    const node = top.list[top.pos++]!;
    if (Array.isArray(node)) {
      if (node.length) stack.push({ list: node, pos: 0 });
    } else {
      visit(node);
    }
  }
}

function parseShellScript(text: string, literal = false): ShellScript {
  const rootNodes: CommandNode[] = [];
  const heredocs: Heredoc[] = [];
  const awaitedHeredocs: Heredoc[] = [];
  const openFrame = (
    close: ShellFrame['close'],
    piped = false,
    feeds?: ShellCommand,
    groupOut?: ShellCommand,
    incoming?: ShellCommand,
    subStart?: number,
    procCommands?: CommandNode[],
  ): ShellFrame => ({
    close, atCommandStart: true, canAssign: true, inDeclaration: false, afterFor: false, afterTime: false,
    caseDepth: 0, patternDepth: 0, condDepth: 0, arrayDepth: 0, arithDepth: 0,
    literal: false, doubleQuoted: false, word: null,
    command: incoming ?? shellCommand([], piped, feeds), lastWords: [], groupOut, braceOutputs: [], procCommands,
    subStart,
  });
  const frames = [{ ...openFrame(null), literal, doubleQuoted: literal }];
  let frame = frames[0]!;
  let grouped = false;
  let heredocsClose = true;
  let quotesClose = true;
  let uncertainEscape = false;
  const uncertainExpansions: number[] = [];
  const fallbackSnippets: string[] = [];
  const condExprs: string[] = [];
  const arithExprs: string[] = [];
  let subDepth = 0;
  let subHasUnresolved = false;
  const subIntVars = new Set<string>();
  const subNamerefs = new Set<string>();
  let index = 0;
  let rootWordStart = -1;

  const wordEnds: number[] = [];
  const scrubs: [number, number, string][] = [];
  const addScrub = (start: number, end: number, replacement: string) => {
    while (scrubs.length && scrubs[scrubs.length - 1]![0] >= start) scrubs.pop();
    if (!scrubs.length || scrubs[scrubs.length - 1]![1] <= start) scrubs.push([start, end, replacement]);
  };
  const pushCommands = (dest: ShellCommand[], list: readonly ShellCommand[]) => {
    for (const item of list) dest.push(item);
  };
  const targetNodes = (target: ShellFrame | undefined = frame): CommandNode[] =>
    target?.arithCommands ?? target?.procCommands ?? rootNodes;
  const recordSubCommand = (command: ShellCommand) => {
    if (subDepth > 0 && !subHasUnresolved && hasUnresolvedExecutable(command, subIntVars, subNamerefs)) {
      subHasUnresolved = true;
    }
  };
  const getOutOrigin = (fd: number): OutOrigin => frame.fdOut?.get(fd) ?? (fd === 1 ? 'orig1' : fd === 2 ? 'orig2' : 'other');
  const setOutOrigin = (fd: number | null, origin: OutOrigin) => {
    if (fd === null) return;
    (frame.fdOut ??= new Map()).set(fd, origin);
  };
  const setOutProc = (fd: number | null, proc: ShellCommand | number | undefined) => {
    if (fd === null) return;
    if (proc !== undefined) (frame.fdProcs ??= new Map()).set(fd, proc);
    else frame.fdProcs?.delete(fd);
  };
  const copyOutFd = (dst: number | null, src: number) => {
    setOutOrigin(dst, getOutOrigin(src));
    setOutProc(dst, frame.fdProcs?.get(src));
  };
  const clearOutFd = (dst: number | null, origin: OutOrigin = 'other') => {
    setOutOrigin(dst, origin);
    setOutProc(dst, undefined);
  };
  const setOutAny = (dst: number | null) => {
    setOutOrigin(dst, 'unknown');
    setOutProc(dst, frame.allOutProcs?.length ? frame.allOutProcs.length : undefined);
  };
  const redirectOutToPath = (dst: number | null, word: string) => {
    if (word === '/dev/stdout') {
      copyOutFd(dst, 1);
      return;
    }
    if (word === '/dev/stderr') {
      copyOutFd(dst, 2);
      return;
    }
    const fdMatch = FD_PATH.exec(word);
    if (fdMatch) {
      copyOutFd(dst, Number.parseInt(fdMatch[1]!, 10));
      return;
    }
    clearOutFd(dst);
  };
  const stdoutOrigin = (): OutOrigin => (frame.fdOut ? (frame.fdOut.get(1) ?? 'orig1') : 'orig1');
  const stdoutReachesPipe = (pipeMode: 'none' | 'stdout' | 'both'): boolean => {
    const origin = stdoutOrigin();
    return origin === 'orig1' || origin === 'unknown' || (pipeMode === 'both' && origin === 'orig2');
  };
  const stdoutReachesCapture = (): boolean => {
    const origin = stdoutOrigin();
    return origin === 'orig1' || origin === 'unknown';
  };
  const append = (part: string) => {
    if (frames.length === 1 && frame.word === null) rootWordStart = index;
    frame.word = (frame.word ?? '') + part;
  };
  const endWord = () => {
    if (frame.word === null) return;
    if (frame.hereStringTarget) {
      heredocs.push({ reader: frame.command, fd: frame.hereStringFd ?? 0, end: '', indented: false, expands: false, body: frame.word });
    } else if (frame.redirectTarget) {
      if (frame.stdinTarget === 'file') {
        const effFd = frame.stdinDupFd ?? 0;
        const fdMatch = FD_PATH.exec(frame.word);
        const srcFd = frame.word === '/dev/stdin'
          ? 0
          : (fdMatch ? Number.parseInt(fdMatch[1]!, 10) : (EXPANSION.test(frame.word) ? null : undefined));
        if (srcFd !== undefined) addFdAlias(frame.command, effFd, srcFd);
        if (srcFd === 0 || (effFd === 0 && EXPANSION.test(frame.word))) frame.command.dupsStdin = true;
        else if (effFd === 0) frame.command.stdinRedirected = true;
      } else if (frame.stdinTarget === 'dup') {
        const dupDigits = /^(\d+)-?$/.exec(frame.word);
        const srcFd = dupDigits ? Number.parseInt(dupDigits[1]!, 10) : (EXPANSION.test(frame.word) ? null : undefined);
        if (srcFd !== undefined) addFdAlias(frame.command, frame.stdinDupFd ?? 0, srcFd);
        if (srcFd === 0 || EXPANSION.test(frame.word)) frame.command.dupsStdin = true;
        else if (frame.stdinDupFd === 0) frame.command.stdinRedirected = true;
      } else if (frame.outputRedirectFd !== undefined) {
        const effFd = frame.outputRedirectFd;
        const word = frame.word;
        if (frame.outputRedirectOp === '>&') {
          const dupDigits = /^(\d+)-?$/.exec(word);
          if (dupDigits) {
            const srcFd = Number.parseInt(dupDigits[1]!, 10);
            copyOutFd(effFd, srcFd);
            if (word.endsWith('-') && srcFd !== effFd) clearOutFd(srcFd);
          } else if (word === '-') {
            clearOutFd(effFd);
          } else if (EXPANSION.test(word)) {
            setOutAny(effFd);
            if (!frame.outputRedirectExplicitFd) setOutAny(2);
          } else {
            redirectOutToPath(effFd, word);
            if (!frame.outputRedirectExplicitFd) redirectOutToPath(2, word);
          }
        } else if (EXPANSION.test(word)) {
          setOutAny(effFd);
          if (frame.outputRedirectBoth) setOutAny(2);
        } else {
          redirectOutToPath(effFd, word);
          if (frame.outputRedirectBoth) redirectOutToPath(2, word);
        }
      }
    } else {
      if (frame.word === '--') {
        frame.command.optionsEnded = true;
      } else if (frame.word.includes(PRINTED_OPEN)) {
        const expanded = expandedPrintedWords(frame.word);
        if (expanded.includes('--')) {
          frame.command.optionsEnded = true;
          if (frames.length === 1 && rootWordStart >= 0 && frame.condStart === undefined && frame.patternStart === undefined && frame.arrayStart === undefined && !frame.arithCommands) {
            addScrub(rootWordStart, index, expanded.join(' '));
          }
        }
      }
      frame.command.words.push(frame.word);
      if (frame.arithCommands && (/[A-Za-z_]/.test(frame.word) || frame.word.includes('$(') || frame.word.includes('`'))) {
        (frame.arithWords ??= []).push(frame.word);
      }
      const continuesStart = LEADING_KEYWORD.test(frame.word) || frame.word === 'time' || (frame.afterTime && frame.word === '-p');
      if (frame.atCommandStart && ARRAY_ASSIGN_BUILTIN.test(frame.word)) frame.inDeclaration = true;
      frame.canAssign &&= continuesStart || ASSIGNMENT.test(frame.word) || frame.inDeclaration;
      frame.afterFor = frame.atCommandStart && frame.word === 'for';
      if (frame.atCommandStart && frame.word === 'case') frame.caseWordIndex = frame.command.words.length - 1;
      frame.afterTime = frame.atCommandStart && frame.word === 'time';
      frame.atCommandStart &&= continuesStart;
      if (frames.length === 1) wordEnds.push(index);
    }
    frame.redirectTarget = false;
    frame.hereStringTarget = false;
    frame.hereStringFd = undefined;
    frame.stdinTarget = undefined;
    frame.stdinDupFd = undefined;
    frame.outputRedirectFd = undefined;
    frame.outputRedirectOp = undefined;
    frame.outputRedirectBoth = undefined;
    frame.outputRedirectExplicitFd = undefined;
    frame.word = null;
    if (frames.length === 1) rootWordStart = -1;
  };
  const currentGroupOut = () => frame.braceOutputs[frame.braceOutputs.length - 1] ?? frame.groupOut;
  const endCommand = (pipeMode: 'none' | 'stdout' | 'both' = 'none') => {
    const pipesOutput = pipeMode !== 'none';
    endWord();
    const reachesPipe = stdoutReachesPipe(pipeMode);
    const reachesCapture = stdoutReachesCapture();
    const stdoutProc = frame.fdProcs?.get(1);
    if (typeof stdoutProc === 'number') {
      if (frame.allOutProcs) {
        const dest = frame.command.outputProcs ??= [];
        for (let i = 0; i < stdoutProc && i < frame.allOutProcs.length; i += 1) {
          dest.push(frame.allOutProcs[i]!);
        }
      }
    } else if (stdoutProc !== undefined) {
      (frame.command.outputProcs ??= []).push(stdoutProc);
    }
    frame.redirectTarget = false;
    frame.hereStringTarget = false;
    frame.hereStringFd = undefined;
    frame.stdinTarget = undefined;
    frame.stdinDupFd = undefined;
    frame.outputRedirectFd = undefined;
    frame.outputRedirectOp = undefined;
    frame.outputRedirectBoth = undefined;
    frame.outputRedirectExplicitFd = undefined;
    frame.fdOut = undefined;
    frame.fdProcs = undefined;
    frame.allOutProcs = undefined;
    const { command } = frame;
    if (!command.words.length) {
      command.piped ||= pipesOutput;
      if (frame.deferredCommands?.length) {
        if (!frame.literal) targetNodes().push(frame.deferredCommands);
        frame.deferredCommands = undefined;
      }
      if (frame.lastGroupOut) {
        if (command.mayStoreOutput) frame.lastGroupOut.mayStoreOutput = true;
        if (command.outputProcs?.length) {
          pushCommands(frame.lastGroupOut.outputProcs ??= [], command.outputProcs);
          command.outputProcs = undefined;
        }
        const target = pipesOutput
          ? (frame.command = shellCommand([], true, command.feeds))
          : currentGroupOut();
        if (target && (pipesOutput ? reachesPipe : reachesCapture)) frame.lastGroupOut.pipesTo = target;
        if (!reachesCapture) frame.lastGroupOut.feeds = undefined;
        frame.lastGroupOut = undefined;
      }
      return;
    }
    if (frames.length === 1) {
      const end = fixedScriptEnd(command, wordEnds);
      if (end !== undefined) addScrub(end, index, '');
      wordEnds.length = 0;
    }
    const frameFeeds = command.feeds;
    if (!reachesCapture) command.feeds = undefined;
    if (!frame.literal) {
      const dest = targetNodes();
      dest.push(command);
      if (!frame.arithCommands) recordSubCommand(command);
      if (frame.deferredCommands?.length) dest.push(frame.deferredCommands);
    }
    frame.deferredCommands = undefined;
    frame.lastWords = command.words;
    frame.command = shellCommand([], pipesOutput, frameFeeds);
    frame.atCommandStart = true;
    frame.canAssign = true;
    frame.inDeclaration = false;
    frame.afterFor = false;
    frame.afterTime = false;
    frame.caseWordIndex = undefined;
    frame.lastGroupOut = undefined;
    if (pipesOutput) {
      if (reachesPipe) command.pipesTo = frame.command;
    } else {
      const groupOut = currentGroupOut();
      if (groupOut && reachesCapture) command.pipesTo = groupOut;
    }
  };
  const closeBraceGroup = () => {
    endCommand();
    const closed = frame.braceOutputs.pop()!;
    if (!frame.literal) targetNodes().push(closed);
    frame.lastGroupOut = closed;
  };
  const noteExpansion = (position: number) => {
    if (!frame.literal && !frame.command.optionsEnded && frame.condStart === undefined && frame.patternStart === undefined && frame.arrayStart === undefined && !frame.arithCommands) {
      uncertainExpansions.push(position);
    }
  };
  const enter = (
    close: ')' | '`',
    piped = false,
    feeds?: ShellCommand,
    groupOut?: ShellCommand,
    incoming?: ShellCommand,
    subStart?: number,
    procCommands: CommandNode[] | undefined = frame.procCommands,
  ) => {
    if (subStart !== undefined) {
      if (subDepth === 0) {
        subHasUnresolved = false;
        subIntVars.clear();
        subNamerefs.clear();
      }
      subDepth += 1;
    }
    frame = openFrame(close, piped, feeds, groupOut, incoming, subStart, procCommands);
    frames.push(frame);
  };
  const enterArith = (arithStart: number, arithPlaceholder: string, feeds?: ShellCommand) => {
    frame = { ...openFrame(')', false, feeds, undefined, undefined, undefined, frame.procCommands), arithStart, arithCommands: [], arithPlaceholder };
    frames.push(frame);
  };
  const leave = (discardArith = false) => {
    const closed = frames.pop()!;
    if (closed.subStart !== undefined) {
      subDepth -= 1;
      if (subDepth === 0) {
        if (subHasUnresolved && index > closed.subStart) {
          fallbackSnippets.push(text.slice(closed.subStart, index - 1));
        }
        subHasUnresolved = false;
        subIntVars.clear();
        subNamerefs.clear();
      }
    }
    frame = frames[frames.length - 1]!;
    if (!discardArith && closed.arithCommands?.length) {
      if (subDepth > 0 && !subHasUnresolved) visitCommandNodes(closed.arithCommands, recordSubCommand);
      targetNodes().push(closed.arithCommands);
    }
    if (!discardArith && !closed.literal) {
      while (closed.braceOutputs.length) {
        const braceOut = closed.braceOutputs.pop()!;
        const outer = closed.braceOutputs[closed.braceOutputs.length - 1] ?? closed.groupOut;
        if (outer) braceOut.pipesTo = outer;
        targetNodes().push(braceOut);
      }
    }
    if (!discardArith && closed.groupOut && frame && !frame.literal) {
      targetNodes().push(closed.groupOut);
      frame.lastGroupOut = closed.groupOut;
    }
    if (closed.procCommands && closed.procCommands !== frame?.procCommands && closed.procCommands.length) {
      if (frame && !frame.literal) (frame.deferredCommands ??= []).push(closed.procCommands);
      else if (!frame) rootNodes.push(closed.procCommands);
    }
    if (frame?.word && frame.condStart === undefined && frame.patternStart === undefined && frame.arrayStart === undefined && !frame.arithCommands) {
      append(printedOptions(closed.lastWords, frame.doubleQuoted));
    }
  };
  const startPattern = () => {
    frame.patternStart = index;
    frame.patternDepth = 0;
    frame.word = null;
  };
  const readPattern = (char: string) => {
    if (frame.patternStart === undefined) return;
    if (char === '#' && frame.word === null) {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
      return;
    }
    if (char === 'e' && frame.word === null && matchAt(/esac(?=[\s;|&)]|$)/y, text, index)) {
      frame.caseDepth -= 1;
      frame.patternStart = undefined;
      index += 4;
      return;
    }
    if ((char === '<' || char === '>') && text[index + 1] === '(') {
      frame.word = '$';
      index += 2;
      enter(')', false, frame.command, undefined, undefined, index);
      return;
    }
    if (char === '(' && frame.word !== null) frame.patternDepth += 1;
    if (char === ')') {
      if (!frame.patternDepth) {
        if (frames.length === 1) addScrub(frame.patternStart, index + 1, ';');
        frame.patternStart = undefined;
        frame.word = null;
        index += 1;
        return;
      }
      frame.patternDepth -= 1;
    }
    frame.word = /\s/.test(char) ? null : char;
    index += 1;
  };
  const finishCondWord = () => {
    const word = frame.word;
    if (word === null) return;
    if (frame.condNextExec) {
      if (word.includes('$(') || word.includes('`')) condExprs.push(word);
      else if (/[A-Za-z_]/.test(word)) arithExprs.push(word);
      frame.condNextExec = false;
    } else if (word === '-v' || word === '-R') {
      frame.condNextExec = true;
    } else if (COND_ARITH_OP.test(word)) {
      if (frame.condPrevWord) {
        if (frame.condPrevWord.includes('$(') || frame.condPrevWord.includes('`')) condExprs.push(frame.condPrevWord);
        else if (/[A-Za-z_]/.test(frame.condPrevWord)) arithExprs.push(frame.condPrevWord);
      }
      frame.condNextExec = true;
    } else {
      frame.condNextExec = false;
    }
    frame.condPrevWord = word;
    frame.word = null;
  };
  const readCond = (char: string) => {
    if (char === '#' && frame.word === null) {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
      return;
    }
    if (char === '\n') {
      finishCondWord();
      index += 1;
      readHeredocs();
      return;
    }
    if (/\s/.test(char)) {
      finishCondWord();
      index += 1;
      return;
    }
    if (char === ']' && !frame.condDepth && frame.word === null && matchAt(/\]\](?=[\s;&|()<>]|$)/y, text, index)) {
      if (frames.length === 1) addScrub(frame.condStart!, index + 2, 'true');
      frame.condStart = undefined;
      frame.condPrevWord = undefined;
      frame.condNextExec = false;
      frame.word = null;
      index += 2;
      return;
    }
    if ((char === '<' || char === '>') && text[index + 1] === '(') {
      append('$');
      index += 2;
      enter(')', false, frame.command, undefined, undefined, index);
      return;
    }
    if (char === '(' || char === ')' || char === '&' || char === '|' || char === ';' || char === '<' || char === '>') {
      finishCondWord();
      if (char === '(') frame.condDepth += 1;
      else if (char === ')' && frame.condDepth) frame.condDepth -= 1;
      frame.condPrevWord = undefined;
      frame.condNextExec = false;
      index += 1;
      return;
    }
    const part = matchAt(UNQUOTED_TEXT, text, index)![0];
    append(part);
    index += part.length;
  };
  const readArray = (char: string) => {
    if (char === '#' && frame.word === null) {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
      return;
    }
    if (char === '\n') {
      frame.word = null;
      frame.arraySubscript = false;
      index += 1;
      readHeredocs();
      return;
    }
    if (/\s/.test(char)) {
      frame.word = null;
      frame.arraySubscript = false;
      index += 1;
      return;
    }
    if (char === '(' && frame.word !== null) {
      frame.arrayDepth += 1;
      append(char);
      index += 1;
      return;
    }
    if (char === ')') {
      if (!frame.arrayDepth) {
        if (frames.length === 1) addScrub(frame.arrayStart!, index + 1, '()');
        frame.arrayStart = undefined;
        frame.arraySubscript = false;
        frame.word = `${frame.arrayWord ?? '='}()`;
        frame.arrayWord = undefined;
        index += 1;
        return;
      }
      frame.arrayDepth -= 1;
      append(char);
      index += 1;
      return;
    }
    if ((char === '<' || char === '>') && text[index + 1] === '(') {
      append('$');
      index += 2;
      enter(')', false, frame.command, undefined, undefined, index);
      return;
    }
    if (char === '[') {
      if (frame.word === null) frame.arraySubscript = true;
      append(char);
      index += 1;
      return;
    }
    if (char === ']') {
      if (frame.arraySubscript && (text[index + 1] === '=' || (text[index + 1] === '+' && text[index + 2] === '='))) {
        const subscript = (frame.word ?? '').slice(1);
        if (subscript.includes('$(') || subscript.includes('`')) condExprs.push(subscript);
        else if (/[A-Za-z_]/.test(subscript)) arithExprs.push(subscript);
        frame.arraySubscript = false;
      }
      append(char);
      index += 1;
      return;
    }
    const part = matchAt(ARRAY_TEXT, text, index)?.[0] ?? char;
    append(part);
    index += part.length;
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
    let fd: number | null = 0;
    let explicitFd = false;
    if (frame.word !== null && /^\d+$/.test(frame.word)) {
      fd = Number.parseInt(frame.word, 10);
      explicitFd = true;
      frame.word = null;
    } else if (frame.word !== null && /^\{[A-Za-z_]\w*\}$/.test(frame.word)) {
      fd = null;
      explicitFd = true;
      frame.word = null;
    }
    endWord();
    const { command } = frame;
    const discarded = matchAt(DISCARDED_OUTPUT, text, index);
    if (discarded) {
      const token = discarded[0];
      const isInput = token.startsWith('<');
      const effFd = explicitFd ? fd : (isInput ? 0 : 1);
      if (isInput) {
        if (effFd === 0) command.stdinRedirected = true;
        const dupMatch = /^<&([12])$/.exec(token);
        if (dupMatch) addFdAlias(command, effFd, Number(dupMatch[1]));
      } else {
        if (token === '>&1' || token === '>>&1' || /^>>?[ \t]*\/dev\/stdout$/.test(token)) {
          copyOutFd(effFd, 1);
        } else if (token === '>&2' || token === '>>&2' || /^>>?[ \t]*\/dev\/stderr$/.test(token)) {
          copyOutFd(effFd, 2);
        } else {
          clearOutFd(effFd);
        }
      }
      index += token.length;
      return;
    }
    const heredoc = heredocsClose ? parseHeredocStart(text, index) : null;
    if (heredoc) {
      if (fd === 0) command.stdinRedirected = true;
      awaitedHeredocs.push({ reader: command, fd, end: heredoc.end, indented: heredoc.indented, expands: heredoc.expands, body: '' });
      index = heredoc.nextIndex;
      return;
    }
    const redirection = matchAt(REDIRECTION, text, index)!;
    const op = redirection[0];
    const isOutput = op.includes('>') && op !== '<>';
    const effFd = explicitFd ? fd : (isOutput ? 1 : 0);
    frame.redirectTarget = true;
    frame.hereStringTarget = op === '<<<';
    frame.hereStringFd = frame.hereStringTarget ? effFd : undefined;
    if (frame.hereStringTarget) {
      if (effFd === 0) command.stdinRedirected = true;
    } else if (op === '<' || op === '<>') {
      frame.stdinTarget = 'file';
      frame.stdinDupFd = effFd;
    } else if (op === '<&') {
      frame.stdinTarget = 'dup';
      frame.stdinDupFd = effFd;
    } else if (isOutput) {
      frame.outputRedirectFd = effFd;
      frame.outputRedirectOp = op;
      frame.outputRedirectExplicitFd = explicitFd;
    }
    if (!frame.hereStringTarget) command.firstRedirect = Math.min(command.firstRedirect, command.words.length);
    command.mayStoreOutput ||= op.includes('>');
    index += op.length;
  };

  while (index < text.length) {
    const char = text[index]!;
    if (char === '\\') {
      const next = text[index + 1] ?? '';
      index += 2;
      if (next === '\n') continue;
      const keepsBackslash = frame.doubleQuoted ? !'$`"\\'.includes(next) : /\w/.test(next);
      append(keepsBackslash ? char + next : next);
    } else if (!frame.doubleQuoted && (char === "'" || (char === '$' && text[index + 1] === "'"))) {
      const ansi = char === '$';
      const start = index + (ansi ? 2 : 1);
      let end = start;
      while (end < text.length && text[end] !== "'") end += ansi && text[end] === '\\' ? 2 : 1;
      if (end >= text.length) {
        quotesClose = false;
        break;
      }
      const quoted = text.slice(start, end);
      const decoded = ansi ? decodeAnsiQuote(quoted) : quoted;
      uncertainEscape ||= decoded === null;
      append(decoded ?? quoted);
      index = end + 1;
    } else if (char === '$') {
      const arithmetic = text[index + 1] === '(' && text[index + 2] === '(';
      const substitutes = !arithmetic && text[index + 1] === '(';
      frame.command.mayStoreOutput ||= text[index + 1] === '{';
      append(char);
      if (arithmetic) {
        const arithStart = index;
        index += 3;
        enterArith(arithStart, '0', frame.command);
      } else {
        index += substitutes ? 2 : 1;
        if (substitutes) {
          if (!matchAt(/echo[ \t]+[\w./-][\w./ -]*\)/y, text, index)) noteExpansion(index - 2);
          enter(')', false, frame.command, undefined, undefined, index);
        }
      }
    } else if (char === '`') {
      index += 1;
      if (frame.close === '`') {
        endCommand();
        leave();
      } else {
        noteExpansion(index - 1);
        append('$');
        enter('`', false, frame.command, undefined, undefined, index);
      }
    } else if (char === '"' && !frame.literal) {
      append('');
      frame.doubleQuoted = !frame.doubleQuoted;
      index += 1;
    } else if (frame.doubleQuoted) {
      const part = char === '"' ? char : matchAt(DOUBLE_QUOTED_TEXT, text, index)![0];
      append(part);
      index += part.length;
    } else if (frame.patternStart !== undefined) {
      readPattern(char);
    } else if (frame.condStart !== undefined) {
      readCond(char);
    } else if (frame.arrayStart !== undefined) {
      readArray(char);
    } else if (char === '\n') {
      endCommand();
      index += 1;
      readHeredocs();
    } else if (/\s/.test(char)) {
      endWord();
      index += 1;
    } else if (char === '(') {
      if (frame.arithCommands) {
        endCommand();
        frame.arithDepth += 1;
        index += 1;
      } else if (frame.word === null && (frame.atCommandStart || frame.afterFor) && text[index + 1] === '(') {
        const arithStart = index;
        endCommand();
        index += 2;
        enterArith(arithStart, 'true', frame.command.feeds);
      } else if (frame.canAssign && frame.word !== null && ARRAY_ASSIGN.test(frame.word)) {
        frame.arrayStart = index;
        frame.arrayDepth = 0;
        frame.arrayWord = frame.word;
        frame.arraySubscript = false;
        frame.word = null;
        index += 1;
      } else {
        if (frame.word && /[?*+@!]$/.test(frame.word)) noteExpansion(index);
        endCommand();
        index += 1;
        grouped = true;
        const incoming = !frame.command.words.length && frame.command.piped ? frame.command : undefined;
        const feeds = frame.command.feeds;
        if (incoming) frame.command = shellCommand([], false, feeds);
        enter(')', incoming !== undefined, feeds, shellCommand([], false, feeds), incoming);
      }
    } else if (char === ')') {
      if (frame.arithCommands) {
        if (frame.arithDepth) {
          endCommand();
          frame.arithDepth -= 1;
          index += 1;
        } else if (text[index + 1] === ')') {
          endWord();
          const { arithStart, arithPlaceholder, arithWords } = frame;
          if (arithWords?.length) {
            for (const word of arithWords) arithExprs.push(word);
          }
          leave(true);
          index += 2;
          if (frames.length === 1 && frame.condStart === undefined && frame.patternStart === undefined && frame.arrayStart === undefined && arithStart !== undefined) {
            addScrub(arithStart, index, arithPlaceholder ?? '0');
          }
        } else {
          endCommand();
          const groupOut = shellCommand([], false, frame.command.feeds);
          visitCommandNodes(frame.arithCommands, (item) => {
            if (!item.pipesTo) item.pipesTo = groupOut;
            recordSubCommand(item);
          });
          (frame.procCommands ?? rootNodes).push(frame.arithCommands);
          frame.arithCommands = undefined;
          frame.arithStart = undefined;
          frame.arithPlaceholder = undefined;
          frame.arithWords = undefined;
          frame.groupOut = groupOut;
          grouped = true;
          index += 1;
        }
      } else {
        endCommand();
        index += 1;
        if (frame.close === ')') leave();
        else grouped = true;
      }
    } else if (char === '<' || char === '>') {
      if (frame.arithCommands) {
        endWord();
        index += 1;
      } else if (text[index + 1] === '(') {
        append('$');
        index += 2;
        if (char === '>') {
          const consumer = shellCommand([], true, frame.command.feeds);
          if (frame.redirectTarget) {
            if (frame.outputRedirectFd !== undefined) {
              (frame.allOutProcs ??= []).push(consumer);
              setOutOrigin(frame.outputRedirectFd, 'other');
              setOutProc(frame.outputRedirectFd, consumer);
              if (frame.outputRedirectBoth || (frame.outputRedirectOp === '>&' && !frame.outputRedirectExplicitFd)) {
                setOutOrigin(2, 'other');
                setOutProc(2, consumer);
              }
              frame.outputRedirectFd = undefined;
            }
          } else {
            (frame.command.outputProcArgs ??= []).push(consumer);
          }
          enter(')', true, frame.command.feeds, undefined, consumer, index, []);
        } else {
          enter(')', false, frame.command, undefined, undefined, index);
        }
      } else {
        readRedirection();
      }
    } else if (char === ';' && frame.caseDepth && (text[index + 1] === ';' || text[index + 1] === '&')) {
      endCommand();
      index += text.startsWith(';;&', index) ? 3 : 2;
      startPattern();
    } else if (char === '&' || char === '|' || char === ';') {
      if (char === '&' && text[index + 1] === '>') {
        markRedirected();
        frame.redirectTarget = true;
        frame.outputRedirectFd = 1;
        frame.outputRedirectBoth = true;
        index += text[index + 2] === '>' ? 3 : 2;
        continue;
      }
      const separator = matchAt(COMMAND_SEPARATOR, text, index)![0];
      endCommand(separator === '|' ? 'stdout' : separator === '|&' ? 'both' : 'none');
      index += separator.length;
    } else if (char === '#' && frame.word === null && !frame.arithCommands) {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline;
    } else {
      const part = matchAt(UNQUOTED_TEXT, text, index)![0];
      const words = frame.command.words;
      if (!frame.arithCommands && part === 'in' && frame.word === null && frame.caseWordIndex !== undefined && words.length === frame.caseWordIndex + 2) {
        endCommand();
        frame.caseDepth += 1;
        index += part.length;
        startPattern();
        continue;
      }
      if (!frame.arithCommands && part === '[[' && frame.word === null && frame.atCommandStart
        && (text[index + 2] === '(' || /\s/.test(text[index + 2] ?? ''))) {
        endCommand();
        frame.condStart = index;
        frame.condDepth = 0;
        frame.condPrevWord = undefined;
        frame.condNextExec = false;
        index += 2;
        continue;
      }
      if (!frame.arithCommands && part === 'esac' && frame.caseDepth && frame.word === null && !words.length) frame.caseDepth -= 1;
      const braceStartsGroup = frame.atCommandStart
        || (words[0] === 'function' && words.length === 2)
        || (words[0] === 'coproc' && words.length <= 2);
      if (part === '{' && frame.word === null && braceStartsGroup) {
        grouped = true;
        endCommand();
        frame.braceOutputs.push(shellCommand([], false, frame.command.feeds));
      } else if (part === '}' && frame.word === null && frame.atCommandStart && frame.braceOutputs.length) {
        closeBraceGroup();
      } else append(part);
      index += part.length;
    }
  }

  const complete = quotesClose && frames.length === 1 && (literal || !frame.doubleQuoted) && frame.condStart === undefined && frame.arrayStart === undefined;
  while (frames.length) {
    endCommand();
    leave();
  }
  const commands: ShellCommand[] = [];
  visitCommandNodes(rootNodes, (command) => {
    commands.push(command);
  });
  let fallbackText = text;
  if (complete && scrubs.length) {
    const parts: string[] = [];
    let cursor = 0;
    for (const [start, end, replacement] of scrubs) {
      parts.push(text.slice(cursor, start), replacement);
      cursor = end;
    }
    parts.push(text.slice(cursor));
    fallbackText = parts.join('');
  }
  return { commands, heredocs, grouped, complete, fallbackText, fallbackSnippets, condExprs, arithExprs, uncertainEscape, uncertainExpansions };
}

function splitAtSeparators(text: string, splitLines: boolean): ShellCommand[] {
  const parts = text.split(splitLines ? /(\|\||&&|\|&|[&|;\n])/ : /(\|\||&&|\|&|[&|;])/);
  const result: ShellCommand[] = [];
  let prevPipe: ShellCommand | undefined;
  for (let index = 0; index < parts.length; index += 2) {
    const raw = parts[index]!;
    const piped = parts[index - 1] === '|' || parts[index - 1] === '|&';
    const pipesNext = parts[index + 1] === '|' || parts[index + 1] === '|&';
    const pieces = raw.split(/\s+/).filter(Boolean);
    const command = shellCommand(pieces.filter((word) => word !== REDIRECT_MARK && word !== STDIN_REDIRECT_MARK), piped);
    const mark = pieces.findIndex((word, position) => (word === REDIRECT_MARK || word === STDIN_REDIRECT_MARK) && position > 0);
    if (mark > 0) command.firstRedirect = mark - (/^\d+$/.test(pieces[mark - 1]!) ? 1 : 0) - (pieces[0] === REDIRECT_MARK || pieces[0] === STDIN_REDIRECT_MARK ? 1 : 0);
    for (let i = 0; i < pieces.length; i += 1) {
      if (pieces[i] !== STDIN_REDIRECT_MARK) continue;
      const fdWord = i > 0 ? pieces[i - 1]! : '';
      const fd = /^\d+$/.test(fdWord) ? Number.parseInt(fdWord, 10) : 0;
      const target = pieces[i + 1];
      if (!target || target === '0' || target === '0-' || matchesFdPath(target, 0)) command.dupsStdin = true;
      else if (fd === 0) command.stdinRedirected = true;
    }
    if (command.words.length) {
      if (piped && prevPipe) prevPipe.pipesTo = command;
      result.push(command);
      prevPipe = pipesNext && (splitLines || !raw.includes('\n')) ? command : undefined;
    } else if (!piped) {
      prevPipe = undefined;
    }
  }
  return result;
}

function commandName(word: string): string {
  if (word === '[') return '[';
  const literal = word.slice(0, Math.max(word.search(EXPANSION), 0));
  const path = literal && !/[\\/]/.test(literal) ? literal : word;
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const expansion = name.search(EXPANSION);
  return (expansion < 0 ? name : name.slice(0, expansion)).toLowerCase().replace(/\.exe$/, '');
}

function skipOptions(words: readonly string[], start: number, optionWithValue?: RegExp): number {
  let index = start;
  while (index < words.length) {
    const word = words[index]!;
    if (word === '--') return index + 1;
    if (!word.startsWith('-')) break;
    index += optionWithValue?.test(word) ? 2 : 1;
  }
  return index;
}

function splitEnvString(input: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (word !== null) {
      words.push(word);
      word = null;
    }
  };
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (char === '\\' && index + 1 < input.length) {
      const next = input[index + 1]!;
      index += 1;
      if (quote === null && next === 'c') break;
      if (quote !== "'" && next === '_') {
        if (quote === null) push();
        else word = (word ?? '') + ' ';
      } else if (quote !== "'" && (next === 'n' || next === 't' || next === 'r' || next === 'f' || next === 'v')) {
        word = (word ?? '') + ANSI_ESCAPES[next]!;
      } else {
        word = (word ?? '') + next;
      }
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      else word = (word ?? '') + char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      word ??= '';
      continue;
    }
    if (char === '#' && word === null) break;
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      push();
      continue;
    }
    word = (word ?? '') + char;
  }
  push();
  return words;
}

function stripPrefixes(
  words: readonly string[],
  firstRedirect = Infinity,
): { words: string[]; viaXargs: boolean; start: number; redirectAt: number; tooDeep: boolean } {
  let current = words;
  let index = 0;
  let redirect = firstRedirect;
  let viaXargs = false;
  let envSplits = 0;
  while (index < current.length) {
    const word = current[index]!;
    if (LEADING_KEYWORD.test(word) || ASSIGNMENT.test(word)) {
      index += 1;
      continue;
    }
    const name = commandName(word);
    const prefix = PREFIX_COMMANDS.get(name);
    if (!prefix) break;
    if (name === 'xargs') viaXargs = true;
    const optionsStart = index + 1;
    if (name === 'env') {
      let optIndex = optionsStart;
      let splitRaw: string | undefined;
      while (optIndex < current.length) {
        const opt = current[optIndex]!;
        if (opt === '--') {
          optIndex += 1;
          break;
        }
        if (!opt.startsWith('-')) break;
        if (opt === '--split-string' || /^-[i0v]*S$/.test(opt)) {
          splitRaw = current[optIndex + 1];
          optIndex += 2;
          break;
        }
        if (opt.startsWith('--split-string=')) {
          splitRaw = opt.slice('--split-string='.length);
          optIndex += 1;
          break;
        }
        const attached = /^-[i0v]*S([\s\S]+)$/.exec(opt);
        if (attached) {
          splitRaw = attached[1]!;
          optIndex += 1;
          break;
        }
        optIndex += prefix.optionWithValue?.test(opt) ? 2 : 1;
      }
      if (splitRaw !== undefined) {
        envSplits += 1;
        if (envSplits > MAX_LAUNCHER_DEPTH) return { words: [], viaXargs, start: -1, redirectAt: 0, tooDeep: true };
        const splitArgs = splitEnvString(splitRaw);
        if (redirect < optIndex) redirect = 0;
        else if (redirect < Infinity) redirect = redirect - optIndex + 1 + splitArgs.length;
        current = ['env'].concat(splitArgs, current.slice(optIndex));
        index = 0;
        continue;
      }
      index = optIndex;
      continue;
    }
    index = skipOptions(current, optionsStart, prefix.optionWithValue);
    if (prefix.lookupOption && current.slice(optionsStart, index).some((option) => prefix.lookupOption!.test(option))) {
      return { words: [], viaXargs, start: -1, redirectAt: Infinity, tooDeep: false };
    }
    index += prefix.operands ?? 0;
  }
  const redirectAt = redirect < Infinity ? Math.max(0, redirect - index) : Infinity;
  return { words: current.slice(index), viaXargs, start: envSplits ? -1 : index, redirectAt, tooDeep: false };
}

function withoutPrefixes(words: readonly string[]): string[] {
  return stripPrefixes(words).words;
}

function optionMayExpand(word: string): boolean {
  return word.startsWith('-') && EXPANSION.test(word.startsWith('--') ? word.split('=', 1)[0]! : word);
}

function expandsToRecursiveOption(word: string): boolean {
  if (word.includes(UNKNOWN_OPTION)) return true;
  return EXPANSION.test(word) && /(?:[{,\0]|\$\{\w+:?[-=+])-[a-z]*r/i.test(word);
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

function expandedPrintedWords(word: string): string[] {
  if (!word.includes(PRINTED_OPEN)) return [];
  const words: string[] = [];
  let currentParts: string[] = [];
  let index = 0;
  while (index < word.length) {
    const start = word.indexOf(PRINTED_OPEN, index);
    if (start < 0) {
      currentParts.push(word.slice(index));
      break;
    }
    if (start > index) currentParts.push(word.slice(index, start));
    const close = word.indexOf(PRINTED_CLOSE, start + PRINTED_OPEN.length);
    if (close < 0) {
      currentParts.push(word.slice(start));
      break;
    }
    const inner = word.slice(start + PRINTED_OPEN.length, close);
    if (inner) {
      const items = inner.split('\0');
      currentParts.push(items[0]!);
      if (items.length > 1) {
        words.push(currentParts.join(''));
        for (let i = 1; i < items.length - 1; i += 1) words.push(items[i]!);
        currentParts = [items[items.length - 1]!];
      }
    }
    index = close + PRINTED_CLOSE.length;
  }
  if (currentParts.length) words.push(currentParts.join(''));
  return words;
}

function hasRiskyOption(args: readonly string[], matches: (word: string) => boolean): boolean {
  for (const word of args) {
    if (word === '--') return false;
    const expanded = expandedPrintedWords(word);
    if (expanded.length) {
      for (const part of expanded) {
        if (part === '--') return false;
        if (matches(part)) return true;
      }
      if (matches(word)) return true;
      continue;
    }
    if (matches(word)) return true;
  }
  return false;
}

function isHighRiskGit(args: readonly string[]): boolean {
  const index = skipOptions(args, 0, GIT_OPTION_WITH_VALUE);
  const subcommand = args[index]?.toLowerCase() ?? '';
  return /^push\b/.test(subcommand)
    || (/^reset\b/.test(subcommand) && hasRiskyOption(args.slice(index + 1), (word) => /^--hard\b/i.test(word) || optionMayExpand(word)));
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
  const { words: stripped, viaXargs, redirectAt, tooDeep } = stripPrefixes(words, firstRedirect);
  if (tooDeep || viaXargs || !stripped.length) return false;
  const head = stripped[0]!;
  if (EXPANSION.test(head) || !/^bash(?:-[\w.]+)?$/.test(commandName(head))) return false;
  let checksOnly = false;
  let index = 1;
  for (; index < stripped.length; index += 1) {
    const option = stripped[index]!;
    if (index >= redirectAt || /^[$`{*?[]/.test(option)) return false;
    if (option === '-' || option === '--' || !/^[-+]/.test(option)) break;
    if (BASH_LONG_OPTION.test(option)) continue;
    if (!BASH_SHORT_OPTIONS.test(option)) return false;
    const enables = option.startsWith('-');
    for (const letter of option.slice(1)) {
      if (letter === 'n') checksOnly = enables;
      if (letter !== 'o' && letter !== 'O') continue;
      index += 1;
      const value = stripped[index];
      if (value === undefined || index >= redirectAt || !/^[a-z_-]+$/.test(value)) return false;
      if (letter === 'o' && value === 'noexec') checksOnly = enables;
    }
  }
  return checksOnly && (index < stripped.length || redirectAt > stripped.length);
}

function countShellOptionOperands(word: string): number {
  if (!/^[-+][A-Za-z]+$/.test(word)) return 0;
  let count = 0;
  for (let pos = 1; pos < word.length; pos += 1) {
    const ch = word[pos]!;
    if (ch === 'o' || ch === 'O') count += 1;
  }
  return count;
}

function posixScriptIndex(args: readonly string[]): number {
  let commandMode = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === '-' || word === '--') return commandMode && index + 1 < args.length ? index + 1 : -1;
    if (/^[$`{*?[]/.test(word) && /^[-+]/.test(args[index + 1] ?? '')) continue;
    if (!/^[-+]/.test(word)) return commandMode ? index : -1;
    if (/^--(?:rcfile|init-file)$/.test(word)) {
      index += 1;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(word) && word.includes('c')) commandMode = true;
    index += countShellOptionOperands(word);
  }
  return -1;
}

const POSITIONAL_PARAMETER = /\$(?:\{?(?:[0-9@*]|argv\b|BASH_ARGV\b)|\{(?:!|\([A-OQ-Za-z0-9_]*P))|\\\$\{?\$|\beval\b|\b(?:for|select)[ \t]+[A-Za-z_]\w*(?:[ \t]*[;\n]|[ \t]+do\b)/;

function mayUseArguments(args: readonly string[], index: number): boolean {
  const script = args[index]!;
  if (POSITIONAL_PARAMETER.test(script) || /^[$`{*?[]/.test(script)) return true;
  for (let level = 0; level < MAX_LAUNCHER_DEPTH; level += 1) {
    if (args[index + 1] !== '-c' || !POSIX_SHELL.test(commandName(args[index]!))) return false;
    index += 2;
  }
  return true;
}

function fixedScriptEnd(command: ShellCommand, wordEnds: readonly number[]): number | undefined {
  if (wordEnds.length < 4) return undefined;
  const { words: [head, ...args], start } = stripPrefixes(command.words);
  if (start < 0 || !head || !POSIX_SHELL.test(commandName(head))) return undefined;
  const index = posixScriptIndex(args);
  if (index < 0 || index + 1 === args.length || mayUseArguments(args, index)) return undefined;
  const position = start + 1 + index;
  return position < command.firstRedirect ? wordEnds[position] : undefined;
}

function launchedScripts(name: string, args: readonly string[], flattened: boolean): string[] {
  if (WINDOWS_SHELL.test(name)) {
    const index = args.findIndex((word) => /^(?:-c(?:ommand)?|\/[ck])$/i.test(word));
    return index < 0 ? [] : [args.slice(index + 1).join(' ')];
  }
  if (!POSIX_SHELL.test(name)) return [];
  const index = posixScriptIndex(args);
  if (index < 0) return [];
  const script = args[index]!;
  if (flattened) return [args.slice(index).join(' ')];
  if (index + 1 === args.length || !mayUseArguments(args, index)) return [script];

  const values = args.slice(index + 1);
  const candidates = [script, args.slice(index).join(' '), values.join(' ')];
  if (POSITIONAL_PARAMETER.test(script)) {
    const rest = values.slice(1).join(' ');
    candidates.push(rest, values.join('\n'));
    candidates.push(script.replace(/\$(?:([0-9@*])|\{(\d+|[@*]|![^${}]*|\([A-OQ-Za-z0-9_]*P[A-Za-z0-9_]*\)[^${}]*)\})/, (token, bare, braced) => {
      const key = bare ?? braced;
      return key === '@' || key === '*' || key.startsWith('!') || key.startsWith('(') ? rest : values[Number(key)] ?? token;
    }));
  }
  return candidates;
}

function skipRunnerOptions(words: readonly string[], start: number, optionWithValue?: RegExp): number {
  let index = start;
  while (index < words.length) {
    const word = words[index]!;
    if (word === '--') return index + 1;
    if (!word.startsWith('-') || word === '-') break;
    index += optionWithValue?.test(word) ? 2 : 1;
  }
  return index;
}

function sshRemoteScripts(args: readonly string[]): string[] {
  const destination = skipRunnerOptions(args, 0, SSH_OPTION_WITH_VALUE);
  const remote = args.slice(destination + 1);
  return remote.length ? [remote.join(' ')] : [];
}

function remoteRunnerArgv(name: string, args: readonly string[]): string[] {
  if (name === 'docker' || name === 'podman') {
    const subcommandIndex = skipRunnerOptions(args, 0, CONTAINER_GLOBAL_OPTION_WITH_VALUE);
    const subcommand = args[subcommandIndex];
    if (subcommand !== 'exec' && subcommand !== 'run') return [];
    const target = skipRunnerOptions(
      args,
      subcommandIndex + 1,
      subcommand === 'exec' ? CONTAINER_EXEC_OPTION_WITH_VALUE : CONTAINER_RUN_OPTION_WITH_VALUE,
    );
    return args.slice(target + 1);
  }
  if (name === 'kubectl') {
    const subcommandIndex = skipRunnerOptions(args, 0, KUBECTL_OPTION_WITH_VALUE);
    if (args[subcommandIndex] !== 'exec') return [];
    const dashDash = args.indexOf('--', subcommandIndex + 1);
    if (dashDash >= 0) return args.slice(dashDash + 1);
    const pod = skipRunnerOptions(args, subcommandIndex + 1, KUBECTL_OPTION_WITH_VALUE);
    return args.slice(pod + 1);
  }
  return [];
}

function trapHandler(args: readonly string[]): string | null {
  let index = 0;
  while (index < args.length) {
    const word = args[index]!;
    if (word === '--') {
      index += 1;
      break;
    }
    if (!/^-[lp]+$/.test(word)) break;
    return null;
  }
  if (index + 1 >= args.length) return null;
  const action = args[index]!;
  if (!action || action === '-' || /^\d+$/.test(action)) return null;
  return action;
}

function mapfileCallbacks(args: readonly string[]): { callbacks: string[]; uncertain: boolean } {
  const callbacks: string[] = [];
  let uncertain = false;
  let index = 0;
  while (index < args.length) {
    const word = args[index]!;
    if (word === '--') break;
    if (EXPANSION.test(word) && (word.startsWith('-') || index + 1 < args.length)) {
      uncertain = true;
      index += 1;
      continue;
    }
    if (!word.startsWith('-') || word === '-') break;
    let needsValue: 'other' | 'callback' | null = null;
    for (let pos = 1; pos < word.length; pos += 1) {
      const flag = word[pos]!;
      if (flag === 'C') {
        const inline = word.slice(pos + 1);
        if (inline) callbacks.push(inline);
        else needsValue = 'callback';
        break;
      }
      if ('dnOsuc'.includes(flag)) {
        if (pos === word.length - 1) needsValue = 'other';
        break;
      }
    }
    if (needsValue === 'callback') {
      const value = args[index + 1];
      if (value !== undefined) callbacks.push(value);
      index += 2;
      continue;
    }
    index += needsValue === 'other' ? 2 : 1;
  }
  return { callbacks, uncertain };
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
      return hasRiskyOption(args, deletesRecursively);
    case 'chmod':
    case 'chown':
      return hasRiskyOption(args, changesRecursively);
    case 'dd':
      return args.some((word) => /^[io]f=/i.test(word));
    case 'git':
      return isHighRiskGit(args);
    case 'find':
      return hasHighRiskCommand(commandsRunByFind(args, redirected), { ...context, depth: context.depth + 1, outputShown: false });
    case 'eval':
      return isHighRiskScript((args[0] === '--' ? args.slice(1) : args).join(' '), { depth: context.depth + 1, outputShown: false });
    case 'trap': {
      const action = trapHandler(args);
      return action !== null && isHighRiskScript(action, { depth: context.depth + 1, outputShown: false });
    }
    case 'mapfile':
    case 'readarray': {
      const { callbacks } = mapfileCallbacks(args);
      return callbacks.some((callback) => callback.length > 0 && isHighRiskScript(callback, { depth: context.depth + 1, outputShown: false }));
    }
    case 'ssh':
      return sshRemoteScripts(args).some((script) => isHighRiskScript(script, { depth: context.depth + 1, outputShown: false }));
    case 'docker':
    case 'podman':
    case 'kubectl': {
      const remote = remoteRunnerArgv(name, args);
      return remote.length > 0 && hasHighRiskCommand([shellCommand(remote)], { ...context, depth: context.depth + 1, outputShown: false });
    }
  }
  if (name.startsWith('mkfs.')) return true;
  return launchedScripts(name, args, !!context.flattened).some((script) => isHighRiskScript(script, { ...context, depth: context.depth + 1 }));
}

function isFetchInfoProbe(name: string, args: readonly string[]): boolean {
  if (args.some((word) => EXPANSION.test(word))) return false;
  const noValue = name === 'curl' ? CURL_NO_VALUE_OPTION : WGET_NO_VALUE_OPTION;
  const shortProbe = name === 'curl' ? CURL_SHORT_PROBE : WGET_SHORT_PROBE;
  for (const word of args) {
    if (word === '--version' || word === '--help' || (name === 'curl' && word === '--manual')) return true;
    if (shortProbe.test(word)) return true;
    if (noValue.test(word) || (word.startsWith('--') && word.includes('='))) continue;
    return false;
  }
  return false;
}

function isFetchCommand(name: string, args: readonly string[]): boolean {
  return (name === 'curl' || name === 'wget') && !isFetchInfoProbe(name, args);
}

function savesFetchOutput(name: string, args: readonly string[], mayStoreOutput: boolean): boolean {
  if (mayStoreOutput) return true;
  if (name === 'curl') {
    for (const word of args) {
      if (word === '--') break;
      if (word === '--output' || word === '--remote-name' || word === '--remote-name-all' || word.startsWith('--output=')) return true;
      if (/^-[A-Za-z]*[oO]/.test(word)) return true;
    }
    return false;
  }
  if (name === 'wget') {
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index]!;
      if (word === '--') break;
      if (word === '--spider' || word === '--output-document=-' || /^-[A-Za-z]*O-$/.test(word)) return false;
      if (word === '-O' || word === '--output-document' || /^-[dqv]+O$/.test(word)) {
        if (args[index + 1] === '-') return false;
        index += 1;
        continue;
      }
      if (WGET_OPTION_WITH_VALUE.test(word)) index += 1;
    }
    return true;
  }
  return false;
}

function overridesStdin(command: ShellCommand): boolean {
  return Boolean(command.stdinRedirected && !command.dupsStdin);
}

function forwardedOutputProcs(command: ShellCommand): readonly ShellCommand[] {
  const procs = command.outputProcs;
  const argProcs = command.outputProcArgs;
  if (!argProcs?.length) return procs ?? [];
  const [head, ...args] = withoutPrefixes(command.words);
  const name = head ? commandName(head) : '';
  const forwardsArgs = name === 'tee'
    || ((name === 'curl' || name === 'wget') && !isFetchInfoProbe(name, args) && savesFetchOutput(name, args, false));
  if (!forwardsArgs) return procs ?? [];
  return procs?.length ? procs.concat(argProcs) : argProcs;
}

function parseArithBuiltin(
  name: string,
  args: readonly string[],
): {
  arithOperands: string[];
  subscriptOperands: string[];
  varNameOperands: string[];
  testOperands: string[];
  printfVarTarget?: { varName: string; formatIndex: number };
  varAssignments: [string, string][];
  addIntVars: string[];
  removeIntVars: string[];
  addNamerefs: [string, string | null][];
  removeNamerefs: string[];
} {
  const arithOperands: string[] = [];
  const subscriptOperands: string[] = [];
  const varNameOperands: string[] = [];
  const testOperands: string[] = [];
  const varAssignments: [string, string][] = [];
  let printfVarTarget: { varName: string; formatIndex: number } | undefined;
  const addIntVars: string[] = [];
  const removeIntVars: string[] = [];
  const addNamerefs: [string, string | null][] = [];
  const removeNamerefs: string[] = [];
  const result = () => ({
    arithOperands,
    subscriptOperands,
    varNameOperands,
    testOperands,
    printfVarTarget,
    varAssignments,
    addIntVars,
    removeIntVars,
    addNamerefs,
    removeNamerefs,
  });
  const addVarName = (word: string) => {
    const subMatch = SUBSCRIPT_VAR.exec(word);
    if (subMatch) subscriptOperands.push(subMatch[2]!);
    else varNameOperands.push(word);
  };
  if (name === 'let') {
    const start = args[0] === '--' ? 1 : 0;
    for (let i = start; i < args.length; i += 1) arithOperands.push(args[i]!);
    return result();
  }
  if (ARITH_ASSIGN_BUILTIN.test(name)) {
    let isInt = false;
    let removesInt = false;
    let isNameref = false;
    let removesNameref = false;
    let printsOrFunc = false;
    let index = 0;
    for (; index < args.length; index += 1) {
      const word = args[index]!;
      if (word === '--') {
        index += 1;
        break;
      }
      if (!/^[-+][A-Za-z]+$/.test(word)) break;
      if (word.startsWith('-')) {
        if (word.includes('i')) {
          isInt = true;
          removesInt = false;
        }
        if (word.includes('n')) {
          isNameref = true;
          removesNameref = false;
        }
        if (/[pfF]/.test(word)) printsOrFunc = true;
      } else {
        if (word.includes('i')) {
          isInt = false;
          removesInt = true;
        }
        if (word.includes('n')) {
          isNameref = false;
          removesNameref = true;
        }
      }
    }
    if (printsOrFunc) return result();
    for (; index < args.length; index += 1) {
      const arg = args[index]!;
      const varMatch = /^([A-Za-z_]\w*)(?:\[|\+?=|$)/.exec(arg);
      if (varMatch) {
        if (isInt) addIntVars.push(varMatch[1]!);
        else if (removesInt) removeIntVars.push(varMatch[1]!);
        if (removesNameref) removeNamerefs.push(varMatch[1]!);
      }
      const assign = VAR_ASSIGN.exec(arg);
      if (assign) {
        varAssignments.push([assign[1]!, assign[2]!]);
        if (isNameref) addNamerefs.push([assign[1]!, assign[2]!]);
      } else if (isNameref && /^[A-Za-z_]\w*$/.test(arg)) {
        addNamerefs.push([arg, null]);
      }
      const subAssign = SUBSCRIPT_ASSIGN.exec(arg);
      if (subAssign) {
        subscriptOperands.push(subAssign[2]!);
        varAssignments.push([subAssign[1]!, subAssign[3]!]);
      } else {
        const subVar = SUBSCRIPT_VAR.exec(arg);
        if (subVar) subscriptOperands.push(subVar[2]!);
      }
      if (isInt) {
        const eq = arg.indexOf('=');
        if (eq >= 0) arithOperands.push(arg.slice(eq + 1));
      }
    }
    return result();
  }
  if (name === 'readonly' || name === 'export') {
    const start = skipOptions(args, 0);
    for (let i = start; i < args.length; i += 1) {
      const arg = args[i]!;
      const assign = VAR_ASSIGN.exec(arg);
      if (assign) varAssignments.push([assign[1]!, assign[2]!]);
      const subAssign = SUBSCRIPT_ASSIGN.exec(arg);
      if (subAssign) {
        subscriptOperands.push(subAssign[2]!);
        varAssignments.push([subAssign[1]!, subAssign[3]!]);
      } else {
        const subVar = SUBSCRIPT_VAR.exec(arg);
        if (subVar) subscriptOperands.push(subVar[2]!);
      }
    }
    return result();
  }
  if (name === 'printf') {
    let index = 0;
    let lastTarget: string | undefined;
    while (index < args.length) {
      const word = args[index]!;
      if (word === '--') {
        index += 1;
        break;
      }
      if (word === '-v') {
        const target = args[index + 1];
        if (target !== undefined) {
          addVarName(target);
          lastTarget = target;
        }
        index += 2;
        continue;
      }
      if (word.startsWith('-v') && word.length > 2) {
        const target = word.slice(2);
        addVarName(target);
        lastTarget = target;
        index += 1;
        continue;
      }
      break;
    }
    if (lastTarget !== undefined && index < args.length) {
      const subMatch = SUBSCRIPT_VAR.exec(lastTarget);
      printfVarTarget = { varName: subMatch ? subMatch[1]! : lastTarget, formatIndex: index };
    }
    return result();
  }
  if (name === 'read') {
    let index = 0;
    while (index < args.length) {
      const word = args[index]!;
      if (word === '--') {
        index += 1;
        break;
      }
      if (!word.startsWith('-') || word === '-') break;
      let needsValue = false;
      for (let pos = 1; pos < word.length; pos += 1) {
        if ('adDinNptu'.includes(word[pos]!)) {
          needsValue = pos === word.length - 1;
          break;
        }
      }
      index += needsValue ? 2 : 1;
    }
    for (; index < args.length; index += 1) addVarName(args[index]!);
    return result();
  }
  if (name === 'unset') {
    let isFunc = false;
    let isNameref = false;
    let index = 0;
    while (index < args.length) {
      const word = args[index]!;
      if (word === '--') {
        index += 1;
        break;
      }
      if (!/^-[fvn]+$/.test(word)) break;
      if (word.includes('f')) isFunc = true;
      else if (word.includes('v')) isFunc = false;
      if (word.includes('n')) isNameref = true;
      index += 1;
    }
    if (!isFunc) {
      for (; index < args.length; index += 1) {
        const arg = args[index]!;
        if (isNameref) removeNamerefs.push(arg);
        else addVarName(arg);
      }
    }
    return result();
  }
  if (name === 'getopts') {
    const start = args[0] === '--' ? 1 : 0;
    const varName = args[start + 1];
    if (varName !== undefined) addVarName(varName);
    return result();
  }
  if (name === 'wait') {
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index]!;
      if (word === '--') break;
      if (word === '-p') {
        const target = args[index + 1];
        if (target !== undefined) addVarName(target);
        index += 1;
      } else if (word.startsWith('-p') && word.length > 2) {
        addVarName(word.slice(2));
      } else if (!word.startsWith('-')) {
        break;
      }
    }
    return result();
  }
  if (name === 'test' || name === '[') {
    const limit = name === '[' && args[args.length - 1] === ']' ? args.length - 1 : args.length;
    for (let index = 0; index < limit; index += 1) {
      const word = args[index]!;
      if ((word === '-v' || word === '-R') && index + 1 < limit) {
        testOperands.push(args[index + 1]!);
        index += 1;
      } else if (COND_ARITH_OP.test(word)) {
        if (index > 0) testOperands.push(args[index - 1]!);
        if (index + 1 < limit) testOperands.push(args[index + 1]!);
      }
    }
  }
  return result();
}

const MAX_ARITH_VAR_STEPS = 512;
const MAX_ARITH_VAR_HOPS = 32;
const MAX_NAMEREF_STEPS = 4_096;
const OVERFLOW_VAR = '\0overflow';

function recordVarValue(varValues: Map<string, Set<string>>, name: string, value: string): void {
  if (!value || !/[A-Za-z_$`]/.test(value)) return;
  let set = varValues.get(name);
  if (!set) {
    set = new Set();
    varValues.set(name, set);
  }
  if (set.has(value) || set.has(OVERFLOW_VAR)) return;
  if (set.size < 16) set.add(value);
  else set.add(OVERFLOW_VAR);
}

function isHighRiskArithExpr(
  expr: string,
  varValues: ReadonlyMap<string, Set<string>>,
  depth: number,
  budget: { steps: number },
  safeVars: Set<string>,
  seen = new Set<string>(),
  hops = 0,
): boolean {
  if ((expr.includes('$(') || expr.includes('`')) && isHighRiskScript(expr, { depth: depth + 1, outputShown: false }, true)) {
    return true;
  }
  if (!varValues.size) return false;
  for (const match of expr.matchAll(/[A-Za-z_]\w*/g)) {
    const ident = match[0]!;
    if (safeVars.has(ident) || seen.has(ident)) continue;
    const values = varValues.get(ident);
    if (!values) continue;
    if (values.has(OVERFLOW_VAR) || hops >= MAX_ARITH_VAR_HOPS) return true;
    budget.steps += 1;
    if (budget.steps > MAX_ARITH_VAR_STEPS) return true;
    seen.add(ident);
    for (const value of values) {
      if (isHighRiskArithExpr(value, varValues, depth, budget, safeVars, seen, hops + 1)) {
        seen.delete(ident);
        return true;
      }
    }
    seen.delete(ident);
    if (hops === 0) safeVars.add(ident);
  }
  return false;
}

function hasHighRiskCommand(
  commands: readonly ShellCommand[],
  context: ScanContext,
  extraArithExprs: readonly string[] = [],
): boolean {
  if (context.depth > MAX_LAUNCHER_DEPTH) return true;
  const pipedFetch = new Set<ShellCommand>();
  const argFetch = new Set<ShellCommand>();
  const intVars = new Set<string>();
  const varValues = new Map<string, Set<string>>();
  const namerefs = new Map<string, Set<string>>();
  const unboundNamerefs = new Set<string>();
  const safeNamerefs = new Set<string>();
  let namerefSteps = 0;
  const setNameref = (variable: string, target: string) => {
    const prevSize = namerefs.get(variable)?.size ?? 0;
    recordVarValue(namerefs, variable, target);
    if ((namerefs.get(variable)?.size ?? 0) !== prevSize) safeNamerefs.clear();
  };
  const deleteNameref = (variable: string) => {
    if (namerefs.delete(variable)) safeNamerefs.clear();
    unboundNamerefs.delete(variable);
  };
  const deferredArithExprs: string[] = extraArithExprs.length ? [...extraArithExprs] : [];
  const dereferenceNameref = (startName: string): boolean => {
    if (safeNamerefs.has(startName) || !namerefs.has(startName)) return false;
    const visited = new Set<string>([startName]);
    const queue: [string, number][] = [[startName, 0]];
    for (let q = 0; q < queue.length; q += 1) {
      const [current, hop] = queue[q]!;
      const targets = namerefs.get(current);
      if (!targets) continue;
      if (targets.has(OVERFLOW_VAR) || hop >= MAX_ARITH_VAR_HOPS) return true;
      for (const target of targets) {
        namerefSteps += 1;
        if (namerefSteps > MAX_NAMEREF_STEPS) return true;
        const subMatch = SUBSCRIPT_VAR.exec(target);
        if (subMatch) {
          const sub = subMatch[2]!;
          if ((sub.includes('$(') || sub.includes('`')) && isHighRiskScript(sub, { depth: context.depth + 1, outputShown: false }, true)) {
            return true;
          }
          if (/[A-Za-z_]/.test(sub)) deferredArithExprs.push(sub);
        } else if (namerefs.has(target) && !visited.has(target)) {
          visited.add(target);
          queue.push([target, hop + 1]);
        }
      }
    }
    safeNamerefs.add(startName);
    return false;
  };
  const writeThroughNameref = (varName: string, value: string): boolean => {
    if (unboundNamerefs.has(varName)) {
      unboundNamerefs.delete(varName);
      setNameref(varName, value);
      return false;
    }
    return dereferenceNameref(varName);
  };
  let savedFetch = false;
  for (const command of commands) {
    const viaPipe = pipedFetch.has(command) && !overridesStdin(command);
    const viaArg = argFetch.has(command);
    const receivedFetch = viaPipe || viaArg;
    const { words: stripped, start, tooDeep } = stripPrefixes(command.words);
    if (tooDeep) return true;
    const prefixEnd = start >= 0 ? start : command.words.length;
    for (let i = 0; i < prefixEnd; i += 1) {
      const word = command.words[i]!;
      const assign = VAR_ASSIGN.exec(word);
      if (assign) {
        recordVarValue(varValues, assign[1]!, assign[2]!);
        if (writeThroughNameref(assign[1]!, assign[2]!)) return true;
        if (intVars.has(assign[1]!)) {
          if ((assign[2]!.includes('$(') || assign[2]!.includes('`')) && isHighRiskScript(assign[2]!, { depth: context.depth + 1, outputShown: false }, true)) {
            return true;
          }
          if (/[A-Za-z_]/.test(assign[2]!)) deferredArithExprs.push(assign[2]!);
        }
      }
      const sub = SUBSCRIPT_ASSIGN.exec(word);
      if (sub) {
        recordVarValue(varValues, sub[1]!, sub[3]!);
        if (dereferenceNameref(sub[1]!)) return true;
        if ((sub[2]!.includes('$(') || sub[2]!.includes('`')) && isHighRiskScript(sub[2]!, { depth: context.depth + 1, outputShown: false }, true)) {
          return true;
        }
        if (/[A-Za-z_]/.test(sub[2]!)) deferredArithExprs.push(sub[2]!);
        if (intVars.has(sub[1]!)) {
          if ((sub[3]!.includes('$(') || sub[3]!.includes('`')) && isHighRiskScript(sub[3]!, { depth: context.depth + 1, outputShown: false }, true)) {
            return true;
          }
          if (/[A-Za-z_]/.test(sub[3]!)) deferredArithExprs.push(sub[3]!);
        }
      }
    }
    if (namerefs.size) {
      for (const word of command.words) {
        if (!word.includes('$')) continue;
        for (const match of word.matchAll(/\$(?:\{([A-Za-z_]\w*)|([A-Za-z_]\w*))/g)) {
          const ident = match[1] ?? match[2];
          if (ident && dereferenceNameref(ident)) return true;
        }
      }
    }
    const [head, ...args] = stripped;
    const outputProcs = forwardedOutputProcs(command);
    if (!head) {
      if (receivedFetch) {
        if (command.pipesTo) pipedFetch.add(command.pipesTo);
        for (const proc of outputProcs) pipedFetch.add(proc);
        if (command.feeds) argFetch.add(command.feeds);
      }
      continue;
    }
    const headSub = SUBSCRIPT_ASSIGN.exec(head);
    if (headSub) {
      recordVarValue(varValues, headSub[1]!, headSub[3]!);
      if (dereferenceNameref(headSub[1]!)) return true;
      if ((headSub[2]!.includes('$(') || headSub[2]!.includes('`')) && isHighRiskScript(headSub[2]!, { depth: context.depth + 1, outputShown: false }, true)) {
        return true;
      }
      if (/[A-Za-z_]/.test(headSub[2]!)) deferredArithExprs.push(headSub[2]!);
      if (intVars.has(headSub[1]!)) {
        if ((headSub[3]!.includes('$(') || headSub[3]!.includes('`')) && isHighRiskScript(headSub[3]!, { depth: context.depth + 1, outputShown: false }, true)) {
          return true;
        }
        if (/[A-Za-z_]/.test(headSub[3]!)) deferredArithExprs.push(headSub[3]!);
      }
    }
    const name = commandName(head);
    const arith = parseArithBuiltin(name, args);
    for (const variable of arith.removeNamerefs) deleteNameref(variable);
    for (const [variable, target] of arith.addNamerefs) {
      if (target !== null) {
        setNameref(variable, target);
        unboundNamerefs.delete(variable);
      } else if (!namerefs.has(variable)) {
        unboundNamerefs.add(variable);
      }
    }
    for (const [varName, value] of arith.varAssignments) {
      recordVarValue(varValues, varName, value);
      if (!arith.addNamerefs.length && writeThroughNameref(varName, value)) return true;
    }
    for (const variable of arith.varNameOperands) {
      if (dereferenceNameref(variable)) return true;
    }
    for (const variable of arith.addIntVars) intVars.add(variable);
    for (const variable of arith.removeIntVars) intVars.delete(variable);
    for (const operand of arith.arithOperands) {
      if ((operand.includes('$(') || operand.includes('`')) && isHighRiskScript(operand, { depth: context.depth + 1, outputShown: false }, true)) {
        return true;
      }
      if (/[A-Za-z_]/.test(operand)) deferredArithExprs.push(operand);
    }
    for (const sub of arith.subscriptOperands) {
      if ((sub.includes('$(') || sub.includes('`')) && isHighRiskScript(sub, { depth: context.depth + 1, outputShown: false }, true)) {
        return true;
      }
      if (/[A-Za-z_]/.test(sub)) deferredArithExprs.push(sub);
    }
    for (const operand of arith.testOperands) {
      if ((operand.includes('$(') || operand.includes('`')) && isHighRiskScript(operand, { depth: context.depth + 1, outputShown: false }, true)) {
        return true;
      }
      if (/[A-Za-z_]/.test(operand)) deferredArithExprs.push(operand);
    }
    if (arith.printfVarTarget) {
      const format = args[arith.printfVarTarget.formatIndex]!;
      const values = args.slice(arith.printfVarTarget.formatIndex + 1);
      const { rendered, stripped: strippedFmt, uncertain } = formatPrintf(format, values);
      const candidates = uncertain ? [rendered, strippedFmt, values.join(' '), values.join('\n')] : [rendered];
      const wasUnbound = unboundNamerefs.has(arith.printfVarTarget.varName);
      if (wasUnbound) unboundNamerefs.delete(arith.printfVarTarget.varName);
      for (const candidate of candidates) {
        recordVarValue(varValues, arith.printfVarTarget.varName, candidate);
        if (wasUnbound) setNameref(arith.printfVarTarget.varName, candidate);
        if (intVars.has(arith.printfVarTarget.varName)) {
          if ((candidate.includes('$(') || candidate.includes('`')) && isHighRiskScript(candidate, { depth: context.depth + 1, outputShown: false }, true)) {
            return true;
          }
          if (/[A-Za-z_]/.test(candidate)) deferredArithExprs.push(candidate);
        }
      }
      if (!wasUnbound && dereferenceNameref(arith.printfVarTarget.varName)) return true;
    }
    const fetchedHere = isFetchCommand(name, args);
    if (fetchedHere && savesFetchOutput(name, args, command.mayStoreOutput)) savedFetch = true;
    const passesFetch = (viaPipe && !discardsStdin(command)) || viaArg || fetchedHere
      || (savedFetch && (command.pipesTo !== undefined || outputProcs.length > 0) && name !== 'echo' && name !== 'printf');
    if (passesFetch) {
      if (command.pipesTo) pipedFetch.add(command.pipesTo);
      for (const proc of outputProcs) pipedFetch.add(proc);
      if (command.feeds) argFetch.add(command.feeds);
    }
    if (onlyChecksSyntax(command)) continue;
    if ((viaPipe && (runsStdinAsCode(command) || runsRemoteShell(command))) || (viaArg && consumesArgAsCode(command))) return true;
    const outputShown = context.outputShown && !command.pipesTo && !outputProcs.length && !command.feeds && !command.mayStoreOutput;
    if (isHighRiskInvocation(name, args, command.firstRedirect < Infinity, { ...context, outputShown })) return true;
  }
  if (varValues.size && deferredArithExprs.length) {
    const budget = { steps: 0 };
    const safeVars = new Set<string>();
    const checkedExprs = new Set<string>();
    for (const expr of deferredArithExprs) {
      if (checkedExprs.has(expr)) continue;
      checkedExprs.add(expr);
      if (isHighRiskArithExpr(expr, varValues, context.depth, budget, safeVars)) return true;
    }
  }
  return false;
}

function isHighRiskIgnoringQuotes(text: string, splitLines: boolean, depth: number): boolean {
  const normalized = text
    .replace(/'\$\([^';&|\n]*\)'/g, '_')
    .replace(/\$'((?:[^'\\]|\\[^])*)'/g, (raw, quoted: string) => decodeAnsiQuote(quoted) === '--' ? '--' : raw)
    .replace(/\b([A-Za-z_]\w*\+?)=\([^()$`;&|\n]*\)/g, '$1=()');
  const spaced = normalized
    .replace(/\$?\(\(|\)\)|[()]|\\(?!\w)/g, (token) => token.length > 1 ? ` ${token} ` : ' ')
    .replace(/([<>]+&?|`)/g, (op) => op.startsWith('<') ? ` ${STDIN_REDIRECT_MARK} ` : ` ${REDIRECT_MARK} `);
  return [' ', ''].some((quote) => hasHighRiskCommand(splitAtSeparators(spaced.replace(/["']/g, quote), splitLines), { depth, outputShown: false, flattened: true }));
}

function runsShell({ words }: ShellCommand): boolean {
  const [head] = withoutPrefixes(words);
  if (head === undefined) return false;
  const name = commandName(head);
  return POSIX_SHELL.test(name) || name === 'source' || name === '.' || name === 'eval';
}

function consumesArgAsCode(command: ShellCommand): boolean {
  const [head, ...args] = withoutPrefixes(command.words);
  if (head === undefined) return false;
  const name = commandName(head);
  if (name === 'eval' || name === 'source' || name === '.') return true;
  if (!POSIX_SHELL.test(name) || onlyChecksSyntax(command)) return false;
  const index = posixScriptIndex(args);
  return index < 0 || EXPANSION.test(args[index]!) || (index + 1 < args.length && mayUseArguments(args, index));
}

function matchesFdPath(word: string, fd: number | null): boolean {
  if (EXPANSION.test(word)) return true;
  if (fd === null) return word === '-' || word === '/dev/stdin' || FD_PATH.test(word);
  if (fd === 0 && (word === '-' || word === '/dev/stdin')) return true;
  const match = FD_PATH.exec(word);
  return match !== null && Number.parseInt(match[1]!, 10) === fd;
}

function runsStdinAsCode(command: ShellCommand): boolean {
  const { rule } = classifyFdReader(command);
  if (rule.kind === 'none') return false;
  if (rule.kind === 'all') return true;
  const resolved = resolveAliasedFds(command, rule.fds);
  return resolved.has(null) || resolved.has(0);
}

function ignoresStdin(command: ShellCommand): boolean {
  return runsShell(command) && !command.mayStoreOutput && !runsStdinAsCode(command);
}

function parsePrintfFlags(flagWidth: string): {
  leftAlign: boolean;
  zeroPad: boolean;
  plusSign: boolean;
  spaceSign: boolean;
  altForm: boolean;
  width: number;
} {
  let leftAlign = false;
  let zeroPad = false;
  let plusSign = false;
  let spaceSign = false;
  let altForm = false;
  let index = 0;
  while (index < flagWidth.length) {
    const char = flagWidth[index]!;
    if (char === '-') leftAlign = true;
    else if (char === '0') zeroPad = true;
    else if (char === '+') plusSign = true;
    else if (char === ' ') spaceSign = true;
    else if (char === '#') altForm = true;
    else if (char !== "'") break;
    index += 1;
  }
  const widthText = flagWidth.slice(index);
  const width = /^\d+$/.test(widthText) ? Number(widthText) : 0;
  return { leftAlign, zeroPad, plusSign, spaceSign, altForm, width };
}

function decodeBackslashEscapes(text: string, mode: 'echo' | 'printf-b' | 'printf-format'): { text: string; stopped: boolean } {
  if (!text.includes('\\')) return { text, stopped: false };
  const parts: string[] = [];
  let cursor = 0;
  let stopped = false;
  while (cursor < text.length) {
    const slash = text.indexOf('\\', cursor);
    if (slash < 0 || slash + 1 >= text.length) {
      parts.push(text.slice(cursor));
      break;
    }
    if (slash > cursor) parts.push(text.slice(cursor, slash));
    const next = text[slash + 1]!;
    if (next === 'c' && mode !== 'printf-format') {
      stopped = true;
      break;
    }
    if (mode === 'printf-format' && (next === '"' || next === "'")) {
      parts.push(next);
      cursor = slash + 2;
      continue;
    }
    const simple = ECHO_ESCAPES[next];
    if (simple !== undefined) {
      parts.push(simple);
      cursor = slash + 2;
      continue;
    }
    if (mode === 'printf-format' && next >= '0' && next <= '7') {
      let end = slash + 2;
      while (end < text.length && end < slash + 4 && text[end]! >= '0' && text[end]! <= '7') end += 1;
      const value = Number.parseInt(text.slice(slash + 1, end), 8) & 255;
      if (value > 0) parts.push(String.fromCodePoint(value));
      cursor = end;
      continue;
    }
    if (mode !== 'printf-format' && next === '0') {
      let end = slash + 2;
      while (end < text.length && end < slash + 5 && text[end]! >= '0' && text[end]! <= '7') end += 1;
      const value = end > slash + 2 ? Number.parseInt(text.slice(slash + 2, end), 8) & 255 : 0;
      if (value > 0) parts.push(String.fromCodePoint(value));
      cursor = end;
      continue;
    }
    if (mode === 'printf-b' && next >= '1' && next <= '7') {
      let end = slash + 2;
      while (end < text.length && end < slash + 4 && text[end]! >= '0' && text[end]! <= '7') end += 1;
      const value = Number.parseInt(text.slice(slash + 1, end), 8) & 255;
      if (value > 0) parts.push(String.fromCodePoint(value));
      cursor = end;
      continue;
    }
    if (next === 'x' || next === 'u' || next === 'U') {
      const limit = next === 'x' ? 2 : next === 'u' ? 4 : 8;
      let end = slash + 2;
      while (end < text.length && end < slash + 2 + limit && /[\da-fA-F]/.test(text[end]!)) end += 1;
      if (end > slash + 2) {
        const value = Number.parseInt(text.slice(slash + 2, end), 16);
        if (value > 0 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff)) parts.push(String.fromCodePoint(value));
        else if (value !== 0) parts.push(text.slice(slash, end));
        cursor = end;
        continue;
      }
    }
    parts.push('\\', next);
    cursor = slash + 2;
  }
  return { text: parts.join(''), stopped };
}

function convertPrintfInt(raw: string, conv: string, altForm: boolean): string {
  const trimmed = raw.trimStart();
  let value = 0n;
  if (trimmed) {
    if ((trimmed[0] === "'" || trimmed[0] === '"') && trimmed.length >= 2) {
      value = BigInt(trimmed.codePointAt(1)!);
    } else {
      const match = /^([+-]?)(0[xX][\da-fA-F]+|0[0-7]*|[1-9]\d*)$/.exec(trimmed);
      if (match) {
        const sign = match[1] === '-' ? -1n : 1n;
        const digits = match[2]!;
        let parsed = 0n;
        if (digits.startsWith('0x') || digits.startsWith('0X')) {
          const significant = digits.slice(2).replace(/^0+/, '');
          parsed = !significant ? 0n : significant.length <= 16 ? BigInt(`0x${significant}`) : 1n;
        } else if (digits.length > 1 && digits.startsWith('0')) {
          const significant = digits.slice(1).replace(/^0+/, '');
          parsed = !significant ? 0n : significant.length <= 22 ? BigInt(`0o${significant}`) : 1n;
        } else {
          parsed = digits.length <= 20 ? BigInt(digits) : 1n;
        }
        value = sign * parsed;
      }
    }
  }
  if (conv === 'd' || conv === 'i') return value.toString(10);
  const unsigned = value < 0n ? BigInt.asUintN(64, value) : value;
  if (conv === 'u') return unsigned.toString(10);
  if (conv === 'o') {
    const text = unsigned.toString(8);
    return altForm && unsigned !== 0n ? `0${text}` : text;
  }
  const hex = unsigned.toString(16);
  const formatted = conv === 'X' ? hex.toUpperCase() : hex;
  return altForm && unsigned !== 0n ? `${conv === 'X' ? '0X' : '0x'}${formatted}` : formatted;
}

function parsePrintfFloat(raw: string): number {
  const trimmed = raw.trimStart();
  if (!trimmed) return 0;
  if ((trimmed[0] === "'" || trimmed[0] === '"') && trimmed.length >= 2) return trimmed.codePointAt(1)!;
  if (/^[+-]?inf(?:inity)?$/i.test(trimmed)) return trimmed.startsWith('-') ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(trimmed)) return Number.NaN;
  const hexFloat = /^([+-]?)0[xX]([\da-fA-F]+)(?:\.([\da-fA-F]*))?(?:[pP]([+-]?\d+))?$/.exec(trimmed);
  if (hexFloat) {
    const sign = hexFloat[1] === '-' ? -1 : 1;
    const intHex = hexFloat[2]!.replace(/^0+/, '');
    const fracHex = (hexFloat[3] ?? '').replace(/0+$/, '');
    if (!intHex && !fracHex) return sign < 0 ? -0 : 0;
    const intPart = intHex ? Number.parseInt(intHex.slice(0, 13), 16) * (16 ** Math.max(0, intHex.length - 13)) : 0;
    const fracPart = fracHex ? Number.parseInt(fracHex.slice(0, 13), 16) / (16 ** Math.min(fracHex.length, 13)) : 0;
    const exp = hexFloat[4] ? Number(hexFloat[4]) : 0;
    return sign * (intPart + fracPart) * (2 ** exp);
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : 0;
}

function formatPrintfFloat(
  raw: string,
  conv: string,
  precision: number | null,
  altForm: boolean,
): { text: string; extraLength: number; uncertain: boolean } {
  const num = parsePrintfFloat(raw);
  const lower = conv.toLowerCase();
  const upper = conv !== lower;
  if (!Number.isFinite(num)) {
    const label = Number.isNaN(num) ? 'nan' : `${num < 0 ? '-' : ''}inf`;
    return { text: upper ? label.toUpperCase() : label, extraLength: 0, uncertain: false };
  }
  const rawPrec = precision ?? 6;
  const prec = Math.min(rawPrec, 20);
  const negZero = Object.is(num, -0);
  let text: string;
  let extraLength = 0;
  let uncertain = false;
  if (lower === 'f') {
    text = num.toFixed(prec);
    if (negZero && !text.startsWith('-')) text = `-${text}`;
    if (altForm && prec === 0 && !text.includes('.')) text += '.';
    extraLength = Math.max(0, rawPrec - prec);
  } else if (lower === 'e') {
    text = num.toExponential(prec).replace(/([eE][+-])(\d)$/, '$10$2');
    if (negZero && !text.startsWith('-')) text = `-${text}`;
    if (altForm && prec === 0 && !text.includes('.')) text = text.replace(/[eE]/, '.$&');
    extraLength = Math.max(0, rawPrec - prec);
  } else if (lower === 'g') {
    const sig = Math.max(1, prec);
    text = num.toPrecision(sig).replace(/([eE][+-])(\d)$/, '$10$2');
    if (negZero && !text.startsWith('-')) text = `-${text}`;
    if (!altForm) {
      text = text.replace(/(\.\d*?[1-9])0+(?=[eE]|$)/, '$1').replace(/\.0+(?=[eE]|$)/, '');
    } else if (!text.includes('.')) {
      text = text.replace(/(?=[eE]|$)/, '.');
    }
    extraLength = altForm ? Math.max(0, rawPrec - prec) : 0;
    uncertain = true;
  } else {
    if (num === 0) {
      const frac = precision !== null && precision > 0 ? `.${'0'.repeat(Math.min(precision, 20))}` : altForm ? '.' : '';
      text = `${negZero ? '-' : ''}0x0${frac}p+0`;
      extraLength = precision !== null && precision > 20 ? precision - 20 : 0;
    } else {
      text = num.toExponential(prec);
      uncertain = true;
    }
  }
  return { text: upper ? text.toUpperCase() : text, extraLength, uncertain };
}

function quotePrintfShell(value: string): string {
  if (!value) return "''";
  if (/[\x00-\x1f\x7f]/.test(value)) {
    let out = "$'";
    for (const char of value) {
      const code = char.charCodeAt(0);
      if (char === '\\' || char === "'") out += `\\${char}`;
      else if (char === '\n') out += '\\n';
      else if (char === '\r') out += '\\r';
      else if (char === '\t') out += '\\t';
      else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
      else out += char;
    }
    return `${out}'`;
  }
  return value.replace(/[^A-Za-z0-9_@%+=:,./-]/g, '\\$&');
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function formatPrintf(format: string, values: readonly string[]): { rendered: string; stripped: string; uncertain: boolean } {
  const literals: string[] = [];
  const specs: {
    conv: string;
    isB: boolean;
    isChar: boolean;
    isString: boolean;
    isInt: boolean;
    isNumeric: boolean;
    isN: boolean;
    isQ: boolean;
    isKnown: boolean;
    precision: number | null;
    leftAlign: boolean;
    zeroPad: boolean;
    plusSign: boolean;
    spaceSign: boolean;
    altForm: boolean;
    width: number;
  }[] = [];
  let uncertain = false;
  let litStart = 0;
  let literal = '';
  let nextCloseParen = -2;
  let pos = 0;
  while (pos < format.length) {
    const pct = format.indexOf('%', pos);
    if (pct < 0) break;
    let i = pct + 1;
    if (i >= format.length) break;
    if (format[i] === '%') {
      if (pct > litStart) literal += decodeBackslashEscapes(format.slice(litStart, pct), 'printf-format').text;
      literal += '%';
      pos = i + 1;
      litStart = pos;
      continue;
    }
    const flagWidthStart = i;
    let specUncertain = false;
    while (i < format.length) {
      const ch = format[i]!;
      if (ch === '-' || ch === '+' || ch === '#' || ch === ' ' || ch === "'" || (ch >= '0' && ch <= '9')) {
        i += 1;
      } else if (ch === '*' || ch === '$') {
        specUncertain = true;
        i += 1;
      } else {
        break;
      }
    }
    const flagWidth = format.slice(flagWidthStart, i);
    let precision: number | null = null;
    if (i < format.length && format[i] === '.') {
      i += 1;
      if (i < format.length && format[i] === '*') {
        specUncertain = true;
        i += 1;
        let d = i;
        while (d < format.length && format[d]! >= '0' && format[d]! <= '9') d += 1;
        if (d > i && d < format.length && format[d] === '$') i = d + 1;
      } else {
        const pStart = i;
        while (i < format.length && format[i]! >= '0' && format[i]! <= '9') i += 1;
        precision = i > pStart ? Number(format.slice(pStart, i)) : 0;
      }
    }
    if (i >= format.length) break;
    let conv = '';
    let specEnd = -1;
    if (format[i] === '(') {
      if (nextCloseParen !== -1 && nextCloseParen <= i) {
        nextCloseParen = format.indexOf(')', i + 1);
      }
      if (nextCloseParen > i && format[nextCloseParen + 1] === 'T') {
        conv = 'T';
        specEnd = nextCloseParen + 2;
      } else {
        pos = i + 1;
        continue;
      }
    } else if (isAsciiLetter(format.charCodeAt(i))) {
      let convIndex = i;
      const first = format[i]!;
      const second = format[i + 1] ?? '';
      if ((first === 'h' && second === 'h') || (first === 'l' && second === 'l')) {
        if (i + 2 < format.length && isAsciiLetter(format.charCodeAt(i + 2))) convIndex = i + 2;
      } else if (first === 'h' || first === 'l' || first === 'j' || first === 'z' || first === 't' || first === 'L') {
        if (i + 1 < format.length && isAsciiLetter(format.charCodeAt(i + 1))) convIndex = i + 1;
      }
      conv = format[convIndex]!;
      specEnd = convIndex + 1;
    } else {
      pos = i;
      continue;
    }
    if (pct > litStart) literal += decodeBackslashEscapes(format.slice(litStart, pct), 'printf-format').text;
    literals.push(literal);
    literal = '';
    litStart = specEnd;
    pos = specEnd;
    if (specUncertain) uncertain = true;
    const flags = parsePrintfFlags(flagWidth);
    const isB = conv === 'b';
    const isChar = conv === 'c';
    const isString = conv === 's' || isB;
    const isInt = /[diuoxX]/.test(conv);
    const isNumeric = /[diuoxXfFeEgGaA]/.test(conv);
    const isN = conv === 'n';
    const isQ = conv === 'q';
    const isKnown = isString || isChar || isNumeric || isN || isQ;
    if (!isKnown) uncertain = true;
    specs.push({
      conv,
      isB,
      isChar,
      isString,
      isInt,
      isNumeric,
      isN,
      isQ,
      isKnown,
      precision,
      ...flags,
    });
  }
  if (litStart < format.length) literal += decodeBackslashEscapes(format.slice(litStart), 'printf-format').text;
  literals.push(literal);
  const stripped = literals.join('');
  if (!specs.length) return { rendered: stripped, stripped, uncertain };
  let argIndex = 0;
  const parts: string[] = [];
  let totalLength = 0;
  let steps = format.length;
  const maxLength = format.length + values.reduce((sum, value) => sum + value.length + 1, 0) + 1024;
  const maxSteps = maxLength * 2;
  do {
    for (let i = 0; i < specs.length; i += 1) {
      const chunk = literals[i]!;
      if (chunk) {
        parts.push(chunk);
        totalLength += chunk.length;
      }
      const spec = specs[i]!;
      let value = argIndex < values.length ? values[argIndex]! : (spec.isNumeric ? '0' : '');
      argIndex += 1;
      let extraLength = 0;
      if (spec.isN || !spec.isKnown) {
        value = '';
      } else {
        if (spec.isB) {
          const decoded = decodeBackslashEscapes(value, 'printf-b');
          value = decoded.text;
          if (decoded.stopped) {
            if (spec.precision !== null) value = value.slice(0, spec.precision);
            if (value) parts.push(value);
            return { rendered: parts.join(''), stripped, uncertain };
          }
        }
        if (spec.isQ) value = quotePrintfShell(value);
        if (spec.isChar) value = value.slice(0, 1);
        if (spec.isInt) value = convertPrintfInt(value, spec.conv, spec.altForm);
        else if (spec.isNumeric) {
          const formatted = formatPrintfFloat(value, spec.conv, spec.precision, spec.altForm);
          value = formatted.text;
          extraLength = formatted.extraLength;
          uncertain ||= formatted.uncertain;
        }
        if (spec.isInt && spec.precision === 0 && value === '0' && !(spec.altForm && spec.conv === 'o')) value = '';
        if (spec.isInt && spec.precision !== null && spec.precision > 0) {
          const sign = value[0] === '-' || value[0] === '+' ? value[0] : '';
          const digits = sign ? value.slice(1) : value;
          if (spec.precision > digits.length) {
            value = `${sign}${'0'.repeat(Math.min(spec.precision - digits.length, MAX_PRINTF_PADDING))}${digits}`;
          }
        }
        if ((spec.isString || spec.isQ) && spec.precision !== null) value = value.slice(0, spec.precision);
        if (spec.isNumeric && value && !value.startsWith('-') && !value.startsWith('+')) {
          if (spec.plusSign) value = `+${value}`;
          else if (spec.spaceSign) value = ` ${value}`;
        }
        const effectiveLength = value.length + extraLength;
        if (spec.width > effectiveLength) {
          const padCount = Math.min(spec.width - effectiveLength, MAX_PRINTF_PADDING);
          const padWithZero = spec.zeroPad && !spec.leftAlign && spec.isNumeric && (!spec.isInt || spec.precision === null);
          const pad = (padWithZero ? '0' : ' ').repeat(padCount);
          if (spec.leftAlign) value = `${value}${pad}`;
          else if (padWithZero && (value[0] === '-' || value[0] === '+')) value = `${value[0]}${pad}${value.slice(1)}`;
          else value = `${pad}${value}`;
        }
      }
      if (value) {
        parts.push(value);
        totalLength += value.length;
      }
      steps += 1 + chunk.length + value.length;
      if (totalLength >= maxLength || steps >= maxSteps) {
        uncertain = true;
        return { rendered: parts.join(''), stripped, uncertain };
      }
    }
    const tail = literals[specs.length]!;
    if (tail) {
      parts.push(tail);
      totalLength += tail.length;
    }
    steps += 1 + tail.length;
    if (totalLength >= maxLength || steps >= maxSteps) {
      if (argIndex < values.length) uncertain = true;
      break;
    }
  } while (argIndex < values.length);
  return { rendered: parts.join(''), stripped, uncertain };
}

function printedPayloads({ words }: ShellCommand): string[] {
  const [head, ...args] = withoutPrefixes(words);
  if (!head) return [];
  const name = commandName(head);
  if (name === 'echo') {
    const output = echoOutput(args);
    return output === null ? [] : [output];
  }
  if (name === 'printf') {
    const start = args[0] === '--' ? 1 : 0;
    const format = args[start];
    if (format === undefined) return [];
    const values = args.slice(start + 1);
    const { rendered, stripped, uncertain } = formatPrintf(format, values);
    return uncertain ? [rendered, stripped, values.join(' '), values.join('\n')] : [rendered];
  }
  return [];
}

function hasUnresolvedExecutable(command: ShellCommand, intVars?: Set<string>, namerefs?: Set<string>): boolean {
  const { words: stripped, start } = stripPrefixes(command.words);
  if (intVars?.size || namerefs?.size) {
    const prefixEnd = start >= 0 ? start : command.words.length;
    for (let i = 0; i < prefixEnd; i += 1) {
      const assign = VAR_ASSIGN.exec(command.words[i]!);
      if (!assign) continue;
      if (intVars?.has(assign[1]!) && EXPANSION.test(assign[2]!)) return true;
      if (namerefs?.has(assign[1]!)) {
        const sub = SUBSCRIPT_VAR.exec(assign[2]!);
        if (sub ? /\$(?!\()/.test(sub[2]!) : EXPANSION.test(assign[2]!)) return true;
      }
    }
  }
  const [head, ...args] = stripped;
  if (head === undefined) return false;
  if (head !== '[' && EXPANSION.test(head)) return true;
  const name = commandName(head);
  if (name === 'eval' || name === 'source' || name === '.' || WINDOWS_SHELL.test(name)) {
    return args.some((word) => EXPANSION.test(word));
  }
  if (name === 'trap') {
    const action = trapHandler(args);
    return action !== null && EXPANSION.test(action);
  }
  if (name === 'mapfile' || name === 'readarray') {
    const { callbacks, uncertain } = mapfileCallbacks(args);
    return uncertain || callbacks.some((callback) => EXPANSION.test(callback));
  }
  const arith = parseArithBuiltin(name, args);
  if (intVars) {
    for (const variable of arith.addIntVars) intVars.add(variable);
    for (const variable of arith.removeIntVars) intVars.delete(variable);
  }
  if (namerefs) {
    for (const variable of arith.removeNamerefs) namerefs.delete(variable);
    for (const [variable, target] of arith.addNamerefs) {
      if (target === null) namerefs.add(variable);
      else namerefs.delete(variable);
    }
  }
  const hasDynamicNameref = arith.addNamerefs.some(([, target]) => {
    if (target === null) return false;
    const sub = SUBSCRIPT_VAR.exec(target);
    return sub ? /\$(?!\()/.test(sub[2]!) : EXPANSION.test(target);
  });
  if (
    hasDynamicNameref
    || arith.arithOperands.some((word) => EXPANSION.test(word))
    || arith.subscriptOperands.some((word) => EXPANSION.test(word))
    || arith.varNameOperands.some((word) => EXPANSION.test(word))
    || arith.testOperands.some((word) => word.includes('$(') || word.includes('`'))
    || (arith.printfVarTarget !== undefined && (intVars?.has(arith.printfVarTarget.varName) || namerefs?.has(arith.printfVarTarget.varName))
      && args.slice(arith.printfVarTarget.formatIndex).some((word) => EXPANSION.test(word)))
  ) {
    return true;
  }
  if (!POSIX_SHELL.test(name) || onlyChecksSyntax(command)) return false;
  const scriptIndex = posixScriptIndex(args);
  return scriptIndex >= 0 && EXPANSION.test(args[scriptIndex]!);
}

function discardsStdin(command: ShellCommand): boolean {
  const { words: [head], viaXargs } = stripPrefixes(command.words);
  if (head === undefined || EXPANSION.test(head) || viaXargs) return false;
  return STDIN_IGNORING_COMMAND.test(commandName(head)) || ignoresStdin(command);
}

type FdReaderRule =
  | { kind: 'none' }
  | { kind: 'all' }
  | { kind: 'set'; fds: Set<number> };

function collectScriptFdRule(text: string, depth: number): FdReaderRule {
  if (depth > MAX_LAUNCHER_DEPTH) return { kind: 'all' };
  const script = parseShellScript(text);
  if (!script.complete || script.uncertainEscape || script.uncertainExpansions.length || script.heredocs.length) {
    return { kind: 'all' };
  }
  const fds = new Set<number>();
  for (const command of script.commands) {
    const [head] = withoutPrefixes(command.words);
    if (!head || EXPANSION.test(head)) return { kind: 'all' };
    if (STDIN_IGNORING_COMMAND.test(commandName(head))) continue;
    if (!runsShell(command)) return { kind: 'all' };
    const inner = classifyFdReader(command, depth + 1).rule;
    if (inner.kind === 'none') continue;
    if (inner.kind === 'all') return { kind: 'all' };
    const resolved = resolveAliasedFds(command, inner.fds);
    if (resolved.has(null)) return { kind: 'all' };
    for (const fd of resolved) {
      if (fd !== null) fds.add(fd);
    }
  }
  return fds.size ? { kind: 'set', fds } : { kind: 'none' };
}

function classifyFdReader(command: ShellCommand, depth = 0): { rule: FdReaderRule; safeNonZero: boolean } {
  const { words: [head, ...args], viaXargs } = stripPrefixes(command.words);
  if (head === undefined) return { rule: { kind: 'none' }, safeNonZero: false };
  const name = commandName(head);
  const isShell = POSIX_SHELL.test(name) || name === 'source' || name === '.' || name === 'eval';
  if (!isShell) return { rule: { kind: 'none' }, safeNonZero: false };
  const syntaxOnly = onlyChecksSyntax(command);
  const safeNonZero = syntaxOnly || !command.mayStoreOutput;
  if (viaXargs) return { rule: { kind: 'set', fds: new Set([0]) }, safeNonZero };
  if (name === 'eval') {
    const body = args[0] === '--' ? args.slice(1) : args;
    if (body.some((word) => EXPANSION.test(word))) return { rule: { kind: 'all' }, safeNonZero };
    return { rule: collectScriptFdRule(body.join(' '), depth), safeNonZero };
  }
  if (name === 'source' || name === '.') {
    const file = args[args[0] === '--' ? 1 : 0];
    if (file === undefined) return { rule: { kind: 'none' }, safeNonZero };
    if (EXPANSION.test(file)) return { rule: { kind: 'all' }, safeNonZero };
    if (file === '-' || file === '/dev/stdin') return { rule: { kind: 'set', fds: new Set([0]) }, safeNonZero };
    const match = FD_PATH.exec(file);
    return { rule: match ? { kind: 'set', fds: new Set([Number.parseInt(match[1]!, 10)]) } : { kind: 'none' }, safeNonZero };
  }
  if (!POSIX_SHELL.test(name) || syntaxOnly) return { rule: { kind: 'none' }, safeNonZero };
  const scriptIndex = posixScriptIndex(args);
  if (scriptIndex >= 0) {
    const script = args[scriptIndex]!;
    if (EXPANSION.test(script) || mayUseArguments(args, scriptIndex)) return { rule: { kind: 'all' }, safeNonZero };
    return { rule: collectScriptFdRule(script, depth), safeNonZero };
  }
  let readsStdin = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === '-' || word === '--') {
      const next = args[index + 1];
      if (next === undefined) return { rule: { kind: 'set', fds: new Set([0]) }, safeNonZero };
      if (EXPANSION.test(next)) return { rule: { kind: 'all' }, safeNonZero };
      if (readsStdin || next === '-' || next === '/dev/stdin') return { rule: { kind: 'set', fds: new Set([0]) }, safeNonZero };
      const match = FD_PATH.exec(next);
      return { rule: match ? { kind: 'set', fds: new Set([Number.parseInt(match[1]!, 10)]) } : { kind: 'none' }, safeNonZero };
    }
    if (!/^[-+]/.test(word)) {
      if (EXPANSION.test(word)) return { rule: { kind: 'all' }, safeNonZero };
      if (readsStdin || word === '-' || word === '/dev/stdin') return { rule: { kind: 'set', fds: new Set([0]) }, safeNonZero };
      const match = FD_PATH.exec(word);
      return { rule: match ? { kind: 'set', fds: new Set([Number.parseInt(match[1]!, 10)]) } : { kind: 'none' }, safeNonZero };
    }
    if (/^--(?:rcfile|init-file)$/.test(word)) {
      index += 1;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(word) && word.includes('s')) readsStdin = true;
    index += countShellOptionOperands(word);
  }
  return { rule: { kind: 'set', fds: new Set([0]) }, safeNonZero };
}

function hasHighRiskFedOutput(commands: readonly ShellCommand[], depth: number): boolean {
  const executesPipe = new Set<ShellCommand>();
  const executesArg = new Set<ShellCommand>();
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    const command = commands[i]!;
    const { pipesTo, feeds } = command;
    const outputProcs = forwardedOutputProcs(command);
    const outputExecutes = (pipesTo !== undefined && executesPipe.has(pipesTo))
      || outputProcs.some((proc) => executesPipe.has(proc))
      || (feeds !== undefined && executesArg.has(feeds));
    const viaPipe = !overridesStdin(command) && (runsStdinAsCode(command) || runsRemoteShell(command)
      || (outputExecutes && !discardsStdin(command)));
    if (viaPipe) executesPipe.add(command);
    if (consumesArgAsCode(command) || outputExecutes) executesArg.add(command);
    if (outputExecutes) {
      if (printedPayloads(command).some((payload) => isHighRiskScript(payload, { depth: depth + 1, outputShown: false }))) {
        return true;
      }
    }
  }
  return false;
}

function runsRemoteShell({ words }: ShellCommand): boolean {
  const [head, ...args] = withoutPrefixes(words);
  if (!head) return false;
  const name = commandName(head);
  if (!REMOTE_RUNNER.test(name)) return false;
  if (name === 'ssh') {
    const [script] = sshRemoteScripts(args);
    if (!script) return false;
    return parseShellScript(script).commands.some((command) => runsStdinAsCode(command));
  }
  const remote = remoteRunnerArgv(name, args);
  return remote.length > 0 && runsStdinAsCode(shellCommand(remote));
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

function resolveAliasedFds(command: ShellCommand, startFds: Iterable<number>): Set<number | null> {
  const visited = new Set<number | null>();
  const queue: number[] = [];
  for (const fd of startFds) {
    if (!visited.has(fd)) {
      visited.add(fd);
      queue.push(fd);
    }
  }
  const aliases = command.fdAliases;
  if (!aliases?.size) return visited;
  for (let i = 0; i < queue.length; i += 1) {
    const sources = aliases.get(queue[i]!);
    if (!sources) continue;
    for (const src of sources) {
      if (visited.has(src)) continue;
      visited.add(src);
      if (src !== null) queue.push(src);
    }
  }
  return visited;
}

function runsHeredocInput({ commands, heredocs, complete }: ShellScript, outputShown: boolean): (heredoc: Heredoc) => boolean {
  if (!heredocs.length) return () => false;
  const startsShell = commands.some(runsShell) && !(outputShown && commands.every(onlyWritesFiles));
  const showsText = new Set<ShellCommand>();
  const reachesRemoteShell = new Set<ShellCommand>();
  const stdinDiscarded = new Set<ShellCommand>();
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    const command = commands[i]!;
    const { pipesTo, feeds } = command;
    const outputProcs = forwardedOutputProcs(command);
    const discards = complete && discardsStdin(command) && !command.mayStoreOutput;
    if (discards || (complete && overridesStdin(command) && !command.mayStoreOutput)) stdinDiscarded.add(command);
    const reachesViaPipe = Boolean(pipesTo && reachesRemoteShell.has(pipesTo) && !stdinDiscarded.has(pipesTo));
    const reachesViaProc = outputProcs.some((proc) => reachesRemoteShell.has(proc) && !stdinDiscarded.has(proc));
    if (runsRemoteShell(command) || (!discards && (reachesViaPipe || reachesViaProc))) {
      reachesRemoteShell.add(command);
    }
    const pipeSafe = !pipesTo || showsText.has(pipesTo) || stdinDiscarded.has(pipesTo);
    const procSafe = !outputProcs.length || outputProcs.every((proc) => showsText.has(proc) || stdinDiscarded.has(proc));
    const outputSafe = (pipesTo || outputProcs.length) ? (pipeSafe && procSafe) : (outputShown && (!feeds || showsText.has(feeds)));
    if (complete && (onlyChecksSyntax(command) || ignoresStdin(command))) showsText.add(command);
    else if (outputSafe && (!command.words.length ? !command.mayStoreOutput : (printsOnly(command) || submitsText(command)))) showsText.add(command);
  }
  const fdCache = new Map<ShellCommand, {
    rule: FdReaderRule;
    safeNonZero: boolean;
    resolved?: Set<number | null>;
  }>();
  const runsNonZeroFd = (reader: ShellCommand, fd: number | null): { runs: boolean; safeNonZero: boolean } => {
    let entry = fdCache.get(reader);
    if (!entry) {
      const classified = classifyFdReader(reader);
      const resolved = classified.rule.kind === 'set' ? resolveAliasedFds(reader, classified.rule.fds) : undefined;
      entry = { ...classified, resolved };
      fdCache.set(reader, entry);
    }
    const { rule, safeNonZero, resolved } = entry;
    if (rule.kind === 'none') return { runs: false, safeNonZero };
    if (rule.kind === 'all') return { runs: true, safeNonZero };
    return { runs: fd === null || Boolean(resolved?.has(null) || resolved?.has(fd)), safeNonZero };
  };
  return ({ reader, fd }) => {
    if (fd !== 0) {
      const { runs, safeNonZero } = runsNonZeroFd(reader, fd);
      if (runs) return true;
      if (complete && safeNonZero) return false;
      return startsShell && !showsText.has(reader);
    }
    return reachesRemoteShell.has(reader) || (startsShell && !showsText.has(reader));
  };
}

function isHighRiskHeredoc({ body, expands }: Heredoc, runsAsInput: boolean, depth: number): boolean {
  const context = { depth: depth + 1, outputShown: false };
  return (expands && isHighRiskScript(body, context, true)) || (runsAsInput && isHighRiskScript(body, context));
}

function hasLegacyRisk(text: string, expansions: readonly number[]): boolean {
  if (!expansions.length) return false;
  let start = 0;
  let next = 0;
  for (const boundary of text.matchAll(/[;&|\n]|$/g)) {
    if (next >= expansions.length) break;
    const end = boundary.index;
    if (expansions[next]! < end) {
      const original = text.slice(start, end).trimStart();
      if (/^(?:sudo|rm\s+-[^\n;|&]*r|git\s+reset\s+--hard|git\s+push|chmod\s+-R|chown\s+-R|pkill|killall)\b/i.test(original)) return true;
      if (/^(?:curl|wget)\b/i.test(original) && matchAt(/\|\s*(?:sh|bash)\b/iy, text, end)) return true;
      while (next < expansions.length && expansions[next]! < end) next += 1;
    }
    start = end + 1;
  }
  return false;
}

function isHighRiskScript(text: string, { depth, outputShown }: ScanContext, literal = false): boolean {
  if (depth > MAX_LAUNCHER_DEPTH) return true;
  const script = parseShellScript(text, literal);
  if (script.uncertainEscape) return true;
  const { commands, heredocs, grouped, complete } = script;
  const showsOutput = outputShown && complete && !grouped && !commands.some(({ words }) => words[0] !== undefined && GROUPING_WORD.test(words[0]));
  if (hasHighRiskCommand(commands, { depth, outputShown: showsOutput }, script.arithExprs)) return true;
  if (hasHighRiskFedOutput(commands, depth)) return true;
  if (hasLegacyRisk(text, script.uncertainExpansions)) return true;
  if (!literal && !complete && isHighRiskIgnoringQuotes(text, true, depth)) return true;
  if (depth === 0 && isHighRiskIgnoringQuotes(script.fallbackText, false, depth)) return true;
  if (script.condExprs.some((expr) => isHighRiskScript(expr, { depth: depth + 1, outputShown: false }, true))) return true;
  if (script.fallbackSnippets.some((snippet) => isHighRiskIgnoringQuotes(snippet, true, depth + 1))) return true;
  const runsAsInput = runsHeredocInput(script, showsOutput);
  return heredocs.some((heredoc) => isHighRiskHeredoc(heredoc, runsAsInput(heredoc), depth));
}

export function isHighRiskShellCommand(command: string): boolean {
  let text: string | null = command;
  for (let layer = 0; text !== null && layer <= MAX_LAUNCHER_DEPTH; layer += 1) {
    if (isHighRiskScript(text, { depth: 0, outputShown: true })) return true;
    text = normalizeDisplayCommand(text);
  }
  return false;
}
