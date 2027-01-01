export const GHOST_HARNESS_PROTOCOLS = ['acp'] as const;
export type GhostHarnessProtocol = (typeof GHOST_HARNESS_PROTOCOLS)[number];

export const GHOST_HARNESSES_MAX = 4;
export const GHOST_HARNESS_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const NAME_MAX = 64;
const DESCRIPTION_MAX = 200;
const PROTOCOL_RE = /^[a-z][a-z0-9._/-]{0,63}$/;
const LOCALES_MAX = 16;
const LOCALE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8}){0,3}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface GhostHarnessText {
  name?: string;
  description?: string;
}

export interface GhostHarnessDecl {
  id: string;
  name: string;
  description?: string;
  protocol: string;
  entry: string;
  locales?: Record<string, GhostHarnessText>;
  hostModelRouting?: GhostHarnessHostModelRouting;
  standaloneProvider?: boolean;
  byokModelRelay?: { protocol: 'anthropic-messages' };
  [key: string]: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

function parseText(raw: unknown): GhostHarnessText | null {
  if (!isRecord(raw)) return null;
  if (raw.name !== undefined && !isText(raw.name, NAME_MAX)) return null;
  if (raw.description !== undefined && !isText(raw.description, DESCRIPTION_MAX)) return null;
  return {
    ...(raw.name !== undefined ? { name: raw.name as string } : {}),
    ...(raw.description !== undefined ? { description: raw.description as string } : {}),
  };
}

export type GhostHarnessesParse =
  | { ok: true; harnesses: GhostHarnessDecl[] }
  | { ok: false; reason: string };

export function parseGhostHarnesses(
  raw: unknown,
  node: { entry: string; entries?: readonly string[] } | undefined,
  preserveHistorical = false,
): GhostHarnessesParse {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > GHOST_HARNESSES_MAX) {
    return { ok: false, reason: `harnesses must be an array of 1–${GHOST_HARNESSES_MAX} engines` };
  }
  if (!node) return { ok: false, reason: 'harnesses requires a node worker declaration' };
  const entries = node.entries ?? [];
  const harnesses: GhostHarnessDecl[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || !GHOST_HARNESS_ID_RE.test(item.id)) {
      return { ok: false, reason: 'harnesses[].id must be 1–32 lowercase letters, digits or dashes, starting with a letter' };
    }
    const { id } = item;
    if (seen.has(id)) return { ok: false, reason: `Duplicate harness id ${id}` };
    seen.add(id);
    if (!isText(item.name, NAME_MAX)) return { ok: false, reason: `Harness ${id} needs a name of 1–${NAME_MAX} characters` };
    if (item.description !== undefined && !isText(item.description, DESCRIPTION_MAX)) {
      return { ok: false, reason: `Harness ${id} has a description over ${DESCRIPTION_MAX} characters` };
    }
    if (typeof item.protocol !== 'string' || !PROTOCOL_RE.test(item.protocol)) {
      return { ok: false, reason: `Harness ${id} needs a protocol such as "acp"` };
    }
    if (typeof item.entry !== 'string' || !entries.includes(item.entry)) {
      return { ok: false, reason: `Harness ${id} entry must exactly match one of node.entries` };
    }
    let locales: Record<string, GhostHarnessText> | undefined;
    if (item.locales !== undefined) {
      if (!isRecord(item.locales) || Object.keys(item.locales).length > LOCALES_MAX) {
        return { ok: false, reason: `Harness ${id} has invalid locales` };
      }
      locales = {};
      for (const [locale, value] of Object.entries(item.locales)) {
        const text = LOCALE_RE.test(locale) && !RESERVED_KEYS.has(locale) ? parseText(value) : null;
        if (!text) return { ok: false, reason: `Harness ${id} has invalid text for locale ${locale}` };
        locales[locale] = text;
      }
    }
    const hostModelRouting = parseHarnessHostModelRouting(item.hostModelRouting);
    if (!hostModelRouting.ok) return { ok: false, reason: `Harness ${id} ${hostModelRouting.reason}` };
    if (item.standaloneProvider !== undefined && typeof item.standaloneProvider !== 'boolean') {
      return { ok: false, reason: `Harness ${id} standaloneProvider must be a boolean` };
    }
    const relay = item.byokModelRelay;
    const byokModelRelay = item.protocol === 'acp' && isRecord(relay)
      && relay.protocol === 'anthropic-messages' && Object.keys(relay).length === 1
      ? { protocol: 'anthropic-messages' as const } : undefined;
    if (relay !== undefined && !byokModelRelay && !preserveHistorical) {
      return { ok: false, reason: `Harness ${id} must declare byokModelRelay.protocol as anthropic-messages on an ACP engine` };
    }
    const extensions = Object.fromEntries(Object.entries(item).filter(([key]) =>
      !['id', 'name', 'description', 'protocol', 'entry', 'locales', 'hostModelRouting', 'standaloneProvider', 'byokModelRelay'].includes(key)
      && !RESERVED_KEYS.has(key)));
    harnesses.push({
      ...extensions,
      ...(byokModelRelay ? { byokModelRelay } : {}),
      id,
      name: item.name,
      ...(item.description !== undefined ? { description: item.description as string } : {}),
      protocol: item.protocol,
      entry: item.entry,
      ...(locales ? { locales } : {}),
      ...(hostModelRouting.routing ? { hostModelRouting: hostModelRouting.routing } : {}),
      ...(item.standaloneProvider !== undefined ? { standaloneProvider: item.standaloneProvider } : {}),
    });
  }
  return { ok: true, harnesses };
}

