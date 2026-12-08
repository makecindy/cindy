import { extractExecutedShellSegments } from "./desktop-input-shell.js";

/**
 * Matches desktop Chromium-family macOS `.app/Contents/MacOS/<binary>` paths that register
 * with LaunchServices and pollute macOS Dock `recent-apps` when spawned in headless mode.
 *
 * Deliberately excludes Playwright's `chrome-headless-shell` (not an `.app` bundle) and
 * `Google Chrome for Testing.app` (separate testing bundle).
 */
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

const VAR_ASSIGNMENT_RE =
  /(?:^|[\s;(])(?:(?:export|local|readonly|declare(?:\s+-\w+)*)\s+)?([A-Za-z_]\w*)=([^\n;]+)/g;

export function isMacosHeadlessChromeBundleCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "darwin") return false;
  const segments = extractExecutedShellSegments(command);
  if (segments.length === 0) return false;

  const assignedChromeVars = new Set<string>();
  for (const segment of segments) {
    if (
      MACOS_CHROMIUM_APP_BUNDLE_RE.test(segment) &&
      HEADLESS_OR_CAPTURE_FLAG_RE.test(segment)
    ) {
      return true;
    }
    for (const match of segment.matchAll(VAR_ASSIGNMENT_RE)) {
      const varName = match[1];
      const rhs = match[2];
      if (varName && rhs && MACOS_CHROMIUM_APP_BUNDLE_RE.test(rhs)) {
        assignedChromeVars.add(varName);
      }
    }
  }

  if (assignedChromeVars.size === 0) return false;

  for (const segment of segments) {
    if (!HEADLESS_OR_CAPTURE_FLAG_RE.test(segment)) continue;
    for (const varName of assignedChromeVars) {
      const varRefRe = new RegExp(`\\$(?:\\{${varName}\\}|${varName}\\b)`);
      if (varRefRe.test(segment)) return true;
    }
  }

  return false;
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
