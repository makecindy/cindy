import { requestHostProviders } from './control.mjs';
import { type HostIpcSession, openHostIpcSession } from './host-ipc-client.ts';

type EngineKind = 'claude-code' | 'codex' | 'pi';

interface CliModel {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly contextWindow?: unknown;
  readonly contextWindowOverride?: unknown;
  readonly disabled?: unknown;
}

interface CliProvider {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly source?: unknown;
  readonly connected?: unknown;
  readonly suspended?: unknown;
  readonly hidden?: unknown;
  readonly removed?: unknown;
  readonly agents?: unknown;
  readonly auth?: { readonly method?: unknown } | null;
  readonly models?: Partial<Record<string, readonly CliModel[]>> | null;
  readonly imageModels?: readonly CliModel[] | null;
  readonly videoModels?: readonly CliModel[] | null;
  readonly audioModels?: readonly CliModel[] | null;
  readonly embeddingModels?: readonly CliModel[] | null;
  readonly remoteInvocationEnabled?: unknown;
  readonly remoteModelIds?: unknown;
  readonly subscriptionPoolAlias?: unknown;
  readonly subscriptionAccount?: { readonly reconnectRequired?: unknown } | null;
  readonly openAiAccount?: { readonly reconnectRequired?: unknown } | null;
  readonly modelDiscoveryFailure?: { readonly kind?: unknown } | null;
}

interface ProviderListResponse {
  readonly providers?: unknown;
  readonly providerOrder?: unknown;
  readonly error?: unknown;
}

export type ProviderStatus = 'connected' | 'not-connected' | 'turned-off' | 'reconnect-needed';

export interface ProviderSummary {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly status: ProviderStatus;
  readonly engines: readonly EngineKind[];
  readonly modelCount: number;
  readonly remoteCalls: boolean;
}

export interface ProviderModelDetail {
  readonly id: string;
  readonly name: string;
  readonly engines: readonly EngineKind[];
  readonly contextWindow: number | null;
  readonly disabled: boolean;
}

export interface ProviderDetail extends ProviderSummary {
  readonly signIn: string;
  readonly remoteModelIds: readonly string[] | null;
  readonly modelDiscoveryFailure: string | null;
  readonly models: readonly ProviderModelDetail[];
  readonly mediaModels: Readonly<Record<'image' | 'video' | 'audio' | 'embedding', readonly string[]>>;
}

export interface ProvidersCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly request?: (profile: string) => Promise<unknown>;
  readonly openSession?: (profile: string) => Promise<HostIpcSession>;
}

export const PROVIDER_REMOTE_ACCESS_SET_CHANNEL = 'maker:provider:remote-access:set';

const ENGINES: readonly EngineKind[] = ['claude-code', 'codex', 'pi'];
const ENGINE_NAMES: Record<EngineKind, string> = { 'claude-code': 'Claude Code', codex: 'Codex', pi: 'Pi' };
const STATUS_TEXT: Record<ProviderStatus, string> = {
  connected: 'connected',
  'not-connected': 'not connected',
  'turned-off': 'turned off',
  'reconnect-needed': 'reconnect needed',
};
const SOURCE_TEXT: Record<string, string> = { builtin: 'built-in', user: 'custom', organization: 'organization' };
const SIGN_IN_TEXT: Record<string, string> = { oauth: 'account sign-in', apiKey: 'API key', managed: 'managed by Cindy', none: 'none' };
const USAGE = 'Usage: cindy-host providers list [--all] [--json] | providers show <provider-id> [--json]'
  + " | providers remote <provider-id> on|off [--json]. Run 'cindy-host help providers' for details.";
const ACTION_FLAGS: Record<string, readonly string[]> = { list: ['--all', '--json'], show: ['--json'], remote: ['--json'] };
const ACTION_ARITY: Record<string, number> = { list: 0, show: 1, remote: 2 };
const SWITCH_VALUES: Record<string, boolean> = { on: true, off: false };

export class ProvidersCliUsageError extends Error {}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function engineList(value: unknown): EngineKind[] {
  return Array.isArray(value) ? ENGINES.filter(engine => value.includes(engine)) : [];
}

function providerStatus(provider: CliProvider): ProviderStatus {
  if (provider.suspended === true) return 'turned-off';
  if (provider.connected !== true) return 'not-connected';
  if (provider.subscriptionAccount?.reconnectRequired === true || provider.openAiAccount?.reconnectRequired === true) return 'reconnect-needed';
  return 'connected';
}

