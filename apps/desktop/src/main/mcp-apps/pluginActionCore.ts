import { isDynamicComposerContribution, isMessageAction, matchesGhostHostUiAttachment, type GhostHostUiContribution } from '@cindy/plugin-protocol';
import { allowsRemotePluginStatus, GHOST_HANDOFF_MAX_BYTES_PER_FILE } from '../../shared/ghost.js';
import type { McpAppsHost } from './host.js';
import type { PluginHostUiEntry } from './hostUiCore.js';
import { projectActionMessage } from './messageAction.js';
import type { NativePluginUiState } from './nativeState.js';
import { parsePluginSelectionArgs } from './pluginSelectionCore.js';

type ActionResult = Awaited<ReturnType<McpAppsHost['callPluginAction']>>;
interface ActionSession { clearedAt: unknown; remoteHostId?: string | null }

export interface PluginActionPorts<Owner extends object = object> {
  readHostUi(instance: string): PluginHostUiEntry | undefined;
  currentOwner(): Owner | undefined;
  assertSession(sessionId: string): Promise<{ owner: object; session: ActionSession }>;
  snapshot: NativePluginUiState['snapshot'];
  call: McpAppsHost['callPluginAction'];
  settings(input: { operation: 'get' | 'update' | 'reset'; section: string; patch?: Record<string, unknown> },
    assertCurrent: () => Promise<void>): Promise<unknown>;
  remote?: { assertTarget(deviceId: string): void; assertSession(deviceId: string, sessionId: string | null): Promise<void> };
  attachments?(owner: Owner | undefined): (instance: string, result: ActionResult,
    scope: { assertCurrent: () => Promise<void>; signal: AbortSignal }) => Promise<unknown>;
}

