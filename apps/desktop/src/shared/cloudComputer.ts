/**
 * Cloud Computer (云主机) client-side shared types & runtime validators.
 *
 * Matches the `cindy-server` endpoints under
 * `/api/model-access/personal/cloud-computer/*` (requests, computers/:id/power,
 * computers/:id/reconnect, computers/:id/host-update). A server without host-update
 * answers 404, which reads as "not supported".
 */

export type CloudComputerPowerAction = 'start' | 'stop' | 'reboot';

export type CloudComputerRuntime = 'desktop' | 'host';

export type CloudComputerPriceCurrency = 'USD' | 'CNY';

export interface CloudComputerSpecs {
  cpu: number;
  ramGb: number;
  diskGb: number;
  transferGb: number;
  publicIpv4: boolean;
  publicIpv6?: boolean;
  bandwidthMbps?: number;
  billingPolicy?: 'hourly-monthly-cap' | 'runtime-and-storage' | 'monthly-prepaid';
  runningHourlyUsd?: number;
  stoppedHourlyUsd?: number;
}

export interface CloudComputerPower {
  state: string;
  revision: number;
  failed: boolean;
  companyFunded: boolean;
}

export interface CloudComputerBilling {
  autoRenew: boolean;
  ceiling: number;
  revision: number;
  termEnd: string | null;
  renewalPrice: number | null;
  lastStatus: string | null;
  lastCompanyPaid: boolean;
}

export interface CloudComputerLocation {
  id: string;
  name?: string;
  nameZh?: string;
  country?: string;
  area?: string;
  timeZone?: string;
}

export interface CloudComputerReconnect {
  /** ISO timestamp while an active reconnect window is open, or null when idle. */
  expiresAt: string | null;
}

export interface CloudComputerMachine {
  id: string;
  computerId?: string;
  deviceId?: string;
  name?: string;
  runtime: CloudComputerRuntime;
  region: string;
  location?: CloudComputerLocation;
  timeZone?: string;
  specs?: CloudComputerSpecs;
  monthlyPrice: number;
  priceCurrency: CloudComputerPriceCurrency;
  provisionalPrice?: boolean;
  createdAt?: string;
  status: string;
  power?: CloudComputerPower;
  billing?: CloudComputerBilling;
  reinstallActions?: string[];
  /** Present only when this computer is eligible for owner-initiated reconnect. */
  reconnect?: CloudComputerReconnect;
}

export interface CloudComputerListResult {
  supported: boolean;
  machines: CloudComputerMachine[];
  maxComputers: number;
  deliveryMode?: string;
}

export interface CloudComputerPowerRequest {
  computerId: string;
  action: CloudComputerPowerAction;
  operationId: string;
  revision: number;
}

export interface CloudComputerPowerResult {
  id: string;
  status: string;
}

export interface CloudComputerReconnectResult {
  expiresAt: string;
}

/**
 * Where an owner-requested Host update stands. The delivery service runs the reviewed
 * update script on the Host and reports one of these; queued / running are still in progress.
 */
export type CloudHostUpdateStatus =
  | 'queued'
  | 'running'
  | 'updated'
  | 'already_current'
  | 'busy'
  | 'not_changed'
  | 'rolled_back'
  | 'failed'
  | 'unreachable';

/** Why the service cannot update this Host now (null while it can). */
export type CloudHostUpdateReason =
  | 'disabled'
  | 'not_host'
  | 'not_running'
  | 'unsupported_provider'
  | 'release_unavailable'
  | 'not_delivered'
  /** The computer is past its paid term or in retention. */
  | 'expired';

export interface CloudHostUpdateOperation {
  id: string;
  status: CloudHostUpdateStatus;
  fromVersion: string | null;
  toVersion: string | null;
  message: string | null;
  requestedAt: string | null;
  finishedAt: string | null;
}

/**
 * `supported: false` when the service has no Host update (older servers answer 404); the
 * update dialog then keeps its usual Host behaviour.
 */
export interface CloudHostUpdateStatusResult {
  supported: boolean;
  available: boolean;
  reason: CloudHostUpdateReason | null;
  latest: { version: string } | null;
  operation: CloudHostUpdateOperation | null;
}

