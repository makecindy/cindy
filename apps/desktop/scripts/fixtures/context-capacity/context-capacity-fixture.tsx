import { mountPage, subscription, forbid } from '../../ui-page/harness';
import { PluginEngineUsageChip } from '../../../src/renderer/components/status/PluginEngineUsageChip';
import { ContextCapacityRing } from '../../../src/renderer/components/status/ContextCapacityRing';

let sessionBudget: number | null = null;

mountPage({
  route: '/cc-agent/fixture-session',
  host: (ctx) => ({
    localDb: {
      sessions: {
        update: async (_id: string, patch: { contextWindowBudget?: number | null }) => {
          if ('contextWindowBudget' in patch) sessionBudget = patch.contextWindowBudget ?? null;
          return { ok: true, data: { id: 'fixture-session' } };
        },
      },
    },
    deviceLink: {
      invoke: async (device: string, channel: string, [key, task]: [string, { sessionId?: string }?]) => {
        if (device !== 'quota-host' || channel !== 'maker:get-plugin-engine-usage' || key !== 'example:acp') return null;
        return { updatedAt: Date.now(), windows: [{
          label: 'Gemini', remainingPercent: task?.sessionId === 'fixture-session' ? 98 : 66,
        }] };
      },
    },
    maker: {
      getPluginEngineUsage: async () => {
        const updatedAt = Date.now();
        if (ctx.data.usage === 'balance') return { updatedAt, balances: [{ currency: 'CNY', amount: '0.00' }] };
        if (ctx.data.usage === 'quotas') return { updatedAt, windows: [
          { label: 'Gemini · 5h', remainingPercent: 82, resetsAt: updatedAt + 3_600_000 },
          { label: 'Claude/GPT · weekly', remainingPercent: 0, resetsAt: updatedAt + 6 * 86_400_000 },
          { label: 'Archive · weekly', remainingPercent: 91, resetsAt: updatedAt - 60_000 },
        ] };
        return null;
      },
      getContextBreakdown: async () =>
        ctx.data.breakdown
          ? {
              sessionId: 'fixture-session',
              reportedContextTokens: 250_240,
              reportedContextWindow: 272_000,
              estimatedVisibleTokens: 196_240,
              totalBasisTokens: 250_240,
              messageCount: 18,
              categories: [
                { key: 'user', estimatedTokens: 18_400, share: 0.0735, itemCount: 5 },
                { key: 'assistant', estimatedTokens: 42_600, share: 0.1702, itemCount: 5 },
                { key: 'tools', estimatedTokens: 112_840, share: 0.4509, itemCount: 6 },
                { key: 'media', estimatedTokens: 22_400, share: 0.0895, itemCount: 2 },
                { key: 'unattributed', estimatedTokens: 54_000, share: 0.2158, itemCount: 1 },
              ],
              topItems: [
                {
                  clientId: 'msg-tool-1',
                  category: 'tools',
                  role: 'tool_result',
                  label: 'Bash',
                  preview: 'pnpm test --run — 144 test files passed, 1607 tests passed...',
                  estimatedTokens: 64_200,
                  share: 0.2566,
                  createdAt: 1700000500000,
                  truncated: true,
                },
                {
                  clientId: 'msg-tool-2',
                  category: 'tools',
                  role: 'tool_result',
                  label: 'Read',
                  preview: 'apps/desktop/src/renderer/components/chat/MessageStream.tsx',
                  estimatedTokens: 38_400,
                  share: 0.1535,
                  createdAt: 1700000400000,
                },
                {
                  clientId: 'msg-media-1',
                  category: 'media',
                  role: 'tool_result',
                  label: 'Screenshot',
                  preview: '桌面窗口截图（cindy_process_media）',
                  estimatedTokens: 22_400,
                  share: 0.0895,
                  createdAt: 1700000300000,
                  mediaCount: 2,
                },
                {
                  clientId: 'msg-asst-1',
                  category: 'assistant',
                  role: 'assistant',
                  label: 'Assistant',
                  preview: '已定位到 ContextCapacityRing 浮层的三处样式和跳转锚点问题...',
                  estimatedTokens: 19_800,
                  share: 0.0791,
                  createdAt: 1700000200000,
                },
              ],
              hasTruncatedToolResults: true,
              hasContextRebuild: true,
              computedAt: Date.now(),
            }
          : null,
      getSessionContextWindowBounds: async () => {
        if (ctx.data.unknown) return null;
        if (ctx.data.claude) {
          return {
            providerId: 'xd',
            defaultWindow: 400_000,
            maxWindow: 1_000_000,
            modelLimit: null,
            budget: sessionBudget,
            budgetCustomized: sessionBudget !== null,
            defaultEffectiveWindow: 400_000,
            maxEffectiveWindow: 1_000_000,
          };
        }
        return {
          providerId: 'xd',
          defaultWindow: 272_000,
          maxWindow: 1_050_000,
          modelLimit: ctx.data.shared ? 272_000 : null,
          budget: sessionBudget,
          budgetCustomized: sessionBudget !== null,
          defaultEffectiveWindow: 272_000,
          maxEffectiveWindow: 1_050_000,
        };
      },
      setContextWindowBudget: async (_sessionId: string, budget: number | null) => {
        sessionBudget = budget;
      },
      getModelContextLimit: async (target: { agentDeviceId?: string }) => ({
        limit: ctx.data.received && target.agentDeviceId === 'share:team' ? 600_000 : null,
        isCustomized: Boolean(ctx.data.received),
        ...(ctx.data.claude || ctx.data.received
          ? { compaction: { pct: 90, isCustomized: false } }
          : {
              codexContext: {
                contextWindow: ctx.data.shared ? 536_000 : 272_000,
                usableContextWindow: ctx.data.shared ? 509_200 : 258_400,
                autoCompactTokenLimit: ctx.data.shared ? 482_400 : 244_800,
                pendingApply: false,
              },
            }),
      }),
      onProvidersChanged: subscription('providersChanged'),
      usage: {
        getModelPricing: async () => ({
          xd: {
            'fixture-model': {
              providerId: 'xd',
              modelId: 'fixture-model',
              currency: 'USD',
              source: 'gateway',
              approximate: false,
              inputPerMtok: 10,
              outputPerMtok: 30,
              inputTokenPriceBands: [
                { minInputTokens: 0, maxInputTokens: 512_000, inputPerMtok: 10 },
                { minInputTokens: 512_000, inputPerMtok: 20 },
              ],
            },
            'claude-opus-4-6': {
              providerId: 'xd',
              modelId: 'claude-opus-4-6',
              currency: 'USD',
              source: 'gateway',
              approximate: false,
              inputPerMtok: 5,
              outputPerMtok: 25,
            },
          },
        }),
        getReferenceModelPricing: async () => null,
        onModelPricingChanged: subscription('pricingChanged'),
        onReferenceModelPricingChanged: subscription('referencePricingChanged'),
      },
    },
  }),
  render: (ctx) => (
    <div className="flex h-screen items-end justify-end bg-content-area p-6">
      <div className="flex items-center gap-3" data-testid="context-footer">
        {Boolean(ctx.data.usage) && <PluginEngineUsageChip engineKey="example:acp"
          name={ctx.data.usage === 'balance' ? 'DeepSeek Harness' : 'Antigravity'}
          deviceId={ctx.data.usage === 'remote' ? 'quota-host' : null} sessionId="fixture-session" running={false} />}
        <ContextCapacityRing
          reportedOnly={Boolean(ctx.data.usage || ctx.data.pluginCompaction)}
          sessionId="fixture-session"
          providerId={ctx.data.pluginCompaction ? 'acp-plugin:example:cli' : 'xd'}
          agentDeviceId={ctx.data.shared ? 'share:team' : undefined}
          providers={ctx.data.shared ? { providers: [{
            id: 'xd', name: 'Shared', source: 'user', agents: ['codex', 'claude-code'], auth: { method: 'apiKey' }, routing: {},
            models: { 'claude-code': [{
              id: 'fixture-model', name: 'Shared model', contextWindow: 1_000_000,
              contextWindowVerified: true, efforts: [], defaultEffort: null,
            }], codex: [{
              id: 'fixture-model', name: 'Shared model', contextWindow: 272_000, contextWindowMax: 1_050_000,
              contextWindowOverride: 536_000, contextWindowVerified: true, efforts: [], defaultEffort: null,
            }] },
          }] } : undefined}
          model={ctx.data.pluginCompaction ? 'fixture-1m-model' : ctx.data.unknown ? 'unknown' : ctx.data.claude ? 'claude-opus-4-6' : 'fixture-model'}
          vendorKey={ctx.data.codex ? 'codex' : 'cc'}
          contextTokens={ctx.data.pluginCompaction ? 480_000 : ctx.data.received ? 120_000 : ctx.data.shared ? 64_320 : ctx.data.claude ? 160_000 : ctx.data.high ? 250_240 : 32_640}
          sdkContextWindow={ctx.data.pluginCompaction ? 1_048_576 : ctx.data.received || ctx.data.usage === 'missing' ? 0 : ctx.data.shared ? 509_200 : ctx.data.claude ? 400_000 : 272_000}
          autoCompactThreshold={ctx.data.pluginCompaction === 'reported' ? 524_288 : undefined}
          observedAutoCompactThreshold={
            ctx.data.pluginCompaction === 'observed'
              ? { tokens: 524_288, contextWindow: 1_048_576, model: 'fixture-1m-model' }
              : undefined
          }
          disabled={ctx.data.readOnly === true}
          onCompact={!ctx.data.usage && !ctx.data.codex && !ctx.data.readOnly ? forbid('compact') : undefined}
        />
      </div>
    </div>
  ),
});