export function activeGhostHarnesses(
  manifest: { harnesses?: readonly GhostHarnessDecl[]; node?: unknown },
): GhostHarnessDecl[] {
  if (!manifest.node) return [];
  return (manifest.harnesses ?? []).filter((harness) =>
    (GHOST_HARNESS_PROTOCOLS as readonly string[]).includes(harness.protocol));
}

export function isPureHostRoutedHarnessDecl(
  harness: Pick<GhostHarnessDecl, 'hostModelRouting' | 'standaloneProvider'>,
): boolean {
  return harness.standaloneProvider !== true && Boolean(harness.hostModelRouting?.protocols.length);
}

export function ghostHarnessText(
  harness: Pick<GhostHarnessDecl, 'name' | 'description' | 'locales'>,
  locale: string,
): { name: string; description?: string } {
  const entries = Object.entries(harness.locales ?? {});
  const language = locale.split('-')[0]?.toLowerCase();
  const text = Object.prototype.hasOwnProperty.call(harness.locales ?? {}, locale)
    ? harness.locales![locale]
    : entries.find(([key]) => key.split('-')[0]?.toLowerCase() === language)?.[1];
  const description = text?.description ?? harness.description;
  return { name: text?.name ?? harness.name, ...(description !== undefined ? { description } : {}) };
}

export const GHOST_HARNESS_REMOTE_WORKSPACE_ARG = '--cindy-remote-workspace';

export const GHOST_HARNESS_GUEST_WORKSPACE_ARG = '--cindy-guest-workspace';
export const GHOST_HARNESS_HOST_TOOLS_ONLY_ARG = '--cindy-host-tools-only';

export const GHOST_HARNESS_ACCOUNT_DIR_ARG = '--cindy-account-dir';
export const GHOST_HARNESS_MODEL_PROTOCOLS = [
  'openai-responses',
  'openai-chat',
  'anthropic-messages',
  'google-generative-ai',
] as const;
export type GhostHarnessModelProtocol = (typeof GHOST_HARNESS_MODEL_PROTOCOLS)[number];

export const GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV = 'CINDY_HOST_MODEL_PROXY_URL';
export const GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV = 'CINDY_HOST_MODEL_PROXY_TOKEN';
export const GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV = 'CINDY_HOST_MODEL_PROTOCOL';
export const GHOST_HARNESS_HOST_MODEL_ID_ENV = 'CINDY_HOST_MODEL_ID';
export const GHOST_HARNESS_HOST_MODEL_PROFILE_DIR_ENV = 'CINDY_HOST_MODEL_PROFILE_DIR';
export const GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV = 'CINDY_HOST_MODEL_CONTEXT_WINDOW';
export const GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV = 'CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS';

const HOST_MODEL_PROTOCOLS_MAX = 8;
const HOST_MODEL_PROVIDERS_MAX = 16;
const HOST_MODEL_PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface GhostHarnessHostModelRouting {
  protocols: GhostHarnessModelProtocol[];
  providers?: string[];
}

