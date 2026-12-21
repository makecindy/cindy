import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { mountPage } from '../../ui-page/harness';
import { YearRecapButton } from '../../../src/renderer/components/settings/usage/YearRecapButton';
import RecapStudio from '../../../src/renderer/components/settings/usage/RecapStudio';
import { buildYearRecaps } from '../../../src/renderer/components/settings/usage/yearRecap';
import { prepareYearRecap } from '../../../src/renderer/components/settings/usage/recapStory';
import { USAGE_DEVICE_ALL } from '../../../src/renderer/components/settings/usage/UsageDeviceSelect';
import type { UsageHistoryPayload } from '../../../src/renderer/hooks/useUsageHistory';
import { gzipTextToBase64 } from '../../../src/renderer/lib/gzipBase64';
import { useTranslation } from 'react-i18next';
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
function PlayerFixture({ preset }: { preset: string }) {
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const { t } = useTranslation();
  const history = sample(preset);
  const data = prepareYearRecap(buildYearRecaps(history)[0], history);
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger data-settings-search-action="Play the recap">{t('usageHistory.recap.watch', { year: data.year })}</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal grid place-items-center p-3">
        <Dialog.Content className="modal-panel max-h-full w-full max-w-[920px] overflow-auto p-4"
          onEscapeKeyDown={(event) => { if (focused) { event.preventDefault(); setFocused(false); } }}>
          <Dialog.Title>{t('usageHistory.recap.watch', { year: data.year })}</Dialog.Title>
          <Dialog.Description>{t('usageHistory.device.all')}</Dialog.Description>
          <Dialog.Close>{t('titleBar.close')}</Dialog.Close>
          <RecapStudio data={data} source={t('usageHistory.device.all')} exporting={() => undefined}
            focused={focused} setFocused={setFocused} />
        </Dialog.Content>
      </Dialog.Overlay>
    </Dialog.Portal>
  </Dialog.Root>;
}

const fixtureComputers = [
  { deviceId: 'desktop', name: 'This Mac', isSelf: true, platform: 'darwin' },
  { deviceId: 'notebook', name: 'Notebook', isSelf: false, platform: 'win32' },
].map((computer) => ({ ...computer, online: true, controlEnabled: true, remoteControlEnabled: true }));

async function fixtureRows(throughDay: string) {
  const modelRows = sample('default').modelDaily.map((row) => ({
    day: row.day, model: row.model, agentKind: row.agentKind,
    inputTokens: row.tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
  }));
  return { format: 'recap-usage-rows-v1', throughDay, rowsGz: await gzipTextToBase64(JSON.stringify({ modelRows })) };
}

void mountPage({
  host: () => ({
    deviceLink: {
      listDevices: async () => ({ devices: fixtureComputers }),
      invoke: async (_id: string, _channel: string, [throughDay]: [string]) => fixtureRows(throughDay),
    },
    maker: { usage: { getRecapRows: fixtureRows } },
  }),
  render: (ctx) => ctx.case === 'entry' ? (
    <div data-recap-entries className="flex flex-col items-center gap-6 p-3">
      <YearRecapButton owner="fixture" device={USAGE_DEVICE_ALL} gift={{ remember: () => {}, hide: () => {} }} />
      <YearRecapButton owner="fixture" device={USAGE_DEVICE_ALL} />
    </div>
  ) : ctx.case === 'consent' ? (
    <YearRecapButton owner="fixture" device={USAGE_DEVICE_ALL} />
  ) : <PlayerFixture preset={ctx.case} />,
});
