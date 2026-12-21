import {
  beginProvidersRefresh,
  commitProvidersSnapshot,
  type ProvidersSnapshot,
} from '../../../src/renderer/lib/providersSnapshotStore';
import { mountPage } from '../../ui-page/harness';
import { YearRecapButton } from '../../../src/renderer/components/settings/usage/YearRecapButton';
import { USAGE_DEVICE_ALL } from '../../../src/renderer/components/settings/usage/UsageDeviceSelect';
import type { UsageHistoryPayload } from '../../../src/renderer/hooks/useUsageHistory';
import { zeroUsageMoney } from '../../../src/shared/regionalMoney';

function sample(preset: string): UsageHistoryPayload {
  const sparse = preset === 'three-days' || preset === 'dates-only';
  const simple = preset === 'summary' || preset === 'dates-only';
  const solo = preset === 'first-day';
  const growth = preset === 'growth';
  const money = zeroUsageMoney();
  const modelDaily: UsageHistoryPayload['modelDaily'] = [];
  const days = Array.from({ length: solo ? 1 : sparse ? 3 : growth ? 11 : 84 }, (_, i) => {
    const day = new Date(Date.UTC(2026, sparse ? i * 4 : 6, i + 1)).toISOString().slice(0, 10);
    let tokens = 0;
    const rising = growth
      ? [4_000_000 + i * 400_000, 800_000 + i * i * 92_000, 200_000 + i * 180_000]
      : null;
    for (let j = 0; j < (solo ? 1 : sparse ? 2 : (rising?.length ?? 13)); j++) {
      const n = rising?.[j] ?? Math.round((2000000 * (1 + Math.sin(i / 5 + j * 2))) / (j + 1));
      tokens += n;
      if (!simple)
        modelDaily.push({
          day,
          model: 'test-' + j,
          modelLabel: solo ? 'Example Multilingual Long Context Pro 12.4' : 'Model ' + (j + 1),
          agentKind: sparse ? 'codex' : (['codex', 'claude-code', 'pi'] as const)[j % 3],
          tokens: n,
          money,
          apiMoney: money,
          subscriptionEstimateMoney: money,
        });
    }
    return { day, money, tokens };
  });
  return {
    days,
    modelDaily,
    models: [],
    providersByYear: preset === 'workbench' ? { 2026: { count: 6, partial: false } } : undefined,
    activeComputersByYear: { 2026: solo || sparse ? 1 : 3 },
    generatedAt: Date.UTC(2026, 10, 1),
    todayKey: solo || growth ? days.at(-1)!.day : '2026-11-01',
    stale: simple,
    streak: { current: 0, longest: days.length },
    totals: {
      today: money,
      last30Days: money,
      last30DaysWithEstimatedValue: money,
      last30DaysEstimatedValue: money,
      todayTokens: 0,
      last30DaysTokens: 0,
    },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
  };
}
void mountPage({
  host: ({ case: preset }) => {
    const snapshot = {
      dataOwnerId: null,
      ownerGeneration: 0,
      providerOrder: [],
      providers:
        preset === 'workbench'
          ? [
              { id: 'openai', connected: true, subscriptionAccountKeys: ['one', 'two'] },
              {
                id: 'xai',
                connected: true,
                subscriptionAccount: { identity: 'sample@example.test' },
              },
              { id: 'local-api', connected: true },
            ]
          : [],
    } as ProvidersSnapshot;
    if (preset === 'workbench') commitProvidersSnapshot(beginProvidersRefresh(), snapshot);
    return {
      maker: {
        listProviders: async () => snapshot,
        listPluginEngines: async () =>
          preset === 'workbench'
            ? [
                {
                  providerId: 'acp-plugin:cindy-antigravity-acp:agy',
                  accounts: { methods: [] },
                  availability: { state: 'available' },
                },
              ]
            : [],
      },
      subscriptionAccounts: {
        command: async ({ providerId }: { providerId: string }) => ({
          providerId,
          accounts: ['three', 'four'].map((accountKey) => ({ accountKey, status: 'ready' })),
        }),
      },
    };
  },
  render: (ctx) =>
    ctx.case === 'entry' ? (
      <div data-recap-entries className="flex flex-col items-center gap-6 p-3">
        <YearRecapButton
          history={sample('default')}
          device={USAGE_DEVICE_ALL}
          refreshing={false}
          gift={{ year: 2026, remember: () => {}, hide: () => {} }}
        />
        <YearRecapButton history={sample('first-day')} device={USAGE_DEVICE_ALL} refreshing={false} />
      </div>
    ) : ctx.case === 'consent' ? (
      <YearRecapButton history={sample('default')} device="notebook" refreshing={false} devices={[
        { deviceId: 'notebook', name: 'Notebook', isSelf: false, platform: 'darwin', syncedAt: 1, status: 'offline' },
      ]} />
    ) : (
      <YearRecapButton history={sample(ctx.case)} device={USAGE_DEVICE_ALL} refreshing={false} />
    ),
});