export const GHOST_HARNESS_ACCOUNT_METHOD_KINDS = ['browser', 'secret'] as const;
export type GhostHarnessAccountMethodKind = (typeof GHOST_HARNESS_ACCOUNT_METHOD_KINDS)[number];
export const GHOST_HARNESS_ACCOUNT_METHODS_MAX = 4;

export interface GhostHarnessAccountMethod {
  id: string;
  label: string;
  kind: GhostHarnessAccountMethodKind;
  secretLabel?: string;
}

export interface GhostHarnessAccounts {
  methods: GhostHarnessAccountMethod[];
}

export interface GhostHarnessAvailability {
  reportsUsage?: true;
  accounts?: GhostHarnessAccounts;
  remoteWorkspace?: true;
  guestWorkspace?: true;
  hostToolsOnly?: true;
  hostModelRouting?: GhostHarnessHostModelRouting;
  id: string;
  available: boolean;
  reason?: string;
  message?: string;
  version?: string;
  models?: GhostHarnessModel[];
  modes?: GhostHarnessMode[];
  defaultMode?: GhostHarnessMode;
}

export const GHOST_HARNESS_MODES = ['default', 'acceptEdits', 'auto', 'plan'] as const;

export type GhostHarnessMode = (typeof GHOST_HARNESS_MODES)[number];
const HARNESS_MODES_MAX = 16;

export interface GhostHarnessUsage {
  updatedAt: number;
  windows?: { label: string; remainingPercent: number; resetsAt?: number; windowMinutes?: number; models?: string[] }[];
  windowsTruncated?: true;
  balances?: { currency: string; amount: string }[];
  readFailed?: true;
}

export const GHOST_HARNESS_USAGE_WINDOWS_MAX = 24;

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

export function parseGhostHarnessUsage(raw: unknown): GhostHarnessUsage | undefined {
  if (!isRecord(raw) || !validTimestamp(raw.updatedAt)) return undefined;
  const usage: GhostHarnessUsage = { updatedAt: raw.updatedAt };
  if (raw.windows !== undefined) {
    if (!Array.isArray(raw.windows)) return undefined;
    usage.windows = [];
    if (raw.windowsTruncated === true || raw.windows.length > GHOST_HARNESS_USAGE_WINDOWS_MAX) usage.windowsTruncated = true;
    for (const row of raw.windows.slice(0, GHOST_HARNESS_USAGE_WINDOWS_MAX)) {
      if (!isRecord(row) || !plainText(row.label, 120)
        || typeof row.remainingPercent !== 'number' || !Number.isFinite(row.remainingPercent)
        || row.remainingPercent < 0 || row.remainingPercent > 100
        || (row.resetsAt !== undefined && !validTimestamp(row.resetsAt))) return undefined;
      const models = parseModelIdList(row.models);
      if (models === null || (row.windowMinutes !== undefined && (!Number.isSafeInteger(row.windowMinutes)
        || (row.windowMinutes as number) < 1 || (row.windowMinutes as number) > 527_040))) return undefined;
      usage.windows.push({ label: row.label, remainingPercent: row.remainingPercent,
        ...(row.resetsAt !== undefined ? { resetsAt: row.resetsAt as number } : {}),
        ...(row.windowMinutes !== undefined ? { windowMinutes: row.windowMinutes as number } : {}),
        ...(models ? { models } : {}) });
    }
  }
  if (raw.balances !== undefined) {
    if (!Array.isArray(raw.balances) || raw.balances.length > 8) return undefined;
    usage.balances = [];
    for (const row of raw.balances) {
      if (!isRecord(row) || typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)
        || typeof row.amount !== 'string' || !/^-?\d{1,15}(?:\.\d{1,12})?$/.test(row.amount)) return undefined;
      usage.balances.push({ currency: row.currency, amount: row.amount });
    }
  }
  return usage.windows?.length || usage.balances?.length ? usage : undefined;
}

export function routableHarnessUsage(usage: GhostHarnessUsage | null | undefined): GhostHarnessUsage | null | undefined {
  if (!usage?.windowsTruncated) return usage;
  return { updatedAt: usage.updatedAt, ...(usage.balances ? { balances: usage.balances } : {}) };
}

export function isGhostHarnessModelId(value: unknown): value is string {
  return plainText(value, GHOST_HARNESS_MODEL_ID_MAX);
}

