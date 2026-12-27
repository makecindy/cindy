interface RedactRule {
  name: string;
  pattern: RegExp;
  replace: (...args: string[]) => string;
}

function tag(name: string): string {
  return `<redacted:${name}>`;
}

const SENSITIVE_FIELD_NAMES =
  'password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|access[_-]?key[_-]?id|' +
  'secret[_-]?access[_-]?key|refresh[_-]?token|access[_-]?token|id[_-]?token|client[_-]?secret|' +
  'private[_-]?key|credential|credentials|authorization|cookie|session[_-]?key';

const PREFIXED_SENSITIVE_FIELD = `(?<![\\w-])([\\w-]*(?:${SENSITIVE_FIELD_NAMES}))`;

const EXACT_SENSITIVE_FIELD = new RegExp(`(?:^|-)(?:${SENSITIVE_FIELD_NAMES})$`, 'i');

const PRESENCE_VALUE = /^(?:true|false|null|undefined)$/i;

const AUTH_HEADER_NAMES = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key';

const AUTH_SCHEMES = 'Bearer|Basic|Digest|Negotiate|NTLM|Token|Bot|ApiKey|AWS4-HMAC-SHA256';

const RULES: readonly RedactRule[] = [
  {
    name: 'auth-header',
    pattern: new RegExp(`\\b(${AUTH_HEADER_NAMES})\\s*:\\s*[^\\n]*`, 'gi'),
    replace: (_m, name: string) => `${name}: ${tag('auth-header')}`,
  },
  {
    name: 'sensitive-field-quoted-key',
    pattern: new RegExp(
      `((\\\\?['"\`])[\\w-]*(?:${SENSITIVE_FIELD_NAMES})\\2\\s*[:=]\\s*)` +
        `(?:(\\\\?['"\`])(?:\\\\[^\\n]|(?!\\3)[^\\n\\\\])*\\\\?\\3|[^\\s&;,]+)`,
      'gi',
    ),
    replace: (_m, keyPart: string) => `${keyPart}${tag('sensitive-field')}`,
  },
  {
    name: 'sensitive-field-json',
    pattern: new RegExp(
      `(\\\\?"(?:${SENSITIVE_FIELD_NAMES})\\\\?"\\s*:\\s*\\\\?")(?:[^"\\\\]|\\\\.)*(\\\\?")`,
      'gi',
    ),
    replace: (_m, head: string, tail: string) => `${head}${tag('sensitive-field')}${tail}`,
  },
  {
    name: 'sensitive-field-auth-scheme',
    pattern: new RegExp(
      `${PREFIXED_SENSITIVE_FIELD}\\s*[:=]\\s*(?:${AUTH_SCHEMES})\\b[^\\n]*`,
      'gi',
    ),
    replace: (_m, name: string) => `${name}=${tag('sensitive-field')}`,
  },
  {
    name: 'sensitive-field-quoted',
    pattern: new RegExp(
      `${PREFIXED_SENSITIVE_FIELD}\\s*[:=]\\s*(['"\`])(?:\\\\[^\\n]|(?!\\2)[^\\n\\\\])*\\\\?\\2`,
      'gi',
    ),
    replace: (_m, name: string) => `${name}=${tag('sensitive-field')}`,
  },
  {
    name: 'sensitive-field-kv',
    pattern: new RegExp(`${PREFIXED_SENSITIVE_FIELD}\\s*[:=]\\s*([^\\s&;,"']+)`, 'gi'),
    replace: (match, name: string, value: string) =>
      PRESENCE_VALUE.test(value) && !EXACT_SENSITIVE_FIELD.test(name)
        ? match
        : `${name}=${tag('sensitive-field')}`,
  },
  {
    name: 'sensitive-cli-argument',
    pattern: new RegExp(
      `(?<![\\w-])(--[\\w-]*(?:${SENSITIVE_FIELD_NAMES}))(\\\\?['"\`]?\\s*,\\s*|\\s+)` +
        `(?:(\\\\?['"\`])(?:\\\\[^\\n]|(?!\\3)[^\\n\\\\])*\\\\?\\3|(?!-)[^\\s,'"\`]+)`,
      'gi',
    ),
    replace: (_m, flag: string, separator: string) =>
      `${flag}${separator}${tag('sensitive-field')}`,
  },

  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
    replace: () => tag('jwt'),
  },
  {
    name: 'bearer',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi,
    replace: () => `Bearer ${tag('bearer')}`,
  },
  {
    name: 'sk-key',
    pattern: /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}/g,
    replace: () => tag('sk-key'),
  },
  {
    name: 'github-token',
    pattern: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g,
    replace: () => tag('github-token'),
  },
  {
    name: 'gitlab-token',
    pattern: /\bgl(?:pat|oas|ptt|dt|rt|cbt|ft|soat|imt|agent)-[A-Za-z0-9_.-]{16,}/g,
    replace: () => tag('gitlab-token'),
  },
  {
    name: 'npm-token',
    pattern: /\bnpm_[A-Za-z0-9]{30,}/g,
    replace: () => tag('npm-token'),
  },
  {
    name: 'google-oauth-token',
    pattern: /\bya29\.[A-Za-z0-9_-]{16,}/g,
    replace: () => tag('google-oauth-token'),
  },
  {
    name: 'cloud-access-key',
    pattern:
      /\b(?:LTAI[A-Za-z0-9]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
    replace: () => tag('cloud-access-key'),
  },
  {
    name: 'private-key-block',
    pattern:
      /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----|-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*/g,
    replace: () => tag('private-key-block'),
  },

  {
    name: 'url-query-value',
    pattern: /([?&][A-Za-z0-9_.-]+=)([^\s&#"'<>]+)/g,
    replace: (_m, head: string) => `${head}${tag('url-query-value')}`,
  },

  {
    name: 'email',
    pattern: /\b([A-Za-z0-9])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
    replace: (_m, first: string, domain: string) => `${first}***${domain}`,
  },
  {
    name: 'home-user-segment',
    pattern: /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([^/\\\s:*?"<>|]+)/g,
    replace: (_m, prefix: string) => `${prefix}<user>`,
  },
];

export function redact(text: string, homeDir?: string): string {
  let out = text;
  for (const rule of RULES) {
    out = out.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.replace as never);
  }
  const userName = homeUserName(homeDir);
  if (userName && userName.length >= 3) {
    out = out.split(userName).join('<user>');
  }
  return out;
}

export function homeUserName(homeDir?: string): string | null {
  if (!homeDir) return null;
  const parts = homeDir.split(/[/\\]/).filter((s) => s.length > 0);
  const last = parts.at(-1);
  return last && last.length > 0 ? last : null;
}

export const __testing = { RULES, SENSITIVE_FIELD_NAMES, AUTH_HEADER_NAMES, AUTH_SCHEMES };
