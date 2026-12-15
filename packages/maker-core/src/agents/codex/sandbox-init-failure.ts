const BWRAP_LINE_PREFIX = 'bwrap: ';

const MAX_SHAPE_LINES = 64;

export function isBwrapSandboxInitFailureOutput(output: string | null | undefined): boolean {
  if (!output) return false;
  const lines = output.split('\n');
  let nonEmpty = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    nonEmpty += 1;
    if (nonEmpty > MAX_SHAPE_LINES) return false;
    if (!line.startsWith(BWRAP_LINE_PREFIX)) return false;
  }
  return nonEmpty > 0;
}

export const CODEX_SANDBOX_INIT_FAILURE_NOTE =
  '[Cindy] The Codex command sandbox (bubblewrap) failed to initialize on this restricted Linux host — ' +
  'the command above was never executed. This typically means the host blocks unprivileged user ' +
  'namespaces or network namespace setup (CAP_NET_ADMIN). Retrying the same command will fail ' +
  'identically; do not retry. Tell the user the sandbox cannot start in this environment and that ' +
  'they can either switch this task to Full access (their explicit choice) or run Cindy on a host ' +
  'that permits sandbox namespaces.';

const COMMAND_INVOKES_BWRAP_RE = /(^|[\s/\\;|&('"`])bwrap(\s|$|['"`)])/;

export function commandInvokesBwrap(command: string | null | undefined): boolean {
  if (!command) return false;
  return COMMAND_INVOKES_BWRAP_RE.test(command);
}

export function annotateSandboxInitFailure(
  fullText: string,
  isError: boolean,
  command?: string | null,
): string {
  if (!isError || commandInvokesBwrap(command) || !isBwrapSandboxInitFailureOutput(fullText)) {
    return fullText;
  }
  return `${fullText.trimEnd()}\n\n${CODEX_SANDBOX_INIT_FAILURE_NOTE}`;
}
