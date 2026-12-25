const EXT_RE = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;

const TEMP_DIR_RE = /(^|[\\/])(tmp|temp)([\\/])|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i;

function isPathCandidate(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 3 || s.length > 512) return false;
  if (!EXT_RE.test(s) && !/[\\/]$/.test(s)) return false;
  if (TEMP_DIR_RE.test(s)) return false;
  const isAbs = /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/');
  const hasSep = s.includes('/') || s.includes('\\');
  return isAbs || hasSep;
}

interface CommandPathToken {
  path: string;
  start: number;
  end: number;
}

interface CommandArgument {
  value: string;
  start: number;
  end: number;
}

function extractCommandArguments(text: string, offset = 0): CommandArgument[] {
  const parsed = [...text.matchAll(/'([^'\r\n]*)'|"([^"\r\n]*)"|([^\s]+)/g)].map((match) => {
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    const quoted = match[1] !== undefined || match[2] !== undefined;
    const quoteOffset = quoted ? 1 : 0;
    const start = offset + (match.index ?? 0) + quoteOffset;
    return { value, start, end: start + value.length, quoted };
  });
  const merged: typeof parsed = [];
  for (const argument of parsed) {
    const previous = merged.at(-1);
    const trailingBackslashes = previous?.value.match(/\\+$/)?.[0].length ?? 0;
    if (previous && !previous.quoted && !argument.quoted && trailingBackslashes % 2 === 1) {
      const gap = text.slice(previous.end - offset, argument.start - offset);
      if (/^[ \t]+$/.test(gap)) {
        previous.value = `${previous.value.slice(0, -1)}${gap[0]}${argument.value}`;
        previous.end = argument.end;
        continue;
      }
    }
    merged.push(argument);
  }
  return merged.map(({ value, start, end }) => ({ value, start, end }));
}

const EXPLICIT_OUTPUT_RELATIVE_TOKEN_RE =
  /(?:(?:^|\s)(?:-o|--output(?:-file|-document)?|--outfile)(?:\s+|=)|>{1,2}\s*)([^\s'"<>|?*=]+[\\/][^\s'"<>|?*]*)(?=$|[\s'"<>|;&])/g;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0x1680
  );
}

function isTokenStopChar(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x27 ||
    code === 0x22 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x7c ||
    code === 0x3f ||
    code === 0x2a
  );
}

function isRelativeTokenTrailingBoundary(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x27 ||
    code === 0x22 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x7c
  );
}

function isRelativeTokenLeadingBoundary(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x3d ||
    code === 0x28 ||
    code === 0x2c ||
    code === 0x3e
  );
}

function scanRelativePathTokens(
  command: string,
  onMatch: (raw: string, start: number, end: number) => void,
): void {
  const length = command.length;
  let cursor = 0;
  while (cursor < length) {
    while (cursor < length && isTokenStopChar(command.charCodeAt(cursor))) cursor += 1;
    const runStart = cursor;
    while (cursor < length && !isTokenStopChar(command.charCodeAt(cursor))) cursor += 1;
    const runEnd = cursor;
    if (runEnd - runStart < 2) continue;
    const lastCode = command.charCodeAt(runEnd - 1);
    if (lastCode !== 0x2f && lastCode !== 0x5c) continue;
    if (runEnd < length && !isRelativeTokenTrailingBoundary(command.charCodeAt(runEnd))) continue;
    let matchStart = -1;
    if (runStart === 0 || isRelativeTokenLeadingBoundary(command.charCodeAt(runStart - 1))) {
      matchStart = runStart;
    } else {
      for (let idx = runStart; idx < runEnd - 2; idx += 1) {
        const ch = command.charCodeAt(idx);
        if (ch === 0x3d || ch === 0x28 || ch === 0x2c) {
          matchStart = idx + 1;
          break;
        }
      }
    }
    if (matchStart >= 0) {
      onMatch(command.slice(matchStart, runEnd), matchStart, runEnd);
    }
  }
}

