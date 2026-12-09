import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export const LEGACY_EXECUTION_BLOCKED = 'PLUGIN_LEGACY_EXECUTION_BLOCKED';
export function legacyMaintenanceStartupTarget(argv: readonly string[]): string | null {
  const prefix = '--plugin-legacy-maintenance=';
  const values = argv.filter(value => value.startsWith(prefix)).map(value => value.slice(prefix.length));
  if (values.length === 0) return null;
  if (values.length !== 1 || !/^[a-zA-Z0-9_.-]{1,256}$/.test(values[0]!)) throw Error('INVALID_LEGACY_MAINTENANCE_TARGET');
  return values[0]!;
}
const nonempty = z.string().min(1).max(512);
const recordSchema = z.object({
  version: z.literal(1), instanceId: nonempty, scope: nonempty, maintenanceId: z.string().uuid(),
  preparedOsBoot: nonempty, preparedRevision: nonempty, preparedAt: z.string().datetime(),
  releasedRevision: nonempty.nullable(), releasedOsBoot: nonempty.nullable(),
}).strict();
type MaintenanceRecord = z.infer<typeof recordSchema>;
export interface LegacyMaintenanceContext { directory: string; owner: string; revision: string }
export interface LegacyMaintenanceDeps {
  context(id: string): LegacyMaintenanceContext | null;
  osBoot(): string | null;
  startupTarget?: string | null;
  now?(): number;
}
export interface LegacyExecutionSnapshot {
  protocolVersion: 1;
  state: 'unprepared' | 'awaiting-os-restart' | 'execution-fenced' | 'replacement-enabled' | 'unknown';
  instanceId: string;
  maintenanceId: string | null;
  scope: string | null;
  preparedRevision: string | null;
  currentRevision: string | null;
  preparedAt: string | null;
  admissionBlocked: boolean;
  historicalOutcome: 'unknown';
  scopeOfEvidence: 'prior-os-local-execution-only';
  errorCode: string | null;
}

export class PluginLegacyMaintenance {
  private readonly failed = new Set<string>();
  constructor(private readonly deps: LegacyMaintenanceDeps) {}

  read(id: string): LegacyExecutionSnapshot {
    const context = this.deps.context(id);
    const result: LegacyExecutionSnapshot = {
      protocolVersion: 1, state: 'unknown', instanceId: id, maintenanceId: null, scope: null,
      preparedRevision: null, currentRevision: context?.revision ?? null, preparedAt: null,
      admissionBlocked: true, historicalOutcome: 'unknown', scopeOfEvidence: 'prior-os-local-execution-only',
      errorCode: null,
    };
    if (!context) return { ...result, errorCode: 'INSTALLATION_UNAVAILABLE' };
    try {
      if (this.failed.has(this.file(context, id))) throw Error('MAINTENANCE_STORAGE_FAILED');
      const record = this.load(context, id);
      if (!record) return { ...result, state: 'unprepared', admissionBlocked: this.deps.startupTarget === id,
        errorCode: this.deps.startupTarget === id ? 'MAINTENANCE_STARTUP_HOLD' : null };
      Object.assign(result, { maintenanceId: record.maintenanceId, scope: record.scope,
        preparedRevision: record.preparedRevision, preparedAt: record.preparedAt });
      const boot = this.deps.osBoot();
      if (!boot) return { ...result, errorCode: 'OS_BOOT_UNAVAILABLE' };
      if (boot === record.preparedOsBoot) return { ...result, state: 'awaiting-os-restart' };
      const released = record.releasedRevision === context.revision && record.releasedOsBoot !== null && this.deps.startupTarget !== id;
      return { ...result, state: released ? 'replacement-enabled' : 'execution-fenced', admissionBlocked: !released };
    } catch { return { ...result, errorCode: 'MAINTENANCE_STORAGE_UNVERIFIED' }; }
  }

  blocked(id: string): string | null { return this.read(id).admissionBlocked ? LEGACY_EXECUTION_BLOCKED : null; }

  prepare(id: string): LegacyExecutionSnapshot {
    const context = this.requireContext(id);
    const boot = this.deps.osBoot();
    if (!boot) throw Error('OS_BOOT_UNAVAILABLE');
    const previous = this.load(context, id);
    if (previous) {
      if (previous.releasedRevision !== null) throw Error('LEGACY_MAINTENANCE_ALREADY_RELEASED');
      return this.read(id);
    }
    const record: MaintenanceRecord = { version: 1, instanceId: id, scope: this.scope(context),
      maintenanceId: randomUUID(), preparedOsBoot: boot, preparedRevision: context.revision,
      preparedAt: new Date(this.deps.now?.() ?? Date.now()).toISOString(), releasedRevision: null, releasedOsBoot: null };
    this.save(context, id, record);
    return this.read(id);
  }

  releaseReplacement(id: string, maintenanceId: string, replacementRevision: string): LegacyExecutionSnapshot {
    const context = this.requireContext(id);
    const view = this.read(id);
    if (view.state !== 'execution-fenced' && view.state !== 'replacement-enabled') throw Error('LEGACY_EXECUTION_NOT_FENCED');
    const record = this.load(context, id);
    if (!record || record.maintenanceId !== maintenanceId || context.revision !== replacementRevision ||
      context.revision === record.preparedRevision) throw Error('REPLACEMENT_IDENTITY_MISMATCH');
    if (record.releasedRevision === replacementRevision) return view;
    this.save(context, id, { ...record, releasedRevision: replacementRevision, releasedOsBoot: this.deps.osBoot() });
    return this.read(id);
  }

  private requireContext(id: string): LegacyMaintenanceContext {
    const context = this.deps.context(id);
    if (!context) throw Error('INSTALLATION_UNAVAILABLE');
    if (this.failed.has(this.file(context, id))) throw Error('MAINTENANCE_STORAGE_FAILED');
    return context;
  }

  private scope(context: LegacyMaintenanceContext): string {
    return createHash('sha256').update(JSON.stringify([path.resolve(context.directory), context.owner])).digest('hex');
  }

  private file(context: LegacyMaintenanceContext, id: string): string {
    return path.join(context.directory, createHash('sha256').update(id).digest('hex') + '.json');
  }

  private load(context: LegacyMaintenanceContext, id: string): MaintenanceRecord | null {
    const file = this.file(context, id);
    for (const target of [context.directory, file, file + '.bak']) {
      try { if (fs.lstatSync(target).isSymbolicLink()) throw Error('MAINTENANCE_SYMLINK'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const raw = readAtomicFileSync(file, { repair: false });
    if (raw === null) return null;
    if (raw.length > 8192) throw Error('MAINTENANCE_RECORD_INVALID');
    const record = recordSchema.parse(JSON.parse(raw));
    if (record.instanceId !== id || record.scope !== this.scope(context) ||
      Boolean(record.releasedRevision) !== Boolean(record.releasedOsBoot) ||
      record.releasedRevision === record.preparedRevision || record.releasedOsBoot === record.preparedOsBoot)
      throw Error('MAINTENANCE_RECORD_INVALID');
    return record;
  }

  private save(context: LegacyMaintenanceContext, id: string, record: MaintenanceRecord): void {
    const file = this.file(context, id);
    this.failed.add(file);
    atomicWriteFileSync(file, JSON.stringify(record), { durable: true });
    if (process.platform !== 'win32') {
      const dir = fs.openSync(context.directory, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
    this.failed.delete(file);
  }
}
