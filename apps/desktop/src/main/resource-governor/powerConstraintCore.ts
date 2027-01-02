export type PowerConstraintReason = 'low-power-mode' | 'low-battery' | 'losing-charge';

export interface PowerSample {
  lowPowerMode: boolean;
  battery?: { pluggedIn: boolean; percent: number; milliamps: number };
}

const LOW_BATTERY_PERCENT = 20;
const LOW_BATTERY_CLEAR_PERCENT = 25;
const CHARGE_LIMIT_TOP_UP_PERCENT = 75;
const LOSING_CHARGE_MILLIAMPS = -100;
const LOSING_CHARGE_FOR_MS = 5 * 60_000;
const REGAINED_PERCENT = 5;
const STALE_SAMPLE_MS = 3 * 60_000;

function ioregValue(output: string, key: string): string | undefined {
  return new RegExp(`"${key}" = (\\S+)`).exec(output)?.[1];
}

export function parseMacPower(batteryOutput: string, settingsOutput: string): PowerSample {
  const lowPowerMode = /^\s*(?:lowpowermode|powermode)\s+1\s*$/m.test(settingsOutput);
  const current = Number(ioregValue(batteryOutput, 'CurrentCapacity'));
  const max = Number(ioregValue(batteryOutput, 'MaxCapacity'));
  const amperage = ioregValue(batteryOutput, 'Amperage');
  const pluggedIn = ioregValue(batteryOutput, 'ExternalConnected');
  if (!(current >= 0) || !(max > 0) || !/^-?\d+$/.test(amperage ?? '') || !pluggedIn) return { lowPowerMode };
  return {
    lowPowerMode,
    battery: {
      pluggedIn: pluggedIn === 'Yes',
      percent: Math.min(100, Math.round((current * 100) / max)),
      milliamps: Number(BigInt.asIntN(64, BigInt(amperage!))),
    },
  };
}

export function createPowerConstraintTracker() {
  let reason: PowerConstraintReason | null = null;
  let losingSince: number | undefined;
  let lowestWhileLosing = 100;
  let observedAt = -Infinity;

  function losesCharge(battery: NonNullable<PowerSample['battery']>, at: number): boolean {
    if (!battery.pluggedIn) {
      losingSince = undefined;
      return false;
    }
    if (reason === 'losing-charge') {
      lowestWhileLosing = Math.min(lowestWhileLosing, battery.percent);
      if (battery.percent < lowestWhileLosing + REGAINED_PERCENT) return true;
      losingSince = undefined;
      return false;
    }
    if (battery.percent >= CHARGE_LIMIT_TOP_UP_PERCENT || battery.milliamps > LOSING_CHARGE_MILLIAMPS) {
      losingSince = undefined;
      return false;
    }
    losingSince ??= at;
    lowestWhileLosing = battery.percent;
    return at - losingSince >= LOSING_CHARGE_FOR_MS;
  }

  function isLow(battery: NonNullable<PowerSample['battery']>): boolean {
    if (battery.pluggedIn) return false;
    return battery.percent <= (reason === 'low-battery' ? LOW_BATTERY_CLEAR_PERCENT : LOW_BATTERY_PERCENT);
  }

  return {
    observe(sample: PowerSample, at: number): PowerConstraintReason | null {
      if (at - observedAt > STALE_SAMPLE_MS) losingSince = undefined;
      observedAt = at;
      const losing = sample.battery ? losesCharge(sample.battery, at) : false;
      const low = sample.battery ? isLow(sample.battery) : false;
      reason = low ? 'low-battery' : losing ? 'losing-charge' : sample.lowPowerMode ? 'low-power-mode' : null;
      return reason;
    },
  };
}
