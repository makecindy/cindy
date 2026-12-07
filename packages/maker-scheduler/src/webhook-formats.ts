import { normalizePluginEventSources, samePluginEventScope, type SchedulePluginEventSource } from './plugin-events.js';

export const WEBHOOK_FIELD_NAMES = [
  'event',
  'action',
  'deliveryId',
  'repository',
  'number',
  'sender',
  'headSha',
  'conclusion',
] as const;
export type WebhookFieldName = (typeof WEBHOOK_FIELD_NAMES)[number];

export type WebhookFieldSource = { header: string } | { body: string };
export type WebhookTimestampSource = { header: string } | { param: string };

export interface WebhookHmacSignature {
  type: 'hmac';
  algorithm: 'sha256' | 'sha512';
  header: string;
  separator?: ' ' | ',';
  key?: string;
  prefix?: string;
  encoding: 'hex' | 'base64';
  payload: string;
  secret: 'text' | 'whsec';
  timestamp?: { source: WebhookTimestampSource; unit: 's' | 'ms'; toleranceSec: number };
}

export interface WebhookTokenSignature {
  type: 'token';
  header: string;
  prefix?: string;
}

export interface WebhookFormat {
  version: 1;
  signature: WebhookHmacSignature | WebhookTokenSignature | null;
  fields: Partial<Record<WebhookFieldName, WebhookFieldSource[]>>;
  ping?: string[];
}

export type WebhookSecretKind = 'hmac-text' | 'hmac-whsec' | 'token';

const MAX_FORMAT_BYTES = 4_096;
const MAX_SOURCES = 5;
const MAX_PING = 5;
const MAX_PAYLOAD_LENGTH = 200;
const HEADER = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PARAM = /^[A-Za-z0-9_-]{1,32}$/;
const BODY_PATH = /^[A-Za-z0-9_]{1,64}(?:\.[A-Za-z0-9_]{1,64}|\[\d{1,3}\]){0,9}$/;
const PREFIX = /^[\x20-\x7e]{1,16}$/;
const PING_EVENT = /^[\x21-\x7e]{1,100}$/;
const TEMPLATE_TOKEN = /\{([^{}]*)\}/g;
const TEMPLATE_LITERAL = /^[\x20-\x7a\x7c\x7e]*$/;
const TEXT_SECRET = /^[\x21-\x7e]{8,512}$/;
const WHSEC_SECRET = /^whsec_[A-Za-z0-9+/]+={0,2}$/;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function hasOnlyKeys(value: Json, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => key in value) && keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

function parseSource(value: unknown): WebhookFieldSource | null {
  if (!isObject(value)) return null;
  if (hasOnlyKeys(value, ['header']) && typeof value.header === 'string' && HEADER.test(value.header)) {
    return { header: value.header };
  }
  if (hasOnlyKeys(value, ['body']) && typeof value.body === 'string' && BODY_PATH.test(value.body)) {
    return { body: value.body };
  }
  return null;
}

function templateTokens(template: string): string[] | null {
  if (template.length === 0 || template.length > MAX_PAYLOAD_LENGTH) return null;
  const tokens: string[] = [];
  let last = 0;
  for (const match of template.matchAll(TEMPLATE_TOKEN)) {
    if (!TEMPLATE_LITERAL.test(template.slice(last, match.index))) return null;
    tokens.push(match[1]!);
    last = (match.index ?? 0) + match[0].length;
  }
  return TEMPLATE_LITERAL.test(template.slice(last)) ? tokens : null;
}

function validToken(token: string, keyed: boolean): boolean {
  if (token === 'body') return true;
  if (token.startsWith('header:')) return HEADER.test(token.slice('header:'.length));
  if (token.startsWith('param:')) return keyed && PARAM.test(token.slice('param:'.length));
  return false;
}

