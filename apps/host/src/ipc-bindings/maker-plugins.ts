import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { BotToolsetContext } from '../../../desktop/src/shared/botRemoteCapabilities.js';
import {
  parseGhostSetupInlineSubmitRequest,
  type GhostSetupInteractionBridge,
} from '../../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.js';
import { isManagedDialogueWorkspace } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import {
  createPluginRegistry,
  type PluginRegistry,
} from '../../../desktop/src/main/maker-host/plugins/index.js';
import { GLOBAL_PLUGIN_IDS } from '../../../desktop/src/main/maker-host/plugins/types.js';
import type {
  PluginEnableState,
  PluginListItem,
} from '../../../desktop/src/main/maker-host/plugins/plugin-registry.js';
import { getBotAuthorizationService } from '../../../desktop/src/main/maker-ipc/botAuthorizationService.js';
import { readCollabEnableState } from '../../../desktop/src/main/maker-ipc/collabProjectPolicy.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export type HostPluginRegistrySurface = Pick<
  PluginRegistry,
  | 'listPlugins'
  | 'getEnableState'
  | 'setEnabled'
  | 'clearEnabled'
  | 'setProjectEnabled'
  | 'clearProjectEnabled'
>;

export interface MakerPluginsDeps {
  getPluginRegistry?(): HostPluginRegistrySurface;
  isBotToolsetAvailable(input: BotToolsetContext & { toolsetId: string }): boolean;
  invalidatePiEnvironment(): void;
  refreshCodexMcpEnvironment(reason: string): Promise<{ codexMcpRefreshed: boolean }>;
  syncLiveSessionsMcp?(reason: string): Promise<unknown>;
  getGhostSetupInteractionBridge(): Pick<GhostSetupInteractionBridge, 'submitInline'> | null;
  isOwnerCurrent(ingress: HostIpcOwnerStamp): boolean;
  assertWritable(): void;
}

const PROJECT_OVERRIDE_FIELDS = {
  enabled: 'required',
  workingDir: 'required',
} as const satisfies ResultFields<{ enabled: boolean; workingDir: string }>;

const SIMPLE_OVERRIDE_FIELDS = {
  enabled: 'required',
} as const satisfies ResultFields<{ enabled: boolean }>;

const CODEX_MCP_REFRESH_FIELDS = {
  codexMcpRefreshed: 'required',
} as const satisfies ResultFields<{ codexMcpRefreshed: boolean }>;

const PLUGIN_ENABLE_STATE_FIELDS = {
  effectiveEnabled: 'required',
  productDefaultEnabled: 'required',
  projectOverride: 'optional',
  userOverride: 'optional',
  globalOverride: 'optional',
  collabWorkspaceKind: 'optional',
} as const satisfies ResultFields<PluginEnableState>;

const PLUGIN_LIST_ITEM_FIELDS = {
  id: 'required',
  name: 'required',
  description: 'required',
  source: 'required',
  essential: 'required',
  effectiveEnabled: 'required',
  productDefaultEnabled: 'required',
  projectOverride: 'optional',
  userOverride: 'optional',
  globalOverride: 'optional',
  available: 'optional',
} as const satisfies ResultFields<PluginListItem & { available?: boolean }>;

export const MAKER_PLUGINS_RESULT_FIELDS: HostIpcResultFields = {
  'maker:plugins:clear-enabled': {
    result: CODEX_MCP_REFRESH_FIELDS,
  },
  'maker:plugins:get-state': {
    result: PLUGIN_ENABLE_STATE_FIELDS,
    'result.projectOverride': PROJECT_OVERRIDE_FIELDS,
    'result.userOverride': SIMPLE_OVERRIDE_FIELDS,
    'result.globalOverride': SIMPLE_OVERRIDE_FIELDS,
  },
  'maker:plugins:list': {
    'result[]': PLUGIN_LIST_ITEM_FIELDS,
    'result[].projectOverride': PROJECT_OVERRIDE_FIELDS,
    'result[].userOverride': SIMPLE_OVERRIDE_FIELDS,
    'result[].globalOverride': SIMPLE_OVERRIDE_FIELDS,
  },
  'maker:plugins:set-enabled': {
    result: CODEX_MCP_REFRESH_FIELDS,
  },
};