export interface CloudHostUpdateRequest {
  computerId: string;
  operationId: string;
  /** Stop the Host even while it runs a task. */
  force: boolean;
}

export interface CloudHostUpdateResult {
  id: string;
  status: CloudHostUpdateStatus;
}

export const CLOUD_HOST_UPDATE_UNSUPPORTED: CloudHostUpdateStatusResult = Object.freeze({
  supported: false,
  available: false,
  reason: null,
  latest: null,
  operation: null,
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POWER_ACTIONS: ReadonlySet<string> = new Set<CloudComputerPowerAction>(['start', 'stop', 'reboot']);
const HOST_UPDATE_STATUSES: ReadonlySet<string> = new Set<CloudHostUpdateStatus>([
  'queued', 'running', 'updated', 'already_current', 'busy', 'not_changed', 'rolled_back', 'failed', 'unreachable',
]);
const HOST_UPDATE_REASONS: ReadonlySet<string> = new Set<CloudHostUpdateReason>([
  'disabled', 'not_host', 'not_running', 'unsupported_provider', 'release_unavailable', 'not_delivered', 'expired',
]);
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TRANSITIONING_MACHINE_STATUSES: ReadonlySet<string> = new Set([
  'awaiting_delivery',
  'queued',
  'creating',
  'awaiting_device',
  'reinstalling',
  'deleting',
]);
const TRANSITIONING_POWER_STATES: ReadonlySet<string> = new Set([
  'starting',
  'stopping',
  'rebooting',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function isCloudComputerUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value.trim());
}

export function parseCloudComputerPowerRequest(raw: unknown): CloudComputerPowerRequest | null {
  const root = asRecord(raw);
  if (!root) return null;
  if (!isCloudComputerUuid(root.computerId)) return null;
  if (typeof root.action !== 'string' || !POWER_ACTIONS.has(root.action)) return null;
  if (!isCloudComputerUuid(root.operationId)) return null;
  if (typeof root.revision !== 'number' || !Number.isInteger(root.revision) || root.revision < 0) {
    return null;
  }
  return {
    computerId: root.computerId.trim(),
    action: root.action as CloudComputerPowerAction,
    operationId: root.operationId.trim(),
    revision: root.revision,
  };
}

function parseSpecs(raw: unknown): CloudComputerSpecs | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  const cpu = finiteNumber(root.cpu);
  const ramGb = finiteNumber(root.ramGb);
  const diskGb = finiteNumber(root.diskGb);
  const transferGb = finiteNumber(root.transferGb);
  if (cpu === undefined || ramGb === undefined || diskGb === undefined || transferGb === undefined) {
    return undefined;
  }
  const billingPolicy =
    root.billingPolicy === 'hourly-monthly-cap'
    || root.billingPolicy === 'runtime-and-storage'
    || root.billingPolicy === 'monthly-prepaid'
      ? root.billingPolicy
      : undefined;
  const bandwidthMbps = finiteNumber(root.bandwidthMbps);
  const runningHourlyUsd = finiteNumber(root.runningHourlyUsd);
  const stoppedHourlyUsd = finiteNumber(root.stoppedHourlyUsd);
  return {
    cpu,
    ramGb,
    diskGb,
    transferGb,
    publicIpv4: root.publicIpv4 === true,
    ...(typeof root.publicIpv6 === 'boolean' ? { publicIpv6: root.publicIpv6 } : {}),
    ...(bandwidthMbps !== undefined ? { bandwidthMbps } : {}),
    ...(billingPolicy ? { billingPolicy } : {}),
    ...(runningHourlyUsd !== undefined ? { runningHourlyUsd } : {}),
    ...(stoppedHourlyUsd !== undefined ? { stoppedHourlyUsd } : {}),
  };
}

function parsePower(raw: unknown): CloudComputerPower | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  const state = cleanString(root.state);
  const revision = finiteNumber(root.revision);
  if (!state || revision === undefined || !Number.isInteger(revision) || revision < 0) return undefined;
  return {
    state,
    revision,
    failed: root.failed === true,
    companyFunded: root.companyFunded === true,
  };
}

