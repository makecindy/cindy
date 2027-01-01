import { bindDeviceTerminal } from './hostDeviceTerminal.js';
import { bindModelProgress } from './hostModelProgress.js';
import type { HostIpcOwnerStamp } from './hostIpcRegistry.js';

export type HostRecoveryReason = 'initial' | 'restarted' | 'history-lost' | 'invalid-cursor' | 'legacy';
export interface HostConnectionState {
  instanceId?: string;
  status: 'connecting' | 'connected' | 'disconnected' | 'authorization-required';
  connection: number;
  recovery: number;
  reason?: HostRecoveryReason;
  capabilities?: readonly string[];
}
export interface HostConnectionApi {
  readonly client?: 'browser' | 'desktop';
  onStateChanged(listener: (state: HostConnectionState) => void): () => void;
  retry(): void;
}

export class HostEventAuthorizationError extends Error {}

export function createHostFrameDecoder(deliver: (frame: Record<string, unknown>) => void) {
  const decoder = new TextDecoder();
  let buffer = '';
  return (bytes: Uint8Array) => {
    buffer += decoder.decode(bytes, { stream: true });
    let match: RegExpExecArray | null;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const text = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = text.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      let frame: unknown;
      try { frame = JSON.parse(data); } catch { throw new Error('Invalid Host event frame'); }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid Host event frame');
      deliver(frame as Record<string, unknown>);
    }
    if (buffer.length > 4 * 1024 * 1024) throw new Error('Host event frame exceeds limit');
  };
}

const wallpaperHeader = 'x-cindy-wallpaper-progress';
const wallpaperQuery = 'wallpaperProgress';

export function hostWallpaperProgressHeaders(query: URLSearchParams, authenticatedDocumentStream: boolean) {
  const headers: Record<string, string> = {};
  if (authenticatedDocumentStream === true && query.getAll('protocol').length === 1 && query.get('protocol') === '2'
    && query.getAll(wallpaperQuery).length === 1 && query.get(wallpaperQuery) === '1') headers[wallpaperHeader] = '1';
  return headers;
}

const phases = ['preparing', 'queued', 'downloading', 'retrying', 'verifying', 'installing',
  'paused', 'completed', 'failed', 'cancelled'] as const;
const retries = ['slow', 'network', 'timeout', 'server'] as const;

export interface HostMarketInstallProgressFrame {
  type: 'host_market_install_progress';
  streamId: string;
  documentId: string;
  ownerStamp: HostIpcOwnerStamp;
  progress: {
    pluginId: string;
    download: NonNullable<HostWallpaperProgressFrame['progress']['download']>;
    awaitingConsent?: true;
    deferredFailurePluginName?: string;
  };
}

export interface HostWallpaperProgressFrame {
  type: 'host_wallpaper_progress';
  streamId: string;
  documentId: string;
  ownerStamp: HostIpcOwnerStamp;
  downloadId: string;
  progress: {
    wallpaperId: string;
    kind: 'image' | 'video';
    loaded: number;
    total: number;
    download?: {
      phase: typeof phases[number];
      loaded: number;
      total: number | null;
      percent: number | null;
      speedBps: number;
      etaSeconds: number | null;
      attempt?: number;
      retryReason?: typeof retries[number];
    };
  };
}

const streamIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const documentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const downloadIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const bounded = (n: unknown, max = Number.MAX_SAFE_INTEGER) => typeof n === 'number' && n >= 0 && n <= max;
const fields = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).every(k => keys.includes(k));

function validDownload(d: unknown) {
  return fields(d, ['phase', 'loaded', 'total', 'percent', 'speedBps', 'etaSeconds', 'attempt', 'retryReason'])
    && phases.some(value => value === d.phase) && count(d.loaded)
    && (d.total === null || (count(d.total) && d.loaded <= d.total))
    && (d.percent === null || bounded(d.percent, 100)) && bounded(d.speedBps)
    && (d.etaSeconds === null || count(d.etaSeconds))
    && (d.attempt === undefined || (count(d.attempt) && d.attempt > 0))
    && (d.retryReason === undefined || retries.some(value => value === d.retryReason));
}

