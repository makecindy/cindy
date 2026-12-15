import { basenameRemotePath } from './filePreview.js';

export type CommandIntentAction =
  | 'read'
  | 'list'
  | 'search'
  | 'inspect'
  | 'inspectRepository'
  | 'inspectEnvironment'
  | 'modifyRepository'
  | 'verify'
  | 'fetch'
  | 'install'
  | 'test'
  | 'build'
  | 'lint'
  | 'typecheck'
  | 'runScript'
  | 'runNodeScript'
  | 'runPythonScript'
  | 'runPerlScript'
  | 'runSwiftScript'
  | 'checkSyntax'
  | 'showVersion'
  | 'checkFormatting'
  | 'parseJson'
  | 'count'
  | 'showCurrentDirectory'
  | 'showDateTime'
  | 'locateCommand'
  | 'inspectProcesses'
  | 'inspectPorts'
  | 'queryDatabase'
  | 'gitStatus'
  | 'gitDiff'
  | 'gitLog'
  | 'gitShow'
  | 'gitAdd'
  | 'gitCommit'
  | 'gitFetch'
  | 'gitPull'
  | 'gitPush'
  | 'gitRebase'
  | 'gitMerge'
  | 'gitCherryPick'
  | 'gitStash'
  | 'gitRestore'
  | 'gitSubmodule'
  | 'gitRemote'
  | 'gitRevParse'
  | 'gitBranch'
  | 'gitGrep'
  | 'gitMergeBase'
  | 'gitLsFiles'
  | 'gitRevList'
  | 'gitLsRemote'
  | 'gitWorktreeList'
  | 'gitWorktreeAdd'
  | 'gitWorktreeRemove'
  | 'gitWorktreeMove'
  | 'gitWorktreePrune'
  | 'ghPrList'
  | 'ghPrView'
  | 'ghPrChecks'
  | 'ghPrStatus'
  | 'ghPrDiff'
  | 'ghPrCreate'
  | 'ghPrEdit'
  | 'ghPrComment'
  | 'ghPrReview'
  | 'ghPrMerge'
  | 'ghPrClose'
  | 'ghPrReopen'
  | 'ghPrCheckout'
  | 'ghIssueList'
  | 'ghIssueView'
  | 'ghIssueStatus'
  | 'ghIssueCreate'
  | 'ghIssueEdit'
  | 'ghIssueComment'
  | 'ghIssueClose'
  | 'ghIssueReopen'
  | 'ghAuthStatus'
  | 'ghAuthLogin'
  | 'ghAuthLogout'
  | 'ghAuthRefresh'
  | 'ghAuthSwitch'
  | 'ghRunList'
  | 'ghRunView'
  | 'ghRunWatch'
  | 'ghSearch'
  | 'ghRepoList'
  | 'ghRepoView'
  | 'ghApiQuery'
  | 'ghApiMutation'
  | 'ghApiCall';

export interface CommandIntent {
  action: CommandIntentAction;
  target?: string;
  path?: string;
}

interface ShellWord {
  text: string;
  unquotedMeta: boolean;
  hasQuoted: boolean;
}

const READ_COMMAND_BINS = new Set(['cat', 'head', 'tail', 'less', 'more', 'sed', 'bat', 'nl']);

const FIND_DESTRUCTIVE_FLAGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls',
]);

export function commandIntentsFromActions(raw: unknown, fullCommand?: string): CommandIntent[] {
  if (!Array.isArray(raw)) return [];
  const intents: CommandIntent[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const action = entry as Record<string, unknown>;
    switch (action.type) {
      case 'read': {
        if (!isKnownReadCommand(readNonEmptyString(action.command))) continue;
        const path = readNonEmptyString(action.path);
        const name = readNonEmptyString(action.name) ?? (path ? basenameRemotePath(path) : undefined);
        if (!name) continue;
        intents.push({ action: 'read', target: name, ...(path ? { path } : {}) });
        break;
      }
      case 'listFiles': {
        if (searchCommandHasSideEffects(readNonEmptyString(action.command))) continue;
        const path = readNonEmptyString(action.path);
        intents.push({ action: 'list', ...(path ? { target: path } : {}) });
        break;
      }
      case 'search': {
        if (searchCommandHasSideEffects(readNonEmptyString(action.command))) continue;
        const query = readNonEmptyString(action.query);
        const path = readNonEmptyString(action.path);
        if (query) {
          intents.push({ action: 'search', target: query, ...(path ? { path } : {}) });
        } else if (path) {
          intents.push({ action: 'search', target: path });
        }
        break;
      }
      default:
        continue;
    }
  }
  if (
    fullCommand !== undefined
    && analyzeCommandShape(fullCommand) === undefined
    && !structuredActionsMatchSafeComposite(fullCommand, intents)
  ) {
    return [];
  }
  return intents;
}

function structuredActionsMatchSafeComposite(
  fullCommand: string,
  intents: readonly CommandIntent[],
): boolean {
  if (intents.length === 0 || fullCommand.includes('||')) return false;
  if (!intents.every((intent) => (
    intent.action === 'read' || intent.action === 'list' || intent.action === 'search'
  ))) {
    return false;
  }
  const composite = commandIntentFromCompositeCommand(fullCommand);
  return composite?.action === 'inspect'
    || composite?.action === 'read'
    || composite?.action === 'list'
    || composite?.action === 'search';
}

export function commandIntentFromActions(raw: unknown, fullCommand?: string): CommandIntent | undefined {
  return commandIntentsFromActions(raw, fullCommand)[0];
}

const PIPE_FILTERS = new Set([
  'head', 'tail', 'wc', 'sort', 'uniq', 'less', 'more', 'cat', 'column', 'nl', 'sed',
  'cut', 'tr', 'grep', 'egrep', 'fgrep', 'rg',
]);

const PIPE_SEARCH_FILTERS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const CUT_VALUE_FLAGS = new Set([
  '-b', '-c', '-d', '-f',
  '--bytes', '--characters', '--delimiter', '--fields', '--output-delimiter',
]);

const COMMAND_MAX_CHARS = 8192;