function collectModels(provider: CliProvider): ProviderModelDetail[] {
  const byId = new Map<string, { name: string; engines: Set<EngineKind>; contextWindow: number | null; disabled: boolean }>();
  for (const engine of ENGINES) {
    const models = provider.models?.[engine];
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      const id = text(model?.id);
      if (!id) continue;
      const entry = byId.get(id) ?? { name: text(model.name) || id, engines: new Set<EngineKind>(), contextWindow: null, disabled: true };
      entry.engines.add(engine);
      const override = model.contextWindowOverride;
      const limit = typeof override === 'number' && Number.isFinite(override) && override > 0 ? override : model.contextWindow;
      if (typeof limit === 'number' && limit > 0)
        entry.contextWindow = Math.max(entry.contextWindow ?? 0, limit);
      if (model.disabled !== true) entry.disabled = false;
      byId.set(id, entry);
    }
  }
  return [...byId].map(([id, entry]) => ({
    id, name: entry.name, engines: ENGINES.filter(engine => entry.engines.has(engine)),
    contextWindow: entry.contextWindow, disabled: entry.disabled,
  }));
}

function mediaIds(models: readonly CliModel[] | null | undefined): string[] {
  return Array.isArray(models) ? models.map(model => text(model?.id)).filter(Boolean) : [];
}

export function summarizeProvider(provider: CliProvider): ProviderSummary {
  return {
    id: text(provider.id),
    name: text(provider.name) || text(provider.id),
    source: text(provider.source),
    status: providerStatus(provider),
    engines: engineList(provider.agents),
    modelCount: collectModels(provider).length,
    remoteCalls: provider.remoteInvocationEnabled === true,
  };
}

export function describeProvider(provider: CliProvider): ProviderDetail {
  const remoteModelIds = Array.isArray(provider.remoteModelIds)
    ? provider.remoteModelIds.filter((id): id is string => typeof id === 'string') : null;
  return {
    ...summarizeProvider(provider),
    signIn: text(provider.auth?.method),
    remoteModelIds,
    modelDiscoveryFailure: text(provider.modelDiscoveryFailure?.kind) || null,
    models: collectModels(provider),
    mediaModels: {
      image: mediaIds(provider.imageModels),
      video: mediaIds(provider.videoModels),
      audio: mediaIds(provider.audioModels),
      embedding: mediaIds(provider.embeddingModels),
    },
  };
}

export function orderedProviders(response: ProviderListResponse): CliProvider[] {
  const providers = (Array.isArray(response.providers) ? response.providers : [])
    .filter((provider): provider is CliProvider => !!provider && typeof provider === 'object' && !!text((provider as CliProvider).id))
    .filter(provider => provider.removed !== true);
  const order = Array.isArray(response.providerOrder) ? response.providerOrder.filter((id): id is string => typeof id === 'string') : [];
  const rank = new Map(order.map((id, index) => [id, index]));
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => (rank.get(text(a.provider.id)) ?? order.length + a.index) - (rank.get(text(b.provider.id)) ?? order.length + b.index))
    .map(({ provider }) => provider);
}

function isListed(provider: CliProvider, all: boolean): boolean {
  if (all) return true;
  return provider.hidden !== true && (provider.connected === true || provider.suspended === true);
}

function table(header: readonly string[], rows: readonly (readonly string[])[], rightAligned: ReadonlySet<number> = new Set()): string[] {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map(row => row[column].length)));
  const render = (cells: readonly string[]) => cells
    .map((cell, column) => (rightAligned.has(column) ? cell.padStart(widths[column]) : cell.padEnd(widths[column])))
    .join('  ').trimEnd();
  return [render(header), ...rows.map(render)];
}

