const SHELL_DESKTOP_INPUT_PATTERNS: readonly RegExp[] = [
  /\b(?:System Events|com\.apple\.systemevents)\b[\s\S]*?\b(?:keystroke|key code|key down|key up|click|set\s+(?:the\s+)?value|perform\s+action|set\s+selected|increment|decrement)\b/i,
  /\bosascript\b[\s\S]*?\b(?:keystroke|key code|key down|key up)\b/i,
  /(?:^|[\s|&;(`$'"=])(?:\S*\/)?cliclick(?=[\s'"]|$)/i,
  /\bCGEventPost\b|\bCGEventCreate(?:Mouse|Keyboard|ScrollWheel)Event\b|\bCGEvent\s*\(\s*(?:mouseEventSource|keyboardEventSource|scrollWheelEvent2Source)/i,
  /(?:^|[\s|&;(`$'"=])(?:\S*\/)?(?:xdotool|ydotool|xte)\s+(?:key|type|click|mousemove|mousedown|mouseup)\b/i,
  /\bSendKeys\b|\bSendInput\b|\bmouse_event\b|\bkeybd_event\b/i,
  /\b(?:pyautogui|pynput|pydirectinput|robotjs|nut-js|autohotkey)\b|@nut-tree\b/i,
  /(?:^|[\s|&;(`$'"=])(?:\S*\/)?(?:wtype|dotoolc?|xvkbd|nircmdc?)(?:\.exe)?(?=[\s'"]|$)/i,
  /(?:^|[\s|&;(`$/'"=])cua-driver\s+(?!--version\b|version\b|status\b|health\b)[a-z]/i,
];

const READ_ONLY_HEADS: ReadonlySet<string> = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "zgrep",
  "ag",
  "ack",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "wc",
  "nl",
  "cut",
  "sort",
  "uniq",
  "diff",
  "jq",
  "ls",
  "stat",
  "file",
  "xxd",
  "od",
  "strings",
]);
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set([
  "pip",
  "pip3",
  "pipx",
  "uv",
  "brew",
  "npm",
  "pnpm",
  "yarn",
]);
const EXECUTING_FLAGS =
  /^--(?:pre|pre-glob|hostname-bin|pager|ext-diff|textconv|compress-program|exec-path|exec|upload-pack|receive-pack)(?:=|$)/;
const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "grep",
  "log",
  "show",
  "diff",
  "blame",
  "commit",
  "tag",
]);
const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "command",
  "env",
  "time",
  "nohup",
  "nice",
  "exec",
]);