function parseModelIdList(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > GHOST_HARNESS_MODELS_MAX) return null;
  const ids: string[] = [];
  for (const id of raw) {
    if (!isGhostHarnessModelId(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

const ACCOUNT_METHOD_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ACCOUNT_LABEL_MAX = 64;
const ACCOUNT_EMAIL_MAX = 254;
const ACCOUNT_TEXT_MAX = 80;
const ACCOUNT_PLAN_MAX = 64;
const ACCOUNT_FINGERPRINT_MAX = 128;
export const GHOST_HARNESS_ACCOUNT_SECRET_MAX = 4096;

function parseHarnessAccounts(raw: unknown): { ok: true; accounts?: GhostHarnessAccounts } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true };
  if (!isRecord(raw) || !Array.isArray(raw.methods) || raw.methods.length > GHOST_HARNESS_ACCOUNT_METHODS_MAX) {
    return { ok: false, reason: `accounts must be { methods: [...] } with at most ${GHOST_HARNESS_ACCOUNT_METHODS_MAX} methods` };
  }
  const methods: GhostHarnessAccountMethod[] = [];
  for (const entry of raw.methods) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !ACCOUNT_METHOD_ID_RE.test(entry.id)
      || !plainText(entry.label, ACCOUNT_LABEL_MAX) || typeof entry.kind !== 'string'
      || (entry.secretLabel !== undefined && !plainText(entry.secretLabel, ACCOUNT_LABEL_MAX))) {
      return { ok: false, reason: 'each account method needs a slug id, a label and a kind' };
    }
    if (methods.some((method) => method.id === entry.id)) return { ok: false, reason: `duplicate account method ${entry.id}` };
    const kind = GHOST_HARNESS_ACCOUNT_METHOD_KINDS.find((value) => value === entry.kind);
    if (!kind) continue;
    methods.push({
      id: entry.id,
      label: entry.label,
      kind,
      ...(kind === 'secret' && entry.secretLabel !== undefined ? { secretLabel: entry.secretLabel as string } : {}),
    });
  }
  return { ok: true, accounts: { methods } };
}

export interface GhostHarnessAccountStatus {
  state: 'signed-in' | 'signed-out';
  identity?: { email?: string; name?: string; detail?: string };
  plan?: string;
  fingerprint?: string;
  models?: string[];
  verification?: { url: string };
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}$/;

export function parseGhostHarnessAccountStatus(raw: unknown): GhostHarnessAccountStatus | null {
  if (!isRecord(raw) || (raw.state !== 'signed-in' && raw.state !== 'signed-out')) return null;
  const status: GhostHarnessAccountStatus = { state: raw.state };
  if (isRecord(raw.identity)) {
    const { email, name, detail } = raw.identity;
    const identity = {
      ...(plainText(email, ACCOUNT_EMAIL_MAX) && EMAIL_RE.test(email) ? { email } : {}),
      ...(plainText(name, ACCOUNT_TEXT_MAX) ? { name } : {}),
      ...(plainText(detail, ACCOUNT_TEXT_MAX) ? { detail } : {}),
    };
    if (Object.keys(identity).length) status.identity = identity;
  }
  if (plainText(raw.plan, ACCOUNT_PLAN_MAX)) status.plan = raw.plan;
  if (plainText(raw.fingerprint, ACCOUNT_FINGERPRINT_MAX)) status.fingerprint = raw.fingerprint;
  const models = parseModelIdList(raw.models);
  if (models) status.models = models;
  const verificationUrl = status.state === 'signed-in' && isRecord(raw.verification)
    ? parseAccountVerificationUrl(raw.verification.url) : null;
  if (verificationUrl) status.verification = { url: verificationUrl };
  return status;
}

const ACCOUNT_VERIFICATION_URL_MAX = 2048;

function parseAccountVerificationUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > ACCOUNT_VERIFICATION_URL_MAX || CONTROL_RE.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname ? url.href : null;
  } catch {
    return null;
  }
}

export const GHOST_HARNESS_ACCOUNT_LOGIN_ERRORS = [
  'cancelled', 'timeout', 'busy', 'unsupported', 'invalid-secret', 'failed',
] as const;
export type GhostHarnessAccountLoginError = (typeof GHOST_HARNESS_ACCOUNT_LOGIN_ERRORS)[number];
export type GhostHarnessAccountLoginResult =
  | { ok: true }
  | { ok: false; error: GhostHarnessAccountLoginError; message?: string };

