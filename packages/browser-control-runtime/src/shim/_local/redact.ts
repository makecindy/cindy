const PATTERNS: Array<[RegExp, string]> = [
  [/\b(bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1[redacted]'],
  [/\b((?:api[_-]?key|apikey|token|secret|password|passwd|pwd)["'\s:=]+)[^\s"',}]{6,}/gi, '$1[redacted]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+@/gi, '$1[redacted]@'],
  [/\b(sk|ghp|gho|xoxb|xoxp|AKIA)[_-][A-Za-z0-9]{8,}/g, '[redacted]'],
  [/\bxapp-[0-9]-[A-Za-z0-9-]{8,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, '[redacted]'],
  [/\bya29\.[0-9A-Za-z_-]{10,}/g, '[redacted]'],
];

export function redactSensitiveText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

export function redactToolPayloadText(text: string): string {
  return redactSensitiveText(text);
}
