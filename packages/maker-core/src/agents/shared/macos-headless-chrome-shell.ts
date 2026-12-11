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
const SUBSHELL_PREFIX_RE = /^(?:(?:if|then|elif|else|do|while|until|!|\{|time)\s+)+/;
const SHELL_ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;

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

function findClosingBacktick(source: string, openIndex: number): number {
  for (let i = openIndex + 1; i < source.length; i += 1) {
    if (source[i] === "\\") {
      i += 1;
      continue;
    }
    if (source[i] === "`") return i;
  }
  return -1;
}

function findMatchingParen(source: string, openIndex: number, guard = 0): number {
  if (guard > 16) return -1;
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let atWordStart = true;
  for (let i = openIndex + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "\\" && quote !== "'") {
      i += 1;
      atWordStart = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        atWordStart = false;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        atWordStart = false;
      } else if (ch === "$" && source[i + 1] === "(") {
        const innerEnd = findMatchingParen(source, i + 1, guard + 1);
        if (innerEnd > i + 1) i = innerEnd;
      } else if (ch === "`") {
        const btEnd = findClosingBacktick(source, i);
        if (btEnd > i) i = btEnd;
      }
      continue;
    }
    if (ch === "#" && atWordStart) {
      while (i + 1 < source.length && source[i + 1] !== "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atWordStart = false;
      continue;
    }
    if (ch === "`") {
      const btEnd = findClosingBacktick(source, i);
      if (btEnd > i) i = btEnd;
      atWordStart = false;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      atWordStart = true;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
      atWordStart = true;
      continue;
    }
    atWordStart = isWordStartDelimiter(ch);
  }
  return -1;
}

function stripShellComments(source: string, depth = 0): string {
  if (depth > 8) return source;
  let out = "";
  let quote: "'" | '"' | null = null;
  let atWordStart = true;
  for (let i = 0; i < source.length; i += 1) {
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
        const end = findMatchingParen(source, i + 1);
        if (end > i + 1) {
          out += `$(${stripShellComments(source.slice(i + 2, end), depth + 1)})`;
          i = end;
          continue;
        }
      }
      if (ch === "`") {
        const end = findClosingBacktick(source, i);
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
      while (i + 1 < source.length && source[i + 1] !== "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      atWordStart = false;
      continue;
    }
    if (ch === "`") {
      const end = findClosingBacktick(source, i);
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

function tokenizeShellWords(segment: string, vars: ReadonlyMap<string, string>): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < segment.length; i += 1) {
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
      const end = findMatchingParen(segment, i + 1);
      if (end > i + 1) {
        current += segment.slice(i, end + 1);
        i = end;
        started = true;
        continue;
      }
    }
    if (quote === null && (ch === "<" || ch === ">") && next === "(") {
      const end = findMatchingParen(segment, i + 1);
      if (end > i + 1) {
        current += segment.slice(i, end + 1);
        i = end;
        started = true;
        continue;
      }
    }
    if (ch === "`") {
      const end = findClosingBacktick(segment, i);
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

function extractLocalSubstitutions(segment: string): string[] {
  const bodies: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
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
      const end = findMatchingParen(segment, i + 1);
      if (end > i + 1) {
        bodies.push(segment.slice(i + 2, end));
        i = end;
      }
      continue;
    }
    if (quote === null && (ch === "<" || ch === ">") && next === "(") {
      const end = findMatchingParen(segment, i + 1);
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

function unwrapLeadingSubshell(segment: string): { body: string; tail: string } | null {
  const trimmed = segment.trim().replace(SUBSHELL_PREFIX_RE, "");
  if (!trimmed.startsWith("(")) return null;
  const close = findMatchingParen(trimmed, 0);
  if (close <= 0) return null;
  return {
    body: trimmed.slice(1, close),
    tail: trimmed.slice(close + 1),
  };
}

function runsHeadlessChrome(command: string, vars: Map<string, string>, depth: number): boolean {
  if (depth > 6 || command.length === 0) return false;
  const stripped = stripShellComments(command);
  for (const segment of splitShellSegments(stripped)) {
    const subshell = unwrapLeadingSubshell(segment);
    if (subshell !== null) {
      if (runsHeadlessChrome(subshell.body, new Map(vars), depth + 1)) return true;
      for (const sub of extractLocalSubstitutions(subshell.tail)) {
        if (runsHeadlessChrome(sub, new Map(vars), depth + 1)) return true;
      }
      continue;
    }

    const words = tokenizeShellWords(segment, vars);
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

    for (const sub of extractLocalSubstitutions(segment)) {
      if (runsHeadlessChrome(sub, new Map(cmdVars), depth + 1)) return true;
    }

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
      if (runsHeadlessChrome(args.join(" "), evalVars, depth + 1)) return true;
      continue;
    }
    if (/^(?:ba|z|da|k)?sh$/.test(head)) {
      const flag = args.findIndex((arg) => /^-[a-z]+$/i.test(arg) && arg.toLowerCase().includes("c"));
      if (flag >= 0 && runsHeadlessChrome(args[flag + 1] ?? "", new Map(cmdVars), depth + 1)) return true;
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
  return platform === "darwin" && runsHeadlessChrome(command, new Map(), 0);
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
