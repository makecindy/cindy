import { splitShellSegments } from "./desktop-input-shell.js";

const SPACE = "(?:\\\\\\s|\\s)";
const APP_NAMES = [
  `Google${SPACE}Chrome(?:${SPACE}(?:Beta|Canary|Dev))?`,
  `Brave${SPACE}Browser(?:${SPACE}(?:Beta|Nightly))?`,
  `Microsoft${SPACE}Edge(?:${SPACE}(?:Beta|Dev|Canary))?`,
  "Chromium",
].join("|");

const MACOS_CHROMIUM_APP_BUNDLE_RE = new RegExp(
  `(?:${APP_NAMES})\\.app/Contents/MacOS/(?:${APP_NAMES})(?=[\\s'"\`|&;)$]|$)`,
  "i",
);

const HEADLESS_OR_CAPTURE_FLAG_RE =
  /(?:^|[\s'"`(=])--(?:headless(?:=(?:new|old|shell))?|screenshot(?:=[^\s'"`)]*)?|print-to-pdf(?:=[^\s'"`)]*)?|dump-dom)(?=[\s'"`),;|&]|$)/i;

const CHROME_CAPTURE_FLAG_RE =
  /^--(?:headless(?:=(?:new|old|shell))?|screenshot(?:=.*)?|print-to-pdf(?:=.*)?|dump-dom)$/i;