export function makerPluginsIpcBindings(
  deps: MakerPluginsDeps,
): Record<string, HostIpcBinding> {
  const registry = () => (deps.getPluginRegistry ? deps.getPluginRegistry() : createPluginRegistry());
  const requireWritableOwner = (owner: HostIpcOwnerStamp) => () => {
    if (!deps.isOwnerCurrent(owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    deps.assertWritable();
  };

  const refreshGlobalToolEnvironments = async (
    id: string,
    ingressOwner: HostIpcOwnerStamp,
  ): Promise<{ codexMcpRefreshed: boolean }> => {
    if (!GLOBAL_PLUGIN_IDS.has(id) && id !== 'browser') {
      if (deps.isOwnerCurrent(ingressOwner)) {
        await deps.syncLiveSessionsMcp?.('builtin-plugin').catch(() => {});
      }
      return { codexMcpRefreshed: true };
    }
    if (!deps.isOwnerCurrent(ingressOwner)) {
      return { codexMcpRefreshed: false };
    }
    deps.invalidatePiEnvironment();
    const refreshed = await deps.refreshCodexMcpEnvironment('Codex Browser capability routing changed');
    if (deps.isOwnerCurrent(ingressOwner)) {
      await deps.syncLiveSessionsMcp?.('builtin-plugin').catch(() => {});
    }
    return refreshed;
  };

  return {
    'maker:plugin-setup:submit-inline': async ([raw]) => {
      deps.assertWritable();
      const request = parseGhostSetupInlineSubmitRequest(raw);
      if (!request) {
        throwIpcError('INVALID_PARAMS', 'invalid plugin setup submission');
      }
      const { requestId, ...submit } = request;
      const bridge = deps.getGhostSetupInteractionBridge();
      const acceptedByBridge = bridge?.submitInline(requestId, submit) === true;
      if (!acceptedByBridge && !(await getBotAuthorizationService()?.submit(requestId, submit))) {
        throwIpcError('INVALID_PARAMS', 'plugin setup interaction is not pending');
      }
      return undefined;
    },

    'maker:plugins:clear-enabled': async ([rawId], ctx) => {
      const assertWritable = requireWritableOwner(ctx.owner);
      assertWritable();
      const id = rawId as string;
      const ok = await registry().clearEnabled(id, { assertWritable });
      if (!ok) {
        throwIpcError('PERMISSION_DENIED', `Cannot modify essential plugin: ${id}`);
      }
      return refreshGlobalToolEnvironments(id, ctx.owner);
    },

    'maker:plugins:clear-project-enabled': async ([rawWorkingDir, rawId], ctx) => {
      const assertWritable = requireWritableOwner(ctx.owner);
      assertWritable();
      const workingDir = rawWorkingDir as string;
      const id = rawId as string;
      const ok = await registry().clearProjectEnabled(id, workingDir, {
        assertWritable,
      });
      if (!ok) {
        throwIpcError('PERMISSION_DENIED', `Cannot modify essential plugin: ${id}`);
      }
      if (GLOBAL_PLUGIN_IDS.has(id)) await refreshGlobalToolEnvironments(id, ctx.owner);
      else if (deps.isOwnerCurrent(ctx.owner)) await deps.syncLiveSessionsMcp?.('project-plugin-policy').catch(() => {});
      return undefined;
    },

    'maker:plugins:get-state': async ([rawId, rawWorkingDir, rawWorkspaceKind]) => {
      const id = rawId as string;
      return readCollabEnableState(
        id,
        rawWorkingDir ?? undefined,
        rawWorkspaceKind ?? undefined,
        (pluginId, dir) => registry().getEnableState(pluginId, dir),
        isManagedDialogueWorkspace,
      );
    },

    'maker:plugins:list': async ([rawWorkingDir, rawIncludeHidden, rawBotContext]) => {
      const wd = typeof rawWorkingDir === 'string' ? rawWorkingDir : undefined;
      const includeHidden = rawIncludeHidden === true;
      const items = await registry().listPlugins(wd, includeHidden);
      if (rawBotContext === undefined) return items;
      const botContext = rawBotContext as {
        botId: string;
        agentKind: 'claude-code' | 'codex' | 'pi';
        remoteHostId?: string | null;
      };
      return items.map((item) => ({
        ...item,
        available:
          item.effectiveEnabled
          && deps.isBotToolsetAvailable({
            botId: botContext.botId,
            agentKind: botContext.agentKind,
            ...(botContext.remoteHostId !== undefined ? { remoteHostId: botContext.remoteHostId } : {}),
            workingDir: wd ?? '',
            toolsetId: item.id,
          }),
      }));
    },

    'maker:plugins:set-enabled': async ([rawId, rawEnabled], ctx) => {
      const assertWritable = requireWritableOwner(ctx.owner);
      assertWritable();
      const id = rawId as string;
      const enabled = rawEnabled as boolean;
      const ok = await registry().setEnabled(id, enabled, { assertWritable });
      if (!ok) {
        throwIpcError('PERMISSION_DENIED', `Cannot modify essential plugin: ${id}`);
      }
      return refreshGlobalToolEnvironments(id, ctx.owner);
    },

    'maker:plugins:set-project-enabled': async ([rawWorkingDir, rawId, rawEnabled], ctx) => {
      const assertWritable = requireWritableOwner(ctx.owner);
      assertWritable();
      const workingDir = rawWorkingDir as string;
      const id = rawId as string;
      const enabled = rawEnabled as boolean;
      const ok = await registry().setProjectEnabled(id, workingDir, enabled, {
        assertWritable,
      });
      if (!ok) {
        throwIpcError('PERMISSION_DENIED', `Cannot modify essential plugin: ${id}`);
      }
      if (GLOBAL_PLUGIN_IDS.has(id)) await refreshGlobalToolEnvironments(id, ctx.owner);
      else if (deps.isOwnerCurrent(ctx.owner)) await deps.syncLiveSessionsMcp?.('project-plugin-policy').catch(() => {});
      return undefined;
    },
  };
}
