import { describe, expect, it } from 'vitest';
import type { RemoteSchedule } from '@cindy/maker-shared/schedule-types';
import {
  applyCadenceToScheduleDraft,
  applyScheduleDesktopNotificationCapability,
  applyTimingPatchToSchedule,
  automationItemKey,
  buildValidatedAutomationWriteInput,
  countHostedAutomationsByStatus,
  createInitialAutomationFormState,
  deriveAutomationCadenceState,
  isAutomationFormDirty,
  isHydratedScheduleFresh,
  mergeHydratedSchedule,
  selectHostedAutomations,
  type HostedAutomationItem,
} from '@/scheduler/automationsModel';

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
  it('filters by computer, status, and query with expired history last and excluded from active counts', () => {
    const items: HostedAutomationItem[] = [
      makeHostedItem('mac', 'MacBook', makeSchedule({ id: 'paused-recent', name: 'Nightly', status: 'paused', lastFiredAt: 9_000 })),
      makeHostedItem('mac', 'MacBook', makeSchedule({ id: 'active-old', name: 'Morning PR', status: 'active', lastFiredAt: 2_000 })),
      makeHostedItem('win', 'Workstation', makeSchedule({ id: 'active-new', name: 'Release Watch', status: 'active', lastFiredAt: 5_000, workingDir: '/repo/cindy' })),
      makeHostedItem('win', 'Workstation', makeSchedule({ id: 'expired-mid', name: 'One-off', status: 'expired', lastFiredAt: 4_000 })),
    ];

    const allSorted = selectHostedAutomations({ items, deviceId: '', statusFilter: 'all', query: '' });
    expect(allSorted.map((item) => item.schedule.id)).toEqual([
      'active-new',
      'active-old',
      'paused-recent',
      'expired-mid',
    ]);

    expect(countHostedAutomationsByStatus(items, '')).toEqual({ all: 4, active: 2, paused: 1 });
    const active = selectHostedAutomations({ items, deviceId: '', statusFilter: 'active', query: '' });
    expect(active.map(item => item.schedule.id)).toEqual(['active-new', 'active-old']);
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

  it.each([90_000, 84_000])(
    'preserves a sub-minute interval when editing other fields on mobile: %sms',
    (intervalMs) => {
      const schedule = makeSchedule({ id: `sub-minute-${intervalMs}`, intervalMs });
      const initial = createInitialAutomationFormState(schedule);
      const built = buildValidatedAutomationWriteInput({
        draft: { ...initial.draft, name: 'Renamed on mobile' },
        cadence: initial.cadence,
        cadenceTouched: false,
        invalidClockMessage: 'Invalid time',
      });
      expect(built.ok).toBe(true);
      if (!built.ok) return;
      expect(built.payload.name).toBe('Renamed on mobile');
      expect(built.payload.intervalMs).toBe(intervalMs);
    },
  );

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

  it('treats only real user input as dirt in the automation form', () => {
    const pristineCreate = createInitialAutomationFormState(null);
    expect(isAutomationFormDirty(null, pristineCreate.draft, pristineCreate.cadence, false)).toBe(false);
    expect(
      isAutomationFormDirty(null, { ...pristineCreate.draft, name: '   ' }, pristineCreate.cadence, false),
    ).toBe(false);
    expect(
      isAutomationFormDirty(null, { ...pristineCreate.draft, prompt: 'Check CI' }, pristineCreate.cadence, false),
    ).toBe(true);
    expect(
      isAutomationFormDirty(null, { ...pristineCreate.draft, workingDir: '/repo' }, pristineCreate.cadence, false),
    ).toBe(true);
    expect(
      isAutomationFormDirty(null, { ...pristineCreate.draft, model: 'gpt-5.5' }, pristineCreate.cadence, false),
    ).toBe(true);
    expect(isAutomationFormDirty(null, pristineCreate.draft, pristineCreate.cadence, true)).toBe(true);

    const editInitial = createInitialAutomationFormState(makeSchedule({ id: 'edit-1' }));
    expect(isAutomationFormDirty(editInitial, editInitial.draft, editInitial.cadence, false)).toBe(false);
    expect(
      isAutomationFormDirty(editInitial, { ...editInitial.draft, name: 'Renamed' }, editInitial.cadence, false),
    ).toBe(true);
    expect(
      isAutomationFormDirty(
        editInitial,
        editInitial.draft,
        { ...editInitial.cadence, clock: '07:45' },
        false,
      ),
    ).toBe(true);
    expect(isAutomationFormDirty(editInitial, editInitial.draft, editInitial.cadence, true)).toBe(true);
  });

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

  it('sets notify.desktop to false only when supportsScheduleDesktopNotification is explicitly false', () => {
    const initial = createInitialAutomationFormState(null);
    const baseDraft = { ...initial.draft, name: 'Standalone Job', prompt: 'Run check' };
    const validated = buildValidatedAutomationWriteInput({
      draft: baseDraft,
      cadence: initial.cadence,
      cadenceTouched: false,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const standalone = applyScheduleDesktopNotificationCapability(validated.payload, false);
    expect(standalone.notify?.desktop).toBe(false);

    const desktop = applyScheduleDesktopNotificationCapability(validated.payload, true);
    expect(desktop.notify?.desktop).toBe(true);

    const unknown = applyScheduleDesktopNotificationCapability(validated.payload, undefined);
    expect(unknown.notify?.desktop).toBe(true);

    const editMissingNotify = createInitialAutomationFormState(
      makeSchedule({ id: 'legacy-host', notify: undefined }),
    );
    const edited = buildValidatedAutomationWriteInput({
      draft: { ...editMissingNotify.draft, prompt: 'Updated on host' },
      cadence: editMissingNotify.cadence,
      cadenceTouched: false,
      invalidClockMessage: 'Bad HH:MM',
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    expect(applyScheduleDesktopNotificationCapability(edited.payload, false).notify?.desktop).toBe(false);
    expect(applyScheduleDesktopNotificationCapability(edited.payload, true).notify?.desktop).toBe(true);
  });

  const kept = { targetSessionId: 'persist-1' };
  it.each([
    { name: 'turning reuse off unbinds the task', toggles: [false], expected: {
      targetSessionId: null, persistentSession: false, agentKind: 'codex', modelAgentKind: 'codex',
      model: 'gpt-5.5', providerId: 'openai', effort: 'high', workingDir: '/repo/example' } },
    { name: 'turning reuse off while clearing the model', toggles: [false],
      patch: { model: '', providerId: '', modelAgentKind: undefined, effort: '' },
      expected: { targetSessionId: null, model: null, providerId: null, modelAgentKind: null, effort: null } },
    { name: 'off then on again', toggles: [false, true], expected: { ...kept, persistentSession: true } },
    { name: 'renaming only', patch: { name: 'Renamed' }, expected: { ...kept, persistentSession: true } },
    { name: 'an existing-task binding', stored: { persistentSession: false }, expected: kept },
    { name: 'a script task', stored: { persistentSession: false, executionMode: 'script' as const }, expected: kept },
    { name: 'turning reuse off for a script', stored: { executionMode: 'script' as const }, toggles: [false], expected: kept },
    { name: 'reuse with no task yet', stored: { targetSessionId: undefined }, toggles: [false],
      expected: { persistentSession: false, targetSessionId: null }, unbound: true },
  ])('saves the reuse binding: $name', ({ stored, toggles = [], patch, expected, unbound }) => {
    const schedule = makeSchedule({
      id: 'reuse', workspaceKind: 'project', workingDir: '/repo/example', persistentSession: true,
      targetSessionId: 'persist-1', modelAgentKind: 'codex', model: 'gpt-5.5', providerId: 'openai',
      effort: 'high', ...stored,
    });
    const initial = createInitialAutomationFormState(schedule);
    const result = buildValidatedAutomationWriteInput({
      draft: toggles.reduce((draft, persistentSession) => ({ ...draft, persistentSession }),
        { ...initial.draft, ...patch }),
      cadence: initial.cadence, cadenceTouched: false, invalidClockMessage: 'clock', initialSchedule: schedule,
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.payload).toMatchObject(expected);
    if (unbound) expect(result.payload.targetSessionId ?? null).toBeNull();
    if (!toggles.includes(false) || toggles.at(-1) || stored?.executionMode === 'script') expect(result.payload.targetSessionId).not.toBeNull();
  });

  it('does not clear a binding when creating a task', () => {
    const initial = createInitialAutomationFormState(null);
    const result = buildValidatedAutomationWriteInput({
      draft: { ...initial.draft, name: 'New', prompt: 'Run', targetSessionId: 'existing', persistentSession: false },
      cadence: initial.cadence, cadenceTouched: false, invalidClockMessage: 'clock',
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.payload.targetSessionId).toBe('existing');
  });
});
