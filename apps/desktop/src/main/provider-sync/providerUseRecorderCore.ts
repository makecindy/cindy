import {
  isProviderDeviceId,
  isProviderEntryKey,
  providerUseViaDemand,
  type ProviderDeviceStatusCode,
  type ProviderEntryKind,
  type ProviderListEntryFields,
  type ProviderSyncChange,
  type ProviderUseChoice,
} from '@cindy/model-providers/provider-use';
import {
  localProviderEntryKeys,
  providerNameWithoutEmail,
  type LocalProviderFact,
} from './localProviderFacts.js';
import type { ProviderDefinitionWrite, ProviderSync } from './providerSyncCore.js';

export const PROVIDER_USE_RECORD_DELAY_MS = 2_000;
export const PROVIDER_USE_RECORD_MAX_DELAY_MS = 10 * 60_000;
export const PROVIDER_USE_CLOSE_RETRY_MS = 60_000;
export const PROVIDER_USE_RECORD_PROMPT_RUNS = 6;
const MAX_VIA_DEVICES = 16;
const ENTRY_KINDS: ReadonlySet<string> = new Set<ProviderEntryKind>(['builtin', 'api', 'subscription', 'local-model', 'plugin-engine']);

export interface ProviderUseRecorderStorage {
  load(account: string): Promise<unknown>;
  update(account: string, change: (current: unknown) => unknown): Promise<void>;
}

export interface ProviderUseRecorderPorts {
  sync: Pick<ProviderSync, 'snapshot' | 'subscribe' | 'submit' | 'readDefinition' | 'writeDefinition' | 'reportStatus'>;
  storage: ProviderUseRecorderStorage;
  account(): string | null;
  deviceId(): string | null;
  device(): { name: string; platform: string } | null;
  readLocalProviders(): Promise<LocalProviderFact[] | null>;
  applyLocal?(fact: LocalProviderFact, choice: ProviderUseChoice): Promise<void>;
  remoteAccess?: {
    allowed(fact: LocalProviderFact): boolean;
    set(fact: LocalProviderFact, enabled: boolean): Promise<void>;
    depended?(fact: LocalProviderFact): boolean;
    inUse?(fact: LocalProviderFact): boolean;
  };
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  now(): number;
}

export interface ProviderUseLocalEntry {
  localId: string;
  kind: ProviderEntryKind;
  autoOpened: boolean;
}

export interface ProviderUseRecorder {
  start(): void;
  stop(): void;
  schedule(): void;
  ready(): boolean;
  local(): ReadonlyMap<string, ProviderUseLocalEntry>;
}

interface RecordedEntry {
  key: string;
  kind: ProviderEntryKind;
  name?: string;
  choice?: ProviderUseChoice;
  gone?: true;
  conflictWith?: string;
  def?: { hash: string; stamp: number };
  defPending?: { hash: string; at: number };
  auto?: { opened: boolean; seen: number };
}

interface DeviceRecord {
  device?: { name: string; platform: string };
  entries: Map<string, RecordedEntry>;
}

type Outcome = 'idle' | 'wrote' | 'failed' | 'unready';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function recordId(fact: Pick<LocalProviderFact, 'kind' | 'localId'>): string {
  return `${fact.kind}:${fact.localId}`;
}

function normalizeChoice(choice: ProviderUseChoice, deviceId: string): ProviderUseChoice {
  if (choice.mode !== 'via') return { mode: choice.mode };
  const via: string[] = [];
  for (const candidate of choice.via ?? []) {
    if (via.length >= MAX_VIA_DEVICES) break;
    if (isProviderDeviceId(candidate) && candidate !== deviceId && !via.includes(candidate)) via.push(candidate);
  }
  return via.length > 0 ? { mode: 'via', via } : { mode: 'direct' };
}

function sameChoice(a: ProviderUseChoice, b: ProviderUseChoice): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode !== 'via') return true;
  const left = a.via ?? [];
  const right = b.via ?? [];
  return left.length === right.length && left.every((deviceId, at) => deviceId === right[at]);
}

