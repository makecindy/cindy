import {
  isModelSelectableForNewRoute,
  isOpenAiSubscriptionProvider,
  type Provider,
} from '@cindy/model-providers';
import { GHOST_PIPE_CALL_MAX_TOTAL_MS, type AccountTextReceipt } from '../../shared/ghost.js';
import type { GhostFormSpec } from '../../shared/ghostForm.js';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import type { UtilityTextRequestOptions } from '../utility-model/oneShotCandidatesCore.js';
import type { GhostHostedFormResult } from './formSlot.js';
import { AccountTextPickerError, runAccountText } from './pluginAccountText.js';

const HOST_LABEL_MAX_CHARS = 56;
const HOST_ALIAS_MAX_CHARS = 40;

export interface PluginAccountTextGhostRef {
  instanceKey?: string;
  dir?: string;
  approval?: unknown;
  enabled?: boolean;
  manifest: { name: string };
  iconDataUrl?: string;
}

export interface PluginAccountTextUsageRow {
  provider: string;
  providerId: string;
  accountId: string;
  status: string;
  plan?: { type?: string | null };
}

export interface PluginAccountTextEvaluationInfo {
  identity: string;
  label?: string;
}

export interface PluginAccountTextAdapterPorts {
  ownerScopeKey(): string;
  getGhost(ghostId: string): PluginAccountTextGhostRef | null;
  getLocale(): string;
  getProviders(): readonly Provider[];
  isProviderRouteMutationInProgress(providerId: string): boolean;
  isProviderModelRouteDisabled(providerId: string, modelId: string): boolean;
  readEvaluationSubscriptionUsage(providerId: string): Promise<{ accounts: readonly PluginAccountTextUsageRow[] }>;
  evaluationAccountInfo(providerId: string, accountId: string, model?: string): PluginAccountTextEvaluationInfo | undefined;
  readSubscriptionAccountName(provider: 'openai', accountId: string): string | undefined;
  requestForm(
    ghostId: string,
    spec: GhostFormSpec,
    options?: { callId?: string; signal?: AbortSignal },
  ): Promise<GhostHostedFormResult>;
  generate(prompt: string, options: UtilityTextRequestOptions & { providerId: string }): Promise<UtilityTextResult>;
  holdPipeCall?(ghostId: string, callId: string, budgetMs: number): void;
  releasePipeCall?(ghostId: string, callId: string): void;
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

function sanitizeDisplayText(raw: string): string {
  return raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function formatHostAccountDisplayLabel(params: {
  customAlias?: string;
  identityLabel?: string;
  planType?: string | null;
  chinese: boolean;
}): string {
  const alias = params.customAlias ? sanitizeDisplayText(params.customAlias) : '';
  if (alias) return alias.slice(0, HOST_ALIAS_MAX_CHARS);
  const raw = params.identityLabel ? sanitizeDisplayText(params.identityLabel) : '';
  const at = raw.indexOf('@');
  let base: string;
  if (at > 0 && at < raw.length - 1) {
    const local = raw.slice(0, at).trim();
    const domain = raw.slice(at + 1).trim();
    base = local.length > 1 && domain
      ? `${local[0]}•••@${domain}`
      : domain
        ? `•••@${domain}`
        : params.chinese ? 'OpenAI 账号' : 'OpenAI account';
  } else {
    base = params.chinese ? 'OpenAI 账号' : 'OpenAI account';
  }
  const plan = params.planType ? sanitizeDisplayText(params.planType) : '';
  const suffix = plan && !plan.includes('@') && plan.length <= 24 ? ` · ${plan}` : '';
  return `${base}${suffix}`.slice(0, HOST_LABEL_MAX_CHARS);
}

export function isSubscriptionAccountTextRouteAvailable(
  provider: Provider | undefined,
  modelId: string,
  ports: Pick<
    PluginAccountTextAdapterPorts,
    'isProviderRouteMutationInProgress' | 'isProviderModelRouteDisabled'
  >,
): provider is Provider {
  if (!provider || !isOpenAiSubscriptionProvider(provider) || !provider.agents.includes('codex')) return false;
  if (ports.isProviderRouteMutationInProgress(provider.id)) return false;
  if (ports.isProviderModelRouteDisabled(provider.id, modelId)) return false;
  const catalogModel = provider.models.codex?.find((item) => item.id === modelId);
  if (!catalogModel || !isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })) {
    return false;
  }
  const routing = provider.routing.codex;
  return Boolean(routing && !routing.disabled);
}

