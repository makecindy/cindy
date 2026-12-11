import { extractExecutedShellSegments, shellWords } from "./desktop-input-shell.js";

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
  "if", "then", "elif", "else", "do", "!", "command", "exec", "env", "nohup", "time", "sudo",
]);
const SHELL_ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;
const SHELL_VARIABLE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/;

function isDesktopChromeExecutable(executable: string): boolean {
  const match = MACOS_CHROMIUM_APP_BUNDLE_RE.exec(executable);
  return match !== null && match.index + match[0].length === executable.length &&
    (match.index === 0 || executable[match.index - 1] === "/");
}

function isDesktopChromeAppTarget(target: string): boolean {
  const trimmed = target.replace(/\/+$/, "");
  if (isDesktopChromeExecutable(trimmed)) return true;
  const base = trimmed.split("/").pop() ?? trimmed;
  return DESKTOP_CHROME_APP_RE.test(base);
}

function opensHeadlessChrome(args: string[]): boolean {
  const argsIdx = args.indexOf("--args");
  if (argsIdx < 0) return false;
  if (!args.slice(argsIdx + 1).some((arg) => CHROME_CAPTURE_FLAG_RE.test(arg))) return false;
  const openOpts = args.slice(0, argsIdx);
  for (let i = 0; i < openOpts.length; i += 1) {
    const opt = openOpts[i]!;
    if (/^-[a-z]*a$/i.test(opt) && i + 1 < openOpts.length) {
      i += 1;
      if (isDesktopChromeAppTarget(openOpts[i]!)) return true;
      continue;
    }
    if (/^-[a-z]*b$/i.test(opt) && i + 1 < openOpts.length) {
      i += 1;
      if (DESKTOP_CHROME_BUNDLE_IDS.has(openOpts[i]!.toLowerCase())) return true;
      continue;
    }
    if ((opt === "-o" || opt === "-i" || opt === "--env") && i + 1 < openOpts.length) {
      i += 1;
      continue;
    }
    if (opt.startsWith("-")) continue;
    const trimmed = opt.replace(/\/+$/, "");
    if (trimmed.toLowerCase().endsWith(".app") && isDesktopChromeAppTarget(trimmed)) return true;
  }
  return false;
}

function findMatchingParen(source: string, openIndex: number): number {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let i = openIndex + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "\\" && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "$" && source[i + 1] === "(") {
        depth += 1;
        i += 1;
      } else if (quote === '"' && ch === ")" && depth > 1) {
        depth -= 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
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
          body += escaped === "`" || escaped === "$" || escaped === "\\" ? escaped : `\\${escaped}`;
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

function unwrapSubshellOrGroup(segment: string): string | null {
  const trimmed = segment.trim();
  if (trimmed.startsWith("(") && trimmed.endsWith(")") && findMatchingParen(trimmed, 0) === trimmed.length - 1) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}") && /^\{[\s\n]/.test(trimmed)) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function runsHeadlessChrome(command: string, chromeVars: Set<string>, depth: number): boolean {
  if (depth > 4) return false;
  for (const segment of extractExecutedShellSegments(command)) {
    const unwrapped = unwrapSubshellOrGroup(segment);
    if (unwrapped !== null && runsHeadlessChrome(unwrapped, new Set(chromeVars), depth + 1)) {
      return true;
    }

    const words = shellWords(segment);
    const subVars = new Set(chromeVars);
    let index = 0;
    for (; index < words.length; index += 1) {
      const word = words[index]!;
      const assignment = SHELL_ASSIGNMENT.exec(word);
      if (assignment) {
        const name = assignment[1]!;
        if (isDesktopChromeExecutable(assignment[2]!)) {
          chromeVars.add(name);
          subVars.add(name);
        } else {
          chromeVars.delete(name);
        }
        continue;
      }
      if (/^(?:export|local|readonly|declare)$/.test(word) && SHELL_ASSIGNMENT.test(words[index + 1] ?? "")) continue;
      const prefix = word.split("/").pop() ?? "";
      if (!LAUNCH_PREFIXES.has(prefix)) break;
      if (prefix === "command" && /^-[vV]$/.test(words[index + 1] ?? "")) break;
      if (words[index + 1] === "--") index += 1;
    }

    for (const sub of extractLocalSubstitutions(segment)) {
      if (runsHeadlessChrome(sub, new Set(subVars), depth + 1)) return true;
    }

    const executable = words[index] ?? "";
    const args = words.slice(index + 1);
    const variable = SHELL_VARIABLE.exec(executable);
    if ((isDesktopChromeExecutable(executable) || (variable && chromeVars.has(variable[1] ?? variable[2]!))) &&
      args.some((arg) => CHROME_CAPTURE_FLAG_RE.test(arg))) return true;

    const head = executable.split("/").pop() ?? "";
    if (head === "open" && opensHeadlessChrome(args)) return true;
    if (head === "eval" && runsHeadlessChrome(args.join(" "), chromeVars, depth + 1)) return true;
    if (/^(?:ba|z|da|k)?sh$/.test(head)) {
      const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
      if (flag >= 0 && runsHeadlessChrome(args[flag + 1] ?? "", new Set(chromeVars), depth + 1)) return true;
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
  return platform === "darwin" && runsHeadlessChrome(command, new Set(), 0);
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