function parseChoice(raw: unknown): ProviderUseChoice | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.mode === 'direct' || raw.mode === 'off') return { mode: raw.mode };
  if (raw.mode !== 'via' || !Array.isArray(raw.via)) return undefined;
  const via = raw.via.filter(isProviderDeviceId);
  return via.length > 0 ? { mode: 'via', via } : undefined;
}

function parseEntry(raw: unknown): RecordedEntry | null {
  if (!isRecord(raw) || !isProviderEntryKey(raw.key)) return null;
  if (typeof raw.kind !== 'string' || !ENTRY_KINDS.has(raw.kind)) return null;
  const choice = parseChoice(raw.choice);
  const hash = isRecord(raw.def) && typeof raw.def.hash === 'string' ? raw.def.hash : undefined;
  const stamp = isRecord(raw.def) ? positive(raw.def.stamp) ?? 0 : 0;
  const pendingHash = isRecord(raw.defPending) && typeof raw.defPending.hash === 'string' ? raw.defPending.hash : undefined;
  const pendingAt = isRecord(raw.defPending) ? positive(raw.defPending.at) : undefined;
  const autoSeen = isRecord(raw.auto) ? positive(raw.auto.seen) : undefined;
  return {
    key: raw.key,
    kind: raw.kind as ProviderEntryKind,
    ...(typeof raw.name === 'string' && raw.name ? { name: raw.name } : {}),
    ...(choice ? { choice } : {}),
    ...(raw.gone === true ? { gone: true as const } : {}),
    ...(isProviderEntryKey(raw.conflictWith) ? { conflictWith: raw.conflictWith } : {}),
    ...(hash !== undefined ? { def: { hash, stamp } } : {}),
    ...(pendingHash !== undefined && pendingAt ? { defPending: { hash: pendingHash, at: pendingAt } } : {}),
    ...(autoSeen ? { auto: { opened: (raw.auto as Record<string, unknown>).opened === true, seen: autoSeen } } : {}),
  };
}

function isNewerRecord(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.v === 'number' && raw.v > 1;
}

function parseDeviceRecord(raw: unknown, deviceId: string): DeviceRecord {
  const entries = new Map<string, RecordedEntry>();
  const section = isRecord(raw) && isRecord(raw.devices) ? own(raw.devices, deviceId) : undefined;
  if (!isRecord(section)) return { entries };
  if (isRecord(section.entries)) {
    for (const [id, value] of Object.entries(section.entries)) {
      const entry = parseEntry(value);
      if (entry) entries.set(id, entry);
    }
  }
  const device = isRecord(section.device) && typeof section.device.name === 'string' && typeof section.device.platform === 'string'
    ? { name: section.device.name, platform: section.device.platform }
    : undefined;
  return { ...(device ? { device } : {}), entries };
}

