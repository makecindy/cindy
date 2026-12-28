import type { IdleSkill } from '../../../../shared/idleSkills';

const STORAGE_PREFIX = 'skillhub.idleReminder.v1:';
const DISMISS_MS = 30 * 86_400_000;

export interface IdleReminderState {
  hiddenUntil: number;
  kept: Record<string, number>;
}

function storageKey(ownerId: string | null): string {
  return `${STORAGE_PREFIX}${ownerId ?? ''}`;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function readIdleReminder(ownerId: string | null): IdleReminderState {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey(ownerId)) ?? '{}') as Partial<IdleReminderState> | null;
    return {
      hiddenUntil: isTimestamp(raw?.hiddenUntil) ? raw.hiddenUntil : 0,
      kept: Object.fromEntries(Object.entries(raw?.kept ?? {}).filter(([, keptAt]) => isTimestamp(keptAt))),
    };
  } catch {
    return { hiddenUntil: 0, kept: {} };
  }
}

function writeIdleReminder(ownerId: string | null, state: IdleReminderState): void {
  try {
    localStorage.setItem(storageKey(ownerId), JSON.stringify(state));
  } catch {
    return;
  }
}

export function keepIdleSkills(ownerId: string | null, paths: readonly string[], now = Date.now()): IdleReminderState {
  const state = readIdleReminder(ownerId);
  const next = { ...state, kept: { ...state.kept, ...Object.fromEntries(paths.map((path) => [path, now])) } };
  writeIdleReminder(ownerId, next);
  return next;
}

export function dismissIdleSkills(ownerId: string | null, paths: readonly string[], now = Date.now()): IdleReminderState {
  const next = { ...keepIdleSkills(ownerId, paths, now), hiddenUntil: now + DISMISS_MS };
  writeIdleReminder(ownerId, next);
  return next;
}

export function remindableIdleSkills(
  skills: readonly IdleSkill[],
  state: IdleReminderState,
  now = Date.now(),
): IdleSkill[] {
  if (now < state.hiddenUntil) return [];
  return skills.filter(({ absolutePath, lastUsedAt }) => {
    const keptAt = state.kept[absolutePath];
    return keptAt === undefined || (lastUsedAt !== null && lastUsedAt > keptAt);
  });
}