function analyzeCommandShape(command: string): string[] | undefined {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > COMMAND_MAX_CHARS) return undefined;
  if (/[`\n]|\$\(|<</.test(trimmed)) return undefined;

  const chain = splitTopLevel(trimmed, ['&&', ';', '&']);
  if (chain === undefined) return undefined;
  while (chain.length > 1 && /^cd(\s|$)/.test(chain[0])) {
    if (!isCleanCdSegment(chain[0])) return undefined;
    chain.shift();
  }
  if (chain.length !== 1) return undefined;

  const pipeline = splitTopLevel(chain[0], ['|']);
  if (pipeline === undefined || pipeline.length === 0) return undefined;
  for (let index = 1; index < pipeline.length; index += 1) {
    const tailWords = tokenize(pipeline[index]);
    if (!tailWords || tailWords.length === 0) return undefined;
    const tail = stripPrefixTokens(tailWords);
    if (!tail || tail.length === 0) return undefined;
    const tailBin = binaryName(tail[0]);
    if (!PIPE_FILTERS.has(tailBin)) return undefined;
    if (tailBin === 'sed') {
      if (!sedPipelineFilterIsReadOnly(tail.slice(1))) return undefined;
      continue;
    }
    if (PIPE_SEARCH_FILTERS.has(tailBin)) {
      const filterIntent = grepIntent(tail.slice(1));
      if (
        filterIntent?.action !== 'search' ||
        filterIntent.path ||
        searchCommandHasSideEffects(pipeline[index])
      ) {
        return undefined;
      }
      continue;
    }
    if (tailBin === 'cut') {
      if (positionals(tail.slice(1), CUT_VALUE_FLAGS).length > 0) return undefined;
      continue;
    }
    if (tailBin === 'tr') continue;
    const tailRest = tail.slice(1);
    if (
      tailRest.some((token) => {
        const lower = token.toLowerCase();
        return lower.startsWith('-o') || lower.startsWith('--output') || lower.startsWith('--log-file');
      })
    ) {
      return undefined;
    }
    if (positionals(tailRest, new Set(['-n', '-c'])).some((token) => !/^[+-]?\d+$/.test(token))) {
      return undefined;
    }
  }

  const words = tokenize(pipeline[0]);
  if (!words || words.length === 0) return undefined;
  const argv = stripPrefixTokens(words);
  if (!argv || argv.length === 0) return undefined;
  return argv;
}

const COMPOSITE_CONTENT_ACTIONS = new Set<CommandIntentAction>([
  'read', 'list', 'search', 'parseJson', 'count',
]);

const COMPOSITE_REPOSITORY_ACTIONS = new Set<CommandIntentAction>([
  'gitStatus', 'gitDiff', 'gitLog', 'gitShow', 'gitRemote', 'gitRevParse', 'gitBranch',
  'gitGrep', 'gitMergeBase', 'gitLsFiles', 'gitRevList', 'gitLsRemote', 'gitWorktreeList',
  'ghPrList', 'ghPrView', 'ghPrChecks', 'ghPrStatus', 'ghPrDiff',
  'ghIssueList', 'ghIssueView', 'ghIssueStatus', 'ghAuthStatus',
  'ghRunList', 'ghRunView', 'ghRunWatch', 'ghSearch', 'ghRepoList', 'ghRepoView', 'ghApiQuery',
]);

const COMPOSITE_REPOSITORY_MUTATION_ACTIONS = new Set<CommandIntentAction>([
  'gitAdd', 'gitCommit', 'gitFetch', 'gitPull', 'gitPush',
  'gitRebase', 'gitMerge', 'gitCherryPick', 'gitStash', 'gitRestore', 'gitSubmodule',
  'gitWorktreeAdd', 'gitWorktreeRemove', 'gitWorktreeMove', 'gitWorktreePrune',
]);

const COMPOSITE_ENVIRONMENT_ACTIONS = new Set<CommandIntentAction>([
  'inspectEnvironment', 'showVersion', 'locateCommand', 'ghAuthStatus',
]);

const COMPOSITE_VERIFICATION_ACTIONS = new Set<CommandIntentAction>([
  'test', 'build', 'lint', 'typecheck', 'checkSyntax', 'checkFormatting',
]);

function isCleanCdSegment(segment: string): boolean {
  const words = tokenize(segment);
  if (!words) return false;
  const argv = stripPrefixTokens(words);
  return !!argv && argv.length <= 2 && binaryName(argv[0] ?? '') === 'cd';
}

function sameIntent(left: CommandIntent, right: CommandIntent): boolean {
  return left.action === right.action && left.target === right.target && left.path === right.path;
}

function hasTopLevelBackgroundOperator(input: string): boolean {
  if (!input.includes('&')) return false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (quote) {
      if (ch === quote && (quote !== '"' || input[index - 1] !== '\\')) quote = null;
      continue;
    }
    if (ch === '\\' && input[index + 1] !== undefined) {
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (
      ch === '&' &&
      input[index - 1] !== '&' &&
      input[index + 1] !== '&' &&
      input[index - 1] !== '>' &&
      input[index + 1] !== '>'
    ) {
      return true;
    }
  }
  return false;
}

function isCompositePresentationArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const bin = binaryName(argv[0]);
  if (bin === 'true' || bin === 'echo') return true;
  return bin === 'printf' && !argv.slice(1).some((token) => token === '-v' || token.startsWith('-v'));
}

function commandIntentFromCompositeCommand(command: string): CommandIntent | undefined {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > COMMAND_MAX_CHARS) return undefined;
  if (
    !trimmed.includes('&&') &&
    !trimmed.includes('||') &&
    !trimmed.includes(';') &&
    !trimmed.includes('\n')
  ) {
    return undefined;
  }
  if (/[`]|\$\(|<</.test(trimmed) || hasTopLevelBackgroundOperator(trimmed)) return undefined;

  const chain = splitTopLevel(trimmed, ['&&', '||', ';', '\n']);
  if (!chain || chain.length < 2) return undefined;
  while (chain.length > 1 && /^cd(\s|$)/.test(chain[0])) {
    if (!isCleanCdSegment(chain[0])) return undefined;
    chain.shift();
  }
  if (chain.length < 2) return undefined;

  const resolved: CommandIntent[] = [];
  for (const segment of chain) {
    const argv = analyzeCommandShape(segment);
    if (!argv || argv.length === 0) return undefined;
    if (isCompositePresentationArgv(argv)) continue;
    const intent = commandIntentFromArgv(argv);
    if (!intent) return undefined;
    resolved.push(intent);
  }
  if (resolved.length === 0) return undefined;

  const meaningful = resolved.length > 1
    ? resolved.filter((intent) => intent.action !== 'showCurrentDirectory')
    : resolved;
  if (meaningful.length === 0) return resolved[0];
  if (meaningful.length === 1) return meaningful[0];

  const hasRepositoryMutation = meaningful.some((intent) =>
    COMPOSITE_REPOSITORY_MUTATION_ACTIONS.has(intent.action));
  if (
    hasRepositoryMutation &&
    meaningful.every((intent) =>
      COMPOSITE_REPOSITORY_ACTIONS.has(intent.action) ||
      COMPOSITE_REPOSITORY_MUTATION_ACTIONS.has(intent.action))
  ) {
    return { action: 'modifyRepository' };
  }

  const groups: Array<[ReadonlySet<CommandIntentAction>, CommandIntentAction]> = [
    [COMPOSITE_CONTENT_ACTIONS, 'inspect'],
    [COMPOSITE_REPOSITORY_ACTIONS, 'inspectRepository'],
    [COMPOSITE_ENVIRONMENT_ACTIONS, 'inspectEnvironment'],
    [COMPOSITE_VERIFICATION_ACTIONS, 'verify'],
  ];
  const summary = groups.find(([actions]) => meaningful.every((intent) => actions.has(intent.action)));
  if (!summary) return undefined;

  const first = meaningful[0];
  if (meaningful.every((intent) => sameIntent(first, intent))) return first;
  if (meaningful.every((intent) => intent.action === 'search')) return { action: 'search' };
  return { action: summary[1] };
}

