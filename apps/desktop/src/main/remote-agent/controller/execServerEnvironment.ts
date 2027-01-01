const PLAIN_VALUE = /^[\w.,:=@+-]{0,256}$/;
const UTF8_LOCALE = /^(?:C|POSIX|UTF-8|(?:C|[a-z]{2,3}(?:_[a-z]{2})?)\.UTF-?8)$/i;
const PLAIN_PAGER = /^cat$/;

const KEPT_VARIABLES: ReadonlyMap<string, RegExp> = new Map([
  ...['PAGER', 'GIT_PAGER', 'GH_PAGER'].map((name) => [name, PLAIN_PAGER] as const),
  ...['LANG', 'LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME']
    .map((name) => [name, UTF8_LOCALE] as const),
  ...[
    'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
    'CI', 'NODE_ENV', 'RUST_LOG', 'RUST_BACKTRACE', 'PYTHONUNBUFFERED', 'PYTHONDONTWRITEBYTECODE', 'GIT_TERMINAL_PROMPT',
    'CODEX_CI', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_VERSION', 'CODEX_PERMISSION_PROFILE',
    'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS',
  ].map((name) => [name, PLAIN_VALUE] as const),
]);

const LOCAL_BASE_POLICY = { inherit: 'core', ignoreDefaultExcludes: true, exclude: [], set: {}, includeOnly: [] };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function keptVariables(value: unknown): { kept: Record<string, string>; dropped: number } {
  const entries = Object.entries(asRecord(value) ?? {});
  const kept = entries.filter((entry): entry is [string, string] => (
    typeof entry[1] === 'string' && KEPT_VARIABLES.get(entry[0])?.test(entry[1]) === true
  ));
  return { kept: Object.fromEntries(kept), dropped: entries.length - kept.length };
}

function matchesPath(pattern: unknown): boolean {
  if (typeof pattern !== 'string') return false;
  const source = pattern.replace(/[^\w*?]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i').test('PATH');
}

function inheritsPath(policy: Record<string, unknown>): boolean {
  const exclude = Array.isArray(policy.exclude) ? policy.exclude : [];
  const includeOnly = Array.isArray(policy.includeOnly) ? policy.includeOnly : [];
  return (policy.inherit === 'all' || policy.inherit === 'core')
    && !exclude.some(matchesPath)
    && (includeOnly.length === 0 || includeOnly.some(matchesPath));
}

export function localStartEnvironment(
  params: unknown,
  localEnv: NodeJS.ProcessEnv,
  localLimits: Readonly<Record<string, string>> = {},
): { params: Record<string, unknown>; dropped: number } {
  const record = asRecord(params) ?? {};
  const policy = asRecord(record.envPolicy) ?? LOCAL_BASE_POLICY;
  const env = keptVariables(record.env);
  const set = keptVariables(policy.set);
  const localPath = Object.entries(localEnv).find(([name, value]) => name.toUpperCase() === 'PATH' && value !== undefined);
  return {
    params: {
      ...record,
      env: { ...env.kept, ...(localPath && !inheritsPath(policy) ? { [localPath[0]]: localPath[1] } : {}), ...localLimits },
      envPolicy: { ...policy, set: set.kept },
    },
    dropped: env.dropped + set.dropped,
  };
}