function isWallpaperProgress(value: unknown): value is HostWallpaperProgressFrame {
  if (!fields(value, ['type', 'streamId', 'documentId', 'ownerStamp', 'downloadId', 'progress'])
    || value.type !== 'host_wallpaper_progress' || typeof value.streamId !== 'string' || !streamIdPattern.test(value.streamId)
    || typeof value.documentId !== 'string' || !documentIdPattern.test(value.documentId)
    || typeof value.downloadId !== 'string' || !downloadIdPattern.test(value.downloadId)) return false;
  const { ownerStamp: owner, progress: p } = value;
  if (!fields(owner, ['dataOwnerId', 'ownerGeneration']) || !count(owner.ownerGeneration)
    || typeof owner.dataOwnerId !== 'string' || !owner.dataOwnerId.trim() || owner.dataOwnerId.length > 256
    || !fields(p, ['wallpaperId', 'kind', 'loaded', 'total', 'download'])
    || typeof p.wallpaperId !== 'string' || !/^[a-z0-9-]{1,128}$/.test(p.wallpaperId)
    || (p.kind !== 'image' && p.kind !== 'video') || !count(p.loaded) || !count(p.total) || p.total === 0
    || p.loaded > p.total || (p.download !== undefined && !validDownload(p.download))) return false;
  return true;
}

export function parseHostWallpaperProgress(value: unknown): HostWallpaperProgressFrame | null {
  return isWallpaperProgress(value) ? value : null;
}

export function createHostWallpaperProgressFrame(input: Omit<HostWallpaperProgressFrame, 'type'>) {
  const frame = parseHostWallpaperProgress({ ...input, type: 'host_wallpaper_progress' });
  if (!frame) throw new Error('Invalid Host wallpaper progress');
  return frame;
}

function isMarketInstallProgress(value: unknown): value is HostMarketInstallProgressFrame {
  if (!fields(value, ['type', 'streamId', 'documentId', 'ownerStamp', 'progress'])
    || value.type !== 'host_market_install_progress' || typeof value.streamId !== 'string' || !streamIdPattern.test(value.streamId)
    || typeof value.documentId !== 'string' || !documentIdPattern.test(value.documentId)) return false;
  const { ownerStamp: owner, progress: p } = value;
  if (!fields(owner, ['dataOwnerId', 'ownerGeneration']) || !count(owner.ownerGeneration)
    || typeof owner.dataOwnerId !== 'string' || !owner.dataOwnerId.trim() || owner.dataOwnerId.length > 256
    || !fields(p, ['pluginId', 'download', 'awaitingConsent', 'deferredFailurePluginName'])
    || typeof p.pluginId !== 'string' || !p.pluginId.trim() || p.pluginId.length > 1024
    || !validDownload(p.download)
    || (p.awaitingConsent !== undefined && p.awaitingConsent !== true)
    || (p.deferredFailurePluginName !== undefined
      && (typeof p.deferredFailurePluginName !== 'string' || !p.deferredFailurePluginName || p.deferredFailurePluginName.length > 256))) {
    return false;
  }
  return true;
}

export function parseHostMarketInstallProgress(value: unknown): HostMarketInstallProgressFrame | null {
  return isMarketInstallProgress(value) ? value : null;
}

export function createHostMarketInstallProgressFrame(input: Omit<HostMarketInstallProgressFrame, 'type'>) {
  const frame = parseHostMarketInstallProgress({ ...input, type: 'host_market_install_progress' });
  if (!frame) throw new Error('Invalid Host market install progress');
  return frame;
}

export interface HostWallpaperStream {
  readonly terminal?: ReturnType<typeof bindDeviceTerminal>['subscribe'];
  readonly models?: ReturnType<typeof bindModelProgress>['subscribe'];
  readonly windowChallenge?: string;
  readonly streamId: string;
  readonly signal: AbortSignal;
  subscribe(documentId: string, downloadId: string, signal: AbortSignal,
    receive: (progress: HostWallpaperProgressFrame['progress']) => void): () => void;
  subscribeMarketInstallProgress?(documentId: string, signal: AbortSignal,
    receive: (progress: HostMarketInstallProgressFrame['progress'], ownerStamp: HostIpcOwnerStamp) => void): () => void;
}

interface WallpaperPort {
  connection(): { id: string; owner: HostIpcOwnerStamp; signal: AbortSignal } | undefined;
  owner(): HostIpcOwnerStamp;
  onReady(stream: HostWallpaperStream): void;
}