function extractCommandPathTokens(command: string): CommandPathToken[] {
  if (!command) return [];
  const out: CommandPathToken[] = [];
  const quotedRanges: Array<{ start: number; end: number }> = [];
  const push = (raw: string, start: number, end: number): void => {
    const s = raw.trim();
    if (!isPathCandidate(s)) return;
    out.push({ path: s, start, end });
  };
  const scanQuoted = (re: RegExp): void => {
    for (const m of command.matchAll(re)) {
      const raw = m[1] ?? '';
      const matchStart = m.index ?? 0;
      quotedRanges.push({ start: matchStart, end: matchStart + m[0].length });
      push(raw, matchStart + 1, matchStart + 1 + raw.length);
    }
  };
  if (command.includes("'")) scanQuoted(/'([^'\r\n]+)'/g);
  if (command.includes('"')) scanQuoted(/"([^"\r\n]+)"/g);
  const hasQuotedRanges = quotedRanges.length > 0;
  const quotedPrefixMaxEnd: number[] = [];
  if (hasQuotedRanges) {
    quotedRanges.sort((a, b) => a.start - b.start);
    for (const range of quotedRanges) {
      const previous = quotedPrefixMaxEnd.at(-1) ?? -1;
      quotedPrefixMaxEnd.push(Math.max(previous, range.end));
    }
  }
  const insideQuotedRange = (index: number): boolean => {
    if (!hasQuotedRanges) return false;
    let low = 0;
    let high = quotedRanges.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (quotedRanges[mid].start <= index) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found >= 0 && index < quotedPrefixMaxEnd[found];
  };
  const hasSlash = command.includes('/');
  const hasBackslash = command.includes('\\');
  const hasSep = hasSlash || hasBackslash;
  if (hasSep && command.includes(':')) {
    for (const m of command.matchAll(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'"<>|?*]+/g)) {
      const start = m.index ?? 0;
      if (!insideQuotedRange(start)) push(m[0], start, start + m[0].length);
    }
  }
  if (hasSlash) {
    for (const m of command.matchAll(/(?:^|[\s=(,>])(\/[^\s'"<>|?*:]+)/g)) {
      const start = (m.index ?? 0) + m[0].length - m[1].length;
      if (!insideQuotedRange(start)) push(m[1], start, start + m[1].length);
    }
  }
  if (hasSep) {
    scanRelativePathTokens(command, (raw, start, end) => {
      if (!insideQuotedRange(start) && !/^https?:\/\//i.test(raw)) {
        push(raw, start, end);
      }
    });
    for (const m of command.matchAll(EXPLICIT_OUTPUT_RELATIVE_TOKEN_RE)) {
      const raw = m[1] ?? '';
      const start = (m.index ?? 0) + m[0].length - raw.length;
      if (!insideQuotedRange(start) && !/^https?:\/\//i.test(raw)) {
        push(raw, start, start + raw.length);
      }
    }
  }
  if (/\b(?:Copy-Item|Move-Item|copy|move|cp|mv)\b/i.test(command)) {
    for (const token of extractTransferPlainFilenameDestinations(command)) {
      out.push(token);
    }
  }
  if (out.length <= 1) return out;
  const seenRanges = new Set<string>();
  return out
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .filter((token) => {
      const key = `${token.start}:${token.end}:${token.path}`;
      if (seenRanges.has(key)) return false;
      seenRanges.add(key);
      return true;
    });
}

const WRITE_CALL_PREFIX_RE =
  /(?:\.|\b)(?:save|savefig|writeFileSync|writeFile|writeAllText|writeAllBytes|createWriteStream|write_text|write_bytes|to_csv|to_excel|to_json|to_parquet|imwrite|imsave|dump)\s*\(\s*(?:(?:path_or_buf|excel_writer|path|filename|fname|fp|file)\s*=\s*)?(?:[rubf]{0,2})?['"]$/i;
const WRITE_CALL_LATER_KEYWORD_PREFIX_RE =
  /(?:\.|\b)(?:save|savefig|writeFileSync|writeFile|writeAllText|writeAllBytes|createWriteStream|write_text|write_bytes|to_csv|to_excel|to_json|to_parquet|imwrite|imsave|dump)\s*\(\s*[^();\r\n]+,\s*(?:path_or_buf|excel_writer|path|filename|fname|fp|file)\s*=\s*(?:[rubf]{0,2})?['"]$/i;
const OBJECT_FIRST_WRITE_CALL_PREFIX_RE =
  /\b(?:torch\.save|joblib\.dump)\s*\(\s*(?:[^();\r\n]|\([^()]*\))+,\s*(?:[rubf]{0,2})?['"]$/i;
const POWERSHELL_CMDLET_RE = /\b[A-Za-z][A-Za-z0-9]*-[A-Za-z][A-Za-z0-9-]*\b/g;
const POWERSHELL_WRITE_COMMANDS = new Set([
  'out-file',
  'set-content',
  'add-content',
  'export-csv',
  'export-clixml',
  'new-item',
]);
const OUTPUT_OPTION_PREFIX_RE =
  /(?:^|\s)(?:-o|--output(?:-file|-document)?|--outfile)(?:\s+|=)['"]?$/i;
const REDIRECT_PREFIX_RE = /(?:^|[^>])>{1,2}\s*['"]?$/;
const SAVE_COMMAND_PREFIX_RE = /(?:^|[;&|]\s*|\s)save\s+['"]?$/i;
const TEE_COMMAND_PREFIX_RE = /(?:^|[|;&]\s*)tee(?:\.exe)?\b[^|;&\r\n]*['"]?$/i;

function extractTransferPlainFilenameDestinations(command: string): CommandPathToken[] {
  const out: CommandPathToken[] = [];
  const commandRe =
    /\b(Copy-Item|Move-Item|copy|move|cp|mv)\b([^|;\r\n]*?)(?=\|{1,2}|&&|;|\r?$|\n)/gim;
  for (const commandMatch of command.matchAll(commandRe)) {
    const commandName = (commandMatch[1] ?? '').toLowerCase();
    const argsText = commandMatch[2] ?? '';
    const argsStart = (commandMatch.index ?? 0) + commandMatch[0].length - argsText.length;
    const args = extractCommandArguments(argsText, argsStart);
    const isDestinationPath = (value: string): boolean => {
      if (value.length < 3 || value.length > 512) return false;
      if (!EXT_RE.test(value) || TEMP_DIR_RE.test(value) || /[<>|?*]/.test(value)) return false;
      if (!/[\\/]/.test(value)) return true;
      return !/^(?:[\\/]|[A-Za-z]:|~[\\/])/.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
    };
    if (commandName !== 'copy-item' && commandName !== 'move-item') {
      const supportsTargetDirectoryOption = commandName === 'cp' || commandName === 'mv';
      const targetDirectoryOptionIndex = supportsTargetDirectoryOption
        ? args.findIndex((arg) => /^(?:-t|--target-directory(?:=|$))/i.test(arg.value))
        : -1;
      if (targetDirectoryOptionIndex >= 0) {
        const option = args[targetDirectoryOptionIndex];
        const equalsIndex = option.value.indexOf('=');
        const separateDestination = args[targetDirectoryOptionIndex + 1];
        const rawDestination =
          equalsIndex >= 0 ? option.value.slice(equalsIndex + 1) : separateDestination?.value;
        const destinationStart =
          equalsIndex >= 0
            ? option.start + equalsIndex + 1
            : (separateDestination?.start ?? option.end);
        const destination = rawDestination?.replace(/^(['"])(.*)\1$/, '$2');
        if (destination && !TEMP_DIR_RE.test(destination) && !/[<>|?*]/.test(destination)) {
          out.push({
            path: /[\\/]$/.test(destination) ? destination : `${destination}/`,
            start: destinationStart,
            end: destinationStart + destination.length,
          });
        }
        continue;
      }
      const positional = args.filter(
        (arg) =>
          !arg.value.startsWith('-') &&
          !((commandName === 'copy' || commandName === 'move') && /^\/[A-Za-z]+$/.test(arg.value)),
      );
      const destination = positional.length >= 2 ? positional.at(-1) : undefined;
      if (destination && isDestinationPath(destination.value)) {
        out.push({ path: destination.value, start: destination.start, end: destination.end });
      }
      continue;
    }
    const explicitDestinationIndex = args.findIndex((arg) =>
      /^-(?:Destination|LiteralDestination|Target)$/i.test(arg.value),
    );
    if (explicitDestinationIndex >= 0) {
      const destination = args[explicitDestinationIndex + 1];
      if (destination && isDestinationPath(destination.value)) {
        out.push({ path: destination.value, start: destination.start, end: destination.end });
      }
      continue;
    }

    const positional: typeof args = [];
    let namedSource = false;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (!arg.value.startsWith('-')) {
        positional.push(arg);
        continue;
      }
      if (/^-(?:Path|LiteralPath)$/i.test(arg.value)) namedSource = true;
      if (!/^-(?:Force|Recurse|PassThru|Container|Confirm|WhatIf)$/i.test(arg.value)) {
        index += 1;
      }
    }
    const destination = namedSource ? positional[0] : positional[1];
    if (destination && isDestinationPath(destination.value)) {
      out.push({ path: destination.value, start: destination.start, end: destination.end });
    }
  }
  return out;
}


function endsWithPowerShellPathSwitch(command: string, from: number, to: number): boolean {
  let end = to;
  if (end > from && (command[end - 1] === "'" || command[end - 1] === '"')) end -= 1;
  let cursor = end;
  while (cursor > from && /\s/.test(command[cursor - 1])) cursor -= 1;
  if (cursor === end) return false;
  return /-(?:FilePath|LiteralPath|Path)$/i.test(command.slice(Math.max(from, cursor - 12), cursor));
}

function isBlankOrQuote(command: string, from: number, to: number): boolean {
  if (to - from > 256 && /\S/.test(command.slice(from, from + 255))) return false;
  return /^\s*['"]?$/.test(command.slice(from, to));
}

interface PowerShellTailScan {
  terminator: number;
  eventPositions: number[];
  eventDepths: number[];
}

function scanPowerShellTail(command: string, from: number, to: number): PowerShellTailScan {
  const scan: PowerShellTailScan = { terminator: Infinity, eventPositions: [], eventDepths: [] };
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = from; index < to; index += 1) {
    const char = command[index];
    if (char === '`') {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
      scan.eventPositions.push(index);
      scan.eventDepths.push(depth);
      continue;
    }
    if (char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
      scan.eventPositions.push(index);
      scan.eventDepths.push(depth);
      continue;
    }
    if (depth === 0 && (char === ';' || char === '|' || char === '\r' || char === '\n')) {
      scan.terminator = index;
      break;
    }
  }
  return scan;
}

function isTopLevelPowerShellTailAt(scan: PowerShellTailScan, to: number): boolean {
  if (scan.terminator < to) return false;
  let low = 0;
  let high = scan.eventPositions.length - 1;
  let depth = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (scan.eventPositions[mid] < to) {
      depth = scan.eventDepths[mid];
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return depth === 0;
}

interface CommandCmdlet {
  start: number;
  end: number;
  write: boolean;
}

interface CommandSeparator {
  index: number;
  length: number;
}

interface CommandSegmentInfo {
  start: number;
  end: number;
  copyMoveItem: boolean;
  explicitDestination: boolean;
  targetDirectoryTransfer: boolean;
  transferCommand: boolean;
  lastPath: CommandPathToken | undefined;
}

class CommandScanIndex {
  private cmdlets?: CommandCmdlet[];
  private writeCmdlets?: CommandCmdlet[];
  private separators?: CommandSeparator[];
  private readonly segments = new Map<number, CommandSegmentInfo>();
  private readonly tailScans = new Map<number, PowerShellTailScan>();

  constructor(
    readonly command: string,
    private readonly tokens: readonly CommandPathToken[],
  ) {}

  private ensureCmdlets(): void {
    if (this.cmdlets) return;
    const cmdlets: CommandCmdlet[] = [];
    const writeCmdlets: CommandCmdlet[] = [];
    if (this.command.includes('-')) {
      for (const match of this.command.matchAll(POWERSHELL_CMDLET_RE)) {
        const start = match.index ?? 0;
        const cmdlet = {
          start,
          end: start + match[0].length,
          write: POWERSHELL_WRITE_COMMANDS.has(match[0].toLowerCase()),
        };
        cmdlets.push(cmdlet);
        if (cmdlet.write) writeCmdlets.push(cmdlet);
      }
    }
    this.cmdlets = cmdlets;
    this.writeCmdlets = writeCmdlets;
  }

  private ensureSeparators(): CommandSeparator[] {
    if (this.separators) return this.separators;
    const separators: CommandSeparator[] = [];
    const command = this.command;
    for (let index = 0; index < command.length; index += 1) {
      const char = command[index];
      if (char === ';' || char === '\n') separators.push({ index, length: 1 });
      else if ((char === '&' || char === '|') && command[index + 1] === char) {
        separators.push({ index, length: 2 });
      }
    }
    this.separators = separators;
    return separators;
  }

  private static lastEndingBefore(list: readonly CommandCmdlet[], limit: number): CommandCmdlet | undefined {
    let low = 0;
    let high = list.length - 1;
    let found: CommandCmdlet | undefined;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (list[mid].end <= limit) {
        found = list[mid];
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  }

  isPowerShellOutputPosition(tokenStart: number): boolean {
    this.ensureCmdlets();
    const lastWriteCmdlet = CommandScanIndex.lastEndingBefore(this.writeCmdlets!, tokenStart);
    if (!lastWriteCmdlet) return false;
    const lastCmdlet = CommandScanIndex.lastEndingBefore(this.cmdlets!, tokenStart);
    if (!lastCmdlet) return false;
    if (
      endsWithPowerShellPathSwitch(this.command, lastWriteCmdlet.end, tokenStart) &&
      isTopLevelPowerShellTailAt(this.tailScanFrom(lastWriteCmdlet), tokenStart)
    ) {
      return true;
    }
    if (lastCmdlet.start !== lastWriteCmdlet.start) return false;
    return isBlankOrQuote(this.command, lastCmdlet.end, tokenStart);
  }

  private tailScanFrom(writeCmdlet: CommandCmdlet): PowerShellTailScan {
    const cached = this.tailScans.get(writeCmdlet.start);
    if (cached) return cached;
    const writeCmdlets = this.writeCmdlets!;
    const position = writeCmdlets.indexOf(writeCmdlet);
    const next = writeCmdlets[position + 1];
    const scan = scanPowerShellTail(this.command, writeCmdlet.end, next ? next.start : this.command.length);
    this.tailScans.set(writeCmdlet.start, scan);
    return scan;
  }

  tokensWithin(from: number, to: number): CommandPathToken[] {
    let low = 0;
    let high = this.tokens.length - 1;
    let first = this.tokens.length;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.tokens[mid].start >= from) {
        first = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    const out: CommandPathToken[] = [];
    for (let index = first; index < this.tokens.length && this.tokens[index].start < to; index += 1) {
      if (this.tokens[index].end <= to) out.push(this.tokens[index]);
    }
    return out;
  }

  segmentFor(tokenStart: number, tokenEnd: number): CommandSegmentInfo {
    const separators = this.ensureSeparators();
    let low = 0;
    let high = separators.length - 1;
    let previous: CommandSeparator | undefined;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (separators[mid].index < tokenStart) {
        previous = separators[mid];
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const segmentStart = previous ? previous.index + previous.length : 0;
    low = 0;
    high = separators.length - 1;
    let next: CommandSeparator | undefined;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (separators[mid].index >= tokenEnd) {
        next = separators[mid];
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    const segmentEnd = next ? next.index : this.command.length;
    const key = segmentStart * 2 ** 32 + segmentEnd;
    const cached = this.segments.get(key);
    if (cached) return cached;
    const segment = this.command.slice(segmentStart, segmentEnd);
    const trimmed = segment.trim();
    const lastPath = this.tokensWithin(segmentStart, segmentEnd).at(-1);
    const info: CommandSegmentInfo = {
      start: segmentStart,
      end: segmentEnd,
      copyMoveItem: /(?:^|\|\s*)(?:Copy-Item|Move-Item)\b/i.test(trimmed),
      explicitDestination: /-(?:Destination|LiteralDestination|Target)\s+/i.test(segment),
      targetDirectoryTransfer:
        /(?:^|\|\s*)(?:cp|mv)\s+/i.test(trimmed) &&
        /(?:^|\s)(?:-t(?:\s+|$)|--target-directory(?:\s+|=))/i.test(segment),
      transferCommand: /(?:^|\|\s*)(?:cp|copy|mv|move|Copy-Item|Move-Item)\s+/i.test(trimmed),
      lastPath,
    };
    this.segments.set(key, info);
    return info;
  }
}

function isExplicitOutputPath(index: CommandScanIndex, token: CommandPathToken): boolean {
  const command = index.command;
  const before = command.slice(Math.max(0, token.start - 240), token.start);
  const after = command.slice(token.end, token.end + 80);
  const lastBeforeCode = before.length > 0 ? before.charCodeAt(before.length - 1) : 0;
  const endsWithQuote = lastBeforeCode === 0x27 || lastBeforeCode === 0x22;
  const hasCommaAndParen = endsWithQuote && before.includes(',') && before.includes('(');
  if (
    (endsWithQuote && before.includes('(') && WRITE_CALL_PREFIX_RE.test(before)) ||
    (hasCommaAndParen && WRITE_CALL_LATER_KEYWORD_PREFIX_RE.test(before)) ||
    (hasCommaAndParen && OBJECT_FIRST_WRITE_CALL_PREFIX_RE.test(before)) ||
    (after.includes(')') &&
      after.includes('.') &&
      /^\s*['"]?\s*\)\s*\.\s*write_(?:text|bytes)\s*\(/i.test(after)) ||
    index.isPowerShellOutputPosition(token.start) ||
    (before.includes('-') && OUTPUT_OPTION_PREFIX_RE.test(before)) ||
    (before.includes('>') && REDIRECT_PREFIX_RE.test(before)) ||
    (before.length >= 5 &&
      (before.includes('s') || before.includes('S')) &&
      SAVE_COMMAND_PREFIX_RE.test(before)) ||
    ((before.includes('t') || before.includes('T')) && TEE_COMMAND_PREFIX_RE.test(before))
  ) {
    return true;
  }
  if (
    endsWithQuote &&
    before.includes('(') &&
    /\bopen\s*\(\s*(?:[rubf]{0,2})?['"]$/i.test(before) &&
    (/^['"]\s*,\s*['"][wax][bt+]*['"]/i.test(after) ||
      /^['"]\s*,\s*[^();\r\n]*\bmode\s*=\s*['"][wax][bt+]*['"]/i.test(after))
  ) {
    return true;
  }

  const segment = index.segmentFor(token.start, token.end);
  const lastPath = segment.lastPath;
  const beforeInSegment = command.slice(segment.start, token.start);
  if (segment.copyMoveItem) {
    if (segment.explicitDestination) {
      return endsWithDestinationSwitch(beforeInSegment);
    }
    return lastPath?.start === token.start && lastPath.end === token.end;
  }
  if (segment.targetDirectoryTransfer) {
    return endsWithTargetDirectoryOption(beforeInSegment);
  }
  return (
    lastPath?.start === token.start &&
    lastPath.end === token.end &&
    segment.transferCommand
  );
}

function endsWithDestinationSwitch(text: string): boolean {
  let end = text.length;
  if (end > 0 && (text[end - 1] === "'" || text[end - 1] === '"')) end -= 1;
  let cursor = end;
  while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor -= 1;
  if (cursor === end) return false;
  return /-(?:Destination|LiteralDestination|Target)$/i.test(text.slice(Math.max(0, cursor - 20), cursor));
}

function endsWithTargetDirectoryOption(text: string): boolean {
  let end = text.length;
  if (end > 0 && (text[end - 1] === "'" || text[end - 1] === '"')) end -= 1;
  let cursor = end;
  while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor -= 1;
  const withEquals = cursor === end && text[end - 1] === '=';
  if (cursor === end && !withEquals) return false;
  const optionEnd = withEquals ? end - 1 : cursor;
  const window = text.slice(Math.max(0, optionEnd - 24), optionEnd);
  return /(?:^|\s)(?:-t|--target-directory)$/i.test(window);
}

function transferDirectoryOutputs(index: CommandScanIndex, destination: CommandPathToken): string[] {
  if (!/[\\/]$/.test(destination.path)) return [destination.path];
  const command = index.command;
  const { start: segmentStart, end: segmentEnd } = index.segmentFor(destination.start, destination.end);
  const sourcePaths = index.tokensWithin(segmentStart, segmentEnd)
    .filter((token) => token.start !== destination.start)
    .filter((token) => !/[\\/]$/.test(token.path))
    .map((token) => token.path);
  const segmentArguments = extractCommandArguments(
    command.slice(segmentStart, segmentEnd),
    segmentStart,
  );
  for (const argument of segmentArguments) {
    if (argument.start === destination.start) continue;
    if (!EXT_RE.test(argument.value) || /[<>|?*]/.test(argument.value)) continue;
    if (!sourcePaths.includes(argument.value)) sourcePaths.push(argument.value);
  }
  const outputs = sourcePaths
    .map((source) => {
      const sourceName = source
        .replace(/[\\/]$/, '')
        .split(/[\\/]/)
        .at(-1);
      return sourceName ? `${destination.path}${sourceName}` : null;
    })
    .filter((path): path is string => Boolean(path));
  return outputs.length > 0 ? outputs : [destination.path];
}

const HEADLESS_BROWSER_OUTPUT_RE =
  /--(?:print-to-pdf|screenshot)=(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'<>|]+))/gi;

const LIBREOFFICE_EXEC_RE = /^(?:soffice(?:\.bin)?|libreoffice)(?:\.(?:exe|com))?$/i;

const POSITIONAL_OUTPUT_EXEC_RE = /^(?:wkhtmltopdf|wkhtmltoimage|weasyprint)(?:\.exe)?$/i;

function splitCommandSegments(command: string): string[] {
  return command.split(/;|\r?\n|&&|\|\||\|/g);
}

function commandArgumentBasename(value: string): string {
  const unquoted = value.replace(/^(['"])(.*)\1$/, '$2');
  const tail = unquoted.split(/[\\/]/).at(-1);
  return (tail ?? unquoted).toLowerCase();
}

function fileStem(value: string): string {
  const name = value.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? value;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function isSynthesizedOutputCandidate(value: string): boolean {
  const s = value.trim();
  if (s.length < 3 || s.length > 512) return false;
  if (!EXT_RE.test(s)) return false;
  if (TEMP_DIR_RE.test(s)) return false;
  return !/[<>|?*]/.test(s);
}

function libreOfficeConvertOutputs(args: readonly string[]): string[] {
  const execIndex = args.findIndex((arg) => LIBREOFFICE_EXEC_RE.test(commandArgumentBasename(arg)));
  if (execIndex < 0) return [];
  let convertTo: string | null = null;
  let outDir: string | null = null;
  const inputs: string[] = [];
  for (let index = execIndex + 1; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!arg.startsWith('-')) {
      if (EXT_RE.test(arg)) inputs.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf('=');
    const name = (equalsIndex >= 0 ? arg.slice(0, equalsIndex) : arg).replace(/^-+/, '').toLowerCase();
    const inline = equalsIndex >= 0 ? arg.slice(equalsIndex + 1) : null;
    if (name !== 'convert-to' && name !== 'outdir') continue;
    const value = inline ?? args[index + 1] ?? null;
    if (inline === null) index += 1;
    if (name === 'convert-to') convertTo = value;
    else outDir = value;
  }
  if (!convertTo || inputs.length === 0) return [];
  const ext = (convertTo.split(':')[0] ?? '').trim().toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) return [];
  const dir = outDir ? (/[\\/]$/.test(outDir) ? outDir : `${outDir}/`) : '';
  return inputs.map((input) => `${dir}${fileStem(input)}.${ext}`);
}

function positionalConverterOutputs(args: readonly string[]): string[] {
  const execIndex = args.findIndex((arg) =>
    POSITIONAL_OUTPUT_EXEC_RE.test(commandArgumentBasename(arg)),
  );
  if (execIndex < 0) return [];
  const positionals = args.slice(execIndex + 1).filter((arg) => !arg.startsWith('-'));
  if (positionals.length < 2) return [];
  const output = positionals.at(-1);
  return output ? [output] : [];
}

const HEADLESS_BROWSER_HINT_RE = /--(?:print-to-pdf|screenshot)=/i;
const CONVERTER_EXEC_HINT_RE = /(?:soffice|libreoffice|wkhtmltopdf|wkhtmltoimage|weasyprint)/i;

export function extractConverterOutputPaths(command: string): string[] {
  if (!command) return [];
  const hasHeadless = HEADLESS_BROWSER_HINT_RE.test(command);
  const hasConverter = CONVERTER_EXEC_HINT_RE.test(command);
  if (!hasHeadless && !hasConverter) return [];
  const out: string[] = [];
  if (hasHeadless) {
    for (const match of command.matchAll(HEADLESS_BROWSER_OUTPUT_RE)) {
      const value = match[1] ?? match[2] ?? match[3] ?? '';
      if (value) out.push(value);
    }
  }
  if (hasConverter) {
    for (const segment of splitCommandSegments(command)) {
      const args = extractCommandArguments(segment)
        .map((argument) => argument.value)
        .filter((value) => value.length > 0);
      if (args.length === 0) continue;
      out.push(...libreOfficeConvertOutputs(args), ...positionalConverterOutputs(args));
    }
  }
  return out.filter((value) => isSynthesizedOutputCandidate(value));
}

export function extractCommandOutputPathCandidates(command: string): string[] {
  const tokens = extractCommandPathTokens(command);
  const seen = new Set<string>();
  const out: string[] = [];
  if (tokens.length > 0) {
    const index = new CommandScanIndex(command, tokens);
    for (const token of tokens) {
      if (!isExplicitOutputPath(index, token)) continue;
      for (const output of transferDirectoryOutputs(index, token)) {
        if (seen.has(output)) continue;
        seen.add(output);
        out.push(output);
      }
    }
  }
  for (const output of extractConverterOutputPaths(command)) {
    if (seen.has(output)) continue;
    seen.add(output);
    out.push(output);
  }
  return out;
}
