import {
  JS_ERROR_FRAME_KEYS,
  JS_ERROR_KINDS,
  JS_ERROR_NAMES,
  safeJsErrorBundleSource,
  safeJsErrorComponent,
  safeJsErrorReason,
  type JsErrorComponent,
} from "./diagnosticEvents";
import { crashEvidence, safeCrashScene, safeProcessEvidence } from "./androidCrashEvidence";
import { mobileDebugLog } from "./mobileDebugLog";
import { redactMobileDebugText } from "./mobileDebugRecord";

export const NATIVE_CRASH_SOURCES = ["exit_info", "uncaught_java"] as const;
export type NativeCrashSource = (typeof NATIVE_CRASH_SOURCES)[number];

export const NATIVE_CRASH_REASONS = [
  "java_crash",
  "native_crash",
  "anr",
  "low_memory",
  "excessive_resource",
  "init_failure",
  "signaled",
] as const;
export type NativeCrashReason = (typeof NATIVE_CRASH_REASONS)[number];

export const NATIVE_MEMORY_BUCKETS = [
  "<128m",
  "128m-256m",
  "256m-512m",
  "512m-1g",
  "1g+",
] as const;
export type NativeMemoryBucket = (typeof NATIVE_MEMORY_BUCKETS)[number];

export interface NativeCrashRecord {
  id: string;
  source: NativeCrashSource;
  timestampMs: number;
  pid: number;
  reason: NativeCrashReason;
  status: number;
  foreground?: boolean;
  scene?: string;
  origin?: string;
  work?: string;
  anr?: string;
  resource?: string;
  summaryMs?: number;
  pssBucket?: NativeMemoryBucket;
  exceptionClass?: string;
  threadName?: string;
  detailTrace?: string;
  autoReported: boolean;
}

export const LAUNCH_JS_CRASH_STAGES = ["launch", "runtime"] as const;
export type LaunchJsCrashStage = (typeof LAUNCH_JS_CRASH_STAGES)[number];

export interface LaunchJsCrashRecord {
  id: string;
  timestampMs: number;
  kind: (typeof JS_ERROR_KINDS)[number];
  name: (typeof JS_ERROR_NAMES)[number];
  stage?: LaunchJsCrashStage;
  component?: JsErrorComponent;
  reason?: string;
  source?: string;
  line1?: number;
  column1?: number;
  line2?: number;
  column2?: number;
  line3?: number;
  column3?: number;
  autoReported: boolean;
}

export interface StoredCrashDiagnosticsSnapshot {
  nativeCrashes: NativeCrashRecord[];
  launchJsCrashes: LaunchJsCrashRecord[];
}

export interface NativeCrashDiagnosticsModule {
  updateCrashScene?: (state: string, action: string, origin: string, work: string) => Promise<void>;
  readCrashRecords?: () => Promise<string>;
  acknowledgeAutoReported?: (ids: string[]) => Promise<boolean>;
  clearStoredCrashes?: () => Promise<boolean>;
}

export interface LaunchCrashStorageAdapter {
  readSync(): string | null;
  readAsync(): Promise<string | null>;
  writeSync(value: string): void;
  remove(): void;
}

