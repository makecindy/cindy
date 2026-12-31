type OptionKind = 'flag' | 'value' | 'write' | 'optional' | 'optional-write' | 'shell-text';

type WrapperOptionSpec = {
  kinds: Readonly<Record<string, OptionKind>>;
  long: Readonly<Record<string, string>>;
};

type ScannedToken = {
  ids: string[];
  writes: string[];
  shellText: string | null;
  consumesNext: boolean;
  unresolved: boolean;
};

export type WrapperWrites = {
  targets: string[];
  unresolved: boolean;
  shellText: string | null;
  flockCommandOffset?: number;
  scriptFileBeforeCommand?: boolean;
};

function optionKinds(letters: Partial<Record<OptionKind, string>>): Record<string, OptionKind> {
  return Object.fromEntries((Object.entries(letters) as [OptionKind, string][])
    .flatMap(([kind, ids]) => ids.split(' ').map((id) => [id, kind] as const)));
}

const TIME_OPTIONS: WrapperOptionSpec = {
  kinds: optionKinds({ flag: 'a h l p q v V', value: 'f', write: 'o' }),
  long: {
    append: 'a', format: 'f', help: 'h', output: 'o', portability: 'p', quiet: 'q', verbose: 'v', version: 'V',
  },
};

const SCRIPT_OPTIONS: WrapperOptionSpec = {
  kinds: optionKinds({
    flag: 'a d e f F h k p q r V w force',
    value: 'E m o',
    write: 'B I O T',
    'shell-text': 'c',
    'optional-write': 't',
  }),
  long: {
    append: 'a', command: 'c', echo: 'E', flush: 'f', force: 'force', help: 'h', 'log-in': 'I', 'log-io': 'B',
    'log-out': 'O', 'log-timing': 'T', 'logging-format': 'm', 'output-limit': 'o', quiet: 'q', return: 'e',
    timing: 't', version: 'V',
  },
};

const WATCH_OPTIONS: WrapperOptionSpec = {
  kinds: optionKinds({ flag: 'b c C e f g h p r t v w x', value: 'n q', write: 's', optional: 'd' }),
  long: {
    beep: 'b', chgexit: 'g', color: 'c', differences: 'd', equexit: 'q', errexit: 'e', exec: 'x', follow: 'f',
    help: 'h', interval: 'n', 'no-color': 'C', 'no-rerun': 'r', 'no-title': 't', 'no-wrap': 'w', precise: 'p',
    shotsdir: 's', version: 'v',
  },
};

const UNSHARE_OPTIONS: WrapperOptionSpec = {
  kinds: optionKinds({
    flag: 'c C f h i m n p r T u U V flag',
    value: 'G l R S w value',
    optional: 'optional',
    'optional-write': 'namespace',
  }),
  long: {
    boottime: 'value', cgroup: 'namespace', 'clear-env': 'flag', fork: 'flag', 'forward-signals': 'flag',
    help: 'flag', ipc: 'namespace', 'keep-caps': 'flag', 'kill-child': 'optional', 'load-interp': 'value',
    'map-auto': 'flag', 'map-current-user': 'flag', 'map-group': 'value', 'map-groups': 'value',
    'map-root-user': 'flag', 'map-subids': 'flag', 'map-user': 'value', 'map-users': 'value', monotonic: 'value',
    mount: 'namespace', 'mount-binfmt': 'optional', 'mount-proc': 'optional', net: 'namespace', owner: 'value',
    pid: 'namespace', propagation: 'value', root: 'value', setgid: 'value', setgroups: 'value', setuid: 'value',
    time: 'namespace', user: 'namespace', uts: 'namespace', version: 'flag', wd: 'value', 'whitelist-env': 'value',
  },
};

const FLOCK_OPTIONS: WrapperOptionSpec = {
  kinds: optionKinds({ flag: 'e F h n o s u V x fcntl verbose', value: 'E w fd start length' }),
  long: {
    close: 'o', 'conflict-exit-code': 'E', exclusive: 'x', fcntl: 'fcntl', help: 'h', nb: 'n', 'no-fork': 'F',
    fd: 'fd', start: 'start', length: 'length',
    nonblocking: 'n', shared: 's', timeout: 'w', unlock: 'u', verbose: 'verbose', version: 'V', wait: 'w',
  },
};

const SG_OPTIONS: WrapperOptionSpec = { kinds: optionKinds({ flag: 'l' }), long: {} };

const DISCARDING_DEVICE = /^\/dev\/(?:null|zero|full|random|urandom|tty)$/;
const HARMLESS_REDIRECTION = /^(?:\d*|&)>{1,2}(?:\/dev\/(?:null|zero|full|random|urandom|tty)|&(?:\d+|-))$/;
const REDIRECTION_OPERATOR = /^(?:\d*|&)>{1,2}$/;
const SCRIPT_DEFAULT_FILE = 'typescript';

function isOptionToken(token: string): boolean {
  return token.length > 1 && token.startsWith('-');
}

function resolveLongOption(name: string, spec: WrapperOptionSpec): string | null {
  if (Object.hasOwn(spec.long, name)) return spec.long[name]!;
  const matches = Object.keys(spec.long).filter((candidate) => candidate.startsWith(name));
  return name.length > 0 && matches.length === 1 ? spec.long[matches[0]!]! : null;
}