function parseHmac(value: Json): WebhookHmacSignature | null {
  const required = ['type', 'algorithm', 'header', 'encoding', 'payload', 'secret'];
  if (!hasOnlyKeys(value, required, ['separator', 'key', 'prefix', 'timestamp'])) return null;
  const { algorithm, header, separator, key, prefix, encoding, payload, secret, timestamp } = value;
  if (algorithm !== 'sha256' && algorithm !== 'sha512') return null;
  if (typeof header !== 'string' || !HEADER.test(header)) return null;
  if (separator !== undefined && separator !== ' ' && separator !== ',') return null;
  if (key !== undefined && (typeof key !== 'string' || !PARAM.test(key))) return null;
  if (prefix !== undefined && (typeof prefix !== 'string' || !PREFIX.test(prefix))) return null;
  if (encoding !== 'hex' && encoding !== 'base64') return null;
  if (secret !== 'text' && secret !== 'whsec') return null;
  if (typeof payload !== 'string') return null;
  const keyed = key !== undefined;
  const tokens = templateTokens(payload);
  if (!tokens || tokens.filter((token) => token === 'body').length !== 1) return null;
  if (!tokens.every((token) => validToken(token, keyed))) return null;

  const signature: WebhookHmacSignature = {
    type: 'hmac',
    algorithm,
    header,
    encoding,
    payload,
    secret,
    ...(separator !== undefined ? { separator } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
  };
  if (timestamp === undefined) return signature;
  if (!isObject(timestamp) || !hasOnlyKeys(timestamp, ['source', 'unit', 'toleranceSec'])) return null;
  const { source, unit, toleranceSec } = timestamp;
  if (unit !== 's' && unit !== 'ms') return null;
  if (!Number.isInteger(toleranceSec) || (toleranceSec as number) < 10 || (toleranceSec as number) > 3_600) return null;
  let parsedSource: WebhookTimestampSource | null = null;
  if (isObject(source) && hasOnlyKeys(source, ['param'])) {
    if (keyed && typeof source.param === 'string' && PARAM.test(source.param)) parsedSource = { param: source.param };
  } else if (isObject(source) && hasOnlyKeys(source, ['header'])) {
    if (typeof source.header === 'string' && HEADER.test(source.header)) parsedSource = { header: source.header };
  }
  if (!parsedSource) return null;
  const signed = 'param' in parsedSource ? `param:${parsedSource.param}` : `header:${parsedSource.header}`;
  if (!tokens.includes(signed)) return null;
  return { ...signature, timestamp: { source: parsedSource, unit, toleranceSec: toleranceSec as number } };
}

function parseSignature(value: unknown): WebhookHmacSignature | WebhookTokenSignature | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  if (value.type === 'hmac') return parseHmac(value) ?? undefined;
  if (value.type !== 'token' || !hasOnlyKeys(value, ['type', 'header'], ['prefix'])) return undefined;
  const { header, prefix } = value;
  if (typeof header !== 'string' || !HEADER.test(header)) return undefined;
  if (prefix !== undefined && (typeof prefix !== 'string' || !PREFIX.test(prefix))) return undefined;
  return { type: 'token', header, ...(prefix !== undefined ? { prefix } : {}) };
}

export function parseWebhookFormat(value: unknown): WebhookFormat | null {
  if (!isObject(value) || !hasOnlyKeys(value, ['version', 'signature', 'fields'], ['ping'])) return null;
  if (value.version !== 1) return null;
  if (JSON.stringify(value).length > MAX_FORMAT_BYTES) return null;
  const signature = parseSignature(value.signature);
  if (signature === undefined) return null;

  if (!isObject(value.fields)) return null;
  const fields: WebhookFormat['fields'] = {};
  for (const [name, sources] of Object.entries(value.fields)) {
    if (!(WEBHOOK_FIELD_NAMES as readonly string[]).includes(name)) return null;
    if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES) return null;
    const parsed = sources.map(parseSource);
    if (parsed.some((source) => source === null)) return null;
    fields[name as WebhookFieldName] = parsed as WebhookFieldSource[];
  }

  const format: WebhookFormat = { version: 1, signature, fields };
  if (value.ping === undefined) return format;
  const { ping } = value;
  if (!Array.isArray(ping) || ping.length === 0 || ping.length > MAX_PING) return null;
  if (!ping.every((name) => typeof name === 'string' && PING_EVENT.test(name))) return null;
  return { ...format, ping: [...new Set(ping as string[])] };
}

export function webhookSecretKind(format: WebhookFormat): WebhookSecretKind | null {
  const { signature } = format;
  if (!signature) return null;
  if (signature.type === 'token') return 'token';
  return signature.secret === 'whsec' ? 'hmac-whsec' : 'hmac-text';
}

