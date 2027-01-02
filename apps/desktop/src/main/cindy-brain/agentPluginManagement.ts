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
      z.object({ action: z.literal('update'), key: z.string().min(1).max(64), value: z.json(), revision: z.string().min(1).max(128) }).strict(),
    ]),
  }).strict(),
]);

export type AgentPluginOperation = z.infer<typeof agentPluginOperationSchema>;

export function isAgentWrite(request: AgentPluginOperation): boolean {
  return (request.kind === 'automation-host' && request.operation.action === 'select') ||
    (request.kind === 'settings' && request.operation.action === 'update');
}

function settingFailure(errorCode: string, detail?: { message?: unknown; reason?: unknown }): Record<string, unknown> {
  const message = typeof detail?.message === 'string' ? detail.message.trim().slice(0, 500) : '';
  const reason = typeof detail?.reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(detail.reason) ? detail.reason : '';
  return { ok: false, errorCode, ...(reason ? { reason } : {}), ...(message ? { message } : {}) };
}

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
  const decode = (result: unknown) => {
    if (typeof result !== 'object' || result === null ||
        ('ok' in result && result.ok === false) || !Object.hasOwn(result, 'value')) return null;
    const { value, revision } = result as { value: unknown; revision?: unknown };
    const parsed = z.json().safeParse(value);
    if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 16_384) return null;
    return { value: parsed.data, ...(typeof revision === 'string' && revision.length > 0 && revision.length <= 128 ? { revision } : {}) };
  };
  if (operation.action === 'update') {
    if (!canWrite(setting.updateTool)) return { ok: false, errorCode: 'SETTING_READ_ONLY' };
    if (Buffer.byteLength(JSON.stringify(operation.value)) > 16_384) {
      return { ok: false, errorCode: 'SETTING_VALUE_TOO_LARGE' };
    }
    const before = await invoke(setting.readTool, { key: setting.key });
    if (!before.ok || !current()) return { ok: false, errorCode: 'SETTING_READ_UNAVAILABLE' };
    const snapshot = decode(before.result);
    if (!snapshot?.revision) return { ok: false, errorCode: 'SETTING_REVISION_UNSUPPORTED' };
    if (snapshot.revision !== operation.revision) return { ok: false, errorCode: 'SETTING_REVISION_CHANGED' };
    const updated = await call({
      ghostId: installedGhostStoragePart(ghost), tool: setting.updateTool,
      args: { key: setting.key, value: operation.value, revision: operation.revision }, isCurrent: current,
    });
    if (!updated.ok) return settingFailure(updated.errorCode, { message: updated.message });
    if (typeof updated.result === 'object' && updated.result !== null) {
      const { ok, errorCode, message } = updated.result as { ok?: unknown; errorCode?: unknown; message?: unknown };
      if (errorCode === 'SETTING_REVISION_CHANGED') return settingFailure(errorCode, { message });
      if (ok === false) return settingFailure('SETTING_UPDATE_REJECTED', { reason: errorCode, message });
    }
    if (typeof updated.result !== 'object' || updated.result === null ||
        !('ok' in updated.result) || updated.result.ok !== true) {
      return { ok: false, errorCode: 'SETTING_UPDATE_UNCONFIRMED' };
    }
    const committed = decode(updated.result);
    return committed?.revision && committed.revision !== operation.revision
      ? { ok: true, key: setting.key, scope: setting.scope, ...committed }
      : { ok: false, errorCode: 'SETTING_UPDATE_UNCONFIRMED' };
  }
  const read = await invoke(setting.readTool, { key: setting.key });
  if (!current() || !read.ok || typeof read.result !== 'object' || read.result === null ||
      ('ok' in read.result && read.result.ok === false) ||
      !Object.hasOwn(read.result, 'value')) {
    return { ok: false, errorCode: 'SETTING_READ_UNAVAILABLE' };
  }
  const value = decode(read.result);
  if (!value) {
    return { ok: false, errorCode: 'SETTING_READBACK_UNAVAILABLE' };
  }
  return { ok: true, key: setting.key, scope: setting.scope, ...value };
}
