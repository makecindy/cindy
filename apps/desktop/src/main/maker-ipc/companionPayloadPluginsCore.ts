import type { CompanionPayloadScope } from '../../shared/pluginRuntime.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface CompanionPayloadPorts {
  assertCurrent(): void;
  botExists(id: string): Promise<boolean>;
  capturePluginTarget(id: string): string | null;
  resolvePlugin(id: string): string | null;
  set(bot: string, plugin: string, enabled: boolean, check: () => void, scope: CompanionPayloadScope): Promise<void>;
  read(bot: string, scope: CompanionPayloadScope): Readonly<Record<string, string>>;
}

export async function companionPayloadPlugins(ports: CompanionPayloadPorts, bot: unknown,
  plugin?: unknown, enabled?: unknown, scope: unknown = 'main'): Promise<string[]> {
  ports.assertCurrent();
  if (typeof bot !== 'string' || !bot || bot.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid companion id');
  if (scope !== 'main' && scope !== 'delegations') throwIpcError('INVALID_PARAMS', 'Invalid companion plugin scope');
  let change: { id: string; enabled: boolean; target: string | null } | undefined;
  if (plugin !== undefined || enabled !== undefined) {
    if (typeof plugin !== 'string' || !plugin || plugin.length > 256 || typeof enabled !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid plugin permission');
    const target = ports.capturePluginTarget(plugin);
    if (enabled && (!target || ports.resolvePlugin(plugin) !== plugin))
      throwIpcError('INVALID_PARAMS', 'Expected an installed plugin instance id');
    change = { id: plugin, enabled, target };
  }
  const found = await ports.botExists(bot);
  ports.assertCurrent();
  if (!found) throwIpcError('NOT_FOUND', 'Companion not found');
  if (change) {
    const { id, enabled, target } = change;
    const check = () => {
      ports.assertCurrent();
      if (ports.capturePluginTarget(id) !== target) throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    };
    check();
    await ports.set(bot, id, enabled, check, scope);
    ports.assertCurrent();
  }
  return Object.keys(ports.read(bot, scope));
}
