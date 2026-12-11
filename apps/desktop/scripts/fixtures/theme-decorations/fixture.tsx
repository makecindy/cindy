import { useEffect, useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { themeService } from '@/themes/theme-service';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import { ExtraDirsButton } from '@/components/new-chat/ExtraDirsButton';
import { InlinePlanCard } from '@/components/chat/TodoListCard';
import { EffortSlider } from '@/components/ui/effort-slider';
import type { Effort } from '@/lib/userPreferences.types';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Slider } from '@/components/ui/slider';
import { UnderlineTabs } from '@/components/ui/underline-tabs';
import { ChatBubble } from '@/components/chat/ChatBubble';
import { SendButton } from '@/components/new-chat/SendButton';
import { CindyDeviceRow } from '@/features/bots/CindyDeviceRow';
import { RunningIndicator } from '@/features/cc-agent/RunningIndicator';
import { InkStatusText } from '@/features/cc-agent/InkStatusText';
import { ThemeProgressArt } from '@/components/ui/ThemeProgressArt';
import { UsageHeatmap } from '@/components/new-chat/UsageHeatmap';
import { UsageSeriesBars } from '@/components/settings/usage/UsageTokenBars';
import { UsageStatRow } from '@/components/settings/usage/UsageStatRow';
import '@/components/settings/usage/usageCharts.css';

const noop = () => {};
const box: [number, number, number, number] = [0, 0, 24, 24];
const path = (d: string) => ({ viewBox: box, paths: [d] });
const line = path('M1 12 Q7 7 14 12 T23 10');
const loop = path('M12 2 Q22 1 22 12 T12 22 Q1 23 2 12 T12 2Z');
const face = { viewBox: box, fills: loop.paths, texture: 'watercolor' as const };
const frame = { ...path('M2 2 Q12 2.8 22 2 L22 22 Q12 21 2 22Z'), slice: 4 };
const device = {
  key: 'design', label: 'Notebook', deviceName: 'Notebook', online: true, unread: false, route: '/design',
  bot: { id: 'design', name: 'Design review', deviceId: 'review', deviceName: 'Notebook',
    avatar: 'D', avatarColor: 'blue', description: '', preview: '', activityAt: 0, sessionId: null, online: true },
};
const daily = Array.from({ length: 28 }, (_, i) => ({
  day: `2026-05-${String(i + 1).padStart(2, '0')}`, key: 'local', tokens: 200 + ((i * 931) % 4200),
}));
const days = daily.map(({ day, tokens }) => ({
  day, tokens, money: { amount: 0, currency: 'USD' as const, approximate: false, kind: 'actual-cost' as const },
}));
const tabs = [{ value: 'activity', label: 'Activity' }, { value: 'appearance', label: 'Appearance' }];

function Fixture({ detail }: { detail: boolean }) {
  const [effort, setEffort] = useState<Effort>('medium');
  const [confirmed, setConfirmed] = useState(false);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('activity');
  const [selected, setSelected] = useState(true);
  useEffect(() => {
    const previous = themeService.getCurrentTheme()!;
    themeService.applyTheme({ ...previous, decorations: {
      row: { selected: { ...frame, placement: 'frame', color: 'text-secondary' } },
      controls: { checkboxCheck: path('M3 12 Q7 15 9 19 L22 4'), switchThumb: loop,
        sliderThumb: loop, sliderTrack: line, sliderFill: { ...line, redraw: [path('M1 10 Q12 14 23 11')] },
        switchFill: face, sendButton: face, tabUnderline: line, toolbarCircle: loop, sliderTick: line,
        checkboxCircle: loop, circleCheck: line, segmentedSelection: loop, sendRing: { ...loop, redraw: [line] } },
      marks: { planDivider: line, planDone: loop, planActive: loop },
      chat: { userBubble: frame, planCard: frame, planStep: frame }, usage: { style: 'watercolor' }, progress: { plan: loop },
    } });
    return () => themeService.applyTheme(previous);
  }, []);
  if (detail) return <main className="mx-auto flex max-w-lg flex-col gap-6 p-6 text-foreground">
    <SegmentedControl value={tab} onValueChange={setTab} options={tabs} aria-label="View" />
    <EffortSlider stops={['low', 'medium', 'high']} value={effort} labelOf={v => v} onChange={setEffort} endLabels="always" />
    <div className="flex items-center gap-3">
      <ExtraDirsButton open={open} onOpenChange={setOpen} extraDirsCount={confirmed ? 1 : 0}
        hasReferenceDirs={false} confirmedChoice={confirmed} panel={<button onClick={() => {
          setConfirmed(true); setOpen(false);
        }}>Use this folder</button>} />
      <SendButton isStreaming disabled={false} onClick={noop} />
    </div>
    <InlinePlanCard todos={[{ content: 'Read the report', status: 'completed' },
      { content: 'Revise the chart', status: 'in_progress' }, { content: 'Share the result', status: 'pending' }]} />
  </main>;
  return <main className="mx-auto flex max-w-2xl flex-col gap-4 p-6 text-foreground">
    <CindyDeviceRow current={device} options={[device]} selected={selected} status="idle"
      subtitle="Review this draft" timestamp="10:15" onOpen={() => setSelected(!selected)} onSelect={noop} />
    <UnderlineTabs value={tab} onValueChange={setTab} items={tabs} aria-label="Review settings" />
    <div className="grid grid-cols-2 items-center gap-4">
      <label className="flex items-center gap-2"><Checkbox defaultChecked /> Show labels</label>
      <label className="flex items-center gap-2"><Switch defaultChecked /> Motion</label>
    </div>
    <Slider aria-label="Intensity" defaultValue={[40]} />
    <ChatBubble speaker="user">Please review the weekly chart.</ChatBubble>
    <div className="flex items-center gap-2">
      <RunningIndicator variant="ink" phase="writing" reducedMotion />
      <InkStatusText text="writing" still={false} done={false} />
      <span className="ml-auto size-6"><ThemeProgressArt role="plan" value={0.65} color="currentColor" /></span>
      <SendButton disabled={false} onClick={noop} />
    </div>
    <section className="usage-history-paper usage-history-charts">
      <div className="usage-paper-card"><UsageStatRow rangeLabel="May" summary={{ todayTokens: 1600,
        last30DaysTokens: 24000, streak: { current: 4, longest: 9 }, cacheHitRate: 0.7, modelCount: 2 }} /></div>
      <UsageHeatmap metric="tokens" days={days} windowDays={90} todayKey="2026-05-28" />
      <UsageSeriesBars daily={daily} order={['local']} labelOf={() => 'Local'} todayKey="2026-05-28" />
    </section>
  </main>;
}

void mountPage({ render: ctx => <Fixture detail={ctx.case === 'composer'} /> });
