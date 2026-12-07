import { describe, expect, it } from 'vitest';
import type { RemoteSchedule } from '@cindy/maker-shared/schedule-types';
import {
  applyCadenceToScheduleDraft,
  applyTimingPatchToSchedule,
  automationItemKey,
  buildValidatedAutomationWriteInput,
  countHostedAutomationsByStatus,
  createInitialAutomationFormState,
  deriveAutomationCadenceState,
  deriveAutomationExecutor,
  formatExecutorUptime,
  isHydratedScheduleFresh,
  mergeHydratedSchedule,
  selectHostedAutomations,
  type HostedAutomationItem,
} from '@/scheduler/automationsModel';

/**
 * Behavioral tests for the multi-computer automations model:
 * - Protects cross-computer filtering, search, status counting, and active-before-paused sorting.
 * - Protects in-place timing patch projection from live schedule events.
 * - Protects cadence preset round-tripping, invalid clock rejection, and preservation of
 *   non-preset `sourceIntervalMs` when editing unrelated fields (such as prompt/name).
 */

function makeSchedule(overrides: Partial<RemoteSchedule> & { id: string }): RemoteSchedule {
  return {
    name: overrides.id,
    prompt: 'Check build status',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    agentKind: 'claude-code',
    workspaceKind: 'dialogue',
    status: 'active',
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeHostedItem(
  deviceId: string,
  deviceName: string,
  schedule: RemoteSchedule,
  online = true,
): HostedAutomationItem {
  return {
    key: automationItemKey(deviceId, schedule.id),
    deviceId,
    deviceName,
    online,
    schedule,
  };
}

describe('automationsModel', () => {
  it('filters by computer, status, and query while sorting active/expired above paused by lastFiredAt desc', () => {
    const items: HostedAutomationItem[] = [
      makeHostedItem('mac', 'MacBook', makeSchedule({ id: 'paused-recent', name: 'Nightly', status: 'paused', lastFiredAt: 9_000 })),
      makeHostedItem('mac', 'MacBook', makeSchedule({ id: 'active-old', name: 'Morning PR', status: 'active', lastFiredAt: 2_000 })),
      makeHostedItem('win', 'Workstation', makeSchedule({ id: 'active-new', name: 'Release Watch', status: 'active', lastFiredAt: 5_000, workingDir: '/repo/cindy' })),
      makeHostedItem('win', 'Workstation', makeSchedule({ id: 'expired-mid', name: 'One-off', status: 'expired', lastFiredAt: 4_000 })),
    ];

    const allSorted = selectHostedAutomations({ items, deviceId: '', statusFilter: 'all', query: '' });
    expect(allSorted.map((item) => item.schedule.id)).toEqual([
      'active-new',
      'expired-mid',
      'active-old',
      'paused-recent',
    ]);

    expect(countHostedAutomationsByStatus(items, '')).toEqual({ all: 4, active: 3, paused: 1 });
    expect(countHostedAutomationsByStatus(items, 'mac')).toEqual({ all: 2, active: 1, paused: 1 });

    const pausedOnly = selectHostedAutomations({ items, deviceId: '', statusFilter: 'paused', query: '' });
    expect(pausedOnly.map((item) => item.schedule.id)).toEqual(['paused-recent']);

    const byDirectory = selectHostedAutomations({ items, deviceId: '', statusFilter: 'all', query: 'cindy' });
    expect(byDirectory.map((item) => item.schedule.id)).toEqual(['active-new']);

    const byDevice = selectHostedAutomations({ items, deviceId: 'mac', statusFilter: 'active', query: '' });
    expect(byDevice.map((item) => item.schedule.id)).toEqual(['active-old']);
  });

  it('overlays live timing patches without mutating unchanged schedules', () => {
    const original = makeSchedule({ id: 's1', lastFiredAt: 1_000, nextFireAt: 2_000 });
    expect(applyTimingPatchToSchedule(original, undefined)).toBe(original);
    expect(
      applyTimingPatchToSchedule(original, { scheduleId: 's1', lastFiredAt: 1_000, nextFireAt: 2_000 }),
    ).toBe(original);

    const patched = applyTimingPatchToSchedule(original, {
      scheduleId: 's1',
      lastFiredAt: 3_000,
      nextFireAt: 6_000,
    });
    expect(patched).not.toBe(original);
    expect(patched.lastFiredAt).toBe(3_000);
    expect(patched.nextFireAt).toBe(6_000);
  });

  it('derives cadence presets accurately and preserves exotic sourceIntervalMs when untouched', () => {
    expect(deriveAutomationCadenceState(makeSchedule({ id: 'daily', cronExpr: '30 8 * * *' }))).toMatchObject({
      preset: 'daily',
      clock: '08:30',
    });
    expect(deriveAutomationCadenceState(makeSchedule({ id: 'weekdays', cronExpr: '0 9 * * 1-5' }))).toMatchObject({
      preset: 'weekdays',
      clock: '09:00',
    });
    expect(deriveAutomationCadenceState(makeSchedule({ id: 'manual', manual: true }))).toMatchObject({
      preset: 'manual',
    });
    expect(deriveAutomationCadenceState(makeSchedule({ id: 'every15', intervalMs: 15 * 60_000 }))).toMatchObject({
      preset: 'interval',
      intervalMinutes: '15',
    });

    // 90-minute interval cannot be expressed by minute-slot picker -> falls back to custom
    // and must survive editing only the prompt when cadence wasn't touched.
    const exotic = makeSchedule({ id: 'exotic', intervalMs: 90 * 60_000, cronExpr: '0 */2 * * *' });
    const initial = createInitialAutomationFormState(exotic);
    expect(initial.cadence.preset).toBe('custom');

    const built = buildValidatedAutomationWriteInput({
      draft: { ...initial.draft, prompt: 'Updated prompt only' },
      cadence: initial.cadence,
      cadenceTouched: false,
      invalidClockMessage: 'Invalid time',
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.intervalMs).toBe(90 * 60_000);
      expect(built.payload.prompt).toBe('Updated prompt only');
    }
  });

  it('validates daily/weekdays clock format and builds clean payloads for interval and manual modes', () => {
    const initial = createInitialAutomationFormState(null);
    const badClock = buildValidatedAutomationWriteInput({
      draft: { ...initial.draft, name: 'Morning', prompt: 'Check PRs' },
      cadence: { ...initial.cadence, preset: 'daily', clock: '25:99' },
      cadenceTouched: true,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(badClock).toEqual({ ok: false, message: 'Bad HH:MM' });

    const hourly = buildValidatedAutomationWriteInput({
      draft: { ...initial.draft, name: 'Hourly', prompt: 'Ping health' },
      cadence: { preset: 'interval', clock: '09:00', intervalMinutes: '60', cronExpr: '0 9 * * *' },
      cadenceTouched: true,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(hourly.ok).toBe(true);
    if (hourly.ok) {
      expect(hourly.payload.cronExpr).toBe('0 * * * *');
      expect(hourly.payload.intervalMs).toBe(3_600_000);
    }

    const manualDraft = applyCadenceToScheduleDraft(
      initial.draft,
      { preset: 'manual', clock: '09:00', intervalMinutes: '', cronExpr: '0 9 * * *' },
      true,
    );
    expect(manualDraft.runMode).toBe('manual');
  });

  // Basis: scale target is 1,000+ automations across computers with summaryOnly hydration.
  // Gap: prior tests only checked 4 items and did not exercise mergeHydratedSchedule.
  // Minimal failing input: 2,000 mixed-status items + summaryOnly item merged with hydrated prompt.
  // Tier: unit.
  it('ranks 2,000 cross-computer automations accurately and merges hydrated detail with live status/timings', () => {
    const bulk: HostedAutomationItem[] = Array.from({ length: 2_000 }, (_, i) => {
      const deviceId = i % 2 === 0 ? 'pc-1' : 'mac-2';
      const deviceName = i % 2 === 0 ? 'XD-PC' : 'MacBook';
      const paused = i % 4 === 0;
      return makeHostedItem(
        deviceId,
        deviceName,
        makeSchedule({
          id: `sched-${i}`,
          name: i === 1337 ? 'Target Needle PR #14134' : `PR #${i}`,
          prompt: undefined,
          summaryOnly: true,
          status: paused ? 'paused' : 'active',
          lastFiredAt: 10_000 + i,
        }),
      );
    });

    const sorted = selectHostedAutomations({ items: bulk, deviceId: '', statusFilter: 'all', query: '' });
    expect(sorted).toHaveLength(2_000);
    // Highest-recency active item comes first; lowest-recency paused item comes last.
    expect(sorted[0]!.schedule.id).toBe('sched-1999');
    expect(sorted[1_499]!.schedule.status).toBe('active');
    expect(sorted[1_500]!.schedule.status).toBe('paused');
    expect(sorted[1_999]!.schedule.id).toBe('sched-0');

    const hit = selectHostedAutomations({ items: bulk, deviceId: '', statusFilter: 'all', query: 'needle' });
    expect(hit.map((item) => item.schedule.id)).toEqual(['sched-1337']);

    const summaryItem = makeHostedItem(
      'pc-1',
      'XD-PC',
      makeSchedule({
        id: 's-live',
        prompt: undefined,
        summaryOnly: true,
        status: 'paused',
        lastFiredAt: 99_000,
        nextFireAt: 120_000,
      }),
    );
    const hydrated = makeSchedule({
      id: 's-live',
      prompt: 'Full hydrated prompt',
      status: 'active',
      lastFiredAt: 50_000,
      notify: { desktop: true },
    });
    const merged = mergeHydratedSchedule(summaryItem, hydrated);
    expect(merged.schedule.summaryOnly).toBeUndefined();
    expect(merged.schedule.prompt).toBe('Full hydrated prompt');
    expect(merged.schedule.notify).toEqual({ desktop: true });
    expect(merged.schedule.status).toBe('paused');
    expect(merged.schedule.lastFiredAt).toBe(99_000);
    expect(merged.schedule.nextFireAt).toBe(120_000);
  });

  // Basis: editing non-trigger fields of a one-shot automation (`recurring: false && !manual`)
  // must keep `recurring: false, manual: false` so active one-shots stay one-shot and expired
  // one-shots are not reactivated by the scheduler engine.
  // Gap: prior tests only exercised recurring and manual schedules.
  // Minimal failing input: one-shot schedule with daily-shaped cronExpr (`0 9 * * *`), edited name only.
  // Tier: unit.
  it('preserves one-shot recurring:false semantics until cadence is explicitly edited', () => {
    const oneShot = makeSchedule({
      id: 'once-1',
      name: 'One-off Release Reminder',
      cronExpr: '0 9 * * *',
      recurring: false,
      manual: false,
      status: 'expired',
      lastFiredAt: 5_000,
    });
    const initial = createInitialAutomationFormState(oneShot);
    expect(initial.cadence.preset).toBe('custom');
    expect(initial.cadence.preserveOneShot).toBe(true);

    // Renaming only (cadenceTouched = false) must keep recurring: false, manual: false.
    const untouched = buildValidatedAutomationWriteInput({
      draft: { ...initial.draft, name: 'Renamed Reminder' },
      cadence: initial.cadence,
      cadenceTouched: false,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(untouched.ok).toBe(true);
    if (untouched.ok) {
      expect(untouched.payload.recurring).toBe(false);
      expect(untouched.payload.manual).toBe(false);
      expect(untouched.payload.cronExpr).toBe('0 9 * * *');
      expect(untouched.payload.name).toBe('Renamed Reminder');
    }

    // Explicitly switching trigger preset to daily converts it to recurring: true.
    const convertedRecurring = buildValidatedAutomationWriteInput({
      draft: initial.draft,
      cadence: { ...initial.cadence, preset: 'daily', clock: '10:30' },
      cadenceTouched: true,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(convertedRecurring.ok).toBe(true);
    if (convertedRecurring.ok) {
      expect(convertedRecurring.payload.recurring).toBe(true);
      expect(convertedRecurring.payload.manual).toBe(false);
      expect(convertedRecurring.payload.cronExpr).toBe('30 10 * * *');
    }

    // Explicitly switching to manual preserves manual: true, recurring: false.
    const convertedManual = buildValidatedAutomationWriteInput({
      draft: initial.draft,
      cadence: { ...initial.cadence, preset: 'manual' },
      cadenceTouched: true,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(convertedManual.ok).toBe(true);
    if (convertedManual.ok) {
      expect(convertedManual.payload.recurring).toBe(false);
      expect(convertedManual.payload.manual).toBe(true);
    }
  });

  // Basis: cached detail from `maker:schedule:get` must never overwrite a newer summary item
  // or clear `summaryOnly` when its `updatedAt` lags behind the refreshed list.
  // Gap: prior merge test used matching `updatedAt: 1_000` on both sides.
  // Minimal failing input: summary item at `updatedAt: 2_000` merged with cached detail at `updatedAt: 1_000`.
  // Tier: unit.
  it('keeps summaryOnly when cached detail updatedAt lags behind list summary and merges once fresh', () => {
    const newerSummary = makeHostedItem(
      'pc-1',
      'XD-PC',
      makeSchedule({
        id: 's-updated',
        name: 'Updated on Desktop',
        prompt: undefined,
        cronExpr: '0 10 * * *',
        summaryOnly: true,
        updatedAt: 2_000,
      }),
    );
    const staleCache = makeSchedule({
      id: 's-updated',
      name: 'Old Mobile Cache',
      prompt: 'Stale prompt that must not overwrite desktop edits',
      cronExpr: '0 9 * * *',
      updatedAt: 1_000,
    });

    expect(isHydratedScheduleFresh(newerSummary.schedule, staleCache)).toBe(false);
    const mergedStale = mergeHydratedSchedule(newerSummary, staleCache);
    expect(mergedStale).toBe(newerSummary);
    expect(mergedStale.schedule.summaryOnly).toBe(true);
    expect(mergedStale.schedule.name).toBe('Updated on Desktop');
    expect(mergedStale.schedule.prompt).toBeUndefined();

    const freshDetail = makeSchedule({
      id: 's-updated',
      name: 'Updated on Desktop',
      prompt: 'Fresh desktop prompt',
      cronExpr: '0 10 * * *',
      updatedAt: 2_000,
    });
    expect(isHydratedScheduleFresh(newerSummary.schedule, freshDetail)).toBe(true);
    const mergedFresh = mergeHydratedSchedule(newerSummary, freshDetail);
    expect(mergedFresh.schedule.summaryOnly).toBeUndefined();
    expect(mergedFresh.schedule.prompt).toBe('Fresh desktop prompt');
  });

  it('reads executor state only for resident automations and refuses to guess for old hosts', () => {
    expect(deriveAutomationExecutor(makeSchedule({ id: 'one-shot' }))).toBeNull();
    expect(deriveAutomationExecutor(makeSchedule({ id: 'old-host', lifecycle: 'resident' }))).toEqual({
      supported: false,
      state: 'unknown',
      restartCount: 0,
    });
    expect(
      deriveAutomationExecutor(
        makeSchedule({
          id: 'resident',
          lifecycle: 'resident',
          residentExecutor: { state: 'running', startedAt: 1_000, restartCount: 2 },
        }),
      ),
    ).toEqual({ supported: true, state: 'running', startedAt: 1_000, restartCount: 2 });
  });

  it('formats executor uptime with the same duration words as schedule summaries', () => {
    const t = (key: string, options?: { count?: number }) => `${key}=${options?.count ?? ''}`;
    expect(formatExecutorUptime(undefined, 10_000, t)).toBeNull();
    expect(formatExecutorUptime(10_000, 10_000, t)).toBe(
      'automations.presentation.duration.minutes=1',
    );
    expect(formatExecutorUptime(10_000, 10_000 + 125 * 60_000, t)).toBe(
      'automations.presentation.duration.hours=2 automations.presentation.duration.minutes=5',
    );
    expect(formatExecutorUptime(10_000, 10_000 + 120 * 60_000, t)).toBe(
      'automations.presentation.duration.hours=2',
    );
  });
});