function bindWallpaperProgress(port: WallpaperPort, lifetime: AbortSignal, headers: Headers) {
  const connection = port.connection();
  if (!connection?.owner.dataOwnerId || !streamIdPattern.test(connection.id)) return;
  const { id: streamId, owner: { dataOwnerId, ownerGeneration } } = connection;
  const signal = AbortSignal.any([connection.signal, lifetime]);
  const current = () => {
    if (signal.aborted || port.connection() !== connection) return false;
    const owner = port.owner();
    return owner.dataOwnerId === dataOwnerId && owner.ownerGeneration === ownerGeneration;
  };
  if (!current()) return;
  const targets = new Map<string, { deliver(progress: HostWallpaperProgressFrame['progress']): void; remove(): void }>();
  const marketTargets = new Map<string, {
    deliver(progress: HostMarketInstallProgressFrame['progress'], ownerStamp: HostIpcOwnerStamp): void;
    remove(): void;
  }>();
  signal.addEventListener('abort', () => {
    for (const target of targets.values()) target.remove();
    for (const target of marketTargets.values()) target.remove();
  }, { once: true });
  const terminal = bindDeviceTerminal(streamId, { dataOwnerId, ownerGeneration }, signal, current);
  const models = bindModelProgress(streamId, { dataOwnerId, ownerGeneration }, signal, current, validDownload);
  port.onReady({
    terminal: terminal.subscribe,
    models: models.subscribe,
    streamId, signal, windowChallenge: headers.get('x-cindy-window-challenge') ?? undefined,
    subscribe(documentId, downloadId, documentSignal, receive) {
      const key = documentId + '/' + downloadId;
      if (!current() || documentSignal.aborted || !documentIdPattern.test(documentId)
        || !downloadIdPattern.test(downloadId) || targets.has(key)) throw new Error('Invalid wallpaper subscription');
      const remove = () => {
        documentSignal.removeEventListener('abort', remove);
        if (targets.get(key)?.remove === remove) targets.delete(key);
      };
      targets.set(key, { remove, deliver(progress) { if (!documentSignal.aborted) receive(progress); } });
      documentSignal.addEventListener('abort', remove, { once: true });
      return remove;
    },
    subscribeMarketInstallProgress(documentId, documentSignal, receive) {
      if (!current() || documentSignal.aborted || !documentIdPattern.test(documentId)) {
        throw new Error('Invalid market install progress subscription');
      }
      const remove = () => {
        documentSignal.removeEventListener('abort', remove);
        if (marketTargets.get(documentId)?.remove === remove) marketTargets.delete(documentId);
      };
      marketTargets.set(documentId, {
        remove,
        deliver(progress, ownerStamp) { if (!documentSignal.aborted) receive(progress, ownerStamp); },
      });
      documentSignal.addEventListener('abort', remove, { once: true });
      return remove;
    },
  });
  return {
    terminal: terminal.receive,
    model: models.receive,
    wallpaper(frame: HostWallpaperProgressFrame) {
      if (frame.streamId === streamId && frame.ownerStamp.dataOwnerId === dataOwnerId
        && frame.ownerStamp.ownerGeneration === ownerGeneration && current())
        targets.get(frame.documentId + '/' + frame.downloadId)?.deliver(frame.progress);
    },
    marketInstall(frame: HostMarketInstallProgressFrame) {
      if (frame.streamId === streamId && frame.ownerStamp.dataOwnerId === dataOwnerId
        && frame.ownerStamp.ownerGeneration === ownerGeneration && current())
        marketTargets.get(frame.documentId)?.deliver(frame.progress, frame.ownerStamp);
    },
  };
}