export function createPluginActions<Owner extends object>(ports: PluginActionPorts<Owner>) {
  const providerCalls = new Map<string, Map<string, AbortController>>();
  return {
    release(caller: string): void {
      for (const call of providerCalls.get(caller)?.values() ?? []) call.abort();
      providerCalls.delete(caller);
    },
    cancel(caller: string, requestId: unknown): void {
      if (typeof requestId !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
      providerCalls.get(caller)?.get(requestId)?.abort();
    },
    async settings(raw: object, assertWindow: () => void): Promise<unknown> {
      const input = raw as { instanceId?: unknown; operation?: unknown; patch?: unknown };
      if (typeof input.instanceId !== 'string' || !['get', 'update', 'reset'].includes(String(input.operation))) throw new Error('MCP_APP_INVALID_REQUEST');
      const entry = ports.readHostUi(input.instanceId);
      if (!entry?.host.settings?.length) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      const assertCurrent = async () => {
        entry.config.plugin!.assertCurrent();
        assertWindow();
        if (ports.readHostUi(input.instanceId as string) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      };
      return await ports.settings({ operation: input.operation as 'get' | 'update' | 'reset',
        section: `plugins.${input.instanceId}`, patch: input.patch as Record<string, unknown> | undefined }, assertCurrent);
    },
    async run(caller: string, sessionId: string | null, raw: object, assertWindow: () => void): Promise<unknown> {
      const action = raw as { instanceId?: unknown; id?: unknown; kind?: unknown; value?: unknown; input?: unknown; requestId?: unknown; selection?: unknown; deviceId?: unknown };
      if (typeof action.instanceId !== 'string' || typeof action.id !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
      if (action.deviceId !== undefined && !ports.remote) throw new Error('MCP_APP_REMOTE_DEVICE_UNSUPPORTED');
      if (action.deviceId !== undefined && (typeof action.deviceId !== 'string' || !action.deviceId.trim() || action.deviceId.length > 2048))
        throw new Error('MCP_APP_INVALID_REQUEST');
      const remoteDeviceId = action.deviceId;
      const entry = ports.readHostUi(action.instanceId);
      const declaration = action.kind === 'command' ? entry?.host.commands?.find(command => command.id === action.id)
        : entry?.host.contributions?.find(contribution => contribution.id === action.id);
      if (!entry || !declaration?.tool) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      if (remoteDeviceId !== undefined) {
        if (action.kind === 'command') throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
        if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
        const contribution = declaration as GhostHostUiContribution;
        if (contribution.kind !== 'button' || contribution.dynamicItems === true ||
            !allowsRemotePluginStatus(entry.ghost, contribution) ||
            !entry.ghost.manifest.tools?.some(tool => tool.name === declaration.tool))
          throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
        ports.remote!.assertTarget(remoteDeviceId);
      }
      const position = 'position' in declaration ? declaration.position : undefined;
      if (position === 'composer.attachment' && !ports.attachments) throw new Error('MCP_APP_UNSUPPORTED');
      const selectionArgs = parsePluginSelectionArgs(position, action);
      const owner = ports.currentOwner();
      const attachments = position === 'composer.attachment' ? ports.attachments?.(owner) : undefined;
      let controller: AbortController | undefined;
      if (position === 'composer.completion' || position === 'composer.attachment') {
        if (typeof action.requestId !== 'string' || !action.requestId || action.requestId.length > 128) throw new Error('MCP_APP_INVALID_REQUEST');
        let calls = providerCalls.get(caller);
        if (!calls) { calls = new Map(); providerCalls.set(caller, calls); }
        if (calls.has(action.requestId)) throw new Error('MCP_APP_INVALID_REQUEST');
        controller = new AbortController(); calls.set(action.requestId, controller);
      }
      try {
        const timeout = AbortSignal.timeout(position === 'composer.completion' ? 2000 : 30 * 60_000);
        const signal = controller ? AbortSignal.any([controller.signal, timeout]) : timeout;
        const scope = remoteDeviceId || sessionId === null ? undefined : await ports.assertSession(sessionId);
        const dynamic = !remoteDeviceId && action.kind !== 'command' && isDynamicComposerContribution(declaration as GhostHostUiContribution);
        const assertCurrent = async () => {
          signal.throwIfAborted();
          if (remoteDeviceId) await ports.remote!.assertSession(remoteDeviceId, sessionId);
          assertWindow();
          if (owner !== ports.currentOwner() || ports.readHostUi(action.instanceId as string) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
          entry.config.plugin!.assertCurrent(sessionId ?? undefined);
          if (remoteDeviceId) {
            const contribution = declaration as GhostHostUiContribution;
            if (contribution.kind !== 'button' || !allowsRemotePluginStatus(entry.ghost, contribution))
              throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
          }
          if (scope && sessionId !== null) {
            const latest = await ports.assertSession(sessionId);
            if (latest.owner !== scope.owner || latest.session.clearedAt !== scope.session.clearedAt || latest.session.remoteHostId)
              throw new Error('MCP_APP_SESSION_UNAVAILABLE');
          }
          if (dynamic) {
            if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
            const state = ports.snapshot(caller, { instanceId: action.instanceId as string, id: action.id as string, sessionId });
            const item = state?.items?.find(item => item.id === action.value);
            if (typeof action.value !== 'string' || (state?.visible ?? (declaration as GhostHostUiContribution).visible) !== true ||
                state?.disabled || !item || item.visible === false || item.disabled) throw new Error('MCP_APP_INVALID_REQUEST');
          }
          signal.throwIfAborted();
        };
        await assertCurrent();
        if (!remoteDeviceId && sessionId !== null && (await ports.assertSession(sessionId)).session.remoteHostId) throw new Error('MCP_APP_OWNER_ONLY');
        let value: string | undefined;
        if (action.value !== undefined) {
          const allowed = dynamic || 'options' in declaration && Array.isArray(declaration.options) && declaration.options.some(option => option.value === action.value);
          if (typeof action.value !== 'string' || !allowed) throw new Error('MCP_APP_INVALID_REQUEST');
          value = action.value;
        }
        const args: Record<string, unknown> = { ...declaration.arguments, ...selectionArgs, ...(value === undefined ? {} : { value }) };
        let attachmentBytes: Uint8Array | undefined;
        if (position === 'session.menu') args.cindy_ui = { sessionId };
        if (action.kind !== 'command' && isMessageAction(declaration as GhostHostUiContribution)) {
          if (!sessionId || action.requestId !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
          args.cindy_ui = { sessionId, message: projectActionMessage(action.input) };
        } else if (position === 'composer.completion') {
          const input = action.input as { trigger?: unknown; query?: unknown } | undefined;
          if (!input || input.trigger !== declaration.trigger || typeof input.query !== 'string' || input.query.length > 32768 ||
              action.requestId === undefined) throw new Error('MCP_APP_INVALID_REQUEST');
          args.trigger = input.trigger; args.query = input.query;
        } else if (position === 'composer.attachment') {
          const input = action.input as { attachment?: { name?: unknown; uri?: unknown; bytes?: unknown; size?: unknown; mimeType?: unknown } } | undefined;
          const file = input?.attachment;
          if (!file || typeof file.name !== 'string' || !file.name || file.name.length > 200 || file.uri !== undefined ||
              !(file.bytes instanceof Uint8Array) ||
              typeof file.mimeType !== 'string' || file.mimeType.length > 256 || !Number.isSafeInteger(file.size) ||
              (file.size as number) < 1 || (file.size as number) > GHOST_HANDOFF_MAX_BYTES_PER_FILE ||
              file.bytes.byteLength !== file.size || !matchesGhostHostUiAttachment((declaration as GhostHostUiContribution).accept,
                file as { name: string; mimeType: string })) throw new Error('MCP_APP_INVALID_REQUEST');
          args.attachment = { name: file.name, size: file.size, mimeType: file.mimeType };
          attachmentBytes = Uint8Array.from(file.bytes);
        } else if (action.input !== undefined || action.requestId !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
        signal.throwIfAborted();
        const result = await ports.call(caller, sessionId, { id: action.id, config: entry.config,
          usageSource: position === 'composer.completion' ? 'automatic' : 'user',
          title: declaration.title, assertCurrent, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}),
          ...(attachmentBytes ? { attachmentBytes } : {}) }, declaration.tool, args, signal);
        return attachments ? await attachments(action.instanceId, result, { assertCurrent, signal }) : result;
      } finally {
        if (controller) {
          const calls = providerCalls.get(caller); calls?.delete(action.requestId as string);
          if (!calls?.size) providerCalls.delete(caller);
        }
      }
    },
  };
}
