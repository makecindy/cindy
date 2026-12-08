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

function runsHeadlessChrome(command: string, chromeVars: Set<string>, depth: number): boolean {
  if (depth > 4) return false;
  for (const segment of extractExecutedShellSegments(command)) {
    const words = shellWords(segment);
    let index = 0;
    for (; index < words.length; index += 1) {
      const word = words[index]!;
      const assignment = SHELL_ASSIGNMENT.exec(word);
      if (assignment) {
        const name = assignment[1]!;
        if (isDesktopChromeExecutable(assignment[2]!)) chromeVars.add(name);
        else chromeVars.delete(name);
        continue;
      }
      if (/^(?:export|local|readonly|declare)$/.test(word) && SHELL_ASSIGNMENT.test(words[index + 1] ?? "")) continue;
      const prefix = word.split("/").pop() ?? "";
      if (!LAUNCH_PREFIXES.has(prefix)) break;
      if (prefix === "command" && /^-[vV]$/.test(words[index + 1] ?? "")) break;
      if (words[index + 1] === "--") index += 1;
    }
    const executable = words[index] ?? "";
    const args = words.slice(index + 1);
    const variable = SHELL_VARIABLE.exec(executable);
    if ((isDesktopChromeExecutable(executable) || (variable && chromeVars.has(variable[1] ?? variable[2]!))) &&
      args.some((arg) => CHROME_CAPTURE_FLAG_RE.test(arg))) return true;

    const head = executable.split("/").pop() ?? "";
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