function isReadOnlySegment(segment: string): boolean {
  const tokens = segment
    .trim()
    .replace(/^[({\s]+/, "")
    .split(/\s+/);
  let index = 0;
  let hasEnvAssignment = false;
  while (
    index < tokens.length &&
    (/^\w+=\S*$/.test(tokens[index]!) || COMMAND_WRAPPERS.has(tokens[index]!))
  ) {
    if (/^\w+=/.test(tokens[index]!)) hasEnvAssignment = true;
    index += 1;
  }
  if (hasEnvAssignment) return false;
  const head = (tokens[index] ?? "").split("/").pop() ?? "";
  if (
    tokens
      .slice(index + 1)
      .some(
        (token) =>
          EXECUTING_FLAGS.test(token) ||
          (head === "git" && /^-c(?:$|\S)/.test(token) && token !== "-C"),
      )
  )
    return false;
  if (READ_ONLY_HEADS.has(head)) return true;
  if (head === "cat") return !/>|<</.test(segment);
  if (head === "sed") return isPrintOnlySed(shellWords(segment).slice(1));
  if (PACKAGE_MANAGERS.has(head)) {
    const sub =
      tokens.slice(index + 1).find((token) => !token.startsWith("-")) ?? "";
    return /^(?:install|add|i|info|show|view|search|list|ls|uninstall|remove|outdated)$/.test(
      sub,
    );
  }
  if (head === "git") {
    const sub =
      tokens
        .slice(index + 1)
        .find((token) => !token.startsWith("-") && !token.includes("/")) ?? "";
    return READ_ONLY_GIT_SUBCOMMANDS.has(sub);
  }
  return false;
}

export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let depth = 0;
  let backtick = false;
  const flush = () => {
    if (current.trim().length > 0) segments.push(current);
    current = "";
  };
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    const next = command[index + 1];
    if (ch === "\\" && quote !== "'") {
      current += ch + (next ?? "");
      index += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "$" && next === "(") {
        depth += 1;
        current += "$(";
        index += 1;
        continue;
      } else if (quote === '"' && ch === ")" && depth > 0) depth -= 1;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "`") {
      backtick = !backtick;
      current += ch;
      continue;
    }
    if (ch === "(" || (ch === "$" && next === "(")) {
      depth += 1;
      current += ch === "$" ? "$(" : "(";
      if (ch === "$") index += 1;
      continue;
    }
    if (ch === ")" && depth > 0) {
      depth -= 1;
      current += ch;
      continue;
    }
    if (
      depth === 0 &&
      !backtick &&
      (ch === ";" || ch === "|" || ch === "&" || ch === "\n")
    ) {
      if ((ch === "|" || ch === "&") && next === ch) index += 1;
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

export function shellWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index]!;
    if (ch === "\\" && quote !== "'") {
      current += segment[index + 1] ?? "";
      index += 1;
      started = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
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

function isPrintOnlySed(args: string[]): boolean {
  const options = args.filter(
    (word) => word.startsWith("-") && word.length > 1,
  );
  if (
    options.length === 0 ||
    !options.every(
      (word) =>
        (/^-[nEr]+$/.test(word) && /n/.test(word)) ||
        word === "-E" ||
        word === "-r",
    )
  )
    return false;
  const operands = args.filter(
    (word) => !(word.startsWith("-") && word.length > 1),
  );
  const script = operands[0];
  if (script === undefined) return false;
  const withoutRegex = script.replace(/\/(?:\\.|[^/\\])*\//g, "");
  return /^[\s0-9,;$!{}pPdDqQnN=~+\-^]*$/.test(withoutRegex);
}

const SUBSTITUTION_RE =
  /\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`|[<>]\(([^()]*)\)/g;

function substitutionBodies(segment: string): string[] {
  const bodies: string[] = [];
  for (const match of segment.matchAll(SUBSTITUTION_RE)) {
    bodies.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  if (bodies.length === 0 && /\$\(|`|[<>]\(/.test(segment))
    bodies.push(segment);
  return bodies;
}

export function extractExecutedShellSegments(command: string): string[] {
  if (typeof command !== "string" || command.length === 0) return [];
  const normalized = command.replace(/\\\r?\n/g, "");
  const executedParts: string[] = [];
  for (const segment of splitShellSegments(normalized)) {
    if (!isReadOnlySegment(segment)) executedParts.push(segment);
    else executedParts.push(...substitutionBodies(segment));
  }
  return executedParts;
}

export function extractExecutedShellText(command: string): string {
  return extractExecutedShellSegments(command).join(" ; ");
}

export function isShellDesktopInputCommand(command: string): boolean {
  const executed = extractExecutedShellText(command);
  if (executed.length === 0) return false;
  return SHELL_DESKTOP_INPUT_PATTERNS.some((pattern) => pattern.test(executed));
}

export const SHELL_DESKTOP_INPUT_DENIAL_CODE =
  "SHELL_DESKTOP_INPUT_NOT_ALLOWED";

export const SHELL_DESKTOP_INPUT_DENIAL_REASON =
  `${SHELL_DESKTOP_INPUT_DENIAL_CODE}: desktop keyboard and mouse input goes only through the ` +
  "cindy_computer tools (set_value, type_text, click, press_key, hotkey). Shell-synthesized " +
  "input (osascript System Events keystroke/click, clipboard paste via keystroke, cliclick, " +
  "CGEvent scripts, the cua-driver CLI) is not an alternative: it ignores the target window, " +
  "secure fields and the person using this computer. If cindy_computer refused or could not " +
  "deliver the input, report that result and stop instead of simulating keys.";
