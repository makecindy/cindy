import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(
  path.resolve(process.cwd(), 'src/main/cindy-brain/index.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

describe('legacy Ghost recovery acknowledgement orchestration', () => {
  it('routes startup migration through the stable-owner task instead of timing callbacks', () => {
    expect(source).toContain('stableOwnerPostCommitTask = async (reason, scope) => {');
    expect(source).not.toContain("scheduleBuiltinReconcile('startup')");
    expect(source).not.toContain("scheduleBuiltinReconcile('auth-change')");
    expect(source).not.toContain('ghost oauth startup reconciliation failed');
    expect(source).not.toContain('queueMicrotask(() => {\n      void reconcileGhostOauthAccountsForActiveOwner()');
    expect(source).toContain("return migrationNeedsRetry ? 'retry-pending' : 'completed';");
    expect(source).toContain('migrationNeedsRetry ||= approvalNeedsRetry;');
    expect(source).toContain('approvalNeedsRetry = true;');
    expect(source).toContain("if (outcome === 'deferred') return outcome;");
    expect(source).toContain('if (dataOwnerId !== null) {');
    expect(source).toContain('activeOwnerScopeKey() !== scope.scopeKey');
    expect(source).toContain('getActiveAppSession().dataOwnerId !== scope.dataOwnerId');
    expect(source).toContain('const activationOutcome = activateGhostsAndMigrateLegacyAccounts();');
    expect(source).toContain("return outcome === 'failed'");
    expect(source).toContain(
      "const activateGhostsAndMigrateLegacyAccounts = (): 'completed' | 'retry-pending' => {",
    );
    expect(
      source.match(/if \(migration\.retryPending\) legacyMigrationNeedsRetry = true;/g),
    ).toHaveLength(3);
    expect(
      source.match(/catch \(err\) \{\n\s+legacyMigrationNeedsRetry = true;/g),
    ).toHaveLength(3);
    expect(source).toContain(
      "return legacyMigrationNeedsRetry ? 'retry-pending' : 'completed';",
    );
    expect(source).toContain(
      "outcome === 'retry-pending' || activationOutcome === 'retry-pending'",
    );
    expect(source).toContain("(error as NodeJS.ErrnoException).code === 'ENOENT'");
    expect(source).toContain('LEGACY_MIGRATION_RETRYABLE_FAILURE');
  });

  it('keeps both retry-pending and deterministic backfill failures in the durable marker', () => {
    const call = source.indexOf('if (recoveredLegacyIds.length > 0) {');
    const warn = source.indexOf("log.warn('recovered legacy ghost backfill pass failed'", call);
    expect(call).toBeGreaterThanOrEqual(0);
    expect(warn).toBeGreaterThan(call);
    const recoveryBlock = source.slice(call, warn);
    expect(recoveryBlock).toContain('await settleRecoveredPlugins(expectedOwner.dataOwnerId, result, getGhostManager());');
    expect(recoveryBlock).not.toContain('captureRecoveredLegacyNamespace(');

    const recoveryCore = fs.readFileSync(new URL('../legacyPluginRecoveryCore.ts', import.meta.url), 'utf8');
    const start = recoveryCore.indexOf('export async function settleRecoveredPlugins(');
    const end = recoveryCore.indexOf('\n}', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const acknowledgementBlock = recoveryCore.slice(start, end);
    expect(acknowledgementBlock).toContain('const ids = result.recoveredIds ?? [];');
    const backfill = acknowledgementBlock.indexOf('const backfill = await manager.backfillRecoveredLegacyGhosts(ids, {');
    const blocked = acknowledgementBlock.indexOf('const blocked = new Set([...backfill.failed, ...(backfill.pending ?? [])]);');
    const acknowledge = acknowledgementBlock.indexOf('await acknowledgeRecoveredLegacyGhosts(owner, ids.filter(id => !blocked.has(id)), deps);');
    expect(backfill).toBeGreaterThanOrEqual(0);
    expect(blocked).toBeGreaterThan(backfill);
    expect(acknowledge).toBeGreaterThan(blocked);
    const backfillOptions = acknowledgementBlock.slice(backfill, blocked);
    expect(backfillOptions).toContain('includePending: true');
    expect(backfillOptions).toContain('expectedApprovalProjectionSha256ById: result.recoveredApprovalProjectionSha256ById ?? {}');
    expect(acknowledgementBlock).not.toContain('captureRecoveredLegacyNamespace(');
  });

  it('warms task preferences before publishing a stable owner without awaiting provisioning', () => {
    const start = source.indexOf('    onAuthStateChange(() => {');
    const end = source.indexOf('\n    });', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    let listener!: () => void;
    let pending = false;
    const order: string[] = [];
    const deps = {
      onAuthStateChange: (callback: () => void) => { listener = callback; },
      warmRuntimePluginSettings: () => { order.push('warm'); },
      isAppSessionBoundaryPending: () => pending,
      connectionTokenProviderSingleton: undefined,
      invalidateForgePackTicketsForOwner: () => {}, getActiveAppSession: () => ({}),
      ghostSessionFocusByWebContents: new Map(), getAppCapabilities: () => ({ canUseCindyAccountServices: true }),
      suspendCindyAccountGhosts: () => {}, manager: { list: () => [] },
      broadcastGhostsChanged: () => { order.push('publish'); }, broadcastGhostUnreadSnapshot: () => {},
    };
    new Function(...Object.keys(deps), source.slice(start, end + '\n    });'.length))(...Object.values(deps));
    listener();
    expect(order).toEqual(['warm', 'publish']);
    order.length = 0;
    pending = true;
    listener();
    expect(order).toEqual(['publish']);
  });
});
