import { isRetiredDesktop, type DesktopIdentity } from './desktop-process-presence.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isSameUserDataDir } from '../../../desktop/src/main/concurrentInstanceScan.js';
import { isLaterProcessThan, readDesktopProcessIdentity } from '../../../desktop/src/main/desktopProcessIdentity.js';
import {
  isMaintenanceDirectoryPickerReply,
  type MaintenanceDirectoryPickerPurpose,
  type MaintenanceDirectoryPickerRequest,
  type MaintenanceWindowRole,
} from '../../../desktop/src/main/localDb/maintenanceDirectoryPickerCore.js';
import {
  HOST_PLUGIN_PICK_DIALOG_METHOD,
  isHostPluginPickDialogReply,
  type HostPluginPickDialogRequest,
} from '../../../desktop/src/main/host-window-adapters/hostPluginPickDialogCore.js';
import {
  HOST_PLUGIN_TASK_FOCUS_METHOD,
  isHostPluginTaskFocusReply,
  type HostPluginTaskFocusRequest,
} from '../../../desktop/src/main/host-window-adapters/hostPluginTaskFocusCore.js';
import { REMOTE_UNLOCK_METHOD } from '../../../desktop/src/main/remote-desktop/remoteUnlockCore.js';
import type { DocsPdfRenderInput, DocsPdfRenderOutput } from '@cindy/mcps';
import type { SshWindowConfirmation, SshWindowRequest } from '@cindy/maker-shared/host-ssh-window';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { createPlatformClientHandoff } from './client-handoff.mjs';

type PlatformIdentity = { mediaChannel?: string; id: string; pid: number; protocol: number; imTaskDefaults?: boolean; pluginTransferStatus?: boolean; pluginPickDialog?: boolean; pluginWorkspace?: boolean; docsRenderPdf?: boolean; remoteUnlock?: boolean; frozen?: boolean; sshWindowRegistrationId?: string };

