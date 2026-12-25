import { afterEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_TEMPLATES, resolveSystemTimezone, TEMPLATE_CATEGORIES } from '../builtin-templates.js';
import { nextRun } from '../engine/cron.js';
import { Scheduler } from '../engine/scheduler.js';
import type { Schedule, ScheduleRun, TemplateCapability } from '../types.js';
import type { ScheduleStorage } from '../interfaces/schedule-storage.js';

const CAPABILITY_VOCABULARY: TemplateCapability[] = ['worktree', 'pr', 'web', 'params'];

function promptPlaceholders(prompt: string): Set<string> {
  const keys = new Set<string>();
  for (const match of prompt.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g)) {
    keys.add(match[1]);
  }
  return keys;
}

describe('BUILTIN_TEMPLATES', () => {
  it('has unique ids', () => {
    const ids = BUILTIN_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every template belongs to a declared category, with exactly 2 per category', () => {
    const categoryIds = new Set(TEMPLATE_CATEGORIES.map((c) => c.id));
    for (const template of BUILTIN_TEMPLATES) {
      expect(categoryIds.has(template.category), `${template.id} category`).toBe(true);
    }
    for (const category of TEMPLATE_CATEGORIES) {
      expect(
        BUILTIN_TEMPLATES.filter((t) => t.category === category.id).length,
        `category ${category.id} template count`,
      ).toBe(2);
    }
  });

  it('has non-empty name / description / prompt, omits hardcoded timezone, and schedules across timezones', () => {
    const from = Date.UTC(2026, 0, 1);
    for (const template of BUILTIN_TEMPLATES) {
      expect(template.name.trim().length, `${template.id} name`).toBeGreaterThan(0);
      expect(template.description.trim().length, `${template.id} description`).toBeGreaterThan(0);
      expect(template.prompt?.trim().length ?? 0, `${template.id} prompt`).toBeGreaterThan(0);
      expect(template.cronExpr, `${template.id} cronExpr`).toBeTruthy();
      expect(template.timezone, `${template.id} timezone`).toBeUndefined();
      for (const timezone of ['Asia/Seoul', 'America/New_York', 'UTC']) {
        const next = nextRun(template.cronExpr!, from, timezone);
        expect(next, `${template.id} nextRun (${timezone})`).toBeGreaterThan(from);
      }
    }
  });

  it('prompt placeholders and declared parameters stay in sync (both directions)', () => {
    for (const template of BUILTIN_TEMPLATES) {
      const placeholders = promptPlaceholders(template.prompt ?? '');
      const paramKeys = new Set((template.parameters ?? []).map((p) => p.key));
      expect(placeholders, `${template.id} placeholders vs parameters`).toEqual(paramKeys);
    }
  });

  it('parameters have non-empty labels and unique keys', () => {
    for (const template of BUILTIN_TEMPLATES) {
      const params = template.parameters ?? [];
      const keys = params.map((p) => p.key);
      expect(new Set(keys).size, `${template.id} parameter keys unique`).toBe(keys.length);
      for (const param of params) {
        expect(param.label.trim().length, `${template.id}.${param.key} label`).toBeGreaterThan(0);
      }
    }
  });

  it('capabilities stay within the vocabulary and mirror actual behavior flags', () => {
    for (const template of BUILTIN_TEMPLATES) {
      const capabilities = template.capabilities ?? [];
      expect(new Set(capabilities).size, `${template.id} capabilities unique`).toBe(
        capabilities.length,
      );
      for (const capability of capabilities) {
        expect(CAPABILITY_VOCABULARY, `${template.id} capability ${capability}`).toContain(
          capability,
        );
      }
      expect(capabilities.includes('params'), `${template.id} params chip`).toBe(
        (template.parameters ?? []).length > 0,
      );
      expect(capabilities.includes('worktree'), `${template.id} worktree chip`).toBe(
        template.useWorktree === true,
      );
    }
  });
});

describe('resolveSystemTimezone and timezone updates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['Asia/Seoul', 'America/New_York', 'Europe/Berlin'])(
    'resolves runtime IANA timezone %s',
    (expectedTimezone) => {
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
        locale: 'en-US',
        calendar: 'gregory',
        numberingSystem: 'latn',
        timeZone: expectedTimezone,
      });
      expect(resolveSystemTimezone()).toBe(expectedTimezone);
    },
  );

  it('falls back to UTC when Intl timeZone is empty or unavailable', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      locale: 'en-US',
      calendar: 'gregory',
      numberingSystem: 'latn',
      timeZone: '',
    });
    expect(resolveSystemTimezone()).toBe('UTC');

    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(() => {
      throw new Error('intl unavailable');
    });
    expect(resolveSystemTimezone()).toBe('UTC');
  });

  it('recomputes nextFireAt when updating a schedule timezone', async () => {
    const schedules = new Map<string, Schedule>();
    const runs = new Map<string, ScheduleRun>();
    const storage: ScheduleStorage = {
      list: async () => [...schedules.values()],
      listActive: async () => [...schedules.values()].filter((s) => s.status === 'active'),
      get: async (id) => schedules.get(id) ?? null,
      insert: async (schedule) => {
        schedules.set(schedule.id, { ...schedule });
        return { ...schedule };
      },
      update: async (id, patch) => {
        const current = schedules.get(id);
        if (!current) return null;
        const next = { ...current, ...patch };
        schedules.set(id, next);
        return { ...next };
      },
      delete: async (id) => {
        schedules.delete(id);
      },
      insertRun: async (run) => {
        runs.set(run.id, { ...run });
        return { ...run };
      },
      updateRun: async (id, patch) => {
        const current = runs.get(id);
        if (!current) return null;
        const next = { ...current, ...patch };
        runs.set(id, next);
        return { ...next };
      },
      listRuns: async () => [],
      deleteRun: async () => null,
      markRunningAsInterrupted: async () => [],
      touchRunHeartbeats: async () => {},
      hasRunningRuns: async () => false,
      hasFreshRunningRuns: async () => false,
      hasUnfinishedRuns: async () => false,
      claimDueFire: async () => null,
    };
    const fixedNow = Date.UTC(2026, 0, 15, 1, 0, 0);
    const scheduler = new Scheduler({
      storage,
      runner: { fire: async () => ({ sessionId: 'sess-1', status: 'success' }) },
      clock: { now: () => fixedNow },
    });

    const created = await scheduler.create({
      name: 'Morning report',
      prompt: 'Summarize updates',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Seoul',
      recurring: true,
      agentKind: 'claude-code',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
    });
    expect(created.timezone).toBe('Asia/Seoul');
    expect(created.nextFireAt).toBe(nextRun('0 9 * * *', fixedNow, 'Asia/Seoul'));

    const updated = await scheduler.update(created.id, { timezone: 'America/New_York' });
    expect(updated.timezone).toBe('America/New_York');
    expect(updated.nextFireAt).toBe(nextRun('0 9 * * *', fixedNow, 'America/New_York'));
    expect(updated.nextFireAt).not.toBe(created.nextFireAt);
  });
});