const COMMAND_INTENT_CACHE_LIMIT = 1024;
const COMMAND_INTENT_CACHE_MAX_KEY_CHARS = 4096;
const commandIntentCache = new Map<string, CommandIntent | null>();

export function commandIntentFromCommand(command: string): CommandIntent | undefined {
  if (typeof command !== 'string') return undefined;
  const cacheable = command.length <= COMMAND_INTENT_CACHE_MAX_KEY_CHARS;
  if (cacheable) {
    const hit = commandIntentCache.get(command);
    if (hit !== undefined) {
      commandIntentCache.delete(command);
      commandIntentCache.set(command, hit);
      return hit ? { ...hit } : undefined;
    }
  }
  const resolved = commandIntentFromCompositeCommand(command) ?? commandIntentFromSingleCommand(command);
  if (cacheable) {
    if (commandIntentCache.size >= COMMAND_INTENT_CACHE_LIMIT) {
      const oldest = commandIntentCache.keys().next().value;
      if (oldest !== undefined) commandIntentCache.delete(oldest);
    }
    commandIntentCache.set(command, resolved ? { ...resolved } : null);
  }
  return resolved ? { ...resolved } : undefined;
}

function commandIntentFromSingleCommand(command: string): CommandIntent | undefined {
  const argv = typeof command === 'string' ? analyzeCommandShape(command) : undefined;
  if (!argv) return undefined;
  return commandIntentFromArgv(argv);
}

function commandIntentFromArgv(argv: string[]): CommandIntent | undefined {
  const bin = binaryName(argv[0]);
  const rest = argv.slice(1);
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(bin)) return pythonIntent(rest);
  switch (bin) {
    case 'cat': {
      const file = positionals(rest, new Set([]))[0];
      if (!file) return undefined;
      return { action: 'read', target: basenameRemotePath(file) || file, path: file };
    }
    case 'less':
    case 'more': {
      if (rest.some((token) => token.startsWith('+'))) return undefined;
      const file = positionals(rest, new Set([]))[0];
      if (!file) return undefined;
      return { action: 'read', target: basenameRemotePath(file) || file, path: file };
    }
    case 'head':
    case 'tail': {
      const file = positionals(rest, new Set(['-n', '-c']))[0];
      if (!file) return undefined;
      return { action: 'read', target: basenameRemotePath(file) || file, path: file };
    }
    case 'nl': {
      const file = positionals(rest, NL_VALUE_FLAGS)[0];
      if (!file) return undefined;
      return { action: 'read', target: basenameRemotePath(file) || file, path: file };
    }
    case 'sed': {
      if (!sedTokensAreReadOnly(rest)) return undefined;
      const pos = positionals(rest, new Set(['-e']));
      const file = pos[1];
      if (!file) return undefined;
      return { action: 'read', target: basenameRemotePath(file) || file, path: file };
    }
    case 'ls':
    case 'tree': {
      if (bin === 'tree' && rest.some((token) => token.startsWith('-') && /[oR]/.test(token))) {
        return undefined;
      }
      const pos = positionals(rest, bin === 'tree' ? new Set(['-L', '--filelimit']) : new Set([]));
      return { action: 'list', ...(pos[0] ? { target: pos[0] } : {}) };
    }
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'rg':
    case 'ag':
      return grepIntent(rest);
    case 'find': {
      if (rest.some((token) => FIND_DESTRUCTIVE_FLAGS.has(token))) {
        return undefined;
      }
      const nameIndex = rest.findIndex((token) => token === '-name' || token === '-iname');
      const pattern = nameIndex >= 0 ? rest[nameIndex + 1] : undefined;
      const path = rest[0] && !rest[0].startsWith('-') ? rest[0] : undefined;
      if (!pattern) return { action: 'list', ...(path ? { target: path } : {}) };
      return { action: 'search', target: pattern, ...(path ? { path } : {}) };
    }
    case 'fd': {
      if (rest.some((token) => hasFdExecFlag(token))) return undefined;
      const pos = positionals(rest, new Set(['-e', '-t', '-E', '--extension', '--type', '--exclude']));
      if (!pos[0]) return undefined;
      return { action: 'search', target: pos[0], ...(pos[1] ? { path: pos[1] } : {}) };
    }
    case 'curl': {
      if (hasMutatingCurlFlag(rest)) return undefined;
      const url = rest.find((token) => /^https?:\/\//.test(token));
      if (!url) return undefined;
      return { action: 'fetch', target: url };
    }
    case 'node':
      return nodeIntent(rest);
    case 'perl':
      return perlIntent(rest);
    case 'swiftc':
      return swiftCompilerIntent(rest);
    case 'swift':
      return swiftIntent(rest);
    case 'xcrun':
      return xcrunIntent(rest);
    case 'jq':
      return jqIntent(rest);
    case 'wc':
      return countIntent(rest);
    case 'pwd':
      return rest.every((token) => ['-L', '-P', '--logical', '--physical'].includes(token))
        ? { action: 'showCurrentDirectory' }
        : undefined;
    case 'date':
      return dateIntent(rest);
    case 'command':
      return locateCommandIntent(rest);
    case 'which': {
      const targets = positionals(rest, new Set([]));
      return targets[0] ? { action: 'locateCommand', target: targets.join(' ') } : undefined;
    }
    case 'ps':
    case 'pgrep':
      return { action: 'inspectProcesses' };
    case 'lsof':
      return lsofIntent(rest);
    case 'sqlite3':
      return sqliteIntent(rest);
    case 'test':
      return { action: 'inspectEnvironment' };
    case '[':
      return rest.at(-1) === ']' ? { action: 'inspectEnvironment' } : undefined;
    case 'stat':
    case 'du':
      return { action: 'inspect' };
    case 'file':
      return rest.some((token) => token === '-C' || token === '--compile')
        ? undefined
        : { action: 'inspect' };
    case 'plutil':
      return plutilIntent(rest);
    case 'defaults':
      return rest[0] === 'read' ? { action: 'inspectEnvironment' } : undefined;
    case 'tailscale':
      return rest[0] === 'status' ? { action: 'inspectEnvironment' } : undefined;
    case 'git':
      if (isVersionRequest(rest)) return { action: 'showVersion', target: 'Git' };
      return gitIntent(rest);
    case 'gh':
      if (isVersionRequest(rest)) return { action: 'showVersion', target: 'GitHub CLI' };
      return githubCliIntent(rest);
    case 'pnpm':
    case 'npm':
    case 'yarn':
    case 'bun':
      return packageManagerIntent(bin, rest);
    case 'npx':
    case 'pnpx':
    case 'bunx': {
      const tool = positionals(rest, new Set([]))[0];
      return tool ? toolBinaryIntent(tool, argsAfter(rest, tool)) : undefined;
    }
    case 'make': {
      const goals = positionals(rest, new Set(['-C', '-j', '-f']));
      if (goals.length === 0) return { action: 'build' };
      if (goals.length > 1) return undefined;
      return scriptIntent(goals[0]);
    }
    case 'cargo':
      return cargoIntent(rest[0], rest.slice(1));
    case 'go': {
      if (rest[0] === 'test') {
        if (rest.some((token) => token === '-c' || token === '-o' || token.startsWith('-o='))) {
          return undefined;
        }
        return { action: 'test' };
      }
      if (rest[0] === 'build') return { action: 'build' };
      if (rest[0] === 'vet') return { action: 'lint' };
      return undefined;
    }
    default:
      return toolBinaryIntent(bin, rest);
  }
}

