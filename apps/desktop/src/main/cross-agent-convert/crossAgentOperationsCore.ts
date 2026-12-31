import fs from 'node:fs/promises';
import path from 'node:path';

import { isSameOrInside, isStrictlyInside } from '../git-snapshot/pathContainment.js';
import { convertAll, type ConvertSummary } from './converter.js';
import { detect as detectProject } from './detector.js';
import type { AgentKind, DetectResult, MigrationItem, MigrationStepEvent } from './types.js';

const PLAN_TTL_MS = 30 * 60_000;
const MAX_PLANS_PER_CALLER = 8;
const MAX_PLAN_CALLERS = 128;

export interface CrossAgentCall {
  readonly caller: string;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

export interface CrossAgentOperationPorts {
  emitStep(caller: string, event: MigrationStepEvent): void;
  now?(): number;
  detect?(input: { workingDir: string; agentKind: AgentKind }): Promise<DetectResult>;
  convert?: typeof convertAll;
}

interface IssuedPlan {
  readonly workingDir: string;
  readonly agentKind: AgentKind;
  readonly fingerprints: ReadonlySet<string>;
  readonly at: number;
}

function itemFingerprint(item: MigrationItem): string {
  return JSON.stringify([item.id, item.kind, item.direction, item.source, item.target,
    (item.subItems ?? []).map(sub => [sub.name, sub.sourcePath, sub.targetPath])]);
}

function readItem(raw: unknown): MigrationItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as MigrationItem;
  const text = (value: unknown) => typeof value === 'string' && value.length > 0;
  if (!text(item.id) || !text(item.kind) || !text(item.direction) || !text(item.source) || !text(item.target)) return null;
  if (item.subItems !== undefined && (!Array.isArray(item.subItems) ||
    !item.subItems.every(sub => sub && text(sub.name) && text(sub.sourcePath) && text(sub.targetPath)))) return null;
  return item;
}

function projectPaths(workingDir: string, item: MigrationItem): string[] {
  const paths = [item.source, item.target, ...(item.subItems ?? []).flatMap(sub => [sub.sourcePath, sub.targetPath])];
  if (item.kind === 'hooks') paths.push(path.join(workingDir, '.codex', 'hooks'), path.join(workingDir, '.claude', 'hooks'));
  return paths;
}

async function existingAncestor(target: string): Promise<string> {
  for (let at = target; ; at = path.dirname(at)) {
    try {
      await fs.lstat(at, { bigint: true });
      return at;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(at) === at) throw error;
    }
  }
}

async function assertInsideProject(workingDir: string, item: MigrationItem): Promise<void> {
  const root = path.resolve(workingDir);
  const realRoot = await fs.realpath(root);
  for (const candidate of projectPaths(workingDir, item)) {
    const resolved = path.resolve(candidate);
    if (!isStrictlyInside(root, resolved)) throw new Error('[OUTSIDE_PROJECT]');
    const real = await fs.realpath(await existingAncestor(resolved));
    if (!isSameOrInside(realRoot, real)) throw new Error('[OUTSIDE_PROJECT]');
  }
}

export function createCrossAgentOperations(ports: CrossAgentOperationPorts) {
  const now = ports.now ?? Date.now;
  const detect = ports.detect ?? detectProject;
  const convert = ports.convert ?? convertAll;
  const plans = new Map<string, IssuedPlan[]>();

  const pruneExpiredPlans = (time: number) => {
    for (const [caller, issued] of plans) {
      const live = issued.filter(plan => time - plan.at < PLAN_TTL_MS);
      if (live.length === 0) plans.delete(caller);
      else if (live.length !== issued.length) plans.set(caller, live);
    }
  };

  return {
    async detect(call: CrossAgentCall, workingDir: unknown, agentKind: unknown): Promise<DetectResult> {
      call.assertCurrent();
      if (typeof workingDir !== 'string' || !path.isAbsolute(workingDir)) return { items: [] };
      if (agentKind !== 'claude-code' && agentKind !== 'codex') return { items: [] };
      const result = await detect({ workingDir, agentKind });
      call.assertCurrent();
      const at = now();
      pruneExpiredPlans(at);
      if (result.items.length) {
        const plan: IssuedPlan = { workingDir, agentKind, fingerprints: new Set(result.items.map(itemFingerprint)), at };
        const previous = plans.get(call.caller) ?? [];
        plans.delete(call.caller);
        plans.set(call.caller, [...previous, plan].slice(-MAX_PLANS_PER_CALLER));
        if (plans.size > MAX_PLAN_CALLERS) {
          const oldest = plans.keys().next();
          if (!oldest.done) plans.delete(oldest.value);
        }
      }
      return result;
    },

    async convert(call: CrossAgentCall, rawItems: unknown): Promise<ConvertSummary> {
      call.assertCurrent();
      if (!Array.isArray(rawItems)) throw new Error('[INVALID_ITEMS]');
      const items = rawItems.map(readItem);
      if (items.some(item => !item)) throw new Error('[INVALID_ITEMS]');
      const requested = items as MigrationItem[];
      pruneExpiredPlans(now());
      const plan = plans.get(call.caller)?.findLast(candidate =>
        requested.every(item => candidate.fingerprints.has(itemFingerprint(item))));
      if (!plan) throw new Error('[UNKNOWN_ITEMS]');
      const current = new Set((await detect({ workingDir: plan.workingDir, agentKind: plan.agentKind })).items.map(itemFingerprint));
      call.assertCurrent();
      const write = () => call.assertCurrent();
      const deliver = () => (call.assertDeliveryCurrent ?? call.assertCurrent).call(call);
      const emit = (event: MigrationStepEvent) => {
        const check = event.status === 'success' ? deliver : write;
        check();
        ports.emitStep(call.caller, event);
        check();
      };
      const accepted: MigrationItem[] = [];
      let skippedCount = 0;
      let failedCount = 0;
      for (const item of requested) {
        if (!current.has(itemFingerprint(item))) {
          skippedCount += 1;
          emit({ itemId: item.id, status: 'skipped' });
          continue;
        }
        try {
          await assertInsideProject(plan.workingDir, item);
          accepted.push(item);
        } catch {
          failedCount += 1;
          emit({ itemId: item.id, status: 'failed', detail: '[OUTSIDE_PROJECT]' });
        }
      }
      call.assertCurrent();
      const summary = await convert(accepted, emit, write, deliver);
      deliver();
      return {
        total: requested.length,
        successCount: summary.successCount,
        skippedCount: summary.skippedCount + skippedCount,
        failedCount: summary.failedCount + failedCount,
      };
    },

    forget(caller: string): void {
      plans.delete(caller);
    },
  };
}

export type CrossAgentOperations = ReturnType<typeof createCrossAgentOperations>;
