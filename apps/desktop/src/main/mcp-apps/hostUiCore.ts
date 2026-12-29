import { randomUUID } from 'node:crypto';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps/app-bridge';
import { isInlineComposerAction, isMessageAction } from '@cindy/plugin-protocol';
import type { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import type { McpAppResourceBinding } from './host.js';
import { allowsRemotePluginStatus } from '../../shared/ghost.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { onPagePermissionSessionChanged } from './pagePermissions.js';

type Reply = { caller: string; finish(value: unknown, error?: string): void };
export type PluginHostUiEntry = NonNullable<ReturnType<typeof readPluginHostUi>>;

export interface PluginUiActionTarget {
  readonly caller: string;
  send(message: Record<string, unknown>): void;
  onClosed(closed: () => void): () => void;
}

export interface PluginUiHold {
  held(): boolean;
  generation(): number;
}

const HOLD_CHECK_MS = 1_000;
const AFTER_HOLD_MS = 5_000;

function startDeadline(ms: number, expire: () => void, hold?: PluginUiHold): () => void {
  let left = ms;
  let seen = hold?.generation();
  let timer: NodeJS.Timeout;
  const arm = () => {
    const step = hold ? Math.min(left, HOLD_CHECK_MS) : left;
    timer = setTimeout(() => {
      const generation = hold?.generation();
      if (hold?.held() || generation !== seen) {
        seen = generation;
        left = Math.max(left, AFTER_HOLD_MS);
      } else left -= step;
      if (left > 0) arm();
      else expire();
    }, step);
    timer.unref();
  };
  arm();
  return () => clearTimeout(timer);
}

export function createPluginUiActions(hold?: PluginUiHold) {
  const replies = new Map<string, Reply>();
  return {
    finish(caller: string, id: string, result: unknown, error?: string): void {
      const pending = replies.get(id);
      if (!pending || pending.caller !== caller) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
      pending.finish(result, error);
    },
    request(target: PluginUiActionTarget, input: Record<string, unknown>, signal: AbortSignal,
      observe?: (value: unknown) => void, timeoutMs = 30_000): Promise<unknown> {
      const requestId = randomUUID();
      return new Promise<unknown>((resolve, reject) => {
        let active = true;
        const cleanup = () => {
          if (!active) return;
          active = false;
          replies.delete(requestId);
          stopDeadline();
          signal.removeEventListener('abort', abort);
          offClosed();
          if (observe) {
            try { target.send({ kind: 'draft-unwatch', requestId }); } catch { }
          }
        };
        const finish = (value: unknown, error?: string) => {
          if (!active) return;
          if (error) { cleanup(); reject(new Error(error)); return; }
          try { observe?.(value); } catch (failure) { cleanup(); reject(failure); return; }
          stopDeadline();
          if (!observe) cleanup();
          resolve(value);
        };
        const abort = () => finish(undefined, 'MCP_APP_ACTION_CANCELLED');
        const stopDeadline = startDeadline(timeoutMs, () => finish(undefined, 'MCP_APP_ACTION_TIMEOUT'), hold);
        replies.set(requestId, { caller: target.caller, finish });
        signal.addEventListener('abort', abort, { once: true });
        const offClosed = target.onClosed(abort);
        try { target.send({ ...input, requestId }); }
        catch (failure) { cleanup(); reject(failure); }
      });
    },
  };
}

export type PluginUiWindowAction = (caller: string, input: Record<string, unknown>, signal: AbortSignal,
  assertCurrent: () => void | Promise<void>, observe?: (value: unknown) => void) => Promise<unknown>;

export interface PluginUiPageCall {
  instance: string;
  entry: PluginHostUiEntry;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

export interface PluginUiPagePorts {
  readHostUi(instance: string): PluginHostUiEntry | undefined;
  assertWindow(caller: string): void;
  isSideWindow(caller: string): boolean;
  action: PluginUiWindowAction;
  settings(instance: string, args: Record<string, unknown>, assertOperation: () => Promise<void>): Promise<unknown>;
  appearance(call: PluginUiPageCall & { assertCurrent(): void }): Promise<unknown>;
  visibility(call: PluginUiPageCall & { caller: string; assertOperation(): Promise<void> }): Promise<unknown>;
}

const result = (data: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const tool = (name: string, description: string, properties: Record<string, object>, required: string[] = []): Tool => ({
  name: `cindy.ui.${name}`, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export interface PluginUiRemoteTarget {
  deviceId: string;
  assertCurrent?: () => void;
}

const opensFromRemoteStatus = (entry: PluginHostUiEntry | undefined, viewId: string): boolean =>
  !!entry?.ghost && entry.host.views?.some(view => view.id === viewId) === true &&
  entry.host.contributions?.some(item => item.view === viewId && item.kind === 'button' &&
    item.presentation === 'popover' && allowsRemotePluginStatus(entry.ghost, item)) === true;

export function createPluginUiBinder(ports: PluginUiPagePorts) {
  return function bindPluginUiResource(caller: string, sessionId: string | null, instance: string, viewId: string,
  revision: (config: PluginHostUiEntry['config']) => string,
  assertScope?: () => Promise<void>, task?: Record<string, unknown>,
  inlineAction?: { id: string; contributionId: string; openId: string }, messageActionId?: string,
  remote?: PluginUiRemoteTarget, onPluginInteraction?: (id: string) => void): McpAppResourceBinding {
  const entry = ports.readHostUi(instance);
  const view = entry?.host.views?.find(view => view.id === viewId);
  const remoteDeviceId = remote?.deviceId;
  if (!entry || !view || view.scope === 'task' && sessionId === null) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  if (remote && (!remoteDeviceId?.trim() || sessionId === null)) throw new Error('MCP_APP_INVALID_SCOPE');
  if (view.scope !== 'task' && sessionId !== null && !remote) throw new Error('MCP_APP_INVALID_SCOPE');
  if (remote && !opensFromRemoteStatus(entry, viewId)) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  ports.assertWindow(caller);
  const messageDisplay = messageActionId !== undefined;
  if (messageDisplay && (inlineAction || !sessionId || !entry.host.contributions?.some(item =>
    item.id === messageActionId && isMessageAction(item) && item.messageAccess !== 'read')))
    throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  if (inlineAction && (remoteDeviceId || sessionId === null || ports.isSideWindow(caller) ||
    !entry.host.contributions?.some(item => item.id === inlineAction.contributionId && item.view === viewId &&
      isInlineComposerAction(item, entry.host.views)))) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  const composerAction = inlineAction ? { ...inlineAction, instanceId: instance } : undefined;
  const owner = activeOwnerScopeKey();
  const capabilities = messageDisplay ? [] : entry.host.capabilities ?? [];
  const watching = sessionId !== null && !remoteDeviceId && (capabilities.includes('draft') || capabilities.includes('context'))
    ? new AbortController() : undefined;
  const assertBindingCurrent = () => {
    if (remote) {
      remote.assertCurrent?.();
      if (!opensFromRemoteStatus(entry, viewId)) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
    }
    if (watching?.signal.aborted) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    if (owner !== activeOwnerScopeKey() || ports.readHostUi(instance) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
    ports.assertWindow(caller);
  };
  const assertCurrent = () => {
    assertBindingCurrent();
    entry.config.plugin!.assertCurrent(sessionId ?? undefined);
  };
  assertCurrent();
  const assertOperation = async () => { assertCurrent(); await assertScope?.(); assertCurrent(); };
  const applied = (value: unknown) => {
    try {
      assertCurrent();
      onPluginInteraction?.(instance);
    } catch { }
    return result(value);
  };
  let draft: Record<string, unknown> | null = null;
  const tools: Tool[] = messageDisplay || remoteDeviceId ? [] : [tool('open', 'Open another approved view of this plugin.', { viewId: { type: 'string' }, input: { type: 'object' } }, ['viewId'])];
  if (composerAction) tools.push(tool('composerAction', 'Start once or finish this composer presentation.', {
    phase: { enum: ['start', 'finish'] }, status: { enum: ['success', 'error'] },
    message: { type: 'string', maxLength: 160 },
  }, ['phase']));
  if (!messageDisplay && entry.host.settings?.length) tools.push(tool('settings', 'Read, update or reset this plugin’s registered settings.', {
    operation: { enum: ['get', 'update', 'reset'] }, patch: { type: 'object' },
  }, ['operation']));
  if (!remoteDeviceId && capabilities.includes('draft') && sessionId !== null) tools.push(tool('draft',
    'Read or edit the bound task draft. Read returns JSON document chunks. Write text or a structured document, never both. A structured write needs the mounted editor. Replacing requires revision; never sends a message.', {
      mode: { enum: ['read', 'append', 'replace', 'replace-selection'] }, text: { type: 'string', maxLength: 128000 }, revision: { type: 'string' },
      document: { type: 'object', properties: { type: { const: 'doc' }, content: { type: 'array' } }, required: ['type', 'content'],
        description: 'Tiptap document in the same format as read. Preserve non-text nodes and marks when editing text.' },
      offset: { type: 'integer', minimum: 0 },
    }, ['mode']));
  if (capabilities.includes('appearance')) tools.push(tool('appearance', 'Read or patch Cindy appearance through its settings owner.', {
    patch: { type: 'object' }, reset: { type: 'array', items: { type: 'string' } }, ifRevision: { type: 'string' },
  }));
  if (capabilities.includes('visibility')) tools.push(tool('visibility', 'Read or change the owning Cindy window or its UI regions.', {
    visible: { type: 'boolean' }, regions: { type: 'object', additionalProperties: { type: 'boolean' } },
  }));
  return {
    config: entry.config, ...(remoteDeviceId ? { remoteDeviceId } : {}), id: `${instance}:${viewId}`, title: view.title, serverId: entry.config.id,
    ...(messageDisplay ? { messageDisplay: true } : {}),
    serverRevision: revision(entry.config), resourceUri: view.resourceUri, assertCurrent, assertBindingCurrent, assertOperation, hostTools: tools,
    ...(watching ? {
      async observeContext(changed: () => void, signal: AbortSignal) {
        const stop = () => { signal.removeEventListener('abort', stop); unlistenSession(); watching.abort(); };
        const unlistenSession = onPagePermissionSessionChanged((id, patch) => {
          if (id !== sessionId || !('clearedAt' in patch || 'status' in patch && patch.status !== 'active')) return;
          stop();
          draft = null;
        });
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
        try {
          if (!capabilities.includes('draft')) return stop;
          await ports.action(caller, { kind: 'draft-watch', sessionId }, watching.signal, assertCurrent, value => {
            assertCurrent();
            const snapshot = value as Record<string, unknown>;
            draft = { revision: snapshot.revision, selection: snapshot.selection ?? null }; changed();
          });
          return stop;
        } catch (failure) { stop(); throw failure; }
      },
    } : {}),
    projectContext(context: McpUiHostContext) {
      assertCurrent();
      const supplied = context.cindy && typeof context.cindy === 'object' && !Array.isArray(context.cindy)
        ? context.cindy as Record<string, unknown> : {};
      return { source: { instanceId: instance, viewId, sessionId, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}) }, capabilities,
        input: supplied.input && typeof supplied.input === 'object' && !Array.isArray(supplied.input) ? supplied.input : {},
        ...(composerAction ? { composerAction: { version: 1, dynamicItems: true, draftDocument: true, queuedActions: true } } : {}),
        ...(sessionId !== null && capabilities.includes('context') ? {
          context: { ...(supplied.context && typeof supplied.context === 'object' && !Array.isArray(supplied.context) ? supplied.context : {}),
            ...(!remoteDeviceId && task ? { task } : {}), sessionId, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}) },
          selection: remoteDeviceId ? '' : supplied.selection ?? '',
        } : {}),
        ...(!remoteDeviceId && sessionId !== null && capabilities.includes('draft') ? { draft } : {}),
      };
    },
    async callHostTool(name, args, signal) {
      await assertOperation(); signal.throwIfAborted();
      if (!tools.some(tool => tool.name === name)) throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
      switch (name) {
        case 'cindy.ui.composerAction': {
          const { phase, status, message } = args;
          if (phase === 'start' && Object.keys(args).length === 1) {
            const reply = await ports.action(caller, { kind: 'composer-action-start', sessionId, composerAction }, signal, assertOperation);
            if (!reply || typeof reply !== 'object' || !('started' in reply) || reply.started !== true)
              throw new Error('MCP_APP_ACTION_UNAVAILABLE');
            return result({ started: true });
          }
          if (phase !== 'finish' || (status !== 'success' && status !== 'error') ||
              message !== undefined && (typeof message !== 'string' || message.length > 160) ||
              Object.keys(args).some(key => !['phase', 'status', 'message'].includes(key)))
            throw new Error('MCP_APP_INVALID_REQUEST');
          return result(await ports.action(caller, { kind: 'composer-action-finish', sessionId, composerAction,
            status, message }, signal, assertOperation));
        }
        case 'cindy.ui.settings':
          if (!['get', 'update', 'reset'].includes(String(args.operation))) throw new Error('MCP_APP_INVALID_REQUEST');
          return result(await ports.settings(instance, args, assertOperation));
        case 'cindy.ui.open': {
          if (args.input !== undefined && (!args.input || typeof args.input !== 'object' || Array.isArray(args.input))) throw new Error('MCP_APP_INVALID_REQUEST');
          const target = entry.host.views?.find(view => view.id === args.viewId);
          if (!target || target.scope === 'task' && sessionId === null) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
          return result(await ports.action(caller, { kind: 'open', instanceId: instance, viewId: target.id,
            sessionId: target.scope === 'task' ? sessionId : null, input: args.input }, signal, assertOperation));
        }
        case 'cindy.ui.draft':
          if (args.mode === 'read') {
            if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || (args.offset as number) < 0) ||
              args.revision !== undefined && typeof args.revision !== 'string' || (args.offset as number) > 0 && typeof args.revision !== 'string')
              throw new Error('MCP_APP_INVALID_REQUEST');
            return result(await ports.action(caller, { kind: 'draft-read', sessionId, offset: args.offset ?? 0,
              revision: args.revision, ...(composerAction ? { composerAction } : {}) }, signal, assertOperation));
          }
          const document = args.document;
          if (!['append', 'replace', 'replace-selection'].includes(String(args.mode)) ||
              (args.text !== undefined) === (document !== undefined) ||
              args.text !== undefined && (typeof args.text !== 'string' || args.text.length > 128000) ||
              document !== undefined && (!document || typeof document !== 'object' || Array.isArray(document) ||
                (document as Record<string, unknown>).type !== 'doc' || !Array.isArray((document as Record<string, unknown>).content) ||
                JSON.stringify(document).length > 128000) ||
              args.mode !== 'append' && typeof args.revision !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
          return applied(await ports.action(caller, { kind: 'draft', sessionId, mode: args.mode,
            ...(document === undefined ? { text: args.text } : { document }), revision: args.revision,
            ...(composerAction ? { composerAction } : {}) }, signal, assertOperation));
        case 'cindy.ui.appearance':
          return (args.patch !== undefined || args.reset !== undefined ? applied : result)(
            await ports.appearance({ instance, entry, args, signal, assertCurrent }));
        case 'cindy.ui.visibility':
          return result(await ports.visibility({ caller, instance, entry, args, signal, assertOperation }));
        default: throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
      }
    },
  };
};
}

interface PageSession { title: string; workingDir: string | null; model: string | null; clearedAt: unknown; remoteHostId?: string | null }

export function createPluginUiResourceResolver<S extends PageSession>(ports: {
  assertSession(sessionId: string): Promise<{ owner: object; session: S }>;
  revision(config: PluginHostUiEntry['config']): string;
  bind: ReturnType<typeof createPluginUiBinder>;
  onPluginInteraction?(id: string): void;
  remote?: {
    readHostUi: PluginUiPagePorts['readHostUi'];
    assertTarget(deviceId: string): void;
    assertSession(deviceId: string, sessionId: string): Promise<void>;
  };
}) {
  return async (caller: string, sessionId: string | null, source: { instanceId: string; viewId: string;
    messageActionId?: string; composerAction?: { id: string; contributionId: string } }, openId?: string, deviceId?: string) => {
    if (deviceId !== undefined) {
      const { remote } = ports;
      if (!remote) throw new Error('MCP_APP_REMOTE_DEVICE_UNSUPPORTED');
      if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
      if (source.composerAction || source.messageActionId !== undefined) throw new Error('MCP_APP_OWNER_ONLY');
      remote.assertTarget(deviceId);
      const entry = remote.readHostUi(source.instanceId);
      if (!opensFromRemoteStatus(entry, source.viewId)) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      const assertScope = () => remote.assertSession(deviceId, sessionId);
      await assertScope();
      if (remote.readHostUi(source.instanceId) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      return ports.bind(caller, sessionId, source.instanceId, source.viewId, ports.revision, assertScope,
        undefined, undefined, undefined, { deviceId, assertCurrent: () => remote.assertTarget(deviceId) }, ports.onPluginInteraction);
    }
    const scope = sessionId === null ? undefined : await ports.assertSession(sessionId);
    if (scope?.session.remoteHostId)
      throw new Error('MCP_APP_OWNER_ONLY');
    return ports.bind(caller, sessionId, source.instanceId, source.viewId, ports.revision, async () => {
      if (!scope || sessionId === null) return;
      const latest = await ports.assertSession(sessionId);
      if (latest.owner !== scope.owner || latest.session.clearedAt !== scope.session.clearedAt ||
          latest.session.remoteHostId)
        throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    }, scope ? { title: scope.session.title, workingDir: scope.session.workingDir, model: scope.session.model } : undefined,
    source.composerAction && openId ? { ...source.composerAction, openId } : undefined, source.messageActionId, undefined, ports.onPluginInteraction);
  };
}