const CURL_MUTATING_LONG_FLAGS = [
  '--output', '--remote-name', '--request', '--data', '--form', '--upload-file', '--json',
  '--dump-header', '--cookie-jar', '--trace', '--stderr', '--config', '--etag-save', '--libcurl',
  '--alt-svc', '--hsts', '--write-out',
];

const CURL_MUTATING_SHORT_CHARS = new Set(['o', 'O', 'X', 'd', 'F', 'T', 'D', 'c', 'K', 'w']);

function hasMutatingCurlFlag(rest: string[]): boolean {
  return rest.some((token) => {
    if (CURL_MUTATING_LONG_FLAGS.some((flag) => token.startsWith(flag))) return true;
    if (token.startsWith('-') && !token.startsWith('--')) {
      return [...token.slice(1)].some((ch) => CURL_MUTATING_SHORT_CHARS.has(ch));
    }
    return false;
  });
}

const NL_VALUE_FLAGS = new Set([
  '-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w',
  '--body-numbering', '--section-delimiter', '--footer-numbering', '--header-numbering',
  '--line-increment', '--join-blank-lines', '--number-format', '--number-separator',
  '--starting-line-number', '--number-width',
]);

function isVersionRequest(rest: string[]): boolean {
  return rest.length === 1 && (rest[0] === '-v' || rest[0] === '--version' || rest[0] === '-V');
}

const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C',
]);

function nodeIntent(rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'Node.js' };
  if (rest.some((token) => token === '-e' || token === '--eval' || token === '-p' || token === '--print')) {
    return { action: 'runNodeScript' };
  }

  const syntaxFlag = rest.findIndex((token) => token === '-c' || token === '--check');
  const files = positionals(rest, NODE_VALUE_FLAGS);
  const script = files[0];
  if (!script || script === '-') return undefined;
  const target = basenameRemotePath(script) || script;
  return syntaxFlag >= 0 ? { action: 'checkSyntax', target } : { action: 'runScript', target };
}

function pythonIntent(rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'Python' };
  if (rest.some((token) => token === '-c' || token === '-m')) return { action: 'runPythonScript' };
  const script = positionals(rest, new Set(['-W', '-X']))[0];
  if (!script || script === '-') return undefined;
  return { action: 'runScript', target: basenameRemotePath(script) || script };
}

function perlIntent(rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'Perl' };
  if (rest.includes('-c')) {
    const script = positionals(rest, new Set(['-I', '-M', '-m']))[0];
    return script ? { action: 'checkSyntax', target: basenameRemotePath(script) || script } : undefined;
  }
  if (rest.some((token) => /^-[^\s]*[eE]/.test(token))) return { action: 'runPerlScript' };
  const script = positionals(rest, new Set(['-I', '-M', '-m']))[0];
  if (!script || script === '-') return undefined;
  return { action: 'runScript', target: basenameRemotePath(script) || script };
}

function swiftCompilerIntent(rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'Swift' };
  const source = rest.find((token) => token.toLowerCase().endsWith('.swift'));
  if (!source) return undefined;
  const target = basenameRemotePath(source) || source;
  if (rest.includes('-typecheck')) return { action: 'typecheck', target };
  if (rest.includes('-parse')) return { action: 'checkSyntax', target };
  return { action: 'build', target };
}

function swiftIntent(rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'Swift' };
  if (rest.includes('-e')) return { action: 'runSwiftScript' };
  const script = rest.find((token) => token.toLowerCase().endsWith('.swift'));
  return script ? { action: 'runScript', target: basenameRemotePath(script) || script } : undefined;
}

function xcrunIntent(rest: string[]): CommandIntent | undefined {
  const command = cliSubcommand(rest, new Set(['--sdk', '--toolchain']));
  if (!command) return undefined;
  if (command.name === 'swiftc') return swiftCompilerIntent(command.args);
  if (command.name === 'swift') return swiftIntent(command.args);
  if (command.name === 'simctl' && command.args[0] === 'list') {
    return { action: 'inspectEnvironment' };
  }
  return undefined;
}

function plutilIntent(rest: string[]): CommandIntent | undefined {
  if (rest.includes('-p')) return { action: 'inspect' };
  if (rest.includes('-lint')) return { action: 'checkSyntax' };
  return undefined;
}

const JQ_VALUE_FLAGS = new Set(['-L', '--indent', '-f', '--from-file']);
const JQ_TWO_VALUE_FLAGS = new Set(['--arg', '--argjson', '--slurpfile', '--rawfile', '--argfile']);

function jqIntent(rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'jq' };
  if (rest.includes('-h') || rest.includes('--help')) return undefined;
  if (rest.some((token) => JQ_TWO_VALUE_FLAGS.has(token))) return { action: 'parseJson' };
  const files = positionals(rest, JQ_VALUE_FLAGS);
  const filterComesFromFile = rest.includes('-f') || rest.includes('--from-file');
  const input = filterComesFromFile ? files[0] : files[1];
  return {
    action: 'parseJson',
    ...(input ? { target: basenameRemotePath(input) || input } : {}),
  };
}

function countIntent(rest: string[]): CommandIntent | undefined {
  if (rest.includes('--help')) return undefined;
  if (isVersionRequest(rest)) return { action: 'showVersion', target: 'wc' };
  const files = positionals(rest, new Set(['--files0-from']));
  const target = files[0];
  return {
    action: 'count',
    ...(target ? { target: basenameRemotePath(target) || target } : {}),
  };
}

function dateIntent(rest: string[]): CommandIntent | undefined {
  if (
    rest.every(
      (token) =>
        token === '-u' ||
        token === '--utc' ||
        token === '--universal' ||
        token === '-R' ||
        token === '--rfc-email' ||
        token.startsWith('+'),
    )
  ) {
    return { action: 'showDateTime' };
  }
  return undefined;
}

function locateCommandIntent(rest: string[]): CommandIntent | undefined {
  if (rest.length < 2 || (rest[0] !== '-v' && rest[0] !== '-V')) return undefined;
  const targets = rest.slice(1).filter((token) => token && !token.startsWith('-'));
  return targets[0] ? { action: 'locateCommand', target: targets.join(' ') } : undefined;
}