function parseBilling(raw: unknown): CloudComputerBilling | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  const ceiling = finiteNumber(root.ceiling);
  const revision = finiteNumber(root.revision);
  if (ceiling === undefined || revision === undefined) return undefined;
  return {
    autoRenew: root.autoRenew === true,
    ceiling,
    revision,
    termEnd: cleanString(root.termEnd) ?? null,
    renewalPrice: finiteNumber(root.renewalPrice) ?? null,
    lastStatus: cleanString(root.lastStatus) ?? null,
    lastCompanyPaid: root.lastCompanyPaid === true,
  };
}

function parseLocation(raw: unknown): CloudComputerLocation | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  const id = cleanString(root.id);
  if (!id) return undefined;
  const name = cleanString(root.name);
  const nameZh = cleanString(root.nameZh);
  const country = cleanString(root.country);
  const area = cleanString(root.area);
  const timeZone = cleanString(root.timeZone);
  return {
    id,
    ...(name ? { name } : {}),
    ...(nameZh ? { nameZh } : {}),
    ...(country ? { country } : {}),
    ...(area ? { area } : {}),
    ...(timeZone ? { timeZone } : {}),
  };
}

function parseReconnect(raw: unknown): CloudComputerReconnect | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  if (root.expiresAt === null) return { expiresAt: null };
  const expiresAt = cleanString(root.expiresAt);
  if (!expiresAt) return { expiresAt: null };
  return { expiresAt };
}