function scanOptionToken(token: string, next: string | undefined, spec: WrapperOptionSpec): ScannedToken {
  const scanned: ScannedToken = { ids: [], writes: [], shellText: null, consumesNext: false, unresolved: false };
  const apply = (id: string | null, attached: string | undefined): boolean => {
    const kind = id !== null && Object.hasOwn(spec.kinds, id) ? spec.kinds[id] : undefined;
    if (id === null || kind === undefined) {
      scanned.unresolved = true;
      return true;
    }
    scanned.ids.push(id);
    if (kind === 'flag') return false;
    const optional = kind === 'optional' || kind === 'optional-write';
    if (attached === undefined && !optional) scanned.consumesNext = true;
    const value = attached ?? (optional ? undefined : next);
    if (kind === 'write' && !value) scanned.unresolved = true;
    if (kind === 'shell-text') scanned.shellText = value ?? null;
    if ((kind === 'write' || kind === 'optional-write') && value) scanned.writes.push(value);
    return true;
  };
  if (token.startsWith('--')) {
    const separator = token.indexOf('=');
    const name = token.slice(2, separator < 0 ? undefined : separator);
    apply(resolveLongOption(name, spec), separator < 0 ? undefined : token.slice(separator + 1));
    return scanned;
  }
  for (let index = 1; index < token.length; index += 1) {
    const rest = token.slice(index + 1);
    const id = token[index]!;
    const attached = spec.kinds[id] === 'optional-write' ? rest.replace(/^=/, '') : rest;
    if (apply(id, attached || undefined)) break;
  }
  return scanned;
}

function noWrites(): WrapperWrites {
  return { targets: [], unresolved: false, shellText: null };
}

function scanLeadingOptions(
  args: readonly string[],
  spec: WrapperOptionSpec,
): { writes: WrapperWrites; ids: string[]; operands: readonly string[] } {
  const writes = noWrites();
  const ids: string[] = [];
  let index = 0;
  for (; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--') {
      index += 1;
      break;
    }
    if (!isOptionToken(token)) break;
    if (spec === FLOCK_OPTIONS && (token === '-c' || token === '--command')) break;
    const scanned = scanOptionToken(token, args[index + 1], spec);
    for (const id of scanned.ids) ids.push(id);
    writes.targets.push(...scanned.writes);
    writes.unresolved ||= scanned.unresolved;
    if (scanned.consumesNext) index += 1;
  }
  return { writes, ids, operands: args.slice(index) };
}

function leadingOptionWrites(args: readonly string[], spec: WrapperOptionSpec): WrapperWrites {
  return scanLeadingOptions(args, spec).writes;
}

function joinDecodedTokens(
  raw: readonly string[],
  decoded: ReadonlyArray<string | null> | undefined,
): string {
  if (!decoded || decoded.length !== raw.length) return raw.join(' ');
  const resolved: string[] = [];
  for (const token of decoded) {
    if (token === null) return raw.join(' ');
    resolved.push(token);
  }
  return resolved.join(' ');
}

function watchWrites(
  args: readonly string[],
  decodedArgs?: ReadonlyArray<string | null>,
): WrapperWrites {
  const { writes, ids, operands } = scanLeadingOptions(args, WATCH_OPTIONS);
  if (ids.includes('x')) return { ...writes, shellText: null };
  const offset = args.length - operands.length;
  return { ...writes, shellText: joinDecodedTokens(operands, decodedArgs?.slice(offset)) };
}

function flockWrites(
  args: readonly string[],
  decodedArgs?: ReadonlyArray<string | null>,
): WrapperWrites {
  const { writes, ids, operands } = scanLeadingOptions(args, FLOCK_OPTIONS);
  const commandBeforeLock = !ids.includes('fd') && (operands[0] === '-c' || operands[0] === '--command');
  const command = ids.includes('fd') || commandBeforeLock
    ? operands
    : operands.slice(1);
  const [option, ...text] = command;
  if (commandBeforeLock || ids.some((id) => id === 'fd' || id === 'start' || id === 'length')) {
    writes.unresolved = true;
    writes.flockCommandOffset = args.length - command.length;
  }
  if (option === '-c' || option === '--command') {
    const textOffset = args.length - text.length;
    return { ...writes, shellText: joinDecodedTokens(text, decodedArgs?.slice(textOffset)) };
  }
  return { ...writes, unresolved: writes.unresolved || option?.startsWith('-') === true };
}

function sgWrites(
  args: readonly string[],
  decodedArgs?: ReadonlyArray<string | null>,
): WrapperWrites {
  const filteredArgs: string[] = [];
  const filteredDecoded: Array<string | null> | undefined =
    decodedArgs && decodedArgs.length === args.length ? [] : undefined;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '-') continue;
    filteredArgs.push(args[index]!);
    filteredDecoded?.push(decodedArgs![index]!);
  }
  const { writes, operands: [, ...command] } = scanLeadingOptions(filteredArgs, SG_OPTIONS);
  const offset = filteredArgs.length - command.length;
  const text = joinDecodedTokens(command, filteredDecoded?.slice(offset))
    .replace(/^(?:-c|--command(?=[\s=]))[\s=]?/, '');
  return { ...writes, shellText: text };
}