function lsofIntent(rest: string[]): CommandIntent {
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '-i') {
      const target = rest[index + 1];
      return { action: 'inspectPorts', ...(target && !target.startsWith('-') ? { target } : {}) };
    }
    if (token.startsWith('-i') && token.length > 2) {
      return { action: 'inspectPorts', target: token.slice(2) };
    }
  }
  return { action: 'inspectProcesses' };
}

const SQLITE_VALUE_FLAGS = new Set(['-separator', '-newline', '-vfs']);
const SQLITE_UNSAFE_OPTIONS = ['-cmd', '-init'];
const SQLITE_MUTATING_SQL = /\b(?:insert|update|delete|replace|create|drop|alter|vacuum|attach|detach|reindex|load_extension|writefile)\b/i;
const SQLITE_READ_ONLY_DOT_COMMANDS = new Set([
  '.tables', '.schema', '.indexes', '.databases', '.dbinfo', '.show', '.headers', '.mode', '.width',
]);

function sqliteIntent(rest: string[]): CommandIntent | undefined {
  if (rest.some((token) => SQLITE_UNSAFE_OPTIONS.some((flag) => token === flag || token.startsWith(`${flag}=`)))) {
    return undefined;
  }
  const pos = positionals(rest, SQLITE_VALUE_FLAGS);
  const database = pos[0];
  if (!database) return undefined;
  if (!rest.includes('-readonly') && !/[?&]mode=ro(?:&|$)/i.test(database)) return undefined;
  const statements = pos.slice(1);
  if (
    statements.some((statement) => {
      const trimmed = statement.trim();
      if (!trimmed.startsWith('.')) return false;
      return !SQLITE_READ_ONLY_DOT_COMMANDS.has(trimmed.split(/\s+/, 1)[0]);
    }) ||
    SQLITE_MUTATING_SQL.test(statements.join(' '))
  ) {
    return undefined;
  }
  return { action: 'queryDatabase', target: basenameRemotePath(database) || database };
}

interface CliSubcommand {
  name: string;
  args: string[];
}

function cliSubcommand(tokens: string[], valueFlags: Set<string>): CliSubcommand | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--') return undefined;
    if (token.startsWith('-') && token.length > 1) {
      if (valueFlags.has(token)) index += 1;
      continue;
    }
    return { name: token.toLowerCase(), args: tokens.slice(index + 1) };
  }
  return undefined;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env',
]);

function hasGitOutputFileFlag(args: string[]): boolean {
  return args.some((token) => token === '--output' || token.startsWith('--output='));
}

const GIT_BRANCH_MUTATING_FLAGS = [
  '-d', '-D', '-m', '-M', '-c', '-C', '-f', '-u',
  '--delete', '--move', '--copy', '--force', '--edit-description', '--set-upstream-to', '--unset-upstream',
];