export function formatContextWindow(tokens: number | null): string {
  if (!tokens) return '-';
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

const engineNames = (engines: readonly EngineKind[]) => (engines.length ? engines.map(engine => ENGINE_NAMES[engine]).join(', ') : '-');

export function formatProviderList(providers: readonly ProviderSummary[], hiddenCount: number): string {
  const lines = providers.length
    ? table(['ID', 'NAME', 'STATUS', 'MODELS', 'REMOTE CALLS'], providers.map(provider => [
      provider.id, provider.name, STATUS_TEXT[provider.status], String(provider.modelCount), provider.remoteCalls ? 'on' : 'off',
    ]), new Set([3]))
    : ['No connected providers.'];
  if (hiddenCount > 0) lines.push('', `${hiddenCount} more not shown. Use --all to list every provider.`);
  return lines.join('\n');
}

export function formatProviderDetail(detail: ProviderDetail): string {
  const remote = !detail.remoteCalls ? 'off'
    : detail.remoteModelIds === null ? 'on (all models)'
      : `on (${detail.remoteModelIds.length} ${detail.remoteModelIds.length === 1 ? 'model' : 'models'})`;
  const lines = [
    `${detail.name} (${detail.id})`,
    `  Status:        ${STATUS_TEXT[detail.status]}`,
    `  Source:        ${SOURCE_TEXT[detail.source] ?? (detail.source || '-')}`,
    `  Sign-in:       ${SIGN_IN_TEXT[detail.signIn] ?? (detail.signIn || '-')}`,
    `  Engines:       ${engineNames(detail.engines)}`,
    `  Remote calls:  ${remote}`,
  ];
  if (detail.modelDiscoveryFailure) lines.push(`  Model list:    could not refresh (${detail.modelDiscoveryFailure})`);
  lines.push('', `Models (${detail.models.length})`);
  if (detail.models.length) {
    lines.push(...table(['ID', 'NAME', 'ENGINES', 'CONTEXT'], detail.models.map(model => [
      model.id, model.disabled ? `${model.name} (turned off)` : model.name, engineNames(model.engines), formatContextWindow(model.contextWindow),
    ]), new Set([3])).map(line => `  ${line}`));
  } else {
    lines.push('  none');
  }
  for (const [kind, ids] of Object.entries(detail.mediaModels)) {
    if (ids.length) lines.push(`${kind[0].toUpperCase()}${kind.slice(1)} models: ${ids.join(', ')}`);
  }
  return lines.join('\n');
}

function parseFlags(args: readonly string[], allowed: readonly string[]): { flags: Set<string>; positional: string[] } {
  const flags = new Set<string>();
  const positional: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (!allowed.includes(arg)) throw new ProvidersCliUsageError(`Unknown option: ${arg}. ${USAGE}`);
      flags.add(arg);
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

const VERSION_MISMATCH_CODES = new Set(['channel_unknown', 'channel_unsupported', 'contract_mismatch']);
const RETRY_CODES = new Set(['owner_scope_changed', 'host_instance_changed']);

export function describeProvidersRequestFailure(error: unknown, task = 'list providers'): string {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Start Cindy Host first')) return 'Cindy Host is not running. Start it with cindy-host serve, using the same data directory.';
  const status = /\((\d{3})\)(?::\s*([A-Za-z0-9_]+))?/.exec(message);
  if (status?.[1] === '401') return 'Cindy Host rejected the request. Restart the Host and try again.';
  const desktopHeld = error instanceof Error && 'reason' in error && error.reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP';
  if (status?.[1] === '409' && status[2] === 'owner_runtime_unavailable' && !desktopHeld)
    return "Cindy Host is not signed in or is still starting. Run 'cindy-host status' to check.";
  if (status?.[1] === '409') return 'Cindy Host is busy (the desktop app may be using this profile). Try again shortly.';
  if (status) return `Cindy Host could not ${task} (HTTP ${status[1]}${status[2] ? `, ${status[2]}` : ''}).`;
  return "Cannot reach Cindy Host. Run 'cindy-host status' to check that it is running.";
}

export function describeRemoteCallsFailure(error: unknown): string {
  const code = /\(\d{3}\):\s*([A-Za-z0-9_]+)/.exec(error instanceof Error ? error.message : '')?.[1];
  if (code && VERSION_MISMATCH_CODES.has(code))
    return 'The running Cindy Host is a different version from this command. Restart the Host and try again.';
  if (code && RETRY_CODES.has(code)) return 'The Host account or process changed during the request. Run the command again.';
  return describeProvidersRequestFailure(error, 'change remote calls');
}

function findProvider(providers: readonly CliProvider[], wanted: string): CliProvider | undefined {
  return providers.find(provider => provider.id === wanted)
    ?? providers.find(provider => text(provider.id).toLowerCase() === wanted.toLowerCase());
}

export function formatRemoteCallsChange(summary: ProviderSummary, enabled: boolean): string {
  const label = `${summary.name} (${summary.id})`;
  if (!enabled) return `Remote calls are now off for ${label}. Your other computers can no longer start tasks with it.`;
  const lines = [`Remote calls are now on for ${label}. Your other computers signed in to this account can run tasks with it.`];
  if (summary.status !== 'connected')
    lines.push(`Note: this provider is ${STATUS_TEXT[summary.status]}, so other computers cannot use it until that is fixed.`);
  if (!summary.engines.length) lines.push('Note: this provider has no engine that can run tasks, so other computers cannot use it.');
  lines.push("Other computers also need remote access to this one. Check it with 'cindy-host remote status'.");
  return lines.join('\n');
}

async function changeRemoteCalls(session: HostIpcSession, provider: CliProvider, enabled: boolean, json: boolean, io: ProvidersCliIo): Promise<number> {
  const summary = summarizeProvider(provider);
  if (provider.subscriptionPoolAlias === true) {
    io.stderr(`${summary.name} (${summary.id}) is part of an account pool. Change remote calls on the pool provider instead.`);
    return 1;
  }
  let reply: unknown;
  try {
    reply = await session.invoke(PROVIDER_REMOTE_ACCESS_SET_CHANNEL, [{ providerId: summary.id, enabled }]);
  } catch (error) {
    io.stderr(describeRemoteCallsFailure(error));
    return 1;
  }
  const saved = reply && typeof reply === 'object' && typeof (reply as { enabled?: unknown }).enabled === 'boolean'
    ? (reply as { enabled: boolean }).enabled : enabled;
  io.stdout(json
    ? JSON.stringify({ id: summary.id, name: summary.name, remoteCalls: saved }, null, 2)
    : formatRemoteCallsChange(summary, saved));
  return 0;
}

export async function runProvidersCommand(profile: string, args: readonly string[], io: ProvidersCliIo): Promise<number> {
  const [action = 'list', ...rest] = args;
  let parsed: { flags: Set<string>; positional: string[] };
  try {
    if (!Object.hasOwn(ACTION_FLAGS, action)) throw new ProvidersCliUsageError(`Unknown providers action: ${action}. ${USAGE}`);
    parsed = parseFlags(rest, ACTION_FLAGS[action]);
    if (parsed.positional.length !== ACTION_ARITY[action]) throw new ProvidersCliUsageError(USAGE);
    if (action === 'remote' && !Object.hasOwn(SWITCH_VALUES, parsed.positional[1]))
      throw new ProvidersCliUsageError(`Remote calls must be 'on' or 'off'. ${USAGE}`);
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : USAGE);
    return 2;
  }
  let response: ProviderListResponse;
  let session: HostIpcSession | null = null;
  try {
    if (action === 'remote') session = await (io.openSession ?? openHostIpcSession)(profile);
    const raw = session ? await session.request('/api/providers', {}, 30_000) : await (io.request ?? requestHostProviders)(profile);
    response = raw && typeof raw === 'object' ? raw as ProviderListResponse : {};
  } catch (error) {
    io.stderr(action === 'remote' ? describeRemoteCallsFailure(error) : describeProvidersRequestFailure(error));
    return 1;
  }
  const json = parsed.flags.has('--json');
  const providers = orderedProviders(response);
  if (typeof response.error === 'string' && response.error && !json)
    io.stderr('Some provider details could not be refreshed; showing the last known list.');
  if (action === 'list') {
    const all = parsed.flags.has('--all');
    const listed = providers.filter(provider => isListed(provider, all)).map(summarizeProvider);
    io.stdout(json ? JSON.stringify({ providers: listed }, null, 2) : formatProviderList(listed, providers.length - listed.length));
    return 0;
  }
  const wanted = parsed.positional[0];
  const match = findProvider(providers, wanted);
  if (!match) {
    io.stderr(`No provider with ID '${wanted}'. Run 'cindy-host providers list --all' to see provider IDs.`);
    return 1;
  }
  if (session) return changeRemoteCalls(session, match, SWITCH_VALUES[parsed.positional[1]], json, io);
  const detail = describeProvider(match);
  io.stdout(json ? JSON.stringify(detail, null, 2) : formatProviderDetail(detail));
  return 0;
}