function base64ByteLength(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

export function isValidWebhookSecret(kind: WebhookSecretKind, secret: string): boolean {
  if (kind !== 'hmac-whsec') return TEXT_SECRET.test(secret);
  if (!WHSEC_SECRET.test(secret)) return false;
  const bytes = base64ByteLength(secret.slice('whsec_'.length));
  return bytes >= 16 && bytes <= 64;
}

const GITHUB_FIELDS: WebhookFormat['fields'] = {
  event: [{ header: 'x-github-event' }, { header: 'x-webhook-event' }],
  deliveryId: [{ header: 'x-github-delivery' }, { header: 'x-webhook-delivery' }],
  action: [{ body: 'action' }],
  repository: [{ body: 'repository.full_name' }],
  number: [
    { body: 'pull_request.number' },
    { body: 'issue.number' },
    { body: 'check_suite.pull_requests[0].number' },
    { body: 'number' },
  ],
  sender: [{ body: 'sender.login' }],
  headSha: [{ body: 'check_suite.head_sha' }, { body: 'pull_request.head.sha' }],
  conclusion: [{ body: 'check_suite.conclusion' }],
};

const GITLAB_FIELDS: WebhookFormat['fields'] = {
  event: [{ body: 'object_kind' }],
  action: [{ body: 'object_attributes.action' }],
  repository: [{ body: 'project.path_with_namespace' }],
  number: [{ body: 'object_attributes.iid' }, { body: 'merge_request.iid' }],
  sender: [{ body: 'user.username' }],
  headSha: [{ body: 'object_attributes.last_commit.id' }, { body: 'checkout_sha' }, { body: 'object_attributes.sha' }],
  conclusion: [{ body: 'object_attributes.status' }],
};

const STANDARD_SIGNATURE: WebhookHmacSignature = {
  type: 'hmac',
  algorithm: 'sha256',
  header: 'webhook-signature',
  separator: ' ',
  prefix: 'v1,',
  encoding: 'base64',
  payload: '{header:webhook-id}.{header:webhook-timestamp}.{body}',
  secret: 'whsec',
  timestamp: { source: { header: 'webhook-timestamp' }, unit: 's', toleranceSec: 300 },
};

const HUB_SHA256 = (header: string): WebhookHmacSignature => ({
  type: 'hmac',
  algorithm: 'sha256',
  header,
  prefix: 'sha256=',
  encoding: 'hex',
  payload: '{body}',
  secret: 'text',
});

export type ScheduleWebhookPresetId =
  | 'github'
  | 'gitea'
  | 'bitbucket'
  | 'linear'
  | 'gitlab'
  | 'gitlab-token'
  | 'standard-webhooks'
  | 'stripe';

export interface ScheduleWebhookPreset {
  id: ScheduleWebhookPresetId;
  label: string;
  format: WebhookFormat;
  secretFrom: 'cindy' | 'sender' | 'either';
  secretField: string;
}

export const SCHEDULE_WEBHOOK_PRESETS: readonly ScheduleWebhookPreset[] = [
  {
    id: 'github',
    label: 'GitHub',
    format: { version: 1, signature: HUB_SHA256('x-hub-signature-256'), fields: GITHUB_FIELDS, ping: ['ping'] },
    secretFrom: 'cindy',
    secretField: 'Secret',
  },
  {
    id: 'gitea',
    label: 'Gitea / Forgejo',
    format: {
      version: 1,
      signature: HUB_SHA256('x-hub-signature-256'),
      fields: {
        ...GITHUB_FIELDS,
        event: [{ header: 'x-gitea-event' }, { header: 'x-forgejo-event' }, { header: 'x-github-event' }],
        deliveryId: [{ header: 'x-gitea-delivery' }, { header: 'x-forgejo-delivery' }, { header: 'x-github-delivery' }],
      },
    },
    secretFrom: 'cindy',
    secretField: 'Secret',
  },
  {
    id: 'bitbucket',
    label: 'Bitbucket Cloud',
    format: {
      version: 1,
      signature: HUB_SHA256('x-hub-signature'),
      fields: {
        event: [{ header: 'x-event-key' }],
        deliveryId: [{ header: 'x-request-uuid' }],
        repository: [{ body: 'repository.full_name' }],
        number: [{ body: 'pullrequest.id' }],
        sender: [{ body: 'actor.nickname' }],
        headSha: [{ body: 'pullrequest.source.commit.hash' }],
      },
    },
    secretFrom: 'cindy',
    secretField: 'Secret',
  },
  {
    id: 'linear',
    label: 'Linear',
    format: {
      version: 1,
      signature: { type: 'hmac', algorithm: 'sha256', header: 'linear-signature', encoding: 'hex', payload: '{body}', secret: 'text' },
      fields: {
        event: [{ header: 'linear-event' }],
        deliveryId: [{ header: 'linear-delivery' }],
        action: [{ body: 'action' }],
        number: [{ body: 'data.number' }],
        sender: [{ body: 'actor.name' }],
      },
    },
    secretFrom: 'sender',
    secretField: 'Signing secret',
  },
  {
    id: 'gitlab',
    label: 'GitLab',
    format: {
      version: 1,
      signature: STANDARD_SIGNATURE,
      fields: { ...GITLAB_FIELDS, deliveryId: [{ header: 'webhook-id' }, { header: 'idempotency-key' }] },
    },
    secretFrom: 'either',
    secretField: 'Signing token',
  },
  {
    id: 'gitlab-token',
    label: 'GitLab (Secret token)',
    format: {
      version: 1,
      signature: { type: 'token', header: 'x-gitlab-token' },
      fields: { ...GITLAB_FIELDS, deliveryId: [{ header: 'x-gitlab-event-uuid' }, { header: 'idempotency-key' }] },
    },
    secretFrom: 'either',
    secretField: 'Secret token',
  },
  {
    id: 'standard-webhooks',
    label: 'Standard Webhooks',
    format: {
      version: 1,
      signature: STANDARD_SIGNATURE,
      fields: { event: [{ body: 'type' }], deliveryId: [{ header: 'webhook-id' }] },
    },
    secretFrom: 'sender',
    secretField: 'Signing secret',
  },
  {
    id: 'stripe',
    label: 'Stripe',
    format: {
      version: 1,
      signature: {
        type: 'hmac',
        algorithm: 'sha256',
        header: 'stripe-signature',
        separator: ',',
        key: 'v1',
        encoding: 'hex',
        payload: '{param:t}.{body}',
        secret: 'text',
        timestamp: { source: { param: 't' }, unit: 's', toleranceSec: 300 },
      },
      fields: { event: [{ body: 'type' }], deliveryId: [{ body: 'id' }] },
    },
    secretFrom: 'sender',
    secretField: 'Signing secret',
  },
];

export const DEFAULT_SCHEDULE_WEBHOOK_PRESET: ScheduleWebhookPresetId = 'github';

export const GITHUB_APP_EVENTS = [
  'pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread',
  'issue_comment', 'check_run', 'check_suite', 'status', 'issues', 'push', 'workflow_run', 'release',
] as const;

export function scheduleWebhookPreset(id: string): ScheduleWebhookPreset | undefined {
  return SCHEDULE_WEBHOOK_PRESETS.find((preset) => preset.id === id);
}

export type ScheduleWebhookSource =
  | { preset: 'github-app'; repositories: string[]; number?: number }
  | { preset: 'plugin'; sources: SchedulePluginEventSource[] }
  | { preset: ScheduleWebhookPresetId; signed?: boolean; repository?: string; number?: number }
  | { preset: 'custom'; format: WebhookFormat };

export function isManagedWebhookSource(source: ScheduleWebhookSource | undefined): boolean {
  return source?.preset === 'github-app' || source?.preset === 'plugin';
}

export function sameManagedWebhookScope(
  a: { source?: ScheduleWebhookSource; events?: readonly string[] },
  b: { source?: ScheduleWebhookSource; events?: readonly string[] },
): boolean {
  if (a.source?.preset === 'plugin' && b.source?.preset === 'plugin') {
    return samePluginEventScope(a.source.sources, b.source.sources);
  }
  return sameGithubAppScope(a, b);
}

export function sameGithubAppScope(
  a: { source?: ScheduleWebhookSource; events?: readonly string[] },
  b: { source?: ScheduleWebhookSource; events?: readonly string[] },
): boolean {
  if (a.source?.preset !== 'github-app' || b.source?.preset !== 'github-app') return false;
  const canonical = (repositories: readonly string[], events: readonly string[] = [], number?: number) => JSON.stringify([
    [...new Set(repositories.map(repo => repo.trim().toLowerCase()))].sort(),
    [...new Set(events.map(event => event.trim()).filter(Boolean))].sort(),
    number ?? null,
  ]);
  return canonical(a.source.repositories, a.events, a.source.number) === canonical(b.source.repositories, b.events, b.source.number);
}

export function normalizeScheduleWebhookSource(value: unknown): ScheduleWebhookSource {
  if (!isObject(value) || typeof value.preset !== 'string') throw new Error('invalid webhook source');
  if (value.preset === 'github-app') {
    if (!hasOnlyKeys(value, ['preset', 'repositories'], ['number']) || !Array.isArray(value.repositories)
      || !value.repositories.length || value.repositories.length > 50 || value.repositories.some(repo =>
        typeof repo !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo))) {
      throw new Error('GitHub App requires 1–50 repository names (owner/repository)');
    }
    const repositories = [...new Set((value.repositories as string[]).map(repo => repo.toLowerCase()))];
    if (value.number === undefined) return { preset: 'github-app', repositories };
    if (typeof value.number !== 'number' || !Number.isSafeInteger(value.number) || value.number < 1 || repositories.length !== 1) {
      throw new Error('A GitHub item number requires exactly one repository and a positive number');
    }
    return { preset: 'github-app', repositories, number: value.number };
  }
  if (value.preset === 'plugin') {
    if (!hasOnlyKeys(value, ['preset', 'sources'])) throw new Error('invalid webhook source');
    return { preset: 'plugin', sources: normalizePluginEventSources(value.sources) };
  }
  if (value.preset === 'custom') {
    if (!hasOnlyKeys(value, ['preset', 'format'])) throw new Error('invalid webhook source');
    const format = parseWebhookFormat(value.format);
    if (!format) throw new Error('invalid webhook format');
    return { preset: 'custom', format };
  }
  const preset = scheduleWebhookPreset(value.preset);
  if (!preset || !hasOnlyKeys(value, ['preset'], ['signed', 'repository', 'number'])) throw new Error('invalid webhook source');
  if (value.signed !== undefined && typeof value.signed !== 'boolean') throw new Error('invalid webhook source');
  const base = value.signed === false ? { preset: preset.id, signed: false } : { preset: preset.id };
  if (value.repository === undefined && value.number === undefined) return base;
  const repository = typeof value.repository === 'string' ? value.repository.trim().toLowerCase() : '';
  if (!/^[a-z\d_.-]+(?:\/[a-z\d_.-]+)+$/.test(repository) || repository.split('/').some(part => part === '.' || part === '..')
    || typeof value.number !== 'number' || !Number.isSafeInteger(value.number) || value.number < 1) {
    throw new Error('A specific item requires a project path and a positive number');
  }
  return { ...base, repository, number: value.number };
}

export function resolveScheduleWebhookFormat(source: ScheduleWebhookSource | undefined): WebhookFormat | null {
  if (!source) return scheduleWebhookPreset(DEFAULT_SCHEDULE_WEBHOOK_PRESET)!.format;
  if (source.preset === 'github-app' || source.preset === 'plugin') return null;
  if (source.preset === 'custom') return parseWebhookFormat(source.format);
  const preset = scheduleWebhookPreset(source.preset);
  if (!preset) return null;
  return source.signed === false ? { ...preset.format, signature: null } : preset.format;
}

export function scheduleWebhookSecretFrom(source: ScheduleWebhookSource | undefined): 'cindy' | 'sender' | 'either' | null {
  const format = resolveScheduleWebhookFormat(source);
  if (!format?.signature) return null;
  if (source?.preset === 'custom') return 'either';
  return scheduleWebhookPreset(source?.preset ?? DEFAULT_SCHEDULE_WEBHOOK_PRESET)?.secretFrom ?? 'either';
}