function gitBranchIsReadOnly(args: string[]): boolean {
  if (
    args.some((token) =>
      GIT_BRANCH_MUTATING_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`)) ||
      (/^-[^-]/.test(token) && /[dDmMcCfu]/.test(token.slice(1))),
    )
  ) {
    return false;
  }
  if (args.includes('--list')) return true;
  const valueFlags = new Set([
    '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format',
  ]);
  return positionals(args, valueFlags).length === 0;
}

function gitRemoteIsReadOnly(args: string[]): boolean {
  const operation = cliSubcommand(args, new Set([]));
  return operation === undefined || operation.name === 'show' || operation.name === 'get-url';
}

function gitGrepIsReadOnly(args: string[]): boolean {
  return !args.some(
    (token) => token.startsWith('-O') || token.startsWith('--open-files-in-pager'),
  );
}

function gitRebaseInvokesShell(args: string[]): boolean {
  for (const token of args) {
    if (token === '--') return false;
    if (
      token === '--exec' ||
      token.startsWith('--exec=') ||
      token === '-x' ||
      token.startsWith('-x')
    ) {
      return true;
    }
  }
  return false;
}

function gitSubmoduleInvokesShell(args: string[]): boolean {
  return cliSubcommand(args, new Set([]))?.name === 'foreach';
}

function gitIntent(rest: string[]): CommandIntent | undefined {
  const subcommand = cliSubcommand(rest, GIT_GLOBAL_VALUE_FLAGS);
  if (!subcommand) return undefined;

  switch (subcommand.name) {
    case 'status':
      return { action: 'gitStatus' };
    case 'diff':
      return hasGitOutputFileFlag(subcommand.args) ? undefined : { action: 'gitDiff' };
    case 'log':
      return hasGitOutputFileFlag(subcommand.args) ? undefined : { action: 'gitLog' };
    case 'show':
      return hasGitOutputFileFlag(subcommand.args) ? undefined : { action: 'gitShow' };
    case 'add':
      return { action: 'gitAdd' };
    case 'commit':
      return subcommand.args.includes('--amend') ? undefined : { action: 'gitCommit' };
    case 'fetch':
      return { action: 'gitFetch' };
    case 'pull':
      return { action: 'gitPull' };
    case 'push':
      if (
        subcommand.args.some(
          (token) =>
            token === '-f' ||
            token === '--force' ||
            token.startsWith('--force=') ||
            token.startsWith('--force-with-lease') ||
            token === '-d' ||
            token === '--delete' ||
            token === '--mirror' ||
            token === '--prune',
        )
      ) {
        return undefined;
      }
      return { action: 'gitPush' };
    case 'rebase':
      return gitRebaseInvokesShell(subcommand.args) ? undefined : { action: 'gitRebase' };
    case 'merge':
      return { action: 'gitMerge' };
    case 'cherry-pick':
      return { action: 'gitCherryPick' };
    case 'stash':
      return { action: 'gitStash' };
    case 'restore':
      return { action: 'gitRestore' };
    case 'submodule':
      return gitSubmoduleInvokesShell(subcommand.args) ? undefined : { action: 'gitSubmodule' };
    case 'remote':
      return gitRemoteIsReadOnly(subcommand.args) ? { action: 'gitRemote' } : undefined;
    case 'rev-parse':
      return { action: 'gitRevParse' };
    case 'branch':
      return gitBranchIsReadOnly(subcommand.args) ? { action: 'gitBranch' } : undefined;
    case 'grep':
      return gitGrepIsReadOnly(subcommand.args) ? { action: 'gitGrep' } : undefined;
    case 'merge-base':
      return { action: 'gitMergeBase' };
    case 'ls-files':
      return { action: 'gitLsFiles' };
    case 'rev-list':
      return { action: 'gitRevList' };
    case 'ls-remote':
      return subcommand.args.some((token) => token === '-u' || token.startsWith('--upload-pack'))
        ? undefined
        : { action: 'gitLsRemote' };
    case 'worktree': {
      const worktree = cliSubcommand(subcommand.args, new Set([]));
      switch (worktree?.name) {
        case 'list':
          return { action: 'gitWorktreeList' };
        case 'add':
          return { action: 'gitWorktreeAdd' };
        case 'remove':
          return { action: 'gitWorktreeRemove' };
        case 'move':
          return { action: 'gitWorktreeMove' };
        case 'prune':
          return { action: 'gitWorktreePrune' };
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

const GH_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);

const GH_PR_ACTIONS: Readonly<Record<string, CommandIntentAction>> = {
  list: 'ghPrList',
  view: 'ghPrView',
  checks: 'ghPrChecks',
  status: 'ghPrStatus',
  diff: 'ghPrDiff',
  create: 'ghPrCreate',
  edit: 'ghPrEdit',
  comment: 'ghPrComment',
  review: 'ghPrReview',
  merge: 'ghPrMerge',
  close: 'ghPrClose',
  reopen: 'ghPrReopen',
  checkout: 'ghPrCheckout',
};

const GH_ISSUE_ACTIONS: Readonly<Record<string, CommandIntentAction>> = {
  list: 'ghIssueList',
  view: 'ghIssueView',
  status: 'ghIssueStatus',
  create: 'ghIssueCreate',
  edit: 'ghIssueEdit',
  comment: 'ghIssueComment',
  close: 'ghIssueClose',
  reopen: 'ghIssueReopen',
};

const GH_AUTH_ACTIONS: Readonly<Record<string, CommandIntentAction>> = {
  status: 'ghAuthStatus',
  login: 'ghAuthLogin',
  logout: 'ghAuthLogout',
  refresh: 'ghAuthRefresh',
  switch: 'ghAuthSwitch',
};

const GH_RUN_ACTIONS: Readonly<Record<string, CommandIntentAction>> = {
  list: 'ghRunList',
  view: 'ghRunView',
  watch: 'ghRunWatch',
};

const GH_SEARCH_GROUPS = new Set(['code', 'commits', 'issues', 'prs', 'repos']);

function githubCliIntent(rest: string[]): CommandIntent | undefined {
  const group = cliSubcommand(rest, GH_GLOBAL_VALUE_FLAGS);
  if (!group) return undefined;
  if (group.name === 'api') return githubApiIntent(group.args);

  const operationCommand = cliSubcommand(group.args, GH_GLOBAL_VALUE_FLAGS);
  const operation = operationCommand?.name;
  if (!operation) return undefined;
  switch (group.name) {
    case 'pr':
      return GH_PR_ACTIONS[operation] ? { action: GH_PR_ACTIONS[operation] } : undefined;
    case 'issue':
      return GH_ISSUE_ACTIONS[operation] ? { action: GH_ISSUE_ACTIONS[operation] } : undefined;
    case 'auth':
      return GH_AUTH_ACTIONS[operation] ? { action: GH_AUTH_ACTIONS[operation] } : undefined;
    case 'run':
      return GH_RUN_ACTIONS[operation] ? { action: GH_RUN_ACTIONS[operation] } : undefined;
    case 'search':
      return GH_SEARCH_GROUPS.has(operation) ? { action: 'ghSearch' } : undefined;
    case 'repo':
      if (operation === 'list') return { action: 'ghRepoList' };
      if (operation === 'view') {
        const target = positionals(operationCommand?.args ?? [], GH_GLOBAL_VALUE_FLAGS)[0];
        return { action: 'ghRepoView', ...(target ? { target } : {}) };
      }
      return undefined;
    default:
      return undefined;
  }
}

function readCliOptionValue(tokens: string[], short: string, long: string): string | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === short || token === long) return tokens[index + 1];
    if (token.startsWith(`${long}=`)) return token.slice(long.length + 1);
    if (token.startsWith(short) && token.length > short.length) return token.slice(short.length);
  }
  return undefined;
}

function collectGithubApiFields(tokens: string[]): string[] {
  const fields: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '-f' || token === '-F' || token === '--raw-field' || token === '--field') {
      if (tokens[index + 1] !== undefined) fields.push(tokens[index + 1]);
      index += 1;
      continue;
    }
    for (const flag of ['--raw-field=', '--field=', '-f', '-F']) {
      if (token.startsWith(flag) && token.length > flag.length) {
        fields.push(token.slice(flag.length));
        break;
      }
    }
  }
  return fields;
}

const GH_API_VALUE_FLAGS = new Set([
  '-H', '--header', '--hostname', '--input', '-q', '--jq', '-X', '--method',
  '-f', '--raw-field', '-F', '--field', '-t', '--template', '--cache',
]);

function githubApiIntent(args: string[]): CommandIntent {
  const method = readCliOptionValue(args, '-X', '--method')?.toUpperCase();
  const hasInput = args.some((token) => token === '--input' || token.startsWith('--input='));
  const fields = collectGithubApiFields(args);
  const endpoint = positionals(args, GH_API_VALUE_FLAGS)[0]?.toLowerCase();

  if (hasInput && (method === undefined || endpoint === 'graphql')) return { action: 'ghApiCall' };

  if (endpoint === 'graphql') {
    const queryField = fields.find((field) => field.startsWith('query='));
    const operation = queryField?.slice('query='.length).trim();
    if (operation && /^mutation\b/i.test(operation)) return { action: 'ghApiMutation' };
    if (operation && /^(?:query\b|\{)/i.test(operation)) return { action: 'ghApiQuery' };
    if (method === undefined) return { action: 'ghApiCall' };
  }

  if (method === 'GET' || method === 'HEAD') return { action: 'ghApiQuery' };
  if (method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return { action: 'ghApiMutation' };
  }
  if (method !== undefined) return { action: 'ghApiCall' };
  if (!endpoint) return { action: 'ghApiCall' };
  if (fields.length > 0) return { action: 'ghApiMutation' };
  return { action: 'ghApiQuery' };
}

const GREP_VALUE_FLAGS = new Set([
  '-A', '-B', '-C', '-m', '-d', '-g', '-t', '-T', '-f',
  '--type', '--glob', '--include', '--exclude', '--exclude-dir', '--max-count', '--context',
]);

function grepIntent(rest: string[]): CommandIntent | undefined {
  if (rest.some((token) => token.startsWith('--pre'))) return undefined;
  if (rest.includes('--files')) {
    const pos = positionals(rest, new Set([...GREP_VALUE_FLAGS, '-e', '--regexp']));
    return { action: 'list', ...(pos[0] ? { target: pos[0] } : {}) };
  }
  if (
    rest.some(
      (token) =>
        token === '--file' ||
        token.startsWith('--file=') ||
        token.startsWith('-f') ||
        (/^-[a-zA-Z]/.test(token) &&
          !token.startsWith('--') &&
          !token.startsWith('-e') &&
          token.includes('f')),
    )
  ) {
    return undefined;
  }
  let pattern: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '-e' || token === '--regexp') {
      pattern = rest[index + 1];
      break;
    }
    if (token.startsWith('--regexp=')) {
      pattern = token.slice('--regexp='.length);
      break;
    }
    if (token.startsWith('-e') && token.length > 2 && token !== '-e') {
      pattern = token.slice(2);
      break;
    }
  }
  const pos = positionals(rest, new Set([...GREP_VALUE_FLAGS, '-e', '--regexp']));
  pattern ??= pos[0];
  if (!pattern) return undefined;
  const path = pattern === pos[0] ? pos[1] : pos[0];
  return { action: 'search', target: pattern, ...(path ? { path } : {}) };
}

const PM_VALUE_FLAGS = new Set(['--filter', '-F', '--dir', '-C', '--cwd', '--prefix']);

const PACKAGE_MANAGER_BUILTINS = new Set([
  'access', 'add', 'allow-builds', 'approve-builds', 'audit', 'bin', 'bugs', 'cache', 'catalog', 'ci',
  'completion', 'config', 'constraints', 'create', 'dedupe', 'delete', 'deploy', 'deprecate', 'diff',
  'dist-tag', 'dlx', 'doctor', 'docs', 'edit', 'env', 'exec', 'explain', 'explore', 'fetch', 'find-dupes',
  'fund', 'get', 'help', 'help-search', 'hook', 'ignored-builds', 'import', 'info', 'init', 'install',
  'install-ci-test', 'install-test', 'i', 'link', 'list', 'licenses', 'login', 'logout', 'ls', 'node',
  'npm', 'org', 'outdated', 'owner', 'pack', 'patch', 'patch-commit', 'ping', 'pkg', 'plugin', 'pm',
  'prefix', 'profile', 'prune', 'publish', 'query', 'rebuild', 'remove', 'repo', 'root', 'run', 'sbom',
  'search', 'self-update', 'server', 'set', 'setup', 'shrinkwrap', 'stage', 'star', 'stars', 'store',
  'team', 'token', 'uninstall', 'unlink', 'unplug', 'unpublish', 'update', 'up', 'upgrade-interactive',
  'version', 'view', 'whoami', 'why', 'workspace', 'workspaces', 'x',
]);

function packageManagerIntent(manager: string, rest: string[]): CommandIntent | undefined {
  if (isVersionRequest(rest)) return { action: 'showVersion', target: manager };
  const pos = positionals(rest, PM_VALUE_FLAGS);
  const sub = pos[0];
  if (!sub) return undefined;
  switch (sub) {
    case 'install':
    case 'i':
    case 'ci': {
      const pkgs = pos.slice(1).join(' ');
      return { action: 'install', ...(pkgs ? { target: pkgs } : {}) };
    }
    case 'add': {
      const pkgs = pos.slice(1).join(' ');
      return { action: 'install', ...(pkgs ? { target: pkgs } : {}) };
    }
    case 'run': {
      if (!pos[1]) return undefined;
      if (hasMutatingForwardedArg(argsAfter(rest, pos[1]))) return undefined;
      return scriptIntent(pos[1]) ?? { action: 'runScript', target: pos[1] };
    }
    case 'test':
      if (hasMutatingForwardedArg(argsAfter(rest, sub))) return undefined;
      return { action: 'test' };
    case 'exec':
    case 'dlx':
      return pos[1] ? toolBinaryIntent(pos[1], argsAfter(rest, pos[1])) : undefined;
    default: {
      const forwarded = argsAfter(rest, sub);
      const script = scriptIntent(sub);
      if (script) return hasMutatingForwardedArg(forwarded) ? undefined : script;
      const tool = toolBinaryIntent(sub, forwarded);
      if (tool) return tool;
      if (KNOWN_TOOL_BINARIES.has(binaryName(sub))) return undefined;
      return PACKAGE_MANAGER_BUILTINS.has(sub)
        ? undefined
        : { action: 'runScript', target: sub };
    }
  }
}

function hasMutatingForwardedArg(args: string[]): boolean {
  return args.some(
    (token) => token === '--fix' || token.startsWith('--fix=') || token === '-u' || token.startsWith('--update'),
  );
}

function argsAfter(rest: string[], anchor: string): string[] {
  return rest.slice(rest.indexOf(anchor) + 1);
}

function scriptIntent(script: string): CommandIntent | undefined {
  if (/^test([:.-]|$)/.test(script)) return { action: 'test' };
  if (/^build([:.-]|$)/.test(script)) return { action: 'build' };
  if (/^lint([:.-]|$)/.test(script)) return { action: 'lint' };
  if (/^typecheck([:.-]|$)/.test(script)) return { action: 'typecheck' };
  return undefined;
}

const KNOWN_TOOL_BINARIES = new Set([
  'vitest', 'jest', 'pytest', 'eslint', 'tsc', 'prettier', 'node',
]);

function toolBinaryIntent(bin: string | undefined, args: string[] = []): CommandIntent | undefined {
  if (!bin) return undefined;
  switch (binaryName(bin)) {
    case 'vitest':
    case 'jest':
    case 'pytest':
      if (args.some((token) => token === '-u' || token.startsWith('--update'))) return undefined;
      return { action: 'test' };
    case 'eslint':
      if (args.some((token) => token === '--fix' || token.startsWith('--fix='))) return undefined;
      return { action: 'lint' };
    case 'tsc': {
      const idx = args.indexOf('--noEmit');
      if (idx === -1) return undefined;
      if ((args[idx + 1] ?? '').toLowerCase() === 'false') return undefined;
      return { action: 'typecheck' };
    }
    case 'prettier':
      if (args.includes('--check') || args.includes('-c')) return { action: 'checkFormatting' };
      return undefined;
    case 'node':
      return nodeIntent(args);
    default:
      return undefined;
  }
}

function cargoIntent(sub: string | undefined, args: string[] = []): CommandIntent | undefined {
  switch (sub) {
    case 'test':
      return args.includes('--no-run') ? undefined : { action: 'test' };
    case 'build':
      return { action: 'build' };
    case 'check':
      return { action: 'typecheck' };
    case 'clippy':
      return args.includes('--fix') ? undefined : { action: 'lint' };
    case 'add':
      return { action: 'install' };
    default:
      return undefined;
  }
}

const SED_PRINT_ONLY_SCRIPT = /^[0-9,$;~\s]*p$/;

function sedTokensAreReadOnly(rest: string[]): boolean {
  if (!rest.includes('-n')) return false;
  if (rest.some((token) => token.startsWith('-i') || token === '--in-place' || token.startsWith('--in-place='))) {
    return false;
  }
  if (rest.some((token) => token.startsWith('-f') || token === '--file' || token.startsWith('--file='))) {
    return false;
  }
  const expressionFlags = rest.filter((token) => token === '-e' || token === '--expression');
  if (expressionFlags.length > 1) return false;
  const eIndex = rest.findIndex((token) => token === '-e' || token === '--expression');
  const script = eIndex >= 0 ? rest[eIndex + 1] : positionals(rest, new Set([]))[0];
  return script !== undefined && SED_PRINT_ONLY_SCRIPT.test(script);
}

function sedPipelineFilterIsReadOnly(rest: string[]): boolean {
  if (!sedTokensAreReadOnly(rest)) return false;
  const usesExpressionFlag = rest.some((token) => token === '-e' || token === '--expression');
  const pos = positionals(rest, new Set(['-e', '--expression']));
  return usesExpressionFlag ? pos.length === 0 : pos.length === 1;
}

function isKnownReadCommand(command: string | undefined): boolean {
  if (!command) return false;
  const argv = analyzeCommandShape(command);
  if (!argv || argv.length === 0) return false;
  const bin = binaryName(argv[0]);
  if (!READ_COMMAND_BINS.has(bin)) return false;
  if (bin === 'sed') return sedTokensAreReadOnly(argv.slice(1));
  if ((bin === 'less' || bin === 'more') && argv.slice(1).some((token) => token.startsWith('+'))) {
    return false;
  }
  return true;
}

function searchCommandHasSideEffects(command: string | undefined): boolean {
  if (!command) return false;
  const argv = analyzeCommandShape(command);
  if (!argv || argv.length === 0) return true;
  const bin = binaryName(argv[0]);
  const rest = argv.slice(1);
  if (bin === 'find') return rest.some((token) => FIND_DESTRUCTIVE_FLAGS.has(token));
  if (bin === 'fd') return rest.some((token) => hasFdExecFlag(token));
  if (bin === 'rg' || bin === 'grep' || bin === 'egrep' || bin === 'fgrep' || bin === 'ag') {
    return rest.some((token) => token.startsWith('--pre'));
  }
  if (bin === 'tree') return rest.some((token) => token.startsWith('-') && /[oR]/.test(token));
  return false;
}

function hasFdExecFlag(token: string): boolean {
  if (token.startsWith('--exec')) return true;
  return /^-[a-zA-Z]/.test(token) && !token.startsWith('--') && /[xX]/.test(token);
}

function splitTopLevel(input: string, separators: string[]): string[] | undefined {
  const segments: string[] = [];
  const allowDoublePipe = separators.includes('||');
  const len = input.length;
  let segStart = 0;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < len; index += 1) {
    const ch = input[index];
    if (quote) {
      if (ch === quote && (quote !== '"' || input[index - 1] !== '\\')) quote = null;
      continue;
    }
    if (ch === '\\' && index + 1 < len) {
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '|' && input[index + 1] === '|' && !allowDoublePipe) return undefined;
    if (ch !== '&' && ch !== '|' && ch !== ';' && ch !== '\n') continue;
    let matched: string | undefined;
    for (let s = 0; s < separators.length; s += 1) {
      const sep = separators[s];
      if (sep[0] === ch && (sep.length === 1 || input[index + 1] === sep[1])) {
        matched = sep;
        break;
      }
    }
    if (!matched) continue;
    if (
      matched === '&' &&
      ((index > 0 && input[index - 1] === '>') || input[index + 1] === '>')
    ) {
      continue;
    }
    const piece = input.slice(segStart, index).trim();
    if (piece.length > 0) segments.push(piece);
    index += matched.length - 1;
    segStart = index + 1;
  }
  if (quote) return undefined;
  const tail = input.slice(segStart).trim();
  if (tail.length > 0) segments.push(tail);
  return segments;
}

function tokenize(input: string): ShellWord[] | undefined {
  const tokens: ShellWord[] = [];
  let current = '';
  let hasToken = false;
  let unquotedMeta = false;
  let hasQuoted = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === '\\' && input[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      hasQuoted = true;
      continue;
    }
    if (ch === '\\' && input[index + 1] !== undefined) {
      const escaped = input[index + 1];
      if (/\s|["'\\<>();&|]/.test(escaped)) {
        current += escaped;
        hasToken = true;
        index += 1;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      if (hasToken) tokens.push({ text: current, unquotedMeta, hasQuoted });
      current = '';
      hasToken = false;
      unquotedMeta = false;
      hasQuoted = false;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '(') unquotedMeta = true;
    current += ch;
    hasToken = true;
  }
  if (quote) return undefined;
  if (hasToken) tokens.push({ text: current, unquotedMeta, hasQuoted });
  return tokens;
}

function stripPrefixTokens(words: ShellWord[]): string[] | undefined {
  let start = 0;
  while (
    start < words.length &&
    !words[start].unquotedMeta &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start].text) || words[start].text === 'sudo')
  ) {
    start += 1;
  }
  if (words[start]?.text === 'env' && !words[start].unquotedMeta) {
    start += 1;
    while (start < words.length) {
      const word = words[start];
      if (word.unquotedMeta) return undefined;
      const token = word.text;
      if (token === '--') {
        start += 1;
        break;
      }
      if (token === '-u' || token === '--unset' || token === '-C' || token === '--chdir') {
        const value = words[start + 1];
        if (!value || value.unquotedMeta) return undefined;
        start += 2;
        continue;
      }
      if (
        token === '-i' || token === '--ignore-environment' || token === '-0' || token === '--null' ||
        token === '-v' || token === '--debug' || token.startsWith('--unset=') ||
        token.startsWith('--chdir=') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
      ) {
        start += 1;
        continue;
      }
      if (token.startsWith('-')) return undefined;
      break;
    }
  }
  const out: string[] = [];
  for (let index = start; index < words.length; index += 1) {
    const word = words[index];
    if (!word.unquotedMeta) {
      out.push(word.text);
      continue;
    }
    const token = word.text;
    if (word.hasQuoted) return undefined;
    if (token.includes('<(') || token.includes('>(') || token.includes('=(')) return undefined;
    if (token.includes('<>')) return undefined;
    if (token === '<') {
      const target = words[index + 1];
      index += 1;
      if (target?.unquotedMeta) return undefined;
      continue;
    }
    if (token.startsWith('<') && !token.slice(1).includes('<') && !token.slice(1).includes('>')) {
      continue;
    }
    const redirect = token.match(/^(?:\d?|&)(>>?)(.*)$/);
    if (redirect) {
      const targetWord = redirect[2] === '' ? words[index + 1] : undefined;
      const target = redirect[2] !== '' ? redirect[2] : targetWord?.text ?? '';
      if (redirect[2] === '') index += 1;
      if (
        !targetWord?.hasQuoted &&
        (target === '/dev/null' || /^&(\d+|-)$/.test(target))
      ) {
        continue;
      }
      return undefined;
    }
    return undefined;
  }
  return out;
}

function positionals(tokens: string[], valueFlags: Set<string>): string[] {
  const out: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--') {
      out.push(...tokens.slice(index + 1));
      break;
    }
    if (token.startsWith('-') && token.length > 1) {
      if (valueFlags.has(token)) index += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

function binaryName(token: string): string {
  const base = basenameRemotePath(token) || token;
  return base.toLowerCase();
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