const MAX_STORED_RECORDS = 5;
const MAX_NATIVE_RECORDS = 24;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const NATIVE_TOMBSTONE_MERGE_BEFORE_MS = 15_000;
const NATIVE_TOMBSTONE_MERGE_AFTER_MS = 2_000;
const NATIVE_ORIGIN_START_SKEW_MS = 1_000;
const FAULT_HEADER_RE = /^native-fault: tid=([1-9]\d{0,9}) signal=([1-9]|[1-5]\d|6[0-4]) code=(-?\d{1,10})$/;
const ORIGIN_START_RE = /\|start=(\d{1,14})\|/;
const NATIVE_SIGNAL_BY_NAME: Readonly<Record<string, number>> = {
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGSYS: 31,
};
const NATIVE_SIGNAL_BY_PREFIX: readonly (readonly [string, number])[] = [
  ["ILL_", 4],
  ["BUS_", 7],
  ["FPE_", 8],
  ["SEGV_", 11],
];
const MAX_DETAIL_TRACE_CHARS = 8192;
const LAUNCH_JS_CRASH_FILE = "launch-js-crashes.json";
const SAFE_CLASS_RE = /^[A-Za-z0-9_.$]{1,120}$/;
const SAFE_THREAD_RE = /^[A-Za-z0-9_.\-:#]{1,48}$/;

let nativeModuleOverride: (() => NativeCrashDiagnosticsModule | null) | null = null;
let launchStorageOverride: LaunchCrashStorageAdapter | null = null;

export function setCrashDiagnosticsTestOverrides(overrides: {
  nativeModule?: (() => NativeCrashDiagnosticsModule | null) | null;
  launchStorage?: LaunchCrashStorageAdapter | null;
}): void {
  if ("nativeModule" in overrides) nativeModuleOverride = overrides.nativeModule ?? null;
  if ("launchStorage" in overrides) launchStorageOverride = overrides.launchStorage ?? null;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e14;
}

function getPlatformOs(): string | null {
  try {
    const rn = require("react-native") as { Platform?: { OS?: string } };
    return typeof rn?.Platform?.OS === "string" ? rn.Platform.OS : null;
  } catch {
    return null;
  }
}

function getNativeModule(): NativeCrashDiagnosticsModule | null {
  if (nativeModuleOverride) return nativeModuleOverride();
  try {
    if (getPlatformOs() !== "android") return null;
    const { requireOptionalNativeModule } =
      require("expo-modules-core") as typeof import("expo-modules-core");
    return requireOptionalNativeModule<NativeCrashDiagnosticsModule>("CindyCrashDiagnostics") ?? null;
  } catch {
    return null;
  }
}

let resetScene: (() => void) | undefined;

export function setCrashSceneReset(reset: (() => void) | undefined): void {
  resetScene = reset;
}

export function supportsCrashScene(): boolean {
  return typeof getNativeModule()?.updateCrashScene === "function";
}

export function updateCrashScene(state: string, action: string, origin = "", work = ""): void {
  try {
    void getNativeModule()?.updateCrashScene?.(state, action, origin, work).catch(() => undefined);
  } catch {
  }
}

interface ExpoFileHandleLike {
  size?: number | null;
  readBytesSync?(length: number): Uint8Array;
  close(): void;
}

interface ExpoFileLike {
  exists: boolean;
  create?(options?: { intermediates?: boolean; overwrite?: boolean }): void;
  delete(): void;
  text?(): Promise<string>;
  textSync?(): string;
  open?(): ExpoFileHandleLike;
  writeSync?(value: string): void;
  write?(value: string): unknown;
}

interface ExpoDirectoryLike {
  exists: boolean;
  create(options?: { intermediates?: boolean; idempotent?: boolean }): void;
}

export interface ExpoFileSystemLike {
  Directory: new (...uris: unknown[]) => ExpoDirectoryLike;
  File: new (...uris: unknown[]) => ExpoFileLike;
  Paths: { document?: unknown };
}

export function createExpoLaunchCrashStorage(
  fs: ExpoFileSystemLike | null | undefined,
): LaunchCrashStorageAdapter | null {
  if (typeof fs?.Directory !== "function" || typeof fs?.File !== "function" || !fs?.Paths?.document) {
    return null;
  }
  const getDirectory = () => new fs.Directory(fs.Paths.document, "cindy-debug");
  const getFile = (ensureDir: boolean): ExpoFileLike | null => {
    const dir = getDirectory();
    if (!dir.exists) {
      if (!ensureDir) return null;
      dir.create({ intermediates: true, idempotent: true });
    }
    return new fs.File(dir, LAUNCH_JS_CRASH_FILE);
  };
  const readSyncFrom = (file: ExpoFileLike | null): string | null => {
    if (!file || !file.exists) return null;
    if (typeof file.textSync === "function") {
      return file.textSync();
    }
    if (typeof file.open === "function") {
      const handle = file.open();
      try {
        const size = handle.size ?? 0;
        if (size <= 0 || size > 64 * 1024 || typeof handle.readBytesSync !== "function") return null;
        const bytes = handle.readBytesSync(size);
        return new TextDecoder().decode(bytes);
      } finally {
        handle.close();
      }
    }
    return null;
  };
  return {
    readSync() {
      try {
        return readSyncFrom(getFile(false));
      } catch {
        return null;
      }
    },
    async readAsync() {
      try {
        const file = getFile(false);
        if (!file || !file.exists) return null;
        if (typeof file.text === "function") return await file.text();
        return readSyncFrom(file);
      } catch {
        return null;
      }
    },
    writeSync(value: string) {
      const file = getFile(true);
      if (!file) return;
      const hasWriteSync = typeof file.writeSync === "function";
      const hasLegacyWrite = !hasWriteSync && typeof file.write === "function";
      if (!hasWriteSync && !hasLegacyWrite) return;
      if (!file.exists && typeof file.create === "function") {
        try {
          file.create({ intermediates: true, overwrite: true });
        } catch {
        }
      }
      if (hasWriteSync) {
        file.writeSync!(value);
      } else {
        file.write!(value);
      }
    },
    remove() {
      const file = getFile(false);
      if (file?.exists) file.delete();
    },
  };
}

function createDefaultLaunchStorage(): LaunchCrashStorageAdapter | null {
  try {
    const fs = require("expo-file-system") as ExpoFileSystemLike;
    return createExpoLaunchCrashStorage(fs);
  } catch {
    return null;
  }
}

function getLaunchStorage(): LaunchCrashStorageAdapter | null {
  return launchStorageOverride ?? createDefaultLaunchStorage();
}

export function parseNativeCrashRecords(raw: unknown, now = Date.now()): NativeCrashRecord[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const minTs = now - RETENTION_MS;
  const maxTs = now + 60_000;
  const records: NativeCrashRecord[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim().slice(0, 80) : "";
    if (!id || seen.has(id)) continue;
    const source = NATIVE_CRASH_SOURCES.find((value) => value === row.source);
    const reason = NATIVE_CRASH_REASONS.find((value) => value === row.reason);
    const timestampMs = row.timestampMs;
    if (!source || !reason || !isFiniteNonNegative(timestampMs) || timestampMs < minTs || timestampMs > maxTs) {
      continue;
    }
    const pid = isFiniteNonNegative(row.pid) ? Math.round(row.pid) : 0;
    const status = typeof row.status === "number" && Number.isFinite(row.status) && row.status >= 0 && row.status <= 65535
      ? Math.round(row.status)
      : 0;
    const foreground = typeof row.foreground === "boolean" ? row.foreground : undefined;
    const scene = safeCrashScene(row.scene);
    const pssBucket = NATIVE_MEMORY_BUCKETS.find((value) => value === row.pssBucket);
    const exceptionClass = typeof row.exceptionClass === "string" && SAFE_CLASS_RE.test(row.exceptionClass)
      ? row.exceptionClass
      : undefined;
    const threadName = typeof row.threadName === "string" && SAFE_THREAD_RE.test(row.threadName)
      ? row.threadName
      : undefined;
    const rawTrace = typeof row.detailTrace === "string" ? row.detailTrace.trim() : "";
    const detailTrace = rawTrace
      ? rawTrace
          .split("\n")
          .map((line) => redactMobileDebugText(line))
          .join("\n")
          .slice(0, MAX_DETAIL_TRACE_CHARS)
      : undefined;
    seen.add(id);
    records.push({
      id,
      source,
      timestampMs: Math.round(timestampMs),
      pid,
      reason,
      status,
      foreground,
      ...(scene ? { scene } : {}),
      ...safeProcessEvidence(row),
      ...(pssBucket ? { pssBucket } : {}),
      ...(exceptionClass ? { exceptionClass } : {}),
      ...(threadName ? { threadName } : {}),
      ...(detailTrace ? { detailTrace } : {}),
      autoReported: row.autoReported === true,
    });
    if (records.length >= MAX_NATIVE_RECORDS) break;
  }
  return records;
}

export interface CoalescedNativeCrashRecords {
  records: NativeCrashRecord[];
  duplicateIdsByRecordId: Map<string, string[]>;
  foldedIdsByRecordId: Map<string, string[]>;
  alreadyReportedDuplicateIds: string[];
}

interface NativeFaultIdentity {
  tid: number;
  signal: number;
  code: number;
}

interface NativeCrashEvidenceSignature {
  fault?: NativeFaultIdentity;
  signals: Set<number>;
}

function isBareNativeTombstoneRecord(record: NativeCrashRecord): boolean {
  return (
    record.source === "exit_info" &&
    record.reason === "native_crash" &&
    record.pid > 0 &&
    record.status === 0 &&
    record.foreground !== true &&
    record.pssBucket === undefined &&
    record.scene === undefined &&
    record.origin === undefined &&
    record.work === undefined &&
    record.anr === undefined &&
    record.resource === undefined &&
    record.exceptionClass === undefined &&
    record.threadName === undefined
  );
}

function parseOriginStartMs(origin?: string): number | undefined {
  if (!origin) return undefined;
  const match = ORIGIN_START_RE.exec(origin);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function extractNativeEvidenceSignature(record: NativeCrashRecord): NativeCrashEvidenceSignature {
  const signals = new Set<number>();
  if (record.status >= 1 && record.status <= 64) {
    signals.add(record.status);
  }
  const verified = crashEvidence("native_crash", record.detailTrace);
  let fault: NativeFaultIdentity | undefined;
  if (verified.stack) {
    const lines = verified.stack.split("\n");
    const header = FAULT_HEADER_RE.exec(lines[0] ?? "");
    if (header) {
      fault = {
        tid: Number(header[1]),
        signal: Number(header[2]),
        code: Number(header[3]),
      };
      signals.add(fault.signal);
    }
    for (const line of lines) {
      if (!line.startsWith("native-tombstone-signals: ")) continue;
      for (const token of line.slice("native-tombstone-signals: ".length).split(", ")) {
        const direct = NATIVE_SIGNAL_BY_NAME[token];
        if (direct !== undefined) {
          signals.add(direct);
          continue;
        }
        for (const [prefix, signal] of NATIVE_SIGNAL_BY_PREFIX) {
          if (token.startsWith(prefix)) {
            signals.add(signal);
            break;
          }
        }
      }
    }
  }
  return { ...(fault ? { fault } : {}), signals };
}

function areCrashSignaturesCompatible(
  left: NativeCrashEvidenceSignature,
  right: NativeCrashEvidenceSignature,
): boolean {
  if (left.fault && right.fault) {
    if (
      left.fault.signal !== right.fault.signal ||
      left.fault.tid !== right.fault.tid ||
      left.fault.code !== right.fault.code
    ) {
      return false;
    }
  }
  if (left.signals.size > 0 && right.signals.size > 0) {
    for (const signal of left.signals) {
      if (right.signals.has(signal)) return true;
    }
    return false;
  }
  return true;
}

function nativeEvidenceRank(kind: unknown, stack: unknown): readonly [number, number] {
  const stackLen = typeof stack === "string" ? stack.length : 0;
  if (kind === "native_frames" || kind === "native_frames_truncated") return [4, stackLen];
  if (kind === "native_tokens" || kind === "native_tokens_truncated") return [3, stackLen];
  if (typeof kind === "string" && kind.startsWith("native_trace_")) {
    return [stackLen > 0 ? 2 : 1, stackLen];
  }
  return [0, 0];
}

export function isStrongerNativeCrashEvidence(
  candidate: { kind?: unknown; stack?: unknown },
  current: { kind?: unknown; stack?: unknown },
): boolean {
  const [candTier, candLen] = nativeEvidenceRank(candidate.kind, candidate.stack);
  const [currTier, currLen] = nativeEvidenceRank(current.kind, current.stack);
  return candTier > currTier || (candTier === currTier && candLen > currLen);
}

function compareTracePreference(
  candidate: { id: string; trace: string; evidence: { kind?: unknown; stack?: unknown } },
  current: { id: string; trace?: string; evidence: { kind?: unknown; stack?: unknown } },
): boolean {
  const [candTier, candLen] = nativeEvidenceRank(candidate.evidence.kind, candidate.evidence.stack);
  const [currTier, currLen] = nativeEvidenceRank(current.evidence.kind, current.evidence.stack);
  if (candTier !== currTier) return candTier > currTier;
  if (candLen !== currLen) return candLen > currLen;
  if (candTier === 0) return false;
  return current.trace !== undefined && candidate.id < current.id;
}

export function coalesceNativeCrashRecords(
  records: readonly NativeCrashRecord[],
): CoalescedNativeCrashRecords {
  const primaries: Array<{
    record: NativeCrashRecord;
    startMs?: number;
    signature: NativeCrashEvidenceSignature;
  }> = [];
  for (const record of records) {
    if (record.source === "exit_info" && record.reason === "native_crash" && record.pid > 0 && !isBareNativeTombstoneRecord(record)) {
      primaries.push({
        record,
        startMs: parseOriginStartMs(record.origin),
        signature: extractNativeEvidenceSignature(record),
      });
    }
  }

  const candidatesByPrimaryId = new Map<
    string,
    Array<{ record: NativeCrashRecord; signature: NativeCrashEvidenceSignature }>
  >();

  for (const record of records) {
    if (!isBareNativeTombstoneRecord(record)) continue;
    const candidateSig = extractNativeEvidenceSignature(record);
    let matchedPrimaryId: string | null = null;
    let ambiguous = false;
    for (const primary of primaries) {
      if (primary.record.pid !== record.pid || primary.record.id === record.id) continue;
      const delta = primary.record.timestampMs - record.timestampMs;
      if (delta < -NATIVE_TOMBSTONE_MERGE_AFTER_MS || delta > NATIVE_TOMBSTONE_MERGE_BEFORE_MS) continue;
      if (primary.startMs !== undefined && record.timestampMs < primary.startMs - NATIVE_ORIGIN_START_SKEW_MS) {
        continue;
      }
      if (!areCrashSignaturesCompatible(primary.signature, candidateSig)) continue;
      if (matchedPrimaryId !== null) {
        ambiguous = true;
        break;
      }
      matchedPrimaryId = primary.record.id;
    }
    if (!matchedPrimaryId || ambiguous) continue;
    const list = candidatesByPrimaryId.get(matchedPrimaryId) ?? [];
    list.push({ record, signature: candidateSig });
    candidatesByPrimaryId.set(matchedPrimaryId, list);
  }

  const mergedTraceByPrimaryId = new Map<string, string>();
  const mergedAutoReportedByPrimaryId = new Map<string, boolean>();
  const duplicateIdsByRecordId = new Map<string, string[]>();
  const foldedIdsByRecordId = new Map<string, string[]>();
  const alreadyReportedDuplicateIds: string[] = [];
  const foldedIds = new Set<string>();

  for (const primary of primaries) {
    const matched = candidatesByPrimaryId.get(primary.record.id);
    if (!matched || matched.length === 0) continue;
    let twinsConsistent = true;
    for (let left = 0; left < matched.length && twinsConsistent; left += 1) {
      for (let right = left + 1; right < matched.length; right += 1) {
        if (!areCrashSignaturesCompatible(matched[left]!.signature, matched[right]!.signature)) {
          twinsConsistent = false;
          break;
        }
      }
    }
    if (!twinsConsistent) continue;

    let bestTrace: { id: string; trace?: string; evidence: { kind?: unknown; stack?: unknown } } = {
      id: primary.record.id,
      trace: primary.record.detailTrace,
      evidence: crashEvidence("native_crash", primary.record.detailTrace),
    };
    const twinIds: string[] = [];
    let anyReported = primary.record.autoReported;
    for (const item of matched) {
      foldedIds.add(item.record.id);
      twinIds.push(item.record.id);
      if (item.record.autoReported) anyReported = true;
      if (item.record.detailTrace) {
        const candidateEvidence = crashEvidence("native_crash", item.record.detailTrace);
        if (
          compareTracePreference(
            { id: item.record.id, trace: item.record.detailTrace, evidence: candidateEvidence },
            bestTrace,
          )
        ) {
          bestTrace = { id: item.record.id, trace: item.record.detailTrace, evidence: candidateEvidence };
        }
      }
    }
    foldedIdsByRecordId.set(primary.record.id, twinIds);
    if (bestTrace.trace !== primary.record.detailTrace && bestTrace.trace !== undefined) {
      mergedTraceByPrimaryId.set(primary.record.id, bestTrace.trace);
    }
    if (anyReported) {
      mergedAutoReportedByPrimaryId.set(primary.record.id, true);
      if (!primary.record.autoReported) {
        alreadyReportedDuplicateIds.push(primary.record.id);
      }
      for (const item of matched) {
        if (!item.record.autoReported) {
          alreadyReportedDuplicateIds.push(item.record.id);
        }
      }
    } else {
      duplicateIdsByRecordId.set(primary.record.id, twinIds);
    }
  }

  const output: NativeCrashRecord[] = [];
  for (const record of records) {
    if (foldedIds.has(record.id)) continue;
    const upgradedTrace = mergedTraceByPrimaryId.get(record.id);
    const mergedReported = mergedAutoReportedByPrimaryId.get(record.id);
    if (upgradedTrace !== undefined || mergedReported !== undefined) {
      output.push({
        ...record,
        ...(upgradedTrace !== undefined ? { detailTrace: upgradedTrace } : {}),
        ...(mergedReported !== undefined ? { autoReported: mergedReported } : {}),
      });
    } else {
      output.push(record);
    }
  }
  return {
    records: output,
    duplicateIdsByRecordId,
    foldedIdsByRecordId,
    alreadyReportedDuplicateIds,
  };
}

export function parseLaunchJsCrashRecords(raw: unknown, now = Date.now()): LaunchJsCrashRecord[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const minTs = now - RETENTION_MS;
  const maxTs = now + 60_000;
  const records: LaunchJsCrashRecord[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim().slice(0, 80) : "";
    if (!id || seen.has(id)) continue;
    const kind = JS_ERROR_KINDS.find((value) => value === row.kind);
    const name = JS_ERROR_NAMES.find((value) => value === row.name) ?? "other";
    const timestampMs = row.timestampMs;
    if (!kind || !isFiniteNonNegative(timestampMs) || timestampMs < minTs || timestampMs > maxTs) {
      continue;
    }
    const stage = LAUNCH_JS_CRASH_STAGES.find((value) => value === row.stage);
    const component = safeJsErrorComponent(row.component);
    const reason = safeJsErrorReason(row.reason);
    const source = safeJsErrorBundleSource(row.source);
    const record: LaunchJsCrashRecord = {
      id,
      timestampMs: Math.round(timestampMs),
      kind,
      name,
      ...(stage ? { stage } : {}),
      ...(component ? { component } : {}),
      ...(reason ? { reason } : {}),
      ...(source ? { source } : {}),
      autoReported: row.autoReported === true,
    };
    for (const key of JS_ERROR_FRAME_KEYS) {
      const value = row[key];
      if (isFiniteNonNegative(value)) record[key] = Math.round(value);
    }
    seen.add(id);
    records.push(record);
    if (records.length >= MAX_STORED_RECORDS) break;
  }
  return records;
}

export function persistLaunchWindowJsCrash(
  kind: (typeof JS_ERROR_KINDS)[number],
  fields: Readonly<Record<string, number | string>>,
  now = Date.now(),
): void {
  try {
    const storage = getLaunchStorage();
    if (!storage) return;
    const existing = parseLaunchJsCrashRecords(storage.readSync() ?? "[]", now);
    const name = JS_ERROR_NAMES.find((value) => value === fields.name) ?? "other";
    const line1 = isFiniteNonNegative(fields.line1) ? Math.round(fields.line1) : undefined;
    const column1 = isFiniteNonNegative(fields.column1) ? Math.round(fields.column1) : undefined;
    const id = `launch-js:${Math.round(now)}:${kind}:${name}:${line1 ?? 0}:${column1 ?? 0}`;
    const duplicate = existing.some(
      (item) =>
        item.name === name &&
        item.line1 === line1 &&
        item.column1 === column1 &&
        Math.abs(now - item.timestampMs) <= 2_000 &&
        (item.kind === kind || (item.kind === "render" && kind === "uncaught")),
    );
    if (duplicate) return;
    const stage: LaunchJsCrashStage = fields.stage === "runtime" ? "runtime" : "launch";
    const component = safeJsErrorComponent(fields.component);
    const reason = safeJsErrorReason(fields.reason);
    const source = safeJsErrorBundleSource(fields.source);
    const nextRecord: LaunchJsCrashRecord = {
      id,
      timestampMs: Math.round(now),
      kind,
      name,
      stage,
      ...(component ? { component } : {}),
      ...(reason ? { reason } : {}),
      ...(source ? { source } : {}),
      autoReported: false,
    };
    for (const key of JS_ERROR_FRAME_KEYS) {
      const value = fields[key];
      if (isFiniteNonNegative(value)) nextRecord[key] = Math.round(value);
    }
    const next = [nextRecord, ...existing]
      .sort((a, b) => b.timestampMs - a.timestampMs)
      .slice(0, MAX_STORED_RECORDS);
    storage.writeSync(JSON.stringify(next));
  } catch {
  }
}

export async function readStoredCrashDiagnostics(
  now = Date.now(),
): Promise<StoredCrashDiagnosticsSnapshot> {
  let nativeCrashes: NativeCrashRecord[] = [];
  const native = getNativeModule();
  if (native?.readCrashRecords) {
    try {
      const raw = await native.readCrashRecords();
      nativeCrashes = parseNativeCrashRecords(raw, now);
    } catch {
      mobileDebugLog("warn", "lifecycle", "crash diagnostics failed", { stage: "native-read" });
      nativeCrashes = [];
    }
  }
  let launchJsCrashes: LaunchJsCrashRecord[] = [];
  const storage = getLaunchStorage();
  if (storage) {
    const text = await storage.readAsync();
    if (text) launchJsCrashes = parseLaunchJsCrashRecords(text, now);
  }
  return { nativeCrashes, launchJsCrashes };
}

export async function acknowledgeStoredCrashDiagnostics(
  ids: {
    nativeIds?: string[];
    jsIds?: string[];
  },
  now = Date.now(),
): Promise<void> {
  const nativeIds = (ids.nativeIds ?? []).filter((id) => typeof id === "string" && id.length > 0);
  if (nativeIds.length > 0) {
    const native = getNativeModule();
    if (native?.acknowledgeAutoReported) {
      try {
        await native.acknowledgeAutoReported(nativeIds);
      } catch {
        mobileDebugLog("warn", "lifecycle", "crash diagnostics failed", { stage: "native-ack" });
      }
    }
  }
  const jsIds = new Set((ids.jsIds ?? []).filter((id) => typeof id === "string" && id.length > 0));
  if (jsIds.size > 0) {
    try {
      const storage = getLaunchStorage();
      if (!storage) return;
      const text = await storage.readAsync();
      if (!text) return;
      const existing = parseLaunchJsCrashRecords(text, now);
      const updated = existing.map((item) =>
        jsIds.has(item.id) ? { ...item, autoReported: true } : item,
      );
      storage.writeSync(JSON.stringify(updated));
    } catch {
      mobileDebugLog("warn", "lifecycle", "crash diagnostics failed", { stage: "launch-ack" });
    }
  }
}

export async function clearStoredCrashDiagnostics(): Promise<void> {
  resetScene?.();
  const native = getNativeModule();
  if (native?.clearStoredCrashes) {
    try {
      await native.clearStoredCrashes();
    } catch {
      mobileDebugLog("warn", "lifecycle", "crash diagnostics failed", { stage: "native-clear" });
    }
  }
  try {
    getLaunchStorage()?.remove();
  } catch {
    mobileDebugLog("warn", "lifecycle", "crash diagnostics failed", { stage: "launch-clear" });
  }
}
