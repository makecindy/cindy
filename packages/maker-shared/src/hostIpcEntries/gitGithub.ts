import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const boolean = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const nullableText = { ...text, nullable: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const enumText = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true });

const setupMode = enumText('login', 'refresh');
const organization = bounded(128);
const setupStart = optional(object({ mode: optional(setupMode), organization: optional(organization) }));
const number = { type: 'number' } as const;
const nullableNumber = { ...number, nullable: true } as const;
const download = object({
  phase: enumText('preparing', 'queued', 'downloading', 'retrying', 'verifying', 'installing',
    'paused', 'completed', 'failed', 'cancelled'),
  loaded: number,
  total: nullableNumber,
  percent: nullableNumber,
  speedBps: number,
  etaSeconds: nullableNumber,
  attempt: optional(integer),
  retryReason: optional(enumText('slow', 'network', 'timeout', 'server')),
});
const setupState = object({
  phase: enumText('idle', 'checking', 'downloading', 'installing', 'authorizing', 'connected', 'error', 'cancelled'),
  mode: optional(setupMode),
  organization: optional(bounded(39)),
  download: optional(download),
  percent: optional(number),
  userCode: optional(bounded(32)),
  verificationUrl: optional(enumText('https://github.com/login/device')),
  error: optional(enumText('unsupported', 'install', 'login', 'timeout', 'network')),
});

const connection = object({
  status: enumText('connected', 'missing', 'auth', 'network', 'forbidden'),
  login: optional(nullableText),
  source: optional(enumText('gh-cli', 'token', 'github-app')),
});

const installation = object({
  id: integer,
  owner: bounded(128),
  app: bounded(128),
  selection: enumText('all', 'selected'),
  visibleRepositories: { ...integer, nullable: true },
  suspended: boolean,
  permissions: { type: 'record', values: text, maxEntries: 64, maxKeyLength: 128 },
});

const appAccess = {
  type: 'oneOf',
  variants: [
    object({ status: enumText('ready'), installations: { type: 'array', items: installation, maxItems: 100 } }),
    object({ status: enumText('missing', 'unavailable') }),
  ],
} as const;

const appStatus = object({
  available: boolean,
  login: optional(nullableText),
  repositories: optional({ type: 'array', items: bounded(512), maxItems: 1000 }),
  unavailable: optional({ type: 'array', items: bounded(512), maxItems: 1000 }),
  userAuthorization: optional(boolean),
});

const opened = object({ opened: boolean });
const json = { type: 'json' } as const;
const read = object({ method: enumText('get_pr_status', 'get_pr_details', 'get_pr_changes'), args: json });
const queries = { type: 'array', items: json, maxItems: 100 } as const;
const results = { type: 'array', items: json, maxItems: 10 } as const;
const statusOptions = optional(object({ refresh: optional(boolean) }));

/** Host-owned GitHub App/setup operations and PR/MR reads. All entries are local-api only. */
export const GIT_GITHUB_IPC: readonly HostIpcEntry[] = [
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-app:access', params: [], result: appAccess, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', channel: 'git-context:github-app:connect', params: [], result: opened, timeoutMs: 30_000, awaitsAcceptedWork: true },
  { contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', channel: 'git-context:github-app:disconnect', params: [], result: appStatus, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', channel: 'git-context:github-app:install', params: [], result: opened, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-app:status', params: [], result: appStatus, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-item:resolve', params: [bounded(140), integer], result: json, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-read', params: [read], result: json, timeoutMs: 60_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-setup:cancel', params: [], result: setupState, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-setup:connection', params: [], result: connection, timeoutMs: 20_000 },
  { contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', channel: 'git-context:github-setup:start', params: [setupStart], result: setupState, timeoutMs: 20_000, awaitsAcceptedWork: true },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-setup:status', params: [], result: setupState, timeoutMs: 5_000 },
  { contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', channel: 'git-context:github-star:add', params: [], result: { ...boolean, nullable: true }, timeoutMs: 15_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:github-star:check', params: [], result: { ...boolean, nullable: true }, timeoutMs: 15_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:mr-status', params: [queries, statusOptions], result: results, timeoutMs: 30_000 },
  { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', channel: 'git-context:pr-status', params: [queries, statusOptions], result: results, timeoutMs: 30_000 },
];