export function parseGhostHarnessAccountLoginResult(raw: unknown): GhostHarnessAccountLoginResult {
  if (isRecord(raw) && raw.ok === true) return { ok: true };
  const error = isRecord(raw)
    ? GHOST_HARNESS_ACCOUNT_LOGIN_ERRORS.find((value) => value === raw.error) ?? 'failed'
    : 'failed';
  const message = isRecord(raw) && isText(raw.message, MESSAGE_MAX) && !CONTROL_RE.test(raw.message)
    ? raw.message : undefined;
  return { ok: false, error, ...(message ? { message } : {}) };
}

export interface GhostHarnessModel {
  id: string;
  name: string;
  description?: string;
  group?: string;
  efforts?: GhostHarnessEffort[];
  defaultEffort?: GhostHarnessEffort;
  speeds?: GhostHarnessSpeed[];
}

export const GHOST_HARNESS_SPEEDS = ['standard', 'fast', 'ultrafast'] as const;
export type GhostHarnessSpeed = (typeof GHOST_HARNESS_SPEEDS)[number];

export function normalizeGhostHarnessSpeeds(raw: unknown): GhostHarnessSpeed[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const speeds = GHOST_HARNESS_SPEEDS.filter((speed) => raw.includes(speed));
  return speeds.length > 0 ? speeds : undefined;
}

export const GHOST_HARNESS_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type GhostHarnessEffort = (typeof GHOST_HARNESS_EFFORTS)[number];

export const GHOST_HARNESS_MODELS_MAX = 200;
const MODEL_EFFORTS_MAX = 16;
const MODEL_SPEEDS_MAX = 16;
const REASON_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MESSAGE_MAX = 200;
const VERSION_MAX = 64;
export const GHOST_HARNESS_MODEL_ID_MAX = 256;
const MODEL_TEXT_MAX = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_RE = /[\u0000-\u001f\u007f]/;

export type GhostHarnessAvailabilityParse =
  | { ok: true; harnesses: GhostHarnessAvailability[] }
  | { ok: false; reason: string };

export function parseGhostHarnessAvailability(
  raw: unknown,
  declaredIds: readonly string[],
): GhostHarnessAvailabilityParse {
  if (!isRecord(raw) || !Array.isArray(raw.harnesses)) return { ok: false, reason: 'Expected { "harnesses": [...] }' };
  if (raw.harnesses.length > GHOST_HARNESSES_MAX) {
    return { ok: false, reason: `At most ${GHOST_HARNESSES_MAX} harnesses can be published` };
  }
  const harnesses: GhostHarnessAvailability[] = [];
  const seen = new Set<string>();
  for (const item of raw.harnesses) {
    if (!isRecord(item) || typeof item.id !== 'string' || !declaredIds.includes(item.id)) {
      return { ok: false, reason: 'Each entry needs the id of a harness declared in ghost.json' };
    }
    const { id } = item;
    if (seen.has(id)) return { ok: false, reason: `Duplicate harness id ${id}` };
    seen.add(id);
    if (typeof item.available !== 'boolean') return { ok: false, reason: `Harness ${id} needs available: true or false` };
    if (item.reason !== undefined && (typeof item.reason !== 'string' || !REASON_RE.test(item.reason))) {
      return { ok: false, reason: `Harness ${id} reason must be a short lowercase slug` };
    }
    if (item.message !== undefined && (!isText(item.message, MESSAGE_MAX) || CONTROL_RE.test(item.message))) {
      return { ok: false, reason: `Harness ${id} message must be 1–${MESSAGE_MAX} characters of plain text` };
    }
    if (item.version !== undefined && (!isText(item.version, VERSION_MAX) || ANY_CONTROL_RE.test(item.version))) {
      return { ok: false, reason: `Harness ${id} version must be 1–${VERSION_MAX} characters` };
    }
    let models: GhostHarnessModel[] | undefined;
    if (item.models !== undefined) {
      const parsedModels = parseHarnessModels(item.models);
      if (!parsedModels.ok) return { ok: false, reason: `Harness ${id} models: ${parsedModels.reason}` };
      models = parsedModels.models;
    }
    const modes = parseHarnessModes(item.modes, item.defaultMode);
    if (!modes.ok) return { ok: false, reason: `Harness ${id} ${modes.reason}` };
    const accounts = parseHarnessAccounts(item.accounts);
    if (!accounts.ok) return { ok: false, reason: `Harness ${id} ${accounts.reason}` };
    const hostModelRouting = parseHarnessHostModelRouting(item.hostModelRouting);
    if (!hostModelRouting.ok) return { ok: false, reason: `Harness ${id} ${hostModelRouting.reason}` };
    harnesses.push({
      id,
      ...(item.available && item.reportsUsage === true ? { reportsUsage: true } : {}),
      ...(item.available && accounts.accounts ? { accounts: accounts.accounts } : {}),
      ...(item.available && item.remoteWorkspace === true ? { remoteWorkspace: true } : {}),
      ...(item.available && item.remoteWorkspace === true && item.guestWorkspace === true ? { guestWorkspace: true } : {}),
      ...(item.available && item.remoteWorkspace === true && item.hostToolsOnly === true ? { hostToolsOnly: true } : {}),
      ...(item.available && hostModelRouting.routing ? { hostModelRouting: hostModelRouting.routing } : {}),
      available: item.available as boolean,
      ...(item.reason !== undefined ? { reason: item.reason as string } : {}),
      ...(item.message !== undefined ? { message: item.message as string } : {}),
      ...(item.version !== undefined ? { version: item.version as string } : {}),
      ...(models !== undefined ? { models } : {}),
      ...modes.fields,
    });
  }
  return { ok: true, harnesses };
}

