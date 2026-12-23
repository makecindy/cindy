import { requestHostPlugins } from './control.mjs';

export interface PluginsCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly request?: (profile: string, payload: Record<string, unknown>) => Promise<unknown>;
}

export type ParsedPluginsCommand =
  | { readonly action: 'list'; readonly json: boolean }
  | { readonly action: 'search'; readonly query: string; readonly json: boolean }
  | { readonly action: 'install'; readonly pluginId: string; readonly releaseId?: string; readonly yes: boolean; readonly json: boolean }
  | { readonly action: 'enable' | 'disable'; readonly instanceId: string; readonly json: boolean };

const USAGE = "Usage: cindy-host plugins list [--json] | plugins search <query> [--json]"
  + " | plugins install <plugin-id> [--release-id=<id>] [--yes] [--json]"
  + " | plugins enable|disable <instance-id> [--json]. Run 'cindy-host help plugins' for details.";

export class PluginsCliUsageError extends Error {}

export function parsePluginsCommand(args: readonly string[]): ParsedPluginsCommand {
  const [action = 'list', ...rest] = args;
  let json = false;
  let yes = false;
  let releaseId: string | undefined;
  const positional: string[] = [];
  for (const arg of rest) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--yes' && action === 'install') {
      yes = true;
    } else if (arg.startsWith('--release-id=') && action === 'install') {
      const value = arg.slice('--release-id='.length).trim();
      if (!value) throw new PluginsCliUsageError(`--release-id requires a value. ${USAGE}`);
      if (releaseId !== undefined) throw new PluginsCliUsageError(`Duplicate --release-id option. ${USAGE}`);
      releaseId = value;
    } else if (arg.startsWith('-')) {
      throw new PluginsCliUsageError(`Unknown option: ${arg}. ${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  if (action === 'list') {
    if (positional.length !== 0) throw new PluginsCliUsageError(USAGE);
    return { action: 'list', json };
  }
  if (action === 'search') {
    const query = positional.join(' ').trim();
    if (!query || query.length > 100) throw new PluginsCliUsageError(USAGE);
    return { action: 'search', query, json };
  }
  if (action === 'install') {
    if (positional.length !== 1 || !positional[0]?.trim()) throw new PluginsCliUsageError(USAGE);
    return {
      action: 'install',
      pluginId: positional[0].trim(),
      ...(releaseId !== undefined ? { releaseId } : {}),
      yes,
      json,
    };
  }
  if (action === 'enable' || action === 'disable') {
    if (positional.length !== 1 || !positional[0]?.trim()) throw new PluginsCliUsageError(USAGE);
    return { action, instanceId: positional[0].trim(), json };
  }
  throw new PluginsCliUsageError(`Unknown plugins action: ${action}. ${USAGE}`);
}

function formatPluginsList(plugins: readonly Record<string, unknown>[]): string {
  if (plugins.length === 0) return 'No plugins installed.';
  return plugins.map(plugin => {
    const id = String(plugin.instanceId ?? plugin.ghostId ?? '');
    const version = String(plugin.version ?? '');
    const state = plugin.enabled === true ? 'enabled' : 'disabled';
    const name = String(plugin.name ?? id);
    return `${id}  v${version}  ${state}  ${name}`;
  }).join('\n');
}

function formatSearchResults(items: readonly Record<string, unknown>[]): string {
  if (items.length === 0) return 'No matching plugins found.';
  return items.map(item => {
    const pluginId = String(item.pluginId ?? '');
    const releaseId = String(item.releaseId ?? '');
    const ghostId = String(item.ghostId ?? '');
    const version = String(item.version ?? '');
    const state = String(item.installState ?? 'not-installed');
    const name = String(item.name ?? ghostId);
    return `${ghostId}  v${version}  [${state}]  plugin_id=${pluginId}  release_id=${releaseId}  ${name}`;
  }).join('\n');
}

export async function runPluginsCommand(profile: string, args: readonly string[], io: PluginsCliIo): Promise<number> {
  let parsed: ParsedPluginsCommand;
  try {
    parsed = parsePluginsCommand(args);
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : USAGE);
    return 2;
  }
  const send = io.request ?? requestHostPlugins;
  let payload: Record<string, unknown>;
  if (parsed.action === 'list') {
    payload = { action: 'list' };
  } else if (parsed.action === 'search') {
    payload = { action: 'search', query: parsed.query };
  } else if (parsed.action === 'install') {
    payload = {
      action: 'install',
      pluginId: parsed.pluginId,
      ...(parsed.releaseId !== undefined ? { releaseId: parsed.releaseId } : {}),
      confirmed: parsed.yes,
    };
  } else {
    payload = { action: parsed.action, instanceId: parsed.instanceId };
  }
  let raw: unknown;
  try {
    raw = await send(profile, payload);
  } catch (error) {
    io.stderr(`cindy-host plugins failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const response = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  if (parsed.json) {
    io.stdout(JSON.stringify(response, null, 2));
    return response.status === 'confirmation-required' ? 2 : 0;
  }
  if (parsed.action === 'list') {
    const plugins = Array.isArray(response.plugins) ? response.plugins as Record<string, unknown>[] : [];
    io.stdout(formatPluginsList(plugins));
    return 0;
  }
  if (parsed.action === 'search') {
    const items = Array.isArray(response.items) ? response.items as Record<string, unknown>[] : [];
    io.stdout(formatSearchResults(items));
    return 0;
  }
  if (parsed.action === 'install') {
    const status = String(response.status ?? '');
    const plugin = response.plugin && typeof response.plugin === 'object' ? response.plugin as Record<string, unknown> : {};
    if (status === 'confirmation-required') {
      const permissions = Array.isArray(response.permissions) ? response.permissions as Record<string, unknown>[] : [];
      const lines = [
        `Confirmation required to ${String(response.operation ?? 'install')} ${String(plugin.name ?? plugin.ghostId ?? parsed.pluginId)} v${String(plugin.version ?? '')} (${String(plugin.pluginId ?? parsed.pluginId)} / ${String(plugin.releaseId ?? '')}).`,
        ...(permissions.length > 0
          ? ['Requested permissions:', ...permissions.map(item => `  - ${String(item.key ?? item.labelKey ?? '')}${item.detail ? `: ${String(item.detail)}` : ''}`)]
          : ['No additional permissions requested.']),
        `Re-run with --yes to approve and install.`,
      ];
      io.stdout(lines.join('\n'));
      return 2;
    }
    io.stdout(`${status}: ${String(plugin.instanceId ?? plugin.ghostId ?? parsed.pluginId)} v${String(plugin.version ?? '')} (enabled=${String(plugin.enabled ?? false)})`);
    return 0;
  }
  const plugin = response.plugin && typeof response.plugin === 'object' ? response.plugin as Record<string, unknown> : {};
  io.stdout(`${String(response.status ?? parsed.action)}: ${String(plugin.instanceId ?? parsed.instanceId)} (enabled=${String(plugin.enabled ?? false)})`);
  return 0;
}
