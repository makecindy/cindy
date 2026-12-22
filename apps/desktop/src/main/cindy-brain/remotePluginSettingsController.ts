import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { randomUUID } from 'node:crypto';
import {
  BrowserWindow,
  session,
  shell,
  type WebContents,
} from 'electron';
import { confirmInWindow } from '../mainConfirmation.js';
import {
  PLUGIN_OAUTH_CHANNEL,
  PLUGIN_SETTINGS_ACTION,
  PLUGIN_PAGE_MAX_BUNDLE_BYTES,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  oauthId,
  oauthGhostId,
  parsePluginOauthAction,
  parsePluginSettingsRequest,
  type PluginPageFile,
  type PluginPageFetchResult,
  type PluginSettingsCommand,
  type PluginPagePoll,
  type PluginOauthRequest,
} from '@cindy/device-link';
import {
  REMOTE_PLUGIN_SETTINGS_PARTITION,
  REMOTE_PLUGIN_SETTINGS_DIRECTORY,
  REMOTE_PLUGIN_SETTINGS_STATUS,
  type RemotePluginSettingsStatus,
  type RemotePluginSettingsTarget,
  type RemotePluginSettingsView,
} from '../../shared/remotePluginSettings.js';
import { isSafeGhostRelativePath } from '../../shared/ghost.js';
import { authenticateOauthController } from '../plugin-oauth/authentication.js';
import { capturePluginOauthPeer } from '../plugin-oauth/runtime.js';
import { handleAssistPluginOauth, type LocalOauthDeps } from '../plugin-oauth/localIpc.js';
import { GHOST_HTML_CSP, registerGhostWebContents } from './runtime/electronSandboxAdapter.js';
import { remoteSettingsBroadcastScript } from './remoteSettingsBroadcast.js';
import { getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import { t } from '../i18n.desktop.js';

interface SettingsDocument {
  pageId: string;
  pluginId: string;
  manifestId: string;
  name: string;
  entry: string;
  files: PluginPageFile[];
}
const unavailable = () => new Error('PLUGIN_SETTINGS_UNAVAILABLE');
export function parseSettingsDocument(raw: unknown, instanceId: string): SettingsDocument {
  const doc = raw as SettingsDocument;
  if (
    !doc ||
    !oauthId(doc.pageId) ||
    doc.pluginId !== instanceId ||
    !oauthId(doc.manifestId) ||
    typeof doc.name !== 'string' ||
    doc.name.length > 160 ||
    !isSafeGhostRelativePath(doc.entry) ||
    !Array.isArray(doc.files) ||
    !doc.files.length ||
    doc.files.length > 10_000
  )
    throw unavailable();
  let total = 0;
  const paths = new Set<string>();
  for (const file of doc.files) {
    if (
      !file ||
      !isSafeGhostRelativePath(file.path) ||
      paths.has(file.path) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      typeof file.mime !== 'string' ||
      file.mime.length > 128 ||
      /[\r\n]/.test(file.mime)
    )
      throw unavailable();
    paths.add(file.path);
    total += file.size;
  }
  if (
    total > PLUGIN_PAGE_MAX_BUNDLE_BYTES ||
    !doc.files.some((f) => f.path === doc.entry && f.mime.startsWith('text/html'))
  )
    throw unavailable();
  return {
    pageId: doc.pageId,
    pluginId: doc.pluginId,
    manifestId: doc.manifestId,
    name: doc.name,
    entry: doc.entry,
    files: doc.files,
  };
}

interface View {
  id: string;
  host: WebContents;
  partition: string;
  src: string;
  current(): void;
  attach(guest: WebContents, closeGuest?: () => void): boolean;
  closeAttachedGuest(guest: WebContents): void;
  close(): void;
  answerDirectory(requestId: string, path: string | null): Promise<void>;
  answerModelPicker(requestId: string, route: import('@cindy/device-link').PluginModelSelection | null): Promise<unknown>;
}
const views = new Map<string, View>();

export function resolveRemoteSettingsAttach(
  host: WebContents,
  partition: string,
  src: string,
): View | null {
  const view = views.get(partition);
  if (!view || view.host !== host || view.src !== src) return null;
  try {
    view.current();
    return view;
  } catch {
    view.close();
    return null;
  }
}
export function closeRemotePluginSettings(host: WebContents, id: unknown): void {
  if (typeof id !== 'string') throw unavailable();
  for (const view of views.values())
    if (view.id === id && view.host === host) {
      view.close();
      return;
    }
}
export async function answerRemotePluginSettingsDirectory(
  host: WebContents,
  raw: unknown,
): Promise<void> {
  const answer =
    raw as import('../../shared/remotePluginSettings.js').RemotePluginSettingsDirectoryAnswer;
  if (!answer || typeof answer.viewId !== 'string') throw unavailable();
  const command = { kind: 'answer-directory', requestId: answer.requestId, path: answer.path };
  if (!parsePluginSettingsRequest({ op: 'settings', id: 'local', command })) throw unavailable();
  const view = [...views.values()].find((view) => view.id === answer.viewId && view.host === host);
  if (!view) throw unavailable();
  view.current();
  await view.answerDirectory(answer.requestId, answer.path);
}

export async function answerRemotePluginSettingsModelPicker(host: WebContents, raw: unknown): Promise<unknown> {
  const answer = raw as { viewId?: unknown; requestId?: unknown; route?: unknown } | null;
  if (!answer || typeof answer.viewId !== 'string') throw unavailable();
  const parsed = parsePluginSettingsRequest({ op: 'settings', id: 'local', command: {
    kind: 'answer-model-picker', requestId: answer.requestId, route: answer.route,
  } });
  if (!parsed || parsed.command.kind !== 'answer-model-picker') throw unavailable();
  const view = [...views.values()].find(v => v.id === answer.viewId && v.host === host);
  if (!view) throw unavailable();
  view.current();
  return view.answerModelPicker(parsed.command.requestId, parsed.command.route);
}

export async function openRemotePluginSettings(
  host: WebContents,
  deps: LocalOauthDeps,
  raw: unknown,
): Promise<RemotePluginSettingsView> {
  const input = raw as RemotePluginSettingsTarget;
  if (
    !input ||
    !oauthId(input.deviceId) ||
    !oauthGhostId(input.instanceId) ||
    typeof input.expectedInstalledApproval !== 'string' ||
    input.expectedInstalledApproval.length > 4096 ||
    views.size >= 8
  )
    throw unavailable();
  const owner = deps.owner(),
    peerCurrent = capturePluginOauthPeer(input.deviceId);
  let closed = false;
  const assertCurrent = () => {
    if (closed || !owner || deps.owner() !== owner || host.isDestroyed()) throw unavailable();
    peerCurrent();
    deps.assertTarget(input.deviceId);
  };
  assertCurrent();
  const opened = await deps.invoke(input.deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
    {
      client: {
        protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
        primitives: ['status', 'markdown', 'action', 'form', 'list'],
      },
      collectionId: 'plugins',
      actionId: 'settings:open',
      resourceRef: { collectionId: 'plugins', kind: 'plugin', id: input.instanceId },
      input: { expectedInstalledApproval: input.expectedInstalledApproval, modelPickerRemoteSources: true },
    },
  ]);
  assertCurrent();
  if (!opened.ok) throw unavailable();
  const doc = parseSettingsDocument(
    (opened.result as { result?: unknown })?.result,
    input.instanceId,
  );
  const id = randomUUID(),
    partition = REMOTE_PLUGIN_SETTINGS_PARTITION + id;
  const reportStatus = (status: RemotePluginSettingsStatus['status']) => {
    if (closed || host.isDestroyed() || deps.owner() !== owner) return;
    const value: RemotePluginSettingsStatus = { viewId: id, status };
    try {
      host.send(REMOTE_PLUGIN_SETTINGS_STATUS, value, getSafeDataOwnerPushStamp());
    } catch {
    }
  };
  const origin = 'cindy-ghost://' + doc.manifestId;
  const src = origin + '/' + doc.entry;
  const internal = '/__cindy_remote_settings_' + randomUUID();
  let exchange: ((request: PluginOauthRequest) => Promise<unknown>) | undefined;
  let renew: Promise<void> | undefined,
    renewedAt = 0,
    sent = 0;
  let pendingWrites = 0;
  const connect = async () => {
    assertCurrent();
    const target = await deps.identity(input.deviceId, assertCurrent);
    if (target.deviceId !== input.deviceId) throw unavailable();
    exchange = await authenticateOauthController({
      target,
      peer: deps.localDeviceId(),
      trustIdentity: deps.trustIdentity,
      action: { requestId: doc.pageId, actionId: PLUGIN_SETTINGS_ACTION, expectedRevision: 0 },
      ghostId: doc.pluginId,
      assertCurrent,
      invoke: async (request) => {
        peerCurrent();
        if (deps.owner() !== owner) throw unavailable();
        const result = await deps.invoke(input.deviceId, PLUGIN_OAUTH_CHANNEL, [request]);
        if (!result.ok) throw unavailable();
        return result.result;
      },
    });
    renewedAt = Date.now();
    sent = 0;
  };
  const send = async (command: PluginSettingsCommand) => {
    assertCurrent();
    while (!exchange || Date.now() - renewedAt > 240_000 || sent >= 1000) {
      renew ??= connect().finally(() => {
        renew = undefined;
      });
      await renew;
      assertCurrent();
    }
    assertCurrent();
    sent++;
    const mutation =
      command.kind === 'post' ||
      command.kind === 'authorization-result' ||
      (command.kind === 'fetch' && !['GET', 'HEAD'].includes(command.method));
    if (mutation) pendingWrites++;
    try {
      return await exchange!({ op: 'settings', id: doc.pageId, command });
    } catch (error) {
      if (mutation) reportStatus('write-unconfirmed');
      throw error;
    } finally {
      if (mutation) pendingWrites--;
    }
  };
  await connect();
  assertCurrent();
  const ses = session.fromPartition(partition);
  let guest: WebContents | undefined;
  const confirmations = new Set<string>();
  const modelPickers = new Set<string>();
  const dismissModelPicker = (requestId: string) => {
    modelPickers.delete(requestId);
    if (!host.isDestroyed()) host.send('ghosts:model-picker:dismissed', { requestId }, getSafeDataOwnerPushStamp());
  };
  const confirm = async (value: PluginPagePoll['confirms'][number]) => {
    if (confirmations.has(value.id)) return;
    confirmations.add(value.id);
    if (confirmations.size > 256) confirmations.delete(confirmations.values().next().value!);
    try {
      assertCurrent();
      const parent = BrowserWindow.fromWebContents(host);
      if (!parent || parent.isDestroyed()) throw unavailable();
      const accepted = await confirmInWindow(parent, {
        title: value.title ?? value.body,
        message: value.body,
        confirmText: value.confirmText ?? t('settings.ghosts.connections.confirmAllow'),
        cancelText: value.cancelText ?? t('settings.ghosts.connections.confirmCancel'),
      });
      assertCurrent();
      await send({ kind: 'confirm', requestId: value.id, accepted });
    } catch {
    }
  };
  const poll = async (after: number) => {
    const result = (await send({ kind: 'poll', after })) as PluginPagePoll;
    for (const item of result.confirms) void confirm(item);
    for (const requestId of modelPickers) {
      if (!result.modelPickers?.some(value => value.requestId === requestId)) dismissModelPicker(requestId);
    }
    for (const request of result.modelPickers ?? []) {
      assertCurrent();
      if (modelPickers.has(request.requestId)) continue;
      modelPickers.add(request.requestId);
      host.send('ghosts:model-picker:request', { ...request, deviceId: input.deviceId, remoteViewId: id }, getSafeDataOwnerPushStamp());
    }
    for (const request of result.directories ?? []) {
      assertCurrent();
      host.send(
        REMOTE_PLUGIN_SETTINGS_DIRECTORY,
        { viewId: id, request },
        getSafeDataOwnerPushStamp(),
      );
    }
    for (const notice of result.notifications) {
      assertCurrent();
      host.send(
        'ghosts:notify',
        { ghostId: doc.pluginId, name: doc.name, text: notice.text, tone: 'info' },
        getSafeDataOwnerPushStamp(),
      );
    }
    return { ...result, directories: undefined, modelPickers: undefined };
  };
  const fetchSettings = async (
    path: string,
    method: string,
    body?: string,
  ): Promise<PluginPageFetchResult> => {
    if (/^\/oauth\/[^/]+\/connect$/.test(path) && method === 'POST') {
      const action = parsePluginOauthAction(await send({ kind: 'authorize', path, body }));
      if (!action) throw unavailable();
      try {
        await handleAssistPluginOauth(deps, {
          deviceId: input.deviceId,
          ghostId: doc.pluginId,
          ...action,
        });
      } catch {
      }
      assertCurrent();
      return (await send({
        kind: 'authorization-result',
        requestId: action.requestId,
      })) as PluginPageFetchResult;
    }
    return (await send({
      kind: 'fetch',
      path,
      method,
      ...(body === undefined ? {} : { body }),
    })) as PluginPageFetchResult;
  };
  ses.setPermissionRequestHandler((_webContents, _permission, answer) => answer(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, answer) => {
    try {
      assertCurrent();
      const url = new URL(details.url);
      answer({
        cancel: !(
          (url.protocol === 'cindy-ghost:' && url.hostname === doc.manifestId) ||
          ['data:', 'blob:'].includes(url.protocol) ||
          (url.protocol === 'https:' && details.resourceType === 'image')
        ),
      });
    } catch {
      answer({ cancel: true });
    }
  });
  const failure = () => new Response(null, { status: 503 });
  ses.protocol.handle('cindy-ghost', async (request) => {
    try {
      assertCurrent();
      const url = new URL(request.url);
      if (url.hostname !== doc.manifestId) return failure();
      let response: Response;
      if (url.pathname === internal && request.method === 'POST') {
        const body = await readBody(request);
        const parsed = parsePluginSettingsRequest({
          op: 'settings',
          id: doc.pageId,
          command: JSON.parse(body),
        });
        if (!parsed || !['subscribe', 'unsubscribe', 'post', 'poll'].includes(parsed.command.kind))
          return failure();
        const result =
          parsed.command.kind === 'poll'
            ? await poll(parsed.command.after)
            : await send(parsed.command);
        response = Response.json(result);
      } else if (url.pathname === internal + '.js' && request.method === 'GET') {
        response = new Response(remoteSettingsBroadcastScript(internal), {
          headers: { 'Content-Type': 'text/javascript' },
        });
      } else {
        const file = doc.files.find((f) => '/' + f.path === decodeURIComponent(url.pathname));
        if (file && request.method === 'GET') {
          const parts: Buffer[] = [];
          for (let offset = 0; offset < file.size;) {
            const chunk = (await send({ kind: 'asset', path: file.path, offset })) as {
              mime: string;
              base64: string;
            };
            const bytes = Buffer.from(chunk.base64, 'base64');
            if (!bytes.length || bytes.length > 49_152 || offset + bytes.length > file.size)
              throw unavailable();
            parts.push(bytes);
            offset += bytes.length;
          }
          let content = Buffer.concat(parts);
          if (file.mime.startsWith('text/html')) {
            const html = content.toString('utf8');
            const script = '<script src="' + internal + '.js"></script>';
            content = Buffer.from(
              /<head\b[^>]*>/i.test(html)
                ? html.replace(/<head\b[^>]*>/i, (m) => m + script)
                : script + html,
            );
          }
          response = new Response(content, {
            headers: {
              'Content-Type': file.mime,
              ...(file.mime.startsWith('text/html')
                ? { 'Content-Security-Policy': GHOST_HTML_CSP }
                : {}),
            },
          });
        } else {
          const result = await fetchSettings(
            url.pathname + url.search,
            request.method,
            ['GET', 'HEAD'].includes(request.method) ? undefined : await readBody(request),
          );
          response = new Response(
            result.status === 204 ? null : Buffer.from(result.base64, 'base64'),
            {
              status: result.status,
              headers: { 'Content-Type': result.mime },
            },
          );
        }
      }
      assertCurrent();
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } catch {
      if (request.method === 'GET' && request.url === src) reportStatus('unavailable');
      return failure();
    }
  });
  const retireUnavailable = () => {
    if (pendingWrites) reportStatus('write-unconfirmed');
    reportStatus('unavailable');
    view.close();
  };
  let keepAlive: ReturnType<typeof setTimeout> | undefined;
  const scheduleKeepAlive = (retry = false) => {
    keepAlive = setTimeout(async () => {
      try {
        await poll(0);
      } catch {
        if (closed) return;
        if (!retry) {
          scheduleKeepAlive(true);
          return;
        }
        retireUnavailable();
        return;
      }
      if (!closed) scheduleKeepAlive();
    }, retry ? 2_000 : 30_000);
    keepAlive.unref();
  };
  const attachDeadline = setTimeout(retireUnavailable, 30_000);
  attachDeadline.unref();
  const clean = (action: () => void | Promise<unknown>) => {
    try {
      void action()?.catch(() => {});
    } catch {
    }
  };
  let closing = false;
  let closeAttachedContents: (() => void) | undefined;
  const view: View = {
    id,
    partition,
    src,
    host,
    current: assertCurrent,
    answerDirectory: async (requestId, path) => {
      await send({ kind: 'answer-directory', requestId, path });
    },
    answerModelPicker: async (requestId, route) => {
      if (!modelPickers.has(requestId)) throw unavailable();
      const result = await send({ kind: 'answer-model-picker', requestId, route }) as { handled: boolean; accepted: boolean };
      if (result.accepted || !result.handled) dismissModelPicker(requestId);
      return result;
    },
    close: () => {
      if (closing || closed) return;
      closing = true;
      clean(() => exchange?.({ op: 'settings', id: doc.pageId, command: { kind: 'close' } }));
      closed = true;
      clearTimeout(keepAlive);
      clearTimeout(attachDeadline);
      views.delete(partition);
      clean(offDestroyed);
      for (const requestId of [...modelPickers]) clean(() => dismissModelPicker(requestId));
      clean(() => { ses.protocol.unhandle('cindy-ghost'); });
      const attached = guest;
      if (attached) clean(() => {
        if (attached.isDestroyed()) return;
        if (closeAttachedContents) closeAttachedContents();
        else attached.close();
      });
      clean(() => ses.clearStorageData());
    },
    closeAttachedGuest: (attached) => {
      if (guest === attached) view.close();
    },
    attach: (attached, closeGuest) => {
      if (guest) {
        if (closeGuest) closeGuest();
        else attached.close();
        return false;
      }
      guest = attached;
      closeAttachedContents = closeGuest;
      clearTimeout(attachDeadline);
      if (!closeGuest) registerGhostWebContents(attached.id);
      attached.setWindowOpenHandler(() => ({ action: 'deny' }));
      const onWillNavigate = (event: Electron.Event, url: string) => {
        try {
          assertCurrent();
          const target = new URL(url);
          if (
            target.protocol === 'cindy-ghost:' &&
            target.hostname === doc.manifestId &&
            doc.files.some((f) => '/' + f.path === target.pathname)
          )
            return;
          event.preventDefault();
          if (['https:', 'http:'].includes(target.protocol))
            void (async () => {
              assertCurrent();
              const parent = BrowserWindow.fromWebContents(host);
              if (!parent || parent.isDestroyed()) throw unavailable();
              const accepted = await confirmInWindow(parent, {
                title: t('ghostPanel.externalLinkConfirm.title'),
                message: url,
                confirmText: t('settings.ghosts.connections.confirmAllow'),
                cancelText: t('settings.ghosts.connections.confirmCancel'),
              });
              assertCurrent();
              if (accepted) await shell.openExternal(url);
            })().catch(() => {});
        } catch {
          event.preventDefault();
        }
      };
      attached.on('will-navigate', onWillNavigate);
      attached.once('destroyed', () => {
        clean(() => { attached.removeListener('will-navigate', onWillNavigate); });
        view.close();
      });
      return true;
    },
  };
  views.set(partition, view);
  const offDestroyed = onceWebContentsEvent(host, 'destroyed', view.close);
  scheduleKeepAlive();
  return { id, partition, src };
}

async function readBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 65_536) throw unavailable();
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel();
  }
}