function scriptWrites(
  args: readonly string[],
  decodedArgs?: ReadonlyArray<string | null>,
): WrapperWrites {
  const alignedDecoded = decodedArgs && decodedArgs.length === args.length ? decodedArgs : undefined;
  const writes = noWrites();
  let operands = 0;
  let fileSlots = 1;
  let commandGiven = false;
  let logGiven = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--') {
      const next = args[index + 1];
      if (operands === 0 && !logGiven && next !== undefined) {
        writes.targets.push(next);
        if (commandGiven) operands += 1;
        else if (index + 2 < args.length) writes.scriptFileBeforeCommand = true;
      }
      if (!commandGiven) {
        writes.shellText = joinDecodedTokens(args.slice(index + 1), alignedDecoded?.slice(index + 1));
      }
      break;
    }
    if (isOptionToken(token)) {
      const scanned = scanOptionToken(token, args[index + 1], SCRIPT_OPTIONS);
      writes.targets.push(...scanned.writes);
      writes.unresolved ||= scanned.unresolved;
      commandGiven ||= scanned.ids.includes('c');
      if (scanned.shellText !== null) {
        let shellText = scanned.shellText;
        if (alignedDecoded) {
          if (scanned.consumesNext) {
            shellText = alignedDecoded[index + 1] ?? shellText;
          } else {
            const decodedToken = alignedDecoded[index];
            if (decodedToken !== null && decodedToken !== undefined) {
              shellText = scanOptionToken(decodedToken, undefined, SCRIPT_OPTIONS).shellText ?? shellText;
            }
          }
        }
        writes.shellText = shellText;
      }
      logGiven ||= scanned.ids.some((id) => id === 'B' || id === 'I' || id === 'O');
      if (token === '-F' || (/^-[^-]*t$/.test(token) && scanned.ids.at(-1) === 't')) fileSlots += 1;
      if (scanned.consumesNext) index += 1;
      continue;
    }
    if (HARMLESS_REDIRECTION.test(token)) continue;
    if (REDIRECTION_OPERATOR.test(token) && DISCARDING_DEVICE.test(args[index + 1] ?? '')) {
      index += 1;
      continue;
    }
    if (operands >= fileSlots && !commandGiven) break;
    operands += 1;
    writes.targets.push(token);
  }
  if (!logGiven && (operands === 0 || (!commandGiven && operands < fileSlots))) {
    writes.targets.push(SCRIPT_DEFAULT_FILE);
  }
  return writes;
}

export function timeOptionConsumesNext(token: string): boolean {
  return isOptionToken(token) && scanOptionToken(token, undefined, TIME_OPTIONS).consumesNext;
}

export function wrapperWrites(
  wrapper: string,
  args: readonly string[],
  decodedArgs?: ReadonlyArray<string | null>,
): WrapperWrites {
  switch (wrapper) {
    case 'time': return leadingOptionWrites(args, TIME_OPTIONS);
    case 'script': return scriptWrites(args, decodedArgs);
    case 'watch': return watchWrites(args, decodedArgs);
    case 'flock': return flockWrites(args, decodedArgs);
    case 'sg': return sgWrites(args, decodedArgs);
    case 'unshare': return leadingOptionWrites(args, UNSHARE_OPTIONS);
    default: return noWrites();
  }
}

export function isDiscardedWrite(target: string): boolean {
  return DISCARDING_DEVICE.test(target);
}

const FLOCK_LEADING_OPTIONS: WrapperOptionSpec = {
  kinds: optionKinds({ flag: 'e F h n o s u V x fcntl verbose', value: 'E w fd length start' }),
  long: {
    close: 'o', 'conflict-exit-code': 'E', exclusive: 'x', fcntl: 'fcntl', fd: 'fd', help: 'h', length: 'length',
    nb: 'n', 'no-fork': 'F', nonblocking: 'n', shared: 's', start: 'start', timeout: 'w', unlock: 'u',
    verbose: 'verbose', version: 'V', wait: 'w',
  },
};

export function wrapperRunsArgumentsDirectly(
  wrapper: string,
  args: readonly string[],
  command: readonly string[],
): boolean {
  if (wrapper !== 'watch' && wrapper !== 'flock') return false;
  const ids = new Set<string>();
  let index = 0;
  while (index < args.length && isOptionToken(args[index]!)) {
    const token = args[index]!;
    index += 1;
    if (token === '--') break;
    const scanned = scanOptionToken(token, args[index], wrapper === 'watch' ? WATCH_OPTIONS : FLOCK_LEADING_OPTIONS);
    if (scanned.unresolved) return false;
    scanned.ids.forEach((id) => ids.add(id));
    if (scanned.consumesNext) index += 1;
  }
  if (wrapper === 'flock' && !ids.has('fd')) index += 1;
  return args.length - index === command.length
    && (wrapper === 'watch' ? ids.has('x') : !isOptionToken(command[0] ?? ''));
}
