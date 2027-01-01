import { answerSetupWindow } from '../setup-migration/setupWindowCore.js';
import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import type { createSessionPreferenceWindow } from './session-model-preference.desktop.js';
import { checkedTransferStatus } from '../../shared/pluginTransferStatusCore.js';
import { contributionTransferStatus } from '../plugin-contributions/host.js';
import { readOwnedPublisherTransfer } from '../plugin-publisher/host.js';
import { requestWindowReview, consumeWindowReview, releaseWindowReview } from '../reviewer/windowReviewStart.js';
import { answerCindyFileWindow } from '../cindy-files/cindyFileWindowCore.js';
import { answerHostLibraryPickWindow } from '../host-window-adapters/hostLibraryPickWindowCore.js';
import { isSshWindowConfirmation } from '@cindy/maker-shared/host-ssh-window';
import { registeredDesktopClientId } from '../devStartupStatus.js';
import { runSshWindowRequest } from './ssh-window.desktop.js';
import { checkForwardedProjectWrite } from './project-writes.desktop.js';
import { mediaWindows } from '../hostWindowRoleCore.js';
import { clearLocalEntries } from '../device-link/remoteMediaMemoryCore.js';
import type { DrainRequest } from '../device-link/mediaWindowDrainCore.js';
import { app, webContents, BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { COMPUTER_TOOL_NAMES } from '@cindy/mcps/computer';
import { encodeComputerRpcError } from '../mcp-integrations/computer-contract.js';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import type { HostDelegationConfig } from '../host-delegation.js';
import { getAuthState } from '../authManager.js';
import { getActiveAppSession, activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getComputerMcpDeps, cleanupComputerDriverSession, hasActiveComputerDriverOperations } from '../mcp-integrations/computer.desktop.js';
import { renderHtmlToPdf } from '../doc-tools/htmlPdfRenderer.js';
import type { DocsPdfPageSize } from '@cindy/mcps';
import { isComputerPermissionGuideActive } from '../computer-permission-guide/window.js';
import { createDesktopEmbeddedBackend } from '../mcp-integrations/browser.desktop.js';
import { pauseDesktopInputForClientUpgrade } from '../remote-desktop/inputOwnership.js';
import { remoteCredentialHost } from '../remote-desktop/credentialHost.js';
import { readDesktopLockState } from '../remote-desktop/inputHost.js';
import { createRemoteUnlockWindow, REMOTE_UNLOCK_METHOD } from '../remote-desktop/remoteUnlockCore.js';
import { pauseComputerDriverMaintenanceForClientUpgrade } from './computer-maintenance-lease.js';

import type { createWindowImTaskDefaults } from '../../shared/imTaskDefaultsCore.js';
import type { MaintenancePickerOwnerStamp } from '../localDb/maintenanceDirectoryPickerCore.js';
import type { HostPluginPickOwner } from '../host-window-adapters/hostPluginPickDialogCore.js';

export function connectHostPlatformClient(
  config: HostDelegationConfig,
  getMainWindow?: () => Electron.BrowserWindow | null,
  imTaskDefaults?: Pick<ReturnType<typeof createWindowImTaskDefaults>, 'read'>,
  applyPreference?: ReturnType<typeof createSessionPreferenceWindow>,
  maintenanceDirectoryPicker?: (
    request: Record<string, unknown>,
    owner: MaintenancePickerOwnerStamp,
    signal: AbortSignal,
  ) => Promise<unknown>,
  pluginPickDialog?: (request: unknown, owner: HostPluginPickOwner, signal: AbortSignal) => Promise<unknown>,
  pluginTaskFocus?: (request: unknown, owner: HostPluginPickOwner, signal: AbortSignal) => Promise<unknown>,
) {
  if (!config.instanceId) throw Error('PLATFORM_HOST_IDENTITY_REQUIRED');
  const id = randomUUID();
  let ownerId: string | null = null;
  let ownerScope: string | null = null;
  let closed = false;
  let pause: ReturnType<typeof pauseDesktopInputForClientUpgrade> = null;
  let maintenancePause: ReturnType<typeof pauseComputerDriverMaintenanceForClientUpgrade> = null;
  const computer = getComputerMcpDeps();
  const computerSessions = new Set<string>();
  const remoteUnlock = createRemoteUnlockWindow(remoteCredentialHost, readDesktopLockState);
  const createBrowser = () => createDesktopEmbeddedBackend(async sessionId => {
    check();
    const roots = await rpc.call({ method: 'browser.uploadRoots', sessionId });
    check();
    if (!Array.isArray(roots) || roots.some(root => typeof root !== 'string')) throw Error('PLATFORM_UPLOAD_ROOTS_INVALID');
    return roots;
  });
  let browser = createBrowser();
  let socket: WebSocket;
  let rpc: ReturnType<typeof createHostPlatformRpc>;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 250;
  const check = () => {
    if (closed || isAppSessionBoundaryPending() || (ownerId && (getAuthState().user?.id !== ownerId || activeOwnerScopeKey() !== ownerScope)))
      throw Error('PLATFORM_OWNER_CHANGED');
  };
  const guarded = new Map<Electron.WebContents, () => void>();
  const beforeAttach = (event: Electron.Event) => { if (pause) event.preventDefault(); };
  const guard = (contents: Electron.WebContents) => {
    if (guarded.has(contents)) return;
    contents.on('will-attach-webview', beforeAttach);
    guarded.set(contents, onceWebContentsEvent(contents, 'destroyed', () => guarded.delete(contents)));
  };
  const created = (_event: Electron.Event, contents: Electron.WebContents) => { mediaWindows.invalidate(); guard(contents); };
  app.on('web-contents-created', created);
  webContents.getAllWebContents().forEach(guard);
  const resume = () => {
    pause?.release();
    pause = null;
    maintenancePause?.release();
    maintenancePause = null;
    return true;
  };
  const execute = async (value: unknown, signal: AbortSignal, media: ReturnType<typeof mediaWindows.connect>): Promise<unknown> => {
      if (!value || typeof value !== 'object') throw Error('PLATFORM_OPERATION_INVALID');
      const op = value as Record<string, any>;
      if (op.method === 'identity') {
        if (typeof op.ownerId !== 'string' || !op.ownerId || getAuthState().user?.id !== op.ownerId)
          throw Error('PLATFORM_OWNER_CHANGED');
        ownerId = op.ownerId; ownerScope = activeOwnerScopeKey();
        retryMs = 250;
        const registrationId = registeredDesktopClientId();
        return { protocol: 1, mediaChannel: media.channel, id, pid: process.pid, frozen: pause !== null, imTaskDefaults: Boolean(imTaskDefaults), pluginTransferStatus: true, pluginPickDialog: Boolean(pluginPickDialog), docsRenderPdf: true, remoteUnlock: true,
          pluginWorkspace: Boolean(pluginPickDialog && pluginTaskFocus),
          ...(registrationId && { sshWindowRegistrationId: registrationId }),
        };
      }
      if (!ownerId) throw Error('PLATFORM_IDENTITY_REQUIRED');
      check(); signal.throwIfAborted();
      if (op.method === 'media.drain') return media.drain(op as DrainRequest, signal);
      if (op.method === 'resume') return resume();
      if (op.method === 'freeze') {
        if (pause) return true;
        if (!browser.canReleaseClient()) return false;
        if (webContents.getAllWebContents().some(contents => !contents.isDestroyed() && contents.getType() === 'webview')) return false;
        const nextMaintenancePause = pauseComputerDriverMaintenanceForClientUpgrade(
          () => hasActiveComputerDriverOperations() || isComputerPermissionGuideActive(),
        );
        if (!nextMaintenancePause) return false;
        let nextInputPause: ReturnType<typeof pauseDesktopInputForClientUpgrade>;
        try {
          nextInputPause = pauseDesktopInputForClientUpgrade();
        } catch (error) {
          nextMaintenancePause.release();
          throw error;
        }
        if (!nextInputPause) {
          nextMaintenancePause.release();
          return false;
        }
        maintenancePause = nextMaintenancePause;
        pause = nextInputPause;
        return true;
      }
      if (pause) throw Object.assign(Error('Client upgrade in progress'), { code: 'DESKTOP_CLIENT_UPGRADING' });
      switch (op.method) {
        case 'cindy.file': return answerCindyFileWindow(op, signal);
        case 'library.pick': return answerHostLibraryPickWindow(op, signal);
        case 'setup.window': return answerSetupWindow(op, signal);
        case REMOTE_UNLOCK_METHOD: {
          const reply = await remoteUnlock.answer(op, signal);
          check(); signal.throwIfAborted();
          return reply;
        }
        case 'preference.prepareSessionModel':
        case 'preference.applySessionModel': {
          if (!applyPreference || op.owner?.dataOwnerId !== ownerId) throw Error('PLATFORM_OWNER_CHANGED');
          const receipt = await applyPreference(op.method === 'preference.prepareSessionModel'
            ? { method: op.method, owner: op.owner, pref: op.pref }
            : { method: op.method, owner: op.owner, ticket: op.ticket }, signal);
          check();
          return receipt;
        }
        case 'plugin.publisherStatus':
        case 'plugin.contributionStatus': {
          if (typeof op.transferId !== 'string' || !op.transferId.trim() || op.transferId.length > 256 ||
            op.ownerId !== ownerId) throw Error('PLATFORM_OPERATION_INVALID');
          check(); signal.throwIfAborted();
          if (op.method === 'plugin.publisherStatus') {
            const progress = readOwnedPublisherTransfer(op.transferId, getActiveAppSession());
            if (!progress) throw Error('PLUGIN_TRANSFER_EXECUTOR_UNAVAILABLE');
            return checkedTransferStatus(op.method, op.transferId, { progress });
          }
          return checkedTransferStatus(op.method, op.transferId, contributionTransferStatus(op.transferId));
        }
        case 'im.readTaskDefaults': return imTaskDefaults?.read() ?? null;
        case 'ssh.window-confirmation': {
          if (!isSshWindowConfirmation(value) || value.ownerId !== ownerId
            || value.registrationId !== registeredDesktopClientId()) {
            throw Error('PLATFORM_SSH_WINDOW_SCOPE_INVALID');
          }
          const answer = await runSshWindowRequest(getMainWindow?.(), value.request, signal);
          check(); signal.throwIfAborted();
          if (value.registrationId !== registeredDesktopClientId()) throw Error('PLATFORM_SSH_WINDOW_SCOPE_INVALID');
          return { nonce: value.nonce, ownerId, answer };
        }
        case 'review.workspace':
        case 'review.confirm':
        case 'review.verify': {
          check(); signal.throwIfAborted();
          return requestWindowReview(op.ticket, op.operation, op.child, op.method, op.payload);
        }
        case 'review.consume': {
          check(); signal.throwIfAborted();
          return consumeWindowReview(op.ticket, op.operation, op.child);
        }
        case 'review.release': {
          check(); signal.throwIfAborted();
          return releaseWindowReview(op.ticket, op.operation, op.child);
        }
        case 'project.check': return checkForwardedProjectWrite(op.requestId, op.check, signal);
        case 'maintenance.chooseDirectory': {
          if (!maintenanceDirectoryPicker || op.ownerId !== ownerId) {
            throw Error('PLATFORM_MAINTENANCE_WINDOW_UNAVAILABLE');
          }
          const auth = getAuthState();
          if (
            auth.ownerBoundaryPending ||
            auth.dataOwnerId !== ownerId ||
            !Number.isSafeInteger(auth.ownerGeneration)
          ) {
            throw Error('PLATFORM_OWNER_CHANGED');
          }
          const reply = await maintenanceDirectoryPicker(
            op,
            { ownerId, ownerGeneration: auth.ownerGeneration },
            signal,
          );
          check();
          signal.throwIfAborted();
          return reply;
        }
        case 'plugin.pickDialog': {
          const auth = getAuthState();
          if (!pluginPickDialog || op.ownerId !== ownerId) throw Error('PLATFORM_PLUGIN_PICK_UNAVAILABLE');
          if (auth.ownerBoundaryPending || auth.dataOwnerId !== ownerId || !Number.isSafeInteger(auth.ownerGeneration)) {
            throw Error('PLATFORM_OWNER_CHANGED');
          }
          const reply = await pluginPickDialog(op, { ownerId, ownerGeneration: auth.ownerGeneration }, signal);
          check(); signal.throwIfAborted();
          return reply;
        }
        case 'plugin.focusTask': {
          const auth = getAuthState();
          if (!pluginTaskFocus || op.ownerId !== ownerId) throw Error('PLATFORM_PLUGIN_FOCUS_UNAVAILABLE');
          if (auth.ownerBoundaryPending || auth.dataOwnerId !== ownerId || !Number.isSafeInteger(auth.ownerGeneration)) {
            throw Error('PLATFORM_OWNER_CHANGED');
          }
          const reply = await pluginTaskFocus(op, { ownerId, ownerGeneration: auth.ownerGeneration }, signal);
          check(); signal.throwIfAborted();
          return reply;
        }
        case 'computer.status': return computer.getStatus();
        case 'computer.describe': return computer.describeDesktop?.();
        case 'computer.secureTarget': return computer.isSecureTarget?.(op.target);
        case 'computer.closeSession': {
          if (typeof op.sessionId !== 'string' || !op.sessionId.trim()) throw Error('PLATFORM_OPERATION_INVALID');
          const sessionId = op.sessionId.trim();
          if (computerSessions.has(sessionId)) {
            await cleanupComputerDriverSession(sessionId);
            computerSessions.delete(sessionId);
          }
          return true;
        }
        case 'computer.call': {
          if (typeof op.name !== 'string' || !COMPUTER_TOOL_NAMES.some(name => name === op.name) || !op.args || typeof op.args !== 'object' || Array.isArray(op.args)) throw Error('PLATFORM_OPERATION_INVALID');
          if (typeof op.context?.sessionId === 'string' && op.context.sessionId.trim()) computerSessions.add(op.context.sessionId.trim());
          let managedPng: string | undefined;
          const result = await computer.callTool(op.name as Parameters<typeof computer.callTool>[0], op.args, {
            ...op.context, signal,
            onManagedScreenshot: op.includeManagedPng === true ? (png: string) => { managedPng = png; } : undefined,
          }).catch(encodeComputerRpcError);
          return op.includeManagedPng === true && result && typeof result === 'object'
            ? { ...result, managedPng } : result;
        }
        case 'browser.call':
          return browser.call(op.request);
        case 'browser.dispose':
          await browser.dispose();
          check(); signal.throwIfAborted();
          browser = createBrowser();
          return true;
        case 'browser.probe':
          await browser.probeControl(op.probe); return true;
        case 'browser.clearSessionMarks':
          if (typeof op.sessionId !== 'string' || !op.sessionId) throw Error('PLATFORM_OPERATION_INVALID');
          browser.clearSessionMarks(op.sessionId); return true;
        case 'docs.renderPdf': {
          const validPageSizes: readonly DocsPdfPageSize[] = ['A3', 'A4', 'A5', 'Legal', 'Letter', 'Tabloid'];
          const hasHtml = typeof op.html === 'string' && op.html.length > 0;
          const hasHtmlBase64 = typeof op.htmlBase64 === 'string' && op.htmlBase64.length > 0;
          if (hasHtml === hasHtmlBase64) throw Error('PLATFORM_OPERATION_INVALID');
          if (!validPageSizes.includes(op.pageSize) || typeof op.landscape !== 'boolean' || typeof op.printBackground !== 'boolean') {
            throw Error('PLATFORM_OPERATION_INVALID');
          }
          const m = op.margins;
          if (
            !m || typeof m !== 'object' ||
            typeof m.top !== 'number' || !Number.isFinite(m.top) || m.top < 0 || m.top > 5 ||
            typeof m.bottom !== 'number' || !Number.isFinite(m.bottom) || m.bottom < 0 || m.bottom > 5 ||
            typeof m.left !== 'number' || !Number.isFinite(m.left) || m.left < 0 || m.left > 5 ||
            typeof m.right !== 'number' || !Number.isFinite(m.right) || m.right < 0 || m.right > 5 ||
            typeof op.timeoutMs !== 'number' || !Number.isFinite(op.timeoutMs) || op.timeoutMs < 1_000 || op.timeoutMs > 120_000 ||
            typeof op.fontTimeoutMs !== 'number' || !Number.isFinite(op.fontTimeoutMs) || op.fontTimeoutMs < 0 || op.fontTimeoutMs > 30_000
          ) {
            throw Error('PLATFORM_OPERATION_INVALID');
          }
          const htmlBytes = hasHtmlBase64 ? Buffer.from(op.htmlBase64, 'base64') : undefined;
          const byteLen = htmlBytes ? htmlBytes.byteLength : Buffer.byteLength(op.html, 'utf8');
          if (byteLen <= 0 || byteLen > 16 * 1024 * 1024) throw Error('PLATFORM_OPERATION_INVALID');
          const rendered = await renderHtmlToPdf({
            ...(htmlBytes ? { htmlBytes } : { html: op.html }),
            pageSize: op.pageSize,
            landscape: op.landscape,
            printBackground: op.printBackground,
            margins: { top: m.top, bottom: m.bottom, left: m.left, right: m.right },
            timeoutMs: op.timeoutMs,
            fontTimeoutMs: op.fontTimeoutMs,
          });
          check();
          signal.throwIfAborted();
          return { pdfBase64: rendered.buffer.toString('base64'), fontsReady: rendered.fontsReady };
        }
        default: throw Error('PLATFORM_OPERATION_INVALID');
      }
    };
  const connect = () => {
    check();
    socket = new WebSocket(`${config.baseUrl.replace(/^http:/, 'ws:')}/control/platform/socket`, {
      headers: { authorization: `Bearer ${config.token}`, 'x-cindy-host-instance': config.instanceId! },
      followRedirects: false, maxPayload: 32 * 1024 * 1024, perMessageDeflate: false,
    });
    const original = socket;
    const media = mediaWindows.connect({
      instanceId: config.instanceId!, owner: getAuthState, clear: clearLocalEntries,
      frames: () => BrowserWindow.getAllWindows().map(window => window.webContents.mainFrame),
      check() {
        check();
        if (pause || socket !== original || original.readyState !== WebSocket.OPEN ||
            getAuthState().ownerBoundaryPending || !getAuthState().canEnterApp) throw Error('PLATFORM_OWNER_CHANGED');
      },
    });
    const peer = rpc = createHostPlatformRpc(socket, { assertCurrent: check, execute: (op, signal) => execute(op, signal, media) });
    socket.on('error', () => { });
    socket.once('close', () => {
      media.close();
      remoteUnlock.disconnected();
      void peer.whenDrained().then(() => {
        if (closed) return;
        try { check(); } catch { return; }
        retryTimer = setTimeout(() => { if (!closed) { try { connect(); } catch { } } }, retryMs);
        retryMs = Math.min(retryMs * 2, 5000);
      });
    });
  };
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    if (closed) return;
    closed = true; clearTimeout(retryTimer); rpc.close(); socket.terminate();
    remoteUnlock.disconnected();
    await rpc.whenDrained();
    const cleanup = await Promise.allSettled([browser.dispose(),
      ...[...computerSessions].map(sessionId => cleanupComputerDriverSession(sessionId))]);
    computerSessions.clear();
    resume();
    app.removeListener('web-contents-created', created);
    for (const [contents, dispose] of guarded) {
      dispose();
      if (!contents.isDestroyed()) contents.removeListener('will-attach-webview', beforeAttach);
    }
    guarded.clear();
    const failures = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Platform client cleanup failed');
  })();
  connect();
  app.once('before-quit', () => { void close(); });
  return { close, id };
}
