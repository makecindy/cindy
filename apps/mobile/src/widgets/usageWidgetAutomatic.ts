import type { UsageWidgetState, UsageWidgetStore } from './usageWidgetSync';

export interface UsageWidgetAutomaticChoice {
  deviceId: string;
  checkedOn: string;
  behindDays: number;
}

export interface UsageWidgetComputerReading {
  id: string;
  canGroup: boolean;
  tokens: number | null;
  accounts: number;
}

const READING_MAX_AGE_MS = 7 * 24 * 3_600_000;
const CLOSE_USAGE_RATIO = 0.8;
export const AUTOMATIC_SWITCH_DAYS = 3;

export function usageWidgetDay(nowMs: number): string {
  const day = new Date(nowMs);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}

export function usageWidgetComputerReadings(
  ids: readonly string[],
  states: Readonly<Record<string, UsageWidgetState>>,
  nowMs: number,
): UsageWidgetComputerReading[] {
  return ids.flatMap((id) => {
    const state = states[id];
    if (state?.kind !== 'snapshot' || nowMs - state.receivedAtMs > READING_MAX_AGE_MS) return [];
    const tokens = state.snapshot.localTokens7d;
    return [{
      id,
      canGroup: !!state.snapshot.routing?.scopes.length || tokens !== undefined,
      tokens: typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : null,
      accounts: state.snapshot.sources.length,
    }];
  });
}

function mostUsed(readings: readonly UsageWidgetComputerReading[]): UsageWidgetComputerReading | undefined {
  const capable = readings.filter(reading => reading.canGroup);
  const comparable = capable.length ? capable : readings;
  const measured = comparable.filter(reading => reading.tokens !== null);
  const pool = measured.length ? measured : comparable;
  const top = Math.max(0, ...pool.map(reading => reading.tokens ?? 0));
  return pool
    .filter(reading => (reading.tokens ?? 0) >= top * CLOSE_USAGE_RATIO)
    .reduce<UsageWidgetComputerReading | undefined>((best, reading) => {
      if (!best || reading.accounts > best.accounts) return reading;
      return reading.accounts === best.accounts && (reading.tokens ?? 0) > (best.tokens ?? 0) ? reading : best;
    }, undefined);
}

export function rankUsageWidgetComputers(readings: readonly UsageWidgetComputerReading[]): string[] {
  const ranked: string[] = [];
  let rest = [...readings];
  for (let best = mostUsed(rest); best; best = mostUsed(rest)) {
    const { id } = best;
    ranked.push(id);
    rest = rest.filter(reading => reading.id !== id);
  }
  return ranked;
}

export function chooseAutomaticComputer(
  previous: UsageWidgetAutomaticChoice | undefined,
  readings: readonly UsageWidgetComputerReading[],
  today: string,
): UsageWidgetAutomaticChoice | undefined {
  const best = mostUsed(readings);
  if (!best) return previous;
  const current = readings.find(reading => reading.id === previous?.deviceId);
  if (!previous || !current || (best.canGroup && !current.canGroup)) {
    return { deviceId: best.id, checkedOn: today, behindDays: 0 };
  }
  const busier = readings.filter(reading => reading.canGroup === current.canGroup
    && (reading.tokens ?? 0) * CLOSE_USAGE_RATIO > (current.tokens ?? 0));
  const behindDays = busier.length ? previous.behindDays + 1 : 0;
  return behindDays >= AUTOMATIC_SWITCH_DAYS
    ? { deviceId: mostUsed(busier)!.id, checkedOn: today, behindDays: 0 }
    : { deviceId: current.id, checkedOn: today, behindDays };
}

export function resolveAutoUsageDeviceId(store: UsageWidgetStore | null): string | undefined {
  if (!store) return undefined;
  const off = store.remoteControlOff;
  if (store.autoDeviceId && !off?.includes(store.autoDeviceId)) {
    return store.autoDeviceId;
  }
  const computers = store.computers;
  if (computers.length === 1 && !off?.includes(computers[0]!.id)) {
    return computers[0]!.id;
  }
  return undefined;
}

export function automaticUsageComputers(store: UsageWidgetStore | null): { name?: string; standsInFor?: string } {
  const off = store?.remoteControlOff;
  const autoDeviceId = store?.autoDeviceId && !off?.includes(store.autoDeviceId) ? store.autoDeviceId : null;
  const usualId = store?.automatic?.deviceId && !off?.includes(store.automatic.deviceId) ? store.automatic.deviceId : null;
  const nameOf = (id: string | null | undefined) => {
    const state = id ? store?.states[id] : undefined;
    return store?.computers.find(computer => computer.id === id)?.name
      ?? (state?.kind === 'snapshot' ? state.deviceName : undefined);
  };
  const usual = nameOf(usualId);
  return {
    name: nameOf(autoDeviceId),
    ...(usual && autoDeviceId && usualId !== autoDeviceId ? { standsInFor: usual } : {}),
  };
}