function parseMachine(raw: unknown): CloudComputerMachine | null {
  const root = asRecord(raw);
  if (!root) return null;
  const id = cleanString(root.id);
  const status = cleanString(root.status);
  const region = cleanString(root.region) ?? '';
  const monthlyPrice = finiteNumber(root.monthlyPrice) ?? finiteNumber(root.monthlyUsd);
  if (!id || !status || monthlyPrice === undefined) return null;
  const runtime: CloudComputerRuntime = root.runtime === 'host' ? 'host' : 'desktop';
  const priceCurrency: CloudComputerPriceCurrency = root.priceCurrency === 'CNY' ? 'CNY' : 'USD';
  const computerId = cleanString(root.computerId);
  const deviceId = cleanString(root.deviceId);
  const name = cleanString(root.name);
  const timeZone = cleanString(root.timeZone);
  const createdAt = cleanString(root.createdAt);
  const specs = parseSpecs(root.specs);
  const power = parsePower(root.power);
  const billing = parseBilling(root.billing);
  const location = parseLocation(root.location);
  const reconnect = parseReconnect(root.reconnect);
  const reinstallActions = Array.isArray(root.reinstallActions)
    ? root.reinstallActions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;

  return {
    id,
    ...(computerId ? { computerId } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(name ? { name } : {}),
    runtime,
    region,
    ...(location ? { location } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(specs ? { specs } : {}),
    monthlyPrice,
    priceCurrency,
    ...(root.provisionalPrice === true ? { provisionalPrice: true } : {}),
    ...(createdAt ? { createdAt } : {}),
    status,
    ...(power ? { power } : {}),
    ...(billing ? { billing } : {}),
    ...(reinstallActions && reinstallActions.length > 0 ? { reinstallActions } : {}),
    ...(reconnect ? { reconnect } : {}),
  };
}

export function parseCloudComputerListResponse(raw: unknown): CloudComputerListResult {
  const root = asRecord(raw);
  if (!root) {
    return { supported: false, machines: [], maxComputers: 0 };
  }
  const machinesRaw = Array.isArray(root.machines) ? root.machines : [];
  const machines = machinesRaw
    .map(parseMachine)
    .filter((item): item is CloudComputerMachine => item !== null && item.status !== 'deleted' && item.status !== 'cancelled');
  const maxComputers = finiteNumber(root.maxComputers);
  const deliveryMode = cleanString(root.deliveryMode);
  return {
    supported: true,
    machines,
    maxComputers: maxComputers !== undefined && maxComputers >= 0 ? Math.floor(maxComputers) : machines.length,
    ...(deliveryMode ? { deliveryMode } : {}),
  };
}

export function parseCloudComputerPowerResponse(raw: unknown): CloudComputerPowerResult | null {
  const root = asRecord(raw);
  if (!root) return null;
  const id = cleanString(root.id);
  const status = cleanString(root.status);
  if (!id || !status) return null;
  return { id, status };
}

export function parseCloudComputerReconnectResponse(raw: unknown): CloudComputerReconnectResult | null {
  const root = asRecord(raw);
  const reconnect = asRecord(root?.reconnect);
  const expiresAt = cleanString(reconnect?.expiresAt);
  if (!expiresAt) return null;
  return { expiresAt };
}

export function parseCloudHostUpdateRequest(raw: unknown): CloudHostUpdateRequest | null {
  const root = asRecord(raw);
  if (!root) return null;
  if (!isCloudComputerUuid(root.computerId) || !isCloudComputerUuid(root.operationId)) return null;
  if (root.force !== undefined && typeof root.force !== 'boolean') return null;
  return {
    computerId: root.computerId.trim(),
    operationId: root.operationId.trim(),
    force: root.force === true,
  };
}

function nullableString(value: unknown): string | null {
  return cleanString(value) ?? null;
}

function parseHostUpdateOperation(raw: unknown): CloudHostUpdateOperation | null {
  const root = asRecord(raw);
  if (!root) return null;
  const id = cleanString(root.id);
  const status = cleanString(root.status);
  if (!id || !status || !HOST_UPDATE_STATUSES.has(status)) return null;
  return {
    id,
    status: status as CloudHostUpdateStatus,
    fromVersion: nullableString(root.fromVersion),
    toVersion: nullableString(root.toVersion),
    message: nullableString(root.message),
    requestedAt: nullableString(root.requestedAt),
    finishedAt: nullableString(root.finishedAt),
  };
}

/** Unknown reasons read as "not available" without a reason; a malformed body is null. */
export function parseCloudHostUpdateStatusResponse(raw: unknown): CloudHostUpdateStatusResult | null {
  const root = asRecord(raw);
  if (!root || typeof root.available !== 'boolean') return null;
  const reason = cleanString(root.reason);
  const latestVersion = cleanString(asRecord(root.latest)?.version);
  return {
    supported: true,
    available: root.available,
    reason: reason && HOST_UPDATE_REASONS.has(reason) ? (reason as CloudHostUpdateReason) : null,
    latest: latestVersion && VERSION_PATTERN.test(latestVersion) ? { version: latestVersion } : null,
    operation: parseHostUpdateOperation(root.operation),
  };
}

export function parseCloudHostUpdateResponse(raw: unknown): CloudHostUpdateResult | null {
  const root = asRecord(raw);
  if (!root) return null;
  const id = cleanString(root.id);
  const status = cleanString(root.status);
  if (!id || !status || !HOST_UPDATE_STATUSES.has(status)) return null;
  return { id, status: status as CloudHostUpdateStatus };
}

/** queued / running: the service is still working on it. */
export function isCloudHostUpdateInProgress(status: CloudHostUpdateStatus | null | undefined): boolean {
  return status === 'queued' || status === 'running';
}

export function hasActiveReconnectWindow(
  machine: Pick<CloudComputerMachine, 'reconnect'>,
  nowMs = Date.now(),
): boolean {
  const expiresAt = machine.reconnect?.expiresAt;
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed > nowMs;
}

export function isCloudComputerTransitioning(
  machine: Pick<CloudComputerMachine, 'status' | 'power'>,
): boolean {
  if (TRANSITIONING_MACHINE_STATUSES.has(machine.status)) return true;
  if (machine.power?.state && TRANSITIONING_POWER_STATES.has(machine.power.state)) return true;
  return false;
}

/**
 * Heuristic for likely lost-auth on a Tencent desktop Cloud Computer:
 * server reports `status === 'linked'` and `power.state === 'running'`,
 * Device Link reports offline, and the computer supports reconnect.
 */
export function isLikelyLostAuth(
  machine: Pick<CloudComputerMachine, 'status' | 'power' | 'reconnect'>,
  deviceOnline: boolean,
): boolean {
  return (
    machine.status === 'linked'
    && machine.power?.state === 'running'
    && !deviceOnline
    && Boolean(machine.reconnect)
  );
}
