import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { killProcessTree } from '../scheduler-host/proc-util.js';
import { CompanionImportError } from './types.js';

export function importedProcessEnvironment(selected: NodeJS.ProcessEnv = {}, host: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const basics = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
    'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROGRAMDATA', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']);
  const nameOf = (name: string) => platform === 'win32' ? name.toUpperCase() : name;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(host)) if (typeof value === 'string' && basics.has(name.toUpperCase())) env[nameOf(name)] = value;
  for (const [name, value] of Object.entries(selected)) if (typeof value === 'string') env[nameOf(name)] = value;
  return env;
}

export function runImportedProcess(input: {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number;
  input?: string; noOutputTimeoutMs?: number; maxOutputBytes?: number;
  windowsVerbatimArguments?: boolean;
  signal: AbortSignal; assertOwner(): void;
}): Promise<{ stdout: string; exitCode: number }> {
  input.assertOwner();
  if (input.signal.aborted) return Promise.reject(new CompanionImportError('AUTOMATION_CANCELLED'));
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, { cwd: input.cwd, env: input.env,
      detached: process.platform !== 'win32', windowsHide: true, windowsVerbatimArguments: input.windowsVerbatimArguments,
      stdio: [input.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let bytes = 0; const chunks: Buffer[] = [];
    let failure: string | undefined; let settled = false;
    let forced: ReturnType<typeof setTimeout> | undefined;
    let idleTimeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => { clearTimeout(timeout); clearInterval(ownerTimer); clearTimeout(forced); clearTimeout(idleTimeout); input.signal.removeEventListener('abort', abort); };
    const finish = (code: number | null) => {
      if (settled) return; settled = true; cleanup();
      if (failure) reject(new CompanionImportError(failure));
      else { try { input.assertOwner(); resolve({ stdout: Buffer.concat(chunks).toString('utf8'), exitCode: code ?? 1 }); } catch { reject(new CompanionImportError('OWNER_CHANGED')); } }
    };
    const stop = (reason: string) => {
      if (failure || settled) return;
      failure = reason;
      killProcessTree(child.pid, child, () => { forced = setTimeout(() => finish(null), 2000); });
    };
    const abort = () => stop('AUTOMATION_CANCELLED');
    input.signal.addEventListener('abort', abort, { once: true });
    if (input.signal.aborted) abort();
    const timeout = setTimeout(() => stop('AUTOMATION_TIMEOUT'), input.timeoutMs);
    const ownerTimer = setInterval(() => { try { input.assertOwner(); } catch { stop('OWNER_CHANGED'); } }, 250);
    const activity = () => {
      clearTimeout(idleTimeout);
      if (input.noOutputTimeoutMs && !settled && !failure) idleTimeout = setTimeout(() => stop('AUTOMATION_TIMEOUT'), input.noOutputTimeoutMs);
    };
    activity();
    child.stdout!.on('data', (chunk: Buffer) => {
      activity();
      const limit = Math.min(input.maxOutputBytes ?? 2 * 1024 * 1024, 2 * 1024 * 1024);
      if (input.maxOutputBytes === undefined && bytes + chunk.length > limit) stop('AUTOMATION_OUTPUT_TOO_LARGE');
      else if (bytes < limit) chunks.push(chunk.subarray(0, limit - bytes));
      bytes += chunk.length;
    });
    child.stderr!.on('data', activity);
    child.stdin?.on('error', () => { });
    child.stdin?.end(input.input);
    child.once('error', () => { failure = 'AUTOMATION_COMMAND_FAILED'; finish(null); });
    child.once('close', finish);
  });
}

const CORE_CREDENTIAL_SETTING_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE)|^(?:command_(?:literal|argument|input)|content_retry)_/i;

const EXTENDED_CREDENTIAL_SETTING_NAME = /(?:PASSPHRASE|PASS_PHRASE|PRIVATE|SIGNING)|(?:^|_)(?:PASS|PWD|CRED|CREDS|PSK|HMAC|SIGNATURE|ACCESS_ID|SESSION_ID|WEBHOOK_URL|DSN|PAT|PIN|OTP|TOTP|PASSCODE|JWT|BEARER|CERT|CERTIFICATE|PEM|SALT|MNEMONIC|SEED|RECOVERY)(?:_|$)|^CODE$/i;

const BOOLEAN_SWITCH_SETTING_NAME = /(?:^|_)(?:ENABLED|DISABLED|HEADLESS|UNBUFFERED)(?:_|$)|(?:^|_)(?:FORCE|REQUIRE|OBSERVE|ALLOW|USE|ENABLE|DISABLE)_|(?:^|_)(?:DEBUG|VERBOSE|PROXIES|STEALTH|SEND_READ_RECEIPTS)$/i;

