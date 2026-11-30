import { pluginToolVisible } from '@cindy/plugin-protocol';
import { z } from 'zod';
import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostPipeDispatcher } from './pipeDispatcher.js';

export const agentPluginOperationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inspect'), observeRuntime: z.literal(true).optional() }).strict(),
  z.object({
    kind: z.literal('automation-host'),
    operation: z.discriminatedUnion('action', [
      z.object({ action: z.literal('read') }).strict(),
      z.object({ action: z.literal('select'), revision: z.number().int().nonnegative().max(2147483646) }).strict(),
    ]),
  }).strict(),
  z.object({
    kind: z.literal('settings'),
    operation: z.discriminatedUnion('action', [
      z.object({ action: z.literal('list') }).strict(),
      z.object({ action: z.literal('get'), key: z.string().min(1).max(64) }).strict(),
      z.object({ action: z.literal('update'), key: z.string().min(1).max(64), value: z.json() }).strict(),
    ]),
  }).strict(),
]);

export type AgentPluginOperation = z.infer<typeof agentPluginOperationSchema>;

export async function executePluginSettings(
  ghost: InstalledGhost,
  operation: Extract<AgentPluginOperation, { kind: 'settings' }>['operation'],
  current: () => boolean,
  call: GhostPipeDispatcher['callGhostTool'],
): Promise<Record<string, unknown>> {
  const settings = (ghost.manifest.agentSettings ?? []).filter(item =>
    pluginToolVisible(ghost.manifest, item.readTool, 'model'));
  const canWrite = (tool: string | undefined): tool is string =>
    !!tool && pluginToolVisible(ghost.manifest, tool, 'model');
  if (operation.action === 'list') {
    return { ok: true, settings: settings.map(({ key, scope, readTool, updateTool }) => ({
      key, scope, writable: canWrite(updateTool),
      description: ghost.manifest.tools?.find(tool => tool.name === readTool)?.description,
      ...(canWrite(updateTool) ? {
        update_parameters: ghost.manifest.tools?.find(tool => tool.name === updateTool)?.parameters,
      } : {}),
    })) };
  }
  const setting = settings.find(item => item.key === operation.key);
  if (!setting) return { ok: false, errorCode: 'SETTING_NOT_DECLARED' };
  const invoke = (tool: string, args: Record<string, unknown>) => call({
    ghostId: installedGhostStoragePart(ghost), tool, args, isCurrent: current, timeoutMs: 10_000,
  });
  if (operation.action === 'update') {
    if (!canWrite(setting.updateTool)) return { ok: false, errorCode: 'SETTING_READ_ONLY' };
    if (Buffer.byteLength(JSON.stringify(operation.value)) > 16_384) {
      return { ok: false, errorCode: 'SETTING_VALUE_TOO_LARGE' };
    }
    const updated = await invoke(setting.updateTool, { key: setting.key, value: operation.value });
    if (!updated.ok) return { ok: false, errorCode: updated.errorCode };
    if (!current()) return { ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' };
    if (typeof updated.result !== 'object' || updated.result === null ||
        !('ok' in updated.result) || updated.result.ok !== true) {
      return { ok: false, errorCode: 'SETTING_UPDATE_UNCONFIRMED' };
    }
  }
  const read = await invoke(setting.readTool, { key: setting.key });
  if (!current() || !read.ok || typeof read.result !== 'object' || read.result === null ||
      ('ok' in read.result && read.result.ok === false) ||
      !Object.hasOwn(read.result, 'value')) {
    return { ok: false, errorCode: operation.action === 'update' ? 'SETTING_READBACK_UNAVAILABLE' : 'SETTING_READ_UNAVAILABLE' };
  }
  const value = z.json().safeParse((read.result as { value: unknown }).value);
  if (!value.success || Buffer.byteLength(JSON.stringify(value.data)) > 16_384) {
    return { ok: false, errorCode: 'SETTING_READBACK_UNAVAILABLE' };
  }
  return { ok: true, key: setting.key, scope: setting.scope, value: value.data };
}