function mapDialogError(
  error: Extract<GhostHostedFormResult, { ok: false }>,
  chinese: boolean,
): AccountTextPickerError {
  if (error.errorCode === 'LIFECYCLE_INVALIDATED' || error.errorCode === 'PERMISSION_DENIED') {
    return new AccountTextPickerError(
      error.errorCode,
      chinese ? '账号或插件授权已变化，请重新发起请求。' : 'Account or plugin approval changed. Start a new request.',
    );
  }
  if (error.errorCode === 'CANCELLED') {
    return new AccountTextPickerError('CANCELLED', chinese ? '已取消，未发送任何请求。' : 'No request was sent.');
  }
  if (error.errorCode === 'BUSY') {
    return new AccountTextPickerError(
      'BUSY',
      chinese ? '已有其他弹窗等待操作，关闭后再试。' : 'Another dialog is already open. Try again after closing it.',
    );
  }
  if (error.reason === 'remote') {
    return new AccountTextPickerError(
      'UNAVAILABLE',
      chinese
        ? '远程插件调用不支持在本机选择账号，请到插件安装设备操作。'
        : 'Remote plugin calls cannot open the account picker on this computer. Run this on the device where the plugin is installed.',
    );
  }
  if (error.reason === 'unfocused') {
    return new AccountTextPickerError(
      'UNAVAILABLE',
      chinese
        ? '请先将 Cindy 窗口切到前台后再选择账号。'
        : 'Bring the Cindy window to the front before choosing an account.',
    );
  }
  return new AccountTextPickerError(
    'UNAVAILABLE',
    chinese
      ? '当前无法打开账号选择窗口，未发送任何请求。'
      : 'The account picker window is unavailable. No request was sent.',
  );
}

export function createPluginAccountTextAdapter(ports: PluginAccountTextAdapterPorts) {
  async function handle(
    ghostId: string,
    input: Record<string, unknown>,
    current: () => boolean,
    signal?: AbortSignal,
    onDispatching?: (active: boolean) => void,
  ): Promise<AccountTextReceipt> {
    const callId = typeof input.callId === 'string' && input.callId.length > 0 ? input.callId : undefined;
    const ghost = !signal?.aborted && current() ? ports.getGhost(ghostId) : null;
    const scope = ghost
      ? JSON.stringify([ports.ownerScopeKey(), ghostId, ghost.instanceKey ?? '', ghost.dir ?? '', ghost.approval ?? null])
      : undefined;
    const chinese = ports.getLocale().toLowerCase().startsWith('zh');
    let resolvedProviderLabel: string | undefined;
    const held = callId !== undefined && !signal?.aborted && current();
    if (held) ports.holdPipeCall?.(ghostId, callId, GHOST_PIPE_CALL_MAX_TOTAL_MS);
    try {
      return await runAccountText(input, {
        scope,
        current,
        signal,
        chinese,
        onDispatching,
        providerLabel: () => resolvedProviderLabel,
        list: async (providerId, modelId) => {
          const provider = ports.getProviders().find((item) => item.id === providerId);
          if (!isSubscriptionAccountTextRouteAvailable(provider, modelId, ports)) return null;
          resolvedProviderLabel = sanitizeDisplayText(provider.name) || undefined;
          const { accounts: rows } = await ports.readEvaluationSubscriptionUsage(providerId);
          const seenIdentities = new Set<string>();
          return rows.flatMap((row) => {
            if (row.provider !== 'openai' || row.status !== 'connected' || row.providerId !== providerId) return [];
            const info = ports.evaluationAccountInfo(providerId, row.accountId, modelId);
            if (!info || seenIdentities.has(info.identity)) return [];
            seenIdentities.add(info.identity);
            const label = formatHostAccountDisplayLabel({
              customAlias: ports.readSubscriptionAccountName('openai', row.accountId),
              identityLabel: info.label,
              planType: row.plan?.type,
              chinese,
            });
            return [{ identity: info.identity, accountId: row.accountId, label }];
          });
        },
        choose: async (spec, chooseSignal) => {
          const result = await ports.requestForm(
            ghostId,
            spec,
            { callId, signal: chooseSignal ?? signal },
          );
          if (!result.ok) {
            ports.log?.warn('plugin account_text picker unavailable', {
              ghostId,
              errorCode: result.errorCode,
              ...(result.reason ? { reason: result.reason } : {}),
            });
            throw mapDialogError(result, chinese);
          }
          return result.value;
        },
        generate: (prompt, options) => ports.generate(prompt, options),
      });
    } finally {
      if (held) ports.releasePipeCall?.(ghostId, callId);
    }
  }

  return { handle };
}