function parseHarnessHostModelRouting(
  raw: unknown,
): { ok: true; routing?: GhostHarnessHostModelRouting } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true };
  if (!isRecord(raw) || !Array.isArray(raw.protocols) || raw.protocols.length === 0 || raw.protocols.length > HOST_MODEL_PROTOCOLS_MAX) {
    return { ok: false, reason: `hostModelRouting.protocols must be a non-empty array of at most ${HOST_MODEL_PROTOCOLS_MAX} protocols` };
  }
  const protocols: GhostHarnessModelProtocol[] = [];
  for (const entry of raw.protocols) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 32) {
      return { ok: false, reason: 'hostModelRouting.protocols entries must be protocol ids' };
    }
    const known = GHOST_HARNESS_MODEL_PROTOCOLS.find((protocol) => protocol === entry);
    if (known && !protocols.includes(known)) protocols.push(known);
  }
  let providers: string[] | undefined;
  if (raw.providers !== undefined) {
    if (!Array.isArray(raw.providers) || raw.providers.length === 0 || raw.providers.length > HOST_MODEL_PROVIDERS_MAX) {
      return { ok: false, reason: `hostModelRouting.providers must be a non-empty array of at most ${HOST_MODEL_PROVIDERS_MAX} provider slugs` };
    }
    providers = [];
    for (const slug of raw.providers) {
      if (typeof slug !== 'string' || !HOST_MODEL_PROVIDER_SLUG_RE.test(slug)) {
        return { ok: false, reason: 'hostModelRouting.providers entries must be lowercase slugs' };
      }
      if (!providers.includes(slug)) providers.push(slug);
    }
  }
  if (protocols.length === 0) return { ok: true };
  return { ok: true, routing: { protocols, ...(providers ? { providers } : {}) } };
}

function plainText(value: unknown, max: number): value is string {
  return isText(value, max) && !ANY_CONTROL_RE.test(value);
}

function parseHarnessModels(raw: unknown): { ok: true; models: GhostHarnessModel[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: 'expected an array' };
  if (raw.length > GHOST_HARNESS_MODELS_MAX) return { ok: false, reason: `at most ${GHOST_HARNESS_MODELS_MAX} models` };
  const models: GhostHarnessModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || !isGhostHarnessModelId(entry.id) || !plainText(entry.name, MODEL_TEXT_MAX)) {
      return { ok: false, reason: `each model needs an id (1–${GHOST_HARNESS_MODEL_ID_MAX}) and a name (1–${MODEL_TEXT_MAX})` };
    }
    if (seen.has(entry.id)) return { ok: false, reason: `duplicate model id ${entry.id}` };
    seen.add(entry.id);
    if (entry.description !== undefined && !plainText(entry.description, MODEL_TEXT_MAX)) {
      return { ok: false, reason: `model ${entry.id} description must be 1–${MODEL_TEXT_MAX} characters` };
    }
    if (entry.group !== undefined && !plainText(entry.group, MODEL_TEXT_MAX)) {
      return { ok: false, reason: `model ${entry.id} group must be 1–${MODEL_TEXT_MAX} characters` };
    }
    const efforts = parseModelEfforts(entry.efforts, entry.defaultEffort);
    if (!efforts.ok) return { ok: false, reason: `model ${entry.id} ${efforts.reason}` };
    if (entry.speeds !== undefined && (!Array.isArray(entry.speeds) || entry.speeds.length > MODEL_SPEEDS_MAX
      || !entry.speeds.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 32))) {
      return { ok: false, reason: `model ${entry.id} speeds must be an array of at most ${MODEL_SPEEDS_MAX} speed ids` };
    }
    const speeds = normalizeGhostHarnessSpeeds(entry.speeds);
    models.push({
      id: entry.id,
      name: entry.name,
      ...(entry.description !== undefined ? { description: entry.description as string } : {}),
      ...(entry.group !== undefined ? { group: entry.group as string } : {}),
      ...efforts.fields,
      ...(speeds ? { speeds } : {}),
    });
  }
  return { ok: true, models };
}

