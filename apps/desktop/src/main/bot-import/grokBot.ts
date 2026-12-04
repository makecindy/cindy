import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import JSZip from 'jszip';
import yaml from 'js-yaml';
import { parse as parseToml } from 'smol-toml';
import { parseRoutineInput, type RoutineInput, type RoutineTrigger } from '@cindy/maker-scheduler';
import { validateBotAvatarBuffer } from '../localDb/ipc/botAvatarSelection.js';
import { normalizeBotSkillSlug, validateBotSkillFiles } from '../maker-ipc/botSkillStore.js';
import { isImportedCredentialField, isWebhookCapabilityUrl, urlCredentialValues } from './connectionCatalog.js';
import { captureImportReads, createImportBudget, fingerprint, readImportFile, snapshotFingerprintAsync, type ImportReadBudget } from './files.js';
import {
  CompanionImportError,
  object,
  string,
  type GrokBotReviewApp,
  type GrokBotReviewDraft,
  type GrokBotReviewMemory,
  type GrokBotReviewRoutine,
  type ImportFile,
  type ImportItem,
  type ImportSnapshot,
  type ImportSource,
} from './types.js';

const MAX_TEXT_EXPORT_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_FILES = 1000;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_FILES = 20;
const MAX_BOTS_PER_EXPORT = 64;
const inflateZipEntry = promisify(inflateRaw);

const DOWNLOAD_EXPORT_PATTERNS = [
  /^cindy-grok-bot-export.*\.(?:json|zip|md|txt)$/i,
  /^grok-bot-export.*\.(?:json|zip|md|txt)$/i,
  /^openbot-export.*\.zip$/i,
  /^bot-ai-export.*\.zip$/i,
];

// Tool auth stores are machine-local configuration, not portable skill assets.
const ZIP_CREDENTIAL_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*private[^/]*key[^/]*|(?:id_rsa|id_ed25519|id_ecdsa|cookies?)(?:\.[^/]+)?|\.npmrc|\.pypirc|[._]netrc|\.git-credentials|\.docker\/config\.json|\.aws\/credentials|\.cargo\/credentials(?:\.toml)?)$|\.(?:pem|p12|pfx|key)$/i;
const UNSUPPORTED_ZIP_ENTRY_RE = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)|\.(?:zip|tar|gz|tgz|7z|rar)$/i;

const PLACEHOLDER_VALUE_RE = /^(?:<[^>]{1,64}>|\[redacted\]|redacted|todo|changeme|placeholder|none|null|n\/a|your[_-][a-z0-9_-]+|\$\{[A-Z0-9_]+\}|x{4,}|\*{4,})$/i;

const TOKEN_VALUE_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi;

const SCHEDULE_TRIGGERS = new Set(['', 'schedule', 'scheduled', 'time', 'cron', 'interval', 'daily', 'weekly', 'weekdays', 'monthly', 'hourly']);

/**
 * Prompt the user pastes into a Grok Bot chat so the Bot exports its own state cleanly.
 * Explicitly asks for routine context/dependencies so Cindy's teammate AI can review and
 * adapt automations instead of blindly importing broken cloud-bound tasks.
 */
export const GROK_BOT_EXPORT_PROMPT = `I'm migrating to Cindy and need a clean, machine-readable export of your setup.
Do NOT change, pause, or delete anything in Grok Bot.
Do NOT include any passwords, API keys, tokens, cookies, private keys, or .env contents.

Output ONE valid JSON object with this exact shape:
\`\`\`json
{
  "format": "cindy-grok-bot-export",
  "version": 1,
  "exported_at": "ISO-8601 timestamp",
  "bots": [
    {
      "name": "your name",
      "title": "one-line role/title, or empty",
      "instructions": "your full role, instructions, and lasting rules verbatim",
      "memories": [
        {
          "content": "one durable fact, preference, or workflow summary",
          "topic": "short topic label, or empty",
          "depends_on_grok_bot": false
        }
      ],
      "user_facts": ["each lasting fact you know about me (preferences, timezone, style)"],
      "skills": [
        {
          "name": "skill name",
          "description": "when to use this skill",
          "instructions": "complete skill instructions verbatim",
          "enabled": true
        }
      ],
      "routines": [
        {
          "name": "routine name",
          "instruction": "complete routine prompt verbatim",
          "trigger": "schedule | slack | github | linear | email | webhook | other",
          "schedule_cron": "5-field cron expression in the routine timezone (empty if event-triggered)",
          "timezone": "IANA timezone such as Asia/Shanghai",
          "active": true,
          "context_notes": "what tools, connectors, files, channels, or prior context this routine depends on so another assistant can rebuild it accurately",
          "dependencies": ["tool or connector names this routine needs"],
          "delivery": "where/how the user expects the output"
        }
      ],
      "apps": [
        {
          "name": "connector or plugin name",
          "url": "remote MCP URL if applicable, otherwise empty",
          "notes": "what you use it for (no tokens or logins)"
        }
      ]
    }
  ]
}
\`\`\`

Set "enabled" to false for each skill that is currently disabled.

How to deliver the export:
1. If you can write to my local computer's Downloads folder, write it to \`~/Downloads/.cindy-grok-bot-export-<your-name-slug>.json.part\` first and then rename it to \`~/Downloads/cindy-grok-bot-export-<your-name-slug>.json\`.
2. Otherwise save \`cindy-grok-bot-export-<your-name-slug>.json\` and attach it to your reply, OR paste the entire JSON in a single \`\`\`json code block so I can copy it directly into Cindy.`;

