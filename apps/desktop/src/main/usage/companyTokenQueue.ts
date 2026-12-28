import { publicUsagePolicyModel } from '../../shared/usageModelIdentity.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export interface CompanyTokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface DailyTokens extends CompanyTokenCounts {
  day: string;
  model: string;
}
export interface CompanyPolicy {
  owner: string;
  orgRevision: number;
  memberRevision: number;
}
interface Batch {
  batchId: string;
  orgRevision: number;
  memberRevision: number;
  rows: DailyTokens[];
}
interface Stored extends CompanyPolicy {
  rows: DailyTokens[];
  pending: Batch | null;
}

const counters = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
export function companyTokenDayTimestamp(day: unknown): number | undefined {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
  const parsed = new Date(day + 'T00:00:00.000Z');
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day) return parsed.getTime();
}

export function projectUsage(
  models: ReadonlySet<string>,
  day: string,
  model: string,
  counts: CompanyTokenCounts,
): DailyTokens | null {
  const canonical = publicUsagePolicyModel(models, model);
  if (
    !canonical ||
    companyTokenDayTimestamp(day) === undefined ||
    !counters.every((k) => Number.isSafeInteger(counts[k]) && counts[k] >= 0) ||
    counters.every((k) => counts[k] === 0)
  )
    return null;
  return {
    day,
    model: canonical,
    input: counts.input,
    output: counts.output,
    cacheRead: counts.cacheRead,
    cacheWrite: counts.cacheWrite,
  };
}

export class CompanyTokenQueue {
  constructor(private readonly file: string) {}

  clear() {
    rmSync(this.file, { force: true });
    rmSync(this.file + '.tmp', { force: true });
  }

  scope(): CompanyPolicy {
    const { owner, orgRevision, memberRevision } = this.load();
    return { owner, orgRevision, memberRevision };
  }

  private load(): Stored {
    const data = JSON.parse(readFileSync(this.file, 'utf8')) as Stored | null;
    if (!data || typeof data.owner !== 'string' || !Number.isSafeInteger(data.orgRevision) ||
        !Number.isSafeInteger(data.memberRevision) || !Array.isArray(data.rows) ||
        !data.rows.every(row => row && companyTokenDayTimestamp(row.day) !== undefined) ||
        (data.pending !== null && (!data.pending || typeof data.pending.batchId !== 'string' ||
          !Array.isArray(data.pending.rows) || !data.pending.rows.every(row => row && companyTokenDayTimestamp(row.day) !== undefined)))) {
      throw new SyntaxError('Invalid company token queue');
    }
    return data;
  }

  private save(data: Stored) {
    writeFileSync(this.file + '.tmp', JSON.stringify(data), { mode: 0o600, flush: true });
    renameSync(this.file + '.tmp', this.file);
  }

  private read(policy: CompanyPolicy): Stored {
    if (existsSync(this.file)) {
      const data = this.load();
      if (
        data.owner === policy.owner &&
        data.orgRevision === policy.orgRevision &&
        data.memberRevision === policy.memberRevision
      )
        return data;
      this.clear();
    }
    return { ...policy, rows: [], pending: null };
  }

  add(policy: CompanyPolicy, rows: readonly DailyTokens[]) {
    if (!rows.length) return;
    const data = this.read(policy);
    const byBucket = new Map(data.rows.map(row => [row.day + row.model, row]));
    for (const row of rows) {
      const key = row.day + row.model;
      const previous = byBucket.get(key);
      if (previous) {
        if (!counters.every(k => Number.isSafeInteger(previous[k] + row[k]))) continue;
        for (const k of counters) previous[k] += row[k];
      } else {
        const aggregate = { ...row };
        data.rows.push(aggregate);
        byBucket.set(key, aggregate);
      }
    }
    this.save(data);
  }

  nextDay(policy: CompanyPolicy): string | undefined {
    const data = this.read(policy);
    return [...(data.pending?.rows ?? []), ...data.rows].reduce<string | undefined>(
      (day, row) => !day || row.day < day ? row.day : day,
      undefined,
    );
  }

  next(policy: CompanyPolicy, cutoff: string): Batch | null {
    const data = this.read(policy);
    if (data.pending) return data.pending;
    const rows = data.rows.filter((row) => row.day <= cutoff).slice(0, 256);
    if (!rows.length) return null;
    const batch = {
      batchId: randomUUID(),
      orgRevision: policy.orgRevision,
      memberRevision: policy.memberRevision,
      rows,
    };
    data.rows = data.rows.filter((row) => !rows.includes(row));
    data.pending = batch;
    this.save(data);
    return batch;
  }

  acknowledge(policy: CompanyPolicy, batchId: string) {
    const data = this.read(policy);
    if (data.pending?.batchId !== batchId) return;
    data.pending = null;
    if (data.rows.length) this.save(data);
    else this.clear();
  }
}
