import { parseTransportPayload, type Envelope } from '@cindy/device-link';
import { resolveNetworkProfile, type ControllerProfile, type NetworkProfileId } from './profiles';

export interface CapabilitySwitches {
  extraCaps: string[];
  dropCaps: string[];
  extraHelloCaps: string[];
  dropHelloCaps: string[];
  dropTransfer: string[];
}

const NAME = /^[A-Za-z0-9._:/-]{1,128}$/;

function list(env: NodeJS.ProcessEnv, key: string, profile: string): string[] {
  const values = [env[key], env[`${key}_${profile.toUpperCase()}`]]
    .flatMap((value) => (value ?? '').split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  for (const value of values) {
    if (!NAME.test(value)) throw new Error(`${key}: invalid capability or field name "${value}"`);
  }
  return [...new Set(values)];
}

export function readCapabilitySwitches(profile: ControllerProfile['id'], env: NodeJS.ProcessEnv = process.env): CapabilitySwitches {
  return {
    extraCaps: list(env, 'TRANSFER_BASELINE_EXTRA_CAPS', profile),
    dropCaps: list(env, 'TRANSFER_BASELINE_DROP_CAPS', profile),
    extraHelloCaps: list(env, 'TRANSFER_BASELINE_EXTRA_HELLO_CAPS', profile),
    dropHelloCaps: list(env, 'TRANSFER_BASELINE_DROP_HELLO_CAPS', profile),
    dropTransfer: list(env, 'TRANSFER_BASELINE_DROP_TRANSFER', profile),
  };
}

function adjust(base: readonly string[], extra: readonly string[], drop: readonly string[]): string[] {
  const kept = base.filter((cap) => !drop.includes(cap));
  return [...kept, ...extra.filter((cap) => !kept.includes(cap) && !drop.includes(cap))];
}

export function applyCapabilitySwitches(profile: ControllerProfile, switches: CapabilitySwitches): ControllerProfile {
  return {
    ...profile,
    controllerCapabilities: adjust(profile.controllerCapabilities, switches.extraCaps, switches.dropCaps),
    helloCapabilities: adjust(profile.helloCapabilities, switches.extraHelloCaps, switches.dropHelloCaps),
  };
}

export function stripTransferFields(text: string, fields: readonly string[]): string {
  if (!fields.length || !text.includes('"invoke"')) return text;
  let env: Envelope;
  try { env = JSON.parse(text) as Envelope; } catch { return text; }
  if (env.kind !== 'invoke') return text;
  const reliable = parseTransportPayload(env.payload);
  if (reliable?.meta.segment) return text;
  const strip = (payload: Record<string, unknown>): boolean => {
    const transfer = payload.transfer as Record<string, unknown> | undefined;
    if (!transfer || !fields.some((field) => field in transfer)) return false;
    const rest = Object.fromEntries(Object.entries(transfer).filter(([key]) => !fields.includes(key)));
    if (Object.keys(rest).length) payload.transfer = rest;
    else delete payload.transfer;
    return true;
  };
  if (reliable) {
    let invoke: Record<string, unknown>;
    try { invoke = JSON.parse(reliable.data) as Record<string, unknown>; } catch { return text; }
    if (!strip(invoke)) return text;
    (env.payload as { data: string }).data = JSON.stringify(invoke);
  } else if (!strip(env.payload as Record<string, unknown>)) return text;
  return JSON.stringify(env);
}

export interface HarnessSwitches {
  phoneStopRetainResultCache: boolean;
  pmdHost: 'default' | 'off';
  pmdController: 'default' | 'off';
  realisticRows: boolean;
  network: NetworkProfileId;
  networkTimeScale: number | null;
  richFixtures: boolean;
}

function readOptionalTimeScale(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    throw new Error(`TRANSFER_BASELINE_NETWORK_TIME_SCALE must be in (0, 1], got "${raw}"`);
  }
  return parsed;
}

export function readHarnessSwitches(env: NodeJS.ProcessEnv = process.env): HarnessSwitches {
  return {
    phoneStopRetainResultCache: env.TRANSFER_BASELINE_PHONE_STOP_RETAIN !== '0',
    pmdHost: env.TRANSFER_BASELINE_PMD_HOST === '0' ? 'off' : 'default',
    pmdController: env.TRANSFER_BASELINE_PMD_CONTROLLER === '0' ? 'off' : 'default',
    realisticRows: env.TRANSFER_BASELINE_REALISTIC_ROWS === '1',
    network: resolveNetworkProfile(env.TRANSFER_BASELINE_NETWORK?.trim() || undefined).id,
    networkTimeScale: readOptionalTimeScale(env.TRANSFER_BASELINE_NETWORK_TIME_SCALE),
    richFixtures: env.TRANSFER_BASELINE_RICH_FIXTURES === '1',
  };
}

export function pmdOption(mode: HarnessSwitches['pmdHost']): { perMessageDeflate?: false } {
  return mode === 'off' ? { perMessageDeflate: false } : {};
}