export interface GrokBotInstallation {
  installed: boolean;
  appPath?: string;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Read-only existence probe for Grok Bot desktop install/config markers; never reads secrets or cookies. */
export async function detectGrokBotInstallation(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<GrokBotInstallation> {
  const appCandidates = platform === 'darwin'
    ? ['/Applications/Grok Bot.app', path.join(home, 'Applications', 'Grok Bot.app')]
    : platform === 'win32'
      ? [
        ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Programs', 'Grok Bot', 'Grok Bot.exe')] : []),
        ...(env.PROGRAMFILES ? [path.join(env.PROGRAMFILES, 'Grok Bot', 'Grok Bot.exe')] : []),
      ]
      : [];

  let appPath: string | undefined;
  for (const candidate of appCandidates) {
    if (await pathExists(candidate)) {
      appPath = candidate;
      break;
    }
  }
  if (appPath) return { installed: true, appPath };

  const dataCandidates = platform === 'darwin'
    ? [path.join(home, '.grokbot'), path.join(home, 'Library', 'Application Support', 'Grok Bot')]
    : platform === 'win32'
      ? [path.join(home, '.grokbot'), ...(env.APPDATA ? [path.join(env.APPDATA, 'Grok Bot')] : [])]
      : [path.join(home, '.grokbot'), path.join(home, '.config', 'Grok Bot')];

  for (const candidate of dataCandidates) {
    if (await pathExists(candidate)) return { installed: true };
  }
  return { installed: false };
}

export function sanitizeGrokBotText(text: string): string {
  return text.replace(TOKEN_VALUE_RE, '[redacted]');
}

function slugify(value: string, fallback = 'grok-bot'): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || fallback;
}

function entryId(prefix: string, seed: unknown): string {
  return `${prefix}-${fingerprint(seed).slice(0, 20)}`;
}

function grokCredentialField(name: string, value: unknown): boolean {
  return name.split('.').some(part => grokCredentialSegment(part, value));
}

function grokCredentialSegment(name: string, value: unknown): boolean {
  // A model's numeric token budget is not a token. Apply this exception only
  // to the exact setting and a numeric value, not to arbitrary credential data.
  if (/^(?:min|max)[_-]?(?:(?:input|output|completion|new|context)[_-]?)?tokens$/i.test(name)
    && (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      || typeof value === 'string' && /^\d+$/.test(value.trim()))) return false;
  return isImportedCredentialField(name) || /^seed[_-]?phrase$/i.test(name);
}

function assertNoResourceUrlCredentials(text: string): void {
  for (const [candidate] of text.matchAll(/https?:\/\/[^\s<>"'`\\]+/gi)) {
    let url: URL;
    try { url = new URL(candidate); } catch { continue; }
    if (url.username || url.password || isWebhookCapabilityUrl(url)) throw new CompanionImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
    for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
      for (const [key, value] of params) {
        if (grokCredentialField(key, value) || /^(?:(?:x-amz-|x-goog-)?signature|sig)$/i.test(key)) assertPlaceholderSecret(value);
      }
    }
  }
}

const GROK_APP_FIELDS = ['apps', 'connectors', 'plugins'] as const;
const GROK_APP_URL_FIELDS = ['url', 'mcp_url', 'mcpUrl'] as const;

function parseGrokConnectorUrl(value: string): URL | undefined {
  if (!/^https?:\/\/[^\s<>"']+$/i.test(value)) return undefined;
  try { return new URL(value); } catch { return undefined; }
}

function manifestConnectors(bots: Iterable<Record<string, unknown>>): Set<Record<string, unknown>> {
  return new Set([...bots].flatMap(bot => GROK_APP_FIELDS.flatMap(field =>
    Array.isArray(bot[field]) ? bot[field].map(object) : [])));
}

function isPrivateConnectorUrl(connectors: ReadonlySet<Record<string, unknown>>, record: Record<string, unknown>, key: string, value: unknown): boolean {
  return typeof value === 'string' && connectors.has(record)
    && GROK_APP_URL_FIELDS.some(field => field === key) && !!parseGrokConnectorUrl(value.trim());
}

function assertNoSecretKeys(value: unknown, manifestBots?: ReadonlySet<Record<string, unknown>>): void {
  const connectors = manifestConnectors(manifestBots ?? []);
  // YAML aliases may visit the same object first as ordinary metadata and
  // later as a credential. Verify each object once under each classification.
  const seenPublic = new WeakSet<object>();
  const seenCredential = new WeakSet<object>();
  const visit = (node: unknown, credential: boolean, depth: number, privateConnectorUrl = false): void => {
    if (!node || typeof node !== 'object') {
      if (credential) assertPlaceholderSecret(node);
      if (!privateConnectorUrl && typeof node === 'string') assertNoResourceUrlCredentials(node);
      return;
    }
    const seen = credential ? seenCredential : seenPublic;
    if (seen.has(node)) return;
    if (depth > 64) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
    seen.add(node);
    const record = node as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const child = record[key];
      // OpenBot's manifest key names a Bot. A key in any other object is
      // classified by the same policy as a skill resource or connection.
      const botIdentity = key === 'key' && typeof child === 'string' && manifestBots?.has(record);
      const privateUrl = isPrivateConnectorUrl(connectors, record, key, child);
      visit(child, credential || !botIdentity && grokCredentialField(key, child), depth + 1, privateUrl);
    }
  };
  visit(value, false, 0);
}

function assertPlaceholderSecret(value: unknown): void {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (text && !PLACEHOLDER_VALUE_RE.test(text)) {
    throw new CompanionImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
  }
}

/** Only repair delimiters and trailing commas, never punctuation in a quoted value. */
function repairJsonSyntax(raw: string): string {
  const changes: string[] = [];
  let start = 0;
  let quote: '"' | '”' | undefined;
  const replace = (index: number, value: string) => {
    changes.push(raw.slice(start, index), value);
    start = index + 1;
  };
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) {
        if (quote === '”') replace(i, '"');
        quote = undefined;
      } else if (quote === '”' && char === '"') replace(i, '\\"');
    } else if (char === '"' || char === '“') {
      quote = char === '"' ? '"' : '”';
      if (char === '“') replace(i, '"');
    } else if (char === ',') {
      let next = i + 1;
      while (next < raw.length && /\s/.test(raw[next])) next++;
      if (raw[next] === '}' || raw[next] === ']') replace(i, '');
    }
  }
  return changes.length ? changes.join('') + raw.slice(start) : raw;
}

/** JSON.parse validates syntax but collapses repeated members. Check their
 * decoded names in the original text before trusting the parsed object. */
function parseUnambiguousJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const scopes: Array<Set<string> | undefined> = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '{' || char === '[') {
      scopes.push(char === '{' ? new Set() : undefined);
    } else if (char === '}' || char === ']') {
      scopes.pop();
    } else if (char === '"') {
      const start = index++;
      let escaped = false;
      while (text[index] !== '"') {
        if (text[index] === '\\') { escaped = true; index++; }
        index++;
      }
      const members = scopes.at(-1);
      if (!members) continue;
      let next = index + 1;
      while (/\s/.test(text[next] ?? '')) next++;
      if (text[next] !== ':') continue;
      const key = escaped ? JSON.parse(text.slice(start, index + 1)) as string : text.slice(start + 1, index);
      if (members.has(key)) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
      members.add(key);
    }
  }
  return parsed;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const text = raw.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  const parse = (candidate: string) => parseUnambiguousJson(candidate) as Record<string, unknown>;
  try { return parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const repaired = repairJsonSyntax(text);
  if (repaired !== text) {
    try { return parse(repaired); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return undefined;
}

/** Shared decoding for manifests and skills. An explicitly textual resource
 * must decode before we inspect it. Only opaque, unmarked assets may skip
 * text validation, and those are carried as bytes only. */
function decodeGrokText(bytes: Buffer, required: boolean) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const hasUtf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('Unexpected NUL in text');
    return { encoding, text };
  }
  catch {
    if (required || hasUtf8Bom || encoding !== 'utf-8') throw new CompanionImportError('SOURCE_EXPORT_INVALID');
    return undefined;
  }
}

/** Java-properties continuation, escaping and separators are applied before
 * validating key segments and decoded values. Comments are never continued. */
