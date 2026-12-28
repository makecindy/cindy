import path from 'node:path';
import { PLUGIN_UI_VIEW_READS } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import { parseMcpAppCindyLink } from '../../../desktop/src/main/mcp-apps/cindyLinkParse.js';
import { saveAppDownload } from '../../../desktop/src/main/mcp-apps/downloadFile.js';
import type { LocalPluginEnvironment, McpAppResourceBinding, McpAppsHost, McpAppsHostDeps } from '../../../desktop/src/main/mcp-apps/host.js';
import {
  createPluginUiActions, createPluginUiBinder, createPluginUiResourceResolver, type PluginUiActionTarget, type PluginUiPagePorts,
} from '../../../desktop/src/main/mcp-apps/hostUiCore.js';
import { handleMcpAppOperation } from '../../../desktop/src/main/mcp-apps/operations.js';

const ACTION_CHANNEL = 'plugin-ui:action';
const SAVE_DIALOG_MS = 10 * 60_000;

export interface PluginAppWindow {
  readonly key: object;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  send(channel: string, payload: unknown): boolean;
}

interface PluginAppRequest {
  action: string;
  sessionId: string | null;
  input: unknown;
  environment: ReturnType<LocalPluginEnvironment['read']>;
  sideWindow: boolean;
}

interface WindowState {
  window: PluginAppWindow;
  environment: PluginAppRequest['environment'];
  sideWindow: boolean;
  readonly listeners: Set<() => void>;
  readonly yields: Map<string, () => void>;
}

type AssertSession = Parameters<typeof createPluginUiResourceResolver>[0]['assertSession'];

export interface HostPluginWindowAppsPorts {
  service(): { host: McpAppsHost; assertSession: AssertSession };
  onPluginInteraction?(id: string): void;
  readHostUi: PluginUiPagePorts['readHostUi'];
  openSession(sessionId: string): Promise<McpAppResourceBinding>;
  assertCurrent(): void;
  assertAccepting(): void;
  track<T>(work: () => Promise<T>): Promise<T>;
}

function unavailable(): never {
  throw new Error('MCP_APP_VIEW_UNAVAILABLE');
}

function busy(): never {
  throw new Error('MCP_APP_HOST_BUSY');
}

function unsupported(): never {
  throw new Error('MCP_APP_UNSUPPORTED');
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 1024) throw new Error('MCP_APP_INVALID_REQUEST');
  return value;
}

