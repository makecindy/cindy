// Detects and redacts workflow credentials and common secret patterns before
// automated guide output can be written to disk, uploaded, or published.

export class SecretLeakError extends Error {
  constructor() {
    super('Automated guide output rejected: detected credential or secret material.');
    this.name = 'SecretLeakError';
    this.code = 'SECRET_LEAK_DETECTED';
  }
}

const WORKFLOW_SECRET_ENV_KEYS = ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN'];

const BUILTIN_SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
];

const MIN_SECRET_LENGTH = 8;
const MIN_COMPACT_LENGTH = 12;
const SUFFIX_SLICE_TRIGGER = 24;
const SUFFIX_SLICE_LENGTH = 16;

/**
 * Reads workflow credentials from env. Pass scrub=true at CLI entrypoints so
 * child processes and later code do not retain them in process.env.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ scrub?: boolean }} [options]
 * @returns {string[]}
 */
export function collectWorkflowSecrets(env = process.env, { scrub = false } = {}) {
  /** @type {string[]} */
  const secrets = [];
  for (const key of WORKFLOW_SECRET_ENV_KEYS) {
    const value = typeof env[key] === 'string' ? env[key].trim() : '';
    if (value) secrets.push(value);
    if (scrub) delete env[key];
  }
  return [...new Set(secrets)];
}

/** @param {string} value */
function compactAlnum(value) {
  return value.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/** @param {string} value */
function reverseText(value) {
  return [...value].reverse().join('');
}

/**
 * Precomputes literal and encoded forms of each workflow credential.
 * @param {readonly unknown[]} forbiddenSecrets
 */
function compileSecretNeedles(forbiddenSecrets) {
  /** @type {{ rawLower: string[]; compactLower: string[]; exactCase: string[] }} */
  const compiled = { rawLower: [], compactLower: [], exactCase: [] };
  const seenRaw = new Set();
  const seenCompact = new Set();
  const seenExact = new Set();
  const addRaw = (needle) => {
    if (needle.length >= MIN_SECRET_LENGTH && !seenRaw.has(needle)) {
      seenRaw.add(needle);
      compiled.rawLower.push(needle);
    }
  };
  const addCompact = (needle) => {
    if (needle.length >= MIN_COMPACT_LENGTH && !seenCompact.has(needle)) {
      seenCompact.add(needle);
      compiled.compactLower.push(needle);
    }
  };
  const addExact = (needle) => {
    if (needle.length >= MIN_SECRET_LENGTH && !seenExact.has(needle)) {
      seenExact.add(needle);
      compiled.exactCase.push(needle);
    }
  };

  for (const candidate of forbiddenSecrets ?? []) {
    if (typeof candidate !== 'string') continue;
    const secret = candidate.trim();
    if (secret.length < MIN_SECRET_LENGTH) continue;

    const lower = secret.toLowerCase();
    addRaw(lower);
    addRaw(reverseText(lower));
    addRaw(encodeURIComponent(secret).toLowerCase());
    addRaw(Buffer.from(secret, 'utf8').toString('hex').toLowerCase());

    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    const b64NoPad = b64.replace(/=+$/, '');
    const b64Url = b64NoPad.replace(/\+/g, '-').replace(/\//g, '_');
    const b64AlignedLen = Math.floor(Buffer.byteLength(secret, 'utf8') / 3) * 4;
    addExact(b64);
    addExact(b64NoPad);
    addExact(b64Url);
    if (b64AlignedLen >= 16) {
      addExact(b64.slice(0, b64AlignedLen));
      addExact(b64Url.slice(0, b64AlignedLen));
    }

    const compact = compactAlnum(secret);
    if (compact.length >= MIN_COMPACT_LENGTH) {
      addCompact(compact);
      addCompact(reverseText(compact));
      if (compact.length >= SUFFIX_SLICE_TRIGGER) {
        addCompact(compact.slice(-SUFFIX_SLICE_LENGTH));
      }
      if (compact.length >= SUFFIX_SLICE_LENGTH * 2) {
        addCompact(compact.slice(-SUFFIX_SLICE_LENGTH * 2, -SUFFIX_SLICE_LENGTH));
      }
    }
  }
  return compiled;
}

/**
 * Checks a single string against built-in patterns and compiled secret needles.
 * @param {string} text
 * @param {ReturnType<typeof compileSecretNeedles>} compiled
 */
function textHasSecret(text, compiled) {
  for (const pattern of BUILTIN_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  if (!compiled.rawLower.length && !compiled.compactLower.length && !compiled.exactCase.length) {
    return false;
  }
  for (const needle of compiled.exactCase) {
    if (text.includes(needle)) return true;
  }
  const lower = text.toLowerCase();
  for (const needle of compiled.rawLower) {
    if (lower.includes(needle)) return true;
  }
  if (compiled.compactLower.length) {
    const compact = compactAlnum(text);
    for (const needle of compiled.compactLower) {
      if (compact.includes(needle)) return true;
    }
  }
  return false;
}

/**
 * Collects all strings from a value without failing on nested structures.
 * @param {unknown} value
 * @param {string[]} out
 * @param {Set<unknown>} seen
 */
function collectStrings(value, out, seen) {
  if (typeof value === 'string') {
    if (value) out.push(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key) out.push(key);
    collectStrings(entry, out, seen);
  }
}

/**
 * Returns true if any string in `value` (or its combined serialization) contains
 * a workflow credential or recognizable secret pattern.
 * @param {unknown} value
 * @param {readonly unknown[]} [forbiddenSecrets]
 */
export function hasSecretLeak(value, forbiddenSecrets = []) {
  const compiled = compileSecretNeedles(forbiddenSecrets);
  if (typeof value === 'string') {
    return textHasSecret(value, compiled);
  }
  /** @type {string[]} */
  const parts = [];
  collectStrings(value, parts, new Set());
  for (const part of parts) {
    if (textHasSecret(part, compiled)) return true;
  }
  if (parts.length > 1 && textHasSecret(parts.join('\n'), compiled)) {
    return true;
  }
  return false;
}

/**
 * Throws SecretLeakError if `value` contains any forbidden secret or credential pattern.
 * @param {unknown} value
 * @param {readonly unknown[]} [forbiddenSecrets]
 */
export function assertNoSecrets(value, forbiddenSecrets = []) {
  if (hasSecretLeak(value, forbiddenSecrets)) {
    throw new SecretLeakError();
  }
}

/**
 * Redacts literal/encoded secrets and built-in secret patterns from diagnostic text.
 * @param {string} text
 * @param {readonly unknown[]} [forbiddenSecrets]
 */
export function redactSecrets(text, forbiddenSecrets = []) {
  let out = String(text ?? '');
  for (const pattern of BUILTIN_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const candidate of forbiddenSecrets ?? []) {
    if (typeof candidate !== 'string') continue;
    const secret = candidate.trim();
    if (secret.length < MIN_SECRET_LENGTH) continue;
    const forms = new Set([
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret, 'utf8').toString('base64'),
      Buffer.from(secret, 'utf8').toString('base64').replace(/=+$/, ''),
      Buffer.from(secret, 'utf8').toString('hex'),
    ]);
    for (const form of forms) {
      if (form.length < MIN_SECRET_LENGTH) continue;
      out = out.split(form).join('[REDACTED]');
    }
  }
  return out;
}