function* propertyAssignments(text: string): Iterable<[string, string]> {
  const parts: string[] = [];
  const decode = (input: string) => input.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_, hex: string | undefined, char: string | undefined) => {
    if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
    if (char === 'u') throw new CompanionImportError('SOURCE_EXPORT_INVALID');
    return char === 't' ? '\t' : char === 'r' ? '\r' : char === 'n' ? '\n' : char === 'f' ? '\f' : char ?? '';
  });
  for (const [, physical] of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const line = physical.replace(/^[\t \f]+/, '');
    if (!parts.length && (!line || /^[#!]/.test(line))) continue;
    if ((line.match(/\\+$/)?.[0].length ?? 0) % 2) { parts.push(line.slice(0, -1)); continue; }
    const logical = parts.length ? parts.join('') + line : line;
    parts.length = 0;
    const match = /^((?:\\.|[^\s:=\\])+)[\t \f]*(?:[=:][\t \f]*)?(.*)$/.exec(logical);
    if (!match) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
    yield [decode(match[1]!), decode(match[2]!)];
  }
}

function assertAssignment(key: string, value: string): void {
  if (grokCredentialField(key, value)) assertPlaceholderSecret(value);
  assertNoResourceUrlCredentials(value);
}

/** Validate decoded text before publishing it. Only the runtime entry uses canonical UTF-8. */
function sanitizeGrokBotResource(name: string, bytes: Buffer): { bytes: Buffer; text?: string } {
  const structured = /\.(?:json|ya?ml|toml)$/i.test(name);
  const assignments = /\.(?:ini|cfg|conf|properties)$/i.test(name);
  const declaredText = structured || assignments || /\.(?:md|txt|py|js|[cm]js|ts|sh|ps1)$/i.test(name);
  const decoded = decodeGrokText(bytes, declaredText);
  if (!decoded) return { bytes };
  const { text, encoding } = decoded;
  const content = text.replace(/^\uFEFF/, '');
  assertNoResourceUrlCredentials(content);
  const inspectConfig = (value: unknown) => assertNoSecretKeys(value);
  const skillEntry = /(?:^|\/)SKILL\.md$/i.test(name);
  const frontmatter = skillEntry
    ? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1]
    : undefined;
  if (structured || frontmatter !== undefined) {
    try {
      if (/\.json$/i.test(name)) inspectConfig(parseUnambiguousJson(content));
      else if (/\.toml$/i.test(name)) inspectConfig(parseToml(content));
      else yaml.loadAll(frontmatter ?? content, inspectConfig, { schema: yaml.JSON_SCHEMA });
    } catch (error) {
      if (error instanceof CompanionImportError) throw error;
      throw new CompanionImportError('SOURCE_EXPORT_INVALID');
    }
  } else if (/\.properties$/i.test(name)) {
    for (const [key, value] of propertyAssignments(content)) assertAssignment(key, value);
  } else if (assignments) {
    for (const [, key, value] of content.matchAll(/^[\t ]*["']?([\w.-]+)["']?[\t ]*[:=][\t ]*(.*)$/gm)) {
      const scalar = value.trim().replace(/^(['"])(.*)\1$/, '$2');
      assertAssignment(key, scalar);
    }
  }
  const sanitized = sanitizeGrokBotText(skillEntry ? content : text);
  if (skillEntry) return { bytes: encoding === 'utf-8' && sanitized === text ? bytes : Buffer.from(sanitized, 'utf8'), text: sanitized };
  if (sanitized === text) return { bytes, text };
  const encoded = Buffer.from(sanitized, encoding === 'utf-8' ? 'utf8' : 'utf16le');
  return { bytes: encoding === 'utf-16be' ? encoded.swap16() : encoded, text: sanitized };
}

function extractJsonDocument(text: string): Record<string, unknown> {
  const direct = tryParseJsonObject(text);
  if (direct) return direct;

  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)\n```/gi;
  const fencedCandidates: string[] = [];
  for (let match = fenceRe.exec(text); match; match = fenceRe.exec(text)) {
    if (match[1]) fencedCandidates.push(match[1]);
  }
  for (const candidate of fencedCandidates.reverse()) {
    const parsed = tryParseJsonObject(candidate);
    if (parsed) return parsed;
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseJsonObject(text.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }

  throw new CompanionImportError('SOURCE_EXPORT_INVALID');
}

interface NormalizedGrokSkill {
  key: string;
  name: string;
  description: string;
  files: ImportFile[];
  enabled?: false;
  issue?: 'SKILL_ATTACHMENT_UNSUPPORTED' | 'IMPORT_ITEM_FAILED';
}

/** Null means the archive listed this resource but policy excludes its bytes. */
type GrokZipFiles = Map<string, { bytes: Buffer; executable: boolean } | null>;

interface NormalizedGrokRoutine {
  name: string;
  instruction: string;
  trigger: string;
  scheduleCron?: string;
  scheduleObject?: Record<string, unknown>;
  timezone?: string;
  active: boolean;
  contextNotes?: string;
  dependencies: string[];
  delivery?: string;
  raw: Record<string, unknown>;
}

interface NormalizedGrokMemory {
  content: string;
  role: 'reference' | 'user';
  topic?: string;
  dependsOnGrokBot?: boolean;
}

interface NormalizedGrokApp {
  name: string;
  url?: string;
  reviewAddress?: string;
  transport?: 'http' | 'sse';
  notes?: string;
}

interface NormalizedGrokBot {
  key: string;
  name: string;
  title: string;
  instructions: string;
  avatarBytes?: Buffer;
  memories: NormalizedGrokMemory[];
  skills: NormalizedGrokSkill[];
  routines: NormalizedGrokRoutine[];
  apps: NormalizedGrokApp[];
  workspaceFiles: string[];
  exportedAt?: string;
}

function normalizePosixZipPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  if (!normalized || /^(?:\/|[A-Za-z]:)/.test(normalized) || normalized.includes('\0')
    || normalized.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new CompanionImportError('SOURCE_LINK_OUTSIDE_FOLDER');
  }
  return normalized;
}

function buildSkillMarkdown(name: string, description: string, instructions: string): string {
  const cleanName = sanitizeGrokBotText(name).replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'imported-skill';
  const cleanDescription = sanitizeGrokBotText(description || `Imported from Grok Bot: ${cleanName}`).replace(/[\r\n]+/g, ' ').trim().slice(0, 400);
  const body = sanitizeGrokBotText(instructions).trim();
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(body)) return body;
  const yamlQuote = (v: string) => JSON.stringify(v);
  return `---\nname: ${yamlQuote(cleanName)}\ndescription: ${yamlQuote(cleanDescription)}\n---\n\n${body || cleanDescription}\n`;
}

function normalizeInlineSkill(raw: Record<string, unknown>, index: number): NormalizedGrokSkill | undefined {
  const name = sanitizeGrokBotText(string(raw.name) || string(raw.title)).trim();
  const instructions = sanitizeGrokBotText(string(raw.instructions) || string(raw.content) || string(raw.body) || string(raw.markdown)).trim();
  const description = sanitizeGrokBotText(string(raw.description) || string(raw.summary)).trim();
  if (!name && !instructions) return undefined;
  const resolvedName = name || `skill-${index + 1}`;
  const md = buildSkillMarkdown(resolvedName, description, instructions);
  return {
    key: slugify(resolvedName, `skill-${index + 1}`),
    name: resolvedName.slice(0, 80),
    description: (description || `Imported from Grok Bot`).slice(0, 200),
    ...(raw.enabled === false ? { enabled: false } : {}),
    files: [{ name: 'SKILL.md', bytes: sanitizeGrokBotResource('SKILL.md', Buffer.from(md, 'utf8')).bytes, executable: false }],
  };
}

function normalizeMemories(raw: Record<string, unknown>): NormalizedGrokMemory[] {
  const result: NormalizedGrokMemory[] = [];
  const pushMemory = (item: unknown, role: 'reference' | 'user') => {
    if (typeof item === 'string') {
      const content = sanitizeGrokBotText(item).trim();
      if (content) result.push({ content, role });
      return;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const content = sanitizeGrokBotText(string(rec.content) || string(rec.fact) || string(rec.text) || string(rec.summary)).trim();
      if (!content) return;
      const topic = sanitizeGrokBotText(string(rec.topic) || string(rec.category)).trim() || undefined;
      const dependsOnGrokBot = rec.depends_on_grok_bot === true || rec.dependsOnGrokBot === true ? true : undefined;
      result.push({ content, role, topic, dependsOnGrokBot });
    }
  };
  if (Array.isArray(raw.memories)) for (const item of raw.memories) pushMemory(item, 'reference');
  if (Array.isArray(raw.user_facts)) for (const item of raw.user_facts) pushMemory(item, 'user');
  if (Array.isArray(raw.userFacts)) for (const item of raw.userFacts) pushMemory(item, 'user');
  return result;
}

function normalizeRoutines(raw: Record<string, unknown>): NormalizedGrokRoutine[] {
  const rows = Array.isArray(raw.routines) ? raw.routines : [];
  const result: NormalizedGrokRoutine[] = [];
  for (const [index, entry] of rows.entries()) {
    const rec: Record<string, unknown> = JSON.parse(JSON.stringify(object(entry), (_key, value: unknown) =>
      typeof value === 'string' ? sanitizeGrokBotText(value) : value));
    const name = sanitizeGrokBotText(string(rec.name) || string(rec.title)).trim() || `Routine ${index + 1}`;
    const instruction = sanitizeGrokBotText(string(rec.instruction) || string(rec.prompt) || string(rec.description)).trim();
    if (!instruction && !string(rec.name).trim()) continue;
    const scheduleCron = sanitizeGrokBotText(string(rec.schedule_cron) || string(rec.cron) || string(rec.scheduleCron)).trim() || undefined;
    const trigger = string(rec.trigger).trim().toLowerCase() || (rec.schedule || scheduleCron ? 'schedule' : 'other');
    const scheduleObject = rec.schedule && typeof rec.schedule === 'object' && !Array.isArray(rec.schedule)
      ? rec.schedule as Record<string, unknown>
      : undefined;
    const timezone = sanitizeGrokBotText(string(rec.timezone) || string(rec.tz)).trim() || undefined;
    const active = rec.active !== false && rec.enabled !== false && string(rec.state) !== 'paused';
    const contextNotes = sanitizeGrokBotText(string(rec.context_notes) || string(rec.contextNotes) || string(rec.notes)).trim() || undefined;
    const dependencies = Array.isArray(rec.dependencies)
      ? rec.dependencies.map(item => sanitizeGrokBotText(string(item)).trim()).filter(Boolean)
      : [];
    const delivery = sanitizeGrokBotText(string(rec.delivery) || string(rec.output) || string(rec.target)).trim() || undefined;
    result.push({
      name: name.slice(0, 160),
      instruction: instruction || name,
      trigger,
      scheduleCron,
      scheduleObject,
      timezone,
      active,
      contextNotes,
      dependencies,
      delivery,
      raw: rec,
    });
  }
  return result;
}

function normalizeApps(raw: Record<string, unknown>): NormalizedGrokApp[] {
  const rows = GROK_APP_FIELDS.flatMap(field => Array.isArray(raw[field]) ? raw[field] : []);
  const seen = new Set<string>();
  const result: NormalizedGrokApp[] = [];
  for (const entry of rows) {
    let name = '';
    let url: string | undefined;
    let reviewAddress: string | undefined;
    let notes: string | undefined;
    let transport: NormalizedGrokApp['transport'];
    if (typeof entry === 'string') {
      name = sanitizeGrokBotText(entry).trim();
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      name = sanitizeGrokBotText(string(rec.name) || string(rec.id) || string(rec.app)).trim();
      const rawUrl = (GROK_APP_URL_FIELDS.map(field => string(rec[field])).find(Boolean) ?? '').trim();
      const parsed = parseGrokConnectorUrl(rawUrl);
      if (parsed) {
        url = rawUrl;
        if (parsed.protocol === 'http:') {
          // A review-only endpoint keeps its public route prefix. User info,
          // query/fragment and capability path segments never become prose.
          const privateValues = new Set(urlCredentialValues(rawUrl, true));
          const route: string[] = [];
          for (const segment of parsed.pathname.split('/').filter(Boolean)) {
            if (privateValues.has(segment)) break;
            route.push(segment);
          }
          reviewAddress = sanitizeGrokBotText(parsed.origin + (route.length ? '/' + route.join('/') : ''));
        }
      }
      const declared = string(rec.transport).trim().toLowerCase().replace(/[-_]/g, '');
      if (declared === 'sse') transport = 'sse';
      else if (!declared || declared === 'http' || declared === 'streamablehttp') transport = 'http';
      notes = sanitizeGrokBotText(string(rec.notes) || string(rec.description) || string(rec.purpose)).trim() || undefined;
    }
    if (!name) continue;
    const dedupeKey = `${name.toLowerCase()}::${url ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push({ name: name.slice(0, 100), url, notes, transport, reviewAddress });
  }
  return result;
}

function convertScheduleToTrigger(routine: NormalizedGrokRoutine, defaultTimezone: string): { trigger?: RoutineTrigger; summary: string; unsupported?: boolean } {
  const timezone = routine.timezone || defaultTimezone;
  if (!SCHEDULE_TRIGGERS.has(routine.trigger)) {
    return { summary: `${routine.trigger} (event trigger)`, unsupported: true };
  }
  if (routine.scheduleCron) {
    return {
      trigger: { id: 'time', kind: 'cron', expression: routine.scheduleCron, timezone },
      summary: `${routine.scheduleCron} (${timezone})`,
    };
  }
  const sched = routine.scheduleObject;
  if (!sched) {
    return { summary: routine.trigger || 'schedule', unsupported: true };
  }
  const kind = string(sched.kind).toLowerCase();
  const parseTime = (value: string): [number, number] | undefined => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) return undefined;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
    return [hour, minute];
  };
  if (kind === 'hourly') {
    const minute = Number(sched.minute);
    if (Number.isInteger(minute) && minute >= 0 && minute <= 59) {
      const expression = `${minute} * * * *`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'daily') {
    const hm = parseTime(string(sched.time));
    if (hm) {
      const expression = `${hm[1]} ${hm[0]} * * *`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'weekdays') {
    const hm = parseTime(string(sched.time));
    if (hm) {
      const expression = `${hm[1]} ${hm[0]} * * 1-5`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'weekly') {
    const hm = parseTime(string(sched.time));
    const weekday = Number(sched.weekday);
    if (hm && Number.isInteger(weekday) && weekday >= 0 && weekday <= 6) {
      const expression = `${hm[1]} ${hm[0]} * * ${weekday}`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'monthly') {
    const hm = parseTime(string(sched.time));
    const day = Number(sched.day);
    if (hm && Number.isInteger(day) && day >= 1 && day <= 31) {
      const expression = `${hm[1]} ${hm[0]} ${day} * *`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'interval') {
    const amount = Number(sched.amount);
    const unit = string(sched.unit).toLowerCase();
    const mult = unit === 'minutes' ? 60_000 : unit === 'hours' ? 3_600_000 : unit === 'days' ? 86_400_000 : 0;
    if (Number.isFinite(amount) && amount > 0 && mult > 0) {
      const intervalMs = Math.round(amount * mult);
      if (intervalMs >= 60_000) {
        return { trigger: { id: 'time', kind: 'interval', intervalMs }, summary: `Every ${amount} ${unit}` };
      }
    }
  } else if (kind === 'custom') {
    const expression = string(sched.expression).trim();
    if (expression) {
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  }
  return { summary: JSON.stringify(sched).slice(0, 80), unsupported: true };
}

function manifestBotRecords(doc: Record<string, unknown>): Record<string, unknown>[] {
  const format = string(doc.format).trim().toLowerCase();
  let rawBots: Record<string, unknown>[] = [];
  if (Array.isArray(doc.bots)) {
    rawBots = doc.bots.map(object);
  } else if (Array.isArray(doc.agents)) {
    rawBots = doc.agents.map(object);
  } else if (
    string(doc.name).trim()
    && (string(doc.instructions).trim() || string(doc.description).trim() || Array.isArray(doc.memories) || Array.isArray(doc.skills) || Array.isArray(doc.routines))
  ) {
    rawBots = [doc];
  } else if (format && !['cindy-grok-bot-export', 'grok-bot-export', 'openbot-agent-import'].includes(format)) {
    throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  } else {
    throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  }

  if (!rawBots.length) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  if (rawBots.length > MAX_BOTS_PER_EXPORT) throw new CompanionImportError('SOURCE_TOO_MANY_ITEMS');
  return rawBots;
}

function parseDocumentBots(doc: Record<string, unknown>, budget: ImportReadBudget, zipFiles?: GrokZipFiles): NormalizedGrokBot[] {
  const exportedAt = sanitizeGrokBotText(string(doc.exported_at) || string(object(doc.source).exportedAt)).trim() || undefined;
  const rawBots = manifestBotRecords(doc);
  assertNoSecretKeys(doc, new Set(rawBots));

  const usedKeys = new Set<string>();
  const bots: NormalizedGrokBot[] = [];

  for (const [index, raw] of rawBots.entries()) {
    const name = sanitizeGrokBotText(string(raw.name)).trim().slice(0, 120);
    if (!name) continue;
    // Charge the catalog metadata before normalization. Large but valid collections
    // either fit the shared import budget or fail, never succeed with missing rows.
    for (const field of ['memories', 'user_facts', 'userFacts', 'skills', 'routines', 'apps', 'connectors', 'plugins']) {
      const rows = raw[field];
      if (Array.isArray(rows)) budget.reserve(rows.length * 256);
    }
    const baseKey = slugify(string(raw.key) || name, `bot-${index + 1}`);
    let key = baseKey;
    for (let suffix = 2; usedKeys.has(key); suffix++) key = `${baseKey}-${suffix}`;
    usedKeys.add(key);

    const title = sanitizeGrokBotText(string(raw.title)).trim().slice(0, 200);
    const inlineInstructions = sanitizeGrokBotText(string(raw.instructions)).trim();
    let instructions = inlineInstructions || sanitizeGrokBotText(string(raw.description)).trim();

    let avatarBytes: Buffer | undefined;
    const avatarField = string(raw.avatar).trim();
    if (avatarField && zipFiles) {
      const normalizedAvatar = normalizePosixZipPath(avatarField);
      const bytes = zipFiles.get(normalizedAvatar)?.bytes;
      if (bytes && bytes.length > 0 && bytes.length <= MAX_AVATAR_BYTES) {
        try {
          validateBotAvatarBuffer(bytes);
          avatarBytes = bytes;
        } catch {
          // Invalid avatar bytes are ignored so the rest of the bot still imports cleanly.
        }
      }
    }

    const workspaceFiles: string[] = [];
    const filesFolder = string(raw.files).trim();
    if (filesFolder && zipFiles) {
      const prefix = `${normalizePosixZipPath(filesFolder).replace(/\/+$/, '')}/`;
      for (const [entryPath, file] of zipFiles) {
        if (!entryPath.startsWith(prefix)) continue;
        const rel = entryPath.slice(prefix.length);
        if (!rel) continue;
        if (rel === 'INSTRUCTIONS.md' && file) {
          const full = sanitizeGrokBotResource(rel, file.bytes).text!.trim();
          if (full) instructions = inlineInstructions && inlineInstructions !== full
            ? `${inlineInstructions}\n\n${full}` : full;
        } else {
          workspaceFiles.push(sanitizeGrokBotText(rel));
        }
      }
      workspaceFiles.sort();
    }

    const skills: NormalizedGrokSkill[] = [];
    const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
    for (const [skillIndex, entry] of rawSkills.entries()) {
      if (typeof entry === 'string' && zipFiles) {
        const prefix = `${normalizePosixZipPath(entry).replace(/\/+$/, '')}/`;
        const files: ImportFile[] = [];
        let issue: NormalizedGrokSkill['issue'];
        for (const [entryPath, file] of zipFiles) {
          if (!entryPath.startsWith(prefix)) continue;
          const rel = entryPath.slice(prefix.length);
          if (!rel) continue;
          if (sanitizeGrokBotText(rel) !== rel) throw new CompanionImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
          if (!file) { issue = 'SKILL_ATTACHMENT_UNSUPPORTED'; continue; }
          const resource = sanitizeGrokBotResource(rel, file.bytes);
          budget.reserveFile(Math.max(file.bytes.length, resource.bytes.length));
          files.push({
            name: rel,
            bytes: resource.bytes,
            executable: file.executable,
          });
        }
        if (!files.some(file => file.name === 'SKILL.md' && file.bytes.length)) issue ??= 'IMPORT_ITEM_FAILED';
        const folderName = sanitizeGrokBotText(path.posix.basename(prefix.slice(0, -1))) || `skill-${skillIndex + 1}`;
        skills.push({
          key: slugify(folderName, `skill-${skillIndex + 1}`),
          name: folderName.slice(0, 80),
          description: '',
          files: issue ? [] : files,
          issue,
        });
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const inline = normalizeInlineSkill(entry as Record<string, unknown>, skillIndex);
        if (inline) skills.push(inline);
      }
    }
    const originalSkillKeys = new Set(skills.map(skill => skill.key));
    const nextSkillSuffix = new Map<string, number>();
    for (const skill of skills) {
      const base = skill.key;
      let suffix = nextSkillSuffix.get(base);
      if (suffix !== undefined) {
        do { skill.key = `${base}-${suffix++}`; } while (originalSkillKeys.has(skill.key));
      }
      nextSkillSuffix.set(base, suffix ?? 2);
    }

    bots.push({
      key,
      name,
      title,
      instructions,
      avatarBytes,
      memories: normalizeMemories(raw),
      skills,
      routines: normalizeRoutines(raw),
      apps: normalizeApps(raw),
      workspaceFiles,
      exportedAt,
    });
  }

  if (!bots.length) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  return bots;
}

// JSZip parses the directory without inflating it. Use Node's bounded inflater
// on that same entry data so even a false declared size cannot exceed the cap.
async function readBoundedZipEntry(entry: JSZip.JSZipObject, available: number, budget: ImportReadBudget): Promise<Buffer> {
  const data = (entry as JSZip.JSZipObject & { _data?: {
    uncompressedSize: number;
    compressedContent: Buffer;
    compression: { magic: string };
  } })._data;
  if (!data || !Number.isSafeInteger(data.uncompressedSize) || data.uncompressedSize < 0 || !Buffer.isBuffer(data.compressedContent)) {
    throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  }
  const size = data.uncompressedSize;
  if (size > available) throw new CompanionImportError('SOURCE_SNAPSHOT_TOO_LARGE');
  budget.reserveFile(size);
  let bytes: Buffer;
  try {
    if (data.compression.magic === '\x00\x00') bytes = data.compressedContent;
    else if (data.compression.magic === '\x08\x00') bytes = await inflateZipEntry(data.compressedContent, { maxOutputLength: Math.max(1, size) });
    else throw new Error('Unsupported ZIP compression');
  } catch {
    throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  }
  if (bytes.length !== size) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  return bytes;
}

async function readZipExport(buffer: Buffer, budget: ImportReadBudget): Promise<{ doc: Record<string, unknown>; zipFiles: GrokZipFiles }> {
  if (buffer.length > MAX_ZIP_FILE_BYTES) throw new CompanionImportError('SOURCE_FILE_TOO_LARGE');
  let archive: JSZip;
  try {
    archive = await JSZip.loadAsync(buffer);
  } catch {
    throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  }

  const allEntries = Object.values(archive.files);
  if (allEntries.length > MAX_ZIP_FILES) throw new CompanionImportError('SOURCE_TOO_MANY_FILES');
  const rawEntries = allEntries.filter(entry => !entry.dir);

  const normalizedPaths = rawEntries.map(entry => {
    if (typeof entry.unixPermissions === 'number' && (entry.unixPermissions & 0o170000) === 0o120000) {
      throw new CompanionImportError('SOURCE_LINK_OUTSIDE_FOLDER');
    }
    return { entry, path: normalizePosixZipPath(entry.unsafeOriginalName ?? entry.name) };
  });
  // Strip a single wrapping top-level folder if the user re-zipped a directory (ignoring __MACOSX metadata).
  const realEntries = normalizedPaths.filter(item => !item.path.startsWith('__MACOSX/') && path.posix.basename(item.path) !== '.DS_Store');
  const topSegments = new Set(realEntries.map(item => item.path.split('/')[0]));
  const hasRootManifest = realEntries.some(item => /^(?:cindy-import|cindy-grok-bot-export|openbot-import|grok-bot-export)\.json$/i.test(item.path));
  const stripPrefix = !hasRootManifest && topSegments.size === 1 && realEntries.every(item => item.path.includes('/'))
    ? `${[...topSegments][0]}/`
    : '';

  const zipFiles: GrokZipFiles = new Map();
  let totalBytes = 0;
  for (const item of realEntries) {
    const rel = stripPrefix ? item.path.slice(stripPrefix.length) : item.path;
    if (!rel) continue;
    if (zipFiles.has(rel)) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
    if (ZIP_CREDENTIAL_FILE_RE.test(rel)) throw new CompanionImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
    if (UNSUPPORTED_ZIP_ENTRY_RE.test(rel)) {
      zipFiles.set(rel, null);
      continue;
    }
    const bytes = await readBoundedZipEntry(item.entry, MAX_ZIP_UNCOMPRESSED_BYTES - totalBytes, budget);
    totalBytes += bytes.length;
    const mode = item.entry.unixPermissions;
    zipFiles.set(rel, { bytes, executable: typeof mode === 'number' ? (mode & 0o111) !== 0 : rel.endsWith('.sh') });
  }

  const manifestName = ['cindy-import.json', 'cindy-grok-bot-export.json', 'openbot-import.json', 'grok-bot-export.json']
    .find(name => zipFiles.has(name));
  if (!manifestName) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  const manifestBytes = zipFiles.get(manifestName)?.bytes;
  if (!manifestBytes) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  const doc = extractJsonDocument(decodeGrokText(manifestBytes, true)!.text);
  return { doc, zipFiles };
}

export async function parseGrokBotExportBuffer(
  filename: string,
  buffer: Buffer,
  budget = createImportBudget(),
): Promise<NormalizedGrokBot[]> {
  return captureImportReads(budget, async scoped => {
    const readBudget = scoped!;
    const isZip = filename.toLowerCase().endsWith('.zip') || (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50);
    if (isZip) {
      const { doc, zipFiles } = await readZipExport(buffer, readBudget);
      return parseDocumentBots(doc, readBudget, zipFiles);
    }
    if (buffer.length > MAX_TEXT_EXPORT_BYTES) throw new CompanionImportError('SOURCE_FILE_TOO_LARGE');
    readBudget.reserve(buffer.length);
    return parseDocumentBots(extractJsonDocument(decodeGrokText(buffer, true)!.text), readBudget);
  });
}

export async function parseGrokBotExportFromFile(filePath: string, budget = createImportBudget()): Promise<{ bots: NormalizedGrokBot[]; sources: ImportSource[] }> {
  const limit = filePath.toLowerCase().endsWith('.zip') ? MAX_ZIP_FILE_BYTES : MAX_TEXT_EXPORT_BYTES;
  const dir = path.dirname(filePath);
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new CompanionImportError('SOURCE_NOT_REGULAR_FILE');
  const { bytes } = await readImportFile(dir, filePath, undefined, [], limit);
  const bots = await parseGrokBotExportBuffer(path.basename(filePath), bytes, budget);
  const fileHash = fingerprint(filePath).slice(0, 12);
  const sources: ImportSource[] = bots.map((bot, botIndex) => ({
    kind: 'grok-bot',
    agentId: `${fileHash}-${bot.key}`.slice(0, 120),
    name: bot.name,
    root: dir,
    workspace: dir,
    configFile: filePath,
    grokBot: { origin: 'file', filePath, botIndex, botKey: bot.key },
  }));
  return { bots, sources };
}

export async function parseGrokBotExportFromText(rawText: string, budget = createImportBudget()): Promise<{ bots: NormalizedGrokBot[]; sources: ImportSource[] }> {
  const length = Buffer.byteLength(rawText);
  if (!length) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  if (length > MAX_TEXT_EXPORT_BYTES) throw new CompanionImportError('SOURCE_FILE_TOO_LARGE');
  const { bots, sanitizedInline } = await captureImportReads(budget, async scoped => {
    scoped!.reserve(length);
    const doc = extractJsonDocument(rawText);
    const bots = parseDocumentBots(doc, scoped!);
    const connectors = manifestConnectors(manifestBotRecords(doc));
    // The paste source is host-memory only. Its private connector URLs are
    // projected into connection items, never retained in the snapshot source.
    const sanitizedInline = JSON.stringify(doc, function (this: Record<string, unknown>, key, value: unknown) {
      return typeof value === 'string' && !isPrivateConnectorUrl(connectors, this, key, value) ? sanitizeGrokBotText(value) : value;
    });
    return { bots, sanitizedInline };
  });
  const textHash = fingerprint(sanitizedInline).slice(0, 12);
  const sources: ImportSource[] = bots.map((bot, botIndex) => ({
    kind: 'grok-bot',
    agentId: `paste-${textHash}-${bot.key}`.slice(0, 120),
    name: bot.name,
    root: 'grok-bot-paste',
    workspace: 'grok-bot-paste',
    configFile: 'grok-bot-paste.json',
    grokBot: { origin: 'text', inlineText: sanitizedInline, botIndex, botKey: bot.key },
  }));
  return { bots, sources };
}

/** Auto-discover Grok Bot export files saved to ~/Downloads (ignoring .part files and symlinks). */
export async function discoverGrokBotSources(home: string, budget = createImportBudget()): Promise<ImportSource[]> {
  const downloadsDir = path.join(home, 'Downloads');
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(downloadsDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return [];
    throw error;
  }

  const matched: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.') || entry.name.endsWith('.part')) continue;
    if (!DOWNLOAD_EXPORT_PATTERNS.some(pattern => pattern.test(entry.name))) continue;
    const fullPath = path.join(downloadsDir, entry.name);
    try {
      const stat = await fs.lstat(fullPath);
      if (stat.isFile() && !stat.isSymbolicLink()) matched.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore transient files disappearing during scan.
    }
  }
  matched.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results: ImportSource[] = [];
  for (const candidate of matched.slice(0, MAX_DOWNLOAD_FILES)) {
    try {
      const { sources } = await parseGrokBotExportFromFile(candidate.filePath, budget);
      results.push(...sources);
    } catch {
      // Malformed or unrelated files in Downloads should never block discovery of Hermes/OpenClaw or other valid exports.
    }
  }
  return results;
}

/** Build an ImportSnapshot from a Grok Bot source. Memories & automations default to unselected for AI-assisted review. */
export async function inspectGrokBotSource(
  source: ImportSource,
  env: NodeJS.ProcessEnv = process.env,
  budget = createImportBudget(),
): Promise<ImportSnapshot> {
  const ref = source.grokBot;
  if (!ref) throw new CompanionImportError('SOURCE_EXPORT_INVALID');
  const parsed = ref.origin === 'file' && ref.filePath
    ? (await parseGrokBotExportFromFile(ref.filePath, budget)).bots
    : ref.origin === 'text' && ref.inlineText !== undefined
      ? (await parseGrokBotExportFromText(ref.inlineText, budget)).bots
      : [];
  const indexed = parsed[ref.botIndex];
  const bot = indexed?.key === ref.botKey ? indexed : parsed.find(candidate => candidate.key === ref.botKey);
  if (!bot) throw new CompanionImportError('SOURCE_CHANGED');

  const items: ImportItem[] = [];
  const reviewMemories: GrokBotReviewMemory[] = [];
  const reviewRoutines: GrokBotReviewRoutine[] = [];
  const reviewApps: GrokBotReviewApp[] = [];

  // 1. Personality (selected by default)
  const personalityParts = [
    bot.title ? `Role: ${bot.title}` : '',
    bot.instructions,
  ].filter(Boolean);
  if (personalityParts.length) {
    items.push({
      view: {
        id: entryId('personality', [bot.key, 'identity']),
        category: 'personality',
        name: bot.title || bot.name,
        description: bot.instructions.slice(0, 160),
        selected: true,
      },
      role: 'identity',
      text: personalityParts.join('\n\n'),
    });
  }

  // 2. Skills (selected by default; validated against Cindy's skill file rules)
  for (const skill of bot.skills) {
    const slug = normalizeBotSkillSlug(skill.key) || `skill-${fingerprint(skill.key).slice(0, 8)}`;
    let issue = skill.issue;
    if (!issue) {
      try { validateBotSkillFiles(slug, skill.files); }
      catch { issue = 'IMPORT_ITEM_FAILED'; }
    }
    items.push({
      view: {
        id: entryId('skill', [bot.key, skill.key]),
        category: 'skills',
        name: skill.name,
        description: skill.description || undefined,
        selected: !issue,
        enabled: skill.enabled,
        ...(issue ? { issues: [issue] } : {}),
      },
      sourceAlias: slug,
      files: skill.files,
      filesComplete: !issue,
      ...(issue ? { captureIssue: 'IMPORT_ITEM_FAILED' } : {}),
    });
  }

  // 3. Memories & user facts (unselected by default -> AI-assisted review in buddy chat)
  for (const [index, memory] of bot.memories.entries()) {
    const id = entryId(memory.role === 'user' ? 'user-fact' : 'memory', [bot.key, index, memory.content]);
    const label = memory.topic
      ? `${memory.topic}: ${memory.content.slice(0, 64)}`
      : memory.content.slice(0, 72);
    items.push({
      view: {
        id,
        category: 'memory',
        name: label,
        description: memory.content.length > 72 ? memory.content.slice(0, 160) : undefined,
        selected: false,
      },
      role: memory.role === 'user' ? 'user' : undefined,
      text: memory.content,
    });
    reviewMemories.push({
      entryId: id,
      content: memory.content,
      role: memory.role,
      topic: memory.topic,
      dependsOnGrokBot: memory.dependsOnGrokBot,
    });
  }

  // 4. Remote MCP apps (unselected by default) + full connector checklist for review draft
  for (const app of bot.apps) {
    let appEntryId: string | undefined;
    if (app.url && app.transport && !app.reviewAddress) {
      appEntryId = entryId('mcp', [bot.key, app.name, app.url]);
      items.push({
        view: {
          id: appEntryId,
          category: 'connections',
          name: app.name,
          description: app.notes || app.url,
          selected: false,
        },
        mcp: { name: app.name, url: app.url, transport: app.transport, enabled: true },
      });
    }
    reviewApps.push({ name: app.name, entryId: appEntryId,
      url: app.url === app.reviewAddress ? undefined : app.url, reviewAddress: app.reviewAddress, notes: app.notes });
  }

  // 5. Automations (unselected by default, always paused -> AI-assisted context adaptation)
  const defaultTimezone = env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  for (const [index, routine] of bot.routines.entries()) {
    const id = entryId('automation', [bot.key, index, routine.name, routine.instruction]);
    const converted = convertScheduleToTrigger(routine, defaultTimezone);
    const issues: string[] = [];
    if (converted.unsupported) issues.push('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
    const draft = {
      name: routine.name.slice(0, 200),
      prompt: routine.instruction,
      enabled: false,
      silentWhenIdle: false,
    };
    let input: RoutineInput | undefined;
    let captureIssue: string | undefined;
    try {
      input = parseRoutineInput({ ...draft, triggers: converted.trigger ? [converted.trigger] : [] });
    } catch {
      try {
        input = parseRoutineInput({ ...draft, triggers: [] });
        issues.push('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
      } catch {
        // The scheduler rejected the actual text even without a trigger.
        // Keep the original for review; do not create a clipped routine.
        captureIssue = 'SOURCE_AUTOMATION_INVALID';
        issues.unshift(captureIssue);
      }
    }
    items.push({
      view: {
        id,
        category: 'automations',
        name: routine.name,
        description: converted.summary,
        selected: false,
        enabled: false,
        ...(issues.length ? { issues: [...new Set(issues)] } : {}),
      },
      automation: {
        sourceId: `grok-bot-${index + 1}-${slugify(routine.name, 'routine')}`.slice(0, 100),
        input,
        original: routine.raw,
        deliveries: [],
        fingerprint: fingerprint(routine.raw),
      },
      ...(captureIssue ? { captureIssue } : {}),
    });
    reviewRoutines.push({
      entryId: id,
      name: routine.name,
      instruction: routine.instruction,
      trigger: routine.trigger,
      scheduleSummary: converted.summary,
      timezone: routine.timezone,
      active: routine.active,
      contextNotes: routine.contextNotes,
      dependencies: routine.dependencies.length ? routine.dependencies : undefined,
      delivery: routine.delivery,
    });
  }

  const grokBotReview: GrokBotReviewDraft = {
    botName: bot.name,
    exportedAt: bot.exportedAt,
    memories: reviewMemories,
    routines: reviewRoutines,
    apps: reviewApps,
    workspaceFiles: bot.workspaceFiles,
  };

  // Drop raw pasted text once parsed into immutable snapshot items so checkpoints stay lean and redacted.
  const storedSource: ImportSource = ref.origin === 'text'
    ? { ...source, grokBot: { origin: 'text', botIndex: ref.botIndex, botKey: ref.botKey } }
    : source;

  const snapshot: ImportSnapshot = {
    source: storedSource,
    items,
    grokBotReview,
    ...(bot.avatarBytes ? { avatarImageBase64: bot.avatarBytes.toString('base64') } : {}),
    fingerprint: await snapshotFingerprintAsync(items),
  };
  return snapshot;
}

export interface RenderedGrokBotReview {
  markdown: string;
  pendingMemories: number;
  pendingAutomations: number;
  pendingApps: number;
}

/**
 * Render a clean, redacted workspace review document for items not blindly imported.
 * The newly created buddy reads this file when the user asks to review and adapt them.
 */
export function renderGrokBotReviewMarkdown(
  review: GrokBotReviewDraft,
  savedEntryIds: ReadonlySet<string>,
  importedDirectSummary: { personality: number; skills: number; memories: number; automations: number },
): RenderedGrokBotReview | undefined {
  const pendingMemories = review.memories.filter(item => !savedEntryIds.has(item.entryId));
  const pendingRoutines = review.routines.filter(item => !savedEntryIds.has(item.entryId));
  const pendingApps = review.apps.filter(item => !item.entryId || !savedEntryIds.has(item.entryId));

  if (!pendingMemories.length && !pendingRoutines.length && !pendingApps.length && !review.workspaceFiles.length) {
    return undefined;
  }

  const lines: string[] = [
    `# Grok Bot Migration Review — ${review.botName}`,
    '',
    'This file was generated when importing this buddy from Grok Bot. Items listed below were intentionally NOT written directly into Cindy memory or automations so you and the user can filter stale facts and rebuild automations with accurate Cindy context.',
    '',
    '## Already Imported Directly',
    `- Personality / instructions: ${importedDirectSummary.personality}`,
    `- Skills: ${importedDirectSummary.skills}`,
    `- Memories imported directly: ${importedDirectSummary.memories}`,
    `- Automations created directly (paused): ${importedDirectSummary.automations}`,
    '',
  ];

  if (pendingMemories.length) {
    const userFacts = pendingMemories.filter(item => item.role === 'user');
    const workMemories = pendingMemories.filter(item => item.role !== 'user');
    lines.push('## Memories Pending Review');
    lines.push('Review with the user before saving into Cindy memory: drop outdated facts and rewrite anything tied to Grok Bot cloud paths or connectors.');
    lines.push('');
    if (userFacts.length) {
      lines.push('### About the User');
      for (const item of userFacts) {
        const tag = item.dependsOnGrokBot ? ' _(may depend on Grok Bot)_' : '';
        lines.push(`- ${item.content}${tag}`);
      }
      lines.push('');
    }
    if (workMemories.length) {
      lines.push('### Working Memories');
      for (const item of workMemories) {
        const prefix = item.topic ? `**${item.topic}**: ` : '';
        const tag = item.dependsOnGrokBot ? ' _(may depend on Grok Bot)_' : '';
        lines.push(`- ${prefix}${item.content}${tag}`);
      }
      lines.push('');
    }
  }

  if (pendingRoutines.length) {
    lines.push('## Automations Pending Context Adaptation');
    lines.push('Before recreating any routine in Cindy, confirm with the user:');
    lines.push('1. Which local files, projects, Cindy plugins, or MCP tools it should actually use.');
    lines.push('2. Whether results should come back to this buddy conversation (`bindToCurrentSession=true`) or run silently in the background.');
    lines.push('3. That the original routine has been paused/turned off in Grok Bot to avoid duplicate runs.');
    lines.push('');
    for (const routine of pendingRoutines) {
      lines.push(`### ${routine.name}`);
      lines.push(`- **Original trigger**: ${routine.trigger}${routine.scheduleSummary ? ` · ${routine.scheduleSummary}` : ''}`);
      if (routine.timezone) lines.push(`- **Timezone**: ${routine.timezone}`);
      if (routine.active === false) lines.push('- **Original state**: paused');
      if (routine.dependencies?.length) lines.push(`- **Dependencies**: ${routine.dependencies.join(', ')}`);
      if (routine.delivery) lines.push(`- **Expected delivery**: ${routine.delivery}`);
      if (routine.contextNotes) lines.push(`- **Context notes**: ${routine.contextNotes}`);
      lines.push('');
      lines.push('```text');
      lines.push(routine.instruction);
      lines.push('```');
      lines.push('');
    }
  }

  if (pendingApps.length) {
    lines.push('## Original Grok Bot Connectors & Apps');
    lines.push('Logins and OAuth tokens are never exported from Grok Bot. Reconnect only the tools you still need in Cindy Plugins or Settings:');
    lines.push('');
    for (const app of pendingApps) {
      const details = [app.reviewAddress ?? app.url, app.reviewAddress ? 'Review only; not imported automatically.' : undefined, app.notes].filter(Boolean).join(' — ');
      lines.push(`- **${app.name}**${details ? `: ${details}` : ''}`);
    }
    lines.push('');
  }

  if (review.workspaceFiles.length) {
    lines.push('## Original Workspace Files (Not Copied Automatically)');
    lines.push('The Grok Bot export archive listed these workspace files:');
    for (const file of review.workspaceFiles.slice(0, 50)) {
      lines.push(`- \`${file}\``);
    }
    if (review.workspaceFiles.length > 50) {
      lines.push(`- … (${review.workspaceFiles.length - 50} more)`);
    }
    lines.push('');
  }

  return {
    markdown: lines.join('\n'),
    pendingMemories: pendingMemories.length,
    pendingAutomations: pendingRoutines.length,
    pendingApps: pendingApps.length,
  };
}
