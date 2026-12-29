import fs from 'node:fs/promises';
import { GHOST_SCHEME, ghostPanelLoopbackEmbedAllowed, type InstalledGhost, type GhostAppContextResult, type GhostAgentModelsResult, type GhostModelPreferencesResult, type GhostMediaModelsResult, type GhostMediaModelType } from '../../../shared/ghost.js';
import type { PluginModelPickerResult } from '../../../shared/pluginModelPicker.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { restrictSvg } from '../../cindy-media/svgDocument.js';
import { GHOST_BOOT_PATH, GHOST_BRIDGE_ERROR_PATH, GHOST_MAIL_SDK_PATH, ghostBootHtml, ghostFileMime, resolveGhostFilePath } from './ghostFiles.js';
import ghostBridgeErrorRuntimeSource from './ghostBridgeErrorRuntime.js?raw';
import mailComposeRuntimeSource from './mailComposeRuntime.js?raw';
import { handleGhostKvRequest, readBoundedBodyText } from './ghostKvEndpoint.js';

export const GHOST_HTML_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' data: blob:";
const GHOST_LOOPBACK_FRAME_CSP = "frame-src 'self' http://127.0.0.1:* http://localhost:*";
export interface GhostKvProtocolStore {
  read(ghostId: string): Record<string, unknown>;
  write(ghostId: string, value: Record<string, unknown>): void;
  captureTarget(ghostId: string): unknown;
  isTargetCurrent(ghostId: string, expectedTarget: unknown): boolean;
}
export type GhostPageEndpoint = (args: {
  ghostId: string; method: string; pathname: string;
  readBodyText: () => Promise<string>; isCurrent: () => boolean;
  confirmConnection?: (label: string, host: string) => Promise<boolean>;
}) => Promise<{ status: number; body?: string }>;
export interface GhostPagePorts {
  ghost: InstalledGhost;
  origin?: string;
  isCurrent: () => boolean;
  ghostKvStore: GhostKvProtocolStore | null;
  ghostWakeHandler: ((ghostId: string) => Promise<{ state: string }>) | null;
  ghostAppContextProvider: (() => GhostAppContextResult) | null;
  ghostModelPickerProvider: ((id: string, options: unknown, current: () => boolean, signal: AbortSignal) => Promise<PluginModelPickerResult>) | null;
  ghostAgentModelsProvider: ((id: string, device?: string) => Promise<GhostAgentModelsResult>) | null;
  ghostModelPreferencesProvider: GhostModelPreferencesProvider | null;
  ghostMediaModelsProvider: ((id: string, type: GhostMediaModelType) => Promise<GhostMediaModelsResult>) | null;
  ghostModelsHandler: GhostPageEndpoint | null;
  ghostHarnessesHandler?: GhostPageEndpoint | null;
  ghostEngineSettingsHandler?: GhostPageEndpoint | null;
  ghostSecretsHandler: GhostPageEndpoint | null;
  ghostOauthHandler: GhostPageEndpoint | null;
  ghostConnectionsHandler: GhostPageEndpoint | null;
  serveGhostMedia: (id: string, file: string, range: string | null) => Promise<Response>;
  serveGhostLibraryFile: (id: string, file: string, range: string | null) => Promise<Response>;
  serveGhostGallery: (id: string, origin: string) => Promise<Response>;
  log: { error(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
}

export interface GhostModelPreferencesProvider {
  read(id: string): Promise<GhostModelPreferencesResult>;
  applyFavorite(id: string, body: string): Promise<GhostModelPreferencesResult>;
}
const MODEL_PREFERENCES_STATUS: Record<string, number> = {
  PERMISSION_DENIED: 403, INVALID_REQUEST: 400, CONFLICT: 409,
};

export function createGhostPageHandler(ports: GhostPagePorts) {
  const { ghost, isCurrent: isRegistrationCurrent, log } = ports;
  const origin = ports.origin ?? `${GHOST_SCHEME}://${ghost.manifest.id}`;
  const binding = { dir: ghost.dir, entry: ghost.manifest.entry, storagePart: installedGhostStoragePart(ghost) };
  const htmlCsp = ghostPanelLoopbackEmbedAllowed(ghost.manifest) ? `${GHOST_HTML_CSP}; ${GHOST_LOOPBACK_FRAME_CSP}` : GHOST_HTML_CSP;
  const handleRequest = async (request: Request): Promise<Response> => {
    try {
      if (!isRegistrationCurrent()) {
        return new Response(null, {
          status: 403,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      const storagePart = binding.storagePart;
      const url = new URL(request.url);
      if (`${url.protocol}//${url.host}` !== origin) return new Response(null, { status: 403 });
      if (url.pathname.startsWith('/media/')) {
        return restrictSvg(await ports.serveGhostMedia(storagePart, url.pathname.slice('/media/'.length), request.headers.get('range')));
      }
      if (url.pathname.startsWith('/library/')) {
        return ports.serveGhostLibraryFile(storagePart, decodeURIComponent(url.pathname.slice('/library/'.length)), request.headers.get('range'));
      }
      if (url.pathname === '/gallery') {
        return ports.serveGhostGallery(storagePart, origin);
      }
      if (url.pathname === '/wake') {
        if (!ports.ghostWakeHandler) return new Response(null, { status: 503 });
        const wake = await ports.ghostWakeHandler(storagePart);
        return new Response(JSON.stringify(wake), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
        });
      }
      if (url.pathname === '/app-context') {
        if (request.method !== 'GET') return new Response(null, { status: 405 });
        if (!ports.ghostAppContextProvider) return new Response(null, { status: 503 });
        return new Response(JSON.stringify(ports.ghostAppContextProvider()), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (url.pathname === '/model-picker') {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (request.method !== 'POST') return new Response(null, { status: 405, headers });
        if (url.search) return new Response(null, { status: 400, headers });
        if (!ports.ghostModelPickerProvider) return new Response(null, { status: 503, headers });
        let options: unknown;
        try {
          const body = await readBoundedBodyText(request);
          if (body.length > 4096) return new Response(null, { status: 400, headers });
          options = JSON.parse(body || '{}');
        } catch { return new Response(null, { status: 400, headers }); }
        if (!options || typeof options !== 'object' || Array.isArray(options) ||
            Object.keys(options).some(key => !['initial', 'allowRemote'].includes(key))) return new Response(null, { status: 400, headers });
        const result = await ports.ghostModelPickerProvider(storagePart, options, isRegistrationCurrent, request.signal);
        if (!isRegistrationCurrent()) return new Response(null, { status: 403, headers });
        return new Response(JSON.stringify(result), { status: 200, headers });
      }
      if (url.pathname === '/agent-models') {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (request.method !== 'GET') return new Response(null, { status: 405, headers });
        const keys = [...url.searchParams.keys()];
        const ids = url.searchParams.getAll('agent_device_id');
        let agentDeviceId: string | undefined;
        if (keys.length > 0) {
          if (keys.length !== 1 || keys[0] !== 'agent_device_id' || ids.length !== 1) {
            return new Response(null, { status: 400, headers });
          }
          const id = ids[0];
          if (!id || id.length > 128) return new Response(null, { status: 400, headers });
          agentDeviceId = id;
        }
        if (!ports.ghostAgentModelsProvider) return new Response(null, { status: 503, headers });
        try {
          const result = agentDeviceId === undefined
            ? await ports.ghostAgentModelsProvider(storagePart)
            : await ports.ghostAgentModelsProvider(storagePart, agentDeviceId);
          if (!isRegistrationCurrent()) return new Response(null, { status: 403, headers });
          return new Response(JSON.stringify(result), {
            status: result.ok ? 200 : result.errorCode === 'PERMISSION_DENIED' ? 403 : 503,
            headers,
          });
        } catch {
          if (!isRegistrationCurrent()) return new Response(null, { status: 403, headers });
          return new Response(
            JSON.stringify({ ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model catalog unavailable' }),
            { status: 503, headers },
          );
        }
      }
      if (url.pathname === '/model-preferences' || url.pathname === '/model-preferences/favorites') {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        const write = url.pathname === '/model-preferences/favorites';
        if (request.method !== (write ? 'POST' : 'GET')) return new Response(null, { status: 405, headers });
        if (url.search) return new Response(null, { status: 400, headers });
        const provider = ports.ghostModelPreferencesProvider;
        const unavailable = () => new Response(
          JSON.stringify({ ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model preferences unavailable' }),
          { status: 503, headers },
        );
        if (!provider) return unavailable();
        try {
          let result: GhostModelPreferencesResult;
          if (write) {
            let body: string;
            try { body = await readBoundedBodyText(request); }
            catch { return new Response(null, { status: 400, headers }); }
            if (!isRegistrationCurrent()) return new Response(null, { status: 403, headers });
            result = await provider.applyFavorite(storagePart, body);
          } else {
            result = await provider.read(storagePart);
          }
          if (!isRegistrationCurrent()) return new Response(null, { status: 403, headers });
          return new Response(JSON.stringify(result), {
            status: result.ok ? 200 : MODEL_PREFERENCES_STATUS[result.errorCode] ?? 503,
            headers,
          });
        } catch {
          if (!isRegistrationCurrent()) return new Response(null, { status: 403, headers });
          return unavailable();
        }
      }
      if (url.pathname === '/media-models') {
        if (request.method !== 'GET') return new Response(null, { status: 405 });
        const keys = [...url.searchParams.keys()];
        const types = url.searchParams.getAll('type');
        if (keys.length !== 1 || keys[0] !== 'type' || types.length !== 1) {
          return new Response(null, { status: 400 });
        }
        const type = types[0];
        if (type !== 'image' && type !== 'video') {
          return new Response(null, { status: 400 });
        }
        if (!ports.ghostMediaModelsProvider) return new Response(null, { status: 503 });
        const result = await ports.ghostMediaModelsProvider(storagePart, type);
        return new Response(JSON.stringify(result), {
          status: result.ok ? 200 : result.errorCode === 'PERMISSION_DENIED' ? 403 : 503,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
      if (url.pathname === '/kv') {
        if (!ports.ghostKvStore) return new Response(null, { status: 503 });
        const store = ports.ghostKvStore;
        const out = await handleGhostKvRequest({
          method: request.method,
          readBodyText: () => readBoundedBodyText(request),
          store,
          ghostId: storagePart,
          isCurrent: isRegistrationCurrent,
          log,
        });
        return new Response(out.body ?? null, {
          status: out.status,
          headers: {
            ...(out.body !== undefined
              ? { 'Content-Type': 'application/json; charset=utf-8' }
              : {}),
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (url.pathname === '/models' || (url.pathname === '/harnesses' && ports.ghostHarnessesHandler)) {
        const handler = url.pathname === '/models' ? ports.ghostModelsHandler : ports.ghostHarnessesHandler;
        if (!handler) return new Response(null, { status: 503 });
        const out = await handler({
          ghostId: storagePart,
          method: request.method,
          pathname: url.pathname,
          readBodyText: () => readBoundedBodyText(request),
          isCurrent: isRegistrationCurrent,
        });
        return new Response(out.body ?? null, {
          status: out.status,
          headers: {
            ...(out.body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (url.pathname === '/harnesses/open-settings' && ports.ghostEngineSettingsHandler) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (url.search) return new Response(null, { status: 400, headers });
        const out = await ports.ghostEngineSettingsHandler({
          ghostId: storagePart,
          method: request.method,
          pathname: url.pathname,
          readBodyText: () => readBoundedBodyText(request),
          isCurrent: isRegistrationCurrent,
        });
        return new Response(out.body ?? null, { status: out.status, headers });
      }
      if (url.pathname === '/secrets' || url.pathname.startsWith('/secrets/')) {
        if (!ports.ghostSecretsHandler) return new Response(null, { status: 503 });
        const out = await ports.ghostSecretsHandler({
          ghostId: storagePart,
          method: request.method,
          pathname: url.pathname,
          readBodyText: () => readBoundedBodyText(request),
          isCurrent: isRegistrationCurrent,
        });
        return new Response(out.body ?? null, {
          status: out.status,
          headers: {
            ...(out.body !== undefined
              ? { 'Content-Type': 'application/json; charset=utf-8' }
              : {}),
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (url.pathname === '/oauth' || url.pathname.startsWith('/oauth/')) {
        if (!ports.ghostOauthHandler) return new Response(null, { status: 503 });
        const out = await ports.ghostOauthHandler({
          ghostId: storagePart,
          method: request.method,
          pathname: url.pathname,
          readBodyText: () => readBoundedBodyText(request),
          isCurrent: isRegistrationCurrent,
        });
        return new Response(out.body ?? null, {
          status: out.status,
          headers: {
            ...(out.body !== undefined
              ? { 'Content-Type': 'application/json; charset=utf-8' }
              : {}),
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (url.pathname === '/connections' || url.pathname.startsWith('/connections/')) {
        if (!ports.ghostConnectionsHandler) return new Response(null, { status: 503 });
        const out = await ports.ghostConnectionsHandler({
          ghostId: storagePart,
          method: request.method,
          pathname: url.pathname,
          readBodyText: () => readBoundedBodyText(request),
          isCurrent: isRegistrationCurrent,
        });
        return new Response(out.body ?? null, {
          status: out.status,
          headers: {
            ...(out.body !== undefined
              ? { 'Content-Type': 'application/json; charset=utf-8' }
              : {}),
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (url.pathname === GHOST_BRIDGE_ERROR_PATH) {
        return new Response(ghostBridgeErrorRuntimeSource, { status: 200, headers: {
          'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache',
        } });
      }
      if (url.pathname === GHOST_MAIL_SDK_PATH) {
        return new Response(mailComposeRuntimeSource, { status: 200, headers: {
          'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache',
        } });
      }
      if (url.pathname === GHOST_BOOT_PATH || url.pathname === '/') {
        const entry = binding.entry;
        if (!entry) return new Response(null, { status: 404 });
        return new Response(ghostBootHtml(entry), {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': htmlCsp,
            'Cache-Control': 'no-cache',
          },
        });
      }
      const installDir = binding.dir;
      if (!installDir) return new Response(null, { status: 404 });
      const filePath = resolveGhostFilePath(installDir, url.pathname);
      if (!filePath) return new Response(null, { status: 403 });
      const data = await fs.readFile(filePath);
      const mime = ghostFileMime(filePath);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': mime,
          ...(mime.startsWith('text/html') ? { 'Content-Security-Policy': htmlCsp } : {}),
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'EISDIR') return new Response(null, { status: 404 });
      log.error('cindy-ghost protocol error', { error: err instanceof Error ? err.message : String(err) });
      return new Response(null, { status: 500 });
    }
  };
  return async (request: Request): Promise<Response> => {
    const response = await handleRequest(request);
    if (isRegistrationCurrent()) return response;
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  };
}