function serializeDeviceRecord(record: DeviceRecord): Record<string, unknown> {
  return {
    ...(record.device ? { device: record.device } : {}),
    entries: Object.fromEntries([...record.entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? 'null';
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return `{${parts.join(',')}}`;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

export function createProviderUseRecorder(ports: ProviderUseRecorderPorts): ProviderUseRecorder {
  let started = false;
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerPrompt = false;
  let running = false;
  let again: 'prompt' | 'slow' | null = null;
  let streak = 0;
  let unready = 0;
  let closing = false;
  let lastFailure: string | null = null;
  const noted = new Set<string>();
  const parked = new Set<string>();
  let localEntries: ReadonlyMap<string, ProviderUseLocalEntry> = new Map();
  let localOwner: string | null = null;

  function note(mark: string, write: () => void): void {
    if (noted.has(mark)) return;
    noted.add(mark);
    write();
  }

  function skip(fact: LocalProviderFact, reason: string): void {
    note(`${recordId(fact)}\n${reason}`, () => {
      ports.log.info('provider not recorded in the account list', { kind: fact.kind, reason });
    });
  }

  async function runOnce(): Promise<Outcome> {
    if (!started) return 'idle';
    const account = ports.account();
    const deviceId = ports.deviceId();
    const local = ports.device();
    if (!account || !deviceId || !local) return 'idle';
    const still = () => started && ports.account() === account && ports.deviceId() === deviceId;
    const readable = () => {
      const view = ports.sync.snapshot();
      return view.phase !== 'off' && view.fresh && !view.unsupported && !view.unsupportedDevices.includes(deviceId) ? view : null;
    };
    if (!readable()) return 'idle';

    const facts = await ports.readLocalProviders();
    if (!still()) return 'idle';
    if (!facts) return 'unready';
    const raw = await ports.storage.load(account);
    if (!still()) return 'idle';
    if (isNewerRecord(raw)) {
      note('newer-record', () => ports.log.warn('provider use record was written by a newer version'));
      return 'idle';
    }
    const mine = parseDeviceRecord(raw, deviceId);
    const before = canonicalJson(serializeDeviceRecord(mine));
    const opening = readable();
    if (!opening) return 'idle';
    if (!own(opening.table.devices, deviceId)) mine.entries.clear();
    let wrote = false;
    let failed = false;

    const settleDefinition = (entry: RecordedEntry, hash: string, at: number, result: ProviderDefinitionWrite): boolean => {
      delete entry.defPending;
      if (result.status !== 'rejected') {
        entry.def = { hash, stamp: result.updatedAt };
        if (result.status === 'saved') wrote = true;
        return true;
      }
      if (result.reason === 'unavailable' || result.reason === 'signed-out') {
        entry.defPending = { hash, at };
        failed = true;
        return false;
      }
      ports.log.warn('provider definition not written', { reason: result.reason });
      entry.def = { hash, stamp: entry.def?.stamp ?? 0 };
      return true;
    };

    for (const fact of facts) {
      if (fact.kind !== 'api') continue;
      const hash = fact.fingerprint;
      if (!hash) {
        skip(fact, 'no-definition');
        continue;
      }
      const view = readable();
      if (!view) return 'idle';
      const known = mine.entries.get(recordId(fact));
      if (known) {
        if ((known.def?.hash === hash && !known.defPending) || own(view.index.entries, known.key)?.deleted) continue;
        const at = known.defPending?.hash === hash ? known.defPending.at : ports.now();
        const base = known.def?.stamp;
        const change = { fingerprint: hash, at, ...(base ? { base } : {}) };
        settleDefinition(known, hash, at, await ports.sync.writeDefinition(known.key, change));
        if (!still()) return 'idle';
        continue;
      }
      const mark = `${account}\n${fact.localId}\n${hash}`;
      if (parked.has(mark)) continue;
      const keys = localProviderEntryKeys(fact, deviceId);
      if (!keys) {
        skip(fact, 'key');
        continue;
      }
      const listed = own(view.index.entries, keys.natural);
      if (listed?.deleted) {
        skip(fact, 'removed');
        continue;
      }
      let conflict = listed !== undefined && listed.kind !== 'api';
      if (!conflict) {
        const read = await ports.sync.readDefinition(keys.natural);
        if (!still()) return 'idle';
        if (read.status === 'unavailable') {
          failed = true;
          continue;
        }
        if (read.status === 'unsupported') {
          parked.add(mark);
          skip(fact, 'newer-definition');
          continue;
        }
        if (read.definition?.fingerprint === hash) {
          mine.entries.set(recordId(fact), { key: keys.natural, kind: 'api', def: { hash, stamp: read.definition.updatedAt } });
          continue;
        }
        conflict = read.definition !== null;
      }
      if (conflict && (!keys.conflict || own(view.index.entries, keys.conflict)?.deleted)) {
        parked.add(mark);
        skip(fact, keys.conflict ? 'removed' : 'key');
        continue;
      }
      const entry: RecordedEntry = conflict
        ? { key: keys.conflict!, kind: 'api', conflictWith: keys.natural }
        : { key: keys.natural, kind: 'api' };
      const at = ports.now();
      const result = await ports.sync.writeDefinition(entry.key, { fingerprint: hash, at, ...(conflict ? {} : { ifAbsent: true as const }) });
      if (!still()) return 'idle';
      if (!conflict && result.status === 'superseded') {
        failed = true;
        continue;
      }
      if (settleDefinition(entry, hash, at, result)) mine.entries.set(recordId(fact), entry);
    }

    const view = readable();
    if (!view) return 'idle';
    const plan: Array<{ change: ProviderSyncChange; done(): void }> = [];
    const device = {
      name: providerNameWithoutEmail(local.name, 'Computer'),
      platform: (local.platform.trim() || 'unknown').slice(0, 32),
    };
    const registered = own(view.table.devices, deviceId);
    const sameDevice = (other: { name: string; platform: string } | undefined) =>
      other !== undefined && other.name === device.name && other.platform === device.platform;
    if (!registered) {
      plan.push({
        change: { type: 'device.register', deviceId, ...device, legacy: true, migratedAt: ports.now() },
        done: () => { mine.device = device; },
      });
    } else if (!sameDevice(mine.device)) {
      if (sameDevice(registered)) mine.device = device;
      else plan.push({ change: { type: 'device.register', deviceId, ...device }, done: () => { mine.device = device; } });
    }

    const statuses: Record<string, ProviderDeviceStatusCode> = {};
    const present = new Set<string>();
    const claimed = new Set<string>();
    const applies: Array<{ fact: LocalProviderFact; choice: ProviderUseChoice; done(): void }> = [];
    const serving: Array<{ fact: LocalProviderFact; recorded: RecordedEntry; direct: boolean }> = [];
    const knownLocal: Array<{ key: string; fact: LocalProviderFact }> = [];
    for (const fact of facts) {
      const id = recordId(fact);
      present.add(id);
      let entry = mine.entries.get(id);
      if (!entry) {
        if (fact.kind === 'api') continue;
        const keys = localProviderEntryKeys(fact, deviceId);
        if (!keys) {
          if (fact.presence !== 'known') skip(fact, 'key');
          continue;
        }
        if (fact.presence === 'known') {
          const listed = own(view.index.entries, keys.natural);
          if (!listed || listed.deleted || listed.kind !== fact.kind) continue;
          if (!claimed.has(keys.natural)) {
            claimed.add(keys.natural);
            knownLocal.push({ key: keys.natural, fact });
            statuses[keys.natural] = fact.status;
            const cell = registered ? own(own(view.table.cells, keys.natural), deviceId) : undefined;
            if (cell && !cell.unsupported && cell.mode !== 'direct' && ports.applyLocal) {
              const wanted = normalizeChoice(cell, deviceId);
              if (!sameChoice(normalizeChoice(fact.use, deviceId), wanted)) {
                const knownEntry: RecordedEntry = { key: keys.natural, kind: fact.kind };
                applies.push({
                  fact,
                  choice: wanted,
                  done: () => {
                    knownEntry.choice = wanted;
                    mine.entries.set(id, knownEntry);
                  },
                });
              }
            }
          }
          continue;
        }
        entry = { key: keys.natural, kind: fact.kind };
      }
      const recorded = entry;
      if (claimed.has(recorded.key)) {
        skip(fact, 'duplicate');
        continue;
      }
      const listed = own(view.index.entries, recorded.key);
      if (listed?.deleted) {
        skip(fact, 'removed');
        continue;
      }
      if (listed && listed.kind !== fact.kind) {
        skip(fact, 'kind');
        continue;
      }
      claimed.add(recorded.key);
      mine.entries.set(id, recorded);
      if (!listed) {
        const fields: ProviderListEntryFields = {
          kind: fact.kind,
          name: fact.name,
          ...(fact.family ? { family: fact.family } : {}),
          ...(fact.kind === 'local-model' ? { homeDeviceId: deviceId } : {}),
          ...(recorded.conflictWith ? { conflictWith: recorded.conflictWith } : {}),
        };
        plan.push({
          change: { type: 'entry.add', entryKey: recorded.key, entry: fields, migrated: true },
          done: () => { recorded.name = fact.name; },
        });
      } else if (recorded.name !== fact.name) {
        if (recorded.name === undefined || listed.name === fact.name) recorded.name = fact.name;
        else {
          plan.push({
            change: { type: 'entry.update', entryKey: recorded.key, patch: { name: fact.name } },
            done: () => { recorded.name = fact.name; },
          });
        }
      }

      const desired = normalizeChoice(fact.use, deviceId);
      const cell = registered ? own(own(view.table.cells, recorded.key), deviceId) : undefined;
      const record = () => {
        recorded.choice = desired;
        delete recorded.gone;
      };
      let using = desired;
      if (cell && !cell.unsupported && sameChoice(cell, desired)) record();
      else if (!cell || !recorded.choice || !sameChoice(recorded.choice, desired)) {
        plan.push({ change: { type: 'cell.set', entryKey: recorded.key, deviceId, choice: desired }, done: record });
      } else if (!cell.unsupported && ports.applyLocal) {
        const wanted = normalizeChoice(cell, deviceId);
        using = wanted;
        applies.push({
          fact,
          choice: wanted,
          done: () => {
            recorded.choice = wanted;
            delete recorded.gone;
          },
        });
      }
      if (ports.remoteAccess) serving.push({ fact, recorded, direct: using.mode === 'direct' });
      statuses[recorded.key] = fact.status;
    }

    for (const [id, recorded] of [...mine.entries]) {
      if (present.has(id)) continue;
      if (claimed.has(recorded.key)) {
        mine.entries.delete(id);
        continue;
      }
      if (own(view.index.entries, recorded.key)?.deleted) continue;
      if (recorded.kind === 'plugin-engine') {
        statuses[recorded.key] = 'not-installed';
        continue;
      }
      if (recorded.gone) continue;
      const off: ProviderUseChoice = { mode: 'off' };
      const cell = registered ? own(own(view.table.cells, recorded.key), deviceId) : undefined;
      const record = () => {
        recorded.choice = off;
        recorded.gone = true;
      };
      if (cell && !cell.unsupported && sameChoice(cell, off)) record();
      else plan.push({ change: { type: 'cell.set', entryKey: recorded.key, deviceId, choice: off }, done: record });
    }

    const results = await Promise.all(plan.map((item) => ports.sync.submit(item.change)));
    if (!still()) return 'idle';
    results.forEach((result, at) => {
      if (result.status !== 'rejected') {
        wrote = true;
        plan[at]!.done();
      } else if (result.reason === 'invalid' || result.reason === 'unsupported' || result.reason === 'too-large') {
        const reason = result.reason;
        note(`not-written\n${reason}`, () => ports.log.warn('provider use change not written', { reason }));
      } else {
        failed = true;
      }
    });
    for (const item of applies) {
      if (!still()) return 'idle';
      try {
        await ports.applyLocal!(item.fact, item.choice);
        item.done();
        wrote = true;
      } catch (error) {
        failed = true;
        note(`apply\n${errorCode(error)}`, () => ports.log.warn('provider use could not be applied here', { code: errorCode(error) }));
      }
    }
    if (!still()) return 'idle';

    if (ports.remoteAccess) {
      const access = ports.remoteAccess;
      const latest = readable();
      if (!latest) return 'idle';
      const useFacts = { index: latest.index, table: latest.table, statuses: latest.statuses };
      for (const { fact, recorded, direct } of serving) {
        const demand = direct ? providerUseViaDemand(useFacts, recorded.key, deviceId) : { deviceIds: [], latest: 0 };
        const allowed = access.allowed(fact);
        const auto = recorded.auto;
        try {
          if (demand.deviceIds.length === 0) {
            if (auto?.opened && allowed) {
              if (access.inUse?.(fact)) {
                closing = true;
              } else if (!access.depended?.(fact)) {
                await access.set(fact, false);
                delete recorded.auto;
              }
            } else if (auto) {
              delete recorded.auto;
            }
          } else if (demand.latest > (auto?.seen ?? 0)) {
            if (!allowed) await access.set(fact, true);
            recorded.auto = { opened: !allowed || auto?.opened === true, seen: demand.latest };
          } else if (auto?.opened && !allowed) {
            recorded.auto = { opened: false, seen: auto.seen };
          }
        } catch (error) {
          failed = true;
          note(`access\n${errorCode(error)}`, () => ports.log.warn('remote access could not follow the table', { code: errorCode(error) }));
        }
        if (!still()) return 'idle';
      }
    }

    ports.sync.reportStatus(statuses);

    const nextLocal = new Map<string, ProviderUseLocalEntry>();
    for (const { key, fact } of knownLocal) {
      nextLocal.set(key, { localId: fact.localId, kind: fact.kind, autoOpened: false });
    }
    for (const fact of facts) {
      const recorded = mine.entries.get(recordId(fact));
      if (recorded && claimed.has(recorded.key)) {
        nextLocal.set(recorded.key, { localId: fact.localId, kind: fact.kind, autoOpened: recorded.auto?.opened === true });
      }
    }
    localEntries = nextLocal;
    localOwner = account;

    const after = serializeDeviceRecord(mine);
    if (canonicalJson(after) !== before) {
      await ports.storage.update(account, (current) => {
        if (isNewerRecord(current)) throw new Error('provider use record was written by a newer version');
        const devices = isRecord(current) && isRecord(current.devices) ? current.devices : {};
        return { v: 1, devices: { ...devices, [deviceId]: after } };
      });
    }
    return failed ? 'failed' : wrote ? 'wrote' : 'idle';
  }

  function delay(prompt: boolean): number {
    const steps = prompt ? Math.max(0, streak - PROVIDER_USE_RECORD_PROMPT_RUNS) : streak + unready;
    return Math.min(PROVIDER_USE_RECORD_MAX_DELAY_MS, PROVIDER_USE_RECORD_DELAY_MS * 2 ** Math.min(steps, 16));
  }

  function arm(prompt: boolean, wait = delay(prompt)): void {
    if (!started) return;
    if (running) {
      if (prompt || again === null) again = prompt ? 'prompt' : 'slow';
      return;
    }
    if (timer) {
      if (!prompt || timerPrompt) return;
      clearTimeout(timer);
    }
    timerPrompt = prompt;
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, wait);
  }

  async function run(): Promise<void> {
    running = true;
    again = null;
    closing = false;
    let outcome: Outcome;
    try {
      outcome = await runOnce();
      lastFailure = null;
    } catch (error) {
      const code = errorCode(error);
      if (lastFailure !== code) ports.log.warn('provider use record failed', { code });
      lastFailure = code;
      outcome = 'failed';
    }
    running = false;
    if (outcome === 'unready') {
      unready += 1;
    } else {
      unready = 0;
      streak = outcome === 'idle' ? 0 : streak + 1;
    }
    const next = takeAgain() ?? (outcome === 'failed' || outcome === 'unready' ? 'slow' : null);
    if (next) arm(next === 'prompt');
    else if (closing) arm(false, PROVIDER_USE_CLOSE_RETRY_MS);
  }

  function takeAgain(): 'prompt' | 'slow' | null {
    const asked = again;
    again = null;
    return asked;
  }

  function ready(): boolean {
    return started && localOwner !== null && localOwner === ports.account();
  }

  return {
    start() {
      if (started) return;
      started = true;
      unsubscribe = ports.sync.subscribe(() => arm(false));
      arm(true);
    },
    stop() {
      started = false;
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
      again = null;
      streak = 0;
      unready = 0;
      localEntries = new Map();
      localOwner = null;
    },
    schedule: () => arm(true),
    ready,
    local() {
      return ready() ? localEntries : new Map();
    },
  };
}