export function createHostPluginWindowApps(ports: HostPluginWindowAppsPorts) {
  const windows = new Map<string, WindowState>();
  const callers = new WeakMap<object, string>();
  const actions = createPluginUiActions();
  let sequence = 0;
  const saving = new Set<string>();

  const current = (caller: string) => windows.get(caller) ?? unavailable();
  const saver = (caller: string) => `${caller}:save`;

  function release(caller: string): void {
    const state = windows.get(caller);
    if (!windows.delete(caller)) return;
    for (const stop of state!.yields.values()) stop();
    void ports.service().host.releaseCaller(caller).catch(() => {});
  }

  function enter(window: PluginAppWindow, request: PluginAppRequest): string {
    let caller = callers.get(window.key);
    if (!caller) {
      const created = caller = `window:${++sequence}`;
      callers.set(window.key, created);
      windows.set(created, { window, environment: request.environment, sideWindow: request.sideWindow, listeners: new Set(), yields: new Map() });
      window.signal.addEventListener('abort', () => release(created), { once: true });
    }
    const state = current(caller);
    const { visible, focused } = state.environment.window;
    const next = request.environment.window;
    Object.assign(state, { window, environment: request.environment, sideWindow: request.sideWindow });
    if (visible !== next.visible || focused !== next.focused) for (const changed of state.listeners) changed();
    return caller;
  }

  function target(caller: string, replyTo = caller): PluginUiActionTarget {
    const { window } = current(caller);
    return {
      caller: replyTo,
      send(message) {
        window.assertCurrent();
        if (!window.send(ACTION_CHANNEL, message)) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
      },
      onClosed(closed) {
        window.signal.addEventListener('abort', closed, { once: true });
        return () => window.signal.removeEventListener('abort', closed);
      },
    };
  }

  const resolvePage = createPluginUiResourceResolver({
    onPluginInteraction: ports.onPluginInteraction,
    assertSession: id => ports.service().assertSession(id),
    revision: config => ports.service().host.serverRevision(config),
    bind: createPluginUiBinder({
      readHostUi: ports.readHostUi,
      assertWindow: caller => { current(caller).window.assertCurrent(); },
      isSideWindow: caller => current(caller).sideWindow,
      async action(caller, input, signal, assertCurrent, observe) {
        await assertCurrent();
        signal.throwIfAborted();
        const value = await actions.request(target(caller), input, signal, observe);
        await assertCurrent();
        return value;
      },
      settings: unsupported, appearance: unsupported, visibility: unsupported,
    }),
  });

  async function run(caller: string, sessionId: string | null, input: Record<string, unknown>): Promise<unknown> {
    const { host } = ports.service();
    switch (input.op) {
      case 'window-state': return {};
      case 'host-result':
        actions.finish(caller, text(input.requestId), input.result, input.error === undefined ? undefined : text(input.error));
        return {};
      case 'save-result':
        if (input.path !== null && !path.isAbsolute(text(input.path))) throw new Error('MCP_APP_INVALID_REQUEST');
        actions.finish(saver(caller), text(input.requestId), input.path);
        return {};
      case 'yield-view-slot': {
        const { yields } = current(caller);
        const openId = text(input.openId);
        yields.get(openId)?.();
        yields.delete(openId);
        if (input.cancel !== true) yields.set(openId, host.requestRetainedViewSlot(caller));
        return {};
      }
      case 'asset-read': return host.readWindowAsset(caller, sessionId, text(input.viewId), text(input.path));
      default:
        return handleMcpAppOperation(host, caller, sessionId, input,
          { resource: (source, openId, deviceId) => resolvePage(caller, sessionId, source, openId, deviceId) }, ports.openSession, parseMcpAppCindyLink, true);
    }
  }

  const downloadFile: NonNullable<McpAppsHostDeps['downloadFile']> = async ({ caller, ...input }) => {
    if (saving.has(caller)) throw new Error('MCP_APP_DOWNLOAD_BUSY');
    saving.add(caller);
    try {
      return await saveAppDownload({ ...input, showSaveDialog: async name =>
        await actions.request(target(caller, saver(caller)), { kind: 'save-file', name }, input.signal, undefined, SAVE_DIALOG_MS) as string | null });
    } finally {
      saving.delete(caller);
    }
  };

  return {
    downloadFile,
    environment(caller: string): LocalPluginEnvironment | undefined {
      const state = windows.get(caller);
      return state && {
        read: () => state.environment,
        subscribe(changed) {
          state.listeners.add(changed);
          return () => { state.listeners.delete(changed); };
        },
      };
    },
    async invoke(window: PluginAppWindow, raw: unknown): Promise<unknown> {
      ports.assertCurrent();
      window.assertCurrent();
      const request = raw as PluginAppRequest;
      const { input } = request;
      if (!input || typeof input !== 'object' || Array.isArray(input) || (input as { op?: unknown }).op !== request.action)
        throw new Error('MCP_APP_INVALID_REQUEST');
      if ('deviceId' in input && input.deviceId !== undefined) throw new Error('MCP_APP_REMOTE_DEVICE_UNSUPPORTED');
      const caller = enter(window, request);
      const work = () => run(caller, request.sessionId, input as Record<string, unknown>);
      const reads = PLUGIN_UI_VIEW_READS.includes(request.action);
      if (!reads) try { ports.assertAccepting(); } catch { busy(); }
      const result = await (reads ? work() : ports.track(work));
      ports.assertCurrent();
      window.assertCurrent();
      return result;
    },
  };
}