export function createPlatformClientBridge(options: {
  assertCurrent(): void;
  ownerId: string;
  profileDir?: string;
  isRetired?(identity: DesktopIdentity): Promise<boolean>;
  onExecutorAttach?(identity: DesktopIdentity): () => void;
  uploadRoots?(id: string): Promise<string[]>;
}) {
  let current: (PlatformIdentity & { socket: WebSocket }) | null = null;

  async function readSshRegistration(pid: number, registrationId: string | undefined) {
    const profileDir = options.profileDir;
    if (!profileDir || typeof registrationId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(registrationId)) return null;
    try {
      const file = path.join(profileDir, '.dev-instances', `${pid}.json`);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 32 * 1024) return null;
      const record = JSON.parse(await fs.readFile(file, 'utf8'));
      if (record?.schemaVersion !== 1 || record.pid !== pid || record.instanceId !== registrationId
        || record.runtime !== 'client' || record.state === 'failed'
        || typeof record.userDataDir !== 'string' || !isSameUserDataDir(record.userDataDir, profileDir, process.platform)
        || !Number.isFinite(record.startedAtMs) || record.startedAtMs <= 0) return null;
      return record as { startedAtMs: number; processIdentity?: unknown };
    } catch {
      return null;
    }
  }

  let sequence = 0;
  type MediaHold = { socket: WebSocket; retry?: () => Promise<void> };
  let mediaHold: MediaHold | undefined;
  let attaching = false;
  const gate = createPlatformClientHandoff({ assertCurrent: options.assertCurrent,
    isRetired: options.isRetired ?? (async (identity: DesktopIdentity) => isRetiredDesktop(identity)),
  });
  function status() {
    const state = gate.status();
    return mediaHold ? { ...state, inFlight: state.inFlight + 1 } : state;
  }
  function pluginWindowReady(selected: typeof current, workspace: boolean) {
    const state = gate.status();
    return !!selected && selected.pluginPickDialog === true && (!workspace || selected.pluginWorkspace === true)
      && selected.socket.readyState === WebSocket.OPEN && state.attached && !state.paused;
  }
  function captureWindow(method: string) {
    const selected = current;
    const check = () => {
      options.assertCurrent();
      if (!selected || selected !== current || selected.socket.readyState !== WebSocket.OPEN ||
          !gate.status().attached || gate.status().paused) throw Error('PLATFORM_WINDOW_UNAVAILABLE');
    };
    check();
    return {
      check,
      async call(payload: Record<string, unknown>, signal: AbortSignal) {
        check();
        signal.throwIfAborted();
        const reply = await gate.call({ ...payload, method }, { signal });
        check();
        signal.throwIfAborted();
        return reply;
      },
    };
  }
  return {
    call: gate.call,
    async captureMediaClient() {
      const selected = current;
      const channel = selected?.mediaChannel;
      if (!selected || typeof channel !== 'string' || !/^[a-f0-9-]{36}$/.test(channel)) throw Error('MEDIA_CLIENT_REQUIRED');
      const check = () => {
        options.assertCurrent();
        const status = gate.status();
        if (current !== selected || selected.socket.readyState !== WebSocket.OPEN || !status.attached || status.paused)
          throw Error('PLATFORM_CLIENT_CHANGED');
      };
      check();
      if (mediaHold) {
        if (mediaHold.socket !== selected.socket || !mediaHold.retry) throw Error('PLATFORM_OPERATIONS_BUSY');
        await mediaHold.retry();
        check();
        if (mediaHold) throw Error('PLATFORM_OPERATIONS_BUSY');
      }
      const ticket = ++sequence;
      const active = () => {
        check();
        if (sequence !== ticket) throw Error('PLATFORM_CLIENT_CHANGED');
      };
      return {
        channel, sequence: ticket, check: active,
        reserveHold(release: () => Promise<void>) {
          active();
          if (mediaHold) throw Error('PLATFORM_OPERATIONS_BUSY');
          const claim: MediaHold = { socket: selected.socket };
          mediaHold = claim;
          async function settle() {
            if (mediaHold !== claim) throw Error('PLATFORM_CLIENT_CHANGED');
            claim.retry = undefined;
            try {
              active();
              await release();
              active();
              if (mediaHold !== claim) throw Error('PLATFORM_CLIENT_CHANGED');
              mediaHold = undefined;
            } catch (error) {
              if (mediaHold === claim) claim.retry = settle;
              throw error;
            }
          }
          return settle;
        },
      };
    },
    callReviewWindow(peer: string, request: Record<string, unknown>, signal: AbortSignal) {
      const status = gate.status();
      if (!current || current.id !== peer || current.socket.readyState !== WebSocket.OPEN || !status.attached || status.paused)
        throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      return gate.call(request, { signal });
    },
    captureCindyFileWindow() {
      const client = current;
      function check() {
        options.assertCurrent();
        const state = gate.status();
        if (!client || client !== current || client.socket.readyState !== WebSocket.OPEN || !state.attached || state.paused)
          throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      }
      check();
      return {
        check,
        async call(ticket: string, document: string, action: 'take' | 'theme' | 'publish', signal: AbortSignal) {
          check();
          signal.throwIfAborted();
          const reply = await gate.call({ method: 'cindy.file', ticket, document, action }, { signal });
          check();
          signal.throwIfAborted();
          return reply as Record<string, unknown>;
        },
      };
    },
    captureLibraryPickWindow() {
      const client = current;
      function check() {
        options.assertCurrent();
        const state = gate.status();
        if (!client || client !== current || client.socket.readyState !== WebSocket.OPEN || !state.attached || state.paused)
          throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      }
      check();
      return {
        check,
        async call(ticket: string, document: string, ghostId: string, signal: AbortSignal) {
          check();
          signal.throwIfAborted();
          const reply = await gate.call({ method: 'library.pick', ticket, document, ghostId }, { signal });
          check();
          signal.throwIfAborted();
          return reply as Record<string, unknown>;
        },
      };
    },
    async readPluginTransfer(method: 'plugin.publisherStatus' | 'plugin.contributionStatus', transferId: string,
      signal: AbortSignal) {
      options.assertCurrent();
      const selected = current;
      const isAvailable = () => {
        const { attached, paused } = gate.status();
        return !!selected && current === selected && selected.pluginTransferStatus === true &&
          selected.socket.readyState === WebSocket.OPEN && attached && !paused;
      };
      if (!isAvailable()) throw Error('PLUGIN_TRANSFER_EXECUTOR_UNAVAILABLE');
      const result = await gate.call({ method, transferId, ownerId: options.ownerId }, { signal });
      options.assertCurrent(); signal.throwIfAborted();
      if (!isAvailable()) throw Error('PLUGIN_TRANSFER_EXECUTOR_UNAVAILABLE');
      return { result, isAvailable };
    },
    captureSetupWindow: () => captureWindow('setup.window'),
    captureUnlockWindow: () => current?.remoteUnlock === true ? captureWindow(REMOTE_UNLOCK_METHOD) : null,
    async readImTaskDefaults(signal: AbortSignal, register: (check: () => void) => void): Promise<unknown> {
      options.assertCurrent();
      const selected = current;
      const status = gate.status();
      if (!selected || selected.imTaskDefaults !== true || !status.attached || status.paused
        || selected.socket.readyState !== WebSocket.OPEN) return null;
      const check = () => {
        options.assertCurrent();
        if (current !== selected || selected.socket.readyState !== WebSocket.OPEN || gate.status().paused)
          throw Error('PLATFORM_CLIENT_CHANGED');
      };
      register(check);
      signal.throwIfAborted();
      const result = await gate.call({ method: 'im.readTaskDefaults' }, { signal });
      check();
      return result;
    },
    async requestSshWindow(request: SshWindowRequest, signal: AbortSignal) {
      const selected = current;
      if (!selected) throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      const assertCurrent = () => {
        options.assertCurrent();
        signal.throwIfAborted();
        const status = gate.status();
        if (current !== selected || selected.socket.readyState !== WebSocket.OPEN
          || !status.attached || status.paused) throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      };
      assertCurrent();
      const { pid, sshWindowRegistrationId: registrationId } = selected;
      const record = await readSshRegistration(pid, registrationId);
      if (!record || !registrationId) throw Error('PLATFORM_SSH_WINDOW_NOT_REGISTERED');
      const processIdentity = await readDesktopProcessIdentity(pid);
      if (!processIdentity || isLaterProcessThan(record, processIdentity)) throw Error('PLATFORM_SSH_WINDOW_NOT_REGISTERED');
      assertCurrent();
      const operation: SshWindowConfirmation = {
        method: 'ssh.window-confirmation', nonce: randomUUID(), ownerId: options.ownerId, registrationId, request,
      };
      const result = await gate.call(operation, { signal }) as {
        nonce?: unknown; ownerId?: unknown; answer?: unknown;
      } | null;
      if (result?.nonce !== operation.nonce || result.ownerId !== operation.ownerId) {
        throw Error('PLATFORM_SSH_WINDOW_SCOPE_INVALID');
      }
      if (!await readSshRegistration(pid, registrationId)) throw Error('PLATFORM_SSH_WINDOW_NOT_REGISTERED');
      assertCurrent();
      return { answer: result.answer, assertCurrent };
    },
    async requestMaintenanceDirectory(
      request: {
        purpose: MaintenanceDirectoryPickerPurpose;
        documentId: string;
        ownerGeneration: number;
        botId?: string;
      },
      signal: AbortSignal,
    ): Promise<{
      peerId: string;
      windowId: string;
      windowRole: MaintenanceWindowRole;
      cancelled: boolean;
      directory: string | null;
      assertCurrent: () => void;
    }> {
      const selected = current;
      if (!selected) throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      const assertCurrent = () => {
        options.assertCurrent();
        signal.throwIfAborted();
        const status = gate.status();
        if (
          current !== selected ||
          selected.socket.readyState !== WebSocket.OPEN ||
          !status.attached ||
          status.paused
        ) {
          throw Error('PLATFORM_WINDOW_UNAVAILABLE');
        }
      };
      assertCurrent();
      const operation: MaintenanceDirectoryPickerRequest = {
        method: 'maintenance.chooseDirectory',
        nonce: randomUUID(),
        purpose: request.purpose,
        documentId: request.documentId,
        ownerId: options.ownerId,
        ownerGeneration: request.ownerGeneration,
        ...(request.botId !== undefined ? { botId: request.botId } : {}),
      };
      const reply = await gate.call(operation, { signal });
      assertCurrent();
      if (
        !isMaintenanceDirectoryPickerReply(reply) ||
        reply.nonce !== operation.nonce ||
        reply.ownerId !== operation.ownerId ||
        reply.ownerGeneration !== operation.ownerGeneration ||
        reply.documentId !== operation.documentId
      ) {
        throw Error('PLATFORM_MAINTENANCE_WINDOW_SCOPE_INVALID');
      }
      return {
        peerId: selected.id,
        windowId: reply.windowId,
        windowRole: reply.windowRole,
        cancelled: reply.cancelled,
        directory: reply.directory,
        assertCurrent,
      };
    },
    canPickPluginDirectory() {
      return pluginWindowReady(current, false);
    },
    canOpenPluginWorkspace() {
      return pluginWindowReady(current, true);
    },
    async requestPluginPickDialog(
      request: { documentId: string; ownerGeneration: number; ghostName: string; purpose: string | null; fileAccess: boolean;
        lane?: 'workspace' },
      signal: AbortSignal,
    ): Promise<{ cancelled: boolean; directory: string | null; assertCurrent: () => void }> {
      const selected = current;
      const workspace = request.lane === 'workspace';
      const assertCurrent = () => {
        options.assertCurrent();
        signal.throwIfAborted();
        if (!selected || current !== selected || !pluginWindowReady(selected, workspace)) {
          throw Error('PLATFORM_WINDOW_UNAVAILABLE');
        }
      };
      assertCurrent();
      const operation: HostPluginPickDialogRequest = {
        method: HOST_PLUGIN_PICK_DIALOG_METHOD,
        nonce: randomUUID(),
        documentId: request.documentId,
        ownerId: options.ownerId,
        ownerGeneration: request.ownerGeneration,
        ghostName: request.ghostName,
        purpose: request.purpose,
        fileAccess: workspace ? false : request.fileAccess,
        ...(workspace ? { lane: 'workspace' as const } : {}),
      };
      const reply = await gate.call(operation, { signal });
      assertCurrent();
      if (!isHostPluginPickDialogReply(reply) || reply.nonce !== operation.nonce || reply.ownerId !== operation.ownerId
        || reply.ownerGeneration !== operation.ownerGeneration || reply.documentId !== operation.documentId) {
        throw Error('PLATFORM_PLUGIN_PICK_SCOPE_INVALID');
      }
      return { cancelled: reply.cancelled, directory: reply.directory, assertCurrent };
    },
    async focusPluginTask(
      request: { documentId: string; ownerGeneration: number; sessionId: string },
      signal: AbortSignal,
    ): Promise<{ assertCurrent: () => void }> {
      const selected = current;
      const assertCurrent = () => {
        options.assertCurrent();
        signal.throwIfAborted();
        if (!selected || current !== selected || !pluginWindowReady(selected, true)) throw Error('PLATFORM_WINDOW_UNAVAILABLE');
      };
      assertCurrent();
      const operation: HostPluginTaskFocusRequest = {
        method: HOST_PLUGIN_TASK_FOCUS_METHOD,
        nonce: randomUUID(),
        documentId: request.documentId,
        ownerId: options.ownerId,
        ownerGeneration: request.ownerGeneration,
        sessionId: request.sessionId,
      };
      const reply = await gate.call(operation, { signal });
      assertCurrent();
      if (!isHostPluginTaskFocusReply(reply) || reply.nonce !== operation.nonce || reply.ownerId !== operation.ownerId
        || reply.ownerGeneration !== operation.ownerGeneration || reply.documentId !== operation.documentId
        || reply.sessionId !== operation.sessionId) {
        throw Error('PLATFORM_PLUGIN_FOCUS_SCOPE_INVALID');
      }
      return { assertCurrent };
    },
    async renderDocsPdf(input: DocsPdfRenderInput, signal: AbortSignal): Promise<DocsPdfRenderOutput> {
      const desktopRequired = () => Object.assign(
        new Error('render_pdf 需要打开并连接 Cindy 桌面版窗口来渲染 PDF；当前未连接到桌面版，请打开 Cindy 桌面版后重试（make_docx、make_pptx、make_xlsx、read_sheet、inspect_pdf 可在无桌面时直接使用）。'),
        { code: 'DOCS_PDF_DESKTOP_REQUIRED' },
      );
      const selected = current;
      const assertConnected = () => {
        options.assertCurrent();
        signal.throwIfAborted();
        const state = gate.status();
        if (
          !selected ||
          current !== selected ||
          selected.docsRenderPdf !== true ||
          selected.socket.readyState !== WebSocket.OPEN ||
          !state.attached ||
          state.paused
        ) {
          throw desktopRequired();
        }
      };
      assertConnected();
      const payload: Record<string, unknown> = {
        method: 'docs.renderPdf',
        ...(input.htmlBytes
          ? { htmlBase64: Buffer.from(input.htmlBytes).toString('base64') }
          : { html: input.html }),
        pageSize: input.pageSize,
        landscape: input.landscape,
        printBackground: input.printBackground,
        margins: input.margins,
        timeoutMs: input.timeoutMs,
        fontTimeoutMs: input.fontTimeoutMs,
      };
      let reply: { pdfBase64?: unknown; fontsReady?: unknown } | null;
      try {
        reply = await gate.call(payload, { signal }) as { pdfBase64?: unknown; fontsReady?: unknown } | null;
      } catch (error) {
        if (!signal.aborted && error instanceof Error && /^PLATFORM_CLIENT_(?:UNAVAILABLE|DISCONNECTED|RESULT_UNCERTAIN|PAUSED)$/.test(error.message)) {
          throw desktopRequired();
        }
        throw error;
      }
      assertConnected();
      if (!reply || typeof reply.pdfBase64 !== 'string' || typeof reply.fontsReady !== 'boolean') {
        throw new Error('Desktop PDF renderer returned an invalid response');
      }
      return {
        buffer: Buffer.from(reply.pdfBase64, 'base64'),
        fontsReady: reply.fontsReady,
      };
    },
    cleanupSession: gate.cleanupSession,
    status,
    async accept(socket: WebSocket) {
      options.assertCurrent();
      if (attaching) throw Error('PLATFORM_CLIENT_ATTACHING');
      attaching = true;
      let rpc: ReturnType<typeof createHostPlatformRpc> | undefined;
      const deadline = setTimeout(() => socket.terminate(), 5000);
      deadline.unref();
      try {
        if (current) {
          if (current.socket.readyState !== WebSocket.CLOSED) throw Error('PLATFORM_CLIENT_ALREADY_ATTACHED');
        }
        rpc = createHostPlatformRpc(socket, { assertCurrent: options.assertCurrent,
          execute: async (operation: any) => {
            options.assertCurrent();
            if (operation?.method !== 'browser.uploadRoots' || typeof operation.sessionId !== 'string') throw Error('PLATFORM_OPERATION_INVALID');
            const roots = await options.uploadRoots?.(operation.sessionId) ?? [];
            options.assertCurrent(); return roots;
          },
        });
        const identity = await rpc.call({ method: 'identity', ownerId: options.ownerId }) as PlatformIdentity;
        options.assertCurrent();
        if (identity?.protocol !== 1 || !/^[a-zA-Z0-9-]{1,128}$/.test(identity.id)
          || !Number.isSafeInteger(identity.pid) || identity.pid <= 0 || socket.readyState !== WebSocket.OPEN)
          throw Error('PLATFORM_CLIENT_INVALID');
        const sshWindowRegistrationId = await readSshRegistration(identity.pid, identity.sshWindowRegistrationId)
          ? identity.sshWindowRegistrationId : undefined;
        options.assertCurrent();
        if (socket.readyState !== WebSocket.OPEN) throw Error('PLATFORM_CLIENT_INVALID');
        const selected = { ...identity, sshWindowRegistrationId, socket };
        process.kill(identity.pid, 0);
        const executor = { ...identity, call: rpc.call,
          canDetach: () => rpc!.call({ method: 'freeze' }),
          resume: () => rpc!.call({ method: 'resume' }),
        };
        if (current?.id === identity.id && current.pid === identity.pid) {
          gate.reconnect(executor, identity.frozen === true);
        } else {
          if (current) { await gate.retireLost(current); current = null; }
          if (socket.readyState !== WebSocket.OPEN) throw Error('PLATFORM_CLIENT_INVALID');
          gate.attach(executor);
        }
        current = selected;
        const disconnected = options.onExecutorAttach?.(identity);
        socket.once('close', () => {
          if (mediaHold?.socket === socket) mediaHold = undefined;
          disconnected?.();
          try { if (current === selected) gate.lost(selected); } catch { }
        });
      } catch (error) { rpc?.close(); socket.terminate(); throw error; }
      finally { clearTimeout(deadline); attaching = false; }
    },
    async control(action: string, identity: { id: string; pid: number }) {
      options.assertCurrent();
      if (action === 'status') return { ...status(), client: current && { id: current.id, pid: current.pid } };
      if (action === 'prepare') {
        if (mediaHold && current?.socket === mediaHold.socket && current.id === identity.id && current.pid === identity.pid)
          throw Error('PLATFORM_OPERATIONS_BUSY');
        return gate.prepare(identity);
      }
      if (action === 'cancel') { await gate.cancel(identity); return { resumed: true }; }
      throw Error('PLATFORM_CONTROL_INVALID');
    },
    close() { gate.close(); current?.socket.terminate(); current = null; },
  };
}
