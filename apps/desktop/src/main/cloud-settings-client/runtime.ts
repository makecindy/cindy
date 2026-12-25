import {
  app,
  ipcMain,
  net,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { z } from 'zod';
import { CindyAuthClient } from '@cindy/auth-client';
import { getResolvedMainLocale } from '../i18n.desktop';
import * as auth from '../authManager';
import { getClientEndpointForRealm } from '../clientEndpointsService';
import { isAppSessionBoundaryPending, onAppSessionInvalidated, peekCommittedAppSession } from '../appSessionState';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { CLOUD_CLIENT_CHANNELS } from '../../shared/cloudSettingsClient';
import { createCloudSettingsService } from './service';
import { cloudSettingsClientHandlers } from './ipc';
import { CloudClientError, createCloudClientHttp, type CloudClientIdentity } from './transport';
import { CLOUD_LOGIN_WINDOW } from '../../shared/cloudLoginWindow';
import { cloudInstanceTargetSchema } from '../../shared/cloudInstanceControl';
import {
  cloudLoginActionSchema,
  cloudLoginDispatchSchema,
  cloudLoginHandleSchema,
} from '../../shared/cloudInstanceLogin';
import { createCloudLoginWindowAdapter, type CloudLoginWindowSource } from '../host-window-adapters/m8CloudLoginWindow.js';
import type { LoginDocument } from './cloudLoginDocumentCore';
import { assertLoginSendCurrent } from './login';
import { CloudLoginWindow } from './login-window';
import { throwIpcError } from '../utils/ipcValidate';
import type { SupportedLocale } from '../../shared/locale';

function cloudInstanceApiBaseUrl(realm: ReturnType<typeof auth.getActiveAuthRealm>): string | null {
  try {
    return getClientEndpointForRealm(realm, 'cloudInstanceApiBaseUrl') || null;
  } catch {
    return null;
  }
}
function identity(): CloudClientIdentity | null {
  if (isAppSessionBoundaryPending()) return null;
  const session = peekCommittedAppSession(),
    membership = auth.peekCommittedAuthIdentity();
  const accessToken = auth.getAccessToken();
  if (
    session?.mode !== 'cloud' ||
    !membership?.isAuthenticated ||
    !accessToken ||
    session.dataOwnerId !== membership.userId
  )
    return null;
  const realm = auth.getActiveAuthRealm();
  const baseUrl = cloudInstanceApiBaseUrl(realm);
  if (!baseUrl) return null;
  return {
    key: JSON.stringify([
      session.dataOwnerId,
      session.generation,
      realm,
      auth.getDeviceId(),
      baseUrl,
    ]),
    generation: session.generation,
    baseUrl,
    accessToken,
  };
}
let registered = false;
let loginWindow: CloudLoginWindow | undefined;
let nativeLogin: (CloudLoginWindowSource & { document(event: IpcMainInvokeEvent): LoginDocument }) | undefined;
export const getNativeCloudLoginWindow = () => nativeLogin;
export const cloudLoginWindowLifecycle = {
  setLocale: (locale: SupportedLocale) => loginWindow?.setLocale(locale),
  reset: () => loginWindow?.reset(),
  destroy: () => loginWindow?.destroy(),
};
export function registerCloudSettingsClientIpc(windowDeps?: {
  createWindow(): BrowserWindow;
  isOpenSender(sender: WebContents): boolean;
  title(): string;
  hostWindow?: {
    ownerKey(): string | undefined;
    onManager(manager: CloudLoginWindow): void;
    onRetired(): void;
    onDispose?(): void;
  };
}) {
  if (registered) return;
  registered = true;
  const deps: Parameters<typeof createCloudSettingsService>[0] = {
    identity,
    openExternal: (url) => shell.openExternal(url),
    loginAuth(deviceId) {
      const region = auth.getActiveAuthRealm();
      const baseUrl = getClientEndpointForRealm(region, 'authApiBaseUrl');
      return {
        baseUrl,
        client: new CindyAuthClient({
          baseUrl,
          region,
          deviceId,
          clientType: 'desktop',
          locale: getResolvedMainLocale(),
          fetch: (url, init) => { assertLoginSendCurrent(); return net.fetch(url, init as RequestInit); },
        }),
      };
    },
    http: createCloudClientHttp({ guardedFetch(url, init, beforeDispatch) {
      beforeDispatch?.();
      if (init?.method === 'POST' && String(url).endsWith('/instance-login/api/attempts')) assertLoginSendCurrent();
      return net.fetch(url as string, init);
    } }),
    keepAlive(refresh) {
      const timer = setInterval(() => {
        void refresh();
      }, 30_000);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
  const service = createCloudSettingsService(deps);
  const handlers = cloudSettingsClientHandlers(service);
  const revisions = new WeakMap<WebContents, number>();
  let admission = 0;
  const offBoundary = onAppSessionInvalidated(() => {
    admission++;
    loginWindow?.reset();
  });
  const caller = (event: IpcMainInvokeEvent) => {
    assertTrustedAppRendererEvent(event);
    const sender = event.sender;
    if (!revisions.has(sender)) {
      revisions.set(sender, 0);
      const invalidate = () => {
        revisions.set(sender, revisions.get(sender)! + 1);
        service.invalidate(sender.id);
        loginWindow?.retireSender(sender);
      };
      onceWebContentsEvent(sender, 'destroyed', invalidate);
      onWebContentsEvent(sender, 'render-process-gone', invalidate);
      onWebContentsEvent(sender, 'did-start-navigation', (details, _url, same, main) => {
        if ((details?.isMainFrame ?? main) && !(details?.isSameDocument ?? same)) invalidate();
      });
    }
    const revision = revisions.get(sender)!;
    const stamp = admission;
    return { id: sender.id, revision, sender, assertCurrent() {
      if (stamp !== admission || revision !== revisions.get(sender) || sender.isDestroyed())
        throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
      assertTrustedAppRendererEvent(event);
    } };
  };
  for (const key of Object.keys(CLOUD_CLIENT_CHANNELS) as Array<keyof typeof handlers>) {
    ipcMain.handle(CLOUD_CLIENT_CHANNELS[key], (event, raw: unknown) => {
      const call = caller(event);
      if (key === 'instanceAccess' && !cloudInstanceApiBaseUrl(auth.getActiveAuthRealm()))
        throwIpcError('CLOUD_SETTINGS_UNSUPPORTED', 'No cloud instance service in this region');
      return handlers[key](call, raw);
    });
  }
  const windowOwnerKey = () => (windowDeps?.hostWindow ? windowDeps.hostWindow.ownerKey() : identity()?.key);
  if (windowDeps) {
    const manager = new CloudLoginWindow({
      ...windowDeps,
      ownerKey: windowOwnerKey,
      invalidate: id => service.invalidate(id),
      retired: () => {
        adapter.invalidate();
        windowDeps.hostWindow?.onRetired();
      },
    });
    loginWindow = manager;
    windowDeps.hostWindow?.onManager(manager);
    const adapter = createCloudLoginWindowAdapter<WebContents>({
      login: deps, manager, isOpener: windowDeps.isOpenSender,
      attemptFetch: (url, init) => { assertLoginSendCurrent(); return net.fetch(url as string, init); },
      revision: sender => revisions.get(sender) ?? 0,
      authority() {
        const key = identity()?.key, stamp = admission;
        const check = () => {
          if (!key || identity()?.key !== key || stamp !== admission) throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
        };
        return { assertCurrent: check, assertWritable: check };
      },
      async candidates(opener, check) {
        const rows = await service.instanceList({ id: opener.id, assertCurrent: check });
        check();
        return rows.map(({ deviceId, name, ordinal, loginRequired }) => ({ deviceId, name, ordinal, loginRequired: !!loginRequired }));
      },
      completed: sender => sender.send(CLOUD_LOGIN_WINDOW.completed),
    });
    const document = (event: IpcMainInvokeEvent) => adapter.identify(event.sender, caller(event));
    nativeLogin = { document, forDocument: adapter.forDocument };
    const actions = (event: IpcMainInvokeEvent) => adapter.forDocument(document(event));
    const epoch = z.strictObject({ generation: z.number().int().nonnegative() });
    function windowHandler<S extends z.core.$ZodType>(
      channel: string,
      schema: S,
      run: (event: IpcMainInvokeEvent, input: z.output<S>) => unknown,
    ) {
      ipcMain.handle(channel, async (event, raw: unknown) => {
        assertTrustedAppRendererEvent(event);
        const input = z.safeParse(schema, raw);
        if (!input.success) throwIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
        try {
          return await run(event, input.data);
        } catch (error) {
          if (error instanceof CloudClientError) throwIpcError(error.code, error.code);
          throwIpcError('CLOUD_SETTINGS_UNAVAILABLE', 'Cloud login window request failed');
        }
      });
    }
    windowHandler(CLOUD_LOGIN_WINDOW.open, cloudInstanceTargetSchema, (e, input) =>
      actions(e).open(input.deviceId),
    );
    for (const key of ['state', 'ready', 'presented'] as const) {
      windowHandler(CLOUD_LOGIN_WINDOW[key], z.strictObject({}), (e) => {
        manager.assertSender(e.sender);
        const state = manager.state();
        if (state.target) {
          if (key === 'ready') return actions(e).ready();
          manager.assertCurrent(e.sender, state.generation);
        } else if (key === 'ready') manager.controller.markRendererReady(e.sender);
        if (key === 'presented') manager.controller.markPresentationReady(e.sender);
        return manager.state();
      });
    }
    windowHandler(CLOUD_LOGIN_WINDOW.close, epoch, (e, input) => {
      manager.assertSender(e.sender);
      if (input.generation === manager.state().generation) actions(e).close(input.generation);
    });
    windowHandler(CLOUD_LOGIN_WINDOW.start, epoch, (e, input) => actions(e).start(input.generation));
    windowHandler(
      CLOUD_LOGIN_WINDOW.end,
      epoch.extend(cloudLoginHandleSchema.shape).strict(),
      (e, input) => {
        if (manager.isSuperseded(e.sender, input.generation)) return;
        manager.assertCurrent(e.sender, input.generation);
        return actions(e).end(input.generation, input.handle);
      },
    );
    for (const key of ['poll', 'dispatch'] as const) {
      const schema =
        key === 'poll'
          ? epoch.extend(cloudLoginHandleSchema.shape).strict()
          : epoch.extend(cloudLoginDispatchSchema.shape).strict();
      windowHandler(CLOUD_LOGIN_WINDOW[key], schema, async (e, input) => {
        manager.assertCurrent(e.sender, input.generation);
        const login = actions(e);
        return 'action' in input
          ? login.dispatch(input.generation, input.handle, cloudLoginActionSchema.parse(input.action))
          : login.poll(input.generation, input.handle);
      });
    }
  }
  let ownerKey = windowOwnerKey();
  const off = auth.onAuthStateChange(() => {
    const next = windowOwnerKey();
    if (next !== ownerKey) {
      loginWindow?.reset();
      service.invalidate();
      ownerKey = next;
    }
  });
  app.once('before-quit', () => {
    nativeLogin = undefined;
    windowDeps?.hostWindow?.onDispose?.();
    loginWindow?.destroy();
    offBoundary();
    off();
    service.invalidate();
  });
}