function isNamedBooleanSwitch(name: string, value: string): boolean {
  return BOOLEAN_SWITCH_SETTING_NAME.test(name) && /^(?:true|false)$/i.test(value);
}

function isCredentialSetting(name: string, value: string): boolean {
  if (CORE_CREDENTIAL_SETTING_NAME.test(name)) return true;
  if (!EXTENDED_CREDENTIAL_SETTING_NAME.test(name)) return false;
  return !isNamedBooleanSwitch(name, value);
}

const KNOWN_SECRET_VALUE = /^(?:sk-(?:proj-|ant-|or-|live-|test-|svcacct-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{16,}|pk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=_-]{16,}|SG\.[A-Za-z0-9_-]{16,}|dop_v1_[a-f0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{20,}|\d{6,15}:[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})$|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const AUTH_SCHEME_VALUE = /^(?:Bearer|Basic|Token)\s+\S{8,}$/i;

const CONNECTION_PASSWORD_PARAM = /(?:^|;)[ \t]*(?:Password|Pwd|SharedAccessKey|AccountKey)[ \t]*=[ \t]*[^;\s]+/i;

const CREDENTIAL_PATH_SEGMENT = /(?:secret|token|credential|password|passwd|private|id_rsa|id_ed25519|\.(?:pem|key|p12|pfx|jks|kdbx)$)/i;

const PATH_SETTING_NAME = /(?:^|_)(?:PATH|DIR|HOME|ROOT|CWD|WORKDIR|WORKSPACE|SHELL|BIN|FOLDER|SOCKET)$/i;

const ORDINARY_CONFIG_WORDS = new Set([
  'local', 'remote', 'agent', 'auto', 'manual', 'default', 'none', 'null',
  'strict', 'relaxed', 'normal', 'standard', 'minimal', 'full', 'compact', 'natural',
  'enabled', 'disabled', 'active', 'inactive', 'always', 'never',
  'allow', 'deny', 'allowlist', 'denylist', 'open', 'closed', 'public', 'inherit', 'ignore',
  'docker', 'modal', 'daytona', 'singularity', 'sandbox', 'ssh', 'host', 'native', 'builtin', 'custom',
  'headless', 'browser', 'desktop', 'mobile', 'web', 'cli', 'gui', 'tui',
  'debug', 'info', 'warn', 'warning', 'error', 'fatal', 'trace', 'silent', 'quiet', 'verbose',
  'low', 'medium', 'high', 'fast', 'slow',
  'system', 'development', 'production', 'staging', 'test',
  'http', 'https', 'stdio', 'sse', 'websocket', 'polling', 'long_polling', 'webhook',
  'json', 'yaml', 'toml', 'plain', 'markdown', 'html', 'xml', 'csv', 'utf-8', 'utf8', 'ascii', 'utc',
  'bash', 'zsh', 'sh', 'fish', 'cmd', 'powershell', 'pwsh',
  'human', 'bot', 'assistant', 'admin', 'root', 'guest',
  'all', 'any', 'read', 'write', 'readonly', 'readwrite', 'sync', 'async', 'stream', 'batch',
]);

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function hasConnectionCredentials(value: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.password || url.username) return true;
      for (const [param, paramValue] of url.searchParams) {
        if (paramValue && isCredentialSetting(param, paramValue)) return true;
      }
    } catch {
      return /:\/\/[^/\s@]*:[^/\s@]+@/.test(value);
    }
  }
  return CONNECTION_PASSWORD_PARAM.test(value);
}

function isReadableIdentifier(value: string): boolean {
  if (!/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)+$/.test(value)) return false;
  return value.split(/[._-]/).every(part =>
    /^(?:[A-Z][a-z]{1,20}|[a-z]{2,20}|[A-Z]{2,6}|v?\d{1,3})$/.test(part),
  );
}

function isReadablePathSegment(segment: string): boolean {
  if (segment === '~' || segment === '.' || segment === '..') return true;
  if (/^[A-Za-z]:$/.test(segment)) return true;
  if (/^\.[A-Za-z0-9._-]{1,40}$/.test(segment)) return !/[A-Z]/.test(segment) || !/\d/.test(segment);
  if (isReadableIdentifier(segment)) return true;
  return /^(?:[A-Za-z][a-z0-9._ -]{0,39}|[A-Z0-9_-]{1,16}|[a-z0-9._ -]{1,40})$/.test(segment)
    && !(segment.length >= 16 && /[a-zA-Z]/.test(segment) && /\d/.test(segment) && shannonEntropy(segment) >= 3.3);
}