const DESKTOP_CHROME_APP_RE = new RegExp(`^(?:${APP_NAMES})(?:\\.app)?$`, "i");
const DESKTOP_CHROME_BUNDLE_IDS = new Set([
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.canary",
  "com.google.chrome.dev",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.microsoft.edgemac.canary",
  "org.chromium.chromium",
]);
const LAUNCH_PREFIXES = new Set([
  "{", "if", "then", "elif", "else", "do", "while", "until", "!",
  "command", "exec", "env", "nohup", "time", "sudo",
]);
const DECLARATION_BUILTINS = new Set([
  "export", "local", "readonly", "declare", "typeset",
]);
const OPEN_LONG_VALUE_OPTS = new Set([
  "--arch", "--url", "--stdin", "--stdout", "--stderr", "--env",
]);
const HEREDOC_EXECUTOR_HEADS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "eval",
]);
const SUBSHELL_PREFIX_RE = /^(?:(?:if|then|elif|else|do|while|until|!|\{|time)\s+)+/;
const SHELL_ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;
const MAX_COMMAND_LENGTH = 65_536;
const MAX_PARSE_STEPS = 100_000;

interface ParseBudget {
  remaining: number;
}

interface ParenFrame {
  quote: "'" | '"' | null;
  atWordStart: boolean;
}

interface HeredocSpec {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  endIndex: number;
}

function consumeBudget(budget: ParseBudget, cost = 1): boolean {
  budget.remaining -= cost;
  return budget.remaining > 0;
}

function isWordStartDelimiter(ch: string): boolean {
  return /\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")";
}

function isDesktopChromeExecutable(executable: string): boolean {
  const match = MACOS_CHROMIUM_APP_BUNDLE_RE.exec(executable);
  return match !== null && match.index + match[0].length === executable.length &&
    (match.index === 0 || executable[match.index - 1] === "/");
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function isDesktopChromeAppTarget(target: string): boolean {
  const trimmed = stripTrailingSlashes(target);
  if (isDesktopChromeExecutable(trimmed)) return true;
  const base = trimmed.split("/").pop() ?? trimmed;
  return DESKTOP_CHROME_APP_RE.test(base);
}

function lineInvokesHeredocExecutor(line: string): boolean {
  for (const token of line.split(/[\s;|&(){}]+/)) {
    const base = (token.split("/").pop() ?? "").toLowerCase();
    if (HEREDOC_EXECUTOR_HEADS.has(base)) return true;
  }
  return false;
}

function parseHeredocOperator(
  source: string,
  index: number,
  budget: ParseBudget,
): HeredocSpec | null {
  if (source[index] !== "<" || source[index + 1] !== "<" || source[index + 2] === "<") return null;
  let cursor = index + 2;
  const stripTabs = source[cursor] === "-";
  if (stripTabs) cursor += 1;
  while (cursor < source.length && (source[cursor] === " " || source[cursor] === "\t")) {
    if (!consumeBudget(budget)) return null;
    cursor += 1;
  }
  let delimiter = "";
  let quoted = false;
  let delimQuote: "'" | '"' | null = null;
  while (cursor < source.length) {
    if (!consumeBudget(budget)) return null;
    const ch = source[cursor]!;
    if (delimQuote !== null) {
      if (ch === "\\" && delimQuote === '"' && cursor + 1 < source.length) {
        delimiter += source[cursor + 1]!;
        cursor += 2;
        continue;
      }
      if (ch === delimQuote) {
        delimQuote = null;
        cursor += 1;
        continue;
      }
      if (ch === "\n" || ch === "\r") break;
      delimiter += ch;
      cursor += 1;
      continue;
    }
    if (ch === "\\" && cursor + 1 < source.length && source[cursor + 1] !== "\n") {
      quoted = true;
      delimiter += source[cursor + 1]!;
      cursor += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      delimQuote = ch;
      cursor += 1;
      continue;
    }
    if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
      break;
    }
    delimiter += ch;
    cursor += 1;
  }
  if (delimiter.length === 0) return null;
  return {
    delimiter,
    stripTabs,
    quoted,
    endIndex: cursor - 1,
  };
}

function consumeHeredocLines(
  source: string,
  bodyStart: number,
  delimiter: string,
  stripTabs: boolean,
  budget: ParseBudget,
): { body: string; nextIndex: number } {
  let cursor = bodyStart;
  while (cursor < source.length) {
    const nl = source.indexOf("\n", cursor);
    const lineEnd = nl >= 0 ? nl : source.length;
    if (!consumeBudget(budget, lineEnd - cursor + 1)) {
      return { body: "", nextIndex: source.length - 1 };
    }
    let line = source.slice(cursor, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    let candidate = line;
    if (stripTabs) {
      let start = 0;
      while (start < candidate.length && candidate[start] === "\t") start += 1;
      candidate = candidate.slice(start);
    }
    if (candidate === delimiter) {
      return {
        body: source.slice(bodyStart, cursor),
        nextIndex: nl >= 0 ? nl : source.length - 1,
      };
    }
    if (nl < 0) break;
    cursor = nl + 1;
  }
  return { body: source.slice(bodyStart), nextIndex: source.length - 1 };
}

function findClosingBacktick(source: string, openIndex: number, budget: ParseBudget): number {
  for (let i = openIndex + 1; i < source.length; i += 1) {
    if (!consumeBudget(budget)) return -1;
    if (source[i] === "\\") {
      i += 1;
      continue;
    }
    if (source[i] === "`") return i;
  }
  return -1;
}

function findMatchingParen(source: string, openIndex: number, budget: ParseBudget): number {
  const frames: ParenFrame[] = [{ quote: null, atWordStart: true }];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (let i = openIndex + 1; i < source.length; i += 1) {
    if (!consumeBudget(budget)) return -1;
    const frame = frames[frames.length - 1]!;
    const ch = source[i]!;
    if (ch === "\\" && frame.quote !== "'") {
      i += 1;
      frame.atWordStart = false;
      continue;
    }
    if (frame.quote === "'") {
      if (ch === "'") {
        frame.quote = null;
        frame.atWordStart = false;
      }
      continue;
    }
    if (frame.quote === '"') {
      if (ch === '"') {
        frame.quote = null;
        frame.atWordStart = false;
      } else if (ch === "$" && source[i + 1] === "(") {
        frames.push({ quote: null, atWordStart: true });
        i += 1;
      } else if (ch === "`") {
        const btEnd = findClosingBacktick(source, i, budget);
        if (btEnd < 0) return -1;
        i = btEnd;
      }
      continue;
    }
    if (ch === "#" && frame.atWordStart) {
      while (i + 1 < source.length && source[i + 1] !== "\n") {
        if (!consumeBudget(budget)) return -1;
        i += 1;
      }
      continue;
    }
    if (ch === "<" && source[i + 1] === "<" && source[i + 2] !== "<") {
      const spec = parseHeredocOperator(source, i, budget);
      if (spec) {
        pendingHeredocs.push({ delimiter: spec.delimiter, stripTabs: spec.stripTabs });
        i = spec.endIndex;
        frame.atWordStart = false;
        continue;
      }
    }
    if (ch === "\n" && pendingHeredocs.length > 0) {
      let bodyCursor = i + 1;
      for (const hd of pendingHeredocs) {
        const consumed = consumeHeredocLines(source, bodyCursor, hd.delimiter, hd.stripTabs, budget);
        i = consumed.nextIndex;
        bodyCursor = consumed.nextIndex + 1;
        if (budget.remaining <= 0) return -1;
      }
      pendingHeredocs.length = 0;
      frame.atWordStart = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      frame.quote = ch;
      frame.atWordStart = false;
      continue;
    }
    if (ch === "`") {
      const btEnd = findClosingBacktick(source, i, budget);
      if (btEnd < 0) return -1;
      i = btEnd;
      frame.atWordStart = false;
      continue;
    }
    if (ch === "(") {
      frames.push({ quote: null, atWordStart: true });
      continue;
    }
    if (ch === ")") {
      frames.pop();
      if (frames.length === 0) return i;
      frames[frames.length - 1]!.atWordStart = true;
      continue;
    }
    frame.atWordStart = isWordStartDelimiter(ch);
  }
  return -1;
}

function extractHeredocSubstitutions(body: string, budget: ParseBudget): string[] {
  const subs: string[] = [];
  for (let i = 0; i < body.length; i += 1) {
    if (!consumeBudget(budget)) return subs;
    const ch = body[i]!;
    const next = body[i + 1];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "$" && next === "(") {
      const end = findMatchingParen(body, i + 1, budget);
      if (end > i + 1) {
        subs.push(body.slice(i + 2, end));
        i = end;
      }
      continue;
    }
    if (ch === "`") {
      const end = findClosingBacktick(body, i, budget);
      if (end > i) {
        const inner = body.slice(i + 1, end).replace(/\\([`$\\])/g, "$1");
        if (inner.trim().length > 0) subs.push(inner);
        i = end;
      }
    }
  }
  return subs;
}

function stripShellComments(source: string, budget: ParseBudget, depth = 0): string {
  if (depth > 8 || budget.remaining <= 0) return "";
  let out = "";
  let quote: "'" | '"' | null = null;
  let atWordStart = true;
  let lineStart = 0;
  const pendingHeredocs: HeredocSpec[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (!consumeBudget(budget)) return "";
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== "'" && ch === "\\") {
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && source[i + 2] === "\n") {
        i += 2;
        continue;
      }
      out += ch + (next ?? "");
      i += 1;
      atWordStart = false;
      continue;
    }
    if (quote === "'") {
      out += ch;
      if (ch === "'") {
        quote = null;
        atWordStart = false;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "$" && next === "(") {
        const end = findMatchingParen(source, i + 1, budget);
        if (budget.remaining <= 0) return "";
        if (end > i + 1) {
          out += `$(${stripShellComments(source.slice(i + 2, end), budget, depth + 1)})`;
          i = end;
          continue;
        }
      }
      if (ch === "`") {
        const end = findClosingBacktick(source, i, budget);
        if (budget.remaining <= 0) return "";
        if (end > i) {
          out += source.slice(i, end + 1);
          i = end;
          continue;
        }
      }
      out += ch;
      if (ch === '"') {
        quote = null;
        atWordStart = false;
      }
      continue;
    }
    if (ch === "#" && atWordStart) {
      while (i + 1 < source.length && source[i + 1] !== "\n") {
        if (!consumeBudget(budget)) return "";
        i += 1;
      }
      continue;
    }
    if (ch === "<" && next === "<" && source[i + 2] !== "<") {
      const spec = parseHeredocOperator(source, i, budget);
      if (spec) {
        out += source.slice(i, spec.endIndex + 1);
        pendingHeredocs.push(spec);
        i = spec.endIndex;
        atWordStart = false;
        continue;
      }
    }
    if (ch === "\n") {
      const fullLine = out.slice(lineStart);
      out += "\n";
      atWordStart = true;
      if (pendingHeredocs.length > 0) {
        const executeBody = lineInvokesHeredocExecutor(fullLine);
        let bodyCursor = i + 1;
        for (const hd of pendingHeredocs) {
          const consumed = consumeHeredocLines(source, bodyCursor, hd.delimiter, hd.stripTabs, budget);
          i = consumed.nextIndex;
          bodyCursor = consumed.nextIndex + 1;
          if (budget.remaining <= 0) return "";
          if (executeBody) {
            out += `${stripShellComments(consumed.body, budget, depth + 1)}\n`;
          } else if (!hd.quoted) {
            for (const sub of extractHeredocSubstitutions(consumed.body, budget)) {
              out += `${sub}\n`;
            }
          }
        }
        pendingHeredocs.length = 0;
      }
      lineStart = out.length;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      atWordStart = false;
      continue;
    }
    if (ch === "`") {
      const end = findClosingBacktick(source, i, budget);
      if (budget.remaining <= 0) return "";
      if (end > i) {
        out += source.slice(i, end + 1);
        i = end;
        atWordStart = false;
        continue;
      }
    }
    out += ch;
    atWordStart = isWordStartDelimiter(ch);
  }
  return out;
}

function tokenizeShellWords(
  segment: string,
  vars: ReadonlyMap<string, string>,
  budget: ParseBudget,
): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < segment.length; i += 1) {
    if (!consumeBudget(budget)) return [];
    const ch = segment[i]!;
    const next = segment[i + 1];
    if (ch === "\\" && quote !== "'") {
      if (quote === '"' && next !== undefined && !/[$`"\\]/.test(next)) {
        current += ch + next;
      } else {
        current += next ?? "";
      }
      i += 1;
      started = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "$" && next === "(") {
      const end = findMatchingParen(segment, i + 1, budget);
      if (budget.remaining <= 0) return [];
      if (end > i + 1) {
        current += segment.slice(i, end + 1);
        i = end;
        started = true;
        continue;
      }
    }
    if (quote === null && (ch === "<" || ch === ">") && next === "(") {
      const end = findMatchingParen(segment, i + 1, budget);
      if (budget.remaining <= 0) return [];
      if (end > i + 1) {
        current += segment.slice(i, end + 1);
        i = end;
        started = true;
        continue;
      }
    }
    if (ch === "`") {
      const end = findClosingBacktick(segment, i, budget);
      if (budget.remaining <= 0) return [];
      if (end > i) {
        current += segment.slice(i, end + 1);
        i = end;
        started = true;
        continue;
      }
    }
    if (ch === "$" && vars.size > 0) {
      const tail = segment.slice(i);
      const braced = /^\$\{([A-Za-z_]\w*)\}/.exec(tail);
      if (braced) {
        const name = braced[1]!;
        current += vars.has(name) ? vars.get(name)! : braced[0];
        i += braced[0].length - 1;
        started = true;
        continue;
      }
      const bare = /^\$([A-Za-z_]\w*)/.exec(tail);
      if (bare) {
        const name = bare[1]!;
        current += vars.has(name) ? vars.get(name)! : bare[0];
        i += bare[0].length - 1;
        started = true;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) words.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) words.push(current);
  return words;
}

function opensHeadlessChrome(args: string[]): boolean {
  const argsIdx = args.indexOf("--args");
  if (argsIdx < 0) return false;
  if (!args.slice(argsIdx + 1).some((arg) => CHROME_CAPTURE_FLAG_RE.test(arg))) return false;
  const openOpts = args.slice(0, argsIdx);
  let afterDoubleDash = false;
  for (let i = 0; i < openOpts.length; i += 1) {
    const opt = openOpts[i]!;
    if (!afterDoubleDash) {
      if (opt === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (opt.startsWith("--")) {
        if (!opt.includes("=") && OPEN_LONG_VALUE_OPTS.has(opt) && i + 1 < openOpts.length) {
          i += 1;
        }
        continue;
      }
      if (opt.startsWith("-") && opt.length > 1) {
        for (let j = 1; j < opt.length; j += 1) {
          const flag = opt[j]!;
          const rest = opt.slice(j + 1);
          if (flag === "a") {
            const target = rest.length > 0 ? rest : (i + 1 < openOpts.length ? openOpts[++i]! : "");
            if (isDesktopChromeAppTarget(target)) return true;
            break;
          }
          if (flag === "b") {
            const bundleId = rest.length > 0 ? rest : (i + 1 < openOpts.length ? openOpts[++i]! : "");
            if (DESKTOP_CHROME_BUNDLE_IDS.has(bundleId.toLowerCase())) return true;
            break;
          }
          if (flag === "s" || flag === "u") {
            if (rest.length === 0 && i + 1 < openOpts.length) i += 1;
            break;
          }
        }
        continue;
      }
    }
    const trimmed = stripTrailingSlashes(opt);
    if (trimmed.toLowerCase().endsWith(".app") && isDesktopChromeAppTarget(trimmed)) return true;
  }
  return false;
}

function extractLocalSubstitutions(segment: string, budget: ParseBudget): string[] {
  const bodies: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    if (!consumeBudget(budget)) return [];
    const ch = segment[i]!;
    const next = segment[i + 1];
    if (ch === "\\" && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "$" && next === "(") {
      const end = findMatchingParen(segment, i + 1, budget);
      if (budget.remaining <= 0) return [];
      if (end > i + 1) {
        bodies.push(segment.slice(i + 2, end));
        i = end;
      }
      continue;
    }
    if (quote === null && (ch === "<" || ch === ">") && next === "(") {
      const end = findMatchingParen(segment, i + 1, budget);
      if (budget.remaining <= 0) return [];
      if (end > i + 1) {
        bodies.push(segment.slice(i + 2, end));
        i = end;
      }
      continue;
    }
    if (ch === "`") {
      let body = "";
      let closed = false;
      for (let j = i + 1; j < segment.length; j += 1) {
        if (!consumeBudget(budget)) return [];
        const bch = segment[j]!;
        if (bch === "\\" && j + 1 < segment.length) {
          const escaped = segment[j + 1]!;
          const unescape = escaped === "`" || escaped === "$" || escaped === "\\" ||
            (quote === '"' && escaped === '"');
          body += unescape ? escaped : `\\${escaped}`;
          j += 1;
          continue;
        }
        if (bch === "`") {
          i = j;
          closed = true;
          break;
        }
        body += bch;
      }
      if (closed && body.trim().length > 0) bodies.push(body);
    }
  }
  return bodies;
}

function unwrapLeadingSubshell(
  segment: string,
  budget: ParseBudget,
): { body: string; tail: string } | null {
  const trimmed = segment.trim().replace(SUBSHELL_PREFIX_RE, "");
  if (!trimmed.startsWith("(")) return null;
  const close = findMatchingParen(trimmed, 0, budget);
  if (close <= 0) return null;
  return {
    body: trimmed.slice(1, close),
    tail: trimmed.slice(close + 1),
  };
}

function runsHeadlessChrome(
  command: string,
  vars: Map<string, string>,
  depth: number,
  budget: ParseBudget,
): boolean {
  if (depth > 6 || command.length === 0 || budget.remaining <= 0) return false;
  const stripped = stripShellComments(command, budget);
  if (budget.remaining <= 0) return false;
  for (const segment of splitShellSegments(stripped)) {
    if (budget.remaining <= 0) return false;
    const subshell = unwrapLeadingSubshell(segment, budget);
    if (budget.remaining <= 0) return false;
    if (subshell !== null) {
      if (runsHeadlessChrome(subshell.body, new Map(vars), depth + 1, budget)) return true;
      for (const sub of extractLocalSubstitutions(subshell.tail, budget)) {
        if (runsHeadlessChrome(sub, new Map(vars), depth + 1, budget)) return true;
      }
      continue;
    }

    const words = tokenizeShellWords(segment, vars, budget);
    if (budget.remaining <= 0) return false;
    const cmdVars = new Map(vars);
    const segmentAssignments: Array<[string, string]> = [];
    let hasDeclarationBuiltin = false;
    let index = 0;
    while (index < words.length) {
      const word = words[index]!;
      if (DECLARATION_BUILTINS.has(word)) {
        hasDeclarationBuiltin = true;
        index += 1;
        while (index < words.length && /^-[A-Za-z]+$/.test(words[index]!)) index += 1;
        if (words[index] === "--") index += 1;
        continue;
      }
      const assignment = SHELL_ASSIGNMENT.exec(word);
      if (assignment) {
        const name = assignment[1]!;
        const value = assignment[2]!;
        cmdVars.set(name, value);
        segmentAssignments.push([name, value]);
        index += 1;
        continue;
      }
      if (hasDeclarationBuiltin) {
        index += 1;
        continue;
      }
      const prefix = word.split("/").pop() ?? "";
      if (!LAUNCH_PREFIXES.has(prefix)) break;
      if (prefix === "command" && /^-[vV]$/.test(words[index + 1] ?? "")) break;
      index += 1;
      if (prefix === "env") {
        while (index < words.length) {
          const flag = words[index]!;
          if (flag === "--") {
            index += 1;
            break;
          }
          if (flag === "-u" || flag === "-C" || flag === "-S") {
            if (flag === "-u" && index + 1 < words.length) cmdVars.delete(words[index + 1]!);
            index += 2;
            continue;
          }
          if (/^-[i0]+$/.test(flag)) {
            if (flag.includes("i")) cmdVars.clear();
            index += 1;
            continue;
          }
          break;
        }
      } else if (prefix === "command" && words[index] === "-p") {
        index += 1;
        if (words[index] === "--") index += 1;
      } else if (words[index] === "--") {
        index += 1;
      }
    }

    for (const sub of extractLocalSubstitutions(segment, budget)) {
      if (runsHeadlessChrome(sub, new Map(cmdVars), depth + 1, budget)) return true;
    }
    if (budget.remaining <= 0) return false;

    if (hasDeclarationBuiltin || index >= words.length) {
      for (const [name, value] of segmentAssignments) vars.set(name, value);
      continue;
    }

    const executable = words[index] ?? "";
    const args = words.slice(index + 1);
    const head = executable.split("/").pop() ?? "";
    if (head === "unset") {
      for (const arg of args) {
        if (!arg.startsWith("-")) vars.delete(arg);
      }
      continue;
    }
    if (isDesktopChromeExecutable(executable) &&
      args.some((arg) => CHROME_CAPTURE_FLAG_RE.test(arg))) return true;
    if (head === "open" && opensHeadlessChrome(args)) return true;
    if (head === "eval") {
      const evalVars = segmentAssignments.length === 0 ? vars : cmdVars;
      if (runsHeadlessChrome(args.join(" "), evalVars, depth + 1, budget)) return true;
      continue;
    }
    if (/^(?:ba|z|da|k)?sh$/.test(head)) {
      const flag = args.findIndex((arg) => /^-[a-z]+$/i.test(arg) && arg.toLowerCase().includes("c"));
      if (flag >= 0 && runsHeadlessChrome(args[flag + 1] ?? "", new Map(cmdVars), depth + 1, budget)) return true;
      continue;
    }
    if (!/^(?:python[\d.]*|node(?:js)?)$/.test(head)) continue;
    const flag = args.findIndex((arg) => /^(?:-c|-e|--eval)$/.test(arg));
    const script = flag >= 0 ? args[flag + 1] ?? "" : "";
    if (/\b(?:subprocess\.(?:run|Popen|call|check_call|check_output)|execFile(?:Sync)?|spawn(?:Sync)?|exec(?:Sync)?|os\.system)\s*\(/.test(script) &&
      MACOS_CHROMIUM_APP_BUNDLE_RE.test(script) && HEADLESS_OR_CAPTURE_FLAG_RE.test(script)) return true;
  }
  return false;
}

export function isMacosHeadlessChromeBundleCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "darwin" || command.length === 0 || command.length > MAX_COMMAND_LENGTH) return false;
  return runsHeadlessChrome(command, new Map(), 0, { remaining: MAX_PARSE_STEPS });
}

export const SHELL_MACOS_HEADLESS_CHROME_DENIAL_CODE =
  "SHELL_MACOS_HEADLESS_CHROME_NOT_ALLOWED";

export const SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON =
  `${SHELL_MACOS_HEADLESS_CHROME_DENIAL_CODE}: launching a macOS desktop Chrome/Chromium .app ` +
  "bundle in headless/screenshot/PDF mode from the shell pollutes the user's macOS Dock " +
  '(recent-apps) with duplicate browser icons. Use cindy_browser with action="render" for ' +
  "local HTML or localhost/127.0.0.1 screenshots, use cindy_docs render_pdf for HTML-to-PDF, " +
  "or if a shell CLI test specifically needs a standalone headless binary, use Playwright's " +
  "chrome-headless-shell instead of /Applications/*.app/Contents/MacOS/*.";
