import { and, eq } from 'drizzle-orm';
import { readPluginSessionInstallationKey } from '../../../desktop/src/main/cindy-brain/pluginSessionInstallationKey.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { finalizePlainPreview } from '../../../desktop/src/main/localDb/mapper.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import {
  createPluginTaskService, PluginTaskError, type PluginPageBinding,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import {
  createPluginTaskStore, openPluginPageSession, updatePluginPageSession,
} from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import type { AppServerConfig } from '../../../desktop/src/main/mcp-apps/connection.js';
import { createPluginSessionPages, type PluginSessionPageOptions, type PluginSessionPagePorts } from '../../../desktop/src/main/mcp-apps/pluginSessionCore.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginPageTaskView, PluginTaskRequest } from '../../../desktop/src/shared/pluginTasks.js';

export type PluginPageRequest = Extract<PluginTaskRequest, { kind: 'createPage' | 'updatePage' }>;

export interface HostPluginPagePorts {
  resolve(pluginId: string, viewId: string): PluginPageBinding;
  sessionCreated(id: string): void;
  sessionPatched(id: string, patch: Record<string, unknown>): void;
}

export function createHostPluginPageViews(input: {
  getGhost(id: string): InstalledGhost | null;
  ledgerPath: string;
  readHostUi: PluginSessionPagePorts['readHostUi'];
  currentOwner(): CurrentDbClientSnapshot | undefined;
  revision(config: AppServerConfig): string;
}) {
  const ledger = new PluginMarketLedger(input.ledgerPath);
  const pages = createPluginSessionPages({
    findGhost: id => input.getGhost(id),
    sourceKey: ghost => readPluginSessionInstallationKey(ghost, () => ledger),
    readHostUi: id => input.readHostUi(id),
  });
  return {
    resolve(pluginId: string, viewId: string): PluginPageBinding {
      const { entry, sourceKey } = pages.requireView(pluginId, viewId);
      return { viewId, name: entry.config.plugin!.title, sourceKey };
    },
    bind: (sessionId: string, options?: Pick<PluginSessionPageOptions, 'sharedGuest' | 'assertViewer'>) =>
      pages.bind(sessionId, { currentOwner: input.currentOwner, revision: input.revision, ...options }),
  };
}

function unsupported(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This task operation is unavailable on this Host');
}

export function preparePluginPageTask(input: {
  pluginId: string;
  request: PluginPageRequest;
  client: DbClient;
  check(): void;
  pages: HostPluginPagePorts;
}) {
  const { pluginId, request, client, check, pages } = input;
  if (request.kind === 'updatePage' && request.unread === true) {
    throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Marking plugin pages unread is unavailable on this Host');
  }
  const service = createPluginTaskService({
    store: createPluginTaskStore(client),
    assertCurrent: () => check(),
    assertAuthorized(id) {
      check();
      if (id !== pluginId) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin changed');
    },
    readPermissionMode: unsupported,
    readModelPreference: unsupported,
    resolveRoute: unsupported,
    readSession: unsupported,
    readLiveSession: unsupported,
    createSession: unsupported,
    dispatch: unsupported,
    inspect: unsupported,
    cancel: unsupported,
    resolvePage(id, viewId) {
      check();
      const binding = pages.resolve(id, viewId);
      check();
      return binding;
    },
    async readPage(taskId) {
      check();
      const [row] = await client.drizzle.select({ title: sessions.title, status: sessions.status })
        .from(sessions).where(and(eq(sessions.id, taskId), eq(sessions.source, 'plugin-page'))).limit(1);
      check();
      return !row || row.status === 'deleted' ? null : { taskId, ...row, status: row.status };
    },
    async createPage(receipt, title, assertAllowed) {
      await openPluginPageSession(client, receipt, title, () => {
        check();
        assertAllowed();
      });
      check();
      pages.sessionCreated(receipt.id);
    },
    async updatePage(taskId, { unread, ...patch }, assertAllowed, owner) {
      if (unread) unsupported();
      const { lastActivityAt, updatedAt } = await updatePluginPageSession(client, taskId, patch, () => {
        check();
        assertAllowed();
      }, owner);
      check();
      const displayPatch = {
        ...(lastActivityAt !== undefined && updatedAt !== undefined && {
          lastActivityAt: new Date(lastActivityAt).toISOString(),
          updatedAt: new Date(updatedAt).toISOString(),
        }),
        ...(patch.title !== undefined && { title: patch.title }),
        ...(patch.preview !== undefined && { preview: finalizePlainPreview(patch.preview, null) }),
        ...(patch.hoverText !== undefined && { pluginPageHoverText: patch.hoverText }),
        ...(patch.phase !== undefined && { pluginPageActivityPhase: patch.phase }),
      };
      if (Object.keys(displayPatch).length > 0) pages.sessionPatched(taskId, displayPatch);
    },
  });
  return async (): Promise<PluginPageTaskView> => {
    check();
    const result = request.kind === 'createPage'
      ? await service.createPage(pluginId, request)
      : await service.updatePage(pluginId, request);
    check();
    return result;
  };
}