function isOrdinarySystemPath(value: string): boolean {
  if (value === '.' || value === '..' || value === '/') return true;
  if (value.includes('//') || value.includes('://')) return false;
  const unixPath = /^(?:\/|~\/|\.\.?\/)[A-Za-z0-9._/@ -]{1,240}$/.test(value);
  const windowsPath = /^[A-Za-z]:[\\/][A-Za-z0-9._\\/@ -]{1,240}$/.test(value);
  if (!unixPath && !windowsPath) return false;
  const segments = value.split(/[\\/]/).filter(Boolean);
  return segments.length > 0 && segments.every(segment =>
    !CREDENTIAL_PATH_SEGMENT.test(segment) && !KNOWN_SECRET_VALUE.test(segment) && isReadablePathSegment(segment),
  );
}

function isHighEntropySecret(value: string): boolean {
  if (value.length < 20 || value.length > 4096 || /\s/.test(value)) return false;
  if (/^[0-9a-f]{32,}$/i.test(value)) return shannonEntropy(value) >= 3.0;
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(value)) return false;
  if (isOrdinarySystemPath(value)) return false;
  if (isReadableIdentifier(value)) return false;
  const hasLower = /[a-z]/.test(value);
  const hasUpper = /[A-Z]/.test(value);
  const hasDigit = /\d/.test(value);
  const hasBase64Symbol = /[+/=]/.test(value);
  const hasOtherSymbol = /[._~-]/.test(value);
  const classes = Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasBase64Symbol || hasOtherSymbol);
  const entropy = shannonEntropy(value);
  if (classes >= 3 && (hasDigit || hasBase64Symbol) && entropy >= 3.5) return true;
  return value.length >= 24 && (hasLower || hasUpper) && hasDigit && entropy >= 3.5;
}

function isSecretLikeValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return KNOWN_SECRET_VALUE.test(trimmed)
    || AUTH_SCHEME_VALUE.test(trimmed)
    || hasConnectionCredentials(trimmed)
    || isHighEntropySecret(trimmed);
}

function isOrdinaryPublicValue(value: string): boolean {
  return /^(?:true|false|yes|no|on|off|0|1)$/i.test(value)
    || /^[+-]?\d{1,6}(?:\.\d{1,4})?$/.test(value)
    || ORDINARY_CONFIG_WORDS.has(value.toLowerCase());
}

function isNamedPublicImportSetting(name: string, value: string): boolean {
  return (/(?:^|_)(?:ENABLED|DISABLED|COUNT|RETRIES|RETRY|LIMIT|TIMEOUT|INTERVAL|SIZE|TEMPERATURE|TOP_P|HEADLESS|UNBUFFERED)(?:_|$)|^(?:MAX_|MIN_|PYTHONUNBUFFERED$)/i.test(name)
      && /^(?:true|false|[+-]?\d+(?:\.\d+)?)$/i.test(value))
    || (/(?:^|_)(?:FORCE|REQUIRE|OBSERVE|ALLOW|USE|ENABLE|DISABLE)_|(?:^|_)(?:DEBUG|VERBOSE|PROXIES|STEALTH|SEND_READ_RECEIPTS)$/i.test(name)
      && /^(?:true|false|0|1)$/i.test(value))
    || /(?:^|_)(?:HOST|BIND|ADDRESS)$/i.test(name) && (/^(?:localhost|\[?::1?\]?)$/i.test(value) || isIP(value) !== 0)
    || /(?:^|_)(?:MODE|TRANSPORT)$/i.test(name) && /^(?:websocket|polling|long_polling|webhook|http|https|stdio|sse)$/i.test(value)
    || /(?:^|_)POLICY$/i.test(name) && /^(?:allowlist|denylist|open|closed|disabled)$/i.test(value)
    || /(?:^|_)BOT_NAME$/i.test(name)
    || /^FEISHU_DOMAIN$/i.test(name) && /^(?:feishu|lark)$/i.test(value)
    || /^(LANG|LANGUAGE|LC_ALL|LC_CTYPE)$/i.test(name) && /^(?:C|POSIX|[a-z]{2,3}(?:[_-][a-z]{2})?)(?:\.UTF-?8)?$/i.test(value)
    || /^(?:[A-Z0-9]+_)*REGION$/i.test(name) && /^(?:[a-z]{2}|global|[a-z]{2}(?:-[a-z]+)+-\d)$/i.test(value)
    || /^(?:DEBUG|VERBOSE|CI|NO_COLOR|FORCE_COLOR)$/i.test(name) && /^(?:true|false|0|1)$/i.test(value)
    || /(?:^|_)PORT$/i.test(name) && /^\d{1,5}$/.test(value) && Number(value) <= 65535
    || /^LOG_LEVEL$/i.test(name) && /^(?:trace|debug|info|warn|warning|error|fatal|silent)$/i.test(value)
    || /^NODE_ENV$/i.test(name) && /^(?:development|production|test)$/i.test(value);
}