export function startHostEventStream(input: {
  wallpaperProgress?: WallpaperPort;
  confirmations?: boolean;
  nativeSkillProgress?: boolean;
  pluginUi?: boolean;
  projectSearch?: boolean;
  open: (query: string, signal: AbortSignal) => Promise<Pick<Response, 'ok' | 'status' | 'headers' | 'body'>>;
  beforeEvents?: (signal: AbortSignal) => Promise<void>;
  onEvent: (event: Record<string, any>) => void;
  onMarketInstallProgress?: (frame: HostMarketInstallProgressFrame) => void;
  onState: (state: HostConnectionState) => void;
  onError?: (error: unknown) => void;
}) {
  let stopped = false;
  let unauthorized = false;
  let restartRequested = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let runtime: string | null = null;
  let seq: number | null = null;
  let state: HostConnectionState = { status: 'connecting', connection: 0, recovery: 0 };
  const notify = (status: HostConnectionState['status'], reason?: HostRecoveryReason) => {
    state = { ...state, status, ...(reason ? { recovery: state.recovery + 1, reason } : {}) };
    input.onState(state);
  };
  const cancelRetry = () => { clearTimeout(retryTimer); retryTimer = undefined; };
  const authorizationRequired = () => {
    unauthorized = true;
    cancelRetry();
    controller?.abort();
    notify('authorization-required');
  };
  const connect = async () => {
    if (stopped || controller || unauthorized) return;
    const abort = new AbortController();
    controller = abort;
    restartRequested = false;
    state = { ...state, connection: state.connection + 1 };
    notify('connecting');
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const progressLifetime = new AbortController();
    let progress: ReturnType<typeof bindWallpaperProgress>;
    let ready = false;
    let started = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => abort.abort(), 45_000);
    };
    armWatchdog();
    try {
      const query = new URLSearchParams({ protocol: '2' });
      if (input.wallpaperProgress) query.set(wallpaperQuery, '1');
      if (input.confirmations) query.set('confirmations', '1');
      if (input.projectSearch) query.set('projectSearch', '1');
      if (input.nativeSkillProgress) query.set('nativeSkillProgress', '1');
      if (input.pluginUi) query.set('pluginUi', '1');
      if (seq !== null) query.set('since', String(seq));
      if (runtime !== null) query.set('runtime', runtime);
      const response = await input.open(`?${query}`, abort.signal);
      if (abort.signal.aborted) return;
      if (response.status === 401) { authorizationRequired(); return; }
      if (!response.ok || !response.body) throw new Error(`Host events HTTP_${response.status}`);
      reader = response.body.getReader();
      abort.signal.addEventListener('abort', () => { void reader?.cancel().catch(() => undefined); }, { once: true });
      await input.beforeEvents?.(abort.signal);
      if (abort.signal.aborted) return;
      const versioned = response.headers.get('x-cindy-event-protocol') === '2';
      ready = !versioned;
      let boundary = 0;
      let recovery: HostRecoveryReason | undefined;
      if (!versioned) notify('connected', 'legacy');
      const decode = createHostFrameDecoder(frame => {
        if (abort.signal.aborted) return;
        if (frame.type === 'host_device_terminal') {
          try { progress?.terminal(frame); } catch (error) { input.onError?.(error); }
          return;
        }
        if (frame.type === 'host_model_progress') {
          try { progress?.model(frame); } catch (error) { input.onError?.(error); }
          return;
        }
        if (frame.type === 'host_wallpaper_progress') {
          const parsed = progress && parseHostWallpaperProgress(frame);
          if (parsed) {
            try { progress?.wallpaper(parsed); } catch (error) { input.onError?.(error); }
          }
          return;
        }
        if (frame.type === 'host_market_install_progress') {
          if (!input.confirmations || !versioned || !ready) return;
          const parsed = parseHostMarketInstallProgress(frame);
          if (parsed) {
            try { progress?.marketInstall(parsed); } catch (error) { input.onError?.(error); }
            try { input.onMarketInstallProgress?.(parsed); } catch (error) { input.onError?.(error); }
          }
          return;
        }
        if (versioned && frame.type === 'host_stream') {
          if (typeof frame.runtime !== 'string' || !Number.isSafeInteger(frame.seq) || Number(frame.seq) < 0) {
            throw new Error('Invalid Host stream cursor');
          }
          if (frame.phase === 'start') {
            if (started) throw new Error('Duplicate Host stream start');
            started = true;
            boundary = Number(frame.seq);
            runtime = frame.runtime;
            const reason = frame.reason;
            if (reason !== null && !['initial', 'restarted', 'history-lost', 'invalid-cursor'].includes(String(reason))) {
              throw new Error('Invalid Host recovery reason');
            }
            recovery = reason === null ? undefined : reason as HostRecoveryReason;
            if (recovery) seq = Number(frame.seq);
          } else if (frame.phase === 'ready') {
            if (!started || ready || runtime !== frame.runtime || boundary !== frame.seq
              || (seq !== null && seq !== boundary)) throw new Error('Incomplete Host replay');
            seq = Number(frame.seq);
            ready = true;
            if (input.wallpaperProgress && response.headers.get(wallpaperHeader) === '1') {
              try {
                progress = bindWallpaperProgress(input.wallpaperProgress, AbortSignal.any([abort.signal, progressLifetime.signal]), response.headers);
              } catch (error) {
                progressLifetime.abort();
                input.onError?.(error);
              }
            }
            if (!abort.signal.aborted) notify('connected', recovery);
          } else throw new Error('Invalid Host stream phase');
          return;
        }
        if (versioned && !started) throw new Error('Host event before stream start');
        if (frame.type === 'project_search') {
          if (input.projectSearch && versioned && ready && typeof frame.streamId === 'string') input.onEvent(frame);
          return;
        }
        if (frame.type === 'host_prompt') {
          const channel = String(frame.channel);
          const payload = frame.payload && typeof frame.payload === 'object'
            ? frame.payload as { requestId?: unknown; dismissed?: unknown; transferId?: unknown; stage?: unknown; document?: unknown; instanceId?: unknown; progress?: unknown }
            : null;
          const isRequestOrDismissChannel = [
            'ghosts:confirm-request',
            'ghosts:confirm-dismissed',
            'ghosts:install-consent:request',
            'ghosts:install-consent:dismissed',
            'ghosts:form-request',
            'ghosts:form-dismissed',
            'ghosts:model-picker:request',
            'ghosts:model-picker:dismissed',
            'forge-oidc-install:confirm-request',
            'forge-oidc-install:confirm-dismissed',
          ].includes(channel);
          const isPublisherConfirm = channel === 'plugin-publisher:confirm';
          const isPublisherProgress = channel === 'plugin-publisher:progress';
          const isGithubReleaseProgress = channel === 'ghosts:github-release:progress';
          const isWindowOpen = channel === 'ghosts:schedule-draft' || channel === 'ghosts:task-view-open'
            || channel === 'ghosts:preview-open' || channel === 'ghosts:live-screen-view' || channel === 'plugin-ui:action';
          const validPayload = !!payload && (
            (isRequestOrDismissChannel && typeof payload.requestId === 'string')
            || (isPublisherConfirm && (typeof payload.requestId === 'string' || typeof payload.dismissed === 'string'))
            || (isPublisherProgress && typeof payload.transferId === 'string' && typeof payload.stage === 'string')
            || (isGithubReleaseProgress && typeof payload.instanceId === 'string' && !!payload.progress && typeof payload.progress === 'object')
            || (isWindowOpen && typeof payload.document === 'string' && payload.document.length > 0)
          );
          if (!input.confirmations || !versioned || !ready || !validPayload) {
            throw new Error('Invalid Host confirmation frame');
          }
          input.onEvent({ type: 'plugin_push', channel: frame.channel, payload: frame.payload });
          return;
        }
        if (frame.type === 'host_skill_progress') {
          if (!input.nativeSkillProgress || !versioned || !ready || typeof frame.document !== 'string'
            || !frame.ownerStamp || !frame.progress || typeof frame.progress !== 'object') return;
          input.onEvent({ type: 'plugin_push', channel: 'skillhub:install-progress',
            payload: { document: frame.document, progress: frame.progress }, ownerStamp: frame.ownerStamp });
          return;
        }
        if (frame.type === 'host_plugin_ui') {
          if (!input.pluginUi || !versioned || !ready || typeof frame.document !== 'string' || typeof frame.streamId !== 'string'
            || !frame.ownerStamp || typeof frame.epoch !== 'string' || !Array.isArray(frame.updates)) return;
          input.onEvent({ type: 'plugin_ui_state', document: frame.document, streamId: frame.streamId,
            ownerStamp: frame.ownerStamp, epoch: frame.epoch, updates: frame.updates });
          return;
        }
        const nextSeq = frame.seq;
        if (!Number.isSafeInteger(nextSeq) || Number(nextSeq) < 1) throw new Error('Invalid Host event cursor');
        if (versioned && seq !== null && Number(nextSeq) <= seq) return;
        if (versioned && seq !== null && Number(nextSeq) !== seq + 1) {
          runtime = null;
          seq = null;
          throw new Error('Gap in Host event stream');
        }
        if (frame.type !== 'host_event_hidden') input.onEvent(frame);
        seq = Number(nextSeq);
      });
      for (;;) {
        const { value, done } = await reader.read();
        if (abort.signal.aborted) return;
        if (done) break;
        armWatchdog();
        try { decode(value); } catch (error) {
          runtime = null;
          seq = null;
          throw error;
        }
      }
      if (!ready) throw new Error('Host replay ended before ready');
    } catch (error) {
      if (!abort.signal.aborted) {
        if (error instanceof HostEventAuthorizationError) authorizationRequired();
        else input.onError?.(error);
      }
    } finally {
      progressLifetime.abort();
      clearTimeout(watchdog);
      if (started && !ready) { runtime = null; seq = null; }
      if (reader) await reader.cancel().catch(() => undefined);
      controller = null;
      if (!stopped && !unauthorized) {
        notify('disconnected');
        retryTimer = setTimeout(() => { retryTimer = undefined; void connect(); }, restartRequested ? 0 : 1_000);
      }
    }
  };
  void connect();
  return {
    authorizationRequired,
    reconnect() {
      if (stopped) return;
      unauthorized = false;
      cancelRetry();
      restartRequested = true;
      if (controller) controller.abort();
      else void connect();
    },
    stop() { stopped = true; cancelRetry(); controller?.abort(); },
  };
}