function parseHarnessModes(
  rawModes: unknown,
  rawDefault: unknown,
): { ok: true; fields: Pick<GhostHarnessAvailability, 'modes' | 'defaultMode'> } | { ok: false; reason: string } {
  if (rawModes === undefined) {
    return rawDefault === undefined ? { ok: true, fields: {} } : { ok: false, reason: 'defaultMode needs modes' };
  }
  if (!Array.isArray(rawModes) || rawModes.length > HARNESS_MODES_MAX
    || !rawModes.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 32)) {
    return { ok: false, reason: `modes must be an array of at most ${HARNESS_MODES_MAX} mode ids` };
  }
  if (rawDefault !== undefined && (typeof rawDefault !== 'string' || rawDefault.length === 0 || rawDefault.length > 32)) {
    return { ok: false, reason: 'defaultMode must be a mode id' };
  }
  const modes: GhostHarnessMode[] = [];
  for (const value of rawModes as string[]) {
    const known = GHOST_HARNESS_MODES.find((mode) => mode === value);
    if (known && !modes.includes(known)) modes.push(known);
  }
  if (modes.length === 0) return { ok: true, fields: {} };
  const defaultMode = modes.find((mode) => mode === rawDefault);
  return { ok: true, fields: { modes, ...(defaultMode ? { defaultMode } : {}) } };
}

function isHarnessEffort(value: unknown): value is GhostHarnessEffort {
  return typeof value === 'string' && (GHOST_HARNESS_EFFORTS as readonly string[]).includes(value);
}

function parseModelEfforts(
  rawEfforts: unknown,
  rawDefault: unknown,
): { ok: true; fields: Pick<GhostHarnessModel, 'efforts' | 'defaultEffort'> } | { ok: false; reason: string } {
  if (rawEfforts === undefined) {
    return rawDefault === undefined ? { ok: true, fields: {} } : { ok: false, reason: 'defaultEffort needs efforts' };
  }
  if (!Array.isArray(rawEfforts) || rawEfforts.length > MODEL_EFFORTS_MAX
    || !rawEfforts.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 32)) {
    return { ok: false, reason: `efforts must be an array of at most ${MODEL_EFFORTS_MAX} level ids` };
  }
  if (rawDefault !== undefined && (typeof rawDefault !== 'string' || rawDefault.length === 0 || rawDefault.length > 32)) {
    return { ok: false, reason: 'defaultEffort must be a level id' };
  }
  const efforts = GHOST_HARNESS_EFFORTS.filter((level) => rawEfforts.includes(level));
  if (efforts.length === 0) return { ok: true, fields: {} };
  const defaultEffort = isHarnessEffort(rawDefault) && efforts.includes(rawDefault) ? rawDefault : undefined;
  return { ok: true, fields: { efforts, ...(defaultEffort ? { defaultEffort } : {}) } };
}

export function storedGhostHarnessAvailability(
  raw: unknown,
  declaredIds: readonly string[],
): GhostHarnessAvailability[] {
  if (!isRecord(raw) || !Array.isArray(raw.harnesses)) return [];
  const kept = raw.harnesses.filter((item) =>
    isRecord(item) && typeof item.id === 'string' && declaredIds.includes(item.id));
  const parsed = parseGhostHarnessAvailability({ harnesses: kept }, declaredIds);
  return parsed.ok ? parsed.harnesses : [];
}