export function isNonDataImportSetting(name: string, value: string): boolean {
  if (isCredentialSetting(name, value) || isSecretLikeValue(value)) return false;
  return isNamedPublicImportSetting(name, value);
}

export function isPublicImportSetting(name: string, value: string): boolean {
  if (isCredentialSetting(name, value) || isSecretLikeValue(value)) return false;
  if (isOrdinaryPublicValue(value)) return true;
  return isNamedPublicImportSetting(name, value)
    || PATH_SETTING_NAME.test(name) && isOrdinarySystemPath(value)
    || /(?:^|_)(?:USER|USERNAME|LOGIN|LOGNAME|OWNER|AUTHOR)$/i.test(name) && /^[a-z_][a-z0-9._-]{0,31}$/i.test(value)
    || /(?:^|_)THEME$/i.test(name) && /^(?:light|dark|system)$/i.test(value)
    || /(?:^|_)FORMAT$/i.test(name) && /^(?:json|yaml|toml|text|plain|markdown|html|xml|csv)$/i.test(value)
    || /(?:^|_)(?:TZ|TIMEZONE|TIME_ZONE)$/i.test(name) && /^(?:UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2})$/.test(value);
}

export function environmentRedactions(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !isPublicImportSetting(name, value) && value.length > 0));
}

export function createEnvironmentRedactor(env: Record<string, string>, onMatch?: (value: string) => void): (text: string) => string {
  const { values, matcher } = environmentMatcher(env);
  if (!matcher) return text => text;
  return text => text.replace(matcher, value => { onMatch?.(value); return values.get(value)!; });
}

function environmentMatcher(env: Record<string, string>) {
  const values = new Map(Object.entries(environmentRedactions(env)).map(([name, value]) => [value, `[${name}]`]));
  if (!values.size) return { values, matcher: undefined };
  const pattern = [...values.keys()].sort((a, b) => b.length - a.length)
    .map(value => {
      const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return value.length < 8 ? `(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])` : literal;
    }).join('|');
  const matcher = new RegExp(pattern, 'gu');
  return { values, matcher };
}

export function createStreamingEnvironmentRedactor(env: Record<string, string>, onMatch?: (value: string) => void) {
  const { values, matcher } = environmentMatcher(env);
  const overlap = [...values.keys()].reduce((max, value) => Math.max(max, value.length + 2), 2);
  let pending = '', before = '';
  return (text: string, final = false): string => {
    if (!matcher) return text;
    const input = before + pending + text;
    let end = final ? input.length : Math.max(before.length, input.length - overlap);
    if (!final && end > before.length && /[\uD800-\uDBFF]/.test(input[end - 1]!)) end--;
    let output = '', cursor = before.length;
    matcher.lastIndex = cursor;
    let match: RegExpExecArray | null;
    while ((match = matcher.exec(input)) && match.index < end) {
      if (match.index + match[0].length > end) { end = match.index; break; }
      output += input.slice(cursor, match.index) + values.get(match[0])!;
      onMatch?.(match[0]); cursor = match.index + match[0].length;
    }
    output += input.slice(cursor, end);
    pending = input.slice(end); before = input.slice(Math.max(0, end - 2), end);
    return output;
  };
}

export function redactEnvironmentValues(text: string, env: Record<string, string>, onMatch?: (value: string) => void): string {
  return createEnvironmentRedactor(env, onMatch)(text);
}

export function redactEnvironmentData<T>(value: T, env: Record<string, string>): T {
  const redact = createEnvironmentRedactor(env);
  const visit = (child: unknown): unknown => {
    if (typeof child === 'string') return redact(child);
    if (Array.isArray(child)) return child.map(visit);
    if (child && typeof child === 'object') return Object.fromEntries(Object.entries(child).map(([key, nested]) => [redact(key), visit(nested)]));
    return child;
  };
  return visit(value) as T;
}
